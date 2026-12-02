<script setup lang="ts">
/** 子代理面板的取数外壳（照 ChangeReview.vue）：从父会话记录还原这一行，读它自己的过程，交给展示件 AgentPaneView。
 *
 *  过程按 SUBAGENT_MESSAGES_METHOD 直接取（不经 store：它只在这个面板里用）。什么时候重取：
 *  它的记录又落了一条（agentNow[key].rev 变了）、这一行的状态变了（开始、做完、结果到了）、重连后的整体刷新（refreshTick）。
 *  每次取数领一张号，应答回来时号已经不是最新的（期间换了条目、又发了一次）就丢掉：旧应答盖掉新的，过程会倒退一截。
 *  换会话时外壳把面板关掉，这里不用管。 */
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import type { RawMessage } from '@shared/types';
import { SUBAGENT_MESSAGES_METHOD, type SubagentMessagesParams } from '@shared/subagent';
import { rpc } from '../rpc';
import { useChat } from '../stores/chat';
import { agentState, collectAgents } from '../lib/agents/collect';
import { useLastTurnLive } from '../lib/steps/live';
import AgentPaneView from './AgentPaneView.vue';

/** agentKey：要看的那个子代理。waiting：当前会话有它要的卡在等——由读得到待批卡的外壳算好传进来。 */
const props = defineProps<{ agentKey: string; waiting: boolean }>();
const emit = defineEmits<{ (e: 'close'): void }>();
const chat = useChat();

const lastTurnLive = useLastTurnLive(chat);
const found = computed(() => collectAgents(chat.messages, chat.toolCards, lastTurnLive.value).find(r => r.key === props.agentKey));
// 这一行暂时不在列表里时留着上一次的样子：回合收尾先清掉实时卡、历史随后才取回来，中间有一段两边都没有它；
// 这段历史被改写掉了也一样。面板不变成一块空白，× 和「返回对话」一直在。换了一行就不留上一行的
const row = shallowRef(found.value);
watch([found, () => props.agentKey], ([r, key]) => { if (r || row.value?.key !== key) row.value = r; });
const state = computed(() => row.value && agentState(row.value, chat.agentNow[props.agentKey], props.waiting));

const messages = ref<RawMessage[] | null | undefined>(undefined);
const error = ref('');
let ticket = 0;

async function load(): Promise<void> {
  const r = row.value;
  if (!r) return;
  const mine = ++ticket;
  const params: SubagentMessagesParams = { sessionId: chat.activeId, messageId: r.messageId, index: r.index };
  try {
    const res = await rpc.call<{ messages: RawMessage[] | null }>(SUBAGENT_MESSAGES_METHOD, params);
    if (mine !== ticket) return;
    messages.value = res.messages; error.value = '';
  } catch (e) {
    if (mine !== ticket) return;
    error.value = e instanceof Error ? e.message : String(e);
  }
}
onMounted(() => { void load(); });
// 换了一行、它又落了一条、状态变了、重连后的整体刷新，合在一个侦听里：换行时 rev 多半也跟着变，分开写会为同一次换行读两遍。
// 各来源分开列：写成一个返回新数组的 getter 的话，store 里随便哪处一变（别的子代理落了消息）都算「变了」
watch([() => props.agentKey, () => chat.agentNow[props.agentKey]?.rev, state, () => chat.refreshTick], ([key], [prevKey]) => {
  if (key !== prevKey) { messages.value = undefined; error.value = ''; }
  void load();
});
// 模板里展示件按 agentKey 换一份（:key）：任务的收起、滚动位置、正文的解析缓存都是上一个子代理的
</script>

<template>
  <AgentPaneView
    v-if="row && state" :key="props.agentKey"
    :call="row" :state="state" :messages="messages" :error="error" @close="emit('close')"
  />
</template>
