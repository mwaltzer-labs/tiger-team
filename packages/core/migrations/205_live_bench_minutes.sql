-- Keep the full live span. Attendance still uses the first 120 minutes.
CREATE TABLE raid_bench_marks_new (
  raid_id      INTEGER NOT NULL REFERENCES raids(id),
  member_id    TEXT NOT NULL REFERENCES members(id),
  from_minute  INTEGER NOT NULL CHECK (from_minute >= 0),
  to_minute    INTEGER NOT NULL CHECK (to_minute > from_minute AND to_minute <= 600),
  recorded_by  TEXT NOT NULL REFERENCES members(id),
  recorded_at  TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id)
);
INSERT INTO raid_bench_marks_new SELECT * FROM raid_bench_marks;
DROP TABLE raid_bench_marks;
ALTER TABLE raid_bench_marks_new RENAME TO raid_bench_marks;
CREATE INDEX idx_raid_bench_marks_member ON raid_bench_marks(member_id, raid_id);

CREATE TRIGGER loot_board_raid_bench_marks_insert AFTER INSERT ON raid_bench_marks
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_raid_bench_marks_update AFTER UPDATE OF raid_id, member_id, from_minute, to_minute ON raid_bench_marks
WHEN OLD.raid_id IS NOT NEW.raid_id
  OR OLD.member_id IS NOT NEW.member_id
  OR OLD.from_minute IS NOT NEW.from_minute
  OR OLD.to_minute IS NOT NEW.to_minute
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER loot_board_raid_bench_marks_delete AFTER DELETE ON raid_bench_marks
BEGIN
  UPDATE loot_board_revision SET revision = revision + 1 WHERE id = 1;
END;
