const DIRECTORY_DB_NAME = "textureCatalogDirectory";
const DIRECTORY_STORE_NAME = "handles";
const DIRECTORY_HANDLE_KEY = "lastDirectory";
const SUPPORTED_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"]);
const UNSUPPORTED_EXTENSIONS = new Set(["tga", "tif", "tiff", "exr", "dds", "psd", "ktx", "ktx2", "hdr", "heic"]);

function byteArraysEqual(left, right) {
    if (left.byteLength !== right.byteLength) return false;
    for (let index = 0; index < left.byteLength; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

export function normalMapRunIds(record) {
    const runs = record && Array.isArray(record.normalMapRuns) ? record.normalMapRuns : [];
    const current = record && record.normalMap ? [record.normalMap.runId] : [];
    return [...new Set([...runs, ...current])].filter((id) => typeof id === "string" && id);
}

// Drops deleted paths and repairs duplicate groups that pointed at them. If the kept copy of a
// group is gone, the largest remaining one takes its place; a group of one is dissolved.
function removeFromQuality(entries, deleted) {
    const touched = new Set();
    for (const path of deleted) {
        if (entries[path] && entries[path].duplicateGroup) touched.add(entries[path].duplicateGroup);
        delete entries[path];
    }
    for (const group of touched) {
        const members = Object.keys(entries).filter((path) => entries[path].duplicateGroup === group);
        const area = (path) => (entries[path].width || 0) * (entries[path].height || 0);
        const retained = deleted.has(group)
            ? [...members].sort((left, right) => area(right) - area(left) || (left < right ? -1 : 1))[0]
            : group;
        for (const path of members) {
            const alone = members.length < 2;
            const isDuplicate = !alone && path !== retained;
            const flags = (entries[path].flags || []).filter((flag) => flag !== "duplicate");
            entries[path] = {
                ...entries[path],
                flags: isDuplicate ? [...flags, "duplicate"] : flags,
                duplicateGroup: alone ? "" : retained,
                duplicateOf: isDuplicate ? retained : "",
                retainedPath: alone ? "" : retained
            };
        }
    }
}

export function createDirectoryServices({ normalizeRelativePath, cleanText, plainColorName, mapTypes, tileableValues, setFolderStatus }) {
    const extensionOf = (fileName) => {
        const dot = fileName.lastIndexOf(".");
        return dot < 0 ? "" : fileName.slice(dot + 1).toLocaleLowerCase();
    };

    const directoryHandleStore = {
        databasePromise: null,

        open() {
            if (!window.indexedDB) return Promise.reject(new Error("IndexedDB is unavailable."));
            if (!this.databasePromise) {
                this.databasePromise = new Promise((resolve, reject) => {
                    const request = window.indexedDB.open(DIRECTORY_DB_NAME, 1);
                    request.onupgradeneeded = () => {
                        if (!request.result.objectStoreNames.contains(DIRECTORY_STORE_NAME)) {
                            request.result.createObjectStore(DIRECTORY_STORE_NAME);
                        }
                    };
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error || new Error("Could not open the remembered-folder database."));
                });
            }
            return this.databasePromise;
        },

        async getLastDirectory() {
            const database = await this.open();
            return new Promise((resolve, reject) => {
                const request = database.transaction(DIRECTORY_STORE_NAME, "readonly").objectStore(DIRECTORY_STORE_NAME).get(DIRECTORY_HANDLE_KEY);
                request.onsuccess = () => resolve(request.result || null);
                request.onerror = () => reject(request.error || new Error("Could not read the remembered folder."));
            });
        },

        async remember(handle) {
            const database = await this.open();
            return new Promise((resolve, reject) => {
                const transaction = database.transaction(DIRECTORY_STORE_NAME, "readwrite");
                transaction.objectStore(DIRECTORY_STORE_NAME).put(handle, DIRECTORY_HANDLE_KEY);
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error || new Error("Could not remember this folder."));
                transaction.onabort = () => reject(transaction.error || new Error("Remembering this folder was interrupted."));
            });
        }
    };

    const directoryCatalog = {
        handle: null,
        entries: Object.create(null),
        items: [],
        saveTimer: null,
        writeChain: Promise.resolve(),

        async readCatalog(handle) {
            let catalogHandle;
            try {
                catalogHandle = await handle.getFileHandle("catalog.json");
            } catch (error) {
                if (error.name === "NotFoundError") return Object.create(null);
                throw error;
            }
            const file = await catalogHandle.getFile();
            const text = await file.text();
            if (!text.trim()) return Object.create(null);
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch (error) {
                throw new Error("catalog.json contains invalid JSON and was left untouched. Repair or rename it before opening this folder.");
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("catalog.json must be a JSON object keyed by relative file path; it was left untouched.");
            }
            return Object.assign(Object.create(null), parsed);
        },

        async scanDirectory(handle, includeSubfolders) {
            const found = [];
            const visit = async (directory, parentPath) => {
                for await (const [name, entryHandle] of directory.entries()) {
                    const path = normalizeRelativePath(parentPath ? `${parentPath}/${name}` : name);
                    if (entryHandle.kind === "directory") {
                        if (!parentPath && name.toLocaleLowerCase() === "_rejected") continue;
                        if (includeSubfolders) await visit(entryHandle, path);
                        continue;
                    }
                    if (name === "catalog.json" || name === "_quality.json") continue;
                    const extension = extensionOf(name);
                    const supported = SUPPORTED_EXTENSIONS.has(extension);
                    const unsupported = UNSUPPORTED_EXTENSIONS.has(extension);
                    if (!supported && !unsupported) continue;
                    const file = await entryHandle.getFile();
                    found.push({
                        path,
                        fileName: name,
                        extension,
                        supported,
                        fileHandle: entryHandle,
                        parentHandle: directory,
                        fileSize: file.size,
                        lastModified: file.lastModified
                    });
                }
            };
            await visit(handle, "");
            found.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
            return found;
        },

        async readQuality(handle) {
            let qualityHandle;
            try {
                qualityHandle = await handle.getFileHandle("_quality.json");
            } catch (error) {
                if (error.name === "NotFoundError") return Object.create(null);
                throw error;
            }
            const file = await qualityHandle.getFile();
            const text = await file.text();
            if (!text.trim()) return Object.create(null);
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch (error) {
                throw new Error("_quality.json contains invalid JSON and was left untouched. Repair or rename it before scanning this folder.");
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("_quality.json must be a JSON object keyed by relative image path; it was left untouched.");
            }
            return Object.assign(Object.create(null), parsed);
        },

        createRecord(item) {
            return {
                filename: item.fileName,
                description: "",
                category: "",
                tags: [],
                material: "",
                map_type: "unknown",
                tileable: "unknown",
                colors: [],
                model: "",
                analyzedAt: "",
                usefulnessScore: null,
                usefulnessReason: "",
                edited: false,
                status: item.supported ? "pending" : "unsupported",
                fileSize: item.fileSize,
                lastModified: item.lastModified
            };
        },

        async load(handle, includeSubfolders) {
            const entries = await this.readCatalog(handle);
            const qualityEntries = await this.readQuality(handle);
            const items = await this.scanDirectory(handle, includeSubfolders);
            for (const item of items) {
                const hasEntry = Object.hasOwn(entries, item.path);
                const prior = hasEntry && entries[item.path] && typeof entries[item.path] === "object" ? entries[item.path] : {};
                const changed = hasEntry && (Number(prior.fileSize) !== item.fileSize || Number(prior.lastModified) !== item.lastModified);
                const record = { ...this.createRecord(item), ...prior };
                record.filename = item.fileName;
                record.description = typeof record.description === "string" ? record.description : "";
                record.category = typeof record.category === "string" ? record.category : "";
                record.material = typeof record.material === "string" ? record.material : "";
                record.model = typeof record.model === "string" ? record.model : "";
                record.analyzedAt = typeof record.analyzedAt === "string" ? record.analyzedAt : "";
                record.usefulnessScore = Number.isInteger(record.usefulnessScore) && record.usefulnessScore >= 1 && record.usefulnessScore <= 5 ? record.usefulnessScore : null;
                record.usefulnessReason = cleanText(record.usefulnessReason, 160);
                record.tags = Array.isArray(record.tags) ? [...new Set(record.tags.map((tag) => cleanText(tag, 50).toLocaleLowerCase()).filter(Boolean))].slice(0, 12) : [];
                record.colors = Array.isArray(record.colors) ? record.colors.map((color) => plainColorName(cleanText(color, 40))).filter(Boolean).slice(0, 8) : [];
                record.map_type = mapTypes.includes(record.map_type) ? record.map_type : "unknown";
                record.tileable = tileableValues.includes(record.tileable) ? record.tileable : "unknown";
                record.edited = record.edited === true;
                record.fileSize = item.fileSize;
                record.lastModified = item.lastModified;
                const normalMap = record.normalMap;
                if (normalMap !== undefined && (!normalMap || typeof normalMap !== "object" || Array.isArray(normalMap)
                    || typeof normalMap.runId !== "string" || !normalMap.runId.trim()
                    || typeof normalMap.normalUrl !== "string" || !normalMap.normalUrl.trim()
                    || typeof normalMap.generatedAt !== "string" || !normalMap.generatedAt.trim()
                    || !normalMap.parameters || typeof normalMap.parameters !== "object" || Array.isArray(normalMap.parameters)
                    || !Number.isFinite(normalMap.fileSize) || normalMap.fileSize !== item.fileSize
                    || !Number.isFinite(normalMap.lastModified) || normalMap.lastModified !== item.lastModified)) {
                    delete record.normalMap;
                }
                if (!item.supported) {
                    record.status = "unsupported";
                } else if (!hasEntry || changed || prior.status === "unsupported" || !["pending", "running", "done", "error"].includes(record.status)) {
                    record.status = "pending";
                } else if (record.status === "running") {
                    record.status = "pending";
                }
                entries[item.path] = record;
                item.record = record;
                item.status = record.status;
                item.candidate = null;
                const quality = qualityEntries[item.path];
                item.quality = quality && typeof quality === "object" && !Array.isArray(quality) ? quality : null;
            }
            this.handle = handle;
            this.entries = entries;
            this.qualityEntries = qualityEntries;
            this.items = items;
            return items;
        },

        setNormalMap(item, normalMap) {
            if (!item || !item.supported || !this.items.includes(item)) {
                throw new Error("Normal-map metadata can only be saved for an active supported image.");
            }
            const record = this.entries[item.path];
            if (!record || record !== item.record) throw new Error("The image is no longer present in the active catalog.");
            if (!normalMap || typeof normalMap !== "object" || Array.isArray(normalMap)
                || typeof normalMap.runId !== "string" || !normalMap.runId.trim()
                || typeof normalMap.normalUrl !== "string" || !normalMap.normalUrl.trim()
                || typeof normalMap.generatedAt !== "string" || !normalMap.generatedAt.trim()
                || !normalMap.parameters || typeof normalMap.parameters !== "object" || Array.isArray(normalMap.parameters)
                || !Number.isFinite(normalMap.fileSize) || normalMap.fileSize < 0
                || !Number.isFinite(normalMap.lastModified)
                || normalMap.fileSize !== item.fileSize || normalMap.lastModified !== item.lastModified) {
                throw new TypeError("Normal-map metadata is incomplete or invalid.");
            }
            // Every run is remembered, so that deleting the image can remove all of its maps.
            record.normalMapRuns = [...new Set([...normalMapRunIds(record), normalMap.runId])];
            record.normalMap = {
                runId: normalMap.runId,
                normalUrl: normalMap.normalUrl,
                ...(typeof normalMap.heightUrl === "string" && normalMap.heightUrl.trim() ? { heightUrl: normalMap.heightUrl } : {}),
                ...(typeof normalMap.aoUrl === "string" && normalMap.aoUrl.trim() ? { aoUrl: normalMap.aoUrl } : {}),
                generatedAt: normalMap.generatedAt,
                parameters: { ...normalMap.parameters },
                fileSize: normalMap.fileSize,
                lastModified: normalMap.lastModified
            };
            return record.normalMap;
        },

        setQualityResults(results) {
            for (const [path, finding] of Object.entries(results)) {
                const normalizedPath = normalizeRelativePath(path);
                this.qualityEntries[normalizedPath] = finding;
            }
            for (const item of this.items) {
                const quality = this.qualityEntries[item.path];
                item.quality = quality && typeof quality === "object" && !Array.isArray(quality) ? quality : null;
            }
        },

        saveNow() {
            if (!this.handle) return Promise.resolve();
            const write = async () => {
                const fileHandle = await this.handle.getFileHandle("catalog.json", { create: true });
                const writable = await fileHandle.createWritable();
                await writable.write(`${JSON.stringify(this.entries, null, 2)}\n`);
                await writable.close();
            };
            this.writeChain = this.writeChain.then(write, write);
            return this.writeChain;
        },

        saveQualityNow() {
            if (!this.handle) return Promise.resolve();
            const write = async () => {
                const fileHandle = await this.handle.getFileHandle("_quality.json", { create: true });
                const writable = await fileHandle.createWritable();
                await writable.write(`${JSON.stringify(this.qualityEntries, null, 2)}\n`);
                await writable.close();
            };
            this.writeChain = this.writeChain.then(write, write);
            return this.writeChain;
        },

        // Removes the image files for good, then their entries in catalog.json and _quality.json.
        async deleteImages(paths) {
            const outcomes = [];
            const deleted = new Set();
            const persistenceErrors = [];
            for (const path of [...new Set(paths)]) {
                const item = this.items.find((candidate) => candidate.path === path);
                if (!item) {
                    outcomes.push({ path, deleted: false, message: "The image is no longer in the active inventory." });
                    continue;
                }
                try {
                    const runIds = normalMapRunIds(this.entries[path]);
                    await item.parentHandle.removeEntry(item.fileName);
                    deleted.add(path);
                    outcomes.push({ path, deleted: true, message: "Deleted.", runIds });
                } catch (error) {
                    outcomes.push({ path, deleted: false, message: String(error && error.message || error).slice(0, 300) });
                }
            }

            if (deleted.size) {
                this.items = this.items.filter((item) => !deleted.has(item.path));
                for (const path of deleted) delete this.entries[path];
                removeFromQuality(this.qualityEntries, deleted);
                for (const item of this.items) item.quality = this.qualityEntries[item.path] || null;
                try {
                    await this.saveNow();
                } catch (error) {
                    persistenceErrors.push({ store: "catalog.json", message: error.message });
                }
                try {
                    await this.saveQualityNow();
                } catch (error) {
                    persistenceErrors.push({ store: "_quality.json", message: error.message });
                }
            }
            return { outcomes, persistenceErrors };
        },

        async moveToRejected(paths) {
            const outcomes = [];
            const movedPaths = new Set();
            const persistenceErrors = [];
            for (const rawPath of [...new Set(paths)]) {
                const path = normalizeRelativePath(rawPath);
                const parts = path.split("/").filter(Boolean);
                const item = this.items.find((candidate) => candidate.path === path);
                if (!path || parts.some((part) => part === "..") || parts[0].toLocaleLowerCase() === "_rejected") {
                    outcomes.push({ path: rawPath, moved: false, message: "The selected relative path is not safe to move." });
                    continue;
                }
                if (!item || !item.supported) {
                    outcomes.push({ path, moved: false, message: "The image is no longer in the active supported inventory." });
                    continue;
                }

                try {
                    const sourceFile = await item.fileHandle.getFile();
                    const sourceBytes = new Uint8Array(await sourceFile.arrayBuffer());
                    const rejectedRoot = await this.handle.getDirectoryHandle("_rejected", { create: true });
                    let destinationDirectory = rejectedRoot;
                    for (const directoryName of parts.slice(0, -1)) {
                        destinationDirectory = await destinationDirectory.getDirectoryHandle(directoryName, { create: true });
                    }
                    const fileName = parts[parts.length - 1];
                    try {
                        await destinationDirectory.getFileHandle(fileName);
                        throw new Error(`A rejected destination already exists at _rejected/${path}.`);
                    } catch (error) {
                        if (error.name !== "NotFoundError") throw error;
                    }

                    const destinationHandle = await destinationDirectory.getFileHandle(fileName, { create: true });
                    const writable = await destinationHandle.createWritable();
                    try {
                        await writable.write(sourceFile);
                        await writable.close();
                    } catch (error) {
                        if (typeof writable.abort === "function") await writable.abort().catch(() => {});
                        throw error;
                    }

                    const destinationFile = await destinationHandle.getFile();
                    const destinationBytes = new Uint8Array(await destinationFile.arrayBuffer());
                    if (!byteArraysEqual(sourceBytes, destinationBytes)) {
                        throw new Error("The rejected destination did not match the source bytes; the source was retained.");
                    }
                    const currentSourceFile = await item.fileHandle.getFile();
                    const currentSourceBytes = new Uint8Array(await currentSourceFile.arrayBuffer());
                    if (!byteArraysEqual(sourceBytes, currentSourceBytes)) {
                        throw new Error("The source changed during the move; it was retained and the destination copy was left untouched.");
                    }
                    await item.parentHandle.removeEntry(item.fileName);
                    movedPaths.add(path);
                    delete this.entries[path];
                    delete this.qualityEntries[path];
                    outcomes.push({ path, moved: true, message: "Moved and verified." });
                } catch (error) {
                    outcomes.push({ path, moved: false, message: String(error && error.message || error).slice(0, 300) });
                }
            }

            if (movedPaths.size) {
                this.items = this.items.filter((item) => !movedPaths.has(item.path));
                try {
                    await this.saveNow();
                } catch (error) {
                    persistenceErrors.push({ store: "catalog.json", message: error.message });
                }
                try {
                    await this.saveQualityNow();
                } catch (error) {
                    persistenceErrors.push({ store: "_quality.json", message: error.message });
                }
            }
            return { outcomes, persistenceErrors };
        },

        scheduleSave(delay = 500) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = window.setTimeout(() => {
                this.saveNow().catch((error) => setFolderStatus(`Catalog save failed: ${error.message}. Source images were not changed.`, "error"));
            }, delay);
        },

        markError(item) {
            item.status = "error";
            item.record.status = "error";
            this.scheduleSave();
        }
    };

    return { directoryCatalog, directoryHandleStore };
}