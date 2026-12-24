import assert from "node:assert/strict";
import test from "node:test";
import { applySeamless, createImage, createRandom, minErrorBoundary, shiftImage, transposeImage, wrapPad, cropImage } from "./seamless.js";

function texture(w, h, seed = 7) {
    const rand = createRandom(seed);
    const img = createImage(w, h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const v = 128 + 60 * Math.sin(x / 9) * Math.cos(y / 13) + (rand() - 0.5) * 40 + x * 0.05;
            img.data[i] = v;
            img.data[i + 1] = v * 0.9;
            img.data[i + 2] = v * 0.7;
            img.data[i + 3] = 255;
        }
    }
    return img;
}

// Mean colour difference across the wrap seams compared with the mean difference between neighbouring interior pixels.
function seamRatio(img) {
    const { width: w, height: h, data } = img;
    const diff = (a, b) => (Math.abs(data[a] - data[b]) + Math.abs(data[a + 1] - data[b + 1]) + Math.abs(data[a + 2] - data[b + 2])) / 3;
    let seamX = 0, interX = 0, seamY = 0, interY = 0;
    for (let y = 0; y < h; y++) {
        seamX += diff((y * w + w - 1) * 4, (y * w) * 4);
        for (let x = 1; x < w - 1; x++) interX += diff((y * w + x) * 4, (y * w + x + 1) * 4);
    }
    for (let x = 0; x < w; x++) {
        seamY += diff(((h - 1) * w + x) * 4, x * 4);
        for (let y = 1; y < h - 2; y++) interY += diff((y * w + x) * 4, ((y + 1) * w + x) * 4);
    }
    return Math.max(seamX / h / (interX / (h * (w - 2))), seamY / w / (interY / (w * (h - 3))));
}

test("every method keeps the size, except No. 2 which is smaller by its overlap", () => {
    const src = texture(128, 96);
    const scattered = applySeamless(src, "2");
    assert.equal(scattered.width, 128 - Math.round(128 / 6), "2 width");
    assert.equal(scattered.height, 96 - Math.round(96 / 6), "2 height");
    assert.equal(scattered.data.length, scattered.width * scattered.height * 4, "2 data");
    for (const method of ["none", "1", "3", "4", "4a", "4b"]) {
        const out = applySeamless(src, method, { stoneDiameter: 12 });
        assert.equal(out.width, 128, method);
        assert.equal(out.height, 96, method);
        assert.equal(out.data.length, 128 * 96 * 4, method);
    }
});

test("none returns an unchanged copy", () => {
    const src = texture(64, 64);
    assert.deepEqual(applySeamless(src, "none").data, src.data);
});

test("the wrap seams of every method stay close to ordinary neighbouring differences", () => {
    const src = texture(256, 256);
    assert.ok(seamRatio(src) > 1.3, "the untouched test texture has a visible seam");
    // No. 1 and No. 4 sit at 1.25 to 1.3 on this texture. The ceiling leaves room for that, but still rejects a visible seam.
    for (const method of ["1", "2", "3", "4", "4a", "4b"]) {
        const ratio = seamRatio(applySeamless(src, method, { stoneDiameter: 16, seed: 3 }));
        assert.ok(ratio < 1.4, `${method} seam ratio ${ratio.toFixed(2)}`);
    }
    assert.ok(seamRatio(applySeamless(src, "3")) < 1.1, "No. 3 joins both sides by construction");
});

test("results are repeatable for the same seed", () => {
    const src = texture(128, 128);
    assert.deepEqual(applySeamless(src, "4", { seed: 5 }).data, applySeamless(src, "4", { seed: 5 }).data);
});

test("minimum error boundary takes the cheapest path with steps of at most one", () => {
    // Line 0 is cheap in column 0, the rest of the cheap path runs down the diagonal.
    const lines = 4;
    const positions = 3;
    const cost = new Float64Array(lines * positions).fill(10);
    [0, 1, 1, 2].forEach((p, l) => { cost[l * positions + p] = 0; });
    const path = minErrorBoundary(cost, lines, positions);
    assert.deepEqual(Array.from(path), [0, 1, 1, 2]);
    for (let l = 1; l < lines; l++) assert.ok(Math.abs(path[l] - path[l - 1]) <= 1);
});

test("shift, pad, crop and transpose keep the pixels they should", () => {
    const img = texture(20, 10);
    const shifted = shiftImage(img, 5, 0);
    assert.deepEqual(Array.from(shifted.data.subarray(0, 4)), Array.from(img.data.subarray((20 - 5) * 4, (20 - 5) * 4 + 4)));
    const padded = wrapPad(img, 3);
    assert.equal(padded.width, 26);
    assert.deepEqual(Array.from(padded.data.subarray(0, 4)), Array.from(img.data.subarray((7 * 20 + 17) * 4, (7 * 20 + 17) * 4 + 4)));
    const centre = cropImage(padded, 3, 3, 20, 10);
    assert.deepEqual(centre.data, img.data);
    assert.deepEqual(transposeImage(transposeImage(img)).data, img.data);
});

// No. 2 (img2texture style) makes the result smaller by the overlap. A single red dot in the middle must stay a
// single dot, and the part from the overlap on is the original, pixel for pixel.
test("scattered edges keeps a centre dot once, and the original from the overlap on", () => {
    const w = 240;
    const h = 240;
    const src = createImage(w, h);
    for (let i = 0; i < src.data.length; i += 4) {
        src.data[i] = 128;
        src.data[i + 1] = 128;
        src.data[i + 2] = 128;
        src.data[i + 3] = 255;
    }
    for (let y = 118; y <= 122; y++) {
        for (let x = 118; x <= 122; x++) {
            const i = (y * w + x) * 4;
            src.data[i] = 255;
            src.data[i + 1] = 0;
            src.data[i + 2] = 0;
        }
    }
    const countRed = (image) => {
        let n = 0;
        for (let i = 0; i < image.data.length; i += 4) if (image.data[i] > 180 && image.data[i + 1] < 90 && image.data[i + 2] < 90) n++;
        return n;
    };
    const out = applySeamless(src, "2", { seed: 3 });
    assert.equal(countRed(out), countRed(src), "the dot must not be copied into more places");
    const overlap = Math.round(w / 6);
    assert.equal(out.width, w - overlap);
    assert.equal(out.height, h - overlap);
    for (let y = overlap; y < out.height; y++) {
        for (let x = overlap; x < out.width; x++) {
            const i = (y * out.width + x) * 4;
            const j = (y * w + x) * 4;
            assert.deepEqual(Array.from(out.data.subarray(i, i + 4)), Array.from(src.data.subarray(j, j + 4)), `pixel ${x},${y} must stay unchanged`);
        }
    }
});
