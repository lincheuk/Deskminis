<script setup lang="ts">
/** 子代理面板的纯展示件：交给它的任务、它的过程（思考、步骤组、正文，与主对话同一套样子），没做完时的原因。
 *  不碰 rpc 与 store；取数与重取在外壳 AgentPane.vue，状态由外壳经 agentState 算好传进来。
 *  面板里没有批准条（批准条挂载就抢焦点，焦点在卡里时 Esc 就是拒绝），等批准时只在状态行说一句批准条在哪。
 *
 *  过程没有本机记录（messages 为 null）分三种，不说假话：
 *  做完了——过程只保存在发起它的设备上，给出交回的要点；被停下的——没有过程记录（头部已写「已停止」）；没做完（失败、中断）——只有那条结果的文字，
 *  任务为空被退回、没轮到就被取消的委派本来就没有过程；结果还没到——还没开始，「待开始」。 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { RawMessage } from '@shared/types';
import { AGENT_STATE_TEXT, type AgentCall, type AgentState } from '../lib/agents/collect';
import { buildTurns } from '../lib/steps/turns';
import { createHistoryMarkdownCache } from '../lib/markdown/history-cache';
import { parseMarkdown } from '../lib/markdown/parse';
import MarkdownView from '../components/MarkdownView.vue';
import ThinkBlock from './ThinkBlock.vue';
import StepGroup from './StepGroup.vue';
import UiIcon from './UiIcon.vue';

const props = defineProps<{
  call: Pick<AgentCall, 'title' | 'task' | 'status' | 'output'>;
  state: AgentState;
  /** 它的过程（子代理自己的记录）：还没取到是 undefined，这台设备上没有记录是 null。 */
  messages: RawMessage[] | null | undefined;
  /** 取过程出的错。 */
  error: string;
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const stateText = computed(() => (props.state === 'waiting' ? '等你批准，批准条在对话里' : AGENT_STATE_TEXT[props.state]));
/** 子代理还在做：过程末尾说一句「正在进行」。它已经报了结束、父的结果还没到时不算。 */
const working = computed(() => props.state === 'running' || props.state === 'waiting');

/** 过程按主对话同一个函数切（lib/steps/turns）。结果没到时它还在做，没有结果的步骤是「进行中」而不是中断。
 *  第一条是交给它的任务（user 消息），上面已经从父会话那次调用的入参显示过，这里只画助手块。 */
const markdown = createHistoryMarkdownCache();
const blocks = computed(() => (props.messages ? buildTurns(props.messages, props.call.status === 'pending', markdown) : []).flatMap(t => t.blocks));
const outputNodes = computed(() => parseMarkdown(props.call.output ?? ''));

/** 任务原文超过 6 行收起。按实际排出来的高度判（长段落折行也算行），所以要量。 */
const taskEl = ref<HTMLElement | null>(null);
const taskOpen = ref(false);
const taskLong = ref(false);
let taskObserver: ResizeObserver | undefined;
function measureTask(): void {
  const el = taskEl.value;
  if (el && !taskOpen.value) taskLong.value = el.scrollHeight > el.clientHeight + 1;
}
watch(taskEl, (el) => {
  taskObserver?.disconnect();
  if (!el) return;
  measureTask();
  taskObserver = new ResizeObserver(measureTask);
  taskObserver.observe(el);
}, { flush: 'post' });
onBeforeUnmount(() => taskObserver?.disconnect());
</script>

<template>
  <section class="apane glass" aria-label="子代理">
    <!-- 版式照示意图（示意-怎么打开和回到主对话）：并排时一行「子代理 标题 … 状态 ×」，对话一直在左边，右上角一个 × 就够；
         面板独占一屏时（中、窄档）看不到旁边的对话，第一行左边是回去的路「返回对话」、右端是状态，下面是小字「子代理」和标题 -->
    <header class="ahead">
      <button type="button" class="aback" @click="emit('close')"><UiIcon name="chevronLeft" :size="16" />返回对话</button>
      <span class="akind">子代理</span>
      <h2 class="atitle">{{ props.call.title }}</h2>
      <p class="astate" role="status">{{ stateText }}</p>
      <button type="button" class="ax" aria-label="关闭子代理面板" title="关闭" @click="emit('close')"><UiIcon name="x" :size="16" /></button>
    </header>

    <div class="abody">
      <section v-if="props.call.task" class="asec">
        <h3 class="alabel">主代理交给它的任务</h3>
        <p ref="taskEl" class="atask" :class="{ clamp: !taskOpen }">{{ props.call.task }}</p>
        <button v-if="taskLong" type="button" class="amore" :aria-expanded="taskOpen" @click="taskOpen = !taskOpen">{{ taskOpen ? '收起' : '展开全文' }}</button>
      </section>

      <p v-if="props.error" class="anote aerr">{{ props.error }}</p>
      <p v-else-if="props.messages === undefined" class="anote">正在读取…</p>
      <template v-else-if="props.messages === null">
        <section v-if="props.call.status === 'ok'" class="asec">
          <p class="anote">子代理的过程只保存在发起它的设备上</p>
          <h3 class="alabel">交回的要点</h3>
          <MarkdownView class="t-chat amd" :nodes="outputNodes" />
        </section>
        <!-- 结果还没到、本机也没有记录：头部的状态词已经说了它在哪一步（重载后分不清在做还是排队，统一写「进行中」），
             这里只说事实，不另写一个状态，免得和头部打架 -->
        <p v-else-if="props.call.status === 'pending'" class="anote">还没有过程记录</p>
        <!-- 被停下的：头部已经写了「已停止」，结果的文字只是「[已取消]」，不再抄一遍 -->
        <p v-else-if="props.call.status === 'stopped'" class="anote">没有过程记录</p>
        <p v-else-if="props.call.output" class="aresult">{{ props.call.output }}</p>
      </template>
      <section v-else class="asec">
        <h3 class="alabel">过程</h3>
        <div class="aflow">
          <template v-for="(b, i) in blocks" :key="i">
            <MarkdownView v-if="b.kind === 'text'" class="t-chat amd" :nodes="b.nodes!" />
            <ThinkBlock v-else-if="b.kind === 'think'" :text="b.text!" />
            <StepGroup v-else-if="b.kind === 'steps'" :steps="b.steps!" />
          </template>
          <p v-if="working" class="anote pulse">正在进行</p>
          <!-- 没做完：过程停在哪是上面那些，为什么停在这一句（如「已达最大回合数 30」）。被停下的不写：头部的「已停止」就是原因 -->
          <p v-else-if="props.call.status !== 'ok' && props.call.status !== 'pending' && props.call.status !== 'stopped' && props.call.output" class="aresult">{{ props.call.output }}</p>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
/* 玻璃画在不滚动的外层，里面的 .abody 才滚（玻璃层是绝对定位的，放进滚动容器会跟着内容跑掉） */
.apane { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ahead {
  flex: 0 0 auto; display: grid; align-items: center; column-gap: var(--sp-3); row-gap: var(--sp-1);
  grid-template-columns: auto minmax(0, 1fr) auto auto; grid-template-areas: "kind title state x";
  padding: 14px min(var(--pad-pane), 40px) var(--sp-3);
}
.akind { grid-area: kind; font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); white-space: nowrap; }
/* 标题最多两行，再长截断：完整的标题在对话里那一行和任务原文里都看得到 */
.atitle {
  grid-area: title; font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-bd); color: var(--c-ink);
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere;
}
.astate { grid-area: state; font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink-2); text-align: end; }
.ax {
  grid-area: x; width: var(--h-round); height: var(--h-round); margin-right: calc(-1 * var(--sp-2));
  display: inline-flex; align-items: center; justify-content: center; border-radius: var(--r-s); color: var(--c-ink-2);
}
.ax:hover { background: var(--c-bg-2); color: var(--c-ink); }
.aback {
  display: none; grid-area: back; justify-self: start; align-items: center; gap: var(--sp-1);
  height: 44px; padding: 0 var(--sp-3) 0 var(--sp-1); margin-left: calc(-1 * var(--sp-1)); border-radius: var(--r-s);
  font-size: var(--t-body-size); font-weight: var(--w-md); color: var(--c-ink);
}
.aback:hover { background: var(--c-bg-2); }
/* 中、窄档面板独占一屏：第一行「返回对话」与状态词，下面小字「子代理」、标题（大一号）；没有 × */
[data-tier="narrow"] .ahead, [data-tier="medium"] .ahead {
  grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "back state" "kind kind" "title title";
  padding-top: var(--sp-2);
}
[data-tier="narrow"] .aback, [data-tier="medium"] .aback { display: inline-flex; }
[data-tier="narrow"] .ax, [data-tier="medium"] .ax { display: none; }
[data-tier="narrow"] .atitle, [data-tier="medium"] .atitle { font-size: var(--t-h1-size); line-height: var(--t-h1-lh); font-weight: var(--t-h1-w); }

.abody {
  flex: 1 1 auto; min-height: 0; overflow-y: auto;
  display: flex; flex-direction: column; gap: var(--sp-6);
  padding: var(--sp-2) min(var(--pad-pane), 40px) var(--sp-8);
}
.asec { display: flex; flex-direction: column; gap: var(--sp-2); min-width: 0; }
.alabel { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); font-weight: var(--w-bd); color: var(--c-ink-2); }
.atask {
  max-width: var(--w-measure); font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink);
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.atask.clamp { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 6; overflow: hidden; }
.amore {
  align-self: flex-start; height: var(--h-ctl); padding: 0 var(--sp-2); margin-left: calc(-1 * var(--sp-2)); border-radius: var(--r-xs);
  font-size: var(--t-item-size); color: var(--c-ink-2); cursor: pointer;
}
.amore:hover { background: var(--c-bg-2); color: var(--c-ink); }
/* 过程：块之间的节奏与主对话的回合一致 */
.aflow { display: flex; flex-direction: column; gap: var(--sp-5); min-width: 0; }
.amd { max-width: var(--w-measure); color: var(--c-ink); }
.anote { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }
.aerr { color: var(--c-err); overflow-wrap: anywhere; }
/* 闪动只在两档文字色之间来回，不调透明度：最暗的一帧也守住对比度 */
.anote.pulse { animation: agent-flicker 1.6s ease-in-out infinite; }
@keyframes agent-flicker { 50% { color: var(--c-ink); } }
.aresult { max-width: var(--w-measure); font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
