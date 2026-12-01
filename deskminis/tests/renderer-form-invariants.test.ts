/**
 * T6e · 从 mu5-workbench-layout 迁移过来的**与布局无关**的形态不变量。
 *
 * mu5 那份 34 例守的是「布局 B」——旧 App.vue 的图标轨 / 任务条 / 标签系统 / 定宽分栏，
 * T 波推倒重做后那套 DOM 一个都不剩，整文件随实现退场。
 * 但其中有几条守的**不是布局，是形态**，换了壳照样成立，逐条搬到新树来。
 *
 * 两条**没有**搬、原因记明：
 * ① `.abody{line-height: var(--lh-relaxed)}`（旧约 1.7）——新树对话正文是
 *    `--t-chat-lh`（24px / 16px = 1.5），比旧的更紧。这不是漂移是**换了裁定**，
 *    照搬会红；要不要回到 1.7 是排版议题，得先目视再定，不能靠守卫替人拍板。
 * ② `scrollbar-gutter: stable both-edges`——新树零命中。旧壳靠它防「滚动条一出现
 *    正文就横跳」，新壳的滚动容器结构不同，是否需要要实测才知道，记为待查而非直接钉死。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'vue/compiler-sfc';

const SRC = path.resolve(__dirname, '..', 'src', 'renderer', 'src');
const read = (p: string): string => fs.readFileSync(path.join(SRC, p), 'utf8').replace(/\r\n/g, '\n');

describe('T6e — 字体栈（Windows 优先，中文不许回落到雅黑）', () => {
  const theme = read('styles/theme.css');
  it('--f-ui 含随包思源黑体，雅黑仍作兜底', () => {
    expect(theme).toMatch(/--f-ui:[^;]*"Noto Sans SC"/s);
    expect(theme).toMatch(/--f-ui:[^;]*"Microsoft YaHei"/s);
  });
  it('--f-mono 含 Cascadia（Windows 自带等宽）', () => {
    expect(theme).toMatch(/--f-mono:[^;]*Cascadia/s);
  });
});

describe('T6e — 输入区形态：根上不另叠影，会话态聚焦时顶线加深', () => {
  const c = read('ui/Composer.vue');
  /** 「浮起」是动效语言，静止态用它显廉价——AionUi 实测静止 box-shadow:none，
   *  只在聚焦时上一层淡色晕。S 波按实测把 I 波的臆测锚推翻过一次，别再翻回去。
   *
   *  改锚（申报，阶段 2 新界面）：旧输入区是一张自带底色与圆角的卡（.card），静止 box-shadow:none、聚焦套一圈 --sh-focus 的晕；
   *  新设计输入行与批准条装在同一块玻璃里，输入区的根是 .wrap：会话态（.wrap.chat）顶上只有一条内描的发丝线把它和上面分开，
   *  聚焦时不套晕，改成这条线加深一档；新会话页（.wrap.hero）的底色、圆角、落影都归页面那块玻璃卡，根上不画任何影。
   *  照实申报，上面那条「静止无影」被定稿图改掉了：定稿图里输入区所在的那块玻璃静止时就带一道向外的落影（--sh-dock，
   *  会话态由 theme.css 的 .glass-dock 给，新会话页由 StageWelcome 的 .card 给），「输入区静止时没有投影」已不成立，这里不再这样声称。
   *  还守着的意图：这道落影只在外面那块玻璃上画一次，Composer 的根不再自己叠一层（根上只许有会话态那条内描的顶线）；
   *  会话态焦点在输入区里时有看得见的变化，取值走令牌不写死。
   *  新会话页（.wrap.hero）的那一半：.field 掐了全局焦点环（outline: none），根上又不画影，聚焦的变化画在页面那块玻璃卡上——
   *  StageWelcome 的 .card:focus-within 沿卡的边描一圈 --c-line-2（见最后一例）。 */
  const style = (/<style scoped>([\s\S]*)<\/style>/.exec(c)?.[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
  /** 根 .wrap 及其变体（.wrap / .wrap.chat / .wrap.hero…）各条规则里的 box-shadow 取值；focus 传真取聚焦态，否则取静止态。 */
  const ROOT = /^\.wrap(?:\.[\w-]+)*(:focus-within)?$/;
  const rootShadows = (focus: boolean): string[] => [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)]   // 最里层的规则，容器查询里的也在内
    .filter(m => m[1].split(',').some(sel => { const hit = ROOT.exec(sel.trim()); return !!hit && !!hit[1] === focus; }))
    .flatMap(m => [...m[2].matchAll(/box-shadow:\s*([^;]+)/g)].map(d => d[1].trim()));
  it('静止态：根上不另叠向外的影（落影归外面那块玻璃，只画一次）', () => {
    // 抽取自检：根规则确实取到了（选择器改名、正则失效时这里先红，免得下面空转变绿）
    expect(style).toMatch(/(^|\})\s*\.wrap\s*\{/);
    expect(c).toMatch(/<div class="wrap" :class="props\.variant">/);
    // 根上唯一的 box-shadow 是会话态顶边那条内描的发丝线；没有任何向外的影（不带 inset 的、或走 --sh-* 落影令牌的都算）
    expect(rootShadows(false)).toEqual(['inset 0 1px 0 var(--c-line)']);
  });
  it('会话态聚焦时顶线加深一档（走 --c-line-2，不写死值）', () => {
    expect(rootShadows(true)).toEqual(['inset 0 1px 0 var(--c-line-2)']);
    expect(c).toMatch(/\.wrap\.chat:focus-within\s*\{[^}]*box-shadow:\s*inset 0 1px 0 var\(--c-line-2\)/s);
  });
  it('新会话页聚焦时玻璃卡描一圈（走 --c-line-2；输入卡就装在这块卡里）', () => {
    const w = read('ui/StageWelcome.vue');
    // 描边画在卡上才有用：输入卡得是这块 .card 的孩子，焦点进了输入框 :focus-within 才成立
    expect(w).toMatch(/<div class="card[^"]*">\s*<Composer ref="composer" variant="hero"/);
    expect(w).toMatch(/\.card:focus-within\s*\{\s*outline:\s*1px solid var\(--c-line-2\);\s*outline-offset:\s*-1px;\s*\}/);
  });
});

describe('T6e — 胶囊不换行（挤压时收缩，不折断文字）', () => {
  /** 旧锚是「容器 .ctools 必须 overflow:hidden」——那锚的是实现不是目的，
   *  还把一个 bug 焊死了（浮层被裁）。正确的意图是「chip 自己不换行」。 */
  it('胶囊文字走 nowrap + 省略号（收在文字上，图标不跟着缩）', () => {
    const c = read('ui/Composer.vue');
    expect(c).toMatch(/\.cap > span\s*\{[^}]*white-space:\s*nowrap/s);
    expect(c).toMatch(/\.cap > span\s*\{[^}]*text-overflow:\s*ellipsis/s);
  });
});

describe('T6e — 正文按可读宽封顶居中', () => {
  it('对话列与输入卡共用同一个定宽容器（旧壳是两处各写一份，会漂）', () => {
    const s = read('ui/StageChat.vue');
    expect(s).toMatch(/\.col\s*\{\s*width:\s*min\(var\(--w-stage\)/s);
    // 同一个 .col 同时裹正文与输入卡：两处各写一份宽度迟早对不齐
    // 改锚（申报，阶段 2 新界面）：旧模板里对话流与输入卡各套一个 class="col"（两处共用一条 .col 规则，所以数 2）；
    // 新设计只有一个 .col 元素，把对话面板和输入区一起包在里面。意图不变：正文与输入区的宽度出自同一处。
    // 按模板 AST 判：恰好一个 .col，滚动区（ref="scroller"）与 <Composer> 都是它的子孙。
    type El = { type: number; tag?: string; props?: Array<{ type: number; name: string; value?: { content?: string } }>; children?: El[] };
    const attr = (el: El, name: string): string | undefined => (el.props ?? []).find(p => p.type === 6 && p.name === name)?.value?.content;
    const inside = (el: El, hit: (e: El) => boolean): boolean => (el.children ?? []).some(c => c.type === 1 && (hit(c) || inside(c, hit)));
    const cols: El[] = [];
    const walk = (el: El): void => {
      if (el.type !== 1) return;
      if ((attr(el, 'class') ?? '').split(/\s+/).includes('col')) cols.push(el);
      (el.children ?? []).forEach(walk);
    };
    ((parse(s, { filename: 'StageChat.vue' }).descriptor.template?.ast?.children ?? []) as unknown as El[]).forEach(walk);
    expect(cols).toHaveLength(1);
    expect(inside(cols[0], e => attr(e, 'ref') === 'scroller'), '.col 里要有对话的滚动区').toBe(true);
    expect(inside(cols[0], e => e.tag === 'Composer'), '.col 里要有输入区').toBe(true);
  });
});
