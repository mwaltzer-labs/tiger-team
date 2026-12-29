-- Targeted indexes for hot Quartermaster addon feed queries.
CREATE INDEX IF NOT EXISTS idx_addon_awards_drop
  ON addon_awards(drop_id, kind)
  WHERE drop_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_qm_drops_season_delivered
  ON qm_drops(season_id, opened_at DESC, id DESC)
  WHERE state = 'delivered';

CREATE INDEX IF NOT EXISTS idx_assignments_member
  ON assignments(member_id, raid_id, boss);

CREATE INDEX IF NOT EXISTS idx_raids_season_official
  ON raids(season_id, id)
  WHERE is_optional = 0 AND status <> 'cancelled' AND held_until IS NULL;
