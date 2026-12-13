# HA语音桥（ha-voice-bridge）

一个独立的 Songloft JS 插件：接收智能音箱插件（miot）推送的语音对话，**简单命令本地识别并直接调用 HA REST API，只有复杂语句才交给大模型**，执行完成后用音箱播报中文反馈。

## 功能

- 接收智能音箱插件的「对话 Webhook」，提取用户语音文本。
- **音乐彻底放行**：音乐/点歌类语音完全交给 Songloft 音乐插件处理，本插件不打断、不控制、不播报、不消耗 token（`music_passthrough` 可关闭，支持补充关键词）。
- **本地优先、省 token**：米家设备、闲聊/定时直接跳过；开灯、关空调、调窗帘等明确命令本地命中实体后直连 HA，均不消耗 token；只有多设备、批量、模糊表达、媒体内容等复杂语句才调用大模型（`local_fast_path` 可关闭）。
- 实时拉取 HA 实体列表（带缓存），复杂语句交给 OpenAI 兼容大模型选择 `entity_id` 与服务；调用前按房间/设备域/名称相关性裁剪到最多 40 个实体，进一步省 prompt token。
- 直接调用 HA REST API，不经过米家；支持灯、窗帘、空调、热水器、风扇、开关、媒体播放器、场景、脚本等域。
- **燃气热水器零冷水**：作为独立 `switch` 开关识别，`打开/关闭零冷水`、`打开燃气热水器零冷水`、`打开零冷水点动` 分别控制 `*_zero_cold_water` 与 `*_zero_cold_pulse` 实体，不会误开热水器本体。
- **手动控制路线**：解析模式三档可选（本地优先 / 大模型优先 / 纯本地规则），并可按关键词强制走本地或大模型；支持 `关键词 => entity_id` 形式的实体绑定（可加 `|service`），命中即本地直连指定实体。**关键词与实体都支持通配符** `*` `?` 与中文友好名：关键词侧用 `*` 吞掉「帮我 / 请 / 小爱同学」等前缀（如 `*打开热水器开关 => switch.xxx`），实体侧用 `*` 命中多个实体一起控制（如 `所有灯 => light.*`）。优先级：指定实体 > 强制本地 > 强制大模型 > 解析模式。解析测试会显示 `routeDecision`。
- 内置关键词规则引擎作为大模型的兜底与本地快速通道，按实体名匹配后直连 HA。
- 控制意图命中后立即调用 `/mina/interrupt` 打断小爱默认回答；执行后调用 `/mina/tts` 播报反馈。
- 自动排除米家集成实体（Xiaomi Home / Xiaomi Miot Auto / miio 等），米家设备交给小爱控制，避免双份执行；可配置补充关键词。
- 保留最近 20 次控制解析记录，每条标注「处理路线」（本地直连/本地跳过/大模型/规则直连/音乐放行/米家跳过）及是否消耗 token；按北京时间记录最近 7 天 token 用量，可查询剩余免费额度估算。
- 自带 WebView 配置页：可视化填写 LLM、HA、Songloft 参数，支持「检测连接与获取模型」并显示连接延迟。

## 仓库用途

本仓库用于参与 Songloft 的 **GitHub 社区插件发现**：

- 仓库已添加 `songloft-plugin` topic。
- 默认分支根目录提供符合规范的 `plugin.json`。
- 稳定 Release 提供 `ha-voice-bridge.jsplugin.zip` 安装资产。

在支持发现的 Flutter / Lynx 客户端中，可通过 **插件商店 → 选源菜单 → GitHub 发现** 找到本插件。社区插件会标注「未经 Songloft 审核」，安装前请自行确认。

## 快速开始

1. 在 Songloft 中安装「智能音箱 / miot」插件，并开启对话监听与 Webhook。
2. 本插件的唯一入口 `entryPath` 为 `ha-voice-bridge`，无需修改。
3. 安装本插件后打开插件页面，在配置页填写：
   - LLM 服务商（豆包 / 千问 / 自定义）、API Key、模型；
   - HA 地址与长期访问令牌；
   - Songloft 地址与永久访问令牌（用于打断与播报）；
   - 按需开启「打断小爱默认回答」「执行后语音播报」。
4. 在智能音箱插件的 Webhook 列表中添加本插件接收地址：
   `http://<SONGLOFT_HOST>:58091/api/v1/jsplugin/ha-voice-bridge/incoming?access_token=<SONGLOFT_TOKEN>`
   （如果宿主网关不要求认证，也可省略查询参数。）

完整步骤见 [docs/INSTALL.md](docs/INSTALL.md)。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/incoming` | 接收智能音箱 Webhook |
| GET | `/status` | 运行状态与脱敏配置 |
| POST | `/test` | 测试一句话走本地还是大模型；本地可处理时不调用接口 |
| POST | `/entities` | 刷新 HA 可控实体列表 |
| GET/POST | `/config` | 读取 / 更新配置（密钥脱敏回显） |
| POST | `/llm/models` | 检测连接并获取在线模型列表 |
| POST | `/llm/quota` | 最近 7 天 token 用量与剩余额度信息 |

## 构建

```bash
npm install
npm run build
```

构建产物位于 `dist/ha-voice-bridge.jsplugin.zip`。前端源码在 `frontend/`，使用 Vite 构建后由 Songloft 插件工具链打包。

## 隐私与安全

- 仓库与文档中**不包含**任何真实令牌、局域网地址、账号、设备 ID 或个人姓名；示例均使用占位符。
- 所有密钥只保存在 Songloft 插件存储中，配置页只显示掩码。
- 本插件需要 HA 长期访问令牌与 Songloft 永久令牌；请仅在你信任的服务器上使用，并自行保管令牌。

## License

MIT
