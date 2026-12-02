<script setup lang="ts">
/** 右侧会话面板：从上到下几个可折叠分组，底部是这一轮的状态与用量。
 *  **计划**——模型给这个任务列的步骤，做到哪一步了；**文件**——会话工作区文件树（懒加载），第一行是工作目录绑定；
 *  **改动**——本会话 agent 写过的文件清单；再往下是 TaskPanel（用量明细、回合状态、上下文用量）。
 *  「改动」就是 agent 干了什么：一眼可查、可点开对照。 */
import { computed, ref, watch } from 'vue';
import { rpc } from '../rpc';
import { useChat } from '../stores/chat';
import { collectArtifacts } from '../lib/artifacts/collect';
import { collectPlan } from '../lib/plan/collect';
import { agentByPlanStep, agentState, collectAgents } from '../lib/agents/collect';
import { permsOf } from '../lib/perm/scope';
import { useLastTurnLive } from '../lib/steps/live';
import type { PlanStepStatus } from '@shared/plan';
import UiFileTree from './UiFileTree.vue';
import TaskPanel from './TaskPanel.vue';
import ChangeList from './ChangeList.vue';
import UiIcon from './UiIcon.vue';
import AgentRow from './AgentRow.vue';

// reviewing（F08）：正在审阅的检查点 id（高亮用）。review 事件：点了一条有检查点的改动，交给外壳打开审阅面板
// agent：分栏里正开着的子代理（agentKey，高亮用）。agent 事件：点了一行子代理、或计划里归到子代理的那一步，交给外壳打开它
const props = defineProps<{ selected: string | null; reviewing?: string | null; agent?: string | null }>();
const emit = defineEmits<{ (e: 'open', path: string): void; (e: 'review', id: string): void; (e: 'agent', key: string): void }>();
const chat = useChat();

// ---- T6b 工作区绑定。换壳时这块入口整个丢了：后端与 store 都通，ui/ 下零引用，
//      结果是每个会话只能在沙箱桶里干活，而 README 写着「每会话绑定真实项目目录」。----
const wsOpen = ref(false);
const wsPath = ref('');
const wsErr = ref('');
const wsBusy = ref(false);

/** 折叠态只显示目录名，全路径挂 title——两百多像素的右栏塞不下绝对路径。 */
const wsLabel = computed(() => {
  if (!chat.activeId) return '未选会话';
  if (chat.workspaceIsDefault) return '会话沙箱（默认）';
  return chat.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || '工作区';
});

/* 工作区是**每会话**的：没有活动会话时 setWorkspace 会带着空 sessionId 发出去，
 * 后端 UPDATE 匹配不到任何行——**静默什么也不发生**（旧实现实测撞到过）。
 * 故先建会话再设；按钮文案写明「新建会话并…」，不做无声的副作用。
 * W2b-4：建会话改走 store 的 ensureSession，按欢迎页的选择建。原先这里的本地版直接建无助手会话，
 * 「先选助手、再选目录」这条路上已选的助手就被静默作废了。 */
async function applyWs(): Promise<void> {
  const v = wsPath.value.trim();
  if (!v) return;
  wsErr.value = ''; wsBusy.value = true;
  try { await chat.ensureSession(); await chat.setWorkspace(v); wsPath.value = ''; wsOpen.value = false; }
  catch (e) { wsErr.value = e instanceof Error ? e.message : String(e); }
  finally { wsBusy.value = false; }
}
async function pickWs(): Promise<void> {
  wsErr.value = ''; wsBusy.value = true;
  try {
    const picked = await chat.pickWorkspaceFolder();
    if (picked === null) return;   // 用户取消——**返回的是 null 不是空串**，空串会被当成「清空」
    await chat.ensureSession();
    await chat.setWorkspace(picked);
    wsOpen.value = false;
  } catch (e) { wsErr.value = e instanceof Error ? e.message : String(e); }
  finally { wsBusy.value = false; }
}
async function resetWs(): Promise<void> {
  wsErr.value = '';
  try { await chat.resetWorkspace(); }
  catch (e) { wsErr.value = e instanceof Error ? e.message : String(e); }
}

interface Node { name: string; path: string; kind: 'dir' | 'file'; size: number; mtime: number }
const roots = ref<Node[] | null>(null);
const loading = ref(false);
const failed = ref('');
const refreshKey = ref(0);

async function load(): Promise<void> {
  if (!chat.activeId) { roots.value = null; return; }
  loading.value = true; failed.value = '';
  try { roots.value = await rpc.call('files.list', { sessionId: chat.activeId }); }
  catch (e) { failed.value = e instanceof Error ? e.message : String(e); roots.value = null; }
  finally { loading.value = false; }
}
function refresh(): void { refreshKey.value++; void load(); }

watch(() => chat.activeId, load, { immediate: true });
// agent 回合结束 → 工作区可能已被改动，自动刷新（免手动）
watch(() => chat.running, (now, prev) => { if (prev && !now) refresh(); });
/** T6b：换了绑定目录，树看的就是另一个目录了——必须重取。
 *  watch 根路径而不是在每个处理器里手调 refresh：绑定/恢复默认/换会话继承，
 *  任何一条改动路径都被这一处接住。 */
watch(() => chat.workspaceRoot, (now, prev) => { if (now !== prev) refresh(); });

/** 改动清单走 collectArtifacts 纯模块（V8）：手写的那版只扫历史 messages，
 *  拿不到**正在跑的这一轮**（实时 toolCards），也没有 edit 的增删数与路径相对化。
 *  同一份数据两处各写一遍的结果必然是两处不一致——统一走已有单测的那份。
 *  W2b-11d：按工具结果判——失败的、历史回合里中断没有结果的写工具不再列成改动，还在跑的回合里结果没到的照旧列。
 *  「最后一个回合还在不在跑」与对话流（StageChat）用同一份判定 useLastTurnLive：只看 chat.running 的话，
 *  回合落下、open() 还没把历史取回来的那一拍，跑到一半的那一步会从清单里闪掉再回来。
 *  本面板常驻（AppShell 用 v-show），这份 watch 从应用启动起每一拍都看得到。 */
const lastTurnLive = useLastTurnLive(chat);
const changes = computed(() => collectArtifacts(chat.messages, chat.toolCards, lastTurnLive.value));

/** 计划不单独存：模型每次用 plan_update 把整份清单写出来，这里从对话记录里最后一次算数的那次还原（lib/plan/collect）。
 *  算不算数与改动清单同一套判据，「最后一个回合还在不在跑」也用上面同一份 lastTurnLive。 */
const plan = computed(() => collectPlan(chat.messages, chat.toolCards, lastTurnLive.value));
/** 步骤状态的读法。行首的对勾、实心点、空心圈只是图形，读屏要靠这几个词。 */
const STEP_STATE: Record<PlanStepStatus, string> = { completed: '已完成', in_progress: '进行中', pending: '待做' };
/** 当前会话在等的卡，只看当前会话的，取法同 TaskPanel。右栏不数个数（个数只在 TaskPanel 里数一次），只问两件事：
 *  有没有——回合卡在进行中的那一步上，那一行要说「等你批准」；是哪个子代理要的——子代理那几行按卡上的 agent.key 对。 */
const cardsHere = computed(() => permsOf(chat.pendingPerms, chat.activeId));
const awaitingYou = computed(() => cardsHere.value.length > 0);

/** 子代理：这个会话里的每一次委派，按发出的顺序（lib/agents/collect），与对话流里那几行是同一份。
 *  「有没有卡在等」按卡上的 agent.key 对到行，进展取 store 的 agentNow。 */
const agentRows = computed(() => collectAgents(chat.messages, chat.toolCards, lastTurnLive.value));
const agents = computed(() => {
  const waiting = new Set(cardsHere.value.map(p => p.agent?.key));
  return agentRows.value.map(r => ({ key: r.key, title: r.title, state: agentState(r, chat.agentNow[r.key], waiting.has(r.key)) }));
});
/** 计划的一步 → 做这一步的子代理（同一步派过几个取最近的）。归得上的那一步可以点开。 */
const planAgents = computed(() => agentByPlanStep(agentRows.value));
const agentsOpen = ref(true);

/** 分组的折叠只是本地状态，不持久化。「计划」「改动」在用户动手之前跟着有没有内容走：
 *  历史是异步取回来的，挂载那一刻的数作不了准。 */
const planPicked = ref<boolean | null>(null);
const planOpen = computed(() => planPicked.value ?? plan.value.length > 0);
const filesOpen = ref(true);
const changesPicked = ref<boolean | null>(null);
const changesOpen = computed(() => changesPicked.value ?? changes.value.length > 0);
</script>

<template>
  <div class="ws">
    <div class="gh">
      <button class="gt" type="button" :aria-expanded="planOpen" @click="planPicked = !planOpen">
        <UiIcon :name="planOpen ? 'chevronDown' : 'chevronRight'" :size="14" />
        <span class="gname">计划</span>
        <span class="gn tnum">{{ plan.length }}</span>
      </button>
    </div>
    <template v-if="planOpen">
      <ol v-if="plan.length" class="gb" aria-label="计划步骤">
        <li v-for="(s, i) in plan" :key="i" class="step" :class="{ now: s.status === 'in_progress', linked: planAgents.has(s.title) }">
          <!-- 状态靠形状：对勾、实心点、空心圈。等批准时也是墨色的点（定稿图如此）：信号点在批准条和面板底部那一行上，这里只添一句字 -->
          <span class="ic" role="img" :aria-label="STEP_STATE[s.status]">
            <UiIcon v-if="s.status === 'completed'" name="check" :size="12" />
            <span v-else-if="s.status === 'pending'" class="ring"></span>
            <span v-else class="dot"></span>
          </span>
          <span class="stitle" :title="s.title">{{ s.title }}</span>
          <span v-if="s.status === 'in_progress' && awaitingYou" class="swait">等你批准</span>
          <!-- 这一步交给过子代理：行尾小字是按钮，它的点击区铺满整行（.sgo::after），点哪儿都打开那个子代理。
               盖住了标题，悬停拿到的是按钮，所以截断的标题全文也挂在按钮上 -->
          <button
            v-if="planAgents.has(s.title)" type="button" class="sgo" :aria-label="'子代理：' + s.title" :title="s.title"
            @click="emit('agent', planAgents.get(s.title)!)"
          >子代理</button>
        </li>
      </ol>
      <div v-else class="hint t-aux">还没有计划<br />步骤多的任务，模型会把计划列在这里</div>
    </template>

    <!-- 子代理：一个都没有时整组不出现（计划、文件、改动是常驻的分组，它不是） -->
    <template v-if="agents.length">
      <div class="gh">
        <button class="gt" type="button" :aria-expanded="agentsOpen" @click="agentsOpen = !agentsOpen">
          <UiIcon :name="agentsOpen ? 'chevronDown' : 'chevronRight'" :size="14" />
          <span class="gname">子代理</span>
          <span class="gn tnum">{{ agents.length }}</span>
        </button>
      </div>
      <div v-if="agentsOpen" class="gb" role="group" aria-label="子代理">
        <AgentRow
          v-for="a in agents" :key="a.key" class="ws-agent" bare :title="a.title" :state="a.state"
          :current="a.key === props.agent" @open="emit('agent', a.key)"
        />
      </div>
    </template>

    <div class="gh">
      <button class="gt" type="button" :aria-expanded="filesOpen" @click="filesOpen = !filesOpen">
        <UiIcon :name="filesOpen ? 'chevronDown' : 'chevronRight'" :size="14" />
        <span class="gname">文件</span>
        <span v-if="roots" class="gn tnum">{{ roots.length }}</span>
      </button>
      <button class="ib" type="button" title="刷新" aria-label="刷新文件" @click="refresh"><UiIcon name="refresh" :size="14" /></button>
    </div>

    <div v-if="filesOpen" class="gb">
      <!-- 绑定行是「文件」分组的第一行：文件树展示的就是这个目录的内容，说明「这是哪个目录」正该在树的正上方 -->
      <button
        class="row" type="button" :aria-expanded="wsOpen"
        :title="chat.workspaceRoot || '未绑定目录'" @click="wsOpen = !wsOpen"
      >
        <span class="ic"><UiIcon name="folder" :size="14" /></span>
        <span class="wsname">{{ wsLabel }}</span>
        <span class="tail"><UiIcon :name="wsOpen ? 'chevronUp' : 'chevronDown'" :size="12" /></span>
      </button>

      <div v-if="wsOpen" class="wspanel">
        <div class="wsnow t-aux">
          <span v-if="!chat.activeId">尚未选择会话——工作区是每个会话各自的</span>
          <span v-else class="wspath" :title="chat.workspaceRoot">{{ chat.workspaceRoot }}</span>
        </div>

        <!-- 主操作独占一行：文案有地方把「会先建会话」这个副作用说全。
             三个控件挤一行时输入框会被压到只剩两个字（旧实现在 336px 上就已经栽过，这里只有两百多像素）。 -->
        <button class="f-btn primary wsmain" type="button" :disabled="wsBusy" @click="pickWs">
          {{ chat.activeId ? '选择目录…' : '新建会话并选目录…' }}
        </button>
        <div class="wsrow">
          <input
            v-model="wsPath" class="f-input wsinput" type="text" placeholder="或粘贴绝对路径"
            @keydown.enter="applyWs"
          />
          <button class="f-btn" type="button" :disabled="wsBusy || !wsPath.trim()" @click="applyWs">应用</button>
        </div>

        <p class="wshint t-aux">
          shell 命令、终端、相对路径都以这里为基准；之后新建的会话也会继承它。
        </p>
        <button v-if="chat.activeId && !chat.workspaceIsDefault" class="f-btn ghost wsreset" type="button" @click="resetWs">
          恢复默认沙箱
        </button>
        <p v-if="wsErr" class="wserr t-aux">{{ wsErr }}</p>
      </div>

      <div v-if="!chat.activeId" class="hint t-aux">先开一个会话</div>
      <div v-else-if="loading && !roots" class="hint t-aux">加载中…</div>
      <div v-else-if="failed" class="hint t-aux err">{{ failed }}</div>
      <div v-else-if="roots && !roots.length" class="hint t-aux">工作区为空<br />agent 创建的文件会出现在这里</div>
      <UiFileTree
        v-for="n in roots ?? []" :key="n.path"
        :node="n" :session-id="chat.activeId" :depth="0" :refresh-key="refreshKey" :selected="props.selected"
        @open="p => emit('open', p)"
      />
    </div>

    <div class="gh">
      <button class="gt" type="button" :aria-expanded="changesOpen" @click="changesPicked = !changesOpen">
        <UiIcon :name="changesOpen ? 'chevronDown' : 'chevronRight'" :size="14" />
        <span class="gname">改动</span>
        <span class="gn tnum">{{ changes.length }}</span>
      </button>
    </div>
    <!-- F08：改动清单来自引擎里的检查点记录（按运行分组、可审阅、可恢复）；没有检查点的旧改动在它里面单列一节 -->
    <ChangeList
      v-if="changesOpen" :selected="props.reviewing ?? props.selected"
      @open="p => emit('open', p)" @review="id => emit('review', id)"
    />

    <TaskPanel />
  </div>
</template>

<style scoped>
/* 外层 <aside> 给玻璃或纸、圆角和最大高度；这里只管内容：少了就只有内容那么高，多了在里面滚 */
.ws {
  flex: 0 1 auto; min-height: 0; width: 100%; overflow-y: auto;
  display: flex; flex-direction: column;
  padding: 14px var(--sp-5) 18px;
}
/* 手机上是底部面板：左右留白跟窗口的 16px 边距对齐 */
[data-tier="narrow"] .ws { padding-left: var(--pad-pane); padding-right: var(--pad-pane); }

/* ---- 分组标题：折叠箭头 + 标题 + 计数；刷新钮在「文件」标题行的右端，悬停标题行才出现 ---- */
.gh { display: flex; align-items: center; gap: var(--sp-2); }
.gh:not(:first-child) { margin-top: var(--sp-2); }
.gt {
  flex: 1; min-width: 0; height: var(--h-round);
  display: flex; align-items: center; gap: 10px;
  color: var(--c-ink); text-align: left;
}
.gt :deep(svg) { flex: 0 0 auto; color: var(--c-ink-2); }
.gname { font-size: var(--t-body-size); font-weight: var(--w-bd); }
.gn { font-size: var(--t-aux-size); color: var(--c-ink-2); }
.ib {
  flex: 0 0 auto; width: var(--h-ctl); height: var(--h-ctl);
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--r-s); color: var(--c-ink-2); opacity: 0;
}
.gh:hover .ib, .gh:focus-within .ib { opacity: 1; }
.ib:hover { background: var(--c-bg-2); color: var(--c-ink); }
@media (hover: none) { .ib { opacity: 1; } }

.gb { display: flex; flex-direction: column; min-width: 0; }

/* ---- 行：与文件树、改动清单同一套（高 30、缩进 24、14px 图标位） ---- */
.row {
  display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0;
  height: 30px; padding: 0 var(--sp-2) 0 var(--sp-6); border-radius: var(--r-xs);
  color: var(--c-ink); text-align: left; font-size: var(--t-body-size);
}
.row:hover { background: var(--c-bg-1); }
.ic { flex: 0 0 14px; display: flex; align-items: center; justify-content: center; color: var(--c-ink-2); }
.tail { flex: 0 0 auto; display: flex; color: var(--c-ink-2); }
.wsname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (pointer: coarse) { .row { height: var(--h-row); } }

.hint { padding: 6px var(--sp-2) 6px var(--sp-6); color: var(--c-ink-2); word-break: break-word; }
.hint.err { color: var(--c-err); }

/* ---- 计划的一步：与上面的行同高、同缩进、同图标位，但不是按钮，没有悬停底。
        三种状态靠行首的形状和标题的字重分，不靠颜色 ---- */
.step { display: flex; align-items: center; gap: 10px; height: 30px; padding-left: var(--sp-6); }
.step :deep(svg) { stroke-width: 2.2; }
.dot, .ring { width: 7px; height: 7px; border-radius: 50%; }
.dot { background: var(--c-ink); }
.ring { border: 1.5px solid var(--c-ink-2); }
.stitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-ink-2); }
.step.now .stitle { color: var(--c-ink); font-weight: var(--w-bd); }
.swait { flex: 0 0 auto; font-size: var(--t-aux-size); color: var(--c-ink-2); }

/* 计划里交给过子代理的那一步：行尾「子代理」是按钮，点击区铺满整行；悬停时它加深、带下划线，别的样子与其余步骤相同 */
.linked { position: relative; }
.sgo { flex: 0 0 auto; font-size: var(--t-aux-size); color: var(--c-ink-2); cursor: pointer; }
.sgo::after { content: ''; position: absolute; inset: 0; }
.linked:hover .sgo { color: var(--c-ink); text-decoration: underline; }

/* ---- 子代理分组的行：与文件行同一条左缘（图标位对齐），行本身（含窄档把状态词换到标题下面）在 AgentRow 里。
        分组头已经写着「子代理」，行里不再重复那两个字（bare），把宽度留给标题 ---- */
.ws .gb > .ws-agent { padding-left: var(--sp-6); }
@media (pointer: fine) { .ws .gb > .ws-agent { min-height: 30px; } }

/* F08：改动清单的行样式在 ChangeListView.vue 里（scoped 样式管不到子组件里面） */

/* ---- T6b 工作区绑定面板：在绑定行下面展开，与行文字对齐 ---- */
.wspanel { display: flex; flex-direction: column; gap: var(--sp-3); padding: var(--sp-2) 0 var(--sp-3) var(--sp-6); }
.wsnow { color: var(--c-ink-2); }
/* 路径按**尾部优先**截断：D:\…\myapp 比 D:\projects\very\lo… 有用 */
.wspath { display: block; direction: rtl; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--f-mono); }
.wsmain { width: 100%; }
.wsrow { display: flex; gap: var(--sp-2); }
.wsinput { height: var(--h-row); }
.wshint { color: var(--c-ink-2); }
.wsreset { align-self: flex-start; }
.wserr { color: var(--c-err); word-break: break-word; }
</style>
