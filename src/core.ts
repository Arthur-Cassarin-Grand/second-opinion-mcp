// Shared by both servers: the Cloudflare Worker (src/index.ts) and the local Claude Desktop extension (src/local.ts).
// Only the job runner differs: a Workflow on Cloudflare, an in-process promise locally.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callModel, DEFAULT_MODELS, MODELS, type ModelKey, type ModelResult } from "./models";
import { buildPrompt, type Mode } from "./prompts";
import {
  AUDIO_FORMATS, callGeminiAudio, checkAudioUrl, DEFAULT_LISTEN_MODEL, GEMINI_ID, labelFromUrl, LISTEN_SYSTEM, MAX_AUDIO_BYTES, MAX_AUDIO_FILES, MAX_LISTEN_MODELS, mb, sign, UPLOAD_TTL_MS, verify,
  AudioError, type AudioFile, type AudioSource, type FileRef, type MusicRef,
} from "./audio";
import { callLyria, isLyriaReference, LYRIA_MODEL, LYRIA_PRICE_USD, MUSIC_LINK_TTL_MS, type MusicResult } from "./music";

export const VERSION = "2.11.1";

/** One model call: a model, a pass, a prompt. */
export interface Task {
  id: string; // e.g. "grok-blind", "claude-baseline"
  label: string;
  model: ModelKey;
  mode: TaskMode;
  system: string;
  user: string;
  search: boolean;
  /** Model id chosen for this call only (tool argument `model_overrides`). Wins over the settings. */
  modelId?: string;
  /** mode "listen": the files Gemini listens to, already held by Google. Mode "music": the one reference, if any. */
  audio?: AudioFile[];
  /** mode "music": Google's interaction id of the piece to retouch. */
  previousId?: string;
}

/** "listen" = Gemini reviews audio files (tool `listen_audio`); "music" = Lyria creates or retouches a piece (tool `create_music`). */
export type TaskMode = Mode | "listen" | "music";

export interface JobParams {
  brief: string;
  draft?: string;
  role?: string;
  tasks: Task[];
  /** `listen_audio`: the runner turns links into files, then gives the files to every task. */
  audio?: AudioSource[];
  /** This server's host name: a link, or a redirect, that points back to it is refused. */
  ownHost?: string;
}

export type TaskResult = ModelResult & { task: string; taskLabel: string; mode: TaskMode; music?: MusicResult["music"] };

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
  /** Largest job parameters the runner can take, in bytes of JSON. Unset = no limit. */
  maxParamsBytes?: number;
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
export const CHALLENGERS: ModelKey[] = ["grok", "gemini", "helium", "openai", ...EXTRAS];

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
  /** Turns off only the Gemini Helium critique. ENABLE_GEMINI=false turns off both Gemini models. */
  ENABLE_HELIUM?: string;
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
        ["helium", isOff(env.ENABLE_GEMINI) ? env.ENABLE_GEMINI : env.ENABLE_HELIUM],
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
const VENDOR: Record<ModelKey, string> = { grok: "x-ai", gemini: "google", helium: "google", openai: "openai", claude: "anthropic", kimi: "moonshotai", deepseek: "deepseek", qwen: "qwen", mistral: "mistralai", muse: "meta" };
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
  if (t.mode === "music") {
    const ref = t.audio?.[0];
    const r = await callLyria({ key: s.geminiKey ?? "", prompt: t.user, ...(ref ? { reference: ref } : {}), ...(t.previousId ? { previousId: t.previousId } : {}) });
    return { ...r, task: t.id, taskLabel: t.label, mode: t.mode };
  }
  if (t.mode === "listen") {
    // Google direct only, and no fallback to another model: the point is to compare the models asked.
    const r = await callGeminiAudio({ key: s.geminiKey ?? "", model: t.modelId ?? DEFAULT_LISTEN_MODEL, system: t.system, question: t.user, files: t.audio ?? [], timeoutMs: s.timeoutMs });
    return { ...r, task: t.id, taskLabel: t.label, mode: t.mode };
  }
  const custom = t.modelId ?? s.models[t.model];
  if (!custom) return runOnce(s, t);
  const r = await runOnce(s, t, custom);
  // A wrong or retired model name fails fast: rerun with the built-in model rather than lose the pass.
  if (r.ok || /^timeout/.test(r.error ?? "") || r.latencyMs > 30_000) return { ...r, taskLabel: t.label.replace(MODELS[t.model].label, custom) };
  const fb = await runOnce(s, t);
  return {
    ...fb,
    note:
      (t.modelId
        ? `Model "${custom}" asked in model_overrides failed (${(r.error ?? "").slice(0, 160)}); this pass used the default model instead. Check the model name.`
        : `Model "${custom}" chosen in the settings failed (${(r.error ?? "").slice(0, 160)}); this pass used the default model instead. Fix the model name in the extension settings.`) + (fb.note ? ` ${fb.note}` : ""),
  };
}

/** A pass that could not run at all (e.g. its audio could not be fetched). */
export const failedTask = (t: Task, error: string): TaskResult => ({
  model: t.model, label: t.label, slug: t.modelId ? `google/${t.modelId}` : MODELS[t.model].slug, ok: false, text: "", citations: [], searchCalls: 0, latencyMs: 0, error, task: t.id, taskLabel: t.label, mode: t.mode,
});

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
export const mustSearch = (k: ModelKey) => k === "grok" || k === "gemini" || k === "helium" || k === "openai" || EXTRAS.includes(k);

export function task(model: ModelKey, mode: Mode, brief: string, draft: string | undefined, role: string | undefined, search: boolean, id?: string, label?: string, modelId?: string): Task {
  const s = mustSearch(model) || search;
  const { system, user } = buildPrompt(mode, brief, draft, role, s, model === "grok");
  return { id: id ?? `${model}-${mode}`, label: label ?? `${MODELS[model].label} — ${mode}`, model, mode, system, user, search: s, ...(modelId ? { modelId } : {}) };
}

/** Per-call model choice (tool argument). Only Grok for now; ids are checked with MODEL_ID. Unknown keys are refused. */
export const MODEL_OVERRIDES = z.strictObject({
  // A Grok id only: any other slug would send the brief to a vendor the user may have switched off.
  grok: z.string().max(80).regex(/^(x-ai\/)?grok-[a-z0-9][a-z0-9._-]*$/i).optional().describe('Grok model id for this call only, e.g. "grok-4.3". Default: grok-4.7.'),
});
export type ModelOverrides = z.infer<typeof MODEL_OVERRIDES>;

/** Applies the per-call model ids to the tasks of the models they name. */
export const withOverrides = (tasks: Task[], o: ModelOverrides = {}): Task[] =>
  tasks.map((t) => {
    const id = (o as Partial<Record<ModelKey, string>>)[t.model];
    return id ? { ...t, modelId: id } : t;
  });

/** The full /challenge protocol: blind + critique for each challenger, plus a blank-context Claude baseline. */
export function challengeTasks(brief: string, draft: string, role: string | undefined, openai: OpenAIMode, disabled: readonly ModelKey[] = [], overrides: ModelOverrides = {}): Task[] {
  const all = [
    task("grok", "blind", brief, undefined, role, true),
    task("gemini", "blind", brief, undefined, role, true),
    ...(openai === "both" ? [task("openai", "blind", brief, undefined, role, true)] : []),
    task("grok", "critique", brief, draft, role, true),
    task("gemini", "critique", brief, draft, role, true),
    task("helium", "critique", brief, draft, role, true),
    ...(openai !== "off" ? [task("openai", "critique", brief, draft, role, true)] : []),
    ...EXTRAS.map((k) => task(k, "critique", brief, draft, role, true)),
    task("claude", "blind", brief, undefined, role, false, "claude-baseline", "Claude baseline (blank context, no search) — blind"),
  ];
  return withOverrides(all.filter((t) => !disabled.includes(t.model)), overrides);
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
export async function awaitJob(runner: JobRunner, jobId: string, taskFilter?: string, onTick?: Progress, waitMs = WAIT_MS, finish?: (results: TaskResult[]) => Promise<TaskResult[]>, justStarted = false): Promise<ToolResult> {
  const started = Date.now();
  const deadline = started + waitMs;
  for (;;) {
    const s = await runner.state(jobId);
    if (s.status === "complete") {
      const full = s.output;
      const picked = taskFilter ? full.results.filter((r) => r.task === taskFilter) : full.results;
      // `finish` adds what only the server that answers knows (signed download links).
      const results = finish ? await finish(picked) : picked;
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
    // A job this very call created exists: a status read that fails is a job still starting, not a lost one.
    // Saying "unknown" would invite a second start, and a second bill.
    if (s.status === "unknown" && !justStarted) return { isError: true, content: [{ type: "text", text: `Unknown or expired job ${jobId} (jobs are kept 1 day).` }] };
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

/** Where this server receives uploads, and the secret that signs its links. Only the Worker has one. */
export interface AudioHost {
  origin: string;
  secret: string;
}

/** The tasks of one `listen_audio` call: one pass per model, same files and question. */
export const listenTasks = (question: string, models: readonly string[]): Task[] =>
  [...new Set(models)].map((m) => ({ id: `listen-${m}`, label: `${m} — listen`, model: "gemini", mode: "listen", system: LISTEN_SYSTEM, user: question, search: false, modelId: m }));

export function registerTools(server: McpServer, runner: JobRunner, settings: () => Settings, audioHost?: AudioHost) {
  const brief = z.string().min(20).max(40_000).describe("Self-contained, neutral brief. Must not contain or hint at Claude's answer.");
  const draft = z.string().max(60_000).describe("Claude's answer, verbatim.");
  const role = z.string().max(500).optional().describe("Optional expert perspective, e.g. 'CFO of a mid-size SaaS'.");
  const model_overrides = MODEL_OVERRIDES.optional().describe('Optional model choice for this call only, e.g. {"grok": "grok-4.3"}. Leave unset unless the user asked for a specific model version: the default models are used (Grok 4.7).');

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

  // A piece created by Lyria: the link and the reference are signed when the result is collected, with this server's secret.
  const finish = audioHost
    ? (results: TaskResult[]) =>
        Promise.all(
          results.map(async (r) => {
            if (!r.ok || !r.music) return r;
            const token = await sign(audioHost.secret, { k: "mus", exp: Date.now() + MUSIC_LINK_TTL_MS, i: r.music.id } satisfies MusicRef);
            const ext = r.music.mime === "audio/wav" ? "wav" : "mp3";
            return {
              ...r,
              text:
                `**Download** (${r.music.mime}, ${mb(r.music.bytes)}, link valid 7 days): ${audioHost.origin}/music/${token}/lyria-4.${ext}\n\n` +
                `**music_ref**: \`${token}\` (pass it as edit_of to retouch this piece; each retouch costs $${LYRIA_PRICE_USD.toFixed(2)})\n\n` +
                `**Song plan and lyrics returned by Lyria**\n\n${r.text}`,
            };
          }),
        )
    : undefined;

  async function startJob(params: JobParams, ctx: unknown, needsOpenRouter = true): Promise<ToolResult> {
    if (needsOpenRouter && !settings().openrouterKey) {
      return { isError: true, content: [{ type: "text", text: "The OpenRouter API key is missing. In Claude Desktop: Settings, Extensions, Second opinion, Configure. On Cloudflare: set the OPENROUTER_API_KEY secret." }] };
    }
    if (runner.maxParamsBytes) {
      const size = new TextEncoder().encode(JSON.stringify(params)).length;
      if (size > runner.maxParamsBytes) {
        return {
          isError: true,
          content: [{ type: "text", text: `Too much text for one job: ${params.tasks.length} passes each carry the brief and the draft (${Math.round(size / 1000)} kB, limit ${Math.round(runner.maxParamsBytes / 1000)} kB). Shorten the brief or the draft, or run fewer passes. Nothing was started or billed.` }],
        };
      }
    }
    const jobId = `so-${crypto.randomUUID()}`;
    await runner.start(jobId, params);
    const r = await awaitJob(runner, jobId, undefined, progress(ctx), undefined, finish, true);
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
        "(answer the brief without seeing Claude's answer) and critique mode (attack the draft), Gemini Helium and GPT (web search) in critique mode, " +
        "plus a blank-context Claude baseline (blind, no search). 7 calls by default. Optional extra critics if the user checked them: Kimi, DeepSeek, Qwen, Mistral. " +
        "Waits up to 45 s, then returns a job_id: call get_second_opinion(job_id) until complete (2–4 min)." +
        offNote,
      inputSchema: z.object({
        brief,
        draft,
        role,
        openai: z.enum(OPENAI_MODES).optional().describe("GPT passes. Leave unset (default: critique, GPT is part of the standard protocol). Set off ONLY if the user explicitly asked to exclude GPT/OpenAI; both only if the user asked for a GPT blind pass too."),
        model_overrides,
      }),
    },
    async (a, ctx) => {
      const { disabled, openaiDefault } = settings();
      if (CHALLENGERS.every((k) => disabled.includes(k))) return noModel("No challenger left (Grok, Gemini, GPT).");
      const tasks = challengeTasks(a.brief, a.draft, a.role, a.openai ?? openaiDefault, disabled, a.model_overrides);
      const r = await startJob({ brief: a.brief, draft: a.draft, ...(a.role ? { role: a.role } : {}), tasks }, ctx);
      return withSkipped(r, disabled);
    },
  );

  server.registerTool(
    "second_opinion",
    {
      description:
        "Ad-hoc single pass (prefer `challenge` for the full protocol). mode=blind: models answer the brief without seeing Claude's answer. " +
        "mode=critique: models attack `draft`. Models: grok, gemini, helium (Gemini Helium), openai, kimi, deepseek, qwen, mistral (always search), claude, muse. " +
        "Waits up to 45 s, then returns a job_id for get_second_opinion." +
        offNote,
      inputSchema: z.object({
        brief,
        mode: z.enum(["blind", "critique"]),
        draft: draft.optional().describe("Claude's answer, verbatim. Required for critique."),
        models: z.array(z.enum(MODEL_KEYS)).min(1).max(5).optional().describe(`Default: ${DEFAULT_MODELS.join(", ")}`),
        search: z.boolean().optional().describe("Web search for claude/muse (default true). Ignored for the other models: they always search."),
        role,
        model_overrides,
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
      const tasks = withOverrides(keys.map((k) => task(k, a.mode, a.brief, a.mode === "critique" ? a.draft : undefined, a.role, a.search ?? true)), a.model_overrides);
      const r = await startJob({ brief: a.brief, ...(a.draft ? { draft: a.draft } : {}), ...(a.role ? { role: a.role } : {}), tasks }, ctx);
      return withSkipped(r, asked.filter((k) => disabled.includes(k)));
    },
  );

  server.registerTool(
    "get_second_opinion",
    {
      description:
        "Collect the result of a challenge or second_opinion job (with the brief and draft that were sent). Waits up to 45 s; call again if still running. " +
        "Also collects listen_audio and create_music jobs. Free: does not re-run models. If the full output is too long for your client, pass `task` (e.g. grok-blind, gemini-critique, helium-critique, claude-baseline) to get one pass at a time.",
      inputSchema: z.object({
        job_id: z.string().regex(JOB_ID),
        task: z.string().max(80).optional().describe("Return only this pass: grok-blind, gemini-blind, grok-critique, gemini-critique, helium-critique, openai-critique, claude-baseline, <model>-<mode>, or listen-<gemini model id>."),
      }),
    },
    async ({ job_id, task }, ctx) => {
      try {
        return await awaitJob(runner, job_id, task, progress(ctx), undefined, finish);
      } catch {
        return { isError: true, content: [{ type: "text", text: `Unknown or expired job ${job_id} (jobs are kept 1 day).` }] };
      }
    },
  );

  if (audioHost) registerAudioTools(server, audioHost, settings, (p, ctx) => startJob(p, ctx, false));
}

// --- Audio tools (Worker only) --------------------------------------------------

function registerAudioTools(server: McpServer, host: AudioHost, settings: () => Settings, startJob: (p: JobParams, ctx: unknown) => Promise<ToolResult>) {
  const err = (text: string): ToolResult => ({ isError: true, content: [{ type: "text", text }] });
  const noKey = "Audio review needs Gemini called directly at Google: set the GEMINI_API_KEY secret on the Worker. There is no OpenRouter fallback for audio.";
  const ownHost = new URL(host.origin).hostname;
  // The on/off switches of the settings win here too: Gemini off = no audio review; Helium off = not that model.
  const refusal = (models: readonly string[] = []): string | undefined => {
    const s = settings();
    if (s.disabled.includes("gemini")) return "Gemini is switched off in the settings (ENABLE_GEMINI): audio review is off too. Tool arguments cannot re-enable it.";
    if (!s.geminiKey) return noKey;
    if (s.disabled.includes("helium") && models.some((m) => m.includes("helium"))) return "Gemini Helium is switched off in the settings (ENABLE_HELIUM): choose another model.";
    return undefined;
  };

  server.registerTool(
    "prepare_audio_upload",
    {
      description:
        "Get a temporary upload link for audio files that sit on the machine where you run commands (the user's computer or your sandbox), when there is no https link to give to listen_audio. " +
        "Returns a curl command: each upload answers with an `audio_ref` to pass to listen_audio. The link lasts 15 minutes. Free.",
      inputSchema: z.object({}),
    },
    async () => {
      const no = refusal();
      if (no) return err(no);
      const token = await sign(host.secret, { k: "up", exp: Date.now() + UPLOAD_TTL_MS });
      const link = `${host.origin}/upload/${token}/`;
      return {
        content: [
          {
            type: "text",
            text: [
              `Upload link, valid 15 minutes. One request per file, several files allowed, ${mb(MAX_AUDIO_BYTES)} each at most. Formats: ${AUDIO_FORMATS}.`,
              "",
              "```bash",
              `curl -sS -T "<path/to/file.mp3>" "${link}"`,
              "```",
              "",
              'Each upload answers JSON with "audio_ref": pass it to listen_audio as {"ref": "<audio_ref>"}. The link ends with "/": curl adds the file name, which becomes the label (rename files that have spaces, or write a name after the "/" yourself).',
              "A ref can be reused for 46 hours. The audio is stored by Google (Gemini Files API), which deletes it after 48 hours; nothing is kept on this server.",
              `The machine that runs curl must be allowed to reach ${ownHost}. Use the link only in that command: do not show it or copy it anywhere else.`,
            ].join("\n"),
          },
        ],
      };
    },
  );

  server.registerTool(
    "listen_audio",
    {
      description:
        "Have Gemini listen to audio files (music, voices, sound effects) and answer a free question in writing, with timestamps. Several files in one call are compared with each other. " +
        "Give each file as an https link the server downloads itself (e.g. a signed ElevenLabs link), or as a ref from prepare_audio_upload for a local file. " +
        `Formats: ${AUDIO_FORMATS}. Gemini hears a mono, reduced-bitrate version: not suited to judging stereo or fine fidelity. ` +
        "Waits up to 45 s, then returns a job_id: call get_second_opinion(job_id) until complete. Billed per model listed.",
      inputSchema: z.object({
        question: z.string().min(5).max(8_000).describe("What to assess, in free text. Say what the audio is for (scene, mood, character) if it matters."),
        audio: z
          .array(
            z.strictObject({
              url: z.string().min(1).max(2_000).optional().describe("https link to the audio file. Exactly one of url, ref, music_ref."),
              ref: z.string().min(1).max(800).optional().describe("audio_ref returned by an upload made with prepare_audio_upload. Either url or ref."),
              music_ref: z.string().min(1).max(800).optional().describe("music_ref of a piece made with create_music. Use it instead of the download link, which this server does not fetch."),
              label: z.string().max(80).optional().describe("Short name used in the answer, e.g. 'theme A'. Default: the file name."),
            }),
          )
          .min(1)
          .max(MAX_AUDIO_FILES),
        models: z
          .array(z.string().max(64).regex(GEMINI_ID))
          .min(1)
          .max(MAX_LISTEN_MODELS)
          .optional()
          .describe(`Gemini model ids, one pass each, to compare them: e.g. ["gemini-4-neon", "gemini-helium", "gemini-4-carbon"]. Leave unset unless the user asked for a model: default ["${DEFAULT_LISTEN_MODEL}"].`),
      }),
    },
    async (a, ctx) => {
      const models = a.models ?? [DEFAULT_LISTEN_MODEL];
      const no = refusal(models);
      if (no) return err(no);
      const sources: AudioSource[] = [];
      const lines: string[] = [];
      for (const [i, item] of a.audio.entries()) {
        const n = `audio[${i}]`;
        if ([item.url, item.ref, item.music_ref].filter((v) => v !== undefined).length !== 1) return err(`${n}: give exactly one of url, ref or music_ref.`);
        if (item.music_ref !== undefined) {
          const m = await verify<MusicRef>(host.secret, item.music_ref, "mus");
          if (!m) return err(`${n}: this music_ref is invalid or expired (7 days). Collect the create_music job again for a fresh one.`);
          const label = item.label?.trim() || `Lyria piece ${i + 1}`;
          sources.push({ label, musicId: m.i });
          lines.push(`${i + 1}. ${label} (piece created by Lyria)`);
        } else if (item.url) {
          let u: URL;
          try {
            u = checkAudioUrl(item.url, ownHost);
          } catch (e) {
            return err(`${n}: ${e instanceof AudioError ? e.message : "not a valid URL"}.`);
          }
          const label = item.label?.trim() || labelFromUrl(u) || `audio ${i + 1}`;
          sources.push({ label, url: u.toString() });
          lines.push(`${i + 1}. ${label} (link on ${u.hostname})`);
        } else {
          const r = await verify<FileRef>(host.secret, item.ref ?? "", "ref");
          if (!r) return err(`${n}: this ref is invalid or expired (refs last 46 hours). Upload the file again with prepare_audio_upload.`);
          const label = item.label?.trim() || r.n || `audio ${i + 1}`;
          sources.push({ label, file: { label, name: r.f, mime: r.m, bytes: r.b } });
          lines.push(`${i + 1}. ${label} (uploaded file, ${r.m}, ${mb(r.b)})`);
        }
      }
      return startJob({ brief: `${a.question}\n\nAudio files:\n${lines.join("\n")}`, tasks: listenTasks(a.question, models), audio: sources, ownHost }, ctx);
    },
  );

  server.registerTool(
    "create_music",
    {
      description:
        `PAID: every call costs $${LYRIA_PRICE_USD.toFixed(2)} (Google Lyria 4), whatever the length, and so does every retouch. Call it only when the user asked for a piece or a retouch, once per request; never retry a call that returned a job_id. A rare restart of the hosting platform during the request can make Google bill it twice. ` +
        "Creates a 48 kHz stereo MP3 of about 45 s to 5 min from a text prompt (say the length, tempo, key, instruments, mood, structure). " +
        "Optional `reference`: one purely instrumental WAV or MP3 (3 s at least) to take the style from or to arrange; Google refuses any voice. " +
        "Optional `edit_of`: the music_ref of a piece made here, to retouch it (replace a passage by timestamps, extend, or add, remove or swap ONE instrument per call). " +
        "Waits up to 45 s, then returns a job_id: call get_second_opinion(job_id) until complete (up to 5 min). The result gives a download link, a music_ref and the cost. To have the piece reviewed, pass its music_ref to listen_audio (not the download link).",
      inputSchema: z.object({
        prompt: z.string().min(10).max(4_000).describe("What to compose, or for a retouch what to change and where (e.g. 'Between 0:40 and 0:55, replace the synth lead with a cello')."),
        instrumental: z.boolean().optional().describe("Default true: no vocals. Set false only if the user wants singing. Ignored for a retouch."),
        reference: z
          .strictObject({
            url: z.string().min(1).max(2_000).optional().describe("https link to the instrumental reference. Either url or ref."),
            ref: z.string().min(1).max(800).optional().describe("audio_ref from prepare_audio_upload. Either url or ref."),
          })
          .optional(),
        edit_of: z.string().min(1).max(800).optional().describe("music_ref of the piece to retouch. Not together with reference."),
      }),
    },
    async (a, ctx) => {
      const no = refusal();
      if (no) return err(no);
      if (a.edit_of !== undefined && a.reference) return err("Give either edit_of (retouch a piece made here) or reference (start from an audio file), not both.");
      let previousId: string | undefined;
      if (a.edit_of !== undefined) {
        const m = await verify<MusicRef>(host.secret, a.edit_of, "mus");
        if (!m) return err("edit_of: this music_ref is invalid or expired (7 days). Collect the job again for a fresh one, or create the piece again. Nothing was billed.");
        previousId = m.i;
      }
      const sources: AudioSource[] = [];
      let line = "";
      if (a.reference) {
        const { url, ref } = a.reference;
        if (!url === !ref) return err("reference: give either url or ref, not both and not neither.");
        if (url) {
          let u: URL;
          try {
            u = checkAudioUrl(url, ownHost);
          } catch (e) {
            return err(`reference: ${e instanceof AudioError ? e.message : "not a valid URL"}.`);
          }
          const label = labelFromUrl(u) || "reference";
          sources.push({ label, url: u.toString() });
          line = `\n\nReference: ${label} (link on ${u.hostname})`;
        } else {
          const r = await verify<FileRef>(host.secret, ref ?? "", "ref");
          if (!r) return err("reference: this ref is invalid or expired (refs last 46 hours). Upload the file again with prepare_audio_upload. Nothing was billed.");
          if (!isLyriaReference(r.m)) return err(`reference: Lyria takes WAV or MP3 only (this file is ${r.m}). Nothing was billed.`);
          sources.push({ label: r.n, file: { label: r.n, name: r.f, mime: r.m, bytes: r.b } });
          line = `\n\nReference: ${r.n} (uploaded file, ${r.m}, ${mb(r.b)})`;
        }
      }
      const prompt = previousId || a.instrumental === false ? a.prompt : `${a.prompt}\n\nInstrumental only, no vocals.`;
      const task: Task = { id: `music-${LYRIA_MODEL}`, label: `Lyria 4 — ${previousId ? "retouch" : "music"}`, model: "gemini", mode: "music", system: "", user: prompt, search: false, modelId: LYRIA_MODEL, ...(previousId ? { previousId } : {}) };
      return startJob({ brief: `${prompt}${line}${previousId ? "\n\nRetouch of an existing piece." : ""}`, tasks: [task], ...(sources.length ? { audio: sources } : {}), ownHost }, ctx);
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
    out.results.every((r) => r.mode === "music") ? "## Music request sent" : out.results.every((r) => r.mode === "listen") ? "## Question and files sent" : "## Brief sent",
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
    if (r.mode === "listen" || r.mode === "music") return `${head}${note}\n\n${r.text}`;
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
