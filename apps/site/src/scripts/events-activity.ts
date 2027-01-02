import { DiscordSDK, RPCCloseCodes, Events, Common } from "@discord/embedded-app-sdk";
import * as Schema from "effect/Schema";
import { createBrowserActivityTransport } from "../client/activity.ts";
import { activityConfigSchema } from "../lib/activity-transport.ts";
import { startEvents } from "./events-app.ts";

const decodeActivityConfig = Schema.decodeUnknownSync(activityConfigSchema);

if (window === window.top && !new URLSearchParams(location.search).get("frame_id")) {
  location.replace("/events");
} else {
  const app = document.querySelector<HTMLElement>("[data-events-app]");

  const marker = document.querySelector("[data-activity-config]");

  if (app !== null) {
    try {
      const config = decodeActivityConfig(JSON.parse(marker?.textContent ?? "null"));

      marker?.remove();

      const transport = createBrowserActivityTransport(config, () => {
        const sdk = new DiscordSDK(config.applicationId, { disableConsoleLogOverride: true });

        return {
          async ready() {
            await sdk.ready();
            void sdk.subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, (update: { readonly layout_mode: number }) => {
              app.dataset["layout"] = update.layout_mode === Common.LayoutModeTypeObject.PIP ? "pip"
                : update.layout_mode === Common.LayoutModeTypeObject.GRID ? "grid" : "focused";
            }).catch(() => { app.dataset["layout"] = "focused"; });
          },
          authorize: () => sdk.commands.authorize({ client_id: config.applicationId, response_type: "code", scope: ["identify"], prompt: "none" }),
          authenticate: accessToken => sdk.commands.authenticate({ access_token: accessToken }),
          async watchUser(listener) { await sdk.subscribe(Events.CURRENT_USER_UPDATE, (user: { readonly id: string }) => listener(user.id)); },
          async openWebsite(url) {
            const result = await sdk.commands.openExternalLink({ url });

            if (result.opened === false) throw new Error("Discord could not open the website.");
          },
          dispose() { app.dataset["layout"] = "focused"; sdk.close(RPCCloseCodes.CLOSE_NORMAL, "Event session ended."); },
        };
      });

      startEvents(app, transport);
    } catch {
      const notice = app.querySelector("[data-events-startup] [data-notice]");

      if (notice !== null) notice.textContent = "The Discord view could not start. Open tigerteam.gg/events in your browser.";
    }
  }
}
