#!/usr/bin/env node
// Standalone image preflight & optional normalizer for Unraster (zero npm dependencies, Node.js 18+).
// Checks PNG/JPEG/WebP magic bytes, pixel dimensions (<=25M px), and byte size (<=25 MiB).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 25_000_000;

const HELP = `Preflight and optionally normalize a slide/diagram image for Unraster.

Usage:
  node prep-image.mjs <image> [--auto-fix] [--out <path>]

Options:
  --auto-fix     Convert unsupported formats (BMP/TIFF/HEIC/GIF) or downscale images
                 exceeding 25M pixels / 25 MiB into a clean PNG (uses sips/magick/ffmpeg).
  --out <path>   Destination path when --auto-fix writes a new PNG.
  -h, --help     Show help
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) flags[key] = true;
      else {
        flags[key] = next;
        i++;
      }
    } else if (a === '-h') flags.help = true;
    else positional.push(a);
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

function sniffImage(b) {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function readDimensions(b, mime) {
  if (mime === 'image/png' && b.length >= 24) {
    const w = ((b[16] << 24) >>> 0) + (b[17] << 16) + (b[18] << 8) + b[19];
    const h = ((b[20] << 24) >>> 0) + (b[21] << 16) + (b[22] << 8) + b[23];
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  if (mime === 'image/jpeg') {
    let i = 2;
    while (i + 4 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < b.length && b[i] === 0xff) i++;
      if (i >= b.length) break;
      const m = b[i++];
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) continue;
      if (i + 2 > b.length) break;
      const len = (b[i] << 8) | b[i + 1];
      if (len < 2 || i + len > b.length) break;
      const isSof =
        (m >= 0xc0 && m <= 0xc3) ||
        (m >= 0xc5 && m <= 0xc7) ||
        (m >= 0xc9 && m <= 0xcb) ||
        (m >= 0xcd && m <= 0xcf);
      if (isSof && i + 7 <= b.length) {
        const h = (b[i + 3] << 8) | b[i + 4];
        const w = (b[i + 5] << 8) | b[i + 6];
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      i += len;
    }
  }
  if (mime === 'image/webp' && b.length >= 30) {
    const tag = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (tag === 'VP8X') {
      return {
        width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
        height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
      };
    }
    if (tag === 'VP8 ' && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      return {
        width: (b[26] | (b[27] << 8)) & 0x3fff,
        height: (b[28] | (b[29] << 8)) & 0x3fff,
      };
    }
    if (tag === 'VP8L' && b[20] === 0x2f) {
      const bits =
        b[21] | (b[22] << 8) | (b[23] << 16) | ((b[24] & 0x0f) << 24);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
  }
  return null;
}

function inspect(absPath) {
  const bytes = new Uint8Array(readFileSync(absPath));
  const mime = sniffImage(bytes);
  const dims = mime ? readDimensions(bytes, mime) : null;
  const pixels = dims ? dims.width * dims.height : null;
  const size = bytes.byteLength;
  const reasons = [];
  if (!mime) reasons.push('Unsupported format (expected PNG, JPEG, or WebP).');
  if (size > MAX_IMAGE_BYTES)
    reasons.push(
      `File size ${(size / 1048576).toFixed(1)} MiB exceeds 25 MiB limit.`
    );
  if (pixels !== null && pixels > MAX_IMAGE_PIXELS) {
    reasons.push(
      `Pixel count ${pixels.toLocaleString()} exceeds 25,000,000 px limit.`
    );
  }
  return {
    path: absPath,
    mime_type: mime,
    bytes: size,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    pixels,
    ready: reasons.length === 0,
    reasons,
  };
}

function convertWithLocalTool(srcPath, destPath) {
  mkdirSync(dirname(destPath), { recursive: true });
  if (process.platform === 'darwin' && commandExists('sips')) {
    execFileSync(
      'sips',
      ['-s', 'format', 'png', '-Z', '4096', srcPath, '--out', destPath],
      {
        stdio: 'ignore',
        timeout: 60_000,
      }
    );
    return 'sips';
  }
  if (commandExists('magick')) {
    execFileSync('magick', [srcPath, '-resize', '4096x4096>', destPath], {
      stdio: 'ignore',
      timeout: 60_000,
    });
    return 'magick';
  }
  if (commandExists('ffmpeg')) {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-i',
        srcPath,
        '-vf',
        "scale='min(4096,iw)':'min(4096,ih)':force_original_aspect_ratio=decrease",
        destPath,
      ],
      { stdio: 'ignore', timeout: 60_000 }
    );
    return 'ffmpeg';
  }
  throw new Error('No local image converter found (sips, magick, or ffmpeg).');
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || positional.length === 0) {
    process.stdout.write(HELP);
    process.exit(flags.help ? 0 : 2);
  }
  const absPath = resolve(positional[0]);
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new Error(`File not found: ${absPath}`);
  }
  const initial = inspect(absPath);
  if (initial.ready || !flags['auto-fix']) {
    process.stdout.write(
      JSON.stringify({ ok: initial.ready, ...initial }, null, 2) + '\n'
    );
    process.exit(initial.ready ? 0 : 1);
  }

  const destPath = resolve(
    typeof flags.out === 'string'
      ? flags.out
      : join(
          dirname(absPath),
          `${basename(absPath, extname(absPath))}-unraster-ready.png`
        )
  );
  const tool = convertWithLocalTool(absPath, destPath);
  const normalized = inspect(destPath);
  process.stdout.write(
    JSON.stringify(
      {
        ok: normalized.ready,
        converted_from: absPath,
        converter: tool,
        ...normalized,
      },
      null,
      2
    ) + '\n'
  );
  process.exit(normalized.ready ? 0 : 1);
}

try {
  main();
} catch (err) {
  process.stdout.write(
    JSON.stringify(
      {
        ok: false,
        error: {
          code: 'PREFLIGHT_FAILED',
          message: err?.message || String(err),
        },
      },
      null,
      2
    ) + '\n'
  );
  process.exit(1);
}
