import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { AgentRunQuotaStore } from "./stores/agent-run-quota-store.ts";
import { type D1Failed } from "./stores/d1.ts";
import type { PrivacyClass } from "./agent-tool-registry.ts";
import { FOREVER_SPELLS } from "./forever-spells.ts";

const CHANNEL_ROW = "channel:";

const MEMBER_ROW = "member:";

const OFFICER_ROW = "officer:";

const WRITE_MEMBER_ROW = "write-member:";

const WRITE_OFFICER_ROW = "write-officer:";

const PRIVATE_FIELDS = new Set(["content", "name", "display_name", "username", "global_name", "character", "main", "first_name", "last_name", "text", "author", "line", "topic", "request", "answer", "message", "from", "characters", "outcome", "winner", "repliedTo", "decision"]);

const PERSON_FIELDS = new Set(["display_name", "username", "global_name", "character", "main", "first_name", "last_name", "characters", "author", "winner", "from"]);

const PERSON_MARK = "@";

const PHRASE_MARK = "#";

const SHORT_MARK = "~";

const PHRASE_WORDS = 4;

const STOP = new Set(["this", "that", "with", "from", "have", "what", "when", "will", "your", "about", "there", "their", "they", "them", "then", "than", "just", "like", "also", "into", "some", "more", "most", "very", "much", "only", "over", "such", "being", "does", "were", "been", "would", "could", "should", "raid", "guild", "class", "healer", "tank", "member", "wednesday", "sunday", "priest", "warrior", "paladin", "hunter", "rogue", "mage", "warlock", "druid", "shaman", "forever", "best", "spec", "talent", "talents", "guide", "item", "items", "quest", "spell", "spells"]);

const NAME_FIELDS = new Set(["name", "display_name", "username", "global_name", "character", "main", "first_name", "last_name", "characters", "author", "winner", "from"]);

const SHORT_COMMON = new Set(["the", "and", "for", "you", "are", "not", "but", "all", "can", "was", "one", "our", "out", "its", "has", "had", "his", "her", "who", "how", "why", "any", "too", "yes", "get", "got", "now", "off", "of", "to", "in", "on", "at", "is", "it", "or", "an", "as", "be", "by", "do", "he", "if", "me", "my", "no", "so", "up", "us", "we", "am"]);

const WORD_RE = /[\p{L}\p{N}']+/gu;

const DIGITS_RE = /^\d+$/u;

function extractWords(text: string, min = 4): string[] {
  const matched = text.toLowerCase().match(WORD_RE);

  if (matched === null) return [];
  const out: string[] = [];

  for (const word of matched) {
    if (word.length >= min && !STOP.has(word) && !SHORT_COMMON.has(word)) out.push(word);
  }

  return out;
}

function hashWordSlice(words: readonly string[], start: number): string {
  let hash = 0x811c9dc5;

  for (let i = 0; i < PHRASE_WORDS; i += 1) {
    if (i > 0) hash = Math.imul(hash ^ 32, 0x01000193);
    const word = words[start + i] ?? "";

    for (const char of word) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193);
  }

  return `${PHRASE_MARK}${(hash >>> 0).toString(36)}`;
}

function phraseKey(words: readonly string[]): string {
  return hashWordSlice(words, 0);
}

function phrases(words: readonly string[]): string[][] {
  return words.slice(0, Math.max(0, words.length - PHRASE_WORDS + 1)).map((_, index) => words.slice(index, index + PHRASE_WORDS));
}

function addText(bucket: Set<string>, text: string): void {
  const matched = text.toLowerCase().match(WORD_RE);

  if (matched === null) return;
  const longWords: string[] = [];

  for (const word of matched) {
    if (word.length < 2 || STOP.has(word) || SHORT_COMMON.has(word)) continue;

    if (word.length < 4) {
      bucket.add(`${SHORT_MARK}${word}`);
    } else {
      bucket.add(word);
      longWords.push(word);
    }
  }

  for (let index = 0; index <= longWords.length - PHRASE_WORDS; index += 1) {
    bucket.add(hashWordSlice(longWords, index));
  }
}

function addPerson(bucket: Set<string>, name: string): void {
  for (const word of extractWords(name, 2)) if (!DIGITS_RE.test(word)) bucket.add(`${PERSON_MARK}${word}`);
}

const SPELL_WORDS: ReadonlySet<string> = new Set([...FOREVER_SPELLS].flatMap(spell => extractWords(spell)));

export class PrivacyLedger {
  private readonly member = new Set<string>();
  private readonly officer = new Set<string>();
  private readonly own = new Set<string>();
  private readonly channel = new Set<string>();
  private readonly people = new Set<string>();
  private highestClass: PrivacyClass | undefined;
  private readClass: PrivacyClass | undefined;

  private bucket(privacy: PrivacyClass): Set<string> {
    return privacy === "member" ? this.member : this.officer;
  }

  recordClass(privacy: PrivacyClass): void {
    if (privacy === "officer" || this.highestClass === undefined) this.highestClass = privacy;
  }

  privacyClass(): PrivacyClass | undefined {
    return this.highestClass;
  }

  readPrivacyClass(): PrivacyClass | undefined {
    return this.readClass;
  }

  private recordRead(privacy: PrivacyClass): void {
    if (privacy === "officer" || this.readClass === undefined) this.readClass = privacy;
  }

  say(text: string): void {
    for (const word of extractWords(text, 2)) this.own.add(word);
  }

  holdText(text: string, privacy: PrivacyClass = "officer"): void {
    this.recordClass(privacy);
    addText(this.bucket(privacy), text);
  }

  hold(json: string, privacy: PrivacyClass = "officer"): void {
    this.recordClass(privacy);
    const bucket = this.bucket(privacy);

    try {
      JSON.parse(json, (key, value) => {
        if (Predicate.isObject(value) && Predicate.isString(value["name"]) && Predicate.isString(value["username"])) addPerson(bucket, value["name"]);

        if (!Predicate.isString(value) || (privacy === "member" && !PRIVATE_FIELDS.has(key))) return value;

        if (!NAME_FIELDS.has(key)) {
          addText(bucket, value);

          return value;
        }

        for (const word of extractWords(value, 2)) bucket.add(word);

        if (PERSON_FIELDS.has(key)) addPerson(bucket, value);

        return value;
      });
    } catch {
      return;
    }
  }

  save(requestId: string, callId: string, channel = false, confirmation = false): Effect.Effect<void, D1Failed, AgentRunQuotaStore> {
    if (channel) {
      const words = new Set([...this.member, ...this.officer, ...this.channel]);

      if (words.size === 0) return Effect.void;

      return Effect.flatMap(AgentRunQuotaStore, store => store.insertPrivateWords(requestId, `${CHANNEL_ROW}${callId}`, [...words].join(" ")));
    }

    const saveMember = this.member.size > 0 || this.highestClass === "member";
    const saveOfficer = this.officer.size > 0 || this.highestClass === "officer";

    if (!saveMember && !saveOfficer) return Effect.void;
    const memberWords = this.member;
    const officerWords = this.officer;

    return Effect.gen(function*() {
      const store = yield* AgentRunQuotaStore;

      if (saveMember) {
        yield* store.insertPrivateWords(requestId, `${confirmation ? WRITE_MEMBER_ROW : MEMBER_ROW}${callId}`, [...memberWords].join(" "));
      }

      if (saveOfficer) {
        yield* store.insertPrivateWords(requestId, `${confirmation ? WRITE_OFFICER_ROW : OFFICER_ROW}${callId}`, [...officerWords].join(" "));
      }
    });
  }

  knowPeople(names: readonly string[]): void {
    for (const name of names) for (const word of extractWords(name, 2)) this.people.add(word);
  }

  load(requestId: string): Effect.Effect<void, D1Failed, AgentRunQuotaStore> {
    return Effect.map(
      Effect.flatMap(AgentRunQuotaStore, store => store.listPrivateWords(requestId)),
      rows => {
        for (const row of rows) {
          let bucket: Set<string>;

          if (row.call_id.startsWith(CHANNEL_ROW)) {
            bucket = this.channel;
          } else if (row.call_id.startsWith(WRITE_MEMBER_ROW)) {
            this.recordClass("member");
            bucket = this.member;
          } else if (row.call_id.startsWith(WRITE_OFFICER_ROW)) {
            this.recordClass("officer");
            bucket = this.officer;
          } else if (row.call_id.startsWith(MEMBER_ROW)) {
            this.recordClass("member");
            this.recordRead("member");
            bucket = this.member;
          } else {
            this.recordClass("officer");
            this.recordRead("officer");
            bucket = this.officer;
          }

          for (const word of row.words.split(" ")) if (word !== "") bucket.add(word);
        }
      },
    );
  }

  searchLeaks(query: string): string[] {
    const all = [this.member, this.officer, this.channel];

    return this.matches(query, all, all);
  }

  officerLeaks(query: string): string[] {
    return this.matches(query, [this.officer], [this.officer]);
  }

  outsideLeaks(query: string): string[] {
    return this.matches(query, [this.member, this.officer, this.channel], [this.officer]);
  }

  private matches(query: string, nameBuckets: readonly ReadonlySet<string>[], textBuckets: readonly ReadonlySet<string>[]): string[] {
    const spells = SPELL_WORDS;
    const named = (key: string) => nameBuckets.some(bucket => bucket.has(key));
    const written = (key: string) => textBuckets.some(bucket => bucket.has(key));
    const names = extractWords(query, 2).filter(word => (named(`${PERSON_MARK}${word}`) || (this.people.has(word) && (named(word) || named(`${SHORT_MARK}${word}`)))) && !spells.has(word));
    const copied = phrases(extractWords(query)).filter(phrase => written(phraseKey(phrase)) && !phrase.every(word => spells.has(word))).flat();

    return [...new Set([...names, ...copied])].filter(word => !this.own.has(word));
  }

  loadPeople(): Effect.Effect<void, D1Failed, AgentRunQuotaStore> {
    return Effect.flatMap(AgentRunQuotaStore, store => Effect.map(store.listPeopleNames(), names => { this.knowPeople(names); }));
  }
}
