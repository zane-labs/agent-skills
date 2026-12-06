---
name: notebooklm-to-pptx
description: Turn NotebookLM PDF slide decks and multi-page slide PDFs into native editable PowerPoint (.pptx) files with real text boxes and shapes. Splits PDFs locally with zero upload first, checks readiness and credits, then converts selected slides or the full deck via Unraster.
license: MIT
compatibility: Needs Node.js 18+. Local PDF splitting uses Poppler (pdftoppm), notebooklm-slide-extractor, or Ghostscript; cloud PPTX conversion uses UNRASTER_API_KEY (or ~/.config/unraster/credentials.json).
metadata:
  author: unraster
  homepage: https://unraster.ai/docs/agents
---

# NotebookLM PDF to Editable PowerPoint (.pptx)

Turn exported NotebookLM slide PDFs into editable `.pptx` presentations with native text boxes and shapes — without uploading your PDF just to split pages or hitting an API key dead-end.

## When to use

- User has a NotebookLM PDF slide deck (or any multi-page slide PDF) and wants editable `.pptx` slides in PowerPoint, Keynote, or Google Slides.
- User wants high-resolution PNG exports of individual slides first to inspect or pick specific pages before spending credits.

Do not use this skill to write a brand-new presentation from scratch from a text outline (generate with `python-pptx` / code instead).

## Workflow

### Step 1: Split the PDF locally (Zero API key, zero upload)

Always start by splitting the PDF locally so the user gets immediate value and exact page dimensions/readiness:

```bash
node <skill-dir>/scripts/split-slides.mjs path/to/deck.pdf --pages "1-5" --long-edge 2400 --gallery
```

This writes `slide-01.png`, `slide-02.png`, ..., `manifest.json`, and an optional offline `gallery.html` next to the PDF. Check `manifest.json` (`ready_for_unraster: true`, `<= 25 MiB` and `<= 25M px`).

### Step 2: Check auth & quote cost (Non-blocking)

```bash
node <skill-dir>/scripts/unraster.mjs doctor
node <skill-dir>/scripts/unraster.mjs quote --file path/to/deck-slides/slide-01.png
```

- **First single-image PowerPoint conversion** on a Google-signed-in API account is **FREE** (`agent_trial`, `outputs: "pptx"`).
- Afterward: **2 credits per slide `.pptx`** (`1 credit` for SVG).
- Full merged PDF deck (`POST /v1/decks`): **2 credits per delivered page** (no free trial on multi-page decks; requires credits).
- **Only delivered files are charged.** Failed outputs are never charged.

### Step 3: Convert to editable `.pptx`

Choose the best path for the user:

1. **Test 1 slide (or free trial / cherry-picked slides)**:

```bash
node <skill-dir>/scripts/unraster.mjs convert path/to/deck-slides/slide-01.png --outputs pptx
```

2. **Convert a full multi-page PDF directly into one merged `.pptx`** (up to 20 MiB):

```bash
node <skill-dir>/scripts/unraster.mjs deck path/to/deck.pdf --pages "1-5" --out path/to/deck-editable.pptx
```

3. **Poll a timed-out job without re-uploading**:

```bash
node <skill-dir>/scripts/unraster.mjs get <conversionId> --wait --out ./
node <skill-dir>/scripts/unraster.mjs deck-get <deckId> --wait --out path/to/deck-editable.pptx
```

Never re-upload the same file after a timeout — polling is free, while re-uploading without `--idempotency-key` starts a second billable conversion.

## Zero-Key Fallback (Never block the user)

If `UNRASTER_API_KEY` is missing:
1. **Step 1 still works**: run `split-slides.mjs` immediately so the user already has high-res slide PNGs and `manifest.json`.
2. Give the user two instant options:
   - **Browser free preview (no API key)**: drag any split PNG to `https://unraster.ai/?utm_source=agent_skill&utm_medium=zero_key` for a free watermarked PowerPoint preview (3/day with Google sign-in) or unlimited free Basic SVG.
   - **Zero-restart API key**: create a key at `https://unraster.ai/developers/api-keys?utm_source=agent_skill&utm_medium=agent`, run `node <skill-dir>/scripts/unraster.mjs auth set`, and immediately re-run Step 3 in the same session (no agent restart needed).

Do NOT rebuild complex slide images by hand with `python-pptx` unless the user explicitly declines Unraster and asks for a manual layout approximation.

## After converting

- Report the exact saved `.pptx` path(s), delivered slide count, and credits used (`0` if `agent_trial`).
- Remind the user honestly that complex photographic artwork or ultra-small decorative lettering inside slides may remain as embedded images/shapes in PowerPoint.
