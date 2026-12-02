<script setup lang="ts">
/** 一次委派的入口：对话流里（StageChat 的历史回合、LiveTurn 的实时回合）和右栏「子代理」分组里都是这一行，点了在分栏里打开它的面板。
 *  只吃 props：标题、此刻的状态（宿主经 agentState 算好，「有没有卡在等」只有读得到待批卡的宿主知道）、是不是正开着；
 *  bare：行里不写小字「子代理」（右栏的分组头已经写了），宽度留给标题。
 *  状态靠行首的形状和行尾的字：进行中、等你批准是实心点，完成是对勾，待开始是空心圈，失败与已中断不画形状只写字。
 *  只用墨色两档：余烬橙只给「有东西等你动手」的批准条，这一行的「等你批准」是字，不是信号。 */
import { AGENT_STATE_TEXT, type AgentState } from '../lib/agents/collect';
import UiIcon from './UiIcon.vue';

const props = defineProps<{ title: string; state: AgentState; current: boolean; bare?: boolean }>();
const emit = defineEmits<{ (e: 'open'): void }>();
</script>

<template>
  <button type="button" class="agent-row" :class="{ on: props.current, bare: props.bare }" :aria-current="props.current ? 'true' : undefined" @click="emit('open')">
    <!-- 读屏按内容读出「子代理 标题 状态」；行首形状只是图形，状态词已经说了 -->
    <span class="amark" aria-hidden="true">
      <UiIcon v-if="props.state === 'ok'" name="check" :size="12" />
      <span v-else-if="props.state === 'queued'" class="aring"></span>
      <span v-else-if="props.state === 'running' || props.state === 'waiting'" class="adot"></span>
    </span>
    <span v-if="!props.bare" class="akind">子代理</span>
    <span class="atitle">{{ props.title }}</span>
    <span class="astate">{{ AGENT_STATE_TEXT[props.state] }}</span>
  </button>
</template>

<style scoped>
.agent-row {
  display: grid; grid-template-columns: 14px auto minmax(0, 1fr) auto; align-items: center; column-gap: 10px;
  width: 100%; min-height: var(--h-row); padding: 0 var(--sp-3); border-radius: var(--r-s);
  text-align: left; color: var(--c-ink); cursor: pointer;
}
.agent-row.bare { grid-template-columns: 14px minmax(0, 1fr) auto; }
.agent-row:hover { background: var(--c-bg-1); }
/* 正在面板里打开的这一行：靠底和字重认出来，不靠颜色 */
.agent-row.on { background: var(--c-bg-2); }
.agent-row.on .atitle { font-weight: var(--w-bd); }
.amark { display: flex; align-items: center; justify-content: center; color: var(--c-ink); }
.amark :deep(svg) { stroke-width: 2.2; }
.adot, .aring { width: 7px; height: 7px; border-radius: 50%; }
.adot { background: var(--c-ink); }
.aring { border: 1.5px solid var(--c-ink-2); }
.akind { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); white-space: nowrap; }
.atitle { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--t-body-size); line-height: var(--t-body-lh); }
.astate { font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink-2); white-space: nowrap; }
/* 窄档放不下一行：标题最多两行，状态词换到标题下面 */
[data-tier="narrow"] .agent-row { grid-template-columns: 14px auto minmax(0, 1fr); padding-block: 6px; }
[data-tier="narrow"] .agent-row.bare { grid-template-columns: 14px minmax(0, 1fr); }
[data-tier="narrow"] .atitle { white-space: normal; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
[data-tier="narrow"] .astate { grid-column: -2; }
</style>
