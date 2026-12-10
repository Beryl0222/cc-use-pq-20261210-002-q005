/**
 * Visitor desk facade: the dual-route scheduling planner plus the stateful
 * ledger and immutable reconciliation documents. The canonical entry point is
 * `calendar` in ./calendar.js (the `calendar` desk operation); this barrel
 * provides the task-domain names used by the visit workflow.
 */
export {
  calendar,
  planBatch as planVisits,
  readApplications as readVisitRequests,
} from "./calendar.js";
export type {
  Visit,
  RouteUse,
  RouteTrial,
  Assignment,
  CalendarPlan,
  GroupUsage,
  ConflictNote,
  DeclineCode,
  PriorArrangement,
} from "./calendar.js";
export {
  createLedger,
  parseLedger,
  readLedger,
  writeLedger,
  bookBatch,
  cancelCommitment,
  withdrawVisit,
  auditLedger,
} from "./ledger.js";
export type {
  Ledger,
  Commitment,
  CommitmentState,
  CancellationEvent,
  ReleaseAudit,
  BookResult,
} from "./ledger.js";
export {
  issueVisitReceipt,
  issueVisitBatch,
  openVisitEnvelope,
  verifyVisitReconciliation,
} from "./reconcile.js";
export type {
  VisitReceiptBody,
  VisitBatchBody,
  VisitEnvelope,
  VisitVerifyResult,
  BundleProof,
} from "./reconcile.js";
