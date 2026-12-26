import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyStockDsh } from '../scripts/stock-dsh-version.mjs'

const mac = '@deepseek-ai/dsh-cua-macos'
const winLinux = '@deepseek-ai/dsh-cua-windows'
const foreign = process.platform === 'darwin' ? winLinux : mac
const local = process.platform === 'darwin' ? mac : winLinux
const homes = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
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
