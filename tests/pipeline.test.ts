import { describe, expect, it, vi } from "vitest";
import { cleanAssembledMarkdown, cleanAssumptions, extractConstraintTerms, groupSources, loadRunState, missingDraftTerms, normalizeLiteralNewlines, runPipeline } from "../src/lib/agent/pipeline";

describe("pipeline", () => {
  it("extracts named technology, tool, region, and audience terms", () => {
    expect(extractConstraintTerms("Build a Python API with React for the HR team in India")).toEqual(expect.arrayContaining(["Python", "API", "React", "HR", "India"]));
  });

  it("converts literal newlines outside fenced code blocks only", () => {
    const input = "Before\\nAfter\n```ts\nconst value = \\\"one\\ntwo\\\";\n```\nEnd\\n";

    expect(normalizeLiteralNewlines(input)).toBe("Before\nAfter\n```ts\nconst value = \\\"one\\ntwo\\\";\n```\nEnd\n");
  });

  it("removes a template purpose printed immediately below its heading", () => {
    const markdown = "# Plan\nActions to take and sequence\n\nActual content";

    expect(cleanAssembledMarkdown(markdown, [{ section: "Plan", purpose: "Actions to take and sequence" }]))
      .toBe("# Plan\n\nActual content");
  });

  it("keeps the more specific heading when headings have no content between them", () => {
    const markdown = "# Overview\n\n## Executive Summary\nSummary content";

    expect(cleanAssembledMarkdown(markdown, [])).toBe("## Executive Summary\nSummary content");
  });

  it("matches numeric constraints by digits instead of formatting", () => {
    const intake = { constraints: ["INR 50,000", "₹50000"], domain: "budget" } as Parameters<typeof missingDraftTerms>[0];
    expect(missingDraftTerms(intake, "The budget is 50000 INR.")).toEqual([]);
  });

  it("deduplicates and removes document-only assumptions", () => {
    expect(cleanAssumptions([
      "Assume the user is in India",
      "assume the user is in india",
      "The executive summary will be concise",
      "Use the step results carefully",
      "Assume the user is in India",
    ])).toEqual(["Assume the user is in India"]);
  });

  it("groups tagged official and other sources", () => {
    expect(groupSources(
      ["https://regulator.gov/a", "https://blog.example/a", "https://regulator.gov/a"],
      { "https://regulator.gov/a": "official", "https://blog.example/a": "other" },
    )).toEqual({
      official: ["https://regulator.gov/a"],
      other: ["https://blog.example/a"],
    });
  });

  it("runs the second intake call before confirmation is returned", async () => {
    const runId = `intake-confirm-${Date.now()}`;
    const intake = (ready: boolean) => JSON.stringify({ domain: "finance", goal: "Make a budget", audience: "owner", constraints: [], known_facts: [], missing_info: [], clarifying_questions: ready ? [] : ["What country?"], ready_to_proceed: ready, assumptions_if_proceeding: ready ? ["Interpretation: monthly means calendar month"] : [] });
    const chatMock = vi.fn().mockResolvedValueOnce(intake(false)).mockResolvedValueOnce(intake(true));

    const first = await runPipeline("Make a budget", { runId, chatFn: chatMock });
    expect(first.status).toBe("needs_clarification");
    const confirmation = await runPipeline("Make a budget", {
      runId,
      answers: "India",
      resumeState: await loadRunState(runId),
      stopAfterIntake: true,
      chatFn: chatMock,
    });

    expect(confirmation.status).toBe("intake_confirmation");
    expect(chatMock).toHaveBeenCalledTimes(2);
  });

  it("propagates LLM errors without retrying or wrapping them", async () => {
    const llmError = new Error("GEMINI_API_KEY is not configured");
    const chatMock = vi.fn().mockRejectedValue(llmError);

    await expect(runPipeline("Create a plan", { chatFn: chatMock })).rejects.toThrow("GEMINI_API_KEY is not configured");
    expect(chatMock).toHaveBeenCalledOnce();
  });

  it("includes the previous reply and validation error in a JSON retry", async () => {
    const invalidReply = JSON.stringify({ domain: 123 });
    const validReply = JSON.stringify({ domain: "marketing", goal: "Clarify", audience: null, constraints: [], known_facts: [], missing_info: [], clarifying_questions: ["What is the audience?"], ready_to_proceed: false, assumptions_if_proceeding: [] });
    const chatMock = vi.fn()
      .mockResolvedValueOnce(invalidReply)
      .mockResolvedValueOnce(validReply);

    const result = await runPipeline("Create a plan", { chatFn: chatMock });

    expect(result.status).toBe("needs_clarification");
    const retryMessage = String(chatMock.mock.calls[1][1]);
    expect(retryMessage).toContain(`Previous raw reply:\n${invalidReply}`);
    expect(retryMessage).toContain("Expected string");
    expect(retryMessage).toContain("Fix these problems and return valid JSON only.");
  });

  it("runs the stages with mocked LLM responses and records skipped tools", async () => {
    const responses = [
      JSON.stringify({ domain: "marketing", goal: "Create a plan", audience: "owners", constraints: [], known_facts: [], missing_info: [], clarifying_questions: [], ready_to_proceed: true, assumptions_if_proceeding: [] }),
      JSON.stringify({ expert_role: "Strategist", key_terms: [], output_format: "plan", output_template: [{ section: "Plan", purpose: "Actions" }], quality_checklist: [], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] }),
      JSON.stringify({ steps: [{ step_no: 1, title: "Draft", description: "Draft it", tool: "web_search", tool_input: "market", depends_on: [], produces: "Plan" }] }),
      JSON.stringify({ result: "Drafted", sources: [], assumptions_made: [], confidence: "high", needs_tool: null }),
      "# Draft\n\nA plan.",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 9, verdict: "approve", revision_instructions: [] }),
    ];
    const chatMock = vi.fn(async () => responses.shift() ?? "");

    const result = await runPipeline("Create a marketing plan", { chatFn: chatMock });
    const state = await loadRunState(result.runId);

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(state.toolCalls[0].output).toContain("web_search unavailable: no API key");
      expect(result.markdown).toContain("# Draft");
    }
    expect(chatMock).toHaveBeenCalledTimes(6);
  });

  it("returns completed_with_warnings after exhausted critic loops", async () => {
    const responses = [
      JSON.stringify({ domain: "marketing", goal: "Create a plan", audience: "owners", constraints: [], known_facts: [], missing_info: [], clarifying_questions: [], ready_to_proceed: true, assumptions_if_proceeding: [] }),
      JSON.stringify({ expert_role: "Strategist", key_terms: [], output_format: "plan", output_template: [{ section: "Plan", purpose: "Actions" }], quality_checklist: [], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] }),
      JSON.stringify({ steps: [{ step_no: 1, title: "Draft", description: "Draft it", tool: null, tool_input: null, depends_on: [], produces: "Plan" }] }),
      JSON.stringify({ result: "Drafted", sources: [], assumptions_made: [], confidence: "high", needs_tool: null }),
      "# Draft",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: ["Metrics"], overall_score: 5, verdict: "revise", revision_instructions: ["Add measurable KPIs"] }),
      "# Revised draft",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: ["Metrics"], overall_score: 6, verdict: "revise", revision_instructions: ["Add measurable KPIs", "Resolve missing section"] }),
    ];
    const chatMock = vi.fn(async () => responses.shift() ?? "");

    const result = await runPipeline("Create a marketing plan", { chatFn: chatMock });

    expect(result.status).toBe("completed_with_warnings");
    if (result.status === "completed_with_warnings") {
      expect(result.warnings).toEqual(["Add measurable KPIs", "Resolve missing section"]);
      expect(result.markdown).toBe("# Revised draft");
    }
  });

  it("resumes after a crash in step 3 without repeating steps 1 or 2", async () => {
    const runId = `test-resume-${Date.now()}`;
    const intake = JSON.stringify({ domain: "testing", goal: "Run three steps", audience: null, constraints: [], known_facts: [], missing_info: [], clarifying_questions: [], ready_to_proceed: true, assumptions_if_proceeding: [] });
    const profile = JSON.stringify({ expert_role: "Tester", key_terms: [], output_format: "plan", output_template: [{ section: "Plan", purpose: "Steps" }], quality_checklist: [], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] });
    const plan = JSON.stringify({ steps: [
      { step_no: 1, title: "First", description: "First step", tool: null, tool_input: null, depends_on: [], produces: "First" },
      { step_no: 2, title: "Second", description: "Second step", tool: null, tool_input: null, depends_on: [1], produces: "Second" },
      { step_no: 3, title: "Third", description: "Third step", tool: null, tool_input: null, depends_on: [2], produces: "Third" },
    ] });
    const step = (name: string) => JSON.stringify({ result: name, sources: [], assumptions_made: [], confidence: "high", needs_tool: null });
    const crashingChat = vi.fn()
      .mockResolvedValueOnce(intake)
      .mockResolvedValueOnce(profile)
      .mockResolvedValueOnce(plan)
      .mockResolvedValueOnce(step("step 1"))
      .mockResolvedValueOnce(step("step 2"))
      .mockRejectedValueOnce(new Error("simulated crash"));

    await expect(runPipeline("Run three steps", { runId, chatFn: crashingChat })).rejects.toThrow("simulated crash");
    const saved = await loadRunState(runId);
    expect(saved.completedStepResults).toHaveLength(2);

    const resumedChat = vi.fn()
      .mockResolvedValueOnce(step("step 3"))
      .mockResolvedValueOnce("# Completed")
      .mockResolvedValueOnce(JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 9, verdict: "approve", revision_instructions: [] }));
    const result = await runPipeline("Run three steps", { runId, resumeState: saved, chatFn: resumedChat });

    expect(result.status).toBe("completed");
    expect(resumedChat).toHaveBeenCalledTimes(3);
    expect(resumedChat.mock.calls.map((call) => String(call[1])).join("\n")).not.toContain("First step");
    expect(resumedChat.mock.calls.map((call) => String(call[1])).join("\n")).not.toContain("Second step");
  });

  it("skips an unavailable tool without crashing the pipeline", async () => {
    const runId = "test-unavailable-tool-" + Date.now();
    const responses = [
      JSON.stringify({ domain: "testing", goal: "Try a tool", audience: null, constraints: [], known_facts: [], missing_info: [], clarifying_questions: [], ready_to_proceed: true, assumptions_if_proceeding: [] }),
      JSON.stringify({ expert_role: "Tester", key_terms: [], output_format: "plan", output_template: [{ section: "Plan", purpose: "Output" }], quality_checklist: [], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] }),
      JSON.stringify({ steps: [{ step_no: 1, title: "Try", description: "Try it", tool: "not_registered", tool_input: "value", depends_on: [], produces: "Plan" }] }),
      JSON.stringify({ result: "Continued without the tool", sources: ["invented"], assumptions_made: [], confidence: "medium", needs_tool: null }),
      "# Done",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 9, verdict: "approve", revision_instructions: [] }),
    ];
    const chatMock = vi.fn(async () => responses.shift() ?? "");

    const result = await runPipeline("Try a tool", { runId, availableTools: [], chatFn: chatMock });
    const state = await loadRunState(runId);

    expect(result.status).toBe("completed");
    expect(state.toolCalls[0].output).toContain("not_registered unavailable");
    expect(result.status === "completed" && result.stepResults[0].sources).toEqual([]);
  });

  it("retries a domain profile when extracted terms are missing", async () => {
    const responses = [
      JSON.stringify({ domain: "software", goal: "Build an API", audience: "HR", constraints: [], known_facts: [], missing_info: [], clarifying_questions: [], ready_to_proceed: true, assumptions_if_proceeding: [] }),
      JSON.stringify({ expert_role: "Generalist", key_terms: [], output_format: "plan", output_template: [{ section: "Plan", purpose: "Actions" }], quality_checklist: [], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] }),
      JSON.stringify({ expert_role: "Python API specialist", key_terms: ["Python", "React"], output_format: "plan", output_template: [{ section: "Plan", purpose: "Actions" }], quality_checklist: ["Python-specific content", "API-specific content", "React-specific content", "India-specific content", "HR-specific content"], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] }),
      JSON.stringify({ steps: [{ step_no: 1, title: "Plan", description: "Plan", tool: null, tool_input: null, depends_on: [], produces: "Plan" }] }),
      JSON.stringify({ result: "Python API React India HR", sources: [], assumptions_made: [], confidence: "high", needs_tool: null }),
      "Python API React India HR",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 9, verdict: "approve", revision_instructions: [] }),
    ];
    const messages: string[] = [];
    const chatMock = vi.fn(async (_system: string, user: string) => {
      messages.push(user);
      return responses.shift() ?? "";
    });

    await runPipeline("Build a Python API with React for the HR team in India", { chatFn: chatMock });

    expect(messages[2]).toContain("Add checklist items that require specific content for:");
    expect(messages[2]).toContain("Python");
  });

  it("forces critic revision when the assembled draft omits a constraint term", async () => {
    const reviews: string[] = [];
    const responses = [
      JSON.stringify({ domain: "software", goal: "Build Python software", audience: "India team", constraints: ["Python", "India"], known_facts: [], missing_info: [], clarifying_questions: [], ready_to_proceed: true, assumptions_if_proceeding: [] }),
      JSON.stringify({ expert_role: "Python specialist", key_terms: ["Python"], output_format: "plan", output_template: [{ section: "Plan", purpose: "Actions" }], quality_checklist: ["Python-specific content", "India-specific content"], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [] }),
      JSON.stringify({ steps: [{ step_no: 1, title: "Plan", description: "Plan", tool: null, tool_input: null, depends_on: [], produces: "Plan" }] }),
      JSON.stringify({ result: "Generic plan", sources: [], assumptions_made: [], confidence: "high", needs_tool: null }),
      "Generic draft without required terms",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 9, verdict: "approve", revision_instructions: [] }),
      "Python India revised draft",
      JSON.stringify({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 9, verdict: "approve", revision_instructions: [] }),
    ];
    const chatMock = vi.fn(async () => responses.shift() ?? "");

    const result = await runPipeline("Build Python software for an India team", {
      chatFn: chatMock,
      onCritic: (review) => reviews.push(review.verdict),
    });

    expect(reviews[0]).toBe("revise");
    expect(result.status).toBe("completed");
  });
});
