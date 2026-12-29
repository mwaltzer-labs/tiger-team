import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import { contentSecurityPolicy, renderPage } from "@tiger/ui";
import { addonShotsHtml, shotDialogHtml, shotDialogScript } from "@tiger/ui/addon-shots";
import { addonTabsScript } from "@tiger/ui/addon-tabs";
import { escapeHtml } from "@tiger/ui/escape-html";
import {
  allowUpdateKeyUse, authenticateAddonUpdateKey, authenticateGrant, confirmInstallRequest, confirmLinkRequest,
  readInstallRequest, readLinkRequest,
} from "./domain/addon-sync.ts";
import { applicationSignatures } from "./application-security.ts";
import { addonVisitor, type Audience, type Visitor } from "./addon-visitor.ts";
import { eventSessionCookie, eventSignInPath, type EventAccessEnv } from "./events-access.ts";
import { createStaticPublicDoor } from "./public-door.ts";
import { bearer, refusal } from "./addon-http.ts";
import { authenticated, replyWithEtag } from "./addon-api.ts";
import { failureCode } from "./background-failures.ts";
import { findLootGuideSection, LOOT_GUIDE_POLICY_URL, type LootGuideSection } from "./loot-guide-data.ts";
import { HANDBOOK_HTML, HANDBOOK_PATH } from "./officer-handbook.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";

type AddonWebStores = EventAccessStore | AddonSyncStore;

export interface AddonWebEnv extends EventAccessEnv {
  readonly ASSETS: { fetch(request: Request): Promise<Response> };
}

const tryWeb = <A>(operation: string, thunk: () => Promise<A>): Effect.Effect<A, D1Failed> =>
  tryD1(`addon-web.${operation}`, thunk);

import {
  downloadFor,
  PLATFORM_LABELS,
  PLATFORMS,
  readManifest,
  type Manifest,
  type ManifestBuilds,
  type Platform,
} from "./addon-manifest.ts";

type Builds = ManifestBuilds;

const DOWNLOAD_PATH = /^\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/u;

const RAIDER_FILE = /^\/downloads\/(?:TigerQuartermaster-\d+\.\d+\.\d+\.zip|qm-installer-\d+\.\d+\.\d+-[a-z0-9]+-[a-z0-9]+(?:\.exe|\.zip)?)$/u;

export function platformFor(userAgent: string): Platform | null {
  if (/android|iphone|ipad/iu.test(userAgent)) return null;

  if (/windows/iu.test(userAgent)) return "windows-amd64";

  if (/macintosh|mac os x/iu.test(userAgent)) return "darwin-arm64";

  return /linux|x11/iu.test(userAgent) ? "linux-amd64" : null;
}

const UTF8_ENCODER = new TextEncoder();

const ADDON_PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": contentSecurityPolicy,
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
  "Vary": "Cookie",
} as const;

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
  const options = lede === undefined
    ? { id, title, name: "Tiger Team", back: "Back to the site", bodyHtml }
    : { id, title, lede, name: "Tiger Team", back: "Back to the site", wide: true, bodyHtml };

  return page(renderPage(options), status);
}

function deniedPage(audience: Audience): Response {
  return addonPage("addon-denied", "Not allowed", audience === "officer" ? "<p>This page is for Tiger Team officers and the GM.</p>" : "<p>This page is for Tiger Team guild members.</p>", 403);
}

function signInRedirect(returnTo: string): Response {
  return new Response(null, { status: 302, headers: { Location: eventSignInPath(returnTo), "Cache-Control": "no-store" } });
}

const publicAddonDoor = createStaticPublicDoor(() => ({
  id: "raider-addon",
  currentPath: "/addon",
  title: "The Tiger Team addon",
  lede: "Our own in-game tool for boss loot, guild crafting, raid plans and the guild calendar.",
  signInHref: eventSignInPath("/addon"),
  memberNote: "The download is for current members. Discord tells us who you are. It does not share your messages.",
  imageBase: "/images/addon/raid-overview",
  imageAlt: "The raid overview in Tiger Quartermaster",
  extraHtml: `<style>${ADDON_PAGE_STYLES}</style>${renderFeatures()}`,
}));

const officerHandbookPage = createStaticAddonPage(() => renderPage({
  id: "officer-handbook",
  title: "Loot officer handbook",
  lede: "The addon picks every winner. You hand items out, record what went wrong, and sort new drops after the raid.",
  name: "Tiger Team",
  back: "Back to the site",
  wide: true,
  bodyHtml: HANDBOOK_HTML,
}));

function buildLink(builds: Builds, platform: Platform, label: string): string {
  const asset = downloadFor(builds, platform);

  return asset === undefined ? "" : `<a href="${escapeHtml(asset.path)}" download>${escapeHtml(label)}</a>`;
}

function otherSystems(builds: Builds, own: Platform | null, heading: string): string {
  const others = PLATFORMS.flatMap(platform => (platform === own || downloadFor(builds, platform) === undefined ? [] : [buildLink(builds, platform, PLATFORM_LABELS[platform])]));

  return others.length === 0 ? "" : `<p>${heading}:</p><ul>${others.map(item => `<li>${item}</li>`).join("")}</ul>`;
}

const WINDOWS_INSTALL_NOTE = "<p>If Windows SmartScreen reports an unknown publisher or an invalid signature, close the warning. Contact a Tiger Team officer before you open the file.</p>";

const PLATFORM_INSTALL_NOTE = "<p>On Linux, open the properties of the file first and allow it to run as a program.</p>";

function macSteps(program: "installer" | "uploader"): string {
  const app = `<strong>Tiger Team ${program}</strong>`;

  return `<p class="addon-copy"><strong>The first time on a Mac</strong></p><ol class="addon-steps"><li>Quit WoW. Open your Downloads folder. If you see a ZIP file, double-click it. Then double-click ${app}.</li><li>macOS says that it cannot check the app. Click <strong>Done</strong>.</li><li>Open System Settings and go to <strong>Privacy &amp; Security</strong>. Scroll down to ${app} and click <strong>Open Anyway</strong>. Confirm in the next window. macOS can ask for your Mac password.</li><li>If macOS asks for access to a folder or a disk, click <strong>Allow</strong>. If the app cannot find WoW, pick your World of Warcraft folder.</li><li>Click the button on the page that opens in your browser. A window tells you when the ${program} is done.</li></ol>`;
}

const PRIZED_LINK = `<p>New drops and the prized list. <a href="/officers/prized">the prized list page</a>.</p>
<p>New to the job? Read the <a href="${HANDBOOK_PATH}">loot officer handbook</a>.</p>`;

function officerDownloadPage(manifest: Manifest | null, userAgent: string): Response {
  if (manifest === null) return addonPage("addon", "Tiger Team uploader", `<p>The downloads are not published yet. Try again after the next release.</p>\n${PRIZED_LINK}`);

  const hasDownload = PLATFORMS.some(platform => downloadFor(manifest.uploader, platform) !== undefined);

  if (!hasDownload) {
    return addonPage("addon", "Tiger Team uploader", `<style>${ADDON_PAGE_STYLES}</style><div class="addon-wrap">
<section class="addon-sec addon-download-sec" aria-labelledby="addon-download">
<div class="addon-sec-head"><h2 id="addon-download">Get the uploader</h2><span class="addon-version-tag">Uploader ${escapeHtml(manifest.uploader.version)}</span></div>
<p class="addon-copy">Uploader downloads are currently unavailable. Try again after the next release.</p>
<p class="addon-get-note">See what the addon does on <a href="/addon">the addon page</a>.</p>
</section>
<section class="addon-sec" aria-labelledby="addon-versions"><div class="addon-sec-head"><h2 id="addon-versions">Versions</h2></div><dl class="addon-meta"><div><dt>Uploader</dt><dd>${escapeHtml(manifest.uploader.version)}</dd></div><div><dt>Loot addon</dt><dd>${escapeHtml(manifest.addon.version)}</dd></div></dl></section>
<section class="addon-sec" aria-labelledby="addon-prized"><div class="addon-sec-head"><h2 id="addon-prized">Prized list and handbook</h2></div>${PRIZED_LINK}</section>
</div>`, 200, "For officers. It installs the addon, keeps it current, and uploads loot records.");
  }

  const own = platformFor(userAgent);
  const first = own === null ? "" : buildLink(manifest.uploader, own, "For your computer");
  const mac = own === "darwin-arm64" && first !== "";

  return addonPage("addon", "Tiger Team uploader", `<style>${ADDON_PAGE_STYLES}</style><div class="addon-wrap">
<section class="addon-sec addon-download-sec" aria-labelledby="addon-download">
<div class="addon-sec-head"><h2 id="addon-download">Get the uploader</h2><span class="addon-version-tag">Uploader ${escapeHtml(manifest.uploader.version)}</span></div>
${first === "" ? "" : `<p class="addon-download-primary">${first}</p>`}
<p class="addon-get-note">See what the addon does on <a href="/addon">the addon page</a>.</p>
${otherSystems(manifest.uploader, first === "" ? null : own, first === "" ? "Choose your system" : "Other systems")}
<div class="addon-note">${manifest.uploader["windows-amd64"] === undefined ? "" : WINDOWS_INSTALL_NOTE}${mac ? "" : PLATFORM_INSTALL_NOTE}</div>
</section>
<section class="addon-sec" aria-labelledby="addon-steps"><div class="addon-sec-head"><h2 id="addon-steps">Three steps</h2></div>
<ol class="addon-steps"><li>Download the uploader.</li><li>Open it.</li><li>Click <strong>Link this PC</strong> in the page that opens in your browser.</li></ol>
${mac ? macSteps("uploader") : ""}
<p class="addon-copy">The uploader installs the loot addon and keeps it current. You do not need a code, a zip file, or an addon manager.</p></section>
<section class="addon-sec" aria-labelledby="addon-versions"><div class="addon-sec-head"><h2 id="addon-versions">Versions</h2></div><dl class="addon-meta"><div><dt>Uploader</dt><dd>${escapeHtml(manifest.uploader.version)}</dd></div><div><dt>Loot addon</dt><dd>${escapeHtml(manifest.addon.version)}</dd></div></dl></section>
<section class="addon-sec" aria-labelledby="addon-prized"><div class="addon-sec-head"><h2 id="addon-prized">Prized list and handbook</h2></div>${PRIZED_LINK}</section>
</div>`, 200, "For officers. It installs the addon, keeps it current, and uploads loot records.");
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

  return renderGuideText(text);
}

function renderAddonGuideSection(section: LootGuideSection, headingText?: string): string {
  const id = `addon-guide-${section.id}`;
  const heading = headingText ?? section.title;

  const topics = section.topics.map(topic => `<div class="addon-topic">
<dt>${escapeHtml(topic.heading)}</dt>
<dd>${renderGuideTopicBody(topic.text)}</dd>
</div>`).join("\n");

  return `<section class="addon-sec" aria-labelledby="${escapeHtml(id)}">
<div class="addon-sec-head"><h2 id="${escapeHtml(id)}">${escapeHtml(heading)}</h2></div>
<p class="addon-copy">${escapeHtml(section.summary)}</p>
<dl class="addon-topics">
${topics}
</dl>
</section>`;
}

const ADDON_PAGE_STYLES = `
.addon-page{display:flex;flex-direction:column;gap:var(--space-band)}
.addon-get-head{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-3) var(--space-5);margin-bottom:var(--space-3)}
.addon-get-head h2{font-family:var(--font-display);font-weight:700;font-size:var(--text-h2);line-height:1.05;margin-right:auto}
.addon-get-note{color:var(--dim);font-size:var(--text-small);margin-bottom:var(--space-4)}
.addon-features{max-width:76rem}.addon-features>h2{font-family:var(--font-display);font-weight:700;font-size:var(--text-h2);line-height:1.05;margin-bottom:var(--space-5)}
.addon-tabs:not([hidden]){display:flex;gap:var(--space-6);overflow-x:auto;scrollbar-width:none;border-bottom:1px solid var(--line);margin-bottom:var(--space-8)}
.addon-tab{flex:0 0 auto;min-height:48px;padding:0 var(--space-1);background:none;border:0;border-bottom:3px solid transparent;color:var(--dim);font-family:var(--font-display);font-weight:700;font-size:var(--text-lead);white-space:nowrap;cursor:pointer}
.addon-tab:hover{color:var(--text)}.addon-tab[aria-selected="true"]{color:var(--text);border-bottom-color:var(--accent)}.addon-tab:focus-visible{outline-offset:-3px}
.addon-feature{display:grid;grid-template-columns:minmax(0,24rem) minmax(0,1fr);gap:var(--space-columns);align-items:start}.addon-feature:not(:has(.addon-shots)){grid-template-columns:minmax(0,1fr)}
.addon-feature[hidden]{display:none}.addon-feature+.addon-feature{margin-top:var(--space-section)}.addon-feature h3{font-family:var(--font-display);font-weight:700;font-size:var(--text-lead);margin-bottom:var(--space-3)}
.is-tabbed .addon-feature h3{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.is-tabbed .addon-feature+.addon-feature{margin-top:0}
.addon-feature-note{color:var(--dim);font-size:var(--text-small);line-height:1.55;max-width:var(--measure)}
@media(max-width:860px){.addon-feature{grid-template-columns:minmax(0,1fr);gap:var(--space-6)}}
@media(max-width:560px){.addon-tabs:not([hidden]){gap:var(--space-5)}.addon-tab{font-size:var(--text-h3)}.addon-get-head img{display:none}}
`;

function buildFeaturesHtml(): string {
  const tabs = ADDON_FEATURES.map((feature, index) => `<button type="button" role="tab" id="tab-${feature.id}" aria-controls="${feature.id}" aria-selected="${index === 0}" tabindex="${index === 0 ? "0" : "-1"}" class="addon-tab">${escapeHtml(feature.label)}</button>`).join("");

  const features = ADDON_FEATURES.map(feature => {
    const shots = addonShotsHtml(feature.label, feature.shots);
    const note = feature.id === "loot" ? `Full rules: <a href="${escapeHtml(LOOT_GUIDE_POLICY_URL)}">the loot system</a>` : escapeHtml(feature.note ?? "");

    return `<section class="addon-feature" id="${feature.id}" aria-labelledby="${feature.id}-h"><div class="addon-feature-text"><h3 id="${feature.id}-h">${escapeHtml(feature.label)}</h3><p class="addon-copy">${escapeHtml(feature.intro)}</p><ol class="addon-steps">${feature.steps.map(step => `<li>${escapeHtml(step)}</li>`).join("")}</ol>${note === "" ? "" : `<p class="addon-feature-note">${note}</p>`}</div>${shots}</section>`;
  }).join("");

  return `<section class="addon-features" aria-labelledby="addon-features-h"><h2 id="addon-features-h">What it does</h2><div class="addon-tabs" role="tablist" aria-label="Addon features" hidden>${tabs}</div>${features}</section>${shotDialogHtml}<script>${shotDialogScript}</script>
<script>${addonTabsScript(".addon-features", { syncHash: true })}</script>`;
}

const renderFeatures = lazyHtml(buildFeaturesHtml);

const raiderGuideHtml = lazyHtml(() => {
  const privacySection = findLootGuideSection("privacy");
  const updatesSection = findLootGuideSection("updates");

  return [
    privacySection === undefined ? "" : renderAddonGuideSection(privacySection),
    updatesSection === undefined ? "" : renderAddonGuideSection(updatesSection, "How the addon stays updated"),
  ].filter(Boolean).join("\n");
});

function raiderDownloadPage(manifest: Manifest | null, userAgent: string): Response {
  if (manifest === null) return addonPage("raider-addon", "Tiger Team addon", "<p>The loot addon is not published yet. Try again after the next release.</p>");

  const installer = manifest.installer;
  const own = platformFor(userAgent);
  const asset = own === null || installer === undefined ? undefined : downloadFor(installer, own);
  const mac = own === "darwin-arm64" && asset !== undefined;
  const button = own === null || asset === undefined ? "" : `<p class="addon-download-primary"><a href="${escapeHtml(asset.path)}" download>Download for ${escapeHtml(PLATFORM_LABELS[own])}</a></p>`;
  const guideHtml = raiderGuideHtml();

  return addonPage(
    "raider-addon",
    "Tiger Team addon",
    `<style>${ADDON_PAGE_STYLES}</style><div class="addon-page"><div class="addon-wrap">
<section class="addon-sec addon-download-sec" id="raider-download" aria-labelledby="raider-download-h">
<div class="addon-get-head"><img src="/images/hero-crest-440.webp" alt="" width="72" height="72"><h2 id="raider-download-h">Get the addon</h2><span class="addon-version-tag">Version ${escapeHtml(manifest.addon.version)}</span></div>
<p class="addon-copy">Open this page on the PC where you play. The installer finds your game folder and keeps the addon current.</p>
${button}
<p class="addon-get-note">Quartermaster is required for guild raids. See <a href="#addon-guide-privacy">what it collects</a>${installer === undefined ? "" : ` and <a href="#raider-steps">how to install</a>`}.</p>
${installer === undefined ? "" : `<div class="addon-other-systems">${otherSystems(installer, asset === undefined ? null : own, button === "" ? "Choose your system" : "Other systems")}</div>`}
<p class="addon-copy">To install manually, or if Windows Defender blocks the installer, choose <a href="${escapeHtml(manifest.addon.path)}" download>Download the addon ZIP</a>. Extract <code>TigerQuartermaster</code> into the WoW Forever <code>Interface/AddOns</code> folder.</p>
</section></div>
${renderFeatures()}
<div class="addon-wrap">
${installer === undefined ? "" : `<section class="addon-sec" aria-labelledby="raider-steps">
<div class="addon-sec-head"><h2 id="raider-steps">Install in three steps</h2></div>
${CRAFT_SYNC_INSTALL_COPY}
<ol class="addon-steps">
<li>Download the installer.</li>
<li>Open it. It finds your WoW Forever folder.</li>
<li>Click <strong>Install on this PC</strong> in the page that opens in your browser.</li>
</ol>
${mac ? `${macSteps("installer")}<p class="addon-copy">` : `<p class="addon-copy">You type nothing.`} The installer adds a shortcut, <strong>Update Tiger Team addon</strong>. Double-click it when the game says that an update is available. It needs no browser and no login.</p>
<div class="addon-note">${installer["windows-amd64"] === undefined ? "" : WINDOWS_INSTALL_NOTE}${mac ? "" : PLATFORM_INSTALL_NOTE}</div>
</section>`}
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
    "The Tiger Team addon. Claim loot, find a crafter, and send work orders in the game.",
  );
}

async function csrfValue(env: AddonWebEnv, purpose: "addon-link" | "addon-install", requestId: string, session: string): Promise<string> {
  return applicationSignatures(env.FORM_SECRET).sign("csrf", `${purpose}:${requestId}:${session}`);
}

const REPORT_DISCLOSURE = `<p class="addon-copy">Error reports are on by default. After logout or reload, the program sends error details to Sentry through the guild's server. These include versions, code locations, recent game events, game state and repeat counts. Reports exclude names and chat. To stop reports, type <code>/qm diagnostics off</code> in game and reload.</p>`;

function linkPage(env: AddonWebEnv, who: Visitor & { readonly kind: "allowed" }, requestId: string, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const view = yield* readLinkRequest(requestId, who.memberId, now);

    if (view === null || view.state === "expired") return addonPage("addon-link", "Link this PC", "<p>This link request has expired. Open the uploader again to start a new one.</p>", 404);

    if (view.state === "confirmed") return addonPage("addon-link", "Link this PC", `<p>Approved. Look at the uploader window on <strong>${escapeHtml(view.installName)}</strong>. It shows if the install worked. You can close this tab.</p>`);

    return addonPage("addon-link", "Link this PC", `<p>A computer asks to link to the Tiger Team loot addon.</p>
<p>Computer name: <strong>${escapeHtml(view.installName)}</strong></p>
${REPORT_DISCLOSURE}
<form class="addon-download-primary" method="post" action="/officers/addon/link/${requestId}">
<input type="hidden" name="_csrf" value="${yield* tryWeb("csrfValue", () => csrfValue(env, "addon-link", requestId, who.session))}">
<button type="submit">Link this PC</button>
</form>
<p>Click the button only when you just opened the uploader on this computer.</p>`);
  });
}

const CRAFT_SYNC_INSTALL_COPY = `<p class="addon-copy">The installer starts when you log in to this computer. It reads this addon's saved file after WoW writes it. It sends eligible shared craft scans and withdrawals and downloads guild crafts to <code>CraftsData.lua</code>.</p>
<p class="addon-copy">Log out of WoW or reload its interface to save your scans and withdrawals. After the installer downloads guild crafts, log in to WoW or reload its interface to load the new <code>CraftsData.lua</code>.</p>
${REPORT_DISCLOSURE}`;

function installPage(env: AddonWebEnv, who: Visitor & { readonly kind: "allowed" }, requestId: string, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const view = yield* readInstallRequest(requestId, who.memberId, now);

    if (view === null || view.state === "expired") return addonPage("addon-install", "Install on this PC", "<p>This install request has expired. Open the installer again to start a new one.</p>", 404);

    if (view.state === "confirmed") return addonPage("addon-install", "Install on this PC", `<p>Approved. Look at the installer window on <strong>${escapeHtml(view.installName)}</strong>. It shows if the install worked. You can close this tab.</p>`);

    return addonPage("addon-install", "Install on this PC", `<p>A computer asks to install the Tiger Team loot addon.</p>
<p>Computer name: <strong>${escapeHtml(view.installName)}</strong></p>
${CRAFT_SYNC_INSTALL_COPY}
<form class="addon-download-primary" method="post" action="/addon/install/${requestId}">
<input type="hidden" name="_csrf" value="${yield* tryWeb("csrfValue", () => csrfValue(env, "addon-install", requestId, who.session))}">
<button type="submit">Install on this PC</button>
</form>
<p>Click the button only when you just opened the installer on this computer.</p>`);
  });
}

function confirmClick(request: Request, env: AddonWebEnv, who: Visitor & { readonly kind: "allowed" }, purpose: "addon-link" | "addon-install", requestId: string, now: string): Effect.Effect<Response, D1Failed, AddonSyncStore> {
  return Effect.gen(function* () {
    const title = purpose === "addon-link" ? "Link this PC" : "Install on this PC";
    const reload = () => addonPage(purpose, title, "<p>Reload the page and try again.</p>", 403);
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
      const manifest = yield* tryWeb("readManifest", () => readManifest(env, request.url));
      const userAgent = request.headers.get("User-Agent") ?? "";

      return target.audience === "officer" ? officerDownloadPage(manifest, userAgent) : raiderDownloadPage(manifest, userAgent);
    }

    const { purpose, requestId } = target.confirm;

    if (request.method === "POST") return yield* confirmClick(request, env, who, purpose, requestId, now);

    return purpose === "addon-link" ? yield* linkPage(env, who, requestId, now) : yield* installPage(env, who, requestId, now);
  });
}
