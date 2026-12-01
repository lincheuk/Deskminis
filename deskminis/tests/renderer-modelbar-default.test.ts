/**
 * W2b-5 · 欢迎页 ModelBar 标明它管的是「默认模型」（止血设计稿 §4 W2b-5；侦察 renderer.md「W2b-modelbar」；cross.md S23）。
 *
 * 旧 ModelBar 的头注释写着「选中哪个，下一条消息就用它」——会话或助手绑定了模型时这是假话：
 * 点圆点改的是后端默认 provider（chat.setDefaultProvider），绑定过的会话照旧用绑定。
 * 条上也没有任何字样说明「这是默认」，用户在绑了助手的欢迎页上点它，以为换了这条消息的模型。
 *
 * 胶囊那一半（未绑定时显示「默认 · X」）的语义在纯模块，由 tests/models-binding.test.ts 的单测接住；
 * 这里是 .vue 源码守卫——.vue 不在 typecheck 覆盖内，断言认模板结构与绑定表达式，不认散文。
 *
 * 改锚（申报，阶段 2 新界面）：ModelBar 不再是欢迎页上常显的一条横排胶囊。新设计按定稿图把它收进输入卡：
 * 新会话页（Composer 的 hero 形态）卡上的模型名是一个按钮，点开向上弹的菜单里渲染 ModelBar（竖排，一行一个模型）。
 * 「这是默认，不是这条消息」这层意思现在分在四处，各自钉在：
 *   - 菜单头「默认模型」、整组的悬停说明、每一行「设为默认模型：…」——本文件上半（ModelBar.vue 源码守卫）；
 *   - 模型按钮上写的是这条消息实际会用的模型，绑定了就在菜单第一行说明「下面改的是默认模型，对它不起作用」——本文件下半（Composer.vue 真跑）；
 *   - 会话页的模型胶囊照旧带「默认 · 」前缀——tests/renderer-model-groups.test.ts 真跑那一例（pill-text 为「默认 · model-a」）；
 *   - 前缀本身的语义——tests/models-binding.test.ts。
 * 新会话页的模型按钮按定稿图只写模型名、不带「默认 · 」前缀：跟随默认还是绑定，写在按钮的 title / aria-label 与点开的菜单里。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Comment, effectScope, isVNode, nextTick, type VNode } from 'vue';
import { sfcBlocks } from './sfc-blocks';
import { runSetup } from './sfc-setup';

const { rpcCallMock } = vi.hoisted(() => ({ rpcCallMock: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({
  rpc: { call: rpcCallMock, connect: async () => {}, on: vi.fn(), onLost: vi.fn() },
}));

// eslint-disable-next-line import/first —— vi.mock 由 vitest 提升到顶部，此处 import 拿到的是桩
import { createPinia, setActivePinia } from 'pinia';
// eslint-disable-next-line import/first
import { useChat } from '../src/renderer/src/stores/chat';

const UI = join(__dirname, '..', 'src', 'renderer', 'src', 'ui');
const bar = readFileSync(join(UI, 'ModelBar.vue'), 'utf8').replace(/\r\n/g, '\n');
// 交接 §2 第 10 条：断言不能被注释喂饱。模板剥 HTML 注释、样式剥 CSS 注释、脚本剥 JS 注释后再匹配。
const tpl = bar.slice(bar.indexOf('<template>'), bar.indexOf('</template>')).replace(/<!--[\s\S]*?-->/g, '');
const css = bar.slice(bar.indexOf('<style')).replace(/\/\*[\s\S]*?\*\//g, '');
const script = bar.slice(bar.indexOf('<script'), bar.indexOf('</script>'))
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('W2b-5 ModelBar 标明「默认模型」', () => {
  // 改锚（申报，阶段 2 新界面）：旧 ModelBar 左端有一枚「当前项」胶囊（<span class="cur">），「默认模型」小标签在胶囊里、紧挨在模型名（.cname）前面；
  // 新设计它是竖排菜单，没有单独的当前项胶囊：「默认模型」是菜单头（.clabel，这一组的第一个子节点），下面一行一个模型，
  // 哪个是当前默认由那一行的选中态说——读屏读 aria-pressed，眼睛看对勾和加粗（新设计状态不靠颜色）。
  // 意图不变：用户在能点的模型名之前先读到「这是默认模型」，并且认得出当前默认是哪一个。
  it('菜单头：模型名之前有「默认模型」标签；当前默认的那一行靠选中态认得出', () => {
    expect(tpl).toMatch(/<div v-if="items\.length" class="bar"[^>]*>\s*<span class="clabel">默认模型<\/span>\s*<button\s+v-for="p in items"/);
    expect(tpl).toMatch(/v-for="p in items"[^>]*class="opt" :class="\{ on: p\.id === activeId \}" :aria-pressed="p\.id === activeId"/);
    expect(css).toMatch(/\.opt\.on\s*\{[^}]*font-weight:\s*var\(--w-bd\)/);
    // 对勾要「只在当前项上」才认得出谁是当前：每一行模板里都画了对勾（.tick），基础规则把它藏起来、只有选中行放出来。
    // 两条规则缺一不可——少了藏的那条，每一行都带对勾，对勾就什么也没说。选择器恰好是 .tick 的那条规则才算基础规则
    expect(tpl).toMatch(/v-for="p in items"[^>]*><UiIcon class="tick" name="check"/);
    expect(css).toMatch(/(?:^|[}\n])\s*\.tick\s*\{[^}]*visibility:\s*hidden/);
    expect(css).toMatch(/\.opt\.on > \.tick\s*\{[^}]*visibility:\s*visible/);
  });

  // 改锚（申报，阶段 2 新界面）：旧根节点只有 class 与 title；新设计它是一组菜单项，class 与 title 之间多了 role="group" aria-label="默认模型"
  // （读屏也读得到这一组叫什么）。title 文案一字未动。意图不变：整组的悬停说明写明「没有绑定的会话用它，绑定了以绑定为准」。
  it('整组带说明：没有绑定的会话用它，绑定了以绑定为准', () => {
    const m = /<div v-if="items\.length" class="bar" role="group" aria-label="默认模型" title="([^"]*)">/.exec(tpl);
    expect(m, '.bar 缺静态 title').not.toBeNull();
    expect(m![1]).toContain('默认模型');
    expect(m![1]).toContain('以绑定为准');
  });

  it('每一行的悬停说明是「设为默认模型：名称 · 模型」——点它改的是默认，不是这条消息', () => {
    expect(tpl).toMatch(/v-for="p in items"[^>]*:title="`设为默认模型：\$\{p\.name\}\$\{p\.modelId \? ' · ' \+ p\.modelId : ''\}`"[^>]*@click="pick\(p\.id\)"/);
  });

  // 改锚（申报，阶段 2 新界面）：旧模型名只在当前项胶囊里写一处（<span class="cname">，取 active）；新设计每个模型一行，
  // 名字写在行里的 <span class="mid">（取 p）。意图不变：没填模型 id 的 provider 退回显示它的名称，不拿「默认模型」四个字当名字。
  it('模型名兜底退回 provider 名称，不再重复「默认模型」四字（标签已经说了）', () => {
    expect(tpl).toMatch(/<span class="mid">\{\{ p\.modelId \|\| p\.name \}\}<\/span>/);
    expect(tpl).not.toMatch(/\|\|\s*'默认模型'\s*\}\}/);
  });

  it('标签是弱化的辅助字：--c-ink-3 + --t-aux-size', () => {
    const m = /\.clabel\s*\{([^}]*)\}/.exec(css);
    expect(m, '缺 .clabel 样式').not.toBeNull();
    expect(m![1]).toMatch(/color:\s*var\(--c-ink-3\)/);
    expect(m![1]).toMatch(/font-size:\s*var\(--t-aux-size\)/);
    // 标签不能被藏起来：藏了等于没说「这是默认」
    expect(m![1]).not.toMatch(/display:\s*none|visibility:\s*hidden/);
  });

  it('头注释里的假话改掉了：不再说「下一条消息就用它」', () => {
    expect(bar).not.toContain('下一条消息就用它');
  });

  it('默认项的回落不动：后端默认失效时取列表第一个（与 store.refreshProviders、后端同一策略）', () => {
    expect(script).toMatch(/const activeId = computed\(\(\) => chat\.defaultProviderId \|\| items\.value\[0\]\?\.id \|\| ''\);/);
  });
});

/**
 * 改锚（申报，阶段 2 新界面）：下面这一组是旧「当前项胶囊里有『默认模型』小标签」那条断言的另一半去处。
 * 旧欢迎页上 ModelBar 常显，「默认模型」四个字和输入卡胶囊（未绑定时「默认 · X」，绑定时是绑定的那个）同时看得见；
 * 新设计 ModelBar 收进了输入卡模型按钮点开的菜单，按钮上按定稿图只写模型名。原来靠「两处同时看得见」说清的事，
 * 现在靠按钮与菜单一起说：按钮写这条消息实际会用的模型，title 写明跟随默认还是绑定；绑定时菜单第一行先说
 * 「下面改的是默认模型，对它不起作用」，再往下才是 ModelBar。意图不变：用户在绑了模型的新会话页上点开它改默认模型，
 * 不会以为换了这条消息的模型。真跑 Composer 的 hero 形态（模板一并编译，逐个状态渲一遍），不认源码文字。
 */
describe('W2b-5 新会话页输入卡：模型按钮与默认模型菜单（Composer hero 形态真跑）', () => {
  const COMPOSER = join(UI, 'Composer.vue');
  const P1 = { id: 'P1', name: '合成一', hasApiKey: false, kind: 'openai-compat', modelId: 'model-a' };
  const P2 = { id: 'P2', name: '合成二', hasApiKey: false, kind: 'openai-compat', modelId: 'model-b' };
  const BOUND = { id: 'A1', name: '写作助手', avatar: '', rules: '', modelBinding: 'provider:P2', skillIds: [], prompts: [], sortOrder: 1 };
  const UNBOUND = { id: 'A0', name: '代码助手', avatar: '', rules: '', skillIds: [], prompts: [], sortOrder: 2 };
  const GROUPED = { id: 'A2', name: '数据整理', avatar: '', rules: '', modelBinding: 'group:G1', skillIds: [], prompts: [], sortOrder: 3 };
  const DANGLING = { id: 'A3', name: '翻译助手', avatar: '', rules: '', modelBinding: 'provider:GONE', skillIds: [], prompts: [], sortOrder: 4 };
  const GROUPS = [{ id: 'G1', name: '主备', memberIds: ['P2', 'P1'], createdAt: 1 }];

  /** 模板一并编译时 setup 返回的渲染函数。 */
  type Render = (ctx: object, cache: unknown[]) => VNode;
  const flatten = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(flatten) : isVNode(v) ? [v, ...flatten(v.children)] : [];
  const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
  /** 节点里用户看得见的字。模板注释与 v-if 落空留下的占位也是带字的节点（注释节点），不算。 */
  const textOf = (v: VNode): string => (typeof v.children === 'string' ? v.children : flatten(v.children).map(c => (c.type !== Comment && typeof c.children === 'string' ? c.children : '')).join(''));

  beforeEach(() => {
    rpcCallMock.mockReset();
    rpcCallMock.mockImplementation(async (m: string) => m === 'mcp.servers.list'
      ? { servers: [], statuses: [], configError: false }
      : m === 'provider.runtime.resolve' ? { runtime: { reasoning: { state: 'supported' } } } : []);
    setActivePinia(createPinia());
  });

  /** 按给定的 store 状态挂一张 hero 输入卡，返回看按钮、点开菜单、看菜单的几个把手。 */
  async function hero(arrange: (chat: ReturnType<typeof useChat>) => void) {
    const chat = useChat();
    chat.providers = [P1, P2];
    chat.defaultProviderId = 'P1';
    chat.assistants = [BOUND, UNBOUND, GROUPED, DANGLING];
    chat.modelGroups = GROUPS;
    arrange(chat);
    /** 输入卡往上发的事件，按先后记下。 */
    const emitted: unknown[][] = [];
    const run = await runSetup<Render>(COMPOSER, { variant: 'hero' }, effectScope(), { inlineTemplate: true, emit: (...a) => { emitted.push(a); } });
    const tree = (): VNode[] => flatten(run.bindings({}, []));
    const button = (): VNode => {
      const hits = tree().filter(v => v.type === 'button' && classes(v).includes('model'));
      expect(hits, 'hero 形态下模型按钮恰好一个').toHaveLength(1);
      return hits[0];
    };
    const menu = (): VNode | undefined => tree().find(v => v.type === 'div' && classes(v).includes('model-menu'));
    return {
      chat, run, button, menu, emitted,
      /** 点模型按钮（走它自己的 onClick），等一拍再渲。 */
      async open(): Promise<VNode> {
        expect(menu(), '没点开之前菜单不在').toBeUndefined();
        (button().props!.onClick as () => void)();
        await nextTick();
        expect(button().props!['aria-expanded']).toBe(true);
        const m = menu();
        expect(m, '点了模型按钮，菜单要弹出来').toBeDefined();
        return m!;
      },
    };
  }
  /** 这个节点是不是某个 .vue 子组件（真跑时子组件是空壳，名字就是 import 的路径）。 */
  const isSfc = (v: VNode, file: string): boolean => String((v.type as { name?: string })?.name).endsWith(file);
  /** 菜单的直接子节点里：说明那一段（没有就是 undefined）与 ModelBar（节点与位置）。 */
  function parts(menu: VNode): { note: VNode | undefined; iNote: number; bar: VNode | undefined; iBar: number } {
    const kids = (menu.children as VNode[]).filter(isVNode);
    const iNote = kids.findIndex(v => v.type === 'p' && classes(v).includes('mnote'));
    const iBar = kids.findIndex(v => isSfc(v, 'ModelBar.vue'));
    return { note: kids[iNote], iNote, bar: kids[iBar], iBar };
  }

  it('跟随默认：按钮写默认模型的名字，title 写明「跟随默认模型」；点开只有 ModelBar，没有绑定说明', async () => {
    const h = await hero(() => {});
    try {
      expect(textOf(h.button())).toContain('model-a');
      expect(h.button().props!.title).toContain('跟随默认模型');
      expect(h.button().props!['aria-label']).toContain('跟随默认模型');
      expect(h.button().props!['aria-haspopup']).toBe('true');
      expect(classes(h.button())).not.toContain('bad'); // 跟随默认、默认模型也在：按钮是平常的样子
      const { note, iBar } = parts(await h.open());
      expect(note).toBeUndefined();
      expect(iBar).toBeGreaterThan(-1);
    } finally { h.run.unmount(); }
  });

  // 阶段 2 新界面审稿后加：旧欢迎页直接挂着 ModelBar（<ModelBar @manage="emit('view', 'settings')" />），「添加模型」一跳到欢迎页；
  // 新设计 ModelBar 收进了输入卡的菜单，变成两跳：ModelBar 发 manage → 输入卡原样往上传（去哪个页面不归输入卡定）→ 新会话页带去设置页。
  // 中间哪一跳断了，菜单里的「添加模型」和零模型时菜单里唯一的那行「先添加一个模型，才能开始对话」就是按了没反应的死按钮——
  // 审稿实测把输入卡和新会话页上的两处 @manage 一起删掉，相关测试全绿。这里三跳逐跳真跑（各自的模板一并编译，走节点自己的处理函数）。
  it('「添加模型」不是死按钮：ModelBar 的按钮发 manage → 输入卡原样往上传 → 新会话页发 view: settings；零模型时那行引导同路', async () => {
    // 第一跳：ModelBar 自己的两个入口
    const chat = useChat();
    chat.providers = [P1, P2];
    chat.defaultProviderId = 'P1';
    const barEmitted: unknown[][] = [];
    const barRun = await runSetup<Render>(join(UI, 'ModelBar.vue'), {}, effectScope(), { inlineTemplate: true, emit: (...a) => { barEmitted.push(a); } });
    try {
      const buttons = (): VNode[] => flatten(barRun.bindings({}, [])).filter(v => v.type === 'button');
      expect(buttons().map(textOf)).toEqual(['model-a', 'model-b', '添加模型']);
      (buttons()[2].props!.onClick as () => void)();
      expect(barEmitted).toEqual([['manage']]);
      chat.providers = [];
      await nextTick();
      expect(buttons().map(textOf)).toEqual(['先添加一个模型，才能开始对话']);
      (buttons()[0].props!.onClick as () => void)();
      expect(barEmitted).toEqual([['manage'], ['manage']]);
    } finally { barRun.unmount(); }

    // 第二跳：输入卡菜单里的 ModelBar 发 manage，输入卡照样发一次 manage。有模型、零模型两种状态各走一遍
    for (const [providers, face] of [[[P1, P2], 'model-a'], [[], '未配置模型']] as const) {
      const h = await hero((c) => { c.providers = [...providers]; });
      try {
        expect(textOf(h.button()), face).toBe(face);
        const { bar } = parts(await h.open());
        expect(bar, `${face}：菜单里要有 ModelBar`).toBeDefined();
        expect(typeof bar!.props?.onManage, `${face}：输入卡要接 ModelBar 的 manage`).toBe('function');
        expect(h.emitted).toEqual([]);
        (bar!.props!.onManage as () => void)();
        expect(h.emitted, face).toEqual([['manage']]);
      } finally { h.run.unmount(); }
    }

    // 第三跳：新会话页接输入卡（hero 形态）的 manage，带去设置页
    const pageEmitted: unknown[][] = [];
    const pageRun = await runSetup<Render>(join(UI, 'StageWelcome.vue'), {}, effectScope(), { inlineTemplate: true, emit: (...a) => { pageEmitted.push(a); } });
    try {
      const cards = flatten(pageRun.bindings({}, [])).filter(v => isSfc(v, 'Composer.vue'));
      expect(cards, '新会话页上输入卡恰好一张').toHaveLength(1);
      expect(cards[0].props!.variant).toBe('hero');
      expect(typeof cards[0].props!.onManage, '新会话页要接输入卡的 manage').toBe('function');
      (cards[0].props!.onManage as () => void)();
      expect(pageEmitted).toEqual([['view', 'settings']]);
    } finally { pageRun.unmount(); }
  });

  // 零模型时什么都发不出去，这句引导只藏在模型按钮点开的菜单里不够，新会话页选择行的行首另有一句常显的（.tb.need）。
  // 「模型清单还没取回」和「取回来是空的」要分开认（chat.providersLoaded）：前一种不显示，不然每次启动它都闪一下。
  it('新会话页零模型引导：模型清单取回且为空才显示，点它去设置页；还没取回、或已有模型时不显示', async () => {
    const chat = useChat();
    const emitted: unknown[][] = [];
    const run = await runSetup<Render>(join(UI, 'StageWelcome.vue'), {}, effectScope(), { inlineTemplate: true, emit: (...a) => { emitted.push(a); } });
    try {
      const need = (): VNode[] => flatten(run.bindings({}, [])).filter(v => v.type === 'button' && classes(v).includes('need'));
      chat.providers = [];
      chat.providersLoaded = false;
      expect(need(), '还没取回').toHaveLength(0);
      chat.providersLoaded = true;
      expect(need().map(textOf), '取回来是空的').toEqual(['先添加一个模型，才能开始对话']);
      (need()[0].props!.onClick as () => void)();
      expect(emitted).toEqual([['view', 'settings']]);
      chat.providers = [P1];
      expect(need(), '已有模型').toHaveLength(0);
    } finally { run.unmount(); }
  });

  it('选中的助手绑定了模型：按钮写绑定的那个，菜单第一行先说「下面改的是默认模型，对它不起作用」，再往下才是 ModelBar', async () => {
    const h = await hero(chat => { chat.welcomeAssistantId = 'A1'; });
    try {
      expect(textOf(h.button())).toContain('model-b');
      expect(textOf(h.button())).not.toContain('model-a');
      expect(h.button().props!.title).toContain('已绑定');
      expect(classes(h.button())).not.toContain('bad'); // 绑定的模型还在：不变样
      const { note, iNote, iBar } = parts(await h.open());
      expect(note, '绑定时菜单里要有说明').toBeDefined();
      expect(textOf(note!)).toContain('助手');
      expect(textOf(note!)).toContain('下面改的是默认模型，对它不起作用');
      expect(iBar).toBeGreaterThan(iNote);
      // 绑的是模型组、绑的模型已被删掉，同样不跟默认走：按钮写绑定的那个，说明照样在（菜单一直开着，跟着选择变）。
      // Z5：绑定指向的东西已经没了（发出去会报错），模型名必须变样，不能照常显示——按钮带 .bad（它长什么样由
      // tests/renderer-model-groups.test.ts 钉 .cap.bad 那条规则），绑定还在的不带。新设计把模型胶囊拆成两支
      // （新会话页是按钮，会话页是只读胶囊），那边的真跑只挂会话页那一支，这里守新会话页的按钮这一支。
      for (const [id, face, gone] of [['A2', '主备', false], ['A3', '绑定的模型已删除', true]] as const) {
        h.chat.welcomeAssistantId = id;
        await nextTick();
        expect(textOf(h.button()), id).toBe(face);
        expect(classes(h.button()).includes('bad'), id).toBe(gone);
        expect(parts(h.menu()!).note, id).toBeDefined();
      }
      // 改选一个不绑模型的助手：这条消息回到跟随默认，说明跟着撤掉，按钮也回到平常的样子
      h.chat.welcomeAssistantId = 'A0';
      await nextTick();
      expect(textOf(h.button())).toContain('model-a');
      expect(classes(h.button())).not.toContain('bad');
      expect(parts(h.menu()!).note).toBeUndefined();
    } finally { h.run.unmount(); }
  });

  it('空会话自己绑了模型、没选助手：同样先说明改默认不起作用，而且不把原因说成「选中的助手」一家', async () => {
    // W2b-5 的原话是「会话或助手绑定了模型时」：左栏会话菜单的「模型」下拉能把一个还没有消息的会话绑到某个模型上，
    // 这时显示的也是新会话页。说明里只提「选中的助手」的话，用户眼前一个助手都没选，这句就是假的。
    const h = await hero(chat => {
      chat.activeId = 'S';
      chat.sessions = [{ id: 'S', title: '', modelBinding: 'provider:P2' }];
    });
    try {
      expect(h.chat.welcomeAssistantId).toBe('');
      expect(textOf(h.button())).toContain('model-b');
      const { note, iNote, iBar } = parts(await h.open());
      expect(note, '会话绑定时菜单里要有说明').toBeDefined();
      expect(textOf(note!)).toContain('会话');
      expect(textOf(note!)).toContain('下面改的是默认模型，对它不起作用');
      expect(iBar).toBeGreaterThan(iNote);
    } finally { h.run.unmount(); }
  });

  it('说明没有被样式藏起来', () => {
    const style = sfcBlocks(readFileSync(COMPOSER, 'utf8').replace(/\r\n/g, '\n'), 'Composer.vue').style;
    const rules = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].split(',').some(sel => /\.mnote$/.test(sel.trim())));
    // 抽取自检：.mnote 的规则确实取到了（选择器改名、正则失效时这里先红，免得下面空转变绿）
    expect(rules.map(m => m[1].trim())).toContain('.model-menu .mnote');
    for (const m of rules) expect(m[2], m[1].trim()).not.toMatch(/display:\s*none|visibility:\s*hidden|opacity:\s*0(?![.\d])/);
  });
});
