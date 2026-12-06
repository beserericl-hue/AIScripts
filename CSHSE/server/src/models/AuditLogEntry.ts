import mongoose, { Schema, Document } from 'mongoose';

export type AuditAction =
  | 'submission.submit_standard'
  | 'submission.revert_standard'
  | 'submission.final_submit'
  | 'submission.final_submit_override'  // CR-008 / S10.3 — PC forced submit past unresolved preflight errors (reason mandatory)
  | 'submission.unlock'
  | 'submission.send_back'
  | 'submission.lock'
  | 'submission.reader_lock'
  | 'submission.reader_unlock'
  | 'submission.sent_back_cleared'  // CR-006 S2A.1 — PC re-submits after send-back
  | 'submission.spec_marked_na'    // CR-050 — PC marks spec not applicable
  | 'submission.spec_na_cleared'   // CR-050 — PC restores spec from N/A
  | 'reader.assigned'
  | 'reader.removed'
  | 'reader.assignment_change_requested'  // CR-022 / S13c — lead reader asks an admin to change a locked assignment
  | 'comment.relayed'
  | 'comment.unrelayed'
  | 'compilation.final_set'        // CR-009 / S5.1 — lead reader sets the Final mark (Compliant / Non-compliant) per spec
  | 'compilation.final_cleared'    // CR-009 / S5.1 — lead reader clears a Final mark
  | 'compilation.finalized'        // CR-056 — lead reader sends the review to the board (→ review_complete)
  | 'checklist.item_verified'      // CR-012 / S6.1 — visit team verifies a partial-compliance item
  | 'checklist.item_unverified'    // CR-012 / S6.1 — visit team un-verifies
  | 'itinerary.updated'            // CR-013 / S6.2 — agenda replaced (lead/PC co-edit)
  | 'board.decision_recorded'      // CR-053 / S7.1 — board accept/table/deny/suspend/revoke
  | 'submission.reaccreditation_spun_up' // CR-053 / S12.1 — auto-created next-cycle reaccreditation self-study
  | 'jv.created'                   // CR-019 / S8.1 — joint venture created
  | 'jv.updated'                   // CR-019 / S8.1 — joint venture name/description edited
  | 'jv.member_added'              // CR-019 / S8.1 — institution added to a JV
  | 'jv.member_removed'            // CR-019 / S8.1 — institution removed from a JV
  | 'jv.archived'                  // CR-019 / S8.1 — JV archived (manual or auto on <2 members)
  | 'account.locked'
  | 'account.unlocked'
  | 'auth.impersonation_start'      // CR-058 — superuser began impersonating a role / specific user
  | 'auth.impersonation_stop'      // CR-058 — superuser ended an impersonation session
  | 'review.approved'              // Approval history — a Review item was approved
  | 'review.unapproved'            // … an approval was taken back
  | 'review.discarded'             // … an item was set aside (incl. Finish review)
  | 'review.undiscarded';          // … a set-aside item was restored

export type AuditTargetType =
  | 'submission'
  | 'standard'
  | 'reader'
  | 'comment'
  | 'user'
  | 'review_item';

// CR-058 — when an action is taken by a superuser while impersonating, this
// block records who *really* did it. Absent on ordinary (non-impersonated)
// entries. `actorId`/`actorName`/`actorRole` on the parent entry continue to
// reflect the *effective* identity (e.g. the impersonated user/role), so
// existing dashboards read unchanged; the truth lives here.
export interface IAuditImpersonation {
  actualUserId: mongoose.Types.ObjectId;
  actualName: string;
  actualRole: string;
  impersonatedRole?: string;
  impersonatedUserId?: mongoose.Types.ObjectId;
  impersonatedUserName?: string;
}

export interface IAuditLogEntry extends Document {
  action: AuditAction;
  actorId: mongoose.Types.ObjectId;
  actorRole: string;
  actorName: string;
  targetType: AuditTargetType;
  targetId: string;
  submissionId?: mongoose.Types.ObjectId;
  payload?: Record<string, unknown>;
  reason?: string;
  impersonation?: IAuditImpersonation;
  timestamp: Date;
}

const AuditLogEntrySchema = new Schema<IAuditLogEntry>(
  {
    action: { type: String, required: true, index: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    actorRole: { type: String, required: true },
    actorName: { type: String, required: true },
    targetType: { type: String, required: true },
    targetId: { type: String, required: true, index: true },
    submissionId: { type: Schema.Types.ObjectId, ref: 'Submission', index: true },
    payload: { type: Schema.Types.Mixed },
    reason: { type: String },
    // CR-058 — true-actor record for actions taken while impersonating.
    impersonation: {
      type: new Schema<IAuditImpersonation>(
        {
          actualUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          actualName: { type: String, required: true },
          actualRole: { type: String, required: true },
          impersonatedRole: { type: String },
          impersonatedUserId: { type: Schema.Types.ObjectId, ref: 'User' },
          impersonatedUserName: { type: String }
        },
        { _id: false }
      ),
      required: false,
      default: undefined,
      index: true
    },
    timestamp: { type: Date, default: Date.now, index: true }
  },
  { capped: false }
);

// Indexed by user: "everything this person did, newest first", optionally for
// one self-study; and "the history of one item" (who approved / un-approved it).
AuditLogEntrySchema.index({ actorId: 1, timestamp: -1 });
AuditLogEntrySchema.index({ actorId: 1, submissionId: 1, timestamp: -1 });
AuditLogEntrySchema.index({ 'impersonation.actualUserId': 1, timestamp: -1 });
AuditLogEntrySchema.index({ submissionId: 1, targetId: 1, timestamp: -1 });
AuditLogEntrySchema.index({ submissionId: 1, action: 1, timestamp: -1 });

// Append-only enforcement — block updates + deletes at the model layer.
// Defence-in-depth: the controller should also never call these, but if
// some future code path tries to `.save()` an existing entry or .deleteOne(),
// we reject it here.
AuditLogEntrySchema.pre('save', function (next) {
  if (!this.isNew) {
    return next(new Error('AuditLogEntry is append-only — updates are not permitted'));
  }
  next();
});

AuditLogEntrySchema.pre('deleteOne', { document: true, query: false }, function (next) {
  next(new Error('AuditLogEntry is append-only — deletes are not permitted'));
});

AuditLogEntrySchema.pre('findOneAndUpdate', function (next) {
  next(new Error('AuditLogEntry is append-only — updates are not permitted'));
});

AuditLogEntrySchema.pre('findOneAndDelete', function (next) {
  next(new Error('AuditLogEntry is append-only — deletes are not permitted'));
});

AuditLogEntrySchema.pre('updateOne', function (next) {
  next(new Error('AuditLogEntry is append-only — updates are not permitted'));
});

export const AuditLogEntry = mongoose.model<IAuditLogEntry>(
  'AuditLogEntry',
  AuditLogEntrySchema
);
