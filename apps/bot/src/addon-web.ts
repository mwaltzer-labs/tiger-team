import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { ADDON_FEATURES, ADDON_PRIVACY_ROWS } from "@tiger/core/addon-features";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { contentSecurityPolicy, renderPage } from "@tiger/ui";
import { addonShotsHtml, shotDialogHtml } from "@tiger/ui/addon-shots";
import { escapeHtml } from "@tiger/ui/escape-html";
import {
  allowUpdateKeyUse, authenticateAddonUpdateKey, authenticateGrant, confirmInstallRequest, confirmLinkRequest,
  readInstallRequest, readLinkRequest, readOfficerUploadStatus,
  type OfficerDeviceUploadStatus, type OfficerLatestRaidStatus, type OfficerPersonalUploadSummary, type OfficerUploadStatus,
} from "./domain/addon-sync.ts";
import { applicationSignatures } from "./application-security.ts";
import { addonVisitor, type Audience, type Visitor } from "./addon-visitor.ts";
import { eventSessionCookie, eventSignInPath, type EventAccessEnv } from "./events-access.ts";
import { createStaticPublicDoor, publicNavLinks } from "./public-door.ts";
import { bearer, refusal } from "./addon-http.ts";
import { authenticated, replyWithEtag } from "./addon-api.ts";
import { failureCode } from "./background-failures.ts";
import { findLootGuideSection, LOOT_GUIDE_POLICY_URL, type LootGuideSection } from "./loot-guide-data.ts";
import { HANDBOOK_HTML, HANDBOOK_PATH } from "./officer-handbook.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import {
  downloadFor,
  PLATFORM_LABELS,
  PLATFORMS,
  readManifest,
  type Manifest,
  type ManifestBuilds,
  type Platform,
} from "./addon-manifest.ts";

type AddonWebStores = EventAccessStore | AddonSyncStore;

export interface AddonWebEnv extends EventAccessEnv {
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
}

const tryWeb = <A>(operation: string, thunk: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  tryD1(`addon-web.${operation}`, thunk);

type Builds = ManifestBuilds;

const DOWNLOAD_PATH = /^\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/u;

const RAIDER_FILE = /^\/downloads\/(?:TigerQuartermaster-\d+\.\d+\.\d+\.zip|qm-installer-\d+\.\d+\.\d+-[a-z0-9]+-[a-z0-9]+(?:\.exe|\.zip)?)$/u;

function isMobileUserAgent(userAgent: string): boolean {
  return /android|iphone|ipad|mobile/iu.test(userAgent);
}

export function platformFor(userAgent: string): Platform | null {
  if (/android|iphone|ipad/iu.test(userAgent)) return null;

  if (/windows/iu.test(userAgent)) return "windows-amd64";

  if (/macintosh|mac os x/iu.test(userAgent)) return "darwin-arm64";

  return /linux|x11/iu.test(userAgent) ? "linux-amd64" : null;
}

const UTF8_ENCODER = new TextEncoder();

const ADDON_CONTENT_SECURITY_POLICY = contentSecurityPolicy.replace("script-src 'self' 'unsafe-inline'", "script-src 'self'");

const ADDON_PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": ADDON_CONTENT_SECURITY_POLICY,
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
  "Vary": "Cookie",
} as const;

const GUILD_DAY_KEY = new Intl.DateTimeFormat("en-CA", {
  timeZone: GUILD_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const GUILD_SHORT_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: GUILD_TIME_ZONE,
  month: "short",
  day: "numeric",
});

const GUILD_WEEKDAY = new Intl.DateTimeFormat("en-US", {
  timeZone: GUILD_TIME_ZONE,
  weekday: "long",
});

const GUILD_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: GUILD_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});

function previousCalendarDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);

  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) - 1)).toISOString().slice(0, 10);
}

function parseInstant(iso: string): Date | null {
  const ms = Date.parse(iso);

  return Number.isFinite(ms) ? new Date(ms) : null;
}

function formatGuildShortDate(iso: string): string {
  const date = parseInstant(iso);

  return date === null ? iso : GUILD_SHORT_DATE.format(date);
}

function formatGuildTime(iso: string): string {
  const date = parseInstant(iso);

  return date === null ? iso : GUILD_TIME.format(date);
}

function formatGuildWeekday(iso: string): string {
  const date = parseInstant(iso);

  return date === null ? "Recent" : GUILD_WEEKDAY.format(date);
}

function formatGuildDateTime(iso: string, now: string): string {
  const date = parseInstant(iso);
  const nowDate = parseInstant(now);

  if (date === null) return iso;

  const time = GUILD_TIME.format(date);

  if (nowDate !== null) {
    const dayKey = GUILD_DAY_KEY.format(date);
    const todayKey = GUILD_DAY_KEY.format(nowDate);

    if (dayKey === todayKey) return `Today, ${time}`;

    if (dayKey === previousCalendarDate(todayKey)) return `Yesterday, ${time}`;
  }

  return `${GUILD_WEEKDAY.format(date)}, ${GUILD_SHORT_DATE.format(date)}, ${time}`;
}

function lazyHtml(build: () => string): () => string {
  let cached: string | undefined;

  return () => {
    if (cached === undefined) cached = build();

    return cached;
  };
}

function createStaticAddonPage(buildHtml: () => string): (headOnly: boolean) => Response {
  let cachedBytes: Uint8Array<ArrayBuffer> | undefined;

  return (headOnly: boolean): Response => {
    if (headOnly) return new Response(null, { status: 200, headers: ADDON_PAGE_HEADERS });

    if (cachedBytes === undefined) cachedBytes = new Uint8Array(UTF8_ENCODER.encode(buildHtml()));

    return new Response(cachedBytes, { status: 200, headers: ADDON_PAGE_HEADERS });
  };
}

function page(body: string, status = 200): Response {
  return new Response(body, { status, headers: ADDON_PAGE_HEADERS });
}

function addonPage(id: string, title: string, bodyHtml: string, status = 200, lede?: string): Response {
  const nav = publicNavLinks("/addon");

  const options = lede === undefined
    ? { id, title, name: "Tiger Team", back: "Back to the site", wide: true, portal: true, nav, bodyHtml }
    : { id, title, lede, name: "Tiger Team", back: "Back to the site", wide: true, portal: true, nav, bodyHtml };

  return page(renderPage(options), status);
}

function deniedPage(audience: Audience): Response {
  const message = audience === "officer"
    ? "This page is for Tiger Team officers and the GM."
    : "This page is for Tiger Team guild members.";

  const actions = audience === "officer"
    ? `<a class="addon-btn-secondary" href="/addon">Go to the addon page</a>`
    : `<a class="addon-btn-primary" href="/apply">Apply to Tiger Team</a><a class="addon-btn-secondary" href="/">Back to the site</a>`;

  return addonPage("addon-denied", "Not allowed", `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><p>${message}</p><div class="addon-actions">${actions}</div></section>`, 403);
}

function signInRedirect(returnTo: string): Response {
  return new Response(null, { status: 302, headers: { Location: eventSignInPath(returnTo), "Cache-Control": "no-store" } });
}

const ADDON_FEATURE_STYLES = `
.addon-features{max-width:76rem}.addon-features>h2{font-family:var(--font-display);font-weight:700;font-size:var(--text-h2);line-height:1.05;margin-bottom:var(--space-5)}
.addon-tabs:not([hidden]){display:flex;gap:var(--space-6);overflow-x:auto;scrollbar-width:none;border-bottom:1px solid var(--line);margin-bottom:var(--space-8)}
.addon-tab{flex:0 0 auto;min-height:48px;padding:0 var(--space-1);background:none;border:0;border-bottom:3px solid transparent;color:var(--dim);font-family:var(--font-display);font-weight:700;font-size:var(--text-lead);white-space:nowrap;cursor:pointer}
.addon-tab:hover{color:var(--text)}.addon-tab[aria-selected="true"]{color:var(--text);border-bottom-color:var(--accent)}.addon-tab:focus-visible{outline-offset:-3px}
.addon-feature{display:grid;grid-template-columns:minmax(0,24rem) minmax(0,1fr);gap:var(--space-columns);align-items:start}.addon-feature:not(:has(.addon-shots)){grid-template-columns:minmax(0,1fr)}
.addon-feature[hidden]{display:none}.addon-feature+.addon-feature{margin-top:var(--space-section)}.addon-feature h3{font-family:var(--font-display);font-weight:700;font-size:var(--text-lead);margin-bottom:var(--space-3)}
.is-tabbed .addon-feature h3{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.is-tabbed .addon-feature+.addon-feature{margin-top:0}
.addon-subhead{font-family:var(--font-display);font-weight:700;font-size:var(--text-small);letter-spacing:0.02em;color:var(--text);margin:var(--space-4) 0 var(--space-2)}.addon-feature h3+.addon-subhead{margin-top:0}
.addon-privacy-note{color:var(--stone-dim);font-size:var(--text-small);line-height:1.55;max-width:var(--measure);margin:0}
.addon-feature-note{color:var(--dim);font-size:var(--text-small);line-height:1.55;max-width:var(--measure);margin-top:var(--space-3)}
.addon-privacy-matrix{max-width:76rem;margin-top:var(--space-10)}.addon-privacy-matrix>h2{font-family:var(--font-display);font-weight:700;font-size:var(--text-h2);line-height:1.05;margin:0 0 var(--space-3)}.addon-privacy-matrix>.addon-copy{max-width:var(--measure);color:var(--stone-dim);margin:0 0 var(--space-5)}
.addon-privacy-table{width:100%;border-collapse:collapse;font-size:var(--text-small);border:1px solid var(--stone-bevel);background:var(--stone-panel)}
.m .addon-privacy-table thead th,.addon-privacy-table thead th{text-align:left;font-weight:600;color:var(--stone-dim);font-size:var(--text-note);padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--stone-bevel);background:var(--stone-rail)}
.m .addon-privacy-table td,.addon-privacy-table td{padding:var(--space-3) var(--space-4);border-bottom:1px solid var(--stone-bevel);color:var(--stone-dim);vertical-align:top;line-height:1.5}
.m .addon-privacy-table tr:last-child td,.addon-privacy-table tr:last-child td{border-bottom:0}
.m .addon-privacy-table td:first-child,.addon-privacy-table td:first-child{font-weight:600;color:var(--text)}
@media(max-width:860px){.addon-feature{grid-template-columns:minmax(0,1fr);gap:var(--space-6)}}
@media(max-width:700px){
  .m .addon-privacy-table thead,.addon-privacy-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  .m .addon-privacy-table,.addon-privacy-table,.m .addon-privacy-table tbody,.addon-privacy-table tbody{display:block;border:0;background:none}
  .m .addon-privacy-table tr,.addon-privacy-table tr{display:grid;gap:var(--space-2);border:1px solid var(--stone-bevel);background:var(--stone-panel);padding:var(--space-4);margin-bottom:var(--space-3)}
  .m .addon-privacy-table td,.addon-privacy-table td{padding:0;border:0}
  .m .addon-privacy-table td[data-label]::before,.addon-privacy-table td[data-label]::before{content:attr(data-label) ": ";color:var(--text);font-weight:600}
}
@media(max-width:560px){.addon-tabs:not([hidden]){display:grid;grid-template-columns:1fr 1fr;gap:0 var(--space-4);overflow-x:visible;border-bottom:0}.addon-tab{text-align:left;font-size:var(--text-h3);border-bottom:1px solid var(--line);box-shadow:inset 0 -3px 0 transparent}.addon-tab[aria-selected="true"]{border-bottom-color:var(--line);box-shadow:inset 0 -3px 0 var(--accent)}}
`;

const ADDON_PORTAL_STYLES = `
.addon-page{display:flex;flex-direction:column;gap:var(--space-10)}
.addon-portal-wrap{max-width:76rem;display:flex;flex-direction:column;gap:var(--space-6)}
.addon-hero-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:var(--space-6);align-items:stretch}
.addon-card{border:1px solid var(--stone-bevel);background:var(--stone-panel);padding:var(--space-6);display:grid;gap:var(--space-4);align-content:start}
.addon-card-rail{background:var(--stone-rail)}
.addon-card-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:var(--space-2) var(--space-4)}
.addon-card h2{font-family:var(--font-display);font-weight:700;font-size:var(--text-h2);line-height:1.1;letter-spacing:0}
.m .body .addon-card p,.addon-card .addon-copy,.addon-card .addon-get-note,.addon-card .addon-download-primary,.addon-card .addon-other-systems{margin:0}
.addon-card .addon-version-tag{color:var(--stone-dim);font-size:var(--text-note);font-variant-numeric:tabular-nums}
.addon-card .addon-get-note{color:var(--stone-dim);font-size:var(--text-note);line-height:1.5}
.addon-card .addon-download-primary a,.addon-card .addon-download-primary button,.addon-btn-primary{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);min-height:44px;padding:var(--space-3) var(--space-5);background:var(--accent);color:var(--bg);border:1px solid var(--accent);font-weight:600;font-size:var(--text-body);text-decoration:none;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease,transform 120ms var(--ease-out)}
@media(hover:hover) and (pointer:fine){.addon-card .addon-download-primary a:hover,.addon-card .addon-download-primary button:hover,.addon-btn-primary:hover{background:var(--focus-ring);border-color:var(--focus-ring);color:var(--bg)}}
.addon-btn-primary:active{transform:scale(0.97)}
.addon-btn-secondary{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);min-height:44px;padding:var(--space-2) var(--space-4);background:var(--stone-control);color:var(--text);border:1px solid var(--line-link);font-weight:500;font-size:var(--text-small);text-decoration:none;transition:border-color 140ms ease}
@media(hover:hover) and (pointer:fine){.addon-btn-secondary:hover{border-color:var(--text)}}
.addon-help{color:var(--stone-dim);font-size:var(--text-note);line-height:1.5;max-width:var(--measure)}
.addon-num-steps{list-style:none;margin:0;padding:0;display:grid;gap:var(--space-3);counter-reset:addon-step}
.addon-num-steps li{display:grid;grid-template-columns:2rem minmax(0,1fr);gap:var(--space-3);counter-increment:addon-step;align-items:start;line-height:1.5}
.addon-num-steps li::before{content:counter(addon-step);font-family:var(--font-display);font-weight:700;font-size:var(--text-body);line-height:1.9rem;text-align:center;border:1px solid var(--stone-bevel);background:var(--stone-control);color:var(--text)}
.addon-details-stack{display:grid;gap:var(--space-2)}
.addon-details{border:1px solid var(--stone-bevel);background:var(--stone-rail)}
.addon-details summary{cursor:pointer;min-height:46px;padding:var(--space-3) var(--space-4);font-weight:600;font-size:var(--text-small);color:var(--text);line-height:1.4}
.addon-details summary::marker{color:var(--accent-text)}
.addon-details-body{padding:0 var(--space-4) var(--space-4);font-size:var(--text-small);color:var(--stone-dim);line-height:1.6;display:grid;gap:var(--space-2);overflow-wrap:anywhere}
.m .body .addon-details-body p,.addon-details-body p{margin:0}.addon-details-body strong,.addon-details-body a{color:var(--text)}
.addon-details-body .addon-topic-list{margin:0;padding-left:var(--space-5);display:grid;gap:var(--space-2)}
.addon-link-row{display:flex;flex-wrap:wrap;gap:var(--space-1) var(--space-4);align-items:center}
.addon-link-row a{display:inline-flex;align-items:center;min-height:44px;color:var(--text)}
.addon-card code,.addon-details-body code,.addon-facts code,.addon-alert code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:var(--text-note);background:var(--stone-control);border:1px solid var(--stone-bevel);padding:0.05em 0.35em;color:var(--text);-webkit-box-decoration-break:clone;box-decoration-break:clone}
.officer-tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--space-3)}
.officer-tiles a{border:1px solid var(--stone-bevel);background:var(--stone-panel);padding:var(--space-4);text-decoration:none;display:grid;gap:var(--space-1);align-content:start;min-height:44px;transition:border-color 140ms ease}
@media(hover:hover) and (pointer:fine){.officer-tiles a:hover{border-color:var(--accent)}}
.officer-tiles strong{font-family:var(--font-display);font-weight:700;font-size:var(--text-lead);line-height:1.25;color:var(--text)}
.officer-tiles span{color:var(--stone-dim);font-size:var(--text-note);line-height:1.45}
.addon-status-box{display:flex;align-items:center;justify-content:space-between;gap:var(--space-4);padding:var(--space-3) var(--space-4);border:1px solid var(--stone-bevel);background:var(--stone-rail)}
.addon-status-box[data-attention="true"]{border-color:var(--focus-ring)}
.addon-status-box strong{display:block;font-family:var(--font-display);font-weight:700;font-size:var(--text-lead);line-height:1.25;color:var(--text)}
.addon-status-box span{display:block;font-size:var(--text-note);color:var(--stone-dim);margin-top:var(--space-1)}
.addon-upload-table{width:100%;border-collapse:collapse;font-size:var(--text-small);font-variant-numeric:tabular-nums}
.addon-upload-table caption{text-align:left;color:var(--stone-dim);font-size:var(--text-note);padding-bottom:var(--space-2)}
.m .addon-upload-table thead th{text-align:left;font-weight:600;color:var(--stone-dim);font-size:var(--text-note);padding:var(--space-2) var(--space-3);border-bottom:1px solid var(--stone-bevel);background:none}
.m .addon-upload-table td{padding:var(--space-3);border-bottom:1px solid var(--stone-bevel);color:var(--text);vertical-align:middle}
.m .addon-upload-table td:first-child{font-weight:600;overflow-wrap:anywhere}
.addon-tag{display:inline-block;font-size:var(--text-note);font-weight:600;line-height:1.3;padding:var(--space-1) var(--space-2);border:1px solid var(--stone-edge);color:var(--stone-dim);white-space:nowrap}
.addon-tag-ok{background:var(--text);color:var(--bg);border-color:var(--text)}
.addon-tag-attention{border-color:var(--focus-ring);color:var(--focus-ring)}
.addon-confirm-wrap{max-width:46rem;display:grid;gap:var(--space-4)}
.addon-pc-card{border:1px solid var(--stone-bevel);background:var(--stone-control);padding:var(--space-4);display:flex;gap:var(--space-4);align-items:center}
.addon-pc-card svg{width:2rem;height:2rem;flex:none;fill:none;stroke:var(--stone-dim);stroke-width:1.5}
.addon-pc-card small{display:block;color:var(--stone-dim);font-size:var(--text-note)}
.addon-pc-card strong{display:block;font-family:var(--font-display);font-weight:700;font-size:var(--text-figure);line-height:1.15;color:var(--text);overflow-wrap:anywhere}
.addon-pc-card .addon-pc-url{font-size:var(--text-lead)}
.addon-alert{display:flex;gap:var(--space-3);align-items:flex-start;border:1px solid var(--focus-ring);background:var(--stone-panel);padding:var(--space-3) var(--space-4);font-size:var(--text-small);line-height:1.5;color:var(--text);margin:0}
.addon-alert::before{content:"!";font-family:var(--font-display);font-weight:700;font-size:var(--text-body);line-height:1.35rem;width:1.35rem;height:1.35rem;text-align:center;background:var(--focus-ring);color:var(--bg);flex:none}
.m .addon-facts{display:grid;margin:0;border:1px solid var(--stone-bevel);background:var(--stone-rail)}
.m .addon-facts div{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-1);padding:var(--space-3) var(--space-4);border:0}
.m .addon-facts div+div{border-top:1px solid var(--stone-bevel)}
.m .addon-facts div:last-child{border-bottom:0}
.m .addon-facts dt{font-weight:600;font-size:var(--text-small);color:var(--text)}
.m .addon-facts dd{margin:0;color:var(--stone-dim);font-size:var(--text-small);line-height:1.5}
.addon-confirm-wrap .addon-download-primary{margin:var(--space-1) 0 0}
.addon-state-card{border:1px solid var(--stone-bevel);background:var(--stone-panel);padding:var(--space-6);display:grid;gap:var(--space-3);justify-items:start;max-width:42rem}
.addon-state-card h2{font-family:var(--font-display);font-weight:700;font-size:var(--text-h2);line-height:1.1;color:var(--text)}
.m .body .addon-state-card p,.addon-state-card p{color:var(--stone-dim);max-width:var(--measure-narrow);margin:0}
.addon-actions{display:flex;flex-wrap:wrap;gap:var(--space-3);margin-top:var(--space-1)}
.addon-card .addon-actions{margin-top:0}
@media(max-width:860px){.addon-hero-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:700px){
  .addon-card{padding:var(--space-4)}
  .officer-tiles{grid-template-columns:minmax(0,1fr)}
  .addon-card .addon-download-primary a,.addon-card .addon-btn-primary,.addon-confirm-wrap .addon-download-primary button{width:100%}
  .m .addon-upload-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  .m .addon-upload-table tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--space-1) var(--space-3);border:1px solid var(--stone-bevel);padding:var(--space-3);margin-bottom:var(--space-2);background:var(--stone-rail)}
  .m .addon-upload-table td{border:0;padding:0}
  .m .addon-upload-table td[data-label]{grid-column:1/-1;font-size:var(--text-note)}
  .m .addon-upload-table td[data-label]::before{content:attr(data-label) " ";color:var(--stone-dim);font-weight:400}
  .m .addon-upload-table td.addon-status-cell{grid-area:1/2;align-self:start}
}
@media(prefers-reduced-motion:reduce){.addon-btn-primary,.addon-btn-secondary,.officer-tiles a{transition:none}}
`;

const ADDON_PAGE_STYLES = `${ADDON_FEATURE_STYLES}${ADDON_PORTAL_STYLES}`;

const ADDON_COPY_SCRIPT_SRC = "/scripts/addon-copy.js";

const ADDON_FEATURES_SCRIPT_SRC = "/scripts/addon-features.js";

const publicAddonDoor = createStaticPublicDoor(() => ({
  id: "raider-addon",
  currentPath: "/addon",
  title: "The Tiger Team addon",
  lede: "Our in-game tool for blind boss loot, guild crafting and vault stock, Discord boss plans, the guild calendar, and a live flight timer with Forever news.",
  signInHref: eventSignInPath("/addon"),
  memberNote: "The download is for current members. Discord tells us who you are. It does not share your messages.",
  imageBase: "/images/addon/raid-overview",
  imageAlt: "The raid overview in Tiger Quartermaster",
  extraHtml: `<style>${ADDON_FEATURE_STYLES}</style>${renderFeatures()}`,
}), ADDON_CONTENT_SECURITY_POLICY);

const officerHandbookPage = createStaticAddonPage(() => renderPage({
  id: "officer-handbook",
  title: "Loot officer handbook",
  lede: "The addon picks every winner. You hand items out, record what went wrong, and sort new drops after the raid.",
  name: "Tiger Team",
  back: "Back to the site",
  wide: true,
  portal: true,
  nav: publicNavLinks("/addon"),
  bodyHtml: HANDBOOK_HTML,
}));

const SHORT_PLATFORM_LABELS: Readonly<Record<Platform, string>> = {
  "windows-amd64": "Windows",
  "darwin-arm64": "Mac",
  "linux-amd64": "Linux",
};

function buildLink(builds: Builds, platform: Platform, label: string): string {
  const asset = downloadFor(builds, platform);

  return asset === undefined ? "" : `<a href="${escapeHtml(asset.path)}" download>${escapeHtml(label)}</a>`;
}

function otherPlatforms(builds: Builds, own: Platform | null): readonly Platform[] {
  return PLATFORMS.filter(platform => platform !== own && downloadFor(builds, platform) !== undefined);
}

function otherSystemsSummary(others: readonly Platform[], includeManual: boolean): string {
  const names = others.map(platform => SHORT_PLATFORM_LABELS[platform]);

  if (includeManual) {
    if (names.length === 0) return "Manual install";

    if (names.length === 1) return `${names[0]} or a manual install`;

    return `${names.join(", ")}, or a manual install`;
  }

  if (names.length === 0) return "Other systems";

  if (names.length === 1) return names[0] ?? "Other systems";

  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

function otherSystems(builds: Builds, own: Platform | null, heading: string): string {
  const others = otherPlatforms(builds, own).map(platform => buildLink(builds, platform, PLATFORM_LABELS[platform]));

  return others.length === 0 ? "" : `<p>${heading}:</p><ul>${others.map(item => `<li>${item}</li>`).join("")}</ul>`;
}

const WINDOWS_INSTALL_NOTE = "<p>If Windows SmartScreen reports an unknown publisher or an invalid signature, close the warning. Contact a Tiger Team officer before you open the file.</p>";

const LINUX_INSTALL_NOTE = "<p>On Linux, open the properties of the file first and allow it to run as a program.</p>";

function macSteps(program: "installer" | "uploader"): string {
  const app = `<strong>Tiger Team ${program}</strong>`;

  return `<p class="addon-copy"><strong>The first time on a Mac</strong></p><ol class="addon-steps"><li>Quit WoW. Open your Downloads folder. If you see a ZIP file, double-click it. Then double-click ${app}.</li><li>macOS says that it cannot check the app. Click <strong>Done</strong>.</li><li>Open System Settings and go to <strong>Privacy &amp; Security</strong>. Scroll down to ${app} and click <strong>Open Anyway</strong>. Confirm in the next window. macOS can ask for your Mac password.</li><li>If macOS asks for access to a folder or a disk, click <strong>Allow</strong>. If the app cannot find WoW, pick your World of Warcraft folder.</li><li>Click the button on the page that opens in your browser. A window tells you when the ${program} is done.</li></ol>`;
}

const OFFICER_TILES_HTML = `<div class="officer-tiles">
<a href="/officers/prized"><strong>Prized list</strong><span>Sort new drops after the raid.</span></a>
<a href="${HANDBOOK_PATH}"><strong>Loot officer handbook</strong><span>New to the job? Start here.</span></a>
<a href="/events?roster=1"><strong>Raid rosters</strong><span>Set groups for the next raid.</span></a>
</div>`;

function renderDeviceStatusBadge(device: OfficerDeviceUploadStatus): string {
  return Match.value(device.state).pipe(
    Match.discriminatorsExhaustive("kind")({
      working: () => '<span class="addon-tag addon-tag-ok">Working</span>',
      stale: ({ days }) => `<span class="addon-tag addon-tag-attention">No upload in ${days} day${days === 1 ? "" : "s"}</span>`,
      not_used_yet: () => '<span class="addon-tag">Not used yet</span>',
      no_uploads_yet: () => '<span class="addon-tag">No uploads yet</span>',
    }),
  );
}

function renderPersonalUploadBanner(personal: OfficerPersonalUploadSummary, now: string): string {
  return Match.value(personal).pipe(
    Match.discriminatorsExhaustive("kind")({
      no_devices: () => "",
      no_uploads_yet: current => `<div class="addon-status-box" data-attention="true"><div><strong>No uploads from your PCs yet</strong><span>Open WoW once, log out, then open the uploader on ${escapeHtml(current.primaryDeviceName)}.</span></div></div>`,
      uploaded: current => current.staleDays === null
        ? `<div class="addon-status-box"><div><strong>Your last upload: ${escapeHtml(formatGuildDateTime(current.lastUploadAt, now))}</strong><span>From ${escapeHtml(current.deviceName)}.</span></div></div>`
        : `<div class="addon-status-box" data-attention="true"><div><strong>No upload from your PCs in ${current.staleDays} day${current.staleDays === 1 ? "" : "s"}</strong><span>Last upload from ${escapeHtml(current.deviceName)} (${escapeHtml(formatGuildDateTime(current.lastUploadAt, now))}). Open WoW once, log out, then open the uploader.</span></div></div>`,
    }),
  );
}

function renderLatestRaidStatus(raid: OfficerLatestRaidStatus | null): string {
  if (raid === null) return "";

  const weekday = formatGuildWeekday(raid.startsAt);

  return Match.value(raid).pipe(
    Match.discriminatorsExhaustive("kind")({
      settled: current => {
        const detail = current.settledAt === null
          ? `${weekday} raid settled.`
          : `${weekday} raid settled at ${formatGuildTime(current.settledAt)}.`;

        return `<section class="addon-status-box" id="latest-raid-status" aria-label="Latest guild raid"><div><strong>Latest raid: ${escapeHtml(current.title)}</strong><span>${escapeHtml(detail)}</span></div></section>`;
      },
      collecting: current => `<section class="addon-status-box" id="latest-raid-status" aria-label="Latest guild raid"><div><strong>Latest raid: ${escapeHtml(current.title)}</strong><span>${escapeHtml(weekday)} raid is collecting records.</span></div></section>`,
      in_progress: current => `<section class="addon-status-box" id="latest-raid-status" aria-label="Latest guild raid"><div><strong>Latest raid: ${escapeHtml(current.title)}</strong><span>${escapeHtml(weekday)} raid is in progress. Log out after the raid so the uploader can send records.</span></div></section>`,
      missing: current => `<section class="addon-status-box" id="latest-raid-status" aria-label="Latest guild raid" data-attention="true"><div><strong>Latest raid: ${escapeHtml(current.title)}</strong><span>No raid upload recorded yet for ${escapeHtml(weekday)}'s raid.</span></div></section>`,
    }),
  );
}

function renderOfficerUploadsSection(status: OfficerUploadStatus, now: string): string {
  if (status.devices.length === 0) {
    return `<section class="addon-card" id="officer-uploads" aria-labelledby="officer-uploads-h">
<h2 id="officer-uploads-h">Your uploads</h2>
<p class="addon-copy">No PC is linked to you. Download the uploader, open it, and click <strong>Link this PC</strong>.</p>
<p class="addon-download-primary"><a href="#addon-download">Get the uploader</a></p>
</section>`;
  }

  const personalBanner = renderPersonalUploadBanner(status.personal, now);

  const rows = status.devices.map(device => `<tr>
<td>${escapeHtml(device.installName)}</td>
<td data-label="Linked">${escapeHtml(formatGuildShortDate(device.linkedAt))}</td>
<td data-label="Last upload">${escapeHtml(device.lastUploadAt === null ? "Never" : formatGuildDateTime(device.lastUploadAt, now))}</td>
<td class="addon-status-cell">${renderDeviceStatusBadge(device)}</td>
</tr>`).join("");

  const heldNotice = status.heldCount > 0
    ? `<div class="addon-alert" role="status"><span>${status.heldCount} loot record${status.heldCount === 1 ? " does" : "s do"} not match a raid. In Discord, use <code>/officer addon held</code> to choose one.</span></div>`
    : "";

  return `<section class="addon-card" id="officer-uploads" aria-labelledby="officer-uploads-h">
<h2 id="officer-uploads-h">Your uploads</h2>
${personalBanner}
<table class="addon-upload-table">
<caption>Times are guild time.</caption>
<thead><tr><th scope="col">PC</th><th scope="col">Linked</th><th scope="col">Last upload</th><th scope="col">Status</th></tr></thead>
<tbody>${rows}</tbody>
</table>
${heldNotice}
<p class="addon-help">Lost a PC? In Discord, <code>/officer addon unlink</code> stops all your linked PCs at once.</p>
</section>`;
}

function officerDownloadPage(manifest: Manifest | null, userAgent: string, uploadStatus: OfficerUploadStatus, now: string): Response {
  const uploadsHtml = renderOfficerUploadsSection(uploadStatus, now);
  const latestRaidHtml = renderLatestRaidStatus(uploadStatus.latestRaid);

  if (manifest === null) {
    return addonPage("addon", "Loot officer tools", `<style>${ADDON_PAGE_STYLES}</style><div class="addon-portal-wrap">
${OFFICER_TILES_HTML}
${uploadsHtml}
${latestRaidHtml}
<section class="addon-card" id="addon-download" aria-labelledby="addon-download-h">
<h2 id="addon-download-h">Get the uploader</h2>
<p class="addon-copy">The downloads are not published yet. Try again after the next release.</p>
<p class="addon-get-note">See what the addon does on <a href="/addon">the addon page</a>.</p>
</section>
</div>`, 200, "Sort new drops, check your uploads, and keep the uploader current.");
  }

  const hasDownload = PLATFORMS.some(platform => downloadFor(manifest.uploader, platform) !== undefined);
  const versionsHtml = `<section class="addon-sec" aria-labelledby="addon-versions"><div class="addon-sec-head"><h2 id="addon-versions">Versions</h2></div><dl class="addon-meta"><div><dt>Uploader</dt><dd>${escapeHtml(manifest.uploader.version)}</dd></div><div><dt>Loot addon</dt><dd>${escapeHtml(manifest.addon.version)}</dd></div></dl></section>`;

  if (!hasDownload) {
    return addonPage("addon", "Loot officer tools", `<style>${ADDON_PAGE_STYLES}</style><div class="addon-portal-wrap">
${OFFICER_TILES_HTML}
${uploadsHtml}
${latestRaidHtml}
<section class="addon-card" id="addon-download" aria-labelledby="addon-download-h">
<div class="addon-card-head"><h2 id="addon-download-h">Get the uploader</h2><span class="addon-version-tag">Uploader ${escapeHtml(manifest.uploader.version)}, Addon ${escapeHtml(manifest.addon.version)}</span></div>
<p class="addon-copy">Uploader downloads are currently unavailable. Try again after the next release.</p>
<p class="addon-get-note">See what the addon does on <a href="/addon">the addon page</a>.</p>
</section>
${versionsHtml}
</div>`, 200, "Sort new drops, check your uploads, and keep the uploader current.");
  }

  const own = platformFor(userAgent);
  const mobile = isMobileUserAgent(userAgent);
  const primaryAsset = own === null ? undefined : downloadFor(manifest.uploader, own);
  const mac = own === "darwin-arm64" && primaryAsset !== undefined;
  const linux = own === "linux-amd64" && primaryAsset !== undefined;
  const primaryButton = own === null || primaryAsset === undefined ? "" : `<p class="addon-download-primary"><a href="${escapeHtml(primaryAsset.path)}" download>Download for ${escapeHtml(PLATFORM_LABELS[own])}</a></p>`;
  const others = otherPlatforms(manifest.uploader, primaryAsset === undefined ? null : own);
  const otherLinks = others.map(platform => buildLink(manifest.uploader, platform, PLATFORM_LABELS[platform])).join("");
  const linuxInOthers = others.includes("linux-amd64");
  const showWindowsWarning = manifest.uploader["windows-amd64"] !== undefined && (own === "windows-amd64" || own === null);

  const otherDetails = primaryButton === ""
    ? mobile
      ? `<details class="addon-details"><summary>Download on this device anyway</summary><div class="addon-details-body"><div class="addon-link-row">${otherLinks}</div>${linuxInOthers ? LINUX_INSTALL_NOTE : ""}</div></details>`
      : `<div class="addon-other-systems">${otherSystems(manifest.uploader, null, "Choose your system")}</div>${linuxInOthers ? `<div class="addon-help">${LINUX_INSTALL_NOTE}</div>` : ""}`
    : others.length === 0
      ? ""
      : `<details class="addon-details"><summary>${escapeHtml(otherSystemsSummary(others, false))}</summary><div class="addon-details-body"><div class="addon-link-row">${otherLinks}</div>${linuxInOthers ? LINUX_INSTALL_NOTE : ""}</div></details>`;

  const windowsDetails = showWindowsWarning
    ? `<details class="addon-details"><summary>Windows shows a warning</summary><div class="addon-details-body">${WINDOWS_INSTALL_NOTE}</div></details>`
    : "";

  const disclosures = [otherDetails, windowsDetails].filter(Boolean).join("");

  return addonPage("addon", "Loot officer tools", `<style>${ADDON_PAGE_STYLES}</style><div class="addon-portal-wrap">
${OFFICER_TILES_HTML}
${uploadsHtml}
${latestRaidHtml}
<div class="addon-hero-grid">
<section class="addon-card" id="addon-download" aria-labelledby="addon-download-h">
<div class="addon-card-head"><h2 id="addon-download-h">Get the uploader</h2><span class="addon-version-tag">Uploader ${escapeHtml(manifest.uploader.version)}, Addon ${escapeHtml(manifest.addon.version)}</span></div>
<p class="addon-copy">${mobile ? "Open this page on your gaming PC to install the uploader and upload loot records." : "Installs the addon, keeps it current, and uploads loot records."}</p>
${primaryButton}
${linux ? `<div class="addon-help">${LINUX_INSTALL_NOTE}</div>` : ""}
${disclosures === "" ? "" : `<div class="addon-details-stack">${disclosures}</div>`}
<p class="addon-get-note">See what the addon does on <a href="/addon">the addon page</a>.</p>
</section>
<section class="addon-card addon-card-rail" id="addon-steps" aria-labelledby="addon-steps-h">
<h2 id="addon-steps-h">Three steps</h2>
<ol class="addon-num-steps"><li><span>Download the uploader.</span></li><li><span>Open it.</span></li><li><span>Click <strong>Link this PC</strong> in the page that opens.</span></li></ol>
${mac ? macSteps("uploader") : ""}
<p class="addon-help">The uploader installs the addon and keeps it current. You do not need a code, a zip file, or an addon manager.</p>
</section>
</div>
${versionsHtml}
</div>`, 200, "Sort new drops, check your uploads, and keep the uploader current.");
}

function renderGuideText(text: string): string {
  const parts = text.split(/(https:\/\/tigerteam\.gg(?:\/[A-Za-z0-9/_-]*)?|`[^`]+`)/gu);

  return parts.map(part => {
    if (part.startsWith("https://tigerteam.gg")) {
      const clean = part.replace(/[.,;:!?)]+$/u, "");
      const trailing = part.slice(clean.length);
      const label = clean.replace(/^https:\/\//u, "");

      return `<a href="${escapeHtml(clean)}">${escapeHtml(label)}</a>${escapeHtml(trailing)}`;
    }

    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }

    return escapeHtml(part);
  }).join("");
}

function renderGuideTopicBody(text: string): string {
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);

  if (lines.length > 0 && lines.every(line => line.startsWith("- "))) {
    const items = lines.map(line => `<li>${renderGuideText(line.slice(2))}</li>`).join("");

    return `<ul class="addon-topic-list">${items}</ul>`;
  }

  return `<p>${renderGuideText(text)}</p>`;
}

function renderAddonGuideSection(section: LootGuideSection, headingText?: string, openFirst = false): string {
  const id = `addon-guide-${section.id}`;
  const heading = headingText ?? section.title;

  const topics = section.topics.map((topic, index) => `<details class="addon-details"${openFirst && index === 0 ? " open" : ""}>
<summary>${escapeHtml(topic.heading)}</summary>
<div class="addon-details-body">${renderGuideTopicBody(topic.text)}</div>
</details>`).join("\n");

  return `<section class="addon-sec" aria-labelledby="${escapeHtml(id)}">
<div class="addon-sec-head"><h2 id="${escapeHtml(id)}">${escapeHtml(heading)}</h2></div>
<p class="addon-copy">${escapeHtml(section.summary)}</p>
<div class="addon-details-stack">
${topics}
</div>
</section>`;
}

function buildPrivacyMatrixHtml(): string {
  const rows = ADDON_PRIVACY_ROWS.map(row => `<tr>
<td>${escapeHtml(row.data)}</td>
<td data-label="Source">${escapeHtml(row.source)}</td>
<td data-label="Where it lives">${escapeHtml(row.visibility)}</td>
<td data-label="How to control it">${escapeHtml(row.control)}</td>
</tr>`).join("");

  return `<section class="addon-privacy-matrix" id="addon-data-privacy" aria-labelledby="addon-privacy-matrix-h">
<h2 id="addon-privacy-matrix-h">Data and privacy at a glance</h2>
<p class="addon-copy">Personal bags, personal banks, flight timers, learned flight routes, and combat-log pull recaps stay strictly on your PC. Guild features share only Tiger Team character data with clear opt-outs.</p>
<table class="addon-privacy-table">
<thead><tr><th scope="col">Data</th><th scope="col">Source</th><th scope="col">Where it lives and who sees it</th><th scope="col">How to control it</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</section>`;
}

function buildFeaturesHtml(): string {
  const tabs = ADDON_FEATURES.map((feature, index) => `<button type="button" role="tab" id="tab-${feature.id}" aria-controls="${feature.id}" aria-selected="${index === 0}" tabindex="${index === 0 ? "0" : "-1"}" class="addon-tab">${escapeHtml(feature.label)}</button>`).join("");

  const features = ADDON_FEATURES.map(feature => {
    const shots = addonShotsHtml(feature.label, feature.shots);
    const note = feature.id === "loot" ? `Full rules: <a href="${escapeHtml(LOOT_GUIDE_POLICY_URL)}">the loot system</a>` : escapeHtml(feature.note ?? "");

    return `<section class="addon-feature" id="${feature.id}" aria-labelledby="${feature.id}-h"><div class="addon-feature-text"><h3 id="${feature.id}-h">${escapeHtml(feature.label)}</h3><h4 class="addon-subhead">What it does</h4><p class="addon-copy">${escapeHtml(feature.intro)}</p><h4 class="addon-subhead">How it works</h4><ol class="addon-steps">${feature.steps.map(step => `<li>${escapeHtml(step)}</li>`).join("")}</ol><h4 class="addon-subhead">Data and privacy</h4><p class="addon-privacy-note">${escapeHtml(feature.privacy)}</p>${note === "" ? "" : `<p class="addon-feature-note">${note}</p>`}</div>${shots}</section>`;
  }).join("");

  return `<section class="addon-features" aria-labelledby="addon-features-h"><h2 id="addon-features-h">What it does</h2><div class="addon-tabs" role="tablist" aria-label="Addon features" hidden>${tabs}</div>${features}</section>${buildPrivacyMatrixHtml()}${shotDialogHtml}<script defer src="${ADDON_FEATURES_SCRIPT_SRC}"></script>`;
}

const renderFeatures = lazyHtml(buildFeaturesHtml);

const raiderGuideHtml = lazyHtml(() => {
  const privacySection = findLootGuideSection("privacy");
  const updatesSection = findLootGuideSection("updates");

  return [
    privacySection === undefined ? "" : renderAddonGuideSection(privacySection, undefined, true),
    updatesSection === undefined ? "" : renderAddonGuideSection(updatesSection, "How the addon stays updated", false),
  ].filter(Boolean).join("\n");
});

function renderRaiderManualParagraph(addonZipPath: string): string {
  return `<p>To install manually, or if Windows Defender blocks the installer, choose <a href="${escapeHtml(addonZipPath)}" download>Download the addon ZIP</a>. Extract <code>TigerQuartermaster</code> into the WoW Forever <code>Interface/AddOns</code> folder.</p>`;
}

function renderRaiderTopSection(manifest: Manifest, userAgent: string, siteOrigin: string): string {
  const installer = manifest.installer;
  const own = platformFor(userAgent);
  const mobile = isMobileUserAgent(userAgent);
  const addonUrl = new URL("/addon", siteOrigin).href;
  const addonDisplayUrl = `${new URL("/addon", siteOrigin).host}/addon`;

  if (installer === undefined) {
    return `<section class="addon-card" id="raider-download" aria-labelledby="raider-download-h">
<div class="addon-card-head"><h2 id="raider-download-h">Get the addon</h2><span class="addon-version-tag">Version ${escapeHtml(manifest.addon.version)}</span></div>
<p class="addon-download-primary"><a href="${escapeHtml(manifest.addon.path)}" download>Download the addon ZIP</a></p>
<p class="addon-copy">Extract <code>TigerQuartermaster</code> into the WoW Forever <code>Interface/AddOns</code> folder.</p>
<p class="addon-get-note">Quartermaster is required for guild raids. See <a href="#addon-guide-privacy">what it collects</a>.</p>
</section>`;
  }

  if (mobile) {
    const allInstallerLinks = otherPlatforms(installer, null).map(platform => buildLink(installer, platform, PLATFORM_LABELS[platform])).join("");
    const manualZipLink = `<a href="${escapeHtml(manifest.addon.path)}" download>Download the addon ZIP</a>`;

    return `<section class="addon-card" id="raider-download" aria-labelledby="raider-download-h">
<div class="addon-card-head"><h2 id="raider-download-h">Open this on your gaming PC</h2><span class="addon-version-tag">Version ${escapeHtml(manifest.addon.version)}</span></div>
<p class="addon-help">The addon installs where you play. Sign in there with the same Discord account.</p>
<div class="addon-pc-card"><strong class="addon-pc-url">${escapeHtml(addonDisplayUrl)}</strong></div>
<div class="addon-actions"><button type="button" class="addon-btn-primary" data-copy-url="${escapeHtml(addonUrl)}">Copy the link</button></div>
<p class="addon-get-note">Quartermaster is required for guild raids. See <a href="#addon-guide-privacy">what it collects</a>.</p>
<details class="addon-details"><summary>Download on this device anyway</summary><div class="addon-details-body"><div class="addon-link-row">${allInstallerLinks}${manualZipLink}</div>${renderRaiderManualParagraph(manifest.addon.path)}</div></details>
</section><script defer src="${ADDON_COPY_SCRIPT_SRC}"></script>`;
  }

  const asset = own === null ? undefined : downloadFor(installer, own);
  const mac = own === "darwin-arm64" && asset !== undefined;
  const linux = own === "linux-amd64" && asset !== undefined;
  const button = own === null || asset === undefined ? "" : `<p class="addon-download-primary"><a href="${escapeHtml(asset.path)}" download>Download for ${escapeHtml(PLATFORM_LABELS[own])}</a></p>`;
  const others = otherPlatforms(installer, asset === undefined ? null : own);
  const otherLinks = others.map(platform => buildLink(installer, platform, PLATFORM_LABELS[platform])).join("");
  const linuxInOthers = others.includes("linux-amd64");
  const showWindowsWarning = installer["windows-amd64"] !== undefined && (own === "windows-amd64" || own === null);

  const manualDetailsBody = [
    button !== "" && otherLinks !== "" ? `<div class="addon-link-row">${otherLinks}</div>` : "",
    renderRaiderManualParagraph(manifest.addon.path),
    button !== "" && linuxInOthers ? LINUX_INSTALL_NOTE : "",
  ].filter(Boolean).join("");

  const disclosures = [
    `<details class="addon-details"><summary>${escapeHtml(otherSystemsSummary(button === "" ? [] : others, true))}</summary><div class="addon-details-body">${manualDetailsBody}</div></details>`,
    showWindowsWarning ? `<details class="addon-details"><summary>Windows shows a warning</summary><div class="addon-details-body">${WINDOWS_INSTALL_NOTE}</div></details>` : "",
  ].filter(Boolean).join("");

  return `<div class="addon-hero-grid">
<section class="addon-card" id="raider-download" aria-labelledby="raider-download-h">
<div class="addon-card-head"><h2 id="raider-download-h">Get the addon</h2><span class="addon-version-tag">Version ${escapeHtml(manifest.addon.version)}</span></div>
${button === "" ? `<div class="addon-other-systems">${otherSystems(installer, null, "Choose your system")}</div>` : button}
${linux ? `<div class="addon-help">${LINUX_INSTALL_NOTE}</div>` : ""}
<p class="addon-get-note">Quartermaster is required for guild raids. See <a href="#addon-guide-privacy">what it collects</a>.</p>
<div class="addon-details-stack">${disclosures}</div>
</section>
<section class="addon-card addon-card-rail" id="raider-steps" aria-labelledby="raider-steps-h">
<h2 id="raider-steps-h">Three steps</h2>
<ol class="addon-num-steps">
<li><span>Download the installer.</span></li>
<li><span>Open it. It finds your WoW Forever folder.</span></li>
<li><span>Click <strong>Install on this PC</strong> in the page that opens.</span></li>
</ol>
${mac ? `${macSteps("installer")}<p class="addon-help">` : `<p class="addon-help">You type nothing.`} The installer adds a shortcut, <strong>Update Tiger Team addon</strong>. Double-click it when the game says an update is ready. It needs no browser and no login.</p>
<details class="addon-details"><summary>What the installer syncs</summary><div class="addon-details-body">${CRAFT_SYNC_INSTALL_COPY}</div></details>
</section>
</div>`;
}

function raiderDownloadPage(manifest: Manifest | null, userAgent: string, siteOrigin: string): Response {
  if (manifest === null) {
    return addonPage("raider-addon", "The Tiger Team addon", `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><p>The loot addon is not published yet. Try again after the next release.</p></section>`);
  }

  const guideHtml = raiderGuideHtml();

  return addonPage(
    "raider-addon",
    "The Tiger Team addon",
    `<style>${ADDON_PAGE_STYLES}</style><div class="addon-page"><div class="addon-portal-wrap">
${renderRaiderTopSection(manifest, userAgent, siteOrigin)}
</div>
${renderFeatures()}
<div class="addon-wrap">
${guideHtml}
<section class="addon-sec" aria-labelledby="raider-version">
<div class="addon-sec-head"><h2 id="raider-version">Version &amp; policy</h2></div>
<dl class="addon-meta">
<div><dt>Loot addon</dt><dd>${escapeHtml(manifest.addon.version)}</dd></div>
<div><dt>Loot policy</dt><dd><a href="${escapeHtml(LOOT_GUIDE_POLICY_URL)}">Read the full loot system rules and prized list</a></dd></div>
</dl>
</section>
</div></div>`,
    200,
    "Claim boss loot, check guild crafters and vault stock, follow Discord boss plans, and fly with live timers and Forever news.",
  );
}

async function csrfValue(env: AddonWebEnv, purpose: "addon-link" | "addon-install", requestId: string, session: string): Promise<string> {
  return applicationSignatures(env.FORM_SECRET).sign("csrf", `${purpose}:${requestId}:${session}`);
}

const ERROR_REPORT_TEXT = "Error reports are on by default. After logout or reload, the program sends error details to Sentry through the guild's server. These include versions, code locations, recent game events, game state and repeat counts. Reports exclude names and chat. To stop reports, type <code>/qm diagnostics off</code> in game and reload.";

const CRAFT_SYNC_WHAT_TEXT = "The installer starts when you log in to this computer. It reads this addon's saved file after WoW writes it, sends eligible shared craft scans and withdrawals plus your linked Tiger Team character syncs (lockouts, gear, work orders, and calendar signups), downloads guild crafts to <code>CraftsData.lua</code> and the 10-feed guild sync bundle to <code>TigerTeamSyncSlot</code> helpers, and parses local <code>WoWCombatLog</code> pull recaps on your PC. Personal bags, personal banks, combat logs, and flight times never leave your computer.";

const CRAFT_SYNC_WHEN_TEXT = "Log out of WoW or reload its interface to save your scans and withdrawals. Live guild sync slots load on demand while you play, and logging in to WoW or reloading its interface loads the new <code>CraftsData.lua</code>.";

const CRAFT_SYNC_INSTALL_COPY = `<p>${CRAFT_SYNC_WHAT_TEXT}</p>
<p>${CRAFT_SYNC_WHEN_TEXT}</p>
<p>${ERROR_REPORT_TEXT}</p>`;

const PC_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v12H3zM9 20h6M12 16v4"/></svg>';

function renderPcCard(installName: string): string {
  return `<div class="addon-pc-card">${PC_ICON_SVG}<div><small>This computer is asking</small><strong>${escapeHtml(installName)}</strong></div></div>`;
}

function linkPage(env: AddonWebEnv, who: Visitor & { readonly kind: "allowed" }, requestId: string, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const view = yield* readLinkRequest(requestId, who.memberId, now);

    if (view === null || view.state === "expired") {
      return addonPage("addon-link", "Link this PC", `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><h2>This link request has expired</h2><p>Open the uploader again to start a new one. It takes one click.</p><div class="addon-actions"><a class="addon-btn-secondary" href="/officers/addon">Get the uploader</a></div></section>`, 404);
    }

    if (view.state === "confirmed") {
      return addonPage("addon-link", "Link this PC", `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><h2>Approved. Look at the uploader window on <strong>${escapeHtml(view.installName)}</strong></h2><p>It shows if the install worked. You can close this tab.</p></section>`);
    }

    return addonPage("addon-link", "Link this PC?", `<style>${ADDON_PORTAL_STYLES}</style><div class="addon-confirm-wrap">
${renderPcCard(view.installName)}
<p class="addon-alert">Click the button only when you just opened the uploader on this computer. If you did not, close this page.</p>
<dl class="addon-facts">
<div><dt>Error reports</dt><dd>${ERROR_REPORT_TEXT}</dd></div>
</dl>
<form class="addon-download-primary" method="post" action="/officers/addon/link/${requestId}">
<input type="hidden" name="_csrf" value="${yield* tryWeb("csrfValue", () => csrfValue(env, "addon-link", requestId, who.session))}">
<button type="submit">Link this PC</button>
</form>
</div>`);
  });
}

function installPage(env: AddonWebEnv, who: Visitor & { readonly kind: "allowed" }, requestId: string, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const view = yield* readInstallRequest(requestId, who.memberId, now);

    if (view === null || view.state === "expired") {
      return addonPage("addon-install", "Install on this PC", `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><h2>This install request has expired</h2><p>Open the installer again to start a new one. It takes one click.</p><div class="addon-actions"><a class="addon-btn-secondary" href="/addon">Get the installer</a></div></section>`, 404);
    }

    if (view.state === "confirmed") {
      return addonPage("addon-install", "Install on this PC", `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><h2>Approved. Look at the installer window on <strong>${escapeHtml(view.installName)}</strong></h2><p>It shows if the install worked. You can close this tab.</p></section>`);
    }

    return addonPage("addon-install", "Install on this PC?", `<style>${ADDON_PORTAL_STYLES}</style><div class="addon-confirm-wrap">
${renderPcCard(view.installName)}
<p class="addon-alert">Click the button only when you just opened the installer on this computer. If you did not, close this page.</p>
<dl class="addon-facts">
<div><dt>What it does on this PC</dt><dd>${CRAFT_SYNC_WHAT_TEXT}</dd></div>
<div><dt>When it syncs</dt><dd>${CRAFT_SYNC_WHEN_TEXT}</dd></div>
<div><dt>Error reports</dt><dd>${ERROR_REPORT_TEXT}</dd></div>
</dl>
<form class="addon-download-primary" method="post" action="/addon/install/${requestId}">
<input type="hidden" name="_csrf" value="${yield* tryWeb("csrfValue", () => csrfValue(env, "addon-install", requestId, who.session))}">
<button type="submit">Install on this PC</button>
</form>
</div>`);
  });
}

function confirmClick(request: Request, env: AddonWebEnv, who: Visitor & { readonly kind: "allowed" }, purpose: "addon-link" | "addon-install", requestId: string, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const title = purpose === "addon-link" ? "Link this PC" : "Install on this PC";
    const reload = () => addonPage(purpose, title, `<style>${ADDON_PORTAL_STYLES}</style><section class="addon-state-card" role="status"><p>Reload the page and try again.</p></section>`, 403);
    const text = yield* tryWeb("requestText", () => request.text());

    if (request.headers.get("Origin") !== new URL(env.PUBLIC_SITE_ORIGIN).origin || text.length > 1_024) return reload();
    const signature = new URLSearchParams(text).get("_csrf");

    if (signature === null || !(yield* tryWeb("verifyCsrf", () => applicationSignatures(env.FORM_SECRET).verify("csrf", `${purpose}:${requestId}:${who.session}`, signature)))) return reload();

    if (purpose === "addon-link") {
      if ((yield* confirmLinkRequest(requestId, who.memberId, now)) === "not_allowed") return deniedPage("officer");

      return new Response(null, { status: 303, headers: { Location: `/officers/addon/link/${requestId}`, "Cache-Control": "no-store" } });
    }

    if ((yield* confirmInstallRequest(requestId, who.memberId, now)) === "not_allowed") return deniedPage("member");

    return new Response(null, { status: 303, headers: { Location: `/addon/install/${requestId}`, "Cache-Control": "no-store" } });
  });
}

function hasDownloadCredential(request: Request): boolean {
  return request.headers.has("Authorization") ? bearer(request) !== null : eventSessionCookie(request) !== null;
}

function downloadAccess(request: Request, env: AddonWebEnv, transport: DiscordFetch, now: string, audience: Audience): Effect.Effect<Response | null, D1Failed, AddonWebStores> {
  if (request.headers.has("Authorization")) {
    const value = bearer(request);

    if (value === null) return Effect.succeed(refusal("unauthorized", 401));

    return Effect.gen(function* () {
      if (audience === "member") {
        const grant = yield* authenticateGrant(value, now).pipe(
          Effect.map(found => (found === null ? { kind: "none" } as const : { kind: "ok" } as const)),
          Effect.catch(error => failureCode(error.cause) === "database:overloaded"
            ? Effect.succeed({ kind: "overloaded" } as const)
            : Effect.fail(error)),
        );

        if (grant.kind === "ok") return null;

        if (grant.kind === "overloaded") return refusal("retryable", 503);

        if ((yield* authenticateAddonUpdateKey(value, now)) !== null) return (yield* allowUpdateKeyUse(request.headers.get("CF-Connecting-IP") ?? "unknown", now)) ? null : refusal("too_many_requests", 429);
      }

      const auth = yield* authenticated(request);

      return "response" in auth ? auth.response : null;
    });
  }

  const cookie = eventSessionCookie(request);

  if (cookie === null) return Effect.succeed(refusal("unauthorized", 401));

  return Effect.map(addonVisitor(request, env, transport, now, audience, cookie), who =>
    Match.value(who).pipe(
      Match.discriminators("kind")({
        allowed: () => null,
        signed_out: () => refusal("unauthorized", 401),
        denied: () => refusal("not_allowed", 403),
      }),
      Match.orElse(current => current.response),
    ),
  );
}

function withoutVersion(path: string): string {
  return path.replace(/-\d+\.\d+\.\d+(?=[-.]|$)/u, "-");
}

async function currentDownload(request: Request, env: AddonWebEnv, path: string): Promise<string | null> {
  const manifest = await readManifest(env, request.url);

  if (manifest === null) return null;
  const builds = [manifest.uploader, manifest.installer].flatMap(set => set === undefined ? [] : [set["windows-amd64"], set["darwin-arm64"], set["darwin-app"], set["linux-amd64"]]);
  const wanted = withoutVersion(path);

  return [manifest.addon, ...builds].find(asset => asset !== undefined && asset.path !== path && withoutVersion(asset.path) === wanted)?.path ?? null;
}

async function download(request: Request, env: AddonWebEnv, path: string): Promise<Response> {
  const asset = await env.ASSETS.fetch(new Request(new URL(path, request.url), { method: request.method }));

  if (asset.status !== 200) {
    const current = asset.status === 404 ? await currentDownload(request, env, path) : null;

    return current === null ? refusal("not_found", 404) : new Response(null, { status: 302, headers: { "Location": current, "Cache-Control": "private, no-store" } });
  }

  const headers = new Headers({
    "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${path.slice("/downloads/".length)}"`,
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Vary": "Authorization, Cookie",
  });

  const length = asset.headers.get("Content-Length");

  if (length !== null) headers.set("Content-Length", length);

  return new Response(asset.body, { status: 200, headers });
}

function notAllowedMethod(allowed: string): Response {
  return new Response("Method not allowed", { status: 405, headers: { Allow: allowed, "Cache-Control": "no-store" } });
}

interface SignedPage {
  readonly audience: Audience;
  readonly confirm: { readonly purpose: "addon-link" | "addon-install"; readonly requestId: string } | null;
}

function signedPage(path: string): SignedPage | null {
  if (path === "/officers/addon" || path === "/officers/handbook") return { audience: "officer", confirm: null };

  if (path === "/addon") return { audience: "member", confirm: null };
  const link = /^\/officers\/addon\/link\/([a-f0-9]{32})$/u.exec(path)?.[1];

  if (link !== undefined) return { audience: "officer", confirm: { purpose: "addon-link", requestId: link } };
  const install = /^\/addon\/install\/([a-f0-9]{32})$/u.exec(path)?.[1];

  return install === undefined ? null : { audience: "member", confirm: { purpose: "addon-install", requestId: install } };
}

export function handleAddonWebRequest(request: Request, env: AddonWebEnv, transport: DiscordFetch, now: string): Effect.Effect<Response | null, D1Failed, AddonWebStores> {
  const path = new URL(request.url).pathname;
  const read = request.method === "GET" || request.method === "HEAD";

  if (path === "/api/addon/latest" || path === "/api/addon/raider-latest") {
    if (request.method !== "GET") return Effect.succeed(notAllowedMethod("GET"));

    if (!hasDownloadCredential(request)) return Effect.succeed(refusal("unauthorized", 401));
    const raider = path === "/api/addon/raider-latest";

    return Effect.gen(function* () {
      const refused = yield* downloadAccess(request, env, transport, now, raider ? "member" : "officer");

      if (refused !== null) return refused;
      const manifest = yield* tryWeb("readManifest", () => readManifest(env, request.url));

      if (manifest === null) return refusal("not_published", 404);

      return yield* tryWeb("replyWithEtag", () => replyWithEtag(request, raider ? { addon: manifest.addon, installer: manifest.installer } : manifest));
    });
  }

  if (path.startsWith("/downloads/")) {
    if (!read) return Effect.succeed(notAllowedMethod("GET, HEAD"));

    if (!DOWNLOAD_PATH.test(path)) return Effect.succeed(refusal("not_found", 404));

    if (!hasDownloadCredential(request)) return Effect.succeed(refusal("unauthorized", 401));

    return Effect.gen(function* () {
      const refused = yield* downloadAccess(request, env, transport, now, RAIDER_FILE.test(path) ? "member" : "officer");

      return refused ?? (yield* tryWeb("download", () => download(request, env, path)));
    });
  }

  const target = signedPage(path);

  if (target === null) return Effect.succeed(null);

  if (!read && !(target.confirm !== null && request.method === "POST")) return Effect.succeed(notAllowedMethod(target.confirm === null ? "GET, HEAD" : "GET, HEAD, POST"));
  const signedOutResponse = () => path === "/addon" && read ? publicAddonDoor(request.method === "HEAD") : signInRedirect(path);
  const cookie = eventSessionCookie(request);

  if (cookie === null) return Effect.succeed(signedOutResponse());

  return Effect.gen(function* () {
    const who = yield* addonVisitor(request, env, transport, now, target.audience, cookie);

    if (who.kind !== "allowed") {
      return Match.value(who).pipe(
        Match.discriminatorsExhaustive("kind")({
          signed_out: signedOutResponse,
          denied: () => deniedPage(target.audience),
          failed: current => current.response,
        }),
      );
    }

    if (path === HANDBOOK_PATH) return officerHandbookPage(request.method === "HEAD");

    if (target.confirm === null) {
      const userAgent = request.headers.get("User-Agent") ?? "";

      if (target.audience === "officer") {
        const [manifest, uploadStatus] = yield* Effect.all([
          tryWeb("readManifest", () => readManifest(env, request.url)),
          readOfficerUploadStatus(who.memberId, now),
        ], { concurrency: "unbounded" });

        return officerDownloadPage(manifest, userAgent, uploadStatus, now);
      }

      const manifest = yield* tryWeb("readManifest", () => readManifest(env, request.url));

      return raiderDownloadPage(manifest, userAgent, env.PUBLIC_SITE_ORIGIN);
    }

    const { purpose, requestId } = target.confirm;

    if (request.method === "POST") return yield* confirmClick(request, env, who, purpose, requestId, now);

    return purpose === "addon-link" ? yield* linkPage(env, who, requestId, now) : yield* installPage(env, who, requestId, now);
  });
}
