import assert from "node:assert";
import {
  generateAiCompletion,
  hasConfiguredAiProvider,
  hasGeminiKey,
  hasOpenRouterKey,
  isConfiguredApiKey,
  resolveGeminiFallbackModels,
  resolveOpenRouterModels,
  toOpenRouterModelId,
} from "../lib/ai/provider";
import { extractFromScreenshot, extractJobDetailsFromText } from "../lib/ai/gemini";
import { transcribeDocumentWithAI } from "../lib/ats/parse";

const SAMPLE_RESUME = `
Loka Surya Prakash Pentakota
plsprakash2003@gmail.com | +91-9876543210 | LinkedIn | GitHub

PROFESSIONAL SUMMARY
Software Engineer experienced in building distributed systems, Python microservices, and LLM automation pipelines.

TECHNICAL SKILLS
Languages: Python, TypeScript, SQL
Cloud & DevOps: Docker, Kubernetes, Git

WORK EXPERIENCE
AI Systems Engineer | Julley Online Pvt Ltd | Hyderabad | Jan 2025 - Present
• Engineered Python microservices with Docker and Kubernetes reducing deployment time by 35%.
`;

async function runTests() {
  console.log("==========================================================");
  console.log("🤖 OPENROUTER PRIMARY + GEMINI FALLBACK REGRESSION SUITE");
  console.log("==========================================================");

  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  try {
    // --- Test 1: Key detection & placeholders ---
    assert.strictEqual(isConfiguredApiKey(""), false);
    assert.strictEqual(isConfiguredApiKey("your-openrouter-api-key-here"), false);
    assert.strictEqual(isConfiguredApiKey("your-gemini-api-key-here"), false);
    assert.strictEqual(isConfiguredApiKey("sk-or-v1-abc123"), true);

    process.env.OPENROUTER_API_KEY = "your-openrouter-api-key-here";
    process.env.GEMINI_API_KEY = "your-gemini-api-key-here";
    assert.strictEqual(hasOpenRouterKey(), false);
    assert.strictEqual(hasGeminiKey(), false);
    assert.strictEqual(hasConfiguredAiProvider(), false);

    process.env.OPENROUTER_API_KEY = "sk-or-v1-test-key";
    assert.strictEqual(hasOpenRouterKey(), true);
    assert.strictEqual(hasConfiguredAiProvider(), true);
    console.log("✅ [PASS] Placeholder vs live API key detection works cleanly.");

    // --- Test 2: Model slug mapping & task resolution ---
    assert.strictEqual(toOpenRouterModelId("gemini-2.5-pro"), "google/gemini-2.5-pro-preview");
    assert.strictEqual(toOpenRouterModelId("gemini-3.5-flash"), "google/gemini-3.5-flash");
    assert.strictEqual(toOpenRouterModelId("anthropic/claude-sonnet-5.5"), "anthropic/claude-sonnet-5.5");

    process.env.OPENROUTER_ATS_MODEL = "google/gemini-2.5-pro-preview";
    process.env.OPENROUTER_EMAIL_MODEL = "google/gemini-3.5-flash";
    const atsModels = resolveOpenRouterModels("ats");
    const emailModels = resolveOpenRouterModels("email");
    assert.strictEqual(atsModels[0], "google/gemini-2.5-pro-preview");
    assert.strictEqual(emailModels[0], "google/gemini-3.5-flash");

    process.env.GEMINI_ATS_MODEL = "gemini-2.5-pro";
    const gemFallback = resolveGeminiFallbackModels("ats");
    assert.strictEqual(gemFallback[0], "gemini-2.5-pro");
    console.log("✅ [PASS] Task-specific OpenRouter & Gemini model resolution verified.");

    // --- Test 3: OpenRouter called FIRST as primary (text & multimodal) ---
    const callOrder: string[] = [];
    let lastOpenRouterBody: Record<string, unknown> | null = null;
    let lastOpenRouterHeaders: Record<string, string> | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://openrouter.ai/")) {
        callOrder.push("openrouter");
        lastOpenRouterHeaders = (init?.headers as Record<string, string>) || {};
        lastOpenRouterBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    category: "JOB_POST",
                    companyName: "Acme Cloud",
                    jobTitle: "Platform Engineer",
                    recipientEmail: "jobs@acmecloud.io",
                    linkedInUrls: [],
                    applicationUrls: [],
                    otherUrls: [],
                    jobDescription: "Build Kubernetes clusters in Python.",
                    requiredSkills: ["Python", "Kubernetes"],
                    experienceRequirements: "2+ years",
                    location: "Remote",
                    workMode: "Remote",
                    contactName: null,
                    contactRole: null,
                    evidenceText: "Hiring Platform Engineer at Acme Cloud",
                    confidence: "HIGH",
                    manualReviewReason: null,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      callOrder.push("gemini");
      throw new Error("Gemini should not be called when OpenRouter succeeds");
    }) as typeof fetch;

    process.env.OPENROUTER_API_KEY = "sk-or-v1-live-test";
    process.env.GEMINI_API_KEY = "AIzaSyTestFallbackKey";
    process.env.OPENROUTER_EXTRACTION_MODEL = "google/gemini-2.5-pro-preview";

    const fakePng = Buffer.from("fake-png-bytes");
    const extracted = await extractFromScreenshot(fakePng, "image/png");
    assert.deepStrictEqual(callOrder, ["openrouter"]);
    assert.strictEqual(extracted.companyName, "Acme Cloud");
    assert.strictEqual(extracted.recipientEmail, "jobs@acmecloud.io");
    assert.strictEqual(lastOpenRouterHeaders?.Authorization, "Bearer sk-or-v1-live-test");
    assert.strictEqual(lastOpenRouterBody?.model, "google/gemini-2.5-pro-preview");
    assert.deepStrictEqual(lastOpenRouterBody?.response_format, { type: "json_object" });
    assert.ok(typeof lastOpenRouterBody?.max_tokens === "number" && (lastOpenRouterBody.max_tokens as number) <= 4096);

    const messages = lastOpenRouterBody?.messages as Array<{ role: string; content: unknown }>;
    const userMsg = messages.find((m) => m.role === "user");
    assert.ok(Array.isArray(userMsg?.content), "Multimodal request must send content parts array");
    const hasImagePart = (userMsg!.content as Array<{ type: string; image_url?: { url: string } }>).some(
      (p) => p.type === "image_url" && p.image_url?.url.startsWith("data:image/png;base64,")
    );
    assert.ok(hasImagePart, "Multimodal request must serialize image as base64 data URL");

    // Also verify extractJobDetailsFromText & transcribeDocumentWithAI route via OpenRouter first
    await extractJobDetailsFromText("Hiring Backend Engineer at BetaCorp. Email hr@betacorp.com");
    assert.deepStrictEqual(callOrder, ["openrouter", "openrouter"]);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://openrouter.ai/")) {
        callOrder.push("openrouter-ocr");
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: SAMPLE_RESUME.trim() } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error("Unexpected fetch URL: " + url);
    }) as typeof fetch;

    const transcribed = await transcribeDocumentWithAI(fakePng, "image/png", false);
    assert.ok(transcribed.includes("Loka Surya Prakash Pentakota"));
    assert.strictEqual(callOrder[callOrder.length - 1], "openrouter-ocr");
    console.log("✅ [PASS] OpenRouter executes first across multimodal, text extraction, and OCR.");

    // --- Test 4: OpenRouter 402 (credits exhausted) falls back fast to Gemini ---
    const fallbackCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://openrouter.ai/")) {
        fallbackCalls.push("openrouter-402");
        return new Response(
          JSON.stringify({ error: { message: "Insufficient credits on account", code: 402 } }),
          { status: 402, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        fallbackCalls.push("gemini-fallback");
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: '{"status":"ok-from-gemini"}' }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error("Unexpected fetch URL: " + url);
    }) as typeof fetch;

    const fallbackRes = await generateAiCompletion({
      task: "ats",
      label: "Fallback 402 test",
      prompt: "Return JSON",
      responseMimeType: "application/json",
    });

    assert.strictEqual(fallbackRes.provider, "gemini");
    assert.strictEqual(fallbackRes.text, '{"status":"ok-from-gemini"}');
    assert.strictEqual(
      fallbackCalls.filter((c) => c === "openrouter-402").length,
      1,
      "402 credits error must fail fast from OpenRouter without retrying additional OpenRouter models"
    );
    assert.strictEqual(fallbackCalls.filter((c) => c === "gemini-fallback").length, 1);
    console.log("✅ [PASS] OpenRouter 402 (credits exhausted) fails fast and switches cleanly to Gemini fallback.");

    // --- Test 5: OpenRouter skipped cleanly when unconfigured, goes straight to Gemini ---
    process.env.OPENROUTER_API_KEY = "your-openrouter-api-key-here";
    const directGeminiCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://openrouter.ai/")) {
        throw new Error("OpenRouter must not be called when OPENROUTER_API_KEY is a placeholder");
      }
      directGeminiCalls.push(url);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "hello from gemini" }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const gemOnly = await generateAiCompletion({
      task: "email",
      label: "Gemini-only fallback",
      prompt: "Say hello",
    });
    assert.strictEqual(gemOnly.provider, "gemini");
    assert.strictEqual(directGeminiCalls.length, 1);
    console.log("✅ [PASS] Unconfigured OpenRouter falls back seamlessly to Gemini.");

    console.log("\n==========================================================");
    console.log("🎉 ALL OPENROUTER + GEMINI FALLBACK TESTS PASSED!");
    console.log("==========================================================");
  } finally {
    globalThis.fetch = originalFetch;
    process.env = savedEnv;
  }
}

runTests().catch((err) => {
  console.error("❌ TEST FAILED:", err);
  process.exit(1);
});
