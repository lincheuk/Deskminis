<script setup lang="ts">
/** 应用外壳：顶栏 + [左栏 | 舞台 | 右栏]，整窗铺一片光场。
 *
 *  三栏按窗口分档收放（lib/tier）：先收右栏，再收左栏，对话和批准条在任何宽度下都在。
 *  左栏与右栏各有两种形态：在三栏里占一列（开合由用户说了算，默认开），
 *  或者盖在对话上的浮层（默认收着，换视图、换会话、换档位时自动收起）。
 *    超宽：两栏都占列。
 *    宽、中：左栏占列；右栏从右侧滑出。
 *    窄：左栏是从左缘滑出的抽屉，右栏是底部面板（每次打开都从半屏起，可拉满），两者都带遮罩。
 *  新会话页照定稿不带右栏那一列、内容落在窗口正中：右栏在这一页上任何档位都是浮层，默认收着。
 *  这一页上点开文件，预览独占舞台（没有对话列可以并排），点标签栏的「会话」标签回来。
 *  欢迎态与会话态是舞台内两个并列视图；管理页共用一块居中的玻璃面板。 */
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { subscribeTrayMenu } from '../lib/tray/menu';
import TopBar from './TopBar.vue';
import { tier } from '../lib/tier';
import { permsOf } from '../lib/perm/scope';
import NavRail from './NavRail.vue';
import StageWelcome from './StageWelcome.vue';
import StageChat from './StageChat.vue';
import PreviewPane from './PreviewPane.vue';
import ChangeReview from './ChangeReview.vue';
import AgentPane from './AgentPane.vue';
import TabBar from './TabBar.vue';
import WorkspacePanel from './WorkspacePanel.vue';
import StageSettings from './StageSettings.vue';
import StageAssistants from './StageAssistants.vue';
import StageCron from './StageCron.vue';
import StageDevices from './StageDevices.vue';
import StageSearch from './StageSearch.vue';
import StageMarket from './StageMarket.vue';
import TerminalPane from './TerminalPane.vue';
import TitleLine from './TitleLine.vue';

const chat = useChat();
/** 主视图：chat（欢迎/会话由 activeId 决定）| cron | assistants | settings | devices */
const view = ref<'chat' | 'search' | 'cron' | 'assistants' | 'market' | 'settings' | 'devices'>('chat');
/** 会话态 = 选中了会话且它已有消息；否则欢迎态。 */
const inChat = computed(() => !!chat.activeId && chat.messages.length > 0);

/** 占列形态下两栏开没开。 */
const railPinned = ref(true);
const asidePinned = ref(true);
/** 浮层形态下此刻打开的是哪一个；同一时间只开一个。 */
const overlay = ref<'rail' | 'aside' | null>(null);
const railFloats = computed(() => tier.value === 'narrow');
const asideFloats = computed(() => tier.value !== 'xwide' || !inChat.value);
const railOpen = computed(() => (railFloats.value ? overlay.value === 'rail' : railPinned.value));
const wsOpen = computed(() => (asideFloats.value ? overlay.value === 'aside' : asidePinned.value));
function toggleRail(): void {
  if (railFloats.value) overlay.value = overlay.value === 'rail' ? null : 'rail';
  else railPinned.value = !railPinned.value;
}
/** 右栏开合。标题栏的「工作台」钮与托盘菜单的「切换右栏」走这同一个函数（W2b-11a）。 */
function toggleAside(): void {
  if (!asideFloats.value) asidePinned.value = !asidePinned.value;
  // 右栏只在对话视图里有（托盘菜单在管理页也能点到这里）：没有右栏时不能只留一层遮罩
  else if (asideHere.value) overlay.value = overlay.value === 'aside' ? null : 'aside';
}
/** 底部面板拉满了没有（只在窄档有意义）。 */
const sheetFull = ref(false);
function closeOverlay(): void { overlay.value = null; }
/** 窄档的浮层带遮罩、盖着舞台：在里面选了去处（页面、会话、文件、一次改动）就收起，
 *  不然结果开在遮罩后面，看着像没点上。中、宽档滑出的右栏不带遮罩，连着点几个文件不该每次都收。 */
function closeScrimmed(): void { if (tier.value === 'narrow') closeOverlay(); }
/** 浮层开着时 Esc 只收浮层：在捕获阶段接住，不再往下传。对话里聚焦着的批准条自己也认 Esc（拒绝），
 *  窄档下它正被浮层和遮罩盖着，传下去就是替用户拒绝了一个他看不见的请求。 */
function overlayKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  closeOverlay();
}
watch(overlay, (now) => {
  // 不管从哪条路关掉或换成另一个浮层（顶栏开关、Esc、遮罩），底部面板下次打开都从半屏起
  sheetFull.value = false;
  if (now) window.addEventListener('keydown', overlayKey, true);
  else window.removeEventListener('keydown', overlayKey, true);
});
onScopeDispose(() => window.removeEventListener('keydown', overlayKey, true));
/** 终端抽屉。默认收起——它是「需要时拉出来」的东西，常驻会白占 260px 高度。
 *  组件只在打开时挂载（v-if 不是 v-show）：xterm 是重实例，不用时不该活着。 */
const termOpen = ref(false);
/** 当前预览的产出物（相对工作区路径）。有值时舞台分栏：对话让到左边一条，预览占主位——
 *  这是 Cowork 形态的核心（用户 2026-08-21 参考图）：产出物是主角，对话是辅助。 */
const previewPath = ref<string | null>(null);
/** F08：正在审阅的那次改动（检查点 id）。有值时主舞台的分栏里挂审阅面板（前后对比、恢复、另存），不挂文件预览。 */
const reviewId = ref<string | null>(null);
/** 分栏里打开的子代理（agentKey）。与审阅、预览同一个槽位、互斥，不进标签栏：它是对话里一行的展开，不是一份产出物。 */
const agentAt = ref<string | null>(null);
/** 打开过的产出物：每个一个标签，来回对照不用重新找（agent 一轮常产出好几个文件）。 */
const openDocs = ref<string[]>([]);
function openDoc(p: string): void {
  if (!openDocs.value.includes(p)) openDocs.value.push(p);
  previewPath.value = p;
  reviewId.value = null;
  agentAt.value = null;
  closeScrimmed();
}
/** 点了对话里、右栏里的一行子代理，或计划里归到它的那一步：分栏换成它（另一行就换成另一个）。
 *  预览路径一并清掉：留着的话关掉面板会回到那份预览，而用户是从对话点进来的。窄档从底部面板点开时先收起底部面板。 */
function openAgent(key: string): void {
  agentAt.value = key;
  previewPath.value = null;
  reviewId.value = null;
  closeScrimmed();
}
function closeDoc(p: string): void {
  const i = openDocs.value.indexOf(p);
  if (i >= 0) openDocs.value.splice(i, 1);
  if (previewPath.value === p) previewPath.value = openDocs.value[i] ?? openDocs.value[i - 1] ?? null;
}
/** 点标签栏里的一个标签（null = 会话标签，回到纯对话）。审阅面板开着时它占着分栏、排在预览前面：
 *  只换预览路径的话标签高亮变了、舞台上还是审阅面板，点哪个标签都不动。点标签就是要看那个标签，一并关掉审阅面板。 */
function pickTab(p: string | null): void {
  previewPath.value = p;
  reviewId.value = null;
  agentAt.value = null;
}
/** 标签栏把哪一个标成当前。审阅面板开着时舞台上既不是哪个文档也不是纯对话：一个都不标（undefined 对不上任何标签）。 */
const activeTab = computed(() => (reviewId.value || agentAt.value ? undefined : previewPath.value));

/** 顶栏标题：只有管理页有（页名）。对话视图里顶栏只剩两头的开关：会话名由对话列画在气泡上方（StageChat），别的情形见 stageTitle。 */
const PAGE_TITLE = { search: '搜索会话', cron: '定时任务', assistants: '助手', market: '扩展市场', devices: '设备', settings: '设置' } as const;
const title = computed(() => (view.value === 'chat' ? '' : PAGE_TITLE[view.value]));
/** 舞台顶上的标题行，两种时候有：新会话页（没有对话列）；中、窄档分栏面板独占一屏时——对话列连同它顶上的会话标题与设备连接点
 *  都不在画面里，这里补上，标题和连接点不丢。其余时候为空串（会话标题在对话列里）。 */
const stageTitle = computed(() => {
  if (!inChat.value) return '新会话';
  const covered = paneOpen.value && (tier.value === 'narrow' || tier.value === 'medium');
  return covered ? chat.sessions.find(x => x.id === chat.activeId)?.title || '新会话' : '';
});
/** 产出物预览、子代理面板打开时左栏收成图标条，把宽度让给并排的对话列和面板；抽屉形态不收。
 *  新会话页上预览独占舞台，没有对话列要让，不收。 */
const railMini = computed(() => (!!previewPath.value || !!agentAt.value) && inChat.value && !railFloats.value);
const railCol = computed(() => (railFloats.value || !railOpen.value ? null : railMini.value ? 'mini' : 'full'));
/** 右栏只在对话视图里有（会话和新会话页），管理页没有。新会话页也要打得开：绑定工作目录、
 *  粘贴路径、恢复默认沙箱的入口都在右栏里，发第一条消息之前就用得上。 */
const asideHere = computed(() => view.value === 'chat');
const asideCol = computed(() => !asideFloats.value && wsOpen.value && asideHere.value);
// 换了视图、窗口换了档位、右栏换了形态（超宽档发出第一条消息后从浮层变成占列）：浮层收起
watch([view, tier, asideFloats], closeOverlay);
// 换了会话也收。从没有会话到刚建出来的那一个不算：新会话页的右栏里选目录、粘贴路径会先建会话，
// 这时收起，路径无效的报错就跟着右栏一起不见了
watch(() => chat.activeId, (_now, before) => { if (before) closeOverlay(); });
// 当前会话又来了一个批准请求也收：抽屉、底部面板、滑出的右栏都盖着对话列，卡压在下面没人看见，90 秒后就被自动拒绝。
// 只在请求变多的那一下收——卡已经等着时用户自己打开浮层（比如批之前先看一眼文件）不拦
watch(() => permsOf(chat.pendingPerms, chat.activeId).length, (now, before) => { if (now > before) closeOverlay(); });

onMounted(() => { void chat.init(); });

// W2b-11a：托盘菜单的「打开设置」「切换右栏」。主进程一直在 webContents.send、preload 也暴露了订阅接口，
// 渲染端却从没订阅，两项点了没反应（死通道）。退订挂在组件作用域上：卸载时（开发态热重载会重建组件）两条一起摘，
// 不摘的话监听越积越多、点一次切好几次。用 onScopeDispose 而不是 onBeforeUnmount：卸载时同样会调，还不依赖组件实例。
onScopeDispose(subscribeTrayMenu((window as any).deskminis, {
  openSettings: () => { view.value = 'settings'; },
  toggleRight: toggleAside,
}));

// 会话切换：上一会话的预览路径在新会话里没有意义
watch(() => chat.activeId, () => { previewPath.value = null; openDocs.value = []; reviewId.value = null; agentAt.value = null; });
// 审阅面板和预览一样要从遮罩后面露出来（模板里是内联赋值，接在这里）；它占了分栏，子代理面板让出来
watch(reviewId, (id) => { if (id) { closeScrimmed(); agentAt.value = null; } });
// 产物卡/其它入口写入的待预览路径（store 既有字段）——消费即清空
watch(() => chat.pendingFilePreview, (p) => {
  if (!p) return;
  chat.pendingFilePreview = null;
  openDoc(p);
});

/** 本机分栏偏好。默认不写内联宽度，保留主题原有的逐像素布局。 */
const split = ref<HTMLElement | null>(null);
const paneOpen = computed(() => !!previewPath.value || !!reviewId.value || !!agentAt.value);
/** 分栏里的子代理有卡在等：面板的状态行要说批准条在对话里。 */
const agentWaiting = computed(() => permsOf(chat.pendingPerms, chat.activeId).some(p => p.agent?.key === agentAt.value));
// 窄、中两档预览独占，对话列连同批准条不在画面里（样式见 .split.withPreview .chatcol）。当前会话有请求等着时
// 回到对话：看不见就没人去批，那张卡 90 秒后被自动拒绝。文档的标签留着，批完点一下回去。
watch(
  () => paneOpen.value && (tier.value === 'narrow' || tier.value === 'medium') && permsOf(chat.pendingPerms, chat.activeId).length > 0,
  (covered) => { if (covered) pickTab(null); },
);
const WIDTH_KEY = 'deskminis.chatColWidth';
function readColumnWidth(): number | null {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (raw === null || raw.trim() === '') return null;
    const width = Number(raw);
    return Number.isFinite(width) ? width : null;
  } catch { return null; }
}
const userWidth = ref<number | null>(readColumnWidth());
const splitWidth = ref(0);
const defaultWidth = ref(372);
const maxColumnWidth = computed(() => Math.max(320, splitWidth.value - 360));
const clampColumnWidth = (width: number): number => Math.max(320, Math.min(width, maxColumnWidth.value));
const columnWidth = computed(() => userWidth.value === null ? defaultWidth.value : clampColumnWidth(userWidth.value));
const columnStyle = computed(() => !paneOpen.value || userWidth.value === null ? undefined : { flex: '0 0 ' + columnWidth.value + 'px' });
/** 拖柄 8px 宽，落在对话列与预览之间那道 12px 列距的正中。 */
const handleStyle = computed(() => userWidth.value === null ? undefined : { left: columnWidth.value + 2 + 'px' });
const paneDragging = ref(false);
let columnObserver: ResizeObserver | undefined;
watch(split, el => {
  columnObserver?.disconnect();
  if (!el) return;
  const measure = (): void => {
    splitWidth.value = el.getBoundingClientRect().width;
    const width = parseFloat(getComputedStyle(el).getPropertyValue('--w-chatcol'));
    if (Number.isFinite(width)) defaultWidth.value = width;
  };
  measure();
  columnObserver = new ResizeObserver(measure);
  columnObserver.observe(el);
}, { flush: 'post' });
function saveColumnWidth(): void {
  try {
    if (userWidth.value === null) localStorage.removeItem(WIDTH_KEY);
    else localStorage.setItem(WIDTH_KEY, String(userWidth.value));
  } catch { /* 本机偏好存不了不挡当前窗口使用。 */ }
}
let columnDrag: { id: number; x: number; width: number; before: number | null; handle: HTMLElement } | null = null;
/** 鼠标不继承键盘焦点可见态；Tab 入口与方向键保持原样。 */
function clearMouseFocus(event: MouseEvent): void { (event.currentTarget as HTMLElement).blur(); }
function startColumnDrag(event: PointerEvent): void {
  if (event.button !== 0 || columnDrag) return;
  const handle = event.currentTarget as HTMLElement;
  columnDrag = { id: event.pointerId, x: event.clientX, width: columnWidth.value, before: userWidth.value, handle };
  handle.setPointerCapture(event.pointerId);
  window.addEventListener('keydown', escapeColumnDrag);
}
function moveColumnDrag(event: PointerEvent): void {
  if (!columnDrag || event.pointerId !== columnDrag.id) return;
  const delta = event.clientX - columnDrag.x;
  if (!paneDragging.value && Math.abs(delta) <= 4) return;
  paneDragging.value = true;
  userWidth.value = clampColumnWidth(columnDrag.width + delta);
}
function finishColumnDrag(commit: boolean): void {
  if (!columnDrag) return;
  const drag = columnDrag;
  columnDrag = null;
  window.removeEventListener('keydown', escapeColumnDrag);
  if (!commit) userWidth.value = drag.before;
  else if (paneDragging.value) saveColumnWidth();
  paneDragging.value = false;
  if (drag.handle.hasPointerCapture(drag.id)) drag.handle.releasePointerCapture(drag.id);
}
function endColumnDrag(event: PointerEvent): void {
  if (columnDrag?.id === event.pointerId) finishColumnDrag(true);
}
function resetColumnWidth(): void {
  finishColumnDrag(false);
  userWidth.value = null;
  saveColumnWidth();
}
function columnKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && columnDrag) { event.preventDefault(); finishColumnDrag(false); return; }
  const width = event.key === 'ArrowLeft' ? columnWidth.value - 16 : event.key === 'ArrowRight' ? columnWidth.value + 16
    : event.key === 'Home' ? 320 : event.key === 'End' ? maxColumnWidth.value : null;
  if (width === null) return;
  event.preventDefault();
  finishColumnDrag(false);
  userWidth.value = clampColumnWidth(width);
  saveColumnWidth();
}
function escapeColumnDrag(event: KeyboardEvent): void {
  if (event.key === 'Escape' && columnDrag) { event.preventDefault(); finishColumnDrag(false); }
}
watch(paneOpen, open => { if (!open) finishColumnDrag(false); });
onScopeDispose(() => {
  finishColumnDrag(false);
  columnObserver?.disconnect();
});

</script>

<template>
  <div class="shell field" :data-tier="tier">
    <TopBar
      :title="title" :rail-open="railOpen" :aside-open="wsOpen" :term-open="termOpen"
      :rail-col="railCol" :aside-col="asideCol" :aside-toggle="asideHere" :nav-title="view === 'settings'"
      @toggle-rail="toggleRail"
      @toggle-aside="toggleAside"
      @toggle-term="termOpen = !termOpen"
    />
    <div class="body">
      <NavRail v-show="railOpen" class="rail" :class="{ floats: railFloats }" :view="view" :compact="railMini" @view="v => { view = v; closeScrimmed(); }" />

      <main class="stage">
        <template v-if="view === 'chat'">
          <!-- 没有对话列可放标题时（新会话页、中窄档面板独占一屏）标题落在舞台顶上；新会话页上与欢迎区的文字同一条左缘 -->
          <TitleLine v-if="stageTitle" class="stage-title" :class="{ welcome: !inChat }" :title="stageTitle" />
          <TabBar
            v-if="openDocs.length" :open="openDocs" :active="activeTab"
            @pick="pickTab" @close="closeDoc"
          />
          <!-- 新会话页（会话建了、还没发消息）也能从右栏的文件树点开文件：没有对话列，预览独占。
               新会话页这时只是藏起来（v-show）：卸掉的话输入卡里打了一半的字就没了 -->
          <div v-if="inChat || paneOpen" ref="split" class="split" :class="{ withPreview: paneOpen }" :data-pane-dragging="paneDragging ? '' : undefined">
            <StageChat
              v-if="inChat" class="chatcol" :narrow="!!previewPath || !!reviewId || !!agentAt" :agent="agentAt" :style="columnStyle"
              @agent="openAgent"
            />
            <div v-if="inChat && paneOpen" class="pane-handle" :style="handleStyle" role="separator" tabindex="0"
              aria-orientation="vertical" aria-label="调整对话列宽度"
              :aria-valuenow="columnWidth" :aria-valuemin="320" :aria-valuemax="maxColumnWidth"
              @mousedown.prevent="clearMouseFocus" @pointerdown="startColumnDrag" @pointermove="moveColumnDrag" @pointerup="endColumnDrag"
              @pointercancel="finishColumnDrag(false)" @lostpointercapture="finishColumnDrag(false)"
              @keydown="columnKey" @dblclick="resetColumnWidth"
            ></div>
            <!-- 三者互斥（打开哪个都清掉另外两个），谁排前面无所谓 -->
            <ChangeReview v-if="reviewId" :id="reviewId" @close="reviewId = null" @open="openDoc" />
            <PreviewPane v-else-if="previewPath" :path="previewPath" @close="closeDoc(previewPath)" />
            <AgentPane v-else-if="agentAt" :agent-key="agentAt" :waiting="agentWaiting" @close="agentAt = null" />
          </div>
          <StageWelcome v-if="!inChat" v-show="!paneOpen" @view="v => (view = v)" />
        </template>
        <!-- 设置自带两栏（小节列落在光场上，内容在玻璃里）；其余管理页共用一块居中的玻璃面板，只包住内容，内容多了在面板里滚 -->
        <StageSettings v-else-if="view === 'settings'" />
        <div v-else class="page glass">
          <StageSearch v-if="view === 'search'" @view="v => (view = v)" />
          <StageCron v-else-if="view === 'cron'" @view="v => (view = v)" />
          <StageAssistants v-else-if="view === 'assistants'" @view="v => (view = v)" />
          <StageMarket v-else-if="view === 'market'" />
          <StageDevices v-else-if="view === 'devices'" />
        </div>
        <TerminalPane v-if="termOpen" @close="termOpen = false" />
      </main>

      <aside
        v-show="wsOpen && asideHere" class="aside" aria-label="会话面板"
        :class="asideFloats ? ['floats', { full: sheetFull }] : 'glass-2'"
      >
        <button
          v-if="tier === 'narrow'" type="button" class="grab"
          :aria-label="sheetFull ? '收成半屏' : '拉满'" @click="sheetFull = !sheetFull"
        ></button>
        <WorkspacePanel
          :selected="previewPath" :reviewing="reviewId" :agent="agentAt"
          @open="openDoc" @review="id => (reviewId = id)" @agent="openAgent"
        />
      </aside>
      <!-- 遮罩「点空白处收起」的键盘等价物是 Esc（overlayKey）；写成 .self 表明它是遮罩而不是一个控件 -->
      <div v-if="overlay && tier === 'narrow'" class="scrim" @click.self="closeOverlay"></div>
    </div>
  </div>
</template>

<style scoped>
.shell {
  height: 100%; display: flex; flex-direction: column; overflow: hidden;
  /* 刘海、圆角屏、底部横条：内容退到安全区里，光场仍铺满 */
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
}
/* 定稿：三栏左右各留一个列距，底下留 16 */
.body { position: relative; flex: 1; min-height: 0; display: flex; gap: var(--gap); padding: 0 var(--gap) var(--sp-4); }
.stage { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: var(--gap); }

/* 舞台顶上的标题：与对话列同宽、同样居中、让出面板的内留白；高度与上沿和左栏的「DeskMinis」同一行（NavRail 的 .brand） */
.stage-title { flex: 0 0 auto; width: min(100%, var(--w-stage)); height: 30px; margin: 6px auto 0; padding-left: var(--pad-pane); }
/* 新会话页：下面是欢迎区，照它的列宽与左留白排（StageWelcome 的 .col 与 .hero），标题和问候语同一条左缘。
   面板留白按档变、欢迎区的不变，套用面板那一套只在最宽一档碰巧对齐 */
.stage-title.welcome { width: min(100%, 784px); padding-left: var(--sp-6); }

/* 管理页的面板：宽度封顶后居中，高度跟着内容走，顶到头才在里面滚 */
.page {
  flex: 0 1 auto; min-height: 0; width: min(100%, var(--w-stage)); margin: 0 auto;
  display: flex; flex-direction: column; overflow: hidden;
}
/* 各页的根原本是「撑满舞台、自带不透明底」的写法；放进面板后改成跟着内容走、透出玻璃。
   选择器多写一层是为了压过各页自己的根规则，各页逐个换新风格时把这条和它们的旧根规则一起拿掉。 */
.stage > .page > * { flex: 0 1 auto; min-height: 0; overflow-y: auto; background: none; }

/* 右栏占列时：只包住内容，从顶上往下长，长到底了里面滚 */
.aside {
  flex: 0 0 var(--w-aside); align-self: flex-start; max-height: 100%; min-height: 0;
  display: flex; flex-direction: column; overflow: hidden;
}

/* 浮层形态：不透明的纸，盖在对话上（手机上玻璃不超过两层，这里就不再叠一层模糊） */
.rail.floats, .aside.floats {
  position: absolute; z-index: 30; background: var(--c-bg); box-shadow: var(--sh-pop);
}
.rail.floats { top: 0; bottom: 0; left: 0; width: min(300px, 86%); border-radius: 0 var(--r-l) var(--r-l) 0; }
.aside.floats {
  top: 0; right: var(--gap); bottom: var(--gap); width: min(320px, 100% - var(--gap) * 2);
  /* 高度跟着内容走（.aside 的 align-self 对绝对定位的盒子也管用，top / bottom 撑不开它），
     所以上限要自己写：到底边留一个列距，再多就在里面滚 */
  max-height: calc(100% - var(--gap)); border-radius: var(--r-l);
}
[data-tier="narrow"] .aside.floats {
  top: auto; left: 0; right: 0; bottom: 0; width: auto; height: 56%; max-height: none;
  border-radius: var(--r-l) var(--r-l) 0 0;
}
[data-tier="narrow"] .aside.floats.full { height: 100%; }
/* 底部面板顶上的把手：点一下在半屏与拉满之间切换 */
.grab { flex: 0 0 auto; height: 28px; display: flex; align-items: center; justify-content: center; }
.grab::before { content: ''; width: 36px; height: 4px; border-radius: var(--r-pill); background: var(--c-bg-3); }
.scrim { position: absolute; inset: 0; z-index: 29; background: var(--c-scrim); }

/* 舞台分栏：无预览时对话独占；有预览时对话收成左边一条固定宽，预览吃掉剩余 */
.split { position: relative; flex: 1; min-height: 0; display: flex; gap: var(--gap); }
.split .chatcol { flex: 1; min-width: 0; }
.split.withPreview .chatcol { flex: 0 0 var(--w-chatcol); }
.split.withPreview > :last-child { border-radius: var(--r-l); overflow: hidden; }
/* 窄、中两档放不下两列：预览独占，回对话点标签栏的「会话」；当前会话有批准条等着时预览不开（脚本里的 watch） */
[data-tier="narrow"] .split.withPreview .chatcol, [data-tier="medium"] .split.withPreview .chatcol,
[data-tier="narrow"] .pane-handle, [data-tier="medium"] .pane-handle { display: none; }
.pane-handle {
  position: absolute; z-index: 10; top: 0; bottom: 0;
  left: calc(var(--w-chatcol) + 2px); width: 8px;
  cursor: col-resize; touch-action: none;
}
.pane-handle::after { content: ''; position: absolute; top: var(--r-l); bottom: var(--r-l); left: 3px; width: 2px; border-radius: 1px; }
.pane-handle:hover::after, .pane-handle:focus-visible::after,
.split[data-pane-dragging] .pane-handle::after { background: var(--c-ink-3); }
.split[data-pane-dragging] { user-select: none; }
.split[data-pane-dragging] > :last-child { pointer-events: none; }
</style>
