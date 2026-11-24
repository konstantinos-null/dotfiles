"use strict";
/**
 * Scaleway AI Provider Extension
 *
 * Provides access to Scaleway's AI models through their OpenAI-compatible API.
 * This is a basic implementation that demonstrates the structure.
 *
 * Usage:
 *   pi -e ./scaleway-extension
 *   # Then set SCW_SECRET_KEY environment variable
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MODELS = void 0;
exports.streamScaleway = streamScaleway;
exports.default = default_1;
const pi_ai_1 = require("@earendil-works/pi-ai");
// =============================================================================
// Constants
// =============================================================================
const SCALEWAY_AI_URL = "https://api.scaleway.ai";
exports.MODELS = [
    // GLM-5.3 - Z.ai, best open-weight coding/long-horizon model at its
    // Aug 2026 release. Serverless, text-only, 262k context.
    // Max output 24k per Scaleway catalog.
    {
        id: "glm-5.3",
        name: "GLM-5.3",
        baseUrl: "https://api.scaleway.ai/v1", // Serverless endpoint
        reasoning: true,
        input: ["text"],
        cost: { input: 1.8, output: 5.5, cacheRead: 0, cacheWrite: 0 }, // EUR/M tokens
        contextWindow: 262144,
        maxTokens: 24576,
        thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
        compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            maxTokensField: "max_tokens",
        },
    },
    // DeepSeek-V4.1-Flash-1017 - minor update to V4.1-Flash, improved
    // reasoning/coding/agentic. Serverless, text + vision, 262k context
    // (1M in preview). Output capped at 32k by Scaleway; reasoning_effort up to "max".
    {
        id: "deepseek-v4.1-flash-1017",
        name: "DeepSeek V4.1 Flash",
        baseUrl: "https://api.scaleway.ai/v1", // Serverless endpoint
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.6, output: 1.8, cacheRead: 0.12, cacheWrite: 0 }, // EUR/M tokens
        contextWindow: 262144,
        maxTokens: 32768, // Scaleway caps this model's output at 32k regardless of field name
        // DeepSeek-side allowed efforts: low/high/xhigh/max or int 1-100.
        // no off/minimal/medium -> hide or remap them.
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "high", high: "high", xhigh: "xhigh", max: "max" },
        compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            maxTokensField: "max_tokens",
        },
    },
];
const MODEL_MAP = new Map(exports.MODELS.map((m) => [m.id, m]));
// =============================================================================
// Stream Function - Basic Implementation
// =============================================================================
function streamScaleway(model, context, options) {
    const stream = (0, pi_ai_1.createAssistantMessageEventStream)();
    (async () => {
        try {
            const apiKey = options?.apiKey;
            if (!apiKey)
                throw new Error("No Scaleway API key. Set SCW_SECRET_KEY environment variable");
            const cfg = MODEL_MAP.get(model.id);
            if (!cfg)
                throw new Error(`Unknown model: ${model.id}`);
            // Use the baseUrl from the model configuration
            const baseUrl = model.baseUrl || process.env.SCW_AI_BASE_URL || cfg.baseUrl;
            if (!baseUrl)
                throw new Error("No base URL configured. Set SCW_AI_BASE_URL or configure model baseUrl");
            // Initialize output message
            const output = {
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: Date.now(),
            };
            stream.push({ type: "start", partial: output });
            // Call Scaleway API
            const response = await fetch(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify(((() => {
                    const body = {
                        model: model.id,
                        messages: context.messages.map(msg => ({
                            role: msg.role,
                            content: typeof msg.content === 'string' ? msg.content : msg.content.map(c => c.type === 'text' ? c.text : `[${c.type} content]`).join('\n')
                        })),
                        stream: true,
                        max_tokens: model.maxTokens,
                    };
                    // Reasoning models use reasoning_effort instead of temperature.
                    // Scaleway does not support chat_template_kwargs/enable_thinking;
                    // reasoning_effort is the supported equivalent.
                    if (cfg.reasoning) {
                        body.reasoning_effort = "medium";
                    }
                    else {
                        body.temperature = 0.7;
                    }
                    return body;
                })())),
                signal: options?.signal
            });
            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                const errorMsg = `Scaleway API error: ${response.status} ${response.statusText}` +
                    (errorData.error?.message ? ` - ${errorData.error.message}` : '');
                console.error(`API Error - URL: ${baseUrl}/chat/completions`);
                console.error(`API Error - Status: ${response.status}`);
                console.error(`API Error - Response:`, errorData);
                throw new Error(errorMsg);
            }
            // Process streaming response
            const reader = response.body?.getReader();
            if (!reader)
                throw new Error("No response body received");
            let buffer = '';
            let contentIndex = 0;
            const textBlock = { type: "text", text: "" };
            output.content.push(textBlock);
            stream.push({ type: "text_start", contentIndex: 0, partial: output });
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                buffer += new TextDecoder().decode(value);
                let lineEnd;
                while ((lineEnd = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, lineEnd).trim();
                    buffer = buffer.slice(lineEnd + 1);
                    if (line === 'data: [DONE]') {
                        stream.push({ type: "text_end", contentIndex: 0, content: textBlock.text, partial: output });
                        break;
                    }
                    if (line.startsWith('data: ')) {
                        try {
                            const data = JSON.parse(line.slice(6));
                            if (data.choices && data.choices[0].delta.content) {
                                const delta = data.choices[0].delta.content;
                                textBlock.text += delta;
                                stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
                            }
                            // Update usage if available
                            if (data.usage) {
                                output.usage.input = data.usage.prompt_tokens || 0;
                                output.usage.output = data.usage.completion_tokens || 0;
                                output.usage.totalTokens = output.usage.input + output.usage.output;
                                (0, pi_ai_1.calculateCost)(model, output.usage);
                            }
                        }
                        catch (e) {
                            console.error("Error parsing chunk:", e, line);
                        }
                    }
                }
            }
            if (textBlock.text) {
                stream.push({ type: "text_end", contentIndex: 0, content: textBlock.text, partial: output });
            }
            stream.push({ type: "done", reason: "stop", message: output });
            stream.end();
        }
        catch (error) {
            const output = {
                role: "assistant",
                content: [],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "error",
                errorMessage: error instanceof Error ? error.message : String(error),
                timestamp: Date.now(),
            };
            stream.push({ type: "error", reason: "error", error: output });
            stream.end();
        }
    })();
    return stream;
}
// =============================================================================
// Extension Entry Point
// =============================================================================
function default_1(pi) {
    pi.registerProvider("scaleway", {
        baseUrl: SCALEWAY_AI_URL,
        apiKey: "$SCW_SECRET_KEY",
        api: "openai-completions", // Scaleway uses OpenAI-compatible API
        authHeader: true,
        models: exports.MODELS.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens, baseUrl, thinkingLevelMap, compat }) => ({
            id,
            name,
            reasoning,
            input,
            cost,
            contextWindow,
            maxTokens,
            baseUrl, // Include the baseUrl with UUID
            ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
            ...(compat ? { compat } : {}),
        })),
        // NOTE: streamSimple is removed - pi's built-in openai-completions
        // streaming already handles tool calls properly!
    });
}
