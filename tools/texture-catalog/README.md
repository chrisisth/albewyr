# Texture Catalog

A small, browser-native catalog for texture and sample images. It reads a folder you choose in the browser, keeps analysis in `catalog.json` and local scan findings in `_quality.json` beside the images, and sends downscaled image requests to your existing LM Studio server. The local quality scan makes no model requests. Source images are only changed when explicitly moved into `_rejected`; they are never permanently deleted. Normal-map generation additionally requires the local image helper; the app itself requires no build step or dependencies.

## Start the page

From the repository root, serve the folder with Python:

```powershell
python -m http.server 8000 --directory tools/texture-catalog
```

Or use Node's `serve` command:

```powershell
npx serve tools/texture-catalog -l 8000
```

Open `http://localhost:8000` in a recent Chrome or Edge browser. The File System Access API requires a secure context: browsers treat `localhost` as secure even over HTTP, but `file://` and a page opened from an ordinary LAN IP are not suitable. For access from another machine, serve the page over HTTPS.

## Connect LM Studio

1. Start the LM Studio local server and confirm it is listening on `http://localhost:1234` (or update the server URL in the page).
2. In LM Studio's server settings, enable **Enable CORS**. The catalog is served from a different origin, so the browser will block model and analysis requests without CORS permission.
3. Use **Test connection** to load `/v1/models`. Select a vision-capable model; if the page reports that it is loading or not loaded, load it in LM Studio and test again.
4. Choose a folder with **Open folder** and grant read/write access. `catalog.json` and (after a local scan or move) `_quality.json` are maintained in that folder; source images are only moved when you explicitly confirm the `_rejected` action.

The app's default server URL is `http://localhost:1234` and can be changed in the connection field. If a browser request fails, check that LM Studio is running and reachable at that URL, verify **Enable CORS**, and confirm the configured address and port are correct. A network or CORS failure can look like a connection failure even when the server is running.

## Data and controls

- The catalog is keyed by relative image path and pretty-printed as `catalog.json` in the selected texture folder.
- The app is split into browser-native modules: `main.js` coordinates the UI, `store.js` owns folder access and JSON persistence, `llm.js` handles LM Studio, `normal-map.js` shares generation defaults and the helper client, `normal-map-presets.js` validates browser-local presets, `normal-map-export.js` creates PNG/ZIP downloads, and `quality.js` performs local image checks. It is still served as static files with no build step.
- Supported browser images are `jpg`, `jpeg`, `png`, `webp`, `gif`, `bmp`, and `avif`. Known formats such as `tga`, `tif`, `exr`, `dds`, and `psd` are listed as skipped; archives are not unpacked.
- **Include subfolders** is on by default and scans supported images recursively at any depth; turn it off to limit the inventory to the selected folder's top level. Nested tiles show their relative parent folder, while the full relative path remains in the title, catalog key, and search inventory so duplicate basenames stay distinguishable.
- **Scan image quality** checks each supported image locally once per scan for unreadable files, dimensions below 64 pixels, transparent/blank or solid-colour content, and perceptual near-duplicates. It makes no LM Studio request and writes metadata only—dimensions, flags, and duplicate references—to the path-keyed `_quality.json` sidecar. Duplicate matching uses a 64-bit difference hash (Hamming distance at most 3) plus an average-colour guard; the largest-resolution copy is retained, with a stable path tie-breaker.
- Use **Weak or duplicate** to show local findings or model ratings of 1–2. **Least useful** sorts rated images from 1 upward and places unrated items after them. Completed model analyses include a 1–5 usefulness score and a concise one-line reason; staged re-analysis ratings remain subject to the existing per-field review before saving.
- Select images and choose **Move selected to _rejected** to preserve their relative paths under `_rejected`. The app refuses existing destination paths, verifies the copied bytes and unchanged source before removing the original, excludes `_rejected` from normal scans, and removes successful paths from both JSON stores. A collision, write, verification, or source-removal failure is reported per file and leaves the source in place; a verified destination copy may remain if source removal fails. Save or discard selected pending candidates and unsaved detail edits before moving them.
- **Delete selected**, or **Delete image** in the details, removes the image files for good after a second Yes/No question. They do not go to the recycle bin. Their entries in `catalog.json` and `_quality.json` are removed, and duplicate groups that pointed at them are repaired. The normal maps the catalog generated for them are deleted from `normal-loop-output`; this needs the local helper. Results of the tuning page stay.
- Tick **AI review of flagged** before scanning to also send the flagged images to the selected vision model. Each gets a score from 1 (unusable) to 5 (good) and a one-line reason, shown on the tile and in the details and stored in `_quality.json`. Scores for unchanged files from the same model are kept; **Stop AI review** cancels the run.
- After a quality scan, the **Quality check** filter shows checked, flagged, passed or unchecked images. Flagged tiles and the image details name the reason. The **Normal map** filter shows images with or without a current normal map.
- Tile status text and indicators match: **Edited** is green (`#72DCC5`), **Done** is yellow (`#D8E96B`), and **Pending** keeps its existing muted styling. Edited records display Edited even when their stored analysis status is Done; the status filter remains available.
- Settings stay in this browser's `localStorage`; the optional remembered folder handle is stored in IndexedDB and requires permission to be requested again.
- **Analyze selected**, **Analyze all unanalyzed**, and **Re-analyze all** use the chosen model and settings. Stop cancels active requests; Start / Resume continues remaining work. A successful re-analysis of an existing or manually edited entry becomes a pending candidate and does not change `catalog.json`.
- Review candidates one image at a time in the detail panel: compare saved and suggested values, choose each field independently, keep or merge tag sets, and edit the resulting draft. Changed **New suggestion** cells use a subdued secondary-accent tint. **Use all new values** sets every field to the new suggestion in one click. Only **Save changes** (top of the panel) commits the draft; **Discard candidate** removes the suggestion while preserving the current draft. Candidates are kept for the current page session and are not written to the catalog before approval.
- Use each supported image's visible checkbox for batch selection; the selected count and **Analyze selected** follow those checked paths. Activate the separate image-details button to open an asset without clearing other checked images, and checkbox changes never trigger the unsaved-draft navigation prompt. Ctrl/Shift-click on the details button retains the existing modifier-based selection convenience. Unsaved detail edits prompt before navigating, closing, or rescanning/changing folders; the page also warns before reload/exit while a draft or session-only candidate remains. Use search, status/category/quality filters, and sorting to browse; the detail panel also supports copy filename and keyboard navigation. **Export CSV** downloads saved catalog metadata. **Select all shown** checks or unchecks every image that matches the current search and filters; the count says how many selected images are currently not shown. **Clear** empties the selection.
- The workspace uses more of the available window width. The Local image library is a vertically scrolling rail that fills the available viewport height beside the selected-asset details. Drag the divider to adjust the rail, or focus it and use Left/Right arrows (Shift+arrows for larger steps; Home/End for the limits); it stays within usable column bounds and remembers its width for the current page session. At widths of 900px or less the divider disappears and the existing stacked layout is used. Resizing does not reset selection, drafts, or pending candidates. On wide screens, the preview sits horizontally beside the re-analysis comparison and editable fields.
- **Analysis settings** starts collapsed; expand it to edit the prompt and saved browser settings or to run the thinking probe.
- The top bar holds the folder buttons, the connection message, the **LM Studio** and **Analysis settings** menus and the render map tuning link. The menus open on top of the page. **LM Studio** contains the server URL, connection test, and vision-model selector and opens by itself when either is missing.

## Reasoning and response length

- **Maximum response tokens** defaults to `4096` and is saved with the other browser settings. Each failed image analysis can be retried up to seven times after its initial request (eight attempts total). On a `length` finish with empty or truncated JSON, each retry doubles that image's token budget up to `16384`; if the budget cannot grow further, the identical request is not repeated and the image is marked as an error. Retry entries show the failed attempt and token budgets in the Analysis log.
- **Thinking: Auto** sends no thinking-specific parameter. **Try to disable thinking** sends only the variant selected after you confirm a supported probe result for the current model. Changing the server or model clears that verification.
- **Probe thinking settings** uses the first supported image in the opened folder, downscaled through the normal image pipeline. It makes sequential streaming requests at `1024` tokens: baseline, `reasoning_effort: "none"`, `chat_template_kwargs: {"enable_thinking": false}`, then the `/no_think` user-text suffix. Rejected requests are marked unsupported and do not stop later variants.
- The result table shows HTTP status and server errors, reasoning/answer token usage (estimated when the server omits usage), finish reason, time to first token, and whether the answer parsed as valid JSON. Only supported disable-thinking variants with valid JSON can be selected; the best valid option with reduced reasoning is preselected, and you must confirm it. If none qualify, Auto remains selected.

## Streaming log and progress

- **Analysis log** starts collapsed. Open it for curated milestones—request, first token, finish/usage, parse, save, candidate, retry, abort, and errors—rather than a row for each stream chunk or routine phase. Completed analysis and thinking-probe runs each retain a concise summary with outcome/counts, errors, and elapsed time until the log is cleared.
- While analysis or a probe runs, a compact activity line shows the active image's phase, elapsed time, reasoning/answer counts, and token rate. The numeric image count, progress bar, percentage, ETA, and explicit job state remain the primary progress readout.
- **Soap bubbles** is enabled by default beside the progress readout, and its on/off preference is saved in browser `localStorage`. Bubbles appear only for selected milestones: run start/end, saved images, review candidates, retries, aborts/errors, and probe results/errors—not stream chunks, token updates, requests, parsing, or routine phase changes. Image bubbles show a short event label plus a shortened filename (for example, `Saved · grass.png`); full image paths or session summaries remain available through each bubble's accessible label and title. Raw error text is never shown in the overlay. Quality scans, AI reviews and render map runs report their progress as bubbles too. Every other button that starts work which does not finish at once also shows a start and an end bubble: crop maps, Godot and crop ZIP exports, export history deletes, move to `_rejected`, delete images, folder scan and the LM Studio check. Batches add a few step bubbles (for example `Godot ZIP export 4/10`), never one per image. Errors and stopped crops end with their own bubble.
- The pointer-transparent overlay anchors bubbles immediately to the left of the visible workspace divider, with randomized vertical positions along the divider and gentle sway farther left while rising without changing size. Without a visible divider (no selected-asset panel or narrow layout) they rise along the right edge. The single terminal status uses **Done** or **Paused** as appropriate, with **Done** getting the larger bubble and burst ring. The active set is capped at 8 and the waiting queue at 12; overflow is discarded, queued milestones drain only during an active run, and in-flight bubbles are never evicted early. Stop, pause, or completion clears the queue immediately, so no stale bubbles appear afterward. Turning the effect off clears active and queued bubbles; turning it back on applies to later milestones. The selected decorative hues remain `#B99AEF`, `#E98BC1`, `#F27D78`, `#D8E96B`, `#72DCC5`, and `#65C9E8`.
- The Kanizsa loader replaces visible pending copy during connection checks, folder permission/scanning, lazy thumbnail and detail-preview generation, analysis, and thinking probes. It is scaled to each context and provides accessible status labels; settled success and error explanations remain readable. With **prefers-reduced-motion**, bubbles are suppressed and the loader animation slows while numeric progress and status remain available.
- The underlying diagnostics retain bounded raw stream records (about 500 events / 200 KB) for troubleshooting. A selected image's collapsed **Debug history** shows recent detailed entries and its latest raw response; answer text remains light and reasoning text muted, controlled by **Show reasoning text in Debug**. **Copy log**, **Clear log**, and **Download log (.txt)** remain available; exports include full request summaries without base64 image data and full raw responses.

## Live-server measurements

No current thinking-variant measurements are claimed in this README. Until you run **Probe thinking settings** in Chrome or Edge with your opened folder and loaded LM Studio model, these remain unverified for your server/model combination:

- Whether each disable-thinking variant is accepted, and whether it reduces reasoning tokens.
- Actual reasoning versus answer token counts, finish reasons, and time-to-first-token values; counts are marked approximate when streamed usage is absent.
- Whether the actual streamed answer parses as valid JSON for each variant, and whether this model/server accepts `stream_options` or JSON-schema output without fallback.

If the page reports a network/CORS failure, verify LM Studio is running at the configured URL and that **Enable CORS** is switched on in its server settings.

## Normal maps in the catalog

Normal maps need the local image helper. Start it from the repository root and open the catalog at `http://127.0.0.1:8765/`:

```powershell
.\tools\DeepBump\.venv\Scripts\python.exe .\tools\texture-catalog\normal_loop_server.py
```

If port 8765 is taken, append `--port 18765` and open that port instead. Saved presets belong to the address, including the port, so keep using the same one.

- **Start / Resume** resumes waiting work. When nothing is waiting, it creates maps with the same preset for the checked images, or for every image that has no map yet if none is checked.
- **Generate selected** and **Generate all** create maps again with the **Preset** chosen next to them (Default unless changed; **Settings** shows its values), also for images that already have one. Generation runs one image at a time at full resolution, continues after a failure, and can be stopped and resumed. A large image takes about 10 seconds.
- Maps are written to the helper's `normal-loop-output` folder. The catalog only keeps the map itself, without previews or intermediates. `catalog.json` records each map's URL, settings and the source fingerprint; a rescan drops a map whose source changed.
- Open an image's details to see its map, choose a preset or change values, and re-render just that image. The fields show the preset selected there, also after switching images; the parameters are collapsed under **Parameters and presets**.
- **Export to Zip** writes the checked images, or the open image in the detail view, as Godot texture folders with albedo, normal, height and AO maps. Its menu chooses the maps, and the choice is remembered.

## Read-only MCP server

`mcp_server.py` lets an agent browse `catalog.json` through the Model Context Protocol (stdio). It only reads: it never writes the catalog and does not render, export, crop, delete or replace anything. It needs only the Python standard library.

Run it with the texture folder that contains `catalog.json`:

```
python mcp_server.py --folder "path/to/textures"
```

Tools: `list_categories`, `list_tags`, `search_textures` (keywords, tags, category, material, map type, tileable, normal map filter, paging), `get_texture` (one entry with file check and normal map info). The catalog text is English, so search with English keywords.

Tests: `python -I test_mcp_server.py`

## Iterative normal-map tuning

The separate tuning page needs the local image helper, which also serves the catalog assets and exposes the generation API. From the repository root, start it with the Python environment already used by DeepBump:

```powershell
.\tools\DeepBump\.venv\Scripts\python.exe .\tools\texture-catalog\normal_loop_server.py
```

Open `http://127.0.0.1:8765/normal-loop.html`. If port 8765 is already occupied, append `--port 18765` to the launch command and open `http://127.0.0.1:18765/normal-loop.html` instead. The helper checks for `tools\DeepBump\cli.py` and its isolated Python executable at startup; if either is missing, the page reports the expected paths. The ordinary `python -m http.server` command above remains suitable for the catalog alone, but it does not provide the normal-generation API.

Choose an albedo and three settings. Each setting starts from a preset and can be adjusted with sliders or typed values. **Compute all three** runs DeepBump three times at the original source resolution, so large images take longer. The results appear next to the original with their normal map and a grey relief. The zoom slider enlarges all images together, and dragging one moves all of them.

**Keep this one** makes a result the current best. It stays visible beside the next results, and all three settings start from it. **Save this normal map** copies the current best to `final\normal.png` with its settings in `winner.json`. What you see is exactly what is saved. Saving again in the same run replaces the previous result.

The built-in presets are Default, Rocky A, Rocky B, Earth, Gravel A and Gravel B. **Save preset** stores the values of a setting, or of the current best, under a new name in this browser. The catalog's image details list the same presets and can update or delete your own ones. **Export my presets** downloads them as JSON. Presets saved earlier in `tools\texture-catalog\normal-presets.json` are still listed.

Allowed values are `overlap` (`SMALL`, `MEDIUM`, or `LARGE`), `contrast` (0.5–1.8), `brightness` (0.6–1.4), `grayscale` (0–1), `pre_blur` (0–3), `normal_strength` (0.25–2), `normal_blur` (0–2), and `detail` (0–1).

Every image starts a new run under `tools\texture-catalog\normal-loop-output\<run-uuid>\`, outside `textures`, with one `round-NN` folder per computed result. It holds preprocessing, raw and postprocessed normals, two relief previews, and generation metadata. `run-manifest.json` lists all results, their settings, and which one was kept and saved. Source images are only uploaded for reading and are never edited.

The relief previews show a uniform grey surface shaded from the generated normals, up to a 4096-pixel longest side. The two fixed grazing directions are `(0.78, -0.52, 0.35)` and `(-0.78, 0.52, 0.35)`; the page shows the first.

The optional reference selector accepts a replaceable normal-map image for testing. Its bytes remain in browser memory and a temporary helper directory, are used only to calculate a per-round mean angular distance in degrees, and are not copied into the output tree or catalog. Lower distance means closer encoded directions to that reference at the comparison resolution; it is a separate numeric measure, not ground truth. The reference filename/path is intentionally not recorded in the manifest.

Run the browser tests and Python helper tests from the repository root:

```powershell
node --test tools\texture-catalog\llm.test.mjs tools\texture-catalog\quality.test.mjs tools\texture-catalog\store.test.mjs tools\texture-catalog\normal-loop.test.mjs tools\texture-catalog\normal-map.test.mjs tools\texture-catalog\normal-map-presets.test.mjs tools\texture-catalog\normal-map-export.test.mjs
.\tools\DeepBump\.venv\Scripts\python.exe -m unittest discover -s tools\texture-catalog -p "test_normal_*.py"
```
