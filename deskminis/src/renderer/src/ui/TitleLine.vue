<script setup lang="ts">
/** 标题加设备连接点。会话标题在对话列顶部、气泡上方（StageChat；新会话页由外壳放在舞台顶上），
 *  管理页的页名在顶栏里（TopBar）：同一个标题、同一个点，排在哪由宿主定。 */
import { computed } from 'vue';
import { useChat } from '../stores/chat';

const props = defineProps<{ title: string }>();
const chat = useChat();

/** 设备间同步的状态用标题后面的一个小点表示，靠形状区分，不靠颜色：
 *  实心 = 已连接，实心闪动 = 正在同步，空心 = 已暂停，淡点 = 没有连接其它设备。 */
const syncDot = computed(() => {
  // Y3：暂停优先于三态。暂停是用户主动设的，别让它伪装成「未连接」
  if (chat.syncPaused) return { k: 'paused', t: '已暂停设备间同步' };
  if (chat.syncState === 'syncing') return { k: 'syncing', t: '正在与其它设备同步' };
  if (chat.syncState === 'idle') return { k: 'on', t: '已连接其它设备' };
  return { k: 'off', t: '未连接其它设备' };
});
</script>

<template>
  <div class="tline">
    <h1 class="ttl">{{ props.title }}</h1>
    <span class="dot" :class="syncDot.k" role="img" :aria-label="syncDot.t" :title="syncDot.t"></span>
  </div>
</template>

<style scoped>
/* 标题放不下时截断成一行省略号，点紧跟在后面、不被挤掉 */
.tline { min-width: 0; display: flex; align-items: center; gap: 10px; }
.ttl {
  min-width: 0; font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-bd);
  color: var(--c-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dot { width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto; background: var(--c-ink-2); }
.dot.syncing { animation: dm-think-pulse 1.4s ease-in-out infinite; }
.dot.paused { background: none; box-shadow: inset 0 0 0 1.5px var(--c-ink-2); }
.dot.off { background: var(--c-ink-4); }
</style>
