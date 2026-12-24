// Pure geometry for the detail-view crop. Rectangles are normalized to 0..1 of the source image.

export const MIN_CROP_FRACTION = 0.05;
export const MIN_CROP_PIXELS = 16;

export function fullCropRect() {
    return { x0: 0, y0: 0, x1: 1, y1: 1 };
}

function clamp01(value) {
    return Math.min(1, Math.max(0, value));
}

// Moves one edge of the crop frame to `value`, keeping it inside the image and at least MIN_CROP_FRACTION wide or tall.
export function setCropEdge(rect, edge, value) {
    const next = { ...rect };
    const v = clamp01(Number(value));
    if (edge === "left") next.x0 = Math.min(v, rect.x1 - MIN_CROP_FRACTION);
    else if (edge === "right") next.x1 = Math.max(v, rect.x0 + MIN_CROP_FRACTION);
    else if (edge === "top") next.y0 = Math.min(v, rect.y1 - MIN_CROP_FRACTION);
    else if (edge === "bottom") next.y1 = Math.max(v, rect.y0 + MIN_CROP_FRACTION);
    else throw new TypeError(`Unknown crop edge: ${edge}`);
    next.x0 = clamp01(next.x0);
    next.x1 = clamp01(next.x1);
    next.y0 = clamp01(next.y0);
    next.y1 = clamp01(next.y1);
    return next;
}

export function isFullCrop(rect) {
    return rect.x0 === 0 && rect.y0 === 0 && rect.x1 === 1 && rect.y1 === 1;
}

// Integer pixel rectangle of the crop inside a source of width x height pixels.
export function cropPixelRect(rect, width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new TypeError("The source image needs a positive integer width and height.");
    }
    const x = Math.min(width - 1, Math.max(0, Math.floor(rect.x0 * width)));
    const y = Math.min(height - 1, Math.max(0, Math.floor(rect.y0 * height)));
    const right = Math.min(width, Math.max(x + 1, Math.round(rect.x1 * width)));
    const bottom = Math.min(height, Math.max(y + 1, Math.round(rect.y1 * height)));
    const pixels = { x, y, width: right - x, height: bottom - y };
    if (pixels.width < MIN_CROP_PIXELS || pixels.height < MIN_CROP_PIXELS) {
        throw new RangeError(`The crop must be at least ${MIN_CROP_PIXELS} pixels on each side.`);
    }
    return pixels;
}

// Where an image of natWidth x natHeight sits inside a box (object-fit: contain).
export function containedImageBox(boxWidth, boxHeight, natWidth, natHeight) {
    if (!(natWidth > 0 && natHeight > 0) || !(boxWidth > 0 && boxHeight > 0)) {
        return { left: 0, top: 0, width: 0, height: 0 };
    }
    const scale = Math.min(boxWidth / natWidth, boxHeight / natHeight);
    const width = natWidth * scale;
    const height = natHeight * scale;
    return { left: (boxWidth - width) / 2, top: (boxHeight - height) / 2, width, height };
}
