import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateTool } from "../src/lib/agent/tools/calculate";
import { makeDocumentTool } from "../src/lib/agent/tools/makeDocument";
import { isOfficialSource, webSearchTool } from "../src/lib/agent/tools/webSearch";

describe("tools", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("web_search formats results and returns their URLs", async () => {
    vi.stubEnv("TAVILY_API_KEY", "tavily-test-key");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      results: [
        { title: "One", url: "https://example.com/one", content: "First result" },
        { title: "Two", url: "https://example.com/two", content: "Second result" },
      ],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await webSearchTool.run({ query: "current prices" });

    expect(result.output).toContain("One | https://example.com/one | First result");
    expect(result.sources).toEqual(["https://example.com/one", "https://example.com/two"]);
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(requestBody).toMatchObject({ api_key: "tavily-test-key", query: `current prices ${new Date().getFullYear()}`, max_results: 5, time_range: "year" });
    expect(requestBody.exclude_domains).toEqual(expect.arrayContaining(["quora.com", "linkedin.com", "medium.com"]));
  });

  it("passes official source domains to Tavily", async () => {
    vi.stubEnv("TAVILY_API_KEY", "tavily-test-key");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ results: [{ title: "Official", url: "https://gov.in/rules", snippet: "Rules" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await webSearchTool.run({ query: "tax rules", include_domains: ["gov.in"] });

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ include_domains: ["gov.in"], time_range: "year" });
    expect(result.sourceTags).toEqual({ "https://gov.in/rules": "official" });
  });

  it("classifies official hostnames", () => {
    expect(isOfficialSource("https://agency.gov.in/rules")).toBe(true);
    expect(isOfficialSource("https://college.edu/catalog")).toBe(true);
    expect(isOfficialSource("https://example.com/article")).toBe(false);
    expect(isOfficialSource("https://data.example.com/report", ["example.com"])).toBe(true);
  });

  it("web_search reports a missing key without throwing", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    await expect(webSearchTool.run({ query: "anything" })).resolves.toEqual({
      output: "web_search unavailable: no API key",
      sources: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("web_search retries a 429", async () => {
    vi.useFakeTimers();
    vi.stubEnv("TAVILY_API_KEY", "tavily-test-key");
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = webSearchTool.run({ query: "retry me" });
    await vi.advanceTimersByTimeAsync(250);

    await expect(result).resolves.toEqual({ output: "", sources: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("calculate observes precedence, parentheses, and sum", async () => {
    await expect(calculateTool.run({ expression: "2 + 3 * 4" })).resolves.toMatchObject({ output: "14" });
    await expect(calculateTool.run({ expression: "(2 + 3) * 4" })).resolves.toMatchObject({ output: "20" });
    await expect(calculateTool.run({ expression: "sum(1, 2, 3^2)" })).resolves.toMatchObject({ output: "12" });
    await expect(calculateTool.run({ expression: "sum([1, 2, 3])" })).resolves.toMatchObject({ output: "6" });
    await expect(calculateTool.run({ expression: "avg([2, 4, 6])" })).resolves.toMatchObject({ output: "4" });
    await expect(calculateTool.run({ expression: "min(8, 3, 5)" })).resolves.toMatchObject({ output: "3" });
    await expect(calculateTool.run({ expression: "max([8, 3, 5])" })).resolves.toMatchObject({ output: "8" });
  });

  it("calculate rejects division by zero and code injection", async () => {
    await expect(calculateTool.run({ expression: "1 / 0" })).rejects.toThrow("division by zero");
    await expect(calculateTool.run({ expression: "process.exit()" })).rejects.toThrow("invalid input");
  });

  it("make_document rejects path separators", async () => {
    await expect(makeDocumentTool.run({ markdown: "# Secret", filename: "..\\evil.md" })).rejects.toThrow("path separators");
  });
});
