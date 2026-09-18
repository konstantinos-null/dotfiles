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
    // GLM-5.2 model (dedicated deployment via UUID)
    {
        id: "glm-5.2",
        name: "GLM-5.2",
        baseUrl: "https://api.scaleway.ai/5dab60e9-eece-43f8-935f-47da8aad89cf/v1", // Your UUID
        reasoning: true,
        input: ["text"],
        cost: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.15 },
        contextWindow: 131072,
        maxTokens: 16384,
    },
    // Qwen3.5-397B-A17B - frontier reasoning model, best for agentic coding.
    // 17B active params (MoE), Text/Code/Vision, function + parallel tool-calling.
    // NOTE: max output is 16k on this model (the smaller 3.6 can do 32k).
    // Pricing not published on the catalog page - update from your Scaleway console.
    {
        id: "qwen/qwen3.5-397b-a17b:int4",
        name: "Qwen3.5-397B-A17B",
        baseUrl: "https://api.scaleway.ai/v1", // Serverless endpoint
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.6, output: 3.6, cacheRead: 0, cacheWrite: 0 }, // EUR/M tokens
        contextWindow: 250000,
        maxTokens: 16000,
        // Scaleway supports reasoning_effort: none/low/medium/high. Map pi's
        // thinking levels to those; null hides unsupported levels (xhigh/max).
        thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
        compat: {
            supportsDeveloperRole: false, // Scaleway Qwen rejects "developer" role; use "system"
            supportsReasoningEffort: true, // send reasoning_effort (Scaleway's supported field)
            maxTokensField: "max_tokens", // not max_completion_tokens
        },
    },
    // Qwen3.6-35B-A3B - small/fast fallback, optimized for agentic tasks.
    // 3B active params (MoE), Text/Code/Vision, 32k output. Cheaper and faster
    // than the 397B but weaker on multi-step coding.
    {
        id: "qwen/qwen3.6-35b-a3b:bf16",
        name: "Qwen3.6-35B-A3B",
        baseUrl: "https://api.scaleway.ai/v1", // Serverless endpoint
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.25, output: 1.5, cacheRead: 0, cacheWrite: 0 }, // EUR/M tokens
        contextWindow: 256000,
        maxTokens: 32000,
        thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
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
