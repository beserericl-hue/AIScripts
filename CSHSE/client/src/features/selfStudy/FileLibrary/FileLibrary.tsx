import React, { useState, useRef, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../services/api';
import { FilePreviewModal } from './FilePreviewModal';
import { FolderCheck } from './FolderCheck';
import { sortByLibraryOrder, appendixOfName } from './libraryOrder';
import {
  ChevronDown,
  ChevronRight,
  Upload,
  Download,
  Trash2,
  Loader2,
  FileText,
  File,
  Image as ImageIcon,
  FolderOpen,
  Link2,
  ExternalLink,
  Plus,
  X,
  AlertTriangle,
  Replace,
  History,
  Eye,
  Sparkles,
  Copy,
  BookMarked,
  Folder,
} from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

interface StandardDefinition {
  code: string;
  title: string;
  description: string;
  part: 'I' | 'II';
  specifications: { code: string; title: string; text: string }[];
}

interface Evidence {
  _id: string;
  evidenceType: 'document' | 'url' | 'image';
  standardCode?: string;
  specCode?: string;
  url?: {
    href: string;
    title: string;
    description?: string;
  };
  file?: {
    filename: string;
    originalName: string;
    mimeType: string;
    size: number;
    storageType?: 'base64' | 's3';
    s3Key?: string;
  };
  metadata?: {
    description?: string;
    sourcePath?: string;
    /** Tentative AI cross-reference placement (unassigned files only). */
    aiPlacement?: {
      kind: 'evidence' | 'working_file';
      standardCode?: string | null;
      specCode?: string | null;
      confidence?: number;
      reason?: string;
    };
    /** Filed under an appendix: linked to every spec that cites it. */
    appendixRoute?: { appendix?: string; citedIn?: string[]; course?: string; source?: string; folder?: string };
    /** Extra specs chosen in "Assign to Standard" (the first is standardCode/specCode). */
    linkedSpecs?: Array<{ standardCode: string; specCode?: string }>;
  };
  description?: string;
  tags?: string[];
  versionNumber?: number;
  isCurrentVersion?: boolean;
  createdAt: string;
}

// Map the import "kind:" tag to a human label for files whose original name is
// junk (e.g. a numeric import-row label like "4." → "4..docx").
const KIND_LABEL: Record<string, string> = {
  syllabus: 'Syllabus', cv: 'CV', paper: 'Paper', project: 'Project', file: 'Document',
};

// CSHSE board decision (Nov 2026): the curriculum matrix is a prep tool outside
// the self-study. A matrix file uploaded anyway stays in the library (the PC
// can still download/delete it) but the server tags it with this tag and leaves
// it unassigned: it is never indexed, assigned, AI-placed or counted as an
// unassigned file that blocks submit.
export const EXCLUDED_MATRIX_TAG = 'excluded:curriculum-matrix';
export const EXCLUDED_MATRIX_LABEL = 'Curriculum matrix — not part of the self-study';
export function isExcludedFromSelfStudy(item: { tags?: string[] }): boolean {
  return (item.tags || []).some((t) => String(t) === EXCLUDED_MATRIX_TAG);
}

/** The auto-generated Reader Report PDF/DOCX (tagged reader-report…): no
 *  Standard, but not a stray upload — the submit gate ignores it. */
export function isGeneratedReaderReport(item: { tags?: string[] }): boolean {
  return (item.tags || []).some((t) => String(t).startsWith('reader-report'));
}

/**
 * THE definition of an unassigned file — the ones that block submit. Mirrors
 * the server's unassignedEvidenceFilter (services/submitReadiness.ts): live,
 * no Standard, not a generated reader report, not a curriculum matrix. Used
 * by both the "Unassigned" chip count and the Unassigned group so they agree.
 */
export function isUnassignedFile(item: { standardCode?: string | null; tags?: string[]; isDeleted?: boolean }): boolean {
  return !item.isDeleted && !item.standardCode && !isExcludedFromSelfStudy(item) && !isGeneratedReaderReport(item);
}

/** A readable file name: the real originalName, or — when that's just a number/
 *  letter from an import row — a label derived from its kind + standard. */
/** Compact upload-date label, e.g. "Aug 6, 2026". */
function formatUploadDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
/** True when the file was uploaded within the last 3 days (drives the "New" badge). */
function isRecentUpload(iso?: string): boolean {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return !isNaN(t) && Date.now() - t < 3 * 24 * 60 * 60 * 1000;
}

function prettyFileName(item: Evidence): string {
  const raw = item.file?.originalName || '';
  const dot = raw.lastIndexOf('.');
  const ext = dot > 0 ? raw.slice(dot) : '';
  const base = (dot > 0 ? raw.slice(0, dot) : raw).trim();
  const alnum = base.replace(/[^a-z0-9]/gi, '');
  if (alnum.length > 2) return raw; // a real name — keep it
  const kindTag = (item.tags || []).find((t) => t.startsWith('kind:'));
  const kind = kindTag ? (KIND_LABEL[kindTag.slice(5)] || 'Document') : 'Document';
  const where = item.standardCode ? ` — Standard ${item.standardCode}${item.specCode ? `.${item.specCode}` : ''}` : '';
  return `${kind}${where}${ext}`;
}

/** An appendix the self-study's answers cite (server: appendixCatalog). */
export interface AppendixEntry { appendix: number; label: string; title: string; course?: string; citedIn: string[] }
interface LibRef { id: string; name: string; standardCode?: string; specCode?: string; appendix?: string | null; citedIn?: string[] }
/** Per-file insight from GET /evidence-library/insights. */
export interface FileInsight {
  id: string;
  appendix?: { appendix: number; label: string; source: string; folder?: string; title?: string; citedIn?: string[] } | null;
  appendixSuggestion?: { appendix: number; label: string; title: string; citedIn: string[]; source: string; folder?: string } | null;
  duplicateOf?: LibRef | null;
  /** The appendix FILE this file is linked to ("Link to appendix file"). */
  appendixParent?: { id: string; name: string; appendix?: string | null } | null;
  /** Files linked to this appendix file — listed with it. */
  linkedFiles?: Array<{ id: string; name: string; size: number }>;
  /** Where the file shows NOW: filed under + every other answer ("11.a", "11" = whole standard). */
  placements?: { filedUnder: string | null; linkedTo: string[] };
  /** Named for one appendix, delivered in another's folder ("APPENDIX XII …" in "APPENDIX XVII …/"). */
  nameFolderMismatch?: { name: string; folder: string; folderName: string } | null;
}

/** Where a delete would remove a file from (GET /evidence-library/:id/usage, or the DELETE 409). */
export interface FileUsageInfo { filedUnder: string | null; linkedTo: string[]; linkedFiles: string[]; appendixFile?: string | null }

/** "11.a" → "11.a", "11" → "Standard 11", "introduction" → "Introduction". */
export const placeLabel = (k: string) => (k === 'introduction' ? 'Introduction' : k.includes('.') ? k : `Standard ${k}`);
/** Server placement key → this screen's spec-section key ("11" → "11.general"). */
const placeToSectionKey = (k: string) => (k.includes('.') ? k : `${k}.general`);
/** This screen's spec-section key → server placement key ("11.general" → "11"). */
const sectionToPlaceKey = (k: string) => k.replace(/\.general$/, '');

const specLabel = (std?: string | null, spec?: string | null) =>
  !std ? '' : std === 'introduction' ? 'Introduction' : spec ? `${std}.${spec}` : `Standard ${std}`;

/** Fields the library order reads (appendix → standard/spec → name). */
export const evidenceOrderFields = (e: Evidence) => ({
  name: e.file?.originalName || e.url?.title || '',
  sourcePath: e.metadata?.sourcePath,
  appendix: e.metadata?.appendixRoute?.appendix,
  std: e.standardCode,
  spec: e.specCode,
});

interface FileLibraryProps {
  submissionId: string;
  readOnly?: boolean;
  // Deep-link target: expand this standard and scroll to this spec's files
  // (a reader clicks "Open files for 1.a" on the Reader Report).
  scrollToSpec?: { std: string; spec: string } | null;
  onScrollConsumed?: () => void;
  // CR-074 — the submit modal deep-links here with 'unassigned' so the PC lands
  // on the "Unassigned only" view (the files that block submit). Consumed once.
  initialFilter?: 'all' | 'unassigned';
  onFilterConsumed?: () => void;
}

export function FileLibrary({ submissionId, readOnly = false, scrollToSpec = null, onScrollConsumed, initialFilter = 'all', onFilterConsumed }: FileLibraryProps) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Accordion state — which standards are expanded
  const [expandedStandards, setExpandedStandards] = useState<Set<string>>(new Set());
  // CR-074 — assignment filter: show everything, or only files not yet assigned
  // to a Standard (the blocking set the submit gate enforces).
  const [assignmentFilter, setAssignmentFilter] = useState<'all' | 'unassigned'>(initialFilter);

  // Upload form state
  const [showUploadForm, setShowUploadForm] = useState(false);
  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [uploadDescription, setUploadDescription] = useState('');
  const [uploadStandard, setUploadStandard] = useState('');
  const [uploadSpec, setUploadSpec] = useState('');
  const [uploadMode, setUploadMode] = useState<'version' | 'replace'>('version');
  const [uploadError, setUploadError] = useState<string | null>(null);

  // URL form state
  const [showUrlForm, setShowUrlForm] = useState(false);
  const [urlForm, setUrlForm] = useState({ url: '', title: '', description: '' });
  const [urlStandard, setUrlStandard] = useState('');
  const [urlSpec, setUrlSpec] = useState('');

  // Preview modal state
  const [previewEvidence, setPreviewEvidence] = useState<Evidence | null>(null);

  // Inline "assign to Standard" state for classifying a library file directly.
  const [assignFor, setAssignFor] = useState<string | null>(null);
  const [assignStd, setAssignStd] = useState('');
  const [assignSpec, setAssignSpec] = useState('');
  // CR-074 — bulk-assign target for the "Assign all unassigned" action.
  const [bulkAssignStd, setBulkAssignStd] = useState('');
  const [bulkAssignSpec, setBulkAssignSpec] = useState('');
  // AI classify: the last suggestion returned for the file being assigned, shown
  // as a hint below the dropdowns (label + confidence). Cleared when the panel closes.
  const [assignHint, setAssignHint] = useState<{ label: string; confidence?: number } | null>(null);
  // "Assign to Standard" may file one file under SEVERAL standards/specs.
  const [assignList, setAssignList] = useState<Array<{ standardCode: string; specCode?: string }>>([]);
  // "Assign to Appendix" — the file whose appendix picker is open + the choice.
  const [appendixFor, setAppendixFor] = useState<string | null>(null);
  const [appendixChoice, setAppendixChoice] = useState('');
  const [appendixStatus, setAppendixStatus] = useState('');
  // "Link to appendix file" — the file whose picker is open + the chosen appendix file.
  const [parentFor, setParentFor] = useState<string | null>(null);
  const [parentChoice, setParentChoice] = useState('');
  // Appendix files whose "Linked files" list is open.
  const [openLinked, setOpenLinked] = useState<Set<string>>(new Set());

  // Fetch standards definitions — LEVEL-AWARE (the submission's degree level) so
  // the Standard/Spec choices match this program, not the flat default.
  const { data: standards } = useQuery<StandardDefinition[]>({
    queryKey: ['standards', submissionId],
    queryFn: async () => {
      const response = await api.get(`/api/standards?submissionId=${submissionId}`);
      return response.data;
    },
  });

  // Fetch ALL evidence for this submission (no standard/spec filter)
  const { data: evidenceData, isLoading } = useQuery({
    queryKey: ['evidence', submissionId, 'all'],
    queryFn: async () => {
      const response = await api.get(
        `${API_BASE}/submissions/${submissionId}/evidence`
      );
      return response.data;
    },
  });

  const allEvidence: Evidence[] = evidenceData?.evidence || [];

  // Appendices the self-study cites + per-file appendix / duplicate insights.
  // Best-effort: the library works without them.
  const { data: insightsData } = useQuery({
    queryKey: ['evidence', submissionId, 'insights'],
    queryFn: async () => {
      try {
        const response = await api.get(`${API_BASE}/submissions/${submissionId}/evidence-library/insights`);
        return response.data as {
          appendices?: AppendixEntry[];
          files?: FileInsight[];
          safeDuplicateIds?: string[];
          introduction?: { appendices: Array<{ appendix: number; label: string; title: string }>; files: Array<{ id: string; appendix: number }> };
        };
      } catch {
        return null;
      }
    },
  });
  const appendices: AppendixEntry[] = Array.isArray(insightsData?.appendices) ? insightsData!.appendices! : [];
  // Exact copies the server can delete without any answer losing the file
  // (unfiled copies, and second copies under the SAME answer).
  const safeDuplicateCount = Array.isArray(insightsData?.safeDuplicateIds) ? insightsData!.safeDuplicateIds!.length : 0;
  const insightById = useMemo(() => {
    const m = new Map<string, FileInsight>();
    for (const f of Array.isArray(insightsData?.files) ? insightsData!.files! : []) if (f && f.id) m.set(String(f.id), f);
    return m;
  }, [insightsData]);

  // CR-074 — the files that block submit: uploaded but never assigned to a
  // Standard (mirrors the server gate + the Review banner count). Exclude the
  // auto-generated Reader Report PDF/DOCX (no standardCode, but not stray
  // uploads — the submit gate ignores them too).
  const unassignedItems = useMemo(() => allEvidence.filter(isUnassignedFile), [allEvidence]);
  // Generated Reader Report files — their own section, never counted as Unassigned.
  const readerReportItems = useMemo(
    () => allEvidence.filter((e) => !e.standardCode && isGeneratedReaderReport(e) && !isExcludedFromSelfStudy(e)),
    [allEvidence]
  );
  // Files kept in the library but excluded from the self-study (see
  // EXCLUDED_MATRIX_TAG) — listed in their own section, never as Unassigned.
  const excludedItems = useMemo(() => allEvidence.filter(isExcludedFromSelfStudy), [allEvidence]);
  // A cited appendix that IS the retired curriculum matrix (Kennesaw "APPENDIX IX
  // CSHSE Baccalaureate Matrix", Dec 10): its folder shows the kept file and says
  // why it is not reviewed, instead of "no file in the library yet".
  const matrixByAppendix = useMemo(() => {
    const m = new Map<number, Evidence[]>();
    for (const it of excludedItems) {
      const n = appendixOfName(it.file?.originalName || '')?.n;
      if (n) m.set(n, [...(m.get(n) || []), it]);
    }
    return m;
  }, [excludedItems]);
  const unassignedCount = unassignedItems.length;

  // Honour a deep-link request to show only the unassigned files (from the
  // submit modal's hard block). Apply once, expand the group, then consume.
  useEffect(() => {
    if (initialFilter === 'unassigned') {
      setAssignmentFilter('unassigned');
      setExpandedStandards((prev) => new Set(prev).add('unassigned'));
      onFilterConsumed?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFilter]);

  // If the last unassigned file gets assigned while the filter is active, drop
  // back to the full view so the PC isn't staring at an empty list.
  useEffect(() => {
    if (assignmentFilter === 'unassigned' && unassignedCount === 0 && !isLoading) {
      setAssignmentFilter('all');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignmentFilter, unassignedCount, isLoading]);

  // Group evidence by standardCode → specCode (respecting the assignment filter)
  const evidenceByStandard = useMemo(() => {
    const source = assignmentFilter === 'unassigned' ? unassignedItems : allEvidence;
    const grouped: Record<string, Record<string, Evidence[]>> = {};
    for (const item of source) {
      if (isExcludedFromSelfStudy(item)) continue; // rendered in its own section
      if (!item.standardCode && !isUnassignedFile(item)) continue; // generated reports / deleted: not Unassigned
      const std = item.standardCode || 'unassigned';
      const spec = item.specCode || 'general';
      if (!grouped[std]) grouped[std] = {};
      if (!grouped[std][spec]) grouped[std][spec] = [];
      grouped[std][spec].push(item);
    }
    // Appendix order (I, II … XXIII), then standard/spec, then name.
    for (const specs of Object.values(grouped)) {
      for (const k of Object.keys(specs)) specs[k] = sortByLibraryOrder(specs[k], evidenceOrderFields);
    }
    return grouped;
  }, [allEvidence, unassignedItems, assignmentFilter]);

  // Files filed elsewhere but LINKED to a spec: chosen as an extra spec in
  // "Assign to Standard", or filed under an appendix the spec's answer cites.
  // The appendix NUMBER a file belongs to (its name / folder / "Assign to
  // Appendix", as the server reads it), else the appendix it was routed to.
  const appendixNumOf = (item: Evidence): number | null => {
    const ins = insightById.get(item._id)?.appendix;
    if (ins?.appendix) return ins.appendix;
    const r = item.metadata?.appendixRoute?.appendix;
    return r ? appendixOfName(`Appendix ${r}`)?.n ?? null : null;
  };
  const linkedBySpec = useMemo(() => {
    const out: Record<string, { extra: Evidence[]; byAppendix: Record<string, Evidence[]> }> = {};
    if (assignmentFilter === 'unassigned') return out;
    const slot = (k: string) => (out[k] ||= { extra: [], byAppendix: {} });
    for (const item of allEvidence) {
      if (!item.standardCode || isExcludedFromSelfStudy(item)) continue;
      const own = `${item.standardCode}.${item.specCode || 'general'}`;
      const seen = new Set<string>([own]);
      const apNum = appendixNumOf(item);
      // A file of an appendix goes in that appendix's folder wherever it shows;
      // any other file is listed on its own.
      const put = (k: string) => {
        if (seen.has(k)) return;
        seen.add(k);
        const s = slot(k);
        if (apNum) (s.byAppendix[String(apNum)] ||= []).push(item);
        else s.extra.push(item);
      };
      // The server's live list (extra Standards + the answers that cite its
      // appendix now, minus links the coordinator removed); the stored lists
      // until it loads.
      const live = insightById.get(item._id)?.placements;
      if (live) {
        for (const k of live.linkedTo) put(placeToSectionKey(k));
      } else {
        for (const ls of item.metadata?.linkedSpecs || []) put(`${ls.standardCode}.${ls.specCode || 'general'}`);
        for (const c of item.metadata?.appendixRoute?.citedIn || []) put(placeToSectionKey(c));
      }
    }
    for (const v of Object.values(out)) {
      v.extra = sortByLibraryOrder(v.extra, evidenceOrderFields);
      for (const k of Object.keys(v.byAppendix)) v.byAppendix[k] = sortByLibraryOrder(v.byAppendix[k], evidenceOrderFields);
    }
    return out;
  }, [allEvidence, assignmentFilter, insightById]);

  // Deep-link: when a reader opens the library targeting a spec, expand that
  // standard and scroll/flash its files. Runs once the evidence has loaded.
  useEffect(() => {
    if (!scrollToSpec || isLoading) return;
    const { std, spec } = scrollToSpec;
    setExpandedStandards((prev) => new Set(prev).add(std));
    const t = setTimeout(() => {
      const el = document.getElementById(`file-spec-${std}-${spec}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('ring-2', 'ring-teal-400', 'rounded');
        setTimeout(() => el.classList.remove('ring-2', 'ring-teal-400', 'rounded'), 2200);
      }
      onScrollConsumed?.();
    }, 150);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToSpec, isLoading]);

  // Kennesaw (Dec 10): a file whose appendix this answer's text does NOT cite is
  // not listed under it — it shows in the folders of the answers that do cite
  // it. Only when no answer would show it does it stay where it is filed
  // (labelled "not cited in this answer's text"), so no file ever disappears.
  const hiddenHere = (item: Evidence, place: string): boolean => {
    const n = appendixNumOf(item);
    if (!n) return false;
    if (appendices.some((a) => a.appendix === n && a.citedIn.includes(place))) return false;
    const live = insightById.get(item._id)?.placements;
    const elsewhere = live ? live.linkedTo : item.metadata?.appendixRoute?.citedIn || [];
    return elsewhere.some((k) => k !== place);
  };

  // Count evidence per standard (files listed under it, see hiddenHere)
  const countForStandard = (code: string): number => {
    const specs = evidenceByStandard[code];
    if (!specs) return 0;
    return Object.entries(specs).reduce(
      (sum, [spec, arr]) => sum + arr.filter((it) => !hiddenHere(it, sectionToPlaceKey(`${code}.${spec}`))).length,
      0,
    );
  };

  // Get available specs for a selected standard
  const specsForStandard = useMemo(() => {
    if (!uploadStandard || !standards) return [];
    const std = standards.find((s) => s.code === uploadStandard);
    return std?.specifications || [];
  }, [uploadStandard, standards]);

  const urlSpecsForStandard = useMemo(() => {
    if (!urlStandard || !standards) return [];
    const std = standards.find((s) => s.code === urlStandard);
    return std?.specifications || [];
  }, [urlStandard, standards]);

  // Upload file mutation
  const uploadMutation = useMutation({
    mutationFn: async ({
      file,
      description,
      standardCode,
      specCode,
      mode,
    }: {
      file: File;
      description: string;
      standardCode: string;
      specCode: string;
      mode: 'version' | 'replace';
    }) => {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('standardCode', standardCode);
      formData.append('specCode', specCode);
      formData.append('title', file.name);
      if (description) formData.append('description', description);
      if (mode === 'replace') formData.append('replaceExisting', 'true');

      const response = await api.post(
        `${API_BASE}/submissions/${submissionId}/evidence/upload`,
        formData,
        { headers: { 'Content-Type': 'multipart/form-data' } }
      );
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      resetUploadForm();
    },
    onError: (error: any) => {
      setUploadError(error.response?.data?.error || 'Failed to upload file');
    },
  });

  // Add URL mutation
  const addUrlMutation = useMutation({
    mutationFn: async (data: {
      url: string;
      title: string;
      description?: string;
      standardCode: string;
      specCode: string;
    }) => {
      const response = await api.post(
        `${API_BASE}/submissions/${submissionId}/evidence/url`,
        data
      );
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      resetUrlForm();
    },
    onError: (error: any) => {
      setUploadError(error.response?.data?.error || 'Failed to add URL');
    },
  });

  // A delete that would also take the file away from OTHER answers (or from
  // files linked to it) opens this warning instead (Kennesaw, 2026-12-09).
  const [deleteAsk, setDeleteAsk] = useState<{ id: string; title: string; usage: FileUsageInfo } | null>(null);
  const [deleteAck, setDeleteAck] = useState(false);
  // Result of a remove-link / delete, shown above the list (any section).
  const [libNotice, setLibNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Delete mutation. `confirmInUse` only after the warning was acknowledged —
  // without it the server refuses (409 FILE_IN_USE) a file used elsewhere.
  const deleteMutation = useMutation({
    mutationFn: async (v: string | { id: string; title?: string; confirmInUse?: boolean }) => {
      const id = typeof v === 'string' ? v : v.id;
      const confirm = typeof v !== 'string' && v.confirmInUse ? '?confirm=in-use' : '';
      await api.delete(
        `${API_BASE}/submissions/${submissionId}/evidence/${id}${confirm}`
      );
    },
    onSuccess: (_d, v) => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setDeleteAsk(null);
      setDeleteAck(false);
      if (typeof v !== 'string' && v.title) setLibNotice({ kind: 'ok', text: `Deleted “${v.title}”.` });
    },
    onError: (error: any, v) => {
      const body = error.response?.data;
      if (error.response?.status === 409 && body?.code === 'FILE_IN_USE' && body.usage) {
        const id = typeof v === 'string' ? v : v.id;
        const ev = allEvidence.find((e) => e._id === id);
        setDeleteAck(false);
        setDeleteAsk({ id, title: (typeof v !== 'string' && v.title) || (ev ? prettyFileName(ev) : 'this file'), usage: body.usage });
        return;
      }
      setLibNotice({ kind: 'error', text: body?.error || 'Failed to delete the file' });
    },
  });

  // Remove a file from ONE answer (or from every answer but where it is filed).
  // The file itself is never deleted.
  const unlinkMutation = useMutation({
    mutationFn: async (v: { evidenceId: string; spec: string; title: string }) => {
      const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence-library/${v.evidenceId}/unlink`, { spec: v.spec });
      return res.data as { filedUnder: string | null; linkedTo: string[] };
    },
    onSuccess: (d, v) => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setDeleteAsk(null);
      setDeleteAck(false);
      const still = d?.filedUnder ? placeLabel(d.filedUnder) : '';
      setLibNotice({ kind: 'ok', text:
        v.spec === '*others'
          ? `“${v.title}” now shows only under ${still}. The file was not deleted.`
          : `Removed “${v.title}” from ${placeLabel(v.spec)}. The file was not deleted${still ? `: it is still filed under ${still}` : ''}${d?.linkedTo?.length ? ` and linked to ${d.linkedTo.length > 8 ? `${d.linkedTo.length} other answers` : d.linkedTo.map(placeLabel).join(', ')}` : ''}.`,
      });
    },
    onError: (error: any) => setLibNotice({ kind: 'error', text: error.response?.data?.error || 'Failed to remove the link' }),
  });

  // Classify (or re-classify) an existing library file directly — assign it a
  // Standard/Spec without going through the Review panel. This is what lets a
  // coordinator route files that never surfaced in Review (bulk/direct uploads
  // the matcher couldn't place) so they become part of the standard.
  // Several Standards/specs at once: the first becomes the file's Standard,
  // the rest are linked (PUT /evidence-library/:id/specs).
  const classifyMutation = useMutation({
    mutationFn: async (v: { evidenceId: string; specs: Array<{ standardCode: string; specCode?: string }> }) => {
      await api.put(
        `${API_BASE}/submissions/${submissionId}/evidence-library/${v.evidenceId}/specs`,
        { specs: v.specs.map((s) => ({ standardCode: s.standardCode, specCode: s.standardCode === 'introduction' ? undefined : s.specCode || undefined })) }
      );
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setAssignFor(null); setAssignStd(''); setAssignSpec(''); setAssignHint(null); setAssignList([]);
    },
    onError: (error: any) => {
      setUploadError(error.response?.data?.error || 'Failed to assign standard');
    },
  });

  // File under an appendix: linked to every spec whose answer cites it.
  const assignAppendixMutation = useMutation({
    mutationFn: async (v: { evidenceId: string; appendix: number | string }) => {
      const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence-library/${v.evidenceId}/assign-appendix`, { appendix: v.appendix });
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setAppendixFor(null); setAppendixChoice('');
    },
    onError: (error: any) => setUploadError(error.response?.data?.error || 'Failed to file it under the appendix'),
  });

  // Link a file to an appendix FILE (parentId null = unlink).
  const parentMutation = useMutation({
    mutationFn: async (v: { evidenceId: string; parentId: string | null }) => {
      const res = await api.put(`${API_BASE}/submissions/${submissionId}/evidence-library/${v.evidenceId}/appendix-parent`, { parentId: v.parentId });
      return res.data;
    },
    onSuccess: (_d, v) => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setParentFor(null); setParentChoice('');
      if (v.parentId) setOpenLinked((prev) => new Set(prev).add(v.parentId!));
    },
    onError: (error: any) => setUploadError(error.response?.data?.error || 'Failed to link the file to the appendix file'),
  });

  // "File by appendix folder" — every unassigned file whose name or delivered
  // folder names an appendix the self-study cites.
  const routeByFolderMutation = useMutation({
    mutationFn: async () => {
      const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence/route-appendix-files`, {});
      return res.data as { routed: number };
    },
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setAppendixStatus(`Filed ${d?.routed ?? 0} file${d?.routed === 1 ? '' : 's'} under their appendix — linked to every answer that cites it.`);
    },
    onError: (error: any) => setUploadError(error.response?.data?.error || 'Failed to file by appendix folder'),
  });

  // "Delete N duplicate copies" — every unfiled file that is the same file as
  // one already filed (soft delete; filed files are never touched).
  const deleteDuplicatesMutation = useMutation({
    mutationFn: async () => {
      const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence-library/delete-duplicates`, {});
      return res.data as { deleted: number };
    },
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      const text = `Deleted ${d?.deleted ?? 0} duplicate cop${d?.deleted === 1 ? 'y' : 'ies'} — the other copy of each stays filed under the same answer.`;
      setAppendixStatus(text);
      setLibNotice({ kind: 'ok', text });
    },
    onError: (error: any) => setUploadError(error.response?.data?.error || 'Failed to delete the duplicate copies'),
  });

  // "Download file list" — the whole library by appendix, as a spreadsheet.
  const [listDownloading, setListDownloading] = useState(false);
  const downloadFileList = async () => {
    setListDownloading(true);
    try {
      const response = await api.get(`${API_BASE}/submissions/${submissionId}/evidence-library/appendix-map.csv`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([response.data], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'file-library-by-appendix.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setUploadError(err.response?.data?.error || 'Failed to download the file list');
    } finally {
      setListDownloading(false);
    }
  };

  // CR-074 — bulk-assign every currently-unassigned file to one target
  // (a Standard/spec or the Introduction), so the PC can clear the whole
  // submit-blocking set in one action.
  const bulkAssignMutation = useMutation({
    mutationFn: async () => {
      if (!bulkAssignStd) return;
      for (const item of unassignedItems) {
        await api.patch(
          `${API_BASE}/submissions/${submissionId}/evidence/${item._id}`,
          { standardCode: bulkAssignStd, specCode: bulkAssignStd === 'introduction' ? undefined : (bulkAssignSpec || undefined) }
        );
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      setBulkAssignStd(''); setBulkAssignSpec('');
    },
    onError: (error: any) => {
      setUploadError(error.response?.data?.error || 'Failed to assign files');
    },
  });

  // AI-classify a single library file — reads the file, reference-matches the
  // narratives + runs the placement matcher, and pre-fills the dropdowns with the
  // best guess. Suggest-only: the coordinator still confirms and clicks Save.
  const suggestMutation = useMutation({
    mutationFn: async (v: { evidenceId: string }) => {
      const res = await api.post(
        `${API_BASE}/submissions/${submissionId}/evidence/${v.evidenceId}/suggest-standard`
      );
      return res.data as {
        best?: { standardCode: string; specCode?: string; confidence?: number } | null;
        suggestions?: { standardCode: string; specCode?: string; confidence?: number }[];
      };
    },
    onSuccess: (data) => {
      // Prefer the confident auto-route pick; otherwise fall back to the top-ranked
      // suggestion so the user still gets a "where does this fit" starting point
      // (clearly flagged low-confidence — they review + confirm before Save).
      const best = data?.best || data?.suggestions?.[0];
      const lowConf = !data?.best;
      if (best?.standardCode) {
        setAssignStd(best.standardCode);
        setAssignSpec(best.specCode || '');
        const std = (standards || []).find((s) => s.code === best.standardCode);
        setAssignHint({
          label: `${lowConf ? '(low confidence) ' : ''}${best.standardCode}${best.specCode ? `.${best.specCode}` : ''}${std ? ` — ${std.title}` : ''}`,
          confidence: best.confidence,
        });
      } else {
        setAssignHint({ label: 'No match found — choose a Standard manually.' });
      }
    },
    onError: (error: any) => {
      setUploadError(error.response?.data?.error || 'AI classify failed');
    },
  });

  // AI cross-reference placement of the unassigned files — runs in chunks of 20
  // on the server (each file: read it, find the self-study passages about it,
  // pick the specification it supports). Results are TENTATIVE: shown on each
  // file with Accept, and "Accept all ≥75%" files the confident ones.
  const [aiPlaceStatus, setAiPlaceStatus] = useState<string>('');
  const [aiPlacing, setAiPlacing] = useState(false);
  const runAiPlacement = async () => {
    setAiPlacing(true);
    let done = 0, placed = 0, working = 0;
    try {
      for (let guard = 0; guard < 50; guard++) {
        const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence/ai-place-unassigned`, {}, { timeout: 600_000 });
        const d = res.data || {};
        done += d.processed || 0; placed += d.placed || 0; working += d.workingFiles || 0;
        setAiPlaceStatus(`AI read ${done} file${done === 1 ? '' : 's'}${d.remaining ? ` — ${d.remaining} to go…` : ''}`);
        queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
        if (!d.remaining || !d.processed) break;
      }
      setAiPlaceStatus(`AI suggested a specification for ${placed} file${placed === 1 ? '' : 's'}${working ? ` and flagged ${working} as working material` : ''}. Review the suggestions below, then accept.`);
    } catch (err: any) {
      setAiPlaceStatus(`AI placement stopped: ${err?.response?.data?.error || err?.message || 'unknown error'}`);
    } finally {
      setAiPlacing(false);
    }
  };
  const [useRecStatus, setUseRecStatus] = useState<string | null>(null);
  const acceptAiMutation = useMutation({
    mutationFn: async (v: { evidenceIds?: string[]; minConfidence?: number; all?: boolean }) => {
      const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence/accept-ai-placements`, v);
      return res.data as { accepted: number };
    },
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
      if (d && typeof d.accepted === 'number' && d.accepted > 1) setAiPlaceStatus(`Filed ${d.accepted} files under their suggested specification.`);
    },
    onError: (error: any) => setUploadError(error.response?.data?.error || 'Failed to accept the AI suggestion'),
  });

  const toggleStandard = (code: string) => {
    setExpandedStandards((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const expandAll = () => {
    if (standards) {
      setExpandedStandards(new Set(['introduction', ...standards.map((s) => s.code)]));
    }
  };

  const collapseAll = () => {
    setExpandedStandards(new Set());
  };

  const resetUploadForm = () => {
    setStagedFile(null);
    setUploadDescription('');
    setUploadStandard('');
    setUploadSpec('');
    setUploadMode('version');
    setUploadError(null);
    setShowUploadForm(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const resetUrlForm = () => {
    setUrlForm({ url: '', title: '', description: '' });
    setUrlStandard('');
    setUrlSpec('');
    setShowUrlForm(false);
    setUploadError(null);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setStagedFile(file);
      setUploadError(null);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleUpload = () => {
    if (!stagedFile || !uploadStandard || !uploadSpec) return;
    uploadMutation.mutate({
      file: stagedFile,
      description: uploadDescription,
      standardCode: uploadStandard,
      specCode: uploadSpec,
      mode: uploadMode,
    });
  };

  const handleAddUrl = (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlForm.url || !urlForm.title || !urlStandard || !urlSpec) return;
    addUrlMutation.mutate({
      ...urlForm,
      standardCode: urlStandard,
      specCode: urlSpec,
    });
  };

  // Ask the server where the file is used first: a file used anywhere besides
  // where it is filed gets the full warning (with "remove the link instead");
  // a file used in one place gets a plain confirm.
  const handleDelete = async (evidenceId: string, title: string, extra = '') => {
    let usage: FileUsageInfo | null = null;
    try {
      const r = await api.get(`${API_BASE}/submissions/${submissionId}/evidence-library/${evidenceId}/usage`);
      if (r?.data && Array.isArray(r.data.linkedTo)) usage = { ...r.data, linkedFiles: Array.isArray(r.data.linkedFiles) ? r.data.linkedFiles : [] };
    } catch { /* fall through: the DELETE itself refuses a file in use */ }
    if (usage && (usage.linkedTo.length > 0 || usage.linkedFiles.length > 0)) {
      setDeleteAck(false);
      setDeleteAsk({ id: evidenceId, title, usage });
      return;
    }
    const where = usage?.filedUnder ? `\n\nIt is filed under ${placeLabel(usage.filedUnder)} and will be removed from there.` : '';
    if (window.confirm(`Delete "${title}"?${extra}${where}`)) {
      deleteMutation.mutate({ id: evidenceId, title });
    }
  };

  const handleDownload = async (evidenceId: string, filename?: string) => {
    try {
      const response = await api.get(
        `${API_BASE}/submissions/${submissionId}/evidence/${evidenceId}/download`,
        { responseType: 'blob' }
      );
      const blob = new Blob([response.data], {
        type: response.headers['content-type'] || 'application/octet-stream',
      });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || 'download';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setUploadError(err.response?.data?.error || 'Failed to download file');
    }
  };

  const formatFileSize = (bytes?: number): string => {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const getDescription = (item: Evidence): string | undefined => {
    return item.description || item.metadata?.description || undefined;
  };

  const getEvidenceIcon = (item: Evidence) => {
    if (item.evidenceType === 'url') return <Link2 className="w-4 h-4 text-blue-500" />;
    if (item.evidenceType === 'image') return <ImageIcon className="w-4 h-4 text-purple-500" />;
    if (item.file?.mimeType?.includes('pdf')) return <FileText className="w-4 h-4 text-red-500" />;
    return <File className="w-4 h-4 text-gray-500" />;
  };

  // Group standards by part
  const partI = standards?.filter((s) => s.part === 'I') || [];
  const partII = standards?.filter((s) => s.part === 'II') || [];

  const isPreviewableType = (item: Evidence): boolean => {
    if (item.evidenceType === 'url') return false;
    const mime = item.file?.mimeType || '';
    return (
      mime.includes('pdf') ||
      mime.includes('wordprocessingml') ||
      // xlsx / pptx render natively via the Office web viewer.
      mime.includes('spreadsheetml') ||
      mime.includes('presentationml') ||
      mime.startsWith('image/')
    );
  };

  // Appendix FILES a file can be linked to: named / foldered / assigned to an
  // appendix, and not themselves linked to another appendix file.
  const appendixFiles = useMemo(
    () =>
      sortByLibraryOrder(
        allEvidence.filter((e) => e.evidenceType !== 'url' && !!insightById.get(e._id)?.appendix && !insightById.get(e._id)?.appendixParent),
        evidenceOrderFields
      ),
    [allEvidence, insightById]
  );
  const evidenceById = useMemo(() => new Map(allEvidence.map((e) => [e._id, e])), [allEvidence]);

  const renderEvidenceItem = (item: Evidence, opts: { linkedHere?: boolean; linkKey?: string; place?: string; inFolder?: boolean } = {}) => {
    const title =
      item.evidenceType === 'url'
        ? item.url?.title || 'Untitled Link'
        : (item.file ? prettyFileName(item) : 'Untitled File');
    const desc = getDescription(item);
    const excluded = isExcludedFromSelfStudy(item);
    const linkedHere = !!opts.linkedHere;
    const insight = insightById.get(item._id);
    const route = item.metadata?.appendixRoute;
    const extraSpecs = item.metadata?.linkedSpecs || [];
    const dup = insight?.duplicateOf;
    const apSuggest = !item.standardCode && !excluded ? insight?.appendixSuggestion : null;
    const parentRef = insight?.appendixParent || null;
    const kids = insight?.linkedFiles || [];
    // Every OTHER answer it shows under, as the server sees it now.
    const elsewhere = insight?.placements
      ? insight.placements.linkedTo
      : Array.from(new Set([...extraSpecs.map((x) => (x.specCode ? `${x.standardCode}.${x.specCode}` : x.standardCode)), ...(route?.citedIn || [])]))
          .filter((k) => k !== (item.specCode ? `${item.standardCode}.${item.specCode}` : item.standardCode));

    return (
      <div
        key={linkedHere ? `${item._id}@${opts.linkKey || ''}` : item._id}
        data-testid={linkedHere ? `file-link-row-${item._id}` : `file-row-${item._id}`}
        className="flex items-center justify-between py-2 px-3 hover:bg-gray-50 rounded group"
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {/* Left icon: clickable download for files, link icon for URLs */}
          {item.evidenceType === 'url' ? (
            <a
              href={item.url?.href}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-shrink-0 p-1 rounded hover:bg-blue-100 transition-colors"
              title="Open link"
            >
              <Link2 className="w-4 h-4 text-blue-500" />
            </a>
          ) : (
            <button
              onClick={() => handleDownload(item._id, prettyFileName(item))}
              className="flex-shrink-0 p-1 rounded hover:bg-teal-100 transition-colors"
              title="Download file"
            >
              <Download className="w-4 h-4 text-teal-600" />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-gray-800 truncate">
                {title}
              </span>
              {isRecentUpload(item.createdAt) && (
                <span
                  className="flex-shrink-0 text-[10px] font-semibold px-1.5 py-0.5 bg-emerald-100 text-emerald-700 rounded-full uppercase tracking-wide"
                  title="Uploaded in the last 3 days"
                >
                  New
                </span>
              )}
              {item.versionNumber && item.versionNumber > 1 && (
                <span className="flex-shrink-0 text-xs px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded">
                  v{item.versionNumber}
                </span>
              )}
              {item.file?.size && (
                <span className="flex-shrink-0 text-xs text-gray-400">
                  {formatFileSize(item.file.size)}
                </span>
              )}
              {item.createdAt && (
                <span
                  className="flex-shrink-0 text-xs text-gray-400"
                  title={`Uploaded ${new Date(item.createdAt).toLocaleString()}`}
                >
                  · Uploaded {formatUploadDate(item.createdAt)}
                </span>
              )}
            </div>
            {excluded && (
              <p className="mt-0.5 text-xs font-medium text-gray-600" data-testid={`excluded-label-${item._id}`}>
                {EXCLUDED_MATRIX_LABEL}
              </p>
            )}
            {desc && (
              <p className="text-xs text-gray-500 truncate mt-0.5">{desc}</p>
            )}
            {linkedHere && (
              <p className="mt-0.5 text-[11px] text-sky-800 whitespace-normal" data-testid={`linked-here-${item._id}`}>
                Filed under {specLabel(item.standardCode, item.specCode)} — linked here too
                {!readOnly && opts.place && (
                  <button
                    onClick={() => unlinkMutation.mutate({ evidenceId: item._id, spec: opts.place!, title })}
                    disabled={unlinkMutation.isPending}
                    data-testid={`unlink-spec-${item._id}`}
                    title={`Stop showing this file under ${placeLabel(opts.place)}. The file is NOT deleted — it stays filed under ${specLabel(item.standardCode, item.specCode)}.`}
                    className="ml-2 inline-flex items-center gap-0.5 rounded border border-sky-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-sky-800 hover:bg-sky-50 disabled:opacity-50"
                  >
                    <X className="w-3 h-3" />
                    Remove from {placeLabel(opts.place)}
                  </button>
                )}
              </p>
            )}
            {!linkedHere && !opts.inFolder && item.standardCode && route?.appendix && (
              <p className="mt-0.5 text-[11px] text-indigo-800" data-testid={`appendix-chip-${item._id}`}>
                <BookMarked className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                Appendix {route.appendix}{route.course ? ` (${route.course})` : ''}
              </p>
            )}
            {parentRef && (
              <p className="mt-0.5 text-[11px] text-violet-800" data-testid={`appendix-parent-${item._id}`}>
                <Link2 className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                Linked to appendix file <span className="font-semibold">“{parentRef.name}”</span>
                {!readOnly && !linkedHere && (
                  <button
                    onClick={() => parentMutation.mutate({ evidenceId: item._id, parentId: null })}
                    disabled={parentMutation.isPending}
                    data-testid={`appendix-unlink-${item._id}`}
                    className="ml-2 rounded border border-violet-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-violet-700 hover:bg-violet-50 disabled:opacity-50"
                  >
                    Unlink
                  </button>
                )}
              </p>
            )}
            {kids.length > 0 && (
              <div className="mt-1" data-testid={`appendix-linked-files-${item._id}`}>
                <button
                  onClick={() => setOpenLinked((prev) => { const n = new Set(prev); if (n.has(item._id)) n.delete(item._id); else n.add(item._id); return n; })}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-violet-800 hover:underline"
                  data-testid={`appendix-linked-toggle-${item._id}`}
                >
                  {openLinked.has(item._id) ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                  {kids.length} linked file{kids.length === 1 ? '' : 's'}
                </button>
                {openLinked.has(item._id) && (
                  <ul className="mt-0.5 ml-4 space-y-0.5 border-l-2 border-violet-100 pl-2" data-testid={`appendix-linked-list-${item._id}`}>
                    {kids.map((k) => {
                      const kev = evidenceById.get(k.id);
                      return (
                        <li key={k.id} className="flex items-center gap-2 text-[11px] text-gray-700">
                          <button onClick={() => handleDownload(k.id, k.name)} className="text-teal-600 hover:text-teal-800" title="Download">
                            <Download className="w-3 h-3" />
                          </button>
                          <span className="truncate">{k.name}</span>
                          <span className="text-gray-400">{formatFileSize(k.size)}</span>
                          {kev && isPreviewableType(kev) && (
                            <button onClick={() => setPreviewEvidence(kev)} className="text-indigo-700 hover:underline">Preview</button>
                          )}
                          {!readOnly && !linkedHere && (
                            <button
                              onClick={() => parentMutation.mutate({ evidenceId: k.id, parentId: null })}
                              disabled={parentMutation.isPending}
                              data-testid={`appendix-linked-unlink-${k.id}`}
                              className="text-violet-700 hover:underline disabled:opacity-50"
                            >
                              Unlink
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
            {!linkedHere && item.standardCode && elsewhere.length > 0 && (
              <p className="mt-0.5 text-[11px] text-sky-800 whitespace-normal" data-testid={`also-filed-${item._id}`}>
                <span title={elsewhere.map(placeLabel).join(', ')}>
                  {appendixNumOf(item) ? `Also in this appendix’s folder under ` : 'Also shows under '}{elsewhere.slice(0, 6).map(placeLabel).join(', ')}
                  {elsewhere.length > 6 && ` and ${elsewhere.length - 6} more`}
                </span>
                {!readOnly && !appendixNumOf(item) && (
                  <button
                    onClick={() => {
                      if (window.confirm(`Remove "${title}" from ${elsewhere.length > 12 ? `${elsewhere.length} other answers` : elsewhere.map(placeLabel).join(', ')}?\n\nThe file is NOT deleted. It stays in the library, filed under ${specLabel(item.standardCode, item.specCode)} only.`)) {
                        unlinkMutation.mutate({ evidenceId: item._id, spec: '*others', title });
                      }
                    }}
                    disabled={unlinkMutation.isPending}
                    data-testid={`unlink-others-${item._id}`}
                    title="Keep the file filed here, but stop showing it under the other answers. The file is not deleted."
                    className="ml-2 inline-flex items-center gap-0.5 rounded border border-sky-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-sky-800 hover:bg-sky-50 disabled:opacity-50"
                  >
                    <X className="w-3 h-3" />
                    Remove from other answers
                  </button>
                )}
              </p>
            )}
            {!linkedHere && insight?.nameFolderMismatch && (
              <p className="mt-1 text-[11px] font-medium text-amber-800 whitespace-normal" data-testid={`name-folder-mismatch-${item._id}`}>
                <AlertTriangle className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                Named Appendix {insight.nameFolderMismatch.name}, but it is in the “{insight.nameFolderMismatch.folderName}” folder (Appendix {insight.nameFolderMismatch.folder}).
              </p>
            )}
            {!linkedHere && dup && (
              <p className="mt-1 text-[11px] text-rose-800 whitespace-normal" data-testid={`dup-${item._id}`}>
                <Copy className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                Duplicate of <span className="font-semibold">“{dup.name}”</span>
                {dup.standardCode
                  ? ` (already filed under ${specLabel(dup.standardCode, dup.specCode)}${dup.appendix ? ` · Appendix ${dup.appendix}` : ''})`
                  : ' (also not filed yet)'}
                {!readOnly && (
                  <button
                    onClick={() => handleDelete(item._id, title, `\n\nIt is the same file as "${dup.name}" (same size and name), which stays in the library.`)}
                    disabled={deleteMutation.isPending}
                    data-testid={`dup-delete-${item._id}`}
                    className="ml-2 rounded border border-rose-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                  >
                    Delete duplicate
                  </button>
                )}
              </p>
            )}
            {!linkedHere && apSuggest && (
              <p className="mt-1 text-[11px] text-indigo-800 whitespace-normal" data-testid={`appendix-suggest-${item._id}`}>
                <BookMarked className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                {apSuggest.source === 'folder' && apSuggest.folder ? <>In the folder “{apSuggest.folder}”: </> : null}
                <span className="font-semibold">Appendix {apSuggest.label}</span> → {apSuggest.citedIn.join(', ')}
                {!readOnly && (
                  <button
                    onClick={() => assignAppendixMutation.mutate({ evidenceId: item._id, appendix: apSuggest.appendix })}
                    disabled={assignAppendixMutation.isPending}
                    data-testid={`appendix-accept-${item._id}`}
                    className="ml-2 rounded border border-indigo-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                  >
                    Accept
                  </button>
                )}
              </p>
            )}
            {!linkedHere && !excluded && !item.standardCode && item.metadata?.aiPlacement && (() => {
              const ai = item.metadata!.aiPlacement!;
              const pct = typeof ai.confidence === 'number' ? Math.round(ai.confidence * 100) : null;
              if (ai.kind === 'working_file') {
                return (
                  <p className="mt-1 text-[11px] text-gray-600" data-testid={`ai-pick-${item._id}`}>
                    <Sparkles className="w-3 h-3 inline-block mr-1 -mt-0.5 text-purple-500" />
                    Probably not evidence — looks like internal working material. <span className="text-gray-500">{ai.reason}</span>
                  </p>
                );
              }
              if (!ai.standardCode) return null;
              return (
                <p className="mt-1 text-[11px] text-purple-800 whitespace-normal" data-testid={`ai-pick-${item._id}`}>
                  <span className="mr-1 font-medium text-amber-800" data-testid={`why-unfiled-${item._id}`}>
                    {pct !== null && pct < 75
                      ? `Not filed automatically — the AI is only ${pct}% sure where it belongs.`
                      : 'Not filed yet — the AI has a confident suggestion; Accept to file it.'}
                  </span>
                  <Sparkles className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                  AI suggests <span className="font-semibold">{ai.standardCode}{ai.specCode ? `.${ai.specCode}` : ''}</span>
                  {pct !== null && <span className={pct >= 75 ? 'text-emerald-700' : pct >= 50 ? 'text-amber-700' : 'text-gray-500'}> ({pct}%)</span>}
                  {ai.reason && <span className="text-gray-600"> — {ai.reason}</span>}
                  {!readOnly && (
                    <button
                      onClick={() => acceptAiMutation.mutate({ evidenceIds: [item._id] })}
                      disabled={acceptAiMutation.isPending}
                      data-testid={`ai-accept-${item._id}`}
                      className="ml-2 rounded border border-purple-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-purple-700 hover:bg-purple-50 disabled:opacity-50"
                    >
                      Accept
                    </button>
                  )}
                </p>
              );
            })()}
          </div>
        </div>
        <div className="flex items-center gap-1 ml-2 whitespace-nowrap flex-shrink-0">
          {/* Preview button (eye icon) for previewable file types */}
          {item.evidenceType !== 'url' && isPreviewableType(item) && (
            <button
              onClick={() => setPreviewEvidence(item)}
              className="flex items-center gap-1 px-2 py-1 text-xs text-indigo-700 bg-indigo-50 border border-indigo-200 rounded hover:bg-indigo-100 transition-colors whitespace-nowrap"
              title="Preview"
            >
              <Eye className="w-3.5 h-3.5" />
              Preview
            </button>
          )}
          {/* For non-previewable files, still show a download button on the right */}
          {item.evidenceType !== 'url' && !isPreviewableType(item) && (
            <button
              onClick={() => handleDownload(item._id, prettyFileName(item))}
              className="flex items-center gap-1 px-2 py-1 text-xs text-teal-700 bg-teal-50 border border-teal-200 rounded hover:bg-teal-100 transition-colors"
              title="Download"
            >
              <Download className="w-3.5 h-3.5" />
              Download
            </button>
          )}
          {item.evidenceType === 'url' && (
            <a
              href={item.url?.href}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 px-2 py-1 text-xs text-teal-700 bg-teal-50 border border-teal-200 rounded hover:bg-teal-100 transition-colors"
              title="Open link"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open
            </a>
          )}
          {/* Assign / change the Standard for this file directly in the library.
              Essential for files that never appeared in the Review panel (bulk
              or direct uploads the matcher couldn't place). Never offered for a
              file excluded from the self-study. */}
          {!readOnly && !excluded && !linkedHere && (
            assignFor === item._id ? (() => {
              const current = assignStd ? { standardCode: assignStd, specCode: assignStd === 'introduction' ? undefined : assignSpec || undefined } : null;
              const same = (a: { standardCode: string; specCode?: string }, b: { standardCode: string; specCode?: string }) =>
                a.standardCode === b.standardCode && (a.specCode || '') === (b.specCode || '');
              const chosen = current && !assignList.some((x) => same(x, current)) ? [...assignList, current] : assignList;
              return (
              <div className="flex flex-col gap-1" data-testid={`assign-panel-${item._id}`}>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => suggestMutation.mutate({ evidenceId: item._id })}
                    disabled={suggestMutation.isPending}
                    className="flex items-center gap-1 px-2 py-1 text-xs text-purple-700 bg-purple-50 border border-purple-200 rounded hover:bg-purple-100 disabled:opacity-50 whitespace-nowrap"
                    title="Let the AI read this file and suggest which Standard it supports"
                  >
                    {suggestMutation.isPending
                      ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      : <Sparkles className="w-3.5 h-3.5" />}
                    Suggest
                  </button>
                  <select
                    value={assignStd}
                    data-testid={`assign-std-${item._id}`}
                    onChange={(e) => { setAssignStd(e.target.value); setAssignSpec(''); setAssignHint(null); }}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1 max-w-[10rem]"
                  >
                    <option value="">Standard…</option>
                    <option value="introduction">Introduction (program intro)</option>
                    {(standards || []).map((s) => (
                      <option key={s.code} value={s.code}>{s.code} — {s.title}</option>
                    ))}
                  </select>
                  <select
                    value={assignSpec}
                    data-testid={`assign-spec-${item._id}`}
                    onChange={(e) => setAssignSpec(e.target.value)}
                    disabled={!assignStd || assignStd === 'introduction'}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1 disabled:opacity-50"
                  >
                    <option value="">Spec…</option>
                    {(standards || []).find((s) => s.code === assignStd)?.specifications.map((sp) => (
                      <option key={sp.code} value={sp.code}>{sp.code}</option>
                    ))}
                  </select>
                  <button
                    onClick={() => { if (current) { setAssignList(chosen); setAssignStd(''); setAssignSpec(''); setAssignHint(null); } }}
                    disabled={!current}
                    data-testid={`assign-add-${item._id}`}
                    title="Add this Standard / spec and choose another one — the file is filed under every one you add"
                    className="flex items-center gap-0.5 px-2 py-1 text-xs text-teal-700 bg-white border border-teal-300 rounded hover:bg-teal-50 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Plus className="w-3 h-3" /> Add another
                  </button>
                  <button
                    onClick={() => classifyMutation.mutate({ evidenceId: item._id, specs: chosen })}
                    disabled={chosen.length === 0 || classifyMutation.isPending}
                    data-testid={`assign-save-${item._id}`}
                    className="px-2 py-1 text-xs text-white bg-teal-600 rounded hover:bg-teal-700 disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => { setAssignFor(null); setAssignStd(''); setAssignSpec(''); setAssignHint(null); setAssignList([]); }}
                    className="px-2 py-1 text-xs text-gray-600 border border-gray-300 rounded hover:bg-gray-50"
                  >
                    Cancel
                  </button>
                </div>
                {assignList.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 pl-1 text-[11px]" data-testid={`assign-chosen-${item._id}`}>
                    <span className="text-gray-600">Filed under:</span>
                    {assignList.map((x, i) => (
                      <span key={`${x.standardCode}.${x.specCode || ''}`} className="inline-flex items-center gap-0.5 rounded-full bg-teal-50 border border-teal-200 px-1.5 py-0.5 text-teal-800">
                        {specLabel(x.standardCode, x.specCode)}{i === 0 ? ' (main)' : ''}
                        <button
                          onClick={() => setAssignList(assignList.filter((_, j) => j !== i))}
                          className="text-teal-600 hover:text-red-600"
                          aria-label={`Remove ${specLabel(x.standardCode, x.specCode)}`}
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                {assignHint && (
                  <div className="text-[11px] text-purple-700 pl-1">
                    <Sparkles className="w-3 h-3 inline-block mr-1 -mt-0.5" />
                    AI suggests: <span className="font-medium">{assignHint.label}</span>
                    {typeof assignHint.confidence === 'number' && (
                      <span className="text-gray-500"> ({Math.round(assignHint.confidence * 100)}%)</span>
                    )}
                  </div>
                )}
              </div>
              );
            })() : parentFor === item._id ? (
              <div className="flex items-center gap-1" data-testid={`parent-panel-${item._id}`}>
                <select
                  value={parentChoice}
                  data-testid={`parent-select-${item._id}`}
                  onChange={(e) => setParentChoice(e.target.value)}
                  className="text-xs border border-gray-300 rounded px-1.5 py-1 max-w-[22rem]"
                >
                  <option value="">Appendix file…</option>
                  {/* Grouped by appendix, each option prefixed with it: a file that
                      is an appendix file only because of its folder ("2026
                      TRANSFER DATA.xlsx" in "APPENDIX XVI …/") still says which. */}
                  {(() => {
                    // Keyed by appendix NUMBER ("Appendix 1" and "APPENDIX I" are one
                    // group), always labelled in Roman numerals like the self-study.
                    const roman = (n: number) => {
                      let out = '';
                      for (const [v, s] of [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']] as const) {
                        while (n >= v) { out += s; n -= v; }
                      }
                      return out;
                    };
                    const groups = new Map<number, Evidence[]>();
                    for (const a of appendixFiles) {
                      if (a._id === item._id) continue;
                      const ap = insightById.get(a._id)?.appendix;
                      if (!ap?.appendix) continue;
                      groups.set(ap.appendix, [...(groups.get(ap.appendix) || []), a]);
                    }
                    return [...groups.entries()].sort((x, y) => x[0] - y[0]).map(([n, files]) => [roman(n), { files }] as const).map(([label, g]) => (
                      <optgroup key={label} label={`Appendix ${label}`} data-testid={`parent-group-${label}`}>
                        {g.files.map((a) => (
                          <option key={a._id} value={a._id}>
                            {/^\s*(appendix|appx)\b/i.test(prettyFileName(a)) ? '' : `Appendix ${label} · `}{prettyFileName(a)}{a.standardCode ? ` (${specLabel(a.standardCode, a.specCode)})` : ''}
                          </option>
                        ))}
                      </optgroup>
                    ));
                  })()}
                </select>
                <button
                  onClick={() => parentMutation.mutate({ evidenceId: item._id, parentId: parentChoice })}
                  disabled={!parentChoice || parentMutation.isPending}
                  data-testid={`parent-save-${item._id}`}
                  className="px-2 py-1 text-xs text-white bg-violet-600 rounded hover:bg-violet-700 disabled:opacity-50"
                >
                  Link
                </button>
                <button
                  onClick={() => { setParentFor(null); setParentChoice(''); }}
                  className="px-2 py-1 text-xs text-gray-600 border border-gray-300 rounded hover:bg-gray-50"
                >
                  Cancel
                </button>
              </div>
            ) : appendixFor === item._id ? (
              <div className="flex items-center gap-1" data-testid={`appendix-panel-${item._id}`}>
                <select
                  value={appendixChoice}
                  data-testid={`appendix-select-${item._id}`}
                  onChange={(e) => setAppendixChoice(e.target.value)}
                  className="text-xs border border-gray-300 rounded px-1.5 py-1 max-w-[18rem]"
                >
                  <option value="">Appendix…</option>
                  {appendices.map((a) => (
                    <option key={a.appendix} value={String(a.appendix)}>{a.title} ({a.citedIn.length} answer{a.citedIn.length === 1 ? '' : 's'})</option>
                  ))}
                </select>
                <button
                  onClick={() => assignAppendixMutation.mutate({ evidenceId: item._id, appendix: appendixChoice })}
                  disabled={!appendixChoice || assignAppendixMutation.isPending}
                  data-testid={`appendix-save-${item._id}`}
                  className="px-2 py-1 text-xs text-white bg-indigo-600 rounded hover:bg-indigo-700 disabled:opacity-50"
                >
                  Save
                </button>
                <button
                  onClick={() => { setAppendixFor(null); setAppendixChoice(''); }}
                  className="px-2 py-1 text-xs text-gray-600 border border-gray-300 rounded hover:bg-gray-50"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <>
              <button
                onClick={() => {
                  setAppendixFor(null);
                  setAssignFor(item._id);
                  setAssignStd('');
                  setAssignSpec('');
                  setAssignHint(null);
                  setAssignList(item.standardCode
                    ? [{ standardCode: item.standardCode, specCode: item.specCode }, ...(item.metadata?.linkedSpecs || [])]
                    : []);
                }}
                className={`flex items-center gap-1 px-2 py-1 text-xs rounded border transition-colors whitespace-nowrap ${
                  item.standardCode
                    ? 'text-gray-600 bg-gray-50 border-gray-200 hover:bg-gray-100'
                    : 'text-amber-800 bg-amber-100 border-amber-300 hover:bg-amber-200'
                }`}
                title={item.standardCode ? 'Change the Standards for this file (you can choose several)' : 'Assign this file to one or more Standards'}
              >
                {item.standardCode ? 'Change Standard' : 'Assign to Standard'}
              </button>
              {appendices.length > 0 && (
                <button
                  onClick={() => { setAssignFor(null); setAppendixFor(item._id); setAppendixChoice(insight?.appendix ? String(insight.appendix.appendix) : ''); }}
                  data-testid={`assign-appendix-${item._id}`}
                  className="flex items-center gap-1 px-2 py-1 text-xs rounded border text-indigo-700 bg-indigo-50 border-indigo-200 hover:bg-indigo-100 whitespace-nowrap"
                  title="File it under an appendix of your self-study — it is linked to every answer that cites that appendix"
                >
                  Assign to Appendix
                </button>
              )}
              {item.evidenceType !== 'url' && kids.length === 0 && appendixFiles.some((a) => a._id !== item._id) && (
                <button
                  onClick={() => { setAssignFor(null); setAppendixFor(null); setParentFor(item._id); setParentChoice(parentRef?.id || ''); }}
                  data-testid={`link-parent-${item._id}`}
                  className="flex items-center gap-1 px-2 py-1 text-xs rounded border text-violet-700 bg-violet-50 border-violet-200 hover:bg-violet-100 whitespace-nowrap"
                  title="Attach this file to an appendix file (e.g. a rubric to “APPENDIX XVI … Course”). The appendix lists it, and the AI reads it with the appendix."
                >
                  <Link2 className="w-3.5 h-3.5" />
                  {parentRef ? 'Change appendix file' : 'Link to appendix file'}
                </button>
              )}
              </>
            )
          )}
          {!readOnly && !linkedHere && (
            <button
              onClick={() => handleDelete(item._id, title)}
              disabled={deleteMutation.isPending}
              className="flex items-center gap-1 px-2 py-1 text-xs text-red-600 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors disabled:opacity-50"
              title="Delete"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderSpecSection = (
    standardCode: string,
    spec: { code: string; title: string },
  ) => {
    const items = evidenceByStandard[standardCode]?.[spec.code] || [];
    const key = `${standardCode}.${spec.code}`;
    const place = sectionToPlaceKey(key);
    const linked = linkedBySpec[key];
    // Kennesaw (Monica 2026-12-09): an answer shows ONE FOLDER per appendix —
    // every appendix its text cites (even before any file is uploaded), holding
    // every file of that appendix, whether filed under this answer or another.
    // Only files that belong to no appendix are listed on their own.
    type Row = { item: Evidence; here: boolean };
    const folders = new Map<number, Row[]>();
    const loose: Row[] = [];
    const folderOf = (it: Evidence): number | null => {
      const n = appendixNumOf(it);
      if (n) return n;
      // A rubric linked to an appendix FILE sits with that file (shown inside its row).
      const par = insightById.get(it._id)?.appendixParent;
      const pev = par ? evidenceById.get(par.id) : undefined;
      const pn = pev ? appendixNumOf(pev) : par?.appendix ? appendixOfName(`Appendix ${par.appendix}`)?.n : null;
      if (pn) return pn;
      // An unnamed copy of an appendix file ("Antwone Fisher … paper.pdf") sits with its original.
      const d = insightById.get(it._id)?.duplicateOf;
      return d ? insightById.get(d.id)?.appendix?.appendix ?? null : null;
    };
    const add = (n: number, r: Row) => { const l = folders.get(n) || []; l.push(r); folders.set(n, l); };
    for (const it of items) {
      if (hiddenHere(it, place)) continue;
      const n = folderOf(it); if (n) add(n, { item: it, here: true }); else loose.push({ item: it, here: true });
    }
    for (const it of linked?.extra || []) { const n = folderOf(it); if (n) add(n, { item: it, here: false }); else loose.push({ item: it, here: false }); }
    for (const [n, list] of Object.entries(linked?.byAppendix || {})) for (const it of list) add(Number(n), { item: it, here: false });
    const cited = assignmentFilter === 'unassigned' ? [] : appendices.filter((a) => a.citedIn.includes(place));
    for (const a of cited) if (!folders.has(a.appendix)) folders.set(a.appendix, []);
    // One row per stored file (the same file filed under several answers is
    // one file); the copy filed HERE wins. A file linked to an appendix FILE
    // shows inside that file's row.
    const tidy = (rows: Row[]): Row[] => {
      const byObj = new Map<string, Row>();
      for (const r of rows) {
        const k = r.item.file?.s3Key || r.item._id;
        const cur = byObj.get(k);
        if (!cur || (r.here && !cur.here)) byObj.set(k, r);
      }
      const kept = [...byObj.values()];
      const ids = new Set(kept.map((r) => r.item._id));
      const out = kept.filter((r) => { const pid = insightById.get(r.item._id)?.appendixParent?.id; return !pid || !ids.has(pid); });
      const order = sortByLibraryOrder(out.map((r) => r.item), evidenceOrderFields);
      const pos = new Map(order.map((it, i) => [it._id, i]));
      return out.sort((a, b) => (pos.get(a.item._id) ?? 0) - (pos.get(b.item._id) ?? 0));
    };
    const folderList = [...folders.entries()].sort((a, b) => a[0] - b[0]).map(([n, rows]) => [n, tidy(rows)] as const);
    const looseRows = tidy(loose);
    const fileCount = new Set([...folderList.flatMap(([, rows]) => rows), ...looseRows].map((r) => r.item.file?.s3Key || r.item._id)).size;
    if (folderList.length === 0 && looseRows.length === 0) return null;
    const renderRow = (r: Row, linkKey: string) =>
      r.here ? renderEvidenceItem(r.item, { inFolder: true }) : renderEvidenceItem(r.item, { linkedHere: true, linkKey, place });

    return (
      <div key={spec.code} id={`file-spec-${standardCode}-${spec.code}`} className="mb-3 scroll-mt-4">
        <div className="flex items-center gap-2 px-3 py-1.5 bg-gray-50 rounded text-sm">
          <span className="font-medium text-gray-600">
            {spec.code === 'general' ? `Standard ${standardCode}` : `${standardCode}.${spec.code}`}
          </span>
          <span className="text-gray-500">{spec.title}</span>
          <span className="text-xs text-gray-400 ml-auto" data-testid={`spec-count-${key}`}>
            {folderList.length > 0 && `${folderList.length} appendix folder${folderList.length !== 1 ? 's' : ''} · `}
            {fileCount} file{fileCount !== 1 ? 's' : ''}
          </span>
        </div>
        <div className="ml-2 border-l-2 border-gray-100 pl-2 mt-1">
          {folderList.map(([n, rows]) => {
            const gk = `link:${key}:${n}`;
            const open = expandedStandards.has(gk);
            const entry = appendices.find((a) => a.appendix === n);
            const label = entry?.label || rows.map((r) => insightById.get(r.item._id)?.appendix?.label || (r.item.metadata?.appendixRoute?.appendix ? String(r.item.metadata.appendixRoute.appendix).toUpperCase() : '')).find(Boolean) || String(n);
            const isCited = cited.some((a) => a.appendix === n);
            const matrix = rows.length === 0 ? matrixByAppendix.get(n) || [] : [];
            return (
              <div key={gk} data-testid={`appendix-folder-${key}-${label}`}>
                <button
                  onClick={() => toggleStandard(gk)}
                  data-testid={`appendix-folder-toggle-${key}-${label}`}
                  className="w-full flex items-center gap-2 py-1.5 px-3 text-left text-xs text-indigo-800 hover:bg-indigo-50 rounded"
                  title={isCited ? `This answer cites Appendix ${label} — every file of that appendix` : `Files of Appendix ${label} filed under this answer (its text does not cite Appendix ${label})`}
                >
                  {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  {open ? <FolderOpen className="w-3.5 h-3.5" /> : <Folder className="w-3.5 h-3.5" />}
                  <span className="font-medium">{entry?.title || `Appendix ${label}`}</span>
                  {rows.length > 0 ? (
                    <span className="text-indigo-600/80">— {rows.length} file{rows.length === 1 ? '' : 's'}</span>
                  ) : matrix.length > 0 ? (
                    <span className="text-gray-600" data-testid={`appendix-folder-matrix-${key}-${label}`}>
                      — {matrix.length} file{matrix.length === 1 ? '' : 's'} · curriculum matrix, kept but not reviewed
                    </span>
                  ) : (
                    <span className="text-amber-700 font-medium" data-testid={`appendix-folder-empty-${key}-${label}`}>— cited, but no file in the library yet</span>
                  )}
                  {!isCited && <span className="text-gray-500">(not cited in this answer’s text)</span>}
                </button>
                {open && (
                  <div className="ml-4 border-l-2 border-indigo-100 pl-2">
                    {rows.length === 0 && matrix.length > 0 ? (
                      <>
                        <p className="py-1.5 px-3 text-xs text-gray-700" data-testid={`appendix-folder-matrix-note-${key}-${label}`}>
                          Appendix {label} is your curriculum matrix. It is in the library, but CSHSE no longer reviews the
                          curriculum matrix as part of the self-study, so it is not filed under a Standard and the AI review does
                          not read it. Readers will not see it.
                        </p>
                        {matrix.map((it) => renderEvidenceItem(it))}
                      </>
                    ) : rows.length === 0 ? (
                      <p className="py-1.5 px-3 text-xs text-amber-800">
                        The answer cites Appendix {label}, but no file of Appendix {label} is in the library. Upload it with a name that starts with “APPENDIX {label}”.
                      </p>
                    ) : rows.map((r) => renderRow(r, gk))}
                  </div>
                )}
              </div>
            );
          })}
          {looseRows.length > 0 && folderList.length > 0 && (
            <p className="mt-1 px-3 text-[11px] font-medium uppercase tracking-wide text-gray-500" data-testid={`loose-heading-${key}`}>
              Other files (not part of an appendix)
            </p>
          )}
          {looseRows.map((r) => renderRow(r, key))}
        </div>
      </div>
    );
  };

  const renderStandardAccordion = (standard: StandardDefinition) => {
    const isExpanded = expandedStandards.has(standard.code);
    const fileCount = countForStandard(standard.code);

    return (
      <div
        key={standard.code}
        className="border border-gray-200 rounded-lg overflow-hidden"
      >
        {/* Accordion header */}
        <button
          onClick={() => toggleStandard(standard.code)}
          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors whitespace-nowrap"
        >
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-gray-500 flex-shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-gray-500 flex-shrink-0" />
          )}
          <span className="text-sm font-semibold text-gray-800 flex-shrink-0">
            Standard {standard.code}
          </span>
          <span className="text-sm text-gray-500 truncate flex-1">
            {standard.title}
          </span>
          {fileCount > 0 && (
            <span className="flex-shrink-0 text-xs px-2 py-0.5 bg-teal-100 text-teal-700 rounded-full whitespace-nowrap">
              {fileCount} file{fileCount !== 1 ? 's' : ''}
            </span>
          )}
        </button>

        {/* Expanded content */}
        {isExpanded && (
          <div className="px-4 pb-4 border-t border-gray-100">
            {standard.specifications.map((spec) =>
              renderSpecSection(standard.code, spec)
            )}
            {/* Files filed on the Standard itself (no sub-spec) or under a
                sub-spec code this level doesn't define — counted in the badge,
                so they must be listed too. */}
            {Object.keys(evidenceByStandard[standard.code] || {})
              .filter((code) => !standard.specifications.some((s) => s.code === code))
              .map((code) =>
                renderSpecSection(standard.code, {
                  code,
                  title: code === 'general' ? 'Whole standard (no sub-specification)' : 'Sub-specification not in this level',
                })
              )}
            {/* Show empty state if no files for this standard */}
            {fileCount === 0 && !Object.keys(linkedBySpec).some((k) => k.startsWith(`${standard.code}.`)) && (
              <div className="py-6 text-center text-sm text-gray-400">
                No files uploaded for this standard yet.
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  // Files whose classification is the program introduction (standardCode
  // 'introduction') don't belong to any numbered standard, so they get their
  // own section at the top — otherwise intro-referenced appendices are stored
  // but never shown in the library.
  const renderIntroductionAccordion = () => {
    const introFiles = sortByLibraryOrder(Object.values(evidenceByStandard['introduction'] || {}).flat(), evidenceOrderFields);
    // Kennesaw (Dec 10): the appendices the introduction CITES ("See Appendix I …
    // 1 Kennesaw Campus Map"), each a folder holding its files — the same view
    // every standard's answer has.
    const intro = insightsData?.introduction;
    const introAps = assignmentFilter === 'unassigned' ? [] : intro?.appendices || [];
    const folderFiles = new Map<number, Evidence[]>();
    for (const f of intro?.files || []) {
      const ev = evidenceById.get(f.id);
      if (ev) folderFiles.set(f.appendix, [...(folderFiles.get(f.appendix) || []), ev]);
    }
    const inFolder = new Set((intro?.files || []).map((f) => f.id));
    const loose = introFiles.filter((it) => !inFolder.has(it._id));
    const count = new Set([...introFiles.map((it) => it._id), ...inFolder]).size;
    if (introFiles.length === 0 && introAps.length === 0) return null;
    const isExpanded = expandedStandards.has('introduction');
    return (
      <div key="introduction" className="border border-gray-200 rounded-lg overflow-hidden" data-testid="file-library-introduction">
        <button
          onClick={() => toggleStandard('introduction')}
          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors whitespace-nowrap"
        >
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-gray-500 flex-shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-gray-500 flex-shrink-0" />
          )}
          <span className="text-sm font-semibold text-gray-800 flex-shrink-0">Introduction</span>
          <span className="text-sm text-gray-500 truncate flex-1">
            Files referenced in the program introduction
          </span>
          <span className="flex-shrink-0 text-xs px-2 py-0.5 bg-teal-100 text-teal-700 rounded-full whitespace-nowrap" data-testid="intro-count">
            {introAps.length > 0 && `${introAps.length} appendix folder${introAps.length !== 1 ? 's' : ''} · `}
            {count} file{count !== 1 ? 's' : ''}
          </span>
        </button>
        {isExpanded && (
          <div className="px-4 pb-4 pt-3 border-t border-gray-100">
            {introAps.map((a) => {
              const gk = `link:introduction:${a.appendix}`;
              const open = expandedStandards.has(gk);
              const rows = sortByLibraryOrder(folderFiles.get(a.appendix) || [], evidenceOrderFields);
              return (
                <div key={gk} data-testid={`appendix-folder-introduction-${a.label}`}>
                  <button
                    onClick={() => toggleStandard(gk)}
                    data-testid={`appendix-folder-toggle-introduction-${a.label}`}
                    className="w-full flex items-center gap-2 py-1.5 px-3 text-left text-xs text-indigo-800 hover:bg-indigo-50 rounded"
                    title={`The introduction cites Appendix ${a.label}`}
                  >
                    {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    {open ? <FolderOpen className="w-3.5 h-3.5" /> : <Folder className="w-3.5 h-3.5" />}
                    <span className="font-medium">{a.title || `Appendix ${a.label}`}</span>
                    {rows.length > 0 ? (
                      <span className="text-indigo-600/80">— {rows.length} file{rows.length === 1 ? '' : 's'}</span>
                    ) : (
                      <span className="text-amber-700 font-medium" data-testid={`appendix-folder-empty-introduction-${a.label}`}>— cited, but no file in the library yet</span>
                    )}
                  </button>
                  {open && (
                    <div className="ml-4 border-l-2 border-indigo-100 pl-2">
                      {rows.length === 0 ? (
                        <p className="py-1.5 px-3 text-xs text-amber-800">
                          The introduction cites Appendix {a.label}, but no file of Appendix {a.label} is in the library. Upload it with a name that starts with “APPENDIX {a.label}”.
                        </p>
                      ) : rows.map((it) => renderEvidenceItem(it, { inFolder: true }))}
                    </div>
                  )}
                </div>
              );
            })}
            {loose.length > 0 && introAps.length > 0 && (
              <p className="mt-1 px-3 text-[11px] font-medium uppercase tracking-wide text-gray-500">Other files filed under the introduction</p>
            )}
            {loose.map((it) => renderEvidenceItem(it))}
          </div>
        )}
      </div>
    );
  };

  // Bulk-imported files that haven't been assigned a standard yet (standardCode
  // unset). They ARE in the library (stored) but need routing — show them in
  // their own section so a dropped file is visible immediately; approving it in
  // the Review rail moves it under its standard.
  const renderUnassignedAccordion = () => {
    const unassignedFiles = sortByLibraryOrder(Object.values(evidenceByStandard['unassigned'] || {}).flat(), evidenceOrderFields);
    const byFolder = unassignedFiles.filter((f) => !!insightById.get(f._id)?.appendixSuggestion && !insightById.get(f._id)?.duplicateOf?.standardCode).length;
    // Unfiled exact copies of a file that IS filed — deleted in one step.
    const dupCopies = safeDuplicateCount;
    if (unassignedFiles.length === 0) return null;
    const isExpanded = expandedStandards.has('unassigned');
    // Files the AI recommended a Standard (+ specification) for — "Use Recommended"
    // files every one of them there in one go (working material has no
    // recommendation, so it stays here).
    const recommended = unassignedFiles.filter(
      (f: Evidence) => f.metadata?.aiPlacement?.kind === 'evidence' && !!f.metadata?.aiPlacement?.standardCode
    );
    const useRecommended = () => {
      const n = recommended.length;
      if (!n) return;
      if (!window.confirm(`Move ${n} file${n === 1 ? '' : 's'} to the Standard and specification the AI recommends for each?\n\nYou can still change any of them afterwards with “Assign to Standard”.`)) return;
      acceptAiMutation.mutate(
        { all: true },
        { onSuccess: (d) => setUseRecStatus(`Moved ${d?.accepted ?? 0} file${d?.accepted === 1 ? '' : 's'} to their recommended Standards.`) }
      );
    };
    return (
      <div key="unassigned" className="border border-amber-200 rounded-lg overflow-hidden" data-testid="file-library-unassigned">
        <div className="flex items-center bg-amber-50/40">
        <button
          onClick={() => toggleStandard('unassigned')}
          className="flex-1 min-w-0 flex items-center gap-3 px-4 py-3 text-left hover:bg-amber-50 transition-colors whitespace-nowrap"
        >
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-amber-600 flex-shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-amber-600 flex-shrink-0" />
          )}
          <span className="text-sm font-semibold text-amber-800 flex-shrink-0">Unassigned</span>
          <span className="text-sm text-amber-700/80 truncate flex-1">
            {readOnly
              ? 'Files the program has not filed under a Standard yet'
              : 'Imported files awaiting a Standard — use “Assign to Standard” on each'}
          </span>
        </button>
          {useRecStatus && (
            <span className="flex-shrink-0 px-2 text-xs text-emerald-700" data-testid="use-recommended-status">{useRecStatus}</span>
          )}
          {!readOnly && (
            <button
              type="button"
              onClick={useRecommended}
              disabled={acceptAiMutation.isPending || recommended.length === 0}
              data-testid="use-recommended"
              title="Move every unassigned file to the Standard and specification the AI recommends for it"
              className="flex-shrink-0 mr-2 flex items-center gap-1 rounded border border-purple-300 bg-white px-2.5 py-1 text-xs font-medium text-purple-800 hover:bg-purple-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {acceptAiMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              Use Recommended ({recommended.length})
            </button>
          )}
          <span className="flex-shrink-0 mr-4 text-xs px-2 py-0.5 bg-amber-100 text-amber-800 rounded-full whitespace-nowrap">
            {unassignedFiles.length} file{unassignedFiles.length !== 1 ? 's' : ''}
          </span>
        </div>
        {isExpanded && (
          <div className="px-4 pb-4 pt-3 border-t border-amber-100">
            {!readOnly && (() => {
              const confident = unassignedFiles.filter((f: Evidence) => f.metadata?.aiPlacement?.kind === 'evidence' && f.metadata?.aiPlacement?.standardCode && (f.metadata?.aiPlacement?.confidence ?? 0) >= 0.75).length;
              const unread = unassignedFiles.filter((f: Evidence) => !f.metadata?.aiPlacement).length;
              return (
                <div className="mb-3 flex flex-wrap items-center gap-2 text-xs" data-testid="ai-place-bar">
                  <button
                    onClick={() => void runAiPlacement()}
                    disabled={aiPlacing || unread === 0}
                    data-testid="ai-place-run"
                    className="flex items-center gap-1 rounded border border-purple-300 bg-purple-50 px-2 py-1 font-medium text-purple-800 hover:bg-purple-100 disabled:opacity-50"
                    title="The AI reads each file and the parts of your self-study that mention it, then suggests the specification it supports"
                  >
                    {aiPlacing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                    {unread ? `Suggest placements with AI (${unread})` : 'All files have an AI suggestion'}
                  </button>
                  <button
                    onClick={() => acceptAiMutation.mutate({ minConfidence: 0.75 })}
                    disabled={acceptAiMutation.isPending || confident === 0}
                    data-testid="ai-accept-confident"
                    className="rounded border border-emerald-300 bg-emerald-50 px-2 py-1 font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
                  >
                    Accept all suggestions at 75% or higher ({confident})
                  </button>
                  <button
                    onClick={() => { setAppendixStatus(''); routeByFolderMutation.mutate(); }}
                    disabled={routeByFolderMutation.isPending || byFolder === 0}
                    data-testid="route-by-appendix-folder"
                    title="File every file whose name or folder names an appendix (e.g. “APPENDIX XVI …”) under that appendix — linked to every answer that cites it"
                    className="flex items-center gap-1 rounded border border-indigo-300 bg-indigo-50 px-2 py-1 font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                  >
                    {routeByFolderMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BookMarked className="w-3.5 h-3.5" />}
                    File by appendix folder ({byFolder})
                  </button>
                  {dupCopies > 0 && (
                    <button
                      onClick={() => {
                        if (window.confirm(`Delete ${dupCopies} duplicate cop${dupCopies === 1 ? 'y' : 'ies'}?\n\nEach one is the same file (same name and size) as a copy that is already filed under the same answer — that copy stays, so no answer loses a file.`)) deleteDuplicatesMutation.mutate();
                      }}
                      disabled={deleteDuplicatesMutation.isPending}
                      data-testid="delete-duplicate-copies"
                      title="Each of these files is the same file as a copy already filed under a Standard"
                      className="flex items-center gap-1 rounded border border-rose-300 bg-rose-50 px-2 py-1 font-medium text-rose-800 hover:bg-rose-100 disabled:opacity-50"
                    >
                      {deleteDuplicatesMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Copy className="w-3.5 h-3.5" />}
                      Delete {dupCopies} duplicate cop{dupCopies === 1 ? 'y' : 'ies'}
                    </button>
                  )}
                  {appendixStatus && <span className="text-indigo-800" data-testid="route-by-appendix-status">{appendixStatus}</span>}
                  {aiPlaceStatus && <span className="text-gray-600" data-testid="ai-place-status">{aiPlaceStatus}</span>}
                </div>
              );
            })()}
            {unassignedFiles.map((it) => renderEvidenceItem(it))}
          </div>
        )}
      </div>
    );
  };

  // Files kept in the library but excluded from the self-study (a curriculum
  // matrix — see EXCLUDED_MATRIX_TAG). No Assign / AI actions; download,
  // preview and delete only.
  const renderExcludedAccordion = () => {
    if (assignmentFilter === 'unassigned' || excludedItems.length === 0) return null;
    const isExpanded = expandedStandards.has('excluded');
    return (
      <div key="excluded" className="border border-gray-200 rounded-lg overflow-hidden" data-testid="file-library-excluded">
        <button
          onClick={() => toggleStandard('excluded')}
          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors whitespace-nowrap"
        >
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-gray-500 flex-shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-gray-500 flex-shrink-0" />
          )}
          <span className="text-sm font-semibold text-gray-700 flex-shrink-0">Not part of the self-study</span>
          <span className="text-sm text-gray-500 truncate flex-1">
            Kept in the library only — not reviewed or assigned to a Standard
          </span>
          <span className="flex-shrink-0 text-xs px-2 py-0.5 bg-gray-100 text-gray-600 rounded-full whitespace-nowrap">
            {excludedItems.length} file{excludedItems.length !== 1 ? 's' : ''}
          </span>
        </button>
        {isExpanded && (
          <div className="px-4 pb-4 pt-3 border-t border-gray-100">
            {excludedItems.map((it) => renderEvidenceItem(it))}
          </div>
        )}
      </div>
    );
  };

  // Auto-generated Reader Report files (PDF / Word) — download and preview
  // only; listed apart so they are never mistaken for unassigned uploads.
  const renderReaderReportAccordion = () => {
    if (assignmentFilter === 'unassigned' || readerReportItems.length === 0) return null;
    const isExpanded = expandedStandards.has('reader-report');
    return (
      <div key="reader-report" className="border border-gray-200 rounded-lg overflow-hidden" data-testid="file-library-reader-reports">
        <button
          onClick={() => toggleStandard('reader-report')}
          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition-colors whitespace-nowrap"
        >
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-gray-500 flex-shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-gray-500 flex-shrink-0" />
          )}
          <span className="text-sm font-semibold text-gray-700 flex-shrink-0">Generated reader reports</span>
          <span className="text-sm text-gray-500 truncate flex-1">Created by the portal — not files to assign</span>
          <span className="flex-shrink-0 text-xs px-2 py-0.5 bg-gray-100 text-gray-600 rounded-full whitespace-nowrap">
            {readerReportItems.length} file{readerReportItems.length !== 1 ? 's' : ''}
          </span>
        </button>
        {isExpanded && <div className="px-4 pb-4 pt-3 border-t border-gray-100">{readerReportItems.map((it) => renderEvidenceItem(it))}</div>}
      </div>
    );
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header bar with upload buttons */}
      <div className="flex items-center justify-between px-4 py-3 bg-white border-b border-gray-200 flex-shrink-0">
        <div className="flex items-center gap-3 whitespace-nowrap">
          <FolderOpen className="w-5 h-5 text-teal-600 flex-shrink-0" />
          <h2 className="text-lg font-semibold text-gray-800">
            Supporting File Library
          </h2>
          <span className="text-sm text-gray-500">
            ({allEvidence.length} file{allEvidence.length !== 1 ? 's' : ''})
          </span>
        </div>
        <div className="flex items-center gap-2 whitespace-nowrap">
          <button
            onClick={() => void downloadFileList()}
            disabled={listDownloading}
            data-testid="download-file-list"
            title="A spreadsheet of every file: its appendix, folder, where it is filed, and which answers cite its appendix — plus any cited appendix with no file"
            className="flex items-center gap-2 px-3 py-2 text-sm bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors whitespace-nowrap disabled:opacity-50"
          >
            {listDownloading ? <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" /> : <Download className="w-4 h-4 flex-shrink-0" />}
            Download file list
          </button>
          {!readOnly && safeDuplicateCount > 0 && (
            <button
              onClick={() => {
                if (window.confirm(`Delete ${safeDuplicateCount} duplicate cop${safeDuplicateCount === 1 ? 'y' : 'ies'}?\n\nEach one is the same file (same name and size) as another copy filed under the SAME answer, or is not filed at all. That other copy stays, so no answer loses a file.\n\nCopies filed under a different answer are NOT deleted.`)) deleteDuplicatesMutation.mutate();
              }}
              disabled={deleteDuplicatesMutation.isPending}
              data-testid="toolbar-delete-duplicate-copies"
              title="Remove second copies of the same file under the same answer — every answer keeps its file"
              className="flex items-center gap-2 px-3 py-2 text-sm bg-rose-50 border border-rose-300 text-rose-800 rounded-lg hover:bg-rose-100 transition-colors whitespace-nowrap disabled:opacity-50"
            >
              {deleteDuplicatesMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" /> : <Copy className="w-4 h-4 flex-shrink-0" />}
              Delete {safeDuplicateCount} duplicate cop{safeDuplicateCount === 1 ? 'y' : 'ies'}
            </button>
          )}
        {!readOnly && (
          <div className="flex items-center gap-2 whitespace-nowrap">
            <button
              onClick={() => {
                setShowUrlForm(false);
                setShowUploadForm(!showUploadForm);
              }}
              className="flex items-center gap-2 px-3 py-2 text-sm bg-teal-600 text-white rounded-lg hover:bg-teal-700 transition-colors whitespace-nowrap"
            >
              <Upload className="w-4 h-4 flex-shrink-0" />
              Upload File
            </button>
            <FolderCheck
              submissionId={submissionId}
              onUploaded={() => queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] })}
            />
            <button
              onClick={() => {
                setShowUploadForm(false);
                setShowUrlForm(!showUrlForm);
              }}
              className="flex items-center gap-2 px-3 py-2 text-sm bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors whitespace-nowrap"
            >
              <Link2 className="w-4 h-4 flex-shrink-0" />
              Add URL
            </button>
          </div>
        )}
        </div>
      </div>

      {/* Upload Form */}
      {showUploadForm && (
        <div className="px-4 py-4 bg-teal-50 border-b border-teal-200 flex-shrink-0">
          <div className="max-w-2xl">
            <h3 className="text-sm font-semibold text-teal-800 mb-3">
              Upload Supporting File
            </h3>

            {/* File selection */}
            <div className="mb-3">
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.jpg,.jpeg,.png,.gif"
                onChange={handleFileSelect}
              />
              {stagedFile ? (
                <div className="flex items-center gap-2 p-2 bg-white rounded border border-teal-200">
                  <FileText className="w-4 h-4 text-teal-600" />
                  <span className="text-sm text-teal-800 truncate flex-1">
                    {stagedFile.name}
                  </span>
                  <span className="text-xs text-teal-600">
                    ({formatFileSize(stagedFile.size)})
                  </span>
                  <button
                    onClick={() => {
                      setStagedFile(null);
                      if (fileInputRef.current) fileInputRef.current.value = '';
                    }}
                    className="p-1 text-gray-400 hover:text-red-500"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full p-4 border-2 border-dashed border-teal-300 rounded-lg text-center hover:border-teal-400 hover:bg-teal-50/50 transition-colors"
                >
                  <Plus className="w-5 h-5 text-teal-500 mx-auto mb-1" />
                  <span className="text-sm text-teal-700">
                    Click to select a file
                  </span>
                  <span className="block text-xs text-teal-500 mt-0.5">
                    PDF, Word, PowerPoint, Excel, or images
                  </span>
                </button>
              )}
            </div>

            {/* Standard & Spec selection */}
            <div className="grid grid-cols-2 gap-3 mb-3">
              <div>
                <label className="block text-xs font-medium text-teal-700 mb-1">
                  Standard *
                </label>
                <select
                  value={uploadStandard}
                  onChange={(e) => {
                    setUploadStandard(e.target.value);
                    setUploadSpec('');
                  }}
                  className="w-full px-2 py-1.5 text-sm border border-teal-300 rounded focus:ring-1 focus:ring-teal-500 focus:border-teal-500 bg-white"
                >
                  <option value="">Select standard...</option>
                  {standards?.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.code} - {s.title}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-teal-700 mb-1">
                  Sub-standard *
                </label>
                <select
                  value={uploadSpec}
                  onChange={(e) => setUploadSpec(e.target.value)}
                  disabled={!uploadStandard}
                  className="w-full px-2 py-1.5 text-sm border border-teal-300 rounded focus:ring-1 focus:ring-teal-500 focus:border-teal-500 bg-white disabled:opacity-50"
                >
                  <option value="">Select sub-standard...</option>
                  {specsForStandard.map((spec) => (
                    <option key={spec.code} value={spec.code}>
                      {uploadStandard}.{spec.code} - {spec.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Description */}
            <div className="mb-3">
              <label className="block text-xs font-medium text-teal-700 mb-1">
                Description (optional)
              </label>
              <input
                type="text"
                value={uploadDescription}
                onChange={(e) => setUploadDescription(e.target.value)}
                placeholder="Brief description of this file"
                className="w-full px-2 py-1.5 text-sm border border-teal-300 rounded focus:ring-1 focus:ring-teal-500 focus:border-teal-500"
              />
            </div>

            {/* Version vs Replace */}
            <div className="mb-4">
              <label className="block text-xs font-medium text-teal-700 mb-2">
                If a file with the same name exists:
              </label>
              <div className="flex gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="uploadMode"
                    value="version"
                    checked={uploadMode === 'version'}
                    onChange={() => setUploadMode('version')}
                    className="text-teal-600 focus:ring-teal-500"
                  />
                  <History className="w-4 h-4 text-teal-600" />
                  <span className="text-sm text-gray-700">
                    Keep as new version
                  </span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="uploadMode"
                    value="replace"
                    checked={uploadMode === 'replace'}
                    onChange={() => setUploadMode('replace')}
                    className="text-teal-600 focus:ring-teal-500"
                  />
                  <Replace className="w-4 h-4 text-orange-500" />
                  <span className="text-sm text-gray-700">
                    Replace existing file
                  </span>
                </label>
              </div>
            </div>

            {/* Error message */}
            {uploadError && (
              <div className="mb-3 p-2 text-xs text-red-600 bg-red-50 border border-red-200 rounded">
                {uploadError}
              </div>
            )}

            {/* Actions */}
            <div className="flex items-center gap-2">
              <button
                onClick={handleUpload}
                disabled={
                  !stagedFile ||
                  !uploadStandard ||
                  !uploadSpec ||
                  uploadMutation.isPending
                }
                className="flex items-center gap-2 px-4 py-2 text-sm bg-teal-600 text-white rounded-lg hover:bg-teal-700 disabled:opacity-50 transition-colors"
              >
                {uploadMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4" />
                )}
                Upload
              </button>
              <button
                onClick={resetUploadForm}
                disabled={uploadMutation.isPending}
                className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* URL Form */}
      {showUrlForm && (
        <div className="px-4 py-4 bg-blue-50 border-b border-blue-200 flex-shrink-0">
          <div className="max-w-2xl">
            <h3 className="text-sm font-semibold text-blue-800 mb-3">
              Add URL Evidence
            </h3>
            <form onSubmit={handleAddUrl}>
              <div className="grid grid-cols-2 gap-3 mb-3">
                <div>
                  <label className="block text-xs font-medium text-blue-700 mb-1">
                    URL *
                  </label>
                  <input
                    type="url"
                    required
                    value={urlForm.url}
                    onChange={(e) =>
                      setUrlForm((f) => ({ ...f, url: e.target.value }))
                    }
                    placeholder="https://example.com/document"
                    className="w-full px-2 py-1.5 text-sm border border-blue-300 rounded focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-blue-700 mb-1">
                    Title *
                  </label>
                  <input
                    type="text"
                    required
                    value={urlForm.title}
                    onChange={(e) =>
                      setUrlForm((f) => ({ ...f, title: e.target.value }))
                    }
                    placeholder="Document title"
                    className="w-full px-2 py-1.5 text-sm border border-blue-300 rounded focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 mb-3">
                <div>
                  <label className="block text-xs font-medium text-blue-700 mb-1">
                    Standard *
                  </label>
                  <select
                    value={urlStandard}
                    onChange={(e) => {
                      setUrlStandard(e.target.value);
                      setUrlSpec('');
                    }}
                    className="w-full px-2 py-1.5 text-sm border border-blue-300 rounded focus:ring-1 focus:ring-blue-500 focus:border-blue-500 bg-white"
                  >
                    <option value="">Select standard...</option>
                    {standards?.map((s) => (
                      <option key={s.code} value={s.code}>
                        {s.code} - {s.title}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-blue-700 mb-1">
                    Sub-standard *
                  </label>
                  <select
                    value={urlSpec}
                    onChange={(e) => setUrlSpec(e.target.value)}
                    disabled={!urlStandard}
                    className="w-full px-2 py-1.5 text-sm border border-blue-300 rounded focus:ring-1 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:opacity-50"
                  >
                    <option value="">Select sub-standard...</option>
                    {urlSpecsForStandard.map((spec) => (
                      <option key={spec.code} value={spec.code}>
                        {urlStandard}.{spec.code} - {spec.title}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="mb-3">
                <label className="block text-xs font-medium text-blue-700 mb-1">
                  Description (optional)
                </label>
                <input
                  type="text"
                  value={urlForm.description}
                  onChange={(e) =>
                    setUrlForm((f) => ({ ...f, description: e.target.value }))
                  }
                  placeholder="Brief description"
                  className="w-full px-2 py-1.5 text-sm border border-blue-300 rounded focus:ring-1 focus:ring-blue-500 focus:border-blue-500"
                />
              </div>

              {uploadError && (
                <div className="mb-3 p-2 text-xs text-red-600 bg-red-50 border border-red-200 rounded">
                  {uploadError}
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={
                    !urlForm.url ||
                    !urlForm.title ||
                    !urlStandard ||
                    !urlSpec ||
                    addUrlMutation.isPending
                  }
                  className="flex items-center gap-2 px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
                >
                  {addUrlMutation.isPending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Link2 className="w-4 h-4" />
                  )}
                  Add URL
                </button>
                <button
                  type="button"
                  onClick={resetUrlForm}
                  disabled={addUrlMutation.isPending}
                  className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Expand/Collapse controls + CR-074 assignment filter chips */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-gray-100 flex-shrink-0">
        <button
          onClick={expandAll}
          className="text-xs text-teal-600 hover:text-teal-800 hover:underline"
        >
          Expand All
        </button>
        <span className="text-gray-300">|</span>
        <button
          onClick={collapseAll}
          className="text-xs text-teal-600 hover:text-teal-800 hover:underline"
        >
          Collapse All
        </button>

        {/* Show all / Unassigned-only. The unassigned chip carries the count so
            the PC can see at a glance whether any files still block submit. */}
        <div className="ml-auto flex items-center gap-1" data-testid="file-library-filter">
          <button
            type="button"
            data-testid="file-filter-all"
            onClick={() => setAssignmentFilter('all')}
            className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
              assignmentFilter === 'all'
                ? 'bg-teal-100 text-teal-800'
                : 'text-gray-500 hover:bg-gray-100'
            }`}
          >
            All files
          </button>
          <button
            type="button"
            data-testid="file-filter-unassigned"
            onClick={() => setAssignmentFilter('unassigned')}
            className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
              assignmentFilter === 'unassigned'
                ? 'bg-amber-200 text-amber-900'
                : unassignedCount > 0
                  ? 'bg-amber-50 text-amber-800 hover:bg-amber-100'
                  : 'text-gray-400 hover:bg-gray-100'
            }`}
          >
            Unassigned
            <span
              className={`rounded-full px-1.5 text-[10px] ${
                unassignedCount > 0 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-500'
              }`}
            >
              {unassignedCount}
            </span>
          </button>
        </div>
      </div>

      {/* CR-074 — bulk "assign all unassigned" so the PC can clear the whole
          blocking set at once (there was previously only per-file assign +
          "un-approve all", with no matching bulk approve). */}
      {!readOnly && assignmentFilter === 'unassigned' && unassignedCount > 0 && (
        <div
          data-testid="bulk-assign-unassigned"
          className="flex flex-wrap items-center gap-2 border-b border-amber-100 bg-amber-50/60 px-4 py-2 text-sm"
        >
          <span className="font-medium text-amber-900">
            Assign all {unassignedCount} unassigned file{unassignedCount === 1 ? '' : 's'} to:
          </span>
          <select
            data-testid="bulk-assign-standard"
            value={bulkAssignStd}
            onChange={(e) => { setBulkAssignStd(e.target.value); setBulkAssignSpec(''); }}
            className="rounded border border-amber-300 bg-white px-2 py-1 text-sm"
          >
            <option value="">Choose…</option>
            <option value="introduction">Introduction (program intro)</option>
            {(standards || []).map((s) => (
              <option key={s.code} value={s.code}>Standard {s.code} — {s.title}</option>
            ))}
          </select>
          <select
            data-testid="bulk-assign-spec"
            value={bulkAssignSpec}
            onChange={(e) => setBulkAssignSpec(e.target.value)}
            disabled={!bulkAssignStd || bulkAssignStd === 'introduction'}
            className="rounded border border-amber-300 bg-white px-2 py-1 text-sm disabled:bg-gray-50 disabled:text-gray-400"
          >
            <option value="">Whole standard</option>
            {(standards || []).find((s) => s.code === bulkAssignStd)?.specifications.map((sp) => (
              <option key={sp.code} value={sp.code}>{bulkAssignStd}.{sp.code}</option>
            ))}
          </select>
          <button
            type="button"
            data-testid="bulk-assign-apply"
            onClick={() => bulkAssignMutation.mutate()}
            disabled={!bulkAssignStd || bulkAssignMutation.isPending}
            className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-3 py-1 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {bulkAssignMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Assign all
          </button>
        </div>
      )}

      {/* Accordion list */}
      <div className="flex-1 overflow-y-auto p-4">
        {libNotice && (
          <div
            role="status"
            data-testid="library-notice"
            className={`mb-3 flex items-start gap-2 rounded border px-3 py-2 text-sm ${libNotice.kind === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-red-200 bg-red-50 text-red-800'}`}
          >
            <span className="min-w-0 flex-1 break-words">{libNotice.text}</span>
            <button onClick={() => setLibNotice(null)} aria-label="Dismiss" className="flex-shrink-0 opacity-70 hover:opacity-100">
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-teal-500" />
            <span className="ml-2 text-gray-500">Loading files...</span>
          </div>
        ) : (
          <div className="space-y-2">
            {/* Unassigned — bulk-imported files awaiting a standard */}
            {renderUnassignedAccordion()}
            {/* Introduction — files referenced in the program introduction */}
            {renderIntroductionAccordion()}
            {/* Kept in the library but excluded from the self-study */}
            {renderExcludedAccordion()}
            {renderReaderReportAccordion()}
            {/* Part I */}
            <div className="mb-4">
              <h3 className="text-xs font-bold uppercase text-gray-400 tracking-wider mb-2 px-1">
                Part I: General Standards (1-10)
              </h3>
              <div className="space-y-2">
                {partI.map(renderStandardAccordion)}
              </div>
            </div>

            {/* Part II */}
            <div>
              <h3 className="text-xs font-bold uppercase text-gray-400 tracking-wider mb-2 px-1">
                Part II: Curriculum Standards (11-21)
              </h3>
              <div className="space-y-2">
                {partII.map(renderStandardAccordion)}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Delete warning: the file is used in other places (Kennesaw, 2026-12-09). */}
      {deleteAsk && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="delete-warning-title" data-testid="delete-warning">
          <div className="w-full max-w-lg rounded-lg bg-white shadow-xl">
            <div className="flex items-start gap-3 border-b border-amber-200 bg-amber-50 px-5 py-4 rounded-t-lg">
              <AlertTriangle className="mt-0.5 h-5 w-5 flex-shrink-0 text-amber-600" />
              <div className="min-w-0">
                <h2 id="delete-warning-title" className="text-base font-semibold text-gray-900">This file is used in other places</h2>
                <p className="mt-0.5 text-sm text-gray-700 break-words">“{deleteAsk.title}”</p>
              </div>
            </div>
            <div className="space-y-3 px-5 py-4 text-sm text-gray-800">
              <ul className="space-y-1" data-testid="delete-warning-usage">
                {deleteAsk.usage.filedUnder && (
                  <li><span className="font-medium">Filed under:</span> {placeLabel(deleteAsk.usage.filedUnder)}</li>
                )}
                {deleteAsk.usage.linkedTo.length > 0 && (
                  <li><span className="font-medium">Also shows under:</span> {deleteAsk.usage.linkedTo.map(placeLabel).join(', ')}</li>
                )}
                {deleteAsk.usage.linkedFiles.length > 0 && (
                  <li><span className="font-medium">Files linked to it:</span> {deleteAsk.usage.linkedFiles.join(', ')}</li>
                )}
              </ul>
              {(() => {
                const twin = insightById.get(deleteAsk.id)?.duplicateOf;
                return twin ? (
                  <p className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-900" data-testid="delete-warning-twin">
                    An identical copy stays in the library: <span className="font-semibold">“{twin.name}”</span>
                    {twin.standardCode ? `, filed under ${specLabel(twin.standardCode, twin.specCode)}` : ''}.
                  </p>
                ) : null;
              })()}
              <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-red-800">
                <span className="font-semibold">Deleting the file removes it from ALL of these places.</span>
                {deleteAsk.usage.linkedFiles.length > 0 && ' The files linked to it lose their appendix file.'}
              </p>
              {deleteAsk.usage.linkedTo.length > 0 && (
                <p>
                  To take it away from answers where it doesn’t belong, <span className="font-semibold">remove the link instead</span>. The file stays in the library.
                </p>
              )}
              {deleteAsk.usage.linkedTo.length > 0 && deleteAsk.usage.filedUnder && (
                <button
                  onClick={() => unlinkMutation.mutate({ evidenceId: deleteAsk.id, spec: '*others', title: deleteAsk.title })}
                  disabled={unlinkMutation.isPending}
                  data-testid="delete-warning-unlink-others"
                  className="w-full rounded border border-sky-300 bg-sky-50 px-3 py-2 text-left text-sm font-medium text-sky-900 hover:bg-sky-100 disabled:opacity-50"
                >
                  Remove the links only. Keep the file under {placeLabel(deleteAsk.usage.filedUnder)}.
                </button>
              )}
              <label className="flex items-start gap-2 pt-1 text-sm text-gray-800">
                <input
                  type="checkbox"
                  checked={deleteAck}
                  onChange={(e) => setDeleteAck(e.target.checked)}
                  data-testid="delete-warning-ack"
                  className="mt-0.5"
                />
                I understand: delete this file from every place listed above.
              </label>
            </div>
            <div className="flex justify-end gap-2 border-t border-gray-100 px-5 py-3">
              <button
                onClick={() => { setDeleteAsk(null); setDeleteAck(false); }}
                data-testid="delete-warning-cancel"
                className="rounded border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={() => deleteMutation.mutate({ id: deleteAsk.id, title: deleteAsk.title, confirmInUse: true })}
                disabled={!deleteAck || deleteMutation.isPending}
                data-testid="delete-warning-delete"
                className="rounded bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Delete the file everywhere
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Preview Modal */}
      {previewEvidence && (
        <FilePreviewModal
          submissionId={submissionId}
          evidenceId={previewEvidence._id}
          fileName={previewEvidence.file?.originalName || 'File'}
          mimeType={previewEvidence.file?.mimeType}
          fileSize={previewEvidence.file?.size}
          onClose={() => setPreviewEvidence(null)}
          onDescriptionUpdated={() => {
            queryClient.invalidateQueries({ queryKey: ['evidence', submissionId] });
          }}
        />
      )}
    </div>
  );
}

export default FileLibrary;
