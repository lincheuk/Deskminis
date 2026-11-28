/** 窗口分档（方案「界面适配」）。看的是窗口大小，不是设备型号：桌面窗口拉窄、平板分屏、
 *  折叠屏开合走同一套规则。断点只在这里写一次，AppShell 把结果写到根元素的 data-tier 上，
 *  样式用 [data-tier="…"] 取，行为用 tier 取。
 *    窄  <600        左栏是抽屉，右栏是底部面板
 *    中  600–839     左栏常驻可收起，右栏从右侧滑出
 *    宽  840–1199    同上，对话更宽
 *    超宽 ≥1200       三栏常驻
 *  矮窗口一律按窄：手机横过来宽度有八九百，高度只有四百左右，键盘一弹就没地方了。 */
import { readonly, ref } from 'vue';

export type Tier = 'narrow' | 'medium' | 'wide' | 'xwide';

export function tierOf(width: number, height: number): Tier {
  if (width < 600 || height < 600) return 'narrow';
  if (width < 840) return 'medium';
  return width < 1200 ? 'wide' : 'xwide';
}

const current = ref<Tier>(tierOf(window.innerWidth, window.innerHeight));
window.addEventListener('resize', () => { current.value = tierOf(window.innerWidth, window.innerHeight); });
export const tier = readonly(current);
