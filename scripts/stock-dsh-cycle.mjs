#!/usr/bin/env node

import crossSpawn from 'cross-spawn'
import { existsSync, readFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Worker } from 'node:worker_threads'
import {
  assertStockPluginActivation, assertStockTuiBoundary, assertStockTuiHelp, stockServicePaths, verifyStockDsh,
} from './stock-dsh-version.mjs'
import { moduleFileIdentity, physicalModuleIdentity } from './module-file-identity.mjs'

const dsh = process.env.DSH_BIN?.trim()
const pluginSpec = process.env.SEEKTTY_SPEC?.trim()
const spawnSync = crossSpawn.sync
const pnpmGvsFlag = '--config.enable-global-virtual-store=false'
const { values } = parseArgs({ options: {
  'gvs-preload': { type: 'string' },
  'profile-gvs': { type: 'boolean', default: false },
} })
const profileGvs = values['profile-gvs']
const preload = values['gvs-preload']

if (!dsh || !pluginSpec) {
  process.stderr.write('用法：DSH_BIN=/path/to/dsh SEEKTTY_SPEC=/path/to/seektty.tgz pnpm test:stock\n')
  process.exit(2)
}

// Reject a CLI whose caret dependencies drifted to another prerelease before
// installing the candidate or claiming an exact-version lifecycle pass.
const stock = verifyStockDsh(dsh)
process.stdout.write(`Verified official dsh ${stock.version}: ${stock.packageCount} exact dsh packages\n`)

const home = mkdtempSync(join(tmpdir(), 'seektty-stock-cycle-'))
const packedRoot = mkdtempSync(join(tmpdir(), 'seektty-packed-launcher-'))
const launcherHome = mkdtempSync(join(tmpdir(), 'seektty-launcher-home-'))
// Stock Profiles use a hoisted linker. A true GVS fixture also needs the
// isolated linker, otherwise the package itself never enters the link tree.
// Keep any TEMP alias in the junction target so the launcher must reconcile
// it with the native path Harness registers, including after reinstallation.
const profileStore = join(home, 'store')
const profileFlags = profileGvs
  ? ['--config.enable-global-virtual-store=true', '--config.node-linker=isolated', '--store-dir', profileStore]
  : [pnpmGvsFlag]
// A machine-wide NODE_PATH can make stock dsh resolve a global SeekTTY before
// the candidate installed in this isolated Profile, invalidating the test.
const environment = {
  ...process.env, NODE_PATH: undefined, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1',
  ...(preload === undefined ? {} : {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(' '),
  }),
}

function run(args) {
  const result = spawnSync(resolve(dsh), args, {
    env: environment,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 180_000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`dsh ${args.join(' ')} 退出码 ${result.status}\n${result.stdout}\n${result.stderr}`)
  }
  return `${result.stdout}${result.stderr}`
}

function assertFullBootReachesTui() {
  const result = spawnSync(resolve(dsh), ['--profile', 'tui'], {
    env: environment,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  })
  if (result.error) throw result.error
  assertStockTuiBoundary(`${result.stdout}${result.stderr}`)
}

function profileManifest() {
  return JSON.parse(readFileSync(join(home, 'profiles', 'tui', 'package.json'), 'utf8'))
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function assertPackedLauncher() {
  writeFileSync(join(packedRoot, 'package.json'), JSON.stringify({ private: true }))
  const install = spawnSync('pnpm', [
    'add',
    pnpmGvsFlag,
    '--dir', packedRoot,
    '--prod',
    '--ignore-scripts',
    '--config.auto-install-peers=false',
    pluginSpec,
  ], {
    env: { ...process.env, NODE_PATH: undefined },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (install.error) throw install.error
  assert(install.status === 0, `packed launcher 隔离安装失败：\n${install.stdout}\n${install.stderr}`)

  const installedScope = join(packedRoot, 'node_modules', '@deepseek-ai')
  const installedHostPackages = existsSync(installedScope) ? readdirSync(installedScope).sort() : []
  assert(
    installedHostPackages.length === 0,
    `packed launcher 不得携带官方 Host 包：${installedHostPackages.join(', ')}`,
  )

  const launcher = join(packedRoot, 'node_modules', '.bin', 'deepseek')
  const launcherEnvironment = {
    ...process.env,
    NODE_PATH: undefined,
    NODE_OPTIONS: undefined,
    DSH_BIN: resolve(dsh),
    DSH_HOME: launcherHome,
    SEEKTTY_SPEC: pluginSpec,
    SEEKTTY_UPDATE: 'off',
  }
  const version = spawnSync(launcher, ['--version'], {
    env: launcherEnvironment,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (version.error) throw version.error
  const versionOutput = `${version.stdout}${version.stderr}`
  assert(version.status === 0 && versionOutput.includes('seektty'), `packed deepseek --version 失败：\n${versionOutput}`)

  const check = spawnSync(launcher, ['--check-dsh'], {
    env: { ...launcherEnvironment, SEEKTTY_UPDATE: 'auto' },
    encoding: 'utf8',
    timeout: 15000,
  })
  if (check.error) throw check.error
  assert(check.status === 0 && check.stdout.includes(stock.version) && check.stdout.includes('seektty@'),
    `packed deepseek --check-dsh 失败：\n${check.stdout}${check.stderr}`)
  assert(!existsSync(join(launcherHome, 'profiles')), '版本检查不得初始化 Profile')

  const launch = spawnSync(launcher, [], {
    env: launcherEnvironment,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 180_000,
  })
  if (launch.error) throw launch.error
  assertStockTuiBoundary(`${launch.stdout}${launch.stderr}`)
}

function assertOfficialModuleIdentity() {
  const profileModules = join(home, 'profiles', 'tui', 'node_modules')
  const profileScope = join(profileModules, '@deepseek-ai')
  const shadowed = existsSync(profileScope) ? readdirSync(profileScope).sort() : []
  assert(
    shadowed.length === 0,
    `SeekTTY 不得把官方 Host 包物理安装进 Profile：${shadowed.join(', ')}`,
  )

  // Node follows the installed package's real path into pnpm's virtual store.
  // Probe from that same directory, not the lexical node_modules symlink path.
  const packageDir = realpathSync(join(profileModules, 'seektty'))
  if (profileGvs) {
    // Expand Windows short names for containment only. The probe must keep
    // the same module URL spelling that the Host registered for this plugin.
    const links = realpathSync.native(join(profileStore, 'v11', 'links'))
    assert(realpathSync.native(packageDir).startsWith(links + sep), `Profile plugin did not resolve inside its isolated GVS: ${packageDir}`)
  }
  const probe = join(packageDir, 'identity-probe.mjs')
  const overlay = join(home, 'identity-probe.patch.yml')
  const paths = stockServicePaths(stock.entry)
  const names = Object.keys(paths)
  const expected = Object.fromEntries(names.map(name => [name, moduleFileIdentity(paths[name])]))
  writeFileSync(probe, `
import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Service } from '@deepseek-ai/cordis';
import { SessionStore } from '@deepseek-ai/dsh-session-store';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { SessionController } from '@deepseek-ai/dsh-api-session-controller';
export const inject = ['sessions', 'tools', 'sessionController'];
export function apply(ctx) {
  if (!(ctx.sessions instanceof SessionStore) || !(ctx.tools instanceof ToolRuntime)
    || !(ctx.sessionController instanceof SessionController) || !(ctx.sessionController instanceof Service)) {
    throw new Error('Official Host service identity split');
  }
  const identity = ${physicalModuleIdentity.toString()};
  const paths = Object.fromEntries(${JSON.stringify(names)}.map(name => [name, realpathSync(fileURLToPath(import.meta.resolve(name)))]));
  const actual = Object.fromEntries(${JSON.stringify(names)}.map(name => [name, identity(statSync, paths[name])]));
  if (JSON.stringify(actual) !== ${JSON.stringify(JSON.stringify(expected))}) throw new Error('Official Host resolution identity split: ' + JSON.stringify({ paths, actual, expected: ${JSON.stringify(expected)} }));
  console.log('SEEKTTY_OFFICIAL_IDENTITY_OK');
}
`)
  writeFileSync(overlay, `- insert:\n    - id: seektty-identity-probe\n      name: ${JSON.stringify(probe)}\n`)
  const result = spawnSync(resolve(dsh), ['--profile', 'tui', '--patch', overlay], {
    env: environment, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60000,
  })
  if (result.error) throw result.error
  const output = `${result.stdout}${result.stderr}`
  assert(output.includes('SEEKTTY_OFFICIAL_IDENTITY_OK'), `官方加载器内模块身份验证失败：\n${output}`)
  assertStockPluginActivation(output)
}

async function assertNativePreparationWorker() {
  const worker = new Worker(join(home, 'profiles', 'tui', 'node_modules', 'seektty', 'lib', 'native-markdown-worker.js'))
  let timeout
  try {
    const page = await new Promise((resolvePage, reject) => {
      timeout = setTimeout(() => reject(new Error('Packed native worker did not respond')), 30000)
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error(`Packed native worker exited: ${code}`)))
      worker.once('message', resolvePage)
      worker.postMessage({ next: true })
    })
    assert(page.done === true && page.total === 0 && page.lines.length === 0, 'Packed native worker protocol failed')
  } finally { clearTimeout(timeout); await worker.terminate() }
}

try {
  assertPackedLauncher()
  run(['plugin', '--profile', 'tui', 'add', ...profileFlags, pluginSpec])
  let manifest = profileManifest()
  assert(manifest.dependencies?.seektty !== undefined, 'add 后 Profile 缺少 seektty 依赖')
  assert(manifest.dsh?.profile?.bundles?.includes('seektty'), 'add 后 Bundle 未进入 Profile')

  let dump = run(['--profile', 'tui', '--dump-config'])
  assert(dump.includes('id: tui-runner') && dump.includes('name: seektty'), 'add 后 dump-config 未挂载 TUI entry')
  assertOfficialModuleIdentity()
  await assertNativePreparationWorker()
  assertStockTuiHelp(run(['--profile', 'tui', '--help']))
  assertFullBootReachesTui()

  run(['plugin', '--profile', 'tui', 'remove', ...profileFlags, 'seektty'])
  manifest = profileManifest()
  assert(manifest.dependencies?.seektty === undefined, 'remove 后仍存在 seektty 依赖')
  assert(!manifest.dsh?.profile?.bundles?.includes('seektty'), 'remove 后 Bundle 仍在 Profile')
  dump = run(['--profile', 'tui', '--dump-config'])
  assert(!dump.includes('seektty'), 'remove 后 dump-config 仍包含 TUI entry')

  run(['plugin', '--profile', 'tui', 'add', ...profileFlags, pluginSpec])
  const help = run(['--profile', 'tui', '--help'])
  assertOfficialModuleIdentity()
  await assertNativePreparationWorker()
  assertStockTuiHelp(help)
  assertFullBootReachesTui()
  process.stdout.write(`stock dsh 插拔契约通过：${home} (Profile GVS=${profileGvs})\n`)
} finally {
  rmSync(home, { recursive: true, force: true })
  rmSync(packedRoot, { recursive: true, force: true })
  rmSync(launcherHome, { recursive: true, force: true })
}
