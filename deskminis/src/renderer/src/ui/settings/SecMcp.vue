<script setup lang="ts">
/** T5：MCP 服务器。两种 transport——stdio（本地进程）与 streamable-http（远端 URL）。
 *  env / headers 里可以写 $$VAR 引用环境变量：**原样存取不解析**，
 *  界面上展示引用名本身是安全的，真正的解析在连接时发生（后端 D3/D4）。
 *  configError 只拿到布尔：加载失败的原文可能带明文 headers，不出 minisd；
 *  W1a-4 起另有 configErrorKind 枚举（read / parse / shape），只用来选横幅文案。 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useChat } from '../../stores/chat';
import { buildMcpUpsert, duplicateNameError, formFromOrig, type McpForm, type McpOrig } from '../../lib/mcp/edit';
import UiIcon from '../UiIcon.vue';

const chat = useChat();
const blank: McpForm = { name: '', transport: 'stdio', command: '', args: '', url: '', note: '' };
const form = reactive<McpForm>({ ...blank });
const open = ref(false);
/** W1a-7：打开编辑时的原条目快照。有它就是编辑、没有就是新建；保存与试连都拿它和表单比，只交改过的字段 */
const orig = ref<McpOrig | undefined>();
const err = ref('');
const confirming = ref('');
const testing = ref('');
const testResult = ref<Record<string, string>>({});

/** W1a-5：后端 mcp.servers.list 每次先对比磁盘重读，横幅才敢说「修好后回到这页即可」。
 *  用户多半是切到编辑器改完 servers.json 再切回窗口，这一节并没有重新挂载——窗口重新拿到焦点时也重拉一次，
 *  「切回来」这种回法同样算数。重拉失败（比如引擎断线）不打扰：列表停在上一次的样子，下次挂载或聚焦再拉。 */
function onWindowFocus(): void { void chat.fetchMcpServers().catch(() => { /* 见上 */ }); }
onMounted(() => { void chat.fetchMcpServers(); window.addEventListener('focus', onWindowFocus); });
onBeforeUnmount(() => { window.removeEventListener('focus', onWindowFocus); });
const list = computed(() => chat.mcpServers.servers);
const statusOf = (name: string) => chat.mcpServers.statuses.find(s => s.name === name);

function startNew(): void { Object.assign(form, blank); orig.value = undefined; err.value = ''; open.value = true; }
function startEdit(s: McpOrig): void {
  err.value = '';
  // 快照拷一份参数数组：列表重拉会整个换掉，快照要停在打开编辑那一刻
  orig.value = { name: s.name, transport: s.transport, command: s.command, args: s.args ? [...s.args] : undefined, url: s.url, note: s.note };
  Object.assign(form, formFromOrig(orig.value));
  open.value = true;
}
function cancel(): void { open.value = false; orig.value = undefined; err.value = ''; Object.assign(form, blank); }

/** W1a-7：载荷由 buildMcpUpsert 按补丁语义拼——新建交完整条目，编辑只交改过的字段、改名带 renameFrom、
 *  清空备注发 null、从不带 enabled。原先整条提交，只改一个备注，env / headers / cwd / 超时和停用状态就全没了；
 *  改名是先删旧条目再 upsert，upsert 一失败旧条目就找不回来。 */
async function submit(): Promise<void> {
  err.value = '';
  // 同名新建前端拦（设计稿 §2）：补丁语义下同名「添加」会合并进旧条目，不发请求
  const dup = duplicateNameError(orig.value, form.name, list.value.map(s => s.name));
  if (dup) { err.value = dup; return; }
  try {
    await chat.upsertMcpServer(buildMcpUpsert(orig.value, form));
    cancel();
  } catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
/** W1a-4 开关失败要回滚。勾选框是 :checked 单向绑定，点下去 DOM 已经翻了；后端拒绝时 s.enabled 没变，
 *  Vue 比对 vnode 发现 checked 没变就不会重写 DOM，框会一直停在错的状态。
 *  所以失败后重拉列表（后端写盘失败时内存不变，列表即事实），再把框拨回列表里的值。 */
async function onToggle(s: { name: string; enabled: boolean }, ev: Event): Promise<void> {
  const box = ev.target as HTMLInputElement;
  err.value = '';
  try {
    await chat.toggleMcpServer(s.name, !s.enabled);
  } catch (e) {
    err.value = e instanceof Error ? e.message : String(e);
    try { await chat.fetchMcpServers(); } catch { /* 重拉也失败：按点之前的值拨回 */ }
    const now = chat.mcpServers.servers.find(x => x.name === s.name);
    box.checked = now ? now.enabled : s.enabled;
  }
}
async function remove(name: string): Promise<void> {
  err.value = ''; confirming.value = '';
  try { await chat.removeMcpServer(name); if (orig.value?.name === name) cancel(); }
  catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
/** 试连与保存交同一份载荷：后端 preview 以已存条目为底合并，编辑时已存的 env / headers / cwd / 超时自然带进试连。
 *  同名新建同样先拦：不然试的是「合并进旧条目」之后的那台，连上了也说明不了新填的配置。 */
async function test(): Promise<void> {
  const key = form.name.trim() || '__new__';
  const dup = duplicateNameError(orig.value, form.name, list.value.map(s => s.name));
  if (dup) { err.value = dup; return; }
  err.value = '';
  testing.value = key;
  try {
    const r = await chat.testMcpServer(buildMcpUpsert(orig.value, form));
    testResult.value[key] = r.ok ? `连上了，${r.toolCount ?? 0} 个工具（${r.elapsedMs ?? 0}ms）` : `连不上：${r.error ?? '未知原因'}`;
  } catch (e) {
    testResult.value[key] = `连不上：${e instanceof Error ? e.message : String(e)}`;
  } finally { testing.value = ''; }
}
</script>

<template>
  <section class="f-sec mcp">
    <h2>MCP 服务器</h2>
    <p class="f-note">MCP 服务器给 agent 提供额外工具。改动即时生效，不用重启。</p>

    <!-- T6e-3 补搬：后端 mcp.servers.list 一直回 configError，store 也存着，
         但界面从没读过——servers.json 语法坏了的时候，用户看到的是一个空列表，
         以为服务器凭空消失了。空列表和「读不出来」必须是两句不同的话。
         W1a-4：这里原先有两条横幅同时出现（T5 一条、T6e-3 补搬又加一条），T5 那条还说「修好后回到这页会重读」，
         而 store 只在启动时读一次盘——合成一条。配置读坏时后端拒绝一切写入，横幅要把这件事说出来；
         read 类（权限 / 占用）不是语法问题，不能叫人去查语法。
         W1a-5：后端写前与 list 前都对比磁盘重读，修好文件不用重启了——末句改成「修好后回到这页即可」。
         切到别的设置节再切回来（重新挂载），或者从编辑器切回窗口（onWindowFocus），都会重拉列表。 -->
    <p v-if="chat.mcpServers.configError" class="cfgerr">
      <template v-if="chat.mcpServers.configErrorKind === 'read'">
        servers.json 读不出来——可能没有读取权限、正被其它程序占用，或者同名的是个文件夹。你配置的服务器这次都没有加载。
      </template>
      <template v-else>
        servers.json 解析失败，已按空配置加载——请检查文件语法。你配置的服务器这次都没有加载。
      </template>
      <!-- 分两行：模板分支与后句之间的换行会被压成一个空格，夹在中文句号后面很扎眼 -->
      <br />
      为免覆盖原文件，这里暂时不能添加、修改、启停或删除 MCP 服务器；修好后回到这页即可。
    </p>
    <p v-if="!list.length && !chat.mcpServers.configError" class="f-note">还没有配置 MCP 服务器。</p>
    <div v-if="list.length" class="mlist">
      <!-- 一台一行：左边名字和命令（或地址），右边状态字、编辑删除、启停开关。状态只用字说，连不上才用错误色 -->
      <div v-for="s in list" :key="s.name" class="mrow">
        <span class="minfo">
          <span class="mname">{{ s.name }}</span>
          <span class="mmeta">{{ s.transport === 'stdio' ? (s.command || '（未填命令）') : (s.url || '（未填地址）') }}</span>
          <template v-if="statusOf(s.name)?.status === 'connected'">
            <span v-if="statusOf(s.name)!.limitSkipped?.length" class="mcp-skipped" :title="statusOf(s.name)!.limitSkipped!.join('、')">另有 {{ statusOf(s.name)!.limitSkipped!.length }} 个没加载（超过每台 40 / 全局 120 的上限）</span>
            <span v-if="statusOf(s.name)!.collisionSkipped?.length" class="mcp-skipped" :title="statusOf(s.name)!.collisionSkipped!.join('、')">{{ statusOf(s.name)!.collisionSkipped!.length }} 个与已有工具重名、没加载</span>
          </template>
        </span>
        <span class="mact">
          <span
            v-if="statusOf(s.name)" class="mstate" :class="{ bad: statusOf(s.name)!.status === 'error' }"
            :title="statusOf(s.name)!.lastError || ''"
          >
            {{ statusOf(s.name)!.status === 'connected' ? `${statusOf(s.name)!.toolCount} 个工具`
               : statusOf(s.name)!.status === 'error' ? '连不上' : '空闲' }}
          </span>
          <button class="f-btn ghost" type="button" @click="startEdit(s)">编辑</button>
          <template v-if="confirming === s.name">
            <span class="f-confirm">删掉？</span>
            <button class="f-btn danger" type="button" @click="remove(s.name)">确认删除</button>
            <button class="f-btn ghost" type="button" @click="confirming = ''">取消</button>
          </template>
          <button v-else class="f-btn ghost" type="button" @click="confirming = s.name">删除</button>
          <label class="f-switch" :title="s.enabled ? '停用' : '启用'">
            <input type="checkbox" :checked="s.enabled" :aria-label="`启用 ${s.name}`" @change="onToggle(s, $event)" />
            <i></i>
          </label>
        </span>
      </div>
    </div>

    <!-- 行内操作（开关 / 删除）的错误：表单关着时表单里那条 err 行不渲染，失败就成了「点了没反应」 -->
    <p v-if="err && !open" class="errline">{{ err }}</p>

    <!-- 配置读坏时后端拒绝写入，添加按钮留着只会让人填完一整张表才被拒 -->
    <button v-if="!open && !chat.mcpServers.configError" class="f-btn add" type="button" @click="startNew"><UiIcon name="plus" :size="14" />添加服务器</button>

    <!-- 编辑也在列表下面展开：标题写明在改哪一台，免得和上面的行对不上 -->
    <form v-if="open" class="f-card mform" @submit.prevent="submit">
      <h3>{{ orig ? `编辑 ${orig.name}` : '添加服务器' }}</h3>
      <div class="f-grid">
        <label class="f-label">
          <span>名称</span>
          <input v-model="form.name" class="f-input" placeholder="如 filesystem" required />
        </label>
        <label class="f-label">
          <span>连接方式</span>
          <select v-model="form.transport" class="f-select">
            <option value="stdio">stdio（本地进程）</option>
            <option value="streamable-http">streamable-http（远端）</option>
          </select>
        </label>
      </div>

      <template v-if="form.transport === 'stdio'">
        <label class="f-label">
          <span>命令</span>
          <input v-model="form.command" class="f-input" placeholder="如 npx" required />
        </label>
        <label class="f-label">
          <span>参数</span>
          <textarea v-model="form.args" class="f-area" spellcheck="false" placeholder="-y&#10;@modelcontextprotocol/server-filesystem&#10;D:\My Docs"></textarea>
          <span class="f-hint">每行一个参数；带空格的路径原样写一行即可。</span>
        </label>
      </template>
      <label v-else class="f-label">
        <span>URL</span>
        <input v-model="form.url" class="f-input" placeholder="如 https://mcp.example.com/sse" required />
      </label>

      <label class="f-label">
        <span>备注（可选）</span>
        <input v-model="form.note" class="f-input" placeholder="给自己留一句：这台是干什么的" />
      </label>

      <p v-if="err" class="errline">{{ err }}</p>
      <p v-if="testResult[form.name.trim() || '__new__']" class="testline">
        {{ testResult[form.name.trim() || '__new__'] }}
      </p>
      <div class="f-row">
        <button class="f-btn primary" type="submit">{{ orig ? '保存' : '添加' }}</button>
        <button class="f-btn" type="button" :disabled="!!testing" @click="test">{{ testing ? '试连中…' : '试连接' }}</button>
        <button class="f-btn ghost" type="button" @click="cancel">取消</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
/* 行的排布随本节宽度走（见文件末尾的容器查询） */
.mcp { container: mcp / inline-size; }
.mlist { display: flex; flex-direction: column; }
.mrow {
  display: flex; align-items: center; flex-wrap: wrap; column-gap: var(--sp-4); row-gap: var(--sp-1);
  min-height: var(--h-field); padding: var(--sp-2) 0;
}
/* 名字这一格从 0 起分剩下的宽度：点了「删除」右边多出确认那几个字时，行不会突然折成两行 */
.minfo { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; }
.mname { font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-md); color: var(--c-ink); overflow-wrap: anywhere; }
.mmeta {
  font-family: var(--f-mono); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mcp-skipped { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-warn); }
.mact { flex: 0 0 auto; margin-left: auto; display: flex; align-items: center; gap: var(--sp-1); }
/* 行内的文字按钮收窄内距，和状态字、开关排成一组 */
.mact .f-btn { padding: 0 10px; }
.mstate { margin-right: var(--sp-2); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); white-space: nowrap; }
.mstate.bad { color: var(--c-err); }
.mact .f-confirm { margin-left: var(--sp-1); }
.mact .f-switch { margin-left: var(--sp-3); }

.add { align-self: flex-start; }
.cfgerr { max-width: 560px; font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-err); }

.mform { max-width: 560px; margin-top: var(--sp-2); }
.mform h3 { font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--t-h1-w); color: var(--c-ink); }
.errline { font-size: var(--t-body-size); color: var(--c-err); }
.testline { font-size: var(--t-body-size); color: var(--c-ink-2); }

/* 窄到一行放不下：开关留在名字那一行的右边，状态字和编辑、删除排到下一行靠右。
   .mact 自己不占格子，里面的东西直接参加这一行的换行；名字加开关正好占满第一行，其余的自然落到第二行。
   52 = 开关宽 36 + 名字右边的间距 12 + 列距 4 */
@container mcp (max-width: 440px) {
  .mrow { justify-content: flex-end; column-gap: var(--sp-1); }
  .mact { display: contents; }
  .minfo { flex-basis: calc(100% - 52px); margin-right: var(--sp-3); }
  .mact .f-switch { order: 1; margin-left: 0; }
  .mstate, .mact .f-btn, .mact .f-confirm { order: 2; }
  /* 第二行最右的文字按钮把内距让出去，字和上面的开关右对齐 */
  .mact .f-btn:last-of-type { margin-right: -10px; }
}
</style>
