/**
 * 子代理要用到的循环与调度器接缝：历史 id（RunOptions.sessionId）与执行身份（toolContext.sessionId）不同的一次循环。
 *
 *  - 锁组（BatchOptions.lockGroup）：只换锁请求的 group 与 session: claim 的键，路径、事件、执行身份不跟着换；
 *    持着父组 session 写的调用里再经同一个调度器发起另一组的只读调用，不死锁。
 *  - 工具白名单是每轮现判的谓词：运行中才注册的工具列表侧、执行侧都拦。
 *  - 一次调用的位置（哪条 assistant 消息的第几个）：toolStart 事件与 ToolContext.call 给的是同一对值。
 *  - 卸载跟执行身份走：大结果落在执行会话的卸载桶里，file_read 读得回。
 *
 * 断言看工具侧 Trace、锁表快照、真实文件与落库内容。每个用例自己建调度器、自己的数据根。
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAgentLoop, type LoopEvent } from '../src/minisd/agent/loop';
import { OffloadEngine } from '../src/minisd/agent/offload';
import { ToolScheduler, type ScheduledCall, type SchedulerEvent } from '../src/minisd/tools/scheduler';
import { fileReadTool } from '../src/minisd/tools/files';
import type { ToolCallIdentity, ToolContext, ToolExecutor } from '../src/minisd/tools/types';
import type { AgentProvider, StreamRequest } from '../src/minisd/providers/types';
import type { AgentStreamEvent } from '../src/shared/types';
import {
  Gate, ScriptProvider, Trace, allowAll, collect, fxPure, fxRead, fxUnknown, fxWrite, gatedTool, loopEnv, settle, toolEndOf, toolTurn,
  untilWaiting, withDeadline,
} from './scheduler-fixture';

/** 一个用例的环境：loopEnv（库、数据根、注册表）加自己的调度器、trace 与一张按入参 gate 指名的闸表。 */
function mkEnv(label: string) {
  const env = loopEnv(label);
  const scheduler = new ToolScheduler();
  const trace = new Trace();
  const gates = new Map<string, Gate>();
  const gateOf = (input: Record<string, unknown>): Gate | undefined => gates.get(String(input.gate));
  for (const mk of [fxRead, fxWrite, fxUnknown, fxPure]) env.tools.register(mk({ trace, gateOf }));
  return {
    ...env, scheduler, trace, locks: scheduler.locks,
    gate(name: string): Gate { const g = new Gate(); gates.set(name, g); return g; },
    ctx(sessionId: string): ToolContext { return { sessionId, paths: env.paths, permissions: allowAll }; },
    /** 没有会话行的历史 id，名下先落一条 user 消息（子代理的历史就是这个样子）。 */
    newHistory(): string {
      const id = env.store.newId();
      env.store.appendMessage({ id: env.store.newId(), sessionId: id, role: 'user', parts: [{ type: 'text', value: '任务' }], createdAt: env.store.nowEpoch(), streamInterruptCount: 0 });
      return id;
    },
  };
}

function call(id: string, name: string, input: Record<string, unknown> = {}): ScheduledCall {
  return { toolUseId: id, name, input: JSON.stringify({ tag: id, tool_title: id, ...input }) };
}

describe('调度器：锁组（BatchOptions.lockGroup）', () => {
  it('不给时 group 与 session claim 都是 ctx.sessionId；给了只换这两样，路径 claim、事件的 sessionId、执行身份仍是 ctx.sessionId', async () => {
    const e = mkEnv('lg-keys');
    const P = e.newSession();
    const gate = e.gate('g');
    const pathClaimOf = (claims: string[]): string => claims.find(c => c.startsWith('path:'))!;

    const events: SchedulerEvent[] = [];
    const plain = e.scheduler.runBatch({ calls: [call('W0', 'fx_write', { path: 'a.txt', content: 'zero', gate: 'g' })], registry: e.tools, ctx: e.ctx(P) });
    await e.trace.until('W0:enter');
    const held0 = e.locks.snapshot().held;
    expect(held0.map(h => h.group)).toEqual([P]);
    expect(held0[0].claims).toContain(`session:${P}`);
    const wsClaim = pathClaimOf(held0[0].claims);
    gate.open();
    await withDeadline(plain, 3000, '缺省组的写');

    const gate2 = e.gate('g2');
    const grouped = e.scheduler.runBatch({
      calls: [call('W1', 'fx_write', { path: 'a.txt', content: 'one', gate: 'g2' })], registry: e.tools, ctx: e.ctx(P), lockGroup: 'H',
      onEvent: ev => { events.push(ev); },
    });
    await e.trace.until('W1:enter');
    const held1 = e.locks.snapshot().held;
    expect(held1.map(h => h.group)).toEqual(['H']);
    expect(held1[0].claims).toContain('session:H');
    expect(held1[0].claims).not.toContain(`session:${P}`);
    // 同一个相对路径仍解析到执行会话的工作区：锁的路径与缺省组时是同一条
    expect(pathClaimOf(held1[0].claims)).toBe(wsClaim);
    gate2.open();
    const [r] = await withDeadline(grouped, 3000, '另一组的写');

    expect(r.outcome.success).toBe(true);
    expect(readFileSync(join(e.paths.workspaceOf(P), 'a.txt'), 'utf8')).toBe('one');
    expect(events.length).toBeGreaterThan(0);
    expect(events.every(ev => ev.sessionId === P)).toBe(true);
    expect(events.find(ev => ev.kind === 'queued')).toMatchObject({ claims: expect.arrayContaining(['session:H', wsClaim]) });
  });

  it('一次调用持着父组的 session 写，期间在它里面经同一个调度器发起的另一组只读调用立即拿到锁；父同批排在后面的调用仍等它出门', async () => {
    const e = mkEnv('lg-nested');
    const P = e.newSession();
    writeFileSync(join(e.paths.workspaceOf(P), 'a.txt'), '父工作区里的内容', 'utf8');
    let heldWhileInner: { group: string; label: string }[] = [];
    // 与 subagent_run 同样的声明：非并发安全 = barrier，持着 session:<父> 的写直到返回
    const delegate: ToolExecutor = {
      definition: { name: 'fx_delegate', description: 'F04 fixture: 持锁期间再发起调用', parameters: { tool_title: { type: 'string', description: 't' } }, required: [] },
      scheduling: { readOnly: true, concurrencySafe: false, sideEffects: 'network' },
      async execute(_input, ctx) {
        e.trace.log('D:enter');
        const inner = await e.scheduler.runBatch({
          calls: [call('IR', 'fx_read', { path: 'a.txt' }), call('IP', 'fx_pure')], registry: e.tools,
          ctx: { sessionId: ctx.sessionId, paths: ctx.paths, permissions: allowAll }, lockGroup: 'H',
          onEvent: ev => { if (ev.kind === 'started' && ev.toolUseId === 'IR') heldWhileInner = e.locks.snapshot().held.map(h => ({ group: h.group, label: h.label })); },
        });
        e.trace.log('D:exit');
        return { output: inner.map(r => r.outcome.output).join(' | '), success: inner.every(r => r.outcome.success) };
      },
    };
    e.tools.register(delegate);

    const results = await withDeadline(
      e.scheduler.runBatch({ calls: [call('D', 'fx_delegate'), call('R2', 'fx_read', { path: 'a.txt' })], registry: e.tools, ctx: e.ctx(P) }),
      3000, '委派形状的批次（没有 lockGroup 时子调用等父的 session 写，父等子调用：死锁）');

    expect(results.map(r => [r.call.toolUseId, r.outcome.success])).toEqual([['D', true], ['R2', true]]);
    expect(results[0].outcome.output).toBe('父工作区里的内容 | IP ok');
    // 子调用拿到锁那一刻，父那次调用还持着它的锁
    expect(heldWhileInner.map(h => h.group)).toEqual([P, 'H', 'H']);
    expect(heldWhileInner[0].label).toContain('fx_delegate');
    // 父同批里排在后面的读：等委派出门才进门
    expect(e.trace.at('IR:exit')).toBeLessThan(e.trace.at('D:exit'));
    expect(e.trace.at('D:exit')).toBeLessThan(e.trace.at('R2:enter'));
  });

  it('持着父组 session 写的调用里，另一组发起一个路径不合法的只读调用（解析失败 = barrier，session 取写）：写的是自己组的键，立即落定，不等父', async () => {
    const e = mkEnv('lg-nested-barrier');
    const P = e.newSession();
    const queued: SchedulerEvent[] = [];
    let heldWhileInner: string[] = [];
    e.tools.register({
      definition: { name: 'fx_delegate', description: 'F04 fixture: 持锁期间再发起调用', parameters: { tool_title: { type: 'string', description: 't' } }, required: [] },
      scheduling: { readOnly: true, concurrencySafe: false, sideEffects: 'network' },
      async execute(_input, ctx) {
        const [bad] = await e.scheduler.runBatch({
          calls: [call('BAD', 'fx_read', { path: '../escape.txt' })], registry: e.tools,
          ctx: { sessionId: ctx.sessionId, paths: ctx.paths, permissions: allowAll }, lockGroup: 'H',
          onEvent: ev => {
            if (ev.kind === 'queued') queued.push(ev);
            if (ev.kind === 'started') heldWhileInner = e.locks.snapshot().held.map(h => h.group);
          },
        });
        return { output: `${bad.end} started=${bad.started} success=${bad.outcome.success}`, success: true };
      },
    });

    const [d] = await withDeadline(
      e.scheduler.runBatch({ calls: [call('D', 'fx_delegate')], registry: e.tools, ctx: e.ctx(P) }),
      3000, '委派形状的调用（子调用的 session 写若取父的键，它等父、父等它：死锁）');

    // 前提：这次只读调用确实被规划成了 barrier，除了 session 写没有别的 claim
    expect(queued).toMatchObject([{ toolUseId: 'BAD', barrier: true, claims: ['session:H'] }]);
    // 它拿到锁、进了 execute（在那里以同一个路径错失败），此刻父那次调用还持着父组的 session 写
    expect(heldWhileInner).toEqual([P, 'H']);
    expect(e.trace.has('BAD:enter')).toBe(true);
    expect(d.outcome).toEqual({ output: 'completed started=true success=false', success: true });
  });

  it('别的会话往同一工作区写不受锁组影响：挡不挡、谁先谁后与缺省组时逐笔相同', async () => {
    /** 持有者以会话 P 的身份跑一个未声明工具（按规则持着 P 工作区子树的写）；会话 C 往 P 的工作区里写一个文件。 */
    const scenario = async (label: string, lockGroup: string | undefined) => {
      const e = mkEnv(label);
      const P = e.newSession(); const C = e.newSession();
      const target = join(e.paths.workspaceOf(P), 'x.txt');
      const gate = e.gate('g');
      const holder = e.scheduler.runBatch({
        calls: [call('HOLD', 'fx_unknown', { gate: 'g' })], registry: e.tools, ctx: e.ctx(P), ...(lockGroup ? { lockGroup } : {}),
      });
      await e.trace.until('HOLD:enter');
      const writer = e.scheduler.runBatch({ calls: [call('CW', 'fx_write', { path: target, content: 'C 写的' })], registry: e.tools, ctx: e.ctx(C) });
      const waiting = await untilWaiting(e.locks, 'CW');
      await settle();
      const enteredEarly = e.trace.has('CW:enter');
      gate.open();
      await withDeadline(Promise.all([holder, writer]), 3000, `${label} 收尾`);
      return {
        foreignBlocked: waiting.foreignBlocked, blockedByHolder: waiting.blockedBy?.includes('HOLD') ?? false, enteredEarly,
        lines: e.trace.lines, content: readFileSync(target, 'utf8'),
      };
    };
    const plain = await scenario('lg-ws-plain', undefined);
    const grouped = await scenario('lg-ws-group', 'H');

    expect(grouped).toEqual(plain);
    expect(grouped).toMatchObject({ foreignBlocked: true, blockedByHolder: true, enteredEarly: false, content: 'C 写的' });
    expect(grouped.lines.indexOf('HOLD:exit')).toBeLessThan(grouped.lines.indexOf('CW:enter'));
  });
});

describe('循环：历史 id 与执行身份不同', () => {
  it('它的只读批次不被同一个执行会话上另一组持有的 session 写挡住；路径按执行身份解析', async () => {
    const e = mkEnv('loop-group');
    const P = e.newSession();
    const H = e.newHistory();
    writeFileSync(join(e.paths.workspaceOf(P), 'a.txt'), '父工作区里的内容', 'utf8');
    const gate = e.gate('g');
    // 父组的 barrier（未声明工具）：持着 session:<P> 的写，闸没开就不出门
    const holder = e.scheduler.runBatch({ calls: [call('HOLD', 'fx_unknown', { gate: 'g' })], registry: e.tools, ctx: e.ctx(P) });
    await e.trace.until('HOLD:enter');

    const provider = new ScriptProvider([toolTurn([
      { id: 'R', name: 'fx_read', input: { tag: 'R', path: 'a.txt', tool_title: '读' } },
      { id: 'N', name: 'fx_pure', input: { tag: 'N', tool_title: '查' } },
    ])]);
    const events = await withDeadline(collect(runAgentLoop(e.store, {
      sessionId: H, provider, tools: e.tools, toolContext: e.ctx(P), systemPrompt: 'sys', scheduler: e.scheduler,
    })), 3000, '历史 id 与执行身份不同的循环（父组的 session 写还持着）');

    expect(e.trace.has('HOLD:exit')).toBe(false);
    expect(toolEndOf(events, 'R')).toMatchObject({ success: true, output: '父工作区里的内容' });
    expect(toolEndOf(events, 'N')).toMatchObject({ success: true });
    expect(events.at(-1)).toEqual({ kind: 'turnEnd', stopReason: 'endTurn' });
    // 过程落在历史 id 名下，执行会话的记录没有多出东西
    expect(e.store.listMessages(H).map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(e.store.listMessages(P)).toHaveLength(1);
    gate.open();
    await withDeadline(holder, 3000, '父组的 barrier 收尾');
  });

  it('两个 id 相等（主代理）时锁组就是会话 id：同会话另一批持着 session 写，这一批的读照旧要等', async () => {
    const e = mkEnv('loop-same');
    const P = e.newSession();
    writeFileSync(join(e.paths.workspaceOf(P), 'a.txt'), 'x', 'utf8');
    const gate = e.gate('g');
    const holder = e.scheduler.runBatch({ calls: [call('HOLD', 'fx_unknown', { gate: 'g' })], registry: e.tools, ctx: e.ctx(P) });
    await e.trace.until('HOLD:enter');

    const provider = new ScriptProvider([toolTurn([{ id: 'R', name: 'fx_read', input: { tag: 'R', path: 'a.txt', tool_title: '读' } }])]);
    const done = collect(runAgentLoop(e.store, { sessionId: P, provider, tools: e.tools, toolContext: e.ctx(P), systemPrompt: 'sys', scheduler: e.scheduler }));
    const waiting = await untilWaiting(e.locks, '/R/');
    expect(waiting.group).toBe(P);
    expect(e.trace.has('R:enter')).toBe(false);
    gate.open();
    await withDeadline(Promise.all([holder, done]), 3000, '同组收尾');
    expect(e.trace.at('HOLD:exit')).toBeLessThan(e.trace.at('R:enter'));
  });

  it('卸载跟执行身份走：大结果落在执行会话的卸载桶里，下一轮按桩上的路径用 file_read 读得回', async () => {
    const e = mkEnv('offload-id');
    e.tools.register(fileReadTool);
    const P = e.newSession();
    const H = e.newHistory();
    writeFileSync(join(e.paths.workspaceOf(P), 'big.txt'), 'W'.repeat(25_000), 'utf8');
    const provider = new ScriptProvider([
      toolTurn([{ id: 'R1', name: 'file_read', input: { path: 'big.txt', tool_title: '读大文件' } }]),
      toolTurn([{ id: 'R2', name: 'file_read', input: { path: '/var/minis/offloads/R1.txt', tool_title: '读回' } }]),
    ]);
    const events = await withDeadline(collect(runAgentLoop(e.store, {
      sessionId: H, provider, tools: e.tools, toolContext: e.ctx(P), systemPrompt: 'sys', scheduler: e.scheduler,
      offloadEngine: new OffloadEngine(e.paths),
    })), 5000, '卸载再读回');

    expect(events.filter(ev => ev.kind === 'offloaded')).toEqual([{ kind: 'offloaded', toolUseId: 'R1', relativePath: 'offloads/R1.txt' }]);
    expect(existsSync(join(e.paths.sessionBucket(P, 'offloads'), 'R1.txt'))).toBe(true);
    expect(existsSync(join(e.paths.sessionBucket(H, 'offloads'), 'R1.txt'))).toBe(false);
    const stored = e.store.listMessages(H).flatMap(m => m.parts)
      .filter(p => p.type === 'toolResult').map(p => p.value as { toolUseId: string; output: string; success: boolean });
    expect(stored.map(r => [r.toolUseId, r.success])).toEqual([['R1', true], ['R2', true]]);
    expect(stored[0].output).toContain('[CONTEXT OFFLOADED: offloads/R1.txt (25000 字符)]');
    // 读回的是原文，没有被再卸载成一个新桩
    expect(stored[1].output).toBe('W'.repeat(25_000));
  });
});

/** 记下每次请求列给模型的工具名。 */
class RecordingProvider implements AgentProvider {
  readonly name = 'recording'; readonly modelId = 'fake';
  readonly listed: string[][] = [];
  constructor(private turns: AgentStreamEvent[][]) {}
  async *streamAgentMessage(req: StreamRequest): AsyncIterable<AgentStreamEvent> {
    this.listed.push(req.tools.map(t => t.name).sort());
    const turn = this.turns[this.listed.length - 1] ?? [{ kind: 'textDelta', text: '完成' }, { kind: 'done', stopReason: 'endTurn' }];
    for (const ev of turn) yield ev;
  }
}

describe('循环：工具白名单是每轮现判的谓词', () => {
  it('运行中才注册的工具不在白名单里：下一轮不列给模型，模型照样叫它也不执行；白名单里的照常', async () => {
    const e = mkEnv('predicate');
    const P = e.newSession();
    let lateRan = 0;
    const late: ToolExecutor = {
      definition: { name: 'late_tool', description: '运行中才注册', parameters: { tool_title: { type: 'string', description: 't' } }, required: [] },
      scheduling: { readOnly: true, concurrencySafe: true, sideEffects: 'none' },
      async execute() { lateRan += 1; return { output: '不该被调用', success: true }; },
    };
    // 白名单里的工具执行时往活的注册表里加一个新工具（MCP 台在运行中连上就是这样）
    e.tools.register({
      definition: { name: 'allowed', description: '白名单里的', parameters: { tool_title: { type: 'string', description: 't' } }, required: [] },
      scheduling: { readOnly: true, concurrencySafe: true, sideEffects: 'none' },
      async execute() { e.tools.register(late); return { output: 'ok', success: true }; },
    });
    const allow = new Set(['allowed', 'fx_pure']);
    const provider = new RecordingProvider([
      toolTurn([{ id: 'A', name: 'allowed', input: { tool_title: '第一步' } }]),
      toolTurn([{ id: 'L', name: 'late_tool', input: { tool_title: '叫新工具' } }, { id: 'N', name: 'fx_pure', input: { tag: 'N', tool_title: '查' } }]),
    ]);
    const events = await withDeadline(collect(runAgentLoop(e.store, {
      sessionId: P, provider, tools: e.tools, toolContext: e.ctx(P), systemPrompt: 'sys', scheduler: e.scheduler,
      excludedToolNames: { has: name => !allow.has(name) },
    })), 5000, '谓词白名单');

    // 前提：新工具确实已在注册表里
    expect(e.tools.get('late_tool')).toBe(late);
    expect(provider.listed).toEqual([['allowed', 'fx_pure'], ['allowed', 'fx_pure'], ['allowed', 'fx_pure']]);
    expect(lateRan).toBe(0);
    // 改锚（申报）：旧——toolEnd 只有 toolUseId / success / output；新——多带 status（与这一步落库的 toolResult.status 同一个值，界面靠它认出被停下的）；意图不变：白名单外的调用不执行，文案不变
    expect(toolEndOf(events, 'L')).toEqual({ kind: 'toolEnd', toolUseId: 'L', success: false, output: '本会话没有启用工具 late_tool，没有执行', status: 'failed' });
    expect(toolEndOf(events, 'A')).toMatchObject({ success: true, output: 'ok' });
    expect(toolEndOf(events, 'N')).toMatchObject({ success: true });
  });
});

describe('一次调用的位置：哪条 assistant 消息的第几个', () => {
  /** 记下自己被调用时的 ctx.call。 */
  function spyTool(seen: ToolCallIdentity[]): ToolExecutor {
    return {
      definition: { name: 'spy', description: '记下调用身份', parameters: { tool_title: { type: 'string', description: 't' } }, required: [] },
      scheduling: { readOnly: true, concurrencySafe: true, sideEffects: 'none' },
      async execute(_input, ctx) { seen.push(ctx.call!); return { output: 'ok', success: true }; },
    };
  }

  it('toolUseId 逐轮重复、同批重复时，toolStart 的 messageId / index 与工具收到的 ctx.call 是同一对值，指向刚落库的那条 assistant 消息', async () => {
    const e = mkEnv('position');
    const seen: ToolCallIdentity[] = [];
    e.tools.register(spyTool(seen));
    const P = e.newSession();
    const turn = (n: number): AgentStreamEvent[] => toolTurn(Array.from({ length: n }, () => ({ id: 'call_0', name: 'spy', input: { tool_title: '步骤' } })));
    const events: LoopEvent[] = await withDeadline(collect(runAgentLoop(e.store, {
      sessionId: P, provider: new ScriptProvider([turn(2), turn(1)]), tools: e.tools, toolContext: e.ctx(P), systemPrompt: 'sys', scheduler: e.scheduler,
    })), 5000, '两轮同 id 的调用');

    const withTools = e.store.listMessages(P).filter(m => m.role === 'assistant' && m.parts.some(p => p.type === 'toolUse'));
    expect(withTools).toHaveLength(2);
    const [m1, m2] = withTools.map(m => m.id);
    expect(m1).not.toBe(m2);
    const starts = events.flatMap(ev => (ev.kind === 'toolStart' ? [[ev.toolUseId, ev.messageId, ev.index]] : []));
    expect(starts).toEqual([['call_0', m1, 0], ['call_0', m1, 1], ['call_0', m2, 0]]);
    // 工具侧：同批两个并发执行，先后不定，按 (messageId, index) 排好再比
    const fromCtx = seen.map(c => [c.toolUseId, c.messageId, c.index]).sort((a, b) => starts.findIndex(s => s[1] === a[1] && s[2] === a[2]) - starts.findIndex(s => s[1] === b[1] && s[2] === b[2]));
    expect(fromCtx).toEqual(starts);
    // 那条消息在 toolStart 之前已经落库并通知过
    const firstStart = events.findIndex(ev => ev.kind === 'toolStart');
    expect(events[firstStart - 1]).toEqual({ kind: 'messagePersisted', messageId: m1 });
  });

  it('调度器：BatchOptions.messageId 原样填进这一批每次调用的 ctx.call', async () => {
    const e = mkEnv('position-sched');
    const seen: ToolCallIdentity[] = [];
    e.tools.register(spyTool(seen));
    const P = e.newSession();
    await e.scheduler.runBatch({ calls: [call('b', 'spy'), call('c', 'spy')], registry: e.tools, ctx: e.ctx(P), messageId: 'M-1' });
    expect(seen.map(c => [c.toolUseId, c.messageId, c.index]).sort()).toEqual([['b', 'M-1', 0], ['c', 'M-1', 1]]);
  });
});

describe('调度器：另一组的只读调用与父组排队的写', () => {
  it('父同批里排在委派后面等着的写，不挡另一组对同一文件的读', async () => {
    const e = mkEnv('lg-queued-write');
    const P = e.newSession();
    const target = join(e.paths.workspaceOf(P), 'a.txt');
    writeFileSync(target, '旧', 'utf8');
    const gate = e.gate('g');
    e.tools.register(gatedTool({
      name: 'fx_barrier', trace: e.trace, gateOf: () => gate,
      scheduling: { readOnly: true, concurrencySafe: false, sideEffects: 'network' },
    }));
    // 父批：barrier 持着 session 写；后面的写在等它（同组、更早入队、仍在等）
    const parent = e.scheduler.runBatch({
      calls: [call('B', 'fx_barrier'), call('PW', 'fx_write', { path: 'a.txt', content: '新' })], registry: e.tools, ctx: e.ctx(P),
    });
    await e.trace.until('B:enter');
    await untilWaiting(e.locks, 'PW');

    const [r] = await withDeadline(
      e.scheduler.runBatch({ calls: [call('IR', 'fx_read', { path: 'a.txt' })], registry: e.tools, ctx: e.ctx(P), lockGroup: 'H' }),
      3000, '另一组的读（父组有一个写在排队）');
    expect(r.outcome).toMatchObject({ success: true, output: '旧' });
    expect(e.trace.has('PW:enter')).toBe(false);
    gate.open();
    await withDeadline(parent, 3000, '父批收尾');
    expect(readFileSync(target, 'utf8')).toBe('新');
  });
});
