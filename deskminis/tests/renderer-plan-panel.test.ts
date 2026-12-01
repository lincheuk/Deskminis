/** 右栏「计划」分组——真跑 WorkspacePanel 的 setup 和模板，看渲染出来的节点。
 *
 *  数据怎么从对话记录还原由 renderer-plan-collect.test.ts 守着（lib/plan/collect 的纯函数）；这里守面板自己的事：
 *  - 每步一行，三种状态靠行首的形状（对勾 / 实心点 / 空心圈）和读屏文字（已完成 / 进行中 / 待做）分，进行中的那一行另加一个字重的类；
 *  - 「等你批准」只在当前会话有批准请求在等时出现，只落在进行中的那一步；行首仍是墨色实心点（定稿图如此），余烬橙的信号点不进计划；
 *  - 没有计划时分组仍在、默认收起，点开是一句说明；有计划时默认展开；用户动过手以后，数据再怎么变都不替他改回去。
 *
 *  做法同 n24-pane / n05-live-render：runSetup 带 inlineTemplate，setup 返回渲染函数，改了 store 或点了节点上的 onClick 之后重新渲染一遍再看。
 *  子组件是空壳（sfc-setup），UiIcon 只看得到它的 name。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as vue from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useChat } from '../src/renderer/src/stores/chat';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';

// 面板一挂上就取文件树（files.list）；这里不看文件树，rpc 换成什么都不回的桩
const { rpcCall } = vi.hoisted(() => ({ rpcCall: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({
  rpc: { call: rpcCall, connect: async () => {}, on: () => {}, off: () => {} },
}));

const root = path.resolve(__dirname, '..');
const WS_FILE = path.join(root, 'src/renderer/src/ui/WorkspacePanel.vue');

type Render = (ctx: object, cache: unknown[]) => vue.VNode;
type Status = 'pending' | 'in_progress' | 'completed';
type Step = { title: string; status: Status };

const u = (id: string, text: string) => ({ id, role: 'user', parts: [{ type: 'text', value: text }], createdAt: 1 });
const planUse = (id: string, useId: string, steps: Step[]) =>
  ({ id, role: 'assistant', parts: [{ type: 'toolUse', value: { toolUseId: useId, name: 'plan_update', input: JSON.stringify({ tool_title: '更新计划', steps }) } }] });
const res = (id: string, useId: string, success = true) =>
  ({ id, role: 'user', parts: [{ type: 'toolResult', value: { toolUseId: useId, output: 'o', success } }] });
const perm = (requestId: string, sessionId: string) => ({ requestId, sessionId, detail: 'pm2 restart orders-api', kind: 'shell', toolTitle: '重启 orders 服务' });

/** 与截图用的示例会话同一份四步：两步完成、一步进行中、一步待做。 */
const FOUR: Step[] = [
  { title: '读日志，找到出错的上游', status: 'completed' },
  { title: '确认 orders-api 的状态', status: 'completed' },
  { title: '重启 orders-api', status: 'in_progress' },
  { title: '验证 502 已消失', status: 'pending' },
];
const history = (steps: Step[], useId = 'P1') => [u(`u-${useId}`, '查一下 502'), planUse(`a-${useId}`, useId, steps), res(`r-${useId}`, useId)];

// ── 渲染出来的节点树上取东西 ───────────────────────────────────────────────────────────────────────
function all(v: unknown): vue.VNode[] { return Array.isArray(v) ? v.flatMap(all) : vue.isVNode(v) ? [v, ...all(v.children)] : []; }
const text = (v: unknown): string => (Array.isArray(v) ? v.map(text).join('') : vue.isVNode(v) ? text(v.children) : typeof v === 'string' ? v : '');
const classes = (n: vue.VNode): string[] => vue.normalizeClass(n.props?.class).split(/\s+/).filter(Boolean);
const kids = (n: vue.VNode): vue.VNode[] => all(n.children);
const isIcon = (n: vue.VNode): boolean => typeof n.type === 'object' && String((n.type as { name?: unknown }).name).endsWith('UiIcon.vue');

interface Row { state: unknown; mark: string; title: string; tooltip: unknown; now: boolean; wait: string | null }
interface Group { name: string; count: string; expanded: unknown; arrow: unknown; click: () => void }

/** 面板最外层 .ws 的直接子节点，按画面从上到下的顺序（v-if 没渲染的是注释节点，滤掉）。 */
const topLevel = (tree: vue.VNode): vue.VNode[] => (tree.children as vue.VNode[]).flatMap(c => (c.type === vue.Fragment ? (c.children as vue.VNode[]) : [c])).filter(c => c.type !== vue.Comment);

/** 分组头：可折叠的 <button class="gt">，名字、计数、aria-expanded、箭头画的是哪个图标、点它的处理器。 */
function groups(tree: vue.VNode): Group[] {
  return all(tree).filter(n => n.type === 'button' && classes(n).includes('gt')).map((b) => {
    const part = (cls: string): string => text(kids(b).filter(k => classes(k).includes(cls)));
    const arrows = kids(b).filter(isIcon);
    expect(arrows, '分组头恰好一个箭头').toHaveLength(1);
    expect(b.props?.type, '分组头是普通按钮，不是提交钮').toBe('button');
    return { name: part('gname'), count: part('gn'), expanded: b.props?.['aria-expanded'], arrow: arrows[0].props?.name, click: b.props?.onClick as () => void };
  });
}
/** 箭头跟着展开与否走：展开朝下、收起朝右。看得见的人靠它，aria-expanded 只有读屏读得到。 */
const OPEN = { expanded: true, arrow: 'chevronDown' };
const SHUT = { expanded: false, arrow: 'chevronRight' };
const planGroup = (tree: vue.VNode): Group => groups(tree).find(g => g.name === '计划')!;

/** 计划步骤的列表节点；没渲染就是 undefined。 */
const planList = (tree: vue.VNode): vue.VNode | undefined => all(tree).find(n => n.type === 'ol');

/** 每步一行：读屏文字、行首画的是什么、标题、行尾有没有「等你批准」。 */
function rows(tree: vue.VNode): Row[] {
  const list = planList(tree);
  if (!list) return [];
  return kids(list).filter(n => n.type === 'li').map((li) => {
    const inner = kids(li);
    const mark = inner.find(n => n.props?.role === 'img')!;
    const shape = kids(mark).filter(n => n.type !== vue.Comment);
    expect(shape, '行首恰好画一个图形').toHaveLength(1);
    const title = inner.find(n => classes(n).includes('stitle'))!;
    const wait = inner.find(n => classes(n).includes('swait'));
    return {
      state: mark.props?.['aria-label'],
      mark: isIcon(shape[0]) ? `icon:${String(shape[0].props?.name)}@${String(shape[0].props?.size)}` : classes(shape[0]).join(' '),
      title: text(title), tooltip: title.props?.title,
      now: classes(li).includes('now'),
      wait: wait ? text(wait) : null,
    };
  });
}
/** 面板自己的模板里渲染出来的全部文字（子组件是空壳，不含它们的字）。 */
const shown = (tree: vue.VNode): string => text(tree);

let scope = vue.effectScope();
let run: SetupRun<Render> | null = null;
beforeEach(() => {
  setActivePinia(createPinia());
  scope = vue.effectScope();
  rpcCall.mockReset();
  rpcCall.mockImplementation(async () => undefined);
});
afterEach(() => { run?.unmount(); run = null; });

async function mountPanel(): Promise<{ chat: ReturnType<typeof useChat>; render: () => Promise<vue.VNode> }> {
  const chat = useChat();
  run = await runSetup<Render>(WS_FILE, { selected: null }, scope, { inlineTemplate: true });
  run.mount();
  const bindings = run.bindings;
  return { chat, render: async () => { await vue.nextTick(); return bindings({}, []); } };
}

describe('右栏「计划」：每步一行，状态靠形状、字重和读屏文字', () => {
  it('完成是对勾、进行中是实心点且行带加粗的类、待做是空心圈；读屏读得出「已完成 / 进行中 / 待做」', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = history(FOUR);
    const tree = await render();
    expect(rows(tree)).toEqual([
      { state: '已完成', mark: 'icon:check@12', title: '读日志，找到出错的上游', tooltip: '读日志，找到出错的上游', now: false, wait: null },
      { state: '已完成', mark: 'icon:check@12', title: '确认 orders-api 的状态', tooltip: '确认 orders-api 的状态', now: false, wait: null },
      { state: '进行中', mark: 'dot', title: '重启 orders-api', tooltip: '重启 orders-api', now: true, wait: null },
      { state: '待做', mark: 'ring', title: '验证 502 已消失', tooltip: '验证 502 已消失', now: false, wait: null },
    ]);
    // 读屏：是一个有序列表，名字叫「计划步骤」；每步的状态挂在 role="img" 的图形上
    expect(planList(tree)!.props?.['aria-label']).toBe('计划步骤');
    expect(planGroup(tree).count).toBe('4');
    expect(shown(tree)).not.toContain('等你批准');
  });

  it('分组从上到下是「计划」「文件」「改动」，「计划」的步骤列表紧跟在它的分组头下面、在「文件」之前', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = history(FOUR);
    const tree = await render();
    expect(groups(tree).map(g => g.name)).toEqual(['计划', '文件', '改动']);
    const order = topLevel(tree).map(n => (n.type === 'ol' ? '步骤列表' : text(all(n).filter(k => classes(k).includes('gname'))) || null)).filter(Boolean);
    expect(order).toEqual(['计划', '步骤列表', '文件', '改动']);
  });

  it('样式（剥掉注释）：一步是一行 flex，标题放不下就截断；图形有尺寸有墨色；进行中的标题靠字重；行上不用表意的颜色、没有小于 12px 的字', () => {
    const style = sfcBlocks(fs.readFileSync(WS_FILE, 'utf8'), 'WorkspacePanel.vue').style;
    const parsed = [...style.matchAll(/([^{}]*)\{([^}]*)\}/g)].map(m => ({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] }));
    /** 选择器整条相等才算：`.ring` 不会拿到 `.dot, .ring` 那一条。恰好一条，免得后面再来一条同名规则把它盖掉。 */
    const rule = (selector: string): string => {
      const hit = parsed.filter(r => r.selector === selector);
      expect(hit, `${selector} 恰好一条规则`).toHaveLength(1);
      return hit[0].body;
    };
    const decl = (body: string, prop: string): string | undefined => new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+?)\\s*(?:;|$)`).exec(body)?.[1];

    // 一步是一行 flex、竖直居中：标题的截断、「等你批准」靠右、<ol> 不露序号都靠它（li 不再是 list-item）
    const step = rule('.step');
    expect(decl(step, 'display')).toBe('flex');
    expect(decl(step, 'align-items')).toBe('center');
    // 与同一面板里的文件行（.row）同高、同缩进，图标才上下对齐成一列
    const row = rule('.row');
    expect(decl(step, 'height')).toBe(decl(row, 'height'));
    expect(decl(step, 'height')).toBe('30px');
    expect(decl(step, 'padding-left')).toBe('var(--sp-6)');
    expect(decl(row, 'padding')?.split(/\s+/).pop()).toBe('var(--sp-6)');

    const title = rule('.stitle');
    expect(title).toMatch(/overflow:\s*hidden/);
    expect(title).toMatch(/text-overflow:\s*ellipsis/);
    expect(title).toMatch(/white-space:\s*nowrap/);
    expect(title).toMatch(/min-width:\s*0/);
    const nowTitle = rule('.step.now .stitle');
    expect(decl(nowTitle, 'font-weight')).toBe('var(--w-bd)');
    expect(decl(nowTitle, 'color')).toBe('var(--c-ink)');

    // 状态靠形状：实心点和空心圈都是 7px 的圆，一个填墨色、一个只描边。少了哪一条，那个状态就什么也看不见
    const both = rule('.dot, .ring');
    expect(decl(both, 'width')).toBe('7px');
    expect(decl(both, 'height')).toBe('7px');
    expect(decl(both, 'border-radius')).toBe('50%');
    expect(decl(rule('.dot'), 'background')).toBe('var(--c-ink)');
    expect(decl(rule('.ring'), 'border')).toMatch(/^\d(?:\.\d)?px solid var\(--c-ink-2\)$/);
    expect(decl(rule('.ring'), 'background')).toBeUndefined();
    // 对勾的线宽照定稿（2.2，比图标默认的粗）
    expect(decl(rule('.step :deep(svg)'), 'stroke-width')).toBe('2.2');

    // 「等你批准」不被长标题挤掉；是标签字号，不是更小的字
    const wait = rule('.swait');
    expect(decl(wait, 'flex')).toBe('0 0 auto');
    expect(decl(wait, 'font-size')).toBe('var(--t-aux-size)');

    // 计划这几条规则里只有墨色两档：不用成功 / 警示 / 错误 / 信号色，也不用右栏淡玻璃上不够对比度的弱文字色
    const planRules = parsed.filter(r => /\.(?:step|dot|ring|stitle|swait)\b/.test(r.selector));
    expect(planRules.length).toBeGreaterThanOrEqual(6);
    const colors = planRules.flatMap(r => [...r.body.matchAll(/var\((--c-[a-z0-9-]+)\)/g)].map(c => c[1]));
    expect([...new Set(colors)].sort()).toEqual(['--c-ink', '--c-ink-2']);
    // 字号只走主题里的字号变量（最小的一档是标签 12px），不写像素数
    const sizes = planRules.flatMap(r => [...r.body.matchAll(/font-size:\s*([^;]+?)\s*(?:;|$)/g)].map(f => f[1]));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toMatch(/^var\(--t-[a-z]+-size\)$/);
    // 计划里没有信号点：样式里不画，模板里也不用全站那一个
    expect(style).not.toMatch(/\.sig-dot/);
  });
});

describe('右栏「计划」：「等你批准」只在当前会话有请求在等时出现，只落在进行中的那一步', () => {
  it('当前会话有请求在等：进行中的那一步行尾写「等你批准」，行首仍是墨色实心点；其余各行不变', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = history(FOUR);
    chat.pendingPerms = [perm('q1', 'A')];
    const list = rows(await render());
    expect(list.map(r => r.wait)).toEqual([null, null, '等你批准', null]);
    expect(list.map(r => r.mark)).toEqual(['icon:check@12', 'icon:check@12', 'dot', 'ring']);
    // 状态的读法不因为在等批准而变
    expect(list.map(r => r.state)).toEqual(['已完成', '已完成', '进行中', '待做']);
    // 批完（卡撤掉）：行尾的字没了
    chat.pendingPerms = [];
    const after = rows(await render());
    expect(after.map(r => r.wait)).toEqual([null, null, null, null]);
    expect(after[2].mark).toBe('dot');
  });

  it('别的会话的请求不算：只有别的会话在等时，这里不写「等你批准」；切到那个会话才算', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = history(FOUR);
    chat.pendingPerms = [perm('q1', 'B')];
    const here = rows(await render());
    expect(here.map(r => r.wait)).toEqual([null, null, null, null]);
    expect(here[2].mark).toBe('dot');
    chat.activeId = 'B';
    const there = rows(await render());
    expect(there.map(r => r.wait)).toEqual([null, null, '等你批准', null]);
    expect(there[2].mark).toBe('dot');
  });

  it('没有进行中的一步（全部完成，或都还没开始）：有请求在等也不写「等你批准」，哪一行都不出信号点', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.pendingPerms = [perm('q1', 'A')];
    for (const steps of [
      [{ title: '甲', status: 'completed' }, { title: '乙', status: 'completed' }],
      [{ title: '甲', status: 'pending' }, { title: '乙', status: 'pending' }],
    ] as Step[][]) {
      chat.messages = history(steps);
      const tree = await render();
      expect(rows(tree).map(r => r.wait)).toEqual([null, null]);
      expect(rows(tree).map(r => r.mark)).toEqual(steps.map(s => (s.status === 'completed' ? 'icon:check@12' : 'ring')));
      expect(shown(tree)).not.toContain('等你批准');
    }
  });
});

describe('右栏「计划」：分组的折叠', () => {
  it('没有计划：分组仍在，计数是 0，默认收起、什么说明都不露；点开是一句说明，没有步骤列表', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = [u('u1', '你好')];
    let tree = await render();
    expect(planGroup(tree)).toMatchObject({ name: '计划', count: '0', ...SHUT });
    expect(planList(tree)).toBeUndefined();
    expect(shown(tree)).not.toContain('模型会把计划列在这里');
    planGroup(tree).click();
    tree = await render();
    expect(planGroup(tree)).toMatchObject(OPEN);
    expect(planList(tree)).toBeUndefined();
    expect(shown(tree)).toContain('还没有计划');
    expect(shown(tree)).toContain('步骤多的任务，模型会把计划列在这里');
    // 再点一下收回去
    planGroup(tree).click();
    tree = await render();
    expect(planGroup(tree)).toMatchObject(SHUT);
    expect(shown(tree)).not.toContain('模型会把计划列在这里');
  });

  it('有计划：默认展开——历史晚于挂载取回来也一样；展开时不出「没有计划」的说明', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    expect(planGroup(await render()), '挂载那一刻还没有历史').toMatchObject(SHUT);
    chat.messages = history(FOUR);
    const tree = await render();
    expect(planGroup(tree)).toMatchObject(OPEN);
    expect(rows(tree)).toHaveLength(4);
    expect(shown(tree)).not.toContain('模型会把计划列在这里');
  });

  it('用户收起以后，计划再更新也不替他展开；计数照样跟着变', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = history(FOUR);
    let tree = await render();
    planGroup(tree).click();
    tree = await render();
    expect(planGroup(tree)).toMatchObject(SHUT);
    expect(planList(tree)).toBeUndefined();
    // 模型又更新了一次计划（多了一步，进度往前走了）
    const next: Step[] = [...FOUR.slice(0, 2), { title: '重启 orders-api', status: 'completed' }, { title: '验证 502 已消失', status: 'in_progress' }, { title: '写一段事故记录', status: 'pending' }];
    chat.messages = [...history(FOUR), ...history(next, 'P2')];
    tree = await render();
    expect(planGroup(tree)).toMatchObject({ count: '5', ...SHUT });
    expect(planList(tree)).toBeUndefined();
    // 来了批准请求也不替他展开
    chat.pendingPerms = [perm('q1', 'A')];
    tree = await render();
    expect(planGroup(tree).expanded).toBe(false);
    expect(shown(tree)).not.toContain('等你批准');
    // 他自己点开：看到的是最新那一份
    planGroup(tree).click();
    tree = await render();
    expect(rows(tree).map(r => `${r.state}:${r.title}${r.wait ? `（${r.wait}）` : ''}`)).toEqual([
      '已完成:读日志，找到出错的上游', '已完成:确认 orders-api 的状态', '已完成:重启 orders-api', '进行中:验证 502 已消失（等你批准）', '待做:写一段事故记录',
    ]);
  });

  it('用户在没有计划时点开过，之后计划来了仍开着；再收起，计划没了（换到没有计划的会话）也不替他改回去', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    let tree = await render();
    planGroup(tree).click();
    chat.messages = history(FOUR);
    tree = await render();
    expect(planGroup(tree).expanded).toBe(true);
    expect(rows(tree)).toHaveLength(4);
    planGroup(tree).click();
    expect(planGroup(await render()).expanded).toBe(false);
    chat.messages = [];
    expect(planGroup(await render())).toMatchObject({ count: '0', expanded: false });
    chat.messages = history(FOUR);
    expect(planGroup(await render())).toMatchObject({ count: '4', expanded: false });
  });
});

describe('右栏「计划」：数据接的是 collectPlan(chat.messages, chat.toolCards, lastTurnLive)', () => {
  const NEXT: Step[] = [{ title: '重启 orders-api', status: 'completed' }, { title: '验证 502 已消失', status: 'in_progress' }];

  it('实时卡片（正在跑的回合）：成功的 plan_update 立刻替换历史里的那一份；失败的不算，停在上一份', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    chat.messages = history(FOUR);
    const live = (success: boolean) =>
      ({ toolUseId: 'L1', name: 'plan_update', title: '更新计划', input: JSON.stringify({ tool_title: '更新计划', steps: NEXT }), startedAt: 1, success, output: 'o', endedAt: 2 });
    chat.toolCards = [live(false)];
    expect(rows(await render()).map(r => r.title), '引擎没认：停在上一份').toEqual(FOUR.map(s => s.title));
    chat.toolCards = [live(true)];
    const tree = await render();
    expect(rows(tree).map(r => `${r.state}:${r.title}`)).toEqual(['已完成:重启 orders-api', '进行中:验证 502 已消失']);
    expect(planGroup(tree).count).toBe('2');
  });

  it('历史里最后一个回合的 plan_update 还没有结果：回合还在跑就算，回合不在跑（中断了）就不算——与改动清单同一份「还在不在跑」', async () => {
    const { chat, render } = await mountPanel();
    chat.activeId = 'A';
    const midway = () => [...history(FOUR), u('u2', '继续'), planUse('a2', 'P2', NEXT)];
    chat.messages = midway();
    expect(rows(await render()).map(r => r.title), '不在跑：没有结果的那次是中断，停在上一份').toEqual(FOUR.map(s => s.title));
    // 中途接上正在跑的会话
    chat.running = true; chat.midRun = true;
    expect(rows(await render()).map(r => r.title), '还在跑：结果没到也算').toEqual(NEXT.map(s => s.title));
    // 回合落下、历史重取回来仍没有结果
    chat.running = false; chat.midRun = false;
    await vue.nextTick();
    chat.messages = midway();
    expect(rows(await render()).map(r => r.title)).toEqual(FOUR.map(s => s.title));
  });
});
