<script setup lang="ts">
/** 新会话页：问候 → 输入卡 → 一行安静的选择（工作目录、助手）→ 试试这些开场。
 *  一列居中，直接落在光场上；只有输入卡是一块玻璃。会话列表在左栏，这里不再列一遍。
 *  默认模型在输入卡里选：卡上的模型按钮点开菜单，菜单里的「添加模型」经输入卡传上来，这里带去设置页。
 *  点助手名只写选择态，会话在发送首条消息时才建（选中再输入流）。 */
import { computed, ref } from 'vue';
import { useChat } from '../stores/chat';
import Composer from './Composer.vue';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const emit = defineEmits<{ (e: 'view', v: 'settings'): void }>();
const composer = ref<InstanceType<typeof Composer> | null>(null);

const picked = computed(() => chat.assistants.find(a => a.id === chat.welcomeAssistantId));

function pick(id: string): void {
  chat.welcomeAssistantId = chat.welcomeAssistantId === id ? '' : id;
  composer.value?.focus();
}
function useSample(t: string): void { composer.value?.fill(t); }

/** 工作目录是每会话的。还没有会话时不知道新会话会落在哪（后端让它继承上次用过的目录），
 *  所以只写「工作目录」，不说成沙箱。 */
const dirLabel = computed(() => {
  if (!chat.activeId) return '工作目录';
  if (chat.workspaceIsDefault) return '会话沙箱（默认）';
  return chat.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || '工作目录';
});
/** 先选目录再建会话：取消返回的是 null 不是空串，取消了就什么也不建。
 *  建会话走 ensureSession，按这一页选中的助手建。欢迎页没有错误横幅，失败写进 lastError，由输入卡显示在卡上。 */
async function pickDir(): Promise<void> {
  try {
    const dir = await chat.pickWorkspaceFolder();
    if (dir === null) return;
    await chat.ensureSession();
    await chat.setWorkspace(dir);
  } catch (e) {
    chat.lastError = `设置工作目录失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

const SAMPLES = [
  '帮我读懂这个项目：从入口开始，讲清核心模块和它们的关系',
  '看一下当前工作区的目录结构，告诉我这个项目怎么跑起来',
  '把这个文件夹里的文件按类型整理进子目录，整理前先给我方案',
];
</script>

<template>
  <div class="scroll">
    <div class="col">
      <h2 class="hero t-hero">你好，今天想做点什么？</h2>

      <div class="card glass">
        <Composer ref="composer" variant="hero" @manage="emit('view', 'settings')" />
      </div>

      <div class="picks">
        <!-- 一个模型都没配时什么都发不出去：这句要直接看得见，不能只藏在模型按钮点开的菜单里 -->
        <button v-if="chat.providersLoaded && !chat.providers.length" class="tb need" type="button" @click="emit('view', 'settings')">
          <span class="sig-dot" aria-hidden="true"></span><span>先添加一个模型，才能开始对话</span>
        </button>
        <button
          class="tb" type="button" :title="chat.workspaceRoot || '选择工作目录'"
          :aria-label="`工作目录：${dirLabel}，点按选目录`" @click="pickDir"
        >
          <UiIcon name="folder" :size="16" /><span>{{ dirLabel }}</span>
        </button>

        <div v-if="chat.assistants.length" class="grp" role="group" aria-label="选一个助手开始任务">
          <UiIcon name="robot" :size="16" />
          <div class="opts">
            <button
              v-for="a in chat.assistants" :key="a.id" type="button"
              class="tb" :class="{ on: chat.welcomeAssistantId === a.id }"
              :aria-pressed="chat.welcomeAssistantId === a.id" @click="pick(a.id)"
            >{{ a.name }}</button>
          </div>
        </div>
      </div>

      <section v-if="picked && picked.prompts.length" class="samples">
        <p class="shead t-aux">试试这些开场</p>
        <button v-for="(p, i) in picked.prompts" :key="i" type="button" class="sample" @click="useSample(p)">{{ p }}</button>
      </section>

      <section v-else class="samples">
        <p class="shead t-aux">试试这些开场</p>
        <button v-for="(p, i) in SAMPLES" :key="i" type="button" class="sample" @click="useSample(p)">{{ p }}</button>
      </section>
    </div>
  </div>
</template>

<style scoped>
/* 根撑满舞台，内容多了在这里滚 */
.scroll {
  flex: 1; min-height: 0; overflow-y: auto;
  display: flex; flex-direction: column; padding-bottom: var(--sp-8);
}
/* 顶上空出舞台高度的约四分之一，整列落在中间偏上。不用上下居中：那样输入卡的位置跟着下面的内容走，
   选了另一个助手、开场条数一变，输入卡就在手底下跳。窗口矮了这截先让，内容不被挤 */
.scroll::before { content: ''; flex: 0 1 27%; }
.col { flex: 0 0 auto; width: min(784px, 100%); margin: 0 auto; display: flex; flex-direction: column; }

/* 问候、选择行、开场都从 24px 起排，和输入卡里文字的左缘对齐（卡里的留白归 Composer 的 hero 态） */
.hero, .picks, .samples { padding-left: var(--sp-6); }
.card { margin-top: var(--sp-5); box-shadow: var(--sh-dock); }
/* 输入框掐掉了全局焦点环：焦点在卡里时给整张卡描一道淡线（和批准条同一种做法） */
.card:focus-within { outline: 1px solid var(--c-line-2); outline-offset: -1px; }

/* 选择行：几组文字按钮，组与组隔 32，放不下就折行；都向第一行看齐 */
.picks {
  margin-top: 14px;
  display: flex; flex-wrap: wrap; align-items: flex-start; column-gap: var(--sp-8);
}
/* 一组：领头的图标 + 几个名字。名字多了在组内折行，折下去的和第一个名字对齐，图标留在第一行 */
.grp { display: flex; align-items: flex-start; gap: var(--sp-2); min-width: 0; color: var(--c-ink-2); }
/* 图标 16px，上下各让出一截，和 32px 高的文字按钮居中对齐 */
.grp > svg { flex: 0 0 auto; margin: calc((var(--h-round) - 16px) / 2) 0; }
.opts { display: flex; flex-wrap: wrap; align-items: center; column-gap: var(--sp-5); min-width: 0; }
/* 文字按钮：无底色无边框，选中只靠字色和字重 */
.tb {
  display: inline-flex; align-items: center; gap: var(--sp-2);
  height: var(--h-round); padding: 0; border-radius: var(--r-s);
  color: var(--c-ink-2); font-size: var(--t-body-size); white-space: nowrap;
}
.tb > svg { flex: 0 0 auto; }
.tb:hover { color: var(--c-ink); }
.tb.on { color: var(--c-ink); font-weight: var(--w-bd); }
.tb.need { color: var(--c-ink); font-weight: var(--w-md); }

.samples { margin-top: 18px; display: flex; flex-direction: column; align-items: flex-start; }
.shead { padding: 5px 0; color: var(--c-ink-3); }
/* 一条开场一行；窄窗口里放不下就折行，不截断——用户要读完才知道点下去会填进什么 */
.sample {
  min-height: var(--h-round); padding: calc((var(--h-round) - var(--t-body-lh)) / 2) 0; border-radius: var(--r-s);
  color: var(--c-ink-2); font-size: var(--t-body-size); line-height: var(--t-body-lh); text-align: left;
}
.sample:hover { color: var(--c-ink); }
</style>
