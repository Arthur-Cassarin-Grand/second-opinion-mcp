// Tests for the music creation tool (src/music.ts and its wiring in src/core.ts). No network: fetch is faked, nothing is billed.
import { sign, verify, type FileRef, type MusicRef } from "../src/audio";
import { awaitJob, registerTools, runTask, settingsFrom, type JobOutput, type JobParams, type JobState } from "../src/core";
import { callLyria, handleMusicDownload, LYRIA_PRICE_USD } from "../src/music";

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + JSON.stringify(extra)}`);
  if (!cond) failures++;
};
console.log = ((orig) => (...a: unknown[]) => (typeof a[0] === "string" && a[0].startsWith('{"evt"') ? undefined : orig(...a)))(console.log);

const GOOGLE = "generativelanguage.googleapis.com";
const SECRET = "test-secret-0123456789abcdefghij";
const SONG = Uint8Array.from({ length: 3_000 }, (_, i) => (i * 7) % 256);
const SONG_B64 = btoa(String.fromCharCode(...SONG));
const interaction = (id: string) => ({ id, status: "completed", steps: [{ type: "user_input", content: [{ type: "text", text: "x" }] }, { type: "model_output", content: [{ type: "text", text: "[Intro 0:00] solo cello" }, { type: "audio", mime_type: "audio/mpeg", data: SONG_B64 }] }] });

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}
const calls: Call[] = [];
let post: () => Response = () => Response.json(interaction("int_abc-1"));
let get: (id: string) => Response = (id) => Response.json(interaction(id));
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  calls.push({ url: u.toString(), method, headers, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
  if (u.hostname !== GOOGLE || headers.get("x-goog-api-key") !== "gk") return new Response("unexpected", { status: 500 });
  if (u.pathname === "/v1beta/interactions" && method === "POST") return post();
  const m = u.pathname.match(/^\/v1beta\/interactions\/([^/]+)$/);
  if (m?.[1] && method === "GET") return get(m[1]);
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;

// --- the Lyria call ---
const made = await callLyria({ key: "gk", prompt: "A 60-second nocturne for solo cello, slow, D minor.\n\nInstrumental only, no vocals." });
const c0 = calls[0];
check("create: one request to the interactions API, model lyria-4, the prompt as plain text", calls.length === 1 && c0?.url === `https://${GOOGLE}/v1beta/interactions` && c0.body?.model === "lyria-4" && typeof c0.body.input === "string" && c0.headers.get("Api-Revision") === "2026-05-20", c0);
check("create: the key travels in a header, never in the URL", c0?.headers.get("x-goog-api-key") === "gk" && !c0.url.includes("gk") && !c0.url.includes("key="));
check("create: the result names the piece, its size and the flat price", made.ok && made.music?.id === "int_abc-1" && made.music.mime === "audio/mpeg" && made.music.bytes === SONG.length && made.costUsd === LYRIA_PRICE_USD && !made.costEstimated && made.text.includes("solo cello"), made);

calls.length = 0;
const wavRef = { label: "sketch.wav", name: "files/ref1", mime: "audio/wav", bytes: 10 };
await callLyria({ key: "gk", prompt: "Arrange this sketch for a string quartet.", reference: wavRef });
const input = calls[0]?.body?.input as Array<{ type: string; uri?: string; mime_type?: string; text?: string }>;
check("reference: sent as an audio block pointing to the file held by Google", Array.isArray(input) && input[0]?.type === "text" && input[1]?.type === "audio" && input[1].uri === `https://${GOOGLE}/v1beta/files/ref1` && input[1].mime_type === "audio/wav", input);
calls.length = 0;
const flac = await callLyria({ key: "gk", prompt: "Arrange this sketch.", reference: { ...wavRef, mime: "audio/flac" } });
check("reference: a format other than WAV or MP3 is refused before any request (nothing billed)", !flac.ok && (flac.error ?? "").includes("WAV or MP3") && calls.length === 0 && flac.costUsd === undefined, flac.error);

calls.length = 0;
const edit = await callLyria({ key: "gk", prompt: "Between 0:20 and 0:35, replace the cello with a clarinet.", previousId: "int_abc-1" });
check("retouch: the earlier piece is named by previous_interaction_id, and billed like a creation", edit.ok && calls[0]?.body?.previous_interaction_id === "int_abc-1" && typeof calls[0].body.input === "string" && edit.costUsd === LYRIA_PRICE_USD);
calls.length = 0;
const badPrev = await callLyria({ key: "gk", prompt: "Extend the ending by 20 seconds.", previousId: "../files/x" });
check("retouch: a malformed piece id is refused before any request", !badPrev.ok && calls.length === 0, badPrev.error);

post = () => Response.json({ error: { code: "prohibited_content", message: "vocals detected" } }, { status: 400 });
const voice = await callLyria({ key: "gk", prompt: "Arrange this sketch.", reference: wavRef });
check("a reference with a voice: Google's refusal is explained, no cost reported", !voice.ok && (voice.error ?? "").includes("purely instrumental") && voice.costUsd === undefined && voice.music === undefined, voice.error);
post = () => Response.json({ id: "int_x", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "plan only" }] }] });
const noAudio = await callLyria({ key: "gk", prompt: "A 60-second nocturne." });
check("an answer without audio is an error, not an empty piece", !noAudio.ok && (noAudio.error ?? "").includes("no audio") && noAudio.music === undefined, noAudio.error);
post = () => Response.json(interaction("int_abc-1"));

// --- download link ---
const now = Date.UTC(2026, 11, 26);
const mus = await sign(SECRET, { k: "mus", exp: now + 60_000, i: "int_abc-1" });
const req = (token: string, method = "GET") => ({ url: `https://so.example.workers.dev/music/${token}/lyria-4.mp3`, method, headers: new Headers() }) as unknown as Request;
calls.length = 0;
const dl = await handleMusicDownload(req(mus), { secret: SECRET, geminiKey: "gk", now });
const got = new Uint8Array(await dl.arrayBuffer());
check("download: a signed link relays the piece read back from Google, byte for byte", dl.status === 200 && got.length === SONG.length && got.every((v, i) => v === SONG[i]) && calls[0]?.url === `https://${GOOGLE}/v1beta/interactions/int_abc-1` && calls[0].method === "GET", { status: dl.status, n: got.length });
check("download: served as an MP3 attachment, not cached", dl.headers.get("content-type") === "audio/mpeg" && (dl.headers.get("content-disposition") ?? "").includes('filename="lyria-4.mp3"') && (dl.headers.get("cache-control") ?? "").includes("no-store"));
calls.length = 0;
const upLink = await sign(SECRET, { k: "up", exp: now + 60_000 });
const d1 = await handleMusicDownload(req(mus), { secret: SECRET, geminiKey: "gk", now: now + 60_001 });
const d2 = await handleMusicDownload(req(upLink), { secret: SECRET, geminiKey: "gk", now });
const d3 = await handleMusicDownload(req("garbage"), { secret: SECRET, geminiKey: "gk", now });
const d4 = await handleMusicDownload(req(mus, "POST"), { secret: SECRET, geminiKey: "gk", now });
check("download: expired link, an upload link, garbage are 401; POST is 405; Google is never asked", d1.status === 401 && d2.status === 401 && d3.status === 401 && d4.status === 405 && calls.length === 0, [d1.status, d2.status, d3.status, d4.status]);
get = () => new Response("{}", { status: 404 });
const gone = await handleMusicDownload(req(mus), { secret: SECRET, geminiKey: "gk", now });
const keyless = await handleMusicDownload(req(mus), { secret: SECRET, now });
check("download: a piece Google no longer has is 404; no Gemini key is 503", gone.status === 404 && keyless.status === 503, [gone.status, keyless.status]);
get = (id) => Response.json(interaction(id));

// --- the tool ---
type Reg = { cfg: { description: string; inputSchema: { safeParse(v: unknown): { success: boolean } } }; handler: (a: unknown, ctx: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
const reg = (env: Record<string, string>, withHost = true, state: () => JobState = () => ({ status: "errored", error: "stub" })) => {
  const tools: Record<string, Reg> = {};
  const started: JobParams[] = [];
  registerTools(
    { registerTool: (name: string, cfg: Reg["cfg"], handler: Reg["handler"]) => void (tools[name] = { cfg, handler }) } as never,
    { start: async (_id, p) => void started.push(p), state: async () => state() },
    () => settingsFrom(env),
    withHost ? { origin: "https://so.example.workers.dev", secret: SECRET } : undefined,
  );
  return { tools, started };
};
const w = reg({ GEMINI_API_KEY: "gk" });
const tool = w.tools.create_music!;
check("create_music exists on the Worker only, and its description says it is paid", !!tool && !reg({ GEMINI_API_KEY: "gk" }, false).tools.create_music && tool.cfg.description.startsWith("PAID") && tool.cfg.description.includes("$0.10") && tool.cfg.description.includes("retouch"), tool?.cfg.description.slice(0, 120));
const P = "A 60-second nocturne for solo cello, slow, in D minor.";
const sch = tool.cfg.inputSchema;
check("schema: a prompt is enough; unknown keys in reference and an empty prompt are refused", sch.safeParse({ prompt: P }).success && sch.safeParse({ prompt: P, instrumental: false, reference: { url: "https://cdn.example.com/a.mp3" } }).success && !sch.safeParse({ prompt: "" }).success && !sch.safeParse({ prompt: P, reference: { path: "/etc/passwd" } }).success);

check("schema: an empty edit_of or an empty reference field is refused, not read as absent", !sch.safeParse({ prompt: P, edit_of: "" }).success && !sch.safeParse({ prompt: P, reference: { url: "" } }).success && !sch.safeParse({ prompt: P, reference: { ref: "" } }).success);
const emptyEdit = await tool.handler({ prompt: "Between 0:40 and 0:55, replace the synth with a cello.", edit_of: "" }, undefined);
check("create_music: even past the schema, an empty edit_of never becomes a new paid piece", emptyEdit.isError === true && emptyEdit.content[0]!.text.includes("Nothing was billed") && w.started.length === 0, emptyEdit.content[0]?.text);
const lost = { start: async () => {}, state: async (): Promise<JobState> => ({ status: "unknown" }) };
const jid = `so-${crypto.randomUUID()}`;
const starting = await awaitJob(lost, jid, undefined, undefined, 2_500, undefined, true);
const later = await awaitJob(lost, jid, undefined, undefined, 2_500);
check("a job just started whose status cannot be read yet is reported as running with its job_id, never as lost", !starting.isError && starting.content[0]!.text.includes(`job_id="${jid}"`) && starting.content[0]!.text.includes("Do NOT start a new job") && later.isError === true, starting.content[0]?.text);
await tool.handler({ prompt: P }, undefined);
await tool.handler({ prompt: P, instrumental: false }, undefined);
const t0 = w.started[0]?.tasks[0];
check("create_music: one job, one Lyria pass, instrumental by default", w.started.length === 2 && w.started[0]?.tasks.length === 1 && t0?.mode === "music" && t0.id === "music-lyria-4" && t0.user === `${P}\n\nInstrumental only, no vocals.` && t0.previousId === undefined, t0);
check("create_music: instrumental=false leaves the prompt as written", w.started[1]?.tasks[0]?.user === P);

const fresh = await sign(SECRET, { k: "mus", exp: Date.now() + 60_000, i: "int_abc-1" });
await tool.handler({ prompt: "Extend the ending by 20 seconds with a slow fade.", edit_of: fresh }, undefined);
const t2 = w.started[2]?.tasks[0];
check("create_music: edit_of turns into a retouch of that piece, prompt untouched", t2?.previousId === "int_abc-1" && t2.user === "Extend the ending by 20 seconds with a slow fade." && t2.label.includes("retouch") && !!w.started[2]?.brief.includes("Retouch"), t2);

const mp3Ref = await sign(SECRET, { k: "ref", exp: Date.now() + 60_000, f: "files/ref1", m: "audio/mpeg", b: 2000, n: "theme.mp3" } satisfies FileRef);
const flacRef = await sign(SECRET, { k: "ref", exp: Date.now() + 60_000, f: "files/ref2", m: "audio/flac", b: 2000, n: "theme.flac" } satisfies FileRef);
await tool.handler({ prompt: P, reference: { ref: mp3Ref } }, undefined);
await tool.handler({ prompt: P, reference: { url: "https://cdn.example.com/sketch.wav?sig=SECRETSIG" } }, undefined);
check("create_music: a reference by ref becomes its Google file, by url stays a link to download", w.started[3]?.audio?.[0]?.file?.name === "files/ref1" && w.started[4]?.audio?.[0]?.url === "https://cdn.example.com/sketch.wav?sig=SECRETSIG" && w.started[4].ownHost === "so.example.workers.dev" && !w.started[4].brief.includes("SECRETSIG"), w.started[4]);

const before = w.started.length;
const bad = async (a: Record<string, unknown>) => tool.handler({ prompt: P, ...a }, undefined);
const b1 = await bad({ edit_of: fresh, reference: { ref: mp3Ref } });
const b2 = await bad({ edit_of: mus }); // expired long ago
const b3 = await bad({ edit_of: mp3Ref }); // a file ref is not a piece
const b4 = await bad({ reference: { ref: flacRef } });
const b5 = await bad({ reference: { url: "https://10.0.0.5/a.mp3" } });
const b6 = await bad({ reference: {} });
check("create_music: edit_of with reference, expired or wrong-kind music_ref, FLAC reference, internal link, empty reference are refused", [b1, b2, b3, b4, b5, b6].every((r) => r.isError === true) && b4.content[0]!.text.includes("WAV or MP3") && b5.content[0]!.text.includes("not a public host name"), [b1, b2, b3, b4, b5, b6].map((r) => r.content[0]?.text.slice(0, 60)));
check("create_music: none of these refusals started a job, so none can be billed", w.started.length === before && calls.filter((c) => c.method === "POST").length === 0);
const off = reg({ GEMINI_API_KEY: "gk", ENABLE_GEMINI: "false" });
const noKey = reg({ OPENROUTER_API_KEY: "or" });
const o1 = await off.tools.create_music!.handler({ prompt: P }, undefined);
const o2 = await noKey.tools.create_music!.handler({ prompt: P }, undefined);
check("create_music: Gemini switched off, or no Google key, starts nothing", o1.isError === true && o2.isError === true && off.started.length === 0 && noKey.started.length === 0 && o2.content[0]!.text.includes("GEMINI_API_KEY"));

// --- reviewing a piece with listen_audio ---
const la = w.tools.listen_audio!;
const nBefore = w.started.length;
await la.handler({ question: "Does this piece fit a calm night scene?", audio: [{ music_ref: fresh, label: "night cue" }] }, undefined);
const lj = w.started[nBefore];
check("listen_audio takes a music_ref: the job carries the piece to copy, and the header names it", lj?.audio?.[0]?.musicId === "int_abc-1" && lj.audio[0].label === "night cue" && lj.audio[0].url === undefined && lj.brief.includes("1. night cue (piece created by Lyria)") && !lj.brief.includes("int_abc-1"), lj?.audio);
const lb1 = await la.handler({ question: "Does this piece fit?", audio: [{ music_ref: mus }] }, undefined);
const lb2 = await la.handler({ question: "Does this piece fit?", audio: [{ music_ref: fresh, url: "https://cdn.example.com/a.mp3" }] }, undefined);
check("listen_audio: an expired music_ref, or music_ref together with url, is refused and starts nothing", lb1.isError === true && lb2.isError === true && lb1.content[0]!.text.includes("music_ref") && w.started.length === nBefore + 1);
check("create_music's description sends the caller to music_ref, not to the download link", tool.cfg.description.includes("pass its music_ref to listen_audio") && la.cfg.inputSchema.safeParse({ question: "Does this piece fit?", audio: [{ music_ref: fresh }] }).success);

// --- the task and the collected result ---
calls.length = 0;
const ran = await runTask({ ...settingsFrom({ GEMINI_API_KEY: "gk" }), timeoutMs: 5_000 }, { ...t0!, audio: [wavRef] });
check("runTask: a music task calls Lyria once, with the reference of the job", ran.ok && ran.mode === "music" && ran.music?.id === "int_abc-1" && calls.length === 1 && Array.isArray(calls[0]?.body?.input), ran);
const output: JobOutput = { brief: `${P}\n\nInstrumental only, no vocals.`, results: [ran] };
const done = reg({ GEMINI_API_KEY: "gk" }, true, () => ({ status: "complete", output }));
const text = (await done.tools.get_second_opinion!.handler({ job_id: `so-${crypto.randomUUID()}` }, undefined)).content[0]?.text ?? "";
const token = text.match(/https:\/\/so\.example\.workers\.dev\/music\/([^/\s]+)\/lyria-4\.mp3/)?.[1] ?? "";
const payload = await verify<MusicRef>(SECRET, token, "mus");
check("result: a download link on this server, signed for this piece, valid 7 days", payload?.i === "int_abc-1" && !!(await verify(SECRET, token, "mus", Date.now() + 6 * 24 * 3600_000)) && !(await verify(SECRET, token, "mus", Date.now() + 8 * 24 * 3600_000)), text.slice(0, 500));
check("result: the same token is given as music_ref, with the song plan and the exact cost", text.includes(`\`${token}\``) && text.includes("solo cello") && text.includes("| music-lyria-4 | google | ok |") && text.includes("| 0.100 $ |") && text.includes("total 0.100 $") && !text.includes("~0.100"), text.slice(0, 400));
check("result: shown as a music request, with no search warning and no secret", text.includes("## Music request sent") && !text.includes("No search was performed") && !text.includes(SECRET) && !text.includes("int_abc-1"), text.slice(0, 300));
const failed: JobOutput = { brief: P, results: [{ ...voice, task: "music-lyria-4", taskLabel: "Lyria 4 — music", mode: "music" }] };
const ftext = await reg({ GEMINI_API_KEY: "gk" }, true, () => ({ status: "complete", output: failed })).tools.get_second_opinion!.handler({ job_id: `so-${crypto.randomUUID()}` }, undefined);
check("result: a refused piece gives an error and no download link", ftext.isError === true && ftext.content[0]!.text.includes("purely instrumental") && !ftext.content[0]!.text.includes("/music/"));

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
