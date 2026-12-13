export {
  captureConsole,
  createOtelSpanProcessor,
  defaultRecordMapper,
  fromWorkersTail,
} from "./adapters.js";
export type {
  ConsoleCapture,
  ConsoleCaptureOptions,
  LogRecord,
  OtelProcessorOptions,
  OtelReadableSpan,
  OtelSpanEvent,
  OtelSpanProcessor,
  RecordMapper,
  TraceTarget,
  WorkersTailItem,
  WorkersTailLog,
} from "./adapters.js";
export { autoVerifyConsole } from "./auto.js";
export type { AutoVerifyConsoleOptions } from "./auto.js";
export {
  createCoverageTracker,
  evaluateCoverage,
  extractTraceCoverage,
} from "./coverage.js";
export {
  createDriveDispatcher,
  stripActionQualifier,
  type DriveActionHandler,
  type DriveDispatchResult,
  type DriveResetContext,
  type DriveSpec,
} from "./drive.js";
export { formatConformanceFailure } from "./format.js";
export {
  checkTrace,
  getSpockTransport,
  registerSpockMatchers,
  registerSpockTransport,
  toConformTo,
} from "./matcher.js";
export {
  createTrace,
  isSpockSession,
  isTraceBuilder,
  normalizeTraceInput,
  toNdjson,
  validateTraceLine,
} from "./trace.js";
export type {
  ConformOptions,
  CoverageRequirement,
  CoverageResult,
  CoverageSnapshot,
  CoverageTracker,
  MatchedStep,
  MissingBinaryPolicy,
  SpockLocation,
  SpockSession,
  SpockTransport,
  Trace,
  TraceArgs,
  TraceCheckRequest,
  TraceCoverageSummary,
  TraceDifference,
  TraceInput,
  TraceLine,
  TraceMiss,
  TraceOutcome,
  TraceReport,
  TraceState,
  TraceStep,
  TraceWhy,
} from "./types.js";
