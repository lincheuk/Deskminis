<script setup lang="ts">
/** 左栏：没有底色，文字直接落在光场上。从上到下是字标、导航行、按自然日分组的会话
 *  （lib/nav/group 纯模块）、底部的设置与设备。所在视图与当前会话用同一种选中高亮。 */
import { computed, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { rpc } from '../rpc';
import { sessionMarkdown } from '../lib/session-markdown';
import { DELETE_SCOPE_TEXT, deleteScope, type DeviceListState } from '../lib/devices/delete-scope';
import { groupSessions } from '../lib/nav/group';
import { normalizeBinding, describeBinding } from '../lib/models/binding';
import { waitingSessionIds } from '../lib/perm/scope';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const emit = defineEmits<{ (e: 'view', v: 'chat' | 'search' | 'cron' | 'assistants' | 'market' | 'settings' | 'devices'): void }>();
/** compact = 只剩图标的窄条。产出物预览打开时自动进入——舞台要让给产出物，
 *  会话列表这时不是必需品（参考图里有预览的几张，左侧都只剩一条图标栏）。 */
const props = defineProps<{ view: string; compact?: boolean }>();

const nowSec = ref(Math.floor(Date.now() / 1000));
setInterval(() => { nowSec.value = Math.floor(Date.now() / 1000); }, 60_000);

const groups = computed(() => groupSessions(chat.sessions, nowSec.value));
/** W2b-2：哪些会话的回合正卡在权限卡上。卡只在它自己的会话里渲染，行上不标的话，
 *  用户在别的会话里看不出谁在等——没人去批，那张卡 90 秒后被自动拒绝。 */
const waiting = computed(() => waitingSessionIds(chat.pendingPerms));
/** 图标条不渲染会话列表，行上的「等你批准」跟着没了：在列表的位置留一个标记，点它去最早在等的那个会话
 *  （它的卡离超时最近）。对话视图里当前会话的卡就在预览旁边，看得见，不算。 */
const waitingAway = computed(() => [...waiting.value].find(id => id !== chat.activeId || props.view !== 'chat'));
/** 收起了哪些分组（按组名记）。只在本窗口有效，不持久化。 */
const collapsed = ref(new Set<string>());
function toggleGroup(label: string): void {
  if (collapsed.value.has(label)) collapsed.value.delete(label);
  else collapsed.value.add(label);
}
/** 收起的组里，在等批准的会话照样露在外面：藏起来就没人去批，卡 90 秒后被自动拒绝。 */
function shownItems(g: (typeof groups.value)[number]) {
  return collapsed.value.has(g.label) ? g.items.filter(s => waiting.value.has(s.id)) : g.items;
}

async function newChat(): Promise<void> {
  await chat.newSession();
  emit('view', 'chat');
}
function openSession(id: string): void {
  void chat.open(id);
  emit('view', 'chat');
}

// ---- Y1：会话行 ⋮ 菜单（MU6 / B1 / J2 立，T 波换壳丢；从旧 SessionList 逐项搬回）----
type S = (typeof chat.sessions)[number];
/** **行内展开，不浮层**：.list 是 overflow:auto，浮层会被裁掉——MU5 §15 为「弹层被容器裁掉」
 *  吃过一次「点了没反应」的亏，旧 SessionList 从一开始就绕开，这里照搬；顺带避开层级槽位的不变量。 */
const menuFor = ref('');
const confirmDelete = ref('');
/** F11B：删除确认里说明这次删除会影响到哪里。每次进确认态都重新确认一遍已配对设备与暂停状态——
 *  手里的设备列表可能还是初值（没开过设备页），或是上一次确认时的（期间可能在别处配了对）。
 *  刷新失败不当成「没有已配对设备」：那会把范围说小。不因为还在确认就禁用「删除」，文案已按可能传播来说。 */
const deviceList = ref<DeviceListState>('checking');
watch(confirmDelete, id => {
  if (!id) return;
  deviceList.value = 'checking';
  // 暂停态读不回来时沿用启动时读到的值
  void chat.refreshSyncPaused().catch(() => { /* 见上 */ });
  // 比较 id：这一行的刷新回来时用户可能已经在看另一行的确认
  chat.refreshDevices().then(
    () => { if (confirmDelete.value === id) deviceList.value = chat.devicesLoaded ? 'fresh' : 'failed'; },
    () => { if (confirmDelete.value === id) deviceList.value = 'failed'; },
  );
});
const deleteScopeNote = computed(() => DELETE_SCOPE_TEXT[deleteScope(chat.devices.length, chat.syncPaused, deviceList.value)]);
const pinErrs = ref<Record<string, string>>({});
async function onPin(s: S): Promise<void> {
  delete pinErrs.value[s.id];
  try { await chat.setSessionPinned(s.id, !s.pinnedAt); }
  catch (e) { pinErrs.value[s.id] = e instanceof Error ? e.message : String(e); }
}
const exportingIds = ref(new Set<string>());
const exportPaths = ref<Record<string, string>>({});
const exportErrs = ref<Record<string, string>>({});
async function onExport(s: S): Promise<void> {
  if (exportingIds.value.has(s.id)) return;
  exportingIds.value.add(s.id);
  delete exportPaths.value[s.id]; delete exportErrs.value[s.id];
  const exportedAt = new Date();
  try {
    // 不带have：导出这一行的全部落库消息，与当前打开的会话和增量缓存无关。
    const messages = await rpc.call('chat.messages.list', { sessionId: s.id });
    if (!Array.isArray(messages)) throw new Error('会话消息读取失败');
    const bridge = (window as any).deskminis;
    if (typeof bridge?.exportMarkdown !== 'function') throw new Error('当前环境不支持导出 Markdown');
    const path = await bridge.exportMarkdown(s.title || '新会话', sessionMarkdown(messages, s.title, exportedAt));
    if (path !== null) exportPaths.value[s.id] = path;
  } catch (e) { exportErrs.value[s.id] = e instanceof Error ? e.message : String(e); }
  finally { exportingIds.value.delete(s.id); }
}
const renameFor = ref('');
const renameText = ref('');
const renameErr = ref('');
/** W1b-4：删除运行中的会话，后端要先让它停下、等它收尾（最长约 10 秒），停不下来就报错不删。
 *  以前 onDelete await 完直接收菜单、不接异常：等待期间按钮毫无反应，失败是一次未处理拒绝——又是「点了没反应」。
 *  现在删除中这一行的两颗按钮禁用、删除钮改字；失败原因落在这一行的菜单里（与重命名同一种 .smenu-err），
 *  菜单不收，停下来之后可以再点一次。
 *  删除中与报错都按行记：后端 chat.sessions.delete 逐会话各自 stopRun，并发删不同会话没问题。
 *  审查逮到过全局闸的回归：A 删除中去 B 行点「删除」，按钮可点、却不发请求也不提示。
 *  报错也按行留着：A 删除中用户去开了 B 的菜单，A 的失败原因要等用户回 A 行看见，不能被换行开菜单清掉。 */
const deletingIds = ref(new Set<string>());
const deleteErrs = ref<Record<string, string>>({});
function closeRename(): void { renameFor.value = ''; renameText.value = ''; renameErr.value = ''; }
function toggleMenu(id: string): void {
  if (menuFor.value === id) delete deleteErrs.value[id]; // 自己收起这一行：报错看过了
  menuFor.value = menuFor.value === id ? '' : id;
  confirmDelete.value = ''; // 换行即清掉确认态，避免「在 A 行点了确认、切到 B 行还悬着」
  closeRename();
}
function cancelDelete(id: string): void {
  confirmDelete.value = '';
  delete deleteErrs.value[id];
}
async function onDelete(id: string): Promise<void> {
  if (deletingIds.value.has(id)) return; // 同一行等待期间连点不重复发；别的行照常删
  deletingIds.value.add(id);
  delete deleteErrs.value[id];
  try {
    await chat.deleteSession(id);
    // 等待期间用户可能已经去别的行开了菜单：只收自己这一行的，别把人家刚打开的关掉
    if (menuFor.value === id) { menuFor.value = ''; confirmDelete.value = ''; }
  } catch (e) {
    deleteErrs.value[id] = e instanceof Error ? e.message : String(e);
  } finally {
    deletingIds.value.delete(id);
  }
}
/** B1 重命名：预填现标题（改名多半是微调不是重写）。后端会拒空标题与超 50 字，
 *  错误必须落在菜单里——吞掉就成了「点了确认没反应」。 */
function startRename(s: S): void {
  renameFor.value = s.id;
  renameText.value = s.title || '';
  renameErr.value = '';
}
async function submitRename(id: string): Promise<void> {
  try {
    await chat.renameSession(id, renameText.value);
    closeRename();
    menuFor.value = '';
  } catch (e) { renameErr.value = e instanceof Error ? e.message : String(e); }
}
/** 绑定值回显归一化：旧库存量是裸 provider id（J2 之前），select 选项是带前缀的值——
 *  不补前缀，旧绑定行会错显成「跟随全局默认」（后端兼容分支同一语义）。
 *  Z2 起归一化收进纯模块 lib/models/binding（此前这里与 StageAssistants 各写一份）。 */
function bindingValue(s: S): string {
  return normalizeBinding(s.modelBinding);
}
/** 会话绑了哪个助手：行上不画标记（定稿的会话行只有标题），悬停时在提示里说。 */
function assistantHint(s: S): string | undefined {
  const name = s.assistantId && chat.assistants.find(a => a.id === s.assistantId)?.name;
  return name ? `助手：${name}` : undefined;
}
/** 绑定指向的模型 / 模型组已被删除时，下拉里没有它的选项——补一个禁用项如实显示，而不是显示成空白。 */
function bindingView(s: S) { return describeBinding(s.modelBinding, chat.providers, chat.modelGroups, chat.defaultProviderId); }
</script>


<template>
  <nav class="rail" :class="{ compact: props.compact }" aria-label="导航与会话">
    <div class="brand"><template v-if="!props.compact">DeskMinis</template></div>

    <div class="nav">
      <!-- 新会话页（还没有选中会话）算作停在「新建会话」上 -->
      <button class="newbtn" type="button" :class="{ on: props.view === 'chat' && !chat.activeId }" :aria-current="props.view === 'chat' && !chat.activeId ? 'page' : undefined" :title="props.compact ? '新建会话' : ''" @click="newChat">
        <UiIcon name="plus" :size="16" /><span v-if="!props.compact">新建会话</span>
      </button>
      <button class="navit" type="button" :class="{ on: props.view === 'search' }" :aria-current="props.view === 'search' ? 'page' : undefined" :title="props.compact ? '搜索会话' : ''" @click="emit('view', 'search')">
        <UiIcon name="search" :size="16" /><span v-if="!props.compact">搜索会话</span>
      </button>
      <button class="navit" type="button" :class="{ on: props.view === 'cron' }" :aria-current="props.view === 'cron' ? 'page' : undefined" :title="props.compact ? '定时任务' : ''" @click="emit('view', 'cron')">
        <UiIcon name="clock" :size="16" /><span v-if="!props.compact">定时任务</span>
      </button>
      <button class="navit" type="button" :class="{ on: props.view === 'assistants' }" :aria-current="props.view === 'assistants' ? 'page' : undefined" :title="props.compact ? '助手' : ''" @click="emit('view', 'assistants')">
        <UiIcon name="robot" :size="16" /><span v-if="!props.compact">助手</span>
        <span v-if="!props.compact && chat.assistants.length" class="cnt tnum">{{ chat.assistants.length }}</span>
      </button>
      <button class="navit" type="button" :class="{ on: props.view === 'market' }" :aria-current="props.view === 'market' ? 'page' : undefined" :title="props.compact ? '扩展市场' : ''" @click="emit('view', 'market')">
        <UiIcon name="grid" :size="16" /><span v-if="!props.compact">扩展市场</span>
      </button>
    </div>

    <div v-if="!props.compact" class="list">
      <div v-if="!chat.sessions.length" class="empty">还没有会话<br />点上面「新建会话」开始</div>
      <template v-for="g in groups" :key="g.label">
        <button type="button" class="ghead" :aria-expanded="!collapsed.has(g.label)" @click="toggleGroup(g.label)">
          <span>{{ g.label }}</span><UiIcon :name="collapsed.has(g.label) ? 'chevronRight' : 'chevronDown'" :size="12" />
        </button>
        <!-- v-for 挂在 template 上：会话行与它的行内菜单是**两个兄弟节点**。旧 SessionList 曾把 v-for
             挂在行上，菜单里的 s 变成 undefined，整个列表渲染挂掉——源码守卫与 typecheck 都抓不到，真跑才暴露。 -->
        <template v-for="s in shownItems(g)" :key="s.id">
          <div class="srw" :class="{ on: s.id === chat.activeId && props.view === 'chat', open: menuFor === s.id }">
            <button type="button" class="srow" :title="assistantHint(s)" :aria-current="s.id === chat.activeId && props.view === 'chat' ? 'page' : undefined" @click="openSession(s.id)">
              <span class="stitle">{{ s.title || '新会话' }}</span>
              <!-- W2b-2：这个会话在等你批准。当前会话的行也标：切到设置等视图时，对话流里的卡看不见 -->
              <span v-if="waiting.has(s.id)" class="swait" title="有权限请求等你批准" role="img" aria-label="有权限请求等你批准">等你批准<span class="sig-dot"></span></span>
            </button>
            <button type="button" class="smore" :title="`${s.title || '新会话'} 的更多操作`" :aria-expanded="menuFor === s.id" @click.stop="toggleMenu(s.id)"><UiIcon name="dots" :size="16" /></button>
          </div>
          <div v-if="menuFor === s.id" class="smenu">
            <button class="mi" type="button" @click="onPin(s)">{{ s.pinnedAt ? '取消置顶' : '置顶' }}</button>
            <div v-if="pinErrs[s.id]" class="smenu-err">{{ pinErrs[s.id] }}</div>
            <button class="mi" type="button" @click="chat.setSessionMemory(s.id, s.memoryEnabled === false)">
              记忆<span class="mv">{{ s.memoryEnabled === false ? '已关闭' : '已开启' }}</span>
            </button>
            <label class="mi msel">
              <span>模型</span>
              <select
                class="f-select mselect" :value="bindingValue(s)"
                @change="chat.setSessionModelBinding(s.id, ($event.target as HTMLSelectElement).value || undefined)"
              >
                <option value="">跟随全局默认</option>
                <!-- 菜单里的下拉只有百来像素宽：用最短的说法，长了会把「组」字截掉，读成删的是模型（实拍逮到） -->
                <option v-if="bindingView(s).missing" :value="bindingValue(s)" disabled>{{ bindingView(s).kind === 'group' ? '组已删除' : '模型已删除' }}</option>
                <!-- 值带 provider: 前缀：chat.prompt 只认前缀，裸 id 只会落进 J2 留的兼容分支（能跑，但格式分叉） -->
                <option v-for="p in chat.providers" :key="p.id" :value="'provider:' + p.id">{{ p.name }}</option>
                <!-- Z5：模型组——排第一的出错时按序换下一个（设置 → 模型 → 模型组） -->
                <optgroup v-if="chat.modelGroups.length" label="模型组">
                  <option v-for="g in chat.modelGroups" :key="g.id" :value="'group:' + g.id">{{ g.name }}</option>
                </optgroup>
              </select>
            </label>
            <button v-if="renameFor !== s.id" class="mi" type="button" @click.stop="startRename(s)">重命名</button>
            <template v-else>
              <div class="mrow">
                <input
                  class="f-input minput" type="text" placeholder="会话标题" :value="renameText"
                  @input="renameText = ($event.target as HTMLInputElement).value"
                  @keydown.enter="submitRename(s.id)"
                />
                <button class="mi" type="button" @click.stop="submitRename(s.id)">确认</button>
              </div>
              <div v-if="renameErr" class="smenu-err">{{ renameErr }}</div>
            </template>
            <button class="mi" type="button" :disabled="exportingIds.has(s.id)" @click.stop="onExport(s)">{{ exportingIds.has(s.id) ? '导出中…' : '导出为 Markdown' }}</button>
            <div v-if="exportPaths[s.id]" class="smenu-note t-aux">已导出到 {{ exportPaths[s.id] }}</div>
            <div v-if="exportErrs[s.id]" class="smenu-err">{{ exportErrs[s.id] }}</div>
            <button v-if="confirmDelete !== s.id" class="mi danger" type="button" @click.stop="confirmDelete = s.id">删除会话</button>
            <template v-else>
              <div class="mask t-aux">确认删除？此操作不可撤销。</div>
              <!-- F11B：这次删除只影响这台设备，还是已配对的设备也会删 -->
              <div class="mask t-aux">{{ deleteScopeNote }}</div>
              <div class="mrow">
                <button class="mi" type="button" :disabled="deletingIds.has(s.id)" @click.stop="cancelDelete(s.id)">取消</button>
                <button class="mi danger" type="button" :disabled="deletingIds.has(s.id)" @click.stop="onDelete(s.id)">{{ deletingIds.has(s.id) ? '删除中…' : '删除' }}</button>
              </div>
              <!-- 运行中的会话要先停下才删，最长要等约 10 秒：给句交代，不然像卡死 -->
              <div v-if="deletingIds.has(s.id)" class="mask t-aux">正在停止这个会话的任务…</div>
            </template>
            <!-- 放在确认态外面：删除中去别的行开过菜单再回来，确认态已被 toggleMenu 复位，失败原因也要看得见 -->
            <div v-if="deleteErrs[s.id]" class="smenu-err">{{ deleteErrs[s.id] }}</div>
          </div>
        </template>
      </template>
    </div>

    <!-- 图标条（上面那个列表不渲染的时候）：「有会话等你批准」的去处 -->
    <button v-else-if="waitingAway" class="navit wait" type="button" title="有会话等你批准" aria-label="有会话等你批准，点按去批准" @click="openSession(waitingAway)">
      <UiIcon name="chat" :size="16" /><span class="sig-dot"></span>
    </button>

    <div class="foot">
      <button class="navit" type="button" :class="{ on: props.view === 'settings' }" :aria-current="props.view === 'settings' ? 'page' : undefined" :title="props.compact ? '设置' : ''" @click="emit('view', 'settings')">
        <UiIcon name="sliders" :size="16" /><span v-if="!props.compact">设置</span>
      </button>
      <button class="navit" type="button" :class="{ on: props.view === 'devices' }" :aria-current="props.view === 'devices' ? 'page' : undefined" :title="chat.retainedSessions.length ? '有会话已在其他设备删除，本机保留了对方没见过的内容' : props.compact ? '设备' : ''" @click="emit('view', 'devices')">
        <UiIcon name="device" :size="16" /><span v-if="!props.compact">设备</span>
        <!-- F11B：有保留副本等着处理（恢复或彻底删除）时给个数 -->
        <span v-if="!props.compact && chat.retainedSessions.length" class="cnt tnum">{{ chat.retainedSessions.length }}</span>
      </button>
    </div>
  </nav>
</template>

<style scoped>
.rail {
  width: var(--w-rail); flex: 0 0 var(--w-rail);
  transition: width .16s ease, flex-basis .16s ease;
  display: flex; flex-direction: column; min-height: 0;
  padding: 6px 4px var(--sp-3) var(--sp-2);
}

.brand {
  flex: 0 0 auto; height: 30px; display: flex; align-items: center; padding: 0 var(--sp-3);
  font-size: var(--t-h1-size); font-weight: var(--t-h1-w); letter-spacing: -.01em; color: var(--c-ink);
}

/* 导航行、底部入口：同一种行 */
.nav { flex: 0 0 auto; margin-top: 14px; display: flex; flex-direction: column; }
.newbtn, .navit {
  display: flex; align-items: center; gap: 10px; width: 100%; flex: 0 0 auto;
  height: var(--h-row); padding: 0 var(--sp-3); border-radius: var(--r-s);
  color: var(--c-ink); text-align: left; white-space: nowrap;
  font-size: var(--t-body-size); font-weight: var(--w-md);
}
.newbtn { font-weight: var(--w-bd); }
.newbtn:hover, .navit:hover { background: var(--c-bg-2); }
.newbtn.on, .navit.on { background: var(--c-sel); box-shadow: var(--sh-sel); font-weight: var(--w-bd); }
/* 抽屉（AppShell 加的 .floats）垫的是不透明的纸，浅色下半透明白的选中底落在纸上看不出来，换成一层墨色 */
.rail.floats .newbtn.on, .rail.floats .navit.on, .rail.floats .srw.on { background: var(--c-bg-2); }
.cnt { font-size: var(--t-aux-size); font-weight: 400; color: var(--c-ink-2); }

/* 滚动框向两侧撑到栏边、再用内边距把行推回原位：选中行的落影和焦点环不被滚动框裁掉 */
.list {
  flex: 0 1 auto; min-height: 0; overflow-y: auto;
  margin: var(--sp-2) -4px 0 calc(var(--sp-2) * -1); padding: var(--sp-1) 4px var(--sp-1) var(--sp-2);
  display: flex; flex-direction: column;
}
.empty { padding: var(--sp-2) var(--sp-3); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-3); }
/* 分组小标题：点一下收起或展开这一组 */
.ghead {
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
  height: var(--h-ctl); padding: 0 var(--sp-3); border-radius: var(--r-s);
  font-size: var(--t-aux-size); color: var(--c-ink-3); text-align: left;
}
.ghead:not(:first-child) { margin-top: 6px; }
.ghead:hover { color: var(--c-ink); }

/* 会话行 = 行按钮 + 行尾「更多」两个并列按钮（按钮里不能再嵌按钮）；悬停、选中、菜单开着的底色画在包裹层 */
.srw { flex: 0 0 auto; display: flex; align-items: center; padding-right: var(--sp-1); border-radius: var(--r-s); }
.srw:hover, .srw.open { background: var(--c-bg-2); }
.srw.on { background: var(--c-sel); box-shadow: var(--sh-sel); }
.srow {
  display: flex; align-items: center; gap: var(--sp-2); flex: 1; min-width: 0;
  height: var(--h-round); padding: 0 var(--sp-2) 0 var(--sp-3);
  color: var(--c-ink-2); text-align: left; font-size: var(--t-body-size);
}
.srw:hover .srow, .srw.open .srow { color: var(--c-ink); }
.srw.on .srow { height: var(--h-row); color: var(--c-ink); font-weight: var(--w-bd); }
.stitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 等批准：文字加信号点。不缩，长标题让它先截断 */
.swait {
  flex: 0 0 auto; display: inline-flex; align-items: center; gap: var(--sp-2);
  font-size: var(--t-aux-size); font-weight: 400; color: var(--c-ink-2);
}
/* 行尾「更多」：平时不占位，悬停、键盘聚焦到这一行、菜单开着时才出现；触屏没有悬停，常显 */
.smore {
  flex: 0 0 auto; width: var(--h-ctl); height: var(--h-ctl); padding: 0; border-radius: var(--r-s);
  display: none; align-items: center; justify-content: center; color: var(--c-ink-2);
}
.srw:hover .smore, .srw:focus-within .smore, .srw.open .smore { display: inline-flex; }
@media (hover: none) { .smore { display: inline-flex; } }
.smore:hover { background: var(--c-bg-3); color: var(--c-ink); }

/* 行内菜单：不浮层（.list 的 overflow:auto 会裁掉浮层）。一列安静的文字行，缩进挂在会话行下面 */
.smenu { margin: 2px 0 var(--sp-2) var(--sp-3); display: flex; flex-direction: column; gap: 2px; }
.mi {
  display: flex; align-items: center; gap: var(--sp-2); width: 100%;
  height: var(--h-ctl); padding: 0 var(--sp-3); border-radius: var(--r-s);
  color: var(--c-ink-2); text-align: left; font-size: var(--t-item-size); white-space: nowrap;
}
.mi:hover { background: var(--c-bg-2); color: var(--c-ink); }
.mi.danger { color: var(--c-err); }
.mi.danger:hover { background: var(--c-err-soft); }
/* 删除中：两颗按钮都禁用，要看得出点不动（与 theme.css 的 .f-btn:disabled 同一档透明度） */
.mi:disabled { opacity: .45; cursor: default; }
.mi:disabled:hover, .mi.danger:disabled:hover { background: none; }
.mv { margin-left: auto; font-size: var(--t-aux-size); color: var(--c-ink-3); }
.msel { cursor: default; }
.msel:hover { background: none; color: var(--c-ink-2); }
/* 右内边距只留箭头的位置：菜单只有一百多像素给它，「跟随全局默认」六个字再多留就被裁 */
.mselect { flex: 1; min-width: 0; height: var(--h-ctl); padding: 0 var(--sp-5) 0 var(--sp-2); font-size: var(--t-item-size); }
/* 并排的两三样（输入框加确认、取消加删除）：按钮只占自己的宽，文字与上面各行对齐 */
.mrow { display: flex; gap: var(--sp-1); align-items: center; }
.mrow .mi { flex: 0 0 auto; width: auto; }
.minput { flex: 1; min-width: 0; height: var(--h-ctl); padding: 0 var(--sp-2); font-size: var(--t-item-size); }
.mask { padding: var(--sp-1) var(--sp-3); color: var(--c-ink-2); }
.smenu-note { padding: var(--sp-1) var(--sp-3); color: var(--c-ink-3); word-break: break-all; }
.smenu-err { padding: var(--sp-1) var(--sp-3); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-err); }

.foot { flex: 0 0 auto; margin-top: auto; padding-top: var(--sp-2); display: flex; flex-direction: column; }

/* ---- compact：只剩一条图标栏，图标与顶栏的侧栏开关对齐在同一条竖线上 ---- */
.rail.compact { width: var(--w-rail-mini); flex: 0 0 var(--w-rail-mini); padding-left: 0; padding-right: 0; align-items: center; }
.rail.compact .newbtn, .rail.compact .navit { width: var(--h-row); padding: 0; justify-content: center; }
/* 「有会话等你批准」落在会话列表原来的位置；信号点压在图标右上角，和顶栏左栏开关上的同一种摆法 */
.wait { position: relative; margin-top: var(--sp-2); }
.wait .sig-dot { position: absolute; top: calc(50% - 12px); left: calc(50% + 4px); }
</style>
