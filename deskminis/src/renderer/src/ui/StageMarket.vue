<script setup lang="ts">
/** V7：扩展市场。技能 / MCP 两类，搜索 → 详情 → 确认卡 → 安装。
 *
 *  **这是唯一会把第三方代码装进本机的入口**，所以安全闸一条都不能少（逐条照旧面板）：
 *  ① malicious 条目根本不开确认卡——Install 钮直接禁用，这里是唯一开口；
 *  ② warn 必须勾一次「我知道风险」才给装；
 *  ③ manualOnly 转禁用态并说明要手动配置；
 *  ④ 必填 env 没填齐不给装；更新流排除 envPrefilled（已存值保留，不必重输）；
 *  ⑤ env 声明里 isSecret 的走 password 输入；
 *  ⑥ install 一律显式 confirm:true。
 *  服务端还会再复核一遍——渲染层的闸是「不给可点态」，不是唯一防线。
 *
 *  性能：搜索防抖 300ms 在渲染端；分页滚到底才取下一页；
 *  竞态闸 searchSeq——快速切词/切类时迟到的旧页不许覆盖新查询的结果。 */
import { computed, onMounted, ref, watch } from 'vue';
import { rpc } from '../rpc';
import { useChat } from '../stores/chat';
import { parseMarkdown, type MdNode } from '../lib/markdown/parse';
import MarkdownView from '../components/MarkdownView.vue';
import UiIcon from './UiIcon.vue';

const SEARCH_DEBOUNCE_MS = 300;

type MarketKind = 'skill' | 'mcp';
type MarketVerdict = 'ok' | 'warn' | 'malicious' | 'unscanned';
interface MarketItem {
  id: string; kind: MarketKind; name: string; author: string; description: string;
  stats: { downloads: number; stars: number };
  verdict: MarketVerdict; sourceTier: 'official' | 'community'; raw?: unknown;
}
interface MarketSourceStatus {
  id: string; name: string; tier: 'official' | 'community';
  kinds: readonly MarketKind[]; available: boolean; reachable: 'ok' | 'unreachable';
}
interface MarketEnvDecl { name: string; description: string; required: boolean; isSecret?: true }
interface MarketInstallPlan {
  id: string; kind: MarketKind;
  source: { id: string; name: string; tier: 'official' | 'community' };
  name: string; verdict: MarketVerdict;
  files?: string[]; contentHash?: string;
  command?: { command: string; args: string[] };
  url?: string; serverName?: string; env?: MarketEnvDecl[];
  envPrefilled?: string[];
  gating?: { envMissing?: string[]; binsMissing?: string[] };
  manualOnly?: true;
}
interface MarketUpdateItem { id: string; kind: MarketKind; name: string; current: string; latest: string; verdict: MarketVerdict }

const VERDICT_LABEL: Record<MarketVerdict, string> = { ok: '安全', warn: '可疑', malicious: '恶意', unscanned: '未扫描' };
const chat = useChat();

// ---- 子类与搜索 ----
const kind = ref<MarketKind>('skill');
const searchInput = ref('');
const q = ref('');
let debounce: ReturnType<typeof setTimeout> | undefined;
watch(searchInput, (v) => {
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(() => { q.value = v.trim(); }, SEARCH_DEBOUNCE_MS);
});

// ---- 源清单 ----
const sources = ref<MarketSourceStatus[]>([]);
const sourceFilter = ref('all');
const sourcesForKind = computed(() => sources.value.filter(s => s.kinds.includes(kind.value)));
async function loadSources(): Promise<void> {
  try {
    const r = await rpc.call<{ sources?: MarketSourceStatus[] }>('market.sources.list');
    sources.value = r?.sources ?? [];
  } catch { /* 源清单拉不到不阻塞浏览：聚合层自降级 */ }
}
function sourceNameOf(it: MarketItem): string {
  const prefix = it.id.slice(0, it.id.indexOf(':'));
  return sources.value.find(s => s.id === prefix)?.name ?? prefix;
}

// ---- 列表 ----
const items = ref<MarketItem[]>([]);
const cursor = ref<string | undefined>(undefined);
const stale = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const loaded = ref(false);
const listError = ref('');
/** 竞态闸：搜索词/类目快速切换时，迟到的旧页不得覆盖新查询的结果。 */
let searchSeq = 0;

async function fetchFirst(): Promise<void> {
  const seq = ++searchSeq;
  loading.value = true; listError.value = '';
  try {
    const page = await rpc.call<{ items?: MarketItem[]; cursor?: string; stale?: boolean }>('market.search', { kind: kind.value, q: q.value });
    if (seq !== searchSeq) return;
    items.value = page.items ?? [];
    cursor.value = page.cursor;
    stale.value = page.stale === true;
  } catch (e) {
    if (seq !== searchSeq) return;
    listError.value = e instanceof Error ? e.message : String(e);
    items.value = []; cursor.value = undefined;
  } finally {
    if (seq === searchSeq) { loading.value = false; loaded.value = true; }
  }
}
async function loadMore(): Promise<void> {
  if (!cursor.value || loadingMore.value || loading.value) return;
  const seq = searchSeq;
  loadingMore.value = true;
  try {
    const page = await rpc.call<{ items?: MarketItem[]; cursor?: string; stale?: boolean }>('market.search', { kind: kind.value, q: q.value, cursor: cursor.value });
    if (seq !== searchSeq) return;
    const seen = new Set(items.value.map(i => i.id));
    for (const it of page.items ?? []) if (!seen.has(it.id)) items.value.push(it);
    cursor.value = page.cursor;
    if (page.stale === true) stale.value = true;
  } catch (e) {
    if (seq === searchSeq) listError.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (seq === searchSeq) loadingMore.value = false;
  }
}
/** 这一类的源全都连不上时，空结果的原因是**网络**不是**没搜到**。
 *  照实说——不然用户会一直换词试（实拍逮到：容器里两个源都不可达，
 *  界面却在劝人「换个词试试」）。 */
const allUnreachable = computed(() =>
  sourcesForKind.value.length > 0 && sourcesForKind.value.every(s => s.reachable !== 'ok'));

const shown = computed(() => (sourceFilter.value === 'all'
  ? items.value : items.value.filter(it => it.id.startsWith(sourceFilter.value + ':'))));

/** 滚动容器是本页的根元素：管理页放在一块玻璃里，由根在玻璃里面滚（见 AppShell 的 .page）。 */
const listEl = ref<HTMLElement | null>(null);
function onScroll(): void {
  const el = listEl.value;
  if (!el || !cursor.value || loading.value || loadingMore.value) return;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80) void loadMore();
}
watch([q, kind], () => { void fetchFirst(); });
function switchKind(k: MarketKind): void {
  if (kind.value === k) return;
  kind.value = k; sourceFilter.value = 'all'; detail.value = null;
}

// ---- 已装比对 ----
const installedIds = ref(new Set<string>());
async function refreshInstalled(): Promise<void> {
  try {
    const s = await rpc.call<{ items?: { id: string }[] }>('market.installed', { kind: 'skill' });
    const m = await rpc.call<{ items?: { id: string }[] }>('market.installed', { kind: 'mcp' });
    installedIds.value = new Set([...(s?.items ?? []), ...(m?.items ?? [])].map(x => x.id));
  } catch { /* 比对失败不阻塞浏览：按未装显示，安装时服务端仍复核 */ }
}

// ---- 更新检查（仅手动触发，无后台轮询） ----
const checking = ref(false);
const checkResult = ref<{ updates: MarketUpdateItem[]; unsupported: string[]; errors: number } | null>(null);
const checkError = ref('');
const updatesById = computed(() => new Map((checkResult.value?.updates ?? []).map(u => [u.id, u])));
async function doCheckUpdates(): Promise<void> {
  if (checking.value) return;
  checking.value = true; checkError.value = ''; checkResult.value = null;
  try {
    const r = await rpc.call<{ updates?: MarketUpdateItem[]; unsupported?: string[]; errors?: number }>('market.checkUpdates');
    checkResult.value = {
      updates: r?.updates ?? [], unsupported: r?.unsupported ?? [],
      errors: typeof r?.errors === 'number' ? r.errors : 0,
    };
  } catch (e) { checkError.value = e instanceof Error ? e.message : String(e); }
  finally { checking.value = false; }
}

// ---- 详情（就地展开；README 只在此态请求） ----
const detail = ref<MarketItem | null>(null);
const readme = ref('');
const detailLoading = ref(false);
const detailError = ref('');
/** ClawHub 的 README 就是 SKILL.md 全文（含 frontmatter），license 从里面取。 */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
/** 正文不带 frontmatter：它会被画成两条分隔线夹一段键值，有用的 license 已经写进详情的元信息行。 */
const readmeNodes = computed<MdNode[]>(() => parseMarkdown(readme.value.replace(FRONTMATTER, '')));
const license = computed(() => {
  const m = FRONTMATTER.exec(readme.value);
  if (!m) return '';
  return /^license\s*:\s*(.+)$/m.exec(m[1])?.[1].trim() ?? '';
});
async function openDetail(it: MarketItem): Promise<void> {
  detail.value = it; readme.value = ''; detailError.value = ''; detailLoading.value = true;
  try {
    const d = await rpc.call<{ item: MarketItem; readme?: string }>('market.detail', { id: it.id });
    if (detail.value?.id !== it.id) return;   // 用户已返回列表：过期响应丢弃
    detail.value = d.item; readme.value = d.readme ?? '';
  } catch (e) {
    if (detail.value?.id === it.id) detailError.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (detail.value?.id === it.id) detailLoading.value = false;
  }
}
/** 列表与详情共用同一个滚动容器：换内容时回到顶上，不然详情会停在列表滚到的位置。 */
watch(() => detail.value?.id, () => { if (listEl.value) listEl.value.scrollTop = 0; });

// ---- 确认卡（更新流复用同一张卡，没有独立 update 通道） ----
type ConfirmTarget = Pick<MarketItem, 'id' | 'kind' | 'name' | 'verdict'>;
const confirmFor = ref<ConfirmTarget | null>(null);
const plan = ref<MarketInstallPlan | null>(null);
const planLoading = ref(false);
const planError = ref('');
const warnAck = ref(false);
const envValues = ref<Record<string, string>>({});
const installing = ref(false);
const installError = ref('');
const isUpdate = ref(false);
const toast = ref('');

function showToast(t: string): void { toast.value = t; setTimeout(() => (toast.value = ''), 2600); }

/** malicious 条目根本不出确认卡——这是唯一开口。
 *  opts.update：更新流豁免「已装拦截」（条目本来就已装），安全闸一分不少。 */
function openConfirm(it: ConfirmTarget, opts?: { update?: boolean }): void {
  if (it.verdict === 'malicious') return;
  if (!opts?.update && installedIds.value.has(it.id)) return;
  isUpdate.value = opts?.update === true;
  confirmFor.value = it;
  plan.value = null; planError.value = ''; installError.value = '';
  warnAck.value = false; envValues.value = {};
  planLoading.value = true;
  rpc.call<MarketInstallPlan>('market.installPlan', { id: it.id })
    .then(p => { if (confirmFor.value?.id === it.id) plan.value = p; })
    .catch(e => { if (confirmFor.value?.id === it.id) planError.value = e instanceof Error ? e.message : String(e); })
    .finally(() => { if (confirmFor.value?.id === it.id) planLoading.value = false; });
}
function closeConfirm(): void { confirmFor.value = null; }

const envMissingNow = computed(() =>
  (plan.value?.env ?? []).filter(d => d.required
    && !(envValues.value[d.name] ?? '').trim()
    && !(plan.value?.envPrefilled ?? []).includes(d.name)).map(d => d.name));

const canConfirm = computed(() =>
  !!plan.value && !planLoading.value && !installing.value
  && plan.value.verdict !== 'malicious'
  && plan.value.manualOnly !== true
  && (plan.value.verdict !== 'warn' || warnAck.value)
  && envMissingNow.value.length === 0);

async function doInstall(): Promise<void> {
  const it = confirmFor.value;
  if (!it || !canConfirm.value) return;
  installing.value = true; installError.value = '';
  try {
    await rpc.call('market.install', { id: it.id, confirm: true, env: envValues.value });
    installedIds.value = new Set([...installedIds.value, it.id]);
    const u = updatesById.value.get(it.id);
    if (isUpdate.value && checkResult.value) {
      checkResult.value = { ...checkResult.value, updates: checkResult.value.updates.filter(x => x.id !== it.id) };
    }
    closeConfirm();
    showToast(isUpdate.value ? `已更新「${it.name}」${u ? `至 ${u.latest}` : ''}` : `已安装「${it.name}」`);
    void refreshInstalled();
    if (it.kind === 'skill') void chat.refreshAllSkills();
    else void chat.fetchMcpServers();
  } catch (e) {
    installError.value = e instanceof Error ? e.message : String(e);   // 服务端错误照实显示，不静默吞
  } finally { installing.value = false; }
}

onMounted(() => { void loadSources(); void refreshInstalled(); void fetchFirst(); });
const fmtN = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
</script>

<template>
  <div ref="listEl" class="market" @scroll="onScroll">
    <!-- 详情就地换掉列表：顶上只留返回，搜索、分类和来源回到列表才出现 -->
    <template v-if="!detail">
      <div class="intro">
        <p class="lede">装技能和 MCP 服务器。<b>装的是别人写的代码</b>，扫描结论写在每个条目上，看清楚再装。</p>
        <button class="f-btn ghost quiet" type="button" :disabled="checking" @click="doCheckUpdates">
          <UiIcon name="refresh" :size="14" />{{ checking ? '检查中…' : '检查更新' }}
        </button>
      </div>

      <!-- 更新检查结果：紧跟在「检查更新」下面，和列表同一种行 -->
      <p v-if="checkError" class="line err">{{ checkError }}</p>
      <div v-else-if="checkResult" class="upd">
        <template v-if="checkResult.updates.length">
          <p class="uh">{{ checkResult.updates.length }} 个可更新</p>
          <div v-for="u in checkResult.updates" :key="u.id" class="urow">
            <span class="rtop">
              <span class="rname">{{ u.name }}</span>
              <span class="verdict tnum">{{ u.current }} → {{ u.latest }}</span>
              <span v-if="u.verdict !== 'ok'" class="verdict" :class="{ risk: u.verdict !== 'unscanned' }">{{ VERDICT_LABEL[u.verdict] }}</span>
            </span>
            <span v-if="u.verdict === 'malicious'" class="rstate">不提供更新</span>
            <button v-else class="f-btn" type="button" @click="openConfirm(u, { update: true })">更新</button>
          </div>
        </template>
        <p v-else class="line">都是最新的<template v-if="checkResult.unsupported.length">（{{ checkResult.unsupported.length }} 个来源不支持检查）</template></p>
      </div>

      <label class="qbox" role="search">
        <UiIcon name="search" :size="16" />
        <input v-model="searchInput" class="qin" aria-label="搜索扩展" :placeholder="kind === 'skill' ? '搜技能，如「翻译」「PPT」' : '搜 MCP 服务器'" />
      </label>

      <div class="bar">
        <div class="tabs" role="tablist" aria-label="类型">
          <button type="button" role="tab" class="tab" :class="{ on: kind === 'skill' }" :aria-selected="kind === 'skill'" @click="switchKind('skill')">技能</button>
          <button type="button" role="tab" class="tab" :class="{ on: kind === 'mcp' }" :aria-selected="kind === 'mcp'" @click="switchKind('mcp')">MCP</button>
        </div>
        <div v-if="sourcesForKind.length" class="srcs" role="group" aria-label="来源">
          <span class="slabel">来源</span>
          <button type="button" class="src" :class="{ on: sourceFilter === 'all' }" :aria-pressed="sourceFilter === 'all'" @click="sourceFilter = 'all'">全部</button>
          <button
            v-for="s in sourcesForKind" :key="s.id" type="button"
            class="src" :class="{ on: sourceFilter === s.id }" :aria-pressed="sourceFilter === s.id"
            :title="s.reachable !== 'ok' ? '这个源现在连不上' : s.name"
            @click="sourceFilter = s.id"
          >{{ s.name }}<span v-if="s.tier === 'official'" class="saux">官方</span><span v-if="s.reachable !== 'ok'" class="saux">连不上</span></button>
        </div>
      </div>

      <p v-if="stale" class="line warn">索引可能不是最新（源暂时连不上，显示的是缓存）</p>
    </template>

    <!-- 详情态 -->
    <section v-if="detail" class="detail">
      <button class="f-btn ghost quiet back" type="button" @click="detail = null"><UiIcon name="chevronLeft" :size="14" />返回列表</button>
      <div class="dhead">
        <h2 class="dname t-h1">{{ detail.name }}</h2>
        <span class="verdict" :class="{ risk: detail.verdict === 'warn' || detail.verdict === 'malicious' }">{{ VERDICT_LABEL[detail.verdict] }}</span>
        <span class="grow"></span>
        <button
          class="f-btn primary" type="button"
          :disabled="detail.verdict === 'malicious' || installedIds.has(detail.id)"
          @click="openConfirm(detail)"
        >{{ installedIds.has(detail.id) ? '已安装' : '安装' }}</button>
      </div>
      <p class="meta">{{ detail.author }} · {{ sourceNameOf(detail) }}<template v-if="license"> · 许可&nbsp;{{ license }}</template> · 下载&nbsp;{{ fmtN(detail.stats.downloads) }} · 星标&nbsp;{{ fmtN(detail.stats.stars) }}</p>
      <p v-if="detail.verdict === 'malicious'" class="line err">扫描判定为恶意，不提供安装。</p>
      <p v-if="detailLoading" class="line">读取说明…</p>
      <p v-else-if="detailError" class="line err">{{ detailError }}</p>
      <div v-else-if="readme" class="readme"><MarkdownView :nodes="readmeNodes" /></div>
      <p v-else class="line">这个条目没有提供说明文档。</p>
    </section>

    <!-- 列表态：整行可点开详情；右边只写状态，安装在详情里 -->
    <div v-else class="list">
      <p v-if="loading" class="line">搜索中…</p>
      <p v-else-if="listError" class="line err">{{ listError }}</p>
      <div v-else-if="loaded && !shown.length" class="blank">
        <UiIcon :name="allUnreachable ? 'alert' : 'puzzle'" :size="24" />
        <p class="t-h2">{{ allUnreachable ? '连不上市场' : '没有找到' }}</p>
        <p class="bsub">
          <template v-if="allUnreachable">
            这一类的源现在都连不上（上面的来源标着「连不上」）。检查网络或代理后再试；
            本地技能仍可在设置里按路径导入。
          </template>
          <template v-else-if="kind === 'mcp'">当前索引还没有收录 MCP 服务器。可以在设置里手动添加。</template>
          <template v-else>换个词试试，或者去设置里按路径导入本地技能。</template>
        </p>
      </div>
      <button v-for="it in shown" :key="it.id" type="button" class="row" @click="openDetail(it)">
        <span class="rmain">
          <span class="rtop">
            <span class="rname">{{ it.name }}</span>
            <span class="verdict" :class="{ risk: it.verdict === 'warn' || it.verdict === 'malicious' }">{{ VERDICT_LABEL[it.verdict] }}</span>
          </span>
          <span class="rdesc">{{ it.description || '没有描述' }}</span>
          <span class="meta">{{ it.author }} · {{ sourceNameOf(it) }} · 下载 {{ fmtN(it.stats.downloads) }}</span>
        </span>
        <!-- 两句各判各的：已经装上的恶意条目也写「不提供安装」，不然它和已安装的可疑条目只差一个词 -->
        <span v-if="it.verdict === 'malicious'" class="rstate">不提供安装</span>
        <span v-if="installedIds.has(it.id)" class="rstate"><UiIcon name="check" :size="12" />已安装</span>
      </button>
      <p v-if="loadingMore" class="line">加载更多…</p>
    </div>

    <!-- 安装确认卡 -->
    <div v-if="confirmFor" class="scrim" @click.self="closeConfirm">
      <div class="sheet" role="dialog" aria-modal="true" @keydown.esc="closeConfirm">
        <header class="sh">
          <span class="t-h2">{{ isUpdate ? '更新' : '安装' }}「{{ confirmFor.name }}」</span>
          <button class="f-btn ghost xbtn" type="button" aria-label="关闭" @click="closeConfirm"><UiIcon name="x" :size="16" /></button>
        </header>

        <p v-if="planLoading" class="line">读取安装信息…</p>
        <p v-else-if="planError" class="line err">{{ planError }}</p>
        <template v-else-if="plan">
          <dl class="facts">
            <div class="krow"><dt>来源</dt><dd>{{ plan.source.name }}<span v-if="plan.source.tier === 'official'" class="kaux">官方</span></dd></div>
            <div class="krow"><dt>扫描</dt><dd><span :class="{ risk: plan.verdict === 'warn' || plan.verdict === 'malicious' }">{{ VERDICT_LABEL[plan.verdict] }}</span></dd></div>
            <div v-if="plan.files?.length" class="krow">
              <dt>将写入</dt>
              <dd>{{ plan.files.length }} 个文件<template v-if="plan.contentHash"> · <span class="mono">{{ plan.contentHash.slice(0, 12) }}</span></template></dd>
            </div>
            <div v-if="plan.command" class="krow">
              <dt>将运行</dt>
              <dd class="mono">{{ plan.command.command }} {{ (plan.command.args ?? []).join(' ') }}</dd>
            </div>
            <div v-if="plan.url" class="krow"><dt>连接到</dt><dd class="mono">{{ plan.url }}</dd></div>
          </dl>

          <div v-if="plan.env?.length" class="envs">
            <p class="eh">需要的环境变量</p>
            <label v-for="d in plan.env" :key="d.name" class="f-label">
              <span>{{ d.name }}<span v-if="d.required" class="req">*</span></span>
              <input
                v-model="envValues[d.name]" class="f-input"
                :type="d.isSecret ? 'password' : 'text'" autocomplete="off"
                :placeholder="(plan.envPrefilled ?? []).includes(d.name) ? '已有值，留空 = 保留原值' : (d.required ? '必填' : '可留空')"
              />
              <span class="f-hint">{{ d.description }}</span>
            </label>
          </div>

          <p v-if="plan.manualOnly" class="line warn">这个条目需要手动配置，装不了——按它的说明自己加。</p>
          <p v-else-if="plan.gating?.binsMissing?.length" class="line warn">
            本机缺少：{{ plan.gating.binsMissing.join('、') }}。装上之后它才能跑起来。
          </p>

          <label v-if="plan.verdict === 'warn'" class="ack">
            <input v-model="warnAck" type="checkbox" />
            <span>扫描把它标成了可疑。我看过来源，知道风险，仍然要装。</span>
          </label>

          <p v-if="installError" class="line err">{{ installError }}</p>
          <div class="f-row acts">
            <button class="f-btn primary" type="button" :disabled="!canConfirm" @click="doInstall">
              {{ installing ? '安装中…' : (isUpdate ? '更新' : '安装') }}
            </button>
            <button class="f-btn ghost" type="button" @click="closeConfirm">取消</button>
            <span v-if="envMissingNow.length" class="miss">还差：{{ envMissingNow.join('、') }}</span>
          </div>
        </template>
      </div>
    </div>

    <div v-if="toast" class="toast" role="status">{{ toast }}</div>
  </div>
</template>

<style scoped>
/* 根就是玻璃面板里的滚动容器；外框、底色由 AppShell 的 .page 给。
   里面按普通块排：根被面板限高时，flex 列会把搜索框这类定高的块压扁 */
.market { padding: var(--sp-6) var(--pad-pane) 28px; }

/* 第一行：说明在左，本页唯一的操作「检查更新」在右，安静的纯文字钮。
   这一行自己当查询容器（根里有 fixed 的确认卡和提示，不让根成为容器）；
   平时说明 flex-basis 为 0 不会折行，面板窄时说明占满一行，见文件末尾 */
.intro {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-1) var(--sp-6);
  min-height: var(--h-ctl); container-type: inline-size;
}
.lede { flex: 1; min-width: 0; font-size: var(--t-body-size); line-height: 24px; color: var(--c-ink-2); }
/* 加粗的那句是整页最要紧的话，折行时整句挪到下一行，不从「代码」中间劈开 */
.lede b { font-weight: var(--w-bd); color: var(--c-ink); white-space: nowrap; }
/* 纯文字的小钮：文字和右边的内容对齐，命中区向外多出的那一截用负边距吃掉 */
.quiet {
  height: var(--h-ctl); padding: 0 var(--sp-2); gap: 6px;
  font-size: var(--t-item-size); font-weight: 400;
}
.intro .quiet { margin-right: calc(var(--sp-2) * -1); }

/* 可更新的条目：和列表行同一种名字与结论的写法，右边是「更新」。
   新版本被判恶意时不给这颗钮，原处写「不提供更新」，和列表行的「不提供安装」同一种写法：
   写在禁用的钮上字会跟着变淡，这句话得读得清；窄面板这一行已经排满，钮和话也放不下两样 */
.upd { margin-top: 14px; display: flex; flex-direction: column; gap: var(--sp-1); }
.uh { font-size: var(--t-aux-size); line-height: var(--t-aux-lh); color: var(--c-ink-3); }
.urow { display: flex; align-items: center; gap: var(--sp-6); min-height: var(--h-row); }
.urow .rtop { flex: 1; }

.qbox {
  margin-top: 14px; height: calc(var(--h-field) + var(--sp-1)); padding: 0 14px;
  display: flex; align-items: center; gap: 10px; cursor: text;
  background: var(--c-sel); border-radius: var(--r-s); box-shadow: inset 0 0 0 1px var(--c-line);
  color: var(--c-ink-2);
}
.qbox svg { flex: 0 0 auto; }
/* 输入框自己不画焦点环，由外框在聚焦时描深代替 */
.qin { flex: 1; min-width: 0; height: 100%; background: none; font-size: var(--t-body-size); color: var(--c-ink); outline: none; }
.qbox:focus-within { box-shadow: inset 0 0 0 1px var(--c-ink), var(--sh-focus); }
.qin::placeholder { color: var(--c-ink-3); }

/* 类型与来源：选中只靠字重和墨色，不画底、不画下划线 */
.bar {
  margin-top: 22px; display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: var(--sp-1) var(--sp-6);
}
.tabs { display: flex; align-items: center; gap: 22px; }
.tab { height: var(--h-ctl); font-size: var(--t-h2-size); color: var(--c-ink-2); }
.srcs { display: flex; align-items: center; flex-wrap: wrap; column-gap: var(--sp-4); }
.slabel { font-size: var(--t-aux-size); color: var(--c-ink-3); }
.src { height: var(--h-ctl); font-size: var(--t-item-size); color: var(--c-ink-2); }
.tab.on, .src.on { font-weight: var(--w-bd); color: var(--c-ink); }
.saux { margin-left: var(--sp-1); font-size: var(--t-aux-size); font-weight: 400; color: var(--c-ink-3); }

/* 列表：行与行只靠留白分开。整行是一颗按钮，悬停的圆角底向两侧各探出 12，
   所以行的内边距和负外边距成对出现，文字仍落在面板的文字边上 */
.list { margin: 6px calc(var(--sp-3) * -1) calc(var(--sp-2) * -1); display: flex; flex-direction: column; gap: 6px; }
.row {
  display: flex; align-items: center; gap: var(--sp-6); text-align: left;
  padding: var(--sp-2) var(--sp-3); border-radius: var(--r-s);
}
.row:hover { background: var(--c-bg-1); }
.rmain { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rtop { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.rname {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--t-h2-size); line-height: 22px; font-weight: var(--w-bd); color: var(--c-ink);
}
.rdesc {
  font-size: var(--t-body-size); line-height: 24px; color: var(--c-ink-2);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.meta {
  font-size: var(--t-aux-size); line-height: var(--t-aux-lh); word-spacing: .16em; color: var(--c-ink-3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.rstate {
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px;
  font-size: var(--t-item-size); color: var(--c-ink-2); white-space: nowrap;
}
.rstate svg { color: var(--c-ink-3); stroke-width: 2.2; }

/* 扫描结论写成字：安全、未扫描是普通字，可疑、恶意加粗加深。
   .risk 写在 .verdict 后面：两条一样具体，后写的才盖得住前一条的颜色。
   确认卡里它挂在 dd 里面的 span 上，不直接挂 dd：.krow dd 自己定了颜色，比 .risk 具体，挂在 dd 上只有加粗生效 */
.verdict { flex: 0 0 auto; font-size: var(--t-item-size); line-height: 22px; color: var(--c-ink-2); white-space: nowrap; }
.risk { font-weight: var(--w-bd); color: var(--c-ink); }

.detail { display: flex; flex-direction: column; }
.back { align-self: flex-start; margin-left: calc(var(--sp-2) * -1); color: var(--c-ink-2); }
.dhead { margin-top: var(--sp-3); display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-2) 10px; }
.dname { min-width: 0; overflow-wrap: anywhere; color: var(--c-ink); }
.grow { flex: 1; }
/* 详情的元信息允许折行，但只在「 · 」两侧的空格处折，不把「星标」劈成两半 */
.detail .meta { margin-top: 2px; white-space: normal; word-break: keep-all; }
.readme { margin-top: var(--sp-5); font-size: var(--t-body-size); line-height: 24px; color: var(--c-ink); }

.line { padding: var(--sp-2) 0; font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }
.list > .line { padding: var(--sp-2) var(--sp-3); }
.line.err { color: var(--c-err); }
.line.warn { color: var(--c-warn); }
.blank {
  display: flex; flex-direction: column; align-items: center; gap: var(--sp-2);
  padding: var(--sp-8) var(--sp-3) var(--sp-6); text-align: center; color: var(--c-ink-3);
}
.blank .t-h2 { margin-top: var(--sp-1); color: var(--c-ink); }
.bsub { max-width: 30em; font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }

.scrim {
  /* 模态层级归 100 档（层级序不变量：主体 < 标题栏 50 < 模态 100）；
     遮罩色走 --c-scrim，组件内不写 rgba */
  position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center;
  background: var(--c-scrim); padding: var(--sp-4);
}
/* 确认卡是一张不透明的纸：它要压在玻璃和光场上，读起来不能透出底下的列表 */
.sheet {
  width: min(520px, 100%); max-height: 84vh; overflow-y: auto;
  display: flex; flex-direction: column; gap: var(--sp-4);
  padding: 22px var(--sp-6) var(--sp-6); background: var(--c-bg); border-radius: var(--r-l); box-shadow: var(--sh-pop);
}
.sh { display: flex; align-items: center; gap: var(--sp-4); }
.sh > span { flex: 1; min-width: 0; color: var(--c-ink); overflow-wrap: anywhere; }
.xbtn { width: var(--h-ctl); height: var(--h-ctl); padding: 0; margin-right: calc(var(--sp-2) * -1); }
.facts { display: flex; flex-direction: column; gap: var(--sp-2); }
.krow { display: flex; gap: var(--sp-4); align-items: baseline; }
.krow dt { flex: 0 0 56px; font-size: var(--t-item-size); color: var(--c-ink-3); }
.krow dd { flex: 1; min-width: 0; font-size: var(--t-body-size); color: var(--c-ink-2); }
/* 只有命令、地址、哈希走等宽；「3 个文件」这类中文混在等宽里字距会散开 */
.krow .mono { font-family: var(--f-mono); font-size: var(--t-code-size); word-break: break-all; }
.kaux { margin-left: var(--sp-2); font-size: var(--t-aux-size); color: var(--c-ink-3); }
.envs { display: flex; flex-direction: column; gap: var(--sp-4); }
.eh { font-size: var(--t-item-size); color: var(--c-ink-3); }
.req { margin-left: 2px; color: var(--c-err); }
/* 风险已经在「扫描」一行加粗写明，这句是用户的表态，用正文墨色读，不再上色 */
.ack {
  display: flex; align-items: flex-start; gap: var(--sp-2); cursor: pointer;
  font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink);
}
.ack input { margin-top: 3px; cursor: pointer; accent-color: var(--c-brand); }
.acts { margin-top: var(--sp-1); }
.miss { font-size: var(--t-item-size); color: var(--c-warn); }

.toast {
  position: fixed; left: 50%; bottom: 40px; transform: translateX(-50%); z-index: 100;
  padding: var(--sp-2) var(--sp-5); border-radius: var(--r-pill);
  background: var(--c-ink); color: var(--c-bg); font-size: var(--t-item-size); line-height: var(--t-item-lh);
  box-shadow: var(--sh-pop);
}

/* 面板窄（手机，或中档窗口里左栏占去一块）：说明占满一行，「检查更新」落到下一行行首，
   不把说明挤成三四行。看的是面板自己的宽度，所以用容器查询而不是窗口分档 */
@container (max-width: 560px) {
  .lede { flex-basis: 100%; }
  .intro .quiet { margin: 0 0 0 calc(var(--sp-2) * -1); }
}
</style>
