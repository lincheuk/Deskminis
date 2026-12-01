<script setup lang="ts">
/** T5：助手管理。助手 = 一份预设（人设规则 + 绑定模型 + 技能集 + 开场白）。
 *  欢迎页的助手卡读的就是这份目录，改这里那边立刻变（assistants.changed 广播回流）。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { describeBinding, normalizeBinding } from '../lib/models/binding';
import UiIcon from './UiIcon.vue';

const chat = useChat();
const emit = defineEmits<{ (e: 'view', v: 'chat'): void }>();
// allSkills 是管理页那份（含全局停用项）——斜杠菜单用的 skills 不是它
onMounted(() => { void chat.refreshAssistants(); void chat.refreshAllSkills(); });

const editing = ref('');           // ''=列表；'new'=新建；其余=编辑该 id
const confirming = ref('');
const fName = ref(''); const fAvatar = ref('🤖'); const fRules = ref('');
const fModel = ref(''); const fPrompts = ref('');
/** Y4：助手绑定的技能 id 集（J 波立、T 波换壳丢，从旧 AssistantSettings 搬回）。 */
const fSkills = ref<string[]>([]);
const err = ref('');
/** 错误行排在表单下面、列表上面，出错那一刻它常在面板滚动范围之外（表单刚好占满面板时只露出半行）：一出现就滚到看得见的地方。 */
const errLine = ref<HTMLElement | null>(null);
watch(err, () => errLine.value?.scrollIntoView({ block: 'nearest' }), { flush: 'post' });

const EMOJIS = ['🤖', '📝', '📊', '🎨', '🔍', '🧮', '📮', '🗂️', '🧪', '⚙️', '📚', '💡'];

function startNew(): void {
  editing.value = 'new'; confirming.value = ''; err.value = '';
  fName.value = ''; fAvatar.value = '🤖'; fRules.value = ''; fModel.value = ''; fPrompts.value = '';
  fSkills.value = [];
}
function startEdit(id: string): void {
  const a = chat.assistants.find(x => x.id === id);
  if (!a) return;
  editing.value = id; confirming.value = ''; err.value = '';
  fName.value = a.name; fAvatar.value = a.avatar || '🤖'; fRules.value = a.rules;
  // 回显按前缀归一化：J2 之前存的是裸 id，不归一化下拉就显示成空白（保存时顺手把存量改成带前缀的格式）
  fModel.value = normalizeBinding(a.modelBinding);
  fSkills.value = [...a.skillIds];
  // 开场白一行一条：数组编辑器在这个规模下是过度设计，一个 textarea 更好用
  fPrompts.value = (a.prompts ?? []).join('\n');
}
async function save(): Promise<void> {
  err.value = '';
  const input = {
    name: fName.value.trim(), avatar: fAvatar.value, rules: fRules.value,
    modelBinding: fModel.value || undefined,
    skillIds: fSkills.value,
    prompts: fPrompts.value.split('\n').map(s => s.trim()).filter(Boolean),
  };
  try {
    if (editing.value === 'new') await chat.createAssistant(input);
    else await chat.updateAssistant(editing.value, input);
    editing.value = '';
  } catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
/** 按当前态翻转（旧 AssistantSettings 同一成例：不读事件，读自己的状态）。 */
function toggleSkill(id: string): void {
  fSkills.value = fSkills.value.includes(id) ? fSkills.value.filter(x => x !== id) : [...fSkills.value, id];
}
async function onDelete(id: string): Promise<void> {
  err.value = '';
  try { await chat.deleteAssistant(id); confirming.value = ''; if (editing.value === id) editing.value = ''; }
  catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
/** 建好会话后回到对话页：不切的话人还停在助手页，看起来像没反应。 */
async function startWith(id: string): Promise<void> { await chat.newSessionWithAssistant(id); emit('view', 'chat'); }

/** 绑定值 → 列表标签。Z2 起走纯模块 describeBinding：provider 给名称、组给「组 · 名」，
 *  绑定对象已删时如实说「已删除」——此前这里回落成「已绑模型」，删了的模型照样显示成已绑定。 */
function tagOf(a: { modelBinding?: string }) {
  return describeBinding(a.modelBinding, chat.providers, chat.modelGroups, chat.defaultProviderId);
}
/** 列表行那行小字：「模型 Anthropic」「模型组 主力 + 兜底」「默认模型」。
 *  绑定对象没了就用 label 直说「绑定的模型已删除」，short 那句「已删除的模型」读起来像是模型的名字。 */
function bindingLine(a: { modelBinding?: string }): string {
  const v = tagOf(a);
  if (v.missing) return v.label;
  if (v.kind === 'group') return `模型组 ${v.label}`;
  if (v.kind === 'provider') return `模型 ${v.short}`;
  return v.short;
}
/** 编辑器里当前选中值指向已删对象时，补一个禁用项如实显示（否则下拉是一片空白）。 */
const fModelView = computed(() => describeBinding(fModel.value, chat.providers, chat.modelGroups, chat.defaultProviderId));

/** 行尾「…」菜单开在哪一行（''=都收着）。在 window 上听冒泡上来的 click：
 *  菜单项自己的处理先跑完再收起，点到菜单外面也收起；只放过「…」按钮自己那一下（它自己负责开合）。 */
const menuFor = ref('');
function dismissMenu(event: MouseEvent): void {
  if (!(event.target as Element).closest('.mtrig')) menuFor.value = '';
}
/** 菜单朝哪边开，点开时现量：面板的根是滚动容器，往下开出了底边的部分会被裁掉。
 *  先照往下开渲染出来，量菜单自己的底边，出了面板底边就改成往上（两步之间浏览器不绘制，看不到跳）。
 *  量菜单本身，不按行高和项数去算它有多高：触屏上行高不一样，以后菜单多一项也不用回来改。 */
const root = ref<HTMLElement | null>(null);
const menuUp = ref(false);
async function toggleMenu(id: string, event: MouseEvent): Promise<void> {
  if (menuFor.value === id) { menuFor.value = ''; return; }
  const btn = event.currentTarget as HTMLElement;
  menuUp.value = false; menuFor.value = id;
  await nextTick();
  menuUp.value = btn.nextElementSibling!.getBoundingClientRect().bottom > root.value!.getBoundingClientRect().bottom;
}
/** 键盘把焦点带到「…」和菜单以外的地方就收起：菜单是浮层，留着会压住下一行的按钮。
 *  认的是焦点落到了哪（window 上的 focusin），不是从菜单离开（focusout）：切到别的窗口、WebKit 里鼠标点菜单项（它不给按钮焦点）
 *  也会让菜单失去焦点，那时收起的话菜单项还没收到点击就被卸掉了。 */
function onFocusMove(event: FocusEvent): void {
  if (!(event.target as Element).closest('.amore')) menuFor.value = '';
}
/** Esc 收起并把焦点送回「…」：菜单项随菜单一起卸掉，不送回去焦点就掉到 body 上。 */
function closeMenu(event: KeyboardEvent): void {
  menuFor.value = '';
  (event.currentTarget as HTMLElement).querySelector<HTMLElement>('.mtrig')?.focus();
}
onMounted(() => { window.addEventListener('click', dismissMenu); window.addEventListener('focusin', onFocusMove); });
onBeforeUnmount(() => { window.removeEventListener('click', dismissMenu); window.removeEventListener('focusin', onFocusMove); });
</script>

<template>
  <div ref="root" class="asst">
    <header class="head">
      <p class="lead">给常做的事各建一个预设：人设规则、绑定模型和开场白，不用每次重复交代背景。<br />欢迎页的助手卡片读的就是这里，改完那边立刻生效。</p>
      <button v-if="chat.assistants.length && !editing" class="f-btn primary" type="button" @click="startNew">新建助手</button>
    </header>

    <!-- 编辑表单占掉列表的位置：一次只做一件事，面板里也只留一颗主按钮（表单里的「保存」） -->
    <form v-if="editing" class="f-sec form" @submit.prevent="save">
      <h2>{{ editing === 'new' ? '新建助手' : '编辑助手' }}</h2>
      <div class="f-grid">
        <label class="f-label">
          <span>名称</span>
          <input v-model="fName" class="f-input" placeholder="如「文案助手」" required />
        </label>
        <label class="f-label">
          <span>绑定模型（可选）</span>
          <select v-model="fModel" class="f-select">
            <option value="">用当前默认</option>
            <option v-if="fModelView.missing" :value="fModel" disabled>{{ fModelView.short }}（请重新选择）</option>
            <!-- 值必须带 provider: 前缀：后端 startsWith('provider:') 才认，
                 裸 id 只会落进 J2 留的兼容分支（能跑，但格式分叉且永远表达不了 group:）。 -->
            <option v-for="p in chat.providers" :key="p.id" :value="'provider:' + p.id">{{ p.name }} · {{ p.modelId }}</option>
            <!-- Z5：模型组——排第一的出错时按序换下一个；这个助手开的会话都绑到组 -->
            <optgroup v-if="chat.modelGroups.length" label="模型组">
              <option v-for="g in chat.modelGroups" :key="g.id" :value="'group:' + g.id">{{ g.name }}</option>
            </optgroup>
          </select>
        </label>
      </div>
      <!-- 外层用 div 不用 label：label 会把点在「图标」两个字上的那一下转给第一颗按钮 -->
      <div class="f-label">
        <span>图标</span>
        <span class="emojis">
          <button
            v-for="e in EMOJIS" :key="e" type="button" class="emo" :class="{ on: fAvatar === e }"
            :aria-pressed="fAvatar === e" @click="fAvatar = e"
          >{{ e }}</button>
        </span>
      </div>
      <label class="f-label">
        <span>规则</span>
        <textarea v-model="fRules" class="f-area" placeholder="写清楚它是谁、按什么风格做事、有什么禁忌。这段会放进每轮对话的系统提示。"></textarea>
      </label>
      <!-- Y4 默认技能：外层用 div 不用 label——里面每行自己是 label，label 不能套 label -->
      <div class="f-label">
        <span>默认技能</span>
        <div v-if="chat.allSkills.length" class="skills">
          <label v-for="s in chat.allSkills" :key="s.id" class="skl" :title="s.description">
            <input type="checkbox" :checked="fSkills.includes(s.id)" @change="toggleSkill(s.id)" />
            <span>{{ s.name }}</span><span v-if="!s.isEnabled" class="off">（全局已停用）</span>
          </label>
        </div>
        <span v-else class="f-hint">尚未安装任何技能——技能页导入或扩展市场安装后可在此勾选。</span>
        <span class="f-hint">不勾任何项 = 跟随全局启用集；勾选 = 该助手的会话只启用勾选的技能。</span>
      </div>
      <label class="f-label">
        <span>开场白（一行一条）</span>
        <textarea v-model="fPrompts" class="f-area" placeholder="帮我把这段话改成正式一点的书面语&#10;检查这份文档有没有前后矛盾的地方"></textarea>
        <span class="f-hint">选中这个助手后，欢迎页会把它们列成可点的开场。</span>
      </label>
      <div class="f-row">
        <button class="f-btn primary" type="submit">{{ editing === 'new' ? '创建' : '保存' }}</button>
        <button class="f-btn ghost" type="button" @click="editing = ''">取消</button>
      </div>
    </form>

    <p v-if="err" ref="errLine" class="errline" role="alert">{{ err }}</p>

    <!-- 空态占第一行助手的位置，主操作也挪到这里：面板里同一时间只有一颗「新建助手」 -->
    <div v-if="!chat.assistants.length && !editing" class="blank">
      <span class="ava"><UiIcon name="robot" :size="18" /></span>
      <div class="btxt">
        <p class="bname">还没有助手</p>
        <p>给常做的事各建一个预设，就不用每次重复交代背景了。</p>
      </div>
      <button class="f-btn primary" type="button" @click="startNew">新建助手</button>
    </div>

    <ul v-if="chat.assistants.length && !editing" class="list" aria-label="助手列表">
      <li v-for="a in chat.assistants" :key="a.id" class="row">
        <span class="ava" aria-hidden="true">{{ a.avatar || a.name.slice(0, 1) }}</span>
        <div class="abody">
          <p class="aname">{{ a.name }}</p>
          <p class="arules">{{ a.rules || '没有额外规则' }}</p>
          <p class="ameta">
            <span :class="{ miss: tagOf(a).missing }" :title="tagOf(a).title">{{ bindingLine(a) }}</span>
            <span v-if="a.skillIds?.length">{{ a.skillIds.length }} 项技能</span>
            <span v-if="a.prompts?.length">{{ a.prompts.length }} 条开场</span>
          </p>
        </div>
        <div class="acts">
          <button class="ib" type="button" title="用它开一个会话" :aria-label="`用它开一个会话：${a.name}`" @click="startWith(a.id)">
            <UiIcon name="bubble" />
          </button>
          <div class="amore" @keydown.esc="closeMenu">
            <button
              class="ib mtrig" type="button" title="更多" :aria-label="`更多：编辑、删除「${a.name}」`"
              aria-haspopup="true" :aria-expanded="menuFor === a.id" @click="toggleMenu(a.id, $event)"
            ><UiIcon name="dots" /></button>
            <div v-if="menuFor === a.id" class="amenu" :class="{ up: menuUp }">
              <button type="button" @click="startEdit(a.id)"><UiIcon name="pencil" />编辑</button>
              <button type="button" class="del" @click="confirming = a.id"><UiIcon name="trash" />删除</button>
            </div>
          </div>
        </div>
        <!-- 确认条单独占一整行、对齐文字边：塞在文字列里，窄窗下两颗按钮会被挤到两行 -->
        <div v-if="confirming === a.id" class="confirm">
          <span class="f-confirm">删掉这个助手？</span>
          <button class="f-btn danger" type="button" @click="onDelete(a.id)">删除</button>
          <button class="f-btn ghost" type="button" @click="confirming = ''">取消</button>
        </div>
      </li>
    </ul>
  </div>
</template>

<style scoped>
/* 根就是滚动容器；外框、玻璃、宽度都由 AppShell 的 .page 给，这里只管面板里的留白 */
.asst { display: flex; flex-direction: column; padding: var(--sp-6) var(--pad-pane) 28px; }

/* 第一行：说明 + 这一页唯一的主操作。窄到放不下就整颗按钮换到下一行 */
.head { display: flex; align-items: flex-start; flex-wrap: wrap; gap: var(--sp-4) 40px; }
/* 成段说明照定稿用 24 的行高（借 h2 档的行高），比控件文字的 22 松一点 */
.lead {
  flex: 1 1 240px; min-width: 0;
  /* 第一行文字和右边的按钮居中对齐 */
  padding-top: calc((var(--h-row) - var(--t-h2-lh)) / 2);
  font-size: var(--t-body-size); line-height: var(--t-h2-lh); color: var(--c-ink-2);
}
.form { margin-top: 28px; }
/* 窄窗里说明不再手动断行，让它连着排，免得每句末尾吊一个字 */
[data-tier="medium"] .lead br, [data-tier="narrow"] .lead br { display: none; }

/* 列表行之间只靠留白分开，不画线、不套卡片 */
.list { margin-top: 28px; display: flex; flex-direction: column; gap: 26px; }
.row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 var(--sp-4); }
.ava {
  flex: 0 0 auto; width: 36px; height: 36px; margin-top: 6px;
  display: flex; align-items: center; justify-content: center; border-radius: var(--r-s);
  background: var(--c-bg-2); color: var(--c-ink);
  font-size: var(--t-h2-size); line-height: 1; font-weight: var(--w-bd);
}
.abody { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.aname, .arules { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aname { font-size: var(--t-h2-size); line-height: var(--t-h2-lh); font-weight: var(--t-h2-w); color: var(--c-ink); }
.arules { font-size: var(--t-body-size); line-height: var(--t-h2-lh); color: var(--c-ink-2); }
/* 手机宽度一行只放得下十来个字，规则改成最多两行，不然只剩个开头 */
[data-tier="narrow"] .arules {
  white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
}
.ameta {
  margin-top: 2px; display: flex; flex-wrap: wrap; column-gap: 18px;
  font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink-3);
}
/* 绑定的模型没了：发送会报错，这里必须变色 */
.ameta .miss { color: var(--c-err); }
/* 左缩进 = 头像宽 + 头像与文字的间距，让确认条对齐名字那条边 */
.confirm {
  flex: 1 0 100%; margin-top: var(--sp-2); padding-left: calc(36px + var(--sp-4));
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2);
}

/* 行尾两颗图标钮：和名字、规则两行之间对齐；右缘外探 6px，让图标本身对齐面板的文字边 */
.acts { flex: 0 0 auto; margin: 10px -6px 0 var(--sp-2); display: flex; align-items: center; gap: 2px; }
.ib {
  width: var(--h-ctl); height: var(--h-ctl); border-radius: var(--r-s);
  display: inline-flex; align-items: center; justify-content: center; color: var(--c-ink-2);
}
.ib:hover, .ib[aria-expanded="true"] { background: var(--c-bg-2); color: var(--c-ink); }
.amore { position: relative; display: flex; }
.amenu {
  position: absolute; z-index: 10; top: calc(100% + var(--sp-1)); right: 0;
  min-width: 136px; padding: var(--sp-1); border-radius: var(--r-m);
  display: flex; flex-direction: column; background: var(--c-bg); box-shadow: var(--sh-pop);
}
.amenu.up { top: auto; bottom: calc(100% + var(--sp-1)); }
.amenu button {
  display: flex; align-items: center; gap: 10px; height: var(--h-row); padding: 0 var(--sp-3);
  border-radius: var(--r-s); font-size: var(--t-body-size); color: var(--c-ink); white-space: nowrap;
}
.amenu button:hover { background: var(--c-bg-2); }
.amenu svg { flex: 0 0 auto; color: var(--c-ink-2); }
.amenu .del, .amenu .del svg { color: var(--c-err); }

.blank { margin-top: 28px; display: flex; align-items: flex-start; gap: var(--sp-4); }
.blank .ava { color: var(--c-ink-2); }
.blank .f-btn { margin-top: var(--sp-2); }
.btxt { flex: 1; min-width: 0; font-size: var(--t-body-size); line-height: var(--t-h2-lh); color: var(--c-ink-2); }
.bname { font-size: var(--t-h2-size); font-weight: var(--t-h2-w); color: var(--c-ink); }

.emojis { display: flex; flex-wrap: wrap; gap: var(--sp-1); }
.emo {
  width: var(--h-round); height: var(--h-round); border-radius: var(--r-s);
  font-size: var(--t-chat-size); line-height: 1;
}
.emo:hover { background: var(--c-bg-2); }
/* 选中靠形状：一圈墨色描边 */
.emo.on { background: var(--c-sel); box-shadow: inset 0 0 0 1.5px var(--c-ink); }
.skills { display: flex; flex-wrap: wrap; gap: var(--sp-2) var(--sp-5); }
.skl { display: inline-flex; align-items: center; gap: var(--sp-2); font-size: var(--t-body-size); color: var(--c-ink); cursor: pointer; }
.skl input { width: 16px; height: 16px; margin: 0; accent-color: var(--c-brand); cursor: pointer; }
.skl .off { color: var(--c-ink-3); }

/* 滚进视野时连同上下的留白一起露出来，字不贴着面板的边 */
.errline { margin-top: var(--sp-4); scroll-margin: var(--sp-4) 0 28px; font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-err); }
</style>
