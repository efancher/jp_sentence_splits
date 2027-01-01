# Agent handoff: new system and EVO-X1 migration

Written 2026-12-28 for an agent that has only this repository. It says what to
read, what is decided, what you may do, and what needs the owner. It does not
repeat the plan.

## Read, in this order

1. [REBUILD_AND_MIGRATION.md](REBUILD_AND_MIGRATION.md): the one plan. Start with
   its Summary, then Risks and open decisions, then the phase you are working on.
2. [X1_SERVER_SETUP.md](X1_SERVER_SETUP.md): the machine (BIOS, Ubuntu Server
   26.04 LTS, base hardening, Whisper and local-LLM notes). The plan's
   "Setting up the machine" section is the summary of it.
3. [SELF_HOSTED_SUPABASE_MIGRATION.md](SELF_HOSTED_SUPABASE_MIGRATION.md): only
   the stopgap for the current app if hosted egress blocks it. Not the target.
4. Before touching the current app: the root [AGENTS.md](../AGENTS.md) and the
   scoped guides it lists. They still apply to this repository.

## Decisions already made (do not reopen without asking)

- Server-authoritative Postgres on the EVO-X1 Pro; phones are thin clients; the
  sync engine is not rebuilt. Offline scope is the prepared daily pack plus an
  outbox.
- Learner progress is **reset** for everyone. The library (books, sentences,
  audio, hand-fixed boundaries and readings) carries over. The old record is
  archived in a final dump, not imported.
- Ubuntu Server 26.04 LTS, plain server ISO. Access is tailnet-only
  (`tailscale serve`, never Funnel for the mining or analysis services). The
  phone is the client during the work day.
- The new code lives in **this repository**, in a new top-level `next/`
  directory (single repo, decided 2026-12-28). There is no second repository.
  The current app stays live on hosted Supabase and the rented box until phase 5.
- The repository is public: commit code and docs only, never secrets, cookies,
  audio or database dumps.

## What you can do from this repository

Everything below is safe to do without the new machine:

- **Measure the hosted egress** and record what consumes it (Supabase dashboard
  figures supplied by the owner, or the `docs/SUPABASE_BUDGET.md` method). The
  plan's open decision on a Supabase stopgap depends on this.
- **Phase 0 backups, step 1 of the migration:** a weekly dump of the hosted
  database to the current box, and a check that the R2 mirror
  (`~/backups/r2-reference-audio`) is current. Use read-only access; follow
  [scripts/AGENTS.md](../scripts/AGENTS.md) and the `supabase-readonly` skill.
  Never print service keys.
- **Inventory the current box** for the migration (units in
  `server/youtube-mining/deploy/`, files outside git, `tailscale serve status`).
- **Content-import groundwork** described under "What is imported": read-only
  diagnostics that count rows, clips without a source, and hand-fixed
  boundaries and overrides, so the import checks have a baseline.
- **Keep the plan current.** When a decision changes, edit
  [REBUILD_AND_MIGRATION.md](REBUILD_AND_MIGRATION.md) (and
  [X1_SERVER_SETUP.md](X1_SERVER_SETUP.md) if it concerns the machine). This is the only
  copy of the plan; the old private `satori-glossbook` repository is retired.

## What needs the owner

- Buying and racking hardware, the USB stick, BIOS setup, the Ubuntu install and
  anything needing a screen. Ask for the BIOS version and the GPU memory options
  it offers, and replace the "Unverified" notes in the setup guide with what the
  machine actually reports.
- Retiring the old private `satori-glossbook` repository (archive or delete it).
  It holds only a superseded copy of the plan. Phase 1 onward builds in `next/`
  of this repository; do not start it before phase 0 is done.
- Secrets: hosted keys, Tailscale auth keys, model logins, the YouTube cookies
  file, backup encryption keys. Never commit them or paste them into docs.
- Open decisions in the plan's last section (backup location and encryption,
  second M.2 slot versus external disk, language sources, assist providers).
- Anything outward-facing or hard to reverse: turning off hosted sign-in,
  closing the hosted project, cancelling the rented box, retiring the current
  app. These are phase 5 and need an explicit go-ahead.

## Rules that still apply here

- Do not change the current app's behaviour for the rebuild's sake. From phase 2
  on, the current app gets fixes only.
- Never hard-delete synced rows; soft-delete (`deleted_at`). See
  [supabase/AGENTS.md](../supabase/AGENTS.md).
- Use an isolated worktree, stage explicit paths, and verify docs changes with
  link checks and `git diff --check`.
- Report what you actually ran. Nothing in the plan has been run on the real
  machine yet; a local check does not establish that a service is deployed.

## Suggested first steps

1. Confirm with the owner that the single-repo layout (`next/`) stands.
2. Do the egress measurement and write the result into the plan's open decision.
3. Set up the weekly hosted-database dump and the R2-mirror check.
4. When the machine arrives, work through X1_SERVER_SETUP.md with the owner and
   record the real BIOS, kernel, `vulkaninfo` and memory-limit findings.
5. Then follow the plan's "First ten working sessions" in `next/`.
