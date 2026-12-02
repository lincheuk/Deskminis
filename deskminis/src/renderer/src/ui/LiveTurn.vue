<script setup lang="ts">
/** 实时正文与思考只在这个回合订阅，历史会话不随增量更新。 */
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue';
import { useChat } from '../stores/chat';
import { parseLiveMarkdown } from '../lib/markdown/parse';
import { showLiveReasoning } from '../lib/reasoning';
import { stepStatus, listedInFlow } from '../lib/steps/status';
import { permsOf } from '../lib/perm/scope';
import { agentCall, agentState } from '../lib/agents/collect';
import { SUBAGENT_TOOL_NAME } from '@shared/subagent';
import MarkdownView from '../components/MarkdownView.vue';
import ThinkBlock from './ThinkBlock.vue';
import StepGroup from './StepGroup.vue';
import AgentRow from './AgentRow.vue';

/** agent：分栏里正开着的子代理（agentKey）。agent 事件：点了一行委派，经 StageChat 交给外壳。 */
const props = withDefaults(defineProps<{ agent?: string | null }>(), { agent: null });
const emit = defineEmits<{ (e: 'content'): void; (e: 'agent', key: string): void }>();
const chat = useChat();
// 增量各在一个任务里到达，只让显示快照每帧更新一次，避免反复解析、排版。
const display = shallowRef({ text: chat.streamingText, thinking: chat.streamingThinking });
let displayFrame: number | undefined;
function cancelDisplay(): void {
  if (displayFrame !== undefined) cancelAnimationFrame(displayFrame);
  displayFrame = undefined;
}
function publishDisplay(): void {
  cancelDisplay();
  const text = chat.streamingText, thinking = chat.streamingThinking;
  if (text === display.value.text && thinking === display.value.thinking) return;
  display.value = { text, thinking };
  emit('content');
}
/** 回合卡在批准条上时等的是用户、不是模型：不说「正在思考」，批准条自己会说。 */
const permsHere = computed(() => permsOf(chat.pendingPerms, chat.activeId));
const awaitingYou = computed(() => permsHere.value.length > 0);
const streamNodes = computed(() => display.value.text ? parseLiveMarkdown(display.value.text) : null);
/** 步骤块有没有按它判，不按 toolCards：卡片全是不列的步骤（见 listedInFlow）时不留一个空的步骤组。 */
const liveSteps = computed(() => chat.toolCards.map(c => ({
  name: c.name, title: c.title || c.name,
  status: stepStatus(c.success === undefined ? undefined : c, true),
  output: c.output ?? null, input: c.input,
})).filter(s => listedInFlow(s.name, s.status)));
/** 步骤卡里的委派：这个回合派出去的子代理，各画成一行入口（不进步骤组，listedInFlow 已把它们滤掉）。
 *  身份是卡上 toolStart 带来的位置；入参是合法 JSON 由引擎保证（同 lib/agents/collect）。 */
const liveAgents = computed(() => {
  const waiting = new Set(permsHere.value.map(p => p.agent?.key));
  return chat.toolCards.filter(c => c.name === SUBAGENT_TOOL_NAME).map((c) => {
    const call = agentCall(c.messageId!, c.index!, JSON.parse(c.input!), c.success === undefined ? undefined : c, true, true);
    return { key: call.key, title: call.title, pending: call.status === 'pending', state: agentState(call, chat.agentNow[call.key], waiting.has(call.key)) };
  });
});
/** 有委派的结果还没到：主代理在等子代理，那几行的「进行中」「待开始」已经说了，不再说「正在思考」。
 *  经快照接上的回合（尾巴模式）不建步骤卡：派出去的委派在历史最后那条 assistant 消息里，整批的结果落库前它一直是最后一条。 */
const delegating = computed(() => {
  if (liveAgents.value.some(a => a.pending)) return true;
  const last = chat.messages[chat.messages.length - 1];
  return last?.role === 'assistant' && last.parts.some((p: { type?: unknown; value?: { name?: unknown } }) => p?.type === 'toolUse' && p.value?.name === SUBAGENT_TOOL_NAME);
});
watch(() => [chat.streamingText, chat.streamingThinking] as const, ([text, thinking], [oldText, oldThinking]) => {
  // 清空、替换与终态不能晚一帧，否则会留下旧运行的尾巴；只有连续增长才合帧。
  if (!chat.running || !text.startsWith(oldText) || !thinking.startsWith(oldThinking)) {
    publishDisplay();
  } else if (displayFrame === undefined) {
    displayFrame = requestAnimationFrame(publishDisplay);
  }
}, { flush: 'sync' });
watch(() => [chat.activeId, chat.engineEpoch, chat.runOf[chat.activeId]?.runId,
  chat.runOf[chat.activeId]?.generation, chat.running, chat.midRun, chat.joinedTail] as const,
  publishDisplay, { flush: 'sync' });
onBeforeUnmount(cancelDisplay);
</script>

<template>
  <section class="turn" data-turn-id="live">
    <div v-if="chat.midRun" class="waiting" role="status">仍在运行（切换前的输出在本回合结束后显示）</div>
    <template v-else>
      <div v-if="showLiveReasoning(display.thinking)" class="ablock k-think"><ThinkBlock live :text="display.thinking" /></div>
      <div v-if="liveSteps.length" class="ablock k-steps"><StepGroup :steps="liveSteps" /></div>
      <div v-for="a in liveAgents" :key="a.key" class="ablock k-agent">
        <AgentRow class="arow" :title="a.title" :state="a.state" :current="a.key === props.agent" @open="emit('agent', a.key)" />
      </div>
      <div v-if="streamNodes" class="ablock"><MarkdownView class="t-chat" :nodes="streamNodes" /></div>
      <div v-else-if="chat.running && !awaitingYou && !delegating" class="waiting pulse">正在思考…</div>
    </template>
  </section>
</template>

<style scoped>
/* 节奏与 StageChat 的历史回合一致：块之间 20px，思考与紧随的步骤只隔 10px */
.turn { display: flex; flex-direction: column; }
.turn > * + * { margin-top: var(--sp-5); }
.turn > .k-think + .k-steps { margin-top: 10px; }
.ablock { color: var(--c-ink); }
.ablock :deep(.md) { font-size: var(--t-chat-size); line-height: var(--t-chat-lh); }
/* 与 StageChat 历史回合里的委派行同一种摆法：悬停的底伸进左右留白，字与正文左缘对齐 */
.ablock > .arow { margin-inline: calc(-1 * var(--sp-3)); width: calc(100% + 2 * var(--sp-3)); max-width: calc(var(--w-measure) + 2 * var(--sp-3)); }
.waiting { font-size: var(--t-body-size); line-height: 24px; color: var(--c-ink-3); }
/* 闪动只在两档弱文字色之间来回，不调透明度：最暗的一帧也守住 4.5:1 */
.waiting.pulse { animation: flicker 1.6s ease-in-out infinite; }
@keyframes flicker { 50% { color: var(--c-ink-2); } }
</style>
