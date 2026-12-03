/** 过程收起、步骤组一行摘要、对话面板占满高度、标题挪到气泡上方（Veron 12-01 追加的三处主窗口改动）。
 *
 *  措辞与切分是纯函数（lib/steps/summary、lib/steps/turns 的 stopped），直接调；
 *  StageChat、LiveHead、TopBar、AppShell 真跑：runSetup 带 inlineTemplate，从渲染出来的 VNode 上取类名、子组件收到的 props、
 *  点模板上真绑着的处理器（做法同 renderer-agents-ui）。真 Pinia store，rpc 是进程内的桩。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Comment, effectScope, isVNode, nextTick, type ComputedRef, type Ref, type VNode } from 'vue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';
import { initStore, minimalReply, resetStoreRpc, type Chat } from './renderer-store-fixture';
import { countsText, processStatuses, splitTurn, stepsSummary, turnEndText } from '../src/renderer/src/lib/steps/summary';
import { buildTurns } from '../src/renderer/src/lib/steps/turns';
import { createHistoryMarkdownCache } from '../src/renderer/src/lib/markdown/history-cache';
import type { StepStatus } from '../src/renderer/src/lib/steps/status';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, off: vi.fn(), onLost: probe.lost, connect: probe.connect } }));

const UI = join(__dirname, '../src/renderer/src/ui');
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: unknown): VNode[] => (Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : []);
const text = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.map(text).join('') : isVNode(v) && v.type !== Comment ? text(v.children) : '';
const classes = (n: VNode): string[] => String(n.props?.class ?? '').split(/\s+/).filter(Boolean);
const named = (nodes: VNode[], file: string): VNode[] => nodes.filter(n => String((n.type as { name?: string })?.name ?? '').endsWith(file));
const byClass = (nodes: VNode[], c: string): VNode[] => nodes.filter(n => classes(n).includes(c));

// ── 纯函数 ──
const step = (name: string, status: StepStatus, input?: unknown) => ({ name, status, input: input === undefined ? undefined : JSON.stringify(input) });

describe('步骤组的一句话（stepsSummary）', () => {
  it('按工具种类各写一句，按第一次出现的顺序用逗号连起来；命令按条数、改文件按路径去重', () => {
    expect(stepsSummary([step('file_read', 'ok'), step('shell_execute', 'ok'), step('file_read', 'ok'), step('shell_execute', 'ok')])).toBe('读了文件，运行了 2 条命令');
    expect(stepsSummary([step('file_grep', 'ok'), step('file_glob', 'ok'), step('file_list', 'ok')])).toBe('搜了文件');
    expect(stepsSummary([step('web_search', 'ok'), step('web_fetch', 'ok')])).toBe('查了网页');
    expect(stepsSummary([step('office_read', 'ok')])).toBe('读了文件');
    expect(stepsSummary([step('memory_get', 'ok'), step('memory_write', 'ok')])).toBe('查了记忆，写了记忆');
    // 同一个文件连改三次是「改了 1 个文件」；三种写工具都算改文件
    expect(stepsSummary([step('file_edit', 'ok', { path: 'a.ts' }), step('file_edit', 'ok', { path: 'a.ts' }), step('file_write', 'ok', { path: 'b.md' }), step('office_write', 'ok', { path: 'c.docx' })])).toBe('改了 3 个文件');
    // 读不出路径的那一步自成一份，不和别的合并、也不让整句出错
    expect(stepsSummary([step('file_edit', 'ok', { path: 'a.ts' }), { name: 'file_edit', status: 'ok' as StepStatus, input: '{坏' }])).toBe('改了 2 个文件');
  });

  it('没有声明种类的工具不编动作：MCP 只说调用了几次 MCP 工具，不认识的说「其他工具」', () => {
    expect(stepsSummary([step('mcp__github__create_issue', 'ok'), step('mcp__fs__read', 'ok')])).toBe('调用了 2 次 MCP 工具');
    expect(stepsSummary([step('browser_click', 'ok')])).toBe('调用了 1 次其他工具');
    expect(stepsSummary([step('file_read', 'ok'), step('mcp__x__y', 'ok'), step('browser_click', 'ok')])).toBe('读了文件，调用了 1 次 MCP 工具，调用了 1 次其他工具');
  });

  it('带「了」的只数成功的：一步都没成功的种类只写要做的事；失败的 plan_update 写「更新计划」', () => {
    expect(stepsSummary([step('shell_execute', 'ok'), step('shell_execute', 'failed')])).toBe('运行了 1 条命令');
    expect(stepsSummary([step('file_edit', 'failed', { path: 'a' })])).toBe('改文件');
    expect(stepsSummary([step('file_read', 'interrupted'), step('shell_execute', 'pending')])).toBe('读文件，运行命令');
    expect(stepsSummary([step('plan_update', 'failed')])).toBe('更新计划');
    expect(stepsSummary([step('mcp__a__b', 'failed'), step('nope', 'pending')])).toBe('调用 MCP 工具，调用其他工具');
  });

  it('失败、中断各成一段，没有的不写', () => {
    expect(countsText(['ok', 'failed', 'interrupted', 'interrupted', 'pending'])).toEqual([{ kind: 'failed', text: '1 步失败' }, { kind: 'interrupted', text: '2 步已中断' }]);
    expect(countsText(['ok', 'pending'])).toEqual([]);
    expect(countsText(['interrupted'])).toEqual([{ kind: 'interrupted', text: '1 步已中断' }]);
  });

  it('被停下的另成一段，不算进失败：「1 步失败」「2 步已停止」「1 步已中断」', () => {
    expect(countsText(['failed', 'stopped', 'stopped', 'interrupted'])).toEqual([
      { kind: 'failed', text: '1 步失败' }, { kind: 'stopped', text: '2 步已停止' }, { kind: 'interrupted', text: '1 步已中断' },
    ]);
    expect(countsText(['stopped'])).toEqual([{ kind: 'stopped', text: '1 步已停止' }]);
  });
});

describe('回合的过程与结论（splitTurn、turnEndText）', () => {
  const t = (s = '') => ({ kind: 'text' as const, text: s });
  const g = (...st: StepStatus[]) => ({ kind: 'steps' as const, steps: st.map(status => ({ status })) });
  const a = (status: StepStatus) => ({ kind: 'agent' as const, agent: { status } });
  const k = { kind: 'think' as const };

  it('结论是最后一次工具调用之后从第一段正文起的全部块；之前的全是过程；最后停在工具上就没有结论', () => {
    const blocks = [k, t('先看'), g('ok'), a('ok'), t('结论')];
    expect(splitTurn(blocks)).toEqual({ process: blocks.slice(0, 4), conclusion: [blocks[4]] });
    expect(splitTurn([t('只有一段')])).toEqual({ process: [], conclusion: [{ kind: 'text', text: '只有一段' }] });
    // 工具之后的思考算过程，结论从正文起
    const thought = [g('ok'), k, t('结论')];
    expect(splitTurn(thought)).toEqual({ process: thought.slice(0, 2), conclusion: [thought[2]] });
    const stuck = [t('先看'), g('failed')];
    expect(splitTurn(stuck)).toEqual({ process: stuck, conclusion: [] });
    expect(splitTurn([])).toEqual({ process: [], conclusion: [] });
  });

  it('结论被输出上限截断、续写成几段正文：几段都是结论，前半截不收进过程', () => {
    const continued = [g('ok'), t('前半'), t('后半')];
    expect(splitTurn(continued)).toEqual({ process: [continued[0]], conclusion: continued.slice(1) });
    const noTools = [t('前半'), k, t('后半')];
    expect(splitTurn(noTools)).toEqual({ process: [], conclusion: noTools });
  });

  it('过程里每一步的状态：步骤组的每一步、每次委派各算一步，正文与思考不算', () => {
    expect(processStatuses([k, t(), g('ok', 'failed'), a('interrupted')])).toEqual(['ok', 'failed', 'interrupted']);
  });

  it('收尾照实写：中断 > 停止 > 没有结论 > 已完成；有失败的步骤仍是「已完成」', () => {
    expect(turnEndText([g('ok', 'failed')], [t()], false)).toBe('已完成');
    expect(turnEndText([g('ok')], [t()], true)).toBe('已停止');
    expect(turnEndText([g('failed')], [], true)).toBe('已停止');
    expect(turnEndText([g('ok'), a('interrupted')], [t()], false)).toBe('已中断');
    // 中断与停止都有时写中断：「结果不知道」不能被「已停止」盖掉
    expect(turnEndText([g('interrupted')], [t()], true)).toBe('已中断');
    expect(turnEndText([g('failed')], [], false)).toBe('未完成');
    // 有步骤被停下（用户按了停止）：已停止；同时有中断的仍写中断
    expect(turnEndText([g('ok', 'stopped')], [], false)).toBe('已停止');
    expect(turnEndText([g('stopped'), a('interrupted')], [], false)).toBe('已中断');
  });
});

describe('buildTurns 认出回复流到一半被中止的回合（stopped）', () => {
  const md = createHistoryMarkdownCache();
  const u = (id: string) => ({ id, role: 'user', parts: [{ type: 'text', value: '问' }], createdAt: 1 });
  const use = (id: string) => ({ type: 'toolUse', value: { toolUseId: id, name: 'shell_execute', input: '{}' } });
  const res = (id: string, status?: string) => ({ type: 'toolResult', value: { toolUseId: id, success: false, output: 'x', ...(status && { status }) } });

  it('只认半截回复带的 streamInterruptCount；工具结果落成 cancelled、失败、结果未知都不算', () => {
    const turns = buildTurns([
      u('u1'), { id: 'a1', role: 'assistant', parts: [{ type: 'text', value: '半截' }], createdAt: 2, streamInterruptCount: 1 },
      u('u2'), { id: 'a2', role: 'assistant', parts: [use('t1')], createdAt: 2 }, { id: 'r2', role: 'user', parts: [res('t1', 'cancelled')], createdAt: 3 },
      u('u3'), { id: 'a3', role: 'assistant', parts: [use('t2')], createdAt: 2 }, { id: 'r3', role: 'user', parts: [res('t2', 'failed')], createdAt: 3 },
      u('u4'), { id: 'a4', role: 'assistant', parts: [use('t3')], createdAt: 2 }, { id: 'r4', role: 'user', parts: [res('t3', 'unknown')], createdAt: 3 },
      u('u5'), { id: 'a5', role: 'assistant', parts: [{ type: 'text', value: '好了' }], createdAt: 2, streamInterruptCount: 0 },
    ], false, md);
    expect(turns.map(t => !!t.stopped)).toEqual([true, false, false, false, false]);
  });

  it('崩溃或重启后的收口：一批里跑到一半的 shell 落成 unknown、没开始的 file_read 落成 cancelled——写「已中断」，不写「已停止」', () => {
    const [turn] = buildTurns([
      u('u1'), { id: 'a1', role: 'assistant', parts: [use('t1'), { type: 'toolUse', value: { toolUseId: 't2', name: 'file_read', input: '{}' } }], createdAt: 2 },
      { id: 'r1', role: 'user', parts: [res('t1', 'unknown'), res('t2', 'cancelled')], createdAt: 3 },
    ], false, md);
    expect(turn.stopped).toBeUndefined();
    const { process, conclusion } = splitTurn(turn.blocks);
    expect(turnEndText(process, conclusion, !!turn.stopped)).toBe('已中断');
  });
});

// ── 组件 ──
const runs: SetupRun<any>[] = [];
let chat: Chat;
beforeEach(async () => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('window', { deskminis: {}, matchMedia: () => ({ matches: false }), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  resetStoreRpc(probe);
  probe.call.mockImplementation(async (method: string) => (method === 'files.list' ? [] : minimalReply(method)));
  chat = await initStore(probe);
  chat.activeId = 'S';
});
afterEach(async () => {
  await nextTick(); await nextTick();
  runs.splice(0).forEach(r => r.unmount());
  vi.unstubAllGlobals();
});
async function view(name: string, props: Record<string, unknown> = {}): Promise<() => VNode[]> {
  const s = await runSetup<Render>(join(UI, name), props, effectScope(), { inlineTemplate: true });
  runs.push(s);
  return () => all(s.bindings({}, []));
}

const user = (id: string, at: number) => ({ id, role: 'user', parts: [{ type: 'text', value: '问 ' + id }], createdAt: at });
const say = (id: string, at: number, ...parts: unknown[]) => ({ id, role: 'assistant', parts, createdAt: at });
const txt = (value: string) => ({ type: 'text', value });
const use = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: 'toolUse', value: { toolUseId: id, name, input: JSON.stringify({ tool_title: id, ...input }) } });
const results = (id: string, at: number, ...rs: [string, boolean, string?][]) =>
  ({ id, role: 'user', createdAt: at, parts: rs.map(([toolUseId, success, status]) => ({ type: 'toolResult', value: { toolUseId, success, output: 'o', ...(status && { status }) } })) });

/** 五个回合：做完有结论（过程夹一段话）、普通问答、停在工具上（一步失败、一步被取消）、引擎停了（没有结果）、
 *  回复流到一半被中止（半截回复带 streamInterruptCount）。 */
const HISTORY = [
  user('u1', 100), say('a1', 110, txt('先看日志'), use('t1', 'file_read')), results('r1', 120, ['t1', true]), say('a2', 172, txt('结论是 A')),
  user('u2', 200), say('a3', 230, txt('直接回答')),
  user('u3', 300), say('a4', 305, use('t2', 'shell_execute')), results('r2', 310, ['t2', false]), say('a5', 312, use('t3', 'file_edit', { path: 'x' })), results('r3', 320, ['t3', false, 'cancelled']),
  user('u4', 400), say('a6', 405, use('t4', 'file_read')),
  user('u5', 500), say('a7', 505, use('t5', 'file_read')), results('r5', 510, ['t5', true]), { ...say('a8', 530, txt('读到一半')), streamInterruptCount: 1 },
];
const sections = (nodes: VNode[]) => byClass(nodes, 'turn').filter(n => n.props?.['data-turn-id'] !== 'live');
const head = (section: VNode) => byClass(all(section.children), 'fold-head')[0];
const headText = (section: VNode) => {
  const h = head(section);
  return h ? all(h.children).filter(c => c.type === 'span').map(text) : null;
};
const blocks = (section: VNode) => byClass(all(section.children), 'ablock');

describe('过程收起（StageChat）', () => {
  it('做完的回合一行「已完成 · 用时 X」，失败与中断的步数写在这一行里；停止、中断、没有结论照实写；普通问答没有这一行', async () => {
    chat.messages = HISTORY as Chat['messages'];
    const nodes = await view('StageChat.vue');
    expect(sections(nodes()).map(headText)).toEqual([
      ['已完成', '用时 1 分 12 秒'],
      null,
      // 一步失败、一步被停下（落库 status 是 cancelled）：被停下的不算进失败，回合写「已停止」
      ['已停止', '用时 20 秒', '1 步失败', '1 步已停止'],
      ['已中断', '用时 5 秒', '1 步已中断'],
      ['已停止', '用时 30 秒'],
    ]);
    // 那一行是按钮，默认收起
    expect(sections(nodes()).filter(head).map(s => [head(s).type, head(s).props!['aria-expanded']])).toEqual([['button', false], ['button', false], ['button', false], ['button', false]]);
  });

  it('收起时过程的块只是藏起来：结论照常显示，过程里的正文根还在（注释锚得住）；「用时」只在那一行里，不在回合底部重复', async () => {
    chat.messages = HISTORY as Chat['messages'];
    const nodes = await view('StageChat.vue');
    const [done, qa] = sections(nodes());
    expect(blocks(done).map(b => classes(b).includes('k-hidden'))).toEqual([true, true, false]);
    const hiddenText = all(blocks(done)[0].children).find(n => n.props?.['data-anno-root'] !== undefined);
    expect(hiddenText?.props?.['data-mid']).toBe('a1');
    expect(byClass(all(done.children), 'turn-elapsed').map(text)).toEqual(['用时 1 分 12 秒']);
    expect(byClass(all(byClass(all(done.children), 'turn-actions')[0].children), 'turn-elapsed')).toEqual([]);
    // 普通问答：没有那一行，用时照旧在底部，「复制」照旧
    expect(blocks(qa).map(b => classes(b).includes('k-hidden'))).toEqual([false]);
    expect(byClass(all(byClass(all(qa.children), 'turn-actions')[0].children), 'turn-elapsed').map(text)).toEqual(['用时 30 秒']);
    expect(all(done.children).some(n => n.props?.['aria-label'] === '复制这条回复')).toBe(true);
  });

  it('点那一行原地展开，结论上面多一条分隔；再点收回；各回合各管各的', async () => {
    chat.messages = HISTORY as Chat['messages'];
    const nodes = await view('StageChat.vue');
    // 对话流在捕获阶段接住点击，先量好位置（holdToggle，下一组）
    expect(byClass(nodes(), 'flow')[0].props!.onClickCapture).toBeTypeOf('function');
    head(sections(nodes())[0]).props!.onClick();
    await nextTick();
    let [done, , stuck] = sections(nodes());
    expect(head(done).props!['aria-expanded']).toBe(true);
    expect(blocks(done).map(b => [classes(b).includes('k-hidden'), classes(b).includes('k-concl')])).toEqual([[false, false], [false, false], [false, true]]);
    expect(head(stuck).props!['aria-expanded']).toBe(false);
    expect(blocks(stuck).every(b => classes(b).includes('k-hidden'))).toBe(true);
    head(done).props!.onClick();
    await nextTick();
    [done] = sections(nodes());
    expect(head(done).props!['aria-expanded']).toBe(false);
    expect(blocks(done).map(b => classes(b).includes('k-hidden'))).toEqual([true, true, false]);
  });

  it('正在做的回合不收：没有那一行，过程照常展开，头上是 LiveHead，紧跟在用户消息下面；做完后变成收起的样子', async () => {
    // 到第四个回合为止：最后一个回合停在没有结果的工具上，跑着时是「结果还没到」，不跑了是中断
    chat.messages = HISTORY.slice(0, HISTORY.findIndex(m => m.id === 'u5')) as Chat['messages'];
    chat.running = true;
    const nodes = await view('StageChat.vue');
    const last = () => sections(nodes())[3];
    expect(head(last())).toBeUndefined();
    expect(blocks(last()).some(b => classes(b).includes('k-hidden'))).toBe(false);
    const kids = (last().children as VNode[]).filter(c => isVNode(c) && c.type !== Comment);
    expect(classes(kids[0])).toContain('urow');
    expect(named([kids[1]], 'LiveHead.vue')).toHaveLength(1);
    // 只有最后一个回合有它
    expect(named(nodes(), 'LiveHead.vue')).toHaveLength(1);
    chat.running = false;
    chat.messages = [...chat.messages];
    await nextTick();
    expect(named(nodes(), 'LiveHead.vue')).toHaveLength(0);
    expect(headText(last())).toEqual(['已中断', '用时 5 秒', '1 步已中断']);
  });
});

describe('点开、收起时那一行留在原位（StageChat 的 holdToggle）', () => {
  type Bindings = { holdToggle: (e: unknown) => void; following: Ref<boolean>; scroller: Ref<unknown> };
  /** 假的滚动区与按钮：按钮的位置随 scrollTop 与「展开后多长出来的高度」走。 */
  function stage(grow: number, scrollTop: number, height: number, shift = 0) {
    const el = { scrollTop, scrollHeight: height, clientHeight: 500 };
    let opened = false;
    const button = { getBoundingClientRect: () => ({ top: 300 - el.scrollTop + (opened ? shift : 0) }) };
    const target = { closest: (sel: string) => (sel === 'button[aria-expanded]' ? button : null) };
    return { el, target, open: () => { opened = true; el.scrollHeight += grow; } };
  }
  /** 摆位排在下一帧开头：帧回调收起来，由用例在「按钮已经改完状态」之后手动跑。 */
  const frames: (() => void)[] = [];
  const frame = () => frames.splice(0).forEach(cb => cb());
  async function setup() {
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frames.push(cb); return frames.length; });
    chat.messages = HISTORY as Chat['messages'];
    const s = await runSetup<Bindings>(join(UI, 'StageChat.vue'), {}, effectScope());
    runs.push(s);
    return s.bindings;
  }

  it('贴着底部点开一段会把底部挤出视口的过程：停下跟随，按钮不被贴底拉走', async () => {
    const b = await setup();
    // 展开时它上面的东西也变了高（比如思考块收起动画、上一回合的分隔线），按钮被往下推了 50px：滚动量跟着补上，按钮回到原位
    const f = stage(400, 500, 1000, 50);
    b.scroller.value = f.el;
    b.following.value = true;
    b.holdToggle({ target: f.target });
    expect(b.following.value).toBe(false);
    // 下一帧之前按钮的处理器已经跑完（这里由 open() 代表）；在那之前什么都不摆
    await nextTick();
    expect(f.el.scrollTop).toBe(500);
    f.open();
    frame();
    expect(f.el.scrollTop).toBe(550);
    expect(b.following.value).toBe(false);
  });

  it('点开后底部仍整个露在视口里（或是收起）：恢复跟随；原本就没在跟随的不替用户恢复；点的不是开关不管', async () => {
    const b = await setup();
    const f = stage(0, 500, 1000);
    b.scroller.value = f.el;
    b.following.value = true;
    b.holdToggle({ target: f.target });
    frame();
    expect(b.following.value).toBe(true);
    b.following.value = false;
    b.holdToggle({ target: f.target });
    frame();
    expect(b.following.value).toBe(false);
    b.following.value = true;
    b.holdToggle({ target: { closest: () => null } });
    expect(b.following.value).toBe(true);
  });
});

describe('正在处理（LiveHead）', () => {
  it('跑着时一行「正在处理 · 已用 X」；不跑就不画', async () => {
    vi.useFakeTimers(); vi.setSystemTime(172000);
    chat.messages = [user('u', 100)] as Chat['messages'];
    chat.running = true;
    const nodes = await view('LiveHead.vue');
    expect(byClass(nodes(), 'live-head').map(n => (n.children as VNode[]).map(text))).toEqual([['正在处理', '已用 1 分 12 秒']]);
    chat.running = false; await nextTick();
    expect(byClass(nodes(), 'live-head')).toEqual([]);
    vi.useRealTimers();
  });
});

describe('标题在气泡外面', () => {
  it('对话列顶上一行是会话标题（TitleLine），排在对话面板前面；没起名的叫「新会话」', async () => {
    chat.messages = HISTORY as Chat['messages'];
    chat.sessions = [{ id: 'S', title: '排查 502' }] as Chat['sessions'];
    const nodes = await view('StageChat.vue');
    const col = byClass(nodes(), 'col')[0];
    const kids = (col.children as VNode[]).filter(c => isVNode(c) && c.type !== Comment);
    expect(named([kids[0]], 'TitleLine.vue')).toHaveLength(1);
    expect(kids[0].props).toMatchObject({ class: 'ttlrow', title: '排查 502' });
    chat.sessions = [{ id: 'S', title: '' }] as Chat['sessions'];
    await nextTick();
    expect(named(nodes(), 'TitleLine.vue')[0].props!.title).toBe('新会话');
  });

  it('顶栏：对话视图（title 为空）只剩两头的开关，管理页才画页名', async () => {
    const base = { railOpen: true, asideOpen: true, termOpen: false, railCol: 'full', asideCol: true, asideToggle: true, navTitle: false };
    const chatBar = await view('TopBar.vue', { ...base, title: '' });
    expect(named(chatBar(), 'TitleLine.vue')).toEqual([]);
    expect(chatBar().filter(n => n.type === 'button').map(n => n.props!.title)).toEqual(['侧栏', '终端', '工作台']);
    const pageBar = await view('TopBar.vue', { ...base, title: '设置' });
    expect(named(pageBar(), 'TitleLine.vue').map(n => n.props!.title)).toEqual(['设置']);
  });

  it('外壳：对话视图给顶栏空标题，新会话页在舞台顶上画「新会话」；管理页给顶栏页名', async () => {
    chat.init = async () => {};
    chat.activeId = '';
    const s = await runSetup<{ view: Ref<string>; title: ComputedRef<string> }>(join(UI, 'AppShell.vue'), {}, effectScope());
    runs.push(s);
    expect(s.bindings.title.value).toBe('');
    s.bindings.view.value = 'settings';
    expect(s.bindings.title.value).toBe('设置');
    const nodes = await view('AppShell.vue');
    expect(named(nodes(), 'TopBar.vue')[0].props!.title).toBe('');
    expect(named(nodes(), 'TitleLine.vue').map(n => [n.props!.class, n.props!.title])).toEqual([['stage-title welcome', '新会话']]);
    // 会话视图里外壳不画标题，交给对话列
    chat.activeId = 'S'; chat.messages = HISTORY as Chat['messages'];
    chat.sessions = [{ id: 'S', title: '排查 502' }] as Chat['sessions'];
    await nextTick();
    expect(named(nodes(), 'TitleLine.vue')).toEqual([]);
    expect(named(nodes(), 'StageChat.vue')).toHaveLength(1);
  });

  it('中、窄档分栏面板独占一屏时，对话列不在画面里：会话标题补在舞台顶上；宽档并排时不补（对话列里有）', async () => {
    chat.init = async () => {};
    chat.messages = HISTORY as Chat['messages'];
    chat.sessions = [{ id: 'S', title: '排查 502' }] as Chat['sessions'];
    for (const [w, expected] of [[720, [['stage-title', '排查 502']]], [360, [['stage-title', '排查 502']]], [1024, []]] as const) {
      vi.resetModules();
      vi.stubGlobal('window', { deskminis: {}, innerWidth: w, innerHeight: 900, matchMedia: () => ({ matches: false }), addEventListener: vi.fn(), removeEventListener: vi.fn() });
      const nodes = await view('AppShell.vue');
      expect(named(nodes(), 'TitleLine.vue')).toEqual([]);
      named(nodes(), 'StageChat.vue')[0].props!.onAgent('a2:0');
      await nextTick();
      expect(named(nodes(), 'TitleLine.vue').map(n => [n.props!.class, n.props!.title]), `宽 ${w}`).toEqual(expected);
    }
  });

  it('标题行与左栏「DeskMinis」同一行：上留 6px、高 30px（NavRail 的 .brand），左缘让出面板的内留白；新会话页对齐欢迎区', () => {
    const rule = (file: string, sel: string) => {
      const css = sfcBlocks(readFileSync(join(UI, file), 'utf8'), file).style;
      return new RegExp(`(?:^|\\})\\s*${sel.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    };
    // 新会话页：标题与问候语同列宽、同左留白（各档都对齐，不只是最宽一档）
    expect(rule('StageWelcome.vue', '.col')).toMatch(/width:\s*min\(784px,\s*100%\)/);
    expect(rule('AppShell.vue', '.stage-title.welcome')).toMatch(/width:\s*min\(100%,\s*784px\)/);
    expect(rule('StageWelcome.vue', '.hero, .picks, .samples')).toMatch(/padding-left:\s*var\(--sp-6\)/);
    expect(rule('AppShell.vue', '.stage-title.welcome')).toMatch(/padding-left:\s*var\(--sp-6\)/);
    expect(rule('NavRail.vue', '.rail')).toMatch(/padding:\s*6px/);
    expect(rule('NavRail.vue', '.brand')).toMatch(/height:\s*30px/);
    for (const [file, sel] of [['StageChat.vue', '.ttlrow'], ['AppShell.vue', '.stage-title']]) {
      expect(rule(file, sel)).toMatch(/height:\s*30px/);
      expect(rule(file, sel)).toMatch(/margin(?:-top)?:\s*6px/);
      expect(rule(file, sel)).toMatch(/padding-left:\s*var\(--pad-pane\)/);
    }
  });
});

describe('对话面板占满高度', () => {
  it('.convo 不再把面板压到底部，.pane 与 .scroll 撑满：面板从标题下面占到输入区上方，内容从顶上往下排', () => {
    const css = sfcBlocks(readFileSync(join(UI, 'StageChat.vue'), 'utf8'), 'StageChat.vue').style;
    const rule = (sel: string) => new RegExp(`(?:^|\\})\\s*\\${sel}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    expect(rule('.convo')).toMatch(/flex:\s*1/);
    expect(rule('.convo')).not.toMatch(/justify-content/);
    expect(rule('.pane')).toMatch(/flex:\s*1(?:\s|;|$)/);
    expect(rule('.scroll')).toMatch(/flex:\s*1(?:\s|;|$)/);
  });
});
