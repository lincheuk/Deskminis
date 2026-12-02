<script setup lang="ts">
/** V1：批准条（非模态）。贴在输入行上方、和它同在一块玻璃里，不进对话流、不盖对话：
 *  用户要一边看上面的内容一边决定放不放行，所以它只是两行，不是一张大面板。
 *
 *  **这是 T 波换壳时漏掉的最严重一块**：默认档位就是「每次确认」，
 *  没有它，agent 一请求权限就无声卡死到超时——界面看着在跑，其实永远没有下文。
 *
 *  三条不能动的规矩（逐条有来由）：
 *  ① 路径/命令**逐字完整**、可换行、绝不省略号截断——看不全就没法判断该不该批准，
 *     那批准条就白出了；
 *  ② 倒计时**纯显示**：超时判定权在 minisd（它广播 permission.resolved(reason=timeout)），
 *     组件自判会与后端广播打架；
 *  ③ shell 卡遇到桥命令要**双段告知**：一次批准同时放行 shell 与桥类目，
 *     不说清楚就是静默扩权。 */
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useChat } from '../stores/chat';
import { permTitle, permTriggerLabel } from '../lib/perm/copy';
import { remainSeconds, countdownTone } from '../lib/perm/countdown';
import { diffLines, countAddDel } from '../lib/diff/lcs';
import UiDiff from './UiDiff.vue';
import type { AgentRef } from '@shared/subagent';

const props = defineProps<{
  perm: {
    requestId: string; detail: string; kind: string; toolTitle: string;
    timeoutMs?: number; riskClass?: string; bridgeTriggers?: string[]; deadlineMs?: number;
    preview?: { oldText: string; newText: string };
    note?: string;
    /** 子代理要的卡：是哪个子代理。标题前写明，读屏与三个按钮的说明跟着带上；授权照旧落在父会话名下。 */
    agent?: AgentRef;
  };
}>();
const chat = useChat();

const card = ref<HTMLElement | null>(null);
const titleId = computed(() => 'perm-' + encodeURIComponent(props.perm.requestId) + '-title');
const detailId = computed(() => 'perm-' + encodeURIComponent(props.perm.requestId) + '-detail');
const announcement = ref('');
onMounted(async () => {
  await nextTick();
  announcement.value = '需要你的批准：' + title.value;
  const active = document.activeElement as HTMLElement | null;
  if (active?.matches('input, textarea, select') || active?.isContentEditable || active?.closest('[role="textbox"]')) return;
  // 同时等着好几张时只有最早那张要焦点：它最先超时，也是这一段里露在最上面的那张。
  // 后到的再抢，这一段会被卷到它那里、把前面的卷走，Esc 拒掉的也成了刚到的那张
  if (card.value?.previousElementSibling) return;
  card.value?.focus();
});
function onEscape(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229 || chat.connection !== 'ok' || !card.value?.contains(document.activeElement)) return;
  e.preventDefault(); e.stopPropagation();
  void chat.respondPerm(props.perm.requestId, 'deny');
}
const title = computed(() => (props.perm.agent ? `子代理「${props.perm.agent.title}」` : '') + permTitle(props.perm.kind));
const isDanger = computed(() => props.perm.riskClass === 'danger');

const nowMs = ref(Date.now());
const tick = setInterval(() => { nowMs.value = Date.now(); }, 1000);
onUnmounted(() => clearInterval(tick));
const remain = computed(() => remainSeconds(props.perm.deadlineMs ?? nowMs.value, nowMs.value));
const tone = computed(() => countdownTone(remain.value));
const spokenRemain = computed(() => remain.value > 0 ? '剩余约 ' + (Math.ceil(remain.value / 10) * 10) + ' 秒' : '等待后台处理超时');

/** 档位预选：只有本会话沿用高亮「本会话允许」，其它档高亮「允许」。 */
const preselect = computed<'allow-once' | 'allow-session'>(() =>
  chat.permTier === 'session' ? 'allow-session' : 'allow-once');

const lines = computed(() => (props.perm.preview ? diffLines(props.perm.preview.oldText, props.perm.preview.newText) : []));
const counts = computed(() => countAddDel(lines.value));
</script>

<template>
  <div ref="card" class="perm" role="region" tabindex="-1"
       :aria-labelledby="titleId" :aria-describedby="detailId" @keydown.esc="onEscape">
    <span class="sr-only" aria-live="polite">{{ announcement }}</span>
    <div class="h">
      <!-- 命令跟在标题后面；放不下就整块换到标题下面一行，再长才在块里折行 -->
      <div class="lead">
        <span class="head" :class="{ who: perm.agent }">
          <span class="sig-dot halo" aria-hidden="true"></span>
          <span :id="titleId" class="title">{{ title }}</span>
          <span v-if="perm.toolTitle" class="why">{{ perm.toolTitle }}</span>
        </span>
        <code :id="detailId" class="cmd">{{ perm.detail }}</code>
      </div>
      <!-- 拒绝排在最前：批准条自己拿到焦点后，Tab 一下落到的是不放行。
           F06：重连期间不批——答复发不出去，发出去结果也未知。条留着，连上之后再选 -->
      <div class="btns">
        <button class="f-btn pb" type="button" :disabled="chat.connection !== 'ok'" :aria-label="'拒绝：' + title" :aria-describedby="detailId" @click="chat.respondPerm(perm.requestId, 'deny')">拒绝</button>
        <button class="f-btn pb" :class="{ pre: preselect === 'allow-session' }" type="button" :disabled="chat.connection !== 'ok'"
                :aria-label="'本会话允许：' + title" :aria-describedby="detailId" @click="chat.respondPerm(perm.requestId, 'allow-session')">本会话允许</button>
        <button class="f-btn signal pb" :class="{ pre: preselect === 'allow-once' }" type="button" :disabled="chat.connection !== 'ok'"
                :aria-label="'允许：' + title" :aria-describedby="detailId" @click="chat.respondPerm(perm.requestId, 'allow-once')">允许</button>
      </div>
    </div>

    <div class="sub">
      <!-- W1b-2：数据根里的操作说明这次动的是什么（应用配置 / 其它会话 / 会话数据库…）。
           整句换行不截断——说明被省略号吃掉一半，就看不出该不该批 -->
      <p class="note"><strong v-if="isDanger" class="risk">高风险操作</strong>{{ perm.note }}</p>
      <span class="cd tnum" :class="tone" aria-hidden="true">{{ remain > 0 ? remain + ' 秒后自动拒绝' : '即将自动拒绝' }}</span>
      <span class="sr-only" role="timer" aria-live="polite">{{ spokenRemain }}</span>
    </div>

    <div v-if="perm.bridgeTriggers?.length" class="trig">
      <span class="tk">此命令将触发：</span>
      <span v-for="t in perm.bridgeTriggers" :key="t" class="tv">{{ permTriggerLabel(t) }}</span>
    </div>

    <UiDiff v-if="perm.preview" :lines="lines" :add-count="counts.add" :del-count="counts.del" />

    <div v-if="chat.connection !== 'ok'" class="wait">正在重新连接，连上后再选择</div>
  </div>
</template>

<style scoped>
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
/* 一条贴在输入行上方的色带：不盖对话、不另起卡片，用户要一边看上面的内容一边决定放不放行 */
.perm {
  container-type: inline-size;
  display: flex; flex-direction: column; gap: var(--sp-2);
  padding: var(--sp-3) var(--sp-3) var(--sp-3) var(--pad-pane);
  background: var(--c-strip); box-shadow: inset 0 1px 0 var(--c-strip-edge);
}

/* 第一行：标题与原因、命令、三个按钮 */
.h { display: flex; align-items: center; gap: var(--sp-2) var(--sp-4); min-height: var(--h-row); }
.lead { flex: 1 1 auto; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-1) var(--sp-4); }
.head { display: flex; flex-wrap: wrap; align-items: center; column-gap: 10px; min-width: 0; }
/* 信号点落在文字左侧的留白里，离文字 10px；留白窄时往里收，离条边至少 10px */
.head > .sig-dot { margin-left: calc(-1 * min(18px, var(--pad-pane) - 10px)); }
.title { font-size: var(--t-h2-size); line-height: var(--t-body-lh); font-weight: var(--w-bd); color: var(--c-ink); white-space: nowrap; }
/* 带子代理标题的那种可能很长：标题占满信号点后面那一行、在里面折行，不撑出条外，信号点也不会被挤到上面单独一行；原因换到下一行 */
.head.who .title { flex: 1 1 0; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.head.who .why { flex: 1 1 100%; }
.why { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }
/* ① 逐字完整、可换行、绝不截断：看不全就没法判断该不该批准 */
.cmd {
  min-width: 0; max-width: 100%;
  min-height: var(--h-ctl); padding: 3px 10px; border-radius: var(--r-xs); background: var(--c-chip);
  font-family: var(--f-mono); font-size: var(--t-h2-size); line-height: var(--t-body-lh); font-weight: var(--w-md);
  color: var(--c-ink); white-space: pre-wrap; word-break: break-all;
}
.btns { flex: 0 0 auto; display: flex; flex-wrap: wrap; gap: 6px; }
/* 档位预选：不替用户按，只把「按这里多半对」标出来。允许本来就是信号色，只有本会话允许需要描深 */
.pb.pre:not(.signal) { box-shadow: inset 0 0 0 1px var(--c-ink); font-weight: var(--w-bd); }

/* 第二行：说明与倒计时。② 倒计时只是显示，快到时加重字重，不变色 */
.sub {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--sp-1) var(--sp-4);
  font-size: var(--t-item-size); line-height: var(--t-aux-lh); color: var(--c-ink-2);
}
.note { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
/* 高风险是必须表意的地方：这一句用错误色，其余说明照旧是安静的次级墨色 */
.risk { margin-right: var(--sp-2); font-weight: var(--w-bd); color: var(--c-err); }
.cd { margin-left: auto; white-space: nowrap; }
.cd.urgent { font-weight: var(--w-bd); }

/* ③ 桥命令的双重告知：一次批准同时放行 shell 与桥类目，字重压住，不能一眼带过 */
.trig { display: flex; flex-wrap: wrap; font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink); }
.tk { font-weight: var(--w-bd); }
.tv:not(:last-child)::after { content: '、'; }

.wait { font-size: var(--t-item-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); }

/* 窄（约 620 以下）：标题与原因一行、命令一行、三个按钮等宽排满一行 */
@container (max-width: 620px) {
  .h { flex-direction: column; align-items: stretch; }
  .lead { flex-direction: column; align-items: flex-start; gap: var(--sp-2); }
  .btns > .f-btn { flex: 1 1 0; }
}
</style>
