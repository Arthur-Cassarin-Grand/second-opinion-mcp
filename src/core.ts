// Shared by both servers: the Cloudflare Worker (src/index.ts) and the local Claude Desktop extension (src/local.ts).
// Only the job runner differs: a Workflow on Cloudflare, an in-process promise locally.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callModel, DEFAULT_MODELS, MODELS, type ModelKey, type ModelResult } from "./models";
import { buildPrompt, type Mode } from "./prompts";

export const VERSION = "2.9.6";

/** One model call: a model, a pass, a prompt. */
export interface Task {
  id: string; // e.g. "grok-blind", "claude-baseline"
  label: string;
  model: ModelKey;
  mode: Mode;
  system: string;
  user: string;
  search: boolean;
}

export interface JobParams {
  brief: string;
  draft?: string;
  role?: string;
  tasks: Task[];
}

export type TaskResult = ModelResult & { task: string; taskLabel: string; mode: Mode };

export interface JobOutput {
  brief: string;
  draft?: string;
  role?: string;
  results: TaskResult[];
}

/** Provider keys and model settings, read from env vars (Worker) or the extension's settings form (local). */
export interface Settings {
  openrouterKey: string;
  xaiKey?: string;
  geminiKey?: string;
  openaiKey?: string;
  geminiSlug?: string;
  geminiDirectModel?: string;
  /** User-chosen model ids (extension settings / MODEL_* vars), e.g. { claude: "anthropic/claude-fable-5.2" }. */
  models: Partial<Record<ModelKey, string>>;
  /** Overrides that were rejected (bad format), shown in the output. */
  badModels?: string[];
  timeoutMs: number;
  openaiDefault: OpenAIMode;
  /** Models the user switched off (extension checkboxes / ENABLE_* vars). Always wins over tool arguments. */
  disabled: ModelKey[];
}

export type JobState =
  | { status: "running" }
  | { status: "complete"; output: JobOutput }
  | { status: "errored"; error: string }
  | { status: "unknown" };

export interface JobRunner {
  start(jobId: string, params: JobParams): Promise<void>;
  state(jobId: string): Promise<JobState>;
}

/**
 * Optional provider keys: empty, "none" / "-" / "off" (as typed in a deploy form), or an unresolved
 * "${user_config.x}" placeholder (optional field left empty in Claude Desktop) mean not set.
 */
export const optKey = (v?: string) => {
  const t = v?.trim();
  return t && !/^(none|no|off|skip|-)$/i.test(t) && !/^\$\{.*\}$/.test(t) ? t : undefined;
};

/** A checkbox left unchecked arrives as "false". Unset or unresolved placeholder = enabled. */
export const isOff = (v?: string) => /^(false|0|no|off)$/i.test(v?.trim() ?? "");

export const isOn = (v?: string) => /^(true|1|yes|on)$/i.test(v?.trim() ?? "");

/** Optional challengers on pinned EU/US hosts, critique pass only, off by default. */
export const EXTRAS: ModelKey[] = ["kimi", "deepseek", "qwen", "mistral"];

/** Every challenger; the Claude baseline alone is not a challenge. */
export const CHALLENGERS: ModelKey[] = ["grok", "gemini", "openai", ...EXTRAS];

export type OpenAIMode = "off" | "critique" | "both";
export const OPENAI_MODES = ["off", "critique", "both"] as const;
export const parseOpenAIMode = (v?: string): OpenAIMode => ((OPENAI_MODES as readonly string[]).includes(v ?? "") ? (v as OpenAIMode) : "critique");

export function settingsFrom(env: {
  OPENROUTER_API_KEY?: string;
  XAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_SLUG?: string;
  GEMINI_DIRECT_MODEL?: string;
  MODEL_TIMEOUT_MS?: string;
  CHALLENGE_OPENAI?: string;
  ENABLE_GROK?: string;
  ENABLE_GEMINI?: string;
  ENABLE_GPT?: string;
  ENABLE_CLAUDE_BASELINE?: string;
  ENABLE_KIMI?: string;
  ENABLE_DEEPSEEK?: string;
  ENABLE_QWEN?: string;
  ENABLE_MISTRAL?: string;
  MODEL_GPT?: string;
  MODEL_CLAUDE?: string;
  MODEL_GROK?: string;
  MODEL_GEMINI?: string;
  MODEL_KIMI?: string;
  MODEL_DEEPSEEK?: string;
  MODEL_QWEN?: string;
  MODEL_MISTRAL?: string;
}): Settings {
  const s: Settings = {
    openrouterKey: optKey(env.OPENROUTER_API_KEY) ?? "",
    timeoutMs: Number(env.MODEL_TIMEOUT_MS) || 240_000,
    models: {},
    openaiDefault: parseOpenAIMode(env.CHALLENGE_OPENAI),
    disabled: (
      [
        ["grok", env.ENABLE_GROK],
        ["gemini", env.ENABLE_GEMINI],
        ["openai", env.ENABLE_GPT],
        ["claude", env.ENABLE_CLAUDE_BASELINE],
      ] as Array<[ModelKey, string | undefined]>
    )
      .filter(([, v]) => isOff(v))
      .map(([k]) => k)
      // Extra challengers are opt-in: off unless their box is checked ("true").
      .concat(EXTRAS.filter((k) => !isOn(({ kimi: env.ENABLE_KIMI, deepseek: env.ENABLE_DEEPSEEK, qwen: env.ENABLE_QWEN, mistral: env.ENABLE_MISTRAL } as Partial<Record<ModelKey, string>>)[k]))),
  };
  const xai = optKey(env.XAI_API_KEY);
  const gem = optKey(env.GEMINI_API_KEY);
  const oai = optKey(env.OPENAI_API_KEY);
  const slug = optKey(env.GEMINI_SLUG);
  const direct = optKey(env.GEMINI_DIRECT_MODEL);
  if (xai) s.xaiKey = xai;
  if (gem) s.geminiKey = gem;
  if (oai) s.openaiKey = oai;
  if (slug) s.geminiSlug = slug;
  if (direct) s.geminiDirectModel = direct;
  const raw: Array<[ModelKey, string | undefined]> = [
    ["openai", env.MODEL_GPT],
    ["claude", env.MODEL_CLAUDE],
    ["grok", env.MODEL_GROK],
    ["gemini", env.MODEL_GEMINI],
    ["kimi", env.MODEL_KIMI],
    ["deepseek", env.MODEL_DEEPSEEK],
    ["qwen", env.MODEL_QWEN],
    ["mistral", env.MODEL_MISTRAL],
  ];
  for (const [k, v] of raw) {
    const id = optKey(v);
    if (!id) continue;
    if (MODEL_ID.test(id)) s.models[k] = id;
    else (s.badModels ??= []).push(`${k}: "${id.slice(0, 60)}"`);
  }
  return s;
}

/** A model id as typed in the settings: "gemini-4-carbon" or "google/gemini-4-carbon". */
export const MODEL_ID = /^[a-z0-9][a-z0-9._:-]*(\/[a-z0-9][a-z0-9._:-]*)?$/i;

/** OpenRouter vendor prefix per model, used when the user types a bare id. */
const VENDOR: Record<ModelKey, string> = { grok: "x-ai", gemini: "google", openai: "openai", claude: "anthropic", kimi: "moonshotai", deepseek: "deepseek", qwen: "qwen", mistral: "mistralai", muse: "meta" };
/** "claude-fable-5.2" → "anthropic/claude-fable-5.2" (OpenRouter slug); a slug is kept as is. */
export const toSlug = (k: ModelKey, id: string) => (id.includes("/") ? id : `${VENDOR[k]}/${id}`);
/** "google/gemini-4-carbon" → "gemini-4-carbon" (provider's own API id). */
export const toDirectId = (id: string) => id.slice(id.indexOf("/") + 1);

/** "grok via xai, gemini via openrouter, ..." */
export const routes = (s: Settings) =>
  `grok via ${s.xaiKey ? "xai" : "openrouter"}, gemini via ${s.geminiKey ? "google" : "openrouter"}, openai via ${s.openaiKey ? "openai" : "openrouter"}` +
  (s.disabled.length ? `, disabled: ${s.disabled.join(", ")}` : "") +
  (Object.keys(s.models).length ? `, models: ${Object.entries(s.models).map(([k, v]) => `${k}=${v}`).join(" ")}` : "");

export async function runTask(s: Settings, t: Task): Promise<TaskResult> {
  const custom = s.models[t.model];
  if (!custom) return runOnce(s, t);
  const r = await runOnce(s, t, custom);
  // A wrong or retired model name fails fast: rerun with the built-in model rather than lose the pass.
  if (r.ok || /^timeout/.test(r.error ?? "") || r.latencyMs > 30_000) return { ...r, taskLabel: t.label.replace(MODELS[t.model].label, custom) };
  const fb = await runOnce(s, t);
  return {
    ...fb,
    note: `Model "${custom}" chosen in the settings failed (${(r.error ?? "").slice(0, 160)}); this pass used the default model instead. Fix the model name in the extension settings.` + (fb.note ? ` ${fb.note}` : ""),
  };
}

async function runOnce(s: Settings, t: Task, custom?: string): Promise<TaskResult> {
  const r = await callModel(t.model, {
    system: t.system,
    user: t.user,
    search: t.search,
    apiKey: s.openrouterKey,
    timeoutMs: s.timeoutMs,
    ...(s.xaiKey ? { xaiKey: s.xaiKey } : {}),
    ...(s.geminiKey ? { geminiKey: s.geminiKey } : {}),
    ...(s.geminiDirectModel ? { geminiDirectModel: s.geminiDirectModel } : {}),
    ...(s.openaiKey ? { openaiKey: s.openaiKey } : {}),
    ...(custom ? { slug: toSlug(t.model, custom), directId: toDirectId(custom) } : t.model === "gemini" && s.geminiSlug ? { slug: s.geminiSlug } : {}),
  });
  return { ...r, task: t.id, taskLabel: t.label, mode: t.mode };
}

// --- Task building -------------------------------------------------------------

/** grok, gemini and openai always search: their sources are the point. */
export const mustSearch = (k: ModelKey) => k === "grok" || k === "gemini" || k === "openai" || EXTRAS.includes(k);

export function task(model: ModelKey, mode: Mode, brief: string, draft: string | undefined, role: string | undefined, search: boolean, id?: string, label?: string): Task {
  const s = mustSearch(model) || search;
  const { system, user } = buildPrompt(mode, brief, draft, role, s, model === "grok");
  return { id: id ?? `${model}-${mode}`, label: label ?? `${MODELS[model].label} — ${mode}`, model, mode, system, user, search: s };
}

/** The full /challenge protocol: blind + critique for each challenger, plus a blank-context Claude baseline. */
export function challengeTasks(brief: string, draft: string, role: string | undefined, openai: OpenAIMode, disabled: readonly ModelKey[] = []): Task[] {
  const all = [
    task("grok", "blind", brief, undefined, role, true),
    task("gemini", "blind", brief, undefined, role, true),
    ...(openai === "both" ? [task("openai", "blind", brief, undefined, role, true)] : []),
    task("grok", "critique", brief, draft, role, true),
    task("gemini", "critique", brief, draft, role, true),
    ...(openai !== "off" ? [task("openai", "critique", brief, draft, role, true)] : []),
    ...EXTRAS.map((k) => task(k, "critique", brief, draft, role, true)),
    task("claude", "blind", brief, undefined, role, false, "claude-baseline", "Claude baseline (blank context, no search) — blind"),
  ];
  return all.filter((t) => !disabled.includes(t.model));
}

// --- MCP tools ------------------------------------------------------------------

const MODEL_KEYS = Object.keys(MODELS) as [ModelKey, ...ModelKey[]];
export const JOB_ID = /^so-[a-f0-9-]{36}$/;

// Claude Code and Claude Desktop abort tool calls after ~60 s. So model calls run in the background,
// and tool calls wait at most WAIT_MS before returning a job id.
const WAIT_MS = 45_000;
const POLL_MS = 2_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type ToolResult = { isError?: boolean; content: Array<{ type: "text"; text: string }> };
type Progress = (elapsedMs: number) => Promise<void>;

/** Waits up to WAIT_MS for the job, then returns either the results or a "still running" note. */
export async function awaitJob(runner: JobRunner, jobId: string, taskFilter?: string, onTick?: Progress, waitMs = WAIT_MS): Promise<ToolResult> {
  const started = Date.now();
  const deadline = started + waitMs;
  for (;;) {
    const s = await runner.state(jobId);
    if (s.status === "complete") {
      const full = s.output;
      const results = taskFilter ? full.results.filter((r) => r.task === taskFilter) : full.results;
      if (!results.length) {
        return { isError: true, content: [{ type: "text", text: `No task "${taskFilter}" in job ${jobId}. Tasks: ${full.results.map((r) => r.task).join(", ")}` }] };
      }
      const out = { ...full, results };
      return {
        isError: results.every((r) => !r.ok),
        content: [{ type: "text", text: summary(jobId, results) + "\n\n" + render(jobId, out, !taskFilter) }],
        // No structuredContent: Claude Code shows it to the model INSTEAD of the text. Metadata is in the text header.
      };
    }
    if (s.status === "errored") return { isError: true, content: [{ type: "text", text: `Job ${jobId} errored: ${s.error}` }] };
    if (s.status === "unknown") return { isError: true, content: [{ type: "text", text: `Unknown or expired job ${jobId} (jobs are kept 1 day).` }] };
    if (Date.now() + POLL_MS > deadline) {
      return {
        content: [
          {
            type: "text",
            text: `Job ${jobId} still running (models with search take 2–4 min). Call get_second_opinion with job_id="${jobId}" to collect it, again if still running. Do NOT start a new job: it would bill the models again.`,
          },
        ],
      };
    }
    await onTick?.(Date.now() - started);
    await sleep(POLL_MS);
  }
}

/** Minimal view of the handler context: only the progress token and notify are used. */
interface Ctx {
  mcpReq?: { _meta?: { progressToken?: string | number }; notify?: (n: { method: "notifications/progress"; params: Record<string, unknown> }) => Promise<void> };
}

/** Sends MCP progress notifications when the client asked for them (they may keep the call alive). */
function progress(ctx: unknown): Progress | undefined {
  const req = (ctx as Ctx | undefined)?.mcpReq;
  const token = req?._meta?.progressToken;
  if (token === undefined || !req?.notify) return undefined;
  return async (elapsed) => {
    try {
      await req.notify!({ method: "notifications/progress", params: { progressToken: token, progress: Math.round(elapsed / 1000), message: `models running (${Math.round(elapsed / 1000)} s)` } });
    } catch {
      /* progress is best effort */
    }
  };
}

export function registerTools(server: McpServer, runner: JobRunner, settings: () => Settings) {
  const brief = z.string().min(20).max(40_000).describe("Self-contained, neutral brief. Must not contain or hint at Claude's answer.");
  const draft = z.string().max(60_000).describe("Claude's answer, verbatim.");
  const role = z.string().max(500).optional().describe("Optional expert perspective, e.g. 'CFO of a mid-size SaaS'.");

  const off = settings().disabled;
  const offNote = off.length
    ? ` Switched off by the user in the settings, never run: ${off.join(", ")} (tool arguments cannot re-enable them; say so if the user asks for one).`
    : "";
  const noModel = (what: string): ToolResult => ({
    isError: true,
    content: [{ type: "text", text: `${what} All of them are switched off in the settings (${off.join(", ")}). In Claude Desktop: Settings, Extensions, Second opinion, Configure.` }],
  });
  const withSkipped = (r: ToolResult, skipped: string[]): ToolResult =>
    skipped.length && r.content[0] ? { ...r, content: [{ type: "text", text: `_Skipped, switched off in the settings: ${skipped.join(", ")}._\n\n${r.content[0].text}` }, ...r.content.slice(1)] } : r;

  async function startJob(params: JobParams, ctx: unknown): Promise<ToolResult> {
    if (!settings().openrouterKey) {
      return { isError: true, content: [{ type: "text", text: "The OpenRouter API key is missing. In Claude Desktop: Settings, Extensions, Second opinion, Configure. On Cloudflare: set the OPENROUTER_API_KEY secret." }] };
    }
    const jobId = `so-${crypto.randomUUID()}`;
    await runner.start(jobId, params);
    const r = await awaitJob(runner, jobId, undefined, progress(ctx));
    const bad = settings().badModels;
    return bad?.length && r.content[0]
      ? { ...r, content: [{ type: "text", text: `> ⚠️ Model names ignored (invalid format), default models used: ${bad.join(", ")}. Fix them in the extension settings.\n\n${r.content[0].text}` }, ...r.content.slice(1)] }
      : r;
  }

  server.registerTool(
    "challenge",
    {
      description:
        "Run the full challenge protocol in one background job: Grok (web + X search) and Gemini (Google search), each in blind mode " +
        "(answer the brief without seeing Claude's answer) and critique mode (attack the draft), GPT (web search) in critique mode, " +
        "plus a blank-context Claude baseline (blind, no search). 6 calls by default. Optional extra critics if the user checked them: Kimi, DeepSeek, Qwen, Mistral. " +
        "Waits up to 45 s, then returns a job_id: call get_second_opinion(job_id) until complete (2–4 min)." +
        offNote,
      inputSchema: z.object({
        brief,
        draft,
        role,
        openai: z.enum(OPENAI_MODES).optional().describe("GPT passes. Leave unset (default: critique, GPT is part of the standard protocol). Set off ONLY if the user explicitly asked to exclude GPT/OpenAI; both only if the user asked for a GPT blind pass too."),
      }),
    },
    async (a, ctx) => {
      const { disabled, openaiDefault } = settings();
      if (CHALLENGERS.every((k) => disabled.includes(k))) return noModel("No challenger left (Grok, Gemini, GPT).");
      const tasks = challengeTasks(a.brief, a.draft, a.role, a.openai ?? openaiDefault, disabled);
      const r = await startJob({ brief: a.brief, draft: a.draft, ...(a.role ? { role: a.role } : {}), tasks }, ctx);
      return withSkipped(r, disabled);
    },
  );

  server.registerTool(
    "second_opinion",
    {
      description:
        "Ad-hoc single pass (prefer `challenge` for the full protocol). mode=blind: models answer the brief without seeing Claude's answer. " +
        "mode=critique: models attack `draft`. Models: grok, gemini, openai, kimi, deepseek, qwen, mistral (always search), claude, muse. " +
        "Waits up to 45 s, then returns a job_id for get_second_opinion." +
        offNote,
      inputSchema: z.object({
        brief,
        mode: z.enum(["blind", "critique"]),
        draft: draft.optional().describe("Claude's answer, verbatim. Required for critique."),
        models: z.array(z.enum(MODEL_KEYS)).min(1).max(5).optional().describe(`Default: ${DEFAULT_MODELS.join(", ")}`),
        search: z.boolean().optional().describe("Web search for claude/muse (default true). Ignored for the other models: they always search."),
        role,
      }),
    },
    async (a, ctx) => {
      if (a.mode === "critique" && !a.draft?.trim()) {
        return { isError: true, content: [{ type: "text", text: "critique mode requires `draft`." }] };
      }
      const { disabled } = settings();
      const asked = [...new Set(a.models ?? DEFAULT_MODELS)];
      const keys = asked.filter((k) => !disabled.includes(k));
      if (!keys.length) return noModel(`No requested model left (${asked.join(", ")}).`);
      const tasks = keys.map((k) => task(k, a.mode, a.brief, a.mode === "critique" ? a.draft : undefined, a.role, a.search ?? true));
      const r = await startJob({ brief: a.brief, ...(a.draft ? { draft: a.draft } : {}), ...(a.role ? { role: a.role } : {}), tasks }, ctx);
      return withSkipped(r, asked.filter((k) => disabled.includes(k)));
    },
  );

  server.registerTool(
    "get_second_opinion",
    {
      description:
        "Collect the result of a challenge or second_opinion job (with the brief and draft that were sent). Waits up to 45 s; call again if still running. " +
        "Free: does not re-run models. If the full output is too long for your client, pass `task` (e.g. grok-blind, gemini-critique, claude-baseline) to get one pass at a time.",
      inputSchema: z.object({
        job_id: z.string().regex(JOB_ID),
        task: z.string().max(40).optional().describe("Return only this pass: grok-blind, gemini-blind, grok-critique, gemini-critique, openai-critique, claude-baseline, or <model>-<mode>."),
      }),
    },
    async ({ job_id, task }, ctx) => {
      try {
        return await awaitJob(runner, job_id, task, progress(ctx));
      } catch {
        return { isError: true, content: [{ type: "text", text: `Unknown or expired job ${job_id} (jobs are kept 1 day).` }] };
      }
    },
  );
}

// --- Output -----------------------------------------------------------------------

export function summary(jobId: string, results: TaskResult[]): string {
  const rows = results.map((r) => {
    const web = r.webSearches ?? (r.model === "grok" ? "?" : r.searchCalls);
    const x = r.route === "xai" ? `${r.xSearches ?? 0} (${r.xPostsFetched ?? 0} posts)` : r.model === "grok" ? "unproven" : "–";
    const cost = r.costUsd !== undefined ? `${r.costEstimated ? "~" : ""}${r.costUsd.toFixed(3)} $` : "?";
    return `| ${r.task} | ${r.route ?? "openrouter"} | ${r.ok ? "ok" : "ERROR"} | ${(r.latencyMs / 1000).toFixed(0)} s | ${web} | ${x} | ${r.citations.filter((c) => !c.consulted).length} | ${cost} | ${r.truncated ? "yes" : "no"} |`;
  });
  const total = results.reduce((a, r) => a + (r.costUsd ?? 0), 0);
  const est = results.some((r) => r.costEstimated) ? " (~ = estimated from list prices)" : "";
  return [
    `**Job ${jobId}** — total ${total.toFixed(3)} $${est}`,
    "| pass | route | status | latency | web/Google searches | X searches | sources cited | cost | truncated |",
    "|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

export function render(jobId: string, out: JobOutput, withHeader = true): string {
  const header = [
    `# Job ${jobId}`,
    "## Brief sent",
    "```\n" + out.brief + "\n```",
    out.draft ? "## Draft sent (critique passes)\n```\n" + out.draft + "\n```" : null,
    out.role ? `**Role:** ${out.role}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  const sections = out.results.map((r) => {
    const meta = [
      r.slug,
      `${(r.latencyMs / 1000).toFixed(1)} s`,
      r.route ? `via ${r.route}` : null,
      `search calls: ${r.searchCalls}`,
      r.costUsd !== undefined ? `${r.costEstimated ? "~" : ""}$${r.costUsd.toFixed(4)}` : null,
      r.servedBy ? `served by ${r.servedBy}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const head = `## ${r.taskLabel} (${meta})`;
    const note = r.note ? `\n\n> ⚠️ ${r.note}` : "";
    if (!r.ok) return `${head}${note}\n\n**ERROR:** ${r.error}`;
    const warn =
      mustSearch(r.model) && r.searchCalls === 0
        ? "\n\n> ⚠️ No search was performed: any URL in the text comes from the model's memory and is unverified.\n"
        : "";
    const cited = r.citations.filter((c) => !c.consulted);
    const consulted = r.citations.filter((c) => c.consulted);
    const fmt = (cs: typeof r.citations) => cs.map((c) => `- ${c.title ? `${c.title} — ` : ""}${c.url}`).join("\n");
    const sources =
      (cited.length ? `\n\n**Sources cited**\n${fmt(cited)}` : "") +
      (consulted.length ? `\n\n_${consulted.length} other search results consulted, not cited._` : "") +
      (!r.citations.length ? "\n\n_(no sources returned)_" : "");
    return `${head}${note}${warn}${proof(r)}\n\n${r.text}${sources}`;
  });

  return (withHeader ? [header, ...sections] : [`# Job ${jobId}`, ...sections]).join("\n\n---\n\n");
}

/** Search proof reported by the provider itself (direct routes only). */
function proof(r: TaskResult): string {
  if (r.route === "xai") {
    const lines = [`**Search proof (xAI):** ${r.webSearches ?? 0} web searches · ${r.xSearches ?? 0} X searches · ${r.xPostsFetched ?? 0} X posts fetched`];
    if (r.xSearches === 0) lines.push("_No X search ran for this pass: Grok chose web only._");
    if (r.queries?.length) lines.push(r.queries.slice(0, 15).map((q) => `- ${q}`).join("\n"));
    return "\n\n" + lines.join("\n");
  }
  if (r.route === "openai") {
    const qs = r.queries ?? [];
    const pages = r.citations.length;
    return `\n\n**Search proof (OpenAI):** ${r.webSearches ?? 0} web searches · ${pages} pages returned${qs.length ? "\n" + qs.slice(0, 15).map((q) => `- ${q}`).join("\n") : ""}`;
  }
  if (r.route === "google") {
    const qs = r.queries ?? [];
    return `\n\n**Search proof (Google):** ${qs.length} Google queries${qs.length ? "\n" + qs.slice(0, 15).map((q) => `- ${q}`).join("\n") : ""}`;
  }
  return "";
}
