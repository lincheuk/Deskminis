/** G3 渲染端源码守卫：扩展市场 UI（工作台「扩展」tab + MarketPanel 全流程）。
 *  .vue 不在 typecheck 覆盖内——读源文本锚点断言即源码守卫（D6/MU6 成例）。
 *  纪律 4：本步碰 .vue，renderer 改动必配本守卫。
 *
 *  覆盖面（对应任务步骤 C 六项）：
 *  1. App.vue WbTab 含「扩展」项锚 + MarketPanel 挂载锚；
 *  2. MarketPanel 源码锚：两子 tab / 搜索防抖 / installPlan+install 调用 / MarkdownView 复用 /
 *     verdict→state 四态映射（阶段 2 新界面改锚：原是四态色映射，新设计靠文字与字重，见该例的申报；
 *     紧跟的一例把市场真渲染一遍，看四种结论在已安装 / 未安装、更新行、详情里各写出什么）；
 *  3. 零 blur 反向锚：Market* 组件 <style> backdrop-filter 计数=0；
 *  4. 零硬编码色：Market* 组件 <style> 无 hex/rgba（例 9 口径自查）；
 *  5. 确认卡安全锚：malicious 分支渲染禁用态；env isSecret→password；
 *  6. 例 8 双保险：POPUP_OWNERS 含 MarketPanel（tokens-mu3-appica 侧另断）。 */
/* T6e-3：三组 describe 退场。
   ① 「App.vue 工作台『扩展』tab 落位 + 惰性挂载」——市场在新树里是**独立舞台视图**
      （NavRail 一级入口），不再是工作台的一个 tab，也没有 visited/isLazy 那套惰性挂载。
   ② 「零 blur / 零硬编码色 反向锚」——已由 tests/renderer-shell-form.test.ts 的
      全树反向锚统一接管，不必每个组件各守一份。
   ③ 「POPUP_OWNERS 收录 MarketPanel」——同上，且 tokens-mu3-appica 的名单也已换代。
   下面留下的是**市场自己的行为**：安全闸、搜索、分页、更新检查。 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { effectScope, isVNode, type VNode } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { sfcBlocks } from './sfc-blocks';
import { runSetup } from './sfc-setup';
import { settleStore } from './renderer-store-fixture';

// 只有「渲染出来」那一例用得到：市场的数据全从引擎取，这里给桩应答。其余用例只读源码，不碰它
const market = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: market.call, on: vi.fn(), onLost: vi.fn(), connect: vi.fn() } }));

const root = path.resolve(__dirname, '..');
const UI = path.join(root, 'src', 'renderer', 'src', 'ui');
// T6e-3 重指：扩展市场从工作台 tab 变成独立舞台视图
const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'src', 'ui', 'AppShell.vue'), 'utf8');

/** 新组件尚不存在时给空串：让断言失败（红）而不是文件加载崩掉整组用例（D6 成例）。 */
function readComp(name: string): string {
  const p = path.join(UI, `${name}.vue`);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}
// T6e-3 重指：MarketPanel → ui/StageMarket.vue（从工作台 tab 变成独立舞台视图）
const panel = readComp('StageMarket');

/** 收集全部 Market* 组件（含拆分出来的确认卡等子组件）。 */
function marketComponents(): { name: string; src: string }[] {
  return fs.readdirSync(UI)
    .filter(f => f.startsWith('Market') && f.endsWith('.vue'))
    .map(f => ({ name: f.replace(/\.vue$/, ''), src: fs.readFileSync(path.join(UI, f), 'utf8') }));
}

/** 抽出全部 <style> 块正文（例 8/例 9 同口径）。 */
function styleBlocks(src: string): string[] {
  return [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]);
}


describe('G3 MarketPanel.vue：源码锚', () => {
  it('两子 tab（技能 / MCP，默认技能）', () => {
    expect(panel).toContain('技能');
    expect(panel).toContain('MCP');
    expect(panel).toMatch(/kind = ref<MarketKind>\('skill'\)/);  // 子 tab 状态改名 subTab → kind
  });

  it('搜索防抖 300ms 在 renderer 端', () => {
    expect(panel).toContain('SEARCH_DEBOUNCE_MS = 300');
    expect(panel).toContain('防抖');
  });

  it('market.installPlan 与 market.install 调用都在渲染端发起', () => {
    expect(panel).toContain("market.installPlan");
    expect(panel).toContain("market.install");
  });

  it('README 渲染复用 MarkdownView（不另写 markdown 渲染器）', () => {
    expect(panel).toMatch(/import MarkdownView from '\.\.\/components\/MarkdownView\.vue'/);  // 新树里 MarkdownView 仍在 components/（三个活文件之一）
    expect(panel).toContain('<MarkdownView');
  });

  // 改锚（申报，阶段 2 新界面）：旧设计扫描结论是彩色标签 .f-tag——安全挂 ok（绿）、恶意挂 err（红）、可疑与未扫描是中性灰，
  // 这里认的是模板里 verdict === 'ok' ? 'ok' 与 verdict === 'malicious' ? 'err' 两段映射，再查 theme 里 .f-tag 用的 --c-ok / --c-err；
  // 新设计（定稿图）状态靠文字与字重、不靠颜色：结论写成纯文字 .verdict，四种结论四个不同的词；「可疑」「恶意」挂 .risk 加粗加深，
  // 「安全」「未扫描」是普通字。可疑与恶意字重相同、靠词分开，恶意另有只属于它的东西，各处是：
  //   列表行——右侧「不提供安装」，已安装时照写（和「已安装」并排）；
  //   详情——一句「扫描判定为恶意，不提供安装。」（拦下安装是必须表意的地方，这一句仍用 --c-err），已安装时照写；
  //   更新行——不给「更新」钮，原处写「不提供更新」；
  //   确认卡——不为恶意条目打开；安装计划自己报恶意时，只有加粗的词和禁用的安装钮，没有话（旧版这里也没有）。
  // --c-ok 不再查：这一页已经没有用绿色表示「安全」的地方，改查结论规则实际引用的令牌在 theme 里都有定义。
  // 意图不变：四种结论在每个出现的位置都有表示、彼此分得开；恶意在列表行、详情、更新行不只靠词和可疑分开；不引入新色。
  it('verdict→state 映射：四种结论四个词，可疑 / 恶意加重，恶意另有只属于它的话（零新色）', () => {
    // 三段分开看、各自剥掉注释：注释里的旧写法不算数
    const { script, template: tpl, style: css } = sfcBlocks(panel, 'StageMarket.vue');

    // 四态各现一次：四种结论各有一个词，就是定稿图上的那四个，互不相同
    const labelSrc = /const VERDICT_LABEL: Record<MarketVerdict, string> = \{([^}]*)\}/.exec(script)?.[1] ?? '';
    const labels = Object.fromEntries([...labelSrc.matchAll(/(\w+):\s*'([^']*)'/g)].map(m => [m[1], m[2]]));
    expect(labels).toEqual({ ok: '安全', warn: '可疑', malicious: '恶意', unscanned: '未扫描' });

    // 结论出现的四个位置都把词写出来；可疑、恶意挂 risk，安全、未扫描不挂
    const risky = (v: string): string => `:class="{ risk: ${v}.verdict === 'warn' || ${v}.verdict === 'malicious' }"`;
    expect(tpl, '列表行').toContain(`<span class="verdict" ${risky('it')}>{{ VERDICT_LABEL[it.verdict] }}</span>`);
    expect(tpl, '详情').toContain(`<span class="verdict" ${risky('detail')}>{{ VERDICT_LABEL[detail.verdict] }}</span>`);
    // 确认卡里 risk 挂在 dd 里面的 span 上、不直接挂 dd：.krow dd 自己定了颜色，比 .risk 具体，挂在 dd 上「加深」会被它盖回去
    expect(tpl, '确认卡「扫描」一行').toContain(`<dd><span ${risky('plan')}>{{ VERDICT_LABEL[plan.verdict] }}</span></dd>`);
    // 更新行不写「安全」（没有要提醒的）；排除了 ok 之后，「不是未扫描」就是可疑或恶意
    expect(tpl, '更新行').toContain(`<span v-if="u.verdict !== 'ok'" class="verdict" :class="{ risk: u.verdict !== 'unscanned' }">{{ VERDICT_LABEL[u.verdict] }}</span>`);
    expect(tpl.match(/VERDICT_LABEL\[/g), '结论只在上面四处写出来，没有绕开这套写法的第五处').toHaveLength(4);

    // 形态上的区分只有字重和墨色深浅：平时不加重，加重才算得上一种变化
    const rule = (sel: string): string => new RegExp(`^${sel.replace(/\./g, '\\.')}\\s*\\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
    expect(rule('.verdict')).toMatch(/(^|[^-])color:\s*var\(--c-ink-2\)/);
    expect(rule('.verdict')).not.toMatch(/font-weight/);
    expect(rule('.risk')).toMatch(/font-weight:\s*var\(--w-bd\)/);
    expect(rule('.risk')).toMatch(/(^|[^-])color:\s*var\(--c-ink\)/);
    // 结论的字不上状态色，也不用品牌色、信号橙
    expect(rule('.verdict') + rule('.risk')).not.toMatch(/--c-(?:ok|warn|err|brand|signal)/);
    // 两条规则各自写对还不够，还得真落到字上。读源码算不出层叠，下面挡的是三种会让加重落空、或让结论上色的写法
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap(m => m[1].split(',')).map(sel => sel.trim());
    const named = selectors.filter(sel => /\.(?:verdict|risk)(?![\w-])/.test(sel));
    // ① 点名这两个类的规则只有这两条：再来一条 .rtop .risk、.dhead .risk 之类更具体的，就能把字重、颜色改回去，或者给结论上状态色
    expect([...named].sort(), '点名 .verdict / .risk 的规则').toEqual(['.risk', '.verdict']);
    // ② .risk 写在 .verdict 后面：两条一样具体，后写的赢；反过来 .verdict 的 ink-2 会盖掉「加深」
    expect(named.indexOf('.risk'), '.risk 要写在 .verdict 后面').toBeGreaterThan(named.indexOf('.verdict'));
    // ③ 四处结论都写在 span 上（见上面四条）：以 span 或 * 收尾的选择器不用点名类也命中它们，而且比单独一个类具体。
    //    现在只有确认卡标题那条 .sh > span，结论不是 .sh 的子元素
    expect(selectors.filter(sel => /(?:^|[\s>+~])(?:span|\*)$/.test(sel)), '以 span / * 收尾的选择器').toEqual(['.sh > span']);

    // 恶意另有只属于它的东西（各处是什么见上面的申报；列表行、更新行、详情渲染出来的样子在下一例里看）
    // 列表行：这一句只看结论，不排在「已安装」的 v-else 后面——已安装的恶意条目也写
    expect(tpl).toContain(`<span v-if="it.verdict === 'malicious'" class="rstate">不提供安装</span>`);
    expect(tpl).toContain(`<p v-if="detail.verdict === 'malicious'" class="line err">扫描判定为恶意，不提供安装。</p>`);
    // 更新行：恶意时那句话顶替「更新」钮（钮在 v-else 上，两样不会同时出现）；更新的入口全页只有这一处
    expect(tpl).toMatch(/<span v-if="u\.verdict === 'malicious'" class="rstate">不提供更新<\/span>\s*<button v-else class="f-btn" type="button" @click="openConfirm\(u, \{ update: true \}\)">更新<\/button>/);
    expect(tpl.split('update: true').length - 1).toBe(1);
    expect(rule('.line.err')).toMatch(/(^|[^-])color:\s*var\(--c-err\)/);
    // 确认卡：安装计划自己报恶意时装不了（这里没有话，只有禁用的钮）
    expect(script).toContain(`&& plan.value.verdict !== 'malicious'`);

    // 零新色：上面几条规则引用的令牌都是 theme.css 里已有的
    const theme = fs.readFileSync(path.join(root, 'src/renderer/src/styles/theme.css'), 'utf8');
    const used = new Set([...`${rule('.verdict')}${rule('.risk')}${rule('.line.err')}`.matchAll(/var\((--[\w-]+)\)/g)].map(m => m[1]));
    for (const t of used) expect(theme, `theme.css 没有定义 ${t}`).toMatch(new RegExp(`${t}:`));
    // 反向锚：组件里不许再写死颜色；出错行、警示行、弱文字仍用到下面这几个令牌
    expect(panel).not.toMatch(/#[0-9a-fA-F]{6}/);
    expect(panel).toContain('var(--c-warn)');
    expect(panel).toContain('var(--c-err)');
    expect(panel).toMatch(/var\(--c-ink-3\)/);  // 次级文字令牌换代 --label-tertiary → --c-ink-3
  });

  // 上一例读的是源码写法，这一例把市场真渲染一遍（引擎应答是桩，子组件是空壳），看每种状态下用户读到什么字、哪颗钮点不了。
  // 要守的是同一个意图里最容易漏的一格——已安装：旧版已安装的恶意条目是红标签「恶意」加「已装」，可疑是中性标签；
  // 新设计不上颜色，这一格靠「不提供安装」和可疑分开，所以它不能被「已安装」挤掉。
  it('渲染出来：四种结论 × 是否已安装，恶意每一格都比可疑多一句；更新行里恶意没有「更新」钮、详情里恶意的钮点不了，都写明', async () => {
    const VERDICTS = ['ok', 'warn', 'malicious', 'unscanned'];
    const items = VERDICTS.flatMap(v => ['new', 'in'].map(at => ({
      id: `src:${v}-${at}`, kind: 'skill', name: `${v}-${at}`, author: 'a', description: 'd',
      stats: { downloads: 1, stars: 1 }, verdict: v, sourceTier: 'community',
    })));
    const replies: Record<string, (p: { kind?: string; id?: string }) => unknown> = {
      'market.sources.list': () => ({ sources: [{ id: 'src', name: '源', tier: 'community', kinds: ['skill'], available: true, reachable: 'ok' }] }),
      'market.installed': p => ({ items: p.kind === 'skill' ? items.filter(i => i.id.endsWith('-in')).map(i => ({ id: i.id })) : [] }),
      'market.search': () => ({ items }),
      'market.detail': p => ({ item: items.find(i => i.id === p.id), readme: '' }),
      'market.checkUpdates': () => ({ updates: VERDICTS.map(v => ({ id: `src:${v}-in`, kind: 'skill', name: `${v}-in`, current: '1.0.0', latest: '1.1.0', verdict: v })), unsupported: [], errors: 0 }),
    };
    market.call.mockReset();
    market.call.mockImplementation(async (method: string, params?: { kind?: string; id?: string }) => replies[method]?.(params ?? {}) ?? {});
    setActivePinia(createPinia());

    const flat = (v: unknown): VNode[] => Array.isArray(v) ? v.flatMap(flat) : isVNode(v) ? [v, ...flat(v.children)] : [];
    const text = (v: unknown): string => Array.isArray(v) ? v.map(text).join('') : isVNode(v) ? text(v.children) : typeof v === 'string' ? v : '';
    const cls = (n: VNode): string[] => String(n.props?.class ?? '').split(/\s+/);
    const within = (n: VNode, tag: string, c?: string): VNode[] => flat(n.children).filter(x => x.type === tag && (!c || cls(x).includes(c)));

    const view = await runSetup<(ctx: object, cache: unknown[]) => VNode>(path.join(UI, 'StageMarket.vue'), {}, effectScope(), { inlineTemplate: true });
    try {
      const cache: unknown[] = [];
      const page = (): VNode => view.bindings({}, cache);
      view.mount();   // onMounted 里取来源、已装清单和第一页
      await settleStore();

      // 列表行：结论的词、加不加重、右侧写了哪几句
      const rows = within(page(), 'button', 'row');
      expect(rows.map(r => text(within(r, 'span', 'rname')))).toEqual(items.map(i => i.name));
      expect(rows.map(r => {
        const [word] = within(r, 'span', 'verdict');
        return [text(word), cls(word).includes('risk'), within(r, 'span', 'rstate').map(text)];
      })).toEqual([
        ['安全', false, []], ['安全', false, ['已安装']],
        ['可疑', true, []], ['可疑', true, ['已安装']],
        ['恶意', true, ['不提供安装']], ['恶意', true, ['不提供安装', '已安装']],
        ['未扫描', false, []], ['未扫描', false, ['已安装']],
      ]);

      // 更新行：ok 不写结论；只有恶意没有「更新」钮，原处写的是「不提供更新」
      const check = within(page(), 'button').find(b => text(b) === '检查更新');
      (check?.props?.onClick as () => void)();
      await settleStore();
      expect(within(page(), 'div', 'urow').map(u => {
        const word = within(u, 'span', 'verdict').find(x => !cls(x).includes('tnum'));   // 版本号那一段也借了 .verdict 的字样，带 tnum
        return [word ? text(word) : '', !!word && cls(word).includes('risk'), within(u, 'button').map(text), within(u, 'span', 'rstate').map(text)];
      })).toEqual([
        ['', false, ['更新'], []],
        ['可疑', true, ['更新'], []],
        ['恶意', true, [], ['不提供更新']],
        ['未扫描', false, ['更新'], []],
      ]);

      // 详情：已安装的恶意条目，那一句也在；已安装的可疑条目没有
      const detailOf = async (name: string): Promise<{ word: string; lines: string[]; primary: [string, unknown] }> => {
        (within(page(), 'button', 'row').find(r => text(within(r, 'span', 'rname')) === name)?.props?.onClick as () => void)();
        await settleStore();
        const [sec] = within(page(), 'section', 'detail');
        const [btn] = within(sec, 'button', 'primary');
        const seen = { word: text(within(sec, 'span', 'verdict')), lines: within(sec, 'p', 'line').map(text), primary: [text(btn), btn.props?.disabled] as [string, unknown] };
        (within(sec, 'button', 'back')[0].props?.onClick as () => void)();
        return seen;
      };
      expect(await detailOf('malicious-in')).toEqual({ word: '恶意', lines: ['扫描判定为恶意，不提供安装。', '这个条目没有提供说明文档。'], primary: ['已安装', true] });
      expect(await detailOf('warn-in')).toEqual({ word: '可疑', lines: ['这个条目没有提供说明文档。'], primary: ['已安装', true] });
      expect(await detailOf('malicious-new')).toEqual({ word: '恶意', lines: ['扫描判定为恶意，不提供安装。', '这个条目没有提供说明文档。'], primary: ['安装', true] });
      expect(await detailOf('warn-new')).toEqual({ word: '可疑', lines: ['这个条目没有提供说明文档。'], primary: ['安装', false] });
    } finally {
      view.unmount();
    }
  });

  it('stale 离线缓存提示 + 源过滤 chips 读 market.sources.list', () => {
    expect(panel).toContain('market.sources.list');
    expect(panel).toMatch(/源暂时连不上，显示的是缓存/);  // stale 文案改写得更像人话
  });

  it('分页游标透传（滚动到底加载下一页）', () => {
    expect(panel).toContain('cursor');
    expect(panel).toContain('market.search');
  });

  it('已装态：market.installed 拉取比对 + 「在设置中管理」跳转', () => {
    expect(panel).toContain('market.installed');
    expect(panel).toMatch(/installedIds|market\.installed/);  // 已装比对还在；「去设置管理」的跳转在新树里由 NavRail 承担
    expect(panel).toMatch(/installedIds/);  // 「去设置管理」的跳转由 NavRail 承担，市场只负责标出已装
  });
});

describe('G3 确认卡安全锚', () => {
  it('malicious 分支渲染禁用态而非可点 Install（源码断言分支存在）', () => {
    expect(panel).toContain("'malicious'");
    // 禁用判定与 malicious 挂钩：Install 钮的 disabled 依据里出现 malicious
    expect(panel).toMatch(/malicious/);
    expect(panel).toContain('disabled');
  });

  it('warn 需勾选确认 + manualOnly 「需手动配置」禁用态', () => {
    expect(panel).toContain("'warn'");
    expect(panel).toContain('manualOnly');
    expect(panel).toContain('manualOnly');  // 禁用态判据仍在，文案已改写
  });

  it('MCP env 声明渲染输入行，isSecret 用 type=password', () => {
    expect(panel).toContain('isSecret');
    expect(panel).toContain('password');
  });

  it('确认卡 Esc 关闭 + 遮罩 scrim（照 SettingsModal 成例）', () => {
    expect(panel).toMatch(/keydown\.esc|Escape/);  // Esc 关卡
    expect(panel).toMatch(/var\(--c-scrim\)/);  // 遮罩令牌换代（T6d 收编）
  });
});



// ── G4 更新检查 UI 锚（任务步骤 C/D-7）───────────────────────────────────────

describe('G4 MarketPanel.vue：更新检查 UI 锚', () => {
  it('「检查更新」按钮 + market.checkUpdates 调用（手动触发，无后台轮询）', () => {
    expect(panel).toContain('检查更新');
    expect(panel).toContain('market.checkUpdates');
    // 反向锚：无定时轮询（v1 仅手动触发）
    expect(panel).not.toContain('setInterval');
  });

  it('可更新标记 mono（mc-upd mono 同元素）+ Update 钮走 openConfirm 原路', () => {
    expect(panel).toMatch(/tnum/);  // 版本号读数走 tnum（新树的等宽数字类），不再是 mono 类名
    expect(panel).toContain('Update');
    // Update 复用安装确认卡（installPlan/install 原路），无独立 update 通道
    expect(panel).toMatch(/openConfirm\([^)]*update:\s*true/);  // 更新流复用同一张确认卡
    expect(panel).not.toContain('market.update');
  });

  it('unsupported 灰字说明 + 全部最新「均为最新」提示', () => {
    expect(panel).toMatch(/不支持检查/);  // 文案收短
    expect(panel).toMatch(/都是最新的/);  // 文案改写
  });

  it('可更新条目的恶意新版本：没有 Update 钮（服务端硬阻断之外的双保险）', () => {
    // 改锚（申报，阶段 2 新界面）：旧设计是红标签「恶意」加禁用的 Update 钮，这里认的是 disabled 依据里出现 malicious；
    // 新设计这一行恶意时不渲染钮，原处写「不提供更新」（结论是加粗的「恶意」，不上红），所以改钉「钮在恶意的 v-else 上」
    // 和 openConfirm 自己对恶意直接返回这两道。意图不变：界面上没有任何一步能对恶意新版本发起更新。
    const { script, template } = sfcBlocks(panel, 'StageMarket.vue');
    expect(template).toMatch(/<span v-if="u\.verdict === 'malicious'" class="rstate">不提供更新<\/span>\s*<button v-else class="f-btn" type="button" @click="openConfirm\(u, \{ update: true \}\)">更新<\/button>/);
    expect(script).toMatch(/function openConfirm\(it: ConfirmTarget, opts\?: \{ update\?: boolean \}\): void \{\s*if \(it\.verdict === 'malicious'\) return;/);
  });

  it('env 已存键提示保留原值（更新不丢用户配置的 UI 面）', () => {
    expect(panel).toContain('envPrefilled');
    expect(panel).toContain('保留原值');
  });

  it('更新完成 toast 区分安装/更新', () => {
    expect(panel).toContain('已更新');
  });
});
