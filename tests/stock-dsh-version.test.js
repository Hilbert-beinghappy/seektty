import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertStockTuiBoundary, assertStockTuiHelp, stockServicePaths, verifyStockDsh,
} from '../scripts/stock-dsh-version.mjs'

const mac = '@deepseek-ai/dsh-cua-macos'
const winLinux = '@deepseek-ai/dsh-cua-windows'
const foreign = process.platform === 'darwin' ? winLinux : mac
const local = process.platform === 'darwin' ? mac : winLinux
const homes = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('stock Host activation and service identity', () => {
  const help = 'Usage: deepseek [options] [task...]\n  --cwd <path>\n  --resume [sessionId]\n'
  it('accepts the TUI command only when all plugin entries activated', () => {
    expect(() => assertStockTuiHelp(help)).not.toThrow()
    expect(() => assertStockTuiHelp('Usage: dsh [options]')).toThrow(/TUI/)
    expect(() => assertStockTuiHelp(`dsh: warning: 1 entry did not activate\n${help}`)).toThrow(/activate/)
    expect(() => assertStockTuiHelp(`dsh: warning: 2 entries did not activate\n${help}`)).toThrow(/activate/)
    expect(() => assertStockTuiHelp(`No usable native binding found for node-addon-require-builtin\n${help}`)).toThrow()
    expect(() => assertStockTuiHelp(`[ERR_MODULE_NOT_FOUND] Cannot find package 'zod'\n${help}`)).toThrow()
    expect(() => assertStockTuiHelp('store/v11/links plugin tree failed to load --config.enable-global-virtual-store=false')).toThrow()
  })

  it('requires the non-interactive TUI boundary even if unrelated output mentions both modes', () => {
    const boundary = 'deepseek: An interactive TTY with private-mode support is required; use dsh --profile headless for non-interactive tasks'
    expect(() => assertStockTuiBoundary(boundary)).not.toThrow()
    expect(() => assertStockTuiBoundary('deepseek: 需要支持终端私有模式的交互式 TTY；非交互任务请使用 dsh --profile headless')).not.toThrow()
    expect(() => assertStockTuiBoundary('SeekTTY failed to start\ntry dsh --profile headless')).toThrow()
    expect(() => assertStockTuiBoundary(`dsh: plugin tree failed to load\n${boundary}`)).toThrow()
  })

  it('resolves Host services from their declaring bundles even with a shadow CLI-root dependency', () => {
    const root = mkdtempSync(join(tmpdir(), 'seektty-stock-services-'))
    homes.push(root)
    function pkg(dir, name, dependencies = []) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name, main: 'index.js',
        dependencies: Object.fromEntries(dependencies.map(dep => [dep, '0.3.0-rc.5'])),
      }))
      writeFileSync(join(dir, 'index.js'), '')
      return realpathSync(join(dir, 'index.js'))
    }
    const depPath = (dir, name) => join(dir, 'node_modules', name)
    const cordis = '@deepseek-ai/cordis'
    const base = '@deepseek-ai/dsh-base'
    const web = '@deepseek-ai/dsh-web-app'
    const sessions = '@deepseek-ai/dsh-session-store'
    const tools = '@deepseek-ai/dsh-tools'
    const controller = '@deepseek-ai/dsh-api-session-controller'
    const cli = pkg(root, '@deepseek-ai/dsh', [cordis, base, web])
    const baseDir = depPath(root, base)
    const webDir = depPath(root, web)
    pkg(baseDir, base, [sessions, tools])
    pkg(webDir, web, [controller])
    pkg(depPath(root, tools), tools)
    const expected = {
      [cordis]: pkg(depPath(root, cordis), cordis),
      [sessions]: pkg(depPath(baseDir, sessions), sessions),
      [tools]: pkg(depPath(baseDir, tools), tools),
      [controller]: pkg(depPath(webDir, controller), controller),
    }
    expect(stockServicePaths(cli)).toEqual(expected)
    pkg(depPath(baseDir, tools), '@example/wrong-package')
    expect(() => stockServicePaths(cli)).toThrow(/Unexpected package/)
    pkg(baseDir, base, [sessions])
    expect(() => stockServicePaths(cli)).toThrow(/dsh-tools/)
  })
})

// Exercise the CLI preload and dependency resolution, including the distinction
// between an absent optional package and one with an invalid installed entry.
function installation(name, { section = 'optionalDependencies', installed, version = '0.3.0-rc.5' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'seektty-stock-closure-'))
  homes.push(root)
  const cli = join(root, 'bin.js')
  writeFileSync(cli, `#!/usr/bin/env node\nconsole.log('${version}')\n`, { mode: 0o755 })
  const bin = process.platform === 'win32' ? join(root, 'dsh.cmd') : cli
  if (bin !== cli) writeFileSync(bin, '@node "%~dp0bin.js" %*\r\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', version, bin: './bin.js', [section]: { [name]: version },
  }))
  if (installed) {
    const pkg = join(root, 'node_modules', name)
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version, ...installed }))
  }
  return { root, bin, target: { version, overrides: { [name]: version } } }
}

function fixture(name, options) {
  const { bin, target } = installation(name, options)
  return () => verifyStockDsh(bin, target)
}

describe('stock dsh platform-specific optional packages', () => {
  it('permits the audited optional package for another OS only when absent', () => {
    expect(fixture(foreign)().packageCount).toBe(1)
  })

  it.runIf(['linux', 'win32', 'darwin'].includes(process.platform))('requires the package for the current OS', () => {
    expect(fixture(local)).toThrow(/incomplete/)
  })

  it('does not exempt other optional packages', () => {
    expect(fixture('@deepseek-ai/dsh-cua-new')).toThrow(/incomplete/)
  })

  it('cannot satisfy the closure with a dependency from a pnpm shim’s NODE_PATH', () => {
    const name = '@deepseek-ai/dsh-ambient-fixture'
    const { root, bin, target } = installation(name)
    const ambient = join(root, 'ambient')
    mkdirSync(join(ambient, name), { recursive: true })
    writeFileSync(join(ambient, name, 'package.json'), JSON.stringify({ name, version: target.version }))
    // Node captures NODE_PATH at startup. Exercise real resolution without
    // modifying the Vitest worker's process-wide module lookup paths.
    const script = `
      import { createRequire } from 'node:module'
      import { verifyStockDsh } from ${JSON.stringify(new URL('../scripts/stock-dsh-version.mjs', import.meta.url).href)}
      const [bin, name, target] = process.argv.slice(1)
      console.log(createRequire(bin).resolve(name + '/package.json'))
      verifyStockDsh(bin, JSON.parse(target))
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, bin, name, JSON.stringify(target)], {
      encoding: 'utf8', env: { ...process.env, NODE_PATH: ambient },
    })
    expect(result.stdout).toContain(ambient)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(`closure is incomplete: ${name}`)
  })

  it('does not exempt a required edge to a platform package', () => {
    expect(fixture(foreign, { section: 'dependencies' })).toThrow(/Cannot find module/)
  })

  it('requires a declared optional dependency on the audited release', () => {
    expect(fixture(foreign, { section: 'devDependencies' })).toThrow(/incomplete/)
    expect(fixture(foreign, { version: '0.3.0-rc.6' })).toThrow(/incomplete/)
  })

  it('checks versions even for a foreign package when installed', () => {
    expect(fixture(foreign, { installed: { version: '0.3.0-rc.4' } })).toThrow(/closure mismatch/)
  })

  it('rejects a broken installed package even when it targets another OS', () => {
    expect(fixture(foreign, { installed: { exports: './missing.js' } })).toThrow(/missing\.js/)
  })
})
