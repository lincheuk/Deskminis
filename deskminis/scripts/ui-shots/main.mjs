// 截图矩阵：宽度 × 明暗 × 画面，一次出齐（方案「界面适配 · 验收办法」）。
// 用法：npm run shots                     全部（会先构建）
//       npm run shots -- --only=批准中 --widths=360,1440 --themes=light
//       其余参数：--out=输出目录  --scale=2（给人看的清晰度）  --renderer=另一份构建出的界面目录
//       --click=".smore;;.cap"  截图前依次点这些选择器命中的第一个元素（看菜单、展开态用）
// 跑在 Electron 里而不是另装浏览器：仓库已有 Electron，不用加依赖；在 Windows 上跑出来的就是真机字体。
import { app, BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SESSION, startEngine } from './engine.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => (process.argv.find(a => a.startsWith(`--${name}=`)) ?? `--${name}=${fallback}`).slice(name.length + 3);

/** 宽度与配套的高度：窄的按手机竖屏，宽的按桌面窗口。 */
const SIZES = { 360: 780, 412: 915, 600: 960, 720: 1024, 840: 900, 1024: 768, 1280: 800, 1440: 900 };
/** 画面：engine = 假引擎摆哪种状态；session = 打开哪个会话；nav = 点左栏哪一项；
 *  send = 在输入框里发这句话（本窗口发起回合，走普通模式而不是重连接上的尾巴模式）；
 *  last = 截图前点一下命中这个选择器的最后一个元素（对话里最后一行子代理，就是还在做的那个）。 */
const SCENES = {
  主窗口: { engine: 'idle', session: SESSION },
  批准中: { engine: 'approve', session: SESSION },
  // 回合在等一个还在做的子代理，面板开着
  子代理: { engine: 'agent', session: SESSION, last: '.convo .agent-row' },
  // 那个子代理要批准：宽、超宽档面板开着、状态行说批准条在对话里；中、窄档点开后自动切回对话
  子代理批准: { engine: 'agent-approve', session: SESSION, last: '.convo .agent-row' },
  // 本窗口发起的回合里派出一个子代理：委派那一行由 toolStart 建的卡画出（LiveTurn），面板不开，看行在实时回合里的摆法
  子代理实时: { engine: 'agent-live', session: SESSION, send: '重启之前，先确认这一周是不是每次都是同一个原因' },
  设置: { engine: 'idle', nav: '设置' },
  新会话: { engine: 'idle' },
  长对话: { engine: 'idle', session: 'sess-invoice' },
  搜索会话: { engine: 'idle', nav: '搜索会话' },
  定时任务: { engine: 'idle', nav: '定时任务' },
  助手: { engine: 'idle', nav: '助手' },
  扩展市场: { engine: 'idle', nav: '扩展市场' },
  设备: { engine: 'idle', nav: '设备' },
};
/** 方案要求每次都出的三个画面；其余的用 --only 点名。 */
const DEFAULT_SCENES = ['主窗口', '批准中', '设置'];

const only = arg('only', DEFAULT_SCENES.join(',')).split(',');
const widths = arg('widths', Object.keys(SIZES).join(',')).split(',').map(Number);
const themes = arg('themes', 'light,dark').split(',');
const outDir = resolve(arg('out', join(here, '../../out/ui-shots')));
/** 截图里一个 CSS 像素占几个设备像素。给人看的用 2，只是自己核对用 1。 */
const scale = Number(arg('scale', '1'));
/** 构建出的界面在哪。默认是 electron-vite build 的产物；并行改界面时各自构建到别处再指过来。 */
const page = join(resolve(arg('renderer', join(here, '../../out/renderer'))), 'index.html');

app.commandLine.appendSwitch('force-device-scale-factor', String(scale));
app.commandLine.appendSwitch('disable-gpu-vsync');

/** 截图前要依次点开的元素（CSS 选择器，用 ;; 隔开）。 */
const clicks = arg('click', '').split(';;').filter(Boolean);

const sleep = ms => new Promise(r => setTimeout(r, ms));

app.whenReady().then(async () => {
  let scene = 'idle';
  const engine = await startEngine({ scene: () => scene });
  const win = new BrowserWindow({
    // 窗口要真的显示出来、并关掉后台节流：隐藏窗口的 capturePage 偶尔会拿到上一帧（空白页、点击前的状态）
    show: true, frame: false, width: 1440, height: 900, useContentSize: true,
    webPreferences: { preload: join(here, 'preload.cjs'), additionalArguments: [`--shots-port=${engine.port}`], backgroundThrottling: false },
  });
  const errors = [];
  win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
  const js = code => win.webContents.executeJavaScript(code, true);
  mkdirSync(outDir, { recursive: true });

  for (const name of only) {
    const sc = SCENES[name];
    if (!sc) { console.error(`没有这个画面：${name}（可选：${Object.keys(SCENES).join('、')}）`); continue; }
    for (const theme of themes) {
      for (const w of widths) {
        const h = SIZES[w] ?? 900;
        scene = sc.engine;
        win.setContentSize(w, h);
        await win.loadFile(page);
        // 主题与「重载后回到原会话」都读本机存储：写好再载一遍，走的就是真实的启动路径
        await js(`localStorage.setItem('deskminis.theme', ${JSON.stringify(theme)});`
          + (sc.session ? `sessionStorage.setItem('deskminis.activeSession', ${JSON.stringify(sc.session)});` : `sessionStorage.removeItem('deskminis.activeSession');`));
        await win.loadFile(page);
        // 等界面从引擎取完数据（左栏出现会话行）、字体就位，再多等一拍让布局和过渡落定
        await js(`new Promise(done => { const t0 = Date.now(); (function poll() {
          if (document.querySelector('nav button[aria-current], nav .srow') || Date.now() - t0 > 5000) document.fonts.ready.then(() => done(true)); else setTimeout(poll, 50);
        })(); })`);
        await sleep(600);
        if (sc.nav) {
          await js(`(() => { const b = [...document.querySelectorAll('nav button')].find(x => x.textContent.trim().startsWith(${JSON.stringify(sc.nav)})); if (b) b.click(); return !!b; })()`);
          await sleep(400);
        }
        if (sc.send) {
          // 照用户的做法：往输入框里填字（v-model 听 input 事件），等发送键亮起再点
          if (!await js(`(() => { const t = document.querySelector('.dockbox textarea'); if (!t) return false; t.value = ${JSON.stringify(sc.send)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`)) console.error('没有找到输入框');
          await sleep(200);
          if (!await js(`(() => { const b = document.querySelector('.dockbox button.go:not([disabled])'); if (b) b.click(); return !!b; })()`)) console.error('发送键没有亮起');
          await sleep(800);
        }
        if (sc.last) {
          if (!await js(`(() => { const all = document.querySelectorAll(${JSON.stringify(sc.last)}); const el = all[all.length - 1]; if (el) el.click(); return !!el; })()`)) console.error(`没有找到要点的元素：${sc.last}`);
          await sleep(500);
        }
        for (const selector of clicks) {
          if (!await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.click(); return !!el; })()`)) console.error(`没有找到要点的元素：${selector}`);
          await sleep(300);
        }
        // 等两帧让最后的改动画出来，再停一会儿等过渡落定
        await js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))');
        await sleep(1200);
        const file = join(outDir, `${name}-${theme === 'dark' ? '深色' : '浅色'}-${w}.png`);
        writeFileSync(file, (await win.webContents.capturePage()).toPNG());
        console.log(file);
      }
    }
  }
  const unknown = engine.unknown();
  if (unknown.length) console.log('假引擎没有准备数据的方法：' + unknown.join('、'));
  if (errors.length) console.log('页面报错：\n' + [...new Set(errors)].join('\n'));
  await engine.close();
  app.exit(0);
});
