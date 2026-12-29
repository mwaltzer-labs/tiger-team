-- P3 machine-code performance indexes covering measured full-table SCAN and TEMP B-TREE queries

CREATE INDEX IF NOT EXISTS idx_addon_events_slot_key
  ON addon_events(json_extract(payload, '$.slot_key'), raid_id)
  WHERE valid = 1 AND raid_id IS NOT NULL AND kind IN ('award', 'claims', 'given');

CREATE INDEX IF NOT EXISTS idx_addon_events_device_recent
  ON addon_events(device_id, received_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_bot_requests_cancel_pending
  ON bot_requests(message_id)
  WHERE state = 'cancelled' AND cancel_edit_done = 0;

CREATE INDEX IF NOT EXISTS idx_bot_requests_member_channel_turns
  ON bot_requests(requester_id, channel_id, CAST(message_id AS INTEGER) DESC, created_at)
  WHERE reply_id IS NOT NULL AND state != 'cancelled';

CREATE INDEX IF NOT EXISTS idx_bot_requests_channel_replies
  ON bot_requests(channel_id, created_at DESC, message_id DESC)
  WHERE reply_id IS NOT NULL AND state != 'cancelled';

CREATE INDEX IF NOT EXISTS idx_bot_runs_runner_active
  ON bot_runs(CAST(run_id AS INTEGER), lease_until)
  WHERE owner = 'runner' AND state != 'done';

CREATE INDEX IF NOT EXISTS idx_raids_active_starts_jd
  ON raids(julianday(starts_at), id)
  WHERE status <> 'cancelled' AND held_until IS NULL;

CREATE INDEX IF NOT EXISTS idx_raids_planned_starts_jd
  ON raids(julianday(starts_at), id)
  WHERE status = 'planned' AND held_until IS NULL;

CREATE INDEX IF NOT EXISTS idx_raids_active_ends_unix
  ON raids(unixepoch(ends_at), unixepoch(starts_at))
  WHERE status <> 'cancelled';

CREATE INDEX IF NOT EXISTS idx_raids_discord_msg
  ON raids(discord_msg)
  WHERE discord_msg IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_raids_discord_thread
  ON raids(discord_thread)
  WHERE discord_thread IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_members_active_rank
  ON members(rank, id)
  WHERE left_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_bounty_runs_dirty_post
  ON bounty_runs(updated_at)
  WHERE message_id IS NOT NULL AND revision > posted_revision;

CREATE INDEX IF NOT EXISTS idx_member_goal_checks_pending
  ON member_goal_checks(updated_at, raid_id, member_id)
  WHERE state = 'pending';

CREATE INDEX IF NOT EXISTS idx_qm_chain_incidents_notify
  ON qm_chain_incidents(incident_key)
  WHERE notified_at IS NULL AND superseded_at IS NULL AND resolved_at IS NULL AND pending = 0;

CREATE INDEX IF NOT EXISTS idx_event_index_channel_jd
  ON event_index(channel_id, julianday(starts_at), id);

CREATE INDEX IF NOT EXISTS idx_dm_channels_user
  ON dm_channels(user_id);

CREATE INDEX IF NOT EXISTS idx_signups_member_group
  ON signups(member_id)
  WHERE raid_group IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_absences_dates
  ON absences(to_date, from_date);

CREATE INDEX IF NOT EXISTS idx_applications_user_recent
  ON applications(discord_user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_applications_missing_card
  ON applications(created_at)
  WHERE card_id IS NULL AND archived_at IS NULL AND status <> 'unclaimed';

CREATE INDEX IF NOT EXISTS idx_planner_tool_traces_created
  ON planner_tool_traces(created_at);

CREATE INDEX IF NOT EXISTS idx_bot_messages_created
  ON bot_messages(created_at);

CREATE INDEX IF NOT EXISTS idx_planner_rounds_created
  ON planner_rounds(created_at);

CREATE INDEX IF NOT EXISTS idx_bot_loop_requests_created
  ON bot_loop_requests(created_at);

CREATE INDEX IF NOT EXISTS idx_bot_effects_reserved
  ON bot_effects(reserved_at);

CREATE INDEX IF NOT EXISTS idx_addon_diagnostics_last_seen
  ON addon_diagnostics(last_seen);

CREATE INDEX IF NOT EXISTS idx_addon_link_rates_expires
  ON addon_link_rates(expires_at);

CREATE INDEX IF NOT EXISTS idx_addon_link_codes_expires
  ON addon_link_codes(expires_at);

CREATE INDEX IF NOT EXISTS idx_notes_expires
  ON notes(expires_at);

CREATE INDEX IF NOT EXISTS idx_preparation_actions_expires
  ON preparation_actions(expires_at);

CREATE INDEX IF NOT EXISTS idx_event_oauth_states_expires
  ON event_oauth_states(expires_at);

CREATE INDEX IF NOT EXISTS idx_live_watch_evidence_jd
  ON live_watch(julianday(evidence_at));

CREATE INDEX IF NOT EXISTS idx_gif_provider_calls_called
  ON gif_provider_calls(called_at);
