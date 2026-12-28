/** Platform-neutral TUI actions over authoritative Harness Client faces. */

import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { getImageDimensions } from '@mariozechner/pi-tui'
import { autoPermissionPresentation } from './auto-review-presentation.ts'
import type {
  IApiClient,
  JobView,
  ModelReasoningEffort,
  ModelSelection,
  PromptContentPart,
  QuestionResponsePayload,
  SessionId,
  SessionModels,
  SkillEntry,
  SubagentAddress,
  WorkspaceId,
  WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/node-client'
import type { ConnectionHandle, SubagentListEntry } from '@deepseek-ai/dsh-client-connection/node-client'
// Pull the generated Remote namespace and forwarded-event declarations into
// this Client program. Runtime values still come from the mounted assembly.
import type {} from '@deepseek-ai/dsh-api-remotes/node-client'
import type {
  AssistantMessageNode,
  ConversationSnapshot,
  PendingInteraction,
  PendingWait,
  SessionFace,
  SessionSearchResultItem,
  SessionSummary,
} from '@deepseek-ai/dsh-client-runtime/node-client'
import type {
  MessageFeedbackItem,
  MessageFeedbackRating,
  MessageFeedbackVersion,
} from '@deepseek-ai/dsh-message-feedback/types'
import type { TrajectorySnapshot } from '@deepseek-ai/dsh-client-ui-trajectory/projection'
import { TuiSettingsConflictError } from '@deepseek-ai/dsh-tui-protocol'
import type { TuiManagementBridge } from './management.ts'
import type { TuiClientContext } from './context.ts'
import { copyTargets } from './copy-content.ts'
import { flattenProducedFiles, type ProducedFileGroup } from './produced-files.ts'
import { explainFailure, withRunningRetry } from './error-advice.ts'
import { ui, uiLocale } from './locale.ts'
import { resolveHarnessUserPath } from './workspace-path.ts'
import type { ProviderApi } from './provider-config.ts'
import { mergeClarifyCatalog } from './clarify-shell.ts'
import { probeClarifyRemote } from './clarify-remote.ts'
import {
  readAuxiliaryUsageSnapshot,
  type AuxiliaryUsageBuckets,
} from './auxiliary-runtime-remote.ts'
import {
  createSubagentPresentationCapabilities,
  type SubagentPresentationCapabilities,
} from './subagent-presentation.ts'
import {
  RootSessionCatalogProjector,
  projectRootSessions,
  rootCatalogRevision,
  type RootCatalogResult,
} from './root-session-catalog.ts'
import { SessionBrowserController } from './session-browser.ts'
import { HostFileController, containedHostPath, type HostFileOptions } from './host-file-controller.ts'
import { ArtifactViewController } from './artifact-view.ts'
import { McpResourceController } from './mcp-resource-view.ts'
import { TeamBoardController } from './team-view.ts'
import { ScheduleController } from './schedule-view.ts'
import { SubagentCatalogController, type SubagentDescendantPort } from './subagent-catalog-view.ts'
import { ContinuedQuestionController, type ContinuedQuestionSource } from './continued-question-view.ts'
import type { OptionalViewSource } from './optional-view-lifetime.ts'
import { OptionalViewLifetime } from './optional-view-lifetime.ts'
import { ModelInformationController, type ModelInformation } from './model-information.ts'
import { AccountHandoffController } from './account-handoff.ts'
import { PACKAGE_VERSION } from '../dsh-compat.ts'
import { configuredModelEvidence } from './configured-model-evidence.ts'
import { ManagementInterrupted } from './management-lifetime.ts'
import { FileAttachmentController, type StagedFile, type FileReferenceCandidate } from './file-attachments.ts'

/** A command shown by the terminal's merged slash directory. */
export interface TuiCommandCandidate {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
  readonly source: 'TUI' | 'Host' | 'Host + TUI' | 'Skill'
  readonly behavior: 'local' | 'host' | 'skill'
}

/**
 * Compatible names that still execute, but stay out of `/`, Ctrl+P, and help.
 * Hidden name → visible canonical name.
 */
export const TUI_HIDDEN_COMMAND_ALIASES = Object.freeze({
  resume: 'sessions',
  plugins: 'plugin',
  quit: 'exit',
} as const)

/**
 * Map a typed command token to the catalog name used for lookup.
 * @param name - token without a leading slash.
 */
export function canonicalTuiCommandName(name: string): string {
  return TUI_HIDDEN_COMMAND_ALIASES[name as keyof typeof TUI_HIDDEN_COMMAND_ALIASES] ?? name
}

/**
 * Visible TUI names plus hidden aliases that must keep occupying the merged catalog.
 * Host or Skill entries with these names must not steal typed `/resume` `/plugins` `/quit`.
 */
export function reservedTuiCatalogNames(): ReadonlySet<string> {
  return new Set([
    ...Object.keys(TUI_HIDDEN_COMMAND_ALIASES),
    ...tuiCommands().map(command => command.name),
  ])
}

/** One selectable Agent Preset from the Host directory. */
export interface TuiModeOption {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly current: boolean
  readonly isDefault: boolean
  readonly disabledReason?: string
}

/** One Provider/model route and its adapter-owned reasoning choices. */
export interface TuiModelOption {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly selection: ModelSelection
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
  readonly currentEffort?: string
  readonly current: boolean
}

/** One permission option projected by the Host. */
export interface TuiPermissionOption {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly current: boolean
  readonly needsConfirmation: boolean
}

/** Current session binding, resolved from the Runtime selection. */
export interface TuiActiveSession {
  readonly sessionId: SessionId
  readonly session: SessionFace
  readonly summary: SessionSummary
  readonly workspacePath: string
  readonly workspaceId?: WorkspaceId
}

/** Top-strip facts; business values remain owned by the Host and Runtime. */
export interface TuiHeaderFacts {
  readonly hostVersion: string
  readonly nodeVersion: string
  readonly platform: NodeJS.Platform
  readonly architecture: string
  readonly profile: string
  readonly workspace: string
  readonly session: string
  readonly mode: string
  readonly reasoning?: string
  readonly model: string
  readonly permission: string
  readonly running: boolean
  readonly context?: string
  /** Epoch ms when the current turn started running; absent while idle. */
  readonly runningSince?: number
  /** Whether the context row should show a live elapsed clock. */
  readonly statusElapsed?: boolean
}

/** Human-readable whole-session figures derived from registered projections. */
export interface TuiSessionStatistics {
  readonly lines: readonly string[]
  readonly context?: string
}

/** Optional whole-Session usage with explicit provenance from auxiliary-runtime. */
export interface TuiAuxiliaryUsageStatistics {
  readonly lines: readonly [string, string, string]
}

/** Temporary image bytes waiting for the next Harness prompt admission. */
export interface TuiDraftAttachment {
  readonly path: string
  readonly name: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  readonly data: string
  readonly bytes: number
  readonly width?: number
  readonly height?: number
}

/** One dynamic tool schema recorded on the newest ordinary model request. */
export interface TuiToolOption {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
}

/** One direct child row paired with the exact Harness continuation address. */
export interface TuiSubagentOption {
  readonly entry: SubagentListEntry
  readonly address?: SubagentAddress
  readonly totalTokens?: number
  readonly durationMs?: number
}

/** Assistant message eligible for the Harness message-feedback sidecar. */
export interface TuiFeedbackTarget {
  readonly message: AssistantMessageNode
  readonly preview: string
  readonly feedback?: MessageFeedbackItem
}

/** Result of saving one native Harness Session-log export. */
export interface TuiExportResult {
  readonly path: string
  readonly bytes: number
  readonly mediaType: string
  readonly includeDescendants: boolean
}

interface PermissionSelectValue {
  readonly currentValue: string
  readonly options: readonly {
    readonly value: string
    readonly name: string
    readonly description?: string
  }[]
}

interface ImageLimits {
  readonly maxImageBytes: number
  readonly maxImagesPerMessage: number
  readonly maxMessageImageBytes: number
  readonly maxImagePixels: number
  readonly maxImageDimension?: number
  readonly mediaTypes: readonly string[]
}

interface HostCommandDescriptor {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string }
}

const SAFE_PERMISSION_PRESETS = new Set(['read-only', 'workspace-write'])
const FULL_ACCESS_PRESET = 'danger-full-access'
// These remain Host-owned commands. The terminal adds a confirmation/selector
// before dispatch, but does not register a second command with the same name.
const HOST_COMMAND_DECORATORS = new Set(['permission', 'feedback'])
const HOST_COMMAND_FUNCTIONS = new Map<string, { readonly zh: string; readonly en: string }>([
  ['permission', { zh: '切换权限', en: 'Switch permission' }],
  ['feedback', { zh: '提交会话反馈', en: 'Submit session feedback' }],
  ['plan', { zh: '开启或关闭计划模式', en: 'Enable or disable plan mode' }],
  ['goal', { zh: '管理当前目标', en: 'Manage current goal' }],
  ['compact', { zh: '压缩当前会话上下文', en: 'Compact current session context' }],
])
const HOST_COMMAND_ARGUMENT_HINTS = new Map<string, { readonly zh: string; readonly en: string }>([
  ['permission', { zh: '[权限]', en: '[permission]' }],
  ['feedback', { zh: '[内容]', en: '[text]' }],
])

export function shortFunctionDescription(description: string, fallback: string): string {
  const normalized = description.replace(/\s+/gu, ' ').trim()
  if (normalized === '') return fallback
  const firstSentence = normalized.split(/[。；！？\n]/u, 1)[0]?.trim() || fallback
  const characters = Array.from(firstSentence)
  return characters.length <= 48 ? firstSentence : `${characters.slice(0, 48).join('')}…`
}

/** TUI-owned product commands available in the terminal Surface. */
export function tuiCommands(): readonly TuiCommandCandidate[] {
  return Object.freeze([
    { name: 'new', description: ui('新建会话', 'New session'), source: 'TUI', behavior: 'local' },
    { name: 'sessions', description: ui('查看或搜索会话', 'View or search sessions'), argumentHint: ui('[active|all|archived|搜索词]', '[active|all|archived|query]'), source: 'TUI', behavior: 'local' },
    { name: 'model', description: ui('切换 Provider 和模型', 'Switch Provider and model'), source: 'TUI', behavior: 'local' },
    { name: 'effort', description: ui('切换当前模型的推理强度', 'Change current model reasoning effort'), source: 'TUI', behavior: 'local' },
    { name: 'mode', description: ui('切换模式', 'Switch mode'), source: 'TUI', behavior: 'local' },
    { name: 'permission', description: ui('切换权限', 'Switch permission'), argumentHint: ui('[权限]', '[permission]'), source: 'Host + TUI', behavior: 'local' },
    { name: 'workspace', description: ui('管理工作区', 'Manage workspaces'), argumentHint: ui('[子命令|路径]', '[subcommand|path]'), source: 'TUI', behavior: 'local' },
    { name: 'display', description: ui('工作过程四种显示模式', 'Four work-process display modes'), source: 'TUI', behavior: 'local' },
    { name: 'processes', description: ui('展开或折叠当前工作过程', 'Expand or collapse current processes'), source: 'TUI', behavior: 'local' },
    { name: 'model-info', description: ui('查看模型能力信息', 'Inspect model capability information'), source: 'TUI', behavior: 'local' },
    { name: 'account', description: ui('官方账号与登录', 'Official account and sign-in'), source: 'TUI', behavior: 'local' },
    { name: 'speech', description: ui('选择 WAV 转写并确认插入草稿（实验性）', 'Transcribe a WAV and confirm draft insertion (experimental)'), argumentHint: '[wav]', source: 'TUI', behavior: 'local' },
    { name: 'input-activities', description: ui('运行已安装的输入插件（仅插入草稿）', 'Run an installed input activity (draft insertion only)'), source: 'TUI', behavior: 'local' },
    { name: 'rename', description: ui('重命名当前会话', 'Rename current session'), argumentHint: ui('<标题>', '<title>'), source: 'TUI', behavior: 'local' },
    { name: 'fork', description: ui('从当前会话创建分支', 'Fork current session'), source: 'TUI', behavior: 'local' },
    { name: 'archive', description: ui('归档当前会话', 'Archive current session'), source: 'TUI', behavior: 'local' },
    { name: 'export', description: ui('导出当前会话', 'Export current session'), argumentHint: ui('[md] [路径]', '[md] [path]'), source: 'TUI', behavior: 'local' },
    { name: 'copy', description: ui('复制最后一条回复', 'Copy last response'), argumentHint: '[pick|code]', source: 'TUI', behavior: 'local' },
    { name: 'profile', description: ui('管理 Profile', 'Manage Profiles'), argumentHint: '[list|switch|create|copy]', source: 'TUI', behavior: 'local' },
    { name: 'language', description: ui('切换界面语言', 'Switch interface language'), argumentHint: '[auto|zh|en]', source: 'TUI', behavior: 'local' },
    { name: 'theme', description: ui('切换界面或独立代码主题', 'Switch interface or code theme'), argumentHint: '[dark|light|code|use|edit|palette|import|export|delete]', source: 'TUI', behavior: 'local' },
    { name: 'welcome', description: ui('配置 Fastfetch 风格欢迎页', 'Configure the Fastfetch-style welcome page'), argumentHint: '[refresh|reset]', source: 'TUI', behavior: 'local' },
    { name: 'queue', description: ui('管理排队消息', 'Manage queued messages'), source: 'TUI', behavior: 'local' },
    { name: 'steer', description: ui('发送引导消息', 'Send steering message'), argumentHint: ui('<消息>', '<message>'), source: 'TUI', behavior: 'local' },
    { name: 'attach', description: ui('添加图片', 'Attach image'), argumentHint: ui('[图片路径]', '[image-path]'), source: 'TUI', behavior: 'local' },
    { name: 'attach-file', description: ui('添加通用文件（音视频为文件句柄）', 'Attach a file (audio/video use file handles)'), argumentHint: '[path]', source: 'TUI', behavior: 'local' },
    { name: 'file-references', description: ui('选择 Host 文件或目录引用', 'Select a Host file or directory reference'), argumentHint: '[query]', source: 'TUI', behavior: 'local' },
    { name: 'attachments', description: ui('管理待发送图片和文件', 'Manage pending images and files'), source: 'TUI', behavior: 'local' },
    { name: 'pending', description: ui('处理待审批或待回答事项', 'Handle pending approvals or questions'), source: 'TUI', behavior: 'local' },
    { name: 'settings', description: ui('打开设置', 'Open Settings'), argumentHint: '[namespace]', source: 'TUI', behavior: 'local' },
    { name: 'privacy', description: ui('查看会话上传策略', 'Inspect session upload policies'), source: 'TUI', behavior: 'local' },
    { name: 'keymap', description: ui('自定义快捷键', 'Customize shortcuts'), argumentHint: '[binding [chord|reset]]', source: 'TUI', behavior: 'local' },
    { name: 'mouse', description: ui('切换完整模式或终端原生模式', 'Switch full or terminal-native mode'), argumentHint: '[full|native|toggle]', source: 'TUI', behavior: 'local' },
    { name: 'transcript', description: ui('查看对话或回放到终端历史', 'View the transcript or replay it to terminal scrollback'), argumentHint: '[replay]', source: 'TUI', behavior: 'local' },
    { name: 'plugin', description: ui('打开插件中心', 'Open plugin center'), argumentHint: ui('[子命令]', '[subcommand]'), source: 'TUI', behavior: 'local' },
    { name: 'doctor', description: ui('检查运行环境', 'Check runtime environment'), source: 'TUI', behavior: 'local' },
    { name: 'restart', description: ui('重启并恢复当前会话', 'Restart and resume current session'), source: 'TUI', behavior: 'local' },
    { name: 'tools', description: ui('查看工具', 'View tools'), argumentHint: '[display]', source: 'TUI', behavior: 'local' },
    { name: 'files', description: ui('查看本会话生成文件', 'View files produced this session'), source: 'TUI', behavior: 'local' },
    { name: 'plans', description: ui('查看计划与待办记录', 'Inspect recorded plans and todos'), source: 'TUI', behavior: 'local' },
    { name: 'review', description: ui('查看 Host 变更记录', 'Inspect Host change records'), source: 'TUI', behavior: 'local' },
    { name: 'jobs', description: ui('查看后台任务', 'View background jobs'), source: 'TUI', behavior: 'local' },
    { name: 'subagents', description: ui('查看子 Agent', 'View subagents'), source: 'TUI', behavior: 'local' },
    { name: 'descendants', description: ui('查看完整后代目录', 'Inspect the Host descendant catalog'), source: 'TUI', behavior: 'local' },
    { name: 'fetch-url', description: ui('打开或复制已选工具的网址', 'Open or copy the focused fetch tool URL'), source: 'TUI', behavior: 'local' },
    { name: 'questions', description: ui('查看超时后待回答的问题', 'Answer continued native questions'), source: 'TUI', behavior: 'local' },
    { name: 'trajectory', description: ui('查看执行轨迹', 'View execution trajectory'), source: 'TUI', behavior: 'local' },
    { name: 'skills', description: ui('查看 Skills', 'View Skills'), source: 'TUI', behavior: 'local' },
    { name: 'mcp', description: ui('查看 MCP', 'View MCP'), source: 'TUI', behavior: 'local' },
    { name: 'team', description: ui('查看实验性 Team 看板', 'Inspect experimental Team board'), source: 'TUI', behavior: 'local' },
    { name: 'schedules', description: ui('管理原生计划任务', 'Manage native schedules'), source: 'TUI', behavior: 'local' },
    { name: 'status', description: ui('查看状态和统计', 'View status and statistics'), source: 'TUI', behavior: 'local' },
    { name: 'help', description: ui('查看帮助', 'View help'), source: 'TUI', behavior: 'local' },
    { name: 'exit', description: ui('退出', 'Exit'), source: 'TUI', behavior: 'local' },
  ])
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null) {
    const record = error as Readonly<Record<string, unknown>>
    const message = record.message
    if (typeof message === 'string' && message !== '') {
      const code = record.code
      return typeof code === 'string' && code !== '' ? `${code}: ${message}` : message
    }
  }
  return String(error)
}

function projectionRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null
    ? value as Readonly<Record<string, unknown>>
    : undefined
}

function nonnegativeNumber(record: Readonly<Record<string, unknown>> | undefined, key: string): number | undefined {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function compactNumber(value: number): string {
  const scaled = (number: number): string => number >= 100
    ? String(Math.round(number))
    : String(Math.round(number * 10) / 10)
  if (value < 1_000) return String(Math.round(value))
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`
  return `${scaled(value / 1_000_000)}M`
}

function usageSourceLine(label: string, usage: AuxiliaryUsageBuckets): string {
  const input = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  const cache = input === 0 ? undefined : Math.round(usage.cacheReadTokens / input * 100)
  return ui(
    `Token · ${label} · 输入 ${compactNumber(input)} · 输出 ${compactNumber(usage.outputTokens)}${cache === undefined ? '' : ` · 缓存命中 ${cache}%`}`,
    `Token · ${label} · input ${compactNumber(input)} · output ${compactNumber(usage.outputTokens)}${cache === undefined ? '' : ` · cache hit ${cache}%`}`,
  )
}

function durationText(milliseconds: number): string {
  const seconds = milliseconds / 1_000
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

function assistantText(message: AssistantMessageNode): string {
  return message.blocks.flatMap((block) => {
    if (block.kind === 'text') return [block.text]
    if (block.kind === 'image') return [ui('[图片]', '[image]')]
    return []
  }).join('\n')
}

function latestModelRoute(snapshot: ConversationSnapshot): string | undefined {
  const request = snapshot.views.get('trajectory')?.requests.findLast(candidate => candidate.purpose === 'assistant'
    && candidate.requestConfig !== undefined)
  if (request?.requestConfig !== undefined) {
    const effort = request.requestConfig.reasoningEffort
    return `${request.requestConfig.provider}/${request.requestConfig.model}${effort === undefined ? '' : ` · ${effort}`}`
  }
  const message = snapshot.nodes.findLast(node => node.kind === 'assistant'
    && (node.requestConfig !== undefined || node.provenance !== undefined))
  if (message?.kind !== 'assistant') return undefined
  const provider = message.requestConfig?.provider ?? message.provenance?.provider
  const model = message.requestConfig?.model ?? message.provenance?.model
  if (provider === undefined || model === undefined) return undefined
  const effort = message.requestConfig?.reasoningEffort
  return `${provider}/${model}${effort === undefined ? '' : ` · ${effort}`}`
}

async function saveExport(path: string, stream: ReadableStream<Uint8Array>): Promise<number> {
  await mkdir(dirname(path), { recursive: true })
  const file = await open(path, 'wx').catch(async (error: unknown) => {
    await stream.cancel('export destination unavailable').catch(() => undefined)
    throw error
  })
  const reader = stream.getReader()
  let bytes = 0
  let complete = false
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      let offset = 0
      while (offset < next.value.byteLength) {
        const result = await file.write(next.value, offset, next.value.byteLength - offset, null)
        if (result.bytesWritten < 1) {
          throw new Error(ui('写入 Session Export 时没有取得进展', 'Session Export write made no progress'))
        }
        offset += result.bytesWritten
        bytes += result.bytesWritten
      }
    }
    await file.sync()
    complete = true
    return bytes
  } finally {
    if (!complete) await reader.cancel('export write failed').catch(() => undefined)
    reader.releaseLock()
    await file.close().catch(() => undefined)
    if (!complete) await unlink(path).catch(() => undefined)
  }
}

async function saveTextExport(path: string, text: string): Promise<number> {
  await mkdir(dirname(path), { recursive: true })
  const file = await open(path, 'wx')
  let complete = false
  try {
    const bytes = Buffer.byteLength(text, 'utf8')
    await file.write(Buffer.from(text, 'utf8'))
    await file.sync()
    complete = true
    return bytes
  } finally {
    await file.close().catch(() => undefined)
    if (!complete) await unlink(path).catch(() => undefined)
  }
}

function markdownExportName(title: string): string {
  const slug = title.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 80)
  return `${slug === '' ? 'session' : slug}.md`
}

function isPermissionSelect(value: unknown): value is PermissionSelectValue {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.currentValue !== 'string' || !Array.isArray(record.options)) return false
  return record.options.every((option) => {
    if (typeof option !== 'object' || option === null) return false
    const row = option as Record<string, unknown>
    return typeof row.value === 'string' && typeof row.name === 'string'
      && (row.description === undefined || typeof row.description === 'string')
  })
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isImageLimits(value: unknown): value is ImageLimits {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.maxImageBytes === 'number'
    && typeof row.maxImagesPerMessage === 'number'
    && typeof row.maxMessageImageBytes === 'number'
    && typeof row.maxImagePixels === 'number'
    && (row.maxImageDimension === undefined || isPositiveInt(row.maxImageDimension))
    && Array.isArray(row.mediaTypes)
    && row.mediaTypes.every(item => typeof item === 'string')
}

function mediaTypeOf(bytes: Uint8Array, path: string): TuiDraftAttachment['mediaType'] | undefined {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (String.fromCharCode(...bytes.slice(0, 6)) === 'GIF87a'
    || String.fromCharCode(...bytes.slice(0, 6)) === 'GIF89a') return 'image/gif'
  if (String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp'
  const lower = path.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  return undefined
}

function workspaceFor(
  sessionId: SessionId,
  path: string,
  workspaces: readonly WorkspaceView[],
): WorkspaceView | undefined {
  return workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    ?? workspaces.find(workspace => workspace.path === path)
}

/**
 * Compatibility controller used by terminal components. It stores only
 * cancellable catalog caches and draft images; every durable read/write goes
 * through the mounted Harness API, Remote, Session, or Workspace face.
 */
export interface TuiPromptDraft {
  readonly sessionId: SessionId
  readonly content: PromptContentPart[]
  readonly images: readonly TuiDraftAttachment[]
}
/** Explicit terminal admission budgets; these are not Host/model capacity metadata. */
export const TUI_FILE_DRAFT_BUDGET = Object.freeze({ maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024, maxFiles: 8 })
export class HarnessTuiCapabilities {
  private questionController: ContinuedQuestionController | undefined
  private readonly commandCatalogs = new Map<string, Promise<readonly TuiCommandCandidate[]>>()
  private readonly commandWarnings = new Map<string, readonly string[]>()
  private readonly modelCatalogs = new Map<SessionId, SessionModels>()
  private readonly modelLoads = new Map<SessionId, Promise<SessionModels>>()
  private readonly attachments: TuiDraftAttachment[] = []
  private readonly fileDrafts = new Map<SessionId, FileAttachmentController>()
  private readonly fileOwners = new Map<SessionId, unknown>()
  private readonly subagentPresentationAdapter: SubagentPresentationCapabilities
  private readonly rootSessionCatalogProjector = new RootSessionCatalogProjector()
  private permissionOptions: PermissionSelectValue['options'] | undefined
  private permissionDefaultOptions: PermissionSelectValue['options'] | undefined
  private permissionGeneration = 0
  private readonly permissionListeners = new Set<() => void>()
  private modelGeneration = 0
  private providerGeneration = 0
  private managementGeneration = 0
  private browserController?: SessionBrowserController

  /**
   * @param ctx - isolated Harness Client Context.
   * @param api - in-process API Proxy client used by the same Context.
   * @param profile - launcher-selected Profile name.
   * @param initialWorkspacePath - startup fallback until the current list row lands.
   */
  constructor(
    readonly ctx: TuiClientContext,
    private readonly api: IApiClient,
    private readonly profile: string,
    private readonly initialWorkspacePath: string,
    private readonly management?: TuiManagementBridge,
  ) {
    this.subagentPresentationAdapter = createSubagentPresentationCapabilities(ctx.sessions)
    ctx.effect?.(() => {
      let selected = ctx.sessions.list.getSnapshot().current
      const stopSelection = ctx.sessions.list.subscribe(() => {
        const current = ctx.sessions.list.getSnapshot().current
        if (current !== selected) { selected = current; this.managementGeneration += 1; this.dropCommandCatalog() }
      })
      const stopDescription = this.connectionHandle()?.hostDescription.subscribe(() => {
        this.managementGeneration += 1; this.dropCommandCatalog()
        if (this.connectionHandle()?.hostDescription.getSnapshot() === undefined) this.dropFileReceipts()
      })
      return () => { stopSelection(); stopDescription?.(); this.dropFileReceipts() }
    }, 'tui: optional view selection generation')
    const refreshPermissions = () => { void this.refreshPermissions() }
    ctx.remote.$on('permission-presets/catalog-changed', refreshPermissions)
    refreshPermissions()
    ctx.remote.$on('commands/change', () => { this.dropCommandCatalog() })
    ctx.remote.$on('agent-preset/selected', (sessionId: SessionId) => {
      this.dropCommandCatalog(sessionId)
      this.invalidateModels()
    })
    ctx.remote.$on('llm/adapters-updated', () => {
      this.invalidateModels()
      this.invalidateProviders()
    })
    ctx.remote.$on('settings/document-updated', () => {
      this.invalidateModels()
      this.invalidateProviders()
    })
    ctx.on('connection/reset', () => {
      this.dropFileReceipts()
      this.managementGeneration += 1
      this.permissionOptions = undefined
      this.permissionDefaultOptions = undefined
      refreshPermissions()
      this.dropCommandCatalog()
      this.invalidateModels()
      this.invalidateProviders()
      this.rootSessionCatalogProjector.clear()
    })
  }

  /** Feature-detected Harness-owned subagent presentation contract. */
  subagentPresentation(): SubagentPresentationCapabilities {
    return this.subagentPresentationAdapter
  }

  /**
   * Access the direct same-process management bridge when the launcher supplied it.
   * @returns Host Settings/Profile/plugin bridge.
   */
  managementBridge(): TuiManagementBridge {
    if (this.management === undefined) {
      throw new Error(ui(
        '当前 launcher 未提供 Settings/Profile/插件管理能力',
        'The current launcher does not provide Settings, Profile, or plugin management',
      ))
    }
    return this.management
  }

  /** One authoritative selection/connection source shared by optional native views. */
  managementState(): { readonly ready: boolean; readonly generation: number } {
    const value = this.optionalViewSource().getSnapshot()
    return { ready: value.ready, generation: this.managementGeneration }
  }

  /** A fresh scope observation for one explicitly invoked terminal plugin activity. */
  terminalExtensionSource(): OptionalViewSource { return this.optionalViewSource() }

  private optionalViewSource(): OptionalViewSource {
    const description = this.connectionHandle()?.hostDescription
    const selected = this.active()?.sessionId
    return {
      getSnapshot: () => {
        const active = this.active()
        return { sessionId: active?.sessionId ?? '', generation: this.managementGeneration,
          ready: active?.sessionId === selected && description?.getSnapshot() !== undefined && this.ctx.sessions.list.getSnapshot().phase === 'ready' && active?.session.getSnapshot().openState === 'open' }
      },
      subscribe: listener => {
        const stop = this.subscribeActive(() => listener())
        const stopDescription = description?.subscribe(() => { this.managementGeneration += 1; listener() })
        const stopReset = this.ctx.on('connection/reset', listener)
        return () => { stop(); stopDescription?.(); stopReset?.() }
      },
    }
  }

  mcpResources(): McpResourceController {
    const bridge = this.managementBridge().optionalViews
    if (bridge === undefined) throw new Error('MCP resource Host bridge is unavailable')
    return new McpResourceController(this.optionalViewSource(), bridge.mcp(this.requireActive().sessionId))
  }

  teamBoard(): TeamBoardController {
    const bridge = this.managementBridge().optionalViews
    if (bridge === undefined) throw new Error('Experimental Team Host bridge is unavailable')
    return new TeamBoardController(this.optionalViewSource(), bridge.team(this.requireActive().sessionId))
  }

  schedules(): ScheduleController {
    const bridge = this.managementBridge().optionalViews
    if (bridge === undefined) throw new Error('Native Schedule Host bridge is unavailable')
    return new ScheduleController(this.optionalViewSource(), bridge.schedule, () => bridge.scheduleMethods())
  }

  descendants(open: SubagentDescendantPort['open']): SubagentCatalogController {
    const bridge = this.managementBridge().optionalViews
    if (bridge === undefined) throw new Error('Host descendant catalog bridge is unavailable')
    const port = bridge.descendants(open)
    return new SubagentCatalogController(this.optionalViewSource(), { ...port, prepare: async (address, signal) => {
      signal.throwIfAborted()
      const result = await this.subagentPresentationAdapter.listDirectChildren(address.parentSessionId, { refresh: true })
      signal.throwIfAborted()
      if (result.support !== 'supported' || result.value.state !== 'ready'
        || !result.value.children.some(row => row.address?.parentSessionId === address.parentSessionId
          && row.address.childSessionId === address.childSessionId && row.address.mode === address.mode)) {
        throw new Error('Descendant direct-parent address changed or is unavailable')
      }
    } })
  }

  continuedQuestions(): ContinuedQuestionController {
    if (this.questionController !== undefined) return this.questionController
    const bridge = this.managementBridge().continuedQuestions
    if (bridge === undefined) throw new Error('Native continued-question bridge is unavailable')
    const description = this.connectionHandle()?.hostDescription
    const source: ContinuedQuestionSource = {
      getSnapshot: () => {
        const active = this.active()
        const gate = active === undefined ? undefined : bridge.gate(active.sessionId)
        return { sessionId: active?.sessionId ?? '', generation: this.managementGeneration,
          ready: active !== undefined && description?.getSnapshot() !== undefined && this.ctx.sessions.list.getSnapshot().phase === 'ready'
            && active.session.getSnapshot().openState === 'open',
          projection: active?.session.projections.faceOf('userQuestions').getSnapshot(),
          liveRoot: gate?.liveRoot, ...(gate?.liveRootReason === undefined ? {} : { liveRootReason: gate.liveRootReason }) }
      },
      subscribe: listener => {
        let owner: SessionFace | undefined
        let stopProjection: (() => void) | undefined
        const stopActive = this.subscribeActive(active => {
          if (active?.session !== owner) {
            stopProjection?.(); owner = active?.session
            stopProjection = owner?.projections.faceOf('userQuestions').subscribe(listener)
          }
          listener()
        })
        const stopDescription = description?.subscribe(listener)
        const stopReset = this.ctx.on('connection/reset', listener)
        return () => { stopActive(); stopProjection?.(); stopDescription?.(); stopReset?.() }
      },
    }
    const controller = new ContinuedQuestionController(source, bridge.remote,
      () => { const active = this.active(); return active === undefined ? undefined : bridge.gate(active.sessionId).methods })
    this.questionController = controller
    this.ctx.effect(() => () => controller.dispose(), 'tui: continued question observations')
    return controller
  }

  private localCommands(): readonly TuiCommandCandidate[] {
    const views = this.management?.optionalViews
    const active = this.active()
    const ready = this.connectionHandle()?.hostDescription.getSnapshot() !== undefined && active?.session.getSnapshot().openState === 'open'
    return tuiCommands().filter(command => {
      if (command.name === 'team') return ready && views !== undefined && active !== undefined && views.team(active.sessionId).reason() === undefined
      if (command.name === 'schedules') return ready && views?.scheduleMethods()?.has('schedule/catalog') === true
      if (command.name === 'descendants') return ready && views !== undefined && views.descendants(() => false).reason() === undefined
      if (command.name === 'account') return ready && this.accountAvailable()
      if (command.name === 'questions') return ready && active !== undefined
        && this.management?.continuedQuestions?.gate(active.sessionId).methods?.has('userQuestions/answer') === true
      return true
    })
  }

  accountAvailable(): boolean {
    return this.management?.intake?.account().account !== undefined
  }

  accountView(): { source: OptionalViewSource; controller: AccountHandoffController; callbackOrigin(): string | undefined } {
    const intake = this.managementBridge().intake
    if (intake === undefined || !this.accountAvailable()) throw new Error('Official account capability is unavailable')
    const source = this.optionalViewSource()
    new OptionalViewLifetime(source).scope()
    const controller = new AccountHandoffController(intake.account(), { version: PACKAGE_VERSION, locale: uiLocale(), timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 })
    return { source, controller, callbackOrigin: () => intake.callbackOrigin() }
  }

  async modelInformation(signal: AbortSignal): Promise<ModelInformation> {
    const intake = this.managementBridge().intake
    if (intake === undefined || !intake.available('models/catalog')) throw new Error('Native model catalog is unavailable')
    const source = this.optionalViewSource()
    const observedModelGeneration = this.modelGeneration
    const controller = new ModelInformationController(intake.model)
    try {
      return await new OptionalViewLifetime(source).run(signal, async current => {
        await controller.refresh(current)
        const directory = await this.loadModels()
        const evidence = await configuredModelEvidence(this.api, directory.current).catch(() => undefined)
        current.throwIfAborted()
        if (this.modelGeneration !== observedModelGeneration) throw new ManagementInterrupted(false, 'Model directory changed; refresh required')
        if (evidence !== undefined) controller.setEvidence(evidence)
        return controller.info(directory.current)
      })
    } finally { controller.dispose() }
  }

  /** Native archive/pin baseline plus the current complete Session directory. */
  sessionBrowser(): SessionBrowserController {
    if (this.browserController !== undefined) return this.browserController
    const bridge = this.managementBridge().sessionManagement
    if (bridge === undefined) throw new Error('The launcher does not provide native Session management')
    const description = this.connectionHandle()?.hostDescription
    const snapshot = () => {
      const sessions = this.ctx.sessions.list.getSnapshot()
      const workspace = bridge.snapshot()
      const rows = sessions.ids.flatMap(id => sessions.byId[id] ?? [])
      const roots = projectRootSessions(rows, rootCatalogRevision(rows)).roots
      return {
        sessions: roots, archivedSessionIds: workspace?.archivedSessionIds ?? [],
        pinnedSessionIds: workspace?.pinnedSessionIds ?? [],
        ...(workspace === undefined ? {} : { sessionOrder: workspace.items.flatMap(row => row.sessionIds) }),
        ready: description?.getSnapshot() !== undefined && sessions.phase === 'ready' && workspace !== undefined,
        generation: this.managementGeneration,
      }
    }
    this.browserController = new SessionBrowserController({
      source: { getSnapshot: snapshot, subscribe: listener => {
        const stops = [this.ctx.sessions.list.subscribe(listener), bridge.subscribe(listener)]
        if (description !== undefined) stops.push(description.subscribe(() => { this.managementGeneration += 1; listener() }))
        return () => { for (const stop of stops) stop() }
      } },
      methods: () => bridge.methods(),
      remote: {
        archiveSession: request => this.ctx.remote.workspace.archiveSession(request),
        unarchiveSession: request => this.ctx.remote.workspace.unarchiveSession(request),
        pinSession: request => this.ctx.remote.workspace.pinSession(request),
        unpinSession: request => this.ctx.remote.workspace.unpinSession(request),
        cancel: async request => {
          const { result } = await this.api.sessions.cancel(request)
          if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
          return { ok: true, value: result.value }
        },
      },
      open: id => this.openSession(id),
    })
    return this.browserController
  }

  /** The viewer shares the current Runtime window; it never requests a parallel history fold. */
  artifactViewer(links: { copy(text: string): void; open?(href: string, signal: AbortSignal): Promise<void> }): ArtifactViewController {
    const bridge = this.managementBridge().artifacts
    const description = this.connectionHandle()?.hostDescription
    const initialId = this.active()?.sessionId
    if (initialId !== undefined && bridge?.prepareRoot !== undefined) void bridge.prepareRoot(initialId, AbortSignal.timeout(10_000)).catch(() => {})
    const source = {
      getSnapshot: () => {
        const active = this.active()
        const state = active?.session.getSnapshot()
        return {
          sessionId: active?.sessionId ?? '' as SessionId,
          generation: this.managementGeneration,
          ready: description?.getSnapshot() !== undefined && state?.openState === 'open' && active?.session.recordedEvents !== undefined,
          events: active?.session.recordedEvents?.().map(({ event, view }) => ({ ...event, ...(view === undefined ? {} : { view }) })) ?? [],
          projections: { plan: active?.session.projections.faceOf('plan').getSnapshot(), todos: active?.session.projections.faceOf('todos').getSnapshot() },
          ...(active === undefined || bridge?.workspaceRoot?.(active.sessionId) === undefined ? {} : { hostWorkspacePath: bridge.workspaceRoot(active.sessionId)! }),
          hasMoreHistory: state?.hasMore ?? true,
        }
      },
      subscribe: (listener: () => void) => {
        let projectionStops: (() => void)[] = []
        let selected: SessionId | undefined
        const stop = this.subscribeActive(active => {
          if (selected !== active?.sessionId) {
            for (const dispose of projectionStops) dispose()
            selected = active?.sessionId
            if (selected !== undefined && bridge?.prepareRoot !== undefined) void bridge.prepareRoot(selected, AbortSignal.timeout(10_000)).catch(() => {})
            projectionStops = active === undefined ? [] : ['plan', 'todos'].map(key => active.session.projections.faceOf(key).subscribe(listener))
          }
          listener()
        })
        const stopDescription = description?.subscribe(() => { this.managementGeneration += 1; listener() })
        const stopFiles = bridge?.subscribe?.(listener)
        return () => { stop(); stopDescription?.(); stopFiles?.(); for (const dispose of projectionStops) dispose() }
      },
    }
    const viewer = new ArtifactViewController({ source, links,
      ...(bridge === undefined ? {} : { files: bridge, review: bridge }),
      capability: endpoint => bridge === undefined ? undefined : endpoint.startsWith('workspaceFiles/')
        ? bridge.gate?.(endpoint.slice('workspaceFiles/'.length) as import('./host-file-controller.ts').HostFileMethod, this.active()?.sessionId ?? '') ?? { available: false, reason: 'Authenticated Host file gate is unavailable' }
        : { available: bridge.available(endpoint) },
    })
    this.ctx.effect(() => () => viewer.dispose(), 'tui: recorded artifact viewer')
    return viewer
  }

  /** Official configuration faces used by the shared Provider manager. */
  providerApi(): ProviderApi { return this.api }

  /** Generation invalidated by official Provider/Settings events and connection resets. */
  providerStateGeneration(): number { return this.providerGeneration }

  /** Drop cached Session model directories after an explicit Provider write. */
  invalidateModelDirectory(): void { this.invalidateModels() }

  /**
   * Read the Profile selected by the launcher.
   * @returns launcher-selected current Profile name.
   */
  currentProfile(): string { return this.profile }

  /**
   * Resolve the Runtime's current selection and stable Session face.
   * @returns the active Session binding, or undefined when selection is empty.
   */
  active(): TuiActiveSession | undefined {
    const sessions = this.ctx.sessions.list.getSnapshot()
    const sessionId = sessions.current
    if (sessionId === undefined) return undefined
    const summary = sessions.byId[sessionId]
    const binding = this.ctx.sessions.binding(sessionId)
    if (summary === undefined || binding === undefined) return undefined
    const workspacePath = summary.cwd ?? this.initialWorkspacePath
    const workspace = workspaceFor(sessionId, workspacePath, this.ctx.workspaces.list.getSnapshot().items)
    return {
      sessionId,
      session: binding.session,
      summary,
      workspacePath,
      ...(workspace === undefined ? {} : { workspaceId: workspace.workspaceId }),
    }
  }

  /** Resolve one stable Session face without changing the Runtime's current selection. */
  sessionTarget(sessionId: SessionId): TuiActiveSession | undefined {
    const summary = this.ctx.sessions.list.getSnapshot().byId[sessionId]
    const binding = this.ctx.sessions.binding(sessionId)
    if (summary === undefined || binding === undefined) return undefined
    const workspacePath = summary.cwd ?? this.initialWorkspacePath
    const workspace = workspaceFor(sessionId, workspacePath, this.ctx.workspaces.list.getSnapshot().items)
    return {
      sessionId,
      session: binding.session,
      summary,
      workspacePath,
      ...(workspace === undefined ? {} : { workspaceId: workspace.workspaceId }),
    }
  }

  private requireSessionTarget(sessionId: SessionId): TuiActiveSession {
    const target = this.sessionTarget(sessionId)
    if (target === undefined) throw new Error(ui(`找不到会话 ${sessionId}`, `Session ${sessionId} was not found`))
    return target
  }

  /**
   * Follow selection changes and the currently selected Session snapshot.
   * @param listener - receives the active binding and snapshot, or two undefined values after selection clears.
   * @returns disposer for both Runtime subscriptions.
   */
  subscribeActive(listener: (
    active: TuiActiveSession | undefined,
    snapshot: ConversationSnapshot | undefined,
  ) => void): () => void {
    let selected: SessionId | undefined
    let stopSession = (): void => undefined
    const bind = (): void => {
      const active = this.active()
      if (active === undefined) {
        if (selected !== undefined) {
          stopSession()
          stopSession = (): void => undefined
          selected = undefined
        }
        listener(undefined, undefined)
        return
      }
      if (selected !== active.sessionId) {
        stopSession()
        selected = active.sessionId
        const notify = (): void => {
          const current = this.active()
          if (current === undefined || current.sessionId !== selected) return
          listener(current, current.session.getSnapshot())
        }
        const stopSnapshot = active.session.subscribe(notify)
        const stopPermissions = active.session.projections.faceOf('permissions').subscribe(notify)
        stopSession = () => { stopSnapshot(); stopPermissions() }
      }
      listener(active, active.session.getSnapshot())
    }
    this.permissionListeners.add(bind)
    const stopList = this.ctx.sessions.list.subscribe(bind)
    bind()
    return () => {
      this.permissionListeners.delete(bind)
      stopSession()
      stopList()
    }
  }

  /**
   * Read the current status strip, optionally refreshing the model directory.
   * @param refreshModel - whether to repull model metadata before rendering.
   * @returns status facts derived from current Harness projections.
   */
  async headerFacts(refreshModel = false): Promise<TuiHeaderFacts> {
    const active = this.requireActive()
    if (refreshModel || !this.modelCatalogs.has(active.sessionId)) {
      await this.loadModels(active.sessionId).catch(() => undefined)
    }
    const model = this.modelCatalogs.get(active.sessionId)?.current
    const modelRoute = model === undefined
      ? latestModelRoute(active.session.getSnapshot())
      : `${model.provider}/${model.model}${model.reasoningEffort === undefined ? '' : ` · ${model.reasoningEffort}`}`
    const effortSeparator = modelRoute?.lastIndexOf(' · ') ?? -1
    const permission = this.permissionValue(active.session)
    const context = this.sessionStatistics().context
    const connection = (this.ctx as TuiClientContext & { readonly connection: ConnectionHandle }).connection
    return {
      hostVersion: connection.hostDescription.getSnapshot()?.version ?? ui('未知', 'Unknown'),
      nodeVersion: process.version,
      platform: process.platform,
      architecture: process.arch,
      profile: this.profile,
      workspace: active.workspacePath,
      session: active.summary.displayTitle,
      mode: active.summary.agentPreset ?? ui('未声明', 'Not declared'),
      model: modelRoute ?? '',
      ...(model?.reasoningEffort !== undefined
        ? { reasoning: model.reasoningEffort }
        : effortSeparator === -1 ? {} : { reasoning: modelRoute?.slice(effortSeparator + 3) ?? '' }),
      permission: permission?.currentValue ?? ui('未提供', 'Not available'),
      running: active.session.getSnapshot().running,
      ...(context === undefined ? {} : { context }),
    }
  }

  /**
   * Dynamically merge TUI commands, the current Host command directory, and user-invocable Skills.
   * @param signal - optional cancellation signal for Host catalog requests.
   * @returns the merged, collision-checked command catalog.
   */
  commandCatalog(signal?: AbortSignal): Promise<readonly TuiCommandCandidate[]> {
    signal?.throwIfAborted()
    const sessionId = this.active()?.sessionId
    if (sessionId === undefined) return Promise.resolve(this.localCommands())
    const key = `${sessionId}:${uiLocale()}`
    const existing = this.commandCatalogs.get(key)
    let request: Promise<readonly TuiCommandCandidate[]>
    request = existing ?? this.readCommandCatalog(sessionId).then(({ commands, warnings }) => {
      // A reset or explicit refresh invalidates an in-flight directory too.
      if (this.commandCatalogs.get(key) !== request) return this.localCommands()
      this.commandWarnings.set(key, warnings)
      if (warnings.length > 0) this.commandCatalogs.delete(key) // Retry degraded sources on next use.
      return commands
    }).catch((error: unknown) => {
      if (this.commandCatalogs.get(key) === request) this.commandCatalogs.delete(key)
      throw error
    })
    if (existing === undefined) this.commandCatalogs.set(key, request)
    if (signal === undefined) return request
    return request.then((catalog) => {
      signal.throwIfAborted()
      return catalog
    })
  }

  /** Diagnostics for the current directory; unavailable sources never remove local commands. */
  commandCatalogWarnings(): readonly string[] {
    const sessionId = this.active()?.sessionId
    return sessionId === undefined ? [] : this.commandWarnings.get(`${sessionId}:${uiLocale()}`) ?? []
  }

  /**
   * Public Connection RPC face used by optional plugin shells.
   * @returns the mounted caller, when the Client Connection handle exists.
   */
  connectionRpc(): ConnectionHandle['rpc'] | undefined {
    return this.connectionHandle()?.rpc
  }

  /**
   * State-free probe for the Clarify Remote receiver.
   * @param signal - optional cancellation for the probe RPC.
   * @returns true only when the impossible-processId probe gets PROCESS_NOT_FOUND.
   */
  async clarifyRemotePresent(signal?: AbortSignal): Promise<boolean> {
    const rpc = this.connectionRpc()
    if (rpc === undefined) return false
    return probeClarifyRemote((channel, endpoint, payload, inner) => rpc.call(channel, endpoint, payload, inner), signal)
  }

  private connectionHandle(): ConnectionHandle | undefined {
    return (this.ctx as TuiClientContext & { readonly connection?: ConnectionHandle }).connection
  }

  /** Invalidate the current command/Skill snapshot and repull on next use. */
  invalidateCommandCatalog(): void {
    this.dropCommandCatalog(this.active()?.sessionId)
  }

  private dropCommandCatalog(sessionId?: SessionId): void {
    if (sessionId === undefined) {
      this.commandCatalogs.clear()
      this.commandWarnings.clear()
      return
    }
    const prefix = `${sessionId}:`
    for (const key of this.commandCatalogs.keys()) {
      if (key.startsWith(prefix)) this.commandCatalogs.delete(key)
    }
    for (const key of this.commandWarnings.keys()) {
      if (key.startsWith(prefix)) this.commandWarnings.delete(key)
    }
  }

  /**
   * List every Host Agent Preset without a client-side enum.
   * @returns the current Host-owned mode directory.
   */
  async listModes(): Promise<readonly TuiModeOption[]> {
    const active = this.requireActive()
    const response = await this.api.agentPresets.list({})
    if (!response.result.ok) {
      throw new Error(ui(`读取模式失败：${response.result.error.message}`, `Failed to load modes: ${response.result.error.message}`))
    }
    return response.result.value.presets.map(preset => ({
      id: preset.id,
      label: preset.name ?? preset.id,
      ...(preset.description === undefined ? {} : { description: preset.description }),
      current: active.summary.agentPreset === preset.id,
      isDefault: preset.isDefault,
      ...(preset.broken === undefined ? {} : { disabledReason: preset.broken }),
    }))
  }

  /**
   * Whether selecting another Preset must create a same-workspace session.
   * @returns true when the active Session already contains conversation state.
   */
  modeNeedsNewSession(): boolean {
    return !this.requireActive().summary.blank
  }

  /**
   * Apply a Preset to a blank session or to a newly connected blank in the same Workspace.
   * @param agentPreset - opaque Host Agent Preset identifier.
   * @param allowNewSession - whether an active conversation may move to a new blank Session.
   * @returns the Session receiving the selected Preset.
   */
  async selectMode(agentPreset: string, allowNewSession: boolean): Promise<SessionId> {
    const source = this.requireActive()
    let target = source
    if (!source.summary.blank) {
      if (!allowNewSession) {
        throw new Error(ui('活跃会话不能原地切换模式', 'An active session cannot change mode in place'))
      }
      let workspaceId = source.workspaceId
      if (workspaceId === undefined) {
        workspaceId = (await this.ctx.workspaces.create({ path: source.workspacePath })).workspaceId
      }
      const sessionId = await this.ctx.workspaces.connectWorkspace(workspaceId)
      const summary = this.ctx.sessions.list.getSnapshot().byId[sessionId]
      const binding = this.ctx.sessions.binding(sessionId)
      if (summary === undefined || binding === undefined || sessionId === source.sessionId) {
        throw new Error(ui(
          'Harness 未提供可用于模式切换的同工作区空白会话',
          'Harness did not provide a blank same-workspace session for the mode change',
        ))
      }
      target = {
        sessionId,
        session: binding.session,
        summary,
        workspacePath: summary.cwd ?? source.workspacePath,
        workspaceId,
      }
    }
    const response = await this.api.agentPresets.select({ sessionId: target.sessionId, agentPreset })
    if (!response.result.ok) {
      throw new Error(ui(`切换模式失败：${response.result.error.message}`, `Failed to change mode: ${response.result.error.message}`))
    }
    this.ctx.sessions.noteAgentPreset(target.sessionId, response.result.value.agentPreset)
    this.ctx.sessions.open(target.sessionId)
    this.dropCommandCatalog(target.sessionId)
    return target.sessionId
  }

  /**
   * Load the current session's Provider/model directory.
   * @param sessionId - Session whose routable model directory should be read.
   * @returns the current Provider/model directory.
   */
  loadModels(sessionId = this.requireActive().sessionId): Promise<SessionModels> {
    const existing = this.modelLoads.get(sessionId)
    if (existing !== undefined) return existing
    const generation = this.modelGeneration
    const request = this.api.sessions.models({ sessionId }).then((response) => {
      if (!response.result.ok) {
        throw new Error(ui(`读取模型失败：${response.result.error.message}`, `Failed to load models: ${response.result.error.message}`))
      }
      if (generation === this.modelGeneration) this.modelCatalogs.set(sessionId, response.result.value)
      return response.result.value
    }).finally(() => {
      if (this.modelLoads.get(sessionId) === request) this.modelLoads.delete(sessionId)
    })
    this.modelLoads.set(sessionId, request)
    return request
  }

  /**
   * Flatten the Host model groups while keeping selection values opaque.
   * @returns terminal options, adapter failures, and route availability.
   */
  async listModels(): Promise<{ options: readonly TuiModelOption[]; failures: readonly string[]; routable: boolean }> {
    const directory = await this.loadModels()
    const options = directory.groups.flatMap(group => group.models.map((model): TuiModelOption => {
      const current = directory.current.provider === group.id && directory.current.model === model.id
      return {
        id: `${group.id}\u0000${model.id}`,
        label: model.name,
        description: `${group.name}${model.description === undefined ? '' : ` · ${model.description}`}`,
        selection: { provider: group.id, model: model.id },
        efforts: model.reasoning?.efforts ?? [],
        ...(model.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
        ...(current && directory.current.reasoningEffort !== undefined
          ? { currentEffort: directory.current.reasoningEffort }
          : {}),
        current,
      }
    }))
    return {
      options,
      failures: directory.failures.map(failure => `${failure.name}: ${failure.message}`),
      routable: directory.routable,
    }
  }

  /**
   * Select one complete Provider/model/reasoning route through session.selectModel.
   * @param selection - complete opaque route selected from the Host directory.
   */
  async selectModel(selection: ModelSelection): Promise<void> {
    const active = this.requireActive()
    const response = await this.api.sessions.selectModel({ sessionId: active.sessionId, ...selection })
    if (!response.result.ok) {
      throw new Error(ui(`切换模型失败：${response.result.error.message}`, `Failed to change model: ${response.result.error.message}`))
    }
    const current = this.modelCatalogs.get(active.sessionId)
    this.invalidateModels()
    if (current !== undefined) {
      this.modelCatalogs.set(active.sessionId, { ...current, current: response.result.value.selected, routable: true })
    } else {
      await this.loadModels(active.sessionId)
    }
  }

  /**
   * Read native current selection with the separate live permission catalog.
   * @returns Host-ordered permission choices with conservative risk metadata.
   */
  listPermissions(forNewSessions = false): readonly TuiPermissionOption[] {
    const value = this.permissionValue(this.requireActive().session)
    if (value === undefined) {
      throw new Error(ui('当前 Profile 未提供权限投影', 'The current Profile does not provide a permission projection'))
    }
    const options = forNewSessions ? this.permissionDefaultOptions ?? value.options : value.options
    return options
      .filter(option => option.value !== 'custom')
      .map(option => ({
        id: option.value,
        ...autoPermissionPresentation(option, ui('zh', 'en')),
        current: option.value === value.currentValue,
        needsConfirmation: this.permissionNeedsConfirmation(option.value),
      }))
  }

  /**
   * Return the next Host-ordered permission option for Shift+Tab.
   * @returns the next cyclic permission option.
   */
  nextPermission(): TuiPermissionOption {
    const options = this.listPermissions()
    if (options.length === 0) {
      throw new Error(ui('当前 Profile 没有可切换的权限预设', 'The current Profile has no switchable permission preset'))
    }
    const index = options.findIndex(option => option.current)
    return options[(index + 1 + options.length) % options.length] as TuiPermissionOption
  }

  /**
   * Unknown options carry no risk metadata today and therefore confirm conservatively.
   * @param id - Host permission value.
   * @returns true when the transition requires explicit confirmation.
   */
  permissionNeedsConfirmation(id: string): boolean {
    return id === FULL_ACCESS_PRESET || !SAFE_PERMISSION_PRESETS.has(id)
  }

  /**
   * Submit the existing Host /permission command; no local permission state is written.
   * @param id - Host permission value selected by the user.
   */
  async selectPermission(id: string, sessionId = this.requireActive().sessionId): Promise<void> {
    const active = this.requireActive()
    if (active.sessionId !== sessionId) {
      throw new Error(ui('会话已切换，请重新选择权限', 'The session changed; select the permission again'))
    }
    if (!this.listPermissions().some(option => option.id === id)) {
      throw new Error(ui(`未知权限预设 ${JSON.stringify(id)}`, `Unknown permission preset ${JSON.stringify(id)}`))
    }
    // dsh 0.1.5-rc.1 renamed images to submittedAttachments. Use the mounted
    // descriptor (legacy view fixtures remain supported), never retry a
    // potentially executed permission command with another argument shape.
    const fields = this.ctx.typert.remotes.get('commands/execute')?.parameters.map(parameter => parameter.wire).join(',')
    const commands = this.ctx.remote.commands
    const line = `/permission ${id}`
    let result: Awaited<ReturnType<typeof commands.execute>>
    if (fields === 'agentId,line,submittedAttachments' || fields === 'agentId,line,images') result = await commands.execute(sessionId, line, [])
    else if (fields === 'agentId,line') {
      result = await Reflect.apply(commands.execute, commands, [sessionId, line])
    } else {
      throw new Error(ui('Host 权限命令契约不兼容', 'The Host permission command contract is incompatible'))
    }
    if (!result.ok) {
      throw new Error(ui(`切换权限失败：${result.error.message}`, `Failed to change permission: ${result.error.message}`))
    }
    if (result.value === undefined) {
      throw new Error(ui(
        `Host 未识别权限预设 ${JSON.stringify(id)}`,
        `The Host did not recognize permission preset ${JSON.stringify(id)}`,
      ))
    }
    if (result.value.result?.kind !== 'success') {
      const message = result.value.result?.kind === 'error'
        ? result.value.result.text
        : ui('Host 未返回有效的执行结果', 'The Host did not return a valid execution result')
      throw new Error(ui(`切换权限失败：${message}`, `Failed to change permission: ${message}`))
    }
  }

  /**
   * Record session-level feedback through the existing Host command while the
   * TUI decorator supplies terminal-native input and message-rating choices.
   * @param text - human-authored session feedback.
   */
  async recordSessionFeedback(text: string): Promise<void> {
    const normalized = text.trim()
    if (normalized === '') throw new Error(ui('会话反馈不能为空', 'Session feedback cannot be empty'))
    const result = await this.requireActive().session.command(`/feedback ${normalized}`)
    if (!result.ok) {
      throw new Error(ui(`提交会话反馈失败：${result.error.message}`, `Failed to submit session feedback: ${result.error.message}`))
    }
    if (!result.value.matched) {
      throw new Error(ui('当前 Profile 未提供会话反馈功能', 'The current Profile does not provide session feedback'))
    }
  }

  /**
   * Visible, non-archived session rows in Runtime order.
   * @returns the current visible Session registry.
   */
  listSessions(): readonly SessionSummary[] {
    const sessions = this.ctx.sessions.list.getSnapshot()
    const archived = new Set(this.ctx.workspaces.list.getSnapshot().archivedSessionIds)
    return sessions.ids.flatMap((id) => {
      const row = sessions.byId[id]
      return row === undefined || archived.has(id) ? [] : [row]
    })
  }

  /** Root-only ordinary Session directory with conservative compatibility fallback. */
  async listRootSessions(): Promise<RootCatalogResult<SessionSummary>> {
    const rows = this.listSessions()
    return this.rootSessionCatalogProjector.project(
      rows,
      rootCatalogRevision(rows),
      this.subagentPresentationAdapter,
    )
  }

  /**
   * Search visible session message content through the Host index.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for a superseded search.
   * @returns bounded Host search hits.
   */
  async searchSessions(query: string, signal: AbortSignal): Promise<{
    readonly items: readonly SessionSearchResultItem[]
    readonly hasMore: boolean
  }> {
    const result = await this.ctx.sessions.search(query, signal)
    if (!result.ok) {
      throw new Error(ui(`搜索会话失败：${result.error.message}`, `Failed to search sessions: ${result.error.message}`))
    }
    return result.value
  }

  /**
   * Select an existing Runtime session.
   * @param sessionId - existing Session identifier.
   */
  openSession(sessionId: SessionId): void {
    if (this.ctx.sessions.list.getSnapshot().byId[sessionId] === undefined) {
      throw new Error(ui(`找不到会话 ${sessionId}`, `Session ${sessionId} was not found`))
    }
    this.ctx.sessions.open(sessionId)
  }

  /**
   * Start or reuse the selected Workspace's blank session through Workspace Runtime.
   * @param workspaceId - optional explicit Workspace selection.
   * @returns the opened blank Session, or undefined when no Workspace exists.
   */
  async newSession(workspaceId?: WorkspaceId): Promise<SessionId | undefined> {
    const active = this.active()
    const target = workspaceId ?? active?.workspaceId ?? this.ctx.workspaces.list.getSnapshot().recentWorkspaceId
    if (target === undefined) {
      this.ctx.sessions.clear()
      return undefined
    }
    const sessionId = await this.ctx.workspaces.connectWorkspace(target)
    this.ctx.sessions.open(sessionId)
    return sessionId
  }

  /**
   * Fork the current session at its latest completed turn and open the child.
   * @returns the opened child Session identifier.
   */
  async forkSession(targetSessionId = this.requireActive().sessionId): Promise<SessionId> {
    this.requireSessionTarget(targetSessionId)
    const sessionId = await this.ctx.sessions.fork({ sessionId: targetSessionId, increaseTitle: true })
    this.ctx.sessions.open(sessionId)
    return sessionId
  }

  /**
   * Rename the current session through the Session face.
   * @param title - requested Session title.
   * @returns the title accepted by the Host.
   */
  async renameSession(targetSessionId: SessionId, title: string): Promise<string> {
    const result = await this.requireSessionTarget(targetSessionId).session.rename(title)
    if (!result.ok) {
      throw new Error(ui(`重命名失败：${result.error.message}`, `Rename failed: ${result.error.message}`))
    }
    return result.value.title
  }

  /** Archive the current session through Workspace Runtime. */
  async archiveSession(targetSessionId = this.requireActive().sessionId, signal = new AbortController().signal): Promise<void> {
    await this.sessionBrowser().mutate('archive', targetSessionId, signal)
  }

  /**
   * Current Workspace registry projection.
   * @returns the current Host-owned Workspace rows.
   */
  listWorkspaces(): readonly WorkspaceView[] {
    return this.ctx.workspaces.list.getSnapshot().items
  }

  /**
   * Register a path, connect its blank session, and open it.
   * @param path - user-selected Workspace path.
   * @returns the opened blank Session identifier.
   */
  async openWorkspace(path: string): Promise<SessionId> {
    const workspace = await this.ctx.workspaces.create({ path: resolve(path) })
    const sessionId = await this.ctx.workspaces.connectWorkspace(workspace.workspaceId)
    this.ctx.sessions.open(sessionId)
    return sessionId
  }

  /**
   * Open a registered Workspace through its reusable blank Session.
   * @param workspaceId - target Harness Workspace.
   * @returns opened Session id.
   */
  async selectWorkspace(workspaceId: WorkspaceId): Promise<SessionId> {
    const sessionId = await this.ctx.workspaces.connectWorkspace(workspaceId)
    this.ctx.sessions.open(sessionId)
    return sessionId
  }

  /**
   * Rename a Workspace through the Runtime domain.
   * @param workspaceId - authoritative Workspace identifier.
   * @param title - requested display title.
   * @returns updated Host-owned Workspace row.
   */
  renameWorkspace(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView> {
    return this.ctx.workspaces.rename(workspaceId, title)
  }

  /**
   * Remove only a Workspace registry row; files and Session logs remain untouched.
   * @param workspaceId - authoritative Workspace identifier.
   */
  deleteWorkspace(workspaceId: WorkspaceId): Promise<void> {
    return this.ctx.workspaces.delete(workspaceId)
  }

  /**
   * Move one Workspace before another, or append it when the anchor is omitted.
   * @param workspaceId - Workspace being moved.
   * @param beforeWorkspaceId - optional insertion anchor.
   */
  moveWorkspace(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void> {
    return this.ctx.workspaces.insertBefore(workspaceId, beforeWorkspaceId)
  }

  /**
   * Move an accounted Session inside its Workspace-owned manual order.
   * @param workspaceId - Workspace that owns the manual order.
   * @param sessionId - Session being moved.
   * @param beforeSessionId - optional insertion anchor.
   * @returns updated Host-owned Workspace row.
   */
  moveWorkspaceSession(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<WorkspaceView> {
    return this.ctx.workspaces.insertSessionBefore(workspaceId, sessionId, beforeSessionId)
  }

  /**
   * Add a validated image path to the transient next-prompt draft.
   * @param rawPath - absolute or Workspace-relative image path.
   * @returns validated transient attachment metadata and bytes.
   */
  async addAttachment(rawPath: string): Promise<TuiDraftAttachment> {
    const active = this.requireActive()
    const input = rawPath.trim()
    if (input === '' || input === '""' || input === "''") {
      throw new Error(ui('附件路径不能为空', 'Attachment path cannot be empty'))
    }
    let path: string
    try {
      path = resolveHarnessUserPath(input, active.workspacePath)
    } catch {
      throw new Error(ui('附件 file URL 无效', 'Attachment file URL is invalid'))
    }
    const file = await stat(path)
    if (!file.isFile()) throw new Error(ui('附件路径不是文件', 'Attachment path is not a file'))
    const bytes = await readFile(path)
    const mediaType = mediaTypeOf(bytes, path)
    if (mediaType === undefined) {
      throw new Error(ui('只支持 PNG、JPEG、GIF 或 WebP 图片', 'Only PNG, JPEG, GIF, and WebP images are supported'))
    }
    const data = bytes.toString('base64')
    const dimensions = getImageDimensions(data, mediaType)
    const limitsValue = active.session.projections.faceOf('imageLimits').getSnapshot()
    const limits = isImageLimits(limitsValue) ? limitsValue : undefined
    if (limits !== undefined) {
      if (!limits.mediaTypes.includes(mediaType)) {
        throw new Error(ui(`当前 Host 不接受 ${mediaType}`, `The current Host does not accept ${mediaType}`))
      }
      if (bytes.byteLength > limits.maxImageBytes) {
        throw new Error(ui(
          `图片超过单文件限制 ${limits.maxImageBytes} 字节`,
          `Image exceeds the per-file limit of ${limits.maxImageBytes} bytes`,
        ))
      }
      if (this.attachments.length + 1 > limits.maxImagesPerMessage) {
        throw new Error(ui(
          `每条消息最多 ${limits.maxImagesPerMessage} 张图片`,
          `Each message can include at most ${limits.maxImagesPerMessage} image(s)`,
        ))
      }
      const total = this.attachments.reduce((sum, item) => sum + item.bytes, 0) + bytes.byteLength
      if (total > limits.maxMessageImageBytes) {
        throw new Error(ui(
          `图片总大小超过 ${limits.maxMessageImageBytes} 字节`,
          `Total image size exceeds ${limits.maxMessageImageBytes} bytes`,
        ))
      }
      if (dimensions !== null && dimensions.widthPx * dimensions.heightPx > limits.maxImagePixels) {
        throw new Error(ui(`图片像素超过 ${limits.maxImagePixels}`, `Image pixels exceed ${limits.maxImagePixels}`))
      }
      if (
        typeof limits.maxImageDimension === 'number'
        && dimensions !== null
        && Math.max(dimensions.widthPx, dimensions.heightPx) > limits.maxImageDimension
      ) {
        throw new Error(ui(
          `图片边长超过 ${limits.maxImageDimension}`,
          `Image side exceeds ${limits.maxImageDimension}`,
        ))
      }
    }
    const attachment: TuiDraftAttachment = {
      path,
      name: basename(path),
      mediaType,
      data,
      bytes: bytes.byteLength,
      ...(dimensions === null ? {} : { width: dimensions.widthPx, height: dimensions.heightPx }),
    }
    this.attachments.push(attachment)
    return attachment
  }

  /**
   * Snapshot of transient image drafts.
   * @returns a copy of the next-prompt attachment list.
   */
  draftAttachments(): readonly TuiDraftAttachment[] {
    return [...this.attachments]
  }

  /** Restore one frozen parent composer attachment list by exact object identity. */
  restoreDraftAttachments(items: readonly TuiDraftAttachment[]): void {
    this.attachments.splice(0, this.attachments.length, ...items)
  }

  /** Clear transient image drafts without touching durable attachment storage. */
  clearAttachments(): void {
    this.attachments.splice(0)
  }

  /** True authority is supplied by the native Files/Agent composition, not the global upload descriptor. */
  fileIntakeReason(): string | undefined {
    const active = this.active()
    if (active === undefined) return 'No Session is open'
    const state = this.optionalViewSource().getSnapshot()
    if (!state.ready) return 'Host disconnected or Session not ready'
    return this.management?.fileReceipts?.forSession(active.sessionId).reason() ??
      (this.management?.fileReceipts === undefined ? 'Native Files intake bridge is unavailable' : undefined)
  }
  fileReferenceReason(): string | undefined {
    const active = this.active()
    if (active === undefined || !this.optionalViewSource().getSnapshot().ready) return 'Host disconnected or Session not ready'
    return this.management?.fileReceipts?.forSession(active.sessionId).referencesReason() ??
      (this.management?.fileReceipts === undefined ? 'Native file references bridge is unavailable' : undefined)
  }
  private fileController(upload = true): FileAttachmentController {
    const active = this.requireActive(), reason = upload ? this.fileIntakeReason() : this.fileReferenceReason()
    if (reason !== undefined) throw new Error(reason)
    this.validateFileOwner(active.sessionId)
    let controller = this.fileDrafts.get(active.sessionId)
    if (controller === undefined) {
      const port = this.management!.fileReceipts!.forSession(active.sessionId)
      controller = new FileAttachmentController(port.remote, active.sessionId, true, TUI_FILE_DRAFT_BUDGET)
      this.fileDrafts.set(active.sessionId, controller)
      this.fileOwners.set(active.sessionId, port.owner())
    }
    return controller
  }
  private dropFileReceipts(): void {
    for (const controller of this.fileDrafts.values()) controller.dispose()
    this.fileDrafts.clear(); this.fileOwners.clear()
  }
  private validateFileOwner(id: SessionId): void {
    if (!this.fileDrafts.has(id)) return
    const owner = this.management?.fileReceipts?.forSession(id).owner()
    if (owner !== this.fileOwners.get(id)) {
      this.fileDrafts.get(id)?.dispose(); this.fileDrafts.delete(id); this.fileOwners.delete(id)
    }
  }
  draftFiles(): readonly StagedFile[] {
    const id = this.active()?.sessionId
    if (id !== undefined) this.validateFileOwner(id)
    return id === undefined ? [] : this.fileDrafts.get(id)?.draft ?? []
  }
  removeFileReceipt(receiptId: StagedFile['receiptId'], sessionId = this.requireActive().sessionId): void {
    if (this.active()?.sessionId !== sessionId) throw new Error('File draft owner changed; reopen /attachments')
    this.fileDrafts.get(sessionId)?.remove(receiptId)
  }
  clearPendingAttachments(): void {
    this.clearAttachments()
    const id = this.active()?.sessionId
    if (id !== undefined) this.fileDrafts.get(id)?.clear()
  }
  async addFile(rawPath: string, signal: AbortSignal): Promise<StagedFile> {
    const active = this.requireActive(), controller = this.fileController()
    const path = resolveHarnessUserPath(rawPath.trim(), active.workspacePath)
    if (rawPath.trim() === '') throw new Error('File path cannot be empty')
    const lifetime = new OptionalViewLifetime(this.optionalViewSource())
    return lifetime.run(signal, current => controller.addPath(path, current), true)
  }
  async fileReferences(query: string, signal: AbortSignal): Promise<readonly FileReferenceCandidate[]> {
    const controller = this.fileController(false), lifetime = new OptionalViewLifetime(this.optionalViewSource())
    return lifetime.run(signal, current => controller.references(query, current))
  }
  async openFileReference(path: string, confirm: (path: string, signal: AbortSignal) => Promise<boolean>, signal: AbortSignal): Promise<boolean> {
    const active = this.requireActive(), controller = this.fileController(false)
    const resolved = resolveHarnessUserPath(path, active.workspacePath)
    return new OptionalViewLifetime(this.optionalViewSource()).run(signal,
      current => controller.openPath(resolved, confirm, current), true)
  }

  /** Assemble native text/image parts and exact opaque file receipts for the current ordinary Session. */
  promptContent(text: string): PromptContentPart[] {
    const files = this.draftFiles()
    if (files.length > 0) {
      const reason = this.fileIntakeReason()
      if (reason !== undefined) throw new Error(reason)
    }
    return [
      ...(text === '' ? [] : [{ type: 'text' as const, text }]),
      ...this.attachments.map(item => ({ type: 'image' as const, mediaType: item.mediaType, data: item.data, name: item.name })),
      ...files.map(item => ({ type: 'file' as const, receiptId: item.receiptId })),
    ]
  }
  capturePrompt(text: string): TuiPromptDraft {
    return { sessionId: this.requireActive().sessionId, content: this.promptContent(text), images: this.draftAttachments() }
  }
  /** Clear only drafts captured by a confirmed prompt; later uploads/another Session remain selected. */
  acceptPrompt(draft: TuiPromptDraft): void {
    const controller = this.fileDrafts.get(draft.sessionId)
    for (const part of draft.content) if (part.type === 'file') controller?.remove(part.receiptId)
    if (this.active()?.sessionId === draft.sessionId) {
      const captured = new Set(draft.images)
      this.attachments.splice(0, this.attachments.length, ...this.attachments.filter(image => !captured.has(image)))
    }
  }

  /**
   * Read one Host-computed Session projection by its open extension key.
   * @param key - Session projection key registered by the active Profile.
   * @returns current whole value, or undefined when the capability is absent.
   */
  projection(key: string): unknown {
    return this.requireActive().session.projections.faceOf(key).getSnapshot()
  }

  /**
   * Read every projection value mirrored on the current Session summary.
   * @returns sorted open-key entries; unknown future keys remain visible.
   */
  projectionEntries(): readonly (readonly [string, unknown])[] {
    return Object.entries(this.requireActive().summary.projectionValues ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
  }

  /**
   * Format durable usage, latency, throughput, and context projections without
   * assuming that every Profile mounts every projection unit.
   * @returns available statistics lines and an optional compact context label.
   */
  sessionStatistics(options: { readonly includeTokenUsage?: boolean } = {}): TuiSessionStatistics {
    const usage = projectionRecord(this.projection('tokenUsage'))
    const stats = projectionRecord(this.projection('sessionStats'))
    const pressure = projectionRecord(this.projection('contextPressure'))
    const breakdown = projectionRecord(this.projection('contextBreakdown'))
    const lines: string[] = []

    const turns = nonnegativeNumber(stats, 'turns')
    const steps = nonnegativeNumber(stats, 'steps')
    if (turns !== undefined || steps !== undefined) {
      lines.push(ui(
        `轮次 ${turns === undefined ? '未知' : compactNumber(turns)} · 步骤 ${steps === undefined ? '未知' : compactNumber(steps)}`,
        `Turns ${turns === undefined ? 'unknown' : compactNumber(turns)} · Steps ${steps === undefined ? 'unknown' : compactNumber(steps)}`,
      ))
    }
    const llmMs = nonnegativeNumber(stats, 'llmMs')
    const toolMs = nonnegativeNumber(stats, 'toolMs')
    const durations = [
      ...(llmMs === undefined || llmMs === 0 ? [] : [ui(`模型 ${durationText(llmMs)}`, `Model ${durationText(llmMs)}`)]),
      ...(toolMs === undefined || toolMs === 0 ? [] : [ui(`工具 ${durationText(toolMs)}`, `Tools ${durationText(toolMs)}`)]),
    ]
    if (durations.length > 0) lines.push(durations.join(' · '))
    const ttftMs = nonnegativeNumber(stats, 'ttftMs')
    const ttftSteps = nonnegativeNumber(stats, 'ttftSteps')
    const decodeMs = nonnegativeNumber(stats, 'decodeMs')
    const decodeTokens = nonnegativeNumber(stats, 'decodeTokens')
    const performance = [
      ...(ttftMs === undefined || ttftSteps === undefined || ttftSteps === 0
        ? []
        : [ui(`首 Token 平均 ${durationText(ttftMs / ttftSteps)}`, `Average first token ${durationText(ttftMs / ttftSteps)}`)]),
      ...(decodeMs === undefined || decodeTokens === undefined || decodeMs === 0
        ? []
        : [`${Math.round(decodeTokens / (decodeMs / 1_000) * 10) / 10} tok/s`]),
    ]
    if (performance.length > 0) lines.push(performance.join(' · '))

    const uncached = nonnegativeNumber(usage, 'uncachedInputTokens')
    const cacheRead = nonnegativeNumber(usage, 'cacheReadTokens')
    const cacheWrite = nonnegativeNumber(usage, 'cacheWriteTokens')
    const output = nonnegativeNumber(usage, 'outputTokens')
    if (
      options.includeTokenUsage !== false
      && uncached !== undefined
      && cacheRead !== undefined
      && cacheWrite !== undefined
      && output !== undefined
    ) {
      const input = uncached + cacheRead + cacheWrite
      const cache = input === 0 ? undefined : Math.round(cacheRead / input * 100)
      lines.push(ui(
        `Token 输入 ${compactNumber(input)} · 输出 ${compactNumber(output)}${cache === undefined ? '' : ` · 缓存命中 ${cache}%`}`,
        `Token input ${compactNumber(input)} · output ${compactNumber(output)}${cache === undefined ? '' : ` · cache hit ${cache}%`}`,
      ))
    }

    const used = nonnegativeNumber(pressure, 'projectedTokens')
      ?? nonnegativeNumber(pressure, 'pressureTokens')
    const capacity = nonnegativeNumber(pressure, 'contextWindow')
    const context = used === undefined || capacity === undefined || capacity === 0
      ? undefined
      : `${Math.min(100, Math.round(used / capacity * 100))}% · ~${compactNumber(used)}/${compactNumber(capacity)}`
    if (context !== undefined) lines.push(ui(`上下文 ${context}`, `Context ${context}`))

    const system = nonnegativeNumber(breakdown, 'systemTokens')
    const tools = nonnegativeNumber(breakdown, 'toolsTokens')
    const messages = nonnegativeNumber(breakdown, 'messageTokens')
    if (system !== undefined && tools !== undefined && messages !== undefined) {
      lines.push(ui(
        `上下文估算：系统 ~${compactNumber(system)} · 工具 ~${compactNumber(tools)} · 消息 ~${compactNumber(messages)}`,
        `Estimated context: system ~${compactNumber(system)} · tools ~${compactNumber(tools)} · messages ~${compactNumber(messages)}`,
      ))
    }
    return { lines, ...(context === undefined ? {} : { context }) }
  }

  /**
   * Read optional whole-Session usage without altering official projections.
   * Only a complete, healthy snapshot can produce a combined display.
   */
  async auxiliaryUsageStatistics(options: {
    readonly sessionId?: SessionId
    readonly signal?: AbortSignal
  } = {}): Promise<TuiAuxiliaryUsageStatistics | undefined> {
    const active = this.active()
    const rpc = this.connectionRpc()
    if (
      active === undefined
      || rpc === undefined
      || (options.sessionId !== undefined && active.sessionId !== options.sessionId)
    ) return undefined
    const sessionId = options.sessionId ?? active.sessionId
    const snapshot = await readAuxiliaryUsageSnapshot(
      (channel, endpoint, payload, inner) => rpc.call(channel, endpoint, payload, inner),
      String(sessionId),
      options.signal,
    )
    if (
      snapshot === undefined
      || !snapshot.capability.ok
      || !snapshot.capability.officialProjection
      || !snapshot.capability.domain
    ) return undefined
    return {
      lines: [
        usageSourceLine(ui('官方', 'Official'), snapshot.official),
        usageSourceLine(ui('辅助', 'Auxiliary'), snapshot.auxiliary),
        usageSourceLine(ui('组合（派生）', 'Combined (derived)'), snapshot.combined),
      ],
    }
  }

  /**
   * Read the shared Trajectory target assembled from Harness Session events.
   * @returns current Trajectory snapshot, or undefined before the target is available.
   */
  trajectory(): TrajectorySnapshot | undefined {
    return this.requireActive().session.getSnapshot().views.get('trajectory')
  }

  /**
   * Read the dynamic tool catalog recorded on the newest ordinary request.
   * @returns exact provider-bound tool schemas, or an empty list before the first request.
   */
  toolCatalog(): readonly TuiToolOption[] {
    const request = this.trajectory()?.requests.findLast(candidate => candidate.purpose === 'assistant')
    return request?.purpose === 'assistant'
      ? (request.prompt?.tools ?? []).map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }))
      : []
  }

  /**
   * Read produced paths from every visible turn, grouped oldest-first.
   * @returns first-seen Workspace-relative paths per turn.
   */
  async producedFileGroups(): Promise<readonly ProducedFileGroup[]> {
    const active = this.requireActive()
    return this.managementBridge().sessionFiles.index(active.sessionId)
  }

  /**
   * Read produced paths from every visible turn, de-duplicated oldest-first.
   * @returns first-seen Workspace-relative paths, or an empty list when absent.
   */
  async producedFiles(): Promise<readonly string[]> {
    return flattenProducedFiles(await this.producedFileGroups())
  }

  /** Explicit Host references use the same native file scope as recorded artifacts. */
  async hostFiles(signal: AbortSignal): Promise<HostFileOptions> {
    const bridge = this.managementBridge().artifacts, source = this.optionalViewSource()
    const initial = source.getSnapshot()
    if (!initial.ready || bridge?.prepareRoot === undefined || bridge.workspaceRoot === undefined || bridge.gate === undefined) throw new Error('Authenticated Host workspace file bridge is unavailable')
    await bridge.prepareRoot(initial.sessionId, signal)
    const current = source.getSnapshot()
    if (!current.ready || current.sessionId !== initial.sessionId || current.generation !== initial.generation) throw new Error('Session changed while resolving Host file scope')
    signal.throwIfAborted()
    return { files: bridge, source: {
      getSnapshot: () => { const state = source.getSnapshot(), root = bridge.workspaceRoot!(state.sessionId)
        return { ...state, sessionId: state.sessionId as SessionId, ready: state.ready && root !== undefined, ...(root === undefined ? {} : { hostWorkspacePath: root }) } },
      subscribe: listener => { const stop = source.subscribe(listener), stopFiles = bridge.subscribe?.(listener); return () => { stop(); stopFiles?.() } },
    }, capability: endpoint => bridge.gate!(endpoint.slice('workspaceFiles/'.length) as import('./host-file-controller.ts').HostFileMethod, source.getSnapshot().sessionId) }
  }

  producedFileOpenReason(): string | undefined {
    const active = this.active(), bridge = this.managementBridge().artifacts
    if (active === undefined || bridge?.openReason === undefined) return 'Native Host desktop path mapping is unavailable'
    const reason = bridge.openReason(active.sessionId)
    return reason ?? (this.managementBridge().fileReceipts?.forSession(active.sessionId).remote.session?.openWorkspacePath === undefined ? 'Native Host opener is unavailable' : undefined)
  }

  async openProducedFile(path: string, signal: AbortSignal = AbortSignal.timeout(10_000)): Promise<void> {
    const options = await this.hostFiles(signal), controller = new HostFileController(options)
    try {
      const info = await controller.stat(path, signal), reason = this.producedFileOpenReason()
      if (reason !== undefined) throw new Error(reason)
      const remote = this.managementBridge().fileReceipts?.forSession(options.source.getSnapshot().sessionId).remote.session
      const result = await remote!.openWorkspacePath({ path: info.absolutePath }, signal)
      signal.throwIfAborted()
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    } finally { controller.dispose() }
  }

  producedFilePath(path: string): string {
    const active = this.requireActive()
    return containedHostPath(path, this.managementBridge().artifacts?.workspaceRoot?.(active.sessionId))
  }

  /**
   * Read the current Session's Host-mirrored background Jobs.
   * @returns current immutable Job views.
   */
  jobs(): readonly JobView[] {
    const active = this.requireActive()
    return this.ctx.sessions.list.getSnapshot().jobsBySession[active.sessionId] ?? []
  }

  /**
   * Mark whether the direct-child catalog is visibly open.
   * @param parentSessionId - parent whose direct-child catalog is being shown.
   * @param open - current Surface state.
   */
  setSubagentCatalogOpen(parentSessionId: SessionId, open: boolean): void {
    this.ctx.sessions.setSubagentCatalogOpen(parentSessionId, open)
  }

  /**
   * Refresh and read the active Session's direct-child catalog.
   * @param refresh - whether to force a Host catalog read first.
   * @returns healthy and diagnostic rows with exact continuation addresses.
   */
  async subagents(refresh = false): Promise<readonly TuiSubagentOption[]> {
    const active = this.requireActive()
    const result = await this.subagentPresentationAdapter.listDirectChildren(active.sessionId, { refresh })
    if (result.support === 'unsupported') {
      throw new Error(ui(
        '当前 Host 不提供可靠的子 Agent 目录',
        'The current Host does not provide a reliable subagent catalog',
      ))
    }
    const direct = result.value
    if (direct.state === 'error') {
      throw new Error(ui(
        `读取子 Agent 失败：${direct.errorMessage ?? ui('未知错误', 'unknown error')}`,
        `Failed to load subagents: ${direct.errorMessage ?? ui('未知错误', 'unknown error')}`,
      ))
    }
    const list = this.ctx.sessions.list.getSnapshot()
    const now = Date.now()
    return direct.children.map(({ entry, address }) => {
      const summary = list.byId[entry.id]
      const projectionValues = projectionRecord(summary?.projectionValues)
      const usage = projectionRecord(projectionValues?.tokenUsage)
      const buckets = [
        nonnegativeNumber(usage, 'uncachedInputTokens'),
        nonnegativeNumber(usage, 'outputTokens'),
        nonnegativeNumber(usage, 'cacheReadTokens'),
        nonnegativeNumber(usage, 'cacheWriteTokens'),
      ]
      const completeBuckets = buckets.filter((value): value is number => value !== undefined)
      const totalTokens = completeBuckets.length === buckets.length
        ? completeBuckets.reduce((total, value) => total + value, 0)
        : undefined
      const timing = projectionRecord(projectionValues?.subagentTiming)
      const settled = nonnegativeNumber(timing, 'settledMs')
      const activeTiming = projectionRecord(timing?.active)
      const since = nonnegativeNumber(activeTiming, 'since')
      const through = nonnegativeNumber(activeTiming, 'through')
      const durationMs = settled === undefined
        ? undefined
        : settled + (since === undefined
          ? 0
          : Math.max(0, (entry.kind === 'child' && entry.activity === 'running' ? now : through ?? now) - since))
      return {
        entry,
        ...(address === undefined ? {} : { address }),
        ...(totalTokens === undefined ? {} : { totalTokens }),
        ...(durationMs === undefined ? {} : { durationMs }),
      }
    })
  }

  /**
   * Open one catalog-derived child without activating an unrelated Agent.
   * @param address - exact durable direct-parent address.
   */
  openSubagent(address: SubagentAddress): void {
    const result = this.subagentPresentationAdapter.openChild(address.childSessionId)
    if (result.support === 'unsupported') {
      throw new Error(ui('当前 Host 不支持打开子 Agent', 'The current Host cannot open subagents'))
    }
    if (!result.value.opened) {
      throw new Error(ui('子 Agent 地址已失效，请刷新后重试', 'The subagent address is stale; refresh and try again'))
    }
  }

  /**
   * Read user-invocable Skills for the active Session project.
   * @returns authoritative Skill catalog.
   */
  async skills(): Promise<readonly SkillEntry[]> {
    const response = await this.api.skills.list({ sessionId: this.requireActive().sessionId })
    if (!response.result.ok) {
      throw new Error(ui(`读取 Skill 失败：${response.result.error.message}`, `Failed to load Skills: ${response.result.error.message}`))
    }
    return response.result.value.skills
  }

  /**
   * Read current live Loader entries through the generated pluginInventory Remote.
   * @returns Host-owned inventory rows.
   */
  async pluginInventory(): Promise<readonly {
    readonly entryId: string
    readonly moduleName: string
    readonly enabled: boolean
    readonly fiberPhase: string | null
  }[]> {
    const carried = await this.ctx.remote.pluginInventory.list()
    if (!carried.ok) {
      throw new Error(ui(`读取插件运行状态失败：${carried.error.message}`, `Failed to load plugin runtime state: ${carried.error.message}`))
    }
    return carried.value.entries
  }

  /**
   * Read persisted feedback beside every eligible loaded Assistant message.
   * @returns newest-first targets with their current CAS item when present.
   */
  async feedbackTargets(): Promise<readonly TuiFeedbackTarget[]> {
    const active = this.requireActive()
    const carried = await this.ctx.remote.messageFeedback.list({ sessionId: active.sessionId })
    if (!carried.ok) {
      throw new Error(ui(`读取反馈失败：${carried.error.message}`, `Failed to load feedback: ${carried.error.message}`))
    }
    const items = carried.value.value.items as readonly MessageFeedbackItem[]
    const feedback = new Map(items.map(item => [item.messageId, item]))
    return active.session.getSnapshot().nodes.flatMap<TuiFeedbackTarget>((node) => {
      if (node.kind !== 'assistant' || node.messageId === undefined) return []
      const text = assistantText(node)
      const item = feedback.get(node.messageId)
      const target: TuiFeedbackTarget = {
        message: node,
        preview: text.replace(/\s+/gu, ' ').slice(0, 160) || ui('[无文本回复]', '[no text response]'),
        ...(item === undefined ? {} : { feedback: item }),
      }
      return [target]
    }).reverse()
  }

  /**
   * Create or replace one message-feedback item using its observed CAS version.
   * @param messageId - persisted Assistant message identity.
   * @param rating - desired positive or negative judgment.
   * @param note - optional non-blank human explanation.
   * @param ifVersion - observed feedback revision, or null for first creation.
   * @returns committed authoritative feedback item.
   */
  async putFeedback(
    messageId: NonNullable<AssistantMessageNode['messageId']>,
    rating: MessageFeedbackRating,
    note: string | undefined,
    ifVersion: MessageFeedbackVersion | null,
  ): Promise<MessageFeedbackItem> {
    const carried = await this.ctx.remote.messageFeedback.put({
      sessionId: this.requireActive().sessionId,
      messageId,
      rating,
      ...(note === undefined ? {} : { note }),
      ifVersion,
    })
    if (!carried.ok) {
      throw new Error(ui(`提交反馈失败：${carried.error.message}`, `Failed to submit feedback: ${carried.error.message}`))
    }
    if (!carried.value.ok) {
      throw new Error(ui(`提交反馈失败：${carried.value.error.code}`, `Failed to submit feedback: ${carried.value.error.code}`))
    }
    return carried.value.value
  }

  /**
   * Remove one observed message-feedback item.
   * @param messageId - persisted Assistant message identity.
   * @param ifVersion - observed feedback revision.
   */
  async clearFeedback(
    messageId: NonNullable<AssistantMessageNode['messageId']>,
    ifVersion: MessageFeedbackVersion,
  ): Promise<void> {
    const carried = await this.ctx.remote.messageFeedback.delete({
      sessionId: this.requireActive().sessionId,
      messageId,
      ifVersion,
    })
    if (!carried.ok) {
      throw new Error(ui(`删除反馈失败：${carried.error.message}`, `Failed to delete feedback: ${carried.error.message}`))
    }
    if (!carried.value.ok) {
      throw new Error(ui(`删除反馈失败：${carried.value.error.code}`, `Failed to delete feedback: ${carried.value.error.code}`))
    }
  }

  /**
   * Read the newest durable Assistant response as plain visible text.
   * @returns response text, or undefined when no eligible response is loaded.
   */
  lastAssistantText(): string | undefined {
    const node = this.requireActive().session.getSnapshot().nodes.findLast(
      candidate => candidate.kind === 'assistant',
    )
    if (node?.kind !== 'assistant') return undefined
    const text = assistantText(node)
    return text === '' ? undefined : text
  }

  /**
   * Read every loaded Assistant reply as copy-picker rows, newest first.
   * @returns visible assistant texts with stable ids.
   */
  assistantCopyTargets(): readonly { readonly id: string; readonly preview: string; readonly text: string }[] {
    const entries = this.requireActive().session.getSnapshot().nodes.flatMap((node) => {
      if (node.kind !== 'assistant') return []
      const text = assistantText(node)
      return text === '' ? [] : [{ id: String(node.seq), text }]
    })
    return copyTargets(entries)
  }

  /**
   * Stream the Host's native Session-log ZIP into one exclusive destination.
   * @param requestedPath - absolute or Workspace-relative destination.
   * @param includeDescendants - whether the Host includes subagent Session artifacts.
   * @returns saved path, byte count, media type, and scope.
   */
  async exportSession(
    targetSessionId: SessionId,
    requestedPath?: string,
    includeDescendants = false,
    signal?: AbortSignal,
  ): Promise<TuiExportResult> {
    const active = this.requireSessionTarget(targetSessionId)
    const payload = await this.managementBridge().sessionExport.download(
      active.sessionId,
      includeDescendants,
      signal,
    )
    const path = resolve(active.workspacePath, requestedPath ?? payload.suggestedFilename)
    const bytes = await saveExport(path, payload.stream)
    return { path, bytes, mediaType: payload.mediaType, includeDescendants }
  }

  /**
   * Write Host Session-log Markdown beside the workspace.
   * @param requestedPath - absolute or Workspace-relative destination.
   * @returns saved path, byte count, and Markdown media type.
   */
  async exportMarkdown(targetSessionId: SessionId, requestedPath?: string, signal?: AbortSignal): Promise<TuiExportResult> {
    const active = this.requireSessionTarget(targetSessionId)
    const payload = await this.managementBridge().sessionExport.markdown(active.sessionId, signal)
    const path = resolve(
      active.workspacePath,
      requestedPath ?? payload.suggestedFilename ?? markdownExportName(active.summary.displayTitle),
    )
    const bytes = await saveExport(path, payload.stream)
    return { path, bytes, mediaType: payload.mediaType, includeDescendants: false }
  }

  /**
   * Apply one queue action through the current Session face.
   * @param itemId - authoritative queue item identifier.
   * @param action - official Session queue mutation.
   * @param expectedSessionId - Session owning the selected queue occurrence.
   */
  async updateQueue(
    itemId: ConversationSnapshot['queue'][number]['id'],
    action: Parameters<SessionFace['updateQueue']>[1],
    expectedSessionId: SessionId,
  ): Promise<void> {
    const active = this.requireActive()
    if (active.sessionId !== expectedSessionId) throw new Error(ui('会话已切换，请重新打开队列', 'The Session changed. Reopen the queue.'))
    const result = await active.session.updateQueue(itemId, action)
    if (!result.ok) {
      throw new Error(ui(`队列操作失败：${result.error.message}`, `Queue operation failed: ${result.error.message}`))
    }
  }

  /**
   * Answer a Runtime-owned approval wait with the Host protocol's correlated value.
   * @param wait - correlated Runtime approval interaction.
   * @param outcome - Host-supported one-shot allow or rejection.
   */
  async answerApproval(wait: PendingWait<'approval'>, outcome: 'allowed-once' | 'rejected'): Promise<void> {
    const receipt = await wait.respond({
      ok: true,
      value: { sessionId: wait.sessionId, approvalId: wait.payload.approvalId, outcome },
    })
    if (!receipt.accepted) {
      throw new Error(ui(`审批响应被拒绝：${receipt.reason}`, `Approval response was rejected: ${receipt.reason}`))
    }
  }

  /**
   * Answer a Runtime-owned question wait with a complete structured batch.
   * @param wait - correlated Runtime question interaction.
   * @param answer - complete structured answer batch.
   */
  async answerQuestion(wait: PendingWait<'question'>, answer: QuestionResponsePayload['answer']): Promise<void> {
    const receipt = await wait.respond({ ok: true, value: { sessionId: wait.sessionId, answer } })
    if (!receipt.accepted) {
      throw new Error(ui(`问题响应被拒绝：${receipt.reason}`, `Question response was rejected: ${receipt.reason}`))
    }
  }

  /**
   * Cancel a Runtime-owned question wait through its official error envelope.
   * @param wait - correlated Runtime question interaction.
   */
  async cancelQuestion(wait: PendingWait<'question'>): Promise<void> {
    const receipt = await wait.respond({
      ok: false,
      error: { code: 'cancelled', message: 'the user cancelled this question request', details: {} },
    })
    if (!receipt.accepted) {
      throw new Error(ui(`取消问题被拒绝：${receipt.reason}`, `Question cancellation was rejected: ${receipt.reason}`))
    }
  }

  /** Hold only the visible foreground wait; reconnect/owner changes release its native claim. */
  async *attachQuestionWait(wait: PendingWait<'question'>, signal: AbortSignal): AsyncIterable<{ readonly remainingMs: number }> {
    const timed = wait.payload.wait
    const attach = this.management?.continuedQuestions?.attachWait
    if (timed?.timed !== true || attach === undefined) throw new Error('Native timed question wait is unavailable')
    const source = this.optionalViewSource()
    const before = source.getSnapshot()
    if (!before.ready || before.sessionId !== wait.sessionId) return
    const scope = new AbortController()
    const stop = source.subscribe(() => {
      const now = source.getSnapshot()
      if (!now.ready || now.sessionId !== before.sessionId || now.generation !== before.generation
        || !this.active()?.session.getSnapshot().pending.some(candidate => candidate.key === wait.key)) scope.abort()
    })
    const abort = () => scope.abort()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) scope.abort()
    try { yield* attach(wait.sessionId, timed.callId, scope.signal) }
    finally { scope.abort(); stop(); signal.removeEventListener('abort', abort) }
  }

  async timeoutQuestion(wait: PendingWait<'question'>): Promise<void> {
    const receipt = await wait.respond({ ok: false, error: {
      code: 'ASK_TIMED_OUT', message: 'Foreground countdown expired; continue from /questions', details: {},
    } })
    if (!receipt.accepted) throw new Error(`Timed question response was rejected: ${receipt.reason}`)
  }

  /**
   * Narrow a generic pending interaction after a discriminant check.
   * @param wait - generic Runtime pending interaction.
   * @returns the approval wait when the discriminant matches.
   */
  static approval(wait: PendingInteraction): PendingWait<'approval'> | undefined {
    return wait.kind === 'approval' ? wait : undefined
  }

  /**
   * Narrow a generic pending interaction after a discriminant check.
   * @param wait - generic Runtime pending interaction.
   * @returns the question wait when the discriminant matches.
   */
  static question(wait: PendingInteraction): PendingWait<'question'> | undefined {
    return wait.kind === 'question' ? wait : undefined
  }

  private requireActive(): TuiActiveSession {
    const active = this.active()
    if (active === undefined) throw new Error(ui('当前没有打开的会话', 'No session is open'))
    return active
  }

  private permissionValue(session: SessionFace): PermissionSelectValue | undefined {
    const value = session.projections.faceOf('permissions').getSnapshot()
    if (typeof value !== 'object' || value === null || !('currentValue' in value) || typeof value.currentValue !== 'string') return undefined
    const options = this.permissionOptions ?? (isPermissionSelect(value) ? value.options : [])
    return { currentValue: value.currentValue, options }
  }

  private async refreshPermissions(): Promise<void> {
    const generation = ++this.permissionGeneration
    // Retained test/optional clients may not compose the permission service.
    const service = this.ctx.remote.permissionPresets
    if (service === undefined) return
    this.permissionOptions = undefined
    this.permissionDefaultOptions = undefined
    try {
      const result = await service.catalog()
      if (generation !== this.permissionGeneration || !result.ok) return
      this.permissionOptions = result.value.options
      this.permissionDefaultOptions = result.value.defaultOptions
    } catch {
      // Preserve the native current selection; an unavailable catalog offers no switch targets.
    }
    if (generation === this.permissionGeneration) for (const listener of this.permissionListeners) listener()
  }

  private invalidateModels(): void {
    this.modelGeneration += 1
    this.modelCatalogs.clear()
    this.modelLoads.clear()
  }

  private invalidateProviders(): void {
    this.providerGeneration += 1
  }

  private async readCommandCatalog(
    sessionId: SessionId,
  ): Promise<{ readonly commands: readonly TuiCommandCandidate[]; readonly warnings: readonly string[] }> {
    const isSubagent = this.ctx.sessions.subagentAddress(sessionId) !== undefined
    const [hostRead, skillRead] = await Promise.allSettled([
      isSubagent
        ? Promise.resolve({ ok: true as const, value: [] as readonly HostCommandDescriptor[] })
        : Promise.resolve().then(() => this.ctx.remote.commands.list(sessionId)),
      isSubagent
        ? Promise.resolve(undefined)
        : Promise.resolve().then(() => this.api.skills.list({ sessionId })),
    ])
    const warnings: string[] = []
    const hostResult = hostRead.status === 'fulfilled' ? hostRead.value : undefined
    const skillResponse = skillRead.status === 'fulfilled' ? skillRead.value : undefined
    if (hostRead.status === 'rejected' || hostResult?.ok === false) {
      const message = hostRead.status === 'rejected' ? capabilityError(hostRead.reason) : hostResult?.ok === false ? hostResult.error.message : ''
      warnings.push(ui(`Host 命令暂不可用：${message}`, `Host commands unavailable: ${message}`))
    }
    if (skillRead.status === 'rejected' || skillResponse?.result.ok === false) {
      const message = skillRead.status === 'rejected' ? capabilityError(skillRead.reason) : skillResponse?.result.ok === false ? skillResponse.result.error.message : ''
      warnings.push(ui(`Skill 暂不可用：${message}`, `Skills unavailable: ${message}`))
    }
    const present = await this.clarifyRemotePresent().catch(() => false)
    const commands = mergeClarifyCatalog(this.localCommands(), present)
    const reserved = present
      ? new Set<string>([...reservedTuiCatalogNames(), 'clarify'])
      : reservedTuiCatalogNames()
    const merged = [...commands]
    const names = new Set(reserved)
    for (const command of (hostResult?.ok === true ? hostResult.value : []) as readonly HostCommandDescriptor[]) {
      if (reserved.has(command.name)) continue
      names.add(command.name)
      merged.push({
        name: command.name,
        description: (() => {
          const named = HOST_COMMAND_FUNCTIONS.get(command.name)
          return named === undefined
            ? shortFunctionDescription(command.description, ui('执行命令', 'Run command'))
            : ui(named.zh, named.en)
        })(),
        ...(command.input === undefined
          ? {}
          : {
            argumentHint: (() => {
              const named = HOST_COMMAND_ARGUMENT_HINTS.get(command.name)
              return named === undefined ? command.input.hint : ui(named.zh, named.en)
            })(),
          }),
        source: HOST_COMMAND_DECORATORS.has(command.name) ? 'Host + TUI' : 'Host',
        behavior: HOST_COMMAND_DECORATORS.has(command.name) ? 'local' : 'host',
      })
    }
    const skills: readonly SkillEntry[] = skillResponse?.result.ok === true
      ? skillResponse.result.value.skills
      : []
    for (const skill of skills) {
      if (names.has(skill.name)) continue
      names.add(skill.name)
      merged.push({
        name: skill.name,
        description: shortFunctionDescription(skill.description, ui('按名称执行对应能力', 'Invoke the named capability')),
        source: 'Skill',
        behavior: 'skill',
      })
    }
    return { commands: merged, warnings }
  }
}

/**
 * Convert unknown failures at Surface boundaries without losing Host text.
 * @param error - unknown failure crossing into terminal presentation.
 * @returns a safe user-facing failure message.
 */
export function capabilityError(error: unknown): string {
  if (error instanceof TuiSettingsConflictError) {
    return ui(
      `设置 ${JSON.stringify(error.namespace)} 已在其他界面更新（期望 revision ${String(error.expected)}，当前 ${String(error.actual)}）`,
      `Settings ${JSON.stringify(error.namespace)} was updated in another surface (expected revision ${String(error.expected)}, actual ${String(error.actual)})`,
    )
  }
  return explainFailure(messageOf(error))
}

/**
 * Convert a send, steer, Host command, or catch failure using the live snapshot.
 * @param error - unknown failure crossing into terminal presentation.
 * @param running - current `snapshot.running` flag.
 */
export function failedActionNotice(error: unknown, running: boolean): string {
  return withRunningRetry(capabilityError(error), running)
}

/** Session slice used after send, steer, Host command, or dispatch catch failures. */
export interface ActionFailureSession {
  prompt(
    content: unknown,
    mode: 'queue' | 'steer',
  ): Promise<{ ok: true } | { ok: false; error: unknown }>
  command(
    line: string,
  ): Promise<{ ok: true; value: { matched: boolean } } | { ok: false; error: unknown }>
  getSnapshot(): { running: boolean }
}

/**
 * Run a send or steer prompt and convert a failure using the snapshot after it returns.
 */
export async function noticeAfterFailedPrompt<TContent>(
  session: {
    prompt(
      content: TContent,
      mode: 'queue' | 'steer',
    ): Promise<{ ok: true } | { ok: false; error: unknown }>
    getSnapshot(): { running: boolean }
  },
  content: TContent,
  mode: 'queue' | 'steer',
): Promise<string | undefined> {
  const result = await session.prompt(content, mode)
  if (result.ok) return undefined
  return failedActionNotice(result.error, session.getSnapshot().running)
}

/**
 * Run a Host command once and convert a failure using the snapshot after it returns.
 */
export async function noticeAfterFailedHostCommand(
  session: {
    command(
      line: string,
    ): Promise<{ ok: true; value: { matched: boolean } } | { ok: false; error: unknown }>
    getSnapshot(): { running: boolean }
  },
  line: string,
): Promise<{ ok: true; matched: boolean } | { ok: false; message: string }> {
  const result = await session.command(line)
  if (!result.ok) {
    return { ok: false, message: failedActionNotice(result.error, session.getSnapshot().running) }
  }
  return { ok: true, matched: result.value.matched }
}

/**
 * Convert a dispatch catch using the still-active session snapshot.
 */
export function noticeAfterDispatchCatch(
  error: unknown,
  session: Pick<ActionFailureSession, 'getSnapshot'> | undefined,
): string {
  return failedActionNotice(error, session?.getSnapshot().running === true)
}

/**
 * Convert a persisted promptError using the live snapshot.running flag.
 */
export function noticeAfterPromptError(snapshot: {
  promptError: { error: unknown }
  running: boolean
}): string {
  return failedActionNotice(snapshot.promptError.error, snapshot.running)
}
