import { loadCustomPresets, loadHelperPresets, saveCustomPresets, serializeCustomPresets, STANDARD_PRESET, upsertCustomPreset } from "./normal-map-presets.js";

const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const MAX_COMBINED_UPLOAD_BYTES = 33 * 1024 * 1024;
const START_PRESETS = ["Default", "Rocky A", "Gravel A"];
const CONTROL_LABELS = {
    contrast: "Contrast",
    brightness: "Brightness",
    grayscale: "Grayscale",
    pre_blur: "Blur before",
    normal_strength: "Strength",
    normal_blur: "Blur after",
    detail: "Detail"
};

export function sameParameters(first, second) {
    return Object.keys(first).length === Object.keys(second).length
        && Object.keys(first).every((key) => first[key] === second[key]);
}

export function clampValue(value, [minimum, maximum], fallback) {
    return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

/** Name of a setting: the preset it equals, or the preset it started from plus "adjusted". */
export function settingName(startName, startParameters, parameters) {
    return sameParameters(startParameters, parameters) ? startName : `${startName.replace(/, adjusted$/, "")}, adjusted`;
}

export function describeParameters(parameters) {
    const values = Object.entries(CONTROL_LABELS).map(([key, label]) => `${label.toLowerCase()} ${parameters[key]}`);
    return `overlap ${parameters.overlap} · ${values.join(" · ")}`;
}

function bytesToBase64(bytes) {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

async function fileToBase64(file) {
    return bytesToBase64(new Uint8Array(await file.arrayBuffer()));
}

function element(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function initializeNormalLoop() {
    const byId = (id) => document.getElementById(id);
    const elements = {
        exportPresets: byId("export-presets"),
        helperStatus: byId("helper-status"),
        albedoFile: byId("albedo-file"),
        referenceFile: byId("reference-file"),
        albedoName: byId("albedo-name"),
        referenceName: byId("reference-name"),
        compute: byId("compute"),
        stopRun: byId("stop-run"),
        runStatus: byId("run-status"),
        settingsGrid: byId("settings-grid"),
        resultsGrid: byId("results-grid"),
        zoom: byId("zoom"),
        zoomValue: byId("zoom-value"),
        runLog: byId("run-log"),
        logCount: byId("log-count"),
        logEmpty: byId("log-empty"),
        clearLog: byId("clear-log")
    };
    const state = {
        albedo: null,
        reference: null,
        albedoUrl: "",
        helperAvailable: false,
        busy: false,
        stopRequested: false,
        activeJobId: "",
        activeController: null,
        runId: "",
        runCreatedAt: "",
        presets: [],
        helperPresets: [],
        limits: {},
        overlaps: [],
        settings: [],
        results: [null, null, null],
        rounds: [],
        best: null,
        savedRound: null,
        logs: []
    };

    function appendLog(kind, message, details = "") {
        state.logs.push({ time: new Date().toLocaleTimeString(), kind, message, details });
        if (state.logs.length > 300) state.logs.shift();
        renderLog();
    }

    function renderLog() {
        elements.runLog.replaceChildren(...state.logs.map((entry) => {
            const item = element("li", `run-log-entry${entry.kind === "error" ? " run-log-error" : ""}`);
            item.append(
                element("div", "run-log-meta", `${entry.time} · ${entry.kind}`),
                element("div", "run-log-message", entry.details ? `${entry.message}\n${entry.details}` : entry.message)
            );
            return item;
        }));
        elements.logCount.textContent = `${state.logs.length} entr${state.logs.length === 1 ? "y" : "ies"}`;
        elements.logEmpty.hidden = state.logs.length > 0;
    }

    function setStatus(message) {
        elements.runStatus.textContent = message;
    }

    function refreshActions() {
        elements.compute.disabled = state.busy || !state.helperAvailable || !state.albedo || state.settings.length === 0;
        elements.stopRun.disabled = !state.busy;
        elements.albedoFile.disabled = state.busy;
        elements.referenceFile.disabled = state.busy;
        for (const button of elements.resultsGrid.querySelectorAll("[data-needs-idle]")) button.disabled = state.busy;
    }

    // ---------------------------------------------------------------- helper

    async function requestHelper(path, payload = null, signal = undefined) {
        const response = await fetch(path, payload === null ? { cache: "no-store", signal } : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `Local helper returned HTTP ${response.status}.`);
        return result;
    }

    async function connectHelper() {
        try {
            const status = await requestHelper("/api/health");
            const options = await requestHelper("/api/presets");
            state.helperPresets = await loadHelperPresets();
            applyOptions(options);
            state.helperAvailable = status.available === true;
            elements.helperStatus.className = `notice ${state.helperAvailable ? "success" : "warning"}`;
            elements.helperStatus.textContent = state.helperAvailable
                ? `Local image helper ready · ${status.python}`
                : `${status.message} Missing: ${(status.missing || []).join(", ")}`;
        } catch (error) {
            state.helperAvailable = false;
            elements.helperStatus.className = "notice warning";
            elements.helperStatus.textContent = `Local helper unavailable. Start normal_loop_server.py and open this page from its localhost URL. ${error.message}`;
        }
        refreshActions();
    }

    // ---------------------------------------------------------------- settings

    // Built-in and file presets from the helper, then the ones saved in this browser.
    function listPresets() {
        return [STANDARD_PRESET, ...state.helperPresets, ...loadCustomPresets()];
    }

    function savePreset(name, parameters) {
        const result = upsertCustomPreset(loadCustomPresets(), {
            name,
            parameters,
            reservedNames: [STANDARD_PRESET, ...state.helperPresets].map((preset) => preset.name)
        });
        saveCustomPresets(result.presets);
        state.presets = listPresets();
        state.settings.forEach((setting) => setting.refresh());
        setStatus(`Preset “${result.preset.name}” saved in this browser.`);
        appendLog("preset", `Saved preset “${result.preset.name}”.`, describeParameters(result.preset.parameters));
    }

    function reportPresetError(error) {
        setStatus(`Preset not saved: ${error.message}`);
        appendLog("error", "Preset not saved.", error.message);
    }

    function exportPresets() {
        const link = element("a");
        link.href = URL.createObjectURL(new Blob([serializeCustomPresets(loadCustomPresets())], { type: "application/json" }));
        link.download = "normal-map-presets.json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }

    function applyOptions(options) {
        state.presets = listPresets();
        state.limits = options.limits;
        state.overlaps = options.overlaps;
        if (state.settings.length === 0) {
            state.settings = START_PRESETS.map((name) => {
                const preset = state.presets.find((item) => item.name === name) || state.presets[0];
                return { startName: preset.name, startParameters: preset.parameters, parameters: { ...preset.parameters } };
            });
            elements.settingsGrid.replaceChildren(...state.settings.map(createSettingCard));
        }
        state.settings.forEach((setting) => setting.refresh());
    }

    function loadSetting(setting, name, parameters) {
        setting.startName = name;
        setting.startParameters = { ...parameters };
        setting.parameters = { ...parameters };
        setting.refresh();
    }

    function createSettingCard(setting, index) {
        const card = element("fieldset", "setting-card");
        card.append(element("legend", "", `Setting ${index + 1}`));

        const row = (label, ...controls) => {
            const line = element("label", `control-row${controls.length === 1 ? " is-wide" : ""}`);
            line.append(element("span", "", label), ...controls);
            card.append(line);
        };

        const preset = element("select");
        preset.addEventListener("change", () => {
            if (preset.value === "best") loadSetting(setting, state.best.name, state.best.parameters);
            else {
                const chosen = state.presets[Number(preset.value)];
                loadSetting(setting, chosen.name, chosen.parameters);
            }
        });
        row("Start from", preset);

        const overlap = element("select");
        overlap.append(...state.overlaps.map((name) => new Option(name, name)));
        overlap.addEventListener("change", () => change("overlap", overlap.value));
        row("Overlap", overlap);

        const controls = Object.entries(CONTROL_LABELS).map(([key, label]) => {
            const limits = state.limits[key];
            const [range, number] = ["range", "number"].map((type) => {
                const input = element("input");
                input.type = type;
                [input.min, input.max] = limits;
                input.step = type === "range" ? "0.05" : "0.01";
                input.setAttribute("aria-label", `${label}, setting ${index + 1}${type === "range" ? ", slider" : ""}`);
                return input;
            });
            range.addEventListener("input", () => change(key, Number(range.value)));
            number.addEventListener("change", () => {
                change(key, clampValue(number.value === "" ? NaN : Number(number.value), limits, setting.parameters[key]));
            });
            row(label, range, number);
            return { key, range, number };
        });

        const presetName = element("input");
        presetName.type = "text";
        presetName.maxLength = 60;
        presetName.placeholder = "New preset name";
        presetName.setAttribute("aria-label", `New preset name, setting ${index + 1}`);
        const addPreset = element("button", "button", "Save preset");
        addPreset.type = "button";
        addPreset.addEventListener("click", () => {
            try {
                savePreset(presetName.value, setting.parameters);
                presetName.value = "";
            } catch (error) {
                reportPresetError(error);
            }
        });
        const presetRow = element("div", "control-row is-preset");
        presetRow.append(presetName, addPreset);
        card.append(presetRow);

        function change(key, value) {
            setting.parameters[key] = value;
            setting.refresh();
        }

        setting.refresh = () => {
            const name = settingName(setting.startName, setting.startParameters, setting.parameters);
            const options = state.presets.map((item, number) => new Option(item.name, String(number)));
            if (state.best) options.unshift(new Option(`Current best (${state.best.name})`, "best"));
            const match = state.presets.findIndex((item) => item.name === name && sameParameters(item.parameters, setting.parameters));
            if (match < 0) {
                const current = new Option(name, "current");
                current.hidden = true;
                options.push(current);
            }
            preset.replaceChildren(...options);
            preset.value = match < 0 ? "current" : String(match);
            overlap.value = setting.parameters.overlap;
            for (const { key, range, number } of controls) {
                range.value = String(setting.parameters[key]);
                number.value = String(setting.parameters[key]);
            }
        };
        return card;
    }

    // ---------------------------------------------------------------- results

    function previewFrame(label, url, alt, placeholder = "") {
        const figure = element("figure", "preview-frame");
        const caption = element("figcaption", "", label);
        const view = element("div", "preview-view");
        if (url) {
            const link = element("a", "", "Open");
            link.href = url;
            link.target = "_blank";
            link.rel = "noopener";
            link.setAttribute("aria-label", `Open ${alt} at full size`);
            caption.append(link);
            const image = element("img");
            image.src = url;
            image.alt = alt;
            image.draggable = false;
            view.append(image);
        } else {
            view.append(element("div", "preview-empty", placeholder));
        }
        figure.append(caption, view);
        return figure;
    }

    function resultCard(title, result) {
        const card = element("article", "result-card");
        card.append(element("h3", "", title), element("p", "result-name", result ? result.name : "Not computed yet"));
        const placeholder = result ? result.error || result.status : "";
        card.append(
            previewFrame("Normal map", result?.normalUrl, `normal map, ${title}`, placeholder),
            previewFrame("Grey relief", result?.reliefUrl, `grey relief, ${title}`, placeholder)
        );
        if (result?.normalUrl) {
            card.append(element("p", "result-facts", describeParameters(result.parameters)));
            if (Number.isFinite(result.referenceDistance)) {
                card.append(element("p", "result-facts", `Mean angle to reference: ${result.referenceDistance.toFixed(2)}°`));
            }
        }
        return card;
    }

    function actionButton(label, className, onClick) {
        const button = element("button", `button ${className}`, label);
        button.type = "button";
        button.dataset.needsIdle = "";
        button.addEventListener("click", onClick);
        return button;
    }

    function originalCard() {
        const card = element("article", "result-card");
        card.append(
            element("h3", "", "Original"),
            element("p", "result-name", state.albedo ? state.albedo.name : "No image selected"),
            previewFrame("Albedo", state.albedoUrl, "original albedo", "Select an albedo above.")
        );
        return card;
    }

    function bestCard() {
        const card = resultCard("Current best", state.best);
        card.classList.add("is-best");
        const saved = state.savedRound === state.best.roundNumber;
        card.append(actionButton(saved ? "Saved" : "Save this normal map", saved ? "" : "primary", saveBest));
        if (saved) {
            const line = element("p", "result-facts");
            const link = element("a", "", "Open saved normal map");
            link.href = `${state.best.savedUrl}?round=${state.best.roundNumber}`;
            link.target = "_blank";
            link.rel = "noopener";
            line.append(link);
            card.append(line);
        }

        const form = element("form", "preset-form");
        const label = element("label", "", "Save these settings as a preset");
        const name = element("input");
        name.type = "text";
        name.maxLength = 60;
        name.required = true;
        name.placeholder = "Preset name";
        label.append(name);
        const submit = element("button", "button", "Save preset");
        submit.type = "submit";
        form.append(label, submit);
        const parameters = state.best.parameters;
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            try {
                savePreset(name.value, parameters);
                name.value = "";
            } catch (error) {
                reportPresetError(error);
            }
        });
        card.append(form);
        return card;
    }

    function slotCard(index) {
        const result = state.results[index];
        const card = resultCard(`Setting ${index + 1}`, result);
        if (result?.normalUrl) {
            const kept = state.best === result;
            const keep = actionButton(kept ? "Kept as current best" : "Keep this one", kept ? "" : "primary", () => keepResult(result));
            keep.setAttribute("aria-pressed", String(kept));
            card.append(keep);
        }
        return card;
    }

    const cards = { original: null, best: null, slots: [null, null, null] };

    /** Rebuild only the named cards, so large images in the others are not loaded again. */
    function renderResults(...names) {
        if (names.includes("original")) cards.original = originalCard();
        if (names.includes("best")) cards.best = state.best ? bestCard() : null;
        for (const index of [0, 1, 2]) if (names.includes(index)) cards.slots[index] = slotCard(index);
        elements.resultsGrid.classList.toggle("has-best", Boolean(cards.best));
        const wanted = [cards.original, cards.best, ...cards.slots].filter(Boolean);
        elements.resultsGrid.replaceChildren(...wanted);
        refreshActions();
    }

    function keepResult(result) {
        state.best = result;
        // The kept result is the starting point for the next three settings.
        state.settings.forEach((setting) => loadSetting(setting, result.name, result.parameters));
        renderResults("best", 0, 1, 2);
        setStatus(`Kept “${result.name}”. All three settings now start from it. Adjust them or choose other presets, then compute again.`);
        appendLog("keep", `Kept candidate ${result.roundNumber}, ${result.name}.`, describeParameters(result.parameters));
        persistManifest();
    }

    async function saveBest() {
        const best = state.best;
        if (state.busy || !best) return;
        try {
            const saved = await requestHelper("/api/save", { runId: state.runId, roundNumber: best.roundNumber });
            state.savedRound = best.roundNumber;
            best.savedUrl = saved.normalUrl;
            setStatus(`Saved “${best.name}” at ${best.width} × ${best.height} pixels.`);
            appendLog("save", `Saved candidate ${best.roundNumber}, ${best.name}.`, saved.normalUrl);
            persistManifest();
        } catch (error) {
            setStatus(`Not saved: ${error.message}`);
            appendLog("error", "The normal map was not saved.", error.message);
        }
        renderResults("best");
    }

    // ---------------------------------------------------------------- computing

    async function persistManifest() {
        const manifest = {
            schemaVersion: 3,
            runId: state.runId,
            createdAt: state.runCreatedAt,
            updatedAt: new Date().toISOString(),
            sourceFilename: state.albedo.name,
            referenceComparisonProvided: Boolean(state.reference),
            keptRound: state.best ? state.best.roundNumber : null,
            savedRound: state.savedRound,
            rounds: state.rounds.map(({ roundNumber, name, status, error, parameters, generationSeconds, referenceDistance }) => ({
                roundNumber, name, status, error, parameters, generationSeconds,
                referenceMeanAngularDistanceDegrees: referenceDistance
            }))
        };
        try {
            await requestHelper("/api/manifest", { runId: state.runId, manifest });
        } catch (error) {
            appendLog("warning", "The run manifest could not be saved.", error.message);
        }
    }

    async function computeAll() {
        if (elements.compute.disabled) return;
        const referenceSize = state.reference ? state.reference.size : 0;
        if (Math.max(state.albedo.size, referenceSize) > MAX_UPLOAD_BYTES || state.albedo.size + referenceSize > MAX_COMBINED_UPLOAD_BYTES) {
            setStatus("Images are too large: at most 32 MiB each and 33 MiB together.");
            return;
        }
        state.busy = true;
        state.stopRequested = false;
        if (!state.runId) {
            state.runId = crypto.randomUUID();
            state.runCreatedAt = new Date().toISOString();
        }
        state.results = state.settings.map((setting) => ({
            name: settingName(setting.startName, setting.startParameters, setting.parameters),
            parameters: { ...setting.parameters },
            status: "Waiting",
            error: ""
        }));
        renderResults(0, 1, 2);

        try {
            const imageBase64 = await fileToBase64(state.albedo);
            const referenceBase64 = state.reference ? await fileToBase64(state.reference) : null;
            for (const [index, result] of state.results.entries()) {
                if (state.stopRequested) {
                    result.status = "Stopped";
                    renderResults(index);
                    continue;
                }
                await computeOne(result, index, { imageBase64, referenceBase64 });
            }
            const ready = state.results.filter((result) => result.normalUrl).length;
            setStatus(state.stopRequested ? `Stopped. ${ready} of 3 are ready.` : `${ready} of 3 are ready. Keep the best one.`);
            await persistManifest();
        } catch (error) {
            setStatus(`Could not compute: ${error.message}`);
            appendLog("error", "Could not compute.", error.message);
        } finally {
            state.busy = false;
            refreshActions();
        }
    }

    async function computeOne(result, index, images) {
        result.status = "Computing…";
        result.roundNumber = state.rounds.length + 1;
        state.rounds.push(result);
        renderResults(index);
        setStatus(`Computing setting ${index + 1} of 3 at full resolution.`);
        state.activeJobId = crypto.randomUUID();
        state.activeController = new AbortController();
        try {
            const generated = await requestHelper("/api/generate", {
                runId: state.runId,
                jobId: state.activeJobId,
                roundNumber: result.roundNumber,
                filename: state.albedo.name,
                parameters: result.parameters,
                ...images
            }, state.activeController.signal);
            result.status = "Ready";
            result.normalUrl = generated.normalUrl;
            result.reliefUrl = generated.previewLightAUrl;
            result.width = generated.width;
            result.height = generated.height;
            result.generationSeconds = generated.generationSeconds;
            result.referenceDistance = generated.referenceMeanAngularDistanceDegrees;
            appendLog("ready", `Setting ${index + 1}, ${result.name}: ${generated.generationSeconds.toFixed(1)} s.`, describeParameters(result.parameters));
        } catch (error) {
            result.status = state.stopRequested ? "Stopped" : "Failed";
            result.error = state.stopRequested ? "Stopped" : error.message;
            if (!state.stopRequested) appendLog("error", `Setting ${index + 1}, ${result.name}: failed.`, error.message);
        } finally {
            state.activeJobId = "";
            state.activeController = null;
        }
        renderResults(index);
    }

    function stopRun() {
        if (!state.busy) return;
        state.stopRequested = true;
        setStatus("Stopping…");
        if (state.activeJobId) requestHelper("/api/cancel", { jobId: state.activeJobId }).catch(() => {});
        if (state.activeController) state.activeController.abort();
    }

    // ---------------------------------------------------------------- images and zoom

    function selectAlbedo(file) {
        if (state.albedoUrl) URL.revokeObjectURL(state.albedoUrl);
        state.albedo = file || null;
        state.albedoUrl = file ? URL.createObjectURL(file) : "";
        // A new image is a new run. Everything computed so far stays in its run folder.
        state.runId = "";
        state.results = [null, null, null];
        state.rounds = [];
        state.best = null;
        state.savedRound = null;
        elements.albedoName.textContent = file ? `${file.name} · ${(file.size / (1024 * 1024)).toFixed(2)} MiB` : "Choose one source image.";
        state.settings.forEach((setting) => setting.refresh());
        renderResults("original", "best", 0, 1, 2);
        const image = cards.original.querySelector("img");
        if (image) {
            image.addEventListener("load", () => {
                elements.resultsGrid.style.setProperty("--ratio", String(image.naturalWidth / image.naturalHeight));
            });
        }
        setStatus(file ? "Adjust the settings and compute." : "Select an albedo and compute.");
    }

    function selectReference(file) {
        state.reference = file || null;
        elements.referenceName.textContent = file
            ? `${file.name} · ${(file.size / (1024 * 1024)).toFixed(2)} MiB · temporary comparison only`
            : "Test-only numeric comparison; reference bytes are temporary and never saved to output.";
    }

    const view = { zoom: 1, x: 50, y: 50, drag: null };

    function applyView() {
        const style = elements.resultsGrid.style;
        style.setProperty("--zoom", String(view.zoom));
        style.setProperty("--pan-x", `${view.x}%`);
        style.setProperty("--pan-y", `${view.y}%`);
        elements.resultsGrid.classList.toggle("is-zoomed", view.zoom > 1);
        elements.zoomValue.textContent = `${view.zoom}×`;
    }

    elements.zoom.addEventListener("input", () => {
        view.zoom = Number(elements.zoom.value);
        applyView();
    });
    elements.resultsGrid.addEventListener("pointerdown", (event) => {
        const frame = event.target.closest(".preview-view");
        if (!frame || view.zoom === 1 || event.button !== 0) return;
        const box = frame.getBoundingClientRect();
        view.drag = { x: event.clientX, y: event.clientY, startX: view.x, startY: view.y, width: box.width, height: box.height };
        frame.setPointerCapture(event.pointerId);
    });
    elements.resultsGrid.addEventListener("pointermove", (event) => {
        if (!view.drag) return;
        const move = (start, delta, size) => clampValue(start - (delta / (size * (view.zoom - 1))) * 100, [0, 100], start);
        view.x = move(view.drag.startX, event.clientX - view.drag.x, view.drag.width);
        view.y = move(view.drag.startY, event.clientY - view.drag.y, view.drag.height);
        applyView();
    });
    for (const name of ["pointerup", "pointercancel"]) {
        elements.resultsGrid.addEventListener(name, () => { view.drag = null; });
    }

    elements.albedoFile.addEventListener("change", () => selectAlbedo(elements.albedoFile.files[0] || null));
    elements.referenceFile.addEventListener("change", () => selectReference(elements.referenceFile.files[0] || null));
    elements.compute.addEventListener("click", computeAll);
    elements.exportPresets.addEventListener("click", exportPresets);
    elements.stopRun.addEventListener("click", stopRun);
    elements.clearLog.addEventListener("click", () => {
        state.logs = [];
        renderLog();
    });
    window.addEventListener("beforeunload", () => {
        if (state.albedoUrl) URL.revokeObjectURL(state.albedoUrl);
    });

    renderResults("original", 0, 1, 2);
    renderLog();
    connectHelper();
}

if (typeof document !== "undefined") initializeNormalLoop();
