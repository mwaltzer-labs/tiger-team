import assert from "node:assert/strict";
import { test } from "node:test";
import { csvSize, parseSheetTabs, readGoogleSheet, type SheetRead } from "../src/google-sheet.ts";
import { CALCULATOR_CSV, CALCULATOR_GID, FIRST_TAB_CSV, RESTO_HTMLVIEW, RESTO_ID, ROGUE_HTMLVIEW, ROGUE_ID, SAMPLE_CSV, SAMPLE_HTMLVIEW, SAMPLE_ID, fakeGoogle, fixedGoogle, type FakeGoogle } from "./google-sheets-fixture.ts";

const RESTO_TABS = ["How to Use", "Calculator", "Gear Comparison", "Upgrades", "Change Log", "Math", "Spells"];

function expectTab(read: SheetRead) {
  assert.equal(read.kind, "tab");

  return read;
}

function expectChoose(read: SheetRead) {
  assert.equal(read.kind, "choose");

  return read;
}

const docsPaths = (google: FakeGoogle): string[] => google.calls.filter(call => call.url.hostname === "docs.google.com").map(call => `${call.url.pathname.replace(`/spreadsheets/d/`, "")}${call.url.search}`);

test("the visible tabs are read from the real htmlview pages, with their names unescaped", () => {
  const resto = parseSheetTabs(RESTO_HTMLVIEW);
  assert.deepEqual(resto?.tabs.map(tab => tab.name), RESTO_TABS);
  assert.deepEqual(resto?.tabs.slice(0, 2), [{ name: "How to Use", gid: "174857548" }, { name: "Calculator", gid: CALCULATOR_GID }]);
  assert.equal(resto?.title, "1.13 Resto Druid Spreadsheet by Ohshiftson (v1.4.4)");

  const rogue = parseSheetTabs(ROGUE_HTMLVIEW);
  assert.deepEqual(rogue?.tabs, [{ name: "Input/Output", gid: "0" }, { name: "validation lists", gid: "225888079" }]);
  assert.equal(rogue?.title, "Classic Rogue Hit/Crit Cap");

  assert.deepEqual(parseSheetTabs(SAMPLE_HTMLVIEW), { title: "Example Spreadsheet", tabs: [{ name: "Class Data", gid: "0" }] });
});

test("tab names resolve every JavaScript escape and HTML entity, and an untrusted name is made one clean line", () => {
  const page = String.raw`<title>Gold &amp; Loot - Google Drive</title><script>var items = [];items.push({name: "Q\x26amp;A é\/\"quoted\"\x3d", pageUrl: "x", gid: "7",initialSheet: ("7" == gid)});items.push({name: "line\nbreak\u0007   gap", pageUrl: "x", gid: "8"});items.push({name: "again", pageUrl: "x", gid: "7"});</script>`;
  const listing = parseSheetTabs(page);
  assert.deepEqual(listing?.tabs, [{ name: "Q&A é/\"quoted\"=", gid: "7" }, { name: "line break gap", gid: "8" }]);
  assert.equal(listing?.title, "Gold & Loot");
});

test("a page with no tab list gives null, and the tab list has a limit", () => {
  assert.equal(parseSheetTabs("<html>Sign in</html>"), null);
  assert.equal(parseSheetTabs("a,b\n1,2"), null);
  assert.equal(parseSheetTabs(""), null);

  const many = Array.from({ length: 80 }, (_unused, index) => `items.push({name: "Tab ${index}", pageUrl: "x", gid: "${index + 1}"});`).join("");
  assert.equal(parseSheetTabs(many)?.tabs.length, 50);
});

test("rows and columns of a CSV tab count quoted line breaks and ignore empty trailing columns", async () => {
  assert.deepEqual(await csvSize(""), { rows: 0, columns: 0 });
  assert.deepEqual(await csvSize("a,b\n1,2"), { rows: 2, columns: 2 });
  assert.deepEqual(await csvSize("a,\"b\nc\"\n1,2,3"), { rows: 2, columns: 3 });
  assert.deepEqual(await csvSize(",,,\n,,x,,,\n\"\",\"\",\"\""), { rows: 3, columns: 3 });
  assert.deepEqual(await csvSize("\"say \"\"hi\"\", ok\",2"), { rows: 1, columns: 2 });

  const sample = await csvSize(SAMPLE_CSV.trim());
  assert.deepEqual(sample, { rows: SAMPLE_CSV.trim().split("\n").length, columns: 6 });
  const calculator = await csvSize(CALCULATOR_CSV.trim());
  assert.deepEqual(calculator, { rows: 55, columns: 33 });
});

test("csvSize handles RFC 4180 CRLF, CR, BOM, quoted fields with CRLF and mid-quote truncation", async () => {
  assert.deepEqual(await csvSize("\uFEFFa,b\r\n1,2\r\n"), { rows: 2, columns: 2 });
  assert.deepEqual(await csvSize("a,b\r1,2"), { rows: 2, columns: 2 });
  assert.deepEqual(await csvSize("\"a,b\",\"c\"\"d\"\r\n\"line1\r\nline2\",,x\r\n"), { rows: 2, columns: 3 });
  assert.deepEqual(await csvSize(",\r\n,,\r\n"), { rows: 2, columns: 0 });
  assert.deepEqual(await csvSize("a,b\n1,\"truncated without closing quote"), { rows: 2, columns: 2 });
});

const restoLink = { id: RESTO_ID, gid: undefined } as const;

test("a link with a gid reads that tab, and the result names the tab and lists the others", async () => {
  const google = fakeGoogle();
  const read = expectTab(await readGoogleSheet(google.transport, { id: RESTO_ID, gid: CALCULATOR_GID }, undefined));
  assert.equal(read.name, "Calculator");
  assert.equal(read.gid, CALCULATOR_GID);
  assert.equal(read.title, "1.13 Resto Druid Spreadsheet by Ohshiftson (v1.4.4)");
  assert.deepEqual(read.tabs?.map(tab => tab.name), RESTO_TABS);
  assert.equal(read.file.truncated, false);
  assert.ok(read.file.text.includes("Settings"));
  const size = await csvSize(read.file.text);
  assert.deepEqual([read.rows, read.columns], [size.rows, size.columns]);
  assert.deepEqual(docsPaths(google), [`${RESTO_ID}/export?format=csv&gid=${CALCULATOR_GID}`, `${RESTO_ID}/htmlview`], "one tab read, started with the one list read, and no preview");
});

test("a tab is found by its name in any letter case, or by its gid", async () => {
  for (const wanted of ["Calculator", "calculator", "  CALCULATOR ", CALCULATOR_GID]) {
    const read = expectTab(await readGoogleSheet(fakeGoogle().transport, restoLink, wanted));
    assert.equal(read.name, "Calculator", wanted);
    assert.ok(read.file.text.includes("Settings"), wanted);
  }

  const rogue = expectTab(await readGoogleSheet(fakeGoogle().transport, { id: ROGUE_ID, gid: undefined }, "input/output"));
  assert.equal(rogue.name, "Input/Output");
  assert.equal(rogue.gid, "0");
});

test("a tab that the model names wins over the tab of the link", async () => {
  const read = expectTab(await readGoogleSheet(fakeGoogle().transport, { id: RESTO_ID, gid: "174857548" }, "Math"));
  assert.equal(read.name, "Math");
  assert.match(read.file.text, /Intellect/u);
});

test("a tab that does not exist gives the tab list with previews and says no tab matched", async () => {
  const google = fakeGoogle();
  const read = expectChoose(await readGoogleSheet(google.transport, restoLink, "BiS"));
  assert.equal(read.nomatch, true);
  assert.deepEqual(read.tabs.map(tab => tab.name), RESTO_TABS);

  const gid = expectChoose(await readGoogleSheet(fakeGoogle().transport, restoLink, "999"));
  assert.equal(gid.nomatch, true);
});

test("a sheet with one visible tab is read without a gid or a tab", async () => {
  const google = fakeGoogle();
  const read = expectTab(await readGoogleSheet(google.transport, { id: SAMPLE_ID, gid: undefined }, undefined));
  assert.equal(read.name, "Class Data");
  assert.equal(read.rows, SAMPLE_CSV.trim().split("\n").length);
  assert.equal(read.columns, 6);
  assert.match(read.file.text, /^Student Name,Gender/u);
  assert.deepEqual(read.tabs, [{ name: "Class Data", gid: "0" }]);
  assert.deepEqual(docsPaths(google), [`${SAMPLE_ID}/htmlview`, `${SAMPLE_ID}/export?format=csv&gid=0`]);
});

test("a sheet with several tabs and no gid or tab gives the list and a short preview, and reads nothing yet", async () => {
  const google = fakeGoogle();
  const read = expectChoose(await readGoogleSheet(google.transport, restoLink, undefined));
  assert.equal(read.nomatch, false);
  assert.deepEqual(read.tabs.map(tab => tab.name), RESTO_TABS, "the full visible list");

  const previewed = read.tabs.filter(tab => tab.preview !== undefined);
  assert.equal(previewed.length, 4, "only the first tabs have a preview");
  assert.deepEqual(previewed.map(tab => tab.name), RESTO_TABS.slice(0, 4));
  assert.ok(previewed.every(tab => (tab.preview ?? "").split("\n").length <= 3));
  assert.ok(previewed.reduce((total, tab) => total + (tab.preview ?? "").length, 0) <= 1_600, "small total budget");
  assert.ok(read.tabs.find(tab => tab.name === "How to Use")?.preview?.includes("How to Use The Spreadsheet"), "empty comma rows are skipped");
  assert.match(read.tabs.find(tab => tab.name === "Gear Comparison")?.preview ?? "", /^Slot,Item,Score\nHead,Cowl of Winter,12\nChest/u);
  assert.equal(docsPaths(google).filter(path => path.includes("/export")).length, 4);
});

test("a sheet that does not exist, is not public, or asks for a sign-in is reported as private", async () => {
  assert.deepEqual(await readGoogleSheet(fakeGoogle({}).transport, restoLink, undefined), { kind: "private" });
  assert.deepEqual(await readGoogleSheet(fakeGoogle({}).transport, restoLink, "Calculator"), { kind: "private" });

  const login = fixedGoogle(() => new Response(null, { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin?continue=x" } }));
  assert.deepEqual(await readGoogleSheet(login.transport, { id: RESTO_ID, gid: CALCULATOR_GID }, undefined), { kind: "private" });
  assert.deepEqual(login.calls.map(call => call.url.hostname), ["docs.google.com", "docs.google.com"], "the sign-in host is never fetched");

  const page = fixedGoogle(url => url.pathname.endsWith("/htmlview") ? new Response("<html><title>Sign in</title></html>", { headers: { "content-type": "text/html" } }) : new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }));
  assert.deepEqual(await readGoogleSheet(page.transport, { id: RESTO_ID, gid: CALCULATOR_GID }, undefined), { kind: "private" });
});

test("a tab that Google refuses after the list was read is private for a listed tab and a no-match for an unlisted gid", async () => {
  const sheets = { [RESTO_ID]: { htmlview: RESTO_HTMLVIEW, first: FIRST_TAB_CSV, tabs: {} } };
  const listed = await readGoogleSheet(fakeGoogle(sheets).transport, restoLink, "Calculator");
  assert.deepEqual(listed, { kind: "failed" });

  const hidden = expectChoose(await readGoogleSheet(fakeGoogle().transport, { id: RESTO_ID, gid: "123456" }, undefined));
  assert.equal(hidden.nomatch, true);
});

test("when the tab list cannot be parsed, the bot falls back to the gid of the link or the first tab and says the list is missing", async () => {
  const broken = { [RESTO_ID]: { htmlview: "<html><body>Something new</body></html>", first: FIRST_TAB_CSV, tabs: { [CALCULATOR_GID]: CALCULATOR_CSV } } };

  const withGid = fakeGoogle(broken);
  const gid = expectTab(await readGoogleSheet(withGid.transport, { id: RESTO_ID, gid: CALCULATOR_GID }, undefined));
  assert.equal(gid.tabs, null);
  assert.equal(gid.name, null);
  assert.equal(gid.gid, CALCULATOR_GID);
  assert.ok(gid.file.text.includes("Settings"));

  const first = expectTab(await readGoogleSheet(fakeGoogle(broken).transport, restoLink, undefined));
  assert.equal(first.tabs, null);
  assert.equal(first.gid, null);
  assert.match(first.file.text, /How to Use The Spreadsheet/u);

  const byGid = expectTab(await readGoogleSheet(fakeGoogle(broken).transport, restoLink, CALCULATOR_GID));
  assert.equal(byGid.gid, CALCULATOR_GID);
});

test("when the tab list is missing, a tab name is not guessed and gviz is never used", async () => {
  const broken = { [RESTO_ID]: { htmlview: "nothing", first: FIRST_TAB_CSV, tabs: {} } };
  const google = fakeGoogle(broken);
  assert.deepEqual(await readGoogleSheet(google.transport, restoLink, "Calculator"), { kind: "unchecked_name" });
  assert.ok(google.calls.every(call => !call.url.pathname.includes("gviz")));
});

test("a failing or oversized htmlview page falls back to the plain export", async () => {
  const down = fixedGoogle(url => url.pathname.endsWith("/htmlview") ? new Response("oops", { status: 500 }) : url.hostname === "docs.google.com" ? new Response(null, { status: 307, headers: { location: `https://doc-1.googleusercontent.com/x?${url.searchParams.toString()}` } }) : new Response(SAMPLE_CSV, { headers: { "content-type": "text/csv" } }));
  const read = expectTab(await readGoogleSheet(down.transport, { id: SAMPLE_ID, gid: "0" }, undefined));
  assert.equal(read.tabs, null);
  assert.equal(read.rows, SAMPLE_CSV.trim().split("\n").length);

  let sent = 0;

  const endless = fixedGoogle(url => {
    if (!url.pathname.endsWith("/htmlview")) return new Response(null, { status: 404 });
    const chunk = new Uint8Array(64 * 1024).fill(97);

    return new Response(new ReadableStream<Uint8Array>({ pull(controller) { sent += chunk.length; controller.enqueue(chunk); } }), { headers: { "content-type": "text/html" } });
  });

  assert.deepEqual(await readGoogleSheet(endless.transport, restoLink, undefined), { kind: "private" });
  assert.ok(sent < 1024 * 1024, `read ${sent} bytes`);
});

test("every request stays on a Google host, follows one redirect at a time, and sends no cookie", async () => {
  const google = fakeGoogle();
  await readGoogleSheet(google.transport, restoLink, undefined);
  await readGoogleSheet(google.transport, restoLink, "Math");
  assert.ok(google.calls.length > 8);
  assert.ok(google.calls.every(call => call.redirect === "manual" && !call.credentials));
  assert.ok(google.calls.every(call => call.url.protocol === "https:" && (call.url.hostname === "docs.google.com" || call.url.hostname.endsWith(".googleusercontent.com"))));

  const away = fixedGoogle(() => new Response(null, { status: 302, headers: { location: "https://attacker.example.com/steal" } }));
  assert.deepEqual(await readGoogleSheet(away.transport, restoLink, undefined), { kind: "private" });
  assert.ok(away.calls.every(call => call.url.hostname === "docs.google.com"), "the other host is never fetched");
});

test("a tab that is longer than the cap is cut, and the cut is said", async () => {
  const long = `a,b\n${"1,2\n".repeat(100_000)}`;
  const sheets = { [SAMPLE_ID]: { htmlview: SAMPLE_HTMLVIEW, first: long, tabs: { 0: long } } };
  const read = expectTab(await readGoogleSheet(fakeGoogle(sheets).transport, { id: SAMPLE_ID, gid: undefined }, undefined));
  assert.equal(read.file.truncated, true);
  assert.ok(read.file.text.length <= 40_000);
  assert.ok(read.rows > 1_000 && read.rows < 100_000, "rows count only the part that was read");
});

const live = process.env["GOOGLE_SHEETS_LIVE"] === "1" ? {} : { skip: "set GOOGLE_SHEETS_LIVE=1 to fetch the real public sheets" };

test("live: the real Resto Druid sheet lists its visible tabs and reads the Calculator tab", live, async () => {
  const list = expectChoose(await readGoogleSheet(fetch, restoLink, undefined));
  assert.deepEqual(list.tabs.map(tab => tab.name), RESTO_TABS);
  assert.ok(list.tabs.slice(0, 4).every(tab => tab.preview !== undefined || tab.name === "Upgrades" || tab.name === "Gear Comparison"));

  const calculator = expectTab(await readGoogleSheet(fetch, restoLink, "calculator"));
  assert.equal(calculator.name, "Calculator");
  assert.equal(calculator.gid, CALCULATOR_GID);
  assert.ok(calculator.rows > 20 && calculator.columns > 10);
  assert.ok(calculator.file.text.includes("Settings"));
  assert.deepEqual(calculator.tabs?.map(tab => tab.name), RESTO_TABS);

  assert.equal(expectChoose(await readGoogleSheet(fetch, restoLink, "No such tab")).nomatch, true);
});

test("live: the real Rogue sheet unescapes its tab name, and the real sample sheet has one tab", live, async () => {
  const rogue = expectChoose(await readGoogleSheet(fetch, { id: ROGUE_ID, gid: undefined }, "nothing"));
  assert.deepEqual(rogue.tabs.map(tab => tab.name), ["Input/Output", "validation lists"]);

  const sample = expectTab(await readGoogleSheet(fetch, { id: SAMPLE_ID, gid: undefined }, undefined));
  assert.equal(sample.name, "Class Data");
  assert.match(sample.file.text, /^Student Name,Gender/u);

  assert.deepEqual(await readGoogleSheet(fetch, { id: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd", gid: undefined }, undefined), { kind: "private" });
});
