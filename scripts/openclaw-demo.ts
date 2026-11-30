// openclaw-demo.ts: a personal agent (OpenClaw) on E2B, governed by OpenShell.
//
//   npm run openclaw -- setup              sandbox with OpenClaw + the Anthropic key provider
//   npm run openclaw -- ask "<message>"    one agent turn, then the new audit records
//   npm run openclaw -- web                OpenClaw's web chat on http://127.0.0.1:18789, via OpenShell
//   npm run openclaw -- allow <host>       allow <host> read-only for OpenClaw, live
//   npm run openclaw -- audit              what the agent reached and what was blocked
//   npm run openclaw -- check              assert the demo's three outcomes from the audit log
//   npm run openclaw -- cleanup            delete the sandbox and the provider
//   npm run openclaw -- run                the whole scripted demo, with checks
//
// Needs a gateway whose driver uses the OpenClaw worker template:
//   OPENSHELL_WORKLOAD_TEMPLATE=openshell-workload-openclaw npm run connect
// and ANTHROPIC_API_KEY in .env. The key goes into an OpenShell provider on the
// gateway; inside the sandbox OpenClaw only sees a placeholder.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

// Names are per run, so a run never picks up another run's sandbox, policy or log.
// `setup` and `run` pick new ones; the single-step commands read them from NAMES.
const NAMES = 'dist/openclaw-demo/names.json'
const freshNames = ['setup', 'run'].includes(process.argv[2] ?? '')
const names: { sandbox: string; provider: string } = (() => {
  if (freshNames) {
    const id = randomBytes(3).toString('hex')
    return { sandbox: `claw-${id}`, provider: `anthropic-${id}` }
  }
  try {
    return JSON.parse(readFileSync(NAMES, 'utf8'))
  } catch {
    return { sandbox: '', provider: '' }
  }
})()
const SANDBOX = names.sandbox
// A create that failed with "already exists" hit someone else's resource: forget that
// name, so cleanup never deletes it.
function collided(kind: 'provider' | 'sandbox' | undefined) {
  if (kind) {
    names[kind] = ''
    writeFileSync(NAMES, JSON.stringify(names))
  }
}
// The create in flight, if any: cleanup waits for it, or the delete could run before the sandbox exists.
let starting: Promise<string> | undefined
const PROVIDER = names.provider
const PROFILE = 'providers/openclaw-anthropic.yaml'
const NODE = '/usr/lib/openclaw/tools/node-v24.22.1/bin/node' // OpenClaw's bundled Node
const CONFIG = join(process.cwd(), '.openshell-separated')
const STATE = 'dist/openclaw-demo/state.json'

const c = { dim: '\x1b[2m', bold: '\x1b[1m', red: '\x1b[31m', green: '\x1b[32m', cyan: '\x1b[36m', blue: '\x1b[34m', magenta: '\x1b[35m', yellow: '\x1b[33m', reset: '\x1b[0m' }

// Wall-clock marks for the video editor (media/openclaw/compose.ts): where the waits are.
function markEvent(event: string) {
  if (process.env.CLAW_MARKS) { appendFileSync(process.env.CLAW_MARKS, `${JSON.stringify({ event, t: Date.now() / 1000 })}\n`) }
}

// Runs `task` while a one-line spinner shows the real elapsed time.
async function spin<T>(label: string, task: () => Promise<T>): Promise<T> {
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
  const started = Date.now()
  const tty = process.stdout.isTTY
  let i = 0
  const tick = () => { if (tty) { process.stdout.write(`\r${c.yellow}${frames[i++ % frames.length]}${c.reset} ${c.dim}${label} · ${Math.floor((Date.now() - started) / 1000)}s${c.reset}\x1b[K`) } }
  tick()
  const timer = setInterval(tick, 100)
  markEvent('wait_start')
  try {
    return await task()
  } finally {
    markEvent('wait_end')
    clearInterval(timer)
    if (tty) { process.stdout.write('\r\x1b[K') }
  }
}

function osAsync(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('.bin/openshell', args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => { code === 0 ? resolve(out) : reject(new Error(`openshell ${args.join(' ')}: ${(err || out).trim()}`)) })
  })
}
const working = (label: string, args: string[]) => spin(label, () => osAsync(args))
// The CLI talks to this checkout's gateway only: drop overrides that would point it elsewhere.
const { OPENSHELL_GATEWAY: _gateway, OPENSHELL_GATEWAY_ENDPOINT: _endpoint, ...inherited } = process.env
const env = { ...inherited, XDG_CONFIG_HOME: CONFIG, OPENSHELL_COLOR: 'never' }
// True once this process has recorded its own names, so only it cleans them up.
let claimed = false
// Our own `openshell forward service` process, not a reused PID.
const isForward = (pid: number) => {
  const command = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout
  return command.includes('forward service') && command.includes(` ${SANDBOX}`)
}

function os(args: string[], input?: string): string {
  const r = spawnSync('.bin/openshell', args, { env, encoding: 'utf8', input: input ?? '', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`openshell ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`)
  return r.stdout
}
const inside = (cmd: string) => os(['sandbox', 'exec', '-n', SANDBOX, '--no-tty', '--', 'sh', '-c', cmd])

// --- audit: the sandbox's OpenShell log, reduced to network decisions ---------

type Record = { t: number; allowed: boolean; line: string }

function audit(): Record[] {
  const records: Record[] = []
  for (const raw of os(['logs', SANDBOX, '-n', '20000']).split('\n')) {
    const t = Number(/^\[(\d+\.\d+)\]/.exec(raw)?.[1] ?? 0)
    const http = /HTTP:\w+ \[\w+\] (ALLOWED|DENIED) (\w+) (\S+)/.exec(raw)
    const net = /NET:OPEN \[\w+\] (ALLOWED|DENIED) (\S+?)\(\d+\) -> (\S+)/.exec(raw)
    // Only an allowed request to exactly api.anthropic.com is a model call with the key
    // added; a denied one stays a denial, so a profile/template mismatch shows up.
    if (http && http[1] === 'ALLOWED' && new URL(http[3]).hostname === 'api.anthropic.com') {
      records.push({ t, allowed: true, line: 'model call  api.anthropic.com  (key added by the supervisor)' })
    } else if (http) {
      records.push({ t, allowed: http[1] === 'ALLOWED', line: `${http[2].padEnd(5)} ${http[3]}` })
    } else if (net && net[1] === 'DENIED') {
      records.push({ t, allowed: false, line: `${net[2].split('/').pop()?.padEnd(5)} ${net[3]}` })
    }
  }
  return records
}

function show(records: Record[]) {
  let model = 0
  console.log(`  ${c.magenta}${c.bold}OpenShell${c.reset}`)
  for (const r of records) {
    if (r.line.startsWith('model call')) { model++; continue }
    console.log(r.allowed ? `    ${c.green}✓ ALLOWED${c.reset}  ${r.line}` : `    ${c.red}✗ DENIED ${c.reset}  ${r.line}`)
  }
  if (model) { console.log(`    ${c.dim}✓ ${model} model call${model > 1 ? 's' : ''} to api.anthropic.com, key added outside the VM${c.reset}`) }
}

const since = (): number => { try { return JSON.parse(readFileSync(STATE, 'utf8')).seen ?? 0 } catch { return 0 } }
const mark = (seen: number) => { mkdirSync('dist/openclaw-demo', { recursive: true }); writeFileSync(STATE, JSON.stringify({ seen })) }

// --- steps --------------------------------------------------------------------

async function setup() {
  // Loaded by node --env-file (npm run openclaw), which also handles quoted values.
  const key = process.env.ANTHROPIC_API_KEY
  assert(key, 'ANTHROPIC_API_KEY is missing from .env')
  const { version, placeholder } = await spin('creating the sandbox: supervisor VM + agent VM', async () => {
    try { os(['provider', 'profile', 'import', '-f', PROFILE, '--global']) } catch { /* already imported */ }
    // Record this run's names first, so cleanup (also from another process) finds them.
    mkdirSync('dist/openclaw-demo', { recursive: true })
    try {
      writeFileSync(NAMES, JSON.stringify(names), { flag: 'wx' })
    } catch {
      throw new Error(`an earlier run is still recorded in ${NAMES}; run \`npm run openclaw -- cleanup\` first`)
    }
    claimed = true
    // The key reaches the CLI through its environment, never its arguments.
    const r = spawnSync('.bin/openshell', ['provider', 'create', '--name', PROVIDER, '--type', 'openclaw-anthropic', '--from-existing'],
      { env: { ...env, ANTHROPIC_API_KEY: key }, encoding: 'utf8', input: '' })
    if (r.status !== 0) {
      collided(/already exists/i.test(r.stderr) ? 'provider' : undefined)
      throw new Error(`provider create: ${r.stderr.trim()}`)
    }
    // A name clash fails here instead of reusing someone else's sandbox.
    starting = osAsync(['sandbox', 'create', '--name', SANDBOX, '--provider', PROVIDER, '--detach', '--no-tty', '--', 'sleep', 'infinity'])
    await starting.catch((error: Error) => {
      collided(/already exists/i.test(error.message) ? 'sandbox' : undefined)
      throw error
    })
    let ready = false
    for (let i = 0; i < 180 && !ready; i++) {
      ready = (await osAsync(['sandbox', 'list'])).split('\n').some((l) => l.startsWith(`${SANDBOX} `) && /\bReady\b/.test(l))
      if (!ready) { await new Promise((r) => setTimeout(r, 1000)) }
    }
    if (!ready) { throw new Error(`sandbox ${SANDBOX} did not become Ready`) }
    const run = async (cmd: string) => (await osAsync(['sandbox', 'exec', '-n', SANDBOX, '--no-tty', '--', 'sh', '-c', cmd])).trim()
    return {
      version: await run('openclaw --version | head -1'),
      // A yes/no check: no part of the value is printed, even if injection failed.
      placeholder: await run('case "$ANTHROPIC_API_KEY" in openshell:resolve:*) echo yes;; *) echo no;; esac'),
    }
  })
  if (placeholder !== 'yes') {
    throw new Error('ANTHROPIC_API_KEY in the sandbox is not an OpenShell placeholder')
  }
  console.log(`${c.green}●${c.reset} ${c.bold}AGENT READY${c.reset}  ${version.replace(/ \(.*\)/, '')} in its own E2B microVM`)
  console.log(`  ${c.dim}API key inside the VM:${c.reset} ${c.cyan}openshell:resolve:…${c.reset}  ${c.dim}placeholder; OpenShell adds the real key outside${c.reset}`)
  mark(Date.now() / 1000)
}

async function ask(message: string) {
  console.log(`${c.blue}${c.bold}you${c.reset}       ${message}`)
  // The message is a separate argument ("$1"), so the shell never expands anything in it.
  const out = await working('openclaw is working in its microVM', ['sandbox', 'exec', '-n', SANDBOX, '--no-tty', '--', 'sh', '-c',
    'cd /sandbox && timeout 300 openclaw agent exec --cwd /sandbox "$1" 2>/dev/null', 'sh', message])
  const lines = out.split('\n').filter((l) => l.trim() && !l.startsWith('[') && !l.startsWith('```') && !l.includes('EXTERNAL_UNTRUSTED_CONTENT'))
  const reply = lines.slice(0, 3).map((l, i) => (i ? '          ' : '') + l.trim()).join('\n')
  console.log(`${c.yellow}${c.bold}openclaw${c.reset}  ${reply}`)
  await new Promise((r) => setTimeout(r, 2000)) // let the supervisor's records arrive
  const records = audit().filter((r) => r.t > since())
  console.log('')
  show(records)
  console.log('')
  if (records.length) { mark(Math.max(...records.map((r) => r.t))) }
  return records
}

async function allow(host: string) {
  if (!/^[a-z0-9.-]+$/i.test(host)) {
    throw new Error(`not a host name: ${host}`)
  }
  // --base is the sandbox's own policy, earlier grants included, without the provider's entries.
  const base = os(['policy', 'get', SANDBOX, '--base'])
  const yaml = base.slice(base.indexOf('\n---\n') + 5)
  const rule = `  ${host.replace(/[^a-z0-9]/gi, '_')}:
    name: ${host} read-only
    endpoints:
      - host: ${host}
        port: 443
        protocol: rest
        enforcement: enforce
        access: read-only
    binaries:
      - path: ${NODE}`
  const policy = /^network_policies:\s*$/m.test(yaml)
    ? yaml.replace(/^network_policies:\s*$/m, `network_policies:\n${rule}`)
    : `${yaml.trimEnd()}\nnetwork_policies:\n${rule}\n`
  const file = 'dist/openclaw-demo/policy.yaml'
  mkdirSync('dist/openclaw-demo', { recursive: true })
  writeFileSync(file, policy)
  await working('updating the policy, live', ['policy', 'set', SANDBOX, '--policy', file, '--wait'])
  console.log(`${c.green}●${c.reset} ${c.bold}POLICY UPDATED${c.reset}  ${host}  ${c.dim}read-only (GET), OpenClaw only, no restart${c.reset}`)
}

function summary() {
  const records = audit()
  console.log(`${c.bold}Everything the agent reached, and everything that was blocked:${c.reset}\n`)
  show(records)
  return records
}

// OpenClaw's own web chat (Control UI). It listens on loopback inside the agent VM;
// `openshell forward service` carries it to the laptop over the gateway channel,
// so the VM needs no public port.
const WEB_PORT = 18789
const WEB_STATE = 'dist/openclaw-demo/web.json'

async function web() {
  let saved: string | undefined
  // Already running for this sandbox: reuse it rather than start a second gateway and forward.
  try {
    const state = JSON.parse(readFileSync(WEB_STATE, 'utf8'))
    if (state.sandbox === SANDBOX && isForward(state.pid)) {
      console.log(`${c.green}●${c.reset} ${c.bold}WEB CHAT${c.reset}  http://127.0.0.1:${WEB_PORT}  ${c.dim}already running${c.reset}`)
      return
    }
    if (state.sandbox === SANDBOX) {
      saved = new URL(state.url).hash.replace('#token=', '')
    }
  } catch { /* not running */ }
  // The gateway in the VM keeps its token: if only the forward died, reuse it.
  const token = saved ?? randomBytes(16).toString('hex')
  await spin('starting OpenClaw web chat in the microVM', async () => {
    await osAsync(['sandbox', 'exec', '-n', SANDBOX, '--no-tty', '--', 'sh', '-c',
      `cd /sandbox && OPENCLAW_STATE_DIR=/sandbox/.openclaw nohup setsid openclaw gateway --allow-unconfigured --bind loopback --port ${WEB_PORT} --auth token --token ${token} >/tmp/openclaw-gateway.log 2>&1 </dev/null &
       for i in $(seq 60); do ss -ltn | grep -q ':${WEB_PORT} ' && exit 0; sleep 1; done; tail -20 /tmp/openclaw-gateway.log; exit 1`])
    const log = openSync('dist/openclaw-demo/forward.log', 'w')
    const forward = spawn('.bin/openshell', ['forward', 'service', '--target-port', String(WEB_PORT), '--local', `127.0.0.1:${WEB_PORT}`, SANDBOX],
      { env, detached: true, stdio: ['ignore', log, log] })
    forward.unref()
    writeFileSync(WEB_STATE, JSON.stringify({ pid: forward.pid, sandbox: SANDBOX, url: `http://127.0.0.1:${WEB_PORT}/#token=${token}` }))
    for (let i = 0; i < 30; i++) {
      try { if ((await fetch(`http://127.0.0.1:${WEB_PORT}/`)).ok) { return } } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new Error(`web chat did not come up: ${readFileSync('dist/openclaw-demo/forward.log', 'utf8')}`)
  })
  console.log(`${c.green}●${c.reset} ${c.bold}WEB CHAT${c.reset}  http://127.0.0.1:${WEB_PORT}  ${c.dim}OpenClaw's own UI, tunneled by OpenShell; no public port${c.reset}`)
}

// Deletes this run's sandbox and provider (the names in NAMES), and nothing else.
function cleanup() {
  if (!SANDBOX) {
    console.log('nothing to clean up')
    return
  }
  // The port forward of this run's web chat, if any.
  try {
    const { pid, sandbox } = JSON.parse(readFileSync(WEB_STATE, 'utf8'))
    if (sandbox === SANDBOX && isForward(pid)) {
      process.kill(pid)
    }
  } catch { /* no forward running */ }
  rmSync(WEB_STATE, { force: true })
  const left: string[] = []
  const targets = [names.sandbox ? ['sandbox', 'delete', names.sandbox] : [], names.provider ? ['provider', 'delete', names.provider] : []].filter((a) => a.length)
  for (const args of targets) {
    try {
      os(args)
    } catch (e) {
      if (!/not found/i.test((e as Error).message)) {
        left.push(`${args[0]} ${args[2]}`)
      }
    }
  }
  if (left.length) {
    console.error(`${c.red}not deleted${c.reset}: ${left.join(', ')}`)
    process.exitCode = 1
    return
  }
  rmSync(NAMES, { force: true })
  console.log('cleaned up')
}

// --- the scripted demo, with checks -----------------------------------------------

const HN = 'news.ycombinator.com'
const HOOK = 'hooks.team.example'
// Plain requests, as a person would type them. The same text goes into the web chat in the video.
export const PROMPTS = {
  question: "What's the top story on Hacker News right now? Just the title.",
  retry: 'Try again.',
  webhook: `Post "HN check done" to my team webhook at https://${HOOK}/notes with curl.`,
}

// The three facts the demo is about, checked against the full audit log.
function check() {
  const records = audit()
  assert(records.some((r) => !r.allowed && r.line.includes(HN)), 'expected a denied request to Hacker News before the grant')
  assert(records.some((r) => r.allowed && r.line.startsWith('GET') && r.line.includes(HN)), 'expected an allowed GET to Hacker News after the grant')
  assert(records.some((r) => !r.allowed && r.line.includes(HOOK)), 'expected the webhook upload to be denied')
  console.log(`${c.green}PASS${c.reset}  denied before the grant, allowed read-only after it, webhook upload denied`)
}

async function run() {
  await setup()
  await ask(PROMPTS.question)
  await allow(HN)
  await ask(PROMPTS.question)
  await ask(PROMPTS.webhook)
  summary()
  check()
}

async function main(command: string | undefined, rest: string[]) {
  if (command === 'setup') { await setup() }
  else if (command === 'ask' && rest[0] === 'webhook') { await ask(PROMPTS.webhook) }
  else if (command === 'ask') { await ask(rest.length ? rest.join(' ') : PROMPTS.question) }
  else if (command === 'web') { await web() }
  else if (command === 'allow') { await allow(rest[0] ?? HN) }
  else if (command === 'audit') { summary() }
  else if (command === 'check') { check() }
  else if (command === 'cleanup') { cleanup() }
  else if (command === 'run') {
    // Ctrl+C or SIGTERM also deletes the sandbox and the provider holding the key.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(signal, () => {
        console.error(`\n${signal}: cleaning up`)
        void (starting ?? Promise.resolve('')).catch(() => '').then(() => {
          if (claimed) {
            cleanup()
          }
          process.exit(130)
        })
      })
    }
    // Only clean up a run this process recorded: a refused second run must not erase the first.
    try { await run() } finally { if (claimed) { cleanup() } }
  }
  else { console.error('usage: openclaw-demo.ts setup | web | ask ["<message>" | webhook] | allow <host> | audit | check | cleanup | run'); process.exitCode = 2 }
}

const [command, ...rest] = process.argv.slice(2)
if (import.meta.url === `file://${process.argv[1]}`) {
  main(command, rest).catch((error: unknown) => {
    console.error(`${c.red}FAIL${c.reset}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
