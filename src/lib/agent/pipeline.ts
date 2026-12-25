import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { chat, type ChatOptions } from "./llm";
import { tools, toolsForPlanner } from "./tools";
import type { ToolResult } from "./tools/webSearch";
import { checkMarkdownTables, correctTableTotals, formatTableMismatch, type TableMismatch } from "./tableCheck";
import {
  ASSEMBLER,
  CONFIG,
  CRITIC,
  DOMAIN_PROFILE,
  EXECUTOR,
  INTAKE,
  PLANNER,
  REVISER,
  parseJson,
  render,
} from "./prompts";
import {
  criticReviewSchema,
  domainProfileSchema,
  intakeSchema,
  planSchema,
  stepResultSchema,
  type CriticReview,
  type DomainProfile,
  type Intake,
  type Plan,
  type PlanStep,
  type StepResult,
} from "./schemas";

export interface RunState {
  runId: string;
  requirement: string;
  answers: string;
  intake?: Intake;
  profile?: DomainProfile;
  plan?: Plan;
  completedStepResults: StepResult[];
  draft?: string;
  criticReviews: CriticReview[];
  llmCallCount: number;
  toolCalls: ToolCallState[];
  sourceTags: Record<string, "official" | "other">;
  documentPath?: string;
  clarificationPending?: boolean;
  revisionPending?: boolean;
  error?: string;
}

export interface ToolCallState {
  name: string;
  input: unknown;
  output: string;
  durationMs: number;
  stepNo?: number;
  sourceCount: number;
}

export interface PipelineOptions {
  answers?: string;
  chatFn?: typeof chat;
  availableTools?: string[];
  onProgress?: (stage: string) => void;
  onCritic?: (review: CriticReview, loop: number) => void;
  onState?: (state: RunState) => void;
  runId?: string;
  resumeState?: RunState;
  stopAfterIntake?: boolean;
}

export interface ClarificationResult {
  status: "needs_clarification" | "intake_confirmation";
  runId: string;
  intake: Intake;
  questions: string[];
  llmCallCount: number;
}

export interface PipelineResult {
  status: "completed" | "completed_with_warnings";
  runId: string;
  intake: Intake;
  domainProfile: DomainProfile;
  plan: Plan;
  stepResults: StepResult[];
  draft: string;
  criticReview: CriticReview;
  markdown: string;
  llmCallCount: number;
  warnings: string[];
  documentPath?: string;
}

export class PipelineRunError extends Error {
  constructor(readonly runId: string, cause: unknown) {
    super(`Run ${runId} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "PipelineRunError";
  }
}

type Stage = keyof typeof CONFIG.TEMPERATURE;

function runDirectory(runId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error("Invalid runId");
  return join(process.cwd(), "outputs", "runs", runId);
}

function stateFile(runId: string): string {
  return join(runDirectory(runId), "state.json");
}

export async function loadRunState(runId: string): Promise<RunState> {
  return JSON.parse(await readFile(stateFile(runId), "utf8")) as RunState;
}

async function saveRunState(state: RunState): Promise<void> {
  const directory = runDirectory(state.runId);
  await mkdir(directory, { recursive: true });
  await writeFile(stateFile(state.runId), JSON.stringify(state, null, 2), "utf8");
}

function stageOptions(stage: Stage): ChatOptions {
  const criticModel = stage === "critic" ? process.env.GEMINI_CRITIC_MODEL : undefined;
  const writerModel = stage === "assembler" || stage === "reviser" ? process.env.GEMINI_WRITER_MODEL : undefined;
  return {
    temperature: CONFIG.TEMPERATURE[stage],
    stage,
    ...(criticModel ? { model: criticModel } : writerModel ? { model: writerModel } : {}),
  };
}

function jsonStageOptions(stage: Stage): ChatOptions {
  return { ...stageOptions(stage), responseMimeType: "application/json" };
}

export function normalizeLiteralNewlines(text: string): string {
  let normalized = "";
  let cursor = 0;
  let inFence = false;

  while (cursor < text.length) {
    const fenceIndex = text.indexOf("```", cursor);
    if (fenceIndex === -1) {
      const remainder = text.slice(cursor);
      normalized += inFence ? remainder : remainder.replaceAll("\\n", "\n");
      break;
    }

    const segment = text.slice(cursor, fenceIndex);
    normalized += inFence ? segment : segment.replaceAll("\\n", "\n");
    normalized += "```";
    cursor = fenceIndex + 3;
    inFence = !inFence;
  }

  return normalized;
}

function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function wordOverlap(text: string, reference: string): number {
  const referenceWords = words(reference);
  if (referenceWords.length === 0) return 0;
  const textWords = new Set(words(text));
  return referenceWords.filter((word) => textWords.has(word)).length / referenceWords.length;
}

function constraintAppears(term: string, text: string): boolean {
  const aliases: Record<string, string[]> = {
    inr: ["inr", "₹", "rs", "rs.", "rupee", "rupees"],
    usd: ["usd", "$", "dollar", "dollars"],
    eur: ["eur", "€", "euro", "euros"],
    gbp: ["gbp", "£", "pound", "pounds"],
  };
  const aliasKey = term.toLowerCase().replace(/[.\s]/g, "");
  if (aliases[aliasKey]) return aliases[aliasKey].some((alias) => text.toLowerCase().includes(alias.toLowerCase()));
  if (/\d/.test(term)) return text.replace(/\D/g, "").includes(term.replace(/\D/g, ""));
  return text.toLowerCase().includes(term.toLowerCase());
}

function requiredConstraints(intake: Intake, requirement: string): string[] {
  return intake.constraints.filter((term) => constraintAppears(term, requirement));
}

function headingTitle(line: string): string | undefined {
  const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
  return match?.[1].trim();
}

export function cleanAssembledMarkdown(
  markdown: string,
  template: Array<{ section: string; purpose: string }>,
): string {
  const lines = markdown.split("\n");
  const removed = new Set<number>();
  const sectionByTitle = new Map(template.map((item) => [words(item.section).join(" "), item]));

  for (let index = 0; index < lines.length - 1; index += 1) {
    const title = headingTitle(lines[index]);
    if (!title) continue;
    const section = sectionByTitle.get(words(title).join(" "));
    if (section && !headingTitle(lines[index + 1]) && wordOverlap(lines[index + 1], section.purpose) > 0.8) {
      removed.add(index + 1);
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const firstTitle = headingTitle(lines[index]);
    if (!firstTitle || removed.has(index)) continue;
    let next = index + 1;
    while (next < lines.length && lines[next].trim() === "") next += 1;
    const secondTitle = next < lines.length ? headingTitle(lines[next]) : undefined;
    if (!secondTitle || removed.has(next)) continue;
    const firstWords = words(firstTitle);
    const secondWords = words(secondTitle);
    const firstIsMoreSpecific = secondWords.length < firstWords.length
      || (secondWords.length === firstWords.length && secondTitle.length < firstTitle.length);
    const duplicate = firstWords.join(" ") === secondWords.join(" ");
    removed.add(duplicate || firstIsMoreSpecific ? next : index);
  }

  return lines.filter((_, index) => !removed.has(index)).join("\n").replace(/^\n+/, "");
}

const KNOWN_CONSTRAINT_TERMS = [
  "Python", "JavaScript", "TypeScript", "Java", "Go", "Rust", "C++", "C#", "React", "Next.js", "Node.js",
  "Express", "Django", "Flask", "FastAPI", "PostgreSQL", "Postgres", "Supabase", "Gemini", "Groq", "Docker",
  "Kubernetes", "AWS", "Azure", "GCP", "SQL", "API", "REST", "GraphQL", "Tailwind", "Vitest", "zod", "Tavily",
  "New York", "United States", "United Kingdom", "European Union", "North America",
];

const CAPITALIZED_STOP_WORDS = new Set(["A", "An", "And", "Build", "Create", "Design", "Develop", "Draft", "For", "From", "Generate", "In", "Make", "Need", "Of", "On", "Or", "Please", "Run", "Start", "Test", "The", "To", "Try", "Use", "Write"]);

export function extractConstraintTerms(requirement: string): string[] {
  const terms: string[] = [];
  const add = (term: string): void => {
    const normalized = term.trim();
    if (!normalized || CAPITALIZED_STOP_WORDS.has(normalized) || terms.some((existing) => existing.toLowerCase() === normalized.toLowerCase())) return;
    terms.push(normalized);
  };
  for (const knownTerm of KNOWN_CONSTRAINT_TERMS) {
    if (requirement.toLowerCase().includes(knownTerm.toLowerCase())) add(knownTerm);
  }
  for (const match of requirement.matchAll(/\b[A-Z][A-Za-z0-9+#.-]*\b/g)) add(match[0]);
  return terms;
}

export function enforceConstraintTerms(intake: Intake, requirement: string): Intake {
  const existing = [...intake.constraints];
  const searchable = `${existing.join(" ")} ${intake.domain}`.toLowerCase();
  for (const term of extractConstraintTerms(requirement)) {
    if (!searchable.includes(term.toLowerCase())) {
      existing.push(term);
    }
  }
  return { ...intake, constraints: existing };
}

function missingProfileTerms(intake: Intake, profile: DomainProfile, requirement: string): string[] {
  const checklist = profile.quality_checklist.join(" ").toLowerCase();
  const role = profile.expert_role.toLowerCase();
  const searchable = `${checklist} ${role}`;
  return requiredConstraints(intake, requirement).filter((term) => !constraintAppears(term, searchable));
}

export function missingDraftTerms(intake: Intake, draft: string, requirement = ""): string[] {
  const terms = requirement ? requiredConstraints(intake, requirement) : intake.constraints;
  return terms.filter((term) => !constraintAppears(term, draft));
}

export function advisoryMissingTerms(intake: Intake, draft: string, requirement: string): string[] {
  return intake.constraints.filter((term) => !constraintAppears(term, requirement) && !constraintAppears(term, draft));
}

export function cleanAssumptions(assumptions: string[]): string[] {
  const excluded = /executive summary|step results|previous steps|the draft/i;
  const seen = new Set<string>();
  return assumptions.filter((assumption) => {
    if (excluded.test(assumption)) return false;
    const key = assumption.trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function executorSources(stepSources: string[], toolSources: string[]): string[] {
  const available = new Set(toolSources);
  return [...new Set(stepSources.filter((source) => /^https?:\/\//i.test(source) && available.has(source)))];
}

export function groupSources(sources: string[], sourceTags: Record<string, "official" | "other">): { official: string[]; other: string[] } {
  const unique = [...new Set(sources)].slice(0, 8);
  return {
    official: unique.filter((source) => sourceTags[source] === "official"),
    other: unique.filter((source) => sourceTags[source] !== "official"),
  };
}

function finalSources(markdown: string, sources: string[], sourceTags: Record<string, "official" | "other">): string {
  const heading = /^\s{0,3}#{1,6}\s+sources\s*#*\s*$/i;
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return markdown;
  let end = start + 1;
  while (end < lines.length && !/^\s{0,3}#{1,6}\s+\S/.test(lines[end])) end += 1;
  const oldYear = new Date().getFullYear() - 2;
  const grouped = groupSources(sources, sourceTags);
  const sourceLines = [
    ...(grouped.official.length > 0 ? ["Official sources:", ...grouped.official.map((source) => `- ${source}`)] : []),
    ...(grouped.other.length > 0 ? ["Other sources (commercial or blog, lower reliability):", ...grouped.other.map((source) => `- ${source}`)] : []),
  ].map((line) => {
    const source = line.startsWith("- ") ? line.slice(2) : "";
    const years = source.match(/(?:19|20)\d{2}/g)?.map(Number) ?? [];
    return source && years.some((year) => year <= oldYear) ? `${line} (older source)` : line;
  });
  const replacement = sourceLines.length > 0
    ? [...sourceLines, "Verify time-sensitive figures against current official sources."]
    : ["None (general knowledge; verify before relying on it).", "Verify time-sensitive figures against current official sources."];
  return [...lines.slice(0, start + 1), ...replacement, ...lines.slice(end)].join("\n");
}

async function callJson<T>(
  prompt: string,
  schema: { parse(value: unknown): T },
  stage: Stage,
  chatFn: typeof chat,
): Promise<T> {
  let previousRawReply = "";
  let previousValidationError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const retryPrompt = attempt === 0
      ? prompt
      : `${prompt}\nPrevious raw reply:\n${previousRawReply}\nValidation error:\n${previousValidationError}\nFix these problems and return valid JSON only.`;
    let response = "";
    try {
      response = await chatFn("You are a reliable agent pipeline stage.", retryPrompt, jsonStageOptions(stage));
      return schema.parse(parseJson<unknown>(response));
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof z.ZodError)) throw error;
      previousRawReply = response;
      previousValidationError = String(error);
    }
  }
  throw new Error(`The ${stage} stage returned invalid JSON after one retry. Previous raw reply:\n${previousRawReply}\nValidation error:\n${previousValidationError}\nFix these problems and return valid JSON only.`);
}

export function validatePlan(plan: unknown, availableTools: string[] = [], maxSteps: number = CONFIG.MAX_STEPS): Plan {
  const parsed = planSchema.parse(plan);
  if (parsed.steps.length > maxSteps) throw new Error(`Plan contains ${parsed.steps.length} steps; maximum is ${maxSteps}`);
  if (availableTools.length > 0) {
    const unknownTool = parsed.steps.find((step) => step.tool !== null && !availableTools.includes(step.tool));
    if (unknownTool?.tool) throw new Error(`Plan references unknown tool: ${unknownTool.tool}`);
  }
  return parsed;
}

function orderedSteps(plan: Plan): PlanStep[] {
  const remaining = [...plan.steps];
  const ordered: PlanStep[] = [];
  while (remaining.length > 0) {
    const nextIndex = remaining.findIndex((step) => step.depends_on.every((dependency) => ordered.some((done) => done.step_no === dependency)));
    if (nextIndex < 0) throw new Error("Plan dependencies cannot be resolved");
    ordered.push(...remaining.splice(nextIndex, 1));
  }
  return ordered;
}

function initialState(runId: string, requirement: string, answers: string, resumeState?: RunState): RunState {
  const state = resumeState ?? {
    runId,
    requirement,
    answers,
    completedStepResults: [],
    criticReviews: [],
    llmCallCount: 0,
    toolCalls: [],
    sourceTags: {},
  };
  state.completedStepResults ??= [];
  state.criticReviews ??= [];
  state.llmCallCount ??= 0;
  state.toolCalls ??= [];
  state.sourceTags ??= {};
  return state;
}

function resultFromState(
  state: RunState,
  intake: Intake,
  profile: DomainProfile,
  plan: Plan,
  draft: string,
  criticReview: CriticReview,
  markdown: string,
  tableWarnings: string[] = [],
): PipelineResult {
  const warnings = criticReview.verdict === "revise" || criticReview.overall_score < 8
    ? [...criticReview.revision_instructions]
    : [];
  if (criticReview.verdict === "revise" && warnings.length === 0) warnings.push("Reviewer verdict was revise.");
  if (criticReview.overall_score < 8 && warnings.length === 0) warnings.push(`Reviewer score ${criticReview.overall_score} is below 8.`);
  warnings.push(...tableWarnings);
  return {
    status: warnings.length > 0 ? "completed_with_warnings" : "completed",
    runId: state.runId,
    intake,
    domainProfile: profile,
    plan,
    stepResults: state.completedStepResults,
    draft,
    criticReview,
    markdown,
    llmCallCount: state.llmCallCount,
    warnings,
    documentPath: state.documentPath,
  };
}

export async function runPipeline(requirement: string, options: PipelineOptions = {}): Promise<PipelineResult | ClarificationResult> {
  const runId = options.runId ?? options.resumeState?.runId ?? Date.now().toString();
  const answers = options.answers ?? options.resumeState?.answers ?? "";
  const state = initialState(runId, requirement, answers, options.resumeState);
  state.requirement = requirement || state.requirement;
  state.answers = answers;
  let llmCallCount = state.llmCallCount;
  const baseChatFn = options.chatFn ?? chat;
  const countedChatFn: typeof chat = async (system, user, chatOptions) => {
    llmCallCount += 1;
    return baseChatFn(system, user, chatOptions);
  };
  const availableTools = options.availableTools ?? ["web_search", "calculate"];
  const progress = options.onProgress ?? (() => undefined);
  const onCritic = options.onCritic ?? (() => undefined);
  const onState = options.onState ?? (() => undefined);
  const save = async (): Promise<void> => {
    state.llmCallCount = llmCallCount;
    await saveRunState(state);
    onState(state);
  };
  const runTool = async (name: string, input: unknown, allowDocument = false, stepNo?: number, officialDomains: string[] = []): Promise<ToolResult> => {
    const startedAt = Date.now();
    let result: ToolResult;
    if (name === "make_document" && !allowDocument) {
      result = { output: "make_document is reserved for final delivery", sources: [] };
    } else {
      const tool = tools[name];
      if (!tool) {
        result = { output: `${name} unavailable: tool is not registered`, sources: [] };
      } else {
        try {
          if (name === "web_search" && officialDomains.length > 0 && typeof input === "object" && input !== null) {
            const official = await tool.run({ ...input, include_domains: officialDomains });
            const general = await tool.run(input);
            const mergedSources = [...new Set([...official.sources, ...general.sources])].slice(0, 8);
            result = {
              output: [official.output, general.output].filter(Boolean).join("\n"),
              sources: mergedSources,
              sourceTags: { ...general.sourceTags, ...official.sourceTags },
            };
          } else {
            result = await tool.run(input);
          }
        } catch (error) {
          result = {
            output: `${name} failed: ${error instanceof Error ? error.message : String(error)}${name === "calculate" ? `\n${tools.calculate.description}` : ""}`,
            sources: [],
          };
        }
      }
    }
    state.toolCalls.push({
      name,
      input,
      output: result.output.slice(0, 6_000),
      durationMs: Date.now() - startedAt,
      stepNo,
      sourceCount: result.sources.length,
    });
    Object.assign(state.sourceTags, result.sourceTags ?? {});
    await save();
    return result;
  };
  const toolInput = (name: string, value: string | null): unknown => {
    if (value === null) return {};
    if (name === "web_search") return { query: value };
    if (name === "calculate") return { expression: value };
    return value;
  };
  const makeFinalDocument = async (markdown: string): Promise<void> => {
    if (state.documentPath) return;
    const result = await runTool("make_document", { markdown, filename: state.runId + ".md" }, true);
    if (!result.output.startsWith("make_document failed:")) state.documentPath = result.output;
    await save();
  };

  try {
    await save();

    let intake: Intake;
    if (state.intake && !state.clarificationPending) {
      intake = state.intake;
    } else {
      progress("intake");
      const intakeInput = state.answers ? `${state.requirement}\n\nUser answers to clarifying questions:\n${state.answers}` : state.requirement;
      intake = enforceConstraintTerms(await callJson(render(INTAKE, { requirement: intakeInput }), intakeSchema, "intake", countedChatFn), state.requirement);
      intake = { ...intake, assumptions_if_proceeding: cleanAssumptions(intake.assumptions_if_proceeding) };
      state.intake = intake;
      state.clarificationPending = !intake.ready_to_proceed;
      await save();
      if (!intake.ready_to_proceed) {
        return { status: "needs_clarification", runId, intake, questions: intake.clarifying_questions, llmCallCount };
      }
      if (options.stopAfterIntake && state.answers) {
        state.clarificationPending = false;
        await save();
        return { status: "intake_confirmation", runId, intake, questions: [], llmCallCount };
      }
    }
    intake = { ...enforceConstraintTerms(intake, state.requirement), assumptions_if_proceeding: cleanAssumptions(intake.assumptions_if_proceeding) };
    state.intake = intake;

    let profile: DomainProfile;
    let profileWasGenerated = false;
    if (state.profile) {
      profile = state.profile;
    } else {
      progress("domain profile");
      profile = await callJson(render(DOMAIN_PROFILE, { intake_json: JSON.stringify(intake) }), domainProfileSchema, "intake", countedChatFn);
      profileWasGenerated = true;
    }
    let missingProfile = missingProfileTerms(intake, profile, state.requirement);
    if (profileWasGenerated && missingProfile.length > 0) {
      const retryPrompt = render(`${DOMAIN_PROFILE}\n\nAdd checklist items that require specific content for: <<missing_terms>>`, {
        intake_json: JSON.stringify(intake),
        missing_terms: missingProfile.join(", "),
      });
      profile = await callJson(retryPrompt, domainProfileSchema, "intake", countedChatFn);
      missingProfile = missingProfileTerms(intake, profile, state.requirement);
    }
    if (missingProfile.length > 0) {
      profile = {
        ...profile,
        quality_checklist: [
          ...profile.quality_checklist,
          ...missingProfile.map((term) => `The deliverable contains content specific to ${term}, not generic content`),
        ],
      };
    }
    state.profile = profile;
    await save();

    let plan: Plan;
    if (state.plan) {
      plan = state.plan;
    } else {
      progress("plan");
      const planPrompt = render(PLANNER, {
        expert_role: profile.expert_role,
        intake_json: JSON.stringify(intake),
        profile_json: JSON.stringify(profile),
        tools_json: toolsForPlanner(),
        max_steps: CONFIG.MAX_STEPS,
        today: today(),
      });
      let planned: Plan | undefined;
      let previousRawReply = "";
      let previousValidationError = "";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const retryPrompt = attempt === 0
          ? planPrompt
          : `${planPrompt}\nPrevious raw reply:\n${previousRawReply}\nValidation error:\n${previousValidationError}\nFix these problems and return valid JSON only.`;
        const response = await countedChatFn("You are a reliable agent pipeline stage.", retryPrompt, jsonStageOptions("planner"));
        try {
          planned = validatePlan(planSchema.parse(parseJson<unknown>(response)), availableTools);
          break;
        } catch (error) {
          previousRawReply = response;
          previousValidationError = String(error);
        }
      }
      if (!planned) throw new Error(`The planner stage failed after one retry. Previous raw reply:\n${previousRawReply}\nValidation error:\n${previousValidationError}\nFix these problems and return valid JSON only.`);
      plan = planned;
      state.plan = plan;
      await save();
    }

    const steps = orderedSteps(plan);
    for (let index = state.completedStepResults.length; index < steps.length; index += 1) {
      const step = steps[index];
      progress(`execute step ${step.step_no}`);
      const initialToolResult = step.tool
        ? await runTool(step.tool, toolInput(step.tool, step.tool_input), false, step.step_no, profile.risk_level === "high" ? (profile.official_source_domains ?? []) : [])
        : { output: "No tool requested.", sources: [] };
      let toolResult = initialToolResult;
      const executorPrompt = render(EXECUTOR, {
        expert_role: profile.expert_role,
        goal: intake.goal,
        constraints: JSON.stringify(intake.constraints),
        assumptions: JSON.stringify(intake.assumptions_if_proceeding),
        step_json: JSON.stringify(step),
        previous_results: JSON.stringify(state.completedStepResults),
        tool_output: initialToolResult.output,
        key_terms: JSON.stringify(profile.key_terms),
        common_mistakes: JSON.stringify(profile.common_mistakes),
        today: today(),
      });
      let stepResult = await callJson(executorPrompt, stepResultSchema, "executor", countedChatFn);
      let calculateCalls = step.tool === "calculate" ? 1 : 0;
      let followUpCalls = 0;
      while (stepResult.needs_tool && followUpCalls < 3 && (stepResult.needs_tool.tool !== "calculate" || calculateCalls < 3)) {
        followUpCalls += 1;
        if (stepResult.needs_tool.tool === "calculate") calculateCalls += 1;
        toolResult = await runTool(stepResult.needs_tool.tool, toolInput(stepResult.needs_tool.tool, stepResult.needs_tool.tool_input), false, step.step_no, profile.risk_level === "high" ? (profile.official_source_domains ?? []) : []);
        const retryPrompt = render(EXECUTOR, {
          expert_role: profile.expert_role,
          goal: intake.goal,
          constraints: JSON.stringify(intake.constraints),
          assumptions: JSON.stringify(intake.assumptions_if_proceeding),
          step_json: JSON.stringify(step),
          previous_results: JSON.stringify(state.completedStepResults),
          tool_output: toolResult.output,
          key_terms: JSON.stringify(profile.key_terms),
          common_mistakes: JSON.stringify(profile.common_mistakes),
          today: today(),
        });
        stepResult = await callJson(retryPrompt, stepResultSchema, "executor", countedChatFn);
      }
      stepResult = { ...stepResult, result: normalizeLiteralNewlines(stepResult.result), assumptions_made: cleanAssumptions(stepResult.assumptions_made) };
      stepResult = { ...stepResult, sources: executorSources(stepResult.sources, toolResult.sources) };
      state.completedStepResults.push(stepResult);
      await save();
    }

    let draft = state.draft;
    if (!draft) {
      progress("assemble");
      draft = normalizeLiteralNewlines(await countedChatFn("You are a reliable agent pipeline stage.", render(ASSEMBLER, {
        expert_role: profile.expert_role,
        goal: intake.goal,
        audience: intake.audience,
        template_json: JSON.stringify(profile.output_template.map(({ section }) => section)),
        all_results: JSON.stringify(state.completedStepResults),
        assumptions: JSON.stringify(intake.assumptions_if_proceeding),
        sources: JSON.stringify(groupSources(state.completedStepResults.flatMap((result) => result.sources), state.sourceTags)),
        disclaimer: profile.disclaimer,
      }), stageOptions("assembler")));
      draft = cleanAssembledMarkdown(draft, profile.output_template);
      draft = finalSources(draft, state.completedStepResults.flatMap((result) => result.sources), state.sourceTags);
      state.draft = draft;
      await save();
    }
    draft = finalSources(cleanAssembledMarkdown(draft, profile.output_template), state.completedStepResults.flatMap((result) => result.sources), state.sourceTags);

    let currentDraft = draft;
    let tableMismatches: TableMismatch[] = checkMarkdownTables(currentDraft);
    const tableInstructions = (): string[] => tableMismatches.map(formatTableMismatch);
    const tableWarnings: string[] = [];
    if (state.revisionPending && state.criticReviews.length > 0) {
      const lastReview = state.criticReviews[state.criticReviews.length - 1];
      progress("reviser");
      currentDraft = normalizeLiteralNewlines(await countedChatFn("You are a reliable agent pipeline stage.", render(REVISER, {
        expert_role: profile.expert_role,
        draft: currentDraft,
        feedback: JSON.stringify([...lastReview.revision_instructions, ...tableInstructions()]),
      }), stageOptions("reviser")));
      currentDraft = finalSources(cleanAssembledMarkdown(currentDraft, profile.output_template), state.completedStepResults.flatMap((result) => result.sources), state.sourceTags);
      state.draft = currentDraft;
      state.revisionPending = false;
      tableMismatches = checkMarkdownTables(currentDraft);
      await save();
    }

    const finish = async (review: CriticReview, markdown: string): Promise<PipelineResult> => {
      const remaining = checkMarkdownTables(markdown);
      const finalMarkdown = remaining.length > 0 ? correctTableTotals(markdown, remaining) : markdown;
      if (remaining.length > 0) tableWarnings.push("Some totals were recomputed by the system; review the line items.");
      await makeFinalDocument(finalMarkdown);
      return resultFromState(state, intake, profile, plan, draft, review, finalMarkdown, tableWarnings);
    };
    let criticReview = state.criticReviews[state.criticReviews.length - 1];
    if (criticReview?.verdict === "approve") return finish(criticReview, currentDraft);

    for (let loop = state.criticReviews.length; loop < CONFIG.MAX_CRITIC_LOOPS; loop += 1) {
      progress(`critic ${loop + 1}`);
      const termsMissingFromDraft = missingDraftTerms(intake, currentDraft, state.requirement);
      const advisoryMissing = advisoryMissingTerms(intake, currentDraft, state.requirement);
      if (advisoryMissing.length > 0) console.info(`Note: expected terms not found in the text: ${advisoryMissing.join(", ")}`);
      const criticPrompt = render(CRITIC, {
        expert_role: profile.expert_role,
        requirement: state.requirement,
        checklist_json: JSON.stringify(profile.quality_checklist),
        draft: currentDraft,
      }) + (termsMissingFromDraft.length > 0 ? `\nTerms missing from the draft: ${termsMissingFromDraft.join(", ")}` : "")
        + (tableMismatches.length > 0 ? `\nTable arithmetic mismatches:\n${tableInstructions().join("\n")}` : "");
      criticReview = await callJson(criticPrompt, criticReviewSchema, "critic", countedChatFn);
      if (termsMissingFromDraft.length > 0 && criticReview.verdict !== "revise") {
        criticReview = {
          ...criticReview,
          verdict: "revise",
          revision_instructions: [
            `Add the missing terms to the draft: ${termsMissingFromDraft.join(", ")}`,
            ...criticReview.revision_instructions,
          ],
        };
      }
      if (tableMismatches.length > 0) {
        criticReview = {
          ...criticReview,
          verdict: "revise",
          revision_instructions: [...criticReview.revision_instructions, ...tableInstructions()],
        };
      }
      state.criticReviews.push(criticReview);
      state.revisionPending = criticReview.verdict === "revise";
      onCritic(criticReview, loop + 1);
      await save();
      if (criticReview.verdict === "approve") return finish(criticReview, currentDraft);
      if (loop === CONFIG.MAX_CRITIC_LOOPS - 1) return finish(criticReview, currentDraft);

      progress("reviser");
      currentDraft = normalizeLiteralNewlines(await countedChatFn("You are a reliable agent pipeline stage.", render(REVISER, {
        expert_role: profile.expert_role,
        draft: currentDraft,
        feedback: JSON.stringify([...criticReview.revision_instructions, ...tableInstructions()]),
      }), stageOptions("reviser")));
      currentDraft = finalSources(cleanAssembledMarkdown(currentDraft, profile.output_template), state.completedStepResults.flatMap((result) => result.sources), state.sourceTags);
      tableMismatches = checkMarkdownTables(currentDraft);
      state.draft = currentDraft;
      state.revisionPending = false;
      await save();
    }

    if (!criticReview) throw new Error("Critic loop ended without a review");
    return finish(criticReview, currentDraft);
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    try {
      await save();
    } catch {
      // Preserve the original fatal error when state persistence also fails.
    }
    throw new PipelineRunError(runId, error);
  }
}
