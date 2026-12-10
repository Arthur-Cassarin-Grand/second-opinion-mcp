// Tests for the local Claude Desktop extension: settings from the form, the in-process job runner, the disk cache.
import { mkdtempSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitJob, challengeTasks, EXTRAS, isOff, optKey, runTask, task, toDirectId, toSlug, routes, settingsFrom, type Settings } from "../src/core";
import { localRunner } from "../src/local";
import { MODELS } from "../src/models";

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + JSON.stringify(extra)}`);
  if (!cond) failures++;
};

// --- settings from the extension form ---
check("optKey: unresolved placeholder is unset", optKey("${user_config.xai_api_key}") === undefined && optKey("") === undefined);
check("optKey: real key kept and trimmed", optKey("  sk-or-abc ") === "sk-or-abc" && optKey("none") === undefined);
const empty = settingsFrom({ OPENROUTER_API_KEY: "sk-or-1", XAI_API_KEY: "${user_config.xai_api_key}", GEMINI_API_KEY: "", OPENAI_API_KEY: "${user_config.openai_api_key}" });
check("OpenRouter-only: no direct key", empty.xaiKey === undefined && empty.geminiKey === undefined && empty.openaiKey === undefined, empty);
check("OpenRouter-only: all routes openrouter", routes(empty) === "grok via openrouter, gemini via openrouter, openai via openrouter, disabled: kimi, deepseek, qwen, mistral", routes(empty));
check("defaults: 240 s timeout, GPT critique", empty.timeoutMs === 240_000 && empty.openaiDefault === "critique", empty);
const full = settingsFrom({ OPENROUTER_API_KEY: "sk-or-1", XAI_API_KEY: "xai-1", GEMINI_API_KEY: "g-1", OPENAI_API_KEY: "sk-1" });
check("all keys: direct routes", routes(full).startsWith("grok via xai, gemini via google, openai via openai"), routes(full));
check("missing OpenRouter key is empty", settingsFrom({ OPENROUTER_API_KEY: "${user_config.openrouter_api_key}" }).openrouterKey === "");

// --- model checkboxes ---
check("isOff: unchecked box is off", isOff("false") && isOff(" 0 ") && isOff("no"));
check("isOff: checked, unset or placeholder stays on", !isOff("true") && !isOff(undefined) && !isOff("") && !isOff("${user_config.enable_gpt}"));
check("defaults: Grok, Gemini, GPT, Claude on; Kimi, DeepSeek, Qwen off", empty.disabled.join(",") === "kimi,deepseek,qwen,mistral", empty.disabled);
const desk = settingsFrom({ OPENROUTER_API_KEY: "k", ENABLE_GROK: "false", ENABLE_GEMINI: "false", ENABLE_GPT: "true", ENABLE_CLAUDE_BASELINE: "true", ENABLE_KIMI: "false", ENABLE_DEEPSEEK: "false", ENABLE_QWEN: "false", ENABLE_MISTRAL: "false" });
const deskTasks = challengeTasks("A neutral brief of at least twenty characters.", "d", undefined, desk.openaiDefault, desk.disabled).map((t) => t.id);
check("Desktop defaults: only GPT critique + Claude baseline", deskTasks.join(",") === "openai-critique,claude-baseline", deskTasks);
const extras = settingsFrom({ OPENROUTER_API_KEY: "k", ENABLE_KIMI: "true", ENABLE_DEEPSEEK: "true", ENABLE_QWEN: "false" });
check("checked extras are on, unchecked stay off", extras.disabled.join(",") === "qwen,mistral", extras.disabled);
const ext = challengeTasks("A neutral brief of at least twenty characters.", "d", undefined, "critique", extras.disabled).map((t) => t.id);
check("checked extras add a critique pass each", ext.includes("kimi-critique") && ext.includes("deepseek-critique") && !ext.some((t) => t.startsWith("qwen")) && ext.length === 8, ext);
const CN = ["moonshotai", "alibaba", "deepseek", "baidu", "novita", "siliconflow", "nex-agi"];
for (const k of EXTRAS) {
  const p = MODELS[k].provider as { only?: string[] } | undefined;
  check(`${k}: pinned to an allow-list of hosts, none in China/SG`, !!p?.only?.length && !p.only.some((h) => CN.includes(h)), p);
}
const noGpt = settingsFrom({ OPENROUTER_API_KEY: "k", ENABLE_GPT: "false", ENABLE_CLAUDE_BASELINE: "false", ENABLE_GROK: "true" });
check("unchecked GPT and baseline are disabled", noGpt.disabled.join(",") === "openai,claude,kimi,deepseek,qwen,mistral", noGpt.disabled);
check("routes line shows disabled models", routes(noGpt).endsWith("disabled: openai, claude, kimi, deepseek, qwen, mistral"), routes(noGpt));
const both = challengeTasks("A neutral brief of at least twenty characters.", "d", undefined, "both", noGpt.disabled).map((t) => t.id);
check("unchecked GPT wins over openai=both: no GPT pass, no baseline", both.join(",") === "grok-blind,gemini-blind,grok-critique,gemini-critique", both);
check("all on: 6 default passes + 4 extra critiques", challengeTasks("A neutral brief of at least twenty characters.", "d", undefined, "critique", []).length === 10);

// --- runner, with a fake OpenRouter that answers after a delay ---
let calls = 0;
const asked: string[] = [];
let delayMs = 50;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  calls++;
  const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
  asked.push(String(body.model));
  if (String(body.model).includes("bad-model")) return new Response('{"error":{"message":"bad-model is not a valid model ID"}}', { status: 400 });
  await new Promise((r) => setTimeout(r, delayMs));
  if (!String(url).startsWith("https://openrouter.ai/")) return new Response("unexpected host", { status: 500 });
  return new Response(
    JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: `answer from ${body.model}`, annotations: [] }] }], usage: { cost: 0.01 } }),
    { status: 200 },
  );
}) as typeof fetch;

const s: Settings = { ...empty, timeoutMs: 5_000 }; // extras off: the 6 default passes
const dir = mkdtempSync(join(tmpdir(), "so-test-"));
const runner = localRunner(() => s, dir);
const jobId = `so-${crypto.randomUUID()}`;
const tasks = challengeTasks("A neutral brief of at least twenty characters.", "Claude's draft", undefined, "critique", s.disabled);
await runner.start(jobId, { brief: "A neutral brief of at least twenty characters.", draft: "Claude's draft", tasks });
check("job is running right after start", (await runner.state(jobId)).status === "running");

const res = await awaitJob(runner, jobId, undefined, undefined, 5_000);
const text = res.content[0]?.text ?? "";
check("6 passes run, all ok", calls === 6 && !res.isError, { calls, isError: res.isError });
check("output has every pass and the brief", ["grok-blind", "gemini-blind", "grok-critique", "gemini-critique", "openai-critique", "claude-baseline"].every((t) => text.includes(`| ${t} |`)) && text.includes("## Brief sent"), text.slice(0, 400));
check("total cost summed", text.includes("total 0.060 $"), text.slice(0, 120));

const f = join(dir, `${jobId}.json`);
check("result cached on disk, private", existsSync(f) && (statSync(f).mode & 0o777) === 0o600, existsSync(f) ? (statSync(f).mode & 0o777).toString(8) : "missing");
check("cache holds the results", (JSON.parse(readFileSync(f, "utf8")) as { results: unknown[] }).results.length === 6);

// A restarted extension (new runner, empty memory) still returns the paid result, without calling models again.
const before = calls;
const restarted = localRunner(() => s, dir);
const again = await awaitJob(restarted, jobId, "grok-critique", undefined, 1_000);
check("restart: result read from disk, no new model call", calls === before && (again.content[0]?.text ?? "").includes("grok-critique") && !(again.content[0]?.text ?? "").includes("gemini-blind"), again);
check("unknown job id is an error", (await awaitJob(restarted, `so-${crypto.randomUUID()}`, undefined, undefined, 1_000)).isError === true);
check("unknown task filter is an error", (await awaitJob(restarted, jobId, "nope", undefined, 1_000)).isError === true);

// A slow job returns "still running" instead of blocking the tool call past the client timeout.
delayMs = 3_000;
const slowId = `so-${crypto.randomUUID()}`;
await runner.start(slowId, { brief: "Another neutral brief, long enough.", tasks: tasks.slice(0, 1) });
const ticks: number[] = [];
const early = await awaitJob(runner, slowId, undefined, async (ms) => void ticks.push(ms), 2_500);
check("slow job: returns job id to poll, not an error", !early.isError && (early.content[0]?.text ?? "").includes(`job_id="${slowId}"`), early);
check("slow job: progress ticks sent while waiting", ticks.length >= 1, ticks);
const late = await awaitJob(runner, slowId, undefined, undefined, 5_000);
check("slow job: completes on next poll", !late.isError && (late.content[0]?.text ?? "").includes("grok-blind"), late);

// --- model chosen in the settings ---
const custom = settingsFrom({ OPENROUTER_API_KEY: "k", MODEL_CLAUDE: " claude-fable-5.2 ", MODEL_GEMINI: "google/gemini-4-carbon", MODEL_GPT: "${user_config.model_gpt}", MODEL_QWEN: "rm -rf /; x" });
check("model names: bare id and slug kept, empty placeholder ignored", custom.models.claude === "claude-fable-5.2" && custom.models.gemini === "google/gemini-4-carbon" && custom.models.openai === undefined, custom.models);
check("model names: invalid format rejected and reported", custom.models.qwen === undefined && (custom.badModels ?? []).length === 1, custom.badModels);
check("toSlug adds the vendor prefix, toDirectId strips it", toSlug("claude", "claude-fable-5.2") === "anthropic/claude-fable-5.2" && toSlug("gemini", "google/x") === "google/x" && toDirectId("google/gemini-4-carbon") === "gemini-4-carbon");
delayMs = 0;
asked.length = 0;
const fable = await runTask({ ...custom, timeoutMs: 5_000 }, task("claude", "blind", "A neutral brief of at least twenty characters.", undefined, undefined, false, "claude-baseline", "Claude Opus 5.5 (blank context, API) — blind"));
check("custom Claude model is the one called, and named in the output", asked.join(",") === "anthropic/claude-fable-5.2" && fable.ok && fable.taskLabel.includes("claude-fable-5.2") && !fable.note, { asked, label: fable.taskLabel });
asked.length = 0;
const bad = await runTask({ ...empty, models: { claude: "bad-model-9" }, timeoutMs: 5_000 }, task("claude", "blind", "A neutral brief of at least twenty characters.", undefined, undefined, false));
check("refused model name: falls back to the default model, with a warning", asked.join(",") === "anthropic/bad-model-9,anthropic/claude-opus-5.5" && bad.ok && (bad.note ?? "").includes('Model "bad-model-9"'), { asked, note: bad.note });

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
