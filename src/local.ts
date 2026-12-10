// Local version: a stdio MCP server packaged as a Claude Desktop extension (.mcpb).
// Same tools as the Cloudflare Worker; jobs run in this process instead of a Workflow.
// API keys come from the extension's settings form (manifest.json user_config → env vars).

import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { JOB_ID, registerTools, routes, runTask, settingsFrom, VERSION, type JobOutput, type JobParams, type JobRunner, type JobState, type Settings } from "./core";
import skill from "../plugins/second-opinion/skills/challenge/SKILL.md";

// stdout carries the MCP protocol: send every log line to stderr (Claude Desktop shows it in the MCP logs).
console.log = console.error;

const KEEP_MS = 24 * 3600_000;

/**
 * Jobs run as promises in this process. Finished results are also written to a private temp file,
 * so a result already paid for survives a restart of the extension; files are deleted after 1 day.
 */
export function localRunner(settings: () => Settings, dir = join(tmpdir(), "second-opinion-mcp")): JobRunner {
  const jobs = new Map<string, JobState>();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (Date.now() - statSync(p).mtimeMs > KEEP_MS) unlinkSync(p);
    }
  } catch (e) {
    console.error(`second-opinion: job cache unavailable (${(e as Error).message})`);
  }
  const file = (id: string) => join(dir, `${id}.json`);

  return {
    async start(jobId, p: JobParams) {
      jobs.set(jobId, { status: "running" });
      const s = settings();
      Promise.all(p.tasks.map((t) => runTask(s, t)))
        .then((results) => {
          const output: JobOutput = { brief: p.brief, ...(p.draft ? { draft: p.draft } : {}), ...(p.role ? { role: p.role } : {}), results };
          jobs.set(jobId, { status: "complete", output });
          try {
            writeFileSync(file(jobId), JSON.stringify(output), { mode: 0o600 });
          } catch {
            /* memory copy is enough while the process lives */
          }
        })
        .catch((e: Error) => jobs.set(jobId, { status: "errored", error: e.message }));
    },
    async state(jobId) {
      const s = jobs.get(jobId);
      if (s) return s;
      if (!JOB_ID.test(jobId)) return { status: "unknown" };
      try {
        const output = JSON.parse(readFileSync(file(jobId), "utf8")) as JobOutput;
        return { status: "complete", output };
      } catch {
        return { status: "unknown" };
      }
    },
  };
}

/** The /challenge instructions, without the skill's YAML front matter. */
const CHALLENGE_INSTRUCTIONS = skill.replace(/^---[\s\S]*?---\s*/, "");

export function createLocalServer(settings: () => Settings, runner: JobRunner) {
  const server = new McpServer({ name: "second-opinion", version: VERSION });
  registerTools(server, runner, settings);

  // In Claude Desktop, prompts appear in the "+" menu: this is the /challenge command for chat users.
  server.registerPrompt(
    "challenge",
    {
      title: "Challenge Claude's last answer",
      description: "Have Grok, Gemini and GPT contest Claude's last judgment answer, then list the disagreements.",
      argsSchema: z.object({ focus: z.string().optional().describe("Optional focus or expert perspective, e.g. 'pricing assumptions'.") }),
    },
    ({ focus }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Run /challenge on your last substantive answer in this conversation${focus ? `, focus: ${focus}` : ""}. Follow these instructions exactly:\n\n${CHALLENGE_INSTRUCTIONS}`,
          },
        },
      ],
    }),
  );
  return server;
}

const isMain = process.argv[1] && /server[\\/]index\.c?js$|local\.(ts|c?js)$/.test(process.argv[1]);
if (isMain) {
  const settings = () => settingsFrom(process.env);
  const s = settings();
  if (!s.openrouterKey) console.error("second-opinion: OPENROUTER_API_KEY is missing — set it in the extension's settings.");
  console.error(`second-opinion ${VERSION} (local): ${routes(s)}, challenge openai=${s.openaiDefault}`);
  const runner = localRunner(settings);
  serveStdio(() => createLocalServer(settings, runner));
}
