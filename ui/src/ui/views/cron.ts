// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { html, type TemplateResult } from "lit";
import { i18n, t, type Locale } from "../../i18n/index.js";
import { renderBadge, statusBadge } from "../badges.js";
import { fmtDateTime, fmtInt, fmtNumber, fmtRelative, fmtZonedDateTime, referenceNow, relativeTime, relativeUntil } from "../format.js";
import { neonClient } from "../gateway.js";
import { icon } from "../icons.js";
import { NeonView } from "../components/state-pane.js";

interface AutomationJob {
  readonly id: string;
  readonly kind?: string;
  readonly label?: string;
  readonly state?: string;
  readonly policy?: string;
  readonly schedule?: string;
  readonly summary?: string;
}
interface AutomationHook {
  readonly id: string;
  readonly event?: string;
  readonly state?: string;
  readonly policy?: string;
  readonly summary?: string;
}
interface AutomationSnapshot {
  readonly policy?: string;
  readonly jobs: readonly AutomationJob[];
  readonly hooks: readonly AutomationHook[];
  readonly totals: { readonly jobs: number; readonly hooks: number; readonly enabled: number; readonly disabled: number };
  readonly recovery?: readonly string[];
}

export interface CronDaemonLive {
  readonly pid: number;
  readonly alive: boolean;
  readonly gateEnabled: boolean;
  readonly intervalMs: number;
  readonly startedAt: string;
  readonly lastTickAt?: string;
  readonly nextTickAt?: string;
  readonly tickCount: number;
  readonly dueIntentsLastTick: number;
  readonly catchupIntentsLastTick: number;
  readonly createdRunsTotal: number;
  readonly createdWorkspaceNotesTotal: number;
  readonly stoppedAt?: string;
}
// One job of GET /api/neon-cron. Label, prompt preview and failure reason are
// redacted on the server; the prompt itself never reaches the browser. The
// scheduled-turn fields are optional so the automation fallback still renders.
export interface CronJob {
  readonly id: string;
  readonly label?: string;
  readonly schedule: string;
  readonly scheduleKind?: "manual" | "interval" | "cron" | "at" | "invalid";
  readonly oneShotAt?: string;
  readonly timeZone?: string;
  readonly intervalMinutes?: number;
  readonly state: string;
  readonly nextRunAt?: string;
  readonly lastEmittedWindow?: string;
  readonly promptPreview?: string;
  readonly agentId?: string;
  readonly activeHours?: { readonly start: string; readonly end: string };
  readonly quiet?: boolean;
  readonly failures?: number;
  readonly backoffUntil?: string;
  readonly pausedAt?: string;
  readonly lastFailure?: string;
}
// An agent's schedule proposal that waits for the owner to activate it.
export interface CronProposal {
  readonly id: string;
  readonly label?: string;
  readonly promptPreview?: string;
  readonly agentId?: string;
  readonly schedule: string;
  readonly timeZone?: string;
  readonly proposedAt?: string;
}
export interface CronSnapshot {
  readonly gate: { readonly enabled: boolean; readonly reason: string; readonly envKey: string };
  readonly cursorPresent: boolean;
  readonly cursor: { readonly ticks: number; readonly lastTickAt?: string; readonly emitted: Record<string, string> };
  readonly jobs: readonly CronJob[];
  // Absent while the runtime has no proposal source.
  readonly proposals?: readonly CronProposal[];
  readonly daemon?: CronDaemonLive;
  readonly daemonStale: boolean;
  readonly safety: { readonly agentExecuted: boolean; readonly outboundSent: boolean; readonly wroteLiveRun: boolean };
}
type AutomationJobInfo = Pick<AutomationJob, "id" | "label">;

interface CronViewData {
  readonly automation: AutomationSnapshot;
  readonly cron: CronSnapshot | null;
}

export function cronStateLabel(cron: CronSnapshot): string {
  if (!cron.daemon) return "not running";
  if (cron.daemon.alive) return cron.daemonStale ? "alive · stale" : "alive";
  return "stopped";
}
export function cronBadgeStatus(cron: CronSnapshot): string {
  if (!cron.daemon) return "idle";
  if (cron.daemon.alive) return cron.daemonStale ? "warn" : "ok";
  return "idle";
}
export function cronGateLabel(cron: CronSnapshot): string {
  const enabled = cron.daemon ? cron.daemon.gateEnabled : cron.gate.enabled;
  return enabled ? "armed" : "shadow";
}
export function cronTickSummary(cron: CronSnapshot): string {
  if (!cron.daemon) return "no ticks yet";
  return `${cron.daemon.tickCount} tick(s) · ${cron.daemon.dueIntentsLastTick} due last tick · ${cron.daemon.catchupIntentsLastTick} catch-up last tick · ${cron.daemon.createdRunsTotal} shadow run(s) created · ${cron.daemon.createdWorkspaceNotesTotal} workspace note(s)`;
}
export function cronCursorLabel(cron: CronSnapshot): string {
  return cron.cursorPresent
    ? `present · tick #${cron.cursor.ticks}${cron.cursor.lastTickAt ? ` · last ${cron.cursor.lastTickAt}` : ""}`
    : "absent · never ticked";
}

// Cron expressions and one-shot dates run in the job's zone; jobs from before
// zones run in UTC. Intervals and manual jobs have no wall clock.
function scheduleZone(job: CronJob): string | undefined {
  return job.scheduleKind === "cron" || job.scheduleKind === "at" ? (job.timeZone ?? "UTC") : undefined;
}

function fmtJobTime(iso: string | undefined, job: CronJob, locale: Locale): string {
  const zone = scheduleZone(job);
  return zone ? fmtZonedDateTime(iso, locale, zone) : fmtDateTime(iso, locale);
}

export function cronScheduleLabel(job: CronJob, locale: Locale): string {
  if (job.scheduleKind === "at") return t("cron.once");
  if (job.scheduleKind === "interval" && job.intervalMinutes !== undefined) {
    return t("cron.every", { minutes: fmtNumber(job.intervalMinutes, locale) });
  }
  if (job.scheduleKind === "manual") return t("cron.manual");
  return job.schedule;
}

// What the job does now. A paused job is off because of its failure streak, not
// by hand. A one-shot job without a next run either ran or let its time pass.
export function cronJobState(job: CronJob): { readonly tone: string; readonly label: string } {
  if (job.pausedAt) return { tone: "error", label: t("cron.state.paused") };
  if (job.state === "ready" && job.scheduleKind === "at" && !job.nextRunAt) {
    return job.lastEmittedWindow ? { tone: "done", label: t("cron.state.done") } : { tone: "warn", label: t("cron.state.missed") };
  }
  if (job.state === "ready") return { tone: "ready", label: t("cron.state.ready") };
  if (job.state === "disabled") return { tone: "idle", label: t("cron.state.disabled") };
  return { tone: job.state, label: job.state };
}

function renderCronJobRow(job: CronJob, info: AutomationJobInfo | undefined, locale: Locale, nowMs: number): TemplateResult {
  const zone = scheduleZone(job);
  const scheduleDetails = [
    job.scheduleKind === "at" && job.oneShotAt ? fmtJobTime(job.oneShotAt, job, locale) : "",
    zone ?? "",
    job.activeHours ? t("cron.activeHours", { start: job.activeHours.start, end: job.activeHours.end }) : "",
    job.quiet ? t("cron.quiet") : "",
  ].filter((part) => part.length > 0);
  const identity = [job.agentId ? `@${job.agentId}` : "", job.id].filter((part) => part.length > 0).join(" · ");
  const failures = job.failures ?? 0;
  const state = cronJobState(job);
  const label = job.label ?? info?.label;
  // A job that is off or paused has a computed slot but will not run it.
  const nextRunAt = job.state === "ready" ? job.nextRunAt : undefined;

  return html`
    <tr data-job=${job.id}>
      <td>
        <span class="cellkey">${label ?? job.id}</span>
        ${job.promptPreview ? html`<div class="cellmuted">${job.promptPreview}</div>` : ""}
        <div class="cellmuted">${identity}</div>
      </td>
      <td>
        <span class="tag">${cronScheduleLabel(job, locale)}</span>
        ${scheduleDetails.length > 0 ? html`<div class="cellmuted">${scheduleDetails.join(" · ")}</div>` : ""}
      </td>
      <td>
        ${nextRunAt
          ? html`<span class="cellmuted" title=${fmtDateTime(nextRunAt, locale)}>${fmtJobTime(nextRunAt, job, locale)}</span>
              <div class="cellmuted">${fmtRelative(nextRunAt, locale, nowMs)}</div>`
          : html`<span class="cellmuted">—</span>`}
        ${nextRunAt && job.backoffUntil
          ? html`<div class="cellmuted">${t("cron.backoff", { time: fmtJobTime(job.backoffUntil, job, locale) })}</div>`
          : ""}
      </td>
      <td>
        <span class="cellmuted" title=${fmtDateTime(job.lastEmittedWindow, locale)}>
          ${job.lastEmittedWindow ? fmtRelative(job.lastEmittedWindow, locale, nowMs) : t("cron.noRun")}
        </span>
      </td>
      <td class="num">
        ${failures > 0
          ? renderBadge({ ...statusBadge("warn"), label: fmtNumber(failures, locale) })
          : html`<span class="cellmuted">${fmtNumber(failures, locale)}</span>`}
      </td>
      <td>
        ${renderBadge({ ...statusBadge(state.tone), label: state.label })}
        ${job.pausedAt ? html`<div class="cellmuted">${t("cron.pausedSince", { time: fmtJobTime(job.pausedAt, job, locale) })}</div>` : ""}
        ${job.lastFailure ? html`<div class="cellmuted">${job.lastFailure}</div>` : ""}
      </td>
    </tr>
  `;
}

export function renderCronJobTable(
  jobs: readonly CronJob[],
  automationJobs: readonly AutomationJobInfo[],
  locale: Locale,
  nowMs: number = Date.parse(referenceNow()),
): TemplateResult {
  return html`
    <div class="card">
      <div class="card__head"><span class="card__title">${t("cron.jobs")}</span></div>
      <div class="tablewrap">
        <table class="dtable">
          <thead>
            <tr>
              <th style="width:28%">${t("cron.colJob")}</th>
              <th>${t("cron.colSchedule")}</th>
              <th>${t("cron.colNext")}</th>
              <th>${t("cron.colLast")}</th>
              <th class="num">${t("cron.colFailures")}</th>
              <th>${t("cron.colState")}</th>
            </tr>
          </thead>
          <tbody>
            ${jobs.length === 0
              ? html`<tr><td colspan="6"><div class="empty">${t("state.empty")}</div></td></tr>`
              : jobs.map((job) => renderCronJobRow(job, automationJobs.find((entry) => entry.id === job.id), locale, nowMs))}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

export function renderCronProposals(
  proposals: readonly CronProposal[] | undefined,
  locale: Locale,
  nowMs: number = Date.parse(referenceNow()),
): TemplateResult {
  const body =
    proposals === undefined
      ? html`<div class="empty">${t("cron.proposalsUnavailable")}</div>`
      : proposals.length === 0
        ? html`<div class="empty">${t("cron.proposalsEmpty")}</div>`
        : html`<div class="rowlist">
            ${proposals.map((proposal) => {
              const details = [
                proposal.agentId ? `@${proposal.agentId}` : "",
                proposal.schedule,
                proposal.timeZone ?? "",
                proposal.proposedAt ? t("cron.proposedAt", { time: fmtRelative(proposal.proposedAt, locale, nowMs) }) : "",
              ].filter((part) => part.length > 0);
              return html`
                <div class="row" data-proposal=${proposal.id} style="grid-template-columns:minmax(0,1fr)">
                  <div style="min-width:0">
                    <div class="row__key">${proposal.label ?? proposal.id}</div>
                    ${proposal.promptPreview ? html`<div class="row__sub">${proposal.promptPreview}</div>` : ""}
                    <div class="row__sub">${details.join(" · ")}</div>
                  </div>
                </div>
              `;
            })}
          </div>`;
  return html`<div class="card">
    <div class="card__head"><span class="card__title">${t("cron.proposals")}</span></div>
    <div class="card__body">${body}</div>
  </div>`;
}

export class NeonCron extends NeonView<CronViewData> {
  protected override pollIntervalMs(): number {
    return 10_000;
  }

  protected async load(signal: AbortSignal): Promise<CronViewData> {
    const [automation, cron] = await Promise.all([
      neonClient.automation<AutomationSnapshot>({ signal }),
      neonClient.cron<CronSnapshot>({ signal }).catch(() => null),
    ]);
    return { automation, cron };
  }

  protected renderData(data: CronViewData): TemplateResult {
    const { automation, cron } = data;
    const jobs: readonly CronJob[] = cron?.jobs ?? automation.jobs.map((job): CronJob => ({
      id: job.id,
      schedule: job.schedule ?? "—",
      state: job.state ?? "unknown",
    }));
    return html`
      <div class="page">
        <div class="page__head">
          <div>
            <h1 class="page__title">${t("tabs.cron")}</h1>
            <p class="page__sub">
              ${fmtInt(automation.totals.jobs)} jobs · ${fmtInt(automation.totals.hooks)} hooks ·
              ${fmtInt(automation.totals.enabled)} enabled · policy ${automation.policy ?? "shadow"}
            </p>
          </div>
          <button class="btn btn--sm" @click=${() => void this.reload()}>${icon("refresh", 13)} ${t("common.refresh")}</button>
        </div>

        ${this.renderCronDaemon(cron)}

        ${renderCronJobTable(jobs, automation.jobs, i18n.getLocale())}
        ${cron ? renderCronProposals(cron.proposals, i18n.getLocale()) : ""}

        <div class="card">
          <div class="card__head"><span class="card__title">Hooks</span></div>
          <div class="card__body">
            ${automation.hooks.length === 0
              ? html`<div class="empty">${t("state.empty")}</div>`
              : html`<div class="rowlist">
                  ${automation.hooks.map(
                    (h) => html`
                      <div class="row" style="grid-template-columns:minmax(0,1fr) auto">
                        <div style="min-width:0">
                          <div class="row__key">${h.event ?? h.id}</div>
                          <div class="row__sub">${h.summary ?? h.policy ?? ""}</div>
                        </div>
                        ${renderBadge(statusBadge(h.state))}
                      </div>
                    `,
                  )}
                </div>`}
          </div>
        </div>

        ${automation.recovery && automation.recovery.length > 0
          ? html`<div class="card">
              <div class="card__head"><span class="card__title">Recovery</span></div>
              <div class="card__body">
                ${automation.recovery.map((r) => html`<div class="feed__item"><div class="feed__ico feed__ico--warn">${icon("alertTriangle", 13)}</div><div class="feed__text">${r}</div></div>`)}
              </div>
            </div>`
          : ""}
      </div>
    `;
  }

  private renderCronDaemon(cron: CronSnapshot | null): TemplateResult {
    if (!cron) {
      return html`<div class="card">
        <div class="card__head"><span class="card__title">Cron Daemon</span></div>
        <div class="card__body"><div class="empty">Status nicht verfügbar.</div></div>
      </div>`;
    }

    const stateBadge = { ...statusBadge(cronBadgeStatus(cron)), label: cronStateLabel(cron) };

    return html`<div class="card">
      <div class="card__head">
        <span class="card__title">Cron Daemon</span>
        <span class="tag">${cronGateLabel(cron)}</span>
        ${renderBadge(stateBadge)}
      </div>
      <div class="card__body">
        <div class="rowlist">
          <div class="row" style="grid-template-columns:minmax(0,1fr)">
            <div style="min-width:0">
              <div class="row__key">${cronTickSummary(cron)}</div>
              <div class="row__sub">
                lastTick ${relativeTime(cron.daemon?.lastTickAt)} · nextTick ${relativeUntil(cron.daemon?.nextTickAt)}
              </div>
              <div class="row__sub">cursor ${cronCursorLabel(cron)}</div>
              <div class="row__sub">gate ${cron.gate.envKey} · ${cron.gate.reason}</div>
            </div>
          </div>
          <div class="row" style="grid-template-columns:minmax(0,1fr)">
            <div class="row__sub">
              safety: agentExecuted=${String(cron.safety.agentExecuted)} ·
              outboundSent=${String(cron.safety.outboundSent)} ·
              wroteLiveRun=${String(cron.safety.wroteLiveRun)} · run-records terminal shadow
            </div>
          </div>
        </div>
      </div>
    </div>`;
  }
}

customElements.define("neon-cron", NeonCron);
