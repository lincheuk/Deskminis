/** 阶段 2 新界面，合并前复核查出的问题（pages-aside 一组）：定时任务页、助手页的行尾菜单与错误提示，右栏浮层里的选中行，标签栏溢出。
 *
 *  能真跑的都真跑：vue/compiler-sfc 把组件连模板编出来（sfc-setup 的 runSetup），在渲染出的 VNode 上按用户的路径调处理函数，
 *  再渲染一遍看结果——钉的是「点了这一行的『…』之后菜单朝哪边开」「焦点走了菜单还在不在」，不是源码里写没写某个词。
 *  没有 DOM：按钮的位置、焦点的去向用只带所需方法的假对象喂进去。纯样式的修复（没有可跑的东西）在剥掉注释的样式段上钉。
 *
 *  「等渲染完再动手」的修复（flush: 'post' 的 watch、await nextTick()）要守住时机：假元素不提前摆好，跟着「渲染」进出——
 *  用测试里一个 flush: 'pre' 的侦听顶替渲染那一步（它排在组件自己的侦听后面、nextTick 和 post 回调前面，和真实的渲染同一个位置）。
 *  组件要是没等渲染就去找元素，拿到的是渲染之前的页面：元素还没有，或者还是旧的那一个。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const { _rpcCall, _rpcOn, _handlers, _rpcLost, _rpcConnect } = vi.hoisted(() => {
  const handlers = new Map<string, (params: any) => unknown>();
  return { _rpcCall: vi.fn(), _rpcOn: vi.fn((method: string, handler: (params: any) => unknown) => { handlers.set(method, handler); }), _handlers: handlers, _rpcLost: vi.fn(), _rpcConnect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: _rpcCall, on: _rpcOn, onLost: _rpcLost, connect: _rpcConnect } }));

import fs from 'node:fs';
import path from 'node:path';
import { effectScope, isVNode, nextTick, reactive, watch, watchEffect, type Ref, type VNode } from 'vue';
import { useChat } from '../src/renderer/src/stores/chat';
import { resetStoreRpc, type AssistantRow } from './renderer-store-fixture';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';

const UI = path.resolve(__dirname, '../src/renderer/src/ui');
const blocks = (name: string) => sfcBlocks(fs.readFileSync(path.join(UI, name), 'utf8').replace(/\r\n/g, '\n'), name);

type Render = (ctx: object, cache: unknown[]) => VNode;
const flatten = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(flatten) : isVNode(v) ? [v, ...flatten(v.children)] : [];
const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
const byClass = (tree: VNode, tag: string, cls: string): VNode[] => flatten(tree).filter(v => v.type === tag && classes(v).includes(cls));
/** 元素自己的字（子节点里的文本；图标是组件空壳，不算）。 */
const textOf = (v: VNode): string => (typeof v.children === 'string' ? v.children : flatten(v.children).map(c => (typeof c.children === 'string' ? c.children : '')).join('')).trim();
/** 模板 ref 在没有真挂载时不会被填上：从渲染出的 VNode 上取出那个 ref，手工放一个假元素进去。 */
const setRef = (v: VNode, el: unknown): void => { (v.ref as unknown as { r: Ref<unknown> }).r.value = el; };
const rectAt = (bottom: number) => ({ getBoundingClientRect: () => ({ top: bottom - 28, bottom, left: 900, right: 928 }) });

const _probe = { call: _rpcCall, on: _rpcOn, handlers: _handlers, lost: _rpcLost, connect: _rpcConnect };
const runs: SetupRun<unknown>[] = [];
/** 用例自己挂的侦听（顶替渲染的那些），用例结束时停掉。 */
const stops: (() => void)[] = [];
/** window 上订的监听（两页都在 onMounted 里订）：收下来由用例自己触发。摘的时候要给回订的那同一个函数才算摘掉。 */
const listeners = new Map<string, (ev?: unknown) => void>();
beforeEach(() => {
  resetStoreRpc(_probe);
  listeners.clear();
  vi.stubGlobal('window', {
    innerWidth: 1440, innerHeight: 900,
    addEventListener: (k: string, f: (ev?: unknown) => void) => { listeners.set(k, f); },
    removeEventListener: (k: string, f: (ev?: unknown) => void) => { if (listeners.get(k) === f) listeners.delete(k); },
  });
});
afterEach(() => { for (const stop of stops.splice(0)) stop(); for (const r of runs.splice(0)) r.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function page(name: string, props: Record<string, unknown> = {}): Promise<{ render: () => VNode; unmount: () => void }> {
  const run = await runSetup<Render>(path.join(UI, name), props, effectScope(), { inlineTemplate: true });
  runs.push(run as SetupRun<unknown>); run.mount();
  return { render: () => run.bindings({}, []), unmount: () => { runs.splice(runs.indexOf(run as SetupRun<unknown>), 1); run.unmount(); } };
}
/** 「已经渲染到页面上的那棵树」：状态变了之后要等渲染那一步才跟上（见文件头）。 */
function painted(render: () => VNode): () => VNode {
  let tree!: VNode;
  stops.push(watchEffect(() => { tree = render(); }, { flush: 'pre' }));
  return () => tree;
}
async function bindings<B>(name: string, props: Record<string, unknown> = {}): Promise<SetupRun<B>> {
  const run = await runSetup<B>(path.join(UI, name), props, effectScope());
  runs.push(run as SetupRun<unknown>);
  return run;
}

/** 页面挂上来会向引擎重取一遍清单：这里的清单由用例直接摆进 store，重取不让它真发（桩会答一个空表，把摆好的行冲掉）。 */
function seeded(): ReturnType<typeof useChat> {
  const chat = useChat();
  for (const k of ['refreshAssistants', 'refreshAllSkills', 'refreshCronJobs'] as const) vi.spyOn(chat, k).mockResolvedValue(undefined);
  return chat;
}
const assistant = (i: number): AssistantRow => ({ id: `as-${i}`, name: `助手 ${i}`, avatar: '助', rules: '', skillIds: [], prompts: [], sortOrder: i });
const job = (i: number, lastSessionId?: string) => ({
  id: `job-${i}`, name: `任务 ${i}`, prompt: '做点什么', scheduleKind: 'interval' as const, scheduleValue: '30',
  enabled: true, lastStatus: '', lastSessionId,
});

describe('助手页：行尾「…」菜单与错误行', () => {
  /** 面板（滚动容器）的底边在 784。open(i, bottom)：点第 i 行的「…」，那颗按钮的底边在 bottom。 */
  async function asst(n: number) {
    const chat = seeded();
    chat.assistants = Array.from({ length: n }, (_, i) => assistant(i));
    const { render } = await page('StageAssistants.vue');
    setRef(render(), rectAt(784));
    const dom = painted(render);
    const size = { menuH: 76 };         // 桌面：两项各 34，加上下内边距
    /** 假的「…」按钮。它后面紧挨着的元素从已渲染的树上找（注释节点不算元素）：菜单还没渲染出来就是 null；
     *  菜单的位置照样式摆——往下开在按钮下面 4px，带 up 在按钮上面 4px。 */
    const btnAt = (i: number, bottom: number) => ({
      ...rectAt(bottom),
      get nextElementSibling() {
        const kids = byClass(dom(), 'div', 'amore')[i].children as VNode[];
        const next = kids.slice(kids.findIndex(k => classes(k).includes('mtrig')) + 1).find(k => typeof k.type === 'string');
        if (!next) return null;
        expect(classes(next)).toContain('amenu');
        const top = classes(next).includes('up') ? bottom - 28 - 4 - size.menuH : bottom + 4;
        return { getBoundingClientRect: () => ({ top, bottom: top + size.menuH }) };
      },
    });
    const trig = (i: number): VNode => byClass(render(), 'button', 'mtrig')[i];
    const menus = (): VNode[] => byClass(render(), 'div', 'amenu');
    const open = async (i: number, bottom: number): Promise<void> => {
      await (trig(i).props!.onClick as (e: unknown) => Promise<void>)({ currentTarget: btnAt(i, bottom) });
    };
    return { render, size, trig, menus, open };
  }

  it('1. 菜单朝哪边开看的是渲染出来的菜单自己出没出面板底边：不认「是不是最后一行」，也不按行高、项数去算', async () => {
    const { size, trig, menus, open } = await asst(8);
    const up = (): boolean => { expect(menus()).toHaveLength(1); return classes(menus()[0]).includes('up'); };

    expect(menus()).toHaveLength(0);
    // 复核实测的那一行：「…」底边在 767，往下开的菜单只露出 13px
    await open(6, 767);                 // 倒数第二行，贴着底边
    expect(up()).toBe(true);
    expect(trig(6).props!['aria-expanded']).toBe(true);
    await open(6, 767);                 // 再点一次收起
    expect(menus()).toHaveLength(0);
    await open(6, 767);                 // 再开还是往上：每次都照往下开重新量，不能拿上一次往上开的位置来量
    expect(up()).toBe(true);

    await open(1, 300);                 // 不收，直接点上面的行：底下地方够，往下开；菜单只有这一个
    expect(up()).toBe(false);
    expect(trig(1).props!['aria-expanded']).toBe(true);
    await open(1, 300);
    await open(7, 300);                 // 最后一行滚到了面板中间：也往下开（地方够）
    expect(up()).toBe(false);
    await open(7, 300);
    // 分界就是菜单自己的底边：76 高、离按钮 4，按钮底边离面板底正好 80 时放得下，少 1px 就往上
    await open(3, 784 - 80);
    expect(up()).toBe(false);
    await open(3, 784 - 80);
    await open(3, 784 - 79);
    expect(up()).toBe(true);
    await open(3, 784 - 79);
    // 菜单变高（触屏上每项 44，共 96；以后多加一项也一样）：分界跟着菜单走，组件里没有另记一份高度
    size.menuH = 96;
    await open(3, 784 - 80);
    expect(up()).toBe(true);
    await open(3, 784 - 80);
    await open(3, 784 - 100);
    expect(up()).toBe(false);
  });

  it('5. 键盘把焦点带到「…」和菜单以外，菜单收起；焦点还在这一行的「…」或菜单项上，不收', async () => {
    const { render, menus, open } = await asst(2);
    // 页面在 window 上听 focusin：焦点落到哪个元素，就问它在不在「…」和菜单的外层（.amore）里
    expect(listeners.has('focusin'), '要在 window 上听 focusin').toBe(true);
    const seen: string[] = [];
    const focusOn = (inMenu: boolean): void => { listeners.get('focusin')!({ target: { closest: (sel: string) => { seen.push(sel); return inMenu ? {} : null; } } }); };
    // 模板里「…」和菜单确实同在一个 .amore 里，「用它开一个会话」在它外面
    const more = byClass(render(), 'div', 'amore')[0];
    expect(byClass(more, 'button', 'mtrig')).toHaveLength(1);
    expect(flatten(more).filter(v => v.type === 'button')).toHaveLength(1);

    await open(0, 200);
    expect(byClass(byClass(render(), 'div', 'amore')[0], 'div', 'amenu')).toHaveLength(1);
    focusOn(true);                      // Tab 进菜单项
    expect(menus()).toHaveLength(1);
    focusOn(false);                     // Tab 走到下一行的按钮上
    expect(menus()).toHaveLength(0);
    expect(new Set(seen)).toEqual(new Set(['.amore']));
  });

  it('5. 离开助手页时，挂在 window 上的监听全摘掉（每进一次页面不多留一组）', async () => {
    seeded();
    const { unmount } = await page('StageAssistants.vue');
    expect([...listeners.keys()].sort()).toEqual(['click', 'focusin']);
    unmount();
    expect([...listeners.keys()]).toEqual([]);
  });

  it('2. 保存或删除失败：错误行一出现就滚进视野（block: nearest），并且是 role="alert"', async () => {
    const chat = useChat();
    vi.spyOn(chat, 'createAssistant').mockRejectedValue(new Error('连不上引擎'));
    type B = { err: Ref<string>; errLine: Ref<unknown>; fName: Ref<string>; startNew(): void; save(): Promise<void> };
    const { bindings: b } = await bindings<B>('StageAssistants.vue');
    const scrollIntoView = vi.fn();
    b.startNew(); b.fName.value = '试一下';
    await nextTick();
    // 错误行是 v-if="err"：有了错误、渲染过之后模板 ref 才指着它（见文件头）。组件要是没等渲染就滚，这时还没有东西可滚
    expect(b.errLine.value).toBeNull();
    stops.push(watch(b.err, (msg) => { b.errLine.value = msg ? { scrollIntoView } : null; }, { flush: 'pre' }));
    await b.save();
    expect(b.err.value).toBe('连不上引擎');
    await nextTick();
    expect(scrollIntoView.mock.calls).toEqual([[{ block: 'nearest' }]]);

    // 那个 ref 确实挂在错误行上；错误行带 role="alert"（与定时任务页一致）
    const { template, style } = blocks('StageAssistants.vue');
    expect(template.match(/<p\b[^>]*class="errline"[^>]*>/g)).toHaveLength(1);
    const tag = /<p\b[^>]*class="errline"[^>]*>/.exec(template)![0];
    expect(tag).toMatch(/\sv-if="err"/);
    expect(tag).toMatch(/\sref="errLine"/);
    expect(tag).toMatch(/\srole="alert"/);
    // 滚进来时连同面板的下留白一起露出，字不贴底边
    expect(/\.errline\s*\{([^}]*)\}/.exec(style)![1]).toMatch(/scroll-margin:\s*var\(--sp-4\) 0 28px/);
  });
});

describe('定时任务页：行尾「…」菜单', () => {
  /** 一颗假的「…」按钮：toggleMenu 量它的位置，收起时把焦点还给它。 */
  const fakeBtn = () => ({ ...rectAt(200), focus: vi.fn() });
  async function cron(n = 3) {
    const chat = seeded();
    chat.cronJobs = Array.from({ length: n }, (_, i) => job(i, 'sess-1'));
    const { render } = await page('StageCron.vue');
    const more = (i: number): VNode => byClass(render(), 'button', 'jmore')[i];
    const menus = (): VNode[] => byClass(render(), 'div', 'jmenu');
    const open = (i: number, btn = fakeBtn()) => { (more(i).props!.onClick as (e: unknown) => void)({ currentTarget: btn }); return btn; };
    const esc = (v: VNode): void => { (v.props!.onKeydown as (e: unknown) => void)({ key: 'Escape' }); };
    return { chat, render, more, menus, open, esc };
  }

  it('3. 键盘把焦点带到菜单和「…」以外，菜单收起；焦点还在菜单项或「…」上，不收', async () => {
    const { menus, open } = await cron();
    // 页面在 window 上听 focusin，和「在外面按下指针」走同一个判断
    expect(listeners.has('focusin'), '要在 window 上听 focusin').toBe(true);
    const seen: string[] = [];
    const focusOn = (inMenu: boolean): void => { listeners.get('focusin')!({ target: { closest: (sel: string) => { seen.push(sel); return inMenu ? {} : null; } } }); };

    open(0);
    expect(menus()).toHaveLength(1);
    focusOn(true);                      // Tab 进菜单项
    expect(menus()).toHaveLength(1);
    focusOn(false);                     // Tab 走到开关、下一行的按钮上
    expect(menus()).toHaveLength(0);
    expect(new Set(seen)).toEqual(new Set(['.jmenu, .jmore']));
  });

  it('4①. 开着菜单去按「新建任务」，取消表单后菜单不会自己冒出来', async () => {
    const { render, menus, open } = await cron();
    vi.spyOn(console, 'warn').mockImplementation(() => {});   // 表单里的 v-model 在组件实例之外渲染，Vue 会各警告一句
    open(0);
    const add = byClass(render(), 'button', 'primary').filter(v => textOf(v) === '新建任务');
    expect(add).toHaveLength(1);
    (add[0].props!.onClick as () => void)();
    expect(flatten(render()).filter(v => v.type === 'form')).toHaveLength(1);
    const cancel = byClass(render(), 'button', 'ghost').filter(v => textOf(v) === '取消');
    expect(cancel).toHaveLength(1);
    (cancel[0].props!.onClick as () => void)();
    expect(flatten(render()).filter(v => v.type === 'form')).toHaveLength(0);
    expect(byClass(render(), 'button', 'jmore')).toHaveLength(3);
    expect(menus()).toHaveLength(0);
  });

  it('4②. 菜单没开时在别的行的「…」上按 Esc，焦点不动；开着时按 Esc 收起并把焦点还给开它的那颗', async () => {
    const { menus, more, open, esc } = await cron();
    const first = open(0);
    open(0, first);                     // 再点一次收起
    expect(menus()).toHaveLength(0);
    esc(more(2));
    expect(first.focus).not.toHaveBeenCalled();

    const third = open(2);
    esc(menus()[0]);
    expect(menus()).toHaveLength(0);
    expect(third.focus).toHaveBeenCalledTimes(1);
    expect(first.focus).not.toHaveBeenCalled();
  });

  it('4③. 菜单项与确认互相替换后，焦点落到新出来的最后一颗按钮上（确认里是「取消」）', async () => {
    const { render, menus, open } = await cron();
    open(0);
    const dom = painted(render);
    const buttons = (tree = render()): VNode[] => flatten(byClass(tree, 'div', 'jmenu')[0]).filter(v => v.type === 'button');
    const named = (text: string): VNode => buttons().find(v => textOf(v) === text)!;
    expect(buttons().map(textOf)).toEqual(['打开最近一次会话', '编辑', '删除']);
    expect(typeof menus()[0].props!.onClick, '菜单要在自己身上听冒泡上来的 click').toBe('function');

    // 假菜单元素跟着已渲染的树走（见文件头）：页面还没重新渲染时，点下去的那颗还在菜单里、拿着焦点；
    // 渲染过后它被换掉了，焦点在 body 上，「最后一颗按钮」是新出来的那一颗
    const focused: string[] = [];
    vi.stubGlobal('document', { activeElement: {} });
    const bubble = (over: object = {}): Promise<void> => {
      const shown = dom();
      return (menus()[0].props!.onClick as (e: unknown) => Promise<void>)({ currentTarget: {
        isConnected: true, contains: () => dom() === shown,
        querySelector: (sel: string) => (sel === 'button:last-of-type' ? { focus: () => { focused.push(textOf(buttons(dom()).at(-1)!)); } } : null),
        ...over,
      } });
    };
    const click = (text: string): Promise<void> => { (named(text).props!.onClick as (e: unknown) => void)({}); return bubble(); };

    await click('删除');                                          // 换成确认
    expect(buttons().map(textOf)).toEqual(['删除', '取消']);
    expect(focused.splice(0)).toEqual(['取消']);                  // 最后一颗是「取消」：连按两下回车不会删掉
    await click('取消');                                          // 换回菜单项
    expect(buttons().map(textOf)).toEqual(['打开最近一次会话', '编辑', '删除']);
    expect(focused.splice(0)).toEqual(['删除']);

    // 焦点还在菜单里（点的是确认里的「删除」，等引擎应答，菜单没换）：不动它
    await bubble({ contains: () => true });
    // 菜单已经跟着列表卸掉（点的是「编辑」「打开最近一次会话」）：不动
    await bubble({ isConnected: false, contains: () => false });
    expect(focused).toEqual([]);
  });

  it('4④. 菜单开着时窗口改变大小：收起（它按打开那一刻的像素位置摆，会和按钮脱开），焦点还给「…」', async () => {
    const { menus, open } = await cron();
    expect(listeners.has('resize')).toBe(true);
    const btn = open(1);
    expect(menus()).toHaveLength(1);
    listeners.get('resize')!();
    expect(menus()).toHaveLength(0);
    expect(btn.focus).toHaveBeenCalledTimes(1);
    // 没开菜单时改大小不抢焦点
    listeners.get('resize')!();
    expect(btn.focus).toHaveBeenCalledTimes(1);
  });

  it('3、4④. 离开定时任务页时，挂在 window 上的监听全摘掉（每进一次页面不多留一组）', async () => {
    seeded();
    const { unmount } = await page('StageCron.vue');
    expect([...listeners.keys()].sort()).toEqual(['focusin', 'pointerdown', 'resize']);
    unmount();
    expect([...listeners.keys()]).toEqual([]);
  });

  it('6. 没有用处的东西不留：.jacts 不再写定位；收起菜单的函数不给事件目标加用不上的 ?.', () => {
    const cronSfc = blocks('StageCron.vue');
    expect(/\.jacts\s*\{([^}]*)\}/.exec(cronSfc.style)![1]).not.toMatch(/position/);
    for (const sfc of [cronSfc, blocks('StageAssistants.vue')]) {
      const body = /function dismissMenu\([^)]*\): void \{([\s\S]*?)\n\}/.exec(sfc.script)![1];
      expect(body).toMatch(/\.closest\(/);
      expect(body).not.toMatch(/closest\?\./);
    }
  });
});

describe('右栏浮层与标签栏', () => {
  it('7. 右栏以浮层出现时（垫的是纸），文件行与改动行的选中底换成墨色那一档', () => {
    // 外壳给右栏加的类名：浮层形态是 .aside.floats（AppShell.vue，归别的组；这里只认这两个类名还在）
    const shell = blocks('AppShell.vue').template;
    const aside = /<aside\b[^>]*>/.exec(shell)![0];
    expect(aside).toMatch(/\sclass="aside"/);
    expect(aside).toMatch(/:class="asideFloats \? \['floats'/);
    for (const name of ['UiFileTree.vue', 'ChangeListView.vue']) {
      const { style, template } = blocks(name);
      expect(template, name).toMatch(/class="row" :class="\{ on: props\.selected === /);
      const base = style.indexOf('.row.on {');
      const float = /\.aside\.floats \.row\.on\s*\{\s*background:\s*var\(--c-bg-2\);\s*\}/.exec(style);
      expect(base, name).toBeGreaterThan(-1);
      expect(float, name).not.toBeNull();
      expect(float!.index, `${name}：浮层那条要写在通用的选中规则后面`).toBeGreaterThan(base);
    }
  });

  it('8. 标签栏：挂上来、换了当前标签，都把当前标签滚进视野（滚动条是藏着的）；没有当前标签时不滚', async () => {
    const props = reactive<{ open: string[]; active?: string | null }>({ open: ['logs/error.log'], active: 'logs/error.log' });
    const run = await bindings<{ bar: Ref<unknown> }>('TabBar.vue', props);
    // 每个标签各是一个假元素；带 .on 的是哪一个，看「已经渲染到页面上」的 active（见文件头）：
    // 组件要是没等渲染就滚，找到的还是换之前那个标签
    const scrolled: [string, unknown][] = [];
    const asked: string[] = [];
    let shown: string | null | undefined;
    stops.push(watch(() => props.active, (v) => { shown = v; }, { flush: 'pre', immediate: true }));
    run.bindings.bar.value = { querySelector: (sel: string) => {
      asked.push(sel);
      const name = shown === null ? '会话' : shown;
      return name === undefined ? null : { scrollIntoView: (how: unknown) => { scrolled.push([name, how]); } };
    } };
    const how = { block: 'nearest', inline: 'nearest' };

    run.mount();
    expect(scrolled).toEqual([['logs/error.log', how]]);
    props.open = ['logs/error.log', 'restart.sh']; props.active = 'restart.sh';   // 新开一个文档
    await nextTick();
    expect(scrolled.splice(0)).toEqual([['logs/error.log', how], ['restart.sh', how]]);
    props.active = 'logs/error.log';                                             // 在已开的标签之间切（open 没变）
    await nextTick();
    expect(scrolled.splice(0)).toEqual([['logs/error.log', how]]);
    props.active = null;                                                         // 回到会话标签
    await nextTick();
    expect(scrolled.splice(0)).toEqual([['会话', how]]);
    // 舞台上是审阅面板：一个标签都不标，没有东西可滚
    props.active = undefined;
    await nextTick();
    expect(scrolled).toEqual([]);
    expect(new Set(asked)).toEqual(new Set(['.tab.on']));

    const { template, style } = blocks('TabBar.vue');
    expect(template).toMatch(/<div ref="bar" class="tabs">/);
    expect(template.match(/class="tab" :class="\{ on: props\.active === (?:null|p) \}"/g)).toHaveLength(2);
    // 滚进来时停在和静止时一样的左右边距上，选中高亮的落影不被裁
    expect(/\.tabs\s*\{([^}]*)\}/.exec(style)![1]).toMatch(/scroll-padding:\s*0 var\(--sp-1\)/);
  });
});
