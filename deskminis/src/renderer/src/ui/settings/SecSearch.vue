<script setup lang="ts">
/** T5：网络搜索 provider（供 web_search 工具用，与模型 provider 无关）。
 *  后端 get 只回 {kind, hasKey, baseUrl?}——密钥永不回显；同 kind 留空保存 = 保持原密钥。 */
import { computed, onMounted, ref } from 'vue';
import { useChat } from '../../stores/chat';

const chat = useChat();
const kind = ref('none');
const apiKey = ref('');
const baseUrl = ref('');
const hasKey = ref(false);
const err = ref('');
const saved = ref(false);

/** 后端只认这三种（store/search-provider-store.ts 强校验），别自己加。
 *  brave/tavily 要密钥；searxng 是自建实例，要地址不要密钥。 */
const KINDS = [
  { v: 'none', label: '不启用', needKey: false, needUrl: false },
  { v: 'tavily', label: 'Tavily', needKey: true, needUrl: false },
  { v: 'brave', label: 'Brave Search', needKey: true, needUrl: false },
  { v: 'searxng', label: 'SearXNG（自建实例）', needKey: false, needUrl: true },
];
const cur = computed(() => KINDS.find(k => k.v === kind.value) ?? KINDS[0]);

function sync(r: { kind: string; hasKey: boolean; baseUrl?: string } | null | undefined): void {
  kind.value = r?.kind ?? 'none';
  hasKey.value = Boolean(r?.hasKey);
  baseUrl.value = r?.baseUrl ?? '';
  apiKey.value = '';
}
onMounted(async () => {
  try { sync(await chat.fetchSearchProvider()); } catch { /* 后端未就绪不值得打断 */ }
});

async function save(): Promise<void> {
  err.value = ''; saved.value = false;
  try {
    await chat.saveSearchProvider({
      kind: kind.value,
      apiKey: apiKey.value.trim() || undefined,   // 留空 = 保持原密钥
      baseUrl: baseUrl.value.trim() || undefined,
    });
    sync(chat.searchProvider);
    saved.value = true; setTimeout(() => (saved.value = false), 1600);
  } catch (e) { err.value = e instanceof Error ? e.message : String(e); }
}
</script>

<template>
  <section class="f-sec">
    <h2>网络搜索</h2>
    <p class="f-note">配好之后 agent 就能用 <code>web_search</code> 查资料。跟模型 provider 是两回事。</p>
    <form class="f-card sform" @submit.prevent="save">
      <!-- 四选一做成一列单选行，和权限档位同一种样子；圆点就是原生单选框本身，键盘上下键照常切换 -->
      <div class="kinds" role="radiogroup" aria-label="搜索服务">
        <label v-for="k in KINDS" :key="k.v" class="kind" :class="{ on: kind === k.v }">
          <span class="kname">{{ k.label }}</span>
          <input v-model="kind" type="radio" name="search-kind" :value="k.v" />
        </label>
      </div>
      <!-- 只摆这种服务用得上的格子：不要密钥的不出密钥框，不启用时什么都不填 -->
      <label v-if="cur.needKey" class="f-label">
        <span>API Key</span>
        <input v-model="apiKey" class="f-input" type="password" autocomplete="off"
               :placeholder="hasKey ? '留空 = 保持原密钥不变' : '必填'" />
        <span class="f-hint">{{ hasKey ? '已配置。要换密钥才需要重填。' : '存在本机，界面不回显。' }}</span>
      </label>
      <label v-if="kind !== 'none'" class="f-label">
        <span>base URL{{ cur.needUrl ? '' : '（可选）' }}</span>
        <input v-model="baseUrl" class="f-input"
               :placeholder="cur.needUrl ? '自建实例地址，如 https://searx.example.com' : '留空用官方端点'" />
        <!-- T6e-3 补搬：SearXNG 默认不开 JSON 输出，不开就只回 HTML、web_search 静默查不到东西。
             旧设置页写了这一句，换壳时丢了——属于「页面上的一句交代」那一类漏搬。 -->
        <span v-if="cur.needUrl" class="f-hint">实例需开启 JSON 输出格式，否则搜索会一直查不到结果。</span>
      </label>
      <p v-if="err" class="errline">{{ err }}</p>
      <div class="f-row">
        <button class="f-btn primary" type="submit">保存</button>
        <span v-if="saved" class="savedline">已保存</span>
      </div>
    </form>
  </section>
</template>

<style scoped>
code { font-family: var(--f-mono); font-size: var(--t-code-size); background: var(--c-chip); padding: 1px 5px; border-radius: var(--r-xs); }

/* 单选行往两侧各探出 14px：选中底色的圆角外沿留在文字外面，行里的字和上面的标题对齐 */
.kinds { margin: -2px -14px var(--sp-2); display: flex; flex-direction: column; gap: 2px; }
.kind {
  display: flex; align-items: center; gap: var(--sp-8);
  min-height: var(--h-field); padding: 10px 14px 12px; border-radius: var(--r-s); cursor: pointer;
}
.kind:hover { background: var(--c-bg-1); }
.kind.on { background: var(--c-sel); box-shadow: var(--sh-sel); }
.kname { flex: 1; min-width: 0; font-size: var(--t-body-size); line-height: var(--t-body-lh); font-weight: var(--w-md); color: var(--c-ink); }
.kind.on .kname { font-weight: var(--w-bd); }
.kind input {
  appearance: none; -webkit-appearance: none; flex: 0 0 auto; margin: 0; cursor: pointer;
  width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid var(--c-ink-3);
  display: grid; place-content: center;
}
.kind input::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--c-ink); transform: scale(0); }
.kind input:checked { border-color: var(--c-ink); }
.kind input:checked::before { transform: scale(1); }
/* 窄窗口面板的留白只有 16：探出去的量跟着收到 8，选中底不贴到玻璃边上 */
[data-tier="narrow"] .kinds { margin-left: calc(-1 * var(--sp-2)); margin-right: calc(-1 * var(--sp-2)); }
[data-tier="narrow"] .kind { padding-left: var(--sp-2); padding-right: var(--sp-2); }

.sform .f-label { max-width: 560px; }
.errline { font-size: var(--t-body-size); color: var(--c-err); }
.savedline { font-size: var(--t-item-size); color: var(--c-ink-2); }
</style>
