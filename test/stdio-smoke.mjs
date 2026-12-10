// Smoke test of the packed extension's server over stdio, as Claude Desktop runs it. No model is called.
import { spawn } from "node:child_process";
const env = { ...process.env, OPENROUTER_API_KEY: "${user_config.openrouter_api_key}", XAI_API_KEY: "", GEMINI_API_KEY: "", OPENAI_API_KEY: "" };
const p = spawn(process.execPath, ["desktop/server/index.js"], { env, stdio: ["pipe", "pipe", "pipe"] });
let buf = "", err = "";
const waiters = new Map();
p.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const m = JSON.parse(line); // any non-JSON on stdout would throw here
    waiters.get(m.id)?.(m);
  }
});
p.stderr.on("data", (d) => (err += d));
let id = 0;
const rpc = (method, params) => new Promise((res) => { const i = ++id; waiters.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
let failures = 0;
const check = (n, c, x) => { console.log(`${c ? "PASS" : "FAIL"} ${n}${c ? "" : " " + JSON.stringify(x).slice(0, 500)}`); if (!c) failures++; };

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
check("initialize: server name and version", init.result?.serverInfo?.name === "second-opinion" && init.result?.serverInfo?.version === "2.9.2", init);
p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
const tools = await rpc("tools/list", {});
const names = (tools.result?.tools ?? []).map((t) => t.name).sort();
check("tools: challenge, get_second_opinion, second_opinion", names.join(",") === "challenge,get_second_opinion,second_opinion", names);
const ch = (tools.result?.tools ?? []).find((t) => t.name === "challenge");
const od = ch?.inputSchema?.properties?.openai?.description ?? "";
check("challenge: GPT on by default, off only on explicit request", od.includes("default: critique") && od.includes("ONLY if the user explicitly") && !(ch?.inputSchema?.required ?? []).includes("openai"), od);
const prompts = await rpc("prompts/list", {});
check("prompt challenge listed", (prompts.result?.prompts ?? []).some((x) => x.name === "challenge"), prompts);
const got = await rpc("prompts/get", { name: "challenge", arguments: { focus: "pricing" } });
const txt = got.result?.messages?.[0]?.content?.text ?? "";
check("prompt carries the skill without front matter", txt.includes("focus: pricing") && txt.includes("## 4. Output") && !txt.includes("disable-model-invocation"), txt.slice(0, 200));
const call = await rpc("tools/call", { name: "challenge", arguments: { brief: "A neutral brief long enough to pass.", draft: "draft" } });
check("challenge without OpenRouter key: clear error, no job", call.result?.isError === true && call.result.content[0].text.includes("OpenRouter API key is missing"), call);
const bad = await rpc("tools/call", { name: "get_second_opinion", arguments: { job_id: "so-00000000-0000-0000-0000-000000000000" } });
check("unknown job: error", bad.result?.isError === true || !!bad.error, bad);
check("startup line on stderr, routes all openrouter", err.includes("grok via openrouter, gemini via openrouter, openai via openrouter"), err);
p.kill();
console.log(failures ? `${failures} FAILED` : "ALL PASS");
process.exit(failures ? 1 : 0);
