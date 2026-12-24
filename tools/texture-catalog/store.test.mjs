import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const storeSource = await readFile(new URL("./store.js", import.meta.url), "utf8");
const storeModuleUrl = `data:text/javascript;base64,${Buffer.from(storeSource).toString("base64")}`;
const { createDirectoryServices } = await import(storeModuleUrl);

function createFileHandle(name, initialText, size = 0, lastModified = 0) {
    const file = { text: initialText };
    return {
        kind: "file",
        name,
        async getFile() {
            return {
                size,
                lastModified,
                async text() { return file.text; }
            };
        },
        async createWritable() {
            return {
                async write(text) { file.text = text; },
                async close() {}
            };
        },
        get text() { return file.text; },
        set text(value) { file.text = value; }
    };
}

function createBinaryFileHandle(name, initialBytes, options = {}) {
    let bytes = Uint8Array.from(initialBytes);
    let pendingBytes = null;
    return {
        kind: "file",
        name,
        async getFile() {
            const file = new Blob([bytes]);
            Object.defineProperty(file, "lastModified", { value: 1000 });
            return file;
        },
        async createWritable() {
            return {
                async write(value) {
                    if (options.writeFailures && options.writeFailures.has(name)) throw new DOMException("Write denied", "NotAllowedError");
                    pendingBytes = typeof value === "string"
                        ? new TextEncoder().encode(value)
                        : new Uint8Array(await value.arrayBuffer());
                },
                async close() {
                    bytes = pendingBytes || new Uint8Array();
                    if (options.corruptWrites && options.corruptWrites.has(name)) bytes = Uint8Array.from([...bytes, 255]);
                },
                async abort() { pendingBytes = null; }
            };
        },
        get bytes() { return Uint8Array.from(bytes); }
    };
}

function createMemoryDirectory(name, options = {}) {
    const children = new Map();
    return {
        kind: "directory",
        name,
        children,
        async getFileHandle(childName, request = {}) {
            const existing = children.get(childName);
            if (existing) {
                if (existing.kind !== "file") throw new DOMException("Expected a file", "TypeMismatchError");
                return existing;
            }
            if (!request.create) throw new DOMException("Not found", "NotFoundError");
            const created = createBinaryFileHandle(childName, [], options);
            children.set(childName, created);
            return created;
        },
        async getDirectoryHandle(childName, request = {}) {
            const existing = children.get(childName);
            if (existing) {
                if (existing.kind !== "directory") throw new DOMException("Expected a directory", "TypeMismatchError");
                return existing;
            }
            if (!request.create) throw new DOMException("Not found", "NotFoundError");
            const created = createMemoryDirectory(childName, options);
            children.set(childName, created);
            return created;
        },
        async removeEntry(childName) {
            if (options.removeFailures && options.removeFailures.has(childName)) throw new DOMException("Removal denied", "NotAllowedError");
            if (!children.has(childName)) throw new DOMException("Not found", "NotFoundError");
            children.delete(childName);
        },
        async *entries() { yield* children.entries(); }
    };
}

function createMoveCatalog(root) {
    return createDirectoryServices({
        normalizeRelativePath: (path) => String(path).replace(/\\/g, "/").split("/").filter(Boolean).join("/"),
        cleanText: (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "",
        plainColorName: (value) => value,
        mapTypes: ["unknown"],
        tileableValues: ["unknown"],
        setFolderStatus() {}
    }).directoryCatalog;
}

function createMoveRoot(options = {}) {
    const root = createMemoryDirectory("root", options);
    const sourceDirectory = createMemoryDirectory("materials", options);
    root.children.set("materials", sourceDirectory);
    sourceDirectory.children.set("stone.png", createBinaryFileHandle("stone.png", [1, 2, 3, 4]));
    return { root, sourceDirectory };
}

test("directoryCatalog restores and saves quality sidecar without inventorying JSON files", async () => {
    const originalCatalog = JSON.stringify({
        "walls/rock.png": {
            description: "Existing model analysis",
            tags: ["stone", "rough", "gray", "rock", "wall"],
            fileSize: 123,
            lastModified: 1000,
            status: "done"
        }
    });
    const originalQuality = JSON.stringify({
        "walls/rock.png": {
            width: 128,
            height: 128,
            readable: true,
            flags: ["tiny"],
            duplicateGroup: "",
            duplicateOf: "",
            retainedPath: ""
        }
    });
    const catalogHandle = createFileHandle("catalog.json", originalCatalog);
    const qualityHandle = createFileHandle("_quality.json", originalQuality);
    const imageHandle = createFileHandle("rock.png", "", 123, 1000);
    const noteHandle = createFileHandle("notes.txt", "", 0, 0);
    const wallsDirectory = {
        kind: "directory",
        async *entries() {
            yield ["rock.png", imageHandle];
        }
    };
    const rootEntries = new Map([
        ["catalog.json", catalogHandle],
        ["_quality.json", qualityHandle],
        ["notes.txt", noteHandle],
        ["walls", wallsDirectory]
    ]);
    const root = {
        kind: "directory",
        async getFileHandle(name, options = {}) {
            if (rootEntries.has(name)) return rootEntries.get(name);
            if (!options.create) throw new DOMException("Not found", "NotFoundError");
            const created = createFileHandle(name, "");
            rootEntries.set(name, created);
            return created;
        },
        async *entries() {
            yield* rootEntries.entries();
        }
    };
    const { directoryCatalog } = createDirectoryServices({
        normalizeRelativePath: (path) => String(path).replace(/\\/g, "/").split("/").filter(Boolean).join("/"),
        cleanText: (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "",
        plainColorName: (value) => value,
        mapTypes: ["unknown"],
        tileableValues: ["unknown"],
        setFolderStatus() {}
    });

    const items = await directoryCatalog.load(root, true);
    assert.deepEqual(items.map((item) => item.path), ["walls/rock.png"]);
    assert.equal(items[0].quality.flags[0], "tiny");
    assert.equal(items[0].record.description, "Existing model analysis");
    assert.equal(items[0].record.usefulnessScore, null);
    assert.equal(items[0].record.usefulnessReason, "");

    const nextFinding = {
        width: 256,
        height: 256,
        readable: true,
        flags: [],
        duplicateGroup: "",
        duplicateOf: "",
        retainedPath: ""
    };
    directoryCatalog.setQualityResults({ "walls/rock.png": nextFinding });
    await directoryCatalog.saveQualityNow();

    assert.deepEqual(JSON.parse(qualityHandle.text), { "walls/rock.png": nextFinding });
    assert.equal(catalogHandle.text, originalCatalog);
    assert.equal(rootEntries.has("catalog.json"), true);
    assert.equal(rootEntries.has("_quality.json"), true);

    directoryCatalog.entries["walls/rock.png"] = {
        ...items[0].record,
        usefulnessScore: 4,
        usefulnessReason: "Clear stone grain."
    };
    await directoryCatalog.saveNow();
    const savedRecord = JSON.parse(catalogHandle.text)["walls/rock.png"];
    assert.equal(savedRecord.usefulnessScore, 4);
    assert.equal(savedRecord.usefulnessReason, "Clear stone grain.");

    catalogHandle.text = JSON.stringify({
        "walls/rock.png": { ...savedRecord, usefulnessScore: 7, usefulnessReason: "First line\nSecond line" }
    });
    const reloadedItems = await directoryCatalog.load(root, true);
    assert.equal(reloadedItems[0].record.usefulnessScore, null);
    assert.equal(reloadedItems[0].record.usefulnessReason, "First line Second line");
});

test("browser entrypoint and service modules parse as native modules", async () => {
    const mainSource = await readFile(new URL("./main.js", import.meta.url), "utf8");
    assert.doesNotThrow(() => new Function(mainSource.replace(/^import .*;\r?$/gm, "")));

    const normalMapSource = await readFile(new URL("./normal-map.js", import.meta.url), "utf8");
    const normalMapModuleUrl = `data:text/javascript;base64,${Buffer.from(normalMapSource).toString("base64")}`;
    const moduleExports = new Map();
    for (const fileName of ["llm.js", "store.js", "normal-map.js", "normal-map-export.js", "normal-map-presets.js", "quality.js", "ai-review.js", "crop.js", "seamless.js", "export-history.js"]) {
        let source = await readFile(new URL(`./${fileName}`, import.meta.url), "utf8");
        if (fileName === "normal-map-presets.js") source = source.replace('from "./normal-map.js"', `from "${normalMapModuleUrl}"`);
        if (fileName === "ai-review.js") {
            const llm = await readFile(new URL("./llm.js", import.meta.url), "utf8");
            source = source.replace('from "./llm.js"', `from "data:text/javascript;base64,${Buffer.from(llm).toString("base64")}"`);
        }
        moduleExports.set(fileName, await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`));
    }
    for (const [, importedNames, fileName] of mainSource.matchAll(/^import \{([^}]+)\} from "\.\/([^\"]+)";$/gm)) {
        const exports = moduleExports.get(fileName);
        for (const importedName of importedNames.split(",").map((name) => name.trim())) {
            assert.ok(exports && importedName in exports, `${importedName} should be exported by ${fileName}`);
        }
    }
    const htmlSource = await readFile(new URL("./index.html", import.meta.url), "utf8");
    assert.match(htmlSource, /<script src="main\.js" type="module"><\/script>/);
    const elementIds = [...htmlSource.matchAll(/\sid="([^"]+)"/g)].map(([, elementId]) => elementId);
    assert.equal(new Set(elementIds).size, elementIds.length, "index.html should not define duplicate element IDs");
    const connectionDetails = htmlSource.match(/<details id="connection-settings"[^>]*>[\s\S]*?<\/details>/);
    assert.ok(connectionDetails, "LM Studio controls should share a details disclosure");
    for (const elementId of ["server-url", "test-connection", "model-select"]) {
        assert.match(connectionDetails[0], new RegExp(`id="${elementId}"`), `connection disclosure should contain #${elementId}`);
    }
    assert.doesNotMatch(connectionDetails[0], /\sopen(?:[=>\s]|$)/, "connection disclosure should start collapsed");
    for (const [, elementId] of mainSource.matchAll(/document\.getElementById\("([^"]+)"\)/g)) {
        assert.match(htmlSource, new RegExp(`id="${elementId}"`), `index.html should define #${elementId}`);
    }
});

test("verified rejection move preserves paths and removes successful metadata", async () => {
    const { root, sourceDirectory } = createMoveRoot();
    const catalog = createMoveCatalog(root);
    await catalog.load(root, true);
    catalog.qualityEntries["materials/stone.png"] = { flags: ["tiny"] };

    const result = await catalog.moveToRejected(["materials/stone.png"]);
    const rejected = root.children.get("_rejected");
    const rejectedMaterials = rejected.children.get("materials");
    assert.equal(result.outcomes[0].moved, true);
    assert.deepEqual(rejectedMaterials.children.get("stone.png").bytes, new Uint8Array([1, 2, 3, 4]));
    assert.equal(sourceDirectory.children.has("stone.png"), false);
    assert.equal(catalog.items.length, 0);
    assert.equal(Object.hasOwn(catalog.entries, "materials/stone.png"), false);
    assert.equal(Object.hasOwn(catalog.qualityEntries, "materials/stone.png"), false);
    assert.equal(Object.hasOwn(JSON.parse(new TextDecoder().decode(root.children.get("catalog.json").bytes)), "materials/stone.png"), false);
    assert.equal(Object.hasOwn(JSON.parse(new TextDecoder().decode(root.children.get("_quality.json").bytes)), "materials/stone.png"), false);
    assert.deepEqual(await catalog.scanDirectory(root, true), []);
});

test("directoryCatalog persists normal-map output metadata with its source fingerprint", async () => {
    const { root, sourceDirectory } = createMoveRoot();
    const catalog = createMoveCatalog(root);
    const [item] = await catalog.load(root, true);
    const normalMap = {
        runId: "normal-run",
        normalUrl: "/normal-loop-output/normal-run/round-01/normal.png",
        generatedAt: "2026-06-22T00:00:00.000Z",
        parameters: { overlap: "MEDIUM", normal_strength: 1 },
        fileSize: item.fileSize,
        lastModified: item.lastModified
    };

    assert.deepEqual(catalog.setNormalMap(item, normalMap), normalMap);
    await catalog.saveNow();
    const saved = JSON.parse(new TextDecoder().decode(root.children.get("catalog.json").bytes));
    assert.deepEqual(saved["materials/stone.png"].normalMap, normalMap);

    const [reloaded] = await catalog.load(root, true);
    assert.deepEqual(reloaded.record.normalMap, normalMap);

    sourceDirectory.children.set("stone.png", createBinaryFileHandle("stone.png", [1, 2, 3, 4, 5]));
    const [changedSource] = await catalog.load(root, true);
    assert.equal(changedSource.record.normalMap, undefined);
    await catalog.saveNow();
    const invalidated = JSON.parse(new TextDecoder().decode(root.children.get("catalog.json").bytes));
    assert.equal(invalidated["materials/stone.png"].normalMap, undefined);
});

test("destination collisions and write/removal failures retain source bytes", async () => {
    const collision = createMoveRoot();
    const collisionDirectory = createMemoryDirectory("_rejected");
    const collisionMaterials = createMemoryDirectory("materials");
    collisionMaterials.children.set("stone.png", createBinaryFileHandle("stone.png", [9, 9, 9]));
    collisionDirectory.children.set("materials", collisionMaterials);
    collision.root.children.set("_rejected", collisionDirectory);
    const collisionCatalog = createMoveCatalog(collision.root);
    await collisionCatalog.load(collision.root, true);
    const collisionResult = await collisionCatalog.moveToRejected(["materials/stone.png"]);
    assert.equal(collisionResult.outcomes[0].moved, false);
    assert.deepEqual(collision.sourceDirectory.children.get("stone.png").bytes, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(collisionMaterials.children.get("stone.png").bytes, new Uint8Array([9, 9, 9]));

    const failures = createMoveRoot({ writeFailures: new Set(["stone.png"]), removeFailures: new Set(["permission.png"]) });
    failures.sourceDirectory.children.set("permission.png", createBinaryFileHandle("permission.png", [5, 6, 7]));
    const failureCatalog = createMoveCatalog(failures.root);
    await failureCatalog.load(failures.root, true);
    const failureResult = await failureCatalog.moveToRejected(["materials/stone.png", "materials/permission.png"]);
    assert.deepEqual(failureResult.outcomes.map((outcome) => outcome.moved), [false, false]);
    assert.deepEqual(failures.sourceDirectory.children.get("stone.png").bytes, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(failures.root.children.get("_rejected").children.get("materials").children.get("stone.png").bytes, new Uint8Array());
    assert.deepEqual(failures.sourceDirectory.children.get("permission.png").bytes, new Uint8Array([5, 6, 7]));
    assert.deepEqual(failures.root.children.get("_rejected").children.get("materials").children.get("permission.png").bytes, new Uint8Array([5, 6, 7]));

    const verification = createMoveRoot({ corruptWrites: new Set(["stone.png"]) });
    const verificationCatalog = createMoveCatalog(verification.root);
    await verificationCatalog.load(verification.root, true);
    const verificationResult = await verificationCatalog.moveToRejected(["materials/stone.png"]);
    assert.equal(verificationResult.outcomes[0].moved, false);
    assert.match(verificationResult.outcomes[0].message, /did not match the source bytes/);
    assert.deepEqual(verification.sourceDirectory.children.get("stone.png").bytes, new Uint8Array([1, 2, 3, 4]));
});
test("deleting images repairs the duplicate groups in _quality.json", async () => {
    const removed = [];
    const written = {};
    const parentHandle = { async removeEntry(name) { if (name === "locked.png") throw new Error("locked"); removed.push(name); } };
    const { directoryCatalog } = createDirectoryServices({ setFolderStatus() {} });
    directoryCatalog.handle = {
        async getFileHandle(name) {
            return { async createWritable() { return { async write(text) { written[name] = JSON.parse(text); }, async close() {} }; } };
        }
    };
    const copy = (width, group, duplicate) => ({
        width, height: width, flags: duplicate ? ["duplicate"] : [],
        duplicateGroup: group, duplicateOf: duplicate ? group : "", retainedPath: group
    });
    const names = ["big.png", "mid.png", "small.png", "pair.png", "twin.png", "locked.png"];
    directoryCatalog.items = names.map((name) => ({ path: name, fileName: name, parentHandle }));
    directoryCatalog.entries = Object.fromEntries(names.map((name) => [name, { filename: name }]));
    directoryCatalog.qualityEntries = {
        "big.png": copy(512, "big.png", false),
        "mid.png": copy(256, "big.png", true),
        "small.png": copy(128, "big.png", true),
        "pair.png": copy(512, "pair.png", false),
        "twin.png": copy(256, "pair.png", true),
        "locked.png": copy(64, "", false)
    };

    const result = await directoryCatalog.deleteImages(["big.png", "twin.png", "locked.png"]);

    assert.deepEqual(removed, ["big.png", "twin.png"]);
    assert.deepEqual(result.outcomes.map((outcome) => outcome.deleted), [true, true, false]);
    assert.deepEqual(Object.keys(written["catalog.json"]), ["mid.png", "small.png", "pair.png", "locked.png"]);
    const quality = written["_quality.json"];
    assert.deepEqual(Object.keys(quality), ["mid.png", "small.png", "pair.png", "locked.png"]);
    assert.deepEqual([quality["mid.png"].flags, quality["mid.png"].duplicateGroup, quality["mid.png"].duplicateOf], [[], "mid.png", ""]);
    assert.deepEqual([quality["small.png"].flags, quality["small.png"].duplicateOf], [["duplicate"], "mid.png"]);
    assert.deepEqual([quality["pair.png"].duplicateGroup, quality["pair.png"].retainedPath], ["", ""]);
});
