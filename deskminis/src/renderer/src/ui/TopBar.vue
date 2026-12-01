<script setup lang="ts">
/** 顶栏：无边框窗口的标题栏，整条可拖拽，交互元素逐个 no-drag。
 *
 *  排法跟着下面的三栏走：.cols 用同一套宽度令牌把 左栏 / 舞台 / 右栏 的列再摆一遍，
 *  标题落在舞台那一列里、与面板的文字左缘对齐。左右两组按钮浮在这层之上：
 *  左栏开关固定在左上角，右侧两个按钮贴着右栏那一列的左缘；右栏不占列时退到右上角，
 *  给系统画的 最小化/最大化/关闭 让出 --inset-wco。 */
import { computed } from 'vue';
import { useChat } from '../stores/chat';
import { waitingSessionIds } from '../lib/perm/scope';
import UiIcon from './UiIcon.vue';

const props = defineProps<{
  title: string;
  railOpen: boolean; asideOpen: boolean; termOpen: boolean;
  /** 左栏此刻在三栏里占的列：整栏、图标条，或不占（收起、抽屉）。 */
  railCol: 'full' | 'mini' | null;
  /** 右栏此刻是否在三栏里占一列（滑出、底部面板时不占）。 */
  asideCol: boolean;
  /** 右栏开关只在对话视图里有（会话和新会话页；管理页没有右栏）。 */
  asideToggle: boolean;
  /** 设置页比对话面板宽，标题改对齐左边小节列表的图标。 */
  navTitle: boolean;
}>();
const emit = defineEmits<{ (e: 'toggle-rail'): void; (e: 'toggle-aside'): void; (e: 'toggle-term'): void }>();
const chat = useChat();

/** 「等你批准」标在左栏的会话行上；左栏收着（窄档的抽屉默认就收着）时行看不见，在它的开关上点一个信号点——
 *  没人去批，那张卡 90 秒后被自动拒绝。 */
const railWaiting = computed(() => !props.railOpen && waitingSessionIds(chat.pendingPerms).size > 0);

/** 设备间同步的状态用标题后面的一个小点表示，靠形状区分，不靠颜色：
 *  实心 = 已连接，实心闪动 = 正在同步，空心 = 已暂停，淡点 = 没有连接其它设备。 */
const syncDot = computed(() => {
  // Y3：暂停优先于三态。暂停是用户主动设的，别让它伪装成「未连接」
  if (chat.syncPaused) return { k: 'paused', t: '已暂停设备间同步' };
  if (chat.syncState === 'syncing') return { k: 'syncing', t: '正在与其它设备同步' };
  if (chat.syncState === 'idle') return { k: 'on', t: '已连接其它设备' };
  return { k: 'off', t: '未连接其它设备' };
});
</script>

<template>
  <header class="bar" :class="{ 'no-rail': !props.railCol, 'no-aside': !props.asideCol, nav: props.navTitle }">
    <div class="cols">
      <div v-if="props.railCol" class="c-rail" :class="props.railCol"></div>
      <div class="c-stage">
        <div class="mid">
          <h1 class="ttl">{{ props.title }}</h1>
          <span class="dot" :class="syncDot.k" role="img" :aria-label="syncDot.t" :title="syncDot.t"></span>
        </div>
      </div>
      <div v-if="props.asideCol" class="c-aside"></div>
    </div>

    <div class="left">
      <button
        class="ib" type="button" :aria-pressed="props.railOpen" :title="railWaiting ? '侧栏：有会话等你批准' : '侧栏'"
        :aria-label="props.railOpen ? '收起左侧栏' : railWaiting ? '展开左侧栏，有会话等你批准' : '展开左侧栏'" @click="emit('toggle-rail')"
      >
        <UiIcon :name="props.railOpen ? 'panelOn' : 'panel'" :size="16" />
        <span v-if="railWaiting" class="sig-dot"></span>
      </button>
    </div>
    <div class="right">
      <button class="ib" type="button" :aria-pressed="props.termOpen" title="终端" :aria-label="props.termOpen ? '收起终端' : '打开终端'" @click="emit('toggle-term')">
        <UiIcon name="terminal" :size="16" />
      </button>
      <button v-if="props.asideToggle" class="ib" type="button" :aria-pressed="props.asideOpen" title="工作台" :aria-label="props.asideOpen ? '收起右侧面板' : '展开右侧面板'" @click="emit('toggle-aside')">
        <UiIcon :name="props.asideOpen ? 'asideOn' : 'aside'" :size="16" />
      </button>
    </div>
  </header>
  <!-- W2b-3 断线横幅：标题栏下方独立一行，走正常流、不设层级，舞台随之下移一行，不压住任何内容。
       重启的是整个应用（主进程 app:relaunch）。 -->
  <div v-if="chat.connection === 'lost'" class="banner lost" role="alert">
    <UiIcon name="alert" :size="16" />
    <span class="lmsg">与后台服务的连接已断开。进行中的任务可能已中止，新的操作不会执行。</span>
    <!-- F06：自动重连用尽而引擎进程还在时，先给一次手动重连，不必重启整个应用 -->
    <button v-if="chat.linkRetryable" class="f-btn" type="button" @click="chat.retryConnection()">重新连接</button>
    <button class="f-btn primary" type="button" @click="chat.relaunchApp()">重启应用</button>
  </div>
  <!-- F06 重连中：同样是标题栏下方独立一行、走正常流。引擎里的任务还在跑，所以不说「已中止」；
       运行条、权限卡、已流出的正文都留着，发送 / 批准 / 停止 / 换会话在连上之前不执行。 -->
  <div v-else-if="chat.connection === 'reconnecting'" class="banner reconn" role="status">
    <UiIcon name="refresh" :size="16" />
    <span class="lmsg">与后台服务的连接中断，正在重新连接（第 {{ chat.link?.attempt ?? 1 }} / {{ chat.link?.maxAttempts ?? 1 }} 次）。进行中的任务仍在后台继续，重连后恢复显示。</span>
  </div>
</template>

<style scoped>
.bar {
  position: relative; height: var(--h-topbar); flex: 0 0 auto;
  -webkit-app-region: drag; user-select: none;
}
/* 与 AppShell 的 .body 同一套列：同样的左右留白、同样的列宽和列距 */
.cols { height: 100%; display: flex; gap: var(--gap); padding: 0 var(--gap); }
.c-rail { flex: 0 0 var(--w-rail); }
.c-rail.mini { flex-basis: var(--w-rail-mini); }
.c-aside { flex: 0 0 var(--w-aside); }
.c-stage { flex: 1; min-width: 0; display: flex; justify-content: center; }
/* 与面板同宽、同样居中，再让出面板的内留白：标题的左缘就是面板里文字的左缘 */
.mid {
  width: min(100%, var(--w-stage)); min-width: 0;
  display: flex; align-items: center; gap: 10px; padding-left: var(--pad-pane);
}
/* 左栏不占列时，标题要让开固定在左上角的开关；右栏不占列时，让开右上角的按钮和系统按钮 */
.bar.nav .mid { width: min(100%, var(--w-settings)); padding-left: var(--sp-3); }
.bar.no-rail .mid { padding-left: max(var(--pad-pane), 52px); }
.bar.no-aside .mid { padding-right: calc(76px + var(--inset-wco)); }
.ttl {
  min-width: 0; font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-bd);
  color: var(--c-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; background: var(--c-ink-2); }
.dot.syncing { animation: dm-think-pulse 1.4s ease-in-out infinite; }
.dot.paused { background: none; box-shadow: inset 0 0 0 1.5px var(--c-ink-2); }
.dot.off { background: var(--c-ink-4); }

.left, .right {
  position: absolute; top: 0; height: 100%; display: flex; align-items: center; gap: 6px;
  -webkit-app-region: no-drag;
}
.left { left: calc(var(--gap) + 12px); }
.right { left: calc(100% - var(--gap) - var(--w-aside) + 16px); }
.bar.no-aside .right { left: auto; right: calc(var(--gap) + var(--inset-wco)); }
.ib {
  position: relative; width: var(--h-ctl); height: var(--h-ctl); border-radius: var(--r-s);
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--c-ink-2); padding: 0;
}
/* 信号点压在图标的右上角；从按钮中心量，触屏上按钮变大也还贴着图标 */
.ib .sig-dot { position: absolute; top: calc(50% - 12px); left: calc(50% + 4px); }
.ib:hover { background: var(--c-bg-2); color: var(--c-ink); }

/* 断线与重连横幅：不透明的纸垫底，上面一层语义浅色。不在拖拽区里，按钮点得到。 */
.banner {
  flex: 0 0 auto; margin: 0 var(--gap) var(--sp-2);
  display: flex; align-items: center; gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3) var(--sp-2) var(--sp-4); border-radius: var(--r-s);
}
.banner :deep(svg) { flex: 0 0 auto; }
.lmsg { flex: 1; min-width: 0; font-size: var(--t-item-size); line-height: var(--t-item-lh); }
.lost { background: linear-gradient(var(--c-err-soft), var(--c-err-soft)), var(--c-bg); color: var(--c-err); }
.reconn { background: linear-gradient(var(--c-warn-soft), var(--c-warn-soft)), var(--c-bg); color: var(--c-warn); }
</style>
