import { parseXai, parseGemini, parseOpenAI } from "../src/direct";
import { callModel } from "../src/models";

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + JSON.stringify(extra)}`);
  if (!cond) failures++;
};

// --- xAI ---
const xai = parseXai({
  status: "completed",
  output: [
    { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "CSRD seuil PME 2026" } },
    { type: "custom_tool_call", call_id: "xs_abc", name: "x_keyword_search", input: '{"query":"Omnibus CSRD","limit":10}' },
    { type: "custom_tool_call", call_id: "as_zzz", name: "attachment_search", input: "{}" },
    {
      type: "message",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: "Le seuil a changé.**No-go.** Voir [[1]](https://a.example/csrd) et [[2]](https://x.com/u/status/1).",
          annotations: [
            { type: "url_citation", url: "https://a.example/csrd", title: "1" },
            { type: "url_citation", url: "https://x.com/u/status/1", title: "2" },
            { type: "url_citation", url: "https://b.example/read-not-cited", title: "3" },
          ],
        },
      ],
    },
  ],
  usage: { input_tokens: 1000, output_tokens: 2000, cost_in_usd_ticks: 1_234_567_890, server_side_tool_usage_details: { x_posts_fetched: 12, x_users_fetched: 1 } },
});
check("xai ok", xai.ok);
check("xai web searches", xai.webSearches === 1, xai.webSearches);
check("xai X searches (as_ excluded)", xai.xSearches === 1, xai.xSearches);
check("xai posts", xai.xPostsFetched === 12);
check("xai queries", JSON.stringify(xai.queries) === JSON.stringify(["web: CSRD seuil PME 2026", "X: Omnibus CSRD"]), xai.queries);
check("xai cost from ticks", Math.abs((xai.costUsd ?? 0) - 0.123456789) < 1e-9 && !xai.costEstimated, xai.costUsd);
check("xai citations: 2 cited, 1 consulted only", xai.citations.length === 3 && xai.citations.filter((c) => !c.consulted).length === 2 && xai.citations.find((c) => c.url.includes("read-not-cited"))?.consulted === true && xai.citations.every((c) => !c.title), xai.citations);
check("xai preamble split", xai.text.startsWith("Le seuil a changé.\n\n**No-go.**"), xai.text.slice(0, 40));

const xaiNoTicks = parseXai({ output: [{ type: "message", content: [{ type: "output_text", text: "Réponse." }] }], usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } });
check("xai estimated cost", xaiNoTicks.costEstimated === true && Math.abs((xaiNoTicks.costUsd ?? 0) - 8) < 1e-9, xaiNoTicks.costUsd);
check("xai no search = 0", xaiNoTicks.xSearches === 0 && xaiNoTicks.webSearches === 0);

// --- Gemini ---
const R = (n: number) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/R${n}`;
const gem = parseGemini({
  candidates: [
    {
      content: { parts: [{ text: "Réflexion interne", thought: true }, { text: "Le marché français est étroit. " }, { text: "Les PME éligibles sont ~4 000." }] },
      finishReason: "STOP",
      groundingMetadata: {
        webSearchQueries: ["nombre PME CSRD France 2026", "Omnibus CSRD seuil"],
        groundingChunks: [{ web: { uri: R(1), title: "insee.fr" } }, { web: { uri: R(2), title: "eur-lex.europa.eu" } }, { web: { uri: R(3), title: "blog.example" } }],
        groundingSupports: [
          { segment: { startIndex: 0, endIndex: 31, text: "Le marché français est étroit." }, groundingChunkIndices: [0] },
          { segment: { text: "Les PME éligibles sont ~4 000." }, groundingChunkIndices: [0, 1] },
        ],
      },
    },
  ],
  usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 1000, thoughtsTokenCount: 1000 },
  modelVersion: "gemini-4-argon",
});
check("gemini ok", gem.ok);
check("gemini thought excluded", !gem.text.includes("Réflexion"), gem.text);
check("gemini queries", gem.queries.length === 2 && gem.searchCalls === 2);
check("gemini markers", gem.text === `Le marché français est étroit. [[1]](${R(1)}) Les PME éligibles sont ~4 000. [[1]](${R(1)}) [[2]](${R(2)})`, gem.text);
check("gemini cited vs consulted", gem.citations.length === 3 && !gem.citations[0]!.consulted && !gem.citations[1]!.consulted && gem.citations[2]!.consulted === true, gem.citations);
check("gemini cost estimate", Math.abs(gem.costUsd - (1000 * 4 + 2000 * 20) / 1e6 - 2 * 0.014) < 1e-9, gem.costUsd);

const heCost = parseGemini({ candidates: [{ content: { parts: [{ text: "x" }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 2000 } }, "gemini-helium").costUsd;
check("helium priced at $1.5 / $7.5", Math.abs(heCost - (1000 * 1.5 + 2000 * 7.5) / 1e6) < 1e-9, heCost);
const gemTrunc = parseGemini({ candidates: [{ content: { parts: [{ text: "Début" }] }, finishReason: "MAX_TOKENS" }] });
check("gemini truncated", gemTrunc.truncated === true && gemTrunc.text.includes("TRUNCATED"));
const gemBlocked = parseGemini({ promptFeedback: { blockReason: "SAFETY" } });
check("gemini blocked", !gemBlocked.ok && gemBlocked.error === "blocked: SAFETY", gemBlocked);

// --- OpenAI ---
const oa = parseOpenAI({
  status: "completed",
  output: [
    { type: "reasoning" },
    { type: "web_search_call", id: "ws_1", action: { type: "search", queries: ["CSRD Omnibus seuil 1000 salariés", "VSME PME France"], sources: [{ url: "https://eur-lex.europa.eu/x" }, { url: "https://insee.fr/y" }, { url: "https://blog.example/z" }] } },
    { type: "web_search_call", id: "ws_2", action: { type: "open_page", url: "https://eur-lex.europa.eu/x" } },
    { type: "web_search_call", id: "ws_3", action: { type: "search", query: "Portail RSE simulateur" } },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Le seuil passe à 1 000 salariés (eur-lex.europa.eu).", annotations: [{ type: "url_citation", url: "https://eur-lex.europa.eu/x", title: "Directive 2026/470" }] }] },
  ],
  usage: { input_tokens: 50_000, output_tokens: 5_000 },
});
check("openai ok", oa.ok);
check("openai searches (open_page excluded)", oa.webSearches === 2 && oa.searchCalls === 2, oa.webSearches);
check("openai queries", JSON.stringify(oa.queries) === JSON.stringify(["CSRD Omnibus seuil 1000 salariés", "VSME PME France", "Portail RSE simulateur"]), oa.queries);
check("openai cited vs consulted", oa.citations.length === 3 && oa.citations.filter((c) => !c.consulted).length === 1 && oa.citations[0]!.title === "Directive 2026/470", oa.citations);
check("openai cost estimate", Math.abs(oa.costUsd - (50_000 * 8 + 5_000 * 40) / 1e6 - 0.02) < 1e-9 && oa.costEstimated === true, oa.costUsd);

// --- callModel routing + fallback, with mocked fetch ---
const calls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  calls.push(url);
  if (url.startsWith("https://api.x.ai/")) {
    const body = JSON.parse(String(init?.body));
    if (body.model !== "grok-4.7" || body.tools?.[1]?.type !== "x_search") return new Response("bad body", { status: 400 });
    return new Response("invalid key", { status: 401 });
  }
  if (url.startsWith("https://generativelanguage.googleapis.com/")) {
    const h = new Headers(init?.headers);
    if (!/\/models\/(gemini-4-neon|gemini-helium):/.test(url) || !url.includes(":generateContent") || h.get("x-goog-api-key") !== "gk") return new Response("bad", { status: 400 });
    return Response.json({ candidates: [{ content: { parts: [{ text: "OK direct" }] }, finishReason: "STOP", groundingMetadata: { webSearchQueries: ["q"], groundingChunks: [{ web: { uri: "https://real.example/", title: "real" } }] } }] });
  }
  if (url.startsWith("https://api.openai.com/")) {
    const body = JSON.parse(String(init?.body));
    if (body.model !== "gpt-6.2-astra" || body.tools?.[0]?.type !== "web_search" || body.include?.[0] !== "web_search_call.action.sources" || body.store !== false) return new Response("bad body", { status: 400 });
    return Response.json({ status: "completed", output: [{ type: "web_search_call", action: { type: "search", queries: ["q1"] } }, { type: "message", content: [{ type: "output_text", text: "OK openai" }] }], usage: { input_tokens: 10, output_tokens: 10 } });
  }
  if (url.startsWith("https://openrouter.ai/")) {
    const { model } = JSON.parse(String(init?.body));
    if (model === "google/gemini-4-carbon") return new Response("model banned on this account", { status: 403 });
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK via OpenRouter" }] }], usage: { cost: 0.01 } });
  }
  return new Response("", { status: 404 });
}) as typeof fetch;

const base = { system: "s", user: "u", search: true, apiKey: "or", timeoutMs: 5000 };
const g = await callModel("grok", { ...base, xaiKey: "bad" });
check("grok fallback to openrouter", g.ok && g.route === "openrouter" && !!g.note?.includes("HTTP 401"), { route: g.route, note: g.note });
const gm = await callModel("gemini", { ...base, geminiKey: "gk", slug: "google/gemini-4-argon", geminiDirectModel: "gemini-4-neon" });
check("gemini direct model override (independent of OpenRouter slug)", gm.ok && gm.route === "google" && gm.slug === "google/gemini-4-neon" && gm.queries?.[0] === "q" && gm.citations[0]?.consulted === true, gm);
const he = await callModel("helium", { ...base, geminiKey: "gk", geminiDirectModel: "gemini-4-neon" });
check("helium direct: own model id, not the Gemini override", he.ok && he.route === "google" && he.model === "helium" && he.slug === "google/gemini-helium", he);
const heOr = await callModel("helium", base);
check("helium without key -> openrouter", heOr.ok && heOr.slug === "google/gemini-helium" && !heOr.note, heOr);
const carbon = await callModel("gemini", base);
check("carbon refused on OpenRouter -> argon, with a note", carbon.ok && carbon.slug === "google/gemini-4-argon" && !!carbon.note?.includes("gemini-4-carbon failed"), carbon);
const both = await callModel("gemini", { ...base, geminiKey: "bad" });
check("Google direct and carbon both refused -> argon, both notes kept", both.ok && both.slug === "google/gemini-4-argon" && !!both.note?.includes("Direct google") && both.note.includes("gemini-4-carbon failed"), both);
const o = await callModel("openai", { ...base, openaiKey: "ok" });
check("openai direct", o.ok && o.route === "openai" && o.slug === "openai/gpt-6.2-astra" && o.queries?.[0] === "q1", o);
const oNoKey = await callModel("openai", base);
check("openai without key -> openrouter", oNoKey.route === "openrouter" && oNoKey.slug === "openai/gpt-6.2-astra");
const gNoKey = await callModel("grok", base);
check("grok without key -> openrouter, no note", gNoKey.route === "openrouter" && !gNoKey.note);
globalThis.fetch = realFetch;

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
