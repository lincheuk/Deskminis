/** 内容区形态守卫（T6e-3 改写，4 例；前身是 I2 的 10 例）。
 *
 *  沿革：原 10 例逐条锚 I2/E2 那套令牌——`--glow-accent` `--glass-edge` `--surface-1`
 *  `--accent` `--r-card` `--secondary-subtle`——钉的是「玻璃拟物退场、平面语言落到位」。
 *  T 波换掉整套设计系统后这些名字在新树里**全部零命中**，逐条重指没有对应物。
 *
 *  其中「受光边 / 玻璃令牌全站清零」那半场已由 `tests/renderer-shell-form.test.ts`
 *  的反向锚统一接管（扫 ui/ 全树）。本文件只留**内容区自己的形态裁定**——
 *  这几条是看着截图一条条定下来的，换个词汇表也依然成立。 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderSfc, visibleText } from './sfc-setup';

const R = (p: string): string => readFileSync(resolve(__dirname, p), 'utf8').replace(/\r\n/g, '\n');
const stage = R('../src/renderer/src/ui/StageChat.vue');
const GROUP_FILE = resolve(__dirname, '../src/renderer/src/ui/StepGroup.vue');
const steps = R('../src/renderer/src/ui/StepGroup.vue');
const theme = R('../src/renderer/src/styles/theme.css');
const term = R('../src/renderer/src/ui/TerminalPane.vue');

/** 取某个选择器的规则块正文 */
function rule(src: string, sel: string): string {
  const m = src.match(new RegExp(`\\${sel}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}

describe('内容区形态（4 例）', () => {
  it('用户消息是左对齐的一行粗体，助手消息平铺满宽', () => {
    // 这是对话的基本节奏：谁说的话一眼就知道，不靠标签行。
    // ⚠️ 这条裁定被改过两次——MU2a 判定用户消息也不进气泡，T 波改回了右对齐浅底块，阶段 2 新界面又去掉了气泡。
    // 改锚（申报，阶段 2 新界面）：旧设计用户消息右对齐成浅底块（.urow 的 align-items: flex-end），靠位置分辨谁说的；
    // 新设计没有气泡，用户消息是左对齐的一行粗体、后面跟时间，靠字重分辨。
    // 意图不变：不靠标签行也分得清谁说的；再要改是设计的自由，但别让它悄悄漂移。
    expect(rule(stage, '.urow')).toMatch(/align-items:\s*flex-start/);
    expect(rule(stage, '.uline')).toMatch(/font-weight:\s*var\(--w-bd\)/);
    expect(stage).toMatch(/<p class="uline">\s*(?:<!--[\s\S]*?-->\s*)*<span v-if="textOf\(t\.user\)" class="ubub"/);
    // 用户这一行不铺底：铺了底就又变回气泡
    expect(rule(stage, '.uline')).not.toMatch(/background/);
    expect(rule(stage, '.ubub')).not.toMatch(/background/);
    // 助手块不给卡片底：满宽文档式，加了底色就又变回聊天气泡了
    expect(rule(stage, '.ablock')).not.toMatch(/background/);
  });

  it('进行中的工具组有活动指示——「过程可见」不退场', async () => {
    // 更早的实现是工具行左缘一道 --accent 活动线，T 波是整组描边变品牌色。
    // 锚的是**跑着的时候看得出来**，不是某种画法。
    // 改锚（申报，阶段 2 新界面）：旧设计进行中的组整圈描边变品牌色（.grp.live 的 --c-brand-line）；新设计步骤组没有外框，
    // 状态不靠颜色：还没出结果的那一步后面是一个闪动的小点，步数多收成一行摘要时写「正在执行…」并带同一个小点。
    // 意图不变。改为按默认（收起）状态真渲染，看那个带「进行中」标签的小点在不在。
    const group = (n: number, last: string) => renderSfc(GROUP_FILE, {
      steps: Array.from({ length: n }, (_, i) => ({ name: 'tool', title: `步骤 ${i + 1}`, status: i === n - 1 ? last : 'ok', output: null })),
    });
    const DOT = /<span\b[^>]*\bclass="dot"[^>]*\baria-label="进行中"[^>]*>/g;
    // 步数少：收起时同样只有一行摘要，还在跑由行尾的一个点表示
    expect((await group(3, 'pending')).match(DOT)).toHaveLength(1);
    // 改锚（申报）：旧——步数多时摘要写「正在执行…」；新——收起时不论步数都是一行按工具种类的摘要，还在跑由行尾的点表示，
    // 跑完的组写成过去式（这里的工具没有声明种类，是「调用了 N 次其他工具」）；意图不变：跑着的时候看得出来，跑完了不说还在跑。
    const many = await group(8, 'pending');
    expect(many.match(DOT)).toHaveLength(1);
    expect(visibleText(many)).toMatch(/调用了 7 次其他工具/);
    // 跑完的组没有这个点
    for (const n of [3, 8]) {
      const done = await group(n, 'ok');
      expect(done.match(DOT)).toBeNull();
      expect(visibleText(done)).toMatch(new RegExp(`调用了 ${n} 次其他工具`));
    }
    // 小点是闪动的，动画在 theme.css 里有定义；它不用只表示「等用户动手」的信号色
    expect(rule(steps, '.dot')).toMatch(/animation:\s*dm-think-pulse\b/);
    expect(theme).toMatch(/@keyframes dm-think-pulse\s*\{/);
    expect(rule(steps, '.dot')).not.toMatch(/--c-signal/);
  });

  it('终端配色跟随主题令牌，硬编码只作读不到时的兜底', () => {
    // 兜底值必须在 || 右边——写反了就是「永远用兜底」，主题切换对终端无效。
    expect(term).toMatch(/v\('--c-bg'\)\s*\|\|/);
    expect(term).toMatch(/v\('--c-ink'\)\s*\|\|/);
  });

  it('旧 Aurora / Appica 的写死色值不许残留在终端兜底里', () => {
    // 反向锚，原例 10 的意图原样保留：换过两轮皮，兜底色最容易被忘在原地。
    for (const dead of ['#1e2532', '#a2adbd', '#d0d6df', '#4a5565', '#e5e7eb']) {
      expect(term, `${dead} 是上一轮皮的残留`).not.toContain(dead);
    }
  });
});
