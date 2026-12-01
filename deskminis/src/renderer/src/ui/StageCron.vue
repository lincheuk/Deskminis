<script setup lang="ts">
/** T5：定时任务。逻辑照搬旧面板（调度值三态转换、once 的本地墙钟 ↔ epoch 秒），
 *  版面重做成「舞台页」而不是右栏窄面板——定时任务是要读 prompt 全文的东西。
 *
 *  运行边界常驻页头：关掉窗口只是隐藏到托盘（main/index.ts 的 close 处理），minisd 照常每 30 秒查一次到点的任务；
 *  从托盘退出或关机后才不跑，错过的任务下次启动时只补跑一次（cron/store.ts：dueJobs 取过点的，markRun 从当下重算下次）。
 *  不写清楚的话，用户要么以为关了窗口任务就停了，要么以为它是 24/7 服务、错过一次就来问「为什么没执行」。
 *  W2b-11a 订正：这里原写「应用没开就不会跑——它不是后台服务」，关窗后它恰恰还在后台跑。 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useChat } from '../stores/chat';
import { describeSchedule } from '../lib/cron/describe';
import { cronInputOf } from '../lib/cron/form';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const emit = defineEmits<{ (e: 'view', v: 'chat'): void }>();
onMounted(() => { void chat.refreshCronJobs(); });

const editing = ref('');          // ''=列表态；'new'=新建；其余=编辑该 id
const confirming = ref('');
const fName = ref(''); const fPrompt = ref('');
const fKind = ref<'interval' | 'once' | 'cron'>('interval');
// 间隔框是 type="number"：v-model 改过之后是数字，初值与回填是字符串（W3-cron，见 lib/cron/form.ts）
const fInterval = ref<string | number>('30'); const fOnce = ref(''); const fCron = ref('0 9 * * *');
const fAssistant = ref(''); const fWorkspace = ref('');
const err = ref('');

function startNew(): void {
  editing.value = 'new'; confirming.value = ''; err.value = ''; menuFor.value = '';
  fName.value = ''; fPrompt.value = ''; fKind.value = 'interval';
  fInterval.value = '30'; fOnce.value = ''; fCron.value = '0 9 * * *';
  fAssistant.value = ''; fWorkspace.value = '';
}
function startEdit(id: string): void {
  const j = chat.cronJobs.find(x => x.id === id);
  if (!j) return;
  editing.value = id; confirming.value = ''; err.value = ''; menuFor.value = '';
  fName.value = j.name; fPrompt.value = j.prompt; fKind.value = j.scheduleKind;
  fInterval.value = j.scheduleKind === 'interval' ? j.scheduleValue : '30';
  fCron.value = j.scheduleKind === 'cron' ? j.scheduleValue : '0 9 * * *';
  fOnce.value = j.scheduleKind === 'once' ? toLocalInput(Number(j.scheduleValue) * 1000) : '';
  fAssistant.value = j.assistantId ?? ''; fWorkspace.value = j.workspaceRoot ?? '';
}
/** epoch 毫秒 → datetime-local 的值（本地墙钟，input 要的就是这个格式）。 */
function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}
async function save(): Promise<void> {
  err.value = '';
  // 参数在 try 里才构造（W3-cron）：以前在 try 之外，间隔被 v-model 转成数字后 .trim() 抛错，
  // 成了没人接的拒绝——错误行不出现，「创建 / 保存」点了毫无反应。现在任何异常都落到错误行。
  // 清空的助手与工作目录交空串（W3-cronb）：以前交 undefined，经 JSON 丢了键，引擎就原样留着旧值。见 cronInputOf
  try {
    const input = cronInputOf(fKind.value, {
      name: fName.value, prompt: fPrompt.value,
      interval: fInterval.value, cron: fCron.value, once: fOnce.value,
      assistant: fAssistant.value, workspace: fWorkspace.value,
    });
    if (editing.value === 'new') await chat.createCronJob(input);
    else await chat.updateCronJob(editing.value, input);
    editing.value = '';
  } catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
async function toggleEnabled(id: string, enabled: boolean): Promise<void> {
  err.value = '';
  try { await chat.updateCronJob(id, { enabled }); }
  catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
async function onDelete(id: string): Promise<void> {
  err.value = '';
  // 删除失败同样要说出来（W3-cron）：以前没有 try，引擎断开时点「删除」毫无反应
  try {
    await chat.deleteCronJob(id); confirming.value = ''; menuFor.value = '';
    if (editing.value === id) editing.value = '';
  } catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
async function runNow(id: string): Promise<void> {
  err.value = '';
  try { await chat.runCronNow(id); }
  catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
function fmtTime(sec?: number): string {
  if (!sec) return '—';
  const d = new Date(sec * 1000);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** 上次结果写成字。引擎记的是 ok、error: 原因、running（备注）、skipped-running：原因（minisd/index.ts 的 runCronJob），
 *  原因照样跟在后面：「运行被中断」「助手已删」这类话只有这里看得到。 */
const LAST_WORDS: [RegExp, string][] = [[/^ok$/, '成功'], [/^error:?\s*/, '失败'], [/^skipped-running：?/, '跳过'], [/^running/, '运行中']];
function lastOf(s: string): { word: string; why: string } {
  for (const [re, word] of LAST_WORDS) if (re.test(s)) return { word, why: s.replace(re, '').replace(/^（(.*)）$/, '$1') };
  return { word: s, why: '' };
}

// 「…」菜单：打开最近一次会话、编辑、删除收在这里，行上只留「立即运行」和开关。
// 用 fixed 定位挂在按钮下方：面板的根是滚动容器，绝对定位的浮层会被它裁掉或撑出滚动条；
// 玻璃的模糊画在 ::before 上，不会成为 fixed 的包含块。离窗口底不够放就往上开。
const menuFor = ref('');
const menuAt = ref<Record<string, string>>({});
let menuBtn: HTMLElement | null = null;
function toggleMenu(id: string, ev: MouseEvent): void {
  confirming.value = '';
  if (menuFor.value === id) { menuFor.value = ''; return; }
  menuBtn = ev.currentTarget as HTMLElement;
  const r = menuBtn.getBoundingClientRect();
  const right = `${window.innerWidth - r.right}px`;
  menuAt.value = window.innerHeight - r.bottom > 200
    ? { top: `${r.bottom + 4}px`, right } : { bottom: `${window.innerHeight - r.top + 4}px`, right };
  menuFor.value = id;
}
// 菜单项各自收起菜单：「编辑」「删除」在各自的处理函数里清 menuFor；点「删除」是换成确认，菜单要留着。
/** 打开之后回到对话页（这一页跟着卸载，菜单不用另收）：不切的话人还停在定时任务页，看起来像没反应。 */
function openLast(id: string): void { void chat.open(id); emit('view', 'chat'); }
/** Esc 收起，焦点回到「…」。每一行的「…」都绑着它：菜单没开就什么都不做，不然焦点会被拉回上一次开过菜单的那一行。
 *  窗口改变大小时也走这里：菜单按打开那一刻的像素位置摆，窗口一变就和按钮脱开了。 */
function closeMenu(): void {
  if (!menuFor.value) return;
  menuFor.value = ''; menuBtn?.focus();
}
/** 在菜单和「…」以外按下指针、或者键盘把焦点带到了它们以外，都收起。后一条是因为菜单是盖在下一行按钮上面的浮层：
 *  留着的话焦点落在被它盖住的按钮上，人看不见焦点在哪。认的是焦点落到了哪（focusin），不是从菜单离开（focusout）：
 *  切到别的窗口、WebKit 里鼠标点菜单项（它不给按钮焦点）也会让菜单失去焦点，那时收起的话菜单项还没收到点击就被卸掉了。 */
function dismissMenu(ev: Event): void {
  if (!(ev.target as Element).closest('.jmenu, .jmore')) menuFor.value = '';
}
/** 菜单项和确认互相替换，点下去的那颗按钮跟着卸掉，焦点掉到 body 上，Esc 就送不到菜单了：
 *  换完把焦点放到新出来的最后一颗上（确认里是「取消」，回到菜单项是「删除」）。
 *  点的是「编辑」「打开最近一次会话」时菜单已经跟着列表卸掉，不用管。 */
async function keepFocus(ev: MouseEvent): Promise<void> {
  const menu = ev.currentTarget as HTMLElement;
  await nextTick();
  if (menu.isConnected && !menu.contains(document.activeElement)) menu.querySelector<HTMLElement>('button:last-of-type')!.focus();
}
onMounted(() => {
  window.addEventListener('pointerdown', dismissMenu); window.addEventListener('focusin', dismissMenu);
  window.addEventListener('resize', closeMenu);
});
onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', dismissMenu); window.removeEventListener('focusin', dismissMenu);
  window.removeEventListener('resize', closeMenu);
});
</script>

<template>
  <div class="cron" @scroll="menuFor = ''">
    <div class="head">
      <p class="note">到点自动开一个会话跑你写好的 prompt。关掉窗口后应用仍在托盘里运行，任务照常触发；<b>从托盘退出或关机后就不会跑</b>，错过的任务下次启动时只补跑一次。</p>
      <!-- 每个画面只有一颗主按钮：编辑表单开着时让给「创建 / 保存」，空列表时让给下面那颗 -->
      <button v-if="!editing && chat.cronJobs.length" class="f-btn primary" type="button" @click="startNew">新建任务</button>
    </div>

    <p v-if="err" class="errline" role="alert">{{ err }}</p>

    <!-- 表单开着时不列任务：改的是哪一条已经写在表单里，列表留着只会让两颗主按钮同屏 -->
    <form v-if="editing" class="f-card form" @submit.prevent="save">
      <h2 class="ftitle">{{ editing === 'new' ? '新建任务' : '编辑任务' }}</h2>
      <!-- 名字短，只占左边一栏；下面两行按「什么时候跑」「在哪儿跑」成对排 -->
      <div class="f-grid">
        <label class="f-label">
          <span>任务名</span>
          <input v-model="fName" class="f-input" placeholder="如「每天早上整理收件箱」" required />
        </label>
      </div>
      <label class="f-label">
        <span>要做什么</span>
        <textarea v-model="fPrompt" class="f-area" placeholder="到点后发给 agent 的原话。写清楚在哪个目录做什么、做完怎么算完。" required></textarea>
      </label>
      <div class="f-grid">
        <label class="f-label">
          <span>什么时候跑</span>
          <select v-model="fKind" class="f-select">
            <option value="interval">每隔一段时间</option>
            <option value="cron">按 cron 表达式</option>
            <option value="once">只跑一次</option>
          </select>
        </label>
        <label v-if="fKind === 'interval'" class="f-label">
          <span>间隔（分钟）</span>
          <!-- min、max 与引擎的上下限一致（cron/schedule.ts：最短 5 分钟、最长一年）：浏览器自带的校验先拦下，就地提示 -->
          <input v-model="fInterval" class="f-input tnum" type="number" min="5" max="525600" required />
          <span class="f-hint">最短 5 分钟，最长 525600 分钟（一年）。</span>
        </label>
        <label v-else-if="fKind === 'cron'" class="f-label">
          <span>cron 表达式</span>
          <input v-model="fCron" class="f-input mono" placeholder="0 9 * * *" required />
          <span class="f-hint">分 时 日 月 周。<code>0 9 * * *</code> = 每天 9:00。</span>
        </label>
        <label v-else class="f-label">
          <span>运行时刻</span>
          <input v-model="fOnce" class="f-input" type="datetime-local" required />
        </label>
      </div>
      <div class="f-grid">
        <label class="f-label">
          <span>用哪个助手（可选）</span>
          <select v-model="fAssistant" class="f-select">
            <option value="">不指定</option>
            <option v-for="a in chat.assistants" :key="a.id" :value="a.id">{{ a.avatar }} {{ a.name }}</option>
          </select>
        </label>
        <label class="f-label">
          <span>工作目录（可选）</span>
          <input v-model="fWorkspace" class="f-input" placeholder="留空用会话默认沙箱目录" />
        </label>
      </div>
      <div class="f-row">
        <button class="f-btn primary" type="submit">{{ editing === 'new' ? '创建' : '保存' }}</button>
        <button class="f-btn ghost" type="button" @click="editing = ''">取消</button>
      </div>
    </form>

    <div v-else-if="!chat.cronJobs.length" class="blank">
      <p class="bname">还没有定时任务</p>
      <p class="note">比如「每天 9 点把昨天的日志汇总成一份 md」。</p>
      <button class="f-btn primary" type="button" @click="startNew">新建任务</button>
    </div>

    <ul v-else class="jobs" aria-label="任务列表">
      <li v-for="j in chat.cronJobs" :key="j.id" class="job" :class="{ off: !j.enabled }">
        <div class="jbody">
          <p class="jtop"><span class="jname">{{ j.name }}</span><span class="jwhen">{{ describeSchedule(j.scheduleKind, j.scheduleValue) }}</span></p>
          <p class="jprompt" :title="j.prompt">{{ j.prompt }}</p>
          <p class="jtime">
            <span>下次 {{ fmtTime(j.nextRunAt) }}</span>
            <span class="jlast" :title="j.lastStatus || undefined">上次 {{ fmtTime(j.lastRunAt) }}<template v-if="j.lastStatus"><b :class="{ fail: lastOf(j.lastStatus).word === '失败' }">{{ lastOf(j.lastStatus).word }}</b>{{ lastOf(j.lastStatus).why }}</template></span>
          </p>
        </div>
        <div class="jacts">
          <button class="ib" type="button" title="立即运行一次" :aria-label="`立即运行一次：${j.name}`" @click="runNow(j.id)"><UiIcon name="play" :size="16" /></button>
          <button
            class="ib jmore" type="button" title="更多" aria-haspopup="true" :aria-expanded="menuFor === j.id"
            :aria-label="`更多：${j.lastSessionId ? '打开最近一次会话、' : ''}编辑、删除`" @click="toggleMenu(j.id, $event)" @keydown.esc="closeMenu"
          ><UiIcon name="dots" :size="16" /></button>
          <div v-if="menuFor === j.id" class="jmenu" :style="menuAt" @keydown.esc="closeMenu" @click="keepFocus">
            <template v-if="confirming === j.id">
              <span class="f-confirm">删掉「{{ j.name }}」？</span>
              <div class="f-row">
                <button class="f-btn danger" type="button" @click="onDelete(j.id)">删除</button>
                <button class="f-btn ghost" type="button" @click="confirming = ''">取消</button>
              </div>
            </template>
            <template v-else>
              <button v-if="j.lastSessionId" class="mi" type="button" @click="openLast(j.lastSessionId!)">
                <UiIcon name="chat" :size="16" />打开最近一次会话
              </button>
              <button class="mi" type="button" @click="startEdit(j.id)"><UiIcon name="pencil" :size="16" />编辑</button>
              <button class="mi danger" type="button" @click="confirming = j.id"><UiIcon name="trash" :size="16" />删除</button>
            </template>
          </div>
        </div>
        <label class="f-switch" :title="j.enabled ? '停用' : '启用'">
          <input type="checkbox" role="switch" :aria-label="j.name" :checked="j.enabled" @change="toggleEnabled(j.id, !j.enabled)" />
          <i></i>
        </label>
      </li>
    </ul>

    <!-- T6e-3 补搬：旧 CronPanel 写明了这一句，换壳时丢了。定时任务跑起来时**没人在看**——
         遇到要确认的权限请求（写工作区外、gated 命令），minisd 会在 90 秒后按超时自动拒绝，
         任务往往就此半途失败。不说清楚，用户只会看到「定时任务莫名其妙没做完」。
         F13：同一会话连续两次无人回应之后，后面的请求不再等 90 秒，引擎直接按未批准处理。 -->
    <p class="note foot">跑的时候没人在场：遇到需要确认的权限请求，<b>90 秒后会自动拒绝</b>；连续两次之后的请求不再等待，直接拒绝。<br>要它能读写文件、跑命令，请把权限档位设成「沿用」或「完全」。</p>
  </div>
</template>

<style scoped>
/* 外框（玻璃、宽度、圆角、滚动）由 AppShell 的 .page 给；这里只管面板里的留白，照定稿上 24、下 28。
   面板宽度随左栏开合变，不只随窗口档位变，所以窄版式按面板自己的宽度切（容器查询） */
.cron { padding: 24px var(--pad-pane) 28px; container-type: inline-size; }

/* 面板里的说明与任务行都用 24 的行高（定稿），比控件基准的 22 松一档 */
.note { font-size: var(--t-body-size); line-height: var(--t-h2-lh); color: var(--c-ink-2); }
.note b { font-weight: var(--w-bd); color: var(--c-ink); white-space: nowrap; }

/* 说明在左、主按钮在右；说明首行与按钮垂直居中（(34 - 24) / 2 = 5） */
.head { display: flex; align-items: flex-start; gap: calc(var(--sp-5) * 2); }
.head .note { flex: 1; min-width: 0; padding-top: 5px; }

.errline { margin-top: var(--sp-4); font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-err); }

.form, .blank, .jobs { margin-top: 28px; }
.ftitle { font-size: var(--t-h2-size); line-height: var(--t-h2-lh); font-weight: var(--t-h2-w); color: var(--c-ink); }
/* cron 表达式是五段用空格隔开的符号，比例字体里空格太窄，「0 9 * * 1-5」会读成一串 */
.mono, code { font-family: var(--f-mono); }
code { background: var(--c-chip); padding: 1px 5px; border-radius: var(--r-xs); }

.blank { display: flex; flex-direction: column; align-items: flex-start; }
.bname { font-size: var(--t-h2-size); line-height: var(--t-h2-lh); font-weight: var(--t-h2-w); color: var(--c-ink); }
.blank .f-btn { margin-top: var(--sp-4); }

/* 任务行：行与行靠 26 的留白分开，不画框、不画线 */
.jobs { list-style: none; display: flex; flex-direction: column; gap: 26px; }
.job { display: flex; align-items: center; gap: var(--sp-6); }
.jbody { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.jtop { display: flex; align-items: baseline; flex-wrap: wrap; column-gap: var(--sp-3); }
.jname {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--t-h2-size); line-height: var(--t-h2-lh); font-weight: var(--t-h2-w); color: var(--c-ink);
}
.jwhen { font-size: var(--t-body-size); line-height: var(--t-h2-lh); color: var(--c-ink-2); white-space: nowrap; }
.jprompt {
  font-size: var(--t-body-size); line-height: var(--t-h2-lh); color: var(--c-ink-2);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.jtime {
  margin-top: 2px; display: flex; flex-wrap: wrap; column-gap: 18px;
  font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink-3); white-space: nowrap;
}
.jlast { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
/* 结果字与原因各隔一个字宽；只有「失败」加重，状态靠字和字重分，不靠颜色 */
.jlast b { margin: 0 var(--sp-3); font-weight: inherit; }
.jlast b.fail { font-weight: var(--w-bd); color: var(--c-ink); }
/* 停用的任务：名字退一档字重，其余文字退到弱文字 */
.job.off .jname { font-weight: var(--w-md); color: var(--c-ink-2); }
.job.off .jwhen, .job.off .jprompt { color: var(--c-ink-3); }

.jacts { flex: 0 0 auto; display: flex; align-items: center; gap: 2px; }
.ib {
  width: var(--h-ctl); height: var(--h-ctl); flex: 0 0 auto;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: var(--r-s); color: var(--c-ink-2);
}
.ib:hover, .ib[aria-expanded="true"] { background: var(--c-bg-2); color: var(--c-ink); }

.jmenu {
  position: fixed; z-index: 40; min-width: 180px; padding: var(--sp-1);
  display: flex; flex-direction: column; gap: 1px;
  border-radius: var(--r-m); background: var(--c-bg); box-shadow: var(--sh-pop);
}
.mi {
  display: flex; align-items: center; gap: 10px; height: var(--h-row); padding: 0 var(--sp-3);
  border-radius: var(--r-s); color: var(--c-ink); text-align: left; white-space: nowrap;
}
.mi:hover { background: var(--c-bg-2); }
.mi :deep(svg) { flex: 0 0 auto; color: var(--c-ink-2); }
.mi.danger, .mi.danger :deep(svg) { color: var(--c-err); }
/* 确认：问句与两颗按钮的字对齐菜单项的字。问句用正文墨色，红色只留给「删除」这一个动作 */
.jmenu .f-confirm {
  padding: var(--sp-2) var(--sp-3) 0;
  font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink);
}
.jmenu .f-row { gap: 0; padding-top: var(--sp-1); }
.jmenu .f-btn { padding: 0 var(--sp-3); }

/* 收尾的提醒和列表之间是全页唯一一条细线（定稿） */
.foot { margin-top: 26px; padding-top: var(--sp-5); box-shadow: inset 0 1px 0 var(--c-line); }

/* 面板窄到说明挤成一条窄栏时：主按钮换到说明下面；行尾操作贴紧，prompt 放宽到两行，不然只剩几个字 */
@container (max-width: 600px) {
  .head { flex-wrap: wrap; row-gap: var(--sp-4); }
  .head .note { flex-basis: 100%; padding-top: 0; }
  .job { gap: var(--sp-3); }
  .jprompt { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
}
</style>
