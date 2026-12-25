# Domain-Adaptive AI Agent

An AI agent that turns a plain-language requirement into a structured, reviewable Markdown deliverable. The pipeline adapts to the user's domain at runtime instead of relying on hard-coded industry workflows.

> **Current status:** This repository contains the working TypeScript pipeline and CLI MVP. The Next.js/Supabase web application, worker service, authentication, and hosted task UI are planned next and are not part of the current checkout yet.

## What it does

For each requirement, the agent:

1. Interprets the request and asks clarifying questions when important context is missing.
2. Builds a domain profile containing an expert role, output template, quality checklist, risks, and source guidance.
3. Creates and validates a dependency-aware execution plan.
4. Executes safe tools when needed:
   - `web_search` for current facts and sources
   - `calculate` for arithmetic without evaluating arbitrary code
   - `make_document` for saving Markdown output
5. Assembles a first draft.
6. Runs a critic/reviser loop with quality checks, source handling, and Markdown table-total validation.
7. Saves resumable run state and writes the final deliverable to `outputs/`.

## Architecture

```text
Requirement
    |
    v
Intake -> Domain profile -> Plan -> Execute tools/steps -> Assemble
                                                        |
                                                        v
                                      Critic <-> Reviser -> Markdown output
```

The pipeline is implemented in [`src/lib/agent/pipeline.ts`](./src/lib/agent/pipeline.ts). Prompt templates are centralized in [`src/lib/agent/prompts.ts`](./src/lib/agent/prompts.ts), and all LLM JSON responses are parsed and validated with Zod schemas in [`src/lib/agent/schemas.ts`](./src/lib/agent/schemas.ts).

## Technology

- TypeScript with strict type checking
- Gemini API for the LLM provider
- Tavily Search API for optional web research
- Zod for runtime validation
- Vitest for tests
- `tsx` for the developer CLI

## Quick start

### Requirements

- Node.js 20 or newer
- A Gemini API key
- A Tavily API key if you want web search steps

### Install

```bash
npm install
```

### Configure environment

Copy [`.env.example`](./.env.example) to `.env.local` and fill in the values:

```dotenv
GEMINI_API_KEY=your-gemini-api-key
GEMINI_MODEL=gemini-2.5-flash
TAVILY_API_KEY=your-tavily-api-key
```

Optional model and timeout settings:

```dotenv
GEMINI_CRITIC_MODEL=gemini-2.5-flash
GEMINI_WRITER_MODEL=gemini-2.5-flash
GEMINI_FALLBACK_MODEL=gemini-2.5-flash-lite
LLM_TIMEOUT_MS=120000
```

`.env.local` is ignored by Git. Never commit API keys or paste their values into issues, logs, or documentation.

## Run the agent

The CLI accepts a requirement in quotes and prints the completed Markdown deliverable:

```bash
npm run agent -- "Create a practical launch plan for a small neighborhood bakery"
```

Useful options:

```bash
# Show intake, profile, plan, tool calls, and critic details
npm run agent -- "Analyze our onboarding process" --verbose

# Automatically proceed after intake confirmation
npm run agent -- "Draft a project checklist" --yes

# Resume an interrupted run
npm run agent -- --resume RUN_ID
```

Generated documents are written to [`outputs/`](./outputs), and resumable state is stored under `outputs/runs/<run-id>/`.

## Development commands

```bash
npm run typecheck   # TypeScript compiler checks
npm test            # Run the Vitest suite
```

The test suite covers prompt rendering and JSON parsing, schemas, plan validation, pipeline behavior, tools, table validation, and failure/retry paths.

## Safety and quality controls

- External inputs and LLM JSON responses are validated with Zod.
- User text and web results are passed through explicit prompt tags.
- Web results are treated as untrusted input.
- The calculator uses a dedicated parser and does not execute JavaScript or shell code.
- API keys are read only from environment variables and redacted from provider errors.
- Web searches can classify likely official sources and preserve source links in the output.
- Critic feedback can trigger revisions up to the configured loop limit.
- Markdown table totals are checked and corrected with a warning when necessary.
- The output is AI-generated and should be reviewed before use, especially for legal, medical, financial, or other high-impact decisions.

## Project layout

```text
src/
  cli/agent.ts                 CLI entry point
  lib/agent/llm.ts             Gemini provider wrapper and retries
  lib/agent/pipeline.ts        Intake-to-delivery orchestration
  lib/agent/prompts.ts         Prompt templates and pipeline configuration
  lib/agent/schemas.ts         Zod schemas for pipeline contracts
  lib/agent/tableCheck.ts      Markdown table quality checks
  lib/agent/tools/
    index.ts                   Tool registry exposed to the planner
    webSearch.ts               Tavily-backed web search
    calculate.ts               Safe arithmetic parser
    makeDocument.ts            Markdown file writer
tests/                         Vitest tests
outputs/                       Local generated documents and run state
```

## Roadmap

The intended SaaS product will add:

- Next.js App Router frontend and API routes
- Supabase Auth and Postgres persistence with Row Level Security
- A separate worker for long-running tasks
- Quotas, usage tracking, and task history
- Clarification forms, feedback-driven revisions, and Markdown downloads in the UI
- Cross-domain sample requirements and end-to-end acceptance checks

## Contributing

Keep changes small and focused. Before opening a pull request, run:

```bash
npm run typecheck
npm test
```

Please do not commit `.env.local`, generated files, provider keys, or user-submitted confidential information.

## License

No license has been selected for this project yet. Until a license is added, all rights are reserved.
