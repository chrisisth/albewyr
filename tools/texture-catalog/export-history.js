// Client side of the export history kept by the local helper. The fetch implementation and base URL are injectable,
// so the same code runs in the page and in tests against a real helper.

export const EXPORT_HISTORY_PATHS = {
    list: "/api/exports",
    save: "/api/exports/save",
    file: "/api/exports/file",
    delete: "/api/exports/delete"
};

export class ExportHistoryError extends Error {
    constructor(message, reason) {
        super(message);
        this.name = "ExportHistoryError";
        this.reason = reason;
    }
}

const RESTART_HINT = "Restart the local helper (start.ps1) and export again.";

export function bytesToBase64(bytes) {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

async function request(fetchImpl, baseUrl, path, init, action) {
    let response;
    try {
        response = await fetchImpl(new URL(path, baseUrl), init);
    } catch (error) {
        throw new ExportHistoryError(`The export history could not ${action}: the local helper is not reachable. Start it (start.ps1) and try again.`, "unreachable");
    }
    if (response.status === 404) {
        // An older helper has no export routes at all and answers 404 for them.
        throw new ExportHistoryError(`The export history could not ${action}: the local helper is older than this page. ${RESTART_HINT}`, "outdated");
    }
    if (!response.ok) throw new ExportHistoryError(`The export history could not ${action} (HTTP ${response.status}).`, "refused");
    return response;
}

// Keeps a downloaded ZIP in the history. Resolves with { id, name, size, createdAt }.
export async function saveExportToHistory(bytes, name, { fetchImpl = globalThis.fetch, baseUrl = globalThis.location?.href } = {}) {
    const response = await request(fetchImpl, baseUrl, EXPORT_HISTORY_PATHS.save, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, zipBase64: bytesToBase64(bytes) })
    }, "keep the ZIP");
    return response.json();
}

export async function listExportHistory({ fetchImpl = globalThis.fetch, baseUrl = globalThis.location?.href } = {}) {
    const response = await request(fetchImpl, baseUrl, EXPORT_HISTORY_PATHS.list, {}, "be read");
    const { exports } = await response.json();
    return exports;
}

export async function deleteExportFromHistory(id, { fetchImpl = globalThis.fetch, baseUrl = globalThis.location?.href } = {}) {
    const response = await request(fetchImpl, baseUrl, EXPORT_HISTORY_PATHS.delete, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id })
    }, "delete the ZIP");
    return response.json();
}

export function exportDownloadPath(id) {
    return `${EXPORT_HISTORY_PATHS.file}?id=${encodeURIComponent(id)}`;
}
