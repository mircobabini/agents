/**
 * Feeds Plugin — UI hook registrations (server + client).
 *
 * Adds a "Feeds" sidebar menu item (admin only) plus a "feeds" plugin view
 * that occupies the Stranger Agents center column. Also keeps a small dashboard
 * widget card so feeds surface in the admin dashboard grid, with a "View
 * all" link that dispatches agents:navigate-view to switch the center
 * view to feeds.
 */

import { addFilter, registeredHookGroups } from "@/lib/plugins/hooks";
import type {
  DashboardWidget,
  PluginMenuItem,
  PluginView,
} from "@/lib/plugins/types";

export function registerFeedsHooks() {
  if (registeredHookGroups.has("feeds:ui")) return;
  registeredHookGroups.add("feeds:ui");

  // Sidebar menu item — clicking switches centerView to "feeds".
  // Visible to admins, users with `manage_feeds`, and non-invited team members
  // (read-only unless they are admins or carry `manage_feeds`).
  addFilter("sidebar:menuItems", (items: (PluginMenuItem & { adminOnly?: boolean; capability?: string })[]) => [
    ...items,
    { id: "feeds", label: "Feeds", icon: "rss", position: 14, capability: "manage_feeds", allowTeam: true, feature: "feeds" },
  ]);

  // Plugin view — brew-chat-workspace renders feeds/View when centerView === "feeds".
  addFilter("sidebar:views", (views: PluginView[]) => [
    ...views,
    { id: "feeds", component: "feeds/View", feature: "feeds" },
  ]);

  // Dashboard widget — small preview card with link to the full feeds view.
  addFilter("dashboard:widgets", (widgets: DashboardWidget[]) => [
    ...widgets,
    {
      id: "feeds",
      title: "Feeds",
      compactLabel: "feeds",
      position: 45,
      component: "feeds/DashCard",
      navigateView: "feeds",
      adminOnly: true,
      feature: "feeds",
    },
  ]);
}

// Auto-register on import
registerFeedsHooks();
