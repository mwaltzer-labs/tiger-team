import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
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
      case "/loot-system/rules":
        return route.fulfill({ path: fileURLToPath(new URL("loot-system/rules.html", dist)) });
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
      const head = document.querySelector("[data-detail] .events-dialog-head")?.getBoundingClientRect();
      const banner = document.querySelector("[data-detail] .events-signup-status")?.getBoundingClientRect();
      const manage = document.querySelector("[data-detail] .events-manage")?.getBoundingClientRect();
      const closeBtn = document.querySelector("[data-detail] [data-close-detail]")?.getBoundingClientRect();

      return { headRight: head?.right ?? 0, bannerRight: banner?.right ?? 0, manageRight: manage?.right ?? 0, closeRight: closeBtn?.right ?? 0 };
    });

    assert.ok(Math.abs(detail.bannerRight - detail.manageRight) <= 1, `detail banner and manage edges align with visible scrollbars (${detail.bannerRight} vs ${detail.manageRight})`);
    assert.ok(Math.abs(detail.closeRight - detail.manageRight) <= 1, `detail close button and manage edges align with visible scrollbars (${detail.closeRight} vs ${detail.manageRight})`);
    await page.locator("[data-close-detail]").click();

    await page.locator("[data-create]").click();
    await page.locator("[data-editor][open]").waitFor();
    await page.locator('.events-kind-group button[value="raid"]').click();

    const editor = await page.evaluate(() => {
      const fields = document.querySelector("[data-editor] .events-form-fields");
      const fieldRight = fields ? Math.max(...Array.from(fields.children, child => child.getBoundingClientRect().right)) : 0;
      const footerActions = document.querySelector("[data-editor] .events-form-footer .events-actions")?.getBoundingClientRect();
      const closeBtn = document.querySelector("[data-editor] [data-close-editor]")?.getBoundingClientRect();

      return { fieldRight, footerRight: footerActions?.right ?? 0, closeRight: closeBtn?.right ?? 0 };
    });

    assert.ok(Math.abs(editor.fieldRight - editor.footerRight) <= 1, `editor fields and footer align with visible scrollbars (${editor.fieldRight} vs ${editor.footerRight})`);
    assert.ok(Math.abs(editor.closeRight - editor.fieldRight) <= 1, `editor close button and fields align with visible scrollbars (${editor.closeRight} vs ${editor.fieldRight})`);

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

const browser = await chromium.launch({
  executablePath,
  args: ["--disable-gpu", "--disable-skia-runtime-opts", "--disable-lcd-text", "--font-render-hinting=none", "--force-color-profile=srgb", "--disable-partial-raster"],
});

try {
  for (const width of [390, 1440]) await exercise(browser, width);
  await verifyRegressions(browser);
  await verifyVisibleScrollbarDialogs();

  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
