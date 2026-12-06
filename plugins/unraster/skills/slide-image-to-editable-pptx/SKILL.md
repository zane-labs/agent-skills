---
name: slide-image-to-editable-pptx
description: Use whenever the user wants a slide screenshot, infographic, chart, diagram, poster, or whiteboard image turned into an editable PowerPoint (.pptx) with native text boxes and shapes (or an editable SVG). Validates and normalizes the image locally before converting with Unraster.
license: MIT
compatibility: Needs Node.js 18+. Optional local image normalization uses sips (macOS), ImageMagick, or ffmpeg; cloud conversion uses UNRASTER_API_KEY (or ~/.config/unraster/credentials.json).
metadata:
  author: unraster
  homepage: https://unraster.ai/docs/agents
---

# Slide Image / Infographic to Editable PowerPoint (.pptx) or SVG

Turn any static slide screenshot, infographic, chart, or diagram image into an editable `.pptx` (real PowerPoint text boxes + vector shapes) or `.svg`.

## When to use

- Screenshots of NotebookLM, Gamma, Canva, Pitch, or PDF slides.
- Infographics, architecture diagrams, flowcharts, charts, posters, or whiteboard snapshots the user needs to edit.

Do not use for: raw photographs that should stay photographic, multi-page PDFs (use `notebooklm-to-pptx`), or creating a new presentation from a text prompt.

## Workflow

### Step 1: Local image preflight (Zero API key)

Validate format (`PNG`, `JPEG`, `WebP`), byte size (`<= 25 MiB`), and pixel count (`<= 25,000,000 px`):

```bash
node <skill-dir>/scripts/prep-image.mjs path/to/slide.png
```

If the file is BMP/TIFF/HEIC or exceeds 25M pixels / 25 MiB, normalize it cleanly first:

```bash
node <skill-dir>/scripts/prep-image.mjs path/to/slide.heic --auto-fix
```

### Step 2: Check auth & quote (Non-blocking)

```bash
node <skill-dir>/scripts/unraster.mjs quote --file path/to/slide.png --outputs pptx
```

- **First PPTX-only conversion** on a Google-signed-in API account is **FREE** (`agent_trial`).
- Afterward: **PPTX = 2 credits**, **SVG = 1 credit**, **both = 3 credits**.
- Failed outputs are never charged. Quotes, polling, and downloads are free.

### Step 3: Convert and save locally

```bash
# Default: editable PowerPoint saved next to the image
node <skill-dir>/scripts/unraster.mjs convert path/to/slide.png

# SVG only, or both formats into exports/
node <skill-dir>/scripts/unraster.mjs convert path/to/chart.webp --outputs svg
node <skill-dir>/scripts/unraster.mjs convert path/to/slide.png --outputs svg,pptx --out ./exports/
```

If `convert` times out while processing (PPTX typically takes ~60–150s), poll the existing `conversionId` — never re-upload:

```bash
node <skill-dir>/scripts/unraster.mjs get <conversionId> --wait --out ./
```

## Zero-Key Fallback

If `UNRASTER_API_KEY` is not set:
- Step 1 (`prep-image.mjs`) still runs locally and tells the user if the file is ready.
- Tell the user they can either:
  1. Preview free in browser (`https://unraster.ai/?utm_source=agent_skill&utm_medium=zero_key`: unlimited Basic SVG, or 3 watermarked PPTX previews/day with Google sign-in), OR
  2. Create a key at `https://unraster.ai/developers/api-keys?utm_source=agent_skill&utm_medium=agent`, save it via `node <skill-dir>/scripts/unraster.mjs auth set`, and retry immediately without restarting the agent.

## Output expectations

- Tell the user the exact local file path(s) saved and credits charged.
- Be honest about limits: fine decorative lettering or photographic illustrations inside the image may remain as shapes/raster elements rather than editable text boxes.
