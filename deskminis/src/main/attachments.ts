/** 附件落盘纯函数（MU2b Task 6，main 侧 attachments:save handler 的可测核）。
 *  与 Electron 解耦，node 直测（tests/main-attachments.test.ts）。 */
import { basename, extname, join } from 'node:path';
import { sessionBucketDir } from '../minisd/paths';
import { createHash } from 'node:crypto';

/** 与 minisd/index.ts SESSION_ID_RE 同款：sessionId 拼进文件系统路径前必须限死 UUID 形态，
 *  否则 '../../Windows' 这类值会逃出数据根，在宿主任意目录落文件。 */
const SESSION_ID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** 附件落盘绝对路径：<root>/sessions/<id>/attachments/paste-<ts>.<ext>（与 minisd paths.sessionBucket 同构）。
 *  F2a：图片的 ext 随降采样导出格式走（extFromDataUrl 给的 png/jpg/gif/webp）——jpeg 导出的字节落 .png 的话，
 *  mimeFromPath 会把 image/png 报给 provider 而实际字节是 jpeg，Anthropic 对 media_type
 *  与字节不符直接 400。缺省 png（旧调用/非降采样路径向后兼容）。
 *  别的文件的 ext 取自原文件名（extFromFileName），没有扩展名的是空串。这里只管它拼进文件名之后逃不出附件桶：
 *  至多 10 位小写字母数字，分隔符与点都进不来。 */
const EXT_RE = /^[a-z0-9]{0,10}$/;

/** F11A：文件名里的内容标签——内容 sha256 的前 8 位十六进制。 */
const TAG_RE = /^[0-9a-f]{8}$/;

/** tag（F11A，可选）：传了文件名就是 paste-<ts>-<tag>.<ext>，不传时与以前逐字相同。
 *  附件同步按（会话，文件名）认身份：名字带内容哈希之后，两台设备在同一会话里撞出同名文件就意味着同一毫秒且哈希前 32 位相同，
 *  良性情况下就是同一份内容。旧名字 paste-<ts>.<ext> 继续有效，不改名。 */
export function attachmentPath(root: string, sessionId: string, ts: number, ext: string = 'png', tag?: string): string {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('非法 sessionId');
  if (!EXT_RE.test(ext)) throw new Error('非法扩展名');
  if (tag !== undefined && !TAG_RE.test(tag)) throw new Error('非法标签');
  const name = `paste-${ts}${tag === undefined ? '' : `-${tag}`}${ext === '' ? '' : `.${ext}`}`;
  return join(root, 'sessions', sessionId, 'attachments', name);
}

/** 执行隔离第 2 步：附件桶在 agent 根里（迁移没搬成的会话暂时还在数据根里，规则同 minisd 的 paths.sessionBucketDir）。
 *  校验与文件名同 attachmentPath，只换目录。 */
export function sessionAttachmentPath(dirs: { dataRoot: string; agentRoot: string }, sessionId: string, ts: number, ext: string = 'png', tag?: string): string {
  const name = basename(attachmentPath(dirs.dataRoot, sessionId, ts, ext, tag));
  return join(sessionBucketDir(dirs.dataRoot, dirs.agentRoot, sessionId, 'attachments'), name);
}

/** 原文件名 → 落盘的扩展名：最后一个点之后的部分转小写。不是 1–10 位字母数字的（中文、带符号、太长）和没有扩展名的
 *  （Makefile、.gitignore）一律不带扩展名落盘——原文件名另随消息走，模型和界面按它称呼这个文件。 */
export function extFromFileName(fileName: string): string {
  const ext = extname(fileName).slice(1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

/** 内容标签：字节 sha256 的前 8 位十六进制。 */
export function contentTag(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 8);
}

/** dataUrl 的 mime → 落盘扩展名（jpeg/jpg 归一为 jpg）；非四类图片 mime 返回 undefined
 *  （decodeImageDataUrl 会随后拒绝，此处不另起第二套校验）。 */
export function extFromDataUrl(dataUrl: string): string | undefined {
  const m = /^data:image\/(png|jpe?g|gif|webp);base64,/.exec(dataUrl);
  if (!m) return undefined;
  return m[1].startsWith('jp') ? 'jpg' : m[1];
}

/** data:image/*;base64 解码为字节；非图片 dataUrl、坏 base64（解出空内容）一律拒绝。 */
export function decodeImageDataUrl(dataUrl: string): Buffer {
  const m = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new Error('非法图片 dataUrl');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length === 0) throw new Error('非法图片 dataUrl');
  return buf;
}
