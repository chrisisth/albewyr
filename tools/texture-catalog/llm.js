export class AnalysisError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = "AnalysisError";
        Object.assign(this, details);
    }
}

export function normalizedBaseUrl(value) {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Use an http:// or https:// server URL.");
    }
    parsed.search = "";
    parsed.hash = "";
    return parsed.href.replace(/\/+$/, "");
}

export function createAnalysisSchema({ mapTypes, tileableValues }) {
    return {
        type: "object",
        properties: {
            description: { type: "string", minLength: 1, maxLength: 500 },
            category: { type: "string", minLength: 1, maxLength: 80 },
            tags: { type: "array", items: { type: "string", minLength: 1, maxLength: 50 }, minItems: 5, maxItems: 12 },
            material: { type: "string", maxLength: 120 },
            map_type: { type: "string", enum: mapTypes },
            tileable: { type: "string", enum: tileableValues },
            colors: { type: "array", items: { type: "string", minLength: 1, maxLength: 40 }, maxItems: 8 },
            usefulnessScore: { type: "integer", minimum: 1, maximum: 5 },
            usefulnessReason: { type: "string", minLength: 1, maxLength: 160 }
        },
        required: ["description", "category", "tags", "material", "map_type", "tileable", "colors", "usefulnessScore", "usefulnessReason"],
        additionalProperties: false
    };
}

// Words that say nothing about what the image shows.
const GENERIC_CATEGORY_WORDS = new Set(["texture", "textures", "textur", "texturen", "material", "materials", "asset", "assets", "surface", "surfaces", "nature", "image", "pbr"]);

// Small models answer "Texture / Fur / Sheepskin" or "Fabric Texture" although one word is asked for.
// Takes the first part that names something, and its last word ("interior trim" is a trim).
export function singleWordCategory(value) {
    for (const part of String(value).split(/[\/\\>,;|&:()]+/)) {
        const words = part.split(/\s+/).map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
        const meaningful = words.filter((word) => word && !GENERIC_CATEGORY_WORDS.has(word.toLowerCase()));
        if (meaningful.length) return meaningful.at(-1);
    }
    return "other";
}

export function createAnalysisParser({ mapTypes, tileableValues, cleanText, plainColorName }) {
    function normalizeAnalysis(value) {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The model response was not a JSON object.");
        const description = cleanText(value.description, 500);
        const rawCategory = cleanText(value.category, 80);
        const category = rawCategory && singleWordCategory(rawCategory);
        const material = cleanText(value.material, 120);
        const usefulnessScore = value.usefulnessScore;
        const usefulnessReason = cleanText(value.usefulnessReason, 160);
        if (!description || !category) throw new Error("The response is missing a description or category.");
        if (!Number.isInteger(usefulnessScore) || usefulnessScore < 1 || usefulnessScore > 5) {
            throw new Error("The response must include an integer usefulness score from 1 to 5.");
        }
        if (!usefulnessReason) throw new Error("The response must include a concise, one-line usefulness reason.");

        const tags = Array.isArray(value.tags) ? [...new Set(value.tags.map((tag) => cleanText(tag, 50).toLocaleLowerCase()).filter(Boolean))].slice(0, 12) : [];
        if (tags.length < 5) throw new Error("The response must include at least five distinct searchable tags.");
        const colors = [];
        const colorKeys = new Set();
        for (const valueColor of Array.isArray(value.colors) ? value.colors : []) {
            const color = plainColorName(cleanText(valueColor, 40));
            const key = color.toLocaleLowerCase();
            if (color && !colorKeys.has(key) && colors.length < 8) {
                colors.push(color);
                colorKeys.add(key);
            }
        }

        const mapType = cleanText(value.map_type, 40).toLocaleLowerCase().replace(/[\s-]+/g, "_");
        const tileable = cleanText(value.tileable, 20).toLocaleLowerCase();
        return {
            description,
            category,
            tags,
            material,
            map_type: mapTypes.includes(mapType) ? mapType : "unknown",
            tileable: tileableValues.includes(tileable) ? tileable : "unknown",
            colors,
            usefulnessScore,
            usefulnessReason
        };
    }

    function firstJsonObject(text) {
        let start = -1;
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let index = 0; index < text.length; index += 1) {
            const character = text[index];
            if (inString) {
                if (escaped) escaped = false;
                else if (character === "\\") escaped = true;
                else if (character === '"') inString = false;
                continue;
            }
            if (character === '"' && depth > 0) inString = true;
            else if (character === "{") {
                if (depth === 0) start = index;
                depth += 1;
            } else if (character === "}" && depth > 0) {
                depth -= 1;
                if (depth === 0 && start >= 0) return text.slice(start, index + 1);
            }
        }
        return "";
    }

    return function parseAnalysisContent(content) {
        if (content && typeof content === "object" && !Array.isArray(content)) return normalizeAnalysis(content);
        if (typeof content !== "string") throw new Error("The model response did not contain text JSON.");
        const unfenced = content.replace(/```(?:json)?/gi, "").trim();
        let parsed;
        try {
            parsed = JSON.parse(unfenced);
        } catch (error) {
            const objectText = firstJsonObject(unfenced);
            if (!objectText) throw new Error("No JSON object was found in the model response.");
            try {
                parsed = JSON.parse(objectText);
            } catch (firstError) {
                try {
                    parsed = JSON.parse(objectText.replace(/,\s*([}\]])/g, "$1"));
                } catch (repairError) {
                    throw new Error("The model response contained malformed JSON.");
                }
            }
        }
        return normalizeAnalysis(parsed);
    };
}

export function extractMessageContent(response) {
    const content = response && response.choices && response.choices[0] && response.choices[0].message && response.choices[0].message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((part) => part && typeof part.text === "string" ? part.text : "").join("\n");
    throw new Error("LM Studio returned no structured message content.");
}

export async function createJpegDataUrl(item, maxSide) {
    let bitmap;
    try {
        const file = await item.fileHandle.getFile();
        bitmap = await createImageBitmap(file);
        const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Canvas rendering is unavailable.");
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
        if (!blob) throw new Error("The browser could not encode this image as JPEG.");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        return `data:image/jpeg;base64,${btoa(binary)}`;
    } finally {
        if (bitmap) bitmap.close();
    }
}

async function fetchJson(url, timeoutMs) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { method: "GET", cache: "no-store", signal: controller.signal });
        if (!response.ok) {
            throw new Error(`LM Studio returned HTTP ${response.status} for ${url}.`);
        }
        return await response.json();
    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`The request to ${url} timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
        }
        throw error;
    } finally {
        window.clearTimeout(timeout);
    }
}

function listModels(response) {
    const models = response && Array.isArray(response.data) ? response.data : [];
    return models
        .map((model) => typeof model === "string" ? { id: model } : model)
        .filter((model) => model && typeof model.id === "string" && model.id.trim());
}

function modelMetadata(response) {
    const models = response && Array.isArray(response.data) ? response.data : [];
    return new Map(models.filter((model) => model && typeof model.id === "string").map((model) => [model.id, model]));
}

function modelRank(model, metadata) {
    const info = metadata.get(model.id) || {};
    const visionRank = info.type === "vlm" ? 0 : 1;
    const stateRank = info.state === "loaded" ? 0 : info.state === "loading" ? 1 : info.state === "not-loaded" ? 2 : 3;
    return [visionRank, stateRank, model.id.toLocaleLowerCase()];
}

export function compareModels(a, b, metadata) {
    const rankA = modelRank(a, metadata);
    const rankB = modelRank(b, metadata);
    return rankA[0] - rankB[0] || rankA[1] - rankB[1] || rankA[2].localeCompare(rankB[2]);
}

function emitAnalysisEvent(callback, path, event, details, normalizeRelativePath) {
    if (typeof callback !== "function") return;
    try {
        callback({ timestamp: new Date().toISOString(), path: normalizeRelativePath(path), event, ...details });
    } catch (error) {
        console.error("Texture catalog event listener failed.", error);
    }
}

export function applyThinkingVariant(requestBody, variant) {
    if (variant === "reasoning_effort_none") requestBody.reasoning_effort = "none";
    else if (variant === "chat_template_kwargs_false") requestBody.chat_template_kwargs = { enable_thinking: false };
    else if (variant === "no_think_suffix") {
        const userMessage = requestBody.messages.find((message) => message.role === "user");
        if (userMessage && Array.isArray(userMessage.content) && userMessage.content[0]) {
            userMessage.content[0].text = `${userMessage.content[0].text} /no_think`;
        }
    }
}

export function createLmStudioClient({ normalizeRelativePath, createJpegDataUrl, parseAnalysisContent, analysisSchema, thinkingVariants, defaultMaxTokens }) {
    return {
        schemaRejected: false,

        async discoverModels(baseUrl) {
            const response = await fetchJson(`${baseUrl}/v1/models`, 10000);
            const models = listModels(response);
            let metadata = new Map();
            try {
                const nativeResponse = await fetchJson(`${baseUrl}/api/v0/models`, 4000);
                metadata = modelMetadata(nativeResponse);
            } catch (error) {
                // Native metadata is optional; the OpenAI-compatible model list remains authoritative.
            }
            return { models, metadata };
        },

        async streamCompletion(baseUrl, requestBody, controller, context = {}) {
            const body = { ...requestBody, messages: requestBody.messages.map((message) => ({ ...message })) };
            if (Array.isArray(body.messages[1] && body.messages[1].content)) {
                body.messages[1].content = body.messages[1].content.map((part) => ({ ...part, image_url: part.image_url ? { ...part.image_url } : undefined }));
            }
            if (this.schemaRejected) delete body.response_format;
            const requestSummary = context.requestSummary || {
                model: body.model,
                max_tokens: body.max_tokens,
                thinking: context.thinkingLabel || "auto",
                response_format: body.response_format ? "json_schema" : "none",
                stream: true
            };
            let response;
            let requestStartedAt = performance.now();

            while (true) {
                emitAnalysisEvent(context.onEvent, context.path, "request", {
                    requestSummary: { ...requestSummary, response_format: body.response_format ? "json_schema" : "none" }
                }, normalizeRelativePath);
                requestStartedAt = performance.now();
                try {
                    response = await fetch(`${baseUrl}/v1/chat/completions`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(body),
                        signal: controller.signal
                    });
                } catch (error) {
                    const reason = controller.signal.reason;
                    if (controller.signal.aborted) throw reason || error;
                    throw new AnalysisError(`Could not reach ${baseUrl} for image analysis. This may be a network/CORS issue; verify LM Studio is running and enable “Enable CORS” in its server settings. Details: ${error.message}`, { kind: "network", cause: error });
                }

                if (response.ok) break;
                const serverError = await response.text().catch(() => "");
                if (response.status === 400 && body.response_format && /response_format|json_schema|structured output|schema/i.test(serverError)) {
                    this.schemaRejected = true;
                    delete body.response_format;
                    emitAnalysisEvent(context.onEvent, context.path, "schema_fallback", { status: response.status, error: serverError || "JSON schema was rejected; retrying without response_format." }, normalizeRelativePath);
                    continue;
                }
                throw new AnalysisError(`LM Studio returned HTTP ${response.status} while analyzing ${context.path || "the image"} with ${body.model}.${serverError ? ` Server: ${serverError}` : ""}`, {
                    kind: "http",
                    status: response.status,
                    serverError
                });
            }

            if (!response.body || typeof response.body.getReader !== "function") {
                throw new AnalysisError("LM Studio returned a response without a readable stream.", { kind: "stream", status: response.status });
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            let dataLines = [];
            let doneMarker = false;
            let firstTokenAt = null;
            let reasoningContent = "";
            let answerContent = "";
            let reasoningChunks = 0;
            let answerChunks = 0;
            let usage = null;
            let finishReason = null;
            const startedAt = requestStartedAt;

            const consumeData = (data) => {
                if (controller.signal.aborted) throw controller.signal.reason || new DOMException("Analysis stopped.", "AbortError");
                if (data === "[DONE]") {
                    doneMarker = true;
                    return;
                }
                let chunk;
                try {
                    chunk = JSON.parse(data);
                } catch (error) {
                    throw new AnalysisError(`LM Studio sent malformed streaming data: ${data.slice(0, 300)}`, { kind: "stream", cause: error });
                }
                if (chunk.usage) {
                    usage = chunk.usage;
                    emitAnalysisEvent(context.onEvent, context.path, "usage", { usage }, normalizeRelativePath);
                }
                for (const choice of chunk.choices || []) {
                    if (choice.finish_reason) finishReason = choice.finish_reason;
                    const delta = choice.delta || {};
                    const reasoningDelta = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
                    const answerDelta = typeof delta.content === "string" ? delta.content : "";
                    if (!reasoningDelta && !answerDelta) continue;
                    if (firstTokenAt === null) {
                        firstTokenAt = performance.now();
                        emitAnalysisEvent(context.onEvent, context.path, "first_token", { timeToFirstTokenMs: Math.round(firstTokenAt - startedAt) }, normalizeRelativePath);
                    }
                    if (reasoningDelta) {
                        reasoningContent += reasoningDelta;
                        reasoningChunks += 1;
                        emitAnalysisEvent(context.onEvent, context.path, "phase", { phase: "thinking" }, normalizeRelativePath);
                    }
                    if (answerDelta) {
                        answerContent += answerDelta;
                        answerChunks += 1;
                        emitAnalysisEvent(context.onEvent, context.path, "phase", { phase: "writing answer" }, normalizeRelativePath);
                    }
                    emitAnalysisEvent(context.onEvent, context.path, "stream", { reasoningDelta, answerDelta }, normalizeRelativePath);
                }
            };

            const consumeLine = (line) => {
                if (line === "") {
                    if (dataLines.length) consumeData(dataLines.join("\n"));
                    dataLines = [];
                } else if (line.startsWith("data:")) {
                    dataLines.push(line.slice(5).replace(/^ /, ""));
                }
            };

            const attachPartialStream = (error) => {
                if (!error.status) error.status = response.status;
                const usageDetails = usage && (usage.completion_tokens_details || usage.completionTokensDetails) || {};
                const exactReasoning = Number.isFinite(usageDetails.reasoning_tokens) ? usageDetails.reasoning_tokens : Number.isFinite(usage && usage.reasoning_tokens) ? usage.reasoning_tokens : null;
                const exactCompletion = Number.isFinite(usage && usage.completion_tokens) ? usage.completion_tokens : null;
                const exactAnswer = Number.isFinite(usageDetails.answer_tokens) ? usageDetails.answer_tokens : exactCompletion !== null && exactReasoning !== null ? Math.max(0, exactCompletion - exactReasoning) : null;
                if (!error.usage) {
                    error.usage = {
                        reasoningTokens: exactReasoning === null ? reasoningChunks : exactReasoning,
                        answerTokens: exactAnswer === null ? answerChunks : exactAnswer,
                        approximate: exactReasoning === null || exactAnswer === null,
                        totalTokens: exactCompletion
                    };
                }
                error.reasoningContent = error.reasoningContent || reasoningContent;
                error.answerContent = error.answerContent || answerContent;
                error.finishReason = error.finishReason || finishReason;
                error.firstTokenMs = Number.isFinite(error.firstTokenMs) ? error.firstTokenMs : firstTokenAt === null ? null : Math.round(firstTokenAt - startedAt);
                error.rawResponse = error.rawResponse || JSON.stringify({ content: answerContent, reasoning_content: reasoningContent, finish_reason: finishReason, usage: usage || null });
                return error;
            };

            try {
                while (!doneMarker) {
                    if (controller.signal.aborted) throw controller.signal.reason || new DOMException("Analysis stopped.", "AbortError");
                    const { value, done } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let newline;
                    while ((newline = buffer.indexOf("\n")) !== -1) {
                        const line = buffer.slice(0, newline).replace(/\r$/, "");
                        buffer = buffer.slice(newline + 1);
                        consumeLine(line);
                        if (doneMarker) break;
                    }
                }
                buffer += decoder.decode();
                if (buffer) consumeLine(buffer.replace(/\r$/, ""));
                if (dataLines.length && !doneMarker) consumeData(dataLines.join("\n"));
            } catch (error) {
                if (controller.signal.aborted) {
                    const reason = controller.signal.reason || error;
                    const partialError = reason instanceof AnalysisError ? reason : new AnalysisError(reason.message || "Analysis stream aborted.", {
                        kind: reason.name === "TimeoutError" ? "timeout" : "abort",
                        cause: reason
                    });
                    throw attachPartialStream(partialError);
                }
                if (error instanceof AnalysisError) {
                    throw attachPartialStream(error);
                }
                throw attachPartialStream(new AnalysisError(`The streaming connection to ${baseUrl} was interrupted. Verify network access and enable “Enable CORS” in LM Studio. Details: ${error.message}`, { kind: "network", status: response.status, cause: error }));
            } finally {
                if (doneMarker) await reader.cancel().catch(() => {});
                reader.releaseLock();
            }

            const details = usage && (usage.completion_tokens_details || usage.completionTokensDetails) || {};
            const reasoningTokens = Number.isFinite(details.reasoning_tokens) ? details.reasoning_tokens : Number.isFinite(usage && usage.reasoning_tokens) ? usage.reasoning_tokens : null;
            const completionTokens = Number.isFinite(usage && usage.completion_tokens) ? usage.completion_tokens : null;
            const answerTokens = Number.isFinite(details.answer_tokens) ? details.answer_tokens : completionTokens !== null && reasoningTokens !== null ? Math.max(0, completionTokens - reasoningTokens) : null;
            const approximate = reasoningTokens === null || answerTokens === null;
            const tokenUsage = {
                reasoningTokens: reasoningTokens === null ? reasoningChunks : reasoningTokens,
                answerTokens: answerTokens === null ? answerChunks : answerTokens,
                approximate,
                totalTokens: completionTokens
            };
            const result = {
                answerContent,
                reasoningContent,
                httpStatus: response.status,
                finishReason,
                usage: tokenUsage,
                firstTokenMs: firstTokenAt === null ? null : Math.round(firstTokenAt - startedAt),
                elapsedMs: Math.round(performance.now() - startedAt),
                rawResponse: JSON.stringify({ content: answerContent, reasoning_content: reasoningContent, finish_reason: finishReason, usage: usage || null })
            };
            emitAnalysisEvent(context.onEvent, context.path, "finish", { status: result.httpStatus, finishReason, usage: tokenUsage, timeToFirstTokenMs: result.firstTokenMs, elapsedMs: result.elapsedMs, rawResponse: result.rawResponse }, normalizeRelativePath);
            return result;
        },

        async analyze(item, settings, controller, options = {}) {
            const baseUrl = normalizedBaseUrl(settings.serverUrl);
            const imageUrl = await createJpegDataUrl(item, settings.maxImageSize);
            if (controller.signal.aborted) throw controller.signal.reason || new DOMException("Analysis stopped.", "AbortError");
            const imageBase64 = imageUrl.slice(imageUrl.indexOf(",") + 1);
            const imageSizeBytes = Math.max(0, Math.floor(imageBase64.length * 3 / 4) - (imageBase64.endsWith("==") ? 2 : imageBase64.endsWith("=") ? 1 : 0));
            const maxTokens = Math.min(16384, Math.max(256, Number(options.maxTokens) || settings.maxTokens || defaultMaxTokens));
            const requestBody = {
                model: settings.model,
                messages: [
                    {
                        role: "system",
                        content: `${settings.systemPrompt}\n\nOutput language: ${settings.outputLanguage}. Return only one JSON object matching the requested fields; do not include markdown or commentary. Set category to exactly one word, never a path or a list. Set usefulnessScore to an integer from 1 (not useful) to 5 (highly useful). Set usefulnessReason to a concise, single-line explanation grounded in the image; note visible blur, watermarks, low resolution, or non-texture content when relevant.`
                    },
                    {
                        role: "user",
                        content: [
                            { type: "text", text: `Describe this texture/sample image for a searchable asset catalog. File: ${item.path}` },
                            { type: "image_url", image_url: { url: imageUrl } }
                        ]
                    }
                ],
                temperature: 0.2,
                max_tokens: maxTokens,
                stream: true,
                stream_options: { include_usage: true },
                response_format: {
                    type: "json_schema",
                    json_schema: { name: "texture_analysis", strict: true, schema: analysisSchema }
                }
            };
            let thinkingVariant = "";
            if (settings.thinkingMode === "disable" && thinkingVariants.includes(settings.verifiedThinkingVariant) && settings.verifiedThinkingModel === settings.model) {
                thinkingVariant = settings.verifiedThinkingVariant;
                applyThinkingVariant(requestBody, thinkingVariant);
            }
            if (this.schemaRejected) delete requestBody.response_format;

            const timeout = window.setTimeout(() => {
                const timeoutError = new Error(`The request timed out after 300 seconds for model ${settings.model}.`);
                timeoutError.name = "TimeoutError";
                controller.abort(timeoutError);
            }, 300000);
            try {
                const stream = await this.streamCompletion(baseUrl, requestBody, controller, {
                    path: item.path,
                    onEvent: options.onEvent,
                    thinkingLabel: thinkingVariant || "auto",
                    requestSummary: {
                        model: settings.model,
                        image: item.path,
                        imageSize: `${imageSizeBytes} bytes JPEG payload`,
                        max_tokens: maxTokens,
                        thinking: thinkingVariant || "auto",
                        response_format: requestBody.response_format ? "json_schema" : "none",
                        stream: true
                    }
                });
                emitAnalysisEvent(options.onEvent, item.path, "phase", { phase: "parsing" }, normalizeRelativePath);
                let parsed;
                let contentError = null;
                if (stream.answerContent.trim()) {
                    try {
                        parsed = parseAnalysisContent(stream.answerContent);
                    } catch (error) {
                        contentError = error;
                    }
                }
                if (!parsed && !stream.answerContent.trim() && stream.reasoningContent.trim()) {
                    try {
                        parsed = parseAnalysisContent(stream.reasoningContent);
                        emitAnalysisEvent(options.onEvent, item.path, "reasoning_fallback", { message: "Answer content was empty; a complete validated JSON object was recovered from reasoning_content." }, normalizeRelativePath);
                    } catch (error) {
                        contentError = error;
                    }
                }
                if (!parsed) {
                    if (stream.finishReason === "length") {
                        const count = stream.usage.reasoningTokens;
                        throw new AnalysisError(`Model ran out of tokens while thinking (${count} reasoning tokens${stream.usage.approximate ? ", approximate" : ""}). Increase max tokens or disable thinking.`, {
                            kind: "length",
                            finishReason: stream.finishReason,
                            usage: stream.usage,
                            answerContent: stream.answerContent,
                            reasoningContent: stream.reasoningContent,
                            rawResponse: stream.rawResponse,
                            cause: contentError
                        });
                    }
                    const rawPreview = stream.answerContent ? stream.answerContent.slice(0, 300) : "(empty answer content)";
                    throw new AnalysisError(`The answer content could not be parsed as valid texture JSON: ${contentError ? contentError.message : "no answer content was returned"}. First 300 characters: ${rawPreview}`, {
                        kind: "parse",
                        finishReason: stream.finishReason,
                        usage: stream.usage,
                        answerContent: stream.answerContent,
                        reasoningContent: stream.reasoningContent,
                        rawResponse: stream.rawResponse,
                        cause: contentError
                    });
                }
                emitAnalysisEvent(options.onEvent, item.path, "parse", { result: "ok", fields: Object.keys(parsed) }, normalizeRelativePath);
                return parsed;
            } finally {
                window.clearTimeout(timeout);
            }
        }
    };
}