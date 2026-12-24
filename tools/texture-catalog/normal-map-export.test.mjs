import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./normal-map-export.js", import.meta.url), "utf8");
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const { createGodotTextureZip, createNormalMapZip, createZipArchive, fetchNormalMapPng, godotTextureTargets, normalMapArchivePath, normalMapFilename, normalizeGodotMaps, normalizeGodotRoot } = await import(moduleUrl);

const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

function parseLocalZipEntries(archive) {
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    const decoder = new TextDecoder();
    const entries = [];
    let offset = 0;
    while (view.getUint32(offset, true) === 0x04034B50) {
        const nameLength = view.getUint16(offset + 26, true);
        const extraLength = view.getUint16(offset + 28, true);
        const size = view.getUint32(offset + 22, true);
        const nameStart = offset + 30;
        const dataStart = nameStart + nameLength + extraLength;
        const name = decoder.decode(archive.subarray(nameStart, nameStart + nameLength));
        entries.push({ name, bytes: archive.slice(dataStart, dataStart + size) });
        offset = dataStart + size;
    }
    return entries;
}

test("normal-map names match their sources and retain archive-relative paths", () => {
    assert.equal(normalMapFilename("materials/stone.albedo.png"), "stone.albedo_normal.png");
    assert.equal(normalMapFilename("single"), "single_normal.png");
    assert.equal(normalMapArchivePath("materials/stone.albedo.png"), "materials/stone.albedo_normal.png");
    assert.equal(normalMapArchivePath("props\\stone.tga"), "props/stone_normal.png");
    assert.throws(() => normalMapArchivePath("../outside.png"), /safely/);
    assert.throws(() => normalMapArchivePath("C:\\outside.png"), /relative/);
});

test("ZIP writer preserves entry bytes, UTF-8 paths, and standard ZIP headers", () => {
    const archive = createZipArchive([
        { name: "materials/stone_normal.png", bytes: pngBytes },
        { name: "纹理/rock_normal.png", bytes: new Uint8Array([5, 6]) }
    ]);
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    assert.equal(view.getUint32(0, true), 0x04034B50);
    assert.equal(view.getUint16(6, true) & 0x0800, 0x0800);
    assert.equal(view.getUint32(archive.length - 22, true), 0x06054B50);
    assert.deepEqual(parseLocalZipEntries(archive), [
        { name: "materials/stone_normal.png", bytes: pngBytes },
        { name: "纹理/rock_normal.png", bytes: new Uint8Array([5, 6]) }
    ]);
    assert.throws(() => createZipArchive([{ name: "../unsafe.png", bytes: pngBytes }]), /safe relative paths/);
});

test("bulk ZIP exports keep relative folders and disambiguate exact path collisions", async () => {
    const requests = [];
    const archive = await createNormalMapZip([
        { path: "materials/stone.png", normalMap: { normalUrl: "/normal-loop-output/a/round-01/normal.png" } },
        { path: "props/stone.png", normalMap: { normalUrl: "/normal-loop-output/b/round-01/normal.png" } },
        { path: "materials/stone.png", normalMap: { normalUrl: "/normal-loop-output/c/round-01/normal.png" } }
    ], {
        baseUrl: "http://localhost:8123/tools/texture-catalog/",
        fetchImpl: async (url) => {
            requests.push(String(url));
            return { ok: true, arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength) };
        }
    });
    assert.deepEqual(requests, [
        "http://localhost:8123/normal-loop-output/a/round-01/normal.png",
        "http://localhost:8123/normal-loop-output/b/round-01/normal.png",
        "http://localhost:8123/normal-loop-output/c/round-01/normal.png"
    ]);
    assert.deepEqual(parseLocalZipEntries(archive).map((entry) => entry.name), [
        "materials/stone_normal.png",
        "props/stone_normal.png",
        "materials/stone_normal_2.png"
    ]);
    assert.deepEqual(parseLocalZipEntries(archive)[0].bytes, pngBytes);
});

test("PNG export validates helper origin and PNG bytes", async () => {
    const downloaded = await fetchNormalMapPng("/normal-loop-output/run/round-01/normal.png", {
        baseUrl: "http://localhost:8123/tools/texture-catalog/",
        fetchImpl: async () => ({ ok: true, arrayBuffer: async () => pngBytes.buffer.slice(0) })
    });
    assert.deepEqual(downloaded, pngBytes);
    await assert.rejects(fetchNormalMapPng("https://example.com/image.png", { fetchImpl: async () => ({ ok: true, arrayBuffer: async () => pngBytes.buffer }) }), /local helper/);
    await assert.rejects(fetchNormalMapPng("/normal-loop-output/run/normal.png", {
        fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
    }), /valid PNG/);
});
test("Godot exports use category and material as folders, and avoid folder collisions", () => {
    const targets = godotTextureTargets([
        { fileName: "Bark Old.jpg", record: { category: "wood", material: "Old bark" } },
        { fileName: "bark2.png", record: { category: "wood", material: "old bark" } },
        { fileName: "Moss.png", record: { category: "foliage", material: "unknown" } }
    ]);
    assert.deepEqual(targets.map((target) => target.directory), [
        "assets/textures/wood/old_bark",
        "assets/textures/wood/old_bark_2",
        "assets/textures/foliage/moss"
    ]);
});

test("Godot ZIP writes albedo and normal map per asset, and the normal map only when one exists", async () => {
    const albedo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    const archive = await createGodotTextureZip([
        { fileName: "bark.png", record: { category: "wood", material: "old bark" }, normalUrl: "/normal-loop-output/n.png", readAlbedo: async () => albedo },
        { fileName: "stone.png", record: { category: "stone" }, normalUrl: null, readAlbedo: async () => albedo }
    ], { fetchImpl: async () => new Response(pngBytes), baseUrl: "http://localhost/" });
    const names = parseLocalZipEntries(archive).map((entry) => entry.name);
    assert.deepEqual(names, [
        "assets/textures/wood/old_bark/old_bark_albedo.png",
        "assets/textures/wood/old_bark/old_bark_normal.png",
        "assets/textures/stone/stone/stone_albedo.png"
    ]);
});

test("Godot ZIP adds the height and AO maps when the catalog has them", async () => {
    const albedo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    const archive = await createGodotTextureZip([
        { fileName: "bark.png", record: { category: "wood", material: "old bark" }, normalUrl: "/normal-loop-output/n.png", heightUrl: "/normal-loop-output/h.png", aoUrl: "/normal-loop-output/a.png", readAlbedo: async () => albedo }
    ], { fetchImpl: async () => new Response(pngBytes), baseUrl: "http://localhost/" });
    const names = parseLocalZipEntries(archive).map((entry) => entry.name);
    assert.deepEqual(names, [
        "assets/textures/wood/old_bark/old_bark_albedo.png",
        "assets/textures/wood/old_bark/old_bark_normal.png",
        "assets/textures/wood/old_bark/old_bark_height.png",
        "assets/textures/wood/old_bark/old_bark_ao.png"
    ]);
});

test("Godot ZIP keeps only the chosen maps, and an empty choice is refused", async () => {
    const albedo = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    const item = { fileName: "bark.png", record: { category: "wood", material: "old bark" }, normalUrl: "/normal-loop-output/n.png", heightUrl: "/normal-loop-output/h.png", aoUrl: "/normal-loop-output/a.png", readAlbedo: async () => albedo };
    const archive = await createGodotTextureZip([item], { maps: { albedo: false, normal: true, height: false, ao: true }, fetchImpl: async () => new Response(pngBytes), baseUrl: "http://localhost/" });
    assert.deepEqual(parseLocalZipEntries(archive).map((entry) => entry.name), [
        "assets/textures/wood/old_bark/old_bark_normal.png",
        "assets/textures/wood/old_bark/old_bark_ao.png"
    ]);
    assert.deepEqual(normalizeGodotMaps(undefined), { albedo: true, normal: true, height: true, ao: true });
    assert.deepEqual(normalizeGodotMaps({ albedo: false, normal: "yes" }), { albedo: false, normal: true, height: true, ao: true });
    await assert.rejects(createGodotTextureZip([item], { maps: { albedo: false, normal: false, height: false, ao: false } }), /Select at least one map/);
});

test("the ZIP folder defaults to assets/textures and can be changed", () => {
    const items = [{ fileName: "oak.png", record: { category: "wood", material: "oak" } }];
    assert.equal(godotTextureTargets(items)[0].directory, "assets/textures/wood/oak");
    assert.equal(godotTextureTargets(items, { root: "my/project/art" })[0].directory, "my/project/art/wood/oak");
    assert.equal(normalizeGodotRoot("  /game\\assets/ "), "game/assets");
    assert.equal(normalizeGodotRoot("../../x"), "x");
    assert.equal(normalizeGodotRoot("art folder!"), "art_folder_");
    assert.equal(normalizeGodotRoot(""), "assets/textures");
    assert.equal(normalizeGodotRoot(null), "assets/textures");
});
