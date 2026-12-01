<script setup lang="ts">
/** 本机主题偏好。明暗只在这里选，顶栏没有开关；当前选择和持久化都在 lib/theme。 */
import { themeMode as mode, setTheme as apply, type ThemeMode } from '../../lib/theme';
const MODES: { v: ThemeMode; label: string }[] = [
  { v: 'system', label: '跟随系统' },
  { v: 'light', label: '浅色' },
  { v: 'dark', label: '深色' },
];
</script>

<template>
  <section class="f-sec">
    <h2>外观</h2>
    <p class="f-note">主题只影响这台机器上的这个应用，不跟着账号走。</p>
    <!-- 三选一，和权限档位同一种单选行：选中的一行垫底色，右边圆点标出当前选择 -->
    <div class="modes" role="group" aria-label="主题">
      <button
        v-for="m in MODES" :key="m.v" type="button"
        class="mode" :class="{ on: mode === m.v }" :aria-pressed="mode === m.v" @click="apply(m.v)"
      >
        <span class="mname">{{ m.label }}</span>
        <span class="radio" aria-hidden="true"></span>
      </button>
    </div>
  </section>
</template>

<style scoped>
/* 单选行往两侧各探出 14px：选中底色的圆角外沿留在文字外面，行里的字和上面的标题对齐 */
.modes { margin: -2px -14px 0; display: flex; flex-direction: column; gap: 2px; }
.mode {
  display: flex; align-items: center; gap: var(--sp-8); width: 100%;
  min-height: var(--h-field); padding: 10px 14px 12px; border-radius: var(--r-s);
  text-align: left; color: var(--c-ink);
}
.mode:hover { background: var(--c-bg-1); }
.mode.on { background: var(--c-sel); box-shadow: var(--sh-sel); }
.mname { flex: 1; min-width: 0; font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-md); }
.mode.on .mname { font-weight: var(--w-bd); }
.radio {
  flex: 0 0 auto; width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid var(--c-ink-3);
  display: grid; place-content: center;
}
.radio::after { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--c-ink); transform: scale(0); }
.mode.on .radio { border-color: var(--c-ink); }
.mode.on .radio::after { transform: scale(1); }

/* 窄窗口面板的留白只有 16：探出去的量跟着收到 8，选中底不贴到玻璃边上 */
[data-tier="narrow"] .modes { margin-left: calc(-1 * var(--sp-2)); margin-right: calc(-1 * var(--sp-2)); }
[data-tier="narrow"] .mode { padding-left: var(--sp-2); padding-right: var(--sp-2); }
</style>
