import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const normalMapSource = await readFile(new URL("./normal-map.js", import.meta.url), "utf8");
const normalMapUrl = `data:text/javascript;base64,${Buffer.from(normalMapSource).toString("base64")}`;
const presetsSource = (await readFile(new URL("./normal-map-presets.js", import.meta.url), "utf8"))
    .replace('from "./normal-map.js"', `from "${normalMapUrl}"`);
const presetsUrl = `data:text/javascript;base64,${Buffer.from(presetsSource).toString("base64")}`;
const {
    deleteCustomPreset,
    loadCustomPresets,
    loadHelperPresets,
    NORMAL_MAP_PRESETS_KEY,
    saveCustomPresets,
    serializeCustomPresets,
    STANDARD_PRESET,
    upsertCustomPreset
} = await import(presetsUrl);

function createStorage() {
    const values = new Map();
    return {
        getItem(key) { return values.get(key) || null; },
        setItem(key, value) { values.set(key, value); }
    };
}

test("custom presets persist, reload, edit, and delete independently of Default", () => {
    const storage = createStorage();
    const initial = upsertCustomPreset([], {
        id: "stone",
        name: "Stone",
        parameters: { overlap: "LARGE", normal_strength: 1.5 }
    });
    saveCustomPresets(initial.presets, storage);
    assert.deepEqual(loadCustomPresets(storage), initial.presets);
    assert.equal(storage.getItem(NORMAL_MAP_PRESETS_KEY).includes('"stone"'), true);

    const edited = upsertCustomPreset(loadCustomPresets(storage), {
        id: "stone",
        name: "Rough stone",
        parameters: { overlap: "SMALL", normal_strength: 9 }
    });
    assert.equal(edited.preset.parameters.normal_strength, 2);
    saveCustomPresets(edited.presets, storage);
    assert.equal(loadCustomPresets(storage)[0].name, "Rough stone");
    assert.equal(deleteCustomPreset(edited.presets, STANDARD_PRESET.id).length, 1);

    const deleted = deleteCustomPreset(edited.presets, "stone");
    saveCustomPresets(deleted, storage);
    assert.deepEqual(loadCustomPresets(storage), []);
});

test("custom preset data rejects invalid names and duplicate names", () => {
    assert.throws(() => upsertCustomPreset([], { name: " ", parameters: {} }), /Preset names/);
    const first = upsertCustomPreset([], { id: "one", name: "Rock", parameters: {} });
    assert.throws(() => upsertCustomPreset(first.presets, { id: "two", name: "rock", parameters: {} }), /already uses that name/);
    assert.throws(() => upsertCustomPreset([], { id: "standard", name: "New standard", parameters: {} }), /built-in Default/);
    assert.throws(() => saveCustomPresets([{ id: "one", name: "Broken", parameters: [] }], createStorage()), /invalid/);
});

test("preset JSON export contains only normalized custom presets", () => {
    const custom = upsertCustomPreset([], {
        id: "moss",
        name: "Moss",
        parameters: { contrast: 0.2 }
    }).presets;
    assert.deepEqual(JSON.parse(serializeCustomPresets(custom)), [{
        id: "moss",
        name: "Moss",
        parameters: { ...STANDARD_PRESET.parameters, contrast: 0.5 }
    }]);
    assert.deepEqual(loadCustomPresets({ getItem: () => "not json" }), []);
});
test("helper presets are listed without a second Default, and their names are reserved", async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ presets: [{ name: "Default", parameters: {} }, { name: "Earth", parameters: { detail: 1 } }] }) });
    const presets = await loadHelperPresets(fetchImpl);
    assert.deepEqual(presets.map((preset) => preset.id), ["helper:Earth"]);
    assert.deepEqual(await loadHelperPresets(async () => { throw new Error("offline"); }), []);
    assert.throws(() => upsertCustomPreset([], { name: "earth", parameters: {}, reservedNames: ["Earth"] }), /already uses that name/);
});
