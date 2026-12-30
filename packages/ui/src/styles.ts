import { tokensCss } from "./tokens.ts";

const classes = ["warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"];

export const siteCss = tokensCss + String.raw`  * { box-sizing: border-box; }
  /* Padding that puts a full-width block's content on the same edge as a centered .wrap or .m column.
     Percent, not vw: it resolves against the block's width, which excludes the scrollbar. */
  :root { --edge: calc(max(0px, (100% - var(--max)) / 2) + var(--gutter)); }
  /* Self-hosted Latin IBM Plex Sans; one variable face covers the approved 400–600 weights. */
  @font-face { font-family: 'IBM Plex Sans'; font-style: normal; font-stretch: normal; font-weight: 400 600; font-display: swap; src: url("/fonts/ibm-plex-sans-latin.woff2") format("woff2"); }
  /* The display face: IBM Plex Sans Condensed, Latin, one weight. Titles, side-heads, and key figures only. */
  @font-face { font-family: 'IBM Plex Sans Condensed'; font-style: normal; font-weight: 700; font-display: swap; src: url("/fonts/ibm-plex-sans-condensed-700-latin.woff2") format("woff2"); }
  @font-face { font-family: 'Plex Fallback'; src: local('Arial'); size-adjust: 100.96%; ascent-override: 102.02%; descent-override: 27.73%; line-gap-override: 0%; }
  @font-face { font-family: 'Plex Condensed Fallback'; font-weight: 700; src: local('Arial Bold'), local('Arial-BoldMT'); size-adjust: 88.87%; ascent-override: 115.89%; descent-override: 31.51%; line-gap-override: 0%; }
  /* Ink on the block: a faint fixed grain over the whole page. The hero adds its own on top. */
  /* No blend mode: a fixed, full-viewport blended layer makes every paint on the
     page re-composite the whole viewport. Over this near-black ground, plain
     opacity is visually identical. */
  body::before { content: ""; position: fixed; inset: 0; z-index: 0; pointer-events: none; background: var(--grain); background-size: 240px 240px; opacity: 0.025; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font-body); font-size: var(--text-body); line-height: 1.6; -webkit-font-smoothing: antialiased; }
  a { color: var(--text); text-decoration: underline; text-decoration-thickness: 1px; text-underline-offset: 0.2em; text-decoration-color: var(--dim); transition: color 150ms ease, text-decoration-color 150ms ease; }
  .guild { color: var(--accent); }
  a:hover { text-decoration-color: var(--accent); }
  a:focus-visible, button:focus-visible, select:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible, .table-scroll:focus-visible, .qm-season-scroll:focus-visible, .qm-awards-scroll:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 3px; }
  /* Keyboard users jump past the top bar; the link is off the page until it has focus. */
  .skip { position: absolute; left: 50%; top: 0; z-index: 60; padding: var(--space-2) var(--space-4); background: var(--text); color: var(--bg); font-size: var(--text-small); font-weight: 600; text-decoration: none; transform: translate(-50%, -150%); }
  .skip:focus-visible { transform: translate(-50%, 0); outline-offset: 0; }
  h1, h2, h3 { margin: 0; font-weight: 600; letter-spacing: -0.01em; text-wrap: balance; }
  /* One display voice for the whole site: sentence case, tight leading, no tracking. */
  .m .head h1, .band h2, .sec h2.sub, .structure-block h2.sub, .roledetail h2, .rail-facts dd, .ident .def, .screen .q, .step-n, .opt .key { font-family: var(--font-display); font-weight: 700; letter-spacing: 0; }
  p { margin: 0; }
  /* No single word alone on a last line; titles and ledes break into even lines. */
  p, li, dd { text-wrap: pretty; }
  .lede, .ident .def { text-wrap: balance; }
  button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; }

  .hero { position: relative; overflow: hidden; }
  .hero .print { display: block; position: relative; width: 62%; margin-left: 6%; }

  .hero .bar { position: absolute; top: 1.5rem; right: var(--edge); display: flex; z-index: 3; }
  .hero .nav { display: flex; gap: var(--space-links); font-size: var(--text-small); }
  .hero .nav a { color: var(--dim); text-decoration: none; position: relative; padding-bottom: var(--space-1); }
  .hero .nav a::after { content: ""; position: absolute; left: 0; right: 100%; bottom: -3px; height: 3px; background: var(--cut) left center / 200px 3px repeat-x; transition: right 220ms ease; }
  .hero .nav a:is(:hover, :focus-visible) { color: var(--text); }
  .hero .nav a:is(:hover, :focus-visible)::after { right: 0; }
  .addon-band .addon-panel:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 3px; }

  /* Identity block: the first thing on the page, in the page's own type */
  .ident { position: relative; z-index: 3; max-width: none; }
  .ident .ctx { font-size: var(--text-body); max-width: 44ch; margin: var(--space-5) 0 0; }
  .ident .sr, .visually-hidden, .sr, .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .lockup { display: grid; justify-items: start; min-width: 0; }
  .lockup .word { position: relative; z-index: 1; width: 100%; margin-top: -20%; }
  .lockup .word img { display: block; width: 100%; height: auto; }
  .ident .def { margin-top: 0; font-size: var(--text-hero); line-height: 1.05; max-width: 20ch; text-wrap: balance; }
  .seat-carving-defs { position: absolute; width: 0; height: 0; overflow: hidden; }
  .seat-carving { position: absolute; inset: 0; width: 100%; height: 100%; fill: currentColor; pointer-events: none; }
  /* The four actionable things */
  .wrap { max-width: var(--max); margin-inline: auto; padding-inline: var(--gutter); }
  .landing .col { min-width: 0; }
  /* Apply lives in the header on every page, in bone so it stands apart from the section links. */
  .sitenav a[href="/apply"], .hero .nav a[href="/apply"] { color: var(--text); }
  /* Mask out the black backing before the fade so it cannot darken the page in bands. */
  @supports (mask-mode: luminance) and (mask-composite: intersect) {
    body::after { content: ""; position: fixed; top: 0; right: 0; bottom: 0; width: 46vw; z-index: -1; pointer-events: none; opacity: 0.3; background: var(--text);
      mask-image: url("/images/p10-wall.webp"), linear-gradient(to left, #000 30%, transparent 100%);
      mask-mode: luminance, alpha; mask-composite: intersect; mask-position: center; mask-size: cover; mask-repeat: no-repeat; }
  }
  .band { display: grid; grid-template-columns: 12rem minmax(0, 1fr); column-gap: var(--space-8); padding: var(--space-block) 0 var(--space-section); border-top: 1px solid var(--line); }
  /* The team's cut rule already separates it from the band below. */
  .landing .band { border-top: 1px solid var(--line); background: none; }
  /* Reading text in a band: paragraphs at reading measure, then the links. */
  .band .text { display: flex; flex-direction: column; gap: var(--space-4); max-width: var(--measure); }
  /* Side-heads: the section's name in the display face, in the label column. */
  .band h2 { font-size: var(--text-h2); line-height: 1.02; }
  .band.fit h2 { justify-self: start; align-self: start; }
  /* The week as a timeline: one tick per step on the cut rule; only raid night is lit. */
  .week { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
  .week li { position: relative; display: grid; grid-template-columns: 13.5rem minmax(0, 1fr); column-gap: var(--space-6); padding: var(--space-4) 0 var(--space-4) calc(18px + var(--space-3)); border-top: 1px solid var(--line); }
  .week li:first-child { border-top: 0; padding-top: 0; }
  .week li::before { content: ""; position: absolute; left: 0; top: calc(var(--space-4) + 2px); width: 18px; height: 18px; background: var(--text); -webkit-mask: var(--crest-mark) no-repeat center / contain; mask: var(--crest-mark) no-repeat center / contain; }
  .week li:first-child::before { top: 3px; }
  .week li.raid::before { background: var(--accent); }
  .week .when { font-weight: 600; }
  .week .what { line-height: 1.5; max-width: var(--measure); }
  /* The real time the data behind a page last changed, small and dim, under the data. */
  .updated { margin: var(--space-4) 0 0; color: var(--dim); font-size: var(--text-note); }
  .updated:empty { display: none; }
  .more-link { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-6); padding-top: var(--space-2); font-size: var(--text-small); }
  .apply { display: inline-flex; align-items: center; gap: 0.6em; background: var(--text); color: var(--bg); font-weight: 600; font-size: var(--text-lead); padding: 0.9em 1.3em; text-decoration: none; transition: background-color 150ms ease, transform 120ms var(--ease-out); }
  /* The button carries the mark's three claw cuts; they move along their own line under the pointer. */
  .apply::after, .ok::after { content: ""; flex: none; width: 1.3em; height: 1.3em; background: currentColor; -webkit-mask: var(--crest-mark) no-repeat center / contain; mask: var(--crest-mark) no-repeat center / contain; transition: transform 200ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { .apply:hover { background: var(--accent); color: var(--bg); } .apply:hover::after, .ok:hover::after { transform: translate(0.08em, -0.08em); } }
  .apply:active, .ok:active, .nav-btn:active, .addon-download-primary a:active, .addon-download-primary button:active { transform: scale(0.97); }



  /* Section pages: one template. A linocut print across the top, mark and Back, heading, lede, seal, body. */
  [hidden] { display: none !important; }
  .m { max-width: var(--max); margin-inline: auto; padding: 0 var(--gutter) var(--space-section); display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; }
  .m > .top { grid-column: 1 / -1; position: relative; z-index: 2; }
  .m > .head, .m > .body { grid-column: 1; }
  /* The fact rail: the details a visitor acts on, beside the body, still while the page scrolls. */
  .m.has-rail { grid-template-columns: minmax(0, 1fr) 18rem; column-gap: var(--space-columns); }
  .m.has-rail > .rail { grid-column: 2; grid-row: 2 / span 2; position: sticky; top: var(--space-8); align-self: start; margin-top: var(--space-band); display: flex; flex-direction: column; gap: var(--space-6); padding-left: var(--space-6); border-left: 1px solid var(--line); }
  .rail-facts { margin: 0; display: flex; flex-direction: column; gap: var(--space-4); }
  .rail-facts dd { text-wrap: balance; }
  .m .rail-facts div, .m .rail-facts div:last-child { display: block; padding: 0; border: 0; }
  .m .rail-facts dt { color: var(--dim); font-size: var(--text-small); font-weight: 400; }
  .m .rail-facts dd { margin: 0; font-size: var(--text-lead); line-height: 1.2; }
  .rail .apply { align-self: flex-start; font-size: var(--text-body); }
  .rail-links { display: flex; flex-direction: column; gap: var(--space-2); font-size: var(--text-small); }
  .top { position: relative; display: flex; justify-content: space-between; align-items: center; padding: var(--space-6) 0; font-size: var(--text-small); }
  .top a { color: var(--dim); text-decoration-color: var(--line-link); }
  .wm { position: relative; display: block; width: 10.58rem; max-width: 100%; aspect-ratio: 60 / 27; }
  .wm::before, .wm::after { content: ""; position: absolute; top: 0; bottom: 0; background: center / contain no-repeat; }
  .wm::before { left: 0; width: 44.67%; background-image: var(--pageprint); }
  .wm::after { right: 0; width: 80.33%; background-image: var(--wordmark); }
  /* Section pages carry the landing's section links; the current page keeps its cut underline. */
  .sitenav { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2) var(--space-links); }
  .sitenav a { color: var(--dim); text-decoration: none; position: relative; padding-bottom: var(--space-1); white-space: nowrap; }
  .top .sitenav a, .top > a:not(.wm) { min-width: 44px; min-height: 44px; display: inline-flex; align-items: center; }
  .sitenav a::after { content: ""; position: absolute; left: 0; right: 100%; bottom: -3px; height: 3px; background: var(--cut) left center / 200px 3px repeat-x; transition: right 220ms ease; }
  .sitenav a:focus-visible, .sitenav a[aria-current="page"] { color: var(--text); }
  @media (hover: hover) and (pointer: fine) { .top a:hover, .sitenav a:hover { color: var(--text); } .top .wm:hover { opacity: 0.85; } }
  .soon-banner { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3) var(--space-4); margin-bottom: var(--space-6); color: var(--dim); }
  .soon-sign { display: inline-block; padding: var(--space-1) var(--space-3); border: 1px solid var(--line-strong); color: var(--text); font-size: var(--text-small); transform: rotate(-2deg); }
  .table-scroll.is-soon { opacity: 0.4; }
  .sitenav a:is(:hover, :focus-visible)::after, .sitenav a[aria-current="page"]::after { right: 0; }
  /* The page image fades toward the text and the bottom edge. */
  .m { position: relative; }
  .m .head, .m .body { position: relative; z-index: 1; }
  .m .head { padding: var(--space-band) 0 var(--space-band); }
  /* The page title is the largest thing on the page: the display face, set tight. */
  .m .head h1 { font-size: var(--text-display); line-height: 1.02; margin-bottom: var(--space-6); max-width: 13ch; }
  .m .head h1:last-child { margin-bottom: 0; }
  .m .lede { font-size: var(--text-lede); line-height: 1.4; color: var(--text); max-width: 34ch; }
  .page-portal .m .head { padding: var(--space-6) 0 var(--space-5); }
  .page-portal .m .head h1 { font-size: var(--text-statement); line-height: 1.05; max-width: 24ch; margin-bottom: var(--space-3); }
  .page-portal .m .head h1:last-child { margin-bottom: 0; }
  .page-portal .m .lede { font-size: var(--text-body); color: var(--stone-dim); max-width: var(--measure); }
  .m .body { max-width: var(--measure); padding: 0; }
  /* A body of labelled sections takes the label column on top of the reading measure. */
  .m .body:has(> .sec) { max-width: 52rem; }
  .m .body p + p { margin-top: var(--space-4); }
  .m h3 { font-size: var(--text-body); display: flex; align-items: center; gap: var(--space-2); margin: var(--space-8) 0 var(--space-3); font-weight: 600; }
  .m dl { margin: 0; }
  .m dl div { display: grid; grid-template-columns: 11rem minmax(0, 1fr); gap: var(--space-4); padding: var(--space-3) 0; border-top: 1px solid var(--line); }
  .m dt { font-weight: 500; color: var(--text); }
  .m dl div:last-child { border-bottom: 1px solid var(--line); }
  .m dd { margin: 0; }
  .m dd .answer { margin: 0; padding-left: 1.1em; }
  .m dd .answer li + li { margin-top: var(--space-1); }
  .m table { width: 100%; border-collapse: collapse; font-size: var(--text-body); }
  /* Tables, one style everywhere: column heads are small dim labels over a cut rule, rows are hairlines. */
  .m thead th { text-align: left; color: var(--dim); font-size: var(--text-small); font-weight: 400; padding: 0 var(--space-3) var(--space-3) 0; vertical-align: bottom; background: var(--cut) left bottom / 100% 6px no-repeat; }
  .m tbody th { text-align: left; font-weight: 500; }
  .table-scroll { margin: -0.5rem calc(-1 * var(--gutter)); overflow-x: auto; }
  .table-scroll-inner { display: inline-block; min-width: 100%; padding: var(--space-2) var(--gutter); vertical-align: middle; }
  .table-scroll .table-populated { min-width: 36rem; }
  .table-scroll th, .table-scroll time { white-space: nowrap; }
  .table-scroll td { overflow-wrap: normal; }
  .m td { padding: var(--space-3) var(--space-3) var(--space-3) 0; border-bottom: 1px solid var(--line); vertical-align: top; }
  /* Loot log: grouped by raid night, distinct kind marks using only the site's ink, line, and accent tokens. */
  .loot-nights { display: flex; flex-direction: column; gap: var(--space-10); }
  .loot-night { content-visibility: auto; contain-intrinsic-size: auto 420px; }
  .loot-night-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-3); padding-bottom: var(--space-2); margin-bottom: var(--space-3); border-bottom: 1px solid var(--line-strong); }
  .loot-night-head h2 { font-family: var(--font-display); font-weight: 700; font-size: var(--text-h2); line-height: 1.1; letter-spacing: 0; }
  .loot-night-count { color: var(--dim); font-size: var(--text-small); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .loot-kind { display: inline-block; padding: var(--space-1) var(--space-2); border: 1px solid var(--line-strong); color: var(--text); font-size: var(--text-note); font-weight: 500; line-height: 1.25; white-space: nowrap; }
  .loot-kind[data-kind="offspec"] { border-color: var(--line); color: var(--dim); font-weight: 400; }
  .loot-kind[data-kind="prized"] { border-color: var(--accent); background: var(--raise-accent); color: var(--accent); font-weight: 600; }
  .loot-kind[data-kind="assigned"] { border-color: var(--accent); background: var(--accent); color: var(--bg); font-weight: 600; }
  .loot-table .loot-kind-cell { white-space: nowrap; }
  .loot-table tbody th { padding: var(--space-3) var(--space-4) var(--space-3) 0; border-bottom: 1px solid var(--line); vertical-align: top; white-space: normal; }
  .loot-table .loot-item { font-weight: 600; color: var(--text); }
  .loot-table .loot-reason { color: var(--stone-dim); font-size: var(--text-small); }
  @media (min-width: 681px) {
    .loot-table.table-populated { table-layout: fixed; }
    .loot-table.table-populated .loot-col-item { width: 30%; }
    .loot-table.table-populated .loot-col-to { width: 22%; }
    .loot-table.table-populated .loot-col-kind { width: 7.5rem; }
    .loot-table.table-populated.has-boss .loot-col-boss { width: 18%; }
    .loot-table.table-populated.has-boss .loot-col-item { width: 26%; }
    .loot-table.table-populated.has-boss .loot-col-to { width: 18%; }
    .loot-table.table-populated td { overflow-wrap: break-word; }
  }

  /* Public front door for signed-out visitors on /addon and /events. */
  .door { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: var(--space-8); align-items: start; margin-bottom: var(--space-block); }
  .door-copy { display: flex; flex-direction: column; gap: var(--space-4); max-width: var(--measure); }
  .door-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-4) var(--space-6); margin-top: var(--space-2); }
  .door-signin { display: inline-flex; align-items: center; justify-content: center; min-height: 48px; padding: var(--space-3) var(--space-6); background: var(--accent); color: var(--bg); font-family: var(--font-display); font-weight: 700; font-size: var(--text-lead); text-decoration: none; transition: background-color 140ms ease, color 140ms ease, transform 120ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { .door-signin:hover { background: var(--text); color: var(--bg); } }
  .door-signin:active { transform: scale(0.97); }
  .door-note { color: var(--stone-dim); font-size: var(--text-small); line-height: 1.55; max-width: var(--measure-narrow); }
  .door-apply { font-size: var(--text-body); margin-top: var(--space-2); }
  .door-media img { display: block; width: 100%; height: auto; border: 1px solid var(--stone-bevel); background: var(--stone-panel); }
  @media (max-width: 860px) { .door { grid-template-columns: minmax(0, 1fr); gap: var(--space-6); } }

  /* Officer prized loot review and Legendary assignments (/officers/prized). */
  .prized-wrap { max-width: 56rem; display: flex; flex-direction: column; gap: var(--space-10); }
  .prized-notice { padding: var(--space-3) var(--space-4); border-top: 2px solid var(--text); background: var(--stone-panel); font-size: var(--text-small); line-height: 1.5; max-width: var(--measure); }
  .prized-notice.is-error { border-top-color: var(--accent); background: var(--stone-sel); }
  .prized-sec { background: var(--cut) left top / 100% 6px no-repeat; padding-top: var(--space-6); }
  .prized-sec-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: var(--space-3) var(--space-6); margin-bottom: var(--space-3); }
  .prized-sec-head h2 { font-family: var(--font-display); font-weight: 700; font-size: var(--text-h2); line-height: 1.05; letter-spacing: 0; }
  .prized-sec-meta { color: var(--dim); font-size: var(--text-small); font-variant-numeric: tabular-nums; }
  .prized-copy { color: var(--dim); font-size: var(--text-small); max-width: var(--measure); margin-bottom: var(--space-5); }
  .prized-list { list-style: none; margin: 0; padding: 0; border-top: 1px solid var(--line); }
  .prized-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: var(--space-3) var(--space-6); padding: var(--space-4) 0; border-bottom: 1px solid var(--line); }
  .prized-row-info { min-width: 0; flex: 1 1 16rem; }
  .prized-row-title { display: block; font-weight: 600; color: var(--text); }
  .prized-row-sub { display: block; color: var(--dim); font-size: var(--text-small); margin-top: var(--space-1); font-variant-numeric: tabular-nums; }
  .prized-row-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
  .prized-row-actions form { margin: 0; }
  .prized-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: var(--space-2) var(--space-4); border: 1px solid var(--line-strong); color: var(--text); font-size: var(--text-small); font-weight: 500; line-height: 1.25; white-space: nowrap; transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease; }
  @media (hover: hover) and (pointer: fine) { .prized-btn:hover { border-color: var(--text); background: var(--raise); } }
  .prized-btn-accent { border-color: var(--accent); color: var(--accent); background: var(--raise-accent); }
  @media (hover: hover) and (pointer: fine) { .prized-btn-accent:hover { background: var(--accent); color: var(--bg); } }
  .prized-btn-primary { border-color: var(--text); background: var(--text); color: var(--bg); font-weight: 600; }
  @media (hover: hover) and (pointer: fine) { .prized-btn-primary:hover { border-color: var(--accent); background: var(--accent); color: var(--bg); } }
  .prized-btn-quiet { border-color: var(--line); color: var(--dim); }
  @media (hover: hover) and (pointer: fine) { .prized-btn-quiet:hover { border-color: var(--line-strong); color: var(--text); } }
  .prized-season { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; margin: 0; }
  .prized-select { min-height: 44px; padding: var(--space-2) var(--space-3); border: 1px solid var(--line-strong); background: var(--bg); color: var(--text); font: inherit; font-size: var(--text-small); line-height: 1.25; max-width: 100%; }
  .prized-select:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  .prized-btn:disabled { opacity: 0.4; cursor: not-allowed; pointer-events: none; }
  .prized-form input:disabled, .prized-form select:disabled { opacity: 0.45; cursor: not-allowed; }
  .prized-form { margin-top: var(--space-6); padding-top: var(--space-5); border-top: 1px solid var(--line); max-width: 40rem; }
  .prized-form h3 { margin: 0 0 var(--space-4); font-size: var(--text-h3); font-weight: 600; }
  .prized-form-inline { display: flex; flex-wrap: wrap; gap: var(--space-4); align-items: end; }
  .prized-form-inline .field { flex: 1 1 16rem; margin-bottom: 0; }
  .prized-empty { color: var(--dim); font-size: var(--text-small); padding: var(--space-3) 0; }

  /* Raider loot addon download, consent, and update guide (/addon). */
  .addon-wrap { max-width: 52rem; display: flex; flex-direction: column; gap: var(--space-10); }
  .addon-sec { background: var(--cut) left top / 100% 6px no-repeat; padding-top: var(--space-6); }
  .addon-sec-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: var(--space-3) var(--space-6); margin-bottom: var(--space-3); }
  .addon-sec-head h2 { font-family: var(--font-display); font-weight: 700; font-size: var(--text-h2); line-height: 1.05; letter-spacing: 0; }
  .addon-version-tag { color: var(--dim); font-size: var(--text-small); font-variant-numeric: tabular-nums; }
  .addon-copy { color: var(--text); font-size: var(--text-body); line-height: 1.55; max-width: var(--measure); margin-bottom: var(--space-5); }
  .m .addon-topics { margin: 0; border-top: 1px solid var(--line); }
  .m .addon-topics .addon-topic { display: grid; grid-template-columns: 14rem minmax(0, 1fr); gap: var(--space-2) var(--space-6); padding: var(--space-4) 0; border-top: 0; border-bottom: 1px solid var(--line); }
  .m .addon-topics dt { font-weight: 600; color: var(--text); font-size: var(--text-body); line-height: 1.4; }
  .m .addon-topics dd { margin: 0; color: var(--text); font-size: var(--text-small); line-height: 1.6; max-width: var(--measure); overflow-wrap: anywhere; }
  .m .addon-topics dd .addon-topic-list { margin: 0; padding-left: var(--space-5); display: flex; flex-direction: column; gap: var(--space-1); }
  .m .addon-topics dd code, .addon-note code { font-size: var(--text-note); padding: 0.08em 0.35em; background: var(--stone-panel); border: 1px solid var(--line); }
  .addon-download-sec { background-color: var(--raise); padding: var(--space-6); border: 1px solid var(--line-strong); border-top: 0; }
  .addon-download-primary { margin: var(--space-5) 0 var(--space-4); }
  .addon-download-primary a, .addon-download-primary button { display: inline-flex; align-items: center; justify-content: center; min-height: 48px; padding: var(--space-3) var(--space-6); background: var(--accent); color: var(--bg); font-weight: 600; font-size: var(--text-body); text-decoration: none; transition: background-color 140ms ease, color 140ms ease, transform 120ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { .addon-download-primary a:hover, .addon-download-primary button:hover { background: var(--text); color: var(--bg); } }
  .addon-other-systems { margin-top: var(--space-4); color: var(--dim); font-size: var(--text-small); }
  .addon-other-systems p { margin: 0 0 var(--space-2); }
  .addon-other-systems ul { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-5); list-style: none; margin: 0; padding: 0; }
  .addon-other-systems a { color: var(--text); text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 0.2em; display: inline-flex; align-items: center; min-height: 44px; }
  .addon-other-systems a:hover { text-decoration-color: var(--accent); }
  .addon-steps { margin: 0 0 var(--space-5); padding-left: var(--space-5); max-width: var(--measure); display: flex; flex-direction: column; gap: var(--space-2); font-size: var(--text-body); line-height: 1.55; }
  .addon-note { padding: var(--space-3) var(--space-4); border-top: 2px solid var(--accent); background: var(--stone-sel); max-width: var(--measure); font-size: var(--text-small); line-height: 1.55; }
  .addon-note p { margin: 0; }
  .m .addon-meta div { grid-template-columns: 11rem minmax(0, 1fr); }
  .m .note { color: var(--dim); font-size: var(--text-note); margin-top: var(--space-5); max-width: 38rem; }
  /* Section headings stay in the left column while the section scrolls. */
  /* Each section opens under a cut rule, as the landing's bands do. */
  .sec { display: grid; grid-template-columns: 12rem minmax(0, var(--measure)); column-gap: var(--space-8); align-items: start; margin-top: var(--space-block); padding-top: var(--space-block); background: var(--cut) left top / 100% 6px no-repeat; }
  .sec:first-child { margin-top: 0; }
  .m .sec h2.sub { position: sticky; top: 2rem; margin: 0; font-size: var(--text-h2); line-height: 1.08; }
  .sec .sec-body > p + p { margin-top: var(--space-4); }
  .sec dl { margin-top: 0; }
  /* A section already has a heading rail; a second term column would squeeze the text, so the term sits above it. */
  .sec dl div { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
  /* The section's cut rule is the list's top line; the first term sits level with the side-head. */
  .sec dl div:first-child { border-top: 0; padding-top: 0; }
  .page-wide .m .body { max-width: none; }
  /* Full width is for layout, not for reading: tables and documents keep a measure. */
  .page-wide .m .table-scroll { max-width: 64rem; }
  .page-wide .m .table-scroll.loot-scroll { max-width: none; }
  .page-wide .m .body > p { max-width: 38rem; }
  .rolesplit { display: grid; grid-template-columns: 15.5rem minmax(0, 38rem); gap: var(--space-10); align-items: start; }
  .structure-block { margin-top: var(--space-section); max-width: 44rem; }
  .rolelist a.all { padding-left: 0; color: var(--dim); font-size: var(--text-small); }
  .structure-block h2.sub { font-size: var(--text-h2); line-height: 1.1; margin: 0; }
  .rolelist { display: flex; flex-direction: column; background: var(--cut) left top / 100% 6px no-repeat; padding-top: var(--space-1); position: sticky; top: 2rem; }
  .rolelist .grp { font-size: var(--text-note); letter-spacing: 0.02em; color: var(--dim); padding: var(--space-4) 0 var(--space-2); }
  .rolelist .grp:first-child { padding-top: var(--space-2); }
  .structure { width: 100%; border-collapse: collapse; margin: var(--space-4) 0 0; font-size: var(--text-small); max-width: 38rem; }
  .structure th { text-align: left; font-weight: 600; padding: var(--space-3) var(--space-4) var(--space-3) 0; border-bottom: 1px solid var(--line); background: none; vertical-align: top; white-space: nowrap; }
  .structure td { padding: var(--space-3) 0; border-bottom: 1px solid var(--line); vertical-align: top; color: var(--text); }
  .rolelist a { display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-4); padding: var(--space-2) 0 var(--space-2) var(--space-4); text-decoration: none; color: var(--dim); position: relative; }
  .rolelist a span { display: block; font-weight: 600; color: var(--text); white-space: nowrap; }
  .rolelist a .n { font-weight: 400; color: var(--dim); font-variant-numeric: tabular-nums; font-size: var(--text-small); white-space: normal; text-align: right; }
  .rolelist a:hover span { text-decoration: underline; text-decoration-color: var(--accent); text-underline-offset: 0.2em; }
  .rolelist a.active::before { content: ""; position: absolute; left: -2px; top: 0.8rem; width: 14px; height: 14px; background: var(--accent); -webkit-mask: var(--crest-mark) no-repeat center / contain; mask: var(--crest-mark) no-repeat center / contain; }
  .roledetail { max-width: var(--measure); }
  .roledetail h2 { font-size: var(--text-figure); line-height: 1.1; margin: var(--space-10) 0 var(--space-3); }
  .roledetail .where { color: var(--dim); font-size: var(--text-small); margin: 0 0 var(--space-4); }
  details.more { margin-top: var(--space-5); border-top: 1px solid var(--line); }
  details.more summary { cursor: pointer; padding: var(--space-3) 0; color: var(--dim); list-style: none; }
  details.more summary::-webkit-details-marker { display: none; }
  details.more summary::before { content: "+ "; color: var(--accent); }
  details.more[open] summary::before { content: "\2212  "; }
  details.more summary:hover { color: var(--text); }
  details.more p { margin: 0 0 var(--space-4); color: var(--dim); }
  .roledetail h3 { display: block; font-size: var(--text-body); color: var(--text); margin: var(--space-5) 0 var(--space-1); font-weight: 600; }
  .roledetail p { margin: 0 0 var(--space-3); font-size: var(--text-body); }

  .field { display: flex; flex-direction: column; gap: var(--space-2); margin-bottom: var(--space-6); max-width: 34rem; }
  .field label { font-weight: 500; }
  .field .help { color: var(--dim); font-size: var(--text-small); line-height: 1.5; }
  .field input[type="text"], .field input[type="url"], .field select, .field textarea { font: inherit; color: var(--text); background: transparent; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; padding: var(--space-2) 0; width: 100%; }
  .field textarea { min-height: 7.5rem; resize: vertical; line-height: 1.5; }
  .field textarea[rows="2"], .field textarea[rows="3"] { min-height: 4.25rem; }
  .field select { appearance: none; -webkit-appearance: none; padding-right: var(--space-6); background: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 8'><path d='M1 1l5 5 5-5' fill='none' stroke='%238f8d88' stroke-width='1.2'/></svg>") right center / 12px 8px no-repeat; }
  .field select option { background: var(--bg); color: var(--text); }
  .field input:focus, .field select:focus, .field textarea:focus { border-bottom-color: var(--text); }
  .field input:focus-visible, .field select:focus-visible, .field textarea:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 4px; }

  /* Apply: a stage, one question at a time. Full viewport, the question in the display face, keyboard first.
     The progress is the page's top cut rule: the part that is done is in the accent. */
  .stage { position: relative; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; overflow: hidden; }
  .stage .bar { position: absolute; left: 0; top: 0; right: 0; height: 6px; background: var(--track); -webkit-mask: var(--cut) left center / 100% 6px no-repeat; mask: var(--cut) left center / 100% 6px no-repeat; }
  .stage .bar .fill { height: 100%; width: 0; background: var(--accent); transition: width 400ms ease; }
  .stage-top { display: flex; justify-content: space-between; align-items: center; width: 100%; max-width: var(--max); margin-inline: auto; padding: var(--space-6) var(--gutter) 0; position: relative; z-index: 2; }
  .stage-top .wm { width: 9.34rem; }
  .stage-print { position: absolute; top: -4vh; right: 0; width: min(44%, 720px); aspect-ratio: 1000 / 1035; opacity: 0.6; pointer-events: none; background: var(--pageprint) right top / contain no-repeat; -webkit-mask-image: linear-gradient(to left, #000 45%, transparent 100%), linear-gradient(to bottom, #000 60%, transparent 100%); -webkit-mask-composite: source-in; mask-image: linear-gradient(to left, #000 45%, transparent 100%), linear-gradient(to bottom, #000 60%, transparent 100%); mask-composite: intersect; }
  /* The question column starts on the page's left edge, under the wordmark; the print keeps the right side. */
  .stage-wrap { flex: 1; display: flex; align-items: center; width: 100%; max-width: var(--max); margin-inline: auto; padding: var(--space-8) var(--gutter) var(--space-24); position: relative; z-index: 1; }
  .screen { width: 100%; max-width: 44rem; }
  .screen[hidden] { display: none; }
  @keyframes rise { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: none; } }
  /* Where the applicant is, under one lit claw tick, as the raid status band labels its facts. */
  .screen .num { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); color: var(--dim); font-size: var(--text-small); }
  .screen .num::before { content: ""; flex: none; width: 18px; height: 18px; background: var(--accent); -webkit-mask: var(--crest-mark) no-repeat center / contain; mask: var(--crest-mark) no-repeat center / contain; }
  .screen .q { font-size: var(--text-h2); line-height: 1.08; max-width: 34ch; margin: 0 0 var(--space-4); }
  .screen .q.big { font-size: var(--text-h1); line-height: 1.02; max-width: 18ch; margin-bottom: var(--space-5); }
  /* The help tells the applicant what a good answer holds, so it is reading text, not a note. */
  .screen .help { font-size: var(--text-body); line-height: 1.55; max-width: 34rem; margin-bottom: var(--space-6); }
  .screen .help.small { color: var(--dim); font-size: var(--text-small); }
  .screen .outcome { font-size: var(--text-lead); line-height: 1.5; white-space: pre-line; margin-bottom: var(--space-6); max-width: 34rem; }
  .screen .help.small a { overflow-wrap: anywhere; }
  .screen .saved { margin-top: var(--space-8); }
  .screen .field { margin-bottom: var(--space-4); }
  /* The answer is written on a cut rule; the rule is in the accent while the field has focus. */
  .screen textarea, .screen input.line { display: block; width: 100%; font: inherit; font-size: var(--text-lede); line-height: 1.45; color: var(--text); background: var(--cut) left bottom / 100% 6px no-repeat; border: 0; border-radius: 0; padding: var(--space-2) 0 var(--space-3); resize: none; field-sizing: content; min-height: 2.6em; max-height: 40vh; overflow: auto; }
  .screen input.line { max-width: 20rem; resize: none; }
  .screen input.line[type="number"] { max-width: 8rem; appearance: textfield; }
  .screen input.line::-webkit-inner-spin-button, .screen input.line::-webkit-outer-spin-button { appearance: none; margin: 0; }
  .screen textarea::placeholder, .screen input.line::placeholder { color: var(--placeholder); }
  .screen textarea:focus, .screen input.line:focus { background-image: var(--cut-accent); }
  .screen textarea:focus-visible, .screen input.line:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 4px; }
  .screen .hint { color: var(--dim); font-size: var(--text-note); }
  .screen .hint b { color: var(--text); font-weight: 500; }
  .opts { display: flex; flex-direction: column; gap: var(--space-3); max-width: 34rem; }
  .opts.compact { gap: var(--space-2); }
  @media (min-width: 900px) { .opts.compact.wide { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2) var(--space-3); max-width: 40rem; } }
  .screen .warn { margin: 0 0 var(--space-4); max-width: 34rem; line-height: 1.55; padding: var(--space-3) var(--space-4); border-top: 2px solid var(--accent); background: var(--stone-panel); }
  .screen .link { text-decoration: underline; text-decoration-color: var(--accent); text-underline-offset: 0.2em; margin-top: var(--space-2); }
  .opts.compact .opt { padding: var(--space-2) var(--space-3); }
  .opts.compact .lbl { font-size: var(--text-body); }
  .opt { display: flex; align-items: center; gap: var(--space-4); padding: var(--space-3) var(--space-4); border: 1px solid var(--line-strong); cursor: pointer; transition: border-color 120ms ease, background 120ms ease; position: relative; }
  .opt input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  /* The text beside the "Other" choice is a plain line inside the choice's own outline. */
  .screen .opt input.other { position: static; opacity: 1; width: auto; height: auto; flex: 1; min-width: 0; min-height: 0; font-size: var(--text-body); padding: 0; background: none; border-bottom: 1px solid var(--dim); }
  .screen .opt input.other:focus { border-bottom-color: var(--accent); }
  .opt .key { flex: none; width: 1.6rem; height: 1.6rem; display: grid; place-items: center; border: 1px solid var(--dim); color: var(--dim); font-size: var(--text-small); line-height: 1; }
  .opt .lbl { font-size: var(--text-body); line-height: 1.35; }
  @media (hover: hover) and (pointer: fine) { .opt:hover { border-color: var(--dim); background: var(--raise); } .opt:hover .key { border-color: var(--text); color: var(--text); } }
  .opt:has(input:checked) { border-color: var(--accent); background: var(--raise-accent); }
  .opt:has(input:checked) .key { background: var(--accent); border-color: var(--accent); color: var(--bg); }
  .opt:has(input:focus-visible) { outline: 2px solid var(--focus-ring); outline-offset: 3px; }
  .opt.wide { max-width: 34rem; align-items: flex-start; }
  .opt.wide .key { margin-top: var(--space-1); }
  .screen .err { color: var(--text); font-size: var(--text-small); margin: 0 0 var(--space-4); max-width: 34rem; padding: var(--space-3) var(--space-4); border-top: 2px solid var(--accent); background: var(--stone-sel); }
  .screen .notice { margin: 0 0 var(--space-4); max-width: 34rem; }
  .policy-agreement { display: flex; flex-direction: column; gap: var(--space-2); }
  .policy-note { margin: 0; color: var(--dim); font-size: var(--text-small); }
  .policy-links { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-6); }
  .policy-link { color: var(--dim); font-size: var(--text-small); }
  .screen .stop { margin: 0 0 var(--space-4); max-width: 34rem; line-height: 1.55; padding: var(--space-3) var(--space-4); border-top: 2px solid var(--accent); background: var(--stone-panel); }
  .screen .stop button { margin-top: var(--space-3); text-decoration: underline; text-decoration-color: var(--accent); text-underline-offset: 0.2em; }
  .screen .actions { display: flex; align-items: center; gap: var(--space-4); margin-top: var(--space-6); }
  .ok { background: var(--text); color: var(--bg); font-weight: 600; font-size: var(--text-body); padding: 0.7em 1.2em; display: inline-flex; align-items: center; gap: 0.7em; text-decoration: none; transition: background-color 150ms ease, transform 120ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { .ok:hover { background: var(--accent); } }
  /* The review: each answer is reading text under its question, and the list opens under a cut rule. */
  .answers { margin: 0 0 var(--space-8); padding-top: var(--space-5); max-width: 40rem; background: var(--cut) left top / 100% 6px no-repeat; }
  .answers div { padding: var(--space-4) 0; border-top: 1px solid var(--line); }
  .answers div:first-child { border-top: 0; padding-top: 0; }
  .answers dt { display: flex; justify-content: space-between; gap: var(--space-4); color: var(--dim); font-size: var(--text-small); }
  .answers dt a { font-size: var(--text-note); text-decoration-color: var(--line-strong); flex: none; }
  .answers dd { margin: var(--space-2) 0 0; line-height: 1.5; white-space: pre-line; }
  .stage-nav { position: absolute; right: max(var(--gutter), calc((100vw - var(--max)) / 2)); bottom: 1.5rem; display: flex; gap: var(--space-1); z-index: 2; }
  .nav-btn { width: 2.4rem; height: 2.4rem; display: grid; place-items: center; background: var(--text); color: var(--bg); text-decoration: none; font-size: var(--text-body); transition: background-color 150ms ease, transform 120ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { .nav-btn:hover { background: var(--accent); } }
  .nav-btn[aria-disabled="true"] { opacity: 0.35; pointer-events: none; }
  /* The receipt's three steps: each number is a key figure, and the list opens under a cut rule. */
  .steps { list-style: none; margin: 0 0 var(--space-8); padding: var(--space-6) 0 0; max-width: 40rem; display: flex; flex-direction: column; gap: var(--space-5); background: var(--cut) left top / 100% 6px no-repeat; }
  .steps li { display: grid; grid-template-columns: var(--space-8) minmax(0, 1fr); gap: var(--space-3); align-items: start; }
  .step-n { color: var(--accent); font-size: var(--text-figure); line-height: 1; }
  .steps b { display: block; font-weight: 600; font-size: var(--text-h3); margin-bottom: var(--space-1); }
  .steps p { line-height: 1.55; margin: 0; }
  .screen.sent .actions { flex-wrap: wrap; gap: var(--space-4) var(--space-6); }
  .screen.sent .actions .hint { font-size: var(--text-small); }
  /* The receipt's state line tells the applicant what to do next, so it is reading text at reading measure. */
  .screen.sent .dim { color: var(--text); max-width: 34rem; margin-bottom: var(--space-6); }
  @media (prefers-reduced-motion: reduce) { .stage .bar .fill { transition: none; } }
  @media (max-width: 860px) { .stage-print { display: none; } .stage-wrap { align-items: flex-start; padding-top: var(--space-12); } }
  .dim { color: var(--dim); }

  /* The foot of every page: the mark, what the guild is, and every way onward, under one cut rule. */
  .foot { position: relative; z-index: 1; max-width: var(--max); margin-inline: auto; padding-inline: var(--gutter); }
  .foot-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: var(--space-columns); row-gap: var(--space-8); align-items: start; padding: var(--space-band) 0; background: var(--cut) left top / 100% 6px no-repeat; }
  .foot .wm { margin-bottom: var(--space-4); }
  .foot .wm:hover { opacity: 0.85; }
  .foot p { max-width: var(--measure-narrow); color: var(--dim); font-size: var(--text-small); line-height: 1.55; }
  .foot-nav { display: flex; gap: var(--space-columns); font-size: var(--text-small); }
  .foot-nav ul { display: flex; flex-direction: column; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .foot-nav a { color: var(--dim); text-decoration: none; white-space: nowrap; }
  .foot-nav a:hover { color: var(--text); text-decoration: underline; text-decoration-color: var(--accent); }
  .foot-nav a[href="/apply"] { color: var(--text); }

  /* Motion: the title rises once when a page opens, and each section rises once as it scrolls into view.
     The scroll part needs a view timeline; a browser without one shows the page still. */
  @keyframes reveal { from { opacity: 0; transform: translateY(1.25rem); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: no-preference) {
    .m .head h1 { animation: rise 560ms var(--ease-out) both; }
    .m .head .lede { animation: rise 560ms var(--ease-out) 90ms both; }
    .screen .num, .screen .q { animation: rise 420ms var(--ease-out) both; }
    .screen .help { animation: rise 420ms var(--ease-out) 70ms both; }
    .screen .field, .screen .answers, .screen .steps, .screen .outcome { animation: rise 420ms var(--ease-out) 140ms both; }
    .screen .actions { animation: rise 420ms var(--ease-out) 210ms both; }
  }

  @media (max-width: 860px) {
    /* The landing runs edge to edge on phones, with a one-unit gutter, without shadowing the tokens. */
    #p-home .wrap, #p-home .hero { max-width: none; padding-inline: var(--space-4); }
    .ident { position: relative; top: auto; left: auto; right: auto; transform: none; padding: 0; max-width: none; }
    .ident { margin-top: var(--space-6); }
    .lockup .print { width: min(62vw, 17rem); margin-left: 0; }
    .lockup .word { width: min(100%, 26rem); margin-top: calc(-1 * clamp(4rem, 20vw, 6rem)); }
    .hero .bar { position: static; padding: 0; flex-wrap: wrap; gap: var(--space-3) var(--space-5); justify-content: flex-start; }
    .hero .nav { flex-wrap: wrap; gap: var(--space-4); }
    .hero .bar { margin-bottom: var(--space-6); }
    .hero .print { display: block; width: min(62vw, 17rem); }
    .hero img { position: static; width: 100%; height: auto; }
    body::after { display: none; }
    .week li { grid-template-columns: minmax(0, 1fr); row-gap: var(--space-1); }
    .band { grid-template-columns: minmax(0, 1fr); row-gap: var(--space-4); }
    .week { grid-template-columns: minmax(0, 1fr); gap: var(--space-6); background: none; border-left: 1px solid var(--line); padding-left: var(--space-5); }
    .week li { padding: 0; border-top: 0; }
    .week li::before { left: calc(-1 * var(--space-5) - 6px); top: var(--space-1); }
      .m dl div { grid-template-columns: 6.5rem minmax(0, 1fr); }
    .rolesplit { grid-template-columns: 1fr; gap: var(--space-12); }
    /* A shared posting link opens on the posting; the list of roles follows it. */
    .rolesplit .roledetail { order: -1; }
    .sec { grid-template-columns: 1fr; row-gap: var(--space-3); }
    .sec h2.sub { position: static; }
    .rolelist { position: static; }
    .m.has-rail { grid-template-columns: minmax(0, 1fr); }
    .m.has-rail > .rail { grid-column: 1; grid-row: auto; position: static; margin-top: var(--space-band); padding: var(--space-band) 0 0; border-left: 0; border-top: 1px solid var(--line); }
    .m .note, .top, .m .close,
    .rolelist .grp, .rolelist a .n, .screen .help.small, .screen .hint,
    .screen .err, .answers dt a, .answers dd { font-size: var(--text-body); }
    .nav-btn { width: 48px; height: 48px; }
    .opts.compact .opt { min-height: 48px; }
    .stage-top .wm, .top .wm { min-height: 48px; }
    .m .close, .stage-top > a:not(.wm), .top > a:not(.wm), .rolelist a { min-height: 48px; display: flex; align-items: center; }
    .rail-links { gap: 0; }
    .rail-links a, .policy-link, .answers dt a, .screen .link, .screen .stop button { display: inline-flex; align-items: center; min-height: 44px; }
    .policy-links { gap: 0 var(--space-6); }
    .more-link { gap: 0 var(--space-6); }
    a.more { display: inline-flex; align-items: center; min-height: 44px; padding-bottom: 0; background-position: left calc(50% + 0.75em); }
    .top { flex-wrap: wrap; row-gap: var(--space-1); }
    .sitenav { justify-content: flex-start; width: 100%; gap: 0 var(--space-5); }
    .sitenav a { min-height: 44px; display: flex; align-items: center; }
    .sitenav a::after { bottom: 8px; }
    .screen .actions { flex-wrap: wrap; }
    .answers dd { overflow-wrap: anywhere; }
    .m .body:has(> .sec) { max-width: 38rem; }
    .foot-row { grid-template-columns: minmax(0, 1fr); }
    .foot-nav a { display: flex; align-items: center; min-height: 44px; }
    .foot-nav ul { gap: 0; }
  }
  @media (max-width: 700px) {
    .page-portal .m .head { padding: var(--space-4) 0 var(--space-4); }
    .page-portal .m .head h1 { font-size: var(--text-h2); }
  }
  @media (max-width: 680px) {
    .loot-scroll { margin-inline: 0; overflow-x: visible; }
    .loot-scroll .table-scroll-inner { display: block; padding: 0; }
    .loot-scroll .loot-table.table-populated { min-width: 0; }
    .loot-table.table-populated thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .loot-table.table-populated tbody { display: block; background: var(--cut) left top / 100% 6px no-repeat; padding-top: var(--space-1); }
    .loot-table.table-populated tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "item kind" "to to" "reason reason"; column-gap: var(--space-3); row-gap: var(--space-1); padding: var(--space-4) 0; border-bottom: 1px solid var(--line); align-items: baseline; }
    .loot-table.table-populated.has-boss tr { grid-template-areas: "item kind" "to boss" "reason reason"; }
    .loot-table.table-populated th, .loot-table.table-populated td { padding: 0; border-bottom: 0; white-space: normal; }
    .loot-table.table-populated .loot-item { grid-area: item; font-size: var(--text-body); }
    .loot-table.table-populated .loot-kind-cell { grid-area: kind; justify-self: end; }
    .loot-table.table-populated .loot-to { grid-area: to; font-size: var(--text-small); }
    .loot-table.table-populated .loot-boss { grid-area: boss; color: var(--dim); font-size: var(--text-note); }
    .loot-table.table-populated .loot-reason { grid-area: reason; margin-top: var(--space-1); font-size: var(--text-small); }
    .prized-row-actions { width: 100%; }
    .prized-row-actions form { flex: 1 1 auto; }
    .prized-season { flex-wrap: nowrap; }
    .prized-select { min-height: 44px; flex: 1 1 auto; min-width: 0; }
    .prized-btn { min-height: 44px; width: 100%; }
    .prized-sec-head .prized-btn { width: auto; }
    .prized-season .prized-btn { width: auto; flex: 0 0 auto; }
    .m .addon-topics .addon-topic { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
    .addon-download-sec { padding: var(--space-5) var(--space-4); }
    .addon-download-primary a, .addon-download-primary button { width: 100%; }
    .m .addon-meta div { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
  }
  @media (max-width: 560px) {
    .structure tr { display: grid; grid-template-columns: minmax(0, 1fr); }
    .structure th { padding-bottom: var(--space-1); border-bottom: 0; }
    .structure td { padding-top: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
    a, .apply, .apply::after, .ok, .ok::after, .nav-btn, .hero .nav a::after, .sitenav a::after, .opt, .addon-download-primary a, .addon-download-primary button { transition: none; }
  }

  .crew-expectation { max-width: var(--measure); margin-bottom: var(--space-6); }
  .apply:focus-visible, .ok:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 3px; }
  .hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-5); margin-top: var(--space-6); }
  .hero-actions a:not(.apply) { display: inline-flex; align-items: center; min-height: 44px; }
  .crew-heads, .crew-sides { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .crew-heads h3 { font: 700 var(--text-h2)/1.1 var(--font-display); }
  .raid-line { border-block: 1px solid var(--line); color: var(--text); font-size: var(--text-small); line-height: 1.4; }
  .raid-line-row { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: var(--space-6); row-gap: var(--space-1); padding-block: var(--space-3); }
  .raid-line p { margin: 0; }
  .raid-line p:empty { display: none; }
  .raid-line-when { display: flex; align-items: baseline; gap: var(--space-3); }
  .raid-line-label, .raid-line-count { color: var(--dim); }
  .raid-line-date { font: 700 var(--text-lead)/1.2 var(--font-display); }
  .raid-line-crews { display: flex; gap: var(--space-6); margin: 0 0 0 auto; padding: 0; list-style: none; }
  .raid-line-crews li { display: flex; align-items: baseline; gap: var(--space-2); }
  .raid-line-crews b { font: 700 var(--text-small)/1.4 var(--font-display); }
  .raid-line-crews [data-band-crew="amber"] b { color: var(--accent); }
  .raid-line-crews p { color: var(--dim); }
  .raid-line-link { color: var(--text); text-underline-offset: 0.2em; min-height: 44px; display: inline-flex; align-items: center; }
  .raid-line-link:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 3px; }
  .crew-seam { padding: var(--space-band) 0; min-width: 0; }
  .crew-intro { margin-bottom: var(--space-8); }
  .crew-seam-names .crew-intro h2 { display: none; }
  .crew-intro h2 { font: 700 var(--text-h2)/1.1 var(--font-display); }
  .crew-heads > div:first-child, .crew-side:first-child { text-align: right; padding-right: var(--space-4); }
  .crew-heads p { font-size: var(--text-small); }
  .crew-row { margin-top: var(--space-6); content-visibility: auto; contain-intrinsic-size: auto 240px; }
  .crew-row h3 { text-align: center; font-size: var(--text-small); }
  .crew-side { color: var(--text); min-width: 0; }
  .crew-side[data-crew="amber"] { border-color: var(--accent); }
  .crew-side ul, .crew-unassigned ul { list-style: none; display: flex; flex-wrap: wrap; gap: var(--space-2); margin: var(--space-2) 0; padding: 0; }
  .crew-side:first-child ul { justify-content: flex-end; }
  .crew-person, .crew-open { justify-content: center; }
  .crew-seam-names .crew-person { max-width: 100%; }
  .crew-seam-names .crew-side ul { flex-direction: column; }
  .crew-unassigned { border-top: 1px solid var(--line); padding-top: var(--space-6); margin-top: var(--space-8); }
  @media (max-width: 860px) {
    .m .sec h2.sub { position: static; }
    .m .sec dl div { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
    .hero .nav a { min-height: 44px; display: inline-flex; align-items: center; }
  }

  .apply { background: var(--accent); font-family: var(--font-display); font-weight: 700; font-size: var(--text-figure); min-height: 3.5rem; }
  @media (hover: hover) and (pointer: fine) { .apply:hover { background: var(--text); } }
  .crew-intro h2 { font-size: var(--text-h1); }
  .m.has-rail > .body:has(.crew-seam) { grid-column: 1 / -1; }
  /* The crews use the full width, so the rail must not follow the scroll over them. */
  .m.has-rail:has(.crew-seam) > .rail { position: static; }
  .m .crew-seam h3 { display: block; margin: 0; }
  .m .body .crew-seam p + p { margin-top: 0; }
  .seam-body { position: relative; }
  .seam-body::before { content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 6px; transform: translateX(-50%); background: var(--text); -webkit-mask: var(--cut-up) center / 100% 100% no-repeat; mask: var(--cut-up) center / 100% 100% no-repeat; pointer-events: none; }
  .crew-heads > div + div, .crew-side + .crew-side { border: 0; padding-left: var(--space-4); }
  .crew-row h3 { position: relative; text-align: center; }
  .crew-row h3 > span:first-child { background: var(--bg); padding: 0 var(--space-3); }
  .crew-person, .crew-open { position: relative; display: grid; place-items: center; width: 4rem; height: 4rem; min-width: 0; min-height: 0; padding: 0; border: 0; color: var(--text); text-decoration: none; transition: color 160ms ease; }
  .crew-person[data-crew="amber"] { color: var(--accent); }
  .crew-person.non-seat, .crew-open { color: var(--open); }
  .crew-person:hover, .crew-person:focus-visible, .crew-open:hover, .crew-open:focus-visible { color: var(--accent); }
  .class-mark { display: block; width: 2.5rem; height: 2.5rem; flex: none; background: center / contain no-repeat; }
  /* A member is the round class badge with a thin ring in the crew colour; only an open seat keeps the carved square. */
  .crew-person .class-mark { width: 3.5rem; height: 3.5rem; border-radius: 50%; box-shadow: 0 0 0 2px currentColor; }
  .crew-person .crew-name { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .crew-seam:not(.crew-seam-names) .crew-person:focus .crew-name { position: absolute; z-index: 3; top: 100%; left: 0; width: max-content; max-width: 12rem; height: auto; overflow: visible; clip: auto; padding: var(--space-1) var(--space-2); background: var(--bg); border: 1px solid var(--line); white-space: normal; }
  .crew-name small { display: block; color: var(--dim); font-size: var(--text-note); }
  .crew-tally { margin: 0; font: 600 var(--text-small)/1.25rem var(--font-display); font-variant-numeric: tabular-nums; color: var(--text); }
  .crew-side:first-child .crew-tally { text-align: right; }
  .crew-side[data-crew="amber"] .crew-tally { color: var(--accent); }
  .crew-seam-names .crew-side:first-child li { justify-content: flex-end; }
  .crew-seam-names .crew-open { width: 2rem; height: 2rem; }
  .crew-seam-names .crew-side li { display: flex; align-items: center; min-height: 44px; min-width: 0; max-width: 100%; }
  .crew-seam-names .crew-person { display: flex; justify-content: flex-start; width: 100%; min-width: 0; height: auto; min-height: 44px; gap: var(--space-2); }
  .crew-seam-names .crew-side:first-child .crew-person { flex-direction: row-reverse; }
  .crew-seam-names .crew-person .crew-name { position: static; width: auto; height: auto; min-width: 0; overflow: hidden; clip: auto; text-overflow: ellipsis; white-space: nowrap; }
  .crew-seam-names .class-mark { width: 2rem; height: 2rem; }
  .crew-seam[data-placed="false"] .seam-body::before, .crew-seam[data-placed="false"] .crew-heads { display: none; }
  .crew-seam[data-placed="false"] .crew-tally { display: none; }
  .crew-seam[data-placed="false"] .crew-sides { display: block; }
  .crew-seam[data-placed="false"] .crew-side:first-child { padding: 0; text-align: left; }
  .crew-seam[data-placed="false"] .crew-side:first-child ul { justify-content: flex-start; }
  .crew-seam:not(.crew-seam-names)[data-placed="false"] .crew-rows { margin-top: var(--space-6); }
  .crew-seam:not(.crew-seam-names)[data-placed="false"] .crew-row { display: grid; grid-template-columns: 9.5rem minmax(0, 1fr); gap: var(--space-6); align-items: center; margin-top: 0; padding: var(--space-4) 0; border-top: 1px solid var(--line); }
  .crew-seam:not(.crew-seam-names)[data-placed="false"] .crew-row h3 { text-align: left; font-family: var(--font-display); font-weight: 700; font-size: var(--text-lead); line-height: 1.15; }
  .crew-seam:not(.crew-seam-names)[data-placed="false"] .crew-row h3 > span:first-child { background: none; padding: 0; }
  .crew-row-count { display: none; }
  .crew-seam:not(.crew-seam-names)[data-placed="false"] .crew-row-count { display: block; font-family: var(--font-body); font-weight: 400; font-size: var(--text-small); color: var(--dim); margin-top: var(--space-1); }
  .crew-seam-names[data-placed="false"] .crew-side:first-child .crew-person { flex-direction: row; justify-content: flex-start; text-align: left; }
  .crew-seam[data-placed="false"] .crew-side:nth-child(2) { display: none; }
  .crew-unassigned[hidden] { display: none; }
  a.more { color: var(--text); font-size: var(--text-body); font-weight: 600; text-decoration: none; padding-bottom: 0.2em; background: var(--cut) left bottom / 100% 6px no-repeat; }
  @media (max-width: 860px) {
    .raid-line-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); column-gap: var(--space-4); padding-block: var(--space-4); }
    .raid-line-when, .raid-line-time, .raid-line-count, .raid-line-link { grid-column: 1 / -1; }
    .raid-line-when { flex-direction: column; gap: 0; }
    .raid-line-crews { display: contents; }
    .raid-line-crews li { flex-direction: column; gap: 0; margin-top: var(--space-3); }
    .m.has-rail > .body:has(.crew-seam) { grid-column: 1; }
  }
  @media (max-width: 700px) {
    .page-portal .m .head { padding: var(--space-4) 0 var(--space-4); }
    .page-portal .m .head h1 { font-size: var(--text-h2); }
  }
  @media (max-width: 680px) {
    .crew-seam:not(.crew-seam-names)[data-placed="false"] .crew-row { grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
    .crew-seam-names .crew-open { width: 2.75rem; height: 2.75rem; }
    .crew-person, .crew-open { width: 2.75rem; height: 2.75rem; }
    .crew-seam:not(.crew-seam-names) .crew-person .class-mark { width: 2.5rem; height: 2.5rem; }
    .class-mark { width: 1.75rem; height: 1.75rem; }
    .ident { display: flex; flex-direction: column; align-items: flex-start; }
  }

  /* The class word only takes the class colour, so the crew colour stays on the name and ring. */
  ${classes.map(name => `.crew-name small[data-class="${name}"], [data-rosters] [data-class="${name}"] { color: var(--class-${name}); }`).join("\n  ")}
  .crew-seam > p:last-child { display: flex; justify-content: flex-start; margin-top: var(--space-8); }
  .crew-seam-names[data-placed="false"] .crew-row h3 { max-width: 24rem; margin-inline: auto; text-align: left; }
  .crew-seam-names[data-placed="false"] .crew-row h3 > span:first-child { padding: 0; }
  @media (max-width: 560px) {
    .hero .nav a[href="/apply"] { display: none; }
  }
  .addon-band { padding: var(--space-block) 0 var(--space-section); border-top: 1px solid var(--line); }
  .addon-band > h2 { font: 700 var(--text-h2)/1.05 var(--font-display); margin: 0; }
  .addon-lede { max-width: var(--measure-narrow); margin: var(--space-3) 0 var(--space-6); }
  .addon-band .addon-tabs:not([hidden]) { display: flex; gap: var(--space-6); border-bottom: 1px solid var(--line); margin-bottom: var(--space-6); }
  .addon-band .addon-tab { flex: 0 0 auto; min-height: 48px; padding: 0 var(--space-1); background: none; border: 0; border-bottom: 3px solid transparent; color: var(--dim); font: 700 var(--text-lead)/1 var(--font-display); white-space: nowrap; cursor: pointer; }
  .addon-band .addon-tab:hover { color: var(--text); }
  .addon-band .addon-tab[aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); }
  .addon-band .addon-tab:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -3px; }
  .addon-band .addon-panel[hidden] { display: none; }
  .addon-band .addon-panel + .addon-panel { margin-top: var(--space-block); }
  .addon-band .addon-panel h3 { font: 700 var(--text-lead)/1.2 var(--font-display); margin: 0 0 var(--space-2); }
.addon-shots { container-type: inline-size; }
.shot-set { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-5); align-items: start; }
.shot { position: relative; margin: 0; }
.shot-open { position: relative; display: block; text-decoration: none; cursor: zoom-in; }
.shot-open img { display: block; width: 100%; height: auto; background: var(--raise); border: 1px solid var(--line-strong); transition: border-color 150ms ease; }
.shot figcaption { margin-top: var(--space-2); color: var(--dim); font-size: var(--text-note); line-height: 1.45; }
/* The corner mark shows, without hover, that a large shot opens. */
.shot-lead .shot-open::before { content: ""; position: absolute; right: var(--space-2); bottom: var(--space-2); width: var(--space-8); height: var(--space-8); border: 1px solid var(--line-strong); background: var(--bg) url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23e8e6e1' stroke-width='1.5'><path d='M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9'/></svg>") center / var(--space-4) no-repeat; }
.shot-rows { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3) var(--space-6); align-content: start; }
.shot-row { display: grid; grid-template-columns: 8rem minmax(0, 1fr); gap: var(--space-4); align-items: center; }
.shot-row .shot-open { position: static; }
/* The whole row is the target, not only the small image. */
.shot-row .shot-open::after { content: ""; position: absolute; inset: 0; }
.shot-row figcaption { margin: 0; color: var(--text); font-size: var(--text-small); }
@container (min-width: 40rem) { .shot-rows { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container (min-width: 49rem) {
  .shot-set.is-pair { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-6); }
  .shot-set.is-list { grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); gap: var(--space-8); }
  .shot-set.is-list .shot-rows { grid-template-columns: minmax(0, 1fr); }
  .shot-set:not(.is-pair, .is-list) { max-width: 44rem; }
}
@media (hover: hover) and (pointer: fine) {
  .shot-open:hover img { border-color: var(--accent); }
  .shot-dialog-head button:hover { color: var(--text); }
}

.shot-dialog { width: min(100vw - var(--space-8), (100dvh - 9.5rem) * var(--shot-ratio, 1.4634), var(--shot-max, 1200px)); max-width: none; max-height: none; padding: 0; overflow: hidden; overscroll-behavior: contain; background: var(--bg); color: var(--text); border: 1px solid var(--line-strong); opacity: 0; transform: translateY(8px); transition: opacity 120ms var(--ease-out), transform 120ms var(--ease-out), overlay 120ms allow-discrete, display 120ms allow-discrete; }
.shot-dialog::backdrop { background: var(--bg); opacity: 0; transition: opacity 120ms var(--ease-out), overlay 120ms allow-discrete, display 120ms allow-discrete; }
.shot-dialog[open] { opacity: 1; transform: none; transition-duration: 180ms; }
@starting-style { .shot-dialog[open] { opacity: 0; transform: translateY(8px); } }
.shot-dialog[open]::backdrop { opacity: 0.85; transition-duration: 180ms; }
@starting-style { .shot-dialog[open]::backdrop { opacity: 0; } }
.shot-dialog-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-height: var(--space-12); padding: 0 var(--space-2); }
.shot-dialog-nav { display: flex; align-items: center; gap: var(--space-2); }
.shot-dialog-nav[hidden] { display: none; }
.shot-dialog-nav span { padding-left: var(--space-2); color: var(--dim); font-size: var(--text-small); font-variant-numeric: tabular-nums; }
.shot-dialog-head button { min-width: 44px; min-height: 44px; padding: var(--space-1) var(--space-2); color: var(--dim); font-size: var(--text-small); }
.shot-dialog-head button:focus-visible { outline-offset: -2px; }
.shot-dialog-head [data-shot-close] { margin-left: auto; }
.shot-dialog-stage { aspect-ratio: var(--shot-ratio, 1.4634); background: var(--raise); border-block: 1px solid var(--line); }
.shot-dialog-stage img { display: block; width: 100%; height: 100%; object-fit: contain; }
.shot-dialog-caption { margin: 0; padding: var(--space-3) var(--space-4); min-height: calc(2lh + var(--space-6)); font-size: var(--text-small); line-height: 1.45; }
@media (max-width: 560px) { .shot-dialog { width: 100vw; border-left: 0; border-right: 0; } }
/* A phone on its side: the shot takes the full height, and the controls go to the right. */
@media (max-height: 480px) and (orientation: landscape) {
  .shot-dialog { width: min(100vw - var(--space-4), (100dvh - var(--space-4)) * var(--shot-ratio, 1.4634) + 14rem); border: 1px solid var(--line-strong); }
  .shot-dialog-inner { display: grid; grid-template-columns: minmax(0, 1fr) 14rem; grid-template-rows: auto 1fr; }
  .shot-dialog-stage { grid-column: 1; grid-row: 1 / -1; border-block: 0; border-right: 1px solid var(--line); }
  .shot-dialog-head, .shot-dialog-caption { grid-column: 2; }
}
@media (prefers-reduced-motion: reduce) { .shot-open img, .shot-dialog, .shot-dialog::backdrop { transition: none; } }
  .addon-intro { max-width: var(--measure-narrow); margin: 0 0 var(--space-5); }
  .addon-band.is-tabbed .addon-panel h3 { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .addon-band.is-tabbed .addon-panel + .addon-panel { margin-top: 0; }
  @media (max-width: 560px) {
    .addon-band .addon-tabs:not([hidden]) { display: grid; grid-template-columns: 1fr 1fr; gap: 0 var(--space-4); border-bottom: 0; }
    .addon-band .addon-tab { text-align: left; border-bottom: 1px solid var(--line); box-shadow: inset 0 -3px 0 transparent; }
    .addon-band .addon-tab[aria-selected="true"] { box-shadow: inset 0 -3px 0 var(--accent); }
  }
  /* The class icons keep their file names, so bump ?v= when an icon image changes; browsers would show a cached old copy. */
  ${classes.map(name => `.class-mark[data-class="${name}"] { background-image: url(/images/classes/${name}.webp?v=2); }`).join("\n  ")}

  html { -webkit-tap-highlight-color: transparent; -webkit-text-size-adjust: 100%; }
  a, button, summary { touch-action: manipulation; }
  button, summary, .sitenav a { -webkit-user-select: none; user-select: none; }
  .m.has-rail > .body:has(.crew-seam) .crew-seam { padding-top: 0; }
  .crew-seam-names .crew-intro { margin-bottom: var(--space-4); }
  .m .crew-seam-names[data-placed="false"] .crew-row h3 { max-width: none; margin: var(--space-8) 0 0; text-align: left; font-size: var(--text-small); font-weight: 600; color: var(--dim); border-bottom: 1px solid var(--line); padding-bottom: var(--space-2); }
  .crew-seam-names[data-placed="false"] .crew-side:first-child ul { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 15rem), 1fr)); gap: var(--space-1) var(--space-6); max-width: none; margin-inline: 0; justify-content: start; }
  .crew-seam-names[data-placed="false"] .crew-name { font-size: var(--text-body); }
  .crew-seam-names[data-placed="false"] .crew-name small { display: inline; font-size: var(--text-note); }
  .crew-seam-names[data-placed="false"] .crew-name small:first-of-type::before { content: "\a"; white-space: pre; }
  .crew-seam-names[data-placed="false"] .crew-name small:not(:empty) + small::before { content: " · "; color: var(--dim); }
  .m .body:has(.crew-seam) > .updated { margin-bottom: var(--space-3); }
  #p-privacy .body h2, #p-terms .body h2 { margin-top: var(--space-block); margin-bottom: var(--space-3); }
  #p-privacy .body ul, #p-terms .body ul { padding-left: var(--space-5); }
  #p-privacy .body li + li, #p-terms .body li + li { margin-top: var(--space-2); }
  @media (max-width: 860px) {
    .crew-seam-names[data-placed="false"] .crew-side:first-child ul { padding-left: 0; }
    .crew-seam-names[data-placed="false"] .crew-side:first-child .crew-person { padding-left: calc(var(--space-1) / 2); }
    .top:has(.sitenav) { display: flex; flex-wrap: wrap; }
    .top .sitenav { display: flex; flex-wrap: wrap; overflow: visible; width: 100%; margin: 0; padding: 0; gap: 0 var(--space-5); }
    .top .sitenav a { padding: 0; min-width: 44px; min-height: 44px; display: inline-flex; align-items: center; }
    .top .sitenav a[href="/apply"] { position: relative; inset: auto; color: var(--accent); font-weight: 600; font-size: inherit; }
    .raid-line p.raid-line-count { display: block; min-height: 1.4em; font-variant-numeric: tabular-nums; }
  }
  @media (min-width: 320px) and (max-width: 560px) {
    .top .sitenav { display: grid; grid-template-columns: repeat(3, max-content); justify-items: start; justify-content: space-between; }
  }
  @media (max-width: 380px) {
    .top .sitenav { gap: 0 var(--space-2); font-size: var(--text-note); }
  }
`;
