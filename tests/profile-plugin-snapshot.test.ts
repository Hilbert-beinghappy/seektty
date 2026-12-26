import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DEFAULT_PROFILE_BUNDLES, PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { ProfilePluginManager } from '../src/host/profile-plugin-manager.ts'
import { PluginMarketplace } from '../src/host/plugin-marketplace.ts'

function profileHome() {
  const home = mkdtempSync(join(tmpdir(), 'seektty-profile-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  return home
}

describe('profile plugin snapshot (task 5.3)', () => {
  it('reuses the same snapshot object until the Profile manifest changes', () => {
    const home = profileHome()
    const manager = new ProfilePluginManager({
      profile: 'tui',
      installAnchor: home,
      home,
    })
    const first = manager.snapshot()
    const second = manager.snapshot()
    expect(second).toBe(first)
    const manifestPath = join(manager.dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, description: 'changed' }, null, 2)}\n`)
    const third = manager.snapshot()
    expect(third).not.toBe(first)
    expect(third.profile).toBe('tui')
    writeFileSync(join(manager.dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
    const afterLock = manager.snapshot()
    expect(afterLock).not.toBe(third)
    mkdirSync(join(manager.dir, 'node_modules'))
    writeFileSync(join(manager.dir, 'node_modules', '.modules.yaml'), 'hoisted: {}\n')
    const afterModules = manager.snapshot()
    expect(afterModules).not.toBe(afterLock)
  })

  it.each([['!!js', true], ['!unknown', false]] as const)('uses the native %s tag policy before and after installation', async (tag, valid) => {
    const home = profileHome()
    const manager = new ProfilePluginManager({ profile: 'tui', installAnchor: home, home })
    manager.ensureProfile()
    const dir = join(manager.dir, 'node_modules', 'fixture-bundle')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'fixture-bundle', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(dir, 'cordis.patch.yml'), `- id: tools\n  config:\n    mode: ${tag} process.env.DSH_TOOLS_MODE\n`)
    writeFileSync(join(manager.dir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-tui', dependencies: { 'fixture-bundle': '1.0.0' },
      dsh: { profile: { bundles: ['fixture-bundle'] } },
    }))
    const marketplace = new PluginMarketplace({ cwd: home, resolveCredential: async () => undefined })
    expect((await marketplace.inspect(dir, [])).patchValid).toBe(valid)
    expect(manager.snapshot().plugins[0]).toMatchObject({ name: 'fixture-bundle', bundle: true, patchValid: valid })
  })
})

describe('native Profile template lifecycle', () => {
  it.each(Object.entries(PROFILE_TEMPLATES))('preserves the official %s bundle order', (templateName, template) => {
    const home = profileHome()
    const manager = new ProfilePluginManager({ profile: 'tui', installAnchor: home, home })
    expect(manager.listProfiles()).toContainEqual(expect.objectContaining({ name: templateName, initialized: false }))
    manager.createProfile(templateName)
    const manifest = JSON.parse(readFileSync(join(home, 'profiles', templateName, 'package.json'), 'utf8'))
    expect(manifest.dsh.profile.bundles).toEqual(template.bundles)
    expect(manifest.dsh.profile).not.toHaveProperty('patchReload')
  })

  it('uses the native default for a custom profile on both first access and explicit creation', () => {
    const home = profileHome()
    const manager = new ProfilePluginManager({ profile: 'custom-first', installAnchor: home, home })
    expect(manager.snapshot().bundles).toEqual(DEFAULT_PROFILE_BUNDLES)
    const created = manager.createProfile('custom-second')
    const manifest = JSON.parse(readFileSync(join(created.dir, 'package.json'), 'utf8'))
    expect(manifest.dsh.profile.bundles).toEqual(DEFAULT_PROFILE_BUNDLES)
  })
})
