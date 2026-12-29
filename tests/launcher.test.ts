import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DSH_SPAWN_OPTIONS,
  installed,
  internals,
  launch,
  launcherArgs,
  maybeAutoUpdate,
  run,
} from '../src/bin.ts'
import { PACKAGE_VERSION, defaultPluginSpec } from '../src/dsh-compat.ts'
import { PNPM_GVS_CONFIG_ARG } from '../src/pnpm-compat.ts'

const temporaryHomes: string[] = []

function temporaryHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'seektty-launcher-'))
  temporaryHomes.push(home)
  vi.stubEnv('DSH_HOME', home)
  return home
}

function writeProfile(home: string, profile: string, dependencies: Record<string, string>): void {
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${profile}`,
    private: true,
    dependencies,
  }))
}

const defaultSpawnSync = internals.spawnSync

function stubChineseLocale(): void {
  vi.stubEnv('LANGUAGE', '')
  vi.stubEnv('LC_ALL', '')
  vi.stubEnv('LC_MESSAGES', '')
  vi.stubEnv('LANG', 'zh_CN.UTF-8')
}

afterEach(() => {
  vi.restoreAllMocks()
  internals.spawnSync = defaultSpawnSync
  vi.unstubAllEnvs()
  for (const home of temporaryHomes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('launcher arguments', () => {
  it('uses the tui Profile and preserves Surface arguments by default', () => {
    expect(launcherArgs(['--cwd', '../project', '--resume', 'session-1', '检查项目'])).toEqual({
      profile: 'tui',
      inner: ['--cwd', '../project', '--resume', 'session-1', '检查项目'],
    })
  })

  it('removes both supported Profile flag forms before forwarding', () => {
    expect(launcherArgs(['--profile=team', '--cwd', '.'])).toEqual({
      profile: 'team',
      inner: ['--cwd', '.'],
    })
    expect(launcherArgs(['--profile', 'review', '--resume'])).toEqual({
      profile: 'review',
      inner: ['--resume'],
    })
  })

  it('rejects an empty Profile name', () => {
    stubChineseLocale()
    expect(() => launcherArgs(['--profile'])).toThrow('--profile 需要一个 Profile 名称')
    expect(() => launcherArgs(['--profile='])).toThrow('--profile 需要一个 Profile 名称')
  })

  it('uses launch env, not the process environment, for argument errors', () => {
    expect(() => launcherArgs(['--profile'], { LANG: 'en_US.UTF-8' }))
      .toThrow('--profile requires a Profile name')
  })
})

describe('launcher provisioning', () => {
  it('uses the supplied DSH_HOME instead of the process environment', () => {
    temporaryHome()
    const suppliedHome = mkdtempSync(join(tmpdir(), 'seektty-launcher-supplied-'))
    temporaryHomes.push(suppliedHome)
    writeProfile(suppliedHome, 'tui', { seektty: PACKAGE_VERSION })
    const execute = vi.fn(() => 0)

    expect(launch([], { DSH_HOME: suppliedHome, DSH_BIN: '/stock/dsh' }, execute)).toBe(0)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith('/stock/dsh', ['--profile', 'tui'])
  })

  it('recognizes only a Profile that already contains seektty', () => {
    const home = temporaryHome()
    expect(installed('tui')).toBe(false)
    writeProfile(home, 'tui', { other: '1.0.0' })
    expect(installed('tui')).toBe(false)
    writeProfile(home, 'tui', { 'deepseek-tui': '0.1.0' })
    expect(installed('tui')).toBe(false)
    writeProfile(home, 'tui', { seektty: '0.1.0' })
    expect(installed('tui')).toBe(true)
  })

  it('provisions a missing Profile once, then boots stock dsh', () => {
    const home = temporaryHome()
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const execute = (command: string, args: readonly string[]): number => {
      calls.push({ command, args })
      if (args[0] === 'plugin') writeProfile(home, 'team', { seektty: 'file:/plugin.tgz' })
      return 0
    }

    expect(launch(
      ['--profile', 'team', '--cwd', '/workspace'],
      { DSH_BIN: '/stock/dsh', SEEKTTY_SPEC: '/plugin.tgz' },
      execute,
    )).toBe(0)
    expect(calls).toEqual([
      {
        command: '/stock/dsh',
        args: ['plugin', '--profile', 'team', 'add', PNPM_GVS_CONFIG_ARG, '/plugin.tgz'],
      },
      {
        command: '/stock/dsh',
        args: ['--profile', 'team', '--cwd', '/workspace'],
      },
    ])
  })

  it('replaces the legacy Bundle before booting', () => {
    const home = temporaryHome()
    writeProfile(home, 'tui', { 'deepseek-tui': '0.1.0' })
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const execute = (command: string, args: readonly string[]): number => {
      calls.push({ command, args })
      if (args[0] === 'plugin' && args[3] === 'remove') writeProfile(home, 'tui', {})
      if (args[0] === 'plugin' && args[3] === 'add') writeProfile(home, 'tui', { seektty: '0.1.0' })
      return 0
    }

    expect(launch([], { DSH_BIN: '/stock/dsh' }, execute)).toBe(0)
    expect(calls.map(call => call.args)).toEqual([
      ['plugin', '--profile', 'tui', 'remove', PNPM_GVS_CONFIG_ARG, 'deepseek-tui'],
      ['plugin', '--profile', 'tui', 'add', PNPM_GVS_CONFIG_ARG, defaultPluginSpec(PACKAGE_VERSION)],
      ['--profile', 'tui'],
    ])
  })

  it('does not boot when native plugin installation fails', () => {
    temporaryHome()
    const calls: readonly string[][] = []
    const mutableCalls = calls as string[][]
    const execute = (_command: string, args: readonly string[]): number => {
      mutableCalls.push([...args])
      return 17
    }

    expect(launch([], { DSH_BIN: '/stock/dsh', DEEPSEEK_TUI_SPEC: '/legacy-plugin.tgz' }, execute)).toBe(17)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.slice(0, 4)).toEqual(['plugin', '--profile', 'tui', 'add'])
    expect(calls[0]?.slice(4)).toEqual([PNPM_GVS_CONFIG_ARG, '/legacy-plugin.tgz'])
  })

  it('preserves an unrelated exit without blaming the visible GVS layout', () => {
    const home = temporaryHome()
    writeProfile(home, 'tui', { seektty: PACKAGE_VERSION })
    const binDir = join(home, 'store', 'v11', 'links', 'host', 'bin')
    mkdirSync(binDir, { recursive: true })
    const dsh = join(binDir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    writeFileSync(dsh, '')
    const errors: string[] = []
    expect(launch([], { DSH_HOME: home, DSH_BIN: dsh, LANG: 'en_US.UTF-8' }, () => 19, () => {}, chunk => {
      errors.push(chunk)
    })).toBe(19)
    expect(errors).toEqual([])
  })

  it('passes the resolver only to the Host and preserves the caller environment', () => {
    vi.stubEnv('NODE_OPTIONS', '--no-warnings')
    const spawn = vi.fn(() => ({ status: 0, signal: null }))
    internals.spawnSync = spawn
    run('dsh', ['--profile', 'tui'])
    run('pnpm', ['--version'])
    run('dsh', ['plugin', '--profile', 'tui', 'add', 'seektty'])
    expect(spawn).toHaveBeenNthCalledWith(1, 'dsh', ['--profile', 'tui'], {
      ...DSH_SPAWN_OPTIONS,
      env: expect.objectContaining({ NODE_OPTIONS: expect.stringMatching(/^--no-warnings --import=file:.*\/gvs-preload\.js$/) }),
    })
    expect(spawn).toHaveBeenNthCalledWith(2, 'pnpm', ['--version'], DSH_SPAWN_OPTIONS)
    expect(spawn).toHaveBeenNthCalledWith(3, 'dsh', expect.any(Array), DSH_SPAWN_OPTIONS)
    expect(process.env.NODE_OPTIONS).toBe('--no-warnings')
  })

  it('prints version and skips spawning dsh', () => {
    const execute = vi.fn(() => 1)
    const chunks: string[] = []
    expect(launch(['--version'], { LANG: 'en_US.UTF-8' }, execute, chunk => { chunks.push(chunk) })).toBe(0)
    expect(execute).not.toHaveBeenCalled()
    expect(chunks.join('')).toContain(`seektty ${PACKAGE_VERSION}`)
    expect(chunks.join('')).toContain('Requires dsh >= 0.4.0-rc.1')
    expect(chunks.join('')).toContain('pins dsh peers to 0.4.0-rc.1')
    expect(chunks.join('')).toContain('deepseek --check-dsh')
  })
})

describe('explicit dsh compatibility check', () => {
  function check(version: string | undefined, environment: NodeJS.ProcessEnv = {}, args = ['--check-dsh']) {
    const read = vi.spyOn(internals, 'readInstalledDshVersion').mockReturnValue(version)
    const execute = vi.fn(() => 77)
    const chunks: string[] = []
    const write = (chunk: string) => { chunks.push(chunk) }
    const status = launch(args, { LANG: 'en', DSH_HOME: temporaryHome(), ...environment }, execute, write, write)
    expect(execute).not.toHaveBeenCalled()
    return { read, status, text: chunks.join('') }
  }

  it('checks the launcher package against PATH even when the Profile manifest is unreadable', () => {
    const home = temporaryHome()
    writeProfile(home, 'tui', {})
    writeFileSync(join(home, 'profiles', 'tui', 'package.json'), '{')
    const { status, text, read } = check('0.4.0-rc.1', { DSH_HOME: home })
    expect(status).toBe(0)
    expect(read).toHaveBeenCalledExactlyOnceWith('dsh', expect.any(Object))
    expect(text).toContain(`seektty@${PACKAGE_VERSION}`)
    expect(text).toContain('0.4.0-rc.1')
    expect(text).toMatch(/match/i)
  })

  it.each(['0.2.0-rc.2', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0-rc.6', '0.4.0-rc.2'])('identifies peer mismatch for %s', version => {
    const { status, text, read } = check(version, { DSH_BIN: ' custom-dsh ', SEEKTTY_SPEC: 'file:personal.tgz' })
    expect(status).toBe(1)
    expect(read).toHaveBeenCalledExactlyOnceWith('custom-dsh', expect.any(Object))
    expect(text).toContain(version)
    expect(text).toContain('0.4.0-rc.1')
    expect(text).toContain('DSH_BIN')
    expect(text).not.toContain('personal.tgz')
  })

  it('distinguishes an unavailable Host from an incompatible version in Chinese', () => {
    const { status, text } = check(undefined, { LANG: 'zh_CN' })
    expect(status).toBe(2)
    expect(text).toContain('无法')
    expect(text).toContain('dsh --version')
  })

  it('forwards a literal --check-dsh after the argument separator to the Host', () => {
    const home = temporaryHome()
    writeProfile(home, 'tui', { seektty: PACKAGE_VERSION })
    const execute = vi.fn(() => 17)
    const read = vi.spyOn(internals, 'readInstalledDshVersion').mockReturnValue(undefined)
    expect(launch(['--', '--check-dsh'], { DSH_HOME: home }, execute)).toBe(17)
    expect(execute).toHaveBeenCalledExactlyOnceWith('dsh', ['--profile', 'tui', '--', '--check-dsh'])
    expect(read).not.toHaveBeenCalled()
  })

  it.each([
    ['--check-dsh', '--update'],
    ['--update', '--check-dsh'],
    ['--check-dsh', '--profile', 'team'],
    ['--version', '--check-dsh'],
  ])(
    'rejects mixed flags starting with %s %s without probing or installing', (...args) => {
      const { status, read, text } = check(undefined, {}, args)
      expect(status).toBe(2)
      expect(text).toContain('deepseek --check-dsh')
      expect(read).not.toHaveBeenCalled()
    },
  )

  it('skips automatic npm queries and update planning', async () => {
    const scan = vi.fn(async () => ({}))
    const execute = vi.fn(() => 0)
    await maybeAutoUpdate(['--check-dsh'], { DSH_HOME: temporaryHome(), SEEKTTY_UPDATE: 'auto' }, execute, vi.fn(), scan)
    expect(scan).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('Windows launcher spawn', () => {
  it('hides the console window and uses the PATHEXT-aware sync spawn', () => {
    expect(DSH_SPAWN_OPTIONS).toMatchObject({ stdio: 'inherit', windowsHide: true })
    const source = readFileSync(new URL('../src/bin.ts', import.meta.url), 'utf8')
    expect(source).toContain("from 'cross-spawn'")
    const startup = readFileSync(new URL('../src/host/startup.ts', import.meta.url), 'utf8')
    expect(startup).toContain('windowsHide: true')
  })
})

describe('launcher run()', () => {
  it('returns the child exit status from a real spawn', () => {
    expect(run(process.execPath, ['-e', 'process.exit(0)'])).toBe(0)
    expect(run(process.execPath, ['-e', 'process.exit(9)'])).toBe(9)
  })

  it('explains a missing dsh binary with install and DSH_BIN guidance', () => {
    stubChineseLocale()
    expect(() => run('seektty-missing-dsh-not-on-path', [])).toThrow(/未安装或不在 PATH/)
    expect(() => run('seektty-missing-dsh-not-on-path', [])).toThrow(/DSH_BIN/)
    expect(() => run('seektty-missing-dsh-not-on-path', [])).toThrow(/@deepseek-ai\/dsh/)
  })

  it('explains a missing dsh binary in English when the terminal locale is English', () => {
    vi.stubEnv('LANGUAGE', '')
    vi.stubEnv('LC_ALL', 'en_US.UTF-8')
    expect(() => run('seektty-missing-dsh-not-on-path', [])).toThrow(/is not installed or not on PATH/)
  })

  it('returns 130 silently when dsh is interrupted by SIGINT or SIGTERM', () => {
    internals.spawnSync = () => ({ signal: 'SIGINT', status: null })
    expect(run('dsh', [])).toBe(130)
    internals.spawnSync = () => ({ signal: 'SIGTERM', status: null })
    expect(run('dsh', [])).toBe(130)
  })
})

describe('corrupt Profile manifest', () => {
  it('names the file and how to recover', () => {
    stubChineseLocale()
    const home = temporaryHome()
    const dir = join(home, 'profiles', 'tui')
    mkdirSync(dir, { recursive: true })
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, '{')
    expect(() => installed('tui')).toThrow(manifest)
    expect(() => installed('tui')).toThrow(/删除该文件后 deepseek 会重新初始化 Profile/)
  })
})
