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
  const resumeIndex = args.indexOf("--resume");
  const requestedRunId = resumeIndex >= 0 ? args[resumeIndex + 1] : undefined;
  if (resumeIndex >= 0 && !requestedRunId) throw new Error("--resume requires a runId");

  let runId = requestedRunId;
  let resumeState: RunState | undefined;
  let requirement = args.filter((arg, index) => arg !== "--verbose" && arg !== "--resume" && !(resumeIndex >= 0 && index === resumeIndex + 1)).join(" ").trim();
  if (requestedRunId) {
    resumeState = await loadRunState(requestedRunId);
    requirement = resumeState.requirement;
  }
  if (!requirement) throw new Error('Usage: npm run agent -- "requirement text" [--verbose] or npm run agent -- --resume <runId>');

  const readline = createInterface({ input, output });
  const shown = { intake: false, profile: false, plan: false };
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
        resumeState = await loadRunState(result.runId);
        continue;
      }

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
