/**
 * Y 波：换壳遗失的入口成批补回（设计稿 docs/specs/2026-09-10-lost-entries-restore-design.md）。
 *
 * T 波换壳丢掉的六项入口——会话行 ⋮ 菜单 / 会话级禁用 MCP / 同步暂停 / 助手技能绑定 / 消息锚点轨——
 * 逐项从旧实现（dddbbf8^ 的 SessionList / ChatView / SettingsModal / AssistantSettings）核对着搬回来。
 * 本文件钉的是「搬回来的东西长什么样」：调用形态 + 那几句不能再丢的交代。
 * 能力入口的存在性由 tests/mu6-capability-wiring.test.ts 的清单管，这里不重复。
 */
import { describe, it, expect } from 'vitest';
import { q11ComponentProbe } from './helpers/q11-probe-loader';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sfcBlocks } from './sfc-blocks';

const UI = join(__dirname, '../src/renderer/src/ui/');
const read = (p: string): string => readFileSync(join(UI, p), 'utf8').replace(/\r\n/g, '\n');
const rail = read('NavRail.vue');
const composer = read('Composer.vue');
/** 设备页的模板与脚本，各自剥掉注释：这一页模板里的注释原样引着页面上的句子（「不会中断正在执行的任务」「停下当前回合用停止按钮」），
 *  读原文的话，页面上那句删掉了也照样找得到（阶段 2 审查实测：删掉整句，提到这一页的 11 个测试文件全绿）。 */
const devices = sfcBlocks(read('StageDevices.vue'), 'StageDevices.vue');
// 改锚（申报）：旧——标题与同步状态点写在 TopBar.vue；新——它们搬进 TitleLine.vue（会话标题挪到气泡上方，顶栏、对话列、新会话页共用这一个组件）；意图不变：状态点认 paused、四态不靠语义色。
const topbar = read('TitleLine.vue');
const assistants = read('StageAssistants.vue');
const chatv = read('StageChat.vue');
/** 取某个 class 的 scoped 样式块（不含嵌套花括号的简单规则）。 */
const rule = (src: string, sel: string): string => src.match(new RegExp(`\\n${sel.replace(/\./g, '\\.')}\\s*\\{[^}]*\\}`))?.[0] ?? '';

describe('Y1 — 会话行 ⋮ 菜单（NavRail）', () => {
  it('⋮ 是与会话行并列的独立按钮，不嵌在行按钮里（按钮里不能再嵌按钮）', () => {
    expect(rail).toMatch(/<div class="srw"[^>]*>\s*<button[^>]*class="srow"/);
    expect(rail).toMatch(/<button[^>]*class="smore"[^>]*:title="`\$\{s\.title \|\| '新会话'\} 的更多操作`"[^>]*@click\.stop="toggleMenu\(s\.id\)"/);
  });

  it('菜单行内展开，不浮层（.list 是 overflow:auto，浮层会被裁掉）', () => {
    expect(rail).toMatch(/<div v-if="menuFor === s\.id" class="smenu">/);
    expect(rule(rail, '.smenu')).not.toMatch(/position:\s*absolute|z-index/);
  });

  it('记忆开关按当前态翻转；模型绑定写 provider: 前缀并按前缀归一化回显', () => {
    expect(rail).toMatch(/@click="chat\.setSessionMemory\(s\.id, s\.memoryEnabled === false\)"/);
    expect(rail).toMatch(/@change="chat\.setSessionModelBinding\(s\.id, \(\$event\.target as HTMLSelectElement\)\.value \|\| undefined\)"/);
    expect(rail).toMatch(/:value="'provider:' \+ p\.id"/);
    expect(rail).not.toMatch(/:value="p\.id"/);
    // 旧库存量裸 id：显示时补前缀，否则错显成「跟随全局默认」。
    // Z 波重指：归一化逻辑从这里搬进纯模块 lib/models/binding（NavRail 与 StageAssistants 原先各写一份），
    // 语义由 tests/models-binding.test.ts 的单测接住——比这里的正则更硬；这里只钉「委托给它」。
    expect(rail).toMatch(/function bindingValue\(s: S\): string \{\s*return normalizeBinding\(s\.modelBinding\);\s*\}/);
    expect(rail).toContain("from '../lib/models/binding'");
    expect(rail).toMatch(/:value="bindingValue\(s\)"/);
  });

  it('重命名：行内输入预填现标题，后端拒绝原因落在菜单里', () => {
    expect(rail).toMatch(/function startRename\([^)]*\)[^{]*\{[\s\S]*?renameText\.value = s\.title \|\| ''/);
    expect(rail).toMatch(/await chat\.renameSession\(id, renameText\.value\)/);
    expect(rail).toMatch(/catch \(e\) \{\s*renameErr\.value = /);
    expect(rail).toMatch(/<div v-if="renameErr" class="smenu-err">\{\{ renameErr \}\}<\/div>/);
  });

  it('删除走二次确认，且明说不可撤销', () => {
    expect(rail).toMatch(/@click\.stop="confirmDelete = s\.id"/);
    expect(rail).toContain('确认删除？此操作不可撤销。');
    expect(rail).toMatch(/await chat\.deleteSession\(id\)/);
  });
});

describe('Y2 — 会话级禁用 MCP（Composer）', () => {
  it('pill 只在有会话且存在已启用 server 时出现；计数只数已启用 ∩ 已禁用', () => {
    expect(composer).toMatch(/const mcpPillVisible = computed\(\(\) => !!chat\.activeId && enabledMcpServers\.value\.length > 0\)/);
    expect(composer).toMatch(/enabledMcpServers\.value\.filter\(s => sessionMcpDisabled\.value\.includes\(s\.name\)\)\.length/);
    expect(composer).toMatch(/`MCP · 禁 \$\{mcpDisabledCount\.value\}`/);
    expect(composer).toMatch(/<button\s+v-if="mcpPillVisible" class="mcpbtn"/);  // 属性换行是排版自由
  });

  it('面板行内展开，逐台勾「本会话禁用」，整表覆写调 setSessionMcpDisabled，并交代下一回合生效', () => {
    // 改锚（申报，阶段 2 新界面）：旧面板开标签只有 v-if 与 class；新设计面板收进「…」这一组、Esc 由这一组收，
    // 面板带 tabindex="-1"（点到面板里那句说明时焦点留在面板上，Esc 才按得到）。意图不变：面板按 mcpOpen 展开。
    expect(composer).toMatch(/<div v-if="mcpOpen" class="mcpanel" tabindex="-1">/);
    expect(composer).toMatch(/@change="toggleSessionMcp\(s\.name\)"/);
    expect(composer).toMatch(/await chat\.setSessionMcpDisabled\(chat\.activeId, next\)/);
    expect(composer).toContain('下一回合生效');
  });

  it('名单在有会话后才拉（rpc 此刻必已就绪），空名单才重拉', () => {
    expect(composer).toMatch(/watch\(\(\) => chat\.activeId, \(\) => \{\s*if \(chat\.activeId && chat\.mcpServers\.servers\.length === 0\) void chat\.fetchMcpServers\(\)\.catch\(\(\) => \{\}\);\s*\}, \{ immediate: true \}\)/);
  });
});

describe('Y3 — 同步暂停 / 恢复（StageDevices + TopBar）', () => {
  // 改锚（申报，阶段 2 新界面）：旧入口是「同步」卡片里的一个按钮，按钮上的字随状态换（「暂停同步」/「恢复同步」）；
  // 新设计照定稿换成「设备间同步」行右侧的开关（勾选框 role="switch"，开着 = 同步进行中），现在是哪一态写成行名后面的状态词（「进行中」/「已暂停」）。
  // 意图不变：设备页上有这个入口，点一下按当前态翻转，现在是哪一态看得出来（读屏读得到开关的名字与开合）。
  it('设备页有开关，按当前态翻转，状态词分进行中 / 已暂停', () => {
    expect(devices.template).toMatch(/@click="chat\.setSyncPaused\(!chat\.syncPaused\)"/);
    const sw = /<label class="f-switch"([^>]*)>\s*<input\s([^>]*?)\/>\s*<i><\/i>\s*<\/label>/.exec(devices.template);
    expect(sw, '找不到同步开关').not.toBeNull();
    const [, labelAttrs, inputAttrs] = sw!;
    for (const attr of ['type="checkbox"', 'role="switch"', ':checked="!chat.syncPaused"', 'aria-label="设备间同步"', '@click="chat.setSyncPaused(!chat.syncPaused)"']) {
      expect(inputAttrs, attr).toContain(attr);
    }
    // 开关的位置只跟 store 走：勾选框自己带 .prevent，点按不让它自己翻。
    // 外层 label 不能拦点击：指针点到的是盖在勾选框上面的滑轨，要靠 label 把这一下转给勾选框；label 上一拦，开关就只剩键盘能用
    //（新界面第一版把 .prevent 写在了 label 上，在构建出的界面里发真实鼠标事件点不动，按回归修了源码）。
    expect(inputAttrs).toMatch(/@click\.prevent(?=\s)/);
    expect(labelAttrs).not.toMatch(/@|v-on/);
    expect(devices.template).toMatch(/<span class="rname">设备间同步<\/span><span class="rstate">\{\{ chat\.syncPaused \? '已暂停' : '进行中' \}\}<\/span>/);
    expect(devices.script).toMatch(/onMounted\(\(\) => \{[^}]*chat\.refreshSyncPaused\(\)/);
  });

  it('那句「暂停的只是设备间同步，不会中断正在执行的任务」不能再丢', () => {
    // 在剥掉注释的模板上找（见文件头 devices 的说明）；整句渲出来看不看得见，由 renderer-delete-propagation 的设备页真渲染钉
    expect(devices.template).toContain('不会中断');
    expect(devices.template).toContain('停止');
    expect(devices.template).toContain('保留到下次启动');
  });

  // 改锚（申报，阶段 2 新界面）：旧状态点靠颜色分四态（暂停 = 橙点 --c-warn，syncDot 返回 { c: 颜色, t }）；
  // 新设计状态靠形状不靠颜色：syncDot 返回 { k: 形态名, t }，暂停是空心点（.dot.paused 去掉填充、只留一圈墨色描边）。
  // 意图不变：暂停被认出来、优先于连接三态（它是用户主动设的，别伪装成「未连接」），点上有 title 说明，读屏也读得到。
  it('标题栏状态点认 paused：空心点 + title', () => {
    expect(topbar).toMatch(/if \(chat\.syncPaused\) return \{ k: 'paused', t: '已暂停设备间同步' \};/);
    // 暂停那一支排在连接三态之前
    expect(topbar.indexOf('if (chat.syncPaused) return')).toBeLessThan(topbar.indexOf("if (chat.syncState === 'syncing') return"));
    expect(topbar).toMatch(/<span class="dot" :class="syncDot\.k" role="img" :aria-label="syncDot\.t" :title="syncDot\.t"><\/span>/);
    // 空心：不填充，只留内描边；用的是墨色，不是警示色
    const paused = /\.dot\.paused\s*\{([^}]*)\}/.exec(topbar)?.[1] ?? '';
    expect(paused).toMatch(/background:\s*none/);
    expect(paused).toMatch(/box-shadow:\s*inset 0 0 0 1\.5px var\(--c-ink-2\)/);
    // 四态都不靠语义色区分
    const dotRules = [...topbar.matchAll(/\.dot(?:\.\w+)?\s*\{([^}]*)\}/g)].map(m => m[1]).join('\n');
    expect(dotRules).not.toMatch(/--c-(?:warn|ok|err|brand|signal)/);
  });
});

describe('Y4 — 助手 ↔ 技能绑定（StageAssistants）', () => {
  it('表单有 allSkills 复选，保存带 skillIds', () => {
    expect(assistants).toMatch(/const fSkills = ref<string\[\]>\(\[\]\)/);
    expect(assistants).toMatch(/<label v-for="s in chat\.allSkills" :key="s\.id" class="skl"/);
    expect(assistants).toMatch(/:checked="fSkills\.includes\(s\.id\)" @change="toggleSkill\(s\.id\)"/);
    expect(assistants).toMatch(/skillIds: fSkills\.value/);
    expect(assistants).toMatch(/fSkills\.value = \[\.\.\.a\.skillIds\]/);
  });

  it('提示句与空态都在；列表卡标出技能数；进页刷新 allSkills', () => {
    expect(assistants).toContain('不勾任何项 = 跟随全局启用集');
    expect(assistants).toContain('（全局已停用）');
    expect(assistants).toContain('尚未安装任何技能');
    expect(assistants).toMatch(/\{\{ a\.skillIds\.length \}\} 项技能/);
    expect(assistants).toMatch(/onMounted\(\(\) => \{[^}]*chat\.refreshAllSkills\(\)/);
  });
});

describe('Y5 — 消息锚点导航轨（StageChat）', () => {
  it('turn 节带 data-turn-id，实时回合是 live', async () => {
    expect(chatv).toMatch(/<section v-for="t in turns" :key="t\.id" class="turn" :data-turn-id="t\.id">/);
    const p = await q11ComponentProbe();
    expect(p.anchors.historyIds).toEqual(Array.from({ length: 12 }, (_,i) => 'U' + i));
    expect(p.anchors.liveExists).toBe(true);expect(p.anchors.hiddenWhenIdle).toBe(true);
  });

  it('≥3 回合才显示；每回合一个原生按钮点，title 是首 24 字；点击平滑滚到块首', async () => {
    expect(chatv).toMatch(/const railVisible = computed\(\(\) => turns\.value\.length >= 3\)/);
    expect(chatv).toMatch(/<nav v-if="railVisible" class="trail" aria-label="回合导航">/);
    expect(chatv).toMatch(/<button\s+v-for="t in turns" :key="t\.id" type="button" class="tdot"\s+:title="railTitle\(t\)" :aria-label="railTitle\(t\)"\s+@click="jumpTurn\(t\.id\)"/);
    expect(chatv).toMatch(/\.slice\(0, 24\)/);
    expect((await q11ComponentProbe()).anchors.navigationOptions[0]).toEqual({ behavior: 'smooth', block: 'start' });
    expect(chatv).toMatch(/<button\s+v-if="hasLive" type="button" class="tdot live"/);
  });

  it('轨道 z-index 低于标题栏槽位，且不自己写焦点环（环收在 theme.css）', () => {
    const z = Number(rule(chatv, '.trail').match(/z-index:\s*(\d+)/)?.[1] ?? 999);
    expect(z).toBeLessThan(50);
    expect(chatv).not.toMatch(/\.tdot:focus-visible/);
  });
});
