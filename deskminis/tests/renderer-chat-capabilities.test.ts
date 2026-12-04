/**
 * V1-V3 · 新壳会话视图的能力面守卫（读 .vue 源码文本）。
 *
 * T 波换壳后 StageChat 只渲染「文本 + 工具步骤」，把三件东西丢在了旧组件树里：
 * ① **权限卡**——默认档位就是「每次确认」，没有卡等于 agent 一请求权限就无声卡死到超时。
 *    这是最严重的一条：应用看起来在跑，其实永远不会有下文。
 * ② 事件提示（降级/压缩/卸载/重试/错误）——出错没有重试入口，降级了用户不知道。
 * ③ 思考块——推理 token 照烧，但用户一个字看不到。
 * 这条守卫钉死它们不再消失。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sfcBlocks } from './sfc-blocks';

const UI = join(__dirname, '../src/renderer/src/ui/');
const read = (p: string): string => readFileSync(join(UI, p), 'utf8').replace(/\r\n/g, '\n');
const chatv = read('StageChat.vue');

describe('V1 — 权限卡', () => {
  it('StageChat 渲染当前会话的权限卡，不是只在 watch 里数一下个数', () => {
    expect(existsSync(join(UI, 'PermCard.vue'))).toBe(true);
    expect(chatv).toContain("import PermCard from './PermCard.vue'");
    // W2b-2 重指：原断言是 v-for="p in chat.pendingPerms"（渲染全部会话的卡）。卡按会话区分后改渲染 permsHere，
    // 即当前会话自己的卡；不变量「权限卡真的渲染在对话流里」不变。先剥注释再认，注释里留一句旧写法喂不饱它
    const { script, template } = sfcBlocks(chatv, 'StageChat.vue');
    // 改锚（申报，阶段 2 新界面）：旧模板每张卡外面包一层 <div v-for>、排在对话流末尾；新设计批准条贴在输入行上方，
    // 与输入行装在同一块玻璃里（.dockbox），v-for 直接写在 <PermCard> 上。意图不变：权限卡真的渲染出来（每个待批请求一张、
    // 带着它的请求），而且就在输入行跟前——卡先于 Composer，两者是同一个容器里的兄弟。
    // 改锚（申报，阶段 2 新界面）：旧批准条是 .dockbox 的直接子元素、与 Composer 是兄弟；新批准条外面多一层不挂条件的 .perms
    // （多张时在这一段里滚，不把输入行顶出窗口），Composer 是 .perms 后面的兄弟；意图不变：每个待批请求渲染一张、就在输入行跟前、同一块玻璃里。
    expect(template).toMatch(/<div class="dockbox glass-dock">\s*<div class="perms">\s*<PermCard v-for="p in permsHere" :key="p\.requestId" :perm="p" \/>\s*<\/div>\s*<Composer\b/);
    expect(script).toMatch(/const permsHere = computed\(\(\) => permsOf\(chat\.pendingPerms, chat\.activeId\)\)/);
  });

  it('三个决议按钮齐全（少一个就有一条路走不通）', () => {
    const c = read('PermCard.vue');
    for (const d of ['allow-once', 'allow-session', 'deny']) expect(c).toContain(`'${d}'`);
    expect(c).toContain('respondPerm');
  });

  it('路径/命令逐字完整显示，不截断', () => {
    const c = read('PermCard.vue');
    // 被截断的路径没法判断该不该批准——这是权限卡存在的全部意义
    expect(c).toMatch(/word-break:\s*break-all/);
    expect(c).toMatch(/white-space:\s*pre-wrap/);
    expect(c).not.toMatch(/text-overflow:\s*ellipsis/);
  });

  it('写文件类请求批准前能看到差分预览', () => {
    const c = read('PermCard.vue');
    expect(c).toContain('preview');
    expect(c).toContain('UiDiff');
    expect(existsSync(join(UI, 'UiDiff.vue'))).toBe(true);
  });

  it('倒计时只显示不自判——超时判定权在 minisd', () => {
    const c = read('PermCard.vue');
    expect(c).toContain('remainSeconds');
    // 组件不许自己把请求判死（那会与后端广播打架）
    expect(c).not.toMatch(/respondPerm\([^)]*'timeout'/);
  });

  it('shell 卡的桥命令双段告知还在（一次批准放行两类权限，必须说清楚）', () => {
    const c = read('PermCard.vue');
    expect(c).toContain('bridgeTriggers');
    expect(c).toContain('permTriggerLabel');
  });
});

describe('V2 — 事件提示与重试', () => {
  it('eventNotes 渲染在对话流里，错误项带重试入口', () => {
    expect(existsSync(join(UI, 'EventNotes.vue'))).toBe(true);
    expect(chatv).toContain("import EventNotes from './EventNotes.vue'");
    const e = read('EventNotes.vue');
    for (const k of ['fallback', 'compacted', 'offloaded', 'retry', 'error', 'synced', 'pruned']) {
      expect(e).toContain(k);
    }
    expect(e).toContain('retryLast');
  });
});

describe('V3 — 思考块', () => {
  it('流式思考与历史 reasoningContent 都有去处（不然推理 token 是白烧的）', () => {
    expect(existsSync(join(UI, 'ThinkBlock.vue'))).toBe(true);
    expect(chatv).toContain('streamingThinking');
    // 改锚（申报）：旧——reasoningContent 这个词在 StageChat.vue 里（回合切分写在组件里）；新——切分抽成了 lib/steps/turns 的 buildTurns，
    // 这个词在那里，StageChat 这边钉它调 buildTurns、模板里把 think 块交给 ThinkBlock；意图不变：历史里落库的推理内容有去处
    expect(read('../lib/steps/turns.ts')).toContain('reasoningContent');
    expect(chatv).toContain('buildTurns(chat.messages');
    expect(chatv).toContain(`<ThinkBlock v-else-if="b.kind === 'think'"`);
  });
});
