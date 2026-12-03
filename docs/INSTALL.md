# HA语音桥接 · 安装说明

> 这是一个独立的 Songloft JS 插件：接收智能音箱插件推送的语音，用大模型解析成 Home Assistant 控制指令，并直接调用 HA REST API 执行。
> 本文所有地址、令牌、账号和设备 ID 均为占位符，请替换为你自己的实际值。

## 一、工作流程

```text
小爱音箱说话
  → 智能音箱 / miot 插件的对话 Webhook
  → 本插件（大模型或规则解析）
  → Home Assistant REST API
  → 音箱播报执行结果
```

- 米家生态设备默认跳过，交给小爱自己控制，避免双份执行。
- 识别到控制意图立即打断小爱默认回答，执行后播报中文反馈。
- 保留最近 10 次解析记录；按北京时间记录最近 7 天 token 用量。

## 二、前置条件

| 组件 | 要求 |
| --- | --- |
| Songloft | 宿主版本 ≥ `2.9.5` |
| 智能音箱 / miot 插件 | 已安装，开启「对话监听」并配置 Webhook |
| Home Assistant | 可访问的地址，并创建一个长期访问令牌 |
| 大模型 | 豆包 / 千问 / 其他 OpenAI 兼容 API 的 Key 与模型名 |

## 三、安装插件

任选一种方式：

**方式 A：插件商店 GitHub 发现**

1. 打开支持发现的客户端（Flutter / Lynx）。
2. 进入 **插件商店 → 选源菜单 → GitHub 发现**。
3. 搜索「HA语音桥接」或 `ha-voice-bridge`。
4. 查看详情后安装，并确认「未经 Songloft 审核」提示。

**方式 B：上传 ZIP**

1. 从本仓库 Release 下载 `ha-voice-bridge.jsplugin.zip`。
2. 在 Songloft 的 JS 插件管理页面上传。
3. 启用插件并打开插件配置页。

## 四、配置

打开插件页面后，按以下顺序填写：

### 1. 基础设置
- 桥接开关：开启。
- 解析模式：`大模型决策（推荐）`。没有 API Key 时可选「关键词规则」。

### 2. 大模型设置
- 服务商预设：豆包 / 千问 / 自定义，选好后 Base URL 自动填好。
- API Key：粘贴服务商创建的 Key。
- **默认模型**：点右侧「⟳ 检测连接与获取模型」，会从服务商拉取当前账号可用模型；成功后显示「已连接 · xx ms」，在下拉框中选一个模型。获取失败时仍可手工填写模型名。
- 超时与温度：保持默认即可。

### 3. Home Assistant
- HA 地址：例如 `http://homeassistant.local:8123`。
- 长期访问令牌：在 HA「用户 → 安全 → 长期访问令牌 → 创建令牌」获取，只显示一次。

### 4. 语音反馈
- Songloft 地址：`http://<SONGLOFT_HOST>:58091`。
- Songloft 永久访问令牌：在 Songloft 用户/安全设置中创建，用于调用打断和播报接口。
- 按需开启「打断小爱默认回答」「执行成功后语音播报反馈」。

### 5. 米家实体排除
- 默认开启，识别 Xiaomi Home、Xiaomi Miot Auto、miio 等集成及「米家/小米/Xiaomi」设备名。
- 可追加自定义排除关键词，或用「刷新实体列表 / 查看米家实体」核对。

最后点 **保存配置**。密钥类字段显示掩码，留空表示保持原值不变。

## 五、配置 Webhook

在「智能音箱 / miot」插件的 **设置 → 语音 → 对话监听 → Webhook 回调** 中新增一条，指向：

```text
http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/ha-voice-bridge/incoming?access_token=<SONGLOFT_TOKEN>
```

说明：

- 如果宿主网关不要求鉴权，可去掉 `?access_token=...` 查询参数。
- 用户语音取自 `messages[].message.response.answer[].question`；Webhook 顶层建议带 `account_id`、`device_id`、`device_name`，用于打断和播报。
- 如需缩短小爱抢话时间，可将智能音箱插件的 `conversation_poll_interval` 调为最小值 1 秒：
  ```bash
  curl -X POST 'http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/miot/config' \
    -H 'Authorization: Bearer <SONGLOFT_TOKEN>' \
    -H 'Content-Type: application/json' \
    -d '{"conversation_poll_interval":1}'
  ```
  Webhook 是事后通知，无法在小爱开口前拦截，因此「先说几个字再被打断」是当前架构的固有延迟。

## 六、模型与额度

在大模型设置卡片底部点「查询剩余额度」，会显示：

- **当前模型剩余免费额度**：在「高级设置」填写免费总额度后显示估算值；未填写时显示「暂无法实时获取」。厂商没有公开的实时额度 API，准确额度请点「打开额度详情页」在控制台查看。
- **最近 7 天使用 token**：按北京时间逐日统计并绘制条形图，只保留 7 天，插件重启后仍保留。
- 当前模型累计消耗、调用次数，以及全部模型的累计用量。

统计来自大模型每次响应返回的 `usage` 字段，只有实际调用才会累加。

## 七、验证

在配置页「解析测试」输入一句话，例如：

- `打开书房空调`
- `关闭客厅灯`
- `把卧室窗帘开到一半`

返回结果中 `llm` 是大模型给出的实体与服务，`rule` 是关键词规则兜底结果，`mijia.skipped` 为 `true` 表示设备属于米家、插件会跳过。

也可直接请求：

```bash
curl -X POST 'http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/ha-voice-bridge/test' \
  -H 'Authorization: Bearer <SONGLOFT_TOKEN>' \
  -H 'Content-Type: application/json' \
  -d '{"text":"打开客厅灯"}'
```

最后用真实语音说一句控制指令，确认 HA 设备动作与音箱播报反馈。

## 八、常见问题

**Q：配置页显示「LLM 未启用（HA 令牌）」？**
A：大模型链路需要同时配置 LLM API Key、模型和 HA 长期令牌；缺少 HA 令牌时只运行规则兜底。

**Q：燃气热水器 / water_heater 识别不到？**
A：已内置 `water_heater` 域规则，支持 `turn_on` / `turn_off` / `set_temperature`。如设备名称特殊，刷新实体列表后重试。

**Q：为什么有的设备没被控制？**
A：大模型只能从 HA 实体列表中选择。请在 HA 中给设备设置清晰的 `friendly_name`，并刷新实体列表。

**Q：米家设备为什么没反应？**
A：这是设计行为——米家设备交给小爱控制。可在「米家实体排除」区关闭该行为。

## 九、安全提醒

- 不要将真实令牌、局域网 IP、账号 ID、音箱设备 ID 写入 Issue、README 或截图。
- 本插件把 HA 与 Songloft 令牌保存在插件存储中，配置页只显示掩码；请仅在你控制的服务器上使用。
- 社区插件通过 GitHub 发现安装时不会被 Songloft 官方审核，请先阅读源码与权限声明。
