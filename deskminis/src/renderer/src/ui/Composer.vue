<script setup lang="ts">
/** T 波：输入区。两态同一组件——
 *  chat（会话页）：一条色带、一行排开：「+」、输入框、模型、权限档、「…」、圆形按钮。它和上方的批准条叠在
 *  StageChat 的同一块玻璃里，玻璃给模糊和落影，色带只铺自己的底色，没有外框、没有阴影。
 *  hero（新会话页）：放在页面自己的玻璃卡里，根不铺底色；输入框至少三行高，「+」在底下靠左、别的控件靠右；
 *  模型名是按钮，点开默认模型菜单（ModelBar）。
 *  两个菜单的分工：最左端的「+」是往对话里加东西（文件或照片、斜杠命令、在哪个本地文件夹里干活）；
 *  右边的「…」是这一条怎么发（引用文件、MCP、思考档位、补充、排队）。输入行只留常看的。
 *
 *  逻辑全部复用既有纯模块：rowsFor（自适应行数）、histStep（↑↓ 输入历史）、
 *  atToken/atMatch/applyAt/collectFiles（@ 文件引用）。本组件只管形与接线。 */
import { computed, nextTick, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useChat } from '../stores/chat';
import { rpc } from '../rpc';
import { rowsFor } from '../lib/composer/autogrow';
import { histStep } from '../lib/composer/history';
import { atToken, atMatch, applyAt, collectFiles } from '../lib/composer/at-files';
import { downsampleImageFile } from '../lib/attach/downsample';
import { isImageMime } from '@shared/parts';
import { ATTACHMENT_FILE_MAX_BYTES } from '@shared/attachments';
import { describeBinding, isAgentBinding, normalizeBinding } from '../lib/models/binding';
import type { RuntimeModel, ThinkingPreview } from '@shared/runtime-model';
import type { ThinkingLevel } from '@shared/types';
import { assistantToApply, applyStateOf, previewBinding } from '../lib/welcome/assistant';
import UiIcon from './UiIcon.vue';
import InputQueue from './InputQueue.vue';
import ModelBar from './ModelBar.vue';
import type {InputMode} from '@shared/inputs';

const props = withDefaults(defineProps<{ variant?: 'hero' | 'chat' }>(), { variant: 'chat' });
/** manage：默认模型菜单里的「添加模型」。去哪个页面由外面定，输入卡只往上传。 */
const emit = defineEmits<{ (e: 'manage'): void }>();
const chat = useChat();

const text = ref('');
const field = ref<HTMLTextAreaElement | null>(null);
/** V6 待发附件（声明必须在 canSend 之前——computed 里引用了它）。
 *  path 是会话相对路径（后端据此落 mediaRef part），dataUrl 只用于本地缩略图：图片以外的文件没有，
 *  从排队里取回来的也没有，这两种在待发条上画成写着文件名的小条。 */
const atts = ref<{ path: string; dataUrl: string }[]>([]);
/** X 波重入闸：首条消息要先建会话，chat.running 直到会话建好才为 true——这几十毫秒里的第二次 Enter /
 *  点发送键此前照样进 send()：建出两个会话、第二发撞后端 inFlight 抛「该会话正在运行中」、running 被误归零
 *  （drive-x1 double 4/4）。Enter 与发送键都走 send()，一处闸两条路；发送键随它变灰就是「已经在发」的反馈。 */
const sending = ref(false);
// 只有附件没有文字也能发（「看看这张图」「读一下这份文档」的常见开法）。
// W2b-3：断线后发送键置灰——引擎已经收不到了（顶栏横幅在说）。按 Enter 仍会进 send()（入口早退行不看断线）：
// chat.send 在动任何状态之前先判断线，原样退回来、只写一句「连接已断开」，send() 末尾见 lastError 就把字交回框里
const canSend = computed(() => (text.value.trim().length > 0 || atts.value.length > 0) && chat.connection !== 'reconnecting' && chat.connection !== 'lost' && !sending.value);
const canSteer = computed(() => canSend.value && !atts.value.length && !!chat.runOf[chat.activeId]?.runId && !chat.runOf[chat.activeId]?.ended);
const hasInbox = computed(() => (chat.inputsBySession[chat.activeId] ?? []).some(i => ['pending','starting','held'].includes(i.state)));
/** 运行中框里有字（或有附件）时多出发送键，按下即补充（同 Enter）；停止键仍在它右边，打着字也停得下来。 */
const draftReady = computed(() => chat.inputsOn && (text.value.trim() !== '' || atts.value.length > 0));
/** 运行中的发送键按下就是补充（带附件时是排队，见 send()）。补充要等这一轮报到（拿到 runId）、还没收尾才收得下：
 *  这之前 send() 不收，键亮着却按不动比灰着更糟——置灰，原因写在 title 里。排队不受这个限制，仍在「…」里。 */
const steerBlocked = computed(() => chat.running && canSend.value && !atts.value.length && !canSteer.value);
/** 键上写的是按下去真会发生的事：运行中带附件的消息走排队（见 send()），占位字也是这么说的，不能还叫「补充指示」。 */
const goLabel = computed(() => !chat.running ? '发送' : atts.value.length ? '排队' : '补充指示');
/** 换行的按法只在这里交代：输入行放不下按键提示，输入框自己的 title 又会顶掉占位字成为读屏念的名字。 */
const goTitle = computed(() => steerBlocked.value
  ? '这一轮刚开始或正在收尾，暂时接不了补充指示；稍等，或在「…」里排队'
  : goLabel.value + '（Enter；Shift+Enter 换行）');

/** 欢迎页没有会话视图那条错误横幅：首条消息被同步拒绝（未配置模型、会话没建起来）只能在这张卡上说，
 *  不然就是「按了没反应」（drive-x1 noprov：文字清了、多出一个幽灵会话、零交代）。
 *  会话页由 StageChat 的横幅负责，这里不重复显示同一条。 */
const cardError = computed(() => (props.variant === 'hero' ? chat.lastError : ''));

/** 底行胶囊：当前模型与权限档。原图这两枚常驻——用户随时看得见「谁在跑、能做多狠」。
 *  Z5：模型胶囊显示这条消息**实际会用**的模型。此前只看默认模型：会话绑了别的模型或模型组，胶囊照旧显示默认——
 *  立项探针实测（界面撒谎，教训 §7-3）。
 *  W2b-4：空会话上选了助手时，发送前会先套用它（绑定随之重置），所以取舍收进纯模块 previewBinding，
 *  与 send() 里判断要不要套用的 assistantToApply 同一套状态——胶囊预告的就是发出去时生效的那个。
 *  W2b-4b：这套状态由纯模块 applyStateOf 从 store 组装（逐字段有单测）；这里就地拼的话，取错一个字段
 *  （会话绑的助手、会话的绑定）谎就回来了，而 .vue 既不过 typecheck、守卫也只认得调用形态。 */
const effectiveBinding = computed(() => previewBinding(applyStateOf(chat), chat.assistants));
const modelView = computed(() => describeBinding(effectiveBinding.value, chat.providers, chat.modelGroups, chat.defaultProviderId));
/** 新会话页的模型按钮只写模型名：跟随默认时 describeBinding 给的是「默认 · X」，这里去掉前缀。
 *  「跟随默认」还是「已绑定」仍写在按钮的 title 里；会话页的胶囊照旧带前缀。 */
const heroModelText = computed(() => (modelView.value.kind === 'default' ? modelView.value.label.replace(/^默认 · /, '') : modelView.value.label));
/** 与模型胶囊使用同一绑定预览；模型组取首个仍存在的槽位，降级时由后台重新裁决。 */
const thinkingProvider = computed(() => {
  const b = normalizeBinding(effectiveBinding.value);
  if (isAgentBinding(b)) return undefined;
  if (b.startsWith('group:')) {
    const g = chat.modelGroups.find(g => g.id === b.slice(6));
    return g?.memberIds.map(id => chat.providers.find(p => p.id === id)).find(p => p !== undefined);
  }
  if (b.startsWith('provider:')) return chat.providers.find(p => p.id === b.slice(9));
  return chat.providers.find(p => p.id === chat.defaultProviderId) ?? chat.providers[0];
});
const thinkingRuntime = ref<RuntimeModel | null>(null);
const thinkingAdaptive = ref(false);
const thinkingPreview = ref<ThinkingPreview | null>(null);
watch(thinkingProvider, async (provider, _old, cleanup) => {
  let current = true;
  cleanup(() => { current = false; });
  thinkingRuntime.value = null; thinkingAdaptive.value = false; thinkingPreview.value = null;
  if (!provider) return;
  try {
    const r = await chat.resolveRuntime({ id: provider.id });
    if (current) { thinkingRuntime.value = r.runtime ?? null; thinkingAdaptive.value = r.thinkingServerAdaptive === true; thinkingPreview.value = r.thinkingPreview ?? null; }
  } catch { /* 取不到能力时不挡选择，发出时仍由后台裁决。 */ }
}, { immediate: true });
const thinkingState = computed(() => thinkingRuntime.value?.reasoning?.state);
const thinkingDisabled = computed(() => thinkingAdaptive.value || thinkingState.value === 'unsupported' || thinkingState.value === 'unavailable' || thinkingState.value === 'unknown');
const thinkingShort = computed(() => thinkingAdaptive.value ? '模型自适应' : thinkingState.value === 'unsupported' ? '不支持推理' : thinkingState.value === 'unavailable' ? '当前接口不可用' : '推理未确认');
const thinkingReason = computed(() => {
  if (thinkingAdaptive.value) return '该模型由服务端自适应思考，档位不影响请求';
  const why = thinkingRuntime.value?.reasoning?.reason;
  if (thinkingState.value === 'unknown') return (why || '推理能力未确认') + '；可到「设置 → 模型 → 编辑 → 手动修正」把推理标为支持';
  if (thinkingDisabled.value) return why || thinkingShort.value;
  return '全局思考档位，跨重启保留；发送时由后台按当前槽位的能力处理' + (extendedThinkingReason.value ? '；' + extendedThinkingReason.value : '');
});
const THINKING_LEVELS: { value: ThinkingLevel; label: string }[] = [{ value: 'off', label: '关' }, { value: 'low', label: '低' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }, { value: 'xhigh', label: '超高' }, { value: 'max', label: '最高' }];
function thinkingOptionReason(level: ThinkingLevel): string {
  if (level !== 'xhigh' && level !== 'max') return '';
  const preview = thinkingPreview.value?.[level];
  if (!preview) return '能力未取得';
  return preview.level === level ? '' : preview.note || '当前接入没有声明这一档';
}
const extendedThinkingReason = computed(() => [...new Set(['xhigh', 'max'].map(level => thinkingOptionReason(level as ThinkingLevel)).filter(Boolean))].join('；'));
/** 展示引擎的预告；换槽位不改全局选择，降级槽位仍由后台独立裁决。 */
const thinkingFallback = computed(() => {
  const level = chat.thinkingLevel;
  if ((level !== 'xhigh' && level !== 'max') || thinkingAdaptive.value) return '';
  const preview = thinkingPreview.value?.[level];
  if (!preview || preview.level === level) return '';
  const label = THINKING_LEVELS.find(l => l.value === preview.level)?.label ?? preview.level;
  return '本轮按' + label + '发送';
});
function changeThinking(event: Event): void { chat.setThinkingLevel((event.target as HTMLSelectElement).value as ThinkingLevel); }
const PERM_TEXT = { ask: '每次确认', session: '本会话沿用', plan: '只读计划', full: '完全访问' };
const permLabel = computed(() => PERM_TEXT[chat.permTier] ?? '每次确认');
const permChoice = ref(chat.permTier);
const fullConfirm = ref(false);
const permBusy = ref(false);
const permError = ref('');
const permControl = ref<HTMLElement | null>(null);
const permConfirm = ref<HTMLElement | null>(null);
watch(() => chat.permTier, tier => { permChoice.value = tier; fullConfirm.value = false; });
function cancelFull(): void { fullConfirm.value = false; permChoice.value = chat.permTier; }
async function applyPerm(tier: keyof typeof PERM_TEXT): Promise<void> {
  permBusy.value = true; permError.value = ''; fullConfirm.value = false;
  try { await chat.setPermTier(tier); }
  catch (e) { permError.value = e instanceof Error ? e.message : String(e); }
  finally { permChoice.value = chat.permTier; permBusy.value = false; }
}
async function changePerm(event: Event): Promise<void> {
  const tier = (event.target as HTMLSelectElement).value as keyof typeof PERM_TEXT;
  permChoice.value = tier; permError.value = '';
  if (tier === 'full' && chat.permTier !== 'full') { fullConfirm.value = true; return; }
  await applyPerm(tier);
}
function dismissFull(event: Event): void {
  if (!permControl.value?.contains(event.target as Node) && !permConfirm.value?.contains(event.target as Node)) cancelFull();
}
onMounted(() => { if (typeof document !== 'undefined') document.addEventListener('pointerdown', dismissFull); });
onBeforeUnmount(() => { if (typeof document !== 'undefined') document.removeEventListener('pointerdown', dismissFull); });

const placeholder = computed(() => {
  if (chat.running && chat.inputsOn) return atts.value.length ? '带附件的消息将排队，等当前运行结束后发送' : '补充指示…';
  const a = chat.assistants.find(x => x.id === chat.welcomeAssistantId);
  return a ? `让 ${a.name} 做点什么…` : '让 DeskMinis 做点什么…';
});

// ---- 斜杠技能菜单：整行首 token 语义 ----
/** 从「+」菜单点「斜杠命令」打开的：不看框里写了什么，列出技能让人挑。打字、按 Esc、点别处都收起。 */
const slashPick = ref(false);
const slashBox = ref<HTMLElement | null>(null);
const slashQuery = computed(() => (/^\/(\S*)$/.exec(text.value)?.[1] ?? (slashPick.value ? '' : null)));
const slashItems = computed(() => {
  const q = slashQuery.value;
  if (q === null) return [];
  const n = q.toLowerCase();
  const hits = n === '' ? chat.skills : chat.skills.filter(s =>
    s.name.toLowerCase().includes(n) || s.id.toLowerCase().includes(n));
  // 打「/」出来的只列前 8 个，接着打字就能筛；从「+」菜单点开的没法筛（一打字就收起），全列出来，列表自己能滚
  return slashPick.value ? hits : hits.slice(0, 8);
});
const dismissedSlash = ref<string | null>(null);
const dismissedAt = ref<string | null>(null);
watch(text, () => { dismissedSlash.value = null; dismissedAt.value = null; slashPick.value = false; }, { flush: 'sync' });
const slashOpen = computed(() => slashItems.value.length > 0 && dismissedSlash.value !== text.value);

// ---- @ 文件菜单：光标处 token 语义（与斜杠互斥，斜杠优先）----
const atQuery = ref<string | null>(null);
const atFiles = ref<string[] | null>(null);
const atTruncated = ref(false);
let atLoading = false;
const atItems = computed(() => {
  if (slashOpen.value || atQuery.value === null || !atFiles.value) return [];
  return atMatch(atFiles.value, atQuery.value);
});
const atOpen = computed(() => atItems.value.length > 0);
const menuIndex = ref(0);
watch([slashItems, atItems], () => { menuIndex.value = 0; });
/** 全列出来的技能可能比列表高：方向键选到看不见的一项时把它滚进来。 */
watch(menuIndex, () => { void nextTick(() => slashBox.value?.querySelector('.on')?.scrollIntoView({ block: 'nearest' })); });
watch(() => chat.activeId, () => { atFiles.value = null; atTruncated.value = false; atQuery.value = null; });

async function loadAtFiles(): Promise<void> {
  atLoading = true;
  const sid = chat.activeId;
  try {
    const r = await collectFiles((dir) => rpc.call('files.list', { sessionId: sid, dir }));
    if (sid === chat.activeId) { atFiles.value = r.paths; atTruncated.value = r.truncated; }
  } catch { /* 纯输入辅助：拉不到就不弹，不打扰输入 */ }
  finally { atLoading = false; }
}
/** 光标或内容一动就重判 token：读 DOM 现值——@input 与 v-model 同事件序不保证。 */
function syncAt(): void {
  const el = field.value;
  const t = el ? el.value : text.value;
  const caret = el?.selectionStart ?? t.length;
  const q = atToken(t.slice(0, caret));
  const token = JSON.stringify([t, caret - (q?.length ?? 0) - 1, q]);
  if (dismissedAt.value === token) { atQuery.value = null; return; }
  dismissedAt.value = null;
  atQuery.value = q;
  if (atQuery.value !== null && atFiles.value === null && !atLoading && chat.activeId) void loadAtFiles();
}

// ---- 输入历史 ----
const histCursor = ref(-1);
const userTexts = computed<string[]>(() => chat.messages
  .filter(m => m.role === 'user')
  .map(m => {
    const p = Array.isArray(m.parts) ? m.parts.find((x: { type?: string }) => x?.type === 'text') : undefined;
    return typeof p?.value === 'string' ? p.value : '';
  })
  .filter(t => t !== ''));
// 换了会话：上一个会话里「某个文件没有放进来」的那句话不跟过来
watch(() => chat.activeId, () => { histCursor.value = -1; attErr.value = ''; });

/** 打出来的「/xx」整段换成技能名；从「+」菜单点开的，技能名插在最前面，框里原有的话留在后面。 */
function pickSlash(name: string): void {
  text.value = /^\/\S*$/.test(text.value) ? `/${name} ` : `/${name} ${text.value}`;
  void nextTick(() => field.value?.focus());
}
function pickAt(p: string): void {
  const el = field.value;
  const caret = el?.selectionStart ?? text.value.length;
  const r = applyAt(text.value, caret, p);
  atQuery.value = null;
  if (!r) return;
  text.value = r.text;
  void nextTick(() => { el?.focus(); el?.setSelectionRange(r.caret, r.caret); });
}

function composing(e: KeyboardEvent): boolean { return e.isComposing || e.keyCode === 229; }
function onNav(delta: -1 | 1, e: KeyboardEvent): void {
  if (composing(e)) return;
  // 优先级：斜杠菜单 > @ 菜单 > 输入历史 > 光标本职
  if (slashOpen.value) { e.preventDefault(); menuIndex.value = (menuIndex.value + delta + slashItems.value.length) % slashItems.value.length; return; }
  if (atOpen.value) { e.preventDefault(); menuIndex.value = (menuIndex.value + delta + atItems.value.length) % atItems.value.length; return; }
  const r = histStep(userTexts.value, text.value, histCursor.value, delta);
  if (r) { e.preventDefault(); text.value = r.text; histCursor.value = r.cursor; }
}
function onEnter(e: KeyboardEvent): void {
  if (composing(e)) return;
  e.preventDefault();
  if (slashOpen.value) { pickSlash(slashItems.value[menuIndex.value].name); return; }
  if (atOpen.value) { pickAt(atItems.value[menuIndex.value]); return; }
  void send();
}
function onQueueKey(e: KeyboardEvent): void {
  if (composing(e)) return;
  e.preventDefault();
  if (slashOpen.value || atOpen.value) {onEnter(e);return;}
  void send('queue');
}
function onTab(e: KeyboardEvent): void {
  if (composing(e)) return;
  if (slashOpen.value) { e.preventDefault(); pickSlash(slashItems.value[menuIndex.value].name); return; }
  if (atOpen.value) { e.preventDefault(); pickAt(atItems.value[menuIndex.value]); }
}
function closeMenus(e: KeyboardEvent): void {
  if (composing(e) || (!slashOpen.value && !atOpen.value)) return;
  e.preventDefault(); e.stopPropagation();
  slashPick.value = false;
  if (slashOpen.value) dismissedSlash.value = text.value;
  if (atOpen.value) {
    const t = field.value?.value ?? text.value;
    const caret = field.value?.selectionStart ?? t.length;
    const q = atToken(t.slice(0, caret));
    dismissedAt.value = JSON.stringify([t, caret - (q?.length ?? 0) - 1, q]);
  }
  atQuery.value = null;
}

// ---- Y2：会话级禁用 MCP（L5 立、T 波换壳丢，从旧 ChatView 搬回；D5 后端全通，这里是唯一 renderer 入口）----
const mcpOpen = ref(false);
// 名单在有会话后才拉：ChatView 时代曾在组件创建时裸拉，rpc 彼时未 connect → 静默失败 → pill 永不出现（L6 目视逮到）。
// 有会话 = rpc 必已就绪；空名单才重拉（会话切换顺带自愈）。设置页的增删改走同一 store 写后重拉，两处天然同步。
watch(() => chat.activeId, () => {
  if (chat.activeId && chat.mcpServers.servers.length === 0) void chat.fetchMcpServers().catch(() => {});
}, { immediate: true });
const enabledMcpServers = computed(() => chat.mcpServers.servers.filter(s => s.enabled));
const mcpPillVisible = computed(() => !!chat.activeId && enabledMcpServers.value.length > 0);
const sessionMcpDisabled = computed(() => chat.sessions.find(s => s.id === chat.activeId)?.mcpDisabled ?? []);
// 只数「已启用 ∩ 已禁用」：名单里可能残留已全局删除/停用的 server 名，光数名单会对不上可见行
const mcpDisabledCount = computed(() => enabledMcpServers.value.filter(s => sessionMcpDisabled.value.includes(s.name)).length);
const mcpLabel = computed(() => (mcpDisabledCount.value > 0 ? `MCP · 禁 ${mcpDisabledCount.value}` : 'MCP'));
const MCP_STATUS_TEXT: Record<string, string> = { connected: '已连接', error: '连接失败', idle: '未连接' };
/** 运行态一句人话（不把 status 枚举原样上屏——V 波那三次内部标识符漏出的教训）。 */
function mcpStatusText(name: string): string {
  const st = chat.mcpServers.statuses.find(x => x.name === name);
  if (!st) return '';
  return st.status === 'connected' ? `已连接 · ${st.toolCount} 个工具` : (MCP_STATUS_TEXT[st.status] ?? '未知');
}
/** 翻转单台的会话禁用位：整表覆写是后端 setMcpDisabled 的语义；残留的幽灵名单项原样保留（不越权清理）。 */
async function toggleSessionMcp(name: string): Promise<void> {
  const cur = sessionMcpDisabled.value;
  const next = cur.includes(name) ? cur.filter(n => n !== name) : [...cur, name];
  await chat.setSessionMcpDisabled(chat.activeId, next);
}

// ---- 「+」菜单、「…」菜单、默认模型菜单与 MCP 面板：都是从输入行向上弹的浮层，点外面或按 Esc 收起 ----
/** 「+」菜单：添加文件或照片、斜杠命令、在本地文件夹中工作（点开在原地展开两三行，不向旁边飞出——窄窗口里放不下）。 */
const plusOpen = ref(false);
const plusBtn = ref<HTMLButtonElement | null>(null);
const plusBox = ref<HTMLElement | null>(null);
const wsOpen = ref(false);
const moreOpen = ref(false);
const moreBtn = ref<HTMLButtonElement | null>(null);
const moreBox = ref<HTMLElement | null>(null);
/** 默认模型菜单只在新会话页（hero）有：模型按钮点开，里面是 ModelBar。 */
const modelOpen = ref(false);
const modelBtn = ref<HTMLButtonElement | null>(null);
const modelBox = ref<HTMLElement | null>(null);
function dismissPops(event: Event): void {
  const t = event.target as Element;
  if (!modelBox.value?.contains(t)) modelOpen.value = false;
  if (!plusBox.value?.contains(t)) plusOpen.value = false;
  if (!slashBox.value?.contains(t)) slashPick.value = false;
  if (moreBox.value?.contains(t)) return;
  moreOpen.value = false; mcpOpen.value = false;
}
/** 「…」菜单、MCP 面板、默认模型菜单、「完全访问」的确认都弹在输入行右上这一块，会互相盖住，同一时间只开一个；
 *  左边的「+」菜单窄窗口里也和它们叠在一起，一并算进来。
 *  「点外面收起」管不到键盘（从一个按钮 Tab 到另一个再按回车、在权限档下拉上按方向键，都没有 pointerdown），
 *  也管不到「…」自己：MCP 面板开着时再点「…」，点的是 moreBox 里面。
 *  面板没有自己的一条：它只能从「…」菜单里点开，那时另外两样已经让过位了。
 *  「完全访问」的确认让位时按取消算，同点外面一样。 */
watch(modelOpen, (open) => { if (open) { plusOpen.value = false; moreOpen.value = false; mcpOpen.value = false; if (fullConfirm.value) cancelFull(); } });
watch(moreOpen, (open) => { if (open) { plusOpen.value = false; modelOpen.value = false; mcpOpen.value = false; if (fullConfirm.value) cancelFull(); } });
watch(fullConfirm, (open) => { if (open) { plusOpen.value = false; modelOpen.value = false; moreOpen.value = false; mcpOpen.value = false; } });
/** 收起时把展开的那一段也合上：下次点开还是三项。 */
watch(plusOpen, (open) => {
  if (open) { slashPick.value = false; modelOpen.value = false; moreOpen.value = false; mcpOpen.value = false; if (fullConfirm.value) cancelFull(); }
  else wsOpen.value = false;
});
/** 面板是从菜单里点开的，点它的那个按钮随菜单一起藏了，焦点会掉到 body：接进面板第一个勾选框，Esc 才有地方按。 */
watch(mcpOpen, (open) => { if (open) void nextTick(() => moreBox.value?.querySelector<HTMLInputElement>('.mcpanel input')?.focus()); });
/** 点了菜单里的动作就收起；思考档位是下拉框，点它只是展开选项，菜单要留着。 */
function onMoreClick(event: MouseEvent): void {
  if (!(event.target as Element).closest('select')) moreOpen.value = false;
}
/** 收起时焦点回到「…」，并拦下这次 Esc：窄窗口里外层还有一层抽屉也认 Esc。
 *  MCP 面板是从这个菜单里点开的，长在同一个 moreBox 里，也由这里收。 */
function closeMore(event: KeyboardEvent): void {
  if (!moreOpen.value && !mcpOpen.value) return;
  event.stopPropagation();
  moreOpen.value = false; mcpOpen.value = false;
  moreBtn.value?.focus();
}
/** 同「…」：收起、焦点回到「+」、拦下这次 Esc。 */
function closePlus(event: KeyboardEvent): void {
  if (!plusOpen.value) return;
  event.stopPropagation();
  plusOpen.value = false;
  plusBtn.value?.focus();
}
function pickFiles(): void {
  plusOpen.value = false;
  fileEl.value?.click();
}
function openSlash(): void {
  plusOpen.value = false;
  // 框里正好是一个按 Esc 收掉过的「/xx」时，那次「收掉」不拦这一回：点了菜单就是要看列表
  dismissedSlash.value = null;
  slashPick.value = true;
  void nextTick(() => field.value?.focus());
}
/** 「当前」那一行：没设过的写沙箱，设过的写文件夹名（和新会话页、右栏「文件」分组同一种写法），整条路径在 title 里。 */
const wsLabel = computed(() => (chat.workspaceIsDefault ? '会话沙箱（默认）' : chat.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || chat.workspaceRoot));
/** 选文件夹和恢复默认，与右栏「文件」分组、新会话页的「工作目录」是同一组 store 方法。工作目录是每会话的：
 *  还没有会话就先建（按欢迎页选中的助手建）；取消选择返回的是 null，什么也不建。
 *  失败写进 lastError：会话页由对话上方的横幅显示，新会话页由这张卡显示。 */
async function pickWorkspace(): Promise<void> {
  plusOpen.value = false;
  try {
    const dir = await chat.pickWorkspaceFolder();
    if (dir === null) return;
    await chat.ensureSession();
    await chat.setWorkspace(dir);
  } catch (e) {
    chat.lastError = `设置工作目录失败：${e instanceof Error ? e.message : String(e)}`;
  }
}
async function resetWorkspace(): Promise<void> {
  plusOpen.value = false;
  try { await chat.resetWorkspace(); }
  catch (e) { chat.lastError = `恢复默认工作目录失败：${e instanceof Error ? e.message : String(e)}`; }
}
/** 点了菜单里的一行（设为默认、去添加模型）就收起，焦点回到模型按钮；点在「默认模型」那行说明上不算。 */
function onModelClick(event: MouseEvent): void {
  if (!(event.target as Element).closest('button')) return;
  modelOpen.value = false;
  modelBtn.value?.focus();
}
/** 同「…」：收起、焦点回到模型按钮、拦下这次 Esc。 */
function closeModel(event: KeyboardEvent): void {
  if (!modelOpen.value) return;
  event.stopPropagation();
  modelOpen.value = false;
  modelBtn.value?.focus();
}
onMounted(() => { if (typeof window !== 'undefined') window.addEventListener('pointerdown', dismissPops); });
onBeforeUnmount(() => { if (typeof window !== 'undefined') window.removeEventListener('pointerdown', dismissPops); });

// ---- V6 附件：粘贴 / 拖拽 /「+」菜单的「添加文件或照片」三条入口，什么文件都收 ----
const fileEl = ref<HTMLInputElement | null>(null);
const attErr = ref('');

interface AttachBridge {
  saveAttachment?: (sessionId: string, dataUrl: string) => Promise<string>;
  saveAttachmentFile: (sessionId: string, fileName: string, bytes: Uint8Array) => Promise<string>;
}
const bridge = (): AttachBridge | undefined => (window as unknown as { deskminis?: AttachBridge }).deskminis;

/** 待发条上文件小条写的名字：原文件名，没有的（从排队里取回的图片）写落盘的名字。 */
function attName(path: string): string {
  return chat.attachmentNames[path] ?? path.split('/').pop() ?? path;
}
async function saveFiles(files: File[]): Promise<void> {
  if (!files.length) return;
  attErr.value = '';
  if (!chat.activeId) {
    // 附件挂在会话目录下：先确保有会话。建不出来就明说（此前是 unhandled rejection）
    // W2b-4：按欢迎页的选择建——直接建无助手会话的话，已选的助手在这里被静默作废
    try { await chat.ensureSession(); }
    catch (e) { attErr.value = `新建会话失败：${e instanceof Error ? e.message : String(e)}`; return; }
  }
  const id = chat.activeId;
  const b = bridge();
  if (!id || typeof b?.saveAttachment !== 'function') { attErr.value = '这个环境不支持附件'; return; }
  for (const f of files) {
    try {
      if (isImageMime(f.type)) {
        // 能当图片发的四种：入库前降采样，超 1568px 长边的先缩再传（gif / 边界内原字节直传，见 lib/attach/downsample）
        const dataUrl = await downsampleImageFile(f);
        atts.value.push({ path: await b.saveAttachment(id, dataUrl), dataUrl });
      } else {
        // 别的文件原样落盘，模型按路径自己读。先看大小再读：超限的不必整份读进内存
        if (f.size > ATTACHMENT_FILE_MAX_BYTES) throw new Error(`超过 ${ATTACHMENT_FILE_MAX_BYTES / 1024 / 1024} MB 上限`);
        const path = await b.saveAttachmentFile(id, f.name, new Uint8Array(await f.arrayBuffer()));
        chat.attachmentNames[path] = f.name;
        atts.value.push({ path, dataUrl: '' });
      }
    } catch (e) {
      attErr.value = `${f.name ? `「${f.name}」` : '附件'}没有放进来：${e instanceof Error ? e.message : String(e)}`;
    }
  }
}
function onPaste(e: ClipboardEvent): void {
  const files = Array.from(e.clipboardData?.files ?? []);
  if (!files.length) return;      // 剪贴板里没有文件：让默认的文本粘贴照常发生
  e.preventDefault();
  void saveFiles(files);
}
function onDrop(e: DragEvent): void {
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (!files.length) return;
  e.preventDefault();
  void saveFiles(files);
}
function onPick(e: Event): void {
  const el = e.target as HTMLInputElement;
  void saveFiles(Array.from(el.files ?? []));
  el.value = '';                  // 清空以允许连续选同一个文件
}
function dropAtt(i: number): void { atts.value.splice(i, 1); }

async function send(requestedMode?: InputMode): Promise<void> {
  const t = text.value.trim();
  const paths = atts.value.map(a => a.path);
  // 只有附件没有文字也算一条消息
  if ((!t && !paths.length) || sending.value) return;
  if (chat.running && !chat.inputsOn) return;
  const mode: InputMode | undefined = requestedMode ?? (chat.running ? (paths.length ? 'queue' : 'steer') : hasInbox.value ? 'queue' : undefined);
  if (mode === 'steer' && !canSteer.value) return;
  sending.value = true;
  try {
    if (!chat.activeId) {
      // 建不出会话就明说，草稿留在框里；此前这里是 unhandled rejection——「按了没反应」
      try {
        if (chat.welcomeAssistantId) await chat.newSessionWithAssistant(chat.welcomeAssistantId);
        else await chat.newSession();
      } catch (e) {
        chat.lastError = `新建会话失败：${e instanceof Error ? e.message : String(e)}`;
        return;
      }
    } else if (!chat.running && !hasInbox.value) {
      // W2b-4：已有会话但还是空的（欢迎页）——欢迎页承诺「直接输入即以该预设开始」，发送前让会话的助手与选择对齐：
      // 选了没绑的就套用，改选了就替换，取消了选择就解绑。放在寄存草稿之前：套用失败时文字还在框里，原样留给用户
      const want = assistantToApply(applyStateOf(chat));
      if (want !== null) {
        try { await chat.applyAssistantToSession(chat.activeId, want); }
        catch (e) {
          chat.lastError = `套用助手失败：${e instanceof Error ? e.message : String(e)}`;
          return;
        }
      }
    }
    // 草稿只交回发它的那个会话：见 chat.send 之后那行
    const sid = chat.activeId;
    // 清空之前先寄存：chat.send 若被同步拒绝（未配置模型等），草稿要还给用户——见 store draft 注释
    chat.draft = { text: text.value, attachments: atts.value };
    text.value = '';
    histCursor.value = -1;
    atQuery.value = null;
    atts.value = [];
    attErr.value = '';
    if (mode) await chat.sendInput(mode, t, paths);
    else await chat.send(t, paths.length ? paths : undefined);
    // 等待期间换了会话（W1b-4：先切到 B 再删 A 或停掉 A，A 的 prompt 要等 MCP 连接超时才被拒）：
    // store 已把这次拒绝丢掉，这里也丢掉草稿——会话视图换会话不重建输入卡，交回的话 A 的话会塞进 B 的输入框。
    // 丢的是被删或被停掉的那条；只停不删时用户回到 A 要重敲，是有意的取舍
    if (chat.activeId !== sid) chat.draft = null;
    else if (chat.lastError) takeDraft(); else chat.draft = null;
  } finally {
    // 闸必须在这里放：任一 await 抛错后不放，输入卡就永久失能
    sending.value = false;
  }
}

/** 取回被拒的草稿：框空则原样放回，框里已有新字则草稿在前、新字在后——不吞任何一方。 */
function takeDraft(): void {
  const d = chat.draft;
  if (!chat.lastError || !d) return;
  chat.draft = null;
  const cur = text.value.trim() ? text.value : '';
  text.value = cur ? `${d.text.replace(/\s+$/, '')}\n${cur}` : d.text;
  if (d.attachments.length) atts.value = [...d.attachments, ...atts.value];
  void nextTick(() => field.value?.focus());
}
// 上一个实例被拒回的草稿：欢迎页换成会话页再换回来时，新建的这个实例靠这行拿回（见 store draft 注释）
takeDraft();
function restoreInputDraft(index: number): void {
  const sid = chat.activeId, drafts = chat.failedInputDrafts[sid] ?? [], draft = drafts[index];
  if (!draft) return;
  chat.inputRetryBySession = {...chat.inputRetryBySession,[sid]:draft};
  text.value = text.value.trim() ? draft.text + '\n' + text.value : draft.text;
  atts.value = [...draft.attachments?.map(path => ({path,dataUrl:''})) ?? [], ...atts.value];
  chat.failedInputDrafts = {...chat.failedInputDrafts,[sid]:drafts.filter((_,i)=>i!==index)};
  void nextTick(() => field.value?.focus());
}
// W2a-6「新建会话接力」的草稿：新会话是空的，欢迎页的输入卡随之新挂载，在这里取（见 store relayDraft 注释）
takeRelay();

/** V9 引用：追加不覆盖——用户已敲的草稿排在引用块前面。 */
function quote(block: string): void {
  text.value = text.value.trim() ? `${text.value.replace(/\s+$/, '')}\n\n${block}` : block;
  void nextTick(() => field.value?.focus());
}

/** W2a-6 取接力草稿：只取指向当前会话的，取完即清；框里已有字时接力文本在前、原有的字在后，不吞任何一方。
 *  只在 setup 时调、不用 watch：open() 换会话的 await 期间旧会话页的输入卡还挂着，watch 会让它先把草稿抢走，
 *  随后它被欢迎页替换卸载，草稿就丢了。只预填不发送——接力文本要由用户过目、可改，再自己按 Enter。 */
function takeRelay(): void {
  const r = chat.relayDraft;
  if (!r || r.sessionId !== chat.activeId) return;
  chat.relayDraft = null;
  const cur = text.value.trim() ? text.value : '';
  text.value = cur ? `${r.text.replace(/\s+$/, '')}\n\n${cur}` : r.text;
  void nextTick(() => field.value?.focus());
}

defineExpose({
  focus: () => field.value?.focus(),
  fill: (t: string) => { text.value = t; void nextTick(() => field.value?.focus()); },
  quote,
});
</script>

<template>
  <div class="wrap" :class="props.variant">
    <InputQueue v-if="chat.inputsOn && chat.activeId" @restore="restoreInputDraft" />
    <!-- 浮层都从输入区顶边向上弹：输入区与 StageChat 的 dockbox 都不设 overflow，浮层才出得去 -->
    <div v-if="slashOpen" ref="slashBox" class="menu">
      <button
        v-for="(s, i) in slashItems" :key="s.id" type="button"
        class="mitem" :class="{ on: i === menuIndex }"
        @mousedown.prevent="pickSlash(s.name)" @mouseenter="menuIndex = i"
      >
        <UiIcon name="book" :size="15" />
        <span class="mname">/{{ s.name }}</span>
        <span class="mdesc">{{ s.description }}</span>
      </button>
    </div>
    <div v-else-if="atOpen" class="menu">
      <button
        v-for="(p, i) in atItems" :key="p" type="button"
        class="mitem" :class="{ on: i === menuIndex }"
        @mousedown.prevent="pickAt(p)" @mouseenter="menuIndex = i"
      >
        <UiIcon name="file" :size="15" />
        <span class="mpath">{{ p }}</span>
      </button>
      <div v-if="atTruncated" class="mtail">工作区文件过多，仅收录前 500 项</div>
    </div>

    <div v-if="atts.length" class="atts">
      <span v-for="(a, i) in atts" :key="a.path" class="att" :class="{ file: !a.dataUrl }">
        <img v-if="a.dataUrl" :src="a.dataUrl" alt="" />
        <template v-else><UiIcon name="file" :size="15" /><span class="aname" :title="attName(a.path)">{{ attName(a.path) }}</span></template>
        <button type="button" class="ax" title="去掉这个附件" :aria-label="'去掉附件 ' + attName(a.path)" @click="dropAtt(i)"><UiIcon name="x" :size="11" /></button>
      </span>
    </div>
    <p v-if="attErr" class="cerr t-aux">{{ attErr }}</p>
    <p v-if="cardError" class="cerr t-aux">{{ cardError }}</p>
    <p v-if="permError" class="cerr t-aux" role="alert">{{ permError }}</p>

    <div class="row">
      <span ref="plusBox" class="plus" @keydown.esc="closePlus">
        <button ref="plusBtn" class="tb" type="button" aria-haspopup="true" :aria-expanded="plusOpen" aria-label="添加：文件或照片、斜杠命令、本地文件夹" title="添加" @click="plusOpen = !plusOpen">
          <UiIcon name="plus" :size="16" />
        </button>
        <div v-if="plusOpen" class="plus-menu">
          <button class="pi" type="button" title="添加文件或照片（也可以直接粘贴或拖进输入框）" @click="pickFiles">
            <UiIcon name="paperclip" :size="16" /><span>添加文件或照片</span>
          </button>
          <button class="pi" type="button" :disabled="!chat.skills.length" title="挑一个技能，用「/技能名」开头发出去（也可以直接在输入框里打 /）" @click="openSlash">
            <UiIcon name="slash" :size="16" /><span>斜杠命令</span><span v-if="!chat.skills.length" class="pnote">还没有技能</span>
          </button>
          <button class="pi" type="button" :aria-expanded="wsOpen" @click="wsOpen = !wsOpen">
            <UiIcon name="folder" :size="16" /><span>在本地文件夹中工作</span><UiIcon class="pchev" :name="wsOpen ? 'chevronDown' : 'chevronRight'" :size="14" />
          </button>
          <template v-if="wsOpen">
            <p v-if="chat.activeId" class="pcur" :title="chat.workspaceRoot">当前：{{ wsLabel }}</p>
            <button class="pi sub" type="button" @click="pickWorkspace">选择文件夹…</button>
            <button v-if="chat.activeId && !chat.workspaceIsDefault" class="pi sub" type="button" @click="resetWorkspace">恢复默认（会话沙箱）</button>
          </template>
        </div>
      </span>
      <textarea
        ref="field" v-model="text" class="field" :rows="rowsFor(text)" :placeholder="placeholder"
        @paste="onPaste" @drop="onDrop" @dragover.prevent
        @keydown.enter.exact="onEnter($event)"
        @keydown.ctrl.enter.exact="onQueueKey($event)"
        @keydown.up="onNav(-1, $event)"
        @keydown.down="onNav(1, $event)"
        @keydown.tab="onTab"
        @keydown.esc="closeMenus"
        @input="syncAt" @click="syncAt" @keyup="syncAt"
      ></textarea>

      <div class="tools">
        <!-- 模型与权限档常驻：用户随时看得见「谁在跑、能做多狠」。完整交代在 title 里。
             新会话页上模型名是按钮，点开默认模型菜单；会话页上只读 -->
        <span v-if="props.variant === 'hero'" ref="modelBox" class="model-pick" @keydown.esc="closeModel">
          <button ref="modelBtn" class="cap model pick" type="button" :class="{ bad: modelView.missing }" aria-haspopup="true" :aria-expanded="modelOpen" :title="heroModelText + '；' + modelView.title" :aria-label="heroModelText + '；' + modelView.title" @click="modelOpen = !modelOpen"><span>{{ heroModelText }}</span></button>
          <div v-if="modelOpen" class="model-menu" @click="onModelClick">
            <!-- 按钮上写的是绑定的那个模型，菜单改的却是默认模型：不说明的话，用户会以为换了默认就换了这次用的。
                 绑定可能是选中的助手带来的，也可能是这个空会话自己的（左栏会话菜单里绑的、接力时抄来的），两样都提：
                 只说「选中的助手」的话，一个助手都没选时这句就是假的 -->
            <p v-if="modelView.kind !== 'default'" class="mnote">这个会话或选中的助手绑定了自己的模型；下面改的是默认模型，对它不起作用。</p>
            <ModelBar @manage="emit('manage')" />
          </div>
        </span>
        <span v-else class="cap model" role="img" :class="{ bad: modelView.missing }" :title="modelView.label + '；' + modelView.title" :aria-label="modelView.label + '；' + modelView.title"><UiIcon class="cap-ic" :name="modelView.missing ? 'alert' : modelView.kind === 'group' ? 'link' : 'robot'" :size="16" /><span class="pill-text">{{ modelView.label }}</span></span>
        <!-- 看得见的是一段文字（窄时是盾牌图标），下拉框透明地盖在上面：下拉框自己的宽度按最长的选项算，
             直接露出来会在「每次确认」后面空出一截 -->
        <span ref="permControl" class="perm-control">
          <UiIcon class="perm-icon" name="shield" :size="16" />
          <select class="perm-select" :value="permChoice" :disabled="permBusy" :title="`权限档：${permLabel}`" aria-label="权限档" @change="changePerm" @keydown.esc="cancelFull">
            <option v-for="(label, tier) in PERM_TEXT" :key="tier" :value="tier">{{ label }}</option>
          </select>
          <span class="perm-label" aria-hidden="true">{{ permLabel }}</span>
        </span>

        <span ref="moreBox" class="more" @keydown.esc="closeMore">
          <button ref="moreBtn" class="tb" type="button" :aria-expanded="moreOpen" aria-label="更多：引用文件、思考档位等" title="更多" @click="moreOpen = !moreOpen">
            <UiIcon name="dots" :size="16" />
          </button>
          <!-- 收起只是藏起来：里面的下拉框与按钮不随开合重建 -->
          <div v-show="moreOpen" class="more-menu" @click="onMoreClick">
            <button class="tb" type="button" title="引用工作区文件：在输入框里打 @" @click="() => { text += (text && !text.endsWith(' ') ? ' @' : '@'); field?.focus(); syncAt(); }">
              <UiIcon name="at" :size="16" /><span>引用文件</span>
            </button>
            <!-- Y2 MCP：只在有会话且存在已启用 server 时出现，点开逐台禁用 -->
            <button
              v-if="mcpPillVisible" class="mcpbtn" type="button"
              :aria-expanded="mcpOpen" :title="mcpLabel + '；本会话可用的 MCP 服务器：点开可逐台禁用'" :aria-label="mcpLabel + '；本会话可用的 MCP 服务器：点开可逐台禁用'" @click="mcpOpen = !mcpOpen"
            >
              <UiIcon name="puzzle" :size="16" /><span>{{ mcpLabel }}</span>
            </button>
            <span class="think">
              <UiIcon name="sliders" :size="16" />
              <select class="thinking-select" :value="chat.thinkingLevel" :disabled="thinkingDisabled" :title="thinkingReason + (thinkingFallback ? '；' + thinkingFallback : '')" aria-label="思考档位" @change="changeThinking">
                <option v-for="level in THINKING_LEVELS" :key="level.value" :value="level.value" :disabled="!!thinkingOptionReason(level.value)" :title="thinkingOptionReason(level.value)">{{ thinkingDisabled ? '思考：' + thinkingShort : '思考：' + level.label }}</option>
              </select>
              <span v-if="thinkingFallback" class="thinking-note t-aux" :title="thinkingReason">{{ thinkingFallback }}</span>
            </span>
            <button v-if="chat.running && chat.inputsOn" class="tb" type="button" :disabled="!canSteer" title="补充指示：等下一次安全边界进入本轮" @click="send('steer')">
              <UiIcon name="send" :size="16" /><span>补充指示</span>
            </button>
            <button v-if="chat.inputsOn" class="tb" type="button" :disabled="!canSend" title="排队：当前运行结束后启动新一轮（Ctrl+Enter）" @click="send('queue')">
              <UiIcon name="clock" :size="16" /><span>排队</span>
            </button>
          </div>
          <!-- Y2 MCP 面板：逐台勾「本会话禁用」。放在 moreBox 里：在里面按 Esc、点里面都按「…」这一组算。
               tabindex：点到底下那句说明时焦点留在面板上，不掉到 body——掉出去 Esc 就按不到这一组了 -->
          <div v-if="mcpOpen" class="mcpanel" tabindex="-1">
            <label v-for="s in enabledMcpServers" :key="s.name" class="mrow">
              <input type="checkbox" :checked="sessionMcpDisabled.includes(s.name)" @change="toggleSessionMcp(s.name)" />
              <span class="mname">{{ s.name }}</span>
              <span class="mstat">{{ mcpStatusText(s.name) }}</span>
              <span>本会话禁用</span>
            </label>
            <p class="mnote">勾上的这台在本会话不再提供工具，下一回合生效；全局启停在 设置 → MCP。</p>
          </div>
        </span>
        <input ref="fileEl" class="hidden" type="file" multiple @change="onPick" />

        <button v-if="!chat.running || draftReady" class="go" type="button" :disabled="!canSend || steerBlocked" :title="goTitle" :aria-label="goLabel" @click="send()">
          <UiIcon name="send" :size="16" />
        </button>
        <button v-if="chat.running" class="go stop" type="button" title="停止" aria-label="停止" @click="chat.cancel()">
          <UiIcon name="stop" :size="16" />
        </button>

        <div v-if="fullConfirm" ref="permConfirm" class="perm-confirm" @keydown.esc="cancelFull">
          <p>完全访问下 agent 会直接改文件、跑命令，不再逐条问你。</p>
          <button type="button" class="f-btn danger" @click="applyPerm('full')">开启完全访问</button>
          <button type="button" class="f-btn" @click="cancelFull">取消</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 根是浮层的定位框，也是按自身宽度收拢控件的容器 */
.wrap { position: relative; container-type: inline-size; display: flex; flex-direction: column; width: 100%; }
/* chat：一条色带，顶上一条发丝线和上面的批准条（或对话面板）分开 */
.wrap.chat { background: var(--c-dock); box-shadow: inset 0 1px 0 var(--c-line); }
/* 输入框掐掉了全局焦点环（文字框聚焦就画环太吵）：焦点在输入区里时顶线加深一档 */
.wrap.chat:focus-within { box-shadow: inset 0 1px 0 var(--c-line-2); }
/* hero：底色、圆角、落影都归页面那块玻璃卡；这里只管卡里的留白 */
.wrap.hero { padding: 18px var(--sp-3) var(--sp-3) var(--sp-6); gap: var(--sp-2); }
.wrap.hero > .input-inbox { padding: 0; }

/* 「+」放在面板左边那段留白里：留白够宽时输入的字仍然对齐上面对话的正文，不够宽（中、窄两档）就贴着左边，字跟着右移 */
.row { display: flex; align-items: flex-end; gap: 6px; padding: 0 var(--sp-3) 0 max(var(--sp-2), calc(var(--pad-pane) - var(--h-ctl) - 6px)); }
/* 新会话页：输入框独占上面一行，下面一行左边是「+」、右边是别的控件。「+」在模板里排在输入框前面（Tab 的顺序），位置靠下面几条的行列号 */
.hero .row { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: var(--sp-2); padding: 0; }

/* 单行时与右侧控件同高居中；多行时控件留在最后一行旁边。宽度先尽着右侧控件，模型名尽量不被截断 */
.field {
  flex: 1 1 0; min-width: 96px; resize: none; outline: none; background: none;
  padding: calc((var(--h-round) + var(--sp-4) - var(--t-body-lh)) / 2) 0;
  color: var(--c-ink); font-family: inherit;
  font-size: var(--t-body-size); line-height: var(--t-body-lh);
  max-height: 200px; overflow-y: auto;
}
/* 占位字不折行：窄的时候输入框只有一百多宽，折下去的半行会从底边露出一截 */
.field::placeholder { color: var(--c-ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 新会话页的输入框照定稿：字和对话正文一样大（16），行高 26，空着时留三行 */
.hero .field {
  grid-area: 1 / 1 / 2 / -1; padding: 0 var(--sp-3) 0 0; min-height: 78px; max-height: 240px;
  font-size: var(--t-chat-size); line-height: 26px;
}

.tools {
  position: relative; flex: 0 1 auto; min-width: 0;
  display: flex; align-items: center; gap: 6px;
  min-height: calc(var(--h-round) + var(--sp-4));
}
.hero .tools { grid-area: 2 / 2; justify-content: flex-end; min-height: var(--h-round); }

/* 模型与权限档：安静的文字，模型名用等宽 */
.cap, .perm-label {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 1 auto; min-width: 0; max-width: 220px;
  height: var(--h-ctl); padding: 0 var(--sp-2); border-radius: var(--r-s);
  color: var(--c-ink-2); font-size: var(--t-aux-size); white-space: nowrap;
}
.cap > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model { font-family: var(--f-mono); }
.cap-ic, .perm-icon { display: none; }
/* 新会话页：模型名是按钮，默认模型菜单挂在这一格上。这一格和工具行等高，菜单才和「…」菜单弹在同一条线上 */
.model-pick { position: relative; display: inline-flex; align-self: stretch; align-items: center; flex: 0 1 auto; min-width: 0; }
.pick:hover, .pick[aria-expanded="true"] { background: var(--c-bg-1); color: var(--c-ink); }
/* Z5：绑定对象已删——发送会报错，模型名必须变色，不能照常显示。写在按钮的悬停态之后：悬停时也不变回墨色。
   会话页窄到只剩图标时光变色认不出来，图标本身换成警示形（模板里 modelView.missing 那一支） */
.cap.bad { color: var(--c-warn); font-weight: var(--w-md); }
.perm-control { position: relative; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
.perm-select {
  position: absolute; inset: 0; width: 100%; border-radius: var(--r-s);
  appearance: none; -webkit-appearance: none; background: none; color: transparent; cursor: pointer;
}
.perm-select option { color: var(--c-ink); }
.perm-select:disabled { cursor: default; }
.perm-select:hover ~ .perm-label { background: var(--c-bg-1); color: var(--c-ink); }
.perm-select:disabled ~ .perm-label { opacity: .45; background: none; }

/* 「+」、「…」与圆形按钮。「+」那一格和右边的工具行等高，单行时居中、多行时留在最后一行旁边 */
.plus { position: relative; display: inline-flex; align-items: center; flex: 0 0 auto; min-height: calc(var(--h-round) + var(--sp-4)); }
/* 新会话页：图标的左缘对齐输入的字 */
.hero .plus { grid-area: 2 / 1; min-height: var(--h-round); margin-left: calc((16px - var(--h-ctl)) / 2); }
.more { display: inline-flex; flex: 0 0 auto; }
.tb {
  width: var(--h-ctl); height: var(--h-ctl); flex: 0 0 auto; padding: 0; border-radius: var(--r-s);
  display: inline-flex; align-items: center; justify-content: center; color: var(--c-ink-2);
}
.tb:hover, .tb[aria-expanded="true"] { background: var(--c-bg-1); color: var(--c-ink); }
.go {
  width: var(--h-round); height: var(--h-round); flex: 0 0 auto; padding: 0; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--c-brand); color: var(--c-brand-ink);
}
.go:hover { filter: brightness(1.12); }
.go:disabled { opacity: .45; cursor: default; filter: none; }
.go.stop { background: var(--c-bg-2); color: var(--c-ink); }
.go.stop:hover { background: var(--c-bg-3); filter: none; }

/* ---- 浮层：一种样子，从输入行向上弹 ---- */
.menu, .plus-menu, .more-menu, .model-menu, .perm-confirm, .mcpanel {
  position: absolute; bottom: calc(100% + var(--sp-2)); z-index: 20;
  padding: var(--sp-1); border-radius: var(--r-m);
  background: var(--c-bg); box-shadow: var(--sh-pop);
}
/* 斜杠与 @ 菜单和正文左缘对齐 */
.menu {
  left: calc(var(--pad-pane) - var(--sp-3)); width: min(560px, 100% - var(--pad-pane));
  display: flex; flex-direction: column; gap: 1px; max-height: 280px; overflow-y: auto;
}
.hero .menu { left: var(--sp-3); width: min(560px, 100% - var(--sp-3) * 2); }
/* 「+」菜单挂在按钮上，左缘对齐，向右展开 */
.plus-menu { left: 0; width: max-content; min-width: 220px; max-width: min(320px, 100cqw - var(--sp-3) * 2); display: flex; flex-direction: column; }
/* 挂在控件那一侧，右缘对齐圆形按钮 */
.more-menu, .perm-confirm, .mcpanel { right: 0; width: max-content; max-width: min(400px, 100cqw - var(--sp-3) * 2); }
/* 默认模型菜单：右缘对齐模型按钮，向左展开；行的样子归 ModelBar。按钮右边还排着权限档、「…」和发送键
   （触屏上最宽约 182px），宽度让出这一截，左缘才不会伸到卡片外面。模型配得多了在菜单里滚 */
.model-menu {
  right: 0; width: max-content; min-width: 200px; max-width: min(400px, 100cqw - 190px);
  max-height: 280px; overflow-y: auto;
}
/* 说明不参与撑宽菜单：宽度跟着下面的模型名走，放不下就折行 */
.model-menu .mnote { width: 0; min-width: 100%; }

.mitem {
  display: flex; align-items: center; gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3); border-radius: var(--r-s);
  color: var(--c-ink); text-align: left; font-size: var(--t-item-size);
}
.mitem.on { background: var(--c-bg-2); }
.mitem :deep(svg) { color: var(--c-ink-3); flex: 0 0 auto; }
.mname { font-weight: var(--w-md); flex: 0 0 auto; }
.mdesc { min-width: 0; color: var(--c-ink-3); font-size: var(--t-aux-size); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mpath { min-width: 0; font-family: var(--f-mono); font-size: var(--t-aux-size); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mtail { padding: var(--sp-1) var(--sp-3); font-size: var(--t-aux-size); color: var(--c-ink-3); }

.more-menu { display: flex; flex-direction: column; min-width: 200px; }
.more-menu .tb, .more-menu .mcpbtn, .pi {
  display: flex; align-items: center; gap: 10px; justify-content: flex-start;
  width: 100%; height: var(--h-row); padding: 0 var(--sp-3); border-radius: var(--r-s);
  color: var(--c-ink); font-size: var(--t-body-size); text-align: left; white-space: nowrap;
}
.more-menu .tb:hover, .more-menu .mcpbtn:hover, .pi:hover { background: var(--c-bg-2); }
.more-menu .tb:disabled, .pi:disabled { opacity: .45; cursor: default; background: none; }
.more-menu :deep(svg), .plus-menu :deep(svg) { flex: 0 0 auto; color: var(--c-ink-2); }
/* 「+」菜单里靠右的东西：展开箭头、「还没有技能」。展开的那几行缩进到和上面的字对齐（左留白 12 + 图标 16 + 间距 10） */
.pchev, .pnote { margin-left: auto; }
.pnote { padding-left: var(--sp-4); font-size: var(--t-aux-size); }
.pi.sub, .pcur { padding-left: 38px; }
.pcur { padding-right: var(--sp-3); font-size: var(--t-aux-size); line-height: var(--h-mini); color: var(--c-ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 思考档位：整行就是下拉框，图标垫在它下面 */
.think { position: relative; display: flex; align-items: center; height: var(--h-row); }
.think > :deep(svg) { position: absolute; left: var(--sp-3); top: 50%; transform: translateY(-50%); pointer-events: none; }
.thinking-select {
  flex: 1; align-self: stretch; min-width: 0; padding: 0 var(--sp-3) 0 38px; border-radius: var(--r-s);
  appearance: none; -webkit-appearance: none; background: none; cursor: pointer;
  font-family: inherit; font-size: var(--t-body-size); color: var(--c-ink);
}
.thinking-select:hover { background: var(--c-bg-2); }
.thinking-select:disabled { opacity: .45; cursor: default; background: none; }
.thinking-note { flex: 0 0 auto; padding-right: var(--sp-3); white-space: nowrap; color: var(--c-ink-2); }

.perm-confirm { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2); padding: var(--sp-3); }
.perm-confirm p { flex-basis: 100%; font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink); }

.mcpanel { display: flex; flex-direction: column; gap: 1px; }
.mrow {
  display: flex; align-items: center; gap: var(--sp-3);
  height: var(--h-row); padding: 0 var(--sp-3); border-radius: var(--r-s); cursor: pointer;
  font-size: var(--t-item-size); color: var(--c-ink-2);
}
.mrow:hover { background: var(--c-bg-2); }
.mrow .mname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-ink); }
.mstat { color: var(--c-ink-3); font-size: var(--t-aux-size); }
.mnote { padding: var(--sp-1) var(--sp-3) var(--sp-2); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); }

/* ---- V6 附件缩略条与卡内错误行 ---- */
.atts { display: flex; align-items: center; gap: var(--sp-3); flex-wrap: wrap; }
.att { position: relative; width: 56px; height: 56px; flex: 0 0 auto; }
.att img { width: 100%; height: 100%; object-fit: cover; border-radius: var(--r-s); display: block; }
/* 没有缩略图的附件（图片以外的文件）：一枚写着文件名的小条 */
.att.file {
  width: auto; max-width: 240px; height: var(--h-field); display: inline-flex; align-items: center; gap: var(--sp-2);
  padding: 0 var(--sp-3); border-radius: var(--r-s); background: var(--c-bg-2); color: var(--c-ink); font-size: var(--t-item-size);
}
.att.file > :deep(svg) { flex: 0 0 auto; color: var(--c-ink-2); }
.aname { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ax {
  position: absolute; top: -5px; right: -5px; width: 18px; height: 18px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center; padding: 0;
  background: var(--c-ink); color: var(--c-bg);
}
/* 附件失败 / 首条消息被拒（hero 态）/ 权限档没切成 共用 */
.cerr { color: var(--c-err); }
.chat .atts, .chat .cerr { padding: var(--sp-3) var(--sp-3) 0 var(--pad-pane); }
.hidden { display: none; }

/* 窄（360 宽的窗口、分栏里的对话列）：会话页的输入框和控件挤在同一行，模型与权限档各收成一枚图标，
   当前值写在 title 与读屏文字里。新会话页的控件自己占一行，写得下字就不收：模型名是默认模型菜单
   唯一的入口，没配模型时「未配置模型」这几个字也只在这里；名字太长就省略 */
@container (max-width: 460px) {
  .chat .cap > .pill-text {
    position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip-path: inset(50%); white-space: nowrap;
  }
  .chat .cap-ic { display: block; flex: 0 0 auto; }
  .chat .model { flex: 0 0 auto; width: var(--h-ctl); padding: 0; }
  .chat .perm-control { width: var(--h-ctl); height: var(--h-ctl); }
  .chat .perm-label { display: none; }
  .chat .perm-icon { display: block; color: var(--c-ink-2); }
  .chat .perm-select:hover { background: var(--c-bg-1); }
  /* 触屏上每个控件 44 宽，多了「+」之后 360 的窗口一行放不下：输入框的最小宽度让出一截 */
  .chat .field { min-width: 64px; }
  /* 新会话页窄到这一档，模型按钮左边留给菜单的不到 270，稍长的模型名就要截断：
     菜单改挂在整行控件上，和「…」菜单同位、同样的宽度上限 */
  .model-pick { position: static; }
  .model-menu { max-width: calc(100cqw - var(--sp-3) * 2); }
}
</style>
