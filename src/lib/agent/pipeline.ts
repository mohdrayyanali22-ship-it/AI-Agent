import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { chat, type ChatOptions } from "./llm";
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
  clarificationPending?: boolean;
  revisionPending?: boolean;
  error?: string;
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
}

export interface ClarificationResult {
  status: "needs_clarification";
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
  return {
    temperature: CONFIG.TEMPERATURE[stage],
    ...(criticModel ? { model: criticModel } : {}),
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
  };
  state.completedStepResults ??= [];
  state.criticReviews ??= [];
  state.llmCallCount ??= 0;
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
): PipelineResult {
  const warnings = criticReview.verdict === "revise" ? criticReview.revision_instructions : [];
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
  const availableTools = options.availableTools ?? [];
  const progress = options.onProgress ?? (() => undefined);
  const onCritic = options.onCritic ?? (() => undefined);
  const onState = options.onState ?? (() => undefined);
  const save = async (): Promise<void> => {
    state.llmCallCount = llmCallCount;
    await saveRunState(state);
    onState(state);
  };

  try {
    await save();

    let intake: Intake;
    if (state.intake && !state.clarificationPending) {
      intake = state.intake;
    } else {
      progress("intake");
      const intakeInput = state.answers ? `${state.requirement}\n\nUser answers to clarifying questions:\n${state.answers}` : state.requirement;
      intake = await callJson(render(INTAKE, { requirement: intakeInput }), intakeSchema, "intake", countedChatFn);
      state.intake = intake;
      state.clarificationPending = !intake.ready_to_proceed;
      await save();
      if (!intake.ready_to_proceed) {
        return { status: "needs_clarification", runId, intake, questions: intake.clarifying_questions, llmCallCount };
      }
    }

    let profile: DomainProfile;
    if (state.profile) {
      profile = state.profile;
    } else {
      progress("domain profile");
      profile = await callJson(render(DOMAIN_PROFILE, { intake_json: JSON.stringify(intake) }), domainProfileSchema, "intake", countedChatFn);
      state.profile = profile;
      await save();
    }

    let plan: Plan;
    if (state.plan) {
      plan = state.plan;
    } else {
      progress("plan");
      const planPrompt = render(PLANNER, {
        expert_role: profile.expert_role,
        intake_json: JSON.stringify(intake),
        profile_json: JSON.stringify(profile),
        tools_json: JSON.stringify(availableTools),
        max_steps: CONFIG.MAX_STEPS,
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
      const skippedTool = step.tool ? `Tool skipped because tools are not built yet: ${step.tool}${step.tool_input ? ` (${step.tool_input})` : ""}` : "No tool requested.";
      const executorPrompt = render(EXECUTOR, {
        expert_role: profile.expert_role,
        goal: intake.goal,
        constraints: JSON.stringify(intake.constraints),
        assumptions: JSON.stringify(intake.assumptions_if_proceeding),
        step_json: JSON.stringify(step),
        previous_results: JSON.stringify(state.completedStepResults),
        tool_output: skippedTool,
        key_terms: JSON.stringify(profile.key_terms),
        common_mistakes: JSON.stringify(profile.common_mistakes),
      });
      let stepResult = await callJson(executorPrompt, stepResultSchema, "executor", countedChatFn);
      if (stepResult.needs_tool) {
        const retryPrompt = render(EXECUTOR, {
          expert_role: profile.expert_role,
          goal: intake.goal,
          constraints: JSON.stringify(intake.constraints),
          assumptions: JSON.stringify(intake.assumptions_if_proceeding),
          step_json: JSON.stringify(step),
          previous_results: JSON.stringify(state.completedStepResults),
          tool_output: `Tool skipped because tools are not built yet: ${stepResult.needs_tool.tool} (${stepResult.needs_tool.tool_input})`,
          key_terms: JSON.stringify(profile.key_terms),
          common_mistakes: JSON.stringify(profile.common_mistakes),
        });
        stepResult = await callJson(retryPrompt, stepResultSchema, "executor", countedChatFn);
      }
      stepResult = { ...stepResult, result: normalizeLiteralNewlines(stepResult.result) };
      if (step.tool) stepResult = { ...stepResult, result: `${stepResult.result}\n\n_${skippedTool}_` };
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
        template_json: JSON.stringify(profile.output_template),
        all_results: JSON.stringify(state.completedStepResults),
        assumptions: JSON.stringify(intake.assumptions_if_proceeding),
        sources: JSON.stringify(state.completedStepResults.flatMap((result) => result.sources)),
        disclaimer: profile.disclaimer,
      }), stageOptions("assembler")));
      state.draft = draft;
      await save();
    }

    let currentDraft = draft;
    if (state.revisionPending && state.criticReviews.length > 0) {
      const lastReview = state.criticReviews[state.criticReviews.length - 1];
      progress("reviser");
      currentDraft = normalizeLiteralNewlines(await countedChatFn("You are a reliable agent pipeline stage.", render(REVISER, {
        expert_role: profile.expert_role,
        draft: currentDraft,
        feedback: JSON.stringify(lastReview.revision_instructions),
      }), stageOptions("reviser")));
      state.draft = currentDraft;
      state.revisionPending = false;
      await save();
    }

    let criticReview = state.criticReviews[state.criticReviews.length - 1];
    if (criticReview?.verdict === "approve") return resultFromState(state, intake, profile, plan, draft, criticReview, currentDraft);

    for (let loop = state.criticReviews.length; loop < CONFIG.MAX_CRITIC_LOOPS; loop += 1) {
      progress(`critic ${loop + 1}`);
      criticReview = await callJson(render(CRITIC, {
        expert_role: profile.expert_role,
        requirement: state.requirement,
        checklist_json: JSON.stringify(profile.quality_checklist),
        draft: currentDraft,
      }), criticReviewSchema, "critic", countedChatFn);
      state.criticReviews.push(criticReview);
      state.revisionPending = criticReview.verdict === "revise";
      onCritic(criticReview, loop + 1);
      await save();
      if (criticReview.verdict === "approve") return resultFromState(state, intake, profile, plan, draft, criticReview, currentDraft);
      if (loop === CONFIG.MAX_CRITIC_LOOPS - 1) return resultFromState(state, intake, profile, plan, draft, criticReview, currentDraft);

      progress("reviser");
      currentDraft = normalizeLiteralNewlines(await countedChatFn("You are a reliable agent pipeline stage.", render(REVISER, {
        expert_role: profile.expert_role,
        draft: currentDraft,
        feedback: JSON.stringify(criticReview.revision_instructions),
      }), stageOptions("reviser")));
      state.draft = currentDraft;
      state.revisionPending = false;
      await save();
    }

    if (!criticReview) throw new Error("Critic loop ended without a review");
    return resultFromState(state, intake, profile, plan, draft, criticReview, currentDraft);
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
