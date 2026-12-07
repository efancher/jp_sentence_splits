-- Sentence-production check: a learner-written Japanese answer to an English prompt, with the judge's
-- verdict/telemetry and the hints opened (`production`, jsonb). Logged as an append-only
-- sentence_learning_events row: no review, no FSRS. Adds the 'production_attempt' action and the column.

alter table public.sentence_learning_events add column if not exists production jsonb;
alter table public.sentence_learning_events
  drop constraint if exists sentence_learning_events_action_check;
alter table public.sentence_learning_events
  add constraint sentence_learning_events_action_check check (action in
    ('walkthrough_opened', 'walkthrough_completed', 'target_practice', 'compare_uses_viewed', 'content_report', 'gist_check', 'expression_attempt', 'report_resolved', 'transfer_attempt', 'transfer_recheck', 'held_back_check', 'phrase_shadow', 'follow_up_offer', 'walkthrough_reset', 'production_attempt'));
