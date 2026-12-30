import { shotDialogScript } from "@tiger/ui/addon-shots";
import { addonTabsScript } from "@tiger/ui/addon-tabs";

export const prerender = true;

const ADDON_FEATURES_SCRIPT = `${shotDialogScript}\n${addonTabsScript(".addon-features", { syncHash: true })}\n`;

export function GET(): Response {
  return new Response(ADDON_FEATURES_SCRIPT, {
    headers: { "Content-Type": "text/javascript; charset=utf-8" },
  });
}
