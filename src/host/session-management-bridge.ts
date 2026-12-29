/** A transient view of native Host Workspace state, never a second persistence owner. */
import { symbols, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { WorkspaceBaseline, WorkspaceFollowFrame } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { TuiManagementBridge } from '../protocol.ts'
import { createWorkspaceFileAdapter } from './workspace-file-adapter.ts'
import { terminalGateway } from './terminal-peer.ts'
import { observeManagement } from '../client/management-lifetime.ts'
import { containedHostPath } from '../client/host-file-controller.ts'
import { mountedArtifactReviewReader, publishedSessionManagementMethods } from './session-management-support.ts'

export function workspaceBrowserFrame(state: WorkspaceBaseline | undefined, frame: WorkspaceFollowFrame): WorkspaceBaseline | undefined {
  if (frame.type === 'baseline' || frame.type === 'replace') return frame.value
  if (state === undefined) return undefined
  if (frame.type === 'pinned') return { ...state, pinnedSessionIds: frame.pinnedSessionIds }
  if (frame.type === 'archived') return { ...state, archivedSessionIds: frame.archivedSessionIds }
  if (frame.type === 'remove') return { ...state, items: state.items.filter(row => row.workspaceId !== frame.workspaceId) }
  if (frame.type === 'upsert') {
    const found = state.items.some(row => row.workspaceId === frame.workspace.workspaceId)
    return { ...state, items: found ? state.items.map(row => row.workspaceId === frame.workspace.workspaceId ? frame.workspace : row) : [...state.items, frame.workspace] }
  }
  if (frame.type === 'environmentRemoved') {
    return { ...state, environments: state.environments.filter(row => row.environmentId !== frame.environmentId) }
  }
  if (frame.type === 'environment') {
    const environments = new Map(state.environments.map(row => [row.environmentId, row]))
    environments.set(frame.environment.environmentId, frame.environment)
    return { ...state, environments: [...environments.values()] }
  }
  const byId = new Map(state.items.map(row => [row.workspaceId, row]))
  return { ...state, items: [...frame.workspaceIds.flatMap(id => byId.get(id) ?? []), ...state.items.filter(row => !frame.workspaceIds.includes(row.workspaceId))] }
}

export function createSessionManagementPorts(ctx: Context): Pick<TuiManagementBridge, 'sessionManagement' | 'artifacts'> {
  const service = (key: string): unknown => ctx.get(key as never)
  const local = () => ctx.get('typert')?.local
  const original = (value: unknown): unknown => typeof value === 'object' && value !== null ? Reflect.get(value, symbols.original) ?? value : value
  const roots = new Map<string, { path: string; fs: unknown; files: unknown; gateway: unknown; lookup: unknown; liveCwd: string | undefined }>()
  const scopeLookup = () => {
    const lookup = ctx.get('typert')?.lookups.get('workspaceFileScope')
    return lookup?.parameter === 'workspaceFileScope' && lookup.wire === 'workspaceFileScopeId'
      && lookup.hostTypeSymbol === '@deepseek-ai/dsh-api-workspace-files#WorkspaceFileScope'
      && lookup.wireTypeSymbol === '@deepseek-ai/dsh-session/types#SessionId' ? lookup : undefined
  }
  // Match the live workspaceFileScope lookup. A working-directory change can
  // move the effective workspace without changing the Session's original cwd.
  const liveCwd = (id: string) => {
    const session = ctx.get('sessions')?.get(id as never)
    if (session === undefined) return undefined
    if (ctx.get('workingDirectory')?.host(session) != null) throw new Error('Remote workspace requires a host-aware file view')
    const policy = ctx.get('sandboxPolicy')
    if (policy === undefined) throw new Error('Native Host workspace policy is unavailable')
    return policy.resolve({ session }).workspaceRoot
  }
  const workspaceRoot = (id: string): string | undefined => {
    const root = roots.get(id)
    if (root === undefined || root.fs !== original(service('fs')) || root.files !== original(service('workspaceFiles'))
      || root.gateway !== original(service('typertGateway')) || root.lookup !== scopeLookup()) return undefined
    // A policy rejection invalidates the cached capability. Explicit preparation reports the cause.
    try { return root.liveCwd === liveCwd(id) ? root.path : undefined } catch { return undefined }
  }
  const prepareRootWork = async (id: string, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted()
    const lookup = scopeLookup(), fs = ctx.get('fs'), files = original(service('workspaceFiles')), gateway = original(service('typertGateway'))
    if (lookup === undefined || fs === undefined || files === undefined || gateway === undefined) throw new Error('Native Host file authority is unavailable')
    const readScope = async () => {
      const value = await lookup.resolve(id)
      if (typeof value !== 'object' || value === null || Reflect.get(value, 'sessionId') !== id) throw new Error('Native Session file scope is unavailable')
      const bindings = Reflect.get(value, 'roots')
      // The terminal exposes one local root. Never reinterpret a remote path as local.
      if (!Array.isArray(bindings) || bindings.length !== 1 || bindings[0]?.host?.kind !== 'local'
        || typeof bindings[0].rootDir !== 'string') throw new Error('Expected a single local workspace root')
      return bindings[0].rootDir as string
    }
    const cwd = await readScope(), currentCwd = liveCwd(id)
    // Resolve inside the Host filesystem execution world. No client realpath or Agent activation.
    const target = await fs.resolve(cwd, { signal }), path = fs.processPath(target)
    containedHostPath('', path)
    signal.throwIfAborted()
    if (scopeLookup() !== lookup || original(ctx.get('fs')) !== original(fs) || original(service('workspaceFiles')) !== files
      || original(service('typertGateway')) !== gateway || currentCwd !== liveCwd(id) || await readScope() !== cwd) throw new Error('Host file scope changed while resolving its root')
    signal.throwIfAborted()
    roots.set(id, { path, fs: original(fs), files, gateway, lookup, liveCwd: currentCwd }); notify()
  }
  const prepareRoot = (id: string, signal: AbortSignal) => observeManagement(prepareRootWork(id, signal), signal)
  const nativeFiles = createWorkspaceFileAdapter({ gateway: terminalGateway(ctx), local, service, workspaceRoot,
    // The Gateway validates the terminal Peer and resolves the file scope.
    // The Host filesystem provider enforces access to the workspace.
    authorize: (_method, id) => ({ available: workspaceRoot(id) !== undefined && ctx.get('typertGateway') !== undefined,
      reason: 'Confirmed native operator file scope/root is unavailable' }),
  })
  const available = (endpoint: string): boolean => {
    if (endpoint.startsWith('workspaceChanges/')) {
      return mountedArtifactReviewReader(service('workspaceChanges')) !== undefined
    }
    const descriptor = local()?.get(endpoint)
    if (descriptor === undefined || `${descriptor.namespace}/${descriptor.method}` !== endpoint || descriptor.invocation.kind !== 'direct') return false
    const receiver = service(descriptor.service)
    return receiver !== undefined && receiver !== null && typeof Reflect.get(Object(receiver), descriptor.implementation ?? descriptor.method) === 'function'
  }
  let state: WorkspaceBaseline | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const controller = ctx.get('workspaceController')
  if (controller !== undefined) ctx.effect(() => {
    const lifetime = new AbortController()
    void (async () => {
      try {
        for await (const frame of controller.follow(lifetime.signal)) {
          if (lifetime.signal.aborted) return
          state = workspaceBrowserFrame(state, frame); notify()
        }
      } finally { state = undefined; notify() }
    })().catch(() => { /* Absence is observable; never retain a dead baseline. */ })
    return () => { lifetime.abort(); state = undefined; notify(); listeners.clear() }
  }, 'tui: native Workspace browser baseline')
  ctx.effect(() => () => { roots.clear(); notify() }, 'tui: transient Host file roots')
  return {
    sessionManagement: {
      snapshot: () => state,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      methods: () => publishedSessionManagementMethods(local(), service),
    },
    artifacts: {
      available: endpoint => endpoint.startsWith('workspaceFiles/') ? local()?.get(endpoint) !== undefined : available(endpoint),
      ...nativeFiles.files,
      gate: nativeFiles.gate,
      workspaceRoot,
      openReason: id => {
        const root = workspaceRoot(id), fs = ctx.get('fs')
        return root !== undefined && fs !== undefined && fs.processPathFromHostPath(root) !== undefined
          ? undefined : 'Host filesystem has no confirmed desktop mapping for this workspace'
      },
      prepareRoot,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      summary: (sessionId, seq) => mountedArtifactReviewReader(service('workspaceChanges'))?.summary(sessionId as never, seq),
      diff: async (sessionId, seq, index, signal) => mountedArtifactReviewReader(service('workspaceChanges'))?.diff(sessionId as never, seq, index, signal),
    },
  }
}
