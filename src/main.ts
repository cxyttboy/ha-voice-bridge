/// <reference types="@songloft/plugin-sdk" />
//
// HA语音桥 v1.7.6 —— 本地优先、LLM 兜底、手动路由可控（关键词与实体双向通配符）、提示词设备裁剪的轻量 Home Assistant 语音桥插件
//
// 职责：接收智能音箱插件通过「对话 Webhook」推送的语音文本，
//   1) 实时拉取 HA 实体列表（带缓存）
//   2) 交给 OpenAI 兼容 LLM 做意图解析，直接从实体列表里选出 entity_id + service
//   3) 用 HA 长期令牌直接调用 HA REST API 执行，不依赖 webhook 自动化
//   4) LLM 不可用时回退到内置关键词规则引擎（保证基本可用）
//
// v1.2.0 新增 WebView 配置页：直接在插件界面里改 LLM / HA 参数并保存。
// v1.3.0 修正规则引擎：补 water_heater（燃气热水器）域；规则兜底优先按实体名直连 HA；
//         LLM 无意图时不再直接放弃，继续走规则兜底。
// v1.3.1 修正 /test 提示：区分"LLM 未配置"与"HA 令牌未配置导致 LLM 未启用"。
// v1.4.0 语音闭环：识别到控制意图后调用智能音箱插件 /mina/interrupt 打断小爱默认回答，
//         执行 HA 成功后调用 /mina/tts 播报自定义反馈（失败也播报简短提示）。
// v1.5.0 排除米家集成实体（Xiaomi Home 等 _cn_ / xiaomi_ 前缀），避免米家与小爱双份控制；
//         新增最近 10 次控制解析记录（内存 + storage 持久化）。
// v1.5.1 修复米家漏判：改为按设备名主干匹配，不再要求语音推断的 domain 与实体 domain 一致
//         （如"主卧灯"实际是 switch/button 域，而非 light），避免漏排除后走 legacy webhook 双份控制。
// v1.6.0 配置页大模型区域新增：拉取在线模型列表、厂商额度监测链接、剩余免费额度估算。
// v1.6.1 模型区改为参考智能音箱插件布局（默认模型下拉 + 检测连接与获取模型 + 连接延迟）；
//         厂商无公开额度 API，改为记录最近 7 天实际 token 消耗（按日持久化）。
// v1.7.0 本地优先路由：米家/明确非控制意图/高置信度简单命令全部本地处理，零 token；
//         仅规则无法确定的复杂语句才调用大模型，显著省额度。配置 local_fast_path 可关闭。
// v1.7.1 音乐彻底放行：音乐/点歌/音频娱乐类语音一律不打断、不控 HA、不播报、不烧 token，
//         全部交给 Songloft 上的音乐插件（如 miot 的音乐投放）处理，避免与音乐播放冲突。
//         解析记录扩到 20 条，并新增清晰的「路线」字段（本地直连/大模型/音乐放行/米家跳过等）。
//
// payload（智能音箱插件推送）：
//   { messages: [ { message: { timestamp_ms, response: { answer: [ { question, content } ] } } } ] }
//   用户语音 = answer[].question
//
import type { HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk';

// ============ 配置（storage 键 ha_bridge_cfg 覆盖内置默认）============
type LlmProvider = 'qwen' | 'doubao' | 'custom';

// 内置预设：只填 provider + api_key，base/model 自动带出
const PROVIDER_PRESETS: Record<string, { name: string; base: string; model: string }> = {
  qwen:   { name: '通义千问(阿里云百炼)', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  doubao: { name: '豆包(火山方舟)',       base: 'https://ark.cn-beijing.volces.com/api/v3',         model: 'doubao-seed-2-1-pro-260915' },
};

// v1.6.0：厂商额度监测入口。两家厂商都没有公开的"剩余免费额度"查询 API，
// 只能给出控制台直达链接；插件侧用实际 token 消耗做估算。
const PROVIDER_MONITOR: Record<string, { consoleUrl: string; quotaUrl: string; hint: string }> = {
  qwen: {
    consoleUrl: 'https://bailian.console.aliyun.com/?tab=model#/model-market',
    quotaUrl: 'https://bailian.console.aliyun.com/?tab=model#/model-market',
    hint: '百炼控制台 → 模型广场 → 选择模型 → 查看详情，可看免费总额度、剩余额度与到期时间。',
  },
  doubao: {
    consoleUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/model',
    quotaUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/usage',
    hint: '火山方舟控制台 → 开通管理 / 用量统计，查看各模型免费额度及抵扣情况。',
  },
  custom: {
    consoleUrl: '',
    quotaUrl: '',
    hint: '自定义 OpenAI 兼容服务：请到服务商控制台查看额度；插件仍会统计实际 token 消耗。',
  },
};

interface BridgeConfig {
  enabled: boolean;
  // LLM（OpenAI 兼容）
  llm_provider: LlmProvider; // qwen / doubao / custom
  llm_base_url: string;      // 例 https://dashscope.aliyuncs.com/compatible-mode/v1
  llm_api_key: string;
  llm_model: string;         // 例 qwen-plus / doubao-seed-2-1-pro-260915
  llm_free_quota_tokens: number; // v1.6.0：厂商赠送的免费额度总量（tokens），0=未填写
  llm_timeout_ms: number;
  temperature: number;
  // HA REST API
  ha_base_url: string;       // 例 http://homeassistant.local:8123
  ha_token: string;          // HA 长期访问令牌（Bearer）
  entity_ttl_ms: number;     // 实体列表缓存时长
  // 兼容旧 webhook（规则引擎 fallback 用）
  ha_url: string;
  legacy_token: string;
  mode: 'llm' | 'rule';      // llm=大模型兜底（默认），rule=纯关键词规则
  local_fast_path: boolean;  // v1.7.0：简单命令本地直连，不调用 LLM（零 token）
  // v1.7.4：手动路由控制
  route_priority: 'local' | 'llm'; // 全局优先路线：local=本地优先（默认），llm=大模型优先
  force_llm_keywords: string;     // 命中即强制走大模型（逗号分隔）
  force_local_keywords: string;   // 命中即强制走本地规则直连（逗号分隔）
  entity_bindings: string;        // 指定实体：每行「关键词 => entity_id」或「关键词 => entity_id|service」
  dedup_window_ms: number;
  wake_required: boolean;
  // v1.4.0 语音闭环（智能音箱插件 miot）
  songloft_base_url: string; // 例 http://songloft.local:58091
  songloft_token: string;    // Songloft 永久访问 Token，用于 interrupt / tts
  interrupt_xiaoai: boolean; // 控制意图命中后打断小爱默认回答
  voice_feedback: boolean;   // HA 执行后用音箱播报反馈
  // v1.7.1 音乐放行：音乐类语音交给 Songloft 音乐插件，本插件完全不介入
  music_passthrough: boolean;
  music_keywords: string;    // 额外音乐关键词（逗号分隔），用于扩展放行的说法
  // v1.5.0 米家实体排除
  exclude_mijia: boolean;    // 排除 Xiaomi Home / 米家集成实体，避免重复控制
  mijia_keywords: string;    // 额外排除关键词（逗号分隔，匹配 entity_id 或友好名）
}
const DEFAULT_CONFIG: BridgeConfig = {
  enabled: true,
  llm_provider: 'qwen',
  llm_base_url: '',
  llm_api_key: '',
  llm_model: '',
  llm_free_quota_tokens: 0,
  llm_timeout_ms: 20000,
  temperature: 0,
  ha_base_url: 'http://homeassistant.local:8123',
  ha_token: '',
  entity_ttl_ms: 300000,
  ha_url: '',
  legacy_token: '',
  mode: 'llm',
  local_fast_path: true,
  route_priority: 'local',
  force_llm_keywords: '',
  force_local_keywords: '',
  entity_bindings: '',
  dedup_window_ms: 4000,
  wake_required: false,
  songloft_base_url: 'http://songloft.local:58091',
  songloft_token: '',
  interrupt_xiaoai: true,
  voice_feedback: true,
  music_passthrough: true,
  music_keywords: '',
  exclude_mijia: true,
  mijia_keywords: '',
};
const STORAGE_KEY = 'ha_bridge_cfg';
const HISTORY_STORAGE_KEY = 'ha_bridge_history';
const HISTORY_LIMIT = 20;

async function loadConfig(): Promise<BridgeConfig> {
  let cfg: BridgeConfig;
  try {
    const stored = await songloft.storage.get(STORAGE_KEY) as Partial<BridgeConfig> | null;
    cfg = { ...DEFAULT_CONFIG, ...(stored && typeof stored === 'object' ? stored : {}) };
  } catch {
    cfg = { ...DEFAULT_CONFIG };
  }
  // 预设厂商：base/model 未填时自动带出
  const preset = PROVIDER_PRESETS[cfg.llm_provider];
  if (preset && cfg.llm_provider !== 'custom') {
    if (!cfg.llm_base_url) cfg.llm_base_url = preset.base;
    if (!cfg.llm_model) cfg.llm_model = preset.model;
  }
  return cfg;
}

// ============ HA 实体列表（实时拉取 + 缓存）============
interface HaEntity {
  entity_id: string;
  friendly_name: string;
  domain: string;
}
const CONTROL_DOMAINS = new Set([
  'light', 'cover', 'climate', 'fan', 'switch', 'media_player',
  'button', 'scene', 'script', 'input_boolean', 'valve',
  'water_heater', 'vacuum', 'lock', 'humidifier',
]);

// v1.5.0：米家集成识别（通用规则，覆盖 HA 中主流米家集成）
//  - Xiaomi Home (xiaomi_home)：<model>_cn_<did>_...，如 xiaomi_cn_xxx / shhf_cn_xxx / novo_cn_xxx
//  - Xiaomi Miot Auto (xiaomi_miot)：<model>__<prop> 双下划线，或 xiaomi_/miio_ 前缀
//  - 官方 miio / xiaomi / xiaomi_ble：miio_* / xiaomi_* / lumi_* / yeelink_* 等
// 这些设备小爱音箱本身就能控制，插件若再控制一次会造成双份动作，故统一排除。
const MIJIA_ID_PATTERNS: RegExp[] = [
  /_cn_(proxy_)?\d{5,}/i,        // Xiaomi Home：<model>_cn_<数字设备ID>...（避免误伤 tcl_xxx_cn_yyy 等其他集成）
  /__/,                          // Xiaomi Miot Auto 的 model__prop 命名
  /^(xiaomi|miio|mijia|lumi|yeelink|yeelight|roborock|dreame|viomi|chuangmi|cuco|qingping|miaomiaoce|shhf|novo|dooya|lemesh|linp|bean|qdhkl|yutai|cddz)[_-]/i,
  /(^|[_-])(xiaomi|miio|mijia)([_-]|$)/i,
];
const MIJIA_NAME_WORDS = ['米家', '小米', 'xiaomi', 'mi home', 'miio', 'aqara', '绿米', 'yeelight', 'roborock', 'dreame', '追觅'];
function isMijiaEntity(entityId: string, friendly: string, cfg: BridgeConfig): boolean {
  const obj = String(entityId || '').split('.').slice(1).join('.').toLowerCase();
  const name = String(friendly || '').toLowerCase();
  if (MIJIA_ID_PATTERNS.some(re => re.test(obj))) return true;
  if (MIJIA_NAME_WORDS.some(w => name.includes(w))) return true;
  const extra = String(cfg.mijia_keywords || '').split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (extra.some(w => obj.includes(w) || name.includes(w))) return true;
  return false;
}

let entityCache: { list: HaEntity[]; excluded: HaEntity[]; ts: number } | null = null;

function parseBody(body: unknown): any {
  if (typeof body === 'string') return JSON.parse(body);
  if (body instanceof Uint8Array) return JSON.parse(String.fromCharCode.apply(null, Array.from(body)));
  return body;
}

async function fetchEntities(cfg: BridgeConfig, force = false): Promise<HaEntity[]> {
  if (!force && entityCache && Date.now() - entityCache.ts < cfg.entity_ttl_ms) {
    return entityCache.list;
  }
  if (!cfg.ha_token) throw new Error('HA 长期令牌未配置（ha_token）');
  const resp = await fetch(`${cfg.ha_base_url}/api/states`, {
    headers: { Authorization: `Bearer ${cfg.ha_token}`, 'X-Fetch-Timeout-Ms': '12000' },
  });
  if (!resp.ok) throw new Error(`HA /api/states HTTP ${resp.status}`);
  const states = await resp.json() as any[];
  const list: HaEntity[] = [];
  const excluded: HaEntity[] = [];
  for (const s of states) {
    const domain = String(s?.entity_id || '').split('.')[0];
    if (!CONTROL_DOMAINS.has(domain)) continue;
    const friendly = String(s?.attributes?.friendly_name || String(s?.entity_id || '').split('.').slice(1).join('.'));
    const e: HaEntity = { entity_id: s.entity_id, friendly_name: friendly, domain };
    if (cfg.exclude_mijia !== false && isMijiaEntity(s.entity_id, friendly, cfg)) {
      excluded.push(e);
    } else {
      list.push(e);
    }
  }
  entityCache = { list, excluded, ts: Date.now() };
  songloft.log.info(`[HAVB] 实体列表已刷新，可控 ${list.length} 个，已排除米家 ${excluded.length} 个`);
  return list;
}

// 被排除的米家实体列表（用于 /status 展示与 miji 命中提示）
async function excludedEntities(cfg: BridgeConfig): Promise<HaEntity[]> {
  if (entityCache && Date.now() - entityCache.ts < cfg.entity_ttl_ms) return entityCache.excluded;
  try { await fetchEntities(cfg); } catch { /* 保留旧缓存 */ }
  return entityCache?.excluded || [];
}

// ============ LLM 意图解析 ============
interface LlmCommand {
  entity_id: string;
  domain: string;
  service: string;
  service_data: Record<string, unknown>;
  confidence: number;
  reason: string;
}

// v1.7.2：LLM 提示词只带与当前语句相关的设备，避免整库实体把 prompt token 撑爆。
// 实体很多时，全量列表既贵又容易让模型选错；这里按房间、设备域、名称重合度做轻量裁剪。
const LLM_ENTITY_LIMIT = 40;

function selectRelevantEntities(q: string, entities: HaEntity[], limit = LLM_ENTITY_LIMIT): HaEntity[] {
  if (entities.length <= limit) return entities;
  const text = String(q || '')
    .replace(/^(你好小爱|小爱同学|小爱|小智)/, '')
    .toLowerCase();
  if (!text) return entities.slice(0, limit);

  const rooms = ROOM_WORDS.filter(w => text.includes(w.toLowerCase()));
  const domains = new Set<string>();
  for (const rule of DOMAIN_KEYWORDS) {
    if (rule.words.some(w => text.includes(w.toLowerCase()))) domains.add(rule.domain);
  }

  const scored = entities.map(entity => {
    const name = String(entity.friendly_name || '').toLowerCase();
    const id = String(entity.entity_id || '').toLowerCase();
    const full = `${name} ${id}`;
    let score = 0;
    if (name && (text.includes(name) || name.includes(text))) score += 12;
    for (const room of rooms) if (full.includes(room.toLowerCase())) score += 4;
    for (const domain of domains) {
      if (id.startsWith(`${domain}.`) || full.includes(domain)) score += 5;
    }
    const grams = new Set<string>();
    for (let i = 0; i < name.length - 1; i++) grams.add(name.slice(i, i + 2));
    let overlap = 0;
    for (const gram of grams) if (text.includes(gram)) overlap++;
    score += Math.min(overlap, 3);
    return { entity, score };
  }).filter(item => item.score > 0);

  if (!scored.length) return entities.slice(0, limit);
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(item => item.entity);
}

function buildSystemPrompt(entities: HaEntity[]): string {
  const lines = entities.map(e => `${e.entity_id} | ${e.friendly_name}`).join('\n');
  return `你是 Home Assistant 智能家居语音控制解析器。用户说一句中文，你从下面的设备列表中选出要控制的设备，输出严格 JSON。

只输出一个 JSON 对象，不要任何解释文字、不要 markdown 代码块。格式：
{"entity_id":"...","domain":"...","service":"...","service_data":{},"confidence":0.9,"reason":"..."}

硬性规则：
1. entity_id 必须来自下面的设备列表，禁止编造或改写。若没有合适设备，entity_id 填空字符串。
2. domain 必须与 entity_id 中"."前面的部分一致。
3. service 从这些里选：
   - light: turn_on / turn_off / toggle（亮度用 turn_on 且 service_data 带 brightness_pct: 0-100）
   - cover: open_cover / close_cover / stop_cover / set_cover_position（位置用 position: 0-100，0=全关 100=全开）
   - climate: turn_on / turn_off / set_temperature（带 temperature: 16-32）
   - fan: turn_on / turn_off / set_percentage（带 percentage: 0-100）
   - water_heater: turn_on / turn_off / set_temperature（带 temperature: 35-65；"燃气热水器"/"热水器"属于此域）
   - switch / input_boolean: turn_on / turn_off / toggle
   - media_player: media_play / media_pause / media_stop / volume_set（带 volume_level: 0-1）
   - scene / script / button: turn_on
4. service_data 放参数，如 {"brightness_pct":50}、{"position":30}、{"temperature":26}。无参数用 {}。
   注意 HA 的真实服务名是 cover.set_cover_position，不是 set_position；light 调亮度是 turn_on + brightness_pct，不是 set_brightness。
5. 若不是家电控制意图（闲聊、音乐播放、查天气、定时器等），输出 {"entity_id":"","domain":"","service":"","service_data":{},"confidence":0,"reason":"非控制意图"}。
6. confidence 取值 0-1。设备名不确定时不要猜，confidence 给低分并 entity_id 留空。
7. "调暗一点/亮一点"这类相对调整：亮度可给默认 30 / 80，并在 reason 说明。
8. 中文数字请转成阿拉伯数字。

可控设备列表（entity_id | 名称）：
${lines}`;
}

async function parseWithLLM(text: string, cfg: BridgeConfig, entities: HaEntity[]): Promise<LlmCommand | null> {
  if (!cfg.llm_base_url || !cfg.llm_api_key || !cfg.llm_model) {
    throw new Error('LLM 未配置完整（llm_base_url / llm_api_key / llm_model）');
  }
  const relevant = selectRelevantEntities(text, entities);
  songloft.log.info(`[HAVB] LLM 设备裁剪：${entities.length} → ${relevant.length}（上限 ${LLM_ENTITY_LIMIT}）`);
  const body: any = {
    model: cfg.llm_model,
    messages: [
      { role: 'system', content: buildSystemPrompt(relevant) },
      { role: 'user', content: text },
    ],
    temperature: cfg.temperature ?? 0,
    stream: false,
  };
  // 关闭深度思考：语音控制要快，思考模式又慢又贵
  if (cfg.llm_provider === 'doubao') {
    body.thinking = { type: 'disabled' };
  } else if (cfg.llm_provider === 'qwen') {
    body.enable_thinking = false;
  }
  // 优先请求 JSON 模式；部分兼容 API 不支持 response_format，失败后去掉重试
  let resp = await fetch(`${cfg.llm_base_url}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.llm_api_key}`,
      'X-Fetch-Timeout-Ms': String(cfg.llm_timeout_ms),
    },
    body: JSON.stringify({ ...body, response_format: { type: 'json_object' } }),
  });
  if (!resp.ok) {
    const detail = (await resp.text().catch(() => '')).slice(0, 200);
    if (resp.status === 400 || resp.status === 422) {
      resp = await fetch(`${cfg.llm_base_url}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.llm_api_key}`, 'X-Fetch-Timeout-Ms': String(cfg.llm_timeout_ms) },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 200)}`);
    } else {
      throw new Error(`LLM HTTP ${resp.status}: ${detail}`);
    }
  }
  const data = await resp.json() as any;
  // v1.6.0：累计本次实际消耗，供"剩余免费额度"估算使用
  if (data?.usage) recordLlmUsage(cfg.llm_model, data.usage);
  let content = String(data?.choices?.[0]?.message?.content || '').trim();
  content = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!content) return null;
  let cmd: LlmCommand;
  try {
    cmd = JSON.parse(content) as LlmCommand;
  } catch {
    // 尝试从文本里截取第一个 JSON 对象
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { cmd = JSON.parse(m[0]) as LlmCommand; } catch { return null; }
  }
  if (!cmd.entity_id || !cmd.domain || !cmd.service) return null;
  if (typeof cmd.confidence === 'number' && cmd.confidence < 0.5) return null;
  // 校验 entity_id 必须在列表内（防幻觉）
  if (!entities.some(e => e.entity_id === cmd.entity_id)) return null;
  if (!cmd.domain) cmd.domain = cmd.entity_id.split('.')[0];
  if (!cmd.service_data || typeof cmd.service_data !== 'object') cmd.service_data = {};
  return cmd;
}

async function callHAService(cmd: LlmCommand, cfg: BridgeConfig): Promise<boolean> {
  const url = `${cfg.ha_base_url}/api/services/${cmd.domain}/${cmd.service}`;
  const payload = { entity_id: cmd.entity_id, ...cmd.service_data };
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.ha_token}`, 'X-Fetch-Timeout-Ms': '12000' },
      body: JSON.stringify(payload),
    });
    const txt = (await resp.text().catch(() => '')).slice(0, 200);
    songloft.log.info(`[HAVB] HA service ${cmd.domain}.${cmd.service} ${cmd.entity_id} -> ${resp.status} ${txt}`);
    return resp.ok;
  } catch (e) {
    songloft.log.warn(`[HAVB] HA service 调用失败: ${String(e)}`);
    return false;
  }
}

// ============ v1.4.0：小爱回答打断 + 语音反馈 ============
interface VoiceTarget { account_id: string; device_id: string; device_name?: string; }

async function callMiot(endpoint: 'interrupt' | 'tts', payload: Record<string, unknown>, cfg: BridgeConfig): Promise<{ ok: boolean; status: number; body: string }> {
  if (!cfg.songloft_token) return { ok: false, status: 0, body: 'Songloft token 未配置' };
  const base = String(cfg.songloft_base_url || '').replace(/\/$/, '');
  const url = `${base}/api/v1/jsplugin/miot/mina/${endpoint}`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.songloft_token}`,
        'X-Fetch-Timeout-Ms': '15000',
      },
      body: JSON.stringify(payload),
    });
    const txt = (await resp.text().catch(() => '')).slice(0, 300);
    songloft.log.info(`[HAVB] miot/${endpoint} -> HTTP ${resp.status} ${txt}`);
    return { ok: resp.ok, status: resp.status, body: txt };
  } catch (e) {
    songloft.log.warn(`[HAVB] miot/${endpoint} 调用失败: ${String(e)}`);
    return { ok: false, status: 0, body: String(e) };
  }
}

async function interruptXiaoai(target: VoiceTarget, cfg: BridgeConfig): Promise<boolean> {
  if (!cfg.interrupt_xiaoai) return false;
  if (!target.account_id || !target.device_id) return false;
  const r = await callMiot('interrupt', { account_id: target.account_id, device_id: target.device_id }, cfg);
  if (r.ok) stat.interrupted++;
  return r.ok;
}

function entityName(entities: HaEntity[], entity_id: string): string {
  const hit = entities.find(e => e.entity_id === entity_id);
  if (hit) return hit.friendly_name;
  const tail = String(entity_id || '').split('.').slice(1).join('.');
  return tail || '设备';
}

function feedbackText(cmd: LlmCommand, name: string, ok: boolean): string {
  if (!ok) return `${name}控制失败，请稍后再试`;
  const d = cmd.service_data || {};
  const num = (v: unknown) => (typeof v === 'number' || typeof v === 'string') && v !== '' ? String(v) : '';
  if (cmd.domain === 'light' && num(d.brightness_pct)) return `已将${name}亮度设为${d.brightness_pct}%`;
  if (cmd.domain === 'fan' && num(d.percentage)) return `已将${name}风速设为${d.percentage}%`;
  switch (cmd.service) {
    case 'turn_on': return `已打开${name}`;
    case 'turn_off': return `已关闭${name}`;
    case 'toggle': return `已切换${name}`;
    case 'open_cover': return `已打开${name}`;
    case 'close_cover': return `已关闭${name}`;
    case 'stop_cover': return `已停止${name}`;
    case 'set_cover_position': return `已将${name}调到${d.position}%`;
    case 'set_temperature': return `已将${name}调到${d.temperature}度`;
    case 'media_play': return `已播放${name}`;
    case 'media_pause': return `已暂停${name}`;
    case 'media_stop': return `已停止${name}`;
    case 'volume_set': return `已将${name}音量调整为${Math.round(Number(d.volume_level || 0) * 100)}%`;
    case 'start': return `已启动${name}`;
    case 'stop': return `已停止${name}`;
    case 'return_to_base': return `已让${name}回充`;
    case 'lock': return `已锁定${name}`;
    case 'unlock': return `已解锁${name}`;
    default: return `已执行${name}控制`;
  }
}

async function speakFeedback(cmd: LlmCommand, name: string, ok: boolean, target: VoiceTarget, cfg: BridgeConfig): Promise<void> {
  if (!cfg.voice_feedback) return;
  if (!target.account_id || !target.device_id) return;
  const text = feedbackText(cmd, name, ok);
  const r = await callMiot('tts', { account_id: target.account_id, device_id: target.device_id, text }, cfg);
  if (r.ok) stat.feedback++;
}

// ============ 关键词规则引擎（LLM 不可用时兜底）============
interface HaCommand {
  domain: string;
  service: string;
  device: string;
  value: string;
  entity_id?: string;       // v1.3.0：命中实体列表后直接带上，优先走 HA REST API
  service_data?: Record<string, unknown>;
}
interface ParseResult { command: HaCommand | null; reason: string; }
const WAKE_WORDS = ['小爱同学', '小爱', '小智', '你好小爱'];
const DOMAIN_KEYWORDS: Array<{ domain: string; words: string[] }> = [
  { domain: 'light', words: ['灯', '灯光', '照明', '台灯', '吊灯', '吸顶灯', '射灯', '氛围灯', '夜灯'] },
  { domain: 'cover', words: ['窗帘', '卷帘', '百叶', '遮阳'] },
  { domain: 'climate', words: ['空调', '冷气', '暖气', '温度', '制冷', '制热'] },
  // v1.7.3：零冷水是独立于热水器本体的 switch 开关，必须排在 water_heater 之前，
  // 否则「打开燃气热水器零冷水」会先命中 water_heater 域而误开热水器本体。
  // 具体实体由 resolveRuleEntity 按友好名称精确匹配（零冷水 / 零冷水(点动)）。
  { domain: 'switch', words: ['零冷水点动', '零冷水'] },
  // v1.3.0：燃气热水器 / 电热水器 都属于 HA 的 water_heater 域，必须排在 switch 之前
  { domain: 'water_heater', words: ['燃气热水器', '电热水器', '热水器', '洗澡水', '沐浴'] },
  { domain: 'fan', words: ['风扇', '电风扇', '循环扇', '换气扇'] },
  { domain: 'switch', words: ['插座', '开关', '排插', '电源'] },
  { domain: 'media_player', words: ['电视', '音响', '音箱', '播放器', '投影'] },
];
// v1.7.0：音乐/点歌提示词。"音量"不再列入——它也可能是 media_player 音量控制，不能一律当音乐跳过。
const MUSIC_HINTS = ['唱歌', '听歌', '下一首', '上一首', '切歌', '歌单', '音乐', '点歌', '来一首', '来首', '放一首', '放首', '唱首'];
const ROOM_WORDS = ['客厅', '卧室', '主卧', '次卧', '书房', '厨房', '餐厅', '卫生间', '浴室', '阳台', '走廊', '玄关', '儿童房', '床头', '沙发'];
const CN_DIGITS: Record<string, number> = { 零:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
function cnToNumber(s: string): number | null {
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s === '十') return 10;
  if (s.includes('十')) {
    const parts = s.split('十');
    return (parts[0] ? (CN_DIGITS[parts[0]] ?? 1) : 1) * 10 + (parts[1] ? (CN_DIGITS[parts[1]] ?? 0) : 0);
  }
  if (s.length === 1 && CN_DIGITS[s] !== undefined) return CN_DIGITS[s];
  return null;
}

// v1.3.0：把口语设备名映射到 HA 实体列表，解决关键词表覆盖不全的问题
function normalizeName(s: unknown): string {
  return String(s || '').replace(/[的\s（）()]/g, '').toLowerCase();
}
function resolveRuleEntity(text: string, domain: string, device: string, entities?: HaEntity[]): HaEntity | undefined {
  if (!entities || entities.length === 0) return undefined;
  const candidates = entities.filter(e => e.domain === domain);
  if (candidates.length === 0) return undefined;
  const dev = normalizeName(device);
  const raw = normalizeName(text);
  // 1) 名称完全相等最可靠
  let hit = candidates.find(e => normalizeName(e.friendly_name) === dev)
         || candidates.find(e => normalizeName(e.friendly_name) === raw);
  if (hit) return hit;
  // 2) 包含关系：优先名字更长的具体设备，避免"热水器"误命中模糊项
  const scored = candidates
    .map(e => {
      const f = normalizeName(e.friendly_name);
      let score = 0;
      if (dev && (f.includes(dev) || dev.includes(f))) score = Math.min(f.length, dev.length) + (f === dev ? 1000 : 0);
      if (raw && f && f.includes(raw)) score = Math.max(score, raw.length + 100);
      return { e, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored[0]?.e;
}
function buildRuleServiceData(cmd: HaCommand): Record<string, unknown> {
  const v = Number(cmd.value);
  if (cmd.domain === 'light' && cmd.service === 'set_brightness') {
    return { brightness_pct: Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 80 };
  }
  if (cmd.domain === 'cover' && cmd.service === 'set_position' && Number.isFinite(v)) {
    return { position: Math.max(0, Math.min(100, v)) };
  }
  if (cmd.domain === 'climate' && cmd.service === 'set_temperature' && Number.isFinite(v)) {
    return { temperature: Math.max(16, Math.min(32, v)) };
  }
  if (cmd.domain === 'water_heater' && cmd.service === 'set_temperature' && Number.isFinite(v)) {
    return { temperature: Math.max(35, Math.min(65, v)) };
  }
  if (cmd.domain === 'fan' && cmd.service === 'set_percentage' && Number.isFinite(v)) {
    return { percentage: Math.max(0, Math.min(100, v)) };
  }
  return {};
}
// 规则结果 -> LLM 同构命令，便于统一走 HA REST API
function ruleToCommand(parsed: ParseResult): LlmCommand | null {
  const c = parsed.command;
  if (!c?.entity_id) return null;
  let service = c.service;
  // HA 真实服务名修正
  if (c.domain === 'light' && service === 'set_brightness') service = 'turn_on';
  if (c.domain === 'cover' && service === 'set_position') service = 'set_cover_position';
  return {
    entity_id: c.entity_id,
    domain: c.domain,
    service,
    service_data: c.service_data || {},
    confidence: 0.8,
    reason: parsed.reason,
  };
}
async function entitiesForRule(cfg: BridgeConfig): Promise<HaEntity[]> {
  if (entityCache && Date.now() - entityCache.ts < cfg.entity_ttl_ms) return entityCache.list;
  try { return await fetchEntities(cfg); } catch { return entityCache?.list || []; }
}

function parseRule(raw: string, entities?: HaEntity[]): ParseResult {
  let text = raw;
  for (const w of WAKE_WORDS) while (text.startsWith(w)) text = text.slice(w.length);
  text = text.replace(/[，,。！!？?\s]/g, '');
  if (!text) return { command: null, reason: 'empty' };
  // v1.7.0：只有整句没有任何可控设备词时才判为音乐/闲聊意图，
  // 避免"电视音量调到30""打开电视播放新闻"这类控制命令被误当音乐跳过。
  const hasControlDevice = DOMAIN_KEYWORDS.some(item => item.words.some(w => text.includes(w)));
  if (!hasControlDevice && (MUSIC_HINTS.some(h => text.includes(h)) || /^播放/.test(text))) {
    return { command: null, reason: 'music-intent' };
  }
  let domain = '';
  for (const item of DOMAIN_KEYWORDS) if (item.words.some(w => text.includes(w))) { domain = item.domain; break; }
  if (!domain) return { command: null, reason: 'no-device-domain' };
  let room = '';
  for (const r of ROOM_WORDS) if (text.includes(r)) { room = r; break; }
  let devWord = '';
  for (const item of DOMAIN_KEYWORDS) {
    if (item.domain !== domain) continue;
    const sorted = [...item.words].sort((a, b) => b.length - a.length);
    for (const w of sorted) if (text.includes(w)) { devWord = w; break; }
    if (devWord) break;
  }
  const device = room && !devWord.includes(room) ? room + devWord : (devWord || room);
  let value = '';
  let num: number | null = null;
  const vague = /调暗|暗一点|暗点|调亮|亮一点|亮点|调低|调高/.test(text);
  if (/一半|半开|开半/.test(text)) num = 50;
  else if (!vague) {
    const pct = text.match(/百分之\s*([零一二两三四五六七八九十\d]+)|\b(\d+)\s*%/);
    if (pct) num = cnToNumber(pct[1] || pct[2] || '');
    else { const n = text.match(/([零一二两三四五六七八九十]+|\d+)/); if (n) num = cnToNumber(n[1]); }
  }
  if (num !== null) {
    if (domain === 'climate' && /度|调|设|到/.test(text)) value = String(Math.max(16, Math.min(32, num)));
    else if (domain === 'water_heater' && /度|调|设|到/.test(text)) value = String(Math.max(35, Math.min(65, num)));
    else if (domain === 'light' && /调|设|亮度|到|百分之/.test(text)) value = String(Math.max(0, Math.min(100, num)));
    else if (domain === 'cover' && /到|开|关|半|位置/.test(text)) value = String(Math.max(0, Math.min(100, num)));
  }
  const hasOpen = /打开|开灯|开启|通电|开一下|开下/.test(text);
  const hasClose = /关闭|关掉|关灯|关上|断电|关一下|关下/.test(text);
  const hasStop = /停|停止|停下/.test(text);
  const hasDim = /调暗|暗一点|暗点|调低/.test(text);
  const hasBright = /调亮|亮一点|亮点|调高/.test(text);
  let service = '';
  if (domain === 'light') {
    if (value !== '' && /调|设|亮度|到/.test(text)) service = 'set_brightness';
    else if (hasDim || hasBright) service = 'set_brightness';
    else if (hasClose) service = 'turn_off';
    else if (hasOpen) service = 'turn_on';
    else service = 'turn_on';
    if (service === 'set_brightness' && value === '') value = hasDim ? '30' : '80';
  } else if (domain === 'cover') {
    if (value !== '') service = 'set_position';
    else if (hasStop) service = 'stop_cover';
    else if (/打开|拉开|升起|全开/.test(text)) service = 'open_cover';
    else if (/关闭|拉上|降下|合上|全关/.test(text)) service = 'close_cover';
  } else if (domain === 'climate') {
    if (value !== '' && /设|调|度|到/.test(text)) service = 'set_temperature';
    else if (hasClose) service = 'turn_off';
    else if (hasOpen) service = 'turn_on';
  } else if (domain === 'water_heater') {
    if (value !== '' && /设|调|度|到/.test(text)) service = 'set_temperature';
    else if (hasClose) service = 'turn_off';
    else if (hasOpen) service = 'turn_on';
  } else if (domain === 'fan' || domain === 'switch') {
    if (hasClose) service = 'turn_off';
    else if (hasOpen) service = 'turn_on';
  } else if (domain === 'media_player') {
    if (/暂停/.test(text)) service = 'media_pause';
    else if (/停止/.test(text)) service = 'media_stop';
    else if (/播放/.test(text)) service = 'media_play';
    else service = 'turn_on';
  }
  if (!service) return { command: null, reason: 'no-service' };
  const cmd: HaCommand = { domain, service, device, value };
  const hit = resolveRuleEntity(text, domain, device, entities);
  if (hit) {
    cmd.entity_id = hit.entity_id;
    cmd.service_data = buildRuleServiceData(cmd);
  }
  return { command: cmd, reason: 'ok' };
}

// ============ v1.7.0：本地优先路由判定 ============
// 明确的音乐/闲聊/定时任务：属于小爱自带能力，不需要 HA，直接跳过且不调用 LLM。
// v1.7.1：音乐/点歌/音频娱乐类语音一票放行——本插件完全不介入，交给 Songloft 音乐插件。
// 命中即跳过，不打断小爱、不控 HA、不播报、不调用大模型。cfg.music_keywords 可补充关键词。
function isMusicCommand(q: string, cfg: BridgeConfig): boolean {
  if (cfg.music_passthrough === false) return false;
  const t = String(q || '')
    .replace(/^(你好小爱|小爱同学|小爱|小智)/, '')
    .replace(/[，,。！!？?\s]/g, '');
  if (!t) return false;
  const extra = String(cfg.music_keywords || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
  const hints = [...MUSIC_HINTS, ...extra];
  if (hints.some(h => t.includes(h))) return true;
  // "播放周杰伦的歌"这类：播放/点/放 + 歌/曲/专辑，但排除新闻/电影等视频内容
  if (/(播放|点|放|唱|听|来)(一?首|一?段|个)?[^。]{0,12}(歌|歌曲|音乐|曲子|专辑|MV|mv)/.test(t)) return true;
  return false;
}

function isNonControlIntent(q: string, parsed: ParseResult): boolean {
  if (parsed.reason === 'music-intent') return true;
  const t = String(q || '')
    .replace(/^(你好小爱|小爱同学|小爱|小智)/, '')
    .replace(/[，,。！!？?\s]/g, '');
  if (!t) return true;
  // 查询 / 闲聊 / 闹钟定时：都交给小爱，插件不介入、不烧 token
  if (/^(现在)?几点|几点了|.*天气怎么样|今天.*天气|讲个笑话|讲个故事|设个闹钟|定个(时|闹钟)|倒计时|提醒我/.test(t)) return true;
  return false;
}

// 高置信度简单命令才走本地直连；需要语义理解的一律留给 LLM。
function isSimpleCommand(q: string, parsed: ParseResult, entities: HaEntity[]): boolean {
  const c = parsed.command;
  if (!c?.entity_id || !c.service) return false;
  // 多设备/批量控制：规则只会挑一个实体，容易漏控，交给 LLM
  // v1.7.4：补上「和」——「打开燃气热水器和零冷水」属多设备，交给上层路由处理
  if (/所有|全部|每个|各个|一起|同时|还有|以及|、|跟|和/.test(q)) return false;
  // 模糊表达需要语义理解
  if (/大概|大约|差不多|左右|稍微|有点儿/.test(q)) return false;
  // 媒体内容/音量：规则只推 turn_on / media_play，容易错，交给 LLM
  if (c.domain === 'media_player' && /音量|播放.*(歌|音乐|片|剧|电影|新闻)/.test(q)) return false;
  // 只说泛类词（如"开灯"）且同类设备多个 → 有歧义，交给 LLM
  const generic = /^(灯|灯光|空调|窗帘|热水器|风扇|插座|电视|开关)$/.test(c.device || '');
  if (generic && entities.filter(e => e.domain === c.domain).length > 1) return false;
  // 双重保险：entity_id 必须在当前可控列表内
  return entities.some(e => e.entity_id === c.entity_id);
}

// ============ v1.7.4：手动路由控制 ============
// 优先级：指定实体 > 强制本地 > 强制大模型 > 全局优先路线
interface RouteRule {
  kind: 'entity' | 'local' | 'llm';
  keywords: string[];
  entity_id?: string;
  service?: string;
}
interface RouteDecision {
  forceLlm?: boolean;
  forceLocal?: boolean;
  keyword?: string;
  rule?: RouteRule;
  binding?: { targets: Array<{ entity: HaEntity; cmd: LlmCommand }>; keyword: string; pattern: string };
}

// v1.7.6：关键词也支持通配符 —— * 匹配任意长度字符，? 匹配单个字符。
// 不加 ^$ 锚点：关键词通常是整句话的一部分，例如「*打开热水器开关」匹配「帮我打开热水器开关」。
// 无通配符时保持原有 includes 包含匹配，完全兼容旧配置。
function matchKeyword(q: string, keyword: string): boolean {
  const k = String(keyword || '').trim();
  if (!k) return false;
  if (!/[*?]/.test(k)) return q.includes(k);
  const escaped = k.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(escaped, 'i').test(q);
}

// v1.7.5：实体绑定支持通配符 —— * 匹配任意字符，? 匹配单个字符；
// 同时匹配 entity_id 与 friendly_name，可写中文名；命中多个时全部控制。
function matchBindingEntities(pattern: string, entities: HaEntity[]): HaEntity[] {
  const p = String(pattern || '').trim();
  if (!p) return [];
  if (!/[*?]/.test(p)) {
    const exact = entities.filter(e => e.entity_id === p || e.friendly_name === p);
    if (exact.length) return exact;
    // 无通配符时也允许友好名包含匹配（写中文名更方便）
    return entities.filter(e => e.friendly_name.includes(p));
  }
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  const re = new RegExp(`^${escaped}$`, 'i');
  return entities.filter(e => re.test(e.entity_id) || re.test(e.friendly_name));
}

function parseRouteRules(cfg: BridgeConfig): RouteRule[] {
  const kws = (s: string) => String(s || '').split(/[,，]/).map(x => x.trim()).filter(Boolean);
  const rules: RouteRule[] = [];
  const llm = kws(cfg.force_llm_keywords);
  if (llm.length) rules.push({ kind: 'llm', keywords: llm });
  const local = kws(cfg.force_local_keywords);
  if (local.length) rules.push({ kind: 'local', keywords: local });
  for (const line of String(cfg.entity_bindings || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    // 格式：关键词 => entity_id  或  关键词 => entity_id|service
    // v1.7.5：支持通配符 * ? 与中文友好名，故不再限制必须以域名前缀开头
    const m = t.match(/^(.+?)\s*=>\s*([^\s|]+)(?:\s*\|\s*([a-z_]+))?$/i);
    if (m) rules.push({ kind: 'entity', keywords: [m[1].trim()], entity_id: m[2].trim(), service: m[3] || '' });
  }
  const order: Record<RouteRule['kind'], number> = { entity: 0, local: 1, llm: 2 };
  return rules.sort((a, b) => order[a.kind] - order[b.kind]);
}

function decideRoute(q: string, cfg: BridgeConfig, entities: HaEntity[]): RouteDecision {
  for (const rule of parseRouteRules(cfg)) {
    // v1.7.6：关键词支持 * ? 通配符；无通配符时仍是普通包含匹配
    const kw = rule.keywords.find(k => matchKeyword(q, k));
    if (!kw) continue;
    if (rule.kind === 'entity' && rule.entity_id) {
      const hits = matchBindingEntities(rule.entity_id, entities);
      if (hits.length) {
        // v1.7.5：先剔除「开关」这个词本身，避免「打开热水器开关」被「关」误判为 turn_off
        const intentText = q.replace(/开关/g, '');
        const svc = rule.service || (/关闭|关掉|关|停止|off/i.test(intentText) ? 'turn_off' : 'turn_on');
        const targets = hits.map(e => ({
          entity: e,
          cmd: {
            entity_id: e.entity_id, domain: e.domain, service: svc,
            service_data: {}, confidence: 1, reason: `手动指定实体「${kw}」`,
          } as LlmCommand,
        }));
        return { forceLocal: true, keyword: kw, rule, binding: { targets, keyword: kw, pattern: rule.entity_id } };
      }
      // 绑定了实体但 HA 列表里找不到：不静默降级，记录出来便于排查
      return { forceLlm: true, keyword: kw, rule };
    }
    if (rule.kind === 'local') return { forceLocal: true, keyword: kw, rule };
    return { forceLlm: true, keyword: kw, rule };
  }
  return cfg.route_priority === 'llm' ? { forceLlm: true } : {};
}

async function callLegacyWebhook(cmd: HaCommand, cfg: BridgeConfig): Promise<boolean> {
  const payload = { token: cfg.legacy_token, domain: cmd.domain, service: cmd.service, device: cmd.device, value: cmd.value, entity_id: cmd.entity_id || '' };
  try {
    const resp = await fetch(cfg.ha_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fetch-Timeout-Ms': '8000' },
      body: JSON.stringify(payload),
    });
    songloft.log.info(`[HAVB] legacy webhook -> HTTP ${resp.status}`);
    return resp.ok;
  } catch (e) { songloft.log.warn(`[HAVB] legacy webhook 失败: ${String(e)}`); return false; }
}

// ============ 去重 ============
const seen = new Map<string, number>();
function isDuplicate(key: string, windowMs: number): boolean {
  const now = Date.now();
  for (const [k, ts] of seen) if (now - ts > windowMs * 2) seen.delete(k);
  const last = seen.get(key);
  if (last !== undefined && now - last < windowMs) return true;
  seen.set(key, now);
  return false;
}

let stat = { received: 0, parsed: 0, forwarded: 0, skipped: 0, llm: 0, ruleFallback: 0, ruleDirect: 0, local: 0, localSkip: 0, music: 0, interrupted: 0, feedback: 0, failed: 0 };

// ============ v1.6.0：LLM token 用量累计（按模型）============
const LLM_USAGE_KEY = 'ha_bridge_llm_usage';
interface LlmUsage {
  total_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  calls: number;
  byModel: Record<string, { total_tokens: number; calls: number }>;
  daily: Record<string, { total_tokens: number; prompt_tokens: number; completion_tokens: number; calls: number }>;
  updated_at: number;
}
let llmUsage: LlmUsage = { total_tokens: 0, prompt_tokens: 0, completion_tokens: 0, calls: 0, byModel: {}, daily: {}, updated_at: 0 };

// 统一按北京时间记日，不受宿主时区影响
function dayKey(d: Date = new Date()): string {
  const bj = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
}

async function loadLlmUsage(): Promise<void> {
  try {
    const stored = await songloft.storage.get(LLM_USAGE_KEY) as Partial<LlmUsage> | null;
    if (stored && typeof stored === 'object') {
      llmUsage = {
        total_tokens: Number(stored.total_tokens) || 0,
        prompt_tokens: Number(stored.prompt_tokens) || 0,
        completion_tokens: Number(stored.completion_tokens) || 0,
        calls: Number(stored.calls) || 0,
        byModel: stored.byModel && typeof stored.byModel === 'object' ? stored.byModel : {},
        daily: stored.daily && typeof stored.daily === 'object' ? stored.daily : {},
        updated_at: Number(stored.updated_at) || 0,
      };
    }
  } catch { /* 首次运行无记录 */ }
}

function recordLlmUsage(model: string, usage: any): void {
  const total = Number(usage?.total_tokens) || 0;
  if (!total) return;
  llmUsage.total_tokens += total;
  llmUsage.prompt_tokens += Number(usage?.prompt_tokens) || 0;
  llmUsage.completion_tokens += Number(usage?.completion_tokens) || 0;
  llmUsage.calls += 1;
  const key = String(model || 'unknown');
  const item = llmUsage.byModel[key] || { total_tokens: 0, calls: 0 };
  item.total_tokens += total;
  item.calls += 1;
  llmUsage.byModel[key] = item;
  // v1.6.1：按北京时间记日，只保留最近 7 天
  const day = dayKey();
  const d = llmUsage.daily[day] || { total_tokens: 0, prompt_tokens: 0, completion_tokens: 0, calls: 0 };
  d.total_tokens += total;
  d.prompt_tokens += Number(usage?.prompt_tokens) || 0;
  d.completion_tokens += Number(usage?.completion_tokens) || 0;
  d.calls += 1;
  llmUsage.daily[day] = d;
  const days = Object.keys(llmUsage.daily).sort();
  while (days.length > 7) delete llmUsage.daily[days.shift() as string];
  llmUsage.updated_at = Date.now();
  songloft.storage.set(LLM_USAGE_KEY, llmUsage).catch(() => {});
}

// ============ 最近解析记录（最多 20 条，storage 持久化）============
interface HistoryEntry {
  ts: number;
  time: string;
  text: string;
  action: string;       // forwarded / skip / ha-error / duplicate
  reason: string;
  engine?: string;      // llm / rule-direct / rule / local / music / mijia
  route?: string;       // 中文路线标签：直接展示"走哪条路"
  entity_id?: string;
  service?: string;
  interrupted?: boolean;
  feedback?: string;
}

// v1.7.1：把处理结果翻译成一目了然的路线标签（含是否消耗 token）
function routeLabel(action: string, engine?: string, reason?: string): string {
  if (action === 'ha-error') return '执行失败（' + (engine === 'llm' ? '大模型' : engine === 'local' ? '本地' : '规则') + '路线）';
  if (engine === 'mijia') return '米家跳过 · 交小爱 · 0 token';
  if (engine === 'music') return '音乐放行 · 交 Songloft · 0 token';
  if (engine === 'binding') return '手动指定实体 · 本地直连 · 0 token';
  if (engine === 'local') return action === 'forwarded' ? '本地直连 HA · 0 token' : '本地跳过 · 0 token';
  if (engine === 'llm') return '大模型决策 · 直连 HA · 耗 token';
  if (engine === 'rule-direct') return '规则直连 HA · 0 token';
  if (engine === 'rule') return action === 'forwarded' ? '规则兜底 · 直连 HA · 0 token' : '规则跳过 · 0 token';
  if (action === 'duplicate') return '去重跳过 · 0 token';
  return `跳过${reason ? ' · ' + reason : ''} · 0 token`;
}
let history: HistoryEntry[] = [];

async function loadHistory(): Promise<void> {
  try {
    const stored = await songloft.storage.get(HISTORY_STORAGE_KEY) as HistoryEntry[] | null;
    if (Array.isArray(stored)) history = stored.slice(0, HISTORY_LIMIT);
  } catch { /* 首次运行无记录 */ }
}

function recordHistory(entry: Omit<HistoryEntry, 'ts' | 'time'>): void {
  const now = new Date();
  history.unshift({
    ts: now.getTime(),
    time: now.toLocaleString('zh-CN', { hour12: false }),
    route: routeLabel(entry.action, entry.engine, entry.reason),
    ...entry,
  });
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
  // 异步落盘，不阻塞语音主流程
  songloft.storage.set(HISTORY_STORAGE_KEY, history).catch(() => {});
}

// ============ HTTP 端点 ============
function json(obj: unknown, status = 200): HTTPResponse {
  return { status, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(obj) } as HTTPResponse;
}
function extractQuestions(body: any): Array<{ q: string; key: string; target: VoiceTarget }> {
  const out: Array<{ q: string; key: string; target: VoiceTarget }> = [];
  const target: VoiceTarget = {
    account_id: String(body?.account_id ?? ''),
    device_id: String(body?.device_id ?? ''),
    device_name: String(body?.device_name ?? ''),
  };
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    const answers = m?.message?.response?.answer;
    if (!Array.isArray(answers)) continue;
    const ts = m?.message?.timestamp_ms ?? '';
    const itemTarget: VoiceTarget = {
      account_id: String(m?.account_id ?? target.account_id),
      device_id: String(m?.device_id ?? target.device_id),
      device_name: String(m?.device_name ?? target.device_name),
    };
    for (let i = 0; i < answers.length; i++) {
      const q = answers[i]?.question;
      if (typeof q === 'string' && q.trim()) out.push({ q: q.trim(), key: `${ts}#${i}`, target: itemTarget });
    }
  }
  if (out.length === 0 && typeof body?.question === 'string' && body.question.trim()) {
    out.push({ q: body.question.trim(), key: String(body?.timestamp_ms ?? Date.now()), target });
  }
  return out;
}
function mask(s: string): string { return s ? `${s.slice(0, 6)}…${s.slice(-4)}` : '(未配置)'; }

// v1.6.0：前端可能传未保存的表单值；掩码 key 表示保持存储中的真实密钥
function resolveLlmParams(body: any, cfg: BridgeConfig): { provider: string; base: string; key: string; model: string } {
  const provider = String(body?.llm_provider ?? cfg.llm_provider ?? 'custom');
  const preset = PROVIDER_PRESETS[provider];
  let base = String(body?.llm_base_url ?? cfg.llm_base_url ?? '').trim().replace(/\/$/, '');
  let key = String(body?.llm_api_key ?? cfg.llm_api_key ?? '').trim();
  if (!key || key === mask(cfg.llm_api_key) || key === '(未配置)') key = cfg.llm_api_key;
  if (provider !== 'custom' && !base) base = preset?.base || '';
  const model = String(body?.llm_model ?? cfg.llm_model ?? '').trim();
  return { provider, base, key, model };
}

// 给前端配置页回显用的脱敏副本：所有密钥只显示掩码，避免泄露
function publicConfig(cfg: BridgeConfig) {
  return {
    ...cfg,
    llm_api_key: mask(cfg.llm_api_key),
    ha_token: mask(cfg.ha_token),
    songloft_token: mask(cfg.songloft_token),
    legacy_token: mask(cfg.legacy_token),
  };
}

// v1.5.1：设备名主干匹配，不受 domain 限制。
// 米家实体常叫「主卧灯  开关 开关状态切换」（switch/button 域），口语判成 light 域，
// 旧版按 domain 过滤会漏判。这里取友好名首段作主干（如"主卧灯"），与整句双向包含。
function friendlyCore(f: string): string {
  const parts = String(f || '').split(/\s{2,}|\s+/).filter(Boolean);
  return parts[0] || String(f || '');
}
function nameHit(q: string, list: HaEntity[]): HaEntity | null {
  const raw = normalizeName(q);
  if (!raw) return null;
  let best: { e: HaEntity; score: number } | null = null;
  for (const e of list) {
    const core = normalizeName(friendlyCore(e.friendly_name));
    if (core.length < 2) continue;
    let score = 0;
    if (raw.includes(core)) score = core.length;
    else if (core.includes(raw) && raw.length >= 2) score = raw.length;
    if (score > (best?.score || 0)) best = { e, score };
  }
  return best?.e || null;
}

// v1.5.0：语音是否指向米家设备 → 交给小爱自己控制，插件完全不介入
async function mijiaHit(q: string, cfg: BridgeConfig, controllable: HaEntity[]): Promise<HaEntity | null> {
  if (cfg.exclude_mijia === false) return null;
  const excluded = await excludedEntities(cfg);
  if (!excluded.length) return null;
  // 1) 可控列表按名称命中：以可控为准（避免名称相似时误排非米家设备）
  if (nameHit(q, controllable)) return null;
  // 2) 米家排除列表按设备名主干命中（不再要求 domain 一致）
  const hit = nameHit(q, excluded);
  if (hit) return hit;
  // 3) 整句双向包含兜底（覆盖友好名主干不在首段的情况）
  const raw = normalizeName(q);
  if (raw.length >= 3) {
    const scored = excluded
      .map(e => {
        const f = normalizeName(e.friendly_name);
        const s = f && (raw.includes(f) || f.includes(raw)) ? Math.min(f.length, raw.length) : 0;
        return { e, s };
      })
      .filter(x => x.s >= 3)
      .sort((a, b) => b.s - a.s);
    if (scored[0]) return scored[0].e;
  }
  // 4) 文本里直接出现米家品牌词
  if (MIJIA_NAME_WORDS.some(w => q.toLowerCase().includes(w))) {
    return excluded[0] || null;
  }
  return null;
}

// 处理单条语音的核心流程
async function handleOne(q: string, cfg: BridgeConfig, target: VoiceTarget = { account_id: '', device_id: '' }): Promise<any> {
  if (cfg.wake_required && !WAKE_WORDS.some(w => q.startsWith(w))) {
    return { action: 'skip', reason: 'no-wake-word' };
  }
  const baseEntities = await entitiesForRule(cfg);
  // v1.5.0：米家设备整条跳过——不打断、不控制、不播报，避免与小爱/米家双份执行
  const mj = await mijiaHit(q, cfg, baseEntities);
  if (mj) {
    return { action: 'skip', reason: 'mijia-excluded', engine: 'mijia', entity_id: mj.entity_id, device: mj.friendly_name };
  }

  // v1.7.1：音乐一票放行——在打断/控制之前，先判断是否音乐类语音。
  // 交给 Songloft 上的音乐插件处理，本插件不打断小爱、不控 HA、不播报、不烧 token。
  if (isMusicCommand(q, cfg)) {
    stat.music++;
    return { action: 'skip', reason: 'music-passthrough', engine: 'music', localPath: true };
  }

  // v1.7.4：手动路由决策（指定实体 > 强制本地 > 强制大模型 > 全局优先路线）
  const route = decideRoute(q, cfg, baseEntities);
  let interrupted = false;

  // 指定实体绑定：直接打目标实体（支持通配符命中多个），不经过规则/大模型，零 token
  if (route.binding) {
    interrupted = await interruptXiaoai(target, cfg);
    let ok = true;
    const entityIds: string[] = [];
    for (const t of route.binding.targets) {
      const one = await callHAService(t.cmd, cfg);
      if (!one) ok = false;
      entityIds.push(t.entity.entity_id);
    }
    const first = route.binding.targets[0];
    await speakFeedback(first.cmd, entityIds.length > 1 ? `${entityIds.length} 个设备` : entityName(baseEntities, first.entity.entity_id), ok, target, cfg);
    songloft.log.info(`[HAVB] 手动指定实体 ${route.binding.pattern} -> ${entityIds.length} 个: ${entityIds.join(',')} / ${first.cmd.service} (${route.keyword})`);
    return {
      action: ok ? 'forwarded' : 'ha-error', engine: 'binding', localPath: true,
      command: first.cmd, entity_id: entityIds.join(','), entity_ids: entityIds,
      interrupted, feedback: cfg.voice_feedback, manualKeyword: route.keyword,
    };
  }

  // v1.7.0：本地优先——规则预判一次，既用于快速打断，也用于本地直连判定。
  // 命中就立刻打断小爱默认回答，不等 LLM（晚打断容易出现两段回答叠在一起）。
  const fastParsed = parseRule(q, baseEntities);
  const fastCmd = fastParsed.command ? ruleToCommand(fastParsed) : null;
  if (fastParsed.command && !route.forceLlm) interrupted = await interruptXiaoai(target, cfg);

  // v1.7.0：明确的音乐/闲聊/定时任务 → 交给小爱，零 token
  if (isNonControlIntent(q, fastParsed)) {
    stat.localSkip++;
    return { action: 'skip', reason: fastParsed.reason, engine: 'local', localPath: true };
  }

  // v1.7.0：高置信度简单命令 → 本地直连 HA，零 token
  // v1.7.4：route.forceLocal=关键词强制本地；route.forceLlm=强制/优先大模型时跳过本地快路径
  const canLocalFast = route.forceLocal === true
    || (cfg.local_fast_path !== false && !route.forceLlm && isSimpleCommand(q, fastParsed, baseEntities));
  if (canLocalFast && fastCmd) {
    stat.local++;
    const ok = await callHAService(fastCmd, cfg);
    await speakFeedback(fastCmd, entityName(baseEntities, fastCmd.entity_id), ok, target, cfg);
    return {
      action: ok ? 'forwarded' : 'ha-error', engine: 'local', localPath: true,
      command: fastParsed.command, entity_id: fastCmd.entity_id,
      interrupted, feedback: cfg.voice_feedback,
    };
  }

  let llmEntities: HaEntity[] = [];
  // v1.7.4：强制本地时即使规则没命中，也不升级到大模型
  if (!route.forceLocal && cfg.mode === 'llm' && cfg.llm_base_url && cfg.llm_api_key && cfg.llm_model && cfg.ha_token) {
    try {
      llmEntities = await fetchEntities(cfg);
      const cmd = await parseWithLLM(q, cfg, llmEntities);
      if (cmd) {
        if (!interrupted) interrupted = await interruptXiaoai(target, cfg);
        const ok = await callHAService(cmd, cfg);
        await speakFeedback(cmd, entityName(llmEntities, cmd.entity_id), ok, target, cfg);
        return { action: ok ? 'forwarded' : 'ha-error', engine: 'llm', command: cmd, interrupted, feedback: cfg.voice_feedback };
      }
      // v1.3.0：LLM 返回"无意图"不等于放弃，继续用规则兜底（例如新设备未写进提示词）
      songloft.log.info(`[HAVB] LLM 未给出可执行命令，转入规则兜底: ${q}`);
    } catch (e) {
      songloft.log.warn(`[HAVB] LLM 链路失败，回退规则引擎: ${String(e)}`);
    }
    stat.ruleFallback++;
  }
  const entities = llmEntities.length ? llmEntities : baseEntities;
  const parsed = parseRule(q, entities);
  if (!parsed.command) return { action: 'skip', reason: parsed.reason, engine: 'rule' };
  // 命中实体列表后优先直连 HA，不依赖旧 webhook 自动化是否支持该 domain
  const direct = ruleToCommand(parsed);
  if (direct) {
    stat.ruleDirect++;
    if (!interrupted) interrupted = await interruptXiaoai(target, cfg);
    const ok = await callHAService(direct, cfg);
    await speakFeedback(direct, entityName(entities, direct.entity_id), ok, target, cfg);
    return { action: ok ? 'forwarded' : 'ha-error', engine: 'rule-direct', command: parsed.command, entity_id: direct.entity_id, interrupted, feedback: cfg.voice_feedback };
  }
  if (!interrupted) interrupted = await interruptXiaoai(target, cfg);
  const ok = await callLegacyWebhook(parsed.command, cfg);
  const pseudo: LlmCommand = {
    entity_id: '', domain: parsed.command.domain, service: parsed.command.service,
    service_data: buildRuleServiceData(parsed.command), confidence: 0.8, reason: parsed.reason,
  };
  await speakFeedback(pseudo, parsed.command.device, ok, target, cfg);
  return { action: ok ? 'forwarded' : 'ha-error', engine: 'rule', command: parsed.command, interrupted, feedback: cfg.voice_feedback };
}

async function onHTTPRequest(req: HTTPRequest): Promise<HTTPResponse> {
  const p = req.path;
  const method = req.method;

  if (method === 'GET' && (p === '/status' || p === '/')) {
    const cfg = await loadConfig();
    return json({
      plugin: 'ha-voice-bridge',
      displayName: 'HA语音桥',
      version: '1.7.6',
      enabled: cfg.enabled,
      mode: cfg.mode,
      localFastPath: cfg.local_fast_path !== false,
      config: publicConfig(cfg),
      historyLimit: HISTORY_LIMIT,
      mijia: {
        excluded: cfg.exclude_mijia !== false,
        keywords: cfg.mijia_keywords || '',
        excludedCount: entityCache?.excluded.length || 0,
      },
      music: {
        passthrough: cfg.music_passthrough !== false,
        keywords: cfg.music_keywords || '',
      },
      history,
      voice: {
        interruptXiaoai: cfg.interrupt_xiaoai,
        feedback: cfg.voice_feedback,
        songloftConfigured: !!cfg.songloft_token,
        base: cfg.songloft_base_url,
      },
      llm: {
        provider: cfg.llm_provider,
        providerName: PROVIDER_PRESETS[cfg.llm_provider]?.name || '自定义',
        base: cfg.llm_base_url,
        model: cfg.llm_model,
        key: mask(cfg.llm_api_key),
        configured: !!(cfg.llm_base_url && cfg.llm_api_key && cfg.llm_model),
        freeQuotaTokens: Number(cfg.llm_free_quota_tokens) || 0,
        monitor: PROVIDER_MONITOR[cfg.llm_provider] || PROVIDER_MONITOR.custom,
        usage: llmUsage,
      },
      ha: { base: cfg.ha_base_url, token: mask(cfg.ha_token), configured: !!cfg.ha_token },
      entityCached: entityCache ? entityCache.list.length : 0,
      stat,
      endpoints: ['POST /incoming', 'POST /test', 'POST /entities', 'POST /config', 'POST /llm/models', 'POST /llm/quota'],
    });
  }

  if (method === 'POST' && p === '/config') {
    try {
      const body = parseBody(req.body) || {};
      const cur = await loadConfig();
      const patch: Record<string, unknown> = { ...body };
      // 前端回显的是掩码值：原样提交表示"保持原密钥不变"，不写回存储
      for (const key of ['llm_api_key', 'ha_token', 'songloft_token', 'legacy_token']) {
        const value = patch[key];
        const current = (cur as any)[key] as string;
        if (typeof value === 'string' && value === mask(current)) delete patch[key];
      }
      const merged = { ...cur, ...patch };
      await songloft.storage.set(STORAGE_KEY, merged);
      entityCache = null; // 配置变更后强制刷新实体
      return json({ ok: true, config: publicConfig(await loadConfig()) });
    } catch (e) { return json({ ok: false, error: String(e) }, 400); }
  }

  // v1.6.0：从服务商在线拉取当前账号可用的模型列表（OpenAI 兼容 GET /models）
  if (method === 'POST' && p === '/llm/models') {
    try {
      const body = req.body ? parseBody(req.body) : {};
      const cfg = await loadConfig();
      const { provider, base, key } = resolveLlmParams(body, cfg);
      if (!base) return json({ ok: false, error: '请先填写 Base URL' }, 400);
      if (!key) return json({ ok: false, error: '请先填写 API Key' }, 400);
      const resp = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${key}`, 'X-Fetch-Timeout-Ms': String(cfg.llm_timeout_ms || 20000) },
      });
      const txt = (await resp.text().catch(() => '')).slice(0, 200000);
      if (!resp.ok) return json({ ok: false, error: `服务商返回 HTTP ${resp.status}：${txt.slice(0, 200)}` }, 400);
      let data: any = null;
      try { data = JSON.parse(txt); } catch { return json({ ok: false, error: '模型列表响应不是合法 JSON' }, 400); }
      const raw = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
      const models = raw
        .map((m: any) => {
          const id = String(m?.id ?? m?.model ?? m?.name ?? '').trim();
          return id ? { id, name: String(m?.name ?? m?.display_name ?? id).trim(), owned_by: String(m?.owned_by ?? '') } : null;
        })
        .filter(Boolean)
        .sort((a: any, b: any) => a.id.localeCompare(b.id));
      return json({ ok: true, provider, base, count: models.length, models });
    } catch (e) { return json({ ok: false, error: String(e) }, 400); }
  }

  // v1.6.0：额度信息 = 厂商控制台入口 + 插件实际 token 消耗估算
  if (method === 'POST' && p === '/llm/quota') {
    try {
      const body = req.body ? parseBody(req.body) : {};
      const cfg = await loadConfig();
      const { provider, base, model } = resolveLlmParams(body, cfg);
      const monitor = PROVIDER_MONITOR[provider] || PROVIDER_MONITOR.custom;
      const quotaTotal = Number(body?.llm_free_quota_tokens ?? cfg.llm_free_quota_tokens) || 0;
      const modelKey = model || cfg.llm_model || '';
      const modelUsage = llmUsage.byModel[modelKey] || { total_tokens: 0, calls: 0 };
      return json({
        ok: true, provider, model: modelKey, base,
        consoleUrl: monitor.consoleUrl, quotaUrl: monitor.quotaUrl, hint: monitor.hint,
        apiSupported: false,
        freeQuotaTokens: quotaTotal,
        usage: {
          modelTokens: modelUsage.total_tokens, modelCalls: modelUsage.calls,
          totalTokens: llmUsage.total_tokens, promptTokens: llmUsage.prompt_tokens,
          completionTokens: llmUsage.completion_tokens, calls: llmUsage.calls,
          updatedAt: llmUsage.updated_at ? new Date(llmUsage.updated_at).toLocaleString('zh-CN', { hour12: false }) : '',
        },
        // v1.6.1：最近 7 天按日 token 消耗（北京时间，含无消耗的日期）
        daily: (() => {
          const now = Date.now();
          const out: Array<{ date: string; total_tokens: number; prompt_tokens: number; completion_tokens: number; calls: number }> = [];
          for (let i = 6; i >= 0; i--) {
            const k = dayKey(new Date(now - i * 86400000));
            const v = llmUsage.daily[k] || { total_tokens: 0, prompt_tokens: 0, completion_tokens: 0, calls: 0 };
            out.push({ date: k, ...v });
          }
          return out;
        })(),
        last7DaysTokens: Object.values(llmUsage.daily).reduce((s, v) => s + (v?.total_tokens || 0), 0),
        estimate: quotaTotal > 0 ? {
          remaining: Math.max(0, quotaTotal - modelUsage.total_tokens),
          usedPercent: Math.min(100, Math.round(modelUsage.total_tokens * 100 / quotaTotal)),
        } : null,
      });
    } catch (e) { return json({ ok: false, error: String(e) }, 400); }
  }

  if (method === 'POST' && p === '/entities') {
    try {
      const body = req.body ? parseBody(req.body) : {};
      const cfg = await loadConfig();
      const list = await fetchEntities(cfg, !!body.force);
      return json({
        ok: true, count: list.length, entities: list,
        excludedCount: entityCache?.excluded.length || 0,
        excluded: cfg.exclude_mijia !== false ? (entityCache?.excluded || []) : [],
      });
    } catch (e) { return json({ ok: false, error: String(e) }, 400); }
  }

  if (method === 'POST' && p === '/test') {
    try {
      const body = parseBody(req.body);
      const text = String(body.text || '');
      const cfg = await loadConfig();
      let detail: any = {
        text, mode: cfg.mode, localFastPath: cfg.local_fast_path !== false,
        routePriority: cfg.route_priority || 'local',
        manualRules: {
          forceLlm: cfg.force_llm_keywords || '', forceLocal: cfg.force_local_keywords || '',
          bindings: cfg.entity_bindings || '',
        },
      };
      let testEntities: HaEntity[] = [];
      try { testEntities = await entitiesForRule(cfg); } catch { /* 实体列表不可用时按空列表判定 */ }
      // v1.7.4：手动路由在最前面判定，便于测试页看到「指定实体/强制路线」是否生效
      const testRoute = decideRoute(text, cfg, testEntities);
      detail.routeDecision = {
        source: testRoute.rule ? `手动规则(${testRoute.rule.kind})` : `全局优先(${cfg.route_priority || 'local'})`,
        keyword: testRoute.keyword || '', forceLlm: !!testRoute.forceLlm,
        forceLocal: !!testRoute.forceLocal,
        binding: testRoute.binding ? {
          pattern: testRoute.binding.pattern,
          matched: testRoute.binding.targets.length,
          targets: testRoute.binding.targets.map(t => ({ entity_id: t.entity.entity_id, service: t.cmd.service })),
        } : null,
      };
      if (testRoute.binding) {
        detail.localFast = {
          used: true, engine: 'binding', reason: '手动指定实体', tokenCost: 0,
          command: testRoute.binding.targets[0].cmd,
          matched: testRoute.binding.targets.length,
        };
        return json(detail);
      }
      // v1.7.0：与真实链路同序判定；本地能处理就直接返回，测试本身也不烧 token
      const mj = await mijiaHit(text, cfg, testEntities);
      if (mj) {
        detail.mijia = { skipped: true, entity_id: mj.entity_id, device: mj.friendly_name, reason: '属于米家集成，交给小爱控制，插件跳过' };
        detail.localFast = { used: true, engine: 'mijia', reason: 'mijia-excluded', tokenCost: 0 };
        return json(detail);
      }
      detail.mijia = { skipped: false, excludedCount: entityCache?.excluded.length || 0 };

      if (isMusicCommand(text, cfg)) {
        detail.localFast = { used: true, engine: 'music', reason: 'music-passthrough', tokenCost: 0,
          note: '音乐类语音：插件完全不介入，交给 Songloft 音乐插件处理' };
        return json(detail);
      }

      const fastParsed = parseRule(text, testEntities);
      detail.rule = fastParsed;
      if (fastParsed.command?.entity_id) detail.ruleDirect = ruleToCommand(fastParsed);
      if (isNonControlIntent(text, fastParsed)) {
        detail.localFast = { used: true, engine: 'local', reason: fastParsed.reason || 'non-control', tokenCost: 0 };
        return json(detail);
      }
      const fastCmd = fastParsed.command ? ruleToCommand(fastParsed) : null;
      const canLocalFast = testRoute.forceLocal === true
        || (cfg.local_fast_path !== false && !testRoute.forceLlm && isSimpleCommand(text, fastParsed, testEntities));
      if (canLocalFast && fastCmd) {
        detail.localFast = {
          used: true, engine: 'local', tokenCost: 0,
          reason: testRoute.forceLocal ? '手动强制本地' : 'simple-command', command: fastCmd,
        };
        return json(detail);
      }
      detail.localFast = {
        used: false,
        reason: testRoute.forceLlm ? '手动强制/优先大模型' : '规则无法确定，需大模型解析复杂语句',
      };

      const llmConfigured = !!(cfg.llm_base_url && cfg.llm_api_key && cfg.llm_model && cfg.ha_token);
      if (cfg.mode === 'llm' && llmConfigured) {
        try {
          const cmd = await parseWithLLM(text, cfg, testEntities);
          detail.llm = cmd || { note: '无控制意图或置信度不足' };
          detail.entityCount = testEntities.length;
          detail.llmEntitySelection = {
            total: testEntities.length,
            sent: selectRelevantEntities(text, testEntities).length,
            limit: LLM_ENTITY_LIMIT,
          };
        } catch (e) { detail.llmError = String(e); }
      } else {
        const missing: string[] = [];
        if (cfg.mode !== 'llm') missing.push('当前为规则模式');
        if (!cfg.llm_base_url || !cfg.llm_api_key || !cfg.llm_model) missing.push('LLM API Key / 模型');
        if (!cfg.ha_token) missing.push('HA 长期令牌');
        detail.llm = { note: `LLM 未启用（${missing.join('、')}），本次只跑规则兜底` };
      }
      return json(detail);
    } catch (e) { return json({ ok: false, error: String(e) }, 400); }
  }

  if (method === 'POST' && (p === '/incoming' || p === '/webhook')) {
    let body: any;
    try { body = parseBody(req.body); } catch { return json({ ok: false, error: 'invalid json' }, 400); }
    const cfg = await loadConfig();
    if (!cfg.enabled) return json({ ok: true, skipped: 'disabled' });
    const items = extractQuestions(body);
    const results: any[] = [];
    for (const item of items) {
      stat.received++;
      if (isDuplicate(item.key, cfg.dedup_window_ms)) {
        stat.skipped++;
        results.push({ q: item.q, action: 'duplicate' });
        recordHistory({ text: item.q, action: 'duplicate', reason: '重复语音，已去重' });
        continue;
      }
      const r = await handleOne(item.q, cfg, item.target);
      if (r.action === 'forwarded') { stat.parsed++; stat.forwarded++; if (r.engine === 'llm') stat.llm++; }
      else if (r.action === 'ha-error') { stat.failed++; }
      else { stat.skipped++; }
      results.push({ q: item.q, ...r });
      recordHistory({
        text: item.q,
        action: r.action || 'skip',
        reason: r.reason || (r.command?.reason ?? ''),
        engine: r.engine,
        entity_id: r.entity_id || r.command?.entity_id || '',
        service: r.command ? `${r.command.domain}.${r.command.service}` : '',
        interrupted: !!r.interrupted,
        feedback: cfg.voice_feedback ? String(r.feedback ?? '') : '',
      });
    }
    return json({ ok: true, results });
  }

  return json({ ok: false, error: 'not found' }, 404);
}

globalThis.onInit = async function (): Promise<void> {
  await loadHistory();
  await loadLlmUsage();
  songloft.log.info('[HAVB] HA语音桥 v1.7.6 initialized (手动路由: 关键词与实体双向通配符/强制本地/强制大模型/合并解析模式 + 零冷水识别 + 音乐放行 + LLM设备裁剪 + 米家排除 + 20条路线记录 + 小爱打断/语音反馈 + 模型检测/7天token记录)');
};
globalThis.onDeinit = async function (): Promise<void> {
  songloft.log.info('[HAVB] ha-voice-bridge deinitialized');
};
globalThis.onHTTPRequest = onHTTPRequest;
