import { readFileSync } from 'node:fs'

export const OPENSHELL_TAG = readFileSync(new URL('../OPENSHELL_VERSION', import.meta.url), 'utf8').trim()
export const OPENSHELL_RELEASE = `https://github.com/NVIDIA/OpenShell/releases/download/${OPENSHELL_TAG}`

function parseSwitch(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback
  const v = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  throw new Error(`${name}=${value} is not a switch value; use 1/true/yes/on or 0/false/no/off`)
}
export const LANDLOCK_ABI2 = parseSwitch('OPENSHELL_LANDLOCK_ABI2', process.env.OPENSHELL_LANDLOCK_ABI2, true)

export function verifiedRelease(asset: string, manifest: string, dir: string, member = ''): string {
  return `(d=$(mktemp -d) && cd $d && curl -fsSLO ${OPENSHELL_RELEASE}/${asset} && ` +
    `curl -fsSL ${OPENSHELL_RELEASE}/${manifest} | awk -v a=${asset} '$2==a' | grep . | sha256sum -c - && ` +
    `tar xzf ${asset} -C ${dir} ${member} && rm -rf $d)`
}

export const DIST = `dist/${OPENSHELL_TAG}`

export const WSTUNNEL_LINUX =
  'https://github.com/erebe/wstunnel/releases/download/v11.0.0/wstunnel_11.0.0_linux_amd64.tar.gz'

export const TEMPLATES = {
  builder: 'openshell-builder',
  control: 'openshell-control-separated',
  supervisor: 'openshell-supervisor-separated',
  workload: 'openshell-workload-separated',
} as const
