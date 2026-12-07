-- Per-sentence production-practice prep drafted by the book assistant: English prompt, situation and
-- revealable hints (src/lib/productionPrep.ts). Nullable: absent = not prepared.
alter table public.sentence_extras add column if not exists production_prep jsonb;
