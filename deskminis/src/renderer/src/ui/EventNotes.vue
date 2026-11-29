<script setup lang="ts">
/** V2：事件提示条。降级 / 压缩 / 卸载 / 修剪 / 重试 / 出错 / 同步 / 压缩失败 / 能力兼容（F01）九类一套语法：
 *  `[图标] 短句 · 详情[›] [重试 | 新建会话接力]`。
 *
 *  为什么必须有：出错时没有重试入口，用户只能重新打一遍问题；
 *  降级到备选模型时不告知，用户拿着次一档模型的输出以为是主模型给的。
 *  文案与语调走 lib/eventnote/copy（纯函数，已有单测），这里只负责渲染。 */
import { computed, onUnmounted, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { eventCopy } from '../lib/eventnote/copy';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const nowMs = ref(Date.now());
const tick = setInterval(() => { nowMs.value = Date.now(); }, 1000);
onUnmounted(() => clearInterval(tick));
const activeRetry = computed(() => chat.retryNote ? [...chat.eventNotes].reverse().find(n => n.retry) : undefined);
watch(activeRetry, () => { nowMs.value = Date.now(); }, { flush: 'sync' });

/** copy 层给的是旧 Icon.vue 的名字，新图标集没有 info：统一在这里落地映射，
 *  漏掉的一律退回 alert（宁可图标不精确，也不要一个透明的空位）。 */
const ICONS: Record<string, string> = {
  fallback: 'alert', compacted: 'refresh', offloaded: 'folder',
  pruned: 'trash', retry: 'clock', error: 'alert', synced: 'check',
  compactFailed: 'alert', capability: 'alert', contextRecovery: 'refresh',
};
// compactFailed 走 warn：没压成只是没减压，回合照常进行；漏登会退回 info，警告看起来像普通提示。
// F01 capability 同理：回合照常进行，但发出去的内容与用户以为的不一样（跳过模型、图片/工具改文字），要醒目
const TONES: Record<string, string> = {
  fallback: 'warn', compacted: 'info', offloaded: 'info',
  pruned: 'info', retry: 'warn', error: 'err', synced: 'ok',
  // F03 contextRecovery 走 warn：请求被端点拒绝过一次，发出去的内容因此被调低输出 / 修剪 / 裁剪 / 压缩过，要醒目
  compactFailed: 'warn', capability: 'warn', contextRecovery: 'warn',
};
/** W2a-6：store 按事件的 code / cause 定好的短句优先（设计稿 §3 第 5 条）——带分类码的错误不能再对原始报文
 *  跑状态码正则（绑定错误的响应体里一个独立的 5xx 就会被说成「服务暂时不可用」）；没有才按 kind 现算。 */
function shortOf(n: (typeof chat.eventNotes)[number]): string {
  if (n.retry) {
    if (n !== activeRetry.value) return '重试记录（第 ' + n.retry.attempt + ' 次）';
    const seconds = Math.max(0, Math.ceil((n.ts + n.retry.delayMs - nowMs.value) / 1000));
    return seconds > 0 ? seconds + ' 秒后重试（第 ' + n.retry.attempt + ' 次）' : '正在重试（第 ' + n.retry.attempt + ' 次）';
  }
  if (n.short) return n.short;
  if (n.kind === 'synced') return '已与其他设备同步';
  return eventCopy(n.kind, n.detail).short || n.detail || '';
}
</script>

<template>
  <div v-if="chat.eventNotes.length" class="notes">
    <div v-for="(n, i) in chat.eventNotes" :key="i" class="note" :class="`tone-${TONES[n.kind] ?? 'info'}`">
      <UiIcon :name="ICONS[n.kind] ?? 'alert'" :size="14" />
      <span class="short">{{ shortOf(n) }}</span>
      <details v-if="n.detail" class="det">
        <summary>详情</summary>
        <span class="dtext">{{ n.detail }}</span>
      </details>
      <button v-if="n.retryable" class="rt" type="button" @click="chat.retryLast()">重试</button>
      <!-- W2a-6：上下文已满时原地重试必然再满，给的出路是新建会话接力（只预填接力草稿，不替用户发送） -->
      <button v-if="n.relay" class="rt relay" type="button" @click="chat.relayToNewSession()">新建会话接力</button>
    </div>
  </div>
</template>

<style scoped>
/* 每条事件是安静的一行：小图标 + 短句，不铺底色。语调只靠图标与文字的颜色，
   要紧的两种（警示、出错）才上语义色，其余与次文字同色 */
.notes { display: flex; flex-direction: column; align-items: flex-start; gap: var(--sp-1); }
.note {
  display: flex; align-items: center; flex-wrap: wrap; column-gap: var(--sp-2); row-gap: var(--sp-1); max-width: 100%;
  font-size: var(--t-item-size); line-height: 26px;
}
.note :deep(svg) { flex: 0 0 auto; }
.short { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tone-warn { color: var(--c-warn); }
.tone-err { color: var(--c-err); }
.tone-info, .tone-ok { color: var(--c-ink-2); }

.det { min-width: 0; }
/* 详情展开后另起一行，长报文不把短句和按钮挤出去 */
.det[open] { flex-basis: 100%; }
.det summary { cursor: pointer; color: var(--c-ink-3); }
.det summary:hover { color: var(--c-ink); }
.dtext {
  display: block; margin-top: var(--sp-1); padding: var(--sp-2) var(--sp-3);
  background: var(--c-chip); border-radius: var(--r-s); color: var(--c-ink-2);
  font-family: var(--f-mono); font-size: var(--t-code-size); line-height: var(--t-code-lh);
  word-break: break-all; white-space: pre-wrap;
}
.rt {
  flex: 0 0 auto; height: var(--h-mini); padding: 0 var(--sp-3); cursor: pointer;
  border-radius: var(--r-s); font-size: var(--t-aux-size); font-weight: var(--w-md);
  color: var(--c-ink); box-shadow: inset 0 0 0 1px var(--c-line-2);
}
.rt:hover { background: var(--c-bg-1); }
/* 接力钮用深墨填充：它是「往前走」的出路，不是线框重试钮那种「再来一次」，两者不能长得一样 */
.rt.relay { background: var(--c-brand); color: var(--c-brand-ink); box-shadow: none; }
.rt.relay:hover { filter: brightness(1.12); }
</style>
