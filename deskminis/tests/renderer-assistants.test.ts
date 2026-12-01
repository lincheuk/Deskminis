/** J2 守卫：助手体系前端接线的源文本断言（设计稿 2026-08-20-assistants-design.md §5/§6）。
 *
 *  断言面：
 *    1. store：assistants 状态 + refreshAssistants→assistants.list + CRUD 三件（删除带 confirm）
 *       + newSessionWithAssistant→chat.sessions.create 扩参 + assistants.changed 订阅；
 *    2. EmptyState：未绑态助手卡区（点卡开绑定会话）/ 绑定态助手 hero + 预设 prompts 走
 *       既有 @fill 通路；三通用示例卡与最近任务锚不动（renderer-composer 守卫的地基）；
 *       助手卡键盘可达（tabindex+role+keydown 成例）；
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
import { effectScope, type Ref } from 'vue';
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

  it('2. StageWelcome：选中助手 → 开场提示来自它的 prompts → 点一条填进输入卡（T6e-3 重指）', () => {
    // 旧欢迎页是三张写死示例卡 + emit('fill')；新欢迎页的开场提示来自**选中助手自带的 prompts**，
    // 点一条直接 composer.fill()。「空手进来的人有东西可点」这个意图没变，机制更对了。
    expect(EMPTY).toMatch(/picked\.prompts/);
    expect(EMPTY).toMatch(/composer\.value\?\.fill\(/);
    expect(EMPTY).toMatch(/chat\.sessions\.slice\(0, \d\)/);   // 最近会话
    expect(EMPTY).toMatch(/aria-pressed="chat\.welcomeAssistantId === a\.id"/); // 选中态可被读出
  });

  it('2b. I6 欢迎屏次序与发送接线：hero → composer → 助手区下移；send 按选择建会话', () => {
    // T6e-3 重指：欢迎屏是独立舞台 ui/StageWelcome.vue，次序 = hero → 输入卡 → 助手网格
    const chatView = read('src/renderer/src/ui/StageWelcome.vue');
    const iHero = chatView.indexOf('class="hero"');
    const iComposer = chatView.indexOf('<Composer');
    const iBelow = chatView.indexOf('class="acard"');
    expect(iHero).toBeGreaterThan(-1);
    expect(iBelow).toBeGreaterThan(-1);
    expect(iHero).toBeLessThan(iComposer);
    expect(iComposer).toBeLessThan(iBelow);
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
