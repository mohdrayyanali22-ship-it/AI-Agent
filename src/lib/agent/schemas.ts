import { z } from "zod";

export const intakeSchema = z.object({
  domain: z.string(),
  goal: z.string(),
  audience: z.string().nullable(),
  constraints: z.array(z.string()),
  known_facts: z.array(z.string()),
  missing_info: z.array(z.string()),
  clarifying_questions: z.array(z.string()).max(3),
  ready_to_proceed: z.boolean(),
  assumptions_if_proceeding: z.array(z.string()),
});

export const domainProfileSchema = z.object({
  expert_role: z.string(),
  key_terms: z.array(z.string()),
  output_format: z.string(),
  output_template: z.array(z.object({ section: z.string(), purpose: z.string() })),
  quality_checklist: z.array(z.string()),
  research_needs: z.array(z.string()),
  risk_level: z.enum(["low", "medium", "high"]),
  disclaimer: z.string(),
  common_mistakes: z.array(z.string()),
  official_source_domains: z.array(z.string()).max(5).default([]),
});

export const planStepSchema = z.object({
  step_no: z.number().int().positive(),
  title: z.string(),
  description: z.string(),
  tool: z.string().nullable(),
  tool_input: z
    .union([z.string(), z.record(z.unknown()), z.null()])
    .transform((value) => (typeof value === "object" && value !== null ? JSON.stringify(value) : value)),
  depends_on: z.array(z.coerce.number().int().positive()),
  produces: z.union([z.string(), z.array(z.string())]).transform((value) => (Array.isArray(value) ? value.join(", ") : value)),
  requires_approval: z.boolean().optional(),
});

export const planSchema = z.object({ steps: z.array(planStepSchema) });

export const stepResultSchema = z.object({
  result: z.string(),
  sources: z.array(z.string()),
  assumptions_made: z.array(z.string()),
  confidence: z.enum(["high", "medium", "low"]),
  needs_tool: z
    .object({ tool: z.string(), tool_input: z.string() })
    .nullable(),
});

export const criticReviewSchema = z.object({
  checklist_results: z.array(
    z.object({
      criterion: z.string(),
      pass: z.boolean(),
      evidence_or_issue: z.string(),
    }),
  ),
  unsupported_claims: z.array(z.string()),
  missing_sections: z.array(z.string()),
  overall_score: z.number().min(1).max(10),
  verdict: z.enum(["approve", "revise"]),
  revision_instructions: z.array(z.string()),
});

export type Intake = z.infer<typeof intakeSchema>;
export type DomainProfile = z.infer<typeof domainProfileSchema>;
export type PlanStep = z.infer<typeof planStepSchema>;
export type Plan = z.infer<typeof planSchema>;
export type StepResult = z.infer<typeof stepResultSchema>;
export type CriticReview = z.infer<typeof criticReviewSchema>;
