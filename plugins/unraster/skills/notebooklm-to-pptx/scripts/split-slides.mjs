#!/usr/bin/env node
// Standalone local PDF-to-PNG slide splitter (zero npm dependencies, Node.js 18+).
// Never uploads the PDF; writes high-resolution PNGs, manifest.json, and optional gallery.html.

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 25_000_000;

const HELP = `Split a slide PDF locally into high-resolution PNGs (zero upload, zero API key).

Usage:
  node split-slides.mjs <deck.pdf> [options]

Options:
  -o, --output <dir>    Output directory (default: ./<deck>-slides)
  --pages <spec>        1-based pages: "1-5,8", "-3", "4-", or "all" (default: all)
  --long-edge <px>      Target longest pixel edge (800..4096, default: 2400)
  --dpi <dpi>           Fixed DPI (72..600), overriding --long-edge
  --gallery             Also write an offline gallery.html contact sheet
  --json                Print JSON summary to stdout (default: JSON to stdout)
  -h, --help            Show help
`;

const BOOL_FLAGS = new Set(['gallery', 'json', 'help']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (BOOL_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else if (a === '-o') {
      flags.output = argv[++i];
    } else if (a === '-h') {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function commandExists(cmd) {
  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(whichCmd, [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function readPngDimensions(bytes) {
  if (bytes.length < 24) return null;
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width =
    ((bytes[16] << 24) >>> 0) +
    (bytes[17] << 16) +
    (bytes[18] << 8) +
    bytes[19];
  const height =
    ((bytes[20] << 24) >>> 0) +
    (bytes[21] << 16) +
    (bytes[22] << 8) +
    bytes[23];
  return width > 0 && height > 0 ? { width, height } : null;
}

function getPdfInfo(pdfPath) {
  let pages = null;
  let maxPt = null;
  if (commandExists('pdfinfo')) {
    try {
      const out = execFileSync('pdfinfo', [pdfPath], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      const mp = /^Pages:\s+(\d+)/m.exec(out);
      if (mp) pages = Number(mp[1]);
      const ms = /^Page size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/m.exec(out);
      if (ms) maxPt = Math.max(Number(ms[1]), Number(ms[2]));
    } catch {
      // Fall through.
    }
  }
  if (pages === null) {
    const latin = readFileSync(pdfPath).toString('latin1');
    const counts = [
      ...latin.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g),
    ].map((m) => Number(m[1]));
    if (counts.length > 0) pages = Math.max(...counts);
    else {
      const leaf = latin.match(/\/Type\s*\/Page\b(?!s)/g);
      if (leaf) pages = leaf.length;
    }
  }
  return { pages, maxPt };
}

function parsePageSpec(spec, totalPages) {
  const cleaned = String(spec || '').trim();
  if (!cleaned || cleaned.toLowerCase() === 'all') return null;
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!Number.isInteger(p) || p < 1) throw new Error(`Invalid page ${p}`);
    if (totalPages !== null && p > totalPages) {
      throw new Error(`Page ${p} exceeds PDF page count (${totalPages})`);
    }
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  for (const part of cleaned.split(',')) {
    const tok = part.trim();
    if (!tok) continue;
    if (/^\d+$/.test(tok)) {
      add(Number(tok));
      continue;
    }
    const m = /^(\d*)-(\d*)$/.exec(tok);
    if (!m) throw new Error(`Invalid page range "${tok}"`);
    const start = m[1] ? Number(m[1]) : 1;
    const end = m[2]
      ? Number(m[2])
      : (totalPages ??
        (() => {
          throw new Error(
            `Open range "${tok}" requires knowing total PDF pages.`
          );
        })());
    if (start < 1 || end < start) throw new Error(`Invalid range "${tok}"`);
    for (let p = start; p <= end; p++) add(p);
  }
  out.sort((a, b) => a - b);
  return out;
}

function writeGalleryHtml(outDir, slides, sourceName) {
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const cards = slides
    .map(
      (s) => `
    <figure class="card">
      <a href="${esc(s.file)}" target="_blank"><img src="${esc(s.file)}" alt="Slide ${s.page}" loading="lazy"></a>
      <figcaption>
        <strong>Slide ${s.page}</strong>
        <span>${s.width || '?'}×${s.height || '?'} px · ${(s.bytes / 1024).toFixed(0)} KB</span>
      </figcaption>
    </figure>`
    )
    .join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(sourceName)} — Extracted Slides</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; background: #0f172a; color: #e2e8f0; }
  h1 { font-size: 20px; margin: 0 0 6px; }
  p { color: #94a3b8; margin: 0 0 20px; font-size: 14px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; }
  .card { margin: 0; background: #1e293b; border: 1px solid #334155; border-radius: 10px; overflow: hidden; }
  .card img { width: 100%; display: block; background: #fff; }
  .card figcaption { padding: 10px 12px; display: flex; justify-content: space-between; font-size: 12px; color: #cbd5e1; }
</style>
</head>
<body>
  <h1>${esc(sourceName)} (${slides.length} slides)</h1>
  <p>Split locally with zero cloud upload. Next: convert individual slides or the whole PDF to editable .pptx with Unraster.</p>
  <div class="grid">${cards}</div>
</body>
</html>
`;
  const galleryPath = join(outDir, 'gallery.html');
  writeFileSync(galleryPath, html);
  return galleryPath;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positional.length === 0) {
    process.stdout.write(HELP);
    process.exit(flags.help ? 0 : 2);
  }
  const absPdf = resolve(positional[0]);
  if (!existsSync(absPdf) || !statSync(absPdf).isFile()) {
    throw new Error(`PDF not found: ${absPdf}`);
  }
  const stem = basename(absPdf, extname(absPdf)) || 'deck';
  const outDir = resolve(
    flags.output || join(dirname(absPdf), `${stem}-slides`)
  );
  const longEdge = Math.min(
    4096,
    Math.max(800, Number(flags['long-edge']) || 2400)
  );
  const { pages: totalPages, maxPt } = getPdfInfo(absPdf);
  const selectedPages = parsePageSpec(flags.pages, totalPages);
  const dpi =
    flags.dpi && Number(flags.dpi) >= 72
      ? Math.min(600, Math.round(Number(flags.dpi)))
      : Math.min(
          600,
          Math.max(72, Math.round((longEdge * 72) / (maxPt || 960)))
        );

  const hasPdftoppm = commandExists('pdftoppm');
  const hasNlm = commandExists('notebooklm-slides');
  const hasGs = commandExists('gs');

  mkdirSync(outDir, { recursive: true });
  const stageDir = join(outDir, '.split-tmp');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  let backend = '';
  try {
    if (hasPdftoppm) {
      backend = 'pdftoppm';
      if (selectedPages === null) {
        await execFileAsync(
          'pdftoppm',
          ['-png', '-r', String(dpi), absPdf, join(stageDir, 'page')],
          {
            timeout: 180_000,
          }
        );
      } else {
        for (const p of selectedPages) {
          await execFileAsync(
            'pdftoppm',
            [
              '-png',
              '-r',
              String(dpi),
              '-f',
              String(p),
              '-l',
              String(p),
              absPdf,
              join(stageDir, `sel-${String(p).padStart(4, '0')}`),
            ],
            { timeout: 60_000 }
          );
        }
      }
    } else if (hasNlm) {
      backend = 'notebooklm-slides';
      const args = [absPdf, '-o', stageDir, '--long-edge', String(longEdge)];
      if (flags.pages) args.push('--pages', String(flags.pages));
      await execFileAsync('notebooklm-slides', args, { timeout: 180_000 });
    } else if (hasGs) {
      backend = 'ghostscript';
      const pageList =
        selectedPages ??
        Array.from({ length: totalPages || 1 }, (_, i) => i + 1);
      for (const p of pageList) {
        await execFileAsync(
          'gs',
          [
            '-dSAFER',
            '-dBATCH',
            '-dNOPAUSE',
            '-sDEVICE=png16m',
            '-dAlphaBits=4',
            `-r${dpi}`,
            `-dFirstPage=${p}`,
            `-dLastPage=${p}`,
            `-sOutputFile=${join(stageDir, `slide-${String(p).padStart(4, '0')}.png`)}`,
            absPdf,
          ],
          { timeout: 60_000 }
        );
      }
    } else {
      throw new Error(
        'No local PDF renderer found (checked pdftoppm, notebooklm-slides, gs). Install Poppler (`brew install poppler` or `apt install poppler-utils`) or `pip install notebooklm-slide-extractor`.'
      );
    }

    const rawPngs = readdirSync(stageDir)
      .filter((f) => f.toLowerCase().endsWith('.png'))
      .sort((a, b) => {
        const na = /(\d+)\.png$/i.exec(a);
        const nb = /(\d+)\.png$/i.exec(b);
        if (na && nb) return Number(na[1]) - Number(nb[1]);
        return a.localeCompare(b);
      });

    if (rawPngs.length === 0)
      throw new Error('PDF splitter produced zero PNG slides.');

    const pad = Math.max(2, String(totalPages || rawPngs.length).length);
    const slides = [];
    for (let i = 0; i < rawPngs.length; i++) {
      const bytes = readFileSync(join(stageDir, rawPngs[i]));
      const pageNum = selectedPages ? selectedPages[i] : i + 1;
      const file = `slide-${String(pageNum).padStart(pad, '0')}.png`;
      const dest = join(outDir, file);
      writeFileSync(dest, bytes);
      const dims = readPngDimensions(new Uint8Array(bytes));
      const pixels = dims ? dims.width * dims.height : null;
      slides.push({
        page: pageNum,
        file,
        path: dest,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        pixels,
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        ready_for_unraster:
          bytes.byteLength <= MAX_IMAGE_BYTES &&
          (pixels === null || pixels <= MAX_IMAGE_PIXELS),
      });
    }

    const manifest = {
      ok: true,
      source_pdf: absPdf,
      output_dir: outDir,
      backend,
      dpi,
      total_pdf_pages: totalPages,
      slides_rendered: slides.length,
      slides,
      created_at: new Date().toISOString(),
    };
    if (flags.gallery) {
      manifest.gallery_path = writeGalleryHtml(
        outDir,
        slides,
        basename(absPdf)
      );
    }
    const manifestPath = join(outDir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    manifest.manifest_path = manifestPath;

    process.stderr.write(
      `Split ${slides.length} slide(s) to ${outDir} via ${backend} (${dpi} DPI).\n`
    );
    process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  const out = {
    ok: false,
    error: { code: 'SPLIT_FAILED', message: err?.message || String(err) },
  };
  process.stderr.write(`Error: ${out.error.message}\n`);
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exit(1);
});
