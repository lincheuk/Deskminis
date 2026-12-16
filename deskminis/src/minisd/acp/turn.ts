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
import type { AcpClient } from './client';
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

interface OpenToolBatch {
  messageId: string;
  calls: TrackedToolCall[];
  results: Map<number, ScheduledResult>;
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
  let sawCancelStopReason = false;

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

  const settleCallInOpenBatch = (call: TrackedToolCall, forcedCancelled = false): void => {
    if (!openBatch || call.batchIndex === undefined || call.settledEmitted) return;
    if (!forcedCancelled && call.status !== 'completed' && call.status !== 'failed') return;

    call.settledEmitted = true;
    const isCancel = forcedCancelled;
    const isSuccess = !isCancel && call.status === 'completed';
    const rawOut = extractToolOutputText(call.content, call.rawOutput);
    const output = isCancel ? (rawOut ? `${rawOut}\n[已取消]` : '[已取消]') : (rawOut || (isSuccess ? '（已完成）' : '工具执行失败'));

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
    const end = isCancel ? 'cancelled-before-start' : 'completed';
    const status = isCancel ? 'cancelled' : isSuccess ? 'success' : 'failed';
    opts.recorder.journal.settled(
      { sessionId: opts.sessionId, index: call.batchIndex, toolUseId: call.toolCallId },
      { end, started: !isCancel, outcome },
    );
    pushEvent({ kind: 'toolEnd', toolUseId: call.toolCallId, success: isSuccess, output, status });
    openBatch.results.set(call.batchIndex, {
      call: { toolUseId: call.toolCallId, name: call.name, input: call.inputJson },
      outcome,
      end,
      started: !isCancel,
      waitedMs: Math.max(0, Date.now() - call.startedMs),
    });
  };

  const maybeCloseOpenBatch = (forcedCancelled = false): void => {
    if (!openBatch) return;
    if (forcedCancelled) {
      for (const call of openBatch.calls) settleCallInOpenBatch(call, true);
    }
    if (openBatch.results.size < openBatch.calls.length) return;

    const orderedResults: ScheduledResult[] = [];
    const resultParts: ContentPart[] = [];
    for (let i = 0; i < openBatch.calls.length; i++) {
      const r = openBatch.results.get(i)!;
      orderedResults.push(r);
      const status = r.end === 'cancelled-before-start' ? 'cancelled' : r.outcome.success ? 'success' : 'failed';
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
    if (!forcedCancelled) {
      flushPendingPlan();
      flushBatches();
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
          settleCallInOpenBatch(c, false);
        }
      }
      maybeCloseOpenBatch(false);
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
      settleCallInOpenBatch(call, false);
      maybeCloseOpenBatch(false);
    }
  };

  const handleUpdate = (update: AcpSessionUpdatePayload): void => {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = extractTextFromChunk(update.content);
        if (text) {
          textBuf += text;
          pushEvent({ kind: 'textDelta', text });
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = extractTextFromChunk(update.content);
        if (text) {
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
        break;
      }
      default:
        break;
    }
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

  let steerWake: (() => void) | undefined;
  const unregister = opts.registerTurnHooks({
    onUpdate: handleUpdate,
    onPermission: handlePermission,
    onSteerArrived: () => {
      steerWake?.();
      steerWake = undefined;
    },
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
      let currentBlocks: AcpContentBlock[] = opts.promptBlocks;
      let admittedHistoryIds: ReadonlySet<string> | undefined;

      while (true) {
        if (opts.signal.aborted) break;
        const promptRes = await opts.client.prompt(opts.agySessionId, currentBlocks);

        if (admittedHistoryIds && admittedHistoryIds.size > 0 && promptRes.stopReason !== 'cancelled' && !opts.signal.aborted) {
          opts.steer.delivered(admittedHistoryIds);
          admittedHistoryIds = undefined;
        }

        if (promptRes.stopReason === 'cancelled' || opts.signal.aborted) {
          sawCancelStopReason = true;
          break;
        }

        // 先落定本段所有在途工具与文案
        flushBatches();
        if (openBatch) maybeCloseOpenBatch(false);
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

        // 若运行中收到了补充指示（steer），先落库用户补充消息，再在同一 agy_session_id 发下一轮 prompt
        if (opts.steer.hasPending()) {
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
          if (admitted.length > 0) {
            const ids = new Set<string>();
            const nextBlocks: AcpContentBlock[] = [];
            for (const item of admitted) {
              if (item.historyMessageId) ids.add(item.historyMessageId);
              if (item.text.trim()) nextBlocks.push({ type: 'text', text: item.text });
            }
            if (nextBlocks.length > 0) {
              admittedHistoryIds = ids;
              currentBlocks = nextBlocks;
              continue;
            }
            if (ids.size > 0) opts.steer.delivered(ids);
          }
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
      flushBatches();
      if (openBatch) maybeCloseOpenBatch(true);
      flushBufferedAssistantText(true);
      if (sawCancelStopReason || opts.signal.aborted) {
        const msg = opts.signal.aborted && cancelCauseOf(opts.signal) === 'user-stop'
          ? '已取消'
          : (opts.signal.aborted ? '已取消' : '已取消');
        pushEvent({ kind: 'error', message: msg });
      }
    } catch (e) {
      if (opts.signal.aborted || sawCancelStopReason) {
        flushBatches();
        if (openBatch) maybeCloseOpenBatch(true);
        flushBufferedAssistantText(true);
        pushEvent({ kind: 'error', message: '已取消' });
      } else {
        flushBatches();
        if (openBatch) maybeCloseOpenBatch(true);
        flushBufferedAssistantText(true);
        const translated = translateAcpError(e);
        pushEvent({
          kind: 'error',
          code: translated.code,
          message: translated.message,
        });
      }
    } finally {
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
