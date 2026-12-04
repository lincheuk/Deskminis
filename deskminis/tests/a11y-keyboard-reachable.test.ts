/** 键盘可达守卫（用户 2026-08-11：「重新全部检测一遍 UI 点击功能是否可用」的产出）。
 *
 *  背景：`npm run audit:clicks`（该脚本 T6f 已删，盘点结论由本文件接管）的静态盘点发现 **17 处 `<div @click>` 没有 tabindex**——
 *  鼠标能点、Tab 键到不了。这是 MU3 就记在 backlog 的老账（当时 9 处，一路长到 17 处），
 *  因为没有守卫拦着，每加一个 div 型控件就多欠一笔。
 *
 *  本文件把规则钉死：**凡是带 @click 的非原生控件元素，必须自带键盘通路**
 *  （tabindex + Enter/Space），否则测试红。
 *
 *  为什么不干脆全改成 <button>：`.scard` 内部已经嵌了 `<button class="smore">`，
 *  button 套 button 是非法 HTML 且交互会坏；`.mrow`/`.sitem` 同理有嵌套风险。
 *  故统一用 tabindex + role + keydown，形态一致、零 DOM 结构变动。 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/** T6a：扫描面从 `components/` 扩到**整棵 renderer 树**（递归）。
 *  原来只扫 `components/` 且非递归——T 波换壳后活的 UI 全在 `ui/`，
 *  这条规则等于在扫一堆死文件，而新树从未被查过。
 *  清场后 `components/` 只剩三个无 @click 的文件，本测试会**静默通过**——
 *  真空不会自己变红，所以补网必须排在拆网之前。 */
const RENDERER = path.resolve(__dirname, '..', 'src', 'renderer', 'src');
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.vue')) out.push(p);
  }
  return out;
}
const vueFiles = walk(RENDERER).map(p => path.relative(RENDERER, p));

const whole = (file: string): string =>
  fs.readFileSync(path.join(RENDERER, file), 'utf8').replace(/\r\n/g, '\n');

/** 只取 <template> 段；行尾归一化（仓库强制 LF，Windows 检出仍可能带 CRLF）。 */
function template(file: string): string {
  const src = whole(file);
  const m = src.match(/<template>([\s\S]*)<\/template>/);
  return m ? m[1] : src;
}

/** 这份文件有没有「按 Esc 能关掉」的通路。两种合法写法都认：
 *  模板上的 `@keydown.esc`，或 script 里挂的 keydown 监听 + `Escape` 判定。
 *  只认其中一种就会把另一种写法误判成违规（旧三个模态走的正是后者）。 */
function hasEscape(file: string): boolean {
  const src = whole(file);
  return /@keydown\.esc/.test(src) || (/addEventListener\(\s*'keydown'/.test(src) && /'Escape'/.test(src));
}

/** 这个带 @click 的元素是不是「由按钮开合的弹出菜单」的容器。
 *  判据锚结构不锚类名：它的显隐表达式（v-if / v-show）逐字等于同一份模板里某个原生 <button> 的 :aria-expanded——
 *  即它由一个键盘够得着、读屏报得出开合态的按钮开合；再加同文件有 Esc 通路（能不点任何一项就关掉）。
 *  容器上的 @click 是「点了里面任何一项就收起」的委托：里面的项另由主循环逐个检查（原生 button 自带键盘通路，
 *  按 Enter/Space 触发的 click 一样冒泡到容器），容器自己不是控件，给它 tabindex 只会多一个空焦点位。 */
function isDisclosurePopup(file: string, tpl: string, attrs: string): boolean {
  const shown = /\bv-(?:if|show)="([^"]+)"/.exec(attrs)?.[1];
  if (!shown) return false;
  const expanded = [...tpl.matchAll(/<button\b[^>]*?:aria-expanded="([^"]+)"/g)].map(m => m[1]);
  return expanded.includes(shown) && hasEscape(file);
}

/** 带 @click 的 div/span/li 开标签。原生可聚焦元素（button/a/input/label）不在此列。 */
const CLICKABLE = /<(div|span|li)\b([^>]*@click[^>]*)>/g;

describe('键盘可达：div 型控件必须能用 Tab + Enter/Space 操作', () => {
  it('每个 <div @click> 都带 tabindex 与 Enter/Space 处理（@click.stop 的冒泡拦截层除外）', () => {
    const offenders: string[] = [];
    for (const f of vueFiles) {
      const tpl = template(f);
      for (const m of tpl.matchAll(CLICKABLE)) {
        const attrs = m[1] === 'div' ? m[2] : m[2];
        // 两类不是「控件」的 @click，给它们 tabindex 只会多出没用的空焦点位：
        // ① @click.stop 且无别的 @click —— 纯冒泡拦截层（.wrap / .menubar）；
        // ② @click.self —— 模态遮罩「点空白处关闭」。它的键盘等价物是 Esc 与标题行的 X 钮，
        //    两者都已具备（见 SettingsModal / DevicesModal 的 .xbtn 与 Escape 监听）。
        const onlyStop = /@click\.stop(?!=)/.test(attrs) && !/@click(?:\.\w+)*="/.test(attrs);
        // 遮罩豁免**锚意图不锚类名**：原来写死 `class="mask"`，新壳把遮罩改名 `scrim`
        // 后豁免就失效了——这正是「锚了实现而非目的」的教训（MU5 §15）。
        // 真正的条件是「点空白关闭」必须有键盘等价物，即同文件里有 Esc 通路。
        const isBackdrop = /@click\.self=/.test(attrs) && hasEscape(f);
        // 改锚（申报，阶段 2 新界面）：旧界面里带 @click 的 div 只有「控件」「冒泡拦截层」「遮罩」三类；
        // 新设计把一批入口收进弹出菜单（输入区 Composer 的「…」.more-menu 与新会话页的默认模型菜单 .model-menu、定时任务行的 .jmenu），菜单容器上挂了
        // 「点了任何一项就收起」的委托 @click。它是第 ③ 类非控件，按 isDisclosurePopup 的结构判据豁免；
        // 意图不变：凡是用户要点的东西都有键盘通路——菜单由原生按钮开合、项是原生按钮、Esc 能关。
        // 改锚（申报）：旧：带 @click 的 div 只有控件、冒泡拦截层、遮罩、菜单委托四类；新：对话流 .flow 上挂了 @click.capture，
        // 在里面的原生开关按钮改状态之前量好位置，展开后把按钮摆回原处（StageChat 的 holdToggle）。它只旁听、点空白处什么也不做，
        // 键盘按 Enter/Space 触发的 click 一样经过它，是第 ④ 类非控件。只按名单豁免这一处（文件、类名、处理器都对上），不按结构判据：
        // 「只挂 @click.capture」看不出处理器做什么，以后有人在 div 上用它做真正的点击控件，结构判据会把它一并放过；
        // 意图不变：凡是用户要点的东西都有键盘通路——真正的控件仍是里面的原生按钮。
        const isHoldToggle = f.replace(/\\/g, '/') === 'ui/StageChat.vue' && /^\s*class="flow"\s+@click\.capture="holdToggle"\s*$/.test(attrs);
        if (onlyStop || isBackdrop || isHoldToggle || isDisclosurePopup(f, tpl, attrs)) continue;
        const hasTab = /tabindex=/.test(attrs);
        const hasKey = /@keydown\.enter/.test(attrs) && /@keydown\.space/.test(attrs);
        if (!hasTab || !hasKey) {
          const line = tpl.slice(0, m.index).split('\n').length;
          offenders.push(`${f}:${line} ${!hasTab ? '缺 tabindex' : ''}${!hasKey ? ' 缺 Enter/Space' : ''}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('空格键必须 .prevent——否则按空格会滚动页面而不是激活控件', () => {
    const offenders: string[] = [];
    for (const f of vueFiles) {
      for (const m of template(f).matchAll(/@keydown\.space([^=\s]*)=/g)) {
        if (!m[1].includes('.prevent')) offenders.push(`${f}: @keydown.space${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('已补的控件带语义 role（读屏要知道这是按钮/选项/标签页，不是一块 div）', () => {
    // 抽查新树里**非原生控件**的代表。原来点名的四个（SessionList/SettingsModal/
    // PermissionPicker/TitleBar）全在 T6 待删名单里，锚过去会随文件一起消失。
    // 新树 117/121 处交互都用 <button>（天生有语义与键盘通路），
    // 只有标签页的关闭区是 span——它嵌在 <button class="tab"> 里，
    // button 套 button 非法，故走 tabindex + role 这条路。
    const cases: [string, string][] = [
      ['ui/TabBar.vue', 'x'],
    ];
    for (const [file, cls] of cases) {
      const tpl = template(file);
      const i = tpl.indexOf(`class="${cls}"`);
      expect(i, `${file} 找不到 .${cls}`).toBeGreaterThan(-1);
      // 开标签范围内应出现 role=
      const start = tpl.lastIndexOf('<', i);
      const end = tpl.indexOf('>', i);
      expect(tpl.slice(start, end), `${file} .${cls} 缺 role`).toMatch(/role="/);
    }
  });
});
