#!/usr/bin/env node
// Run one E2B SDK operation for the Rust driver in the control VM.
// Rust sends JSON on stdin and expects a single JSON reply on stdout.
import { Sandbox, CommandExitError } from 'e2b'

const TUNNEL_PORT = 9000

type Request = Record<string, unknown>

async function readStdin(): Promise<Request> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request) : {}
}

const ops: Record<string, (req: any) => Promise<object>> = {
  async create({ template, metadata = {}, timeoutMs = 60 * 60_000, allowInternetAccess = false }) {
    // Fence evidence must use the egress setting passed to E2B.
    const options = {
      metadata,
      timeoutMs,
      allowInternetAccess: allowInternetAccess === true,
      // E2B requires a traffic token even when a caller knows the VM's hostname.
      network: { allowPublicTraffic: false },
    }
    const sbx = await Sandbox.create(template, options)
    return {
      sandboxId: sbx.sandboxId,
      trafficAccessToken: sbx.trafficAccessToken,
      host9000: sbx.getHost(TUNNEL_PORT),
      allowInternetAccess: options.allowInternetAccess,
    }
  },

  async write({ sandboxId, path, base64, user = 'root', mode }) {
    const sbx = await Sandbox.connect(sandboxId)
    const bytes = Buffer.from(base64, 'base64')
    await sbx.files.write(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { user })
    if (mode !== undefined && mode !== null) {
      await sbx.commands.run(`chmod ${(mode as number).toString(8)} '${path}'`, { user: 'root' })
    }
    return {}
  },

  async run({ sandboxId, cmd, user = 'root', background = false, timeoutMs = 120_000 }) {
    const sbx = await Sandbox.connect(sandboxId)
    if (background) {
      const handle = await sbx.commands.run(cmd, { user, background: true, timeoutMs: 0 })
      // An open output stream keeps the helper alive after the background command starts.
      await handle.disconnect()
      return { pid: handle.pid }
    }
    try {
      const r = await sbx.commands.run(cmd, { user, timeoutMs })
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
    } catch (e) {
      // A remote command failure is a run result. Rust decides whether to propagate it.
      if (e instanceof CommandExitError) {
        return { exitCode: e.exitCode, stdout: e.stdout, stderr: e.stderr }
      }
      throw e
    }
  },

  async kill({ sandboxId }) {
    return { killed: await Sandbox.kill(sandboxId) }
  },

  async list({ metadata = {} }) {
    const paginator = Sandbox.list({ query: { metadata } })
    const sandboxes = []
    while (paginator.hasNext) {
      for (const s of await paginator.nextItems()) {
        sandboxes.push({ sandboxId: s.sandboxId, metadata: s.metadata, state: s.state })
      }
    }
    return { sandboxes }
  },
}

const op = process.argv[2] ?? ''
try {
  const handler = ops[op]
  if (!handler) {
    throw new Error(`unknown op '${op}'`)
  }
  const result = await handler(await readStdin())
  process.stdout.write(JSON.stringify({ ok: true, ...result }))
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: String((e as Error)?.message ?? e) }))
  process.exitCode = 1
}
process.stdout.end(() => { process.exit() })
