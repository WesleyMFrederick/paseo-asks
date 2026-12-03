import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The upstream sync's `Report` (a `RunReport` or an `AlertReport`), mirrored from its Effect Schema in
 * cc-workflows-plugin `src/upstream-sync/src/schema.ts`. Same fields, same checks; unknown keys are refused at every
 * level, as the sync's decoder refuses them (`onExcessProperty: "error"`). Change both together.
 */

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|\+00:00)$/;
const RUN_ID_PATTERN = /^(oh-my-pi|paseo):(shadow|live):(\d{4}-\d{2}-\d{2}):(\d+)$/;
const ALERT_KEY_PATTERN = /^(oh-my-pi|paseo):(shadow|live):(\d{4}-\d{2}-\d{2}):(missed-run|stale-candidate|stuck-lock)$/;
const STAGE_ORDER = ["fetch", "publish-main", "local-main", "dev"] as const;
const FINISHED_OUTCOMES = ["synced", "no-change", "partial", "blocked", "needs-agent", "awaiting-review", "needs-human", "error"] as const;

/** A day past the month's end parses as a later date, so it formats back differently. */
function isRealDate(value: string | undefined): boolean {
  if (!value || !DATE_PATTERN.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isInstant(value: string): boolean {
  if (!INSTANT_PATTERN.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value.slice(0, 10);
}

/**
 * Orders two accepted instants. They may differ in UTC suffix (`Z` vs `+00:00`) and in fractional precision
 * (`…:00Z` vs `…:00.100Z`), so plain string order is wrong. Drop the suffix and pad both fractions to the same length
 * instead of parsing, which would drop digits past milliseconds.
 */
export function compareInstants(a: string, b: string): number {
  const split = (value: string) => {
    const [seconds, fraction = ""] = value.replace(/(Z|\+00:00)$/, "").split(".");
    return { seconds, fraction };
  };
  const [left, right] = [split(a), split(b)];
  const width = Math.max(left.fraction.length, right.fraction.length);
  const l = `${left.seconds}.${left.fraction.padEnd(width, "0")}`;
  const r = `${right.seconds}.${right.fraction.padEnd(width, "0")}`;
  return l < r ? -1 : l > r ? 1 : 0;
}

const NonEmptyString = z.string().min(1);
const Count = z.number().int().nonnegative();
const SchemaVersion = z.literal(1);
const RepoId = z.enum(["oh-my-pi", "paseo"]);
const Mode = z.enum(["shadow", "live"]);
const Sha = z.string().regex(SHA_PATTERN, "must be a 40-character lowercase hex commit id");
const PacificDate = z.string().regex(DATE_PATTERN, "must be YYYY-MM-DD").refine(isRealDate, "must be a real calendar date");
const Instant = z.string().refine(isInstant, "must be a UTC ISO 8601 timestamp using Z or +00:00");
const RunId = z.string().refine((value) => isRealDate(RUN_ID_PATTERN.exec(value)?.[3]), "must be <repo>:<shadow|live>:<YYYY-MM-DD>:<attempt>");
const AlertKey = z
  .string()
  .refine((value) => isRealDate(ALERT_KEY_PATTERN.exec(value)?.[3]), "must be <repo>:<shadow|live>:<YYYY-MM-DD>:<missed-run|stale-candidate|stuck-lock>");
const DispatchKey = z.string().regex(SHA256_PATTERN, "must be a 64-character lowercase hex sha256");
const StageName = z.enum(STAGE_ORDER);
const BlockReason = z.enum([
  "dirty-checkout",
  "git-operation-in-progress",
  "head-drift",
  "path-collision",
  "local-main-diverged",
  "fork-main-diverged",
  "upstream-rewritten",
  "remote-url-mismatch",
  "branch-checked-out-elsewhere",
  "offline",
]);
/** Blocks that leave the checkout untouched; a run with one must finish `blocked` or `partial` (the canonical rule). */
const CHECKOUT_BLOCK_REASONS = ["dirty-checkout", "git-operation-in-progress", "head-drift", "path-collision"] as const;

/** A held stage's admission: never `not-heavy` or `granted`. */
const HeldAdmission = z.union([
  z.strictObject({ kind: z.literal("pending"), askedAt: Instant }),
  z.strictObject({ kind: z.literal("refused"), reason: z.string() }),
  z.strictObject({ kind: z.literal("quota-held"), reason: z.string() }),
  z.strictObject({ kind: z.literal("unavailable"), reason: z.string() }),
]);

export const StageOutcomeSchema = z
  .union([
    z.strictObject({ stage: StageName, status: z.literal("advanced"), before: Sha, after: Sha }),
    z.strictObject({ stage: StageName, status: z.literal("unchanged"), at: Sha }),
    z.strictObject({ stage: StageName, status: z.literal("blocked"), reason: BlockReason }),
    z.strictObject({ stage: StageName, status: z.literal("held"), admission: HeldAdmission }),
    z.strictObject({ stage: StageName, status: z.literal("skipped"), because: StageName }),
    z.strictObject({
      stage: z.literal("dev"),
      status: z.literal("conflicted"),
      unmergedPaths: z.array(NonEmptyString).min(1),
      dispatchKey: DispatchKey,
    }),
  ])
  .superRefine((outcome, ctx) => {
    if (outcome.status === "advanced" && outcome.before === outcome.after) ctx.addIssue({ code: "custom", message: "advanced needs before != after" });
    if (outcome.status === "skipped" && STAGE_ORDER.indexOf(outcome.because) >= STAGE_ORDER.indexOf(outcome.stage)) {
      ctx.addIssue({ code: "custom", message: "skipped must name an earlier stage" });
    }
  });
export type StageOutcome = z.infer<typeof StageOutcomeSchema>;

export const NextStepSchema = z.union([
  z.strictObject({ actor: z.literal("none") }),
  z.strictObject({ actor: z.literal("SYSTEM"), retryAt: Instant }),
  z.strictObject({ actor: z.literal("AGENT"), dispatchKey: DispatchKey }),
  z.strictObject({ actor: z.literal("USER"), command: NonEmptyString }),
]);
export type NextStep = z.infer<typeof NextStepSchema>;

/**
 * A run's report, derived from its receipt; ordered within a run by `seq`. `surface` is `ask` only with a USER next step.
 * A finished outcome with a checkout block must be `blocked` or `partial`, as the canonical schema requires.
 */
export const RunReportSchema = z
  .strictObject({
    kind: z.literal("run"),
    schemaVersion: SchemaVersion,
    runId: RunId,
    seq: Count,
    repo: RepoId,
    mode: Mode,
    pacificDate: PacificDate,
    surface: z.enum(["status", "ask"]),
    state: z.enum(["running", "retryable", "finished", "aborted", "missed", ...FINISHED_OUTCOMES]),
    expectedAt: Instant,
    startedAt: Instant.optional(),
    lastProgressAt: Instant.optional(),
    stages: z.array(StageOutcomeSchema),
    next: NextStepSchema,
    desktopBuild: z.literal("not-produced"),
    logPath: NonEmptyString,
  })
  .superRefine((report, ctx) => {
    if ((FINISHED_OUTCOMES as readonly string[]).includes(report.state) && report.state !== "blocked" && report.state !== "partial" &&
      report.stages.some((stage) => stage.status === "blocked" && (CHECKOUT_BLOCK_REASONS as readonly string[]).includes(stage.reason))) {
      ctx.addIssue({ code: "custom", path: ["state"], message: "a checkout block requires a blocked or partial outcome" });
    }
    if (report.surface === "ask" && report.next.actor !== "USER") {
      ctx.addIssue({ code: "custom", path: ["surface"], message: "surface ask needs a USER next step" });
    } else if (!report.runId.startsWith(`${report.repo}:${report.mode}:${report.pacificDate}:`)) {
      ctx.addIssue({ code: "custom", path: ["runId"], message: "runId must name the report's repo, mode and pacificDate" });
    }
  });
export type RunReport = z.infer<typeof RunReportSchema>;

/** A watchdog alert: it has no run behind it, so it carries no run id. One alert per `alertKey`. */
export const AlertReportSchema = z
  .strictObject({
    kind: z.literal("alert"),
    schemaVersion: SchemaVersion,
    alertKey: AlertKey,
    repo: RepoId,
    mode: Mode,
    pacificDate: PacificDate,
    alertKind: z.enum(["missed-run", "stale-candidate", "stuck-lock"]),
    detectedAt: Instant,
    evidencePath: NonEmptyString,
    surface: z.literal("ask"),
    next: z.strictObject({ actor: z.literal("USER"), command: NonEmptyString }),
    desktopBuild: z.literal("not-produced"),
  })
  .superRefine((alert, ctx) => {
    if (alert.alertKey !== `${alert.repo}:${alert.mode}:${alert.pacificDate}:${alert.alertKind}`) {
      ctx.addIssue({ code: "custom", path: ["alertKey"], message: "alertKey must name the alert's repo, mode, pacificDate and alertKind" });
    }
  });
export type AlertReport = z.infer<typeof AlertReportSchema>;

export const ReportSchema = z.discriminatedUnion("kind", [RunReportSchema, AlertReportSchema]);
export type Report = z.infer<typeof ReportSchema>;

/** What `POST /system-report` takes: the workspace the report belongs to (from the sync's install config) and the report. */
export const SystemReportInputSchema = z.object({ workspaceId: NonEmptyString, report: ReportSchema });
export type SystemReportInput = z.infer<typeof SystemReportInputSchema>;

/** A report as the plugin keeps it: the latest one per run id or alert key. */
export const StoredReportSchema = z.object({ report: ReportSchema, receivedAt: z.string() });
export type StoredReport = z.infer<typeof StoredReportSchema>;

/** `stored`: shown now. `duplicate`: the same report again. `stale`: older than the one shown; dropped. */
export type SystemReportResult = { result: "stored" | "duplicate" | "stale"; key: string };

/** The key a report replaces under: its run id for a run report, its alert key for an alert. */
export function reportKey(report: Report): string {
  return report.kind === "run" ? report.runId : report.alertKey;
}

export const listSystemReports = defineRpc({
  name: "system-reports.list",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: z.object({ reports: z.array(StoredReportSchema) }),
});

/** One row of the workspace's sync status view. */
export interface StatusRow {
  key: string;
  title: string;
  state: string;
  /** The report waits on the human (`surface: "ask"`). */
  needsYou: boolean;
  times: string[];
  stages: string[];
  next: string;
  build: string;
  path: string;
}

const short = (sha: string) => sha.slice(0, 7);

function stageLine(outcome: StageOutcome): string {
  switch (outcome.status) {
    case "advanced":
      return `${outcome.stage}: advanced ${short(outcome.before)} → ${short(outcome.after)}`;
    case "unchanged":
      return `${outcome.stage}: unchanged at ${short(outcome.at)}`;
    case "blocked":
      return `${outcome.stage}: blocked (${outcome.reason})`;
    case "held":
      return `${outcome.stage}: held, heavy-work admission ${outcome.admission.kind}`;
    case "skipped":
      return `${outcome.stage}: skipped, ${outcome.because} did not finish`;
    case "conflicted":
      return `${outcome.stage}: conflicted in ${outcome.unmergedPaths.join(", ")}`;
  }
}

function nextLine(next: NextStep): string {
  switch (next.actor) {
    case "none":
      return "Next: nothing to do";
    case "SYSTEM":
      return `Next: the sync retries at ${next.retryAt}`;
    case "AGENT":
      return `Next: the conflict resolver (dispatch ${next.dispatchKey.slice(0, 12)})`;
    case "USER":
      return `Next: you run ${next.command}`;
  }
}

/**
 * Which run closes each alert, by alert key. A run report for a repo, mode and date closes that date's alerts detected
 * by the run's latest moment; an alert detected later is a new problem and stays open. The latest moment is the run's
 * last progress, else its start; a report with neither (retryable, missed) uses the time Paseo received it, never the
 * scheduled time, which comes before any alert. Tradeoff: a report the outbox delivers late (Paseo was down) gets a
 * late received time, so it also closes an alert detected between the run's real stop and that delivery, which hides a
 * real new problem until the next alert. Within one run only its latest report is stored.
 */
export function closingRuns(stored: readonly StoredReport[]): Map<string, string> {
  const day = (report: Report) => `${report.repo}:${report.mode}:${report.pacificDate}`;
  const ranUntil = new Map<string, { at: string; runId: string }>();
  for (const { report, receivedAt } of stored) {
    if (report.kind !== "run") continue;
    const at = report.lastProgressAt ?? report.startedAt ?? receivedAt;
    const known = ranUntil.get(day(report));
    if (!known || compareInstants(at, known.at) > 0) ranUntil.set(day(report), { at, runId: report.runId });
  }
  const closing = new Map<string, string>();
  for (const { report } of stored) {
    if (report.kind !== "alert") continue;
    const until = ranUntil.get(day(report));
    if (until && compareInstants(report.detectedAt, until.at) <= 0) closing.set(report.alertKey, until.runId);
  }
  return closing;
}

/** The status view's rows, newest date first, without the alerts a run closed (`closingRuns`). */
export function statusRows(stored: readonly StoredReport[]): StatusRow[] {
  const closing = closingRuns(stored);
  return stored
    .map((entry) => entry.report)
    .filter((report) => report.kind !== "alert" || !closing.has(report.alertKey))
    .sort((a, b) => b.pacificDate.localeCompare(a.pacificDate) || reportKey(a).localeCompare(reportKey(b)))
    .map((report) => {
      const title = `${report.repo} · ${report.mode} · ${report.pacificDate}`;
      const build = "Desktop app: not built (source sync only)";
      if (report.kind === "alert") {
        return {
          key: report.alertKey,
          title,
          state: `alert: ${report.alertKind}`,
          needsYou: true,
          times: [`detected ${report.detectedAt}`],
          stages: [],
          next: nextLine(report.next),
          build,
          path: report.evidencePath,
        };
      }
      const times = [`expected ${report.expectedAt}`];
      if (report.startedAt) times.push(`started ${report.startedAt}`);
      if (report.lastProgressAt) times.push(`last progress ${report.lastProgressAt}`);
      return {
        key: report.runId,
        title,
        state: report.state,
        needsYou: report.surface === "ask",
        times,
        stages: report.stages.map(stageLine),
        next: nextLine(report.next),
        build,
        path: report.logPath,
      };
    });
}
