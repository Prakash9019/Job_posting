import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { generateApplicationEmail } from "@/lib/ai/gemini";
import { getStorageProvider } from "@/lib/storage";
import { getReadableResumeText, knownRoleTitle, JobTargetProfile } from "@/lib/ai/resume";
import { requireUser, assertDraftAccess, AuthError } from "@/lib/auth/authorization";
import { autoTailorResumeToJD } from "@/lib/ats/tailor";
import { compileValidatedPdf } from "@/lib/ats/pdf-artifact";
import { extractCompetencyMatrix } from "@/lib/ats/parse";
import { detectResumeSpecialty, selectBestResumeForJob } from "@/lib/ats/resume-selector";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { userId } = requireUser(req);
    const { id } = await params;

    // Verify ownership: throws 403 if draft belongs to another user
    await assertDraftAccess(id, userId);

    const draft = await prisma.emailDraft.findUnique({
      where: { id },
      include: {
        screenshot: {
          include: {
            result: true,
          },
        },
        user: true,
      },
    });

    if (!draft) {
      return NextResponse.json({ success: false, error: "Draft not found" }, { status: 404 });
    }

    // Build job details from extraction result or existing draft
    const extractionResult = draft.screenshot?.result;
    const jobDetails = {
      category: (extractionResult?.category || "JOB_POST") as "JOB_POST",
      companyName: extractionResult?.companyName || draft.companyName,
      jobTitle: extractionResult?.jobTitle || draft.jobTitle,
      recipientEmail: draft.recipientEmail,
      linkedInUrls: [],
      applicationUrls: [],
      otherUrls: [],
      jobDescription: extractionResult?.jobDescription || `${draft.jobTitle} at ${draft.companyName}`,
      requiredSkills: extractionResult?.requiredSkills
        ? JSON.parse(extractionResult.requiredSkills)
        : [],
      experienceRequirements: extractionResult?.experienceRequirements || null,
      location: extractionResult?.location || null,
      workMode: (extractionResult?.workMode as "Remote" | "Hybrid" | "On-site" | "Unspecified" | null) || null,
      contactName: extractionResult?.contactName || null,
      contactRole: extractionResult?.contactRole || null,
      evidenceText: extractionResult?.evidenceText || null,
      confidence: (extractionResult?.confidence || "MEDIUM") as "HIGH" | "MEDIUM" | "LOW",
      manualReviewReason: null,
    };

    // Select the best-matching reference resume for this job post
    const allUserResumes = await prisma.resume.findMany({
      where: { userId },
      orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
    });
    const selected = selectBestResumeForJob(allUserResumes, {
      jobTitle: jobDetails.jobTitle,
      jobDescription: jobDetails.jobDescription,
      requiredSkills: Array.isArray(jobDetails.requiredSkills)
        ? jobDetails.requiredSkills.join(", ")
        : undefined,
    });
    const activeResume = selected?.resume || allUserResumes[0] || null;

    if (!activeResume) {
      return NextResponse.json(
        { success: false, error: "No resume with extracted text found for this user." },
        { status: 400 }
      );
    }

    const resumeText = await getReadableResumeText(activeResume);
    if (resumeText !== activeResume.extractedText) {
      await prisma.resume.update({ where: { id: activeResume.id }, data: { extractedText: resumeText } });
    }

    const storage = getStorageProvider();
    let sourceLatex: string | undefined;
    if (activeResume.fileName.endsWith(".tex") || activeResume.mimeType.includes("tex")) {
      const rawTexBuf = await storage.readFile(activeResume.filePath).catch(() => null);
      if (rawTexBuf) sourceLatex = rawTexBuf.toString("utf-8");
    }
    if (!sourceLatex) {
      const selectedSpecialty = detectResumeSpecialty(activeResume).fileFamily;
      const savedTexResume = await prisma.resume.findFirst({
        where: {
          userId,
          OR: [{ fileName: { endsWith: ".tex" } }, { mimeType: { contains: "tex" } }],
        },
        orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
      });
      if (
        savedTexResume &&
        (savedTexResume.id === activeResume.id ||
          detectResumeSpecialty(savedTexResume).fileFamily === selectedSpecialty)
      ) {
        const rawTexBuf = await storage.readFile(savedTexResume.filePath).catch(() => null);
        if (rawTexBuf) sourceLatex = rawTexBuf.toString("utf-8");
      }
    }

    let effectiveResumeId = activeResume.id;
    let effectiveResumeText = resumeText;
    let generationStatus = "REGENERATED";
    let tailoredCanonical: any = undefined;
    let tailoredFilename: string | undefined = undefined;

    const jobText = [jobDetails.jobTitle, jobDetails.companyName, jobDetails.jobDescription].filter(Boolean).join("\n\n");
    const compMatrix = extractCompetencyMatrix(jobText);
    const primaryTech = compMatrix.primaryTechStack.map((r) => r.keyword);
    const archDomain = compMatrix.architectureAndDomainKeywords.map((r) => r.keyword);

    try {
      const tailored = await autoTailorResumeToJD({
        resumeText,
        sourceLatex,
        jobText,
        companyName: jobDetails.companyName || undefined,
        targetRoleTitle: jobDetails.jobTitle || undefined,
      });
      effectiveResumeText = tailored.optimizedText;
      tailoredCanonical = tailored.canonical;
      tailoredFilename = tailored.attachmentFilename;

      const compiledResult = await compileValidatedPdf(tailored.optimizedLatex, {
        linkSource: sourceLatex || resumeText,
        expectedText: tailored.optimizedText,
        minContentCoverage: 0.85,
      });
      if (!compiledResult.ok) console.warn("Tailored PDF failed validation; keeping the original resume:", compiledResult.reasons);
      const compiledPdf = compiledResult.ok ? compiledResult.buffer : null;
      if (compiledPdf && compiledPdf.length > 0) {
        const tailoredPath = `resumes/tailored-regen-${draft.id}-${Date.now()}.pdf`;
        await storage.saveFile(tailoredPath, compiledPdf, "application/pdf");

        const tailoredRecord = await prisma.resume.create({
          data: {
            userId,
            fileName: tailored.attachmentFilename || "Resume.pdf",
            filePath: tailoredPath,
            fileSize: compiledPdf.length,
            mimeType: "application/pdf",
            extractedText: tailored.optimizedText,
            isActive: false,
          },
        });
        effectiveResumeId = tailoredRecord.id;
        generationStatus = `ATS Tailored: ${tailored.baselineScore} → ${tailored.finalScore}/100`;
      }
    } catch (tailorErr) {
      console.warn("Regenerate ATS tailoring fallback:", tailorErr);
    }

    const jobProfile: JobTargetProfile = {
      companyName: jobDetails.companyName || "Company",
      targetRoleTitle: knownRoleTitle(jobDetails.jobTitle),
      recipientEmail: jobDetails.recipientEmail || undefined,
      hiringManagerName: jobDetails.contactName || undefined,
      primaryTechStack: primaryTech.length > 0 ? primaryTech : (jobDetails.requiredSkills || []),
      architectureAndDomainKeywords: archDomain,
      targetRole: knownRoleTitle(jobDetails.jobTitle),
      targetStack: primaryTech.length > 0 ? primaryTech : (jobDetails.requiredSkills || []),
    };

    const regenerated = await generateApplicationEmail({
      jobDetails,
      jobProfile,
      canonicalResume: tailoredCanonical,
      attachmentFilename: tailoredFilename,
      screenshot: draft.screenshot ? { content: await storage.readFile(draft.screenshot.filePath), mimeType: draft.screenshot.mimeType } : undefined,
      resumeText: effectiveResumeText,
      senderName: draft.user.name || "Applicant",
      senderEmail: draft.user.email || undefined,
      applicationPreferences: draft.user ? {
        noticePeriod: draft.user.noticePeriod,
        expectedCTC: draft.user.expectedCTC,
        currentCTC: draft.user.currentCTC,
        availabilityDate: draft.user.availabilityDate,
        relocationPreferences: draft.user.relocationPreferences,
      } : undefined,
    });

    const updated = await prisma.emailDraft.update({
      where: { id },
      data: {
        subject: regenerated.subject,
        body: regenerated.body,
        resumeId: effectiveResumeId,
        generationStatus,
        reviewStatus: "NEEDS_REVIEW",
      },
      include: {
        resume: true,
      },
    });

    return NextResponse.json({ success: true, draft: updated });
  } catch (error: unknown) {
    if (error instanceof AuthError) {
      return NextResponse.json({ success: false, error: error.message }, { status: error.statusCode });
    }
    console.error("Draft regeneration error:", error);
    const errorMsg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: errorMsg }, { status: 500 });
  }
}
