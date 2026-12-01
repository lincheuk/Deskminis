<script setup lang="ts">
/** T 波：工作区文件树节点（递归）。目录懒加载——展开才拉 files.list，
 *  不预拉整棵（工作区可能是个几万文件的项目目录）。 */
import { ref, watch } from 'vue';
import { rpc } from '../rpc';
import UiIcon from './UiIcon.vue';

interface Node { name: string; path: string; kind: 'dir' | 'file'; size: number; mtime: number }
const props = defineProps<{ node: Node; sessionId: string; depth: number; refreshKey: number; selected: string | null }>();
const emit = defineEmits<{ (e: 'open', path: string): void }>();

const open = ref(false);
const kids = ref<Node[] | null>(null);
const loading = ref(false);

async function load(): Promise<void> {
  loading.value = true;
  try { kids.value = await rpc.call('files.list', { sessionId: props.sessionId, dir: props.node.path }); }
  catch { kids.value = []; }
  finally { loading.value = false; }
}
async function toggle(): Promise<void> {
  if (props.node.kind === 'file') { emit('open', props.node.path); return; }
  open.value = !open.value;
  if (open.value && !kids.value) await load();
}
// 外部刷新（agent 回合结束）：已展开的目录重拉
watch(() => props.refreshKey, () => { if (open.value) void load(); });
</script>

<template>
  <div class="node">
    <!-- 每深一层缩进 24px：子项的图标正好落在上一层的名字下面。
         目录的展开箭头放在行尾，图标列才能从上到下对齐 -->
    <button
      class="row" :class="{ on: props.selected === props.node.path }" type="button"
      :aria-expanded="props.node.kind === 'dir' ? open : undefined"
      :style="{ paddingLeft: `${24 + props.depth * 24}px` }" @click="toggle"
    >
      <span class="ic"><UiIcon :name="props.node.kind === 'dir' ? 'folder' : 'file'" :size="14" /></span>
      <span class="nm">{{ props.node.name }}</span>
      <span v-if="props.node.kind === 'dir'" class="tail">
        <UiIcon :name="open ? 'chevronDown' : 'chevronRight'" :size="12" />
      </span>
    </button>
    <template v-if="open">
      <div v-if="loading" class="sub t-aux" :style="{ paddingLeft: `${48 + props.depth * 24}px` }">加载中…</div>
      <div v-else-if="kids && !kids.length" class="sub t-aux" :style="{ paddingLeft: `${48 + props.depth * 24}px` }">空目录</div>
      <UiFileTree
        v-for="k in kids ?? []" :key="k.path"
        :node="k" :session-id="props.sessionId" :depth="props.depth + 1"
        :refresh-key="props.refreshKey" :selected="props.selected"
        @open="p => emit('open', p)"
      />
    </template>
  </div>
</template>

<style scoped>
.row {
  display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0;
  height: 30px; padding-right: var(--sp-2); border-radius: var(--r-xs);
  color: var(--c-ink); text-align: left;
}
.row:hover { background: var(--c-bg-1); }
.row.on { background: var(--c-sel); box-shadow: var(--sh-sel); }
/* 右栏浮在对话上面时（AppShell 加的 .floats）垫的是不透明的纸，浅色下半透明白的选中底落在纸上看不出来，换成一层墨色 */
.aside.floats .row.on { background: var(--c-bg-2); }
.ic { flex: 0 0 14px; display: flex; align-items: center; justify-content: center; color: var(--c-ink-2); }
.nm {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--f-mono); font-size: var(--t-code-size);
}
.tail { flex: 0 0 auto; display: flex; color: var(--c-ink-2); }
.sub { padding-top: var(--sp-1); padding-bottom: var(--sp-1); color: var(--c-ink-2); }
@media (pointer: coarse) { .row { height: var(--h-row); } }
</style>
