/**
 * V4-V5 · 终端与任务面板的新壳落位守卫。
 *
 * T 波换壳后这两块整个不可达：终端是一整条能力（长驻 shell 的实况），
 * 任务面板是「这一轮到底怎么了」的唯一去处（上下文水位 / 降级 / 压缩 / 卸载）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sfcBlocks } from './sfc-blocks';

const UI = join(__dirname, '../src/renderer/src/ui/');
const read = (p: string): string => readFileSync(join(UI, p), 'utf8').replace(/\r\n/g, '\n');

describe('V4 — 终端', () => {
  const shell = read('AppShell.vue');
  it('终端面板存在且挂在外壳里，有开关', () => {
    expect(existsSync(join(UI, 'TerminalPane.vue'))).toBe(true);
    expect(shell).toContain("import TerminalPane from './TerminalPane.vue'");
    expect(read('TopBar.vue')).toContain('toggle-term');
  });
  it('挂载时序：先订阅推送再 attach，缝隙里的输出进缓冲不丢', () => {
    const t = read('TerminalPane.vue');
    expect(t).toContain("rpc.on('terminal.output'");
    expect(t).toContain("terminal.attach");
    expect(t).toMatch(/pending/);
  });
  it('主题跟新令牌走（--c-*），不是旧令牌名', () => {
    const t = read('TerminalPane.vue');
    expect(t).toContain("'--c-bg'");
    expect(t).not.toMatch(/getPropertyValue\(['"]--label['"]\)/);
  });
});

describe('V5 — 任务面板', () => {
  const ws = read('WorkspacePanel.vue');
  it('任务面板常显在工作区面板底部（不再藏在「任务」tab 后面）', () => {
    // 改锚（申报，阶段 2 新界面）：旧面板是「文件 / 改动 / 任务」三个 tab，这里认 tab 的取值 'tasks'；
    // 新设计去掉了 tab，面板从上到下是可折叠的「文件」「改动」两个分组，任务面板（回合状态与上下文用量）常显在最下面。
    // 意图不变：任务面板在工作区面板里有去处，而且真的挂在模板里——T 波换壳时它整个不可达过。
    expect(existsSync(join(UI, 'TaskPanel.vue'))).toBe(true);
    expect(ws).toContain("import TaskPanel from './TaskPanel.vue'");
    const tpl = sfcBlocks(ws, 'WorkspacePanel.vue').template;
    // 恰好挂一次，不带 v-if / v-show：不随哪个分组的折叠一起消失
    expect(tpl.match(/<TaskPanel\b[^>]*>/g)).toEqual(['<TaskPanel />']);
    // 排在两个分组之后
    expect(tpl.indexOf('<TaskPanel')).toBeGreaterThan(tpl.indexOf('<ChangeList'));
    expect(tpl.indexOf('<ChangeList')).toBeGreaterThan(tpl.indexOf('<UiFileTree'));
  });
  it('上下文水位 + 四类回合状态都有去处', () => {
    const t = read('TaskPanel.vue');
    expect(t).toContain('contextInfo');
    expect(t).toContain('fetchContextInfo');
    for (const k of ['fallbackState', 'compactedState', 'offloadedState', 'pendingPerms']) {
      expect(t).toContain(k);
    }
  });
});

describe('V5b — 改动清单单一数据源', () => {
  it('改动 tab 走 collectArtifacts 纯模块，不自己再扫一遍 messages', () => {
    // 同一份数据两处各写一遍必然两处不一致；且手写那版拿不到实时 toolCards
    // W2b-11d 有意重指：原断言认两参数的调用原文 `collectArtifacts(chat.messages, chat.toolCards)`，且不剥注释。
    // 改动清单改为按工具结果判，多了第三个参数「最后一个回合是不是还在跑」（与 StageChat 共用 lib/steps/live 的判定），
    // 这里改在剥过注释的脚本上认三参数的调用形态；第三个参数传得对不对，由 renderer-workspace-changes.test.ts 真跑 setup 钉着
    const ws = sfcBlocks(read('WorkspacePanel.vue'), 'WorkspacePanel.vue').script;
    expect(ws).toMatch(/\bcollectArtifacts\(\s*chat\.messages,\s*chat\.toolCards,\s*[^,)\s][^,)]*\)/);
    expect(ws).not.toContain("p?.type !== 'toolUse'");
  });
});

describe('V5c — 内部枚举不许漏给用户', () => {
  it('StopReason 四值都有中文文案（实拍逮到过 endTurn 原样上屏）', () => {
    const shared = readFileSync(join(__dirname, '../src/shared/types.ts'), 'utf8');
    const line = /export type StopReason = ([^;]+);/.exec(shared)?.[1] ?? '';
    const vals = [...line.matchAll(/'([a-zA-Z]+)'/g)].map(m => m[1]);
    expect(vals.length).toBe(4);
    const t = read('TaskPanel.vue');
    for (const v of vals) expect(t).toContain(`${v}:`);
  });
});
