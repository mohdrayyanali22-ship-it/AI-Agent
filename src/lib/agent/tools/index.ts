import type { z } from "zod";
import { calculateTool } from "./calculate";
import { makeDocumentTool } from "./makeDocument";
import { webSearchTool, type ToolResult } from "./webSearch";

export interface AgentTool {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  run(input: unknown): Promise<ToolResult>;
}

export const tools: Record<string, AgentTool> = {
  web_search: webSearchTool,
  calculate: calculateTool,
  make_document: makeDocumentTool,
};

export function toolsForPlanner(): string {
  return JSON.stringify([
    { name: webSearchTool.name, description: webSearchTool.description, input: { query: "string" } },
    { name: calculateTool.name, description: calculateTool.description, input: { expression: "string" } },
  ]);
}

export { calculateTool, makeDocumentTool, webSearchTool };
