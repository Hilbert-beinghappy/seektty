/**
 * pnpm 11.7.0 compatibility for dsh 0.3.0-rc.5.
 * Keep a conservative install default for bare dsh users. Already installed
 * GVS Hosts use the boot adapter, without replacing global packages.
 */

export const PNPM_GVS_CONFIG_ARG = '--config.enable-global-virtual-store=false'

/** Exact Host range to which this compatibility adapter applies. */
export const PNPM_GVS_DSH_RANGE = '0.3.0-rc.5'

/** Host and pnpm versions used by the release acceptance gate. */
export const PNPM_GVS_TESTED_WITH = Object.freeze({
  dsh: '0.3.0-rc.5',
  pnpm: '11.7.0',
})

const MUTATING_PNPM_COMMANDS = new Set([
  'add',
  'install',
  'remove',
  'rm',
  'uninstall',
  'update',
  'up',
])

const GVS_CONFIG_PREFIX = '--config.enable-global-virtual-store='
const SENSITIVE_QUERY_KEY = /(?:^|[-_])(?:access[-_]?token|api[-_]?key|auth|authorization|credential|password|secret|signature|token)(?:$|[-_])/iu

/** True when these pnpm arguments can materialize or replace a package tree. */
export function mutatesPnpmPackageTree(args: readonly string[]): boolean {
  return args[0] !== undefined && MUTATING_PNPM_COMMANDS.has(args[0])
}

/** Preserve explicit layout choices. Never modify the global pnpm configuration. */
export function withPnpmGvsCompatibility(args: readonly string[]): string[] {
  if (!mutatesPnpmPackageTree(args) || args.some(arg => arg.startsWith(GVS_CONFIG_PREFIX))) return [...args]
  const [command, ...rest] = args
  const leadingGlobal = rest[0] === '--global' ? ['--global'] : []
  const remaining = leadingGlobal.length === 0 ? rest : rest.slice(1)
  return [
    command!,
    ...leadingGlobal,
    PNPM_GVS_CONFIG_ARG,
    ...remaining,
  ]
}

/** Build the official dsh plugin-manager command with the same pnpm policy. */
export function dshPluginArgs(profile: string, args: readonly string[]): string[] {
  return ['plugin', '--profile', profile, ...withPnpmGvsCompatibility(args)]
}

function quoteCommandArgument(argument: string): string {
  if (/^[A-Za-z0-9_./:@%+,=#\\-]+$/u.test(argument)) return argument
  return `'${argument.replaceAll("'", "''")}'`
}

/** Remove URL credentials from command text while leaving the executed spec unchanged. */
export function redactPnpmCommandArgument(argument: string): string {
  const prefix = argument.startsWith('git+') ? 'git+' : ''
  const raw = prefix === '' ? argument : argument.slice(prefix.length)
  if (!/^(?:https?|ssh):\/\//iu.test(raw)) return argument
  try {
    const url = new URL(raw)
    if (url.username !== '' || url.password !== '') {
      url.username = '***'
      url.password = ''
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.set(key, '***')
    }
    return `${prefix}${url.toString()}`
  } catch {
    return argument.replace(/((?:git\+)?(?:https?|ssh):\/\/)[^\s/@]+@/iu, '$1***@')
  }
}

/** Human-readable command text for confirmations, errors, and documentation. */
export function pnpmCommand(args: readonly string[]): string {
  return ['pnpm', ...withPnpmGvsCompatibility(args)]
    .map(redactPnpmCommandArgument)
    .map(quoteCommandArgument)
    .join(' ')
}

/** Human-readable dsh plugin command using the native Profile manager. */
export function dshPluginCommand(profile: string, args: readonly string[]): string {
  return ['dsh', ...dshPluginArgs(profile, args)]
    .map(redactPnpmCommandArgument)
    .map(quoteCommandArgument)
    .join(' ')
}

/** True only for pnpm 11's Global Virtual Store link-tree path. */
export function isPnpmGlobalVirtualStorePath(value: string): boolean {
  return /(?:^|[/\\])store[/\\]v11[/\\]links(?:[/\\]|$)/iu.test(value)
}

/**
 * Classify the known dsh/Cordis loader failure without matching unrelated pnpm
 * errors. Both the GVS layout and a loader signature must be present.
 */
export function isKnownPnpmGvsLoaderFailure(output: string): boolean {
  if (!isPnpmGlobalVirtualStorePath(output)) return false
  return /(?:plugin tree failed to load|loader entries failed to apply|cordis(?::|[/\\-])include|cordis-plugin-(?:include|loader))/iu.test(output)
}

/** Node sees the real dsh entry after pnpm's shell/cmd shim. The preload
 * checks that entry and its exact Host version before installing any hooks.
 * Attach only to a terminal boot or restart, never to package operations. */
export function hostBootEnv(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const option = '--import=' + new URL('./gvs-preload.js', import.meta.url).href
  const previous = environment.NODE_OPTIONS ?? ''
  if (previous.split(/\s+/u).includes(option)) return { ...environment }
  return { ...environment, NODE_OPTIONS: previous ? previous + ' ' + option : option }
}
