import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AgentProvider, FetchLike } from '../providers/types';
import type { CapabilityOverrides } from '../../shared/runtime-model';
import { AnthropicProvider } from '../providers/anthropic';
import { OpenAIProvider } from '../providers/openai';
import { GeminiProvider } from '../providers/gemini';
import { fetchModelList } from '../providers/model-list';

const nativeRequire = createRequire(import.meta.url);

export interface SecretVault {
  set(key: string, value: string): void;
  get(key: string): string | undefined;
  delete(key: string): void;
}

export class InMemoryVault implements SecretVault {
  private m = new Map<string, string>();
  set(k: string, v: string): void { this.m.set(k, v); }
  get(k: string): string | undefined { return this.m.get(k); }
  delete(k: string): void { this.m.delete(k); }

  /**
   * M3c 修复：按数据根复用的模块级单例（补 Task 6 断线重连测试基础设施）。
   *   同进程内同 dataRoot 的 startMinisd 调用复用同一 vault → StaticIdentity 持久化 → 配对身份不丢。
   *   不同 dataRoot 隔离（测试间不串扰）。生产路径用 KeyringVault 不受影响。
   */
  private static instances = new Map<string, InMemoryVault>();
  static forDataRoot(root: string): InMemoryVault {
    if (!this.instances.has(root)) this.instances.set(root, new InMemoryVault());
    return this.instances.get(root)!;
  }
}

/** 正式版的 keyring 服务名。已装用户的 provider key、搜索 key、配对身份都存在它下面，不能改。 */
export const DEFAULT_KEYRING_SERVICE = 'DeskMinis';

/** W1a-9：服务名由主进程经 DESKMINIS_KEYRING_SERVICE 下发（未打包时是 'DeskMinis-dev'），
 *  dev 与正式版从此不再共用同一个设备指纹、不再互相覆盖搜索 key 那个单槽。
 *  缺省或空白时回到正式版的名字：不经主进程直接起的 standalone 脚本（e2e-acceptance 等）照旧读正式版的 key。 */
export function keyringServiceFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  const s = env.DESKMINIS_KEYRING_SERVICE?.trim();
  return s ? s : DEFAULT_KEYRING_SERVICE;
}

/** Windows 凭据库。原生模块动态加载，单测不触碰真实凭据库（用 InMemoryVault）。 */
export class KeyringVault implements SecretVault {
  constructor(readonly service: string = DEFAULT_KEYRING_SERVICE) {}
  private entry(key: string) {
    const { Entry } = nativeRequire('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
    return new Entry(this.service, key);
  }
  set(k: string, v: string): void { this.entry(k).setPassword(v); }
  get(k: string): string | undefined {
    try { return this.entry(k).getPassword() ?? undefined; } catch { return undefined; }
  }
  delete(k: string): void { try { this.entry(k).deletePassword(); } catch { /* 不存在则忽略 */ } }
  /** 这个服务名下凭据管理器里列得出来的账户名（执行隔离第 3 步迁移用）。列不出来返回空，不抛。 */
  accounts(): string[] {
    try {
      const { findCredentials } = nativeRequire('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
      return findCredentials(this.service).map(c => c.account).filter(a => typeof a === 'string' && a !== '');
    } catch { return []; }
  }
}

/**
 * M3c 修复：文件 vault（e2e 跨进程持久化用）。
 *   standalone 进程重启后 InMemoryVault 丢失身份，KeyringVault 污染真实凭据库；
 *   FileVault 明文存 dataRoot/vault.json，仅 DESKMINIS_E2E=1 模式启用，隔离于临时数据根。
 *   非安全存储——仅 e2e 测试基础设施，生产路径用 KeyringVault。
 */
export class FileVault implements SecretVault {
  private file: string;
  private cache: Map<string, string> | undefined;
  constructor(root: string) {
    this.file = join(root, 'vault.json');
  }
  private load(): Map<string, string> {
    if (this.cache) return this.cache;
    this.cache = new Map();
    try {
      if (existsSync(this.file)) {
        const obj = JSON.parse(readFileSync(this.file, 'utf8').replace(/\r\n/g, '\n'));
        if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') this.cache.set(k, v);
      }
    } catch { /* 文件损坏，空 vault 起步 */ }
    return this.cache;
  }
  private flush(): void {
    if (!this.cache) return;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.cache)), 'utf8');
    renameSync(tmp, this.file);
  }
  set(k: string, v: string): void { this.load().set(k, v); this.flush(); }
  get(k: string): string | undefined { return this.load().get(k); }
  delete(k: string): void { this.load().delete(k); this.flush(); }
}

export interface ProviderInstance {
  id: string; name: string; kind: 'anthropic' | 'openai-compat' | 'gemini' | 'ollama';
  baseUrl?: string; modelId: string;
  /** M4.5 Task 3：手动 contextWindow（可选），查询优先级最高。用户修正目录错误值的终极兜底。
   *  F01 起只作用于本实例（运行时按实例解析，不再按 modelId 全局生效）；手改的非法值由 normalizeInstanceOverrides 忽略并报出。 */
  contextWindow?: number;
  /** N21：本配置对应的 models.dev 服务商；只影响目录资料，不改变请求地址。 */
  catalogProviderId?: string;
  /** F01：手动输出上限（max_tokens），只作用于本实例。 */
  maxOutputTokens?: number;
  /** F01：手动能力修正，只作用于本实例；不能打开应用尚未实现的传输（音视频、Ollama 的 PDF 原件、媒体生成）。 */
  capabilityOverrides?: CapabilityOverrides;
}

export interface ModelGroup {
  id: string; name: string; memberIds: string[]; createdAt: number;
}

interface ConfigFile { providers: ProviderInstance[]; defaultProviderId?: string; modelGroups?: ModelGroup[]; prompt?: { bridgeSection?: 'full' | 'minimal' | 'off'; discipline?: { toolUseEnforcement?: boolean } } }

export class ProviderStore {
  private file: string;
  private cfg: ConfigFile;

  constructor(configDir: string, private vault: SecretVault) {
    this.file = join(configDir, 'providers.json');
    this.cfg = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as ConfigFile : { providers: [] };
  }

  private save(): void {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.cfg, null, 2), 'utf8');
    renameSync(tmp, this.file); // 原子写（对齐 OpenMinis servers.json 模式）
  }

  list(): (ProviderInstance & { hasApiKey: boolean })[] {
    return this.cfg.providers.map(p => ({ ...p, hasApiKey: this.vault.get(`provider:${p.id}`) !== undefined }));
  }

  /** 单个实例的配置副本（不含密钥）；运行时解析模型规格用。 */
  get(id: string): ProviderInstance | undefined {
    const p = this.cfg.providers.find(x => x.id === id);
    return p ? { ...p, ...(p.capabilityOverrides ? { capabilityOverrides: { ...p.capabilityOverrides } } : {}) } : undefined;
  }

  create(inst: Omit<ProviderInstance, 'id'>, apiKey?: string): ProviderInstance {
    const full: ProviderInstance = { ...inst, id: randomUUID().toUpperCase() };
    this.cfg.providers.push(full);
    if (apiKey) this.vault.set(`provider:${full.id}`, apiKey); // Ollama 可免 key
    if (!this.cfg.defaultProviderId) this.cfg.defaultProviderId = full.id;
    this.save();
    return full;
  }

  update(id: string, patch: Partial<Omit<ProviderInstance, 'id'>> & { apiKey?: string }): void {
    const p = this.cfg.providers.find(x => x.id === id);
    if (!p) throw new Error(`provider 不存在: ${id}`);
    const { apiKey, ...rest } = patch;
    Object.assign(p, rest);
    if (apiKey !== undefined) this.vault.set(`provider:${id}`, apiKey);
    this.save();
  }

  delete(id: string): void {
    this.cfg.providers = this.cfg.providers.filter(x => x.id !== id);
    if (this.cfg.defaultProviderId === id) this.cfg.defaultProviderId = this.cfg.providers[0]?.id;
    this.vault.delete(`provider:${id}`);
    this.save();
  }

  getDefaultId(): string | undefined { return this.cfg.defaultProviderId; }
  setDefaultId(id: string): void { this.cfg.defaultProviderId = id; this.save(); }

  /** M4 Task 2：读取提示层配置（providers.json prompt 段）。 */
  getPromptConfig(): { bridgeSection?: 'full' | 'minimal' | 'off'; discipline?: { toolUseEnforcement?: boolean } } {
    return this.cfg.prompt ?? {};
  }

  instantiate(id: string): AgentProvider {
    const p = this.cfg.providers.find(x => x.id === id);
    if (!p) throw new Error(`provider 不存在: ${id}`);
    const apiKey = this.vault.get(`provider:${id}`);
    switch (p.kind) {
      case 'anthropic':
        if (apiKey === undefined) throw new Error(`provider 缺少密钥: ${p.name}`);
        return new AnthropicProvider({ apiKey, modelId: p.modelId, baseUrl: p.baseUrl });
      case 'gemini':
        if (apiKey === undefined) throw new Error(`provider 缺少密钥: ${p.name}`);
        return new GeminiProvider({ apiKey, modelId: p.modelId, baseUrl: p.baseUrl });
      case 'ollama':
        // 本地端点免 key；reasoning_effort 字段 Ollama 的 OpenAI 兼容端点不认识（会 400），预设不发
        return new OpenAIProvider({ apiKey: apiKey ?? '', modelId: p.modelId, baseUrl: p.baseUrl ?? 'http://localhost:11434/v1', compat: { reasoningEffort: false } });
      default: // openai-compat
        if (apiKey === undefined) throw new Error(`provider 缺少密钥: ${p.name}`);
        return new OpenAIProvider({ apiKey, modelId: p.modelId, baseUrl: p.baseUrl ?? 'https://api.openai.com/v1' });
    }
  }

  /** 拉取端点可用模型列表（设置页「获取列表」）。
   *  有 id：kind/baseUrl 取实例值，密钥从 vault 内部读取——只进请求头，不进返回值与任何日志
   *  （维持「密钥绝不回显」封装，不新增公开的 key 读取方法）。
   *  无 id：「新建未保存」场景，用表单临时传入的 kind/baseUrl/apiKey——与 create 走同一信任边界。 */
  async fetchModels(p: { id?: string; kind?: ProviderInstance['kind']; baseUrl?: string; apiKey?: string }, fetchImpl?: FetchLike): Promise<string[]> {
    if (p.id !== undefined) {
      const inst = this.cfg.providers.find(x => x.id === p.id);
      if (!inst) throw new Error(`provider 不存在: ${p.id}`);
      return fetchModelList({ kind: inst.kind, baseUrl: inst.baseUrl, apiKey: this.vault.get(`provider:${p.id}`), fetchImpl });
    }
    if (!p.kind) throw new Error('缺少 provider 类型');
    return fetchModelList({ kind: p.kind, baseUrl: p.baseUrl, apiKey: p.apiKey, fetchImpl });
  }

  // ── ModelGroup CRUD ──

  createGroup(name: string, memberIds: string[]): ModelGroup {
    const g: ModelGroup = { id: randomUUID().toUpperCase(), name, memberIds: [...memberIds], createdAt: Date.now() / 1000 };
    if (!this.cfg.modelGroups) this.cfg.modelGroups = [];
    this.cfg.modelGroups.push(g);
    this.save();
    return g;
  }

  listGroups(): ModelGroup[] {
    return this.cfg.modelGroups ?? [];
  }

  getGroup(id: string): ModelGroup | undefined {
    return this.cfg.modelGroups?.find(g => g.id === id);
  }

  updateGroup(id: string, patch: { name?: string; memberIds?: string[] }): void {
    const g = this.cfg.modelGroups?.find(x => x.id === id);
    if (!g) throw new Error(`模型组不存在: ${id}`);
    if (typeof patch.name === 'string' && patch.name.trim()) g.name = patch.name.trim();
    if (patch.memberIds !== undefined) g.memberIds = [...patch.memberIds];
    this.save();
  }

  deleteGroup(id: string): void {
    if (!this.cfg.modelGroups) return;
    this.cfg.modelGroups = this.cfg.modelGroups.filter(g => g.id !== id);
    this.save();
  }

  /**
   * 解析模型组成员，跳过已被 delete 的 provider 实例（静默跳过，不抛错）。
   * 全部失效时返回空数组。调用方（Agent 循环降级链）据此决定是否降级。
   */
  resolveGroupMembers(groupId: string): { instance: ProviderInstance; instantiate(): AgentProvider }[] {
    const g = this.getGroup(groupId);
    if (!g) return [];
    const out: { instance: ProviderInstance; instantiate(): AgentProvider }[] = [];
    for (const mid of g.memberIds) {
      const p = this.cfg.providers.find(x => x.id === mid);
      if (!p) continue; // 已被删除，跳过
      out.push({ instance: p, instantiate: () => this.instantiate(mid) });
    }
    return out;
  }
}
