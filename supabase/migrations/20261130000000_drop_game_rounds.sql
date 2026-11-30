-- The short games were removed on 2026-11-16 and nothing writes or reads
-- game rounds any more. Drop the table (the learner approved discarding the
-- stored rounds on 2026-11-30) and the sync events that point at it, so a
-- client pulling the event log is not sent to fetch rows from a missing table.
-- Current clients also ignore leftover `game_rounds` events (RETIRED_SYNC_ENTITIES).

delete from public.sync_events where entity = 'game_rounds';

drop table if exists public.game_rounds;
