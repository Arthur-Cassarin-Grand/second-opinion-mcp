// Tests for the audio review tools (src/audio.ts and their wiring in src/core.ts). No network: fetch is faked.
import { AudioError, callGeminiAudio, checkAudioUrl, DEFAULT_LISTEN_MODEL, fetchAudio, handleUpload, ingest, isPrivateIp, labelFromUrl, LISTEN_SYSTEM, MAX_AUDIO_BYTES, REF_TTL_MS, sign, sniffAudio, verify, type FileRef, type UploadLink } from "../src/audio";
import { listenTasks, registerTools, render, runTask, settingsFrom, summary, type JobParams, type TaskResult } from "../src/core";

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + JSON.stringify(extra)}`);
  if (!cond) failures++;
};
const fails = async (f: () => unknown): Promise<AudioError | undefined> => {
  try {
    await f();
    return undefined;
  } catch (e) {
    return e instanceof AudioError ? e : new AudioError(`not an AudioError: ${(e as Error).message}`, 0);
  }
};
console.log = ((orig) => (...a: unknown[]) => (typeof a[0] === "string" && a[0].startsWith('{"evt"') ? undefined : orig(...a)))(console.log);

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const bytes = (head: Uint8Array, size = 64) => {
  const b = new Uint8Array(size);
  b.set(head);
  return b;
};
const MP3 = bytes(ascii("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0021"), 2_000);
const MP3_FRAME = bytes(Uint8Array.from([0xff, 0xfb, 0x90, 0x64]));
const WAV = bytes(ascii("RIFF\u0024\u0000\u0000\u0000WAVEfmt "));
const HTML = bytes(ascii("<!DOCTYPE html><html><body>Link expired</body></html>"));
const stream = (b: Uint8Array, chunk = 500) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < b.length; i += chunk) c.enqueue(b.subarray(i, i + chunk));
      c.close();
    },
  });

// --- fake network -------------------------------------------------------------------
interface Call {
  url: string;
  host: string;
  method: string;
  headers: Headers;
  body: unknown;
}
const calls: Call[] = [];
const to = (host: string) => calls.filter((c) => c.host === host);
const GOOGLE = "generativelanguage.googleapis.com";
let dns: Record<string, string[]> = {};
let sites: Record<string, (u: URL) => Response> = {};
let uploaded: Uint8Array | undefined;
let uploadState = "ACTIVE";
let generate: (model: string, body: { contents: Array<{ parts: Array<Record<string, unknown>> }>; systemInstruction: unknown }) => Response = () => new Response("unset", { status: 500 });
const answer = (text: string, usage: Record<string, unknown>) => Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: usage, modelVersion: "test-version" });

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  calls.push({ url: u.toString(), host: u.hostname, method, headers, body: init?.body });
  if (u.hostname === "cloudflare-dns.com") {
    const type = u.searchParams.get("type");
    const ips = (dns[u.searchParams.get("name") ?? ""] ?? []).filter((ip) => ip.includes(":") === (type === "AAAA"));
    return Response.json({ Answer: ips.map((data) => ({ type: type === "A" ? 1 : 28, data })) });
  }
  if (u.hostname === GOOGLE) {
    if (u.pathname === "/upload/v1beta/files" && !u.searchParams.has("upload_id")) {
      if (headers.get("x-goog-api-key") !== "gk") return new Response("bad key", { status: 403 });
      return new Response("{}", { headers: { "x-goog-upload-url": `https://${GOOGLE}/upload/v1beta/files?upload_id=u1` } });
    }
    if (u.searchParams.has("upload_id")) {
      uploaded = new Uint8Array(await new Response(init?.body as never).arrayBuffer());
      return Response.json({ file: { name: "files/abc123", state: uploadState } });
    }
    const m = u.pathname.match(/^\/v1beta\/models\/([^:]+):generateContent$/);
    if (m?.[1] && headers.get("x-goog-api-key") === "gk") return generate(m[1], JSON.parse(String(init?.body)));
    if (method === "DELETE") return new Response("{}");
    return new Response("bad", { status: 400 });
  }
  return sites[u.hostname]?.(u) ?? new Response("unexpected host", { status: 500 });
}) as typeof fetch;

// --- what counts as audio ---
check("sniff: MP3 (ID3 tag and bare frame) and WAV recognised", sniffAudio(MP3) === "audio/mpeg" && sniffAudio(MP3_FRAME) === "audio/mpeg" && sniffAudio(WAV) === "audio/wav");
check("sniff: FLAC, OGG, AAC, AIFF, M4A recognised", sniffAudio(bytes(ascii("fLaC"))) === "audio/flac" && sniffAudio(bytes(ascii("OggS"))) === "audio/ogg" && sniffAudio(bytes(Uint8Array.from([0xff, 0xf1]))) === "audio/aac" && sniffAudio(bytes(ascii("FORM\u0000\u0000\u0000\u0000AIFF"))) === "audio/aiff" && sniffAudio(bytes(ascii("\u0000\u0000\u0000\u0020ftypM4A "))) === "audio/m4a" && sniffAudio(bytes(ascii("\u0000\u0000\u0000\u0020ftypisom"))) === "audio/m4a" && sniffAudio(bytes(ascii("\u0000\u0000\u0000\u0020ftypmp42"))) === "audio/m4a");
check("sniff: HTML, PNG, a QuickTime movie and a 4-byte body are not audio", sniffAudio(HTML) === undefined && sniffAudio(bytes(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))) === undefined && sniffAudio(bytes(ascii("\u0000\u0000\u0000\u0014ftypqt  "))) === undefined && sniffAudio(ascii("ID3x")) === undefined);

// --- signed tokens ---
const SECRET = "test-secret-0123456789abcdefghij";
const now = Date.UTC(2026, 11, 26);
const up = await sign(SECRET, { k: "up", exp: now + 60_000 });
const refPayload: FileRef = { k: "ref", exp: now + 60_000, f: "files/abc123", m: "audio/mpeg", b: 2000, n: "theme a.mp3" };
const ref = await sign(SECRET, refPayload);
check("token: round trip returns the payload", (await verify<UploadLink>(SECRET, up, "up", now))?.exp === now + 60_000 && (await verify<FileRef>(SECRET, ref, "ref", now))?.f === "files/abc123");
const forged = `${btoa(JSON.stringify({ ...refPayload, f: "files/other" })).replace(/=+$/, "")}.${ref.split(".")[1]}`;
check("token: altered payload, other secret and garbage are refused", !(await verify(SECRET, forged, "ref", now)) && !(await verify("another-secret-0123456789abcdef", ref, "ref", now)) && !(await verify(SECRET, "abc", "ref", now)) && !(await verify(SECRET, `${ref}.x`, "ref", now)));
check("token: expired is refused, and an upload link is not a file ref", !(await verify(SECRET, ref, "ref", now + 60_001)) && !(await verify(SECRET, up, "ref", now)) && !(await verify(SECRET, ref, "up", now)));

// --- links: public https hosts only ---
const SIGNED = "https://api.elevenlabs.io/v1/history/h1/theme%20a.mp3?sig=SECRETSIG";
check("url: a signed https link is accepted, its label has no query string", checkAudioUrl(SIGNED).hostname === "api.elevenlabs.io" && labelFromUrl(checkAudioUrl(SIGNED)) === "theme a.mp3");
check("url: an opaque last path segment (possibly the link's token) is never used as a label", labelFromUrl(new URL("https://cdn.example.com/share/eyJhbGciOiJIUzI1NiJ9.eyJmIjoiYSJ9.c2ln")) === "" && labelFromUrl(new URL("https://cdn.example.com/v1/history/abc123/audio?sig=x")) === "" && labelFromUrl(new URL("https://cdn.example.com/a/Chapitre%201.WAV")) === "Chapitre 1.WAV");
const refused = ["http://example.com/a.mp3", "https://127.0.0.1/a.mp3", "https://2130706433/a.mp3", "https://0x7f.1/a.mp3", "https://[::1]/a.mp3", "https://[fd00::1]/a.mp3", "https://localhost/a.mp3", "https://nas.local/a.mp3", "https://svc.internal/a.mp3", "https://intranet/a.mp3", "https://user:pw@example.com/a.mp3", "https://example.com:8443/a.mp3", "ftp://example.com/a.mp3", "file:///etc/passwd", "not a url"];
const passed: string[] = [];
for (const r of refused) if (!(await fails(() => checkAudioUrl(r)))) passed.push(r);
check("url: http, IP literals (dotted, decimal, hex, IPv6), internal names, credentials, ports are refused", passed.length === 0, passed);
check("url: a link to the server itself is refused", !!(await fails(() => checkAudioUrl("https://so.example.workers.dev/health", "so.example.workers.dev"))) && checkAudioUrl("https://so.example.workers.dev/a.mp3", "other.example.com").hostname === "so.example.workers.dev");
const priv = ["0.0.0.0", "10.0.0.1", "127.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::7f00:1", "::127.0.0.1", "2002:a00:5::", "64:ff9b::a00:5", "ff02::1", "2001:db8::1", "fec0::1"];
const pub = ["8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.0.1", "2606:4700::1111", "2a00:1450:4007:80e::200e", "2001:4860:4860::8888"];
check("ip: private, loopback, link-local and metadata ranges are internal; public ones are not", priv.every(isPrivateIp) && !pub.some(isPrivateIp), { wrongPriv: priv.filter((i) => !isPrivateIp(i)), wrongPub: pub.filter(isPrivateIp) });

// --- download ---
dns = { "cdn.example.com": ["93.184.216.34"], "rebind.example.com": ["93.184.216.34", "10.0.0.5"], "v6.example.com": ["fd00::5"], "hop.example.com": ["93.184.216.34"], "evil.example.com": ["93.184.216.34"], "big.example.com": ["93.184.216.34"], "gone.example.com": ["93.184.216.34"] };
sites = {
  "cdn.example.com": () => new Response(MP3, { headers: { "content-length": String(MP3.length) } }),
  "rebind.example.com": () => new Response(MP3),
  "v6.example.com": () => new Response(MP3),
  "hop.example.com": () => new Response(null, { status: 302, headers: { location: "https://cdn.example.com/final.mp3" } }),
  "evil.example.com": () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" } }),
  "big.example.com": () => new Response("x", { headers: { "content-length": String(MAX_AUDIO_BYTES + 1) } }),
  "gone.example.com": () => new Response("denied", { status: 403 }),
};
const dl = await fetchAudio("https://cdn.example.com/a.mp3?sig=SECRETSIG");
check("download: public host fetched once, length known", dl.length === MP3.length && dl.host === "cdn.example.com" && to("cdn.example.com").length === 1);
await dl.body.cancel();
const e1 = await fails(() => fetchAudio("https://rebind.example.com/a.mp3"));
const e2 = await fails(() => fetchAudio("https://v6.example.com/a.mp3"));
check("download: a name that resolves to an internal address is refused before any request to it", !!e1?.message.includes("internal address") && !!e2?.message.includes("internal address") && to("rebind.example.com").length === 0 && to("v6.example.com").length === 0, [e1?.message, e2?.message]);
const e3 = await fails(() => fetchAudio("https://nowhere.example.com/a.mp3"));
check("download: a name that does not resolve is refused, no request made", !!e3?.message.includes("does not resolve") && to("nowhere.example.com").length === 0, e3?.message);
const hop = await fetchAudio("https://hop.example.com/a.mp3");
check("download: a redirect to a public host is followed and checked again", hop.host === "cdn.example.com" && to("cloudflare-dns.com").filter((c) => c.url.includes("name=cdn.example.com")).length >= 2);
await hop.body.cancel();
const e4 = await fails(() => fetchAudio("https://evil.example.com/a.mp3"));
check("download: a redirect to the metadata address is refused, never requested", !!e4?.message.includes("not a public host name") && to("169.254.169.254").length === 0, e4?.message);
const e5 = await fails(() => fetchAudio("https://gone.example.com/a.mp3?sig=SECRETSIG"));
check("download: HTTP 403 is reported without the link's query string", !!e5?.message.includes("HTTP 403") && !!e5?.message.includes("expired") && !e5.message.includes("SECRETSIG"), e5?.message);
dns["gz.example.com"] = dns["loop.example.com"] = ["93.184.216.34"];
sites["gz.example.com"] = () => new Response(MP3, { headers: { "content-length": "10", "content-encoding": "gzip" } });
sites["loop.example.com"] = () => new Response(null, { status: 302, headers: { location: "https://so.example.workers.dev/health" } });
const gz = await fetchAudio("https://gz.example.com/a.mp3");
check("download: asks for an uncompressed body, and ignores the length of a compressed one", gz.length === undefined && to("gz.example.com")[0]?.headers.get("accept-encoding") === "identity" && to("cdn.example.com")[0]?.headers.get("accept-encoding") === "identity", gz.length);
await gz.body.cancel();
const e10 = await fails(() => fetchAudio("https://loop.example.com/a.mp3", "so.example.workers.dev"));
check("download: a redirect back to this server is refused, never requested", !!e10?.message.includes("this server") && to("so.example.workers.dev").length === 0, e10?.message);
const e6 = await fails(() => fetchAudio("https://big.example.com/a.wav"));
check("download: a file over 100 MB is refused from its announced size", e6?.status === 413 && !!e6.message.includes("too large"), e6?.message);

// --- upload to Google ---
calls.length = 0;
const file = await ingest("gk", stream(MP3), MP3.length, "theme a.mp3");
const startCall = to(GOOGLE)[0];
check("ingest: MP3 goes to the Files API with its real type and size", file.name === "files/abc123" && file.mime === "audio/mpeg" && file.bytes === MP3.length && startCall?.headers.get("X-Goog-Upload-Header-Content-Type") === "audio/mpeg" && startCall.headers.get("X-Goog-Upload-Header-Content-Length") === String(MP3.length), { file, n: to(GOOGLE).length });
check("ingest: every byte is forwarded, in order", uploaded?.length === MP3.length && uploaded.every((v, i) => v === MP3[i]));
check("ingest: the API key travels in a header, never in a URL", to(GOOGLE).length === 2 && to(GOOGLE).every((c) => !c.url.includes("gk") && !c.url.includes("key=")) && startCall?.headers.get("x-goog-api-key") === "gk");
calls.length = 0;
const e7 = await fails(() => ingest("gk", stream(HTML), HTML.length, "page.mp3"));
check("ingest: an HTML page named .mp3 is refused, nothing sent to Google", e7?.status === 415 && to(GOOGLE).length === 0, e7?.message);
const e8 = await fails(() => ingest("gk", stream(MP3), 100, "short.mp3"));
check("ingest: a body longer than announced is refused", e8?.status === 413 && !!e8.message.includes("longer than announced"), e8?.message);
calls.length = 0;
uploaded = undefined;
const unsized = await ingest("gk", stream(MP3, 7), undefined, "chunked.mp3");
check("ingest: a body of unknown length is buffered whole, then sent with its real size", unsized.bytes === MP3.length && (uploaded as Uint8Array | undefined)?.length === MP3.length && (uploaded as Uint8Array | undefined)?.[1999] === MP3[1999] && to(GOOGLE)[0]?.headers.get("X-Goog-Upload-Header-Content-Length") === String(MP3.length), unsized);
calls.length = 0;
uploadState = "FAILED";
const e11 = await fails(() => ingest("gk", stream(MP3), MP3.length, "broken.mp3"));
uploadState = "ACTIVE";
check("ingest: a file Google cannot process is deleted from Google, not left for 48 h", e11?.status === 502 && to(GOOGLE).filter((c) => c.method === "DELETE" && c.url.endsWith("/v1beta/files/abc123")).length === 1, { msg: e11?.message, calls: to(GOOGLE).map((c) => c.method) });
const e9 = await fails(() => ingest("gk", stream(MP3), MAX_AUDIO_BYTES + 1, "big.mp3"));
check("ingest: over 100 MB refused before reading", e9?.status === 413 && !!e9.message.includes("too large"), e9?.message);

// --- upload endpoint ---
const put = (token: string, body: Uint8Array, o: { name?: string; method?: string; length?: number } = {}) =>
  ({ url: `https://so.example.workers.dev/upload/${token}/${o.name ?? "theme%20a.mp3"}`, method: o.method ?? "PUT", headers: new Headers({ "content-length": String(o.length ?? body.length) }), body: stream(body) }) as unknown as Request;
calls.length = 0;
const okRes = await handleUpload(put(up, MP3), { secret: SECRET, geminiKey: "gk", now });
const okBody = (await okRes.json()) as { audio_ref: string; label: string; mime: string; bytes: number; expires_at: string };
const got = await verify<FileRef>(SECRET, okBody.audio_ref, "ref", now);
check("upload: a valid link stores the file and answers with a signed ref", okRes.status === 200 && got?.f === "files/abc123" && got.m === "audio/mpeg" && got.b === MP3.length && got.exp === now + REF_TTL_MS, okBody);
check("upload: the file name becomes the label; the answer holds no secret", okBody.label === "theme a.mp3" && got?.n === "theme a.mp3" && !JSON.stringify(okBody).includes(SECRET) && !JSON.stringify(okBody).includes("gk\""), okBody);
calls.length = 0;
const expired = await handleUpload(put(up, MP3), { secret: SECRET, geminiKey: "gk", now: now + 60_001 });
const garbage = await handleUpload(put("nope", MP3), { secret: SECRET, geminiKey: "gk", now });
const wrongKind = await handleUpload(put(ref, MP3), { secret: SECRET, geminiKey: "gk", now });
check("upload: expired link, garbage and a file ref used as a link are refused (401), nothing sent to Google", expired.status === 401 && garbage.status === 401 && wrongKind.status === 401 && to(GOOGLE).length === 0, [expired.status, garbage.status, wrongKind.status]);
const noKey = await handleUpload(put(up, MP3), { secret: SECRET, now });
const getRes = await handleUpload(put(up, MP3, { method: "GET" }), { secret: SECRET, geminiKey: "gk", now });
check("upload: no Gemini key is 503, GET is 405", noKey.status === 503 && getRes.status === 405 && to(GOOGLE).length === 0);
const tooBig = await handleUpload(put(up, MP3, { length: MAX_AUDIO_BYTES + 1 }), { secret: SECRET, geminiKey: "gk", now });
const notAudio = await handleUpload(put(up, HTML, { name: "x.mp3" }), { secret: SECRET, geminiKey: "gk", now });
check("upload: over 100 MB is 413, a non-audio body is 415 with a hint; nothing sent to Google", tooBig.status === 413 && notAudio.status === 415 && ((await notAudio.json()) as { error: string }).error.includes("curl -T") && to(GOOGLE).length === 0, [tooBig.status, notAudio.status]);

// --- the model call ---
const files = [
  { label: "theme A", name: "files/aaa", mime: "audio/mpeg", bytes: 10 },
  { label: "theme B", name: "files/bbb", mime: "audio/wav", bytes: 20 },
];
let seen: { model: string; parts: Array<Record<string, unknown>>; system: unknown } | undefined;
generate = (model, body) => {
  seen = { model, parts: body.contents[0]?.parts ?? [], system: body.systemInstruction };
  return answer("00:12 the strings come in late.", { promptTokenCount: 2_000, candidatesTokenCount: 500, thoughtsTokenCount: 500, promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1_920 }, { modality: "TEXT", tokenCount: 80 }] });
};
const neon = await callGeminiAudio({ key: "gk", model: "gemini-4-neon", system: LISTEN_SYSTEM, question: "Which theme fits a storm at sea?", files, timeoutMs: 5_000 });
const p = seen?.parts ?? [];
check("listen: each file is sent as file_data after its label, the question last", p.length === 5 && String(p[0]?.text).includes('"theme A"') && (p[1]?.file_data as { file_uri: string; mime_type: string }).file_uri === `https://${GOOGLE}/v1beta/files/aaa` && (p[3]?.file_data as { mime_type: string }).mime_type === "audio/wav" && String(p[4]?.text).includes("storm at sea"), p);
check("listen: the model asked is the one called and named", seen?.model === "gemini-4-neon" && neon.ok && neon.slug === "google/gemini-4-neon" && neon.route === "google" && neon.text.includes("00:12"), neon);
check("listen: cost at the Neon rate, audio counted as input; duration heard reported", Math.abs((neon.costUsd ?? 0) - (2_000 * 3 + 1_000 * 15) / 1e6) < 1e-9 && neon.costEstimated === true && (neon.servedBy ?? "").includes("heard 1 min 00 s"), { cost: neon.costUsd, servedBy: neon.servedBy });
const helium = await callGeminiAudio({ key: "gk", model: "gemini-helium", system: LISTEN_SYSTEM, question: "Which theme fits a storm at sea?", files, timeoutMs: 5_000 });
check("listen: Helium is priced at its own rate", seen?.model === "gemini-helium" && Math.abs((helium.costUsd ?? 0) - (2_000 * 1.5 + 1_000 * 7.5) / 1e6) < 1e-9, helium.costUsd);
check("listen: the system prompt asks for timestamps and warns about the mono downmix", LISTEN_SYSTEM.includes("MM:SS") && LISTEN_SYSTEM.includes("one channel") && JSON.stringify(seen?.system).includes("MM:SS"));
calls.length = 0;
const badId = await callGeminiAudio({ key: "gk", model: "gemini-x/../../files", system: "s", question: "q", files, timeoutMs: 5_000 });
check("listen: an id that is not a Gemini model id is refused without any request", !badId.ok && (badId.error ?? "").includes("not a Gemini model id") && calls.length === 0, badId.error);
generate = () => new Response('{"error":{"message":"model not found"}}', { status: 404 });
const missing = await callGeminiAudio({ key: "gk", model: "gemini-9-none", system: "s", question: "q", files, timeoutMs: 5_000 });
check("listen: a refused model is an error for that pass, no silent fallback", !missing.ok && (missing.error ?? "").startsWith("HTTP 404") && calls.filter((c) => c.url.includes(":generateContent")).length === 1, missing.error);

// --- tasks and tools ---
const lt = listenTasks("Is the narrator's voice warm enough?", ["gemini-4-neon", "gemini-helium", "gemini-4-neon"]);
check("tasks: one pass per distinct model, all in listen mode", lt.map((t) => t.id).join(",") === "listen-gemini-4-neon,listen-gemini-helium" && lt.every((t) => t.mode === "listen" && t.model === "gemini" && !t.search));
check("tasks: the default listening model is Neon", DEFAULT_LISTEN_MODEL === "gemini-4-neon" && listenTasks("q", [DEFAULT_LISTEN_MODEL])[0]?.modelId === "gemini-4-neon");

generate = (model) => answer(`heard by ${model} at 01:05`, { promptTokenCount: 100, candidatesTokenCount: 10 });
const gemOnly = settingsFrom({ GEMINI_API_KEY: "gk" });
const ran = await runTask({ ...gemOnly, timeoutMs: 5_000 }, { ...lt[1]!, audio: files });
check("runTask: a listen task calls Gemini with the audio, for the model of the task", ran.ok && ran.task === "listen-gemini-helium" && ran.mode === "listen" && ran.text === "heard by gemini-helium at 01:05" && ran.taskLabel === "gemini-helium — listen", ran);
const noKeyRun = await runTask({ ...settingsFrom({ OPENROUTER_API_KEY: "or" }), timeoutMs: 5_000 }, { ...lt[0]!, audio: files });
check("runTask: without a Gemini key the pass fails; OpenRouter is not used", !noKeyRun.ok && noKeyRun.route === "google" && to("openrouter.ai").length === 0, noKeyRun.error);

type Reg = { cfg: { description: string; inputSchema: { safeParse(v: unknown): { success: boolean; data?: unknown } } }; handler: (a: unknown, ctx: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
const reg = (settings: Parameters<typeof registerTools>[2], withHost: boolean) => {
  const tools: Record<string, Reg> = {};
  const started: JobParams[] = [];
  registerTools(
    { registerTool: (name: string, cfg: Reg["cfg"], handler: Reg["handler"]) => void (tools[name] = { cfg, handler }) } as never,
    { start: async (_id, params) => void started.push(params), state: async () => ({ status: "errored", error: "stub" }) },
    settings,
    withHost ? { origin: "https://so.example.workers.dev", secret: SECRET } : undefined,
  );
  return { tools, started };
};
const local = reg(() => gemOnly, false);
const worker = reg(() => gemOnly, true);
check("tools: the audio tools exist on the Worker only, the three others everywhere", !local.tools.listen_audio && !local.tools.prepare_audio_upload && !local.tools.create_music && !!local.tools.challenge && Object.keys(worker.tools).sort().join(",") === "challenge,create_music,get_second_opinion,listen_audio,prepare_audio_upload,second_opinion", Object.keys(worker.tools));

const prep = (await worker.tools.prepare_audio_upload!.handler({}, undefined)).content[0]?.text ?? "";
const linkToken = prep.match(/https:\/\/so\.example\.workers\.dev\/upload\/([^/"]+)\/"/)?.[1] ?? "";
check("prepare_audio_upload: a curl command on this server, with a link signed for 15 minutes", prep.includes('curl -sS -T "<path/to/file.mp3>" "https://so.example.workers.dev/upload/') && !!(await verify<UploadLink>(SECRET, linkToken, "up")) && !(await verify(SECRET, linkToken, "up", Date.now() + 16 * 60_000)), prep.slice(0, 300));
check("prepare_audio_upload: names the host to allow, never shows the secret", prep.includes("so.example.workers.dev") && !prep.includes(SECRET) && prep.includes("48 hours"));

const sch = worker.tools.listen_audio!.cfg.inputSchema;
const Q = "Which of these two themes fits a storm at sea?";
check("listen_audio schema: url or ref items, optional models", sch.safeParse({ question: Q, audio: [{ url: SIGNED }] }).success && sch.safeParse({ question: Q, audio: [{ ref, label: "theme A" }], models: ["gemini-helium", "gemini-4-carbon"] }).success);
check("listen_audio schema: no question, no file, 6 files, 4 models, a non-Gemini model, unknown keys are refused", !sch.safeParse({ audio: [{ url: SIGNED }] }).success && !sch.safeParse({ question: Q, audio: [] }).success && !sch.safeParse({ question: Q, audio: Array(6).fill({ url: SIGNED }) }).success && !sch.safeParse({ question: Q, audio: [{ url: SIGNED }], models: ["gemini-4-neon", "gemini-helium", "gemini-4-carbon", "gemini-4-hydrogen"] }).success && !sch.safeParse({ question: Q, audio: [{ url: SIGNED }], models: ["gpt-6.2-astra"] }).success && !sch.safeParse({ question: Q, audio: [{ url: SIGNED, path: "/etc/passwd" }] }).success);

const freshRef = await sign(SECRET, { ...refPayload, exp: Date.now() + 60_000 });
await worker.tools.listen_audio!.handler({ question: Q, audio: [{ url: SIGNED }, { ref: freshRef, label: "theme B" }] }, undefined);
const job = worker.started[0];
check("listen_audio: starts one job, Neon by default, without an OpenRouter key", worker.started.length === 1 && job?.tasks.length === 1 && job.tasks[0]?.modelId === "gemini-4-neon" && job.tasks[0].user === Q);
check("listen_audio: the job knows this server's host name, to refuse redirects back to it", job?.ownHost === "so.example.workers.dev");
check("listen_audio: a link stays a link to download, a ref becomes its Google file", job?.audio?.[0]?.url === SIGNED && job.audio[0].file === undefined && job.audio[1]?.file?.name === "files/abc123" && job.audio[1].label === "theme B" && job.audio[1].url === undefined, job?.audio);
check("listen_audio: the job header lists the files without the link's signature", !!job?.brief.includes("1. theme a.mp3 (link on api.elevenlabs.io)") && !!job.brief.includes("2. theme B (uploaded file, audio/mpeg") && !job.brief.includes("SECRETSIG"), job?.brief);
await worker.tools.listen_audio!.handler({ question: Q, audio: [{ ref: freshRef }], models: ["gemini-4-neon", "gemini-helium", "gemini-4-carbon"] }, undefined);
check("listen_audio: three models asked, three passes on the same files", worker.started[1]?.tasks.map((t) => t.modelId).join(",") === "gemini-4-neon,gemini-helium,gemini-4-carbon" && worker.started[1].audio?.[0]?.label === "theme a.mp3");

const before = worker.started.length;
const bad = async (audio: unknown[]) => (await worker.tools.listen_audio!.handler({ question: Q, audio }, undefined)) as { isError?: boolean; content: Array<{ text: string }> };
const both = await bad([{ url: SIGNED, ref: freshRef }]);
const neither = await bad([{ label: "x" }]);
const internal = await bad([{ url: "https://169.254.169.254/latest/meta-data/" }]);
const self = await bad([{ url: "https://so.example.workers.dev/health" }]);
const oldRef = await bad([{ ref }]);
const fakeRef = await bad([{ ref: forged }]);
check("listen_audio: url and ref together, or neither, is an error", both.isError === true && neither.isError === true && both.content[0]!.text.includes("audio[0]"));
check("listen_audio: an internal address or this server itself is refused", internal.isError === true && internal.content[0]!.text.includes("not a public host name") && self.isError === true && self.content[0]!.text.includes("this server"), [internal.content[0]?.text, self.content[0]?.text]);
check("listen_audio: an expired or forged ref is refused", oldRef.isError === true && fakeRef.isError === true && oldRef.content[0]!.text.includes("expired"));
check("listen_audio: none of these refusals started a job", worker.started.length === before, worker.started.length - before);
const keyless = reg(() => settingsFrom({ OPENROUTER_API_KEY: "or" }), true);
const k1 = await keyless.tools.listen_audio!.handler({ question: Q, audio: [{ url: SIGNED }] }, undefined);
const k2 = await keyless.tools.prepare_audio_upload!.handler({}, undefined);
check("audio tools: without GEMINI_API_KEY both say so and start nothing", k1.isError === true && k2.isError === true && k1.content[0]!.text.includes("GEMINI_API_KEY") && keyless.started.length === 0);

const gemOff = reg(() => settingsFrom({ GEMINI_API_KEY: "gk", ENABLE_GEMINI: "false" }), true);
const o1 = await gemOff.tools.listen_audio!.handler({ question: Q, audio: [{ url: SIGNED }] }, undefined);
const o2 = await gemOff.tools.prepare_audio_upload!.handler({}, undefined);
check("audio tools: Gemini switched off in the settings wins, nothing starts", o1.isError === true && o2.isError === true && o1.content[0]!.text.includes("switched off") && gemOff.started.length === 0, o1.content[0]?.text);
const heOff = reg(() => settingsFrom({ GEMINI_API_KEY: "gk", ENABLE_HELIUM: "false" }), true);
const h1 = await heOff.tools.listen_audio!.handler({ question: Q, audio: [{ url: SIGNED }], models: ["gemini-4-neon", "gemini-helium"] }, undefined);
const h2 = await heOff.tools.listen_audio!.handler({ question: Q, audio: [{ url: SIGNED }] }, undefined);
check("audio tools: Helium switched off refuses Helium only; Neon still runs", h1.isError === true && h1.content[0]!.text.includes("Helium") && heOff.started.length === 1 && heOff.started[0]?.tasks[0]?.modelId === "gemini-4-neon", [h1.content[0]?.text, heOff.started.length, h2.isError]);

// --- output ---
const res: TaskResult[] = [{ ...neon, task: "listen-gemini-4-neon", taskLabel: "gemini-4-neon — listen", mode: "listen" }];
const out = render("so-x", { brief: job?.brief ?? "", results: res });
check("output: a listen job shows the question and files, the answer, and no search warning", out.includes("## Question and files sent") && out.includes("00:12 the strings come in late.") && !out.includes("No search was performed") && !out.includes("Search proof") && !out.includes("no sources returned"), out);
const sum = summary("so-x", res);
check("output: the summary gives the pass, the route and the cost", sum.includes("| listen-gemini-4-neon | google | ok |") && sum.includes("~0.021 $"), sum);

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
