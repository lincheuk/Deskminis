<script setup lang="ts">
/** V3：思考块。模型的推理内容——默认收起，点开看全文。
 *  为什么要有：开了推理的模型每轮都在烧 reasoning token，
 *  界面一个字不显示等于这些 token 白花，出错时也无从判断它是怎么想歪的。
 *  流式态默认展开（正在想什么是当下有用的信息），落库后默认收起（历史里它是附录）。
 *  N25：生成中锁定展开；收起的高度过渡结束后释放长文本。 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';

const props = withDefaults(defineProps<{ text: string; live?: boolean }>(), { live: false });
/** 生成中点了不收起，得有句话交代。按钮上的给键盘和读屏；鼠标悬停到的是盖在按钮上面的全文，那里也要挂一份。 */
const lockTip = computed(() => props.live ? '生成中保持展开' : undefined);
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
/** 正文在按钮外面才拖选得中；点一下照旧收起。拖选松手也会落一次 click，手里有选区的那一下不算开关。 */
function bodyClick(): void { if (!getSelection()?.toString()) toggle(); }
function transitioned(e: TransitionEvent): void {
  if (e.target === e.currentTarget && e.propertyName === 'grid-template-rows') finishClose();
}
watch(() => props.live, v => { if (v) { clearCleanup(); rendered.value = true; open.value = true; } });
onBeforeUnmount(clearCleanup);
</script>

<template>
  <!-- 思考文字本身就是开关：收起时只露一行，展开看全文。不画边条、圆点，也不写「展开 / 收起」。 -->
  <div v-if="props.text" class="think" :class="{ live: props.live }">
    <p v-if="props.live" class="tlive">正在思考</p>
    <div class="tbody" :class="{ open }" @transitionend="transitioned">
      <!-- 按钮只包收起态那一行，全文是叠在它上面的普通文字：按钮里起不了选区，全文放进去就没法拖选复制。
           键盘走按钮；全文上的点击与它是同一个开关 -->
      <button class="tbtn" type="button" :aria-expanded="open" :aria-disabled="props.live" :title="lockTip" @click="toggle">
        <span class="sr">思考过程：</span>
        <!-- 收起态那一行只是全文开头的影子：用生成内容画，不进文本，复制、读屏、取全文都只有一份。
             截断只需要够一行的字，不把长推理整段塞进单行排版 -->
        <span class="tline" aria-hidden="true" :data-line="props.text.slice(0, 200)"></span>
      </button>
      <p v-if="rendered" class="tinner" :title="lockTip" @click="bodyClick">{{ props.text }}</p>
    </div>
  </div>
</template>

<style scoped>
/* 与正文同一条右边线：思考展开后也不比段落更宽 */
.think { max-width: var(--w-measure); color: var(--c-ink-3); font-size: var(--t-body-size); line-height: 24px; }
/* 整块都是开关，悬停时整块一起加深；生成中锁定展开，不给可点的样子 */
.think:not(.live) .tbody { cursor: pointer; }
.think:not(.live) .tbody:hover { color: var(--c-ink-2); }
.tbtn { display: block; width: 100%; padding: 0; text-align: left; cursor: inherit; }
/* 闪动只在两档弱文字色之间来回，不调透明度：最暗的一帧也守住 4.5:1 */
.tlive { font-weight: var(--w-md); animation: flicker 1.6s ease-in-out infinite; }
@keyframes flicker { 50% { color: var(--c-ink-2); } }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
/* 按钮与全文叠在同一格里：那一行的行高撑住收起态的高度，展开时从这一行往下长，收起时缩回这一行。 */
.tbody {
  display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: 0fr;
  transition: grid-template-rows 200ms cubic-bezier(0.19, 1, 0.22, 1);
}
.tbody.open { grid-template-rows: 1fr; }
.tbtn, .tinner { grid-area: 1 / 1; min-width: 0; }
/* overflow: hidden 会让这一行不再按内容给最小高度，高度得写明 */
.tline { display: block; min-height: 24px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tline::before { content: attr(data-line); }
.tinner { min-height: 0; overflow: hidden; white-space: pre-wrap; word-break: break-word; }
.tbody.open .tline, .tbody:not(.open) .tinner { visibility: hidden; }
</style>
