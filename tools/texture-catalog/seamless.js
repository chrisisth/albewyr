// Seamless methods for RGBA images. Pure functions, no DOM.
// An image is { width, height, data } with data as RGBA bytes (Uint8ClampedArray).
// Every method returns an image of the same size whose edges join up when the texture is tiled.

export const SEAMLESS_METHODS = [
    { id: "none", label: "No processing" },
    { id: "2", label: "No. 1 Scattered edges" },
    { id: "3", label: "No. 2 Smoothed copies of all sides" },
    { id: "1", label: "No. 3 Smoothed collage" },
    { id: "4", label: "No. 4 Restoring frame" },
    { id: "4a", label: "No. 4-A Small stones" },
    { id: "4b", label: "No. 4-B Grass" }
];

export function createImage(width, height, data = new Uint8ClampedArray(width * height * 4)) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new TypeError("Image size must be positive integers.");
    }
    if (data.length !== width * height * 4) throw new TypeError("Image data does not match its size.");
    return { width, height, data };
}

export function cloneImage(image) {
    return createImage(image.width, image.height, new Uint8ClampedArray(image.data));
}

function mod(value, size) {
    return ((value % size) + size) % size;
}

// Moves every pixel by (dx, dy) and wraps around the edges.
export function shiftImage(image, dx, dy) {
    const { width: w, height: h, data } = image;
    const out = createImage(w, h);
    for (let y = 0; y < h; y++) {
        const sy = mod(y - dy, h);
        for (let x = 0; x < w; x++) {
            const si = (sy * w + mod(x - dx, w)) * 4;
            const di = (y * w + x) * 4;
            out.data[di] = data[si];
            out.data[di + 1] = data[si + 1];
            out.data[di + 2] = data[si + 2];
            out.data[di + 3] = data[si + 3];
        }
    }
    return out;
}

// Tiles the image around itself by `pad` pixels on each side, so a processing step sees the wrapped neighbours.
export function wrapPad(image, pad) {
    const { width: w, height: h, data } = image;
    const out = createImage(w + 2 * pad, h + 2 * pad);
    for (let y = 0; y < out.height; y++) {
        const sy = mod(y - pad, h);
        for (let x = 0; x < out.width; x++) {
            const si = (sy * w + mod(x - pad, w)) * 4;
            const di = (y * out.width + x) * 4;
            out.data.set(data.subarray(si, si + 4), di);
        }
    }
    return out;
}

export function cropImage(image, x, y, width, height) {
    const out = createImage(width, height);
    for (let row = 0; row < height; row++) {
        const si = ((y + row) * image.width + x) * 4;
        out.data.set(image.data.subarray(si, si + width * 4), row * width * 4);
    }
    return out;
}

export function transposeImage(image) {
    const { width: w, height: h, data } = image;
    const out = createImage(h, w);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const si = (y * w + x) * 4;
            const di = (x * h + y) * 4;
            out.data[di] = data[si];
            out.data[di + 1] = data[si + 1];
            out.data[di + 2] = data[si + 2];
            out.data[di + 3] = data[si + 3];
        }
    }
    return out;
}

// Small deterministic random generator, so a seed gives the same result every time.
export function createRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function transposeField(field, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[x * h + y] = field[y * w + x];
    return out;
}

// Box blur of each row with wrap-around, using a running sum.
function blurRowsWrap(src, w, h, r) {
    const out = new Float32Array(w * h);
    const k = 1 / (2 * r + 1);
    const ext = new Float32Array(w + 2 * r);
    for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let i = 0; i < w + 2 * r; i++) ext[i] = src[row + mod(i - r, w)];
        let s = 0;
        for (let i = 0; i < 2 * r; i++) s += ext[i];
        for (let x = 0; x < w; x++) {
            s += ext[x + 2 * r];
            out[row + x] = s * k;
            s -= ext[x];
        }
    }
    return out;
}

export function boxBlurWrap(src, w, h, r) {
    const horizontal = blurRowsWrap(src, w, h, r);
    const vertical = blurRowsWrap(transposeField(horizontal, w, h), h, w, r);
    return transposeField(vertical, h, w);
}

// Random field, blurred and scaled to -1..1, used to roughen the scattered edges.
function smoothNoise(w, h, rand) {
    const field = new Float32Array(w * h);
    for (let i = 0; i < field.length; i++) field[i] = rand() * 2 - 1;
    const r = Math.max(2, Math.round(Math.min(w, h) / 64));
    const blurred = boxBlurWrap(field, w, h, r);
    let peak = 0;
    for (let i = 0; i < blurred.length; i++) peak = Math.max(peak, Math.abs(blurred[i]));
    if (peak > 0) for (let i = 0; i < blurred.length; i++) blurred[i] /= peak;
    return blurred;
}

// 0 at both ends of the axis, 1 in the middle.
function tent(i, n) {
    return n < 2 ? 1 : 1 - Math.abs((2 * i) / (n - 1) - 1);
}

// No. 1: the image is blended with a copy shifted by half its width. The original is opaque in the middle and
// fades out towards both edges, where the shifted copy has no seam.
function collageHorizontal(image) {
    const { width: w, height: h, data } = image;
    const out = createImage(w, h);
    const shift = Math.floor(w / 2);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const m = tent(x, w);
            const si = (y * w + x) * 4;
            const ci = (y * w + mod(x + shift, w)) * 4;
            for (let c = 0; c < 4; c++) out.data[si + c] = m * data[si + c] + (1 - m) * data[ci + c];
        }
    }
    return out;
}

// No. 2 (img2texture style): the result is smaller by the overlap o. For x < o the output mixes the original at x
// (candidate A) with the original at w - o + x (candidate B). A ramp t runs from 0 at x = 0 to 1 at x = o - 1, and
// a smoothed noise field moves the boundary, so every pixel comes entirely from one candidate. Columns from o on
// are the original. Column 0 is then the column that follows the last output column, so the join is continuous.
function scatteredHorizontal(image, noise) {
    const { width: w, height: h, data } = image;
    const overlap = Math.max(2, Math.round(w / 6));
    if (overlap >= w) throw new RangeError("The image is too narrow for this method.");
    const outW = w - overlap;
    const out = createImage(outW, h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < outW; x++) {
            const oi = (y * outW + x) * 4;
            if (x >= overlap) {
                out.data.set(data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4), oi);
                continue;
            }
            const t = x / (overlap - 1);
            const n = noise[y * w + x] * 0.5;
            const srcX = t + n * 4 * t * (1 - t) > 0.5 ? x : w - overlap + x;
            const si = (y * w + srcX) * 4;
            out.data.set(data.subarray(si, si + 4), oi);
        }
    }
    return out;
}

// No. 3: each edge gets a strip of the opposite side, half as wide as the overlap, fading inwards. The outermost
// pixel mixes both sides 50:50, which makes the wrap-around join continuous.
function sideCopiesHorizontal(image) {
    const { width: w, height: h, data } = image;
    const out = cloneImage(image);
    const overlap = Math.max(2, Math.round(w / 6));
    const strip = Math.max(1, Math.floor(overlap / 2));
    for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < strip; x++) {
            const a = 0.5 * (1 - x / strip);
            mixPixel(out.data, data, (row + x) * 4, (row + w - 1 - x) * 4, a);
        }
        for (let x = w - strip; x < w; x++) {
            const d = w - 1 - x;
            const a = 0.5 * (1 - d / strip);
            mixPixel(out.data, data, (row + x) * 4, (row + d) * 4, a);
        }
    }
    return out;
}

function mixPixel(target, source, di, si, a) {
    for (let c = 0; c < 4; c++) target[di + c] = (1 - a) * source[di + c] + a * source[si + c];
}

// Runs a horizontal pass, then the same pass on the transposed image for the vertical direction.
function bothAxes(image, pass, makeNoise) {
    let out = pass(image, makeNoise ? makeNoise(image.width, image.height) : null);
    out = transposeImage(out);
    out = pass(out, makeNoise ? makeNoise(out.width, out.height) : null);
    return transposeImage(out);
}

// Minimum error boundary cut: one position per line, neighbouring lines differ by at most one.
// cost is laid out as cost[line * positions + position]; returns the chosen position for every line.
export function minErrorBoundary(cost, lines, positions) {
    const acc = new Float64Array(lines * positions);
    const step = new Int8Array(lines * positions);
    for (let p = 0; p < positions; p++) acc[p] = cost[p];
    for (let l = 1; l < lines; l++) {
        for (let p = 0; p < positions; p++) {
            let best = acc[(l - 1) * positions + p];
            let delta = 0;
            if (p > 0 && acc[(l - 1) * positions + p - 1] < best) {
                best = acc[(l - 1) * positions + p - 1];
                delta = -1;
            }
            if (p < positions - 1 && acc[(l - 1) * positions + p + 1] < best) {
                best = acc[(l - 1) * positions + p + 1];
                delta = 1;
            }
            acc[l * positions + p] = cost[l * positions + p] + best;
            step[l * positions + p] = delta;
        }
    }
    const path = new Int32Array(lines);
    let p = 0;
    for (let q = 1; q < positions; q++) {
        if (acc[(lines - 1) * positions + q] < acc[(lines - 1) * positions + p]) p = q;
    }
    for (let l = lines - 1; l >= 0; l--) {
        path[l] = p;
        if (l > 0) p += step[l * positions + p];
    }
    return path;
}

// Patch-based repair of the seam cross, used by the restoring-frame methods.
function fillBand(frame, options) {
    const { start, bandWidth, patch, overlap, avoidX, avoidY, topCount, feather, rand } = options;
    const { width: w, height: h, data } = frame;
    const source = cloneImage(frame);
    const left = start - overlap;
    if (left < 0 || left + patch > w) throw new RangeError("The patch does not fit next to the seam.");
    const candidates = sampleCandidates(w, h, patch, avoidX, avoidY, 1500, rand);
    const step = patch - overlap;
    const rows = [];
    for (let y = 0; ; y += step) {
        if (y + patch >= h) {
            rows.push(h - patch);
            break;
        }
        rows.push(y);
    }
    let previousEnd = -1;
    rows.forEach((top, index) => {
        const topOverlap = index === 0 ? 0 : previousEnd - top;
        const scored = candidates.map((c) => ({ c, cost: patchCost(source, data, w, c, left, top, patch, overlap, topOverlap) }));
        scored.sort((a, b) => a.cost - b.cost);
        const pool = Math.max(1, Math.min(topCount, scored.length));
        const chosen = scored[Math.min(pool - 1, Math.floor(rand() * pool))].c;
        const leftCost = new Float64Array(patch * overlap);
        for (let py = 0; py < patch; py++) {
            for (let px = 0; px < overlap; px++) leftCost[py * overlap + px] = pixelDiff(source, chosen, px, py, data, w, left, top);
        }
        const leftCut = minErrorBoundary(leftCost, patch, overlap);
        let topCut = null;
        if (topOverlap > 0) {
            const topCost = new Float64Array(patch * topOverlap);
            for (let px = 0; px < patch; px++) {
                for (let py = 0; py < topOverlap; py++) topCost[px * topOverlap + py] = pixelDiff(source, chosen, px, py, data, w, left, top);
            }
            topCut = minErrorBoundary(topCost, patch, topOverlap);
        }
        for (let py = 0; py < patch; py++) {
            for (let px = 0; px < patch; px++) {
                let a = 1;
                if (px < overlap) a = Math.min(a, ramp(px - leftCut[py], feather));
                if (topCut && py < topOverlap) a = Math.min(a, ramp(py - topCut[px], feather));
                if (a <= 0) continue;
                const di = ((top + py) * w + left + px) * 4;
                const si = ((chosen.y + py) * w + chosen.x + px) * 4;
                for (let c = 0; c < 4; c++) data[di + c] = (1 - a) * data[di + c] + a * source.data[si + c];
            }
        }
        previousEnd = top + patch;
    });
    return frame;
}

// Maps a distance to the cut (in pixels) to the share of the patch used there.
function ramp(distance, feather) {
    if (feather <= 0) return distance >= 0 ? 1 : 0;
    return Math.min(1, Math.max(0, (distance + feather) / (2 * feather)));
}

function pixelDiff(source, chosen, px, py, data, w, left, top) {
    const si = ((chosen.y + py) * w + chosen.x + px) * 4;
    const di = ((top + py) * w + left + px) * 4;
    let sum = 0;
    for (let c = 0; c < 3; c++) {
        const d = source.data[si + c] - data[di + c];
        sum += d * d;
    }
    return sum;
}

function patchCost(source, data, w, candidate, left, top, patch, overlap, topOverlap) {
    let cost = 0;
    for (let py = 0; py < patch; py++) {
        for (let px = 0; px < overlap; px++) cost += pixelDiff(source, candidate, px, py, data, w, left, top);
    }
    for (let px = overlap; topOverlap > 0 && px < patch; px++) {
        for (let py = 0; py < topOverlap; py++) cost += pixelDiff(source, candidate, px, py, data, w, left, top);
    }
    return cost;
}

function sampleCandidates(w, h, patch, avoidX, avoidY, count, rand) {
    const maxX = w - patch;
    const maxY = h - patch;
    if (maxX < 0 || maxY < 0) throw new RangeError("The patch is larger than the image.");
    const list = [];
    for (let attempt = 0; list.length < count && attempt < count * 50; attempt++) {
        const x = Math.floor(rand() * (maxX + 1));
        const y = Math.floor(rand() * (maxY + 1));
        if (x < avoidX[1] && x + patch > avoidX[0]) continue;
        if (y < avoidY[1] && y + patch > avoidY[0]) continue;
        list.push({ x, y });
    }
    if (!list.length) throw new RangeError("No undamaged area is large enough for this patch size.");
    return list;
}

// Brightness evening for grass: removes the large-scale light variation before the repair.
function equalizeBrightness(image, radius) {
    const { width: w, height: h, data } = image;
    const lum = new Float32Array(w * h);
    let mean = 0;
    for (let i = 0; i < w * h; i++) {
        lum[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
        mean += lum[i];
    }
    mean /= w * h;
    const low = boxBlurWrap(lum, w, h, radius);
    const out = cloneImage(image);
    for (let i = 0; i < w * h; i++) {
        const shift = mean - low[i];
        for (let c = 0; c < 3; c++) out.data[i * 4 + c] = Math.min(255, Math.max(0, data[i * 4 + c] + shift));
    }
    return out;
}

// Patch-based repair: shift the image by half so the seams sit in the middle, refill the cross they leave
// with patches from undamaged areas, then shift back.
export function restoringFrame(image, { patch = 48, overlap = null, topCount = 5, feather = 0, seed = 1, equalize = false } = {}) {
    const { width: w, height: h } = image;
    const size = Math.max(8, Math.min(patch, Math.floor(Math.min(w, h) / 3)));
    const ov = overlap ?? Math.max(2, Math.round(size / 6));
    const rand = createRandom(seed);
    const base = equalize ? equalizeBrightness(image, Math.max(8, Math.round(Math.min(w, h) / 8))) : image;
    const shiftX = Math.floor(w / 2);
    const shiftY = Math.floor(h / 2);
    let frame = shiftImage(base, shiftX, shiftY);
    const bandWidth = size - ov;
    const bandX = Math.floor(w / 2) - Math.floor(bandWidth / 2);
    const bandY = Math.floor(h / 2) - Math.floor(bandWidth / 2);
    fillBand(frame, { start: bandX, bandWidth, patch: size, overlap: ov, avoidX: [bandX, bandX + bandWidth], avoidY: [bandY, bandY + bandWidth], topCount, feather, rand });
    const transposed = transposeImage(frame);
    fillBand(transposed, { start: bandY, bandWidth, patch: size, overlap: ov, avoidX: [bandY, bandY + bandWidth], avoidY: [bandX, bandX + bandWidth], topCount, feather, rand });
    frame = transposeImage(transposed);
    return shiftImage(frame, -shiftX, -shiftY);
}

// Applies one of the SEAMLESS_METHODS. options.stoneDiameter is used by 4-A, seed makes the random choices repeatable.
export function applySeamless(image, method, { seed = 1, stoneDiameter = 20 } = {}) {
    switch (method) {
        case "none":
            return cloneImage(image);
        case "1":
            return bothAxes(image, (img) => collageHorizontal(img));
        case "2":
            return bothAxes(image, (img, noise) => scatteredHorizontal(img, noise), (w, h) => smoothNoise(w, h, createRandom(seed)));
        case "3":
            return bothAxes(image, (img) => sideCopiesHorizontal(img));
        case "4":
            return restoringFrame(image, { patch: 48, topCount: 5, seed });
        case "4a": {
            if (!(stoneDiameter >= 2)) throw new RangeError("The stone diameter must be at least 2 pixels.");
            const patch = Math.round(stoneDiameter * 1.75);
            return restoringFrame(image, { patch, overlap: Math.max(2, Math.round(patch / 3)), topCount: 5, seed });
        }
        case "4b":
            return restoringFrame(image, { patch: 24, overlap: 4, topCount: Math.max(10, Math.round(image.width / 8)), feather: 3, seed, equalize: true });
        default:
            throw new TypeError(`Unknown seamless method: ${method}`);
    }
}
