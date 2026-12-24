import assert from "node:assert/strict";
import test from "node:test";
import { MIN_CROP_FRACTION, containedImageBox, cropPixelRect, fullCropRect, isFullCrop, setCropEdge } from "./crop.js";

test("setCropEdge clamps to the image and keeps a minimum size", () => {
    let rect = fullCropRect();
    rect = setCropEdge(rect, "left", -0.5);
    assert.equal(rect.x0, 0);
    rect = setCropEdge(rect, "right", 0.2);
    assert.equal(rect.x1, 0.2);
    rect = setCropEdge(rect, "left", 0.9);
    assert.ok(Math.abs(rect.x0 - (0.2 - MIN_CROP_FRACTION)) < 1e-9);
    rect = setCropEdge(rect, "top", 2);
    assert.equal(rect.y0, 1 - MIN_CROP_FRACTION);
    assert.throws(() => setCropEdge(rect, "middle", 0.5), TypeError);
});

test("isFullCrop only reports the untouched frame", () => {
    assert.equal(isFullCrop(fullCropRect()), true);
    assert.equal(isFullCrop(setCropEdge(fullCropRect(), "bottom", 0.9)), false);
});

test("cropPixelRect maps normalized edges to whole pixels inside the source", () => {
    assert.deepEqual(cropPixelRect({ x0: 0, y0: 0, x1: 1, y1: 1 }, 512, 256), { x: 0, y: 0, width: 512, height: 256 });
    assert.deepEqual(cropPixelRect({ x0: 0.25, y0: 0.5, x1: 0.75, y1: 1 }, 400, 200), { x: 100, y: 100, width: 200, height: 100 });
});

test("cropPixelRect refuses crops that are too small or invalid sources", () => {
    assert.throws(() => cropPixelRect({ x0: 0, y0: 0, x1: 0.01, y1: 1 }, 512, 512), RangeError);
    assert.throws(() => cropPixelRect(fullCropRect(), 0, 10), TypeError);
});

test("containedImageBox centers the image like object-fit: contain", () => {
    assert.deepEqual(containedImageBox(200, 100, 100, 100), { left: 50, top: 0, width: 100, height: 100 });
    assert.deepEqual(containedImageBox(200, 100, 400, 100), { left: 0, top: 25, width: 200, height: 50 });
});
