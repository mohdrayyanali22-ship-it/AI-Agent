import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ToolResult } from "./webSearch";

const inputSchema = z.object({ markdown: z.string(), filename: z.string().min(1) });

function safeFilename(filename: string): string {
  if (filename.includes("/") || filename.includes("\\")) throw new Error("make_document filename must not contain path separators");
  const sanitized = filename.replace(/[<>:"|?*]/g, "_").trim();
  if (!sanitized || sanitized === "." || sanitized === "..") throw new Error("make_document filename is invalid");
  const withoutExtension = sanitized.replace(/\.[^./\\]*$/, "");
  return (withoutExtension || "document") + ".md";
}

export const makeDocumentTool = {
  name: "make_document",
  description: "Save final markdown as a downloadable .md file.",
  inputSchema,
  async run(input: unknown): Promise<ToolResult> {
    const { markdown, filename } = inputSchema.parse(input);
    const outputDirectory = join(process.cwd(), "outputs");
    await mkdir(outputDirectory, { recursive: true });
    const outputPath = join(outputDirectory, safeFilename(filename));
    await writeFile(outputPath, markdown, "utf8");
    return { output: outputPath, sources: [] };
  },
};
