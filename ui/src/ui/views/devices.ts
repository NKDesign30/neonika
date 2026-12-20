// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { html, type TemplateResult } from "lit";
import { i18n, t, tCount, tOr, type Locale } from "../../i18n/index.js";
import { renderBadge, statusBadge } from "../badges.js";
import { fmtClock, fmtDateTime, fmtNumber, fmtRelative, referenceNow } from "../format.js";
import { neonClient } from "../gateway.js";
import { icon } from "../icons.js";
import { NeonView } from "../components/state-pane.js";

// Devices over GET /api/neon-nodes/devices: paired devices with their
// sessions, scopes, expiry and last poll. Read-only; no revoke endpoint exists.

export type DeviceSessionState = "active" | "expired";

export interface DeviceSession {
  readonly sessionId: string;
  readonly state: DeviceSessionState;
  readonly role: string;
  readonly grantedScopes: readonly string[];
  readonly blockedScopes: readonly { readonly scope: string; readonly reason: string }[];
  readonly acceptedAt: string;
  readonly expiresAt: string;
  readonly lastContactAt?: string;
}

export interface DeviceEntry {
  readonly deviceId: string;
  readonly displayName: string;
  readonly state: DeviceSessionState;
  readonly lastContactAt?: string;
  readonly sessions: readonly DeviceSession[];
}

export interface DeviceOverview {
  readonly state: "empty" | "active" | "inactive";
  readonly generatedAt: string;
  readonly totals: {
    readonly devices: number;
    readonly activeDevices: number;
    readonly sessions: number;
    readonly activeSessions: number;
    readonly expiredSessions: number;
  };
  readonly contactWindow: {
    readonly state: "read" | "missing" | "unreadable";
    readonly polls: number;
    readonly since?: string;
    readonly truncated: boolean;
  };
  readonly devices: readonly DeviceEntry[];
}

// The session that speaks for the device: the newest active one, else the newest.
export function currentSession(device: DeviceEntry): DeviceSession | undefined {
  return device.sessions.find((session) => session.state === "active") ?? device.sessions[0];
}

export function contactLabel(device: DeviceEntry, overview: DeviceOverview, locale: Locale, nowMs: number): string {
  if (device.lastContactAt) return fmtRelative(device.lastContactAt, locale, nowMs);
  if (overview.contactWindow.state === "read" && overview.contactWindow.since) {
    return t("devices.noContact", { time: fmtDateTime(overview.contactWindow.since, locale) });
  }
  return t("devices.noContactWindow");
}

function contactWindowNote(overview: DeviceOverview, locale: Locale): string {
  if (overview.contactWindow.state === "missing") return t("devices.windowMissing");
  if (overview.contactWindow.state === "unreadable") return t("devices.windowUnreadable");
  return overview.contactWindow.since
    ? t("devices.contactSince", { time: fmtClock(overview.contactWindow.since, locale) })
    : "";
}

function renderDevice(device: DeviceEntry, overview: DeviceOverview, locale: Locale, nowMs: number): TemplateResult {
  const session = currentSession(device);
  const expired = device.sessions.filter((entry) => entry.state === "expired").length;
  const badge = { ...statusBadge(device.state === "active" ? "active" : "idle"), label: tOr(`devices.state.${device.state}`, device.state) };
  return html`
    <div class="nodecard" data-device=${device.deviceId}>
      <div class="nodecard__head">
        <div class="nodecard__ico">${icon("devices", 18)}</div>
        <div style="min-width:0;flex:1">
          <div class="nodecard__name">${device.displayName}</div>
          <div class="nodecard__role">${device.deviceId}</div>
        </div>
        ${renderBadge(badge)}
      </div>
      <div class="rowlist">
        <div class="row device__row">
          <span class="row__sub">${t("devices.lastContact")}</span>
          <span class="cellmuted" title=${device.lastContactAt ? fmtDateTime(device.lastContactAt, locale) : ""}>
            ${contactLabel(device, overview, locale, nowMs)}
          </span>
        </div>
        ${session
          ? html`
              <div class="row device__row">
                <span class="row__sub">${t("devices.expires")}</span>
                <span class="cellmuted" title=${fmtDateTime(session.expiresAt, locale)}>${fmtRelative(session.expiresAt, locale, nowMs)}</span>
              </div>
              <div class="row device__row">
                <span class="row__sub">${t("devices.role")}</span>
                <span class="cellmuted">${session.role}</span>
              </div>
            `
          : ""}
      </div>
      ${session
        ? html`<div class="device__scopes">
            ${session.grantedScopes.map((scope) => html`<span class="tag">${scope}</span>`)}
            ${session.blockedScopes.map(
              (blocked) => html`<span class="tag tag--warn" title=${blocked.reason}>${blocked.scope} · ${t("devices.blocked")}</span>`,
            )}
          </div>`
        : ""}
      <div class="nodecard__foot">
        <span title=${session ? fmtDateTime(session.acceptedAt, locale) : ""}>
          ${session ? `${t("devices.paired")} ${fmtRelative(session.acceptedAt, locale, nowMs)}` : ""}
        </span>
        <span>${expired > 0 ? tCount("devices.expiredSessions", expired, fmtNumber(expired, locale)) : ""}</span>
      </div>
    </div>
  `;
}

export function renderDeviceOverview(
  overview: DeviceOverview,
  onRefresh: () => void,
  locale: Locale,
  nowMs: number = Date.parse(referenceNow()),
): TemplateResult {
  const note = contactWindowNote(overview, locale);
  return html`
    <div class="page">
      <div class="page__head">
        <div>
          <h1 class="page__title">${t("tabs.devices")}</h1>
          <p class="page__sub">
            ${t("devices.sub", {
              active: fmtNumber(overview.totals.activeDevices, locale),
              total: fmtNumber(overview.totals.devices, locale),
              sessions: tCount("devices.sessionCount", overview.totals.sessions, fmtNumber(overview.totals.sessions, locale)),
            })}${note ? html` · <span>${note}</span>` : ""}
          </p>
        </div>
        <button class="btn btn--sm" @click=${onRefresh}>${icon("refresh", 13)} ${t("common.refresh")}</button>
      </div>

      ${overview.devices.length === 0
        ? html`<div class="card"><div class="empty">${t("devices.empty")}</div></div>`
        : html`<div class="nodegrid">${overview.devices.map((device) => renderDevice(device, overview, locale, nowMs))}</div>`}
    </div>
  `;
}

export class NeonDevices extends NeonView<DeviceOverview> {
  protected override pollIntervalMs(): number {
    return 30_000;
  }

  protected load(signal: AbortSignal): Promise<DeviceOverview> {
    return neonClient.devices<DeviceOverview>({ signal });
  }

  protected renderData(data: DeviceOverview): TemplateResult {
    return renderDeviceOverview(data, () => void this.reload(), i18n.getLocale());
  }
}

customElements.define("neon-devices", NeonDevices);
