export const DEFAULT_PARAMETERS = Object.freeze({
    overlap: "MEDIUM",
    contrast: 1,
    brightness: 1,
    grayscale: 0,
    pre_blur: 0,
    normal_strength: 1,
    normal_blur: 0,
    detail: 0
});

export const PARAMETER_LIMITS = Object.freeze({
    contrast: [0.5, 1.8],
    brightness: [0.6, 1.4],
    grayscale: [0, 1],
    pre_blur: [0, 3],
    normal_strength: [0.25, 2],
    normal_blur: [0, 2],
    detail: [0, 1]
});

export const OVERLAPS = Object.freeze(["SMALL", "MEDIUM", "LARGE"]);

export function validateParameters(proposed, fallback = DEFAULT_PARAMETERS) {
    const warnings = [];
    const base = { ...DEFAULT_PARAMETERS };
    if (fallback && typeof fallback === "object" && !Array.isArray(fallback)) {
        for (const key of Object.keys(DEFAULT_PARAMETERS)) {
            const value = fallback[key];
            if (key === "overlap" && typeof value === "string" && OVERLAPS.includes(value.toUpperCase())) {
                base[key] = value.toUpperCase();
            } else if (Object.hasOwn(PARAMETER_LIMITS, key) && typeof value === "number" && Number.isFinite(value)) {
                const [minimum, maximum] = PARAMETER_LIMITS[key];
                base[key] = Math.min(maximum, Math.max(minimum, value));
            }
        }
    }

    if (proposed == null) proposed = {};
    if (typeof proposed !== "object" || Array.isArray(proposed)) {
        warnings.push("Parameter suggestions must be an object; the previous valid values were retained.");
        return { parameters: base, warnings };
    }

    for (const key of Object.keys(proposed)) {
        if (!Object.hasOwn(DEFAULT_PARAMETERS, key)) warnings.push(`Unknown parameter “${key}” was ignored.`);
    }

    const parameters = { ...base };
    for (const key of Object.keys(DEFAULT_PARAMETERS)) {
        if (!Object.hasOwn(proposed, key)) continue;
        const value = proposed[key];
        if (key === "overlap") {
            if (typeof value === "string" && OVERLAPS.includes(value.toUpperCase())) parameters[key] = value.toUpperCase();
            else warnings.push(`Invalid overlap ${JSON.stringify(value)}; kept ${base[key]}.`);
            continue;
        }
        if (typeof value !== "number" || !Number.isFinite(value)) {
            warnings.push(`Invalid ${key} value ${JSON.stringify(value)}; kept ${base[key]}.`);
            continue;
        }
        const [minimum, maximum] = PARAMETER_LIMITS[key];
        const bounded = Math.min(maximum, Math.max(minimum, value));
        if (bounded !== value) warnings.push(`${key} value ${value} was clamped to ${bounded}.`);
        parameters[key] = bounded;
    }
    return { parameters, warnings };
}

function createRequestId() {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
    throw new Error("This browser does not support secure request IDs.");
}

export function createNormalMapQueue({ generate, onProgress = () => {}, cancel = () => {}, createId = createRequestId } = {}) {
    if (typeof generate !== "function") throw new TypeError("A normal-map generation function is required.");

    const queue = {
        pending: [],
        activeItem: null,
        activeRequest: null,
        running: false,
        stopRequested: false,
        state: "idle",
        total: 0,
        settled: 0,
        errors: 0,
        failures: [],
        parameters: { ...DEFAULT_PARAMETERS },

        emit(outcome = null) {
            onProgress({
                state: this.state,
                running: this.running,
                stopRequested: this.stopRequested,
                total: this.total,
                settled: this.settled,
                errors: this.errors,
                pending: this.pending.length,
                activePath: this.activeItem && (this.activeItem.path || this.activeItem.fileName) || "",
                failures: this.failures.map((failure) => ({ ...failure }))
            }, outcome);
        },

        reset() {
            if (this.running) return;
            this.pending = [];
            this.total = 0;
            this.settled = 0;
            this.errors = 0;
            this.failures = [];
            this.state = "idle";
            this.emit();
        },

        startNew(items, parameters = DEFAULT_PARAMETERS) {
            if (this.running) return Promise.resolve(false);
            this.pending = Array.isArray(items) ? [...items] : [];
            this.total = this.pending.length;
            this.settled = 0;
            this.errors = 0;
            this.failures = [];
            this.parameters = validateParameters(parameters).parameters;
            this.stopRequested = false;
            this.state = this.total ? "idle" : "done";
            this.emit();
            return this.resume();
        },

        async resume() {
            if (this.running || !this.pending.length) return;
            this.running = true;
            this.stopRequested = false;
            this.state = "running";
            this.emit();
            try {
                while (this.pending.length && !this.stopRequested) {
                    const item = this.pending.shift();
                    const controller = new AbortController();
                    const request = { item, runId: createId(), jobId: createId(), controller };
                    this.activeItem = item;
                    this.activeRequest = request;
                    this.emit();
                    try {
                        const result = await generate(item, {
                            runId: request.runId,
                            jobId: request.jobId,
                            roundNumber: 1,
                            parameters: { ...this.parameters },
                            signal: controller.signal
                        });
                        this.settled += 1;
                        this.emit({ type: "success", item, result });
                    } catch (error) {
                        if (this.stopRequested) {
                            this.pending.unshift(item);
                            this.emit({ type: "interrupted", item, error });
                        } else {
                            this.settled += 1;
                            this.errors += 1;
                            const failure = {
                                path: item.path || item.fileName || "Unknown image",
                                message: error && error.message ? error.message : String(error)
                            };
                            this.failures.push(failure);
                            this.emit({ type: "failure", item, error, failure });
                        }
                    } finally {
                        this.activeItem = null;
                        this.activeRequest = null;
                    }
                }
            } finally {
                const wasStopped = this.stopRequested;
                this.running = false;
                this.state = wasStopped && this.pending.length ? "stopped" : this.errors ? "error" : "done";
                this.stopRequested = false;
                this.emit();
            }
        },

        stop() {
            if (!this.running || this.stopRequested) return;
            this.stopRequested = true;
            this.state = "stopping";
            const request = this.activeRequest;
            if (request) {
                request.controller.abort();
                try {
                    Promise.resolve(cancel({ item: request.item, runId: request.runId, jobId: request.jobId })).catch(() => {});
                } catch (error) {
                    void error;
                }
            }
            this.emit();
        }
    };

    return queue;
}

export async function generateNormalMap({
    filename,
    imageBase64,
    parameters = DEFAULT_PARAMETERS,
    runId = createRequestId(),
    jobId = createRequestId(),
    roundNumber = 1,
    referenceBase64 = null,
    signal,
    fetchImpl = globalThis.fetch,
    baseUrl = globalThis.location?.href || "http://localhost/"
} = {}) {
    if (typeof filename !== "string" || !filename.trim()) throw new TypeError("A source filename is required.");
    if (typeof imageBase64 !== "string" || !imageBase64.trim()) throw new TypeError("Base64 image data is required.");
    if (typeof runId !== "string" || !runId.trim() || typeof jobId !== "string" || !jobId.trim()) {
        throw new TypeError("Non-empty runId and jobId values are required.");
    }
    if (!Number.isInteger(roundNumber) || roundNumber < 1 || roundNumber > 7) {
        throw new TypeError("roundNumber must be an integer from 1 to 7.");
    }
    if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required.");

    const validated = validateParameters(parameters);
    const payload = {
        runId,
        jobId,
        roundNumber,
        filename,
        imageBase64,
        referenceBase64,
        // The catalog only needs the map itself, not the helper's previews and intermediates.
        mapOnly: true,
        parameters: validated.parameters,
        fallbackParameters: validated.parameters
    };
    const endpoint = new URL("/api/generate", baseUrl);
    let response;
    try {
        response = await fetchImpl(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal
        });
    } catch (error) {
        if (error && error.name === "AbortError") throw error;
        throw new Error(`Local image helper unavailable: ${error && error.message || error}. Start the catalog with start.ps1 and ensure its helper is running.`, { cause: error });
    }
    const result = await response.json().catch(() => null);
    if (!response.ok) {
        const message = result?.error || (response.status === 404
            ? "Local image helper endpoint unavailable (HTTP 404). Start the catalog with start.ps1 and ensure its helper is running."
            : `Local helper returned HTTP ${response.status}.`);
        throw new Error(message);
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new Error("Local helper returned a malformed generation result.");
    }
    if (typeof result.normalUrl !== "string" || !result.normalUrl.trim()) {
        throw new Error("Local helper did not return a normal-map PNG URL.");
    }

    const effective = validateParameters(result.parameters, validated.parameters);
    return {
        ...result,
        parameters: effective.parameters,
        parameterWarnings: [
            ...(Array.isArray(result.parameterWarnings) ? result.parameterWarnings : []),
            ...effective.warnings
        ]
    };
}