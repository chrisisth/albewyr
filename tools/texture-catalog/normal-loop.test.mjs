import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const moduleUrl = async (name, imports = {}) => {
    let source = await readFile(new URL(name, import.meta.url), "utf8");
    for (const [from, url] of Object.entries(imports)) source = source.replace(`from "${from}"`, `from "${url}"`);
    return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
};
const normalMapUrl = await moduleUrl("./normal-map.js");
const presetsUrl = await moduleUrl("./normal-map-presets.js", { "./normal-map.js": normalMapUrl });
const { clampValue, describeParameters, sameParameters, settingName } = await import(
    await moduleUrl("./normal-loop.js", { "./normal-map-presets.js": presetsUrl })
);
const base = {
    overlap: "MEDIUM", contrast: 1, brightness: 1, grayscale: 0, pre_blur: 0, normal_strength: 1, normal_blur: 0, detail: 0
};

test("a changed preset is named as adjusted, and only once", () => {
    const changed = { ...base, detail: 0.8 };
    assert.equal(sameParameters(base, { ...base }), true);
    assert.equal(settingName("Default", base, { ...base }), "Default");
    assert.equal(settingName("Default", base, changed), "Default, adjusted");
    assert.equal(settingName("Default, adjusted", changed, { ...changed, contrast: 1.2 }), "Default, adjusted");
});

test("typed values are clamped and invalid ones keep the previous value", () => {
    assert.equal(clampValue(9, [0, 2], 1), 2);
    assert.equal(clampValue(-1, [0, 2], 1), 0);
    assert.equal(clampValue(NaN, [0, 2], 1), 1);
});

test("the description lists every setting", () => {
    assert.equal(
        describeParameters(base),
        "overlap MEDIUM · contrast 1 · brightness 1 · grayscale 0 · blur before 0 · strength 1 · blur after 0 · detail 0"
    );
});
