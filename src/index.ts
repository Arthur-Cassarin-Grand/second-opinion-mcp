import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { callModel, DEFAULT_MODELS, MODELS, type ModelKey, type ModelResult } from "./models";
import { buildPrompt, type Mode } from "./prompts";

const VERSION = "2.8.1";

interface Env {
  MCP_TOKEN: string;
  OPENROUTER_API_KEY: string;
  /** Optional: Grok direct on xAI (proves web vs X searches). Without it, Grok goes through OpenRouter. */
  XAI_API_KEY?: string;
  /** Optional: Gemini direct on Google AI (lists the Google queries). Without it, Gemini goes through OpenRouter. */
  GEMINI_API_KEY?: string;
  MODEL_TIMEOUT_MS?: string;
  GEMINI_SLUG?: string;
  /** Model id on the Gemini API when GEMINI_API_KEY is set, e.g. "gemini-4-carbon". */
  GEMINI_DIRECT_MODEL?: string;
  /** Optional: GPT direct on OpenAI (lists queries and pages consulted). Without it, GPT goes through OpenRouter. */
  OPENAI_API_KEY?: string;
  /** GPT passes in `challenge` by default: "off" | "critique" | "both". Default "critique". */
  CHALLENGE_OPENAI?: string;
  JOBS: Workflow<JobParams>;
}

/** One model call: a model, a pass, a prompt. */
interface Task {
  id: string; // e.g. "grok-blind", "claude-baseline"
  label: string;
  model: ModelKey;
  mode: Mode;
  system: string;
  user: string;
  search: boolean;
}

interface JobParams {
  brief: string;
  draft?: string;
  role?: string;
  tasks: Task[];
}

type TaskResult = ModelResult & { task: string; taskLabel: string; mode: Mode };

interface JobOutput {
  brief: string;
  draft?: string;
  role?: string;
  results: TaskResult[];
}

// Claude Code's HTTP transport aborts tool calls after ~60 s, whatever MCP_TOOL_TIMEOUT says.
// So model calls run in a Workflow, and tool calls wait at most WAIT_MS before returning a job id.
const WAIT_MS = 45_000;
const POLL_MS = 2_000;

// --- Durable job: one step per task, in parallel -----------------------------

export class OpinionJob extends WorkflowEntrypoint<Env, JobParams> {
  async run(event: WorkflowEvent<JobParams>, step: WorkflowStep): Promise<JobOutput> {
    const p = event.payload;
    const timeoutMs = Number(this.env.MODEL_TIMEOUT_MS) || 240_000;
    const results = await Promise.all(
      p.tasks.map((t) =>
        // No retries: a retry would bill the model a second time.
        step.do(`call-${t.id}`, { retries: { limit: 0, delay: 0 }, timeout: timeoutMs + 30_000 }, async (): Promise<TaskResult> => {
          const r = await callModel(t.model, {
            system: t.system,
            user: t.user,
            search: t.search,
            apiKey: this.env.OPENROUTER_API_KEY,
            timeoutMs,
            ...(optKey(this.env.XAI_API_KEY) ? { xaiKey: optKey(this.env.XAI_API_KEY) } : {}),
            ...(optKey(this.env.GEMINI_API_KEY) ? { geminiKey: optKey(this.env.GEMINI_API_KEY) } : {}),
            ...(this.env.GEMINI_DIRECT_MODEL ? { geminiDirectModel: this.env.GEMINI_DIRECT_MODEL } : {}),
            ...(optKey(this.env.OPENAI_API_KEY) ? { openaiKey: optKey(this.env.OPENAI_API_KEY) } : {}),
            ...(t.model === "gemini" && this.env.GEMINI_SLUG ? { slug: this.env.GEMINI_SLUG } : {}),
          });
          return { ...r, task: t.id, taskLabel: t.label, mode: t.mode };
        }),
      ),
    );
    return { brief: p.brief, ...(p.draft ? { draft: p.draft } : {}), ...(p.role ? { role: p.role } : {}), results };
  }
}

/** Optional provider keys: empty or "none" / "-" / "off" (as typed in a deploy form) means not set. */
const optKey = (v?: string) => {
  const t = v?.trim();
  return t && !/^(none|no|off|skip|-)$/i.test(t) ? t : undefined;
};

// --- Task building -------------------------------------------------------------

/** grok, gemini and openai always search: their sources are the point. */
const mustSearch = (k: ModelKey) => k === "grok" || k === "gemini" || k === "openai";

type OpenAIMode = "off" | "critique" | "both";
const OPENAI_MODES = ["off", "critique", "both"] as const;
const openaiDefault = (env: Env): OpenAIMode => (OPENAI_MODES as readonly string[]).includes(env.CHALLENGE_OPENAI ?? "") ? (env.CHALLENGE_OPENAI as OpenAIMode) : "critique";

function task(model: ModelKey, mode: Mode, brief: string, draft: string | undefined, role: string | undefined, search: boolean, id?: string, label?: string): Task {
  const s = mustSearch(model) || search;
  const { system, user } = buildPrompt(mode, brief, draft, role, s, model === "grok");
  return { id: id ?? `${model}-${mode}`, label: label ?? `${MODELS[model].label} — ${mode}`, model, mode, system, user, search: s };
}

/** The full /challenge protocol: blind + critique for each challenger, plus a blank-context Claude baseline. */
function challengeTasks(brief: string, draft: string, role: string | undefined, openai: OpenAIMode): Task[] {
  return [
    task("grok", "blind", brief, undefined, role, true),
    task("gemini", "blind", brief, undefined, role, true),
    ...(openai === "both" ? [task("openai", "blind", brief, undefined, role, true)] : []),
    task("grok", "critique", brief, draft, role, true),
    task("gemini", "critique", brief, draft, role, true),
    ...(openai !== "off" ? [task("openai", "critique", brief, draft, role, true)] : []),
    task("claude", "blind", brief, undefined, role, false, "claude-baseline", "Claude baseline (blank context, no search) — blind"),
  ];
}

// --- MCP server -----------------------------------------------------------------

const MODEL_KEYS = Object.keys(MODELS) as [ModelKey, ...ModelKey[]];
const JOB_ID = /^so-[a-f0-9-]{36}$/;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startJob(env: Env, params: JobParams) {
  const jobId = `so-${crypto.randomUUID()}`;
  await env.JOBS.create({ id: jobId, params });
  return awaitJob(env, jobId);
}

/** Waits up to WAIT_MS for the job, then returns either the results or a "still running" note. */
async function awaitJob(env: Env, jobId: string, taskFilter?: string) {
  const instance = await env.JOBS.get(jobId);
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const s = await instance.status();
    if (s.status === "complete") {
      const full = s.output as JobOutput;
      const results = taskFilter ? full.results.filter((r) => r.task === taskFilter) : full.results;
      if (!results.length) {
        return { isError: true, content: [{ type: "text" as const, text: `No task "${taskFilter}" in job ${jobId}. Tasks: ${full.results.map((r) => r.task).join(", ")}` }] };
      }
      const out = { ...full, results };
      return {
        isError: results.every((r) => !r.ok),
        content: [{ type: "text" as const, text: summary(jobId, results) + "\n\n" + render(jobId, out, !taskFilter) }],
        // No structuredContent: Claude Code shows it to the model INSTEAD of the text. Metadata is in the text header.
      };
    }
    if (s.status === "errored" || s.status === "terminated") {
      return { isError: true, content: [{ type: "text" as const, text: `Job ${jobId} ${s.status}: ${s.error?.message ?? "unknown error"}` }] };
    }
    if (Date.now() + POLL_MS > deadline) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Job ${jobId} still running (models with search take 2–4 min). Call get_second_opinion with job_id="${jobId}" to collect it, again if still running. Do NOT start a new job: it would bill the models again.`,
          },
        ],
      };
    }
    await sleep(POLL_MS);
  }
}

function createServer(env: Env) {
  const server = new McpServer({ name: "second-opinion", version: VERSION });

  const brief = z.string().min(20).max(40_000).describe("Self-contained, neutral brief. Must not contain or hint at Claude's answer.");
  const draft = z.string().max(60_000).describe("Claude's answer, verbatim.");
  const role = z.string().max(500).optional().describe("Optional expert perspective, e.g. 'CFO of a mid-size SaaS'.");

  server.registerTool(
    "challenge",
    {
      description:
        "Run the full challenge protocol in one background job: Grok (web + X search) and Gemini (Google search), each in blind mode " +
        "(answer the brief without seeing Claude's answer) and critique mode (attack the draft), GPT (web search) in critique mode, " +
        "plus a blank-context Claude baseline (blind, no search). 6 calls by default. " +
        "Waits up to 45 s, then returns a job_id: call get_second_opinion(job_id) until complete (2–4 min).",
      inputSchema: z.object({
        brief,
        draft,
        role,
        openai: z.enum(OPENAI_MODES).optional().describe("GPT passes: off, critique (default) or both. Use off when the user has not approved sending this brief to OpenAI."),
      }),
    },
    async (a) =>
      startJob(env, { brief: a.brief, draft: a.draft, ...(a.role ? { role: a.role } : {}), tasks: challengeTasks(a.brief, a.draft, a.role, a.openai ?? openaiDefault(env)) }),
  );

  server.registerTool(
    "second_opinion",
    {
      description:
        "Ad-hoc single pass (prefer `challenge` for the full protocol). mode=blind: models answer the brief without seeing Claude's answer. " +
        "mode=critique: models attack `draft`. Models: grok, gemini, openai (always search), claude, kimi, muse. " +
        "Waits up to 45 s, then returns a job_id for get_second_opinion.",
      inputSchema: z.object({
        brief,
        mode: z.enum(["blind", "critique"]),
        draft: draft.optional().describe("Claude's answer, verbatim. Required for critique."),
        models: z.array(z.enum(MODEL_KEYS)).min(1).max(5).optional().describe(`Default: ${DEFAULT_MODELS.join(", ")}`),
        search: z.boolean().optional().describe("Web search for claude/kimi/muse (default true). Ignored for grok, gemini and openai: they always search."),
        role,
      }),
    },
    async (a) => {
      if (a.mode === "critique" && !a.draft?.trim()) {
        return { isError: true, content: [{ type: "text", text: "critique mode requires `draft`." }] };
      }
      const keys = [...new Set(a.models ?? DEFAULT_MODELS)];
      const tasks = keys.map((k) => task(k, a.mode, a.brief, a.mode === "critique" ? a.draft : undefined, a.role, a.search ?? true));
      return startJob(env, { brief: a.brief, ...(a.draft ? { draft: a.draft } : {}), ...(a.role ? { role: a.role } : {}), tasks });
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
    async ({ job_id, task }) => {
      try {
        return await awaitJob(env, job_id, task);
      } catch {
        return { isError: true, content: [{ type: "text", text: `Unknown or expired job ${job_id} (jobs are kept 1 day).` }] };
      }
    },
  );

  return server;
}

function summary(jobId: string, results: TaskResult[]): string {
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

function render(jobId: string, out: JobOutput, withHeader = true): string {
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

// --- Auth ---------------------------------------------------------------------

function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

/** Accepts /mcp/<token> (Claude Desktop custom connector) or /mcp + Bearer (Claude Code). */
function authorize(request: Request, env: Env): Request | null {
  if (!env.MCP_TOKEN || env.MCP_TOKEN.length < 24) return null; // refuse to run with a weak/missing token
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
  if (m?.[1] && safeEqual(decodeURIComponent(m[1]), env.MCP_TOKEN)) {
    url.pathname = "/mcp";
    return new Request(url.toString(), request);
  }
  if (url.pathname === "/mcp") {
    const auth = request.headers.get("Authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (token && safeEqual(token, env.MCP_TOKEN)) return request;
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Tolerate a trailing slash in the configured server URL ("https://x.workers.dev/" + "/mcp").
    const u = new URL(request.url);
    if (/\/\/+/.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/{2,}/g, "/");
      request = new Request(u.toString(), request);
    }
    const { pathname } = u;
    if (pathname === "/" || pathname === "/health") return new Response(
        `ok second-opinion ${VERSION} (challenge tool, search forced; grok via ${optKey(env.XAI_API_KEY) ? "xai" : "openrouter"}, gemini via ${optKey(env.GEMINI_API_KEY) ? "google" : "openrouter"}, openai via ${optKey(env.OPENAI_API_KEY) ? "openai" : "openrouter"}, challenge openai=${openaiDefault(env)})`,
      );
    if (!pathname.startsWith("/mcp")) return new Response("Not found", { status: 404 });

    const authed = authorize(request, env);
    if (!authed) return new Response("Unauthorized", { status: 401 });
    return createMcpHandler(() => createServer(env), { route: "/mcp" })(authed, env, ctx);
  },
} satisfies ExportedHandler<Env>;
