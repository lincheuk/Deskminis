/** MU2b Task 6：main 侧附件落盘纯函数（src/main/attachments.ts）——node 直测不启动 Electron。
 *  attachmentPath：sessionId UUID 正则校验（minisd 同款）防路径逃逸；
 *  decodeImageDataUrl：data:image/*;base64 解码，坏 dataUrl 拒绝；
 *  图片以外的文件：extFromFileName 取扩展名、attachments:saveFile 原样落盘。 */
import { describe, it, expect } from 'vitest';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { attachmentPath, contentTag, decodeImageDataUrl, extFromDataUrl, extFromFileName, sessionAttachmentPath } from '../src/main/attachments';
import { localAttachmentNameOf, validateAttachmentName } from '../src/shared/attachments';
import { mimeFromPath } from '../src/shared/parts';

const VALID_ID = 'A47184C8-77FA-4D88-9981-6BDE73C87C4E';

describe('MU2b Task 6 main 附件：attachmentPath + decodeImageDataUrl（3 例）', () => {
  it('attachmentPath：合法 UUID → <root>/sessions/<id>/attachments/paste-<ts>.png', () => {
    const p = attachmentPath('/data/root', VALID_ID, 1722440000000);
    expect(p).toBe(join('/data/root', 'sessions', VALID_ID, 'attachments', 'paste-1722440000000.png'));
    // 小写 UUID 同样放行（正则 i 旗标，与 minisd 同款）
    expect(attachmentPath('/r', VALID_ID.toLowerCase(), 1)).toContain('paste-1.png');
  });

  it('attachmentPath：非法 sessionId（路径穿越/非 UUID/空）一律拒绝', () => {
    expect(() => attachmentPath('/r', '../../Windows', 1)).toThrow('非法 sessionId');
    expect(() => attachmentPath('/r', 'not-a-uuid', 1)).toThrow('非法 sessionId');
    expect(() => attachmentPath('/r', '', 1)).toThrow('非法 sessionId');
    expect(() => attachmentPath('/r', VALID_ID + '/../../etc', 1)).toThrow('非法 sessionId');
  });

  it('decodeImageDataUrl：合法 png/jpg 解码出字节；坏 dataUrl 拒绝', () => {
    // 'PNGDATA' 的 base64
    expect(decodeImageDataUrl('data:image/png;base64,UE5HREFUQQ==').toString()).toBe('PNGDATA');
    expect(decodeImageDataUrl('data:image/jpeg;base64,UE5HREFUQQ==').toString()).toBe('PNGDATA');
    // 非 data: 前缀 / 非图片类型 / 空内容 → 拒绝
    expect(() => decodeImageDataUrl('hello world')).toThrow();
    expect(() => decodeImageDataUrl('data:text/html;base64,PGI+')).toThrow();
    expect(() => decodeImageDataUrl('')).toThrow();
  });
});

/** F2a：降采样后 jpeg/webp 导出的字节不能再一律落 .png——mimeFromPath 会把
 *  image/png 报给 provider 而实际字节是 jpeg（Anthropic 对 media_type 与字节
 *  不符会 400）。扩展名必须随 dataUrl 的 mime 走。 */
describe('F2a main 附件：扩展名随导出格式', () => {
  it('extFromDataUrl：四类 mime → png/jpg/gif/webp；未知 mime 拒绝（undefined）', () => {
    expect(extFromDataUrl('data:image/png;base64,UE5H')).toBe('png');
    expect(extFromDataUrl('data:image/jpeg;base64,UE5H')).toBe('jpg');
    expect(extFromDataUrl('data:image/gif;base64,UE5H')).toBe('gif');
    expect(extFromDataUrl('data:image/webp;base64,UE5H')).toBe('webp');
    expect(extFromDataUrl('data:image/bmp;base64,UE5H')).toBeUndefined();
    expect(extFromDataUrl('garbage')).toBeUndefined();
  });

  it('attachmentPath 带 ext：jpeg 导出落 paste-<ts>.jpg；缺省仍 .png（向后兼容）', () => {
    expect(attachmentPath('/r', VALID_ID, 1722440000000, 'jpg'))
      .toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1722440000000.jpg'));
    expect(attachmentPath('/r', VALID_ID, 1)).toContain('paste-1.png');
    // 改锚（申报，文件附件）：以前 ext 只收 png/jpg/gif/webp 四种，'txt' 和空串都抛「非法扩展名」。现在什么文件都能当附件，
    // ext 取自原文件名，没有扩展名的是空串。意图不变——借 ext 逃不出附件桶：只收至多 10 位小写字母数字，分隔符、点、大写一律拒
    expect(attachmentPath('/r', VALID_ID, 1, 'txt')).toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1.txt'));
    expect(attachmentPath('/r', VALID_ID, 1, '', '0a1b2c3d')).toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1-0a1b2c3d'));
    for (const bad of ['../png', 'jpg/../../x', 'a.b', 'tar.gz', 'PNG', 'a b', 'x'.repeat(11), '中', '.', '/', '\\'])
      expect(() => attachmentPath('/r', VALID_ID, 1, bad), bad).toThrow('非法扩展名');
  });

  it('extFromFileName：原文件名最后一个点之后的部分转小写；没有扩展名、带符号或中文、太长的都不带扩展名', () => {
    for (const [name, ext] of [
      ['报告.PDF', 'pdf'], ['a.tar.gz', 'gz'], ['notes.txt', 'txt'], ['数据 2026.xlsx', 'xlsx'], ['x.Mp4', 'mp4'], ['archive.7z', '7z'],
      ['Makefile', ''], ['.gitignore', ''], ['没有扩展名', ''], ['a.', ''], ['a.b c', ''], ['a.文档', ''], [`a.${'x'.repeat(11)}`, ''], ['a.b-c', ''], ['', ''],
      // 路径形态的名字（拖进来的 File.name 不会带目录，这里只确认带了也只看最后一段）
      ['C:\\Users\\x\\a.docx', 'docx'], ['../../etc/passwd', ''], ['a/b.c/d', ''],
    ] as const) {
      expect(extFromFileName(name), name).toBe(ext);
      // 取出来的扩展名一定过得了 attachmentPath 的校验，落盘的名字是附件桶里的一个单层文件名
      const rel = `attachments/${attachmentPath('/r', VALID_ID, 1, extFromFileName(name), '0a1b2c3d').split(/[\\/]/).pop()}`;
      expect(localAttachmentNameOf(rel), name).toBe(rel.slice('attachments/'.length));
    }
  });
});

describe('F11A：来源侧文件名带内容哈希前缀', () => {
  it('带 tag 的名字是 paste-<ts>-<tag>.<ext>；不带时与以前逐字相同', () => {
    expect(attachmentPath('/r', VALID_ID, 1722440000000, 'png', '0a1b2c3d'))
      .toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1722440000000-0a1b2c3d.png'));
    expect(attachmentPath('/r', VALID_ID, 1722440000000, 'jpg', 'ffffffff'))
      .toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1722440000000-ffffffff.jpg'));
    expect(attachmentPath('/r', VALID_ID, 1722440000000, 'png'))
      .toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1722440000000.png'));
    expect(attachmentPath('/r', VALID_ID, 1722440000000, 'png', undefined))
      .toBe(join('/r', 'sessions', VALID_ID, 'attachments', 'paste-1722440000000.png'));
  });

  it('非法 tag 抛错（不是 8 位小写十六进制的一律拒，防借 tag 逃出附件桶）', () => {
    for (const bad of ['', 'ABCDEF12', '1234567', '123456789', '../../ab', 'zzzzzzzz', '0a1b2c3/']) {
      expect(() => attachmentPath('/r', VALID_ID, 1, 'png', bad), bad).toThrow('非法标签');
    }
  });

  it('contentTag 是字节 sha256 的前 8 位；同内容同标签、不同内容不同标签；新旧名字都过附件名校验与 chat.prompt 的白名单', () => {
    const a = Buffer.from('同一份内容'); const b = Buffer.from('另一份内容');
    expect(contentTag(a)).toBe(createHash('sha256').update(a).digest('hex').slice(0, 8));
    expect(contentTag(a)).toBe(contentTag(Buffer.from('同一份内容')));
    expect(contentTag(a)).not.toBe(contentTag(b));
    // 改锚（申报，文件附件）：以前这里抄着 chat.prompt 自己的那条正则；现在 chat.prompt 用的是 localAttachmentNameOf。
    // 图片以外的文件落盘的名字（带扩展名的、不带的）同样两边都过
    for (const name of [`paste-1722440000000-${contentTag(a)}.png`, 'paste-1722440000000.png', `paste-1-${contentTag(b)}.webp`,
      `paste-1722440000000-${contentTag(a)}.pdf`, `paste-1722440000000-${contentTag(b)}`]) {
      expect(validateAttachmentName(name)).toBe(name);
      expect(localAttachmentNameOf(`attachments/${name}`)).toBe(name);
    }
  });
});

/** 变异核对补的一组（work/logs/F11A-mutation.json 的 M70）：上面钉的是两个纯函数；处理体不把标签传给 attachmentPath、
 *  照旧返回 paste-<ts>.<ext>，这些用例与 main-app-dirs-wiring 的守卫全都照样是绿的——名字又回到「不带内容」，
 *  两台设备在同一会话里就能各出一个同名异内容的文件。
 *  main/index.ts 一 import 就要 Electron，没法整个加载；处理体只依赖下面几样东西，按源码取出来、喂真实现真跑。 */
describe('F11A：attachments:save 把内容标签接进落盘的文件名（取出 main/index.ts 的处理体真跑）', () => {
  // typescript 是 export = 形态，tsconfig 没开 esModuleInterop，用 require 取（同 tests/sfc-setup.ts）
  const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');

  /** 按名字取出一个 ipcMain.handle 的处理体，喂真实现。free 是处理体用到的自由标识符；以后多用一个，这里会以 ReferenceError 红，补进来即可。 */
  function loadHandler(channel: string, free: Record<string, unknown>): (...args: unknown[]) => string {
    const main = readFileSync(join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    const anchor = `ipcMain.handle('${channel}',`;
    const at = main.indexOf(anchor);
    expect(at, `main/index.ts 里找不到 ${channel} 处理器`).toBeGreaterThanOrEqual(0);
    // 处理器是第二个实参：从形参表起，到函数体配对的右花括号止
    const open = main.indexOf('{', main.indexOf('=>', at));
    let depth = 1; let i = open + 1;
    for (; i < main.length && depth > 0; i++) {
      if (main[i] === '{') depth++;
      else if (main[i] === '}') depth--;
    }
    const js = ts.transpileModule(`module.exports = ${main.slice(at + anchor.length, i)};`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: { exports: unknown } = { exports: undefined };
    new Function('module', ...Object.keys(free), js)(mod, ...Object.values(free));
    return mod.exports as (...args: unknown[]) => string;
  }
  // 第 2 步起附件落在 agent 根：这里两个根取同一个目录，落盘位置与老布局一致
  const loadSaveHandler = (dataRoot: string): ((e: unknown, sessionId: unknown, dataUrl: unknown) => string) => loadHandler('attachments:save', {
    sessionAttachmentPath, contentTag, decodeImageDataUrl, extFromDataUrl, mkdirSync, writeFileSync, dirname, dirs: { dataRoot, agentRoot: dataRoot },
  });
  const loadSaveFileHandler = (dataRoot: string): ((e: unknown, sessionId: unknown, fileName: unknown, bytes: unknown) => string) => loadHandler('attachments:saveFile', {
    sessionAttachmentPath, contentTag, extFromFileName, mkdirSync, writeFileSync, dirname, basename, dirs: { dataRoot, agentRoot: dataRoot },
  });

  it('返回的相对路径与落盘的文件是同一个名字 paste-<ts>-<字节 sha256 前 8 位>.<ext>，内容就是解码出的字节', () => {
    const root = mkdtempSync(join(tmpdir(), 'f11a-save-'));
    try {
      const save = loadSaveHandler(root);
      const bucket = join(root, 'sessions', VALID_ID, 'attachments');
      const png = Buffer.from('一张图的字节');
      const rel = save(undefined, VALID_ID, `data:image/png;base64,${png.toString('base64')}`);
      const tag = createHash('sha256').update(png).digest('hex').slice(0, 8);
      expect(rel).toMatch(new RegExp(`^attachments/paste-\\d+-${tag}\\.png$`));
      const name = rel.slice('attachments/'.length);
      expect(validateAttachmentName(name)).toBe(name);
      expect(readdirSync(bucket)).toEqual([name]);
      expect(readFileSync(join(bucket, name)).equals(png)).toBe(true);

      // 另一份内容、另一种格式：标签随内容变，扩展名随 dataUrl 的 mime 走
      const jpg = Buffer.from('另一张图的字节');
      const rel2 = save(undefined, VALID_ID, `data:image/jpeg;base64,${jpg.toString('base64')}`);
      const tag2 = createHash('sha256').update(jpg).digest('hex').slice(0, 8);
      expect(tag2).not.toBe(tag);
      expect(rel2).toMatch(new RegExp(`^attachments/paste-\\d+-${tag2}\\.jpg$`));
      expect(readFileSync(join(bucket, rel2.slice('attachments/'.length))).equals(jpg)).toBe(true);
      expect(readdirSync(bucket).sort()).toEqual([name, rel2.slice('attachments/'.length)].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('非法入参照旧拒绝，什么都不落盘', () => {
    const root = mkdtempSync(join(tmpdir(), 'f11a-save-'));
    try {
      const save = loadSaveHandler(root);
      expect(() => save(undefined, 1, 2)).toThrow('非法参数');
      expect(() => save(undefined, '../../Windows', 'data:image/png;base64,UE5H')).toThrow('非法 sessionId');
      expect(() => save(undefined, VALID_ID, 'data:text/html;base64,PGI+')).toThrow('非法图片 dataUrl');
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('attachments:saveFile：任意文件原样落盘，名字 paste-<ts>-<字节 sha256 前 8 位>[.<原扩展名小写>]，原文件名不进磁盘上的名字', () => {
    const root = mkdtempSync(join(tmpdir(), 'file-save-'));
    try {
      const save = loadSaveFileHandler(root);
      const bucket = join(root, 'sessions', VALID_ID, 'attachments');
      // 不是合法 UTF-8 的字节也原样落（不经过任何文本解码）
      const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
      const rel = save(undefined, VALID_ID, '季度 报告 (终稿).PDF', pdf);
      const tag = createHash('sha256').update(pdf).digest('hex').slice(0, 8);
      expect(rel).toMatch(new RegExp(`^attachments/paste-\\d+-${tag}\\.pdf$`));
      const name = rel.slice('attachments/'.length);
      expect(validateAttachmentName(name)).toBe(name);          // 同步的名字规则也过：放得进来的文件都同步得过去
      expect(mimeFromPath(rel)).toBeUndefined();                // 引擎按文件名认它不是图片
      expect(readFileSync(join(bucket, name)).equals(Buffer.from(pdf))).toBe(true);

      // 没有扩展名的：落盘的名字也不带
      const plain = new Uint8Array(Buffer.from('all:\n\techo hi\n'));
      const rel2 = save(undefined, VALID_ID, 'Makefile', plain);
      expect(rel2).toMatch(/^attachments\/paste-\d+-[0-9a-f]{8}$/);
      expect(readFileSync(join(bucket, rel2.slice('attachments/'.length)), 'utf8')).toBe('all:\n\techo hi\n');

      // 空文件也是文件
      const rel3 = save(undefined, VALID_ID, 'empty.txt', new Uint8Array(0));
      expect(readFileSync(join(bucket, rel3.slice('attachments/'.length))).length).toBe(0);
      expect(readdirSync(bucket)).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('attachments:saveFile：非法入参拒绝，什么都不落盘；文件名里的路径只影响扩展名，逃不出附件桶', () => {
    const root = mkdtempSync(join(tmpdir(), 'file-save-'));
    try {
      const save = loadSaveFileHandler(root);
      const bytes = new Uint8Array([1, 2, 3]);
      expect(() => save(undefined, 1, 'a.txt', bytes)).toThrow('非法参数');
      expect(() => save(undefined, VALID_ID, 7, bytes)).toThrow('非法参数');
      expect(() => save(undefined, VALID_ID, 'a.txt', 'AQID')).toThrow('非法参数');
      expect(() => save(undefined, VALID_ID, 'a.txt', [1, 2, 3])).toThrow('非法参数');
      expect(() => save(undefined, '../../Windows', 'a.txt', bytes)).toThrow('非法 sessionId');
      expect(readdirSync(root)).toEqual([]);
      const rel = save(undefined, VALID_ID, '..\\..\\..\\evil/../../x.sh', bytes);
      expect(rel).toMatch(/^attachments\/paste-\d+-[0-9a-f]{8}\.sh$/);
      expect(readdirSync(root)).toEqual(['sessions']);
      expect(readdirSync(join(root, 'sessions', VALID_ID, 'attachments'))).toEqual([rel.slice('attachments/'.length)]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
