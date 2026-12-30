// Adapted in part from NK Design's Mission Control for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { html, nothing, type TemplateResult } from "lit";
import { state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { renderBadge, statusBadge } from "../badges.js";
import "../components/run-detail.js";
import { t } from "../../i18n/index.js";
import { collapseConsecutive, fmtInt, relativeTime } from "../format.js";
import { neonClient } from "../gateway.js";
import { icon, type IconName } from "../icons.js";
import { NeonView } from "../components/state-pane.js";

interface ActivityEntry {
  readonly id: string;
  readonly runId: string;
  readonly channel?: string;
  readonly agentId?: string;
  readonly kind: string;
  readonly status?: string;
  readonly title?: string;
  readonly summary?: string;
  readonly startedAt?: string;
  readonly durationMs?: number;
}
interface ActivityRecap {
  readonly conversationId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly channel: string;
  readonly channelId: string;
  readonly threadId?: string;
  readonly updatedAt: string;
  readonly status: "running" | "completed" | "cancelled" | "failed";
  readonly topic: string;
  readonly result?: string;
  readonly failure?: string;
  readonly openTasks: readonly string[];
  readonly openTaskCount: number | null;
}
interface ActivitySnapshot {
  readonly recaps?: readonly ActivityRecap[];
  readonly totals: { readonly entries: number; readonly runs: number; readonly running: number; readonly done: number; readonly errors: number };
  readonly entries: readonly ActivityEntry[];
}

function kindIcon(kind: string): IconName {
  if (kind.includes("tool")) return "zap";
  if (kind.includes("file")) return "fileText";
  if (kind.includes("command")) return "terminal";
  if (kind.includes("token")) return "coins";
  if (kind.includes("message") || kind.includes("assistant")) return "messageSquare";
  if (kind.includes("final") || kind.includes("done")) return "check";
  if (kind.includes("fail") || kind.includes("error")) return "alertTriangle";
  return "activity";
}
function tone(status: string | undefined): string {
  const s = (status ?? "").toLowerCase();
  if (s === "error" || s === "failed") return "err";
  if (s === "done" || s === "completed") return "ok";
  return "brand";
}

export class NeonActivity extends NeonView<ActivitySnapshot> {
  @state() private expanded = false;
  @state() private detail: ActivityRecap | null = null;

  private trigger: HTMLButtonElement | null = null;

  private async closeDetail(): Promise<void> {
    const trigger = this.trigger;
    this.trigger = null;
    this.detail = null;
    await this.updateComplete;
    if (!this.isConnected || this.detail) return;
    const target = trigger?.isConnected ? trigger : this.querySelector<HTMLButtonElement>(".page__head button");
    target?.focus();
  }

  private renderRecaps(chats: readonly ActivityRecap[]): TemplateResult | typeof nothing {
    if (!chats.length) return nothing;
    const visible = this.expanded ? chats : chats.slice(0, 3);
    return html`
      <section class="card" aria-labelledby="recap-heading">
        <div class="card__head">
          <span class="card__title" id="recap-heading">${t("recaps.title")}</span>
          ${chats.length > 3 ? html`
            <button type="button" class="btn btn--sm" aria-expanded=${String(this.expanded)}
              aria-controls="chat-recaps" @click=${() => { this.expanded = !this.expanded; }}>
              ${this.expanded ? t("recaps.less") : t("recaps.all", { count: fmtInt(chats.length) })}
            </button>
          ` : nothing}
        </div>
        <div id="chat-recaps">
          ${repeat(visible, (chat) => chat.conversationId, (chat) => html`
            <button class="recap" type="button" aria-haspopup="dialog" @click=${(event: MouseEvent) => {
              this.trigger = event.currentTarget as HTMLButtonElement;
              this.detail = chat;
            }}>
              <span class="recap__meta">
                ${renderBadge({ ...statusBadge(chat.status), label: t("recaps." + chat.status) })}
                <span class="row__sub">${chat.channel} · ${chat.threadId ?? chat.channelId} · @${chat.agentId}</span>
                <span class="feed__time">${relativeTime(chat.updatedAt)}</span>
              </span>
              <strong class="recap__topic">${chat.topic || chat.conversationId}</strong>
              ${chat.result ? html`<span><b>${t("recaps.result")}</b> ${chat.result}</span>` : nothing}
              ${chat.failure ? html`<span class="recap__error">${chat.failure}</span>` : nothing}
              ${chat.openTaskCount === null ? html`<span>${t("recaps.unavailable")}</span>` :
                chat.openTaskCount ? html`<span><b>${t("recaps.open", { count: fmtInt(chat.openTaskCount) })}</b> ${chat.openTasks.join(" · ")}</span>` : nothing}
            </button>
          `)}
        </div>
      </section>
    `;
  }

  protected load(signal: AbortSignal): Promise<ActivitySnapshot> {
    return neonClient.activity<ActivitySnapshot>({ signal });
  }

  // The "live" pill is honest: refresh the feed every 10s in the background.
  protected override pollIntervalMs(): number {
    return 10_000;
  }

  protected renderData(data: ActivitySnapshot): TemplateResult {
    // Streams emit floods of identical frames — collapse adjacent repeats
    // first, then window, so 40 "Assistant stream" lines cost one slot.
    const groups = collapseConsecutive(data.entries, (e) =>
      [e.runId, e.kind, e.status ?? "", e.title ?? "", e.summary ?? "", e.channel ?? "", e.agentId ?? ""].join("\u0000"),
    ).slice(0, 80);
    return html`
      <div class="page">
        <div class="page__head">
          <div>
            <h1 class="page__title">${t("tabs.activity")}</h1>
            <p class="page__sub">
              ${t("recaps.events", { entries: fmtInt(data.totals.entries), done: fmtInt(data.totals.done), errors: fmtInt(data.totals.errors) })}
            </p>
          </div>
          <button class="btn btn--sm" @click=${() => void this.reload()}>${icon("refresh", 13)} ${t("common.refresh")}</button>
        </div>

        ${this.renderRecaps(data.recaps ?? [])}
        <div class="card">
          <div class="card__head">
            <span class="card__title">${t("overview.liveActivity")}</span>
            <span class="statuspill" style="height:24px;font-size:10px">
              <span class="dot dot--pulse"></span> ${t("common.live")}
            </span>
          </div>
          <div class="card__body">
            ${groups.length === 0
              ? html`<div class="empty">${t("state.empty")}</div>`
              : html`<div class="feed">
                  ${groups.map(({ item: e, count }) => html`
                    <div class="feed__item">
                      <div class=${"feed__ico feed__ico--" + tone(e.status)}>${icon(kindIcon(e.kind), 13)}</div>
                      <div class="feed__body">
                        <div class="feed__text">
                          <em>${e.title ?? e.kind}</em>${e.summary ? html` · ${e.summary}` : ""}
                          ${count > 1 ? html`<span class="mult">× ${fmtInt(count)}</span>` : ""}
                        </div>
                        <div class="row__sub">${e.channel ?? "—"} · ${e.agentId ?? "—"} · ${e.runId}</div>
                      </div>
                      <span class="feed__time">${relativeTime(e.startedAt)}</span>
                    </div>
                  `)}
                </div>`}
          </div>
        </div>
        ${this.detail ? html`<neon-run-detail .runId=${this.detail.runId} .heading=${this.detail.topic}
          @detail-close=${this.closeDetail}></neon-run-detail>` : nothing}
      </div>
    `;
  }
}

customElements.define("neon-activity", NeonActivity);
