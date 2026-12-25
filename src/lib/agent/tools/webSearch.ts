import { z } from "zod";

const inputSchema = z.object({ query: z.string().min(1), include_domains: z.array(z.string()).max(5).optional() });
const responseSchema = z.object({
  results: z.array(z.object({
    title: z.string().default("Untitled"),
    url: z.string().url(),
    content: z.string().optional(),
    snippet: z.string().optional(),
  })).max(5),
});

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const EXCLUDED_DOMAINS = ["quora.com", "linkedin.com", "slideshare.net", "reddit.com", "facebook.com", "pinterest.com", "medium.com"];

export function isOfficialSource(url: string, officialDomains: string[] = []): boolean {
  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (officialDomains.some((domain) => hostname === domain.toLowerCase() || hostname.endsWith(`.${domain.toLowerCase()}`))) return true;
  return hostname.endsWith(".gov")
    || /\.gov\.[a-z]{2,}$/.test(hostname)
    || hostname.endsWith(".nic.in")
    || hostname.endsWith(".edu")
    || /\.ac\.[a-z]{2,}$/.test(hostname);
}

function queryNeedsCurrentYear(query: string): boolean {
  return /\b(prices?|rates?|tax(?:es)?|laws?|wages?|statistics?)\b/i.test(query);
}

function currentYear(): number {
  return new Date().getFullYear();
}

function searchQuery(query: string): string {
  if (!queryNeedsCurrentYear(query) || new RegExp(String(currentYear())).test(query)) return query;
  return `${query} ${currentYear()}`;
}

export interface ToolResult {
  output: string;
  sources: string[];
  sourceTags?: Record<string, "official" | "other">;
}

function detail(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string") return parsed.error;
    if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string") return parsed.message;
  } catch {
    // Use the raw body below.
  }
  return body.trim() || "Unknown Tavily error";
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function request(query: string, apiKey: string, includeDomains?: string[]): Promise<Response> {
  for (let retry = 0; ; retry += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          query: searchQuery(query),
          max_results: 5,
          search_depth: "basic",
          ...(queryNeedsCurrentYear(query) ? { time_range: "year" } : {}),
          exclude_domains: EXCLUDED_DOMAINS,
          ...(includeDomains && includeDomains.length > 0 ? { include_domains: includeDomains } : {}),
        }),
        signal: controller.signal,
      });
      if (response.ok || !RETRYABLE_STATUS.has(response.status) || retry >= 2) return response;
      await response.text();
      await wait(250 * (retry + 1));
    } catch (error) {
      if (retry >= 2) throw new Error("web_search request failed: " + (error instanceof Error ? error.message : String(error)));
      await wait(250 * (retry + 1));
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const webSearchTool = {
  name: "web_search",
  description: "Search the web for current facts, prices, laws, regulations, or statistics.",
  inputSchema,
  async run(input: unknown): Promise<ToolResult> {
    const { query, include_domains } = inputSchema.parse(input);
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) return { output: "web_search unavailable: no API key", sources: [] };

    const response = await request(query, apiKey, include_domains);
    if (!response.ok) throw new Error("web_search failed with status " + response.status + ": " + detail(await response.text()));
    const payload = responseSchema.parse(await response.json());
    const output = payload.results
      .map((result) => result.title + " | " + result.url + " | " + (result.snippet ?? result.content ?? ""))
      .join("\n")
      .slice(0, 6_000);
    const sources = payload.results.map((result) => result.url);
    return {
      output,
      sources,
      ...(sources.length > 0 ? { sourceTags: Object.fromEntries(sources.map((source) => [source, isOfficialSource(source, include_domains) ? "official" : "other"])) } : {}),
    };
  },
};
