/** Verify the installed official CLI and every resolved internal dsh package. */
import crossSpawn from 'cross-spawn'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { load } from 'js-yaml'

const repository = resolve(import.meta.dirname, '..')
const nativeName = name => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')

// npm omits these optional packages according to their published "os" fields.
// dsh-cua-windows also ships on Linux. Re-audit both rules when changing dsh.
function excludedByPlatform(name, version) {
  if (version !== '0.4.0-rc.1') return false
  if (name === '@deepseek-ai/dsh-cua-macos') return process.platform !== 'darwin'
  if (name === '@deepseek-ai/dsh-cua-windows') return !['linux', 'win32'].includes(process.platform)
  return false
}

export function stockDshTarget(root = repository) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const version = manifest.dsh?.compatibility?.tested
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version)) {
    throw new Error('Invalid dsh.compatibility.tested')
  }
  const workspace = load(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
  const overrides = Object.fromEntries(Object.entries(workspace?.overrides ?? {})
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-')).sort(([a], [b]) => a.localeCompare(b)))
  if (Object.keys(overrides).length === 0 || Object.values(overrides).some(value => value !== version)) {
    throw new Error(`The workspace dsh closure must be pinned exactly to ${version}`)
  }
  return { version, overrides }
}

function packageForEntry(entry, name) {
  let directory = dirname(realpathSync(entry))
  while (true) {
    const path = join(directory, 'package.json')
    if (existsSync(path)) {
      const manifest = JSON.parse(readFileSync(path, 'utf8'))
      if (manifest.name === name) return { directory, path, manifest }
    }
    const parent = dirname(directory)
    if (parent === directory) throw new Error(`Cannot locate ${name} for ${entry}`)
    directory = parent
  }
}

// pnpm's executable shims add the invoking workspace's store to NODE_PATH.
// Only count dependencies installed along the declaring package's own lookup
// chain. A dangling symlink is present and must fail normal resolution.
function locallyInstalled(from, name) {
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules' && lstatSync(join(dir, 'node_modules', name), { throwIfNoEntry: false })) return true
    if (dirname(dir) === dir) return false
  }
}

function resolvePackage(from, name) {
  const require = createRequire(from)
  let path
  try { path = require.resolve(`${name}/package.json`) } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
    return packageForEntry(require.resolve(name), name)
  }
  path = realpathSync(path)
  return { directory: dirname(path), path, manifest: JSON.parse(readFileSync(path, 'utf8')) }
}

/** Service entry points as seen by the stock CLI and its declaring bundles.
 * A strict pnpm graph does not hoist these transitive packages to the CLI. */
export function stockServicePaths(entry) {
  const cli = packageForEntry(entry, '@deepseek-ai/dsh')
  function declared(owner, name) {
    if (!Object.hasOwn(owner.manifest.dependencies ?? {}, name) || !locallyInstalled(owner.path, name)) {
      throw new Error(`Missing declared service dependency ${name} in ${owner.manifest.name}`)
    }
    const dependency = resolvePackage(owner.path, name)
    if (dependency.manifest.name !== name) throw new Error(`Unexpected package at ${dependency.path}, expected ${name}`)
    return dependency
  }
  const base = declared(cli, '@deepseek-ai/dsh-base')
  const web = declared(cli, '@deepseek-ai/dsh-web-app')
  return Object.fromEntries([
    [cli, '@deepseek-ai/cordis'],
    [base, '@deepseek-ai/dsh-session-store'],
    [base, '@deepseek-ai/dsh-tools'],
    [web, '@deepseek-ai/dsh-api-session-controller'],
  ].map(([owner, name]) => {
    declared(owner, name)
    return [name, realpathSync(createRequire(owner.path).resolve(name))]
  }))
}

/** A loader warning can accompany a zero exit status and partial help. */
export function assertStockPluginActivation(output) {
  if (/did not activate|failed to import|plugin tree failed to load|host preparation failed|loader entries failed to apply/iu.test(output)
    || /No usable native binding found|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/iu.test(output)) {
    throw new Error(`Stock Host did not activate the complete SeekTTY TUI:\n${output}`)
  }
}

export function assertStockTuiHelp(output) {
  assertStockPluginActivation(output)
  if (!/^Usage: deepseek\b/mu.test(output) || !output.includes('--cwd') || !output.includes('--resume')) {
    throw new Error(`Stock Host did not print the complete SeekTTY TUI help:\n${output}`)
  }
}

export function assertStockTuiBoundary(output) {
  assertStockPluginActivation(output)
  if (!/\bTTY\b[^\r\n]*\bdsh --profile headless\b/u.test(output)) {
    throw new Error(`Stock Host did not reach SeekTTY's non-interactive TUI boundary:\n${output}`)
  }
}

/**
 * Resolve from actual installed package locations, not a lockfile or CLI banner
 * alone. The read-only preload identifies the Node entry behind .cmd/pnpm shims.
 * No official package file or normal DSH_HOME is changed.
 */
export function verifyStockDsh(dsh, target = stockDshTarget()) {
  const home = mkdtempSync(join(tmpdir(), 'seektty-stock-version-'))
  const marker = 'SEEKTTY_STOCK_DSH_ENTRY='
  const probe = `process.stderr.write(${JSON.stringify(marker)} + JSON.stringify(process.argv[1]) + '\\n')`
  const preload = `--import=data:text/javascript;base64,${Buffer.from(probe).toString('base64')}`
  let result
  try {
    result = crossSpawn.sync(resolve(dsh), ['--version'], {
      env: { ...process.env, NODE_PATH: undefined, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', SEEKTTY_UPDATE: 'off',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ') },
      encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 30000,
    })
  } finally { rmSync(home, { recursive: true, force: true }) }
  if (result.error) throw result.error
  if (result.status !== 0 || result.stdout.trim() !== target.version) {
    throw new Error(`Expected official dsh ${target.version}; CLI exited ${result.status} with ${JSON.stringify(result.stdout.trim())}`)
  }
  const entries = result.stderr.split(/\r?\n/u).filter(line => line.startsWith(marker))
    .map(line => JSON.parse(line.slice(marker.length)))
  let cli
  for (const entry of entries) {
    if (typeof entry !== 'string') continue
    try { cli = packageForEntry(entry, '@deepseek-ai/dsh') } catch { continue }
  }
  if (cli === undefined) throw new Error('The dsh executable did not resolve to the official @deepseek-ai/dsh package')
  // Resolve each dependency from its declaring package. In pnpm's strict/GVS
  // graph a transitive dependency is not necessarily visible from the CLI root.
  const pending = [cli]
  const seen = new Map()
  const omitted = new Set()
  while (pending.length > 0) {
    const item = pending.pop()
    if (seen.has(item.path)) continue
    const { name, version, dependencies = {}, optionalDependencies = {}, peerDependencies = {}, peerDependenciesMeta = {} } = item.manifest
    if (!nativeName(name) || version !== target.version) {
      throw new Error(`Stock dsh closure mismatch: ${name}@${version}, expected ${target.version} (${item.path})`)
    }
    seen.set(item.path, name)
    for (const dependency of new Set([...Object.keys(dependencies), ...Object.keys(optionalDependencies), ...Object.keys(peerDependencies)])) {
      if (!nativeName(dependency)) continue
      const optional = Object.hasOwn(optionalDependencies, dependency)
        || (!Object.hasOwn(dependencies, dependency) && peerDependenciesMeta[dependency]?.optional === true)
      if (!locallyInstalled(item.path, dependency)) {
        if (!optional) throw new Error(`Cannot find module ${dependency} from ${item.path}`)
        if (Object.hasOwn(optionalDependencies, dependency) && excludedByPlatform(dependency, target.version)) {
          omitted.add(dependency)
        }
        continue
      }
      pending.push(resolvePackage(item.path, dependency))
    }
  }
  const names = new Set(seen.values())
  const missing = Object.keys(target.overrides).filter(name => !names.has(name) && !omitted.has(name))
  if (missing.length > 0) throw new Error(`The installed dsh closure is incomplete: ${missing.join(', ')}`)
  const entry = resolve(cli.directory, typeof cli.manifest.bin === 'string' ? cli.manifest.bin : cli.manifest.bin.dsh)
  return { version: target.version, entry, packageDirectory: cli.directory, packageCount: seen.size }
}
