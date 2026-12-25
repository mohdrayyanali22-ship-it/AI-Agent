import { describe, expect, it } from "vitest";
import { criticReviewSchema, domainProfileSchema, intakeSchema, planSchema, stepResultSchema } from "../src/lib/agent/schemas";
import { validatePlan } from "../src/lib/agent/pipeline";

const validIntake = {
  domain: "marketing",
  goal: "Create a campaign plan",
  audience: "owners",
  constraints: [],
  known_facts: [],
  missing_info: [],
  clarifying_questions: [],
  ready_to_proceed: true,
  assumptions_if_proceeding: [],
};

describe("agent schemas", () => {
  it("accepts the prompt response shapes", () => {
    expect(intakeSchema.parse(validIntake).ready_to_proceed).toBe(true);
    expect(domainProfileSchema.parse({
      expert_role: "Strategist", key_terms: [], output_format: "plan", output_template: [{ section: "Plan", purpose: "Actions" }],
      quality_checklist: [], research_needs: [], risk_level: "low", disclaimer: "", common_mistakes: [],
    })).toMatchObject({ official_source_domains: [] });
    expect(stepResultSchema.parse({ result: "Done", sources: [], assumptions_made: [], confidence: "high", needs_tool: null })).toBeTruthy();
    expect(criticReviewSchema.parse({ checklist_results: [], unsupported_claims: [], missing_sections: [], overall_score: 8, verdict: "approve", revision_instructions: [] })).toBeTruthy();
  });

  it("validates plan shape and max steps", () => {
    const plan = { steps: [{ step_no: 1, title: "Draft", description: "Draft it", tool: null, tool_input: null, depends_on: [], produces: "Draft" }] };
    expect(planSchema.parse(plan)).toEqual(plan);
    expect(validatePlan(plan, [], 1)).toEqual(plan);
    expect(() => validatePlan({ steps: [plan.steps[0], { ...plan.steps[0], step_no: 2 }] }, [], 1)).toThrow("maximum is 1");
    expect(() => validatePlan(plan, ["web_search"])).not.toThrow();
    expect(() => validatePlan({ steps: [{ ...plan.steps[0], tool: "unknown" }] }, ["web_search"])).toThrow("unknown tool");
  });

  it("normalizes flexible plan step fields", () => {
    const parsed = planSchema.parse({
      steps: [{
        step_no: 2,
        title: "Budget",
        description: "Calculate totals",
        tool: null,
        tool_input: { currency: "USD", values: [10, 20] },
        depends_on: ["1", 3],
        produces: ["Budget table", "Summary"],
      }],
    });

    expect(parsed.steps[0].tool_input).toBe('{"currency":"USD","values":[10,20]}');
    expect(parsed.steps[0].depends_on).toEqual([1, 3]);
    expect(parsed.steps[0].produces).toBe("Budget table, Summary");
  });
});
