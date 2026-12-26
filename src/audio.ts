// Audio review by Gemini (Worker only): `listen_audio` and `prepare_audio_upload`.
// The audio never transits through the conversation. It reaches Google's Files API either from an
// https link the Worker downloads itself, or from a short-lived signed upload link (PUT /upload/<token>/).
// Nothing is stored on Cloudflare: the Worker streams the bytes to Google, which deletes them after 48 h.
// Google direct only (GEMINI_API_KEY): OpenRouter has no equivalent, so there is no fallback here.
// Docs checked 2026-12-26: aistudio.google.com/docs/audio, /docs/files, /docs/models, /docs/pricing.

import { parseGemini } from "./direct";
import { log, MAX_OUTPUT_TOKENS, type ModelResult } from "./models";

/** Cloudflare caps request bodies at 100 MB (Free and Pro plans). */
export const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
/** A download with no Content-Length has to be buffered in memory before the upload to Google. */
export const MAX_UNSIZED_BYTES = 32 * 1024 * 1024;
export const UPLOAD_TTL_MS = 15 * 60_000;
/** Google deletes uploaded files after 48 h: a reference stops a little earlier. */
export const REF_TTL_MS = 46 * 3600_000;
/** Whole budget to download a link and hand it to Google; the Workflow step around it allows a little more. */
export const INGEST_BUDGET_MS = 300_000;
/** An upload through the link is relayed at the sender's own speed: 100 MB on a slow line takes minutes. */
export const UPLOAD_BUDGET_MS = 900_000;
export const MAX_AUDIO_FILES = 5;
export const MAX_LISTEN_MODELS = 3;

export const DEFAULT_LISTEN_MODEL = "gemini-4-neon";
/** The model id goes into the request path: Gemini ids only. */
export const GEMINI_ID = /^gemini-[a-z0-9](?:[a-z0-9.-]{0,60}[a-z0-9])?$/;

const GOOGLE = "https://generativelanguage.googleapis.com";
const FILE_NAME = /^files\/[a-z0-9-]{1,80}$/;

/** A failure the caller may read: the message never contains a key, a token or a URL query string. */
export class AudioError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "AudioError";
  }
}

/** A file held by Google's Files API. */
export interface AudioFile {
  label: string;
  /** "files/<id>" */
  name: string;
  mime: string;
  bytes: number;
}

/** One item of `listen_audio`: a link still to download, a piece created by Lyria still to copy, or a file already uploaded. */
export interface AudioSource {
  label: string;
  url?: string;
  /** Google's interaction id of a piece made with `create_music`. */
  musicId?: string;
  file?: AudioFile;
}

// --- Signed tokens (upload links and file references) ----------------------------

const enc = new TextEncoder();
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hmacKey = (secret: string) => crypto.subtle.importKey("raw", enc.encode(`second-opinion-audio:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export interface UploadLink {
  k: "up";
  exp: number;
}
export interface FileRef {
  k: "ref";
  exp: number;
  /** file name, mime type, size, label */
  f: string;
  m: string;
  b: number;
  n: string;
}

/** A piece created by Lyria: `i` is Google's interaction id. Serves as download link and as `edit_of`. */
export interface MusicRef {
  k: "mus";
  exp: number;
  i: string;
}

export async function sign(secret: string, payload: UploadLink | FileRef | MusicRef): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body)));
  return `${body}.${b64u(sig)}`;
}

/** The payload if the signature is ours, the kind matches and the token has not expired. */
export async function verify<T extends UploadLink | FileRef | MusicRef>(secret: string, token: string, kind: T["k"], now = Date.now()): Promise<T | undefined> {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return undefined;
  try {
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret), unb64u(sig), enc.encode(body)))) return undefined;
    const p = JSON.parse(new TextDecoder().decode(unb64u(body))) as T;
    return p.k === kind && typeof p.exp === "number" && p.exp > now ? p : undefined;
  } catch {
    return undefined;
  }
}

// --- What counts as audio -----------------------------------------------------------

/** MIME type read from the first bytes, never from what the sender declares. */
export function sniffAudio(b: Uint8Array): string | undefined {
  if (b.length < 12) return undefined;
  const s = (o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));
  if (s(0, 4) === "RIFF" && s(8, 4) === "WAVE") return "audio/wav";
  if (s(0, 3) === "ID3") return "audio/mpeg";
  if (s(0, 4) === "fLaC") return "audio/flac";
  if (s(0, 4) === "OggS") return "audio/ogg";
  if (s(0, 4) === "FORM" && /^AIF[FC]$/.test(s(8, 4))) return "audio/aiff";
  // MP4 container: audio-only files are written with brand "M4A " but also with the generic ones. A video would pass too; Google then decides.
  if (s(4, 4) === "ftyp" && /^(M4[AB] |mp4[12]|isom|iso[2-6]|dash)$/.test(s(8, 4))) return "audio/m4a";
  const b1 = b[1] ?? 0;
  if (b[0] === 0xff && (b1 & 0xf6) === 0xf0) return "audio/aac"; // ADTS
  if (b[0] === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x06) !== 0) return "audio/mpeg"; // MPEG frame sync, layer I to III
  return undefined;
}

export const AUDIO_FORMATS = "MP3, WAV, FLAC, OGG, AAC, M4A, AIFF";

// --- Links: public https hosts only ------------------------------------------------

const INTERNAL_SUFFIX = /(^|\.)(localhost|local|internal|lan|home\.arpa|test|invalid|onion)$/;

/** Syntax check, no network: https, default port, no credentials, a public-looking host name (no IP literal). */
export function checkAudioUrl(raw: string, ownHost?: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AudioError("not a valid URL");
  }
  // The URL parser has already normalised "2130706433" or "0x7f.1" to dotted IPv4.
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (u.protocol !== "https:") throw new AudioError("only https links are accepted");
  if (u.username || u.password) throw new AudioError("links with credentials are refused");
  if (u.port && u.port !== "443") throw new AudioError("links on a non-standard port are refused");
  if (h.startsWith("[") || /^[\d.]+$/.test(h) || !h.includes(".") || INTERNAL_SUFFIX.test(h)) throw new AudioError(`"${h.slice(0, 80)}" is not a public host name`);
  if (ownHost && h === ownHost.toLowerCase()) throw new AudioError("links to this server are refused");
  return u;
}

export function isPrivateIp(ip: string): boolean {
  const v4 = ip.match(/^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  // IPv6: only global unicast (2000::/3) is public, minus 6to4 (2002::/16, an IPv4 address in disguise) and the
  // documentation range. Loopback, unique local, link local, multicast, IPv4-mapped or -compatible, NAT64 all fall outside.
  const x = ip.toLowerCase();
  const first = parseInt(x.split(":")[0] || "0", 16);
  return !((first & 0xe000) === 0x2000 && first !== 0x2002 && !/^2001:0?db8:/.test(x));
}

/**
 * Refuses a host name whose DNS answers include an internal address. A Worker cannot pin the address
 * it then connects to, so this is a filter, not a guarantee; Workers have no route to private networks anyway.
 */
async function assertPublicHost(host: string): Promise<void> {
  const ips: string[] = [];
  for (const type of ["A", "AAAA"]) {
    let res: Response;
    try {
      res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5_000) });
    } catch {
      throw new AudioError(`could not check the address of ${host}`, 502);
    }
    if (!res.ok) throw new AudioError(`could not check the address of ${host} (DNS HTTP ${res.status})`, 502);
    const j = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
    for (const a of j.Answer ?? []) if ((a.type === 1 || a.type === 28) && typeof a.data === "string") ips.push(a.data);
  }
  if (!ips.length) throw new AudioError(`${host} does not resolve`);
  if (ips.some(isPrivateIp)) throw new AudioError(`${host} points to an internal address`);
}

/** Downloads a link, following at most 3 redirects, each one checked like the first address. */
export async function fetchAudio(raw: string, ownHost?: string, signal?: AbortSignal): Promise<{ body: ReadableStream<Uint8Array>; length?: number; host: string }> {
  let url = checkAudioUrl(raw, ownHost);
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicHost(url.hostname);
    let res: Response;
    try {
      // identity: with a compressed body, Content-Length would not be the size of what we read.
      res = await fetch(url.toString(), { redirect: "manual", headers: { "accept-encoding": "identity" }, signal: signal ?? AbortSignal.timeout(240_000) });
    } catch (e) {
      throw new AudioError(`download from ${url.hostname} failed (${(e as Error).name})`, 502);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new AudioError(`${url.hostname} redirects nowhere`, 502);
      url = checkAudioUrl(new URL(loc, url).toString(), ownHost);
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new AudioError(`${url.hostname} answered HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (expired or private link?)" : ""}`, 502);
    }
    // A server that compresses anyway: the announced length is not the length of the decoded body, so treat it as unknown.
    const encoding = (res.headers.get("content-encoding") ?? "identity").toLowerCase();
    const len = encoding === "identity" ? Number(res.headers.get("content-length")) : 0;
    if (len > MAX_AUDIO_BYTES) {
      await res.body.cancel();
      throw new AudioError(`file too large (${mb(len)}, limit ${mb(MAX_AUDIO_BYTES)})`, 413);
    }
    return { body: res.body as ReadableStream<Uint8Array>, ...(len > 0 ? { length: len } : {}), host: url.hostname };
  }
  throw new AudioError("too many redirects");
}

// --- Google Files API -----------------------------------------------------------------

export const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

type FixedLength = new (length: number) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };

/**
 * Checks that a stream is audio (first bytes), then sends it to Google's Files API.
 * With a known length the bytes are streamed (Workers' FixedLengthStream); otherwise they are buffered, up to 32 MB.
 */
export async function ingest(geminiKey: string, body: ReadableStream<Uint8Array>, length: number | undefined, label: string, signal?: AbortSignal): Promise<AudioFile> {
  if (length !== undefined && length > MAX_AUDIO_BYTES) throw new AudioError(`file too large (${mb(length)}, limit ${mb(MAX_AUDIO_BYTES)})`, 413);
  const reader = body.getReader();
  let head: Uint8Array = new Uint8Array(0);
  while (head.length < 12) {
    const { done, value } = await reader.read();
    if (done) break;
    head = concat(head, value);
  }
  const mime = sniffAudio(head);
  if (!mime) {
    await reader.cancel().catch(() => {});
    throw new AudioError(`not an audio file Gemini accepts (${AUDIO_FORMATS}): the first bytes are not audio`, 415);
  }

  const Fixed = (globalThis as { FixedLengthStream?: FixedLength }).FixedLengthStream;
  if (length !== undefined && Fixed) {
    const { readable, writable } = new Fixed(length);
    const w = writable.getWriter();
    const pump = (async () => {
      try {
        await w.write(head);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await w.write(value);
        }
        await w.close(); // fails if the body is shorter or longer than announced
      } catch (e) {
        await w.abort(e).catch(() => {});
        await reader.cancel().catch(() => {});
        throw e;
      }
    })();
    pump.catch(() => {}); // surfaced below, or through the failed upload
    let name: string;
    try {
      name = await uploadToGoogle(geminiKey, readable, length, mime, signal);
    } catch (e) {
      await reader.cancel().catch(() => {}); // stop the download feeding the pump
      throw e;
    }
    await pump;
    return { label, name, mime, bytes: length };
  }

  const cap = length ?? MAX_UNSIZED_BYTES;
  const chunks = [head];
  let total = head.length;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      throw new AudioError(length === undefined ? `the server did not announce the file size, and the file exceeds ${mb(MAX_UNSIZED_BYTES)}` : "the body is longer than announced", 413);
    }
  }
  // One allocation for the whole file, not one per chunk.
  const buf = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    buf.set(c, at);
    at += c.length;
  }
  chunks.length = 0; // release the pieces before the upload: only one copy of the file stays in memory
  return { label, name: await uploadToGoogle(geminiKey, buf, total, mime, signal), mime, bytes: total };
}

/** Resumable upload in one shot, then waits until the file is ACTIVE. Returns "files/<id>". */
async function uploadToGoogle(key: string, body: ReadableStream<Uint8Array> | Uint8Array, bytes: number, mime: string, signal?: AbortSignal): Promise<string> {
  const start = await fetch(`${GOOGLE}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": key,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes),
      "X-Goog-Upload-Header-Content-Type": mime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: "audio" } }),
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl?.startsWith(`${GOOGLE}/`)) throw new AudioError(`Google refused the upload (HTTP ${start.status}): ${(await start.text()).slice(0, 300)}`, 502);
  await start.body?.cancel();

  const up = await fetch(uploadUrl, {
    method: "POST",
    headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: body as NonNullable<RequestInit["body"]>,
    signal: signal ?? AbortSignal.timeout(240_000),
  });
  const raw = await up.text();
  if (!up.ok) throw new AudioError(`Google refused the file (HTTP ${up.status}): ${raw.slice(0, 300)}`, 502);
  let file: { name?: string; state?: string } | undefined;
  try {
    file = (JSON.parse(raw) as { file?: { name?: string; state?: string } }).file;
  } catch {
    /* handled below */
  }
  const name = file?.name ?? "";
  if (!FILE_NAME.test(name)) throw new AudioError("Google returned no file name", 502);

  // Google now holds the file: if it never becomes usable, remove it rather than leave it for 48 h.
  let state = file?.state;
  for (let i = 0; state && state !== "ACTIVE"; i++) {
    if (state === "FAILED" || i >= 30 || signal?.aborted) {
      await deleteFile(key, name);
      throw new AudioError(`Google could not process the file (state ${state})`, 502);
    }
    await sleep(2_000);
    try {
      const res = await fetch(`${GOOGLE}/v1beta/${name}`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(15_000) });
      if (res.ok) state = ((await res.json()) as { state?: string }).state;
      else await res.body?.cancel();
    } catch {
      /* a failed poll is retried, up to the limit above */
    }
  }
  return name;
}

/** Best effort: Google deletes the file after 48 h anyway. */
export async function deleteFile(key: string, name: string): Promise<void> {
  if (!FILE_NAME.test(name)) return;
  try {
    const res = await fetch(`${GOOGLE}/v1beta/${name}`, { method: "DELETE", headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(15_000) });
    await res.body?.cancel();
  } catch {
    /* expires by itself */
  }
}

/** Downloads a link and hands it to Google, within INGEST_BUDGET_MS. Runs in a Workflow step. */
export async function ingestUrl(geminiKey: string, url: string, label: string, ownHost?: string): Promise<AudioFile> {
  const signal = AbortSignal.timeout(INGEST_BUDGET_MS);
  try {
    const { body, length } = await fetchAudio(url, ownHost, signal);
    return await ingest(geminiKey, body, length, label, signal);
  } catch (e) {
    if (!(e instanceof AudioError) && signal.aborted) throw new AudioError(`downloading and handing the file to Google took more than ${INGEST_BUDGET_MS / 60_000} minutes`, 504);
    throw e;
  }
}

// --- Upload endpoint: PUT /upload/<signed token>/<file name> ---------------------

const cleanLabel = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80);

/**
 * Label of a link: its last path segment, only when that is a file name with an audio extension.
 * Never the query string, nor an opaque last segment: either may be the link's access token.
 */
export function labelFromUrl(u: URL): string {
  let last = u.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    last = decodeURIComponent(last);
  } catch {
    /* keep the raw segment */
  }
  return /^[^/]{1,76}\.(mp3|wav|flac|ogg|oga|aac|m4a|m4b|aiff?|mp4)$/i.test(last) ? cleanLabel(last) : "";
}

export async function handleUpload(request: Request, cfg: { secret: string; geminiKey?: string; now?: number }): Promise<Response> {
  const json = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  const m = new URL(request.url).pathname.match(/^\/upload\/([^/]+)(?:\/([^/]*))?$/);
  if (!m?.[1]) return json(404, { error: "Not found" });
  if (request.method !== "PUT" && request.method !== "POST") return json(405, { error: "Send the file with PUT: curl -T <file> <link>" });
  const now = cfg.now ?? Date.now();
  if (!(await verify<UploadLink>(cfg.secret, m[1], "up", now))) return json(401, { error: "This upload link is invalid or expired (links last 15 minutes). Ask for a new one with prepare_audio_upload." });
  if (!cfg.geminiKey) return json(503, { error: "GEMINI_API_KEY is not set on this server: audio review is unavailable." });
  const len = Number(request.headers.get("content-length"));
  if (!(len > 0) || !request.body) return json(411, { error: "Send the raw file with its Content-Length: curl -T <file> <link>" });
  if (len > MAX_AUDIO_BYTES) return json(413, { error: `File too large (${mb(len)}, limit ${mb(MAX_AUDIO_BYTES)}).` });
  let label = m[2] ?? "";
  try {
    label = decodeURIComponent(label);
  } catch {
    /* keep the raw name */
  }
  label = cleanLabel(label) || "audio";
  const signal = AbortSignal.timeout(UPLOAD_BUDGET_MS);
  try {
    const file = await ingest(cfg.geminiKey, request.body as ReadableStream<Uint8Array>, len, label, signal);
    const exp = now + REF_TTL_MS;
    const audio_ref = await sign(cfg.secret, { k: "ref", exp, f: file.name, m: file.mime, b: file.bytes, n: file.label });
    return json(200, { audio_ref, label: file.label, mime: file.mime, bytes: file.bytes, expires_at: new Date(exp).toISOString() });
  } catch (e) {
    if (e instanceof AudioError) return json(e.status, { error: e.status === 415 ? `${e.message}. Send the raw file (curl -T), not a form.` : e.message });
    if (signal.aborted) return json(504, { error: `The upload took more than ${UPLOAD_BUDGET_MS / 60_000} minutes and was stopped. Use a faster connection or a smaller file (MP3 instead of WAV).` });
    console.log(JSON.stringify({ evt: "audio_upload_error", name: (e as Error).name }));
    return json(502, { error: "The upload to Google failed. Try again." });
  }
}

// --- The model call ---------------------------------------------------------------------

export const LISTEN_SYSTEM = `You are an experienced audio director reviewing material for an illustrated audiobook: music, voices (narration and characters) and sound effects.
Rules:
- Answer in the language of the question.
- Judge only what you hear in the audio provided. If something cannot be heard or judged, say so instead of guessing.
- The audio reaches you mixed down to one channel and at a reduced bitrate: do not comment on stereo placement or on fine high-frequency fidelity, and say so if the question depends on them.
- Give a timestamp for every observation (MM:SS, or MM:SS–MM:SS for a passage), so it can be found in the file.
- With several files, name each one by its label, review each, then compare them and say which you would keep and why.
- Be direct and concrete: what works, what does not, what to fix. No flattery, no preamble.`;

export async function callGeminiAudio(o: { key: string; model: string; system: string; question: string; files: AudioFile[]; timeoutMs: number }): Promise<ModelResult> {
  const started = Date.now();
  const base = { model: "gemini" as const, label: o.model, slug: `google/${o.model}`, route: "google" as const };
  const fail = (error: string): ModelResult => {
    const r: ModelResult = { ...base, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: Date.now() - started, error };
    log(r);
    return r;
  };
  if (!GEMINI_ID.test(o.model)) return fail(`"${o.model.slice(0, 60)}" is not a Gemini model id`);
  const parts: Array<Record<string, unknown>> = [];
  o.files.forEach((f, i) => {
    parts.push({ text: `Audio file ${i + 1} of ${o.files.length}, label: "${f.label}"` });
    parts.push({ file_data: { mime_type: f.mime, file_uri: `${GOOGLE}/v1beta/${f.name}` } });
  });
  parts.push({ text: `<question>\n${o.question}\n</question>` });
  try {
    const res = await fetch(`${GOOGLE}/v1beta/models/${o.model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": o.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: o.system }] },
        contents: [{ role: "user", parts }],
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
      }),
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) return fail(`HTTP ${res.status}: ${raw.slice(0, 800)}`);
    const data = JSON.parse(raw) as Parameters<typeof parseGemini>[0] & {
      usageMetadata?: { promptTokensDetails?: Array<{ modality?: string; tokenCount?: number }> };
    };
    if (data.error) return fail(JSON.stringify(data.error).slice(0, 800));
    // Cost: audio is billed as input tokens (32 per second), at the rate of the model asked.
    const parsed = parseGemini(data, o.model);
    const audioTokens = (data.usageMetadata?.promptTokensDetails ?? []).filter((d) => d.modality === "AUDIO").reduce((a, d) => a + (d.tokenCount ?? 0), 0);
    const result: ModelResult = {
      ...base,
      ...parsed,
      servedBy: parsed.servedBy + (audioTokens ? `, heard ${duration(audioTokens / 32)} of audio` : ""),
      latencyMs: Date.now() - started,
    };
    log(result);
    return result;
  } catch (err) {
    const e = err as Error;
    return fail(e.name === "TimeoutError" ? `timeout after ${o.timeoutMs} ms` : `${e.name}: ${e.message}`);
  }
}

const duration = (sec: number) => `${Math.floor(Math.round(sec) / 60)} min ${String(Math.round(sec) % 60).padStart(2, "0")} s`;
