import type { ContentPart } from './types';

export function serializeParts(parts: ContentPart[]): string {
  return JSON.stringify(parts);
}

export function parseParts(json: string): ContentPart[] {
  const arr = JSON.parse(json);
  if (!Array.isArray(arr)) throw new Error('parts_json 不是数组');
  for (const p of arr) {
    if (typeof p !== 'object' || p === null || typeof (p as { type?: unknown }).type !== 'string' || !('value' in p)) {
      throw new Error('非法 ContentPart: ' + JSON.stringify(p));
    }
  }
  return arr as ContentPart[];
}

/** 附件路径 → mimeType（png/jpg/jpeg/gif/webp 四类映射；未知扩展名返回 undefined）。
 *  后端 chat.prompt 落 mediaRef part 与前端乐观消息同构渲染共用这一份——
 *  各写一份必然漂移，chip 显示与请求编码的 media_type 会渐渐对不上。 */
export function mimeFromPath(p: string): string | undefined {
  const ext = /[.]([a-z0-9]+)$/i.exec(p)?.[1]?.toLowerCase();
  switch (ext) {
    case 'png': return 'image/png';
    case 'jpg': case 'jpeg': return 'image/jpeg';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    default: return undefined;
  }
}

/** 能当图片块发给模型的四种类型。判「是不是图片」一律用它，不看 image/ 前缀：svg、bmp、heic 也是 image/*，
 *  但发不成图片块，只能和别的文件一样按路径交给模型自己读。按文件名判时用 mimeFromPath(名字) !== undefined，是同一条线。 */
export function isImageMime(mime: unknown): boolean {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp';
}

/** 图片以外的文件附件：一枚 mediaRef，类型不是那四种图片。mimeType 缺了（同步来的坏数据）也算文件——宁可指路，不当图片发。 */
export function isFileRef(p: ContentPart): boolean {
  return p.type === 'mediaRef' && !isImageMime((p.value as { mimeType?: unknown }).mimeType);
}
