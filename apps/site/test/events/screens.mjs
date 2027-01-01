import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderPage } from "@tiger/ui";
import { renderApplyReview, renderApplyScreen } from "@tiger/ui/apply";
import sharp from "sharp";

const [, , executablePath, driver, mode] = process.argv;

const { chromium } = await import(driver);

const dist = new URL("../../dist/", import.meta.url);

const origin = "https://events.test";

const session = { memberId: "1", displayName: "Test member", csrfToken: "fixture", canManage: false };

const google = { configured: false, connected: false, autoSyncCalendarId: null };

const config = { applicationId: "1", guildId: "2", siteOrigin: "https://tigerteam.gg", mode: "disabled" };

const dungeon = {
  id: "11", title: "Test dungeon", description: "Practice run", kind: "dungeon",
  creatorId: "2", channelId: "3", status: "published", version: 1,
  startsAt: "2030-06-11T18:30:00Z", endsAt: "2030-06-11T19:30:00Z", timeZone: "UTC",
  capacity: 5, repeat: null, reminderMinutes: [15],
  options: [
    { id: "tank", label: "Tank", capacity: 1 },
    { id: "healer", label: "Healer", capacity: 1 },
    { id: "dps", label: "Damage", capacity: 3 },
  ],
  attendees: [],
};

const member = {
  memberId: session.memberId, displayName: session.displayName, optionId: "tank",
  status: "confirmed", joinedAt: "2030-06-10T10:00:00Z", sequence: 1,
};

const raid = {
  ...dungeon, kind: "raid", id: "12", title: "Test raid", capacity: 10, attendees: [member],
  startsAt: "2030-06-12T18:30:00Z", endsAt: "2030-06-12T20:30:00Z",
};

const group = {
  ...dungeon, kind: "battleground", id: "13", title: "Test battleground", capacity: 1,
  options: [{ id: "group", label: "Group", capacity: 1 }],
  attendees: [{ ...member, memberId: "2", displayName: "Test organizer", optionId: "group" },
    { ...member, optionId: "group", status: "waiting", sequence: 2 }],
};

const officer = { ...session, canManage: true, canManageRosters: true };

const linked = { configured: true, connected: true, autoSyncCalendarId: "two" };

const players = ["Warrior", "Druid", "Priest", "Hunter", "Mage", "Rogue", "Shaman"].map((name, i) => ({
  id: i + 1, name: "Fixture " + (i + 1), class: name, spec: null, rank: "Member", crew: "onyx",
  role: i === 0 ? "tank" : i < 3 ? "healer" : "ranged", state: "in", blocked: i === 6 ? "Away" : null,
}));

const raids = [1, 2].map(id => ({
  id, title: "Fixture raid " + id, size: 10, crew: "onyx", startsAt: raid.startsAt, optional: false, draft: false, confirmed: false,
}));

const roster = {
  players, revision: "fixture", source: "signups", needsProposal: true,
  seats: players.slice(0, 4).map(({ id, role }) => ({ id, role, group: id === 4 ? null : 1 })),
};

const upcoming = Array.from({ length: 6 }, (_, index) => ({
  ...dungeon, creatorId: "1", id: String(index + 20), title: "Practice " + index,
  startsAt: `2030-06-${11 + index}T18:30:00Z`, endsAt: `2030-06-${11 + index}T19:51:00Z`,
}));

const prizedFixtureHtml = renderPage({
  id: "officer-prized",
  title: "Prized loot",
  lede: "Review new drops and keep the prized list.",
  name: "Tiger Team",
  back: "Back to the site",
  wide: true,
  portal: true,
  bodyHtml: `<div class="prized-wrap"><section class="prized-sec"><form class="prized-form"><div class="prized-form-inline"><div class="field"><label for="add-prized-item">Item name or ID</label><input id="add-prized-item" name="item" type="text" required maxlength="120" placeholder="Item name or ID"></div><button class="prized-btn prized-btn-primary" type="submit">Add to prized</button></div></form></section></div>`,
});

const applyChrome = { title: "Apply to Tiger Team", name: "Tiger Team", back: "Back" };

const applyQuestionFixtureHtml = renderApplyScreen({
  chrome: applyChrome,
  screen: 1,
  total: 10,
  progressLabel: "1 of 10",
  question: "What is your character name?",
  help: "Use the character you plan to raid on.",
  field: { kind: "line", name: "answer", inputType: "text", characterCap: 80, placeholder: "First Last" },
  answer: "",
  action: { url: "/apply/q/1", label: "Continue" },
  navigation: { label: "Question navigation", previousLabel: "Previous", nextLabel: "Next" },
  enterHint: { key: "Enter", text: "press" },
});

const applyTextFixtureHtml = renderApplyScreen({
  chrome: applyChrome,
  screen: 2,
  total: 10,
  progressLabel: "2 of 10",
  question: "What draws you to Tiger Team?",
  help: "Share what you want out of a guild and a raid night.",
  field: {
    kind: "text",
    name: "answer",
    maxWords: 200,
    characterCap: 1200,
    placeholder: "Type your answer here",
    lineBreakHint: { key: "Shift + Enter", text: "for a new line" },
  },
  answer: "",
  action: { url: "/apply/q/2", label: "Continue" },
  navigation: { label: "Question navigation", previousLabel: "Previous", nextLabel: "Next", previousUrl: "/apply/q/1" },
  enterHint: { key: "Enter", text: "press" },
});

const applyReviewFixtureHtml = renderApplyReview(
  [
    { question: "Character name", answer: "Alder Stone" },
    { question: "Why Tiger Team?", answer: "Looking for a steady raid group that clears together and keeps drama out of raid night." },
  ],
  [
    { url: "/apply/q/1", label: "Edit 1" },
    { url: "/apply/q/2", label: "Edit 2" },
  ],
  "I confirm these answers",
  {
    chrome: applyChrome,
    url: "/apply/review",
    label: "Continue with Discord",
    question: "Check your answers",
    help: "Review everything before sending.",
    progressLabel: "Review application",
    consentLabel: "I agree to store my application.",
    lootPolicyAgreementLabel: "I read the loot policy.",
    lootPolicyLinks: [{ url: "/loot-system", label: "Loot system" }],
    addonExplanation: "Quartermaster tracks loot.",
    addonAgreementLabel: "I will install Quartermaster.",
    navigation: { label: "Question navigation", previousLabel: "Previous", nextLabel: "Next", previousUrl: "/apply/review?back=1" },
  },
);

async function fixtures(page) {
  let reads = 0;
  let run = dungeon;

  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.origin !== origin) return route.abort();

    const events = [run, raid, group];

    switch (url.pathname) {
      case "/images/hero-strike-440.webp": {
        const icon = sharp(fileURLToPath(new URL("." + url.pathname, dist)), { page: 0, pages: 1 });

        return route.fulfill({ contentType: "image/png", body: await icon.png().toBuffer() });
      }

      case "/activity": {
        const html = await readFile(new URL("activity.html", dist), "utf8");
        const data = { status: 200, data: { session, events, google: null } };

        return route.fulfill({ contentType: "text/html", body: html
          .replace("data-activity-config>", "data-activity-config>" + JSON.stringify(config))
          .replace("data-events-bootstrap>", "data-events-bootstrap>" + JSON.stringify(data)) });
      }

      case "/events":
        return route.fulfill({ path: fileURLToPath(new URL("events.html", dist)) });
      case "/events/api/bootstrap": {
        const state = new URL(request.headers().referer).searchParams.get("state");

        if (state === "loading") return;

        if (state === "expired") return route.fulfill({ status: 401, json: { error: "Your Discord session ended." } });

        if (state === "denied") return route.fulfill({ status: 403, json: { error: "Member required." } });

        if (state === "error") return route.fulfill({ status: 500, json: {} });

        if (state === "officer") return route.fulfill({ json: { session: officer, events: upcoming, google: linked } });

        return route.fulfill({ json: { session, events: state === "empty" ? [] : events, google } });
      }

      case "/events/api/events/11/signup": {
        assert.equal(request.method(), "POST");
        const { optionId } = request.postDataJSON();

        assert.ok(optionId === null || optionId === "tank");
        run = { ...run, version: run.version + 1, attendees: optionId === null ? [] : [member] };

        return route.fulfill({ json: run });
      }

      case "/events/api/session":
        return route.fulfill({ json: officer });
      case "/events/api/events":
        return route.fulfill({ json: { events: upcoming } });
      case "/events/api/events/20":
        return route.fulfill({ json: reads++ > 0 ? { ...upcoming[0], title: "Updated practice", version: 2 } : upcoming[0] });
      case "/events/api/rosters":
        return route.fulfill({ json: { raids } });
      case "/events/api/rosters/1":
        return route.fulfill({ json: roster });
      case "/events/api/google/status":
        return route.fulfill({ json: linked });
      case "/events/api/google/calendars":
        return route.fulfill({ json: { calendars: [{ id: "one", name: "First" }, { id: "two", name: "Second" }] } });
      case "/events/api/events/11":
        return route.fulfill({ json: run });
      case "/events/api/events/13":
        return route.fulfill({ json: group });
      case "/":
        return route.fulfill({ path: fileURLToPath(new URL("index.html", dist)) });
      case "/raiding":
        return route.fulfill({ path: fileURLToPath(new URL("raiding.html", dist)) });
      case "/loot-system":
        return route.fulfill({ path: fileURLToPath(new URL("loot-system.html", dist)) });
      case "/loot-system/rules":
        return route.fulfill({ path: fileURLToPath(new URL("loot-system/rules.html", dist)) });
      case "/report":
        return route.fulfill({ path: fileURLToPath(new URL("report.html", dist)) });
      case "/officers/prized":
        return route.fulfill({ contentType: "text/html", body: prizedFixtureHtml });
      case "/apply/question":
        return route.fulfill({ contentType: "text/html", body: applyQuestionFixtureHtml });
      case "/apply/question-text":
        return route.fulfill({ contentType: "text/html", body: applyTextFixtureHtml });
      case "/apply/review":
        return route.fulfill({ contentType: "text/html", body: applyReviewFixtureHtml });
      case "/events/api/reports/1234567890123456":
        return route.fulfill({
          json: {
            kind: "Breakdown",
            source: "custom",
            title: "Test breakdown",
            subtitle: "Recent drops",
            stats: [{ label: "Total", value: "78" }],
            columns: [{ label: "Player", format: "text" }, { label: "Count", format: "number" }],
            rows: Array.from({ length: 12 }, (_, index) => ({
              cells: [`Player ${index + 1}`, 12 - index],
              detail: `Won ${12 - index} items across 4 raids.`,
            })),
          },
        });
      case "/events/api/reports/9999999999999999":
        return route.fulfill({ status: 500, json: {} });
      case "/public/roster.json":
      case "/public/next-night.json":
      case "/public/prized.json":
        return route.fulfill({ status: 404, body: "" });
      default:
        return route.fulfill({ path: fileURLToPath(new URL("." + url.pathname, dist)) });
    }
  });
}

async function pixels(image) {
  return sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

const failures = [];

async function exercise(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
  });

  page.setDefaultTimeout(5000);
  const defects = [];

  page.on("pageerror", error => defects.push(error.name + ": " + error.message));
  page.on("console", message => {
    if (message.type() !== "error") return;

    const url = page.url();
    const fromBootstrap = message.location().url === origin + "/events/api/bootstrap";

    if (
      fromBootstrap &&
      ((url === origin + "/events?state=error" && message.text().includes("status of 500")) ||
        (url === origin + "/events?state=expired" && message.text().includes("status of 401")) ||
        (url === origin + "/events?state=denied" && message.text().includes("status of 403")))
    )
      return;

    failures.push(message.text());
  });
  await page.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
  await fixtures(page);

  async function capture(state, fullPage = true) {
    const file = new URL(`./${width}-${state}.png`, import.meta.url);

    await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.all(Array.from(document.images, image => image.decode())));
    const png = await page.screenshot({ animations: "disabled", fullPage });

    if (mode === "--record") return writeFile(file, png, { flag: "wx" });

    const expected = await pixels(await readFile(file));
    const actual = await pixels(png);

    assert.deepEqual(actual.info, expected.info, file.pathname);
    let changed = 0;

    for (let i = 0; i < actual.data.length; i += 4) {
      if (actual.data.readUInt32LE(i) !== expected.data.readUInt32LE(i)) changed++;
    }

    console.log(width, state, changed);

    if (changed > 0) failures.push(file.pathname);
  }

  async function assertNoOverflow(label) {
    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    }));

    assert.ok(overflow.scroll <= overflow.inner, `${label} overflows horizontally at ${width}px (${overflow.scroll} > ${overflow.inner})`);
  }

  for (const state of ["loading", "expired", "denied", "error", "empty", "list"]) {
    await page.goto(origin + "/events?state=" + state);

    if (state === "loading") {
      await page.getByText("Working…").waitFor();
      await page.locator(".events-skeleton").first().waitFor();
    } else if (state === "expired") {
      await page.getByText("Sign in again").waitFor();
      assert.equal(await page.locator("[data-login]").count(), 1);
      assert.equal(await page.locator("[data-retry-access]").count(), 0);
    } else if (state === "denied") {
      await page.getByText("This page is for the guild").waitFor();
      await page.locator('.events-state-card a[href="/apply"]').waitFor();
      await page.locator("[data-retry-access]").waitFor();
    } else if (state === "error") {
      await page.getByText("Your signups are safe.").waitFor();
      await page.locator("[data-retry-access]").waitFor();
    } else if (state === "empty") {
      await page.locator(".events-empty").waitFor();
      await page.getByText("See past runs").waitFor();
    } else {
      await page.locator(".events-row").first().waitFor();
      await assertNoOverflow("events list");
    }
  }

  const open = page.locator('[data-agenda] [data-open-event="11"]');

  await open.press("Enter");
  await page.locator("[data-detail][open]").waitFor();
  const tank = page.locator('[data-signup-option="tank"]');

  await tank.press("Enter");
  await page.locator("[data-withdraw]").waitFor();
  await page.getByText("You're in as a tank").waitFor();
  await page.getByRole("button", { name: "Switch to Healer" }).waitFor();
  assert.ok(await tank.evaluate(button => button === document.activeElement));
  await assertNoOverflow("signup dialog");
  await capture("signup");
  await page.locator("[data-withdraw]").press("Enter");
  await page.getByText("Signup withdrawn.").waitFor();
  await page.locator("#signup-title:focus").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("[data-detail]").waitFor({ state: "hidden" });
  assert.ok(await open.evaluate(button => button === document.activeElement));
  await page.locator('[data-agenda] [data-open-event="13"]').click();
  await page.locator("[data-signup-options] button").waitFor();
  await page.getByText("On the waiting list.").waitFor();
  assert.equal(await page.getByText("Waiting for Group.").count(), 0);
  await page.locator("[data-close-detail]").click();
  await page.locator('[data-view="calendar"]').click();
  await page.locator(".events-day").first().waitFor();

  if (width === 390) {
    await page.locator('[data-run-date="2030-06-12"]').click();
    await page.locator('[data-day-runs] [data-open-event="12"]').waitFor();
  }

  await page.locator('[data-month="1"]').click();
  await page.locator("[data-month-label]").filter({ hasText: "July" }).waitFor();
  await page.locator('[data-month="-1"]').click();
  await page.locator("[data-month-label]").filter({ hasText: "June" }).waitFor();
  await page.locator("[data-create]").click();
  await page.locator("[data-date-toggle]").click();
  await page.keyboard.press("ArrowRight");
  await page.locator("[data-date]:focus").waitFor();
  await page.goto(origin + "/activity?frame_id=fixture");
  await page.locator(".events-row").first().waitFor();
  await page.locator("[data-events-app]").evaluate(app => app.setAttribute("data-layout", "pip"));
  await page.locator("[data-compact-run] button").waitFor();
  const browse = page.locator("[data-browse-options]");

  await browse.evaluate(details => new Promise(resolve => {
    details.addEventListener("toggle", () => resolve(), { once: true });
    details.querySelector("summary").click();
  }));
  await browse.locator(".events-row").first().waitFor();
  await page.locator("[data-events-app]").evaluate(app => app.setAttribute("data-layout", "pip"));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.ok(await browse.evaluate(details => details.open), "Repeating the compact layout keeps Browse open");
  await assertNoOverflow("activity pip");
  await page.locator("[data-events-app]").evaluate(app => app.setAttribute("data-layout", "grid"));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await assertNoOverflow("activity grid");
  await page.goto(origin + "/events?state=officer");
  await page.locator("[data-google-section] summary").click();
  const choice = page.locator("[data-google-calendar]");
  await choice.locator('option[value="two"]').waitFor({ state: "attached" });

  assert.equal(await choice.inputValue(), "two");
  await choice.selectOption("one");
  await page.locator("[data-google-refresh]").click();
  await page.getByText("Connection updated.").waitFor();
  assert.equal(await choice.inputValue(), "one");
  await page.locator("[data-google-section] summary").click();

  await page.locator(".events-mine-more").click();
  assert.equal(await page.locator(".events-mine-run:focus").getAttribute("data-open-event"), width === 390 ? "21" : "24");
  await page.locator('[data-agenda] [data-open-event="20"]').click();
  await page.locator("[data-event-google-calendar]").selectOption("one");
  const option = page.locator('[data-signup-option="tank"]');

  await option.focus();
  await page.locator("[data-detail]").getByText("Updated practice").waitFor({ timeout: 9000 });
  assert.ok(await option.evaluate(button => button === document.activeElement));
  assert.equal(await page.locator("[data-event-google-calendar]").inputValue(), "one");
  await page.locator("[data-cancel-event]").click();
  await page.locator("[data-cancel-no]").click();
  await page.locator("[data-edit]").click();
  assert.equal(await page.locator('[name="durationMinutes"]').inputValue(), "81");
  await page.locator("[data-date-toggle]").click();
  await page.locator('[data-date="2030-06-14"]').click();
  assert.equal(await page.locator("[data-start-date]").inputValue(), "2030-06-14");
  await page.locator("[data-start-time]:focus").waitFor();

  for (const field of ["startHour", "startMinute"]) {
    const time = page.locator(`[name="${field}"]`);

    await time.fill("11");
    await time.click();
    await time.press("2");
    assert.equal(await time.inputValue(), "2", "Clicking the active time field selects its value");
  }

  await page.keyboard.press("Escape");
  await page.locator("[data-discard-confirm]").waitFor();
  await page.getByText("Discard changes?").waitFor();
  await page.locator("[data-discard-no]").click();
  await page.locator("[data-discard-confirm]").waitFor({ state: "hidden" });
  assert.equal(await page.locator("[data-start-date]").inputValue(), "2030-06-14");
  await page.locator("[data-discard]").click();
  await page.locator("[data-discard-yes]").click();
  await page.locator("[data-editor]").waitFor({ state: "hidden" });
  await page.locator("[data-create]").click();
  assert.equal(await page.locator('[name="durationMinutes"] option[value="81"]').count(), 0);
  await page.keyboard.press("Escape");
  await page.locator("[data-editor]").waitFor({ state: "hidden" });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await page.locator("[data-open-event]").first().waitFor({ state: "detached" });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.locator("[data-close-detail]").click();
  await page.locator("[data-rosters-open]").click();
  await page.locator('[data-group="1"] [data-player="1"]').waitFor();
  await assertNoOverflow("roster board");
  assert.equal(await page.locator('[data-roster-body] > .buff-panel button[data-state="missing"]').count(), 0);
  await page.locator("[data-roster-body] > .buff-panel [data-buff-toggle]").click();
  await page.locator("[data-roster-body] > .buff-panel .buff-missing-list").waitFor();
  await page.locator("[data-roster-body] > .buff-panel [data-buff-toggle]").click();
  await page.locator("[data-roster-body] > .buff-panel .buff-missing-list").waitFor({ state: "hidden" });
  await capture("roster", false);
  await page.locator("[data-roster-raid]").click();
  await page.locator("[data-close-raids]").click();

  if (width === 390) await page.locator(".roster-picker-disclosure summary").click();
  await page.locator("[data-picker-search]").fill("Mage");
  await page.locator('.roster-picker-tile[data-player="5"]').click();
  await page.locator('[data-group="2"] .roster-empty').first().click();
  await page.locator('[data-group="2"] [data-player="5"]:focus').waitFor();
  await page.locator("[data-assistant-toggle]").click();
  await page.locator('[data-prompt="Check raid readiness"]').click();
  await page.locator(".raid-report").waitFor({ state: "attached" });

  if (await page.locator("[data-assistant-toggle]").isVisible()) await page.locator("[data-assistant-toggle]").click();
  await page.locator("[data-assistant-close]").waitFor();
  await page.locator("[data-assistant-close]").click();
  await page.locator("[data-rosters-back]").click();
  await page.getByText("Discard changes", { exact: true }).waitFor();
  await page.getByText("Discard changes", { exact: true }).click();
  await page.locator("[data-create]").waitFor();
  await page.goto(origin + "/events?state=officer&roster=1");
  await page.locator('[data-group="1"] [data-player="1"]').waitFor();
  assert.ok(await page.locator("[data-roster-save]").isEnabled());
  assert.ok(await page.locator("[data-assistant-toggle]").isEnabled());
  const role = page.getByLabel("Role for Fixture 1");

  await role.selectOption("melee");
  assert.equal(await role.inputValue(), "melee");
  await page.getByRole("button", { name: "Remove Fixture 1" }).press("Enter");
  await page.locator('[data-group="1"] [data-player="2"]:focus').waitFor();
  const buff = page.locator("[data-roster-body] > .buff-panel button").first();

  const positions = await buff.evaluate(async button => {
    const hint = button.closest(".buff-panel").querySelector(".buff-hint");
    const frames = [];

    button.focus({ preventScroll: true });

    for (let frame = 0; frame < 5; frame++) {
      await new Promise(requestAnimationFrame);
      const { left, bottom } = hint.getBoundingClientRect();

      frames.push([left, bottom]);
    }

    return frames;
  });

  assert.deepEqual(positions, Array(5).fill(positions[4]), "The buff hint stays in place from its first frame");
  await page.locator("[data-roster-body] > .buff-panel .buff-hint").waitFor();
  await buff.press("Escape");
  await page.locator("[data-roster-body] > .buff-panel .buff-hint").waitFor({ state: "hidden" });
  await page.locator("[data-roster-save]").click();
  await page.getByText("Keep editing", { exact: true }).click();
  await page.locator("[data-assistant-toggle]").press("Enter");
  await page.locator("[data-assistant-input]:focus").waitFor();
  const input = page.locator("[data-assistant-input]");

  await input.fill("One\nTwo\nThree\nFour");

  const heights = await input.evaluate(async field => {
    const frames = [];

    for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
    const height = field.getBoundingClientRect().height;

    frames.push(height);
    field.setRangeText("!", field.value.length, field.value.length);
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));

    for (let frame = 0; frame < 5; frame++) {
      await new Promise(requestAnimationFrame);
      frames.push(field.getBoundingClientRect().height);
    }

    return frames;
  });

  assert.ok(heights[0] > 40);
  assert.deepEqual(heights, Array(6).fill(heights[0]), "Typing does not collapse the message box");
  await input.fill("Check raid readiness");
  await page.locator("[data-assistant-input]").press("Enter");
  await page.locator(".raid-report").waitFor();

  if (width === 1440) await page.locator(".raid-report .buff-strip button").first().focus();
  await page.keyboard.press("Escape");
  await page.locator("[data-assistant-toggle]:focus").waitFor();
  await page.locator("[data-rosters-back]").click();
  await page.getByText("Discard changes", { exact: true }).click();
  await page.locator("[data-create]").click();
  await page.locator("[data-name-input]:focus").waitFor();
  await page.locator("[data-date-toggle]").press("Enter");
  await page.locator("[data-date]:focus").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("[data-date-toggle]:focus").waitFor();
  await page.locator('button[name="kind"][value="raid"]').click();
  await page.locator("[data-name-input]").fill("Hyjal Summit");
  await page.locator("[data-raid-size]").selectOption("20");
  await page.locator('[name="raidHealer"]').fill("9");
  await page.locator('[name="raidHealer"][aria-invalid="true"]').waitFor();
  await page.locator(".events-inline-error").filter({ hasText: "24 places for a 20-player raid. Take away 4." }).waitFor();
  await page.locator("[data-save]").click();
  await page.locator('[name="raidHealer"]:focus').waitFor();
  assert.equal(await page.getByText("24 places for a 20-player raid. Take away 4.").count(), 1, "Invalid raid place count renders once");
  await page.locator("[data-raid-size]").selectOption("10");
  await page.getByText("10 of 10 places are assigned.").waitFor();
  await page.locator("[data-repeat-weekly]").check();
  await page.locator('[name="repeatUntil"]').waitFor();
  await page.locator("[data-discard]").click();
  await page.locator("[data-discard-yes]").click();
  await page.locator("[data-editor]").waitFor({ state: "hidden" });
  await page.evaluate(() => {
    const replace = history.replaceState;

    history.replaceState = () => {
      history.replaceState = replace;
      throw new TypeError("Fixture history error");
    };
  });
  await page.locator('[data-agenda] [data-open-event="20"]').click();
  await page.locator("[data-detail-notice]").filter({ hasText: "Fixture history error" }).waitFor();
  await page.locator("[data-close-detail]").click();
  await page.locator('[data-agenda] [data-open-event="20"]:focus').waitFor();
  assert.deepEqual(defects, ["TypeError: Fixture history error"]);
  await page.close();
}

async function verifyRegressions(browser) {
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
    });

    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
    const assistantGate = Promise.withResolvers();
    const assistantSeen = Promise.withResolvers();
    const sentMessages = [];

    await fixtures(page);
    await page.route("**/events/api/rosters/1/assistant", async route => {
      sentMessages.push(route.request().postDataJSON().message);

      return route.fulfill({ json: { reply: "Checked." } });
    });
    await page.route("**/_astro/roster-assistant.*.js", async route => {
      assistantSeen.resolve();
      await assistantGate.promise;

      return route.fulfill({ path: fileURLToPath(new URL("." + new URL(route.request().url()).pathname, dist)) });
    });
    await page.goto(origin + "/events?state=officer&roster=1");
    await page.locator('[data-group="1"] [data-player="1"]').waitFor();
    const input = page.locator("[data-assistant-input]");

    await input.fill("First message");
    await assistantSeen.promise;
    await page.locator("[data-assistant-send]").click();
    await input.fill("New draft");
    await input.press("Enter");
    assistantGate.resolve();
    await page.getByText("Checked.").waitFor();
    assert.deepEqual(sentMessages, ["First message"], "Delayed assistant submit sends the captured first message once");
    assert.equal(await input.inputValue(), "New draft", "Delayed assistant submit keeps the newly typed draft intact");
    await page.close();
  }

  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
    });

    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
    const editorGate = Promise.withResolvers();
    const editorSeen = Promise.withResolvers();

    await fixtures(page);
    await page.route("**/_astro/events-editor.*.js", async route => {
      editorSeen.resolve();
      await editorGate.promise;

      return route.fulfill({ path: fileURLToPath(new URL("." + new URL(route.request().url()).pathname, dist)) });
    });
    await page.goto(origin + "/events?state=officer");
    await page.locator('[data-agenda] [data-open-event="20"]').click();
    await page.locator("[data-edit]").click();
    await editorSeen.promise;
    await page.locator("[data-close-detail]").click();
    editorGate.resolve();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
    assert.equal(await page.locator("[data-editor]").count(), 0, "Stale lazy editor does not open after closing the event");
    await page.close();
  }

  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
    });

    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
    await fixtures(page);
    await page.goto(origin + "/events?state=officer");
    await page.locator(".events-row").first().waitFor();
    await page.setViewportSize({ width: 390, height: 900 });
    await page.locator("[data-rosters-open]").click();
    await page.locator('[data-group="1"] [data-player="1"]').waitFor();
    assert.equal(
      await page.locator(".roster-picker-disclosure").evaluate(details => details.open),
      false,
      "Resizing to 390px before lazy roster opens keeps the picker closed",
    );
    await page.locator("[data-assistant-toggle]").click();
    await page.locator("[data-assistant][open]").waitFor();
    assert.equal(
      await page.locator("[data-assistant]").evaluate(dialog => dialog.matches(":modal")),
      true,
      "Resizing to 390px before lazy roster opens keeps the assistant modal",
    );
    await page.close();
  }

  for (const width of [1200, 1280, 1328]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
    });

    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
    await fixtures(page);
    await page.goto(origin + "/events?state=list");
    await page.locator(".events-row").first().waitFor();

    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    }));

    assert.ok(overflow.scroll <= overflow.inner, `events list overflows horizontally at ${width}px (${overflow.scroll} > ${overflow.inner})`);
    await page.close();
  }

  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 900 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
    });

    page.setDefaultTimeout(5000);
    await fixtures(page);
    await page.goto(origin + "/loot-system/rules");
    await page.evaluate(() => document.fonts.ready);
    const before = await page.evaluate(() => document.documentElement.scrollHeight);

    await page.evaluate(async () => {
      for (let y = 0; y <= document.documentElement.scrollHeight + 900; y += 300) {
        window.scrollTo(0, y);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }

      window.scrollTo(0, 0);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const after = await page.evaluate(() => document.documentElement.scrollHeight);

    assert.equal(after, before, `PolicyDocument scroll height stays stable at ${width}px (${before} -> ${after})`);
    await page.close();
  }
}

async function verifyVisibleScrollbarDialogs() {
  const visibleBrowser = await chromium.launch({
    executablePath,
    ignoreDefaultArgs: ["--hide-scrollbars"],
    args: ["--disable-gpu", "--disable-skia-runtime-opts", "--disable-lcd-text", "--font-render-hinting=none", "--force-color-profile=srgb", "--disable-partial-raster"],
  });

  try {
    const page = await visibleBrowser.newPage({
      viewport: { width: 1280, height: 720 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
    });

    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
    await fixtures(page);
    await page.goto(origin + "/events?state=officer");
    await page.locator('[data-agenda] [data-open-event="20"]').click();
    await page.locator("[data-detail][open]").waitFor();

    const detail = await page.evaluate(() => {
      const dlg = document.querySelector("[data-detail]")?.getBoundingClientRect();
      const head = document.querySelector("[data-detail] .events-dialog-head")?.getBoundingClientRect();
      const banner = document.querySelector("[data-detail] .events-signup-status")?.getBoundingClientRect();
      const manage = document.querySelector("[data-detail] .events-manage")?.getBoundingClientRect();
      const closeBtn = document.querySelector("[data-detail] [data-close-detail]")?.getBoundingClientRect();

      return {
        headRight: head?.right ?? 0,
        bannerRight: banner?.right ?? 0,
        manageRight: manage?.right ?? 0,
        closeRight: closeBtn?.right ?? 0,
        leftInset: dlg && banner ? banner.left - dlg.left - 1 : 0,
        rightInset: dlg && banner ? dlg.right - 1 - banner.right : 0,
      };
    });

    assert.ok(Math.abs(detail.bannerRight - detail.manageRight) <= 1, `detail banner and manage edges align with visible scrollbars (${detail.bannerRight} vs ${detail.manageRight})`);
    assert.ok(Math.abs(detail.closeRight - detail.manageRight) <= 1, `detail close button and manage edges align with visible scrollbars (${detail.closeRight} vs ${detail.manageRight})`);
    assert.ok(Math.abs(detail.leftInset - detail.rightInset) <= 1, `detail dialog has symmetric left/right insets with visible scrollbars (${detail.leftInset} vs ${detail.rightInset})`);
    await page.locator("[data-close-detail]").click();

    await page.locator("[data-create]").click();
    await page.locator("[data-editor][open]").waitFor();
    await page.locator('.events-kind-group button[value="raid"]').click();

    const editor = await page.evaluate(() => {
      const dlg = document.querySelector("[data-editor]")?.getBoundingClientRect();
      const fields = document.querySelector("[data-editor] .events-form-fields");
      const firstCol = fields?.firstElementChild?.getBoundingClientRect();
      const fieldRight = fields ? Math.max(...Array.from(fields.children, child => child.getBoundingClientRect().right)) : 0;
      const footer = document.querySelector("[data-editor] .events-form-footer")?.getBoundingClientRect();
      const footerActions = document.querySelector("[data-editor] .events-form-footer .events-actions")?.getBoundingClientRect();
      const closeBtn = document.querySelector("[data-editor] [data-close-editor]")?.getBoundingClientRect();

      return {
        fieldRight,
        footerRight: footerActions?.right ?? 0,
        closeRight: closeBtn?.right ?? 0,
        leftInset: dlg && firstCol ? firstCol.left - dlg.left - 1 : 0,
        rightInset: dlg ? dlg.right - 1 - fieldRight : 0,
        footerTopGap: footer && footerActions ? footerActions.top - footer.top - 1 : 0,
        footerBottomGap: footer && footerActions ? footer.bottom - footerActions.bottom : 0,
        stripBelowFooter: dlg && footer ? dlg.bottom - 1 - footer.bottom : 0,
      };
    });

    assert.ok(Math.abs(editor.fieldRight - editor.footerRight) <= 1, `editor fields and footer align with visible scrollbars (${editor.fieldRight} vs ${editor.footerRight})`);
    assert.ok(Math.abs(editor.closeRight - editor.fieldRight) <= 1, `editor close button and fields align with visible scrollbars (${editor.closeRight} vs ${editor.fieldRight})`);
    assert.ok(Math.abs(editor.leftInset - editor.rightInset) <= 1, `editor dialog has symmetric left/right insets with visible scrollbars (${editor.leftInset} vs ${editor.rightInset})`);
    assert.ok(Math.abs(editor.footerTopGap - editor.footerBottomGap) <= 1, `editor footer has symmetric top/bottom padding (${editor.footerTopGap} vs ${editor.footerBottomGap})`);
    assert.ok(Math.abs(editor.stripBelowFooter) <= 1, `editor footer sits flush with dialog bottom (${editor.stripBelowFooter})`);

    const ringClearance = async selector => page.evaluate(sel => {
      const target = document.querySelector(sel);

      if (!target) return null;
      const box = target.getBoundingClientRect();
      let minTop = Infinity;
      let minBottom = Infinity;
      let minLeft = Infinity;
      let minRight = Infinity;

      for (let el = target.parentElement; el; el = el.parentElement) {
        const style = getComputedStyle(el);

        if (style.overflow !== "visible" || style.overflowX !== "visible" || style.overflowY !== "visible") {
          const clip = el.getBoundingClientRect();
          minTop = Math.min(minTop, box.top - clip.top);
          minBottom = Math.min(minBottom, clip.bottom - box.bottom);
          minLeft = Math.min(minLeft, box.left - clip.left);
          minRight = Math.min(minRight, clip.right - box.right);
        }
      }

      return { top: minTop, bottom: minBottom, left: minLeft, right: minRight };
    }, selector);

    for (const sel of ["[data-editor] [data-close-editor]", "[data-editor] [data-save]", "[data-editor] [data-discard]"]) {
      const clear = await ringClearance(sel);

      assert.ok(clear !== null && Math.min(clear.top, clear.bottom, clear.left, clear.right) >= 5, `focus ring unclipped on ${sel} at 1280x720 (${JSON.stringify(clear)})`);
    }

    await page.setViewportSize({ width: 390, height: 844 });

    for (const sel of ["[data-editor] [data-close-editor]", "[data-editor] [data-save]", "[data-editor] [data-discard]"]) {
      const clear = await ringClearance(sel);

      assert.ok(clear !== null && Math.min(clear.top, clear.bottom, clear.left, clear.right) >= 5, `focus ring unclipped on ${sel} at 390x844 (${JSON.stringify(clear)})`);
    }

    await page.locator("[data-close-editor]").click();
    await page.locator("[data-discard-yes]").click();
    await page.locator("[data-editor]").waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1280, height: 560 });
    await page.locator('[data-agenda] [data-open-event="20"]').click();
    await page.locator("[data-detail][open]").waitFor();

    const shortHead = await page.evaluate(() => {
      const head = document.querySelector("[data-detail] .events-dialog-head");

      return {
        shortViewport: document.querySelector("[data-detail]")?.hasAttribute("data-short-viewport") ?? false,
        overflow: head ? getComputedStyle(head).overflow : "",
        beforeTop: head ? getComputedStyle(head, "::before").top : "",
      };
    });

    assert.equal(shortHead.shortViewport, true, "1280x560 detail dialog enables data-short-viewport");
    assert.equal(shortHead.overflow, "visible", "short-viewport sticky head keeps overflow visible for top mask");
    assert.notEqual(shortHead.beforeTop, "0px", `short-viewport head ::before masks dialog top padding (${shortHead.beforeTop})`);

    await page.setViewportSize({ width: 844, height: 400 });
    await page.locator("[data-events-app]").evaluate(app => app.setAttribute("data-surface", "activity"));

    const shortActivity = await page.evaluate(() => {
      const dialog = document.querySelector("[data-detail]");

      return { scroll: dialog?.scrollWidth ?? 0, client: dialog?.clientWidth ?? 0 };
    });

    assert.ok(shortActivity.scroll <= shortActivity.client, `short Activity detail dialog does not scroll sideways (${shortActivity.scroll} > ${shortActivity.client})`);
    await page.close();
  } finally {
    await visibleBrowser.close();
  }
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.match(/\d+/gu).map(Number).map(channel => {
    const scaled = channel / 255;

    return scaled <= 0.04045 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4);
  });

  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground, background) {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));

  return (lighter + 0.05) / (darker + 0.05);
}

async function assertTextContrast(page, scope, label) {
  const failures = await page.locator(scope).first().evaluate(root => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });

    const rgba = value => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = value;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;

      return [r, g, b, a / 255];
    };

    const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3]));

    const luminance = rgb => rgb
      .map(v => v / 255)
      .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);

    const found = new Set();

    const backdropOf = el => {
      const chain = [];

      for (let node = el; node; node = node.parentElement) chain.unshift(node);

      let bg = [15, 15, 15];
      let opacity = 1;

      for (const node of chain) {
        const style = getComputedStyle(node);

        opacity *= Number(style.opacity);
        bg = over(rgba(style.backgroundColor), bg);
      }

      return { bg, opacity };
    };

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;

      if (!walker.currentNode.textContent.trim() || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;

      if (el.closest(":disabled, [aria-disabled='true'], [aria-hidden='true'], option")) continue;

      const { bg, opacity } = backdropOf(el);
      const style = getComputedStyle(el);
      const color = rgba(style.color);
      const fg = over([color[0], color[1], color[2], color[3] * opacity], bg);
      const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      const ratio = (light + 0.05) / (dark + 0.05);
      const px = Number.parseFloat(style.fontSize);
      const isClassColor = el.closest("[data-class]") !== null;
      const minimum = isClassColor ? 4.5 : (px >= 24 || (px >= 18.67 && Number(style.fontWeight) >= 700) ? 4.5 : 7);

      if (ratio < minimum) found.add(`${ratio.toFixed(2)} < ${minimum} ${el.tagName.toLowerCase()}.${el.className} "${walker.currentNode.textContent.trim().slice(0, 32)}"`);
    }

    for (const el of root.querySelectorAll("input[placeholder], textarea[placeholder]")) {
      const text = el.getAttribute("placeholder")?.trim() ?? "";

      if (!text || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;

      if (el.closest(":disabled, [aria-disabled='true'], [aria-hidden='true']")) continue;

      const { bg, opacity } = backdropOf(el);
      const style = getComputedStyle(el, "::placeholder");
      const color = rgba(style.color);
      const alpha = color[3] * opacity * Number(style.opacity);
      const fg = over([color[0], color[1], color[2], alpha], bg);
      const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
      const ratio = (light + 0.05) / (dark + 0.05);

      if (ratio < 7) found.add(`${ratio.toFixed(2)} < 7 ${el.tagName.toLowerCase()}.${el.className}::placeholder "${text.slice(0, 32)}"`);
    }

    return [...found];
  });

  assert.deepEqual(failures, [], `${label} text meets WCAG AAA`);
}

async function assertStagePixelContrast(page, path, widths) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + path);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.all(Array.from(document.images, image => image.decode())));

    const targets = await page.evaluate(() => {
      const boxes = [];
      const back = document.querySelector(".stage-top a.close");

      if (back) {
        const rect = back.getBoundingClientRect();

        boxes.push({ label: "Back", rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, color: getComputedStyle(back).color });
      }

      const screen = document.querySelector(".screen");

      if (screen) {
        const walker = document.createTreeWalker(screen, NodeFilter.SHOW_TEXT);

        while (walker.nextNode()) {
          const text = walker.currentNode.textContent.trim();
          const el = walker.currentNode.parentElement;

          if (!text || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;

          if (el.closest(".ok, .nav-btn, .opt .key, .sr, .visually-hidden")) continue;

          const range = document.createRange();

          range.selectNodeContents(walker.currentNode);
          const rect = range.getBoundingClientRect();

          if (rect.width === 0 || rect.height === 0) continue;

          boxes.push({
            label: `${el.tagName.toLowerCase()}.${el.className} "${text.slice(0, 24)}"`,
            rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
            color: getComputedStyle(el).color,
          });
        }
      }

      const hide = document.createElement("style");

      hide.textContent = ".stage-top a.close, .screen, .screen * { color: transparent !important; text-decoration-color: transparent !important; }";
      document.head.appendChild(hide);

      return boxes;
    });

    const png = await page.screenshot({ animations: "disabled", fullPage: true });
    const { data, info } = await pixels(png);
    const bad = [];

    for (const target of targets) {
      const x0 = Math.max(0, Math.floor(target.rect.x));
      const y0 = Math.max(0, Math.floor(target.rect.y));
      const x1 = Math.min(info.width - 1, Math.ceil(target.rect.x + target.rect.w));
      const y1 = Math.min(info.height - 1, Math.ceil(target.rect.y + target.rect.h));
      let minRatio = Infinity;
      let worstPixel = "";
      let belowCount = 0;

      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const offset = (y * info.width + x) * 4;
          const bg = `rgb(${data[offset]}, ${data[offset + 1]}, ${data[offset + 2]})`;
          const ratio = contrastRatio(target.color, bg);

          if (ratio < 7) {
            belowCount++;

            if (ratio < minRatio) {
              minRatio = ratio;
              worstPixel = bg;
            }
          }
        }
      }

      if (belowCount > 0) bad.push(`${path}@${width}px ${target.label}: ${minRatio.toFixed(2)}:1 (${belowCount} px < 7, worst ${worstPixel})`);
    }

    assert.deepEqual(bad, [], `${path} at ${width}px clears 7:1 over rendered pixels`);
  }
}

async function verifyNormalization(browser) {
  const desktop = await browser.newPage({
    viewport: { width: 1280, height: 720 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
  });

  desktop.setDefaultTimeout(5000);
  await desktop.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
  await fixtures(desktop);

  for (const width of [1280, 1440]) {
    await desktop.setViewportSize({ width, height: 900 });
    await desktop.goto(origin + "/events?state=denied");
    await desktop.locator(".events-state-card").waitFor();

    const deniedBox = await desktop.locator(".events-app").evaluate(el => {
      const box = el.getBoundingClientRect();

      return { left: box.left, width: box.width };
    });

    if (width === 1280) {
      await assertTextContrast(desktop, ".events-app", "events denied state");

      const stateHeights = await desktop.evaluate(() => ({
        apply: document.querySelector(".events-state-card a.events-btn-link")?.getBoundingClientRect().height ?? 0,
        retry: document.querySelector(".events-state-card [data-retry-access]")?.getBoundingClientRect().height ?? 0,
      }));

      assert.ok(Math.abs(stateHeights.apply - 44) <= 0.5, `state card link height normalizes to 44px (${stateHeights.apply})`);
      assert.ok(Math.abs(stateHeights.retry - 44) <= 0.5, `state card button height normalizes to 44px (${stateHeights.retry})`);
    }

    await desktop.goto(origin + "/events?state=officer");
    await desktop.locator(".events-row").first().waitFor();

    if (width === 1280) await assertTextContrast(desktop, ".events-app", "events officer agenda");

    const listBox = await desktop.locator(".events-app").evaluate(el => {
      const box = el.getBoundingClientRect();

      return { left: box.left, width: box.width };
    });

    assert.ok(Math.abs(deniedBox.left - listBox.left) <= 1, `/events state page keeps horizontal alignment at ${width}px (${deniedBox.left} vs ${listBox.left})`);
    assert.ok(Math.abs(deniedBox.width - listBox.width) <= 1, `/events state page keeps container width at ${width}px (${deniedBox.width} vs ${listBox.width})`);
  }

  await desktop.setViewportSize({ width: 1280, height: 720 });

  const mineBorder = await desktop.evaluate(() => {
    const btn = document.querySelector(".events-mine-run");
    const panel = document.querySelector(".events-mine");

    return {
      border: btn ? getComputedStyle(btn).borderTopColor : "",
      buttonBg: btn ? getComputedStyle(btn).backgroundColor : "",
      panelBg: panel ? getComputedStyle(panel).backgroundColor : "",
    };
  });

  const mineRatio = Math.min(
    contrastRatio(mineBorder.border, mineBorder.buttonBg),
    contrastRatio(mineBorder.border, mineBorder.panelBg),
  );

  const headerHeights = await desktop.evaluate(() => ({
    rosters: document.querySelector("[data-rosters-open]")?.getBoundingClientRect().height ?? 0,
    create: document.querySelector("[data-create]")?.getBoundingClientRect().height ?? 0,
    refresh: document.querySelector("[data-refresh]")?.getBoundingClientRect().height ?? 0,
  }));

  assert.ok(Math.abs(headerHeights.rosters - 44) <= 0.5 && Math.abs(headerHeights.create - 44) <= 0.5 && Math.abs(headerHeights.refresh - 44) <= 0.5, `events header buttons match at 44px (${JSON.stringify(headerHeights)})`);

  await desktop.locator("[data-google-section] summary").click();
  await desktop.locator('[data-google-calendar] option[value="two"]').waitFor({ state: "attached" });
  assert.equal(await desktop.locator("[data-google-auto-save]").evaluate(el => getComputedStyle(el).fontWeight), "500", "Enable automatic sync uses 500 secondary weight");
  await desktop.locator("[data-google-section] summary").click();

  await desktop.locator('[data-agenda] [data-open-event="20"]').click();
  await desktop.locator("[data-detail][open]").waitFor();
  await assertTextContrast(desktop, "[data-detail][open]", "events detail dialog");

  const detailChecks = await desktop.evaluate(() => ({
    editWeight: getComputedStyle(document.querySelector("[data-edit]")).fontWeight,
    syncWeight: getComputedStyle(document.querySelector("[data-google-sync]")).fontWeight,
    selectH: document.querySelector("[data-event-google-calendar]")?.getBoundingClientRect().height ?? 0,
    syncH: document.querySelector("[data-google-sync]")?.getBoundingClientRect().height ?? 0,
  }));

  assert.equal(detailChecks.editWeight, "500", "Edit run uses 500 secondary weight");
  assert.equal(detailChecks.syncWeight, "500", "Sync this event uses 500 secondary weight");
  assert.ok(Math.abs(detailChecks.selectH - detailChecks.syncH) <= 0.5, `calendar sync select and button align (${detailChecks.selectH} vs ${detailChecks.syncH})`);

  await desktop.locator("[data-cancel-event]").click();
  assert.equal(await desktop.locator("[data-cancel-no]").evaluate(el => getComputedStyle(el).fontWeight), "500", "Cancel confirmation keep button uses 500 secondary weight");
  await desktop.locator("[data-cancel-no]").click();
  await desktop.locator("[data-close-detail]").click();

  await desktop.locator("[data-create]").click();
  await desktop.locator("[data-editor][open]").waitFor();
  await desktop.locator("[data-date-toggle]").click();
  await assertTextContrast(desktop, "[data-editor][open]", "events editor dialog");

  const editorChecks = await desktop.evaluate(() => ({
    saveH: document.querySelector("[data-save]")?.getBoundingClientRect().height ?? 0,
    discardH: document.querySelector("[data-discard]")?.getBoundingClientRect().height ?? 0,
    dateH: document.querySelector("[data-date-toggle]")?.getBoundingClientRect().height ?? 0,
    clockH: document.querySelector(".events-clock-fields")?.getBoundingClientRect().height ?? 0,
    todayH: document.querySelector('.events-date-grid button[data-today="true"]')?.getBoundingClientRect().height ?? 0,
    dayH: document.querySelector('.events-date-grid button[data-today="false"]')?.getBoundingClientRect().height ?? 0,
  }));

  assert.ok(Math.abs(editorChecks.saveH - 44) <= 0.5 && Math.abs(editorChecks.discardH - 44) <= 0.5, `editor footer buttons match at 44px (${JSON.stringify(editorChecks)})`);
  assert.ok(Math.abs(editorChecks.dateH - editorChecks.clockH) <= 0.5, `editor date trigger and time input match height (${editorChecks.dateH} vs ${editorChecks.clockH})`);
  assert.ok(Math.abs(editorChecks.todayH - editorChecks.dayH) <= 0.5, `editor date grid today cell matches sibling cells (${editorChecks.todayH} vs ${editorChecks.dayH})`);
  await desktop.locator("[data-discard]").click();
  await desktop.locator("[data-editor]").waitFor({ state: "hidden" });

  await desktop.locator("[data-rosters-open]").click();
  await desktop.locator('[data-group="1"] [data-player="1"]').waitFor();
  await assertTextContrast(desktop, "[data-rosters]", "roster board");

  const tileBorder = await desktop.evaluate(() => {
    const tile = document.querySelector(".roster-picker-tile");

    return {
      border: tile ? getComputedStyle(tile).borderTopColor : "",
      tileBg: tile ? getComputedStyle(tile).backgroundColor : "",
      pageBg: getComputedStyle(document.body).backgroundColor,
    };
  });

  const tileRatio = Math.min(
    contrastRatio(tileBorder.border, tileBorder.tileBg),
    contrastRatio(tileBorder.border, tileBorder.pageBg),
  );

  await desktop.locator(".roster-picker-tile").first().focus();

  const rosterChecks = await desktop.evaluate(() => ({
    searchH: document.querySelector("[data-picker-search]")?.getBoundingClientRect().height ?? 0,
    filterHs: Array.from(document.querySelectorAll(".roster-picker-filters select"), el => el.getBoundingClientRect().height),
    openSlotH: document.querySelector(".roster-empty")?.getBoundingClientRect().height ?? 0,
    dockToggleH: document.querySelector("[data-assistant-dock] [data-assistant-toggle]")?.getBoundingClientRect().height ?? 0,
    dockTaH: document.querySelector("[data-assistant-dock] textarea")?.getBoundingClientRect().height ?? 0,
    dockSendH: document.querySelector("[data-assistant-dock] [data-assistant-send]")?.getBoundingClientRect().height ?? 0,
  }));

  assert.ok(Math.abs(rosterChecks.searchH - 40) <= 0.5, `roster picker search normalizes to 40px (${rosterChecks.searchH})`);

  for (const h of rosterChecks.filterHs) assert.ok(Math.abs(h - rosterChecks.searchH) <= 0.5, `roster picker filter select matches search height (${h} vs ${rosterChecks.searchH})`);

  assert.ok(Math.abs(rosterChecks.openSlotH - rosterChecks.searchH) <= 0.5, `roster open slot matches normalized height (${rosterChecks.openSlotH} vs ${rosterChecks.searchH})`);
  assert.ok(Math.abs(rosterChecks.dockToggleH - 44) <= 0.5 && Math.abs(rosterChecks.dockTaH - 44) <= 0.5 && Math.abs(rosterChecks.dockSendH - 44) <= 0.5, `assistant dock controls match at 44px (${JSON.stringify(rosterChecks)})`);

  await desktop.keyboard.press("Tab");
  await desktop.locator("[data-picker-search]").focus();
  await desktop.keyboard.press("Tab");

  const pickerFocusOffset = await desktop.evaluate(() => {
    const active = document.activeElement;

    return active ? getComputedStyle(active).outlineOffset : "";
  });

  assert.equal(pickerFocusOffset, "-2px", `roster picker focus ring uses inset -2px offset (${pickerFocusOffset})`);

  await desktop.locator("[data-assistant-toggle]").click();
  await desktop.locator("[data-assistant][open]").waitFor();
  await assertTextContrast(desktop, "[data-assistant][open]", "roster assistant drawer");
  assert.ok(mineRatio >= 3, `.events-mine-run outline meets WCAG 1.4.11 >= 3:1 (got ${mineRatio.toFixed(2)}:1)`);
  assert.ok(tileRatio >= 3, `.roster-picker-tile outline meets WCAG 1.4.11 >= 3:1 (got ${tileRatio.toFixed(2)}:1)`);
  await desktop.locator("[data-assistant-starters] button").first().focus();
  await desktop.keyboard.press("Shift+Tab");
  await desktop.keyboard.press("Tab");

  const assistantChecks = await desktop.evaluate(() => {
    const closeBtn = document.querySelector("[data-assistant-close]")?.getBoundingClientRect();
    const ta = document.querySelector("[data-assistant] textarea")?.getBoundingClientRect();
    const send = document.querySelector("[data-assistant] [data-assistant-send]")?.getBoundingClientRect();
    const starter = document.querySelector("[data-assistant-starters] button");

    return {
      closeW: closeBtn?.width ?? 0,
      closeH: closeBtn?.height ?? 0,
      taH: ta?.height ?? 0,
      sendH: send?.height ?? 0,
      starterOffset: starter ? getComputedStyle(starter).outlineOffset : "",
    };
  });

  assert.ok(Math.abs(assistantChecks.closeW - 44) <= 0.5 && Math.abs(assistantChecks.closeH - 44) <= 0.5, `assistant close button is 44x44 (${assistantChecks.closeW}x${assistantChecks.closeH})`);
  assert.ok(Math.abs(assistantChecks.taH - 44) <= 0.5 && Math.abs(assistantChecks.sendH - 44) <= 0.5, `assistant drawer composer matches at 44px (${assistantChecks.taH} vs ${assistantChecks.sendH})`);
  assert.equal(assistantChecks.starterOffset, "-2px", `assistant starter focus ring uses inset -2px offset (${assistantChecks.starterOffset})`);

  await desktop.goto(origin + "/loot-system");
  await desktop.locator(".calc button").first().waitFor();

  const lootChecks = await desktop.evaluate(() => {
    const cleared = document.querySelector(".qm-old");

    cleared?.classList.add("is-cleared");

    return {
      modeH: document.querySelector(".calc .modes button")?.getBoundingClientRect().height ?? 0,
      resetH: document.querySelector(".calc #reset")?.getBoundingClientRect().height ?? 0,
      selectH: document.querySelector(".calc select")?.getBoundingClientRect().height ?? 0,
      adjustH: document.querySelector(".calc .adjust button")?.getBoundingClientRect().height ?? 0,
      advanceH: document.querySelector(".calc #advance")?.getBoundingClientRect().height ?? 0,
      clearedFg: cleared ? getComputedStyle(cleared).color : "",
      bodyBg: getComputedStyle(document.body).backgroundColor,
    };
  });

  for (const [name, value] of Object.entries({ modeH: lootChecks.modeH, resetH: lootChecks.resetH, selectH: lootChecks.selectH, adjustH: lootChecks.adjustH, advanceH: lootChecks.advanceH })) {
    assert.ok(Math.abs(value - 44) <= 0.5, `calculator ${name} normalizes to 44px (${value})`);
  }

  const ratio = contrastRatio(lootChecks.clearedFg, lootChecks.bodyBg);

  assert.ok(ratio >= 7, `cleared season credit contrast meets WCAG AAA >= 7:1 (got ${ratio.toFixed(2)}:1)`);
  await assertTextContrast(desktop, "main", "loot system page");

  await desktop.goto(origin + "/");
  await assertTextContrast(desktop, "main", "home page");

  const homeChecks = await desktop.evaluate(() => ({
    aMoreBorderTop: getComputedStyle(document.querySelector("a.more")).borderTopWidth,
  }));

  assert.equal(homeChecks.aMoreBorderTop, "0px", "a.more carries no stray border-top from details.more");

  await desktop.goto(origin + "/report?id=9999999999999999");
  await desktop.locator(".error a.secondary").waitFor();
  await assertTextContrast(desktop, "main", "report error page");
  assert.equal(await desktop.locator(".error a.secondary").evaluate(el => getComputedStyle(el).fontWeight), "500", "report error secondary link uses 500 weight");

  for (const width of [390, 1440]) {
    await desktop.setViewportSize({ width, height: 900 });
    await desktop.goto(origin + "/report?id=1234567890123456");
    await desktop.locator('.filter input[placeholder="Filter rows"]').waitFor({ state: "visible" });
    await assertTextContrast(desktop, "main", `report breakdown at ${width}px`);

    const filterPlaceholder = await desktop.locator(".filter input").evaluate(el => ({
      color: getComputedStyle(el, "::placeholder").color,
      opacity: getComputedStyle(el, "::placeholder").opacity,
      bg: getComputedStyle(el).backgroundColor,
    }));

    const filterRatio = contrastRatio(filterPlaceholder.color, filterPlaceholder.bg);

    assert.equal(filterPlaceholder.color, "rgb(196, 192, 183)", `/report Filter rows placeholder computes #c4c0b7 at ${width}px`);
    assert.equal(filterPlaceholder.opacity, "1", `/report Filter rows placeholder uses full opacity at ${width}px`);
    assert.ok(filterRatio >= 7, `/report Filter rows placeholder meets WCAG AAA >= 7:1 at ${width}px (got ${filterRatio.toFixed(2)}:1)`);
  }

  await desktop.setViewportSize({ width: 1280, height: 720 });

  await desktop.goto(origin + "/officers/prized");
  await desktop.locator("#add-prized-item").waitFor();
  await assertTextContrast(desktop, "main", "officer prized page");

  const prizedPlaceholder = await desktop.locator("#add-prized-item").evaluate(el => getComputedStyle(el, "::placeholder").color);

  assert.equal(prizedPlaceholder, "rgb(168, 164, 156)", "/officers/prized placeholder computes #a8a49c");

  for (const applyPath of ["/apply/question", "/apply/question-text", "/apply/review"]) {
    await desktop.goto(origin + applyPath);
    await desktop.locator(".screen").waitFor();
    await assertTextContrast(desktop, "main", `apply ${applyPath}`);
  }

  for (const applyPath of ["/apply/question", "/apply/review"]) {
    await assertStagePixelContrast(desktop, applyPath, [390, 768, 1024, 1280, 1440, 1920]);
  }

  await desktop.close();

  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 }, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
  });

  phone.setDefaultTimeout(5000);
  await phone.clock.setFixedTime(new Date("2030-06-10T12:00:00Z"));
  await fixtures(phone);

  await phone.goto(origin + "/");

  const phoneHome = await phone.evaluate(() => ({
    discordH: document.querySelector(".hero-actions a:not(.apply)")?.getBoundingClientRect().height ?? 0,
    aMore: Array.from(document.querySelectorAll("a.more"), el => {
      const style = getComputedStyle(el);

      return {
        href: el.getAttribute("href") ?? "",
        height: el.getBoundingClientRect().height,
        paddingBottom: style.paddingBottom,
        backgroundPosition: style.backgroundPosition,
      };
    }),
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));

  assert.ok(phoneHome.discordH >= 44, `phone Discord link >= 44px (${phoneHome.discordH})`);
  assert.ok(phoneHome.aMore.length > 0, "phone home renders at least one a.more link");

  for (const link of phoneHome.aMore) {
    assert.ok(link.height >= 44, `phone a.more (${link.href}) >= 44px (${link.height})`);
    assert.equal(
      link.backgroundPosition,
      "0% calc(50% + 12.75px)",
      `phone a.more (${link.href}) anchors cut underline below centered text (background-position: ${link.backgroundPosition}, padding-bottom: ${link.paddingBottom})`,
    );
    assert.equal(link.paddingBottom, "0px", `phone a.more (${link.href}) clears base padding-bottom (${link.paddingBottom})`);
  }

  assert.equal(phoneHome.overflow, false, "phone home has zero horizontal overflow");

  await phone.goto(origin + "/raiding");

  const phoneRaiding = await phone.evaluate(() => ({
    railLinkH: document.querySelector(".rail-links a")?.getBoundingClientRect().height ?? 0,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));

  assert.ok(phoneRaiding.railLinkH >= 44, `phone rail links >= 44px (${phoneRaiding.railLinkH})`);
  assert.equal(phoneRaiding.overflow, false, "phone raiding has zero horizontal overflow");

  await phone.goto(origin + "/loot-system/rules");
  await phone.locator("[data-policy-toggle]").waitFor({ state: "visible" });

  const phonePolicy = await phone.evaluate(() => ({
    toggleH: document.querySelector("[data-policy-toggle]")?.getBoundingClientRect().height ?? 0,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));

  assert.ok(phonePolicy.toggleH >= 44, `phone policy toggle >= 44px (${phonePolicy.toggleH})`);
  assert.equal(phonePolicy.overflow, false, "phone policy page has zero horizontal overflow");

  await phone.goto(origin + "/report?id=1234567890123456");
  await phone.locator(".detail summary").first().waitFor();

  const phoneReport = await phone.evaluate(() => ({
    detailH: document.querySelector(".detail summary")?.getBoundingClientRect().height ?? 0,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));

  assert.ok(phoneReport.detailH >= 44, `phone report detail summary >= 44px (${phoneReport.detailH})`);
  assert.equal(phoneReport.overflow, false, "phone report page has zero horizontal overflow");

  await phone.goto(origin + "/events?state=officer");
  await phone.locator(".events-row").first().waitFor();
  await phone.locator('.events-kinds button[data-kind="all"]').focus();
  await phone.keyboard.press("Tab");
  await phone.keyboard.press("Shift+Tab");

  const phoneEvents = await phone.evaluate(() => {
    const allKind = document.querySelector('.events-kinds button[data-kind="all"]');
    const pastPeriod = document.querySelector(".events-periods button:nth-child(2)");

    return {
      allKindW: allKind?.getBoundingClientRect().width ?? 0,
      allKindH: allKind?.getBoundingClientRect().height ?? 0,
      pastPeriodW: pastPeriod?.getBoundingClientRect().width ?? 0,
      allKindOffset: allKind ? getComputedStyle(allKind).outlineOffset : "",
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });

  assert.ok(phoneEvents.allKindW >= 44 && phoneEvents.allKindH >= 44, `phone All kind button >= 44x44 (${phoneEvents.allKindW}x${phoneEvents.allKindH})`);
  assert.ok(phoneEvents.pastPeriodW >= 44, `phone Past period button >= 44px wide (${phoneEvents.pastPeriodW})`);
  assert.equal(phoneEvents.allKindOffset, "-2px", `phone filter button focus ring uses inset -2px offset (${phoneEvents.allKindOffset})`);
  assert.equal(phoneEvents.overflow, false, "phone events list has zero horizontal overflow");

  await phone.locator('[data-view="calendar"]').click();
  await phone.locator('[data-month="1"]').waitFor();

  const phoneMonth = await phone.locator('[data-month="1"]').evaluate(el => {
    const box = el.getBoundingClientRect();

    return { width: box.width, height: box.height };
  });

  assert.ok(phoneMonth.width >= 44 && phoneMonth.height >= 44, `phone calendar month button >= 44x44 (${phoneMonth.width}x${phoneMonth.height})`);

  await phone.locator("[data-rosters-open]").click();
  await phone.locator('[data-group="1"] [data-player="1"]').waitFor();
  await phone.locator(".roster-picker-disclosure summary").click();

  const phoneRoster = await phone.evaluate(() => ({
    searchH: document.querySelector("[data-picker-search]")?.getBoundingClientRect().height ?? 0,
    filterH: document.querySelector(".roster-picker-filters select")?.getBoundingClientRect().height ?? 0,
    openSlotH: document.querySelector(".roster-empty")?.getBoundingClientRect().height ?? 0,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));

  assert.ok(phoneRoster.searchH >= 44 && phoneRoster.filterH >= 44 && phoneRoster.openSlotH >= 44, `phone roster controls >= 44px (${JSON.stringify(phoneRoster)})`);
  assert.equal(phoneRoster.overflow, false, "phone roster has zero horizontal overflow");
  await phone.close();
}

const browser = await chromium.launch({
  executablePath,
  args: ["--disable-gpu", "--disable-skia-runtime-opts", "--disable-lcd-text", "--font-render-hinting=none", "--force-color-profile=srgb", "--disable-partial-raster"],
});

try {
  for (const width of [390, 1440]) await exercise(browser, width);
  await verifyRegressions(browser);
  await verifyVisibleScrollbarDialogs();
  await verifyNormalization(browser);

  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
