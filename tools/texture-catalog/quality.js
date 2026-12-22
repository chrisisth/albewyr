const SAMPLE_SIZE = 64;
const HASH_SIZE = 8;
const TINY_DIMENSION = 64;
const DUPLICATE_DISTANCE = 3;
const COLOR_DISTANCE_THRESHOLD = 36;

function grayscale(data, x, y) {
    const offset = (y * SAMPLE_SIZE + x) * 4;
    return data[offset] * 0.299 + data[offset + 1] * 0.587 + data[offset + 2] * 0.114;
}

function perceptualHash(data) {
    let hash = 0n;
    for (let y = 0; y < HASH_SIZE; y += 1) {
        const sampleY = Math.round(y * (SAMPLE_SIZE - 1) / (HASH_SIZE - 1));
        for (let x = 0; x < HASH_SIZE; x += 1) {
            const leftX = Math.round(x * (SAMPLE_SIZE - 1) / HASH_SIZE);
            const rightX = Math.round((x + 1) * (SAMPLE_SIZE - 1) / HASH_SIZE);
            hash = (hash << 1n) | (grayscale(data, leftX, sampleY) > grayscale(data, rightX, sampleY) ? 1n : 0n);
        }
    }
    return hash.toString(16).padStart(16, "0");
}

function hammingDistance(left, right) {
    let difference = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
    let distance = 0;
    while (difference) {
        difference &= difference - 1n;
        distance += 1;
    }
    return distance;
}

function visualFlags(data) {
    let visiblePixels = 0;
    let luminanceSum = 0;
    const colorSums = [0, 0, 0];
    const colorSquaredSums = [0, 0, 0];
    const pixelCount = SAMPLE_SIZE * SAMPLE_SIZE;
    for (let offset = 0; offset < data.length; offset += 4) {
        if (data[offset + 3] < 16) continue;
        const luminance = data[offset] * 0.299 + data[offset + 1] * 0.587 + data[offset + 2] * 0.114;
        visiblePixels += 1;
        luminanceSum += luminance;
        colorSums[0] += data[offset];
        colorSums[1] += data[offset + 1];
        colorSums[2] += data[offset + 2];
        colorSquaredSums[0] += data[offset] ** 2;
        colorSquaredSums[1] += data[offset + 1] ** 2;
        colorSquaredSums[2] += data[offset + 2] ** 2;
    }
    const transparentRatio = 1 - visiblePixels / pixelCount;
    const mean = visiblePixels ? luminanceSum / visiblePixels : 0;
    const maximumColorDeviation = visiblePixels
        ? Math.max(...colorSums.map((sum, index) => Math.sqrt(Math.max(0, colorSquaredSums[index] / visiblePixels - (sum / visiblePixels) ** 2))))
        : 0;
    const solid = visiblePixels > 0 && maximumColorDeviation <= 2.5;
    return {
        blank: transparentRatio >= 0.995 || (solid && mean >= 250),
        solid,
        meanColor: visiblePixels ? colorSums.map((sum) => sum / visiblePixels) : null
    };
}

function colorsAreSimilar(left, right) {
    if (!left || !right) return left === right;
    const distance = Math.sqrt(left.reduce((sum, channel, index) => sum + (channel - right[index]) ** 2, 0));
    return distance <= COLOR_DISTANCE_THRESHOLD;
}

function findDuplicateGroups(decodedImages) {
    const parent = decodedImages.map((_, index) => index);
    const find = (index) => {
        while (parent[index] !== index) {
            parent[index] = parent[parent[index]];
            index = parent[index];
        }
        return index;
    };
    const union = (left, right) => {
        const rootLeft = find(left);
        const rootRight = find(right);
        if (rootLeft !== rootRight) parent[Math.max(rootLeft, rootRight)] = Math.min(rootLeft, rootRight);
    };
    const hashRepresentatives = new Map();
    for (let index = 0; index < decodedImages.length; index += 1) {
        const hash = decodedImages[index].hash;
        if (hashRepresentatives.has(hash)) hashRepresentatives.get(hash).push(index);
        else hashRepresentatives.set(hash, [index]);
    }
    for (const indices of hashRepresentatives.values()) {
        const colorRepresentatives = [];
        for (const index of indices) {
            const similar = colorRepresentatives.find((candidate) => colorsAreSimilar(decodedImages[index].meanColor, decodedImages[candidate].meanColor));
            if (similar === undefined) colorRepresentatives.push(index);
            else union(index, similar);
        }
    }

    const buckets = new Map();
    for (const hash of hashRepresentatives.keys()) {
        for (let part = 0; part < 4; part += 1) {
            const key = `${part}:${hash.slice(part * 4, part * 4 + 4)}`;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(hash);
        }
    }
    const comparedPairs = new Set();
    for (const hashes of buckets.values()) {
        for (let left = 0; left < hashes.length; left += 1) {
            for (let right = left + 1; right < hashes.length; right += 1) {
                const pair = `${hashes[left]}:${hashes[right]}`;
                if (comparedPairs.has(pair)) continue;
                comparedPairs.add(pair);
                if (hammingDistance(hashes[left], hashes[right]) <= DUPLICATE_DISTANCE) {
                    for (const leftIndex of hashRepresentatives.get(hashes[left])) {
                        for (const rightIndex of hashRepresentatives.get(hashes[right])) {
                            if (colorsAreSimilar(decodedImages[leftIndex].meanColor, decodedImages[rightIndex].meanColor)) union(leftIndex, rightIndex);
                        }
                    }
                }
            }
        }
    }

    const groups = new Map();
    for (let index = 0; index < decodedImages.length; index += 1) {
        const root = find(index);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(decodedImages[index]);
    }
    return [...groups.values()].filter((group) => group.length > 1);
}

function comparePaths(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}

export async function scanImages(items, onProgress = () => {}) {
    const findings = Object.create(null);
    const decodedImages = [];
    const canvas = document.createElement("canvas");
    canvas.width = SAMPLE_SIZE;
    canvas.height = SAMPLE_SIZE;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Canvas image checks are unavailable in this browser.");

    const supportedItems = items.filter((item) => item.supported);
    for (let index = 0; index < supportedItems.length; index += 1) {
        const item = supportedItems[index];
        const finding = {
            width: null,
            height: null,
            readable: false,
            flags: ["unreadable"],
            duplicateGroup: "",
            duplicateOf: "",
            retainedPath: ""
        };
        let bitmap;
        try {
            const file = await item.fileHandle.getFile();
            bitmap = await createImageBitmap(file);
            finding.width = bitmap.width;
            finding.height = bitmap.height;
            finding.readable = true;
            finding.flags = [];
            if (bitmap.width < TINY_DIMENSION || bitmap.height < TINY_DIMENSION) finding.flags.push("tiny");
            context.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
            context.drawImage(bitmap, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
            const pixels = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
            const visual = visualFlags(pixels);
            if (visual.blank) finding.flags.push("blank");
            if (visual.solid) finding.flags.push("solid");
            decodedImages.push({ item, finding, hash: perceptualHash(pixels), meanColor: visual.meanColor });
        } catch (error) {
            finding.error = String(error && error.message || error).slice(0, 240);
        } finally {
            if (bitmap) bitmap.close();
        }
        findings[item.path] = finding;
        onProgress({ completed: index + 1, total: supportedItems.length, path: item.path });
    }

    for (const group of findDuplicateGroups(decodedImages)) {
        const ordered = [...group].sort((left, right) => {
            const leftArea = left.finding.width * left.finding.height;
            const rightArea = right.finding.width * right.finding.height;
            return rightArea - leftArea || comparePaths(left.item.path, right.item.path);
        });
        const retainedPath = ordered[0].item.path;
        for (const image of ordered) {
            image.finding.duplicateGroup = retainedPath;
            image.finding.retainedPath = retainedPath;
            if (image.item.path !== retainedPath) {
                image.finding.duplicateOf = retainedPath;
                image.finding.flags.push("duplicate");
            }
        }
    }

    return findings;
}