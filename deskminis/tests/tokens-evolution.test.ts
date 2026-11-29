/** 组件的令牌纪律：事件条的语调走语义令牌，Markdown 的字号全部令牌化。
 *
 *  改锚（申报，阶段 2 新界面，2026-11）：本文件原来还有一例「AionUi 保留值与参考文件对应原始值相同」，
 *  守的是 theme.css 里 --bg / --label / --link 等九个令牌逐值等于 docs/specs/2026-08-20-aionui-tokens-reference.css。
 *  新界面整表换成自己的取值，这九个令牌连同它们服务的旧 Markdown 配色一起退场（组件已改用 --c-* 令牌），
 *  那一例随之退场。参考文件仍在仓库里，出处登记在 THIRD-PARTY-NOTICES.md 第 2 节。 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const R = (p: string) => readFileSync(resolve(__dirname, p), 'utf8').replace(/\r\n/g, '\n');
const chatView = R('../src/renderer/src/ui/StageChat.vue');
const mdView = R('../src/renderer/src/components/MarkdownView.vue');
const eventNote = R('../src/renderer/src/ui/EventNotes.vue');

describe('MU2a 组件纪律', () => {
  it('evnote 不写死 color-mix 比例，三种语调各走语义令牌；MarkdownView 字号全令牌化', () => {
    expect(chatView).not.toContain('color-mix(in srgb, var(--orange)');
    expect(chatView).not.toContain('color-mix(in srgb, var(--purple)');
    expect(chatView).not.toContain('color-mix(in srgb, var(--link');
    expect(eventNote).toMatch(/\.tone-warn[^}]*var\(--c-warn/);
    expect(eventNote).toMatch(/\.tone-err[^}]*var\(--c-err/);
    expect(eventNote).toMatch(/\.tone-info[^}]*var\(--c-/);
    // 字号要么引排版档，要么相对父级（标题、行内码按 em 缩放），不写死像素
    const sizes = [...mdView.matchAll(/font-size:\s*([^;]+);/g)].map(m => m[1].trim());
    expect(sizes.length).toBeGreaterThan(0);
    for (const v of sizes) expect(v).toMatch(/^(var\(--t-[\w-]+\)|[\d.]+em)$/);
  });
});
