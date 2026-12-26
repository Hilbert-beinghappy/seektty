import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/node-client'
import { AgentTreeDock } from '../src/client/agent-tree.ts'
import { ChildSessionView } from '../src/client/child-session-view.ts'
import { createSubagentPresentationCapabilities, subagentFallbackMode } from '../src/client/subagent-presentation.ts'

const id = (value: string): SessionId => value as SessionId

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('current dsh public tree integration', () => {
  it('does not offer a stale interaction after its catalog row is removed or becomes diagnostic', async () => {
    const task = { kind: 'child', id: 'task', label: 'Review', activity: 'running', mode: 'continuable', hasChildren: false }
    const snapshot = {
      byId: { task: { pendingInteraction: 'approval' } },
      subagentsByParent: { root: { state: 'ready', entries: [task] as unknown[] } },
    }
    const presentation = createSubagentPresentationCapabilities({ list: { getSnapshot: () => snapshot } })
    const dock = new AgentTreeDock({ presentation, requestRender: vi.fn() })
    dock.openOrFocus(id('root'))
    await dock.loadChildren(id('root'))
    expect(dock.render(80).join('')).toContain('F8')
    for (const entries of [[], [{ kind: 'diagnostic', id: 'task', reason: 'unavailable' }]]) {
      snapshot.subagentsByParent.root = { state: 'ready', entries }
      await dock.loadChildren(id('root'))
      expect(dock.render(80).join('')).not.toContain('F8')
      expect(dock.node(id('task'))?.pendingInteraction).toBeUndefined()
    }
    dock.dispose()
  })

  it('does not miss newly waiting agents when two catalogs arrive in one turn', async () => {
    const entries = ['a', 'b', 'c'].map(key => ({
      kind: 'child', id: key, label: key, mode: 'continuable', activity: 'running', hasChildren: false,
    }))
    const snapshot = {
      byId: { c: { pendingInteraction: 'plan-review' } },
      subagentsByParent: { root: { state: 'ready', entries: entries.slice(0, 1) } },
    }
    const listeners = new Set<() => void>()
    const presentation = createSubagentPresentationCapabilities({
      list: {
        getSnapshot: () => snapshot,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
    })
    const dock = new AgentTreeDock({ presentation, requestRender: vi.fn(), maxVisibleRows: 1 })
    dock.openOrFocus(id('root'))
    await dock.loadChildren(id('root'))
    for (const end of [2, 3]) {
      snapshot.subagentsByParent.root = { state: 'ready', entries: entries.slice(0, end) }
      for (const notify of [...listeners]) notify()
    }
    await vi.waitFor(() => expect(dock.node(id('c'))?.lifecycle).toBe('waiting'))
    dock.dispose()
    expect(listeners.size).toBe(0)
  })

  it('keeps offscreen prompts live without accumulating evidence on unrelated list notifications', async () => {
    const listeners = new Set<() => void>()
    const entries = ['a', 'b', 'c'].map(key => ({
      kind: 'child', id: key, label: key, mode: 'continuable', activity: 'running', hasChildren: false,
    }))
    const catalog = { state: 'ready', entries }
    const byId: Record<string, { pendingInteraction?: string }> = {}
    const presentation = createSubagentPresentationCapabilities({
      list: {
        getSnapshot: () => ({ byId, subagentsByParent: { root: catalog } }),
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
    })
    const notify = async () => {
      for (const listener of [...listeners]) listener()
      await settle()
    }
    const dock = new AgentTreeDock({ presentation, requestRender: vi.fn(), maxVisibleRows: 1 })
    try {
      dock.openOrFocus(id('root'))
      await dock.loadChildren(id('root'))
      const first = dock.node(id('a'))
      byId.c = { pendingInteraction: 'approval' }
      await notify()
      expect(dock.node(id('c'))?.lifecycle).toBe('waiting')
      const pending = dock.node(id('c'))
      for (let i = 0; i < 20; i++) await notify()
      expect(dock.node(id('a'))).toBe(first)
      expect(dock.node(id('c'))).toBe(pending)
      byId.c = { pendingInteraction: 'question' }
      await notify()
      expect(dock.node(id('c'))?.pendingInteraction).toBe('question')
      delete byId.c
      await notify()
      expect(dock.node(id('c'))?.lifecycle).toBe('running')
      expect(dock.node(id('c'))?.pendingInteraction).toBeUndefined()
      expect(dock.render(80).join('')).not.toContain('F8')
    } finally {
      dock.dispose()
    }
  })

  it('finds pending work outside the viewport and follows live changes without loading extra sessions', async () => {
    vi.stubEnv('NO_COLOR', '1')
    const listeners = new Set<() => void>()
    const byId: Record<string, { running: boolean; pendingInteraction?: string }> = {
      a: { running: true }, b: { running: true }, c: { running: true },
      d: { running: true, pendingInteraction: 'approval' },
      e: { running: true, pendingInteraction: 'question' },
      otherRoot: { running: false, pendingInteraction: 'question' },
    }
    const entries = ['a', 'b', 'c', 'd', 'e'].map(key => ({
      kind: 'child', id: key, label: key, mode: 'continuable', activity: 'running', hasChildren: false,
    }))
    const snapshot = { byId, subagentsByParent: { root: { state: 'ready', entries } } }
    const refreshSubagents = vi.fn(async () => undefined)
    const openSubagent = vi.fn()
    const presentation = createSubagentPresentationCapabilities({
      list: {
        getSnapshot: () => snapshot,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      refreshSubagents, openSubagent,
    })
    const loadSummary = vi.fn(async () => undefined)
    const dock = new AgentTreeDock({ presentation, requestRender: vi.fn(), loadSummary, maxVisibleRows: 1 })
    try {
      dock.openOrFocus(id('root'), id('a'), 'draft')
      await dock.loadChildren(id('root'))
      const lines = dock.render(100)
      expect(lines[1]).toContain('等待 2')
      expect(lines.at(-1)).toContain('F8')
      expect(loadSummary).toHaveBeenCalledTimes(1)
      expect(listeners.size).toBe(2)
      expect(dock.handleInput('\x1b[19~')).toEqual({ consumed: true })
      expect(dock.selectedNode()?.sessionId).toBe(id('d'))
      expect(dock.render(100)[2]).toContain('待审批')
      expect(dock.visibleRows().map(row => row.sessionId)).toEqual(['d'])

      const hit = dock.hitRegions({ col: 0, row: 0, width: 100, height: lines.length }, 'full')
        .find(region => region.id === 'agent-tree:footer-pending')
      expect(hit?.action).toEqual({ kind: 'agent-tree', command: 'footer-pending' })
      dock.blur()
      expect(dock.handleInput('\x1b[19~')).toEqual({ consumed: false })
      expect(dock.handleClick('footer-pending', undefined, 1)).toEqual({ consumed: true })
      expect(dock.isFocused()).toBe(true)
      expect(dock.render(100)[1]).toContain('待回答 · e')
      expect(dock.render(100)[2]).toContain('待回答')
      expect(dock.handleInput('\r')).toEqual({ consumed: true, openedSessionId: 'e' })
      dock.handleInput('\x1b[19~')
      expect(dock.selectedNode()?.sessionId).toBe('d')
      expect(openSubagent).not.toHaveBeenCalled()

      byId.d = { running: true }
      byId.e = { running: false }
      byId.c = { running: true, pendingInteraction: 'plan-review' }
      byId.b = { running: true, pendingInteraction: 'unknown' }
      for (const notify of [...listeners]) notify()
      await dock.loadChildren(id('root'))
      expect(dock.render(100)[1]).toContain('等待 1')
      dock.handleInput('\x1b[19~')
      expect(dock.render(100)[2]).toContain('待审计划')
      expect(dock.selectedNode()?.sessionId).toBe('c')
      expect(refreshSubagents).toHaveBeenCalledTimes(1)
      expect(dock.restoreComposerSnapshot()).toBe('draft')
    } finally {
      dock.dispose()
      vi.unstubAllEnvs()
    }
    expect(listeners.size).toBe(0)
  })

  it('keeps a grandchild under its real parent with bounded direct queries and no Conversation fetch', async () => {
    const root = id('root')
    const child = id('child')
    const grandchild = id('grandchild')
    const listeners = new Set<() => void>()
    const snapshot = {
      current: root,
      byId: {
        [root]: { displayTitle: 'Root', running: false },
        [child]: { displayTitle: 'Researcher', running: true },
        [grandchild]: { displayTitle: 'Reviewer', running: false, completed: true },
      },
      subagentsByParent: {
        [root]: {
          state: 'ready', parentAvailable: true,
          entries: [{ kind: 'child', id: child, label: 'Researcher', mode: 'continuable', activity: 'running', hasChildren: true }],
        },
        [child]: {
          state: 'ready', parentAvailable: true,
          entries: [{ kind: 'child', id: grandchild, mode: 'one-shot', activity: 'inactive', hasChildren: false }],
        },
      },
    }
    const addresses = new Map<SessionId, { parentSessionId: SessionId; childSessionId: SessionId; mode: 'continuable' | 'one-shot' }>([
      [child, { parentSessionId: root, childSessionId: child, mode: 'continuable' }],
      [grandchild, { parentSessionId: child, childSessionId: grandchild, mode: 'one-shot' }],
    ])
    const refreshSubagents = vi.fn(async () => undefined)
    const openSubagent = vi.fn()
    const conversationFetch = vi.fn()
    const presentation = createSubagentPresentationCapabilities({
      list: {
        getSnapshot: () => snapshot,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
      refreshSubagents,
      subagentAddress: () => undefined,
      navigationAddress: sessionId => addresses.get(sessionId),
      openSubagent,
      binding: sessionId => ({
        session: { getSnapshot: () => ({ subagent: { address: addresses.get(sessionId), parentAvailable: true } }) },
      }),
    })
    const dock = new AgentTreeDock({ presentation, requestRender: vi.fn(), maxVisibleRows: 8 })

    dock.openOrFocus(root)
    await settle()
    dock.handleClick('chevron', child, 1)
    await settle()

    expect(dock.visibleRows().map(row => [row.sessionId, row.depth])).toEqual([
      [child, 0],
      [grandchild, 1],
    ])
    expect(refreshSubagents).toHaveBeenCalledTimes(2)
    expect(conversationFetch).not.toHaveBeenCalled()
    expect(listeners.size).toBe(3)

    const childView = new ChildSessionView()
    expect(childView.openChildView({
      parentSessionId: root,
      childSessionId: child,
      composerMode: 'continuable',
      capture: () => ({
        transcript: {
          sessionId: root,
          viewportAnchor: { blockKey: 'parent-anchor', lineOffset: 3, followLatest: false },
          scrollOffset: 8,
          toolFocus: false,
          expandedTools: [], collapsedTools: [], expandedReasoning: [], collapsedReasoning: [],
        },
        composer: { text: 'parent draft', cursor: { line: 0, col: 6 } },
        attachments: [],
        tree: dock.snapshotPresentation(),
      }),
      open: sessionId => presentation.openChild(sessionId).support === 'supported',
    })).toBe(true)
    expect(openSubagent).toHaveBeenCalledOnce()
    expect(childView.closeChildView({ openParent: vi.fn(), restore: () => 'exact' }).transcriptRestore).toBe('exact')

    dock.collapse()
    expect(listeners.size).toBe(2)
    dock.dispose()
    expect(listeners.size).toBe(0)
  })

  it('uses exact public addresses for an old-host direct list and reports unsupported without inventing relationships', async () => {
    const root = id('root')
    const child = id('child')
    const direct = createSubagentPresentationCapabilities({
      list: { getSnapshot: () => ({ byId: { [child]: { displayTitle: 'Legacy child', running: false } } }) },
      subagentAddress: sessionId => sessionId === child
        ? { parentSessionId: root, childSessionId: child, mode: 'continuable' }
        : undefined,
      openSubagent: vi.fn(),
    })
    const directResult = await direct.listDirectChildren(root)
    expect(subagentFallbackMode(directResult)).toBe('direct-list')
    expect(directResult.support === 'supported' ? directResult.value.children[0]?.entry.id : undefined).toBe(child)

    const unsupported = createSubagentPresentationCapabilities({ list: { getSnapshot: () => ({ byId: {} }) } })
    const unavailable = await unsupported.listDirectChildren(root)
    expect(unavailable).toEqual({ support: 'unsupported', reason: 'catalog-unavailable' })
    expect(subagentFallbackMode(unavailable)).toBe('direct-list')
  })
})
