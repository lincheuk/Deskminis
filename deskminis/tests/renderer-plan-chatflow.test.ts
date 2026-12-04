/** 对话流的步骤列表不列 plan_update（判据在 lib/steps/status 的 listedInFlow，历史回合 StageChat、实时回合 LiveTurn 各用一次）。
 *
 *  为什么要守：模型每做完一步就调一次 plan_update，它和别的工具一样会变成步骤组里的一行；五步的任务多出六七行「更新计划」，
 *  把真正做事的步骤冲散，而计划本身在右栏「计划」里看得到。失败的那次是出了错，要照常列。
 *
 *  都是真跑：StageChat、LiveTurn 的模板一并编进 setup（inlineTemplate），在渲染出来的 VNode 上看有没有步骤块、
 *  交给 StepGroup 的是哪几步；步数的字再把这几步真渲染进 StepGroup 读出来。实时回合按引擎的事件顺序走 store 的 onEvent。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, isVNode, nextTick, type VNode } from 'vue';
import { join } from 'node:path';
import { runSetup, renderSfc, visibleText, type SetupRun } from './sfc-setup';
import { initStore, resetStoreRpc, type Chat } from './renderer-store-fixture';
import { PLAN_TOOL_NAME } from '../src/shared/plan';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));

const UI = join(__dirname, '../src/renderer/src/ui');
type Render = (ctx: object, cache: unknown[]) => VNode;
type Row = [title: string, status: string];
const all = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : [];
const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
const isComponent = (v: VNode, file: string): boolean => String((v.type as { name?: string })?.name ?? '').endsWith(file);
const rowsOf = (group: VNode): Row[] => (group.props!.steps as { title: string; status: string }[]).map(s => [s.title, s.status]);

const runs: SetupRun<Render>[] = [];
let chat: Chat;
beforeEach(async () => {
  resetStoreRpc(probe);
  // StageChat 的贴底、LiveTurn 的合帧都排 requestAnimationFrame（node 里没有）；这里不看滚动，帧回调不用真跑
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  chat = await initStore(probe);
  chat.activeId = 'S';
});
afterEach(async () => {
  // 等排着的贴底走完再收场，免得它落在桩摘掉之后
  await nextTick(); await nextTick();
  runs.splice(0).forEach(r => r.unmount());
  vi.unstubAllGlobals();
});
async function view(name: string, props: Record<string, unknown> = {}): Promise<() => VNode[]> {
  const s = await runSetup<Render>(join(UI, name), props, effectScope(), { inlineTemplate: true });
  runs.push(s);
  return () => all(s.bindings({}, []));
}

// ── 消息的形状与引擎落库的一致：toolUse 的 input 是 JSON 字符串，结果由一条只带 toolResult 的 user 消息带回 ──
const PLAN_STEPS = [{ title: '读日志', status: 'completed' }, { title: '重启服务', status: 'in_progress' }];
const user = (id: string, text: string) => ({ id, role: 'user', parts: [{ type: 'text', value: text }], createdAt: 1 });
const tool = (useId: string, title: string) =>
  ({ type: 'toolUse', value: { toolUseId: useId, name: 'shell', input: JSON.stringify({ tool_title: title, command: 'true' }) } });
const plan = (useId: string, steps: unknown = PLAN_STEPS) =>
  ({ type: 'toolUse', value: { toolUseId: useId, name: PLAN_TOOL_NAME, input: JSON.stringify({ tool_title: '更新计划', steps }) } });
const assistant = (id: string, ...parts: unknown[]) => ({ id, role: 'assistant', parts, createdAt: 2 });
/** status：引擎落库时带的终态（cancelled = 没轮到就被取消，unknown = 引擎重启后补的结果）；不写就是没有这个字段的老结果。 */
const results = (id: string, ...rs: [useId: string, success: boolean, status?: 'cancelled' | 'unknown'][]) =>
  ({ id, role: 'user', createdAt: 3, parts: rs.map(([toolUseId, success, status]) =>
    ({ type: 'toolResult', value: { toolUseId, success, output: success ? '好了' : status === 'cancelled' ? '[已取消]' : '入参不合法', ...(status && { status }) } })) });
const say = (id: string, text: string) => assistant(id, { type: 'text', value: text });

/** 渲染出来的每个历史回合：依次有哪些块；步骤块带上交给 StepGroup 的那几步。 */
function turnBlocks(nodes: VNode[]): { kind: string; rows?: Row[] }[][] {
  return nodes.filter(n => classes(n).includes('turn')).map(section =>
    all(section.children).filter(n => classes(n).includes('ablock')).map(block => {
      const group = all(block.children).find(n => isComponent(n, 'StepGroup.vue'));
      const kind = classes(block).find(c => c.startsWith('k-'))!;
      return group ? { kind, rows: rowsOf(group) } : { kind };
    }));
}
async function history(messages: unknown[]): Promise<() => { kind: string; rows?: Row[] }[][]> {
  chat.messages = messages as Chat['messages'];
  const nodes = await view('StageChat.vue');
  return () => turnBlocks(nodes());
}
/** 把一组步骤真渲染进 StepGroup（默认收起），读用户看得见的字。 */
async function groupText(messages: unknown[]): Promise<string> {
  chat.messages = messages as Chat['messages'];
  const nodes = await view('StageChat.vue');
  const groups = nodes().filter(n => isComponent(n, 'StepGroup.vue'));
  expect(groups).toHaveLength(1);
  return visibleText(await renderSfc(join(UI, 'StepGroup.vue'), { steps: groups[0].props!.steps }));
}

describe('历史回合（StageChat）', () => {
  /** 一个回合：两步之间、一步之后各更新一次计划。 */
  const withPlan = [
    user('u1', '排查 502'),
    assistant('a1', tool('T1', '读日志'), plan('P1')), results('r1', ['T1', true], ['P1', true]),
    assistant('a2', plan('P2')), results('r2', ['P2', true]),
    assistant('a3', tool('T2', '看进程'), tool('T3', '重启')), results('r3', ['T2', true], ['T3', false]),
    say('a4', '重启失败了。'),
  ];

  it('成功的 plan_update 不列；别的工具的行、顺序、分组和没有它时一样', async () => {
    const blocks = await history(withPlan);
    expect(blocks()).toEqual([[
      { kind: 'k-steps', rows: [['读日志', 'ok'], ['看进程', 'ok'], ['重启', 'failed']] },
      { kind: 'k-text' },
    ]]);
    // 对照：同一段记录去掉 plan_update 和它的结果，渲染出来的块逐项相同
    const isPlanPart = (p: any): boolean => p.value?.name === PLAN_TOOL_NAME || /^P\d$/.test(p.value?.toolUseId ?? '');
    const without = withPlan.map(m => ({ ...m, parts: (m.parts as unknown[]).filter(p => !isPlanPart(p)) })).filter(m => m.parts.length);
    expect(without.flatMap(m => m.parts).some(isPlanPart)).toBe(false);
    const expected = blocks();
    chat.messages = without as Chat['messages'];
    expect(blocks()).toEqual(expected);
  });

  it('不计数：六步真工具夹四次 plan_update，组头写的是「已执行 6 步」', async () => {
    const parts: unknown[] = [];
    const rs: [string, boolean][] = [];
    for (let i = 1; i <= 6; i++) {
      parts.push(tool(`T${i}`, `第 ${i} 步`)); rs.push([`T${i}`, true]);
      if (i <= 4) { parts.push(plan(`P${i}`)); rs.push([`P${i}`, true]); }
    }
    const text = await groupText([user('u1', '六步的任务'), assistant('a1', ...parts), results('r1', ...rs)]);
    // 改锚（申报）：旧——组头写步数「已执行 6 步」；新——组头是按工具种类的一句话（lib/steps/summary），这里的 shell 不是引擎内置的工具名，归「其他工具」；
    // 意图不变：成功的 plan_update 不进组、不计数。
    expect(text).toContain('调用了 6 次其他工具');
    expect(text).not.toMatch(/计划|失败|中断/);
  });

  it('失败的那次照常列成失败的一步，排在它被调用的位置', async () => {
    const blocks = await history([
      user('u1', '排查 502'),
      assistant('a1', tool('T1', '读日志'), plan('P1', '不是数组'), tool('T2', '看进程')),
      results('r1', ['T1', true], ['P1', false], ['T2', true]),
      assistant('a2', plan('P2')), results('r2', ['P2', true]),
    ]);
    expect(blocks()).toEqual([[{ kind: 'k-steps', rows: [['读日志', 'ok'], ['更新计划', 'failed'], ['看进程', 'ok']] }]]);
  });

  it('失败的那次计入步数和失败数：六步真工具加一次失败的 plan_update 是「已执行 7 步」「1 步失败」', async () => {
    const parts: unknown[] = [plan('P1', [])];
    const rs: [string, boolean][] = [['P1', false]];
    for (let i = 1; i <= 6; i++) { parts.push(tool(`T${i}`, `第 ${i} 步`)); rs.push([`T${i}`, true]); }
    const text = await groupText([user('u1', '六步的任务'), assistant('a1', ...parts), results('r1', ...rs)]);
    // 改锚（申报）：旧——「已执行 7 步」「1 步失败」；新——失败的那次以「更新计划」（没有成功，不写「更新了」）进组头的那句话，失败数照写；意图不变：失败的 plan_update 计入、失败数看得见。
    expect(text).toContain('更新计划，调用了 6 次其他工具');
    expect(text).toContain('1 步失败');
  });

  it('只有 plan_update 的回合不留步骤组：有正文的只剩正文，没有正文的一个块都没有', async () => {
    const blocks = await history([
      user('u1', '先列个计划'), assistant('a1', plan('P1')), results('r1', ['P1', true]), say('a1b', '计划列好了。'),
      user('u2', '更新一下'), assistant('a2', plan('P2')), results('r2', ['P2', true]),
    ]);
    expect(blocks()).toEqual([[{ kind: 'k-text' }], []]);
  });

  it('结果没到的不列——回合还在跑（等结果）、已经不在跑（中断）都一样；失败的结果取回来才列，不会先出现再消失', async () => {
    const pending = [user('u1', '排查 502'), assistant('a1', tool('T1', '读日志'), plan('P1')), results('r1', ['T1', true])];
    const blocks = await history(pending);
    // 不在跑：没有结果的一步是「已中断」，别的工具会照实列出来，plan_update 不列
    expect(blocks()).toEqual([[{ kind: 'k-steps', rows: [['读日志', 'ok']] }]]);
    // 中途接上正在跑的会话：这一步是「结果还没到」
    chat.running = true; chat.midRun = true;
    await nextTick();
    expect(blocks()).toEqual([[{ kind: 'k-steps', rows: [['读日志', 'ok']] }]]);
    // 历史重取回来，引擎没认这份清单
    chat.messages = [...pending.slice(0, 2), results('r1', ['T1', true], ['P1', false])] as Chat['messages'];
    await nextTick();
    expect(blocks()).toEqual([[{ kind: 'k-steps', rows: [['读日志', 'ok'], ['更新计划', 'failed']] }]]);
  });

  it('引擎重启后补的结果（status 是 unknown）也是结果未知：有结果、success 是 false，仍然不列', async () => {
    const blocks = await history([
      user('u1', '排查 502'), assistant('a1', tool('T1', '读日志'), plan('P1'), tool('T2', '看进程')),
      results('r1', ['T1', true], ['P1', false, 'unknown'], ['T2', false, 'unknown']),
    ]);
    // 别的工具照实列成「已中断」；plan_update 不能因为 success 是 false 就列成失败的一步
    expect(blocks()).toEqual([[{ kind: 'k-steps', rows: [['读日志', 'ok'], ['看进程', 'interrupted']] }]]);
  });
});

describe('被取消的 plan_update（同一批里排在 shell 之后，还没轮到用户就按了停止）', () => {
  // 改锚（申报）：旧——被停下的写成「失败」（toolEnd 不带 status，认不出取消）；新——toolEnd 带 status: 'cancelled'，两步都写「已停止」（Veron 12-03 定）；
  // 意图不变：被停下的 plan_update 和别的工具一样列出来，实时回合里出现的这一行重取历史后还在、样子不变
  it('和别的工具一样列成「已停止」的一步；实时回合里出现的这一行，重取历史（落库 status 是 cancelled）后还在，不会先出现再消失', async () => {
    chat.messages = [user('u1', '重启服务')] as Chat['messages'];
    chat.running = true;
    const historyNodes = await view('StageChat.vue'), liveNodes = await view('LiveTurn.vue');
    const rowsIn = (nodes: () => VNode[]): Row[] => nodes().filter(n => isComponent(n, 'StepGroup.vue')).flatMap(rowsOf);
    chat.onEvent({ kind: 'toolStart', toolUseId: 'T1', name: 'shell', title: '重启', input: JSON.stringify({ tool_title: '重启' }) });
    chat.onEvent({ kind: 'toolStart', toolUseId: 'P1', name: PLAN_TOOL_NAME, title: '更新计划', input: JSON.stringify({ tool_title: '更新计划', steps: PLAN_STEPS }) });
    expect(rowsIn(liveNodes)).toEqual([['重启', 'pending']]);
    // 用户按了停止：调度器给两步的都是「[已取消]」、success 为 false，toolEnd 带着与落库相同的 status
    chat.onEvent({ kind: 'toolEnd', toolUseId: 'T1', success: false, output: '[已取消]', status: 'cancelled' });
    chat.onEvent({ kind: 'toolEnd', toolUseId: 'P1', success: false, output: '[已取消]', status: 'cancelled' });
    const shown: Row[] = [['重启', 'stopped'], ['更新计划', 'stopped']];
    expect(rowsIn(liveNodes)).toEqual(shown);
    expect(rowsIn(historyNodes)).toEqual([]);
    // 回合收尾，历史重取回来（store 的 open() 同时清空卡片）：同样的两行换到历史回合里
    chat.running = false; chat.toolCards = [];
    chat.messages = [
      user('u1', '重启服务'), assistant('a1', tool('T1', '重启'), plan('P1')),
      results('r1', ['T1', false, 'cancelled'], ['P1', false, 'cancelled']),
    ] as Chat['messages'];
    await nextTick();
    expect(rowsIn(historyNodes)).toEqual(shown);
    expect(rowsIn(liveNodes)).toEqual([]);
  });
});

describe('实时回合（LiveTurn，按引擎的事件顺序走 store.onEvent）', () => {
  const start = (toolUseId: string, name: string, title: string) =>
    chat.onEvent({ kind: 'toolStart', toolUseId, name, title, input: JSON.stringify({ tool_title: title }) });
  const end = (toolUseId: string, success: boolean) =>
    chat.onEvent({ kind: 'toolEnd', toolUseId, success, output: success ? '好了' : '入参不合法' });

  /** 每送一个事件就看一眼：步骤块在不在、里面是哪几步。seen 把每一拍都记下来，「先出现再消失」逃不掉。 */
  async function live() {
    chat.running = true;
    const nodes = await view('LiveTurn.vue');
    const seen: (Row[] | null)[] = [];
    const now = (): Row[] | null => {
      const blocks = nodes().filter(n => classes(n).includes('k-steps'));
      const group = blocks.flatMap(b => all(b.children)).find(n => isComponent(n, 'StepGroup.vue'));
      // 步骤块和 StepGroup 同有同无：有块没有组、有组没有块都是坏的
      expect(blocks.length).toBe(group ? 1 : 0);
      return group ? rowsOf(group) : null;
    };
    const step = (send: () => void): Row[] | null => { send(); seen.push(now()); return seen[seen.length - 1]; };
    return { step, seen, now };
  }

  it('成功的 plan_update 从 toolStart 到 toolEnd 都不出现；别的工具的行和顺序不变', async () => {
    const v = await live();
    expect(v.step(() => start('T1', 'shell', '读日志'))).toEqual([['读日志', 'pending']]);
    expect(v.step(() => start('P1', PLAN_TOOL_NAME, '更新计划'))).toEqual([['读日志', 'pending']]);
    expect(v.step(() => end('T1', true))).toEqual([['读日志', 'ok']]);
    expect(v.step(() => end('P1', true))).toEqual([['读日志', 'ok']]);
    expect(v.step(() => start('T2', 'shell', '重启'))).toEqual([['读日志', 'ok'], ['重启', 'pending']]);
    expect(v.step(() => end('T2', false))).toEqual([['读日志', 'ok'], ['重启', 'failed']]);
    expect(v.seen.flat().some(row => row?.[0] === '更新计划')).toBe(false);
    // 卡片本身还在 store 里：右栏「计划」读的是它
    expect(chat.toolCards.map(c => c.toolUseId)).toEqual(['T1', 'P1', 'T2']);
  });

  it('只有 plan_update 的回合：步骤块始终不渲染，不留一个空的步骤组', async () => {
    const v = await live();
    expect(v.now()).toBeNull();
    expect(v.step(() => start('P1', PLAN_TOOL_NAME, '更新计划'))).toBeNull();
    expect(v.step(() => end('P1', true))).toBeNull();
    expect(v.step(() => start('P2', PLAN_TOOL_NAME, '更新计划'))).toBeNull();
    expect(v.step(() => end('P2', true))).toBeNull();
    expect(chat.toolCards).toHaveLength(2);
  });

  it('失败的 plan_update：结果到之前不出现，到了之后列成失败的一步，排在它被调用的位置', async () => {
    const v = await live();
    v.step(() => start('T1', 'shell', '读日志'));
    v.step(() => start('P1', PLAN_TOOL_NAME, '更新计划'));
    expect(v.step(() => start('T2', 'shell', '看进程'))).toEqual([['读日志', 'pending'], ['看进程', 'pending']]);
    expect(v.step(() => end('P1', false))).toEqual([['读日志', 'pending'], ['更新计划', 'failed'], ['看进程', 'pending']]);
    // 只有它一步、又失败了：步骤块照常出来
    chat.toolCards = [];
    v.step(() => start('P2', PLAN_TOOL_NAME, '更新计划'));
    expect(v.step(() => end('P2', false))).toEqual([['更新计划', 'failed']]);
  });
});
