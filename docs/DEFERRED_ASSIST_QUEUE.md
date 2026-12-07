# Deferred assistant queue

Status: **phase 1 (production prep) built on branch `worktree-production-judge`,
not pushed or deployed; phase 2 (deferred judge) not started.** Written
2026-12-07. Built: migration `20261207020000_assist_requests.sql` (+ pg test),
`src/lib/assistQueue.ts`, box worker `scripts/lib/assistQueueWorker.ts` with
systemd units in `server/youtube-mining/deploy/`, and the
`DeferredPrepQueue` panel in the book assistant. Not yet run against the live
box; the timer is not installed. Apply currently runs when the panel opens, not
yet on app start.

## Problem

Every box-assistant feature (production-check prep, the AI judge, book extras)
reaches the box at `codex-dev.tailfbd89c.ts.net`, which is reachable only over
the user's Tailscale tailnet (`src/appConfig.ts`). The work PC has no Tailscale,
so there it cannot generate prep or get a judgement. Everything else in the
Write card already degrades without the box (hint ladder, "Show the model",
explicit self-rating).

## Idea

When the box is unreachable, the app records the *request* in Supabase instead
of calling the box. The box, which already talks to Supabase with the service
role key (`server/youtube-mining/app/source_backup.py`), polls for pending
requests, runs them through its own loopback `/assist`, and writes the replies
back. The app applies finished replies the next time it opens. No device has to
be on the tailnet at the time, and nothing is exposed publicly.

A "connected device triggers it on sync" variant works but only runs when such a
device happens to be open, so work could sit for days. The box-side poller is the
recommended shape.

## Scope

| Phase | Request kind | Fit |
| --- | --- | --- |
| 1 | `production_prep` (model sentence, hints, variations for chosen sentences) | Batch work, no one waiting. Clearest need: no sentence has prep yet in production. |
| 2 | `production_judge` (the typed answer on a Write card) | Feedback arrives later as a note on the attempt. The learner still picks the FSRS rating at answer time. |

Non-goals: no change to the box's access model, no public endpoint, no automatic
grading. The deferred judge only annotates; it never writes a Review or FSRS
state (root `AGENTS.md`: ratings are explicit learner choices).

## Design

### Queue table

`assist_requests` (new migration, RLS owner-only like the other tables):

| column | notes |
| --- | --- |
| `id` | text/uuid primary key, client-generated so a retry is idempotent |
| `owner_id` (spec said `user_id`) | owner; the box sets it from the row, never from the request body |
| `kind` | `production_prep` \| `production_judge` |
| `payload` | JSON the box needs and nothing personal beyond book sentences (spec below) |
| `status` | `pending` \| `running` \| `done` \| `failed` \| `cancelled` |
| `reply` | raw assistant reply text (the client validates it; see below) |
| `error` | short reason when `failed` |
| `attempts`, `claimed_at`, `created_at`, `updated_at`, `expires_at` | retry, stale-claim recovery and expiry |
| `dedupe_key` | unique per user for open rows, e.g. `prep:<bookId>:<sentenceId>:<PRODUCTION_PREP_VERSION>` |

This table is **not** part of the Dexie sync protocol. It is a cloud-only work
queue the client reads and writes directly through the Supabase client (online
only), so no sync constraints, tombstones or race handling are added. Applied
results land in the normal synced tables (`sentence_extras.production_prep`,
attempt events) through the existing local write paths, which then sync as today.
Rows are deleted (hard delete is fine: they are not synced) after the client has
applied them, or by expiry.

### Box worker

A short-lived `scripts/assist-queue-worker.ts` run by a `systemd --user` timer
(about once a minute), not a resident process, to respect the box's memory budget.
Each run:

1. Claim up to N `pending` rows (`status = running`, `claimed_at = now`) with a
   conditional update so two runs cannot take the same row; reclaim rows whose
   claim is older than the assistant timeout.
2. Run `production_prep` rows through `runBookExtrasPipeline` /
   `planBookExtraTasks` (the `production` kind already exists in
   `src/lib/bookAssistRun.ts`) and judge rows through the same prompt builder the
   app uses (`productionJudgeRun.ts`), calling the box's own `/assist` over
   loopback so the one-at-a-time lock is shared with interactive use.
3. Store the raw reply on the row and set `done`, or `failed` with a reason after
   the retry limit. Interactive work always wins the lock; the worker backs off.

The service role key stays in the box's env file (never printed or committed).
The worker filters by the row's own `user_id`.

### Client

- **Enqueue.** Where the app currently calls the box for prep or the judge and
  gets a network failure, offer "Queue for later" (prep: also a plain "Queue prep
  for this book" action in the book assistant). Insert the row with the
  deterministic `dedupe_key`; a duplicate insert is a no-op.
- **Apply.** On app start and when the Write card opens, fetch own `done` rows and
  run the *existing* reply validators (`productionPrep.ts` for prep, the judge
  reply parser for judgements). Only a reply that validates is applied; invalid
  replies mark the row `failed` locally and are shown, never half-applied. Prep
  only fills sentences still missing it (same rule as `saveBookAssistExtras`), so
  a stale or duplicate reply cannot overwrite newer data.
- **Judge note (decided 2026-12-07).** A deferred judgement is a new append-only
  `production_judgement` sentence learning event carrying `attemptEventId` and a
  `judge` object shaped like `ProductionAttemptDetail['judge']`. The attempt event is
  never edited (synced rows are immutable, and an edit from another device would race
  with sync). Placement, Write-check timing and the orchestrator all select
  `production_attempt` by action (`productionPlacement.ts`, `learningOrchestrator.ts`),
  so the new action cannot move them. It needs a migration extending the
  `sentence_learning_events` action check (as `20261207010000` did) plus a member of
  the TypeScript action union, so `npm run test:pg` applies. The typed answer is not
  stored on attempts today and stays only in the queue payload, deleted once applied.
- **Status.** The book assistant panel and Write card show "N queued · M ready to
  apply · K failed". Everything works with the queue absent or Supabase
  unreachable (the app stays usable without Supabase).

### Payload and privacy

Prep payload: the sentence ids, Japanese text and translation, the neighbouring
context the pipeline already sends, and `PRODUCTION_PREP_VERSION`. Judge payload:
the target sentence, the learner's typed answer, rung and prompt. No account data.
The user has said provider retention of book sentences is acceptable; the typed answers are the new personal-ish
content, so judge rows expire (suggest 14 days) and are removed once applied.

## Failure modes to handle

- Box down or the assistant out of credits: rows stay `pending`/`failed`; the
  client keeps showing "queued", and `isOutOfCreditsError` handling pauses the
  worker rather than burning attempts.
- Reply invalid or off-schema: kept on the row for inspection, `failed`, never
  applied.
- Same request queued from two devices: `dedupe_key` collapses it.
- Book edited between enqueue and apply: apply checks the sentence text still
  matches the payload (as the book-extras "changed book is blocked" path does)
  and skips mismatches.
- Learner rated before the late judgement arrives: no effect on the rating.

## Validation plan

- Vitest: enqueue idempotency, apply-only-if-valid, stale/duplicate reply
  handling, changed-sentence skip, never touches Review/FSRS.
- Real-Postgres test (`npm run test:pg`) for the claim query (no double claim,
  stale reclaim) and RLS (a user cannot read or claim another's rows).
- Box worker unit tests against a stubbed Supabase and `/assist`.
- Playwright: Write card with the box mocked 503 offers "Queue for later", a
  seeded `done` row is applied on next load.
- Manual: queue from a device off the tailnet, then confirm the box fills it in
  and the work PC shows the prep.

## Decisions

1. **Late judgement storage:** a new `production_judgement` event (see Judge note).
2. **Where replies are applied:** in the client, through the existing validators,
   not by the box. One validation path; the cost is that prep appears only after
   some device opens the app.

## Open questions

1. Timer cadence versus battery/rate use of the assistant backend; once a minute
   with a "nothing pending" fast exit is the starting suggestion.
2. ~~Out-of-credits behaviour~~ Resolved: the worker uses backend `auto`; on
   out-of-credits it pauses, returns the row to pending without spending an
   attempt, and stops claiming for that run.

## Alternatives considered

- **Tailscale Funnel on `/assist`:** simplest, but exposes a model-backed
  endpoint publicly and needs new auth and rate limits; some workplaces also
  block `*.ts.net`.
- **Supabase Edge Function in front of a hosted model:** works anywhere with
  existing auth, but costs per call and moves the judge off the box.
- **Copy/paste prompts:** no infrastructure, but manual each time.
