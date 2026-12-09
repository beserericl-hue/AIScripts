import { Router } from 'express';
import {
  getSubmission,
  getSubmissionProgress,
  getWorkflowSummary,
  saveNarrative,
  saveIntroduction,
  submitStandard,
  revertStandard,
  submitSelfStudy,
  getNeedsImprovement,
  revalidateFailed,
  getFailedValidations,
  getSpecEvaluation,
  evaluateSpec,
  recordSectionEvalOverride,
  markStandardComplete,
  setSpecPartApproval,
  getSpecPartsState,
  markSpecNotApplicable,
  clearSpecNotApplicable,
  adminUnlockSubmission,
  getSubmissionPreflight,
  listSubmissions,
  createSubmission,
  updateProgramLevel
} from '../controllers/submissionController';
import { authenticate } from '../middleware/auth';
import { getLibraryInsights, getAppendixMap, deleteDuplicateCopies, getEvidenceUsage, unlinkEvidenceFromSpec, assignEvidenceToAppendix, setEvidenceSpecs,
  setAppendixParent, compareFolder } from '../controllers/fileLibraryController';
import { submissionLockout } from '../middleware/submissionLockout';
import multer from 'multer';
import { utf8Upload } from '../middleware/utf8Upload';

const router = Router();

// Bulk supporting-evidence upload — memory storage, 50MB/file, up to 30 files.
// Accepts pdf/docx/xlsx/pptx (the formats the review + Office viewer support).
const bulkEvidenceUpload = utf8Upload({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 30 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/tiff',
      'text/csv', 'application/csv',
    ];
    const base = String(file.originalname || '').split('/').pop() || '';
    // OS/editor junk inside a dropped folder (.DS_Store, ~$ Word lock files) —
    // never evidence; dropped silently rather than reported as a failure.
    if (/^\./.test(base) || /^~\$/.test(base) || /^(thumbs\.db|desktop\.ini)$/i.test(base)) { cb(null, false); return; }
    // Some browsers (and non-browser clients) send Office files as a generic
    // application/octet-stream — fall back to the extension so xlsx/pptx aren't
    // wrongly rejected. The extractor + storage key off the real bytes anyway.
    // `.url` = a Windows internet shortcut — stored as LINK evidence.
    const okExt = /\.(pdf|docx?|pptx?|xlsx?|csv|png|jpe?g|gif|webp|tiff?|url)$/i.test(file.originalname || '');
    if (allowed.includes(file.mimetype) || okExt) cb(null, true);
    else {
      // Never fail the WHOLE batch because one file in a folder drop is an
      // unsupported type — skip it and report it back to the coordinator.
      const r: any = _req;
      (r.skippedFiles = r.skippedFiles || []).push({ fileName: file.originalname, reason: `File type not supported (${file.mimetype || 'unknown'})` });
      cb(null, false);
    }
  },
});

// All routes require authentication
router.use(authenticate);

// ============================================
// SUBMISSION ROUTES
// ============================================

/**
 * @route   GET /api/submissions
 * @desc    List all submissions for current user
 * @access  Private
 * @query   status - Filter by status
 * @query   limit - Number of results (default 10)
 * @query   offset - Pagination offset
 * @query   institutionId - Filter by institution
 */
router.get('/', listSubmissions);

/**
 * @route   POST /api/submissions
 * @desc    Create a new submission/self-study
 * @access  Private (Program Coordinator)
 */
router.post('/', createSubmission);

/**
 * @route   PATCH /api/submissions/:submissionId/program-level
 * @desc    Correct a submission's degree level (fixes phantom spec rows + wrong rubric)
 * @access  Private (owner / coordinator / superuser)
 */
router.patch('/:submissionId/program-level', updateProgramLevel);

/**
 * @route   GET /api/submissions/:submissionId
 * @desc    Get submission by ID
 * @access  Private
 */
router.get('/:submissionId', getSubmission);

/**
 * @route   GET /api/submissions/:submissionId/progress
 * @desc    Get detailed progress for a submission
 * @access  Private
 */
router.get('/:submissionId/progress', getSubmissionProgress);

/**
 * @route   GET /api/submissions/:submissionId/workflow-summary
 * @desc    CR-047 — derived rollup for the PC dashboard's IMPORT →
 *          DRAFTS → SELF-STUDY → SUBMIT workflow sections.
 * @access  Private (Program Coordinator owner, Admin)
 */
router.get('/:submissionId/workflow-summary', getWorkflowSummary);

/**
 * @route   PATCH /api/submissions/:submissionId/narrative
 * @desc    Save narrative content for a standard/specification
 * @access  Private (Program Coordinator, Admin)
 */
router.patch('/:submissionId/narrative', submissionLockout, saveNarrative);

/**
 * @route   PATCH /api/submissions/:submissionId/introduction
 * @desc    Save document-level or standard-level Introduction body
 *          (CR-039 Phase 2c part 2)
 * @access  Private (Program Coordinator, Admin)
 * @body    { scope: 'document' | 'standard', standardCode?: string, content: string }
 */
router.patch('/:submissionId/introduction', submissionLockout, saveIntroduction);

// ============================================
// CR-043 — submission-scoped persisted Review state
// ============================================
//
// Review state survives wizard close + re-open + multi-author imports.
// Per-item approve/discard mutations write through to the persisted
// state. Apply walks the persisted state and pushes approved items
// into the Submission's narratives + supporting evidence.

import {
  getReviewState,
  approveItem,
  discardItem,
  clearItem,
  routeEvidence,
  setEvidenceDocReferences,
  splitReviewItem,
  setApprovedIds,
  getApprovalHistory,
  saveReviewState,
  finishReview,
  applyReviewState,
  evaluateAllSpecs,
  getEvalProgress,
  getReviewEvidenceDocFile,
  bulkAddEvidence,
  getReviewEvidenceDocPublicUrl,
  recomputeCoverage,
  getCoverageProgress,
  reconcileSpecLevel,
  suggestStandardForEvidence,
  aiPlaceUnassignedEvidence,
  routeAppendixFiles,
  fetchLinkedPages,
  fillMissingEvidenceText,
  acceptAiPlacements,
  indexEvidenceAll,
  dedupeImports,
  stripContextBleed,
} from '../controllers/aiReviewController';

router.get('/:submissionId/review', getReviewState);
router.get('/:submissionId/review/evidence-doc/:sectionId/file', getReviewEvidenceDocFile);
// Short-lived public URL for the Office web viewer (xlsx/pptx native render).
router.get('/:submissionId/review/evidence-doc/:sectionId/public-url', getReviewEvidenceDocPublicUrl);
// Bulk drag-and-drop supporting-evidence import (creates File-Library rows +
// review-rail cards with AI-suggested standard/sub-spec).
router.post(
  '/:submissionId/review/bulk-evidence',
  submissionLockout,
  bulkEvidenceUpload.array('files', 30),
  bulkAddEvidence
);
router.post('/:submissionId/review/approve', submissionLockout, approveItem);
router.post('/:submissionId/review/discard', submissionLockout, discardItem);
router.post('/:submissionId/review/clear-item', submissionLockout, clearItem);
// Persist a CV/Syllabi/Paper Standard+Substandard assignment so it survives
// reload + Re-run detectors (lived only in the browser store before).
router.post('/:submissionId/review/route-evidence', submissionLockout, routeEvidence);
// Persist MULTIPLE Standard/Substandard references for one appendix/evidence doc
// so a single file can be linked under several specs (chips + Add-reference UI).
router.post('/:submissionId/review/evidence-doc-references', submissionLockout, setEvidenceDocReferences);
// Move part of a mis-parsed card into another subspec (split source + add new).
router.post('/:submissionId/review/split-item', submissionLockout, splitReviewItem);
// Persist the whole approved-id set (Approve / Approve-all / Clear).
router.post('/:submissionId/review/set-approved', submissionLockout, setApprovedIds);
router.get('/:submissionId/review/approval-history', getApprovalHistory);
// Background AI-evaluation queue: "Validate all" enqueues every spec; poll progress.
router.post('/:submissionId/review/evaluate-all', submissionLockout, evaluateAllSpecs);
// "Check coverage" — (re)run the AI coverage reviewer over the filled specs so
// the green/yellow/red dots + "why" tooltips have real data (backfills imports
// that never ran it, e.g. older MCC imports).
router.post('/:submissionId/review/recompute-coverage', submissionLockout, recomputeCoverage);
// Clean an already-duplicated review state (re-read under a different filename
// before the merge fix): keep the newest document parse, drop older duplicates.
router.post('/:submissionId/review/dedupe-imports', submissionLockout, dedupeImports);
// Strip the "<Standard Title> Context: <rubric>" descriptor bleed from stored
// narratives (mirrors the template-walker fix for already-parsed submissions).
router.post('/:submissionId/review/strip-context-bleed', submissionLockout, stripContextBleed);
// Remove EMPTY spec rows not in the submission's degree level (an associate study
// seeded with baccalaureate-only specs like 12.g/12.h). Prunes empties only.
router.post('/:submissionId/review/reconcile-spec-level', submissionLockout, reconcileSpecLevel);
// AI-classify a SINGLE existing library file: suggest which Standard/sub-spec it
// supports (reference-match + AI placement) so files that never hit the Review
// panel can be routed. Suggest-only; the client confirms + saves via evidence PATCH.
router.post('/:submissionId/evidence/:evidenceId/suggest-standard', suggestStandardForEvidence);
// AI cross-reference placement of unassigned library files (tentative) + accept.
router.post('/:submissionId/evidence/ai-place-unassigned', submissionLockout, aiPlaceUnassignedEvidence);
router.post('/:submissionId/evidence/route-appendix-files', submissionLockout, routeAppendixFiles);
// File Library organisation (Kennesaw 2026-12-07): appendix catalog + per-file
// appendix / duplicate insights, Assign to Appendix, multi-spec Assign to
// Standard, and the local-folder check. Own prefix so the /api evidence
// router's GET /evidence/:evidenceId never swallows these paths.
router.get('/:submissionId/evidence-library/insights', getLibraryInsights);
router.get('/:submissionId/evidence-library/appendix-map.csv', getAppendixMap);
router.post('/:submissionId/evidence-library/delete-duplicates', submissionLockout, deleteDuplicateCopies);
router.post('/:submissionId/evidence-library/compare-folder', compareFolder);
router.post('/:submissionId/evidence-library/:evidenceId/assign-appendix', submissionLockout, assignEvidenceToAppendix);
router.put('/:submissionId/evidence-library/:evidenceId/specs', submissionLockout, setEvidenceSpecs);
router.put('/:submissionId/evidence-library/:evidenceId/appendix-parent', submissionLockout, setAppendixParent);
router.get('/:submissionId/evidence-library/:evidenceId/usage', getEvidenceUsage);
router.post('/:submissionId/evidence-library/:evidenceId/unlink', submissionLockout, unlinkEvidenceFromSpec);
router.post('/:submissionId/evidence/fetch-linked-pages', submissionLockout, fetchLinkedPages);
router.post('/:submissionId/evidence/accept-ai-placements', submissionLockout, acceptAiPlacements);
// Re-read (with OCR) library files that have no extracted text — screenshots, scans, timed-out extractions.
router.post('/:submissionId/evidence/fill-missing-text', submissionLockout, fillMissingEvidenceText);
// Backfill: index all supporting files' content into the evidence vector DB.
router.post('/:submissionId/evidence/index-all', indexEvidenceAll);
router.get('/:submissionId/review/eval-progress', getEvalProgress);
// Progress of the background coverage re-check queue.
router.get('/:submissionId/review/coverage-progress', getCoverageProgress);
// Autosave review-rail content (change-kind, reassign, edit, move, etc.).
router.post('/:submissionId/review/save-state', submissionLockout, saveReviewState);
// CR-048 — "I'm done reviewing": discard all remaining un-triaged drafts.
router.post('/:submissionId/review/finish', submissionLockout, finishReview);
router.post('/:submissionId/review/apply', submissionLockout, applyReviewState);

/**
 * @route   GET /api/submissions/:submissionId/preflight
 * @desc    CR-008 / S2A.2 — structured "what's missing" + "what's worth
 *          knowing" for the FinalSubmitModal. Mirrors the server submit
 *          gate so the popup and the server agree on readiness.
 * @access  Private (PC owner, Admin)
 */
router.get('/:submissionId/preflight', getSubmissionPreflight);

/**
 * @route   POST /api/submissions/:submissionId/submit
 * @desc    Submit the entire self-study for review (locks the submission)
 * @access  Private (Program Coordinator only - must be owner)
 */
router.post('/:submissionId/submit', submitSelfStudy);
// Needs-Improvement AI evals (with rationale) for the submit-confirmation modal.
router.get('/:submissionId/needs-improvement', getNeedsImprovement);

/**
 * @route   POST /api/submissions/:submissionId/unlock
 * @desc    CR-005 S2A.4 — Admin-only override that reverts a final-submitted
 *          submission to in_progress + clears any reader lock. Distinct
 *          from the reader-side DELETE /api/submissions/:id/lock, which
 *          only clears a reader lock (and cannot lift the system lock).
 * @access  Private (Admin or superuser only)
 * @body    { reason?: string }
 */
router.post('/:submissionId/unlock', adminUnlockSubmission);

/**
 * @route   POST /api/submissions/:submissionId/standards/:standardCode/submit
 * @desc    Submit a standard for validation
 * @access  Private (Program Coordinator, Admin)
 */
router.post('/:submissionId/standards/:standardCode/submit', submissionLockout, submitStandard);

/**
 * @route   POST /api/submissions/:submissionId/standards/:standardCode/revert
 * @desc    Revert a standard from `submitted` back to `in_progress` (PC may continue editing)
 * @access  Private (Program Coordinator owner, Admin)
 */
router.post('/:submissionId/standards/:standardCode/revert', submissionLockout, revertStandard);

/**
 * @route   POST /api/submissions/:submissionId/revalidate
 * @desc    Revalidate failed sections only (incremental)
 * @access  Private (Program Coordinator, Admin)
 * @body    standardCode - Optional: limit to specific standard
 */
router.post('/:submissionId/revalidate', submissionLockout, revalidateFailed);

/**
 * @route   GET /api/submissions/:submissionId/failed
 * @desc    Get failed validations for a submission
 * @access  Private
 * @query   standardCode - Optional: filter by standard
 */
router.get('/:submissionId/failed', getFailedValidations);

/**
 * @route   GET /api/submissions/:submissionId/standards/:standardCode/specs/:specCode/evaluation
 * @desc    CR-049 — latest AI section evaluation (verdict + rationale) for a spec
 * @access  Private
 */
router.get('/:submissionId/standards/:standardCode/specs/:specCode/evaluation', getSpecEvaluation);

/**
 * @route   POST /api/submissions/:submissionId/standards/:standardCode/specs/:specCode/evaluate
 * @desc    CR-049 — run the AI evaluator for one spec on demand ("Run AI Review")
 * @access  Private (Program Coordinator owner, Admin)
 */
router.post('/:submissionId/standards/:standardCode/specs/:specCode/evaluate', evaluateSpec);

/**
 * @route   POST /api/submissions/:submissionId/standards/:standardCode/specs/:specCode/override
 * @desc    CR-049 Phase 4b — reader overrides the AI verdict; feeds the
 *          learning store (section_eval_override). Reader/lead/admin only.
 * @access  Private (Reader, Lead Reader, Admin)
 */
router.post('/:submissionId/standards/:standardCode/specs/:specCode/override', recordSectionEvalOverride);

/**
 * @route   POST /api/submissions/:submissionId/standards/:standardCode/complete
 * @desc    Mark a standard as complete (manual)
 * @access  Private (Program Coordinator, Admin)
 */
router.post('/:submissionId/standards/:standardCode/complete', submissionLockout, markStandardComplete);
// Approve / un-approve one numbered part of a specification (4.a.2) — shared by Review + Editor.
router.get('/:submissionId/spec-parts', getSpecPartsState);
router.post('/:submissionId/spec-parts/approval', submissionLockout, setSpecPartApproval);

/**
 * @route   POST /api/submissions/:submissionId/standards/:standardCode/specs/:specCode/not-applicable
 * @desc    CR-050 — Mark a single spec as "not applicable / intentionally
 *          omitted". The submit-readiness gate then treats it as satisfied.
 * @access  Private (Program Coordinator owner, Admin)
 * @body    { reason?: string }
 */
router.post('/:submissionId/standards/:standardCode/specs/:specCode/not-applicable', submissionLockout, markSpecNotApplicable);

/**
 * @route   DELETE /api/submissions/:submissionId/standards/:standardCode/specs/:specCode/not-applicable
 * @desc    CR-050 — Clear the N/A flag on a spec.
 * @access  Private (Program Coordinator owner, Admin)
 */
router.delete('/:submissionId/standards/:standardCode/specs/:specCode/not-applicable', submissionLockout, clearSpecNotApplicable);

export default router;
