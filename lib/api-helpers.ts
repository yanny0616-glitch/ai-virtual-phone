// lib/api-helpers.ts
// Unified API helpers — single source of truth for provider URL resolution,
// request headers, and response parsing. All LLM-calling modules should use these.

import type { ApiConfig } from "./settings-types";
import { pushApiLog } from "./api-log-store";
import { correctApiBaseUrl } from "./api-url";

const SIMPLE_ANTHROPIC_AUTO_MAX_TOKENS = 8192;

/**
 * Resolve the base URL for an API config.
 * Priority: user-configured baseUrl > provider default.
 * Supports all 11 UI providers + Custom (relies on baseUrl field).
 */
export function determineBaseUrl(config: { provider: string; baseUrl?: string }): string {
    if (config.baseUrl?.trim()) return correctApiBaseUrl(config.provider, config.baseUrl);
    switch (config.provider) {
        case "OpenAI":      return "https://api.openai.com/v1";
        case "Anthropic":   return "https://api.anthropic.com/v1";
        case "Google":      return "https://generativelanguage.googleapis.com/v1beta";
        case "DeepSeek":    return "https://api.deepseek.com/v1";
        case "Groq":        return "https://api.groq.com/openai/v1";
        case "OpenRouter":  return "https://openrouter.ai/api/v1";
        case "Moonshot":    return "https://api.moonshot.cn/v1";
        case "Zhipu":       return "https://open.bigmodel.cn/api/paas/v4";
        case "SiliconFlow": return "https://api.siliconflow.cn/v1";
        case "TogetherAI":  return "https://api.together.xyz/v1";
        case "Custom":      return ""; // must be set via baseUrl
        default:            return "";
    }
}

/**
 * Build the chat completions fetch URL for a given base URL.
 * Most providers use the OpenAI-compatible `/chat/completions` endpoint.
 * Google Gemini uses a different path, handled separately by callers.
 */
export function buildChatCompletionsUrl(baseUrl: string): string {
    if (baseUrl.endsWith("/chat/completions")) return baseUrl;
    return `${baseUrl.replace(/\/$/, "")}/chat/completions`;
}

/**
 * Build request headers for an API config.
 * Handles provider-specific headers (OpenRouter, Anthropic, etc.)
 * and custom proxy/relay sites that use standard Bearer auth.
 */
export function buildRequestHeaders(config: ApiConfig, baseUrl: string): Record<string, string> {
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
    };

    if (config.provider === "Anthropic" && !config.baseUrl) {
        // Native Anthropic API uses x-api-key
        headers["x-api-key"] = config.apiKey;
        headers["anthropic-version"] = "2023-06-01";
    } else {
        // All others (including Anthropic via proxy/relay) use Bearer token
        headers["Authorization"] = `Bearer ${config.apiKey}`;
    }

    // OpenRouter requires referer headers
    if (baseUrl.includes("openrouter.ai")) {
        headers["HTTP-Referer"] = "https://aivirtualphone.local";
        headers["X-Title"] = "AI Virtual Phone";
    }

    return headers;
}

/**
 * Check if this provider uses the native Anthropic Messages API format
 * (not OpenAI-compatible chat/completions).
 * Anthropic-compatible relays can provide a custom base URL; callers that expose
 * Anthropic models through OpenAI-compatible endpoints must use Custom instead.
 */
export function isNativeAnthropicApi(config: ApiConfig): boolean {
    return config.provider === "Anthropic";
}

/** Claude Opus 4.7+ and Claude 5 reject non-default sampling controls.
 * Omit them entirely so both native endpoints and compatibility relays work. */
export function shouldOmitDeprecatedSamplingParameters(config: Pick<ApiConfig, "defaultModel">): boolean {
    const model = config.defaultModel.trim().toLowerCase();
    return /(?:^|\/)claude-(?:opus|sonnet|fable|mythos)-5(?:$|[-.:])/.test(model)
        || /(?:^|\/)claude-opus-4-(?:7|8)(?:$|[-.:])/.test(model)
        || /(?:^|\/)claude-mythos-preview(?:$|[-.:])/.test(model);
}

/**
 * Check if this provider uses the native Google Gemini API format.
 * Only true for direct Google API — proxies that wrap Gemini behind
 * OpenAI-compatible endpoints should use Custom provider + baseUrl.
 */
export function isNativeGoogleApi(config: ApiConfig): boolean {
    // 之前要求 baseUrl 必须为空才认为是原生 Gemini，这导致中转站（如 dzzi.ai 暴露的 /v1beta 端点）
    // 没法被识别成原生 Gemini，只能走 OpenAI 兼容路径，进而 thoughtSignature 丢失、多轮工具调用失败。
    // 现在只要 provider=Google 就走原生 Gemini 协议；用户填的 baseUrl 由 determineBaseUrl 处理。
    return config.provider === "Google";
}

export type SimpleLLMMessage = { role: string; content: string };
export type SimpleLLMCallOptions = {
    temperature?: number;
    max_tokens?: number;
    signal?: AbortSignal;
    label?: string;
    /** 传入时改走流式，并把正文增量回调出去（自定义 App ai.chat 的 stream）。 */
    onDelta?: (delta: string) => void;
};
export type SimpleLLMCallResult = { content: string | null; error?: string; finishReason?: string; wasTruncated?: boolean };
export type SimpleLLMRequest = {
    url: string;
    headers: Record<string, string>;
    body: string;
    providerKind: "anthropic" | "gemini" | "openai-compatible";
};

/**
 * simpleLLMCall 的请求构造（地址 / 头 / 请求体），非流式与流式共用，保证两条路径发出的内容一致。
 * stream=true 时只额外打开各家的流式开关。地址或密钥无效返回 null。
 */
export function buildSimpleLLMRequest(
    config: ApiConfig,
    messages: SimpleLLMMessage[],
    options?: SimpleLLMCallOptions,
    stream = false,
): SimpleLLMRequest | null {
    const baseUrl = determineBaseUrl(config);
    if (!baseUrl || !config.apiKey) return null;

    const headers = buildRequestHeaders(config, baseUrl);
    const temperature = options?.temperature ?? 0.7;
    const max_tokens = options?.max_tokens;
    const omitSampling = shouldOmitDeprecatedSamplingParameters(config);

    if (isNativeAnthropicApi(config)) {
        // Anthropic Messages API
        const anthropicMessages = messages
            .filter(m => m.role !== "system")
            .map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }));
        const systemMsg = messages.find(m => m.role === "system");
        return {
            url: `${baseUrl.replace(/\/$/, "")}/messages`,
            headers,
            body: JSON.stringify({
                model: config.defaultModel,
                messages: anthropicMessages,
                ...(systemMsg ? { system: systemMsg.content } : {}),
                ...(!omitSampling ? { temperature } : {}),
                // Anthropic requires max_tokens. Keep this helper aligned with
                // the main chat engine instead of silently capping output low.
                max_tokens: max_tokens ?? SIMPLE_ANTHROPIC_AUTO_MAX_TOKENS,
                ...(stream ? { stream: true } : {}),
            }),
            providerKind: "anthropic",
        };
    }
    if (isNativeGoogleApi(config)) {
        // Google Gemini API
        // Remove Authorization header for Gemini (uses URL key)
        delete headers["Authorization"];
        const parts = messages.map(m => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
        }));
        const method = stream ? "streamGenerateContent?alt=sse&" : "generateContent?";
        return {
            url: `${baseUrl.replace(/\/$/, "")}/models/${config.defaultModel}:${method}key=${config.apiKey}`,
            headers,
            body: JSON.stringify({
                contents: parts,
                generationConfig: {
                    ...(!omitSampling ? { temperature } : {}),
                    ...(max_tokens ? { maxOutputTokens: max_tokens } : {}),
                },
            }),
            providerKind: "gemini",
        };
    }
    // OpenAI-compatible (all others including proxies/relays/custom)
    return {
        url: buildChatCompletionsUrl(baseUrl),
        headers,
        body: JSON.stringify({
            model: config.defaultModel,
            messages,
            ...(!omitSampling ? { temperature } : {}),
            ...(max_tokens ? { max_tokens } : {}),
            ...(stream ? { stream: true } : {}),
        }),
        providerKind: "openai-compatible",
    };
}

/**
 * Send a simple LLM request (single user message) and return the text response.
 * Used by summarizer, moments-engine, and other non-chat LLM calls.
 * Handles all provider formats automatically.
 */
export async function simpleLLMCall(
    config: ApiConfig,
    messages: SimpleLLMMessage[],
    options?: SimpleLLMCallOptions,
): Promise<SimpleLLMCallResult> {
    const request = buildSimpleLLMRequest(config, messages, options, Boolean(options?.onDelta));
    if (!request) {
        return { content: null, error: "API 地址或密钥无效" };
    }

    const startedAt = Date.now();
    try {
        const fetchUrl = request.url;
        const headers = request.headers;
        const body = request.body;

        const bodySize = body.length;
        const bodyTokenEstimate = Math.ceil(bodySize / 3);
        console.log("[simpleLLMCall] Request:", { url: fetchUrl.slice(0, 80), bodySize, bodyTokenEstimate, model: config.defaultModel });

        const res = await fetch(fetchUrl, { method: "POST", headers, body, signal: options?.signal });

        if (!res.ok) {
            const errText = await res.text().catch(() => "");
            console.warn("[simpleLLMCall] API error:", res.status, errText.slice(0, 300));
            pushApiLog({
                characterName: options?.label,
                source: "background",
                model: config.defaultModel,
                messages: messages.map(m => ({ role: m.role, content: m.content })),
                rawResponse: `[API 错误 ${res.status}] ${errText.slice(0, 2000)}`,
                failed: true,
                durationMs: Date.now() - startedAt,
            });
            return { content: null, error: `API 错误 ${res.status}: ${errText.slice(0, 200)}` };
        }

        const streamed = options?.onDelta && res.headers.get("content-type")?.includes("text/event-stream")
            ? await readSimpleLLMStream(res, config, options.onDelta)
            : undefined;
        const data = streamed ? { choices: [{ message: { content: streamed.content } }] } : await res.json();
        const durationMs = Date.now() - startedAt;

        // Extract content — try multiple response formats for maximum compatibility
        const content = extractLLMContent(data, config.provider);
        const finishReason = streamed ? streamed.finishReason : extractFinishReason(data);
        const wasTruncated = isTruncationFinishReason(finishReason);
        pushApiLog({
            characterName: options?.label,
            source: "background",
            model: config.defaultModel,
            messages: messages.map(m => ({ role: m.role, content: m.content })),
            rawResponse: content ?? describeEmptyLLMResponse(data, finishReason, wasTruncated, config),
            usage: streamed ? streamed.usage : extractUsage(data),
            failed: !content,
            durationMs,
        });
        if (!content) {
            console.warn("[simpleLLMCall] Empty response. Keys:", JSON.stringify(Object.keys(data || {})),
                "Full:", JSON.stringify(data).slice(0, 500));
            // 有些中转站只认流式：非流式请求返回 200 但正文是空的。这时改用流式重试一次，
            // 不然总结、朋友圈、小剧场这些后台调用会全程静默失败。截断的不重试（重试也一样截断）。
            if (!options?.onDelta && !wasTruncated) {
                const retried = await simpleLLMCall(config, messages, { ...options, onDelta: () => {} });
                if (retried.content) {
                    console.warn("[simpleLLMCall] 非流式空回复，改用流式重试成功");
                    return retried;
                }
            }
            return { content: null, error: describeEmptyLLMResponse(data, finishReason, wasTruncated, config), finishReason, wasTruncated };
        }

        return { content, finishReason, wasTruncated };
    } catch (err) {
        console.warn("[simpleLLMCall] fetch error:", err);
        pushApiLog({
            characterName: options?.label,
            source: "background",
            model: config.defaultModel,
            messages: messages.map(m => ({ role: m.role, content: m.content })),
            rawResponse: `[请求失败] ${err instanceof Error ? err.message : String(err)}`,
            failed: true,
            durationMs: Date.now() - startedAt,
        });
        return { content: null, error: `请求失败: ${err instanceof Error ? err.message : String(err)}` };
    }
}

/** Reuse the host provider parsers, preserving simpleLLMCall's request parameters and final metadata. */
async function readSimpleLLMStream(response: Response, config: ApiConfig, onDelta: (delta: string) => void) {
    // Lazy import avoids a static cycle: the provider adapter also uses API URL helpers above.
    const { parseProviderStreamDelta, mergeLlmUsage } = await import("./llm-provider-adapter");
    const { createSseJsonParser } = await import("./sse-json");
    if (!response.body) throw new Error("流式响应没有 body。");
    const kind = isNativeAnthropicApi(config) ? "anthropic" : isNativeGoogleApi(config) ? "gemini" : "openai-compatible";
    const reader = response.body.getReader(), decoder = new TextDecoder(), parser = createSseJsonParser();
    let buffer = "", content = "", finishReason: string | undefined;
    let usage: ReturnType<typeof extractUsage>;
    const consume = (value: unknown) => {
        const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
        if (data.error) throw new Error(`流式 API 错误：${JSON.stringify(data.error)}`);
        const part = parseProviderStreamDelta(kind, data);
        usage = mergeLlmUsage(usage, part.usage, kind);
        const delta = data.delta && typeof data.delta === "object" ? data.delta as Record<string, unknown> : {};
        finishReason = extractFinishReason(data) ?? (typeof delta.stop_reason === "string" ? delta.stop_reason : undefined) ?? finishReason;
        if (part.content) { content += part.content; onDelta(part.content); }
    };
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
            buffer = buffer.replace(/\r\n/g, "\n");
            let boundary: number;
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
                for (const parsed of parser.pushEvent(buffer.slice(0, boundary))) consume(parsed);
                buffer = buffer.slice(boundary + 2);
            }
            if (done) break;
        }
        if (buffer.trim()) for (const parsed of parser.pushEvent(buffer)) consume(parsed);
        for (const parsed of parser.flush()) consume(parsed);
        return { content, finishReason, usage };
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally { reader.releaseLock(); }
}

export function extractUsage(data: Record<string, unknown>): { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined {
    if (!data) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;
    const usage = d?.usage ?? d?.output?.usage ?? d?.candidates?.[0]?.usageMetadata;
    if (!usage) return undefined;
    return {
        prompt_tokens: usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount,
        completion_tokens: usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount,
        total_tokens: usage.total_tokens ?? usage.totalTokenCount,
    };
}

export function extractFinishReason(data: Record<string, unknown>): string | undefined {
    if (!data) return undefined;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;

    return d?.choices?.[0]?.finish_reason
        ?? d?.stop_reason
        ?? d?.candidates?.[0]?.finishReason
        ?? d?.output?.finish_reason
        ?? d?.finish_reason
        ?? undefined;
}

export function isTruncationFinishReason(reason?: string): boolean {
    if (!reason) return false;
    const normalized = String(reason).trim().toLowerCase();
    return normalized === "length"
        || normalized === "max_tokens"
        || normalized === "max_output_tokens"
        || normalized === "max_completion_tokens";
}

function isSafetyFinishReason(reason?: string): boolean {
    if (!reason) return false;
    const normalized = String(reason).trim().toLowerCase();
    return normalized.includes("content_filter")
        || normalized.includes("safety")
        || normalized.includes("blocked")
        || normalized.includes("block")
        || normalized.includes("prohibited")
        || normalized.includes("policy");
}

function shortDebugText(value: unknown, limit = 120): string {
    let text = "";
    if (typeof value === "string") text = value;
    else if (value !== undefined && value !== null) {
        try { text = JSON.stringify(value); } catch { text = String(value); }
    }
    text = text.replace(/\s+/g, " ").trim();
    return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

export function describeEmptyLLMResponse(
    data: Record<string, unknown>,
    finishReason?: string,
    wasTruncated = false,
    config?: Pick<ApiConfig, "provider" | "defaultModel">
): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;
    const parts = [
        "LLM 返回了空内容",
        config?.provider ? `provider=${config.provider}` : "",
        config?.defaultModel ? `model=${config.defaultModel}` : "",
        finishReason ? `finishReason=${finishReason}` : "finishReason=未返回",
    ].filter(Boolean);

    if (wasTruncated) parts.push("原因判断=输出被长度上限截断，模型可能把输出额度耗尽后没有留下正文");
    if (isSafetyFinishReason(finishReason)) parts.push("原因判断=供应商安全过滤或策略拦截导致正文为空");

    const choice = d?.choices?.[0];
    if (choice) {
        const message = choice.message ?? {};
        const messageKeys = message && typeof message === "object" ? Object.keys(message) : [];
        if (messageKeys.length) parts.push(`message字段=${messageKeys.join(",")}`);
        if (typeof message?.content === "string") parts.push(`content长度=${message.content.length}`);
        if (typeof message?.reasoning_content === "string") parts.push(`reasoning长度=${message.reasoning_content.length}`);
        if (typeof message?.reasoning === "string") parts.push(`reasoning长度=${message.reasoning.length}`);
        if (message?.refusal) parts.push(`refusal=${shortDebugText(message.refusal)}`);
        if (choice.finish_reason && !finishReason) parts.push(`choice.finish_reason=${choice.finish_reason}`);
    }

    const candidate = d?.candidates?.[0];
    if (candidate) {
        if (candidate.finishReason && !finishReason) parts.push(`candidate.finishReason=${candidate.finishReason}`);
        const partsValue = candidate.content?.parts;
        if (Array.isArray(partsValue)) {
            const visibleCount = partsValue.filter((part: unknown) => {
                const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
                return item.thought !== true && item.type !== "thinking" && item.type !== "thought" && typeof item.text === "string" && item.text.trim();
            }).length;
            const thoughtCount = partsValue.length - visibleCount;
            parts.push(`geminiParts=visible:${visibleCount},thought:${thoughtCount}`);
        }
    }

    const promptFeedback = d?.promptFeedback ?? d?.prompt_feedback;
    if (promptFeedback) parts.push(`promptFeedback=${shortDebugText(promptFeedback)}`);
    if (d?.error) parts.push(`providerError=${shortDebugText(d.error)}`);
    parts.push(`返回顶层字段=${JSON.stringify(Object.keys(data || {}))}`);
    return parts.join("；");
}

/**
 * Extract text content from various API response formats.
 * Supports: OpenAI, Anthropic, Google Gemini, DashScope, simple proxies.
 */
/**
 * Strip AI-hallucinated timestamps. Single source of truth — llm-provider-adapter
 * re-exports this one, and the WeChat assistant runtime keeps a byte-identical copy
 * (tools/weixin-local-assistant/assistant-core.mjs · cleanReplyText).
 *
 * 括号内以完整日期时间开头的一律剥掉：兼容带秒、时区（Europe/Madrid、UTC+2）、
 * 星期等尾巴与全角括号——prompt 给历史消息标注的时间带时区时，AI 会照格式模仿。
 */
export function stripHallucinatedTimestamps(text: string): string {
    return text
        .replace(/[（(]\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?(?:\s+[^)）]*)?[)）]\s*/g, "")
        .replace(/\(system\s*time\s*[:：][^)]*\)\s*/gi, "");
}

export function stripReasoningMarkup(text: string): string {
    return text
        .replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, "")
        .trim();
}

// Gemini may return thought parts before the visible answer. Only expose non-thought text here.
function extractGeminiVisibleText(parts: unknown): string | null {
    if (!Array.isArray(parts)) return null;
    const visible = parts
        .filter((part) => {
            const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
            return item.thought !== true && item.type !== "thinking" && item.type !== "thought";
        })
        .map((part) => {
            const item = part && typeof part === "object" ? part as Record<string, unknown> : {};
            return typeof item.text === "string" ? item.text.trim() : "";
        })
        .filter(Boolean)
        .join("\n");
    return visible || null;
}

export function extractLLMContent(data: Record<string, unknown>, provider?: string): string | null {
    if (!data) return null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;

    let raw: string | null = null;

    // OpenAI-compatible (most providers, proxies, relays)
    const openai = d?.choices?.[0]?.message?.content;
    if (openai) raw = String(openai).trim();

    // Anthropic Messages API
    if (!raw) { const anthropic = d?.content?.[0]?.text; if (anthropic) raw = String(anthropic).trim(); }

    // Google Gemini
    if (!raw) raw = extractGeminiVisibleText(d?.candidates?.[0]?.content?.parts);

    // Alibaba DashScope
    if (!raw) { const dashscope = d?.output?.text; if (dashscope) raw = String(dashscope).trim(); }

    // Simple proxy format
    if (!raw) { const simple = d?.response; if (typeof simple === "string" && simple.trim()) raw = simple.trim(); }

    // Fallback: try choices[0].text (older completions API)
    if (!raw) { const legacy = d?.choices?.[0]?.text; if (legacy) raw = String(legacy).trim(); }

    // Last resort: reasoning models (DeepSeek-R1 / v4-pro) put their output in
    // reasoning_content and may leave content empty when max_tokens is exhausted
    // mid-thought. Surface the reasoning rather than reporting an empty response.
    if (!raw) { const reasoning = d?.choices?.[0]?.message?.reasoning_content; if (reasoning) raw = String(reasoning).trim(); }

    if (!raw) return null;

    // Strip non-user-facing model metadata before any downstream processing
    return stripHallucinatedTimestamps(stripReasoningMarkup(raw));
}

/**
 * Extract reasoning/thinking content from API response (DeepSeek-R1, Anthropic Claude extended thinking).
 * Returns the reasoning text or empty string if none found.
 * Only used by story mode to prepend as <think> block.
 */
export function extractReasoningContent(data: Record<string, unknown>): string {
    if (!data) return "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any;

    // DeepSeek-R1: reasoning_content field
    const reasoning = d?.choices?.[0]?.message?.reasoning_content;
    if (reasoning) return String(reasoning).trim();

    // Anthropic: thinking blocks in content array
    if (Array.isArray(d?.content)) {
        const thinkingBlocks = d.content
            .filter((b: any) => b.type === "thinking" && b.thinking)
            .map((b: any) => String(b.thinking).trim());
        if (thinkingBlocks.length > 0) return thinkingBlocks.join("\n\n");
    }

    return "";
}
