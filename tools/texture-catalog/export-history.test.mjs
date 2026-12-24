// End to end: a Godot ZIP built from a crop goes through the real helper into the history and comes back in the list.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGodotTextureZip } from "./normal-map-export.js";
import { deleteExportFromHistory, exportDownloadPath, listExportHistory, saveExportToHistory } from "./export-history.js";

const PORT = 8790 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}/`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function startHelper() {
    const child = spawn("python3", ["-I", new URL("./normal_loop_server.py", import.meta.url).pathname, "--port", String(PORT)], { stdio: "ignore" });
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            const response = await fetch(new URL("/api/health", BASE));
            if (response.ok) return child;
        } catch {
            // Not listening yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill();
    throw new Error("The helper did not start.");
}

test("a crop export reaches the history list, can be downloaded and deleted", async (t) => {
    const helper = await startHelper();
    t.after(() => helper.kill());
    const exportsFolder = new URL("./exports/", import.meta.url).pathname;
    const before = await readdir(exportsFolder).catch(() => []);

    // Same shape as the crop item in the page: processed albedo plus normal, height and AO bytes.
    const cropItem = { fileName: "bark_crop.png", record: { category: "nature", material: "bark" }, readAlbedo: async () => PNG, normalBytes: PNG, heightBytes: PNG, aoBytes: PNG };
    const zip = await createGodotTextureZip([cropItem], { maps: { albedo: true, normal: true, height: true, ao: true } });
    const saved = await saveExportToHistory(zip, "bark_crop.zip", { baseUrl: BASE });
    t.after(async () => {
        if (saved.id) await deleteExportFromHistory(saved.id, { baseUrl: BASE }).catch(() => {});
    });

    const listed = await listExportHistory({ baseUrl: BASE });
    const entry = listed.find((candidate) => candidate.id === saved.id);
    assert.ok(entry, "the saved export is listed right after saving");
    assert.equal(entry.name, "bark_crop.zip");
    assert.equal(entry.size, zip.length);

    const download = await fetch(new URL(exportDownloadPath(saved.id), BASE));
    assert.equal(download.status, 200);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), zip);

    await deleteExportFromHistory(saved.id, { baseUrl: BASE });
    assert.equal((await listExportHistory({ baseUrl: BASE })).some((candidate) => candidate.id === saved.id), false);
    assert.deepEqual((await readdir(exportsFolder).catch(() => [])).filter((name) => !before.includes(name)), []);
});

test("an outdated helper is reported with a restart hint instead of a silent failure", async () => {
    const oldHelper = async () => new Response(JSON.stringify({ error: "unknown API route" }), { status: 404 });
    await assert.rejects(
        saveExportToHistory(new Uint8Array([1, 2]), "x.zip", { fetchImpl: oldHelper, baseUrl: BASE }),
        (error) => error.name === "ExportHistoryError" && error.reason === "outdated" && /start\.ps1/.test(error.message)
    );
});

test("an unreachable helper is reported as such", async () => {
    const offline = async () => {
        throw new TypeError("fetch failed");
    };
    await assert.rejects(listExportHistory({ fetchImpl: offline, baseUrl: BASE }), (error) => error.reason === "unreachable");
});
