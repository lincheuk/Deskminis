<script setup lang="ts">
/** T 波：会话视图（设计稿 §3）。回合之间靠间距分隔而非分隔线，没有气泡：
 *  用户消息是左对齐的一行粗体加时间，助手输出**文档式**正文，工具调用收进 StepGroup。
 *  做完的回合只露出结论：结论之前的过程收在一行「已完成 · 用时 X」下面，点开才看（Veron 12-01：过程不要全部丢出来占用对话）。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { createHistoryMarkdownCache } from '../lib/markdown/history-cache';
import { holdTextAnchor } from '../lib/scroll-anchor';
import { turnMarkdown } from '../lib/turn-text';
import { formatDuration } from '../lib/time/duration';
import { fmtHHMM } from '../lib/time/hhmm';
import { permsOf, waitingElsewhere } from '../lib/perm/scope';
import { buildTurns, type Turn as TurnOf } from '../lib/steps/turns';
import { countsText, processStatuses, splitTurn, turnEndText } from '../lib/steps/summary';
import { useLastTurnLive } from '../lib/steps/live';
import { agentState, type AgentCall } from '../lib/agents/collect';
import { ATTACHMENT_GUEST_PREFIX, ATTACHMENT_MODEL_HINT } from '@shared/attachments';
import { chipOf, CHIP_ACTION_TEXT, type AttachmentChip } from '../lib/attach/status';
import MarkdownView from '../components/MarkdownView.vue';
import Composer from './Composer.vue';
import StepGroup from './StepGroup.vue';
import PermCard from './PermCard.vue';
import AnnoLayer from './AnnoLayer.vue';
import EventNotes from './EventNotes.vue';
import ThinkBlock from './ThinkBlock.vue';
import UiIcon from './UiIcon.vue';
import LiveTurn from './LiveTurn.vue';
import LiveHead from './LiveHead.vue';
import AgentRow from './AgentRow.vue';
import TitleLine from './TitleLine.vue';

/** agent：分栏里正开着的子代理（agentKey），那一行要标出来。agent 事件：点了一行委派，交给外壳在分栏里打开它。 */
const props = withDefaults(defineProps<{ narrow?: boolean; agent?: string | null }>(), { narrow: false, agent: null });
const emit = defineEmits<{ (e: 'agent', key: string): void }>();
const chat = useChat();
/** 会话标题，画在对话列顶部、气泡上方（标题在气泡外面，Veron 12-01）。还没起名的会话与外壳的顶栏一样叫「新会话」。 */
const title = computed(() => chat.sessions.find(x => x.id === chat.activeId)?.title || '新会话');
const scroller = ref<HTMLElement | null>(null);
/** V9 注释层：手势与高亮都归它，StageChat 只负责把 mouseup 转过去 + 标好正文根。 */
const anno = ref<InstanceType<typeof AnnoLayer> | null>(null);
const composer = ref<InstanceType<typeof Composer> | null>(null);
function onQuote(text: string): void { composer.value?.quote(text); }

type Msg = (typeof chat.messages)[number];
type Turn = TurnOf<Msg>;

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';
function textOf(m: Msg): string {
  const p = Array.isArray(m.parts) ? m.parts.find((x: { type?: string }) => x?.type === 'text') : undefined;
  return typeof p?.value === 'string' ? p.value : '';
}
/** V6：消息里的附件（mediaRef part）。只取元数据渲染 chip——
 *  历史里不铺原图（一屏几张就把对话挤没了），要看点开预览。
 *  不渲染它的话，带图的那条消息在历史里会退化成一条空气泡。 */
function attsOf(m: Msg): { path: string; name: string }[] {
  if (!Array.isArray(m.parts)) return [];
  const out: { path: string; name: string }[] = [];
  for (const p of m.parts) {
    if (p?.type !== 'mediaRef' || !isRec(p.value)) continue;
    const rel = p.value.relativePath;
    if (typeof rel !== 'string' || !rel) continue;
    const name = typeof p.value.originalFileName === 'string' && p.value.originalFileName
      ? p.value.originalFileName : (rel.split('/').pop() ?? rel);
    out.push({ path: rel, name });
  }
  return out;
}
/** F11A：附件 chip 的同步状态。没有状态（旧引擎、还没取到）时 chip 与以前一样。 */
function chipFor(a: { path: string }): AttachmentChip { return chipOf(chat.attachmentViews[a.path]); }
function actionText(a: { path: string }): string { const act = chipFor(a).action; return act ? CHIP_ACTION_TEXT[act] : ''; }
/** 点开附件：文件在本机才开。有状态时走附件的 guest 路径（预览区据此读本机附件桶），没有状态沿用原来的相对路径。 */
function openAtt(a: { path: string }): void {
  const view = chat.attachmentViews[a.path];
  if (!view) { chat.pendingFilePreview = a.path; return; }
  if (!view.localAvailable) return;
  chat.pendingFilePreview = ATTACHMENT_GUEST_PREFIX + view.name;
}
/** chip 右侧的小按钮：取消，或重试（「下载」是对取消过的附件重新要，同一个动作）。 */
function actAtt(a: { path: string }): void {
  const view = chat.attachmentViews[a.path];
  const act = chipFor(a).action;
  if (!view || !act) return;
  if (act === 'cancel') void chat.cancelAttachment(view.name);
  else void chat.retryAttachment(view.name);
}
/** 这条消息里有没有本机还没有的附件。模型请求读的是本机文件，所以判据是 localAvailable，不是同步状态：
 *  文件在本机、只是这一份不同步（被改过、同名冲突）时，模型照常读得到，不提示。 */
function attsMissing(m: Msg): boolean {
  return attsOf(m).some(a => { const v = chat.attachmentViews[a.path]; return v !== undefined && !v.localAvailable; });
}

/** W2b-11a：最后一个回合是不是还可能在跑。是的话，它里面没有结果的工具只是「结果还没到」（pending），不是中断。
 *  判据（running，加上 running 落下、open() 还没把历史取回来的那一拍）连同理由在 lib/steps/live。
 *  W2b-11d 把它从这里挪过去：右栏「改动」清单（WorkspacePanel）要用同一份判定，不能两处各写一套。 */
const lastTurnLive = useLastTurnLive(chat);

/** 回合切分 + 助手块内把连续的工具调用聚成一个 StepGroup：切法在 lib/steps/turns（子代理面板切它自己的记录用同一个函数）。 */
const historyMarkdown = createHistoryMarkdownCache();
const turns = computed<Turn[]>(() => buildTurns(chat.messages, lastTurnLive.value, historyMarkdown));

/** 终点已包含本回合任何角色的最后一条消息。 */
function elapsed(t: Turn): string {
  const start = t.user?.createdAt;
  return typeof start === 'number' && typeof t.endedAt === 'number' ? formatDuration(t.endedAt - start) : '';
}

/** 收起的那一行：做完的回合里结论之前有过程才有（普通问答只有一段正文，没有这一行）。
 *  正在做的回合不收：它头上是 LiveHead 的「正在处理 · 已用 X」，做完后由这一行接过去，默认收起。
 *  hidden：收起时藏掉的块的下标——过程的块排在结论前面，就是前 hidden 块。 */
interface Fold { end: string; counts: string[]; hidden: number }
const folds = computed(() => {
  const out = new Map<string, Fold>();
  turns.value.forEach((t, i) => {
    if (lastTurnLive.value && i === turns.value.length - 1) return;
    const { process, conclusion } = splitTurn(t.blocks);
    if (!process.length) return;
    out.set(t.id, { end: turnEndText(process, conclusion, !!t.stopped), counts: countsText(processStatuses(process)).map(c => c.text), hidden: process.length });
  });
  return out;
});
/** 点开了哪些回合的过程。回合 id 是消息 id，换会话不会撞上，不用清。 */
const opened = ref(new Set<string>());
function toggleFold(id: string): void {
  const next = new Set(opened.value);
  if (!next.delete(id)) next.add(id);
  opened.value = next;
}
/** 点开、收起对话流里的东西（收起的那一行、步骤组、思考块，都是带 aria-expanded 的按钮）：点的那个按钮留在屏幕上原来的位置。
 *  展开的内容往下长，贴底跟随会把刚点的那一行顶出视口、下一下就点空，所以先停下跟随、摆回原位；
 *  摆好之后内容底部仍整个露在视口里（没有东西被挤到下面）才恢复跟随。挂在捕获阶段：要在按钮自己改状态之前量位置。
 *  摆位放在下一帧开头：nextTick 不行，点击事件的每个监听器之间都会清一次微任务，它会赶在按钮自己的处理器之前跑，量到的还是没展开的样子；
 *  下一帧开头 Vue 已经把展开画进 DOM，又赶在 ResizeObserver（它见到在跟随就贴底）之前。 */
function holdToggle(e: MouseEvent): void {
  const head = (e.target as HTMLElement | null)?.closest('button[aria-expanded]');
  const el = scroller.value;
  if (!head || !el) return;
  const before = head.getBoundingClientRect().top;
  const wasFollowing = following.value;
  following.value = false;
  requestAnimationFrame(() => {
    el.scrollTop += head.getBoundingClientRect().top - before;
    if (wasFollowing && el.scrollHeight - el.scrollTop - el.clientHeight < 1) following.value = true;
    else measureBackButton();
  });
}

// 整条回复复制：只在完整历史回合显示，同一时刻只给一个回合反馈。
const copiedTurn = ref<string | null>(null);
let copyTimer: ReturnType<typeof setTimeout> | undefined;
let copyRequest = 0;
async function copyTurn(t: Turn): Promise<void> {
  const request = ++copyRequest;
  try { await navigator.clipboard.writeText(turnMarkdown(t.blocks)); } catch { return; }
  if (request !== copyRequest) return;
  copiedTurn.value = t.id;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { copiedTurn.value = null; }, 1200);
}
onBeforeUnmount(() => { copyRequest++; if (copyTimer) clearTimeout(copyTimer); });

// ---- Y5：消息锚点导航轨（L3 立、T 波换壳丢，从旧 ChatView 搬回）：右缘竖点，点击滚到对应回合；不做拖拽刷 ----
const hasLive = computed(() => chat.running || !!chat.streamingText || !!chat.streamingThinking);
// ≥3 回合才有导航价值；欢迎态压根不渲染本组件，不必单独判
const railVisible = computed(() => turns.value.length >= 3);
function railTitle(t: Turn): string {
  return t.user ? (textOf(t.user).replace(/\s+/g, ' ').trim().slice(0, 24) || '（空消息）') : '助手回合';
}
/** querySelector 定位 + 平滑滚动；回合可能很高，块首对齐。 */
function jumpTurn(id: string): void {
  const target = scroller.value?.querySelector(`[data-turn-id="${id}"]`);
  if (!target) return;
  beginJump();
  target.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

/** W2b-2：权限卡按会话区分。这里只渲染当前会话自己的卡——以前渲染全部会话的，
 *  B 的回合卡在权限上，卡却出现在 A 的对话流里，在 A 里点「允许」放行的是 B 的操作。 */
const permsHere = computed(() => permsOf(chat.pendingPerms, chat.activeId));
/** 其余在等批准的会话（最早在等的排第一）。它们的卡不在这里渲染，得有句话告诉用户：
 *  NavRail 收起、或打开预览变成图标条时看不到行上的「等你批准」，没人去批的话那张卡 90 秒后会被自动拒绝。 */
const elsewhere = computed(() => waitingElsewhere(chat.pendingPerms, chat.activeId));

/** 这个会话里有卡在等的子代理（卡上的 agent.key）。 */
const waitingAgents = computed(() => new Set(permsHere.value.map(p => p.agent?.key)));
function agentRowState(call: AgentCall) {
  return agentState(call, chat.agentNow[call.key], waitingAgents.value.has(call.key));
}
/** 点提示切到最早在等的那个会话：它的卡离超时最近。 */
function openWaiting(): void {
  const id = elsewhere.value[0];
  if (id) void chat.open(id);
}

// N05b：程序贴底的 scroll 到达时，内容可能又长了超过 120px；不能把它当作用户上翻。
const following = ref(true);
const FOLLOW_NEAR_PX = 120;
const USER_SCROLL_MS = 600;
const bottomAnchor = ref<HTMLElement | null>(null);
const awayFromBottom = ref(false);
const backVisible = computed(() => !following.value && awayFromBottom.value);
let intentUntil = 0, intentDirection = 0;
let scrollbarDragging = false, previousTop = 0, touchY = 0;
let bottomObserver: IntersectionObserver | undefined;
let removeScrollListeners: (() => void) | undefined;
function measureBackButton(): void {
  const el = scroller.value;
  if (el) awayFromBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight > FOLLOW_NEAR_PX;
}
function userScroll(direction: number): void {
  intentDirection = direction;
  intentUntil = performance.now() + USER_SCROLL_MS;
  if (direction < 0) { following.value = false; measureBackButton(); }
}
function onWheel(e: WheelEvent): void {
  if (e.deltaY) userScroll(e.deltaY < 0 ? -1 : 1);
}
function onScrollKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
  if ((e.target as HTMLElement | null)?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')) return;
  if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) userScroll(-1);
  if (['PageDown', 'ArrowDown', 'End'].includes(e.key)) userScroll(1);
}
function onScrollPointer(e: PointerEvent): void {
  const el = scroller.value;
  if (!el || e.button !== 0 || e.target !== el) return;
  const right = el.getBoundingClientRect().right;
  if (e.clientX < right - (el.offsetWidth - el.clientWidth || 16)) return;
  scrollbarDragging = true;
  previousTop = el.scrollTop;
  userScroll(0);
}
function endScrollPointer(): void {
  if (!scrollbarDragging) return;
  scrollbarDragging = false;
  intentUntil = performance.now() + USER_SCROLL_MS;
}
function onTouchStart(e: TouchEvent): void { touchY = e.touches[0]?.clientY ?? 0; }
function onTouchMove(e: TouchEvent): void {
  const y = e.touches[0]?.clientY ?? touchY;
  if (y !== touchY) userScroll(y > touchY ? -1 : 1);
  touchY = y;
}
onMounted(() => {
  window.addEventListener('pointerup', endScrollPointer);
  window.addEventListener('pointercancel', endScrollPointer);
  removeScrollListeners = () => {
    window.removeEventListener('pointerup', endScrollPointer);
    window.removeEventListener('pointercancel', endScrollPointer);
  };
  if (!scroller.value || !bottomAnchor.value) return;
  // 只在底部越过阈值时通知；上翻后内容继续增长也能显示入口，不逐帧读布局。
  bottomObserver = new IntersectionObserver(entries => {
    awayFromBottom.value = !entries[0].isIntersecting;
  }, { root: scroller.value, rootMargin: '0px 0px 120px 0px', threshold: 0 });
  bottomObserver.observe(bottomAnchor.value);
});
onBeforeUnmount(() => {
  bottomObserver?.disconnect();
  removeScrollListeners?.();
});
function backToBottom(): void {
  clearTimeout(jumpIdle);
  jumping = false;
  intentUntil = 0;
  intentDirection = 0;
  following.value = true;
  void nextTick(() => {
    const el = scroller.value;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
}
/** Q11b：导航跳转进行中。平滑滚动要走很多帧，头几帧离底部还不到 120——这期间既不能贴底
 *  （已排队的、新来的都算，否则画面被拉回底部、跳转作废），也不能按半路的位置改写 following。
 *  收尾看「滚动停了」：JUMP_IDLE_MS 内没有新的滚动事件，就按停下的位置重算 following。
 *  不能在起跳时直接把 following 置假了事：已经在目标位置、内容不满一屏时跳转根本不引起滚动，
 *  没有滚动事件就没有任何途径把它改回来，之后的输出不再跟随（Q11-R1）。 */
const JUMP_IDLE_MS = 200;
let jumping = false;
/** 起跳时的内容高度。跳转期间不贴底，内容照样在长；「停在底部没有」要拿起跳时的底部来比，
 *  否则点一下「正在进行的回合」、画面原地没动，却因为这两百毫秒里多长出来的内容被判成不在底部。 */
let jumpHeight = 0;
let jumpIdle: ReturnType<typeof setTimeout> | undefined;
function beginJump(): void {
  intentUntil = 0;
  intentDirection = 0;
  jumping = true;
  jumpHeight = scroller.value?.scrollHeight ?? 0;
  armJumpEnd();
}
function armJumpEnd(): void {
  clearTimeout(jumpIdle);
  jumpIdle = setTimeout(endJump, JUMP_IDLE_MS);
}
function endJump(): void {
  clearTimeout(jumpIdle);
  if (!jumping) return;
  jumping = false;
  const el = scroller.value;
  if (!el) return;
  const grew = el.scrollHeight > jumpHeight;
  following.value = Math.min(jumpHeight, el.scrollHeight) - el.scrollTop - el.clientHeight < 120;
  if (!following.value) measureBackButton();
  // 停在了底部、期间又长了内容：把按下没做的贴底补上
  if (grew) stickBottom();
}
onBeforeUnmount(() => clearTimeout(jumpIdle));
function onScroll(): void {
  if (jumping) { armJumpEnd(); return; }
  if (scrollbarDragging) {
    const top = scroller.value?.scrollTop ?? 0;
    if (top !== previousTop) userScroll(top > previousTop ? 1 : -1);
    previousTop = top;
  }
  // 只有朝底部的用户输入才恢复；向上翻一点也不会因仍在 120px 内就被拉回。
  if (performance.now() <= intentUntil && intentDirection > 0) {
    const el = scroller.value;
    // 恢复后窗口内还会收到程序贴底/内容增长的 scroll；距离只能恢复，不能取消跟随。
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_NEAR_PX && !following.value) {
      following.value = true;
      // 回底入口隐藏后视口会增高；没有后续增量时，也要把恢复时的贴底补齐。
      stickBottom();
    }
  }
  if (!following.value) measureBackButton();
}
// 双帧布局等待期间只保留一次贴底，免得每个增量都再排一遍。
let stickPending = false;
/** 贴底：nextTick 之后 Markdown 子树往往还没完成布局，此刻量到的 scrollHeight 是旧值——
 *  实测表现为「发完消息助手回复停在视口外」。故再等一帧（双 rAF）确认布局提交后再滚。 */
function stickBottom(): void {
  if (!following.value || stickPending) return;
  stickPending = true;
  void nextTick(() => requestAnimationFrame(() => requestAnimationFrame(() => {
    stickPending = false;
    // 排队之后用户上翻了、或导航跳转还在进行：这一次不滚
    if (jumping || !following.value) return;
    const el = scroller.value;
    if (el) el.scrollTop = el.scrollHeight;
  })));
}
// 回合结束后异步取回历史，正文会换一棵 DOM；显式保住取消跟随后的可见行。
watch(() => chat.messages, () => {
  const el = scroller.value;
  if (following.value || chat.running || !el?.querySelector('[data-turn-id="live"]')) return;
  const restore = holdTextAnchor(el);
  const session = chat.activeId;
  void nextTick(() => {
    if (!following.value && chat.activeId === session && scroller.value === el) restore?.();
  });
}, { flush: 'sync' });
// 卡只数当前会话的（W2b-2）；顶部提示行出现、消失会改变滚动区的高度，同样要重新贴底
watch(
  () => [chat.messages.length, chat.toolCards.length, permsHere.value.length, elsewhere.value.length > 0] as const,
  stickBottom,
);
// 分栏开合会改变列宽 → 内容重排、总高改变。不重新贴底的话，刚才还在视野里的
// 助手回复会被顶出视口（T4 实拍逮到）。
watch(() => props.narrow, stickBottom);
// 拖列宽与输入卡换行都会重排滚动区；沿用用户的跟随意图，不用距离重新裁决。
let layoutObserver: ResizeObserver | undefined;
watch(scroller, el => {
  layoutObserver?.disconnect();
  if (!el || typeof ResizeObserver === 'undefined') return;
  layoutObserver = new ResizeObserver(() => {
    if (following.value) stickBottom();
    else measureBackButton();
  });
  layoutObserver.observe(el);
  // 思考块的高度过渡改变内容高度，沿用跟随意图；不把程序滚动当作用户输入。
  if (el.firstElementChild) layoutObserver.observe(el.firstElementChild);
}, { flush: 'post' });
onBeforeUnmount(() => layoutObserver?.disconnect());
</script>

<template>
  <!-- .col 同时裹住对话面板与输入区：两处共用一个宽度，才不会各走各的 -->
  <div class="stage" :class="{ 'pad-tight': props.narrow }">
   <div class="col">
    <!-- 标题在气泡外面：对话列顶上一行，左缘与气泡里的正文对齐 -->
    <TitleLine class="ttlrow" :title="title" />
    <!-- W2b-2：别的会话的回合正卡在权限卡上（卡只在它自己的会话里渲染）。钉在对话流顶部、放在滚动区外面——
         放进滚动区的话，贴底跟随时它在视野上方，用户看不见 -->
    <div v-if="elsewhere.length" class="waitrow">
      <button type="button" class="waitbar" @click="openWaiting">
        <span class="sig-dot" aria-hidden="true"></span>
        <span class="waitt">另有 {{ elsewhere.length }} 个会话在等你批准</span>
        <span class="waitgo">去批准<UiIcon name="chevronRight" :size="13" /></span>
      </button>
    </div>
    <!-- 对话面板不随内容伸缩：从标题下面一直占到输入区上方，内容从面板顶上往下排，多了在面板里滚（Veron 12-01） -->
    <div class="convo">
    <div class="pane glass">
    <!-- keyup 与 mouseup 同接：键盘用户靠 Shift+方向键选中，只认 mouseup 等于对他们关门 -->
    <div ref="scroller" class="scroll" tabindex="0" @scroll="onScroll"
      @wheel.passive="onWheel" @keydown="onScrollKey" @pointerdown="onScrollPointer"
      @touchstart.passive="onTouchStart" @touchmove.passive="onTouchMove" @mouseup="anno?.onMouseUp($event)" @keyup="anno?.onMouseUp($event)">
      <div class="flow" @click.capture="holdToggle">
        <section v-for="t in turns" :key="t.id" class="turn" :data-turn-id="t.id">
          <div v-if="t.user" class="urow">
            <div v-if="attsOf(t.user).length" class="uatts">
              <span v-for="a in attsOf(t.user)" :key="a.path" class="uatt-wrap">
                <button
                  type="button" class="uatt" :class="`is-${chipFor(a).tone}`" :disabled="!chipFor(a).open"
                  :title="chipFor(a).title || a.path" @click="openAtt(a)"
                >
                  <UiIcon name="file" :size="13" /><span>{{ a.name }}</span>
                  <em v-if="chipFor(a).label" class="uatt-state">{{ chipFor(a).label }}</em>
                </button>
                <!-- F11A：未同步 / 传输中 / 失败的附件可以取消、重试、下载 -->
                <button v-if="chipFor(a).action" type="button" class="uatt-act" @click="actAtt(a)">{{ actionText(a) }}</button>
              </span>
            </div>
            <div v-if="attsMissing(t.user)" class="uatt-hint">{{ ATTACHMENT_MODEL_HINT }}</div>
            <!-- 时间跟在正文后面、同一基线；它不在标注根里，标注的偏移才只数用户自己的字。
                 所以时间不许被选中：从句首拖过行尾会把它带进选区，选区一端落在标注根外，「引用 / 注释」浮条就不出来 -->
            <p class="uline">
              <!-- 用户正文同样可标注：旧 ChatView 两处都挂了 data-anno-root，换壳只留了助手那处。
                   「我这句里说的是这个意思」是引用追问的常见起点，机制与助手侧完全一样。
                   类名 ubub 是 lib/scroll-anchor 认的锚点，不能改。 -->
              <span v-if="textOf(t.user)" class="ubub" data-anno-root :data-mid="t.user.id">{{ textOf(t.user) }}</span>
              <time class="umeta">{{ typeof t.user.createdAt === 'number' ? fmtHHMM(t.user.createdAt) : '' }}</time>
            </p>
          </div>
          <!-- 正在做的回合：过程展开，头上一行「正在处理 · 已用 X」 -->
          <LiveHead v-if="lastTurnLive && t === turns[turns.length - 1]" />
          <!-- 收起的那一行：点它原地展开、再点收回。过程的块收起时只是藏起来（k-hidden）：正文根还在，注释照样锚得住 -->
          <button
            v-if="folds.get(t.id)" type="button" class="fold-head" :aria-expanded="opened.has(t.id)"
            @click="toggleFold(t.id)"
          >
            <span>{{ folds.get(t.id)!.end }}</span>
            <span v-if="elapsed(t)" class="turn-elapsed tnum">用时 {{ elapsed(t) }}</span>
            <span v-for="c in folds.get(t.id)!.counts" :key="c">{{ c }}</span>
            <UiIcon :name="opened.has(t.id) ? 'chevronUp' : 'chevronDown'" :size="12" />
          </button>
          <div
            v-for="(b, i) in t.blocks" :key="i" class="ablock"
            :class="[`k-${b.kind}`, folds.get(t.id) && (opened.has(t.id) ? { 'k-concl': i === folds.get(t.id)!.hidden } : { 'k-hidden': i < folds.get(t.id)!.hidden })]"
          >
            <MarkdownView
              v-if="b.kind === 'text'" class="t-chat"
              :nodes="b.nodes!" data-anno-root :data-mid="b.mid"
            />
            <ThinkBlock v-else-if="b.kind === 'think'" :text="b.text!" />
            <AgentRow
              v-else-if="b.kind === 'agent'" class="arow" :title="b.agent!.title" :state="agentRowState(b.agent!)"
              :current="b.agent!.key === props.agent" @open="emit('agent', b.agent!.key)"
            />
            <StepGroup v-else :steps="b.steps!" />
          </div>
          <!-- 「用时」有收起的那一行时写在那一行里，不在这里重复 -->
          <div v-if="(t.blocks.some(b => b.kind === 'text') || (elapsed(t) && !folds.get(t.id))) && !(lastTurnLive && t === turns[turns.length - 1])" class="turn-actions">
            <button v-if="t.blocks.some(b => b.kind === 'text')" type="button" class="turn-copy" aria-label="复制这条回复" @click="copyTurn(t)">{{ copiedTurn === t.id ? '已复制' : '复制' }}</button>
            <span v-if="elapsed(t) && !folds.get(t.id)" class="turn-elapsed tnum">用时 {{ elapsed(t) }}</span>
          </div>
        </section>

        <!-- 实时回合 -->
        <LiveTurn v-if="hasLive" :agent="props.agent" @content="stickBottom" @agent="key => emit('agent', key)" />

        <!-- V2：事件条（降级/压缩/卸载/修剪/重试/出错/同步）——出错这条带重试入口 -->
        <EventNotes />

        <div v-if="chat.lastError" class="err t-body">
          <UiIcon name="alert" :size="14" /><span>{{ chat.lastError }}</span>
        </div>
      </div>
      <div ref="bottomAnchor" class="bottom-anchor" aria-hidden="true"></div>
    </div>
    </div>
    </div>

    <AnnoLayer ref="anno" :host="scroller" @quote="onQuote" />

    <!-- Y5 锚点导航轨：≥3 回合才显示；实时回合的点闪动 -->
    <nav v-if="railVisible" class="trail" aria-label="回合导航">
      <button
        v-for="t in turns" :key="t.id" type="button" class="tdot"
        :title="railTitle(t)" :aria-label="railTitle(t)"
        @click="jumpTurn(t.id)"
      ></button>
      <button
        v-if="hasLive" type="button" class="tdot live"
        title="正在进行的回合" aria-label="正在进行的回合" @click="jumpTurn('live')"
      ></button>
    </nav>

    <div class="dock">
      <!-- 回到底部浮在对话面板底边上，出现、消失都不推动下面的输入区 -->
      <div v-if="backVisible" class="backrow">
        <button type="button" class="back-bottom" aria-label="回到底部" @click="backToBottom">回到底部</button>
      </div>
      <!-- 输入区：批准条贴在输入行上方，两者同一块玻璃。批准条不进对话流、不盖对话：
           用户要一边看上面的内容一边决定放不放行。
           V1：没有批准条，agent 一请求权限就无声卡死到超时。
           W2b-2：只渲染当前会话自己的，别的会话在等由顶部提示行与左栏的「等你批准」交代 -->
      <div class="dockbox glass-dock">
        <!-- 并行的工具调用会同时弹好几张批准条：它们收在自己这一段里滚，不把输入行和停止键顶出窗口。
             这一层不挂条件：批准条的祖先链上不许有 v-if，没有批准条时它是空的、不占高度 -->
        <div class="perms">
          <PermCard v-for="p in permsHere" :key="p.requestId" :perm="p" />
        </div>
        <Composer ref="composer" variant="chat" />
      </div>
    </div>
   </div>
  </div>
</template>

<style scoped>
.stage {
  /* 注释层是 absolute inset:0，需要这个定位上下文 */
  position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column;
}
.col {
  width: min(var(--w-stage), 100%); margin: 0 auto; flex: 1; min-height: 0;
  display: flex; flex-direction: column; gap: var(--gap);
}
.convo { flex: 1; min-height: 0; display: flex; flex-direction: column; }
/* 玻璃画在不滚动的 .pane 上，里面的 .scroll 才滚：玻璃层是绝对定位的，放在滚动容器里会跟着内容跑掉 */
.pane { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 26px var(--pad-pane) 24px; }
/* 标题行：高度与上沿和左栏的「DeskMinis」同一行（NavRail 的 .brand：上留 6px、高 30px），左缘让出面板的内留白 */
.ttlrow { flex: 0 0 auto; height: 30px; margin-top: 6px; padding-left: var(--pad-pane); }
.flow { display: flex; flex-direction: column; gap: var(--sp-8); }

/* 回合之间靠间距分隔，不画线——线会把对话切成表格。
   回合里的块之间 20px；思考与紧随的工具步骤是同一段「怎么做」，只隔 10px */
.turn { display: flex; flex-direction: column; }
.turn > * + * { margin-top: var(--sp-5); }
.turn > .k-think + .k-steps { margin-top: 10px; }
.turn > .turn-actions { margin-top: var(--sp-2); }

.urow { display: flex; flex-direction: column; align-items: flex-start; gap: var(--sp-2); }
.uline { max-width: var(--w-measure); font-size: var(--t-h2-size); line-height: 26px; font-weight: var(--w-bd); color: var(--c-ink); }
/* 与时间之间的空当挂在正文末尾：窄处时间折到下一行时贴着行首，不带一截缩进 */
.ubub { margin-right: 14px; white-space: pre-wrap; word-break: break-word; }
.umeta {
  white-space: nowrap; -webkit-user-select: none; user-select: none;
  font-family: var(--f-mono); font-size: var(--t-code-size); font-weight: 400; color: var(--c-ink-3);
}

.ablock { color: var(--c-ink); }
.ablock :deep(.md) { font-size: var(--t-chat-size); line-height: var(--t-chat-lh); }
/* 委派的那一行：悬停的底伸进左右留白，行里的字与正文左缘对齐 */
.ablock > .arow { margin-inline: calc(-1 * var(--sp-3)); width: calc(100% + 2 * var(--sp-3)); max-width: calc(var(--w-measure) + 2 * var(--sp-3)); }
/* 收起的那一行：小字，几段之间一个间隔点，下面一条细线；展开后结论上面再有一条，把过程和结论分开 */
.fold-head {
  display: flex; flex-wrap: wrap; align-items: center; align-self: stretch; max-width: var(--w-measure);
  min-height: var(--h-mini); padding: 0 0 var(--sp-2); text-align: left; cursor: pointer;
  border-bottom: 1px solid var(--c-line); color: var(--c-ink-3); white-space: nowrap;
  font-size: var(--t-aux-size); line-height: var(--t-aux-lh);
}
.fold-head:hover { color: var(--c-ink); }
.fold-head > span + span::before { content: '·'; margin: 0 var(--sp-2); }
.fold-head :deep(svg) { margin-left: var(--sp-1); }
.turn > .k-hidden { display: none; }
.turn > .k-concl { padding-top: var(--sp-5); border-top: 1px solid var(--c-line); max-width: var(--w-measure); }
/* 回合末尾的「复制」「用时」只是两段小字 */
.turn-actions {
  display: flex; align-items: center; gap: var(--sp-3); -webkit-user-select: none; user-select: none;
  font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-3);
}
.turn-elapsed { white-space: nowrap; }
.turn-copy {
  height: var(--h-mini); margin-left: calc(-1 * var(--sp-2)); padding: 0 var(--sp-2);
  border-radius: var(--r-xs); cursor: pointer; color: var(--c-ink-3);
}
.turn-copy:hover { background: var(--c-bg-1); color: var(--c-ink); }

/* 出错只是一行错误色的字，不铺红底 */
.err { display: flex; align-items: flex-start; gap: var(--sp-2); color: var(--c-err); }
/* 图标不许被挤扁：绑定错误这类长报错折成好几行时，flex 默认的 shrink 会把图标压成一个点（W2a-6 实拍所见），
   与 EventNotes 的 .note 同一写法 */
.err :deep(svg) { flex: 0 0 auto; }
/* 折成多行时图标跟第一行走：下移 4px 与第一行文字居中 */
.err :deep(svg) { margin-top: var(--sp-1); }

.bottom-anchor { height: 0; }
.backrow { position: relative; height: 0; }
.back-bottom {
  position: absolute; left: 50%; bottom: calc(var(--gap) + var(--sp-2)); transform: translateX(-50%);
  height: var(--h-mini); padding: 0 var(--sp-3); border-radius: var(--r-pill); cursor: pointer; white-space: nowrap;
  background: var(--c-bg); box-shadow: inset 0 0 0 1px var(--c-line-2);
  color: var(--c-ink-2); font-size: var(--t-aux-size);
}
.back-bottom:hover { color: var(--c-ink); }
/* 输入区放不下时可以被压矮，压掉的只有批准条那一段：输入行不缩，输入框和停止键始终在窗口里 */
.dock { min-height: 0; display: flex; flex-direction: column; }
/* 不能用 overflow: hidden 裁圆角：输入行的菜单要从这里向上弹出去。圆角交给头尾两个子元素自己带：
   头是批准条那一段，它空着的时候轮到输入行 */
.dockbox { min-height: 0; display: flex; flex-direction: column; }
.perms:empty + * { border-top-left-radius: var(--r-l); border-top-right-radius: var(--r-l); }
.dockbox > :last-child { flex: 0 0 auto; border-bottom-left-radius: var(--r-l); border-bottom-right-radius: var(--r-l); }
/* 批准条至多占窗口高的一半多一点（一张带差分预览的放得下），再多在这一段里滚：上面的对话留得住，用户才能对着上文决定放不放行。
   这一段的上圆角用 clip-path 裁：border-radius 只裁得到内容，滚动条不跟着圆，方角会顶出玻璃的圆角 */
.perms { max-height: 55dvh; overflow-y: auto; clip-path: inset(0 round var(--r-l) var(--r-l) 0 0); }
/* 滚动条占的那一道也铺批准条的底色，不然右缘露出一条玻璃 */
.perms::-webkit-scrollbar-track { background: var(--c-strip); }

/* W2b-2 别的会话在等批准的提示行：与左栏会话行、任务面板的「等你批准」同一个标记（信号点 .sig-dot）。
   橙色只在信号点上；整行是一条选中色的底，正文用主文字色，「去批准」是去处，淡一档 */
.waitrow { flex: 0 0 auto; }
.waitbar {
  display: flex; align-items: center; gap: 10px; width: 100%; height: var(--h-row);
  padding: 0 var(--sp-3) 0 calc(var(--pad-pane) - 18px); border-radius: var(--r-s); text-align: left;
  background: var(--c-sel); box-shadow: var(--sh-sel); color: var(--c-ink);
  font-size: var(--t-body-size); font-weight: var(--w-md);
}
.waitbar:hover { filter: brightness(1.03); }
.waitt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.waitgo { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 2px; color: var(--c-ink-2); font-weight: 400; }

/* Y5 锚点导航轨：右缘竖点（绝对定位吃 .stage 的 position:relative）。点多时轨内静默滚动；
   z-index 15 < 50 槽位；焦点环走 theme.css 全局，不在这里另写一份。
   按钮比点大一圈，小点也点得到，又窄到落在面板最窄的 16px 留白里、不压正文；墨色系，正在进行的回合闪动 */
.trail {
  position: absolute; right: 0; top: 50%; transform: translateY(-50%); z-index: 15;
  display: flex; flex-direction: column; align-items: center;
  max-height: 55%; overflow-y: auto; scrollbar-width: none; padding: var(--sp-1);
}
.tdot {
  width: 12px; height: 14px; flex: 0 0 auto; padding: 0; cursor: pointer;
  display: flex; align-items: center; justify-content: center; color: var(--c-ink-4);
}
.tdot::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.tdot:hover { color: var(--c-ink-2); }
.tdot.live { color: var(--c-ink); animation: dm-think-pulse 1.6s ease-in-out infinite; }

/* V6 附件 chip：历史里只显示文件名，点开走预览区（原图铺开会把对话挤没）。与正文同样左对齐，安静的小块 */
.uatts { display: flex; gap: var(--sp-2); flex-wrap: wrap; }
.uatt {
  display: inline-flex; align-items: center; gap: var(--sp-2); max-width: 220px;
  height: var(--h-mini); padding: 0 var(--sp-3); border-radius: var(--r-s); cursor: pointer;
  background: var(--c-bg-2); color: var(--c-ink-2); font-size: var(--t-aux-size);
}
.uatt:hover { background: var(--c-bg-3); color: var(--c-ink); }
.uatt span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* F11A：附件的同步状态。chip 变宽以放下小字；本机没有文件的 chip 点不开 */
.uatt-wrap { display: inline-flex; align-items: center; gap: var(--sp-1); max-width: 100%; }
.uatt-wrap .uatt { max-width: 420px; }
.uatt:disabled { cursor: default; }
.uatt:disabled:hover { background: var(--c-bg-2); color: var(--c-ink-2); }
.uatt-state { flex: none; font-style: normal; color: var(--c-ink-3); white-space: nowrap; }
.uatt.is-warn .uatt-state { color: var(--c-warn); }
.uatt.is-err .uatt-state { color: var(--c-err); }
.uatt-act {
  height: var(--h-mini); padding: 0 var(--sp-2); border-radius: var(--r-xs); cursor: pointer;
  color: var(--c-ink-2); font-size: var(--t-aux-size);
}
.uatt-act:hover { background: var(--c-bg-1); color: var(--c-ink); }
.uatt-hint { color: var(--c-ink-3); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); }
</style>
