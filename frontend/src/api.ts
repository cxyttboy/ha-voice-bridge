// 插件页面里的 API 请求：优先用宿主注入的 apiGet/apiPost（自带认证），
// 浏览器直连时回退到 fetch + Bearer token。
function pluginBase(): string {
  const match = window.location.pathname.match(/^(.*\/api\/v1\/jsplugin\/[^/]+)/);
  return match ? match[1] : '/api/v1/jsplugin/ha-voice-bridge';
}

function decode(payload: any): any {
  if (payload && typeof payload === 'object' && 'success' in payload) {
    if (payload.success === true) return payload.data;
    throw new Error(payload.error || '请求失败');
  }
  if (payload && payload.ok === false) throw new Error(payload.error || '请求失败');
  return payload;
}

async function request(path: string, method: 'GET' | 'POST', body?: unknown): Promise<any> {
  const host = window.SongloftPlugin;
  if (method === 'GET' && host?.apiGet) return decode(await host.apiGet(path));
  if (method === 'POST' && host?.apiPost) return decode(await host.apiPost(path, body ?? {}));

  const token = host?.getAuthToken?.() || '';
  const response = await fetch(`${pluginBase()}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok && payload?.ok !== false) {
    throw new Error(payload?.error || payload?.detail || `请求失败 (${response.status})`);
  }
  return decode(payload);
}

export function apiGet(path: string): Promise<any> {
  return request(path, 'GET');
}

export function apiPost(path: string, body: unknown = {}): Promise<any> {
  return request(path, 'POST', body);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '未知错误');
}
