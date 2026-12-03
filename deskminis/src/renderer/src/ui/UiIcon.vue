<script setup lang="ts">
/** 线性图标。描边样式由 theme.css 的 svg 基线统一给，这里只出路径（24 网格）。
 *  左栏、顶栏、面板用到的图形与定稿图逐个一致。 */
const P: Record<string, string> = {
  // 导航
  // 侧栏开关：展开时那一侧填一层淡色（panelOn / asideOn），收起时只有线框
  panel: '<rect x="3" y="4.5" width="18" height="15" rx="3.5"/><path d="M9.5 4.5v15"/>',
  panelOn: '<rect x="3" y="4.5" width="18" height="15" rx="3.5"/><path d="M9.5 4.5v15"/><path d="M9.5 4.5h-3A3.5 3.5 0 003 8v8a3.5 3.5 0 003.5 3.5h3z" fill="currentColor" fill-opacity=".3" stroke="none"/>',
  aside: '<rect x="3" y="4.5" width="18" height="15" rx="3.5"/><path d="M14.5 4.5v15"/>',
  asideOn: '<rect x="3" y="4.5" width="18" height="15" rx="3.5"/><path d="M14.5 4.5v15"/><path d="M14.5 4.5h3A3.5 3.5 0 0121 8v8a3.5 3.5 0 01-3.5 3.5h-3z" fill="currentColor" fill-opacity=".3" stroke="none"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  chevronRight: '<path d="M9 6l6 6-6 6"/>',
  chevronUp: '<path d="M6 14.5l6-6 6 6"/>',
  // 实体
  chat: '<path d="M20 15a2.5 2.5 0 01-2.5 2.5H8L4 21V6a2.5 2.5 0 012.5-2.5h11A2.5 2.5 0 0120 6z"/>',
  // 助手行的「用它开一个会话」：气泡尾巴在底边，和定稿图一致
  bubble: '<path d="M6.5 5h11A2.5 2.5 0 0120 7.5v7a2.5 2.5 0 01-2.5 2.5H12l-4.5 3.5V17h-1A2.5 2.5 0 014 14.5v-7A2.5 2.5 0 016.5 5z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  robot: '<rect x="4.5" y="8" width="15" height="11" rx="3"/><path d="M12 8V4.5M9.5 13v1.5M14.5 13v1.5"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/><path d="M16.75 4.5v5.5M14 7.25h5.5"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  folder: '<path d="M3.5 7.5a2 2 0 012-2h3.2l2 2h7.8a2 2 0 012 2v8a2 2 0 01-2 2h-13a2 2 0 01-2-2z"/>',
  file: '<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="3.5"/><path d="M7.5 10l3 2.5-3 2.5M13 15h3.5"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2M12 18.5v2M20.5 12h-2M5.5 12h-2M18 6l-1.5 1.5M7.5 16.5L6 18M18 18l-1.5-1.5M7.5 7.5L6 6"/>',
  device: '<rect x="3.5" y="5" width="17" height="11.5" rx="2"/><path d="M9 20h6M12 16.5V20"/>',
  book: '<path d="M5 5.5A2 2 0 017 3.5h12v14H7a2 2 0 00-2 2z"/><path d="M5 19.5a2 2 0 012-2h12"/>',
  // 设置小节
  cube: '<path d="M12 3.5l7.5 4.25v8.5L12 20.5l-7.5-4.25v-8.5z"/><path d="M4.5 7.75L12 12l7.5-4.25M12 12v8.5"/>',
  plug: '<path d="M9 3.5v4M15 3.5v4M6.5 7.5h11v4a5.5 5.5 0 01-11 0zM12 17v3.5"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.1 3.8 8.5s-1.3 6.2-3.8 8.5c-2.5-2.3-3.8-5.1-3.8-8.5S9.5 5.8 12 3.5z"/>',
  pulse: '<path d="M3.5 12.5h4l2.5-6.5 4 12 2.5-5.5h4"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.7v.1"/>',
  chevronLeft: '<path d="M15 6l-6 6 6 6"/>',
  // 动作
  send: '<path d="M12 19V6M6 12l6-6 6 6"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2.5" fill="currentColor" stroke="none"/>',
  copy: '<rect x="9" y="9" width="11.5" height="11.5" rx="2.5"/><path d="M15 6.5A2.5 2.5 0 0012.5 4h-6A2.5 2.5 0 004 6.5v6A2.5 2.5 0 006.5 15"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  trash: '<path d="M4.5 7h15M9.5 7V5.5a1.5 1.5 0 011.5-1.5h2a1.5 1.5 0 011.5 1.5V7M6.5 7l.8 12a2 2 0 002 1.9h5.4a2 2 0 002-1.9L18.5 7"/>',
  refresh: '<path d="M20 12a8 8 0 11-2.3-5.6M20 4v5h-5"/>',
  pencil: '<path d="M4 20h4L19 9a2.5 2.5 0 00-3.5-3.5L4.5 16.5z"/>',
  shield: '<path d="M12 21s7-3.5 7-8.8V5.8L12 3 5 5.8v6.4C5 17.5 12 21 12 21z"/>',
  dots: '<circle cx="5.5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.5M12 16v.5"/>',
  moon: '<path d="M20.5 13.5A8.5 8.5 0 1110.5 3.5a6.8 6.8 0 0010 10z"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M21.5 12h-2.2M4.7 12H2.5M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6M18.7 18.7l-1.6-1.6M6.9 6.9L5.3 5.3"/>',
  play: '<path d="M7.5 5.5l11 6.5-11 6.5z"/>',
  link: '<path d="M10 13.5a3.5 3.5 0 005 0l3.5-3.5a3.5 3.5 0 00-5-5L12 6.5"/><path d="M14 10.5a3.5 3.5 0 00-5 0L5.5 14a3.5 3.5 0 005 5l1.5-1.5"/>',
  key: '<circle cx="8" cy="14" r="3.8"/><path d="M10.8 11.2L19 3h2.5v2.5L20 7l-1.5-1.5"/>',
  puzzle: '<path d="M9.5 4.5h5v2a2 2 0 104 0v2h2v5h-2a2 2 0 100 4h2v2h-5v-2a2 2 0 10-4 0v2h-5v-5h2a2 2 0 100-4h-2v-6z"/>',
  at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 006 0v-1a10 10 0 10-4 8"/>',
  // 「+」菜单：回形针（添加文件或照片）、方框里一道斜线（斜杠命令）
  paperclip: '<path d="M20 11.5l-7.8 7.8a5 5 0 01-7.1-7.1l8.2-8.2a3.4 3.4 0 014.8 4.8l-8.1 8.1a1.8 1.8 0 01-2.5-2.5l7.4-7.4"/>',
  slash: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M14 8.5l-4 7"/>',
};

const props = withDefaults(defineProps<{ name: string; size?: number }>(), { size: 16 });
</script>

<template>
  <!-- stroke 必须显式给 currentColor：theme.css 的 svg 基线只设了 fill:none，
       少了 stroke 就是「画了但全透明」（T2 实拍逮到，整套图标一个都没显形）。 -->
  <svg
    :width="props.size" :height="props.size" viewBox="0 0 24 24"
    stroke="currentColor" aria-hidden="true" v-html="P[props.name] ?? P.dots"
  />
</template>
