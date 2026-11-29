/** 按真实 CSS 级联取四种主题的令牌值，并在光场上算对比度：tests/theme-contrast 用。
 *
 *  新界面（阶段 2）的文字很少落在实色上：左栏和顶栏直接落在光场上，对话落在半透明玻璃上，
 *  玻璃底下又是一片渐变。只拿令牌两两比是骗自己，所以这里把光场按 theme.css 里的 --field
 *  在多种窗口尺寸下逐点算出来，取最难读的那一点，再把玻璃、浅底一层层叠上去，最后才和文字比。
 *  模糊会把底下的颜色抹匀，取单点最坏值只会更严，不会放过。 */
import fs from 'node:fs';
import path from 'node:path';
import postcss from 'postcss';

export const rendererRoot = path.resolve(__dirname, '../src/renderer/src');
export const themeCss = fs.readFileSync(path.join(rendererRoot, 'styles/theme.css'), 'utf8');
export const MODES = ['system-light', 'system-dark', 'forced-dark', 'forced-light'] as const;
export type Mode = typeof MODES[number];

/** 与明暗无关的作用域：触屏加大命中区、降低透明度、按窗口分档的留白。取令牌时跳过，
 *  其余没见过的作用域一律报错，免得新加的主题块悄悄绕过对比度检查。 */
const OTHER_MEDIA = ['(pointer: coarse)', '(prefers-reduced-transparency: reduce)'];
const OTHER_SELECTOR = /^(\[data-tier="\w+"\]|\.pad-tight)$/;

export function themeTokens(mode: Mode): Record<string, string> {
  const systemDark = mode === 'system-dark' || mode === 'forced-light';
  const forced = mode === 'forced-dark' ? 'dark' : mode === 'forced-light' ? 'light' : null;
  const result: Record<string, string> = {}, priority: Record<string, number> = {};
  postcss.parse(themeCss).walkRules(rule => {
    const declarations = rule.nodes.filter(n => n.type === 'decl' && n.prop.startsWith('--'));
    if (!declarations.length) return;
    for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
      if (p.type !== 'atrule' || p.name !== 'media') throw new Error('未处理的令牌作用域');
      if (OTHER_MEDIA.includes(p.params)) return;
      if (p.params !== '(prefers-color-scheme: dark)') throw new Error(`未处理的令牌作用域 @media ${p.params}`);
      if (!systemDark) return;
    }
    if (OTHER_SELECTOR.test(rule.selector)) return;
    let matches = false, specificity = 0;
    switch (rule.selector) {
      case ':root': matches = true; specificity = 1; break;
      case ':root[data-theme="dark"]': matches = forced === 'dark'; specificity = 2; break;
      case ':root[data-theme="light"]': matches = forced === 'light'; specificity = 2; break;
      case ':root:not([data-theme="light"])': matches = forced !== 'light'; specificity = 2; break;
      default: throw new Error(`未处理的令牌选择器 ${rule.selector}`);
    }
    if (matches) for (const d of declarations) if (d.type === 'decl' && specificity >= (priority[d.prop] ?? 0)) {
      result[d.prop] = d.value; priority[d.prop] = specificity;
    }
  });
  const resolve = (name: string, chain: string[] = []): string => {
    if (chain.includes(name) || result[name] === undefined) throw new Error(`无法解析令牌 ${name}`);
    return result[name].replace(/var\((--[\w-]+)\)/g, (_, key) => resolve(key, [...chain, name]));
  };
  return Object.fromEntries(Object.keys(result).map(name => [name, resolve(name)]));
}

/** 显示 sRGB 0..1 加不透明度。 */
export type Rgba = [number, number, number, number];
export function rgba(value: string): Rgba {
  const v = value.trim();
  if (/^#[\da-f]{6}$/i.test(v)) {
    const n = parseInt(v.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(v);
  if (!m) throw new Error(`不认识的颜色 ${value}`);
  const [r, g, b, a = 1] = m[1].split(',').map(Number);
  return [r / 255, g / 255, b / 255, a];
}
const over = (a: Rgba, b: Rgba): Rgba => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3])).concat(1) as Rgba;
const decode = (c: number) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
export const luminance = (c: Rgba) => .2126 * decode(c[0]) + .7152 * decode(c[1]) + .0722 * decode(c[2]);
export function contrast(fg: Rgba, bg: Rgba): number {
  const f = over(fg, bg), a = luminance(f), b = luminance(bg);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}
/** 一层层叠到底色上（底色在最后一个）。 */
export function stack(layers: string[], base: Rgba): Rgba {
  return layers.reduceRight((under, layer) => over(rgba(layer), under), base);
}

/* ---- 光场 ---- */
type Stop = [Rgba, number];
type Layer = { kind: 'radial'; rx: number; ry: number; cx: number; cy: number; stops: Stop[] } | { kind: 'linear'; deg: number; stops: Stop[] };

function topLevelSplit(v: string): string[] {
  const out: string[] = []; let depth = 0, cur = '';
  for (const ch of v) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  return [...out, cur.trim()];
}
const stopsOf = (s: string): Stop[] => [...s.matchAll(/(rgba?\([^)]+\)|#[\da-f]{6})\s+([\d.]+)%/gi)].map(m => [rgba(m[1]), Number(m[2]) / 100]);

/** 只认 theme.css 里光场的写法：径向（vmax 半径、百分比圆心）叠在一层线性渐变上。写法变了就报错，别默默算错。 */
export function parseField(value: string): Layer[] {
  return topLevelSplit(value).map(part => {
    const r = /^radial-gradient\(([\d.]+)vmax ([\d.]+)vmax at ([\d.-]+)% ([\d.-]+)%,([\s\S]*)\)$/.exec(part);
    if (r) return { kind: 'radial', rx: +r[1], ry: +r[2], cx: +r[3], cy: +r[4], stops: stopsOf(r[5]) } as Layer;
    const l = /^linear-gradient\(([\d.]+)deg,([\s\S]*)\)$/.exec(part);
    if (l) return { kind: 'linear', deg: +l[1], stops: stopsOf(l[2]) } as Layer;
    throw new Error(`光场里有不认识的一层：${part.slice(0, 60)}`);
  });
}
/** 渐变插值按浏览器的做法在预乘不透明度的空间里进行。 */
function at(stops: Stop[], t: number): Rgba {
  if (t <= stops[0][1]) return stops[0][0];
  for (let i = 1; i < stops.length; i++) {
    const [c0, p0] = stops[i - 1], [c1, p1] = stops[i];
    if (t > p1) continue;
    const f = (t - p0) / (p1 - p0), a = c0[3] + (c1[3] - c0[3]) * f;
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map(k => (c0[k] * c0[3] + (c1[k] * c1[3] - c0[k] * c0[3]) * f) / a).concat(a) as Rgba;
  }
  return stops[stops.length - 1][0];
}
export function fieldAt(layers: Layer[], x: number, y: number, w: number, h: number): Rgba {
  const vmax = Math.max(w, h) / 100;
  let out: Rgba = [0, 0, 0, 1];
  for (const layer of [...layers].reverse()) {
    if (layer.kind === 'linear') {
      const a = layer.deg * Math.PI / 180, dx = Math.sin(a), dy = -Math.cos(a);
      out = at(layer.stops, ((x - w / 2) * dx + (y - h / 2) * dy) / (Math.abs(w * dx) + Math.abs(h * dy)) + .5);
    } else {
      const t = Math.hypot((x - layer.cx / 100 * w) / (layer.rx * vmax), (y - layer.cy / 100 * h) / (layer.ry * vmax));
      out = over(at(layer.stops, Math.min(t, 1)), out);
    }
  }
  return out;
}

/** 窗口尺寸：手机竖屏到 2K 桌面，含竖着放的平板。光斑的位置和半径都跟着窗口走。 */
export const WINDOW_SIZES: [number, number][] = [
  [360, 780], [600, 600], [600, 960], [720, 1024], [840, 900], [1024, 768],
  [1280, 800], [1440, 900], [1920, 1080], [2560, 1440], [1200, 1920],
];
export type Region = (x: number, y: number, w: number, h: number) => boolean;
/** 区域内光场最难读的一点：浅色主题的字是深色，取光场最暗处；深色主题的字是浅色，取最亮处。 */
export function worstField(tokens: Record<string, string>, region: Region, dark: boolean): Rgba {
  const layers = parseField(tokens['--field']);
  let worst: Rgba | null = null;
  for (const [w, h] of WINDOW_SIZES) for (let i = 0; i <= 40; i++) for (let j = 0; j <= 40; j++) {
    const x = w * i / 40, y = h * j / 40;
    if (!region(x, y, w, h)) continue;
    const c = fieldAt(layers, x, y, w, h);
    if (!worst || (dark ? luminance(c) > luminance(worst) : luminance(c) < luminance(worst))) worst = c;
  }
  if (!worst) throw new Error('区域里没有取到点');
  return worst;
}
