import { z } from "zod";

const geminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({
          parts: z.array(z.object({ text: z.string() })),
        }),
      }),
    )
    .min(1),
});

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const PRIMARY_MAX_RETRIES = 4;
const FALLBACK_MAX_RETRIES = 3;
const BACKOFF_MS = [2_000, 4_000, 8_000, 16_000];

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  responseMimeType?: string;
  model?: string;
  stage?: string;
}

class GeminiHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GeminiHttpError";
  }
}

class GeminiNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiNetworkError";
  }
}

function modelName(value: string): string {
  return value.replace(/^models\//, "");
}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function errorDetail(body: string, apiKey: string): string {
  let detail = body.trim();
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
      const apiError = parsed.error;
      if (typeof apiError === "object" && apiError !== null && "message" in apiError && typeof apiError.message === "string") {
        detail = apiError.message;
      }
    } else if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string") {
      detail = parsed.message;
    }
  } catch {
    // Keep the raw response body when it is not JSON.
  }
  return detail.replaceAll(apiKey, "[redacted]") || "Unknown error";
}

function isRetryable(error: unknown): boolean {
  return error instanceof GeminiHttpError
    ? RETRYABLE_STATUS_CODES.has(error.status)
    : error instanceof GeminiNetworkError;
}

function retryReason(error: unknown): string {
  return error instanceof GeminiHttpError ? String(error.status) : "network error";
}

function configuredTimeout(options: ChatOptions): number {
  if (options.timeoutMs !== undefined) return options.timeoutMs;
  const configured = Number(process.env.LLM_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 120_000;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function requestOnce(
  model: string,
  system: string,
  user: string,
  apiKey: string,
  options: ChatOptions,
): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), configuredTimeout(options));

  try {
    let response: Response;
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts: [{ text: user }] }],
            generationConfig: {
              ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
              ...(options.maxTokens === undefined ? {} : { maxOutputTokens: options.maxTokens }),
              ...(options.responseMimeType === undefined ? {} : { responseMimeType: options.responseMimeType }),
            },
          }),
          signal: controller.signal,
        },
      );
    } catch (error) {
      throw new GeminiNetworkError(error instanceof Error ? error.message : String(error));
    }

    if (!response.ok) {
      throw new GeminiHttpError(
        response.status,
        `Gemini API request failed with status ${response.status}: ${errorDetail(await response.text(), apiKey)}`,
        retryAfterMilliseconds(response.headers.get("Retry-After")),
      );
    }

    const payload = geminiResponseSchema.parse(await response.json());
    const text = payload.candidates[0].content.parts.map((part) => part.text).join("");
    if (!text) throw new Error("Gemini API returned an empty response");
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

async function requestWithRetries(
  model: string,
  system: string,
  user: string,
  apiKey: string,
  options: ChatOptions,
  maxRetries: number,
): Promise<string> {
  console.info(`[llm] ${options.stage ?? "unknown"} using model ${model}`);
  for (let retry = 0; ; retry += 1) {
    try {
      return await requestOnce(model, system, user, apiKey, options);
    } catch (error) {
      if (options.stage === "critic" && error instanceof GeminiHttpError && error.status >= 400 && error.status < 500) {
        console.warn(`[llm] critic model failed with ${error.message}`);
      }
      if (!isRetryable(error) || retry >= maxRetries) throw error;
      const delay = error instanceof GeminiHttpError && error.retryAfterMs !== undefined
        ? error.retryAfterMs
        : BACKOFF_MS[retry] + Math.floor(Math.random() * 250);
      console.info(`retry ${retry + 1}/${maxRetries} after ${retryReason(error)}, waiting ${Math.ceil(delay / 1_000)}s`);
      await wait(delay);
    }
  }
}

export async function chat(system: string, user: string, options: ChatOptions = {}): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");

  const configuredModel = process.env.GEMINI_MODEL;
  if (!configuredModel) throw new Error("GEMINI_MODEL is not configured");
  const primaryModel = modelName(configuredModel);
  const configuredCriticModel = process.env.GEMINI_CRITIC_MODEL;
  const criticModel = options.stage === "critic" ? configuredCriticModel : undefined;
  const writerModel = options.stage === "assembler" || options.stage === "reviser" ? process.env.GEMINI_WRITER_MODEL : undefined;
  const requestedModel = options.model
    ? modelName(options.model)
    : criticModel
      ? modelName(criticModel)
      : writerModel
        ? modelName(writerModel)
        : options.stage === "assembler" || options.stage === "reviser"
          ? configuredCriticModel ? modelName(configuredCriticModel) : primaryModel
          : primaryModel;
  const fallbackModels = options.stage === "assembler" || options.stage === "reviser"
    ? [configuredCriticModel, primaryModel]
    : options.stage === "critic"
      ? [primaryModel]
      : [process.env.GEMINI_FALLBACK_MODEL];
  const models = [requestedModel, ...fallbackModels.filter((model): model is string => Boolean(model)).map(modelName)]
    .filter((model, index, all) => model !== "" && all.indexOf(model) === index);

  let lastError: unknown;
  for (let index = 0; index < models.length; index += 1) {
    const model = models[index];
    try {
      return await requestWithRetries(model, system, user, apiKey, options, index === 0 ? PRIMARY_MAX_RETRIES : FALLBACK_MAX_RETRIES);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || index === models.length - 1) throw error;
      console.info(`[llm] using fallback model ${models[index + 1]}`);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
