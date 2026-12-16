<script setup lang="ts">
/** N04：诊断只读现有 RPC 应答；每块独立报错，进页不自动运行自检。 */
import { computed, onMounted, reactive } from 'vue';
import { useChat } from '../../stores/chat';
import { formatBytes } from '../../lib/changes/model';
import UiIcon from '../UiIcon.vue';

const chat = useChat();
interface LoadState<T> { data?: T; busy: boolean; error: string }
const processes = reactive<LoadState<Awaited<ReturnType<typeof chat.fetchProcSnapshot>>>>({ busy: false, error: '' });
const checkpoints = reactive<LoadState<Awaited<ReturnType<typeof chat.fetchCheckpointUsage>>>>({ busy: false, error: '' });
const audit = reactive<LoadState<Awaited<ReturnType<typeof chat.fetchAuditRecords>>>>({ busy: false, error: '' });
const selfCheck = reactive<LoadState<Awaited<ReturnType<typeof chat.runDiagnostics>>>>({ busy: false, error: '' });

async function load<T>(state: LoadState<T>, fetch: () => Promise<T>): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  state.error = '';
  state.data = undefined;
  try { state.data = await fetch(); }
  catch (e) { state.error = e instanceof Error ? e.message : String(e); }
  finally { state.busy = false; }
}
const refreshProcesses = () => load(processes, () => chat.fetchProcSnapshot());
const refreshCheckpoints = () => load(checkpoints, () => chat.fetchCheckpointUsage());
const refreshAudit = () => load(audit, () => chat.fetchAuditRecords());
const runSelfCheck = () => load(selfCheck, () => chat.runDiagnostics());
onMounted(() => {
  void refreshProcesses();
  void refreshCheckpoints();
  void refreshAudit();
});

const ownershipText = computed(() => {
  const own = processes.data?.ownership;
  if (!own) return '';
  if (own.state === 'disabled') return '进程托管已停用';
  if (own.state === 'active') return '作业对象已生效';
  return '本次运行还没有启动过子进程';
});
const STATUS_TEXT = { ready: '就绪', warning: '需留意', blocked: '未就绪' };
const PROTECTION_TEXT = { pending: '等待归属', job: '已托管', none: '未托管' };
const KIND_TEXT = { shell: 'Agent shell', terminal: '终端', mcp: 'MCP', acp: 'Antigravity' };
const checks = computed(() => {
  const c = selfCheck.data?.checks;
  if (!c) return [];
  return [
    { label: '模型配置', ...c.providers },
    { label: '默认模型', ...c.defaultProvider },
    { label: '模型组', ...c.fallbackChain },
    { label: '模型目录', ...c.modelCatalog },
    { label: 'Windows 桥', ...c.bridgeNode },
    { label: '同步状态', ...c.syncState },
    { label: '进程托管', ...c.processOwnership },
    ...c.skills.map((s, i) => ({ label: `技能 ${i + 1}`, ...s })),
  ];
});
</script>

<template>
  <section class="f-sec diagnostics">
    <h2>诊断</h2>
    <p class="f-note">查看本机运行状态。自检只检查配置，不调用模型、执行工具或连接 Windows 桥。</p>

    <!-- 四块同一种节奏：小标题一行，右边是这一块的结论和操作，下面列明细。块与块之间只靠留白分开 -->
    <div class="blk" data-diagnostic="processes">
      <div class="bhead">
        <h3>进程树托管</h3>
        <span v-if="processes.data" class="bstate">{{ ownershipText }}</span>
        <button class="f-btn ghost" type="button" :disabled="processes.busy" @click="refreshProcesses">{{ processes.busy ? '读取中…' : '刷新' }}</button>
      </div>
      <p v-if="processes.error" class="errline" role="alert">{{ processes.error }}</p>
      <template v-if="processes.data">
        <p v-if="processes.data.ownership.reason" class="f-note">停用原因：{{ processes.data.ownership.reason }}</p>
        <p v-if="processes.data.ownership.lastFailure" class="f-note">最近一次托管失败：{{ processes.data.ownership.lastFailure }}</p>
        <p class="f-hint">本代引擎 {{ processes.data.epoch }} · 当前未结束与最近结束的进程树</p>
        <p v-if="!processes.data.trees.length" class="f-note">暂无进程树记录</p>
        <ul v-else class="rows">
          <li v-for="tree in processes.data.trees" :key="tree.id" class="row">
            <span class="rinfo">
              <span class="rname">{{ KIND_TEXT[tree.kind] }}</span>
              <span class="rmeta">PID {{ tree.root?.pid ?? '尚未取得' }} · {{ tree.endedAt ? '已结束' : '未结束' }}<template v-if="tree.sessionId"> · 会话：{{ tree.sessionId }}</template><template v-if="tree.ownerRef"> · 服务器：{{ tree.ownerRef }}</template></span>
              <span v-if="tree.protectionReason" class="rmeta">{{ tree.protectionReason }}</span>
            </span>
            <span class="rstate">{{ PROTECTION_TEXT[tree.protection] }}</span>
          </li>
        </ul>
      </template>
    </div>

    <div class="blk" data-diagnostic="checkpoints">
      <div class="bhead">
        <h3>文件检查点</h3>
        <span v-if="checkpoints.data" class="bstate">占用 {{ formatBytes(checkpoints.data.usedBytes) }} / 配额 {{ formatBytes(checkpoints.data.quotaBytes) }}</span>
        <button class="f-btn ghost" type="button" :disabled="checkpoints.busy" @click="refreshCheckpoints">{{ checkpoints.busy ? '读取中…' : '刷新' }}</button>
      </div>
      <p v-if="checkpoints.error" class="errline" role="alert">{{ checkpoints.error }}</p>
      <template v-if="checkpoints.data">
        <p class="f-note">{{ checkpoints.data.checkpointCount }} 条检查点 · {{ checkpoints.data.blobCount }} 个内容块 · 保留 {{ checkpoints.data.retentionDays }} 天</p>
        <p class="f-hint">受保护内容 {{ formatBytes(checkpoints.data.protectedBytes) }} · 单文件上限 {{ formatBytes(checkpoints.data.maxFileBytes) }}</p>
        <p v-if="checkpoints.data.overQuota" class="errline">受保护内容超过配额，不能自动清理。</p>
      </template>
    </div>

    <div class="blk" data-diagnostic="self-check">
      <div class="bhead">
        <h3>配置自检</h3>
        <span v-if="selfCheck.data" class="bstate" :class="selfCheck.data.overall">自检结果：{{ STATUS_TEXT[selfCheck.data.overall] }}</span>
        <button class="f-btn primary" type="button" :disabled="selfCheck.busy" @click="runSelfCheck">{{ selfCheck.busy ? '自检中…' : '运行自检' }}</button>
      </div>
      <p v-if="selfCheck.error" class="errline" role="alert">{{ selfCheck.error }}</p>
      <p v-if="!selfCheck.data && !selfCheck.busy && !selfCheck.error" class="f-note">还没有运行自检</p>
      <template v-if="selfCheck.data">
        <!-- 结论都写成字：就绪是弱字，需留意加粗，未就绪才用错误色 -->
        <ul class="rows">
          <li v-for="check in checks" :key="check.label" class="row">
            <span class="rinfo">
              <span class="rname">{{ check.label }}</span>
              <span v-if="check.detail" class="rmeta">{{ check.detail }}</span>
            </span>
            <span class="rstate" :class="check.status">{{ STATUS_TEXT[check.status] }}</span>
          </li>
        </ul>
        <p v-if="!selfCheck.data.checks.skills.length" class="f-note">没有启用的技能</p>
        <details>
          <summary><UiIcon name="chevronRight" :size="14" />已配对设备（{{ selfCheck.data.checks.pairing.length }}）</summary>
          <ul class="rows">
            <li v-for="peer in selfCheck.data.checks.pairing" :key="peer.peerFingerprint" class="row">
              <span class="rinfo">
                <span class="rname">{{ peer.peerName }}</span>
                <span class="rmeta">{{ peer.peerFingerprint }}<template v-if="peer.address"> · {{ peer.address }}</template></span>
              </span>
            </li>
          </ul>
        </details>
        <details class="prompt-preview">
          <summary><UiIcon name="chevronRight" :size="14" />系统提示预览（约 {{ selfCheck.data.estimatedTokens }} tokens）</summary>
          <pre>{{ selfCheck.data.promptPreview }}</pre>
        </details>
      </template>
    </div>

    <div class="blk" data-diagnostic="audit">
      <div class="bhead">
        <h3>最近审计记录</h3>
        <span v-if="audit.data" class="bstate">共 {{ audit.data.total }} 条 · 显示 {{ audit.data.rows.length }} 条</span>
        <button class="f-btn ghost" type="button" :disabled="audit.busy" @click="refreshAudit">{{ audit.busy ? '读取中…' : '刷新' }}</button>
      </div>
      <p class="f-note">最近 20 条权限与安全记录，载荷由引擎脱敏。展开可查看详情。</p>
      <p v-if="audit.error" class="errline" role="alert">{{ audit.error }}</p>
      <template v-if="audit.data">
        <p v-if="!audit.data.rows.length" class="f-note">暂无审计记录</p>
        <div v-else class="audits">
          <details v-for="row in audit.data.rows" :key="row.id">
            <summary><UiIcon name="chevronRight" :size="14" /><span><span class="evt">{{ row.eventType }}</span><span v-if="row.sessionId" class="evs"> · {{ row.sessionId }}</span></span></summary>
            <p class="f-hint">记录：{{ row.id }}</p>
            <pre>{{ JSON.stringify(row.payload, null, 2) }}</pre>
          </details>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
/* 块与块之间比块内多留一截：标题和它的说明是一组，下一块要一眼分得开 */
.blk { margin-top: var(--sp-3); display: flex; flex-direction: column; gap: 2px; }
.bhead { display: flex; align-items: center; gap: 14px; }
.bhead h3 { flex: 1 0 auto; font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--t-h1-w); color: var(--c-ink); }
/* 结论通常只有几个字；窄窗口里放不下就在右边折行，不挤掉标题 */
.bstate { flex: 0 1 auto; min-width: 0; text-align: right; font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); }
/* 文字按钮的字落在面板文字的右边线上 */
.bhead .f-btn.ghost { margin-right: -14px; }
.blk .f-note, .errline { max-width: 560px; }
.errline { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-err); }

.rows { list-style: none; margin-top: var(--sp-2); display: flex; flex-direction: column; }
.row { display: flex; align-items: center; gap: var(--sp-4); min-height: var(--h-field); padding: var(--sp-1) 0; }
.rinfo { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.rname { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink); }
.rmeta { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); overflow-wrap: anywhere; }
.rstate { flex: 0 0 auto; font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); white-space: nowrap; }
.rstate.warning, .bstate.warning { color: var(--c-ink); font-weight: var(--w-bd); }
.rstate.blocked, .bstate.blocked { color: var(--c-err); font-weight: var(--w-bd); }

.audits { margin-top: var(--sp-1); display: flex; flex-direction: column; }
summary {
  display: flex; align-items: center; gap: var(--sp-2); min-height: var(--h-row); list-style: none; cursor: pointer;
  font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink); overflow-wrap: anywhere;
}
summary::-webkit-details-marker { display: none; }
/* 箭头在 14px 的格子里左边空着 5px：往左收回去，箭头才和上面的文字左对齐 */
summary :deep(svg) { flex: 0 0 auto; margin-left: -5px; color: var(--c-ink-2); transition: transform .15s ease; }
details[open] > summary :deep(svg) { transform: rotate(90deg); }
/* 展开的内容和摘要的字对齐，不和箭头对齐 */
details > :not(summary) { margin-left: 17px; }
.evt { font-family: var(--f-mono); font-size: var(--t-code-size); }
.evs { color: var(--c-ink-2); }
pre {
  margin-top: var(--sp-2); margin-bottom: var(--sp-2); max-height: 320px; overflow: auto;
  padding: var(--sp-2) var(--sp-3); border-radius: var(--r-xs); background: var(--c-chip);
  white-space: pre-wrap; overflow-wrap: anywhere; font: var(--t-aux-size)/1.6 var(--f-mono); color: var(--c-ink);
}
.f-note, .f-hint, .errline { overflow-wrap: anywhere; }
</style>
