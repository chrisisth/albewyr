import { AnalysisError, applyThinkingVariant, compareModels, createAnalysisParser, createAnalysisSchema, createJpegDataUrl, createLmStudioClient, extractMessageContent, normalizedBaseUrl } from "./llm.js";
import { createDirectoryServices, normalMapRunIds } from "./store.js";
import { DEFAULT_PARAMETERS, OVERLAPS, PARAMETER_LIMITS, createNormalMapQueue, generateNormalMap, validateParameters } from "./normal-map.js";
import { downloadBytes, createGodotTextureZip, godotTextureTargets, fetchNormalMapPng, normalizeGodotMaps, normalizeGodotRoot, DEFAULT_GODOT_ROOT, GODOT_MAP_KINDS } from "./normal-map-export.js";
import { deleteCustomPreset, loadCustomPresets, loadHelperPresets, saveCustomPresets, serializeCustomPresets, STANDARD_PRESET, upsertCustomPreset } from "./normal-map-presets.js";
import { scanImages } from "./quality.js";
import { reviewImage } from "./ai-review.js";
import { containedImageBox, cropPixelRect, fullCropRect, isFullCrop, setCropEdge } from "./crop.js";
import { SEAMLESS_METHODS, applySeamless, createImage, wrapPad } from "./seamless.js";
import { deleteExportFromHistory, exportDownloadPath, listExportHistory, saveExportToHistory } from "./export-history.js";

(() => {
    "use strict";

    const SETTINGS_KEY = "textureCatalogSettings";
    const MAP_TYPES = ["albedo", "normal", "roughness", "height", "ao", "metallic", "emissive", "mask", "ui", "other", "unknown"];
    const TILEABLE_VALUES = ["yes", "no", "unknown"];
    const THINKING_VARIANTS = ["reasoning_effort_none", "chat_template_kwargs_false", "no_think_suffix"];
    const MAX_ANALYSIS_RETRIES = 7;
    const MAX_ANALYSIS_ATTEMPTS = MAX_ANALYSIS_RETRIES + 1;
    const THINKING_PROBE_VARIANTS = [
        { key: "baseline", label: "Baseline (auto)", thinkingVariant: "" },
        { key: "reasoning_effort_none", label: 'reasoning_effort: "none"', thinkingVariant: "reasoning_effort_none" },
        { key: "chat_template_kwargs_false", label: 'chat_template_kwargs: {"enable_thinking": false}', thinkingVariant: "chat_template_kwargs_false" },
        { key: "no_think_suffix", label: 'User text suffix: "/no_think"', thinkingVariant: "no_think_suffix" }
    ];
    const COLOR_SWATCHES = [
        ["black", 0, 0, 0], ["white", 255, 255, 255], ["gray", 128, 128, 128], ["silver", 192, 192, 192],
        ["red", 255, 0, 0], ["orange", 255, 165, 0], ["yellow", 255, 255, 0], ["olive", 128, 128, 0],
        ["green", 0, 128, 0], ["lime", 0, 255, 0], ["teal", 0, 128, 128], ["cyan", 0, 255, 255],
        ["blue", 0, 0, 255], ["navy", 0, 0, 128], ["purple", 128, 0, 128], ["magenta", 255, 0, 255],
        ["pink", 255, 192, 203], ["brown", 139, 69, 19], ["tan", 210, 180, 140], ["beige", 245, 245, 220],
        ["gold", 255, 215, 0], ["maroon", 128, 0, 0], ["cream", 255, 253, 208], ["slate gray", 112, 128, 144]
    ];
    const ANALYSIS_SCHEMA = createAnalysisSchema({ mapTypes: MAP_TYPES, tileableValues: TILEABLE_VALUES });
    const DEFAULT_PROMPT = `You are a cataloging assistant for a library of texture and sample images used in games, 3D work and websites. The entries are used later to search for and quickly find assets, so be accurate, specific and consistent.

Look at the image and fill these fields:

- description: 1-2 plain sentences. Say what the surface or asset looks like (material, pattern, condition, style) and what it is useful for. Mention unique features (a window, a crack, a logo) only briefly.
- category: exactly one of: wood, metal, stone, brick, concrete, ground, fabric, leather, plastic, glass, paper, foliage, water, sky, food, organic, sci-fi, fantasy, ui, pattern, decal, noise, other. Always use these English names, whatever the output language.
- tags: 5-12 lowercase search keywords, most useful first. Cover material, surface qualities (rough, smooth, weathered, cracked, glossy, damp), pattern or shape, visual style (photorealistic, stylized, hand-painted, pixel art, vector), setting or mood (medieval, industrial, urban, natural) and typical use (floor, wall, terrain, roof, skin, background). Add common synonyms. No duplicates, and don't repeat the color names.
- material: the main material in one or two words (e.g. "red brick"), or "unknown".
- map_type: albedo = ordinary color texture (the default for normal-looking images); normal = mostly blue/purple normal map; roughness, height, ao, metallic = grayscale utility maps; emissive = glowing parts on black; mask = black/white mask; ui = interface element or icon; other; unknown.
- tileable: "yes" only if the image is a flat, evenly lit surface or pattern with no perspective, vignette, light gradient or unique object, so that repeating it would look seamless. "no" if any of those are present (e.g. a wall photo with a window). "unknown" if you cannot tell.
- colors: 1-5 main colors as plain color names.

Rules:
- Describe only what is visible. Do not invent places, brands, scale or purpose that cannot be seen.
- A file name or folder may be given as a hint (suffixes like _n, _normal, _rough, _ao, _height, _albedo, _diffuse). Use it only if it matches the image.
- Be brief. Do not deliberate at length; answer directly with the JSON object only.
- Write description, tags, material and colors in {language}. The values of category, map_type and tileable always use the exact English words given above.`;
    const DEFAULTS = Object.freeze({
        serverUrl: "http://localhost:1234",
        model: "",
        systemPrompt: DEFAULT_PROMPT,
        outputLanguage: "English",
        concurrency: 1,
        maxImageSize: 1024,
        maxTokens: 4096,
        thinkingMode: "auto",
        verifiedThinkingVariant: "",
        verifiedThinkingModel: "",
        includeSubfolders: true,
        soapBubblesEnabled: true
    });
    const BUBBLE_COLORS = Object.freeze(["#B99AEF", "#E98BC1", "#F27D78", "#D8E96B", "#72DCC5", "#65C9E8"]);
    const KANIZSA_POSITIONS = ["0deg", "60deg", "120deg", "180deg", "240deg", "300deg"];
    const KANIZSA_DELAYS = ["-6s", "-46.8s", "-54s", "-94.8s", "-102s", "-142.8s"];
    const parseAnalysisContent = createAnalysisParser({ mapTypes: MAP_TYPES, tileableValues: TILEABLE_VALUES, cleanText, plainColorName });

    const elements = {
        serverUrl: document.getElementById("server-url"),
        testConnection: document.getElementById("test-connection"),
        connectionSettings: document.getElementById("connection-settings"),
        connectionSettingsSummary: document.getElementById("connection-settings-summary"),
        modelSelect: document.getElementById("model-select"),
        systemPrompt: document.getElementById("system-prompt"),
        resetPrompt: document.getElementById("reset-prompt"),
        outputLanguage: document.getElementById("output-language"),
        concurrency: document.getElementById("concurrency"),
        maxImageSize: document.getElementById("max-image-size"),
        maxTokens: document.getElementById("max-tokens"),
        thinkingMode: document.getElementById("thinking-mode"),
        thinkingHint: document.getElementById("thinking-hint"),
        probeThinking: document.getElementById("probe-thinking"),
        probeStatus: document.getElementById("probe-status"),
        probeResults: document.getElementById("probe-results"),
        probeResultsBody: document.getElementById("probe-results-body"),
        probeSelectionHint: document.getElementById("probe-selection-hint"),
        confirmThinkingVariant: document.getElementById("confirm-thinking-variant"),
        browserNotice: document.getElementById("browser-notice"),
        connectionMessage: document.getElementById("connection-message"),
        saveIndicator: document.getElementById("save-indicator"),
        includeSubfolders: document.getElementById("include-subfolders"),
        scanQuality: document.getElementById("scan-quality"),
        qualityFilter: document.getElementById("quality-filter"),
        normalFilter: document.getElementById("normal-filter"),
        aiQualityCheck: document.getElementById("ai-quality-check"),
        selectAllShown: document.getElementById("select-all-shown"),
        clearSelection: document.getElementById("clear-selection"),
        settingsPanel: document.getElementById("settings-panel"),
        detailQuality: document.getElementById("detail-quality"),
        deleteSelected: document.getElementById("delete-selected"),
        deleteDetail: document.getElementById("delete-detail"),
        deleteDialog: document.getElementById("delete-dialog"),
        deleteMessage: document.getElementById("delete-message"),
        deleteConfirm: document.getElementById("delete-confirm"),
        deleteCancel: document.getElementById("delete-cancel"),
        qualityScanStatus: document.getElementById("quality-scan-status"),
        moveSelectedRejected: document.getElementById("move-selected-rejected"),
        rejectionStatus: document.getElementById("rejection-status"),
        openFolder: document.getElementById("open-folder"),
        restoreFolder: document.getElementById("restore-folder"),
        folderName: document.getElementById("folder-name"),
        folderStatus: document.getElementById("folder-status"),
        itemCount: document.getElementById("item-count"),
        galleryEmpty: document.getElementById("gallery-empty"),
        galleryGrid: document.getElementById("gallery-grid"),
        analyzeSelected: document.getElementById("analyze-selected"),
        analyzeUnanalyzed: document.getElementById("analyze-unanalyzed"),
        reanalyzeAll: document.getElementById("reanalyze-all"),
        generateNormalSelected: document.getElementById("generate-normal-selected"),
        generateNormalAll: document.getElementById("generate-normal-all"),
        exportGodotTextures: document.getElementById("export-godot-textures"),
        normalExportStatus: document.getElementById("normal-export-status"),
        normalGenerationStatus: document.getElementById("normal-generation-status"),
        normalGenerationProgressTrack: document.getElementById("normal-generation-progress-track"),
        normalGenerationProgressFill: document.getElementById("normal-generation-progress-fill"),
        normalGenerationProgressLabel: document.getElementById("normal-generation-progress-label"),
        normalGenerationErrors: document.getElementById("normal-generation-errors"),
        jobToggle: document.getElementById("job-toggle"),
        jobStatus: document.getElementById("job-status"),
        progressTrack: document.getElementById("progress-track"),
        progressFill: document.getElementById("progress-fill"),
        progressLabel: document.getElementById("progress-label"),
        jobState: document.getElementById("job-state"),
        soapBubblesEnabled: document.getElementById("soap-bubbles-enabled"),
        activeActivity: document.getElementById("active-activity"),
        activeActivityLoader: document.getElementById("active-activity-loader"),
        activeActivityText: document.getElementById("active-activity-text"),
        completionBubbles: document.getElementById("completion-bubbles"),
        eventLogList: document.getElementById("event-log-list"),
        eventLogEmpty: document.getElementById("event-log-empty"),
        runSummary: document.getElementById("run-summary"),
        runSummaryEntries: document.getElementById("run-summary-entries"),
        logCount: document.getElementById("log-count"),
        showReasoning: document.getElementById("show-reasoning"),
        copyLog: document.getElementById("copy-log"),
        clearLog: document.getElementById("clear-log"),
        downloadLog: document.getElementById("download-log"),
        gallerySearch: document.getElementById("gallery-search"),
        statusFilter: document.getElementById("status-filter"),
        categoryFilter: document.getElementById("category-filter"),
        sortOrder: document.getElementById("sort-order"),
        exportCsv: document.getElementById("export-csv"),
        selectedCount: document.getElementById("selected-count"),
        workspaceLayout: document.querySelector(".workspace-layout"),
        workspaceDivider: document.getElementById("workspace-divider"),
        detailPanel: document.getElementById("detail-panel"),
        detailFilename: document.getElementById("detail-filename"),
        detailPreview: document.getElementById("detail-preview"),
        detailPreviewStatus: document.getElementById("detail-preview-status"),
        detailNormalPreviewFrame: document.getElementById("detail-normal-preview-frame"),
        detailNormalPreview: document.getElementById("detail-normal-preview"),
        detailNormalPreviewStatus: document.getElementById("detail-normal-preview-status"),
        detailSelect: document.getElementById("detail-select"),
        exportGodotDetail: document.getElementById("export-godot-detail"),
        godotOverviewAlbedo: document.getElementById("godot-overview-albedo"),
        godotOverviewRoot: document.getElementById("godot-overview-root"),
        godotDetailRoot: document.getElementById("godot-detail-root"),
        godotOverviewNormal: document.getElementById("godot-overview-normal"),
        godotOverviewHeight: document.getElementById("godot-overview-height"),
        godotOverviewAo: document.getElementById("godot-overview-ao"),
        godotDetailAlbedo: document.getElementById("godot-detail-albedo"),
        godotDetailNormal: document.getElementById("godot-detail-normal"),
        godotDetailHeight: document.getElementById("godot-detail-height"),
        godotDetailAo: document.getElementById("godot-detail-ao"),
        detailHeightPreviewFrame: document.getElementById("detail-height-preview-frame"),
        detailHeightPreview: document.getElementById("detail-height-preview"),
        detailAoPreviewFrame: document.getElementById("detail-ao-preview-frame"),
        detailAoPreview: document.getElementById("detail-ao-preview"),
        closeDetail: document.getElementById("close-detail"),
        cropOverlay: document.getElementById("crop-overlay"),
        cropBox: document.getElementById("crop-box"),
        cropToggle: document.getElementById("crop-toggle"),
        cropReset: document.getElementById("crop-reset"),
        cropGenerate: document.getElementById("crop-generate"),
        cropExport: document.getElementById("crop-export"),
        cropReplace: document.getElementById("crop-replace"),
        replaceDialog: document.getElementById("replace-dialog"),
        replaceMessage: document.getElementById("replace-message"),
        replaceCancel: document.getElementById("replace-cancel"),
        replaceConfirm: document.getElementById("replace-confirm"),
        cropStatus: document.getElementById("crop-status"),
        cropMaps: document.getElementById("crop-maps"),
        exportHistoryMenu: document.getElementById("export-history-menu"),
        viewerStack: document.getElementById("viewer-stack"),
        viewerSet: document.getElementById("viewer-set"),
        viewerMode: document.getElementById("viewer-mode"),
        viewerViewButtons: [...document.querySelectorAll(".viewer-view")],
        viewerSetButtons: [...document.querySelectorAll(".viewer-set")],
        exportHistoryList: document.getElementById("export-history-list"),
        exportHistoryStatus: document.getElementById("export-history-status"),
        copyPathHint: document.getElementById("copy-path-hint"),
        seamlessMethod: document.getElementById("seamless-method"),
        seamlessStone: document.getElementById("seamless-stone"),
        seamlessStoneField: document.getElementById("seamless-stone-field"),
        tileToggle: document.getElementById("tile-toggle"),
        tileSource: document.getElementById("tile-source"),
        tilePanel: document.getElementById("tile-panel"),
        tileView: document.getElementById("tile-view"),
        reanalyzeDetail: document.getElementById("reanalyze-detail"),
        normalOverlap: document.getElementById("normal-overlap"),
        normalContrast: document.getElementById("normal-contrast"),
        normalBrightness: document.getElementById("normal-brightness"),
        normalGrayscale: document.getElementById("normal-grayscale"),
        normalPreBlur: document.getElementById("normal-pre-blur"),
        normalStrength: document.getElementById("normal-strength"),
        normalBlur: document.getElementById("normal-blur"),
        normalDetail: document.getElementById("normal-detail"),
        renderNormalMap: document.getElementById("render-normal-map"),
        normalTuningStatus: document.getElementById("normal-tuning-status"),
        normalPresetSelect: document.getElementById("normal-preset-select"),
        batchPresetSelect: document.getElementById("batch-preset-select"),
        batchPresetValues: document.getElementById("batch-preset-values"),
        batchPresetSettings: document.getElementById("batch-preset-settings"),
        normalPresetName: document.getElementById("normal-preset-name"),
        saveNormalPreset: document.getElementById("save-normal-preset"),
        deleteNormalPreset: document.getElementById("delete-normal-preset"),
        exportNormalPresets: document.getElementById("export-normal-presets"),
        normalPresetStatus: document.getElementById("normal-preset-status"),
        detailDescription: document.getElementById("detail-description"),
        detailCategory: document.getElementById("detail-category"),
        detailMaterial: document.getElementById("detail-material"),
        detailUsefulnessScore: document.getElementById("detail-usefulness-score"),
        detailUsefulnessReason: document.getElementById("detail-usefulness-reason"),
        detailMapType: document.getElementById("detail-map-type"),
        detailTileable: document.getElementById("detail-tileable"),
        detailColors: document.getElementById("detail-colors"),
        detailTags: document.getElementById("detail-tags"),
        detailTagInput: document.getElementById("detail-tag-input"),
        addDetailTag: document.getElementById("add-detail-tag"),
        candidateReview: document.getElementById("candidate-review"),
        candidateReviewStatus: document.getElementById("candidate-review-status"),
        candidateReviewRows: document.getElementById("candidate-review-rows"),
        discardCandidate: document.getElementById("discard-candidate"),
        acceptCandidate: document.getElementById("accept-candidate"),
        editedIndicator: document.getElementById("edited-indicator"),
        saveDetail: document.getElementById("save-detail"),
        detailDebugEvents: document.getElementById("detail-debug-events"),
        detailDebugResponse: document.getElementById("detail-debug-response")
    };

    const NORMAL_PARAMETER_CONTROLS = {
        overlap: elements.normalOverlap,
        contrast: elements.normalContrast,
        brightness: elements.normalBrightness,
        grayscale: elements.normalGrayscale,
        pre_blur: elements.normalPreBlur,
        normal_strength: elements.normalStrength,
        normal_blur: elements.normalBlur,
        detail: elements.normalDetail
    };
    elements.normalOverlap.replaceChildren(...OVERLAPS.map((overlap) => new Option(overlap, overlap)));
    elements.normalOverlap.value = DEFAULT_PARAMETERS.overlap;
    for (const [key, [minimum, maximum]] of Object.entries(PARAMETER_LIMITS)) {
        const control = NORMAL_PARAMETER_CONTROLS[key];
        control.min = String(minimum);
        control.max = String(maximum);
        control.value = String(DEFAULT_PARAMETERS[key]);
    }
    let customNormalPresets = [];
    let helperNormalPresets = [];
    try {
        customNormalPresets = loadCustomPresets(window.localStorage);
    } catch (error) {
        elements.normalPresetStatus.textContent = "Browser storage is unavailable; custom presets cannot be loaded.";
        elements.normalPresetStatus.className = "normal-preset-status error";
    }
    let selectedNormalPresetId = STANDARD_PRESET.id;
    // The preset "Generate selected", "Generate all" and Start use.
    let batchNormalPresetId = STANDARD_PRESET.id;

    const workspaceResizer = {
        minLibraryWidth: 250,
        maxLibraryWidth: 560,
        minDetailWidth: 480,
        dividerWidth: 12,
        width: 360,
        dragging: null,
        narrowViewport: window.matchMedia("(max-width: 900px)"),

        apply(width) {
            const availableWidth = elements.workspaceLayout.clientWidth;
            const maxWidth = Math.max(this.minLibraryWidth, Math.min(this.maxLibraryWidth, availableWidth - this.minDetailWidth - this.dividerWidth - 16));
            this.width = Math.min(maxWidth, Math.max(this.minLibraryWidth, width));
            elements.workspaceLayout.style.setProperty("--library-column-width", `${this.width}px`);
            elements.workspaceDivider.setAttribute("aria-valuemin", String(this.minLibraryWidth));
            elements.workspaceDivider.setAttribute("aria-valuemax", String(maxWidth));
            elements.workspaceDivider.setAttribute("aria-valuenow", String(this.width));
            elements.workspaceDivider.setAttribute("aria-valuetext", `Library width ${this.width} pixels`);
        },

        sync() {
            const expanded = elements.workspaceLayout.classList.contains("with-detail") && !elements.detailPanel.hidden;
            const desktop = !this.narrowViewport.matches;
            const visible = expanded && desktop;
            elements.workspaceDivider.hidden = !visible;
            if (!desktop) {
                elements.workspaceLayout.style.removeProperty("--library-viewport-height");
                return;
            }
            if (expanded) this.apply(this.width);
            const top = elements.workspaceLayout.getBoundingClientRect().top;
            const height = Math.max(250, window.innerHeight - top);
            const currentHeight = Number.parseFloat(elements.workspaceLayout.style.getPropertyValue("--library-viewport-height"));
            if (!Number.isFinite(currentHeight) || Math.abs(currentHeight - height) > 1) {
                elements.workspaceLayout.style.setProperty("--library-viewport-height", `${height}px`);
            }
        },

        startDrag(event) {
            if (this.narrowViewport.matches || event.button !== 0) return;
            event.preventDefault();
            elements.workspaceDivider.focus({ preventScroll: true });
            this.dragging = { pointerId: event.pointerId, startX: event.clientX, startWidth: this.width };
            elements.workspaceDivider.classList.add("is-dragging");
            elements.workspaceLayout.classList.add("is-resizing");
            elements.workspaceDivider.setPointerCapture(event.pointerId);
        },

        moveDrag(event) {
            if (!this.dragging || event.pointerId !== this.dragging.pointerId) return;
            this.apply(this.dragging.startWidth + event.clientX - this.dragging.startX);
        },

        endDrag(event) {
            if (!this.dragging || event.pointerId !== this.dragging.pointerId) return;
            this.dragging = null;
            elements.workspaceDivider.classList.remove("is-dragging");
            elements.workspaceLayout.classList.remove("is-resizing");
            if (elements.workspaceDivider.hasPointerCapture(event.pointerId)) elements.workspaceDivider.releasePointerCapture(event.pointerId);
        },

        adjust(event) {
            const step = event.shiftKey ? 40 : 10;
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                this.apply(this.width + (event.key === "ArrowRight" ? step : -step));
            } else if (event.key === "Home") {
                event.preventDefault();
                this.apply(this.minLibraryWidth);
            } else if (event.key === "End") {
                event.preventDefault();
                this.apply(this.maxLibraryWidth);
            }
        }
    };

    window.addEventListener("resize", () => workspaceResizer.sync());
    elements.workspaceDivider.addEventListener("pointerdown", (event) => workspaceResizer.startDrag(event));
    elements.workspaceDivider.addEventListener("pointermove", (event) => workspaceResizer.moveDrag(event));
    elements.workspaceDivider.addEventListener("pointerup", (event) => workspaceResizer.endDrag(event));
    elements.workspaceDivider.addEventListener("pointercancel", (event) => workspaceResizer.endDrag(event));
    elements.workspaceDivider.addEventListener("keydown", (event) => workspaceResizer.adjust(event));
    if (window.ResizeObserver) {
        const layoutObserver = new ResizeObserver(() => workspaceResizer.sync());
        layoutObserver.observe(document.querySelector(".app-frame"));
    }

    const settingsStore = {
        read() {
            try {
                const stored = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || "{}");
                return normalizeSettings(stored);
            } catch (error) {
                return { ...DEFAULTS };
            }
        },
        write(settings) {
            try {
                window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
                elements.saveIndicator.textContent = "Settings saved in this browser";
                return true;
            } catch (error) {
                elements.saveIndicator.textContent = "Browser storage is unavailable; settings may not persist";
                return false;
            }
        }
    };

    function normalizeSettings(value) {
        const settings = value && typeof value === "object" ? value : {};
        const concurrency = Number.parseInt(settings.concurrency, 10);
        const maxImageSize = Number.parseInt(settings.maxImageSize, 10);
        const maxTokens = Number.parseInt(settings.maxTokens, 10);
        const model = typeof settings.model === "string" ? settings.model : DEFAULTS.model;
        const verifiedThinkingModel = typeof settings.verifiedThinkingModel === "string" ? settings.verifiedThinkingModel : "";
        return {
            serverUrl: typeof settings.serverUrl === "string" && settings.serverUrl.trim() ? settings.serverUrl.trim() : DEFAULTS.serverUrl,
            model,
            systemPrompt: typeof settings.systemPrompt === "string" ? settings.systemPrompt : DEFAULTS.systemPrompt,
            outputLanguage: typeof settings.outputLanguage === "string" && settings.outputLanguage.trim() ? settings.outputLanguage.trim() : DEFAULTS.outputLanguage,
            concurrency: Number.isFinite(concurrency) ? Math.min(4, Math.max(1, concurrency)) : DEFAULTS.concurrency,
            maxImageSize: Number.isFinite(maxImageSize) ? Math.min(4096, Math.max(256, maxImageSize)) : DEFAULTS.maxImageSize,
            maxTokens: Number.isFinite(maxTokens) ? Math.min(16384, Math.max(256, maxTokens)) : DEFAULTS.maxTokens,
            thinkingMode: settings.thinkingMode === "disable" ? "disable" : "auto",
            verifiedThinkingVariant: THINKING_VARIANTS.includes(settings.verifiedThinkingVariant) && verifiedThinkingModel === model ? settings.verifiedThinkingVariant : "",
            verifiedThinkingModel: verifiedThinkingModel === model ? verifiedThinkingModel : "",
            includeSubfolders: typeof settings.includeSubfolders === "boolean" ? settings.includeSubfolders : DEFAULTS.includeSubfolders,
            soapBubblesEnabled: typeof settings.soapBubblesEnabled === "boolean" ? settings.soapBubblesEnabled : DEFAULTS.soapBubblesEnabled
        };
    }

    function createKanizsaLoader(size = "compact") {
        const loader = document.createElement("span");
        loader.className = `kanizsa-loader kanizsa-loader-${size}`;
        loader.setAttribute("aria-hidden", "true");
        for (let index = 0; index < KANIZSA_POSITIONS.length; index += 1) {
            const ball = document.createElement("i");
            ball.style.setProperty("--p", KANIZSA_POSITIONS[index]);
            ball.style.setProperty("--dl", KANIZSA_DELAYS[index]);
            loader.append(ball);
        }
        return loader;
    }

    function setStatusContent(element, message, kind, baseClass, loaderSize = "compact") {
        element.replaceChildren();
        element.className = `${baseClass}${kind ? ` ${kind}` : ""}`;
        if (kind === "pending") {
            element.setAttribute("aria-busy", "true");
            const accessibleLabel = document.createElement("span");
            accessibleLabel.className = "visually-hidden";
            accessibleLabel.textContent = message;
            element.append(createKanizsaLoader(loaderSize), accessibleLabel);
        } else {
            element.removeAttribute("aria-busy");
            element.textContent = message;
        }
    }

    function setButtonBusy(button, busy, label) {
        if (busy) {
            if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent.trim();
            button.replaceChildren(createKanizsaLoader("button"));
            button.setAttribute("aria-label", label);
            button.setAttribute("aria-busy", "true");
            return;
        }
        button.textContent = button.dataset.idleLabel || button.textContent;
        button.removeAttribute("aria-label");
        button.removeAttribute("aria-busy");
    }

    elements.activeActivityLoader.replaceChildren(createKanizsaLoader("compact"));

    function setNotice(element, message, kind) {
        setStatusContent(element, message, kind, "notice", "compact");
        element.hidden = !message;
    }

    function renderModels(models, metadata, preferredModel) {
        const sorted = [...models].sort((a, b) => compareModels(a, b, metadata));
        const options = [new Option(sorted.length ? "Choose a model" : "No models returned by server", "")];

        for (const model of sorted) {
            const info = metadata.get(model.id) || {};
            const labels = [];
            if (info.type === "vlm") labels.push("vision");
            else if (info.type) labels.push(info.type);
            if (info.state) labels.push(info.state);
            options.push(new Option(labels.length ? `${model.id} · ${labels.join(", ")}` : model.id, model.id));
        }

        if (preferredModel && !sorted.some((model) => model.id === preferredModel)) {
            options.push(new Option(`${preferredModel} · saved, not returned by server`, preferredModel));
        }

        elements.modelSelect.replaceChildren(...options);
        elements.modelSelect.value = preferredModel || "";
        if (preferredModel && elements.modelSelect.value !== preferredModel) {
            elements.modelSelect.value = "";
        }
    }

    function describeConnectionFailure(error, baseUrl) {
        const detail = error instanceof Error ? error.message : String(error);
        if (/HTTP \d+/.test(detail)) {
            return `${detail} Check that LM Studio's server is running at ${baseUrl}.`;
        }
        return `Could not reach ${baseUrl}. This may be a network or browser CORS block. In LM Studio, enable “Enable CORS” in the server settings, confirm the server is running, and retry. Details: ${detail}`;
    }

    function syncConnectionSettingsPanel(initial = false) {
        // The saved model counts before the server has listed any, so a configured page starts collapsed.
        const missing = !elements.serverUrl.value.trim() || !(elements.modelSelect.value || app.settings.model);
        elements.connectionSettingsSummary.textContent = missing ? "Needs setup" : "Configured";
        if (missing) elements.connectionSettings.open = true;
        else if (initial) elements.connectionSettings.open = false;
    }


    const lmStudioClient = createLmStudioClient({
        normalizeRelativePath,
        createJpegDataUrl,
        parseAnalysisContent,
        analysisSchema: ANALYSIS_SCHEMA,
        thinkingVariants: THINKING_VARIANTS,
        defaultMaxTokens: DEFAULTS.maxTokens
    });

    function normalizeRelativePath(path) {
        return String(path).replace(/\\/g, "/").split("/").filter((part) => part && part !== ".").join("/");
    }


    function cleanText(value, maxLength) {
        return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLength) : "";
    }

    function plainColorName(value) {
        const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
        if (!match) return value;
        const digits = match[1].length === 3 ? [...match[1]].map((digit) => `${digit}${digit}`).join("") : match[1];
        const rgb = [0, 2, 4].map((offset) => Number.parseInt(digits.slice(offset, offset + 2), 16));
        return COLOR_SWATCHES.reduce((closest, swatch) => {
            const distance = (swatch[1] - rgb[0]) ** 2 + (swatch[2] - rgb[1]) ** 2 + (swatch[3] - rgb[2]) ** 2;
            return distance < closest.distance ? { name: swatch[0], distance } : closest;
        }, { name: "gray", distance: Infinity }).name;
    }

    const QUALITY_FLAG_LABELS = Object.freeze({
        unreadable: "Unreadable",
        tiny: "Tiny",
        blank: "Blank",
        solid: "Solid colour",
        duplicate: "Duplicate"
    });

    function qualityFlagsForItem(item) {
        return item && item.quality && Array.isArray(item.quality.flags)
            ? item.quality.flags.filter((flag) => typeof flag === "string")
            : [];
    }

    function matchesQualityFilter(item, filter) {
        if (filter === "all") return true;
        if (!item.quality) return filter === "unchecked";
        const flagged = qualityFlagsForItem(item).length > 0;
        return filter === "checked" || filter === (flagged ? "flagged" : "passed");
    }

    // An AI score only counts for the file it was given for.
    function validAiReview(item) {
        const ai = item && item.quality && item.quality.ai;
        return ai && ai.fileSize === item.fileSize && ai.lastModified === item.lastModified ? ai : null;
    }

    function matchesNormalFilter(item, filter) {
        if (filter === "all") return true;
        return item.supported && Boolean(validNormalMapForItem(item)) === (filter === "with");
    }

    function qualitySummary(item) {
        const quality = item.quality;
        if (!quality) return "Quality check: not checked yet.";
        const flags = qualityFlagsForItem(item).map((flag) => QUALITY_FLAG_LABELS[flag] || flag);
        const parts = [flags.length ? `flagged: ${flags.join(", ")}` : "passed"];
        if (quality.width && quality.height) parts.push(`${quality.width} × ${quality.height} px`);
        if (quality.duplicateOf) parts.push(`near-duplicate of ${quality.duplicateOf}`);
        else if (quality.duplicateGroup) parts.push("kept copy of a duplicate group");
        const ai = validAiReview(item);
        if (ai) parts.push(`AI score ${ai.score}/5: ${ai.reason}`);
        return `Quality check ${parts.join(" · ")}`;
    }

    function isWeakOrDuplicate(item) {
        const score = item && item.record && item.record.usefulnessScore;
        return qualityFlagsForItem(item).length > 0 || (Number.isInteger(score) && score <= 2);
    }


    function setFolderStatus(message, kind) {
        setStatusContent(elements.folderStatus, message, kind, "folder-status", "compact");
    }

    async function fileToBase64(file) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        return btoa(binary);
    }

    async function generateStandardNormalMap(item, request) {
        const sourceFile = await item.fileHandle.getFile();
        if (sourceFile.size !== item.fileSize || sourceFile.lastModified !== item.lastModified) {
            throw new Error("The source changed after the folder scan. Rescan the folder before generating its normal map.");
        }
        const generated = await generateNormalMap({
            filename: item.fileName,
            imageBase64: await fileToBase64(sourceFile),
            parameters: request.parameters || DEFAULT_PARAMETERS,
            runId: request.runId,
            jobId: request.jobId,
            roundNumber: 1,
            signal: request.signal
        });
        directoryCatalog.setNormalMap(item, {
            runId: generated.runId || request.runId,
            normalUrl: generated.normalUrl,
            heightUrl: generated.heightUrl,
            aoUrl: generated.aoUrl,
            generatedAt: generated.createdAt || new Date().toISOString(),
            parameters: generated.parameters,
            fileSize: sourceFile.size,
            lastModified: sourceFile.lastModified
        });
        directoryCatalog.scheduleSave(500);
        galleryView.updateItem(item);
        return generated;
    }

    function setQualityScanStatus(message, kind = "") {
        elements.qualityScanStatus.textContent = message;
        elements.qualityScanStatus.className = `quality-scan-status${kind ? ` ${kind}` : ""}`;
    }

    function setNormalTuningStatus(message, kind = "") {
        elements.normalTuningStatus.textContent = message;
        elements.normalTuningStatus.className = kind;
    }

    function setNormalPresetStatus(message, kind = "") {
        elements.normalPresetStatus.textContent = message;
        elements.normalPresetStatus.className = `normal-preset-status${kind ? ` ${kind}` : ""}`;
    }

    function setNormalExportStatus(message, kind = "") {
        elements.normalExportStatus.textContent = message;
        elements.normalExportStatus.className = `normal-export-status${kind ? ` ${kind}` : ""}`;
    }

    function setRejectionStatus(message, kind = "") {
        elements.rejectionStatus.textContent = message;
        elements.rejectionStatus.className = `rejection-status${kind ? ` ${kind}` : ""}`;
        elements.rejectionStatus.hidden = !message;
    }

    function setProbeStatus(message, kind = "") {
        setStatusContent(elements.probeStatus, message, kind, "probe-status", "compact");
    }

    const { directoryCatalog, directoryHandleStore } = createDirectoryServices({
        normalizeRelativePath,
        cleanText,
        plainColorName,
        mapTypes: MAP_TYPES,
        tileableValues: TILEABLE_VALUES,
        setFolderStatus
    });

    const galleryView = {
        observer: null,
        objectUrls: new Set(),
        selectedPath: "",
        openedPath: "",
        selectedPaths: new Set(),
        lastAnchorPath: "",
        visibleItems: [],
        renderTimer: null,

        scheduleRender() {
            window.clearTimeout(this.renderTimer);
            this.renderTimer = window.setTimeout(() => this.render(directoryCatalog.items), 100);
        },

        recordChanged() {
            this.refreshCategoryOptions(directoryCatalog.items);
            if (elements.gallerySearch.value.trim() || elements.statusFilter.value !== "all" || elements.categoryFilter.value !== "all" || ["status", "usefulness-asc"].includes(elements.sortOrder.value)) {
                this.scheduleRender();
            }
        },

        refreshCategoryOptions(items) {
            const selected = elements.categoryFilter.value || "all";
            const categories = [...new Set(items.map((item) => item.record.category).filter((category) => typeof category === "string" && category.trim()))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
            elements.categoryFilter.replaceChildren(new Option("All categories", "all"), ...categories.map((category) => new Option(category, category)));
            elements.categoryFilter.value = categories.includes(selected) ? selected : "all";
        },

        filteredItems(items) {
            const query = elements.gallerySearch.value.trim().toLocaleLowerCase();
            const status = elements.statusFilter.value || "all";
            const category = elements.categoryFilter.value || "all";
            const filtered = items.filter((item) => {
                const record = item.record;
                if (status === "weak" ? !isWeakOrDuplicate(item) : status === "edited" ? !record.edited : status !== "all" && item.status !== status) return false;
                if (category !== "all" && record.category !== category) return false;
                if (!matchesQualityFilter(item, elements.qualityFilter.value || "all")) return false;
                if (!matchesNormalFilter(item, elements.normalFilter.value || "all")) return false;
                if (!query) return true;
                const searchable = [item.path, item.fileName, record.description, (Array.isArray(record.tags) ? record.tags : []).join(" "), record.category, record.material].join(" ").toLocaleLowerCase();
                return searchable.includes(query);
            });
            const sortOrder = elements.sortOrder.value || "name-asc";
            return filtered.sort((a, b) => {
                if (sortOrder === "name-desc") return b.fileName.localeCompare(a.fileName, undefined, { sensitivity: "base" });
                if (sortOrder === "usefulness-asc") {
                    const scoreA = Number.isInteger(a.record.usefulnessScore) && a.record.usefulnessScore >= 1 && a.record.usefulnessScore <= 5 ? a.record.usefulnessScore : Infinity;
                    const scoreB = Number.isInteger(b.record.usefulnessScore) && b.record.usefulnessScore >= 1 && b.record.usefulnessScore <= 5 ? b.record.usefulnessScore : Infinity;
                    if (scoreA !== scoreB) return scoreA - scoreB;
                }
                if (sortOrder === "status") {
                    const order = ["running", "pending", "review", "error", "done", "unsupported"];
                    const stateDifference = order.indexOf(a.status) - order.indexOf(b.status);
                    if (stateDifference) return stateDifference;
                }
                return a.fileName.localeCompare(b.fileName, undefined, { sensitivity: "base" });
            });
        },

        render(items) {
            const inventoryPaths = new Set(items.map((item) => item.path));
            const availablePaths = new Set(items.filter((item) => item.supported).map((item) => item.path));
            for (const path of this.selectedPaths) {
                if (!availablePaths.has(path)) this.selectedPaths.delete(path);
            }
            if (!this.selectedPaths.has(this.selectedPath)) this.selectedPath = [...this.selectedPaths].at(-1) || "";
            if (!availablePaths.has(this.lastAnchorPath)) this.lastAnchorPath = "";
            if (detailPanel.currentPath && !inventoryPaths.has(detailPanel.currentPath)) detailPanel.close();
            this.refreshCategoryOptions(items);
            const visible = this.filteredItems(items);
            this.visibleItems = visible;
            if (this.observer) this.observer.disconnect();
            this.observer = null;
            for (const url of this.objectUrls) URL.revokeObjectURL(url);
            this.objectUrls.clear();
            elements.galleryGrid.replaceChildren();
            elements.galleryEmpty.querySelector("p").textContent = "Select a folder to see its image inventory.";
            elements.galleryEmpty.querySelector(".field-hint").textContent = "Supported images are previewed locally; known unsupported texture formats are shown as skipped.";
            elements.galleryEmpty.hidden = visible.length > 0;
            const supportedCount = items.filter((item) => item.supported).length;
            const skippedCount = items.length - supportedCount;
            elements.itemCount.textContent = `${visible.length} shown · ${items.length} total · ${supportedCount} supported · ${skippedCount} skipped`;

            if (!items.length) {
                elements.galleryEmpty.querySelector("p").textContent = "No supported or known unsupported image files were found.";
                elements.galleryEmpty.querySelector(".field-hint").textContent = "Archives and unrelated file formats are ignored.";
            } else if (!visible.length) {
                elements.galleryEmpty.querySelector("p").textContent = "No images match these search and filter settings.";
                elements.galleryEmpty.querySelector(".field-hint").textContent = "Clear the search or choose a broader filter to see more files.";
            } else if (!visible.some((item) => item.supported)) {
                elements.galleryEmpty.querySelector("p").textContent = "No browser-supported images were found.";
                elements.galleryEmpty.querySelector(".field-hint").textContent = "Known unsupported texture formats are listed as skipped; archives are not unpacked.";
            }

            if (typeof IntersectionObserver === "function") {
                this.observer = new IntersectionObserver((entries) => {
                    for (const entry of entries) {
                        if (entry.isIntersecting) {
                            this.observer.unobserve(entry.target);
                            this.loadThumbnail(entry.target);
                        }
                    }
                }, { rootMargin: "180px" });
            }

            for (const item of visible) {
                const tile = this.createTile(item);
                elements.galleryGrid.append(tile);
                if (item.supported) {
                    const preview = tile.querySelector(".tile-preview");
                    if (this.observer) this.observer.observe(preview);
                    else this.loadThumbnail(preview);
                }
            }
            this.updateSelections();
        },

        createTile(item) {
            const tile = document.createElement("div");
            tile.classList.toggle("is-opened", item.path === this.openedPath);
            tile.className = `asset-tile${item.supported ? "" : " unsupported"}`;
            if (item.status === "running") tile.classList.add("is-running");
            tile.dataset.path = item.path;
            tile.title = item.path;
            tile.classList.toggle("is-selected", this.selectedPaths.has(item.path));

            const detailAction = document.createElement("button");
            detailAction.type = "button";
            detailAction.className = "asset-tile-detail";
            detailAction.dataset.path = item.path;
            detailAction.disabled = !item.supported;
            detailAction.setAttribute("aria-label", `Open details for ${item.path}`);

            const preview = document.createElement("span");
            preview.className = "tile-preview";
            if (item.supported) {
                const sourcePane = document.createElement("span");
                sourcePane.className = "tile-preview-pane tile-preview-source";
                const image = document.createElement("img");
                image.className = "tile-image tile-source-image";
                image.alt = "";
                image.hidden = true;
                const message = document.createElement("span");
                message.className = "thumbnail-message";
                message.hidden = true;
                const sourceLabel = document.createElement("span");
                sourceLabel.className = "tile-preview-label";
                sourceLabel.textContent = "Source";
                sourcePane.append(image, message, sourceLabel);
                preview.append(sourcePane);
            } else {
                const message = document.createElement("span");
                message.className = "thumbnail-message unsupported-message";
                message.textContent = "Unsupported · skipped";
                preview.append(message);
            }

            const metadata = document.createElement("span");
            metadata.className = "tile-metadata";
            const filename = document.createElement("span");
            filename.className = "tile-filename";
            filename.textContent = item.fileName;
            filename.title = item.path;
            const parentPath = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
            if (parentPath) {
                const folder = document.createElement("span");
                folder.className = "tile-parent-path";
                folder.textContent = parentPath;
                folder.title = item.path;
                metadata.append(filename, folder);
            } else {
                metadata.append(filename);
            }
            const status = document.createElement("span");
            const effectiveStatus = effectiveTileStatus(item);
            status.className = `tile-status status-${effectiveStatus.status}`;
            status.textContent = effectiveStatus.label;
            metadata.append(status);
            const usefulnessScore = item.record.usefulnessScore;
            if (Number.isInteger(usefulnessScore) && usefulnessScore >= 1 && usefulnessScore <= 5) {
                const usefulness = document.createElement("span");
                usefulness.className = `tile-usefulness${usefulnessScore <= 2 ? " weak" : ""}`;
                usefulness.textContent = `Usefulness ${usefulnessScore}/5 · ${item.record.usefulnessReason || "Rated"}`;
                usefulness.title = usefulness.textContent;
                metadata.append(usefulness);
            }
            const quality = item.quality;
            if (quality) {
                const flags = qualityFlagsForItem(item);
                const qualityBadge = document.createElement("span");
                qualityBadge.className = `tile-quality${flags.length ? " has-quality-issues" : ""}`;
                qualityBadge.textContent = flags.length
                    ? flags.map((flag) => QUALITY_FLAG_LABELS[flag] || flag).join(" · ")
                    : quality.duplicateGroup ? "Duplicate group · kept" : "Quality checked";
                if (quality.width && quality.height) qualityBadge.title = `${quality.width} × ${quality.height}px`;
                if (quality.duplicateOf) qualityBadge.title = `Near-duplicate of ${quality.duplicateOf}`;
                metadata.append(qualityBadge);
            }
            const ai = validAiReview(item);
            if (ai) {
                const aiLine = document.createElement("span");
                aiLine.className = "tile-ai";
                aiLine.textContent = `AI ${ai.score}/5 · ${ai.reason}`;
                aiLine.title = aiLine.textContent;
                metadata.append(aiLine);
            }
            detailAction.append(preview, metadata);
            tile.append(detailAction);
            if (item.supported) {
                const selectionLabel = document.createElement("label");
                selectionLabel.className = "asset-tile-selection";
                const checkbox = document.createElement("input");
                checkbox.type = "checkbox";
                checkbox.className = "asset-tile-checkbox";
                checkbox.checked = this.selectedPaths.has(item.path);
                checkbox.setAttribute("aria-label", `Select ${item.path} for analysis`);
                checkbox.addEventListener("change", () => this.setItemSelected(item, checkbox.checked));
                const hiddenLabel = document.createElement("span");
                hiddenLabel.className = "visually-hidden";
                hiddenLabel.textContent = `Select ${item.path} for analysis`;
                selectionLabel.append(checkbox, hiddenLabel);
                tile.append(selectionLabel);
                detailAction.addEventListener("click", (event) => this.selectTile(item, event));
            }
            return tile;
        },

        setOpened(path, { scroll = false } = {}) {
            this.openedPath = path;
            for (const other of elements.galleryGrid.querySelectorAll(".asset-tile")) {
                other.classList.toggle("is-opened", other.dataset.path === path);
            }
            if (!scroll) return;
            const tile = [...elements.galleryGrid.children].find((candidate) => candidate.dataset.path === path);
            if (tile && tile.scrollIntoView) tile.scrollIntoView({ block: "start" });
        },

        updateSelections() {
            elements.detailSelect.checked = Boolean(detailPanel.currentPath) && this.selectedPaths.has(detailPanel.currentPath);
            for (const other of elements.galleryGrid.querySelectorAll(".asset-tile")) {
                const checkbox = other.querySelector(".asset-tile-checkbox");
                const selected = Boolean(checkbox && this.selectedPaths.has(other.dataset.path));
                other.classList.toggle("is-selected", selected);
                if (checkbox) checkbox.checked = selected;
            }
            const shown = this.visibleItems.filter((item) => item.supported);
            const shownSelected = shown.filter((item) => this.selectedPaths.has(item.path)).length;
            const hidden = this.selectedPaths.size - shownSelected;
            elements.selectedCount.textContent = `${this.selectedPaths.size} selected${hidden ? ` · ${hidden} not shown` : ""}`;
            elements.selectAllShown.disabled = !shown.length;
            elements.selectAllShown.checked = shown.length > 0 && shownSelected === shown.length;
            elements.selectAllShown.indeterminate = shownSelected > 0 && shownSelected < shown.length;
            elements.clearSelection.disabled = !this.selectedPaths.size;
            updateActionAvailability();
        },

        setShownSelected(selected) {
            for (const item of this.visibleItems) {
                if (!item.supported) continue;
                if (selected) this.selectedPaths.add(item.path);
                else this.selectedPaths.delete(item.path);
            }
            if (!this.selectedPaths.has(this.selectedPath)) this.selectedPath = [...this.selectedPaths].at(-1) || "";
            this.updateSelections();
        },

        clearSelection() {
            this.selectedPaths.clear();
            this.selectedPath = "";
            this.lastAnchorPath = "";
            this.updateSelections();
        },

        setItemSelected(item, selected) {
            if (!item.supported) return;
            if (selected) this.selectedPaths.add(item.path);
            else this.selectedPaths.delete(item.path);
            this.selectedPath = selected ? item.path : this.selectedPaths.has(this.selectedPath) ? this.selectedPath : [...this.selectedPaths].at(-1) || "";
            this.lastAnchorPath = item.path;
            this.updateSelections();
            setFolderStatus(`${this.selectedPaths.size} selected · ${item.path}`, "selected");
        },

        selectTile(item, event) {
            if (!detailPanel.confirmNavigation(item.path)) return;
            const hasSelectionModifier = event.shiftKey || event.ctrlKey || event.metaKey;
            if (hasSelectionModifier) {
                const useRange = event.shiftKey && this.lastAnchorPath;
                if (useRange) {
                    const anchor = this.visibleItems.findIndex((candidate) => candidate.path === this.lastAnchorPath);
                    const target = this.visibleItems.findIndex((candidate) => candidate.path === item.path);
                    if (!event.ctrlKey && !event.metaKey) this.selectedPaths.clear();
                    if (anchor >= 0 && target >= 0) {
                        for (let index = Math.min(anchor, target); index <= Math.max(anchor, target); index += 1) {
                            if (this.visibleItems[index].supported) this.selectedPaths.add(this.visibleItems[index].path);
                        }
                    } else {
                        this.selectedPaths.add(item.path);
                    }
                } else if (event.ctrlKey || event.metaKey) {
                    if (this.selectedPaths.has(item.path)) this.selectedPaths.delete(item.path);
                    else this.selectedPaths.add(item.path);
                } else {
                    this.selectedPaths.clear();
                    this.selectedPaths.add(item.path);
                }
                this.selectedPath = this.selectedPaths.has(item.path) ? item.path : [...this.selectedPaths].at(-1) || "";
                this.lastAnchorPath = item.path;
                this.updateSelections();
                setFolderStatus(`${this.selectedPaths.size} selected · ${item.path}`, "selected");
            }
            detailPanel.open(item, true);
        },

        focusCard(item) {
            const tile = [...elements.galleryGrid.children].find((candidate) => candidate.dataset.path === item.path);
            const detailAction = tile && tile.querySelector(".asset-tile-detail");
            if (!detailAction) return;
            detailAction.focus({ preventScroll: true });
            if (detailAction.scrollIntoView) detailAction.scrollIntoView({ block: "nearest" });
        },

        focusItem(item) {
            if (!item || !item.supported) return;
            if (!detailPanel.confirmNavigation(item.path)) return;
            const tile = [...elements.galleryGrid.children].find((candidate) => candidate.dataset.path === item.path);
            const detailAction = tile && tile.querySelector(".asset-tile-detail");
            if (detailAction) detailAction.focus();
            detailPanel.open(item, true);
        },

        updateItem(item) {
            const tile = [...elements.galleryGrid.children].find((candidate) => candidate.dataset.path === item.path);
            if (!tile) {
                // A new map can bring an image into the "With normal map" view.
                if (elements.normalFilter.value === "with" && validNormalMapForItem(item)) this.scheduleRender();
                return;
            }
            tile.classList.toggle("is-running", item.status === "running");
            const status = tile.querySelector(".tile-status");
            const effectiveStatus = effectiveTileStatus(item);
            status.className = `tile-status status-${effectiveStatus.status}`;
            status.textContent = effectiveStatus.label;
            this.updateSelections();
            if (detailPanel.currentPath === item.path) detailPanel.refresh(item);
        },

        async loadThumbnail(preview) {
            const item = directoryCatalog.items.find((candidate) => candidate.path === preview.parentElement.dataset.path);
            if (!item || !item.supported || preview.dataset.loading === "true") return;
            preview.dataset.loading = "true";
            const loadingMessage = preview.querySelector(".thumbnail-message");
            loadingMessage.replaceChildren(createKanizsaLoader("thumbnail"));
            const accessibleLabel = document.createElement("span");
            accessibleLabel.className = "visually-hidden";
            accessibleLabel.textContent = `Generating thumbnail preview for ${item.fileName}`;
            loadingMessage.append(accessibleLabel);
            loadingMessage.setAttribute("role", "status");
            loadingMessage.setAttribute("aria-live", "polite");
            loadingMessage.setAttribute("aria-busy", "true");
            loadingMessage.classList.remove("preview-unavailable");
            loadingMessage.hidden = false;
            let bitmap;
            try {
                const file = await item.fileHandle.getFile();
                bitmap = await createImageBitmap(file);
                const scale = Math.min(1, 260 / Math.max(bitmap.width, bitmap.height));
                const canvas = document.createElement("canvas");
                canvas.width = Math.max(1, Math.round(bitmap.width * scale));
                canvas.height = Math.max(1, Math.round(bitmap.height * scale));
                const context = canvas.getContext("2d");
                if (!context) throw new Error("Canvas rendering is unavailable.");
                context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.78));
                if (!blob) throw new Error("The browser could not create a thumbnail.");
                const url = URL.createObjectURL(blob);
                this.objectUrls.add(url);
                if (!preview.isConnected) {
                    URL.revokeObjectURL(url);
                    this.objectUrls.delete(url);
                    return;
                }
                const image = preview.querySelector(".tile-source-image");
                const message = preview.querySelector(".thumbnail-message");
                image.src = url;
                image.hidden = false;
                message.removeAttribute("aria-busy");
                message.hidden = true;
            } catch (error) {
                item.previewError = error.message;
                directoryCatalog.markError(item);
                const tile = preview.parentElement;
                tile.classList.add("decode-error");
                const status = tile.querySelector(".tile-status");
                status.className = "tile-status status-error";
                status.textContent = "Preview error";
                const message = preview.querySelector(".thumbnail-message");
                message.removeAttribute("aria-busy");
                message.replaceChildren();
                message.classList.add("preview-unavailable");
                message.textContent = "Preview unavailable";
                message.hidden = false;
                setFolderStatus(`Could not decode ${item.path}; it remains listed and the source file was not changed.`, "warning");
                this.recordChanged();
            } finally {
                if (bitmap) bitmap.close();
                preview.dataset.loading = "false";
            }
        }
    };

    // Export history: every Godot ZIP is also kept by the local helper, outside textures/ and git-ignored.
    function helperUrl(path) {
        return new URL(path, window.location.href);
    }

    function setExportHistoryStatus(message, kind = "") {
        elements.exportHistoryStatus.textContent = message;
        elements.exportHistoryStatus.className = `field-hint${kind ? ` ${kind}` : ""}`;
        elements.exportHistoryStatus.hidden = !message;
    }

    // A ZIP that could not be kept is reported where the user looks: the status line and the history menu.
    function reportExportFailure(error) {
        const message = `The ZIP was downloaded, but it is not in the export history. ${error.message || error}`;
        setExportHistoryStatus(message, "error");
        setFolderStatus(message, "warning");
        elements.exportHistoryMenu.open = true;
    }

    async function keepExport(bytes, filename) {
        try {
            await saveExportToHistory(bytes, filename, { baseUrl: window.location.href });
        } catch (error) {
            reportExportFailure(error);
            return;
        }
        await refreshExportHistory();
        setExportHistoryStatus(`Kept ${filename} in the export history.`, "success");
    }

    async function refreshExportHistory() {
        elements.exportHistoryList.replaceChildren();
        try {
            const entries = await listExportHistory({ baseUrl: window.location.href });
            setExportHistoryStatus(entries.length ? `${entries.length} kept export(s), newest first.` : "No exports kept yet. Each Export to Zip and Export crop ZIP is kept here.");
            for (const entry of entries) elements.exportHistoryList.append(exportHistoryRow(entry));
        } catch (error) {
            setExportHistoryStatus(error.message || String(error), "warning");
        }
    }

    function exportHistoryRow(entry) {
        const row = document.createElement("li");
        const name = document.createElement("span");
        name.className = "export-history-name";
        name.textContent = entry.name;
        const date = document.createElement("time");
        date.dateTime = entry.createdAt;
        date.textContent = new Date(entry.createdAt).toLocaleString();
        const download = document.createElement("a");
        download.className = "button";
        download.href = helperUrl(exportDownloadPath(entry.id)).href;
        download.download = entry.name;
        download.textContent = "Download";
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "button danger";
        remove.textContent = "Delete";
        remove.addEventListener("click", () => void deleteExport(entry));
        row.append(name, date, download, remove);
        return row;
    }

    async function deleteExport(entry) {
        if (window.confirm && !window.confirm(`Delete the export ${entry.name}? The ZIP is removed from disk for good.`)) return;
        const job = startJobBubble("Export delete");
        try {
            await deleteExportFromHistory(entry.id, { baseUrl: window.location.href });
        } catch (error) {
            job.end(`Export delete failed: ${error.message || error}`, "Export delete failed");
            setExportHistoryStatus(`Could not delete ${entry.name}: ${error.message || error}`, "error");
            return;
        }
        job.end(`Export deleted · ${entry.name}`, "Export deleted");
        await refreshExportHistory();
    }

    elements.exportHistoryMenu.addEventListener("toggle", () => {
        if (elements.exportHistoryMenu.open) void refreshExportHistory();
    });

    // Crop, seamless processing and maps. The processed result and its maps live in memory only, until they are exported.
    // The helper run is removed as soon as its maps have been read, so nothing stays on disk without an export.
    async function cancelHelperJob(jobId) {
        try {
            await fetch(helperUrl("/api/cancel"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ jobId })
            });
        } catch (error) {
            console.warn("The job could not be cancelled on the helper.", error);
        }
    }

    async function storeReplacementMaps(payload) {
        const response = await fetch(helperUrl("/api/store-maps"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || `the local helper returned HTTP ${response.status}`);
        return body;
    }

    async function deleteHelperRuns(runIds) {
        try {
            await fetch(helperUrl("/api/delete-runs"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ runIds })
            });
        } catch (error) {
            console.warn("Generated maps could not be removed from the helper.", error);
        }
    }

    // Replacing keeps the file name and format. PNG is written as it is; JPEG and WebP are encoded again from the result.
    const REPLACE_MIME_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

    function replacementMimeType(fileName) {
        return REPLACE_MIME_TYPES[String(fileName).split(".").pop().toLowerCase()] || "";
    }

    async function encodeReplacement(pngBytes, mimeType) {
        if (mimeType === "image/png") return pngBytes;
        const bitmap = await createImageBitmap(new Blob([pngBytes], { type: "image/png" }));
        try {
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
            canvas.getContext("2d").drawImage(bitmap, 0, 0);
            const blob = await canvas.convertToBlob({ type: mimeType, quality: 0.95 });
            if (blob.type !== mimeType) throw new Error(`This browser cannot write ${mimeType}.`);
            return new Uint8Array(await blob.arrayBuffer());
        } finally {
            bitmap.close();
        }
    }

    // Two separate confirmations: the first one opens the second step, which then resolves the question.
    let replacementResolve = null;
    let replacementStep = 0;
    let replacementItem = null;

    function showReplacementStep() {
        const name = replacementItem.fileName;
        const steps = [
            `Replace ${name} with the processed result? The image file and its normal, height and AO maps are overwritten, and the old maps are removed.`,
            `Really replace ${name}? This overwrites the file for good. It does not go to the recycle bin, and the new size can differ from the original.`
        ];
        elements.replaceMessage.textContent = steps[replacementStep];
        elements.replaceConfirm.textContent = replacementStep === 0 ? "Continue" : "Yes, replace";
        elements.replaceDialog.showModal();
    }

    function askReplacement(item) {
        return new Promise((resolve) => {
            replacementResolve = resolve;
            replacementStep = 0;
            replacementItem = item;
            showReplacementStep();
        });
    }

    function answerReplacement(accepted) {
        const resolve = replacementResolve;
        if (!resolve) return;
        if (accepted && replacementStep === 0) {
            replacementStep = 1;
            showReplacementStep();
            return;
        }
        replacementResolve = null;
        replacementItem = null;
        elements.replaceDialog.close();
        resolve(accepted);
    }

    function cropFilename(fileName) {
        return `${fileName.replace(/\.[^.]*$/, "")}_crop.png`;
    }

    // RGBA pixels of the crop frame, or of the whole image when no crop is set.
    async function readRegionPixels(file, rect) {
        const bitmap = await createImageBitmap(file);
        try {
            const pixels = rect ? cropPixelRect(rect, bitmap.width, bitmap.height) : { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
            const canvas = new OffscreenCanvas(pixels.width, pixels.height);
            const context = canvas.getContext("2d");
            context.drawImage(bitmap, pixels.x, pixels.y, pixels.width, pixels.height, 0, 0, pixels.width, pixels.height);
            const data = context.getImageData(0, 0, pixels.width, pixels.height);
            return { pixels, image: createImage(pixels.width, pixels.height, data.data) };
        } finally {
            bitmap.close();
        }
    }

    async function imageToPng(image) {
        const canvas = new OffscreenCanvas(image.width, image.height);
        canvas.getContext("2d").putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
        const blob = await canvas.convertToBlob({ type: "image/png" });
        return new Uint8Array(await blob.arrayBuffer());
    }

    // The helper maps are made from the image with its wrapped border; this keeps only the centre again.
    async function cropCenterPng(url, pad, width, height) {
        const response = await fetch(new URL(url, window.location.href));
        if (!response.ok) throw new Error(`A generated map could not be read (HTTP ${response.status}).`);
        const bitmap = await createImageBitmap(await response.blob());
        try {
            const scaleX = bitmap.width / (width + 2 * pad);
            const scaleY = bitmap.height / (height + 2 * pad);
            const canvas = new OffscreenCanvas(width, height);
            canvas.getContext("2d").drawImage(bitmap, pad * scaleX, pad * scaleY, width * scaleX, height * scaleY, 0, 0, width, height);
            const blob = await canvas.convertToBlob({ type: "image/png" });
            return new Uint8Array(await blob.arrayBuffer());
        } finally {
            bitmap.close();
        }
    }

    function pngObjectUrl(bytes) {
        return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    }

    // What the preview shows: one image (Texture, Normal, Height or AO), or up to four side by side.
    // The set is the catalog image or the crop result. The choice is kept while images change.
    const viewer = {
        view: "texture",
        set: "catalog",
        mode: "single",
        available(view) {
            if (view === "texture") return true;
            if (this.set === "result") return Boolean(cropController.maps);
            const frame = { normal: elements.detailNormalPreviewFrame, height: elements.detailHeightPreviewFrame, ao: elements.detailAoPreviewFrame }[view];
            return Boolean(frame) && !frame.hidden;
        },
        apply() {
            const hasResult = Boolean(cropController.maps);
            if (this.set === "result" && !hasResult) this.set = "catalog";
            if (!this.available(this.view)) this.view = "texture";
            elements.viewerSet.hidden = !hasResult;
            elements.viewerStack.hidden = this.set === "result";
            elements.cropMaps.hidden = this.set !== "result" || !hasResult;
            for (const container of [elements.viewerStack, elements.cropMaps]) {
                container.dataset.mode = this.mode;
                container.dataset.view = this.view;
            }
            for (const button of elements.viewerViewButtons) {
                button.disabled = !this.available(button.dataset.view);
                button.setAttribute("aria-pressed", String(button.dataset.view === this.view));
            }
            for (const button of elements.viewerSetButtons) button.setAttribute("aria-pressed", String(button.dataset.set === this.set));
            elements.viewerMode.setAttribute("aria-pressed", String(this.mode === "side"));
            cropController.syncOverlay();
            cropController.fitTileView();
        }
    };

    const cropController = {
        item: null,
        rect: fullCropRect(),
        overlayShown: false,
        maps: null,
        mapsRendered: null,
        generation: null,
        pendingRunId: "",
        dragEdge: "",
        tileShown: false,
        tileUrl: "",
        tileRequest: 0,
        replacing: false,

        reset(item) {
            this.discard();
            this.item = item || null;
            this.rect = fullCropRect();
            this.overlayShown = false;
            this.tileShown = false;
            this.releaseTile();
            this.render();
        },

        releaseTile() {
            if (this.tileUrl) URL.revokeObjectURL(this.tileUrl);
            this.tileUrl = "";
        },

        discardMaps() {
            if (!this.maps) return;
            for (const key of ["albedoUrl", "normalUrl", "heightUrl", "aoUrl"]) URL.revokeObjectURL(this.maps[key]);
            this.maps = null;
        },

        // A generation that is still running is cancelled on the helper. Its run is removed in generate().
        discard() {
            if (this.generation) {
                this.generation.discarded = true;
                void cancelHelperJob(this.generation.jobId);
                this.generation = null;
                this.pendingRunId = "";
            }
            this.discardMaps();
        },

        setStatus(message, kind = "") {
            elements.cropStatus.textContent = message;
            elements.cropStatus.className = `field-hint${kind ? ` ${kind}` : ""}`;
            elements.cropStatus.hidden = !message;
        },

        toggle() {
            this.overlayShown = !this.overlayShown;
            this.render();
        },

        resetRect() {
            this.rect = fullCropRect();
            this.discardMaps();
            this.setStatus("");
            this.render();
        },

        setRect(next) {
            const current = this.rect;
            if (next.x0 === current.x0 && next.y0 === current.y0 && next.x1 === current.x1 && next.y1 === current.y1) return;
            this.rect = next;
            this.discardMaps();
            this.setStatus("");
            this.render();
        },

        dragTo(event) {
            if (!this.dragEdge) return;
            const box = elements.cropOverlay.getBoundingClientRect();
            const horizontal = this.dragEdge === "left" || this.dragEdge === "right";
            const value = horizontal ? (event.clientX - box.left) / box.width : (event.clientY - box.top) / box.height;
            this.setRect(setCropEdge(this.rect, this.dragEdge, value));
        },

        async generate() {
            const item = this.item;
            if (!item || !item.supported || this.generation || this.replacing) return;
            this.discardMaps();
            const runId = crypto.randomUUID();
            const jobId = crypto.randomUUID();
            const token = { jobId, discarded: false };
            const method = elements.seamlessMethod.value;
            const methodLabel = SEAMLESS_METHODS.find((entry) => entry.id === method).label;
            this.generation = token;
            this.pendingRunId = runId;
            const job = startJobBubble("Crop maps");
            this.setStatus(`${methodLabel}: processing and generating maps…`, "pending");
            this.render();
            const stale = () => token.discarded || this.item !== item;
            try {
                const file = await item.fileHandle.getFile();
                if (file.size !== item.fileSize || file.lastModified !== item.lastModified) {
                    throw new Error("The source changed after the folder scan. Rescan the folder before processing it.");
                }
                const { image } = await readRegionPixels(file, isFullCrop(this.rect) ? null : this.rect);
                const stone = Number(elements.seamlessStone.value) || 20;
                const processed = applySeamless(image, method, { seed: 1, stoneDiameter: stone });
                if (stale()) throw new DOMException("The crop was discarded.", "AbortError");
                const albedoBytes = await imageToPng(processed);
                const pad = Math.round(Math.min(processed.width, processed.height) / 4);
                const padded = await imageToPng(wrapPad(processed, pad));
                const { parameters } = readNormalParameters(item);
                const generated = await generateNormalMap({
                    filename: cropFilename(item.fileName),
                    imageBase64: await fileToBase64(new Blob([padded], { type: "image/png" })),
                    parameters,
                    runId,
                    jobId,
                    roundNumber: 1
                });
                if (stale()) throw new DOMException("The crop was discarded.", "AbortError");
                const [normalBytes, heightBytes, aoBytes] = await Promise.all([generated.normalUrl, generated.heightUrl, generated.aoUrl]
                    .map((url) => cropCenterPng(url, pad, processed.width, processed.height)));
                if (stale()) throw new DOMException("The crop was discarded.", "AbortError");
                this.maps = {
                    albedoBytes,
                    albedoUrl: pngObjectUrl(albedoBytes),
                    normalBytes,
                    normalUrl: pngObjectUrl(normalBytes),
                    heightBytes,
                    heightUrl: pngObjectUrl(heightBytes),
                    aoBytes,
                    aoUrl: pngObjectUrl(aoBytes),
                    width: processed.width,
                    height: processed.height
                };
                this.setStatus(`${methodLabel} · ${processed.width} × ${processed.height} px. Nothing is kept until you export.`, "success");
                job.end(`Crop maps done · ${processed.width} × ${processed.height} px`, "Crop maps done");
                // Jump straight to the result, so the effect of the method is visible at once.
                viewer.set = "result";
                elements.tileSource.value = "result";
            } catch (error) {
                if (error && error.name === "AbortError") {
                    job.end("Stopped · crop discarded", "Crop maps stopped");
                    return;
                }
                job.end(`Crop maps failed: ${error.message || error}`, "Crop maps failed");
                this.setStatus(`Processing failed: ${error.message || error}`, "error");
            } finally {
                void deleteHelperRuns([runId]);
                if (this.generation === token) {
                    this.generation = null;
                    this.pendingRunId = "";
                }
                this.render();
            }
        },

        async exportZip(button) {
            const item = this.item;
            const maps = this.maps;
            if (!item || !maps || app.exportingNormalMaps) return;
            const cropItem = { fileName: cropFilename(item.fileName), record: item.record };
            app.exportingNormalMaps = true;
            const job = startJobBubble("Crop ZIP export");
            setButtonBusy(button, true, "Preparing crop ZIP");
            updateActionAvailability();
            try {
                const [target] = godotTextureTargets([cropItem], { root: currentGodotRoot() });
                const bytes = await createGodotTextureZip([{
                    ...cropItem,
                    normalBytes: maps.normalBytes,
                    heightBytes: maps.heightBytes,
                    aoBytes: maps.aoBytes,
                    readAlbedo: async () => maps.albedoBytes
                }], { maps: currentGodotMapChoices(), root: currentGodotRoot() });
                const filename = `${target.base}_crop.zip`;
                downloadBytes(bytes, filename, "application/zip");
                void keepExport(bytes, filename);
                this.setStatus(`Downloaded ${filename}.`, "success");
                job.end(`Crop ZIP export done · ${filename}`, "Crop ZIP export done");
            } catch (error) {
                job.end(`Crop ZIP export failed: ${error.message || error}`, "Crop ZIP export failed");
                this.setStatus(`Could not export: ${error.message || error}`, "error");
            } finally {
                app.exportingNormalMaps = false;
                setButtonBusy(button, false);
                updateActionAvailability();
                this.render();
            }
        },

        // Replace original: the image file and its maps become the processed result. Only after two confirmations.
        async replaceOriginal() {
            const item = this.item;
            const maps = this.maps;
            const mimeType = item ? replacementMimeType(item.fileName) : "";
            if (!item || !item.supported || !maps || !mimeType || this.generation || this.replacing || app.exportingNormalMaps) return;
            if (!(await askReplacement(item))) return;
            if (this.item !== item || this.maps !== maps) return;
            this.replacing = true;
            this.setStatus(`Replacing ${item.fileName}…`, "pending");
            const job = startJobBubble("Replace original");
            this.render();
            let runId = "";
            let fileWritten = false;
            try {
                const file = await item.fileHandle.getFile();
                if (file.size !== item.fileSize || file.lastModified !== item.lastModified) {
                    throw new Error("The source changed after the folder scan. Rescan the folder before replacing it.");
                }
                const bytes = await encodeReplacement(maps.albedoBytes, mimeType);
                const { parameters } = readNormalParameters(item);
                runId = crypto.randomUUID();
                // The maps are stored on the helper first. If that fails, the image file has not been touched.
                const stored = await storeReplacementMaps({
                    runId,
                    filename: item.fileName,
                    parameters,
                    normal: await fileToBase64(new Blob([maps.normalBytes], { type: "image/png" })),
                    height: await fileToBase64(new Blob([maps.heightBytes], { type: "image/png" })),
                    ao: await fileToBase64(new Blob([maps.aoBytes], { type: "image/png" }))
                });
                if (this.item !== item || this.maps !== maps) throw new Error("The selected image changed while the maps were stored.");
                // A writable only replaces the file on close, so a failed write leaves the original as it was.
                const writable = await item.fileHandle.createWritable();
                try {
                    await writable.write(bytes);
                    await writable.close();
                } catch (error) {
                    if (typeof writable.abort === "function") await writable.abort().catch(() => {});
                    throw error;
                }
                fileWritten = true;
                const written = await item.fileHandle.getFile();
                const oldRunIds = normalMapRunIds(item.record).filter((id) => id !== stored.runId);
                item.fileSize = written.size;
                item.lastModified = written.lastModified;
                item.record.fileSize = written.size;
                item.record.lastModified = written.lastModified;
                directoryCatalog.setNormalMap(item, {
                    runId: stored.runId,
                    normalUrl: stored.normalUrl,
                    heightUrl: stored.heightUrl,
                    aoUrl: stored.aoUrl,
                    generatedAt: stored.createdAt,
                    parameters: stored.parameters,
                    fileSize: written.size,
                    lastModified: written.lastModified
                });
                item.record.normalMapRuns = [stored.runId];
                await directoryCatalog.saveNow();
                const mapError = await deleteNormalMaps(oldRunIds);
                this.reset(item);
                viewer.set = "catalog";
                galleryView.render(directoryCatalog.items);
                detailPanel.loadPreview(item);
                detailPanel.loadDerivedPreviews(item);
                detailPanel.loadNormalPreview(item);
                this.setStatus(
                    mapError
                        ? `${item.fileName} was replaced. Its old maps could not be removed: ${mapError}`
                        : `${item.fileName} was replaced with the processed result, and its maps were replaced too.`,
                    mapError ? "error" : "success"
                );
                job.end(`Replace original done · ${item.fileName}`, "Replace original done");
            } catch (error) {
                if (!fileWritten && runId) void deleteHelperRuns([runId]);
                const reason = error.message || error;
                const message = fileWritten
                    ? `The image file was replaced, but its maps could not be recorded: ${reason}`
                    : `Nothing was replaced, the original is unchanged. ${reason}`;
                job.end(`Replace original failed: ${reason}`, "Replace original failed");
                this.setStatus(message, "error");
            } finally {
                this.replacing = false;
                this.render();
            }
        },

        // Tile check: the chosen image repeated 3 by 3, so the seams show in the middle tile.
        async updateTile() {
            const item = this.item;
            const visible = this.tileShown && Boolean(item && item.supported);
            elements.tileToggle.textContent = this.tileShown ? "Hide tile check" : "Tile check 3×3";
            elements.tileToggle.setAttribute("aria-pressed", String(this.tileShown));
            elements.tileToggle.disabled = !(item && item.supported);
            const resultOption = elements.tileSource.querySelector('option[value="result"]');
            if (resultOption) resultOption.disabled = !this.maps;
            if (!this.maps && elements.tileSource.value === "result") elements.tileSource.value = "source";
            if (!visible) {
                this.releaseTile();
                elements.tileView.style.backgroundImage = "";
                elements.tileView.hidden = true;
                elements.tilePanel.hidden = true;
                return;
            }
            elements.tilePanel.hidden = false;
            elements.tileView.hidden = false;
            const request = ++this.tileRequest;
            let url;
            let width;
            let height;
            if (elements.tileSource.value === "result" && this.maps) {
                url = this.maps.albedoUrl;
                width = this.maps.width;
                height = this.maps.height;
            } else {
                const file = await item.fileHandle.getFile();
                const bitmap = await createImageBitmap(file);
                width = bitmap.width;
                height = bitmap.height;
                bitmap.close();
                this.releaseTile();
                this.tileUrl = URL.createObjectURL(file);
                url = this.tileUrl;
            }
            if (request !== this.tileRequest) return;
            elements.tileView.style.aspectRatio = `${width} / ${height}`;
            elements.tileView.style.setProperty("--tile-ratio", `${width / height}`);
            elements.tileView.style.setProperty("--tile-ratio", `${width / height}`);
            this.fitTileView(false);
            elements.tileView.style.backgroundImage = `url("${url}")`;
        },

        fitTileView(withFrame = true) {
            const view = elements.tileView;
            if (!view) return;
            if (!view.hidden) {
                const top = view.getBoundingClientRect().top;
                view.style.setProperty("--tile-max-h", `${Math.max(60, Math.floor(window.innerHeight - top - 16))}px`);
            }
            // The frame is set on layout changes only, so opening or closing the tile check does not move anything below it.
            if (!withFrame) return;
            const column = elements.detailPreview.closest(".detail-preview-column");
            if (!column || !window.matchMedia("(min-width: 901px)").matches) return;
            // The frame height is the same with the tile check open or closed, so the buttons below do not move.
            // Measured from the top of the page below the viewer buttons, so scrolling does not change the size.
            // The tile check fits the window when the page is scrolled to the top.
            const controls = column.querySelector(".viewer-controls");
            const documentTop = controls.getBoundingClientRect().bottom + window.scrollY + 8;
            const room = Math.max(60, Math.floor(window.innerHeight - documentTop - 16));
            const image = elements.detailPreview;
            const ratio = view.hidden
                ? (image.naturalWidth && image.naturalHeight ? image.naturalWidth / image.naturalHeight : 1)
                : Number(view.style.getPropertyValue("--tile-ratio")) || 1;
            // Side by side with the tile check, the tile sits beside the images; otherwise it takes the image's place.
            const width = viewer.mode === "side" ? (column.clientWidth - 8) / 2 : column.clientWidth;
            const frame = Math.max(120, Math.min(Math.floor(width / ratio), room - 24));
            column.style.setProperty("--frame-h", `${frame}px`);
        },

        syncOverlay() {
            const image = elements.detailPreview;
            const overlay = elements.cropOverlay;
            const frame = image.parentElement;
            // The crop frame belongs to the source texture, so it is only drawn where that texture is shown.
            const textureShown = viewer.set === "catalog" && (viewer.mode === "side" || viewer.view === "texture");
            if (!this.overlayShown || !textureShown || !this.item || !image.naturalWidth || !image.getAttribute("src")) {
                overlay.hidden = true;
                return;
            }
            const frameRect = frame.getBoundingClientRect();
            const imageRect = image.getBoundingClientRect();
            const box = containedImageBox(imageRect.width, imageRect.height, image.naturalWidth, image.naturalHeight);
            overlay.hidden = false;
            overlay.style.left = `${imageRect.left - frameRect.left - frame.clientLeft + box.left}px`;
            overlay.style.top = `${imageRect.top - frameRect.top - frame.clientTop + box.top}px`;
            overlay.style.width = `${box.width}px`;
            overlay.style.height = `${box.height}px`;
        },

        renderMaps() {
            if (this.mapsRendered === this.maps) return;
            this.mapsRendered = this.maps;
            elements.cropMaps.replaceChildren();
            elements.cropMaps.hidden = !this.maps;
            if (!this.maps) return;
            const entries = [
                ["texture", "Processed texture", this.maps.albedoUrl],
                ["normal", "Normal map", this.maps.normalUrl],
                ["height", "Height map", this.maps.heightUrl],
                ["ao", "Ambient occlusion", this.maps.aoUrl]
            ];
            for (const [view, label, source] of entries) {
                const block = document.createElement("div");
                block.className = "detail-preview-block";
                block.dataset.view = view;
                const caption = document.createElement("span");
                caption.className = "detail-preview-label";
                caption.textContent = label;
                const frame = document.createElement("div");
                frame.className = "detail-preview-frame";
                const image = document.createElement("img");
                image.className = "detail-preview";
                image.alt = label;
                image.src = source;
                frame.append(image);
                block.append(caption, frame);
                elements.cropMaps.append(block);
            }
        },

        render() {
            const hasItem = Boolean(this.item && this.item.supported);
            const busy = Boolean(this.generation);
            elements.cropToggle.textContent = this.overlayShown ? "Hide crop frame" : "Select crop";
            elements.cropToggle.setAttribute("aria-pressed", String(this.overlayShown));
            elements.cropToggle.disabled = !hasItem;
            elements.cropReset.disabled = !hasItem || busy || isFullCrop(this.rect);
            elements.cropGenerate.disabled = !hasItem || busy;
            elements.cropExport.disabled = !this.maps || busy || app.exportingNormalMaps;
            elements.cropReplace.disabled = !hasItem || !this.maps || busy || this.replacing || app.exportingNormalMaps
                || !replacementMimeType(hasItem ? this.item.fileName : "");
            elements.seamlessMethod.disabled = busy;
            elements.seamlessStone.disabled = busy;
            elements.seamlessStoneField.hidden = elements.seamlessMethod.value !== "4a";
            Object.assign(elements.cropBox.style, {
                left: `${this.rect.x0 * 100}%`,
                top: `${this.rect.y0 * 100}%`,
                width: `${(this.rect.x1 - this.rect.x0) * 100}%`,
                height: `${(this.rect.y1 - this.rect.y0) * 100}%`
            });
            this.renderMaps();
            viewer.apply();
            void this.updateTile();
        }
    };

    const detailPanel = {
        currentPath: "",
        previewUrl: "",
        previewRequest: 0,
        normalPreviewUrl: "",
        normalPreviewRequest: 0,
        tags: [],
        dirty: false,
        saving: false,

        confirmNavigation(nextPath) {
            if (this.saving) return false;
            if (this.currentPath === nextPath || !this.dirty) return true;
            return !window.confirm || window.confirm("Discard unsaved detail edits before opening another image?");
        },

        open(item, discardConfirmed = false) {
            if (this.currentPath === item.path) return true;
            if (this.saving || (!discardConfirmed && !this.confirmNavigation(item.path))) return false;
            this.currentPath = item.path;
            this.dirty = false;
            cropController.reset(item);
            galleryView.setOpened(item.path, { scroll: true });
            this.syncSelectCheckbox(item);
            setNormalTuningStatus("", "");
            elements.detailPanel.hidden = false;
            elements.workspaceLayout.classList.add("with-detail");
            workspaceResizer.sync();
            this.fill(item);
            this.setBusy(item.status === "running");
            this.loadPreview(item);
            this.loadNormalPreview(item);
            this.renderDebug();
            updateActionAvailability();
            return true;
        },

        syncSelectCheckbox(item) {
            elements.detailSelect.disabled = !item.supported;
            elements.detailSelect.checked = item.supported && galleryView.selectedPaths.has(item.path);
        },

        fill(item) {
            const record = item.record;
            elements.detailFilename.textContent = item.path;
            fillNormalParameters(item);
            elements.detailQuality.textContent = qualitySummary(item);
            elements.detailDescription.value = record.description || "";
            elements.detailCategory.value = record.category || "";
            elements.detailMaterial.value = record.material || "";
            elements.detailUsefulnessScore.value = Number.isInteger(record.usefulnessScore) && record.usefulnessScore >= 1 && record.usefulnessScore <= 5 ? String(record.usefulnessScore) : "";
            elements.detailUsefulnessReason.value = record.usefulnessReason || "";
            elements.detailMapType.value = MAP_TYPES.includes(record.map_type) ? record.map_type : "unknown";
            elements.detailTileable.value = TILEABLE_VALUES.includes(record.tileable) ? record.tileable : "unknown";
            elements.detailColors.value = Array.isArray(record.colors) ? record.colors.join(", ") : "";
            this.tags = Array.isArray(record.tags) ? record.tags.slice(0, 12) : [];
            this.renderTags();
            this.renderCandidate(item);
            elements.editedIndicator.textContent = item.candidate
                ? "Pending review · saved metadata remains unchanged"
                : record.edited ? "Manually edited" : record.analyzedAt ? "Model analyzed" : "Not analyzed";
        },

        renderCandidate(item) {
            const candidate = item.candidate;
            elements.candidateReview.hidden = !candidate;
            elements.candidateReviewRows.replaceChildren();
            elements.discardCandidate.disabled = this.saving || item.status === "running";
            elements.acceptCandidate.disabled = elements.discardCandidate.disabled;
            this.reviewChoices = [];
            if (!candidate) return;

            elements.candidateReviewStatus.textContent = `Candidate from ${candidate.model || "the selected model"} · ${candidate.analyzedAt ? new Date(candidate.analyzedAt).toLocaleString() : "analysis time unavailable"} · not saved`;
            const fields = [
                ["description", "Description"],
                ["category", "Category"],
                ["material", "Material"],
                ["usefulnessScore", "Usefulness score"],
                ["usefulnessReason", "Usefulness reason"],
                ["map_type", "Map type"],
                ["tileable", "Tileable"],
                ["colors", "Colors"],
                ["tags", "Tags"]
            ];
            for (const [key, label] of fields) {
                const oldValue = item.record[key];
                const newValue = candidate[key];
                const oldText = this.reviewValueText(oldValue);
                const newText = this.reviewValueText(newValue);
                const equal = key === "tags"
                    ? JSON.stringify(this.normalizeReviewTags(oldValue).slice().sort()) === JSON.stringify(this.normalizeReviewTags(newValue).slice().sort())
                    : oldText === newText;
                const row = document.createElement("tr");
                row.className = `review-row ${equal ? "unchanged" : "changed"}`;
                const fieldCell = document.createElement("th");
                fieldCell.scope = "row";
                fieldCell.textContent = label;
                const savedCell = document.createElement("td");
                savedCell.textContent = oldText;
                const candidateCell = document.createElement("td");
                candidateCell.textContent = newText;
                const choiceCell = document.createElement("td");
                const choice = document.createElement("select");
                choice.className = "review-choice";
                choice.setAttribute("aria-label", `Choose ${label} for the draft`);
                const choices = key === "tags"
                    ? [["draft", "Keep current draft"], ["saved", "Saved tags"], ["new", "New tags"], ["merge", "Merge both sets"]]
                    : [["draft", "Keep current draft"], ["saved", "Saved value"], ["new", "New value"]];
                for (const [value, text] of choices) {
                    const option = document.createElement("option");
                    option.value = value;
                    option.textContent = text;
                    choice.append(option);
                }
                choice.addEventListener("change", () => this.applyCandidateChoice(item, key, choice.value));
                choiceCell.append(choice);
                this.reviewChoices.push([key, choice]);
                row.append(fieldCell, savedCell, candidateCell, choiceCell);
                elements.candidateReviewRows.append(row);
            }
        },

        reviewValueText(value) {
            const text = Array.isArray(value) ? value.join(", ") : String(value ?? "").trim();
            return text || "(empty)";
        },

        normalizeReviewTags(tags) {
            return [...new Set((Array.isArray(tags) ? tags : []).map((tag) => cleanText(tag, 50).toLocaleLowerCase()).filter(Boolean))].slice(0, 12);
        },

        applyCandidateChoice(item, field, choice) {
            if (this.currentPath !== item.path || !item.candidate || choice === "draft") return;
            let value;
            if (field === "tags" && choice === "merge") {
                value = this.normalizeReviewTags([...(item.record.tags || []), ...(item.candidate.tags || [])]);
            } else {
                const source = choice === "saved" ? item.record : item.candidate;
                value = source[field];
            }

            if (field === "tags") {
                this.tags = this.normalizeReviewTags(value);
                this.renderTags();
            } else if (field === "colors") {
                elements.detailColors.value = Array.isArray(value) ? value.join(", ") : "";
            } else {
                const controls = {
                    description: elements.detailDescription,
                    category: elements.detailCategory,
                    material: elements.detailMaterial,
                    usefulnessScore: elements.detailUsefulnessScore,
                    usefulnessReason: elements.detailUsefulnessReason,
                    map_type: elements.detailMapType,
                    tileable: elements.detailTileable
                };
                controls[field].value = value ?? "";
            }
            this.markDirty();
        },

        acceptCandidate() {
            const item = directoryCatalog.items.find((candidate) => candidate.path === this.currentPath);
            if (!item || !item.candidate || this.saving) return;
            for (const [key, choice] of this.reviewChoices) {
                choice.value = "new";
                this.applyCandidateChoice(item, key, "new");
            }
        },

        discardCandidate() {
            const item = directoryCatalog.items.find((candidate) => candidate.path === this.currentPath);
            if (!item || !item.candidate || this.saving) return;
            if (window.confirm && !window.confirm("Discard this re-analysis candidate? Saved metadata and your current draft will be kept.")) return;
            item.candidate = null;
            item.status = item.record.status || (item.record.analyzedAt ? "done" : "pending");
            this.renderCandidate(item);
            elements.editedIndicator.textContent = item.record.edited ? "Manually edited" : item.record.analyzedAt ? "Model analyzed" : "Not analyzed";
            galleryView.updateItem(item);
            galleryView.recordChanged();
        },

        renderTags() {
            elements.detailTags.replaceChildren();
            for (const [index, tag] of this.tags.entries()) {
                const chip = document.createElement("span");
                chip.className = "tag-chip";
                const label = document.createElement("span");
                label.textContent = tag;
                const remove = document.createElement("button");
                remove.type = "button";
                remove.className = "tag-remove";
                remove.textContent = "×";
                remove.setAttribute("aria-label", `Remove tag ${tag}`);
                remove.disabled = elements.detailTagInput.disabled;
                remove.addEventListener("click", () => {
                    this.tags.splice(index, 1);
                    this.markDirty();
                    this.renderTags();
                });
                chip.append(label, remove);
                elements.detailTags.append(chip);
            }
        },

        addTag() {
            const tag = cleanText(elements.detailTagInput.value, 50).toLocaleLowerCase();
            if (!tag || this.tags.some((existing) => existing.toLocaleLowerCase() === tag) || this.tags.length >= 12) return;
            this.tags.push(tag);
            elements.detailTagInput.value = "";
            this.markDirty();
            this.renderTags();
        },

        markDirty() {
            this.dirty = true;
            const item = directoryCatalog.items.find((candidate) => candidate.path === this.currentPath);
            elements.saveDetail.disabled = !this.currentPath || this.isCurrentItemBusy() || this.saving;
            if (item && item.candidate && !this.saving && !this.isCurrentItemBusy()) elements.saveDetail.disabled = false;
        },

        isCurrentItemBusy() {
            return analysisQueue.running && analysisQueue.activeItems.has(this.currentPath);
        },

        setBusy(busy) {
            const item = directoryCatalog.items.find((candidate) => candidate.path === this.currentPath);
            const locked = busy || this.saving;
            for (const field of [elements.detailDescription, elements.detailCategory, elements.detailMaterial, elements.detailUsefulnessScore, elements.detailUsefulnessReason, elements.detailMapType, elements.detailTileable, elements.detailColors, elements.detailTagInput, elements.addDetailTag]) {
                field.disabled = locked;
            }
            elements.saveDetail.disabled = locked || (!this.dirty && !(item && item.candidate));
            elements.reanalyzeDetail.disabled = locked || analysisQueue.running;
            elements.discardCandidate.disabled = locked || !item || !item.candidate;
            elements.acceptCandidate.disabled = elements.discardCandidate.disabled;
            for (const remove of elements.detailTags.querySelectorAll(".tag-remove")) remove.disabled = locked;
            const normalLocked = locked || analysisQueue.running || normalGenerationQueue.running || app.exportingNormalMaps;
            for (const control of Object.values(NORMAL_PARAMETER_CONTROLS)) control.disabled = normalLocked;
            elements.renderNormalMap.disabled = normalLocked || !item;
        },

        refresh(item) {
            if (this.currentPath !== item.path) return;
            if (!this.dirty && item.status !== "running") this.fill(item);
            else this.renderCandidate(item);
            this.loadNormalPreview(item);
            this.setBusy(item.status === "running");
            this.renderDebug();
        },

        async loadPreview(item) {
            const request = ++this.previewRequest;
            if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
            this.previewUrl = "";
            elements.detailPreview.removeAttribute("src");
            elements.detailPreview.alt = item.fileName;
            setStatusContent(elements.detailPreviewStatus, `Generating preview for ${item.fileName}`, "pending", "detail-preview-status", "medium");
            elements.detailPreviewStatus.hidden = false;
            let bitmap;
            try {
                const file = await item.fileHandle.getFile();
                bitmap = await createImageBitmap(file);
                const scale = Math.min(1, 720 / Math.max(bitmap.width, bitmap.height));
                const canvas = document.createElement("canvas");
                canvas.width = Math.max(1, Math.round(bitmap.width * scale));
                canvas.height = Math.max(1, Math.round(bitmap.height * scale));
                const context = canvas.getContext("2d");
                if (!context) throw new Error("Canvas rendering is unavailable.");
                context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
                const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.84));
                if (!blob) throw new Error("The browser could not create a detail preview.");
                const url = URL.createObjectURL(blob);
                if (request !== this.previewRequest || this.currentPath !== item.path) {
                    URL.revokeObjectURL(url);
                    return;
                }
                this.previewUrl = url;
                elements.detailPreview.src = url;
                setStatusContent(elements.detailPreviewStatus, "", "", "detail-preview-status");
                elements.detailPreviewStatus.hidden = true;
            } catch (error) {
                if (request === this.previewRequest) {
                    setStatusContent(elements.detailPreviewStatus, "", "", "detail-preview-status");
                    elements.detailPreviewStatus.hidden = true;
                    setFolderStatus(`Could not create a large preview for ${item.path}: ${error.message}`, "warning");
                }
            } finally {
                if (bitmap) bitmap.close();
            }
        },

        loadDerivedPreviews(item) {
            const normalMap = validNormalMapForItem(item);
            for (const [frame, image, url, label] of [
                [elements.detailHeightPreviewFrame, elements.detailHeightPreview, normalMap && normalMap.heightUrl, "Height map"],
                [elements.detailAoPreviewFrame, elements.detailAoPreview, normalMap && normalMap.aoUrl, "Ambient occlusion"]
            ]) {
                frame.hidden = !url;
                if (url) {
                    if (image.getAttribute("src") !== url) image.src = url;
                    image.alt = `${label} for ${item.fileName}`;
                } else {
                    image.removeAttribute("src");
                }
            }
        },

        loadNormalPreview(item) {
            this.loadDerivedPreviews(item);
            const normalMap = validNormalMapForItem(item);
            if (!normalMap) {
                this.normalPreviewRequest += 1;
                this.normalPreviewUrl = "";
                elements.detailNormalPreview.removeAttribute("src");
                elements.detailNormalPreviewFrame.hidden = true;
                elements.detailNormalPreviewStatus.hidden = true;
                return;
            }
            elements.detailNormalPreviewFrame.hidden = false;
            if (this.normalPreviewUrl === normalMap.normalUrl && elements.detailNormalPreview.getAttribute("src")) return;
            const request = ++this.normalPreviewRequest;
            this.normalPreviewUrl = normalMap.normalUrl;
            elements.detailNormalPreview.removeAttribute("src");
            elements.detailNormalPreview.alt = `Generated normal map for ${item.fileName}`;
            setStatusContent(elements.detailNormalPreviewStatus, "Loading saved normal-map preview", "pending", "detail-preview-status", "medium");
            elements.detailNormalPreviewStatus.hidden = false;
            const url = normalMap.normalUrl;
            elements.detailNormalPreview.onload = () => {
                if (request !== this.normalPreviewRequest || this.normalPreviewUrl !== url) return;
                elements.detailNormalPreviewStatus.hidden = true;
            };
            elements.detailNormalPreview.onerror = () => {
                if (request !== this.normalPreviewRequest || this.normalPreviewUrl !== url) return;
                setStatusContent(elements.detailNormalPreviewStatus, "Saved normal-map preview is unavailable.", "error", "detail-preview-status");
                elements.detailNormalPreviewStatus.hidden = false;
            };
            elements.detailNormalPreview.src = url;
        },

        async save() {
            if (!this.currentPath || this.isCurrentItemBusy() || this.saving) return;
            const item = directoryCatalog.items.find((candidate) => candidate.path === this.currentPath);
            if (!item || (!this.dirty && !item.candidate)) return;
            const previousStatus = item.status;
            const record = { ...item.record };
            record.description = cleanText(elements.detailDescription.value, 500);
            record.category = cleanText(elements.detailCategory.value, 80);
            record.material = cleanText(elements.detailMaterial.value, 120);
            const usefulnessScore = Number(elements.detailUsefulnessScore.value);
            record.usefulnessScore = Number.isInteger(usefulnessScore) && usefulnessScore >= 1 && usefulnessScore <= 5 ? usefulnessScore : null;
            record.usefulnessReason = cleanText(elements.detailUsefulnessReason.value, 160);
            record.map_type = MAP_TYPES.includes(elements.detailMapType.value) ? elements.detailMapType.value : "unknown";
            record.tileable = TILEABLE_VALUES.includes(elements.detailTileable.value) ? elements.detailTileable.value : "unknown";
            record.tags = [...new Set(this.tags.map((tag) => cleanText(tag, 50).toLocaleLowerCase()).filter(Boolean))].slice(0, 12);
            const colorEntries = elements.detailColors.value.split(",").map((color) => plainColorName(cleanText(color, 40))).filter(Boolean);
            record.colors = [];
            const colorKeys = new Set();
            for (const color of colorEntries) {
                const key = color.toLocaleLowerCase();
                if (!colorKeys.has(key) && record.colors.length < 8) {
                    colorKeys.add(key);
                    record.colors.push(color);
                }
            }
            record.edited = true;
            if (item.candidate) {
                record.model = item.candidate.model;
                record.analyzedAt = item.candidate.analyzedAt;
                record.status = "done";
                record.fileSize = item.fileSize;
                record.lastModified = item.lastModified;
            }
            directoryCatalog.entries[item.path] = record;
            this.saving = true;
            this.setBusy(false);
            try {
                await directoryCatalog.saveNow();
                item.record = record;
                item.candidate = null;
                item.status = record.status || "done";
                this.dirty = false;
                this.saving = false;
                this.fill(item);
                this.setBusy(false);
                galleryView.updateItem(item);
                setFolderStatus(`Saved manual edits for ${item.path}.`, "success");
            } catch (error) {
                directoryCatalog.entries[item.path] = item.record;
                item.status = previousStatus;
                this.saving = false;
                this.dirty = true;
                this.renderCandidate(item);
                this.setBusy(false);
                galleryView.updateItem(item);
                setFolderStatus(`Could not save edits for ${item.path}: ${error.message}`, "error");
            }
            galleryView.recordChanged();
        },

        close(forceDiscard = false) {
            if (this.saving) return false;
            if (this.dirty && !forceDiscard && window.confirm && !window.confirm("Discard unsaved detail edits?")) return false;
            if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
            this.previewUrl = "";
            this.previewRequest += 1;
            this.normalPreviewRequest += 1;
            this.normalPreviewUrl = "";
            const previousPath = this.currentPath;
            this.currentPath = "";
            cropController.reset(null);
            normalParametersPath = "";
            this.dirty = false;
            elements.detailPreview.removeAttribute("src");
            setStatusContent(elements.detailPreviewStatus, "", "", "detail-preview-status");
            elements.detailPreviewStatus.hidden = true;
            elements.detailNormalPreview.removeAttribute("src");
            elements.detailNormalPreviewFrame.hidden = true;
            setStatusContent(elements.detailNormalPreviewStatus, "", "", "detail-preview-status");
            elements.detailNormalPreviewStatus.hidden = true;
            elements.detailPanel.hidden = true;
            elements.workspaceLayout.classList.remove("with-detail");
            workspaceResizer.sync();
            const tile = [...elements.galleryGrid.children].find((candidate) => candidate.dataset.path === previousPath);
            if (tile) tile.focus();
            updateActionAvailability();
            return true;
        },

        renderDebug() {
            diagnosticsStore.renderDebug(this.currentPath);
        }
    };

    // How many tiles sit in one row, so that Up and Down move one row. In the detail view the list is one column.
    function galleryColumnCount() {
        const tiles = [...elements.galleryGrid.children];
        if (tiles.length < 2) return 1;
        const rowTop = tiles[0].offsetTop;
        let count = 0;
        for (const tile of tiles) {
            if (tile.offsetTop !== rowTop) break;
            count += 1;
        }
        return Math.max(1, count);
    }

    function formatLogTimestamp(timestamp) {
        const date = new Date(timestamp);
        return Number.isNaN(date.getTime()) ? String(timestamp || "") : date.toLocaleTimeString();
    }

    function appendLogText(parent, text, className = "") {
        const span = document.createElement("span");
        if (className) span.className = className;
        span.textContent = text;
        parent.append(span);
        return span;
    }

    function displayStreamDelta(value) {
        const limit = 320;
        return value.length > limit ? `${value.slice(0, limit)} … [display truncated]` : value;
    }

    const VISIBLE_LOG_EVENTS = new Set([
        "run-start", "request", "schema_fallback", "first_token", "finish", "reasoning_fallback",
        "parse", "saved", "candidate", "retry", "abort", "error", "probe_result", "probe_error", "run-end"
    ]);

    function isVisibleLogRecord(record) {
        return VISIBLE_LOG_EVENTS.has(record.event) || Boolean(record.error || record.serverError);
    }

    function renderLogEntry(record, includeReasoning) {
        const entry = document.createElement("li");
        entry.className = `event-log-entry${record.error || record.serverError ? " log-error" : ""}`;
        const meta = document.createElement("div");
        meta.className = "log-meta";
        meta.textContent = `${formatLogTimestamp(record.timestamp)} · ${record.path || "session"} · ${record.event}`;
        entry.append(meta);

        const content = document.createElement("div");
        content.className = "log-content";
        if (record.phase) appendLogText(content, `Phase: ${record.phase}`);
        if (record.requestSummary) appendLogText(content, `Request: ${JSON.stringify(record.requestSummary)}`);
        if (record.timeToFirstTokenMs !== undefined) appendLogText(content, `First token: ${record.timeToFirstTokenMs} ms`);
        if (record.reasoningDelta && includeReasoning) appendLogText(content, `Reasoning: ${displayStreamDelta(record.reasoningDelta)}`, "log-reasoning");
        if (record.answerDelta) appendLogText(content, `Answer: ${displayStreamDelta(record.answerDelta)}`, "log-answer");
        if (record.usage) appendLogText(content, `Usage: ${JSON.stringify(record.usage)}`);
        if (record.finishReason) appendLogText(content, `Finish: ${record.finishReason}`);
        if (record.result) appendLogText(content, `Parse: ${record.result}${record.fields ? ` · ${record.fields.join(", ")}` : ""}`);
        if (record.status !== undefined) appendLogText(content, `HTTP ${record.status}`);
        if (record.variant || record.probeVariant) appendLogText(content, `Probe variant: ${record.variant || record.probeLabel || record.probeVariant}`);
        if (record.parseValid !== undefined) appendLogText(content, `JSON parse: ${record.parseValid ? "valid" : "invalid"}`);
        if (record.error) appendLogText(content, typeof record.error === "string" ? record.error : JSON.stringify(record.error), "log-error-text");
        if (record.serverError) appendLogText(content, record.serverError, "log-error-text");
        if (record.message) appendLogText(content, record.message);
        if (record.previousMaxTokens || record.maxTokens) appendLogText(content, `Token budget: ${record.previousMaxTokens || "—"} → ${record.maxTokens || "—"}`);
        if (record.attemptMaxTokens !== undefined) appendLogText(content, `Attempt max tokens: ${record.attemptMaxTokens}`);
        if (record.attempt !== undefined && record.maxAttempts !== undefined) {
            appendLogText(content, `Attempt: ${record.attempt}/${record.maxAttempts}${record.retryNumber ? ` · retry ${record.retryNumber}/${record.maxRetries}` : ""}`);
        }
        if (record.elapsedMs !== undefined) appendLogText(content, `Elapsed: ${record.elapsedMs} ms`);
        if (record.rawResponse) appendLogText(content, `Full raw response retained (${record.rawResponse.length} characters).`);
        if (content.childNodes.length) entry.append(content);
        return entry;
    }

    const diagnosticsStore = {
        records: [],
        byteCount: 0,
        maxEntries: 500,
        maxBytes: 200 * 1024,
        runStartedAt: 0,
        currentRun: null,
        runSummaries: [],

        updateLogCount() {
            const highlights = this.records.reduce((count, entry) => count + (isVisibleLogRecord(entry.record) ? 1 : 0), 0);
            elements.logCount.textContent = `${highlights} highlights · ${this.records.length} raw`;
            elements.eventLogEmpty.hidden = highlights > 0;
        },

        append(event) {
            const record = JSON.parse(JSON.stringify(event));
            const bytes = new TextEncoder().encode(JSON.stringify(record)).length;
            const stored = { record, bytes, visibleNode: null };
            this.records.push(stored);
            this.byteCount += bytes;
            if (isVisibleLogRecord(record)) {
                stored.visibleNode = renderLogEntry(record, elements.showReasoning.checked);
                elements.eventLogList.append(stored.visibleNode);
            }
            while (this.records.length > 1 && (this.records.length > this.maxEntries || this.byteCount > this.maxBytes)) {
                const removed = this.records.shift();
                this.byteCount -= removed.bytes;
                removed.visibleNode?.remove();
            }
            this.updateLogCount();
            progressBubbleView.appendRecord(record);
            if (record.event !== "stream" && detailPanel.currentPath && detailPanel.currentPath === record.path) detailPanel.renderDebug();
        },

        beginRun(label, total) {
            this.runStartedAt = Date.now();
            this.currentRun = { label, total, startedAt: this.runStartedAt };
            progressBubbleView.begin();
            this.append({
                timestamp: new Date().toISOString(),
                event: "run-start",
                message: `${label} started · ${total} item(s)`
            });
        },

        finishRun(summary) {
            const endedAt = Date.now();
            const timestamp = new Date(endedAt).toISOString();
            const elapsedMs = Math.max(0, endedAt - (this.currentRun ? this.currentRun.startedAt : this.runStartedAt));
            progressBubbleView.finish(summary);
            this.append({ timestamp, event: "run-end", message: summary, elapsedMs });
            const elapsedSeconds = Math.max(1, Math.round(elapsedMs / 1000));
            const elapsed = elapsedSeconds < 60 ? `${elapsedSeconds}s` : `${Math.floor(elapsedSeconds / 60)}m ${elapsedSeconds % 60}s`;
            this.runSummaries.push({
                label: this.currentRun ? this.currentRun.label : "Run",
                summary,
                timestamp,
                elapsed
            });
            this.renderRunSummaries();
            this.currentRun = null;
            this.runStartedAt = 0;
        },

        renderAll() {
            elements.eventLogList.replaceChildren();
            for (const stored of this.records) {
                stored.visibleNode = isVisibleLogRecord(stored.record) ? renderLogEntry(stored.record, elements.showReasoning.checked) : null;
                if (stored.visibleNode) elements.eventLogList.append(stored.visibleNode);
            }
            this.updateLogCount();
            if (detailPanel.currentPath) detailPanel.renderDebug();
        },

        renderRunSummaries() {
            const entries = this.runSummaries.map((run) => {
                const entry = document.createElement("li");
                entry.className = "run-summary-entry";
                const time = document.createElement("time");
                time.dateTime = run.timestamp;
                time.textContent = formatLogTimestamp(run.timestamp);
                const title = document.createElement("span");
                title.className = "run-summary-title";
                title.textContent = `${run.label} · ${run.elapsed}`;
                const detail = document.createElement("span");
                detail.className = "run-summary-text";
                detail.textContent = run.summary;
                entry.append(time, title, detail);
                return entry;
            });
            elements.runSummaryEntries.replaceChildren(...entries);
            elements.runSummary.hidden = this.runSummaries.length === 0;
        },

        entriesForPath(path) {
            return this.records.map(({ record }) => record).filter((record) => record.path === path);
        },

        renderDebug(path) {
            elements.detailDebugEvents.replaceChildren();
            if (!path) {
                elements.detailDebugResponse.textContent = "No image selected.";
                return;
            }
            const records = this.entriesForPath(path);
            const recent = records.slice(-24);
            for (const record of recent) elements.detailDebugEvents.append(renderLogEntry(record, elements.showReasoning.checked));
            const latestResponse = records.slice().reverse().find((record) => record.rawResponse);
            elements.detailDebugResponse.textContent = latestResponse ? latestResponse.rawResponse : "No response retained for this image.";
        },

        exportText() {
            return this.records.map(({ record }) => {
                const lines = [`[${record.timestamp}] ${record.path || "session"} | ${record.event}`];
                if (record.requestSummary) lines.push(`Request summary: ${JSON.stringify(record.requestSummary)}`);
                if (record.phase) lines.push(`Phase: ${record.phase}`);
                if (record.reasoningDelta) lines.push(`Reasoning: ${record.reasoningDelta}`);
                if (record.answerDelta) lines.push(`Answer: ${record.answerDelta}`);
                if (record.usage) lines.push(`Usage: ${JSON.stringify(record.usage)}`);
                if (record.finishReason) lines.push(`Finish reason: ${record.finishReason}`);
                if (record.result) lines.push(`Parse result: ${record.result}${record.fields ? ` (${record.fields.join(", ")})` : ""}`);
                if (record.status !== undefined) lines.push(`HTTP status: ${record.status}`);
                if (record.timeToFirstTokenMs !== undefined) lines.push(`Time to first token: ${record.timeToFirstTokenMs} ms`);
                if (record.elapsedMs !== undefined) lines.push(`Elapsed: ${record.elapsedMs} ms`);
                if (record.variant || record.probeVariant) lines.push(`Probe variant: ${record.variant || record.probeLabel || record.probeVariant}`);
                if (record.parseValid !== undefined) lines.push(`JSON parse: ${record.parseValid ? "valid" : "invalid"}`);
                if (record.error) lines.push(`Error: ${typeof record.error === "string" ? record.error : JSON.stringify(record.error)}`);
                if (record.serverError) lines.push(`Server error: ${record.serverError}`);
                if (record.message) lines.push(`Message: ${record.message}`);
                if (record.rawResponse) lines.push(`Raw response:\n${record.rawResponse}`);
                return lines.join("\n");
            }).join("\n\n");
        },

        clear() {
            this.records = [];
            this.byteCount = 0;
            elements.eventLogList.replaceChildren();
            this.runSummaries = [];
            this.renderRunSummaries();
            elements.eventLogEmpty.hidden = false;
            elements.runSummary.hidden = true;
            elements.logCount.textContent = "0 highlights · 0 raw";
            if (detailPanel.currentPath) detailPanel.renderDebug();
        }
    };

    const activityIndicator = {
        setActive(active) {
            elements.activeActivity.hidden = !active;
            elements.activeActivity.setAttribute("aria-busy", String(active));
        }
    };

    const progressBubbleView = {
        maxElements: 8,
        active: false,
        intakeOpen: false,
        terminalShown: false,
        enabled: true,
        activeCount: 0,
        generation: 0,
        colorIndex: 0,
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)"),

        setEnabled(enabled) {
            this.enabled = Boolean(enabled);
            if (!this.enabled) {
                this.clear();
                elements.completionBubbles.classList.remove("is-running", "is-stopping", "is-paused", "is-finished");
                return;
            }
            elements.completionBubbles.classList.remove("is-stopping", "is-paused", "is-finished");
            elements.completionBubbles.hidden = this.reducedMotion.matches || !elements.completionBubbles.children.length;
            elements.completionBubbles.classList.toggle("is-running", this.active && !this.reducedMotion.matches);
        },

        clear() {
            this.activeCount = 0;
            this.generation += 1;
            elements.completionBubbles.replaceChildren();
            elements.completionBubbles.hidden = true;
        },

        begin() {
            this.active = true;
            this.intakeOpen = true;
            this.terminalShown = false;
            this.colorIndex = 0;
            elements.completionBubbles.hidden = !this.enabled || this.reducedMotion.matches || !elements.completionBubbles.children.length;
            elements.completionBubbles.classList.remove("is-paused", "is-stopping", "is-finished");
            elements.completionBubbles.classList.toggle("is-running", this.enabled && !this.reducedMotion.matches);
        },

        appendRecord(record) {
            if (!this.enabled || this.reducedMotion.matches || !this.intakeOpen || !record || typeof record.event !== "string") return;
            const event = record.event;
            const sessionMessage = cleanText(record.message, 160);
            let label = "";
            let kind = "record";

            if (event === "run-start") {
                const count = sessionMessage.match(/\b(\d+) item\(s\)/i);
                label = count ? `Start · ${count[1]} items` : "Start";
            } else if (event === "run-end") {
                return;
            } else {
                const labels = {
                    saved: "Saved",
                    candidate: "Review",
                    retry: "Retry",
                    abort: "Abort",
                    error: "Error",
                    probe_error: "Probe error"
                };
                if (event === "probe_result") {
                    label = Number(record.status) >= 400
                        ? "Probe rejected"
                        : record.parseValid === true ? "Probe OK"
                            : record.parseValid === false ? "Probe invalid"
                                : record.error ? "Probe error" : "Probe result";
                } else {
                    label = labels[event] || "";
                    if ((event === "saved" || event === "candidate") && analysisQueue.running) label = `${label} ${analysisQueue.settled + 1}/${analysisQueue.total}`;
                }
            }

            if (!label) return;
            const fullPath = typeof record.path === "string" ? normalizeRelativePath(record.path) : "";
            if (fullPath) {
                const filename = fullPath.split("/").pop();
                const extensionIndex = filename.lastIndexOf(".");
                const extension = extensionIndex > 0 ? filename.slice(extensionIndex) : "";
                const shortenedFilename = filename.length <= 20
                    ? filename
                    : extension.length < 9
                        ? `${filename.slice(0, Math.max(1, 19 - extension.length))}…${extension}`
                        : `${filename.slice(0, 19)}…`;
                label = `${label} · ${shortenedFilename}`;
            }
            const accessibleLabel = fullPath
                ? `${label.split(" · ")[0]} · ${fullPath}`
                : sessionMessage ? `${label} · ${sessionMessage}` : label;
            this.append(label, kind, accessibleLabel);
        },

        append(label, kind, accessibleLabel = label) {
            if (!this.enabled || this.reducedMotion.matches || !this.intakeOpen) return;
            // The newest progress matters most: a full stack drops its oldest bubble instead of holding the new one back.
            if (this.activeCount >= this.maxElements - 1) {
                elements.completionBubbles.children[0]?.remove();
                this.activeCount -= 1;
            }
            return this.createBubble({ label, kind, accessibleLabel });
        },

        createBubble(entry, animated = true) {
            const bubble = document.createElement("span");
            bubble.className = `progress-bubble${entry.kind ? ` progress-bubble-${entry.kind}` : ""}`;
            if (/fail|error|abort/i.test(entry.label)) bubble.classList.add("progress-bubble-alert");
            bubble.textContent = entry.label;
            bubble.setAttribute("aria-label", entry.accessibleLabel || entry.label);
            bubble.title = entry.accessibleLabel || entry.label;
            const viewportWidth = Math.max(1, window.innerWidth || 1);
            const viewportHeight = Math.max(1, window.innerHeight || 1);
            const swayMagnitude = Math.min(12, Math.max(4, viewportWidth * 0.02));
            // Bubbles rise in the lower sixth of the window. The bubble's right edge is x. A spot is skipped when it
            // overlaps another bubble or sits on a control.
            const width = 110;
            const height = 48;
            const lowerSixth = viewportHeight * (5 / 6);
            const lowestY = viewportHeight - height - 4;
            const rightEdge = viewportWidth - 12;
            // Without an image open: the bottom-right sixth of the window (3 columns by 2 rows), at shifting spots.
            let minX = Math.min(rightEdge, viewportWidth * 2 / 3 + 164);
            let minY = lowerSixth;
            let maxY = Math.max(lowerSixth, lowestY);
            let x = rightEdge;
            const divider = elements.workspaceDivider.getBoundingClientRect();
            const atDivider = !elements.workspaceDivider.hidden && divider.width > 0 && divider.height > 0;
            if (atDivider) {
                // With an image open: at the workspace divider, lower sixth only. Its x stays fixed; only y varies.
                x = Math.min(rightEdge, Math.max(0, divider.left + divider.width / 2 - 3));
                minX = x;
                minY = Math.max(lowerSixth, divider.top);
                maxY = Math.min(lowestY, divider.bottom - 64);
                if (maxY < minY) {
                    minY = lowerSixth;
                    maxY = Math.max(lowerSixth, lowestY);
                }
            }
            const existing = Array.from(elements.completionBubbles.children || [], (node) => node.getBoundingClientRect?.() || {});
            let y = minY;
            for (let attempt = 0; attempt < 12; attempt += 1) {
                const candidateX = atDivider ? x : minX + Math.random() * (rightEdge - minX);
                const candidateY = minY + Math.random() * (maxY - minY);
                const overlaps = existing.some((rect) => rect.left < candidateX && rect.right > candidateX - width
                    && rect.top < candidateY + height && rect.bottom > candidateY);
                const onControl = typeof document.elementsFromPoint === "function" && document.elementsFromPoint(candidateX - width / 2, candidateY + height / 2)
                    .some((node) => node.matches?.("button, input, select, textarea, a, label, summary"));
                x = candidateX;
                y = candidateY;
                if (!overlaps && !onControl) break;
            }
            bubble.style.setProperty("--bubble-x", `${x}px`);
            bubble.style.setProperty("--bubble-y", `${y}px`);
            bubble.style.setProperty("--bubble-sway", `${Math.round(swayMagnitude)}px`);
            bubble.style.setProperty("--bubble-color", BUBBLE_COLORS[this.colorIndex % BUBBLE_COLORS.length]);
            this.colorIndex += 1;
            if (animated) {
                const generation = this.generation;
                let animationCompleted = false;
                this.activeCount += 1;
                bubble.addEventListener("animationend", (event) => {
                    if (animationCompleted || event.target !== bubble || event.animationName !== "progress-bubble-rise") return;
                    animationCompleted = true;
                    if (generation !== this.generation) return;
                    bubble.remove();
                    this.activeCount = Math.max(0, this.activeCount - 1);
                    if (!this.activeCount) {
                        elements.completionBubbles.hidden = elements.completionBubbles.children.length === 0;
                    }
                });
            }
            elements.completionBubbles.append(bubble);
            elements.completionBubbles.hidden = false;
            return bubble;
        },

        stop() {
            this.active = false;
            this.intakeOpen = false;
            if (!this.enabled || this.reducedMotion.matches) return;
            elements.completionBubbles.classList.remove("is-running");
            elements.completionBubbles.classList.add("is-stopping");
        },

        finish(summary, ownLabel = "") {
            this.stop();
            if (this.terminalShown) return;
            this.terminalShown = true;
            if (!this.enabled || this.reducedMotion.matches) return;
            const message = cleanText(summary, 160);
            const stopped = message.startsWith("Stopped") || ownLabel.startsWith("Paused");
            const analysisCount = message.match(/(?:Stopped|Done|Finished with errors) · (\d+)\/(\d+)/);
            const probeCount = message.match(/Probe ended · (\d+)\/(\d+) variants/);
            const count = analysisCount || probeCount;
            const status = stopped ? "Paused" : probeCount ? "Probe done" : message.startsWith("Finished with errors") ? "Errors" : "Done";
            const label = ownLabel ? ownLabel : stopped && count
                ? `Paused · ${Math.round(Number(count[1]) / Math.max(1, Number(count[2])) * 100)}%`
                : count ? `${status} · ${count[1]}/${count[2]}` : status;
            elements.completionBubbles.classList.remove("is-running", "is-stopping", "is-paused");
            elements.completionBubbles.classList.add(stopped ? "is-paused" : "is-finished");
            if (this.activeCount < this.maxElements) {
                this.createBubble({ label, kind: stopped ? "state" : "done", accessibleLabel: message });
            }
        }
    };

    // Start and end bubbles for one-off actions (crop maps, exports, deletes, folder scan, connection check).
    // A batch adds a few step bubbles at most, never one per image. Overlapping jobs share one bubble run.
    const jobBubbles = { open: 0, ownsView: false };

    function startJobBubble(label) {
        if (jobBubbles.open === 0 && !progressBubbleView.active) {
            progressBubbleView.begin();
            jobBubbles.ownsView = true;
        }
        jobBubbles.open += 1;
        progressBubbleView.append(`${label} started`, "record");
        let ended = false;
        return {
            step(done, total) {
                const every = Math.max(1, Math.ceil(total / 10));
                if (!ended && (done === total || done % every === 0)) progressBubbleView.append(`${label} ${done}/${total}`, "record");
            },
            end(summary, ownLabel = summary) {
                if (ended) return;
                ended = true;
                jobBubbles.open -= 1;
                if (jobBubbles.open === 0 && jobBubbles.ownsView) {
                    jobBubbles.ownsView = false;
                    progressBubbleView.finish(summary, ownLabel);
                } else {
                    progressBubbleView.append(ownLabel, "record");
                }
            }
        };
    }

    progressBubbleView.reducedMotion.addEventListener("change", (event) => {
        if (event.matches) {
            progressBubbleView.clear();
            elements.completionBubbles.classList.remove("is-running", "is-stopping", "is-paused", "is-finished");
            return;
        }
        elements.completionBubbles.hidden = !progressBubbleView.enabled || !elements.completionBubbles.children.length;
        elements.completionBubbles.classList.toggle("is-running", progressBubbleView.active && progressBubbleView.enabled);
    });

    function effectiveTileStatus(item) {
        if (item.status === "unsupported") return { status: "unsupported", label: "Skipped" };
        if (item.status === "running") return { status: "running", label: "Running" };
        if (item.candidate || item.status === "review") return { status: "review", label: "Pending review" };
        if (item.record && item.record.edited) return { status: "edited", label: "Edited" };
        if (item.status === "error") return { status: "error", label: item.previewError ? "Preview error" : "Error" };
        if (item.status === "done") return { status: "done", label: "Done" };
        return { status: "pending", label: "Pending" };
    }

    function validNormalMapForItem(item) {
        const normalMap = item && item.record && item.record.normalMap;
        if (!normalMap || typeof normalMap !== "object" || Array.isArray(normalMap)
            || typeof normalMap.normalUrl !== "string" || !normalMap.normalUrl.trim()
            || !Number.isFinite(normalMap.fileSize) || !Number.isFinite(normalMap.lastModified)
            || Number(normalMap.fileSize) !== item.fileSize || Number(normalMap.lastModified) !== item.lastModified) return null;
        return normalMap;
    }

    function setNormalParameterValues(proposed) {
        const { parameters } = validateParameters(proposed || DEFAULT_PARAMETERS);
        for (const [key, control] of Object.entries(NORMAL_PARAMETER_CONTROLS)) control.value = String(parameters[key]);
    }

    // Another image starts with the preset shown in the list. A refill of the same image keeps manual changes.
    let normalParametersPath = "";

    function fillNormalParameters(item) {
        if (item.path === normalParametersPath) return;
        normalParametersPath = item.path;
        const preset = findNormalPreset(selectedNormalPresetId);
        setNormalParameterValues(preset && preset.parameters);
    }

    function readNormalParameters(item, fallbackOverride) {
        const saved = validNormalMapForItem(item);
        const fallback = fallbackOverride || saved && saved.parameters || DEFAULT_PARAMETERS;
        const proposed = Object.fromEntries(Object.entries(NORMAL_PARAMETER_CONTROLS).map(([key, control]) => [
            key,
            key === "overlap" ? control.value : control.value.trim() ? Number(control.value) : Number.NaN
        ]));
        const validated = validateParameters(proposed, fallback);
        for (const [key, control] of Object.entries(NORMAL_PARAMETER_CONTROLS)) control.value = String(validated.parameters[key]);
        return validated;
    }

    function findNormalPreset(presetId) {
        return [STANDARD_PRESET, ...helperNormalPresets, ...customNormalPresets].find((preset) => preset.id === presetId);
    }

    function renderNormalPresetOptions() {
        const options = [STANDARD_PRESET, ...helperNormalPresets, ...customNormalPresets]
            .map((preset) => new Option(preset.name, preset.id));
        elements.normalPresetSelect.replaceChildren(...options);
        renderBatchPresetOptions();
        if (!findNormalPreset(selectedNormalPresetId)) selectedNormalPresetId = STANDARD_PRESET.id;
        elements.normalPresetSelect.value = selectedNormalPresetId;
        const own = customNormalPresets.find((preset) => preset.id === selectedNormalPresetId);
        elements.normalPresetName.value = own ? own.name : "";
        elements.saveNormalPreset.textContent = own ? "Update preset" : "Save custom preset";
        elements.deleteNormalPreset.disabled = !own;
    }

    function batchNormalParameters() {
        const preset = findNormalPreset(batchNormalPresetId);
        return validateParameters(preset && preset.parameters || DEFAULT_PARAMETERS).parameters;
    }

    function renderBatchPresetOptions() {
        if (!findNormalPreset(batchNormalPresetId)) batchNormalPresetId = STANDARD_PRESET.id;
        elements.batchPresetSelect.replaceChildren(...[STANDARD_PRESET, ...helperNormalPresets, ...customNormalPresets]
            .map((preset) => new Option(preset.name, preset.id)));
        elements.batchPresetSelect.value = batchNormalPresetId;
        elements.batchPresetValues.replaceChildren(...Object.entries(batchNormalParameters()).map(([key, value]) => {
            const line = document.createElement("li");
            line.textContent = `${NORMAL_PARAMETER_CONTROLS[key].parentElement?.querySelector("span")?.textContent || key}: ${value}`;
            return line;
        }));
    }

    function applyNormalPreset(presetId) {
        const preset = findNormalPreset(presetId);
        if (!preset) return;
        selectedNormalPresetId = preset.id;
        renderNormalPresetOptions();
        setNormalParameterValues(preset.parameters);
        setNormalPresetStatus(`Loaded ${preset.name} parameters. Re-render the selected image to apply them.`, "success");
        setNormalTuningStatus("", "");
    }

    let normalRunActive = false;

    function reportNormalBubbles(progress, outcome) {
        if (progress.running && !normalRunActive) {
            normalRunActive = true;
            progressBubbleView.begin();
            progressBubbleView.append(`Render maps · ${progress.total - progress.settled} to go`, "record");
        }
        if (outcome && (outcome.type === "success" || outcome.type === "failure")) {
            progressBubbleView.append(`${outcome.type === "success" ? "Normal map" : "Failed"} ${progress.settled}/${progress.total}`, "record");
        }
        if (!progress.running && normalRunActive) {
            normalRunActive = false;
            const status = progress.state === "stopped" ? "Paused" : progress.errors ? "Errors" : "Done";
            progressBubbleView.finish(`${status} · ${progress.settled}/${progress.total} render maps`, `${status} · ${progress.settled}/${progress.total}`);
        }
    }

    function renderNormalGenerationProgress(progress, outcome) {
        reportNormalBubbles(progress, outcome);
        const percent = progress.total ? Math.round(progress.settled / progress.total * 100) : 0;
        elements.normalGenerationProgressFill.style.width = `${percent}%`;
        elements.normalGenerationProgressTrack.setAttribute("aria-valuenow", String(percent));
        elements.normalGenerationProgressLabel.textContent = `${progress.settled} / ${progress.total} · ${percent}% · ${progress.errors} failed`;

        let message = "Idle";
        let kind = "";
        if (progress.running) {
            message = progress.state === "stopping"
                ? `Stopping · ${progress.settled} / ${progress.total} complete`
                : progress.activePath ? `Generating ${progress.activePath}` : `Generating · ${progress.settled} / ${progress.total} complete`;
            kind = progress.state === "stopping" ? "warning" : "pending";
        } else if (progress.state === "stopped") {
            message = `Paused · ${progress.settled} / ${progress.total} complete · ${progress.pending} waiting`;
            kind = "warning";
        } else if (progress.state === "error") {
            message = `Finished with errors · ${progress.settled} map(s) · ${progress.errors} failed`;
            kind = "error";
        } else if (progress.state === "done" && progress.total) {
            message = `Generated ${progress.settled} normal map(s).`;
            kind = "success";
        }
        elements.normalGenerationStatus.textContent = message;
        elements.normalGenerationStatus.className = `normal-generation-status${kind ? ` ${kind}` : ""}`;
        elements.normalGenerationErrors.replaceChildren(...progress.failures.map((failure) => {
            const entry = document.createElement("li");
            entry.textContent = `${failure.path}: ${failure.message}`;
            return entry;
        }));
        elements.normalGenerationErrors.hidden = !progress.failures.length;
        if (outcome && outcome.type === "success" && detailPanel.currentPath === outcome.item.path) {
            setNormalTuningStatus(`Saved normal map for ${outcome.item.fileName}.`, "success");
        } else if (outcome && outcome.type === "failure" && detailPanel.currentPath === outcome.item.path) {
            const errorMessage = outcome.error && outcome.error.message || String(outcome.error);
            setNormalTuningStatus(`Could not render this image: ${errorMessage}`, "error");
        }
        updateActionAvailability();
    }

    const normalGenerationQueue = createNormalMapQueue({
        generate: generateStandardNormalMap,
        onProgress: renderNormalGenerationProgress,
        cancel: ({ jobId }) => fetch(new URL("/api/cancel", window.location.href), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jobId }),
            keepalive: true
        })
    });

    const analysisQueue = {
        pending: [],
        activeControllers: new Set(),
        activeItems: new Set(),
        running: false,
        stopRequested: false,
        state: "idle",
        total: 0,
        settled: 0,
        errors: 0,
        durations: [],
        settingsSnapshot: null,
        activeTelemetry: new Map(),
        activityTimer: null,

        beginActivity(item) {
            this.activeTelemetry.set(item.path, {
                startedAt: performance.now(),
                firstTokenMs: null,
                phase: "",
                reasoningTokens: 0,
                answerTokens: 0,
                reasoningChunks: 0,
                answerChunks: 0,
                approximate: true
            });
            this.setActivityPhase(item, "loading image");
            if (!this.activityTimer) this.activityTimer = window.setInterval(() => this.renderActivity(), 500);
            this.renderActivity();
        },

        setActivityPhase(item, phase) {
            const activity = this.activeTelemetry.get(item.path);
            if (!activity || activity.phase === phase) return;
            activity.phase = phase;
            diagnosticsStore.append({ timestamp: new Date().toISOString(), path: item.path, event: "phase", phase });
        },

        handleClientEvent(item, event) {
            const activity = this.activeTelemetry.get(item.path);
            if (event.event === "request") this.setActivityPhase(item, "waiting for server / loading model");
            if (event.event === "phase") this.setActivityPhase(item, event.phase);
            if (activity && event.event === "first_token") activity.firstTokenMs = event.timeToFirstTokenMs;
            if (activity && event.event === "stream") {
                if (event.reasoningDelta) activity.reasoningChunks += 1;
                if (event.answerDelta) activity.answerChunks += 1;
                if (activity.approximate) {
                    activity.reasoningTokens = activity.reasoningChunks;
                    activity.answerTokens = activity.answerChunks;
                }
            }
            if (activity && event.event === "usage" && event.usage) {
                const details = event.usage.completion_tokens_details || event.usage.completionTokensDetails || {};
                const reasoning = details.reasoning_tokens ?? event.usage.reasoning_tokens;
                const completion = event.usage.completion_tokens;
                const answer = details.answer_tokens ?? (Number.isFinite(completion) && Number.isFinite(reasoning) ? completion - reasoning : null);
                if (Number.isFinite(reasoning) && Number.isFinite(answer)) {
                    activity.reasoningTokens = reasoning;
                    activity.answerTokens = Math.max(0, answer);
                    activity.approximate = false;
                }
            }
            if (activity && event.event === "finish" && event.usage) {
                activity.reasoningTokens = event.usage.reasoningTokens;
                activity.answerTokens = event.usage.answerTokens;
                activity.approximate = event.usage.approximate;
            }
            if (event.event !== "phase") diagnosticsStore.append(event);
            this.renderActivity();
        },

        renderActivity() {
            const now = performance.now();
            const lines = [...this.activeTelemetry.entries()].map(([path, activity]) => {
                const elapsedSeconds = Math.max(0.1, (now - activity.startedAt) / 1000);
                const totalTokens = activity.reasoningTokens + activity.answerTokens;
                const rate = (totalTokens / elapsedSeconds).toFixed(1);
                const elapsed = Math.floor(elapsedSeconds);
                const firstToken = activity.firstTokenMs === null ? "" : ` · first token ${activity.firstTokenMs} ms`;
                const approximate = activity.approximate ? "~" : "";
                return `${path} · ${activity.phase} · ${approximate}${activity.reasoningTokens} reasoning / ${approximate}${activity.answerTokens} answer · ${rate} tok/s · ${elapsed} s${firstToken}`;
            });
            elements.activeActivityText.textContent = lines.length ? lines.join("\n") : "Waiting for image activity";
        },

        endActivity(item) {
            this.activeTelemetry.delete(item.path);
            if (!this.activeTelemetry.size && this.activityTimer) {
                window.clearInterval(this.activityTimer);
                this.activityTimer = null;
            }
            this.renderActivity();
        },

        updateUi() {
            activityIndicator.setActive(this.running || app.probing);
            if (this.state === "running") {
                elements.jobStatus.textContent = `${this.settled} / ${this.total} complete · ${this.activeItems.size} running · ${this.pending.length} waiting`;
            } else if (this.state === "stopping") {
                elements.jobStatus.textContent = `Stopping · ${this.settled} / ${this.total} complete`;
            } else if (this.state === "stopped") {
                elements.jobStatus.textContent = `Stopped · ${this.settled} / ${this.total} complete · ${this.pending.length} waiting`;
            } else if (this.state === "done" || this.state === "error") {
                elements.jobStatus.textContent = `Done · ${this.total} image(s) · ${this.errors} error(s)`;
            } else {
                elements.jobStatus.textContent = "Idle";
            }
            elements.jobToggle.textContent = this.running ? this.stopRequested ? "Stopping…" : "Stop" : "Start / Resume";
            elements.jobToggle.disabled = this.state === "stopping" || (!this.running && !this.pending.length);
            updateActionAvailability();
            this.renderProgress();
        },

        renderProgress() {
            const percent = this.total ? Math.round((this.settled / this.total) * 100) : 0;
            const remaining = Math.max(0, this.total - this.settled);
            let eta = "—";
            if (remaining && this.durations.length) {
                const average = this.durations.reduce((sum, duration) => sum + duration, 0) / this.durations.length;
                const concurrency = Math.min(Number((this.settingsSnapshot || app.settings).concurrency) || 1, this.total);
                eta = this.formatDuration(average * remaining / Math.max(1, concurrency));
            } else if (remaining && this.state === "running") {
                eta = "calculating…";
            }
            elements.progressFill.style.width = `${percent}%`;
            elements.progressTrack.setAttribute("aria-valuenow", String(percent));
            elements.progressLabel.textContent = `${this.settled} / ${this.total} · ${percent}% · ETA ${eta}`;

            if (this.state === "running") elements.jobState.textContent = "Running";
            else if (this.state === "stopping") elements.jobState.textContent = "Stopping";
            else if (this.state === "stopped") elements.jobState.textContent = `Stopped at ${percent}%`;
            else if (this.state === "error") elements.jobState.textContent = `Errors: ${this.errors}`;
            else if (this.state === "done") elements.jobState.textContent = "Done";
            else elements.jobState.textContent = "Idle";
        },

        formatDuration(durationMs) {
            const seconds = Math.max(1, Math.ceil(durationMs / 1000));
            if (seconds < 60) return `~${seconds} sec`;
            const minutes = Math.ceil(seconds / 60);
            if (minutes < 60) return `~${minutes} min`;
            return `~${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
        },

        startNew(items) {
            if (this.running) return;
            if (this.pending.length && this.state === "stopped" && window.confirm && !window.confirm("Replace the stopped job and discard its remaining queue? Completed catalog entries will be kept.")) return;
            this.pending = [...items];
            this.total = items.length;
            this.settled = 0;
            this.errors = 0;
            this.state = "idle";
            return this.resume();
        },

        async resume() {
            if (this.running || !this.pending.length) return;
            this.settingsSnapshot = { ...app.settings };
            this.running = true;
            this.stopRequested = false;
            this.state = "running";
            diagnosticsStore.beginRun("Analysis", this.total);
            this.updateUi();
            const concurrency = Math.min(4, Math.max(1, Number(this.settingsSnapshot.concurrency) || 1), this.pending.length);
            await Promise.all(Array.from({ length: concurrency }, () => this.worker()));
            const wasStopped = this.stopRequested;
            this.running = false;
            this.stopRequested = false;
            this.state = wasStopped && this.pending.length ? "stopped" : this.errors ? "error" : "done";
            this.updateUi();
            const summary = this.state === "stopped"
                ? `Stopped · ${this.settled}/${this.total} complete · ${this.pending.length} waiting · ${this.errors} error(s)`
                : `${this.state === "error" ? "Finished with errors" : "Done"} · ${this.settled}/${this.total} images complete · ${this.errors} error(s)`;
            diagnosticsStore.finishRun(summary);
        },

        stop() {
            if (!this.running || this.stopRequested) return;
            this.stopRequested = true;
            this.state = "stopping";
            progressBubbleView.stop();
            for (const controller of this.activeControllers) controller.abort();
            this.updateUi();
        },

        async worker() {
            while (!this.stopRequested) {
                const item = this.pending.shift();
                if (!item) return;
                await this.processItem(item);
            }
        },

        async processItem(item) {
            const stageCandidate = hasCommittedMetadata(item);
            this.activeItems.add(item.path);
            item.status = "running";
            if (!stageCandidate) item.record.status = "running";
            this.beginActivity(item);
            galleryView.updateItem(item);
            this.updateUi();
            const startedAt = performance.now();
            let attemptMaxTokens = this.settingsSnapshot.maxTokens;
            try {
                for (let attempt = 0; attempt < MAX_ANALYSIS_ATTEMPTS; attempt += 1) {
                    if (this.stopRequested) {
                        this.requeue(item);
                        return;
                    }
                    const controller = new AbortController();
                    this.activeControllers.add(controller);
                    try {
                        const result = await lmStudioClient.analyze(item, this.settingsSnapshot, controller, {
                            maxTokens: attemptMaxTokens,
                            onEvent: (event) => this.handleClientEvent(item, event)
                        });
                        const analysis = {
                            ...result,
                            model: this.settingsSnapshot.model,
                            analyzedAt: new Date().toISOString(),
                            edited: false,
                            status: "done",
                            fileSize: item.fileSize,
                            lastModified: item.lastModified
                        };
                        if (stageCandidate) {
                            item.candidate = analysis;
                            item.status = "review";
                        } else {
                            Object.assign(item.record, analysis);
                            item.status = "done";
                        }
                        this.settled += 1;
                        this.durations.push(performance.now() - startedAt);
                        if (this.durations.length > 10) this.durations.shift();
                        if (stageCandidate) {
                            this.setActivityPhase(item, "pending review");
                            diagnosticsStore.append({ timestamp: new Date().toISOString(), path: item.path, event: "candidate", phase: "pending review", message: "Re-analysis candidate staged. Saved catalog metadata remains unchanged until Save changes." });
                        } else {
                            directoryCatalog.scheduleSave(500);
                            this.setActivityPhase(item, "saved");
                            diagnosticsStore.append({ timestamp: new Date().toISOString(), path: item.path, event: "saved", phase: "saved", message: "First analysis added to the catalog and scheduled for save." });
                        }
                        galleryView.updateItem(item);
                        galleryView.recordChanged();
                        return;
                    } catch (error) {
                        if (this.stopRequested) {
                            diagnosticsStore.append({ timestamp: new Date().toISOString(), path: item.path, event: "abort", error: error.message || "Request aborted by user.", message: "Image requeued for resume." });
                            this.setActivityPhase(item, "waiting to resume");
                            this.requeue(item);
                            return;
                        }
                        const nextTokenBudget = error.kind === "length" ? Math.min(attemptMaxTokens * 2, 16384) : attemptMaxTokens;
                        const shouldRetry = attempt < MAX_ANALYSIS_RETRIES && (error.kind !== "length" || nextTokenBudget > attemptMaxTokens);
                        if (shouldRetry) {
                            const retryNumber = attempt + 1;
                            diagnosticsStore.append({
                                timestamp: new Date().toISOString(), path: item.path, event: "retry", error: error.message,
                                serverError: error.serverError, status: error.status,
                                attempt: retryNumber, maxAttempts: MAX_ANALYSIS_ATTEMPTS,
                                retryNumber, maxRetries: MAX_ANALYSIS_RETRIES,
                                previousMaxTokens: attemptMaxTokens, maxTokens: nextTokenBudget
                            });
                            if (error.kind === "length") {
                                attemptMaxTokens = nextTokenBudget;
                                this.setActivityPhase(item, "retrying with larger token budget");
                                setFolderStatus(`Attempt ${retryNumber}/${MAX_ANALYSIS_ATTEMPTS} for ${item.path} ran out of tokens; retry ${retryNumber}/${MAX_ANALYSIS_RETRIES} uses ${attemptMaxTokens} max tokens.`, "warning");
                            } else {
                                this.setActivityPhase(item, "retrying");
                                setFolderStatus(`Attempt ${retryNumber}/${MAX_ANALYSIS_ATTEMPTS} failed for ${item.path}; retry ${retryNumber}/${MAX_ANALYSIS_RETRIES} with ${attemptMaxTokens} max tokens.`, "warning");
                            }
                        } else {
                            item.status = item.candidate ? "review" : "error";
                            if (!stageCandidate) item.record.status = "error";
                            this.settled += 1;
                            this.errors += 1;
                            this.durations.push(performance.now() - startedAt);
                            if (this.durations.length > 10) this.durations.shift();
                            if (!stageCandidate) directoryCatalog.scheduleSave(500);
                            const retryNote = error.kind === "length" && nextTokenBudget <= attemptMaxTokens ? " The token budget is already at its 16384 cap, so the identical request was not repeated." : "";
                            setFolderStatus(`Analysis failed for ${item.path} on attempt ${attempt + 1}/${MAX_ANALYSIS_ATTEMPTS}: ${error.message}${retryNote} Continuing with the next image.`, "warning");
                            diagnosticsStore.append({
                                timestamp: new Date().toISOString(), path: item.path, event: "error", error: error.message,
                                serverError: error.serverError, status: error.status, finishReason: error.finishReason,
                                usage: error.usage, rawResponse: error.rawResponse,
                                attempt: attempt + 1, maxAttempts: MAX_ANALYSIS_ATTEMPTS, attemptMaxTokens
                            });
                            this.setActivityPhase(item, "error");
                            galleryView.updateItem(item);
                            galleryView.recordChanged();
                            return;
                        }
                    } finally {
                        this.activeControllers.delete(controller);
                    }
                }
            } finally {
                this.activeItems.delete(item.path);
                this.endActivity(item);
                galleryView.updateItem(item);
                this.updateUi();
            }
        },

        requeue(item) {
            const stageCandidate = hasCommittedMetadata(item);
            item.status = item.candidate ? "review" : "pending";
            if (!stageCandidate) item.record.status = "pending";
            this.pending.unshift(item);
            if (!stageCandidate) directoryCatalog.scheduleSave(500);
            galleryView.updateItem(item);
            galleryView.recordChanged();
        }
    };

    function hasCommittedMetadata(item) {
        return Boolean(item && item.record && (item.record.analyzedAt || item.record.edited));
    }

    function updateActionAvailability() {
        const normalQueueHasPending = normalGenerationQueue.pending.length > 0;
        const canQueue = Boolean(directoryCatalog.handle) && !analysisQueue.running && !normalGenerationQueue.running && !app.loadingDirectory && !app.probing && !app.scanningQuality && !app.movingRejected && !app.exportingNormalMaps;
        const canChangeFolder = !analysisQueue.running && !normalGenerationQueue.running && !app.loadingDirectory && !app.probing && !app.scanningQuality && !app.movingRejected && !app.exportingNormalMaps;
        const selected = directoryCatalog.items.filter((item) => galleryView.selectedPaths.has(item.path) && item.supported);
        const supported = directoryCatalog.items.filter((item) => item.supported);
        elements.openFolder.disabled = !canChangeFolder || !window.isSecureContext || typeof window.showDirectoryPicker !== "function";
        elements.restoreFolder.disabled = !canChangeFolder || !app.rememberedDirectory || elements.openFolder.disabled;
        elements.includeSubfolders.disabled = !canChangeFolder;
        elements.scanQuality.disabled = !canChangeFolder || !directoryCatalog.handle || !supported.length;
        elements.moveSelectedRejected.disabled = !canChangeFolder || !selected.length;
        elements.deleteSelected.disabled = !canChangeFolder || !selected.length;
        elements.deleteDetail.disabled = !canChangeFolder || !detailPanel.currentPath;
        elements.analyzeSelected.textContent = `Analyze selected${selected.length ? ` (${selected.length})` : ""}`;
        elements.analyzeSelected.disabled = !canQueue || !selected.length;
        elements.analyzeUnanalyzed.disabled = !canQueue || !supported.some((item) => !item.candidate && (item.status !== "done" || !item.record.analyzedAt));
        elements.reanalyzeAll.disabled = !canQueue || !supported.length;
        elements.generateNormalSelected.disabled = !canQueue || !selected.length;
        elements.generateNormalAll.disabled = !canQueue || !supported.length;
        elements.exportGodotTextures.disabled = app.exportingNormalMaps || !selected.length;
        const openItem = directoryCatalog.items.find((item) => item.path === detailPanel.currentPath);
        elements.exportGodotDetail.disabled = app.exportingNormalMaps || !openItem || !openItem.supported;
        elements.exportCsv.disabled = !directoryCatalog.handle || !directoryCatalog.items.length;
        const queueRunning = analysisQueue.running || normalGenerationQueue.running;
        const queueStopping = analysisQueue.state === "stopping" || normalGenerationQueue.state === "stopping";
        elements.jobToggle.textContent = app.aiReview ? "Stop AI review" : queueRunning ? queueStopping ? "Stopping…" : "Stop" : "Start / Resume";
        elements.jobToggle.disabled = app.aiReview ? app.aiReview.signal.aborted : app.probing || app.scanningQuality || app.movingRejected || queueStopping || (!queueRunning && (app.exportingNormalMaps || !analysisQueue.pending.length && !normalQueueHasPending && !startTargets().length));
        elements.probeThinking.disabled = app.probing || app.scanningQuality || app.movingRejected || analysisQueue.running || app.loadingDirectory || elements.testConnection.disabled || !directoryCatalog.handle || !app.settings.model || !supported.length;
        const detailItem = directoryCatalog.items.find((item) => item.path === detailPanel.currentPath);
        if (detailItem) detailPanel.setBusy(detailItem.status === "running");
    }

    function queueForAnalysis(items) {
        if (app.movingRejected) {
            setRejectionStatus("Wait for the selected-image move to finish before starting model analysis.", "warning");
            return;
        }
        if (app.scanningQuality) {
            setQualityScanStatus("Wait for the local quality scan to finish before starting model analysis.", "warning");
            return;
        }
        if (!directoryCatalog.handle) {
            setFolderStatus("Choose a texture folder before starting image analysis.", "warning");
            return;
        }
        app.persist();
        if (!app.settings.model) {
            setNotice(elements.connectionMessage, "Choose a model from the Vision model list before starting analysis.", "warning");
            return;
        }
        if (!items.length) {
            setFolderStatus("There are no matching supported images to analyze.", "warning");
            return;
        }
        analysisQueue.startNew(items);
    }

    function queueForNormalGeneration(items, parameters = batchNormalParameters()) {
        if (!directoryCatalog.handle || analysisQueue.running || normalGenerationQueue.running || app.exportingNormalMaps) return;
        const supported = items.filter((item) => item.supported);
        if (!supported.length) return;
        return normalGenerationQueue.startNew(supported, parameters).catch((error) => {
            elements.normalGenerationStatus.textContent = `Normal-map queue failed: ${error.message || error}`;
            elements.normalGenerationStatus.className = "normal-generation-status error";
        });
    }

    // What Start renders when nothing is waiting: the checked images, or every image without a map.
    function startTargets() {
        if (!directoryCatalog.handle) return [];
        const supported = directoryCatalog.items.filter((item) => item.supported);
        const selected = supported.filter((item) => galleryView.selectedPaths.has(item.path));
        return (selected.length ? selected : supported).filter((item) => !validNormalMapForItem(item));
    }

    // Both "Export to Zip" buttons share one saved choice of maps.
    const GODOT_MAPS_KEY = "texture-catalog-godot-maps";
    const godotMapBoxes = {
        overview: { albedo: elements.godotOverviewAlbedo, normal: elements.godotOverviewNormal, height: elements.godotOverviewHeight, ao: elements.godotOverviewAo },
        detail: { albedo: elements.godotDetailAlbedo, normal: elements.godotDetailNormal, height: elements.godotDetailHeight, ao: elements.godotDetailAo }
    };

    function loadGodotMapChoices() {
        try {
            return normalizeGodotMaps(JSON.parse(window.localStorage.getItem(GODOT_MAPS_KEY) || "null"));
        } catch {
            return normalizeGodotMaps(null);
        }
    }

    function currentGodotMapChoices(set = "overview") {
        const boxes = godotMapBoxes[set];
        return normalizeGodotMaps(Object.fromEntries(GODOT_MAP_KINDS.map((kind) => [kind, boxes[kind].checked])));
    }

    function setGodotMapChoices(choices) {
        for (const boxes of Object.values(godotMapBoxes)) {
            for (const kind of GODOT_MAP_KINDS) boxes[kind].checked = choices[kind];
        }
    }

    function saveGodotMapChoices(choices) {
        try {
            window.localStorage.setItem(GODOT_MAPS_KEY, JSON.stringify(choices));
        } catch {
            // Storage unavailable: the choice still holds until the page is reloaded.
        }
    }

    setGodotMapChoices(loadGodotMapChoices());

    // The ZIP folder is one saved value for both "Export to Zip" buttons. It defaults to assets/textures.
    const GODOT_ROOT_KEY = "texture-catalog-godot-root";
    const godotRootFields = [elements.godotOverviewRoot, elements.godotDetailRoot];
    function loadGodotRoot() {
        try {
            return normalizeGodotRoot(window.localStorage.getItem(GODOT_ROOT_KEY));
        } catch {
            return DEFAULT_GODOT_ROOT;
        }
    }
    function currentGodotRoot() {
        return normalizeGodotRoot(godotRootFields[0].value);
    }
    function setGodotRoot(root) {
        for (const field of godotRootFields) field.value = root;
    }
    setGodotRoot(loadGodotRoot());
    for (const field of godotRootFields) {
        field.addEventListener("change", () => {
            const root = normalizeGodotRoot(field.value);
            setGodotRoot(root);
            try {
                window.localStorage.setItem(GODOT_ROOT_KEY, root);
            } catch {
                // Storage unavailable: the folder still holds until the page is reloaded.
            }
        });
    }
    for (const [set, boxes] of Object.entries(godotMapBoxes)) {
        for (const box of Object.values(boxes)) {
            box.addEventListener("change", () => {
                const choices = currentGodotMapChoices(set);
                setGodotMapChoices(choices);
                saveGodotMapChoices(choices);
            });
        }
    }

    async function albedoPngBytes(item) {
        const file = await item.fileHandle.getFile();
        if (file.size !== item.fileSize || file.lastModified !== item.lastModified) {
            throw new Error(`${item.fileName} changed after the folder scan. Rescan the folder before exporting it.`);
        }
        if (/\.png$/i.test(item.fileName)) return new Uint8Array(await file.arrayBuffer());
        const bitmap = await createImageBitmap(file);
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
        bitmap.close();
        const blob = await canvas.convertToBlob({ type: "image/png" });
        return new Uint8Array(await blob.arrayBuffer());
    }

    async function exportGodotTextures(items, button, filename = "godot-textures.zip") {
        if (app.exportingNormalMaps) return;
        if (!items.length) {
            setNormalExportStatus("No images are selected for this export.", "warning");
            return;
        }
        app.exportingNormalMaps = true;
        button.disabled = true;
        const job = startJobBubble("Godot ZIP export");
        setButtonBusy(button, true, "Preparing Godot ZIP");
        setNormalExportStatus(`Preparing ${items.length} Godot texture folder(s)…`, "pending");
        updateActionAvailability();
        try {
            const bytes = await createGodotTextureZip(items.map((item) => {
                const normalMap = validNormalMapForItem(item);
                return {
                    fileName: item.fileName,
                    record: item.record,
                    normalUrl: normalMap ? normalMap.normalUrl : null,
                    heightUrl: normalMap ? normalMap.heightUrl : null,
                    aoUrl: normalMap ? normalMap.aoUrl : null,
                    readAlbedo: () => albedoPngBytes(item)
                };
            }), { maps: currentGodotMapChoices(), root: currentGodotRoot(), onItem: (done, total) => job.step(done, total) });
            downloadBytes(bytes, filename, "application/zip");
            void keepExport(bytes, filename);
            setNormalExportStatus(`Downloaded ${filename} with ${items.length} texture folder(s).`, "success");
            job.end(`Godot ZIP export done · ${items.length} folder(s)`, "Godot ZIP export done");
        } catch (error) {
            job.end(`Godot ZIP export failed: ${error.message || error}`, "Godot ZIP export failed");
            setNormalExportStatus(`Could not export for Godot: ${error.message || error}`, "error");
        } finally {
            app.exportingNormalMaps = false;
            setButtonBusy(button, false);
            updateActionAvailability();
        }
    }

    function persistCustomNormalPresets(presets) {
        customNormalPresets = saveCustomPresets(presets, window.localStorage);
        return customNormalPresets;
    }

    function saveNormalPreset() {
        try {
            const selectedItem = directoryCatalog.items.find((item) => item.path === detailPanel.currentPath);
            const selectedPreset = findNormalPreset(selectedNormalPresetId);
            const own = customNormalPresets.find((preset) => preset.id === selectedNormalPresetId);
            const { parameters, warnings } = readNormalParameters(selectedItem, selectedPreset && selectedPreset.parameters);
            const result = upsertCustomPreset(customNormalPresets, {
                id: own ? own.id : "",
                name: elements.normalPresetName.value,
                parameters,
                reservedNames: [STANDARD_PRESET, ...helperNormalPresets].map((preset) => preset.name)
            });
            persistCustomNormalPresets(result.presets);
            selectedNormalPresetId = result.preset.id;
            renderNormalPresetOptions();
            setNormalPresetStatus(`Saved custom preset “${result.preset.name}”.`, "success");
            setNormalTuningStatus(warnings.length ? `Adjusted out-of-range values: ${warnings.join(" ")}` : "", warnings.length ? "warning" : "");
        } catch (error) {
            setNormalPresetStatus(`Could not save custom preset: ${error.message || error}`, "error");
        }
    }

    function removeNormalPreset() {
        const preset = customNormalPresets.find((candidate) => candidate.id === selectedNormalPresetId);
        if (!preset) return;
        if (window.confirm && !window.confirm(`Delete the “${preset.name}” custom preset?`)) return;
        try {
            persistCustomNormalPresets(deleteCustomPreset(customNormalPresets, preset.id));
            selectedNormalPresetId = STANDARD_PRESET.id;
            renderNormalPresetOptions();
            setNormalParameterValues(STANDARD_PRESET.parameters);
            setNormalPresetStatus(`Deleted custom preset “${preset.name}”.`, "success");
        } catch (error) {
            setNormalPresetStatus(`Could not delete custom preset: ${error.message || error}`, "error");
        }
    }

    function exportCustomNormalPresets() {
        try {
            const json = serializeCustomPresets(customNormalPresets);
            downloadBytes(new TextEncoder().encode(json), "normal-map-presets.json", "application/json");
            setNormalPresetStatus(`Exported ${customNormalPresets.length} custom preset(s) as JSON.`, "success");
        } catch (error) {
            setNormalPresetStatus(`Could not export custom presets: ${error.message || error}`, "error");
        }
    }

    async function runLocalQualityScan() {
        if (app.scanningQuality || app.movingRejected || app.loadingDirectory || app.probing || analysisQueue.running) return;
        const items = directoryCatalog.items.filter((item) => item.supported);
        if (!directoryCatalog.handle || !items.length) {
            setQualityScanStatus("Open a folder with supported images before scanning.", "warning");
            return;
        }
        app.scanningQuality = true;
        setQualityScanStatus(`Scanning 0 of ${items.length} images…`, "pending");
        updateActionAvailability();
        try {
            progressBubbleView.begin();
            progressBubbleView.append(`Quality scan · ${items.length} images`, "record");
            const step = Math.max(1, Math.ceil(items.length / 10));
            const findings = await scanImages(items, ({ completed, total }) => {
                if (completed < total && completed % step === 0) progressBubbleView.append(`Scan ${completed}/${total}`, "record");
                if (completed === total || completed % 10 === 0) setQualityScanStatus(`Scanning ${completed} of ${total} images…`, "pending");
            });
            for (const item of items) {
                const ai = validAiReview(item);
                if (ai && findings[item.path]) findings[item.path].ai = ai;
            }
            directoryCatalog.setQualityResults(findings);
            galleryView.render(directoryCatalog.items);
            const current = directoryCatalog.items.find((item) => item.path === detailPanel.currentPath);
            if (current) elements.detailQuality.textContent = qualitySummary(current);
            const flagged = Object.values(findings).filter((finding) => Array.isArray(finding.flags) && finding.flags.length).length;
            progressBubbleView.finish(`Quality scan done, ${flagged} flagged`, `Scan done · ${flagged} flagged`);
            try {
                await directoryCatalog.saveQualityNow();
                setQualityScanStatus(`Scanned ${items.length} images; ${flagged} flagged. Use the Quality check filter below to see them.`, "success");
            } catch (error) {
                setQualityScanStatus(`Scanned ${items.length} images; ${flagged} flagged, but _quality.json could not be saved: ${error.message}`, "error");
                return;
            }
            if (elements.aiQualityCheck.checked) await runAiReview(items, `Scanned ${items.length} images; ${flagged} flagged.`);
        } catch (error) {
            progressBubbleView.finish(`Quality scan failed: ${error.message}`, "Scan failed");
            setQualityScanStatus(`Local quality scan failed: ${error.message}`, "error");
        } finally {
            app.scanningQuality = false;
            updateActionAvailability();
        }
    }

    async function runAiReview(items, scanSummary) {
        app.persist();
        const settings = { ...app.settings };
        if (!settings.model) {
            setQualityScanStatus(`${scanSummary} AI review skipped: choose a vision model under LM Studio first.`, "warning");
            return;
        }
        // Unreadable files cannot be sent. Scores from the same model for an unchanged file are kept.
        const flagged = items.filter((item) => item.quality && item.quality.readable && qualityFlagsForItem(item).length);
        const todo = flagged.filter((item) => validAiReview(item)?.model !== settings.model);
        if (!todo.length) {
            setQualityScanStatus(`${scanSummary} AI review: nothing new to review.`, "success");
            return;
        }
        const run = new AbortController();
        app.aiReview = run;
        updateActionAvailability();
        diagnosticsStore.beginRun("AI quality review", todo.length);
        const queue = [...todo];
        let done = 0;
        let failed = 0;
        let failedInARow = 0;
        let stopReason = "";
        let saveError = "";
        const save = async () => {
            try {
                await directoryCatalog.saveQualityNow();
                saveError = "";
            } catch (error) {
                saveError = ` _quality.json could not be saved: ${error.message}`;
            }
        };
        const worker = async () => {
            while (!run.signal.aborted && queue.length) {
                const item = queue.shift();
                setQualityScanStatus(`AI review ${done + failed + 1} of ${todo.length}: ${item.path}`, "pending");
                const controller = new AbortController();
                const stop = () => controller.abort(run.signal.reason);
                run.signal.addEventListener("abort", stop);
                try {
                    const review = await reviewImage({
                        client: lmStudioClient, item, finding: item.quality, settings, thinkingVariants: THINKING_VARIANTS, controller,
                        onEvent: (event) => { if (!["phase", "stream"].includes(event.event)) diagnosticsStore.append(event); }
                    });
                    const finding = { ...item.quality, ai: { ...review, model: settings.model, fileSize: item.fileSize, lastModified: item.lastModified } };
                    directoryCatalog.setQualityResults({ [item.path]: finding });
                    done += 1;
                    progressBubbleView.append(`AI review ${done + failed}/${todo.length}`, "record");
                    failedInARow = 0;
                    if (done % 10 === 0) await save();
                } catch (error) {
                    if (run.signal.aborted) break;
                    failed += 1;
                    failedInARow += 1;
                    diagnosticsStore.append({ timestamp: new Date().toISOString(), path: item.path, event: "error", error: error.message });
                    // An unreachable server would fail every remaining image the same way.
                    if (error.kind === "network" || failedInARow >= 3) {
                        stopReason = error.message;
                        run.abort();
                    }
                } finally {
                    run.signal.removeEventListener("abort", stop);
                }
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.min(settings.concurrency, todo.length) }, worker));
            if (done) await save();
        } finally {
            app.aiReview = null;
            const outcome = stopReason ? `stopped after an error: ${stopReason}` : run.signal.aborted ? "stopped" : "finished";
            const summary = `AI review ${outcome}: ${done} of ${todo.length} scored${failed ? `, ${failed} failed (see Analysis log)` : ""}.`;
            progressBubbleView.terminalShown = false;
            diagnosticsStore.finishRun(summary);
            galleryView.render(directoryCatalog.items);
            const current = directoryCatalog.items.find((item) => item.path === detailPanel.currentPath);
            if (current) elements.detailQuality.textContent = qualitySummary(current);
            setQualityScanStatus(`${scanSummary} ${summary}${saveError}`, saveError || stopReason ? "error" : failed || run.signal.aborted ? "warning" : "success");
        }
    }

    async function moveSelectedToRejected() {
        if (app.movingRejected || app.scanningQuality || app.loadingDirectory || app.probing || analysisQueue.running) return;
        const paths = [...galleryView.selectedPaths].filter((path) => directoryCatalog.items.some((item) => item.path === path && item.supported));
        if (!paths.length || !directoryCatalog.handle) return;
        const selectedItems = directoryCatalog.items.filter((item) => paths.includes(item.path));
        if (selectedItems.some((item) => item.candidate)) {
            setRejectionStatus("Save or discard pending re-analysis candidates before moving selected images.", "warning");
            return;
        }
        if (detailPanel.dirty && paths.includes(detailPanel.currentPath)) {
            setRejectionStatus("Save or discard the selected image’s unsaved detail edits before moving it.", "warning");
            return;
        }
        if (!window.confirm) {
            setRejectionStatus("This browser does not provide confirmation dialogs; no files were moved.", "error");
            return;
        }
        if (!window.confirm(`Move ${paths.length} selected image(s) into _rejected, preserving their relative paths? No files will be permanently deleted.`)) return;

        app.movingRejected = true;
        const job = startJobBubble("Move to _rejected");
        setButtonBusy(elements.moveSelectedRejected, true, "Moving selected images to _rejected");
        setRejectionStatus("Moving selected images and verifying destination copies…", "pending");
        updateActionAvailability();
        try {
            const result = await directoryCatalog.moveToRejected(paths);
            const moved = result.outcomes.filter((outcome) => outcome.moved);
            const failed = result.outcomes.filter((outcome) => !outcome.moved);
            for (const outcome of moved) galleryView.selectedPaths.delete(outcome.path);
            galleryView.render(directoryCatalog.items);
            const report = [`Moved ${moved.length} of ${paths.length} selected image(s) to _rejected.`];
            for (const outcome of result.outcomes) report.push(`${outcome.moved ? "Moved" : "Not moved"} · ${outcome.path}: ${outcome.message}`);
            for (const error of result.persistenceErrors) report.push(`Could not save ${error.store}: ${error.message}`);
            const hasErrors = failed.length > 0 || result.persistenceErrors.length > 0;
            setRejectionStatus(report.join("\n"), hasErrors ? "error" : "success");
            job.end(`${hasErrors ? "Finished with errors" : "Done"} · ${moved.length}/${paths.length} moved`, hasErrors ? "Move errors" : "Move done");
        } catch (error) {
            job.end(`Move failed: ${error.message}`, "Move failed");
            setRejectionStatus(`Move operation failed: ${error.message}. Source images were not intentionally removed.`, "error");
        } finally {
            app.movingRejected = false;
            setButtonBusy(elements.moveSelectedRejected, false);
            updateActionAvailability();
        }
    }

    function askToDelete(paths) {
        const images = paths.filter((path) => directoryCatalog.items.some((item) => item.path === path));
        if (!images.length) return;
        app.pendingDeletion = images;
        const names = images.slice(0, 5).join(", ") + (images.length > 5 ? ` and ${images.length - 5} more` : "");
        elements.deleteMessage.textContent = `Delete ${images.length} image(s)? ${names}\n\nThis removes the file(s) from your folder for good. They do not go to the recycle bin. Their entries in catalog.json and _quality.json and the normal maps the catalog generated for them are removed too.`;
        elements.deleteDialog.showModal();
    }

    function cancelDeletion() {
        app.pendingDeletion = [];
        elements.deleteDialog.close();
    }

    // Returns an error text, or "" when the helper removed the runs.
    async function deleteNormalMaps(runIds) {
        if (!runIds.length) return "";
        try {
            const response = await fetch(new URL("/api/delete-runs", window.location.href), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ runIds })
            });
            return response.ok ? "" : `the local helper returned HTTP ${response.status}.`;
        } catch (error) {
            return `the local helper is not reachable (${error.message}).`;
        }
    }

    async function confirmDeletion() {
        const paths = app.pendingDeletion;
        cancelDeletion();
        if (!paths.length || app.movingRejected || app.scanningQuality || app.loadingDirectory || analysisQueue.running || normalGenerationQueue.running) return;
        // The move flag already locks everything else that touches the folder.
        app.movingRejected = true;
        updateActionAvailability();
        setRejectionStatus("Deleting…", "pending");
        const job = startJobBubble("Delete images");
        try {
            const result = await directoryCatalog.deleteImages(paths);
            const gone = new Set(result.outcomes.filter((outcome) => outcome.deleted).map((outcome) => outcome.path));
            for (const path of gone) galleryView.selectedPaths.delete(path);
            analysisQueue.pending = analysisQueue.pending.filter((item) => !gone.has(item.path));
            normalGenerationQueue.pending = normalGenerationQueue.pending.filter((item) => !gone.has(item.path));
            if (gone.has(detailPanel.currentPath)) detailPanel.close(true);
            galleryView.render(directoryCatalog.items);
            const report = [`Deleted ${gone.size} of ${paths.length} image(s).`];
            for (const outcome of result.outcomes.filter((entry) => !entry.deleted)) report.push(`Not deleted · ${outcome.path}: ${outcome.message}`);
            for (const error of result.persistenceErrors) report.push(`Could not save ${error.store}: ${error.message}`);
            const mapError = await deleteNormalMaps(result.outcomes.flatMap((outcome) => outcome.runIds || []));
            if (mapError) report.push(`The generated normal maps could not be removed: ${mapError}`);
            const hasErrors = gone.size < paths.length || result.persistenceErrors.length || mapError;
            setRejectionStatus(report.join("\n"), hasErrors ? "error" : "success");
            job.end(`${hasErrors ? "Finished with errors" : "Done"} · ${gone.size}/${paths.length} deleted`, hasErrors ? "Delete errors" : "Delete done");
        } catch (error) {
            job.end(`Delete failed: ${error.message}`, "Delete failed");
            setRejectionStatus(`Delete failed: ${error.message}`, "error");
        } finally {
            app.movingRejected = false;
            updateActionAvailability();
        }
    }

    function csvField(value) {
        const text = Array.isArray(value) ? value.join("; ") : String(value ?? "");
        return `"${text.replace(/"/g, '""')}"`;
    }

    function exportCatalogCsv() {
        const columns = ["relative_path", "filename", "description", "category", "tags", "material", "usefulnessScore", "usefulnessReason", "map_type", "tileable", "colors", "model", "analyzedAt", "edited", "status", "fileSize", "lastModified"];
        const rows = [columns.map(csvField).join(",")];
        for (const item of directoryCatalog.items) {
            const record = item.record;
            rows.push([
                item.path, record.filename, record.description, record.category, record.tags, record.material,
                record.usefulnessScore, record.usefulnessReason, record.map_type, record.tileable, record.colors, record.model, record.analyzedAt,
                record.edited, record.status, record.fileSize, record.lastModified
            ].map(csvField).join(","));
        }
        const blob = new Blob([`\uFEFF${rows.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        const folderName = (directoryCatalog.handle && directoryCatalog.handle.name || "texture-catalog").replace(/[<>:"/\\|?*]+/g, "-");
        link.href = url;
        link.download = `${folderName}-catalog.csv`;
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setFolderStatus(`Exported ${directoryCatalog.items.length} catalog row(s) to CSV.`, "success");
    }

    function probeTokenText(value, approximate) {
        return Number.isFinite(value) ? `${approximate ? "~" : ""}${value}` : "—";
    }

    function renderProbeResults(results, selectedKey) {
        elements.probeResultsBody.replaceChildren();
        for (const result of results) {
            const row = document.createElement("tr");
            const choiceCell = document.createElement("td");
            if (result.variantKey === "baseline" || (result.supported && result.parseValid)) {
                const radio = document.createElement("input");
                radio.type = "radio";
                radio.name = "verified-thinking-choice";
                radio.value = result.variantKey;
                radio.checked = result.variantKey === selectedKey;
                radio.setAttribute("aria-label", `Select ${result.label} as the Thinking default`);
                radio.addEventListener("change", () => {
                    if (!radio.checked) return;
                    app.probeSelectedVariant = result.variantKey;
                    elements.confirmThinkingVariant.disabled = false;
                    elements.probeSelectionHint.textContent = result.variantKey === "baseline"
                        ? "Auto will send no thinking-specific parameter. Confirm to keep Auto as the default."
                        : result.selectionEligible
                            ? `${result.label} is selected and reduced reasoning in the probe; confirm to use it for ${app.settings.model}.`
                            : `${result.label} returned valid JSON but did not reduce reasoning; confirm only if you still want it as the default.`;
                });
                choiceCell.append(radio);
            } else {
                choiceCell.textContent = "—";
            }
            row.append(choiceCell);

            const values = [
                result.label,
                result.status === null ? "—" : String(result.status),
                probeTokenText(result.reasoningTokens, result.approximate),
                probeTokenText(result.answerTokens, result.approximate),
                result.finishReason || "—",
                Number.isFinite(result.firstTokenMs) ? `${result.firstTokenMs} ms` : "—",
                result.parseValid === null ? "—" : result.parseValid ? "Valid" : "Invalid"
            ];
            for (const value of values) {
                const cell = document.createElement("td");
                cell.textContent = value;
                row.append(cell);
            }
            const statusCell = document.createElement("td");
            statusCell.className = result.supported ? "probe-supported" : "probe-failed";
            const statusText = result.supported
                ? result.selectionEligible ? "Supported · lower reasoning" : result.parseValid ? "Supported · no reduction" : "Supported · JSON invalid"
                : result.status && result.status >= 400 ? "Not supported" : "Request failed";
            statusCell.textContent = result.error ? `${statusText}: ${result.error}` : statusText;
            row.append(statusCell);
            elements.probeResultsBody.append(row);
        }
        elements.probeResults.hidden = false;
        elements.confirmThinkingVariant.disabled = !selectedKey;
        const selected = results.find((result) => result.variantKey === selectedKey);
        elements.probeSelectionHint.textContent = selected && selected.variantKey !== "baseline"
            ? `Best valid option with reduced reasoning preselected: ${selected.label}. Confirm to change the Thinking default.`
            : "No disable-thinking variant returned valid JSON with fewer reasoning tokens than baseline. Auto remains selected.";
    }

    const app = {
        settings: settingsStore.read(),
        rememberedDirectory: null,
        scanningQuality: false,
        aiReview: null,
        pendingDeletion: [],
        movingRejected: false,
        exportingNormalMaps: false,
        probing: false,
        probeSelectedVariant: "",
        probeEligibleVariants: [],
        probeSelectableVariants: [],

        persist() {
            const nextServerUrl = elements.serverUrl.value.trim();
            const nextModel = elements.modelSelect.value;
            if (nextServerUrl !== this.settings.serverUrl || nextModel !== this.settings.model) {
                this.settings.verifiedThinkingVariant = "";
                this.settings.verifiedThinkingModel = "";
                if (elements.thinkingMode.value === "disable") elements.thinkingMode.value = "auto";
                elements.thinkingHint.textContent = "The server or model changed. Run the thinking probe again before disabling thinking.";
                elements.probeResults.hidden = true;
                setProbeStatus("");
                elements.confirmThinkingVariant.disabled = true;
                this.probeSelectedVariant = "";
                this.probeEligibleVariants = [];
                this.probeSelectableVariants = [];
            }
            this.settings = normalizeSettings({
                serverUrl: elements.serverUrl.value,
                model: elements.modelSelect.value,
                systemPrompt: elements.systemPrompt.value,
                outputLanguage: elements.outputLanguage.value,
                concurrency: elements.concurrency.value,
                maxImageSize: elements.maxImageSize.value,
                maxTokens: elements.maxTokens.value,
                thinkingMode: elements.thinkingMode.value,
                verifiedThinkingVariant: this.settings.verifiedThinkingVariant,
                verifiedThinkingModel: this.settings.verifiedThinkingModel,
                includeSubfolders: elements.includeSubfolders.checked,
                soapBubblesEnabled: elements.soapBubblesEnabled.checked
            });
            settingsStore.write(this.settings);
        },

        restoreSettings() {
            elements.serverUrl.value = this.settings.serverUrl;
            elements.systemPrompt.value = this.settings.systemPrompt;
            elements.outputLanguage.value = this.settings.outputLanguage;
            elements.concurrency.value = String(this.settings.concurrency);
            elements.maxImageSize.value = String(this.settings.maxImageSize);
            elements.maxTokens.value = String(this.settings.maxTokens);
            elements.thinkingMode.value = this.settings.thinkingMode;
            elements.thinkingHint.textContent = this.settings.verifiedThinkingVariant && this.settings.verifiedThinkingModel === this.settings.model
                ? `Only the verified ${this.settings.verifiedThinkingVariant} variant is sent when disable thinking is selected.`
                : this.settings.thinkingMode === "disable"
                    ? "No variant has been verified for this model, so no thinking-specific parameter will be sent. Run the in-app probe first."
                    : "Auto sends no thinking-specific parameter. Disabling remains inactive until a variant is verified by the in-app probe.";
            elements.includeSubfolders.checked = this.settings.includeSubfolders;
            elements.soapBubblesEnabled.checked = this.settings.soapBubblesEnabled;
            progressBubbleView.setEnabled(this.settings.soapBubblesEnabled);
            renderModels([], new Map(), this.settings.model);
            syncConnectionSettingsPanel(true);
        },

        async probeThinkingSettings() {
            if (this.probing || this.scanningQuality || this.movingRejected || analysisQueue.running || elements.testConnection.disabled) return;
            this.persist();
            const item = directoryCatalog.items.find((candidate) => candidate.supported);
            if (!item || !this.settings.model) {
                setProbeStatus("Open a folder with a supported image and choose a model before probing.");
                return;
            }
            const settings = { ...this.settings };
            let baseUrl;
            try {
                baseUrl = normalizedBaseUrl(settings.serverUrl);
            } catch (error) {
                setProbeStatus(`Could not run the thinking probe: ${error.message}`);
                return;
            }
            const imageSize = settings.maxImageSize;
            const target = { serverUrl: baseUrl, model: settings.model };
            const results = [];
            let probeFailureCount = 0;
            this.probing = true;
            this.probeSelectedVariant = "";
            this.probeEligibleVariants = [];
            this.probeSelectableVariants = [];
            this.probeTarget = target;
            diagnosticsStore.beginRun("Thinking probe", THINKING_PROBE_VARIANTS.length);
            elements.probeResults.hidden = true;
            elements.confirmThinkingVariant.disabled = true;
            elements.probeResultsBody.replaceChildren();
            setProbeStatus(`Preparing image preview for ${item.path}`, "pending");
            setButtonBusy(elements.probeThinking, true, "Probing thinking settings");
            elements.serverUrl.disabled = true;
            elements.modelSelect.disabled = true;
            elements.testConnection.disabled = true;
            activityIndicator.setActive(true);
            elements.activeActivityText.textContent = `${item.path} · Probe · preparing image`;
            updateActionAvailability();

            try {
                const imageUrl = await createJpegDataUrl(item, imageSize);
                const imageBase64 = imageUrl.slice(imageUrl.indexOf(",") + 1);
                const imageSizeBytes = Math.max(0, Math.floor(imageBase64.length * 3 / 4) - (imageBase64.endsWith("==") ? 2 : imageBase64.endsWith("=") ? 1 : 0));
                const baseRequest = {
                    model: settings.model,
                    messages: [
                        {
                            role: "system",
                            content: `${settings.systemPrompt.replaceAll("{language}", settings.outputLanguage)}\n\nOutput language: ${settings.outputLanguage}. Return only one JSON object matching the requested fields; do not include markdown or commentary. Set usefulnessScore to an integer from 1 (not useful) to 5 (highly useful). Set usefulnessReason to a concise, single-line explanation grounded in the image.`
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
                    max_tokens: 1024,
                    stream: true,
                    stream_options: { include_usage: true },
                    response_format: {
                        type: "json_schema",
                        json_schema: { name: "texture_analysis", strict: true, schema: ANALYSIS_SCHEMA }
                    }
                };

                for (let index = 0; index < THINKING_PROBE_VARIANTS.length; index += 1) {
                    const variant = THINKING_PROBE_VARIANTS[index];
                    setProbeStatus(`Probe ${index + 1} of ${THINKING_PROBE_VARIANTS.length}: ${variant.label} · ${item.path}`, "pending");
                    elements.activeActivityText.textContent = `${item.path} · Probe · ${variant.label} · waiting for server / loading model`;
                    const probeStartedAt = performance.now();
                    const requestBody = JSON.parse(JSON.stringify(baseRequest));
                    applyThinkingVariant(requestBody, variant.thinkingVariant);
                    const controller = new AbortController();
                    const timeout = window.setTimeout(() => {
                        const timeoutError = new Error(`The probe request timed out after 300 seconds for model ${settings.model}.`);
                        timeoutError.name = "TimeoutError";
                        controller.abort(timeoutError);
                    }, 300000);
                    let reasoningChunks = 0;
                    let answerChunks = 0;
                    let firstTokenMs = null;
                    try {
                        const stream = await lmStudioClient.streamCompletion(baseUrl, requestBody, controller, {
                            path: item.path,
                            thinkingLabel: variant.key,
                            requestSummary: {
                                model: settings.model,
                                image: item.path,
                                imageSize: `${imageSizeBytes} bytes JPEG payload`,
                                max_tokens: 1024,
                                thinking: variant.key,
                                probe: true,
                                response_format: requestBody.response_format ? "json_schema" : "none",
                                stream: true
                            },
                            onEvent: (event) => {
                                diagnosticsStore.append({ ...event, probeVariant: variant.key, probeLabel: variant.label });
                                if (event.event === "first_token") firstTokenMs = event.timeToFirstTokenMs;
                                if (event.event === "stream") {
                                    if (event.reasoningDelta) reasoningChunks += 1;
                                    if (event.answerDelta) answerChunks += 1;
                                    const total = reasoningChunks + answerChunks;
                                    const elapsed = Math.max(0.1, (performance.now() - probeStartedAt) / 1000);
                                    elements.activeActivityText.textContent = `${item.path} · Probe ${variant.label} · ~${reasoningChunks} reasoning / ~${answerChunks} answer · ${(total / elapsed).toFixed(1)} tok/s · ${Math.floor(elapsed)} s`;
                                }
                                if (event.phase) elements.activeActivityText.textContent = `${item.path} · Probe ${variant.label} · ${event.phase}`;
                            }
                        });
                        let parseValid = false;
                        let parseError = "";
                        try {
                            parseAnalysisContent(stream.answerContent);
                            parseValid = true;
                        } catch (error) {
                            parseError = error.message;
                        }
                        const result = {
                            variantKey: variant.key,
                            label: variant.label,
                            status: stream.httpStatus,
                            supported: true,
                            reasoningTokens: stream.usage.reasoningTokens,
                            answerTokens: stream.usage.answerTokens,
                            approximate: stream.usage.approximate,
                            finishReason: stream.finishReason,
                            firstTokenMs: stream.firstTokenMs,
                            parseValid,
                            error: parseError,
                            rawServerError: ""
                        };
                        results.push(result);
                        diagnosticsStore.append({
                            timestamp: new Date().toISOString(), path: item.path, event: "probe_result",
                            probeVariant: variant.key, variant: variant.label, status: result.status, usage: stream.usage,
                            finishReason: result.finishReason, timeToFirstTokenMs: result.firstTokenMs,
                            parseValid, result: parseValid ? "ok" : "error", error: parseError || undefined,
                            message: parseValid ? "Probe answer parsed as valid texture JSON." : "Probe answer was not valid JSON."
                        });
                    } catch (error) {
                        const result = {
                            variantKey: variant.key,
                            label: variant.label,
                            status: Number.isFinite(error.status) ? error.status : null,
                            supported: false,
                            reasoningTokens: error.usage ? error.usage.reasoningTokens : null,
                            answerTokens: error.usage ? error.usage.answerTokens : null,
                            approximate: error.usage ? error.usage.approximate : false,
                            finishReason: error.finishReason || "",
                            firstTokenMs: Number.isFinite(error.firstTokenMs) ? error.firstTokenMs : firstTokenMs,
                            parseValid: null,
                            error: error.message || String(error),
                            rawServerError: error.serverError || ""
                        };
                        results.push(result);
                        diagnosticsStore.append({
                            timestamp: new Date().toISOString(), path: item.path, event: "probe_result",
                            probeVariant: variant.key, variant: variant.label, status: result.status,
                            usage: error.usage, rawResponse: error.rawResponse,
                            error: result.error, serverError: result.rawServerError || undefined,
                            finishReason: result.finishReason || undefined,
                            timeToFirstTokenMs: result.firstTokenMs === null ? undefined : result.firstTokenMs,
                            message: result.status && result.status >= 400 ? "Variant rejected by the server; continuing with the next probe." : "Probe request failed; continuing with the next probe."
                        });
                    } finally {
                        window.clearTimeout(timeout);
                    }
                }

                const baseline = results.find((result) => result.variantKey === "baseline");
                const eligible = results.filter((result) => result.variantKey !== "baseline" && result.supported && result.parseValid && baseline && Number.isFinite(result.reasoningTokens) && Number.isFinite(baseline.reasoningTokens) && result.reasoningTokens < baseline.reasoningTokens);
                eligible.sort((left, right) => left.reasoningTokens - right.reasoningTokens || right.answerTokens - left.answerTokens);
                for (const result of eligible) result.selectionEligible = true;
                this.probeEligibleVariants = eligible;
                this.probeSelectableVariants = results.filter((result) => result.variantKey !== "baseline" && result.supported && result.parseValid);
                const best = eligible[0];
                this.probeSelectedVariant = best ? best.variantKey : "baseline";
                if (!best) {
                    this.settings.verifiedThinkingVariant = "";
                    this.settings.verifiedThinkingModel = "";
                    elements.thinkingMode.value = "auto";
                    this.persist();
                    elements.thinkingHint.textContent = "No supported valid low-reasoning option was found; Auto remains selected and sends no extra parameter.";
                }
                renderProbeResults(results, this.probeSelectedVariant);
                this.probeResults = results;
                setProbeStatus(`Probe complete for ${settings.model} using ${item.path}. Review the measurements and confirm a default.`);
            } catch (error) {
                probeFailureCount += 1;
                setProbeStatus(`Could not run the thinking probe: ${error.message}`);
                diagnosticsStore.append({ timestamp: new Date().toISOString(), path: item.path, event: "probe_error", error: error.message });
            } finally {
                const supportedCount = results.filter((result) => result.supported).length;
                const validCount = results.filter((result) => result.parseValid).length;
                const unsupportedCount = results.filter((result) => !result.supported).length;
                const parseErrorCount = results.filter((result) => result.supported && !result.parseValid).length;
                const errorCount = unsupportedCount + parseErrorCount + probeFailureCount;
                diagnosticsStore.finishRun(`Probe ended · ${results.length}/${THINKING_PROBE_VARIANTS.length} variants · ${supportedCount} supported · ${validCount} valid JSON · ${errorCount} error(s) (${unsupportedCount} unsupported, ${parseErrorCount} parse, ${probeFailureCount} run)`);
                this.probing = false;
                elements.serverUrl.disabled = false;
                elements.modelSelect.disabled = false;
                elements.testConnection.disabled = false;
                setButtonBusy(elements.probeThinking, false);
                elements.activeActivityText.textContent = "No image currently active";
                activityIndicator.setActive(false);
                updateActionAvailability();
            }
        },

        confirmThinkingVariant() {
            if (!this.probeTarget || this.probeTarget.serverUrl !== normalizedBaseUrl(elements.serverUrl.value) || this.probeTarget.model !== elements.modelSelect.value) {
                setProbeStatus("The server or model changed; run the probe again before confirming a variant.");
                return;
            }
            if (this.probeSelectedVariant === "baseline") {
                this.settings.verifiedThinkingVariant = "";
                this.settings.verifiedThinkingModel = "";
                elements.thinkingMode.value = "auto";
                this.persist();
                elements.thinkingHint.textContent = "Auto is selected and sends no thinking-specific parameter.";
                setProbeStatus("Auto confirmed as the Thinking default.");
                return;
            }
            const result = this.probeSelectableVariants.find((candidate) => candidate.variantKey === this.probeSelectedVariant);
            if (!result) {
                setProbeStatus("Select only a server-supported variant with valid JSON, or keep Auto.");
                return;
            }
            this.settings.verifiedThinkingVariant = result.variantKey;
            this.settings.verifiedThinkingModel = this.settings.model;
            elements.thinkingMode.value = "disable";
            this.persist();
            elements.thinkingHint.textContent = `Verified for ${this.settings.model}: ${result.label}. This exact variant is sent only when “Try to disable thinking” is selected.`;
            setProbeStatus(`${result.label} confirmed as the Thinking default for ${this.settings.model}.`);
        },

        checkBrowserSupport() {
            if (!window.isSecureContext || typeof window.showDirectoryPicker !== "function") {
                const originHint = window.isSecureContext ? "This browser does not expose the folder picker." : "This page is not in a secure context.";
                setNotice(elements.browserNotice, `${originHint} Folder access requires a recent Chromium browser (Chrome or Edge) on HTTPS or localhost.`, "warning");
                elements.openFolder.disabled = true;
                elements.restoreFolder.disabled = true;
            }
        },

        async initializeRememberedFolder() {
            try {
                this.rememberedDirectory = await directoryHandleStore.getLastDirectory();
                elements.restoreFolder.disabled = !this.rememberedDirectory || elements.openFolder.disabled;
            } catch (error) {
                elements.restoreFolder.disabled = true;
                setFolderStatus("Last-folder restore is unavailable in this browser; you can still choose a folder directly.", "warning");
            }
        },

        async chooseFolder() {
            if (typeof window.showDirectoryPicker !== "function" || !window.isSecureContext) {
                setNotice(elements.browserNotice, "Folder access requires a recent Chromium browser (Chrome or Edge) on HTTPS or localhost.", "warning");
                return;
            }
            try {
                const handle = await window.showDirectoryPicker({ mode: "readwrite" });
                await this.loadDirectory(handle);
            } catch (error) {
                if (error.name !== "AbortError") setFolderStatus(`Could not open the selected folder: ${error.message}`, "error");
            }
        },

        async restoreLastFolder() {
            try {
                const handle = this.rememberedDirectory || await directoryHandleStore.getLastDirectory();
                if (!handle) {
                    setFolderStatus("No remembered folder is available. Choose a folder to begin.", "warning");
                    return;
                }
                await this.loadDirectory(handle);
            } catch (error) {
                setFolderStatus(`Could not restore the last folder: ${error.message}`, "error");
            }
        },

        async loadDirectory(handle) {
            if (this.loadingDirectory) return false;
            if (this.movingRejected) {
                setFolderStatus("Wait for the selected-image move to finish before changing folders.", "warning");
                return false;
            }
            if (this.scanningQuality) {
                setQualityScanStatus(this.aiReview ? "Stop the AI review before changing folders." : "Wait for the local quality scan to finish before changing folders.", "warning");
                return false;
            }
            if (analysisQueue.running) {
                setFolderStatus("Stop the current analysis job before changing folders.", "warning");
                return false;
            }
            if (detailPanel.saving) return false;
            const candidateCount = directoryCatalog.items.filter((item) => item.candidate).length;
            const lossDetails = [];
            if (detailPanel.dirty) lossDetails.push("the unsaved detail draft");
            if (candidateCount) lossDetails.push(`${candidateCount} pending review candidate${candidateCount === 1 ? "" : "s"}`);
            if (lossDetails.length && window.confirm && !window.confirm(`Rescanning or changing folders will discard ${lossDetails.join(" and ")}. Saved catalog metadata will remain unchanged. Continue?`)) return false;

            const previousHandle = directoryCatalog.handle;
            const job = startJobBubble("Folder scan");
            this.loadingDirectory = true;
            elements.openFolder.disabled = true;
            elements.restoreFolder.disabled = true;
            elements.includeSubfolders.disabled = true;
            setFolderStatus(`Requesting read/write access to ${handle.name || "the selected folder"}…`, "pending");
            try {
                let permission = await handle.queryPermission({ mode: "readwrite" });
                if (permission !== "granted") permission = await handle.requestPermission({ mode: "readwrite" });
                if (permission !== "granted") throw new Error("Read/write permission was not granted.");

                setFolderStatus(`Scanning ${handle.name || "folder"}${elements.includeSubfolders.checked ? " and subfolders" : ""}…`, "pending");
                const items = await directoryCatalog.load(handle, elements.includeSubfolders.checked);
                normalGenerationQueue.reset();
                detailPanel.dirty = false;
                if (previousHandle !== handle && detailPanel.currentPath) {
                    detailPanel.close(true);
                } else if (detailPanel.currentPath) {
                    const current = items.find((item) => item.path === detailPanel.currentPath);
                    if (current) {
                        detailPanel.fill(current);
                        detailPanel.setBusy(current.status === "running");
                        detailPanel.loadNormalPreview(current);
                    } else {
                        detailPanel.close(true);
                    }
                }
                this.rememberedDirectory = handle;
                elements.folderName.textContent = handle.name || "Selected folder";
                try {
                    await directoryHandleStore.remember(handle);
                } catch (error) {
                    setFolderStatus("Folder access is active, but this browser could not remember it for next time.", "warning");
                }

                galleryView.render(items);
                const qualityCount = items.filter((item) => item.quality).length;
                setQualityScanStatus(qualityCount ? `Loaded local findings for ${qualityCount} image(s).` : "Local scan not run");
                try {
                    await directoryCatalog.saveNow();
                    const supported = items.filter((item) => item.supported).length;
                    const skipped = items.length - supported;
                    setFolderStatus(`Scanned ${items.length} image file(s): ${supported} supported, ${skipped} skipped. catalog.json is saved in this folder.`, "success");
                } catch (error) {
                    setFolderStatus(`Scanned ${items.length} image file(s), but catalog.json could not be saved: ${error.message}. Source images were not changed.`, "error");
                }
                job.end(`Folder scan done · ${items.length} file(s)`, "Folder scan done");
                return true;
            } catch (error) {
                job.end(`Folder scan failed: ${error.message}`, "Folder scan failed");
                elements.folderName.textContent = directoryCatalog.handle ? directoryCatalog.handle.name : "No folder selected";
                setFolderStatus(`Could not scan ${handle.name || "the selected folder"}: ${error.message}`, "error");
                return false;
            } finally {
                this.loadingDirectory = false;
                updateActionAvailability();
            }
        },

        async testConnection() {
            let baseUrl;
            try {
                baseUrl = normalizedBaseUrl(elements.serverUrl.value);
            } catch (error) {
                setNotice(elements.connectionMessage, error.message, "error");
                return;
            }

            this.persist();
            elements.testConnection.disabled = true;
            const job = startJobBubble("LM Studio check");
            setButtonBusy(elements.testConnection, true, "Checking LM Studio connection");
            updateActionAvailability();
            setNotice(elements.connectionMessage, `Checking ${baseUrl}…`, "pending");

            try {
                const { models, metadata } = await lmStudioClient.discoverModels(baseUrl);
                const preferredModel = this.settings.model || (models.slice().sort((a, b) => compareModels(a, b, metadata))[0] || {}).id || "";
                if (!this.settings.model && preferredModel) {
                    this.settings.model = preferredModel;
                }
                renderModels(models, metadata, preferredModel);
                syncConnectionSettingsPanel();
                this.settings.model = elements.modelSelect.value;
                settingsStore.write(this.settings);

                if (!models.length) {
                    setNotice(elements.connectionMessage, `The server at ${baseUrl} responded, but /v1/models returned no models. Load a model in LM Studio and test again.`, "warning");
                    return;
                }

                const visionModels = models.filter((model) => (metadata.get(model.id) || {}).type === "vlm");
                const loadedVision = visionModels.filter((model) => (metadata.get(model.id) || {}).state === "loaded");
                const loadingVision = visionModels.filter((model) => (metadata.get(model.id) || {}).state === "loading");
                if (visionModels.length && !loadedVision.length) {
                    const loadNote = loadingVision.length ? `${loadingVision.length} vision model${loadingVision.length === 1 ? " is" : "s are"} loading` : "no vision model is loaded";
                    setNotice(elements.connectionMessage, `Connected to ${baseUrl}; ${models.length} model(s) are listed, but ${loadNote}. Load a vision model in LM Studio before analysis.`, "warning");
                } else if (metadata.size && !visionModels.length) {
                    setNotice(elements.connectionMessage, `Connected to ${baseUrl}; ${models.length} model(s) are listed, but native metadata reports no vision model. Choose a vision-capable model in LM Studio.`, "warning");
                } else if (!metadata.size) {
                    setNotice(elements.connectionMessage, `Connected to ${baseUrl}; ${models.length} model(s) listed. Loaded/vision status is unavailable because optional native model metadata could not be read.`, "success");
                } else {
                    setNotice(elements.connectionMessage, `Connected to ${baseUrl}; ${models.length} model(s) listed and ${loadedVision.length || "a"} vision model is loaded.`, "success");
                }
            } catch (error) {
                setNotice(elements.connectionMessage, describeConnectionFailure(error, baseUrl), "error");
            } finally {
                const failed = elements.connectionMessage.classList.contains("error");
                job.end(failed ? "LM Studio check failed" : "LM Studio check done", failed ? "LM Studio check failed" : "LM Studio check done");
                elements.testConnection.disabled = app.probing;
                setButtonBusy(elements.testConnection, false);
                updateActionAvailability();
            }
        }
    };

    async function copyDiagnosticsLog() {
        const text = diagnosticsStore.exportText();
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text);
            } else {
                const temporary = document.createElement("textarea");
                temporary.value = text;
                temporary.setAttribute("readonly", "");
                temporary.style.position = "fixed";
                temporary.style.opacity = "0";
                document.body.append(temporary);
                temporary.select();
                const copied = document.execCommand && document.execCommand("copy");
                temporary.remove();
                if (!copied) throw new Error("Clipboard access is unavailable.");
            }
            setFolderStatus("Analysis log copied, including retained raw responses.", "success");
        } catch (error) {
            setFolderStatus(`Could not copy the log: ${error.message}`, "warning");
        }
    }

    function downloadDiagnosticsLog() {
        const blob = new Blob([diagnosticsStore.exportText()], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `texture-catalog-log-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    app.restoreSettings();
    app.checkBrowserSupport();

    for (const input of [elements.serverUrl, elements.systemPrompt, elements.outputLanguage, elements.concurrency, elements.maxImageSize, elements.maxTokens, elements.thinkingMode]) {
        input.addEventListener("change", () => app.persist());
    }
    elements.serverUrl.addEventListener("input", () => {
        syncConnectionSettingsPanel();
        app.persist();
    });
    elements.systemPrompt.addEventListener("input", () => app.persist());
    elements.outputLanguage.addEventListener("input", () => app.persist());
    elements.concurrency.addEventListener("change", () => app.persist());
    elements.maxImageSize.addEventListener("change", () => {
        const normalized = normalizeSettings({ maxImageSize: elements.maxImageSize.value });
        elements.maxImageSize.value = String(normalized.maxImageSize);
        app.persist();
    });
    elements.maxTokens.addEventListener("change", () => {
        const normalized = normalizeSettings({ maxTokens: elements.maxTokens.value });
        elements.maxTokens.value = String(normalized.maxTokens);
        app.persist();
    });
    elements.thinkingMode.addEventListener("change", () => {
        app.persist();
        elements.thinkingHint.textContent = app.settings.verifiedThinkingVariant && app.settings.verifiedThinkingModel === app.settings.model
            ? `Only the verified ${app.settings.verifiedThinkingVariant} variant is sent when disable thinking is selected.`
            : app.settings.thinkingMode === "disable"
                ? "No variant has been verified for this model, so no thinking-specific parameter will be sent. Run the in-app probe first."
                : "Auto sends no thinking-specific parameter. Disabling remains inactive until a variant is verified by the in-app probe.";
    });
    elements.modelSelect.addEventListener("change", () => {
        app.persist();
        syncConnectionSettingsPanel();
        updateActionAvailability();
    });
    elements.probeThinking.addEventListener("click", () => app.probeThinkingSettings());
    elements.confirmThinkingVariant.addEventListener("click", () => app.confirmThinkingVariant());
    elements.includeSubfolders.addEventListener("change", async () => {
        const previousValue = app.settings.includeSubfolders;
        if (directoryCatalog.handle) {
            const loaded = await app.loadDirectory(directoryCatalog.handle);
            if (!loaded) {
                elements.includeSubfolders.checked = previousValue;
                return;
            }
        }
        app.persist();
    });
    elements.soapBubblesEnabled.addEventListener("change", () => {
        app.persist();
        progressBubbleView.setEnabled(elements.soapBubblesEnabled.checked);
    });
    elements.resetPrompt.addEventListener("click", () => {
        elements.systemPrompt.value = DEFAULT_PROMPT;
        app.persist();
        elements.systemPrompt.focus();
    });
    elements.testConnection.addEventListener("click", () => app.testConnection());
    elements.openFolder.addEventListener("click", () => app.chooseFolder());
    elements.restoreFolder.addEventListener("click", () => app.restoreLastFolder());
    elements.scanQuality.addEventListener("click", runLocalQualityScan);
    elements.moveSelectedRejected.addEventListener("click", moveSelectedToRejected);
    elements.deleteSelected.addEventListener("click", () => askToDelete([...galleryView.selectedPaths]));
    elements.deleteDetail.addEventListener("click", () => askToDelete([detailPanel.currentPath]));
    elements.deleteCancel.addEventListener("click", cancelDeletion);
    elements.deleteConfirm.addEventListener("click", confirmDeletion);
    elements.analyzeSelected.addEventListener("click", () => {
        const selected = directoryCatalog.items.filter((item) => galleryView.selectedPaths.has(item.path) && item.supported);
        if (!selected.length) return;
        queueForAnalysis(selected);
    });
    elements.analyzeUnanalyzed.addEventListener("click", () => {
        const items = directoryCatalog.items.filter((item) => item.supported && !item.candidate && (item.status !== "done" || !item.record.analyzedAt));
        queueForAnalysis(items);
    });
    elements.reanalyzeAll.addEventListener("click", () => {
        const items = directoryCatalog.items.filter((item) => item.supported);
        if (window.confirm && !window.confirm(`Re-analyze all ${items.length} supported image(s)? Existing catalog metadata will remain unchanged; successful reruns will be staged for review.`)) return;
        queueForAnalysis(items);
    });
    elements.generateNormalSelected.addEventListener("click", () => {
        const selected = directoryCatalog.items.filter((item) => galleryView.selectedPaths.has(item.path) && item.supported);
        queueForNormalGeneration(selected);
    });
    elements.generateNormalAll.addEventListener("click", () => {
        queueForNormalGeneration(directoryCatalog.items.filter((item) => item.supported));
    });
    elements.cropToggle.addEventListener("click", () => cropController.toggle());
    elements.cropReset.addEventListener("click", () => cropController.resetRect());
    elements.cropGenerate.addEventListener("click", () => void cropController.generate());
    elements.seamlessMethod.addEventListener("change", () => {
        cropController.discardMaps();
        cropController.render();
    });
    elements.seamlessStone.addEventListener("change", () => {
        cropController.discardMaps();
        cropController.render();
    });
    elements.tileToggle.addEventListener("click", () => {
        cropController.tileShown = !cropController.tileShown;
        // With an edited result at hand, the tile check shows that result; the source can still be picked by hand.
        if (cropController.tileShown && cropController.maps) elements.tileSource.value = "result";
        cropController.render();
    });
    elements.tileSource.addEventListener("change", () => void cropController.updateTile());
    elements.cropExport.addEventListener("click", () => void cropController.exportZip(elements.cropExport));
    elements.cropReplace.addEventListener("click", () => void cropController.replaceOriginal());
    elements.replaceConfirm.addEventListener("click", () => answerReplacement(true));
    elements.replaceCancel.addEventListener("click", () => answerReplacement(false));
    elements.replaceDialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        answerReplacement(false);
    });
    elements.cropOverlay.addEventListener("pointerdown", (event) => {
        const handle = event.target.closest ? event.target.closest(".crop-handle") : null;
        if (!handle) return;
        event.preventDefault();
        cropController.dragEdge = handle.dataset.edge;
        handle.setPointerCapture(event.pointerId);
    });
    elements.cropOverlay.addEventListener("pointermove", (event) => cropController.dragTo(event));
    const endCropDrag = () => {
        cropController.dragEdge = "";
    };
    elements.cropOverlay.addEventListener("pointerup", endCropDrag);
    elements.cropOverlay.addEventListener("pointercancel", endCropDrag);
    elements.detailPreview.addEventListener("load", () => cropController.syncOverlay());
    // Normal, height and AO appear or disappear as their maps load; the viewer follows that.
    if (typeof MutationObserver !== "undefined") {
        const mapFrameObserver = new MutationObserver(() => viewer.apply());
        for (const frame of [elements.detailNormalPreviewFrame, elements.detailHeightPreviewFrame, elements.detailAoPreviewFrame]) {
            mapFrameObserver.observe(frame, { attributes: true, attributeFilter: ["hidden"] });
        }
    }
    for (const button of elements.viewerViewButtons) {
        button.addEventListener("click", () => {
            viewer.view = button.dataset.view;
            viewer.apply();
        });
    }
    for (const button of elements.viewerSetButtons) {
        button.addEventListener("click", () => {
            viewer.set = button.dataset.set;
            viewer.apply();
        });
    }
    elements.viewerMode.addEventListener("click", () => {
        viewer.mode = viewer.mode === "side" ? "single" : "side";
        viewer.apply();
    });
    if (window.ResizeObserver) new ResizeObserver(() => cropController.syncOverlay()).observe(elements.detailPreview.parentElement);
    window.addEventListener("resize", () => { cropController.syncOverlay(); cropController.fitTileView(); });
    for (const image of [elements.detailPreview, elements.detailNormalPreview, elements.detailHeightPreview, elements.detailAoPreview]) {
        image.addEventListener("load", () => cropController.fitTileView());
    }
    // Drag line between the image column and the details. Only in the wide layout; the narrow layout stacks them.
    const detailSplitter = document.getElementById("detail-splitter");
    const previewColumnOf = () => elements.detailPreview.closest(".detail-preview-column");
    const wideDetailLayout = () => window.matchMedia("(min-width: 901px)").matches;
    const clampPreviewWidth = (px) => {
        const layout = previewColumnOf().parentElement;
        return Math.max(200, Math.min(px, layout.clientWidth - 14 - 2 - 340));
    };
    const setPreviewWidth = (px) => {
        previewColumnOf().style.flex = `0 0 ${clampPreviewWidth(px)}px`;
        cropController.fitTileView();
    };
    let splitDrag = null;
    detailSplitter.addEventListener("pointerdown", (event) => {
        if (!wideDetailLayout()) return;
        splitDrag = { x: event.clientX, width: previewColumnOf().getBoundingClientRect().width };
        detailSplitter.setPointerCapture(event.pointerId);
        event.preventDefault();
    });
    detailSplitter.addEventListener("pointermove", (event) => {
        if (splitDrag) setPreviewWidth(splitDrag.width + event.clientX - splitDrag.x);
    });
    const endSplitDrag = () => { splitDrag = null; };
    detailSplitter.addEventListener("pointerup", endSplitDrag);
    detailSplitter.addEventListener("pointercancel", endSplitDrag);
    detailSplitter.addEventListener("keydown", (event) => {
        const step = event.shiftKey ? 40 : 10;
        if (!wideDetailLayout() || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
        event.preventDefault();
        setPreviewWidth(previewColumnOf().getBoundingClientRect().width + (event.key === "ArrowLeft" ? -step : step));
    });
    window.addEventListener("resize", () => { if (!wideDetailLayout()) previewColumnOf().style.flex = ""; });
    elements.exportGodotDetail.addEventListener("click", () => {
        const item = directoryCatalog.items.find((candidate) => candidate.path === detailPanel.currentPath && candidate.supported);
        if (!item) return;
        const [target] = godotTextureTargets([item], { root: currentGodotRoot() });
        void exportGodotTextures([item], elements.exportGodotDetail, `${target.base}.zip`);
    });
    elements.exportGodotTextures.addEventListener("click", () => {
        const selected = directoryCatalog.items.filter((item) => galleryView.selectedPaths.has(item.path) && item.supported);
        void exportGodotTextures(selected, elements.exportGodotTextures);
    });
    elements.jobToggle.addEventListener("click", () => {
        if (app.aiReview) {
            app.aiReview.abort();
            updateActionAvailability();
        } else if (analysisQueue.running || normalGenerationQueue.running) {
            analysisQueue.stop();
            normalGenerationQueue.stop();
        } else if (analysisQueue.pending.length || normalGenerationQueue.pending.length) {
            void Promise.all([analysisQueue.resume(), normalGenerationQueue.resume()]);
        } else {
            queueForNormalGeneration(startTargets());
        }
    });
    elements.showReasoning.addEventListener("change", () => diagnosticsStore.renderAll());
    elements.copyLog.addEventListener("click", copyDiagnosticsLog);
    elements.clearLog.addEventListener("click", () => diagnosticsStore.clear());
    elements.downloadLog.addEventListener("click", downloadDiagnosticsLog);
    elements.gallerySearch.addEventListener("input", () => galleryView.scheduleRender());
    elements.statusFilter.addEventListener("change", () => galleryView.render(directoryCatalog.items));
    elements.categoryFilter.addEventListener("change", () => galleryView.render(directoryCatalog.items));
    elements.sortOrder.addEventListener("change", () => galleryView.render(directoryCatalog.items));
    elements.qualityFilter.addEventListener("change", () => galleryView.render(directoryCatalog.items));
    elements.normalFilter.addEventListener("change", () => galleryView.render(directoryCatalog.items));
    elements.selectAllShown.addEventListener("change", () => galleryView.setShownSelected(elements.selectAllShown.checked));
    elements.clearSelection.addEventListener("click", () => galleryView.clearSelection());
    elements.exportCsv.addEventListener("click", exportCatalogCsv);
    // The two settings menus lie on top of the page: only one is open, and a click elsewhere or Escape closes it.
    const toolMenus = [elements.connectionSettings, elements.settingsPanel, elements.batchPresetSettings, elements.exportHistoryMenu];
    document.addEventListener("click", (event) => {
        for (const menu of toolMenus) {
            if (menu.open && !menu.contains(event.target)) menu.open = false;
        }
    });
    for (const field of [elements.detailDescription, elements.detailCategory, elements.detailMaterial, elements.detailUsefulnessScore, elements.detailUsefulnessReason, elements.detailMapType, elements.detailTileable, elements.detailColors]) {
        field.addEventListener("input", () => detailPanel.markDirty());
        field.addEventListener("change", () => detailPanel.markDirty());
    }
    elements.detailTagInput.addEventListener("input", () => detailPanel.markDirty());
    elements.detailTagInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            detailPanel.addTag();
        }
    });
    elements.addDetailTag.addEventListener("click", () => detailPanel.addTag());
    elements.saveDetail.addEventListener("click", () => detailPanel.save());
    elements.discardCandidate.addEventListener("click", () => detailPanel.discardCandidate());
    elements.acceptCandidate.addEventListener("click", () => detailPanel.acceptCandidate());
    elements.closeDetail.addEventListener("click", () => detailPanel.close());
    elements.detailSelect.addEventListener("change", () => {
        const item = directoryCatalog.items.find((candidate) => candidate.path === detailPanel.currentPath);
        if (item) galleryView.setItemSelected(item, elements.detailSelect.checked);
    });
    let copyPathTimer = 0;
    elements.detailFilename.addEventListener("click", async () => {
        const path = detailPanel.currentPath;
        if (!path) return;
        try {
            await navigator.clipboard.writeText(path);
            elements.copyPathHint.textContent = "Copied";
        } catch (error) {
            elements.copyPathHint.textContent = "Copy failed";
        }
        clearTimeout(copyPathTimer);
        copyPathTimer = setTimeout(() => {
            elements.copyPathHint.textContent = "";
        }, 1500);
    });
    elements.reanalyzeDetail.addEventListener("click", () => {
        const item = directoryCatalog.items.find((candidate) => candidate.path === detailPanel.currentPath && candidate.supported);
        if (!item) return;
        queueForAnalysis([item]);
    });
    elements.renderNormalMap.addEventListener("click", () => {
        const item = directoryCatalog.items.find((candidate) => candidate.path === detailPanel.currentPath && candidate.supported);
        if (!item) return;
        const { parameters, warnings } = readNormalParameters(item);
        setNormalTuningStatus(
            warnings.length ? `Adjusted out-of-range values: ${warnings.join(" ")}` : "Re-rendering this image…",
            warnings.length ? "warning" : "pending"
        );
        queueForNormalGeneration([item], parameters);
    });
    elements.normalPresetSelect.addEventListener("change", () => applyNormalPreset(elements.normalPresetSelect.value));
    elements.batchPresetSelect.addEventListener("change", () => {
        batchNormalPresetId = elements.batchPresetSelect.value;
        renderBatchPresetOptions();
    });
    elements.saveNormalPreset.addEventListener("click", saveNormalPreset);
    elements.deleteNormalPreset.addEventListener("click", removeNormalPreset);
    elements.exportNormalPresets.addEventListener("click", exportCustomNormalPresets);
    document.addEventListener("keydown", (event) => {
        // Ctrl+F focuses the catalog search. When the cursor is already in that field, the browser's own search opens.
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLocaleLowerCase() === "f") {
            if (document.activeElement === elements.gallerySearch) return;
            event.preventDefault();
            elements.gallerySearch.focus();
            elements.gallerySearch.select();
            return;
        }
        // Esc leaves the search field and keeps the detail view open.
        if (event.key === "Escape" && event.target === elements.gallerySearch) {
            event.preventDefault();
            elements.gallerySearch.blur();
            return;
        }
        const openMenu = event.key === "Escape" && toolMenus.find((menu) => menu.open);
        if (openMenu) {
            event.preventDefault();
            openMenu.open = false;
            return;
        }
        const detailOpen = !elements.detailPanel.hidden;
        if (detailOpen && (event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "s") {
            event.preventDefault();
            detailPanel.save();
            return;
        }
        if (detailOpen && (event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "e") {
            event.preventDefault();
            elements.exportGodotDetail.click();
            return;
        }
        if (detailOpen && event.key === "Escape") {
            event.preventDefault();
            detailPanel.close();
            return;
        }
        // The divider resizes with the arrow keys when it has focus, and then leaves the images alone.
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const columns = galleryColumnCount();
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
        if (!step) return;
        const target = event.target;
        // Text fields, dropdowns and sliders keep the arrow keys. Checkboxes and buttons do not use them.
        const usesArrowKeys = target && (target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable
            || (target.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "color"].includes(target.type)));
        if (usesArrowKeys) return;
        const navigable = galleryView.visibleItems.filter((item) => item.supported);
        if (!navigable.length) return;
        const tile = target && typeof target.closest === "function" ? target.closest(".asset-tile") : null;
        const currentPath = detailOpen ? detailPanel.currentPath : tile ? tile.dataset.path : "";
        const current = navigable.findIndex((item) => item.path === currentPath);
        const next = current < 0 ? (step > 0 ? 0 : navigable.length - 1) : Math.min(navigable.length - 1, Math.max(0, current + step));
        event.preventDefault();
        if (detailOpen) galleryView.focusItem(navigable[next]);
        else galleryView.focusCard(navigable[next]);
    });
    window.addEventListener("pagehide", () => {
        if (!navigator.sendBeacon) return;
        const json = (value) => new Blob([JSON.stringify(value)], { type: "application/json" });
        if (cropController.generation) navigator.sendBeacon(helperUrl("/api/cancel"), json({ jobId: cropController.generation.jobId }));
        if (cropController.pendingRunId) navigator.sendBeacon(helperUrl("/api/delete-runs"), json({ runIds: [cropController.pendingRunId] }));
    });
    window.addEventListener("beforeunload", (event) => {
        const hasPendingCandidates = directoryCatalog.items.some((item) => item.candidate);
        if (!detailPanel.dirty && !hasPendingCandidates) return;
        event.preventDefault();
        event.returnValue = "";
    });

    renderNormalPresetOptions();
    loadHelperPresets().then((presets) => {
        helperNormalPresets = presets;
        renderNormalPresetOptions();
    });
    app.testConnection();
    app.initializeRememberedFolder();
})();