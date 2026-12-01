<script setup lang="ts">
/** 默认模型菜单：新会话页输入卡上的模型按钮点开就是它（浮层的底色、圆角、落影归 Composer）。
 *  已配置的 provider 一行一个，当前默认的加粗、带对勾；最后一行「添加模型」去设置页。
 *  点名字改的是**默认模型**（chat.setDefaultProvider）：没有绑定模型的会话都用它；
 *  会话或助手绑定了模型（或模型组）时以绑定为准，点这里改不动它们。
 *  用户曾在绑了助手的欢迎页上点它，以为换了这条消息的模型，实际发出去的仍是助手绑定的那个。
 *  所以菜单头写明「默认模型」、整组与每个名字都给出悬停说明；这条消息实际用哪个模型写在模型按钮上
 *  （纯模块 lib/models/binding.ts），两处说的是同一件事。 */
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
    <button
      v-for="p in items" :key="p.id" type="button"
      class="opt" :class="{ on: p.id === activeId }" :aria-pressed="p.id === activeId"
      :title="`设为默认模型：${p.name}${p.modelId ? ' · ' + p.modelId : ''}`" @click="pick(p.id)"
    ><UiIcon class="tick" name="check" :size="16" /><span class="mid">{{ p.modelId || p.name }}</span></button>
    <button class="opt" type="button" title="添加模型" aria-label="添加模型" @click="emit('manage')">
      <UiIcon name="plus" :size="16" /><span>添加模型</span>
    </button>
  </div>

  <!-- 一个 provider 都没配时，菜单里只剩这一行引导：模型按钮上写着「未配置模型」，点开就是它 -->
  <button v-else class="opt" type="button" @click="emit('manage')">
    <UiIcon name="plus" :size="16" /><span>先添加一个模型，才能开始对话</span>
  </button>
</template>

<style scoped>
.bar { display: flex; flex-direction: column; min-width: 0; }
/* 「默认模型」是这组的说明，不是按钮：弱一档的辅助字，和「试试这些开场」同形。
   不能藏——藏了等于没说「这是默认」 */
.clabel { padding: var(--sp-1) var(--sp-3); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-3); white-space: nowrap; }
/* 一行：前面一列是对勾或加号，后面是名字；当前默认靠对勾和字重区分，不靠颜色。
   行高、留白、图标间距和输入卡「…」菜单的行一样：两个菜单是同一种浮层 */
.opt {
  display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0;
  height: var(--h-row); padding: 0 var(--sp-3); border-radius: var(--r-s);
  color: var(--c-ink); font-size: var(--t-body-size); text-align: left; white-space: nowrap;
}
.opt:hover { background: var(--c-bg-2); }
.opt > svg { flex: 0 0 auto; color: var(--c-ink-2); }
.opt > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.opt.on { font-weight: var(--w-bd); }
/* 对勾只在当前项上看得见；别的行留着这一列的位置，名字才对得齐 */
.tick { visibility: hidden; }
.opt.on > .tick { visibility: visible; color: var(--c-ink); }
/* 模型名和输入卡上的模型按钮同用等宽字 */
.mid { font-family: var(--f-mono); font-size: var(--t-code-size); }
</style>
