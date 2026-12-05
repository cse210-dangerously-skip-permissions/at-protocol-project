export const packageName = "@trustlab/demo";

export {
  askWatcher,
  auditWithWatchers,
  type StreamSubject,
  type WatchedAudit,
  type Watcher,
  type WatcherAnswer,
  type WatcherVerdict,
} from "./watchers.js";
export {
  auditLines,
  explainVerdict,
  shortCid,
  verdictLabel,
} from "./report.js";
export {
  FIRST_SALES,
  LATE_SALES,
  RESALES,
  type Ticket,
  TICKET_STREAM,
  ticketPayload,
} from "./tickets.js";
export {
  type CheckResult,
  type ExpectedVerdict,
  formatResults,
  LATE_WATCHER,
  matches,
  PREDICTIONS,
  type RestoreSteps,
  runRestoreDemo,
  walletLines,
} from "./restore.js";
