# HA语音桥接 · 安装与配置说明

> 本文所有地址、令牌、账号和设备 ID 均为占位符，请替换为你自己的实际值。切勿把真实令牌提交到 GitHub 或分享给他人。

## 1. 前置条件

| 组件 | 要求 |
| --- | --- |
| Songloft | 宿主版本 ≥ `2.9.5` |
| 智能音箱插件 | 已安装 `miot` / 智能音箱插件，开启「对话监听」并配置 Webhook |
| Home Assistant | 可访问的地址，并创建一个长期访问令牌 |
| 大模型 | 豆包 / 千问 / 其他 OpenAI 兼容 API 的 Key 与模型名 |

## 2. 安装插件

任选一种方式：

### 方式 A：插件商店 GitHub 发现

1. 打开支持发现的客户端（Flutter / Lynx）。
2. 进入 **插件商店 → 选源菜单 → GitHub 发现**。
3. 搜索「HA语音桥接」或 `ha-voice-bridge`。
4. 查看详情后点击安装，并确认「未经 Songloft 审核」提示。

### 方式 B：上传 ZIP

1. 从本仓库的 Release 下载 `ha-voice-bridge.jsplugin.zip`。
2. 在 Songloft 的 JS 插件管理页面上传该文件。
3. 启用插件并打开插件配置页。

## 3. 获取并填写令牌

### 3.1 HA 长期访问令牌

在 Home Assistant：**用户 → 安全 → 长期访问令牌 → 创建令牌**，复制生成的令牌（只显示一次）。填入配置页的「HA 长期访问令牌」。

### 3.2 Songloft 永久访问令牌

在 Songloft 用户/安全设置中创建个人访问令牌，用于调用智能音箱插件的打断与播报接口。填入配置页的「Songloft 永久访问令牌」。

> 令牌只保存在 Songloft 插件存储中，配置页仅显示前 6 位和后 4 位；留空掩码表示保持原值不变。

### 3.3 LLM 配置

配置页提供三个预设：

- `千问`：阿里云百炼兼容模式，默认模型 `qwen-plus`。
- `豆包`：火山方舟兼容模式，默认模型见配置页预填。
- `自定义`：自行填写 base URL 与模型名，需兼容 OpenAI Chat Completions API。

填写 API Key 后保存，插件会用它把语音文本解析成 HA 控制指令。

## 4. 配置 Webhook

在「智能音箱 / miot」插件的 Webhook 设置中新增一条，指向：

```text
http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/ha-voice-bridge/incoming?access_token=<SONGLOFT_TOKEN>
```

说明：

- `<SONGLOFT_HOST>` 是 Songloft 服务器的局域网 IP 或域名，`<SONGLOFT_TOKEN>` 是上一步的永久访问令牌。
- 如果宿主网关不要求鉴权，可以去掉 `?access_token=...` 查询参数。
- Webhook 的 JSON payload 顶层需包含 `account_id`、`device_id`、`device_name` 与 `messages`；智能音箱插件默认推送格式已满足。
- 用户语音取自 `messages[].message.response.answer[].question`。

## 5. 可选：缩短小爱的抢话时间

Webhook 来自智能音箱插件对云端对话记录的定时轮询，默认每 2 秒一次。对话记录生成时小爱的回答已经开始，因此「先说几个字再被打断」是当前架构的固有延迟。

可将智能音箱插件的 `conversation_poll_interval` 调为最小值 1 秒：

```bash
curl -X POST 'http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/miot/config' \
  -H 'Authorization: Bearer <SONGLOFT_TOKEN>' \
  -H 'Content-Type: application/json' \
  -d '{"conversation_poll_interval":1}'
```

桥接插件在收到 Webhook 的第一时间就会发起打断，不会等待大模型返回。

## 6. 验证

在插件配置页点击「测试解析」，输入例如：

- `打开书房空调`
- `关闭客厅灯`
- `把卧室窗帘开到一半`

返回结果中：

- `llm`：大模型给出的 `entity_id`、`domain`、`service`、`service_data`、置信度。
- `rule`：关键词规则兜底的解析结果。
- `mijia.skipped`：若为 `true`，表示设备属于米家集成，插件会跳过并交给小爱控制。

也可直接请求：

```bash
curl -X POST 'http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/ha-voice-bridge/test' \
  -H 'Authorization: Bearer <SONGLOFT_TOKEN>' \
  -H 'Content-Type: application/json' \
  -d '{"text":"打开客厅灯"}'
```

最后用真实语音说一句控制指令，确认 HA 设备动作与音箱播报反馈。

## 7. 米家实体排除

HA 中由米家生态集成接入的设备（小爱音箱本身即可控制），插件默认跳过，避免「米家控制一次 + 插件再控制一次」的双份动作。识别规则：

- **Xiaomi Home**：`<型号>_cn_<数字设备ID>_...`，如 `xiaomi_cn_xxx`、`shhf_cn_110...`
- **Xiaomi Miot Auto**：`<型号>__<属性>` 双下划线，或 `xiaomi_` / `miio_` 前缀
- **官方 miio / xiaomi / lumi / yeelink / roborock / dreame 等**前缀
- 设备名含「米家 / 小米 / Xiaomi / Aqara」等品牌词

在配置页的「米家实体排除」区可关闭该行为，或用「补充排除关键词」追加自定义规则（逗号分隔，匹配 entity_id 与设备名）。点击「刷新实体列表」后，结果会分别给出可控实体数与被排除数，也可展开「查看米家实体」核对。

配置页的「最近解析记录」保留最近 10 次语音的解析与执行结果，重启后仍保留。

## 8. 常见问题

**Q：小爱仍然先说几个字？**
A：见第 5 节。Webhook 是事后通知，无法在小爱开口前拦截；已改为最小轮询间隔和立即打断。

**Q：配置页显示「LLM 未启用（HA 令牌）」？**
A：大模型链路需要同时配置 LLM API Key、模型和 HA 长期令牌；缺少 HA 令牌时只运行规则兜底。

**Q：燃气热水器 / water_heater 识别不到？**
A：插件已内置 `water_heater` 域规则，支持 `turn_on` / `turn_off` / `set_temperature`。如设备名称特殊，可在配置页刷新实体列表后重试。

**Q：为什么有的设备没被控制？**
A：大模型只能从 HA 实体列表中选择。请在 HA 中给设备设置清晰的 `friendly_name`，或在配置页刷新实体列表。

## 9. 安全提醒

- 不要将真实令牌、局域网 IP、账号 ID、音箱设备 ID 写入 Issue、README 或截图。
- 本插件会将 HA 与 Songloft 令牌保存在插件存储中；请仅在你控制的服务器上使用。
- 社区插件通过 GitHub 发现安装时不会被 Songloft 官方审核，请先阅读源码与权限声明。
