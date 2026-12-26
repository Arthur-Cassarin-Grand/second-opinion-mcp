// Challenger models. Grok and Gemini go direct to xAI / Google when their API keys are set
// (to prove which search sources were used); everything else goes through OpenRouter.
// Slugs checked on 2026-12-09 (Gemini: 2026-12-26). Change them here only.

export type ModelKey = "grok" | "gemini" | "helium" | "openai" | "claude" | "kimi" | "deepseek" | "qwen" | "mistral" | "muse";

interface ModelSpec {
  slug: string;
  label: string;
  /** Extra parameters for the openrouter:web_search tool. */
  search: Record<string, unknown>;
  /** OpenRouter provider routing preferences. */
  provider?: Record<string, unknown>;
  /** Model id on the provider's own API, when called direct. */
  directId?: string;
  /** OpenRouter slug tried once if `slug` is refused quickly. */
  fallbackSlug?: string;
}

export const MODELS: Record<ModelKey, ModelSpec> = {
  grok: {
    slug: "x-ai/grok-4.7",
    label: "Grok 4.7",
    // Native xAI search + X search. Only xAI's own endpoint has x_search:
    // Vertex / Bedrock would silently drop it, hence the pin.
    search: { engine: "native", max_results: 8, x_search: {} },
    provider: { only: ["xai"], allow_fallbacks: false },
    directId: "grok-4.7",
  },
  gemini: {
    // Google's strongest reasoning model (GEMINI_SLUG overrides). It was refused on some OpenRouter
    // accounts (Dec 2026), hence the fallback to Argon, its deprecated predecessor.
    slug: "google/gemini-4-carbon",
    fallbackSlug: "google/gemini-4-argon",
    label: "Gemini 4 Carbon",
    // engine "native" = Grounding with Google Search when OpenRouter supports it
    // for this model; otherwise OpenRouter falls back to Exa. Check `search_calls`
    // and citations in the output.
    search: { engine: "native", max_results: 8 },
    // Google API id (GEMINI_DIRECT_MODEL overrides).
    directId: "gemini-4-carbon",
  },
  helium: {
    // Newest Gemini (GA 2026-12-18), fast and cheap ($1.5 / $7.5 per M tokens): one extra critique next to Carbon.
    // Same API key and same on/off switch as Gemini.
    slug: "google/gemini-helium",
    label: "Gemini Helium",
    search: { engine: "native", max_results: 8 },
    directId: "gemini-helium",
  },
  openai: {
    slug: "openai/gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    search: { engine: "native", max_results: 8 },
    // OpenAI API id when OPENAI_API_KEY is set (proves queries + pages consulted).
    directId: "gpt-6.2-astra",
  },
  claude: {
    slug: "anthropic/claude-opus-5.5",
    label: "Claude Opus 5.5 (blank context, API)",
    search: { engine: "native", max_results: 8 },
  },
  kimi: {
    slug: "moonshotai/kimi-k3.1-pro",
    label: "Kimi K3.1 Pro",
    search: { engine: "exa", max_results: 8 },
    // Open-weight Chinese models: never routed to a host in China (or Moonshot/Alibaba, SG).
    // `only` = allowed hosts, `order` = Europe first, then US. Hosts and HQ checked on 2026-12-10
    // with GET /api/v1/models/<slug>/endpoints and /api/v1/providers (Nebius: NL; others: US).
    provider: { only: ["nebius", "fireworks", "deepinfra", "together"], order: ["nebius", "fireworks", "deepinfra", "together"] },
  },
  deepseek: {
    // Strongest DeepSeek (V4 Pro GA, 2026-08-13; no V4.1 Pro on OpenRouter as of 2026-12-10).
    // V4.1 Flash (deepseek/deepseek-v4.1-flash-1017) can be chosen in the settings: Mistral (FR) hosts it.
    slug: "deepseek/deepseek-v4-pro-0813",
    label: "DeepSeek V4 Pro",
    search: { engine: "exa", max_results: 8 },
    provider: { only: ["nebius", "mistral", "deepinfra", "coreweave"], order: ["nebius", "mistral", "deepinfra", "coreweave"] },
  },
  qwen: {
    // Largest open-weight Qwen hosted outside China/Singapore; qwen4-max is Alibaba-only (SG).
    slug: "qwen/qwen3.8-2.4t-a95b",
    label: "Qwen 3.8 2.4T",
    search: { engine: "exa", max_results: 8 },
    // Fireworks hosts the default; Venice and Featherless (US datacenters) host qwen4-35b-a3b, selectable in the settings.
    provider: { only: ["fireworks", "venice", "featherless"], order: ["fireworks", "venice", "featherless"] },
  },
  mistral: {
    // Mistral Large 4 (2026-11), served only by Mistral itself (France, zero data retention endpoint).
    slug: "mistralai/mistral-large-4-0",
    label: "Mistral Large 4",
    search: { engine: "exa", max_results: 8 },
    provider: { only: ["mistral"] },
  },
  muse: {
    slug: "meta/muse-wonder",
    label: "Meta Muse Wonder",
    search: { engine: "exa", max_results: 8 },
    provider: { data_collection: "deny" },
  },
};

export const DEFAULT_MODELS: ModelKey[] = ["grok", "gemini"];

export interface Citation {
  url: string;
  title?: string;
  /** true = found in search results but not cited inline by the model. */
  consulted?: boolean;
}

export interface ModelResult {
  model: ModelKey;
  label: string;
  slug: string;
  ok: boolean;
  text: string;
  citations: Citation[];
  searchCalls: number;
  latencyMs: number;
  costUsd?: number;
  servedBy?: string;
  truncated?: boolean;
  /** Response structure without content, for debugging. */
  shape?: string;
  /** Search proof, when the provider reports it (direct APIs). */
  webSearches?: number;
  xSearches?: number;
  xPostsFetched?: number;
  queries?: string[];
  route?: "openrouter" | "xai" | "google" | "openai";
  costEstimated?: boolean;
  /** Shown above the answer (e.g. fallback notice). */
  note?: string;
  error?: string;
}

// Includes reasoning tokens: keep generous, or long answers get cut.
export const MAX_OUTPUT_TOKENS = 20_000;

const OPENROUTER_URL = "https://openrouter.ai/api/v1/responses";

export interface CallOpts {
  system: string;
  user: string;
  search: boolean;
  apiKey: string;
  timeoutMs: number;
  slug?: string;
  xaiKey?: string;
  geminiKey?: string;
  geminiDirectModel?: string;
  openaiKey?: string;
  /** Model id on the provider's own API (user override), for grok / gemini / openai direct routes. */
  directId?: string;
}

export async function callModel(key: ModelKey, opts: CallOpts): Promise<ModelResult> {
  let direct: ModelResult | undefined;
  const over = opts.directId ? { directId: opts.directId } : {};
  if (key === "grok" && opts.xaiKey) direct = await callXai({ ...MODELS.grok, ...over }, opts);
  else if (key === "gemini" && opts.geminiKey) {
    const directId = opts.directId || opts.geminiDirectModel || MODELS.gemini.directId;
    direct = await callGemini("gemini", { ...MODELS.gemini, ...(directId ? { directId } : {}) }, opts);
  } else if (key === "helium" && opts.geminiKey) direct = await callGemini("helium", { ...MODELS.helium, ...over }, opts);
  else if (key === "openai" && opts.openaiKey) direct = await callOpenAI({ ...MODELS.openai, ...over }, opts);
  if (!direct) return callOpenRouter(key, opts);
  // Fast direct failure (bad key, quota, unknown model): fall back to OpenRouter rather than lose the pass.
  // Not after a timeout or a long call: the workflow step would run out of time.
  if (direct.ok || /^timeout/.test(direct.error ?? "") || direct.latencyMs > 30_000) return direct;
  const fb = await callOpenRouter(key, opts);
  return { ...fb, note: `Direct ${direct.route} call failed (${(direct.error ?? "").slice(0, 200)}); fell back to OpenRouter: search sources are NOT proven for this pass.` + (fb.note ? ` ${fb.note}` : "") };
}

async function callOpenRouter(key: ModelKey, opts: CallOpts): Promise<ModelResult> {
  const r = await openRouterOnce(key, opts);
  const { slug, fallbackSlug } = MODELS[key];
  // Only for the built-in model: a model chosen by the user has its own fallback (runTask).
  if (r.ok || !fallbackSlug || r.slug !== slug || /^timeout/.test(r.error ?? "") || r.latencyMs > 30_000) return r;
  const fb = await openRouterOnce(key, { ...opts, slug: fallbackSlug });
  return { ...fb, note: `${slug} failed on OpenRouter (${(r.error ?? "").slice(0, 160)}); this pass used ${fallbackSlug} instead.` };
}

async function openRouterOnce(key: ModelKey, opts: CallOpts): Promise<ModelResult> {
  const spec = { ...MODELS[key], ...(opts.slug ? { slug: opts.slug } : {}) };
  const started = Date.now();
  const base = { model: key, label: spec.label, slug: spec.slug, route: "openrouter" as const };

  const body: Record<string, unknown> = {
    model: spec.slug,
    input: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    reasoning: { effort: "medium" },
    max_output_tokens: MAX_OUTPUT_TOKENS,
  };
  if (spec.provider) body.provider = spec.provider;
  if (opts.search) {
    body.tools = [{ type: "openrouter:web_search", parameters: spec.search }];
    body.max_tool_calls = 6;
  }

  try {
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "second-opinion-mcp",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) {
      const result = { ...base, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: Date.now() - started, error: `HTTP ${res.status}: ${raw.slice(0, 800)}` };
      log(result);
      return result;
    }
    const data = JSON.parse(raw) as OpenRouterResponse;
    if (data.error) {
      return { ...base, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: Date.now() - started, error: JSON.stringify(data.error).slice(0, 800) };
    }
    const parsed = parseResponse(data);
    await resolveGroundingRedirects(parsed);
    const result = { ...base, ...parsed, latencyMs: Date.now() - started };
    log(result);
    return result;
  } catch (err) {
    const e = err as Error;
    const msg = e.name === "TimeoutError" ? `timeout after ${opts.timeoutMs} ms` : `${e.name}: ${e.message}`;
    const result = { ...base, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: Date.now() - started, error: msg };
    log(result);
    return result;
  }
}

// --- Response parsing (OpenResponses format) ---------------------------------

interface Annotation {
  type?: string;
  url?: string;
  title?: string;
  uncited?: boolean;
  url_citation?: { url?: string; title?: string; uncited?: boolean };
}
interface OutputItem {
  type?: string;
  role?: string;
  status?: string;
  content?: Array<{ type?: string; text?: string; annotations?: Annotation[] }>;
}
interface OpenRouterResponse {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: OutputItem[];
  output_text?: string;
  provider?: string;
  usage?: {
    cost?: number;
    server_tool_use_details?: { web_search_requests?: number };
    [k: string]: unknown;
  };
  error?: unknown;
}

export function parseResponse(data: OpenRouterResponse) {
  const texts: string[] = [];
  const seen = new Map<string, Citation>();
  let searchItems = 0;

  for (const item of data.output ?? []) {
    if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part.type === "output_text" && part.text) texts.push(part.text);
        for (const a of part.annotations ?? []) {
          const url = a.url ?? a.url_citation?.url;
          const title = a.title ?? a.url_citation?.title;
          const uncited = a.uncited ?? a.url_citation?.uncited ?? false;
          if (url && /^https?:\/\//.test(url)) {
            const prev = seen.get(url);
            // A URL cited once counts as cited, even if another annotation marks it uncited.
            if (!prev || (prev.consulted && !uncited)) addCitation(seen, url, title, uncited);
          }
        }
      }
    } else if (item.type && /web_search/.test(item.type)) {
      searchItems++;
    }
  }

  // Fallback: some providers (e.g. Gemini grounding via OpenRouter) return no inline url_citation.
  // Collect every URL found in non-message output items (search results) as "consulted".
  if (seen.size === 0) {
    for (const item of data.output ?? []) {
      collectUrls(item.type === "message" ? item.content?.map((c) => c.annotations) : item, seen, 0);
    }
  }

  let text = texts.join("\n\n") || data.output_text || "";
  // Grok glues its pre-search preamble to the answer ("…concurrence.**No-go.**").
  // Only the first occurrence, near the start: later ones may be closing bold markers.
  text = text.replace(/^([^\n]{0,400}?[a-zà-ÿ)\]»"'][.!?:])(?=\*\*\S|#{1,6} |[A-ZÀ-Ý0-9])/, "$1\n\n");
  // Gemini (and others) may put sources inline in the text with no annotation: extract them.
  for (const m of text.matchAll(/https?:\/\/[^\s)\]>"'`<]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    const prev = seen.get(url);
    if (!prev || prev.consulted) addCitation(seen, url, prev?.title);
  }
  const outTokens = Number((data.usage as { output_tokens?: number } | undefined)?.output_tokens ?? 0);
  const truncated =
    data.status === "incomplete" || !!data.incomplete_details?.reason || outTokens >= MAX_OUTPUT_TOKENS - 50;
  if (truncated && text) text += `\n\n> ⚠️ TRUNCATED by the provider (${data.incomplete_details?.reason ?? "incomplete"}): the answer above is cut.`;
  const searchCalls = data.usage?.server_tool_use_details?.web_search_requests ?? searchItems;
  return {
    ok: text.length > 0,
    text,
    citations: [...seen.values()],
    searchCalls,
    ...(typeof data.usage?.cost === "number" ? { costUsd: data.usage.cost } : {}),
    ...(data.provider ? { servedBy: data.provider } : {}),
    ...(truncated ? { truncated: true } : {}),
    shape: describeShape(data),
    ...(text ? {} : { error: truncated ? `empty: truncated (${data.incomplete_details?.reason ?? "incomplete"})` : "empty response" }),
  };
}

/**
 * Gemini grounding returns opaque, expiring vertexaisearch.cloud.google.com redirect URLs.
 * Resolve them to the real page (Location header) and rewrite them in the text.
 */
export async function resolveGroundingRedirects(r: { text: string; citations: Citation[] }): Promise<void> {
  const targets = r.citations.filter((c) => /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\//.test(c.url)).slice(0, 30);
  await Promise.all(
    targets.map(async (c) => {
      try {
        const res = await fetch(c.url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
        const loc = res.headers.get("location");
        if (loc && /^https?:\/\//.test(loc)) {
          r.text = r.text.split(c.url).join(loc);
          c.url = loc;
        }
      } catch {
        /* keep the redirect URL */
      }
    }),
  );
  // Deduplicate after rewriting.
  const byUrl = new Map<string, Citation>();
  for (const c of r.citations) if (!byUrl.has(c.url) || (byUrl.get(c.url)!.consulted && !c.consulted)) byUrl.set(c.url, c);
  r.citations = [...byUrl.values()];
}

/** Structure only (item types, keys, annotation types): no content. Used to debug citation parsing per provider. */
function describeShape(data: OpenRouterResponse): string {
  const items = (data.output ?? []).map((i) => `${i.type}{${Object.keys(i).join(",")}}`);
  const ann = [...new Set((data.output ?? []).flatMap((i) => (i.content ?? []).flatMap((c) => (c.annotations ?? []).map((a) => `${a.type}{${Object.keys(a).join(",")}}`))))];
  return `items=[${items.join(" ")}] annotations=[${ann.join(" ")}] status=${data.status ?? "?"}`;
}

function addCitation(seen: Map<string, Citation>, url: string, title?: string, consulted = false) {
  // Grok sets title = url (OpenRouter) or title = "1", "2"… (xAI direct): drop those.
  const t = title && title !== url && !/^\d+$/.test(title) ? title : undefined;
  seen.set(url, { url, ...(t ? { title: t } : {}), ...(consulted ? { consulted: true } : {}) });
}

function collectUrls(node: unknown, seen: Map<string, Citation>, depth: number): void {
  if (depth > 8 || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) collectUrls(n, seen, depth + 1);
    return;
  }
  const o = node as Record<string, unknown>;
  const url = typeof o.url === "string" ? o.url : typeof o.uri === "string" ? o.uri : undefined;
  if (url && /^https?:\/\//.test(url) && !seen.has(url)) {
    addCitation(seen, url, typeof o.title === "string" ? o.title : undefined, true);
  }
  for (const v of Object.values(o)) collectUrls(v, seen, depth + 1);
}

/** Metadata only: never log brief, draft or answers. */
export function log(r: ModelResult) {
  console.log(JSON.stringify({ evt: "model_call", model: r.model, slug: r.slug, ok: r.ok, latencyMs: r.latencyMs, searchCalls: r.searchCalls, citations: r.citations.length, costUsd: r.costUsd, servedBy: r.servedBy, route: r.route, webSearches: r.webSearches, xSearches: r.xSearches, queries: r.queries?.length, truncated: r.truncated, shape: r.shape, error: r.error?.slice(0, 300) }));
}

import { callXai, callGemini, callOpenAI } from "./direct";
