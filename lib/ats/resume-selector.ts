import { detectRoleFamily, ROLE_PROFILES, RoleFamily, scoreTextForRole } from "@/lib/ats/role-profile";

export interface ResumeCandidate {
  id: string;
  fileName: string;
  filePath: string;
  extractedText: string;
  isActive: boolean;
  updatedAt?: Date | string;
}

export interface JobContextForResumeSelection {
  jobTitle?: string | null;
  jobDescription?: string | null;
  requiredSkills?: string | null;
}

export interface ResumeSelectionResult<T extends ResumeCandidate> {
  resume: T;
  jobFamily: RoleFamily;
  resumeFamily: RoleFamily;
  reason: string;
}

const TAILORED_PATH_RE = /(?:^|\/)tailored-/i;

/** Excludes auto-generated tailored resume artifacts so only user-uploaded reference resumes compete. */
export function isReferenceResume(resume: Pick<ResumeCandidate, "filePath">): boolean {
  return !TAILORED_PATH_RE.test(resume.filePath || "");
}

/**
 * Infers the primary role family of a resume from its filename first, then its header/summary lines.
 */
export function detectResumeSpecialty(resume: Pick<ResumeCandidate, "fileName" | "extractedText">): {
  fileFamily: RoleFamily;
  headFamily: RoleFamily;
} {
  const name = (resume.fileName || "").toLowerCase();
  let fileFamily: RoleFamily = "generic";
  if (/\bfde\b|forward[-_\s]?deployed/i.test(name)) {
    fileFamily = "forward-deployed";
  } else if (/\bapplied[-_\s]?ai\b|\bagentic\b|\bgenai\b|\bllm|\bml[-_\s]?engineer|\bai[-_\s]?(?:engineer|resume|ml)\b/i.test(name)) {
    fileFamily = "ai";
  } else {
    fileFamily = detectRoleFamily(resume.fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " "));
  }

  const head = (resume.extractedText || "").split(/\r?\n/).slice(0, 12).join("\n");
  const headFamily = detectRoleFamily(null, head);

  return { fileFamily, headFamily };
}

function detectJobFamily(job: JobContextForResumeSelection): RoleFamily {
  const title = (job.jobTitle || "").trim();
  const body = [job.jobDescription, job.requiredSkills].filter(Boolean).join("\n");
  if (/\bfde\b/i.test(title)) return "forward-deployed";
  return detectRoleFamily(title, body);
}

function extractJdKeywords(job: JobContextForResumeSelection): string[] {
  const raw = [job.jobTitle, job.requiredSkills].filter(Boolean).join(",");
  return raw
    .split(/[,;\n|/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 40);
}

/**
 * Deterministically selects the best reference resume for a given job post from the user's saved resumes.
 * Zero extra LLM/API calls; runs in-memory in <1ms.
 */
export function selectBestResumeForJob<T extends ResumeCandidate>(
  candidates: T[],
  job: JobContextForResumeSelection,
  preferredFallbackId?: string | null
): ResumeSelectionResult<T> | null {
  const references = candidates.filter(isReferenceResume);
  const pool = references.length > 0 ? references : candidates;
  if (pool.length === 0) return null;

  const jobFamily = detectJobFamily(job);
  const jdKeywords = extractJdKeywords(job);

  let best = pool[0];
  let bestScore = -Infinity;
  let bestFamily: RoleFamily = "generic";
  let bestReason = "default";

  for (const r of pool) {
    const { fileFamily, headFamily } = detectResumeSpecialty(r);
    const effectiveFamily = fileFamily !== "generic" ? fileFamily : headFamily;
    let score = 0;
    const reasons: string[] = [];

    if (jobFamily !== "generic") {
      if (fileFamily === jobFamily) {
        score += 100;
        reasons.push(`filename matches ${ROLE_PROFILES[jobFamily].label}`);
      } else if (headFamily === jobFamily) {
        score += 50;
        reasons.push(`summary matches ${ROLE_PROFILES[jobFamily].label}`);
      } else if (fileFamily !== "generic") {
        // Penalize a resume specialized for a *different* track (e.g. AI resume for an FDE role)
        score -= 20;
      }
    } else if (fileFamily !== "generic") {
      // For generic/unspecified roles, slightly prefer the general/active resume over a niche track
      score -= 10;
    }

    const evidenceScore = Math.min(scoreTextForRole(r.extractedText || "", jobFamily, jdKeywords), 30);
    score += evidenceScore;

    if (r.id === preferredFallbackId || r.isActive) {
      score += 25;
      if (reasons.length === 0) reasons.push("active/default resume");
    }

    if (score > bestScore) {
      bestScore = score;
      best = r;
      bestFamily = effectiveFamily;
      bestReason = reasons.join(", ") || "highest keyword/role match";
    }
  }

  return {
    resume: best,
    jobFamily,
    resumeFamily: bestFamily,
    reason: bestReason,
  };
}
