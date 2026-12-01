<script setup lang="ts">
/** MU2a Task 2：行内节点递归渲染（bold/italic/strikethrough/inlineCode/link/text）。
 *  文本一律 {{ }} 插值转义，全文不直出原始 HTML（XSS 红线，决策 2c）；
 *  link 的 href 已在解析层过协议白名单（isSafeHref），此处仅负责渲染。 */
import type { MdInline } from '../lib/markdown/parse';

defineProps<{ nodes: MdInline[] }>();
</script>

<template>
  <template v-for="(n, i) in nodes" :key="i">
    <strong v-if="n.type === 'bold'" class="md-b"><MarkdownInline :nodes="n.children" /></strong>
    <em v-else-if="n.type === 'italic'" class="md-i"><MarkdownInline :nodes="n.children" /></em>
    <s v-else-if="n.type === 'strikethrough'" class="md-s"><MarkdownInline :nodes="n.children" /></s>
    <!-- 短的一段（命令、端口、函数名）不在中间断行；长的（路径、整条命令）照常折行，免得窄窗口里撑出横向滚动 -->
    <code v-else-if="n.type === 'inlineCode'" class="md-icode" :class="{ short: n.text.length <= 24 }">{{ n.text }}</code>
    <a v-else-if="n.type === 'link'" class="md-link" :href="n.href" target="_blank" rel="noopener"><MarkdownInline :nodes="n.children" /></a>
    <template v-else>{{ n.type === 'text' ? n.text : '' }}</template>
  </template>
</template>

<style scoped>
.md-b { font-weight: var(--w-bd); }
/* 行内代码只换字体、不铺底色：一句话里夹几段代码时，色块会把句子打碎。
   等宽字比正文宽，词距收一点，读起来才不像隔开的几个词 */
.md-icode { font-family: var(--f-mono); font-size: .875em; word-spacing: -.18em; word-break: break-word; }
.md-icode.short { white-space: nowrap; }
.md-link { color: var(--c-link); text-decoration: none; }
.md-link:hover { text-decoration: underline; }
</style>
