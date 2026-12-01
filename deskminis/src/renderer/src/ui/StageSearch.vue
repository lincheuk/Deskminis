<script setup lang="ts">
/** T5：会话搜索。
 *
 *  **边界要说清楚**：后端没有消息全文索引（没有 chat.sessions.search 这类 RPC），
 *  所以这里搜的是**会话标题**，不是消息正文。做全文搜索要在 minisd 侧建索引，
 *  是另一个量级的东西——留候选。界面上直说，不让用户以为搜不到就是没有。 */
import { computed, nextTick, onMounted, ref } from 'vue';
import { useChat } from '../stores/chat';
import { fmtRelative } from '../lib/time/relative';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const emit = defineEmits<{ (e: 'view', v: 'chat'): void }>();
const q = ref('');
const box = ref<HTMLInputElement | null>(null);
const nowSec = Math.floor(Date.now() / 1000);

onMounted(async () => { await nextTick(); box.value?.focus(); });

const hits = computed(() => {
  const k = q.value.trim().toLowerCase();
  if (!k) return chat.sessions.slice(0, 30);
  return chat.sessions.filter(s => (s.title || '新会话').toLowerCase().includes(k));
});

/** 标题拆成「命中前 / 命中的字 / 命中后」三段，命中的字加粗：一眼看出对上的是哪几个字。规则与 hits 相同（不分大小写的子串）。 */
function mark(title: string): [string, string, string] {
  const k = q.value.trim();
  const i = k ? title.toLowerCase().indexOf(k.toLowerCase()) : -1;
  return i < 0 ? [title, '', ''] : [title.slice(0, i), title.slice(i, i + k.length), title.slice(i + k.length)];
}

function open(id: string): void { void chat.open(id); emit('view', 'chat'); }
</script>

<template>
  <div class="search">
    <div class="box" role="search">
      <UiIcon name="search" :size="16" />
      <input ref="box" v-model="q" class="qin" placeholder="按标题搜索会话" aria-label="按标题搜索会话" />
      <button v-if="q" class="clr" type="button" title="清空" aria-label="清空" @click="q = ''"><UiIcon name="x" :size="16" /></button>
    </div>
    <p class="meta"><span v-if="q.trim()" class="tnum">{{ hits.length }} 个会话</span><span>搜的是会话标题。消息正文还没有索引，搜不到不代表没有。</span></p>

    <p v-if="!hits.length" class="empty">{{ q.trim() ? '没有匹配的会话。' : '还没有会话。' }}</p>
    <ul v-else class="hits" aria-label="搜索结果">
      <li v-for="s in hits" :key="s.id">
        <button type="button" class="hit" @click="open(s.id)">
          <span class="htitle"><template v-for="(t, i) in mark(s.title || '新会话')" :key="i"><strong v-if="i === 1">{{ t }}</strong><template v-else>{{ t }}</template></template></span>
          <span class="htime tnum">{{ s.updatedAt ? fmtRelative(s.updatedAt, nowSec) : '' }}</span>
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
/* 面板内留白照定稿；外框（玻璃、圆角、滚动）由 AppShell 的 .page 给 */
.search { padding: var(--sp-6) var(--pad-pane) 28px; display: flex; flex-direction: column; }

/* 搜索框比表单输入框高一档：它是这一页唯一的主角。触屏上跟着 --h-field 一起加高 */
.box {
  height: calc(var(--h-field) + var(--sp-1)); padding: 0 6px 0 14px;
  display: flex; align-items: center; gap: 10px;
  border-radius: var(--r-s); background: var(--c-sel); box-shadow: inset 0 0 0 1px var(--c-line-2);
}
/* 焦点环画在整个框上（输入框本身的环掐掉，框里还有图标和清空钮）。进页就自动聚焦，
   所以这是框的常态：描边不变，只在外面加一圈淡环，不用表单输入框那道墨色实线 */
.box:focus-within { box-shadow: inset 0 0 0 1px var(--c-line-2), var(--sh-focus); }
.box > :deep(svg) { flex: 0 0 auto; color: var(--c-ink-2); }
.qin {
  flex: 1; min-width: 0; height: 100%; background: none; outline: none;
  font-size: var(--t-body-size); color: var(--c-ink);
}
.qin::placeholder { color: var(--c-ink-3); }
.clr {
  flex: 0 0 auto; width: var(--h-ctl); height: var(--h-ctl); border-radius: var(--r-s);
  display: inline-flex; align-items: center; justify-content: center; color: var(--c-ink-2);
}
.clr:hover { background: var(--c-bg-2); color: var(--c-ink); }

.meta {
  margin-top: var(--sp-3); display: flex; flex-wrap: wrap; column-gap: 18px;
  font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink-3);
}
.empty { margin-top: var(--sp-5); font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }

/* 结果行：文字对齐面板的文字边线，悬停底色向两侧伸出去，不把文字往里推 */
.hits { margin-top: var(--sp-4); list-style: none; display: flex; flex-direction: column; }
.hit {
  width: calc(100% + var(--sp-3) * 2); margin: 0 calc(var(--sp-3) * -1); padding: 6px var(--sp-3);
  display: flex; align-items: baseline; gap: var(--sp-6);
  border-radius: var(--r-s); text-align: left; color: var(--c-ink);
}
.hit:hover { background: var(--c-bg-2); }
.htitle {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--t-h2-size); line-height: var(--t-h2-lh);
}
.htitle strong { font-weight: 700; }
.htime { flex: 0 0 auto; font-size: var(--t-item-size); color: var(--c-ink-3); white-space: nowrap; }
</style>
