import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { failedTask, optKey, registerTools, runTask, settingsFrom, routes, VERSION, type JobOutput, type JobParams, type JobRunner, type TaskResult } from "./core";
import { AudioError, deleteFile, handleUpload, INGEST_BUDGET_MS, ingestUrl, type AudioFile } from "./audio";
import { handleMusicDownload, ingestMusic, LYRIA_TIMEOUT_MS } from "./music";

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
    // listen_audio: links are downloaded and handed to Google first, one step each, then every model gets the same files.
    // A failed download is returned, not thrown: a thrown step error reaches the caller without its message.
    let tasks = p.tasks;
    const fetched: string[] = [];
    let audioError: string | undefined;
    if (p.audio) {
      // One link at a time: each download holds a connection and may be buffered in memory before its upload.
      const got: Array<AudioFile | { error: string }> = [];
      for (const [i, a] of p.audio.entries()) {
        if (a.file) {
          got.push(a.file);
          continue;
        }
        // The step allows a minute more than the budget ingestUrl gives itself; should it still be cut, say so.
        const r = await step
          .do(`fetch-audio-${i + 1}`, { retries: { limit: 0, delay: 0 }, timeout: INGEST_BUDGET_MS + 60_000 }, async (): Promise<AudioFile | { error: string }> => {
            try {
              return a.musicId ? await ingestMusic(s.geminiKey ?? "", a.musicId, a.label) : await ingestUrl(s.geminiKey ?? "", a.url ?? "", a.label, p.ownHost);
            } catch (e) {
              // Only our own messages are kept: they never carry the link's query string.
              return { error: `${a.label}: ${e instanceof AudioError ? e.message : "download or upload failed"}` };
            }
          })
          .catch((): { error: string } => ({ error: `${a.label}: the download step was interrupted` }));
        if ("name" in r) fetched.push(r.name);
        got.push(r);
      }
      const errors = got.flatMap((g) => ("error" in g ? [g.error] : []));
      if (errors.length) audioError = `Audio not available, no model was called. ${errors.join(" · ")}`;
      else tasks = tasks.map((t) => ({ ...t, audio: got as AudioFile[] }));
    }
    const failure = audioError;
    const results = failure
      ? tasks.map((t) => failedTask(t, failure))
      : await Promise.all(
          tasks.map((t) =>
            // No retries after a failure: a retry would bill the model a second time (Lyria bills per request).
            // This does not cover a restart of the Workflows engine, which re-runs a step in progress from its start:
            // rare, but a pass, Lyria included, can then be sent twice.
            // The step allows the model's own timeout plus 90 s: a direct call and an OpenRouter refusal may each fail
            // for up to 30 s before the last fallback starts. A pass that is still cut becomes a failed pass: the job
            // ends, the other passes already paid for are kept, and the fetched files are still deleted below.
            step
              .do(`call-${t.id}`, { retries: { limit: 0, delay: 0 }, timeout: (t.mode === "music" ? LYRIA_TIMEOUT_MS : s.timeoutMs) + 90_000 }, async (): Promise<TaskResult> => runTask(s, t))
              .catch((): TaskResult => failedTask(t, `the model step was interrupted (timeout)${t.mode === "music" ? "; Google may still have billed this request" : ""}`)),
          ),
        );
    // Files that came from a link are not reusable (no ref was given out): remove them from Google now.
    // Except the reference of a piece of music: Google needs it for later retouches, and deletes it itself after 48 h.
    if (fetched.length && s.geminiKey && !p.tasks.some((t) => t.mode === "music")) {
      const key = s.geminiKey;
      // Best effort: the answers are already paid for, a failed clean-up must not lose them (Google deletes after 48 h anyway).
      await step
        .do("delete-fetched-audio", { retries: { limit: 0, delay: 0 }, timeout: 60_000 }, async () => {
          await Promise.all(fetched.map((name) => deleteFile(key, name)));
        })
        .catch(() => {});
    }
    return { brief: p.brief, ...(p.draft ? { draft: p.draft } : {}), ...(p.role ? { role: p.role } : {}), results };
  }
}

function workflowRunner(env: Env): JobRunner {
  return {
    // Cloudflare refuses Workflow parameters over 1 MiB; every pass carries its own copy of the brief and the draft.
    maxParamsBytes: 1_000_000,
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

function createServer(env: Env, origin: string) {
  const server = new McpServer({ name: "second-opinion", version: VERSION });
  registerTools(server, workflowRunner(env), () => settingsFrom(env), { origin, secret: env.MCP_TOKEN });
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
    // Audio uploads: the signed, 15-minute link in the path is the authorization (see src/audio.ts).
    if (pathname.startsWith("/upload/")) {
      if (!env.MCP_TOKEN || env.MCP_TOKEN.length < 24) return new Response("Unauthorized", { status: 401 });
      const geminiKey = optKey(env.GEMINI_API_KEY);
      return handleUpload(request, { secret: env.MCP_TOKEN, ...(geminiKey ? { geminiKey } : {}) });
    }
    // Music downloads: same principle, the signed link in the path is the authorization (see src/music.ts).
    if (pathname.startsWith("/music/")) {
      if (!env.MCP_TOKEN || env.MCP_TOKEN.length < 24) return new Response("Unauthorized", { status: 401 });
      const geminiKey = optKey(env.GEMINI_API_KEY);
      return handleMusicDownload(request, { secret: env.MCP_TOKEN, ...(geminiKey ? { geminiKey } : {}) });
    }
    if (!pathname.startsWith("/mcp")) return new Response("Not found", { status: 404 });

    const authed = authorize(request, env);
    if (!authed) return new Response("Unauthorized", { status: 401 });
    return createMcpHandler(() => createServer(env, u.origin), { route: "/mcp" })(authed, env, ctx);
  },
} satisfies ExportedHandler<Env>;
