import { escapeHtml } from "./escape-html.ts";

export const ADDON_SHOT_VERSION = "0.16.1";

interface Shot { readonly file: string; readonly width: number; readonly height: number; readonly alt: string; readonly caption: string; readonly ready: boolean; readonly fullWidth?: number }

export function addonShotsHtml(label: string, shots: readonly Shot[], version = ADDON_SHOT_VERSION): string {
  const ready = shots.filter(shot => shot.ready).slice(0, 6);

  const [first, ...rest] = ready;

  if (!first) return "";

  const query = version ? `?v=${escapeHtml(version)}` : "";

  const figure = (shot: Shot, row: boolean): string => {
    const base = `/images/addon/${escapeHtml(shot.file)}`;
    const hasFull = shot.fullWidth !== undefined;
    const full = hasFull ? ` data-full-width="${shot.fullWidth}"` : "";
    const href = `${base}${hasFull ? "-full" : ""}.webp${query}`;

    return `<figure class="shot ${row ? "shot-row" : "shot-lead"}"><a class="shot-open" data-shot href="${href}" data-base="${base}.webp${query}"${full}><img src="${base}-600.webp${query}" srcset="${base}-600.webp${query} 600w, ${base}.webp${query} ${shot.width}w" sizes="${row ? "8rem" : "(min-width: 861px) 44rem, 100vw"}" width="${shot.width}" height="${shot.height}" alt="${escapeHtml(shot.alt)}" loading="lazy" decoding="async"><span class="visually-hidden"> View larger</span></a><figcaption>${escapeHtml(shot.caption)}</figcaption></figure>`;
  };

  const kind = ready.length === 2 ? " is-pair" : ready.length > 2 ? " is-list" : "";
  const content = ready.length > 2 ? figure(first, false) + `<div class="shot-rows">${rest.map(shot => figure(shot, true)).join("")}</div>` : ready.map(shot => figure(shot, false)).join("");

  return `<div class="addon-shots"><div class="shot-set${kind}" data-shot-set data-label="${escapeHtml(label)}">${content}</div></div>`;
}

export const shotDialogHtml = `<dialog class="shot-dialog" data-shot-dialog aria-label="Screenshots">
  <div class="shot-dialog-inner">
    <div class="shot-dialog-head">
      <div class="shot-dialog-nav" data-shot-nav>
        <button type="button" data-shot-step="-1" aria-label="Previous screenshot">Previous</button>
        <button type="button" data-shot-step="1" aria-label="Next screenshot">Next</button>
        <span data-shot-count></span>
      </div>
      <button type="button" data-shot-close aria-label="Close screenshot" autofocus>Close</button>
    </div>
    <div class="shot-dialog-stage"><img data-shot-image alt="" decoding="async"></div>
    <p class="shot-dialog-caption" data-shot-caption aria-live="polite"></p>
  </div>
</dialog>`;

export const shotDialogScript = String.raw`(() => {
  const dialog = document.querySelector("[data-shot-dialog]");
  if (!(dialog instanceof HTMLDialogElement) || typeof dialog.showModal !== "function") return;
  const image = dialog.querySelector("[data-shot-image]");
  const caption = dialog.querySelector("[data-shot-caption]");
  const count = dialog.querySelector("[data-shot-count]");
  const nav = dialog.querySelector("[data-shot-nav]");
  let shots = [];
  let index = 0;
  let opener = null;
  const show = next => {
    index = (next + shots.length) % shots.length;
    const link = shots[index];
    const thumb = link.querySelector("img");
    const width = Number(thumb.getAttribute("width"));
    const height = Number(thumb.getAttribute("height"));
    const fullWidth = Number(link.dataset.fullWidth ?? 0);
    dialog.style.setProperty("--shot-ratio", String(width / height));
    dialog.style.setProperty("--shot-max", (fullWidth || width) + "px");
    image.alt = thumb.alt;
    image.src = link.dataset.base;
    caption.textContent = link.closest("figure").querySelector("figcaption").textContent;
    count.textContent = (index + 1) + " of " + shots.length;
    if (fullWidth > 0 && image.clientWidth * devicePixelRatio > width) {
      const full = new Image();
      full.src = link.href;
      full.decode().then(() => { if (dialog.open && shots[index] === link) image.src = link.href; }, () => {});
    }
    for (const near of [index - 1, index + 1]) new Image().src = shots[(near + shots.length) % shots.length].dataset.base;
  };
  for (const link of document.querySelectorAll("a[data-shot]")) link.setAttribute("aria-haspopup", "dialog");
  document.addEventListener("click", event => {
    const link = event.target instanceof Element ? event.target.closest("a[data-shot]") : null;
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const set = link.closest("[data-shot-set]");
    shots = [...set.querySelectorAll("a[data-shot]")];
    opener = link;
    dialog.setAttribute("aria-label", set.dataset.label + " screenshots");
    nav.hidden = shots.length < 2;
    dialog.showModal();
    show(shots.indexOf(link));
  });
  dialog.addEventListener("click", event => {
    const target = event.target instanceof Element ? event.target : null;
    const step = target?.closest("[data-shot-step]");
    if (step) show(index + Number(step.dataset.shotStep));
    else if (target === dialog || target?.closest("[data-shot-close]")) dialog.close();
  });
  dialog.addEventListener("keydown", event => {
    if (shots.length < 2 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    show(index + (event.key === "ArrowRight" ? 1 : -1));
  });
  dialog.addEventListener("close", () => opener?.focus({ preventScroll: true }));
})();`;
