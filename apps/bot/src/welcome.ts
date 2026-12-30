import type { DiscordButtonComponent, DiscordMessagePayload } from "@tiger/core/discord";

export const WELCOME_TITLE = "Welcome to Tiger Team";

const SITE = "https://tigerteam.gg";

export const ACCENT = 0xde8e44;

const WELCOME_CHANNEL_ID = "1549162083818668176";

const list = (...lines: readonly string[]) => lines.join("\n");

function link(label: string, path: string): DiscordButtonComponent {
  return { type: 2, style: 5, label, url: `${SITE}${path}` };
}

export function welcomeMessage(): DiscordMessagePayload {
  return {
    embeds: [{
      title: WELCOME_TITLE,
      url: SITE,
      color: ACCENT,
      thumbnail: { url: `${SITE}/icon-512.png?v=4` },
      fields: [
        { name: "Who we are", value: list("• Horde · WoW: Forever · Normal (PvE) · NA", "• Experienced raiders, progressing 2 nights a week", "• Strategy happens async in Discord", "• Raid nights are for pulling") },
        { name: "When we raid", value: list("• Wed + Sun, 8–10 pm Central", "• Invites 7:45", "• No extra required nights") },
        {
          name: "How to join",
          value: list(
            `1. Read [how we raid](${SITE}/raiding) + [the team](${SITE}/team)`,
            `2. Questions → ask here in <#${WELCOME_CHANNEL_ID}>`,
            `3. Apply: **[tigerteam.gg/apply](${SITE}/apply)** (20–30 min)`,
            "4. We open a private thread with you here",
            "5. Your status page shows where things stand",
          ),
        },
        { name: "FAQ: 40-man raids?", value: list("• Yes, planned", "• Plan: partner with another guild to run them", "• Early talks with one guild now; nothing promised yet", "• We don't plan on skipping content") },
        { name: "FAQ: Can I change my main or spec?", value: list("• Now: yes, flexible. Many members are still deciding", "• Play what's fun and keeps you playing", "• By official release: settle it quickly", "• No serial re-rolling") },
        { name: "Loot", value: list("• Published rules (Quartermaster)", "• Same for every rank", `• [How it works](${SITE}/loot-system)`) },
        { name: "Names", value: "• The bot sets your server nickname to your main’s name when the addon confirms it." },
        { name: "How we treat each other", value: list("• Be decent", "• Keep your word on loot and trades", "• Concerns in writing", `• Anything about one person: handled privately ([more](${SITE}/raiding))`) },
      ],
    }],
    components: [{
      type: 1,
      components: [
        link("Apply", "/apply"),
        link("How we raid", "/raiding"),
        link("The team", "/team"),
        link("Loot system", "/loot-system"),
        link("Website", "/"),
      ],
    }],
    allowed_mentions: { parse: [] },
  };
}

export const GUILDS_FOREVER_URL = "https://guildsforever.com/guilds/tiger-team";

export function guildsForeverMessage(contactId: string): DiscordMessagePayload {
  return {
    content: [
      "Welcome to the guild! One of the recruiting avenues we use is Guilds Forever. Here is the direct link to our page:",
      GUILDS_FOREVER_URL,
      "",
      `It is completely optional. If you do not wish to make a profile on there, <@${contactId}> will fill in the details. The only thing we ask of you is that you let <@${contactId}> know what your professions will be, so they can fully flesh out your profile. Thanks again and welcome to the team!`,
    ].join("\n"),
    allowed_mentions: { parse: [] },
  };
}
