/** J2 守卫：助手体系前端接线的源文本断言（设计稿 2026-08-20-assistants-design.md §5/§6）。
 *
 *  断言面：
 *    1. store：assistants 状态 + refreshAssistants→assistants.list + CRUD 三件（删除带 confirm）
 *       + newSessionWithAssistant→chat.sessions.create 扩参 + assistants.changed 订阅；
 *    2. EmptyState：未绑态助手卡区（点卡开绑定会话）/ 绑定态助手 hero + 预设 prompts 走
 *       既有 @fill 通路；三通用示例卡与最近任务锚不动（renderer-composer 守卫的地基）；
 *       助手卡键盘可达（tabindex+role+keydown 成例）；
 *       （阶段 2 新界面改锚：助手卡区成了输入卡下面选择行里的一组文字按钮，「最近」一块按定稿图去掉、入口归左栏，见 2、2b 两例的申报）
 *    3. SettingsModal：NAV 增「助手」项 + AssistantSettings 组件接入；
 *    4. AssistantSettings：CRUD 接线 + 删除二次确认 + 模型选择写 provider: 前缀 +
 *       技能复选来自 allSkills（管理页数据源，含禁用项）；
 *    5. 会话标签（TabBar）：绑定了助手的会话带助手头像（阶段 2 新界面改锚：原是 SessionList 会话行的助手 emoji 前缀）；
 *    6. 随动修缺（申报）：SessionList 模型绑定 select 写 'provider:' 前缀值——此前存裸 id，
 *       chat.prompt 解析只认前缀，绑定静默失效走默认模型（J2 调研实锤的休眠 bug）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const { _rpcCall, _rpcOn, _handlers, _rpcLost, _rpcConnect } = vi.hoisted(() => {
  const handlers = new Map<string, (params: any) => unknown>();
  return { _rpcCall: vi.fn(), _rpcOn: vi.fn((method: string, handler: (params: any) => unknown) => { handlers.set(method, handler); }), _handlers: handlers, _rpcLost: vi.fn(), _rpcConnect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: _rpcCall, on: _rpcOn, onLost: _rpcLost, connect: _rpcConnect } }));

import fs from 'node:fs';
import path from 'node:path';
import { useChat } from '../src/renderer/src/stores/chat';
import { resetStoreRpc, settleStore, dispatchStore, deferred, openCalls, type Equal, type Chat, type SessionRow, type AssistantRow } from './renderer-store-fixture';
import { effectScope, isRef, isVNode, nextTick, type Ref, type VNode } from 'vue';
import { runSetup } from './sfc-setup';
import { sfcBlocks } from './sfc-blocks';

const root = path.resolve(__dirname, '..');
const read = (p: string): string => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n');

const EMPTY = read('src/renderer/src/ui/StageWelcome.vue');
const SETTINGS = read('src/renderer/src/ui/StageSettings.vue');
const ASSIST = 'src/renderer/src/ui/StageAssistants.vue';
const SESSIONLIST = read('src/renderer/src/ui/NavRail.vue');

const _probe = { call: _rpcCall, on: _rpcOn, handlers: _handlers, lost: _rpcLost, connect: _rpcConnect };
// 每例使用新的真实 Pinia；RPC 桩只记调用与订阅，由用例放行应答。
beforeEach(() => { resetStoreRpc(_probe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('J2 助手体系前端接线', () => {
  it('1. store：状态 + 刷新 + CRUD + 扩参建会话 + 广播订阅', async () => {
    // state 与会话元数据用精确编译类型比较，类型成员增减或可选性改变由 tsc 把关。
    const assistantType: true = true as Equal<Chat['assistants'], AssistantRow[]>;
    const sessionType: true = true as Equal<Chat['sessions'], SessionRow[]>;
    expect([assistantType, sessionType]).toEqual([true, true]);
    const chat = useChat();
    expect(chat.assistants).toEqual([]);
    await chat.init();
    await settleStore();
    _rpcCall.mockClear();
    const row = { id: 'AS', name: 'Helper', avatar: 'H', rules: 'rules', skillIds: ['skill'], prompts: ['prompt'], sortOrder: 1 };
    _rpcCall.mockResolvedValueOnce([row]);
    await chat.refreshAssistants();
    expect(_rpcCall.mock.calls).toEqual([['assistants.list']]);
    expect(chat.assistants).toEqual([row]);

    // CRUD 每个输入原样发出，刷新发生在成功应答之后。
    _rpcCall.mockClear();
    const input = { name: 'new', avatar: 'N', rules: 'rule', modelBinding: 'group:g', skillIds: ['s1'], prompts: ['p1'] };
    _rpcCall.mockResolvedValueOnce(row).mockResolvedValueOnce([row]);
    expect(await chat.createAssistant(input)).toEqual(row);
    expect(_rpcCall.mock.calls).toEqual([['assistants.create', input], ['assistants.list']]);
    _rpcCall.mockClear();
    _rpcCall.mockResolvedValueOnce(row).mockResolvedValueOnce([row]);
    expect(await chat.updateAssistant('AS', input)).toEqual(row);
    expect(_rpcCall.mock.calls).toEqual([['assistants.update', { id: 'AS', ...input }], ['assistants.list']]);
    _rpcCall.mockClear();
    const deleting = deferred();
    _rpcCall.mockReturnValueOnce(deleting.promise).mockResolvedValueOnce([]);
    const removed = chat.deleteAssistant('AS');
    expect(_rpcCall.mock.calls).toEqual([['assistants.delete', { id: 'AS', confirm: true }]]);
    expect(chat.assistants).toEqual([row]);
    deleting.resolve({ ok: true });
    await removed;
    expect(_rpcCall.mock.calls).toEqual([['assistants.delete', { id: 'AS', confirm: true }], ['assistants.list']]);
    expect(chat.assistants).toEqual([]);

    // 广播真实派发；带助手建会话完整顺序与 assistantId 会话字段都核对。
    _rpcCall.mockClear();
    _rpcCall.mockResolvedValueOnce([row]);
    await dispatchStore(_probe, 'assistants.changed', {});
    expect(_rpcCall.mock.calls).toEqual([['assistants.list']]);
    expect(_rpcOn.mock.calls.filter(c => c[0] === 'assistants.changed')).toHaveLength(1);
    _rpcCall.mockClear();
    _rpcCall.mockResolvedValueOnce({ id: 'S' }).mockResolvedValueOnce([{ id: 'S', title: 'new', assistantId: 'AS' }]);
    await chat.newSessionWithAssistant('AS');
    await settleStore();
    expect(_rpcCall.mock.calls).toEqual([['chat.sessions.create', { assistantId: 'AS' }], ['chat.sessions.list'], ...openCalls('S')]);
    expect(chat.sessions[0].assistantId).toBe('AS');
    expect(chat.activeId).toBe('S');
    expect(chat.welcomeAssistantId).toBe('AS');
  });

  it('2. StageWelcome：选中助手 → 开场提示来自它的 prompts → 点一条填进输入卡（T6e-3 重指）', async () => {
    // 旧欢迎页是三张写死示例卡 + emit('fill')；新欢迎页的开场提示来自**选中助手自带的 prompts**，
    // 点一条直接 composer.fill()。「空手进来的人有东西可点」这个意图没变，机制更对了。
    expect(EMPTY).toMatch(/picked\.prompts/);
    expect(EMPTY).toMatch(/composer\.value\?\.fill\(/);
    // 改锚（申报，阶段 2 新界面）：旧欢迎页在开场提示下面另列一块「最近」（chat.sessions.slice(0, 4)，点一行 chat.open(s.id)），这里认那句 slice；
    // 新设计按定稿图去掉了这一块——会话只列在左栏（NavRail），新会话页不再列一遍。意图不变：在新会话页上最近的会话摸得到、点得开。
    // 实情按窗口大小分两种（lib/tier）：
    //   - 宽高都不小于 600：左栏占一列、默认开着，会话行就在同一屏，点一下打开（用户自己收起过左栏的话，先点顶栏的侧栏按钮放回来）；
    //   - 宽或高小于 600（窄档）：左栏是抽屉、默认收着，要先点顶栏的侧栏按钮拉出来，再点会话行——比旧欢迎页多一步。
    // 下面先认结构：NavRail 挂在窗口骨架里、不随欢迎态与会话态切换，列的是 store 的全部会话（按自然日分组，最近的在前），
    // 点一行 openSession → chat.open（模板与脚本都先由 SFC 解析器切出、剥掉注释再认）；再把两种窗口各真跑一遍——
    // 只认模板上的字，钉不住「那一刻左栏开没开、打不打得开」。
    const shell = sfcBlocks(read('src/renderer/src/ui/AppShell.vue'), 'AppShell.vue').template;
    const rail = sfcBlocks(SESSIONLIST, 'NavRail.vue');
    const railTag = /<NavRail\b((?:"[^"]*"|[^">])*)\/>/.exec(shell); // 属性值里有箭头函数的 >，按引号成对跳过
    expect(railTag, 'AppShell 里要挂着 NavRail').not.toBeNull();
    expect(railTag![1]).not.toMatch(/\sv-(?:if|else-if|else)\b/);
    const iStage = shell.indexOf('<main class="stage">');
    expect(iStage).toBeGreaterThan(railTag!.index);            // 左栏在舞台外面，换舞台不动它
    expect(shell.indexOf('<StageWelcome')).toBeGreaterThan(iStage);
    expect(rail.script).toMatch(/const groups = computed\(\(\) => groupSessions\(chat\.sessions, nowSec\.value\)\);/);
    expect(rail.template).toMatch(/<template v-for="g in groups" :key="g\.label">[\s\S]*?<template v-for="s in shownItems\(g\)" :key="s\.id">[\s\S]*?<button type="button" class="srow"[^>]*@click="openSession\(s\.id\)"/);
    expect(rail.script).toMatch(/function openSession\(id: string\): void \{\s*void chat\.open\(id\);/);

    // ---- 真跑：新会话页上左栏开没开、怎么打开、打开后点一行 ----
    // 左栏的显隐绑的是谁、顶栏侧栏按钮在外壳这边绑的处理函数、左栏收没收成图标条：三个名字从模板里现取（不写死），
    // 再到真跑出来的外壳 setup 绑定里按名字取值。
    const topTag = /<TopBar\b((?:"[^"]*"|[^">])*)\/>/.exec(shell);
    expect(topTag, 'AppShell 里要挂着 TopBar').not.toBeNull();
    const shown = /\sv-show="(\w+)"/.exec(railTag![1])?.[1] ?? '';
    const compact = /\s:compact="(\w+)"/.exec(railTag![1])?.[1] ?? '';
    const toggle = /\s@toggle-rail="(\w+)(?:\(\))?"/.exec(topTag![1])?.[1] ?? '';
    expect(shown, '左栏的显隐要绑一个具名状态').not.toBe('');
    expect(compact, '左栏收不收成图标条要绑一个具名状态').not.toBe('');
    expect(toggle, '顶栏的 @toggle-rail 要绑一个具名函数').not.toBe('');
    expect(topTag![1]).toContain(` :rail-open="${shown}"`); // 顶栏按钮上的「展开 / 收起左侧栏」读的是同一个状态

    type Render = (ctx: object, cache: unknown[]) => VNode;
    const flatten = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(flatten) : isVNode(v) ? [v, ...flatten(v.children)] : [];
    const classes = (v: VNode): string[] => String(v.props?.class ?? '').split(/\s+/);
    const UI = path.join(root, 'src/renderer/src/ui');
    // 桩：外壳按窗口大小分档——lib/tier 在模块顶层读 window.innerWidth / innerHeight 并订 resize（本文件里它在这个桩下首次加载），
    // 之后改窗口大小走它自己订的那个 resize；抽屉开着时外壳还订 keydown 收 Esc。
    const listeners = new Map<string, () => void>();
    const win = {
      innerWidth: 360, innerHeight: 800,
      addEventListener: (k: string, f: () => void) => { listeners.set(k, f); },
      removeEventListener: (k: string) => { listeners.delete(k); },
    };
    vi.stubGlobal('window', win);
    // NavRail 的 setup 里有一个每分钟的定时器，测试里不让它真挂上
    vi.spyOn(globalThis, 'setInterval').mockReturnValue(0 as unknown as ReturnType<typeof setInterval>);
    const chat = useChat();
    const nowSec = Math.floor(Date.now() / 1000);
    chat.sessions = [{ id: 'OLD', title: '上个月的', updatedAt: nowSec - 40 * 86400 }, { id: 'NEW', title: '刚才的', updatedAt: nowSec }];
    const opened = vi.spyOn(chat, 'open').mockResolvedValue(undefined);
    try {
      const { tier } = await import('../src/renderer/src/lib/tier');
      expect(listeners.has('resize'), 'lib/tier 要在本例的窗口桩下首次加载').toBe(true);
      const resize = async (w: number, h: number): Promise<void> => { win.innerWidth = w; win.innerHeight = h; listeners.get('resize')!(); await nextTick(); };

      // 外壳：没有选中会话，舞台上是新会话页
      expect(chat.activeId).toBe('');
      const app = await runSetup<Record<string, unknown>>(path.join(UI, 'AppShell.vue'), {}, effectScope());
      try {
        const b = app.bindings;
        expect(isRef(b[shown]), `外壳的 setup 里要有 ${shown}`).toBe(true);
        expect(isRef(b[compact]), `外壳的 setup 里要有 ${compact}`).toBe(true);
        expect(typeof b[toggle], `外壳的 setup 里要有 ${toggle}`).toBe('function');
        const railShown = (): unknown => (b[shown] as Ref<unknown>).value;
        const railCompact = (): unknown => (b[compact] as Ref<unknown>).value;
        const pressToggle = async (): Promise<void> => { (b[toggle] as () => void)(); await nextTick(); };
        // 窄档（宽不够，或像手机横屏那样高不够）：左栏是抽屉，默认收着 → 点顶栏侧栏按钮拉出来，是带会话列表的整栏、不是图标条 → 再点收回去
        for (const [w, h] of [[360, 800], [900, 420]] as const) {
          await resize(w, h);
          expect(tier.value, `${w}×${h}`).toBe('narrow');
          expect(railShown(), `${w}×${h} 默认`).toBe(false);
          await pressToggle();
          expect(railShown(), `${w}×${h} 点了侧栏按钮`).toBe(true);
          expect(railCompact(), `${w}×${h}`).toBe(false);
          await pressToggle();
          expect(railShown(), `${w}×${h} 再点`).toBe(false);
        }
        // 占列（宽高都不小于 600）：左栏默认开着，不用点；收起过就点同一个按钮放回来
        for (const [w, h] of [[600, 600], [1440, 900]] as const) {
          await resize(w, h);
          expect(tier.value, `${w}×${h}`).not.toBe('narrow');
          expect(railShown(), `${w}×${h} 默认`).toBe(true);
          expect(railCompact(), `${w}×${h}`).toBe(false);
          await pressToggle();
          expect(railShown(), `${w}×${h} 收起`).toBe(false);
          await pressToggle();
          expect(railShown(), `${w}×${h} 放回来`).toBe(true);
        }
      } finally { app.unmount(); }

      // 顶栏：左栏收着时，左上角那个按钮叫「展开左侧栏」，点它发 toggle-rail
      const topEmitted: unknown[][] = [];
      const top = await runSetup<Render>(path.join(UI, 'TopBar.vue'),
        { title: '新会话', railOpen: false, asideOpen: false, termOpen: false, railCol: null, asideCol: false, asideToggle: false, navTitle: false },
        effectScope(), { inlineTemplate: true, emit: (...a) => { topEmitted.push(a); } });
      try {
        const expand = flatten(top.bindings({}, [])).filter(v => v.type === 'button' && v.props?.['aria-label'] === '展开左侧栏');
        expect(expand).toHaveLength(1);
        (expand[0].props!.onClick as () => void)();
        expect(topEmitted).toEqual([['toggle-rail']]);
      } finally { top.unmount(); }

      // 左栏（整栏）：列着 store 的全部会话，最近的在前；点一行就打开那个会话，并回到对话视图
      const railEmitted: unknown[][] = [];
      const railProps = { view: 'chat', compact: false };
      const nav = await runSetup<Render>(path.join(UI, 'NavRail.vue'), railProps, effectScope(), { inlineTemplate: true, emit: (...a) => { railEmitted.push(a); } });
      try {
        const rows = (): VNode[] => flatten(nav.bindings({}, [])).filter(v => v.type === 'button' && classes(v).includes('srow'));
        const titleOf = (row: VNode): unknown => flatten(row.children).find(v => v.type === 'span' && classes(v).includes('stitle'))?.children;
        expect(rows().map(titleOf)).toEqual(['刚才的', '上个月的']);
        (rows()[1].props!.onClick as () => void)();
        expect(opened.mock.calls).toEqual([['OLD']]);
        expect(railEmitted).toEqual([['view', 'chat']]);
        // 收成图标条时没有会话列表——所以上面要认拉出来的是整栏
        railProps.compact = true;
        expect(rows()).toEqual([]);
      } finally { nav.unmount(); }
    } finally { vi.unstubAllGlobals(); }

    expect(EMPTY).toMatch(/aria-pressed="chat\.welcomeAssistantId === a\.id"/); // 选中态可被读出
  });

  it('2b. I6 欢迎屏次序与发送接线：hero → composer → 助手区下移；send 按选择建会话', () => {
    // T6e-3 重指：欢迎屏是独立舞台 ui/StageWelcome.vue，次序 = hero → 输入卡 → 助手网格
    // 改锚（申报，阶段 2 新界面）：旧欢迎页的问候包在 <header class="hero"> 里，助手是输入卡下面的卡片网格（每张 class="acard"，头像 + 名字 + 一行描述）；
    // 新设计按定稿图：问候是一行标题（class="hero t-hero"），助手是输入卡下面选择行里的一组文字按钮
    // （role="group" aria-label="选一个助手开始任务"，只写名字，选中靠字色与字重），不再有 acard。
    // 意图不变：次序是 问候 → 输入卡 → 助手区，助手排在输入卡下面，逐个助手一个按钮、点了走 pick（只写选择态）。模板先剥注释再认。
    const chatView = read('src/renderer/src/ui/StageWelcome.vue');
    const welcomeTpl = sfcBlocks(chatView, 'StageWelcome.vue').template;
    const iHero = welcomeTpl.indexOf('class="hero t-hero"');
    const iComposer = welcomeTpl.indexOf('<Composer');
    const iBelow = welcomeTpl.indexOf('role="group" aria-label="选一个助手开始任务"');
    expect(iHero).toBeGreaterThan(-1);
    expect(iBelow).toBeGreaterThan(-1);
    expect(iHero).toBeLessThan(iComposer);
    expect(iComposer).toBeLessThan(iBelow);
    expect(welcomeTpl.slice(iBelow)).toMatch(/<button\s+v-for="a in chat\.assistants" :key="a\.id"[^>]*@click="pick\(a\.id\)"/);
    // 发送时消费选择态：无会话 + 选了助手 → newSessionWithAssistant；否则普通新建
    // 发送时消费选择态：谁负责「选了助手就用它建会话」——输入卡或欢迎页，二者其一即可
    const composer = read('src/renderer/src/ui/Composer.vue');
    expect(chatView + composer).toMatch(/newSessionWithAssistant|welcomeAssistantId/);
    expect(chatView).toContain('welcomeAssistantId');
  });

  it('3. SettingsModal：NAV「助手」项 + 组件接入', () => {
    // 助手从设置页的一节升格为一级舞台视图（NavRail 直达）
    expect(SESSIONLIST).toMatch(/emit\('view', 'assistants'\)/);
    expect(read('src/renderer/src/ui/AppShell.vue')).toContain('StageAssistants');  // 助手是一级舞台
    expect(read('src/renderer/src/ui/AppShell.vue')).toMatch(/<StageAssistants v-else-if="view === 'assistants'"/);
  });

  /* T6e-3 曾退场「4. AssistantSettings：CRUD + 二次确认 + provider: 前缀 + allSkills 数据源…」：前三项由 tests/renderer-stage-views.test.ts 在 ui/StageAssistants.vue 上重钉；allSkills 数据源一度没有对应物（新编辑器没有技能绑定字段）。Y4（2026-09-10）补回，本例复位只钉 allSkills 那半。 */
  it('4. StageAssistants：技能复选数据源是 allSkills（管理页要看得见全局停用项），保存带 skillIds（Y4 复位）', () => {
    const a = read('src/renderer/src/ui/StageAssistants.vue');
    expect(a).toMatch(/v-for="s in chat\.allSkills"/);
    expect(a).toMatch(/skillIds: fSkills\.value/);
    expect(a).toContain('（全局已停用）');
  });

  it('5. 会话标签：绑定了助手的会话带助手头像，没绑的不带', async () => {
    // 改锚（申报，阶段 2 新界面）：旧设计在左栏每个会话行的标题前放一个彩色小方块，里面是所绑助手的 emoji
    // （NavRail 的 emojiOf + s.assistantId）；新设计的会话行只有标题（定稿图如此，界面不用 emoji 作装饰），小方块连同 emojiOf 一起删了。
    // 「这个会话用的是哪个助手」现在只剩舞台标签栏的会话标签在说（TabBar 的 sessionEmoji，同样读会话的 assistantId），断言落到那里。
    // 左栏的会话行不再画标记，改成悬停提示里说「助手：名字」（NavRail 的 assistantHint，读同一个 assistantId）。
    // 意图不变：绑定了助手的会话，界面上看得出是哪个助手。
    const TAB_FILE = path.join(root, 'src/renderer/src/ui/TabBar.vue');
    const chat = useChat();
    const helper: AssistantRow = { id: 'AS', name: 'Helper', avatar: 'H', rules: '', skillIds: [], prompts: [], sortOrder: 1 };
    chat.assistants = [helper];
    chat.sessions = [{ id: 'S1', title: '绑了助手的', assistantId: 'AS' }, { id: 'S2', title: '没绑的' }, { id: 'S3', title: '助手已删的', assistantId: 'GONE' }];
    const scope = effectScope();
    const { bindings: b } = await runSetup<{ sessionEmoji: Ref<string> }>(TAB_FILE, { open: [], active: null }, scope);
    try {
      const emojiOf = (id: string): string => { chat.activeId = id; return b.sessionEmoji.value; };
      expect(emojiOf('S1')).toBe('H');
      expect(emojiOf('S2')).toBe('');
      expect(emojiOf('S3')).toBe('');
    } finally { scope.stop(); }
    // 算出来的头像真的画在会话标签上，没有头像时退回对话图标
    const tpl = sfcBlocks(read('src/renderer/src/ui/TabBar.vue'), 'TabBar.vue').template;
    expect(tpl).toMatch(/<span v-if="sessionEmoji" class="emo">\{\{ sessionEmoji \}\}<\/span>\s*<UiIcon v-else name="chat"/);
    // 左栏每一行的悬停提示：绑了助手才有，名字取自助手表
    expect(SESSIONLIST).toMatch(/class="srow" :title="assistantHint\(s\)"/);
    expect(SESSIONLIST).toMatch(/function assistantHint\(s: S\)[\s\S]{0,160}chat\.assistants\.find\(a => a\.id === s\.assistantId\)\?\.name[\s\S]{0,80}`助手：\$\{name\}`/);
  });

  /* T6e-3 退场「6. 随动修缺：SessionList 模型绑定写 provider: 前缀…」：会话级模型绑定入口（setSessionModelBinding）随 SessionList 退场，已在 mu6 能力清单 GAPS 里；助手侧同一 bug 的守卫在 tests/renderer-stage-views.test.ts（T6a2） */

  it('7. I6 侧栏对齐：品牌行 + New Chat 行式（newbtn 类名与键盘通路不动）', () => {
    expect(SESSIONLIST).toContain('class="brand"');
    expect(SESSIONLIST).toContain('DeskMinis');
    expect(SESSIONLIST).toContain('class="newbtn"');
  });

  /* T6e-3 退场「8. I6 标题栏净化：三文字菜单收纳为单 ☰ 菜单…」：新 TopBar 的 ☰ 只剩主题切换（@menu="toggleTheme"），重载/退出在主进程原生菜单（main/index.ts Menu.buildFromTemplate）。「三区切换 / 新建 / 复制」这几项没了渲染端入口——属于换壳时的收窄，记入候选池 */
});
