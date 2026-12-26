# Status

Current implementation snapshot. Sections were last reconciled in full on
2026-10-18 (main at `024a4e9`); later features were added incrementally through
2026-11-30 (the "Test and maintenance review" section was condensed that day),
so re-verify older claims against code.
Earlier chronological detail remains in `STATUS_ARCHIVE.md` (frozen) and git
history. `AI_OVERVIEW.md` describes features; `ROADMAP.md` keeps unfinished work
and possible extensions. This snapshot does not certify a live deployment.

## Current learning flow

- Sentence-production check (2026-12-07, branch `worktree-production-judge`, not merged):
  sentences with saved `productionPrep` (book-assist `production` extra) get
  "Write it in Japanese" in the walkthrough: English prompt, two hint tracks,
  optional box judge (3-vote v5), self-rated Easy / Struggled / Needed help,
  logged as `production_attempt` events with judge telemetry. Never touches
  Review/FSRS. Migrations `20261207000000` and `20261207010000` are not applied
  to production. Not yet run against the live box. Planner: up to two "Write
  check" review steps per plan (`writeCheck` flag, route
  `/books/:id/write/:sentenceId`, due the day after the walkthrough then
  1/2/4/8/16/32 days by good days); the card opens at a placement rung derived
  from past attempts (two easy attempts drop it one rung, never raised
  automatically, learner can choose it). Above the hint rungs sit scaffold
  rungs built from the prep hints: fill one blank, fill several blanks, and for long
  sentences build it piece by piece (two easy attempts drop a scaffold rung;
  gap checks are local and informational). The blank rungs are English-marked
  clozes (2026-12-18): the Japanese sentence is shown with a word blanked (a
  noun-like word takes its following particle) and the matching words are
  highlighted in the English prompt, via an optional third `HINT:` field
  (`ProductionHint.english`, validated against the prompt). Prep made before this
  has no spans, so its blanks fall back to marking a hint's whole-word gloss when
  it appears in the prompt (otherwise unmarked) until regenerated (prep version 4:
  older prep shows as "outdated" in each book's assistant panel and is re-prepped
  per book, with approval; nothing runs automatically). The piece drill, which is what the
  daily session shows first, uses the same marking: the English prompt
  highlights the piece's words and the Japanese sentence is shown with the piece
  blanked (a practice piece in another sentence shows only the blanked Japanese;
  not browser-tested). Before any whole-sentence writing the
  card drills each weak piece (3+ located hints, any length): a piece is known
  after two "Got it" marks in a row (self-marked, `production.stage: 'pieces'`
  events, no schema change); the chain/gap rungs open once every piece is known. Not yet browser-tested. Sentences new to writing are offered shortest first (`shortestNewFirst`). Write checks are interleaved by grammar
  family, and after an attempt the card can offer up to two variation prompts
  (same pattern, one dimension changed; prep version 2, tagged
  `production.variation`, ignored by placement and timing). Playwright spec
  covers the variation flow (Chromium and WebKit).
  2026-12-14: the piece drill practises each weak piece in a different sentence when one exists
  (`withPracticePieces`, `src/lib/piecePractice.ts`; candidates from other sentences' stored prep via
  `getPiecePracticeCandidates`): the shortest piece of another sentence holding the same key word, one sentence
  per piece, cued by its own meaning. Marks stay keyed by the original piece (so the known streak and the
  whole-sentence gate are unchanged) and carry `viaSentenceId`; a piece with no match drills as before. Jsdom/unit
  tests only; not browser-tested.
  2026-12-12: production prep version 3. The prompt now asks for a hint on every
  content word, basic ones included (a 2026-12-12 audit of 1,000 stored preps found
  38% of sentences had unhinted kanji words, mostly 私/日本/人, which left piece cues
  not matching the text checked); the cap rose from 6 to 16 per sentence. The
  deferred queue now re-queues older-version sentences as replacements, not just
  missing ones. Regeneration is not yet run: queue each book's prep from the book
  assistant panel. Piece cues also name any text no hint glosses.

- Deferred assistant queue, phase 1 (2026-12-07, branch `worktree-production-judge`,
  not pushed): a device off the tailnet can queue production prep in the cloud-only
  `assist_requests` table; a box `systemd --user` timer worker runs it through
  `/assist-runs` and the client validates and applies finished replies when the
  book assistant panel opens. Migration `20261207020000` not applied; timer not
  installed; not run against the live box. Judge deferral (phase 2) not built.
  Design: [DEFERRED_ASSIST_QUEUE](DEFERRED_ASSIST_QUEUE.md).

- Per-book audio and translation (2026-12-05): `SentenceAudio.bookId` and
  `BookSentence.translation` (migration `20261205000000`, `book_sentences.translation`)
  stop books that share a sentence from sharing one clip/translation; the
  sentence row, analysis and SRS progress stay shared. Surfaces with no book
  context pick the earliest clip; ShadowPage and CardIssuesPage do not overlay
  the book translation. Production clips already all carry `book_id`
  (`backfill:reference-audio-book-id` is a no-op). 66 shared-sentence
  memberships still play another book's clip; `scripts/recut-per-book-audio.ts`
  re-cuts them from source (span from the book's own reference, else the gap
  between neighbouring clips; `--preview` to audition, `--apply` to write).
  Only 1 was applied; the gap-inferred cuts are unverified. Earlier differing
  translations are unrecoverable.

- Learning is sentence-led. A completed walkthrough introduces one
  `reading_in_context` card. The word/grammar drill flow, `settings.sentenceLedFlow`,
  `legacyDrillsPaused`, `sentenceFirstPlanning` and `dailyNewWordQuota` were
  removed on 2026-11-12 (code only: old study items and reviews are kept and
  still feed word strength, i+1 known words and the progress panels; pitch-accent
  cards stay, paused by default). Introduction gates
  use sentence learning events, started book membership or a sentence card.
- Assistant extras trimmed (2026-11-28, code only; rows and sync columns kept):
  meaning checks, particle questions and phrase construction are no longer
  generated or offered (book-page extras panel and bulk panels, background
  `autoMeaningChoices` worker and its setting, Analyze-page picker, Quick Import
  options). Review no longer shows the meaning question, and sequential unlock
  no longer treats a stored check as a gate (the `hasUsableCheck` input was removed 2026-11-30).
  Already-saved particle questions and construction layers still display in the
  reader/glossing. Remaining extras: walkthroughs, structure, grammar links.
  The `meaning-assist` Edge Function and the parsers are untouched, and the
  episode-preparation pack still has an optional constructions part.
- i+1 sentence order (on by default since 2026-11-15, `settings.iPlusOneOrdering`, synced across devices,
  2026-11-07): new lessons are ordered by known-word coverage instead of
  reading order (`orderByIPlusOne`, `loadIPlusOneContext`/`findExploreCandidates`).
  Known = content lemmas (default-checked `vocabularySuggestions`) of introduced
  sentences plus words whose reading/meaning card has been reviewed at least
  once; 1-2 unknown lemmas first (words that unlock the most other sentences
  leading), then all-known, with every Nth slot a harder sentence
  (`settings.iPlusOneStretchEvery`: 3, 5 default, 8 or never); untokenized
  sentences go last, never "0 unknowns". The rank is computed once over every
  book, so a good sentence in any book is offered ahead of a worse one in the
  most recently opened book (each book keeps its own order, Sentence Growth
  floating included; the planner merges books by next rank). The lesson's reason
  line names the new words ("new here: 空"). Reinforcement (2026-11-15): a ready
  sentence carrying a word the learner has met but not yet settled (seen in one
  introduced sentence, or shaky again; `partlyMetLemmas`) is offered ahead of
  other ready sentences, so a new word comes back soon; the unlock value orders
  within each group. Episode momentum (2026-11-08):
  sentences from an episode (book + chapter) with many already-started
  sentences are favoured, up to +50% on the unlock value at 10 started
  (`episodeMomentumBoost`) and as a tie-break in the ready and stretch tiers, so
  a clearly more useful word still wins. Order only (a permutation: nothing
  gated or dropped); off in sequential study mode. The unlock-value ranking
  down-weights interjections/fillers and discourse markers (x0.2), grammar-bound
  verbs (しれる, いける, ござる, なさる and について's つく, x0.3; `diagnose:grammar-bound-lemmas` audits candidates) and proper nouns (x0.5) via `lemmaWeight`, for ranking
  only: those words still count as unknown. Limits: the grammar-bound list is
  short on purpose. A lemma counts as known once two introduced sentences carry it
  (`WORD_MIN_EXPOSURES`) or it has a reviewed reading/meaning card, unless it was failed twice in the reader/Word check with the latest a failure (`strugglingWordIds`); self-ratings are
  not used (2026-11-08: pool 2,564 -> 2,287 words only, 2,069 -> 1,895 with grammar).
  Grammar (2026-11-07): an unmet curated pattern counts as one more unknown
  piece, so "1-2 new pieces" covers words plus patterns. A sentence's curated
  patterns are its AI/manual `sentence_grammar` links that resolve
  unambiguously to the vendored OpenJLPT list (`src/data/openJlptGrammar.json`,
  CC BY-SA 4.0, id/pattern/level/formation only; regenerate with
  `npm run vendor:openjlpt-grammar`); a pattern is met once at least two introduced
  sentences carry it (`knownGrammarEntries`, `GRAMMAR_MIN_EXPOSURES`) and the
  learner has not tapped it and found it shaky (weakest facet below
  `READER_KNOWN_STRENGTH`); sequencing only, never a rating. On 2026-11-08 data
  47 patterns were seen once, 25 met (1 shaky). A word-level two-sighting bar is
  measured by `diagnose:i-plus-one` but not applied (see ROADMAP). Curated patterns are also found from the sentence text
  itself (`buildGrammarDetector`, with per-entry over-match guards in `src/lib/grammarDetectionGuards.ts`, audited by `npm run diagnose:grammar-detection`; shared-text senses resolve by context when each owner has a guard, listed by `npm run diagnose:grammar-ambiguous`; eleven measured short (under 3 characters) entries are allowlisted via `diagnose:grammar-short`: each entry's fixed text, split patterns in
  order, conjugated る-verb endings, longest match wins, entries sharing text
  skipped, fixed text under 3 characters ignored), so ~65% of candidates carry
  grammar instead of ~19% via AI links. A match may not start partway through
  a verb or noun token from the sentence's morphology (かった inside 分かっ+た),
  though い-adjective tokens are exempt since they carry their own inflection
  (楽しかっ+た); sentences without morphology fall back to plain text. Level-aware pacing (`grammarLevelCosts`): an
  unmet pattern above the easiest JLPT level under 60% met costs extra, so N2
  stays out of the one-new-piece pool while N4 is unmet. Vocabulary still leads
  ranking. The "new here" line names new patterns too, and a sentence-led book
  page has a "Ready to pick up" panel (`getBookReadyToPickUp`, computed when
  opened) listing the book's next sentences within two new pieces. The Progress page has an "i+1: what's next" panel (`getIPlusOneStatus` → `summariseIPlusOne`, `src/lib/iPlusOneStatus.ts`, scored when opened): sentences with nothing new, how many the planner serves before the next new-word sentence, and the next three new-word sentences with a running count of sentences each would unlock. Measure with `npm run diagnose:i-plus-one`.
- Strict i+1 (2026-11-16, on by default with i+1 order; `settings.iPlusOneStrict`,
  synced across devices; Settings → "Strict: one new word or pattern at a time"):
  `orderByStrictIPlusOne` replays the queue as if studied in order. Every new
  sentence with nothing outside the learner's word/grammar list comes first;
  only when none is left is one new piece added (the cost-1 word or curated
  pattern that is the only new piece in the most sentences, a word met once
  first, `lemmaWeight`-scaled), and the sentences it completes are served
  before the next piece. With no single-piece sentence left, the cheapest
  sentence brings all its pieces. No stretch slots. Sentences already in
  today's session count as studied (`IPlusOneOptions.planned`), and a top-up
  no longer skips books already in the session; books are kept by their
  soonest-ranked sentence (`strictExploreBooks`). On 2026-11-16 data 482 new
  sentences use only known pieces, so lessons add nothing new until those are
  used (chosen deliberately over capping them); after that each new word is
  followed by roughly 2-30 sentences it completes. `diagnose:i-plus-one`
  prints the strict replay. Inside a run, ties go to episode momentum, then
  the membership table's row order, so same-episode runs can still appear.
  Shaky-words-first (2026-11-19): among sentences with nothing new (strict step 1, and the all-known tier of
  the non-strict order) those carrying known words whose reading strength is below the reader's known line
  (`loadWeakKnownLemmas`) are served first, shakiest first. Never jumps ahead of a
  sentence that adds a new piece.
  Context diversity (2026-11-26): a word needs `WORD_MIN_EXPOSURES` introduced sentences with different content-word
  sets (`contextSignature`) to count as known, so a line repeated across episodes (podcast intros) counts once; a
  known word with no evidence at all (met in sentences only, no vocabulary item or checks) counts as mildly weak
  (`UNCHECKED_WORD_DEFICIT` 0.3) instead of being left out. Reader word help has "More sentences with these words"
  (`loadOtherWordContexts`/`pickOtherContexts`, on tap): up to two already-introduced sentences per listed word with a
  different context, shortest first, with translations; read-only, no evidence or scheduling. The exposure term in
  `wordStrength` still counts distinct sentence ids, not contexts.
- "Fresh try" revisits: automatic ones (parked checks, spaced schedule) are capped
  at `EXPLORE_REVISITS_PER_BOOK` per book per plan, counted after sentences in
  suspended episodes are dropped and only while that book has new lessons waiting
  (2026-10-28: the cap used to eat oldest-first due sentences from suspended
  episodes, leaving open episodes with ~0 steps and a short session); ones
  requested via the review card's "Fresh try this sentence" button are exempt
  from that cap and drafted first. The glossing time budget still bounds the total. A Fresh try counts as
  done (spacing advances, a pending request clears) once its walkthrough is
  finished on a later day than the first; a "say it" attempt is optional.
  Previously only `expression_attempt` counted, so the same sentences were
  re-drafted daily and crowded out new lessons (2026-10-21).
- Shadowing "Try again: Tomorrow / 5 days / 2 weeks" (2026-10-31): a button row
  on shadowing session-step rows and the Shadow page. It stores
  `settings.shadowSnoozes[sentenceId]` (end of the snooze, synced in the settings
  payload like `shadowRequests`), which `findShadowCandidates` skips, and skips the sentence's
  open session step. A later Sound flag clears the snooze. Shadowing is not an
  FSRS card (the review-card attempt of 2026-10-30 was reverted the same day).
- Shadow pane modes (2026-11-19): the pane has a "Full sentence / Phrase / Chunk chain"
  switch; each mode owns its loop range and controls (suggestion, Fine-tune and the
  Not yet/Close/Got it rating are Phrase only; `ChunkChainPanel` is Chain only and
  auto-starts). Opens on Phrase from a tapped word or while sentence shadowing is paused,
  on Chain from a daily-plan chain step, else Full sentence. Switching clears the range.
  Chain shows nothing when the clip has no plan (needs a cached alignment).
- Chunk chain shadowing (2026-11-08, merged to main):
  the Shadow pane offers "Chunk chain" when the cached alignment plans 3+ duration-sized
  rungs from the Ear Tiles chunks (`src/lib/chunkChain.ts`; per-cut alignment trust, so
  ~14% of clips today, limited by the 62% with no stored alignment). Shadow the last
  phrase, then the last two, up to the whole sentence; the first rung is Next-only, later
  rungs are self-rated (Got it climbs, Close repeats once, Not yet drops). "Adjust steps"
  moves the dividers (snapped to aligned word starts); ~25% of runs open with a skippable
  cold whole-sentence try. Rung and cold ratings are `phrase_shadow` events keyed
  `chain-rung:<n>` / `chain-cold:0` (no word credit, no FSRS, no Review); one ordinary
  `phrase_shadow` Got it over the highest Got-it rung credits its words once.
  `npm run diagnose:chunk-chain-outcomes` compares cold vs chain-end ratings. Plan:
  ROADMAP "Phrase shadowing".
  2026-11-16: while sentence shadowing is paused, a daily-plan shadowing step whose
  clip plans a chain is drafted as "Chunk chain: <sentence>" and the reader's docked
  Shadowing tool starts the chain on open (`chunkChainPlannedForSentence`,
  `ShadowWorkspace` `fromSessionStep`, `ChunkChainPanel` `autoStart`, once per clip;
  Stop chain falls back to the single phrase). Other phrase steps are unchanged.
  2026-11-22: a chain step is costed `MODE_ACTIVITY_ESTIMATE_MINUTES.chunkChain` (7 min)
  instead of the whole-sentence 3.5, in both the step drafts and the shadowing bucket
  ceiling (chains were running well past their estimate). Marked words: in a chain step
  the learner can mark a content word as hard ("Stuck on a word?"; `ChunkChainPanel`,
  `src/lib/markedWords.ts`). A mark is a `phrase_shadow` event keyed `marked-word:<surface>`
  (`needed_help` = marked, `got_it` = unmarked; no table or sync change, no word credit,
  not a pronunciation attempt). `findShadowCandidates` ranks sentences containing an
  active marked word ahead of the weak-word/fewest-attempts order (after requested and
  shadowed-today; a sentence in the phrase cooldown falls back) and
  `suggestPhraseShadow` picks the marked word before the weakest word. A mark retires
  after Got it phrase/chain passes over the surface on two different days (any sentence);
  marking again restarts the count. Scheduling only: nothing grades FSRS. Not
  browser-verified; covered by `tests/markedWords.test.ts`, `phraseShadow.test.ts`,
  `chunkChainPanel.test.tsx`, `sessionPlanner.test.ts`.
- Phrase shadowing (2026-11-03, trial): after marking a span narrower than the clip on
  the Shadow pane, "How did this phrase go?" offers Not yet / Close / Got it, logged
  as a `phrase_shadow` `sentence_learning_events` row (`rangeStartMs`/`rangeEndMs`,
  `target.label` = aligned phrase text, `target.key` = `phrase-shadow:<word ids>`).
  Evidence only: no Review or FSRS, not a whole-sentence attempt, and the planner
  does not read it yet. `buildWordEvidence` credits the words inside the phrase as
  reading recognition (Got it success, Not yet failure, Close nothing). Settings →
  "Pause sentence shadowing in the daily plan" (`sentenceShadowingPaused`, default off)
  empties the planner's shadow candidates; the Shadow page and reader tool are
  unchanged. Graduation (2026-12-26): a sentence whose chain finished on Got it in two
  separate chain visits (`chainMasteredSentenceIds`) gets a plain whole-sentence step again
  even while paused, and the Shadow page opens it in Full sentence mode, where Analyze
  includes the "Sound quality (rough)" checks. The Supabase migration `20261103000000_phrase_shadow_events.sql` adds the
  action, the `close` outcome and the span columns; `npm run test:pg` covers it locally,
  and it is applied to production (checked read-only 2026-11-08: the span columns exist and
  36 `phrase_shadow` rows have synced). Follow-up plan under ROADMAP
  "Phrase shadowing". 2026-11-04: the span can come from the Loop window sliders as well
  as Mark start/end, the rating row sits under the sliders and prints the span's aligned
  words, and the pane offers "Suggested phrase … Use this phrase": the sentence's
  weakest-reading word (`orderLinksByWeakness`) with its following particle, widened to
  1–3 s (`suggestPhraseShadow`, needs a current reference alignment). One tap sets both
  the loop window and the target. The planner's "Shadow a phrase: …" steps (drafted while
  sentence shadowing is paused) are named after that phrase when the clip is aligned, and
  in the reader "I didn't" on a tapped word's Reading offers "Shadow this phrase" (opens
  the docked tool on that word). Covered by `e2e/phrase-shadow.spec.ts` (Chromium and
  emulated WebKit passed locally in the Playwright container, synthetic data) plus
  jsdom tests; the hands-on checklist is in `MANUAL_TEST_LOG.md` (P1–P8, none verified yet).
  2026-11-05: the loop sliders were too coarse for a short phrase inside a long clip, so while
  sentence shadowing is paused the estimated phrase is preset on open, and "Fine-tune phrase" (not persisted; only Adjust clip saves; the live pitch chart now covers the lead-in and pause)
  opens the zoomed edge editor (the "Adjust clip" one) on that span. Its Save changes the loop
  window and rated span only, not the audio. The editor's decode and Save path is not covered by
  jsdom (no audio decoding there), so it needs the hands-on pass.
- Review "Trouble with" chips (Reading, Meaning, Kanji, Sound; prototype,
  2026-10-20): optional, tapped before rating, never choosing the FSRS rating
  or crediting cards. Reading/Meaning/Kanji queue a Fresh try (walked-through
  sentences only; otherwise nothing is queued, the sentence is still a first
  lesson); Sound puts the sentence first in shadow candidates until a shadowing
  attempt, phrase pass or chunk chain is saved after the flag (`settings.shadowRequests`;
  phrase/chain passes log events, not attempts, and used to leave the flag pending forever). Tag use is logged
  in the append-only `reviewTroubleLogs` table, synced as `review_trouble_logs`
  (migration `20261112000000`; not in backups), so tags follow the learner
  between devices. The `/progress` "Review trouble tags" panel
  summarises that log: tag counts, share of misses tagged, follow-ups done, and
  the next review's good/easy split with vs without the follow-up first (counts
  only, uncontrolled). The soft gate (surface remediation shortly after
  the review) and word-level tags are not built; remediation just leads the next plan.
- Daily audio top-up (`settings.dailyNewAudioCardQuota`, default 3, 2026-10-21):
  Review opens by seeding the first `ear_tiles` card (with the sentence's other
  pending audio cards) for up to that many sentences per day, even while cards
  are due. Lazy seeding only runs on an empty queue, which never happened, so
  no `ear_tiles` (and hence no dictation) card had been created. Counted from
  the database; 0 turns it off. The same floor applies to the first
  `reading_in_context` card of introduced sentences
  (`settings.dailyNewSentenceCardQuota`, default 5): none had been created after
  2026-10-18 for the same reason.
- Planner steps for the reader tools (2026-11-04): up to 3 two-minute `Ear tiles:` / `Dictation:`
  steps in the `review` bucket after the Read checks (`findListeningToolCandidates`,
  `src/lib/listeningTools.ts`; routes `/books/:bookId/tiles|dictate/:sentenceId`, step field
  `readerTool`). A sentence qualifies when it is introduced, in an active book, has native audio and
  splits into enough phrases; it starts with Dictation (2026-11-08; Ear tiles used to come first),
  falls back to Ear tiles after a Dictation slip or when the sentence is too long for Dictation, waits 7 days after a clean pass and 1 day after a slip, and comes first when its last Read
  check needed help. Sentences already drafted a Fresh try that day are skipped. With
  `sentenceShadowingPaused` on, the planner's shadow candidates are drafted as `Shadow a phrase:`
  steps (`phrase: true`, same `/speak/` route) instead of being dropped. The old audio cards still
  appear in Review unless `sentenceCardsPaused` is on, so both can ask for the same sentence.
- Audio reviews offer `ear_tiles`, then `dictation_tile:N` after Ear Tiles has
  two reviews and is out of learning/relearning. Whole-sentence dictation is
  retired. Typed-match feedback never chooses the FSRS rating.
  Ear Tiles accepts up to nine tiles and merges splits of ten to twelve tiles
  down to nine by joining the shortest neighbours, retaining inner punctuation.
  Single-tile dictation keeps the raw split and its nine-tile limit. A sentence
  now seeds only one new dictation tile (the first whose phrase no other
  sentence already dictates). The older multi-tile sentences were trimmed to
  the most-reviewed card each on 2026-11-01 (`npm run retire:extra-dictation-tiles`:
  38 of 48 soft-deleted, reviews untouched; applied to the production database,
  reversible by clearing `deleted_at`).
- Planned shadowing works like Learn (2026-12-04, `lib/shadowSchedule.ts`): a sentence is new until
  shadowed (recording, phrase pass or chunk chain; marking a word does not count), then leaves the
  pool until a spaced revisit is due (3, 7, 14, 30 days). A sound flag or an active marked word still
  brings it back; new sentences sort before revisits. With nothing new or due the planner drafts no
  shadowing steps and the minutes go to other buckets.
- The shadowing tool's sentence follows the reader's text mode (2026-12-04, `lib/readerTextMode.ts`,
  `ShadowSentenceText`): furigana on new words / plain / furigana / reading-only, changing live with
  the reader's rail button; the phrase highlight is kept and plain text is the fallback when the
  inline reading doesn't line up.
- Shadowing candidates are ordered by walked-through sentences first (2026-12-01, so
  zero-attempt standalone imports like Slow Japanese no longer crowd out the books being
  walked), then weak vocabulary after explicit sound flags,
  ahead of fewest attempts (`getWeakWordSentenceSignal`, selection only, local
  history; the stale missed-cloze boost was removed 2026-11-16). Sentence-first planning also revisits
  walked-through sentences (3+ days since last walked) for weak words, and
  `reading_in_context` asks for the typed reading of the sentence's weakest word
  from its second review (answers feed the model; the rating stays explicit).
  Word check steps (max 2 per plan, 1 minute, `review` bucket, `/books/:bookId/check/:sentenceId`)
  have their own candidate list since 2026-11-11 (`findWordCheckCandidates`,
  `src/lib/wordCheckSteps.ts`) instead of riding beside a weak-word Fresh try: walked-through
  sentences in active books, walked at least a day ago, whose weakest-meaning content word is
  not yet solid; 7 days after a "got it" on the sentence, 2 after "needed help"; a sentence
  whose last Read check needed help comes first. The word is picked from the sentence's
  morphology, not only its vocabulary links (a read-only production check found links on 35 of
  202 walked sentences, against a checkable word on at least 192 of 200 by morphology), and a
  word with no vocabulary item gets one (no link, no card) when the learner answers. One tool
  per sentence per plan: a sentence drafted a Fresh try gets no check, and one given a Word
  check gets no Read check or Ear tiles/Dictation step that day. Reader Dictation now blanks
  the phrase holding the sentence's weakest-meaning word first. Jsdom tests and the Chromium
  `reader-tools` spec pass; not yet used on a phone. Grammar checks have their own candidates since 2026-11-20 (below).
  Moved Word checks (2026-11-15): a walked sentence can answer for a word it holds (the
  "masked signal" in ROADMAP), so a due check on a sentence that is not "struggling" moves to
  an unstudied sentence in an active book holding the same word, the one with the fewest other
  not-solid words (`pickTransferSentence`), and asks about that word
  (`/books/:bookId/check/:sentenceId/:word`, `wordCheckWord` on the step). When the planner
  drafts that sentence as a new lesson the check falls back to the walked sentence. A meaning
  check on the word anywhere now spaces every sentence whose weakest word it is. Evidence only,
  self-judged as before. Jsdom tests only; not yet used in a browser or on a phone. A read-only
  production check (2026-11-16, `npm run diagnose:word-check-transfer`, 4 books in rotation)
  found 371 of 430 distinct checkable words in walked sentences (86%) also in an unstudied
  sentence (median 14 each), and 222 of 224 walked sentences with at least one such word, so
  most checks will move. It does not rebuild the strength model's weakest-word pick.
  Grammar (2026-11-08): the same revisits also cover weak grammar patterns
  (`getWeakGrammarSentenceSignal`, from the reader's grammar taps; a pattern is
  weak by its weakest tapped facet, untapped is unseen not weak). Weak words
  fill the revisit room first; the reason reads "Has grammar that hasn't
  stuck: …". Each such revisit also drafts a Grammar check step (max 1 per plan,
  `grammarCheck`, `/books/:bookId/grammar-check/:sentenceId`) that opens the
  reader's `GrammarCheckPanel`: it names the pattern's text, hides what it is
  and does, then you judge your recall (evidence on the `use` facet only).
  The pattern asked about is the weakest tapped one, else an unchecked one
  (`pickGrammarCheckPatternId`). An optional typed answer before the reveal is shown
  back after it (not stored or graded). After "Needed help" (2026-11-16) the panel shows one more
  sentence from the learner's books with the same pattern, highlighted, with its translation and
  note (`getGrammarCheckExample` / `pickAnotherExample`: never the checked sentence or a copy of its
  text, an introduced sentence first, then the shortest); teaching only, it logs and credits nothing,
  and it waits until the call is given. /progress "Grammar strength" shows pattern
  counts by level and the weakest ones (`getGrammarStrengthReport`). Counts as a
  grammar step in the session.
  Standalone Grammar checks (2026-11-20): a walked sentence (a day or more ago, active book) with a
  linked pattern that is unchecked or below the known line gets a 1-minute Grammar check in the
  review bucket after the Word checks, with no earlier taps needed
  (`findGrammarCheckCandidates` → `dueGrammarChecks` in `src/lib/grammarCheckSteps.ts`). Shaky
  patterns rank first, then unchecked; spacing is per pattern from the last Grammar check on it
  (7 days after "got it", 2 otherwise); a pattern is offered once per pass. One Grammar check per
  plan: none here when a weak-grammar revisit already drafted one. Same panel and evidence as
  before (`use` facet, no rating).
  Missing evidence is shown in the reader (2026-11-08): on the focused sentence
  each tappable word and grammar pattern has an evidence level
  (`getReaderEvidenceLevels`: `unchecked` = never tapped/reviewed/walked, `shaky`
  = strength below 0.6, `solid`). Unchecked ones get a thicker amber underline,
  shaky a muted one, solid words keep the plain underline, solid grammar patterns
  get a green solid one, and a line under the
  sentence names the unchecked ones. A tap makes an unchecked item shaky at
  once; the next load decides the real level. Display only, grades nothing.
  Words start from a JMdict frequency-band prior (fetched on demand from
  `public/wordFrequency.json`; none offline). Meaning has no recall evidence
  yet; see AI_OVERVIEW for the model.
- Reader, Analyze, review and Shadow support chapter layouts. The reader has
  per-sentence play/loop, new-word furigana (a word counts as known from card
  proficiency or reading strength of at least 0.6, so furigana and word help fade
  as a word strengthens), optional phrase/construction explanations, and
  in-place Dictation (blanked phrase), Ear Tiles (slots in the sentence line) and Word check (self-judged meaning) tools
  that log lesson evidence and feed the word-strength model's meaning facet.
  The two new tools have component tests and a Chromium browser spec
  (`e2e/reader-tools.spec.ts`, 390px and 1280px: no horizontal overflow, rail
  reachable, events persisted, no review or study item created); WebKit is not
  covered (its test contexts refuse the audio Blob; a later change runs the spec in WebKit through a
  disk-backed profile). Word check hides the word
  help and translation while it is open so they do not answer it.
- **Tap-a-word feedback (2026-11-01).** On the selected sentence each content word in the
  sentence line is itself a button (plain, new-word-furigana and furigana text modes; in a
  walkthrough the highlighted sentence and the "Words in this sentence" list items are buttons too). Tapping one asks separately
  about its reading and meaning ("I knew it" / "I didn't"), then shows both; the panel sits under
  the line, or under the walkthrough while one is open, and works during shadowing because the
  line stays above the docked panel. It logs `target_practice` events (`vocab-read:<id>` for
  reading, `vocab:<id>` for meaning, `assessmentSource: 'self'`): `target_masked` when that facet
  was hidden at the time (plain text / known word / no word help) counts as recall,
  `explanation_hidden` when it was showing counts as recognition. Evidence only: no `Review`, no
  study item, no FSRS. Taps are ignored (and the panel hidden) while Word check, Ear tiles,
  Dictation or an unrevealed Read check is open. The study tools sit in a sticky side rail at
  every width.
- **Close alternatives (2026-11-30).** After the learner reveals a tapped word's reading and
  meaning, `WordAlternativesRow` (in `ReaderTools.tsx`) lists the other members of its contrast
  group (e.g. えっ / あれ / おや / あら for surprise) with a one-line difference each and the
  group's contrast note, labelled "AI-drafted". The groups are a bundled asset
  (`src/data/wordAlternatives.json`, ~25 groups of interjections, adverbs and discourse
  particles) looked up by expression/surface in `src/lib/wordAlternatives.ts`; a word can be in
  two groups. Display only: no new tap, no events, no FSRS, not synced. Words outside the
  groups show nothing. Extend by editing the JSON (tests check its shape).
- **Tap-a-pattern feedback (2026-11-01).** Grammar patterns linked to a sentence (book assistant
  or hand tagged, `sentenceGrammar` with its text position) are tappable in the selected sentence
  line and the walkthrough's highlighted sentence (dashed accent underline; text a tappable word
  claims stays a word tap). The panel asks "Spotting it" and "What it does" ("I knew it" / "I
  didn't"), then names the pattern and its meaning here. Events are `target_practice`, target
  kind `grammar`, keys `grammar-spot:<id>` / `grammar-use:<id>`, `target_masked` (the pattern is
  not explained on screen when they judge), self-assessed; `buildGrammarEvidence` /
  `grammarStrength` (`src/lib/grammarEvidence.ts`) reuse the word-strength weights. Evidence only,
  not yet read by the planner or Home (next step).
  Once the pattern is shown (2026-11-24) the panel also gives its template and a "Why it works"
  block (the pattern's `structuralNotes` + `explanation`); a pattern with neither offers "Explain
  why it works", an AI draft (`explainGrammarPattern`) saved to the pattern only on "Save to this
  pattern". "See it in other sentences" lists up to three other sentences with the pattern, studied
  ones first then simplest, highlighted and translated (`getGrammarExamples`). Teaching only: none
  of it logs events or credits anything.
- **Read checks and docked shadowing (2026-11-01).** The reader's 📖 Read check shows the
  sentence plain, reveals help and meaning on request, and logs the learner's own call as a
  `gist_check` event (no `Review`, no FSRS). `sentencesDueForReadCheck` (`src/lib/readCheck.ts`)
  spaces them from the sentence's evidence: 1, 2, 4, 8, 16, 32, 64 days per consecutive got-it day,
  reset by "needed help", measured from the last walkthrough, gist check or say-it attempt. The
  planner drafts up to 8 one-minute "Read check:" steps in the `review` bucket
  (`/books/:bookId/recall/:sentenceId`), most urgent first, with the waiting count in the first
  reason; a sentence drafted a Fresh try the same day is skipped. Settings → "Pause sentence review
  cards" (`sentenceCardsPaused`, default off, reversible, nothing deleted) withholds the
  reading/listening/Ear Tiles/dictation cards from Review and from the planner's batches.
  "Needed help" on a Read check now offers one follow-up on that sentence (2026-11-04,
  `chooseFollowUp` in `src/lib/followUpOffer.ts`): Word check when the sentence has a content word
  not yet known by strength, otherwise Dictation, Ear tiles (2026-11-08: Dictation first) or Shadowing, whichever can open. About
  40% of offers are drawn at random among the available tools as a baseline for comparing
  activities. Since 2026-11-15 "Needed help" first asks "What was hard?" (Reading a word / A word's
  meaning / Hearing it, the last only with audio / How the grammar fits, only when the sentence has a
  grammar pattern the reader can show, 2026-11-16 / Not sure; `chooseFollowUpForCause`). A named
  cause gets its matching tool with no random draw, logged as source `learner`
  (`followup:<tool>:learner`): Reading → a typed Reading check on the sentence's weakest-read
  kanji word when no miss is recorded (`getReadingCheckTarget(…, { orWeakest: true })`; a word
  with no vocabulary item gets one when answered), Meaning → Word check, Hearing → Dictation,
  else Ear tiles, Grammar → the Grammar check on that sentence under the Read check's visit (like the
  Reading check, never in the rule or random pool). "Not sure", or a cause nothing can answer, keeps
  the rule and random draw. The grammar cause has jsdom tests only; the browser spec covers the
  Grammar check's example.
  The offer is now logged after this choice, so closing at the question logs no offer. Jsdom
  tests and the Chromium `reader-tools` spec (390px, 1280px) pass; not yet used on a phone. An unrevealed Read check on a walked sentence also shows "I haven't walked this"
  (2026-11-08): it logs a synced `walkthrough_reset` event (migration `20261108000000`), and
  `withoutResetWalkthroughs` then ignores that sentence's earlier `walkthrough_completed` events
  wherever walked status is read (progress line, Read check pool, `requestFreshTry`). History is
  kept; the sentence's card is removed too (so it is no longer "introduced" via the card) only while
  it is untouched: new, no reps, no reviews.
  Each offer logs a synced `follow_up_offer` event (`followup:<tool>:<rule|random>`,
  migration `20261104000000`) under the Read check's visit; the follow-up tool shares that
  `visitId`, so "taken" is inferred from its own events. Nothing reads these yet: the after-effect
  comparison panel and grammar/pronunciation outcome evidence are still to build
  (ROADMAP, "Follow-up offers and activity effectiveness"). Listening outcomes are readable
  per sentence (`src/lib/listeningEvidence.ts`): reader Dictation results, review-card ratings on
  `ear_tiles`/`dictation_tile:N`/`listening`, and reader Ear tiles rounds, which now log a
  `target_practice` event (`eartiles:<sentenceId>`) graded by slips (0 = got it, 1–2 = close, more =
  needed help; observed, so no `assessmentSource`, and never a rating). `/progress` → "After a follow-up offer" (`src/lib/followUpEffect.ts`, `getFollowUpEffect`) groups offers by tool and rule-vs-random and shows how many were opened, the next Read check's got-it count (14-day window) and the next listening result, the next Word check on the sentence and the next self-rated shadow (7 days, a later occasion). The reader's docked Shadowing now asks "How did your pronunciation go?" (Good / Not good, `target_practice` key `shadow:<sentenceId>`, `src/lib/pronunciationOutcome.ts`; phrase shadows count too). Compare tools on the random rows only; Shadowing counts as opened once the sentence or a phrase is rated from the reader (phrase ratings log under the Read check's visit); the next-shadow figure shows good / close / not good.
  🎙 Shadowing opens `ShadowWorkspace` (`embedded`) under the sentence, and shadowing planner steps
  now open `/books/:bookId/speak/:sentenceId` in the reader; the standalone `/shadow/:sentenceId`
  page is unchanged. Episode preparation accepts the main JSON and
  structure lines together. Source-matched extras live in `sentence_extras`, with a read-only
  overlay for older inline book data.
- The walkthrough's pre-check (progressive glossing / structure checks) was removed 2026-11-21; ungraded clause questions are available. Source
  matching invalidates stale questions and review notes. Reactions now sync via
  `clause_question_feedback`; old local reactions are imported once. Use
  `questions:coverage` for a fresh active-book inventory rather than historical
  counts. Independent reference review is still required before auto-grading.
- Mining imports are tracked in the synced `mining_imports` table (migration
  `20261026000000`, one row per episode keyed by canonical source id; last write
  wins). Quick import and YouTube mine write it at job start (feed, target book,
  episode date), on ready/failed, and on commit, and read it back when a job is
  resumed, so a reloaded page still commits a podcast episode into its series
  instead of a standalone book. Committed rows also feed the picker's
  "Imported" mark. The migration is applied in production (checked read-only
  2026-11-08: the table exists and has 25 synced rows). Known gaps: the NHK Easy
  page and the box-side job store are not tracked, a committed row keeps the
  "Imported" mark after the book is deleted on purpose, and a re-import of an
  already committed episode is allowed, not blocked.
- The short `/play` games (including Remix and Sentence Growth), planner game
  breaks and the Progress "Games" panel were removed 2026-11-16 (unused). The
  stored game rounds were dropped 2026-11-30 (`game_rounds` table, Dexie store).
- Shadowing includes native pitch preparation, phone-aligned mora targets,
  playback highlighting, pause-group rehearsal and cancellable listen–repeat.
  Attempt comparison uses measured contours; older attempts can have pitch
  snapshots backfilled. These features are on main; branch-only notes were stale.
- Book/chapter suspension, sentence-stage progress (grey = not started, purple =
  awaiting first review: has cards but none reviewed yet), chapter-level conflict
  choices and repeat-edit sync race fixes are implemented. Extras save/recovery
  retains failed or unverified server results. Source audio has a best-effort
  private Storage backup/restore path when the backend is configured.
- Sync lost-enqueue hardening (2026-11-11): the multi-row local writes
  (`commitImport`, `applyResegmentation`, `mergeAdjacentSentences`,
  `deleteSentencesCascade`, `deleteBookCascade`) now queue their sync rows inside the
  same Dexie transaction (`trackLocalMutationsInTransaction`), so an iOS suspend
  can't strand a committed write with no queue row. A push whose child row fails
  `sentence_id_fkey` re-queues the missing local sentence or drops only that
  child's queue row, and a once-per-session sweep queues never-acknowledged local
  books/sentences. Still post-commit (`notifySync`): the ~90 single-row writes,
  which have a much smaller window; the sweep covers parents but not children.
- Fresh-device sync (2026-11-13): the cloud `sync_events` log is append-only
  (~148k events for ~35k live rows), so replaying it from 0 took ~1,100+ pages
  (15+ min). A device with cursor 0, no queue/record-meta/conflicts and no local
  books or sentences now bootstraps via `replaceLocalWithCloud` (table snapshot;
  the cursor is read before the snapshot so mid-snapshot events replay). Incremental
  pull pages are 500 events instead of 100. Server-side event compaction is not done.
  Reference-audio sync now defaults to on for new devices (`syncReferenceAudio`);
  existing devices keep their stored choice. The bootstrap hydrates audio blobs in the
  background rather than holding the sync cycle open.
- Settings study values follow the learner (2026-11-17): `settings` is a synced
  entity — a per-owner single Postgres row (migration `20261117000000_settings_sync.sql`,
  composite key `(owner_id, id)`, owner-only RLS, never deleted) whose `data`
  jsonb carries only `SYNCED_SETTINGS_KEYS` (`src/lib/settingsSync.ts`): study
  toggles (sequential, i+1 incl. strict, the three pause flags, auto meaning
  choices), planner numbers (budget, allocation, quotas, graduation, new-card
  cap), reading defaults (text-display mode, hide-English/show-readings
  initially, import destination) and settings-embedded learning data
  (`sequentialUnlockOverrides`, fresh-try/shadow requests, snoozes, recent feed
  URLs). Last-write-wins like `planner_sessions`; pull merges, so per-device
  fields (theme, TTS, quiet mode, last-opened book, shadowing note) are never
  overwritten. `updateSettings` (moved to `src/db/repo/settingsWrites.ts`)
  enqueues only when the synced slice changes, ignoring its `updatedAt` stamp
  so per-device toggles produce no traffic. Validated locally: unit tests
  (`src/sync/settingsSync.test.ts`) and real-Postgres RLS
  (`tests/pgIntegration/syncPush.pg.test.ts`); the migration is NOT deployed
  (verify with `npm run check:migrations-applied` after deploying). Backup
  restore still writes the row directly and does not enqueue — restored
  settings reach the cloud on the next study-value change.
- **/progress follows the sentence-led flow (2026-12-14).** Added a Write check
  panel (`writeCheckReport.ts`: learner ratings, unaided attempts, start rungs,
  piece drills, variations, judge disagreements, planned steps; derived, no
  grading). Step usefulness now splits Fresh try / Read / Write / Word / Grammar
  check and reader tools out of "Sentence lesson" (`stepUsefulnessKind`). Removed
  the card-era panels (Vocabulary, Grammar, Words learned, New-card backlog,
  Skill coverage, Sentence mastery, Self-rating check, Leech list, What to work
  on, Blind spots); their lib/repo builders remain unused except the mastery arcs
  on the sentence deep-dive page. The card Retention, Reviews per week and FSRS confidence panels were removed too (cards
  are no longer part of learning). Checked with unit/jsdom tests only; not browser-verified.

## Test and maintenance review

See [TESTING.md](TESTING.md) for reproducible commands, measured coverage,
verification results and remaining gaps, and [PERFORMANCE.md](PERFORMANCE.md)
for the performance harness. CI runs the full offline backend and browser
suites; real-Postgres checks also run on relevant pull requests.

- **Performance budgets:** the browser baseline uses small and large synthetic
  libraries, and Postgres usage tests enforce request/body-byte ceilings for sync,
  audio and a study-library restore (2,804 rows: 63 requests, 2.3 MB). Timings
  remain report-only; they need repeated comparable CI runs before limits are set.
  The [Supabase budget report](SUPABASE_BUDGET.md) is snapshot-based: the one manual
  snapshot (2026-10-19, Free plan) was within allowance with average storage rising
  toward 1 GB, and automatic retrieval is unimplemented.
- **Reference audio storage:** live clips moved to Cloudflare R2 on 2026-10-21 and
  the old Supabase copies were deleted, so R2 is the only copy of the clips (no
  backup yet). Open items (usage monitor, budget alert, scripts still writing to
  Supabase, second-account and limit checks) are in
  [CLOUDFLARE_R2_PLAN.md](CLOUDFLARE_R2_PLAN.md).
- **Fresh-device restore:** applying each pulled page's entity group in one
  transaction (2026-11-11) cut a 36,020-row restore in Chromium from 56 min to 142 s
  (localhost, no CPU throttling, emulated WebKit for the 125 s case); a regression
  test guards the live-query re-run count. Follow-ups are in the roadmap
  ("Fresh-device restore follow-ups").
- **Review history reads:** Review reads meaning-choice and missed-reading history
  for the active card only, through existing indexes ([measured
  follow-up](PERFORMANCE_REVIEW_FOLLOWUP.md)).
- **Audio clips in their own IndexedDB database (2026-12-13):** `sentenceAudio` (~880 MB of
  blobs) moved out of the main database into `<db>-audio` so clip reads/writes/scans no longer
  share a transaction queue with ordinary reads. On first launch `main.tsx` runs
  `migrateLegacySentenceAudio` (60-row chunks, written to the new database before being deleted
  from the old, resumable) behind an "Optimising audio storage…" message. Transactions that
  used to include clips now do the audio step before/after commit (`audioClipIdsBySentence` /
  `deleteAudioClips` in `repository.ts`; sync pulls apply `reference_audio` rows outside the
  slice transaction). Planner cache invalidation maps `<db>-audio/sentenceAudio` mutations to the
  main database's `sentenceAudio`.
- **Audio hydrate scan gated (2026-12-13):** later iPhone reports showed the end-of-cycle
  "Hydrate scan: 0 missing" reading every `sentenceAudio` blob (~880 MB) for 9–37 s, and
  the same small tables (1–4k rows) reading in 0.5–26 s while it ran, though they take
  ~100 ms uncontended. Cycle-end hydration now runs only after a pull stored new
  metadata-only clip rows (`markAudioHydrationPending`, persisted in localStorage) or
  once a day; Settings/resync still always scan.
- **Audio hydrate by noted id (2026-12-19):** further iPhone reports: the whole-table scan
  still ran daily and the sync cycle's writes queued the Reader's clip reads. Now the pull
  notes each blob-less clip id it stores (`noteAudioStub`, localStorage, capped at 500, then
  a full scan is flagged) and cycle-end hydrate downloads just those by id; the full scan is
  a weekly safety net and reads blobs in 25-row chunks that yield between requests
  (`filterLocalAudioInChunks`, also used by the audio push path). The Reader holds new
  sync cycles while it loads its clips (`holdSyncForForegroundRead`, `SyncProvider` waits
  up to 8 s). A stub created by a path that doesn't call `noteAudioStub` is found within a week.
- **Reader strength shading waits for sync (2026-12-13):** iPhone slow-page reports showed
  the five-table `wordStrengths` scan taking 24 s during a sync pull and stalling the
  Reader's own reads (`sentences` 17 s for 21 rows). The scan now waits for sync to go
  idle (`whenSyncIdle`, capped at 20 s). `/issues` stuck on "Loading…" for 72 s+ was the
  open slow-page reports' multi-hundred-KB diagnostics snapshots sitting in the DOM inside
  closed `<details>`; they now render only when opened. None of those four reports carried
  the `storage` snapshot, because it was published only after every probe finished, which a
  backed-up IndexedDB never allowed. It now publishes piece by piece (`state`), with per-table
  count timings, `persisted`, and a once-per-session timed read of the strength-scan tables
  (`tableReadMs`, flagged `syncRunning`). Follow-up options are on the ROADMAP ("IndexedDB
  slowness on iPhone").
- **Reader clip load, focused sentence first (2026-12-13):** the player took ~1 minute to
  appear on a Word check. The focused/lesson sentence's clip now loads in its own read
  before the 6-clip batches, a read finished after the clip list changed mid-sync is kept
  instead of discarded and restarted (only a clip rewritten in place is dropped), and the
  sentence shows "Loading audio…" until the clip arrives. Not yet confirmed on the phone;
  the underlying IndexedDB queueing behind sync remains open.
- **Slow-page reports:** a page that stays on "Loading…" for 8 s or hits the 60 s
  give-up files the same sync-issue page report as the banner's "Report slow page"
  button (`src/lib/autoSlowReport.ts`), at most once per path per hour and 12 a day (loosened 2026-12-13 from 15 s, 6 h and 5, which let most iPhone slowness go unreported),
  and not while the app is backgrounded. Clip audio still loading after 20 s is
  reported via `watchSlowOperation` (`src/lib/slowOperation.ts`). Book detail records
  per-read step timings in the report's `stepRuns`. On 2026-11-29 `introducedCount`
  was the largest read (10-11 s on a 4272-sentence book), so
  `countIntroducedBookSentences` now reads sentence-card subject ids from the
  `[subjectType+subjectId+activityType]` index. Still open: 60 s+ loads (iPhone and
  Mac Safari, sync idle) are not fully explained (measured steps total ~20 s; the
  learning-events read, `count.events`, is the remaining suspect), and `/issues`
  showing "Loading…" for 247 s+ while sync runs points at IndexedDB queueing behind
  sync writes, with no fix yet.

## Open limitations and follow-ups

- **Planner slow behind a sync backlog (2026-12-12):** applying the v3 production-prep
  replacements wrote ~3,500 `sentence_extras` rewrites; on the phone 1,423 were queued at
  once and the push (3 round trips per existing row) plus every planner IndexedDB read
  crawled for minutes. `applyReadyRequests` now writes in 100-sentence slices and holds
  the next slice while more than 150 mutations are queued (waiting at most 2 minutes per
  run), and Home's "Adding…" button shows "sync busy: N left" during a large push. Not yet
  confirmed on the device; the underlying slow `anyOf` lookups (115 s in one probe) remain open.
  A later slow run started with sync already idle, so the backlog is not the whole story. A
  "+N min" / "Replan fresh" run still going after 45 s now files a `planner_timing` sync-issue
  report naming the running step and the sync state (`src/lib/plannerSlowReport.ts`), and a
  second one with the full per-step timings if it finishes; read them from /issues.

- **Slow Reader/book pages during sync (2026-12-11):** auto-reports from 2026-12-10 showed
  20-127 s loads with `reader.audio` never finishing. Two source changes, not yet confirmed
  on a device: the Reader lists clips from the `sentenceId` index (`readSentenceAudioKeys`)
  and reads the Blob rows 6 at a time, focused sentence first (`readSentenceAudioByIds`),
  dropping a cached clip when its row is rewritten in place (a repair); and `pullChanges`
  applies each 500-event page in 25-row write slices (`PULL_WRITE_SLICE`) instead of one
  all-tables transaction, which was holding IndexedDB for 25-43 s per page on the phone.
  Playback already repairs a failed clip from the cloud (`nativeAudioController`). Still
  open: `reader.data`'s `sentences` step (6 s for 89 rows) and a cold-cache
  `wordStrengths` `typedRecalls` (8.5 s), both unchanged.
- **Aligner digit expansion (2026-11-08):** `shadowing-analysis-api` now reads every
  arabic number and common counter (年 時 歳 回 人 分 本 etc., incl. irregular
  readings) to hiragana before alignment (`app/number_expansion.py`), so
  `エピソード1で` no longer yields `<unk>`; `alignerView` mirrors it
  (`numeralExpansion.ts`, shared fixture). Still `<unk>`: じゅっ- forms, 100+
  with a counter, 600, 12345. Alignments stored before this stay wrong until
  re-aligned (not yet done: `backfill-reference-alignment.ts --redo-digits`
  dry-run 2026-11-12 lists 706 recordings; applying needs the aligner up on the box); phrase shadowing's boundary snap
  (`snapRangeToWordBoundaries`, `dropLeadingParticles`) covers the gap meanwhile.
- **Duplicate book membership on push (2026-11-06):** two devices attaching the same
  sentence to the same chapter before syncing hit `book_sentences_book_chapter_sentence_uidx`
  (23505) forever and aborted the `book_sentences` push. The push now adopts the server's row
  (`adoptRemoteBookSentence`, `engine.ts`): local twin and its queued pushes dropped, server
  row kept. It covers both the insert path and the update path (a standalone episode book
  merged into its series moves the row locally while the server still has that id in the old
  book; the stale server copy is then tombstoned via a queued delete). Both are covered in
  `tests/pgIntegration/syncPush.pg.test.ts`. Settings also stopped loading every
  native-audio blob at once (iOS page kills). Series imports now queue only the membership
  rows whose position changed (a dozen out-of-order imports had queued 2000+ pushes).
- **All-kana ASR transcripts (2026-11-05):** slow learner speech (Slow Japanese) came back
  from `/transcribe-source` as hiragana (no kanji, no readings stored). The service now passes
  Whisper `hotwords` (`ANALYSIS_SOURCE_HOTWORDS`; re-injected every window, unlike
  `initial_prompt`) and re-transcribing the Episode #7 audio returned normal kanji-kana.
  `scripts/restore-kanji-sentences.ts` (dry-run by default, explicit substitutions in
  `scripts/data/restore-kanji-*.json`) fixed that episode's nine kana-only sentences in
  place: ids, cards and events kept, readings/suggestions regenerated, `sentence_grammar`
  offsets remapped, bundled clause questions updated. It refuses sentences with chunk
  analyses or vocabulary selections. `scripts/diagnose-kana-only-sentences.ts` (read-only) scanned all imports on
  2026-11-12: 7446 sentences, 141 kana-only at 14+ characters, all natural
  conversational Japanese (Slow Japanese: 18, none missing kanji on inspection), so
  no further restore was needed. The hotwords change was only tested on one episode.
- **Imports and extras (2026-10-20):** chunk/walkthrough drafts are stored per
  chapter in `sentence_extras`. New standalone shadowing imports now get a
  chapter, a quick import that cannot save its extras says so on the book page,
  merging a book into another carries its extras, and Quick import has an "Add to
  book" selector (a new chapter of any non-archived book). Standalone books
  imported earlier have no chapter and no drafts; run "Generate extras with the
  assistant" after moving them. `repair:orphaned-sentence-extras` (dry-run by
  default) repoints drafts left on a deleted book; its first production dry run
  found none.
- **Grammar links (2026-10-31, steps 1-3 of 5 built; local checks only):** book-page
  "Generate extras with the assistant" has a "Grammar links" row. For sentences
  without links it asks the box assistant which of the learner's patterns each
  uses, then saves unconfirmed `sentence_grammar` rows (`ai_suggested`, with span,
  surface form and a per-sentence note). An unreviewed assistant link is visible
  only once its sentence has been introduced (`withoutUnseenAiLinks`, using
  `getIntroducedSentenceIds`): the walkthrough finish screen has a "Patterns here"
  block (`SentencePatterns`, with a one-tap "Not this"), and the Analyze "Grammar
  noticed" panel, the pattern page and the grammar list's counts, priority and
  membership all apply the same rule, so an assistant-created pattern stays out of
  the list until it has a visible link or a card. Unreviewed assistant links are
  also skipped when picking a grammar card's context sentence and when
  auto-tracking patterns (no silent cards; matters only in the optional older
  flow). The pattern page has a "Lined up" section (2+ visible encounters with a
  span): sentences simplest first with the pattern highlighted (matches share one
  column on a wide screen; plain highlighted sentences on a phone) and
  "Forms you have met" chips that filter by matched text. The clickable "seen
  before" callback is still to build (ROADMAP). Patterns tagged
  `family = no-auto-link` are never sent to the assistant; the 2026-10-31 cleanup
  (`merge:grammar-patterns`) merged six duplicate groups and tagged 22 entries.
  `sentence_extras.grammar_checked` (migration `20261031000000`) records sentences
  already looked at, so "nothing to link" sentences are not re-sent; the client
  sends the column only when true, so push works before the migration is applied.
  `diagnose:grammar-links` is a read-only dry run on a book's walked-through
  sentences. Not yet run through the real panel or against a live box run.
- **Quick import autopilot (2026-12-08, local checks only):** an "Autopilot"
  checkbox on the Quick import idle screen starts an `/assist-runs` run with
  `autopilot: true` alongside the mining job. `scripts/assist-run.ts` then, box-side
  (`src/lib/assistAutopilot.ts`): waits for download/transcription, runs the assistant
  (default extras: targets + walkthroughs), parses the sentences and cuts every clip via
  `/jobs/{id}/clip-batch`, holding the run at `running` until the clips exist
  (`autopilot.stage` waiting/assistant/clipping/ready/failed). The phone reopens the job,
  attaches to the finished run as before, drops sentences and saves. The clip batch now
  caches clips by row content (`clip_batch.py`), so dropping sentences re-cuts nothing.
  Limits: the local Dexie commit and clip download still run on the phone (measure with
  "Last import took"); a mining-service restart does not auto-resume a run (re-open the
  job to re-POST); a failed cut falls back to the page cutting clips. Not run live; needs
  the mining service restarted. Fully server-side add-to-book is still not done.
  Follow-ups: the apply records per-step timing marks (write sentences, book + order,
  store audio, each extras step) into "Last import took"; a "Start N in background"
  button on the podcast selection starts every selected episode at once with autopilot
  forced on, and the box runs at most `MINING_MAX_CONCURRENT_JOBS` (default 1, sequential) jobs at a
  time (the rest show "Queued — waiting for a free slot…"; a job deleted while queued no
  longer takes a slot). Open finished ones from the "already in progress" list.
  Phone apply speedups (2026-12-08, measured on the phone: ~10 min → ~2.5 min for a
  large episode): chapter-scoped `reorderBookSentences` reuses the chapter's own
  position slots instead of shifting/rewriting the whole book; translation overrides
  look up this import's memberships by `[bookId+sentenceId]`; and bulk
  `notifySyncMany` queues rows in serialized 200-row transactions (per-row
  fire-and-forget tracking left a multi-minute IndexedDB backlog that stalled later steps).
- **Quick import survives a sleeping phone (2026-11-26, local checks only):** after
  the review is confirmed the box cuts every sentence clip in a background,
  resumable batch (`POST/GET /jobs/{id}/clip-batch`, `clip_batch.py`, progress in
  the job checkpoint dir); the page polls it (tolerating network drops), then
  downloads the clips with retries. Only the local Dexie commit and extras save
  still need the phone, and they are short. Speedups: indexed sentence lookups
  instead of reading the whole library, no per-sentence cloud alignment fetch or
  audio-blob read in the extras reading check, parallel reference-audio upload.
  The idle screen shows "Last import took: …" per-stage timings. Needs the mining
  service restarted to expose the new endpoints. Fully server-side add-to-book is not done.
- **Parallel assistant calls (2026-10-28, local checks only):** Quick import and
  book extras have an "Agents" 1–5 selector (default 1); the box clamps it to
  `MINING_ASSIST_MAX_CONCURRENCY` (default 3, set in the service unit). Batches
  were also shrunk (segmenting 40→20 fragments, extras 25→15 sentences,
  book extras 100→50). Not yet run live: the service needs a restart to pick up
  the new unit/cap, and the 8 GB box's memory under 2–3 concurrent CLIs is
  unmeasured.
  2026-11-12: extras now use 10-sentence calls everywhere and the assistant
  defaults to Claude Haiku 5.5 at medium effort (Claude tried before Codex in the
  unit). 2026-11-12: opencode (OpenCode Go plan) added as a third assistant backend and
  "Primary" choice, last in the unit's try-order. Both deployed to the box the same
  day (unit copied, service restarted; a live `/assist` job with `backend: "opencode"`
  returned in about 4s). A browser `opencode web` console runs as the user unit
  `opencode-web` on loopback port 4096, served on the tailnet at 8445 behind a password.
  2026-11-13: a model comparison (Haiku vs Kimi K3 / K3.1 Pro, partial GLM / Qwen) found no
  quality case for switching, so Haiku stays the default; details in
  `docs/ASSIST_MODEL_EVAL_PLAN.md`. Every assistant attempt is now logged on the box (one
   JSON line: time, job, label such as `<run>: structure sentences 1-10, attempt 1`,
   backend, model, effort, outcome, seconds) in `assist-calls.jsonl` under the jobs root
   (`MINING_ASSIST_CALL_LOG`), and the run log names the model, so a bad extra can be traced
   to the model that wrote it. Saved extras themselves are not stamped.
   2026-11-14: assistant runs gained a dedicated **recognition-fix phase** before
   segmentation (`src/lib/assistCorrection.ts`): one haiku call per chunk proposing
   substring-validated minimal JSON diffs, applied in code and kept as a timestamped
   audit trail (`state.corrections`, listed at review, folded into the truncation-check
   baseline); PART 1 no longer asks for inline mis-recognition fixes on that path.
   Fail-open — a broken fix reply leaves the chunk as transcribed and never stops the
      run. Deployed to the box and exercised live on 2026-11-14 (a 40-segment
   `smoke-asr-fix` run applied 5 logged fixes in the right global positions and the
   corrected wording flowed through into the sentence reply). Browser review-panel
   checks on phone/desktop layouts remain unverified.
 This follows a manual experiment on a real
   40-minute episode transcript where haiku and luna independently proposed a mostly
   overlapping ~13-item set of genuine kanji/name fixes that the raw ASR confidence
   scores had almost never flagged (2 of 231 segments); a fable-high pass proposed a
   few more (mostly the hard tail: names/fillers) for little marginal gain, so the
   pass stays on the default haiku backend.
   2026-11-14: word glosses no longer use the removed `vocab-assist` Edge Function; the
   Reader (focused sentence, once per page load), `VocabularyReviewPage` and the picker's
   "Suggest (AI)" button call the box assistant (`src/lib/assistGlosses.ts`), fail-open when
   it is unreachable. The book page also has a **Word glosses** panel (`BookWordGlosses`,
   `planBookGlossRun`/`applyBookGlossReplies` in `src/lib/sentenceGlossFill.ts`) that glosses
   every sentence still lacking glosses, one assistant call per sentence at the saved Agents
   concurrency. Since 2026-11-28 the panel's run is a box-side `/assist-runs` job
   (`glossSentences` mode, `src/lib/bookGlossRun.ts`, run id `book-glosses-<bookId>`), so it
   keeps going when the page closes or the app is backgrounded; the panel polls, applies
   finished replies on return, and Stop keeps the work. The in-browser `fillBookGlosses`
   still serves the post-import pass. The same pass also starts in the background after every mined/podcast/NHK import commit (`ShadowingPreviewCard`), fail-open. The `vocab-assist` function was deleted from the repo but may still be
   deployed on Supabase (`supabase functions delete vocab-assist`).


- **Production exercises:** the sentence-construction ideas (Growth, Remix and
  others) have no live implementation since the games were removed. See the
  production-bridge possibilities in the roadmap.
- **Native pitch:** timing/pitch needs perceptual review against real recordings,
  including `audio_6598874f` / `sent_519942fa`. Synthetic browser fixtures do not
  establish acoustic accuracy or physical-iPhone behavior. Speaking-rate ratio,
  contour correlation and a synchronized overlay cursor remain possible work.
- **Sentence lessons:** preserve the passage-first plan's unfinished ideas:
  accessible secondary controls, charging embedded due reviews once, scoring
  with help-level evidence, robust semantic masking and long-chapter
  virtualization. Spoken transfer/independent-expression recording and an
  expanding transfer-recheck schedule remain possible extensions; current
  spoken expression is self-reported. Promoting practised targets into durable
  word tracking needs a separate design that safely merges vocabulary links.
- **Layout:** the Analyze icon toolbar omits the clip Adjust control. The
  source-based adjuster works when a source URL exists; otherwise the Original
  layout supplies it. Shadow mark/loop toolbar controls still need a dedicated
  browser test. Persisting reader before/after counts and loop choice remains
  optional work.
- **Data integrity:** the 2026-10-17 integrity check was clean after chapter-order
  repair. Whether dropped delete-op conflicts should auto-retry remains open.
  An unrelated 605-row episode-order proposal was unexplained and unapplied;
  do not treat it as the completed Slow Japanese repair. Chapter conflict
  choices do not remove the underlying row-level conflict boundary.
- **Older data/content:** retain the bulk ASR re-mine proposal for fragmented
  pre-2026-08-23 imports (After Work, First Day at Work, GLIM SPANKY), an audit of
  pre-fix orphaned occurrence study items, and unresolved dictionary-accent and
  context-dependent reading gaps. Historical backlog counts are not current;
  use the existing diagnostics before proposing a repair. Keep distinct
  homograph readings (何/羽/話/後); grouping them in the browse UI is an optional
  presentation change, not permission to merge the data. Broader なる/する
  grammar-versus-content-word selection still needs semantic disambiguation.
- **Operations:** source-audio Storage mirroring supersedes the old durability
  blocker. Offline whole-episode cache/adjuster improvements, recording-retention
  pruning, per-request sync timing and the earlier Mac exit-node setup remain
  possible follow-ups; verify their current state before acting. Older-server
  extras recovery needs the updated backend on a fresh device. The 2026-09-13
  sentence-realign deployment handoff remains unverified in this audit.
- **Clip boundary refinement (2026-11-26):** the mining commit stage
  (`app/boundary_refine.py`, `MINING_REFINE_BOUNDARIES`, default on) force-aligns
  each sentence's text against a window ±1 s around its cut and snaps the cut to
  the first/last aligned speech word. It keeps the original cut when the aligner
  is down or the alignment looks untrustworthy (stretched/compressed text,
  speech running off the window, huge shift) and reports flags in
  `boundaryRefine`. Thresholds are heuristics not yet tuned against real
  fast-speech/held-sound clips; the committed audio span now records the refined
  cut. Not applied to `/reclip` or `/source-audio/clip` (no sentence text).
  Every `NativeAudioButton` has a "Misaligned?" button that files a
  `chunk_issue_reports` row (`source: audio_alignment`, diagnostics JSON in
  `chunks[0]`); the Issues page lists them with play/resolve/dismiss. Migration
  `20261126000000` widens the source check and must be applied to deployed
  Supabase. Existing clips: the book page's "Clip boundaries" panel runs
  `scripts/refine-reference-clip-boundaries.ts` on the box
  (`/boundary-backfill/jobs`; `/source-audio/clip` accepts optional per-cut
  `japanese` to refine). "Preview" only lists per-clip shifts/flags; "Re-cut
  clips" replaces clips that move >=150 ms and carry no flags with new
  `audio_refine_*` rows (old rows soft-deleted; alignment must be re-run).
  Not yet run against real data.
- **Further learning work:** learned practice routing above FSRS is research
  only. The roadmap retains calibration/retention controls, pronunciation
  refinements, labelling improvements, free composition and all other possible
  work. Segmental pronunciation should follow a real learner error inventory;
  PASQA remains constrained by the analysis host's footprint.

## Services

- `server/youtube-mining` (this repo): mining/import, assistant runs,
  resegmentation, clip repair, source cache and `/status` resource diagnostics.
  The box-metrics timer samples resources every 15 minutes.
- `~/projects/shadowing-analysis-api` (separate repo): MFA alignment and
  faster-whisper transcription, accessed over the tailnet. Earlier operational
  notes record a Sunday 04:00 restart timer for accumulated MFA/kalpy memory;
  service health and timer configuration were not re-audited here.
- Supabase: optional sync and Storage. Synced records use soft deletion so other
  devices receive the change. Edge Function implementations live under
  `supabase/functions`; deployment state must be checked separately.
- **2026-12-03 — Known grammar explanations.** A collapsed "Known explanation" (`GrammarExplanation`) sits under each pattern in the walkthrough's "Patterns here", in the Grammar check after the answer is revealed, and open by default on the pattern's page. It shows OpenJLPT's meaning/notes/two examples (vendored in `src/data/openJlptGrammarDetail.json`, CC BY-SA 4.0, refreshed with `npm run fetch:grammar-reference-detail`, lazy-loaded chunk) when the pattern resolves to curated entries (`explanationSenses`, max 3 senses for ambiguous ones like 〜に), plus search links to JLPT Sensei, Imabi and Tae Kim. These are search pages, not deep links: those sites have no stable per-pattern ids. OpenJLPT's own website is not deployed (GitHub Pages off as of 2026-12-03), so there are no links to it; Bunpro is paywalled and excluded. Reference only: grades nothing.
- **2026-11-25 — Noun-suffix pairs become one word.** UniDic splits some words into bare `接尾辞/名詞的` pieces (業界 → 業 + 界), neither content POS, so only 映画 of 映画業界 was checked. `suggestionsFromTokens` now fuses a run of two or more adjacent such tokens into one noun suggestion (a lone suffix like 人/化 and honorific/plural runs like さん/たち are left alone), and `recomputeSuggestionDefaults` does the same on stored suggestions, so Settings' "refresh vocabulary defaults" reaches existing untouched sentences (sentences with saved selections are skipped, as before). Gloss/accent of the fused word is blank until the Reader fills it. Not run against live data.
- **2026-11-21 — Word help covers conjunctions.** Conjunctions (UniDic `接続詞`: だから, でも, それから) joined the gloss-only tier in `isGlossOnlySuggestion`, so they get a definition in the Reader's word help (and under "Show all words"), are tappable like other gloss-only words, and `suggestionsNeedingGloss` now includes gloss-only words so the just-in-time AI gloss fills them. Never study items. Existing sentences get the gloss the next time the Reader fills glosses for them. Still uncovered: particles and auxiliaries (grammar territory), 接頭辞/接尾辞 and fillers. The grammar-links prompt (`GRAMMAR_INSTRUCTION_LINES`, shared with the combined import prompt) now also asks for sentence connectives (だから, それで, でも, しかし…) as patterns; the curated OpenJLPT list has none, so they arrive as assistant-proposed new patterns. Sentences already linked or marked `grammar_checked` are not re-sent, so existing ones only pick this up if their links/checked flag are cleared. The book page's Grammar links row now offers "Re-check the N with a connective that has no link yet" (reuses the `outdated` upgrade checkbox; `connectivesWithoutLink` flags checked/linked sentences whose 接続詞 token is not covered by any link span; re-checking only adds links, never changes confirmed ones). A connective the assistant declines to link stays flagged on later runs. Not run against a live box.
- **2026-11-15 — Reader: gloss-only words are tappable.** The Reader's tap list (`wordsBySentence` in `ReaderPage.tsx`) only took default-checked suggestions, so numerals/counters (fused `30回`) and pronouns, which `c66c2cc` moved to the gloss-only tier, couldn't be tapped for "How well did you know…?". It now also includes `isGlossOnlySuggestion` entries. Feedback is evidence only; no card is made (the vocabulary item is created on first tap, as for any untapped word). Limit: `30回目` is tapped as `30回` (the ordinal suffix `目` is a separate token). Test plan: open the 今回、30回目のエピソード… sentence in the Reader, select it, tap `30回`: the word-feedback panel opens; "I knew it" logs a `target_practice` event.
