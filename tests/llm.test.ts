import { afterEach, describe, expect, it, vi } from "vitest";
import { chat } from "../src/lib/agent/llm";

describe("chat", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("calls Gemini and returns the generated text", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "models/gemini-test");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Generated answer" }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      chat("You are helpful.", "Write a plan.", {
        temperature: 0.2,
        maxTokens: 100,
        responseMimeType: "application/json",
      }),
    ).resolves.toBe("Generated answer");

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent?key=test-key",
    );
    expect(request?.method).toBe("POST");
    expect(JSON.parse(String(request?.body))).toMatchObject({
      systemInstruction: { parts: [{ text: "You are helpful." }] },
      contents: [{ role: "user", parts: [{ text: "Write a plan." }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 100, responseMimeType: "application/json" },
    });
  });

  it("includes the Gemini error message without exposing the API key", async () => {
    vi.stubEnv("GEMINI_API_KEY", "secret-key");
    vi.stubEnv("GEMINI_MODEL", "gemini-missing");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "Model not found" } }), { status: 404 }),
      ),
    );

    const error = await chat("system", "user").catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Gemini API request failed with status 404: Model not found");
    expect((error as Error).message).not.toContain("secret-key");
  });

  it("throws clearly when GEMINI_MODEL is missing", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");

    await expect(chat("system", "user")).rejects.toThrow("GEMINI_MODEL is not configured");
  });

  it("uses GEMINI_CRITIC_MODEL and logs the critic stage model", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "gemini-main");
    vi.stubEnv("GEMINI_CRITIC_MODEL", "models/gemini-critic");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200 }),
    );
    const logMock = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", fetchMock);

    await expect(chat("system", "user", { stage: "critic" })).resolves.toBe("ok");

    expect(String(fetchMock.mock.calls[0][0])).toContain("gemini-critic");
    expect(logMock).toHaveBeenCalledWith("[llm] critic using model gemini-critic");
  });

  it("succeeds after two retryable 503 responses", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "gemini-primary");
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = chat("system", "user");
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);

    await expect(result).resolves.toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 404", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "gemini-primary");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Model not found" } }), { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(chat("system", "user")).rejects.toThrow("Model not found");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("uses the fallback model after primary retries are exhausted", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "models/gemini-primary");
    vi.stubEnv("GEMINI_FALLBACK_MODEL", "models/gemini-fallback");
    const fetchMock = vi.fn<typeof fetch>();
    for (let i = 0; i < 5; i += 1) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503 }));
    }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "fallback ok" }] } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = chat("system", "user");
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await vi.advanceTimersByTimeAsync(16_000);

    await expect(result).resolves.toBe("fallback ok");
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(String(fetchMock.mock.calls[5][0])).toContain("gemini-fallback");
  });

  it("uses the writer model and falls back to critic before main", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "gemini-main");
    vi.stubEnv("GEMINI_CRITIC_MODEL", "gemini-critic");
    vi.stubEnv("GEMINI_WRITER_MODEL", "gemini-writer");
    const fetchMock = vi.fn<typeof fetch>();
    for (let i = 0; i < 5; i += 1) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "writer busy" } }), { status: 503 }));
    }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "critic fallback" }] } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = chat("system", "user", { stage: "assembler" });
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await vi.advanceTimersByTimeAsync(16_000);

    await expect(result).resolves.toBe("critic fallback");
    expect(String(fetchMock.mock.calls[0][0])).toContain("gemini-writer");
    expect(String(fetchMock.mock.calls[5][0])).toContain("gemini-critic");
  });
});
