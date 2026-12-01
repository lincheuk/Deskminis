/** 阶段 2 新界面合并前复核（chat 组）：对话视图、思考块、批准条、排队区。
 *
 *  能真跑的真跑：StageChat 与 ThinkBlock 的模板一并编进 setup（inlineTemplate），在渲染出来的 VNode 上看结构、
 *  点模板上真绑着的处理器。排版上的事（谁能被压矮、谁在自己里面滚、谁不许被选中）没有布局引擎可跑，
 *  钉在剥掉注释的样式段上，按「选择器 → 声明」取值，不在整段文字上搜。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, isVNode, nextTick, type VNode } from 'vue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'vue/compiler-sfc';
import { runSetup, type SetupRun } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';
import { initStore, resetStoreRpc, type Chat, type PendingCard } from './renderer-store-fixture';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));

const UI = join(__dirname, '../src/renderer/src/ui');
const blocks = (name: string) => sfcBlocks(readFileSync(join(UI, name), 'utf8'), name);
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : [];
const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
const isComponent = (v: VNode, file: string): boolean => String((v.type as { name?: string })?.name ?? '').endsWith(file);

/** 样式段里选择器恰好是给定那一个的声明（逗号并列的选择器拆开算，同一个选择器写了几条就并在一起）。
 *  选择器里组合符两边的空白归一，InputQueue 那种不留空格的写法也对得上。 */
function decls(style: string, selector: string): Record<string, string> {
  const norm = (s: string): string => s.replace(/\s*([>+~])\s*/g, ' $1 ').replace(/\s+/g, ' ').trim();
  const out: Record<string, string> = {};
  for (const m of style.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(',').map(norm).includes(norm(selector))) continue;
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':');
      if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
  }
  return out;
}

/** 模板里所有元素身上的类名：静态 class 的每个词，加上 :class 对象写法里的键。 */
function classNames(template: string): Set<string> {
  const out = new Set<string>();
  for (const tag of template.matchAll(/<[a-zA-Z][\w-]*\b(?:"[^"]*"|[^">])*>/g)) {
    for (const m of tag[0].matchAll(/(?<![:\w-])class="([^"]*)"/g)) m[1].split(/\s+/).filter(Boolean).forEach(c => out.add(c));
    for (const m of tag[0].matchAll(/:class="\{([^"]*)\}"/g)) {
      for (const k of m[1].matchAll(/(?:^|,)\s*'?([\w-]+)'?\s*:/g)) out.add(k[1]);
    }
  }
  return out;
}

const runs: SetupRun<Render>[] = [];
afterEach(() => { runs.splice(0).forEach(r => r.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });
async function view(name: string, props: Record<string, unknown> = {}) {
  const s = await runSetup<Render>(join(UI, name), props, effectScope(), { inlineTemplate: true });
  runs.push(s);
  return { nodes: (): VNode[] => all(s.bindings({}, [])) };
}

describe('发现 1：同一会话的多张批准条收在自己那一段里滚，不把输入行顶出窗口', () => {
  const SESSION = 'S';
  const perm = (requestId: string, sessionId = SESSION): PendingCard => ({ requestId, sessionId, detail: 'src/a.ts', kind: 'file-write', toolTitle: '写入文件' });
  let chat: Chat;
  beforeEach(async () => {
    resetStoreRpc(probe);
    chat = await initStore(probe);
    chat.activeId = SESSION;
  });

  it('渲染出来：三张批准条都在 .perms 里，输入行是它后面的兄弟、不在里面；没有批准条时这一段还在、是空的', async () => {
    // 批准条的张数变了，StageChat 会排一次贴底（nextTick 后等两帧）；这里没有滚动容器，帧回调不用真跑
    vi.stubGlobal('requestAnimationFrame', () => 0);
    chat.pendingPerms = [perm('R1'), perm('R2'), perm('other', 'B'), perm('R3')];
    const v = await view('StageChat.vue');
    const dockbox = () => v.nodes().find(n => classes(n).includes('dockbox'))!;
    const kids = () => (dockbox().children as VNode[]).filter(isVNode).filter(n => typeof n.type !== 'symbol' || all(n.children).length > 0);
    const region = () => kids()[0];
    expect(classes(region())).toEqual(['perms']);
    expect(all(region().children).filter(n => isComponent(n, 'PermCard.vue')).map(n => (n.props!.perm as PendingCard).requestId)).toEqual(['R1', 'R2', 'R3']);
    expect(all(region().children).some(n => isComponent(n, 'Composer.vue')), '输入行不能进滚动的那一段').toBe(false);
    expect(kids().map(n => isComponent(n, 'Composer.vue'))).toEqual([false, true]);
    // 整个输入区里批准条只有这三张：没有哪张落在滚动段外面
    expect(all(dockbox().children).filter(n => isComponent(n, 'PermCard.vue'))).toHaveLength(3);

    chat.pendingPerms = [];
    expect(classes(region())).toEqual(['perms']);
    expect(all(region().children).filter(n => isComponent(n, 'PermCard.vue'))).toEqual([]);
    // 等排着的贴底走完再收场，免得它落在桩摘掉之后
    await nextTick(); await nextTick();
  });

  const style = blocks('StageChat.vue').style;
  it('输入区可以被压矮，压掉的只有批准条那一段：它有高度上限、自己滚，输入行不缩', () => {
    // 原来 .dock 是 flex: 0 0 auto、没有上限：1280x800 的默认窗口里两张带差分的批准条就把输入框和停止键推到窗口外。
    // 能被压矮靠的是「没把收缩关掉」加上 min-height: 0（纵向 flex 的子项默认不肯矮过内容）；flex 的初始值本来就能缩，不要求写出来
    const shrinks = (selector: string): boolean => !/^(none$|\S+\s+0(\s|$))/.test(decls(style, selector).flex ?? '') && !('flex-shrink' in decls(style, selector));
    for (const selector of ['.dock', '.dockbox']) {
      expect(shrinks(selector), selector + ' 不许关掉收缩').toBe(true);
      expect(decls(style, selector), selector).toMatchObject({ 'min-height': '0', display: 'flex', 'flex-direction': 'column' });
    }
    const region = decls(style, '.perms');
    expect(shrinks('.perms'), '.perms 不许关掉收缩').toBe(true);
    // 滚动容器的最小高度本来就是 0，不用另写；写了别的值就压不动了
    expect(region['min-height'] ?? '0').toBe('0');
    expect(region['overflow-y']).toBe('auto');
    // 上限按窗口高算（dvh）：留给对话和输入行的不少于四成
    const cap = /^(\d+)dvh$/.exec(region['max-height'] ?? '');
    expect(cap, `.perms 的 max-height 应是若干 dvh，现在是 ${region['max-height']}`).not.toBeNull();
    expect(Number(cap![1])).toBeGreaterThanOrEqual(40);
    expect(Number(cap![1])).toBeLessThanOrEqual(60);
    expect(decls(style, '.dockbox > :last-child').flex).toBe('0 0 auto');
    // 玻璃的宿主不能自己滚（模糊层是它的 ::before，会跟着内容跑）
    expect(decls(style, '.dockbox')).not.toHaveProperty('overflow');
    expect(decls(style, '.dockbox')).not.toHaveProperty('overflow-y');
  });

  it('圆角：头是批准条那一段，连滚动条一起裁圆；它空着的时候轮到输入行（这一段不挂 v-if，一直是第一个子元素）', () => {
    // border-radius 只裁得到滚动容器的内容，滚动条不跟着圆：出了滚动条，铺了底色的那一道以方角顶出玻璃的圆角。clip-path 连滚动条一起裁
    expect(decls(style, '.perms')['clip-path']).toBe('inset(0 round var(--r-l) var(--r-l) 0 0)');
    // 滚动条那一道铺批准条的底色：不铺的话右缘露一条玻璃，和左边的条底对不上
    expect(decls(style, '.perms::-webkit-scrollbar-track')).toEqual({ background: 'var(--c-strip)' });
    expect(decls(style, '.perms:empty + *')).toMatchObject({ 'border-top-left-radius': 'var(--r-l)', 'border-top-right-radius': 'var(--r-l)' });
    expect(decls(style, '.dockbox > :last-child')).toMatchObject({ 'border-bottom-left-radius': 'var(--r-l)', 'border-bottom-right-radius': 'var(--r-l)' });
    expect(decls(style, '.dockbox > :first-child'), '第一个子元素恒是 .perms，这条规则会让输入行在没有批准条时丢掉上圆角').toEqual({});
  });
});

describe('发现 1（复核 2）：同时等着好几张批准条时，只有最早那张要焦点', () => {
  // 后到的再抢焦点，浏览器会把那一段卷到它那里：最早那张（最先超时）的卡头和按钮被卷走，矮窗口里新卡被居中、卡头切掉；
  // 焦点跟着跑，Esc 拒掉的也成了刚到的那张
  const perm = { requestId: 'R', detail: 'src/a.ts', kind: 'file-write', toolTitle: '写入文件' };
  async function arrive(card: Record<string, unknown>) {
    vi.stubGlobal('document', { activeElement: { matches: () => false, isContentEditable: false, closest: () => null } });
    const s = await runSetup<{ card: { value: unknown }; announcement: { value: string } }>(join(UI, 'PermCard.vue'), { perm }, effectScope());
    runs.push(s as unknown as SetupRun<Render>);
    s.bindings.card.value = card;
    s.mount();
    await nextTick();
    return s.bindings;
  }
  beforeEach(async () => { resetStoreRpc(probe); await initStore(probe); });

  it('这一段里排第一的那张（前面没有别的批准条）拿焦点', async () => {
    const focus = vi.fn();
    await arrive({ focus, previousElementSibling: null });
    expect(focus).toHaveBeenCalledTimes(1);
  });
  it('前面已经有一张在等：后到的不抢焦点，读屏的那句照样报', async () => {
    const focus = vi.fn();
    const b = await arrive({ focus, previousElementSibling: { className: 'perm' } });
    expect(focus).not.toHaveBeenCalled();
    expect(b.announcement.value).toBe('需要你的批准：请求写入文件');
  });
});

describe('发现 2：思考全文在按钮外面，拖得中、松手不收起', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  const selection = (text: string) => vi.stubGlobal('getSelection', () => ({ toString: () => text }));

  it('全文不是按钮的子孙：按钮里起不了选区', async () => {
    const v = await view('ThinkBlock.vue', { text: '先看日志，再查上游', live: false });
    const button = () => v.nodes().find(n => n.type === 'button')!;
    const body = () => v.nodes().filter(n => classes(n).includes('tinner'));
    button().props!.onClick();
    expect(body().map(n => n.children)).toEqual(['先看日志，再查上游']);
    expect(body()[0].type, '全文是普通文字块').not.toBe('button');
    expect(all(button().children).some(n => classes(n).includes('tinner'))).toBe(false);
    expect(all(button().children).some(n => n.children === '先看日志，再查上游')).toBe(false);
    // 两者叠在同一个格子里：按钮管键盘与读屏的开合态，全文叠在它上面
    const grid = v.nodes().find(n => classes(n).includes('tbody'))!;
    const cells = (grid.children as VNode[]).filter(isVNode);
    expect(cells.some(n => n.type === 'button')).toBe(true);
    expect(cells.some(n => classes(n).includes('tinner'))).toBe(true);
  });

  it('在全文上拖选松手（手里有选区）不收起；没有选区的一下点击照旧收起', async () => {
    const v = await view('ThinkBlock.vue', { text: '先看日志，再查上游', live: false });
    const expanded = () => v.nodes().find(n => n.type === 'button')!.props!['aria-expanded'];
    const clickBody = () => v.nodes().find(n => classes(n).includes('tinner'))!.props!.onClick();
    v.nodes().find(n => n.type === 'button')!.props!.onClick();
    expect(expanded()).toBe(true);
    selection('先看日志');
    clickBody();
    expect(expanded(), '拖选松手落下的那次 click 不算开关').toBe(true);
    selection('');
    clickBody();
    expect(expanded()).toBe(false);
  });

  it('生成中：全文同样在按钮外，点它不收起', async () => {
    selection('');
    const v = await view('ThinkBlock.vue', { text: '正在想', live: true });
    const button = () => v.nodes().find(n => n.type === 'button')!;
    expect(all(button().children).some(n => classes(n).includes('tinner'))).toBe(false);
    v.nodes().find(n => classes(n).includes('tinner'))!.props!.onClick();
    expect(button().props!['aria-expanded']).toBe(true);
  });

  it('生成中根上有 live 类（不给可点的样子靠它），「为什么点了不收起」那句挂在盖住按钮的全文上，鼠标悬停得到', async () => {
    const root = (v: { nodes(): VNode[] }) => v.nodes().find(n => classes(n).includes('think'))!;
    const body = (v: { nodes(): VNode[] }) => v.nodes().find(n => classes(n).includes('tinner'))!;
    const live = await view('ThinkBlock.vue', { text: '正在想', live: true });
    expect(classes(root(live))).toContain('live');
    // 全文叠在按钮上面盖满整格，按钮上的 title 鼠标够不着；按钮上那份留给键盘和读屏
    expect(body(live).props!.title).toBe('生成中保持展开');
    expect(live.nodes().find(n => n.type === 'button')!.props!.title).toBe('生成中保持展开');

    const history = await view('ThinkBlock.vue', { text: '想完了', live: false });
    history.nodes().find(n => n.type === 'button')!.props!.onClick();
    expect(classes(root(history))).not.toContain('live');
    expect(body(history).props!.title).toBeUndefined();
  });

  it('整块是开关的样子（手型、悬停加深）只在不是生成中时给', () => {
    const style = blocks('ThinkBlock.vue').style;
    expect(decls(style, '.think:not(.live) .tbody')).toEqual({ cursor: 'pointer' });
    expect(decls(style, '.think:not(.live) .tbody:hover')).toEqual({ color: 'var(--c-ink-2)' });
    // 不带 :not(.live) 的规则上不许另给手型，不然生成中也成了可点的样子；按钮跟着外面走
    for (const selector of ['.think', '.tbody', '.tinner']) expect(decls(style, selector), selector).not.toHaveProperty('cursor');
    expect(decls(style, '.tbtn').cursor).toBe('inherit');
  });

  it('按钮与全文叠在同一格，收起态那一行在按钮里自己撑住高度', () => {
    const style = blocks('ThinkBlock.vue').style;
    expect(decls(style, '.tbtn')).toMatchObject({ 'grid-area': '1 / 1' });
    expect(decls(style, '.tinner')).toMatchObject({ 'grid-area': '1 / 1' });
    expect(decls(style, '.tline')).toMatchObject({ display: 'block', 'min-height': '24px' });
    // 全文要选得中：它和它的容器上都不许关掉选择
    for (const selector of ['.think', '.tbody', '.tinner']) expect(decls(style, selector), selector).not.toHaveProperty('user-select');
    // 同一格里后写的全文盖在按钮上面，鼠标按下去落在全文上才起得了选区：
    // 按钮不许被抬到上面（定位 / z-index），全文也不许不吃鼠标——那样按钮又盖住全文，就是原来的毛病
    for (const selector of ['.tbtn', '.tinner']) {
      for (const property of ['position', 'z-index', 'pointer-events']) expect(decls(style, selector), selector).not.toHaveProperty(property);
    }
    const { template } = blocks('ThinkBlock.vue');
    expect(template.indexOf('class="tinner"'), '全文在模板里排在按钮后面').toBeGreaterThan(template.indexOf('</button>'));
  });
});

describe('发现 3：用户那一行末尾的时间不进选区', () => {
  it('.umeta 不许被选中：从句首拖过行尾，选区两端都还在标注根里', () => {
    const { style, template } = blocks('StageChat.vue');
    expect(decls(style, '.umeta')['user-select']).toBe('none');
    // iOS 17 的 WebView 只认带前缀的写法，构建不会代补（renderer 不压缩、不补前缀）
    expect(decls(style, '.umeta')['-webkit-user-select']).toBe('none');
    // 前提没变：时间与正文同一行、紧跟在标注根后面、自己不在根里
    expect(template).toMatch(/<span v-if="textOf\(t\.user\)" class="ubub" data-anno-root :data-mid="t\.user\.id">[^<]*<\/span>\s*<time class="umeta">/);
  });
});

describe('复核 5：user-select 都带 -webkit- 前缀（iOS 17 的 WebView 只认带前缀的）', () => {
  const FILES = ['StageChat.vue', 'ThinkBlock.vue', 'PermCard.vue', 'InputQueue.vue', 'EventNotes.vue', 'StepGroup.vue', 'LiveTurn.vue'];
  it('这一组的样式里，写了 user-select 的规则都同时写了同值的 -webkit-user-select', () => {
    const seen: string[] = [];
    for (const file of FILES) {
      for (const m of blocks(file).style.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const plain = /(?:^|;)\s*user-select\s*:\s*([^;]+)/.exec(m[2]);
        if (!plain) continue;
        const where = `${file} ${m[1].trim()}`;
        seen.push(where);
        expect(/(?:^|;)\s*-webkit-user-select\s*:\s*([^;]+)/.exec(m[2])?.[1].trim(), where).toBe(plain[1].trim());
      }
    }
    // 没被喂空：对话里关掉选择的两处都扫到了
    expect(seen).toEqual(expect.arrayContaining(['StageChat.vue .umeta', 'StageChat.vue .turn-actions']));
  });
});

describe('发现 5：没送达草稿的「取回输入框」贴着它那条草稿，不被拉成一整行', () => {
  it('草稿行里直接放的按钮不随纵向排布拉伸', () => {
    const src = readFileSync(join(UI, 'InputQueue.vue'), 'utf8');
    const { style } = blocks('InputQueue.vue');
    expect(decls(style, '.input-row')).toMatchObject({ display: 'flex', 'flex-direction': 'column' });
    expect(decls(style, '.input-row > button')['align-self']).toBe('flex-start');
    // 这条规则说的就是那颗按钮：它是 .input-row 的直接子元素（按模板 AST 判，注释喂不饱）
    type El = { type: number; tag?: string; props?: Array<{ type: number; name: string; value?: { content: string } }>; children?: Array<El & { content?: string }> };
    const found: string[] = [];
    const walk = (node: El, parent?: El): void => {
      if (node.type !== 1) return;
      if (node.tag === 'button' && (node.children ?? []).some(c => c.type === 2 && c.content?.trim() === '取回输入框')) {
        found.push((parent?.props ?? []).find(p => p.type === 6 && p.name === 'class')?.value?.content ?? '');
      }
      for (const c of node.children ?? []) walk(c, node);
    };
    for (const c of (parse(src, { filename: 'InputQueue.vue' }).descriptor.template?.ast?.children ?? []) as unknown as El[]) walk(c);
    expect(found).toEqual(['input-row']);
  });
});

describe('发现 6：样式删掉后没人用的类名不留在模板上', () => {
  it('StageChat 的 narrow、PermCard 的 deny、InputQueue 的 input-reason 都摘了；ThinkBlock 根上的 think 有自己的规则', () => {
    const stage = blocks('StageChat.vue');
    expect(classNames(stage.template).has('narrow')).toBe(false);
    // 分栏时收窄留白的那个类还在，它的规则在 theme.css
    expect(classNames(stage.template).has('pad-tight')).toBe(true);
    expect(classNames(blocks('PermCard.vue').template).has('deny')).toBe(false);
    expect(classNames(blocks('InputQueue.vue').template).has('input-reason')).toBe(false);
    const think = blocks('ThinkBlock.vue');
    expect(classNames(think.template).has('think')).toBe(true);
    expect(decls(think.style, '.think')).toHaveProperty('max-width');
  });
});
