<script setup lang="ts">
/** T5：技能。技能 = 一个带 SKILL.md 的目录，导入后可在对话里用斜杠调用。
 *  这里列的是**全部**技能（含已禁用）——只列启用的话，关掉一个就再也找不回来了。 */
import { computed, onMounted, ref, watch } from 'vue';
import { useChat } from '../../stores/chat';

const chat = useChat();
const importPath = ref('');
const importErr = ref('');
const busy = ref(false);
const confirming = ref('');

onMounted(() => { void chat.refreshAllSkills(); });
const task = computed(() => chat.skillImport);
const missingDescriptionHint = '模型只看得到名字，几乎不会自己用它；在 SKILL.md 开头加一行 description: 说明它做什么';
const importedWithoutDescription = computed(() => task.value?.state === 'done'
  ? chat.allSkills.filter(s => task.value!.succeeded.includes(s.id) && !s.description?.trim()) : []);
// 广播与主动轮询两条完成路径都要刷新元数据，才能显示本次成功导入的描述提示。
watch(() => task.value?.state, state => { if (state === 'done') void chat.refreshAllSkills(); });

async function doImport(): Promise<void> {
  const src = importPath.value.trim();
  importErr.value = '';
  if (!src) { importErr.value = '请先填写技能目录的绝对路径'; return; }
  busy.value = true;
  try {
    const t = await chat.importSkillFolder(src);
    // 广播可能丢：拿到 taskId 后主动兜一次底，避免界面永远停在「进行中」
    if (t && typeof t.taskId === 'string') window.setTimeout(() => { void chat.pollSkillImport(t.taskId); }, 1200);
    importPath.value = '';
  } catch (e) {
    importErr.value = e instanceof Error ? e.message : String(e);
  } finally { busy.value = false; }
}
async function onDelete(id: string): Promise<void> { await chat.deleteSkill(id); confirming.value = ''; }
</script>

<template>
  <section class="f-sec skills">
    <h2>技能</h2>
    <!-- 后端 skills.setEnabled 带 sessionId 才是会话覆盖，这里调的是不带的那条 = 全局。
         不写明范围，用户不知道自己刚拨的开关影响的是所有会话还是眼前这个。
         两句写在同一行：分两行写的话换行会被压成一个空格，夹在中文句号后面很扎眼 -->
    <p class="f-note">
      技能是一个带 SKILL.md 的目录。导入后在对话框里打 <code>/</code> 就能调用。下面的启停是<strong>全局</strong>的——对所有会话生效，不是只改当前这一个。
    </p>

    <p v-if="!chat.allSkills.length" class="f-note">还没有技能。</p>
    <!-- 一个技能一行：左边名字和描述，右边用过几次、删除、启停开关。停用的那行名字变淡变细 -->
    <div v-else class="rows">
      <div v-for="s in chat.allSkills" :key="s.id" class="srow" :class="{ off: !s.isEnabled }">
        <div class="stop">
          <span class="sinfo">
            <span class="sname">{{ s.name }}</span>
            <span class="sdesc t-aux" :class="{ 'skill-warning': !s.description?.trim() }">{{ s.description?.trim() ? s.description : '没有描述' }}</span>
            <span v-if="!s.description?.trim()" class="skill-warning t-aux">{{ missingDescriptionHint }}</span>
          </span>
          <span class="sact">
            <span v-if="s.useCount" class="sstate tnum">用过 {{ s.useCount }} 次</span>
            <button v-if="confirming !== s.id" class="f-btn ghost" type="button" title="删除技能" @click="confirming = s.id">删除</button>
            <label class="f-switch" :title="s.isEnabled ? '停用（全局）' : '启用（全局）'">
              <input type="checkbox" :aria-label="s.name" :checked="s.isEnabled" @change="chat.setSkillEnabled(s.id, !s.isEnabled)" />
              <i></i>
            </label>
          </span>
        </div>
        <div v-if="confirming === s.id" class="ask">
          <span class="f-confirm">删掉？</span>
          <button class="f-btn danger" type="button" @click="onDelete(s.id)">确认删除</button>
          <button class="f-btn ghost" type="button" @click="confirming = ''">取消</button>
        </div>
      </div>
    </div>

    <!-- 导入排在列表后面：先看有什么，再往里加 -->
    <div class="f-card imp">
      <label class="f-label">
        <span>导入技能目录</span>
        <span class="irow">
          <input v-model="importPath" class="f-input" placeholder="技能目录的绝对路径，如 D:\skills\writer" @keydown.enter.prevent="doImport" />
          <button class="f-btn" type="button" :disabled="busy" @click="doImport">{{ busy ? '导入中…' : '导入' }}</button>
        </span>
        <span class="f-hint">目录里要有 SKILL.md；一个目录下有多个子技能会一并导入。</span>
      </label>
      <p v-if="importErr" class="errline">{{ importErr }}</p>
      <p v-else-if="task" class="taskline t-aux" :class="{ bad: task.state === 'failed' }">
        <template v-if="task.state === 'running'">导入中 {{ task.completed }}/{{ task.total }}…</template>
        <template v-else-if="task.state === 'done'">
          成功 {{ task.succeeded.length }} 个<template v-if="task.failures.length">，失败 {{ task.failures.length }} 个</template>
        </template>
        <template v-else>导入失败：{{ task.error || '未知原因' }}</template>
      </p>
      <p v-for="s in importedWithoutDescription" :key="s.id" class="skill-warning import-warning t-aux">{{ s.name }}：没有描述。{{ missingDescriptionHint }}</p>
      <ul v-if="task?.failures.length" class="fails">
        <li v-for="f in task.failures" :key="f.name" class="t-aux">{{ f.name }}：{{ f.error }}</li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
/* 行的排布随本节宽度走，不看窗口 */
.skills { container: skills / inline-size; }

/* 列表行不画框：行往两侧伸出 14px，文字仍和小节标题左对齐 */
.rows { display: flex; flex-direction: column; gap: 2px; margin: 0 -14px; }
.srow { display: flex; flex-direction: column; padding: var(--sp-2) 14px; border-radius: var(--r-s); }
.stop { display: flex; align-items: center; gap: var(--sp-1) var(--sp-3); }
.sinfo { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.sname { font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-md); color: var(--c-ink); overflow-wrap: anywhere; }
.srow.off .sname { color: var(--c-ink-2); font-weight: 400; }
.sdesc { color: var(--c-ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skill-warning { color: var(--c-warn); }
.sdesc.skill-warning { white-space: normal; }
.sact { flex: 0 0 auto; margin-left: auto; display: flex; align-items: center; gap: var(--sp-1); }
.sstate { margin-right: var(--sp-2); font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-2); white-space: nowrap; }
.srow .f-btn { padding: 0 var(--sp-2); }
.sact .f-switch { margin-left: var(--sp-3); }
/* 删除确认落在行下面一行，不把行挤宽；两颗按钮靠右，「取消」的字落在内容右边 */
.ask {
  display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: var(--sp-1) var(--sp-2);
  margin-right: calc(-1 * var(--sp-2)); padding-top: var(--sp-1);
}
.ask .f-confirm { flex: 1 1 auto; }

/* 导入收在 560 宽里：路径框不被拉满整块玻璃。结果几行跟在输入框下面，和它是一组，行距收紧 */
.imp { max-width: 560px; margin-top: var(--sp-2); gap: var(--sp-2); }
.irow { display: flex; gap: var(--sp-3); align-items: center; }
.errline { font-size: var(--t-body-size); color: var(--c-err); }
.taskline { color: var(--c-ink-2); }
.taskline.bad { color: var(--c-err); }
.fails { padding-left: 1.2em; color: var(--c-err); }
.f-note strong { font-weight: var(--w-bd); color: var(--c-ink); }
code { font-family: var(--f-mono); background: var(--c-chip); padding: 1px 5px; border-radius: var(--r-xs); }

[data-tier="narrow"] .rows { margin: 0 calc(-1 * var(--sp-2)); }
[data-tier="narrow"] .srow { padding: var(--sp-2); }

/* 窄处右边那组操作折到名字下面。按宽度一起折，不让有的行折、有的行不折 */
@container skills (max-width: 420px) {
  .stop { flex-wrap: wrap; }
  .sinfo { flex-basis: 100%; }
}
</style>
