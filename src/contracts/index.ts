export type { StopOutcome } from "./stop-outcome.ts";
export type {
  ConfigEdit,
  ConfigEditValue,
  EditReceipt,
  EditRefusalReason,
  EditRefused,
  EditWritten,
} from "./config-edit.ts";
export { CLOSED_EDIT_BLOCKS } from "./config-edit.ts";
export {
  ALERT_CONDITIONS,
  ALERT_CONTAINER_AFTER_MS,
  ALERT_DARK_AFTER_MS,
  ALERT_SCHEMA,
  type AlertBody,
  type AlertCondition,
  type AlertEdge,
  type AlertMessage,
  type AlertState,
  type AlertTestMessage,
  type ConnectionAlertFacts,
  type ContainerAlertFacts,
  type DeploymentAlertFacts,
  type DoctorVerdict,
  type LastAlert,
  type NotifiedAlert,
  type NotifiedAlerts,
  type PipelineAlertFacts,
  type RelayAlertFacts,
  type ReportAlertFacts,
} from "./alerts.ts";
export type { ContainerOutage, ContainerReason } from "./container-outage.ts";
export type { CredentialArm } from "./credential-arm.ts";
export type {
  CheckState,
  DoctorAttempt,
  DoctorCheck,
  DoctorFailure,
  DoctorReport,
  DoctorSection,
  DoctorTrigger,
  MissingDeclaredEnvKey,
  TenantDoctorRow,
} from "./doctor.ts";
export type { PipelineSource, PipelineState, WedgedVerdict } from "./pipeline-state.ts";
export type { CurrentUnit, StatusSnapshot, UnitRef } from "./status-snapshot.ts";
export type { HistoryCost, HistorySummary, HistoryTokens, HistoryWindow } from "./unit-record.ts";
export type {
  CellSpend,
  SpendCrossing,
  SpendField,
  SpendHold,
  SpendLimitFigure,
  SpendLimitLevel,
  SpendLimits,
  SpendMeasure,
  SpendScope,
  SpendWindow,
} from "./spend.ts";
export {
  DEPLOYMENT_SCHEMA,
  type BootstrapperReport,
  type CellPaused,
  type ConfigReport,
  type ConfigSource,
  type ChildExit,
  type ChildLiveness,
  type ChildState,
  type CrashLoopRecord,
  type DeploymentArm,
  type DeploymentIdentity,
  type HostPlatform,
  type DeploymentReport,
  type EditLedgerEntry,
  type FleetCell,
  type FleetReport,
  type ReconcileState,
  type SlotReport,
  type TelemetryReport,
  type TenantFacts,
  type WakeSource,
} from "./deployment.ts";
export { EFFECTIVE_CONFIG_VERSION } from "./effective-config.ts";
export type {
  ConfigWarning,
  EffectiveFields,
  EffectiveLeaf,
  EffectiveNode,
  EnvLocation,
  EnvPresence,
  SettingReader,
  SettingSource,
  ShadowedValue,
  TenantEffectiveConfig,
} from "./effective-config.ts";
export type {
  SecretListing,
  SecretOutcome,
  SecretReceiptDetail,
  SecretSource,
  SecretsSection,
  TenantSecrets,
} from "./secrets.ts";
export type { HostVerb, OutcomeOf, VerbOutcome } from "./host-verb.ts";
export type { VerbIo } from "./verb-io.ts";
export type {
  InitOutcome,
  InitProfile,
  InitReport,
  InitScaffoldOutcome,
  InitTenantOutcome,
} from "./init-report.ts";
export type { FailedTenant, ServeOutcome, StartOutcome, TenantsOutcome } from "./start-outcome.ts";
export type {
  AgentSessionOutcome,
  McpServerEntry,
  PairOutcome,
  SessionsOutcome,
} from "./pair-outcome.ts";
export type {
  BenchBaselineGate,
  BenchComment,
  BenchConfig,
  BenchContender,
  BenchContenderSpec,
  BenchDiffStats,
  BenchFixture,
  BenchGateResult,
  BenchGates,
  BenchJudge,
  BenchJudgement,
  BenchRunConfig,
  BenchSelection,
  BenchSkip,
  BenchSuite,
  BenchTrial,
  BenchVerdict,
  BenchWouldHave,
} from "./bench.ts";
export { BENCH_VERDICTS } from "./bench.ts";
export type {
  BenchBaselineFailure,
  BenchGateRate,
  BenchJudgeUsage,
  BenchReport,
  BenchReportRow,
  BenchUnstableFixture,
  BenchVerdictCounts,
} from "./bench-report.ts";
export type {
  AgentRunRecord,
  AgentRunRole,
  AgentRunUsage,
  CostBasis,
  PreReviewResult,
  RiskGrade,
  RiskGradeResult,
  UnitRecord,
  UnitRecordOutcome,
} from "./unit-record.ts";
export type { HistoryPage, HistoryQuery, HistoryRecord, HistoryTotals } from "./history.ts";
export {
  HISTORY_CSV_COLUMNS,
  HISTORY_EXPORT_FORMATS,
  HISTORY_MAX_LIMIT,
  historyExportHead,
  historyExportLines,
  type HistoryExportFormat,
} from "./history-export.mjs";
export type {
  BlockedReason,
  PairResult,
  Reachability,
  RemoteAlertEvent,
  RemoteLogLine,
  RemoteLogsEnded,
  RemotePassthrough,
  RemoteRecord,
  RemoteReportEvent,
  RemoteResponse,
  RevokeOutcome,
} from "./remote-record.ts";
export type {
  UpgradeCheckReport,
  UpgradeHalfOutcome,
  UpgradeOutcome,
  UpgradeTarget,
} from "./upgrade-outcome.ts";
export type {
  FleetMigrateReport,
  JournalEntry,
  MigrateReport,
  MigrationResult,
  MigrationRole,
  MigrationState,
  TenantMigrateEntry,
  TenantVerdict,
} from "./migrate-report.ts";
export {
  API_SOCKET_PATH,
  DESCRIPTOR_PATH,
  REMOTE_PROTOCOL,
  REMOTE_ROUTES,
  type DoctorRunResponse,
  type FleetStop,
  type FleetVerbResponse,
  type ForbiddenBody,
  type LogsBacklog,
  type LogsLineEvent,
  type ObserveRequest,
  type ObserveResponse,
  type PairRequest,
  type PairResponse,
  type PausedAnswerRequest,
  type PausedListResponse,
  type PausedTarget,
  type PausedUnitRow,
  type PausedVerbResponse,
  type PausedWinner,
  type RemoteDescriptor,
  type RemoteDeviceType,
  type RemoteReport,
  type RemoteScope,
  type ReportResponse,
  type SessionRow,
  type SessionSelf,
  type SessionsResponse,
  type UnauthenticatedBody,
  type WakeRequest,
  type WakeResponse,
  type WakeTarget,
} from "./remote-protocol.ts";
export { DESKTOP_BRIDGE_GLOBAL } from "./desktop-bridge.ts";
export type {
  ContextMenuChoice,
  ContextMenuRequest,
  DesktopBridge,
  DesktopBridgeError,
  DesktopBridgeErrorCode,
} from "./desktop-bridge.ts";
export type {
  CompanionEnvironment,
  CompanionPreferences,
  InstallState,
  LocalInstall,
  LocalInstallChild,
  InstallPatch,
} from "./local-install.ts";
export { LOG_TAIL_LINES, MAX_LOG_LINES } from "./container-logs.ts";
export type { LogLine, LogsEnded } from "./container-logs.ts";
export { CANCELLABLE_VERBS, MAX_RUN_LINES } from "./verb-run.ts";
export type { RunExit, RunLine, VerbRun, VerbRunRequest } from "./verb-run.ts";
export type {
  ConfigFieldFacts,
  InstallDirectoryFacts,
  InstallRepair,
  RepairOutcome,
  TenantEnvFacts,
  LocalReportEvent,
  StoredReport,
  TenantConfigFacts,
} from "./local-report.ts";
export type {
  ClaudeAuthFacts,
  ClaudeAuthState,
  ClaudeSignInOutcome,
  ContainerUserFacts,
  HarnessApplyOutcome,
  HarnessFacts,
  HarnessName,
  HarnessPin,
  HarnessRemoveOutcome,
  HarnessReport,
  HarnessReportEvent,
  HarnessUpdate,
  HarnessUpdateOutcome,
  LauncherFacts,
  ToolAddOutcome,
  ToolFacts,
} from "./harness.ts";
export type { SecretSetOutcome, SecretWriter } from "./secret-set.ts";
export type { LocalAlertEvent } from "./local-report.ts";
export type { CompanionUpdate } from "./companion-update.ts";
export type {
  GithubGrant,
  GithubGrantId,
  GithubTokenKind,
  GithubTokenVerdict,
} from "./github-token.ts";
export type { GithubAppCreated, GithubAppRequest } from "./github-app.ts";
export { MAX_BOOTSTRAP_LINES } from "./bootstrap.ts";
export type {
  BootstrapBlocked,
  BootstrapExit,
  BootstrapLine,
  BootstrapNeed,
  BootstrapPlan,
  BootstrapRun,
  BootstrapStep,
  BootstrapTool,
} from "./bootstrap.ts";
