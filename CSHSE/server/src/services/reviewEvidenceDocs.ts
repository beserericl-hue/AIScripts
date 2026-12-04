/**
 * Review rail cards for files the coordinator has since DELETED from the File
 * Library (Kennesaw 2026-12-04: "1 KENNESAW CAMPUS MAP" deleted Oct 20 still
 * showed on the rail, with 5 others). Derived on read — nothing is removed
 * from storage, so an undelete brings the card back.
 */
import mongoose from 'mongoose';
import { SupportingEvidence } from '../models/SupportingEvidence';

export async function withoutDeletedFileCards<T extends { fileId?: any }>(docs: T[] | null | undefined): Promise<T[]> {
  const list = Array.isArray(docs) ? docs : [];
  const ids = list
    .map((d) => String(d?.fileId || ''))
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!ids.length) return list;
  const deleted = new Set(
    (await SupportingEvidence.find({ _id: { $in: ids }, isDeleted: true }).select('_id').lean()).map((d: any) => String(d._id))
  );
  return deleted.size ? list.filter((d) => !deleted.has(String(d?.fileId || ''))) : list;
}
