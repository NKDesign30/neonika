// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { html, type TemplateResult } from "lit";
import { state } from "lit/decorators.js";
import { i18n, t, tOr, type Locale } from "../../i18n/index.js";
import { renderBadge, statusBadge } from "../badges.js";
import { fmtDateTime, fmtNumber, fmtRelative, referenceNow } from "../format.js";
import { neonClient } from "../gateway.js";
import { icon } from "../icons.js";
import { NeonView } from "../components/state-pane.js";

// Approval inbox over GET /api/neon-approvals. Read-only: the gateway has no
// owner-checked decision endpoint, so decisions stay in Discord and the CLI.

export type ApprovalSource = "delivery" | "runner-service" | "node-action" | "plan";
export type ApprovalState = "open" | "expired" | "done";
export type ApprovalFilter = ApprovalState | "all";

export interface ApprovalItem {
  readonly id: string;
  readonly source: ApprovalSource;
  readonly state: ApprovalState;
  readonly status: string;
  readonly subject: string;
  readonly preview?: string;
  readonly agentId?: string;
  readonly deviceId?: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly expiresAt?: string;
}

export interface ApprovalInbox {
  readonly state: "ready" | "empty";
  readonly generatedAt: string;
  readonly totals: { readonly items: number; readonly open: number; readonly expired: number; readonly done: number };
  readonly sources: readonly { readonly source: ApprovalSource; readonly state: "ready" | "unreadable"; readonly items: number }[];
  readonly items: readonly ApprovalItem[];
}

const FILTERS: readonly ApprovalFilter[] = ["open", "expired", "done", "all"];
const NEGATIVE_DECISIONS = new Set(["reject", "discarded"]);

export function filterApprovals(items: readonly ApprovalItem[], filter: ApprovalFilter): readonly ApprovalItem[] {
  return filter === "all" ? items : items.filter((item) => item.state === filter);
}

// Badge colour follows the outcome: waiting = warn, negative decision = error,
// positive decision = brand, expired = neutral.
export function approvalBadgeTone(item: ApprovalItem): string {
  if (item.state === "open") return "pending";
  if (item.state === "expired") return "idle";
  return NEGATIVE_DECISIONS.has(item.status) ? "error" : "done";
}

function filterCount(inbox: ApprovalInbox, filter: ApprovalFilter): number {
  return filter === "all" ? inbox.totals.items : inbox.totals[filter];
}

function filterLabel(filter: ApprovalFilter): string {
  return t(`approvals.${filter}`);
}

function sourceLabel(source: ApprovalSource): string {
  return tOr(`approvals.source.${source}`, source);
}

function renderClosedCell(item: ApprovalItem, locale: Locale, nowMs: number): TemplateResult {
  if (item.decidedAt) {
    return html`<span class="cellmuted" title=${fmtDateTime(item.decidedAt, locale)}>${fmtRelative(item.decidedAt, locale, nowMs)}</span>`;
  }
  if (item.expiresAt) {
    // Expired: the badge names the state, the cell only says when.
    const when = fmtRelative(item.expiresAt, locale, nowMs);
    return html`<span class="cellmuted" title=${fmtDateTime(item.expiresAt, locale)}>
      ${item.state === "expired" ? when : t("approvals.expiresIn", { time: when })}
    </span>`;
  }
  return html`<span class="cellmuted">—</span>`;
}

function renderRow(item: ApprovalItem, locale: Locale, nowMs: number): TemplateResult {
  const meta = [item.agentId ? `@${item.agentId}` : "", item.deviceId ?? ""].filter((part) => part.length > 0).join(" · ");
  // An expired item still carries its store's "pending"; the inbox says what it is now.
  const statusKey = item.state === "expired" ? "expired" : item.status;
  const badge = { ...statusBadge(approvalBadgeTone(item)), label: tOr(`approvals.status.${statusKey}`, item.status) };
  return html`
    <tr data-approval=${item.id}>
      <td><span class="cellkey">${sourceLabel(item.source)}</span></td>
      <td class="approval__item">
        <div class="approval__preview">${item.preview ?? item.subject}</div>
        <div class="approval__meta">
          <span class="tag">${item.subject}</span>
          ${meta ? html`<span class="cellmuted">${meta}</span>` : ""}
        </div>
      </td>
      <td>${renderBadge(badge)}</td>
      <td class="num"><span class="cellmuted" title=${fmtDateTime(item.createdAt, locale)}>${fmtRelative(item.createdAt, locale, nowMs)}</span></td>
      <td class="num">${renderClosedCell(item, locale, nowMs)}</td>
    </tr>
  `;
}

export function renderApprovalInbox(
  inbox: ApprovalInbox,
  filter: ApprovalFilter,
  onFilter: (filter: ApprovalFilter) => void,
  onRefresh: () => void,
  locale: Locale,
  nowMs: number = Date.parse(referenceNow()),
): TemplateResult {
  const rows = filterApprovals(inbox.items, filter);
  const unreadable = inbox.sources.filter((source) => source.state === "unreadable");
  return html`
    <div class="page">
      <div class="page__head">
        <div>
          <h1 class="page__title">${t("tabs.approvals")}</h1>
          <p class="page__sub">
            ${t("approvals.sub", {
              open: fmtNumber(inbox.totals.open, locale),
              expired: fmtNumber(inbox.totals.expired, locale),
              done: fmtNumber(inbox.totals.done, locale),
            })}
          </p>
        </div>
        <button class="btn btn--sm" @click=${onRefresh}>${icon("refresh", 13)} ${t("common.refresh")}</button>
      </div>

      <div class="filterbar">
        <div class="seg" role="group" aria-label=${t("approvals.colStatus")}>
          ${FILTERS.map(
            (option) => html`<button
              class=${"seg__btn" + (option === filter ? " seg__btn--active" : "")}
              aria-pressed=${option === filter ? "true" : "false"}
              @click=${() => onFilter(option)}
            >
              ${filterLabel(option)} <span class="seg__count">${fmtNumber(filterCount(inbox, option), locale)}</span>
            </button>`,
          )}
        </div>
        ${unreadable.map(
          (source) => html`<span class="inline-warn">${icon("alertTriangle", 12)} ${t("approvals.unreadable", { source: sourceLabel(source.source) })}</span>`,
        )}
      </div>

      <div class="card">
        <div class="tablewrap">
          <table class="dtable">
            <thead>
              <tr>
                <th style="width:14%">${t("approvals.colSource")}</th>
                <th>${t("approvals.colItem")}</th>
                <th style="width:14%">${t("approvals.colStatus")}</th>
                <th class="num" style="width:12%">${t("approvals.colCreated")}</th>
                <th class="num" style="width:16%">${t("approvals.colClosed")}</th>
              </tr>
            </thead>
            <tbody>
              ${rows.length === 0
                ? html`<tr><td colspan="5"><div class="empty">${filter === "open" ? t("approvals.emptyOpen") : t("approvals.empty")}</div></td></tr>`
                : rows.map((item) => renderRow(item, locale, nowMs))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

export class NeonApprovals extends NeonView<ApprovalInbox> {
  @state() private filter: ApprovalFilter = "open";

  protected override pollIntervalMs(): number {
    return 15_000;
  }

  protected load(signal: AbortSignal): Promise<ApprovalInbox> {
    return neonClient.approvals<ApprovalInbox>({ signal });
  }

  protected renderData(data: ApprovalInbox): TemplateResult {
    return renderApprovalInbox(
      data,
      this.filter,
      (filter) => {
        this.filter = filter;
      },
      () => void this.reload(),
      i18n.getLocale(),
    );
  }
}

customElements.define("neon-approvals", NeonApprovals);
