// End-to-end check of the audio tools in the real Workers runtime (workerd, through Miniflare):
// MCP call -> signed upload link -> streamed upload -> Workflow -> answer. Google, DNS and the audio host are faked.
import { build } from "esbuild";
import { Miniflare, Response as MfResponse } from "miniflare";

let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + JSON.stringify(extra)}`);
  if (!cond) failures++;
};

const TOKEN = "smoke-token-0123456789abcdefghijkl";
const GOOGLE = "generativelanguage.googleapis.com";
const mp3 = (size) => {
  const b = new Uint8Array(size);
  b.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0x21]); // "ID3"
  for (let i = 10; i < size; i++) b[i] = i % 251;
  return b;
};
const LOCAL = mp3(3 * 1024 * 1024);
const REMOTE = mp3(400_000);
const UNSIZED = mp3(30 * 1024 * 1024);

const seen = { uploads: [], generate: [], deleted: [], hosts: new Set(), lyria: [], lyriaGets: 0 };
const SONG = mp3(200_000);
const lyriaAnswer = (id) => ({ id, status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "[Intro 0:00] rain and low strings" }, { type: "audio", mime_type: "audio/mpeg", data: Buffer.from(SONG).toString("base64") }] }] });
let n = 0;
async function outbound(request) {
  const u = new URL(request.url);
  seen.hosts.add(u.hostname);
  if (u.hostname === "cloudflare-dns.com") {
    const ips = { "cdn.example.com": ["93.184.216.34"], "chunked.example.com": ["93.184.216.34"], "inside.example.com": ["10.0.0.7"] }[u.searchParams.get("name")] ?? [];
    return MfResponse.json({ Answer: u.searchParams.get("type") === "A" ? ips.map((data) => ({ type: 1, data })) : [] });
  }
  if (u.hostname === "chunked.example.com") {
    // No Content-Length: the Worker has to buffer the file before the upload.
    let sent = 0;
    const body = new ReadableStream({
      pull(c) {
        if (sent >= UNSIZED.length) return c.close();
        c.enqueue(UNSIZED.subarray(sent, (sent += 64 * 1024)));
      },
    });
    return new MfResponse(body);
  }
  if (u.hostname === "cdn.example.com") return new MfResponse(REMOTE, { headers: { "content-length": String(REMOTE.length) } });
  if (u.hostname === GOOGLE) {
    if (u.pathname === "/upload/v1beta/files" && !u.searchParams.has("upload_id")) {
      if (request.headers.get("x-goog-api-key") !== "gk") return new MfResponse("bad key", { status: 403 });
      const id = ++n;
      seen.uploads[id] = { announced: Number(request.headers.get("x-goog-upload-header-content-length")), type: request.headers.get("x-goog-upload-header-content-type") };
      return new MfResponse("{}", { headers: { "x-goog-upload-url": `https://${GOOGLE}/upload/v1beta/files?upload_id=${id}` } });
    }
    if (u.searchParams.has("upload_id")) {
      const id = Number(u.searchParams.get("upload_id"));
      const body = new Uint8Array(await request.arrayBuffer());
      Object.assign(seen.uploads[id], { received: body.length, contentLength: request.headers.get("content-length"), first: body[0], last: body[body.length - 1] });
      return MfResponse.json({ file: { name: `files/smoke${id}`, state: "ACTIVE" } });
    }
    const m = u.pathname.match(/^\/v1beta\/models\/([^:]+):generateContent$/);
    if (m && request.method === "POST") {
      const body = await request.json();
      const uris = body.contents[0].parts.filter((p) => p.file_data).map((p) => p.file_data.file_uri.split("/v1beta/")[1]);
      seen.generate.push({ model: m[1], uris });
      return MfResponse.json({ candidates: [{ content: { parts: [{ text: `${m[1]}: at 00:42 the rain covers the voice.` }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4000, candidatesTokenCount: 200, promptTokensDetails: [{ modality: "AUDIO", tokenCount: 3840 }] } });
    }
    if (u.pathname === "/v1beta/interactions" && request.method === "POST") {
      const body = await request.json();
      seen.lyria.push(body);
      return MfResponse.json(lyriaAnswer(`int_smoke${seen.lyria.length}`));
    }
    const im = u.pathname.match(/^\/v1beta\/interactions\/([^/]+)$/);
    if (im && request.method === "GET") {
      seen.lyriaGets++;
      return MfResponse.json(lyriaAnswer(im[1]));
    }
    if (request.method === "DELETE") {
      seen.deleted.push(u.pathname.split("/v1beta/")[1]);
      return new MfResponse("{}");
    }
  }
  return new MfResponse("unexpected", { status: 500 });
}

const bundle = await build({ entryPoints: ["src/index.ts"], bundle: true, format: "esm", write: false, external: ["cloudflare:*", "node:*"], loader: { ".md": "text" }, logLevel: "warning", conditions: ["workerd", "worker", "browser"] });
// Miniflare 5 worker config (shape read from node_modules/miniflare/dist/src/index.d.ts).
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "second-opinion-mcp",
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "index.mjs", modulesRoot: "/", modules: { "index.mjs": { type: "esm", contents: bundle.outputFiles[0].text } } },
        env: {
          MCP_TOKEN: { type: "text", value: TOKEN },
          GEMINI_API_KEY: { type: "text", value: "gk" },
          MODEL_TIMEOUT_MS: { type: "text", value: "20000" },
          JOBS: { type: "workflow", name: "second-opinion-jobs", worker: "second-opinion-mcp", exportName: "OpinionJob" },
        },
        exports: { OpinionJob: { type: "workflow", name: "second-opinion-jobs" } },
      },
      dev: { outboundService: { type: "fetcher", handler: outbound } },
    },
  ],
});

// Plain fetch to "localhost": the MCP handler refuses other Host values on a local address (DNS rebinding guard).
const ready = await mf.ready;
const BASE = `http://localhost:${ready.port}`;
let session;
let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(session ? { "Mcp-Session-Id": session } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  session = res.headers.get("mcp-session-id") ?? session;
  const text = await res.text();
  const line = text.split("\n").reverse().find((l) => l.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : text);
}
const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;

try {
  const health = await (await fetch(`${BASE}/health`)).text();
  check("health answers with the version", /^ok second-opinion \d+\.\d+\.\d+ /.test(health), health);

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  const tools = (await rpc("tools/list", {})).result?.tools?.map((t) => t.name).sort() ?? [];
  check("the Worker lists the three audio tools next to the three others", tools.join(",") === "challenge,create_music,get_second_opinion,listen_audio,prepare_audio_upload,second_opinion", tools);

  const noAuth = await fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
  const badLink = await fetch(`${BASE}/upload/not-a-token/a.mp3`, { method: "PUT", body: LOCAL });
  check("/mcp still needs its token, and /upload refuses an unsigned link", noAuth.status === 401 && badLink.status === 401 && n === 0, [noAuth.status, badLink.status]);

  const prep = (await call("prepare_audio_upload", {})).content[0].text;
  const link = prep.match(/"(https?:\/\/[^"]+\/upload\/[^"]+\/)"/)?.[1];
  check("prepare_audio_upload gives a link on this server", !!link && new URL(link).origin === BASE && !prep.includes(TOKEN), prep.slice(0, 200));

  const upRes = await fetch(`${link}pluie%20A.mp3`, { method: "PUT", body: LOCAL });
  const up = await upRes.json();
  const u1 = seen.uploads[1] ?? {};
  check("a 3 MB MP3 is streamed to Google with its exact length", upRes.status === 200 && u1.received === LOCAL.length && u1.announced === LOCAL.length && u1.contentLength === String(LOCAL.length) && u1.type === "audio/mpeg" && u1.first === 0x49 && u1.last === LOCAL[LOCAL.length - 1], { status: upRes.status, up, u1 });
  check("the upload answers with a ref and a label, not with the Google file name", typeof up.audio_ref === "string" && up.label === "pluie A.mp3" && up.bytes === LOCAL.length && !JSON.stringify(up).includes("files/smoke"), up);

  const html = await fetch(`${link}x.mp3`, { method: "PUT", body: "<!DOCTYPE html><html><body>not audio at all</body></html>" });
  check("a non-audio body is refused (415) and never reaches Google", html.status === 415 && n === 1, html.status);

  const args = { question: "Laquelle des deux pluies couvre le moins la voix du narrateur ?", audio: [{ ref: up.audio_ref }, { url: "https://cdn.example.com/pluie-b.mp3?sig=SECRETSIG", label: "pluie B" }], models: ["gemini-4-neon", "gemini-helium"] };
  let r = await call("listen_audio", args);
  let text = r.content[0].text;
  const jobId = text.match(/so-[a-f0-9-]{36}/)?.[0];
  for (let i = 0; i < 10 && /still running/.test(text); i++) {
    r = await call("get_second_opinion", { job_id: jobId });
    text = r.content[0].text;
  }
  check("listen_audio returns a job that completes, one pass per model", !r.isError && !!jobId && text.includes("| listen-gemini-4-neon | google | ok |") && text.includes("| listen-gemini-helium | google | ok |"), text.slice(0, 600));
  check("the answer carries timestamps, the model, the cost and the audio heard", text.includes("gemini-4-neon: at 00:42") && text.includes("gemini-helium: at 00:42") && /total 0\.0\d\d \$/.test(text) && text.includes("heard 2 min 00 s of audio"), text.slice(0, 900));
  check("the job header names the files, without the link's signature", text.includes("1. pluie A.mp3 (uploaded file, audio/mpeg") && text.includes("2. pluie B (link on cdn.example.com)") && !text.includes("SECRETSIG"));
  const g = seen.generate;
  check("both models heard the same two files: the uploaded one and the downloaded one", g.length === 2 && g.map((x) => x.model).sort().join(",") === "gemini-4-neon,gemini-helium" && g.every((x) => x.uris.join(",") === "files/smoke1,files/smoke2"), g);
  check("the linked file was downloaded once, streamed with its length, then deleted; the uploaded one is kept", seen.uploads[2]?.received === REMOTE.length && seen.uploads[2]?.contentLength === String(REMOTE.length) && seen.deleted.join(",") === "files/smoke2", { u2: seen.uploads[2], deleted: seen.deleted });

  const again = await call("get_second_opinion", { job_id: jobId, task: "listen-gemini-helium" });
  check("get_second_opinion returns one pass on demand, without calling the model again", again.content[0].text.includes("gemini-helium: at 00:42") && !again.content[0].text.includes("gemini-4-neon: at") && seen.generate.length === 2);

  const before = seen.generate.length;
  let bad = await call("listen_audio", { question: "Que vaut ce bruitage de porte ?", audio: [{ url: "https://inside.example.com/door.mp3" }] });
  let badText = bad.content[0].text;
  const badJob = badText.match(/so-[a-f0-9-]{36}/)?.[0];
  for (let i = 0; i < 10 && /still running/.test(badText); i++) {
    bad = await call("get_second_opinion", { job_id: badJob });
    badText = bad.content[0].text;
  }
  check("a link whose name resolves to an internal address fails the job: no download, no model call", bad.isError === true && badText.includes("internal address") && !seen.hosts.has("inside.example.com") && seen.generate.length === before, badText);

  const nUp = n;
  let big = await call("listen_audio", { question: "Que vaut cette ambiance de pluie ?", audio: [{ url: "https://chunked.example.com/pluie-longue.mp3" }] });
  let bigText = big.content[0].text;
  const bigJob = bigText.match(/so-[a-f0-9-]{36}/)?.[0];
  for (let i = 0; i < 10 && /still running/.test(bigText); i++) {
    big = await call("get_second_opinion", { job_id: bigJob });
    bigText = big.content[0].text;
  }
  const ub = seen.uploads[nUp + 1] ?? {};
  check("a 30 MB link with no announced size is buffered, sent whole with its real length, and heard", !big.isError && bigText.includes("| listen-gemini-4-neon | google | ok |") && ub.received === UNSIZED.length && ub.announced === UNSIZED.length && ub.last === UNSIZED[UNSIZED.length - 1], { text: bigText.slice(0, 300), ub });

  // --- create_music (Lyria faked: nothing is billed) ---
  const collect = async (first) => {
    let res = first;
    let t = res.content[0].text;
    const id = t.match(/so-[a-f0-9-]{36}/)?.[0];
    for (let i = 0; i < 10 && /still running/.test(t); i++) {
      res = await call("get_second_opinion", { job_id: id });
      t = res.content[0].text;
    }
    return { res, t };
  };
  const deletedBefore = seen.deleted.length;
  const m1 = await collect(await call("create_music", { prompt: "Une minute de pluie fine sur des cordes graves, lent, en ré mineur.", reference: { url: "https://cdn.example.com/esquisse.mp3?sig=SECRETSIG" } }));
  const dlUrl = m1.t.match(/(http:\/\/localhost:\d+\/music\/[^/\s]+\/lyria-4\.mp3)/)?.[1];
  const musicRef = m1.t.match(/\*\*music_ref\*\*[^`]*`([^`]+)`/)?.[1];
  check("create_music returns a job with a download link, a music_ref and the exact cost", !m1.res.isError && !!dlUrl && !!musicRef && m1.t.includes("| music-lyria-4 | google | ok |") && m1.t.includes("total 0.100 $") && m1.t.includes("rain and low strings"), m1.t.slice(0, 700));
  const l1 = seen.lyria[0] ?? {};
  check("Lyria got one request: lyria-4, instrumental by default, the reference as a Google file that is kept for retouches", seen.lyria.length === 1 && l1.model === "lyria-4" && l1.input?.[0]?.text.endsWith("Instrumental only, no vocals.") && /\/v1beta\/files\/smoke\d+$/.test(l1.input?.[1]?.uri ?? "") && seen.deleted.length === deletedBefore && !m1.t.includes("SECRETSIG"), { l1, deleted: seen.deleted });
  const song = await fetch(dlUrl);
  const songBytes = new Uint8Array(await song.arrayBuffer());
  check("the download link serves the MP3 read back from Google, without the MCP token", song.status === 200 && song.headers.get("content-type") === "audio/mpeg" && songBytes.length === SONG.length && songBytes[SONG.length - 1] === SONG[SONG.length - 1] && seen.lyriaGets === 1, { status: song.status, n: songBytes.length });
  const forgedDl = await fetch(dlUrl.replace(/\/music\/[^/]+\//, "/music/forged.token/"));
  check("a forged download link is refused and Google is not asked", forgedDl.status === 401 && seen.lyriaGets === 1, forgedDl.status);
  const gBefore = seen.generate.length;
  const heard = await collect(await call("listen_audio", { question: "Cette musique convient-elle à une nuit calme ?", audio: [{ music_ref: musicRef, label: "pluie Lyria" }] }));
  const hg = seen.generate[gBefore] ?? { uris: [] };
  check("a piece is reviewed straight from its music_ref: copied to Google, heard, then the copy is deleted", !heard.res.isError && heard.t.includes("1. pluie Lyria (piece created by Lyria)") && hg.uris.length === 1 && seen.deleted.includes(hg.uris[0]), { t: heard.t.slice(0, 300), hg, deleted: seen.deleted });
  const m2 = await collect(await call("create_music", { prompt: "Entre 0:20 et 0:35, remplace les cordes par une clarinette.", edit_of: musicRef }));
  check("a retouch names the first piece and is one more paid request, no more", !m2.res.isError && seen.lyria.length === 2 && seen.lyria[1].previous_interaction_id === "int_smoke1" && seen.lyria[1].input === "Entre 0:20 et 0:35, remplace les cordes par une clarinette.", { sent: seen.lyria[1], text: m2.t.slice(0, 400) });
} catch (e) {
  check("smoke run did not crash", false, String(e?.stack ?? e));
} finally {
  await mf.dispose();
}

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
