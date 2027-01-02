import { T, msg, useGT, useMessages } from "gt-react";
import { type MessageResolver } from "~/i18n/messages";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorktreeSetupSnapshot, WorktreeSetupStage } from "@t3tools/contracts/worktreeSetup";
import { worktreeSetupStageLabel } from "@t3tools/client-runtime/contract-labels";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleIcon,
  LaptopIcon,
  MinusIcon,
  TerminalIcon,
  XIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { MiddleTruncate } from "../ui/middle-truncate";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { tickLiveDuration } from "~/lib/tickTextContent";
import { WorkLogRow } from "./WorkLog";

/** What comes before the worktree's own stages, when its machine has to start first. */
export interface SetupLead {
  readonly label: string;
  /** Instead of the text of the phase. */
  readonly title: string | null;
  readonly steps: ReactNode;
  /** Instead of the card's own buttons. */
  readonly actions?: ReactNode;
  /** For a card without a Working row above it. */
  readonly withHeader?: boolean;
}

interface WorktreeSetupCardProps {
  environmentId: EnvironmentId;
  snapshot: WorktreeSetupSnapshot;
  projectRoot?: string | undefined;
  onCancel: (() => void) | null;
  onWorkLocally: (() => void) | null;
  onOpenTerminal: (() => void) | null;
}

/** A finished duration, or a ticking one while setup is still running. */
function Elapsed({
  environmentId,
  startedAt,
  endedAt,
  live,
}: {
  environmentId: EnvironmentId;
  startedAt: string | null;
  endedAt: string | null;
  live: boolean;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const start = Date.parse(startedAt ?? "");
  if (!Number.isFinite(start)) return null;
  if (endedAt) {
    const elapsed = Date.parse(endedAt) - start;
    return Number.isFinite(elapsed) ? formatDuration(Math.max(0, elapsed), m) : null;
  }
  return live ? <span ref={tickLiveDuration(environmentId, start, m, locale)} /> : null;
}

function StageIcon({ status }: { status: WorktreeSetupStage["status"] }) {
  const className = "size-4 shrink-0 stroke-2";
  switch (status) {
    case "done":
      return <CheckIcon aria-hidden className={className} />;
    case "running":
      return <Spinner size="md" className="shrink-0" aria-hidden />;
    case "failed":
      return <XIcon aria-hidden className={className} />;
    case "warning":
      return <CircleAlertIcon aria-hidden className={className} />;
    case "skipped":
      return <MinusIcon aria-hidden className={className} />;
    case "pending":
      return <CircleIcon aria-hidden className={className} />;
  }
}

function stageStatusText(status: WorktreeSetupStage["status"], resolve: MessageResolver): string {
  switch (status) {
    case "done":
      return resolve(msg({ context: "worktree setup stage status" })`Done`);
    case "running":
      return resolve(msg({ context: "worktree setup stage status" })`In progress`);
    case "failed":
      return resolve(msg({ context: "worktree setup stage status" })`Failed`);
    case "warning":
      return resolve(msg({ context: "worktree setup stage status" })`Warning`);
    case "skipped":
      return resolve(msg({ context: "worktree setup stage status" })`Skipped`);
    case "pending":
      return resolve(msg({ context: "worktree setup stage status" })`Not started`);
  }
}

/** Tells screen readers which step runs now. It stays mounted, or they miss the first change. */
export function ActiveStep({ label }: { label: string | null }) {
  return (
    <span className="sr-only" aria-live="polite">
      {label}
    </span>
  );
}

function stageRowClassName(status: WorktreeSetupStage["status"]): string {
  switch (status) {
    case "failed":
      return "text-destructive-foreground";
    case "warning":
      return "text-warning-foreground";
    case "pending":
      return "text-secondary-label opacity-40";
    case "running":
    case "skipped":
    case "done":
      return "text-secondary-label";
  }
}

function ShimmerOverlay({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className="live-activity-focus-aligned block text-foreground">{children}</span>
      </span>
    </span>
  );
}

function headerLabel(snapshot: WorktreeSetupSnapshot, resolve: MessageResolver): string {
  switch (snapshot.phase) {
    case "running":
      return resolve(msg("Setting up worktree…"));
    case "done":
      return snapshot.stages.some((stage) => stage.status === "failed")
        ? resolve(msg("Worktree ready, setup script failed"))
        : resolve(msg("Worktree ready"));
    case "failed":
      return resolve(msg("Worktree setup failed"));
    case "cancelled":
      return resolve(msg("Worktree setup cancelled"));
  }
}

function SetupHeaderRow({
  environmentId,
  snapshot,
  title,
}: {
  environmentId: EnvironmentId;
  snapshot: WorktreeSetupSnapshot;
  title: string | null;
}) {
  const m = useMessages();
  const running = snapshot.phase === "running";
  const failed = snapshot.phase === "failed";
  const finishedWithFailedStage =
    snapshot.phase === "done" && snapshot.stages.some((stage) => stage.status === "failed");
  const text = title ?? headerLabel(snapshot, m);
  const tone = failed
    ? "text-destructive-foreground"
    : finishedWithFailedStage
      ? "text-warning-foreground"
      : "text-muted-foreground";
  return (
    <div className="border-b border-border/60 pb-2 pt-1">
      <div
        className={cn(
          "flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed tabular-nums",
          tone,
        )}
      >
        <span
          ref={running ? observeVisibleAnimation : undefined}
          className="relative min-w-0 shrink overflow-hidden whitespace-nowrap"
        >
          <span className="block truncate">{text}</span>
          {running ? <ShimmerOverlay>{text}</ShimmerOverlay> : null}
        </span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground empty:hidden">
          <Elapsed
            environmentId={environmentId}
            startedAt={snapshot.startedAt}
            endedAt={snapshot.endedAt}
            live={running}
          />
        </span>
      </div>
    </div>
  );
}

export function SetupStepRow({
  environmentId,
  id,
  status,
  label,
  detail,
  startedAt,
  endedAt,
  live,
}: {
  environmentId: EnvironmentId;
  id: string;
  status: WorktreeSetupStage["status"];
  label: string;
  detail: string | null;
  startedAt: string | null;
  endedAt: string | null;
  live: boolean;
}) {
  const m = useMessages();
  const running = status === "running";
  return (
    <WorkLogRow
      data-worktree-setup-stage={id}
      data-worktree-setup-status={status}
      icon={
        <span className={cn("text-icon-muted", status === "pending" && "opacity-40")}>
          <StageIcon status={status} />
        </span>
      }
      label={
        <span
          ref={running ? observeVisibleAnimation : undefined}
          className={cn("relative block truncate", stageRowClassName(status))}
        >
          {label}
          {running ? <ShimmerOverlay>{label}</ShimmerOverlay> : null}
        </span>
      }
      trailing={
        <>
          <span className="sr-only">{stageStatusText(status, m)}</span>
          {detail ? (
            <span
              dir="ltr"
              className="max-w-1/2 min-w-0 truncate text-xs text-muted-foreground tabular-nums"
            >
              {detail}
            </span>
          ) : null}
          {status !== "skipped" && status !== "pending" ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums empty:hidden">
              <Elapsed
                environmentId={environmentId}
                startedAt={startedAt}
                endedAt={endedAt}
                live={live}
              />
            </span>
          ) : null}
        </>
      }
    />
  );
}

const stageLabel = (
  { id }: WorktreeSetupStage,
  scriptName: string | null,
  resolve: MessageResolver,
) => (id === "setup-script" && scriptName ? scriptName : worktreeSetupStageLabel(id, resolve));

function StageRow({
  environmentId,
  stage,
  setupRunning,
  setupEndedAt,
  scriptName,
}: {
  environmentId: EnvironmentId;
  stage: WorktreeSetupStage;
  setupRunning: boolean;
  setupEndedAt: string | null;
  scriptName: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = stageLabel(stage, scriptName, m);
  const running = stage.status === "running";
  const trailing =
    stage.status === "pending"
      ? null
      : stage.status === "skipped"
        ? (stage.detail ?? gt({ context: "worktree setup stage status" })`skipped`)
        : stage.id === "checkout" && running && stage.percent !== null
          ? `${stage.percent}%`
          : stage.detail;
  return (
    <SetupStepRow
      environmentId={environmentId}
      id={stage.id}
      status={stage.status}
      label={label}
      detail={trailing}
      startedAt={stage.startedAt}
      // A stage interrupted by the setup ending stops with it.
      endedAt={stage.endedAt ?? setupEndedAt}
      live={setupRunning}
    />
  );
}

const OUTPUT_TAIL_LINES = 4;
const OUTPUT_TAIL_SLOTS = Array.from({ length: OUTPUT_TAIL_LINES }, (_, slot) => slot);

function OutputTail({ lines, failed }: { lines: ReadonlyArray<string>; failed: boolean }) {
  const rows = OUTPUT_TAIL_SLOTS.map((slot) => ({
    slot,
    line: lines[lines.length - OUTPUT_TAIL_LINES + slot] ?? "",
  }));
  return (
    <pre
      className={cn(
        "mb-1 ml-8 overflow-hidden rounded-md border px-2.5 py-1.5 font-mono text-2xs leading-relaxed select-text",
        failed
          ? "border-destructive/20 bg-error-surface text-destructive-foreground"
          : "border-border bg-code text-code-muted-foreground",
      )}
    >
      {rows.map(({ slot, line }) => (
        <div key={slot} className="truncate whitespace-pre">
          {line.length === 0 ? "\u00a0" : line}
        </div>
      ))}
    </pre>
  );
}

function SetupDetails({
  snapshot,
  projectRoot,
}: Pick<WorktreeSetupCardProps, "snapshot" | "projectRoot">) {
  return (
    <dl className="mt-1 mb-1.5 ml-8 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
      {projectRoot ? (
        <>
          <dt className="text-foreground/80">
            <T>Project</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={projectRoot} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.branch ? (
        <>
          <dt className="text-foreground/80">
            <T>Branch</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={snapshot.branch} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.baseRef ? (
        <>
          <dt className="text-foreground/80">
            <T context="git base branch">Base</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={snapshot.baseRef} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.worktreePath ? (
        <>
          <dt className="text-foreground/80">
            <T>Path</T>
          </dt>
          <dd className="min-w-0 font-mono">
            <MiddleTruncate value={snapshot.worktreePath} className="flex" />
          </dd>
        </>
      ) : null}
      {snapshot.setupScript ? (
        <>
          <dt className="text-foreground/80">
            <T context="setup script">Setup</T>
          </dt>
          <dd className="truncate font-mono">{snapshot.setupScript.command}</dd>
        </>
      ) : null}
    </dl>
  );
}

function CollapsedSummaryRow({
  environmentId,
  snapshot,
}: {
  environmentId: EnvironmentId;
  snapshot: WorktreeSetupSnapshot;
}) {
  const m = useMessages();
  const status: WorktreeSetupStage["status"] =
    snapshot.phase === "failed" || snapshot.phase === "cancelled"
      ? "failed"
      : snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed")
        ? "failed"
        : "done";
  const label = headerLabel(snapshot, m);
  return (
    <WorkLogRow
      data-worktree-setup-stage="summary"
      data-worktree-setup-status={status}
      icon={
        <span className="text-icon-muted">
          <StageIcon status={status} />
        </span>
      }
      label={<span className={stageRowClassName(status)}>{label}</span>}
      trailing={
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums empty:hidden">
          <Elapsed
            environmentId={environmentId}
            startedAt={snapshot.startedAt}
            endedAt={snapshot.endedAt}
            live={false}
          />
        </span>
      }
    />
  );
}

export function WorktreeSetupCard({
  environmentId,
  snapshot,
  projectRoot,
  onCancel,
  onWorkLocally,
  onOpenTerminal,
  lead = null,
  embedded = false,
}: WorktreeSetupCardProps & {
  lead?: SetupLead | null;
  embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const running = snapshot.phase === "running";
  const activeStage = running && snapshot.stages.find((stage) => stage.status === "running");
  const checkingProject = snapshot.stages.some(
    (stage) => stage.id === "check-project" && stage.status === "running",
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const setupStage = snapshot.stages.find((stage) => stage.id === "setup-script");
  const showTerminal = onOpenTerminal && setupStage && setupStage.status !== "pending";
  const collapsed = embedded && !running;
  const showHeader =
    !embedded && ((!running && snapshot.phase !== "done") || lead?.withHeader === true);
  const showTail =
    setupStage !== undefined &&
    (setupStage.status === "failed" ||
      (setupStage.status === "running" && setupStage.tail.length > 0));

  return (
    <section
      aria-label={lead?.label ?? gt`Worktree setup`}
      data-worktree-setup-phase={snapshot.phase}
    >
      <ActiveStep
        label={activeStage ? stageLabel(activeStage, snapshot.setupScript?.name ?? null, m) : null}
      />
      {showHeader ? (
        <SetupHeaderRow
          environmentId={environmentId}
          snapshot={snapshot}
          title={lead?.title ?? null}
        />
      ) : null}
      {collapsed ? (
        <CollapsedSummaryRow environmentId={environmentId} snapshot={snapshot} />
      ) : (
        <div className={showHeader ? "pt-1.5" : undefined}>
          {lead?.steps}
          {snapshot.stages.map((stage) => (
            <div key={stage.id}>
              <StageRow
                environmentId={environmentId}
                stage={stage}
                setupRunning={running}
                setupEndedAt={snapshot.endedAt}
                scriptName={snapshot.setupScript?.name ?? null}
              />
              {stage.id === "setup-script" && showTail ? (
                <OutputTail lines={stage.tail} failed={stage.status === "failed"} />
              ) : null}
            </div>
          ))}
        </div>
      )}

      {snapshot.phase === "failed" && snapshot.error ? (
        <p className="mt-1 ml-8 text-xs text-muted-foreground">{snapshot.error}</p>
      ) : null}

      <div className="mt-0.5 ml-[calc(--spacing(6)+2px-(--spacing(2)-1px))] flex flex-wrap items-center gap-0.5">
        {lead?.actions !== undefined ? (
          lead.actions
        ) : (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              {detailsOpen ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
              <T>Details</T>
            </Button>
            {showTerminal ? (
              <Button type="button" size="xs" variant="ghost-muted" onClick={onOpenTerminal}>
                <TerminalIcon aria-hidden />
                <T>Open terminal</T>
              </Button>
            ) : null}
            {onWorkLocally && !checkingProject ? (
              <Button type="button" size="xs" variant="ghost-muted" onClick={onWorkLocally}>
                <LaptopIcon aria-hidden />
                <T>Work locally</T>
              </Button>
            ) : null}
            {onCancel && running && !checkingProject ? (
              <Button type="button" size="xs" variant="ghost-muted" onClick={onCancel}>
                <XIcon aria-hidden />
                <T>Cancel</T>
              </Button>
            ) : null}
          </>
        )}
      </div>
      {detailsOpen ? (
        <>
          <SetupDetails
            snapshot={snapshot}
            projectRoot={checkingProject ? projectRoot : undefined}
          />
          {collapsed && setupStage?.status === "failed" ? (
            <>
              {setupStage.detail ? (
                <p className="mb-1 ml-8 wrap-anywhere text-xs text-muted-foreground tabular-nums">
                  {setupStage.detail}
                </p>
              ) : null}
              {setupStage.tail.length > 0 ? <OutputTail lines={setupStage.tail} failed /> : null}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
