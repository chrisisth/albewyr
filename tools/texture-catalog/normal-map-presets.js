import { DEFAULT_PARAMETERS, validateParameters } from "./normal-map.js";

export const NORMAL_MAP_PRESETS_KEY = "textureCatalogNormalMapPresets";
export const STANDARD_PRESET = Object.freeze({
    id: "standard",
    name: "Default",
    parameters: DEFAULT_PARAMETERS
});

function createPresetId() {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
    return `preset-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function normalizePreset(preset) {
    if (!preset || typeof preset !== "object" || Array.isArray(preset)) return null;
    const id = typeof preset.id === "string" ? preset.id.trim() : "";
    const name = typeof preset.name === "string" ? preset.name.trim() : "";
    if (!id || id === STANDARD_PRESET.id || !name || name.length > 60
        || !preset.parameters || typeof preset.parameters !== "object" || Array.isArray(preset.parameters)) return null;
    return { id, name, parameters: validateParameters(preset.parameters).parameters };
}

export function loadCustomPresets(storage = globalThis.localStorage) {
    try {
        const serialized = storage.getItem(NORMAL_MAP_PRESETS_KEY);
        if (!serialized) return [];
        const saved = JSON.parse(serialized);
        if (!Array.isArray(saved)) return [];
        const presets = [];
        const ids = new Set();
        const names = new Set();
        for (const entry of saved) {
            const preset = normalizePreset(entry);
            const normalizedName = preset && preset.name.toLocaleLowerCase();
            if (!preset || ids.has(preset.id) || names.has(normalizedName)) continue;
            ids.add(preset.id);
            names.add(normalizedName);
            presets.push(preset);
        }
        return presets;
    } catch (error) {
        return [];
    }
}

export function saveCustomPresets(presets, storage = globalThis.localStorage) {
    if (!Array.isArray(presets)) throw new TypeError("Custom presets must be an array.");
    const normalized = [];
    const ids = new Set();
    const names = new Set();
    for (const entry of presets) {
        const preset = normalizePreset(entry);
        if (!preset) throw new TypeError("A custom preset has an invalid id, name, or parameter object.");
        const normalizedName = preset.name.toLocaleLowerCase();
        if (ids.has(preset.id) || names.has(normalizedName)) throw new Error("Custom preset IDs and names must be unique.");
        ids.add(preset.id);
        names.add(normalizedName);
        normalized.push(preset);
    }
    storage.setItem(NORMAL_MAP_PRESETS_KEY, JSON.stringify(normalized));
    return normalized;
}

// The helper's built-in favourites and anything already saved in normal-presets.json.
export async function loadHelperPresets(fetchImpl = globalThis.fetch) {
    try {
        const response = await fetchImpl("/api/presets", { cache: "no-store" });
        if (!response.ok) return [];
        const { presets } = await response.json();
        return presets
            .filter((preset) => preset.name !== STANDARD_PRESET.name)
            .map((preset) => ({ id: `helper:${preset.name}`, name: preset.name, parameters: validateParameters(preset.parameters).parameters }));
    } catch (error) {
        return [];
    }
}

export function upsertCustomPreset(presets, { id = "", name, parameters, reservedNames = [] } = {}) {
    const normalizedName = typeof name === "string" ? name.trim() : "";
    if (!normalizedName || normalizedName.length > 60) throw new TypeError("Preset names must contain 1–60 characters.");
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
        throw new TypeError("Preset parameters must be an object.");
    }
    const presetId = id || createPresetId();
    if (presetId === STANDARD_PRESET.id) throw new Error("The built-in Default preset cannot be edited.");
    if (reservedNames.some((reserved) => reserved.toLocaleLowerCase() === normalizedName.toLocaleLowerCase())) {
        throw new Error("A built-in preset already uses that name.");
    }
    const next = Array.isArray(presets) ? [...presets] : [];
    const existingIndex = next.findIndex((preset) => preset.id === presetId);
    if (next.some((preset, index) => index !== existingIndex && preset.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase())) {
        throw new Error("A custom preset already uses that name.");
    }
    const preset = { id: presetId, name: normalizedName, parameters: validateParameters(parameters).parameters };
    if (existingIndex < 0) next.push(preset);
    else next[existingIndex] = preset;
    return { presets: next, preset };
}

export function deleteCustomPreset(presets, id) {
    if (id === STANDARD_PRESET.id) return [...presets];
    return presets.filter((preset) => preset.id !== id);
}

export function serializeCustomPresets(presets) {
    return JSON.stringify(saveCustomPresets(presets, { setItem() {} }), null, 2);
}