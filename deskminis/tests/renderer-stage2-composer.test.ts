/**
 * 阶段 2 新界面 · 输入区（Composer.vue，会话形态）合并前复核查出的几条，真跑组件的 setup 与模板来守：
 *   - 运行中的发送键：这一轮还没报到（没有 runId）或已经收尾时，send() 不收补充——键必须是灰的，不能亮着却按不动；
 *   - 「…」菜单、MCP 面板、「完全访问」的确认、新会话页的默认模型菜单弹在同一块地方：同一时间只开一个，
 *     Esc 收得掉面板，焦点进面板、收起后回到「…」；
 *   - 「Shift+Enter 换行」这句话写在发送键的 title 里；运行中带图片的消息走排队，键上就写「排队」。
 * 「绑定的模型已删除」窄档换图标那一条守在 tests/renderer-model-groups.test.ts 的同一枚胶囊真跑里。
 *
 * 没有 DOM：模板编成渲染函数后在 VNode 上找控件、直接调它的处理器（做法同 tests/n24-pane.test.ts）。
 * 点得到点不到、真实的焦点去向另由真实构建里的鼠标 / 键盘事件验过，这里守的是状态与接线。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, isVNode, markRaw, nextTick, type VNode } from 'vue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';
import { initStore, resetStoreRpc, settleStore, type Chat } from './renderer-store-fixture';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));
// 降采样要 canvas，这里没有：粘贴图片那条路只借它过一下手
vi.mock('../src/renderer/src/lib/attach/downsample', () => ({ downsampleImageFile: async () => 'data:image/png;base64,AA' }));

const FILE = join(__dirname, '../src/renderer/src/ui/Composer.vue');
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: any): VNode[] => Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : [];
const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
const runs: SetupRun<any>[] = [];
const listeners = new Map<string, (e: unknown) => void>();
let chat: Chat;

beforeEach(async () => {
  resetStoreRpc(probe); listeners.clear();
  // 「点外面收起」挂在 window 的 pointerdown 上：留一个能收监听器的 window，测试里自己发这一下
  vi.stubGlobal('window', { deskminis: {}, addEventListener: (k: string, f: (e: unknown) => void) => listeners.set(k, f), removeEventListener: (k: string) => listeners.delete(k) });
  chat = await initStore(probe);
  chat.activeId = 'S';
  chat.sessions = [{ id: 'S', title: '合成' }];
  chat.messages = [{ id: 'U', role: 'user', parts: [{ type: 'text', value: '合成' }] }];
  chat.mcpServers = { servers: [{ name: 'alpha', enabled: true, transport: 'stdio' }, { name: 'beta', enabled: true, transport: 'stdio' }], statuses: [], configError: false };
});
afterEach(() => { runs.splice(0).forEach(r => r.unmount()); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function composer(props: { variant?: 'hero' } = {}) {
  const s = await runSetup<Render>(FILE, props, effectScope(), { inlineTemplate: true }); runs.push(s); s.mount(); await settleStore();
  const nodes = (): VNode[] => all(s.bindings({}, []));
  const one = (what: string, pick: (v: VNode) => boolean): VNode => { const hit = nodes().filter(pick); expect(hit, what).toHaveLength(1); return hit[0]; };
  return {
    nodes,
    type: async (t: string) => { (one('输入框', v => v.type === 'textarea').props!['onUpdate:modelValue'] as (t: string) => void)(t); await nextTick(); },
    /** 发送键（不是停止键）。运行中框里没字时它不在。 */
    go: () => nodes().filter(v => v.type === 'button' && classes(v).includes('go') && !classes(v).includes('stop')),
    moreBox: () => one('「…」这一组', v => v.type === 'span' && classes(v).includes('more')),
    moreBtn: () => one('「…」按钮', v => v.type === 'button' && String(v.props?.['aria-label']).startsWith('更多')),
    /** 菜单开没开：读「…」按钮的 aria-expanded（菜单的 v-show 与它同一个状态；渲染函数在组件外调用，指令不挂到 VNode 上，读不到）。 */
    menuShown: () => one('「…」按钮', v => v.type === 'button' && String(v.props?.['aria-label']).startsWith('更多')).props!['aria-expanded'] as boolean,
    panel: () => nodes().filter(v => v.type === 'div' && classes(v).includes('mcpanel')),
    /** 权限档下拉框、「完全访问」的确认，以及在下拉框上选「完全访问」（走它自己的 change）。 */
    permSelect: () => one('权限档', v => v.type === 'select' && classes(v).includes('perm-select')),
    confirm: () => nodes().filter(v => v.type === 'div' && classes(v).includes('perm-confirm')),
    pickFull: async () => { await (one('权限档', v => v.type === 'select' && classes(v).includes('perm-select')).props!.onChange as (e: unknown) => Promise<void>)({ target: { value: 'full' } }); await nextTick(); },
    /** 新会话页才有：模型按钮与它点开的默认模型菜单。 */
    modelBtn: () => one('模型按钮', v => v.type === 'button' && classes(v).includes('pick')),
    modelMenu: () => nodes().filter(v => v.type === 'div' && classes(v).includes('model-menu')),
    /** 从菜单里点开 MCP 面板：按钮自己的 click，再冒泡到菜单容器那个「点了任何一项就收起」。 */
    openMcp: async () => {
      const item = one('MCP 项', v => v.type === 'button' && classes(v).includes('mcpbtn'));
      const menu = one('「…」菜单', v => v.type === 'div' && classes(v).includes('more-menu'));
      (item.props!.onClick as (e: unknown) => void)({});
      (menu.props!.onClick as (e: unknown) => void)({ target: { closest: () => null } });
      await nextTick(); await nextTick();
    },
  };
}

describe('阶段 2 输入区：运行中的发送键', () => {
  it('这一轮没报到或已收尾时置灰并在 title 里说原因；报到了才亮；「Shift+Enter 换行」写在 title 里', async () => {
    const c = await composer();
    // 空闲：照常是「发送」
    await c.type('abc');
    expect(c.go()).toHaveLength(1);
    expect(c.go()[0].props!.disabled).toBe(false);
    expect(c.go()[0].props!.title).toBe('发送（Enter；Shift+Enter 换行）');
    expect(c.go()[0].props!['aria-label']).toBe('发送');

    // 运行中、这一轮还没拿到 runId：send() 的补充分支不收，键必须是灰的
    chat.running = true; chat.inputsOn = true; chat.runOf = {};
    await nextTick();
    expect(c.go()).toHaveLength(1);
    expect(c.go()[0].props!.disabled, '没有 runId').toBe(true);
    expect(c.go()[0].props!.title).toContain('暂时接不了补充指示');
    expect(c.go()[0].props!.title).toContain('排队');
    // 置灰和「按了不动」是同一个条件：真按下去，后台一次都没被调
    probe.call.mockClear();
    await (c.go()[0].props!.onClick as () => Promise<void>)();
    expect(probe.call.mock.calls.filter(([m]) => String(m).startsWith('chat.input'))).toEqual([]);

    // 报到了：亮，按下去是补充
    chat.runOf = { S: { runId: 'R', generation: 1, ended: false } };
    await nextTick();
    expect(c.go()[0].props!.disabled, '有 runId、未结束').toBe(false);
    expect(c.go()[0].props!.title).toBe('补充指示（Enter；Shift+Enter 换行）');
    expect(c.go()[0].props!['aria-label']).toBe('补充指示');

    // 收尾了（ended）但 running 还没归零：同样不收
    chat.runOf = { S: { runId: 'R', generation: 1, ended: true } };
    await nextTick();
    expect(c.go()[0].props!.disabled, '已收尾').toBe(true);
    expect(c.go()[0].props!.title).toContain('暂时接不了补充指示');
  });

  it('运行中带了图片：按下去是排队，title 与读屏名字都写「排队」，不再叫「补充指示」；去掉图片就变回来', async () => {
    (window as any).deskminis = { saveAttachment: async () => 'attachments/a.png' };
    const c = await composer();
    chat.running = true; chat.inputsOn = true; chat.runOf = { S: { runId: 'R', generation: 1, ended: false } };
    await c.type('看看这张图');
    expect(c.go()[0].props!['aria-label']).toBe('补充指示');
    // 图片从粘贴进来：走输入框自己的 paste
    const thumbs = () => c.nodes().filter(v => v.type === 'span' && classes(v).includes('att'));
    const paste = async () => {
      (c.nodes().find(v => v.type === 'textarea')!.props!.onPaste as (e: unknown) => void)({ clipboardData: { files: [{ type: 'image/png' }] }, preventDefault: () => {} });
      await vi.waitFor(() => expect(thumbs()).toHaveLength(1));
    };
    await paste();
    expect(c.go()[0].props!.disabled).toBe(false);
    expect(c.go()[0].props!['aria-label']).toBe('排队');
    // 只在运行中才是排队：停下来以后同一条带图片的消息按下去就是发送
    chat.running = false; await nextTick();
    expect(c.go()[0].props!['aria-label']).toBe('发送');
    expect(c.go()[0].props!.title).toBe('发送（Enter；Shift+Enter 换行）');
    chat.running = true; await nextTick();
    expect(c.go()[0].props!.title).toBe('排队（Enter；Shift+Enter 换行）');
    // 去掉图片（缩略图上的叉）：没有图片的消息照旧是补充
    (c.nodes().find(v => v.type === 'button' && classes(v).includes('ax'))!.props!.onClick as () => void)(); await nextTick();
    expect(thumbs()).toHaveLength(0);
    expect(c.go()[0].props!['aria-label']).toBe('补充指示');
    expect(c.go()[0].props!.title).toBe('补充指示（Enter；Shift+Enter 换行）');
    // 键上写的和按下去做的是同一件事：带着图片按下去，后台收到的是排队，不是补充
    await paste();
    probe.call.mockClear();
    await (c.go()[0].props!.onClick as () => Promise<void>)();
    const sent = probe.call.mock.calls.filter(([m]) => String(m).startsWith('chat.input'));
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toMatchObject({ mode: 'queue', attachments: ['attachments/a.png'] });
  });

  it('带图片的消息运行中走排队，不等这一轮报到：不算被挡', async () => {
    // 附件只能经粘贴 / 拖拽 / 选文件进来，这里直接取 setup 的绑定摆状态
    const s = await runSetup<any>(FILE, {}, effectScope()); runs.push(s); await settleStore();
    chat.running = true; chat.inputsOn = true; chat.runOf = {};
    s.bindings.text.value = 'abc';
    expect(s.bindings.steerBlocked.value).toBe(true);
    s.bindings.atts.value = [{ path: 'a.png', dataUrl: '' }];
    expect(s.bindings.steerBlocked.value).toBe(false);
    // 断线时键也是灰的，但原因不是「这一轮没报到」，title 不能说错
    s.bindings.atts.value = [];
    chat.connection = 'lost';
    expect(s.bindings.canSend.value).toBe(false);
    expect(s.bindings.steerBlocked.value).toBe(false);
  });
});

describe('阶段 2 输入区：「…」菜单与 MCP 面板同位，只开一个', () => {
  it('面板开着再点「…」：面板收起、菜单打开；反过来从菜单点开面板，菜单收起', async () => {
    const c = await composer();
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.menuShown()).toBe(true);
    await c.openMcp();
    expect(c.panel(), '面板打开').toHaveLength(1);
    expect(c.menuShown(), '菜单收起').toBe(false);
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.menuShown(), '菜单打开').toBe(true);
    expect(c.panel(), '面板要让位').toHaveLength(0);
  });

  it('「完全访问」的确认也弹在这个位置：它出来菜单与面板收起；再开「…」，确认按取消算（权限档回到原值，后台没被调）', async () => {
    const c = await composer();
    const { permSelect: select, confirm, pickFull } = c;
    expect(select().props!.value).toBe('ask');
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    await pickFull();
    expect(confirm(), '确认出来').toHaveLength(1);
    expect(c.menuShown(), '菜单让位').toBe(false);
    // 面板开着时同理
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    expect(confirm(), '开「…」，确认让位').toHaveLength(0);
    expect(select().props!.value, '权限档回到原值').toBe('ask');
    await c.openMcp();
    expect(c.panel()).toHaveLength(1);
    probe.call.mockClear();
    await pickFull();
    expect(confirm()).toHaveLength(1);
    expect(c.panel(), '面板让位').toHaveLength(0);
    expect(probe.call.mock.calls.filter(([m]) => String(m).startsWith('permission.')), '只是问，没有改权限档').toEqual([]);
  });

  it('新会话页的默认模型菜单也在这一块：和确认、「…」菜单、MCP 面板两两让位；确认让位按取消算', async () => {
    const c = await composer({ variant: 'hero' });
    const openModel = async () => { (c.modelBtn().props!.onClick as () => void)(); await nextTick(); };
    // 模型菜单开着，在权限档上选「完全访问」：确认出来，模型菜单收起
    await openModel();
    expect(c.modelMenu(), '模型菜单打开').toHaveLength(1);
    await c.pickFull();
    expect(c.confirm(), '确认出来').toHaveLength(1);
    expect(c.modelMenu(), '模型菜单让位').toHaveLength(0);
    expect(c.modelBtn().props!['aria-expanded']).toBe(false);
    // 确认开着再开模型菜单：确认按取消算
    probe.call.mockClear();
    await openModel();
    expect(c.modelMenu(), '模型菜单打开').toHaveLength(1);
    expect(c.confirm(), '确认让位').toHaveLength(0);
    expect(c.permSelect().props!.value, '权限档回到原值').toBe('ask');
    expect(probe.call.mock.calls.filter(([m]) => String(m).startsWith('permission.')), '只是问，没有改权限档').toEqual([]);
    // 模型菜单与「…」菜单
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.menuShown()).toBe(true);
    expect(c.modelMenu(), '开「…」，模型菜单让位').toHaveLength(0);
    await openModel();
    expect(c.menuShown(), '开模型菜单，「…」让位').toBe(false);
    // 模型菜单与 MCP 面板
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    await c.openMcp();
    expect(c.panel()).toHaveLength(1);
    await openModel();
    expect(c.modelMenu()).toHaveLength(1);
    expect(c.panel(), '开模型菜单，面板让位').toHaveLength(0);
  });

  it('面板开着时菜单里的 MCP 项一定是藏着的：样式里不留它「展开态」那条够不着的规则', async () => {
    const c = await composer();
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    await c.openMcp();
    const item = c.nodes().find(v => v.type === 'button' && classes(v).includes('mcpbtn'))!;
    expect(item.props!['aria-expanded'], 'MCP 项标着展开').toBe(true);
    expect(c.menuShown(), '可它所在的菜单这时是收起的').toBe(false);
    const style = sfcBlocks(readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n'), 'Composer.vue').style;
    const selectors = [...style.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap(m => m[1].split(',').map(x => x.trim()));
    // 抽取自检：MCP 项的规则确实取到了（类名改了、正则失效时这里先红，免得下面空转变绿）
    expect(selectors).toContain('.more-menu .mcpbtn:hover');
    expect(selectors.filter(x => /\.mcpbtn\b.*aria-expanded/.test(x))).toEqual([]);
  });

  it('面板长在「…」这一组里：打开时焦点进第一个勾选框，Esc 收起、拦下这次按键、焦点回到「…」', async () => {
    const c = await composer();
    const boxFocus = vi.fn(), btnFocus = vi.fn();
    const asked: string[] = [];
    (c.moreBox().ref as any).r.value = markRaw({ contains: () => true, querySelector: (sel: string) => { asked.push(sel); return { focus: boxFocus }; } });
    (c.moreBtn().ref as any).r.value = markRaw({ focus: btnFocus });
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    await c.openMcp();
    expect(asked).toEqual(['.mcpanel input']);
    expect(boxFocus).toHaveBeenCalledTimes(1);
    // 面板是「…」这一组的后代：里面的 Esc 冒泡到这一组的处理器，点里面也算点在这一组里
    const box = c.moreBox();
    expect(all(box.children).some(v => classes(v).includes('mcpanel')), '面板在 .more 里').toBe(true);
    // 面板里那句说明不可聚焦：面板自己接得住焦点（不进 Tab 序），点到说明时焦点才不掉到 body
    expect(c.panel()[0].props!.tabindex).toBe('-1');
    const stop = vi.fn();
    (box.props!.onKeydown as (e: unknown) => void)({ key: 'Escape', stopPropagation: stop });
    await nextTick();
    expect(c.panel(), 'Esc 收起面板').toHaveLength(0);
    expect(stop, '外层的抽屉也认 Esc，这一下不能漏出去').toHaveBeenCalledTimes(1);
    expect(btnFocus).toHaveBeenCalledTimes(1);
    // 什么都没开时不拦 Esc
    (c.moreBox().props!.onKeydown as (e: unknown) => void)({ key: 'Escape', stopPropagation: stop });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('点在这一组里面（面板的勾选框）不收起，点外面才收', async () => {
    const c = await composer();
    const inside = {}, outside = {};
    (c.moreBox().ref as any).r.value = markRaw({ contains: (t: unknown) => t === inside, querySelector: () => null });
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    await c.openMcp();
    const down = listeners.get('pointerdown')!;
    expect(down, '挂载后 window 上有 pointerdown 监听').toBeTypeOf('function');
    down({ target: inside }); await nextTick();
    expect(c.panel()).toHaveLength(1);
    down({ target: outside }); await nextTick();
    expect(c.panel()).toHaveLength(0);
  });
});
