import { escapeHtml } from "./escape-html.ts";

export const SITE_CSS_HASH = "8b23e21c";

export const siteCssHref = `/styles/site.${SITE_CSS_HASH}.css`;

export const siteCssLinkHtml = `<link rel="stylesheet" href="${siteCssHref}">`;

export const fontPreloadHtml = '<link rel="preload" href="/fonts/ibm-plex-sans-latin.woff2" as="font" type="font/woff2" crossorigin>';

export const displayFontPreloadHtml = '<link rel="preload" href="/fonts/ibm-plex-sans-condensed-700-latin.woff2" as="font" type="font/woff2" crossorigin>';

export const iconLinksHtml = '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">';

export const contentSecurityPolicy = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; font-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; form-action 'self' https://discord.com";

export interface SectionOptions {
  readonly id: string;
  readonly title: string;
  readonly name: string;
  readonly back: string;
  readonly bodyHtml: string;
  readonly lede?: string;
  readonly wide?: boolean;
  readonly portal?: boolean;
  readonly nav?: readonly SiteLink[];
}

export interface SiteLink {
  readonly href: string;
  readonly label: string;
  readonly current?: boolean;
}

export function siteNavHtml(name: string, links: readonly SiteLink[]): string {
  const items = links.map(link => `<a href="${escapeHtml(link.href)}"${link.current ? ' aria-current="page"' : ""}>${escapeHtml(link.label)}</a>`);

  return `<nav class="sitenav" aria-label="${escapeHtml(name)}">${items.join("")}</nav>`;
}

export function sectionHeaderHtml(name: string, back: string, variant: "section" | "stage" = "section", nav?: readonly SiteLink[]): string {
  const headerClass = variant === "stage" ? "stage-top" : "top";
  const linkClass = variant === "stage" ? ' class="close"' : "";
  const trailing = nav === undefined ? `<a${linkClass} href="/">${escapeHtml(back)}</a>` : siteNavHtml(name, nav);

  return `<div class="${headerClass}"><a class="wm" href="/" aria-label="${escapeHtml(name)}"></a>${trailing}</div>`;
}

export function renderSection(options: SectionOptions): string {
  const id = escapeHtml(options.id);
  const lede = options.lede ? `<p class="lede">${escapeHtml(options.lede)}</p>` : "";

  return `<main class="page${options.wide ? " page-wide" : ""}${options.portal ? " page-portal" : ""}" id="p-${id}" aria-labelledby="t-${id}">
  <div class="m">
    ${sectionHeaderHtml(options.name, options.back, "section", options.nav)}
    <div class="head"><h1 id="t-${id}">${escapeHtml(options.title)}</h1>${lede}</div>
    <div class="body">${options.bodyHtml}</div>
  </div>
</main>`;
}

export function renderPage(options: SectionOptions): string {
  return renderDocument(`${options.title} · ${options.name}`, renderSection(options));
}

const GUILD_NAME = "Tiger Team";

const PLAIN_ELEMENTS = new Set(["title", "a", "button", "option", "textarea", "label"]);

const HTML_PARTS = /(<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->)|(<[^>]*>)|([^<]+)/giu;

export function markGuildName(html: string): string {
  if (!html.includes(GUILD_NAME)) return html;

  let plainDepth = 0;

  return html.replace(HTML_PARTS, (part: string, raw: string | undefined, tag: string | undefined) => {
    if (raw !== undefined) return part;

    if (tag !== undefined) {
      const match = /^<(\/?)([a-z][\w-]*)/iu.exec(tag);
      const name = match?.[2]?.toLowerCase();

      if (name !== undefined && PLAIN_ELEMENTS.has(name) && !tag.endsWith("/>")) plainDepth = Math.max(0, plainDepth + (match?.[1] === "/" ? -1 : 1));

      return part;
    }

    return plainDepth > 0 ? part : part.replaceAll(GUILD_NAME, `<span class="guild">${GUILD_NAME}</span>`);
  });
}

export function renderDocument(title: string, bodyHtml: string, script = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${iconLinksHtml}${fontPreloadHtml}${displayFontPreloadHtml}
${siteCssLinkHtml}</head><body>${markGuildName(bodyHtml)}${script ? `<script>${script}</script>` : ""}</body></html>`;
}
