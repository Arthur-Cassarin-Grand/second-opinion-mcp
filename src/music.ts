// Music creation by Google Lyria 4 (Worker only): tool `create_music`. PAID: $0.10 per request, each retouch included.
// The piece is not stored on Cloudflare. Google keeps the interaction (55 days on the paid tier), which is what
// makes retouching possible; the download link re-reads it from Google and relays the audio.
// Docs checked 2026-12-26: aistudio.google.com/docs/music-generation, /docs/models/lyria-4, /docs/interactions-overview.

import { AudioError, ingest, INGEST_BUDGET_MS, verify, type AudioFile, type MusicRef } from "./audio";
import { log, type ModelResult } from "./models";

export const LYRIA_MODEL = "lyria-4";
/** Flat price per request, whatever the length; a blocked request is not billed. */
export const LYRIA_PRICE_USD = 0.1;
/** Google allows up to 300 s per request. */
export const LYRIA_TIMEOUT_MS = 300_000;
export const MUSIC_LINK_TTL_MS = 7 * 24 * 3600_000;

const GOOGLE = "https://generativelanguage.googleapis.com";
const API_REVISION = "2026-05-20";
export const INTERACTION_ID = /^[A-Za-z0-9_-]{1,200}$/;
/** Lyria takes a reference as WAV or MP3 only. */
export const isLyriaReference = (mime: string) => mime === "audio/wav" || mime === "audio/mpeg";

interface Interaction {
  id?: string;
  status?: string;
  steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string; data?: string; mime_type?: string }> }>;
  error?: { code?: string; message?: string } | string;
  errors?: Array<{ code?: string; message?: string }>;
}

/** Last audio block and all the text (song plan, lyrics) of the model's output. */
function readOutput(data: Interaction) {
  let audio: { data: string; mime: string } | undefined;
  const texts: string[] = [];
  for (const step of data.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const c of step.content ?? []) {
      if (c.type === "audio" && c.data) audio = { data: c.data, mime: c.mime_type ?? "audio/mpeg" };
      else if (c.type === "text" && c.text) texts.push(c.text);
    }
  }
  return { audio, text: texts.join("\n\n") };
}

const errorOf = (data: Interaction): string | undefined => {
  const e = typeof data.error === "string" ? { message: data.error } : (data.error ?? data.errors?.[0]);
  if (!e) return undefined;
  return e.code === "prohibited_content"
    ? "refused by Google (prohibited_content): a reference must be purely instrumental, with no voice, singing or humming. Not billed."
    : `${e.code ?? "error"}: ${(e.message ?? "").slice(0, 400)}`;
};

export interface MusicResult extends ModelResult {
  /** The stored interaction that holds the piece: what a download link and a retouch point to. */
  music?: { id: string; mime: string; bytes: number };
}

export async function callLyria(o: { key: string; prompt: string; reference?: AudioFile; previousId?: string; timeoutMs?: number }): Promise<MusicResult> {
  const started = Date.now();
  const base = { model: "gemini" as const, label: "Lyria 4", slug: `google/${LYRIA_MODEL}`, route: "google" as const };
  const fail = (error: string): MusicResult => {
    const r: MusicResult = { ...base, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: Date.now() - started, error };
    log(r);
    return r;
  };
  if (o.previousId && !INTERACTION_ID.test(o.previousId)) return fail("invalid piece reference");
  if (o.reference && !isLyriaReference(o.reference.mime)) return fail(`the reference must be a WAV or MP3 file (got ${o.reference.mime}). Not billed.`);
  const body = {
    model: LYRIA_MODEL,
    input: o.reference
      ? [
          { type: "text", text: o.prompt },
          { type: "audio", mime_type: o.reference.mime, uri: `${GOOGLE}/v1beta/${o.reference.name}` },
        ]
      : o.prompt,
    ...(o.previousId ? { previous_interaction_id: o.previousId } : {}),
  };
  const timeoutMs = o.timeoutMs ?? LYRIA_TIMEOUT_MS;
  try {
    const res = await fetch(`${GOOGLE}/v1beta/interactions`, {
      method: "POST",
      headers: { "x-goog-api-key": o.key, "Api-Revision": API_REVISION, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let data: Interaction = {};
    try {
      data = JSON.parse(raw) as Interaction;
    } catch {
      /* a non-JSON error page */
    }
    const err = errorOf(data);
    if (!res.ok) return fail(err ?? `HTTP ${res.status}: ${raw.slice(0, 400)}`);
    if (err) return fail(err);
    const { audio, text } = readOutput(data);
    if (!audio || !data.id || !INTERACTION_ID.test(data.id)) return fail(`Google returned no audio (status ${data.status ?? "?"})`);
    const bytes = Math.floor((audio.data.length * 3) / 4);
    const r: MusicResult = {
      ...base,
      ok: true,
      text: text || "_(Google returned no song plan for this piece.)_",
      citations: [],
      searchCalls: 0,
      latencyMs: Date.now() - started,
      costUsd: LYRIA_PRICE_USD,
      servedBy: "Google AI (direct)",
      music: { id: data.id, mime: audio.mime, bytes },
    };
    log(r);
    return r;
  } catch (e) {
    const x = e as Error;
    // After a timeout Google may still have produced, and billed, the piece.
    return fail(x.name === "TimeoutError" ? `timeout after ${timeoutMs} ms (Google may still have billed this request)` : `${x.name}: ${x.message}`);
  }
}

function fromBase64(b64: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (native) return native(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Reads a piece back from Google, where the interaction is stored. */
export async function fetchMusic(key: string, id: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mime: string }> {
  if (!INTERACTION_ID.test(id)) throw new AudioError("invalid piece reference");
  const res = await fetch(`${GOOGLE}/v1beta/interactions/${id}`, { headers: { "x-goog-api-key": key, "Api-Revision": API_REVISION }, signal: signal ?? AbortSignal.timeout(60_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new AudioError(`Google no longer has this piece (HTTP ${res.status}).`, res.status === 404 ? 404 : 502);
  }
  const { audio } = readOutput((await res.json()) as Interaction);
  if (!audio) throw new AudioError("Google returned the piece without its audio.", 502);
  return { bytes: fromBase64(audio.data), mime: audio.mime };
}

/** Copies a piece into Google's Files API so that Gemini can listen to it, within INGEST_BUDGET_MS. Runs in a Workflow step. */
export async function ingestMusic(key: string, id: string, label: string): Promise<AudioFile> {
  const signal = AbortSignal.timeout(INGEST_BUDGET_MS);
  try {
    const { bytes } = await fetchMusic(key, id, signal);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
    return await ingest(key, body, bytes.length, label, signal);
  } catch (e) {
    if (!(e instanceof AudioError) && signal.aborted) throw new AudioError(`copying the piece at Google took more than ${INGEST_BUDGET_MS / 60_000} minutes`, 504);
    throw e;
  }
}

/** GET /music/<signed token>/<name>: re-reads the piece from Google and relays it. The signed link is the authorization. */
export async function handleMusicDownload(request: Request, cfg: { secret: string; geminiKey?: string; now?: number }): Promise<Response> {
  const text = (status: number, msg: string) => new Response(msg, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  const m = new URL(request.url).pathname.match(/^\/music\/([^/]+)(?:\/[^/]*)?$/);
  if (!m?.[1]) return text(404, "Not found");
  if (request.method !== "GET") return text(405, "Use GET");
  const ref = await verify<MusicRef>(cfg.secret, m[1], "mus", cfg.now);
  if (!ref || !INTERACTION_ID.test(ref.i)) return text(401, "This download link is invalid or expired. Call get_second_opinion again on the job, or create the piece again.");
  if (!cfg.geminiKey) return text(503, "GEMINI_API_KEY is not set on this server.");
  try {
    const { bytes, mime } = await fetchMusic(cfg.geminiKey, ref.i);
    const ext = mime === "audio/wav" ? "wav" : "mp3";
    return new Response(bytes as unknown as NonNullable<RequestInit["body"]>, {
      headers: { "content-type": mime, "content-length": String(bytes.length), "content-disposition": `attachment; filename="lyria-4.${ext}"`, "cache-control": "private, no-store" },
    });
  } catch (e) {
    if (e instanceof AudioError) return text(e.status, e.message);
    console.log(JSON.stringify({ evt: "music_download_error", name: (e as Error).name }));
    return text(502, "The piece could not be read from Google. Try again.");
  }
}
