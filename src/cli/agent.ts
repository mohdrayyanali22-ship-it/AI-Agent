import { createInterface } from "node:readline/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import {
  loadRunState,
  PipelineRunError,
  runPipeline,
  type RunState,
} from "../lib/agent/pipeline";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const verbose = args.includes("--verbose");
  const yes = args.includes("--yes");
  const resumeIndex = args.indexOf("--resume");
  const requestedRunId = resumeIndex >= 0 ? args[resumeIndex + 1] : undefined;
  if (resumeIndex >= 0 && !requestedRunId) throw new Error("--resume requires a runId");

  let runId = requestedRunId;
  let resumeState: RunState | undefined;
  let requirement = args.filter((arg, index) => arg !== "--verbose" && arg !== "--yes" && arg !== "--resume" && !(resumeIndex >= 0 && index === resumeIndex + 1)).join(" ").trim();
  if (requestedRunId) {
    resumeState = await loadRunState(requestedRunId);
    requirement = resumeState.requirement;
  }
  if (!requirement) throw new Error('Usage: npm run agent -- "requirement text" [--verbose] or npm run agent -- --resume <runId>');

  const readline = createInterface({ input, output });
  const shown = { intake: false, profile: false, plan: false };
  let shownToolCalls = 0;
  const truncate = (value: unknown): string => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.length > 300 ? `${text.slice(0, 300)}...` : text;
  };
  if (verbose) {
    console.log(`Models: main=${process.env.GEMINI_MODEL ?? "(not set)"}, critic=${process.env.GEMINI_CRITIC_MODEL ?? "(not set; uses main)"}, writer=${process.env.GEMINI_WRITER_MODEL ?? "(not set; uses critic or main)"}, fallback=${process.env.GEMINI_FALLBACK_MODEL ?? "(not set)"}`);
  }
  const printUnderstanding = (intake: RunState["intake"]): void => {
    if (!intake) return;
    console.log("\nHow I understood your answers:");
    console.log(`Goal: ${intake.goal}`);
    console.log(`Constraints: ${intake.constraints.join(", ") || "(none)"}`);
    console.log(`Known facts: ${intake.known_facts.join("; ") || "(none)"}`);
    if (intake.assumptions_if_proceeding.length > 0) {
      console.log("Interpretations:");
      for (const interpretation of intake.assumptions_if_proceeding) console.log(`- Interpretation: ${interpretation}`);
    }
  };
  try {
    let answers = resumeState?.answers ?? "";
    while (true) {
      const result = await runPipeline(requirement, {
        answers,
        runId,
        resumeState,
        onProgress: (stage) => console.log(`\n[${stage}]`),
        onState: (state) => {
          if (!verbose) return;
          if (state.intake && !shown.intake) {
            console.log("\nIntake JSON:");
            console.log(JSON.stringify(state.intake, null, 2));
            shown.intake = true;
          }
          if (state.profile && !shown.profile) {
            console.log("\nDomain profile:");
            console.log(JSON.stringify({
              expert_role: state.profile.expert_role,
              output_template_sections: state.profile.output_template.map((section) => section.section),
              quality_checklist: state.profile.quality_checklist,
            }, null, 2));
            shown.profile = true;
          }
          if (state.plan && !shown.plan) {
            console.log("\nPlan:");
            console.log(JSON.stringify(state.plan.steps.map((step) => ({ title: step.title, tool: step.tool })), null, 2));
            shown.plan = true;
          }
          while (shownToolCalls < state.toolCalls.length) {
            const toolCall = state.toolCalls[shownToolCalls];
            console.log(`[tool step ${toolCall.stepNo ?? "delivery"}] ${toolCall.name} input=${truncate(toolCall.input)} output=${truncate(toolCall.output)} duration=${toolCall.durationMs}ms sources=${toolCall.sourceCount}`);
            shownToolCalls += 1;
          }
        },
        onCritic: (review, loop) => {
          console.log(`\nCritic loop ${loop}`);
          console.log(`Score: ${review.overall_score}`);
          console.log(`Verdict: ${review.verdict}`);
          console.log("Revision instructions:");
          if (review.revision_instructions.length === 0) console.log("(none)");
          for (const instruction of review.revision_instructions) console.log(`- ${instruction}`);
          if (verbose) {
            console.log("Checklist results:");
            for (const item of review.checklist_results) {
              console.log(`[${item.pass ? "PASS" : "FAIL"}] ${item.criterion}: ${item.evidence_or_issue}`);
            }
          }
        },
      });
      runId = result.runId;
      resumeState = undefined;
      if (result.status === "needs_clarification") {
        console.log("\nClarifying questions:");
        const responses: string[] = [];
        for (const question of result.questions) responses.push(await readline.question(`${question}\n> `));
        answers = responses.join("\n");
        const answeredState = await loadRunState(result.runId);
        const confirmation = await runPipeline(requirement, {
          answers,
          runId: result.runId,
          resumeState: answeredState,
          stopAfterIntake: true,
          onProgress: (stage) => console.log(`\n[${stage}]`),
        });
        if (confirmation.status !== "intake_confirmation") throw new Error("The second intake call did not produce a confirmation");
        printUnderstanding(confirmation.intake);
        if (!yes) {
          const proceed = (await readline.question("Proceed? (y/n) ")).trim().toLowerCase();
          if (proceed !== "y" && proceed !== "yes") return;
        }
        resumeState = await loadRunState(result.runId);
        continue;
      }
      if (result.status === "intake_confirmation") throw new Error("Resume requires intake confirmation before continuing");
      if (result.status !== "completed" && result.status !== "completed_with_warnings") throw new Error("Unexpected pipeline status");

      const finalMarkdown = result.status === "completed_with_warnings"
        ? `NOT APPROVED by reviewer: ${result.warnings.length > 0 ? result.warnings.join("; ") : "Review issues remain."}\n\n${result.markdown}`
        : result.markdown;
      console.log("\n--- FINAL MARKDOWN ---\n");
      console.log(finalMarkdown);
      await mkdir("outputs", { recursive: true });
      const outputPath = join("outputs", `${Date.now()}.md`);
      await writeFile(outputPath, finalMarkdown, "utf8");
      console.log(`\nSaved markdown to ${outputPath}`);
      console.log(`Total LLM calls: ${result.llmCallCount}`);
      console.log(`Total sources collected: ${new Set(result.stepResults.flatMap((step) => step.sources)).size}`);
      break;
    }
  } finally {
    readline.close();
  }
}

try {
  await main();
} catch (error) {
  const runId = error instanceof PipelineRunError ? error.runId : undefined;
  if (runId) {
    console.error(`Fatal error in run ${runId}: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`Resume with: npm run agent -- --resume ${runId}`);
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
}
