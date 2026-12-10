import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerTools, runTask, settingsFrom, routes, VERSION, type JobOutput, type JobParams, type JobRunner, type TaskResult } from "./core";

// Cloudflare Worker version (remote MCP, for claude.ai and Claude Code). The local Claude Desktop
// extension is src/local.ts; both share src/core.ts.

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

// --- Durable job: one step per task, in parallel -----------------------------

export class OpinionJob extends WorkflowEntrypoint<Env, JobParams> {
  async run(event: WorkflowEvent<JobParams>, step: WorkflowStep): Promise<JobOutput> {
    const p = event.payload;
    const s = settingsFrom(this.env);
    const results = await Promise.all(
      p.tasks.map((t) =>
        // No retries: a retry would bill the model a second time.
        step.do(`call-${t.id}`, { retries: { limit: 0, delay: 0 }, timeout: s.timeoutMs + 30_000 }, async (): Promise<TaskResult> => runTask(s, t)),
      ),
    );
    return { brief: p.brief, ...(p.draft ? { draft: p.draft } : {}), ...(p.role ? { role: p.role } : {}), results };
  }
}

function workflowRunner(env: Env): JobRunner {
  return {
    async start(jobId, params) {
      await env.JOBS.create({ id: jobId, params });
    },
    async state(jobId) {
      let s;
      try {
        s = await (await env.JOBS.get(jobId)).status();
      } catch {
        return { status: "unknown" };
      }
      if (s.status === "complete") return { status: "complete", output: s.output as JobOutput };
      if (s.status === "errored" || s.status === "terminated") return { status: "errored", error: `${s.status}: ${s.error?.message ?? "unknown error"}` };
      return { status: "running" };
    },
  };
}

function createServer(env: Env) {
  const server = new McpServer({ name: "second-opinion", version: VERSION });
  registerTools(server, workflowRunner(env), () => settingsFrom(env));
  return server;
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
        `ok second-opinion ${VERSION} (challenge tool, search forced; ${routes(settingsFrom(env))}, challenge openai=${settingsFrom(env).openaiDefault})`,
      );
    if (!pathname.startsWith("/mcp")) return new Response("Not found", { status: 404 });

    const authed = authorize(request, env);
    if (!authed) return new Response("Unauthorized", { status: 401 });
    return createMcpHandler(() => createServer(env), { route: "/mcp" })(authed, env, ctx);
  },
} satisfies ExportedHandler<Env>;
