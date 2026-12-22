import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const qualitySource = await readFile(new URL("./quality.js", import.meta.url), "utf8");
const qualityModuleUrl = `data:text/javascript;base64,${Buffer.from(qualitySource).toString("base64")}`;
const { scanImages } = await import(qualityModuleUrl);

const SAMPLE_SIZE = 64;

function makePixels(colorAt) {
    const pixels = new Uint8ClampedArray(SAMPLE_SIZE * SAMPLE_SIZE * 4);
    for (let y = 0; y < SAMPLE_SIZE; y += 1) {
        for (let x = 0; x < SAMPLE_SIZE; x += 1) {
            const offset = (y * SAMPLE_SIZE + x) * 4;
            const [red, green, blue, alpha = 255] = colorAt(x, y);
            pixels[offset] = red;
            pixels[offset + 1] = green;
            pixels[offset + 2] = blue;
            pixels[offset + 3] = alpha;
        }
    }
    return pixels;
}

function createItem(path, width, height, pixels, reads, options = {}) {
    return {
        path,
        supported: true,
        fileHandle: {
            async getFile() {
                reads.set(path, (reads.get(path) || 0) + 1);
                if (options.unreadable) throw new Error("fixture cannot be read");
                return { width, height, pixels };
            }
        }
    };
}

test("scanImages flags local issues once and keeps the largest near-duplicate", async () => {
    const reads = new Map();
    let closedBitmaps = 0;
    let canvasPixels = null;
    let progressUpdates = 0;
    const gradient = makePixels((x) => [Math.round(x * 255 / (SAMPLE_SIZE - 1)), 40, 90]);
    const checker = makePixels((x, y) => ((x + y) % 2 ? [220, 220, 220] : [30, 30, 30]));
    const black = makePixels(() => [0, 0, 0]);
    const white = makePixels(() => [255, 255, 255]);
    const transparent = makePixels(() => [0, 0, 0, 0]);
    const chromatic = makePixels((x) => (x % 2 ? [255, 0, 0] : [0, 130, 0]));

    globalThis.document = {
        createElement(tagName) {
            assert.equal(tagName, "canvas");
            return {
                width: 0,
                height: 0,
                getContext() {
                    return {
                        clearRect() { canvasPixels = null; },
                        drawImage(bitmap) { canvasPixels = bitmap.pixels; },
                        getImageData() { return { data: canvasPixels }; }
                    };
                }
            };
        }
    };
    globalThis.createImageBitmap = async (file) => ({
        width: file.width,
        height: file.height,
        pixels: file.pixels,
        close() { closedBitmaps += 1; }
    });

    try {
        const items = [
            createItem("copies/large.png", 128, 128, gradient, reads),
            createItem("copies/small.png", 64, 64, gradient, reads),
            createItem("patterns/checker.png", 128, 128, checker, reads),
            createItem("solid/black.png", 256, 256, black, reads),
            createItem("solid/white.png", 256, 256, white, reads),
            createItem("patterns/chromatic.png", 64, 64, chromatic, reads),
            createItem("alpha/tiny.png", 32, 48, transparent, reads),
            createItem("broken/unreadable.png", 128, 128, checker, reads, { unreadable: true })
        ];
        const findings = await scanImages(items, () => { progressUpdates += 1; });

        assert.deepEqual([...reads.values()], Array(items.length).fill(1));
        assert.equal(closedBitmaps, items.length - 1);
        assert.equal(progressUpdates, items.length);
        assert.equal(findings["copies/large.png"].flags.includes("duplicate"), false);
        assert.equal(findings["copies/small.png"].flags.includes("duplicate"), true);
        assert.equal(findings["copies/small.png"].retainedPath, "copies/large.png");
        assert.equal(findings["patterns/checker.png"].flags.includes("duplicate"), false);
        assert.equal(findings["solid/black.png"].flags.includes("solid"), true);
        assert.equal(findings["solid/black.png"].flags.includes("duplicate"), false);
        assert.equal(findings["solid/white.png"].flags.includes("solid"), true);
        assert.equal(findings["solid/white.png"].flags.includes("blank"), true);
        assert.equal(findings["solid/white.png"].flags.includes("duplicate"), false);
        assert.equal(findings["patterns/chromatic.png"].flags.includes("solid"), false);
        assert.equal(findings["alpha/tiny.png"].flags.includes("tiny"), true);
        assert.equal(findings["alpha/tiny.png"].flags.includes("blank"), true);
        assert.equal(findings["broken/unreadable.png"].readable, false);
        assert.equal(findings["broken/unreadable.png"].flags.includes("unreadable"), true);
    } finally {
        delete globalThis.document;
        delete globalThis.createImageBitmap;
    }
});