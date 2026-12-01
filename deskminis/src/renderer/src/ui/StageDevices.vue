<script setup lang="ts">
/** T5：设备配对。一块玻璃面板里从上到下：说明、已配对、已在其他设备删除、配对新设备（发起 / 加入）、同步与配对策略。
 *  逻辑照搬旧弹窗（倒计时 1s tick + 2s 轮询感知对端完成 + host:port 解析），
 *  版面是舞台页而不是弹窗：配对要对着另一台机器抄码，弹窗尺寸下两台机器的信息挤在一起。
 *  F11C 起多了认证配对：策略开关（remote.pair.setPolicy）、取消真正到达引擎（remote.pair.cancel）、
 *  12 位码与剩余次数、发起侧结局提示、旧配对标记。码的种类由引擎判断，这里不做分类。 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useChat } from '../stores/chat';
import { remainSeconds, countdownTone } from '../lib/perm/countdown';
import { fmtFingerprint, fmtPairingCode, codeInputNormalize } from '../lib/devices/fmt';
import { PAIRING_DELETE_NOTE, retainedSummary } from '../lib/devices/delete-scope';
import { fmtRelative } from '../lib/time/relative';
import { PAIR_ERROR_TEXT, pairErrorCodeOf } from '@shared/pairing';

const chat = useChat();
/** 配对说明拆成两半，好把「也会被删除」加粗：配对会删掉对方设备上的会话，这是按下按钮之前最该看到的后果。 */
const [noteHead, noteTail] = PAIRING_DELETE_NOTE.split('也会被删除；');

// ---- ① 已配对设备 ----
const confirming = ref('');
function onRemove(fp: string): void { chat.unpair(fp); confirming.value = ''; }

// ---- ② 发起配对 ----
const nowMs = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
/** 发起那一刻的指纹集：轮询里出现新指纹 = 对端已完成配对。 */
let startFps = new Set<string>();
/** F11C：认证配对发起侧的结局提示（配对完成 / 作废原因）。重新配对同一台设备时不会出现新指纹，靠它收尾。 */
const hostNote = ref(''); const hostNoteOk = ref(false);
/** F11C：切换本机配对策略的开关。 */
const policyBusy = ref(false); const policyErr = ref('');
const authOn = computed(() => chat.pairStatus?.policy === 'authenticated');
async function togglePolicy(): Promise<void> {
  policyBusy.value = true; policyErr.value = ''; hostNote.value = '';
  try { await chat.setPairingPolicy(authOn.value ? 'legacy' : 'authenticated'); }
  catch (e) { policyErr.value = e instanceof Error ? e.message : String(e); }
  finally { policyBusy.value = false; }
}

const remain = computed(() => {
  const p = chat.pairingSession;
  return p ? remainSeconds(p.startedAt + p.expiresIn * 1000, nowMs.value) : 0;
});
const expired = computed(() => chat.pairingSession !== null && remain.value <= 0);
const tone = computed(() => countdownTone(remain.value));

async function begin(): Promise<void> {
  hostNote.value = '';
  startFps = new Set(chat.devices.map(d => d.peerFingerprint));
  try { await chat.beginPairing(); } catch { /* store 不冒泡；界面停在未发起态 */ }
}
function stopTimers(): void {
  if (tick) { clearInterval(tick); tick = null; }
  if (poll) { clearInterval(poll); poll = null; }
}
watch(() => chat.pairingSession, (p) => {
  stopTimers();
  if (!p) return;
  tick = setInterval(() => { nowMs.value = Date.now(); }, 1000);
  poll = setInterval(() => {
    void chat.refreshDevices().then(() => {
      // F11C：认证配对看引擎报告的发起侧结局（码不在了才算有结局）
      if (chat.pairingMeta?.protocol === 2) {
        const st = chat.pairStatus;
        const out = st?.lastHostOutcome;
        if (out?.kind === 'paired') { hostNote.value = '配对完成。'; hostNoteOk.value = true; chat.cancelPairing(); return; }
        if (st && !st.host && out?.kind === 'failed') { hostNote.value = PAIR_ERROR_TEXT[out.code] ?? '配对没有完成。'; hostNoteOk.value = false; chat.cancelPairing(); return; }
      }
      if (chat.devices.some(d => !startFps.has(d.peerFingerprint))) chat.cancelPairing();
    });
  }, 2000);
});

// ---- ③ 加入配对 ----
const joinAddr = ref(''); const joinCode = ref('');
const joinErr = ref(''); const joinFp = ref(''); const joinBusy = ref(false);
function onCodeInput(e: Event): void { joinCode.value = codeInputNormalize((e.target as HTMLInputElement).value); }
/** host:port（IPv4 + 端口；局域网场景够用，IPv6 暂不支持）。 */
function parseHostPort(s: string): { host: string; port: number } | null {
  const m = /^([^:]+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  const port = Number(m[2]);
  return (!port || port < 1 || port > 65535) ? null : { host: m[1], port };
}
async function join(): Promise<void> {
  joinErr.value = ''; joinFp.value = '';
  const hp = parseHostPort(joinAddr.value);
  if (!hp) { joinErr.value = '请输入 host:port（如 192.168.1.5:7820）'; return; }
  if (!joinCode.value.trim()) { joinErr.value = '请输入配对码'; return; }
  joinBusy.value = true;
  try {
    joinFp.value = await chat.joinPairing({ host: hp.host, port: hp.port, pairingCode: joinCode.value.trim() });
    joinAddr.value = ''; joinCode.value = '';
  } catch (e) {
    // F11C：认证配对的错误串以错误码开头，界面显示对应的中文说明；取不到码就显示原消息
    const msg = e instanceof Error ? e.message : String(e);
    const code = pairErrorCodeOf(msg);
    joinErr.value = code ? PAIR_ERROR_TEXT[code] : msg;
  }
  finally { joinBusy.value = false; }
}

// ---- ④ F11B：已在其他设备删除（保留副本）----
// 另一台设备删掉了这个会话，而这台设备上有对方删除时没见过的消息或标注：内容先留着，由用户决定恢复还是清掉。
/** 正在二次确认「彻底删除」的会话 id。 */
const purging = ref('');
const retainBusy = ref('');
const retainErr = ref<Record<string, string>>({});
/** 操作被拒、而那一行已经不在清单里了（它刚被别的设备恢复，或在别处清掉了）：失败原因没有行可挂，放到这一节外面说，
 *  不然用户只看到一行凭空消失，分不清是删掉了还是回到了会话列表。下一次操作时清掉。 */
const retainNotice = ref('');
/** 删除方显示成设备名；已不在配对表里（或没起名）时退回指纹。 */
const deletedByName = (fp: string): string => chat.devices.find(d => d.peerFingerprint === fp)?.peerName || fmtFingerprint(fp);
async function runRetained(id: string, act: () => Promise<void>): Promise<void> {
  retainBusy.value = id;
  retainErr.value = { ...retainErr.value, [id]: '' };
  retainNotice.value = '';
  const title = chat.retainedSessions.find(r => r.id === id)?.title || '新会话';
  try { await act(); purging.value = ''; }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    retainErr.value = { ...retainErr.value, [id]: msg };
    if (!chat.retainedSessions.some(r => r.id === id)) { retainNotice.value = `「${title}」：${msg}`; purging.value = ''; }
  }
  finally { retainBusy.value = ''; }
}
const onRestore = (id: string): Promise<void> => runRetained(id, () => chat.restoreSession(id));
const onPurge = (id: string): Promise<void> => runRetained(id, () => chat.purgeRetainedSession(id));

// Y3：暂停态是持久化设置，进页再读一次自愈（init 已读过一次）
onMounted(() => { void chat.refreshDevices(); void chat.refreshSyncPaused(); void chat.refreshRetained(); });
onBeforeUnmount(stopTimers);
const relTime = (sec: number): string => fmtRelative(sec, Date.now() / 1000);
</script>

<template>
  <div class="devices">
    <header class="head">
      <!-- W2b-11a 订正：这里原写「会话与设置在两边同步」。按 sync/wire.ts 与 chat-store 的 mergeRemoteSession，
           同步的只有会话：消息与压缩摘要，外加标题、记忆开关、模型绑定、置顶这几项会话属性；模型与密钥、MCP、技能、
           助手、定时、权限档位这些设置一样都不同步，记忆文件也不传。minisd 缺省只听 127.0.0.1
           （index.ts 的 listenHost），主进程也不注入 MINISD_HOST，跨机器得用户自己设——界面上暂时没有开关。
           F11A 订正：消息里引用的附件现在经同一条加密连接传到对方（sync/attachments/），前提是两台都是支持附件同步的版本；
           对方版本不支持时附件显示为不可用，不走别的通路。工作区文件、截屏、记忆文件仍不同步。
           F11B 订正：删除会话现在也会同步（每个会话留一条不含内容的删除记录，旧副本带不回来）。删除的细则拆在用得着的地方说：
           配对说明、保留副本那一行、页尾同步行的小字（暂停、解绑）。「删掉的不会被旧副本带回来」这句承诺留在页头：
           细则各管一种情形（新配、重配、暂停、解绑），拆开之后没有哪一处再说这句总的。 -->
      <p class="intro">把另一台机器上的 DeskMinis 配上来，两边的会话（消息、标题、记忆开关、模型绑定）互相同步，删除也会同步（删掉的会话不会被旧副本带回来），消息里的附件也会传到对方（两台都要是支持附件同步的版本）；设置、记忆文件不同步。<br><strong>配对只走局域网直连</strong>：应用默认只在本机监听，跨机器要先在两边设好环境变量 <code>MINISD_HOST=0.0.0.0</code> 再启动，界面上暂时没有这个开关。</p>
    </header>

    <section class="grp" aria-label="已配对设备">
      <h2 class="label">已配对</h2>
      <p v-if="!chat.devices.length" class="desc">还没有配对任何设备。</p>
      <ul v-else class="rows">
        <li v-for="d in chat.devices" :key="d.peerFingerprint" class="row">
          <div class="rinfo">
            <p class="rhead"><span class="rname">{{ d.peerName || '未命名设备' }}</span><span class="rstate">{{ d.online ? '在线' : `最后在线 ${relTime(d.lastSeenAt)}` }}</span></p>
            <!-- F11C：这条配对是怎么建立的，写在指纹前面。默认策略下旧方式的行不加标记 -->
            <p class="rmeta">
              <template v-if="chat.deviceMeta[d.peerFingerprint]?.pairingProtocol === 2">认证配对 · </template>
              <template v-else-if="authOn">旧方式配对（未认证） · </template>
              指纹 <span class="mono">{{ fmtFingerprint(d.peerFingerprint) }}</span>
            </p>
            <p v-if="authOn && chat.deviceMeta[d.peerFingerprint]?.canUpgradePairing" class="rmeta">对方支持认证配对，重新配对即可升级</p>
          </div>
          <div v-if="confirming === d.peerFingerprint" class="acts">
            <span class="f-confirm">解绑？</span>
            <button class="f-btn danger" type="button" @click="onRemove(d.peerFingerprint)">确认解绑</button>
            <button class="f-btn ghost" type="button" @click="confirming = ''">取消</button>
          </div>
          <button v-else class="f-btn" type="button" :aria-label="`解绑 ${d.peerName || '未命名设备'}`" @click="confirming = d.peerFingerprint">解绑</button>
        </li>
      </ul>
    </section>

    <!-- F11B：恢复 / 彻底删除被拒，而那一行已经不在清单里（见 retainNotice）。放在这一节外面：清单空了整节都不显示 -->
    <p v-if="retainNotice" class="errline notice" role="status">{{ retainNotice }}</p>

    <!-- F11B：保留副本。只在有的时候显示；这是同步冲突的处理面，不是回收站。
         每一行都在等用户决定恢复还是清掉，所以行首挂信号点 -->
    <section v-if="chat.retainedSessions.length" class="grp" aria-label="已在其他设备删除的会话">
      <h2 class="label">已在其他设备删除</h2>
      <ul class="rows">
        <li v-for="r in chat.retainedSessions" :key="r.id" class="row">
          <div class="rinfo">
            <p class="rhead"><span class="sig-dot halo lead" aria-hidden="true"></span><span class="rname">{{ r.title || '新会话' }}</span><span class="rstate">等你决定</span></p>
            <p class="desc">由 {{ deletedByName(r.deletedBy) }} 删除 · {{ retainedSummary(r) }}</p>
            <p class="rmeta">已不再同步。恢复会让它重新出现在所有已配对设备上；彻底删除后无法恢复。</p>
            <p v-if="retainErr[r.id]" class="errline">{{ retainErr[r.id] }}</p>
          </div>
          <div v-if="purging === r.id" class="acts">
            <span class="f-confirm">彻底删除？</span>
            <button class="f-btn danger" type="button" :disabled="retainBusy === r.id" @click="onPurge(r.id)">确认删除</button>
            <button class="f-btn ghost" type="button" :disabled="retainBusy === r.id" @click="purging = ''">取消</button>
          </div>
          <div v-else class="acts">
            <button class="f-btn" type="button" :aria-label="`恢复 ${r.title || '新会话'}`" :disabled="retainBusy === r.id" @click="onRestore(r.id)">恢复</button>
            <button class="f-btn" type="button" :aria-label="`彻底删除 ${r.title || '新会话'}`" :disabled="retainBusy === r.id" @click="purging = r.id">彻底删除</button>
          </div>
        </li>
      </ul>
    </section>

    <section class="grp" aria-label="配对新设备">
      <h2 class="label">配对新设备</h2>
      <!-- F11B：配对是删除开始跨设备生效的那一步，这句话要在按下「生成配对码」「加入」之前看得到 -->
      <p class="desc lead-note">{{ noteHead }}<strong>也会被删除</strong>；<br>{{ noteTail }}</p>

      <div class="block">
        <div class="row">
          <div class="rinfo">
            <h3 class="rname">发起配对</h3>
            <p class="desc">在这台机器上生成配对码，到另一台机器上输入它。</p>
          </div>
          <button v-if="chat.pairingSession && !expired" class="f-btn ghost" type="button" @click="chat.cancelPairing()">取消</button>
          <button v-else-if="expired" class="f-btn primary" type="button" @click="begin">重新发起</button>
          <button v-else class="f-btn primary" type="button" @click="begin">生成配对码</button>
        </div>
        <template v-if="chat.pairingSession && !expired">
          <div class="code">{{ fmtPairingCode(chat.pairingSession.code) }}</div>
          <p class="desc">等待对端输入… <span class="tnum" :class="tone">{{ remain }}s 后过期</span></p>
          <p v-if="chat.pairingMeta?.protocol === 2" class="rmeta">认证配对：这个码以 0 开头，12 位要全部输入。还可以尝试 {{ chat.pairStatus?.host?.attemptsLeft ?? chat.pairingMeta.attempts ?? 5 }} 次；输错 5 次，或对方用不支持认证配对的版本输入了这个码，它就作废。</p>
          <p class="rmeta">对端需要填这台机器的 host:port。指纹：<span class="mono">{{ fmtFingerprint(chat.pairingSession.myFingerprint) }}</span></p>
        </template>
        <p v-else-if="expired" class="errline">配对码已过期，请重新发起。</p>
        <p v-else-if="hostNote" :class="hostNoteOk ? 'okline' : 'errline'">{{ hostNote }}</p>
      </div>

      <form class="block join" @submit.prevent="join">
        <h3 class="rname">加入配对</h3>
        <p class="desc">另一台机器已经生成了配对码，就在这里填它的地址和码。</p>
        <div class="jrow">
          <label class="jf">
            <span>对方地址</span>
            <input v-model="joinAddr" class="f-input addr" placeholder="192.168.1.5:7820" />
          </label>
          <label class="jf jcode">
            <span>配对码</span>
            <input :value="joinCode" class="f-input codein" placeholder="8 位，或以 0 开头的 12 位" @input="onCodeInput" />
          </label>
          <button class="f-btn" type="submit" :disabled="joinBusy">{{ joinBusy ? '连接中…' : '加入' }}</button>
        </div>
        <p v-if="joinErr" class="errline">{{ joinErr }}</p>
        <p v-if="joinFp" class="okline">已配对。对方指纹：<span class="mono">{{ fmtFingerprint(joinFp) }}</span>——跟对方屏幕上的对一遍。</p>
      </form>
    </section>

    <!-- Y3：同步暂停开关。「不会中断正在执行的任务」和「停下当前回合用停止按钮」这两层不能丢：用户曾以为点了能停下任务。
         F11B：暂停与解绑期间删除怎么算，按下开关、按下解绑之前就要看得到，所以不论开没开都写着。
         留下的内容列在哪、由谁处理也写在这里：「已在其他设备删除」一节没有内容时整节不显示，那时页面上得有别处说它 -->
    <section class="prefs" aria-label="同步与配对方式">
      <div class="row">
        <div class="rinfo">
          <p class="rhead"><span class="rname">设备间同步</span><span class="rstate">{{ chat.syncPaused ? '已暂停' : '进行中' }}</span></p>
          <p class="desc">{{ chat.syncPaused ? '不再与其它设备收发会话。' : '会话在已配对设备之间自动同步。' }}暂停的只是同步，不会中断正在执行的任务；要停下当前回合，请用输入框旁的停止按钮。</p>
          <p class="rmeta">暂停状态会保留到下次启动；暂停期间删除既不发出也不生效，恢复同步后补齐。解绑一台设备之后删掉的会话不会传给它；以后再把它配回来，它上面的这些会话同样会被删除。其他设备删掉的会话，这台设备上如果有对方没见过的内容会留下，列在本页的「已在其他设备删除」里，由你决定恢复还是彻底删除。</p>
        </div>
        <!-- 点按只发请求、不让勾选框自己翻：勾选框上的 .prevent 取消掉默认动作，浏览器把勾选退回原样。
             开关的位置因此只跟 store 里的 syncPaused 走，请求失败时它留在原处，不会停在一个没生效的位置上。
             拦在勾选框上、不拦在外层 label 上：指针点到的是盖在上面的滑轨，要靠 label 把这一下转给勾选框；
             label 上一拦就转不过去，开关只剩键盘能用 -->
        <label class="f-switch">
          <input
            type="checkbox" role="switch" :checked="!chat.syncPaused" aria-label="设备间同步"
            @click.prevent @click="chat.setSyncPaused(!chat.syncPaused)"
          />
          <i></i>
        </label>
      </div>
      <!-- F11C：认证配对的策略开关，和同步开关排在一起。旧引擎不报告 pairing，整行不显示。
           用按钮不用开关：切换会作废手上所有待用的配对码，失败时开关会停在错的位置 -->
      <div v-if="chat.pairStatus" class="row">
        <div class="rinfo">
          <p class="rhead"><span class="rname">认证配对（实验）</span><span class="rstate">{{ authOn ? '已打开' : '已关闭' }}</span></p>
          <p class="desc">实验性功能，尚未经独立密码学审查，默认关闭。打开后这台机器生成以 0 开头的 12 位配对码，配对码本身不经过网络；打开期间这台机器不再接受、也不再发起旧的 8 位配对。对方也要是支持认证配对的版本。</p>
          <p v-if="policyErr" class="errline">{{ policyErr }}</p>
        </div>
        <button class="f-btn" type="button" :disabled="policyBusy" @click="togglePolicy">{{ authOn ? '关闭' : '打开' }}</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* 面板内留白照定稿；外框（玻璃、圆角、滚动）由 AppShell 的 .page 给 */
.devices { padding: var(--sp-6) var(--pad-pane) 28px; display: flex; flex-direction: column; }

.intro { padding-top: var(--sp-1); font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }
.intro strong, .lead-note strong { font-weight: var(--w-bd); color: var(--c-ink); white-space: nowrap; }
.intro code { font-family: var(--f-mono); font-size: var(--t-code-size); color: var(--c-ink-2); white-space: nowrap; }

/* 一组 = 小标题 + 若干行。组与组之间只靠留白分开 */
.grp { margin-top: var(--sp-6); display: flex; flex-direction: column; }
.label { font-size: var(--t-item-size); line-height: var(--t-item-lh); font-weight: var(--w-md); color: var(--c-ink-3); }
.label + * { margin-top: 6px; }
.rows { list-style: none; display: flex; flex-direction: column; gap: var(--sp-4); }

/* 行：左边文字，右边操作。窄了操作整组换到下一行，不把文字挤成一列 */
.row { display: flex; align-items: center; flex-wrap: wrap; column-gap: var(--sp-6); row-gap: var(--sp-2); }
.rinfo { position: relative; flex: 1 1 280px; min-width: 0; display: flex; flex-direction: column; }
.rhead { display: flex; align-items: baseline; gap: var(--sp-3); min-width: 0; }
.rname {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--t-h2-size); line-height: var(--t-h2-lh); font-weight: var(--t-h2-w); color: var(--c-ink);
}
.rstate { flex: 0 0 auto; font-size: var(--t-body-size); color: var(--c-ink-2); white-space: nowrap; }
.desc { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink-2); }
/* 「认证配对 · 指纹」这类用 · 隔开的短语：词距放宽一点，圆点两边才透气；指纹本身两字一组，不跟着拉 */
.rmeta { font-size: var(--t-item-size); line-height: var(--t-item-lh); color: var(--c-ink-3); word-spacing: .16em; }
.mono { font-family: var(--f-mono); word-spacing: 0; }
.acts { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; }
.acts .f-confirm { margin-right: var(--sp-1); }

/* 等你决定的那一行：信号点挂在文字边线外侧，不推开标题；窄档左右留白放不下，收回行内 */
.lead { position: absolute; left: -18px; top: 8px; }
[data-tier="narrow"] .lead { position: static; align-self: center; }

.block { margin-top: var(--sp-4); display: flex; flex-direction: column; }
.join { margin-top: var(--sp-5); }

/* 配对码要隔着一米看得清：另一台机器上的人是照着屏幕抄的 */
.code {
  margin: var(--sp-3) 0 var(--sp-1);
  font-family: var(--f-mono); font-size: 32px; line-height: 1.3; letter-spacing: 8px; color: var(--c-ink);
}
[data-tier="narrow"] .code { font-size: var(--t-hero-size); letter-spacing: 4px; }
/* 最后十秒：字加重加深，催一下另一台机器上的人（和批准条的倒计时同一种写法：靠字重，不换颜色） */
.urgent { font-weight: var(--w-bd); color: var(--c-ink); }

.jrow { margin-top: var(--sp-3); display: flex; align-items: center; flex-wrap: wrap; column-gap: var(--sp-3); row-gap: var(--sp-2); }
.jf { flex: 0 1 auto; min-width: 0; display: flex; align-items: center; gap: 10px; font-size: var(--t-body-size); color: var(--c-ink-2); white-space: nowrap; }
/* 地址与配对码两组之间多空一些（16 + 列距 12 = 28，照定稿）。写在前一组的右边而不是后一组的左边：换行后行首不留缩进 */
.jf:first-child { margin-right: var(--sp-4); }
.jf .f-input { height: var(--h-row); }
.addr { width: 240px; font-family: var(--f-mono); font-size: var(--t-code-size); }
.jcode { flex: 1 1 220px; }
.codein { font-family: var(--f-mono); letter-spacing: 3px; }
/* 占位符不跟着拉字距、也不用等宽：「8 位，或以 0 开头的 12 位」被拉开后像一串代码而不是提示 */
.codein::placeholder { letter-spacing: normal; font-family: var(--f-ui); }
[data-tier="narrow"] .addr { width: auto; flex: 1; }
[data-tier="narrow"] .jf:first-child { flex: 1 1 100%; margin-right: 0; }

/* 同步与配对方式：页面末尾唯一一条分隔线，把「设置」和上面的配对内容分开 */
.prefs {
  margin-top: var(--sp-6); padding-top: var(--sp-5); box-shadow: inset 0 1px 0 var(--c-line);
  display: flex; flex-direction: column; gap: var(--sp-5);
}

.errline { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-err); }
/* 「配对完成。」这句话自己说了结果，不再另上绿色；失败那句仍用 --c-err */
.okline { font-size: var(--t-body-size); line-height: var(--t-body-lh); color: var(--c-ink); }
.notice { margin-top: var(--sp-6); }
.rinfo .errline, .block > .errline, .block > .okline { margin-top: var(--sp-2); }
</style>
