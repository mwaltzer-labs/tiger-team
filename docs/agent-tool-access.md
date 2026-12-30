# Bot agent tool access

## Protocol for a tool

1. Design: write the real question, who asks it and where. Keep the tool open unless you can state a reason to close it.
2. Build: add one row to `AGENT_TOOLS` in `apps/bot/src/agent-tool-registry.ts`. Do not add a place rule in the tool.
3. Test: run the table test (`apps/bot/test/agent-tool-access.test.ts`) and one live case in the channel where the question was asked.
4. Deploy: ask the live bot the original question before you say that it works.
5. Watch: refusals and failed live tests must raise an alert.

## Access table

Generated from `AGENT_TOOLS` by `node tools/capabilities/capabilities.ts reference > docs/agent-tool-access.md`. Do not edit it by hand. A raid lead and a loot officer are officers with that duty. The GM holds every role. A member rule is open to every caller, and the tool itself checks the roster where it must. A DM counts as an officers channel for an officer. Parameters and summaries are in `describe_capability`.

| Tool | Access | Who | Where | Private result | Rule in the handler |
| --- | --- | --- | --- | --- | --- |
| `ah_price` | read | member | anywhere | no |  |
| `application_stats` | read | officer | officers channel or DM | yes |  |
| `assign_boss_duty` | write | raid lead | anywhere | yes |  |
| `bis_list` | read | member | anywhere | no |  |
| `cancel_raid_series` | write | member | anywhere | yes | Only an officer stops a weekly raid. |
| `cancel_reminder` | write | member | anywhere | no |  |
| `cancel_run` | write | member | anywhere | yes | Only the run organizer or an officer changes a run. Official raids and guild events need an officer. |
| `channel_access` | write | officer | anywhere | no |  |
| `channel_create` | write | officer | anywhere | no |  |
| `channel_delete` | write | officer | anywhere | no |  |
| `channel_permissions` | read | officer | officers channel or DM | yes |  |
| `channel_permissions_set` | write | officer | anywhere | no |  |
| `channel_update` | write | officer | anywhere | no |  |
| `check_macro` | read | member | anywhere | no |  |
| `compare_report` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `confirmed_strategy` | read | member | anywhere | yes |  |
| `conversation` | read | member | anywhere | yes |  |
| `craft_cost` | read | member | anywhere | no |  |
| `craft_profit` | read | member | anywhere | no |  |
| `create_poll` | write | member | anywhere | no | Outside a DM or an officers channel a poll may not copy officer records. |
| `create_run` | write | member | anywhere | yes | Only an officer posts an official raid or a guild event. |
| `create_work_order` | write | member | anywhere | yes |  |
| `delete_run` | write | member | anywhere | yes | Only the run organizer or an officer changes a run. Official raids and guild events need an officer. |
| `discover_capabilities` | read | member | anywhere | no |  |
| `draft_boss_strategy` | write | raid lead | anywhere | yes | Draft in the strategy post itself, or in a DM with the post id. |
| `draft_raid` | write | officer | officers channel or DM | yes |  |
| `drop_goal` | write | member | DM | yes |  |
| `earlier_answers` | read | member | anywhere | yes |  |
| `earlier_images` | read | member | anywhere | yes |  |
| `edit_run` | write | member | anywhere | yes | Only the run organizer or an officer changes a run. Official raids and guild events need an officer. |
| `file_my_time_off` | write | member | anywhere | yes |  |
| `find_discord_member` | read | officer | anywhere | no |  |
| `find_member` | read | member | anywhere | yes |  |
| `forever_news` | read | member | anywhere | no |  |
| `game_lookup` | read | member | anywhere | no |  |
| `guild_bank_stock` | read | member | anywhere | yes | Requires active membership. Includes only designated banks of confirmed serving officers. |
| `guild_bounties` | read | member | anywhere | yes | Requires active membership. Shows open bounty runs, missing roles and the caller's goals. |
| `guild_crafts` | read | member | anywhere | yes |  |
| `guild_facts` | read | member | anywhere | yes |  |
| `guild_professions` | read | member | anywhere | yes |  |
| `guild_runs` | read | member | anywhere | yes | Drafts and held events show only in an officers channel or a DM. |
| `guild_settings` | write | officer | anywhere | no |  |
| `guild_time_off` | read | officer | officers channel or DM | yes |  |
| `guild_work_orders` | read | member | anywhere | yes | Requires active membership. Lists only orders the caller can claim, took or requested. |
| `join_run` | write | member | anywhere | yes |  |
| `legendary_chains` | read | member | anywhere | yes |  |
| `link_raid_log` | write | officer | anywhere | yes |  |
| `list_channels` | read | officer | officers channel or DM | yes |  |
| `list_loot_items` | read | officer | officers channel or DM | yes |  |
| `list_roles` | read | officer | anywhere | no |  |
| `live_pull_analysis` | write | officer | anywhere | no |  |
| `look_at_image` | read | member | anywhere | no |  |
| `loot_addon_downloads` | read | member | anywhere | no |  |
| `loot_guide` | read | member | anywhere | no |  |
| `loot_history` | read | member | anywhere | yes |  |
| `loot_incidents` | read | officer | officers channel or DM | yes |  |
| `loot_item` | read | member | anywhere | yes |  |
| `loot_standings` | read | member | anywhere | yes |  |
| `manage_legendary_chain` | write | loot officer | officers channel or DM | yes |  |
| `manage_loot_addon` | write | officer | officers channel or DM | yes |  |
| `manage_loot_incident` | write | officer | officers channel or DM | yes |  |
| `manage_my_characters` | write | member | anywhere | yes |  |
| `manage_surveys` | write | GM | DM | yes | Only in the GM's own DM with the bot. |
| `mark_bench` | write | officer | officers channel or DM | yes |  |
| `mark_boss_ready` | write | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `member_ban` | write | officer | anywhere | no | Only the GM moderates an officer or gives or takes the Officer rank. |
| `member_gear` | read | member | anywhere | yes |  |
| `member_kick` | write | officer | anywhere | no | Only the GM moderates an officer or gives or takes the Officer rank. |
| `member_nickname` | write | officer | anywhere | no |  |
| `member_roles` | write | officer | anywhere | no | Only the GM moderates an officer or gives or takes the Officer rank. |
| `member_timeout` | write | officer | anywhere | no | Only the GM moderates an officer or gives or takes the Officer rank. |
| `my_addon_uploads` | read | officer | officers channel or DM | yes | Reads only the calling officer's active devices, uploads and held events. |
| `my_attendance` | read | member | anywhere | yes |  |
| `my_characters` | read | member | anywhere | yes |  |
| `my_goals` | read | member | DM | yes |  |
| `my_legendary` | write | member | anywhere | yes |  |
| `my_loot` | read | member | anywhere | yes |  |
| `my_loot_incidents` | read | member | anywhere | yes |  |
| `my_professions` | read | member | anywhere | yes |  |
| `my_reminders` | read | member | anywhere | yes |  |
| `my_signups` | read | member | anywhere | yes |  |
| `my_time_off` | read | member | anywhere | yes |  |
| `open_trial_review` | write | officer | officers channel or DM | yes |  |
| `pin_message` | write | officer | anywhere | no |  |
| `post_events_launcher` | write | officer | anywhere | yes |  |
| `post_funnel_report` | write | officer | anywhere | yes |  |
| `post_gif` | write | member | anywhere | no |  |
| `post_raid_roster` | write | member | anywhere | yes | Only an officer posts the confirmed roster card. |
| `post_to_channel` | write | officer | anywhere | no | When the chat read officer records, the preview works only in a DM or an officers channel. |
| `prized_loot_list` | read | member | anywhere | yes |  |
| `profession_reminder` | write | officer | anywhere | yes |  |
| `publish_run` | write | officer | anywhere | yes |  |
| `raid_attendance` | read | raid lead | officers channel or DM | yes |  |
| `raid_check` | read | officer | officers channel or DM | yes |  |
| `raid_lockouts` | read | member | anywhere | yes | Requires active membership. Includes only active shared lockouts of confirmed characters. |
| `raid_log_compare` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_log_fight` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_log_player` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_log_pull` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_log_summary` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_night_review` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_plan` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_roster` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `raid_schedule` | read | member | anywhere | no | A held raid shows only to an officer in an officers channel or a DM. |
| `react` | write | member | anywhere | no |  |
| `read_channel_context` | read | member | anywhere | yes |  |
| `read_channel_messages` | read | officer | source channel check | yes | The tool reads a channel only when everyone who sees the reply can see that channel. |
| `read_skill` | read | member | anywhere | no |  |
| `read_source` | read | member | anywhere | no |  |
| `read_strategy_post` | read | officer | source channel check | yes | The tool reads a channel only when everyone who sees the reply can see that channel. |
| `recent_admin_changes` | read | officer | officers channel or DM | yes |  |
| `recipe_materials` | read | member | anywhere | no |  |
| `record_attendance` | write | raid lead | officers channel or DM | yes |  |
| `record_loot_award` | write | loot officer | anywhere | yes |  |
| `remind_me` | write | member | anywhere | no |  |
| `remove_my_time_off` | write | member | anywhere | yes |  |
| `reschedule_run` | write | member | anywhere | yes | Only the run organizer or an officer changes a run. Official raids and guild events need an officer. |
| `review_loot_items` | write | loot officer | officers channel or DM | yes |  |
| `review_player` | read | member | anywhere | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `role_create` | write | officer | anywhere | no |  |
| `role_delete` | write | officer | anywhere | no |  |
| `role_update` | write | officer | anywhere | no |  |
| `save_goal` | write | member | DM | yes | A held raid shows only to an officer in an officers channel or a DM. |
| `search_knowledge` | read | member | anywhere | no |  |
| `send_dm_to_members` | write | officer | officers channel or DM | no | In a DM, only the officer's own DM with the bot. |
| `set_boss_strategy_setup` | write | officer | anywhere | no |  |
| `set_class_seats` | write | officer | anywhere | yes |  |
| `set_member_crew` | write | officer | anywhere | yes |  |
| `set_member_rank` | write | officer | anywhere | yes | Only the GM sets the Officer rank or duties, or changes an officer. |
| `set_my_character_spec` | write | member | anywhere | yes |  |
| `set_my_settings` | write | member | anywhere | yes |  |
| `set_raid_groups` | write | raid lead | anywhere | yes |  |
| `start_loot_season` | write | officer | anywhere | yes | Only the Loot & Gear Officer or the GM opens a season, and only the GM opens the first one. |
| `undo` | write | officer | anywhere | no |  |
| `update_my_professions` | write | member | anywhere | yes |  |
| `wcl_query` | read | member | anywhere | yes |  |
| `wcl_search` | read | member | anywhere | yes |  |
| `web_search` | read | member | anywhere | no |  |
