/** MU2a Task 10：权限卡 v2（设计 §5.2 + 审计 H2/H3/X-7）。
 *  纯模块 lib/perm/copy.ts（8 例）+ lib/perm/countdown.ts（2 例）
 *  + PermissionCard.vue/chat.ts 源文本守卫（含超时留条 2 例——守卫并入计数）。
 *  守卫工具：源文本读取统一归一化 CRLF→LF。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const { _rpcCall, _rpcOn, _handlers, _rpcLost, _rpcConnect } = vi.hoisted(() => {
  const handlers = new Map<string, (params: any) => unknown>();
  return { _rpcCall: vi.fn(), _rpcOn: vi.fn((method: string, handler: (params: any) => unknown) => { handlers.set(method, handler); }), _handlers: handlers, _rpcLost: vi.fn(), _rpcConnect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: _rpcCall, on: _rpcOn, onLost: _rpcLost, connect: _rpcConnect } }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { permTitle, permTriggerLabel } from '../src/renderer/src/lib/perm/copy';
import { remainSeconds, countdownTone } from '../src/renderer/src/lib/perm/countdown';
import { stripComments } from './strip-comments';
import { sfcBlocks } from './sfc-blocks';
import { runSetup } from './sfc-setup';

import { toRaw, effectScope, isVNode, Comment, type VNode } from 'vue';
import { resetStoreRpc, initStore, dispatchStore, type Equal, type Chat, type PendingCard } from './renderer-store-fixture';
import { prepareRun, RUN_ORIGINS, type RunOrigin } from './renderer-store-events';

import type { PermissionResolvedReason } from '../src/shared/permission';

const R = (p: string) => readFileSync(resolve(__dirname, p), 'utf8').replace(/\r\n/g, '\n');
const PERM_FILE = resolve(__dirname, '../src/renderer/src/ui/PermCard.vue');
const permCard = R('../src/renderer/src/ui/PermCard.vue');
const theme = R('../src/renderer/src/styles/theme.css');
// 模板、样式两段（注释已剥）：样式断言按规则取，不在整份源码上找字样
const { template: cardTpl, style: cardCss } = sfcBlocks(permCard, 'PermCard.vue');
/** PermCard 样式里某个选择器（原样给）的规则正文；找不到是空串。 */
function cardRule(sel: string): string {
  const esc = sel.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&');
  return new RegExp('(?:^|\\})\\s*' + esc + '\\s*\\{([^}]*)\\}').exec(cardCss)?.[1] ?? '';
}
/** 按给定的 perm 真跑 PermCard 的 setup 与模板，拿渲出来的全部 VNode（子组件是空壳）。用完即卸载：setup 里起了读秒的定时器。 */
async function renderCard(perm: Record<string, unknown>): Promise<VNode[]> {
  const flat = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(flat) : isVNode(v) ? [v, ...flat(v.children)] : [];
  const view = await runSetup<(ctx: object, cache: unknown[]) => VNode>(
    PERM_FILE, { perm: { requestId: 'r', kind: 'shell', detail: 'x', toolTitle: '', ...perm } }, effectScope(), { inlineTemplate: true });
  try { return flat(view.bindings({}, [])); } finally { view.unmount(); }
}
/** 一个 VNode 里看得见的字（子孙的文字接起来；v-if 为假时留下的注释占位不算）。 */
const textIn = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.map(textIn).join('') : isVNode(v) && v.type !== Comment ? textIn(v.children) : '';
const hasClass = (n: VNode, c: string): boolean => String(n.props?.class ?? '').split(' ').includes(c);

const _probe = { call: _rpcCall, on: _rpcOn, handlers: _handlers, lost: _rpcLost, connect: _rpcConnect };
// 每例初始化真实 Pinia，记录桩；固定时钟用于事件 timestamp 与 deadline，不以墙钟上界判未发生。
beforeEach(() => {
  resetStoreRpc(_probe);
  vi.spyOn(Date, 'now').mockReturnValue(10000);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('MU2a Task 10 permTitle（8 例）', () => {
  it('bridge-notify → 请求发送通知', () => { expect(permTitle('bridge-notify')).toBe('请求发送通知'); });
  it('bridge-clipboard-read → 请求读取剪贴板', () => { expect(permTitle('bridge-clipboard-read')).toBe('请求读取剪贴板'); });
  it('bridge-clipboard-write → 请求写入剪贴板', () => { expect(permTitle('bridge-clipboard-write')).toBe('请求写入剪贴板'); });
  it('bridge-open → 请求打开链接或文件', () => { expect(permTitle('bridge-open')).toBe('请求打开链接或文件'); });
  it('bridge-speak → 请求语音播报', () => { expect(permTitle('bridge-speak')).toBe('请求语音播报'); });
  it('bridge-screenshot → 请求截屏', () => { expect(permTitle('bridge-screenshot')).toBe('请求截屏'); });
  it('bridge-device → 请求读取设备信息', () => { expect(permTitle('bridge-device')).toBe('请求读取设备信息'); });
  it('web-fetch → 请求访问网络（perm/copy.ts 两处文案守卫：标题 + 触发短标）', () => {
    expect(permTitle('web-fetch')).toBe('请求访问网络');
    expect(permTriggerLabel('web-fetch')).toBe('访问网络权限');
  });
  it('既有三类保留 + 未知 kind 兜底「请求权限」', () => {
    expect(permTitle('shell')).toBe('请求执行命令');
    expect(permTitle('file-write')).toBe('请求写入文件');
    expect(permTitle('file-read')).toBe('请求读取文件');
    expect(permTitle('mystery')).toBe('请求权限');
  });
});

describe('MU2a Task 10 双段告知短标 + 倒计时（4 例）', () => {
  it('permTriggerLabel：桥七类「xx 权限」短标，未知兜底「权限」', () => {
    expect(permTriggerLabel('bridge-notify')).toBe('通知权限');
    expect(permTriggerLabel('bridge-clipboard-read')).toBe('读取剪贴板权限');
    expect(permTriggerLabel('bridge-clipboard-write')).toBe('写入剪贴板权限');
    expect(permTriggerLabel('bridge-open')).toBe('打开链接或文件权限');
    expect(permTriggerLabel('bridge-speak')).toBe('语音播报权限');
    expect(permTriggerLabel('bridge-screenshot')).toBe('截屏权限');
    expect(permTriggerLabel('bridge-device')).toBe('读取设备信息权限');
    expect(permTriggerLabel('mystery')).toBe('权限');
  });
  it('remainSeconds：ceil 取整 + clamp ≥0', () => {
    expect(remainSeconds(100_000, 0)).toBe(100);
    expect(remainSeconds(10_500, 10_000)).toBe(1); // 0.5s .ceil→1
    expect(remainSeconds(9_000, 10_000)).toBe(0); // 负值钳到 0
  });
  it('countdownTone：≤10s urgent，其余 normal', () => {
    expect(countdownTone(90)).toBe('normal');
    expect(countdownTone(11)).toBe('normal');
    expect(countdownTone(10)).toBe('urgent');
    expect(countdownTone(0)).toBe('urgent');
  });
});

describe('MU2a Task 10 PermissionCard.vue 守卫', () => {
  it('倒计时读秒：remain 驱动 + 数字等宽不跳 + urgent ≤10s 加重字重（不变色）', () => {
    expect(permCard).toContain('remainSeconds(');
    expect(permCard).toContain('countdownTone(');
    expect(permCard).toContain('remain');
    expect(permCard).toContain('setInterval');
    expect(permCard).toContain('clearInterval'); // unmount 清定时器
    // 改锚（申报，阶段 2 新界面）：旧倒计时是等宽字体（--f-mono）的「Ns」，≤10s 变 --c-warn 橙；
    // 新设计是一句「N 秒后自动拒绝」，数字靠 .tnum 等宽不跳，最后 10 秒只加重字重、不变色（状态靠字重，不靠颜色）。
    // 意图不变：读秒时数字不抖，快到点了看得出来。
    expect(cardTpl).toMatch(/<span class="cd tnum" :class="tone"[^>]*>\{\{[^}]*\bremain\b[^}]*\}\}<\/span>/);
    expect(theme).toMatch(/\.tnum\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
    expect(cardRule('.cd.urgent')).toMatch(/font-weight:\s*var\(--w-bd\)/);
    // 平时不加重：加重才算得上一种变化
    expect(cardRule('.cd')).not.toBe('');
    expect(cardRule('.cd')).not.toMatch(/font-weight/);
  });
  it('风险分级：danger 的说明行最前面多一句加重的「高风险操作」，其余没有；「需要你的批准」由条首的信号点与朗读交代', async () => {
    expect(permCard).toContain("riskClass === 'danger'");
    // 改锚（申报，阶段 2 新界面）：旧卡片头上有一枚盾牌，danger 时盾牌与左缘线是 --c-err、其余 --c-warn，标题下一行副文案
    // 「高风险操作 / 需要你的批准」；新设计的批准条没有盾牌：条首一个信号点（有东西在等用户动手），
    // danger 时说明行最前面多一句加重的「高风险操作」，用 --c-err（高风险是必须表意的地方，全条只有这一句带色），
    // 「需要你的批准」留给读屏的朗读。
    // 意图不变：高风险的请求分得出来，普通请求也交代了是在等批准。按 riskClass 真渲染，看字在不在。
    const risk = async (riskClass?: string) => (await renderCard({ riskClass })).filter(n => hasClass(n, 'risk')).map(textIn);
    expect(await risk('danger')).toEqual(['高风险操作']);
    expect(await risk('normal')).toEqual([]);
    expect(await risk()).toEqual([]);
    expect(cardRule('.risk')).toMatch(/font-weight:\s*var\(--w-bd\)/);
    expect(cardRule('.risk')).toMatch(/color:\s*var\(--c-err\)/);
    // 信号点在标题前面；朗读的那句在挂载时给出（内容由 u1-composer-permission 真跑钉着）
    expect(cardTpl).toMatch(/<span class="sig-dot halo" aria-hidden="true"><\/span>\s*<span :id="titleId" class="title">/);
    expect(permCard).toContain("'需要你的批准：' + title.value");
  });
  it('标题经 permTitle( 映射（七类桥 + 既有三类）', () => {
    expect(permCard).toContain('permTitle(');
  });
  it('双段告知块：bridgeTriggers?.length 时才渲染「此命令将触发」列表', () => {
    expect(permCard).toContain('此命令将触发');
    expect(permCard).toContain('perm.bridgeTriggers?.length');
    expect(permCard).toContain('permTriggerLabel(');
  });
  it('按钮三枚：拒绝 / 本会话允许 / 允许（唯一的信号色按钮）；预选描深一圈墨色、不改布局', async () => {
    expect(permCard).toContain('允许');
    expect(permCard).toContain('本会话允许');
    expect(permCard).toContain('拒绝');
    expect(permCard).toContain("'allow-once'");
    expect(permCard).toContain("'allow-session'");
    expect(permCard).toContain("'deny'");
    // 改锚（申报，阶段 2 新界面）：旧设计「允许」是 --c-brand 实底主钮，预选项外加一圈 2px 品牌色环；
    // 新设计余烬橙只表示「有东西在等用户动手」，「允许」是唯一的信号色按钮（.f-btn.signal），另两枚是线框钮；
    // 预选「本会话允许」时把它的线框描成墨色并加重字重（「允许」本来就是信号色，不再另画）。
    // 意图不变：三枚按钮各发各的答复，主动作一眼可辨，预选有记号且不把按钮撑大。
    const classesOf = (decision: string): string[] =>
      new RegExp(`<button class="([^"]*)"[^>]*@click="chat\\.respondPerm\\(perm\\.requestId, '${decision}'\\)"`).exec(cardTpl)?.[1].split(/\s+/) ?? [];
    expect(classesOf('allow-once')).toEqual(expect.arrayContaining(['f-btn', 'signal']));
    for (const other of ['allow-session', 'deny']) {
      expect(classesOf(other), other).toContain('f-btn');
      expect(classesOf(other), other).not.toContain('signal');
    }
    expect(theme).toMatch(/\.f-btn\.signal\s*\{[^}]*background:[^;]*var\(--c-signal\)/);
    // 预选记号挂在按钮自己的 pre 类上，由 preselect 驱动
    expect(cardTpl).toMatch(/:class="\{ pre: preselect === 'allow-session' \}"/);
    // 预选环走 box-shadow 的内描边，不用 border：border 会把按钮撑大、让预选项与另两枚不等高。
    // 锚「有一圈描深的环、且不改布局」这个意图。
    expect(cardRule('.pb.pre:not(.signal)')).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--c-ink\)/);
    expect(cardRule('.pb.pre:not(.signal)')).toMatch(/font-weight:\s*var\(--w-bd\)/);
    expect(cardCss).not.toMatch(/\.pb\.pre[^{]*\{[^}]*border:/);
    // W8：四档只有session预选本会话允许；以真实store/SFC推导验证。
    const chat = await initStore(_probe);
    const view = await runSetup<any>(PERM_FILE, { perm: { requestId: 'r', kind: 'web-fetch', detail: 'x' } }, effectScope());
    try { for (const tier of ['ask', 'session', 'plan', 'full'] as const) { chat.permTier = tier; expect(view.bindings.preselect.value).toBe(tier === 'session' ? 'allow-session' : 'allow-once'); } }
    finally { view.unmount(); }
  });
  it('既有锚不回归：逐字完整 detail 区 + respondPerm 接线', () => {
    expect(permCard).toContain('perm.detail');
    expect(permCard).toContain('chat.respondPerm(perm.requestId');
    expect(permCard).toContain('word-break: break-all');
  });
  it('按钮不折字：.btn nowrap + min-width、.btns flex-wrap（窄列下按钮整颗换行而非文字断行）', () => {
    // 「本会话允许」在 336px 对话列里曾被折成「本会话允/许」两行——文字断行比按钮换行难看得多
    // 按钮样式换壳后收归 theme.css 的全局原语 .f-btn，卡片里只留容器规则
    const theme = R('../src/renderer/src/styles/theme.css');
    expect(theme).toMatch(/\.f-btn \{[^}]*white-space:\s*nowrap/);
    // min-width 不再需要：.f-btn 是 flex:0 0 auto，宽度由内容决定，配 nowrap 已经压不扁
    expect(permCard).toMatch(/\.btns\s*\{[^}]*flex-wrap:\s*wrap/);
  });
});

describe('MU2a Task 10 chat.ts 守卫', () => {
  it('PendingPerm 扩字段 + permission.request 并入 meta + deadlineMs push 时计算', async () => {
    // 全部卡片字段类型精确比较；meta 三个取值与 push 当时的 deadline。
    const cardType: true = true as Equal<Chat['pendingPerms'][number], PendingCard>;
    expect(cardType).toBe(true);
    const chat = await initStore(_probe);
    const req = { sessionId: 'A', detail: 'full detail', kind: 'file-write', toolTitle: 'write', preview: { oldText: 'old', newText: 'new' }, note: 'warning' };
    for (const timeoutMs of [0, 2000, undefined]) {
      vi.mocked(Date.now).mockReturnValue(10000);
      const meta = { timeoutMs, riskClass: 'danger', bridgeTriggers: ['clipboard', 'open'] };
      await dispatchStore(_probe, 'permission.request', { requestId: 'R', req, meta });
      expect(chat.pendingPerms).toHaveLength(1);
      expect(chat.pendingPerms[0]).toEqual({ requestId: 'R', sessionId: 'A', detail: 'full detail', kind: 'file-write', toolTitle: 'write', timeoutMs, riskClass: 'danger', bridgeTriggers: ['clipboard', 'open'], preview: req.preview, note: 'warning', deadlineMs: timeoutMs === undefined ? undefined : 10000 + timeoutMs });
      expect(toRaw(chat.pendingPerms[0].preview)).toBe(req.preview);
      expect(toRaw(chat.pendingPerms[0].bridgeTriggers)).toBe(meta.bridgeTriggers);
      vi.mocked(Date.now).mockReturnValue(50000);
      expect(chat.pendingPerms[0].deadlineMs).toBe(timeoutMs === undefined ? undefined : 10000 + timeoutMs);
    }
    expect(_rpcOn.mock.calls.filter(c => c[0] === 'permission.request')).toHaveLength(1);
    expect(_rpcCall.mock.calls).toEqual([]);
  });
  it('超时留条：resolved reason===timeout → 摘卡 + eventNotes 追加「权限请求已超时，自动拒绝」（retryable:false）', async () => {
    // 当前会话、其它会话、未知卡三种归属；每个长度边界均等 resolved 回调完成再检查。
    for (const owner of ['A', 'B', 'missing'])
      for (const n of [0, 9, 10, 11]) {
        resetStoreRpc(_probe);
        const chat = await initStore(_probe);
        chat.activeId = 'A';
        if (owner !== 'missing')
          await dispatchStore(_probe, 'permission.request', { requestId: 'R', req: { sessionId: owner, detail: 'd', kind: 'file', toolTitle: 't' }, meta: {} });
        await dispatchStore(_probe, 'permission.request', { requestId: 'other', req: { sessionId: 'A', detail: 'other', kind: 'file', toolTitle: 't' }, meta: {} });
        const old = Array.from({ length: n }, (_, i) => ({ kind: 'retry' as const, ts: i, detail: 'old-' + i }));
        chat.eventNotes = old;
        await dispatchStore(_probe, 'permission.resolved', { requestId: 'R', reason: 'timeout' });
        expect(chat.pendingPerms.map(p => p.requestId)).toEqual(['other']);
        expect(chat.eventNotes).toEqual(owner === 'A' ? [...old.slice(-9), { kind: 'error', ts: 10000, detail: '权限请求已超时，自动拒绝', retryable: false }] : old);
        expect(_rpcCall.mock.calls).toEqual([]);
      }
  });
  it('answered/无 reason → 只摘卡不补条（分流结构存在，摘卡 filter 未删）', async () => {

    // reason 全集 × 当前/其它/未知卡 × 三个运行来源；回调完成之后核对禁止的写入。
    const reasons = { answered: false, timeout: true, cancelled: false, 'session-deleted': false, shutdown: false, invalidated: false } satisfies Record<PermissionResolvedReason, boolean>;
    for (const reason of [...Object.keys(reasons), undefined]) {
      for (const owner of ['A', 'B', 'missing']) {
        for (const origin of Object.keys(RUN_ORIGINS) as RunOrigin[]) {
          const chat = await prepareRun(_probe, origin);
          chat.lastError = 'keep error';
          chat.streamingText = 'keep text';
          chat.streamingThinking = 'keep thinking';
          const before = [chat.running, chat.midRun, chat.lastError, chat.streamingText, chat.streamingThinking];
          if (owner !== 'missing') await dispatchStore(_probe, 'permission.request', { requestId: 'R', req: { sessionId: owner, detail: 'd', kind: 'file', toolTitle: 't' }, meta: {} });
          await dispatchStore(_probe, 'permission.resolved', { requestId: 'R', reason });
          expect(chat.pendingPerms).toEqual([]);
          expect([chat.running, chat.midRun, chat.lastError, chat.streamingText, chat.streamingThinking]).toEqual(before);
          if (reason === 'timeout' && owner === 'A') expect(chat.eventNotes).toEqual([{ kind: 'error', ts: 10000, detail: '权限请求已超时，自动拒绝', retryable: false }]);
          else if (reason === 'invalidated' && owner === 'A') {
            expect(chat.eventNotes).toHaveLength(1);
            expect(chat.eventNotes[0]).toMatchObject({ kind: 'error', retryable: false });
            expect(chat.eventNotes[0].detail).not.toContain('已超时');
          } else expect(chat.eventNotes).toEqual([]);
          expect(_rpcCall.mock.calls).toEqual([]);
        }
      }
    }

  });
});

// 审批前变更预览：file_write/file_edit 权限卡带 preview 时在路径行下方渲染差分区
// （复用 ToolLine 同款 DiffView + diffLines/countAddDel），写文件审批不再是盲批。
describe('变更预览（审批前差分）守卫', () => {
  it('PermissionCard：perm.preview 存在时渲染 DiffView（diffLines/countAddDel 驱动 +N/−N）', () => {
    expect(permCard).toContain('perm.preview');
    expect(permCard).toContain('UiDiff');
    expect(permCard).toContain('diffLines(');
    expect(permCard).toContain('countAddDel(');
    // 差分区在模板里位于路径 / 命令之后（脚本段 props.perm.preview 不算，只看 <template> 内）
    // 改锚（申报，阶段 2 新界面）：旧卡片的路径 / 命令在单独一块 .args 里；新设计它是标题行里的一段 <code class="cmd">。
    // 意图不变：先看到改的是哪个文件，差分排在它后面。
    const tpl = permCard.split('<template>')[1] ?? '';
    const cmdIdx = tpl.search(/<code :id="detailId" class="cmd">\{\{ perm\.detail \}\}<\/code>/);
    const previewIdx = tpl.indexOf('perm.preview');
    expect(cmdIdx).toBeGreaterThan(-1);
    expect(previewIdx).toBeGreaterThan(cmdIdx);
  });
  it('chat.ts：PendingPerm 透传 preview（req.preview → push 字段）', async () => {
    // preview 可选完整结构由 tsc 比较；有/没有两个值实际穿过 request 处理器。
    const cardType: true = true as Equal<Chat['pendingPerms'][number], PendingCard>;
    expect(cardType).toBe(true);
    const chat = await initStore(_probe);
    for (const preview of [{ oldText: 'old', newText: 'new' }, undefined]) {
      await dispatchStore(_probe, 'permission.request', { requestId: 'R', req: { sessionId: 'A', detail: 'd', kind: 'file', toolTitle: 't', preview }, meta: {} });
      expect(chat.pendingPerms[0].preview).toEqual(preview);
      expect(toRaw(chat.pendingPerms[0].preview)).toBe(preview);
    }
    expect(_rpcCall.mock.calls).toEqual([]);
  });
});

// W1b-2（止血设计稿 §3 第 6 条 PermissionRequest.note）：数据根内的操作带一句说明，
// 权限卡在路径区之后整句显示。.vue 不在 typecheck 覆盖内，守卫先剥注释再认调用形态，
// 否则注释里留一句 `note: req.note` 就能把断言喂饱（交接 §2 第 10 条）。
// 脚本侧用共用的 stripComments：它连行尾的 // 注释也剥（只剥整行的话，`preview: req.preview, // note: req.note`
// 这种行尾注释照样喂饱三条断言，W1b-2 审查实测过），同时保留 `://`。
describe('W1b-2 权限卡 note 行', () => {

  const tpl = permCard.slice(permCard.indexOf('<template>'), permCard.lastIndexOf('</template>')).replace(/<!--[\s\S]*?-->/g, '');
  const css = permCard.slice(permCard.indexOf('<style')).replace(/\/\*[\s\S]*?\*\//g, '');
  const script = stripComments(permCard.slice(permCard.indexOf('<script'), permCard.indexOf('</script>')));

  it('chat.ts：PendingPerm 声明 note?: string，permission.request 处理器把 req.note 拷进卡片', async () => {
    // note 可选字符串与原始内容逐值透传，不能靠别处出现 note 字样通过。
    const cardType: true = true as Equal<Chat['pendingPerms'][number], PendingCard>;
    expect(cardType).toBe(true);
    const chat = await initStore(_probe);
    for (const note of ['warning\nfull note', '', undefined]) {
      await dispatchStore(_probe, 'permission.request', { requestId: 'R', req: { sessionId: 'A', detail: 'd', kind: 'file', toolTitle: 't', note }, meta: {} });
      expect(chat.pendingPerms[0].note).toBe(note);
    }
    expect(_rpcCall.mock.calls).toEqual([]);
  });

  it('PermCard：props 声明 note?: string；模板在路径 / 命令（.cmd）之后渲染 .note 行并插值 perm.note，没有说明时这一行没有字', async () => {
    expect(script).toMatch(/\bnote\?:\s*string/);
    // 改锚（申报，阶段 2 新界面）：旧卡片的说明是 .args 后面一块 v-if="perm.note" 的小卡（<div class="note">）；
    // 新设计它是批准条第二行的一段字 <p class="note">，与倒计时同一行，danger 的「高风险操作」也写在这一段最前面，所以不再挂 v-if。
    // 意图不变：说明排在路径 / 命令之后、整句插值 perm.note；没有说明就什么都不显示（真渲染看，不认 v-if 的写法）。
    const cmdIdx = tpl.indexOf('class="cmd"');
    const m = /<p class="note"[^>]*>[\s\S]*?<\/p>/.exec(tpl);
    expect(cmdIdx).toBeGreaterThan(-1);
    expect(m, '缺 .note 行').not.toBeNull();
    expect(m!.index).toBeGreaterThan(cmdIdx);
    expect(m![0]).toMatch(/\{\{\s*perm\.note\s*\}\}/);
    const noteText = async (perm: Record<string, unknown>) => (await renderCard(perm)).filter(n => hasClass(n, 'note')).map(textIn);
    expect(await noteText({ note: '这次改的是应用配置，不是工作区里的文件' })).toEqual(['这次改的是应用配置，不是工作区里的文件']);
    expect(await noteText({})).toEqual(['']);
  });

  it('note 行整句换行、不截断；落在批准条的色带上，字色不弱于次级文字', () => {
    const rules = [...css.matchAll(/\.note[\w-]*\s*\{([^}]*)\}/g)].map(x => x[1]).join('\n');
    expect(rules).not.toBe('');
    expect(rules).not.toMatch(/text-overflow|white-space:\s*nowrap|-webkit-line-clamp/);
    expect(rules).toMatch(/overflow-wrap:\s*anywhere|word-break:\s*break-all/);
    // 改锚（申报，阶段 2 新界面）：旧说明行自己铺一块警示底（--c-warn-soft）、带警示色图标；新设计不在批准条里再套小卡，
    // 整条批准条就是提醒人的那条色带（.perm 的 --c-strip，条首一个信号点），说明是条上第二行（.sub）的一段字。
    // 意图不变：说明要读得清、不能被弱化——它落在批准条的色带上，字色是 .sub 的 --c-ink-2，自己不再调淡。
    expect(tpl).toMatch(/<div class="sub">\s*<p class="note">/);
    expect(cardRule('.perm')).toMatch(/background:\s*var\(--c-strip\)/);
    expect(cardRule('.sub')).toMatch(/color:\s*var\(--c-ink-2\)/);
    expect(rules).not.toMatch(/color:\s*var\(--c-ink-[34]\)|opacity/);
  });
});
