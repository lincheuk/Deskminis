<script setup lang="ts">
/** 新会话页的默认模型：一组安静的文字按钮，排在工作目录、助手那一行里。已配置的 provider 逐个列名字，
 *  当前默认的那个加粗。点名字改的是**默认模型**（chat.setDefaultProvider）：没有绑定模型的会话都用它；
 *  会话或助手绑定了模型（或模型组）时以绑定为准，点这里改不动它们。
 *  用户曾在绑了助手的欢迎页上点它，以为换了这条消息的模型，实际发出去的仍是助手绑定的那个。
 *  所以组前写明「默认模型」、整组与每个名字都给出悬停说明；这条消息实际用哪个模型由输入卡显示，
 *  未绑定时那里写「默认 · X」（纯模块 lib/models/binding.ts），两处说的是同一件事。 */
import { computed } from 'vue';
import { useChat } from '../stores/chat';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const emit = defineEmits<{ (e: 'manage'): void }>();

const items = computed(() => chat.providers);
const activeId = computed(() => chat.defaultProviderId || items.value[0]?.id || '');

async function pick(id: string): Promise<void> {
  if (id === activeId.value) return;
  try { await chat.setDefaultProvider(id); } catch { /* 写入失败：保持原选择，不谎报已切换 */ }
}
</script>

<template>
  <div v-if="items.length" class="bar" role="group" aria-label="默认模型" title="默认模型：没有绑定模型的会话都用它；会话或助手绑定了模型时以绑定为准">
    <span class="clabel">默认模型</span>
    <span class="opts">
      <button
        v-for="p in items" :key="p.id" type="button"
        class="tb" :class="{ on: p.id === activeId }" :aria-pressed="p.id === activeId"
        :title="`设为默认模型：${p.name}${p.modelId ? ' · ' + p.modelId : ''}`" @click="pick(p.id)"
      >{{ p.modelId || p.name }}</button>
      <button class="tb" type="button" title="添加模型" aria-label="添加模型" @click="emit('manage')">
        <UiIcon name="plus" :size="16" />
      </button>
    </span>
  </div>

  <!-- 一个 provider 都没配时，这里就是引导位——不藏起来，否则新用户找不到入口 -->
  <button v-else class="tb" type="button" @click="emit('manage')">
    <UiIcon name="plus" :size="16" /><span>先添加一个模型，才能开始对话</span>
  </button>
</template>

<style scoped>
/* 名字多了在组内折行，折下去的和第一个名字对齐，说明留在第一行 */
.bar { display: flex; align-items: flex-start; gap: var(--sp-3); min-width: 0; }
/* 「默认模型」是这组的说明，不是按钮：弱一档的辅助字，和「试试这些开场」同形，行高与文字按钮一样才对得齐。
   不能藏——藏了等于没说「这是默认」 */
.clabel { flex: 0 0 auto; font-size: var(--t-aux-size); line-height: var(--h-round); color: var(--c-ink-3); white-space: nowrap; }
.opts { display: flex; flex-wrap: wrap; align-items: center; column-gap: var(--sp-5); min-width: 0; }
/* 文字按钮与同一行的工作目录、助手同形：无底色无边框，选中只靠字色和字重 */
.tb {
  display: inline-flex; align-items: center; gap: var(--sp-2);
  height: var(--h-round); padding: 0; border-radius: var(--r-s);
  color: var(--c-ink-2); font-size: var(--t-body-size); white-space: nowrap;
}
.tb > svg { flex: 0 0 auto; }
.tb:hover { color: var(--c-ink); }
.tb.on { color: var(--c-ink); font-weight: var(--w-bd); }
</style>
