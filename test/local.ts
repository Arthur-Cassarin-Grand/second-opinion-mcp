// Tests for the local Claude Desktop extension: settings from the form, the in-process job runner, the disk cache.
import { mkdtempSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitJob, challengeTasks, EXTRAS, isOff, MODEL_OVERRIDES, optKey, registerTools, runTask, task, toDirectId, toSlug, routes, settingsFrom, withOverrides, type JobParams, type Settings } from "../src/core";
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
check("checked extras add a critique pass each", ext.includes("kimi-critique") && ext.includes("deepseek-critique") && !ext.some((t) => t.startsWith("qwen")) && ext.length === 9, ext);
const CN = ["moonshotai", "alibaba", "deepseek", "baidu", "novita", "siliconflow", "nex-agi"];
for (const k of EXTRAS) {
  const p = MODELS[k].provider as { only?: string[] } | undefined;
  check(`${k}: pinned to an allow-list of hosts, none in China/SG`, !!p?.only?.length && !p.only.some((h) => CN.includes(h)), p);
}
const noGpt = settingsFrom({ OPENROUTER_API_KEY: "k", ENABLE_GPT: "false", ENABLE_CLAUDE_BASELINE: "false", ENABLE_GROK: "true" });
check("unchecked GPT and baseline are disabled", noGpt.disabled.join(",") === "openai,claude,kimi,deepseek,qwen,mistral", noGpt.disabled);
check("routes line shows disabled models", routes(noGpt).endsWith("disabled: openai, claude, kimi, deepseek, qwen, mistral"), routes(noGpt));
const both = challengeTasks("A neutral brief of at least twenty characters.", "d", undefined, "both", noGpt.disabled).map((t) => t.id);
check("unchecked GPT wins over openai=both: no GPT pass, no baseline", both.join(",") === "grok-blind,gemini-blind,grok-critique,gemini-critique,helium-critique", both);
check("all on: 7 default passes + 4 extra critiques", challengeTasks("A neutral brief of at least twenty characters.", "d", undefined, "critique", []).length === 11);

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

const s: Settings = { ...empty, timeoutMs: 5_000 }; // extras off: the 7 default passes
const dir = mkdtempSync(join(tmpdir(), "so-test-"));
const runner = localRunner(() => s, dir);
const jobId = `so-${crypto.randomUUID()}`;
const tasks = challengeTasks("A neutral brief of at least twenty characters.", "Claude's draft", undefined, "critique", s.disabled);
await runner.start(jobId, { brief: "A neutral brief of at least twenty characters.", draft: "Claude's draft", tasks });
check("job is running right after start", (await runner.state(jobId)).status === "running");

const res = await awaitJob(runner, jobId, undefined, undefined, 5_000);
const text = res.content[0]?.text ?? "";
check("7 passes run, all ok", calls === 7 && !res.isError, { calls, isError: res.isError });
check("output has every pass and the brief", ["grok-blind", "gemini-blind", "grok-critique", "gemini-critique", "helium-critique", "openai-critique", "claude-baseline"].every((t) => text.includes(`| ${t} |`)) && text.includes("## Brief sent"), text.slice(0, 400));
check("total cost summed", text.includes("total 0.070 $"), text.slice(0, 120));

const f = join(dir, `${jobId}.json`);
check("result cached on disk, private", existsSync(f) && (statSync(f).mode & 0o777) === 0o600, existsSync(f) ? (statSync(f).mode & 0o777).toString(8) : "missing");
check("cache holds the results", (JSON.parse(readFileSync(f, "utf8")) as { results: unknown[] }).results.length === 7);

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

// --- model chosen per call (model_overrides) ---
const B = "A neutral brief of at least twenty characters.";
check("model_overrides: valid Grok id accepted, absent is fine", MODEL_OVERRIDES.safeParse({ grok: "grok-4.3" }).success && MODEL_OVERRIDES.safeParse({}).success && MODEL_OVERRIDES.optional().safeParse(undefined).success);
check("model_overrides: bad id refused (MODEL_ID)", !MODEL_OVERRIDES.safeParse({ grok: "grok 4.3; rm -rf /" }).success && !MODEL_OVERRIDES.safeParse({ grok: "" }).success && !MODEL_OVERRIDES.safeParse({ grok: "a/b/c" }).success);
check("model_overrides: a slug of another vendor is refused for Grok (it would reach a model the user may have switched off)", !MODEL_OVERRIDES.safeParse({ grok: "openai/gpt-6.2-astra" }).success && !MODEL_OVERRIDES.safeParse({ grok: "deepseek/deepseek-v4-pro" }).success && !MODEL_OVERRIDES.safeParse({ grok: "gpt-6.2-astra" }).success && MODEL_OVERRIDES.safeParse({ grok: "x-ai/grok-4.3" }).success);
check("model_overrides: other models and unknown keys refused", !MODEL_OVERRIDES.safeParse({ gemini: "gemini-4-carbon" }).success && !MODEL_OVERRIDES.safeParse({ grok: "grok-4.3", foo: "x" }).success);
const plain = challengeTasks(B, "d", undefined, "critique", empty.disabled);
check("no override: no task carries a model id (Grok stays on the default)", plain.length === 7 && plain.every((t) => t.modelId === undefined), plain.map((t) => [t.id, t.modelId]));
const ov = challengeTasks(B, "d", undefined, "critique", empty.disabled, { grok: "grok-4.3" });
check("challenge override: both Grok passes get grok-4.3, the others nothing", ov.filter((t) => t.modelId === "grok-4.3").map((t) => t.id).join(",") === "grok-blind,grok-critique" && ov.filter((t) => t.model !== "grok").every((t) => t.modelId === undefined), ov.map((t) => [t.id, t.modelId]));
check("override ignored when Grok is switched off", challengeTasks(B, "d", undefined, "critique", ["grok", ...empty.disabled], { grok: "grok-4.3" }).every((t) => t.model !== "grok" && !t.modelId));
const so = withOverrides([task("grok", "blind", B, undefined, undefined, true), task("gemini", "blind", B, undefined, undefined, true)], { grok: "grok-4.3" });
check("second_opinion override: only the Grok task", so[0]?.modelId === "grok-4.3" && so[1]?.modelId === undefined, so);

asked.length = 0;
const g47 = await runTask({ ...empty, timeoutMs: 5_000 }, plain[0]!);
check("no override: grok-4.7 is called (OpenRouter)", asked.join(",") === "x-ai/grok-4.7" && g47.ok && g47.taskLabel === "Grok 4.7 — blind", { asked, label: g47.taskLabel });
asked.length = 0;
const g43 = await runTask({ ...empty, timeoutMs: 5_000 }, ov[0]!);
check("override: grok-4.3 is called (OpenRouter), named in the output", asked.join(",") === "x-ai/grok-4.3" && g43.ok && g43.taskLabel === "grok-4.3 — blind" && g43.slug === "x-ai/grok-4.3" && !g43.note, { asked, label: g43.taskLabel, slug: g43.slug });
asked.length = 0;
const won = await runTask({ ...empty, models: { grok: "grok-4.5" }, timeoutMs: 5_000 }, ov[0]!);
check("override wins over the MODEL_GROK setting", asked.join(",") === "x-ai/grok-4.3" && won.ok, asked);
asked.length = 0;
const gbad = await runTask({ ...empty, timeoutMs: 5_000 }, { ...plain[0]!, modelId: "bad-model-1" });
check("refused override: falls back to grok-4.7 with a warning", asked.join(",") === "x-ai/bad-model-1,x-ai/grok-4.7" && gbad.ok && (gbad.note ?? "").includes("model_overrides"), { asked, note: gbad.note });

// xAI direct route: the model id sent to api.x.ai
const realFetch = globalThis.fetch;
const xaiAsked: string[] = [];
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
  xaiAsked.push(`${new URL(String(url)).host}:${body.model}`);
  return new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "xai answer", annotations: [] }] }], usage: { cost_in_usd_ticks: 1e8 } }), { status: 200 });
}) as typeof fetch;
const x47 = await runTask({ ...full, timeoutMs: 5_000 }, plain[0]!);
const x43 = await runTask({ ...full, timeoutMs: 5_000 }, ov[0]!);
check("xAI direct: grok-4.7 by default, grok-4.3 with the override", xaiAsked.join(",") === "api.x.ai:grok-4.7,api.x.ai:grok-4.3" && x47.slug === "xai/grok-4.7" && x43.slug === "xai/grok-4.3" && x43.route === "xai", { xaiAsked, s47: x47.slug, s43: x43.slug });
globalThis.fetch = realFetch;

// The tools themselves: schema exposed, argument carried into the job.
type Reg = { cfg: { inputSchema: { safeParse(v: unknown): { success: boolean } } }; handler: (a: unknown, ctx: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
const tools: Record<string, Reg> = {};
const started: JobParams[] = [];
registerTools(
  { registerTool: (name: string, cfg: Reg["cfg"], handler: Reg["handler"]) => void (tools[name] = { cfg, handler }) } as never,
  { start: async (_id, p) => void started.push(p), state: async () => ({ status: "errored", error: "stub" }) },
  () => empty,
);
for (const name of ["challenge", "second_opinion"]) {
  const base = name === "challenge" ? { brief: B, draft: "d" } : { brief: B, mode: "blind" };
  const sch = tools[name]!.cfg.inputSchema;
  check(`${name} schema: model_overrides optional, validated`, sch.safeParse(base).success && sch.safeParse({ ...base, model_overrides: { grok: "grok-4.3" } }).success && !sch.safeParse({ ...base, model_overrides: { grok: "no spaces allowed" } }).success);
  started.length = 0;
  await tools[name]!.handler(base, undefined);
  await tools[name]!.handler({ ...base, model_overrides: { grok: "grok-4.3" } }, undefined);
  const ids = (p?: JobParams) => (p?.tasks ?? []).filter((t) => t.model === "grok").map((t) => t.modelId ?? "default");
  check(`${name} tool: default without the argument, grok-4.3 with it`, started.length === 2 && ids(started[0]).every((i) => i === "default") && ids(started[0]).length >= 1 && ids(started[1]).every((i) => i === "grok-4.3") && ids(started[1]).length === ids(started[0]).length, started.map(ids));
}

// --- Gemini Carbon + Helium ---
const offIds = (env: Record<string, string>) => settingsFrom({ OPENROUTER_API_KEY: "k", ...env }).disabled.filter((k) => k === "gemini" || k === "helium").join(",");
check("Gemini off turns Helium off too; Helium can be off alone", offIds({ ENABLE_GEMINI: "false" }) === "gemini,helium" && offIds({ ENABLE_HELIUM: "false" }) === "helium" && offIds({}) === "");

// A job whose parameters exceed what the runner can take is refused with a readable message, before anything starts.
{
  const big: JobParams[] = [];
  const t2: Record<string, Reg> = {};
  registerTools(
    { registerTool: (name: string, cfg: Reg["cfg"], handler: Reg["handler"]) => void (t2[name] = { cfg, handler }) } as never,
    { maxParamsBytes: 1_000_000, start: async (_id, p) => void big.push(p), state: async () => ({ status: "errored", error: "stub" }) },
    () => settingsFrom({ OPENROUTER_API_KEY: "k", ENABLE_KIMI: "true", ENABLE_DEEPSEEK: "true", ENABLE_QWEN: "true", ENABLE_MISTRAL: "true" }),
  );
  const huge = await t2.challenge!.handler({ brief: "b".repeat(40_000), draft: "d".repeat(60_000) }, undefined);
  check("oversized job: refused with the size and the limit, nothing started", huge.isError === true && huge.content[0]!.text.includes("Nothing was started or billed") && big.length === 0, huge.content[0]?.text);
  await t2.challenge!.handler({ brief: B, draft: "d" }, undefined);
  check("ordinary job on the same runner still starts", big.length === 1 && big[0]!.tasks.length === 11, big[0]?.tasks.length);
}

console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
