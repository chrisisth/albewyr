// Second opinion of the vision model on images the local quality check flagged.
import { AnalysisError, applyThinkingVariant, createJpegDataUrl, normalizedBaseUrl } from "./llm.js";

const TIMEOUT_MS = 300000;
const SCHEMA = {
    type: "object",
    properties: {
        score: { type: "integer", minimum: 1, maximum: 5 },
        reason: { type: "string", minLength: 1, maxLength: 160 }
    },
    required: ["score", "reason"],
    additionalProperties: false
};

export function parseReview(content) {
    const match = /\{[\s\S]*\}/.exec(String(content || ""));
    let value;
    try {
        value = JSON.parse(match ? match[0] : "");
    } catch (error) {
        throw new Error("The model did not answer with a JSON object.");
    }
    const reason = typeof value.reason === "string" ? value.reason.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    if (!Number.isInteger(value.score) || value.score < 1 || value.score > 5 || !reason) {
        throw new Error("The model answer needs a score from 1 to 5 and a reason.");
    }
    return { score: value.score, reason };
}

export async function reviewImage({ client, item, finding, settings, thinkingVariants, controller, onEvent }) {
    const baseUrl = normalizedBaseUrl(settings.serverUrl);
    const imageUrl = await createJpegDataUrl(item, settings.maxImageSize);
    if (controller.signal.aborted) throw controller.signal.reason || new DOMException("AI review stopped.", "AbortError");
    const flags = (finding.flags || []).join(", ") || "none";
    const requestBody = {
        model: settings.model,
        messages: [
            {
                role: "system",
                content: `You review images from a texture and sprite library that an automatic check flagged as possibly poor. Judge only whether the image is still usable as a game or website asset: 1 = unusable, 3 = usable with limits, 5 = good. A "duplicate" flag says that a similar copy exists; you cannot see that copy, so judge this image on its own. Write the reason in ${settings.outputLanguage}, in one short line. Return only one JSON object with "score" and "reason".`
            },
            {
                role: "user",
                content: [
                    { type: "text", text: `File: ${item.path}. Original size: ${finding.width} x ${finding.height} px. Automatic flags: ${flags}.` },
                    { type: "image_url", image_url: { url: imageUrl } }
                ]
            }
        ],
        temperature: 0.2,
        max_tokens: settings.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
        response_format: { type: "json_schema", json_schema: { name: "quality_review", strict: true, schema: SCHEMA } }
    };
    if (settings.thinkingMode === "disable" && thinkingVariants.includes(settings.verifiedThinkingVariant) && settings.verifiedThinkingModel === settings.model) {
        applyThinkingVariant(requestBody, settings.verifiedThinkingVariant);
    }
    const timeout = window.setTimeout(() => {
        controller.abort(new AnalysisError(`The request timed out after ${TIMEOUT_MS / 1000} seconds.`, { kind: "timeout" }));
    }, TIMEOUT_MS);
    try {
        const stream = await client.streamCompletion(baseUrl, requestBody, controller, { path: item.path, onEvent });
        return parseReview(stream.answerContent.trim() ? stream.answerContent : stream.reasoningContent);
    } finally {
        window.clearTimeout(timeout);
    }
}
