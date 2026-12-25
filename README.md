# Albewyr

Albewyr catalogs game textures and turns albedo images into normal maps, entirely on your own machine.

- **Catalog** a folder of textures and sprites. A local vision model in [LM Studio](https://lmstudio.ai/) describes, tags and rates each image.
- **Check quality** without a model: unreadable, tiny, blank or near-duplicate images.
- **Generate normal, height and AO maps** with [DeepBump](https://github.com/HugoTini/DeepBump), tune the settings side by side.
- **Export to Zip** as Godot texture folders, choosing the maps to include.
- **Make textures seamless** with six methods, check the result in a 3×3 view, and keep an export history.
- **Keyboard:** Ctrl+S saves, Ctrl+E exports, arrow keys move between images, Esc closes.
- **Read-only MCP server** lets an agent search the catalog.

<div align="center">

### Any Questions ?!

**1.** **Click** the red **button** below.<br>
**2.** **Find** the question **box at** the **bottom** of the new page.<br>
**3.** **Type** your **question**, for example: *"Where can I set the export path for the assets.zip file?"*<br>
**4.** Click **Arrow** or press **Enter**.

<a href="https://deepwiki.com/chrisisth/albewyr"><img src="docs/images/ask-deepwiki.svg" alt="Got a question? Just ask" width="380"></a>

<sub>Multilingual. Answers are AI-generated and can be wrong.</sub>

</div>

## Screenshots

The catalog list with the selection tools, quality check and render map controls:

![Catalog list with a row of textures and their status](docs/images/catalog-overview.png)

The detail view with a generated normal map and the re-analysis review:

![Detail view with a generated normal map and the re-analysis review panel](docs/images/catalog-detail-normal-map.png)

## What you need

- A recent Chrome or Edge (the app uses the File System Access API).
- Python 3.
- For image descriptions: LM Studio with a vision model, its local server on `http://localhost:1234` and **Enable CORS** switched on.
- For normal maps: DeepBump (see below).

## Which model

Measured on an RTX 3070 (8 GB) with 10 images and 80 requests per model, one request at a time, both models fully on the GPU:

| Model | File size | Context loaded | Median per image | VRAM |
| --- | --- | --- | --- | --- |
| Qwen3.5-4B-Claude-4.6-Opus-Reasoning-Distilled-v2, Q5_K_M (recommended) | 3.75 GB | 64000 | 10–12 s | about 5.5 GB |
| Qwen3.5-9B-Claude-4.6-Opus-Reasoning-Distilled-v2, Q4_K_M | 6.55 GB | 8192 | 22–24 s | peak about 6.9 GB |

Use the 4B model. The 9B model took about twice as long and was not clearly better. Neither produced invalid JSON. The timings were measured with an earlier default prompt.

## Start the catalog

```bash
python -m http.server 8000 --directory tools/texture-catalog
```

Open <http://localhost:8000>.

## Normal maps

DeepBump is not included. It is a separate project under the GPL-3.0 license. Clone it into `tools/DeepBump` and give it its own environment (Python 3.10 or 3.11):

```powershell
git clone https://github.com/HugoTini/DeepBump.git tools\DeepBump
python -m venv tools\DeepBump\.venv
tools\DeepBump\.venv\Scripts\python.exe -m pip install numpy==1.26.4 onnxruntime==1.15.1 imageio==2.39.0 pillow
tools\DeepBump\.venv\Scripts\python.exe tools\texture-catalog\normal_loop_server.py
```

On Linux and macOS the interpreter is `tools/DeepBump/.venv/bin/python`.

Open <http://127.0.0.1:8765/> for the catalog, or <http://127.0.0.1:8765/normal-loop.html> to tune settings.

To generate maps from the command line for the images in a catalog file:

```powershell
python tools\normal_gen\generate_normals.py --catalog path\to\catalog.json --textures path\to\textures
```

Run it with `--help` for all options.

More details are in [`tools/texture-catalog/README.md`](tools/texture-catalog/README.md).

## License

[MIT](LICENSE)
