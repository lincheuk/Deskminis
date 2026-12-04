/** 子代理的界面：对话流里的那一行（AgentRow，经 StageChat 历史回合与 LiveTurn 实时回合）、右栏「子代理」分组与计划里可点的那一步、
 *  批准条标题里的子代理名、面板（取数外壳 AgentPane 与纯展示件 AgentPaneView）。外壳 AppShell 的分栏与互斥在 renderer-agents-shell。
 *
 *  做法同 renderer-plan-panel / n05-live-render：runSetup 带 inlineTemplate，setup 返回渲染函数，改了 store 或 props 之后重新渲染一遍，
 *  从 VNode 上取子组件的 props、点模板上真绑着的处理器。子组件是空壳（sfc-setup），只看得到它们收到的 props。
 *  真 Pinia store，rpc 是进程内的桩。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Comment, effectScope, isVNode, markRaw, nextTick, reactive, type VNode } from 'vue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';
import { deferred, initStore, minimalReply, resetStoreRpc, type Chat } from './renderer-store-fixture';
import { AGENT_STATE_TEXT, type AgentState } from '../src/renderer/src/lib/agents/collect';
import { SUBAGENT_MESSAGES_METHOD, SUBAGENT_TOOL_NAME } from '../src/shared/subagent';

const probe = vi.hoisted(() => {
  const handlers = new Map<string, (p: any) => unknown>();
  return { call: vi.fn(), on: vi.fn((method: string, handler: (p: any) => unknown) => { handlers.set(method, handler); }), handlers, lost: vi.fn(), connect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, off: vi.fn(), onLost: probe.lost, connect: probe.connect } }));

const UI = join(__dirname, '../src/renderer/src/ui');
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: unknown): VNode[] => (Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : []);
const text = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.map(text).join('') : isVNode(v) && v.type !== Comment ? text(v.children) : '';
const classes = (n: VNode): string[] => String(n.props?.class ?? '').split(/\s+/).filter(Boolean);
const named = (nodes: VNode[], file: string): VNode[] => nodes.filter(n => String((n.type as { name?: string })?.name ?? '').endsWith(file));
const byClass = (nodes: VNode[], c: string): VNode[] => nodes.filter(n => classes(n).includes(c));

const runs: SetupRun<any>[] = [];
let chat: Chat;
beforeEach(async () => {
  // LiveTurn 把流式正文合到下一帧再画；这里不看正文
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  resetStoreRpc(probe);
  // 右栏一挂上就取文件树；这里不看文件树
  probe.call.mockImplementation(async (method: string) => (method === 'files.list' ? [] : minimalReply(method)));
  chat = await initStore(probe);
  chat.activeId = 'S';
});
afterEach(() => { runs.splice(0).forEach(r => r.unmount()); vi.unstubAllGlobals(); });

/** 真跑一个组件，返回「重新渲染一遍拿全部 VNode」的函数。hooks 为假时不执行 onMounted（StageChat、PermCard 的挂载钩子要真 DOM）。 */
async function mount(file: string, props: Record<string, unknown> = {}, hooks = true) {
  const emit = vi.fn();
  const run = await runSetup<Render>(join(UI, file), props, effectScope(), { inlineTemplate: true, emit });
  runs.push(run);
  if (hooks) run.mount();
  return { run, emit, nodes: async (): Promise<VNode[]> => { await nextTick(); return all(run.bindings({}, [])); } };
}

// ── 记录的形态照后端落库：assistant 里是 toolUse（input 是 JSON 字符串），结果在随后那条只装 toolResult 的 user 消息里 ──
const user = (id: string, value: string) => ({ id, role: 'user', parts: [{ type: 'text', value }], createdAt: 1 });
const asst = (id: string, ...parts: unknown[]) => ({ id, role: 'assistant', parts, createdAt: 2 });
const carrier = (id: string, ...parts: unknown[]) => ({ id, role: 'user', parts, createdAt: 3 });
const use = (toolUseId: string, name: string, input: unknown) => ({ type: 'toolUse', value: { toolUseId, name, input: JSON.stringify(input) } });
const result = (toolUseId: string, success: boolean, output = 'o') => ({ type: 'toolResult', value: { toolUseId, output, success } });
const delegate = (toolUseId: string, title: string, task = `任务：${title}`) => use(toolUseId, SUBAGENT_TOOL_NAME, { tool_title: title, task });
const plan = (toolUseId: string, steps: { title: string; status: string }[]) => use(toolUseId, 'plan_update', { tool_title: '更新计划', steps });
const card = (agent: { key: string; title: string } | undefined, requestId = 'q1', sessionId = 'S') =>
  ({ requestId, sessionId, detail: '/etc/hosts', kind: 'file-read', toolTitle: '读文件', ...(agent && { agent }) });
type Messages = Chat['messages'];

describe('AgentRow：整行一个按钮，状态靠行首形状和行尾的字', () => {
  const STATES: [AgentState, string][] = [['running', 'dot'], ['waiting', 'dot'], ['queued', 'ring'], ['ok', 'icon:check'], ['failed', 'none'], ['interrupted', 'none']];
  it.each(STATES)('%s：行首画 %s，行尾写状态词；读屏读到「子代理 标题 状态」', async (state, shape) => {
    const v = await mount('AgentRow.vue', { title: '查清登录超时的原因', state, current: false });
    const nodes = await v.nodes();
    const root = nodes[0];
    expect(root.type).toBe('button');
    expect(root.props?.type).toBe('button');
    expect(text(root)).toBe(`子代理查清登录超时的原因${AGENT_STATE_TEXT[state]}`);
    const mark = byClass(nodes, 'amark')[0];
    expect(mark.props?.['aria-hidden']).toBe('true');
    const drawn = all(mark.children).filter(n => n.type !== Comment);
    const got = drawn.length === 0 ? 'none'
      : named(drawn, 'UiIcon.vue').length ? `icon:${String(drawn[0].props?.name)}` : classes(drawn[0])[0].slice(1);
    expect(got).toBe(shape);
  });

  it('点它只往外发一个 open；正开着的那一行带 on 与 aria-current，别的行没有', async () => {
    const off = await mount('AgentRow.vue', { title: '甲', state: 'running', current: false });
    const offRoot = (await off.nodes())[0];
    expect(classes(offRoot)).not.toContain('on');
    expect(offRoot.props?.['aria-current']).toBeUndefined();
    (offRoot.props!.onClick as () => void)();
    expect(off.emit).toHaveBeenCalledWith('open');
    const on = await mount('AgentRow.vue', { title: '甲', state: 'running', current: true });
    const onRoot = (await on.nodes())[0];
    expect(classes(onRoot)).toContain('on');
    expect(onRoot.props?.['aria-current']).toBe('true');
  });

  it('样式（剥掉注释）：文字与形状只用墨色两档，不用余烬橙和表意色；正开着的那一行靠底与字重认出来', () => {
    const style = sfcBlocks(readFileSync(join(UI, 'AgentRow.vue'), 'utf8'), 'AgentRow.vue').style;
    const used = new Set([...style.matchAll(/var\((--c-[a-z0-9-]+)\)/g)].map(m => m[1]));
    expect([...used].sort()).toEqual(['--c-bg-1', '--c-bg-2', '--c-ink', '--c-ink-2']);
    const rule = (sel: string): string => [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(m => m[1].trim() === sel)?.[2] ?? '';
    expect(rule('.agent-row.on')).toMatch(/background:\s*var\(--c-bg-2\)/);
    expect(rule('.agent-row.on .atitle')).toMatch(/font-weight:\s*var\(--w-bd\)/);
    // 窄档：状态词换到标题下面一行——落在最后一列（标题那一列），带不带小字「子代理」都一样
    // 改锚（申报）：旧 grid-column: 3；新 grid-column: -2，并钉住两种列数；意图不变：窄档状态词排在标题正下方
    expect(rule('[data-tier="narrow"] .agent-row')).toMatch(/grid-template-columns:\s*14px auto minmax\(0, 1fr\);/);
    expect(rule('[data-tier="narrow"] .agent-row.bare')).toMatch(/grid-template-columns:\s*14px minmax\(0, 1fr\);/);
    expect(rule('[data-tier="narrow"] .astate')).toMatch(/grid-column:\s*-2/);
  });

  it('bare：不写小字「子代理」（右栏分组头已经写了），读屏读到「标题 状态」', async () => {
    const v = await mount('AgentRow.vue', { title: '甲', state: 'ok', current: false, bare: true });
    const nodes = await v.nodes();
    expect(byClass(nodes, 'akind')).toEqual([]);
    expect(classes(nodes[0])).toContain('bare');
    expect(text(nodes[0])).toBe('甲完成');
  });
});

describe('对话流：历史回合里的委派画成 AgentRow（StageChat）', () => {
  it('委派块是一行：标题、状态、正开着没有；点了往外发 agent 带这一行的 key；别的块照旧', async () => {
    chat.messages = [
      user('u1', '查一下'),
      asst('a1', { type: 'text', value: '我派一个子代理。' }, delegate('S1', '查清原因')),
      carrier('r1', result('S1', true, '要点')),
    ] as Messages;
    const v = await mount('StageChat.vue', reactive({ narrow: false, agent: null }), false);
    const rows = named(await v.nodes(), 'AgentRow.vue');
    expect(rows.map(r => [r.props?.title, r.props?.state, r.props?.current])).toEqual([['查清原因', 'ok', false]]);
    (rows[0].props!.onOpen as () => void)();
    expect(v.emit).toHaveBeenCalledWith('agent', 'a1:0');
    // 步骤组不会拿到委派块（以前交给 StepGroup 的是 undefined 的 steps）
    expect(named(await v.nodes(), 'StepGroup.vue')).toEqual([]);
  });

  it('正开着的那个子代理：props.agent 等于它的 key，那一行 current', async () => {
    chat.messages = [user('u1', '查'), asst('a1', delegate('S1', '甲'), delegate('S2', '乙')), carrier('r1', result('S1', true), result('S2', true))] as Messages;
    const v = await mount('StageChat.vue', reactive({ narrow: true, agent: 'a1:1' }), false);
    expect(named(await v.nodes(), 'AgentRow.vue').map(r => [r.props?.title, r.props?.current])).toEqual([['甲', false], ['乙', true]]);
  });

  it('toolUseId 逐轮重复：后一次委派不显示成前一次的「完成」；有它要的卡在等就是「等你批准」', async () => {
    chat.running = true;
    chat.messages = [
      user('u1', '查两件'),
      asst('a1', delegate('call_0', '第一件')), carrier('r1', result('call_0', true, '第一件的要点')),
      asst('a2', delegate('call_0', '第二件')),
    ] as Messages;
    const v = await mount('StageChat.vue', reactive({ narrow: false, agent: null }), false);
    expect(named(await v.nodes(), 'AgentRow.vue').map(r => [r.props?.title, r.props?.state])).toEqual([['第一件', 'ok'], ['第二件', 'running']]);
    chat.pendingPerms = [card({ key: 'a2:0', title: '第二件' })];
    expect(named(await v.nodes(), 'AgentRow.vue').map(r => r.props?.state)).toEqual(['ok', 'waiting']);
    // 别的会话的卡、主代理自己的卡都不算
    chat.pendingPerms = [card({ key: 'a2:0', title: '第二件' }, 'q2', 'OTHER'), card(undefined, 'q3')];
    expect(named(await v.nodes(), 'AgentRow.vue').map(r => r.props?.state)).toEqual(['ok', 'running']);
  });
});

describe('对话流：实时回合里的委派卡画成 AgentRow（LiveTurn）', () => {
  const agentCard = (index: number, title: string, success?: boolean) =>
    ({ toolUseId: 'call_0', name: SUBAGENT_TOOL_NAME, title, input: JSON.stringify({ tool_title: title, task: '任务' }), messageId: 'a1', index, success, output: success === undefined ? undefined : '要点' });
  const thinking = (nodes: VNode[]): boolean => nodes.some(n => text(n) === '正在思考…');

  it('一批两个：第一个在做、第二个待开始；有委派在等时不说「正在思考…」；点了往外发 agent', async () => {
    chat.running = true;
    const v = await mount('LiveTurn.vue', reactive({ agent: 'a1:1' }));
    expect(thinking(await v.nodes()), '没有委派时照旧说正在思考').toBe(true);
    chat.toolCards = [agentCard(0, '甲'), agentCard(1, '乙')];
    chat.agentNow = { 'a1:0': { rev: 1 } };
    const nodes = await v.nodes();
    expect(named(nodes, 'AgentRow.vue').map(r => [r.props?.title, r.props?.state, r.props?.current])).toEqual([['甲', 'running', false], ['乙', 'queued', true]]);
    expect(thinking(nodes)).toBe(false);
    // 委派不进步骤组
    expect(named(nodes, 'StepGroup.vue')).toEqual([]);
    (named(nodes, 'AgentRow.vue')[0].props!.onOpen as () => void)();
    expect(v.emit).toHaveBeenCalledWith('agent', 'a1:0');
  });

  it('有它要的卡在等：只有那一行是「等你批准」；别的会话同 key 的卡、主代理自己的卡都不算', async () => {
    chat.running = true;
    chat.toolCards = [agentCard(0, '甲'), agentCard(1, '乙')];
    chat.agentNow = { 'a1:0': { rev: 1 }, 'a1:1': { rev: 1 } };
    const v = await mount('LiveTurn.vue', reactive({ agent: null }));
    const states = async (): Promise<unknown[]> => named(await v.nodes(), 'AgentRow.vue').map(r => r.props?.state);
    chat.pendingPerms = [card({ key: 'a1:1', title: '乙' }, 'q1', 'OTHER'), card(undefined, 'q2')];
    expect(await states()).toEqual(['running', 'running']);
    chat.pendingPerms = [...chat.pendingPerms, card({ key: 'a1:1', title: '乙' }, 'q3')];
    expect(await states()).toEqual(['running', 'waiting']);
  });

  it('委派的结果都到了：主代理接着想，「正在思考…」回来', async () => {
    chat.running = true;
    chat.toolCards = [agentCard(0, '甲', true)];
    const v = await mount('LiveTurn.vue', reactive({ agent: null }));
    const nodes = await v.nodes();
    expect(named(nodes, 'AgentRow.vue').map(r => r.props?.state)).toEqual(['ok']);
    expect(thinking(nodes)).toBe(true);
  });

  it('经快照接上的回合（不建步骤卡）：委派在历史最后那条 assistant 消息里、结果没落，也不说「正在思考…」', async () => {
    chat.running = true;
    chat.messages = [user('u1', '查'), asst('a1', delegate('S1', '甲'))] as Messages;
    const v = await mount('LiveTurn.vue', reactive({ agent: null }));
    expect(thinking(await v.nodes())).toBe(false);
    chat.messages = [...chat.messages, carrier('r1', result('S1', true))] as Messages;
    expect(thinking(await v.nodes())).toBe(true);
  });
});

describe('右栏：「子代理」分组与计划里归到子代理的那一步（WorkspacePanel）', () => {
  const STEPS = [{ title: '读日志', status: 'completed' }, { title: '确认状态', status: 'in_progress' }, { title: '重启', status: 'pending' }];
  const groupNames = (nodes: VNode[]): string[] => byClass(nodes, 'gname').map(text);

  it('一个委派都没有：整组不出现，其余分组不变', async () => {
    chat.messages = [user('u1', '查'), asst('a1', plan('P1', STEPS)), carrier('r1', result('P1', true))] as Messages;
    const v = await mount('WorkspacePanel.vue', reactive({ selected: null, agent: null }));
    const nodes = await v.nodes();
    expect(groupNames(nodes)).toEqual(['计划', '文件', '改动']);
    expect(named(nodes, 'AgentRow.vue')).toEqual([]);
    expect(byClass(nodes, 'sgo')).toEqual([]);
  });

  it('有委派：「计划」下面一组「子代理」，每次委派一行（状态、正开着没有）；点了往外发 agent 带 key', async () => {
    chat.running = true;
    chat.messages = [
      user('u1', '查'), asst('a1', plan('P1', STEPS)), carrier('r1', result('P1', true)),
      asst('a2', delegate('S1', '甲')), carrier('r2', result('S1', true)),
      asst('a3', delegate('S2', '乙')),
    ] as Messages;
    chat.pendingPerms = [card({ key: 'a3:0', title: '乙' })];
    const v = await mount('WorkspacePanel.vue', reactive({ selected: null, agent: 'a3:0' }));
    const nodes = await v.nodes();
    expect(groupNames(nodes)).toEqual(['计划', '子代理', '文件', '改动']);
    const rows = named(nodes, 'AgentRow.vue');
    expect(rows.map(r => [r.props?.title, r.props?.state, r.props?.current, r.props?.bare])).toEqual([['甲', 'ok', false, ''], ['乙', 'waiting', true, '']]);
    (rows[1].props!.onOpen as () => void)();
    expect(v.emit).toHaveBeenCalledWith('agent', 'a3:0');
  });

  it('计划里归到子代理的那一步：行尾一个「子代理」按钮，点了打开最近派的那个；别的步骤没有它、结构不变', async () => {
    chat.messages = [
      user('u1', '查'), asst('a1', plan('P1', STEPS)), carrier('r1', result('P1', true)),
      asst('a2', delegate('S1', '甲')), carrier('r2', result('S1', true)),
      asst('a3', delegate('S2', '乙')), carrier('r3', result('S2', true)),
    ] as Messages;
    const v = await mount('WorkspacePanel.vue', reactive({ selected: null, agent: null }));
    const nodes = await v.nodes();
    const lis = nodes.filter(n => n.type === 'li');
    expect(lis.map(li => [text(byClass(all(li.children), 'stitle')[0]), classes(li).includes('linked'), byClass(all(li.children), 'sgo').length])).toEqual([
      ['读日志', false, 0], ['确认状态', true, 1], ['重启', false, 0],
    ]);
    const go = byClass(all(lis[1].children), 'sgo')[0];
    expect(go.type).toBe('button');
    expect(go.props?.type).toBe('button');
    expect(text(go)).toBe('子代理');
    expect(go.props?.['aria-label']).toBe('子代理：确认状态');
    // 点击区盖住了标题，标题上的悬停全文拿不到：按钮自己带着
    expect(go.props?.title).toBe('确认状态');
    (go.props!.onClick as () => void)();
    expect(v.emit).toHaveBeenCalledWith('agent', 'a3:0');
  });

  it('样式：计划那一步的点击区靠 .sgo::after 铺满定位过的整行；新样式不用计划的类名', () => {
    const style = sfcBlocks(readFileSync(join(UI, 'WorkspacePanel.vue'), 'utf8'), 'WorkspacePanel.vue').style;
    const rule = (sel: string): string => [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(m => m[1].trim() === sel)?.[2] ?? '';
    expect(rule('.linked')).toMatch(/position:\s*relative/);
    expect(rule('.sgo::after')).toMatch(/position:\s*absolute;\s*inset:\s*0/);
    expect(rule('.sgo')).toMatch(/font-size:\s*var\(--t-aux-size\)/);
    // 子代理行的版式（含窄档换行）只在 AgentRow 里：右栏不改它内部的格子，也不伸进去藏它的元素
    expect(style).not.toMatch(/ws-agent[^{]*\{[^}]*grid-template-columns/);
    expect(style).not.toMatch(/ws-agent\s*:deep/);
  });
});

describe('批准条：子代理要的卡在标题前写明是哪个子代理（PermCard）', () => {
  async function titleOf(perm: Record<string, unknown>) {
    const v = await mount('PermCard.vue', { perm: { requestId: 'r', kind: 'file-read', detail: '/etc/hosts', toolTitle: '读文件', ...perm } }, false);
    const nodes = await v.nodes();
    const title = byClass(nodes, 'title')[0];
    const labels = nodes.filter(n => n.type === 'button').map(b => String(b.props?.['aria-label']));
    return { title: text(title), labels };
  }
  it('带 agent：「子代理「标题」」接在标题前，三个按钮的读屏说明跟着带上', async () => {
    const r = await titleOf({ agent: { key: 'a1:0', title: '翻查崩溃记录' } });
    expect(r.title).toBe('子代理「翻查崩溃记录」请求读取文件');
    expect(r.labels).toEqual(['拒绝：子代理「翻查崩溃记录」请求读取文件', '本会话允许：子代理「翻查崩溃记录」请求读取文件', '允许：子代理「翻查崩溃记录」请求读取文件']);
  });
  it('没有 agent：与以前逐字相同', async () => {
    const r = await titleOf({});
    expect(r.title).toBe('请求读取文件');
    expect(r.labels).toEqual(['拒绝：请求读取文件', '本会话允许：请求读取文件', '允许：请求读取文件']);
  });
});

describe('面板的展示件（AgentPaneView）', () => {
  const call = (status: string, output: string | null, task = '读 auth/ 下的代码，回答超时从哪来') => ({ title: '查清登录超时的原因', task, status, output });
  const record = [
    user('s1', '读 auth/ 下的代码'),
    { ...asst('s2', use('c1', 'file_read', { tool_title: '读取 auth/session.ts', path: 'auth/session.ts' })), reasoningContent: '先看会话的过期设置。' },
    carrier('s3', result('c1', true, 'export const TTL = 900')),
    asst('s4', { type: 'text', value: '超时来自 auth/session.ts 第 3 行的 TTL。' }),
  ];
  async function view(props: Record<string, unknown>) {
    const v = await mount('AgentPaneView.vue', { error: '', ...props });
    const nodes = await v.nodes();
    return { v, nodes, words: text(nodes[0]), kinds: nodes.filter(n => /(?:MarkdownView|ThinkBlock|StepGroup)\.vue$/.test(String((n.type as { name?: string })?.name ?? ''))) };
  }
  const kindNames = (kinds: VNode[]): string[] => kinds.map(n => String((n.type as { name: string }).name).split('/').pop()!.replace('.vue', ''));

  it('进行中：头部小字「子代理」、标题、状态；任务原文默认收起（超过 6 行才出「展开全文」，靠量）；过程按主对话的样子切，末尾「正在进行」', async () => {
    const r = await view({ call: call('pending', null), state: 'running', messages: record.slice(0, 3) });
    expect(r.words).toContain('子代理查清登录超时的原因进行中');
    expect(r.words).toContain('主代理交给它的任务读 auth/ 下的代码，回答超时从哪来');
    expect(classes(byClass(r.nodes, 'atask')[0])).toContain('clamp');
    expect(byClass(r.nodes, 'amore')).toEqual([]);
    expect(kindNames(r.kinds)).toEqual(['ThinkBlock', 'StepGroup']);
    // 回合还在跑：没有结果的步骤是进行中，不是中断；第一条（交给它的任务）不重复画
    expect(r.kinds[1].props?.steps.map((s: { title: string; status: string }) => [s.title, s.status])).toEqual([['读取 auth/session.ts', 'ok']]);
    expect(r.words).toMatch(/正在进行$/);
  });

  it('任务原文按排出来的高度量：放得下 6 行就没有「展开全文」；放不下（含之后变长、窗口变窄）才出，点了展开、再点收起', async () => {
    let fire: () => void = () => {};
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { fire = cb; } observe() {} disconnect() {} });
    const { v } = await view({ call: call('pending', null), state: 'running', messages: [] });
    const atask = () => byClass(all(v.run.bindings({}, [])), 'atask')[0];
    const box = { scrollHeight: 60, clientHeight: 60 };
    (atask().ref as any).r.value = markRaw(box);
    let nodes = await v.nodes();
    expect(byClass(nodes, 'amore')).toEqual([]);
    box.scrollHeight = 200;
    fire();
    nodes = await v.nodes();
    const more = byClass(nodes, 'amore')[0];
    expect(text(more)).toBe('展开全文');
    (more.props!.onClick as () => void)();
    nodes = await v.nodes();
    expect(text(byClass(nodes, 'amore')[0])).toBe('收起');
    expect(classes(byClass(nodes, 'atask')[0])).not.toContain('clamp');
  });

  it('等批准：状态行说批准条在对话里；面板里不画批准条', async () => {
    const r = await view({ call: call('pending', null), state: 'waiting', messages: record.slice(0, 2) });
    expect(byClass(r.nodes, 'astate').map(text)).toEqual(['等你批准，批准条在对话里']);
    expect(named(r.nodes, 'PermCard.vue')).toEqual([]);
    expect(readFileSync(join(UI, 'AgentPaneView.vue'), 'utf8')).not.toMatch(/PermCard/);
    expect(r.kinds[1].props?.steps.map((s: { status: string }) => s.status)).toEqual(['pending']);
  });

  it('完成：过程全在，最后一段正文就是要点，不再写「正在进行」，也不另抄一遍结果', async () => {
    const r = await view({ call: call('ok', '子代理做完了。要点：TTL'), state: 'ok', messages: record });
    expect(kindNames(r.kinds)).toEqual(['ThinkBlock', 'StepGroup', 'MarkdownView']);
    expect(r.words).not.toContain('正在进行');
    expect(r.words).not.toContain('子代理做完了');
    expect(r.words).toContain('完成');
  });

  it('被停下（stopped）：头部「已停止」，过程照样在，末尾不再抄「[已取消]」；没有本机记录时只说没有过程记录', async () => {
    const r = await view({ call: call('stopped', '[已取消]'), state: 'stopped', messages: record.slice(0, 3) });
    expect(byClass(r.nodes, 'astate').map(text)).toEqual(['已停止']);
    expect(byClass(r.nodes, 'aresult')).toEqual([]);
    expect(r.words).not.toContain('[已取消]');
    expect(kindNames(r.kinds)).toEqual(['ThinkBlock', 'StepGroup']);
    const none = await view({ call: call('stopped', '[已取消]'), state: 'stopped', messages: null });
    expect(none.words).toContain('没有过程记录');
    expect(none.words).not.toContain('[已取消]');
    expect(none.words).not.toContain('只保存在发起它的设备上');
  });

  it.each([['failed', '失败'], ['interrupted', '已中断 · 结果未知']] as const)('%s：过程停在哪，末尾写为什么停（结果的文字）', async (status, word) => {
    const r = await view({ call: call(status, '已达最大回合数 30'), state: status, messages: record.slice(0, 3) });
    expect(byClass(r.nodes, 'astate').map(text)).toEqual([word]);
    expect(byClass(r.nodes, 'aresult').map(text)).toEqual(['已达最大回合数 30']);
    // 不在跑：没有结果的步骤画中断
    expect(r.words).not.toContain('正在进行');
  });

  it('没有本机记录、做完了：说过程只在发起它的设备上，下面给出交回的要点', async () => {
    const r = await view({ call: call('ok', '要点：TTL 是 900 秒'), state: 'ok', messages: null });
    expect(r.words).toContain('子代理的过程只保存在发起它的设备上');
    expect(r.words).toContain('交回的要点');
    expect(kindNames(r.kinds)).toEqual(['MarkdownView']);
    expect(text(all(r.kinds[0].props?.nodes))).toBe('');
    expect(JSON.stringify(r.kinds[0].props?.nodes)).toContain('要点：TTL 是 900 秒');
  });

  it('没有本机记录、没做完（失败、取消、任务为空被退回）：只有那条结果的文字，不说「只保存在发起它的设备上」', async () => {
    const r = await view({ call: call('failed', 'task 不能为空：写清要它查什么', ''), state: 'failed', messages: null });
    expect(byClass(r.nodes, 'aresult').map(text)).toEqual(['task 不能为空：写清要它查什么']);
    expect(r.words).not.toContain('只保存在发起它的设备上');
    // 任务为空：不画「主代理交给它的任务」那一节
    expect(r.words).not.toContain('主代理交给它的任务');
  });

  it('没有本机记录、结果还没到：正文只说「还没有过程记录」，状态只在头部说一次（不与头部打架）；还没取到时写「正在读取…」；取数出错照实写', async () => {
    // 改锚（申报）：旧 正文写「待开始」；新 正文写「还没有过程记录」、状态词只在头部；意图不变：没起跑的委派不说假话
    const queued = await view({ call: call('pending', null), state: 'queued', messages: null });
    expect(byClass(queued.nodes, 'astate').map(text)).toEqual(['待开始']);
    expect(queued.words).toMatch(/还没有过程记录$/);
    // 重载后分不清在做还是排队，头部按定稿统一写「进行中」：正文不能再冒出一句「待开始」
    const reloaded = await view({ call: call('pending', null), state: 'running', messages: null });
    expect(byClass(reloaded.nodes, 'astate').map(text)).toEqual(['进行中']);
    expect(reloaded.words).not.toContain('待开始');
    expect(reloaded.words).toMatch(/还没有过程记录$/);
    expect((await view({ call: call('pending', null), state: 'running', messages: undefined })).words).toMatch(/正在读取…$/);
    expect(byClass((await view({ call: call('ok', 'x'), state: 'ok', messages: undefined, error: '连接已断开' })).nodes, 'aerr').map(text)).toEqual(['连接已断开']);
  });

  it('头部两个关闭入口都发 close：「返回对话」（中、窄档，高 44px）与 ×（并排时）；样式按档位只露一个', async () => {
    const r = await view({ call: call('ok', 'x'), state: 'ok', messages: null });
    const back = byClass(r.nodes, 'aback')[0];
    const x = byClass(r.nodes, 'ax')[0];
    expect([back.type, back.props?.type, text(back)]).toEqual(['button', 'button', '返回对话']);
    expect(named(all(back.children), 'UiIcon.vue')[0].props?.name).toBe('chevronLeft');
    expect([x.type, x.props?.['aria-label']]).toEqual(['button', '关闭子代理面板']);
    (back.props!.onClick as () => void)();
    (x.props!.onClick as () => void)();
    expect(r.v.emit.mock.calls).toEqual([['close'], ['close']]);
    const style = sfcBlocks(readFileSync(join(UI, 'AgentPaneView.vue'), 'utf8'), 'AgentPaneView.vue').style;
    const rule = (sel: string): string => [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(m => m[1].trim() === sel)?.[2] ?? '';
    expect(rule('.aback')).toMatch(/display:\s*none/);
    expect(rule('.aback')).toMatch(/height:\s*44px/);
    expect(rule('[data-tier="narrow"] .aback, [data-tier="medium"] .aback')).toMatch(/display:\s*inline-flex/);
    expect(rule('[data-tier="narrow"] .ax, [data-tier="medium"] .ax')).toMatch(/display:\s*none/);
    // 头部版式照示意图：并排时一行「子代理 标题 状态 ×」；独占一屏时第一行「返回对话 … 状态」，下面小字与标题
    expect(rule('.ahead')).toMatch(/grid-template-areas:\s*"kind title state x";/);
    expect(rule('[data-tier="narrow"] .ahead, [data-tier="medium"] .ahead')).toMatch(/grid-template-areas:\s*"back state" "kind kind" "title title";/);
    for (const [cls, area] of [['aback', 'back'], ['akind', 'kind'], ['atitle', 'title'], ['astate', 'state'], ['ax', 'x']]) {
      expect(rule(`.${cls}`), cls).toMatch(new RegExp(`grid-area:\\s*${area};`));
    }
    expect(rule('.atask.clamp')).toMatch(/-webkit-line-clamp:\s*6/);
  });
});

describe('面板的取数外壳（AgentPane）', () => {
  const live = () => {
    chat.running = true;
    chat.messages = [user('u1', '查'), asst('a1', delegate('S1', '甲'), delegate('S2', '乙'))] as Messages;
  };
  const reads = () => probe.call.mock.calls.filter(c => c[0] === SUBAGENT_MESSAGES_METHOD).map(c => c[1]);
  const paneView = (nodes: VNode[]) => named(nodes, 'AgentPaneView.vue')[0];

  it('挂上就按这一行的位置读它的过程；应答交给展示件；状态由 agentState 算（waiting 由外壳传）', async () => {
    live();
    probe.call.mockImplementation(async (m: string) => (m === SUBAGENT_MESSAGES_METHOD ? { messages: [user('s1', '任务')] } : minimalReply(m)));
    const props = reactive({ agentKey: 'a1:1', waiting: false });
    const v = await mount('AgentPane.vue', props);
    await new Promise(r => setImmediate(r));
    expect(reads()).toEqual([{ sessionId: 'S', messageId: 'a1', index: 1 }]);
    let pv = paneView(await v.nodes());
    expect([pv.props?.call.title, pv.props?.state, pv.props?.messages.length]).toEqual(['乙', 'running', 1]);
    props.waiting = true;
    pv = paneView(await v.nodes());
    expect(pv.props?.state).toBe('waiting');
    (pv.props!.onClose as () => void)();
    expect(v.emit).toHaveBeenCalledWith('close');
  });

  it('重取的时机：它又落了一条（rev）、这一行的状态变了、重连后的整体刷新；别的子代理的进展不触发', async () => {
    live();
    probe.call.mockImplementation(async (m: string) => (m === SUBAGENT_MESSAGES_METHOD ? { messages: [] } : minimalReply(m)));
    const v = await mount('AgentPane.vue', reactive({ agentKey: 'a1:0', waiting: false }));
    await v.nodes();
    expect(reads()).toHaveLength(1);
    chat.agentNow = { 'a1:1': { rev: 1 } };
    await v.nodes();
    expect(reads(), '别的子代理落了消息').toHaveLength(1);
    chat.agentNow = { 'a1:1': { rev: 1 }, 'a1:0': { rev: 1 } };
    await v.nodes();
    expect(reads(), '开始了：状态从进行中变成…仍是进行中，但 rev 变了').toHaveLength(2);
    chat.agentNow = { ...chat.agentNow, 'a1:0': { rev: 2 } };
    await v.nodes();
    expect(reads()).toHaveLength(3);
    // 结果到了：状态从进行中变成完成
    chat.messages = [...chat.messages, carrier('r1', result('S1', true), result('S2', true))] as Messages;
    chat.running = false;
    await v.nodes();
    expect(reads()).toHaveLength(4);
    chat.refreshTick += 1;
    await v.nodes();
    expect(reads()).toHaveLength(5);
  });

  it('过期的应答丢掉：先发的那次后回来，不盖掉后发的；换了一行时先清空、只读一次新的那一行，上一行在途的应答回来也不算数', async () => {
    live();
    const gates: ReturnType<typeof deferred>[] = [];
    probe.call.mockImplementation((m: string) => {
      if (m !== SUBAGENT_MESSAGES_METHOD) return minimalReply(m);
      const g = deferred(); gates.push(g); return g.promise;
    });
    const props = reactive({ agentKey: 'a1:0', waiting: false });
    const v = await mount('AgentPane.vue', props);
    chat.agentNow = { 'a1:0': { rev: 1 } };
    await v.nodes();
    expect(gates).toHaveLength(2);
    gates[1].resolve({ messages: [user('new', '新')] });
    await new Promise(r => setImmediate(r));
    gates[0].resolve({ messages: [user('old', '旧')] });
    await new Promise(r => setImmediate(r));
    expect(paneView(await v.nodes()).props?.messages.map((m: { id: string }) => m.id)).toEqual(['new']);

    // 上一行又落了一条：这次读还没回来就换行
    chat.agentNow = { 'a1:0': { rev: 2 } };
    await v.nodes();
    const stale = gates[gates.length - 1];
    const before = gates.length;
    props.agentKey = 'a1:1';
    const nodes = await v.nodes();
    expect(paneView(nodes).props?.messages).toBeUndefined();
    expect(paneView(nodes).key).toBe('a1:1');
    // 换行时 rev 也变了（2 → 没有），仍只读一次
    expect(gates).toHaveLength(before + 1);
    expect(reads().at(-1)).toEqual({ sessionId: 'S', messageId: 'a1', index: 1 });
    gates[gates.length - 1].resolve({ messages: null });
    await new Promise(r => setImmediate(r));
    expect(paneView(await v.nodes()).props?.messages).toBeNull();
    stale.resolve({ messages: [user('stale', '旧')] });
    await new Promise(r => setImmediate(r));
    expect(paneView(await v.nodes()).props?.messages).toBeNull();
  });

  it('取数出错把错误交给展示件；之后一次取成功就清掉', async () => {
    live();
    let fail = true;
    probe.call.mockImplementation(async (m: string) => {
      if (m !== SUBAGENT_MESSAGES_METHOD) return minimalReply(m);
      if (fail) throw new Error('连接已断开');
      return { messages: [] };
    });
    const v = await mount('AgentPane.vue', reactive({ agentKey: 'a1:0', waiting: false }));
    await new Promise(r => setImmediate(r));
    expect(paneView(await v.nodes()).props?.error).toBe('连接已断开');
    fail = false;
    chat.refreshTick += 1;
    await v.nodes();
    await new Promise(r => setImmediate(r));
    const pv = paneView(await v.nodes());
    expect([pv.props?.error, pv.props?.messages]).toEqual(['', []]);
  });

  it('这一行暂时不在列表里（回合收尾清掉实时卡、历史还没取回来）：面板留着上一次的样子，不变成空白；换到别的行就不留', async () => {
    live();
    probe.call.mockImplementation(async (m: string) => (m === SUBAGENT_MESSAGES_METHOD ? { messages: [] } : minimalReply(m)));
    const props = reactive({ agentKey: 'a1:1', waiting: false });
    const v = await mount('AgentPane.vue', props);
    await v.nodes();
    chat.messages = [user('u1', '查')] as Messages;
    let pv = paneView(await v.nodes());
    expect([pv?.key, pv?.props?.call.title]).toEqual(['a1:1', '乙']);
    props.agentKey = 'a9:0';
    expect(paneView(await v.nodes())).toBeUndefined();
    live();
    props.agentKey = 'a1:0';
    pv = paneView(await v.nodes());
    expect([pv?.key, pv?.props?.call.title]).toEqual(['a1:0', '甲']);
  });
});
