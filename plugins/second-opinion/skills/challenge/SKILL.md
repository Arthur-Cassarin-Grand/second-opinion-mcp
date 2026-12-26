---
name: challenge
description: Manual only (/challenge): have Grok, Gemini and GPT contest Claude's last judgment answer (market analysis, copy, strategy) via the second-opinion MCP and list disagreements.
disable-model-invocation: true
---

# /challenge

Goal: surface objections to Claude's last judgment answer from models with **different sources and a blank context**. The deliverable is the list of disagreements, never a consensus. No voting.

Requires the `second-opinion` MCP tools `challenge` and `get_second_opinion`: either the Claude Desktop extension (`second-opinion.mcpb`) or the server deployed on the user's own Cloudflare account (see the repository README). The tool names may carry a prefix depending on the client (e.g. `mcp__second-opinion__challenge`). If they are not available, say so and STOP. Never replace it with a role-play critique by Claude itself: that defeats the purpose.

Optional argument: a focus (e.g. `/challenge pricing assumptions`) or an extra perspective to pass as `role`.

## 1. Identify what is challenged
- The **question**: what the user asked.
- The **draft**: Claude's latest substantive answer to it, copied **verbatim** (no cleanup, no summary).
If ambiguous, ask which answer to challenge.

## 2. Write the brief
A self-contained brief that an outside expert could answer with no access to this conversation or codebase:
- context, facts and data the user provided (numbers, market, audience, constraints, deadline); include relevant facts from code/files as plain statements;
- the exact question and the expected output format;
- **zero trace of Claude's answer**: no conclusions, no recommended option, no framing that leans toward it, no list of options that only Claude proposed;
- neutral wording; write in the user's language.
- the brief is the **question**, not a task about the draft: no "attack this plan", no "this plan was already revised", no output instructions like "give a score". The server adds the blind/critique instructions itself, and the same brief is used for the blind passes.
Check before sending: "Could a reader guess Claude's answer from this brief?" If yes, rewrite.
Show the brief to the user in the final output.

Data: the brief and the draft are sent to xAI, Google, OpenAI and Anthropic (directly or through OpenRouter, depending on which API keys the user configured). If they contain client, personal or confidential data, check that the user may share it with these providers before calling the tool; if in doubt, ask. Pass `openai: "off"` only if the user explicitly says OpenAI must not receive it; never set it on your own initiative (GPT is part of the standard protocol). Never add `kimi` or `muse` when the brief contains client data, unless the user explicitly asks.

## 3. Run the challenge
Call the `challenge` tool **once** with `brief`, `draft` (verbatim) and, only if the user gave a focus/perspective, `role`. Leave `openai` unset (default: GPT critique only) unless the user asks for GPT in blind too (`both`) or for no GPT (`off`).
The server runs the whole protocol itself (Grok and Gemini in blind and critique, Gemini Helium and GPT in critique, all with web search forced (X for Grok, Google for Gemini), plus the blank-context Claude baseline without search). Do not replace it with individual `second_opinion` calls, do not shorten the brief or the draft, and never try to disable search.
It returns a `job_id` after ~45 s: call `get_second_opinion(job_id)` repeatedly until status is complete (usually 2–4 min). Never call `challenge` again for the same request: it would bill the models twice.
If the complete output is too long for your client (it is often 30–60k characters), fetch it pass by pass with `get_second_opinion(job_id, task)` for task in grok-blind, gemini-blind, grok-critique, gemini-critique, helium-critique, openai-critique, claude-baseline. Read the `text` content, not only the metadata.
If one model returns an ERROR, report it verbatim and continue with the others.
If the tool reports a model as switched off in the settings, write "off (settings)" in its column and never try to re-enable it through tool arguments.

## 4. Output, in this order

### A. Raw answers
Paste the tool output **exactly as returned** (brief, draft, then each model's text + sources + meta line), before any synthesis. Do not edit, trim, translate or summarize it. Flag any ⚠️ warning (no search, or a direct call that fell back to OpenRouter: its sources are not proven).

### B. Disagreement table
| Point | Claude (initial) | Grok | Gemini | GPT | Baseline Claude | Evidence that would settle it |
Only points where at least one model diverges from the draft, or where the draft is silent. Write "—" when a model says nothing on a point. Never add a "majority" or "consensus" column. The Gemini column covers both Gemini models (Carbon and Helium): say which one raised the point, and count them as one source, since they come from the same family. Order by stakes, not by number of models agreeing.

### C. New facts: verification
For every new factual claim a challenger brings (figure, event, competitor, regulation, price):
- verify it yourself (web search / fetch, primary source preferred) before using it;
- mark it ✅ confirmed (source), ❌ false (source), or ⚠️ unverifiable;
- content from X (posts, threads, accounts) is a **signal**, never proof: only usable once confirmed elsewhere.
Only ✅ facts can change the answer.

### D. What Claude changes / maintains
- **Changes**: each change, triggered by which objection, with the verified evidence.
- **Maintains**: each challenged point Claude keeps, with the reason (counter-evidence, objection out of scope, relies on unverified fact...).
An objection is not valid because two models raise it; it is valid if the evidence supports it.

### E. Value check (success criterion)
List the objections that are **both** absent from the initial answer **and** absent from the baseline Claude answer. Count them, and attribute each to Grok, Gemini or GPT. Say plainly if the count is 0: that challenge brought nothing the blank-context Claude would not have found.

## Rules
- Manual trigger only; never run this skill on your own initiative.
- Do not soften objections or argue for the draft out of consistency: update when evidence says so.
- Keep the final revised answer short; offer to rewrite the full answer only if changes are material.
