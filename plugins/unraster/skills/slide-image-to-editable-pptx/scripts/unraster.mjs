#!/usr/bin/env node
// Unraster CLI helper for Agent Skills. Zero npm dependencies, Node.js 18+.
// Supports local auth store (~/.config/unraster/credentials.json), single-image
// conversions (/v1/conversions), and multi-page PDF decks (/v1/decks).

import { createInterface } from 'node:readline/promises';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

const BASE = (process.env.UNRASTER_API_BASE || 'https://unraster.ai').replace(
  /\/+$/,
  ''
);
const KEY_URL =
  'https://unraster.ai/developers/api-keys?utm_source=agent_skill&utm_medium=agent';
const PRICING_URL =
  'https://unraster.ai/?utm_source=agent_skill&utm_medium=agent#pricing';
const WEB_PREVIEW_URL =
  'https://unraster.ai/?utm_source=agent_skill&utm_medium=zero_key';
const CLIENT_HEADER = { 'X-Unraster-Client': 'skill' };
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_DECK_PDF_BYTES = 20 * 1024 * 1024;
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const FORMATS = ['svg', 'pptx'];
const TERMINAL_CONV = new Set([
  'completed',
  'needs_review',
  'failed',
  'deleted',
]);
const TERMINAL_DECK = new Set(['completed', 'partial', 'failed', 'cancelled']);

const HELP = `Unraster Skill CLI: turn slide images and PDF decks into editable PPTX or SVG.

Usage:
  node unraster.mjs doctor
  node unraster.mjs auth [status | set [key] | clear]
  node unraster.mjs quote [--file <image-or-pdf>] [--outputs pptx|svg|svg,pptx]
  node unraster.mjs convert <image> [--outputs pptx|svg|svg,pptx] [--out <path>] [options]
  node unraster.mjs get <conversionId> [--wait] [--out <path>]
  node unraster.mjs deck <slides.pdf> [--pages <spec>] [--out <deck.pptx>] [options]
  node unraster.mjs deck-get <deckId> [--wait] [--out <deck.pptx>]

Options:
  --outputs <list>           pptx (default), svg, or svg,pptx
  --pages <spec>             Single page or contiguous range for deck, e.g. "3" or "1-5"
  --out <path>               Output file or directory
  --no-wait                  Upload and return task/deck ID immediately
  --timeout <seconds>        Max poll wait (default: 600)
  --idempotency-key <key>    Reuse key on retry so a conversion is not charged twice

Pricing & Guarantees:
  First PowerPoint-only conversion on a Google-signed-in API account is FREE (agent_trial).
  Afterward: SVG = 1 credit, PPTX = 2 credits, both = 3 credits. Failed outputs are not charged.
`;

function credentialsPath() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'unraster', 'credentials.json');
}

function maskKey(k) {
  const s = String(k || '').trim();
  if (!s) return '';
  return s.length <= 8
    ? `${s.slice(0, 2)}***`
    : `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function readDotenvValue(filePath) {
  if (!existsSync(filePath)) return '';
  try {
    for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq === -1) continue;
      const name = t
        .slice(0, eq)
        .trim()
        .replace(/^export\s+/, '');
      if (name !== 'UNRASTER_API_KEY') continue;
      let val = t.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      return val.trim();
    }
  } catch {
    return '';
  }
  return '';
}

function resolveKey() {
  const envKey = (process.env.UNRASTER_API_KEY || '').trim();
  if (envKey) return { key: envKey, source: 'env', masked: maskKey(envKey) };
  const cwd = process.cwd();
  const dl = readDotenvValue(join(cwd, '.env.local'));
  if (dl) return { key: dl, source: 'dotenv_local', masked: maskKey(dl) };
  const df = readDotenvValue(join(cwd, '.env'));
  if (df) return { key: df, source: 'dotenv', masked: maskKey(df) };
  const cp = credentialsPath();
  if (existsSync(cp)) {
    try {
      const parsed = JSON.parse(readFileSync(cp, 'utf8'));
      const fk = String(parsed?.apiKey || parsed?.api_key || '').trim();
      if (fk)
        return { key: fk, source: 'credentials_file', masked: maskKey(fk) };
    } catch {
      // Ignore malformed file.
    }
  }
  return { key: '', source: 'none', masked: '' };
}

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
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else {
        flags[key] = next;
        i++;
      }
    } else if (a === '-h') flags.help = true;
    else positional.push(a);
  }
  return { positional, flags };
}

class CliError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

function zeroKeyDetails() {
  return {
    free_trial:
      'First PowerPoint-only conversion on a Google-signed-in API account is FREE (agent_trial).',
    web_preview_url: WEB_PREVIEW_URL,
    create_key_url: KEY_URL,
    save_command: 'node unraster.mjs auth set',
    credentials_file: credentialsPath(),
  };
}

function requireKey() {
  const { key } = resolveKey();
  if (!key) {
    throw new CliError(
      'MISSING_API_KEY',
      'UNRASTER_API_KEY is not configured. No credits were charged.',
      {
        next_step: `Create a key at ${KEY_URL}, run \`node unraster.mjs auth set\`, and retry immediately (no restart needed) — or drop a split PNG at ${WEB_PREVIEW_URL} for a free watermarked preview.`,
        ...zeroKeyDetails(),
      }
    );
  }
  return key;
}

function buildMultipartBody({ fields = {}, fileField }) {
  const boundary = `unraster-${randomUUID()}`;
  const encoder = new TextEncoder();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`
      )
    );
  }
  if (fileField) {
    const safeName = String(fileField.filename || 'file').replace(
      /["\r\n]/g,
      ''
    );
    parts.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${safeName}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`
      )
    );
    parts.push(fileField.bytes);
    parts.push(encoder.encode('\r\n'));
  }
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const body = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    body.set(p, off);
    off += p.byteLength;
  }
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength: total,
  };
}

function explainHttpError(status, data, headers, idempotencyKey) {
  const code = data?.error?.code || `http_${status}`;
  const message = data?.error?.message || `Request failed with HTTP ${status}.`;
  const extra = { http_status: status, charged: false };
  if (status === 401)
    extra.next_step = `Invalid or missing API key. Create one at ${KEY_URL}`;
  else if (status === 403)
    extra.next_step = `Key lacks conversions:read / conversions:write scopes. Create a new key at ${KEY_URL}`;
  else if (status === 402)
    extra.next_step = `Not enough credits. Buy credits at ${PRICING_URL}`;
  else if (status === 409)
    extra.next_step =
      'Idempotency-Key reused with different input. Drop --idempotency-key for a new task.';
  else if (status === 429) {
    const retry = headers?.get?.('retry-after');
    if (retry) extra.retry_after_seconds = Number(retry);
    extra.next_step = `Rate limited. Wait ${retry || 'a few'} seconds and retry.`;
  } else if (status >= 500 && idempotencyKey) {
    extra.idempotency_key = idempotencyKey;
    extra.next_step = `Server busy. Retry with --idempotency-key ${idempotencyKey} so you are not charged twice.`;
  }
  return new CliError(code, `${message} No credits were charged.`, extra);
}

async function api(
  method,
  path,
  { key, body, headers = {}, idempotencyKey } = {}
) {
  const reqHeaders = {
    ...CLIENT_HEADER,
    Accept: 'application/json',
    Authorization: `Bearer ${key}`,
    ...headers,
  };
  if (idempotencyKey) reqHeaders['Idempotency-Key'] = idempotencyKey;
  let res;
  try {
    res = await fetch(`${BASE}${path}`, { method, headers: reqHeaders, body });
  } catch (e) {
    throw new CliError(
      'network_error',
      `Could not reach Unraster: ${e.cause?.message || e.message}. No credits were charged.`,
      {
        charged: false,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      }
    );
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: { message: text.slice(0, 300) } };
  }
  if (!res.ok)
    throw explainHttpError(res.status, data, res.headers, idempotencyKey);
  return { data, status: res.status };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseOutputs(value) {
  const list = String(value === undefined || value === true ? 'pptx' : value)
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unique = [...new Set(list)];
  if (!unique.length || unique.some((f) => !FORMATS.includes(f))) {
    throw new CliError(
      'USAGE',
      '--outputs must be "pptx", "svg", or "svg,pptx".'
    );
  }
  return FORMATS.filter((f) => unique.includes(f));
}

function targetPath(format, { input, out, multi }) {
  if (typeof out === 'string') {
    const looksLikeFile = extname(out).toLowerCase() === `.${format}`;
    if (!multi && looksLikeFile) return resolve(out);
    if (!multi && extname(out) && !looksLikeFile) {
      throw new CliError(
        'USAGE',
        `--out "${out}" must end in .${format} or be a directory.`
      );
    }
    const stem = input ? basename(input, extname(input)) : 'unraster';
    return resolve(join(out, `${stem}.${format}`));
  }
  if (input)
    return resolve(
      join(dirname(input), `${basename(input, extname(input))}.${format}`)
    );
  return resolve(`unraster.${format}`);
}

async function downloadFile(urlStr, key, dest) {
  const url = new URL(urlStr, BASE);
  const headers = { ...CLIENT_HEADER };
  if (url.origin === new URL(BASE).origin)
    headers.Authorization = `Bearer ${key}`;
  const res = await fetch(url, { headers });
  if (!res.ok)
    throw new CliError(
      'download_failed',
      `Download failed with HTTP ${res.status}.`
    );
  mkdirSync(dirname(dest), { recursive: true });
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(dest, buf);
  return { path: dest, bytes: buf.byteLength };
}

async function cmdDoctor() {
  const resolved = resolveKey();
  const out = {
    ok: true,
    authenticated: Boolean(resolved.key),
    key_source: resolved.source,
    key_preview: resolved.masked || null,
    credentials_file: credentialsPath(),
    api_base: BASE,
  };
  if (resolved.key) {
    try {
      const { data } = await api('GET', '/v1/conversions/quote', {
        key: resolved.key,
      });
      out.live_quote = data;
    } catch (e) {
      out.ok = false;
      out.live_error = e.message;
    }
  } else {
    out.zero_key_guidance = zeroKeyDetails();
  }
  return out;
}

async function cmdAuth(positional) {
  const sub = positional[0] || 'status';
  if (sub === 'status') {
    const r = resolveKey();
    return {
      ok: true,
      authenticated: Boolean(r.key),
      source: r.source,
      key_preview: r.masked || null,
      credentials_file: credentialsPath(),
    };
  }
  if (sub === 'clear') {
    const cp = credentialsPath();
    if (existsSync(cp)) rmSync(cp, { force: true });
    return { ok: true, cleared: true, credentials_file: cp };
  }
  if (sub === 'set') {
    let rawKey = positional[1] || '';
    if (!rawKey && !process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin });
      for await (const line of rl) {
        if (line.trim()) {
          rawKey = line.trim();
          break;
        }
      }
      rl.close();
    } else if (!rawKey) {
      process.stderr.write(`Create a key at: ${KEY_URL}\n`);
      const rl = createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      rawKey = (await rl.question('Paste your Unraster API key: ')).trim();
      rl.close();
    }
    if (!rawKey || /\s/.test(rawKey) || rawKey.length > 512) {
      throw new CliError('USAGE', 'Invalid API key format.');
    }
    const cp = credentialsPath();
    mkdirSync(dirname(cp), { recursive: true, mode: 0o700 });
    writeFileSync(
      cp,
      JSON.stringify(
        { apiKey: rawKey, updatedAt: new Date().toISOString() },
        null,
        2
      ) + '\n',
      {
        mode: 0o600,
      }
    );
    try {
      chmodSync(cp, 0o600);
    } catch {}
    return {
      ok: true,
      saved: true,
      key_preview: maskKey(rawKey),
      credentials_file: cp,
    };
  }
  throw new CliError(
    'USAGE',
    `Unknown auth subcommand "${sub}". Use status, set, or clear.`
  );
}

async function cmdQuote(flags) {
  const outputs = parseOutputs(flags.outputs);
  const unit =
    (outputs.includes('svg') ? 1 : 0) + (outputs.includes('pptx') ? 2 : 0);
  const resolved = resolveKey();
  const fileInfo = flags.file
    ? {
        path: resolve(flags.file),
        exists: existsSync(flags.file),
        bytes: existsSync(flags.file) ? statSync(flags.file).size : null,
      }
    : undefined;
  if (!resolved.key) {
    return {
      ok: true,
      authenticated: false,
      outputs,
      estimated_credits: unit,
      ...(fileInfo ? { file: fileInfo } : {}),
      ...zeroKeyDetails(),
    };
  }
  const { data } = await api('GET', '/v1/conversions/quote', {
    key: resolved.key,
  });
  return {
    ok: true,
    authenticated: true,
    outputs,
    ...(fileInfo ? { file: fileInfo } : {}),
    ...data,
  };
}

async function pollConversion(key, id, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = '';
  let delay = 3000;
  while (Date.now() < deadline) {
    const { data } = await api(
      'GET',
      `/v1/conversions/${encodeURIComponent(id)}`,
      { key }
    );
    const label = data.stage ? `${data.status} (${data.stage})` : data.status;
    if (label !== last) {
      process.stderr.write(`Conversion ${id}: ${label}\n`);
      last = label;
    }
    if (TERMINAL_CONV.has(data.status)) return data;
    await sleep(delay);
    delay = Math.min(delay + 1000, 8000);
  }
  throw new CliError(
    'timeout',
    `Conversion ${id} timed out after ${timeoutSec}s.`,
    {
      conversion_id: id,
      next_step: `Run: node unraster.mjs get ${id} --wait (do not re-upload).`,
    }
  );
}

async function collectConversion(task, key, { input, out }) {
  const outputs = task.outputs || [];
  const ready = outputs.filter((o) => o.status === 'ready' && o.url);
  const multi = outputs.length > 1;
  const files = [];
  for (const o of ready) {
    let dest = targetPath(o.format, { input, out, multi });
    if (input && resolve(input) === dest)
      dest = dest.replace(/(\.[^.]+)$/, '-unraster$1');
    const dl = await downloadFile(o.url, key, dest);
    files.push({
      format: o.format,
      path: dl.path,
      bytes: dl.bytes,
      expires_at: o.expires_at,
    });
  }
  return {
    ok:
      task.status === 'completed' ||
      (task.status === 'needs_review' && files.length > 0),
    conversion_id: task.id,
    status: task.status,
    free_reason: task.free_reason || undefined,
    billing: task.billing || undefined,
    files,
  };
}

async function cmdConvert(positional, flags) {
  const input = positional[0] || flags.file;
  if (!input || typeof input !== 'string')
    throw new CliError('USAGE', 'Usage: node unraster.mjs convert <image>');
  if (!existsSync(input) || !statSync(input).isFile())
    throw new CliError('USAGE', `File not found: ${input}`);
  const ext = extname(input).toLowerCase();
  if (!MIME[ext])
    throw new CliError(
      'USAGE',
      `Unsupported extension "${ext}". Use PNG, JPEG, or WebP.`
    );
  const bytes = new Uint8Array(readFileSync(input));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new CliError('USAGE', 'Image must be 1 byte..25 MiB.');
  }
  const outputs = parseOutputs(flags.outputs);
  const key = requireKey();
  const idem =
    typeof flags['idempotency-key'] === 'string'
      ? flags['idempotency-key']
      : randomUUID();
  const mp = buildMultipartBody({
    fields: { outputs: outputs.join(',') },
    fileField: {
      name: 'file',
      filename: basename(input),
      contentType: MIME[ext],
      bytes,
    },
  });
  const { data: created } = await api('POST', '/v1/conversions', {
    key,
    body: mp.body,
    headers: {
      'Content-Type': mp.contentType,
      'Content-Length': String(mp.contentLength),
    },
    idempotencyKey: idem,
  });
  process.stderr.write(
    `Uploaded ${basename(input)} as ${created.id} (idempotency key ${idem}).\n`
  );
  if (flags['no-wait']) {
    return {
      ok: true,
      conversion_id: created.id,
      status: created.status,
      idempotency_key: idem,
    };
  }
  const timeout = Number(flags.timeout) > 0 ? Number(flags.timeout) : 600;
  const task = TERMINAL_CONV.has(created.status)
    ? created
    : await pollConversion(key, created.id, timeout);
  return {
    ...(await collectConversion(task, key, { input, out: flags.out })),
    idempotency_key: idem,
  };
}

async function cmdGet(positional, flags) {
  const id = positional[0] || flags.id;
  if (!id)
    throw new CliError(
      'USAGE',
      'Usage: node unraster.mjs get <conversionId> [--wait] [--out <path>]'
    );
  const key = requireKey();
  const timeout = Number(flags.timeout) > 0 ? Number(flags.timeout) : 600;
  const task = flags.wait
    ? await pollConversion(key, id, timeout)
    : (await api('GET', `/v1/conversions/${encodeURIComponent(id)}`, { key }))
        .data;
  if (
    !TERMINAL_CONV.has(task.status) ||
    (!flags.wait && flags.out === undefined)
  ) {
    return {
      ok: task.status !== 'failed' && task.status !== 'deleted',
      ...task,
    };
  }
  return collectConversion(task, key, {
    input: null,
    out: typeof flags.out === 'string' ? flags.out : '.',
  });
}

async function pollDeck(key, id, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  let delay = 4000;
  while (Date.now() < deadline) {
    const { data } = await api('GET', `/v1/decks/${encodeURIComponent(id)}`, {
      key,
    });
    process.stderr.write(
      `Deck ${id}: ${data.state} (${data.counts?.done ?? 0}/${data.item_count ?? '?'})\n`
    );
    if (TERMINAL_DECK.has(data.state)) return data;
    await sleep(delay);
    delay = Math.min(delay + 1500, 10_000);
  }
  throw new CliError('timeout', `Deck ${id} timed out after ${timeoutSec}s.`, {
    deck_id: id,
    next_step: `Run: node unraster.mjs deck-get ${id} --wait --out deck.pptx`,
  });
}

async function cmdDeck(positional, flags) {
  const input = positional[0] || flags.file;
  if (!input)
    throw new CliError(
      'USAGE',
      'Usage: node unraster.mjs deck <slides.pdf> [--pages 1-5] [--out deck.pptx]'
    );
  if (!existsSync(input) || !statSync(input).isFile())
    throw new CliError('USAGE', `PDF not found: ${input}`);
  const bytes = new Uint8Array(readFileSync(input));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DECK_PDF_BYTES) {
    throw new CliError(
      'USAGE',
      'PDF must be 1 byte..20 MiB for /v1/decks (or use split-slides.mjs first).'
    );
  }
  let deckPages;
  if (flags.pages !== undefined && flags.pages !== true) {
    const rawPages = String(flags.pages).trim();
    const m = /^([1-9][0-9]{0,5})(?:-([1-9][0-9]{0,5}))?$/.exec(rawPages);
    if (!m || Number(m[1]) > Number(m[2] ?? m[1])) {
      throw new CliError(
        'USAGE',
        `Invalid --pages "${rawPages}" for /v1/decks. Use a single page ("3") or contiguous range ("1-5"). For non-contiguous pages, run split-slides.mjs + convert.`
      );
    }
    deckPages = rawPages;
  }
  const key = requireKey();
  const idem =
    typeof flags['idempotency-key'] === 'string'
      ? flags['idempotency-key']
      : `deck_${randomUUID()}`;
  const mp = buildMultipartBody({
    fields: deckPages ? { pages: deckPages } : {},
    fileField: {
      name: 'file',
      filename: basename(input),
      contentType: 'application/pdf',
      bytes,
    },
  });
  const { data: created } = await api('POST', '/v1/decks', {
    key,
    body: mp.body,
    headers: {
      'Content-Type': mp.contentType,
      'Content-Length': String(mp.contentLength),
    },
    idempotencyKey: idem,
  });
  if (flags['no-wait']) {
    return {
      ok: true,
      deck_id: created.id,
      state: created.state,
      idempotency_key: idem,
    };
  }
  const timeout = Number(flags.timeout) > 0 ? Number(flags.timeout) : 600;
  const deck = TERMINAL_DECK.has(created.state)
    ? created
    : await pollDeck(key, created.id, timeout);
  let saved = null;
  if (
    (deck.state === 'completed' || deck.state === 'partial') &&
    (deck.counts?.done ?? 0) > 0
  ) {
    const dest = targetPath('pptx', { input, out: flags.out, multi: false });
    saved = await downloadFile(
      `/v1/decks/${encodeURIComponent(deck.id)}/download`,
      key,
      dest
    );
  }
  return {
    ok: deck.state === 'completed' || deck.state === 'partial',
    deck_id: deck.id,
    state: deck.state,
    counts: deck.counts,
    charged_credits: deck.charged_credits,
    file: saved,
    idempotency_key: idem,
  };
}

async function cmdDeckGet(positional, flags) {
  const id = positional[0] || flags.id;
  if (!id)
    throw new CliError(
      'USAGE',
      'Usage: node unraster.mjs deck-get <deckId> [--wait] [--out deck.pptx]'
    );
  const key = requireKey();
  const timeout = Number(flags.timeout) > 0 ? Number(flags.timeout) : 600;
  const deck = flags.wait
    ? await pollDeck(key, id, timeout)
    : (await api('GET', `/v1/decks/${encodeURIComponent(id)}`, { key })).data;
  let saved = null;
  if (
    (deck.state === 'completed' || deck.state === 'partial') &&
    (deck.counts?.done ?? 0) > 0 &&
    (flags.wait || flags.out)
  ) {
    const dest = targetPath('pptx', {
      input: null,
      out: typeof flags.out === 'string' ? flags.out : `${id}.pptx`,
      multi: false,
    });
    saved = await downloadFile(
      `/v1/decks/${encodeURIComponent(deck.id)}/download`,
      key,
      dest
    );
  }
  return { ok: deck.state !== 'failed', ...deck, file: saved };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  if (
    !cmd ||
    cmd === 'help' ||
    cmd === '--help' ||
    cmd === '-h' ||
    flags.help
  ) {
    process.stdout.write(HELP);
    return;
  }
  let result;
  switch (cmd) {
    case 'doctor':
      result = await cmdDoctor();
      break;
    case 'auth':
      result = await cmdAuth(positional);
      break;
    case 'quote':
      result = await cmdQuote(flags);
      break;
    case 'convert':
      result = await cmdConvert(positional, flags);
      break;
    case 'get':
      result = await cmdGet(positional, flags);
      break;
    case 'deck':
      result = await cmdDeck(positional, flags);
      break;
    case 'deck-get':
      result = await cmdDeckGet(positional, flags);
      break;
    default:
      throw new CliError(
        'USAGE',
        `Unknown command "${cmd}". Run --help for usage.`
      );
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result && result.ok === false) process.exit(1);
}

main().catch((err) => {
  const e =
    err instanceof CliError
      ? err
      : new CliError('unexpected', err?.message || String(err));
  process.stderr.write(`Error: ${e.message}\n`);
  if (e.extra?.next_step)
    process.stderr.write(`Next step: ${e.extra.next_step}\n`);
  process.stdout.write(
    JSON.stringify(
      { ok: false, error: { code: e.code, message: e.message, ...e.extra } },
      null,
      2
    ) + '\n'
  );
  process.exit(e.code === 'USAGE' ? 2 : 1);
});
