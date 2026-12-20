# magpie-plugin-trae-enterprise-pat

把 **Trae 企业版 PAT** 直接接入 magpie 的独立插件（OpenCode v1 server 插件形态）。
不依赖本地适配进程，不修改、不影响社区插件 `@magpie-community/opencode-trae-auth` 提供的 `trae-cn` provider，两者可并存。

- 插件包名：`magpie-plugin-trae-enterprise-pat`（版本 `0.1.0`，`"type": "module"`，入口 `./index.mjs`）
- provider id：`trae-enterprise-pat`
- 模型：`trae-enterprise-pat/DeepSeek-V4.1-Flash-1214`，另有 `__dev` / `__max` 两个变体
- 上游：`https://api.enterprise.trae.cn`（企业版私有接口，非公开 OpenAI 兼容 API）

---

## 1. 安装与启用

### 1.1 从本地路径安装

```bash
magpie plugin add "D:\00-workspace\00-dsh\trae-enterprise-pat"
magpie plugin list                       # 确认 magpie-plugin-trae-enterprise-pat 已登记
magpie plugin on magpie-plugin-trae-enterprise-pat    # 关闭用 off
magpie models                            # 应出现 trae-enterprise-pat/* 三行
```

插件以 `"private": true` 发布，只作为本地/私有插件使用，不走 npm registry。

### 1.2 配置 PAT

PAT 存放在 magpie 的统一凭据文件 `~/.config/magpie/plugin-auth.json`
（Windows：`C:\Users\<你>\.config\magpie\plugin-auth.json`），键为 provider id：

```json
{
  "trae-enterprise-pat": { "type": "api", "key": "<PAT>" }
}
```

PAT 形如 `trae-lt-…`。也可以走 magpie 的登录/凭据流程（对应 `auth.methods` 里的
`{ "type": "api", "label": "Trae 企业版 PAT" }`），由宿主写入同一文件；两种方式等价，
不要手改 `providers.json`。

### 1.3 为什么不用手写 providers.json

插件在 `config(c)` 钩子里自行注册 provider，宿主解析后得到
`plugin://trae-enterprise-pat/v1` 这个内部 base URL；真实上游地址由 `auth.loader`
返回的 `baseURL` 与 `fetch` 钩子接管（见第 3 节）。手工在 `providers.json` 里再加一条
只会产生重复/无效条目。

---

## 2. 插件形态与导出约束

入口只导出**一个** `default` 函数：

```js
export default async function traeEnterprisePatPlugin(input, options) {
  return { config, provider, auth };
}
```

三块返回值的职责：

| 返回字段 | 作用 |
| --- | --- |
| `config` | 注册 provider：名称、`npm: "@ai-sdk/openai-compatible"`、`api`、`models` 表 |
| `provider` | `{ id, models(p) }`，向宿主提供模型目录 |
| `auth` | `{ provider, methods, usage(getAuth), loader(getAuth) }` |

`auth.methods` 只有一项 `type: "api"`（PAT 方式，无 OAuth 跳转）。
`auth.loader(getAuth)` 返回 `{ baseURL, apiKey, fetch }`，其中 `apiKey` 固定为占位符
`"placeholder"`——真正的鉴权在 `fetch` 内部用 PAT 换 JWT 完成，PAT 不会作为 Bearer 发出。
`auth.usage(getAuth)` 供宿主账号卡片调用（见第 5 节）。

> **导出约束**：源码只 `export default`。不要在 `index.mjs` 里额外导出命名函数——
> 宿主会把插件的导出函数逐个当插件入口调用，多导出一个就会多跑一次初始化。

---

## 3. 实现原理（数据流）

```
调用方(OpenAI 兼容请求)
   │  POST /chat/completions  { model, messages, tools, max_tokens, reasoning_effort, stream }
   ▼
magpie 宿主 → plugin://trae-enterprise-pat/v1 → auth.loader(...).fetch   ← 本插件
   │  1) 读 PAT：getAuth().key
   │  2) PAT --ExchangeToken--> Cloud-IDE-JWT（内存缓存，提前 5 分钟续期）
   │  3) OpenAI body → Trae llm_raw_chat body
   ▼
https://api.enterprise.trae.cn/api/ide/v2/llm_raw_chat   (SSE)
   │  event: output / token_usage / done / error
   ▼
Trae SSE → OpenAI SSE（或一次性 chat.completion JSON）
```

关键实现点：

- **PAT → JWT**：`ExchangeToken` 换票，JWT 只放进程内存（`jwt` / `jwtExp` / `jwtPat`），
  不落盘、不打日志；PAT 变化即失效重换；并发请求共用同一个 in-flight 兑换 Promise，避免打爆上游。
- **续期**：`JWT_REFRESH_SKEW_MS = 5 * 60 * 1000`，过期前 5 分钟即重换；
  聊天请求若返回 `401/403`，会强制刷新 JWT 并**重试一次**（仅一次）。
- **路由**：`fetch` 钩子只接两种请求——`GET /models`（本地返回模型列表）与
  `POST /chat/completions`；其余方法/路径返回 404 的 OpenAI 风格错误体。
- **超时**：单请求总超时 `REQUEST_TIMEOUT_MS = 600000`（10 分钟），
  空闲超时 `IDLE_MS = 120000`（120 秒无数据即放弃本轮，返回 504 `idle_timeout`）。
- **日志**：`logLine` 只写事件与状态（模型名、effort、max_tokens、finish、字符数），
  绝不写 PAT / JWT。

---

## 4. 请求协议与地址

### 4.1 PAT → Cloud-IDE-JWT

```
POST https://api.enterprise.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken
content-type: application/json
accept: application/json
user-agent: codex_exec/0.206.1-tob (trae-enterprise-pat) unknown (codex_exec; 0.206.1-tob)

{ "RefreshToken": "<PAT>", "ClientID": "app_EMoamEEZ73f0CkXaXp7hrann" }
```

响应中取 `Data.Token`（兼容 `data.Token` / `Result.Token` / `result.Token`）即 JWT。
有效期优先取 `Data.TokenExpireAt` / `Data.ExpiresAt`，否则解 JWT 的 `exp`
（约 14 天量级，源码不硬编码，按上述顺序推导）；全部缺失时兜底 1 小时。
`ClientID` 是固定常量，不是密钥；PAT 才是凭据。

### 4.2 聊天请求

```
POST https://api.enterprise.trae.cn/api/ide/v2/llm_raw_chat
content-type: application/json
accept: text/event-stream
originator: codex_exec
user-agent: codex_exec/0.206.1-tob (trae-enterprise-pat) unknown (codex_exec; 0.206.1-tob)
x-request-id: <randomUUID>
authorization: Cloud-IDE-JWT <JWT>
x-app-id: 7b3f9dc2-8a4e-5c6d-2f1b-9e4a3c5b7df0
x-ide-function: chat
x-ide-version: 99.99.99
x-ide-version-code: 20260908
version: 0.206.1-tob
```

请求体（按源码 `buildTraeBody` 字段顺序）：

```json
{
  "function": "chat",
  "config_name": "DeepSeek-V4.1-Flash-1214",
  "model_name": "DeepSeek-V4.1-Flash-1214__dev",
  "user_input": "",
  "messages": [ { "role": "user", "content": [{ "type": "text", "text": "..." }] } ],
  "session_id": "<uuid>",
  "conversation_id": "<uuid>",
  "metadata": { "agent_type": "chat", "use_prompt_cache_pool": true },
  "tools": [ { "type": "function", "function": { "name": "...", "description": "...", "parameters": "{...json string...}" } } ],
  "mode_type": 0,
  "access_type": 4,
  "custom_model": {
    "config_name": "DeepSeek-V4.1-Flash-1214",
    "model_name": "DeepSeek-V4.1-Flash-1214__dev",
    "is_preset": true,
    "use_remote_service": true,
    "reasoning_effort": "light"
  },
  "reasoning_effort_level": "light",
  "max_tokens": 8192
}
```

- `custom_model` 与 `reasoning_effort_level` 只在 effort 非空时添加（本插件恒有值）。
- `__max` 变体额外带 `"model_auto_selection": { "strategy": "max" }` 与
  `"context_window_size": 1000000`。
- `session_id` / `conversation_id` 每次请求都重新 `randomUUID()`，不复用会话。
- `tools[].function.parameters` 是**字符串化**的 JSON Schema，不是对象。
- `mode_type: 0`、`access_type: 4` 为常量。

### 4.3 模型名映射（重要）

| 对外模型 id | `config_name` | `model_name`（上游真实名） | 备注 |
| --- | --- | --- | --- |
| `DeepSeek-V4.1-Flash-1214` | `DeepSeek-V4.1-Flash-1214` | `DeepSeek-V4.1-Flash-1214__dev` | 默认档，自动带 `__dev` |
| `DeepSeek-V4.1-Flash-1214__dev` | 同上 | `DeepSeek-V4.1-Flash-1214__dev` | 显式 dev |
| `DeepSeek-V4.1-Flash-1214__max` | 同上 | `DeepSeek-V4.1-Flash-1214__max` | 另带 `model_auto_selection.max` |

请求里的 `model` 允许带 `trae-enterprise-pat/` 前缀，插件会剥掉；带 `__dev`/`__max`
但不在映射表里的名字按正则 `^(.+?)__(dev|max)$` 兜底放行（`efforts` 为 null，回落到默认档位集合）。

**裸名不带后缀会失败**：上游返回业务码 `4023` 表示「不认识这个模型名」，源码会把提示
拼进错误消息（`（上游不认识这个模型名：请确认使用带 __dev/__max 后缀的真实模型名）`）。

### 4.4 reasoning_effort 映射

本插件路由支持的上游档位为 `TRAE_EFFORTS = ["light", "high", "extra_high"]`，默认
`DEFAULT_EFFORT = "low"`。映射阶梯（`EFFORT_LADDER`，从低到高）：

```
[ light, low, minimal, none ] → [ medium ] → [ high ] → [ extra_high, xhigh ] → [ max, ultra ]
```

请求里取值的顺序：`reasoning_effort` → `reasoning.effort` → `reasoning_effort_level` → 默认 `low`。

- 命中支持集直接用；否则沿阶梯**先向上找**最近的受支持档位，再向下找，最后回落。
- 因此默认 `low` → 实际发 `light`；`medium` 上游没有对应档 → 会升到 `high`；
  `max` / `ultra` → `extra_high`。
- 注意 `light` 档推理最省，`high`/`extra_high` 更容易把输出预算烧在思考上（见 4.6）。

### 4.5 输出预算与参数

```js
DEFAULT_MAX_TOKENS = 8192
MAX_OUTPUT_CAP     = 16000
MIN_OUTPUT_TOKENS  = 64
```

- 取 `max_tokens`，缺失时取 `max_completion_tokens`，都没有则 8192；
- 小于 64 抬到 64；大于 16000 压到 16000。
- 模型卡片里 `limit.output` 报的就是 16000，`limit.context` 报 1000000。
- 本地还有一层**输出预算保护**：按 `approxTokens` 估算已产出（CJK 字符按 1 token，
  其余按 4 字符 1 token），累计达到 `max_tokens` 即主动断流并把 `finish_reason` 记为 `length`。
  这是近似值，不是上游计费口径。

### 4.6 响应转换

上游是 SSE，事件名有 `output`、`token_usage`、`done`、`error` / `biz_error`：

- `event: output` 里取 `data.reasoning_content`（思考）、`data.response`（正文）、
  `data.tool_calls`（按 `index` 增量拼 `function_call.arguments`）。
- `event: token_usage` → usage；`event: done` 取 `finish_reason` 与 `data.usage`。
- `error` / `biz_error` 记首个错误，若最终没有任何可见输出则抛出。

**流式**（`stream: true`）：

- 每块形如 `data: {"id":"chatcmpl-…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{…},"finish_reason":null}]}`；
- 思考走 `delta.reasoning_content`，正文走 `delta.content`，**不占用 `content`**；
- 首个 `delta` 带 `"role": "assistant"`；
- 在出现可见正文/工具调用之前，`reasoning_content` 会**先在内存里攒着**，避免只吐思考不吐正文时前端显示空转；一旦正文到达先冲刷思考再发正文；
- 结束块 `delta: {}` 带 `finish_reason` 与 `usage`；若请求带 `stream_options.include_usage`，再补一个 `choices: []` 的纯 usage 块；
- 最后 `data: [DONE]`。
- 若在**任何可见输出之前**失败，直接以 JSON 错误体返回（HTTP 502 等），而不是先开一个 200 再往流里塞错误；已经吐过正文后再出错，则在流内发 `data: {"error":{…}}` 再 `[DONE]`。

**非流式**（`stream: false`）：组装标准 `chat.completion`：

```json
{
  "id": "chatcmpl-…", "object": "chat.completion", "created": 1734566400,
  "model": "<请求里的 model 原样回显>",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "…", "reasoning_content": "…", "tool_calls": [] }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 0, "completion_tokens": 123, "total_tokens": 123 }
}
```

`finish_reason` 归一化为 `stop` / `length` / `tool_calls`；上游 `length`、`max_tokens`、
`max_output_tokens`、`token_limit` 等写法统一成 `length`。

usage 映射：上游 `prompt_tokens` / `completion_tokens` / `total_tokens` 直取；
有 `reasoning_tokens` 则补 `completion_tokens_details.reasoning_tokens`；
有 `cache_read_input_tokens` 则补 `prompt_tokens_details.cached_tokens`。
上游没给 usage 时退化为本地估算（`prompt_tokens: 0`，completion 用 `approxTokens` 累计）。

### 4.7 「空正文」的显式报错

推理模型最容易踩的坑：`max_tokens` 太小，预算全花在思考上，正文为空。源码判断条件是
**content 为空且没有 tool_calls**，此时：

- 若 `finish_reason=length`（或本地预算截断）：抛
  `502` / `type: "upstream_empty_output"` / `code: "length_exhausted_empty_content"`，
  消息里带上 `max_tokens`、`reasoning_content` 的字符数与 token 估算，并提示「提高 max_tokens 或把 reasoning_effort 降到 low」；
- 若上游给了 `error` 事件：`code: "upstream_error_event"`，消息为上游原文；
- 其他空响应：`code: "empty_content"`。

这些错误在流式模式下会以 JSON 错误体先行返回（未产生可见输出时），所以调用方看到的是明确的
502 + code，而不是「200 但空流」。

### 4.8 上游错误归一化

| 上游情况 | 返回 |
| --- | --- |
| 网络不可达 | 502 `upstream_unreachable` / `transport` |
| `ExchangeToken` 失败 | 502 `upstream_auth_error` / `exchange_failed`（含上游 message，截断 200 字） |
| `llm_raw_chat` 401/403（重试后仍失败） | 502 `upstream_auth_error` / `unauthorized` |
| 上游 429 | 429 `upstream_error` / `upstream_http_429` |
| 上游其他非 2xx | 502 `upstream_error` / `upstream_http_<status>` |
| 空闲超时（120s 无数据） | 504 `upstream_timeout` / `idle_timeout` |
| 总超时（600s） | 504 `upstream_timeout` / `request_timeout` |
| 客户端取消 | 499 `cancelled` |

---

## 5. 账号与额度（`auth.usage`）

`auth.usage(getAuth)` 返回宿主账号卡片需要的字段：

```js
{ plan: "Enterprise", user: "z***@example.com", until: "<ISO 时间>", signIn: "kept", windows: [...] }
```

- **本地解码** JWT 的 payload（不验签、不发网络请求拿身份）：账号字段可能嵌在
  `claims.data` 里，取 `email` / `name` / `user_id` / `id`、`tenant_id` / `tob_tenant_id`、
  `scope`，过期时间取 `exp`。`user` 会做打码（邮箱保留域名首位，长 id 截断）。
- `until` = JWT 过期时间（ISO），也就是「当前凭据还能用到什么时候」。
- 之后**尽力而为**地读企业额度：POST `https://console.enterprise.trae.cn` 的两个路径
  `/trae/gtm/tob/api/v1/config/get_personal_quota`、
  `/trae/gtm/tob/api/v1/config/get_user_model_usage`，body 为 `{}`，
  请求头额外带 `x-cloudide-token: <JWT>`，单请求超时 7 秒。
- 从任意嵌套 JSON 里递归挖 `{name, used, limit, unit, resetsAt}`（最多 8 个窗口、深度 4），
  键名有 `USED_KEYS` / `LIMIT_KEYS` / `NAME_KEYS` / `RESET_KEYS` 几组候选。
- **实测不可用**：这两个接口需要 TOB 控制台会话，PAT 换来的 Cloud-IDE-JWT 无权访问，
  业务码 `30017`。此时不缓存错误、不伪装数据，而是：
  - `error` 填 `USAGE_BLOCKED_HINT`（「额度需企业控制台会话，PAT 无权读取（仅显示账号信息与 JWT 有效期）」）并附首个错误；
  - `windows` 放一条占位：`{ name: "企业额度", used: null, aside: "PAT 无权读取企业控制台额度", display: "不可读；Cloud-IDE-JWT 有效至 YYYY-MM-DD" }`。
  - 部分成功时 `windows` 是真实数据，`error` 记为「部分额度不可读：…」。
- **checkin 未实现**：企业版没有个人版那种签到领额度，插件也不提供 `checkin`。
- 若 PAT 缺失或换票失败：返回 `{ error: "...", signIn: "kept" }`，`signIn: "kept"` 表示不要清除已存凭据。

`_usage_test.mjs` 是同目录下的手动验证脚本，只从 `plugin-auth.json` 读 PAT 并打印脱敏摘要
（keys/plan/user/until/windows 前几条），可以直接跑来看账号卡片数据。

---

## 6. 地址汇总

| 地址 | 用途 | 状态 |
| --- | --- | --- |
| `https://api.enterprise.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken` | PAT → Cloud-IDE-JWT | 本插件使用，实测可用 |
| `https://api.enterprise.trae.cn/api/ide/v2/llm_raw_chat` | 聊天（SSE） | 本插件使用，实测可用 |
| `https://api.enterprise.trae.cn/v1` | provider 的 `api` / `baseURL` 占位（请求被 `fetch` 钩子在本地接管，不会真发到该路径） | 仅占位 |
| `https://console.enterprise.trae.cn/trae/gtm/tob/api/v1/config/get_personal_quota` | 企业个人额度 | 实测业务码 30017，PAT 无权 |
| `https://console.enterprise.trae.cn/trae/gtm/tob/api/v1/config/get_user_model_usage` | 分模型用量 | 实测业务码 30017，PAT 无权 |
| `https://api.enterprise.trae.cn/api/ide/v1/batch_get_detail_param` | 模型目录/详情（参考） | **本插件未使用** |
| `https://api.enterprise.trae.cn/.../GetUserInfo` | 用户信息（参考） | **本插件未使用**（身份直接解 JWT） |
| `https://trae-api-cn.mchost.guru` | `@magpie-community/opencode-trae-auth` 的 OAuth 上游 | 与本插件无关，仅说明两个 provider 的上游不同 |

---

## 7. 限制与排查

### 7.1 已知限制

1. **额度不可读**：企业控制台额度接口需要 TOB 会话，PAT 只能读账号与 JWT 有效期。这是上游权限设计，不是 bug。
2. **私有接口**：`llm_raw_chat` / `ExchangeToken` 都是 Trae 客户端私有接口，随时可能改字段、改版本头、加风控；出问题时先比对 `x-ide-version`、`x-ide-version-code`、`version` 三个常量。
3. **模型名后缀**：裸 `DeepSeek-V4.1-Flash-1214` 会被插件自动改写成 `__dev`；如果你直连上游调试，必须自己带后缀，否则 4023。
4. **模型选择器缓存**：安装/启用插件后如果不重启 DSH，模型选择器可能仍显示旧列表，刷新页面或重启即可。
5. **`max_tokens` 过小**：推理预算会吃掉全部输出，表现为 502 + `length_exhausted_empty_content`。这不是网络问题。
6. **只能聊天**：仅实现 `/models` 与 `/chat/completions`，没有 embeddings、images、audio 等端点。
7. **无流式重连**：上游断流即按 502 处理，不自动续传。

### 7.2 排查顺序

```bash
# 1) 插件是否装上、是否启用
magpie plugin list
magpie plugin on magpie-plugin-trae-enterprise-pat

# 2) 模型是否注册（应有三条 trae-enterprise-pat/*）
magpie models

# 3) provider 连通性（会实际走一次 PAT→JWT + 聊天）
magpie provider test trae-enterprise-pat
```

直接对网关发请求（把 `<PAT>` 与 base URL 换成你的实际值）：

```bash
# 非流式，最小请求
curl -sS http://127.0.0.1:<port>/v1/chat/completions \
  -H "content-type: application/json" \
  -H "authorization: Bearer <PAT>" \
  -d '{"model":"trae-enterprise-pat/DeepSeek-V4.1-Flash-1214","messages":[{"role":"user","content":"ping"}],"max_tokens":256}'

# 流式 + reasoning 关闭到最低档
curl -N http://127.0.0.1:<port>/v1/chat/completions \
  -H "content-type: application/json" \
  -H "authorization: Bearer <PAT>" \
  -d '{"model":"trae-enterprise-pat/DeepSeek-V4.1-Flash-1214","messages":[{"role":"user","content":"ping"}],"stream":true,"max_tokens":1024,"reasoning_effort":"light"}'
```

（这里的 `Bearer <PAT>` 由 magpie 的 loader 换成 JWT，插件不读 `authorization` 头，
只读 `getAuth().key`；直连本插件时该头可有可无。）

### 7.3 错误码对照

| 现象 | 含义 | 处理 |
| --- | --- | --- |
| 401 `missing_pat` | `plugin-auth.json` 里没有 `trae-enterprise-pat.key` | 补 PAT |
| 502 `exchange_failed` | PAT 无效/过期/被回收 | 换新 PAT |
| 502 `unauthorized` | JWT 被拒（重试后仍 401/403） | 检查 PAT 权限、是否被踢下线 |
| 404 `model_not_found` | 模型 id 不在 `MODEL_LIST` | 用三选一 |
| 502 `length_exhausted_empty_content` | 预算被思考吃光 | 提高 `max_tokens`、降 effort |
| 502 `upstream_http_4023` | 上游不认识模型名 | 用带 `__dev`/`__max` 的名字 |
| 504 `idle_timeout` | 120 秒无数据 | 重试；持续则查网络/上游 |
| 429 | 上游限流 | 退避重试 |

---

## 8. 安全须知

- PAT 只存 `~/.config/magpie/plugin-auth.json`，**不要**写进源码、`.env`、日志、issue 或本文档。
- 不要打印 JWT 全文；排障只记录过期时间与状态码（插件自身也遵守这一点）。
- `<PAT>`、`Cloud-IDE-JWT` 都是凭据等价物，泄露即等于账号被接管，发现泄露立刻在 Trae 企业控制台吊销重发。
- `ClientID` / `x-app-id` 是公开常量，不是密钥；但拿到 PAT 的人可以用它们自助换票，所以保护重点是 PAT。
- 不要提交 `plugin-auth.json`、`.env`、抓包文件到任何仓库。

---

## 9. 文件

| 文件 | 说明 |
| --- | --- |
| `index.mjs` | 插件全部实现（provider 注册、协议转换、JWT 缓存、usage） |
| `package.json` | 包元数据，`main: ./index.mjs` |
| `_usage_test.mjs` | 手动验证 `auth.usage` 的脚本（读本机 `plugin-auth.json`，输出脱敏摘要） |
| `README.md` | 本文档 |
