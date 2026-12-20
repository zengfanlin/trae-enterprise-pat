// Trae 企业版 PAT 直连插件（magpie / OpenCode v1 server plugin）。
// 协议逻辑移植自 trae-adapter/server.js：PAT → ExchangeToken → Cloud-IDE-JWT，
// OpenAI chat/completions → llm_raw_chat，Trae SSE → OpenAI SSE。
// 源码不含 PAT / JWT；凭据由 magpie 的 plugin-auth.json 提供（getAuth().key）。

import { randomUUID } from "node:crypto";

const ID = "trae-enterprise-pat";

const HOST = "https://api.enterprise.trae.cn";
const EXCHANGE_PATH = "/cloudide/api/v3/trae/oauth/ExchangeToken";
const CHAT_PATH = "/api/ide/v2/llm_raw_chat";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const APP_ID = "7b3f9dc2-8a4e-5c6d-2f1b-9e4a3c5b7df0";
const IDE_VERSION = "99.99.99";
const IDE_VERSION_CODE = "20260908";
const CLIENT_VERSION = "0.206.1-tob";
const USER_AGENT = `codex_exec/${CLIENT_VERSION} (trae-enterprise-pat) unknown (codex_exec; ${CLIENT_VERSION})`;
const JWT_REFRESH_SKEW_MS = 5 * 60 * 1000;

const DEFAULT_EFFORT = "low";
const DEFAULT_MAX_TOKENS = 8192;
const MAX_OUTPUT_CAP = 16000;
const MIN_OUTPUT_TOKENS = 64;
const IDLE_MS = 120000;
const REQUEST_TIMEOUT_MS = 600000;

// ---- 模型路由 ----
const MODEL_ALIAS = "DeepSeek-V4.1-Flash-1214";
const TRAE_EFFORTS = ["light", "high", "extra_high"];
const ROUTES = {
  [MODEL_ALIAS]: { id: MODEL_ALIAS, configName: MODEL_ALIAS, key: `${MODEL_ALIAS}__dev`, efforts: TRAE_EFFORTS, maxMarker: false },
  [`${MODEL_ALIAS}__dev`]: { id: `${MODEL_ALIAS}__dev`, configName: MODEL_ALIAS, key: `${MODEL_ALIAS}__dev`, efforts: TRAE_EFFORTS, maxMarker: false },
  [`${MODEL_ALIAS}__max`]: { id: `${MODEL_ALIAS}__max`, configName: MODEL_ALIAS, key: `${MODEL_ALIAS}__max`, efforts: TRAE_EFFORTS, maxMarker: true },
};
const MODEL_LIST = [MODEL_ALIAS, `${MODEL_ALIAS}__dev`, `${MODEL_ALIAS}__max`];

function resolveRoute(requested) {
  let name = String(requested || "").trim();
  if (name.startsWith(`${ID}/`)) name = name.slice(ID.length + 1);
  if (ROUTES[name]) return ROUTES[name];
  const m = /^(.+?)__(dev|max)$/.exec(name);
  if (m) {
    return { id: name, configName: m[1], key: name, efforts: null, maxMarker: m[2] === "max" };
  }
  return null;
}

function modelsTable() {
  const out = {};
  for (const id of MODEL_LIST) {
    const route = ROUTES[id];
    const label = route.maxMarker ? "DeepSeek V4.1 Flash 1214 max (Trae Enterprise PAT)" : route.key.endsWith("__dev") ? "DeepSeek V4.1 Flash 1214 (Trae Enterprise PAT)" : "DeepSeek V4.1 Flash 1214 (Trae Enterprise PAT)";
    out[id] = {
      id,
      name: label,
      attachment: false,
      reasoning: true,
      temperature: false,
      tool_call: true,
      limit: { context: route.maxMarker ? 1000000 : 1000000, output: MAX_OUTPUT_CAP },
    };
  }
  return out;
}

class TraeError extends Error {
  constructor(message, status = 502, type = "upstream_error", code = "") {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code || type;
  }
}

function errorBody(message, type, code) {
  return { error: { message, type: type || "upstream_error", param: null, code: code || null } };
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function logLine(msg) {
  // 只记录事件与状态，不记录 PAT / JWT。
  try {
    console.error(`[${ID}] ${msg}`);
  } catch {
    /* ignore */
  }
}

// ---- JWT 兑换与缓存 ----
let jwt = null;
let jwtExp = 0;
let jwtPat = "";
let exchangeInFlight = null;
let exchangePat = "";

function parseExpiry(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) {
    if (/^\d+$/.test(v.trim())) return parseExpiry(Number(v.trim()));
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

function jwtClaimExp(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parseExpiry(payload.exp) || 0;
  } catch {
    return 0;
  }
}

async function exchangeToken(pat) {
  if (!pat) throw new TraeError("未配置 Trae 企业版 PAT（magpie plugin-auth.json 中缺少 trae-enterprise-pat.key）", 401, "config_error", "missing_pat");
  let res;
  try {
    res = await fetch(HOST + EXCHANGE_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": USER_AGENT },
      body: JSON.stringify({ RefreshToken: pat, ClientID: CLIENT_ID }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    throw new TraeError(`ExchangeToken 无法连接上游：${e && e.message ? e.message : String(e)}`, 502, "upstream_unreachable", "exchange_transport");
  }
  const raw = await res.text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const data = json && (json.Data || json.data || json.Result || json.result);
  const token = data && (data.Token || data.token);
  if (!res.ok || typeof token !== "string" || token.length < 20) {
    let detail = "";
    if (json) {
      const meta = json.ResponseMetadata && json.ResponseMetadata.Error;
      detail = (meta && (meta.Message || meta.Code)) || json.Message || json.message || json.msg || "";
    }
    throw new TraeError(`ExchangeToken 失败（HTTP ${res.status}）${detail ? "：" + String(detail).slice(0, 200) : ""}`, 502, "upstream_auth_error", "exchange_failed");
  }
  jwt = token;
  jwtPat = pat;
  jwtExp = parseExpiry(data.TokenExpireAt) || parseExpiry(data.ExpiresAt) || jwtClaimExp(token) || Date.now() + 60 * 60 * 1000;
  logLine(`JWT refreshed, expires at ${new Date(jwtExp).toISOString()}`);
  return jwt;
}

async function getJwt(pat, force) {
  if (!pat) throw new TraeError("未配置 Trae 企业版 PAT", 401, "config_error", "missing_pat");
  if (pat !== jwtPat) {
    jwt = null;
    jwtExp = 0;
    jwtPat = pat;
  }
  if (!force && jwt && Date.now() < jwtExp - JWT_REFRESH_SKEW_MS) return jwt;
  if (!exchangeInFlight || exchangePat !== pat) {
    exchangePat = pat;
    exchangeInFlight = exchangeToken(pat).finally(() => {
      if (exchangePat === pat) exchangeInFlight = null;
    });
  }
  await exchangeInFlight;
  return jwt;
}

// ---- 消息 / 工具转换 ----
function parts(text) {
  return [{ type: "text", text: text == null ? "" : String(text) }];
}

function contentText(content, markImages) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  const out = [];
  for (const p of content) {
    if (typeof p === "string") {
      out.push(p);
      continue;
    }
    if (!p || typeof p !== "object") continue;
    if (p.type === "text" || p.type === "input_text" || p.type === "output_text") {
      if (typeof p.text === "string") out.push(p.text);
    } else if (p.type === "image_url" || p.type === "input_image") {
      if (markImages) out.push("[image omitted]");
    } else if (typeof p.text === "string") {
      out.push(p.text);
    }
  }
  return out.join("\n");
}

function toTraeMessages(messages) {
  const out = [];
  const knownToolCallIds = new Set();
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "").toLowerCase();
    if (role === "system" || role === "developer") {
      const text = contentText(m.content, false);
      if (text) out.push({ role: "system", content: parts(text) });
    } else if (role === "user") {
      const text = contentText(m.content, true);
      out.push({ role: "user", content: parts(text) });
    } else if (role === "assistant") {
      const text = contentText(m.content, false);
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const toolCalls = [];
      calls.forEach((c, index) => {
        const fn = (c && (c.function || c.function_call)) || {};
        const id = c && c.id ? String(c.id) : `call_${index}`;
        knownToolCallIds.add(id);
        toolCalls.push({
          id,
          index,
          type: "function",
          function_call: { name: String(fn.name || ""), arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {}) },
        });
      });
      if (!text && toolCalls.length === 0) continue;
      const msg = { role: "assistant", content: text ? parts(text) : [] };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
    } else if (role === "tool" || role === "function") {
      const text = contentText(m.content, false);
      const id = m.tool_call_id != null ? String(m.tool_call_id) : "";
      if (id && knownToolCallIds.has(id)) {
        out.push({ role: "tool", tool_call_id: id, content: parts(text || "") });
      } else {
        out.push({ role: "user", content: parts(`[result of an earlier tool call]\n${text || "[an earlier tool call returned nothing]"}`) });
      }
    }
  }
  return out;
}

function toTraeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const f = t.function || t;
    if (!f.name) continue;
    out.push({
      type: "function",
      function: {
        name: String(f.name),
        description: typeof f.description === "string" ? f.description : "",
        parameters: typeof f.parameters === "string" ? f.parameters : JSON.stringify(f.parameters || { type: "object", properties: {} }),
      },
    });
  }
  return out;
}

// ---- reasoning_effort 映射 ----
const EFFORT_LADDER = [
  ["light", "low", "minimal", "none"],
  ["medium"],
  ["high"],
  ["extra_high", "xhigh"],
  ["max", "ultra"],
];
const EFFORT_OUT = ["light", "medium", "high", "extra_high", "max"];

function mapEffort(requested, route) {
  const lower = String(requested || DEFAULT_EFFORT || "low").trim().toLowerCase();
  const supported = route.efforts || TRAE_EFFORTS;
  if (supported.includes(lower)) return lower;
  let rung = EFFORT_LADDER.findIndex((names) => names.includes(lower));
  if (rung < 0) rung = 0;
  for (let r = rung; r < EFFORT_LADDER.length; r++) {
    const hit = EFFORT_LADDER[r].find((n) => supported.includes(n));
    if (hit) return hit;
  }
  for (let r = rung - 1; r >= 0; r--) {
    const hit = EFFORT_LADDER[r].find((n) => supported.includes(n));
    if (hit) return hit;
  }
  return EFFORT_OUT[rung] || "light";
}

function pickRequestedEffort(body) {
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) return body.reasoning_effort;
  if (body.reasoning && typeof body.reasoning === "object" && typeof body.reasoning.effort === "string" && body.reasoning.effort.trim()) return body.reasoning.effort;
  if (typeof body.reasoning_effort_level === "string" && body.reasoning_effort_level.trim()) return body.reasoning_effort_level;
  return "";
}

function resolveMaxTokens(body) {
  let n = NaN;
  if (Number.isFinite(Number(body.max_tokens)) && Number(body.max_tokens) > 0) n = Math.floor(Number(body.max_tokens));
  else if (Number.isFinite(Number(body.max_completion_tokens)) && Number(body.max_completion_tokens) > 0) n = Math.floor(Number(body.max_completion_tokens));
  if (!Number.isFinite(n)) n = DEFAULT_MAX_TOKENS;
  if (n < MIN_OUTPUT_TOKENS) n = MIN_OUTPUT_TOKENS;
  return Math.min(n, MAX_OUTPUT_CAP);
}

function buildTraeBody(route, effort, traeMessages, traeTools, maxTokens) {
  const body = {
    function: "chat",
    config_name: route.configName,
    model_name: route.key,
    user_input: "",
    messages: traeMessages,
    session_id: randomUUID(),
    conversation_id: randomUUID(),
    metadata: { agent_type: "chat", use_prompt_cache_pool: true },
    tools: traeTools,
    mode_type: 0,
    access_type: 4,
  };
  if (effort) {
    body.custom_model = {
      config_name: route.configName,
      model_name: route.key,
      is_preset: true,
      use_remote_service: true,
      reasoning_effort: effort,
    };
    body.reasoning_effort_level = effort;
  }
  if (route.maxMarker) {
    body.model_auto_selection = { strategy: "max" };
    body.context_window_size = 1000000;
  }
  body.max_tokens = maxTokens;
  return body;
}

// ---- 协议工具 ----
function approxTokens(text) {
  if (!text) return 0;
  let wide = 0;
  for (const ch of text) if (ch.codePointAt(0) >= 11904) wide++;
  return wide + Math.ceil((text.length - wide) / 4);
}

function upstreamMessage(data, raw) {
  let detail = "";
  if (data && typeof data === "object") {
    for (const key of ["message", "error"]) {
      const v = data[key];
      if (typeof v === "string" && v.trim()) {
        detail = v.trim();
        break;
      }
    }
    if (!detail && data.error && typeof data.error === "object") detail = String(data.error.message || JSON.stringify(data.error));
    if (!detail) {
      try {
        detail = JSON.stringify(data);
      } catch {
        detail = String(raw || "");
      }
    }
    if (Number(data.code) === 4023) detail += "（上游不认识这个模型名：请确认使用带 __dev/__max 后缀的真实模型名）";
  } else {
    detail = String(raw || "");
  }
  return detail.replace(/\s+/g, " ").slice(0, 400);
}

// ---- 上游调用 ----
function traeHeaders(token) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream",
    originator: "codex_exec",
    "user-agent": USER_AGENT,
    "x-request-id": randomUUID(),
    authorization: `Cloud-IDE-JWT ${token}`,
    "x-app-id": APP_ID,
    "x-ide-function": "chat",
    "x-ide-version": IDE_VERSION,
    "x-ide-version-code": IDE_VERSION_CODE,
    version: CLIENT_VERSION,
  };
}

async function openUpstream(pat, body, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getJwt(pat, attempt > 0);
    let res;
    try {
      res = await fetch(HOST + CHAT_PATH, { method: "POST", headers: traeHeaders(token), body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal && signal.aborted) throw new TraeError("请求已取消", 499, "cancelled", "cancelled");
      throw new TraeError(`无法连接 Trae 上游（${HOST}）：${e && e.message ? e.message : String(e)}`, 502, "upstream_unreachable", "transport");
    }
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      logLine(`llm_raw_chat HTTP ${res.status}, refreshing JWT and retrying once`);
      continue;
    }
    return res;
  }
  throw new TraeError("Trae 上游鉴权失败", 502, "upstream_auth_error", "unauthorized");
}

async function* traeEvents(body) {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let event;
  const take = (line) => {
    line = line.replace(/\r$/, "");
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      return null;
    }
    if (!line.startsWith("data:")) return null;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return null;
    try {
      const parsed = JSON.parse(payload);
      const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value: parsed };
      return { event: event || "message", data };
    } catch {
      return null;
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const ev = take(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (ev) yield ev;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const ev = take(buffer);
      if (ev) yield ev;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

function normalizeUsage(data, promptEstimate, completionEstimate) {
  if (data && typeof data === "object") {
    const n = (k) => Number(data[k]) || 0;
    const prompt = n("prompt_tokens");
    const completion = n("completion_tokens");
    if (prompt || completion) {
      const usage = {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: n("total_tokens") || prompt + completion,
      };
      if (n("reasoning_tokens")) usage.completion_tokens_details = { reasoning_tokens: n("reasoning_tokens") };
      if (n("cache_read_input_tokens")) usage.prompt_tokens_details = { cached_tokens: n("cache_read_input_tokens") };
      return usage;
    }
  }
  return null;
}

/**
 * 消费上游 SSE。hooks: { onReasoning, onContent, onToolCalls }
 * 若上游 length 截断/本地预算耗尽且 content 为空（且无 tool_calls）→ 抛 TraeError。
 */
async function streamUpstream(pat, upstreamBody, maxTokens, signal, hooks) {
  hooks = hooks || {};
  const controller = new AbortController();
  let abortReason = "";
  const abort = (reason) => {
    if (!abortReason) abortReason = reason;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  };
  const onOuterAbort = () => abort("client");
  if (signal) {
    if (signal.aborted) abort("client");
    else signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const overallTimer = setTimeout(() => abort("timeout"), REQUEST_TIMEOUT_MS);
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (IDLE_MS > 0) idleTimer = setTimeout(() => abort("idle"), IDLE_MS);
  };

  let res;
  const state = { content: "", reasoning: "", finish: "stop", usage: null, toolCalls: [], outputTokens: 0, stopped: false };
  try {
    try {
      armIdle();
      res = await openUpstream(pat, upstreamBody, controller.signal);
    } catch (e) {
      if (e instanceof TraeError) throw e;
      if (abortReason) {
        if (abortReason === "client") throw new TraeError("请求已取消", 499, "cancelled", "cancelled");
        throw new TraeError("Trae 上游请求超时", 504, "timeout", abortReason);
      }
      throw e;
    }
    armIdle();
    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      let data = null;
      try {
        data = JSON.parse(raw);
      } catch {
        /* not json */
      }
      const detail = upstreamMessage(data, raw);
      const status = res.status === 429 ? 429 : res.status === 400 ? 400 : 502;
      throw new TraeError(`Trae llm_raw_chat HTTP ${res.status}${detail ? "：" + detail : ""}`, status, "upstream_error", `upstream_http_${res.status}`);
    }
    if (!res.body) throw new TraeError("Trae 返回了空响应体", 502, "upstream_protocol_error", "empty_body");

    const toolMap = new Map();
    let errorEvent = null;
    let upstreamFinish = "";
    let upstreamUsage = null;

    try {
      for await (const ev of traeEvents(res.body)) {
        armIdle();
        const data = ev.data;
        if (ev.event === "output") {
          const reasoning = typeof data.reasoning_content === "string" ? data.reasoning_content : "";
          const response = typeof data.response === "string" ? data.response : "";
          if (reasoning) {
            state.reasoning += reasoning;
            if (hooks.onReasoning) hooks.onReasoning(reasoning);
          }
          if (response) {
            state.content += response;
            if (hooks.onContent) hooks.onContent(response);
          }
          const calls = Array.isArray(data.tool_calls) ? data.tool_calls : [];
          for (const call of calls) {
            const key = Number(call && call.index) || 0;
            const fc = (call && (call.function_call || call.function)) || {};
            let st = toolMap.get(key);
            if (!st) {
              st = { index: key, id: call && typeof call.id === "string" && call.id ? call.id : `call_${randomUUID().slice(0, 8)}`, name: "", arguments: "" };
              toolMap.set(key, st);
            } else if (call && typeof call.id === "string" && call.id && st.arguments === "" && !st.name) {
              st.id = call.id;
            }
            if (typeof fc.name === "string" && fc.name) st.name = fc.name;
            const fragment = typeof fc.arguments === "string" ? fc.arguments : fc.arguments !== undefined ? JSON.stringify(fc.arguments) : "";
            st.arguments += fragment;
            if (hooks.onToolCalls) hooks.onToolCalls([{ index: key, id: st.id, name: fc.name, argumentsDelta: fragment }]);
          }
          const deltaTok = approxTokens(response) + approxTokens(reasoning);
          if (deltaTok) {
            state.outputTokens += deltaTok;
            if (state.outputTokens >= maxTokens) {
              state.stopped = true;
              abort("budget");
              break;
            }
          }
        } else if (ev.event === "token_usage") {
          upstreamUsage = normalizeUsage(data, 0, 0) || upstreamUsage;
        } else if (ev.event === "done") {
          if (typeof data.finish_reason === "string" && data.finish_reason) upstreamFinish = data.finish_reason;
          if (data.usage) upstreamUsage = normalizeUsage(data.usage, 0, 0) || upstreamUsage;
        } else if (ev.event === "error" || ev.event === "biz_error") {
          if (!errorEvent) errorEvent = data;
        }
      }
    } catch (e) {
      if (!state.stopped) {
        if (abortReason === "budget") {
          state.stopped = true;
        } else if (abortReason === "client") {
          throw new TraeError("请求已取消", 499, "cancelled", "cancelled");
        } else if (abortReason === "idle") {
          throw new TraeError(`Trae 上游 ${Math.round(IDLE_MS / 1000)} 秒没有数据，已放弃本轮`, 504, "upstream_timeout", "idle_timeout");
        } else if (abortReason === "timeout") {
          throw new TraeError(`Trae 上游请求超时（${REQUEST_TIMEOUT_MS}ms）`, 504, "upstream_timeout", "request_timeout");
        } else {
          throw new TraeError(`读取 Trae 上游流失败：${e && e.message ? e.message : String(e)}`, 502, "upstream_transport", "stream_read");
        }
      }
    }

    state.toolCalls = [...toolMap.values()].sort((a, b) => a.index - b.index).map((t) => ({ id: t.id, name: t.name, arguments: t.arguments || "{}" }));

    const finishRaw = (state.stopped ? "length" : upstreamFinish || "stop").toLowerCase();
    const isLength = state.stopped || ["length", "max_tokens", "max-tokens", "max_output_tokens", "max_output", "token_limit"].includes(finishRaw);
    state.finish = isLength ? "length" : finishRaw === "tool_calls" || finishRaw === "tool_call" || state.toolCalls.length ? "tool_calls" : "stop";
    if (state.toolCalls.length && state.finish === "stop" && !isLength) state.finish = "tool_calls";

    state.usage = upstreamUsage || {
      prompt_tokens: 0,
      completion_tokens: state.outputTokens,
      total_tokens: state.outputTokens,
    };

    const hasVisible = state.content.trim().length > 0 || state.toolCalls.length > 0;
    if (!hasVisible) {
      const reasoningNote = `reasoning_content 已生成 ${state.reasoning.length} 字符（约 ${approxTokens(state.reasoning)} tokens）`;
      if (isLength || errorEvent) {
        if (errorEvent && !isLength) {
          throw new TraeError(`Trae 上游错误：${upstreamMessage(errorEvent, "")}`, 502, "upstream_error", "upstream_error_event");
        }
        throw new TraeError(
          `Trae 上游截断且 content 为空：max_tokens=${maxTokens} 的输出预算已被推理耗尽（${reasoningNote}，finish_reason=length）。` +
            "本轮没有可见回复；请提高 max_tokens 或把 reasoning_effort 降到 low。",
          502,
          "upstream_empty_output",
          "length_exhausted_empty_content",
        );
      }
      if (errorEvent) {
        throw new TraeError(`Trae 上游错误：${upstreamMessage(errorEvent, "")}`, 502, "upstream_error", "upstream_error_event");
      }
      throw new TraeError(`Trae 上游返回了空 content（finish_reason=${state.finish}，${reasoningNote}）。本轮没有可见回复。`, 502, "upstream_empty_output", "empty_content");
    }
    if (errorEvent) logLine(`upstream error event after visible output (ignored): ${upstreamMessage(errorEvent, "").slice(0, 160)}`);
    return state;
  } finally {
    clearTimeout(overallTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

// ---- 请求体读取 ----
async function readBodyText(input, init) {
  let body = init && init.body;
  if (body == null && input instanceof Request) {
    try {
      return await input.clone().text();
    } catch {
      return "";
    }
  }
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  if (typeof Blob !== "undefined" && body instanceof Blob) return await body.text();
  if (typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const c of body) chunks.push(typeof c === "string" ? new TextEncoder().encode(c) : new Uint8Array(c));
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    return new TextDecoder().decode(merged);
  }
  return String(body);
}

// ---- 流式响应 ----
const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
};

async function streamResponse(pat, upstreamBody, maxTokens, modelEcho, includeUsage, outerSignal) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, "")}`;
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();

  const ac = new AbortController();
  let onOuterAbort = null;
  if (outerSignal) {
    if (outerSignal.aborted) ac.abort();
    else {
      onOuterAbort = () => ac.abort();
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  let ctrl = null;
  const pending = [];
  let finished = false;
  let visible = false;
  let settled = false;
  let failure = null;
  let resolveFirst;
  const firstP = new Promise((r) => (resolveFirst = r));
  const bufferedReasoning = [];
  let roleSent = false;

  const enqueue = (text) => {
    if (finished) return;
    if (ctrl) {
      try {
        ctrl.enqueue(encoder.encode(text));
      } catch {
        /* closed */
      }
    } else pending.push(text);
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    if (ctrl) {
      try {
        ctrl.close();
      } catch {
        /* ignore */
      }
    } else pending.push(null);
  };
  const sse = (obj) => enqueue(`data: ${JSON.stringify(obj)}\n\n`);
  const emitDelta = (delta, finishReason = null, usage) => {
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created,
      model: modelEcho,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (finishReason !== null && usage !== undefined) chunk.usage = usage;
    sse(chunk);
  };
  const withRole = (delta) => {
    if (roleSent) return delta;
    roleSent = true;
    return { role: "assistant", ...delta };
  };
  const markVisible = () => {
    if (visible) return;
    visible = true;
    if (!settled) {
      settled = true;
      resolveFirst("ok");
    }
  };
  const flushReasoning = () => {
    if (!bufferedReasoning.length) return;
    emitDelta(withRole({ reasoning_content: bufferedReasoning.join("") }), null);
    bufferedReasoning.length = 0;
  };

  const stream = new ReadableStream({
    start(c) {
      ctrl = c;
      for (const item of pending) {
        if (item === null) {
          try {
            c.close();
          } catch {
            /* ignore */
          }
          pending.length = 0;
          return;
        }
        c.enqueue(encoder.encode(item));
      }
      pending.length = 0;
      if (finished) {
        try {
          c.close();
        } catch {
          /* ignore */
        }
      }
    },
    cancel() {
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    },
  });

  (async () => {
    try {
      const state = await streamUpstream(pat, upstreamBody, maxTokens, ac.signal, {
        onReasoning(text) {
          if (!visible) {
            bufferedReasoning.push(text);
            return;
          }
          emitDelta(withRole({ reasoning_content: text }), null);
        },
        onContent(text) {
          if (!visible) {
            markVisible();
            flushReasoning();
          }
          emitDelta(withRole({ content: text }), null);
        },
        onToolCalls(calls) {
          if (!calls.length) return;
          if (!visible) {
            markVisible();
            flushReasoning();
          }
          for (const c of calls) {
            const fn = {};
            if (c.name) fn.name = c.name;
            if (c.argumentsDelta) fn.arguments = c.argumentsDelta;
            emitDelta(withRole({ tool_calls: [{ index: c.index, id: c.id, type: "function", function: fn }] }), null);
          }
        },
      });
      flushReasoning();
      emitDelta({}, state.finish, state.usage);
      if (includeUsage) sse({ id, object: "chat.completion.chunk", created, model: modelEcho, choices: [], usage: state.usage });
      enqueue("data: [DONE]\n\n");
      finish();
    } catch (e) {
      const err = e instanceof TraeError ? e : new TraeError(e && e.message ? e.message : String(e), 502, "upstream_error", "stream_error");
      if (!visible) {
        failure = err;
        if (!settled) {
          settled = true;
          resolveFirst("error");
        }
        finish();
      } else {
        sse(errorBody(err.message, err.type, err.code));
        enqueue("data: [DONE]\n\n");
        finish();
      }
    } finally {
      if (onOuterAbort && outerSignal) {
        try {
          outerSignal.removeEventListener("abort", onOuterAbort);
        } catch {
          /* ignore */
        }
      }
    }
  })();

  await firstP;
  if (failure) {
    logLine(`stream=true failed before visible output: ${failure.code} ${String(failure.message).slice(0, 160)}`);
    return jsonResponse(failure.status || 502, errorBody(failure.message, failure.type, failure.code));
  }
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

// ---- 插件入口 ----
// ---- auth.usage：账号信息（JWT claims）+ 企业额度（尽力而为，失败降级）----
const CONSOLE_HOST = "https://console.enterprise.trae.cn";
const QUOTA_PATHS = ["/trae/gtm/tob/api/v1/config/get_personal_quota", "/trae/gtm/tob/api/v1/config/get_user_model_usage"];
const USAGE_TIMEOUT_MS = 7000;
const USAGE_BLOCKED_HINT = "额度需企业控制台会话，PAT 无权读取（仅显示账号信息与 JWT 有效期）";

const USED_KEYS = ["used", "used_amount", "usedAmount", "used_tokens", "usedTokens", "usedQuota", "usage", "consume", "consumed", "consume_amount", "consumeAmount"];
const LIMIT_KEYS = ["limit", "total", "total_amount", "totalAmount", "total_quota", "totalQuota", "quota", "quota_limit", "limit_amount", "limitAmount", "amount", "balance"];
const NAME_KEYS = ["name", "model", "model_name", "modelName", "function", "function_name", "functionName", "usage_type", "usageType", "product", "label", "title"];
const RESET_KEYS = ["resetAt", "reset_at", "resetsAt", "expireAt", "expire_at", "expireTime", "expire_time", "end_time", "endTime", "period_end", "periodEnd"];

function decodeJwtClaims(token) {
  try {
    const seg = String(token || "").split(".");
    if (seg.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(seg[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}

function maskUser(s) {
  const t = String(s || "").trim();
  const at = t.indexOf("@");
  if (at > 1) return `${t[0]}***${t.slice(at)}`;
  return t.length > 10 ? `${t.slice(0, 6)}…` : t;
}

function usageHeaders(token) {
  return {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": USER_AGENT,
    authorization: `Cloud-IDE-JWT ${token}`,
    "x-cloudide-token": token,
    "x-ide-function": "chat",
    "x-app-id": APP_ID,
    "x-ide-version": IDE_VERSION,
    "x-ide-version-code": IDE_VERSION_CODE,
    version: CLIENT_VERSION,
  };
}

function numOrNull(...vals) {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "") {
      const n = Number(v.trim());
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function pickKey(obj, names) {
  for (const n of names) if (obj[n] != null) return obj[n];
  return null;
}

// 从任意形态的额度 JSON 里尽力挖出 {name, used, limit, unit, resetsAt}
function usageWindows(json) {
  const out = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 4 || out.length >= 8) return;
    if (Array.isArray(node)) {
      for (const it of node) visit(it, depth + 1);
      return;
    }
    const usedN = numOrNull(pickKey(node, USED_KEYS));
    const limitN = numOrNull(pickKey(node, LIMIT_KEYS));
    if (usedN != null || limitN != null) {
      const nameRaw = pickKey(node, NAME_KEYS);
      const name = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim().slice(0, 60) : `额度 ${out.length + 1}`;
      const key = `${name}|${usedN}|${limitN}`;
      if (!seen.has(key)) {
        seen.add(key);
        const win = { name, used: usedN, limit: limitN };
        const unitRaw = pickKey(node, ["unit", "units", "currency", "unit_name", "unitName"]);
        if (typeof unitRaw === "string" && unitRaw.trim()) win.unit = unitRaw.trim();
        const resetsMs = parseExpiry(pickKey(node, RESET_KEYS));
        if (resetsMs) win.resetsAt = new Date(resetsMs).toISOString();
        out.push(win);
      }
    }
    for (const k of Object.keys(node)) visit(node[k], depth + 1);
  };
  visit(json, 0);
  return out;
}

async function readQuotaWindows(token) {
  const windows = [];
  const errors = [];
  for (const path of QUOTA_PATHS) {
    const label = path.split("/").pop();
    let res;
    try {
      res = await fetch(CONSOLE_HOST + path, {
        method: "POST",
        headers: usageHeaders(token),
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
      });
    } catch (e) {
      errors.push(`${label} 请求失败（${e && e.message ? String(e.message).slice(0, 60) : "网络错误"}）`);
      continue;
    }
    let json = null;
    try {
      json = JSON.parse(await res.text());
    } catch {
      json = null;
    }
    const meta = json && (json.ResponseMetadata || json.responseMetadata);
    const errMeta = (meta && (meta.Error || meta.error)) || json;
    const code = errMeta && (errMeta.Code != null ? errMeta.Code : errMeta.code);
    const msg = errMeta && (errMeta.Message || errMeta.message);
    const codeOk = code == null || String(code) === "0" || String(code) === "200";
    if (!res.ok || !codeOk) {
      if (code != null) errors.push(`${String(code)}${msg ? " " + String(msg).slice(0, 40) : `（HTTP ${res.status}）`}`);
      else errors.push(`HTTP ${res.status}`);
      continue;
    }
    const body = json && (json.Data != null ? json.Data : json.data != null ? json.data : json.Result != null ? json.Result : json.result != null ? json.result : json);
    windows.push(...usageWindows(body));
  }
  return { windows, errors };
}

async function enterpriseUsageOf(getAuth) {
  let pat = "";
  try {
    pat = String(((await getAuth()) || {}).key || "").trim();
  } catch (e) {
    return { error: `读取凭据失败：${e && e.message ? String(e.message).slice(0, 80) : "未知错误"}`, signIn: "kept" };
  }
  if (!pat) return { error: "未配置 Trae 企业版 PAT", signIn: "kept" };
  let token;
  try {
    token = await getJwt(pat);
  } catch (e) {
    return { error: `PAT 换取 JWT 失败：${e && e.message ? String(e.message).slice(0, 80) : "未知错误"}`, signIn: "kept" };
  }
  const claims = decodeJwtClaims(token) || {};
  // Cloud-IDE-JWT 的账号字段嵌在 data 里（email/id/user_id/tenant_id/tob_tenant_id/scope）
  const info = claims.data && typeof claims.data === "object" ? claims.data : claims;
  const email = String(info.email || info.name || "").trim();
  const uid = String(info.user_id || info.id || "").trim();
  const expMs = parseExpiry(claims.exp) || parseExpiry(info.exp);
  const out = { plan: "Enterprise", signIn: "kept" };
  if (email) out.user = maskUser(email);
  else if (uid) out.user = maskUser(uid);
  if (expMs) out.until = new Date(expMs).toISOString();

  let windows = [];
  let errors = [];
  try {
    const got = await readQuotaWindows(token);
    windows = got.windows;
    errors = got.errors;
  } catch (e) {
    errors = [`额度接口异常：${e && e.message ? String(e.message).slice(0, 60) : "未知错误"}`];
  }
  if (windows.length) {
    out.windows = windows;
    if (errors.length) out.error = `部分额度不可读：${errors[0]}`;
  } else {
    out.error = errors.length ? `${USAGE_BLOCKED_HINT}（${errors[0]}）` : USAGE_BLOCKED_HINT;
    out.windows = [
      {
        name: "企业额度",
        used: null,
        aside: "PAT 无权读取企业控制台额度",
        display: expMs ? `不可读；Cloud-IDE-JWT 有效至 ${new Date(expMs).toISOString().slice(0, 10)}` : "不可读",
      },
    ];
  }
  logLine(`usage read plan=Enterprise user=${out.user || "-"} windows=${windows.length} errors=${errors.length}`);
  return out;
}

export default async function traeEnterprisePatPlugin(input, options) {
  return {
    config: async (c) => {
      c.provider ??= {};
      c.provider[ID] = {
        name: "Trae Enterprise PAT",
        npm: "@ai-sdk/openai-compatible",
        api: `${HOST}/v1`,
        models: modelsTable(),
      };
    },
    provider: {
      id: ID,
      async models(p) {
        return p && p.models ? p.models : modelsTable();
      },
    },
    auth: {
      provider: ID,
      methods: [{ type: "api", label: "Trae 企业版 PAT" }],
      usage: async (getAuth) => {
        try {
          return await enterpriseUsageOf(getAuth);
        } catch (e) {
          return { error: `读取 Trae 企业版用量失败：${e && e.message ? String(e.message).slice(0, 80) : "未知错误"}`, signIn: "kept" };
        }
      },
      loader: async (getAuth) => {
        return {
          baseURL: `${HOST}/v1`,
          apiKey: "placeholder",
          async fetch(input, init = {}) {
            const pat = String(((await getAuth()) || {}).key || "").trim();
            if (!pat) return jsonResponse(401, errorBody("未配置 Trae 企业版 PAT（magpie plugin-auth.json 中缺少 trae-enterprise-pat.key）", "invalid_request_error", "missing_pat"));

            const r0 = input instanceof Request ? input : null;
            const url = r0 ? r0.url : input instanceof URL ? input.href : String(input);
            const method = String(init.method || (r0 && r0.method) || "GET").toUpperCase();
            const pathname = (() => {
              try {
                return new URL(url, "http://localhost").pathname;
              } catch {
                return url;
              }
            })();

            if (method === "GET" && /\/models\/?$/.test(pathname)) {
              return jsonResponse(200, { object: "list", data: MODEL_LIST.map((mid) => ({ id: mid, object: "model", created: 1734566400, owned_by: ID })) });
            }
            if (method !== "POST" || !/\/chat\/completions\/?$/.test(pathname)) {
              return jsonResponse(404, errorBody(`trae-enterprise-pat 只提供 OpenAI chat/completions，收到 ${method} ${pathname}`, "invalid_request_error", "not_found"));
            }

            let body;
            try {
              body = JSON.parse(await readBodyText(input, init));
            } catch (e) {
              return jsonResponse(400, errorBody(`请求体不是合法 JSON：${e && e.message ? e.message : String(e)}`, "invalid_request_error", "invalid_json"));
            }
            if (!body || typeof body !== "object" || Array.isArray(body)) return jsonResponse(400, errorBody("请求体必须是 JSON 对象", "invalid_request_error", "invalid_json"));

            const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
            if (!requestedModel) return jsonResponse(400, errorBody("缺少 model 字段", "invalid_request_error", "missing_model"));
            const route = resolveRoute(requestedModel);
            if (!route) return jsonResponse(404, errorBody(`未知模型「${requestedModel}」；可用：${MODEL_LIST.join("、")}`, "invalid_request_error", "model_not_found"));
            if (!Array.isArray(body.messages) || body.messages.length === 0) return jsonResponse(400, errorBody("messages 必须是非空数组", "invalid_request_error", "invalid_messages"));

            const stream = body.stream === true;
            const includeUsage = !!(body.stream_options && body.stream_options.include_usage);
            const requestedEffort = pickRequestedEffort(body);
            const effort = mapEffort(requestedEffort, route);
            const maxTokens = resolveMaxTokens(body);
            const traeMessages = toTraeMessages(body.messages);
            if (traeMessages.length === 0) return jsonResponse(400, errorBody("messages 中没有可发送的内容", "invalid_request_error", "invalid_messages"));
            const traeTools = toTraeTools(body.tools);
            const upstreamBody = buildTraeBody(route, effort, traeMessages, traeTools, maxTokens);
            const outerSignal = init.signal || (r0 && r0.signal) || undefined;
            const modelEcho = requestedModel;

            if (!stream) {
              try {
                const state = await streamUpstream(pat, upstreamBody, maxTokens, outerSignal, {});
                const message = { role: "assistant", content: state.content };
                if (state.reasoning) message.reasoning_content = state.reasoning;
                if (state.toolCalls.length) {
                  message.tool_calls = state.toolCalls.map((t, i) => ({ id: t.id, type: "function", index: i, function: { name: t.name, arguments: t.arguments } }));
                }
                logLine(`chat stream=false model=${route.key} effort=${effort} max_tokens=${maxTokens} finish=${state.finish} content_chars=${state.content.length} reasoning_chars=${state.reasoning.length}`);
                return jsonResponse(200, {
                  id: `chatcmpl-${randomUUID().replace(/-/g, "")}`,
                  object: "chat.completion",
                  created: Math.floor(Date.now() / 1000),
                  model: modelEcho,
                  choices: [{ index: 0, message, finish_reason: state.finish }],
                  usage: state.usage,
                });
              } catch (e) {
                const err = e instanceof TraeError ? e : new TraeError(e && e.message ? e.message : String(e), 502, "upstream_error", "internal_error");
                logLine(`chat stream=false failed: ${err.code} ${String(err.message).slice(0, 160)}`);
                return jsonResponse(err.status || 502, errorBody(err.message, err.type, err.code));
              }
            }
            return streamResponse(pat, upstreamBody, maxTokens, modelEcho, includeUsage, outerSignal);
          },
        };
      },
    },
  };
}
