/**
 * Antigravity ACP 单回合执行状态机。
 *
 * 关键不变量：
 * 1. 消息一旦 via chat.appendMessage 落库永不修改；
 * 2. assistant(toolUse) 绝不落空 parts，且必紧跟一条对齐工具批的 user(toolResult)，
 *    保障会话切回普通模型时可直接回放全部历史；
 * 3. thinking 块始终排在 text 与 toolUse 之前（符合 Anthropic 回放顺序）；
 * 4. toolUse.input 必须为合法 JSON 对象字符串并带 tool_title，供 steps/turns.ts 展示标题；
 * 5. `session_info_update` 或首轮兜底只截首句改标题，绝不向任何模型发取标题请求。
 */
import { ACP_CANCEL_TIMEOUT_MS, ANTIGRAVITY_ERROR_CODES, type AntigravityErrorCode } from '../../shared/antigravity';
import { cancelCauseOf, denied, type PermissionOutcome } from '../../shared/permission';
import { PLAN_TOOL_NAME, type PlanStep } from '../../shared/plan';
import type { ContentPart, StopReason } from '../../shared/types';
import { cleanTitle } from '../agent/auto-title';
import type { LoopEvent } from '../agent/loop';
import type { RunRecorder } from '../agent/run-recorder';
import type { CheckpointStore } from '../checkpoints/store';
import type { ChatStore } from '../store/chat-store';
import { decidePermission } from '../tools/permission-outcome';
import type { ScheduledCall, ScheduledResult } from '../tools/scheduler';
import type { PermissionGateway, ToolOutcome } from '../tools/types';
import type { AcpClient, AcpPromptResult } from './client';
import {
  extractToolDiffs,
  extractToolOutputText,
  mapAcpPermissionRequest,
  pickAcpPermissionOutcome,
  translateAcpError,
} from './protocol';
import type {
  AcpContentBlock,
  AcpPlanEntry,
  AcpRequestPermissionOutcome,
  AcpRequestPermissionParams,
  AcpSessionUpdatePayload,
  AcpStopReason,
  AcpToolCallContent,
  AcpToolCallEvent,
  AcpToolCallLocation,
} from './protocol-types';

const MAX_TITLE_LEN = 50;
const DEFAULT_TITLE = '新会话';

interface TrackedToolCall {
  toolCallId: string;
  name: string;
  title: string;
  kind: string;
  rawInput: unknown;
  rawOutput: unknown;
  inputJson: string;
  content: AcpToolCallContent[];
  locations: AcpToolCallLocation[];
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  startedMs: number;
  messageId?: string;
  batchIndex?: number;
  executionId?: string;
  startedEmitted: boolean;
  settledEmitted: boolean;
}

type ToolResultStatus = 'success' | 'failed' | 'cancelled';

interface OpenToolBatch {
  messageId: string;
  calls: TrackedToolCall[];
  results: Map<number, { result: ScheduledResult; status: ToolResultStatus }>;
}

export type AcpLoopEvent =
  | Exclude<LoopEvent, { kind: 'error' }>
  | { kind: 'error'; message: string; code?: AntigravityErrorCode };

export interface AcpTurnSteerApi {
  hasPending: () => boolean;
  admit: (append: (text: string) => { id: string }) => { text: string; historyMessageId?: string }[];
  delivered: (historyIds: ReadonlySet<string>) => void;
}

export interface AcpTurnOptions {
  sessionId: string;
  runId: string;
  agySessionId: string;
  client: AcpClient;
  promptBlocks: AcpContentBlock[];
  userText: string;
  firstAttachmentName?: string;
  isFirstTurn: boolean;
  initialNotices?: string[];
  chat: ChatStore;
  recorder: RunRecorder;
  gateway: PermissionGateway;
  checkpointStore?: CheckpointStore;
  signal: AbortSignal;
  cancelTimeoutMs?: number;
  forceCloseClient: () => Promise<void>;
  onUsage?: (usage: { used: number; size: number }) => void;
  onConfigOptions?: (rawOptions: unknown) => void;
  onSessionTitleChanged?: (title: string) => void;
  onWarn?: (msg: string, e?: unknown) => void;
  steer: AcpTurnSteerApi;
  registerTurnHooks: (hooks: {
    onUpdate: (update: AcpSessionUpdatePayload) => void;
    onPermission: (params: AcpRequestPermissionParams) => Promise<AcpRequestPermissionOutcome>;
    onSteerArrived: () => void;
  }) => () => void;
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function serializeToolInput(rawInput: unknown, title: string): string {
  const base = asObj(rawInput) ? { ...(rawInput as Record<string, unknown>) } : rawInput !== undefined ? { value: rawInput } : {};
  if (title && !('tool_title' in base)) {
    (base as Record<string, unknown>).tool_title = title;
  }
  try {
    return JSON.stringify(base);
  } catch {
    return JSON.stringify({ tool_title: title || '工具调用' });
  }
}

function isReadOnlyAcpKind(kind: string): boolean {
  const k = kind.toLowerCase();
  return k === 'read' || k === 'search' || k === 'think';
}

function extractTextFromChunk(content: unknown): string {
  if (typeof content === 'string') return content;
  const o = asObj(content);
  if (!o) return '';
  return typeof o.text === 'string' ? o.text : '';
}

function normalizePlanSteps(entries: readonly AcpPlanEntry[] | undefined): PlanStep[] {
  if (!Array.isArray(entries)) return [];
  const steps: PlanStep[] = [];
  let hasInProgress = false;
  for (const e of entries) {
    const title = typeof e?.content === 'string' ? e.content.trim() : '';
    if (!title) continue;
    let status: PlanStep['status'] = 'pending';
    if (e.status === 'completed') status = 'completed';
    else if (e.status === 'in_progress') {
      // Deskminis readPlanSteps 只允许最多 1 个 in_progress，多余项折回 pending 保证前端可解析
      if (!hasInProgress) {
        status = 'in_progress';
        hasInProgress = true;
      } else {
        status = 'pending';
      }
    }
    steps.push({ title, status });
  }
  return steps;
}

/** 首轮无 session_info_update 时按用户首句截断标题（绝不向任何模型发取标题请求）。 */
export function firstSentenceTitle(text: string, fallbackAttachment?: string): string {
  const raw = text.trim() || fallbackAttachment?.trim() || '';
  if (!raw) return '';
  const firstClause = raw.split(/[。！？!?\r\n]+/)[0]?.trim() || raw;
  const cleaned = cleanTitle(firstClause);
  if (cleaned) return cleaned.slice(0, MAX_TITLE_LEN);
  return firstClause.slice(0, MAX_TITLE_LEN).trim();
}

function mapStopReason(stopReason: AcpStopReason): StopReason {
  if (stopReason === 'max_tokens') return 'maxTokens';
  if (stopReason === 'refusal') return 'refusal';
  return 'endTurn';
}

/** 单调时间戳分配器，避免同毫秒并发落库造成排序倒置。 */
function createMonotonicClock(chat: ChatStore, sessionId: string): () => number {
  let last = 0;
  try {
    for (const m of chat.listMessages(sessionId)) {
      if (m.createdAt > last) last = m.createdAt;
    }
  } catch { /* 空会话兜底 */ }
  return () => {
    const cur = chat.nowEpoch();
    last = cur > last ? cur : last + 0.001;
    return last;
  };
}

export async function* runAcpTurn(opts: AcpTurnOptions): AsyncGenerator<AcpLoopEvent> {
  const nextTs = createMonotonicClock(opts.chat, opts.sessionId);
  const queue: AcpLoopEvent[] = [];
  let wake: (() => void) | undefined;
  let turnDone = false;

  const pushEvent = (ev: AcpLoopEvent): void => {
    queue.push(ev);
    const w = wake;
    wake = undefined;
    w?.();
  };

  let textBuf = '';
  let thinkingBuf = '';
  const allCalls = new Map<string, TrackedToolCall>();
  const queuedCalls: TrackedToolCall[] = [];
  let openBatch: OpenToolBatch | undefined;
  let pendingPlanSteps: PlanStep[] | undefined;
  let syntheticSeq = 1;

  const maybeUpdateTitle = (candidate: string): void => {
    const cleaned = cleanTitle(candidate) || candidate.trim().slice(0, MAX_TITLE_LEN);
    if (!cleaned) return;
    const cur = opts.chat.getSession(opts.sessionId);
    if (!cur || cur.title !== DEFAULT_TITLE) return;
    opts.chat.updateSessionTitle(opts.sessionId, cleaned);
    opts.onSessionTitleChanged?.(cleaned);
  };

  const flushBufferedAssistantText = (interrupted = false): void => {
    if (!textBuf && !thinkingBuf) return;
    const parts: ContentPart[] = [];
    if (thinkingBuf) parts.push({ type: 'thinking', value: { text: thinkingBuf } });
    if (textBuf) parts.push({ type: 'text', value: textBuf });
    thinkingBuf = '';
    textBuf = '';
    const msg = opts.chat.appendMessage({
      id: opts.chat.newId(),
      sessionId: opts.sessionId,
      role: 'assistant',
      parts,
      createdAt: nextTs(),
      streamInterruptCount: interrupted ? 1 : 0,
    });
    pushEvent({ kind: 'messagePersisted', messageId: msg.id });
  };

  const flushPendingPlan = (): void => {
    if (openBatch || !pendingPlanSteps || pendingPlanSteps.length === 0) return;
    const steps = pendingPlanSteps;
    pendingPlanSteps = undefined;

    const toolUseId = `acp-plan-${syntheticSeq++}-${Date.now()}`;
    const title = '更新任务计划';
    const input = JSON.stringify({ steps, tool_title: title });
    const calls: ScheduledCall[] = [{ toolUseId, name: PLAN_TOOL_NAME, input }];
    const assistantParts: ContentPart[] = [];
    if (thinkingBuf) {
      assistantParts.push({ type: 'thinking', value: { text: thinkingBuf } });
      thinkingBuf = '';
    }
    if (textBuf) {
      assistantParts.push({ type: 'text', value: textBuf });
      textBuf = '';
    }
    assistantParts.push({ type: 'toolUse', value: { toolUseId, name: PLAN_TOOL_NAME, input } });

    const assistantMsg = opts.recorder.persistAssistant(calls, () =>
      opts.chat.appendMessage({
        id: opts.chat.newId(),
        sessionId: opts.sessionId,
        role: 'assistant',
        parts: assistantParts,
        createdAt: nextTs(),
        streamInterruptCount: 0,
      }),
    );
    pushEvent({ kind: 'messagePersisted', messageId: assistantMsg.id });
    opts.recorder.journal.begin(
      { sessionId: opts.sessionId, index: 0, toolUseId },
      { name: PLAN_TOOL_NAME, barrier: false, readOnly: true, sideEffects: 'none', claims: [], writePaths: [] },
    );
    pushEvent({ kind: 'toolStart', toolUseId, name: PLAN_TOOL_NAME, title, input, messageId: assistantMsg.id, index: 0 });

    const output = `已更新计划（${steps.length} 步）`;
    const outcome: ToolOutcome = { output, success: true };
    opts.recorder.journal.settled(
      { sessionId: opts.sessionId, index: 0, toolUseId },
      { end: 'completed', started: true, outcome },
    );
    pushEvent({ kind: 'toolEnd', toolUseId, success: true, output, status: 'success' });

    const results: ScheduledResult[] = [{ call: calls[0], outcome, end: 'completed', started: true, waitedMs: 0 }];
    const userMsg = opts.recorder.persistResults(results, () =>
      opts.chat.appendMessage({
        id: opts.chat.newId(),
        sessionId: opts.sessionId,
        role: 'user',
        parts: [{ type: 'toolResult', value: { toolUseId, output, success: true, status: 'success' } }],
        createdAt: nextTs(),
        streamInterruptCount: 0,
      }),
    );
    pushEvent({ kind: 'messagePersisted', messageId: userMsg.id });
  };

  /** forced：'cancelled' = 回合被停止；'unreported' = 回合已结束但 agy 没有回报这一步的结果。
   *  两种都要补一条 toolResult，否则这一步在界面上一直转，重开会话看到的也和实时不一样。 */
  const settleCallInOpenBatch = (call: TrackedToolCall, forced?: 'cancelled' | 'unreported'): void => {
    if (!openBatch || call.batchIndex === undefined || call.settledEmitted) return;
    if (!forced && call.status !== 'completed' && call.status !== 'failed') return;

    call.settledEmitted = true;
    const isCancel = forced === 'cancelled';
    const isSuccess = !forced && call.status === 'completed';
    // 已在 agy 那边跑起来的步骤（in_progress）不能记成「没开始、没有副作用」
    const started = !(isCancel && call.status === 'pending');
    const rawOut = extractToolOutputText(call.content, call.rawOutput);
    const output = isCancel ? (rawOut ? `${rawOut}\n[已取消]` : '[已取消]')
      : forced === 'unreported' ? (rawOut ? `${rawOut}\n[Antigravity 没有回报这一步的结果]` : '[Antigravity 没有回报这一步的结果]')
      : (rawOut || (isSuccess ? '（已完成）' : '工具执行失败'));

    if (isSuccess && opts.checkpointStore) {
      const diffs = extractToolDiffs(call.content);
      for (const d of diffs) {
        opts.checkpointStore.recordExternalWrite({
          sessionId: opts.sessionId,
          runId: opts.runId,
          executionId: call.executionId,
          toolUseId: call.toolCallId,
          toolName: call.name,
          requestedPath: d.path,
          oldText: d.oldText,
          newText: d.newText,
        });
      }
    }

    const outcome: ToolOutcome = { output, success: isSuccess };
    const end = started ? 'completed' : 'cancelled-before-start';
    const status: ToolResultStatus = isCancel ? 'cancelled' : isSuccess ? 'success' : 'failed';
    opts.recorder.journal.settled(
      { sessionId: opts.sessionId, index: call.batchIndex, toolUseId: call.toolCallId },
      { end, started, outcome },
    );
    pushEvent({ kind: 'toolEnd', toolUseId: call.toolCallId, success: isSuccess, output, status });
    openBatch.results.set(call.batchIndex, {
      result: {
        call: { toolUseId: call.toolCallId, name: call.name, input: call.inputJson },
        outcome,
        end,
        started,
        waitedMs: Math.max(0, Date.now() - call.startedMs),
      },
      status,
    });
  };

  const maybeCloseOpenBatch = (forced?: 'cancelled' | 'unreported'): void => {
    if (!openBatch) return;
    if (forced) {
      for (const call of openBatch.calls) settleCallInOpenBatch(call, forced);
    }
    if (openBatch.results.size < openBatch.calls.length) return;

    const orderedResults: ScheduledResult[] = [];
    const resultParts: ContentPart[] = [];
    for (let i = 0; i < openBatch.calls.length; i++) {
      const { result: r, status } = openBatch.results.get(i)!;
      orderedResults.push(r);
      resultParts.push({
        type: 'toolResult',
        value: {
          toolUseId: r.call.toolUseId,
          output: r.outcome.output,
          success: r.outcome.success,
          status,
        },
      });
    }

    const msg = opts.recorder.persistResults(orderedResults, () =>
      opts.chat.appendMessage({
        id: opts.chat.newId(),
        sessionId: opts.sessionId,
        role: 'user',
        parts: resultParts,
        createdAt: nextTs(),
        streamInterruptCount: 0,
      }),
    );
    openBatch = undefined;
    pushEvent({ kind: 'messagePersisted', messageId: msg.id });
    if (!forced) {
      flushPendingPlan();
      flushBatches();
      trySteerNow();
    }
  };

  const flushBatches = (): void => {
    while (!openBatch && queuedCalls.length > 0) {
      const batchCalls = queuedCalls.splice(0, queuedCalls.length);
      const scheduledCalls: ScheduledCall[] = batchCalls.map(c => ({
        toolUseId: c.toolCallId,
        name: c.name,
        input: c.inputJson,
      }));
      const assistantParts: ContentPart[] = [];
      if (thinkingBuf) {
        assistantParts.push({ type: 'thinking', value: { text: thinkingBuf } });
        thinkingBuf = '';
      }
      if (textBuf) {
        assistantParts.push({ type: 'text', value: textBuf });
        textBuf = '';
      }
      for (const sc of scheduledCalls) {
        assistantParts.push({
          type: 'toolUse',
          value: { toolUseId: sc.toolUseId, name: sc.name, input: sc.input },
        });
      }

      const msg = opts.recorder.persistAssistant(scheduledCalls, () =>
        opts.chat.appendMessage({
          id: opts.chat.newId(),
          sessionId: opts.sessionId,
          role: 'assistant',
          parts: assistantParts,
          createdAt: nextTs(),
          streamInterruptCount: 0,
        }),
      );
      pushEvent({ kind: 'messagePersisted', messageId: msg.id });

      openBatch = { messageId: msg.id, calls: batchCalls, results: new Map() };
      batchCalls.forEach((c, idx) => {
        c.messageId = msg.id;
        c.batchIndex = idx;
        c.startedEmitted = true;
        const identity = opts.recorder.journal.begin(
          { sessionId: opts.sessionId, index: idx, toolUseId: c.toolCallId },
          {
            name: c.name,
            barrier: false,
            readOnly: isReadOnlyAcpKind(c.kind),
            sideEffects: isReadOnlyAcpKind(c.kind) ? 'none' : 'local-files',
            claims: [],
            writePaths: [],
          },
        );
        if (identity) c.executionId = identity.executionId;
        pushEvent({
          kind: 'toolStart',
          toolUseId: c.toolCallId,
          name: c.name,
          title: c.title,
          input: c.inputJson,
          messageId: msg.id,
          index: idx,
        });
      });

      for (const c of batchCalls) {
        if (c.status === 'completed' || c.status === 'failed') {
          settleCallInOpenBatch(c);
        }
      }
      maybeCloseOpenBatch();
    }
  };

  const handleToolEvent = (ev: AcpToolCallEvent): void => {
    const id = ev.toolCallId;
    if (!id) return;
    let call = allCalls.get(id);
    if (!call) {
      const kind = typeof ev.kind === 'string' && ev.kind.trim() ? ev.kind.trim() : 'other';
      const title = typeof ev.title === 'string' && ev.title.trim() ? ev.title.trim() : (typeof ev.name === 'string' && ev.name.trim() ? ev.name.trim() : kind);
      const name = typeof ev.name === 'string' && ev.name.trim() ? ev.name.trim() : kind;
      call = {
        toolCallId: id,
        name,
        title,
        kind,
        rawInput: ev.rawInput,
        rawOutput: ev.rawOutput,
        inputJson: serializeToolInput(ev.rawInput, title),
        content: Array.isArray(ev.content) ? [...ev.content] : [],
        locations: Array.isArray(ev.locations) ? [...ev.locations] : [],
        status: ev.status ?? 'pending',
        startedMs: Date.now(),
        startedEmitted: false,
        settledEmitted: false,
      };
      allCalls.set(id, call);
      queuedCalls.push(call);
    } else {
      if (typeof ev.kind === 'string' && ev.kind.trim()) call.kind = ev.kind.trim();
      if (typeof ev.name === 'string' && ev.name.trim()) call.name = ev.name.trim();
      if (typeof ev.title === 'string' && ev.title.trim()) call.title = ev.title.trim();
      if (ev.rawInput !== undefined) call.rawInput = ev.rawInput;
      if (ev.rawOutput !== undefined) call.rawOutput = ev.rawOutput;
      if (Array.isArray(ev.content) && ev.content.length > 0) call.content = [...ev.content];
      if (Array.isArray(ev.locations) && ev.locations.length > 0) call.locations = [...ev.locations];
      if (ev.status) call.status = ev.status;
      if (!call.startedEmitted) {
        call.inputJson = serializeToolInput(call.rawInput, call.title);
      }
    }

    flushBatches();
    if (openBatch && openBatch.calls.includes(call) && (call.status === 'completed' || call.status === 'failed')) {
      settleCallInOpenBatch(call);
      maybeCloseOpenBatch();
    }
  };

  const handleUpdate = (update: AcpSessionUpdatePayload): void => {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = extractTextFromChunk(update.content);
        if (text) {
          replyOpen = true;
          textBuf += text;
          pushEvent({ kind: 'textDelta', text });
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = extractTextFromChunk(update.content);
        if (text) {
          replyOpen = true;
          thinkingBuf += text;
          pushEvent({ kind: 'thinkingDelta', text });
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        handleToolEvent(update as AcpToolCallEvent);
        break;
      }
      case 'plan': {
        const steps = normalizePlanSteps((update as { entries?: AcpPlanEntry[] }).entries);
        if (steps.length > 0) {
          pendingPlanSteps = steps;
          flushPendingPlan();
        }
        break;
      }
      case 'config_option_update': {
        opts.onConfigOptions?.((update as { configOptions?: unknown[] }).configOptions);
        break;
      }
      case 'session_info_update': {
        const t = (update as { title?: string | null }).title;
        if (typeof t === 'string' && t.trim()) maybeUpdateTitle(t);
        break;
      }
      case 'usage_update': {
        const u = update as { used?: unknown; size?: unknown };
        if (typeof u.used === 'number' && typeof u.size === 'number' && u.size > 0) {
          opts.onUsage?.({ used: u.used, size: u.size });
        }
        // agy 每段模型回复以 usage_update 收尾：这里是插话的落点
        replyOpen = false;
        trySteerNow();
        break;
      }
      default:
        break;
    }
  };

  /** 这一轮最近发出的那条 session/prompt。插话会换掉它；只有最近一条答完才算这一轮结束。 */
  let inflight: Promise<AcpPromptResult> | undefined;
  /** 当前这段模型回复还没以 usage_update 收尾（插话不插进半截回复里） */
  let replyOpen = false;
  let turnClosed = false;

  const sendPrompt = (blocks: AcpContentBlock[], steerIds?: ReadonlySet<string>): void => {
    const p = opts.client.prompt(opts.agySessionId, blocks);
    if (steerIds && steerIds.size > 0) {
      p.then(res => {
        if (res.stopReason !== 'cancelled' && !opts.signal.aborted) opts.steer.delivered(steerIds);
      }, () => { /* 失败由等这条 prompt 的回合收口 */ });
    }
    inflight = p;
  };

  /** 把排着的补充指示落成 user 消息，返回要发给 agy 的内容；没有就 undefined。 */
  const admitSteers = (): { blocks: AcpContentBlock[]; ids: Set<string> } | undefined => {
    if (!opts.steer.hasPending()) return undefined;
    const admitted = opts.steer.admit(text => {
      const m = opts.chat.appendMessage({
        id: opts.chat.newId(),
        sessionId: opts.sessionId,
        role: 'user',
        parts: [{ type: 'text', value: text }],
        createdAt: nextTs(),
        streamInterruptCount: 0,
      });
      pushEvent({ kind: 'messagePersisted', messageId: m.id });
      return m;
    });
    const ids = new Set<string>();
    const blocks: AcpContentBlock[] = [];
    for (const item of admitted) {
      if (item.historyMessageId) ids.add(item.historyMessageId);
      if (item.text.trim()) blocks.push({ type: 'text', text: item.text });
    }
    if (blocks.length > 0) return { blocks, ids };
    if (ids.size > 0) opts.steer.delivered(ids);
    return undefined;
  };

  /**
   * 插话：回合还在跑时再发一条 session/prompt，agy 把它当作对当前回合的引导，不打断工具和它自己的子代理。
   * 只在落点上发：当前回复已收尾（usage_update 之后），且没有等结果的工具批（user 消息不能插在 toolUse 与 toolResult 之间）。
   * 不在落点上就先不动，等下一个落点；回合结束时还没发出去的，由 runWorker 接着发。
   */
  const trySteerNow = (): void => {
    if (!inflight || turnClosed || opts.signal.aborted || openBatch || replyOpen) return;
    if (!opts.steer.hasPending()) return;
    flushPendingPlan();
    flushBufferedAssistantText(false);
    const steer = admitSteers();
    if (steer) sendPrompt(steer.blocks, steer.ids);
  };

  const handlePermission = async (params: AcpRequestPermissionParams): Promise<AcpRequestPermissionOutcome> => {
    if (opts.signal.aborted) return pickAcpPermissionOutcome(params.options, 'cancel');
    const req = mapAcpPermissionRequest(params, opts.sessionId);
    const toolUseId = typeof params.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId : undefined;
    let outcome: PermissionOutcome;
    try {
      outcome = await decidePermission(opts.gateway, req, {
        signal: opts.signal,
        origin: 'tool',
        ...(toolUseId ? { toolUseId } : {}),
      });
    } catch {
      outcome = denied('user-denied');
    }
    if (opts.signal.aborted || (outcome.decision === 'deny' && outcome.reason === 'cancelled')) {
      return pickAcpPermissionOutcome(params.options, 'cancel');
    }
    if (outcome.decision === 'allow') {
      return pickAcpPermissionOutcome(params.options, 'allow');
    }
    return pickAcpPermissionOutcome(params.options, 'deny');
  };

  const unregister = opts.registerTurnHooks({
    onUpdate: handleUpdate,
    onPermission: handlePermission,
    onSteerArrived: () => trySteerNow(),
  });

  if (opts.initialNotices && opts.initialNotices.length > 0) {
    pushEvent({ kind: 'capability', label: 'Antigravity', notices: opts.initialNotices });
  }

  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    opts.client.cancelSession(opts.agySessionId);
    const timeoutMs = opts.cancelTimeoutMs ?? ACP_CANCEL_TIMEOUT_MS;
    if (!cancelTimer) {
      cancelTimer = setTimeout(() => {
        void opts.forceCloseClient();
      }, timeoutMs);
    }
  };
  if (opts.signal.aborted) {
    onAbort();
  } else {
    opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  const runWorker = (async (): Promise<void> => {
    try {
      sendPrompt(opts.promptBlocks);
      while (true) {
        const current = inflight!;
        const promptRes = await current;
        // 等的这段时间里发出了插话：agy 已把前一条 prompt 以 end_turn 答掉、在新的那条下继续这一轮，接着等新的
        if (inflight !== current) continue;

        if (promptRes.stopReason === 'cancelled' || opts.signal.aborted) break;

        // 收尾期间不另发插话（否则会在发出 turnEnd 之后还有一条 prompt 在跑）
        turnClosed = true;
        // 先落定本段所有在途工具与文案；agy 没回报结果的步骤补一条，免得界面一直转
        flushBatches();
        if (openBatch) maybeCloseOpenBatch();
        if (openBatch) maybeCloseOpenBatch('unreported');
        flushPendingPlan();
        flushBufferedAssistantText(false);

        if (promptRes.stopReason === 'max_turn_requests') {
          pushEvent({
            kind: 'error',
            code: ANTIGRAVITY_ERROR_CODES.protocolError,
            message: 'Antigravity 单轮请求次数已达上限',
          });
          return;
        }

        // 回合中没找到落点的插话（agy 一直没收尾当前回复，或刚好在回合结束时才到）：这一轮答完后接着发
        const late = admitSteers();
        if (late) {
          turnClosed = false;
          sendPrompt(late.blocks, late.ids);
          continue;
        }

        // 全部结束：若仍是默认标题且是首轮，用用户首句截断补上标题（不发任何标题模型请求）
        if (opts.isFirstTurn) {
          const title = firstSentenceTitle(opts.userText, opts.firstAttachmentName);
          if (title) maybeUpdateTitle(title);
        }

        pushEvent({ kind: 'turnEnd', stopReason: mapStopReason(promptRes.stopReason) });
        return;
      }

      // 取消收尾：清理半截工具与已输出文案
      turnClosed = true;
      flushBatches();
      if (openBatch) maybeCloseOpenBatch('cancelled');
      flushBufferedAssistantText(true);
      pushEvent({ kind: 'error', message: '已取消' });
    } catch (e) {
      turnClosed = true;
      flushBatches();
      if (openBatch) maybeCloseOpenBatch('cancelled');
      flushBufferedAssistantText(true);
      if (opts.signal.aborted) {
        pushEvent({ kind: 'error', message: '已取消' });
      } else {
        const translated = translateAcpError(e);
        pushEvent({
          kind: 'error',
          code: translated.code,
          message: translated.message,
        });
      }
    } finally {
      turnClosed = true;
      if (cancelTimer) clearTimeout(cancelTimer);
      opts.signal.removeEventListener('abort', onAbort);
      unregister();
      turnDone = true;
      const w = wake;
      wake = undefined;
      w?.();
    }
  })();

  while (!turnDone || queue.length > 0) {
    if (queue.length > 0) {
      yield queue.shift()!;
      continue;
    }
    await new Promise<void>(resolve => { wake = resolve; });
  }
  await runWorker;
}
