import { loadPublicFeed } from '../client/public-feed.ts';
import { publicPrizedFeed } from '../client/public-prized-feed.ts';
import { decodeContestClaimants, decodeLedgers, decodeScenarios, type Scenario } from '../lib/loot-system-inputs.ts';
import { dropSeries, ledgerAwardReadout, ledgerStartReadout, seasonReadout, waterfallReadout, type Raider, type Readout } from '../lib/loot-system-steps.ts';
import { add, awardInLedger, compare, formatCredit, fraction, type Claimant, type Ledger, type LedgerAward } from '../lib/quartermaster.ts';

const PACE = {
  drop: { interval: 1100, hold: 3600 },
  contest: { interval: 2600, hold: 5000 },
  ledger: { interval: 1500, hold: 3600 },
  season: { interval: 2800, hold: 4400 },
  restart: 600,
} as const;

const READING = { look: 1500, perWord: 260, end: 2000 } as const;

function readingTime(readout: Element | null): number {
  const text = ['[data-readout-label]', '[data-readout-result]'].map(selector => readout?.querySelector(selector)?.textContent ?? '').join(' ');
  const words = text.split(/\s+/u).filter(Boolean).length;

  return READING.look + words * READING.perWord;
}

function say(element: Element | null, value: string): void {
  if (element !== null && element.textContent !== value) element.textContent = value;
}

interface Position {
  readonly current: number;
  readonly total: number;
}

function mark(root: Element, position: Position): void {
  const bar = root.querySelector<HTMLElement>('[data-progress]');

  if (bar === null) return;

  if (bar.querySelectorAll('i').length !== position.total) {
    bar.replaceChildren(...Array.from({ length: position.total }, () => document.createElement('i')), document.createElement('span'));
  }

  for (const [index, step] of Array.from(bar.querySelectorAll('i')).entries()) {
    step.classList.toggle('is-done', index < position.current);
    step.classList.toggle('is-current', index === position.current);
  }

  say(bar.querySelector('span'), `${position.current + 1} / ${position.total}`);
}

function tell(root: Element | null, readout: Readout, position?: Position): void {
  if (root === null) return;

  const label = root.querySelector<HTMLElement>('[data-readout-label]');

  say(label, readout.label);
  label?.toggleAttribute('hidden', readout.label === '');
  say(root.querySelector('[data-readout-result]'), readout.result);

  if (position !== undefined) mark(root, position);
}

function startLootSystem(): void {
  const revealElements = document.querySelectorAll<HTMLElement>('[data-reveal]');

  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if ('IntersectionObserver' in window && !still) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;

        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });

    const aboveFold: HTMLElement[] = [];
    const belowFold: HTMLElement[] = [];

    for (const element of revealElements) {
      if (element.getBoundingClientRect().top < window.innerHeight) aboveFold.push(element);
      else belowFold.push(element);
    }

    document.documentElement.classList.add('qm-motion');

    for (const element of aboveFold) element.classList.add('is-visible');

    for (const element of belowFold) observer.observe(element);
  } else {
    for (const element of revealElements) element.classList.add('is-visible');
  }

  interface Loop {
    readonly element: HTMLElement;
    readonly frames: number;
    readonly interval: number;
    readonly hold: number;
    readonly readout: Element | null;
    readonly draw: (frame: number) => void;
    frame: number;
    timer: number;
    onScreen: boolean;
    held: boolean;
  }

  const loops: Loop[] = [];

  let paused = false;

  function stop(loop: Loop): void {
    window.clearTimeout(loop.timer);
    loop.timer = 0;
  }

  function advance(loop: Loop): void {
    stop(loop);

    if (paused || loop.held || !loop.onScreen) return;

    const wrapping = loop.frame >= loop.frames - 1;
    loop.frame = wrapping ? 0 : loop.frame + 1;

    if (wrapping) loop.element.classList.add('is-cutting');

    loop.draw(loop.frame);

    if (wrapping) {
      loop.element.getBoundingClientRect();
      loop.element.classList.remove('is-cutting');
    }

    const reading = readingTime(loop.readout);
    const last = loop.frame === loop.frames - 1;

    loop.timer = window.setTimeout(() => advance(loop), last ? Math.max(loop.hold, reading + READING.end) : Math.max(loop.interval, reading));
  }

  function register(options: Omit<Loop, 'frame' | 'timer' | 'onScreen' | 'held'>): Loop {
    const loop: Loop = { ...options, frame: options.frames - 1, timer: 0, onScreen: false, held: still };
    loops.push(loop);
    loop.draw(loop.frame);

    return loop;
  }

  function take(loop: Loop): void {
    loop.held = true;
    stop(loop);
  }

  if ('IntersectionObserver' in window) {
    const watcher = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const loop = loops.find((candidate) => candidate.element === entry.target);

        if (!loop) continue;

        loop.onScreen = entry.isIntersecting;

        if (loop.onScreen) advance(loop);
        else stop(loop);
      }
    }, { threshold: 0.25 });

    window.setTimeout(() => {
      for (const loop of loops) watcher.observe(loop.element);
    }, 0);
  }

  const motionToggle = document.querySelector<HTMLButtonElement>('[data-motion]');

  if (still) motionToggle?.setAttribute('hidden', '');
  else motionToggle?.removeAttribute('hidden');

  motionToggle?.addEventListener('click', () => {
    paused = !paused;
    motionToggle.textContent = paused ? 'Play motion' : 'Pause motion';
    motionToggle.setAttribute('aria-pressed', String(paused));

    for (const loop of loops) {
      if (paused) stop(loop);
      else advance(loop);
    }
  });

  const scenarioData = document.querySelector<HTMLScriptElement>('[data-scenarios-json]');

  const waterfall = document.querySelector<HTMLTableElement>('[data-waterfall]');

  const waterfallRows = document.querySelector<HTMLElement>('[data-waterfall-rows]');

  const checkCount = waterfall?.querySelectorAll('.qm-check-head').length ?? 0;

  const decodedScenarios = scenarioData && waterfall && waterfallRows
    ? decodeScenarios(scenarioData.textContent ?? '', checkCount)
    : null;

  if (waterfall && waterfallRows && decodedScenarios !== null) {
    const scenarios = decodedScenarios;
    const picker = document.querySelector<HTMLElement>('[data-scenarios]');
    const note = document.querySelector<HTMLElement>('[data-scenario-note]');

    picker?.removeAttribute('hidden');
    document.querySelector('[data-waterfall-caption]')?.setAttribute('hidden', '');

    let people: readonly Raider[] = scenarios[0]?.people ?? [];

    const build = (scenario: Scenario) => {
      people = scenario.people;

      say(note, scenario.note);

      waterfallRows.replaceChildren(...scenario.people.map((person) => {
        const row = document.createElement('tr');

        const sub = (text: string): HTMLSpanElement => {
          const span = document.createElement('span');
          span.className = 'qm-sub';
          span.textContent = text;

          return span;
        };

        const name = document.createElement('th');
        name.scope = 'row';
        name.append(person.name, sub(person.claim));

        const claim = document.createElement('td');
        claim.className = 'qm-claim';
        claim.textContent = person.claim;

        const credit = document.createElement('td');
        credit.className = 'qm-num';
        credit.append(person.credit, sub(person.turn === '—' ? '' : `turn ${person.turn}`));

        const turn = document.createElement('td');
        turn.className = 'qm-num qm-turn-cell';
        turn.textContent = person.turn;

        row.append(name, claim, credit, turn);

        for (let check = 1; check <= checkCount; check += 1) {
          const cell = document.createElement('td');
          cell.className = 'qm-cell';

          const track = document.createElement('span');
          track.className = 'qm-track';
          track.setAttribute('aria-hidden', 'true');
          cell.append(track);
          row.append(cell);
        }

        const reach = document.createElement('td');
        reach.className = 'qm-reach';

        const reached = person.out === 0 ? checkCount : person.out;
        const spoken = document.createElement('span');
        spoken.className = 'qm-sr';
        spoken.textContent = `Passed ${reached} of ${checkCount} checks.`;
        reach.append(spoken);

        const bar = document.createElement('span');
        bar.className = 'qm-track is-in';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.transform = 'scaleX(0)';
        reach.append(bar);
        row.append(reach);

        const reason = document.createElement('td');
        reason.className = 'qm-reason';
        reason.textContent = person.reason;
        row.append(reason);

        return row;
      }));
    };

    const checkNames = Array.from(waterfall.querySelectorAll('.qm-check-head .qm-sr')).map(node => node.textContent ?? '');
    const dropReadout = document.querySelector('[data-readout="drop"]');

    const checkHeads = Array.from(waterfall.querySelectorAll<HTMLElement>('.qm-check-head'));

    const drawWaterfall = (frame: number) => {
      tell(dropReadout, waterfallReadout(people, checkNames, frame), { current: frame, total: checkCount + 1 });

      for (const [index, head] of checkHeads.entries()) head.classList.toggle('is-current', index === frame - 1);

      for (const [index, row] of Array.from(waterfallRows.children).entries()) {
        const person = people[index];

        if (!person) continue;

        const reach = person.out === 0 ? checkCount : person.out;
        const lit = Math.min(frame, reach);

        row.classList.toggle('is-winner', person.out === 0 && frame >= checkCount);
        row.classList.toggle('is-done', frame >= reach);

        for (const [cell, element] of Array.from(row.querySelectorAll('.qm-cell')).entries()) {
          element.classList.toggle('is-in', cell + 1 <= lit);
        }

        const bar = row.querySelector<HTMLElement>('.qm-reach .qm-track');

        if (bar) bar.style.transform = `scaleX(${lit / checkCount})`;
      }
    };

    const first = scenarios[0];

    if (first) build(first);

    waterfall.classList.add('is-animated');

    const waterfallLoop = register({ element: waterfall, frames: checkCount + 1, interval: PACE.drop.interval, hold: PACE.drop.hold, readout: dropReadout, draw: drawWaterfall });

    for (const button of document.querySelectorAll<HTMLButtonElement>('[data-scenario]')) {
      button.addEventListener('click', () => {
        const scenario = scenarios[Number(button.dataset['scenario'])];

        if (!scenario) return;

        for (const other of document.querySelectorAll<HTMLButtonElement>('[data-scenario]')) {
          other.classList.toggle('is-picked', other === button);
          other.setAttribute('aria-pressed', String(other === button));
        }

        build(scenario);
        stop(waterfallLoop);
        waterfallLoop.frame = 0;
        drawWaterfall(0);

        if (paused || still) drawWaterfall(checkCount);
        else waterfallLoop.timer = window.setTimeout(() => advance(waterfallLoop), PACE.restart);
      });
    }
  }

  const contest = document.querySelector<HTMLElement>('[data-contest]');

  const setupData = document.querySelector<HTMLScriptElement>('[data-contest-setup]');

  const decodedStart = contest && setupData
    ? decodeContestClaimants(setupData.textContent ?? '')
    : null;

  if (contest && decodedStart !== null) {
    const start = decodedStart;
    const rows = Array.from(contest.querySelectorAll<HTMLElement>('[data-rows] li'));
    const contestReadout = contest.querySelector('[data-readout="contest"]');
    const stepRow = contest.querySelector<HTMLElement>('[data-step]');
    const nextButton = contest.querySelector<HTMLButtonElement>('[data-next]');
    const status = contest.querySelector<HTMLElement>('[data-contest-status]');
    const ask = document.querySelector<HTMLElement>('[data-ask]');
    const askLabel = document.querySelector<HTMLElement>('[data-ask-label]');
    const verdict = document.querySelector<HTMLElement>('[data-verdict]');
    const pickButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-pick]'));
    const DROPS = 3;

    const THIRD = fraction(1, 3);
    const LIMIT = fraction(1, 1);
    const FLOOR = fraction(-1, 1);

    let people: readonly Claimant[] = start;

    let picked = '';
    let pickedDrop = 0;
    let askedDrop = 0;

    let driven = false;

    stepRow?.removeAttribute('hidden');
    ask?.removeAttribute('hidden');

    for (const control of contest.querySelectorAll('[data-lift], .qm-nudge')) control.removeAttribute('hidden');

    const paint = (state: readonly Claimant[], winner: string, won: boolean) => {
      const order = [...state].sort((left, right) => left.turn - right.turn).map((claimant) => claimant.name);

      for (const [index, element] of rows.entries()) {
        const claimant = state[index];

        if (!claimant) continue;

        const turn = element.querySelector<HTMLElement>('.qm-turn');
        const credit = element.querySelector<HTMLElement>('.qm-credit');

        if (turn) turn.textContent = String(claimant.turn);

        if (credit) credit.textContent = formatCredit(claimant.credit);

        element.style.transform = `translateY(${(order.indexOf(claimant.name) - index) * 100}%)`;
        element.classList.toggle('is-winner', won && claimant.name === winner);
      }
    };

    const limits = () => {
      for (const button of contest.querySelectorAll<HTMLButtonElement>('[data-step-credit]')) {
        const claimant = people[Number(button.dataset['stepCredit'])];

        if (claimant === undefined) continue;

        const moved = add(claimant.credit, Number(button.dataset['direction']) < 0 ? fraction(-1, 3) : THIRD);
        button.disabled = compare(moved, LIMIT) > 0 || compare(moved, FLOOR) < 0;
      }

      for (const button of contest.querySelectorAll<HTMLButtonElement>('[data-lift]')) {
        button.disabled = people[Number(button.dataset['lift'])]?.turn === 1;
      }
    };

    const setPick = (name: string): void => {
      picked = name;

      for (const button of pickButtons) {
        button.classList.toggle('is-picked', button.dataset['pick'] === name);
        button.setAttribute('aria-pressed', String(button.dataset['pick'] === name));
      }
    };

    const askAbout = (drop: number): void => {
      const asking = Math.min(Math.max(drop, 1), DROPS);

      if (asking === askedDrop) return;

      askedDrop = asking;
      say(askLabel, `Who do you think gets drop ${asking}?`);

      if (pickedDrop !== asking) {
        setPick('');
        say(verdict, 'Pick a name, then press Next step.');
      }
    };

    const drawContest = (frame: number) => {
      const steps = dropSeries(people, DROPS);
      const step = steps[frame];

      if (!step || !nextButton) return;

      if (driven) say(status, step.label);

      tell(contestReadout, step, { current: frame, total: steps.length });

      nextButton.textContent = frame === steps.length - 1 ? 'Start again' : 'Next step';
      contest.classList.toggle('is-running', frame > 0);
      paint(step.people, step.winner, step.won);
      limits();

      if (step.drop > DROPS) return;

      askAbout(step.drop);

      const decision = steps.find(candidate => candidate.drop === step.drop && candidate.won);

      if (step.won && decision && picked !== '' && pickedDrop === step.drop && verdict) {
        say(verdict, picked === step.winner
          ? `You chose ${picked}, and so did the rule. ${decision.result}`
          : `You chose ${picked}. The rule chose ${step.winner}. ${decision.result}`);
      }
    };

    const contestLoop = register({ element: contest, frames: dropSeries(people, DROPS).length, interval: PACE.contest.interval, hold: PACE.contest.hold, readout: contestReadout, draw: drawContest });

    const drive = (): void => {
      driven = true;
      take(contestLoop);
    };

    nextButton?.addEventListener('click', () => {
      drive();
      contestLoop.frame = contestLoop.frame >= contestLoop.frames - 1 ? 0 : contestLoop.frame + 1;
      drawContest(contestLoop.frame);
    });

    for (const button of contest.querySelectorAll<HTMLButtonElement>('[data-step-credit]')) {
      button.addEventListener('click', () => {
        drive();
        const index = Number(button.dataset['stepCredit']);
        const claimant = people[index];

        if (!claimant) return;

        const moved = add(claimant.credit, Number(button.dataset['direction']) < 0 ? fraction(-1, 3) : THIRD);

        if (compare(moved, LIMIT) > 0 || compare(moved, FLOOR) < 0) return;

        people = people.map((other, place) => (place === index ? { ...other, credit: moved } : other));
        contestLoop.frame = 0;
        drawContest(0);
      });
    }

    for (const button of contest.querySelectorAll<HTMLButtonElement>('[data-lift]')) {
      button.addEventListener('click', () => {
        drive();
        const claimant = people[Number(button.dataset['lift'])];

        if (!claimant || claimant.turn === 1) return;

        const ahead = claimant.turn - 1;
        people = people.map((other) => {
          if (other.name === claimant.name) return { ...other, turn: ahead };

          return other.turn === ahead ? { ...other, turn: claimant.turn } : other;
        });

        contestLoop.frame = 0;
        drawContest(0);
      });
    }

    for (const button of pickButtons) {
      button.addEventListener('click', () => {
        drive();
        setPick(button.dataset['pick'] ?? '');
        pickedDrop = askedDrop;
        say(verdict, `You chose ${picked}. Press Next step to see what the rule does.`);
      });
    }
  }

  const awardTools = document.querySelector<HTMLElement>('[data-award-tools]');

  const awardTable = document.querySelector<HTMLTableElement>('[data-awards]');

  const ledgerSetup = document.querySelector<HTMLScriptElement>('[data-ledger-setup]');

  const decodedLedgers = awardTools && awardTable && ledgerSetup
    ? decodeLedgers(ledgerSetup.textContent ?? '')
    : null;

  const awardButtons = awardTools ? Array.from(awardTools.querySelectorAll<HTMLButtonElement>('[data-award]')) : [];

  const validLedgers = decodedLedgers !== null
    && awardButtons.every((button) => {
      const ledgerId = button.dataset['award'];

      return ledgerId !== undefined && decodedLedgers.some(ledger => ledger.id === ledgerId);
    });

  if (awardTools && awardTable && decodedLedgers !== null && validLedgers) {
    const start = decodedLedgers;
    const members = Array.from(awardTable.querySelectorAll<HTMLElement>('[data-award-row]'));
    const readout = awardTools.querySelector('[data-readout="ledger"]');
    const status = awardTools.querySelector<HTMLElement>('[data-award-status]');

    let driven = false;

    let current: readonly Ledger[] = start;
    const firstLedger = current[0];
    const firstTitle = awardTools.querySelector<HTMLButtonElement>('[data-award]')?.textContent ?? '';

    let pending: (LedgerAward & { readonly title: string }) | null = firstLedger === undefined
      ? null
      : { ...awardInLedger(current, firstLedger.id), title: firstTitle };

    awardTools.removeAttribute('hidden');

    const render = (state: readonly Ledger[], changedLedger: string, changed: boolean) => {
      for (const row of members) {
        const name = row.dataset['awardRow'];

        if (!name) continue;

        for (const cell of row.querySelectorAll<HTMLElement>('[data-ledger-cell]')) {
          const ledger = state.find(candidate => candidate.id === cell.dataset['ledgerCell']);
          const claimant = ledger?.claimants.find(candidate => candidate.name === name);
          const credit = cell.querySelector<HTMLElement>('[data-credit]');
          const turn = cell.querySelector<HTMLElement>('[data-turn]');

          if (!ledger || !claimant || !credit || !turn) continue;

          credit.textContent = formatCredit(claimant.credit);
          credit.dataset['count'] = claimant.credit.num === 0 ? '0' : '1';
          credit.classList.toggle('is-new', changed && ledger.id === changedLedger);
          turn.textContent = `Turn ${claimant.turn}`;
          cell.classList.toggle('is-new', changed && ledger.id === changedLedger);
        }
      }
    };

    const drawAward = (frame: number) => {
      const state = pending === null ? current : frame === 0 ? pending.before : pending.after;

      render(state, pending?.ledger ?? '', frame > 0 && pending !== null);

      tell(readout, pending === null || frame === 0
        ? ledgerStartReadout(state.length)
        : ledgerAwardReadout(pending, pending.title), { current: pending === null ? 0 : frame, total: 2 });
    };

    const awardLoop = register({ element: awardTable, frames: 2, interval: PACE.ledger.interval, hold: PACE.ledger.hold, readout, draw: drawAward });

    const drive = (): void => {
      driven = true;
      take(awardLoop);
    };

    const announce = (): void => {
      if (!driven) return;

      say(status, readout?.querySelector('[data-readout-result]')?.textContent ?? '');
    };

    for (const button of awardButtons) {
      button.addEventListener('click', () => {
        const ledgerId = button.dataset['award'];

        if (!ledgerId || !current.some(ledger => ledger.id === ledgerId)) return;

        const result = awardInLedger(current, ledgerId);
        const title = button.textContent ?? ledgerId;

        drive();
        pending = { ...result, title };
        current = result.after;
        awardLoop.frame = 1;
        drawAward(1);
        announce();
      });
    }

    awardTools.querySelector<HTMLButtonElement>('[data-award-reset]')?.addEventListener('click', () => {
      drive();
      current = start;
      pending = null;
      awardLoop.frame = 0;
      drawAward(0);
      announce();
    });
  }

  const seasonRun = document.querySelector<HTMLElement>('[data-season]');

  const seasonTable = document.querySelector<HTMLElement>('.qm-season-table');

  if (seasonRun && seasonTable) {
    const body = seasonTable.querySelector('tbody');
    const rows = Array.from(seasonTable.querySelectorAll<HTMLElement>('[data-season-row]'));
    const runButton = seasonRun.querySelector<HTMLButtonElement>('[data-season-run]');
    const readout = document.querySelector('[data-readout="season"]');
    const sorted = [1, 2, 3, 0].flatMap(index => rows[index] ?? []);

    seasonRun.removeAttribute('hidden');

    const drawSeason = (frame: number) => {
      const next = frame >= 1 ? sorted : rows;

      tell(readout, seasonReadout(frame), { current: frame, total: 3 });

      for (const row of next) body?.append(row);

      for (const row of rows) {
        row.classList.toggle('is-moved', frame >= 1);
        row.querySelector('.qm-newturn')?.classList.toggle('is-lit', frame >= 1);
        row.querySelector('.qm-old')?.classList.toggle('is-cleared', frame >= 2);
        row.querySelector('.qm-new')?.classList.toggle('is-lit', frame >= 2);
      }

      if (runButton) runButton.textContent = ['Sort by closing credit', 'Open the new season', 'Show the closing ladder'][frame] ?? 'Show the closing ladder';
    };

    const seasonLoop = register({ element: seasonTable, frames: 3, interval: PACE.season.interval, hold: PACE.season.hold, readout, draw: drawSeason });

    runButton?.addEventListener('click', () => {
      take(seasonLoop);
      seasonLoop.frame = (seasonLoop.frame + 1) % seasonLoop.frames;
      drawSeason(seasonLoop.frame);
    });
  }

  const prizedRoot = document.querySelector<HTMLElement>('[data-prized-live]');

  if (prizedRoot) {
    const revElement = prizedRoot.querySelector<HTMLElement>('[data-prized-rev]');
    const itemsList = prizedRoot.querySelector<HTMLUListElement>('[data-prized-items]');
    const itemsEmpty = prizedRoot.querySelector<HTMLElement>('[data-prized-items-empty]');
    const versionTemplate = prizedRoot.dataset['versionTemplate'] ?? 'Revision v{revision}';
    const emptyText = prizedRoot.dataset['emptyText'] ?? 'No items are on the prized list yet.';
    const unavailableText = prizedRoot.dataset['unavailableText'] ?? 'The prized list is temporarily unavailable. Refresh to try again.';

    void (async () => {
      const parsed = await loadPublicFeed(publicPrizedFeed);

      if (parsed === null) {
        if (prizedRoot.dataset['prizedSource'] === 'fallback') {
          say(revElement, '');

          if (itemsList && itemsEmpty) {
            itemsList.toggleAttribute('hidden', true);
            say(itemsEmpty, unavailableText);
            itemsEmpty.toggleAttribute('hidden', false);
          }
        }

        return;
      }

      const { revision, prized } = parsed;

      prizedRoot.dataset['prizedSource'] = 'live';
      say(revElement, versionTemplate.replace('{revision}', String(revision)));

      if (itemsList && itemsEmpty) {
        itemsList.replaceChildren(...prized.map((item) => {
          const li = document.createElement('li');
          const name = document.createElement('span');
          name.className = 'qm-prized-name';
          name.textContent = item.name;
          li.append(name);

          if (item.season != null) {
            const season = document.createElement('span');
            season.className = 'qm-prized-season';
            season.textContent = item.season;
            li.append(season);
          }

          if (item.item_id !== null) {
            const id = document.createElement('span');
            id.className = 'qm-prized-id';
            id.textContent = `ID ${item.item_id}`;
            li.append(id);
          }

          return li;
        }));
        say(itemsEmpty, emptyText);
        itemsList.toggleAttribute('hidden', prized.length === 0);
        itemsEmpty.toggleAttribute('hidden', prized.length > 0);
      }
    })();
  }
}

startLootSystem();
