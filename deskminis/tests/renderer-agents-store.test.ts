/** 子代理在渲染端 store 里的那一小块：agentNow 小表、实时卡片上的位置、批准卡上的 agent，
 *  以及 StageChat 的 turns 确实是 lib/steps/turns 的 buildTurns 切出来的。
 *
 *  真 Pinia store、rpc 是进程内的桩；事件按引擎发出的顺序走：整条广播走 chat.event 的处理器（它先记运行、再交给 onEvent），
 *  批准卡走 permission.request 的处理器。子代理的事件是包了一层的 AgentFrame（shared/subagent），以父会话、父运行的身份发出。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick } from 'vue';
import { join } from 'node:path';
import { runSetup } from './sfc-setup';
import { dispatchStore, initStore, resetStoreRpc, type Chat } from './renderer-store-fixture';
import { agentState, collectAgents } from '../src/renderer/src/lib/agents/collect';
import { buildTurns } from '../src/renderer/src/lib/steps/turns';
import { createHistoryMarkdownCache } from '../src/renderer/src/lib/markdown/history-cache';
import { permsOf } from '../src/renderer/src/lib/perm/scope';
import { agentKey, SUBAGENT_TOOL_NAME, type AgentEvent, type AgentFrame } from '../src/shared/subagent';

const probe = vi.hoisted(() => {
  const handlers = new Map<string, (p: any) => unknown>();
  return { call: vi.fn(), on: vi.fn((method: string, handler: (p: any) => unknown) => { handlers.set(method, handler); }), handlers, lost: vi.fn(), connect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));

const RUN = { id: 'R1', generation: 1, epoch: 0 };
let chat: Chat;
beforeEach(async () => {
  resetStoreRpc(probe);
  chat = await initStore(probe);
  chat.activeId = 'S';
});

/** 引擎的一条回合广播：{ sessionId, run, event }。 */
const emit = (event: unknown, sessionId = 'S') => dispatchStore(probe, 'chat.event', { sessionId, run: RUN, event });
const input = (title: string) => JSON.stringify({ tool_title: title, task: `任务：${title}` });
const start = (messageId: string, index: number, toolUseId: string, title: string) =>
  emit({ kind: 'toolStart', toolUseId, name: SUBAGENT_TOOL_NAME, title, input: input(title), messageId, index });
const frame = (messageId: string, index: number, event: AgentEvent): AgentFrame => ({ kind: 'agent', agent: agentKey(messageId, index), event });
const persisted = (messageId: string, index: number, id: string) => emit(frame(messageId, index, { kind: 'messagePersisted', messageId: id }));
const ended = (messageId: string, index: number, success: boolean) => emit(frame(messageId, index, { kind: 'end', success }));
const askFor = (requestId: string, agent?: { key: string; title: string }, sessionId = 'S') =>
  dispatchStore(probe, 'permission.request', { requestId, req: { sessionId, kind: 'file-read', detail: '/etc/hosts', toolTitle: '读文件', ...(agent && { agent }) }, meta: { timeoutMs: 90000 } });

/** 界面会怎么说每一行：与宿主组件同一种拼法——行来自 collectAgents，进展取 agentNow，有没有卡在等经 permsOf 按 agent.key 对。 */
function states(): Record<string, string> {
  const waiting = permsOf(chat.pendingPerms, chat.activeId);
  return Object.fromEntries(collectAgents(chat.messages, chat.toolCards, true)
    .map(r => [r.title, agentState(r, chat.agentNow[r.key], waiting.some(p => p.agent?.key === r.key))]));
}
/** 主代理这个回合自己的东西：子代理的事件一样都不该动。 */
const parentSide = () => ({ text: chat.streamingText, thinking: chat.streamingThinking, cards: chat.toolCards.map(c => [c.toolUseId, c.success]), running: chat.running, midRun: chat.midRun, runs: [...chat.runningSessions], run: { ...chat.runOf.S } });

describe('一批两个委派，按引擎的事件顺序走到底', () => {
  it('行的状态一拍一拍跟着走；子代理的事件不碰主代理的正文、步骤卡、运行态', async () => {
    chat.messages = [{ id: 'u1', role: 'user', parts: [{ type: 'text', value: '分两路查' }], createdAt: 1 }];
    chat.running = true; chat.runningSessions = ['S'];
    await emit({ kind: 'textDelta', text: '我派两个子代理。' });
    // 父那条 assistant 落库（id 是 a1），随后整批的 toolStart 带着各自的位置
    await emit({ kind: 'messagePersisted', messageId: 'a1' });
    await start('a1', 0, 'call_0', '查前端');
    await start('a1', 1, 'call_1', '查网关');
    expect(chat.toolCards.map(c => [c.messageId, c.index])).toEqual([['a1', 0], ['a1', 1]]);
    expect(chat.agentNow).toEqual({});
    expect(states()).toEqual({ 查前端: 'queued', 查网关: 'queued' });

    const before = parentSide();
    // 第一个开始：任务说明落进它自己的记录，等于「开始了」
    await persisted('a1', 0, 'c1');
    expect(chat.agentNow).toEqual({ 'a1:0': { rev: 1 } });
    expect(states()).toEqual({ 查前端: 'running', 查网关: 'queued' });
    // 它每落一条消息，rev 加一（面板据此重取）
    await persisted('a1', 0, 'c2'); await persisted('a1', 0, 'c3');
    expect(chat.agentNow['a1:0']).toEqual({ rev: 3 });
    // 它要批准：卡在父会话名下，带着它的标识
    await askFor('P1', { key: 'a1:0', title: '查前端' });
    expect(states()).toEqual({ 查前端: 'waiting', 查网关: 'queued' });
    await dispatchStore(probe, 'permission.resolved', { requestId: 'P1', reason: 'answered' });
    expect(states()).toEqual({ 查前端: 'running', 查网关: 'queued' });
    // 第一个做完了：不用等整批的 toolEnd 就是完成；rev 不动
    await ended('a1', 0, true);
    expect(chat.agentNow['a1:0']).toEqual({ rev: 3, done: true });
    expect(states()).toEqual({ 查前端: 'ok', 查网关: 'queued' });
    // 轮到第二个，它没做完
    await persisted('a1', 1, 'd1');
    expect(states()).toEqual({ 查前端: 'ok', 查网关: 'running' });
    await ended('a1', 1, false);
    expect(chat.agentNow).toEqual({ 'a1:0': { rev: 3, done: true }, 'a1:1': { rev: 1, done: false } });
    expect(states()).toEqual({ 查前端: 'ok', 查网关: 'failed' });
    // 这一路上主代理这边一样没动：正文还在、还是那两张没结果的卡、回合还在跑、这次运行没被记成结束
    expect(parentSide()).toEqual(before);
    expect(before).toEqual({ text: '我派两个子代理。', thinking: '', cards: [['call_0', undefined], ['call_1', undefined]], running: true, midRun: false, runs: ['S'], run: { runId: 'R1', generation: 1, ended: false } });

    // 整批的结果回来：卡片上有了结果，状态改由结果说话
    await emit({ kind: 'toolEnd', toolUseId: 'call_0', success: true, output: '前端的要点' });
    await emit({ kind: 'toolEnd', toolUseId: 'call_1', success: false, output: '已达最大回合数 30' });
    expect(collectAgents(chat.messages, chat.toolCards, true).map(r => [r.key, r.status, r.output])).toEqual([['a1:0', 'ok', '前端的要点'], ['a1:1', 'failed', '已达最大回合数 30']]);
    expect(states()).toEqual({ 查前端: 'ok', 查网关: 'failed' });
  });

  // 这里只钉身份：行的 key 与 agentNow 的条目按位置分开。行的状态与要点仍按 toolUseId 配结果（定稿 8.2 未决）——
  // 这一回合里第二次 call_0 的 toolEnd 会记到第一张卡上，那是与步骤、计划、改动清单共用的配法，这一例不覆盖
  it('两次委派的 toolUseId 相同（逐轮重复的端点）：两行的 key 按位置分得开，agentNow 的条目记在各自的 key 下', async () => {
    chat.running = true;
    await start('a1', 0, 'call_0', '第一件');
    await emit({ kind: 'toolEnd', toolUseId: 'call_0', success: true, output: '第一件的要点' });
    await start('a2', 0, 'call_0', '第二件');
    await persisted('a2', 0, 'c1');
    expect(collectAgents(chat.messages, chat.toolCards, true).map(r => r.key)).toEqual(['a1:0', 'a2:0']);
    expect(chat.agentNow).toEqual({ 'a2:0': { rev: 1 } });
  });

  it('toolEnd 记到最早一张还没有结果的同 id 卡上：逐轮重复的 id，第二次委派的结果不盖掉第一张卡', async () => {
    chat.running = true;
    await start('a1', 0, 'call_0', '第一件');
    await emit({ kind: 'toolEnd', toolUseId: 'call_0', success: true, output: '第一件的要点' });
    await start('a2', 0, 'call_0', '第二件');
    await emit({ kind: 'toolEnd', toolUseId: 'call_0', success: false, output: '第二件没做完' });
    expect(chat.toolCards.map(c => [c.messageId, c.success, c.output])).toEqual([['a1', true, '第一件的要点'], ['a2', false, '第二件没做完']]);
    expect(collectAgents(chat.messages, chat.toolCards, true).map(r => [r.key, r.status, r.output])).toEqual([['a1:0', 'ok', '第一件的要点'], ['a2:0', 'failed', '第二件没做完']]);
  });

  it('同一批里两张同 id 的卡：toolStart 先全部到、toolEnd 按调用顺序到，逐张对上', async () => {
    chat.running = true;
    await start('a1', 0, '', '甲');
    await start('a1', 1, '', '乙');
    await emit({ kind: 'toolEnd', toolUseId: '', success: true, output: '甲的要点' });
    expect(chat.toolCards.map(c => [c.index, c.success])).toEqual([[0, true], [1, undefined]]);
    await emit({ kind: 'toolEnd', toolUseId: '', success: false, output: '乙没做完' });
    expect(chat.toolCards.map(c => [c.index, c.success, c.output])).toEqual([[0, true, '甲的要点'], [1, false, '乙没做完']]);
  });

  it('经快照接上的回合（尾巴模式）不建步骤卡，子代理的进展照记；那一行来自历史，没看到它开始也说进行中', async () => {
    chat.running = true; chat.joinedTail = true;
    chat.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', value: '查一下' }], createdAt: 1 },
      { id: 'a1', role: 'assistant', parts: [{ type: 'toolUse', value: { toolUseId: 'call_0', name: SUBAGENT_TOOL_NAME, input: input('查前端') } }], createdAt: 2 },
    ];
    await start('a1', 0, 'call_0', '查前端');
    expect(chat.toolCards).toEqual([]);
    expect(chat.agentNow).toEqual({});
    expect(states()).toEqual({ 查前端: 'running' });
    // 重载之后才收到它的结束：之前的落库通知本窗口没看到，条目从这一条建起
    await ended('a1', 0, false);
    expect(chat.agentNow).toEqual({ 'a1:0': { rev: 0, done: false } });
    expect(states()).toEqual({ 查前端: 'failed' });
  });
});

describe('agentNow 只属于当前会话', () => {
  it('别的会话的子代理事件不进小表（那个会话照常记成在跑）；也不把它那次运行记成结束', async () => {
    await persisted('a1', 0, 'c1');
    const fromB = (event: AgentEvent) => dispatchStore(probe, 'chat.event', { sessionId: 'B', run: { id: 'RB', generation: 1, epoch: 0 }, event: frame('b1', 0, event) });
    await fromB({ kind: 'messagePersisted', messageId: 'x1' });
    await fromB({ kind: 'end', success: true });
    expect(chat.agentNow).toEqual({ 'a1:0': { rev: 1 } });
    expect(chat.runningSessions).toEqual(['S', 'B']);
    expect(chat.runOf.B).toEqual({ runId: 'RB', generation: 1, ended: false });
  });

  it('换会话清空；同一个会话的刷新（回合结束后的重取）不清', async () => {
    await persisted('a1', 0, 'c1');
    await ended('a1', 0, true);
    await chat.open('S');
    expect(chat.agentNow).toEqual({ 'a1:0': { rev: 1, done: true } });
    await chat.open('B');
    expect(chat.activeId).toBe('B');
    expect(chat.agentNow).toEqual({});
  });
});

describe('批准卡上的 agent', () => {
  it('子代理要的卡带着 { key, title }，卡仍在父会话名下；主代理自己要的卡没有这一项', async () => {
    await askFor('P1', { key: 'a1:0', title: '查清登录超时的原因' });
    await askFor('P2');
    expect(chat.pendingPerms.map(p => [p.requestId, p.sessionId, p.agent])).toEqual([
      ['P1', 'S', { key: 'a1:0', title: '查清登录超时的原因' }], ['P2', 'S', undefined],
    ]);
    // 没有这个字段时卡片与以前逐字段相同
    expect(chat.pendingPerms[1]).toEqual({ requestId: 'P2', sessionId: 'S', detail: '/etc/hosts', kind: 'file-read', toolTitle: '读文件', timeoutMs: 90000, deadlineMs: chat.pendingPerms[1].deadlineMs });
  });

  it('快照、续传里的待批卡走同一份字段映射：agent 一样带得出来', () => {
    chat.adoptPerm({
      requestId: 'P9', req: { sessionId: 'S', kind: 'web', detail: 'https://example.com', toolTitle: '抓网页', agent: { key: 'a3:1', title: '查文档' } },
      meta: { timeoutMs: 90000 }, origin: 'tool', askedAt: 0, remainingMs: 30000,
    });
    expect(chat.pendingPerms.map(p => [p.requestId, p.agent])).toEqual([['P9', { key: 'a3:1', title: '查文档' }]]);
  });
});

describe('StageChat 的 turns 就是 buildTurns 切出来的', () => {
  const scope = effectScope();
  beforeEach(() => { vi.stubGlobal('requestAnimationFrame', () => 0); });
  afterEach(async () => { await nextTick(); await nextTick(); scope.stop(); vi.unstubAllGlobals(); });

  it('同一份记录：组件算出的 turns 与直接调 buildTurns 逐项相同；历史里的委派是它自己的一块，不在步骤组里', async () => {
    const { bindings } = await runSetup<{ turns: { value: ReturnType<typeof buildTurns> } }>(join(__dirname, '../src/renderer/src/ui/StageChat.vue'), { narrow: false }, scope);
    chat.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', value: '查登录超时' }], createdAt: 1 },
      { id: 'a1', role: 'assistant', reasoningContent: '想一想', createdAt: 2, parts: [
        { type: 'text', value: '先读配置，再派人查。' },
        { type: 'toolUse', value: { toolUseId: 'T1', name: 'file_read', input: JSON.stringify({ tool_title: '读配置', path: 'a' }) } },
        { type: 'toolUse', value: { toolUseId: 'S1', name: SUBAGENT_TOOL_NAME, input: input('查清登录超时的原因') } },
      ] },
      { id: 'r1', role: 'user', createdAt: 3, parts: [{ type: 'toolResult', value: { toolUseId: 'T1', output: 'o', success: true } }] },
    ];
    for (const running of [false, true]) {
      chat.running = running;
      await nextTick();
      const turns = bindings.turns.value;
      expect(turns).toEqual(buildTurns(chat.messages, running, createHistoryMarkdownCache()));
      expect(turns[0].blocks.map(b => [b.kind, b.steps?.map(s => s.title), b.agent?.key, b.agent?.status])).toEqual([
        ['think', undefined, undefined, undefined], ['text', undefined, undefined, undefined],
        ['steps', ['读配置'], undefined, undefined], ['agent', undefined, 'a1:1', running ? 'pending' : 'interrupted'],
      ]);
    }
  });
});
