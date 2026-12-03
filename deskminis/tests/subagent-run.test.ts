/**
 * 子代理的子运行层（agent/subagent.ts、tools/subagent.ts）：脚本化的供应商直接驱动，真调度器、真网关（PermissionGatewayImpl +
 * PermissionBroker，按 index.ts 的接法）、真存储、真运行账本。父循环照 index.ts 的写法起（带记录器），子代理经 ctx.runSubagent 进来。
 *
 * 引擎自带的假供应商每个实例只发一次工具调用，整机测试里子代理只会回一句话；需要子代理多轮、调工具、要批准的行为都在这一层测。
 * 子代理从哪些槽位起跑（childSlots）是纯函数，单独一组。
 * 父与子共用同一个供应商实例（生产上子代理取父此刻在用的槽位），脚本按请求先后吐：父第一轮 → 子各轮 → 父后续各轮。
 */
import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { runAgentLoop, type LoopEvent } from '../src/minisd/agent/loop';
import { childSlots, runSubagent } from '../src/minisd/agent/subagent';
import { SUBAGENT_GUIDANCE, PLAN_GUIDANCE, TOOL_OUTPUT_RULE, createStableCache, subagentSystemPrompt } from '../src/minisd/agent/system-prompt';
import { buildDisciplineBlock } from '../src/minisd/agent/model-discipline';
import { buildAssistantBlock } from '../src/minisd/assistants/prompt';
import { trimForRequest } from '../src/minisd/agent/prune';
import { checkClaims, defaultToolKindOf } from '../src/minisd/agent/compact-meta';
import { toAgentMessage } from '../src/minisd/agent/agent-message';
import { createRunRecorder } from '../src/minisd/agent/run-recorder';
import { LiveTails } from '../src/minisd/agent/live-tails';
import { RunLedger } from '../src/minisd/store/run-ledger';
import { ChatStore } from '../src/minisd/store/chat-store';
import { openDb } from '../src/minisd/store/db';
import { MinisPaths } from '../src/minisd/paths';
import { ToolRegistry } from '../src/minisd/tools/registry';
import { ToolScheduler } from '../src/minisd/tools/scheduler';
import { fileEditTool, fileReadTool, fileWriteTool } from '../src/minisd/tools/files';
import { officeReadTool, officeWriteTool } from '../src/minisd/tools/office';
import { fileGlobTool, fileGrepTool, fileListTool } from '../src/minisd/tools/search';
import { memoryGetTool, memoryWriteTool } from '../src/minisd/tools/memory';
import { planUpdateTool } from '../src/minisd/tools/plan';
import { makeWebFetchTool } from '../src/minisd/tools/web';
import { makeWebSearchTool } from '../src/minisd/tools/web-search';
import { ShellManager, makeShellTool } from '../src/minisd/tools/shell';
import { subagentRunTool } from '../src/minisd/tools/subagent';
import type { PermissionClass, PermissionLevel } from '../src/minisd/tools/permissions';
import type { PermissionRequest } from '../src/minisd/tools/types';
import { ProviderError, type AgentProvider, type StreamRequest } from '../src/minisd/providers/types';
import type { AgentStreamEvent, ContentPart, RawMessage } from '../src/shared/types';
import { SUBAGENT_RESULT_MAX, SUBAGENT_TOOLS, SUBAGENT_TOOL_NAME, type AgentFrame } from '../src/shared/subagent';
import { isRunEndFrame } from '../src/shared/event-stream';
import { mkStack, type Stack } from './permission-stack-fixture';
import { fakeShellSpawn, mcpOn, toolTurn, waitFor, withDeadline } from './scheduler-fixture';
import { recoverOn } from './run-recovery-fixture';
import { stripComments } from './strip-comments';

// ---------- 环境 ----------

/** 子代理的系统提示里那段助手规则（index.ts 取的是 buildAssistantBlock(assistantOf(父会话))）。 */
const ASSISTANT_BLOCK = buildAssistantBlock({ name: '严谨助手', rules: '所有结论都要给出处。' });
const CHILD_MARK = '你是 DeskMinis 的子代理';
const MODEL = 'claude-sub-test';

function mkEnv(label: string, levels?: Partial<Record<PermissionClass, PermissionLevel>>) {
  const root = mkdtempSync(join(tmpdir(), `dm-sub-${label}-`));
  const file = join(root, 'minis.db');
  const db = openDb(file);
  const store = new ChatStore(db);
  const paths = new MinisPaths(root);
  const tools = new ToolRegistry();
  const sh = fakeShellSpawn();
  // 与 index.ts 同一套内置工具：白名单之外的（写、shell、记忆、计划、委派自己）也都在表里，才测得出白名单
  for (const t of [
    fileReadTool, fileWriteTool, fileEditTool, officeReadTool, officeWriteTool, fileListTool, fileGlobTool, fileGrepTool,
    makeShellTool(new ShellManager({ spawnImpl: sh.spawnImpl })), memoryWriteTool, memoryGetTool, makeWebFetchTool(), makeWebSearchTool(() => undefined),
    planUpdateTool, subagentRunTool,
  ]) tools.register(t);
  const scheduler = new ToolScheduler();
  const stack = mkStack({ levels });
  const ledger = new RunLedger(db, { warn: () => undefined });
  const P = store.createSession().id;
  paths.ensureSessionDirs(P);
  /** 工作区之外的一个文件：读它要问（file-read askOnce）。 */
  const outsideDir = mkdtempSync(join(tmpdir(), `dm-sub-out-${label}-`));
  const outside = (name: string, content = `${name} 的内容`): string => { const p = join(outsideDir, name); writeFileSync(p, content, 'utf8'); return p; };
  return { root, file, db, store, paths, tools, scheduler, stack, ledger, P, sh, outside };
}
type Env = ReturnType<typeof mkEnv>;

type Step = AgentStreamEvent[] | ((req: StreamRequest, signal?: AbortSignal) => AsyncIterable<AgentStreamEvent>);
const text = (t: string): AgentStreamEvent[] => [{ kind: 'textDelta', text: t }, { kind: 'done', stopReason: 'endTurn' }];

/** 按请求先后吐脚本；记下每次请求。父与子共用这一个实例。 */
class Script implements AgentProvider {
  readonly name = 'script'; readonly modelId = MODEL;
  readonly requests: StreamRequest[] = [];
  constructor(private steps: Step[]) {}
  async *streamAgentMessage(req: StreamRequest, signal?: AbortSignal): AsyncIterable<AgentStreamEvent> {
    this.requests.push(req);
    const s = this.steps[this.requests.length - 1] ?? text('完成');
    if (Array.isArray(s)) { for (const e of s) yield e; } else yield* s(req, signal);
  }
  /** 子代理发的请求（系统提示是子代理那一份）。 */
  child(): StreamRequest[] { return this.requests.filter(r => String(r.systemPrompt).includes(CHILD_MARK)); }
}

interface ParentRun { events: LoopEvent[]; frames: AgentFrame[]; runId: string }

/** 像 index.ts 那样起父运行：beginRun → 落 user 消息 → 带记录器跑循环（toolContext 带 runSubagent）→ 终止事件时落终态。 */
function runParent(e: Env, provider: AgentProvider, o: { controller?: AbortController; onFrame?: (f: AgentFrame) => void; sandboxNoRead?: () => readonly string[] | undefined } = {}): Promise<ParentRun> {
  const controller = o.controller ?? new AbortController();
  const handle = e.ledger.beginRun({ sessionId: e.P, origin: { kind: 'user' } });
  handle.started(() => e.store.appendMessage({
    id: e.store.newId(), sessionId: e.P, role: 'user', parts: [{ type: 'text', value: '开始' }], createdAt: e.store.nowEpoch(), streamInterruptCount: 0,
  }));
  const recorder = createRunRecorder(e.ledger, handle.ref, { signal: controller.signal, warn: () => undefined });
  const frames: AgentFrame[] = [];
  return (async () => {
    const events: LoopEvent[] = [];
    for await (const ev of runAgentLoop(e.store, {
      sessionId: e.P, provider, tools: e.tools, systemPrompt: 'sys', signal: controller.signal, scheduler: e.scheduler, recorder,
      toolContext: {
        sessionId: e.P, paths: e.paths, permissions: e.stack.gateway, signal: controller.signal, sandboxNoRead: o.sandboxNoRead,
        runSubagent: call => runSubagent({
          store: e.store, sessionId: e.P, paths: e.paths, permissions: e.stack.gateway, signal: controller.signal, sandboxNoRead: o.sandboxNoRead,
          systemPrompt: ctx => subagentSystemPrompt(buildDisciplineBlock(ctx.modelId, {}), ASSISTANT_BLOCK),
          loop: { provider, tools: e.tools, scheduler: e.scheduler },
          emit: f => { frames.push(f); o.onFrame?.(f); },
        }, call),
      },
    })) {
      events.push(ev);
      if (ev.kind === 'turnEnd') handle.end({ state: 'completed', reason: ev.stopReason });
      else if (ev.kind === 'error') handle.end(controller.signal.aborted ? { state: 'cancelled', reason: 'user-stop' } : { state: 'failed', reason: 'error', detail: ev.message });
    }
    return { events, frames, runId: handle.ref.runId };
  })();
}

/** 与 chat.cancel 同一顺序：先了结这个会话的全部卡，再 abort，中间没有 await。 */
function cancel(e: Env, controller: AbortController): void {
  e.stack.broker.settleWhere(x => x.req.sessionId === e.P, { reason: 'cancelled', cause: 'user-stop' });
  controller.abort('user-stop');
}

/** 每张卡发出后按 decision 答复（下一个宏任务）。 */
function autoAnswer(stack: Stack, decision: 'allow-once' | 'allow-session' | 'deny'): void {
  const orig = stack.wire.broadcast.bind(stack.wire);
  stack.wire.broadcast = (m: string, p: unknown) => {
    orig(m, p);
    if (m === 'permission.request') setTimeout(() => stack.broker.respond((p as { requestId: string }).requestId, decision), 0);
  };
}

const sub = (input: Record<string, unknown>, id = 'call_0') => toolTurn([{ id, name: SUBAGENT_TOOL_NAME, input }]);
const partsOf = (m: RawMessage, type: string): any[] => m.parts.filter(p => p.type === type).map(p => p.value);
const results = (msgs: RawMessage[]): any[] => msgs.flatMap(m => partsOf(m, 'toolResult'));
const textOf = (m: RawMessage): string => partsOf(m, 'text').join('');
/** 父会话里带工具调用的 assistant 消息。 */
const callers = (e: Env): RawMessage[] => e.store.listMessages(e.P).filter(m => m.role === 'assistant' && partsOf(m, 'toolUse').length > 0);
const subagentIds = (e: Env): string[] => (e.db.prepare('SELECT id FROM subagents WHERE session_id=?').all(e.P) as { id: string }[]).map(r => r.id);
const locksIdle = (e: Env) => e.scheduler.locks.snapshot();

// ---------- 用例 ----------

describe('子代理从哪些槽位起跑（childSlots）', () => {
  const slot = (label: string) => ({ provider: { modelId: label } as unknown as AgentProvider, label });
  const [A, B, C] = [slot('A'), slot('B'), slot('C')];
  const start = () => childSlots({ provider: A.provider, primaryLabel: 'A', fallbackChain: [B, C] });
  const labels = (s: ReturnType<ReturnType<typeof childSlots>['current']>) => [s.primaryLabel, ...s.fallbackChain!.map(x => x.label)];
  const hop = (to: string, cause?: 'capability' | 'requestBudget' | 'outputLimit' | 'contextOverflow') =>
    ({ kind: 'fallback' as const, from: '', to, reason: '', ...(cause ? { cause } : {}) });

  it('父没降级：整条链原样', () => {
    const s = start();
    expect(labels(s.current())).toEqual(['A', 'B', 'C']);
    expect(s.current().provider).toBe(A.provider);
  });

  it('父因故障降级（不带 cause）：子代理跳过坏掉的槽位，从接手的那个起跑', () => {
    const s = start();
    s.fallback(hop('B'));
    expect(labels(s.current())).toEqual(['B', 'C']);
    expect(s.current().provider).toBe(B.provider);
  });

  it('父只是这一轮用不了而换走（能力、固定开销、输出额度、上下文满）：首槽位没坏，子代理照样从它起跑', () => {
    for (const cause of ['capability', 'requestBudget', 'outputLimit', 'contextOverflow'] as const) {
      const s = start();
      s.fallback(hop('B', cause));
      expect(labels(s.current())).toEqual(['A', 'B', 'C']);
    }
  });

  it('先按能力换走、再因故障降级：只去掉真坏了的那个', () => {
    const s = start();
    s.fallback(hop('B', 'capability'));
    s.fallback(hop('C'));
    expect(labels(s.current())).toEqual(['A', 'C']);
  });
});

describe('子运行：过程只进子历史，父历史只多一对调用与结果', () => {
  it('子代理读父工作区的文件、回一段结论：父只多一对调用与结果；子历史是任务、它的步骤与结论；发给模型的工具恰好是白名单的七个', async () => {
    const e = mkEnv('basic');
    writeFileSync(join(e.paths.workspaceOf(e.P), 'notes.txt'), '超时设置在第 42 行', 'utf8');
    const p = new Script([
      sub({ tool_title: '查超时', task: '找出超时设置在哪' }),
      toolTurn([{ id: 'c1', name: 'file_read', input: { path: 'notes.txt', tool_title: '读笔记' } }]),
      text('结论：在 notes.txt 第 42 行。'),
      text('好的'),
    ]);
    const r = await withDeadline(runParent(e, p), 5000, '一次委派');

    const parent = e.store.listMessages(e.P);
    expect(parent.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(partsOf(parent[1], 'toolUse').map(u => u.name)).toEqual([SUBAGENT_TOOL_NAME]);
    expect(results(parent)).toEqual([{
      toolUseId: 'call_0', output: '子代理「查超时」做完了。它交回的要点：\n结论：在 notes.txt 第 42 行。', success: true, status: 'success',
    }]);
    expect(textOf(parent[3])).toBe('好的');

    const child = e.store.listSubagentMessages(e.P, parent[1].id, 0)!;
    expect(child.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(textOf(child[0])).toBe('找出超时设置在哪');
    // 相对路径按父会话的工作区解析
    expect(results(child)).toMatchObject([{ toolUseId: 'c1', success: true, output: expect.stringContaining('超时设置在第 42 行') }]);
    expect(textOf(child[3])).toBe('结论：在 notes.txt 第 42 行。');
    expect(child.every(m => m.sessionId === e.P)).toBe(true);
    expect(subagentIds(e)).toHaveLength(1);

    // 发给模型的工具定义：子代理恰好七个，父的工具表里有委派工具
    expect(p.child()).toHaveLength(2);
    for (const req of p.child()) expect(req.tools.map(t => t.name).sort()).toEqual([...SUBAGENT_TOOLS].sort());
    expect(p.requests[0].tools.map(t => t.name)).toContain(SUBAGENT_TOOL_NAME);
    // 子代理的系统提示：自己的一段 + 工具结果规则 + 按模型的纪律块 + 助手规则
    const sys = String(p.child()[0].systemPrompt);
    expect(sys).toBe(subagentSystemPrompt(buildDisciplineBlock(MODEL, {}), ASSISTANT_BLOCK));
    for (const need of [TOOL_OUTPUT_RULE, buildDisciplineBlock(MODEL, {}), '所有结论都要给出处。', '不能写文件、执行命令', '看不到主代理与用户的对话', '不超过 1500 字']) expect(sys).toContain(need);

    // 事件：只有包了一层的两种，键是「那条消息的第 0 个调用」
    const key = `${parent[1].id}:0`;
    expect(r.frames.map(f => [f.agent, f.event.kind])).toEqual([
      [key, 'messagePersisted'], [key, 'messagePersisted'], [key, 'messagePersisted'], [key, 'messagePersisted'], [key, 'end'],
    ]);
    expect(r.frames.filter(f => f.event.kind === 'messagePersisted').map(f => (f.event as { messageId: string }).messageId)).toEqual(child.map(m => m.id));
    expect(r.frames.at(-1)!.event).toEqual({ kind: 'end', success: true });
    // 父循环的事件流里没有子代理的终态
    expect(r.events.filter(ev => ev.kind === 'turnEnd' || ev.kind === 'error')).toEqual([{ kind: 'turnEnd', stopReason: 'endTurn' }]);
    // 账本里只有父的那一行委派
    const execs = e.db.prepare('SELECT session_id, tool_name FROM tool_executions').all();
    expect(execs).toEqual([{ session_id: e.P, tool_name: SUBAGENT_TOOL_NAME }]);
  });

  it('白名单是硬的：子代理硬调 shell_execute / file_write / subagent_run / 中途注册的 MCP 工具都不执行，下一轮也不列给它', async () => {
    const e = mkEnv('whitelist');
    const mcp = mcpOn(e.tools, [{ name: 'probe', description: '探针', inputSchema: { type: 'object', properties: {} } }] as never);
    const p = new Script([
      sub({ tool_title: '越权尝试', task: '试试看' }),
      async function* () {
        // 子代理第一轮请求发出之后、它的调用执行之前，MCP 台连上、工具进了活的注册表
        await mcp.manager.ensureForRun();
        yield* toolTurn([
          { id: 's', name: 'shell_execute', input: { command: 'echo hi', tool_title: '跑命令' } },
          { id: 'w', name: 'file_write', input: { path: 'x.txt', content: 'x', tool_title: '写文件' } },
          { id: 'n', name: SUBAGENT_TOOL_NAME, input: { task: '嵌套', tool_title: '嵌套' } },
          { id: 'm', name: 'mcp__srv__probe', input: { tool_title: '调 MCP' } },
        ]);
      },
      text('都做不了'),
      text('好'),
    ]);
    await withDeadline(runParent(e, p), 5000, '越权的子代理');

    expect(e.tools.get('mcp__srv__probe')).toBeDefined();
    const caller = callers(e)[0];
    const child = e.store.listSubagentMessages(e.P, caller.id, 0)!;
    expect(results(child).map(x => [x.toolUseId, x.success, x.output])).toEqual([
      ['s', false, '本会话没有启用工具 shell_execute，没有执行'],
      ['w', false, '本会话没有启用工具 file_write，没有执行'],
      ['n', false, `本会话没有启用工具 ${SUBAGENT_TOOL_NAME}，没有执行`],
      ['m', false, '本会话没有启用工具 mcp__srv__probe，没有执行'],
    ]);
    expect(e.sh.spawns).toHaveLength(0);
    expect(existsSync(join(e.paths.workspaceOf(e.P), 'x.txt'))).toBe(false);
    expect(mcp.clients.every(c => c.callLog.length === 0)).toBe(true);
    expect(subagentIds(e)).toHaveLength(1);
    expect(e.stack.wire.cards()).toEqual([]);
    for (const req of p.child()) expect(req.tools.map(t => t.name).sort()).toEqual([...SUBAGENT_TOOLS].sort());
    await mcp.manager.disposeAll();
  });

  it('白名单里的每个工具都是只读声明、不是 barrier、resources() 只给读（以后往白名单里加写工具，这条先红）', () => {
    const e = mkEnv('meta');
    for (const name of SUBAGENT_TOOLS) {
      const t = e.tools.get(name)!;
      expect(t, name).toBeDefined();
      expect(t.scheduling, name).toMatchObject({ readOnly: true, concurrencySafe: true });
      expect(['none', 'network']).toContain(t.scheduling!.sideEffects);
      const claims = t.scheduling!.resources?.({ path: 'a.txt', pattern: '*', url: 'https://example.com', query: 'q' }, { sessionId: e.P, paths: e.paths }) ?? [];
      expect(claims.every(c => c.mode === 'read'), name).toBe(true);
    }
  });
});

describe('子运行：交回的结果', () => {
  it('超长的结论截到整条 2000 字符并写明截掉了多少；这条结果在三级修剪下都原样留着', async () => {
    const e = mkEnv('long');
    const body = '甲'.repeat(5000);
    const p = new Script([sub({ tool_title: '长报告', task: '写个长报告' }), text(body), text('收到')]);
    await withDeadline(runParent(e, p), 5000, '长结论');
    const [r] = results(e.store.listMessages(e.P));
    const head = '子代理「长报告」做完了。它交回的要点：\n';
    expect(r.success).toBe(true);
    expect(r.output.length).toBe(SUBAGENT_RESULT_MAX);
    expect(r.output.startsWith(head + '甲甲甲')).toBe(true);
    const kept = r.output.slice(head.length).split('甲').length - 1;
    expect(r.output.endsWith(`\n……后面还有 ${5000 - kept} 字没有交回；需要就把问题收窄后再委派，或按上面的出处自己读。`)).toBe(true);

    // 修剪：这条结果放在很早的位置（第 1 级、第 2 级的保留条数之外），第 3 级的裁剪门槛之下——三级都不动它
    const history = e.store.listMessages(e.P).map(toAgentMessage);
    for (let i = 0; i < 20; i++) history.push({ role: i % 2 ? 'assistant' : 'user', parts: [{ type: 'text', value: `后续 ${i}` }] });
    for (const level of [1, 2, 3] as const) {
      const out = trimForRequest(history, level).history;
      const kept2 = out.flatMap(m => m.parts).filter(x => x.type === 'toolResult').map(x => (x.value as { output: string }).output);
      expect(kept2, `第 ${level} 级`).toEqual([r.output]);
    }
  });

  it('子代理的回复被输出上限截断、续写成两条消息：交回的是接起来的整段，开头的结论不丢', async () => {
    const e = mkEnv('continued');
    const p = new Script([
      sub({ tool_title: '续写', task: '写结论' }),
      [{ kind: 'textDelta', text: '结论：是同一个原因。依据在 a.log 第' }, { kind: 'done', stopReason: 'maxTokens' }],
      text(' 12 行。'),
      text('收到'),
    ]);
    await withDeadline(runParent(e, p), 5000, '续写');
    expect(results(e.store.listMessages(e.P))).toMatchObject([{ success: true, output: '子代理「续写」做完了。它交回的要点：\n结论：是同一个原因。依据在 a.log 第 12 行。' }]);
  });

  it('截断处落在代理对中间时少留一个码元，不留下半个字符', async () => {
    // 前面多垫 0 个或 1 个字符，两次里必有一次的截断处正落在某个表情的高半个之后
    const outputs: string[] = [];
    for (const pad of [0, 1]) {
      const e = mkEnv(`pair${pad}`);
      const p = new Script([sub({ tool_title: '表情', task: '回一串表情' }), text('x'.repeat(pad) + '😀'.repeat(3000)), text('收到')]);
      await withDeadline(runParent(e, p), 5000, '表情结论');
      outputs.push(results(e.store.listMessages(e.P))[0].output);
    }
    for (const out of outputs) expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(outputs.map(o => o.length).sort()).toEqual([SUBAGENT_RESULT_MAX - 1, SUBAGENT_RESULT_MAX]);
  });

  it('30 次请求用完：按没做完交回，写原因与它停下前的最后一段输出', async () => {
    const e = mkEnv('turns');
    const steps: Step[] = [sub({ tool_title: '查不完', task: '一直查' })];
    for (let i = 0; i < 30; i++) {
      const turn = toolTurn([{ id: `g${i}`, name: 'file_glob', input: { pattern: `*.x${i}`, tool_title: '找文件' } }]);
      steps.push(i === 28 ? [{ kind: 'textDelta', text: '查到一半' }, ...turn] : turn);
    }
    steps.push(text('知道了'));
    const p = new Script(steps);
    const r = await withDeadline(runParent(e, p), 15000, '30 回合的子代理');
    expect(p.child()).toHaveLength(30);
    expect(results(e.store.listMessages(e.P))).toMatchObject([{
      success: false, status: 'failed', output: '子代理「查不完」没有做完，原因：已达最大回合数 30\n它停下前的最后一段输出：\n查到一半',
    }]);
    expect(r.frames.at(-1)!.event).toEqual({ kind: 'end', success: false });
  });

  it('模型请求失败：按没做完交回，没有输出时写「没有」', async () => {
    const e = mkEnv('fail');
    const p = new Script([
      sub({ tool_title: '请求失败', task: '查一下' }),
      // eslint-disable-next-line require-yield
      async function* () { throw new ProviderError('请求被拒绝（模拟）', { status: 400 }); },
      text('知道了'),
    ]);
    await withDeadline(runParent(e, p), 5000, '请求失败的子代理');
    const [r] = results(e.store.listMessages(e.P));
    expect(r.success).toBe(false);
    expect(r.output).toMatch(/^子代理「请求失败」没有做完，原因：.*请求被拒绝（模拟）/);
    expect(r.output.endsWith('\n它停下前的最后一段输出：\n没有')).toBe(true);
  });

  it('task 为空：退回一句怎么改，不开记录、不发事件、不请求模型', async () => {
    const e = mkEnv('empty');
    const p = new Script([sub({ tool_title: '空任务', task: '   ' }), text('好')]);
    const r = await withDeadline(runParent(e, p), 5000, '空任务');
    expect(results(e.store.listMessages(e.P))).toMatchObject([{
      success: false, output: '没有委派：task 为空。请写出完整的任务说明（目标、已知前提、范围、要它回答什么）再调用。',
    }]);
    expect(subagentIds(e)).toEqual([]);
    expect(e.store.listSubagentMessages(e.P, callers(e)[0].id, 0)).toBeNull();
    expect(r.frames).toEqual([]);
    expect(p.child()).toEqual([]);
  });
});

describe('子运行：身份是「哪条消息的第几个调用」，与 toolUseId 无关', () => {
  it('两轮的 toolUseId 都是 call_0：两条映射各自对得上，各读各的记录，事件的键不同', async () => {
    const e = mkEnv('dup-rounds');
    const p = new Script([
      sub({ tool_title: '甲', task: '任务甲' }), text('甲的结论'),
      sub({ tool_title: '乙', task: '任务乙' }), text('乙的结论'),
      text('都好了'),
    ]);
    const r = await withDeadline(runParent(e, p), 5000, '两轮同 id 的委派');
    const [m1, m2] = callers(e);
    expect(subagentIds(e)).toHaveLength(2);
    expect(textOf(e.store.listSubagentMessages(e.P, m1.id, 0)![0])).toBe('任务甲');
    expect(textOf(e.store.listSubagentMessages(e.P, m2.id, 0)![0])).toBe('任务乙');
    expect(results(e.store.listMessages(e.P)).map(x => x.output)).toEqual([
      '子代理「甲」做完了。它交回的要点：\n甲的结论', '子代理「乙」做完了。它交回的要点：\n乙的结论',
    ]);
    expect([...new Set(r.frames.map(f => f.agent))]).toEqual([`${m1.id}:0`, `${m2.id}:0`]);
  });

  it('同一条消息里两个 toolUseId 都是空串：按次序 0、1 各有各的记录；两张卡的 agent.key 不同，且一个一个做', async () => {
    const e = mkEnv('dup-empty');
    autoAnswer(e.stack, 'allow-once');
    const a = e.outside('a.txt'); const b = e.outside('b.txt');
    const p = new Script([
      toolTurn([
        { id: '', name: SUBAGENT_TOOL_NAME, input: { tool_title: '读甲', task: '读 a' } },
        { id: '', name: SUBAGENT_TOOL_NAME, input: { tool_title: '读乙', task: '读 b' } },
      ]),
      toolTurn([{ id: '', name: 'file_read', input: { path: a, tool_title: '读' } }]), text('a 读完了'),
      toolTurn([{ id: '', name: 'file_read', input: { path: b, tool_title: '读' } }]), text('b 读完了'),
      text('好'),
    ]);
    await withDeadline(runParent(e, p), 5000, '同批空 id 的两个委派');
    const [m] = callers(e);
    expect(subagentIds(e)).toHaveLength(2);
    expect(textOf(e.store.listSubagentMessages(e.P, m.id, 0)![0])).toBe('读 a');
    expect(textOf(e.store.listSubagentMessages(e.P, m.id, 1)![0])).toBe('读 b');
    const cards = e.stack.wire.of('permission.request').map(x => x.params.req);
    expect(cards.map(c => [c.detail, c.agent])).toEqual([[a, { key: `${m.id}:0`, title: '读甲' }], [b, { key: `${m.id}:1`, title: '读乙' }]]);
    expect(results(e.store.listMessages(e.P)).map(x => x.output)).toEqual([
      '子代理「读甲」做完了。它交回的要点：\na 读完了', '子代理「读乙」做完了。它交回的要点：\nb 读完了',
    ]);
  });
});

describe('子运行：调度与锁', () => {
  it('「委派 + shell」同批：子代理的读在委派持锁期间立即拿到锁，shell 等委派出门再跑，整批正常跑完、锁全放', async () => {
    const e = mkEnv('with-shell', { readonly: 'bypass', gated: 'bypass' });
    writeFileSync(join(e.paths.workspaceOf(e.P), 'notes.txt'), '内容', 'utf8');
    let shellAtEnd = -1;
    const p = new Script([
      toolTurn([
        { id: 'd', name: SUBAGENT_TOOL_NAME, input: { tool_title: '先查', task: '读 notes.txt' } },
        { id: 's', name: 'shell_execute', input: { command: 'echo done', tool_title: '跑命令' } },
      ]),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: 'notes.txt', tool_title: '读' } }]),
      text('读到了'),
      text('都好了'),
    ]);
    void e.sh.untilCommands(1, 5000).then(() => e.sh.commands[0].reply('done'));
    await withDeadline(runParent(e, p, { onFrame: f => { if (f.event.kind === 'end') shellAtEnd = e.sh.commands.length; } }), 8000, '委派与 shell 同批');
    const [d, s] = results(e.store.listMessages(e.P));
    expect(d).toMatchObject({ toolUseId: 'd', success: true, output: '子代理「先查」做完了。它交回的要点：\n读到了' });
    expect(s).toMatchObject({ toolUseId: 's', success: true });
    expect(results(e.store.listSubagentMessages(e.P, callers(e)[0].id, 0)!)).toMatchObject([{ success: true, output: expect.stringContaining('内容') }]);
    // 子代理做完那一刻 shell 还没进门
    expect(shellAtEnd).toBe(0);
    expect(locksIdle(e)).toEqual({ held: [], waiting: [] });
  });
});

describe('子运行：权限', () => {
  it('子代理读工作区外的文件：卡的 sessionId 是父、带 agent；广播、补发（待批卡快照）与审计里都原样带着', async () => {
    const e = mkEnv('perm-card');
    const x = e.outside('x.txt');
    const p = new Script([
      sub({ tool_title: '读外部文件', task: '读 x' }),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: x, tool_title: '读' } }]),
      text('读到了'), text('好'),
    ]);
    const done = runParent(e, p);
    await waitFor('卡片发出', () => e.stack.wire.cards().length === 1);
    const key = `${callers(e)[0].id}:0`;
    const agent = { key, title: '读外部文件' };
    const [card] = e.stack.wire.of('permission.request');
    expect(card.params.req).toMatchObject({ sessionId: e.P, kind: 'file-read', detail: x, agent });
    expect(e.stack.broker.deliver().map(v => v.req)).toMatchObject([{ sessionId: e.P, detail: x, agent }]);
    expect(e.stack.audit.of('permission.request', card.params.requestId)[0].payload.req).toMatchObject({ sessionId: e.P, agent });
    e.stack.broker.respond(card.params.requestId, 'allow-once');
    await withDeadline(done, 5000, '批准之后收尾');
    expect(results(e.store.listMessages(e.P))[0].success).toBe(true);
  });

  it('不弹卡就拒掉的请求（计划档拒写之类的规则拦截）记审计时同样带 agent', async () => {
    const e = mkEnv('perm-denied', { 'file-read': 'notAllowed' });
    const x = e.outside('y.txt');
    const p = new Script([
      sub({ tool_title: '被拦的读', task: '读 y' }),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: x, tool_title: '读' } }]),
      text('读不了'), text('好'),
    ]);
    await withDeadline(runParent(e, p), 5000, '被规则拦下的读');
    const key = `${callers(e)[0].id}:0`;
    expect(e.stack.audit.of('permission.denied').map(r => r.payload.req)).toMatchObject([{ sessionId: e.P, detail: x, agent: { key, title: '被拦的读' } }]);
  });

  it('「本会话允许」父子共用：子代理批过的，主代理不再问；主代理批过的，子代理不再问', async () => {
    // 子 → 父
    const e1 = mkEnv('grant-c2p');
    autoAnswer(e1.stack, 'allow-session');
    const x = e1.outside('x.txt', '外部 x');
    const p1 = new Script([
      sub({ tool_title: '子先读', task: '读 x' }),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: x, tool_title: '读' } }]), text('读到了'),
      toolTurn([{ id: 'pr', name: 'file_read', input: { path: x, tool_title: '主代理读' } }]),
      text('好'),
    ]);
    await withDeadline(runParent(e1, p1), 5000, '子代理先批');
    expect(e1.stack.wire.of('permission.request').map(c => c.params.req.agent?.title)).toEqual(['子先读']);
    expect(results(e1.store.listMessages(e1.P)).map(r => [r.toolUseId, r.success])).toEqual([['call_0', true], ['pr', true]]);

    // 父 → 子
    const e2 = mkEnv('grant-p2c');
    autoAnswer(e2.stack, 'allow-session');
    const y = e2.outside('y.txt', '外部 y');
    const p2 = new Script([
      toolTurn([{ id: 'pr', name: 'file_read', input: { path: y, tool_title: '主代理读' } }]),
      sub({ tool_title: '子后读', task: '读 y' }),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: y, tool_title: '读' } }]), text('读到了'),
      text('好'),
    ]);
    await withDeadline(runParent(e2, p2), 5000, '主代理先批');
    expect(e2.stack.wire.of('permission.request').map(c => c.params.req.agent)).toEqual([undefined]);
    const child = e2.store.listSubagentMessages(e2.P, callers(e2)[1].id, 0)!;
    expect(results(child)).toMatchObject([{ success: true, output: expect.stringContaining('外部 y') }]);
  });

  it('带不带 agent 授权键相同（直接对真网关）', async () => {
    for (const first of [true, false]) {
      const s = mkStack();
      const base: PermissionRequest = { kind: 'file-read', detail: '/elsewhere/k.txt', sessionId: 'S1', toolTitle: '读' };
      const tagged: PermissionRequest = { ...base, agent: { key: 'M:0', title: '子代理' } };
      const asked = s.gateway.decide(first ? tagged : base);
      await waitFor('卡片', () => s.wire.cards().length === 1);
      s.broker.respond(s.wire.cards()[0], 'allow-session');
      expect((await asked).decision).toBe('allow');
      expect(await s.gateway.decide(first ? base : tagged)).toEqual({ decision: 'allow', via: 'session-grant' });
      expect(s.wire.cards()).toHaveLength(1);
    }
  });

  it('源码守卫：子代理的转发层转了 PermissionGateway 的每个方法', () => {
    const types = stripComments(readFileSync(join(__dirname, '../src/minisd/tools/types.ts'), 'utf8'));
    const body = /export interface PermissionGateway \{([\s\S]*?)\n\}/.exec(types)![1];
    const methods = [...body.matchAll(/^\s*(\w+)\??\(/gm)].map(m => m[1]);
    expect(methods.sort()).toEqual(['check', 'decide', 'hasBridgeGrant', 'isPlanMode', 'noteDenied', 'revokeGrant']);
    const src = stripComments(readFileSync(join(__dirname, '../src/minisd/agent/subagent.ts'), 'utf8'));
    const fwd = /function tagPermissions[\s\S]*?return \{([\s\S]*?)\n {2}\};/.exec(src)![1];
    // check 经盖过章的 decide 得出（引擎里 .check( 的调用点是固定的一处），其余逐个转给同名方法
    for (const m of methods) expect(fwd, m).toMatch(new RegExp(`\\b${m}: [^\\n]*inner\\.${m === 'check' ? 'decide' : m}\\(`));
    // 收请求的四个方法转出去的都是盖过章的请求（check 走不到工具的询问入口，靠这里守）
    for (const m of ['check', 'decide', 'noteDenied', 'revokeGrant']) expect(fwd, m).toMatch(new RegExp(`\\b${m}: [^\\n]*inner\\.\\w+\\(tag\\(req\\)`));
  });
});

describe('子运行：命令隔离', () => {
  it('开了命令隔离：子代理读「沙箱不许读」的位置照样弹卡（outsideSandbox、带 agent），按内容搜索跳过这些位置', async () => {
    // 读取完全免审的档位：沙箱外的这处要弹卡，只能是因为「沙箱不许读」交到了子代理的工具手里
    const e = mkEnv('sandbox', { 'file-read': 'bypass' });
    autoAnswer(e.stack, 'allow-once');
    const home = dirname(e.outside('notes.txt', '口令 不在这里'));
    const ssh = join(home, '.ssh');
    mkdirSync(ssh);
    writeFileSync(join(ssh, 'x'), '口令 在这里', 'utf8');
    const p = new Script([
      sub({ tool_title: '查口令', task: '找口令' }),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: join(ssh, 'x'), tool_title: '读' } }]),
      toolTurn([{ id: 'g', name: 'file_grep', input: { pattern: '口令', path: home, tool_title: '搜' } }]),
      text('查完了'), text('好'),
    ]);
    await withDeadline(runParent(e, p, { sandboxNoRead: () => [ssh] }), 5000, '开了命令隔离的子代理');
    const key = `${callers(e)[0].id}:0`;
    expect(e.stack.wire.of('permission.request').map(c => c.params.req)).toMatchObject([
      { sessionId: e.P, kind: 'file-read', detail: join(ssh, 'x'), outsideSandbox: true, agent: { key, title: '查口令' } },
    ]);
    const [read, grep] = results(e.store.listSubagentMessages(e.P, callers(e)[0].id, 0)!);
    expect(read).toMatchObject({ toolUseId: 'r', success: true });
    expect(grep).toMatchObject({ toolUseId: 'g', success: true, output: expect.stringContaining('notes.txt') });
    expect(grep.output).not.toContain('口令 在这里');
    expect(grep.output).toContain('[已跳过 DeskMinis 数据目录与设为不许读的位置：.ssh]');
  });
});

describe('子运行：取消', () => {
  it('停在子代理的模型流里：父运行记 cancelled，委派结果 [已取消]，半截回复落进子历史，锁全放', async () => {
    const e = mkEnv('cancel-stream');
    const controller = new AbortController();
    let streaming = false;
    const p = new Script([
      sub({ tool_title: '慢查', task: '慢慢查' }),
      async function* (_req, signal) {
        yield { kind: 'textDelta', text: '查到一半' };
        streaming = true;
        await new Promise<void>(r => signal!.addEventListener('abort', () => r(), { once: true }));
      },
    ]);
    const done = runParent(e, p, { controller });
    await waitFor('子代理在流式请求里', () => streaming);
    cancel(e, controller);
    const r = await withDeadline(done, 5000, '取消之后收尾');
    expect(results(e.store.listMessages(e.P))).toMatchObject([{ output: '[已取消]', success: false, status: 'cancelled' }]);
    // 被停下的不发 end（end 说不出「停下」）；整批以 toolEnd 收尾，status 是 cancelled，界面按它写「已停止」
    expect(r.frames.map(f => f.event.kind)).not.toContain('end');
    expect(r.events.find(ev => ev.kind === 'toolEnd')).toMatchObject({ success: false, output: '[已取消]', status: 'cancelled' });
    const child = e.store.listSubagentMessages(e.P, callers(e)[0].id, 0)!;
    expect(child.map(m => [m.role, textOf(m)])).toEqual([['user', '慢慢查'], ['assistant', '查到一半']]);
    expect(e.db.prepare('SELECT state FROM agent_runs WHERE id=?').get(r.runId)).toEqual({ state: 'cancelled' });
    expect(e.db.prepare('SELECT state FROM tool_executions WHERE run_id=?').all(r.runId)).toEqual([{ state: 'cancelled' }]);
    expect(locksIdle(e)).toEqual({ held: [], waiting: [] });
  });

  it('停在子代理的批准上：卡当场了结，父运行记 cancelled，锁全放', async () => {
    const e = mkEnv('cancel-card');
    const controller = new AbortController();
    const x = e.outside('x.txt');
    const p = new Script([
      sub({ tool_title: '等批准', task: '读 x' }),
      toolTurn([{ id: 'r', name: 'file_read', input: { path: x, tool_title: '读' } }]),
    ]);
    const done = runParent(e, p, { controller });
    await waitFor('卡片发出', () => e.stack.wire.cards().length === 1);
    const [id] = e.stack.wire.cards();
    cancel(e, controller);
    // 了结是同步的：abort 之前卡已经从待批里摘掉、广播了 resolved
    expect(e.stack.broker.pending()).toEqual([]);
    expect(e.stack.wire.of('permission.resolved', id)).toMatchObject([{ params: { reason: 'cancelled' } }]);
    const r = await withDeadline(done, 5000, '取消之后收尾');
    expect(results(e.store.listMessages(e.P))).toMatchObject([{ output: '[已取消]', status: 'cancelled' }]);
    expect(results(e.store.listSubagentMessages(e.P, callers(e)[0].id, 0)!)).toMatchObject([{ output: '[已取消]', success: false }]);
    expect(e.db.prepare('SELECT state FROM agent_runs WHERE id=?').get(r.runId)).toEqual({ state: 'cancelled' });
    expect(locksIdle(e)).toEqual({ held: [], waiting: [] });
  });

  it('同批第二个委派还在等组锁（没轮到）时取消：它不开记录、不发事件，两条结果都是 [已取消]，锁全放', async () => {
    const e = mkEnv('cancel-queued');
    const controller = new AbortController();
    let streaming = false;
    const p = new Script([
      toolTurn([
        { id: 'a', name: SUBAGENT_TOOL_NAME, input: { tool_title: '先做', task: '慢慢查' } },
        { id: 'b', name: SUBAGENT_TOOL_NAME, input: { tool_title: '后做', task: '轮不到' } },
      ]),
      async function* (_req, signal) {
        yield { kind: 'textDelta', text: '查到一半' };
        streaming = true;
        await new Promise<void>(r => signal!.addEventListener('abort', () => r(), { once: true }));
      },
    ]);
    const done = runParent(e, p, { controller });
    await waitFor('第一个子代理在流式请求里', () => streaming);
    cancel(e, controller);
    const r = await withDeadline(done, 5000, '取消之后收尾');
    const [m] = callers(e);
    expect(subagentIds(e)).toHaveLength(1);
    expect(e.store.listSubagentMessages(e.P, m.id, 1)).toBeNull();
    expect([...new Set(r.frames.map(f => f.agent))]).toEqual([`${m.id}:0`]);
    expect(results(e.store.listMessages(e.P)).map(x => [x.toolUseId, x.output, x.status])).toEqual([['a', '[已取消]', 'cancelled'], ['b', '[已取消]', 'cancelled']]);
    expect(p.child()).toHaveLength(1);
    expect(locksIdle(e)).toEqual({ held: [], waiting: [] });
  });
});

describe('子运行：事件', () => {
  it('messagePersisted 发出时那条消息已在库里；包过的帧不是运行终态，父的流式尾巴不受影响', async () => {
    const e = mkEnv('events');
    const seen: boolean[] = [];
    const p = new Script([
      sub({ tool_title: '查', task: '查一下' }),
      toolTurn([{ id: 'g', name: 'file_glob', input: { pattern: '*', tool_title: '找' } }]),
      text('查完了'), text('好'),
    ]);
    const r = await withDeadline(runParent(e, p, {
      onFrame: f => {
        if (f.event.kind !== 'messagePersisted') return;
        const [mid, index] = f.agent.split(':');
        const id = f.event.messageId;
        seen.push(e.store.listSubagentMessages(e.P, mid, Number(index))!.some(m => m.id === id));
      },
    }), 5000, '事件');
    expect(seen).toEqual([true, true, true, true]);

    // 照 index.ts 的 emitRunEvent 包成 chat.event，与父运行自己的 textDelta 交错喂给 LiveTails
    const run = { id: r.runId, generation: 1, epoch: 1 };
    const tails = new LiveTails();
    let seq = 0;
    tails.observe('chat.event', { sessionId: e.P, event: { kind: 'textDelta', text: '主代理正在说' }, run }, ++seq);
    for (const f of r.frames) {
      const params = { sessionId: e.P, event: f, run };
      expect(isRunEndFrame({ method: 'chat.event', params })).toBe(false);
      tails.observe('chat.event', params, ++seq);
    }
    expect(tails.list()).toMatchObject([{ runId: r.runId, text: '主代理正在说', seq }]);
  });
});

describe('子运行：恢复（F05）', () => {
  it('委派执行中模拟重启：父运行 interrupted，那一行结果未知并补了结果，没有活动行，账本里没有子历史 id', async () => {
    const e = mkEnv('recover');
    let snap = '';
    const p = new Script([
      sub({ tool_title: '查到一半被杀', task: '查一下' }),
      // 子代理的请求发出那一刻取一份已提交状态的副本：引擎在这一刻被杀
      async function* () { snap = join(e.root, 'snap.db'); e.db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`); yield* text('查完了'); },
      text('好'),
    ]);
    await withDeadline(runParent(e, p), 5000, '跑完（快照已取）');
    const childId = (new Database(snap, { readonly: true }).prepare('SELECT id FROM subagents').all() as { id: string }[]).map(x => x.id);
    expect(childId).toHaveLength(1);

    const g = recoverOn(snap);
    const runs = g.db.prepare('SELECT * FROM agent_runs WHERE session_id=?').all(e.P) as any[];
    expect(runs).toMatchObject([{ state: 'interrupted', active: null }]);
    const msgs = g.chat.listMessages(e.P);
    const last = msgs.at(-1)!;
    expect(last.role).toBe('user');
    expect(partsOf(last, 'toolResult')).toMatchObject([{ toolUseId: 'call_0', status: 'unknown', success: false }]);
    const ledgerRows = JSON.stringify([
      g.db.prepare('SELECT * FROM agent_runs').all(), g.db.prepare('SELECT * FROM tool_executions').all(), g.audits,
    ]);
    expect(ledgerRows).not.toContain(childId[0]);
    expect(g.db.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE active IS NOT NULL').get()).toEqual({ n: 0 });
  });
});

describe('子运行：压缩核对（3.11）', () => {
  /** 一段带一次成功委派的历史：主代理没读过任何文件，路径只在子代理交回的要点里。 */
  function history(): RawMessage[] {
    const m = (role: 'user' | 'assistant', parts: ContentPart[], i: number): RawMessage =>
      ({ id: `m${i}`, sessionId: 'S', role, parts, createdAt: i, updatedAt: i, sortOrder: i, streamInterruptCount: 0 });
    return [
      m('user', [{ type: 'text', value: '登录为什么会超时' }], 1),
      m('assistant', [{ type: 'toolUse', value: { toolUseId: 'call_0', name: SUBAGENT_TOOL_NAME, input: JSON.stringify({ tool_title: '查超时', task: '找出登录超时的原因' }) } }], 2),
      m('user', [{ type: 'toolResult', value: { toolUseId: 'call_0', output: '子代理「查超时」做完了。它交回的要点：\n结论：src/auth/session.ts 第 42 行把超时写死成 5 秒。', success: true, status: 'success' } }], 3),
      m('assistant', [{ type: 'text', value: '找到了' }], 4),
    ];
  }
  const part = (o: { done: string[]; files: string[] }) => ({
    form: 'structured' as const, goal: '查超时', constraints: [], current: '', todo: [], decisions: [], dropped: { items: 0, unknownSections: 0, unverified: 0 }, ...o,
  });

  it('只出现在委派结果里的路径：「查清了」条目与【涉及文件】留着；对同一路径的「已修改」陈述照旧被移除', () => {
    const h = history();
    const out = checkClaims(part({
      done: ['查清了 src/auth/session.ts 第 42 行把超时写死', '已修改 src/auth/session.ts 的超时'],
      files: ['src/auth/session.ts 超时写死的位置'],
    }), h, h.length - 1, defaultToolKindOf);
    expect(out.done).toEqual(['查清了 src/auth/session.ts 第 42 行把超时写死']);
    expect(out.files).toEqual(['src/auth/session.ts 超时写死的位置']);
  });

  it('失败的委派不算佐证；内置分类把委派算作只读', () => {
    const h = history();
    (h[2].parts[0].value as { success: boolean; status: string }).success = false;
    (h[2].parts[0].value as { success: boolean; status: string }).status = 'failed';
    const out = checkClaims(part({ done: ['查清了 src/auth/session.ts 第 42 行'], files: ['src/auth/session.ts'] }), h, h.length - 1, defaultToolKindOf);
    expect(out.done).toEqual([]);
    expect(out.files).toEqual([]);
    expect(defaultToolKindOf(SUBAGENT_TOOL_NAME)).toBe('read');
  });
});

describe('主代理的系统提示：委派指引', () => {
  it('接在计划指引后面、只进带工具的稳定段，恰好一次；说清什么时候委派、分工、摘要传接', () => {
    const stable = createStableCache('linux').get('s1', { bridgeGranted: false, modelId: 'm' });
    expect(stable.split(SUBAGENT_GUIDANCE)).toHaveLength(2);
    expect(stable).toContain(PLAN_GUIDANCE + '\n\n' + SUBAGENT_GUIDANCE + '\n\n');
    for (const need of [SUBAGENT_TOOL_NAME, '只需要结论', '每个子代理只交一件界定清楚的事', '看不到这段对话', '只能读和查', '按它给的出处自己读', '只写要点和文件位置', '按顺序逐个做', '两三步就能做完的事不要委派']) {
      expect(SUBAGENT_GUIDANCE, need).toContain(need);
    }
  });
});
