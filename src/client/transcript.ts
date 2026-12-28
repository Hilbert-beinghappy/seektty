/** Harness ConversationSnapshot presentation for the terminal Surface. */

import {
  decodeKittyPrintable,
  getKeybindings,
  Image,
  Input,
  Key,
  Markdown,
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
} from '@mariozechner/pi-tui'
import type {
  AssistantBlock,
  ChatConversationViewNode,
  ConversationNode,
  ConversationSnapshot,
  RunningToolCall,
  ToolCallBlock,
  ToolResultNode,
} from '@deepseek-ai/dsh-client-runtime/node-client'
import type {
  AssistantChatData,
  ManualCompactionChatData,
  RetryChatData,
  ToolChatData,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  WorkflowRunChatData,
  WorkflowRunMemberData,
  WorkflowRunPhaseData,
} from '@deepseek-ai/dsh-client-ui-workflow-run/projection'
import { producedForClosing } from './compat/deliverables-rc6.ts'
import { translateUiText, ui } from './locale.ts'
import {
  findLineMatches,
  highlightQuery,
  nextMatchIndex,
  planLineSearch,
  scrollOffsetToContain,
} from './transcript-search.ts'
import {
  background,
  color,
  escapeTerminalText,
  highlightCodeLines,
  createCodeStream,
  canvasStyleRevision,
  interaction,
  markdownTheme,
  terminalColorLevel,
} from './theme.ts'
import { syntaxLanguageForPath } from './syntax-highlighter.ts'
import { foldLineBlock } from './tool-output-limit.ts'
import { autoReviewDenial } from './auto-review-presentation.ts'
import { unifiedHunks } from './line-diff.ts'
import { DEFAULT_TUI_BEHAVIOR } from '@deepseek-ai/dsh-tui-protocol'
import { HeightIndex } from './height-index.ts'
import { sameStructuralToken, structuralToken, type StructuralToken } from './structural-token.ts'
import { StringTransformCache } from './string-transform-cache.ts'
import { horizontalRule } from './horizontal-rule.ts'
import {
  appendScrollbarColumn,
  paintScrollbar,
  scrollbarHitRegions,
  scrollbarModel,
  SCROLLBAR_MIN_WIDTH,
  offsetForTrackRow,
  type ScrollbarModel,
} from './scrollbar.ts'
import type { CellRect, HitRegion } from './mouse-hit-map.ts'
import { fetchTitleUrl, fetchTitleLayout, fetchTitleActionReason, type FetchTitlePresentation, type FetchTitlePorts, type FetchTitleTarget } from './fetch-title-target.ts'
import { safeArtifactUrl } from './artifact-view.ts'
import {
  anchorAtCell,
  compareAnchors,
  expandSelection,
  extractSelectedText,
  mapCopyableLine,
  mapSelectionProjectionLine,
  ownerTextFromProjections,
  paintSelection,
  selectionClearedForOwner,
  stripCopyDecorations,
  type SelectionAnchor,
  type SelectionLineProjection,
  type TextSelection,
  type ViewportCellMap,
} from './text-selection.ts'
import { componentSelectionLines } from './pi-tui-adapters.ts'
import { NativeHistory, stableParagraphEnd, fencedCodeRange, type NativeReceipt, type NativeSourceToken } from './native-history.ts'
import { NativeMarkdownPreparation, NATIVE_MARKDOWN_THRESHOLD, type NativeMarkdownWorkerFactory } from './native-markdown.ts'
import { nativeProcessSnapshot } from '../../vendor/ui-chat-process/snapshot-adapter.js'
import { normalizeWorkProcessMode, workProcessPolicy, type WorkProcessMode, type WorkProcessTurnDisclosure } from './work-process-display.ts'
import { workProcessLayout, type WorkProcessControl } from './work-process-layout.ts'

const PULSE_FRAME_MS = 160

/** Replaceable counters used by incremental-render tests. */
export const internals = {
  markdownCreated: 0,
  markdownUpdated: 0,
  componentRenders: 0,
  blocksVisited: 0,
  linesEscaped: 0,
  lastFullLinesCopied: 0,
  fingerprintsComputed: 0,
  nativeSnapshotBlocksChecked: 0,
  nativeTailBlocksVisited: 0,
  nativeHistoryLinesPrepared: 0,
  imageBlocksUpdated: 0,
  activePulseTimers: 0,
  heightIndexExact: 0,
  heightIndexEstimated: 0,
  selectionCellsProjected: 0,
}

/** User-visible tool-card posture; display only, never a model/runtime mutation. */
export type ToolVisibility = 'collapsed' | 'expanded' | 'hidden'

interface TranscriptPreferences {
  readonly tools: ToolVisibility
  readonly programCallsOpen?: boolean
  readonly reasoning: boolean
  readonly toolOutputLineLimit: number
  readonly diffContextLines: number
  readonly expandedTools: ReadonlySet<string>
  readonly collapsedTools: ReadonlySet<string>
  readonly expandedReasoning: ReadonlySet<string>
  readonly collapsedReasoning: ReadonlySet<string>
  readonly focusedTool?: string
}

type TranscriptImageAttachment = Extract<AssistantBlock, { kind: 'image' }>['attachment']

/** Bytes resolved through the active Harness Session attachment face. */
export interface TranscriptImagePayload {
  readonly attachment: TranscriptImageAttachment
  readonly data: string
}

/** Read one durable attachment without exposing the Store or transport to the renderer. */
export type TranscriptImageLoader = (
  attachment: TranscriptImageAttachment,
) => Promise<TranscriptImagePayload>

type TranscriptRow = ({
  readonly format: 'markdown'
  readonly text: string
} | {
  readonly format: 'plain'
  readonly text: string
} | {
  readonly format: 'rule'
  readonly text: string
} | {
  readonly format: 'code'
  readonly text: string
  readonly language?: string
  readonly caption?: string
  readonly lineNumbers?: readonly number[]
  readonly prefix?: string
} | {
  readonly format: 'image'
  readonly key: string
  readonly attachment: TranscriptImageAttachment
}) & {
  /** Separate durable conversation nodes without spacing every content block. */
  readonly gapBefore?: boolean
  /** Mark the first rendered row of one durable user turn. */
  readonly userTurn?: boolean
  /** Animate one active marker without changing row geometry or surrounding text. */
  readonly pulse?: 'thinking' | 'marker'
  /** Unix epoch ms used to render an in-flight duration beside this row. */
  readonly liveDurationSince?: number
  /** Empty-session starter prompt that Enter can submit while browsing. */
  readonly exampleId?: string
  /** Width-aware replacement for the ordinary plain-text component. */
  readonly welcome?: boolean
  /** Tool-card identity for per-card expand in focus mode. */
  readonly toolKey?: string
  readonly fetchTitle?: { readonly title: string; readonly start: number; readonly presentations: readonly FetchTitlePresentation[]; readonly expanded: boolean }
  /** Reasoning-region identity for pointer-only presentation toggles. */
  readonly reasoningKey?: string
  readonly processKey?: string
}

export type NativePreparedRow = Extract<TranscriptRow, { format: 'plain' | 'code' | 'markdown' }>
export type NativePreparedRows = readonly TranscriptRow[]

/** Preserve source newlines that would otherwise be indistinguishable from exact-width wraps. */
function explicitHardBreakIndexes(row: TranscriptRow | undefined, width: number): readonly number[] {
  if (row === undefined) return []
  const safeWidth = Math.max(1, width)
  if (row.format === 'plain' && row.pulse === undefined) {
    const logicalLines = escapeTerminalText(row.text).replace(/\t/gu, '   ').split('\n')
    const breaks: number[] = []
    let renderedIndex = 0
    for (const [index, logicalLine] of logicalLines.entries()) {
      renderedIndex += Math.max(1, wrapTextWithAnsi(logicalLine, safeWidth).length)
      if (index < logicalLines.length - 1) breaks.push(renderedIndex - 1)
    }
    return breaks
  }
  if (row.format !== 'code') return []
  const requestedPrefix = escapeTerminalText(row.prefix ?? '')
  const prefix = visibleWidth(requestedPrefix) < safeWidth ? requestedPrefix : ''
  const prefixWidth = visibleWidth(prefix)
  const highest = row.lineNumbers?.reduce((value, number) => Math.max(value, number), 0) ?? 0
  const numberWidth = row.lineNumbers !== undefined && safeWidth - prefixWidth >= 8
    ? String(highest).length + 2
    : 0
  const codeWidth = Math.max(1, safeWidth - prefixWidth - numberWidth)
  const highlighted = highlightCodeLines(row.text, row.language)
  const breaks: number[] = []
  let renderedIndex = 0
  if (row.caption !== undefined) {
    renderedIndex += new Text(
      `${color.muted(prefix)}${color.muted(escapeTerminalText(row.caption))}`,
      0,
      0,
    ).render(safeWidth).length
    if (highlighted.length > 0) breaks.push(renderedIndex - 1)
  }
  for (const [index, sourceLine] of highlighted.entries()) {
    renderedIndex += Math.max(1, wrapTextWithAnsi(sourceLine, codeWidth).length)
    if (index < highlighted.length - 1) breaks.push(renderedIndex - 1)
  }
  return breaks
}

/** Result of Enter on the focused transcript row. */
export type TranscriptFocusAction = {
  readonly kind: 'example'
  readonly text: string
} | {
  readonly kind: 'tool'
  readonly key: string
}

/** Width-aware, non-durable empty-state renderer supplied by the Surface. */
export interface TranscriptWelcomeRenderer {
  render(width: number, hasSession: boolean): readonly string[]
  fingerprint(): number
}

function thinkingRow(key: string, expanded: boolean): TranscriptRow {
  return {
    format: 'plain',
    text: expanded
      ? ui('正在思考… ▾', 'Thinking… ▾')
      : ui('正在思考…（已折叠） ▸', 'Thinking… (collapsed) ▸'),
    pulse: 'thinking',
    reasoningKey: key,
  }
}

function reasoningHeaderRow(key: string, expanded: boolean): TranscriptRow {
  return {
    format: 'plain',
    text: color.muted(expanded
      ? ui('▾ 思考', '▾ Reasoning')
      : ui('▸ 思考（已折叠）', '▸ Reasoning (collapsed)')),
    reasoningKey: key,
  }
}

/** Highlight only the reasoning disclosure glyph while retaining the row's muted foreground and selection background. */
function hoverReasoningChevron(content: string): string {
  const collapsed = content.indexOf('▸')
  const expanded = content.indexOf('▾')
  const index = collapsed < 0 ? expanded : expanded < 0 ? collapsed : Math.min(collapsed, expanded)
  if (index < 0) return interaction.hover(content)
  return `${content.slice(0, index)}${interaction.hoverThenMuted(content[index] ?? '', content.slice(index + 1))}`
}

class PulsingRow implements Component {
  constructor(
    private readonly text: string,
    private readonly mode: 'thinking' | 'marker',
    private readonly frame: () => number,
    private readonly liveDurationSince?: number,
  ) {}

  render(width: number): string[] {
    const marker = color.pulse('◆', this.frame())
    const liveDuration = this.liveDurationSince === undefined
      ? ''
      : ` · ${durationText(Math.max(0, Date.now() - this.liveDurationSince))}`
    const safeText = escapeTerminalText(`${this.text}${liveDuration}`)
    const text = this.mode === 'thinking'
      ? `${marker} ${color.muted(safeText)}`
      : safeText.replace('◆', marker)
    return new Text(text, 0, 0).render(width)
  }

  invalidate(): void {}
}

function wrappedSourceProjections(
  source: string,
  visualLines: readonly string[],
  displayStartCell: number,
  finalJoiner: string,
  sourceRange?: (start: number, end: number, line: number) => void,
): SelectionLineProjection[] {
  const semanticSource = stripCopyDecorations(source)
  const projections: SelectionLineProjection[] = []
  let cursor = 0
  for (const visualLine of visualLines) {
    const visibleText = stripCopyDecorations(visualLine).trimEnd()
    const found = visibleText === '' ? cursor : semanticSource.indexOf(visibleText, cursor)
    const start = found >= cursor ? found : cursor
    sourceRange?.(start, start + visibleText.length, projections.length)
    if (projections.length > 0) {
      const previous = projections[projections.length - 1]
      if (previous !== undefined) {
        projections[projections.length - 1] = {
          ...previous,
          joinerAfter: semanticSource.slice(cursor, start),
        }
      }
    }
    projections.push({ text: visibleText, displayStartCell, joinerAfter: '' })
    cursor = start + visibleText.length
  }
  const last = projections[projections.length - 1]
  if (last !== undefined) {
    const trailing = semanticSource.slice(cursor)
    projections[projections.length - 1] = {
      ...last,
      text: last.text + trailing,
      joinerAfter: finalJoiner,
    }
  }
  return projections
}

function plainSelectionLines(text: string, width: number): SelectionLineProjection[] {
  const normalized = escapeTerminalText(text).replace(/\t/gu, '   ')
  const logicalLines = normalized.split('\n')
  return logicalLines.flatMap((logicalLine, index) => {
    const visualLines = wrapTextWithAnsi(logicalLine, Math.max(1, width))
    return wrappedSourceProjections(
      logicalLine,
      visualLines.length === 0 ? [''] : visualLines,
      0,
      index < logicalLines.length - 1 ? '\n' : '',
    )
  })
}

function fallbackSelectionLines(
  lines: readonly string[],
  width: number,
): SelectionLineProjection[] {
  return lines.map((line, index) => {
    const text = stripCopyDecorations(line).trimEnd()
    return {
      text,
      displayStartCell: 0,
      joinerAfter: index < lines.length - 1 && visibleWidth(text) < Math.max(1, width) ? '\n' : '',
    }
  })
}

class CodeRow implements Component {
  private selectionLines: readonly SelectionLineProjection[] = []

  constructor(private readonly row: Extract<TranscriptRow, { readonly format: 'code' }>) {}

  getSelectionLines(): readonly SelectionLineProjection[] {
    return this.selectionLines
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width)
    const requestedPrefix = escapeTerminalText(this.row.prefix ?? '')
    const prefix = visibleWidth(requestedPrefix) < safeWidth ? requestedPrefix : ''
    const prefixWidth = visibleWidth(prefix)
    const numbers = this.row.lineNumbers
    const highest = numbers?.reduce((value, number) => Math.max(value, number), 0) ?? 0
    const numberWidth = numbers !== undefined && safeWidth - prefixWidth >= 8
      ? String(highest).length + 2
      : 0
    const codeWidth = Math.max(1, safeWidth - prefixWidth - numberWidth)
    const highlighted = highlightCodeLines(this.row.text, this.row.language)
    const rows: string[] = []
    const projections: SelectionLineProjection[] = []
    if (this.row.caption !== undefined) {
      const safeCaption = escapeTerminalText(this.row.caption)
      const captionRows = new Text(`${color.muted(prefix)}${color.muted(safeCaption)}`, 0, 0).render(safeWidth)
      rows.push(...captionRows)
      const captionProjections = wrappedSourceProjections(
        `${requestedPrefix}${safeCaption}`,
        captionRows,
        0,
        highlighted.length > 0 ? '\n' : '',
      )
      const firstCaption = captionProjections[0]
      if (firstCaption !== undefined && firstCaption.text.startsWith(requestedPrefix)) {
        captionProjections[0] = {
          ...firstCaption,
          text: firstCaption.text.slice(requestedPrefix.length),
          displayStartCell: prefixWidth,
        }
      }
      projections.push(...captionProjections)
    }
    for (const [index, sourceLine] of highlighted.entries()) {
      const wrapped = wrapTextWithAnsi(sourceLine, codeWidth)
      const parts = wrapped.length === 0 ? [''] : wrapped
      projections.push(...wrappedSourceProjections(
        sourceLine,
        parts,
        prefixWidth + numberWidth,
        index < highlighted.length - 1 ? '\n' : '',
      ))
      for (const [partIndex, part] of parts.entries()) {
        const number = numbers?.[index]
        const gutter = numberWidth === 0
          ? ''
          : color.muted(partIndex === 0 && number !== undefined
            ? `${String(number).padStart(numberWidth - 1)} `
            : ' '.repeat(numberWidth))
        const padded = `${part}${' '.repeat(Math.max(0, codeWidth - visibleWidth(part)))}`
        const connector = prefix === ''
          ? ''
          : this.row.caption === undefined && index === 0 && partIndex === 0
            ? color.muted(prefix)
            : ' '.repeat(prefixWidth)
        rows.push(`${connector}${gutter}${background.code(padded)}`)
      }
    }
    this.selectionLines = projections
    return rows
  }

  invalidate(): void {}
}

/** Shared code layout used by the native worker, including source-only padding removal. */
export function renderNativeCode(row: Extract<TranscriptRow, { format: 'code' }>, width: number): string[] {
  const component = new CodeRow(row)
  const lines = component.render(width)
  const projections = component.getSelectionLines()
  return lines.map((line, index) => {
    const projection = projections[index]
    return projection?.text ? truncateToWidth(line, projection.displayStartCell + visibleWidth(projection.text), '', false) : line
  })
}

function imageAttachment(value: unknown): TranscriptImageAttachment | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  return typeof row.attachmentId === 'string'
    && typeof row.mediaType === 'string'
    && typeof row.bytes === 'number'
    && typeof row.width === 'number'
    && typeof row.height === 'number'
    ? value as TranscriptImageAttachment
    : undefined
}

function imageRow(attachment: TranscriptImageAttachment): TranscriptRow {
  return {
    format: 'image',
    key: String(attachment.attachmentId),
    attachment,
  }
}

function imageLabel(attachment: TranscriptImageAttachment): string {
  const name = attachment.name ?? String(attachment.attachmentId)
  return ui(
    `[图片 · ${name} · ${attachment.width}×${attachment.height} · ${attachment.mediaType} · ${attachment.bytes} 字节]`,
    `[Image · ${name} · ${attachment.width}×${attachment.height} · ${attachment.mediaType} · ${attachment.bytes} bytes]`,
  )
}

function jsonText(value: unknown): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return String(value)
  try {
    const rendered = JSON.stringify(value, null, 2)
    return rendered.length > 8_000
      ? `${rendered.slice(0, 8_000)}\n${ui('…（终端显示已截断）', '… (terminal display truncated)')}`
      : rendered
  } catch {
    return typeof value === 'bigint' ? value.toString() : ui('[内容无法序列化]', '[content cannot be serialized]')
  }
}

function contentBlockText(block: unknown): string {
  if (typeof block !== 'object' || block === null) return String(block)
  const value = block as Record<string, unknown>
  if (value.type === 'text' || value.type === 'reasoning') {
    return typeof value.text === 'string' ? value.text : `[${value.type}]`
  }
  if (value.type === 'image') return ui('[图片附件]', '[image attachment]')
  if (value.type === 'tool-result') return ui('[工具结果]', '[tool result]')
  return `[${typeof value.type === 'string' ? value.type : ui('内容', 'content')}]`
}

function permissionCommandText(node: Extract<ConversationNode, { kind: 'command' }>): string | undefined {
  if (node.name !== 'permission' || node.outcome?.kind !== 'success') return undefined
  const preset = /^preset\s+(\S+)/u.exec(node.outcome.text ?? '')?.[1] ?? node.args?.trim()
  if (preset === undefined || preset === '') return color.success(ui('权限已切换', 'Permission changed'))
  const label = preset === 'read-only'
    ? ui('只读', 'Read only')
    : preset === 'workspace-write'
      ? ui('工作区', 'Workspace')
      : preset === 'danger-full-access' ? ui('完全访问', 'Full access') : preset
  return color.success(ui(`权限已切换为${label}`, `Permission changed to ${label}`))
}

function planCommandText(node: Extract<ConversationNode, { kind: 'command' }>): string | undefined {
  if (node.name !== 'plan') return undefined
  if (node.outcome === null) return color.warning(ui('正在切换计划模式', 'Switching plan mode'))
  if (node.outcome.kind !== 'success') {
    return color.danger(ui(
      `计划模式切换失败${node.outcome.text === undefined ? '' : `\n${node.outcome.text}`}`,
      `Failed to switch plan mode${node.outcome.text === undefined ? '' : `\n${node.outcome.text}`}`,
    ))
  }
  const text = node.outcome.text ?? ''
  if (node.args?.trim() === 'off') {
    if (text.includes('entry cancelled')) return color.success(ui('已取消进入计划模式', 'Plan-mode entry cancelled'))
    if (text.includes('already inactive')) return color.muted(ui('计划模式未开启', 'Plan mode is not active'))
    if (text.startsWith('Leaving ')) return color.success(ui('计划模式将在下一步关闭', 'Plan mode will stop on the next step'))
    return color.success(ui('计划模式已关闭', 'Plan mode disabled'))
  }
  return color.success(text.startsWith('Entering ')
    ? ui('计划模式将在下一步开启', 'Plan mode will start on the next step')
    : ui('计划模式已开启', 'Plan mode enabled'))
}

function goalCommandText(node: Extract<ConversationNode, { kind: 'command' }>): string | undefined {
  if (node.name !== 'goal') return undefined
  if (node.outcome === null) return color.warning(ui('正在处理目标', 'Processing goal'))
  const args = node.args?.trim() ?? ''
  const action = args.toLowerCase()
  if (node.outcome.kind !== 'success') {
    if (node.outcome.text?.startsWith('A goal is already ') === true) {
      return color.danger(ui('已有进行中的目标；可编辑或清除后重新创建', 'A goal is already active; edit or clear it before creating another'))
    }
    if (action === 'edit') return color.danger(ui('请提供新的目标内容', 'Provide the new goal text'))
    if (node.outcome.text?.startsWith('No goal is currently set') === true) return color.danger(ui('当前没有目标', 'No active goal'))
    return color.danger(ui('当前状态不能执行此目标操作', 'This goal action is not valid in the current state'))
  }
  if (action === 'clear') {
    return color.success(node.outcome.text === 'No goal to clear.'
      ? ui('当前没有目标', 'No active goal')
      : ui('目标已清除', 'Goal cleared'))
  }
  if (action === 'pause') return color.success(ui('目标已暂停', 'Goal paused'))
  if (action === 'resume') return color.success(ui('目标已继续', 'Goal resumed'))
  if (action.startsWith('edit ')) return color.success(ui(`目标已更新：${args.slice(5).trim()}`, `Goal updated: ${args.slice(5).trim()}`))
  if (args !== '') return color.success(ui(`目标已创建：${args}`, `Goal created: ${args}`))
  if (node.outcome.text?.startsWith('No goal is currently set.') === true) return color.muted(ui('当前没有目标', 'No active goal'))
  const objective = /^Objective: (.*)$/mu.exec(node.outcome.text ?? '')?.[1]
  const phase = /^Status: (\S+)$/mu.exec(node.outcome.text ?? '')?.[1]
  const blocker = /^Blocker: (.*)$/mu.exec(node.outcome.text ?? '')?.[1]
  const phaseLabel = phase === 'active'
    ? ui('进行中', 'In progress')
    : phase === 'paused'
      ? ui('已暂停', 'Paused')
      : phase === 'blocked'
        ? ui('受阻', 'Blocked')
        : phase === 'complete' ? ui('已完成', 'Completed') : undefined
  return [
    objective === undefined ? ui('当前目标', 'Current goal') : ui(`目标：${objective}`, `Goal: ${objective}`),
    ...(phaseLabel === undefined ? [] : [ui(`状态：${phaseLabel}`, `Status: ${phaseLabel}`)]),
    ...(blocker === undefined ? [] : [ui(`阻塞原因：${blocker}`, `Blocked by: ${blocker}`)]),
  ].join('\n')
}

function contentText(content: readonly unknown[]): string {
  return content.map(contentBlockText).join('\n').trim()
}

function contentRows(content: readonly unknown[]): TranscriptRow[] {
  return content.flatMap((block): TranscriptRow[] => {
    if (typeof block !== 'object' || block === null) return [{ format: 'plain', text: String(block) }]
    const value = block as Record<string, unknown>
    if (value.type === 'text' && typeof value.text === 'string') {
      return value.text === '' ? [] : [{ format: 'markdown', text: value.text }]
    }
    if (value.type === 'image') {
      const attachment = imageAttachment(value.attachment)
      return attachment === undefined
        ? [{ format: 'plain', text: color.warning(ui('[图片附件元数据无效]', '[invalid image attachment metadata]')) }]
        : [imageRow(attachment)]
    }
    return [{ format: 'plain', text: contentBlockText(block) }]
  })
}

function userContentRows(content: readonly unknown[], steering = false): TranscriptRow[] {
  const rows = contentRows(content).map(row => row.format === 'markdown'
    ? { ...row, format: 'plain' as const }
    : row)
  const prefix = steering
    ? `${color.brand('>')} ${color.muted(ui('引导', 'Steering'))} `
    : `${color.brand('>')} `
  const first = rows[0]
  const body: TranscriptRow[] = first === undefined || first.format === 'image'
    ? [{ format: 'plain', text: prefix.trimEnd() }, ...rows]
    : [{ ...first, text: `${prefix}${first.text}` }, ...rows.slice(1)]
  return [
    { format: 'rule', text: '', userTurn: true },
    ...body,
    { format: 'rule', text: '' },
  ]
}

function assistantBlockText(block: AssistantBlock, preferences: TranscriptPreferences): string {
  switch (block.kind) {
    case 'text': return block.text
    case 'reasoning': return preferences.reasoning ? color.muted(`${ui('思考', 'Reasoning')}\n${block.text}`) : ''
    case 'image': return color.muted(ui('[图片附件]', '[image attachment]'))
    case 'tool-call':
      if (preferences.tools === 'hidden') return ''
      return color.accent(`◆ ${block.name}${preferences.tools === 'expanded' ? `\n${prettyArgs(block.argsRaw)}` : ''}`)
    case 'other': return color.muted(ui('模型扩展内容 · /trajectory 查看详情', 'Extended model content · use /trajectory for details'))
  }
}

function assistantBlockRows(
  block: AssistantBlock,
  preferences: TranscriptPreferences,
  liveReasoning = false,
  reasoning?: { readonly key: string; readonly expanded: boolean },
): TranscriptRow[] {
  switch (block.kind) {
    case 'text': return block.text === '' ? [] : [{ format: 'markdown', text: block.text }]
    case 'reasoning': {
      if (block.text === '') return []
      if (reasoning !== undefined && !reasoning.expanded) return []
      if (reasoning === undefined && !preferences.reasoning && !liveReasoning) return []
      if (liveReasoning) {
        // Plain text keeps a stable wrapped prefix while tokens append, so
        // earlier reasoning lines already in scrollback do not look changed.
        return [{ format: 'plain', text: color.muted(block.text) }]
      }
      const quoted = block.text.split('\n').map(line => `> ${line}`).join('\n')
      return [{
        format: 'markdown',
        text: reasoning === undefined ? `> **${ui('思考', 'Reasoning')}**\n>\n${quoted}` : quoted,
      }]
    }
    case 'image': return [imageRow(block.attachment)]
    case 'tool-call':
      if (preferences.tools === 'hidden') return []
      return [{
        format: 'plain',
        text: color.accent(`◆ ${block.name}`),
      }, ...(preferences.tools === 'expanded'
        ? [{ format: 'code' as const, text: prettyArgs(block.argsRaw), language: 'json' }]
        : [])]
    case 'other': return [{ format: 'plain', text: color.muted(ui('模型扩展内容 · /trajectory 查看详情', 'Extended model content · use /trajectory for details')) }]
  }
}

function prettyArgs(argsRaw: string): string {
  try { return jsonText(JSON.parse(argsRaw)) } catch { return argsRaw }
}

function diffText(value: unknown, context = DEFAULT_TUI_BEHAVIOR.diffContextLines): string {
  if (!Array.isArray(value) || value.length === 0) return jsonText(value)
  const rows: string[] = []
  const paths = new Set<string>()
  let added = 0
  let removed = 0
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return jsonText(value)
    const { path, oldText, newText } = item as Record<string, unknown>
    if (typeof path !== 'string' || (oldText !== null && typeof oldText !== 'string') || typeof newText !== 'string') {
      return jsonText(value)
    }
    paths.add(path)
    rows.push(`diff -- ${path}`)
    rows.push(oldText === null ? '--- /dev/null' : `--- a/${path}`)
    rows.push(`+++ b/${path}`)
    const hunks = unifiedHunks(oldText, newText, context)
    for (const line of hunks) {
      if (line.startsWith('+') && !line.startsWith('+++')) added += 1
      if (line.startsWith('-') && !line.startsWith('---')) removed += 1
      rows.push(line)
    }
  }
  const visible = rows.length <= 80
    ? rows
    : [...rows.slice(0, 40), ui(`@@ … 省略 ${rows.length - 80} 行 … @@`, `@@ … ${rows.length - 80} lines omitted … @@`), ...rows.slice(-40)]
  visible.push(ui(`# +${added} -${removed} · ${paths.size} 个文件`, `# +${added} -${removed} · ${paths.size} file(s)`))
  return visible.join('\n')
}

const PRODUCT_TOOL_TITLES: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  ask_user_question: { zh: '向用户提问', en: 'Ask user' },
  create_goal: { zh: '创建目标', en: 'Create goal' },
  exit_plan_mode: { zh: '计划审查', en: 'Plan review' },
  get_goal: { zh: '查看目标', en: 'View goal' },
  job_kill: { zh: '停止后台任务', en: 'Stop background job' },
  job_list: { zh: '查看后台任务', en: 'View background jobs' },
  job_output: { zh: '读取后台任务', en: 'Read background job' },
  subagent: { zh: '子 Agent', en: 'Subagent' },
  todo_write: { zh: '更新任务清单', en: 'Update task list' },
  update_goal: { zh: '更新目标', en: 'Update goal' },
  workflow: { zh: '工作流', en: 'Workflow' },
}

function toolTitle(node: ToolResultNode | RunningToolCall): string {
  if ('kind' in node && autoReviewDenial(node) !== undefined) {
    return `${node.call?.name ?? node.callId} · ${ui('Auto review · 实验性 · 已拒绝', 'Auto review · Experimental · Denied')}`
  }
  const name = 'kind' in node ? node.call?.name : node.name
  const productTitle = name === undefined ? undefined : PRODUCT_TOOL_TITLES[name]
  if (productTitle !== undefined) return ui(productTitle.zh, productTitle.en)
  const callView = node.callView
  if (callView?.card === 'terminal') {
    const description = callView.description?.trim()
    return description === undefined || description === ''
      ? ui('执行 Shell 指令', 'Run shell command')
      : description
  }
  if ('kind' in node) {
    return node.resultView?.title ?? node.callView?.title ?? node.call?.name ?? node.callId
  }
  return node.callView?.title ?? node.name
}

function settledToolFailed(node: ToolResultNode): boolean {
  if (node.isError) return true
  const result = node.resultView
  return result?.card === 'terminal'
    && ((result.exitCode !== undefined && result.exitCode !== 0) || result.signal !== undefined)
}

type ToolDetail = {
  readonly kind: 'plain'
  readonly text: string
} | {
  readonly kind: 'markdown'
  readonly text: string
} | {
  readonly kind: 'code'
  readonly text: string
  readonly language?: string
  readonly caption?: string
  readonly lineNumbers?: readonly number[]
}

interface ReadLineView {
  readonly number: number
  readonly text: string
}

interface SearchMatchView {
  readonly lineNumber: number
  readonly line: string
}

interface SearchFileView {
  readonly path: string
  readonly matches: readonly SearchMatchView[]
}

interface WebSourceView {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
}

function contentDetails(content: readonly unknown[]): ToolDetail[] {
  return content.flatMap((block): ToolDetail[] => {
    if (typeof block !== 'object' || block === null) return [{ kind: 'plain', text: String(block) }]
    const value = block as Record<string, unknown>
    if ((value.type === 'text' || value.type === 'reasoning') && typeof value.text === 'string') {
      return value.text === '' ? [] : [{ kind: 'markdown', text: value.text }]
    }
    return [{ kind: 'plain', text: contentBlockText(block) }]
  })
}

function invocationCode(name: string, value: unknown): ToolDetail {
  const argumentsText = typeof value === 'object' && value !== null
    && !Array.isArray(value) && Object.keys(value).length === 0
    ? ''
    : jsonText(value)
  return { kind: 'code', text: `${name}(${argumentsText})`, language: 'typescript' }
}

function toolInvocationDetail(name: string, argsRaw: string): ToolDetail {
  try {
    return invocationCode(name, JSON.parse(argsRaw))
  } catch {
    return { kind: 'code', text: `${name}(${argsRaw})`, language: 'typescript' }
  }
}

function fallbackInvocationDetail(value: unknown): ToolDetail {
  return invocationCode('tool', value)
}

function terminalCommandDetail(value: unknown): ToolDetail | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const view = value as Readonly<Record<string, unknown>>
  if (view.card !== 'terminal' || typeof view.title !== 'string' || view.title === '') return undefined
  return { kind: 'code', text: `$ ${view.title}`, language: 'bash' }
}

function readInvocationFallback(node: ToolResultNode): ToolDetail | undefined {
  const result = node.resultView
  if (result?.card === 'read') return invocationCode('read', { file_path: String(result.path) })
  const call = node.callView
  if (call?.card !== 'generic' || call.kind !== 'read') return undefined
  const locations = Array.isArray(call.locations) ? call.locations as readonly unknown[] : []
  const location = locations.find((candidate): candidate is { readonly path: string } =>
    typeof candidate === 'object' && candidate !== null
    && 'path' in candidate && typeof candidate.path === 'string' && candidate.path !== '')
  return location === undefined ? undefined : invocationCode('read', { file_path: location.path })
}

function settledInvocationDetails(node: ToolResultNode, context: number): ToolDetail[] {
  const call = node.callView
  const details: ToolDetail[] = []
  if (call?.card === 'terminal') {
    const command = terminalCommandDetail(call)
    if (command !== undefined) details.push(command)
  } else if (call?.card === 'diff') {
    details.push({ kind: 'code', text: diffText(call.diffs, context), language: 'diff' })
  } else if (node.call !== null) {
    details.push(toolInvocationDetail(node.call.name, node.call.argsRaw))
  } else if (call?.card === 'generic' && call.rawInput !== undefined) {
    details.push(fallbackInvocationDetail(call.rawInput))
  }
  const readFallback = details.length === 0 ? readInvocationFallback(node) : undefined
  if (readFallback !== undefined) details.push(readFallback)
  return details
}

function viewDetails(node: ToolResultNode, context: number): ToolDetail[] {
  const result = node.resultView
  const details = settledInvocationDetails(node, context)
  const denial = autoReviewDenial(node)
  if (denial !== undefined) {
    details.push({ kind: 'plain', text: ui('Auto review 拒绝了此调用；工具正文未执行。', 'Auto review denied this call; the tool body was not executed.') })
    if (denial.reason !== undefined) details.push({ kind: 'plain', text: denial.reason })
  }
  if (result?.card === 'terminal') {
    if (result.output !== undefined) details.push({ kind: 'plain', text: result.output })
    if (result.exitCode !== undefined) details.push({
      kind: 'plain',
      text: ui(`退出码 ${result.exitCode}`, `Exit code ${result.exitCode}`),
    })
    if (result.signal !== undefined) details.push({
      kind: 'plain',
      text: ui(`信号 ${result.signal}`, `Signal ${result.signal}`),
    })
  } else if (result?.card === 'diff') {
    details.push({ kind: 'code', text: diffText(result.diffs, context), language: 'diff' })
  } else if (result?.card === 'generic' && result.content !== undefined) {
    details.push(...contentDetails(result.content))
  } else if (result?.card === 'read') {
    const lines = result.lines as readonly ReadLineView[]
    const path = String(result.path)
    const language = syntaxLanguageForPath(path, typeof result.lang === 'string' ? result.lang : undefined)
    const first = lines[0]?.number ?? Number(result.offset)
    const last = lines.at(-1)?.number ?? first
    details.push({
      kind: 'code',
      text: lines.map(line => line.text).join('\n'),
      ...(language === undefined ? {} : { language }),
      caption: `${path} · ${String(first)}–${String(last)} / ${String(result.totalLines)}`,
      lineNumbers: lines.map(line => line.number),
    })
  } else if (result?.card === 'search' && result.shape === 'matches') {
    const files = result.files as readonly SearchFileView[]
    for (const file of files) {
      const language = syntaxLanguageForPath(file.path)
      details.push({
        kind: 'code',
        text: file.matches.map(match => match.line).join('\n'),
        ...(language === undefined ? {} : { language }),
        caption: file.path,
        lineNumbers: file.matches.map(match => match.lineNumber),
      })
    }
    if (result.truncated) details.push({
      kind: 'plain',
      text: ui(`只显示部分结果 · 共 ${String(result.total)} 项`, `Partial results · ${String(result.total)} item(s) total`),
    })
  } else if (result?.card === 'search') {
    details.push({ kind: 'plain', text: result.paths.join('\n') })
    if (result.truncated) details.push({
      kind: 'plain',
      text: ui(`只显示部分结果 · 共 ${String(result.total)} 项`, `Partial results · ${String(result.total)} item(s) total`),
    })
  } else if (result?.card === 'web' && result.kind === 'search') {
    if (result.answer !== undefined) details.push({ kind: 'markdown', text: result.answer })
    const sources = result.sources as readonly WebSourceView[]
    details.push(...sources.map(source => ({
      kind: 'plain' as const,
      text: `${source.title ?? source.url}\n${source.url}${source.snippet === undefined ? '' : `\n${source.snippet}`}`,
    })))
    if (result.truncated) details.push({ kind: 'plain', text: ui('来源列表已截断', 'Source list truncated') })
  } else if (result?.card === 'web') {
    details.push({
      kind: 'plain',
      text: `${result.statusCode} · ${result.url}${result.truncated ? ui(' · 内容已截断', ' · content truncated') : ''}`,
    })
    details.push(...contentDetails(node.content))
  } else if (result?.card === 'generic') {
    details.push(...contentDetails(node.content))
  } else {
    details.push(...contentDetails(node.content))
  }
  // Presenter summaries may omit a failed tool's native body; retain that evidence.
  if (node.isError) {
    for (const detail of contentDetails(node.content)) {
      if (detail.text !== '' && !details.some(existing => existing.text.includes(detail.text))) details.push(detail)
    }
  }
  if (node.meta !== undefined) {
    details.push({ kind: 'code', text: jsonText(node.meta), language: 'json', caption: ui('元数据', 'Metadata') })
  }
  return details.filter(value => value.text !== '')
}

function runningViewDetails(node: RunningToolCall, context: number): ToolDetail[] {
  const view = node.callView
  if (view?.card === 'terminal') {
    const command = terminalCommandDetail(view)
    return command === undefined ? [] : [command]
  }
  if (view?.card === 'diff') return [{ kind: 'code', text: diffText(view.diffs, context), language: 'diff' }]
  return [toolInvocationDetail(node.name, node.argsRaw)]
}

/** Flatten the same tool preview the transcript uses so approval overlays are not blind. */
export function toolApprovalPreview(
  call: RunningToolCall | undefined,
  context: number = DEFAULT_TUI_BEHAVIOR.diffContextLines,
): string {
  if (call === undefined) return ''
  return runningViewDetails(call, context).map(detail => detail.text).filter(text => text !== '').join('\n')
}

function foldDetail(detail: ToolDetail, limit: number): ToolDetail {
  const folded = foldLineBlock(detail.text, limit)
  return folded.omitted === 0 ? detail : { ...detail, text: folded.text }
}

function detailRow(detail: ToolDetail, depth: number): TranscriptRow {
  if (detail.kind === 'plain') return { format: 'plain', text: detail.text }
  if (detail.kind === 'markdown') return { format: 'markdown', text: detail.text }
  return {
    format: 'code',
    text: detail.text,
    ...(detail.language === undefined ? {} : { language: detail.language }),
    ...(detail.caption === undefined ? {} : { caption: detail.caption }),
    ...(detail.lineNumbers === undefined ? {} : { lineNumbers: detail.lineNumbers }),
    prefix: `${'  '.repeat(depth + 1)}⎿  `,
  }
}

function toolFocusMark(preferences: TranscriptPreferences, key: string | undefined): string {
  return key !== undefined && preferences.focusedTool === key ? color.accent('› ') : ''
}

function toolCardExpanded(preferences: TranscriptPreferences, key: string | undefined): boolean {
  if (preferences.tools === 'hidden') return false
  if (key !== undefined) {
    if (preferences.expandedTools.has(key)) return true
    if (preferences.collapsedTools.has(key)) return false
  }
  return preferences.tools === 'expanded'
}

function callKey(block: ToolCallBlock, fallback?: string): string | undefined {
  if ('callId' in block && typeof block.callId === 'string' && block.callId !== '') return block.callId
  return fallback
}

function toolBlockRows(
  block: ToolCallBlock,
  preferences: TranscriptPreferences,
  depth: number,
  cardKey?: string,
): TranscriptRow[] {
  const prefix = depth === 0 ? '◆ ' : `${'  '.repeat(depth)}↳ `
  const key = callKey(block, cardKey)
  // dsh-client-ui-tool classifies these exact wire names as program calls.
  const name = 'kind' in block ? block.call?.name : block.name
  const pinned = preferences.programCallsOpen === true && (name === 'run_code' || name === 'cua_run_code')
  const expanded = pinned || toolCardExpanded(preferences, key)
  const title = toolTitle(block)
  const titleStart = stripCopyDecorations(`${toolFocusMark(preferences, key)}${prefix}`).length
  const presentations: FetchTitlePresentation[] = [
    { for: 'call', view: block.callView },
    ...('kind' in block ? [{ for: 'result' as const, view: block.resultView }] : []),
  ]
  const titleMetadata = depth === 0 && key !== undefined
    ? { fetchTitle: { title, start: titleStart, presentations, expanded } } : {}
  if ('kind' in block) {
    const duration = block.callTime === null ? '' : ` · ${toolDurationText(Math.max(0, block.time - block.callTime))}`
    const failed = settledToolFailed(block)
    // A collapsed card is the header only. Keeping invocation arguments visible
    // made a successful second toggle look like it had not collapsed at all.
    const details = expanded ? viewDetails(block, preferences.diffContextLines) : []
    return [
      {
        format: 'plain',
        text: `${toolFocusMark(preferences, key)}${prefix}${color.accent(toolTitle(block))}${failed ? ` · ${color.danger(ui('失败', 'Failed'))}` : ''}${duration}`,
        ...(depth === 0 && !pinned && key !== undefined ? { toolKey: key } : {}),
        ...titleMetadata,
      },
      ...details.map(detail => detailRow(foldDetail(detail, preferences.toolOutputLineLimit), depth)),
      ...block.subCalls.flatMap(child => toolBlockRows(child, preferences, depth + 1)),
    ]
  }
  const details = expanded ? runningViewDetails(block, preferences.diffContextLines) : []
  return [
    {
      format: 'plain',
      text: `${toolFocusMark(preferences, key)}${prefix}${color.accent(toolTitle(block))}`,
      pulse: 'marker',
      liveDurationSince: block.time,
      ...(depth === 0 && !pinned && key !== undefined ? { toolKey: key } : {}),
      ...titleMetadata,
    },
    ...details.map(detail => detailRow(foldDetail(detail, preferences.toolOutputLineLimit), depth)),
    ...block.subCalls.flatMap(child => toolBlockRows(child, preferences, depth + 1)),
  ]
}

function toolBlockText(block: ToolCallBlock, preferences: TranscriptPreferences, depth: number): string {
  return toolBlockRows(block, preferences, depth).map(row => row.format === 'image'
    ? imageLabel(row.attachment)
    : row.text).join('\n')
}

function nodeText(node: ConversationNode, preferences: TranscriptPreferences): string {
  switch (node.kind) {
    case 'user':
      return `${color.brand('>')} ${contentText(node.content)}`
    case 'steering':
      return `${color.brand('>')} ${color.muted(ui('引导', 'Steering'))} ${contentText(node.content)}`
    case 'context':
      return `${color.muted(`${node.provenance.role === 'recall' ? ui('召回', 'Recall') : ui('上下文', 'Context')}${node.provenance.label === null ? '' : ` · ${node.provenance.label}`}${node.form === null ? ui(' · 未知格式', ' · unknown format') : ` · ${node.form}`}`)}\n${contentText(node.content)}`
    case 'assistant':
      return `${node.blocks.map((block: AssistantBlock) => assistantBlockText(block, preferences)).filter(Boolean).join('\n')}${node.interrupted === true ? color.warning(ui('\n已停止', '\nStopped')) : ''}`
    case 'command':
      return permissionCommandText(node) ?? planCommandText(node) ?? goalCommandText(node) ?? (node.outcome === null
        ? color.warning(ui(
          `命令 /${node.name ?? 'unknown'}${node.args ?? ''} · 执行中`,
          `Command /${node.name ?? 'unknown'}${node.args ?? ''} · running`,
        ))
        : `${node.outcome.kind === 'success' ? color.success(ui('命令完成', 'Command completed')) : color.danger(ui('命令失败', 'Command failed'))} /${node.name ?? 'unknown'}${node.args ?? ''}${node.outcome.text === undefined ? '' : `\n${node.outcome.text}`}`)
    case 'tool-result':
      return preferences.tools === 'hidden' ? '' : toolBlockText(node, preferences, 0)
    case 'compaction':
      return color.muted(ui(
        `上下文已压缩${node.shadowedItemCount === null ? '' : ` · ${node.shadowedItemCount} 项`}${node.shadowedTokenCount === null ? '' : ` · 约 ${node.shadowedTokenCount} Token`}${node.summary === null ? '' : `\n${node.summary}`}`,
        `Context compacted${node.shadowedItemCount === null ? '' : ` · ${node.shadowedItemCount} item(s)`}${node.shadowedTokenCount === null ? '' : ` · about ${node.shadowedTokenCount} tokens`}${node.summary === null ? '' : `\n${node.summary}`}`,
      ))
    case 'model-retry':
      return color.warning(ui(
        `模型请求${node.retryState === 'scheduled' ? '等待重试' : node.retryState === 'started' ? '正在重试' : '重试已取消'} · ${node.provider} · 第 ${node.retry} 次${node.mode === 'normal' ? `/${node.maxRetries}` : ''} · ${node.delayMs} ms`,
        `Model request ${node.retryState === 'scheduled' ? 'waiting to retry' : node.retryState === 'started' ? 'retrying' : 'retry cancelled'} · ${node.provider} · attempt ${node.retry}${node.mode === 'normal' ? `/${node.maxRetries}` : ''} · ${node.delayMs} ms`,
      ))
    case 'turn-error':
      return color.danger(ui(
        `本轮执行失败${node.code === undefined ? '' : ` [${node.code}]`}\n${node.message}`,
        `Turn failed${node.code === undefined ? '' : ` [${node.code}]`}\n${node.message}`,
      ))
    case 'turn-max-tokens':
      return color.warning(ui('本轮已达到最大 Token 数', 'This turn reached the token limit'))
    case 'unknown':
      return color.muted(ui(`未知事件 ${node.type} · /trajectory 查看详情`, `Unknown event ${node.type} · use /trajectory for details`))
    default:
      return color.muted(ui('未知会话事件 · /trajectory 查看详情', 'Unknown session event · use /trajectory for details'))
  }
}

function textProperty(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('text' in value)) return undefined
  return typeof value.text === 'string' ? value.text : undefined
}

const CONVERSATION_KINDS = new Set([
  'user', 'assistant', 'steering', 'context', 'model-retry', 'turn-error',
  'turn-max-tokens', 'tool-result', 'command', 'compaction', 'unknown',
])

function isConversationNode(value: unknown): value is ConversationNode {
  return typeof value === 'object' && value !== null
    && 'kind' in value && typeof value.kind === 'string'
    && CONVERSATION_KINDS.has(value.kind)
}

function workflowStatusLabel(status: string): string {
  switch (status) {
    case 'running': return ui('运行中', 'Running')
    case 'completed': return ui('已完成', 'Completed')
    case 'failed': return ui('失败', 'Failed')
    case 'cancelled': return ui('已取消', 'Cancelled')
    case 'interrupted': return ui('已中断', 'Interrupted')
    default: return escapeTerminalText(status)
  }
}

function workflowStatusText(status: string): string {
  const label = workflowStatusLabel(status)
  switch (status) {
    case 'completed': return color.success(label)
    case 'failed': return color.danger(label)
    case 'cancelled':
    case 'interrupted': return color.warning(label)
    case 'running': return color.accent(label)
    default: return color.muted(label)
  }
}

function workflowMemberLabel(member: WorkflowRunMemberData): string {
  const safe = escapeTerminalText(member.label.trim())
  if (safe === '') return ui(`成员 ${member.seq}`, `Member ${member.seq}`)
  const generated = /^agent-([a-z0-9]+)$/iu.exec(safe)
  return generated === null ? safe : `Agent ${generated[1] ?? String(member.seq)}`
}

function workflowText(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const workflow = value as Partial<WorkflowRunChatData>
  if (typeof workflow.name !== 'string' || typeof workflow.status !== 'string' || !Array.isArray(workflow.phases)) {
    return undefined
  }
  const phases = workflow.phases as readonly WorkflowRunPhaseData[]
  const rows = phases.flatMap((phase: WorkflowRunPhaseData) => {
    const phaseLabel = phase.phase === null
      ? undefined
      : escapeTerminalText(phase.phase.trim()) || ui('未命名阶段', 'Unnamed phase')
    const members = phase.members.map((member: WorkflowRunMemberData) =>
      `    ${workflowStatusText(member.status)} · ${workflowMemberLabel(member)}`)
    return phaseLabel === undefined ? members.map(row => row.slice(2)) : [`  ${color.muted(phaseLabel)}`, ...members]
  })
  const name = escapeTerminalText(workflow.name)
  return `${color.accent(ui(`工作流 · ${name}`, `Workflow · ${name}`))} · ${workflowStatusText(workflow.status)}${rows.length === 0 ? '' : `\n${rows.join('\n')}`}`
}

function deliverablesText(node: ChatConversationViewNode, data: unknown): string {
  if (!isConversationNode(data) || data.kind !== 'assistant') return ''
  const location = node.location
  if (location.kind !== 'turn' && location.kind !== 'step') return ''
  const produced = producedForClosing(
    location.turn.data.get('deliverables'),
    data.seq,
  )
  return produced.length === 0
    ? ''
    : `\n${color.success(ui(`生成文件 · ${produced.join(' · ')}`, `Produced files · ${produced.join(' · ')}`))}`
}

function grouped(rows: readonly TranscriptRow[]): TranscriptRow[] {
  return rows.map((row, index) => index === 0 ? { ...row, gapBefore: true } : row)
}

function deliverablesFingerprint(node: ChatConversationViewNode): readonly string[] {
  if (!isConversationNode(node.data) || node.data.kind !== 'assistant') return []
  const location = node.location
  if (location.kind !== 'turn' && location.kind !== 'step') return []
  return producedForClosing(location.turn.data.get('deliverables'), node.data.seq)
}

function nodeSourceToken(node: ChatConversationViewNode): StructuralToken {
  return structuralToken({ kind: node.kind, data: node.data, deliverables: deliverablesFingerprint(node) })
}

function nodeFingerprint(
  node: ChatConversationViewNode,
  preferences: TranscriptPreferences,
  source = nodeSourceToken(node),
): StructuralToken {
  const tool = node.kind === 'tool-call' ? toolChatData(node.data)?.root : undefined
  const toolKey = tool === undefined ? node.key : callKey(tool, node.key) ?? node.key
  const presentation = structuralToken({
    tools: preferences.tools,
    programCallsOpen: tool !== undefined && preferences.programCallsOpen,
    reasoning: preferences.reasoning,
    toolOutputLineLimit: preferences.toolOutputLineLimit,
    diffContextLines: preferences.diffContextLines,
    // Tool presentation is keyed by the Harness callId. Projection node keys
    // are independent identities and commonly differ in real Sessions.
    expanded: preferences.expandedTools.has(toolKey),
    collapsed: preferences.collapsedTools.has(toolKey),
    reasoningExpanded: preferences.expandedReasoning.has(node.key),
    reasoningCollapsed: preferences.collapsedReasoning.has(node.key),
    focusedTool: preferences.focusedTool,
  })
  return [String(source.length), ...source, ...presentation]
}

function reasoningExpanded(
  preferences: TranscriptPreferences,
  key: string,
  defaultExpanded: boolean,
): boolean {
  if (preferences.collapsedReasoning.has(key)) return false
  if (preferences.expandedReasoning.has(key)) return true
  return preferences.reasoning || defaultExpanded
}

function nonnegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function durationText(milliseconds: number): string {
  const seconds = milliseconds / 1_000
  if (seconds < 60) return `${String(Math.round(seconds * 10) / 10)}s`
  const whole = Math.round(seconds)
  return `${String(Math.floor(whole / 60))}m${String(whole % 60)}s`
}

function toolDurationText(milliseconds: number): string {
  if (milliseconds <= 0) return '<1ms'
  if (milliseconds < 1_000) return `${String(Math.round(milliseconds))}ms`
  return durationText(milliseconds)
}

function tokenText(value: number): string {
  const scaled = (number: number): string => number >= 100
    ? String(Math.round(number))
    : String(Math.round(number * 10) / 10)
  if (value < 1_000) return String(Math.round(value))
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`
  return `${scaled(value / 1_000_000)}M`
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null
    ? value as Readonly<Record<string, unknown>>
    : undefined
}

/** Render Grok-style groups from the engine-owned completed-Turn footer. */
function turnTailText(data: unknown): string {
  const value = recordOf(data)
  if (value === undefined) return ''
  const statistics = recordOf(value.statistics)
  const usage = recordOf(value.usage)
  const groups: string[] = []
  const steps = nonnegativeNumber(statistics?.steps)
  if (steps !== undefined && steps > 0) groups.push(ui(`1 轮 · ${tokenText(steps)} 步`, `1 turn · ${tokenText(steps)} steps`))

  const llmMs = nonnegativeNumber(statistics?.llmMs)
  const toolMs = nonnegativeNumber(statistics?.toolMs)
  const durations = [
    ...(llmMs === undefined || llmMs === 0 ? [] : [`LLM ${durationText(llmMs)}`]),
    ...(toolMs === undefined || toolMs === 0 ? [] : [ui(`工具调用 ${durationText(toolMs)}`, `Tools ${durationText(toolMs)}`)]),
  ]
  if (durations.length > 0) groups.push(durations.join(' · '))

  const ttftMs = nonnegativeNumber(statistics?.ttftMs)
  const ttftSteps = nonnegativeNumber(statistics?.ttftSteps)
  const decodeMs = nonnegativeNumber(statistics?.decodeMs)
  const decodeTokens = nonnegativeNumber(statistics?.decodeTokens)
  const performance = [
    ...(ttftMs === undefined || ttftSteps === undefined || ttftSteps === 0
      ? []
      : [ui(`首 token 平均 ${durationText(ttftMs / ttftSteps)}`, `Average first token ${durationText(ttftMs / ttftSteps)}`)]),
    ...(decodeMs === undefined || decodeTokens === undefined || decodeMs === 0
      ? []
      : [`${String(Math.round(decodeTokens / (decodeMs / 1_000) * 10) / 10)} tok/s`]),
  ]
  if (performance.length > 0) groups.push(performance.join(' · '))

  const uncached = nonnegativeNumber(usage?.uncachedInputTokens)
  const cacheRead = nonnegativeNumber(usage?.cacheReadTokens)
  const cacheWrite = nonnegativeNumber(usage?.cacheWriteTokens)
  const output = nonnegativeNumber(usage?.outputTokens)
  if (uncached !== undefined && cacheRead !== undefined && cacheWrite !== undefined && output !== undefined) {
    const input = uncached + cacheRead + cacheWrite
    if (input > 0) groups.push(ui(
      `缓存命中 ${String(Math.round(cacheRead / input * 100))}%`,
      `Cache hit ${String(Math.round(cacheRead / input * 100))}%`,
    ))
    if (input > 0 || output > 0) groups.push(ui(
      `输入 ${tokenText(input)} tok · 输出 ${tokenText(output)} tok`,
      `Input ${tokenText(input)} tok · output ${tokenText(output)} tok`,
    ))
  }
  if (groups.length > 0) return color.muted(groups.join('  |  '))

  const legacy = [
    ...nonnegativeNumber(value.ttftMs) === undefined
      ? []
      : [ui(`首 token ${durationText(nonnegativeNumber(value.ttftMs) ?? 0)}`, `First token ${durationText(nonnegativeNumber(value.ttftMs) ?? 0)}`)],
    ...nonnegativeNumber(value.tokensPerSecond) === undefined
      ? []
      : [`${String(Math.round((nonnegativeNumber(value.tokensPerSecond) ?? 0) * 10) / 10)} tok/s`],
  ]
  return legacy.length === 0 ? '' : color.muted(legacy.join(' · '))
}

function assistantStepData(data: unknown): AssistantChatData | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const value = data as Partial<AssistantChatData>
  return (value.status === 'running' || value.status === 'settled' || value.status === 'interrupted')
    && Array.isArray(value.blocks)
    ? value as AssistantChatData
    : undefined
}

function assistantStepRows(data: unknown, preferences: TranscriptPreferences, fallbackKey: string): TranscriptRow[] {
  const step = assistantStepData(data)
  if (step === undefined) return []
  const hasReasoning = step.blocks.some(block => block.kind === 'reasoning' && block.text !== '')
  const hasAnswer = step.blocks.some(block => block.kind === 'text' && block.text !== '')
  const thinking = !hasAnswer && step.status === 'running'
  const key = fallbackKey
  const expanded = reasoningExpanded(preferences, key, thinking)
  const content = step.blocks.flatMap(block => block.kind === 'tool-call'
    ? []
    : assistantBlockRows(block, preferences, thinking, { key, expanded }))
  if (content.length === 0 && step.status === 'settled' && !hasReasoning) return []
  const rows: TranscriptRow[] = []
  if (hasReasoning) rows.push(thinking ? thinkingRow(key, expanded) : reasoningHeaderRow(key, expanded))
  rows.push(...content)
  if (step.status === 'interrupted') rows.push({ format: 'plain', text: color.warning(ui('已停止', 'Stopped')) })
  return grouped(rows)
}

function toolChatData(data: unknown): ToolChatData | undefined {
  if (typeof data !== 'object' || data === null || !('root' in data)) return undefined
  const root = data.root
  if (typeof root !== 'object' || root === null
    || !('callId' in root) || typeof root.callId !== 'string'
    || !('subCalls' in root) || !Array.isArray(root.subCalls)) return undefined
  return data as ToolChatData
}

function compactContextRows(node: Extract<ConversationNode, { kind: 'context' }>): TranscriptRow[] {
  if (node.form === 'notice' && typeof node.source === 'object' && node.source !== null
    && 'kind' in node.source && node.source.kind === 'plugin'
    && 'plugin' in node.source && node.source.plugin === 'plan-mode') return []
  if (node.form === 'notice' && typeof node.source === 'object' && node.source !== null
    && 'kind' in node.source && node.source.kind === 'plugin'
    && 'plugin' in node.source && node.source.plugin === 'tool-jobs') {
    return grouped([{ format: 'plain', text: color.muted(ui('◆ 后台任务已结束', '◆ Background job finished')) }])
  }
  if (node.provenance.role === 'recall') {
    const source = node.provenance.label === null ? '' : ` · ${node.provenance.label}`
    return grouped([{
      format: 'plain',
      text: color.muted(ui(`跨会话召回${source} · /trajectory 查看`, `Cross-session recall${source} · view with /trajectory`)),
    }])
  }
  if (node.form === 'notice' && typeof node.source === 'object' && node.source !== null
    && 'summary' in node.source && typeof node.source.summary === 'string') {
    return grouped([{ format: 'plain', text: color.muted(node.source.summary) }])
  }
  return []
}

function subagentUserRows(node: Extract<ConversationNode, { kind: 'user' }>): TranscriptRow[] | undefined {
  if (typeof node.source !== 'object' || node.source === null || !('kind' in node.source)) return undefined
  if (node.source.kind === 'subagent-settled') {
    return grouped([{
      format: 'plain',
      text: color.muted(ui('◆ 子 Agent 已结束', '◆ Subagent finished')),
      userTurn: true,
    }])
  }
  if (node.source.kind !== 'subagent-report') return undefined
  return grouped([
    { format: 'plain', text: `${color.brand('>')} ${color.muted(ui('子 Agent 报告', 'Subagent report'))}`, userTurn: true },
    ...contentRows(node.content.slice(1)),
  ])
}

function manualCompactionRows(data: unknown, preferences: TranscriptPreferences): TranscriptRow[] {
  if (typeof data !== 'object' || data === null || !('command' in data)) return []
  const value = data as Partial<ManualCompactionChatData>
  const rows: TranscriptRow[] = []
  if (isConversationNode(value.command)) {
    const command = nodeText(value.command, preferences)
    if (command !== '') rows.push({ format: 'plain', text: command })
  }
  if (isConversationNode(value.compaction)) {
    const compaction = nodeText(value.compaction, preferences)
    if (compaction !== '') rows.push({ format: 'plain', text: compaction })
  }
  return grouped(rows)
}

function retryRows(data: unknown, preferences: TranscriptPreferences): TranscriptRow[] {
  if (typeof data !== 'object' || data === null || !('current' in data)) return []
  const retry = (data as Partial<RetryChatData>).current
  if (!isConversationNode(retry)) return []
  const rendered = nodeText(retry, preferences)
  return rendered === '' ? [] : grouped([{ format: 'plain', text: rendered }])
}

function chatNodeRows(node: ChatConversationViewNode, preferences: TranscriptPreferences): TranscriptRow[] {
  if (node.kind === 'assistant-step') return assistantStepRows(node.data, preferences, node.key)
  if (node.kind === 'tool-call') {
    if (preferences.tools === 'hidden') return []
    const data = toolChatData(node.data)
    return data === undefined ? [] : grouped(toolBlockRows(data.root, preferences, 0, node.key))
  }
  if (node.kind === 'manual-compaction') return manualCompactionRows(node.data, preferences)
  if (node.kind === 'model-retry') return retryRows(node.data, preferences)
  if (isConversationNode(node.data)) {
    if (node.data.kind === 'user' || node.data.kind === 'steering' || node.data.kind === 'context') {
      if (node.data.kind === 'context') return compactContextRows(node.data)
      if (node.data.kind === 'user') {
        const subagent = subagentUserRows(node.data)
        if (subagent !== undefined) return subagent
      }
      return grouped(userContentRows(node.data.content, node.data.kind === 'steering'))
    }
    if (node.data.kind === 'assistant') {
      const rows: TranscriptRow[] = [
        ...node.data.blocks.flatMap((block: AssistantBlock) => assistantBlockRows(block, preferences)),
      ]
      if (node.data.interrupted === true) rows.push({ format: 'plain', text: color.warning(ui('已停止', 'Stopped')) })
      const deliverables = deliverablesText(node, node.data)
      if (deliverables !== '') rows.push({ format: 'plain', text: deliverables.trimStart() })
      return grouped(rows)
    }
    const text = nodeText(node.data, preferences)
    return text === '' ? [] : grouped([{ format: 'plain', text }])
  }
  const commandInputText = node.kind === 'command-input' ? textProperty(node.data) : undefined
  if (commandInputText !== undefined) {
    return grouped(userContentRows([{ type: 'text', text: commandInputText }]))
  }
  if (node.kind === 'workflow-run') {
    const rendered = workflowText(node.data)
    if (rendered !== undefined) return grouped([{ format: 'plain', text: rendered }])
  }
  if (node.kind === 'turn-tail') {
    const rendered = turnTailText(node.data)
    return rendered === '' ? [] : [{ format: 'plain', text: rendered }]
  }
  return grouped([{
    format: 'plain',
    text: color.muted(ui(`扩展节点 ${node.kind} · /trajectory 查看详情`, `Extended node ${node.kind} · use /trajectory for details`)),
  }])
}

interface TranscriptBlockLines {
  readonly lines: readonly string[]
  readonly projections: readonly SelectionLineProjection[]
  readonly borderLines: readonly number[]
  readonly hardBreaks: readonly (boolean | undefined)[]
  readonly turnAnchors: readonly number[]
  readonly controls: readonly (TranscriptPointerControl | undefined)[]
}

interface TranscriptPointerControl {
  readonly kind: 'tool' | 'reasoning' | 'example' | 'process'
  readonly id: string
  readonly fetch?: {
    readonly title: NonNullable<TranscriptRow['fetchTitle']>
    readonly renderedLine: string
    readonly cells: { readonly start: number; readonly width: number; readonly sourceStart: number; readonly sourceEnd: number }
  }
}

interface TranscriptBlock {
  readonly key: string
  readonly sourceToken: string | StructuralToken
  readonly rows: TranscriptRow[]
  readonly components: Component[]
  readonly linesByWidth: Map<number, TranscriptBlockLines>
  readonly metadata: {
    readonly userTurnRows: readonly number[]
    readonly toolKeys: readonly string[]
    readonly dynamic: boolean
  }
  dirty: boolean
}

function transcriptBlockMetadata(
  rows: readonly TranscriptRow[],
  sourceMayChange = false,
): TranscriptBlock['metadata'] {
  return {
    userTurnRows: rows.flatMap((row, index) => row.userTurn === true ? [index] : []),
    toolKeys: [...new Set(rows.flatMap(row => row.toolKey === undefined ? [] : [row.toolKey]))],
    // A running assistant step can already contain ordinary markdown text. It
    // has no pulse row once answer tokens begin, but its source still changes
    // on every streaming snapshot. Treating it as static freezes the first
    // token fragment in terminal-native scrollback and hides the final answer.
    dynamic: sourceMayChange
      || rows.some(row => row.pulse !== undefined || row.liveDurationSince !== undefined),
  }
}

interface TranscriptCoordinate {
  readonly blockKey: string
  readonly lineOffset: number
}

export type { TranscriptCoordinate }

interface TranscriptViewportAnchor extends TranscriptCoordinate {
  readonly followLatest: boolean
}

/** Frozen presentation coordinates for leaving and later restoring one Session view. */
export interface TranscriptPresentationSnapshot {
  readonly sessionId?: string
  readonly viewportAnchor: TranscriptViewportAnchor
  readonly scrollOffset: number
  readonly turnCursor?: TranscriptCoordinate
  readonly selection?: TextSelection
  readonly toolFocus: boolean
  readonly focusedTool?: string
  readonly expandedTools: readonly string[]
  readonly collapsedTools: readonly string[]
  readonly expandedReasoning: readonly string[]
  readonly collapsedReasoning: readonly string[]
  readonly processTurns?: readonly WorkProcessTurnDisclosure[]
  readonly processGroups?: readonly string[]
}

export type TranscriptRestoreResult = 'exact' | 'nearest' | 'session-mismatch'

interface TranscriptViewportState {
  readonly contentWidth: number
  readonly rows: number
  readonly start: TranscriptCoordinate
  readonly hasOlder: boolean
  readonly hasNewer: boolean
}

interface TranscriptViewportLines {
  readonly lines: readonly string[]
  /** Synthetic rows inserted before the first logical transcript line. */
  readonly leadingPadding: number
}

interface TranscriptSearchIndex {
  readonly width: number
  readonly generation: number
  readonly lines: readonly string[]
  readonly spans: readonly {
    readonly blockKey: string
    readonly start: number
    readonly end: number
  }[]
}

/** Mutable pi-tui component backed only by the official conversation snapshot. */
export class Transcript implements Component, Focusable {
  /** Package-internal worker adapter: display rows only, no Session or persistence. */
  static prepareNativeRows(rows: NativePreparedRows, width: number, first: boolean): string[] {
    const transcript = new Transcript()
    try {
      transcript.setNativeMode(true)
      const rendered = transcript.renderBlock(first ? 0 : 1, width, {
        key: 'prepared', rows: [...rows], components: rows.map(row => transcript.component(row)),
        sourceToken: '', linesByWidth: new Map(), metadata: transcriptBlockMetadata(rows, false), dirty: false,
      })
      return rendered.lines.map((line, index) => {
        const projection = rendered.projections[index]
        return projection?.text ? truncateToWidth(line, projection.displayStartCell + visibleWidth(projection.text), '', false) : line
      })
    } finally { transcript.dispose() }
  }
  private blocks: readonly TranscriptBlock[] = []
  private readonly imageComponents = new Map<string, Component>()
  private readonly imageBlockOwners = new Map<string, Set<string>>()
  private readonly pendingImages = new Set<string>()
  private imageGeneration = 0
  private imageLoader: TranscriptImageLoader | undefined
  private snapshot: ConversationSnapshot | undefined
  private emptyMessage: string | undefined
  private sessionId: string | undefined
  private toolVisibility: ToolVisibility = 'collapsed'
  private reasoningVisible = false
  private workProcessMode: WorkProcessMode | undefined
  private readonly processTurns = new Map<number, WorkProcessTurnDisclosure>()
  private readonly processGroups = new Set<string>()
  private currentProcessControls: readonly WorkProcessControl[] = []
  private toolOutputLineLimit = DEFAULT_TUI_BEHAVIOR.toolOutputLineLimit
  private diffContextLines = DEFAULT_TUI_BEHAVIOR.diffContextLines
  private emptyState = true
  private hasMore = false
  private loadingOlder = false
  private scrollOffset = 0
  private viewportAnchor: TranscriptViewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
  private viewportState: TranscriptViewportState | undefined
  private outputTail: { key: string; source: StructuralToken } | undefined
  private unseenOutput = false
  private renderedLineCount = 0
  private turnAnchors: readonly number[] = []
  private turnCursor: TranscriptCoordinate | undefined
  private pulseFrame = 0
  private pulseTimer: ReturnType<typeof setInterval> | undefined
  private lastFullLines: readonly string[] = []
  private blockGeneration = 0
  private searchIndex: TranscriptSearchIndex | undefined
  private search: { input: Input; query: string; composing: boolean; matchIndex: number } | undefined
  private exampleCursor = 0
  private toolCursor = 0
  private toolFocus = false
  private readonly expandedTools = new Set<string>()
  private readonly collapsedTools = new Set<string>()
  private readonly expandedReasoning = new Set<string>()
  private readonly collapsedReasoning = new Set<string>()
  private readonly reasoningStates = new Map<string, boolean>()
  private readonly nodeCache = new Map<string, TranscriptBlock>()
  private readonly lineCache = new WeakMap<Component, { width: number; lines: readonly string[] }>()
  focused = false
  private readonly heightIndex = new HeightIndex()
  private scrollbarVisible: 'always' | 'hidden' = DEFAULT_TUI_BEHAVIOR.scrollbarVisibility
  private pendingOlderAnchor: TranscriptCoordinate | undefined
  private lastScrollbar: ScrollbarModel | undefined
  private readonly ownerCopy = new Map<string, {
    readonly text: string
    readonly lineStarts: readonly number[]
    readonly projections: readonly SelectionLineProjection[]
    readonly borderLines: readonly number[]
  }>()
  private lastViewportMaps: readonly ViewportCellMap[] = []
  private selection: TextSelection | undefined
  private readonly lineControls = new Map<string, readonly (TranscriptPointerControl | undefined)[]>()
  private lastPointerControls: readonly (TranscriptPointerControl & { readonly row: number })[] = []
  private fetchSignature = ''
  private fetchGeneration = 0
  private fetchViewport = ''
  private readonly fetchTargets = new Map<string, FetchTitleTarget>()
  private hoveredRegionId: string | undefined
  private emptyScrollPrimed = false
  private nativeMode = false
  private nativeTailEnabled = false
  private nativeHistoryPaused = false
  private nativeClosing = false
  private readonly nativeHistory = new NativeHistory()
  private readonly nativeCodeStreams = new Map<string, { offset: number; context: string; stream: import('./syntax-highlighter.ts').CodeStream }>()
  private readonly nativePreparations = new Map<string, { job: NativeMarkdownPreparation; token: NativeSourceToken; receipt?: NativeReceipt; preview?: string[] }>()
  private readonly nativeSourceTokens = new Map<string, NativeSourceToken>()
  private nativeSourceOrder: string[] = []
  private nativeNotices: string[] = []
  private readonly nativeRemoved = new Set<string>()
  private readonly nativePartCounts = new Map<string, number>()
  private readonly nativeSkipped = new Map<string, NativeSourceToken>()
  private nativeBlocks: readonly TranscriptBlock[] = []
  private readonly nativeProjection = new Map<string, TranscriptBlock[]>()
  private nativeCandidates = new Set<number>()
  private readonly nativeIndexes = new Map<string, number>()
  private nativeBatch: { lines: string[]; receipts: NativeReceipt[]; ends: number[]; offset: number; deferCommit?: boolean; complete?: () => void } | undefined
  private nativeBatchInFlight = false

  /** Experimental display-only path; not a Harness setting. */
  setNativeTailEnabled(enabled: boolean): void {
    this.nativeTailEnabled = enabled
    this.resetNativeHistory()
  }

  resetNativeHistory(): void {
    this.clearNativePreparations()
    this.nativeHistory.reset()
    this.nativeSourceOrder = []
    this.nativeNotices = []
    this.nativeRemoved.clear()
    this.nativePartCounts.clear()
    this.nativeCodeStreams.clear()
    this.nativeSkipped.clear()
    this.nativeBatch = undefined
    this.nativeBatchInFlight = false
    this.indexNativeCandidates()
  }

  pauseNativeHistory(paused: boolean): void { this.nativeHistoryPaused = paused }
  finishNativeHistory(): void { this.nativeClosing = true }
  cancelNativeReplay(): void {
    this.clearNativePreparations()
    // Cancellation is not a successful commit. Keep a separate display omission
    // set until explicit replay; newly changed/arriving nodes still render.
    for (const index of this.nativeCandidates) {
      const block = this.nativeBlocks[index]!
      if (!block.metadata.dynamic) this.nativeSkipped.set(block.key, this.nativeToken(block))
    }
    this.nativeBatch = undefined
    this.nativeBatchInFlight = false
    this.nativeHistory.discardPending()
    this.nativeHistoryPaused = false
    this.nativeCodeStreams.clear()
    this.indexNativeCandidates()
  }
  private clearNativePreparations(): void {
    for (const { job } of this.nativePreparations.values()) job.dispose()
    this.nativePreparations.clear()
  }
  /** Normal exit waits for asynchronous preparation before deciding the queue is empty. */
  async waitNativePreparation(): Promise<boolean> {
    const waiting = [...this.nativePreparations.values()].filter(({ job }) => !job.page())
    if (!waiting.length) return false
    await Promise.race(waiting.map(({ job }) => job.wait()))
    return true
  }
  nativeHistoryPending(): boolean {
    if (!this.nativeMode || this.nativeHistoryPaused) return false
    if (this.nativeNotices.length) return true
    if (this.emptyState && !this.nativeBatch) return false
    if (this.nativeBatch !== undefined) return true
    for (const index of this.nativeCandidates) if (!this.nativeBlocks[index]!.metadata.dynamic) return true
    return false
  }

  private nativeToken(block: TranscriptBlock): NativeSourceToken {
    if (this.nativeProjection.has(block.key)) return block.sourceToken
    return this.nativeSourceTokens.get(block.key) ?? block.sourceToken
  }

  private indexNativeCandidates(): void {
    if (!this.nativeTailEnabled) return
    this.nativeBlocks = this.blocks.flatMap(block => this.nativeProjection.get(block.key) ?? [block])
    this.nativeCandidates.clear()
    this.nativeIndexes.clear()
    for (const [index, block] of this.nativeBlocks.entries()) {
      internals.nativeSnapshotBlocksChecked++
      this.nativeIndexes.set(block.key, index)
      const token = this.nativeToken(block)
      const skipped = this.nativeSkipped.get(block.key)
      if (skipped !== undefined && sameStructuralToken(skipped, token)) continue
      if (!this.nativeHistory.isCommitted(block.key, token)) this.nativeCandidates.add(index)
    }
    for (const [key, state] of this.nativePreparations) {
      if (this.nativeIndexes.has(key)) continue
      state.job.dispose()
      this.nativePreparations.delete(key)
      this.nativeHistory.discard(key)
    }
  }

  /** One bounded output batch; receipts become committed only after sink success. */
  takeNativeHistoryBatch(): { lines: readonly string[]; acknowledge(): void } | undefined {
    const batch = this.nativeBatch
    if (!batch || this.nativeBatchInFlight) return undefined
    this.nativeBatchInFlight = true
    const lines = batch.lines.slice(batch.offset, batch.offset + 256)
    const offset = batch.offset
    let acknowledged = false
    return { lines, acknowledge: () => {
      if (acknowledged) return
      acknowledged = true
      for (let i = 0; i < batch.receipts.length; i++) {
        const start = i === 0 ? 0 : batch.ends[i - 1]!
        const delivered = Math.max(0, Math.min(offset + lines.length, batch.ends[i]!) - Math.max(offset, start))
        this.nativeHistory.deliver(batch.receipts[i]!, delivered)
      }
      if (this.nativeBatch !== batch) return
      batch.offset += lines.length
      this.nativeBatchInFlight = false
      if (batch.offset >= batch.lines.length) {
        for (const receipt of batch.deferCommit ? [] : batch.receipts) {
          this.nativeHistory.acknowledge(receipt)
          if (receipt.settled) this.nativeCodeStreams.delete(receipt.key)
          const index = this.nativeIndexes.get(receipt.key)
          const block = index === undefined ? undefined : this.nativeBlocks[index]
          if (block && this.nativeHistory.isCommitted(block.key, this.nativeToken(block))) this.nativeCandidates.delete(index!)
        }
        this.nativeBatch = undefined
        batch.complete?.()
      }
      this.requestRender()
    } }
  }

  private renderNativeTail(width: number): string[] {
    if (this.nativeHistoryPaused) return []
    const inset = width >= 12 ? 2 : 0
    const contentWidth = Math.max(1, width - inset * 2)
    const present = (lines: readonly string[]): string[] => lines.map(line => line === '' ? '' : ' '.repeat(inset) + line)
    const renderWhole = (index: number, block: TranscriptBlock): string[] => {
      const rendered = this.renderBlock(index, contentWidth, block)
      return present(rendered.lines.map((line, row) => {
        const projection = rendered.projections[row]
        return projection?.text ? truncateToWidth(line, projection.displayStartCell + visibleWidth(projection.text), '', false) : line
      }))
    }
    const tail: string[] = []
    const history: string[] = this.nativeBatch === undefined ? this.nativeNotices.splice(0, 256).flatMap(line => wrapTextWithAnsi(line, width)) : []
    const receipts: NativeReceipt[] = []
    const ends: number[] = []
    let canCommit = this.nativeBatch === undefined
    let historyBudgetReached = this.nativeBatch !== undefined
    for (const index of this.nativeCandidates) {
      const block = this.nativeBlocks[index]!
      let dynamic = block.metadata.dynamic && !this.nativeClosing
      const pending = this.nativeHistory.pendingFor(block.key)
      const only = block.rows.length === 1 && block.rows[0]?.format === 'markdown' ? block.rows[0] : undefined
      const preparedRow = block.rows.length === 1 && ['markdown', 'plain', 'code'].includes(block.rows[0]!.format)
        ? block.rows[0] as NativePreparedRow : undefined
      const largeMixed = preparedRow === undefined && block.rows.reduce((size, row) => size + ('text' in row ? row.text.length : 0), 0) > NATIVE_MARKDOWN_THRESHOLD
      let source = preparedRow?.text
      const fence = only === undefined ? undefined : fencedCodeRange(only.text)
      // Keep the incremental top-level code path unless it contains a huge
      // indivisible line or a sizeable complex suffix outside the fence.
      let longLine = false
      if (source && source.length > NATIVE_MARKDOWN_THRESHOLD && fence) {
        for (let start = 0; start < source.length;) {
          const end = source.indexOf('\n', start)
          if ((end < 0 ? source.length : end) - start > 8192) { longLine = true; break }
          if (end < 0) break
          start = end + 1
        }
      }
      if (largeMixed || this.nativePreparations.get(block.key)?.receipt
        || (source !== undefined && source.length > NATIVE_MARKDOWN_THRESHOLD && (!fence || longLine || source.length - (fence.closeEnd ?? source.length) > 8192))) {
        if (this.nativeBatch || history.length || receipts.length) break
        const revision = canvasStyleRevision()
        const tailRows = dynamic ? Math.max(1, Math.min(256, this.viewportRows())) : undefined
        let state = this.nativePreparations.get(block.key)
        let preview = state?.preview
        if (state?.receipt) dynamic = false
        // Finish in-flight work before coalescing to the latest source; a stream
        // of notifications must not endlessly restart parsing. Only an exact
        // current source may become committed history.
        if (state && (state.job.width !== contentWidth || state.job.revision !== revision || state.job.tailRows !== tailRows
          || (!sameStructuralToken(state.token, this.nativeToken(block)) && state.job.page() !== undefined))) {
          if (!state.receipt) {
            if (dynamic && state.job.width === contentWidth && state.job.revision === revision) preview = state.job.page()?.lines ?? state.preview
            else preview = undefined
            state.job.dispose(); this.nativePreparations.delete(block.key); state = undefined
          }
        }
        if (!state) {
          state = { job: new NativeMarkdownPreparation(source ?? '', contentWidth, revision, tailRows, this.requestRender, this.nativeMarkdownWorkerFactory, preparedRow, largeMixed ? block.rows : undefined, index === 0), token: this.nativeToken(block) }
          if (preview && dynamic) state.preview = preview
          this.nativePreparations.set(block.key, state)
        }
        const page = state.job.page()
        if (!page) {
          if (state.preview && dynamic) tail.push(...present(state.preview))
          else tail.push(color.muted(ui('正在准备长段内容…', 'Preparing long content…')))
          canCommit = false
          if (!dynamic) break
          continue
        }
        if (dynamic) {
          tail.push(...present(page.lines))
          canCommit = false
          continue
        }
        if (!canCommit) continue
        const token = this.nativeToken(block)
        if (!state.receipt) {
          const previous = this.nativeHistory.get(block.key)
          if (previous || this.nativeHistory.deliveredFor(block.key) || this.nativeSkipped.has(block.key)) history.push(color.muted(ui(
            `── 更新 · ${escapeTerminalText(block.key)} ──`, `── Update · ${escapeTerminalText(block.key)} ──`)))
          if (index > 0 && preparedRow?.gapBefore) history.push('')
          state.receipt = this.nativeHistory.reserve(block.key, token, 0, source?.length ?? 0, source, true)
        }
        const deliveredLines = state.job.width === contentWidth ? page.lines
          : page.lines.flatMap(line => wrapTextWithAnsi(line, contentWidth))
        history.push(...present(deliveredLines))
        const prepared = state
        this.nativeBatch = { lines: [...history], receipts: [prepared.receipt!], ends: [history.length], offset: 0,
          deferCommit: !page.done,
          complete: () => {
            if (page.done) { prepared.job.dispose(); this.nativePreparations.delete(block.key) }
            else prepared.job.advance()
          } }
        internals.nativeHistoryLinesPrepared += history.length
        // Already installed a bounded page; do not replace it below.
        history.length = 0
        break
      }
      source = only?.text
      if (pending?.settled || (this.nativeBatch && !dynamic)) continue
      if (historyBudgetReached && !dynamic) continue
      internals.nativeTailBlocksVisited++
      const token = this.nativeToken(block)
      const previous = pending ?? this.nativeHistory.get(block.key)
      const prefixMatches = previous?.source !== undefined && source !== undefined && source.startsWith(previous.source)
      const from = prefixMatches ? previous.to : 0
      const correction = (previous !== undefined && !prefixMatches) || this.nativeSkipped.has(block.key)
        || (pending === undefined && this.nativeHistory.deliveredFor(block.key) !== undefined)
      const text = only?.text.slice(from)
      // The legacy partial placeholder has no durable node identity. Wait for
      // its authoritative node rather than guessing a cross-key deduplication.
      const stable = (block.key === '__partial__' && dynamic) || text === undefined ? 0 : !dynamic ? text.length
        : fence && from < (fence.closeEnd ?? Number.POSITIVE_INFINITY) ? Math.max(0, fence.stableEnd - from)
        : stableParagraphEnd(text)
      const stableTo = from + stable
      // A code block is prepared in source-line batches, not fully highlighted
      // before the first 256-row output page can be delivered.
      let to = stableTo
      if (fence && from < fence.bodyEnd) {
        let boundary = Math.max(from, fence.bodyStart)
        for (let count = 0; count < 128 && boundary < stableTo; count++) {
          const next = source!.indexOf('\n', boundary)
          if (next < 0 || next >= stableTo) { boundary = stableTo; break }
          boundary = next + 1
        }
        to = Math.min(to, boundary)
      }
      const renderText = (value: string): string[] => {
        const lines = new Markdown(escapeTerminalText(value), 0, 0, markdownTheme).renderUnpadded(contentWidth)
        return present(lines)
      }
      const renderRange = (start: number, end: number, commitCode = false): string[] => {
        if (!source || !fence) return renderText(source?.slice(start, end) ?? '')
        const lines: string[] = []
        const bodyEnd = Math.min(end, fence.bodyEnd)
        const bodyFrom = Math.max(start, fence.bodyStart)
        if (bodyEnd > bodyFrom) {
          const context = `${canvasStyleRevision()}:${fence.language}:${fence.bodyStart}`
          let prepared = this.nativeCodeStreams.get(block.key)
          if (!prepared || prepared.context !== context || prepared.offset > bodyFrom || (correction && start === from)) {
            prepared = { offset: fence.bodyStart, context, stream: createCodeStream(fence.language) }
            this.nativeCodeStreams.set(block.key, prepared)
          }
          if (prepared.offset < bodyFrom) {
            // Source revision/theme reconstruction is explicit one-off work.
            prepared.stream.append(escapeTerminalText(source.slice(prepared.offset, bodyFrom)).replace(/\t/gu, '   '))
            prepared.offset = bodyFrom
          }
          const code = escapeTerminalText(source.slice(bodyFrom, bodyEnd)).replace(/\t/gu, '   ')
          const complete = commitCode && code.endsWith('\n')
          const highlighted = complete ? prepared.stream.append(code) : prepared.stream.preview(code)
          if (complete) prepared.offset = bodyEnd
          const indent = markdownTheme.codeBlockIndent ?? '  '
          const codeWidth = Math.max(1, contentWidth - visibleWidth(indent))
          for (const line of highlighted) {
            for (const wrapped of wrapTextWithAnsi(line, codeWidth)) {
              lines.push(indent + markdownTheme.codeBlock(wrapped))
            }
          }
        }
        const result = present(lines)
        if (fence.closeEnd !== undefined && end > fence.closeEnd) {
          if (start < fence.closeEnd) result.push('')
          result.push(...renderText(source.slice(Math.max(start, fence.closeEnd), end)))
        }
        return result
      }
      if (canCommit && (!dynamic || stable > 0)) {
        if (correction) history.push(...wrapTextWithAnsi(color.muted(ui(`── 更新 · ${escapeTerminalText(block.key)} ──`, `── Update · ${escapeTerminalText(block.key)} ──`)), width))
        if (source !== undefined) {
          if (from === 0 && index > 0 && only?.gapBefore) history.push('')
          history.push(...renderRange(from, to, true))
          if (dynamic && !fence) history.push('')
        } else history.push(...renderWhole(index, block))
        receipts.push(this.nativeHistory.reserve(block.key, token, from, to,
          source?.slice(0, to), !dynamic && to === stableTo))
        ends.push(history.length)
        if (source !== undefined && to === stableTo && stableTo < source.length) tail.push(...renderRange(stableTo, source.length))
        if (dynamic || to < stableTo || history.length >= 256) canCommit = false
        if (to < stableTo || history.length >= 256) historyBudgetReached = true
      } else {
        canCommit = false
        if (source !== undefined && from > 0) {
          if (!fence || from >= fence.stableEnd) tail.push(...renderRange(from, source.length))
        }
        else tail.push(...renderWhole(index, block))
      }
    }
    if (receipts.length || history.length) {
      internals.nativeHistoryLinesPrepared += history.length
      this.nativeBatch = { lines: history, receipts, ends, offset: 0 }
    }
    this.scrollOffset = 0
    this.lastScrollbar = undefined
    this.lastViewportMaps = []
    this.lastPointerControls = []
    return tail
  }
  private readonly nativeFrozenBlocks = new Map<string, TranscriptBlockLines>()
  private readonly safeRenderedLines = new StringTransformCache(escapeTerminalText)
  private readonly nativeInsetLines = new WeakMap<TranscriptBlockLines, { inset: number; lines: string[] }>()

  /**
   * @param viewportRows - current terminal-dependent transcript height.
   * @param requestRender - schedule a TUI frame after local presentation state changes.
   * @param requestOlder - ask Harness for the preceding durable history page.
   */
  constructor(
    private readonly viewportRows: () => number = () => Number.POSITIVE_INFINITY,
    private readonly requestRender: () => void = () => undefined,
    private readonly requestOlder: () => void = () => undefined,
    private readonly welcome?: TranscriptWelcomeRenderer,
    private readonly nativeMarkdownWorkerFactory?: NativeMarkdownWorkerFactory,
  ) {}

  /** Use terminal-native scrollback and freeze committed blocks once printed. */
  setNativeMode(enabled: boolean): void {
    if (this.nativeMode === enabled) return
    if (!enabled) {
      if (this.nativeBatch?.receipts.some(receipt => this.nativePreparations.has(receipt.key))) {
        this.nativeBatch = undefined
        this.nativeBatchInFlight = false
      }
      for (const key of this.nativePreparations.keys()) this.nativeHistory.discard(key)
      this.clearNativePreparations()
    }
    this.nativeMode = enabled
    this.unseenOutput = false
    this.viewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
    this.scrollOffset = 0
    this.requestRender()
  }

  isNativeMode(): boolean { return this.nativeMode }

  /**
   * Cycle folded → expanded → hidden without mutating the Harness log.
   * @returns the newly active tool visibility.
   */
  cycleToolVisibility(): ToolVisibility {
    this.toolVisibility = this.toolVisibility === 'collapsed'
      ? 'expanded'
      : this.toolVisibility === 'expanded' ? 'hidden' : 'collapsed'
    return this.toolVisibility
  }

  /**
   * Toggle reasoning presentation without changing model request parameters.
   * @returns whether reasoning is now visible.
   */
  toggleReasoning(): boolean {
    this.reasoningVisible = !this.reasoningVisible
    return this.reasoningVisible
  }

  /**
   * Restore the Settings-owned startup presentation without mutating the Harness log.
   * @param tools - default tool-card shape.
   * @param reasoning - whether reasoning blocks are visible at session open.
   */
  applyPresentationDefaults(
    tools: ToolVisibility,
    reasoning: boolean,
    toolOutputLineLimit = DEFAULT_TUI_BEHAVIOR.toolOutputLineLimit,
    diffContextLines = DEFAULT_TUI_BEHAVIOR.diffContextLines,
    workProcessMode?: WorkProcessMode,
  ): void {
    const nextMode = normalizeWorkProcessMode(workProcessMode)
    if (nextMode !== this.workProcessMode && this.nativeTailEnabled) this.resetNativeHistory()
    this.workProcessMode = nextMode
    this.toolVisibility = tools
    this.reasoningVisible = reasoning
    this.toolOutputLineLimit = toolOutputLineLimit
    this.diffContextLines = diffContextLines
  }

  /** Follow new transcript output after the user submits from a historical viewport. */
  followLatest(): void {
    this.unseenOutput = false
    this.turnCursor = undefined
    this.scrollOffset = 0
    this.pendingOlderAnchor = undefined
    this.viewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
    this.requestRender()
  }

  /** Whether the viewport is pinned to the latest output. */
  isFollowingLatest(): boolean {
    return this.viewportAnchor.followLatest
  }

  /** Presented in the layout gap, outside copyable and searchable transcript rows. */
  jumpToLatestHint(width: number): string | undefined {
    if (this.nativeMode || !this.unseenOutput || this.isFollowingLatest() || !this.viewportState?.hasNewer) return undefined
    const label = ui('↓ 跳转到最新内容', '↓ Jump to latest')
    const text = visibleWidth(label) <= width ? label : '↓'
    return this.hoveredRegionId === 'transcript:jump-latest' ? interaction.hover(text) : color.accent(text)
  }

  /** Freeze semantic presentation state without retaining rendered rows. */
  snapshotPresentation(): TranscriptPresentationSnapshot {
    return {
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      viewportAnchor: { ...this.viewportAnchor },
      scrollOffset: this.scrollOffset,
      ...(this.turnCursor === undefined ? {} : { turnCursor: { ...this.turnCursor } }),
      ...(this.selection === undefined
        ? {}
        : { selection: { ...this.selection, anchor: { ...this.selection.anchor }, focus: { ...this.selection.focus } } }),
      toolFocus: this.toolFocus,
      ...(this.toolFocus ? { focusedTool: this.toolKeys()[this.toolCursor] } : {}),
      expandedTools: [...this.expandedTools],
      collapsedTools: [...this.collapsedTools],
      expandedReasoning: [...this.expandedReasoning],
      collapsedReasoning: [...this.collapsedReasoning],
      processTurns: [...this.processTurns.values()],
      processGroups: [...this.processGroups],
    }
  }

  /** Restore a frozen parent view against the latest parent node set. */
  restorePresentation(snapshot: TranscriptPresentationSnapshot): TranscriptRestoreResult {
    if (snapshot.sessionId !== undefined && this.sessionId !== snapshot.sessionId) return 'session-mismatch'
    this.expandedTools.clear()
    this.collapsedTools.clear()
    this.expandedReasoning.clear()
    this.collapsedReasoning.clear()
    for (const key of snapshot.expandedTools) this.expandedTools.add(key)
    for (const key of snapshot.collapsedTools) this.collapsedTools.add(key)
    for (const key of snapshot.expandedReasoning) this.expandedReasoning.add(key)
    for (const key of snapshot.collapsedReasoning) this.collapsedReasoning.add(key)
    this.processTurns.clear(); this.processGroups.clear()
    for (const value of snapshot.processTurns ?? []) this.processTurns.set(value.turn, value)
    for (const key of snapshot.processGroups ?? []) this.processGroups.add(key)
    const keys = this.blocks.map(block => block.key)
    const exact = snapshot.viewportAnchor.blockKey === '' || keys.includes(snapshot.viewportAnchor.blockKey)
    this.viewportAnchor = exact
      ? { ...snapshot.viewportAnchor }
      : this.blocks[0] === undefined
        ? { blockKey: '', lineOffset: 0, followLatest: true }
        : { blockKey: this.blocks[0].key, lineOffset: 0, followLatest: false }
    this.scrollOffset = exact ? snapshot.scrollOffset : Math.max(1, snapshot.scrollOffset)
    this.turnCursor = snapshot.turnCursor !== undefined && keys.includes(snapshot.turnCursor.blockKey)
      ? { ...snapshot.turnCursor }
      : undefined
    this.selection = snapshot.selection === undefined
      ? undefined
      : selectionClearedForOwner(snapshot.selection, new Set(keys))
    this.toolFocus = snapshot.toolFocus
    const focusedIndex = snapshot.focusedTool === undefined
      ? -1
      : this.toolKeys().indexOf(snapshot.focusedTool)
    if (focusedIndex >= 0) this.toolCursor = focusedIndex
    this.requestRender()
    return exact ? 'exact' : 'nearest'
  }

  /** Apply the Settings-owned scrollbar chrome without changing viewport coordinates. */
  setScrollbarVisibility(visibility: 'always' | 'hidden'): void {
    this.scrollbarVisible = visibility
    this.requestRender()
  }

  /**
   * Detach follow, keep `anchor` as the visible start, and request one older page.
   * Home, wheel, scrollbar track/end-cap, and later thumb/edge-scroll share this path.
   */
  requestOlderFromStart(anchor?: TranscriptCoordinate): boolean {
    if (!this.hasMore || this.loadingOlder) return false
    const start = anchor
      ?? this.pendingOlderAnchor
      ?? this.viewportState?.start
      ?? (this.viewportAnchor.blockKey === '' ? undefined : this.viewportAnchor)
    if (start !== undefined && start.blockKey !== '') {
      this.pendingOlderAnchor = { blockKey: start.blockKey, lineOffset: start.lineOffset }
      this.viewportAnchor = { ...this.pendingOlderAnchor, followLatest: false }
    } else {
      this.viewportAnchor = { ...this.viewportAnchor, followLatest: false }
    }
    this.requestOlder()
    this.requestRender()
    return true
  }

  /** Jump within the loaded/estimated height range. Unknown history never targets fake unloaded offsets. */
  scrollToEstimatedOffset(offset: number): boolean {
    const at = this.heightIndex.atOffset(offset)
    if (at === undefined) return false
    const atStart = this.blocks[0]?.key === at.key && at.lineOffset === 0
    if (atStart && this.hasMore && offset <= 0) {
      return this.requestOlderFromStart({ blockKey: at.key, lineOffset: at.lineOffset })
    }
    this.viewportAnchor = { blockKey: at.key, lineOffset: at.lineOffset, followLatest: false }
    this.scrollOffset = Math.max(1, this.scrollOffset)
    this.requestRender()
    return true
  }

  /** Last scrollbar geometry derived from the same viewport snapshot as Home/wheel. */
  scrollbar(): ScrollbarModel | undefined {
    return this.lastScrollbar
  }

  /** Hit regions for the resident scrollbar column, in transcript-local coordinates. */
  scrollbarHitRegions(origin: CellRect): HitRegion[] {
    if (this.lastScrollbar === undefined || this.emptyState) return []
    if (this.scrollbarVisible === 'hidden' || origin.width < SCROLLBAR_MIN_WIDTH) return []
    return scrollbarHitRegions(origin, this.lastScrollbar)
  }

  /** Visible tool titles and empty-session examples from the last viewport. */
  controlHitRegions(origin: CellRect, fetchPorts?: FetchTitlePorts): HitRegion[] {
    const inset = origin.width >= SCROLLBAR_MIN_WIDTH ? 2 : 0
    const bar = this.showsScrollbar(origin.width) ? 1 : 0
    const width = Math.max(1, origin.width - inset - bar)
    const signature = JSON.stringify([this.sessionId, this.viewportState?.start, width, origin, this.lastPointerControls.map(control => [control.row, control.id,
      control.fetch === undefined ? undefined : [control.fetch.title, control.fetch.cells]])])
    if (signature !== this.fetchSignature) { this.fetchSignature = signature; this.fetchGeneration++ }
    this.fetchViewport = JSON.stringify(this.viewportState?.start)
    this.fetchTargets.clear()
    return this.lastPointerControls.flatMap((control): HitRegion[] => {
      const base: HitRegion = {
      id: `transcript:${control.kind}:${control.id}`,
      rect: { col: origin.col + inset, row: origin.row + control.row, width, height: 1 },
      zIndex: 11,
      role: control.kind === 'example' ? 'option' : 'button',
      enabled: true,
      activation: control.kind === 'example' ? 'arm' : 'direct',
      hover: 'highlight',
      action: {
        kind: 'transcript',
        command: control.kind === 'tool'
          ? 'toggle'
          : control.kind === 'reasoning' ? 'toggle-reasoning' : control.kind === 'process' ? 'toggle-process' : 'example',
        targetKey: control.id,
      },
      }
      if (control.fetch === undefined) return [base]
      const layout = fetchTitleLayout({ title: control.fetch.title.title, presentations: control.fetch.title.presentations,
        safeUrl: safeArtifactUrl, renderedLine: control.fetch.renderedLine, titleCells: control.fetch.cells,
        rect: base.rect, expanded: control.fetch.title.expanded, targetKey: control.id,
        scopeId: this.sessionId ?? '', generation: this.fetchGeneration })
      if (layout.link === undefined) return [base]
      const target = layout.link.target
      this.fetchTargets.set(control.id, target)
      const enabled = fetchPorts !== undefined && fetchTitleActionReason(target, 'open', fetchPorts, target) === undefined
      return [...layout.toggles.map((rect, index) => ({ ...base, id: `${base.id}:toggle:${control.fetch!.cells.sourceStart}:${index}`, rect })),
        { ...base, id: `transcript:fetch:${control.id}:${control.fetch.cells.sourceStart}`, rect: layout.link.rect,
          role: 'link', enabled: true, activation: enabled ? 'direct' : 'none',
          action: { kind: 'transcript', command: 'fetch-title', targetKey: control.id } }]
    })
  }

  /** Current resident presenter target; no captured href survives a changed viewport. */
  fetchTitleTarget(key: string): FetchTitleTarget | undefined {
    // Native scrollback is terminal-owned; expose only explicit tool focus, never invented mouse cells.
    if (this.nativeMode && this.toolFocus && this.toolKeys()[this.toolCursor] === key) {
      const title = this.blocks.flatMap(block => block.rows).find(row => row.toolKey === key)?.fetchTitle
      const url = title === undefined ? undefined : fetchTitleUrl(title.title, title.presentations, safeArtifactUrl)
      return url === undefined || this.sessionId === undefined ? undefined : {
        ...url, targetKey: key, scopeId: this.sessionId, generation: 1_000_000_000 + this.blockGeneration,
      }
    }
    return this.fetchViewport === JSON.stringify(this.viewportState?.start)
      && this.lastPointerControls.some(control => control.id === key && control.fetch !== undefined) ? this.fetchTargets.get(key) : undefined
  }

  focusedFetchTitleTarget(): FetchTitleTarget | undefined {
    return this.toolFocus ? this.fetchTitleTarget(this.toolKeys()[this.toolCursor] ?? '') : undefined
  }

  /** Set a visual-only transcript target hover without changing keyboard focus or card state. */
  setHoveredRegion(id?: string): boolean {
    const next = id?.startsWith('transcript:') === true ? id : undefined
    if (this.hoveredRegionId === next) return false
    this.hoveredRegionId = next
    return true
  }

  /**
   * Focus an empty-session example using the existing cursor path.
   * @param id - EMPTY_SESSION_EXAMPLES id.
   */
  focusExample(id: string): boolean {
    void id
    return false
  }

  /**
   * Focus a tool card and toggle it through the existing expand path.
   * @param key - tool-card identity.
   */
  pointerToggleTool(key: string): TranscriptFocusAction | undefined {
    const keys = this.toolKeys()
    const index = keys.indexOf(key)
    if (index < 0 || this.snapshot === undefined) return undefined
    this.toolCursor = index
    this.toolFocus = true
    this.toggleToolCard(key)
    this.update(this.snapshot, this.imageLoader)
    this.requestRender()
    return { kind: 'tool', key }
  }

  /** Toggle one visible reasoning region without mutating the Session log. */
  pointerToggleReasoning(key: string): boolean {
    if (!this.reasoningStates.has(key) || this.snapshot === undefined) return false
    if (this.reasoningStates.get(key) === true) {
      this.expandedReasoning.delete(key)
      this.collapsedReasoning.add(key)
    } else {
      this.collapsedReasoning.delete(key)
      this.expandedReasoning.add(key)
    }
    this.update(this.snapshot, this.imageLoader)
    this.requestRender()
    return true
  }

  processControls(): readonly WorkProcessControl[] { return this.currentProcessControls }
  toggleProcess(id: string): boolean {
    const control = this.currentProcessControls.find(value => value.id === id)
    if (control === undefined || this.snapshot === undefined) return false
    if (control.kind === 'turn') {
      const turn = Number(id.slice('turn:'.length))
      const evidence = nativeProcessSnapshot(this.snapshot.chat)?.evidence.get(turn)
      if (evidence?.spec === undefined) return false
      if (control.open) this.processTurns.delete(turn)
      else this.processTurns.set(turn, { turn, answerStep: evidence.spec.answerStep ?? 0 })
    } else {
      const key = id.slice('group:'.length)
      if (control.open) this.processGroups.delete(key)
      else this.processGroups.add(key)
    }
    if (this.nativeTailEnabled) this.resetNativeHistory()
    this.update(this.snapshot, this.imageLoader)
    this.requestRender()
    return true
  }

  /** Track/end-cap click. A thumb press without movement does not jump. */
  handleScrollbarClick(region: HitRegion, point: { readonly col: number; readonly row: number }, origin: CellRect): boolean {
    if (region.role !== 'scrollbar' || region.action.kind !== 'transcript') return false
    const command = region.action.command
    if (command === 'drag-thumb') return false
    const localRow = point.row - origin.row
    if (command === 'page-older' || (localRow <= 0 && this.hasMore)) {
      return this.requestOlderFromStart(this.viewportState?.start)
    }
    if (this.lastScrollbar === undefined) return false
    return this.scrollToEstimatedOffset(offsetForTrackRow(this.lastScrollbar, localRow))
  }

  /** Thumb drag uses the same height-index snapshot as Home/wheel. */
  dragThumb(localRow: number, grabOffset: number): boolean {
    if (this.lastScrollbar === undefined) return false
    const row = localRow - grabOffset
    if (row <= 0 && this.hasMore) this.requestOlderFromStart(this.viewportState?.start)
    return this.scrollToEstimatedOffset(offsetForTrackRow(this.lastScrollbar, Math.max(0, row)))
  }

  setSelection(selection: TextSelection | undefined): void {
    this.selection = selection
  }

  currentSelection(): TextSelection | undefined {
    return this.selection
  }

  viewportMaps(): readonly ViewportCellMap[] {
    return this.lastViewportMaps
  }

  hitAnchor(
    col: number,
    row: number,
    width: number,
    affinity: SelectionAnchor['affinity'] = 'before',
  ): SelectionAnchor | undefined {
    const inset = width >= 12 ? 2 : 0
    if (this.showsScrollbar(width) && col >= width - 1) return undefined
    const map = this.lastViewportMaps.find(candidate => candidate.row === row)
    if (map === undefined) return undefined
    return anchorAtCell(map, col - inset, affinity)
  }

  /** Resolve the nearest selectable cell on the visible edge during auto-scroll. */
  hitViewportEdgeAnchor(
    col: number,
    width: number,
    edge: 'older' | 'newer',
    affinity: SelectionAnchor['affinity'] = 'before',
  ): SelectionAnchor | undefined {
    const maps = [...this.lastViewportMaps].sort((left, right) => left.row - right.row)
    const map = edge === 'older'
      ? maps.find(candidate => candidate.cellOffsets.some(offset => offset !== undefined))
      : maps.findLast(candidate => candidate.cellOffsets.some(offset => offset !== undefined))
    if (map === undefined) return undefined
    const inset = width >= 12 ? 2 : 0
    const localCol = Math.max(0, Math.min(col - inset, map.cellOffsets.length - 1))
    return anchorAtCell(map, localCol, affinity)
  }

  /** Compare two durable transcript anchors independently of viewport coordinates. */
  selectionRunsForward(anchor: SelectionAnchor, focus: SelectionAnchor): boolean {
    return compareAnchors(anchor, focus, this.blocks.map(block => block.key)) <= 0
  }

  /** Whether a durable pointer anchor still belongs to the current transcript. */
  containsSelectionAnchor(anchor: SelectionAnchor): boolean {
    return anchor.surface === 'transcript' && this.blocks.some(block => block.key === anchor.ownerKey)
  }

  copySelectionText(): string {
    if (this.selection === undefined) return ''
    const keys = new Set(this.blocks.map(block => block.key))
    const selection = selectionClearedForOwner(this.selection, keys)
    if (selection === undefined) return ''
    const owners = this.blocks.flatMap(block => {
      const copy = this.ownerCopy.get(block.key)
      return copy === undefined ? [] : [{ key: block.key, text: copy.text }]
    })
    return extractSelectedText(selection, owners)
  }

  clearSelection(): void {
    this.selection = undefined
  }

  applyPointerSelection(
    anchor: SelectionAnchor,
    focus: SelectionAnchor,
    granularity: TextSelection['granularity'],
  ): void {
    if (anchor.surface !== focus.surface) return
    let next: TextSelection = { anchor, focus, granularity }
    if (granularity !== 'character') {
      const text = this.ownerCopy.get(focus.ownerKey)?.text ?? ''
      next = expandSelection(next, text, granularity)
    }
    this.selection = next
    this.requestRender()
  }

  /**
   * Report whether the transcript is showing non-durable empty-session guidance.
   * @returns true while the conversation has no visible durable content.
   */
  isEmptyState(): boolean {
    return this.emptyState
  }

  /**
   * Replace the transcript with non-durable empty-selection guidance.
   * @param message - guidance rendered when no Session is active.
   */
  empty(message?: string): void {
    this.imageGeneration += 1
    this.imageLoader = undefined
    this.snapshot = undefined
    this.emptyMessage = message
    this.unseenOutput = false
    this.outputTail = undefined
    this.sessionId = undefined
    this.pendingImages.clear()
    this.imageComponents.clear()
    this.imageBlockOwners.clear()
    this.nativeFrozenBlocks.clear()
    this.safeRenderedLines.clear()
    this.nodeCache.clear()
    this.search = undefined
    this.searchIndex = undefined
    this.lastFullLines = []
    this.viewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
    this.viewportState = undefined
    this.emptyState = true
    this.hasMore = false
    this.loadingOlder = false
    this.pendingOlderAnchor = undefined
    this.lastScrollbar = undefined
    this.heightIndex.clear()
    this.ownerCopy.clear()
    this.lineControls.clear()
    this.lastViewportMaps = []
    this.lastPointerControls = []
    this.reasoningStates.clear()
    this.selection = undefined
    this.emptyScrollPrimed = false
    this.syncHeightIndexCounters()
    this.replace(this.emptySessionRows())
  }

  private emptyCopy(): string {
    return this.emptyMessage === undefined
      ? ui('在下方输入消息，或用 /help 查看命令。', 'Enter a message below, or use /help to view commands.')
      : translateUiText(this.emptyMessage)
  }

  /**
   * Replace the rendered snapshot after a Harness observable notification.
   * @param snapshot - authoritative Session conversation projection.
   * @param imageLoader - authenticated reader for references in this Session.
   */
  update(snapshot: ConversationSnapshot, imageLoader?: TranscriptImageLoader): void {
    this.fetchTargets.clear()
    this.snapshot = snapshot
    const sessionId = String(snapshot.sessionId)
    if (sessionId !== this.sessionId) {
      this.unseenOutput = false
      this.outputTail = undefined
      this.nativeSourceTokens.clear()
      this.nativeProjection.clear()
      this.resetNativeHistory()
      this.imageGeneration += 1
      this.pendingImages.clear()
      this.imageComponents.clear()
      this.imageBlockOwners.clear()
      this.sessionId = sessionId
      this.expandedTools.clear()
      this.collapsedTools.clear()
      this.expandedReasoning.clear()
      this.collapsedReasoning.clear()
      this.reasoningStates.clear()
      this.processTurns.clear(); this.processGroups.clear(); this.currentProcessControls = []
      this.toolCursor = 0
      this.nodeCache.clear()
      this.viewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
      this.viewportState = undefined
      this.search = undefined
      this.searchIndex = undefined
      this.lastFullLines = []
      this.pendingOlderAnchor = undefined
      this.lastScrollbar = undefined
      this.heightIndex.clear()
      this.ownerCopy.clear()
      this.lastViewportMaps = []
      this.selection = undefined
      this.emptyScrollPrimed = false
      this.nativeFrozenBlocks.clear()
      this.safeRenderedLines.clear()
      this.syncHeightIndexCounters()
    }
    this.imageLoader = imageLoader
    this.blockGeneration += 1
    if (this.search === undefined) this.searchIndex = undefined
    this.hasMore = snapshot.hasMore
    this.loadingOlder = snapshot.loadingOlder
    const policy = this.workProcessMode === undefined ? undefined : workProcessPolicy(this.workProcessMode)
    const preferences: TranscriptPreferences = {
      tools: this.toolVisibility,
      programCallsOpen: policy?.programCallsOpen ?? false,
      reasoning: this.reasoningVisible,
      toolOutputLineLimit: this.toolOutputLineLimit,
      diffContextLines: this.diffContextLines,
      expandedTools: this.expandedTools,
      collapsedTools: this.collapsedTools,
      expandedReasoning: this.expandedReasoning,
      collapsedReasoning: this.collapsedReasoning,
      ...(this.toolFocus ? { focusedTool: this.toolKeys()[this.toolCursor] } : {}),
    }
    const visibleNodes = snapshot.chat.order.flatMap((key) => {
      const node = snapshot.chat.nodes.get(key)
      const step = node?.kind === 'assistant-step' ? assistantStepData(node.data) : undefined
      const partial = snapshot.partial
      if (node !== undefined && step !== undefined && partial !== null
        && step.turn === partial.turn && step.step === partial.step && step.status === 'running') {
        return [{ ...node, visibility: 'visible' as const, data: { ...step, blocks: partial.blocks } }]
      }
      return node === undefined || node.visibility !== 'visible' ? [] : [node]
    })
    const process = workProcessLayout(visibleNodes, nativeProcessSnapshot(snapshot.chat), policy,
      this.processTurns, this.processGroups, this.search !== undefined)
    this.currentProcessControls = process.controls
    if (this.nativeTailEnabled) {
      const order = visibleNodes.map(node => node.key)
      const current = new Set(order)
      const previous = new Set(this.nativeSourceOrder)
      const removed = this.nativeSourceOrder.filter(key => !current.has(key))
      const oldCommon = this.nativeSourceOrder.filter(key => current.has(key))
      const newCommon = order.filter(key => previous.has(key))
      if (!this.nativeHistoryPaused) {
        for (const key of removed) this.nativeNotices.push(color.muted(ui(
          `── 来源已移除或隐藏 · ${escapeTerminalText(key)}；/transcript replay 查看当前历史 ──`,
          `── Source removed or hidden · ${escapeTerminalText(key)}; /transcript replay for current history ──`)))
        if (oldCommon.some((key, index) => key !== newCommon[index])) this.nativeNotices.push(color.muted(ui(
          '── 历史顺序已更新；/transcript replay 查看当前顺序 ──',
          '── History order updated; /transcript replay for current order ──')))
        for (const node of visibleNodes) {
          const count = assistantStepData(node.data)?.blocks.length ?? 0
          if (this.nativeRemoved.has(node.key) || count < (this.nativePartCounts.get(node.key) ?? 0)) this.nativeNotices.push(color.muted(ui(
            `── 来源结构已更新 · ${escapeTerminalText(node.key)}；/transcript replay 查看当前内容 ──`,
            `── Source structure updated · ${escapeTerminalText(node.key)}; /transcript replay for current content ──`)))
        }
      }
      for (const key of removed) { this.nativeSourceTokens.delete(key); this.nativeProjection.delete(key); this.nativeRemoved.add(key); this.nativePartCounts.delete(key) }
      for (const node of visibleNodes) {
        this.nativeRemoved.delete(node.key)
        this.nativePartCounts.set(node.key, assistantStepData(node.data)?.blocks.length ?? 0)
      }
      this.nativeSourceOrder = order
    }
    this.reasoningStates.clear()
    for (const node of visibleNodes) {
      const step = assistantStepData(node.data)
      if (step?.blocks.some(block => block.kind === 'reasoning' && block.text !== '') !== true) continue
      const key = node.key
      const thinking = step.status === 'running'
        && !step.blocks.some(block => block.kind === 'text' && block.text !== '')
      this.reasoningStates.set(key, reasoningExpanded(preferences, key, thinking))
    }
    const blocks: TranscriptBlock[] = []
    const keep = new Set<string>()
    let hasVisibleRows = false
    const take = (
      key: string,
      fingerprint: string | StructuralToken,
      build: () => TranscriptRow[],
      sourceMayChange = false,
    ): void => {
      keep.add(key)
      const hit = this.nodeCache.get(key)
      if (hit !== undefined && sameStructuralToken(hit.sourceToken, fingerprint)) {
        if (hit.rows.length > 0) {
          hasVisibleRows = true
          blocks.push(hit)
        }
        return
      }
      const built = build()
      const created = built.map((row, index) => {
        const previous = hit?.components[index]
        if (row.format === 'markdown' && hit?.rows[index]?.format === 'markdown' && previous instanceof Markdown) {
          internals.markdownUpdated += 1
          previous.setText(escapeTerminalText(row.text))
          this.lineCache.delete(previous)
          return previous
        }
        return this.component(row)
      })
      const block: TranscriptBlock = {
        key,
        sourceToken: fingerprint,
        rows: built,
        components: created,
        linesByWidth: new Map(),
        metadata: transcriptBlockMetadata(built, sourceMayChange),
        dirty: false,
      }
      this.nodeCache.set(key, block)
      if (built.length > 0) {
        hasVisibleRows = true
        blocks.push(block)
      }
    }
    // Grouping can split one assistant step into separate reasoning and answer
    // nodes. Track the original source, independent of disclosure and search.
    const tail = visibleNodes.findLast(node => node.kind !== 'turn-process')
    const tailStep = tail?.kind === 'assistant-step' ? assistantStepData(tail.data) : undefined
    // Settling a step with the same answer does not add output. An interruption
    // does add a visible status row.
    let output = tail === undefined ? undefined : {
      key: tail.key,
      source: tailStep === undefined
        ? nodeSourceToken(tail)
        : structuralToken({ blocks: tailStep.blocks, interrupted: tailStep.status === 'interrupted' }),
    }
    for (const entry of process.entries) {
      if ('control' in entry) {
        const control = entry.control
        take(`__process__:${control.id}`, JSON.stringify(control), () => [{ format: 'plain',
          text: color.muted(`${control.open ? '▾' : '▸'} ${escapeTerminalText(control.label)}`), processKey: control.id, gapBefore: true }])
        continue
      }
      const node = entry.node
      const step = assistantStepData(node.data)
      const sourceToken = node === tail && tailStep === undefined && output !== undefined ? output.source : nodeSourceToken(node)
      const fingerprint = nodeFingerprint(node, preferences, sourceToken)
      const reusableProjection = this.nativeProjection.has(node.key)
        && sameStructuralToken(this.nodeCache.get(node.key)?.sourceToken ?? '', fingerprint)
      if (!(this.nativeTailEnabled && step && step.blocks.length > 1)) this.nativeProjection.delete(node.key)
      if (this.nativeTailEnabled && step && step.blocks.length > 1 && !reusableProjection) {
        const answer = step.blocks.some(part => part.kind === 'text' && part.text !== '')
        // A pulsing reasoning header stays mutable until answer output starts.
        // Once settled, each raw AssistantBlock has an independent source range.
        if (answer || step.status !== 'running') {
          const units: TranscriptBlock[] = []
          const expanded = reasoningExpanded(preferences, node.key, false)
          const add = (key: string, rows: TranscriptRow[], value: unknown, dynamic: boolean): void => {
            if (!rows.length) return
            units.push({ key, rows, components: rows.map(row => this.component(row)),
              sourceToken: structuralToken(value), linesByWidth: new Map(),
              metadata: transcriptBlockMetadata(rows, dynamic), dirty: false })
          }
          if (step.blocks.some(part => part.kind === 'reasoning' && part.text !== '')) {
            add(`${node.key}/header`, [reasoningHeaderRow(node.key, expanded)], 'reasoning-header', false)
          }
          for (const [partIndex, part] of step.blocks.entries()) {
            if (part.kind === 'tool-call') continue
            const dynamic = step.status === 'running' && partIndex === step.blocks.length - 1
            add(partIndex === 0 ? node.key : `${node.key}/source/${partIndex}`, assistantBlockRows(part, preferences, false, { key: node.key, expanded }), { part, dynamic }, dynamic)
          }
          if (step.status === 'interrupted') add(`${node.key}/stopped`, [{ format: 'plain', text: color.warning(ui('已停止', 'Stopped')) }], 'interrupted', false)
          if (units[0]) units[0].rows[0] = { ...units[0].rows[0]!, gapBefore: true }
          this.nativeProjection.set(node.key, units)
        }
      }
      internals.fingerprintsComputed += 1
      if (this.nativeTailEnabled) this.nativeSourceTokens.set(node.key, sourceToken)
      take(
        node.key,
        fingerprint,
        () => chatNodeRows(node, preferences),
        assistantStepData(node.data)?.status === 'running',
      )
    }
    if (snapshot.partial !== null && !visibleNodes.some(node => {
      const step = node.kind === 'assistant-step' ? assistantStepData(node.data) : undefined
      return step?.turn === snapshot.partial?.turn && step?.step === snapshot.partial?.step
    })) {
      const partial = snapshot.partial
      const key = '__partial__'
      output = { key, source: structuralToken(partial) }
      const thinking = !partial.blocks.some(block => block.kind === 'text' && block.text !== '')
      const hasReasoning = partial.blocks.some(block => block.kind === 'reasoning' && block.text !== '')
      const expanded = reasoningExpanded(preferences, key, thinking)
      if (hasReasoning) this.reasoningStates.set(key, expanded)
      take('__partial__', JSON.stringify({
        partial,
        tools: preferences.tools,
        reasoning: preferences.reasoning,
        reasoningExpanded: preferences.expandedReasoning.has(key),
        reasoningCollapsed: preferences.collapsedReasoning.has(key),
        toolOutputLineLimit: preferences.toolOutputLineLimit,
        diffContextLines: preferences.diffContextLines,
      }), () => {
        const partialRows = partial.blocks.flatMap(block =>
          assistantBlockRows(block, preferences, thinking, { key, expanded }))
        return grouped([
          ...(hasReasoning ? [thinking ? thinkingRow(key, expanded) : reasoningHeaderRow(key, expanded)] : []),
          ...partialRows,
        ])
      }, true)
    }
    const fallbackCalls = snapshot.runningCalls.length > 0 && !visibleNodes.some(node => node.kind === 'tool-call')
      ? snapshot.runningCalls : []
    const lastCall = fallbackCalls.at(-1)
    if (lastCall !== undefined && snapshot.partial === null) {
      output = { key: `__running__:${lastCall.callId}`, source: structuralToken(lastCall) }
    }
    if (preferences.tools !== 'hidden') {
      for (const call of fallbackCalls) {
        take(`__running__:${call.callId}`, JSON.stringify({
          call,
          tools: preferences.tools,
          programCallsOpen: preferences.programCallsOpen,
          reasoning: preferences.reasoning,
          toolOutputLineLimit: preferences.toolOutputLineLimit,
          diffContextLines: preferences.diffContextLines,
          expanded: preferences.expandedTools.has(call.callId),
          collapsed: preferences.collapsedTools.has(call.callId),
        }), () => grouped(toolBlockRows(call, preferences, 0, call.callId)), true)
      }
    }
    // Loading an older page or opening a card is not new output.
    const hiddenTool = preferences.tools === 'hidden' && snapshot.partial === null
      && (lastCall !== undefined || tail?.kind === 'tool-call')
    if (this.nativeMode || this.isFollowingLatest() || !hasVisibleRows) {
      this.unseenOutput = false
    } else if (!hiddenTool && !this.unseenOutput && output && this.outputTail) {
      this.unseenOutput = output.key === this.outputTail.key
        ? !sameStructuralToken(output.source, this.outputTail.source)
        : !this.blocks.some(block => block.key === output.key)
    }
    this.outputTail = output
    this.emptyState = !hasVisibleRows
    if (this.emptyState) {
      take('__empty__', JSON.stringify({
        session: this.sessionId,
        welcome: this.welcome?.fingerprint() ?? 0,
      }), () => this.emptySessionRows())
    }
    for (const key of [...this.nodeCache.keys()]) {
      if (!keep.has(key)) this.nodeCache.delete(key)
    }
    this.commit(blocks)
    this.imageBlockOwners.clear()
    for (const block of blocks) {
      for (const row of block.rows) {
        if (row.format !== 'image') continue
        const cacheKey = `${this.sessionId ?? 'none'}:${row.key}`
        const owners = this.imageBlockOwners.get(cacheKey) ?? new Set<string>()
        owners.add(block.key)
        this.imageBlockOwners.set(cacheKey, owners)
      }
    }
    const keys = this.toolKeys()
    if (this.toolCursor >= keys.length) this.toolCursor = Math.max(0, keys.length - 1)
  }

  /**
   * Submit the focused empty-session example when the transcript has browse focus.
   * @returns the prompt to send, or undefined when Enter has no local action.
   */
  activateFocused(): TranscriptFocusAction | undefined {
    if (this.emptyState) return undefined
    if (!this.toolFocus) {
      this.enterToolFocus()
      return undefined
    }
    const key = this.toolKeys()[this.toolCursor]
    if (key === undefined || this.snapshot === undefined) return undefined
    this.toggleToolCard(key)
    this.update(this.snapshot, this.imageLoader)
    return { kind: 'tool', key }
  }

  /**
   * Enter tool-card focus so ↑↓ move among cards instead of scrolling.
   * @returns true when at least one tool card can be focused.
   */
  enterToolFocus(): boolean {
    const keys = this.toolKeys()
    if (keys.length === 0 || this.snapshot === undefined) return false
    this.toolFocus = true
    this.toolCursor = Math.min(this.toolCursor, keys.length - 1)
    this.update(this.snapshot, this.imageLoader)
    this.requestRender()
    return true
  }

  /**
   * Leave tool-card focus and restore ordinary transcript scrolling.
   * @returns true when focus mode was active.
   */
  exitToolFocus(): boolean {
    if (!this.toolFocus) return false
    this.toolFocus = false
    if (this.snapshot !== undefined) this.update(this.snapshot, this.imageLoader)
    this.requestRender()
    return true
  }

  /**
   * Invalidate only the visible welcome page, including no-Session guidance.
   * A late welcome resource must not rebuild or disturb an active conversation.
   * @returns whether a welcome frame needs repainting.
   */
  refreshWelcomePresentation(): boolean {
    if (!this.emptyState || this.welcome === undefined) return false
    let changed = false
    for (const block of this.blocks) {
      if (!block.rows.some(row => row.welcome === true)) continue
      // Either cache can otherwise serve stale rows after facts/Logo/fastfetch
      // changes. Match row ownership, not __empty__/__replacement__ block keys.
      block.linesByWidth.clear()
      for (const [index, component] of block.components.entries()) {
        if (block.rows[index]?.welcome === true) this.lineCache.delete(component)
      }
      changed = true
    }
    if (!changed) return false
    this.blockGeneration += 1
    this.heightIndex.clear()
    this.syncHeightIndexCounters()
    this.searchIndex = undefined
    this.lastFullLines = []
    this.ownerCopy.clear()
    this.lineControls.clear()
    this.lastViewportMaps = []
    this.lastPointerControls = []
    // Keep the selection, scroll offset and anchor. The next render measures
    // the new welcome rows and clamps the empty-page viewport as before.
    this.requestRender()
    return true
  }

  /**
   * Rebuild colorized rows after a live theme or lazy grammar change.
   * The current viewport and durable turn cursor remain unchanged.
   */
  refreshPresentation(): void {
    this.safeRenderedLines.clear()
    this.nativeCodeStreams.clear()
    const scrollOffset = this.scrollOffset
    const turnCursor = this.turnCursor
    const viewportAnchor = this.viewportAnchor
    const snapshot = this.snapshot
    this.nodeCache.clear()
    if (snapshot === undefined) {
      this.replace(this.emptySessionRows())
    } else {
      this.update(snapshot, this.imageLoader)
    }
    this.scrollOffset = scrollOffset
    this.turnCursor = turnCursor
    this.viewportAnchor = viewportAnchor
    this.requestRender()
  }

  invalidate(): void {
    for (const block of this.blocks) {
      if (!block.metadata.dynamic) continue
      for (const [index, component] of block.components.entries()) {
        const row = block.rows[index]
        if (row?.pulse !== undefined || row?.liveDurationSince !== undefined) component.invalidate()
      }
    }
  }

  /** Stop pending attachment presentation updates during terminal teardown. */
  dispose(): void {
    this.clearNativePreparations()
    this.safeRenderedLines.clear()
    this.stopPulseAnimation()
    this.imageGeneration += 1
    this.imageLoader = undefined
    this.pendingImages.clear()
    this.imageComponents.clear()
    this.imageBlockOwners.clear()
    this.nativeFrozenBlocks.clear()
    this.search = undefined
    this.searchIndex = undefined
    this.lastFullLines = []
    this.pendingOlderAnchor = undefined
    this.lastScrollbar = undefined
    this.heightIndex.clear()
    this.ownerCopy.clear()
    this.lineControls.clear()
    this.lastViewportMaps = []
    this.lastPointerControls = []
    this.selection = undefined
    this.syncHeightIndexCounters()
  }

  private renderBlock(blockIndex: number, contentWidth: number, projected?: TranscriptBlock): TranscriptBlockLines {
    const block = projected ?? this.blocks[blockIndex]
    if (block === undefined) return { lines: [], projections: [], borderLines: [], hardBreaks: [], turnAnchors: [], controls: [] }
    internals.blocksVisited += 1
    const cacheKey = (blockIndex === 0 ? -contentWidth : contentWidth) + (this.nativeMode ? 1_000_000 : 0)
    if (block.dirty) {
      block.linesByWidth.clear()
      block.dirty = false
    }
    // Source changes replace the block and its cache. Only clock-driven rows
    // need to bypass a cache while the source itself is unchanged.
    const clockDriven = block.rows.some(row => row.pulse !== undefined || row.liveDurationSince !== undefined)
    const cachedBlock = clockDriven ? undefined : block.linesByWidth.get(cacheKey)
    if (cachedBlock !== undefined) {
      this.heightIndex.setExact(block.key, cachedBlock.lines.length)
      this.rememberOwnerCopy(block.key, cachedBlock)
      this.lineControls.set(block.key, cachedBlock.controls)
      this.syncHeightIndexCounters()
      return cachedBlock
    }
    const lines: string[] = []
    const projections: SelectionLineProjection[] = []
    const borderLines: number[] = []
    const hardBreaks: Array<boolean | undefined> = []
    const turnAnchors: number[] = []
    const controls: (TranscriptPointerControl | undefined)[] = []
    for (const [index, component] of block.components.entries()) {
      const row = block.rows[index]
      if ((blockIndex > 0 || lines.length > 0) && row?.gapBefore === true) {
        lines.push('')
        projections.push({ text: '', displayStartCell: 0, joinerAfter: '\n' })
        hardBreaks.push(true)
        controls.push(undefined)
      }
      if (row?.userTurn === true) turnAnchors.push(lines.length)
      const pulsing = row?.pulse !== undefined || row?.liveDurationSince !== undefined
      const cached = pulsing ? undefined : this.lineCache.get(component)
      const rendered = row?.format === 'image' && this.nativeMode
        ? [color.muted(imageLabel(row.attachment))]
        : cached !== undefined && cached.width === contentWidth
        ? cached.lines
        : (() => {
          internals.componentRenders += 1
          const output = component.render(contentWidth)
          if (!pulsing) this.lineCache.set(component, { width: contentWidth, lines: output })
          return output
        })()
      const start = lines.length
      const control: TranscriptPointerControl | undefined = row?.toolKey !== undefined
        ? { kind: 'tool', id: row.toolKey }
        : row?.reasoningKey !== undefined
          ? { kind: 'reasoning', id: row.reasoningKey }
        : row?.processKey !== undefined
          ? { kind: 'process', id: row.processKey }
        : row?.exampleId !== undefined
          ? { kind: 'example', id: row.exampleId }
          : undefined
      if (row?.format === 'image') {
        lines.push(...rendered)
      } else {
        for (const line of rendered) {
          internals.linesEscaped += 1
          lines.push(this.safeRenderedLines.get(line))
        }
      }
      const projected = row?.format === 'rule' || row?.format === 'image'
        ? rendered.map(() => ({ text: '', displayStartCell: 0, joinerAfter: '' }))
        : row?.format === 'plain' && row.pulse === undefined && row.welcome !== true
          ? plainSelectionLines(row.text, contentWidth)
          : componentSelectionLines(component) ?? fallbackSelectionLines(rendered, contentWidth)
      for (const projection of projected.length === rendered.length ? projected : fallbackSelectionLines(rendered, contentWidth)) projections.push(projection)
      for (const hardBreakIndex of explicitHardBreakIndexes(row, contentWidth)) {
        const target = start + hardBreakIndex
        if (target >= start && target < lines.length) hardBreaks[target] = true
      }
      if (row?.format === 'rule') borderLines.push(start)
      if (lines.length > start) {
        if (row?.format === 'rule' || block.rows[index + 1]?.format === 'rule') {
          // Decoration must not add a newline to the copied message.
          hardBreaks[lines.length - 1] = false
        } else if (index < block.components.length - 1) {
          hardBreaks[lines.length - 1] = true
        }
      }
      for (let lineIndex = start; lineIndex < lines.length; lineIndex += 1) {
        controls[lineIndex] = control
      }
      if (row?.format === 'plain' && row.fetchTitle !== undefined && control !== undefined) {
        const title = row.fetchTitle
        wrappedSourceProjections(row.text, rendered, 0, '', (sourceStart, sourceEnd, lineIndex) => {
          const from = Math.max(sourceStart, title.start)
          const to = Math.min(sourceEnd, title.start + title.title.length)
          if (from >= to) return
          const source = stripCopyDecorations(row.text)
          controls[start + lineIndex] = { ...control, fetch: { title, renderedLine: rendered[lineIndex] ?? '', cells: {
            start: visibleWidth(source.slice(sourceStart, from)), width: visibleWidth(source.slice(from, to)),
            sourceStart: from - title.start, sourceEnd: to - title.start,
          } } }
        })
      }
    }
    const resolvedProjections = projections.map((projection, index) => ({
      ...projection,
      ...(hardBreaks[index] === true
        ? { joinerAfter: '\n' }
        : hardBreaks[index] === false
          ? { joinerAfter: '' }
          : {}),
    }))
    const result = { lines, projections: resolvedProjections, borderLines, hardBreaks, turnAnchors, controls }
    if (!clockDriven) {
      block.linesByWidth.set(cacheKey, result)
      while (block.linesByWidth.size > 4) {
        const oldest = block.linesByWidth.keys().next().value
        if (oldest === undefined) break
        block.linesByWidth.delete(oldest)
      }
    }
    this.heightIndex.setExact(block.key, result.lines.length)
    this.rememberOwnerCopy(block.key, result)
    this.lineControls.set(block.key, result.controls)
    this.syncHeightIndexCounters()
    return result
  }

  private rememberOwnerCopy(
    key: string,
    block: TranscriptBlockLines,
  ): void {
    const projections = block.projections.map((projection, index) => block.borderLines.includes(index)
      ? { text: '', displayStartCell: 0, joinerAfter: projection.joinerAfter }
      : projection)
    const next = {
      ...ownerTextFromProjections(projections),
      projections,
      borderLines: block.borderLines,
    }
    const previous = this.ownerCopy.get(key)
    if (previous !== undefined && previous.text !== next.text
      && (this.selection?.anchor.ownerKey === key || this.selection?.focus.ownerKey === key)) {
      this.selection = undefined
    }
    this.ownerCopy.set(key, next)
  }

  private fillFrom(
    startIndex: number,
    startOffset: number,
    rows: number,
    contentWidth: number,
  ): { visible: string[]; index: number; offset: number } {
    const visible: string[] = []
    let index = startIndex
    let offset = startOffset
    while (index < this.blocks.length && visible.length < rows) {
      const blockLines = this.renderBlock(index, contentWidth).lines
      const available = blockLines.slice(offset, offset + rows - visible.length)
      visible.push(...available)
      if (offset + available.length < blockLines.length) {
        offset += available.length
        break
      }
      index += 1
      offset = 0
    }
    return { visible, index, offset }
  }

  private finiteViewportLines(contentWidth: number, rows: number): TranscriptViewportLines {
    if (this.blocks.length === 0) {
      return { lines: Array.from({ length: rows }, () => ''), leadingPadding: rows }
    }
    let startIndex: number
    let startOffset: number
    if (this.viewportAnchor.followLatest) {
      const parts: Array<{
        blockIndex: number
        offset: number
        lines: string[]
        turnAnchors: readonly number[]
      }> = []
      let remaining = rows
      startIndex = this.blocks.length - 1
      startOffset = 0
      for (let index = this.blocks.length - 1; index >= 0 && remaining > 0; index -= 1) {
        const rendered = this.renderBlock(index, contentWidth)
        if (rendered.lines.length === 0) continue
        const offset = Math.max(0, rendered.lines.length - remaining)
        parts.unshift({
          blockIndex: index,
          offset,
          lines: [...rendered.lines.slice(offset)],
          turnAnchors: rendered.turnAnchors,
        })
        startIndex = index
        startOffset = offset
        remaining -= rendered.lines.length - offset
      }
      let visible = parts.flatMap(part => part.lines)
      let leadingPadding = 0
      const hasOlder = startIndex > 0 || startOffset > 0 || this.hasMore
      if (hasOlder && visible.length > 0) {
        let lineBase = 0
        let latestTurn: { blockIndex: number; lineOffset: number; visibleOffset: number } | undefined
        for (const part of parts) {
          for (const anchor of part.turnAnchors) {
            if (anchor < part.offset || anchor >= part.offset + part.lines.length) continue
            latestTurn = {
              blockIndex: part.blockIndex,
              lineOffset: anchor,
              visibleOffset: lineBase + anchor - part.offset,
            }
          }
          lineBase += part.lines.length
        }
        if (latestTurn !== undefined && visible.length - latestTurn.visibleOffset <= rows) {
          leadingPadding = rows - (visible.length - latestTurn.visibleOffset)
          visible = [
            ...Array.from({ length: leadingPadding }, () => ''),
            ...visible.slice(latestTurn.visibleOffset),
          ]
          startIndex = latestTurn.blockIndex
          startOffset = latestTurn.lineOffset
        }
      }
      const padding = Math.max(0, rows - visible.length)
      const result = [...Array.from({ length: padding }, () => ''), ...visible.slice(-rows)]
      const startBlock = this.blocks[startIndex]
      const start = { blockKey: startBlock?.key ?? '', lineOffset: startOffset }
      this.viewportAnchor = { ...start, followLatest: true }
      this.viewportState = { contentWidth, rows, start, hasOlder, hasNewer: false }
      this.scrollOffset = 0
      return { lines: result, leadingPadding: leadingPadding + padding }
    }

    startIndex = this.blocks.findIndex(block => block.key === this.viewportAnchor.blockKey)
    if (startIndex < 0) {
      this.viewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
      return this.finiteViewportLines(contentWidth, rows)
    }
    const firstLines = this.renderBlock(startIndex, contentWidth).lines
    startOffset = Math.max(0, Math.min(this.viewportAnchor.lineOffset, Math.max(0, firstLines.length - 1)))
    let filled = this.fillFrom(startIndex, startOffset, rows, contentWidth)
    if (filled.visible.length < rows && (startIndex > 0 || startOffset > 0)) {
      const need = rows - filled.visible.length
      const moved = this.moveViewportStart(
        { blockKey: this.blocks[startIndex]?.key ?? '', lineOffset: startOffset },
        need,
        contentWidth,
      )
      const nextIndex = this.blocks.findIndex(block => block.key === moved.coordinate.blockKey)
      if (nextIndex >= 0) {
        startIndex = nextIndex
        startOffset = moved.coordinate.lineOffset
        filled = this.fillFrom(startIndex, startOffset, rows, contentWidth)
      }
    }
    const hasOlder = startIndex > 0 || startOffset > 0 || this.hasMore
    const hasNewer = filled.index < this.blocks.length
    const start = { blockKey: this.blocks[startIndex]?.key ?? '', lineOffset: startOffset }
    this.viewportAnchor = { ...start, followLatest: false }
    this.viewportState = { contentWidth, rows, start, hasOlder, hasNewer }
    const padding = Math.max(0, rows - filled.visible.length)
    return {
      lines: [...filled.visible, ...Array.from({ length: padding }, () => '')].slice(0, rows),
      leadingPadding: 0,
    }
  }

  private logicalRowLines(row: TranscriptRow): readonly string[] {
    if (row.format === 'rule') return []
    if (row.format === 'image') return [imageLabel(row.attachment)]
    if (row.welcome === true) return []
    return row.text.split('\n')
  }

  /** Incremental logical-source index. Never calls renderBlock/Markdown. */
  private ensureSearchIndex(): TranscriptSearchIndex {
    const current = this.searchIndex
    if (current !== undefined && current.generation === this.blockGeneration) return current
    const lines: string[] = []
    const spans: Array<{ blockKey: string; start: number; end: number }> = []
    for (const block of this.blocks) {
      const start = lines.length
      for (const row of block.rows) lines.push(...this.logicalRowLines(row))
      spans.push({ blockKey: block.key, start, end: lines.length })
    }
    const index = {
      width: 0,
      generation: this.blockGeneration,
      lines,
      spans,
    }
    this.searchIndex = index
    this.lastFullLines = lines
    return index
  }

  private highlightVisible(lines: readonly string[], query: string): string[] {
    if (query.trim() === '') return [...lines]
    const plan = planLineSearch(lines, query)
    const current = plan.matches[this.search?.matchIndex ?? 0]
    return lines.map((line, index) => {
      if (!plan.hit.has(index)) return line
      return highlightQuery(line, query, matched =>
        index === current ? `\u001B[7m${matched}\u001B[0m` : color.accent(matched))
    })
  }

  private showsScrollbar(width: number): boolean {
    return this.scrollbarVisible !== 'hidden'
      && width >= SCROLLBAR_MIN_WIDTH
      && !this.emptyState
  }

  private presentLines(lines: readonly string[], width: number, inset: number, contentWidth: number): string[] {
    if (this.emptyState) this.lastPointerControls = []
    const totalRows = Math.max(1, Math.floor(this.viewportRows()))
    const body = lines.map((line, row) => {
      const content = line === '' ? '' : `${' '.repeat(inset)}${line}`
      const control = this.lastPointerControls.find(candidate => candidate.row === row)
      const controlId = control === undefined ? undefined : `transcript:${control.kind}:${control.id}`
      return controlId !== undefined && controlId === this.hoveredRegionId
        ? control?.kind === 'reasoning' ? hoverReasoningChevron(content) : interaction.hover(content)
        : content
    })
    const withSearch = this.search === undefined
      ? body
      : (() => {
        const label = `${' '.repeat(inset)}${color.accent(this.searchLabel())}`
        if (!Number.isFinite(totalRows)) return [...body, label]
        return [...body.slice(0, Math.max(0, totalRows - 1)), label]
      })()
    if (!this.showsScrollbar(width) || !Number.isFinite(totalRows)) {
      this.lastScrollbar = undefined
      return withSearch
    }
    const start = this.viewportState?.start
    const model = scrollbarModel({
      rows: totalRows,
      contentWidth,
      startOffset: start === undefined ? 0 : this.heightIndex.offsetOf(start.blockKey, start.lineOffset),
      loadedTotal: this.heightIndex.total(),
      estimated: this.heightIndex.estimatedEntries > 0,
      hasMore: this.hasMore,
      hasNewer: this.viewportState?.hasNewer === true,
      loadingOlder: this.loadingOlder,
    })
    this.lastScrollbar = model
    const hoveredScrollbar = this.hoveredRegionId?.startsWith('transcript:scrollbar:') === true
      ? this.hoveredRegionId.slice('transcript:scrollbar:'.length)
      : undefined
    return appendScrollbarColumn(withSearch, paintScrollbar(model, hoveredScrollbar), width)
  }

  private captureViewportMaps(
    lines: readonly string[],
    contentWidth: number,
    leadingPadding: number,
  ): { readonly lines: readonly string[]; readonly maps: readonly ViewportCellMap[] } {
    const start = this.viewportState?.start
    const maps: ViewportCellMap[] = []
    const pointerControls: (TranscriptPointerControl & { readonly row: number })[] = []
    if (start === undefined) {
      this.lastViewportMaps = maps
      this.lastPointerControls = pointerControls
      return { lines, maps }
    }
    let blockIndex = this.blocks.findIndex(block => block.key === start.blockKey)
    let lineOffset = start.lineOffset
    for (let row = 0; row < lines.length; row += 1) {
      if (row < leadingPadding) continue
      const block = this.blocks[blockIndex]
      if (block === undefined) break
      const copy = this.ownerCopy.get(block.key)
      if (copy?.borderLines.includes(lineOffset) !== true) {
        const startOffset = copy?.lineStarts[lineOffset] ?? 0
        const projection = copy?.projections[lineOffset]
        const mapped = projection === undefined
          ? mapCopyableLine(lines[row] ?? '', startOffset, contentWidth)
          : mapSelectionProjectionLine(projection, startOffset, contentWidth)
        maps.push({
          row,
          ownerKey: block.key,
          surface: 'transcript',
          startOffset,
          endOffset: mapped.endOffset,
          cellOffsets: mapped.cellOffsets,
          hardBreakAfter: mapped.hardBreakAfter,
        })
      }
      const control = this.lineControls.get(block.key)?.[lineOffset]
      if (control !== undefined) pointerControls.push({ ...control, row })
      lineOffset += 1
      if (lineOffset >= (copy?.lineStarts.length ?? 1)) {
        blockIndex += 1
        lineOffset = 0
      }
    }
    this.lastViewportMaps = maps
    this.lastPointerControls = pointerControls
    return { lines, maps }
  }

  private paintEmptySelection(
    lines: readonly string[],
    leadingPadding: number,
    sourceStart: number,
    contentWidth: number,
  ): string[] {
    const block = this.blocks[0]
    const copy = block === undefined ? undefined : this.ownerCopy.get(block.key)
    if (block === undefined || copy === undefined) {
      this.lastViewportMaps = []
      return [...lines]
    }
    const maps: ViewportCellMap[] = []
    for (let row = leadingPadding; row < lines.length; row += 1) {
      const lineOffset = sourceStart + row - leadingPadding
      if (lineOffset >= copy.lineStarts.length) break
      const line = lines[row] ?? ''
      const leading = /^ */u.exec(line)?.[0].length ?? 0
      const startOffset = copy.lineStarts[lineOffset] ?? 0
      const mapped = mapCopyableLine(line, startOffset - leading, contentWidth, { skipLeading: leading })
      maps.push({
        row,
        ownerKey: block.key,
        surface: 'transcript',
        startOffset,
        endOffset: mapped.endOffset,
        cellOffsets: mapped.cellOffsets,
        hardBreakAfter: mapped.hardBreakAfter,
      })
    }
    this.lastViewportMaps = maps
    return paintSelection(lines, maps, this.selection, [block.key])
  }

  render(width: number): string[] {
    if (this.nativeTailEnabled && this.nativeMode && (!this.emptyState || this.nativeNotices.length || this.nativeBatch)) return this.renderNativeTail(width)
    const inset = width >= 12 ? 2 : 0
    const contentWidth = Math.max(1, width - inset * 2)
    this.heightIndex.reconcile(
      this.blocks.map(block => block.key),
      (key) => {
        const block = this.blocks.find(candidate => candidate.key === key)
        return Math.max(1, block?.rows.length ?? 1)
      },
      contentWidth,
    )
    this.syncHeightIndexCounters()
    if (this.nativeMode && !this.emptyState) {
      const lines: string[] = []
      for (const [index, block] of this.blocks.entries()) {
        const frozen = this.nativeFrozenBlocks.get(block.key)
        const rendered = frozen ?? this.renderBlock(index, contentWidth)
        let presented = this.nativeInsetLines.get(rendered)
        if (presented === undefined || presented.inset !== inset) {
          presented = { inset, lines: rendered.lines.map(line => line === '' ? '' : `${' '.repeat(inset)}${line}`) }
          this.nativeInsetLines.set(rendered, presented)
        }
        lines.push(...presented.lines)
        if (!block.metadata.dynamic && frozen === undefined) this.nativeFrozenBlocks.set(block.key, rendered)
      }
      this.scrollOffset = 0
      this.lastScrollbar = undefined
      this.lastViewportMaps = []
      this.lastPointerControls = []
      return lines
    }
    const totalRows = Math.max(1, Math.floor(this.viewportRows()))
    if (Number.isFinite(totalRows) && !this.emptyState) {
      const rows = this.search === undefined ? totalRows : Math.max(1, totalRows - 1)
      const visible = this.finiteViewportLines(contentWidth, rows)
      if (!this.viewportState?.hasNewer) this.unseenOutput = false
      const mapped = this.captureViewportMaps(visible.lines, contentWidth, visible.leadingPadding)
      const highlighted = this.search === undefined
        ? mapped.lines
        : this.highlightVisible(mapped.lines, this.search.query)
      const selected = paintSelection(
        highlighted,
        mapped.maps,
        this.selection,
        this.blocks.map(block => block.key),
      )
      internals.selectionCellsProjected += mapped.maps.reduce(
        (count, map) => count + map.cellOffsets.filter(offset => offset !== undefined).length,
        0,
      )
      return this.presentLines(selected, width, inset, contentWidth)
    }
    const lines: string[] = []
    const anchors: number[] = []
    for (const blockIndex of this.blocks.keys()) {
      const rendered = this.renderBlock(blockIndex, contentWidth)
      anchors.push(...rendered.turnAnchors.map(anchor => lines.length + anchor))
      lines.push(...rendered.lines)
    }
    if (this.emptyState) {
      const blockWidth = lines.reduce((maximum, line) => Math.max(maximum, visibleWidth(line.trimEnd())), 0)
      const before = Math.max(0, Math.floor((contentWidth - blockWidth) / 2))
      for (const [index, line] of lines.entries()) {
        lines[index] = line === '' ? '' : `${' '.repeat(before)}${line.trimEnd()}`
      }
    }
    const previousRenderedLineCount = this.renderedLineCount
    if (this.scrollOffset > 0 && previousRenderedLineCount > 0) {
      this.scrollOffset = Math.max(
        0,
        this.scrollOffset + lines.length - previousRenderedLineCount,
      )
    }
    this.renderedLineCount = lines.length
    this.turnAnchors = anchors
    const painted = this.search === undefined
      ? lines
      : this.highlightVisible(lines, this.search.query)
    if (!Number.isFinite(totalRows)) {
      this.scrollOffset = 0
      this.lastScrollbar = undefined
      return this.presentLines(painted, width, inset, contentWidth)
    }
    const rows = this.search !== undefined ? Math.max(1, totalRows - 1) : totalRows
    if (painted.length <= rows) {
      this.scrollOffset = 0
      const remaining = rows - painted.length
      const before = this.emptyState ? Math.floor(remaining / 2) : remaining
      const visible = [
        ...Array.from({ length: before }, () => ''),
        ...painted,
        ...Array.from({ length: remaining - before }, () => ''),
      ]
      const selected = this.emptyState
        ? this.paintEmptySelection(visible, before, 0, contentWidth)
        : visible
      return this.presentLines(selected, width, inset, contentWidth)
    }
    const maxOffset = Math.max(0, painted.length - rows)
    if (this.emptyState) {
      if (!this.emptyScrollPrimed) {
        this.scrollOffset = maxOffset
        this.emptyScrollPrimed = true
      } else this.scrollOffset = Math.min(this.scrollOffset, maxOffset)
    } else {
      this.scrollOffset = Math.min(this.scrollOffset, maxOffset)
    }
    const end = painted.length - this.scrollOffset
    const start = Math.max(0, end - rows)
    const visible = painted.slice(start, end)
    const selected = this.emptyState
      ? this.paintEmptySelection(visible, 0, start, contentWidth)
      : visible
    return this.presentLines(selected, width, inset, contentWidth)
  }

  handleInput(data: string): void {
    if (this.search !== undefined) {
      this.handleSearchInput(data)
      return
    }
    if (data === '/') {
      this.beginSearch()
      return
    }
    if (this.toolFocus && (matchesKey(data, Key.up) || matchesKey(data, Key.down))) {
      const keys = this.toolKeys()
      const delta = matchesKey(data, Key.up) ? -1 : 1
      const next = this.toolCursor + delta
      if (next >= 0 && next < keys.length) {
        this.toolCursor = next
        if (this.snapshot !== undefined) this.update(this.snapshot, this.imageLoader)
        this.requestRender()
      }
      return
    }
    this.turnCursor = undefined
    const rows = Math.max(1, Math.floor(this.viewportRows()))
    if (matchesKey(data, Key.up)) this.scrollBy(1)
    else if (matchesKey(data, Key.down)) this.scrollBy(-1)
    else if (matchesKey(data, Key.pageUp)) this.scrollBy(Math.max(1, rows - 1))
    else if (matchesKey(data, Key.pageDown)) this.scrollBy(-Math.max(1, rows - 1))
    else if (matchesKey(data, Key.home)) this.scrollToStart()
    else if (matchesKey(data, Key.end)) this.followLatest()
  }

  /**
   * Leave incremental search and restore the ordinary transcript chrome.
   * @returns true when a search session was closed.
   */
  cancelSearch(): boolean {
    if (this.search === undefined) return false
    this.search = undefined
    this.searchIndex = undefined
    this.lastFullLines = []
    if (this.workProcessMode !== undefined && this.snapshot !== undefined) this.update(this.snapshot, this.imageLoader)
    this.requestRender()
    return true
  }

  private beginSearch(): void {
    this.search = { input: new Input(), query: '', composing: true, matchIndex: 0 }
    if (this.workProcessMode !== undefined && this.snapshot !== undefined) this.update(this.snapshot, this.imageLoader)
    this.ensureSearchIndex()
    this.requestRender()
  }

  private searchLabel(): string {
    const query = this.search?.query ?? ''
    const matches = findLineMatches(this.ensureSearchIndex().lines, query)
    if (query.trim() === '') return ui('查找：', 'Find:')
    if (matches.length === 0) {
      return ui(`查找 ${query} · 无匹配 · Esc 取消`, `Find ${query} · no matches · Esc cancel`)
    }
    if (this.search?.composing === true) {
      return ui(
        `查找 ${query} · ${String(matches.length)} 处 · Enter 确认 · Esc 取消`,
        `Find ${query} · ${String(matches.length)} match(es) · Enter confirm · Esc cancel`,
      )
    }
    const current = Math.min((this.search?.matchIndex ?? 0) + 1, matches.length)
    return ui(
      `查找 ${query} · ${String(current)}/${String(matches.length)} · n 下一个 · N 上一个 · Esc 取消`,
      `Find ${query} · ${String(current)}/${String(matches.length)} · n next · N previous · Esc cancel`,
    )
  }

  private handleSearchInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.cancelSearch()
      return
    }
    if (matchesKey(data, Key.enter) || data === '\r' || data === '\n') {
      if ((this.search?.query.trim() ?? '') === '') this.cancelSearch()
      else {
        this.search = { ...this.search!, composing: false }
        this.revealCurrentMatch()
        this.requestRender()
      }
      return
    }
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down)
      || matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)
      || matchesKey(data, Key.home) || matchesKey(data, Key.end)) {
      this.turnCursor = undefined
      const rows = Math.max(1, Math.floor(this.viewportRows()) - 1)
      if (matchesKey(data, Key.up)) this.scrollBy(1)
      else if (matchesKey(data, Key.down)) this.scrollBy(-1)
      else if (matchesKey(data, Key.pageUp)) this.scrollBy(Math.max(1, rows - 1))
      else if (matchesKey(data, Key.pageDown)) this.scrollBy(-Math.max(1, rows - 1))
      else if (matchesKey(data, Key.home)) this.scrollToStart()
      else this.followLatest()
      return
    }
    if (this.search?.composing === false) {
      if (data === 'n') {
        this.stepSearch(1)
        return
      }
      if (data === 'N') {
        this.stepSearch(-1)
        return
      }
      if (data === '/') {
        this.beginSearch()
        return
      }
    }
    // Find keeps its transcript navigation keys; query edits share the input undo stack.
    const kb = getKeybindings()
    const paste = /^\u001B\[200~([\s\S]*)\u001B\[201~$/u.exec(data)
    const printable = !/[\u0000-\u001F\u007F-\u009F]/u.test(data) || decodeKittyPrintable(data) !== undefined
    if (!printable && paste === null && !kb.matches(data, 'tui.editor.undo')
      && !kb.matches(data, 'tui.editor.deleteCharBackward')) return
    if (this.search === undefined) return
    const before = this.search.query
    this.search.input.handleInput(paste === null ? data : `\u001B[200~${escapeTerminalText(paste[1] ?? '')}\u001B[201~`)
    const query = this.search.input.getValue()
    if (query === before) return
    this.search = {
      ...this.search,
      query,
      composing: true,
      matchIndex: 0,
    }
    this.revealCurrentMatch()
    this.requestRender()
  }

  private stepSearch(direction: 1 | -1): void {
    if (this.search === undefined) return
    const index = this.activeSearchIndex()
    if (index === undefined) return
    const matches = findLineMatches(index.lines, this.search.query)
    const current = matches[this.search.matchIndex] ?? -1
    const next = nextMatchIndex(matches, current, direction)
    if (next < 0) return
    this.search = { ...this.search, matchIndex: Math.max(0, matches.indexOf(next)) }
    this.revealCurrentMatch()
    this.requestRender()
  }

  private revealCurrentMatch(): void {
    if (this.search === undefined) return
    const index = this.activeSearchIndex()
    if (index === undefined) return
    const matches = findLineMatches(index.lines, this.search.query)
    const lineIndex = matches[this.search.matchIndex]
    if (lineIndex === undefined) return
    const span = index.spans.find(candidate => candidate.start <= lineIndex && lineIndex < candidate.end)
    if (span === undefined) return
    this.viewportAnchor = {
      blockKey: span.blockKey,
      lineOffset: Math.max(0, lineIndex - span.start),
      followLatest: false,
    }
    this.scrollOffset = Math.max(1, this.scrollOffset)
  }

  private activeSearchIndex(): TranscriptSearchIndex | undefined {
    if (this.search === undefined) return undefined
    return this.ensureSearchIndex()
  }

  private moveViewportStart(
    start: TranscriptCoordinate,
    lines: number,
    contentWidth: number,
  ): { coordinate: TranscriptCoordinate; moved: number } {
    let blockIndex = this.blocks.findIndex(block => block.key === start.blockKey)
    if (blockIndex < 0) return { coordinate: start, moved: 0 }
    let lineOffset = start.lineOffset
    let remaining = Math.abs(lines)
    let moved = 0
    if (lines > 0) {
      while (remaining > 0) {
        if (lineOffset > 0) {
          const step = Math.min(remaining, lineOffset)
          lineOffset -= step
          remaining -= step
          moved += step
          continue
        }
        if (blockIndex === 0) break
        blockIndex -= 1
        lineOffset = this.renderBlock(blockIndex, contentWidth).lines.length
      }
    } else {
      while (remaining > 0) {
        const blockLines = this.renderBlock(blockIndex, contentWidth).lines
        const available = Math.max(0, blockLines.length - lineOffset)
        if (remaining < available) {
          lineOffset += remaining
          moved += remaining
          remaining = 0
          continue
        }
        if (blockIndex >= this.blocks.length - 1) {
          const step = Math.max(0, available - 1)
          lineOffset += step
          moved += step
          break
        }
        remaining -= available
        moved += available
        blockIndex += 1
        lineOffset = 0
      }
    }
    return {
      coordinate: {
        blockKey: this.blocks[blockIndex]?.key ?? start.blockKey,
        lineOffset,
      },
      moved,
    }
  }

  private scrollToStart(): boolean {
    const first = this.blocks[0]
    if (first === undefined) return false
    const alreadyAtStart = !this.viewportAnchor.followLatest
      && this.viewportAnchor.blockKey === first.key
      && this.viewportAnchor.lineOffset === 0
    if (alreadyAtStart) return this.requestOlderFromStart({ blockKey: first.key, lineOffset: 0 })
    this.turnCursor = undefined
    this.viewportAnchor = { blockKey: first.key, lineOffset: 0, followLatest: false }
    this.scrollOffset = Math.max(1, this.scrollOffset)
    this.requestRender()
    return true
  }

  /**
   * Move the conversation viewport while leaving the composer focus unchanged.
   * @param lines - positive for older content, negative for newer content.
   * @returns whether the viewport moved.
   */
  scrollBy(lines: number): boolean {
    this.turnCursor = undefined
    const delta = Math.trunc(lines)
    if (!Number.isFinite(delta) || delta === 0) return false
    if (!this.emptyState && this.viewportState !== undefined) {
      if (delta < 0 && this.viewportAnchor.followLatest) return false
      const start = this.viewportAnchor.followLatest
        ? this.viewportState.start
        : { blockKey: this.viewportAnchor.blockKey, lineOffset: this.viewportAnchor.lineOffset }
      const moved = this.moveViewportStart(
        start,
        delta,
        this.viewportState.contentWidth,
      )
      if (moved.moved === 0) {
        if (delta > 0) this.requestOlderFromStart(this.viewportState.start)
        return false
      }
      const reachesLatest = delta < 0 && this.moveViewportStart(
        moved.coordinate,
        -this.viewportState.rows,
        this.viewportState.contentWidth,
      ).moved < this.viewportState.rows
      this.pendingOlderAnchor = undefined
      this.viewportAnchor = reachesLatest
        ? { blockKey: '', lineOffset: 0, followLatest: true }
        : { ...moved.coordinate, followLatest: false }
      this.scrollOffset = Math.max(0, this.scrollOffset + delta)
      if (reachesLatest) {
        this.scrollOffset = 0
        this.unseenOutput = false
      }
      this.requestRender()
      return true
    }
    const rows = Math.max(1, Math.floor(this.viewportRows()))
    const maxOffset = Math.max(0, this.renderedLineCount - rows)
    const nextOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset + delta))
    if (nextOffset === this.scrollOffset) {
      if (delta > 0 && this.scrollOffset === maxOffset) {
        this.requestOlderFromStart()
      }
      return false
    }
    this.scrollOffset = nextOffset
    this.requestRender()
    return true
  }

  /**
   * Move the viewport to an adjacent durable user-turn anchor.
   * @param offset - negative for an older turn, positive for a newer turn.
   * @returns whether an adjacent turn exists and was selected.
   */
  navigateTurn(offset: number): boolean {
    const viewport = this.viewportState
    if (offset === 0 || viewport === undefined) return false
    const turns: Array<{ blockIndex: number; blockKey: string; lineOffset: number }> = []
    for (const [blockIndex, block] of this.blocks.entries()) {
      if (block.metadata.userTurnRows.length === 0) continue
      const rendered = this.renderBlock(blockIndex, viewport.contentWidth)
      for (const lineOffset of rendered.turnAnchors) {
        turns.push({ blockIndex, blockKey: block.key, lineOffset })
      }
    }
    if (turns.length === 0) return false
    const topBlockIndex = this.blocks.findIndex(block => block.key === viewport.start.blockKey)
    const beforeTop = (turn: (typeof turns)[number]): boolean => turn.blockIndex < topBlockIndex
      || (turn.blockIndex === topBlockIndex && turn.lineOffset < viewport.start.lineOffset)
    const afterTop = (turn: (typeof turns)[number]): boolean => turn.blockIndex > topBlockIndex
      || (turn.blockIndex === topBlockIndex && turn.lineOffset > viewport.start.lineOffset)
    const cursorIndex = this.turnCursor === undefined
      ? -1
      : turns.findIndex(turn => turn.blockKey === this.turnCursor?.blockKey
        && turn.lineOffset === this.turnCursor.lineOffset)
    const index = cursorIndex < 0
      ? offset < 0 ? turns.findLastIndex(beforeTop) : turns.findIndex(afterTop)
      : cursorIndex + Math.sign(offset)
    const anchor = turns[index]
    if (anchor === undefined) return false
    this.turnCursor = { blockKey: anchor.blockKey, lineOffset: anchor.lineOffset }
    this.viewportAnchor = { blockKey: anchor.blockKey, lineOffset: anchor.lineOffset, followLatest: false }
    this.scrollOffset = Math.max(1, this.scrollOffset)
    this.requestRender()
    return true
  }

  private toolKeys(): readonly string[] {
    return [...new Set(this.blocks.flatMap(block => block.metadata.toolKeys))]
  }

  private toggleToolCard(key: string): void {
    const expanded = toolCardExpanded({
      tools: this.toolVisibility,
      reasoning: this.reasoningVisible,
      toolOutputLineLimit: this.toolOutputLineLimit,
      diffContextLines: this.diffContextLines,
      expandedTools: this.expandedTools,
      collapsedTools: this.collapsedTools,
      expandedReasoning: this.expandedReasoning,
      collapsedReasoning: this.collapsedReasoning,
    }, key)
    if (expanded) {
      this.expandedTools.delete(key)
      if (this.toolVisibility === 'expanded') this.collapsedTools.add(key)
    } else {
      this.collapsedTools.delete(key)
      this.expandedTools.add(key)
    }
  }

  private emptySessionRows(): TranscriptRow[] {
    return this.welcome === undefined
      ? [{ format: 'plain', text: color.muted(this.emptyCopy()) }]
      : [{ format: 'plain', text: '', welcome: true }]
  }

  private replace(rows: readonly TranscriptRow[]): void {
    const components = rows.map(row => this.component(row))
    const block: TranscriptBlock = {
      key: '__replacement__',
      sourceToken: '',
      rows: [...rows],
      components,
      linesByWidth: new Map(),
      metadata: transcriptBlockMetadata(rows),
      dirty: false,
    }
    this.commit(rows.length === 0 ? [] : [block])
  }

  private commit(blocks: readonly TranscriptBlock[]): void {
    this.blocks = blocks
    this.indexNativeCandidates()
    if (this.pendingOlderAnchor !== undefined
      && blocks.some(block => block.key === this.pendingOlderAnchor?.blockKey)) {
      this.viewportAnchor = { ...this.pendingOlderAnchor, followLatest: false }
    } else if (!this.viewportAnchor.followLatest
      && !blocks.some(block => block.key === this.viewportAnchor.blockKey)) {
      this.viewportAnchor = { blockKey: '', lineOffset: 0, followLatest: true }
    }
    const keyedBlocks = new Map(blocks.map(block => [block.key, block]))
    this.heightIndex.reconcile(
      [...keyedBlocks.keys()],
      (key) => {
        const block = keyedBlocks.get(key)
        return Math.max(1, block?.rows.length ?? 1)
      },
      this.viewportState?.contentWidth ?? this.heightIndex.contentWidth,
    )
    if (this.search !== undefined) this.ensureSearchIndex()
    const keys = new Set(blocks.map(block => block.key))
    this.selection = selectionClearedForOwner(this.selection, keys)
    this.syncHeightIndexCounters()
    this.syncPulseAnimation(blocks.some(block => block.rows.some(row =>
      row.liveDurationSince !== undefined
      || (row.pulse !== undefined && terminalColorLevel() !== 0))))
  }

  private syncHeightIndexCounters(): void {
    internals.heightIndexExact = this.heightIndex.exactEntries
    internals.heightIndexEstimated = this.heightIndex.estimatedEntries
  }

  private component(row: TranscriptRow): Component {
    if (row.welcome === true) {
      return {
        render: width => [...(this.welcome?.render(width, this.snapshot !== undefined) ?? [])],
        invalidate: () => undefined,
      }
    }
    if (row.format === 'rule') {
      return {
        render: width => [horizontalRule(row.text, width, color.brand)],
        invalidate: () => undefined,
      }
    }
    if (row.format === 'markdown') {
      internals.markdownCreated += 1
      return new Markdown(escapeTerminalText(row.text), 0, 0, markdownTheme)
    }
    if (row.format === 'plain') {
      return row.pulse === undefined
        ? new Text(escapeTerminalText(row.text), 0, 0)
        : new PulsingRow(row.text, row.pulse, () => this.pulseFrame, row.liveDurationSince)
    }
    if (row.format === 'code') return new CodeRow(row)
    const cacheKey = `${this.sessionId ?? 'none'}:${row.key}`
    const cached = this.imageComponents.get(cacheKey)
    if (cached !== undefined) return cached
    const fallback = new Text(color.muted(imageLabel(row.attachment)), 0, 0)
    const loader = this.imageLoader
    if (loader === undefined || this.pendingImages.has(cacheKey)) return fallback
    this.pendingImages.add(cacheKey)
    const generation = this.imageGeneration
    void loader(row.attachment).then((payload) => {
      if (generation !== this.imageGeneration) return
      const attachment = payload.attachment
      this.imageComponents.set(cacheKey, new Image(
        payload.data,
        attachment.mediaType,
        { fallbackColor: value => color.muted(value) },
        {
          maxWidthCells: 60,
          maxHeightCells: 20,
          filename: escapeTerminalText(attachment.name ?? String(attachment.attachmentId)),
        },
        { widthPx: attachment.width, heightPx: attachment.height },
      ))
    }, (error: unknown) => {
      if (generation !== this.imageGeneration) return
      const message = error instanceof Error ? error.message : String(error)
      this.imageComponents.set(cacheKey, new Text(
        color.danger(ui(
          `${imageLabel(row.attachment)} · 读取失败：${message}`,
          `${imageLabel(row.attachment)} · failed to load: ${message}`,
        )),
        0,
        0,
      ))
    }).finally(() => {
      if (generation !== this.imageGeneration) return
      this.pendingImages.delete(cacheKey)
      const image = this.imageComponents.get(cacheKey)
      if (image === undefined) {
        this.requestRender()
        return
      }
      for (const owner of this.imageBlockOwners.get(cacheKey) ?? []) {
        const entry = this.nodeCache.get(owner)
        if (entry === undefined) continue
        for (const [index, current] of entry.rows.entries()) {
          if (current.format === 'image' && `${this.sessionId ?? 'none'}:${current.key}` === cacheKey) {
            entry.components[index] = image
            entry.linesByWidth.clear()
            entry.dirty = true
            internals.imageBlocksUpdated += 1
          }
        }
      }
      this.requestRender()
    })
    return fallback
  }

  private syncPulseAnimation(active: boolean): void {
    if (!active) {
      this.stopPulseAnimation()
      return
    }
    if (this.pulseTimer !== undefined) return
    this.pulseFrame = 0
    this.pulseTimer = setInterval(() => {
      this.pulseFrame = this.pulseFrame === Number.MAX_SAFE_INTEGER ? 0 : this.pulseFrame + 1
      this.requestRender()
    }, PULSE_FRAME_MS)
    internals.activePulseTimers += 1
    this.pulseTimer.unref()
  }

  private stopPulseAnimation(): void {
    if (this.pulseTimer !== undefined) {
      clearInterval(this.pulseTimer)
      internals.activePulseTimers = Math.max(0, internals.activePulseTimers - 1)
    }
    this.pulseTimer = undefined
    this.pulseFrame = 0
  }
}
