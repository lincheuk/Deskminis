<script setup lang="ts">
/** T 波：舞台标签页（参考图里对话区上方那排 tab）。
 *  两类标签并排：
 *  ① **会话标签**——当前会话（带助手 emoji），点它回到纯对话；
 *  ② **产出物标签**——打开过的文件各一个，点切换、× 关闭。
 *  这比「一个预览区被反复覆盖」好用：agent 一轮做出好几个文件时，来回对照不用重新找。 */
import { computed, onMounted, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import UiIcon from './UiIcon.vue';

// active：当前标签。文档路径 = 那个文档；null = 会话标签（纯对话）；不传（undefined）= 一个都不标——
// 舞台上是别的东西（F08 的审阅面板）时，标成哪个都与内容不符。
const props = defineProps<{ open: string[]; active?: string | null }>();
const emit = defineEmits<{
  (e: 'pick', path: string | null): void;
  (e: 'close', path: string): void;
}>();
const chat = useChat();

const sessionTitle = computed(() => {
  const s = chat.sessions.find(x => x.id === chat.activeId);
  return s?.title || '新会话';
});
const sessionEmoji = computed(() => {
  const s = chat.sessions.find(x => x.id === chat.activeId);
  return s?.assistantId ? (chat.assistants.find(a => a.id === s.assistantId)?.avatar ?? '') : '';
});
const baseName = (p: string): string => p.split('/').pop() ?? p;

/** 标签多了横向溢出，滚动条又是藏起来的：当前标签要自己滚进来，不然新开的文档标签只露半个，它的关闭钮在窗口外面。
 *  舞台上是审阅面板时没有当前标签，不用滚。 */
const bar = ref<HTMLElement | null>(null);
function showActive(): void {
  bar.value!.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
onMounted(showActive);
watch(() => props.active, showActive, { flush: 'post' });
</script>

<template>
  <div ref="bar" class="tabs">
    <button class="tab" :class="{ on: props.active === null }" type="button" @click="emit('pick', null)">
      <span v-if="sessionEmoji" class="emo">{{ sessionEmoji }}</span>
      <UiIcon v-else name="chat" :size="14" />
      <span class="tt">{{ sessionTitle }}</span>
    </button>

    <button
      v-for="p in props.open" :key="p" type="button"
      class="tab" :class="{ on: props.active === p }" @click="emit('pick', p)"
    >
      <UiIcon name="file" :size="14" />
      <span class="tt">{{ baseName(p) }}</span>
      <!-- 关闭区嵌在 <button class="tab"> 里，button 套 button 是非法 HTML 且交互会坏，
           故走 tabindex + role + keydown 这条既定路子（同 a11y 守卫头注释的先例）。
           keydown 要 .stop：否则回车会顺着冒泡把父级「切到这个标签」也一起触发。 -->
      <span
        class="x" role="button" tabindex="0" :aria-label="`关闭 ${baseName(p)}`"
        @click.stop="emit('close', p)"
        @keydown.enter.stop.prevent="emit('close', p)"
        @keydown.space.stop.prevent="emit('close', p)"
      >
        <UiIcon name="x" :size="12" />
      </span>
    </button>
  </div>
</template>

<style scoped>
/* 标签就是安静的文字，直接落在光场上：不铺底条、不画分隔线，当前标签用选中行同一套高亮。
   上下留一点边：横向滚动会把选中高亮的落影和焦点环裁掉；当前标签自己滚进来时左右也停在同样的边距上 */
.tabs {
  flex: 0 0 auto; display: flex; align-items: center; gap: var(--sp-1);
  padding: var(--sp-1) var(--sp-1) var(--sp-2);
  overflow-x: auto; overflow-y: hidden; scrollbar-width: none; scroll-padding: 0 var(--sp-1);
}
.tab {
  display: inline-flex; align-items: center; gap: var(--sp-2); flex: 0 0 auto;
  max-width: 220px; height: var(--h-ctl); padding: 0 var(--sp-2) 0 var(--sp-3);
  border-radius: var(--r-s); cursor: pointer;
  color: var(--c-ink-2); font-size: var(--t-item-size);
}
.tab:hover { background: var(--c-bg-1); color: var(--c-ink); }
.tab.on { background: var(--c-sel); box-shadow: var(--sh-sel); color: var(--c-ink); font-weight: var(--w-md); }
.tab :deep(svg) { flex: 0 0 auto; }
.emo { font-size: var(--t-item-size); line-height: 1; flex: 0 0 auto; }
.tt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 关闭钮平时藏起来，悬停或焦点落在标签上才出现；没有悬停的触屏上常显 */
.x {
  flex: 0 0 auto; width: 18px; height: 18px; border-radius: var(--r-xs);
  display: inline-flex; align-items: center; justify-content: center; color: var(--c-ink-3);
  opacity: 0;
}
.tab:hover .x, .tab:focus-within .x { opacity: 1; }
.x:hover { background: var(--c-bg-2); color: var(--c-ink); }
@media (hover: none) { .x { opacity: 1; } }
</style>
