<script setup lang="ts">
/** 正在做的回合头上那一行：「正在处理 · 已用 X」。回合的过程这时是展开的；做完后由历史回合接过去，变成收起的「已完成 · 用时 X」（StageChat）。
 *  挂在对话流里那个回合的用户消息下面（StageChat），不放进 LiveTurn：经快照接上的回合，已经落库的那一段画在历史回合里、排在 LiveTurn 前面，
 *  放进 LiveTurn 的话这一行会夹在过程中间。时钟单独成一个组件，每秒刷新的只有这一行，不连带重画对话流。 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { lastTurnStart, isResultCarrier } from '../lib/steps/status';
import { formatDuration } from '../lib/time/duration';

const chat = useChat();
// 时钟只刷新标签，正文仍由显示快照驱动并缓存解析。
const shownAt = ref(Date.now() / 1000), now = ref(shownAt.value);
let elapsedTimer: ReturnType<typeof setInterval> | undefined;
function stopClock(): void {
  if (elapsedTimer !== undefined) clearInterval(elapsedTimer);
  elapsedTimer = undefined;
}
watch(() => [chat.activeId, chat.runOf[chat.activeId]?.runId, chat.runOf[chat.activeId]?.generation], () => {
  shownAt.value = now.value = Date.now() / 1000;
});
watch(() => chat.running, running => {
  stopClock();
  if (!running) return;
  now.value = Date.now() / 1000;
  elapsedTimer = setInterval(() => { now.value = Date.now() / 1000; }, 1000);
}, { immediate: true, flush: 'sync' });
const elapsed = computed(() => {
  const user = chat.messages[lastTurnStart(chat.messages)];
  const start = user?.role === 'user' && !isResultCarrier(user) && typeof user.createdAt === 'number' ? user.createdAt : shownAt.value;
  return formatDuration(now.value - start);
});
onBeforeUnmount(stopClock);
</script>

<template>
  <div v-if="chat.running && elapsed" class="live-head t-aux"><span>正在处理</span><span class="turn-elapsed tnum">已用 {{ elapsed }}</span></div>
</template>

<style scoped>
/* 与做完后收起的那一行（StageChat 的 .fold-head）同一种样子：小字，两段之间一个间隔点，下面一条细线 */
.live-head {
  display: flex; flex-wrap: wrap; align-items: center; max-width: var(--w-measure); min-height: var(--h-mini);
  padding-bottom: var(--sp-2); border-bottom: 1px solid var(--c-line); color: var(--c-ink-3); white-space: nowrap;
}
.live-head > span + span::before { content: '·'; margin: 0 var(--sp-2); }
</style>
