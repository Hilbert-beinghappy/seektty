import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Terminal } from '@mariozechner/pi-tui'
import type { ConversationSnapshot, SessionFace } from '@deepseek-ai/dsh-client-runtime/node-client'
import type { TuiActiveSession, TuiHeaderFacts, HarnessTuiCapabilities } from '../src/client/capabilities.ts'
import type { TuiStartOptions, TuiSurfaceHandle } from '../src/client/index.ts'
import type { TuiClient } from '../src/client/client-runtime.ts'
import type { TuiManagementBridge, TuiSettingsDocument } from '../src/protocol.ts'
import { internals as surface, startTuiSurface } from '../src/client/surface.ts'
import { BottomAnchoredLayout } from '../src/client/chrome.ts'
import { ui } from '../src/client/locale.ts'
import { internals, Transcript } from '../src/client/transcript.ts'
import { SyntaxHighlighter } from '../src/client/syntax-highlighter.ts'
import * as provider from '../src/client/provider-onboarding.ts'
import { welcomeAssistant, welcomeSnapshot, welcomeSettings } from './helpers/welcome-fixture.ts'

vi.mock('../src/client/client-runtime.ts', () => ({ startTuiClient: vi.fn() }))

class SurfaceTerminal implements Terminal {
  columns = 100
  rows = 32
  kittyProtocolActive = false
  writes: string[] = []
  input!: (data: string) => void
  start(input: (data: string) => void): void { this.input = input }
  stop(): void {}
  drainInput(): Promise<void> { return Promise.resolve() }
  write(data: string): void { this.writes.push(data) }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
}

const handles: TuiSurfaceHandle[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.stop()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

describe('actual Surface welcome and transcript wiring', () => {
  async function startSurface(mode: 'full' | 'native' | 'native-tail') {
    const mouseMode = mode === 'native-tail' ? 'native' : mode
    if (mode === 'native-tail') vi.stubEnv('SEEKTTY_NATIVE_TAIL', '1')
    vi.stubEnv('TERM', 'xterm-256color')
    vi.stubEnv('COLORTERM', 'truecolor')
    vi.spyOn(provider, 'inspectProviderReadiness').mockResolvedValue({ kind: 'ready' })
    // Isolate welcome invalidation from genuine lazy syntax invalidation. Syntax
    // behavior remains covered by the existing syntax/theme regression suites.
    vi.spyOn(SyntaxHighlighter, 'create').mockImplementation(() => new Promise(() => {}))
    const terminal = new SurfaceTerminal()
    vi.spyOn(surface, 'createTerminal').mockReturnValue(terminal)
    vi.spyOn(surface, 'isInteractive').mockReturnValue(true)
    const documents: TuiSettingsDocument[] = [
      ['locale', { locale: 'en' }],
      ['seektty-appearance', { theme: 'dark', colorMode: 'rgb', backgroundFill: 'theme', terminalBackgroundSync: 'off' }],
      ['seektty-behavior', { mouseMode, desktopNotifications: false }],
      ['seektty-welcome', welcomeSettings()],
    ].map(([namespace, value]) => ({ namespace: namespace as string, value, schema: {}, revision: 1, applies: 'live', secrets: [] }))
    const management = {
      settings: { describe: vi.fn(async () => documents) },
      welcome: { collectFastfetch: vi.fn(async () => ({ status: 'cancelled', rows: [] })), collectFastfetchLogo: vi.fn(async () => ({ status: 'cancelled' })) },
    } as unknown as TuiManagementBridge
    let snapshot: ConversationSnapshot = welcomeSnapshot([])
    const session = {
      getSnapshot: () => snapshot,
      projections: { faceOf: () => ({ getSnapshot: () => undefined }) },
      loadOlder: vi.fn(async () => {}),
    } as unknown as SessionFace
    const active = {
      sessionId: snapshot.sessionId, session, workspacePath: 'synthetic',
      summary: { id: snapshot.sessionId, displayTitle: 'fixture', agentPreset: 'standard' },
    } as TuiActiveSession
    let listener!: (current: TuiActiveSession | undefined, value: ConversationSnapshot | undefined) => void
    const unsubscribe = vi.fn()
    let model = 'MODEL_BEFORE'
    const header: TuiHeaderFacts = { hostVersion: 'fixture', nodeVersion: 'fixture', platform: 'win32', architecture: 'x64',
      profile: 'tui', workspace: 'synthetic', session: 'fixture', mode: 'standard', model, permission: 'workspace-write', running: false }
    const headerFacts = vi.fn(async () => ({ ...header, model }))
    const capabilities = {
      active: () => active,
      subscribeActive: vi.fn((callback: typeof listener) => { listener = callback; return unsubscribe }),
      headerFacts, draftAttachments: () => [], draftFiles: () => [], jobs: () => [],
      managementBridge: () => management,
      subagentPresentation: () => ({
        continuation: () => ({ support: 'unsupported', reason: 'navigation-unavailable' }),
        publicStatusEvidence: () => ({ support: 'unsupported', reason: 'session-status-unavailable' }),
        listDirectChildren: async () => ({ support: 'unsupported', reason: 'catalog-unavailable' }),
      }),
    } as unknown as HarnessTuiCapabilities
    const effects: (() => unknown)[] = []
    const dispose = vi.fn(async () => { for (const cleanup of effects.splice(0)) await cleanup() })
    const start = vi.spyOn(surface, 'startClient').mockResolvedValue({ capabilities, session,
      ctx: { effect: (effect: () => () => unknown) => { effects.push(effect()) }, fiber: { dispose } }, sessionId: snapshot.sessionId, workspacePath: 'synthetic',
    } as unknown as TuiClient)
    const handle = await startTuiSurface({ api: {}, rpc: {}, cwd: 'synthetic', management, draft: 'UNSENT_DRAFT' } as TuiStartOptions)
    handles.push(handle)
    await vi.waitFor(() => expect(terminal.writes.join('')).toContain('MODEL_BEFORE'))
    return {
      terminal, handle, start, capabilities, dispose, unsubscribe, headerFacts,
      setModel: (value: string) => { model = value },
      update: (value: ConversationSnapshot) => { snapshot = value; listener(active, snapshot) },
    }
  }

  it('follows the latest output on a full-mode SGR click and leaves the draft focused (#161)', async () => {
    const { terminal, update } = await startSurface('full')
    const geometry = vi.spyOn(BottomAnchoredLayout.prototype, 'lastContentGeometry')
    const follow = vi.spyOn(Transcript.prototype, 'followLatest')
    const scroll = vi.spyOn(Transcript.prototype, 'scrollBy')
    const history = welcomeAssistant('before', 'older output\n'.repeat(90), 'settled')
    update(welcomeSnapshot([history, welcomeAssistant('live', 'LIVE_START', 'running', 2)]))
    await vi.waitFor(() => expect(terminal.writes.join('')).toContain('LIVE_START'))
    terminal.input('\u001b[<64;4;6M')
    expect(scroll).toHaveReturnedWith(true)
    terminal.writes.length = 0
    update(welcomeSnapshot([history, welcomeAssistant('live', 'LATEST_OUTPUT', 'running', 2)]))
    await vi.waitFor(() => expect(terminal.writes.join('')).toContain(ui('↓ 跳转到最新内容', '↓ Jump to latest')))
    expect(terminal.writes.join('')).not.toContain('LATEST_OUTPUT')
    const rect = geometry.mock.results.at(-1)?.value?.jumpToLatest
    expect(rect).toBeDefined()
    const point = `${rect!.col + 1};${rect!.row + 1}`
    terminal.input(`\u001b[<0;${point}M`)
    terminal.input(`\u001b[<0;${point}m`)
    expect(follow).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(terminal.writes.join('')).toContain('LATEST_OUTPUT'))
    expect(geometry.mock.results.at(-1)?.value?.jumpToLatest).toBeUndefined()
    terminal.input('x')
    await vi.waitFor(() => expect(terminal.writes.join('')).toContain('UNSENT_DRAFTx'))
  })

  it.each(['full', 'native', 'native-tail'] as const)('%s preserves historical components through asynchronous header changes (#196)', async (mode) => {
    const { terminal, handle, start, capabilities, dispose, unsubscribe, headerFacts, setModel, update } = await startSurface(mode)
    const unit = 'cached historical content.\n'
    const history = Array.from({ length: 4 }, (_, i) => welcomeAssistant(`history-${i}`, unit.repeat(100), 'settled', i + 1))
    update(welcomeSnapshot([...history, welcomeAssistant('live', 'LIVE_START', 'running', 5)]))
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 50))
    const before = internals.markdownCreated
    const updated = internals.markdownUpdated
    const globalRefresh = vi.spyOn(Transcript.prototype, 'refreshPresentation')
    for (let i = 0; i < 20; i++) {
      if (i === 10) setModel('MODEL_CHANGED_WHILE_HIDDEN')
      update(welcomeSnapshot([...history, welcomeAssistant('live', `LIVE_START ${'stream '.repeat(i + 1)}`, 'running', 5)]))
      // Allow every header Promise to run, rather than suppressing them with one
      // synchronous notification burst and mistaking that for a fixed callback.
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(internals.markdownCreated - before).toBe(0)
    expect(internals.markdownUpdated - updated).toBe(20)
    expect(globalRefresh).not.toHaveBeenCalled()
    expect(headerFacts.mock.calls.length).toBeGreaterThanOrEqual(20)
    expect(start).toHaveBeenCalledOnce()
    expect(capabilities.subscribeActive).toHaveBeenCalledOnce()
    expect(dispose).not.toHaveBeenCalled()
    update(welcomeSnapshot([...history, welcomeAssistant('live', 'LIVE_START FINAL_SURFACE_END', 'settled', 5)]))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(terminal.writes.join('')).toContain('UNSENT_DRAFT')
    expect(terminal.writes.join('')).toContain('FINAL_SURFACE_END')
    await handle.stop()
    handles.splice(handles.indexOf(handle), 1)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
  })
})
