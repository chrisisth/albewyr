// Runs main.js against a small stand-in DOM, so that folder scan, generation, export
// and presets are executed. It does not check layout or anything visual.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after } from "node:test";

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const moduleUrls = new Map();

async function moduleUrl(name) {
    if (!moduleUrls.has(name)) {
        let source = await readFile(new URL(name, import.meta.url), "utf8");
        for (const [statement, from] of source.matchAll(/from "(\.\/[^"]+)"/g)) {
            source = source.replaceAll(statement, `from "${await moduleUrl(from)}"`);
        }
        moduleUrls.set(name, `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    }
    return moduleUrls.get(name);
}

class Element {
    constructor(tag = "div") {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.listeners = {};
        this.attributes = {};
        this.dataset = {};
        this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
        this.value = "";
        this.textContent = "";
        this.className = "";
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        const names = () => this.className.split(" ").filter(Boolean);
        this.classList = {
            add: (...added) => { this.className = [...new Set([...names(), ...added])].join(" "); },
            remove: (...removed) => { this.className = names().filter((name) => !removed.includes(name)).join(" "); },
            toggle: (name, force = !names().includes(name)) => { this.classList[force ? "add" : "remove"](name); return force; },
            contains: (name) => names().includes(name)
        };
    }
    get isConnected() { return true; }
    get options() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get childElementCount() { return this.children.length; }
    get childNodes() { return this.children; }
    append(...nodes) { for (const node of nodes) if (node instanceof Element) { node.parentElement = this; this.children.push(node); } }
    prepend(...nodes) { this.append(...nodes); }
    appendChild(node) { this.append(node); return node; }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this); }
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === "src") this.src = value; }
    getAttribute(name) { return name === "src" ? this.src ?? null : this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; if (name === "src") delete this.src; }
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
    removeEventListener() {}
    fire(type, event = {}) { for (const listener of this.listeners[type] || []) listener({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...event }); }
    click() { if (!this.disabled) this.fire("click"); }
    matches(selector) { return selector.startsWith(".") ? this.classList.contains(selector.slice(1)) : this.tagName === selector.toUpperCase(); }
    querySelectorAll(selector) { return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches && node.matches(selector)) return node; return null; }
    contains() { return false; }
    focus() { this.focused = true; }
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, left: 0, width: 1200, height: 800, right: 1200, bottom: 800 }; }
}

const byId = new Map([...html.matchAll(/<(\w+)[^>]*?\sid="([^"]+)"/g)].map(([, tag, id]) => [id, new Element(tag)]));
const $ = (id) => byId.get(id);
// Selects start on their first option in a real page.
$("status-filter").value = "all";
$("category-filter").value = "all";
$("sort-order").value = "name-asc";
$("quality-filter").value = "all";
$("normal-filter").value = "all";
Object.assign($("delete-dialog"), { showModal() { this.open = true; }, close() { this.open = false; } });
// The only static children that main.js looks up.
const emptyHint = Object.assign(new Element("span"), { className: "field-hint" });
$("gallery-empty").append(new Element("p"), emptyHint);
const storage = new Map();
// A saved model means the page is configured.
storage.set("textureCatalogSettings", JSON.stringify({ model: "saved-vision-model" }));
const downloads = [];
const generated = [];
const deletedRuns = [];
const errors = [];

function fileHandle(name, contents) {
    let data = contents;
    return {
        kind: "file",
        name,
        async getFile() {
            const file = new Blob([data]);
            return Object.assign(file, { name, lastModified: 1000 });
        },
        async createWritable() {
            let next = "";
            return { async write(chunk) { next += chunk; }, async close() { data = next; }, async abort() {} };
        }
    };
}

function directoryHandle(name, files) {
    const entries = new Map(files.map((file) => [file.name, file]));
    return {
        async removeEntry(fileName) { if (!entries.delete(fileName)) throw new Error("not found"); },
        kind: "directory",
        name,
        async *entries() { yield* entries; },
        async getFileHandle(fileName, options = {}) {
            if (!entries.has(fileName)) {
                if (!options.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
                entries.set(fileName, fileHandle(fileName, ""));
            }
            return entries.get(fileName);
        },
        async getDirectoryHandle() { throw Object.assign(new Error("not found"), { name: "NotFoundError" }); },
        async queryPermission() { return "granted"; },
        async requestPermission() { return "granted"; },
        async isSameEntry(other) { return other === this; }
    };
}

const lmStudio = { up: false, requests: [] };

async function fakeFetch(input, options = {}) {
    const path = new URL(input, "http://127.0.0.1:8765/").pathname;
    const reply = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer, headers: new Headers({ "content-type": "image/png" }) });
    if (path === "/api/presets") return reply({ presets: [{ name: "Default", parameters: {} }, { name: "Earth", parameters: { detail: 1 } }] });
    if (path === "/api/generate") {
        const body = JSON.parse(options.body);
        generated.push(body);
        return reply({ runId: body.runId, parameters: body.parameters, createdAt: "2026-01-01T00:00:00Z", normalUrl: `/normal-loop-output/${body.runId}/round-01/normal.png` });
    }
    if (path === "/api/delete-runs") {
        deletedRuns.push(...JSON.parse(options.body).runIds);
        return reply({});
    }
    if (path.endsWith("normal.png")) return reply({});
    if (path === "/v1/chat/completions" && lmStudio.up) {
        lmStudio.requests.push(JSON.parse(options.body));
        const content = JSON.stringify({ score: 2, reason: "Too small to use." });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    }
    throw new TypeError("LM Studio is not part of this test");
}

const picked = directoryHandle("textures", [fileHandle("a.png", "aaaa"), fileHandle("b.jpg", "bbbbbb")]);
const byClass = new Map([["workspace-layout", new Element("div")]]);
const document = Object.assign(new Element("document"), {
    querySelector: (selector) => byClass.get(selector.slice(1)) || null,
    body: new Element("body"),
    documentElement: new Element("html"),
    hidden: false,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => {
        const element = new Element(tag);
        if (tag === "canvas") Object.assign(element, { getContext: () => ({ drawImage() {}, clearRect() {}, getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4).map((_, index) => (index * 7) % 256) }) }), toBlob: (done) => done(new Blob(["jpeg"])) });
        if (tag === "a") element.click = () => downloads.push(element.download);
        return element;
    }
});
const window = Object.assign(new Element("window"), {
    isSecureContext: true,
    location: { href: "http://127.0.0.1:8765/", origin: "http://127.0.0.1:8765" },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) },
    showDirectoryPicker: async () => picked,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    confirm: () => true,
    innerWidth: 1200,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout
});

Object.assign(globalThis, {
    document,
    window,
    localStorage: window.localStorage,
    fetch: fakeFetch,
    Option: class extends Element { constructor(text, value) { super("option"); this.textContent = text; this.value = value; } },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: clearTimeout,
    createImageBitmap: async (file) => {
        // "bbbbbb" stands for a tiny image, so the quality scan has something to flag.
        const side = file.size === 6 ? 32 : 128;
        return { width: side, height: side, close() {} };
    }
});
process.on("unhandledRejection", (error) => errors.push(error));

// A failing run can leave timers looping. End it instead of hanging.
setTimeout(() => process.exit(1), 30_000).unref();
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
async function click(id) {
    if (process.env.TRACE) process.stderr.write(`click ${id}\n`);
    assert.equal($(id).disabled, false, `${id} should be enabled`);
    $(id).click();
    await settle();
}

await import(await moduleUrl("./main.js"));
await settle();

test("a configured page starts with the connection panel collapsed", () => {
    assert.notEqual($("connection-settings").open, true);
    assert.equal($("connection-settings-summary").textContent, "Configured");
});

test("opening a folder scans it without errors", async () => {
    await click("open-folder");
    assert.match($("folder-status").textContent, /^Scanned 2 image file\(s\): 2 supported/);
    assert.equal($("gallery-grid").children.length, 2);
});

test("Start creates Default maps for every image without one, and only once", async () => {
    await click("job-toggle");
    assert.equal(generated.length, 2);
    assert.equal(generated.every((body) => body.mapOnly === true && body.parameters.normal_strength === 1), true);
    assert.equal($("normal-generation-errors").children.length, 0);
    assert.equal($("job-toggle").disabled, true);
});

test("Generate all renders again, and reopening the folder keeps the maps", async () => {
    await click("generate-normal-all");
    assert.equal(generated.length, 4);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await click("open-folder");
    assert.match($("folder-status").textContent, /^Scanned 2 image file/);
    assert.equal($("job-toggle").disabled, true);
});

test("image details, re-render, presets and both exports run", async () => {
    $("gallery-grid").querySelector(".asset-tile-detail").click();
    await settle();
    assert.equal($("detail-panel").hidden, false);
    $("normal-preset-select").value = "helper:Earth";
    $("normal-preset-select").fire("change");
    await click("render-normal-map");
    assert.equal(generated.at(-1).parameters.detail, 1);
    $("normal-preset-name").value = "Moss";
    await click("save-normal-preset");
    assert.match($("normal-preset-status").textContent, /Saved custom preset/);
    await click("export-normal-presets");
    await click("export-normal-map");
    const checkbox = $("gallery-grid").querySelector(".asset-tile-checkbox");
    checkbox.checked = true;
    checkbox.fire("change");
    $("gallery-grid").fire("change", { target: checkbox });
    await settle();
    await click("export-godot-textures");
    await click("delete-normal-preset");
    assert.deepEqual(downloads, ["normal-map-presets.json", "a_normal.png", "godot-textures.zip"]);
    await click("export-godot-detail");
    assert.equal(downloads.at(-1), "a.zip");
    await click("close-detail");
    assert.deepEqual(errors, []);
});

const tileNames = () => $("gallery-grid").children.map((tile) => tile.dataset.path);
const saved = async (name) => JSON.parse(await (await (await picked.getFileHandle(name)).getFile()).text());
async function filterQuality(value) {
    $("quality-filter").value = value;
    $("quality-filter").fire("change");
    await settle();
    return tileNames();
}

test("the quality filter separates unchecked, flagged and passed images", async () => {
    assert.deepEqual(await filterQuality("unchecked"), ["a.png", "b.jpg"]);
    assert.deepEqual(await filterQuality("checked"), []);
    await filterQuality("all");
    await click("scan-quality");
    assert.match($("quality-scan-status").textContent, /flagged/);
    assert.deepEqual(await filterQuality("checked"), ["a.png", "b.jpg"]);
    assert.deepEqual(await filterQuality("flagged"), ["b.jpg"]);
    assert.deepEqual(await filterQuality("passed"), ["a.png"]);
    assert.deepEqual(await filterQuality("unchecked"), []);
    await filterQuality("all");
    $("gallery-grid").children[1].querySelector(".asset-tile-detail").click();
    await settle();
    assert.match($("detail-quality").textContent, /flagged: .*Tiny/i);
    await click("close-detail");
});

async function choose(id, value) {
    $(id).value = value;
    $(id).fire("change");
    await settle();
    return tileNames();
}

test("the normal map filter separates images with and without a map", async () => {
    assert.deepEqual(await choose("normal-filter", "with"), ["a.png", "b.jpg"]);
    assert.deepEqual(await choose("normal-filter", "without"), []);
    await choose("normal-filter", "all");
});

test("arrow keys move the selection and never scroll the page", async () => {
    if (!$("detail-panel").hidden) await click("close-detail");
    await choose("quality-filter", "all");
    const tiles = $("gallery-grid").children;
    assert.equal(tiles.length, 2);
    const press = (key, target) => {
        let prevented = false;
        document.fire("keydown", { key, target, preventDefault() { prevented = true; } });
        return prevented;
    };
    // Overview: the arrows move the focus between cards and open nothing.
    const first = tiles[0].querySelector(".asset-tile-detail");
    const second = tiles[1].querySelector(".asset-tile-detail");
    assert.equal(press("ArrowDown", first), true);
    assert.equal(second.focused, true);
    assert.equal($("detail-panel").hidden, true);
    // Detail view: left and right switch the open image, also with a checkbox focused.
    first.click();
    await settle();
    assert.equal($("detail-panel").hidden, false);
    $("detail-select").type = "checkbox";
    assert.equal(press("ArrowRight", $("detail-select")), true);
    await settle();
    assert.match($("detail-filename").textContent, /b\.jpg/);
    assert.equal(press("ArrowLeft", $("detail-select")), true);
    await settle();
    assert.match($("detail-filename").textContent, /a\.png/);
    await click("close-detail");
});

test("select all takes the shown images and says how many selected ones are hidden", async () => {
    const all = $("select-all-shown");
    const toggle = async (checked) => { all.checked = checked; all.fire("change"); await settle(); };
    await click("clear-selection").catch(() => {});
    await choose("quality-filter", "flagged");
    await toggle(true);
    assert.equal($("selected-count").textContent, "1 selected");
    await choose("quality-filter", "passed");
    assert.equal($("selected-count").textContent, "1 selected · 1 not shown");
    assert.equal(all.checked, false);
    await toggle(true);
    assert.equal($("selected-count").textContent, "2 selected · 1 not shown");
    await toggle(false);
    assert.equal($("selected-count").textContent, "1 selected · 1 not shown");
    await choose("quality-filter", "all");
    assert.equal(all.indeterminate, true);
    await click("clear-selection");
    assert.equal($("selected-count").textContent, "0 selected");
});

test("the AI review scores only flagged images, keeps the score and survives a dead server", async () => {
    $("ai-quality-check").checked = true;
    await click("scan-quality");
    assert.match($("quality-scan-status").textContent, /AI review stopped after an error/);
    assert.equal((await saved("_quality.json"))["b.jpg"].ai, undefined);

    lmStudio.up = true;
    await click("scan-quality");
    assert.match($("quality-scan-status").textContent, /AI review finished: 1 of 1 scored/);
    assert.equal(lmStudio.requests.length, 1);
    assert.match(lmStudio.requests[0].messages[1].content[0].text, /b\.jpg.*tiny/);
    assert.equal((await saved("_quality.json"))["b.jpg"].ai.score, 2);
    assert.equal($("gallery-grid").querySelector(".tile-ai").textContent, "AI 2/5 · Too small to use.");

    await click("scan-quality");
    assert.match($("quality-scan-status").textContent, /nothing new to review/);
    $("ai-quality-check").checked = false;
    await click("scan-quality");
    assert.equal((await saved("_quality.json"))["b.jpg"].ai.score, 2);
    assert.equal(lmStudio.requests.length, 1);
    assert.equal($("job-toggle").textContent, "Start / Resume");
});

test("the fields follow the chosen preset on the next image, and batch runs use their own preset", async () => {
    const images = () => $("gallery-grid").querySelectorAll(".asset-tile-detail");
    images()[0].click();
    await settle();
    $("normal-preset-select").value = "helper:Earth";
    $("normal-preset-select").fire("change");
    $("normal-contrast").value = "1.5";
    images()[1].click();
    await settle();
    assert.equal($("normal-detail").value, "1");
    assert.equal($("normal-contrast").value, "1");
    await click("close-detail");

    await click("generate-normal-all");
    assert.equal(generated.at(-1).parameters.detail, 0);
    $("batch-preset-select").value = "helper:Earth";
    $("batch-preset-select").fire("change");
    await click("generate-normal-all");
    assert.equal(generated.at(-1).parameters.detail, 1);
    assert.ok($("batch-preset-values").children.some((line) => line.textContent.endsWith(": 1")));
    assert.ok($("completion-bubbles").children.some((bubble) => /normal maps|Normal map|Done/i.test(bubble.textContent)));
});

test("delete asks first, No keeps the file, Yes removes it and its entries", async () => {
    $("gallery-grid").children[1].querySelector(".asset-tile-detail").click();
    await settle();
    await click("delete-detail");
    assert.equal($("delete-dialog").open, true);
    assert.match($("delete-message").textContent, /b\.jpg[\s\S]*recycle bin/);
    await click("delete-cancel");
    assert.equal($("delete-dialog").open, false);
    assert.deepEqual(tileNames(), ["a.png", "b.jpg"]);
    assert.ok(await picked.getFileHandle("b.jpg"));

    assert.deepEqual(deletedRuns, []);

    // Every run made for this image, not only the latest one.
    const runs = generated.filter((body) => body.filename === "b.jpg").map((body) => body.runId);
    assert.ok(runs.length > 1);
    await click("delete-detail");
    assert.match($("delete-message").textContent, /normal maps/);
    await click("delete-confirm");
    assert.deepEqual(deletedRuns, runs);
    assert.deepEqual(tileNames(), ["a.png"]);
    assert.equal($("detail-panel").hidden, true);
    await assert.rejects(picked.getFileHandle("b.jpg"), { name: "NotFoundError" });
    assert.deepEqual(Object.keys(await saved("catalog.json")), ["a.png"]);
    assert.deepEqual(Object.keys(await saved("_quality.json")), ["a.png"]);
    assert.deepEqual(errors, []);
});

// main.js keeps animation timers running.
after(() => setImmediate(() => process.exit()));
