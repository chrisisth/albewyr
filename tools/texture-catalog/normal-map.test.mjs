import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./normal-map.js", import.meta.url), "utf8");
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const { DEFAULT_PARAMETERS, PARAMETER_LIMITS, createNormalMapQueue, generateNormalMap, validateParameters } = await import(moduleUrl);

test("shared defaults preserve the standard values", () => {
    assert.deepEqual(DEFAULT_PARAMETERS, {
        overlap: "MEDIUM",
        contrast: 1,
        brightness: 1,
        grayscale: 0,
        pre_blur: 0,
        normal_strength: 1,
        normal_blur: 0,
        detail: 0
    });
    assert.deepEqual(validateParameters({}).parameters, DEFAULT_PARAMETERS);
    assert.deepEqual(PARAMETER_LIMITS.normal_strength, [0.25, 2]);
});

test("validation bounds values and safely handles malformed suggestions", () => {
    const bounded = validateParameters({ contrast: 9, detail: -2, overlap: "small", unknown: true });
    assert.equal(bounded.parameters.contrast, PARAMETER_LIMITS.contrast[1]);
    assert.equal(bounded.parameters.detail, PARAMETER_LIMITS.detail[0]);
    assert.equal(bounded.parameters.overlap, "SMALL");
    assert.ok(bounded.warnings.some((warning) => warning.includes("clamped")));
    assert.ok(bounded.warnings.some((warning) => warning.includes("Unknown parameter")));

    const fallback = { ...DEFAULT_PARAMETERS, contrast: 1.4 };
    const malformed = validateParameters(["not", "parameters"], fallback);
    assert.deepEqual(malformed.parameters, fallback);
    assert.equal(malformed.warnings.length, 1);
    const invalidValues = validateParameters({ brightness: Number.NaN, overlap: "invalid" }, fallback);
    assert.equal(invalidValues.parameters.brightness, DEFAULT_PARAMETERS.brightness);
    assert.equal(invalidValues.parameters.overlap, DEFAULT_PARAMETERS.overlap);
    assert.equal(invalidValues.warnings.length, 2);
});

test("generation client builds the single-image helper request", async () => {
    const controller = new AbortController();
    let request;
    const generated = await generateNormalMap({
        filename: "rock.png",
        imageBase64: "c291cmNl",
        parameters: { contrast: 2 },
        runId: "batch-1",
        jobId: "job-1",
        signal: controller.signal,
        baseUrl: "http://localhost:8123/tools/texture-catalog/",
        fetchImpl: async (url, options) => {
            request = { url: String(url), options };
            return { ok: true, json: async () => ({ normalUrl: "/normal-loop-output/batch-1/round-01/normal.png", parameters: DEFAULT_PARAMETERS }) };
        }
    });

    assert.equal(request.url, "http://localhost:8123/api/generate");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers["Content-Type"], "application/json");
    assert.equal(request.options.signal, controller.signal);
    assert.deepEqual(JSON.parse(request.options.body), {
        runId: "batch-1",
        jobId: "job-1",
        roundNumber: 1,
        filename: "rock.png",
        imageBase64: "c291cmNl",
        referenceBase64: null,
        mapOnly: true,
        parameters: { ...DEFAULT_PARAMETERS, contrast: 1.8 },
        fallbackParameters: { ...DEFAULT_PARAMETERS, contrast: 1.8 }
    });
    assert.equal(generated.normalUrl, "/normal-loop-output/batch-1/round-01/normal.png");
    assert.deepEqual(generated.parameters, DEFAULT_PARAMETERS);
});

test("generation client rejects malformed requests and helper results without a PNG URL", async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ parameters: DEFAULT_PARAMETERS }) });
    await assert.rejects(generateNormalMap({ filename: "", imageBase64: "data", runId: "run", jobId: "job", fetchImpl }), /filename is required/);
    await assert.rejects(generateNormalMap({ filename: "source.png", imageBase64: "", runId: "run", jobId: "job", fetchImpl }), /Base64 image data is required/);
    await assert.rejects(generateNormalMap({ filename: "source.png", imageBase64: "data", runId: "run", jobId: "job", roundNumber: 0, fetchImpl }), /roundNumber/);
    await assert.rejects(generateNormalMap({ filename: "source.png", imageBase64: "data", runId: "run", jobId: "job", fetchImpl }), /normal-map PNG URL/);
});

test("generation client reports helper errors", async () => {
    await assert.rejects(generateNormalMap({
        filename: "source.png",
        imageBase64: "data",
        runId: "run",
        jobId: "job",
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ error: "DeepBump unavailable" }) })
    }), /DeepBump unavailable/);
});

test("normal-map queue serializes work and continues after per-image failures", async () => {
    const order = [];
    const progress = [];
    let active = 0;
    let maximumActive = 0;
    let id = 0;
    const queue = createNormalMapQueue({
        createId: () => `id-${++id}`,
        onProgress: (snapshot) => progress.push(snapshot),
        generate: async (item, request) => {
            order.push({ path: item.path, runId: request.runId, jobId: request.jobId, roundNumber: request.roundNumber });
            active += 1;
            maximumActive = Math.max(maximumActive, active);
            await new Promise((resolve) => setTimeout(resolve, 2));
            active -= 1;
            if (item.path === "bad.png") throw new Error("generation failed");
            return { normalUrl: `/${item.path}_normal.png` };
        }
    });

    await queue.startNew([{ path: "first.png" }, { path: "bad.png" }, { path: "last.png" }]);
    assert.deepEqual(order.map((entry) => entry.path), ["first.png", "bad.png", "last.png"]);
    assert.equal(maximumActive, 1);
    assert.equal(queue.state, "error");
    assert.equal(queue.total, 3);
    assert.equal(queue.settled, 3);
    assert.equal(queue.errors, 1);
    assert.deepEqual(queue.failures, [{ path: "bad.png", message: "generation failed" }]);
    assert.equal(order[0].roundNumber, 1);
    assert.notEqual(order[0].runId, order[1].runId);
    assert.notEqual(order[0].jobId, order[1].jobId);
    assert.ok(progress.some((snapshot) => snapshot.running && snapshot.activePath === "first.png"));
    assert.equal(progress.at(-1).state, "error");
    assert.equal(progress.at(-1).settled, 3);
});

test("normal-map queue re-renders only the requested image with bounded tuned values", async () => {
    const calls = [];
    const queue = createNormalMapQueue({
        createId: (() => {
            let id = 0;
            return () => `tuned-${++id}`;
        })(),
        generate: async (item, request) => {
            calls.push({ item, request });
            return { normalUrl: "/normal.png" };
        }
    });
    const selected = { path: "selected.png" };

    await queue.startNew([selected], { ...DEFAULT_PARAMETERS, normal_strength: 3, contrast: 1.5 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].item, selected);
    assert.equal(calls[0].request.parameters.normal_strength, PARAMETER_LIMITS.normal_strength[1]);
    assert.equal(calls[0].request.parameters.contrast, 1.5);
    assert.equal(queue.total, 1);
    assert.equal(queue.settled, 1);
});

test("normal-map queue stops the active request and resumes without losing pending work", async () => {
    const started = [];
    let releaseFirst;
    let resolveStarted;
    const cancelledRequests = [];
    const firstStarted = new Promise((resolve) => { resolveStarted = resolve; });
    const queue = createNormalMapQueue({
        createId: (() => {
            let id = 0;
            return () => `resume-${++id}`;
        })(),
        cancel: ({ jobId }) => cancelledRequests.push(jobId),
        generate: async (item, { signal }) => {
            started.push(item.path);
            if (item.path === "first.png" && started.filter((path) => path === "first.png").length === 1) {
                resolveStarted();
                return new Promise((resolve, reject) => {
                    releaseFirst = () => reject(new DOMException("Generation stopped", "AbortError"));
                    signal.addEventListener("abort", releaseFirst, { once: true });
                });
            }
            return { normalUrl: `/${item.path}_normal.png` };
        }
    });

    const firstRun = queue.startNew([{ path: "first.png" }, { path: "second.png" }]);
    await firstStarted;
    queue.stop();
    await firstRun;
    assert.equal(queue.state, "stopped");
    assert.equal(queue.settled, 0);
    assert.deepEqual(queue.pending.map((item) => item.path), ["first.png", "second.png"]);
    assert.deepEqual(queue.failures, []);
    assert.deepEqual(cancelledRequests, ["resume-2"]);

    await queue.resume();
    assert.equal(queue.state, "done");
    assert.equal(queue.settled, 2);
    assert.deepEqual(started, ["first.png", "first.png", "second.png"]);
});

test("generation client identifies a missing local helper", async () => {
    await assert.rejects(generateNormalMap({
        filename: "source.png",
        imageBase64: "data",
        runId: "run",
        jobId: "job",
        fetchImpl: async () => { throw new TypeError("Failed to fetch"); }
    }), /Local image helper unavailable/);
    await assert.rejects(generateNormalMap({
        filename: "source.png",
        imageBase64: "data",
        runId: "run",
        jobId: "missing-endpoint",
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => null })
    }), /Local image helper endpoint unavailable/);
});