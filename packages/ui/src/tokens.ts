export const tokensCss = String.raw`
  :root {
    --bg: #0f0f0f;
    --text: #e8e6e1;
    --dim: #b8b4ab;
    --line: #262626;
    --accent: #de8e44;
    --accent-text: #f2a44e;
    --focus-ring: #ffb65c;
    /* Supporting shades. Each has one job; nothing else may introduce a colour. */
    --role-damage: #ff9a8c;
    --open: #a8a49c;        /* an open seat, a cleared value, a rule that is off */
    /* The game class colours, for the class names on the roster. Shaman is lighter than in game for 4.5:1 on --bg. */
    --class-warrior: #c69b6d;
    --class-paladin: #f48cba;
    --class-hunter: #aad372;
    --class-rogue: #fff468;
    --class-priest: #ffffff;
    --class-shaman: #2f8fff;
    --class-mage: #3fc7eb;
    --class-warlock: #8788ee;
    --class-druid: #ff7c0a;
    --track: #333130;       /* the unlit part of a progress track */
    --line-strong: #78736a; /* the outline of a choice row */
    --placeholder: #a8a49c; /* placeholder text in a field */
    --raise: #141414;       /* a row under the pointer */
    --raise-accent: #161310;/* a chosen row */
    /* Carved Stone surfaces and accents, shared with the Quartermaster addon. */
    --stone-rail: #141311;
    --stone-panel: #1a1917;
    --stone-control: #242220;
    --stone-sel: #342214;
    --stone-bevel: #3d3a35;
    --stone-edge: #78736a;
    --stone-dim: #c4c0b7;

    /*
     * Two faces of one family. Reading text is IBM Plex Sans. Titles, side-heads, and key
     * figures are IBM Plex Sans Condensed at one weight, in sentence case.
     */
    --font-body: 'IBM Plex Sans', 'Plex Fallback', 'Helvetica Neue', Arial, sans-serif;
    --font-display: 'IBM Plex Sans Condensed', 'Plex Condensed Fallback', 'IBM Plex Sans', 'Arial Narrow', Arial, sans-serif;

    /*
     * Type scale. Ten steps; every font-size on the site is one of these.
     * Fixed steps for reading text, fluid steps only for display sizes.
     */
    --text-note: 0.875rem;                          /* table notes, hints, group labels */
    --text-small: 0.9375rem;                        /* secondary text, navigation, labels */
    --text-body: 1.0625rem;                         /* reading text */
    --text-h3: 1.125rem;                            /* sub-headings */
    --text-lead: 1.25rem;                           /* emphasised values, card titles */
    --text-lede: clamp(1.25rem, 2vw, 1.625rem);     /* the paragraph under a page title */
    --text-figure: clamp(1.375rem, 2vw, 1.875rem);  /* raid times, answers, large numbers */
    --text-h2: clamp(1.625rem, 2.6vw, 2.25rem);     /* section titles, the application question */
    --text-h1: clamp(2.25rem, 4.5vw, 3.5rem);       /* part titles, the application title */
    --text-hero: clamp(2.5rem, 5vw, 4.7rem);
    --text-statement: clamp(2rem, 3.6vw, 3.25rem);
    --text-display: clamp(2.5rem, 8vw, 6.5rem);       /* page titles, in the display face only */

    /* Spacing scale, in quarter-rem steps. Every padding, margin, and gap uses one. */
    --space-1: 0.25rem;
    --space-2: 0.5rem;
    --space-3: 0.75rem;
    --space-4: 1rem;
    --space-5: 1.25rem;
    --space-6: 1.5rem;
    --space-8: 2rem;
    --space-10: 2.5rem;
    --space-12: 3rem;
    --space-16: 4rem;
    --space-20: 5rem;
    --space-24: 6rem;
    --space-block: clamp(2rem, 4vw, 3rem);          /* between parts of one section */
    --space-band: clamp(3rem, 5vw, 5rem);           /* above and below a band such as the team strip or a page head */
    --space-columns: clamp(2rem, 4vw, 4rem);        /* between side-by-side columns */
    --space-links: clamp(1.25rem, 2vw, 2rem);       /* between links in a row */
    --space-section: clamp(4rem, 8vw, 7rem);        /* between sections */

    /* Motion. One curve; an entrance is short and plays once. */
    --ease-out: cubic-bezier(0.2, 0.7, 0.2, 1);

    /* Reading measures. */
    --line-link: #807e79;
    --measure: 60ch;
    --measure-narrow: 48ch;
    --gutter: clamp(1rem, 4vw, 3rem);
    --max: 72rem;
    --cut: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 6' preserveAspectRatio='none'><path fill='%23e8e6e1' d='M0 2.4 C40 1.6 70 3.4 110 2.2 S190 3.8 230 2.6 300 1.8 340 3.0 380 2.0 400 2.4 L400 3.6 C380 3.4 340 4.4 300 3.4 S230 4.4 190 4.8 110 3.4 70 4.6 40 3.6 0 3.6 Z'/></svg>");
    /* The same carved line in the accent: the underline of the one heading that is a statement. */
    --cut-accent: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 6' preserveAspectRatio='none'><path fill='%23de8e44' d='M0 2.4 C40 1.6 70 3.4 110 2.2 S190 3.8 230 2.6 300 1.8 340 3.0 380 2.0 400 2.4 L400 3.6 C380 3.4 340 4.4 300 3.4 S230 4.4 190 4.8 110 3.4 70 4.6 40 3.6 0 3.6 Z'/></svg>");
    --cut-up: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 6 400' preserveAspectRatio='none'%3E%3Cpath d='M2.4 0 C1.6 40 3.4 70 2.2 110 S3.8 190 2.6 230 1.8 300 3 340 2 380 2.4 400 L3.6 400 C3.4 380 4.4 340 3.4 300 S4.4 230 4.8 190 3.4 110 4.6 70 3.6 40 3.6 0 Z'/%3E%3C/svg%3E");
  --crest-mark: url("data:image/webp;base64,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");
    --grain: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 0.93  0 0 0 0 0.90  0 0 0 0 0.85  0 0 0 0.55 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>");
    --wordmark: url("/images/p3-wordmark-small.webp");
    --pageprint: url("/images/p8-mark-band.webp");
    color-scheme: dark;
  }
`;
