import assert from "node:assert";
import { selectBestResumeForJob, ResumeCandidate } from "../lib/ats/resume-selector";

const RESUMES: ResumeCandidate[] = [
  {
    id: "res-general",
    fileName: "Resume_Loka_Surya_Prakash.pdf",
    filePath: "resumes/user_a/1700000001-Resume_Loka_Surya_Prakash.pdf",
    isActive: true,
    extractedText:
      "Loka Surya Prakash Pentakota\nSoftware Engineer | Full Stack Developer\nReact, Next.js, Node.js, TypeScript, PostgreSQL, Docker, FastAPI",
  },
  {
    id: "res-ai",
    fileName: "Loka Surya Prakash Pentakota - Applied AI Engineer Resume.pdf",
    filePath: "resumes/user_a/1700000002-Loka_Surya_Prakash_Pentakota_-_Applied_AI_Engineer_Resume.pdf",
    isActive: false,
    extractedText:
      "Loka Surya Prakash Pentakota\nApplied AI Engineer\nAgentic AI, LLM orchestration, LangGraph, RAG, PyTorch, Computer Vision, NLP",
  },
  {
    id: "res-fde",
    fileName: "Loka Surya Prakash Pentakota - Forward Deployed Engineer Resume.pdf",
    filePath: "resumes/user_a/1700000003-Loka_Surya_Prakash_Pentakota_-_Forward_Deployed_Engineer_Resume.pdf",
    isActive: false,
    extractedText:
      "Loka Surya Prakash Pentakota\nForward Deployed Engineer\nCustomer-facing integrations, production deployment, stakeholder workflows, FastAPI, Node.js",
  },
  {
    id: "res-tailored-old",
    fileName: "Loka_Surya_Prakash_AI_Tailored.pdf",
    filePath: "resumes/tailored-1700000009.pdf",
    isActive: false,
    extractedText: "Old tailored copy for AI Engineer",
  },
];

const t0 = performance.now();

// 1. AI / ML / Agentic AI role -> Applied AI Engineer Resume
const aiPick = selectBestResumeForJob(
  RESUMES,
  {
    jobTitle: "Agentic AI Engineer",
    jobDescription: "Build multi-agent LLM orchestration pipelines with LangGraph and RAG.",
    requiredSkills: "Python, LLM, Agentic AI, RAG",
  },
  "res-general"
);
assert.strictEqual(aiPick?.resume.id, "res-ai", `Expected res-ai, got ${aiPick?.resume.id}`);

// 2. Forward Deployed Engineer / FDE role -> Forward Deployed Engineer Resume
const fdePick = selectBestResumeForJob(
  RESUMES,
  {
    jobTitle: "Forward Deployed Software Engineer (FDE)",
    jobDescription: "Embed with enterprise customers to deploy production AI and backend integrations.",
    requiredSkills: "Python, APIs, Customer Integrations",
  },
  "res-general"
);
assert.strictEqual(fdePick?.resume.id, "res-fde", `Expected res-fde, got ${fdePick?.resume.id}`);

// 3. Full Stack / Software Engineer role -> General Active Resume
const fsPick = selectBestResumeForJob(
  RESUMES,
  {
    jobTitle: "Full Stack Engineer",
    jobDescription: "Build React and Next.js frontend features and Node.js/PostgreSQL APIs.",
    requiredSkills: "React, TypeScript, Node.js, PostgreSQL",
  },
  "res-general"
);
assert.strictEqual(fsPick?.resume.id, "res-general", `Expected res-general, got ${fsPick?.resume.id}`);

// 4. Generic title with strong AI body -> Applied AI Engineer Resume
const genericAiPick = selectBestResumeForJob(
  RESUMES,
  {
    jobTitle: "Software Engineer",
    jobDescription: "Work on LLM fine-tuning, RAG retrieval, PyTorch, NLP, and agentic workflows.",
    requiredSkills: "PyTorch, RAG, LLM, NLP",
  },
  "res-general"
);
assert.strictEqual(genericAiPick?.resume.id, "res-ai", `Expected res-ai for AI-heavy JD, got ${genericAiPick?.resume.id}`);

// 5. Tailored resumes are never selected as reference
const onlyTailoredFallback = selectBestResumeForJob(
  RESUMES,
  { jobTitle: "AI Engineer", jobDescription: "AI" },
  "res-tailored-old"
);
assert.notStrictEqual(onlyTailoredFallback?.resume.id, "res-tailored-old");

const elapsedMs = (performance.now() - t0).toFixed(2);
console.log(`✅ All resume-selector tests passed in ${elapsedMs}ms!`);
