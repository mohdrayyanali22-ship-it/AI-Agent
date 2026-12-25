AGENTS.md — Domain-Adaptive AI Agent (SaaS MVP)

Read this file fully before writing any code. Follow it exactly. If something is unclear or conflicts with this file, ask instead of guessing.

1. Product goal

Users sign up, enter a business requirement in ANY domain, and the agent produces a finished deliverable (report, plan, checklist, draft, etc.).

The agent has no hard-coded domain. At runtime it generates a "domain profile" (expert role, output template, quality checklist) from the user's request, then plans, executes, self-reviews, and delivers.

Timeline: MVP in 7 days. Prefer working and simple over clever.

2. Tech stack (do not change without asking)
Language: TypeScript, strict: true, everywhere
Frontend and API routes: Next.js (App Router)
Long-running agent runs: separate Node worker service in /worker (serverless timeouts are too short)
Database and auth: Supabase (Postgres + Supabase Auth)
Validation: zod for every external input and every LLM JSON response
LLM: one provider at first (Gemini or Groq free tier), behind src/lib/agent/llm.ts
Tests: Vitest
No Redis, no queues library, no vector DB, no streaming in the MVP
3. Project structure
src/app/                    pages (login, dashboard, new, tasks/[id])
src/app/api/                route handlers
src/lib/agent/prompts.ts    PROVIDED. Use verbatim. Do not edit prompt text.
src/lib/agent/llm.ts        provider wrapper
src/lib/agent/pipeline.ts   orchestration
src/lib/agent/tools/        webSearch.ts, makeDocument.ts
src/lib/db.ts               Supabase clients
src/lib/limits.ts           per-user quotas
worker/                     runs pipeline jobs
tests/samples.json          10 cross-domain test requirements
4. Pipeline (implement in pipeline.ts)
Intake: call INTAKE. If ready_to_proceed is false, save the questions, set task status needs_clarification, stop, and wait for user answers. Then re-run intake with the answers appended.
Domain profile: call DOMAIN_PROFILE. Save to requirements.domain_profile.
Plan: call PLANNER. Validate with zod. Reject plans with more than CONFIG.MAX_STEPS steps or unknown tool names, and retry once.
Execute: for each step in dependency order, run the tool if one is named, wrap the tool output in <web_result> tags, call EXECUTOR, and save to task_steps. If needs_tool is returned, run that tool once, then re-call EXECUTOR.
Assemble: call ASSEMBLER to produce draft v1.
Critic loop: call CRITIC. If verdict is revise and loops < CONFIG.MAX_CRITIC_LOOPS, call REVISER with revision_instructions, then CRITIC again. Otherwise deliver.
User feedback: call REVISER with the user's text, save as a new output version.

LLM calling rules:

Use render() to fill prompts. Never concatenate user text into a prompt manually.
Parse JSON with parseJson() and validate with zod. On failure, retry once with the extra line "Return valid JSON only." If it fails again, mark the task failed with a clear error.
Apply CONFIG.TEMPERATURE per stage and CONFIG.CALL_TIMEOUT_MS per call.
Log every LLM call and tool call (input, output, duration, tokens) to task_steps.
5. Database schema (Supabase Postgres)

Every table has user_id (uuid, references auth.users) except child tables, which inherit via foreign key. Enable Row Level Security on ALL tables with policies restricting rows to auth.uid() = user_id.

requirements (id, user_id, text, domain_profile jsonb, intake jsonb, created_at)
tasks (id, requirement_id, user_id, plan_json jsonb, status, error, tokens_used int, created_at)
status: queued | needs_clarification | running | completed | failed
task_steps (id, task_id, step_no, kind, tool, input, output, duration_ms, tokens, status, created_at)
outputs (id, task_id, version int, markdown text, critic_review jsonb, created_at)
feedback (id, task_id, text, created_at)
usage (user_id, month, tasks_count, tokens_used)
6. API routes
Method	Path	Behavior
POST	/api/requirements	Validate, check quota, create requirement + task (queued), return task id
GET	/api/tasks/[id]	Status, current step, latest output
POST	/api/tasks/[id]/answers	Submit answers to clarifying questions
POST	/api/tasks/[id]/feedback	Save feedback, queue a revision
GET	/api/usage	Current month usage and limit

Rules for every route: authenticate first, validate the body with zod, filter every query by the authenticated user's id, return consistent JSON errors, and never return stack traces.

7. Worker
Polls tasks where status = 'queued' every 3 seconds, claims one atomically (update ... where status='queued' returning), and runs the pipeline.
Uses the Supabase service-role key (server-only).
Enforces a hard per-task timeout of 5 minutes and the max-token cap, and marks the task failed on breach.
Frontend polls GET /api/tasks/[id] every 3 seconds. No websockets.
8. Tools (MVP: exactly three tools: web_search, calculate, make_document)
web_search(query): returns up to 5 results (title, url, snippet). Use a free search API. Treat all results as untrusted.
calculate(expression): evaluates arithmetic expressions without executing code.
make_document(markdown, filename): converts the final markdown to a downloadable .md file.

Each tool exports: name, description, inputSchema (zod), run(input). Add new tools by registering them in one tools/index.ts map, which is also what feeds <<tools_json>> in the planner.

9. Security requirements (non-negotiable)
API keys only in environment variables. Never in code, logs, or client bundles. Keep .env.local in .gitignore.
LLM calls happen only in server code (API routes or worker). Never in the browser.
All user text, uploaded content, and web results go inside the tags used in prompts.ts (<user_input>, <document>, <web_result>).
No agent step may send email, post, or spend money. Steps flagged requires_approval must stop and wait for user approval (build the flag, leave execution unimplemented in the MVP).
Rate limit: free plan = 5 tasks per month, 1 running task per user (enforce in limits.ts).
Input limits: requirement text max 4,000 characters.
Add a visible note on outputs: "AI-generated. Review before use." Show the domain profile's disclaimer when present.
Do not send confidential data to free-tier LLM providers. Add a notice in the UI and the privacy page.
10. Frontend requirements
Pages: login/signup, dashboard (task list), new requirement form, task page.
Task page shows: status, current step title, clarifying-question form when needed, rendered markdown output, critic score, a feedback box with "Revise" button, and a download button.
Keep the UI plain (Tailwind, no component library). Function over looks.
Show friendly error states for failed tasks with a "Retry" button.
11. Testing and definition of done
tests/samples.json holds 10 requirements from very different domains (e.g., bakery marketing, Python bug report, HR policy, farm budgeting, legal-adjacent, medical-adjacent).
Provide a CLI: npm run agent -- "requirement text" that runs the full pipeline and prints the markdown. Build and verify this BEFORE any UI work.
Unit tests: zod schemas, render(), parseJson(), plan validation, quota logic.
The MVP is done when: all 10 samples complete without errors, the critic loop runs, a user can sign up, submit, answer questions, view the output, request a revision, and download the result.
12. Working rules for Codex
Work in small vertical slices. After each slice: run typecheck, lint, and tests, then summarize what changed.
Build order: llm.ts → pipeline.ts + CLI → tools → database + worker → API routes → UI → limits and polish.
Do not add features, libraries, or abstractions that are not listed here.
Do not edit prompt text in prompts.ts. Propose changes in your summary instead.
Never commit secrets. Never disable RLS. Never skip the user-id filter.
When blocked or unsure, stop and ask a specific question.
