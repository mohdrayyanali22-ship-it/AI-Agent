import { describe, expect, it, vi } from "vitest";
import { loadRunState, normalizeLiteralNewlines, runPipeline } from "../src/lib/agent/pipeline";

describe("pipeline", () => {
  it("converts literal newlines outside fenced code blocks only", () => {
    const input = "Before\\nAfter\n```ts\nconst value = \\\"one\\ntwo\\\";\n```\nEnd\\n";

    expect(normalizeLiteralNewlines(input)).toBe("Before\nAfter\n```ts\nconst value = \\\"one\\ntwo\\\";\n```\nEnd\n");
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

    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.stepResults[0].result).toContain("Tool skipped because tools are not built yet: web_search");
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
});
