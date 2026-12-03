/**
 * 输入区最左端的「+」菜单与文件附件（Composer.vue），真跑组件的 setup 与模板来守：
 *   - 「+」排在输入框前面，点开是三项：添加文件或照片、斜杠命令、在本地文件夹中工作；「添加图片」不再在右边的「…」里；
 *   - 它和「…」菜单、默认模型菜单、「完全访问」的确认同一时间只开一个；Esc 收起并把焦点还给「+」，点外面收起；
 *   - 添加文件或照片：点的是那个不限类型的文件选择框；图片照旧降采样走 saveAttachment，别的文件原样走 saveAttachmentFile，
 *     待发条上是写着原文件名的小条；超过上限的不读不存、说清是哪个文件；原文件名随消息发给引擎（直接发与排队两条路）；
 *   - 斜杠命令：没有技能时点不了并说明；有技能时不管框里写了什么都把技能全列出来，挑一个插在最前面、原来的话留着；
 *   - 在本地文件夹中工作：在原地展开，写当前在哪、能选文件夹、设过的能恢复默认；新会话页上选了文件夹才建会话，取消不建。
 *
 * 没有 DOM：模板编成渲染函数后在 VNode 上找控件、直接调它的处理器（做法同 tests/renderer-stage2-composer.test.ts）。
 * 真实的鼠标点击、菜单画在哪、窄窗口放不放得下，另在真实构建里验过，这里守的是状态与接线。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Comment, effectScope, isVNode, markRaw, nextTick, type VNode } from 'vue';
import { join } from 'node:path';
import { runSetup, type SetupRun } from './sfc-setup';
import { initStore, minimalReply, resetStoreRpc, settleStore, type Chat } from './renderer-store-fixture';
import { ATTACHMENT_FILE_MAX_BYTES } from '../src/shared/attachments';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));
// 降采样要 canvas，这里没有：图片那条路只借它过一下手，并记下它确实被叫到了
const downsample = vi.hoisted(() => ({ fn: vi.fn(async (_f: unknown) => 'data:image/png;base64,AA') }));
vi.mock('../src/renderer/src/lib/attach/downsample', () => ({ downsampleImageFile: downsample.fn }));

const FILE = join(__dirname, '../src/renderer/src/ui/Composer.vue');
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: any): VNode[] => Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : [];
const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
/** 一个节点底下写出来的字（子组件是空壳，不出字；v-if 为假时留下的注释节点不算字）。 */
const textOf = (v: any): string => typeof v === 'string' ? v : Array.isArray(v) ? v.map(textOf).join('')
  : isVNode(v) && v.type !== Comment ? textOf(v.children) : '';
const runs: SetupRun<any>[] = [];
const listeners = new Map<string, (e: unknown) => void>();
let chat: Chat;
let bridge: { saveAttachment: ReturnType<typeof vi.fn>; saveAttachmentFile: ReturnType<typeof vi.fn>; pickFolder: ReturnType<typeof vi.fn> };

const SKILLS = Array.from({ length: 10 }, (_, i) => ({ id: `skill-${i}`, name: `技能${i}`, description: `第 ${i} 个`, isEnabled: true, useCount: 0 }));

beforeEach(async () => {
  resetStoreRpc(probe); listeners.clear(); downsample.fn.mockClear();
  let n = 0;
  bridge = {
    saveAttachment: vi.fn(async () => `attachments/paste-${++n}-aaaaaaaa.png`),
    saveAttachmentFile: vi.fn(async (_sid: string, name: string) => `attachments/paste-${++n}-bbbbbbbb${/\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase() ?? ''}`),
    pickFolder: vi.fn(async () => null),
  };
  vi.stubGlobal('window', { deskminis: bridge, addEventListener: (k: string, f: (e: unknown) => void) => listeners.set(k, f), removeEventListener: (k: string) => listeners.delete(k) });
  chat = await initStore(probe);
  chat.activeId = 'S';
  chat.sessions = [{ id: 'S', title: '合成' }];
  chat.messages = [{ id: 'U', role: 'user', parts: [{ type: 'text', value: '合成' }] }];
});
afterEach(() => { runs.splice(0).forEach(r => r.unmount()); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function composer(props: { variant?: 'hero' } = {}) {
  const s = await runSetup<Render>(FILE, props, effectScope(), { inlineTemplate: true }); runs.push(s); s.mount(); await settleStore();
  const nodes = (): VNode[] => all(s.bindings({}, []));
  const one = (what: string, pick: (v: VNode) => boolean): VNode => { const hit = nodes().filter(pick); expect(hit, what).toHaveLength(1); return hit[0]; };
  const plusBtn = () => one('「+」按钮', v => v.type === 'button' && String(v.props?.['aria-label']).startsWith('添加：'));
  const items = () => nodes().filter(v => v.type === 'button' && classes(v).includes('pi'));
  const item = (label: string) => { const hit = items().filter(v => textOf(v).startsWith(label)); expect(hit, label).toHaveLength(1); return hit[0]; };
  return {
    nodes, plusBtn, items, item,
    plusBox: () => one('「+」这一组', v => v.type === 'span' && classes(v).includes('plus')),
    plusMenu: () => nodes().filter(v => v.type === 'div' && classes(v).includes('plus-menu')),
    open: async () => { if (!plusBtn().props!['aria-expanded']) (plusBtn().props!.onClick as () => void)(); await nextTick(); },
    click: async (label: string) => { await (item(label).props!.onClick as () => unknown)(); await nextTick(); await settleStore(); },
    field: () => one('输入框', v => v.type === 'textarea'),
    type: async (t: string) => { (one('输入框', v => v.type === 'textarea').props!['onUpdate:modelValue'] as (t: string) => void)(t); await nextTick(); },
    fileInput: () => one('文件选择框', v => v.type === 'input' && v.props?.type === 'file'),
    chips: () => nodes().filter(v => v.type === 'span' && classes(v).includes('att')),
    errors: () => nodes().filter(v => v.type === 'p' && classes(v).includes('cerr')).map(textOf),
    slashRows: () => nodes().filter(v => v.type === 'button' && classes(v).includes('mitem')),
    go: () => one('发送键', v => v.type === 'button' && classes(v).includes('go') && !classes(v).includes('stop')),
    moreBtn: () => one('「…」按钮', v => v.type === 'button' && String(v.props?.['aria-label']).startsWith('更多')),
    modelBtn: () => one('模型按钮', v => v.type === 'button' && classes(v).includes('pick')),
    modelMenu: () => nodes().filter(v => v.type === 'div' && classes(v).includes('model-menu')),
    confirm: () => nodes().filter(v => v.type === 'div' && classes(v).includes('perm-confirm')),
    permSelect: () => one('权限档', v => v.type === 'select' && classes(v).includes('perm-select')),
    pickFull: async () => { await (one('权限档', v => v.type === 'select' && classes(v).includes('perm-select')).props!.onChange as (e: unknown) => Promise<void>)({ target: { value: 'full' } }); await nextTick(); },
  };
}

describe('「+」菜单：在哪、有什么', () => {
  it('排在输入框前面；点开是三项，顺序同定稿图；「添加图片」不再在「…」里，「引用文件」还在', async () => {
    const c = await composer();
    const order = c.nodes();
    const plusAt = order.findIndex(v => v.type === 'span' && classes(v).includes('plus'));
    expect(plusAt).toBeGreaterThanOrEqual(0);
    expect(plusAt, '「+」在输入框前面（Tab 先到它）').toBeLessThan(order.findIndex(v => v.type === 'textarea'));
    expect(c.plusBtn().props!['aria-expanded']).toBe(false);
    expect(c.plusBtn().props!['aria-label']).toBe('添加：文件或照片、斜杠命令、本地文件夹');
    expect(c.plusMenu(), '没点开时菜单不在').toHaveLength(0);
    await c.open();
    expect(c.plusBtn().props!['aria-expanded']).toBe(true);
    expect(c.plusMenu()).toHaveLength(1);
    expect(all(c.plusBox().children).some(v => classes(v).includes('plus-menu')), '菜单长在「+」这一组里：点菜单里面不算点外面').toBe(true);
    chat.skills = SKILLS; await nextTick();
    expect(c.items().map(textOf)).toEqual(['添加文件或照片', '斜杠命令', '在本地文件夹中工作']);
    // 再点一下收起
    (c.plusBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.plusMenu()).toHaveLength(0);
    // 右边的「…」：添加图片挪走了，引用文件还在
    const moreItems = c.nodes().filter(v => v.type === 'div' && classes(v).includes('more-menu')).flatMap(v => all(v.children)).filter(v => v.type === 'button').map(textOf);
    expect(moreItems).toContain('引用文件');
    expect(moreItems.join('|')).not.toMatch(/添加图片|添加文件/);
    expect(c.moreBtn().props!['aria-label']).toBe('更多：引用文件、思考档位等');
  });

  it('新会话页上也有，三项相同', async () => {
    const c = await composer({ variant: 'hero' });
    chat.skills = SKILLS;
    await c.open();
    expect(c.items().map(textOf)).toEqual(['添加文件或照片', '斜杠命令', '在本地文件夹中工作']);
  });
});

describe('「+」菜单：和别的浮层只开一个，Esc 与点外面收起', () => {
  it('和「…」菜单互相让位', async () => {
    const c = await composer();
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.moreBtn().props!['aria-expanded']).toBe(true);
    await c.open();
    expect(c.plusMenu()).toHaveLength(1);
    expect(c.moreBtn().props!['aria-expanded'], '开「+」，「…」让位').toBe(false);
    (c.moreBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.moreBtn().props!['aria-expanded']).toBe(true);
    expect(c.plusMenu(), '开「…」，「+」让位').toHaveLength(0);
  });

  it('和「完全访问」的确认互相让位：确认让位按取消算，后台没被调', async () => {
    const c = await composer();
    await c.open();
    await c.pickFull();
    expect(c.confirm(), '确认出来').toHaveLength(1);
    expect(c.plusMenu(), '「+」让位').toHaveLength(0);
    probe.call.mockClear();
    await c.open();
    expect(c.plusMenu()).toHaveLength(1);
    expect(c.confirm(), '开「+」，确认让位').toHaveLength(0);
    expect(c.permSelect().props!.value, '权限档回到原值').toBe('ask');
    expect(probe.call.mock.calls.filter(([m]) => String(m).startsWith('permission.'))).toEqual([]);
  });

  it('新会话页：和默认模型菜单互相让位', async () => {
    const c = await composer({ variant: 'hero' });
    (c.modelBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.modelMenu()).toHaveLength(1);
    await c.open();
    expect(c.modelMenu(), '开「+」，模型菜单让位').toHaveLength(0);
    (c.modelBtn().props!.onClick as () => void)(); await nextTick();
    expect(c.plusMenu(), '开模型菜单，「+」让位').toHaveLength(0);
  });

  it('Esc 收起、拦下这次按键、焦点回到「+」；没开时不拦。点这一组外面收起，点里面不收；展开的那一段随菜单一起合上', async () => {
    const c = await composer();
    const focus = vi.fn(), stop = vi.fn();
    const inside = {}, outside = {};
    (c.plusBtn().ref as any).r.value = markRaw({ focus });
    (c.plusBox().ref as any).r.value = markRaw({ contains: (t: unknown) => t === inside });
    await c.open();
    (c.plusBox().props!.onKeydown as (e: unknown) => void)({ key: 'Escape', stopPropagation: stop });
    await nextTick();
    expect(c.plusMenu(), 'Esc 收起').toHaveLength(0);
    expect(stop, '外层的抽屉也认 Esc，这一下不能漏出去').toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    (c.plusBox().props!.onKeydown as (e: unknown) => void)({ key: 'Escape', stopPropagation: stop });
    expect(stop, '什么都没开时不拦 Esc').toHaveBeenCalledTimes(1);

    const down = listeners.get('pointerdown')!;
    expect(down, '挂载后 window 上有 pointerdown 监听').toBeTypeOf('function');
    await c.open();
    await c.click('在本地文件夹中工作');
    expect(c.item('在本地文件夹中工作').props!['aria-expanded']).toBe(true);
    down({ target: inside }); await nextTick();
    expect(c.plusMenu(), '点里面不收').toHaveLength(1);
    down({ target: outside }); await nextTick();
    expect(c.plusMenu(), '点外面收起').toHaveLength(0);
    await c.open();
    expect(c.item('在本地文件夹中工作').props!['aria-expanded'], '再点开还是三项').toBe(false);
    expect(c.items()).toHaveLength(3);
  });
});

describe('「+」菜单：添加文件或照片', () => {
  it('点的是不限类型、可多选的文件选择框，菜单随即收起', async () => {
    const c = await composer();
    const click = vi.fn();
    (c.fileInput().ref as any).r.value = markRaw({ click });
    expect(c.fileInput().props).toMatchObject({ type: 'file', multiple: '' });
    expect(c.fileInput().props, '不限定图片').not.toHaveProperty('accept');
    await c.open();
    await c.click('添加文件或照片');
    expect(click).toHaveBeenCalledTimes(1);
    expect(c.plusMenu()).toHaveLength(0);
  });

  it('选进来的图片照旧降采样；别的文件（pdf、svg、没有类型的）原样落盘，待发条上是写着原文件名的小条', async () => {
    const c = await composer();
    const png = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' });
    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff])], '季度报告.pdf', { type: 'application/pdf' });
    const svg = new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' });
    const bare = new File(['all:\n'], 'Makefile');
    const target = { files: [png, pdf, svg, bare], value: 'C:\\fakepath\\shot.png' };
    (c.fileInput().props!.onChange as (e: unknown) => void)({ target });
    await vi.waitFor(() => expect(c.chips()).toHaveLength(4));
    expect(target.value, '清空，才能连着选同一个文件').toBe('');

    expect(downsample.fn.mock.calls.map(([f]) => f)).toEqual([png]);
    expect(bridge.saveAttachment.mock.calls).toEqual([['S', 'data:image/png;base64,AA']]);
    expect(bridge.saveAttachmentFile.mock.calls.map(([sid, name]) => [sid, name])).toEqual([['S', '季度报告.pdf'], ['S', 'logo.svg'], ['S', 'Makefile']]);
    const sentBytes = bridge.saveAttachmentFile.mock.calls[0][2];
    expect(sentBytes).toBeInstanceOf(Uint8Array);
    expect([...sentBytes]).toEqual([0x25, 0x50, 0x44, 0x46, 0xff]);

    const chips = c.chips();
    expect(chips.map(v => classes(v).includes('file'))).toEqual([false, true, true, true]);
    expect(all(chips[0].children).some(v => v.type === 'img'), '图片是缩略图').toBe(true);
    expect(chips.slice(1).map(textOf)).toEqual(['季度报告.pdf', 'logo.svg', 'Makefile']);
    expect(all(chips[1].children).find(v => v.type === 'button')!.props!['aria-label']).toBe('去掉附件 季度报告.pdf');
    expect(c.errors()).toEqual([]);
    // 小条上的叉去掉的就是那一个
    (all(chips[2].children).find(v => v.type === 'button')!.props!.onClick as () => void)(); await nextTick();
    expect(c.chips().map(textOf)).toEqual(['', '季度报告.pdf', 'Makefile']);
  });

  it('粘贴和拖进来的文件走同一条路；剪贴板里没有文件时不拦默认的文本粘贴', async () => {
    const c = await composer();
    const prevent = vi.fn();
    (c.field().props!.onPaste as (e: unknown) => void)({ clipboardData: { files: [] }, preventDefault: prevent });
    expect(prevent).not.toHaveBeenCalled();
    (c.field().props!.onPaste as (e: unknown) => void)({ clipboardData: { files: [new File(['a,b\n'], '数据.csv', { type: 'text/csv' })] }, preventDefault: prevent });
    (c.field().props!.onDrop as (e: unknown) => void)({ dataTransfer: { files: [new File(['# 说明'], 'README.md')] }, preventDefault: prevent });
    await vi.waitFor(() => expect(c.chips()).toHaveLength(2));
    expect(prevent).toHaveBeenCalledTimes(2);
    expect(c.chips().map(textOf).sort()).toEqual(['README.md', '数据.csv']);
  });

  it('超过上限的文件不读、不存，说清是哪个；正好等于上限的收；同一批里别的文件照常放进来', async () => {
    const c = await composer();
    const read = vi.fn(async () => new ArrayBuffer(0));
    const big = { name: '录像.zip', type: 'application/zip', size: ATTACHMENT_FILE_MAX_BYTES + 1, arrayBuffer: read };
    const edge = { name: '刚好.bin', type: '', size: ATTACHMENT_FILE_MAX_BYTES, arrayBuffer: async () => new ArrayBuffer(2) };
    (c.field().props!.onDrop as (e: unknown) => void)({ dataTransfer: { files: [big, edge] }, preventDefault: () => {} });
    await vi.waitFor(() => expect(c.chips()).toHaveLength(1));
    expect(read, '超限的不读进内存').not.toHaveBeenCalled();
    expect(bridge.saveAttachmentFile.mock.calls.map(([, name]) => name)).toEqual(['刚好.bin']);
    expect(c.errors()).toEqual(['「录像.zip」没有放进来：超过 32 MB 上限']);
    // 落盘失败（主进程拒绝、磁盘满）同样说是哪个文件
    bridge.saveAttachmentFile.mockRejectedValueOnce(new Error('磁盘空间不足'));
    (c.field().props!.onDrop as (e: unknown) => void)({ dataTransfer: { files: [new File(['x'], 'a.txt')] }, preventDefault: () => {} });
    await vi.waitFor(() => expect(c.errors()).toEqual(['「a.txt」没有放进来：磁盘空间不足']));
    expect(c.chips()).toHaveLength(1);
    // 这句话不一直挂着：消息发出去就收掉
    await (c.go().props!.onClick as () => Promise<void>)();
    expect(c.errors()).toEqual([]);
  });

  it('换了会话：上一个会话里「没有放进来」的那句话不跟过来', async () => {
    const c = await composer();
    (c.field().props!.onDrop as (e: unknown) => void)({ dataTransfer: { files: [{ name: '录像.zip', type: 'application/zip', size: ATTACHMENT_FILE_MAX_BYTES + 1 }] }, preventDefault: () => {} });
    await vi.waitFor(() => expect(c.errors()).toHaveLength(1));
    chat.activeId = 'T'; await nextTick();
    expect(c.errors()).toEqual([]);
  });

  it('发送：原文件名按路径带给引擎（只带有名字的那几个）；运行中带文件的消息走排队，名字同样带着', async () => {
    const c = await composer();
    (c.field().props!.onDrop as (e: unknown) => void)({ dataTransfer: { files: [new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' }), new File(['x'], '合同 终稿.PDF', { type: 'application/pdf' })] }, preventDefault: () => {} });
    await vi.waitFor(() => expect(c.chips()).toHaveLength(2));
    await c.type('看看这两个');
    probe.call.mockClear();
    await (c.go().props!.onClick as () => Promise<void>)();
    const prompt = probe.call.mock.calls.filter(([m]) => m === 'chat.prompt');
    expect(prompt).toHaveLength(1);
    expect(prompt[0][1]).toMatchObject({
      sessionId: 'S', text: '看看这两个', attachments: ['attachments/paste-1-aaaaaaaa.png', 'attachments/paste-2-bbbbbbbb.pdf'],
      attachmentNames: { 'attachments/paste-2-bbbbbbbb.pdf': '合同 终稿.PDF' },
    });
    // 乐观气泡上的名字就是原文件名
    const bubble = chat.messages.at(-1)!;
    expect(bubble.parts.filter((p: any) => p.type === 'mediaRef').map((p: any) => [p.value.mimeType, p.value.originalFileName]))
      .toEqual([['image/png', 'paste-1-aaaaaaaa.png'], ['application/octet-stream', '合同 终稿.PDF']]);
    expect(c.chips(), '发完清空').toHaveLength(0);

    // 运行中：带文件的是排队
    chat.running = true; chat.inputsOn = true; chat.runOf = { S: { runId: 'R', generation: 1, ended: false } };
    (c.field().props!.onDrop as (e: unknown) => void)({ dataTransfer: { files: [new File(['y'], '补充材料.docx')] }, preventDefault: () => {} });
    await vi.waitFor(() => expect(c.chips()).toHaveLength(1));
    expect(c.field().props!.placeholder).toBe('带附件的消息将排队，等当前运行结束后发送');
    expect(c.go().props!['aria-label']).toBe('排队');
    probe.call.mockClear();
    await (c.go().props!.onClick as () => Promise<void>)();
    const queued = probe.call.mock.calls.filter(([m]) => m === 'chat.input.send');
    expect(queued).toHaveLength(1);
    expect(queued[0][1]).toMatchObject({ mode: 'queue', attachments: ['attachments/paste-3-bbbbbbbb.docx'], attachmentNames: { 'attachments/paste-3-bbbbbbbb.docx': '补充材料.docx' } });
  });

  it('只有图片（没有原文件名可带）时请求里不出现 attachmentNames 这个键', async () => {
    const c = await composer();
    (c.field().props!.onPaste as (e: unknown) => void)({ clipboardData: { files: [{ type: 'image/png' }] }, preventDefault: () => {} });
    await vi.waitFor(() => expect(c.chips()).toHaveLength(1));
    probe.call.mockClear();
    await (c.go().props!.onClick as () => Promise<void>)();
    const prompt = probe.call.mock.calls.find(([m]) => m === 'chat.prompt')!;
    expect(prompt[1]).not.toHaveProperty('attachmentNames');
  });
});

describe('「+」菜单：斜杠命令', () => {
  it('没有技能时点不了，行尾写「还没有技能」；有了就能点', async () => {
    const c = await composer();
    await c.open();
    expect(c.item('斜杠命令').props!.disabled).toBe(true);
    expect(textOf(c.item('斜杠命令'))).toBe('斜杠命令还没有技能');
    chat.skills = SKILLS; await nextTick();
    expect(c.item('斜杠命令').props!.disabled).toBe(false);
    expect(textOf(c.item('斜杠命令'))).toBe('斜杠命令');
  });

  it('点开把技能全列出来（不管框里写了什么、不止前 8 个），焦点进输入框；挑一个插在最前面，原来的话留着', async () => {
    chat.skills = SKILLS;
    const c = await composer();
    const focus = vi.fn();
    (c.field().ref as any).r.value = markRaw({ focus, value: '', selectionStart: 0 });
    await c.type('整理今天的待办');
    expect(c.slashRows()).toHaveLength(0);
    await c.open();
    await c.click('斜杠命令');
    expect(c.plusMenu(), '菜单收起').toHaveLength(0);
    expect(focus).toHaveBeenCalled();
    expect(c.slashRows().map(textOf)).toEqual(SKILLS.map(s => `/${s.name}${s.description}`));
    (c.slashRows()[3].props!.onMousedown as (e: unknown) => void)({ preventDefault: () => {} }); await nextTick();
    expect(c.slashRows(), '挑完收起').toHaveLength(0);
    probe.call.mockClear();
    await (c.go().props!.onClick as () => Promise<void>)();
    expect(probe.call.mock.calls.find(([m]) => m === 'chat.prompt')![1]).toMatchObject({ text: '/技能3 整理今天的待办' });
  });

  it('打字、按 Esc、点别处都收起；直接打「/」的老路不变（只列前 8 个，挑了整段换掉）', async () => {
    chat.skills = SKILLS;
    const s = await runSetup<any>(FILE, {}, effectScope()); runs.push(s); s.mount(); await settleStore();
    const b = s.bindings;
    // 打字收起
    b.openSlash();
    expect(b.slashOpen.value).toBe(true);
    expect(b.slashItems.value).toHaveLength(10);
    b.text.value = '改主意了';
    expect(b.slashOpen.value).toBe(false);
    // Esc 收起，并拦下这次按键
    b.openSlash();
    const esc = { isComposing: false, keyCode: 27, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    b.closeMenus(esc);
    expect(b.slashOpen.value).toBe(false);
    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
    // 点别处收起
    b.openSlash();
    listeners.get('pointerdown')!({ target: {} });
    expect(b.slashOpen.value).toBe(false);
    // 开别的浮层也收起
    b.openSlash();
    b.plusOpen.value = true; await nextTick();
    expect(b.slashOpen.value).toBe(false);
    b.plusOpen.value = false; await nextTick();

    // 老路：打「/」只列前 8 个；接着打字筛；挑了把整段「/xx」换成技能名
    b.text.value = '/';
    expect(b.slashItems.value).toHaveLength(8);
    b.text.value = '/技能9';
    expect(b.slashItems.value.map((x: { name: string }) => x.name)).toEqual(['技能9']);
    b.pickSlash('技能9');
    expect(b.text.value).toBe('/技能9 ');
    // 框里正好是按 Esc 收掉过的「/」：从菜单点开仍然列得出来
    b.text.value = '/';
    b.closeMenus(esc);
    expect(b.slashOpen.value).toBe(false);
    b.openSlash();
    expect(b.slashOpen.value).toBe(true);
    b.pickSlash('技能2');
    expect(b.text.value, '框里只有「/」时整段换掉，不留一个多余的斜杠').toBe('/技能2 ');
  });
});

describe('「+」菜单：在本地文件夹中工作', () => {
  it('在原地展开：写当前在哪、能选文件夹；没设过时没有「恢复默认」', async () => {
    const c = await composer();
    await c.open();
    await c.click('在本地文件夹中工作');
    expect(c.plusMenu(), '展开不收菜单').toHaveLength(1);
    expect(c.items().map(textOf)).toEqual(['添加文件或照片', '斜杠命令还没有技能', '在本地文件夹中工作', '选择文件夹…']);
    const cur = c.nodes().filter(v => v.type === 'p' && classes(v).includes('pcur'));
    expect(cur.map(textOf)).toEqual(['当前：会话沙箱（默认）']);
    // 再点一下合上
    await c.click('在本地文件夹中工作');
    expect(c.items()).toHaveLength(3);
  });

  it('选了文件夹：这个会话的工作目录设过去，菜单收起；再点开写的是文件夹名（整条路径在 title 里），并多出「恢复默认」', async () => {
    const c = await composer();
    let root = '', isDefault = true;
    probe.call.mockImplementation(async (m: string, p: any) => {
      if (m === 'workspace.set') { root = p.root; isDefault = false; return { ok: true }; }
      if (m === 'workspace.reset') { root = ''; isDefault = true; return { ok: true }; }
      if (m === 'workspace.get') return { root, isDefault };
      return minimalReply(m);
    });
    bridge.pickFolder.mockResolvedValueOnce('D:\\项目\\官网');
    await c.open();
    await c.click('在本地文件夹中工作');
    probe.call.mockClear();
    await c.click('选择文件夹…');
    expect(bridge.pickFolder).toHaveBeenCalledTimes(1);
    expect(probe.call.mock.calls.filter(([m]) => String(m).startsWith('workspace.'))).toEqual([
      ['workspace.set', { sessionId: 'S', root: 'D:\\项目\\官网' }], ['workspace.get', { sessionId: 'S' }],
    ]);
    expect(probe.call.mock.calls.filter(([m]) => m === 'chat.sessions.create'), '已经有会话，不另建').toEqual([]);
    expect(c.plusMenu()).toHaveLength(0);

    await c.open();
    await c.click('在本地文件夹中工作');
    const cur = c.nodes().filter(v => v.type === 'p' && classes(v).includes('pcur'));
    // 和新会话页、右栏「文件」分组同一种写法：写文件夹名，整条路径在 title 里
    expect(cur.map(textOf)).toEqual(['当前：官网']);
    expect(cur[0].props!.title).toBe('D:\\项目\\官网');
    expect(c.items().map(textOf).slice(3)).toEqual(['选择文件夹…', '恢复默认（会话沙箱）']);
    probe.call.mockClear();
    await c.click('恢复默认（会话沙箱）');
    expect(probe.call.mock.calls.filter(([m]) => String(m).startsWith('workspace.'))).toEqual([
      ['workspace.reset', { sessionId: 'S' }], ['workspace.get', { sessionId: 'S' }],
    ]);
    expect(chat.workspaceIsDefault).toBe(true);
  });

  it('新会话页还没有会话：不写「当前」；取消选择什么都不建；选了才建会话并设过去', async () => {
    chat.activeId = ''; chat.messages = []; chat.sessions = [];
    const c = await composer({ variant: 'hero' });
    probe.call.mockImplementation(async (m: string) => {
      if (m === 'chat.sessions.create') return { id: 'N1' };
      if (m === 'chat.sessions.list') return [{ id: 'N1', title: '新会话' }];
      return minimalReply(m);
    });
    await c.open();
    await c.click('在本地文件夹中工作');
    expect(c.nodes().filter(v => v.type === 'p' && classes(v).includes('pcur')), '还没有会话，说不上当前在哪').toHaveLength(0);
    expect(c.items().map(textOf).slice(3)).toEqual(['选择文件夹…']);
    // 取消
    probe.call.mockClear();
    await c.click('选择文件夹…');
    expect(bridge.pickFolder).toHaveBeenCalledTimes(1);
    expect(probe.call.mock.calls, '取消选择：没有建会话，也没有设目录').toEqual([]);
    expect(chat.activeId).toBe('');
    // 选了
    bridge.pickFolder.mockResolvedValueOnce('/home/veron/site');
    await c.open();
    await c.click('在本地文件夹中工作');
    await c.click('选择文件夹…');
    const calls = probe.call.mock.calls.map(([m, p]) => [m, p]);
    expect(calls.findIndex(([m]) => m === 'chat.sessions.create')).toBeGreaterThanOrEqual(0);
    expect(calls.findIndex(([m]) => m === 'workspace.set')).toBeGreaterThan(calls.findIndex(([m]) => m === 'chat.sessions.create'));
    expect(calls.find(([m]) => m === 'workspace.set')![1]).toEqual({ sessionId: 'N1', root: '/home/veron/site' });
    expect(chat.activeId).toBe('N1');
  });

  it('设不成（引擎拒绝：不是目录、没有权限）：原因写进错误横幅，不是按了没反应', async () => {
    const c = await composer();
    probe.call.mockImplementation(async (m: string) => {
      if (m === 'workspace.set') throw new Error('工作目录不存在');
      return minimalReply(m);
    });
    bridge.pickFolder.mockResolvedValueOnce('Z:\\不在了');
    await c.open();
    await c.click('在本地文件夹中工作');
    await c.click('选择文件夹…');
    expect(chat.lastError).toBe('设置工作目录失败：工作目录不存在');
  });
});
