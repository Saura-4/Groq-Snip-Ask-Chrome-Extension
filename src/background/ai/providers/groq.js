import { isAutoGuestModel, normalizeProviderScopedModelName } from '../../models/model-routing.js';
import { AbstractAIService } from '../base-service.js';
import { normalizeProviderErrorMessage } from '../errors.js';
import { getBudgetedMessages, getMaxTokensForMode } from '../token-budget.js';
import { CLOUD_TIMEOUT_MS, fetchWithTimeout } from '../transport.js';
import { streamChatCompletions } from '../streaming.js';
import { createTextSnipMessage, stripThinkingTags } from '../text-utils.js';

const GROQ_AUTO_TEXT_CHAIN = [
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'qwen/qwen3.8-27b'
];
const GROQ_AUTO_VISION_MODEL = 'qwen/qwen3.8-27b';

function isQwenReasoningModel(modelName) {
    return typeof modelName === 'string' && /qwen3\.[68]-27b/.test(modelName.toLowerCase());
}

function isGptOssModel(modelName) {
    return typeof modelName === 'string' && modelName.toLowerCase().includes('gpt-oss');
}

function isGroqVisionModel(modelName) {
    if (typeof modelName !== 'string') return false;
    const lower = modelName.toLowerCase();
    return lower.includes('qwen3.8') ||
        lower.includes('qwen3.6') ||
        lower.includes('muse-spark') ||
        lower.includes('llama-4') ||
        lower.includes('llama4') ||
        lower.includes('-vl') ||
        lower.includes('vision');
}

function hasImageParts(messages) {
    return Array.isArray(messages) && messages.some(
        (msg) => Array.isArray(msg?.content) && msg.content.some((part) => part?.type === 'image_url')
    );
}

function stripImageParts(messages) {
    return messages.map((msg) => {
        if (!Array.isArray(msg?.content)) return msg;
        const textParts = msg.content.filter((part) => part?.type === 'text').map((part) => part.text);
        return { ...msg, content: textParts.join('\n') || 'Analyze this content.' };
    });
}

function resolveGroqAutoCandidates(messages) {
    return hasImageParts(messages) ? [GROQ_AUTO_VISION_MODEL] : [...GROQ_AUTO_TEXT_CHAIN];
}

// Reasoning models spend completion tokens on hidden reasoning before any
// visible text. Without a floor, small modes (short = 150) are consumed
// entirely by reasoning and the model returns an empty answer.
const REASONING_MODEL_MIN_COMPLETION_TOKENS = 1024;
// Groq on_demand enforces OTPM 1000 on qwen. Cap at 450 so that users can
// make 2-3 requests per minute without exhausting the 1000 OTPM rate-limit bucket.
const QWEN_MAX_OUTPUT_TOKENS = 450;

function applyReasoningModelGuards(requestBody, modelName) {
    if (isQwenReasoningModel(modelName)) {
        requestBody.temperature = 0.7;
        requestBody.reasoning_effort = 'none';
        requestBody.reasoning_format = 'hidden';
        if (requestBody.max_completion_tokens > QWEN_MAX_OUTPUT_TOKENS) {
            requestBody.max_completion_tokens = QWEN_MAX_OUTPUT_TOKENS;
        }
        return;
    } else if (isGptOssModel(modelName)) {
        // gpt-oss does not support reasoning_effort 'none' — use the lowest
        // effort and hide whatever reasoning remains.
        requestBody.reasoning_effort = 'low';
        requestBody.reasoning_format = 'hidden';
    } else {
        return;
    }

    if (requestBody.max_completion_tokens < REASONING_MODEL_MIN_COMPLETION_TOKENS) {
        requestBody.max_completion_tokens = REASONING_MODEL_MIN_COMPLETION_TOKENS;
    }
}

function buildGroqRequestBody({ messages, model, mode }) {
    const requestBody = {
        messages,
        model,
        temperature: isQwenReasoningModel(model) ? 0.7 : 0.3,
        max_completion_tokens: getMaxTokensForMode(mode, model)
    };

    applyReasoningModelGuards(requestBody, model);

    return requestBody;
}

function isNonRetryableGroqError(error) {
    const msg = (error?.message || '').toLowerCase();
    return msg.includes('invalid groq api key') ||
        msg.includes('access denied') ||
        msg.includes('out of credit') ||
        msg.includes('cancelled') ||
        msg.includes('aborted');
}

class GroqService extends AbstractAIService {
    constructor(apiKey, modelName, interactionMode, customPrompt, customModes) {
        super(apiKey, modelName, interactionMode, customPrompt, customModes);
        this.isAutoModel = isAutoGuestModel(modelName);
        this.actualModel = this.isAutoModel
            ? GROQ_AUTO_VISION_MODEL
            : (normalizeProviderScopedModelName(modelName) || GROQ_AUTO_VISION_MODEL);
        this.API_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
    }

    async _chatWithCandidate(finalMessages, candidateModel, signal, onDelta) {
        const visionSafeMessages = isGroqVisionModel(candidateModel)
            ? finalMessages
            : stripImageParts(finalMessages);
        const requestMessages = getBudgetedMessages(visionSafeMessages, candidateModel, this.mode);

        const requestBody = buildGroqRequestBody({
            messages: requestMessages,
            model: candidateModel,
            mode: this.mode
        });

        const headers = {
            "Authorization": `Bearer ${this.apiKey}`,
            "Content-Type": "application/json"
        };

        if (typeof onDelta === 'function') {
            const result = await streamChatCompletions({
                url: this.API_ENDPOINT,
                headers,
                body: requestBody,
                onDelta,
                signal,
                timeoutMs: CLOUD_TIMEOUT_MS,
                providerName: 'Groq'
            });
            const streamedText = stripThinkingTags(result.text);
            if (!streamedText) {
                throw new Error('Groq returned no final answer. Please try again.');
            }
            return {
                text: streamedText,
                model: result.model || candidateModel,
                tokenUsage: result.tokenUsage
            };
        }

        const response = await fetchWithTimeout(this.API_ENDPOINT, {
            method: "POST",
            headers,
            body: JSON.stringify(requestBody)
        }, CLOUD_TIMEOUT_MS, signal);

        const data = await response.json();
        if (!response.ok) {
            const err = new Error(normalizeProviderErrorMessage(response, data, 'Groq'));
            err.status = response.status;
            throw err;
        }

        const rawContent = data.choices?.[0]?.message?.content;
        const text = stripThinkingTags(rawContent);
        if (!text) {
            throw new Error('Groq returned no final answer. Please try again.');
        }
        const usage = data.usage || {};

        return {
            text,
            model: data.model || candidateModel,
            tokenUsage: {
                promptTokens: usage.prompt_tokens || 0,
                completionTokens: usage.completion_tokens || 0,
                totalTokens: usage.total_tokens || 0
            }
        };
    }

    async chat(messages, signal = null, onDelta = null) {
        const finalMessages = [...messages];
        if (finalMessages.length === 0 || finalMessages[0].role !== 'system') {
            finalMessages.unshift({ role: "system", content: this._getSystemInstruction() });
        }

        const candidateModels = this.isAutoModel
            ? resolveGroqAutoCandidates(finalMessages)
            : [this.actualModel];

        let lastError = null;
        for (let i = 0; i < candidateModels.length; i++) {
            const candidateModel = candidateModels[i];
            const hasMoreCandidates = i < candidateModels.length - 1;
            let emittedDelta = false;
            const wrappedOnDelta = typeof onDelta === 'function'
                ? (delta) => {
                    emittedDelta = true;
                    onDelta(delta);
                }
                : null;

            try {
                return await this._chatWithCandidate(finalMessages, candidateModel, signal, wrappedOnDelta);
            } catch (error) {
                lastError = error;
                const canRetry = hasMoreCandidates &&
                    !signal?.aborted &&
                    !emittedDelta &&
                    error?.status !== 401 &&
                    error?.status !== 403 &&
                    !isNonRetryableGroqError(error);
                if (!canRetry) {
                    throw error;
                }
            }
        }

        throw lastError || new Error('Groq request failed. Please try again.');
    }

    async askImage(base64Image, signal = null) {
        const promptText = this._createImagePrompt();
        const userMsg = {
            role: "user",
            content: [
                { type: "text", text: promptText },
                { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Image}` } }
            ]
        };
        const result = await this.chat([userMsg], signal);
        return { answer: result.text, model: result.model, tokenUsage: result.tokenUsage, initialUserMessage: userMsg };
    }

    async askText(rawText, signal = null) {
        const userMsg = createTextSnipMessage(rawText);
        const result = await this.chat([userMsg], signal);
        return { answer: result.text, model: result.model, tokenUsage: result.tokenUsage, initialUserMessage: userMsg };
    }
}

export {
    GroqService,
    buildGroqRequestBody,
    isGroqVisionModel,
    isQwenReasoningModel,
    resolveGroqAutoCandidates
};
