import { GoogleGenAI, ThinkingLevel } from "@google/genai";

export type AiTask = "extraction" | "email" | "ats" | "latex";

export interface AiImagePart {
  buffer: Buffer;
  mimeType: string;
}

export interface AiCallOptions {
  task: AiTask;
  label: string;
  prompt: string;
  systemInstruction?: string;
  images?: AiImagePart[];
  /** Explicit OpenRouter model IDs to try in order before falling back to Gemini. */
  openRouterModels?: string[];
  /** Explicit Gemini model IDs to try during fallback (or when OpenRouter is unconfigured). */
  geminiModels?: string[];
  temperature?: number;
  maxOutputTokens?: number;
  responseMimeType?: "application/json" | "text/plain";
  /** Optional structured JSON schema used by Gemini's native SDK. OpenRouter enforces json_object + prompt schema. */
  geminiResponseSchema?: unknown;
  /** Optional per-model Gemini thinking config. */
  geminiThinkingConfig?: (modelName: string) => Record<string, unknown>;
  timeoutMs?: number;
  /** Optional response validator; returning false causes fallback to the next model/provider. */
  validateResponse?: (text: string) => boolean;
}

export interface AiCallResult {
  text: string;
  provider: "openrouter" | "gemini";
  model: string;
}

const DEFAULT_TIMEOUT_MS = parseInt(process.env.AI_TIMEOUT_MS || process.env.GEMINI_TIMEOUT_MS || "90000", 10);
const MAX_TRANSIENT_ATTEMPTS = 3;

const PLACEHOLDER_KEY_PATTERNS = [
  /^your[-_]/i,
  /^replace[-_]/i,
  /^sk-or-v1-your/i,
  /^placeholder/i,
];

export function isConfiguredApiKey(value?: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_KEY_PATTERNS.some((re) => re.test(trimmed));
}

export function hasOpenRouterKey(): boolean {
  return isConfiguredApiKey(process.env.OPENROUTER_API_KEY);
}

export function hasGeminiKey(): boolean {
  return isConfiguredApiKey(process.env.GEMINI_API_KEY);
}

export function hasConfiguredAiProvider(): boolean {
  return hasOpenRouterKey() || hasGeminiKey();
}

export function getOpenRouterApiKey(): string {
  const key = process.env.OPENROUTER_API_KEY;
  if (!isConfiguredApiKey(key)) {
    throw new Error(
      "OPENROUTER_API_KEY is not configured in .env. Set a valid OpenRouter key from https://openrouter.ai/keys"
    );
  }
  return key.trim();
}

export function getGeminiClient(timeoutMs = DEFAULT_TIMEOUT_MS): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!isConfiguredApiKey(apiKey)) {
    throw new Error(
      "GEMINI_API_KEY is not configured in .env. Set a valid Gemini API key from https://aistudio.google.com/"
    );
  }
  return new GoogleGenAI({ apiKey: apiKey.trim(), httpOptions: { timeout: timeoutMs } });
}

export function isTransientAiError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /\b(429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE|overloaded|timed? ?out|timeout|abort|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND/i.test(
    msg
  );
}

export function isDailyQuotaExhaustedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/GenerateRequestsPerDay|PerDayPerProject|daily.*quota|quota.*per.*day/i.test(msg)) {
    return true;
  }
  const retryMatch = msg.match(/retryDelay["']?\s*:\s*["']?(\d+)s/i);
  if (retryMatch && parseInt(retryMatch[1], 10) >= 60) {
    return true;
  }
  return false;
}

function isNonRetriableOpenRouterBillingOrAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(401|402|403)\b|insufficient credits|more credits|invalid.*api key|unauthorized|payment required/i.test(
    msg
  );
}

/**
 * Maps a Gemini model name (or already-qualified OpenRouter slug) to the corresponding OpenRouter model slug,
 * automatically upgrading retired Gemini 2.0/2.5 model IDs.
 */
export function toOpenRouterModelId(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "google/gemini-3.8-flash";

  const normalized = trimmed.toLowerCase();
  if (
    normalized === "gemini-2.5-pro" ||
    normalized === "google/gemini-2.5-pro" ||
    normalized === "google/gemini-2.5-pro-preview"
  ) {
    return "google/gemini-3.8-flash";
  }
  if (normalized === "gemini-2.5-flash" || normalized === "google/gemini-2.5-flash") {
    return "google/gemini-3.5-flash";
  }
  if (normalized === "gemini-2.0-flash" || normalized === "google/gemini-2.0-flash") {
    return "google/gemini-3.5-flash-lite";
  }
  if (trimmed.includes("/")) return trimmed;
  return `google/${trimmed}`;
}

function normalizeGeminiModelId(model: string): string {
  const stripped = model.replace(/^google\//i, "").trim();
  const lower = stripped.toLowerCase();
  if (lower === "gemini-2.5-pro") return "gemini-3.8-flash";
  if (lower === "gemini-2.5-flash" || lower === "gemini-2.0-flash") return "gemini-3.5-flash-lite";
  return stripped;
}

/** Resolves ordered OpenRouter candidate models for the given task. */
export function resolveOpenRouterModels(task: AiTask, explicit?: string[]): string[] {
  const taskEnvMap: Record<AiTask, string | undefined> = {
    extraction: process.env.OPENROUTER_EXTRACTION_MODEL || process.env.GEMINI_EXTRACTION_MODEL,
    email: process.env.OPENROUTER_EMAIL_MODEL || process.env.GEMINI_EMAIL_MODEL,
    ats: process.env.OPENROUTER_ATS_MODEL || process.env.GEMINI_ATS_MODEL,
    latex: process.env.OPENROUTER_LATEX_MODEL || process.env.OPENROUTER_EXTRACTION_MODEL || process.env.GEMINI_EXTRACTION_MODEL,
  };

  const defaultsByTask: Record<AiTask, string[]> = {
    extraction: ["google/gemini-3.8-flash", "google/gemini-3.5-flash"],
    email: ["google/gemini-3.5-flash", "google/gemini-3.8-flash"],
    ats: ["google/gemini-3.8-flash", "google/gemini-3.5-flash"],
    latex: ["google/gemini-3.8-flash", "google/gemini-3.5-flash"],
  };

  const rawList = [
    ...(explicit || []),
    taskEnvMap[task],
    process.env.OPENROUTER_MODEL,
    process.env.GEMINI_MODEL,
    ...defaultsByTask[task],
  ].filter((m): m is string => Boolean(m && m.trim()));

  return Array.from(new Set(rawList.map(toOpenRouterModelId)));
}

/** Resolves ordered Gemini fallback candidate models for the given task. */
export function resolveGeminiFallbackModels(task: AiTask, explicit?: string[]): string[] {
  const taskEnvMap: Record<AiTask, string | undefined> = {
    extraction: process.env.GEMINI_EXTRACTION_MODEL,
    email: process.env.GEMINI_EMAIL_MODEL,
    ats: process.env.GEMINI_ATS_MODEL,
    latex: process.env.GEMINI_EXTRACTION_MODEL,
  };

  const defaultsByTask: Record<AiTask, string[]> = {
    extraction: ["gemini-3.8-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"],
    email: ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
    ats: ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.5-flash"],
    latex: ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.5-flash"],
  };

  const rawList = [
    ...(explicit || []),
    taskEnvMap[task],
    process.env.GEMINI_MODEL,
    ...defaultsByTask[task],
  ].filter((m): m is string => Boolean(m && m.trim()));

  return Array.from(new Set(rawList.map(normalizeGeminiModelId)));
}

export async function withAiRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (
        attempt === MAX_TRANSIENT_ATTEMPTS ||
        !isTransientAiError(err) ||
        isDailyQuotaExhaustedError(err) ||
        isNonRetriableOpenRouterBillingOrAuthError(err)
      ) {
        break;
      }
      const delay = 1500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
      console.warn(
        `${label} transient failure (attempt ${attempt}/${MAX_TRANSIENT_ATTEMPTS}); retrying in ${delay}ms:`,
        err instanceof Error ? err.message : err
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function defaultMaxTokensForTask(task: AiTask): number {
  switch (task) {
    case "email":
      return 2048;
    case "extraction":
      return 4096;
    case "ats":
    case "latex":
    default:
      return 8192;
  }
}

function extractOpenRouterMessageText(data: unknown): string {
  const payload = data as {
    error?: { message?: string; code?: string | number };
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };

  if (payload?.error) {
    const code = payload.error.code ? ` (${payload.error.code})` : "";
    throw new Error(`OpenRouter API error${code}: ${payload.error.message || JSON.stringify(payload.error)}`);
  }

  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

async function callOpenRouterModel(model: string, options: AiCallOptions): Promise<string> {
  const apiKey = getOpenRouterApiKey();
  const baseUrl = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const messages: Array<{
    role: "system" | "user";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
  }> = [];

  if (options.systemInstruction && options.systemInstruction.trim()) {
    messages.push({ role: "system", content: options.systemInstruction });
  }

  if (options.images && options.images.length > 0) {
    messages.push({
      role: "user",
      content: [
        ...options.images.map((img) => ({
          type: "image_url" as const,
          image_url: {
            url: `data:${img.mimeType || "image/png"};base64,${img.buffer.toString("base64")}`,
          },
        })),
        { type: "text" as const, text: options.prompt },
      ],
    });
  } else {
    messages.push({ role: "user", content: options.prompt });
  }

  const buildBody = (useJsonFormat: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: options.maxOutputTokens ?? defaultMaxTokensForTask(options.task),
    };
    if (typeof options.temperature === "number") {
      body.temperature = options.temperature;
    }
    if (useJsonFormat && options.responseMimeType === "application/json") {
      body.response_format = { type: "json_object" };
    }
    // Match low reasoning effort for Gemini 3+ email/extraction models on OpenRouter
    if (
      (options.task === "email" || options.task === "extraction") &&
      /gemini-[3-9]/i.test(model)
    ) {
      const effort = (process.env.OPENROUTER_REASONING_EFFORT || process.env.GEMINI_EMAIL_THINKING || "low").toLowerCase();
      if (effort === "low" || effort === "medium" || effort === "high") {
        body.reasoning = { effort };
      }
    }
    return body;
  };

  const execute = async (useJsonFormat: boolean): Promise<string> => {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
        "X-Title": "ApplyPilot",
      },
      body: JSON.stringify(buildBody(useJsonFormat)),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const rawErr = await res.text().catch(() => "");
      let detail = rawErr;
      try {
        const parsedErr = JSON.parse(rawErr) as { error?: { message?: string } };
        if (parsedErr?.error?.message) detail = parsedErr.error.message;
      } catch {}

      if (useJsonFormat && res.status === 400 && /response_format/i.test(detail)) {
        return execute(false);
      }
      throw new Error(`OpenRouter API error (${res.status}): ${detail || res.statusText}`);
    }

    const json = await res.json();
    return extractOpenRouterMessageText(json);
  };

  return execute(options.responseMimeType === "application/json");
}

function defaultGeminiThinkingConfig(modelName: string, task: AiTask): Record<string, unknown> {
  if (task === "extraction") {
    if (modelName.startsWith("gemini-3")) return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
    if (/gemini-2\.5-flash/.test(modelName)) return { thinkingConfig: { thinkingBudget: 0 } };
    return {};
  }
  if (task === "email") {
    const level = (process.env.GEMINI_EMAIL_THINKING || "low").toLowerCase();
    if (/^gemini-(?:[3-9]|pro-latest|flash-latest)/.test(modelName)) {
      return level === "low"
        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
        : level === "high"
          ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } }
          : {};
    }
    return { temperature: 0.6 };
  }
  return {};
}

async function callGeminiModel(model: string, options: AiCallOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = getGeminiClient(timeoutMs);

  const parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> = [];
  if (options.images && options.images.length > 0) {
    for (const img of options.images) {
      parts.push({
        inlineData: {
          data: img.buffer.toString("base64"),
          mimeType: img.mimeType || "image/png",
        },
      });
    }
  }
  parts.push({ text: options.prompt });

  const thinkingCfg = options.geminiThinkingConfig
    ? options.geminiThinkingConfig(model)
    : defaultGeminiThinkingConfig(model, options.task);

  const config: Record<string, unknown> = {
    ...thinkingCfg,
  };
  if (options.systemInstruction) {
    config.systemInstruction = options.systemInstruction;
  }
  if (typeof options.temperature === "number") {
    config.temperature = options.temperature;
  }
  if (typeof options.maxOutputTokens === "number") {
    config.maxOutputTokens = options.maxOutputTokens;
  }
  if (options.responseMimeType) {
    config.responseMimeType = options.responseMimeType;
  }
  if (options.geminiResponseSchema) {
    config.responseSchema = options.geminiResponseSchema;
  }

  const response = await client.models.generateContent({
    model,
    contents: [{ role: "user", parts }],
    config,
  });

  return response.text?.trim() || "";
}

/**
 * Unified AI execution:
 * 1. Primary: OpenRouter (`OPENROUTER_API_KEY`), trying task-appropriate OpenRouter models.
 * 2. Fallback: Direct Google Gemini API (`GEMINI_API_KEY`) whenever OpenRouter is unconfigured,
 *    credits are exhausted (402), rate-limited, or errors out.
 */
export async function generateAiCompletion(options: AiCallOptions): Promise<AiCallResult> {
  if (!hasConfiguredAiProvider()) {
    throw new Error(
      "No AI provider configured. Set OPENROUTER_API_KEY (primary) or GEMINI_API_KEY (fallback) in .env."
    );
  }

  let lastError: unknown = null;

  // 1. Primary Provider: OpenRouter
  if (hasOpenRouterKey()) {
    const orModels = resolveOpenRouterModels(options.task, options.openRouterModels);
    for (const model of orModels) {
      try {
        const text = await withAiRetry(`OpenRouter ${options.label} (${model})`, () =>
          callOpenRouterModel(model, options)
        );
        if (text && (!options.validateResponse || options.validateResponse(text))) {
          return { text, provider: "openrouter", model };
        }
        lastError = new Error(`OpenRouter model ${model} returned an empty or invalid response.`);
        console.warn(`${options.label}: OpenRouter (${model}) returned invalid/empty output; trying next.`);
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`${options.label}: OpenRouter (${model}) failed (${msg}); trying next.`);
        if (isNonRetriableOpenRouterBillingOrAuthError(err)) {
          // Credits exhausted or invalid key on OpenRouter -> skip remaining OpenRouter models and fall back to Gemini immediately
          break;
        }
      }
    }
  }

  // 2. Fallback Provider: Google Gemini
  if (hasGeminiKey()) {
    if (hasOpenRouterKey() && lastError) {
      console.warn(
        `${options.label}: Falling back from OpenRouter to Google Gemini API (${
          lastError instanceof Error ? lastError.message : String(lastError)
        }).`
      );
    }
    const gemModels = resolveGeminiFallbackModels(options.task, options.geminiModels);
    for (const model of gemModels) {
      try {
        const text = await withAiRetry(`Gemini ${options.label} (${model})`, () =>
          callGeminiModel(model, options)
        );
        if (text && (!options.validateResponse || options.validateResponse(text))) {
          return { text, provider: "gemini", model };
        }
        lastError = new Error(`Gemini model ${model} returned an empty or invalid response.`);
        console.warn(`${options.label}: Gemini (${model}) returned invalid/empty output; trying next.`);
      } catch (err) {
        lastError = err;
        console.warn(
          `${options.label}: Gemini (${model}) failed (${err instanceof Error ? err.message : String(err)}); trying next.`
        );
      }
    }
  }

  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new Error(`${options.label}: All configured AI providers (OpenRouter + Gemini) failed.`);
}
