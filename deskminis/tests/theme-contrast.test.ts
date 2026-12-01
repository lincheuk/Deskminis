/** 主题守卫：文字必须可读，设计系统的几条规矩不许悄悄破掉。
 *
 *  新界面（阶段 2，2026-11）的文字落在光场和半透明玻璃上，对比度要叠着算：
 *  光场在多种窗口尺寸下取最难读的一点，再把玻璃、浅底一层层叠上去，最后才和文字比（见 theme-token-fixture）。
 *  四种主题模式（跟随系统浅/深、强制深、强制浅）各算一遍。文字一律按正文 AA 4.5:1。 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';
import { MODES, themeTokens, themeCss as css, rgba, stack, contrast, worstField, type Region, type Rgba } from './theme-token-fixture';

/** 左栏在左侧 12+240 以内、顶栏以下，而且只在它常驻的窗口里（宽高都不小于 600，见 lib/tier）落在光场上；
 *  更小的窗口里它是不透明的抽屉，归「纸」管。顶栏是最上面 48。
 *  对话和右栏的玻璃会随窗口宽度挪到任何地方，按整窗算。 */
const RAIL: Region = (x, y, w, h) => w >= 600 && h >= 600 && x <= 12 + 240 && y >= 48;
const TOP: Region = (_x, y) => y <= 48;
const ANY: Region = () => true;

/** 面：在哪片光场上（或者不透明的哪个令牌上），往上叠了哪几层（上层在前）。 */
type Surface = { region?: Region; base?: string; layers: string[] };
const SURFACES: Record<string, Surface> = {
  左栏光场: { region: RAIL, layers: [] },
  顶栏光场: { region: TOP, layers: [] },
  左栏选中行: { region: RAIL, layers: ['--c-sel'] },
  对话玻璃: { region: ANY, layers: ['--glass'] },
  对话玻璃上的代码块: { region: ANY, layers: ['--c-chip', '--glass'] },
  对话玻璃上的成功浅底: { region: ANY, layers: ['--c-ok-soft', '--glass'] },
  对话玻璃上的警示浅底: { region: ANY, layers: ['--c-warn-soft', '--glass'] },
  对话玻璃上的错误浅底: { region: ANY, layers: ['--c-err-soft', '--glass'] },
  右栏玻璃: { region: ANY, layers: ['--glass-2'] },
  批准条: { region: ANY, layers: ['--c-strip'] },
  批准条上的命令块: { region: ANY, layers: ['--c-chip', '--c-strip'] },
  输入行: { region: ANY, layers: ['--c-dock'] },
  纸: { base: '--c-bg', layers: [] },
  纸上的填充: { base: '--c-bg', layers: ['--c-bg-2'] },
  纸上的成功浅底: { base: '--c-bg', layers: ['--c-ok-soft'] },
  纸上的警示浅底: { base: '--c-bg', layers: ['--c-warn-soft'] },
  纸上的错误浅底: { base: '--c-bg', layers: ['--c-err-soft'] },
  主按钮: { base: '--c-brand', layers: [] },
  危险按钮: { base: '--c-err', layers: [] },
  信号按钮: { base: '--c-signal', layers: [] },
};

/** 每个面上允许出现的文字色。右栏那层玻璃更淡，弱文字不上去。 */
const TEXT: [string, string[]][] = [
  ['左栏光场', ['--c-ink', '--c-ink-2', '--c-ink-3']],
  ['顶栏光场', ['--c-ink', '--c-ink-2']],
  ['左栏选中行', ['--c-ink', '--c-ink-2']],
  ['对话玻璃', ['--c-ink', '--c-ink-2', '--c-ink-3', '--c-link', '--c-ok', '--c-warn', '--c-err']],
  ['对话玻璃上的代码块', ['--c-ink', '--c-ink-2']],
  ['对话玻璃上的成功浅底', ['--c-ok', '--c-ink']],
  ['对话玻璃上的警示浅底', ['--c-warn', '--c-ink']],
  ['对话玻璃上的错误浅底', ['--c-err', '--c-ink']],
  ['右栏玻璃', ['--c-ink', '--c-ink-2', '--c-ok', '--c-warn', '--c-err']],
  ['批准条', ['--c-ink', '--c-ink-2', '--c-err']],
  ['批准条上的命令块', ['--c-ink']],
  ['输入行', ['--c-ink', '--c-ink-2', '--c-ink-3']],
  ['纸', ['--c-ink', '--c-ink-2', '--c-ink-3', '--c-link', '--c-ok', '--c-warn', '--c-err']],
  ['纸上的填充', ['--c-ink', '--c-ink-2']],
  ['纸上的成功浅底', ['--c-ok']],
  ['纸上的警示浅底', ['--c-warn']],
  ['纸上的错误浅底', ['--c-err']],
  ['主按钮', ['--c-brand-ink']],
  ['危险按钮', ['--c-err-ink']],
  ['信号按钮', ['--c-signal-ink']],
];

for (const mode of MODES) {
  describe(`主题对比度（${mode}）`, () => {
    const t = themeTokens(mode);
    const dark = mode === 'system-dark' || mode === 'forced-dark';
    const backdrop = (s: Surface): Rgba => (s.base ? rgba(t[s.base]) : worstField(t, s.region!, dark));
    for (const [name, inks] of TEXT) {
      const surface = SURFACES[name];
      for (const ink of inks) {
        it(`${ink} 在${name}上 ≥ 4.5:1`, () => {
          const bg = stack(surface.layers.map(l => t[l]), backdrop(surface));
          expect(contrast(rgba(t[ink]), bg)).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
    it('文字三档拉得开：主文字与弱文字的亮度比不小于 1.6', () => {
      const field = worstField(t, ANY, dark);
      const [a, b] = ['--c-ink', '--c-ink-3'].map(k => contrast(rgba(t[k]), field));
      expect(Math.max(a, b) / Math.min(a, b)).toBeGreaterThanOrEqual(1.6);
    });
  });
}

describe('设计系统的规矩（锚意图，不锚具体值）', () => {
  const vueStyles = (): { file: string; css: string }[] => {
    const root = path.resolve(__dirname, '../src/renderer/src');
    const walk = (p: string): string[] => fs.readdirSync(p, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(p, e.name)) : [path.join(p, e.name)]);
    return walk(root).filter(f => f.endsWith('.vue')).flatMap(f => [...fs.readFileSync(f, 'utf8').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(m => ({ file: path.relative(root, f), css: m[1] })));
  };
  it('阴影令牌只有五个，各有用途：浮层、输入区落影、选中行、输入框聚焦、预览里的纸', () => {
    const names = new Set([...css.matchAll(/(--sh-[\w-]+):/g)].map(m => m[1]));
    expect([...names].sort()).toEqual(['--sh-dock', '--sh-focus', '--sh-paper', '--sh-pop', '--sh-sel']);
  });
  it('字号与行高成对：每个排版档都必须同时有 -size 与 -lh，最小一档不小于 12px', () => {
    const sizes = [...css.matchAll(/--t-([\w]+)-size:\s*(\d+)px/g)];
    const lhs = [...css.matchAll(/--t-([\w]+)-lh:/g)].map(m => m[1]).sort();
    expect(sizes.map(m => m[1]).sort()).toEqual(lhs);
    expect(sizes.length).toBeGreaterThanOrEqual(7);
    expect(Math.min(...sizes.map(m => Number(m[2])))).toBeGreaterThanOrEqual(12);
  });
  it('字体只从本地随包取，绝不联网；文件都在；栈里没有 Inter（AionUi 实测：装了它反而显细）', () => {
    // 红线是**不联网取字体**（断网即失效、首屏闪字），随包的本地文件不在此列。
    expect(css).not.toContain('fonts.googleapis');
    expect(css).not.toContain('fonts.gstatic');
    const srcs = [...css.matchAll(/@font-face[^}]*?src:\s*url\(([^)]+)\)/g)].map(m => m[1]);
    expect(srcs.length).toBeGreaterThan(0);
    for (const u of srcs) {
      expect(u).toMatch(/^"\.\.\/assets\/fonts\//);
      expect(fs.existsSync(path.resolve(__dirname, '../src/renderer/src/styles', u.slice(1, -1))), u).toBe(true);
    }
    const stacks = [...css.matchAll(/--f-(?:ui|mono):\s*([^;]+);/g)].map(m => m[1]).join(' ');
    expect(stacks).not.toMatch(/\bInter\b/);
  });
  it('主按钮是深墨色，与主文字同色；余烬橙不当主色用', () => {
    for (const mode of MODES) {
      const t = themeTokens(mode);
      expect(t['--c-brand'], mode).toBe(t['--c-ink']);
      expect(t['--c-signal'], mode).not.toBe(t['--c-brand']);
    }
  });
  it('余烬橙只表示「要你动手」：组件里不直接取信号色，只能用 .sig-dot 与 .f-btn.signal 两个原语', () => {
    const offenders = vueStyles().filter(s => /--c-signal/.test(s.css)).map(s => s.file);
    expect(offenders).toEqual([]);
    postcss.parse(css).walkDecls(d => {
      if (d.prop.startsWith('--') || !/var\(--c-signal/.test(d.value)) return;
      const selector = (d.parent as postcss.Rule).selector;
      for (const sel of selector.split(',')) expect(sel.trim(), selector).toMatch(/^\.(sig-dot|f-btn\.signal)\b/);
    });
  });
  it('磨砂玻璃只在 theme.css 的三个原语里，模糊画在 ::before 上，并带 Safari 的 -webkit- 前缀', () => {
    // 模糊画在宿主上会让宿主成为 fixed 定位元素的包含块，里面的弹层就被困住；画在 ::before 上只多一个层叠上下文。
    postcss.parse(css).walkDecls('backdrop-filter', d => {
      const rule = d.parent as postcss.Rule;
      for (const sel of rule.selector.split(',')) expect(sel.trim(), rule.selector).toMatch(/^\.glass(-2|-dock)?::before$/);
      expect(rule.nodes.some(n => n.type === 'decl' && n.prop === '-webkit-backdrop-filter'), rule.selector).toBe(true);
    });
    expect(vueStyles().filter(s => /backdrop-filter/.test(s.css)).map(s => s.file)).toEqual([]);
  });
  it('边框基线设 transparent（漏写颜色的边框保持隐形，不冒黑线）', () => {
    expect(css).toMatch(/\*::before,\s*\*::after\s*\{[^}]*border-color:\s*transparent/);
  });
});

describe('T6d — 渲染端唯一令牌表与作用域声明', () => {
  // 令牌装配只能整目录静态检查：浏览器接受重复声明并悄悄覆盖，不会报错。
  const root = path.join(path.resolve(__dirname, '..'), 'src/renderer');
  const walk = (p: string): string[] => fs.readdirSync(p, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(p, e.name)) : [path.join(p, e.name)]);
  const declarations: { file: string; scope: string; name: string }[] = [];
  for (const file of walk(root).filter(p => /\.(css|vue)$/.test(p))) {
    const source = fs.readFileSync(file, 'utf8');
    const styles = file.endsWith('.css') ? [source] : [...source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]);
    for (const style of styles) postcss.parse(style, { from: file }).walkDecls(d => {
      if (!d.prop.startsWith('--')) return;
      const scopes: string[] = [];
      for (let p = d.parent; p && p.type !== 'root'; p = p.parent) {
        if (p.type === 'rule') scopes.unshift(p.selector.replace(/\s+/g, ' ').trim());
        else if (p.type === 'atrule') scopes.unshift(`@${p.name} ${p.params.replace(/\s+/g, ' ').trim()}`);
      }
      declarations.push({ file: path.relative(root, file).replace(/\\/g, '/'), scope: scopes.join(' > '), name: d.prop });
    });
  }
  it('只有 theme.css 声明设计令牌，旧文件与第二份令牌表不能回来', () => {
    expect([...new Set(declarations.map(d => d.file))].sort()).toEqual(['src/styles/theme.css']);
    expect(fs.existsSync(path.join(root, 'src/styles/tokens.css'))).toBe(false);
  });
  it('同一变量在同一作用域只声明一次，包括拆开的同名规则', () => {
    const seen = new Set<string>(), duplicates: typeof declarations = [];
    for (const d of declarations) {
      const key = `${d.scope}\n${d.name}`;
      if (seen.has(key)) duplicates.push(d);
      seen.add(key);
    }
    expect(duplicates).toEqual([]);
  });
});

