/**
 * ACP 提示词构造：媒体附件映射（图片 / PDF 音视频 / <= 1 MiB UTF-8 文本 / 路径指引）
 * 与跨会话历史回灌前缀（~16k token 预算）。
 */
import { readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACP_HISTORY_MAX_TOKENS, ACP_TEXT_RESOURCE_MAX_BYTES } from '../../shared/antigravity';
import { isImageMime, mimeFromPath } from '../../shared/parts';
import { estimateTextTokens } from '../../shared/token-estimate';
import type { AgentMessage } from '../../shared/types';
import { localAttachmentNameOf } from '../../shared/attachments';
import type { AcpContentBlock } from './protocol-types';

const EXTRA_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.xml': 'text/xml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.vue': 'text/plain',
  '.py': 'text/x-python',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.h': 'text/plain',
  '.cpp': 'text/plain',
  '.hpp': 'text/plain',
  '.cs': 'text/plain',
  '.sh': 'text/x-shellscript',
  '.ps1': 'text/plain',
  '.sql': 'text/plain',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.ini': 'text/plain',
  '.cfg': 'text/plain',
  '.env': 'text/plain',
};

/** 转为标准 RFC 8089 `file://` URI（Windows 下为 `file:///C:/...`）。 */
export function toFileUri(absPath: string): string {
  return pathToFileURL(resolve(absPath)).href;
}

function detectAttachmentMime(filePath: string): string {
  const img = mimeFromPath(filePath);
  if (img) return img;
  const ext = extname(filePath).toLowerCase();
  return EXTRA_MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function tryDecodeUtf8Text(buf: Buffer): string | undefined {
  if (isBinaryBuffer(buf)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return undefined;
  }
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildAcpPromptBlocks(opts: {
  text: string;
  historyPrefix?: string;
  attachmentsDir: string;
  attachments: readonly string[];
  attachmentNames?: Record<string, string>;
}): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  if (opts.historyPrefix && opts.historyPrefix.trim() !== '') {
    blocks.push({ type: 'text', text: opts.historyPrefix });
  }
  if (opts.text.trim() !== '') {
    blocks.push({ type: 'text', text: opts.text });
  }

  for (const rel of opts.attachments) {
    const absPath = resolve(join(opts.attachmentsDir, basename(rel)));
    const displayName = opts.attachmentNames?.[rel] ?? localAttachmentNameOf(rel) ?? basename(rel);
    const mime = detectAttachmentMime(rel);
    let buf: Buffer;
    try {
      buf = readFileSync(absPath);
    } catch {
      blocks.push({
        type: 'text',
        text: `[用户附加了文件：${displayName}，路径 ${absPath}（本地读取失败，请按需检查该路径）]`,
      });
      continue;
    }

    const uri = toFileUri(absPath);
    if (isImageMime(mime)) {
      blocks.push({
        type: 'image',
        mimeType: mime,
        data: buf.toString('base64'),
        uri,
      });
      continue;
    }

    if (mime === 'application/pdf' || mime.startsWith('audio/') || mime.startsWith('video/')) {
      blocks.push({
        type: 'resource',
        resource: {
          uri,
          mimeType: mime,
          blob: buf.toString('base64'),
        },
      });
      continue;
    }

    if (buf.byteLength <= ACP_TEXT_RESOURCE_MAX_BYTES) {
      const textContent = tryDecodeUtf8Text(buf);
      if (textContent !== undefined) {
        const resourceMime = mime === 'application/octet-stream' ? 'text/plain' : mime;
        blocks.push({
          type: 'resource',
          resource: {
            uri,
            mimeType: resourceMime,
            text: textContent,
          },
        });
        continue;
      }
    }

    // 超出 1 MiB 的文本或未知二进制文件：按 loop.ts pointToFileAttachments 同口径附路径指引
    blocks.push({
      type: 'text',
      text: `[用户附加了文件：${displayName}（${mime}，${humanSize(buf.byteLength)}），本地路径为 ${absPath}；请按需直接读取处理。]`,
    });
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: opts.text || '（请查看附件）' });
  }
  return blocks;
}

function summarizeMessageForHistory(msg: AgentMessage): string {
  const roleLabel = msg.role === 'user' ? '用户' : '助手';
  const lines: string[] = [];
  for (const part of msg.parts) {
    const val = part.value;
    if (part.type === 'text' && typeof val === 'string' && val.trim()) {
      lines.push(val.trim());
    } else if (part.type === 'mediaRef' && val !== null && typeof val === 'object') {
      const mr = val as { originalFileName?: unknown; relativePath?: unknown; mimeType?: unknown };
      const rel = typeof mr.relativePath === 'string' ? mr.relativePath : '';
      const orig = typeof mr.originalFileName === 'string' ? mr.originalFileName : '';
      const name = orig || basename(rel);
      const mime = typeof mr.mimeType === 'string' ? mr.mimeType : 'application/octet-stream';
      lines.push(`[附件：${name} (${mime})]`);
    } else if (part.type === 'toolUse' && val !== null && typeof val === 'object') {
      const tu = val as { name?: unknown; input?: unknown };
      const toolName = typeof tu.name === 'string' ? tu.name : 'tool';
      const input = typeof tu.input === 'string' ? tu.input : '';
      const inputSnippet = input.length > 300 ? `${input.slice(0, 300)}…` : input;
      lines.push(`[调用工具 ${toolName}] ${inputSnippet}`);
    } else if (part.type === 'toolResult' && val !== null && typeof val === 'object') {
      const tr = val as { output?: unknown; status?: unknown; success?: unknown };
      const raw = typeof tr.output === 'string' ? tr.output : '';
      const snippet = raw.length > 500 ? `${raw.slice(0, 500)}…(已截断)` : raw;
      const st = typeof tr.status === 'string' ? tr.status : (tr.success === false ? 'failed' : 'success');
      lines.push(`[工具结果 (${st})] ${snippet}`);
    }
  }
  if (lines.length === 0) return '';
  return `${roleLabel}：\n${lines.join('\n')}`;
}

/**
 * 把 Deskminis 本地有效历史裁剪到 ~16k token 预算，供新建/重开 Antigravity 会话时从上下文接上。
 * 只拼客观对话流水，绝不伪造高权限系统指令。
 */
export function buildHistoryPrefix(
  historyBeforeCurrentUser: readonly AgentMessage[],
  maxTokens: number = ACP_HISTORY_MAX_TOKENS,
): string | undefined {
  if (historyBeforeCurrentUser.length === 0) return undefined;
  const header = '[以下是 Deskminis 此前在本会话里保存的最近对话记录，仅作为上下文背景接续：]';
  const footer = '[以上为历史记录。请直接回答下面用户的最新一条消息。]';
  let usedTokens = estimateTextTokens(header) + estimateTextTokens(footer) + 16;

  const picked: string[] = [];
  for (let i = historyBeforeCurrentUser.length - 1; i >= 0; i--) {
    const formatted = summarizeMessageForHistory(historyBeforeCurrentUser[i]);
    if (!formatted) continue;
    const cost = estimateTextTokens(formatted) + 4;
    if (picked.length > 0 && usedTokens + cost > maxTokens) break;
    if (picked.length === 0 && cost > maxTokens) {
      // 单条过长时截取前面主要内容，尽量保留用户/工具标识与开头关键语境
      const approxChars = Math.max(200, Math.floor((maxTokens - usedTokens) * 2));
      picked.push(`${formatted.slice(0, approxChars)}…(超长已截断)`);
      break;
    }
    picked.push(formatted);
    usedTokens += cost;
  }

  if (picked.length === 0) return undefined;
  picked.reverse();
  return `${header}\n\n${picked.join('\n\n---\n\n')}\n\n${footer}`;
}
