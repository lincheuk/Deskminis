/** 阶段 2 新界面合并前复核（shell 组）：外壳的浮层、分档与顶栏开关。
 *
 *  外壳 AppShell 与顶栏 TopBar 都是真跑：模板一并编进 setup（inlineTemplate），从渲染出来的 VNode 上取子组件的 props、
 *  事件处理器和 v-show 的值，点的是模板上真绑着的那个处理器。窗口大小经 lib/tier 自己订的 resize 改。
 *  样式上的事（滑出的右栏滚不动、信号点压在图标的哪一角）钉在剥掉注释的样式段上。
 *  后半是独立复核提的意见（「复核 n」），编号照复核意见。 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, isVNode, nextTick, type VNode } from 'vue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';
import { initStore, resetStoreRpc, type Chat, type PendingCard } from './renderer-store-fixture';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));

const UI = join(__dirname, '../src/renderer/src/ui');
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : [];
const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
const named = (nodes: VNode[], file: string): VNode | undefined => nodes.find(n => String((n.type as { name?: string })?.name ?? '').endsWith(file));

/** 剥掉注释的样式段里，选择器恰好是给定那一个的规则体。 */
function ruleOf(file: string, selector: string): string {
  const style = sfcBlocks(readFileSync(join(UI, file), 'utf8'), file).style;
  const hit = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].trim() === selector);
  expect(hit, `${file} 的样式里要恰好有一条 ${selector} { … }`).toHaveLength(1);
  return hit[0][2];
}

/** 窗口桩：整个文件共用一个——lib/tier 只在首次加载时读一次窗口大小、订一次 resize。监听按（类型、函数、是否捕获）记，摘也按这三样摘。 */
interface Listener { type: string; fn: (e: any) => void; capture: boolean }
const listeners: Listener[] = [];
const win = {
  deskminis: {}, innerWidth: 1440, innerHeight: 900,
  addEventListener(type: string, fn: (e: any) => void, capture?: boolean) {
    if (!listeners.some(l => l.type === type && l.fn === fn && l.capture === !!capture)) listeners.push({ type, fn, capture: !!capture });
  },
  removeEventListener(type: string, fn: (e: any) => void, capture?: boolean) {
    const i = listeners.findIndex(l => l.type === type && l.fn === fn && l.capture === !!capture);
    if (i >= 0) listeners.splice(i, 1);
  },
};
async function resize(w: number, h: number): Promise<void> {
  win.innerWidth = w; win.innerHeight = h;
  for (const l of listeners.filter(x => x.type === 'resize')) l.fn({});
  await nextTick();
}

const SESSION = 'S';
const perm = (requestId: string, sessionId = SESSION): PendingCard => ({ requestId, sessionId, detail: 'rm -rf build', kind: 'shell', toolTitle: '运行命令' });
const runs: SetupRun<Render>[] = [];
let chat: Chat;

beforeAll(() => {
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});
beforeEach(async () => {
  resetStoreRpc(probe);
  chat = await initStore(probe);
});
afterEach(() => { runs.splice(0).forEach(r => r.unmount()); });

/** 进到一个有消息的会话里。 */
function enterChat(): void {
  chat.activeId = SESSION;
  chat.messages = [{ id: 'U', role: 'user', parts: [{ type: 'text', value: '看看日志' }] }] as typeof chat.messages;
}

async function shell(w: number, h: number) {
  await resize(w, h);
  const s = await runSetup<Render>(join(UI, 'AppShell.vue'), {}, effectScope(), { inlineTemplate: true });
  runs.push(s);
  const nodes = (): VNode[] => all(s.bindings({}, []));
  const top = (): VNode => named(nodes(), 'TopBar.vue')!;
  const aside = (): VNode => nodes().find(n => n.type === 'aside')!;
  return {
    nodes, top, aside,
    tier: () => nodes().find(n => classes(n).includes('shell'))!.props!['data-tier'] as string,
    rail: () => named(nodes(), 'NavRail.vue')!,
    panel: () => named(nodes(), 'WorkspacePanel.vue')!,
    // 两栏的显隐是 v-show：没有组件实例时指令挂不上 VNode，改从顶栏拿同一份状态（模板上接的是不是同一份，见下面「接线」一例）
    railShown: () => top().props!['rail-open'] === true,
    asideShown: () => top().props!['aside-open'] === true && top().props!['aside-toggle'] === true,
    scrim: () => nodes().some(n => classes(n).includes('scrim')),
    preview: () => named(nodes(), 'PreviewPane.vue')?.props?.path as string | undefined,
    review: () => named(nodes(), 'ChangeReview.vue')?.props?.id as string | undefined,
    tabs: () => named(nodes(), 'TabBar.vue')?.props?.open as string[] | undefined,
    pickTab: async (p: string | null) => { named(nodes(), 'TabBar.vue')!.props!.onPick(p); await nextTick(); },
    welcome: () => named(nodes(), 'StageWelcome.vue'),
    toggleRail: async () => { top().props!.onToggleRail(); await nextTick(); },
    toggleAside: async () => { top().props!.onToggleAside(); await nextTick(); },
    grab: async () => { nodes().find(n => classes(n).includes('grab'))!.props!.onClick(); await nextTick(); },
  };
}

describe('接线：两栏的显隐与顶栏开关读的是同一份状态', () => {
  it('模板上 v-show 与顶栏的 props 用同一组名字', () => {
    const tpl = sfcBlocks(readFileSync(join(UI, 'AppShell.vue'), 'utf8'), 'AppShell.vue').template;
    const topTag = /<TopBar\b((?:"[^"]*"|[^">])*)\/>/.exec(tpl)?.[1] ?? '';
    expect(topTag).toContain(' :rail-open="railOpen"');
    expect(topTag).toContain(' :aside-open="wsOpen"');
    expect(topTag).toContain(' :aside-toggle="asideHere"');
    expect(tpl).toMatch(/<NavRail v-show="railOpen"/);
    expect(tpl).toMatch(/<aside\s+v-show="wsOpen && asideHere"/);
  });
});

describe('发现 1：滑出的右栏内容比窗口高时要能在里面滚', () => {
  const body = (selector: string): string => ruleOf('AppShell.vue', selector);
  it('浮层形态的高度有上限（到底边留一个列距），不再是 max-height: none', () => {
    // 右栏的高度跟着内容走（.aside 的 align-self: flex-start 对绝对定位的盒子同样管用），没有上限就伸出窗口底边、里面的滚动永不触发
    expect(body('.aside')).toMatch(/align-self:\s*flex-start/);
    const floats = body('.aside.floats');
    expect(floats).toMatch(/max-height:\s*calc\(100% - var\(--gap\)\)/);
    expect(floats).toMatch(/bottom:\s*var\(--gap\)/);
    expect(floats).not.toMatch(/max-height:\s*none/);
  });
  it('窄档的底部面板自己定高，不吃这个上限：拉满仍是整高', () => {
    expect(body('[data-tier="narrow"] .aside.floats')).toMatch(/height:\s*56%;\s*max-height:\s*none/);
    expect(body('[data-tier="narrow"] .aside.floats.full')).toMatch(/height:\s*100%/);
  });
});

describe('发现 2：窄、中两档预览独占时，当前会话的批准条不能被盖在后面', () => {
  it.each([[720, 1024, 'medium'], [360, 780, 'narrow']] as const)('%i×%i：预览开着时来了请求 → 回到对话，文档标签留着', async (w, h, tier) => {
    enterChat();
    const v = await shell(w, h);
    expect(v.tier()).toBe(tier);
    chat.pendingFilePreview = 'error.log'; await nextTick();
    expect(v.preview()).toBe('error.log');
    // 别的会话的请求不归这里管：它的卡不在这一列里
    chat.pendingPerms = [perm('R0', 'OTHER')]; await nextTick();
    expect(v.preview()).toBe('error.log');
    chat.pendingPerms = [perm('R0', 'OTHER'), perm('R1')]; await nextTick();
    expect(v.preview()).toBeUndefined();
    expect(v.tabs()).toEqual(['error.log']);
    expect(named(v.nodes(), 'StageChat.vue')!.props!.narrow).toBe(false);
  });
  it('请求已经等着时再点文件、点改动：预览和审阅都不盖上来；批完就打得开', async () => {
    enterChat();
    chat.pendingPerms = [perm('R1')];
    const v = await shell(720, 1024);
    v.panel().props!.onOpen('a.md'); await nextTick();
    expect(v.preview()).toBeUndefined();
    v.panel().props!.onReview('CP-1'); await nextTick();
    expect(v.review()).toBeUndefined();
    chat.pendingPerms = []; await nextTick();
    v.panel().props!.onOpen('a.md'); await nextTick();
    expect(v.preview()).toBe('a.md');
  });
  it('宽档放得下两列，批准条本来就在预览左边：预览不动', async () => {
    enterChat();
    const v = await shell(1024, 768);
    expect(v.tier()).toBe('wide');
    chat.pendingFilePreview = 'error.log'; await nextTick();
    chat.pendingPerms = [perm('R1')]; await nextTick();
    expect(v.preview()).toBe('error.log');
  });
  it('宽档开着预览等批准，窗口拉窄到中档 → 回到对话', async () => {
    enterChat();
    const v = await shell(1024, 768);
    chat.pendingFilePreview = 'error.log'; await nextTick();
    chat.pendingPerms = [perm('R1')]; await nextTick();
    await resize(720, 768);
    expect(v.tier()).toBe('medium');
    expect(v.preview()).toBeUndefined();
  });
});

describe('发现 3：浮层开着时 Esc 只收浮层，不传给下面聚焦着的批准条', () => {
  const escListeners = (): Listener[] => listeners.filter(l => l.type === 'keydown');
  it.each([
    ['窄档左抽屉', 360, 780, 'rail'],
    ['窄档底部面板', 360, 780, 'aside'],
    ['中档滑出的右栏', 720, 1024, 'aside'],
  ] as const)('%s', async (_name, w, h, which) => {
    enterChat();
    const v = await shell(w, h);
    const open = (): boolean => which === 'rail' ? v.railShown() : v.asideShown();
    expect(escListeners()).toHaveLength(0);
    await (which === 'rail' ? v.toggleRail() : v.toggleAside());
    expect(open()).toBe(true);
    // 在捕获阶段订：批准条在卡片自己身上接 Esc 并拒绝请求，冒泡阶段轮不到窗口先说话
    expect(escListeners().map(l => l.capture)).toEqual([true]);
    const other = { key: 'a', stopPropagation: vi.fn() };
    escListeners()[0].fn(other);
    expect(other.stopPropagation).not.toHaveBeenCalled();
    expect(open()).toBe(true);
    const esc = { key: 'Escape', stopPropagation: vi.fn() };
    escListeners()[0].fn(esc);
    await nextTick();
    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(open()).toBe(false);
    // 浮层收起后监听摘掉（摘的也是捕获阶段那一个），之后的 Esc 照常落到批准条上
    expect(escListeners()).toHaveLength(0);
  });
});

describe('发现 4：新会话页也有右栏开关，点了能打开，默认收着', () => {
  it.each([[1440, 900, 'xwide'], [1024, 768, 'wide'], [360, 780, 'narrow']] as const)('%i×%i', async (w, h, tier) => {
    const v = await shell(w, h);
    expect(v.tier()).toBe(tier);
    expect(named(v.nodes(), 'StageWelcome.vue'), '没有选中会话：舞台上是新会话页').toBeDefined();
    expect(v.top().props).toMatchObject({ 'aside-toggle': true, 'aside-open': false, 'aside-col': false });
    expect(v.asideShown()).toBe(false);
    await v.toggleAside();
    expect(v.asideShown()).toBe(true);
    // 新会话页照定稿不带右栏那一列：打开的是浮层，顶栏的右侧按钮不挪位置
    expect(v.top().props).toMatchObject({ 'aside-open': true, 'aside-col': false });
    expect(classes(v.aside())).toContain('floats');
    await v.toggleAside();
    expect(v.asideShown()).toBe(false);
  });
  it('选了目录、会话已建但还没发消息：照样打得开', async () => {
    chat.activeId = SESSION;
    const v = await shell(1440, 900);
    expect(named(v.nodes(), 'StageWelcome.vue')).toBeDefined();
    await v.toggleAside();
    expect(v.asideShown()).toBe(true);
  });
  it('超宽档：发出第一条消息后右栏回到占列，浮层状态和它的 Esc 监听不留着', async () => {
    chat.activeId = SESSION;
    const v = await shell(1440, 900);
    await v.toggleAside();
    expect(listeners.filter(l => l.type === 'keydown')).toHaveLength(1);
    enterChat(); await nextTick();
    expect(v.top().props).toMatchObject({ 'aside-open': true, 'aside-col': true });
    expect(classes(v.aside())).not.toContain('floats');
    expect(listeners.filter(l => l.type === 'keydown')).toHaveLength(0);
    // 回到新会话页：又是默认收着
    chat.activeId = ''; chat.messages = []; await nextTick();
    expect(v.asideShown()).toBe(false);
  });
  it('管理页没有右栏，也没有它的开关；在这里切右栏（托盘菜单走的同一个函数）不留下看不见的浮层', async () => {
    // 窄档：浮层状态一旦置上，遮罩和吞 Esc 的监听就跟着出来，右栏本身却不渲染
    const v = await shell(360, 780);
    v.rail().props!.onView('settings'); await nextTick();
    expect(v.top().props!['aside-toggle']).toBe(false);
    await v.toggleAside();
    expect(v.top().props!['aside-open']).toBe(false);
    expect(v.scrim()).toBe(false);
    expect(listeners.filter(l => l.type === 'keydown')).toHaveLength(0);
  });
});

describe('发现 5：底部面板每次打开都从半屏起', () => {
  it.each([
    ['顶栏的右栏开关', async (v: Awaited<ReturnType<typeof shell>>) => { await v.toggleAside(); }],
    // 抽屉不关、直接再点右栏开关换回来：复位不能只发生在「浮层全关掉」的那一下
    ['顶栏的左栏开关（换成抽屉）', async (v: Awaited<ReturnType<typeof shell>>) => { await v.toggleRail(); }],
    ['点遮罩', async (v: Awaited<ReturnType<typeof shell>>) => { v.nodes().find(n => classes(n).includes('scrim'))!.props!.onClick({}); await nextTick(); }],
  ] as const)('拉满后用%s关掉，再打开不是拉满', async (_name, close) => {
    enterChat();
    const v = await shell(360, 780);
    await v.toggleAside();
    expect(classes(v.aside())).not.toContain('full');
    await v.grab();
    expect(classes(v.aside())).toContain('full');
    await close(v);
    expect(v.asideShown()).toBe(false);
    await v.toggleAside();
    expect(v.asideShown()).toBe(true);
    expect(classes(v.aside())).not.toContain('full');
  });
});

describe('发现 6：窄档在浮层里选了去处，浮层要收起', () => {
  it('抽屉里点当前已经打开的会话（视图、会话都没变）：抽屉收起', async () => {
    enterChat();
    const v = await shell(360, 780);
    await v.toggleRail();
    expect([v.railShown(), v.scrim()]).toEqual([true, true]);
    v.rail().props!.onView('chat'); await nextTick();
    expect([v.railShown(), v.scrim()]).toEqual([false, false]);
  });
  it('底部面板里点文件、点改动：面板和遮罩收起，预览 / 审阅露出来；再点同一个文件也收', async () => {
    enterChat();
    const v = await shell(360, 780);
    await v.toggleAside();
    v.panel().props!.onOpen('error.log'); await nextTick();
    expect([v.asideShown(), v.scrim(), v.preview()]).toEqual([false, false, 'error.log']);
    await v.toggleAside();
    v.panel().props!.onOpen('error.log'); await nextTick();
    expect([v.asideShown(), v.scrim()]).toEqual([false, false]);
    await v.toggleAside();
    v.panel().props!.onReview('CP-1'); await nextTick();
    expect([v.asideShown(), v.scrim(), v.review()]).toEqual([false, false, 'CP-1']);
  });
  it.each([[720, 1024, 'medium'], [1024, 768, 'wide']] as const)('%i×%i 滑出的右栏没有遮罩：连着点文件不收', async (w, h, tier) => {
    enterChat();
    const v = await shell(w, h);
    expect(v.tier()).toBe(tier);
    await v.toggleAside();
    v.panel().props!.onOpen('a.md'); await nextTick();
    v.panel().props!.onOpen('b.md'); await nextTick();
    expect([v.asideShown(), v.preview()]).toEqual([true, 'b.md']);
  });
});

describe('发现 7：左栏收着时，「有会话等你批准」标在顶栏的左栏开关上', () => {
  const base = { title: '设置', asideOpen: false, termOpen: false, railCol: null, asideCol: false, asideToggle: false, navTitle: false };
  async function railButton(railOpen: boolean): Promise<{ label: unknown; title: unknown; dots: number }> {
    const top = await runSetup<Render>(join(UI, 'TopBar.vue'), { ...base, railOpen }, effectScope(), { inlineTemplate: true });
    runs.push(top);
    const left = all(top.bindings({}, [])).find(n => classes(n).includes('left'))!;
    const buttons = all(left.children).filter(n => n.type === 'button');
    expect(buttons).toHaveLength(1);
    return {
      label: buttons[0].props!['aria-label'], title: buttons[0].props!.title,
      dots: all(buttons[0].children).filter(n => n.type === 'span' && classes(n).includes('sig-dot')).length,
    };
  }
  it('有请求等着、左栏收着：开关上一个信号点，读屏读得出', async () => {
    chat.pendingPerms = [perm('R1', 'OTHER')];
    expect(await railButton(false)).toEqual({ label: '展开左侧栏，有会话等你批准', title: '侧栏：有会话等你批准', dots: 1 });
  });
  it('等的就是当前会话也点：人在设置页时，对话里那张卡看不见', async () => {
    chat.activeId = SESSION;
    chat.pendingPerms = [perm('R1')];
    expect(await railButton(false)).toEqual({ label: '展开左侧栏，有会话等你批准', title: '侧栏：有会话等你批准', dots: 1 });
  });
  it('信号点从按钮自己量位置：不占排版的位置（不把图标挤偏），也不落到别处', () => {
    expect(ruleOf('TopBar.vue', '.ib')).toMatch(/position:\s*relative/);
    expect(ruleOf('TopBar.vue', '.ib .sig-dot')).toMatch(/position:\s*absolute;\s*top:[^;]+;\s*left:[^;]+;/);
  });
  it('左栏开着（会话行上自己标着）或没有请求：不点', async () => {
    chat.pendingPerms = [perm('R1', 'OTHER')];
    expect(await railButton(true)).toEqual({ label: '收起左侧栏', title: '侧栏', dots: 0 });
    chat.pendingPerms = [];
    expect(await railButton(false)).toEqual({ label: '展开左侧栏', title: '侧栏', dots: 0 });
  });
});

describe('复核 1：新会话页的右栏里建出会话（选目录、粘贴路径会先建），右栏不收', () => {
  it.each([[1440, 900, 'xwide'], [1024, 768, 'wide'], [360, 780, 'narrow']] as const)('%i×%i：没有会话 → 刚建的会话，右栏仍开着；之后换会话照旧收', async (w, h, tier) => {
    const v = await shell(w, h);
    expect(v.tier()).toBe(tier);
    expect(chat.activeId).toBe('');
    await v.toggleAside();
    // 路径无效时报错就写在右栏里：这一步收起，用户看到的是面板消失、目录没变，不知道失败了
    chat.activeId = SESSION; await nextTick();
    expect(v.welcome(), '会话建了、还没发消息：仍是新会话页').toBeDefined();
    expect(v.asideShown()).toBe(true);
    chat.activeId = 'OTHER'; await nextTick();
    expect(v.asideShown()).toBe(false);
  });
});

describe('复核 2：新会话页（会话建了、还没发消息）点文件树里的文件，预览真的打开', () => {
  it.each([[1440, 900, 'xwide'], [720, 1024, 'medium']] as const)('%i×%i：预览独占舞台，左栏不收成图标条；点会话标签回新会话页', async (w, h, tier) => {
    chat.activeId = SESSION;
    const v = await shell(w, h);
    expect(v.tier()).toBe(tier);
    await v.toggleAside();
    v.panel().props!.onOpen('error.log'); await nextTick();
    expect(v.preview()).toBe('error.log');
    expect(v.tabs()).toEqual(['error.log']);
    // 没有对话列要让宽度：左栏照旧是整栏，顶栏的列跟着它
    expect(v.rail().props!.compact).toBe(false);
    expect(v.top().props!['rail-col']).toBe('full');
    // 没有对话列，也就没有调列宽的拖柄
    expect(named(v.nodes(), 'StageChat.vue')).toBeUndefined();
    expect(v.nodes().some(n => classes(n).includes('pane-handle'))).toBe(false);
    // 新会话页还挂着（输入卡里打了一半的字不能丢），只是藏起来
    expect(v.welcome()).toBeDefined();
    await v.pickTab(null);
    expect(v.preview()).toBeUndefined();
    expect(v.welcome()).toBeDefined();
    expect(v.tabs(), '文档标签留着，点一下回去').toEqual(['error.log']);
  });
  it('预览开着时新会话页是藏起来而不是卸掉', () => {
    // v-show 的值从 VNode 上取不到（见 shell() 里的说明），藏与卸的区别钉在剥掉注释的模板上
    const tpl = sfcBlocks(readFileSync(join(UI, 'AppShell.vue'), 'utf8'), 'AppShell.vue').template;
    expect(tpl).toMatch(/<StageWelcome v-if="!inChat" v-show="!paneOpen"/);
  });
  it('窄档：底部面板和遮罩收起，预览露出来', async () => {
    chat.activeId = SESSION;
    const v = await shell(360, 780);
    await v.toggleAside();
    v.panel().props!.onOpen('error.log'); await nextTick();
    expect([v.asideShown(), v.scrim(), v.preview()]).toEqual([false, false, 'error.log']);
  });
  it('会话里照旧：预览和对话列并排，左栏收成图标条', async () => {
    enterChat();
    const v = await shell(1440, 900);
    v.panel().props!.onOpen('error.log'); await nextTick();
    expect(v.rail().props!.compact).toBe(true);
    expect(v.top().props!['rail-col']).toBe('mini');
    expect(named(v.nodes(), 'StageChat.vue')).toBeDefined();
    expect(v.nodes().some(n => classes(n).includes('pane-handle'))).toBe(true);
  });
});

describe('复核 3：左栏收成图标条时没有会话行，「有会话等你批准」在图标条里有标记、有去处', () => {
  const emitted: unknown[][] = [];
  let open: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    emitted.length = 0;
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>);
    open = vi.fn(async () => {});
    chat.open = open as unknown as typeof chat.open;
  });
  afterEach(() => { vi.restoreAllMocks(); });
  /** 图标条里的标记：按钮（没有就是 undefined）。 */
  async function marks(view: string, compact = true): Promise<VNode[]> {
    const nav = await runSetup<Render>(join(UI, 'NavRail.vue'), { view, compact }, effectScope(), { inlineTemplate: true, emit: (...a) => { emitted.push(a); } });
    runs.push(nav);
    return all(nav.bindings({}, [])).filter(n => n.type === 'button' && all(n.children).some(c => c.type === 'span' && classes(c).includes('sig-dot')));
  }
  it('别的会话在等：一个带信号点的按钮，读屏读得出；点它去最早在等的那个会话', async () => {
    chat.activeId = SESSION;
    chat.pendingPerms = [perm('R1', 'FIRST'), perm('R2', 'SECOND'), perm('R3')];
    const found = await marks('chat');
    expect(found).toHaveLength(1);
    expect(found[0].props).toMatchObject({ 'aria-label': '有会话等你批准，点按去批准', title: '有会话等你批准' });
    found[0].props!.onClick();
    expect(open.mock.calls).toEqual([['FIRST']]);
    expect(emitted).toEqual([['view', 'chat']]);
  });
  it('只有当前会话在等、人就在对话里：卡在预览旁边看得见，不标', async () => {
    chat.activeId = SESSION;
    chat.pendingPerms = [perm('R1')];
    expect(await marks('chat')).toHaveLength(0);
  });
  it('当前会话在等、人在设置页：标，点它回到对话', async () => {
    chat.activeId = SESSION;
    chat.pendingPerms = [perm('R1')];
    const found = await marks('settings');
    expect(found).toHaveLength(1);
    found[0].props!.onClick();
    expect(open.mock.calls).toEqual([[SESSION]]);
    expect(emitted).toEqual([['view', 'chat']]);
  });
  it('没有请求：不标', async () => {
    chat.activeId = SESSION;
    expect(await marks('chat')).toHaveLength(0);
  });
  it('信号点压在图标上，不占排版的位置', () => {
    expect(ruleOf('NavRail.vue', '.wait')).toMatch(/position:\s*relative/);
    expect(ruleOf('NavRail.vue', '.wait .sig-dot')).toMatch(/position:\s*absolute;\s*top:[^;]+;\s*left:[^;]+;/);
  });
  it('外壳把「收成图标条」接到左栏上', () => {
    const tpl = sfcBlocks(readFileSync(join(UI, 'AppShell.vue'), 'utf8'), 'AppShell.vue').template;
    expect(/<NavRail\b((?:"[^"]*"|[^">])*)\/>/.exec(tpl)?.[1] ?? '').toContain(' :compact="railMini"');
  });
});

describe('浮层开着时当前会话来了批准请求：浮层收起，卡不能压在下面等到超时', () => {
  it.each([
    ['窄档左抽屉', 360, 780, 'rail'],
    ['窄档底部面板', 360, 780, 'aside'],
    ['中档滑出的右栏', 720, 1024, 'aside'],
    ['宽档滑出的右栏', 1024, 768, 'aside'],
  ] as const)('%s', async (_name, w, h, which) => {
    enterChat();
    const v = await shell(w, h);
    const open = (): boolean => which === 'rail' ? v.railShown() : v.asideShown();
    await (which === 'rail' ? v.toggleRail() : v.toggleAside());
    expect(open()).toBe(true);
    // 别的会话的请求不归这里管：它的卡不在这一列里
    chat.pendingPerms = [perm('R0', 'OTHER')]; await nextTick();
    expect(open()).toBe(true);
    chat.pendingPerms = [perm('R0', 'OTHER'), perm('R1')]; await nextTick();
    expect(open()).toBe(false);
  });
  it('卡已经等着时自己打开浮层（批之前先看一眼文件）：不拦；又来一张才收；批掉一张不收', async () => {
    enterChat();
    chat.pendingPerms = [perm('R1'), perm('R2')];
    const v = await shell(1024, 768);
    await v.toggleAside();
    expect(v.asideShown()).toBe(true);
    chat.pendingPerms = [perm('R2')]; await nextTick();
    expect(v.asideShown()).toBe(true);
    chat.pendingPerms = [perm('R2'), perm('R3')]; await nextTick();
    expect(v.asideShown()).toBe(false);
  });
  it('超宽档右栏占着自己的一列，盖不到对话：来了请求不动', async () => {
    enterChat();
    const v = await shell(1440, 900);
    expect(v.asideShown()).toBe(true);
    chat.pendingPerms = [perm('R1')]; await nextTick();
    expect(v.asideShown()).toBe(true);
  });
});
