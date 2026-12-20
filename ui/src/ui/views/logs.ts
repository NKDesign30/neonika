// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { html, type PropertyValues, type TemplateResult } from "lit";
import { state } from "lit/decorators.js";
import { i18n, t, tOr, type Locale } from "../../i18n/index.js";
import { fmtClock, fmtDateTime, fmtNumber, fmtRelative, referenceNow } from "../format.js";
import { neonClient } from "../gateway.js";
import { icon } from "../icons.js";
import { NeonView } from "../components/state-pane.js";

// Service log tail over GET /api/neon-logs: the catalog of allowlisted sources
// (the runtime and node-runner log files), then the redacted tail of one. Only
// sources whose service runs on this host and that were written within 24
// hours are live; files of stopped or uninstalled services stay folded away and
// never carry the live label.

export type LogLevel = "error" | "warn";
export type LogLevelFilter = "all" | "problems" | "errors";
export type LogServiceState = "running" | "idle" | "not-loaded" | "unknown";

export interface LogSource {
  readonly id: string;
  readonly label: string;
  readonly stream: "stdout" | "stderr";
}

export interface LogCatalogEntry extends LogSource {
  readonly available: boolean;
  readonly serviceState: LogServiceState;
  readonly lastWrittenAt?: string;
  readonly live: boolean;
}

export interface LogCatalog {
  readonly state: "ready";
  readonly generatedAt: string;
  readonly defaultLines: number;
  readonly maxLines: number;
  readonly staleAfterMs: number;
  readonly services: readonly LogCatalogEntry[];
}

export interface LogLine {
  readonly text: string;
  readonly at?: string;
  readonly level?: LogLevel;
}

export interface LogTail {
  readonly state: "ready" | "unavailable";
  readonly generatedAt: string;
  readonly service: LogSource;
  readonly reason?: string;
  readonly requestedLines: number;
  readonly truncated: boolean;
  readonly lastWrittenAt?: string;
  readonly stale: boolean;
  readonly lines: readonly LogLine[];
}

export interface LogViewData {
  readonly catalog: LogCatalog;
  readonly tail: LogTail | null;
}

export interface LogViewState {
  readonly service: string | null;
  readonly level: LogLevelFilter;
  readonly query: string;
  readonly paused: boolean;
  readonly showStale: boolean;
}

export interface LogViewHandlers {
  readonly onService: (id: string) => void;
  readonly onLevel: (level: LogLevelFilter) => void;
  readonly onQuery: (query: string) => void;
  readonly onTogglePause: () => void;
  readonly onToggleStale: () => void;
  readonly onRefresh: () => void;
  readonly onScroll: (event: Event) => void;
}

const LEVEL_FILTERS: readonly LogLevelFilter[] = ["all", "problems", "errors"];
const LEVEL_FILTER_KEYS: Readonly<Record<LogLevelFilter, string>> = {
  all: "logs.levelAll",
  problems: "logs.levelProblems",
  errors: "logs.levelErrors",
};
const CATALOG_REFRESH_MS = 60_000;

export function logSourceLabel(source: LogSource): string {
  return source.stream === "stderr" ? `${source.label} · ${t("logs.stderr")}` : source.label;
}

export function liveLogSources(catalog: LogCatalog): readonly LogCatalogEntry[] {
  return catalog.services.filter((source) => source.available && source.live);
}

export function staleLogSources(catalog: LogCatalog): readonly LogCatalogEntry[] {
  return catalog.services.filter((source) => source.available && !source.live);
}

// Keeps the chosen source while it is offered; otherwise the first live one.
// A stale source is never picked on its own.
export function resolveLogSource(catalog: LogCatalog, chosen: string | null, showStale: boolean): string | null {
  const offered = showStale ? [...liveLogSources(catalog), ...staleLogSources(catalog)] : liveLogSources(catalog);
  if (chosen && offered.some((source) => source.id === chosen)) return chosen;
  return liveLogSources(catalog)[0]?.id ?? null;
}

// Dropdown entry for a stale source: name and age. Whether its service runs
// here goes into the status line once the source is picked.
export function staleSourceLabel(source: LogCatalogEntry, locale: Locale, nowMs: number): string {
  const age = source.lastWrittenAt ? fmtRelative(source.lastWrittenAt, locale, nowMs) : t("logs.neverWritten");
  return `${logSourceLabel(source)} · ${age}`;
}

function sourceLocation(source: LogCatalogEntry | undefined): string {
  return source?.serviceState === "not-loaded" ? t("logs.notOnHost") : "";
}

export function filterLogLines(lines: readonly LogLine[], level: LogLevelFilter, query: string): readonly LogLine[] {
  const needle = query.trim().toLowerCase();
  return lines.filter((line) => {
    if (level === "errors" && line.level !== "error") return false;
    if (level === "problems" && line.level !== "error" && line.level !== "warn") return false;
    return needle === "" || line.text.toLowerCase().includes(needle);
  });
}

interface LogColumns {
  readonly time: boolean;
  readonly level: boolean;
}

// Runtime log files often carry neither time nor level: drop empty columns
// instead of leaving a blank gutter in front of every line.
export function logColumns(lines: readonly LogLine[]): LogColumns {
  return { time: lines.some((line) => line.at !== undefined), level: lines.some((line) => line.level !== undefined) };
}

function renderLine(line: LogLine, columns: LogColumns, locale: Locale): TemplateResult {
  const level = line.level ?? "";
  return html`<div class="logline logline--tail">
    ${columns.time
      ? html`<span class="logline__t" title=${line.at ? fmtDateTime(line.at, locale) : ""}>${line.at ? fmtClock(line.at, locale) : ""}</span>`
      : ""}
    ${columns.level ? html`<span class=${"logline__lvl" + (level ? ` logline__lvl--${level}` : "")}>${level}</span>` : ""}
    <span class="logline__msg">${line.text}</span>
  </div>`;
}

function renderTailBody(
  data: LogViewData,
  view: LogViewState,
  visible: readonly LogLine[],
  handlers: LogViewHandlers,
  locale: Locale,
): TemplateResult {
  const tail = data.tail;
  if (!tail) {
    const stale = staleLogSources(data.catalog).length;
    return html`<div class="empty empty--rich">
      <div class="empty__title">${t("logs.noLiveSources")}</div>
      ${stale > 0 && !view.showStale
        ? html`<button class="btn btn--sm" @click=${handlers.onToggleStale}>${t("logs.showStale", { count: fmtNumber(stale, locale) })}</button>`
        : ""}
    </div>`;
  }
  if (tail.state === "unavailable") {
    return html`<div class="empty empty--rich">
      <div class="empty__icon">${icon("alertTriangle", 16)}</div>
      <div class="empty__title">${tOr(`logs.reason.${tail.reason ?? ""}`, tail.reason ?? "")}</div>
    </div>`;
  }
  if (tail.lines.length === 0) {
    return html`<div class="empty">${t("logs.empty")}</div>`;
  }
  const columns = logColumns(tail.lines);
  const columnClass = `logwrap--cols-${columns.time ? "t" : ""}${columns.level ? "l" : ""}m`;
  return html`<div class=${`logwrap logwrap--tail ${columnClass} scrolly`} role="log" aria-live="off" @scroll=${handlers.onScroll}>
    ${tail.truncated ? html`<div class="logwrap__note">${t("logs.olderNotLoaded")}</div>` : ""}
    ${visible.length === 0
      ? html`<div class="empty empty--inline">${t("logs.noMatch")}</div>`
      : visible.map((line) => renderLine(line, columns, locale))}
  </div>`;
}

// Live needs both: written within 24 hours (the tail) and a service running
// here (the catalog). A fresh file whose service is not loaded is not live.
function isLiveTail(tail: LogTail, source: LogCatalogEntry | undefined): boolean {
  return tail.state === "ready" && !tail.stale && source?.live !== false;
}

function renderStatus(data: LogViewData, view: LogViewState, visible: readonly LogLine[], locale: Locale, nowMs: number): TemplateResult {
  const tail = data.tail;
  if (!tail) return html``;
  const source = data.catalog.services.find((entry) => entry.id === view.service);
  const label = source ? logSourceLabel(source) : logSourceLabel(tail.service);
  if (tail.state === "unavailable") {
    // Nothing was read: neither live nor stale can be claimed.
    return html`<span class="dot dot--idle" aria-hidden="true"></span> ${label}`;
  }
  const counts = html` · ${t("logs.shown", { shown: fmtNumber(visible.length, locale), total: fmtNumber(tail.lines.length, locale) })}`;
  if (!isLiveTail(tail, source)) {
    const written = tail.lastWrittenAt
      ? t("logs.lastWritten", { time: fmtRelative(tail.lastWrittenAt, locale, nowMs) })
      : t("logs.neverWritten");
    const location = sourceLocation(source);
    return html`<span class="dot dot--idle" aria-hidden="true"></span>
      ${tail.stale ? html`<span class="logs__stale">${t("logs.stale")}</span> · ` : ""}${label} ·
      <span title=${fmtDateTime(tail.lastWrittenAt, locale)}>${written}</span>${location ? ` · ${location}` : ""}${counts}`;
  }
  return html`<span class=${"dot" + (view.paused ? " dot--idle" : " dot--pulse")} aria-hidden="true"></span>
    ${view.paused ? t("logs.paused") : t("logs.live")} · ${label}${counts}`;
}

export function renderLogTail(
  data: LogViewData,
  view: LogViewState,
  handlers: LogViewHandlers,
  locale: Locale,
  nowMs: number = Date.parse(referenceNow()),
): TemplateResult {
  const live = liveLogSources(data.catalog);
  const stale = staleLogSources(data.catalog);
  const tail = data.tail;
  const visible = tail ? filterLogLines(tail.lines, view.level, view.query) : [];
  // A paused view keeps its resume button after its source stopped being
  // live; without it polling would stay off with no way back.
  const showPause = view.paused || (tail !== null && isLiveTail(tail, data.catalog.services.find((entry) => entry.id === view.service)));
  return html`
    <div class="page">
      <div class="page__head">
        <div>
          <h1 class="page__title">${t("tabs.logs")}</h1>
          <p class="page__sub">${renderStatus(data, view, visible, locale, nowMs)}</p>
        </div>
        <div class="page__actions">
          ${showPause
            ? html`<button class="btn btn--sm" aria-pressed=${view.paused ? "true" : "false"} @click=${handlers.onTogglePause}>
                ${icon(view.paused ? "play" : "pause", 13)} ${view.paused ? t("logs.resume") : t("logs.pause")}
              </button>`
            : ""}
          <button class="btn btn--sm" @click=${handlers.onRefresh}>${icon("refresh", 13)} ${t("common.refresh")}</button>
        </div>
      </div>

      <div class="filterbar">
        <select
          class="select select--compact"
          aria-label=${t("logs.source")}
          .value=${view.service ?? ""}
          ?disabled=${live.length === 0 && !view.showStale}
          @change=${(event: Event) => handlers.onService((event.target as HTMLSelectElement).value)}
        >
          ${live.map((source) => html`<option value=${source.id} ?selected=${source.id === view.service}>${logSourceLabel(source)}</option>`)}
          ${view.showStale && stale.length > 0
            ? html`<optgroup label=${t("logs.staleGroup")}>
                ${stale.map(
                  (source) => html`<option value=${source.id} ?selected=${source.id === view.service}>${staleSourceLabel(source, locale, nowMs)}</option>`,
                )}
              </optgroup>`
            : ""}
        </select>
        ${stale.length > 0
          ? html`<button class="btn btn--sm" aria-pressed=${view.showStale ? "true" : "false"} @click=${handlers.onToggleStale}>
              ${view.showStale ? t("logs.hideStale") : t("logs.showStale", { count: fmtNumber(stale.length, locale) })}
            </button>`
          : ""}
        <div class="seg" role="group" aria-label=${t("logs.levelAll")}>
          ${LEVEL_FILTERS.map(
            (level) => html`<button
              class=${"seg__btn" + (level === view.level ? " seg__btn--active" : "")}
              aria-pressed=${level === view.level ? "true" : "false"}
              @click=${() => handlers.onLevel(level)}
            >
              ${t(LEVEL_FILTER_KEYS[level])}
            </button>`,
          )}
        </div>
        <label class="field">
          ${icon("filter", 13)}
          <input
            type="search"
            aria-label=${t("logs.filter")}
            placeholder=${t("logs.filter")}
            .value=${view.query}
            @input=${(event: Event) => handlers.onQuery((event.target as HTMLInputElement).value)}
            style="width:200px"
          />
        </label>
      </div>

      <div class="card">${renderTailBody(data, view, visible, handlers, locale)}</div>
    </div>
  `;
}

export class NeonLogs extends NeonView<LogViewData> {
  @state() private service: string | null = null;
  @state() private level: LogLevelFilter = "all";
  @state() private query = "";
  @state() private paused = false;
  @state() private showStale = false;
  private forceLoad = false;
  private stickToBottom = true;
  private catalog: { readonly value: LogCatalog; readonly atMs: number } | null = null;

  protected override pollIntervalMs(): number {
    return 4_000;
  }

  protected async load(signal: AbortSignal): Promise<LogViewData> {
    // Paused: keep what is on screen and send no request until resumed.
    if (this.paused && this.data && !this.forceLoad) return this.data;
    const force = this.forceLoad;
    this.forceLoad = false;

    const nowMs = Date.now();
    if (force || !this.catalog || nowMs - this.catalog.atMs > CATALOG_REFRESH_MS) {
      this.catalog = { value: await neonClient.logs<LogCatalog>({ signal }), atMs: nowMs };
    }
    const catalog = this.catalog.value;
    const service = resolveLogSource(catalog, this.service, this.showStale);
    this.service = service;
    const tail = service ? await neonClient.logs<LogTail>({ signal, service, lines: catalog.defaultLines }) : null;
    return { catalog, tail };
  }

  protected override updated(changed: PropertyValues): void {
    super.updated(changed);
    if (!this.stickToBottom) return;
    const wrap = this.querySelector<HTMLElement>(".logwrap--tail");
    if (wrap) wrap.scrollTop = wrap.scrollHeight;
  }

  private readonly handlers: LogViewHandlers = {
    onService: (id) => {
      this.service = id;
      this.stickToBottom = true;
      this.forceLoad = true;
      void this.reload();
    },
    onLevel: (level) => {
      this.level = level;
    },
    onQuery: (query) => {
      this.query = query;
    },
    onTogglePause: () => {
      this.paused = !this.paused;
      if (!this.paused) {
        this.stickToBottom = true;
        void this.reload();
      }
    },
    onToggleStale: () => {
      this.showStale = !this.showStale;
      this.forceLoad = true;
      void this.reload();
    },
    onRefresh: () => {
      this.forceLoad = true;
      void this.reload();
    },
    onScroll: (event) => {
      const wrap = event.currentTarget as HTMLElement;
      this.stickToBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 24;
    },
  };

  protected renderData(data: LogViewData): TemplateResult {
    return renderLogTail(
      data,
      { service: this.service, level: this.level, query: this.query, paused: this.paused, showStale: this.showStale },
      this.handlers,
      i18n.getLocale(),
    );
  }
}

customElements.define("neon-logs", NeonLogs);
