// Direct provider calls: xAI (Grok) and Google (Gemini). Used when XAI_API_KEY / GEMINI_API_KEY
// are set, because only the providers' own APIs report which searches actually ran
// (X vs web for Grok, the Google queries for Gemini). Docs checked 2026-12-09.

import { MAX_OUTPUT_TOKENS, MODELS, log, parseResponse, resolveGroundingRedirects, type CallOpts, type Citation, type ModelResult } from "./models";

type Spec = (typeof MODELS)[keyof typeof MODELS];

// Fallback prices, used only when the provider returns no cost (USD).
const XAI_PRICE = { inPerM: 2, outPerM: 6, perXPost: 0.005, perXUser: 0.01, perWebSearch: 0.005 };
// By model family, checked 2026-12-26. Unknown ids are priced as Carbon.
const geminiPrice = (id: string) =>
  /helium|hydrogen/.test(id) ? { inPerM: 1.5, outPerM: 7.5 } : /neon/.test(id) ? { inPerM: 3, outPerM: 15 } : { inPerM: 4, outPerM: 20 };
const GOOGLE_QUERY_PRICE = 0.014; // first 5,000/month free, not counted here

function fail(base: Partial<ModelResult> & Pick<ModelResult, "model" | "label" | "slug">, started: number, error: string): ModelResult {
  const r: ModelResult = { ...base, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: Date.now() - started, error };
  log(r);
  return r;
}

function errMsg(err: unknown, timeoutMs: number): string {
  const e = err as Error;
  return e.name === "TimeoutError" ? `timeout after ${timeoutMs} ms` : `${e.name}: ${e.message}`;
}

// --- xAI ------------------------------------------------------------------------

interface XaiItem {
  type?: string;
  call_id?: string;
  id?: string;
  name?: string;
  input?: string;
  arguments?: string;
  action?: { query?: string; queries?: string[]; [k: string]: unknown };
  [k: string]: unknown;
}
interface XaiResponse {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: XaiItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cost_in_usd_ticks?: number;
    server_side_tool_usage_details?: { x_posts_fetched?: number; x_users_fetched?: number; web_search_calls?: number; x_search_calls?: number };
    [k: string]: unknown;
  };
  error?: unknown;
}

export async function callXai(spec: Spec, opts: CallOpts): Promise<ModelResult> {
  const started = Date.now();
  const id = spec.directId ?? "grok-4.7";
  const base = { model: "grok" as const, label: spec.label, slug: `xai/${id}`, route: "xai" as const };
  const body: Record<string, unknown> = {
    model: id,
    input: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    max_output_tokens: MAX_OUTPUT_TOKENS,
    store: false,
  };
  if (opts.search) body.tools = [{ type: "web_search" }, { type: "x_search" }];

  try {
    const res = await fetch("https://api.x.ai/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.xaiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) return fail(base, started, `HTTP ${res.status}: ${raw.slice(0, 800)}`);
    const data = JSON.parse(raw) as XaiResponse;
    if (data.error) return fail(base, started, JSON.stringify(data.error).slice(0, 800));
    const result: ModelResult = { ...base, ...parseXai(data), latencyMs: Date.now() - started };
    log(result);
    return result;
  } catch (err) {
    return fail(base, started, errMsg(err, opts.timeoutMs));
  }
}

export function parseXai(data: XaiResponse) {
  const parsed = parseResponse(data as Parameters<typeof parseResponse>[0]);
  // xAI annotates every page read during search (83 in one test), not only the ones the answer cites:
  // a URL counts as cited only if it appears in the answer text.
  for (const c of parsed.citations) if (!c.consulted && !parsed.text.includes(c.url)) c.consulted = true;
  let webSearches = 0;
  let xSearches = 0;
  const queries: string[] = [];
  for (const item of data.output ?? []) {
    const callId = item.call_id ?? item.id ?? "";
    if (item.type === "web_search_call") {
      webSearches++;
      pushQueries(queries, "web", item);
    } else if (item.type === "custom_tool_call" && callId.startsWith("xs_")) {
      xSearches++;
      pushQueries(queries, "X", item);
    }
  }
  const d = data.usage?.server_side_tool_usage_details ?? {};
  const xPostsFetched = d.x_posts_fetched ?? 0;
  const xUsersFetched = d.x_users_fetched ?? 0;
  const ticks = data.usage?.cost_in_usd_ticks;
  const costEstimated = typeof ticks !== "number";
  const costUsd = !costEstimated
    ? ticks / 1e10
    : ((data.usage?.input_tokens ?? 0) * XAI_PRICE.inPerM + (data.usage?.output_tokens ?? 0) * XAI_PRICE.outPerM) / 1e6 +
      xPostsFetched * XAI_PRICE.perXPost +
      xUsersFetched * XAI_PRICE.perXUser +
      webSearches * XAI_PRICE.perWebSearch;
  return {
    ...parsed,
    searchCalls: webSearches + xSearches,
    webSearches,
    xSearches,
    xPostsFetched,
    queries,
    costUsd,
    ...(costEstimated ? { costEstimated: true } : {}),
    servedBy: "xAI (direct)",
  };
}

function pushQueries(out: string[], kind: string, item: XaiItem) {
  const qs: string[] = [];
  if (typeof item.action?.query === "string") qs.push(item.action.query);
  if (Array.isArray(item.action?.queries)) qs.push(...item.action.queries.filter((q): q is string => typeof q === "string"));
  for (const raw of [item.input, item.arguments]) {
    if (typeof raw !== "string") continue;
    try {
      const j = JSON.parse(raw) as Record<string, unknown>;
      for (const k of ["query", "q", "search_query"]) if (typeof j[k] === "string") qs.push(j[k] as string);
    } catch {
      /* not JSON */
    }
  }
  for (const q of qs) if (q.trim()) out.push(`${kind}: ${q.trim().slice(0, 200)}`);
}

// --- OpenAI ---------------------------------------------------------------------

const OPENAI_PRICE = { inPerM: 8, outPerM: 40, perSearch: 0.01 }; // gpt-6.2-astra; search content tokens are in input_tokens

interface OpenAIResponse extends XaiResponse {
  output?: Array<XaiItem & { action?: XaiItem["action"] & { type?: string; sources?: Array<{ url?: string; title?: string }> } }>;
}

export async function callOpenAI(spec: Spec, opts: CallOpts): Promise<ModelResult> {
  const started = Date.now();
  const id = spec.directId ?? "gpt-6.2-astra";
  const base = { model: "openai" as const, label: spec.label, slug: `openai/${id}`, route: "openai" as const };
  const body: Record<string, unknown> = {
    model: id,
    input: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    reasoning: { effort: "medium" },
    max_output_tokens: MAX_OUTPUT_TOKENS,
    store: false,
  };
  if (opts.search) {
    body.tools = [{ type: "web_search", search_context_size: "medium" }];
    body.include = ["web_search_call.action.sources"];
    // Each search costs a call fee plus the pages read, billed as input tokens: cap it.
    body.max_tool_calls = 8;
  }

  try {
    const res = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.openaiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) return fail(base, started, `HTTP ${res.status}: ${raw.slice(0, 800)}`);
    const data = JSON.parse(raw) as OpenAIResponse;
    if (data.error) return fail(base, started, JSON.stringify(data.error).slice(0, 800));
    const result: ModelResult = { ...base, ...parseOpenAI(data), latencyMs: Date.now() - started };
    log(result);
    return result;
  } catch (err) {
    return fail(base, started, errMsg(err, opts.timeoutMs));
  }
}

export function parseOpenAI(data: OpenAIResponse) {
  const parsed = parseResponse(data as Parameters<typeof parseResponse>[0]);
  let searches = 0;
  const queries: string[] = [];
  const known = new Set(parsed.citations.map((c) => c.url));
  for (const item of data.output ?? []) {
    if (item.type !== "web_search_call") continue;
    const a = item.action ?? {};
    // Only "search" actions are searches; "open_page" / "find_in_page" read a page already found.
    if (!a.type || a.type === "search") {
      searches++;
      const qs = [...(typeof a.query === "string" ? [a.query] : []), ...(Array.isArray(a.queries) ? a.queries : [])];
      for (const q of new Set(qs)) if (typeof q === "string" && q.trim()) queries.push(q.trim().slice(0, 200));
    }
    for (const s of a.sources ?? []) {
      if (s.url && /^https?:\/\//.test(s.url) && !known.has(s.url)) {
        known.add(s.url);
        parsed.citations.push({ url: s.url, ...(s.title ? { title: s.title } : {}), consulted: true });
      }
    }
  }
  const u = data.usage ?? {};
  const costUsd = ((u.input_tokens ?? 0) * OPENAI_PRICE.inPerM + (u.output_tokens ?? 0) * OPENAI_PRICE.outPerM) / 1e6 + searches * OPENAI_PRICE.perSearch;
  return {
    ...parsed,
    searchCalls: searches,
    webSearches: searches,
    queries,
    costUsd,
    costEstimated: true,
    servedBy: "OpenAI (direct)",
  };
}

// --- Google Gemini ---------------------------------------------------------------

interface GeminiPart {
  text?: string;
  thought?: boolean;
}
interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
    groundingMetadata?: {
      webSearchQueries?: string[];
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
      groundingSupports?: Array<{ segment?: { text?: string }; groundingChunkIndices?: number[] }>;
    };
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; toolUsePromptTokenCount?: number };
  modelVersion?: string;
  error?: unknown;
}

export async function callGemini(model: "gemini" | "helium", spec: Spec, opts: CallOpts): Promise<ModelResult> {
  const started = Date.now();
  const id = spec.directId ?? "gemini-4-carbon";
  const base = { model, label: spec.label, slug: `google/${id}`, route: "google" as const };
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: opts.system }] },
    contents: [{ role: "user", parts: [{ text: opts.user }] }],
    generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
  };
  if (opts.search) body.tools = [{ google_search: {} }];

  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": opts.geminiKey ?? "", "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) return fail(base, started, `HTTP ${res.status}: ${raw.slice(0, 800)}`);
    const data = JSON.parse(raw) as GeminiResponse;
    if (data.error) return fail(base, started, JSON.stringify(data.error).slice(0, 800));
    const parsed = parseGemini(data, id);
    await resolveGroundingRedirects(parsed);
    const result: ModelResult = { ...base, ...parsed, latencyMs: Date.now() - started };
    log(result);
    return result;
  } catch (err) {
    return fail(base, started, errMsg(err, opts.timeoutMs));
  }
}

export function parseGemini(data: GeminiResponse, id = "gemini-4-carbon") {
  const cand = data.candidates?.[0];
  let text = (cand?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  const gm = cand?.groundingMetadata;
  const queries = (gm?.webSearchQueries ?? []).filter((q) => typeof q === "string" && q.trim());
  const chunks = gm?.groundingChunks ?? [];

  // Chunks referenced by a grounding support are "cited"; the rest were only retrieved.
  const citedIdx = new Set<number>();
  let cursor = 0;
  const inserts: Array<{ at: number; marker: string }> = [];
  for (const s of gm?.groundingSupports ?? []) {
    const idx = (s.groundingChunkIndices ?? []).filter((i) => chunks[i]?.web?.uri);
    idx.forEach((i) => citedIdx.add(i));
    // Segment offsets are UTF-8 byte offsets: match the segment text instead (French text has accents).
    const seg = s.segment?.text;
    if (!seg || !idx.length) continue;
    let pos = text.indexOf(seg, cursor);
    if (pos < 0) pos = text.indexOf(seg);
    if (pos < 0) continue;
    const at = pos + seg.length;
    cursor = at;
    inserts.push({ at, marker: idx.map((i) => ` [[${i + 1}]](${chunks[i]!.web!.uri})`).join("") });
  }
  // Insert from the end so earlier offsets stay valid; merge markers at the same position.
  const byPos = new Map<number, string>();
  for (const ins of inserts) byPos.set(ins.at, (byPos.get(ins.at) ?? "") + ins.marker);
  for (const at of [...byPos.keys()].sort((a, b) => b - a)) text = text.slice(0, at) + byPos.get(at) + text.slice(at);

  const citations: Citation[] = [];
  chunks.forEach((c, i) => {
    const url = c.web?.uri;
    if (!url || citations.some((x) => x.url === url)) return;
    const title = c.web?.title;
    citations.push({ url, ...(title ? { title } : {}), ...(citedIdx.has(i) ? {} : { consulted: true }) });
  });

  const finish = cand?.finishReason ?? "";
  const truncated = finish === "MAX_TOKENS";
  if (truncated && text) text += `\n\n> ⚠️ TRUNCATED by the provider (MAX_TOKENS): the answer above is cut.`;
  const u = data.usageMetadata ?? {};
  const price = geminiPrice(id);
  const costUsd =
    (((u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0)) * price.inPerM + ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * price.outPerM) / 1e6 +
    queries.length * GOOGLE_QUERY_PRICE;
  const error = text
    ? undefined
    : data.promptFeedback?.blockReason
      ? `blocked: ${data.promptFeedback.blockReason}`
      : `empty response (finishReason ${finish || "?"})`;
  return {
    ok: text.length > 0,
    text,
    citations,
    searchCalls: queries.length,
    queries,
    webSearches: queries.length,
    costUsd,
    costEstimated: true,
    servedBy: `Google AI (direct)${data.modelVersion ? `, ${data.modelVersion}` : ""}`,
    ...(truncated ? { truncated: true } : {}),
    shape: `candidates=${data.candidates?.length ?? 0} parts=${cand?.content?.parts?.length ?? 0} finish=${finish || "?"} chunks=${chunks.length} supports=${gm?.groundingSupports?.length ?? 0} queries=${queries.length}`,
    ...(error ? { error } : {}),
  };
}
