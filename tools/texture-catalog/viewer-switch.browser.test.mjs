// Clicks through the real catalog in Chromium and checks which image is actually shown: Original, Result,
// and the map views of each. Needs the playwright package; the test is skipped when it is not installed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import zlib from "node:zlib";
import test from "node:test";

const require = createRequire(import.meta.url);
const playwright = (() => {
    try {
        return require("playwright");
    } catch {
        return null;
    }
})();

const ORIGIN = "http://localhost:8799";
const ROOT = new URL("./", import.meta.url);
const CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json"
};

// A small PNG encoder, so that the fixture and the helper's maps are real images without any dependency.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});

function crc32(bytes) {
    let c = 0xffffffff;
    for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
}

function noisePng(width, height, seed) {
    const stride = width * 4 + 1;
    const raw = Buffer.alloc(stride * height);
    let state = seed;
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width * 4; x += 1) {
            state = (state * 1103515245 + 12345) & 0x7fffffff;
            raw[y * stride + 1 + x] = (state >> 16) & 0xff;
        }
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bit depth
    header[9] = 6; // RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", header),
        pngChunk("IDAT", zlib.deflateSync(raw)),
        pngChunk("IEND", Buffer.alloc(0))
    ]);
}

// Stand-in for the local helper: returns map PNGs of the padded size that the crop code expects (64 px + 2 × 16 px).
async function serve(route) {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/generate") {
        const request = route.request().postDataJSON();
        return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
                normalUrl: "/out/normal.png",
                heightUrl: "/out/height.png",
                aoUrl: "/out/ao.png",
                parameters: request.parameters,
                parameterWarnings: []
            })
        });
    }
    if (url.pathname.startsWith("/out/")) {
        const seed = url.pathname.includes("normal") ? 11 : url.pathname.includes("height") ? 22 : 33;
        return route.fulfill({ contentType: "image/png", body: noisePng(96, 96, seed) });
    }
    if (url.pathname === "/api/store-maps") {
        const request = route.request().postDataJSON();
        const base = `/normal-loop-output/${request.runId}/round-01`;
        return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
                runId: request.runId,
                createdAt: "2026-12-24T01:00:00.000Z",
                parameters: request.parameters,
                normalUrl: `${base}/normal.png`,
                heightUrl: `${base}/height.png`,
                aoUrl: `${base}/ao.png`
            })
        });
    }
    if (url.pathname.startsWith("/normal-loop-output/")) {
        return route.fulfill({ contentType: "image/png", body: noisePng(96, 96, 44) });
    }
    if (url.pathname.startsWith("/api/")) {
        return route.fulfill({ contentType: "application/json", body: "{\"ok\":true}" });
    }
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    try {
        const body = await readFile(new URL(name, ROOT));
        const type = CONTENT_TYPES[name.slice(name.lastIndexOf("."))] || "application/octet-stream";
        return route.fulfill({ contentType: type, body });
    } catch {
        return route.fulfill({ status: 404, body: "not found" });
    }
}

// Fake folder with one image. The catalog's own files are kept in memory.
function folderScript(fixtureBase64, fileName = "stone.png", fileType = "image/png") {
    return `
        const fixtureBase64 = ${JSON.stringify(fixtureBase64)};
        const fileName = ${JSON.stringify(fileName)};
        const fileType = ${JSON.stringify(fileType)};
        const stored = Object.create(null);
        window.__stored = stored;
        const notFound = () => new DOMException("not found", "NotFoundError");
        const fileHandle = (name) => ({
            kind: "file",
            name,
            async getFile() {
                if (stored[name] !== undefined) {
                    const type = name === fileName ? fileType : "application/json";
                    return new File([stored[name]], name, { type, lastModified: name === fileName ? 3000 : 2000 });
                }
                if (name === fileName) {
                    const bytes = Uint8Array.from(atob(fixtureBase64), (c) => c.charCodeAt(0));
                    return new File([bytes], name, { type: fileType, lastModified: 1000 });
                }
                throw notFound();
            },
            async createWritable() {
                let bytes = new Uint8Array(0);
                return {
                    async write(data) {
                        bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(await new Response(data).arrayBuffer());
                    },
                    async close() { stored[name] = bytes; },
                    async abort() {},
                    async seek() {},
                    async truncate() {}
                };
            }
        });
        const root = {
            kind: "directory",
            name: "fixture",
            async *entries() { yield [fileName, fileHandle(fileName)]; },
            async getFileHandle(name, options = {}) {
                if (name === fileName) return fileHandle(name);
                if (!options.create && stored[name] === undefined) throw notFound();
                return fileHandle(name);
            },
            async getDirectoryHandle() { throw notFound(); },
            async queryPermission() { return "granted"; },
            async requestPermission() { return "granted"; },
            async removeEntry() {}
        };
        window.showDirectoryPicker = async () => root;
    `;
}

// Runs inside the page: says which view is visible and a pixel hash of the image it shows.
function installSnapshot() {
    window.__snapshot = () => {
        const hashOf = (img) => {
            if (!img || !img.complete || !img.naturalWidth) return { loaded: false, hash: null };
            const canvas = document.createElement("canvas");
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            const context = canvas.getContext("2d");
            context.drawImage(img, 0, 0);
            const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
            let hash = 2166136261;
            for (let i = 0; i < data.length; i += 1) {
                hash ^= data[i];
                hash = Math.imul(hash, 16777619);
            }
            return { loaded: true, hash: `${canvas.width}x${canvas.height}:${(hash >>> 0).toString(16)}` };
        };
        const shown = (id) => {
            const container = document.getElementById(id);
            if (getComputedStyle(container).display === "none") return null;
            const block = [...container.children].find((child) => child.classList.contains("detail-preview-block")
                && getComputedStyle(child).display !== "none");
            if (!block) return null;
            return { view: block.dataset.view, ...hashOf(block.querySelector("img")) };
        };
        const stack = shown("viewer-stack");
        const result = shown("crop-maps");
        const shownImage = stack || result;
        return {
            setVisible: getComputedStyle(document.getElementById("viewer-set")).display !== "none",
            activeSet: document.querySelector('.viewer-set[aria-pressed="true"]')?.dataset.set ?? null,
            activeView: document.querySelector('.viewer-view[aria-pressed="true"]')?.dataset.view ?? null,
            stack,
            result,
            loaded: Boolean(shownImage && shownImage.loaded)
        };
    };
}

async function snapshot(page) {
    await page.waitForFunction(() => window.__snapshot().loaded, null, { timeout: 15000 });
    return page.evaluate(() => window.__snapshot());
}

test("Original and Result switch the big image, and map views follow", {
    skip: playwright ? false : "playwright is not installed",
    timeout: 180000
}, async () => {
    // A 64 × 64 noise image: any processing changes its pixels.
    const fixture = noisePng(64, 64, 7);
    const browser = await playwright.chromium.launch({ headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        await page.route(`${ORIGIN}/**`, serve);
        await page.addInitScript({ content: folderScript(fixture.toString("base64")) });
        await page.goto(`${ORIGIN}/index.html`);
        await page.evaluate(installSnapshot);

        await page.click("#open-folder");
        await page.click('.asset-tile-detail[data-path="stone.png"]');
        await page.waitForFunction(() => !document.getElementById("detail-panel").hidden);

        // Before any processing: only the source is shown.
        const original = await snapshot(page);
        assert.equal(original.activeSet, "catalog");
        assert.equal(original.stack?.view, "texture");
        assert.equal(original.result, null, "the result block must be hidden while Original is shown");
        const originalHash = original.stack.hash;

        // Method "2" on the whole image, without a crop. The view jumps to Result by itself.
        await page.selectOption("#seamless-method", "2");
        await page.click("#crop-generate");
        await page.waitForFunction(() => !document.getElementById("crop-export").disabled, null, { timeout: 60000 });

        const result = await snapshot(page);
        assert.equal(result.setVisible, true, "Original/Result switch is shown once a result exists");
        assert.equal(result.activeSet, "result", "the view must jump to Result after generating");
        assert.equal(result.stack, null, "the source must be hidden while Result is shown");
        assert.equal(result.result?.view, "texture");
        assert.notEqual(result.result.hash, originalHash, "the processed texture must differ from the source");

        // Back to Original and again to Result, to check the switch itself.
        await page.click('.viewer-set[data-set="catalog"]');
        const backToOriginal = await snapshot(page);
        assert.equal(backToOriginal.stack?.hash, originalHash, "Original must show the source");
        await page.click('.viewer-set[data-set="result"]');
        const again = await snapshot(page);
        assert.equal(again.result?.hash, result.result.hash, "Result must show the processed texture again");

        // A map view of the result.
        await page.click('.viewer-view[data-view="normal"]');
        const resultNormal = await snapshot(page);
        assert.equal(resultNormal.result?.view, "normal");
        assert.notEqual(resultNormal.result.hash, result.result.hash, "the normal map must differ from the texture");

        // Back to Original: the source is shown again, and the normal view is not available there.
        await page.click('.viewer-set[data-set="catalog"]');
        const back = await snapshot(page);
        assert.equal(back.activeSet, "catalog");
        assert.equal(back.result, null);
        assert.equal(back.stack?.view, "texture");
        assert.equal(back.stack.hash, originalHash, "Original must show the source again");

        // The tile check opens on the edited result, and can still be switched to the source by hand.
        await page.click("#tile-toggle");
        assert.equal(await page.evaluate(() => document.getElementById("tile-source").value), "result");
        await page.selectOption("#tile-source", "source");
        assert.equal(await page.evaluate(() => document.getElementById("tile-source").value), "source");

        // Replace original: two separate confirmations. Cancel at either step changes nothing.
        const storeRequests = [];
        page.on("request", (request) => {
            if (new URL(request.url()).pathname === "/api/store-maps") storeRequests.push(request.url());
        });
        const dialogOpen = () => page.evaluate(() => document.getElementById("replace-dialog").open);
        await page.click("#crop-replace");
        assert.equal(await dialogOpen(), true);
        assert.match(await page.textContent("#replace-message"), /^Replace stone\.png with the processed result/);
        await page.click("#replace-confirm");
        assert.match(await page.textContent("#replace-message"), /^Really replace stone\.png/);
        await page.click("#replace-cancel");
        assert.equal(await dialogOpen(), false);
        await page.click("#crop-replace");
        await page.click("#replace-cancel");
        assert.equal(await dialogOpen(), false);
        assert.equal(storeRequests.length, 0, "cancelling must not touch the helper or the file");
        assert.equal(await page.evaluate(() => window.__stored["stone.png"] === undefined), true);

        // Both confirmations: the maps are stored once, the file is written under its own name and format.
        await page.click("#crop-replace");
        await page.click("#replace-confirm");
        await page.click("#replace-confirm");
        await page.waitForFunction(() => /was replaced/.test(document.getElementById("crop-status").textContent), null, { timeout: 30000 });
        assert.equal(storeRequests.length, 1, "one helper call stores the three maps");
        const written = await page.evaluate(() => {
            const bytes = window.__stored["stone.png"];
            return { size: bytes ? bytes.byteLength : 0, png: Boolean(bytes) && [0x89, 0x50, 0x4e, 0x47].every((value, index) => bytes[index] === value) };
        });
        assert.equal(written.png, true, "the file keeps its PNG format");
        assert.ok(written.size > 0);

        // The image now shows the replaced file as Original, and the old result is gone.
        const afterReplace = await snapshot(page);
        assert.equal(afterReplace.activeSet, "catalog");
        assert.equal(afterReplace.result, null);
        assert.notEqual(afterReplace.stack.hash, originalHash, "Original must show the replaced texture");
        assert.equal(await page.evaluate(() => document.getElementById("crop-replace").disabled), true);
        assert.equal(await page.evaluate(() => document.getElementById("crop-export").disabled), true);

        assert.deepEqual(pageErrors, []);
    } finally {
        await browser.close();
    }
});

// Replace original for JPEG and WebP: the file keeps its name and format, and its size comes from the processed result.
for (const [fileName, fileType, signature] of [
    ["stone.jpg", "image/jpeg", [0xff, 0xd8, 0xff]],
    ["stone.webp", "image/webp", [0x52, 0x49, 0x46, 0x46]]
]) {
    test(`Replace original keeps ${fileName} in its own format`, {
        skip: playwright ? false : "playwright is not installed",
        timeout: 180000
    }, async () => {
        const fixture = noisePng(64, 64, 9);
        const browser = await playwright.chromium.launch({ headless: true });
        try {
            const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
            const pageErrors = [];
            page.on("pageerror", (error) => pageErrors.push(error.message));
            await page.route(`${ORIGIN}/**`, serve);
            await page.addInitScript({ content: folderScript(fixture.toString("base64"), fileName, fileType) });
            await page.goto(`${ORIGIN}/index.html`);
            await page.click("#open-folder");
            await page.click(`.asset-tile-detail[data-path="${fileName}"]`);
            await page.waitForFunction(() => !document.getElementById("detail-panel").hidden);
            await page.selectOption("#seamless-method", "2");
            await page.click("#crop-generate");
            await page.waitForFunction(() => !document.getElementById("crop-export").disabled, null, { timeout: 60000 });
            await page.click("#crop-replace");
            await page.click("#replace-confirm");
            await page.click("#replace-confirm");
            await page.waitForFunction(() => /was replaced/.test(document.getElementById("crop-status").textContent), null, { timeout: 30000 });

            const written = await page.evaluate(async (name) => {
                const bytes = window.__stored[name];
                if (!bytes) return null;
                const bitmap = await createImageBitmap(new Blob([bytes]));
                const size = { width: bitmap.width, height: bitmap.height };
                bitmap.close();
                return { head: Array.from(bytes.slice(0, 12)), size, byteLength: bytes.length };
            }, fileName);
            assert.ok(written, "the file must be written under its own name");
            assert.deepEqual(written.head.slice(0, signature.length), signature, `the file must be ${fileType}`);
            if (fileType === "image/webp") assert.deepEqual(written.head.slice(8, 12), [0x57, 0x45, 0x42, 0x50], "WebP container");
            assert.deepEqual(written.size, { width: 53, height: 53 }, "the processed result is the 64 × 64 source minus the 11 px overlap of No. 2");
            // The saved catalog entry must describe the new file: its size, its date and the maps of this replacement.
            const entryOf = (text) => JSON.parse(text)[fileName];
            const catalogText = await page.evaluate(async () => {
                const value = window.__stored["catalog.json"];
                return value instanceof Blob ? await value.text() : new TextDecoder().decode(value);
            });
            const entry = entryOf(catalogText);
            assert.ok(entry, "the catalog must keep an entry for the replaced file");
            assert.equal(entry.fileSize, written.byteLength, "the catalog size must match the new file");
            assert.equal(entry.lastModified, 3000, "the catalog date must match the new file");
            assert.equal(entry.normalMap?.runId, entry.normalMapRuns?.[0] ?? entry.normalMap?.runId, "the map references must point at the one replacement run");
            assert.match(entry.normalMap?.normalUrl ?? "", /normal\.png$/);
            const runIdBefore = entry.normalMap?.runId;
            // A rescan of the folder must keep the replacement entry and its maps.
            await page.click("#open-folder");
            await page.waitForTimeout(3000);
            const rescanText = await page.evaluate(async () => {
                const value = window.__stored["catalog.json"];
                return value instanceof Blob ? await value.text() : new TextDecoder().decode(value);
            });
            const rescanEntry = entryOf(rescanText);
            assert.ok(rescanEntry, "a rescan must keep the entry");
            assert.equal(rescanEntry.normalMap?.runId, runIdBefore, "a rescan must keep the replacement maps");
            assert.equal(rescanEntry.fileSize, written.byteLength, "a rescan must keep the new size");
            assert.deepEqual(pageErrors, []);
        } finally {
            await browser.close();
        }
    });
}

test("Replace original leaves the source untouched when the helper fails", {
    skip: playwright ? false : "playwright is not installed",
    timeout: 180000
}, async () => {
    const fixture = noisePng(64, 64, 5);
    const browser = await playwright.chromium.launch({ headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await page.route(`${ORIGIN}/**`, serve);
        // Registered after the general route, so this answer wins for the store call only.
        await page.route(`${ORIGIN}/api/store-maps`, (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{\"error\":\"helper failed\"}" }));
        await page.addInitScript({ content: folderScript(fixture.toString("base64"), "stone.jpg", "image/jpeg") });
        await page.goto(`${ORIGIN}/index.html`);
        await page.click("#open-folder");
        await page.click('.asset-tile-detail[data-path="stone.jpg"]');
        await page.waitForFunction(() => !document.getElementById("detail-panel").hidden);
        await page.selectOption("#seamless-method", "2");
        await page.click("#crop-generate");
        await page.waitForFunction(() => !document.getElementById("crop-export").disabled, null, { timeout: 60000 });
        await page.click("#crop-replace");
        await page.click("#replace-confirm");
        await page.click("#replace-confirm");
        await page.waitForFunction(() => /Nothing was replaced/.test(document.getElementById("crop-status").textContent), null, { timeout: 30000 });
        assert.equal(await page.evaluate(() => window.__stored["stone.jpg"] === undefined), true, "the original file must not be written");
    } finally {
        await browser.close();
    }
});
