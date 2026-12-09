import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { SupportingEvidence } from '../models/SupportingEvidence';
import { Submission } from '../models/Submission';
import { Institution } from '../models/Institution';
import { Assignment } from '../models/Assignment';
import { indexEvidenceFile } from '../services/evidenceIndexer';
import { isCurriculumMatrixDocument, notCurriculumMatrixFilter } from '../services/curriculumMatrixExclusion';

/** Readers / lead readers never see a curriculum-matrix document (not part of the self-study). */
const isReaderRole = (role?: string) => role === 'reader' || role === 'lead_reader';
const hiddenFromReader = (role: string | undefined, ev: any) => isReaderRole(role) && isCurriculumMatrixDocument(ev);
import { asyncHandler } from '../middleware/errorHandler';
import { fileUsage, usedElsewhere } from './fileLibraryController';
import {
  AppError,
  ValidationError,
  AuthorizationError,
  NotFoundError,
  FileOperationError,
  logError
} from '../services/errorLogger';
import * as s3Service from '../services/s3Service';
import { signFileAccessToken } from '../services/fileAccessToken';
import { documentParserService } from '../services/documentParser';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    role: string;
    institutionId?: string;
    isSuperuser?: boolean;
  };
  file?: Express.Multer.File;
}

/**
 * Verify user has access to a submission's evidence
 * Implements the access control requirement:
 * - Program coordinators can only see their own institution's evidence
 * - Readers/lead readers can only see evidence for submissions they're assigned to
 * - Admin can see all evidence
 */
async function verifyEvidenceAccess(
  userId: string,
  userRole: string,
  submissionId: string,
  institutionId?: string,
  isSuperuser?: boolean
): Promise<{ hasAccess: boolean; submission: any; institution: any }> {
  // Get submission with institution info
  const submission = await Submission.findById(submissionId).lean();
  if (!submission) {
    throw new NotFoundError('Submission');
  }

  // Get institution — try currentSubmissionId first, fall back to submission.institutionId
  let institution = await Institution.findOne({
    currentSubmissionId: submissionId
  }).lean();

  if (!institution && (submission as any).institutionId) {
    institution = await Institution.findById((submission as any).institutionId).lean();
  }

  // Superusers and admins have full access
  if (isSuperuser || userRole === 'admin') {
    return { hasAccess: true, submission, institution };
  }

  // Program coordinator - the SUBMISSION OWNER always has access to their own
  // submission's evidence (mirrors _loadOwnedSubmission used by the editor /
  // review endpoints). This is the primary check: the institution↔PC linkage
  // (programCoordinatorId) is a separate field that isn't always set, and
  // requiring it denied owners access to their own File Library.
  if (userRole === 'program_coordinator') {
    const isOwner =
      (submission as any).submitterId?.toString() === userId.toString();
    if (isOwner) {
      return { hasAccess: true, submission, institution };
    }
    // Fallback — a co-coordinator linked to the same institution.
    if (!institution) {
      return { hasAccess: false, submission, institution };
    }
    const userInst = await Institution.findOne({
      programCoordinatorId: userId
    }).lean();
    if (!userInst || userInst._id.toString() !== institution._id.toString()) {
      return { hasAccess: false, submission, institution };
    }
    return { hasAccess: true, submission, institution };
  }

  // Reader or Lead Reader - must be assigned to this submission. The CURRENT
  // assignment model is the Assignment collection (created by /reviews/.../assign)
  // plus submission.assignedReaders / submission.leadReader — the SAME source the
  // reader-report and comment endpoints use. The older institution-level
  // assignedReaderIds / assignedLeadReaderId are kept as a fallback so legacy
  // assignments still resolve. (Previously this ONLY checked the institution
  // fields, so an assigned reader got 403 and the File Library showed 0 files.)
  if (userRole === 'reader' || userRole === 'lead_reader') {
    const uid = userId.toString();

    // 1) Active Assignment doc for this submission (primary, current model).
    const hasAssignment = await Assignment.exists({
      submissionId, userId, status: 'active'
    });
    if (hasAssignment) return { hasAccess: true, submission, institution };

    // 2) submission-level assignment fields.
    const sub: any = submission;
    const assignedOnSubmission =
      (Array.isArray(sub.assignedReaders) && sub.assignedReaders.some((id: any) => id?.toString() === uid)) ||
      sub.leadReader?.toString() === uid;
    if (assignedOnSubmission) return { hasAccess: true, submission, institution };

    // 3) Legacy institution-level assignment (fallback).
    if (institution) {
      if (userRole === 'lead_reader' && institution.assignedLeadReaderId?.toString() === uid) {
        return { hasAccess: true, submission, institution };
      }
      if (institution.assignedReaderIds?.some((id: any) => id.toString() === uid)) {
        return { hasAccess: true, submission, institution };
      }
    }
    return { hasAccess: false, submission, institution };
  }

  return { hasAccess: false, submission, institution };
}

/**
 * List evidence for a submission
 * Only returns evidence the user is authorized to see.
 * By default only returns current versions; pass includeVersions=true for all.
 */
export const listEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId } = req.params;
  const { standardCode, specCode, evidenceType, includeVersions } = req.query;
  // When a superuser impersonates a reader/lead reader, act AS that user so the
  // assignment check uses the impersonated id (matches the reader-report/comment
  // endpoints). For a real reader, impersonation is absent and this is their id.
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;
  // See uploadEvidence — an impersonating superuser keeps `realIsSuperuser`.
  const realIsSuperuser = (req.user as any)?.realIsSuperuser;

  console.log('[Evidence] listEvidence called:', { submissionId, standardCode, specCode, evidenceType, userId, userRole, isSuperuser, realIsSuperuser });

  if (!userId || !userRole) {
    console.warn('[Evidence] listEvidence: No auth - userId:', userId, 'userRole:', userRole);
    throw new AuthorizationError('Authentication required');
  }

  // Verify access
  const { hasAccess, institution } = await verifyEvidenceAccess(
    userId,
    userRole,
    submissionId,
    undefined,
    isSuperuser || realIsSuperuser
  );

  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to this submission\'s evidence');
  }

  // Build query with access control
  const filter: any = {
    submissionId: new mongoose.Types.ObjectId(submissionId),
    isDeleted: false
  };

  // Only show current versions unless explicitly requesting all
  if (includeVersions !== 'true') {
    filter.$or = [
      { isCurrentVersion: true },
      { isCurrentVersion: { $exists: false } }  // backward compat for old records
    ];
  }

  if (standardCode) filter.standardCode = standardCode;
  if (specCode) filter.specCode = specCode;
  if (evidenceType) filter.evidenceType = evidenceType;

  // For non-admins, also filter by institutionId for extra security
  if (userRole !== 'admin' && institution) {
    filter.institutionId = institution._id;
  }

  // Readers never see a curriculum-matrix document; the PC's File Library still lists it.
  if (isReaderRole(userRole)) Object.assign(filter, notCurriculumMatrixFilter());

  // Don't include file.data in list response (too large)
  const evidence = await SupportingEvidence.find(filter)
    .select('-file.data')
    .sort({ createdAt: -1 })
    .lean();

  console.log('[Evidence] listEvidence returning', evidence.length, 'items for submission', submissionId);
  res.json({
    evidence,
    count: evidence.length
  });
});

/**
 * CR-074 — Required program documents (VP-for-Accreditation letter,
 * institutional support letter, etc.) that the program must supply but that may
 * arrive AFTER the self-study is locked. They are stored as Introduction-section
 * supporting evidence with a `[[REQUIRED_DOC:<type>]]` description marker (so
 * they surface in the reader report) and listed here for the PC to manage and
 * for readers/leads to download.
 */
export const REQUIRED_DOC_TYPES: Record<string, string> = {
  'vp-accreditation-letter': 'VP for Accreditation Letter',
  'institutional-support-letter': 'Institutional Support Letter',
  'other': 'Other Required Document',
};
const REQUIRED_DOC_MARKER = /^\[\[REQUIRED_DOC:([a-z0-9-]+)\]\]\s*(.*)$/i;

export const listRequiredDocuments = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;
  if (!userId || !userRole) throw new AuthorizationError('Authentication required');
  const { hasAccess, institution } = await verifyEvidenceAccess(userId, userRole, submissionId, undefined, isSuperuser);
  if (!hasAccess) throw new AuthorizationError('You do not have access to this submission');

  const filter: any = {
    submissionId: new mongoose.Types.ObjectId(submissionId),
    isDeleted: false,
    description: /^\[\[REQUIRED_DOC:/,
    $or: [{ isCurrentVersion: true }, { isCurrentVersion: { $exists: false } }],
  };
  if (userRole !== 'admin' && institution) filter.institutionId = institution._id;

  const items = await SupportingEvidence.find(filter).select('-file.data').sort({ createdAt: -1 }).lean();
  const documents = items.map((e: any) => {
    const m = REQUIRED_DOC_MARKER.exec(e.description || '');
    const type = (m?.[1] || 'other').toLowerCase();
    return {
      id: String(e._id),
      requiredDocType: type,
      typeLabel: REQUIRED_DOC_TYPES[type] || 'Required Document',
      note: (m?.[2] || '').replace(/^([^—]*—\s*)/, '').trim(), // any free-text after the label
      originalName: e.file?.originalName || e.originalName || 'document',
      uploadedAt: e.createdAt,
      downloadUrl: `/api/submissions/${submissionId}/evidence/${e._id}/download`,
    };
  });
  res.json({ documents, types: REQUIRED_DOC_TYPES });
});

/**
 * Get a single evidence item
 */
export const getEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;
  const realIsSuperuser = (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  // Verify access
  const { hasAccess } = await verifyEvidenceAccess(
    userId,
    userRole,
    submissionId,
    undefined,
    isSuperuser || realIsSuperuser
  );
  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to this evidence');
  }

  const evidence = await SupportingEvidence.findOne({
    _id: evidenceId,
    submissionId,
    isDeleted: false
  }).select('-file.data').lean();

  if (!evidence || hiddenFromReader(userRole, evidence)) {
    throw new NotFoundError('Evidence');
  }

  res.json(evidence);
});

/**
 * Upload document evidence (Word, PDF, PPT, images)
 * Files are stored in S3 if configured, otherwise falls back to base64 in MongoDB.
 * Supports auto-versioning: if a file with the same originalName exists for the
 * same institution+standard+spec, the old one is marked as a previous version.
 */
export const uploadEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId } = req.params;
  const { standardCode, specCode, description, replaceExisting } = req.body;
  const file = req.file;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;
  // A superuser impersonating a non-admin role has its effective isSuperuser
  // dropped (so impersonated readers are scoped) — but `realIsSuperuser`
  // preserves the true flag. An impersonator (real superuser) AND program
  // coordinators must be able to upload evidence, so treat the real superuser
  // as full access here too.
  const realIsSuperuser = (req.user as any)?.realIsSuperuser;
  const fullAccess = isSuperuser || realIsSuperuser;

  console.log('[Evidence] uploadEvidence called:', {
    submissionId, standardCode, specCode, replaceExisting,
    filename: file?.originalname, size: file?.size, mimetype: file?.mimetype,
    userId, userRole, isSuperuser, realIsSuperuser
  });

  if (!userId || !userRole) {
    console.warn('[Evidence] uploadEvidence: No auth');
    throw new AuthorizationError('Authentication required');
  }

  // Only program coordinators, admins, and (real) superusers can upload
  if (!fullAccess && userRole !== 'program_coordinator' && userRole !== 'admin') {
    console.warn('[Evidence] uploadEvidence: Unauthorized role:', userRole);
    throw new AuthorizationError('Only program coordinators can upload evidence');
  }

  if (!file) {
    console.warn('[Evidence] uploadEvidence: No file in request');
    throw new ValidationError('No file uploaded');
  }

  // Verify access — pass the real-superuser-aware flag so an impersonating
  // superuser (and admins/superusers) get access alongside the owner PC.
  const { hasAccess, submission, institution } = await verifyEvidenceAccess(
    userId,
    userRole,
    submissionId,
    undefined,
    fullAccess
  );

  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to upload evidence for this submission');
  }

  // Resolve institution ID: prefer linked institution, fall back to submission.institutionId
  const resolvedInstitutionId = institution?._id || submission?.institutionId;
  if (!resolvedInstitutionId) {
    throw new ValidationError('No institution found for this submission');
  }

  const instIdStr = resolvedInstitutionId.toString();

  // Determine evidence type based on mime type
  let evidenceType: 'document' | 'image' = 'document';
  if (file.mimetype.startsWith('image/')) {
    evidenceType = 'image';
  }

  try {
    // --- Versioning: check if a current version with the same filename exists ---
    const existingCurrent = await SupportingEvidence.findOne({
      institutionId: resolvedInstitutionId,
      standardCode: standardCode || { $exists: false },
      specCode: specCode || { $exists: false },
      'file.originalName': file.originalname,
      isCurrentVersion: true,
      isDeleted: false,
    });

    const isReplace = replaceExisting === 'true';
    let newVersionNumber: number;
    let newVersionId: string;

    if (isReplace && existingCurrent) {
      // Replace mode: soft-delete the old version and reuse version number 1
      existingCurrent.isDeleted = true;
      existingCurrent.deletedAt = new Date();
      existingCurrent.deletedBy = new mongoose.Types.ObjectId(userId);
      await existingCurrent.save();

      // Also delete the old file from S3 if it was stored there
      if (existingCurrent.file?.storageType === 's3' && existingCurrent.file?.s3Key) {
        try {
          await s3Service.deleteFile(existingCurrent.file.s3Key);
        } catch (s3Err) {
          console.warn('[uploadEvidence] Failed to delete old S3 file during replace:', s3Err);
        }
      }

      newVersionNumber = 1;
      newVersionId = `${instIdStr}-1`;
    } else {
      // Version mode: keep old version, increment version number
      const previousVersionNumber = existingCurrent?.versionNumber || 0;
      newVersionNumber = previousVersionNumber + 1;
      newVersionId = `${instIdStr}-${newVersionNumber}`;

      // Mark old version as superseded (replacedById set after new doc creation)
      if (existingCurrent) {
        existingCurrent.isCurrentVersion = false;
      }
    }

    // --- Upload to S3 or fall back to base64 ---
    const useS3 = s3Service.isS3Configured();
    let fileRecord: any;

    if (useS3) {
      const s3Key = s3Service.generateS3Key(instIdStr, newVersionId, file.originalname);
      await s3Service.uploadFile(s3Key, file.buffer, file.mimetype);

      fileRecord = {
        filename: `${Date.now()}-${file.originalname}`,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        s3Key,
        s3Bucket: process.env.AWS_S3_BUCKET_NAME,
        storageType: 's3',
        uploadedAt: new Date(),
        uploadedBy: new mongoose.Types.ObjectId(userId),
      };
    } else {
      // Legacy fallback: store as base64 in MongoDB
      const base64Data = file.buffer.toString('base64');
      fileRecord = {
        filename: `${Date.now()}-${file.originalname}`,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        data: base64Data,
        encoding: 'base64',
        storageType: 'base64',
        uploadedAt: new Date(),
        uploadedBy: new mongoose.Types.ObjectId(userId),
      };
    }

    // Create new evidence record
    const evidence = await SupportingEvidence.create({
      institutionId: resolvedInstitutionId,
      submissionId: new mongoose.Types.ObjectId(submissionId),
      uploadedBy: new mongoose.Types.ObjectId(userId),
      standardCode: standardCode || undefined,
      specCode: specCode || undefined,
      evidenceType,
      file: fileRecord,
      description: description || undefined,
      metadata: {
        description: description || '',
      },
      versionId: newVersionId,
      versionNumber: newVersionNumber,
      isCurrentVersion: true,
      previousVersionId: (!isReplace && existingCurrent) ? existingCurrent._id : undefined,
    });

    // Update the old version to point to the new one (version mode only)
    if (existingCurrent && !isReplace) {
      existingCurrent.replacedById = evidence._id as mongoose.Types.ObjectId;
      await existingCurrent.save();
    }

    console.log('[Evidence] uploadEvidence: Success', {
      evidenceId: evidence._id,
      filename: file.originalname,
      storageType: fileRecord.storageType,
      s3Key: fileRecord.s3Key,
      versionNumber: newVersionNumber,
      isReplace,
      hadPreviousVersion: !!existingCurrent,
    });

    // Index the uploaded file into the institution's evidence vector store so the
    // coverage + validation evaluators can retrieve it (per-institution firewall in
    // ai-service). Fire-and-forget — indexing must never block or fail an upload.
    if (evidence.evidenceType !== 'url') {
      void indexEvidenceFile(String(resolvedInstitutionId), String(submissionId), evidence as any)
        .catch((e: any) => console.warn('[Evidence] index-on-upload failed (non-fatal):', e?.message));
    }

    // Return response without the file data
    const responseEvidence = evidence.toObject();
    delete (responseEvidence as any).file?.data;

    res.status(201).json({
      message: 'Evidence uploaded successfully',
      evidence: responseEvidence,
      versionInfo: existingCurrent
        ? isReplace
          ? { replaced: true, mode: 'replace', version: newVersionNumber }
          : { replaced: true, mode: 'version', newVersion: newVersionNumber }
        : { replaced: false, version: newVersionNumber },
    });
  } catch (error) {
    await logError(error as Error, req, {
      operation: 'uploadEvidence',
      submissionId,
      filename: file.originalname,
    });
    throw new FileOperationError('Failed to store evidence file', {
      filename: file.originalname,
      size: file.size,
    });
  }
});

/**
 * Add URL evidence
 */
export const addUrlEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId } = req.params;
  const { standardCode, specCode, url, title, description } = req.body;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  // Only program coordinators and admins can add evidence
  if (userRole !== 'program_coordinator' && userRole !== 'admin') {
    throw new AuthorizationError('Only program coordinators can add evidence');
  }

  if (!url) {
    throw new ValidationError('URL is required');
  }

  // Validate URL format
  try {
    new URL(url);
  } catch {
    throw new ValidationError('Invalid URL format');
  }

  // Verify access
  const { hasAccess, submission: sub, institution } = await verifyEvidenceAccess(
    userId,
    userRole,
    submissionId,
    undefined,
    isSuperuser
  );

  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to add evidence for this submission');
  }

  // Resolve institution ID: prefer linked institution, fall back to submission.institutionId
  const resolvedInstitutionId = institution?._id || sub?.institutionId;
  if (!resolvedInstitutionId) {
    throw new ValidationError('No institution found for this submission');
  }

  const evidence = await SupportingEvidence.create({
    institutionId: resolvedInstitutionId,
    submissionId: new mongoose.Types.ObjectId(submissionId),
    uploadedBy: new mongoose.Types.ObjectId(userId),
    standardCode: standardCode || undefined,
    specCode: specCode || undefined,
    evidenceType: 'url',
    url: {
      href: url,
      title: title || url,
      description: description || '',
      addedAt: new Date(),
      addedBy: new mongoose.Types.ObjectId(userId),
      isAccessible: true
    }
  });

  res.status(201).json({
    message: 'URL evidence added successfully',
    evidence
  });
});

/**
 * Update evidence metadata
 */
export const updateEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const { standardCode, specCode, description, title } = req.body;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  // Verify access — superusers bypass institution check
  if (!isSuperuser) {
    const { hasAccess } = await verifyEvidenceAccess(userId, userRole, submissionId, undefined, isSuperuser);
    if (!hasAccess) {
      throw new AuthorizationError('You do not have access to update this evidence');
    }
  }

  const evidence = await SupportingEvidence.findOne({
    _id: evidenceId,
    submissionId,
    isDeleted: false
  });

  if (!evidence) {
    throw new NotFoundError('Evidence');
  }

  // Only uploader, admin, superuser, or same institution program coordinator can update
  if (
    !isSuperuser &&
    userRole !== 'admin' &&
    evidence.uploadedBy.toString() !== userId &&
    userRole !== 'program_coordinator'
  ) {
    throw new AuthorizationError('You cannot update this evidence');
  }

  // A curriculum matrix is not part of the self-study — it can't be filed under a Standard.
  if (standardCode && isCurriculumMatrixDocument(evidence)) {
    throw new ValidationError('A curriculum matrix is not part of the self-study and cannot be assigned to a Standard.');
  }

  // Update fields
  if (standardCode !== undefined) evidence.standardCode = standardCode || undefined;
  if (specCode !== undefined) evidence.specCode = specCode || undefined;

  if (evidence.evidenceType === 'url' && evidence.url) {
    if (title) evidence.url.title = title;
    if (description !== undefined) evidence.url.description = description;
  }

  if (description !== undefined) {
    // Update top-level description
    evidence.description = description;
    // Also keep metadata.description in sync
    if (evidence.metadata) {
      evidence.metadata.description = description;
    } else {
      evidence.metadata = { description };
    }
  }

  await evidence.save();

  // Return without file data
  const responseEvidence = evidence.toObject();
  delete (responseEvidence as any).file?.data;

  res.json({
    message: 'Evidence updated successfully',
    evidence: responseEvidence
  });
});

/**
 * Delete evidence (soft delete)
 */
export const deleteEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  console.log('[Evidence] deleteEvidence called:', { submissionId, evidenceId, userId, userRole, isSuperuser });

  if (!userId || !userRole) {
    console.warn('[Evidence] deleteEvidence: No auth');
    throw new AuthorizationError('Authentication required');
  }

  // Verify access
  const { hasAccess } = await verifyEvidenceAccess(userId, userRole, submissionId, undefined, isSuperuser);
  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to delete this evidence');
  }

  const evidence = await SupportingEvidence.findOne({
    _id: evidenceId,
    submissionId,
    isDeleted: false
  });

  if (!evidence) {
    throw new NotFoundError('Evidence');
  }

  // Superusers, admins, program coordinators, or the uploader can delete
  const canDelete =
    isSuperuser ||
    userRole === 'admin' ||
    userRole === 'program_coordinator' ||
    evidence.uploadedBy.toString() === userId;

  if (!canDelete) {
    throw new AuthorizationError('You cannot delete this evidence');
  }

  // A file that also shows under OTHER answers (extra Standards, its appendix's
  // citing answers) or has files linked to it is deleted only on explicit
  // confirmation — "remove it from 10.b" must not silently delete it from 11.a
  // too (Kennesaw, 2026-12-09). The caller retries with ?confirm=in-use.
  if (String(req.query?.confirm || '') !== 'in-use') {
    const sub = await Submission.findById(submissionId);
    if (sub) {
      const usage = await fileUsage(sub, evidence.toObject());
      if (usedElsewhere(usage)) {
        res.status(409).json({
          code: 'FILE_IN_USE',
          error: 'This file is used in other places. Deleting it removes it from all of them.',
          usage,
        });
        return;
      }
    }
  }

  // Soft delete
  evidence.isDeleted = true;
  evidence.deletedAt = new Date();
  evidence.deletedBy = new mongoose.Types.ObjectId(userId);
  await evidence.save();

  console.log('[Evidence] deleteEvidence: Soft-deleted evidence', evidenceId, 'by user', userId);
  res.json({ message: 'Evidence deleted successfully' });
});

/**
 * Download evidence file
 * Supports both S3 streaming and legacy base64 decoding
 */
export const downloadEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  console.log('[Evidence] downloadEvidence called:', { submissionId, evidenceId, userId, userRole, isSuperuser });

  if (!userId || !userRole) {
    console.warn('[Evidence] downloadEvidence: No auth - userId:', userId, 'userRole:', userRole);
    throw new AuthorizationError('Authentication required');
  }

  // Verify access - includes all three IDs for security
  const { hasAccess, institution } = await verifyEvidenceAccess(
    userId,
    userRole,
    submissionId,
    undefined,
    isSuperuser
  );

  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to download this file');
  }

  // Find evidence with access control check
  const filter: any = {
    _id: evidenceId,
    submissionId,
    isDeleted: false
  };

  // Extra security: also check institutionId for non-admins
  if (userRole !== 'admin' && institution) {
    filter.institutionId = institution._id;
  }

  const evidence = await SupportingEvidence.findOne(filter);

  if (!evidence || hiddenFromReader(userRole, evidence)) {
    throw new NotFoundError('Evidence');
  }

  if (evidence.evidenceType === 'url') {
    // For URL evidence, redirect to the URL
    if (evidence.url?.href) {
      res.redirect(evidence.url.href);
      return;
    }
    throw new ValidationError('No URL available for this evidence');
  }

  if (!evidence.file) {
    console.warn('[Evidence] downloadEvidence: No file data for evidence', evidenceId);
    throw new NotFoundError('File data');
  }

  try {
    const storageType = evidence.file.storageType || 'base64';
    console.log('[Evidence] downloadEvidence: Serving file', {
      evidenceId,
      filename: evidence.file.originalName,
      storageType,
      s3Key: evidence.file.s3Key,
      hasBase64: !!evidence.file.data,
      size: evidence.file.size,
    });

    if (storageType === 's3' && evidence.file.s3Key) {
      // --- S3 download: stream directly to response ---
      const { stream, contentLength } = await s3Service.downloadFile(evidence.file.s3Key);

      res.setHeader('Content-Type', evidence.file.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(evidence.file.originalName)}"`
      );
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      stream.pipe(res);
    } else if (evidence.file.data) {
      // --- Legacy base64 download ---
      const fileBuffer = Buffer.from(evidence.file.data, 'base64');

      res.setHeader('Content-Type', evidence.file.mimeType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(evidence.file.originalName)}"`
      );
      res.setHeader('Content-Length', fileBuffer.length);

      res.send(fileBuffer);
    } else {
      throw new NotFoundError('File data (no S3 key or base64 data found)');
    }
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    await logError(error as Error, req, {
      operation: 'downloadEvidence',
      evidenceId,
      filename: evidence.file.originalName
    });
    throw new FileOperationError('Failed to download file', {
      evidenceId,
      filename: evidence.file.originalName
    });
  }
});

/**
 * Mint a short-lived PUBLIC url for a stored evidence file so the Microsoft
 * Office web viewer can render xlsx/pptx (it fetches the file cross-origin, so
 * it can't use our auth header). Access is enforced here (same checks as
 * download); the returned URL carries a signed, ~30-min token. Only S3-backed
 * files can be minted (the viewer needs a fetchable object).
 * GET /api/submissions/:submissionId/evidence/:evidenceId/public-url
 */
export const getEvidencePublicUrl = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;
  if (!userId || !userRole) throw new AuthorizationError('Authentication required');

  const { hasAccess, institution } = await verifyEvidenceAccess(userId, userRole, submissionId, undefined, isSuperuser);
  if (!hasAccess) throw new AuthorizationError('You do not have access to this file');

  const filter: any = { _id: evidenceId, submissionId, isDeleted: false };
  if (userRole !== 'admin' && institution) filter.institutionId = institution._id;
  const evidence = await SupportingEvidence.findOne(filter);
  if (!evidence || !evidence.file || hiddenFromReader(userRole, evidence)) throw new NotFoundError('Evidence');

  if ((evidence.file.storageType || 'base64') !== 's3' || !evidence.file.s3Key) {
    throw new ValidationError('This file is not stored in a way the web viewer can display.');
  }
  const token = signFileAccessToken({
    s3Key: String(evidence.file.s3Key),
    mimeType: String(evidence.file.mimeType || 'application/octet-stream'),
    fileName: String(evidence.file.originalName || 'file'),
    sub: String(submissionId),
  });
  const base = `${req.protocol}://${req.get('host')}`;
  res.json({ url: `${base}/public-file/${token}` });
});

/**
 * Link evidence to a specification
 */
export const linkEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const { standardCode, specCode } = req.body;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  if (!standardCode || !specCode) {
    throw new ValidationError('standardCode and specCode are required');
  }

  const { hasAccess } = await verifyEvidenceAccess(userId, userRole, submissionId, undefined, isSuperuser);
  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to link this evidence');
  }

  const evidence = await SupportingEvidence.findOne({
    _id: evidenceId,
    submissionId,
    isDeleted: false
  });

  if (!evidence) {
    throw new NotFoundError('Evidence');
  }

  evidence.standardCode = standardCode;
  evidence.specCode = specCode;
  await evidence.save();

  // Return without file data
  const responseEvidence = evidence.toObject();
  delete (responseEvidence as any).file?.data;

  res.json({
    message: 'Evidence linked successfully',
    evidence: responseEvidence
  });
});

/**
 * Unlink evidence from a specification
 */
export const unlinkEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  const { hasAccess } = await verifyEvidenceAccess(userId, userRole, submissionId, undefined, isSuperuser);
  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to unlink this evidence');
  }

  const evidence = await SupportingEvidence.findOne({
    _id: evidenceId,
    submissionId,
    isDeleted: false
  });

  if (!evidence) {
    throw new NotFoundError('Evidence');
  }

  evidence.standardCode = undefined;
  evidence.specCode = undefined;
  await evidence.save();

  // Return without file data
  const responseEvidence = evidence.toObject();
  delete (responseEvidence as any).file?.data;

  res.json({
    message: 'Evidence unlinked successfully',
    evidence: responseEvidence
  });
});

/**
 * Get evidence statistics for a submission
 */
export const getEvidenceStats = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  const { hasAccess, institution } = await verifyEvidenceAccess(
    userId,
    userRole,
    submissionId,
    undefined,
    isSuperuser
  );

  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to this submission\'s evidence');
  }

  // Build match criteria with access control
  const matchCriteria: any = {
    submissionId: new mongoose.Types.ObjectId(submissionId),
    isDeleted: false
  };

  if (userRole !== 'admin' && institution) {
    matchCriteria.institutionId = institution._id;
  }

  const stats = await SupportingEvidence.aggregate([
    { $match: matchCriteria },
    {
      $group: {
        _id: '$evidenceType',
        count: { $sum: 1 },
        totalSize: { $sum: '$file.size' }
      }
    }
  ]);

  const linkedCount = await SupportingEvidence.countDocuments({
    ...matchCriteria,
    standardCode: { $ne: null, $exists: true }
  });

  // A curriculum matrix is excluded from the self-study, not "unlinked".
  const unlinkedCount = await SupportingEvidence.countDocuments({
    ...matchCriteria,
    $or: [
      { standardCode: null },
      { standardCode: { $exists: false } }
    ],
    ...notCurriculumMatrixFilter(),
  });

  res.json({
    byType: stats.reduce((acc, s) => {
      acc[s._id] = { count: s.count, totalSize: s.totalSize || 0 };
      return acc;
    }, {} as Record<string, any>),
    linkedCount,
    unlinkedCount,
    total: linkedCount + unlinkedCount
  });
});

// --- File Preview ---

const PREVIEWABLE_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const UNSUPPORTED_PREVIEW_TYPES = new Set([
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'application/msword', // .doc (old format)
]);

const MAX_PREVIEW_SIZE = 15 * 1024 * 1024; // 15MB

function getFileTypeLabel(mimeType: string): string {
  if (mimeType.includes('powerpoint') || mimeType.includes('presentationml')) return 'PowerPoint';
  if (mimeType.includes('excel') || mimeType.includes('spreadsheetml')) return 'Excel';
  if (mimeType.includes('msword')) return 'Word (.doc)';
  return 'unsupported';
}

function formatBytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Preview evidence file content
 * Converts PDF/DOCX to HTML for in-browser display. Returns structured JSON
 * so the client can render loading states, errors, and summaries.
 */
export const previewEvidence = asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
  const { submissionId, evidenceId } = req.params;
  const userId = req.user?.id;
  const userRole = req.user?.role;
  // Treat an impersonating superuser (realIsSuperuser, kept when effective
  // isSuperuser is dropped during impersonation) as a superuser for evidence
  // access — PCs AND impersonators must be able to manage evidence.
  const isSuperuser = req.user?.isSuperuser || (req.user as any)?.realIsSuperuser;

  if (!userId || !userRole) {
    throw new AuthorizationError('Authentication required');
  }

  const { hasAccess, institution } = await verifyEvidenceAccess(
    userId, userRole, submissionId, undefined, isSuperuser
  );
  if (!hasAccess) {
    throw new AuthorizationError('You do not have access to preview this file');
  }

  const filter: any = { _id: evidenceId, submissionId, isDeleted: false };
  if (userRole !== 'admin' && institution) {
    filter.institutionId = institution._id;
  }

  const evidence = await SupportingEvidence.findOne(filter);
  if (!evidence || !evidence.file || hiddenFromReader(userRole, evidence)) {
    throw new NotFoundError('Evidence');
  }

  const mimeType = evidence.file.mimeType;
  const fileSize = evidence.file.size;
  const originalName = evidence.file.originalName;

  // Unsupported types
  if (UNSUPPORTED_PREVIEW_TYPES.has(mimeType)) {
    return res.json({
      previewable: false,
      error: 'unsupported_type',
      message: `${originalName} is a ${getFileTypeLabel(mimeType)} file which cannot be previewed. Please download the file to view it.`,
      mimeType, originalName, size: fileSize,
    });
  }

  // Images — client will fetch blob via download endpoint
  if (mimeType.startsWith('image/')) {
    return res.json({
      previewable: true,
      contentType: 'image',
      downloadUrl: `/api/submissions/${submissionId}/evidence/${evidenceId}/download`,
      mimeType, originalName, size: fileSize,
    });
  }

  // Size threshold
  if (fileSize > MAX_PREVIEW_SIZE) {
    return res.json({
      previewable: false,
      error: 'file_too_large',
      message: `${originalName} is ${formatBytesLabel(fileSize)} which exceeds the ${formatBytesLabel(MAX_PREVIEW_SIZE)} preview limit. Please download the file to view it.`,
      mimeType, originalName, size: fileSize,
    });
  }

  // Not a previewable type
  if (!PREVIEWABLE_MIME_TYPES.has(mimeType)) {
    return res.json({
      previewable: false,
      error: 'unsupported_type',
      message: `Preview is not available for this file type. Please download the file to view it.`,
      mimeType, originalName, size: fileSize,
    });
  }

  // Get file buffer
  let buffer: Buffer;
  const storageType = evidence.file.storageType || 'base64';

  if (storageType === 's3' && evidence.file.s3Key) {
    buffer = await s3Service.downloadFileAsBuffer(evidence.file.s3Key);
  } else if (evidence.file.data) {
    buffer = Buffer.from(evidence.file.data, 'base64');
  } else {
    throw new NotFoundError('File data');
  }

  // Convert to HTML
  let html: string;
  let rawText: string;

  try {
    if (mimeType === 'application/pdf') {
      const parsed = await documentParserService.parsePDF(buffer);
      html = parsed.htmlContent;
      rawText = parsed.rawText;
    } else {
      // DOCX
      const parsed = await documentParserService.parseDOCX(buffer);
      html = parsed.htmlContent;
      rawText = parsed.rawText;
    }
  } catch (parseErr) {
    console.error('[Evidence] previewEvidence: Parse error for', originalName, parseErr);
    return res.json({
      previewable: false,
      error: 'parse_error',
      message: `Could not convert ${originalName} for preview. Please download the file to view it.`,
      mimeType, originalName, size: fileSize,
    });
  }

  // Generate summary (first ~500 chars, ending at word boundary)
  let summary = '';
  if (rawText) {
    const maxLen = 500;
    let s = rawText.substring(0, maxLen + 50);
    if (s.length > maxLen) {
      const lastSpace = s.lastIndexOf(' ', maxLen);
      s = s.substring(0, lastSpace > 0 ? lastSpace : maxLen) + '...';
    }
    summary = s.trim();
  }

  res.json({
    previewable: true,
    contentType: 'document',
    html,
    summary,
    mimeType, originalName, size: fileSize,
  });
});
