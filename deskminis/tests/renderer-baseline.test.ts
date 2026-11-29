/** 界面的浏览器基线：iOS 17 的 WebView（全平台方案阶段 2 的验收项之一）。
 *
 *  界面以后要跑在手机和平板的浏览器里，最老的是 iPhone / iPad 上 iOS 17 的 Safari 内核。
 *  能降的交给构建：electron.vite.config.ts 的 renderer 目标带上 safari17，新语法降级、补 -webkit- 前缀。
 *  降不下来的（新的 CSS 函数和规则、新的 JS 内置方法）在这里按名字拦下：用了在 iOS 17 上就是静默失效或者直接报错。
 *  云端没有 WebKit 可跑，只能这样静态查。 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const app = path.resolve(__dirname, '..');
const walk = (p: string): string[] => fs.readdirSync(p, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(p, e.name)) : [path.join(p, e.name)]);
const rel = (f: string) => path.relative(app, f).replace(/\\/g, '/');

/** iOS 17.0 不支持、构建也降不下来的 CSS。 */
const CSS_AFTER_17: [RegExp, string][] = [
  [/light-dark\(/, 'light-dark()（Safari 17.5）'],
  [/@starting-style/, '@starting-style（Safari 17.5）'],
  [/\banchor-name\b|\bposition-anchor\b|\bposition-area\b|\banchor\(/, '锚点定位（Safari 26）'],
  [/\bfield-sizing\b/, 'field-sizing（Safari 26）'],
  [/\btext-box(-trim|-edge)?\s*:/, 'text-box（Safari 18.2）'],
  [/@view-transition|view-transition-name/, '跨页 View Transitions（Safari 18.2）'],
  [/@scope\b/, '@scope（Safari 17.4）'],
  [/\btext-wrap(-style)?\s*:\s*(pretty|balance)/, 'text-wrap: balance / pretty（Safari 17.5 起）'],
  [/\binterpolate-size\b|calc-size\(/, 'interpolate-size（未支持）'],
  [/\bcontent-visibility\b/, 'content-visibility（Safari 18）'],
  [/@container\s+style\(/, '容器样式查询（Safari 18）'],
];
/** iOS 17.0 没有的 JS 内置方法。 */
const JS_AFTER_17: [RegExp, string][] = [
  [/Promise\.withResolvers\b/, 'Promise.withResolvers（Safari 17.4）'],
  [/\b(Object|Map)\.groupBy\b/, 'Object/Map.groupBy（Safari 17.4）'],
  [/Promise\.try\b/, 'Promise.try（Safari 18.2）'],
  [/URL\.parse\(/, 'URL.parse（Safari 18）'],
  [/Iterator\.from\b|\.values\(\)\.(map|filter|take|drop|flatMap|toArray)\(/, '迭代器辅助方法（Safari 18.4）'],
  [/RegExp\.escape\b/, 'RegExp.escape（Safari 18.2）'],
];

describe('界面基线：iOS 17 的 WebView', () => {
  it('renderer 的构建目标包含 safari17', () => {
    const config = fs.readFileSync(path.join(app, 'electron.vite.config.ts'), 'utf8');
    const renderer = config.slice(config.indexOf('renderer:'));
    expect(renderer).toMatch(/build:\s*\{[^}]*target:\s*\[[^\]]*'safari17'/);
  });

  const files = walk(path.join(app, 'src/renderer/src')).concat(walk(path.join(app, 'src/shared')));
  it('样式里不用 iOS 17 不支持、构建也降不下来的 CSS', () => {
    const hits: string[] = [];
    for (const f of files.filter(f => /\.(css|vue)$/.test(f))) {
      const source = fs.readFileSync(f, 'utf8');
      const styles = f.endsWith('.css') ? source : [...source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n');
      const code = styles.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [re, what] of CSS_AFTER_17) if (re.test(code)) hits.push(`${rel(f)}: ${what}`);
    }
    expect(hits).toEqual([]);
  });
  it('脚本里不用 iOS 17 没有的内置方法', () => {
    const hits: string[] = [];
    for (const f of files.filter(f => /\.(ts|vue)$/.test(f))) {
      const source = fs.readFileSync(f, 'utf8');
      const script = (f.endsWith('.vue') ? [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n') : source)
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      for (const [re, what] of JS_AFTER_17) if (re.test(script)) hits.push(`${rel(f)}: ${what}`);
    }
    expect(hits).toEqual([]);
  });
});
