import { contentSecurityPolicy, renderPage, type SiteLink } from "@tiger/ui";
import { ADDON_SHOT_VERSION } from "@tiger/ui/addon-shots";
import { escapeHtml } from "@tiger/ui/escape-html";

export interface PublicDoorOptions {
  readonly id: string;
  readonly currentPath: "/addon" | "/events";
  readonly title: string;
  readonly lede: string;
  readonly summary?: string;
  readonly signInHref: string;
  readonly memberNote: string;
  readonly imageBase: string;
  readonly imageAlt: string;
  readonly extraHtml?: string;
  readonly headOnly?: boolean;
}

const UTF8_ENCODER = new TextEncoder();

const PUBLIC_DOOR_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": contentSecurityPolicy,
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
  "Vary": "Cookie",
} as const;

export function publicNavLinks(currentPath: "/addon" | "/events" | null): readonly SiteLink[] {
  return [
    { href: "/raiding", label: "How we raid" },
    { href: "/team", label: "The team" },
    { href: "/loot-system", label: "Loot system" },
    { href: "/addon", label: "Addon", current: currentPath === "/addon" },
    { href: "/events", label: "Events", current: currentPath === "/events" },
    { href: "/apply", label: "Apply" },
  ];
}

function renderPublicDoorHtml(options: Omit<PublicDoorOptions, "headOnly">): string {
  const summaryHtml = options.summary === undefined ? "" : `<p>${escapeHtml(options.summary)}</p>`;
  const query = options.imageBase.startsWith("/images/addon/") ? `?v=${ADDON_SHOT_VERSION}` : "";
  const image600 = escapeHtml(`${options.imageBase}-600.webp${query}`);
  const imageFull = escapeHtml(`${options.imageBase}.webp${query}`);

  const doorHtml = `<section class="door" aria-label="${escapeHtml(options.title)}">
  <div class="door-copy">
    ${summaryHtml}
    <div class="door-actions">
      <a class="door-signin" href="${escapeHtml(options.signInHref)}">Member sign-in with Discord</a>
    </div>
    <p class="door-note">${escapeHtml(options.memberNote)}</p>
    <p class="door-apply">New here? <a class="more" href="/apply">Apply to Tiger Team</a></p>
  </div>
  <div class="door-media">
    <img src="${imageFull}" srcset="${image600} 600w, ${imageFull} 1200w" sizes="(max-width: 860px) 100vw, 48vw" alt="${escapeHtml(options.imageAlt)}" width="1200" height="991">
  </div>
</section>${options.extraHtml ?? ""}`;

  return renderPage({
    id: options.id,
    title: options.title,
    lede: options.lede,
    name: "Tiger Team",
    back: "Back to the site",
    wide: true,
    nav: publicNavLinks(options.currentPath),
    bodyHtml: doorHtml,
  });
}

export function renderPublicDoorResponse(options: PublicDoorOptions): Response {
  if (options.headOnly === true) {
    return new Response(null, { status: 200, headers: PUBLIC_DOOR_HEADERS });
  }

  return new Response(renderPublicDoorHtml(options), { status: 200, headers: PUBLIC_DOOR_HEADERS });
}

export function createStaticPublicDoor(
  buildOptions: () => Omit<PublicDoorOptions, "headOnly">,
  csp?: string,
): (headOnly: boolean) => Response {
  let cachedBytes: Uint8Array<ArrayBuffer> | undefined;
  const headers = csp === undefined ? PUBLIC_DOOR_HEADERS : { ...PUBLIC_DOOR_HEADERS, "Content-Security-Policy": csp };

  return (headOnly: boolean): Response => {
    if (headOnly) {
      return new Response(null, { status: 200, headers });
    }

    if (cachedBytes === undefined) {
      cachedBytes = new Uint8Array(UTF8_ENCODER.encode(renderPublicDoorHtml(buildOptions())));
    }

    return new Response(cachedBytes, { status: 200, headers });
  };
}
