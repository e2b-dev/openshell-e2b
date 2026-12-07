//! Run the E2B compute driver alongside the gateway in the control VM.
//! The gateway calls it over a private Unix socket restricted to the driver's UID.

mod boundary;
mod e2b;
mod health;
mod lifecycle;
mod service;

use clap::Parser;
use miette::{IntoDiagnostic, Result};
use openshell_core::external_driver_socket::{SameUidUnixIncoming, SocketCleanup, bind_private};
use openshell_core::proto::compute::v1::compute_driver_server::ComputeDriverServer;
use std::path::PathBuf;
use tracing::info;

/// Command-line flags. Each can also come from an environment variable,
/// which is handier when a script starts the driver.
#[derive(Parser, Debug)]
#[command(version, about)]
struct Args {
    /// Unix socket the gateway connects to.
    #[arg(long, env = "OPENSHELL_E2B_SOCKET")]
    bind_socket: PathBuf,

    /// E2B template used for workload (agent) sandboxes.
    #[arg(
        long,
        env = "OPENSHELL_E2B_TEMPLATE",
        default_value = "openshell-workload"
    )]
    template: String,

    /// Tags every E2B box we create, so several control planes can share a team.
    #[arg(long, env = "OPENSHELL_E2B_OWNER", default_value = "openshell-e2b")]
    owner: String,

    /// TypeScript helper that handles E2B SDK calls.
    #[arg(long, env = "OPENSHELL_E2B_HELPER")]
    helper: PathBuf,
    #[arg(long, env = "OPENSHELL_E2B_NODE", default_value = "node")]
    node: PathBuf,

    /// Image for the supervisor half of each task.
    #[arg(long, default_value = "openshell-supervisor-separated")]
    supervisor_template: String,
    /// JSON file with the gateway tunnel host, token and secret path.
    #[arg(long)]
    gateway_tunnel: PathBuf,

    #[arg(
        long,
        env = "OPENSHELL_E2B_GATEWAY",
        default_value = "https://127.0.0.1:17670"
    )]
    gateway_endpoint: String,
    /// CA that supervisors use to verify the gateway through the tunnel.
    #[arg(long, env = "OPENSHELL_E2B_GATEWAY_CA")]
    gateway_ca: PathBuf,

    /// Private control-plane state directory.
    #[arg(
        long,
        env = "OPENSHELL_E2B_STATE_DIR",
        default_value = "/tmp/openshell-e2b"
    )]
    state_dir: PathBuf,

    #[arg(long, env = "OPENSHELL_E2B_LOG", default_value = "info")]
    log_level: String,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new(&args.log_level))
        .init();

    // Refuse to start on a state directory another user could tamper with.
    lifecycle::private_dir(&args.state_dir).map_err(|e| miette::miette!(e))?;
    info!(socket = %args.bind_socket.display(), template = %args.template, owner = %args.owner, "starting E2B compute driver");

    let config = lifecycle::Config {
        template: args.template,
        e2b: e2b::E2b {
            node: args.node,
            helper: args.helper,
        },
        supervisor_template: args.supervisor_template,
        gateway_tunnel: args.gateway_tunnel,
        gateway_endpoint: args.gateway_endpoint,
        gateway_ca: args.gateway_ca,
        owner: args.owner,
    };

    // Session state is in memory. Reap leftover VMs with this driver's owner tag.
    for id in config
        .e2b
        .list_ids(&config.owner)
        .await
        .map_err(|e| miette::miette!(e))?
    {
        config.e2b.kill(&id).await.map_err(|e| miette::miette!(e))?;
    }
    // Clients treat the socket as ready, so bind it only after the startup sweep.
    let listener = bind_private(&args.bind_socket).map_err(|e| miette::miette!(e))?;
    let cleanup = SocketCleanup::new(args.bind_socket.clone());
    let driver = service::E2bDriver::new(config);
    let shared = driver.shared();
    let server = tonic::transport::Server::builder()
        .add_service(ComputeDriverServer::new(driver))
        .serve_with_incoming(SameUidUnixIncoming::new(listener));

    // Don't wait for the gateway's open watch stream to end on its own (it
    // won't): on a signal, clean up and exit within a bounded time.
    tokio::select! {
        result = server => result.into_diagnostic(),
        () = shutdown_signal() => {
            info!("shutting down: stopping supervisors and tunnels, deleting E2B boxes");
            if tokio::time::timeout(std::time::Duration::from_secs(15), shutdown(shared)).await.is_err() {
                tracing::warn!("shutdown cleanup timed out; some E2B boxes may remain until their timeout");
            }
            drop(cleanup); // remove the socket file before exiting
            // Returning drops the runtime and stops helpers still owned by its tasks.
            Ok(())
        }
    }
}

/// Kill both members of every task pair this driver owns.
/// State is in memory only, so boxes left behind would be orphans.
async fn shutdown(shared: service::Shared) {
    // Existing connections can still issue creates. Close admission before taking the snapshot.
    let in_flight: Vec<_> = {
        let pending = shared.pending.lock().await;
        shared
            .stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        pending
            .values()
            .map(service::PendingCreate::cancel)
            .collect()
    };
    let running: Vec<_> = shared.sandboxes.lock().await.drain().collect();
    let leaked: Vec<_> = shared
        .leaked
        .lock()
        .await
        .drain()
        .map(|(vm, _)| vm)
        .collect();
    let mut kills = Vec::new();
    for (_, sandbox) in running {
        for id in [sandbox.supervisor_id, sandbox.e2b_id] {
            let e2b = shared.cfg.e2b.clone();
            kills.push(tokio::spawn(async move { e2b.kill(&id).await }));
        }
    }
    for key in leaked {
        let cfg = shared.cfg.clone();
        kills.push(tokio::spawn(async move {
            lifecycle::retry_cleanup(&cfg, &key).await
        }));
    }
    for kill in kills {
        let _ = kill.await;
    }
    for done in in_flight {
        if let Err(error) = service::wait_cancelled(done).await {
            tracing::warn!(%error, "a cancelled create left VMs behind");
        }
    }
}

/// Resolve on SIGINT (Ctrl-C) or SIGTERM (what `kill` and process managers send).
async fn shutdown_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let Ok(mut term) = signal(SignalKind::terminate()) else {
        let _ = tokio::signal::ctrl_c().await;
        return;
    };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}
