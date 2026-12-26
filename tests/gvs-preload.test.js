import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'

const preload = '--import=' + pathToFileURL(resolve('src/gvs-preload.ts')).href
const release = '0.3.0-rc.5'
const platform = 'node-addon-require-builtin-win32-x64-msvc'
const missing = { addon: 'MODULE_NOT_FOUND', schema: 'ERR_MODULE_NOT_FOUND', remote: 'ERR_MODULE_NOT_FOUND' }
const resolved = { addon: 'optional', schema: 'protocol', remote: 'protocol' }

// The loader and the generated schema live in separate package trees from the
// owners of the optional binding and Zod. Keep those boundaries in the fixture.
function fixture({ gvs = true, version = release, direct = false, absent = false, alias } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'seektty-gvs-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  // Exercise two spellings of one Windows directory even with 8.3 names disabled.
  const store = join(root, 'store/v11/links')
  const aliasStore = join(dirname(root), basename(root).toUpperCase(), 'STORE/V11/LINKS')
  function viaAlias(path, source) {
    return alias === source ? path.replace(store, aliasStore) : path
  }
  function write(path, content) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  function pkg(name, version, manifest, files) {
    const address = name.startsWith('@') ? name : join('@', name)
    const modules = join(root, gvs ? 'store/v11/links' : 'node_modules/.pnpm', address, version, 'a'.repeat(64), 'node_modules')
    const dir = join(modules, name)
    write(join(dir, 'package.json'), JSON.stringify({ name, version, ...manifest }))
    for (const [file, body] of Object.entries(files)) write(join(dir, file), body)
    return { name, dir, link(dep) {
      const target = join(modules, dep.name)
      mkdirSync(dirname(target), { recursive: true })
      symlinkSync(viaAlias(dep.dir, 'junctions'), target, process.platform === 'win32' ? 'junction' : 'dir')
    } }
  }
  const cli = pkg('@deepseek-ai/dsh', version, {
    type: 'module', bin: { dsh: 'lib/bin.js' }, dependencies: { 'node-addon-require-builtin': '^0.1.10' },
  }, { 'lib/bin.js': `
    import { createRequire } from 'node:module'
    const require = createRequire(import.meta.url)
    const result = { options: process.env.NODE_OPTIONS ?? null }
    try { result.addon = require('node-addon-require-builtin') } catch (error) { result.addon = error.code }
    try { result.schema = (await import('@deepseek-ai/dsh-web/typert')).default } catch (error) { result.schema = error.code }
    try { result.remote = (await import('@deepseek-ai/dsh-file-reference/remote')).default } catch (error) { result.remote = error.code }
    try { result.other = (await import('@deepseek-ai/dsh-web/other')).default } catch (error) { result.other = error.code }
    try { result.local = require('${platform}') } catch (error) { result.local = error.code }
    for (const url of process.argv.slice(2)) (result.modules ??= []).push((await import(url)).default)
    console.log(JSON.stringify(result))
  ` })
  const builtin = pkg('node-addon-require-builtin', '0.1.10', {
    type: 'commonjs', exports: { '.': './lib/index.js', './package.json': './package.json' },
    dependencies: { 'node-addon-native-custom-loader': '0.1.10' }, optionalDependencies: { [platform]: '0.1.10' },
  }, { 'lib/index.js': "module.exports = require('node-addon-native-custom-loader').load()" })
  const loader = pkg('node-addon-native-custom-loader', '0.1.10', { main: './lib/index.js' }, {
    'lib/index.js': `exports.load = () => require('${platform}').bindingPath`,
  })
  const generated = "import { z } from 'zod'; import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'; export default createTypertRemoteInfo(z)"
  const web = pkg('@deepseek-ai/dsh-web', version, {
    type: 'module', exports: { './typert': './lib/typert.host.js', './other': './lib/other.js' },
    dependencies: { '@deepseek-ai/dsh-typert-protocol': version },
  }, {
    'lib/typert.host.js': generated,
    'lib/other.js': "import { z } from 'zod'; export default z",
  })
  const reference = pkg('@deepseek-ai/dsh-file-reference', version, {
    type: 'module', exports: { './remote': './lib/typert.remote-client.js' },
    peerDependencies: { '@deepseek-ai/dsh-typert-protocol': version },
  }, { 'lib/typert.remote-client.js': generated })
  const protocol = pkg('@deepseek-ai/dsh-typert-protocol', version, {
    type: 'module', exports: { './remote-info': './lib/types/remote-info.js' }, dependencies: { zod: '4.6.6' },
  }, { 'lib/types/remote-info.js': 'export const createTypertRemoteInfo = z => z' })
  cli.link(builtin); builtin.link(loader)
  for (const consumer of [web, reference]) { cli.link(consumer); consumer.link(protocol) }
  if (!absent) {
    builtin.link(pkg(platform, '0.1.10', { main: './index.js' }, { 'index.js': "exports.bindingPath = 'optional'" }))
    protocol.link(pkg('zod', '4.6.6', { type: 'module', exports: { import: './index.js', require: './index.cjs' } },
      { 'index.js': "export const z = 'protocol'", 'index.cjs': "exports.z = 'wrong-condition'" }))
  }
  if (direct) {
    loader.link(pkg(platform, '0.1.11', { main: './index.js' }, { 'index.js': "exports.bindingPath = 'direct'" }))
    web.link(pkg('zod', '4.6.5', { type: 'module', exports: './index.js' }, { 'index.js': "export const z = 'direct'" }))
  }
  const entry = viaAlias(join(cli.dir, 'lib/bin.js'), 'entry')
  return (options = preload, modules = []) => {
    const child = spawnSync(process.execPath, ['--no-global-search-paths', entry, ...modules], {
      cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true,
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: options },
    })
    expect(child.status, child.error?.message ?? child.stderr).toBe(0)
    return JSON.parse(child.stdout)
  }
}

it('repairs the two missing GVS edges only for their original importers and removes its own preload', () => {
  const run = fixture()
  expect(run('')).toMatchObject(missing)
  expect(run()).toEqual({ ...resolved, other: 'ERR_MODULE_NOT_FOUND', local: 'MODULE_NOT_FOUND', options: null })
  expect(run(`--no-warnings ${preload} --stack-trace-limit=8`)).toMatchObject({ ...resolved, options: '--no-warnings --stack-trace-limit=8' })
}, 20_000)
it.runIf(process.platform === 'win32').each(['entry', 'junctions'])(
  'recognizes the same Windows GVS store with an alias in the %s path', alias => {
    expect(fixture({ alias })()).toEqual({
      ...resolved, other: 'ERR_MODULE_NOT_FOUND', local: 'MODULE_NOT_FOUND', options: null,
    })
  },
)
it.runIf(process.platform === 'win32')('keeps a reinstalled GVS Profile on the native path registered by Harness', () => {
  const run = fixture()
  const profile = mkdtempSync(join(tmpdir(), 'seektty-profile-'))
  onTestFinished(() => rmSync(profile, { recursive: true, force: true }))
  function plugin(name) {
    const dir = join(profile, 'store/v11/links/@', name, '1.3.0', 'b'.repeat(64), 'node_modules', name)
    const entry = join(dir, 'index.mjs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(entry, 'export default import.meta.url')
    const alias = join(dirname(profile), basename(profile).toUpperCase())
    const suffix = '?reload=2#profile'
    return {
      request: pathToFileURL(entry.replace(profile, alias)).href + suffix,
      registered: pathToFileURL(realpathSync.native(entry)).href + suffix,
    }
  }
  const tui = plugin('seektty'), other = plugin('other')
  const requests = [tui.request, other.request]
  expect(run('', requests).modules).toEqual(requests)
  expect(run(preload, requests).modules).toEqual([tui.registered, other.request])
})
it.each([
  ['a non-GVS installation', { gvs: false }],
  ['an unrelated Harness release', { version: '0.3.0-rc.4' }],
  ['missing optional binding and Zod', { absent: true }],
])('preserves ordinary Node resolution errors for %s', (_label, options) => {
  expect(fixture(options)()).toMatchObject(missing)
})
it('uses normal package resolution first when the direct dependencies are present', () => {
  expect(fixture({ direct: true })()).toMatchObject({ addon: 'direct', schema: 'direct', remote: 'protocol' })
})
