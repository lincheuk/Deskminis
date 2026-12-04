/** 子代理面板在外壳里的位置：与审阅、预览同一个分栏槽位、互斥，换会话与切标签时关掉；
 *  开着时左栏收成图标条、对话列变窄；中、窄档面板独占一屏，当前会话来了批准请求自动切回对话；窄档从底部面板点开先收起底部面板。
 *
 *  做法同 renderer-stage2-shell：AppShell 真跑（inlineTemplate），从 VNode 上取子组件的 props、点模板上真绑着的处理器；
 *  窗口大小经 lib/tier 自己订的 resize 改。真 Pinia store，rpc 是进程内的桩。 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, isVNode, nextTick, type VNode } from 'vue';
import { join } from 'node:path';
import { runSetup, type SetupRun } from './sfc-setup';
import { initStore, resetStoreRpc, type Chat, type PendingCard } from './renderer-store-fixture';

const probe = vi.hoisted(() => ({ call: vi.fn(), on: vi.fn(), handlers: new Map<string, (p: any) => unknown>(), lost: vi.fn(), connect: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: probe.call, on: probe.on, onLost: probe.lost, connect: probe.connect } }));

const UI = join(__dirname, '../src/renderer/src/ui');
type Render = (ctx: object, cache: unknown[]) => VNode;
const all = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(all) : isVNode(v) ? [v, ...all(v.children)] : [];
const named = (nodes: VNode[], file: string): VNode | undefined => nodes.find(n => String((n.type as { name?: string })?.name ?? '').endsWith(file));

/** 窗口桩：lib/tier 只在首次加载时读一次窗口大小、订一次 resize。 */
const listeners: { type: string; fn: (e: any) => void; capture: boolean }[] = [];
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
const perm = (requestId: string, agent?: { key: string; title: string }, sessionId = SESSION): PendingCard =>
  ({ requestId, sessionId, detail: '/etc/hosts', kind: 'file-read', toolTitle: '读文件', ...(agent && { agent }) });
const runs: SetupRun<Render>[] = [];
let chat: Chat;

beforeAll(() => {
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});
beforeEach(async () => {
  resetStoreRpc(probe);
  chat = await initStore(probe);
  chat.activeId = SESSION;
  chat.messages = [{ id: 'U', role: 'user', parts: [{ type: 'text', value: '查一下' }] }] as typeof chat.messages;
});
afterEach(() => { runs.splice(0).forEach(r => r.unmount()); });

async function shell(w: number, h: number) {
  await resize(w, h);
  const s = await runSetup<Render>(join(UI, 'AppShell.vue'), {}, effectScope(), { inlineTemplate: true });
  runs.push(s);
  const nodes = (): VNode[] => all(s.bindings({}, []));
  const stage = (): VNode => named(nodes(), 'StageChat.vue')!;
  const panel = (): VNode => named(nodes(), 'WorkspacePanel.vue')!;
  const top = (): VNode => named(nodes(), 'TopBar.vue')!;
  return {
    nodes, stage, panel,
    agent: () => {
      const p = named(nodes(), 'AgentPane.vue')?.props;
      return p && { 'agent-key': p['agent-key'] as string, waiting: p.waiting as boolean };
    },
    preview: () => named(nodes(), 'PreviewPane.vue')?.props?.path as string | undefined,
    review: () => named(nodes(), 'ChangeReview.vue')?.props?.id as string | undefined,
    tabs: () => named(nodes(), 'TabBar.vue')?.props as { open: string[]; active: unknown } | undefined,
    railMini: () => named(nodes(), 'NavRail.vue')!.props!.compact as boolean,
    asideShown: () => top().props!['aside-open'] === true,
    /** 点对话里那一行（StageChat 往外发的 agent）。 */
    fromChat: async (key: string) => { stage().props!.onAgent(key); await nextTick(); },
    /** 点右栏里那一行、或计划里归到它的那一步（WorkspacePanel 往外发的 agent）。 */
    fromPanel: async (key: string) => { panel().props!.onAgent(key); await nextTick(); },
    toggleAside: async () => { top().props!.onToggleAside(); await nextTick(); },
  };
}

describe('分栏里的子代理面板', () => {
  it('超宽档：点对话里的一行打开它，对话列变窄、左栏收成图标条，正开着的 key 交给对话流与右栏；点另一行就换成另一个；关掉恢复', async () => {
    const v = await shell(1440, 900);
    expect(v.agent()).toBeUndefined();
    expect(v.railMini()).toBe(false);
    await v.fromChat('a1:0');
    expect(v.agent()).toEqual({ 'agent-key': 'a1:0', waiting: false });
    expect(v.stage().props!.narrow).toBe(true);
    expect(v.stage().props!.agent).toBe('a1:0');
    expect(v.panel().props!.agent).toBe('a1:0');
    expect(v.railMini()).toBe(true);
    await v.fromPanel('a2:1');
    expect(v.agent()?.['agent-key']).toBe('a2:1');
    named(v.nodes(), 'AgentPane.vue')!.props!.onClose(); await nextTick();
    expect(v.agent()).toBeUndefined();
    expect(v.stage().props!.narrow).toBe(false);
    expect(v.stage().props!.agent).toBeNull();
    expect(v.railMini()).toBe(false);
  });

  it('与审阅、预览互斥：打开谁就关掉另外两个；面板开着时标签栏一个都不标', async () => {
    const v = await shell(1440, 900);
    chat.pendingFilePreview = 'a.md'; await nextTick();
    expect(v.preview()).toBe('a.md');
    await v.fromChat('a1:0');
    expect([v.agent()?.['agent-key'], v.preview(), v.review()]).toEqual(['a1:0', undefined, undefined]);
    expect(v.tabs()?.open).toEqual(['a.md']);
    expect(v.tabs()?.active).toBeUndefined();
    v.panel().props!.onReview('CP-1'); await nextTick();
    expect([v.agent(), v.review()]).toEqual([undefined, 'CP-1']);
    // 是真关掉了，不只是被排在前面的审阅面板挡住：行上不再标「正开着」，关掉审阅也不回到它
    expect(v.stage().props!.agent).toBeNull();
    named(v.nodes(), 'ChangeReview.vue')!.props!.onClose(); await nextTick();
    expect(v.agent()).toBeUndefined();
    await v.fromPanel('a1:0');
    expect([v.agent()?.['agent-key'], v.review()]).toEqual(['a1:0', undefined]);
    v.panel().props!.onOpen('b.md'); await nextTick();
    expect([v.agent(), v.preview()]).toEqual([undefined, 'b.md']);
    expect(v.panel().props!.agent).toBeNull();
  });

  it('切标签（含「会话」标签）、换会话都关掉它', async () => {
    const v = await shell(1440, 900);
    chat.pendingFilePreview = 'a.md'; await nextTick();
    await v.fromChat('a1:0');
    named(v.nodes(), 'TabBar.vue')!.props!.onPick(null); await nextTick();
    expect(v.agent()).toBeUndefined();
    await v.fromChat('a1:0');
    named(v.nodes(), 'TabBar.vue')!.props!.onPick('a.md'); await nextTick();
    expect([v.agent(), v.preview()]).toEqual([undefined, 'a.md']);
    await v.fromChat('a1:0');
    chat.activeId = 'OTHER'; await nextTick();
    expect(v.agent()).toBeUndefined();
  });

  it('它有卡在等：面板拿到 waiting（按卡上的 agent.key 对）；主代理自己的卡、别的子代理的卡、别的会话的卡不算', async () => {
    const v = await shell(1440, 900);
    await v.fromChat('a1:0');
    chat.pendingPerms = [perm('R1'), perm('R2', { key: 'a1:1', title: '乙' }), perm('R3', { key: 'a1:0', title: '甲' }, 'OTHER')]; await nextTick();
    expect(v.agent()).toEqual({ 'agent-key': 'a1:0', waiting: false });
    chat.pendingPerms = [...chat.pendingPerms, perm('R4', { key: 'a1:0', title: '甲' })]; await nextTick();
    expect(v.agent()).toEqual({ 'agent-key': 'a1:0', waiting: true });
  });

  it('宽、超宽档并排：来了批准请求面板照开着（批准条就在旁边的对话列里）', async () => {
    const v = await shell(1024, 768);
    await v.fromChat('a1:0');
    chat.pendingPerms = [perm('R1', { key: 'a1:0', title: '甲' })]; await nextTick();
    expect(v.agent()?.waiting).toBe(true);
  });

  it.each([[720, 1024], [360, 780]] as const)('%i×%i 面板独占：当前会话来了批准请求自动切回对话；批完点那一行回到面板', async (w, h) => {
    const v = await shell(w, h);
    await v.fromChat('a1:0');
    expect(v.agent()?.['agent-key']).toBe('a1:0');
    // 别的会话的请求不归这里管
    chat.pendingPerms = [perm('R0', undefined, 'OTHER')]; await nextTick();
    expect(v.agent()).toBeDefined();
    chat.pendingPerms = [perm('R0', undefined, 'OTHER'), perm('R1', { key: 'a1:0', title: '甲' })]; await nextTick();
    expect(v.agent()).toBeUndefined();
    expect(v.stage().props!.narrow).toBe(false);
    chat.pendingPerms = []; await nextTick();
    await v.fromChat('a1:0');
    expect(v.agent()?.['agent-key']).toBe('a1:0');
  });

  it('窄档从右栏的底部面板点开：先收起底部面板（不然面板开在遮罩后面）', async () => {
    const v = await shell(360, 780);
    await v.toggleAside();
    expect(v.asideShown()).toBe(true);
    await v.fromPanel('a1:0');
    expect(v.asideShown()).toBe(false);
    expect(v.agent()?.['agent-key']).toBe('a1:0');
  });
});
