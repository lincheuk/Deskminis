<script setup lang="ts">
/** V3：思考块。模型的推理内容——默认收起，点开看全文。
 *  为什么要有：开了推理的模型每轮都在烧 reasoning token，
 *  界面一个字不显示等于这些 token 白花，出错时也无从判断它是怎么想歪的。
 *  流式态默认展开（正在想什么是当下有用的信息），落库后默认收起（历史里它是附录）。
 *  N25：生成中锁定展开；收起的高度过渡结束后释放长文本。 */
import { onBeforeUnmount, ref, watch } from 'vue';

const props = withDefaults(defineProps<{ text: string; live?: boolean }>(), { live: false });
const open = ref(props.live);
const rendered = ref(props.live);
let cleanup: ReturnType<typeof setTimeout> | undefined;
function clearCleanup(): void { clearTimeout(cleanup); cleanup = undefined; }
function finishClose(): void { if (!open.value) rendered.value = false; clearCleanup(); }
function reduced(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
function toggle(): void {
  if (props.live) return;
  clearCleanup();
  open.value = !open.value;
  if (open.value) rendered.value = true;
  else if (reduced()) finishClose();
  // 无布局的测试宿主、后台页或被取消的过渡也要释放正文，不能只依赖 transitionend。
  else cleanup = setTimeout(finishClose, 220);
}
function transitioned(e: TransitionEvent): void {
  if (e.target === e.currentTarget && e.propertyName === 'grid-template-rows') finishClose();
}
watch(() => props.live, v => { if (v) { clearCleanup(); rendered.value = true; open.value = true; } });
onBeforeUnmount(clearCleanup);
</script>

<template>
  <!-- 思考文字本身就是开关：收起时只露一行，展开看全文。不画边条、圆点，也不写「展开 / 收起」。 -->
  <div v-if="props.text" class="think">
    <button class="tbtn" type="button" :aria-expanded="open" :aria-disabled="props.live"
      :title="props.live ? '生成中保持展开' : undefined" @click="toggle">
      <span v-if="props.live" class="tlive">正在思考</span>
      <span v-else class="sr">思考过程：</span>
      <span class="tbody" :class="{ open }" @transitionend="transitioned">
        <!-- 收起态那一行只是全文开头的影子：用生成内容画，不进文本，复制、读屏、取全文都只有一份。
             截断只需要够一行的字，不把长推理整段塞进单行排版 -->
        <span class="tline" aria-hidden="true" :data-line="props.text.slice(0, 200)"></span>
        <span v-if="rendered" class="tinner">{{ props.text }}</span>
      </span>
    </button>
  </div>
</template>

<style scoped>
/* 与正文同一条右边线：思考展开后也不比段落更宽 */
.tbtn {
  display: block; width: 100%; max-width: var(--w-measure); padding: 0; text-align: left; cursor: pointer;
  color: var(--c-ink-3); font-size: var(--t-body-size); line-height: 24px;
}
.tbtn:hover { color: var(--c-ink-2); }
.tbtn[aria-disabled="true"] { cursor: default; }
.tbtn[aria-disabled="true"]:hover { color: var(--c-ink-3); }
/* 闪动只在两档弱文字色之间来回，不调透明度：最暗的一帧也守住 4.5:1 */
.tlive { display: block; font-weight: var(--w-md); animation: flicker 1.6s ease-in-out infinite; }
@keyframes flicker { 50% { color: var(--c-ink-2); } }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
/* 那一行与全文叠在同一格里：行高撑住收起态的高度，展开时从这一行往下长，收起时缩回这一行。 */
.tbody {
  display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: 0fr;
  transition: grid-template-rows 200ms cubic-bezier(0.19, 1, 0.22, 1);
}
.tbody.open { grid-template-rows: 1fr; }
.tline, .tinner { grid-area: 1 / 1; min-width: 0; }
/* overflow: hidden 会让格子不再按内容给最小高度，这一行的高度得写明 */
.tline { min-height: 24px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tline::before { content: attr(data-line); }
.tinner { min-height: 0; overflow: hidden; white-space: pre-wrap; word-break: break-word; }
.tbody.open .tline, .tbody:not(.open) .tinner { visibility: hidden; }
</style>
