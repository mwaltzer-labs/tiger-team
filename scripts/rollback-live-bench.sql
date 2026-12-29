-- Stop bench writes first. Keep the archive in the same D1 database.
CREATE TABLE IF NOT EXISTS raid_bench_archive AS
  SELECT * FROM raid_bench_marks WHERE 0;

INSERT INTO raid_bench_archive
  SELECT * FROM raid_bench_marks WHERE to_minute > 120
  EXCEPT SELECT * FROM raid_bench_archive;

DELETE FROM raid_bench_marks WHERE from_minute >= 120;
UPDATE raid_bench_marks SET to_minute = 120 WHERE to_minute > 120;
