<script setup lang="ts">
/** V5：会话面板的底部。「这一轮到底怎么了」的唯一去处：用量明细（默认收起）、回合状态、上下文用量条。
 *
 *  四类回合状态（降级 / 压缩 / 卸载 / 待批准）平时没人看，出问题时是唯一线索：
 *  比如输出突然变差 → 多半是 fallback 到备选模型了；上下文突然「忘事」→ 是 compacted。
 *  没有这块面板，这些事只在日志里，用户只能感觉「今天它变笨了」。
 *
 *  上下文水位按 chat.contextInfo（后端基于 buildEffectiveHistory 算，不是原始 history 估算）。 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { permsOf } from '../lib/perm/scope';
import {
  MISSING_USAGE_TEXT, barOf, breakdownOf, costText, estimateNoteOf, lastRequestOf, limitNoteOf, outputNoteOf, truncationText, usageLine,
} from '../lib/budget/format';
import { compactionLines, recoveryLines, recoveryShort } from '../lib/recovery/format';
import UiIcon from './UiIcon.vue';

const chat = useChat();
/** F03：「上下文已压缩」卡多出的两行（覆盖与触发、保留项计数）；没有摘录（旧引擎、旧压缩记录）时为空。 */
const compactionNotes = computed(() => (chat.compactionDetail ? compactionLines(chat.compactionDetail) : []));
let timer: ReturnType<typeof setInterval> | null = null;
/** W2b-2：只数当前会话的卡。卡按会话分开渲染以后，数全局的就是替别的会话报数——
 *  「N 个请求等在对话里」，对话里却一张卡也没有。 */
const permsHere = computed(() => permsOf(chat.pendingPerms, chat.activeId));

function poll(): void { if (chat.activeId) void chat.fetchContextInfo(); }
onMounted(() => { poll(); timer = setInterval(poll, 15_000); });
onBeforeUnmount(() => { if (timer) clearInterval(timer); });
// 换会话 / 回合结束都要重算：水位是回合后才变的
watch(() => chat.activeId, poll);
watch(() => chat.running, (now, prev) => { if (prev && !now) poll(); });

/** F02：条的分母是输入上限（共享窗口叫「上下文窗口」，独立上限叫「输入上限」），分子是完整请求的估计——
 *  系统提示、工具定义、回放推理、图片都在内。旧版本引擎不给预算时退回「历史估计 / 窗口」。 */
const bar = computed(() => (chat.contextInfo ? barOf(chat.contextInfo) : null));
const pct = computed(() => bar.value?.pct ?? 0);
const budget = computed(() => chat.contextInfo?.budget ?? null);
/** 输入分项（数值为 0 的行不出）。 */
const breakdown = computed(() => (budget.value ? breakdownOf(budget.value) : []));
/** 余量不足（tight / over）时引擎给的中文原因；blocked 走错误条，不在这里重复。 */
const budgetWarning = computed(() => {
  const b = budget.value;
  return b && (b.status === 'tight' || b.status === 'over') && b.reason ? b.reason : '';
});
/** 「上次请求」：当前会话最后一条 assistant 消息的用量与费用（不回溯到更早的消息）。 */
const lastRequest = computed(() => lastRequestOf(chat.messages));
/** 70% 起提醒、90% 起告警——到 100% 才说就晚了，那时压缩已经发生。 */
const tone = computed(() => (pct.value >= 90 ? 'err' : pct.value >= 70 ? 'warn' : 'ok'));
/** 千为单位、一位小数；整千不带「.0」（200k 而不是 200.0k）。 */
const fmtK = (n: number): string => (n >= 1000 ? `${Number((n / 1000).toFixed(1))}k` : String(n));
/** 「用量明细」分组的折叠：本地状态，默认收起。 */
const detailOpen = ref(false);

/** StopReason（src/shared/types.ts 四值）→ 人话。原样显示 'endTurn' 是把内部枚举
 *  漏给用户看——实拍逮到一次（V5）。未知值原样带出，总比空着强。 */
const STOP_TEXT: Record<string, string> = {
  endTurn: '正常结束',
  toolUse: '停在工具调用（还有后续）',
  maxTokens: '达到单轮输出上限——回答可能被截断',
  refusal: '模型拒绝作答',
};
const stopText = computed(() => STOP_TEXT[chat.lastStopReason] ?? chat.lastStopReason);
/** 只有异常终止才值得占一块——「正常结束」写出来是噪音。 */
const showStop = computed(() => chat.lastStopReason !== '' && chat.lastStopReason !== 'endTurn');
/** F02：被 max_tokens 截断时说清那次的 max_tokens 是多少、为什么是这个数、续写了几次、出路是什么。 */
const truncation = computed(() => (chat.lastStopReason === 'maxTokens' ? truncationText(chat.lastOutputLimit) : ''));
</script>

<template>
  <div class="tp">
    <!-- F02：这些数字怎么来的——约束形态、本次 max_tokens、是不是校准过的、输入各占多少，以及上次请求的用量与费用。
         篇幅大、平时不用看，收在一个默认收起的分组里 -->
    <template v-if="budget || lastRequest.state !== 'none'">
      <button class="gt" type="button" :aria-expanded="detailOpen" @click="detailOpen = !detailOpen">
        <!-- 图标名写死在模板里：图标表守卫只认得静态名字 -->
        <UiIcon v-if="detailOpen" name="chevronDown" :size="14" />
        <UiIcon v-else name="chevronRight" :size="14" />
        <span class="gname">用量明细</span>
      </button>
      <div v-if="detailOpen" class="gb">
        <template v-if="budget">
          <p class="hint t-aux" data-budget="limits">{{ limitNoteOf(budget.limits) }}</p>
          <p class="hint t-aux" data-budget="output">{{ outputNoteOf(budget.output) }}</p>
          <p class="hint t-aux" data-budget="estimate">{{ estimateNoteOf(budget) }}{{ chat.contextInfo?.live ? '' : '（按下一次请求推算）' }}</p>
          <div v-if="breakdown.length" class="bd t-aux">
            <div class="bdh">输入分项</div>
            <ul>
              <li v-for="row in breakdown" :key="row.key"><span>{{ row.label }}</span><span class="num">{{ row.tokens.toLocaleString('en-US') }}</span></li>
            </ul>
          </div>
        </template>
        <!-- F02：上次请求的用量与费用。费用只在价格与计费规则确定时估算，其余写「未知」并带原因 -->
        <section v-if="lastRequest.state !== 'none'" class="blk" data-budget="last-request">
          <span class="ic"><UiIcon name="clock" :size="14" /></span>
          <div class="bx">
            <div class="bh">上次请求</div>
            <span v-if="lastRequest.state === 'usage'" class="t-aux tnum">
              {{ usageLine(lastRequest.view) }}<br />{{ costText(lastRequest.view.cost) }}
            </span>
            <span v-else class="t-aux">
              {{ MISSING_USAGE_TEXT }}<br />{{ costText({ status: 'unknown', reason: 'no-usage' }) }}
            </span>
          </div>
        </section>
      </div>
    </template>

    <div class="foot">
      <!-- 回合状态：出现时才有，一条一行，排在用量条上方。只有「等你批准」带信号点（它在等用户动手），警示类用警示色文字 -->
      <section v-if="permsHere.length" class="blk">
        <span class="ic"><span class="sig-dot"></span></span>
        <div class="bx">
          <div class="bh">等你批准</div>
          <p class="hint t-aux">{{ permsHere.length }} 个请求等在对话里——回合正卡在这</p>
        </div>
      </section>

      <section v-if="chat.fallbackState" class="blk warn">
        <span class="ic"><UiIcon name="alert" :size="14" /></span>
        <div class="bx">
          <div class="bh">模型降级</div>
          <p class="hint t-aux">{{ chat.fallbackState.from }} → {{ chat.fallbackState.to }}：{{ chat.fallbackState.reason }}</p>
        </div>
      </section>

      <!-- F03：本次运行里刚压缩过（compacted 事件，带摘要开头），或这个会话的库里有压缩记录（chat.contextInfo 带回的摘录——
           重开会话、重启之后没有事件，也要看得到「这段对话压缩过、覆盖了多少条、保留了什么」） -->
      <section v-if="chat.compactedState || chat.compactionDetail" class="blk" data-compaction="card">
        <span class="ic"><UiIcon name="refresh" :size="14" /></span>
        <div class="bx">
          <div class="bh">上下文已压缩</div>
          <p class="hint t-aux">{{ chat.compactedState?.summary || '早期消息已被摘要替换' }}</p>
          <!-- F03：这条压缩记录覆盖了多少条、因何触发、保留了什么（引擎给的摘录；旧记录没有这些，不显示） -->
          <p v-for="(line, i) in compactionNotes" :key="i" class="hint t-aux" data-compaction="line">{{ line }}</p>
        </div>
      </section>

      <!-- F03：最近一次同模型超窗恢复——被拒的那次、做了哪几步、重发的那次、结果 -->
      <section v-if="chat.contextRecoveryState" class="blk" data-recovery="card">
        <span class="ic"><UiIcon name="refresh" :size="14" /></span>
        <div class="bx">
          <div class="bh">上下文恢复</div>
          <p class="hint t-aux" data-recovery="short">{{ recoveryShort(chat.contextRecoveryState) }}</p>
          <p v-for="(line, i) in recoveryLines(chat.contextRecoveryState)" :key="i" class="hint t-aux" data-recovery="line">{{ line }}</p>
        </div>
      </section>

      <section v-if="chat.offloadedState" class="blk">
        <span class="ic"><UiIcon name="folder" :size="14" /></span>
        <div class="bx">
          <div class="bh">大段输出已卸载</div>
          <p class="hint t-aux">
            {{ chat.offloadedState.count }} 次
            <template v-if="chat.offloadedState.lastRelativePath"> · 最近 {{ chat.offloadedState.lastRelativePath }}</template>
          </p>
        </div>
      </section>

      <section v-if="showStop" class="blk warn">
        <span class="ic"><UiIcon name="alert" :size="14" /></span>
        <div class="bx">
          <div class="bh">上轮结束原因</div>
          <p class="hint t-aux">{{ stopText }}<template v-if="truncation"><br />{{ truncation }}</template></p>
        </div>
      </section>

      <template v-if="chat.contextInfo && bar">
        <div class="bar" role="img" :aria-label="`上下文已用 ${fmtK(bar.used)}，${bar.limitLabel} ${fmtK(bar.limit)}`">
          <span class="fill" :style="{ width: `${pct}%` }"></span>
        </div>
        <div class="meter t-aux">
          <span>上下文已用 <span class="num">{{ fmtK(bar.used) }} / {{ fmtK(bar.limit) }}</span></span>
          <span>占{{ bar.limitLabel }}的 <span class="num">{{ pct }}%</span></span>
        </div>
        <p v-if="pct >= 70" class="hint t-aux" :class="tone">
          {{ pct >= 90 ? '快满了。下一轮很可能触发压缩，早期消息会被摘要替换。' : '过半了。长对话可以考虑新开一个会话，上下文更干净。' }}
        </p>
        <p v-if="budgetWarning" class="hint t-aux warn" data-budget="warning">{{ budgetWarning }}</p>
      </template>
      <p v-else class="hint t-aux">还没有数据（发一轮消息后才有）</p>
    </div>
  </div>
</template>

<style scoped>
.tp { display: flex; flex-direction: column; min-width: 0; }

/* 「用量明细」与上面的「文件」「改动」同一种分组标题 */
.gt {
  display: flex; align-items: center; gap: 10px; width: 100%; height: var(--h-round);
  margin-top: var(--sp-2); color: var(--c-ink); text-align: left;
}
.gt :deep(svg) { flex: 0 0 auto; color: var(--c-ink-2); }
.gname { font-size: var(--t-body-size); font-weight: var(--w-bd); }
/* 明细的文字与文件行的文字对齐（缩进 24 + 图标位 24），「上次请求」的时钟落在图标位上 */
.gb { display: flex; flex-direction: column; gap: var(--sp-2); padding: var(--sp-1) var(--sp-2) var(--sp-2) var(--sp-6); }
.gb > .hint, .gb > .bd { margin-left: var(--sp-6); }
.gb .blk { padding: 0; }
.gb .blk .ic { height: var(--t-aux-lh); }
.gb .bh, .bdh { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); font-weight: var(--w-md); color: var(--c-ink); }
.bd ul { list-style: none; display: flex; flex-direction: column; gap: 2px; margin-top: var(--sp-1); }
.bd li { display: flex; justify-content: space-between; gap: var(--sp-3); color: var(--c-ink-2); }
.bd li span:first-child { min-width: 0; word-break: break-word; }

/* 底部：回合状态 + 用量条。与分组隔开一段，读起来是另一块 */
.foot { display: flex; flex-direction: column; margin-top: 18px; }
/* 安静的一行：14px 图标位对齐分组标题的折叠箭头，文字对齐分组标题 */
.blk { display: grid; grid-template-columns: 14px minmax(0, 1fr); column-gap: 10px; padding: var(--sp-1) 0; }
.blk .ic { height: var(--t-body-lh); display: flex; align-items: center; justify-content: center; color: var(--c-ink-2); }
.bx { min-width: 0; display: flex; flex-direction: column; }
.bh { font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-md); color: var(--c-ink); }
.hint { color: var(--c-ink-2); word-break: break-word; }
.hint.warn, .blk.warn .ic, .blk.warn .bh, .blk.warn .hint { color: var(--c-warn); }
.hint.err { color: var(--c-err); }
.num { font-family: var(--f-mono); color: var(--c-ink); }

.bar { height: 3px; border-radius: 2px; background: var(--c-track); overflow: hidden; }
.blk + .bar { margin-top: var(--sp-3); }
.fill { display: block; height: 100%; border-radius: 2px; background: var(--c-ink); transition: width .3s ease; }
.meter { display: flex; flex-direction: column; gap: 2px; margin-top: 10px; color: var(--c-ink-2); }
.meter + .hint { margin-top: var(--sp-2); }
.foot > .hint + .hint { margin-top: var(--sp-1); }
</style>
