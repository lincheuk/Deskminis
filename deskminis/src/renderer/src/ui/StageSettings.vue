<script setup lang="ts">
/** 设置页。没有设置页就配不了 provider，装好的应用等于不能用。
 *
 *  形态：左边一列小节直接落在光场上（与左栏同一种行），右边内容放在一块玻璃里，两者合起来在舞台里居中。
 *  不做弹窗：弹窗放不下八节，设置是「进去待一会儿」的地方，不是「点一下就走」的地方。
 *  舞台窄到放不下两栏时（手机、分屏）改成先列表后详情：点一节进去，左上角「设置」返回列表。 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import UiIcon from './UiIcon.vue';
import SecModels from './settings/SecModels.vue';
import SecModelGroups from './settings/SecModelGroups.vue';
import SecPermission from './settings/SecPermission.vue';
import SecSkills from './settings/SecSkills.vue';
import SecMcp from './settings/SecMcp.vue';
import SecSearch from './settings/SecSearch.vue';
import SecLook from './settings/SecLook.vue';
import SecDiagnostics from './settings/SecDiagnostics.vue';
import SecAbout from './settings/SecAbout.vue';

type Sec = 'models' | 'perm' | 'skills' | 'mcp' | 'search' | 'look' | 'diagnostics' | 'about';
const SECS: { k: Sec; icon: string; label: string }[] = [
  { k: 'models', icon: 'cube', label: '模型' },
  { k: 'perm', icon: 'shield', label: '权限' },
  { k: 'skills', icon: 'book', label: '技能' },
  { k: 'mcp', icon: 'plug', label: 'MCP' },
  { k: 'search', icon: 'globe', label: '网络搜索' },
  { k: 'look', icon: 'sun', label: '外观' },
  { k: 'diagnostics', icon: 'pulse', label: '诊断' },
  { k: 'about', icon: 'info', label: '关于' },
];
const sec = ref<Sec>('models');
/** 舞台窄到放不下两栏。由脚本量、不用容器查询：除了版式，读屏属性和焦点也跟着它走。 */
const single = ref(false);
/** 单栏时是否已经点进某一节；两栏时用不上。 */
const picked = ref(false);
const root = ref<HTMLElement>();
const backEl = ref<HTMLButtonElement>();
const rowEls = ref<HTMLButtonElement[]>([]);

let widthObserver: ResizeObserver | undefined;
onMounted(() => {
  widthObserver = new ResizeObserver(([entry]) => { single.value = entry.contentRect.width <= 600; });
  widthObserver.observe(root.value!);
});
onBeforeUnmount(() => widthObserver?.disconnect());

/** 单栏时被点的按钮会跟着它所在的那一半一起藏起来，焦点要送到新出现的那一半上，不然掉到 body：
 *  键盘要从窗口最前面重新 Tab，读屏也没有落点。两栏时列表一直在，焦点留在被点的那一行。 */
function pick(k: Sec): void {
  sec.value = k;
  picked.value = true;
  if (single.value) void nextTick(() => backEl.value!.focus());
}
function back(): void {
  picked.value = false;
  void nextTick(() => rowEls.value[SECS.findIndex(s => s.k === sec.value)].focus());
}
</script>

<template>
  <div ref="root" class="settings">
    <div class="cols" :class="{ single, picked }">
      <nav class="secnav" aria-label="设置小节">
        <button
          v-for="s in SECS" :key="s.k" ref="rowEls" type="button"
          class="secit" :class="{ on: !single && sec === s.k }" :aria-pressed="single ? undefined : sec === s.k" @click="pick(s.k)"
        >
          <UiIcon :name="s.icon" :size="16" /><span>{{ s.label }}</span><UiIcon class="go" name="chevronRight" :size="16" />
        </button>
      </nav>
      <div class="secbody glass">
        <button ref="backEl" class="back" type="button" aria-label="返回设置列表" @click="back"><UiIcon name="chevronLeft" :size="16" /><span>设置</span></button>
        <div class="secol">
          <!-- Z4：模型组挂在 provider 列表之后——组的成员就是上面这些 provider，放在一页里才看得出关系 -->
          <div v-if="sec === 'models'" class="secstack"><SecModels /><SecModelGroups /></div>
          <SecPermission v-else-if="sec === 'perm'" />
          <SecSkills v-else-if="sec === 'skills'" />
          <SecMcp v-else-if="sec === 'mcp'" />
          <SecSearch v-else-if="sec === 'search'" />
          <SecLook v-else-if="sec === 'look'" />
          <SecDiagnostics v-else-if="sec === 'diagnostics'" />
          <SecAbout v-else />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings { flex: 1; min-height: 0; display: flex; }
/* 小节列和内容合起来在舞台里居中 */
.cols {
  width: min(100%, var(--w-settings)); margin: 0 auto; min-height: 0;
  display: flex; align-items: flex-start; gap: var(--gap);
}
/* 舞台矮过列表时（窗口矮、终端抽屉开着）列表自己滚。滚动框向两侧各撑出 4、再用内边距把行推回原位
   （176 的列因此写成 184）：选中行的落影和焦点环不被滚动框裁掉 */
.secnav {
  flex: 0 0 184px; max-height: 100%; overflow-y: auto;
  margin: 0 calc(var(--sp-1) * -1); padding: var(--sp-4) var(--sp-1) var(--sp-1);
  display: flex; flex-direction: column;
}
.secit {
  flex: 0 0 auto; display: flex; align-items: center; gap: 10px; width: 100%;
  height: var(--h-row); padding: 0 var(--sp-3); border-radius: var(--r-s);
  color: var(--c-ink); text-align: left; font-size: var(--t-body-size); font-weight: var(--w-md);
}
.secit :deep(svg) { flex: 0 0 auto; }
.secit:hover { background: var(--c-bg-1); }
.secit.on { background: var(--c-sel); box-shadow: var(--sh-sel); font-weight: var(--w-bd); }
/* 行尾的箭头只在单栏时出现（见下），两栏时内容就在旁边，不需要它 */
.go { display: none; margin-left: auto; color: var(--c-ink-3); }

/* 玻璃只包住内容，内容长了在里面滚（玻璃宿主本身不能滚，滚动放在 .secol） */
.secbody { flex: 1; min-width: 0; max-height: 100%; display: flex; flex-direction: column; }
/* 内容只有 800 宽，左右留白比对话面板收一点，最宽 60 */
.secol { min-height: 0; overflow-y: auto; padding: 21px min(var(--pad-pane), 60px) var(--sp-6); }
.secstack { display: flex; flex-direction: column; gap: var(--sp-8); }
/* 返回钮放在滚动层外面：它是单栏时回列表的唯一入口，内容滚到哪都得在 */
.back {
  display: none; flex: 0 0 auto; align-self: flex-start; align-items: center; gap: var(--sp-1); height: var(--h-ctl);
  margin: 21px 0 0 calc(min(var(--pad-pane), 60px) - 6px); padding: 0 6px;
  border-radius: var(--r-s); color: var(--c-ink-2); font-size: var(--t-body-size);
}
.back:hover { background: var(--c-bg-1); color: var(--c-ink); }

/* 放不下两栏：先列表后详情。这一列成了「点进去」的清单，不是并排的页签：行尾给箭头，不标哪一行「选中」
   （内容没摆在旁边，标了像是已经打开了它；模板里单栏时不给 .on 和 aria-pressed） */
.cols.single { flex-direction: column; align-items: stretch; }
.single .secnav { flex: 0 0 auto; }
.single:not(.picked) .secbody, .single.picked .secnav { display: none; }
.single .go { display: block; }
/* 单栏时面板也只包住内容（不然短小节下面是一大块空玻璃），内容长了才顶到底、在里面滚 */
.single .secbody { flex: 0 1 auto; min-height: 0; }
.single .back { display: inline-flex; }
.single .secol { padding-top: var(--sp-3); }
</style>
