/** 阶段 2 新界面合并前复核（settings 组）：设置页单栏「先列表后详情」这条路。
 *
 *  能真跑的都真跑：编译 StageSettings.vue 的 setup 和模板，按真实的处理器点、看渲出来的 VNode（同 n04-diagnostics-renderer）；
 *  版式由 ResizeObserver 量宽度决定，这里换一个假的观察器把宽度喂进去。模板 ref 也从 VNode 上取（setup 里那几个 ref
 *  接没接到模板上，只有 VNode 知道），往里放假元素看 focus / observe 落在谁身上。只有样式（滚动容器、.single 那组规则）
 *  是钉源码——仓库里没有能算布局的设施，这部分另在真实构建里用真实滚轮 / 鼠标 / 键盘验过。 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { effectScope, isRef, isVNode, markRaw, nextTick, type Ref, type VNode } from 'vue';
import { parse } from 'vue/compiler-sfc';
import { runSetup } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';

const UI = join(__dirname, '../src/renderer/src/ui');
const SETTINGS = join(UI, 'StageSettings.vue');
const MODELS = join(UI, 'settings/SecModels.vue');

/** 剥掉注释的样式里，选择器列表中恰好含 selector 的那些规则的声明体。 */
function declsOf(style: string, selector: string): string[] {
  const out: string[] = [];
  for (const [, selectors, body] of style.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors.split(',').map(s => s.trim().replace(/\s+/g, ' ')).includes(selector)) out.push(body);
  }
  return out;
}
/** 样式里出现过的全部选择器（逗号拆开、空白压平）。 */
function selectorsOf(style: string): string[] {
  return [...style.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap(m => m[1].split(',').map(s => s.trim().replace(/\s+/g, ' ')));
}

const nodes = (node: unknown): VNode[] => {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isVNode(node)) return [];
  return [node, ...nodes(node.children)];
};
const text = (node: VNode): string => nodes(node).map(child => typeof child.children === 'string' ? child.children : '').join('');
const classOf = (node: VNode): string[] => String(node.props?.class ?? '').split(/\s+/).filter(Boolean);
const byClass = (tree: VNode, name: string): VNode[] => nodes(tree).filter(n => classOf(n).includes(name));
const sections = (tree: VNode): string[] => nodes(tree)
  .map(node => typeof node.type === 'object' && 'name' in node.type ? String(node.type.name) : '')
  .filter(name => name.startsWith('./settings/'));

/** 模板里这个节点接着的 ref（setup 里的那个 Ref 本身）；v-for 里的 ref 另带 f 标记，值是数组。没接就抛。 */
function refOf(node: VNode): { r: Ref<unknown>; f: boolean } {
  const atom = node.ref as { r: unknown; f?: boolean } | null;
  if (!atom || !isRef(atom.r)) throw new Error(`<${String(node.type)} class="${classOf(node).join(' ')}"> 没有接模板 ref`);
  return { r: atom.r, f: !!atom.f };
}

type Entry = { contentRect: { width: number } };
interface Mounted {
  render: () => VNode; resize: (width: number) => void; unmount: () => void;
  /** 放进 .settings 那个 ref 里的假元素，以及观察器实际被叫去量的东西。 */
  settingsEl: object; observed: unknown[]; disconnect: ReturnType<typeof vi.fn>;
  /** 假元素被 focus() 的先后：返回钮记「返回钮」，清单的行记它的字。 */
  focused: string[];
}
/** 编译真实设置页并「挂载」：假的 ResizeObserver 把回调交出来，测试用它报舞台宽度。
 *  真挂载时 Vue 先把元素填进模板 ref 再跑 onMounted，这里照这个先后：先渲染一遍，往模板实际接着的 ref 里放假元素
 *  （.settings 一个、返回钮一个、八行共用一个 v-for ref），再跑钩子。哪个节点没接 ref，refOf 当场抛。 */
async function mountSettings(): Promise<Mounted> {
  let report: ((entries: Entry[]) => void) | undefined;
  const observed: unknown[] = [];
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: (entries: Entry[]) => void) { report = cb; }
    observe(target: unknown): void { observed.push(target); }
    disconnect = disconnect;
  });
  const stage = await runSetup<(ctx: object, cache: unknown[]) => VNode>(SETTINGS, {}, effectScope(), { inlineTemplate: true });
  const cache: unknown[] = [];
  const render = (): VNode => stage.bindings({}, cache);
  const first = render();
  // markRaw：真元素放进 ref 不会被包成响应式代理，假的也别包，观察器拿到的才是放进去的这一个
  const settingsEl = markRaw({});
  refOf(byClass(first, 'settings')[0]).r.value = settingsEl;
  const focused: string[] = [];
  const backRef = refOf(byClass(first, 'back')[0]);
  const rowRefs = rows(first).map(refOf);
  if (backRef.f || !rowRefs.every(ref => ref.f && ref.r === rowRefs[0].r) || backRef.r === rowRefs[0].r) throw new Error('返回钮要单独一个 ref，八行共用一个 v-for ref');
  backRef.r.value = { focus: () => { focused.push('返回钮'); } };
  rowRefs[0].r.value = rows(first).map(r => ({ focus: () => { focused.push(text(r)); } }));
  stage.mount();
  return {
    render,
    resize: (width) => { if (!report) throw new Error('设置页挂载后没有建 ResizeObserver'); report([{ contentRect: { width } }]); },
    unmount: stage.unmount,
    settingsEl, observed, disconnect, focused,
  };
}
const rows = (tree: VNode): VNode[] => byClass(tree, 'secit');
const row = (tree: VNode, label: string): VNode => {
  const found = rows(tree).filter(r => text(r) === label);
  if (found.length !== 1) throw new Error(`清单里「${label}」有 ${found.length} 行`);
  return found[0];
};
const click = (node: VNode): void => { (node.props?.onClick as () => void)(); };

afterEach(() => { vi.unstubAllGlobals(); });

describe('settings-1 小节列表自己能滚', () => {
  const { style } = sfcBlocks(readFileSync(SETTINGS, 'utf8'), 'StageSettings.vue');

  it('两栏时列表不高过舞台、超出在自己里面滚；行不被压扁', () => {
    const nav = declsOf(style, '.secnav');
    expect(nav).toHaveLength(1);
    expect(nav[0]).toMatch(/overflow-y:\s*auto/);
    expect(nav[0]).toMatch(/max-height:\s*100%/);
    const row = declsOf(style, '.secit');
    expect(row).toHaveLength(1);
    expect(row[0]).toMatch(/flex:\s*0 0 auto/);
  });

  it('单栏时还是同一个滚动框：只把两栏的 184 列宽基准清掉（纵排时它会变成固定 184 高），不改高度上限和滚动', () => {
    const nav = declsOf(style, '.single .secnav');
    expect(nav).toHaveLength(1);
    // 只认基准是 auto；收缩那一位写 0 写 1 在真实页面上量不出差别（上限是 max-height 给的），不钉
    expect(nav[0]).toMatch(/flex:\s*0 [01] auto/);
    // 让它能滚的是上一条钉的 max-height / overflow-y；除了基础规则，任何落在 .secnav 上的规则都不许再碰这两样
    const others = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, selectors]) => selectors.split(',').some(sel => /\.secnav$/.test(sel.trim()) && sel.trim() !== '.secnav'));
    expect(others.length).toBeGreaterThanOrEqual(2);
    for (const [, , body] of others) expect(body).not.toMatch(/max-height|overflow/);
  });
});

describe('settings 单栏 / 两栏的版式认脚本给的 .single 类', () => {
  const { style } = sfcBlocks(readFileSync(SETTINGS, 'utf8'), 'StageSettings.vue');
  const only = (selector: string): string => {
    const found = declsOf(style, selector);
    expect(found, selector).toHaveLength(1);
    return found[0];
  };

  // 类名由模板给（下面「量的是 .settings 的宽度…」「点行焦点给返回钮…」两条钉着 single / picked 真的挂在 .cols 上），这里钉样式认的是同两个名字
  it('单栏纵排；列表和内容一次只露一半；返回钮只在单栏露出来', () => {
    expect(only('.cols.single')).toMatch(/flex-direction:\s*column/);
    expect(only('.single:not(.picked) .secbody')).toMatch(/display:\s*none/);
    expect(only('.single.picked .secnav')).toMatch(/display:\s*none/);
    expect(only('.back')).toMatch(/display:\s*none/);
    expect(only('.single .back')).toMatch(/display:\s*inline-flex/);
  });
});

describe('settings-2 单栏时点进去 / 返回，焦点跟到新出现的那一半', () => {
  it('点行焦点给返回钮，点返回钮回到列表、焦点还给刚才那一行；两栏时不动焦点', async () => {
    const s = await mountSettings();
    try {
      s.resize(360);
      const cols = (): string[] => classOf(byClass(s.render(), 'cols')[0]);
      expect(rows(s.render())).toHaveLength(8);
      expect(cols()).not.toContain('picked');

      click(row(s.render(), '外观'));
      expect(cols()).toContain('picked');
      expect(sections(s.render())).toEqual(['./settings/SecLook.vue']);
      expect(s.focused).toEqual([]);
      await nextTick();
      expect(s.focused).toEqual(['返回钮']);

      click(byClass(s.render(), 'back')[0]);
      expect(cols()).not.toContain('picked');
      await nextTick();
      expect(s.focused).toEqual(['返回钮', '外观']);

      // 两栏：列表一直在，焦点留在被点的那一行，不能被挪到（看不见的）返回钮上
      s.resize(900);
      click(row(s.render(), 'MCP'));
      await nextTick();
      expect(sections(s.render())).toEqual(['./settings/SecMcp.vue']);
      expect(s.focused).toEqual(['返回钮', '外观']);
    } finally { s.unmount(); }
  });
});

describe('settings-3/4/5 单栏的返回钮、读屏属性、不重新挂载', () => {
  it('量的是 .settings 的宽度：600 及以下是单栏，更宽是两栏；卸载时停掉观察', async () => {
    const s = await mountSettings();
    try {
      expect(s.observed).toHaveLength(1);
      expect(s.observed[0]).toBe(s.settingsEl);
      expect(classOf(byClass(s.render(), 'cols')[0])).not.toContain('single');
      s.resize(600);
      expect(classOf(byClass(s.render(), 'cols')[0])).toContain('single');
      s.resize(601);
      expect(classOf(byClass(s.render(), 'cols')[0])).not.toContain('single');
      expect(s.disconnect).not.toHaveBeenCalled();
    } finally { s.unmount(); }
    expect(s.disconnect).toHaveBeenCalledTimes(1);
  });

  it('返回钮在滚动层 .secol 外面（.secbody 的直接子元素），读屏名说得出是返回', async () => {
    const s = await mountSettings();
    try {
      s.resize(360);
      const tree = s.render();
      const body = byClass(tree, 'secbody');
      expect(body).toHaveLength(1);
      const direct = (body[0].children as unknown[]).filter(isVNode);
      const back = direct.filter(n => n.type === 'button' && classOf(n).includes('back'));
      expect(back).toHaveLength(1);
      expect(direct.filter(n => classOf(n).includes('secol'))).toHaveLength(1);
      expect(byClass(byClass(tree, 'secol')[0], 'back')).toEqual([]);
      expect(back[0].props?.['aria-label']).toBe('返回设置列表');
      // 看得见的字还是「设置」，读屏名把它包在里面（语音控制按看得见的字也点得到）
      expect(text(back[0])).toBe('设置');
    } finally { s.unmount(); }
  });

  it('单栏的清单不报「已按下」、也不标选中行；回到两栏照旧标当前这一节', async () => {
    const s = await mountSettings();
    try {
      s.resize(360);
      const single = rows(s.render());
      expect(single).toHaveLength(8);
      for (const row of single) {
        expect(row.props?.['aria-pressed']).toBeUndefined();
        expect(classOf(row)).not.toContain('on');
      }
      s.resize(900);
      const two = rows(s.render());
      expect(two.map(row => row.props?.['aria-pressed'])).toEqual([true, false, false, false, false, false, false, false]);
      expect(two.filter(row => classOf(row).includes('on')).map(text)).toEqual(['模型']);
    } finally { s.unmount(); }
  });

  // 清单第 5 条（返回再进同一节要不要重新挂载）定为不修：重挂会把这一节里填到一半的表单丢掉。这里钉住不重挂
  it('内容区不带会变的 key：单栏返回再点进同一节、两栏变单栏再点回当前节，都还是原来那份内容（填到一半的表单不丢）', async () => {
    const s = await mountSettings();
    try {
      const secol = (): VNode => byClass(s.render(), 'secol')[0];
      const key0 = secol().key;

      s.resize(360);
      click(row(s.render(), 'MCP'));
      expect(sections(s.render())).toEqual(['./settings/SecMcp.vue']);
      click(byClass(s.render(), 'back')[0]);
      click(row(s.render(), 'MCP'));
      expect(secol().key).toBe(key0);

      s.resize(900);
      click(row(s.render(), 'MCP'));
      s.resize(360);
      click(row(s.render(), 'MCP'));
      expect(secol().key).toBe(key0);
      expect(sections(s.render())).toEqual(['./settings/SecMcp.vue']);
    } finally { s.unmount(); }
  });
});

describe('settings-6 SecModels「手动修正」里没有永远被盖掉的选择器', () => {
  const src = readFileSync(MODELS, 'utf8');
  const { style } = sfcBlocks(src, 'SecModels.vue');

  interface El { type: number; tag?: string; props?: { type: number; name: string; value?: { content: string } }[]; children?: El[] }
  const ELEMENT = 1, ATTRIBUTE = 6; // @vue/compiler-core 的 NodeTypes
  const cls = (el: El): string[] => (el.props?.find(p => p.type === ATTRIBUTE && p.name === 'class')?.value?.content ?? '').split(/\s+/);
  const walk = (el: El): El[] => [el, ...(el.children ?? []).flatMap(walk)];

  it('.ovr 的直接子元素里只有一个 .f-label，针对它的选择器也只有一条', () => {
    const ast = parse(src, { filename: 'SecModels.vue' }).descriptor.template!.ast as unknown as El;
    const ovr = walk(ast).filter(el => el.type === ELEMENT && el.tag === 'details' && cls(el).includes('ovr'));
    expect(ovr).toHaveLength(1);
    const labels = (ovr[0].children ?? []).filter(el => el.type === ELEMENT && cls(el).includes('f-label'));
    expect(labels).toHaveLength(1);

    expect(selectorsOf(style).filter(sel => sel.startsWith('.ovr > .f-label'))).toEqual(['.ovr > .f-label']);
    const decl = declsOf(style, '.ovr > .f-label');
    expect(decl).toHaveLength(1);
    expect(decl[0]).toMatch(/margin-top:\s*var\(--sp-2\)/);
  });
});
