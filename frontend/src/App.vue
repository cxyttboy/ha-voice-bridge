<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { apiGet, apiPost, messageOf } from './api';

type Mode = 'llm' | 'rule';
type ModeChoice = 'local-first' | 'llm-first' | 'rule-only';
type Provider = 'qwen' | 'doubao' | 'custom';

interface Preset { name: string; base: string; model: string; hint: string }
const PRESETS: Record<Provider, Preset> = {
  qwen: {
    name: '通义千问（阿里云百炼）',
    base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    hint: '在百炼控制台创建 sk- 开头的 API Key；插件会自动关闭深度思考，响应更快。',
  },
  doubao: {
    name: '豆包（火山方舟）',
    base: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-seed-2-1-pro-260915',
    hint: '在火山方舟创建 API Key 并开通该模型；插件会自动关闭思考模式。',
  },
  custom: {
    name: '自定义 OpenAI 兼容 API',
    base: '',
    model: '',
    hint: '填写任意兼容 /chat/completions 的服务地址与模型名。',
  },
};

interface FormState {
  enabled: boolean;
  mode: Mode;
  local_fast_path: boolean;
  route_priority: 'local' | 'llm';
  force_llm_keywords: string;
  force_local_keywords: string;
  entity_bindings: string;
  llm_provider: Provider;
  llm_api_key: string;
  llm_base_url: string;
  llm_model: string;
  llm_free_quota_tokens: number;
  llm_timeout_ms: number;
  temperature: number;
  ha_base_url: string;
  ha_token: string;
  entity_ttl_ms: number;
  dedup_window_ms: number;
  wake_required: boolean;
  ha_url: string;
  legacy_token: string;
  songloft_base_url: string;
  songloft_token: string;
  interrupt_xiaoai: boolean;
  voice_feedback: boolean;
  music_passthrough: boolean;
  music_keywords: string;
  exclude_mijia: boolean;
  mijia_keywords: string;
}

const form = reactive<FormState>({
  enabled: true,
  mode: 'llm',
  local_fast_path: true,
  route_priority: 'local',
  force_llm_keywords: '',
  force_local_keywords: '',
  entity_bindings: '',
  llm_provider: 'qwen',
  llm_api_key: '',
  llm_base_url: PRESETS.qwen.base,
  llm_model: PRESETS.qwen.model,
  llm_free_quota_tokens: 0,
  llm_timeout_ms: 20000,
  temperature: 0,
  ha_base_url: 'http://homeassistant.local:8123',
  ha_token: '',
  entity_ttl_ms: 300000,
  dedup_window_ms: 4000,
  wake_required: false,
  ha_url: '',
  legacy_token: '',
  songloft_base_url: 'http://songloft.local:58091',
  songloft_token: '',
  interrupt_xiaoai: true,
  voice_feedback: true,
  music_passthrough: true,
  music_keywords: '',
  exclude_mijia: true,
  mijia_keywords: '',
});

const status = ref<any>(null);
const loading = ref(true);
const saving = ref(false);
const testing = ref(false);
const refreshing = ref(false);
const refreshingHistory = ref(false);
const toast = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);
const testText = ref('打开书房空调');
const testResult = ref<any>(null);
const entities = ref<any[]>([]);
const showEntities = ref(false);
const excludedEntities = ref<any[]>([]);
const showExcluded = ref(false);

// v1.6.1：大模型列表与额度监测
const modelOptions = ref<string[]>([]);
const loadingModels = ref(false);
const connectionState = ref<{ ok: boolean; text: string } | null>(null);
const quotaInfo = ref<any>(null);
const loadingQuota = ref(false);

// v1.7.1：解析记录路线标签配色——耗 token 用 warn 提醒，其余免 token 用 ok
function routeTone(h: any): string {
  if (h.action === 'ha-error') return 'err';
  if (h.engine === 'llm') return 'warn';
  if (['local', 'music', 'mijia', 'rule', 'rule-direct'].includes(h.engine)) return 'ok';
  return '';
}

const stats = computed(() => {
  const s = status.value?.stat || {};
  return [
    { label: '收到语音', value: s.received ?? 0 },
    { label: '已执行', value: s.forwarded ?? 0 },
    { label: '本地直控(免token)', value: s.local ?? 0 },
    { label: '本地跳过(免token)', value: s.localSkip ?? 0 },
    { label: '音乐放行(免token)', value: s.music ?? 0 },
    { label: '大模型决策', value: s.llm ?? 0 },
    { label: '规则回退', value: s.ruleFallback ?? 0 },
    { label: '规则直连', value: s.ruleDirect ?? 0 },
    { label: '已打断小爱', value: s.interrupted ?? 0 },
    { label: '语音反馈', value: s.feedback ?? 0 },
    { label: '已跳过', value: s.skipped ?? 0 },
    { label: '失败', value: s.failed ?? 0 },
  ];
});

// 后端回显的是掩码字符串；"(未配置)"要当成空值处理，不能误判为已配置
const keyConfigured = ref(false);
const tokenConfigured = ref(false);
const songloftTokenConfigured = ref(false);
const llmReady = computed(() => !!(
  form.llm_base_url.trim() && form.llm_model.trim() &&
  (keyConfigured.value || (form.llm_api_key.trim() && !isMasked(form.llm_api_key)))
));
const haReady = computed(() => tokenConfigured.value || !!(form.ha_token.trim() && !isMasked(form.ha_token)));

// v1.7.5：解析模式与控制路线合并为一个三档选择，读写仍映射到 mode + route_priority 两个后端字段
const modeChoice = computed<ModeChoice>({
  get: () => form.mode === 'rule' ? 'rule-only' : (form.route_priority === 'llm' ? 'llm-first' : 'local-first'),
  set: (v: ModeChoice) => {
    if (v === 'rule-only') { form.mode = 'rule'; form.route_priority = 'local'; }
    else if (v === 'llm-first') { form.mode = 'llm'; form.route_priority = 'llm'; }
    else { form.mode = 'llm'; form.route_priority = 'local'; }
  },
});

function notify(kind: 'ok' | 'err', text: string) {
  toast.value = { kind, text };
  window.setTimeout(() => {
    if (toast.value?.text === text) toast.value = null;
  }, 5000);
}

function isMasked(value: string): boolean {
  return !value || value === '(未配置)' || value.includes('…');
}

function onProviderChange() {
  const preset = PRESETS[form.llm_provider];
  if (form.llm_provider !== 'custom') {
    form.llm_base_url = preset.base;
    form.llm_model = preset.model;
  } else {
    form.llm_base_url = '';
    form.llm_model = '';
  }
}

async function loadStatus() {
  loading.value = true;
  try {
    const s = await apiGet('/status');
    status.value = s;
    const c: any = s.config || {};
    form.enabled = c.enabled ?? s.enabled ?? true;
    form.mode = c.mode ?? s.mode ?? 'llm';
    form.local_fast_path = c.local_fast_path ?? s.localFastPath ?? true;
    form.route_priority = c.route_priority ?? 'local';
    form.force_llm_keywords = c.force_llm_keywords ?? '';
    form.force_local_keywords = c.force_local_keywords ?? '';
    form.entity_bindings = c.entity_bindings ?? '';
    form.llm_provider = c.llm_provider ?? s.llm?.provider ?? 'qwen';
    keyConfigured.value = !!c.llm_api_key && c.llm_api_key !== '(未配置)';
    tokenConfigured.value = !!c.ha_token && c.ha_token !== '(未配置)';
    form.llm_api_key = keyConfigured.value ? c.llm_api_key : '';
    form.llm_base_url = c.llm_base_url ?? s.llm?.base ?? '';
    form.llm_model = c.llm_model ?? s.llm?.model ?? '';
    form.llm_free_quota_tokens = Number(c.llm_free_quota_tokens ?? s.llm?.freeQuotaTokens ?? 0);
    form.llm_timeout_ms = Number(c.llm_timeout_ms ?? 20000);
    form.temperature = Number(c.temperature ?? 0);
    form.ha_base_url = c.ha_base_url ?? s.ha?.base ?? 'http://homeassistant.local:8123';
    form.ha_token = tokenConfigured.value ? c.ha_token : '';
    form.entity_ttl_ms = Number(c.entity_ttl_ms ?? 300000);
    form.dedup_window_ms = Number(c.dedup_window_ms ?? 4000);
    form.wake_required = !!c.wake_required;
    form.ha_url = c.ha_url ?? '';
    form.legacy_token = c.legacy_token ?? '';
    form.songloft_base_url = c.songloft_base_url ?? s.voice?.base ?? 'http://songloft.local:58091';
    songloftTokenConfigured.value = !!c.songloft_token && c.songloft_token !== '(未配置)';
    form.songloft_token = songloftTokenConfigured.value ? c.songloft_token : '';
    form.interrupt_xiaoai = c.interrupt_xiaoai ?? s.voice?.interruptXiaoai ?? true;
    form.voice_feedback = c.voice_feedback ?? s.voice?.feedback ?? true;
    form.music_passthrough = c.music_passthrough ?? s.music?.passthrough ?? true;
    form.music_keywords = c.music_keywords ?? s.music?.keywords ?? '';
    form.exclude_mijia = c.exclude_mijia ?? s.mijia?.excluded ?? true;
    form.mijia_keywords = c.mijia_keywords ?? s.mijia?.keywords ?? '';
  } catch (e) {
    notify('err', `加载状态失败：${messageOf(e)}`);
  } finally {
    loading.value = false;
  }
}

async function saveConfig() {
  saving.value = true;
  try {
    const payload: any = {
      enabled: form.enabled,
      mode: form.mode,
      local_fast_path: form.local_fast_path,
      route_priority: form.route_priority,
      force_llm_keywords: form.force_llm_keywords,
      force_local_keywords: form.force_local_keywords,
      entity_bindings: form.entity_bindings,
      llm_provider: form.llm_provider,
      llm_base_url: form.llm_base_url.trim(),
      llm_model: form.llm_model.trim(),
      llm_free_quota_tokens: Number(form.llm_free_quota_tokens) || 0,
      llm_timeout_ms: Number(form.llm_timeout_ms) || 20000,
      temperature: Number(form.temperature) || 0,
      ha_base_url: form.ha_base_url.trim(),
      entity_ttl_ms: Number(form.entity_ttl_ms) || 300000,
      dedup_window_ms: Number(form.dedup_window_ms) || 4000,
      wake_required: form.wake_required,
      ha_url: form.ha_url.trim(),
      songloft_base_url: form.songloft_base_url.trim(),
      interrupt_xiaoai: form.interrupt_xiaoai,
      voice_feedback: form.voice_feedback,
      music_passthrough: form.music_passthrough,
      music_keywords: form.music_keywords.trim(),
      exclude_mijia: form.exclude_mijia,
      mijia_keywords: form.mijia_keywords.trim(),
    };
    // 掩码值表示"保持原密钥不变"，不写回后端
    if (!isMasked(form.llm_api_key)) payload.llm_api_key = form.llm_api_key.trim();
    if (!isMasked(form.ha_token)) payload.ha_token = form.ha_token.trim();
    if (!isMasked(form.songloft_token)) payload.songloft_token = form.songloft_token.trim();
    if (!isMasked(form.legacy_token)) payload.legacy_token = form.legacy_token.trim();

    await apiPost('/config', payload);
    notify('ok', '配置已保存。实体缓存已清零，下次语音会自动刷新。');
    await loadStatus();
  } catch (e) {
    notify('err', `保存失败：${messageOf(e)}`);
  } finally {
    saving.value = false;
  }
}

async function runTest() {
  testing.value = true;
  try {
    testResult.value = await apiPost('/test', { text: testText.value });
  } catch (e) {
    notify('err', `测试失败：${messageOf(e)}`);
  } finally {
    testing.value = false;
  }
}

// v1.6.0：从服务商在线拉取模型列表，不要求先保存配置
function llmParams() {
  return {
    llm_provider: form.llm_provider,
    llm_base_url: form.llm_base_url.trim(),
    llm_api_key: isMasked(form.llm_api_key) ? '' : form.llm_api_key.trim(),
    llm_model: form.llm_model.trim(),
    llm_free_quota_tokens: Number(form.llm_free_quota_tokens) || 0,
  };
}

async function detectAndFetchModels() {
  loadingModels.value = true;
  connectionState.value = null;
  const started = Date.now();
  try {
    const r = await apiPost('/llm/models', llmParams());
    const ids = (r.models || []).map((m: any) => String(m.id));
    modelOptions.value = ids.filter((v: string, i: number) => ids.indexOf(v) === i);
    connectionState.value = { ok: true, text: `已连接 · ${Date.now() - started} ms` };
    if (!modelOptions.value.includes(form.llm_model) && !form.llm_model) {
      form.llm_model = modelOptions.value[0] || '';
    }
  } catch (e) {
    modelOptions.value = [];
    connectionState.value = { ok: false, text: `连接失败 · ${messageOf(e)}` };
  } finally {
    loadingModels.value = false;
  }
}

async function queryQuota() {
  loadingQuota.value = true;
  try {
    quotaInfo.value = await apiPost('/llm/quota', llmParams());
  } catch (e) {
    notify('err', `查询额度失败：${messageOf(e)}`);
  } finally {
    loadingQuota.value = false;
  }
}

function barWidth(tokens: number): string {
  const days: any[] = quotaInfo.value?.daily || [];
  const max = Math.max(1, ...days.map((d: any) => Number(d.total_tokens) || 0));
  return `${Math.round((Number(tokens) || 0) * 100 / max)}%`;
}

async function refreshEntities() {
  refreshing.value = true;
  try {
    const r = await apiPost('/entities', { force: true });
    entities.value = r.entities || [];
    excludedEntities.value = r.excluded || [];
    showEntities.value = true;
    notify('ok', `实体列表已刷新：可控 ${r.count} 个，已排除米家 ${r.excludedCount || 0} 个`);
    await loadStatus();
  } catch (e) {
    notify('err', `刷新实体失败：${messageOf(e)}`);
  } finally {
    refreshing.value = false;
  }
}

// 只刷新状态里的解析记录/统计，不回写表单（避免覆盖用户正在编辑的配置）
async function refreshHistory() {
  refreshingHistory.value = true;
  try {
    const s = await apiGet('/status');
    status.value = { ...(status.value || {}), ...s, config: status.value?.config || s.config };
  } catch (e) {
    notify('err', `刷新解析记录失败：${messageOf(e)}`);
  } finally {
    refreshingHistory.value = false;
  }
}

onMounted(loadStatus);
</script>

<template>
  <div class="hb-page">
    <header class="hb-hero">
      <div class="hb-brand">
        <div class="hb-logo">HA</div>
        <div>
          <h1>HA语音桥</h1>
          <p>小爱音箱语音 → 大模型意图解析 → Home Assistant 设备控制</p>
        </div>
      </div>
      <div class="hb-badges">
        <span class="hb-badge">v{{ status?.version || '—' }}</span>
        <span class="hb-badge" :class="form.enabled ? 'ok' : 'warn'">
          {{ form.enabled ? '已启用' : '已停用' }}
        </span>
        <span class="hb-badge" :class="llmReady && haReady ? 'ok' : 'warn'">
          {{ llmReady && haReady ? '可工作' : '待配置' }}
        </span>
      </div>
    </header>

    <div v-if="toast" class="hb-toast" :class="toast.kind">{{ toast.text }}</div>

    <section class="hb-card">
      <h2>运行状态</h2>
      <div v-if="loading" class="hb-hint">正在读取状态…</div>
      <template v-else>
        <div class="hb-stats">
          <div v-for="item in stats" :key="item.label" class="hb-stat">
            <b>{{ item.value }}</b>
            <span>{{ item.label }}</span>
          </div>
        </div>
        <p class="hb-hint" style="margin: 12px 0 0">
          当前模式：<strong>{{ form.mode === 'llm' ? '大模型决策' : '关键词规则' }}</strong>
          · 可控实体：{{ status?.entityCached || 0 }} 个
          · 已排除米家：{{ status?.mijia?.excludedCount || 0 }} 个
          · 厂商：{{ PRESETS[form.llm_provider]?.name || '自定义' }}
          · 模型：{{ form.llm_model || '未设置' }}
        </p>
      </template>
    </section>

    <section class="hb-card">
      <h2>基础设置</h2>
      <div class="hb-grid">
        <div class="hb-field">
          <label>桥接开关</label>
          <label class="hb-switch">
            <input type="checkbox" v-model="form.enabled" />
            <span>接收并处理智能音箱推送的语音</span>
          </label>
        </div>
      </div>
    </section>

    <section class="hb-card">
      <h2>控制路线</h2>
      <p class="hb-hint">决定一句话优先由本地规则还是大模型处理。手动规则优先级：指定实体 &gt; 强制本地 &gt; 强制大模型 &gt; 解析模式。</p>
      <div class="hb-grid">
        <div class="hb-field">
          <label for="mode_choice">解析模式</label>
          <select id="mode_choice" v-model="modeChoice">
            <option value="local-first">本地优先（推荐，省 token）</option>
            <option value="llm-first">大模型优先（理解更灵活，消耗 token）</option>
            <option value="rule-only">纯本地规则（免 API Key）</option>
          </select>
          <span class="hb-field-hint">本地优先：明确命令零 token，复杂语句才升级到大模型。纯本地规则：完全不调用大模型。</span>
        </div>
        <div class="hb-field">
          <label for="force_local_keywords">强制走本地的关键词</label>
          <input id="force_local_keywords" v-model="form.force_local_keywords" placeholder="例：零冷水,书房空调" />
          <span class="hb-field-hint">逗号分隔；命中就用规则直连 HA，不调用大模型。支持通配符 <code>*</code>（任意字符）和 <code>?</code>（单个字符），如 <code>*打开热水器</code>。</span>
        </div>
        <div class="hb-field">
          <label for="force_llm_keywords">强制走大模型的关键词</label>
          <input id="force_llm_keywords" v-model="form.force_llm_keywords" placeholder="例：调暗一点,帮我设置" />
          <span class="hb-field-hint">逗号分隔；命中就跳过本地快路径，交给大模型理解。支持通配符 <code>*</code> 和 <code>?</code>。</span>
        </div>
        <div class="hb-field" style="grid-column: 1 / -1">
          <label for="entity_bindings">手动指定实体（每行一条）</label>
          <textarea id="entity_bindings" v-model="form.entity_bindings" rows="4"
            placeholder="打开零冷水 =&gt; switch.208907214628029_zero_cold_water&#10;关闭零冷水 =&gt; switch.208907214628029_zero_cold_water|turn_off&#10;客厅灯 =&gt; light.living"></textarea>
          <span class="hb-field-hint">格式「关键词 =&gt; 实体ID」，可加「|服务名」固定服务。<b>关键词</b>和<b>实体ID</b>都支持通配符 <code>*</code>（任意字符）和 <code>?</code>（单个字符），也可写中文设备名；关键词加 <code>*</code> 可吞掉「帮我 / 请 / 小爱同学」等前缀，命中多个实体会一起控制，零 token。一行一条，关键词不要用逗号。例：<code>*打开热水器开关 =&gt; switch.water_heater</code>、<code>所有灯 =&gt; light.*</code></span>
        </div>
      </div>
      <div class="hb-inline-actions" style="margin-top: 12px">
        <button class="hb-btn hb-btn-sm" :disabled="saving" @click="saveConfig">{{ saving ? '保存中…' : '保存路线设置' }}</button>
      </div>
    </section>

    <section class="hb-card">
      <h2>大模型设置</h2>
      <p class="hb-hint">选择厂商后，服务地址和模型名会自动填好，只需粘贴 API Key。</p>
      <div class="hb-grid">
        <div class="hb-field">
          <label for="provider">服务商预设</label>
          <select id="provider" v-model="form.llm_provider" @change="onProviderChange">
            <option value="qwen">通义千问（阿里云百炼）</option>
            <option value="doubao">豆包（火山方舟）</option>
            <option value="custom">自定义 OpenAI 兼容 API</option>
          </select>
        </div>
        <div class="hb-field">
          <label for="apikey">API Key</label>
          <input id="apikey" type="password" v-model="form.llm_api_key"
                 :placeholder="keyConfigured ? '已配置，留空表示保持不变' : 'sk-…'" autocomplete="off" />
        </div>
        <div class="hb-field">
          <label for="base">Base URL</label>
          <input id="base" v-model="form.llm_base_url" placeholder="https://…/v1" />
        </div>
        <div class="hb-field hb-model-field" style="grid-column: 1 / -1">
          <label for="model">默认模型</label>
          <div class="hb-model-line">
            <input id="model" v-model="form.llm_model" list="hb-model-options" placeholder="手动填写模型名" />
            <button class="hb-btn hb-model-btn" :disabled="loadingModels" @click="detectAndFetchModels">
              <span class="hb-refresh">⟳</span> {{ loadingModels ? '检测中…' : '检测连接与获取模型' }}
            </button>
          </div>
          <datalist id="hb-model-options">
            <option v-for="m in modelOptions" :key="m" :value="m"></option>
          </datalist>
          <span class="hb-field-hint">获取模型列表失败时，仍可手工填写模型名。</span>
          <span v-if="connectionState" class="hb-conn" :class="connectionState.ok ? 'ok' : 'err'">{{ connectionState.text }}</span>
        </div>
        <div class="hb-field">
          <label for="timeout">超时（毫秒）</label>
          <input id="timeout" type="number" v-model.number="form.llm_timeout_ms" min="5000" step="1000" />
        </div>
        <div class="hb-field">
          <label for="temp">温度（0 最稳定）</label>
          <input id="temp" type="number" v-model.number="form.temperature" min="0" max="1" step="0.1" />
        </div>
        <div class="hb-field" style="grid-column: 1 / -1">
          <label>省 Token 识别</label>
          <label class="hb-switch">
            <input type="checkbox" v-model="form.local_fast_path" />
            <span>简单命令本地识别，不消耗 token</span>
          </label>
          <span class="hb-field-hint">米家设备与音乐/闲聊直接跳过；开灯、关空调、窗帘等明确命令本地直连 HA；只有复杂语句才调用大模型。</span>
        </div>
      </div>
      <p class="hb-hint" style="margin: 12px 0 0">{{ PRESETS[form.llm_provider]?.hint }}</p>
      <div class="hb-inline-actions" style="margin-top: 12px">
        <button class="hb-btn hb-btn-sm" :disabled="loadingQuota" @click="queryQuota">
          {{ loadingQuota ? '查询中…' : '查询剩余额度' }}
        </button>
      </div>

      <div v-if="quotaInfo" class="hb-quota">
        <div class="hb-quota-head">
          <strong>额度监测 · {{ quotaInfo.model || '未设置模型' }}</strong>
          <span class="hb-tag">{{ PRESETS[form.llm_provider]?.name || '自定义' }}</span>
        </div>

        <div class="hb-quota-remain">
          <span>当前模型剩余免费额度</span>
          <b v-if="quotaInfo.freeQuotaTokens > 0">
            {{ (quotaInfo.estimate?.remaining || 0).toLocaleString() }} tokens
            <small>（估算）</small>
          </b>
          <b v-else>
            暂无法实时获取
            <small>（厂商未提供公开接口）</small>
          </b>
        </div>

        <div class="hb-quota-subtitle">最近 7 天使用 token（北京时间）</div>
        <div class="hb-quota-days">
          <div v-for="d in quotaInfo.daily" :key="d.date" class="hb-quota-day">
            <span>{{ d.date.slice(5) }}</span>
            <div class="hb-bar"><i :style="{ width: barWidth(d.total_tokens) }"></i></div>
            <b>{{ (d.total_tokens || 0).toLocaleString() }}</b>
          </div>
        </div>

        <div class="hb-quota-grid">
          <div><span>近 7 天合计</span><b>{{ (quotaInfo.last7DaysTokens || 0).toLocaleString() }} tokens</b></div>
          <div><span>当前模型已用</span><b>{{ (quotaInfo.usage?.modelTokens || 0).toLocaleString() }} tokens</b></div>
          <div><span>当前模型调用</span><b>{{ quotaInfo.usage?.modelCalls || 0 }} 次</b></div>
          <div><span>累计（全部模型）</span><b>{{ (quotaInfo.usage?.totalTokens || 0).toLocaleString() }} tokens</b></div>
        </div>
        <p class="hb-hint" style="margin: 10px 0 0">{{ quotaInfo.hint }}</p>
        <p class="hb-hint" style="margin: 4px 0 0">
          <span v-if="quotaInfo.freeQuotaTokens > 0">估算 = 填写的免费总额度 − 当前模型已用，仅供参考。</span>
          <span v-else>可在下方「高级设置」填写免费总额度以启用估算；7 天用量按实际 LLM 响应统计。</span>
        </p>
        <div v-if="quotaInfo.quotaUrl" class="hb-inline-actions">
          <a class="hb-btn hb-btn-sm hb-link-btn" :href="quotaInfo.quotaUrl" target="_blank" rel="noopener">打开额度详情页</a>
        </div>
      </div>
    </section>

    <section class="hb-card">
      <h2>Home Assistant</h2>
      <div class="hb-grid">
        <div class="hb-field">
          <label for="habase">HA 地址</label>
          <input id="habase" v-model="form.ha_base_url" placeholder="http://homeassistant.local:8123" />
        </div>
        <div class="hb-field">
          <label for="hatoken">长期访问令牌</label>
          <input id="hatoken" type="password" v-model="form.ha_token"
                 :placeholder="tokenConfigured ? '已配置，留空表示保持不变' : 'eyJhbGci…'" autocomplete="off" />
        </div>
      </div>
      <p class="hb-hint" style="margin: 12px 0 0">
        在 HA「用户 → 安全 → 长期访问令牌」创建。插件用它读取实体列表并直接调用服务。
      </p>
    </section>

    <section class="hb-card">
      <h2>米家实体排除</h2>
      <p class="hb-hint">米家设备由小爱音箱直接控制即可，插件跳过以避免米家与 HA 双份执行。</p>
      <div class="hb-grid">
        <div class="hb-field">
          <label class="hb-switch">
            <input type="checkbox" v-model="form.exclude_mijia" />
            <span>排除 Xiaomi Home / 米家集成实体（推荐开启）</span>
          </label>
        </div>
        <div class="hb-field">
          <label for="mijkw">补充排除关键词（逗号分隔）</label>
          <input id="mijkw" v-model="form.mijia_keywords" placeholder="例如： Phillips, 海尔智家, haier" />
        </div>
      </div>
      <p class="hb-hint" style="margin: 12px 0 0">
        内置识别：Xiaomi Home（<code>_cn_数字ID</code>）、Xiaomi Miot Auto（<code>型号__属性</code>）、
        官方 miio / xiaomi / lumi / yeelink 等前缀，以及「米家 / 小米 / Xiaomi」等设备名。
      </p>
    </section>

    <section class="hb-card">
      <h2>语音反馈</h2>
      <p class="hb-hint">控制意图命中时打断小爱默认回答，HA 执行完成后由音箱播报结果。</p>
      <div class="hb-grid">
        <div class="hb-field">
          <label class="hb-switch">
            <input type="checkbox" v-model="form.interrupt_xiaoai" />
            <span>打断小爱默认回答（避免两段回复叠加）</span>
          </label>
        </div>
        <div class="hb-field">
          <label class="hb-switch">
            <input type="checkbox" v-model="form.voice_feedback" />
            <span>执行成功后语音播报反馈</span>
          </label>
        </div>
        <div class="hb-field">
          <label for="slbase">Songloft 地址</label>
          <input id="slbase" v-model="form.songloft_base_url" placeholder="http://songloft.local:58091" />
        </div>
        <div class="hb-field">
          <label for="sltoken">Songloft 永久访问令牌</label>
          <input id="sltoken" type="password" v-model="form.songloft_token"
                 :placeholder="songloftTokenConfigured ? '已配置，留空表示保持不变' : 'sl_pat_…'" autocomplete="off" />
        </div>
      </div>
      <p class="hb-hint" style="margin: 12px 0 0">
        用于调用智能音箱插件的「打断回答」和「TTS 播报」接口；在 Songloft「设置 → 永久访问 Token」创建。
      </p>
    </section>

    <section class="hb-card">
      <h2>音乐放行</h2>
      <p class="hb-hint">音乐、点歌类语音完全交给 Songloft 上的音乐插件处理，本插件不打断、不控制、不播报、不消耗 token。</p>
      <div class="hb-grid">
        <div class="hb-field" style="grid-column: 1 / -1">
          <label class="hb-switch">
            <input type="checkbox" v-model="form.music_passthrough" />
            <span>音乐类语音直接放行（推荐开启）</span>
          </label>
          <span class="hb-field-hint">关闭后，音乐语句也会进入本插件的解析流程。</span>
        </div>
        <div class="hb-field" style="grid-column: 1 / -1">
          <label for="mckw">补充音乐关键词（逗号分隔）</label>
          <input id="mckw" v-model="form.music_keywords" placeholder="例如：来段戏曲, 放个播客, 朗读" />
          <span class="hb-field-hint">内置已识别：播放、唱歌、听歌、点歌、下一首、歌单、音乐等常见说法。</span>
        </div>
      </div>
    </section>

    <div class="hb-actions">
      <button class="hb-btn primary" :disabled="saving" @click="saveConfig">
        {{ saving ? '保存中…' : '保存配置' }}
      </button>
      <button class="hb-btn" :disabled="refreshing" @click="refreshEntities">
        {{ refreshing ? '刷新中…' : '刷新实体列表' }}
      </button>
      <button class="hb-btn" @click="showExcluded = !showExcluded">
        {{ showExcluded ? '隐藏米家实体' : '查看米家实体' }}
      </button>
    </div>

    <section class="hb-card">
      <h2>解析测试</h2>
      <p class="hb-hint">不执行设备控制，只查看这条命令走哪条路线（音乐放行 / 米家跳过 / 本地直连 / 大模型）；本地能处理时不消耗 token。</p>
      <div class="hb-grid">
        <div class="hb-field" style="grid-column: 1 / -1">
          <label for="testtext">测试语句</label>
          <input id="testtext" v-model="testText" placeholder="例如：打开书房空调、打开燃气热水器、把客厅窗帘开到一半" />
        </div>
      </div>
      <div class="hb-actions" style="margin: 12px 0">
        <button class="hb-btn" :disabled="testing" @click="runTest">
          {{ testing ? '解析中…' : '测试解析' }}
        </button>
      </div>
      <div v-if="testResult?.routeDecision" class="hb-toast" style="position: static; margin: 12px 0">
        路线来源：{{ testResult.routeDecision.source }}
        <template v-if="testResult.routeDecision.keyword"> · 命中关键词「{{ testResult.routeDecision.keyword }}」</template>
        <template v-if="testResult.routeDecision.binding"> · 指定实体 {{ testResult.routeDecision.binding.entity_id }} / {{ testResult.routeDecision.binding.service }}</template>
        <template v-else-if="testResult.routeDecision.forceLlm"> · 强制大模型</template>
        <template v-else-if="testResult.routeDecision.forceLocal"> · 强制本地</template>
      </div>
      <div v-if="testResult?.mijia?.skipped" class="hb-toast err" style="position: static; margin: 12px 0">
        该设备属于米家集成（{{ testResult.mijia.entity_id }}），插件会跳过，交给小爱控制。
      </div>
      <div v-if="testResult?.localFast?.used" class="hb-toast ok" style="position: static; margin: 12px 0">
        <template v-if="testResult.localFast.engine === 'music'">
          音乐放行（零 token）：{{ testResult.localFast.note || '交给 Songloft 音乐插件处理，本插件不介入' }}
        </template>
        <template v-else>
          {{ testResult.localFast.engine === 'mijia' ? '米家通道' : testResult.localFast.engine === 'binding' ? '指定实体' : '本地通道' }}处理（零 token）：{{ testResult.localFast.reason }}
          <span v-if="testResult.localFast.command"> · {{ testResult.localFast.command.domain }}.{{ testResult.localFast.command.service }} {{ testResult.localFast.command.entity_id }}</span>
        </template>
      </div>
      <div v-if="testResult" class="hb-result">{{ JSON.stringify(testResult, null, 2) }}</div>
    </section>

    <section class="hb-card">
      <h2 class="hb-head-row">
        <span>最近解析记录（{{ (status?.history || []).length }}/{{ status?.historyLimit || 20 }}）</span>
        <button class="hb-btn hb-btn-sm" :disabled="refreshingHistory" @click="refreshHistory">
          {{ refreshingHistory ? '刷新中…' : '刷新' }}
        </button>
      </h2>
      <p class="hb-hint">保留最近 20 次语音的解析与执行结果，每条都标注处理路线，重启后仍保留。</p>
      <div v-if="!(status?.history || []).length" class="hb-hint">暂无记录。</div>
      <div v-else class="hb-table-wrap">
        <table class="hb-table">
          <thead>
            <tr><th>时间</th><th>语音</th><th>处理路线</th><th>结果</th><th>实体 / 服务</th><th>说明</th></tr>
          </thead>
          <tbody>
            <tr v-for="(h, i) in status.history" :key="h.ts + '-' + i">
              <td class="hb-nowrap">{{ h.time }}</td>
              <td>{{ h.text }}</td>
              <td>
                <span class="hb-tag" :class="routeTone(h)">{{ h.route || h.engine || '—' }}</span>
              </td>
              <td>
                <span class="hb-tag" :class="h.action === 'forwarded' ? 'ok' : (h.action === 'ha-error' ? 'err' : 'warn')">
                  {{ h.action === 'forwarded' ? '已执行' : h.action === 'ha-error' ? '失败' : h.action === 'duplicate' ? '去重跳过' : '跳过' }}
                </span>
              </td>
              <td><code>{{ h.entity_id || '—' }}</code><span v-if="h.service"> · {{ h.service }}</span></td>
              <td>{{ h.reason || '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section v-if="showExcluded && excludedEntities.length" class="hb-card">
      <h2>已排除的米家实体（{{ excludedEntities.length }}）</h2>
      <div class="hb-list">
        <span v-for="e in excludedEntities.slice(0, 120)" :key="e.entity_id" class="hb-chip">
          {{ e.friendly_name }} <code>{{ e.entity_id }}</code>
        </span>
      </div>
      <p v-if="excludedEntities.length > 120" class="hb-hint" style="margin: 10px 0 0">仅显示前 120 个。</p>
    </section>

    <section v-if="showEntities && entities.length" class="hb-card">
      <h2>可控实体（{{ entities.length }}）</h2>
      <div class="hb-list">
        <span v-for="e in entities.slice(0, 120)" :key="e.entity_id" class="hb-chip">
          {{ e.friendly_name }} <code>{{ e.entity_id }}</code>
        </span>
      </div>
      <p v-if="entities.length > 120" class="hb-hint" style="margin: 10px 0 0">仅显示前 120 个。</p>
    </section>

    <details class="hb-card">
      <summary>高级设置（一般不用改）</summary>
      <div class="hb-grid">
        <div class="hb-field">
          <label for="freequota">模型免费额度总量（tokens，可选）</label>
          <input id="freequota" type="number" v-model.number="form.llm_free_quota_tokens" min="0" step="1000" placeholder="0 = 不估算" />
        </div>
        <div class="hb-field">
          <label for="ttl">实体缓存时长（毫秒）</label>
          <input id="ttl" type="number" v-model.number="form.entity_ttl_ms" min="1000" step="1000" />
        </div>
        <div class="hb-field">
          <label for="dedup">语音去重窗口（毫秒）</label>
          <input id="dedup" type="number" v-model.number="form.dedup_window_ms" min="0" step="500" />
        </div>
        <div class="hb-field">
          <label class="hb-switch">
            <input type="checkbox" v-model="form.wake_required" />
            <span>必须带唤醒词才处理</span>
          </label>
        </div>
        <div class="hb-field">
          <label for="haurl">旧版 Webhook（规则回退用）</label>
          <input id="haurl" v-model="form.ha_url" />
        </div>
        <div class="hb-field">
          <label for="legtok">旧版 Webhook Token</label>
          <input id="legtok" type="password" v-model="form.legacy_token" autocomplete="off" />
        </div>
      </div>
      <p class="hb-hint" style="margin: 12px 0 0">修改后同样需要点击「保存配置」。</p>
    </details>

  </div>
</template>
