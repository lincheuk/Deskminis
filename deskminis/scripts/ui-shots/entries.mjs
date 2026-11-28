// 功能入口清单：把界面模板里所有「用户能触发的东西」列出来（事件绑定与 v-model），
// 可与某个 git 版本对比。换界面风格时用它核对「入口一个没少」。
// 用法：node scripts/ui-shots/entries.mjs                 列出当前清单
//       node scripts/ui-shots/entries.mjs --base=main     只列出相对 main 少了、多了的入口
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const base = (process.argv.find(a => a.startsWith('--base=')) ?? '').slice('--base='.length);
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
const TREE = 'src/renderer/src';

/** 一个模板里的入口：`事件 → 处理表达式`。空白压成一个空格，免得换行缩进被当成差异。 */
function entriesOf(source) {
  const template = /<template>([\s\S]*)<\/template>/.exec(source)?.[1] ?? '';
  const out = [];
  for (const [, name, value] of template.matchAll(/\s(@[\w.:-]+|v-on:[\w.:-]+|v-model(?:[.:][\w.]+)?)="([^"]*)"/g)) {
    out.push(`${name.replace(/^v-on:/, '@')} → ${value.replace(/\s+/g, ' ').trim()}`);
  }
  return out;
}

const now = git(['ls-files', '--cached', '--others', '--exclude-standard', TREE]).split('\n').filter(f => f.endsWith('.vue'));
const current = new Map(now.map(f => [f, entriesOf(readFileSync(join(root, f), 'utf8'))]));

if (!base) {
  for (const [file, list] of current) for (const e of list) console.log(`${file.slice(TREE.length + 1)}: ${e}`);
  console.log(`共 ${[...current.values()].reduce((n, l) => n + l.length, 0)} 个入口，${current.size} 个文件`);
} else {
  // 入口搬到别的组件里不算少：全局按「事件 → 处理表达式」计数对比，再标出它原先在哪个文件
  const prefix = git(['rev-parse', '--show-prefix']).trim();
  const before = new Map();
  for (const f of git(['ls-tree', '-r', '--name-only', base, TREE]).split('\n').filter(f => f.endsWith('.vue'))) {
    before.set(f, entriesOf(git(['show', `${base}:${prefix}${f}`])));
  }
  const tally = (map) => {
    const count = new Map();
    for (const [file, list] of map) for (const e of list) {
      const hit = count.get(e) ?? { n: 0, files: new Set() };
      hit.n += 1; hit.files.add(file.slice(TREE.length + 1));
      count.set(e, hit);
    }
    return count;
  };
  const was = tally(before), is = tally(current);
  const report = (title, from, to) => {
    const lines = [];
    for (const [e, hit] of from) {
      const left = hit.n - (to.get(e)?.n ?? 0);
      if (left > 0) lines.push(`  ${[...hit.files].join('、')}: ${e}${left > 1 ? `（×${left}）` : ''}`);
    }
    console.log(`${title}：${lines.length} 项`);
    for (const l of lines.sort()) console.log(l);
  };
  report(`相对 ${base} 少了的入口`, was, is);
  report(`相对 ${base} 多出的入口`, is, was);
}
