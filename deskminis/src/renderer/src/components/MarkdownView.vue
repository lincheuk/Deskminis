<script setup lang="ts">
/** MU2a Task 2：Markdown AST → 模板递归渲染（白名单节点闭集，设计 §2.3/§5.1）。
 *  XSS 红线（决策 2c）：全文不直出原始 HTML，文本一律 {{ }} 插值转义；
 *  块级自递归（ul/ol/blockquote 子节点回 MarkdownView）；行内委托 MarkdownInline。
 *  排版先保视觉等价（Task 4 统一迁移到尺度令牌）。 */
import { ref, onBeforeUnmount } from 'vue';
import type { MdNode } from '../lib/markdown/parse';
import MarkdownInline from './MarkdownInline.vue';
import Icon from './Icon.vue';

defineProps<{ nodes: MdNode[] }>();

// 围栏复制：transient ✓ 反馈（1.2s 后还原）；key = 节点在数组中的下标（组件内唯一）
const copiedKey = ref<number | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;
async function copyCode(code: string, key: number): Promise<void> {
  try { await navigator.clipboard.writeText(code); } catch { return; } // 剪贴板不可用静默放弃
  copiedKey.value = key;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { copiedKey.value = null; }, 1200);
}
onBeforeUnmount(() => { if (timer) clearTimeout(timer); });
</script>

<template>
  <div class="md">
    <template v-for="(n, i) in nodes" :key="i">
      <p v-if="n.type === 'paragraph'" class="md-p"><MarkdownInline :nodes="n.children" /></p>
      <h2 v-else-if="n.type === 'heading' && n.level === 2" class="md-h2"><MarkdownInline :nodes="n.children" /></h2>
      <h3 v-else-if="n.type === 'heading'" class="md-h3"><MarkdownInline :nodes="n.children" /></h3>
      <div v-else-if="n.type === 'codeBlock'" class="md-code">
        <div class="md-codebar">
          <span class="md-lang">{{ n.lang || 'text' }}</span>
          <button v-if="!n.open" type="button" class="md-copy" @click="copyCode(n.code, i)">
            <Icon :name="copiedKey === i ? 'check' : 'copy'" :size="13" />
            <span>{{ copiedKey === i ? '已复制' : '复制' }}</span>
          </button>
          <span v-else class="md-copy md-copy-placeholder" aria-hidden="true">
            <Icon name="copy" :size="13" /><span>复制</span>
          </span>
        </div>
        <pre class="md-pre"><code>{{ n.code }}</code></pre>
      </div>
      <ul v-else-if="n.type === 'ul'" class="md-ul">
        <li v-for="(it, k) in n.items" :key="k" class="md-li"><MarkdownView :nodes="it.children" /></li>
      </ul>
      <ol v-else-if="n.type === 'ol'" class="md-ol" :start="n.start">
        <li v-for="(it, k) in n.items" :key="k" class="md-li"><MarkdownView :nodes="it.children" /></li>
      </ol>
      <blockquote v-else-if="n.type === 'blockquote'" class="md-quote"><MarkdownView :nodes="n.children" /></blockquote>
      <!-- 表格不会比内容更窄：外面套一层横向滚动，窄窗口里不把整页撑宽 -->
      <div v-else-if="n.type === 'table'" class="md-tablewrap">
        <table class="md-table">
          <thead><tr><th v-for="(c, k) in n.header" :key="k"><MarkdownInline :nodes="c" /></th></tr></thead>
          <tbody>
            <tr v-for="(row, r) in n.rows" :key="r">
              <td v-for="(c, k) in row" :key="k"><MarkdownInline :nodes="c" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <hr v-else-if="n.type === 'hr'" class="md-hr" />
    </template>
  </div>
</template>

<style scoped>
/* S2：Markdown 正文同对话正文——比例数字（等宽数字只留给 .md-pre 代码块与读数位） */
.md { display: flex; flex-direction: column; gap: var(--sp-3); align-self: stretch; min-width: 0; font-variant-numeric: normal; }
/* 成段的文字有最大行宽：再长一行，眼睛回到下一行行首就要找；代码块与表格不受这个限制 */
.md-p, .md-h2, .md-h3, .md-ul, .md-ol, .md-quote { max-width: var(--w-measure); }
.md-p { margin: 0; white-space: pre-wrap; word-break: break-word; }
.md-h2, .md-h3 { margin: var(--sp-2) 0 0; font-weight: var(--w-bd); }
.md-h2 { font-size: 1.125em; }
.md-h3 { font-size: 1em; }
.md-code { border-radius: var(--r-m); background: var(--c-chip); max-width: 100%; }
/* 语言名与复制安静地待在右上角，不画标题栏、不画分隔线。它占着自己的一小行而不是浮在代码上：
   窄窗口里第一行代码一长就会被盖住 */
.md-codebar {
  display: flex; align-items: center; justify-content: flex-end; gap: var(--sp-1);
  padding: var(--sp-1) var(--sp-1) 0;
  color: var(--c-ink-3); font-size: var(--t-aux-size); line-height: var(--t-aux-lh);
}
.md-lang { padding: 0 var(--sp-1); font-family: var(--f-mono); }
.md-copy {
  display: inline-flex; align-items: center; gap: var(--sp-1); height: var(--h-mini); padding: 0 var(--sp-2);
  border-radius: var(--r-xs); cursor: pointer;
  color: var(--c-ink-3); font-family: var(--f-ui); font-size: var(--t-aux-size);
}
.md-copy-placeholder { visibility: hidden; }
.md-copy:hover { background: var(--c-bg-2); color: var(--c-ink); }
.md-pre {
  margin: 0; padding: 0 var(--sp-4) var(--sp-4); overflow: auto; color: var(--c-ink);
  font-family: var(--f-mono); font-size: var(--t-code-size); line-height: var(--t-code-lh); white-space: pre;
}
.md-ul, .md-ol { margin: 0; padding-left: 1.4em; display: flex; flex-direction: column; gap: var(--sp-1); }
.md-li { min-width: 0; }
.md-li > .md { gap: var(--sp-1); }
.md-quote { margin: 0; padding-left: 14px; border-left: 2px solid var(--c-line-2); color: var(--c-ink-2); }
.md-tablewrap { max-width: 100%; overflow-x: auto; }
/* 表格只留细横线：竖线和表头底色会把一段回答切成电子表格 */
.md-table { border-collapse: collapse; font-size: var(--t-body-size); line-height: var(--t-body-lh); }
.md-table th, .md-table td {
  padding: var(--sp-2) var(--sp-6) var(--sp-2) 0; text-align: left; vertical-align: top;
  border-bottom: 1px solid var(--c-line);
}
.md-table th:last-child, .md-table td:last-child { padding-right: 0; }
.md-table th { font-weight: var(--w-bd); }
.md-hr { border-top: 1px solid var(--c-line); margin: var(--sp-1) 0; }
</style>
