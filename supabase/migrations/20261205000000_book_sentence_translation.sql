-- Per-book translation override for a sentence shared across books.
-- Null = use sentences.translation. (reference_audio.book_id already exists;
-- the client now treats it as the clip's owning book.)
alter table public.book_sentences add column if not exists translation text;
