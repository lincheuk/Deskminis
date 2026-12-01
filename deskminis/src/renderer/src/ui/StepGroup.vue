<script setup lang="ts">
/** T 波：工具调用折叠组（AionUi「View Steps」的中文位）。
 *  旧 UI 把每次工具调用摊成一条独立胶囊行，十几步下来正文被切得七零八落；
 *  这里只留安静的小字行：步数不多时每步一行（标题 + 行尾状态），多了收成一行摘要；
 *  整块是一个开关，点开才有参数、输出、差分——**对话的主角是对话**。 */
import { computed, ref } from 'vue';
import UiIcon from './UiIcon.vue';
import UiDiff from './UiDiff.vue';
import { extractEditPair } from '../lib/diff/payload';
import { diffLines, countAddDel } from '../lib/diff/lcs';
import type { StepStatus } from '../lib/steps/status';

/** status 由调用方经 lib/steps/status 的 stepStatus 算好：ok / failed 看结果，interrupted 是回合已不在跑却没有结果，
 *  pending 是所在回合还在跑、结果没到，画成闪动的小点与成功的对勾区分。 */
interface Step { name: string; title: string; status: StepStatus; output?: string | null; input?: string }
const props = defineProps<{ steps: Step[]; live?: boolean }>();
const open = ref(false);
/** 收起时直接列出各步的上限；再多就只给一行摘要，免得步骤行盖过正文。 */
const LIST_MAX = 5;
const statusLabel: Record<StepStatus, string> = { pending: '进行中', ok: '成功', failed: '失败', interrupted: '已中断 · 结果未知' };
const failed = () => props.steps.filter(s => s.status === 'failed').length;
/** W2b-11a：没等到结果、回合已经不在跑的步骤（引擎崩溃、强退时正在执行的那几步）。单独计数、单独画：
 *  它不是失败（工具可能已经做完了，只是结果没落库），更不是成功，行尾照实写「已中断 · 结果未知」。 */
const interrupted = () => props.steps.filter(s => s.status === 'interrupted').length;

/** 参数区：单行 JSON 人眼读不了，pretty 打印；不是 JSON 就原样给（别把坏载荷吞成空白）。 */
function pretty(raw?: string | null): string {
  if (raw == null || raw === '') return '';
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return String(raw); }
}

/** 展开内容预先算好，并且**只在展开时算**：diffLines 是 LCS，
 *  写进模板等于每次重渲染重跑一遍；实时回合里 steps 每来一个事件就变一次，
 *  收起状态下算了也没人看。 */
const views = computed(() => (open.value ? props.steps : []).map(s => {
  const pair = s.name === 'file_edit' ? extractEditPair(s.input ?? null) : null;
  const lines = pair ? diffLines(pair.oldStr, pair.newStr) : [];
  return { pair, lines, counts: countAddDel(lines), params: pretty(s.input) };
}));
</script>

<template>
  <div class="grp">
    <button class="head" type="button" :aria-expanded="open" @click="open = !open">
      <span v-if="!open && props.steps.length <= LIST_MAX" class="rows">
        <span v-for="(s, i) in props.steps" :key="i" class="row">
          <span class="stitle">{{ s.title || s.name }}</span>
          <span v-if="s.status === 'ok'" class="st" role="img" :aria-label="statusLabel.ok"><UiIcon name="check" :size="12" /></span>
          <span v-else-if="s.status === 'pending'" class="st"><span class="dot" role="img" :aria-label="statusLabel.pending"></span></span>
          <span v-else class="st" :class="s.status === 'failed' ? 'bad' : 'intr'">{{ statusLabel[s.status] }}</span>
        </span>
      </span>
      <span v-else class="sum">
        <span>{{ props.live ? '正在执行…' : `已执行 ${props.steps.length} 步` }}</span>
        <span v-if="failed()" class="bad">{{ failed() }} 步失败</span>
        <span v-if="interrupted()" class="intr">{{ interrupted() }} 步已中断</span>
        <span v-if="props.live" class="dot" role="img" aria-label="进行中"></span>
        <UiIcon :name="open ? 'chevronDown' : 'chevronRight'" :size="12" />
      </span>
    </button>
    <div v-if="open" class="body">
      <div v-for="(s, i) in props.steps" :key="i" class="step">
        <div class="shead">
          <span class="stitle">{{ s.title || s.name }}</span>
          <span v-if="s.status === 'ok'" class="st" role="img" :aria-label="statusLabel.ok"><UiIcon name="check" :size="12" /></span>
          <span v-else-if="s.status === 'pending'" class="st"><span class="dot" role="img" :aria-label="statusLabel.pending"></span></span>
          <span v-else class="st" :class="s.status === 'failed' ? 'bad' : 'intr'">{{ statusLabel[s.status] }}</span>
        </div>
        <!-- file_edit 载荷提得出来就渲差分（路径由 extractEditPair 相对化），提不出来回落参数区。
             一律走 ?. ——模板里的非空断言要靠编译器开 TS 插件才认，不值当赌这个。 -->
        <UiDiff
          v-if="views[i]?.pair"
          class="dv"
          :path="views[i]?.pair?.path"
          :lines="views[i]?.lines ?? []"
          :add-count="views[i]?.counts.add ?? 0"
          :del-count="views[i]?.counts.del ?? 0"
        />
        <div v-else-if="views[i]?.params" class="blk">
          <div class="blabel">参数</div>
          <pre class="out">{{ views[i]?.params.slice(0, 2000) }}</pre>
        </div>
        <div v-if="s.output" class="blk">
          <div class="blabel">输出</div>
          <pre class="out">{{ s.output.slice(0, 2000) }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 没有外框、没有底色：步骤是正文旁边的小字注脚 */
.grp { display: flex; flex-direction: column; align-items: flex-start; gap: var(--sp-2); }
.head {
  display: block; max-width: 100%; padding: 0; text-align: left; cursor: pointer;
  color: var(--c-ink-2); font-size: var(--t-item-size); line-height: 26px;
}
.head:hover { color: var(--c-ink); }
/* 各步的状态排成一列，紧跟在最长的标题后面，不甩到行尾 */
.rows { display: grid; grid-template-columns: minmax(0, auto) auto; column-gap: 18px; align-items: center; }
.row { display: contents; }
.rows .stitle { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.st { display: inline-flex; align-items: center; color: var(--c-ink-3); white-space: nowrap; }
.st :deep(svg) { stroke-width: 2.2; }
.bad { color: var(--c-err); }
/* 中断不是失败也不是成功：照实写出来，用警示色而不是错误色 */
.intr { color: var(--c-warn); }
.dot {
  display: block; width: 6px; height: 6px; border-radius: 50%;
  background: var(--c-ink); animation: dm-think-pulse 1.2s ease-in-out infinite;
}
.sum { display: inline-flex; align-items: center; flex-wrap: wrap; column-gap: var(--sp-3); }
.sum :deep(svg) { color: var(--c-ink-3); }

/* 展开后各步之间多留一点：每步的参数、输出跟着自己的标题，不和下一步粘在一起 */
.body { align-self: stretch; display: flex; flex-direction: column; gap: var(--sp-4); }
.step { display: flex; flex-direction: column; gap: var(--sp-2); min-width: 0; }
.shead {
  display: flex; align-items: center; column-gap: 18px;
  font-size: var(--t-item-size); line-height: 26px; color: var(--c-ink-2);
}
.shead .stitle { min-width: 0; word-break: break-word; }
.dv { min-width: 0; }
.blk { min-width: 0; display: flex; flex-direction: column; gap: var(--sp-1); }
.blabel { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-3); }
.out {
  margin: 0; padding: var(--sp-2) var(--sp-3);
  background: var(--c-chip); border-radius: var(--r-s);
  font-family: var(--f-mono); font-size: var(--t-code-size); line-height: var(--t-code-lh);
  color: var(--c-ink-2); white-space: pre-wrap; word-break: break-word;
  max-height: 220px; overflow: auto;
}
</style>
