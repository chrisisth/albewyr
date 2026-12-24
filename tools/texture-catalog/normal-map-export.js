const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const ZIP_UTF8_FLAG = 0x0800;
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let value = 0; value < table.length; value += 1) {
        let current = value;
        for (let bit = 0; bit < 8; bit += 1) current = current & 1 ? 0xEDB88320 ^ current >>> 1 : current >>> 1;
        table[value] = current >>> 0;
    }
    return table;
})();

function safeSourceParts(sourcePath) {
    if (typeof sourcePath !== "string" || !sourcePath.trim()) throw new TypeError("A source-relative image path is required.");
    const normalized = sourcePath.replaceAll("\\", "/");
    if (normalized.startsWith("/") || /^[a-z]:/i.test(normalized)) throw new TypeError("The source path must be relative to the selected folder.");
    const parts = normalized.split("/").filter(Boolean);
    if (!parts.length || parts.some((part) => part === "." || part === ".." || part.includes("\0"))) {
        throw new TypeError("The source path cannot be represented safely in an archive.");
    }
    return parts;
}

function normalFilename(fileName) {
    const extension = fileName.lastIndexOf(".");
    const baseName = extension > 0 ? fileName.slice(0, extension) : fileName;
    return `${baseName}_normal.png`;
}

export function normalMapFilename(sourcePath) {
    return normalFilename(safeSourceParts(sourcePath).at(-1));
}

export function normalMapArchivePath(sourcePath) {
    const parts = safeSourceParts(sourcePath);
    parts[parts.length - 1] = normalFilename(parts.at(-1));
    return parts.join("/");
}

function safeArchiveName(name) {
    if (typeof name !== "string" || !name || name.startsWith("/") || /^[a-z]:/i.test(name) || name.includes("\\") || name.includes("\0")) {
        throw new TypeError("ZIP entries must have safe relative paths.");
    }
    const parts = name.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) throw new TypeError("ZIP entries must have safe relative paths.");
    return name;
}

function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ crc >>> 8;
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function concatenate(chunks) {
    const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

function makeHeader(length, signature) {
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, signature, true);
    return { bytes, view };
}

export function createZipArchive(entries) {
    if (!Array.isArray(entries) || entries.length > 65535) throw new TypeError("ZIP archives require between 0 and 65,535 entries.");
    const localChunks = [];
    const centralChunks = [];
    let localOffset = 0;
    const usedNames = new Set();
    for (const entry of entries) {
        const name = safeArchiveName(entry && entry.name);
        const normalizedName = name.toLocaleLowerCase();
        if (usedNames.has(normalizedName)) throw new Error(`Duplicate ZIP entry path: ${name}`);
        usedNames.add(normalizedName);
        const nameBytes = new TextEncoder().encode(name);
        const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || []);
        if (nameBytes.length > 65535 || data.length > 0xFFFFFFFF) throw new RangeError("ZIP entry exceeds the supported ZIP32 size.");
        const checksum = crc32(data);
        const local = makeHeader(30, 0x04034B50);
        local.view.setUint16(4, 20, true);
        local.view.setUint16(6, ZIP_UTF8_FLAG, true);
        local.view.setUint16(8, 0, true);
        local.view.setUint16(10, 0, true);
        local.view.setUint16(12, 0x21, true);
        local.view.setUint32(14, checksum, true);
        local.view.setUint32(18, data.length, true);
        local.view.setUint32(22, data.length, true);
        local.view.setUint16(26, nameBytes.length, true);
        local.view.setUint16(28, 0, true);
        localChunks.push(local.bytes, nameBytes, data);

        const central = makeHeader(46, 0x02014B50);
        central.view.setUint16(4, 20, true);
        central.view.setUint16(6, 20, true);
        central.view.setUint16(8, ZIP_UTF8_FLAG, true);
        central.view.setUint16(10, 0, true);
        central.view.setUint16(12, 0, true);
        central.view.setUint16(14, 0x21, true);
        central.view.setUint32(16, checksum, true);
        central.view.setUint32(20, data.length, true);
        central.view.setUint32(24, data.length, true);
        central.view.setUint16(28, nameBytes.length, true);
        central.view.setUint16(30, 0, true);
        central.view.setUint16(32, 0, true);
        central.view.setUint16(34, 0, true);
        central.view.setUint16(36, 0, true);
        central.view.setUint32(38, 0, true);
        central.view.setUint32(42, localOffset, true);
        centralChunks.push(central.bytes, nameBytes);
        localOffset += local.bytes.length + nameBytes.length + data.length;
    }

    const centralDirectory = concatenate(centralChunks);
    const end = makeHeader(22, 0x06054B50);
    end.view.setUint16(4, 0, true);
    end.view.setUint16(6, 0, true);
    end.view.setUint16(8, entries.length, true);
    end.view.setUint16(10, entries.length, true);
    end.view.setUint32(12, centralDirectory.length, true);
    end.view.setUint32(16, localOffset, true);
    end.view.setUint16(20, 0, true);
    const archive = concatenate([...localChunks, centralDirectory, end.bytes]);
    if (archive.length > 0xFFFFFFFF) throw new RangeError("ZIP archive exceeds the supported ZIP32 size.");
    return archive;
}

export async function fetchNormalMapPng(normalUrl, { fetchImpl = globalThis.fetch, baseUrl = globalThis.location?.href || "http://localhost/" } = {}) {
    if (typeof normalUrl !== "string" || !normalUrl.trim()) throw new TypeError("A normal-map URL is required.");
    if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required.");
    const base = new URL(baseUrl);
    const url = new URL(normalUrl, base);
    if (url.origin !== base.origin || !url.pathname.startsWith("/normal-loop-output/") || !url.pathname.toLocaleLowerCase().endsWith(".png")) {
        throw new TypeError("Normal-map exports must come from the local helper’s PNG output folder.");
    }
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`Could not download the generated normal map (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < PNG_SIGNATURE.length || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
        throw new Error("The generated normal-map output is not a valid PNG.");
    }
    return bytes;
}

function uniqueArchiveName(name, usedNames) {
    const normalizedName = name.toLocaleLowerCase();
    if (!usedNames.has(normalizedName)) {
        usedNames.add(normalizedName);
        return name;
    }
    const separator = name.lastIndexOf("/");
    const directory = separator < 0 ? "" : name.slice(0, separator + 1);
    const fileName = separator < 0 ? name : name.slice(separator + 1);
    const extension = fileName.lastIndexOf(".");
    const baseName = extension > 0 ? fileName.slice(0, extension) : fileName;
    const suffix = extension > 0 ? fileName.slice(extension) : "";
    let index = 2;
    let candidate = `${directory}${baseName}_${index}${suffix}`;
    while (usedNames.has(candidate.toLocaleLowerCase())) {
        index += 1;
        candidate = `${directory}${baseName}_${index}${suffix}`;
    }
    usedNames.add(candidate.toLocaleLowerCase());
    return candidate;
}

export async function createNormalMapZip(items, options = {}) {
    if (!Array.isArray(items)) throw new TypeError("Normal-map ZIP exports require an array of catalog images.");
    const usedNames = new Set();
    const entries = [];
    for (const item of items) {
        if (!item || !item.path || !item.normalMap || !item.normalMap.normalUrl) continue;
        const requestedName = normalMapArchivePath(item.path);
        entries.push({
            name: uniqueArchiveName(requestedName, usedNames),
            bytes: await fetchNormalMapPng(item.normalMap.normalUrl, options)
        });
    }
    if (!entries.length) throw new Error("No generated normal maps are available to export.");
    return createZipArchive(entries);
}

function slugName(text) {
    const slug = String(text || "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 60);
    return slug || "texture";
}

// Folder inside the ZIP. Default is assets/textures; users can change it in the export options.
export const DEFAULT_GODOT_ROOT = "assets/textures";

// Keeps letters, digits, "_" and "-" in each part, drops "." and "..", and falls back to the default when nothing is left.
export function normalizeGodotRoot(value) {
    const cleaned = String(value ?? "")
        .trim()
        .replace(/\\/g, "/")
        .split("/")
        .map((part) => part.trim())
        .filter((part) => part && part !== "." && part !== "..")
        .map((part) => part.replace(/[^A-Za-z0-9_-]+/g, "_"))
        .filter(Boolean)
        .join("/");
    return cleaned || DEFAULT_GODOT_ROOT;
}

// One Godot folder per asset: <root>/<category>/<material or file name>/.
// Two assets that would share a folder get a numbered folder name instead.
export function godotTextureTargets(items, { root = DEFAULT_GODOT_ROOT } = {}) {
    const folderRoot = normalizeGodotRoot(root);
    const usedDirectories = new Set();
    return items.map((item) => {
        const record = item.record || {};
        const category = slugName(record.category || "other");
        const material = record.material && record.material !== "unknown" ? record.material : "";
        const preferred = slugName(material || String(item.fileName || "").replace(/\.[^.]*$/, ""));
        let base = preferred;
        let index = 2;
        while (usedDirectories.has(`${category}/${base}`)) {
            base = `${preferred}_${index}`;
            index += 1;
        }
        usedDirectories.add(`${category}/${base}`);
        return { item, base, directory: `${folderRoot}/${category}/${base}` };
    });
}

// items: [{ fileName, record, normalUrl | null, heightUrl | null, aoUrl | null, readAlbedo: async () => PNG bytes }]
export const GODOT_MAP_KINDS = ["albedo", "normal", "height", "ao"];

// Missing or invalid choices count as "on", so an unset choice exports every map.
export function normalizeGodotMaps(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    return Object.fromEntries(GODOT_MAP_KINDS.map((kind) => [kind, typeof source[kind] === "boolean" ? source[kind] : true]));
}

export async function createGodotTextureZip(items, options = {}) {
    if (!Array.isArray(items)) throw new TypeError("Godot texture exports require an array of catalog images.");
    const maps = normalizeGodotMaps(options.maps);
    if (!Object.values(maps).some(Boolean)) throw new TypeError("Select at least one map to export.");
    const entries = [];
    const targets = godotTextureTargets(items, { root: options.root });
    for (const [index, { item, base, directory }] of targets.entries()) {
        if (maps.albedo) entries.push({ name: `${directory}/${base}_albedo.png`, bytes: await item.readAlbedo() });
        // Items may carry their map bytes already (crop maps); catalog items are read from the helper's output.
        if (maps.normal && (item.normalBytes || item.normalUrl)) {
            entries.push({ name: `${directory}/${base}_normal.png`, bytes: item.normalBytes || await fetchNormalMapPng(item.normalUrl, options) });
        }
        if (maps.height && (item.heightBytes || item.heightUrl)) {
            entries.push({ name: `${directory}/${base}_height.png`, bytes: item.heightBytes || await fetchNormalMapPng(item.heightUrl, options) });
        }
        if (maps.ao && (item.aoBytes || item.aoUrl)) {
            entries.push({ name: `${directory}/${base}_ao.png`, bytes: item.aoBytes || await fetchNormalMapPng(item.aoUrl, options) });
        }
        // Progress for the caller's bubble. Called once per folder, not per file.
        options.onItem?.(index + 1, targets.length);
    }
    if (!entries.length) throw new Error("No images are available to export.");
    return createZipArchive(entries);
}

export function downloadBytes(bytes, filename, mimeType = "application/octet-stream", {
    documentRef = globalThis.document,
    urlApi = globalThis.URL
} = {}) {
    if (!documentRef || !documentRef.body || !urlApi || typeof urlApi.createObjectURL !== "function") {
        throw new Error("Browser downloads are unavailable in this context.");
    }
    const url = urlApi.createObjectURL(new Blob([bytes], { type: mimeType }));
    const link = documentRef.createElement("a");
    link.href = url;
    link.download = filename;
    link.hidden = true;
    documentRef.body.append(link);
    link.click();
    link.remove();
    globalThis.setTimeout(() => urlApi.revokeObjectURL(url), 1000);
}