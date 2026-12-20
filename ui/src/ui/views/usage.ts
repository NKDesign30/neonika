// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { html, type TemplateResult } from "lit";
import { i18n, t, tCount, type Locale } from "../../i18n/index.js";
import { fmtNumber, fmtTokens } from "../format.js";
import { neonClient } from "../gateway.js";
import { icon, type IconName } from "../icons.js";
import { NeonView } from "../components/state-pane.js";

// Usage over GET /api/neon-usage (token sums per agent and channel) plus the
// run outcome totals from /api/neon-sessions. Cost stays out: the harness
// reports no monetary figure.

export interface TokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface UsageSnapshot {
  readonly state: "ready" | "empty";
  readonly runCount: number;
  readonly tokens: TokenTotals;
  readonly byAgent: readonly { readonly agentId: string; readonly runCount: number; readonly tokens: TokenTotals }[];
  readonly byChannel: readonly { readonly channel: string; readonly runCount: number; readonly tokens: TokenTotals }[];
}

interface SessionsTotals {
  readonly completedRuns: number;
  readonly failedRuns: number;
  readonly suppressedDeliveries: number;
}

export interface UsageViewData {
  readonly usage: UsageSnapshot;
  readonly sessions: { readonly totals: SessionsTotals };
}

function renderBreakdownList(
  title: string,
  rows: readonly { readonly key: string; readonly runCount: number; readonly tokens: TokenTotals }[],
  locale: Locale,
): TemplateResult {
  return html`
    <div class="card">
      <div class="card__head"><span class="card__title">${title}</span></div>
      <div class="card__body">
        ${rows.length === 0
          ? html`<div class="empty">${t("state.empty")}</div>`
          : html`<div class="rowlist">
              ${rows.map(
                (row) => html`
                  <div class="row" style="grid-template-columns:minmax(0,1fr) auto auto">
                    <span class="row__key">${row.key}</span>
                    <span class="cellmuted">${tCount("usage.runCount", row.runCount, fmtNumber(row.runCount, locale))}</span>
                    <span class="cellmuted usage__tokens">${fmtTokens(row.tokens.totalTokens)}</span>
                  </div>
                `,
              )}
            </div>`}
      </div>
    </div>
  `;
}

export function renderUsage(data: UsageViewData, onRefresh: () => void, locale: Locale): TemplateResult {
  const usage = data.usage;
  const totals = data.sessions.totals;
  const tiles: ReadonlyArray<{ readonly label: string; readonly icon: IconName; readonly value: string }> = [
    { label: t("usage.tokensTotal"), icon: "coins", value: fmtNumber(usage.tokens.totalTokens, locale) },
    { label: t("usage.tokensIn"), icon: "arrowUpRight", value: fmtNumber(usage.tokens.inputTokens, locale) },
    { label: t("usage.tokensOut"), icon: "send", value: fmtNumber(usage.tokens.outputTokens, locale) },
    { label: t("usage.runs"), icon: "fileText", value: fmtNumber(usage.runCount, locale) },
  ];
  const breakdown: ReadonlyArray<{ readonly label: string; readonly value: number; readonly tone: string }> = [
    { label: t("usage.completed"), value: totals.completedRuns, tone: "ok" },
    { label: t("usage.failed"), value: totals.failedRuns, tone: "error" },
    { label: t("usage.suppressed"), value: totals.suppressedDeliveries, tone: "muted" },
  ];
  const max = Math.max(1, ...breakdown.map((entry) => entry.value));

  return html`
    <div class="page">
      <div class="page__head">
        <div>
          <h1 class="page__title">${t("tabs.usage")}</h1>
          <p class="page__sub">
            ${t("usage.sub", {
              runs: tCount("usage.runCount", usage.runCount, fmtNumber(usage.runCount, locale)),
              tokens: fmtNumber(usage.tokens.totalTokens, locale),
            })}
          </p>
        </div>
        <button class="btn btn--sm" @click=${onRefresh}>${icon("refresh", 13)} ${t("common.refresh")}</button>
      </div>

      <section class="insights">
        ${tiles.map(
          (tile) => html`
            <div class="tile">
              <div class="tile__label">${icon(tile.icon, 12)} ${tile.label}</div>
              <div class="tile__value">${tile.value}</div>
            </div>
          `,
        )}
      </section>

      <div class="cols cols--even">
        ${renderBreakdownList(
          t("usage.byAgent"),
          usage.byAgent.map((row) => ({ key: `@${row.agentId}`, runCount: row.runCount, tokens: row.tokens })),
          locale,
        )}
        ${renderBreakdownList(
          t("usage.byChannel"),
          usage.byChannel.map((row) => ({ key: row.channel, runCount: row.runCount, tokens: row.tokens })),
          locale,
        )}
      </div>

      <div class="card">
        <div class="card__head"><span class="card__title">${t("usage.runBreakdown")}</span></div>
        <div class="card__body" style="padding:16px">
          <div class="bd">
            ${breakdown.map(
              (entry) => html`
                <div class="bd__row">
                  <span class="bd__label">${entry.label}</span>
                  <div class="bd__track"><div class=${`bd__fill bd__fill--${entry.tone}`} style=${`width:${(entry.value / max) * 100}%`}></div></div>
                  <span class="bd__val">${fmtNumber(entry.value, locale)}</span>
                </div>
              `,
            )}
          </div>
        </div>
      </div>
    </div>
  `;
}

export class NeonUsage extends NeonView<UsageViewData> {
  protected override pollIntervalMs(): number {
    return 60_000;
  }

  protected async load(signal: AbortSignal): Promise<UsageViewData> {
    const [usage, sessions] = await Promise.all([
      neonClient.usage<UsageSnapshot>({ signal }),
      neonClient.sessions<{ totals: SessionsTotals }>({ signal }),
    ]);
    return { usage, sessions };
  }

  protected renderData(data: UsageViewData): TemplateResult {
    return renderUsage(data, () => void this.reload(), i18n.getLocale());
  }
}

customElements.define("neon-usage", NeonUsage);
