# Self-hosted Supabase migration (proposal)

Status: **proposal only.** Nothing here is implemented, deployed or tested. The
audit below was read from the repository (2026-12-18); memory figures are rough
estimates from general knowledge, not measurements. Re-check against current code
and current provider documentation before acting.

**Update 2026-12-28:** the plan is to replace the current app with one that does not
use Supabase; see [its plan](https://github.com/efancher/satori-glossbook/blob/main/docs/PLAN.md) (private repository). Self-hosting
Supabase is now only a [stopgap](#stopgap-running-the-current-app-on-the-evo-x1-pro)
in case the hosted egress limit blocks the current app before the new one is ready.
Setting up the machine itself (BIOS, Ubuntu Server 26.04 LTS, Whisper and local
models) is in [X1_SERVER_SETUP.md](X1_SERVER_SETUP.md).
Access would be tailnet only (decided 2026-12-27). The rest of this file is the
feature audit and the comparison of front-door options.

Related: [supabase-setup.md](supabase-setup.md), [CLOUDFLARE_R2_PLAN.md](CLOUDFLARE_R2_PLAN.md),
[DEFERRED_ASSIST_QUEUE.md](DEFERRED_ASSIST_QUEUE.md),
[../server/youtube-mining/README.md](../server/youtube-mining/README.md).

## Why consider it

- Control: avoid depending on a hosted provider's terms, pricing and uptime.
- A prod-like database for migration and RLS testing (`npm run test:pg` already
  uses a throwaway Postgres; a full local stack would also exercise Auth,
  Storage and Edge Functions).

Moving to your own box shifts trust rather than removing it: Supabase cloud is
currently trusted with all data; self-hosting makes availability, backups and
patching yours.

## What the app uses from Supabase

| Feature | Used? | Self-host implication |
| --- | --- | --- |
| Postgres, 64 migrations, RLS, triggers | Yes | Migrations reference `auth.users`, `storage.buckets` and `storage.objects`, so GoTrue's and Storage's schemas must exist; bare Postgres is not enough. |
| Auth (email/password sign-up, sign-in, reset, `updateUser`) | Yes | GoTrue. Password reset needs SMTP; a single-user setup can skip it. |
| PostgREST (sync layer) | Yes | Small container. |
| Storage (source-audio, drill-takes and reference-audio buckets, RLS on `storage.objects`) | Yes | Storage API container plus local disk. |
| Edge Functions (`meaning-assist`, `grammar-assist`, `chunk-why-assist`, `sentence-realign`, `invite-book-member`) | Yes | Deno runtime (Supabase edge-runtime image or plain Deno). Needs `ANTHROPIC_API_KEY`; imports come from `esm.sh`; `invite-book-member` needs the service-role key. |
| Realtime | No (no `.channel()` use found) | Skip. |
| RPC, `pg_cron`, `pg_net`, vault | No | Skip. |
| Studio, Logflare/Vector, imgproxy, Supavisor | Not needed | Skip. |

## Memory and disk (estimates)

- Full official Docker stack: about 2-3 GB RAM idle; Supabase recommends 4 GB
  minimum, 8 GB comfortable. Logflare/Vector are the heaviest optional pieces.
- Trimmed stack for this app (Postgres, GoTrue, PostgREST, Storage, a reverse
  proxy, edge runtime): about 1-1.5 GB plus Postgres cache.
- Disk: 10-20 GB for audio, depending on current bucket sizes (measure before
  planning).
- The current box (8 GB, already swapping) could host only the trimmed stack. The
  planned 64 GB machines would run the full stack without concern.

## Reachability: the hard part

The frontend is static on GitHub Pages, so it is served over HTTPS and the API
must be HTTPS with a valid certificate (mixed content rules block plain HTTP).
The work PC has no Tailscale ([DEFERRED_ASSIST_QUEUE.md](DEFERRED_ASSIST_QUEUE.md)),
and phones need the Tailscale app running. A tailnet-only API would therefore
break sync, not just AI features, on those devices.

### Does a fixed IP help?

Probably not available and not needed. Comcast sells static IPs only on Business
plans, and an HOA bulk arrangement may mean shared or managed equipment and
carrier-grade NAT (CGNAT). To check: compare the router's WAN IP with
`curl ifconfig.me` from the box; a mismatch, or a WAN address in
`100.64.0.0/10`, means CGNAT and inbound port forwarding cannot work. Residential
terms also prohibit public servers. All options below connect outbound, so they
work regardless.

### Options

| Option | What it is | Who can read traffic | Notes |
| --- | --- | --- | --- |
| Tailscale (tailnet only) | `tailscale serve` HTTPS on the tailnet | Nobody outside the tailnet | Matches the current privacy stance, but needs the Tailscale client on every device. |
| Tailscale Funnel | Exposes one port publicly through Tailscale's relay | Only the box: TLS terminates on the node, the relay forwards encrypted bytes | See below. |
| Cloudflare Tunnel | `cloudflared` makes an outbound connection; a public hostname proxies to the box | Cloudflare terminates TLS and can read plaintext, including auth tokens | Needs a domain on Cloudflare DNS. Free-plan limits as remembered: 100 MB request body, roughly 100 s timeout, and terms restricting bulk non-HTML media. Verify current limits. |
| Your own relay (small VPS, about $4-6/month) | The box connects to the VPS over WireGuard; Caddy on the VPS serves public HTTPS | You (you run the VPS and terminate TLS there) | Most control; one more machine to patch; needs a domain. |
| Headscale | Self-hosted Tailscale control server | n/a | Replaces Tailscale's coordination server, not Funnel's public access; would still need a VPS for public reach. |
| Direct exposure (DDNS plus port forwarding) | Open ports on the home router | You | Not viable behind CGNAT or an HOA-managed router; widest attack surface. Not recommended. |

### Tailscale Funnel in detail

- `tailscale funnel --bg 443` replaces `serve` for that path and gives a public
  URL such as `https://codex-dev.tailfbd89c.ts.net` with a valid certificate and
  no domain purchase.
- Off by default: enable the `funnel` node attribute in the tailnet policy file
  and the admin console.
- Allowed ports: 443, 8443, 10000.
- Bandwidth limits are non-configurable and undocumented; fine for sync and small
  audio, not for streaming whole episodes.
- Exposure: the URL is public, so RLS and JWTs are the protection. Disable
  sign-up in GoTrue, use a strong password, and expect password-guessing traffic
  on the auth endpoints.
- Dependencies: Tailscale's coordination servers (node identity) and its relay.
  Terms or free-tier limits can change.
- It conflicts with the tailnet-only stance documented in the mining README
  (`tailscale serve`, never `funnel`). If adopted, expose only the API path, never
  the mining or analysis services.

### Reverse proxy: Kong vs Caddy

A reverse proxy routes one HTTPS address to the services by path
(`/rest/v1/`, `/auth/v1/`, `/storage/v1/`, `/functions/v1/`).

- Kong ships in Supabase's official stack. Heavier (about 150 MB or more),
  configured by declarative YAML. Choose it only to match Supabase exactly.
- Caddy is a single small binary (about 20-30 MB), a few lines of config, and can
  manage certificates itself. Better fit for a single-user trimmed stack.
- If `tailscale serve` already provides HTTPS you can register one serve path per
  service, but a proxy keeps one stable `VITE_SUPABASE_URL`.

### Trust and control

A free relay is funded by paid tiers, not by your data, but you depend on its
goodwill and uptime. Ordered by control: own VPS relay, then Funnel, then
Cloudflare Tunnel (which can read plaintext). Supabase cloud itself is already a
third party with full read and write access.

## Migration checklist

1. **Decide the front door.** Pick from the options above. Test from the work PC
   and an iPhone PWA before committing.
2. **Generate secrets.** JWT secret, anon key and service-role key must be
   consistent across containers. Keep them in env files outside the repo.
3. **Stand up the trimmed stack** on a non-production port. Keep the hosted
   project untouched and read-only-in-practice until clients are verified.
4. **Client config.** Point `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`
   (GitHub Actions secrets in `deploy.yml`) at the new instance. Without these
   the app stays local-only, so a bad value silently disables sync; verify after
   each deploy.
5. **Migrations.** `.github/workflows/apply-migrations.yml` currently links to a
   hosted project through the Supabase CLI. Replace with
   `supabase db push --db-url` or a psql loop against the box. CI cannot reach a
   tailnet host unless the runner joins it (Tailscale GitHub Action plus an auth
   key); otherwise run migrations from the box. Baseline the
   `supabase_migrations.schema_migrations` table so `db push` does not replay.
6. **Other CI.** The backfill and check workflows
   (`check-duplicate-books`, `check-sentence-integrity`, `check-migrations-applied`,
   the `backfill-*` workflows) use service-role secrets against the hosted
   project. Move them to box timers or give the runner a route to the box.
7. **Box code that already talks to Supabase:**
   `server/youtube-mining/app/source_backup.py` (source-audio mirror),
   `scripts/assist-queue-worker.ts` with `assist-queue-worker.service`,
   `scripts/lib/scriptSupabaseClient.ts`, `alignment-backfill.service`, and the
   undeployed `cloudflare/r2-gateway`. Each needs the new URL and key. Note the
   source-audio "backup to Supabase" would no longer be off-box once Supabase is
   local; arrange a separate off-box copy.
8. **Data migration.** `pg_dump` the hosted database and restore. `auth.users`
   carries over, but password hashes must stay compatible, so keep the GoTrue
   version close to the hosted one. Copy Storage objects separately. Sync cursors,
   version columns and tombstones must survive intact (see
   [src/sync/AGENTS.md](../src/sync/AGENTS.md)). Rehearse on a copy first.
9. **Edge Functions.** Deploy the five functions to the runtime; supply
   `ANTHROPIC_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
   `SUPABASE_SERVICE_ROLE_KEY` from an env file. Preserve caller authentication
   and CORS ([supabase/AGENTS.md](../supabase/AGENTS.md)). Keep each call under
   any proxy timeout (about 100 s for Cloudflare).
10. **Backups.** Nightly `pg_dump` plus a storage-directory sync to a location
    off the box. Test a restore into a clean Postgres regularly. Hosted Supabase
    currently provides this implicitly.
11. **Certificates and renewals.** `tailscale serve`/Funnel manage certificates;
    Cloudflare Tunnel manages its own; a VPS relay with Caddy renews automatically.
12. **Verification.** `npm run test:pg`, `npm run check:migrations-applied`
    (adapted to the new target), a sync round trip from each device class, and
    the checklist in [supabase-manual-test-checklist.md](supabase-manual-test-checklist.md).
    A passing local check does not establish that a production service was deployed.
13. **Rollback.** Keep the hosted project available and the old URL in a spare
    secret until at least one full week of clean sync across all devices. Writes
    made to the new instance during the trial would need to be replayed or
    dumped back, so decide the cutover point and freeze writes during it.

## Lower-risk first steps

1. **Backups only.** Keep hosted Supabase as the primary. Add nightly `pg_dump`
   plus storage sync to the box and test restoring into a local Postgres. This
   gives data ownership and an exit path without any reachability change.
2. **Local dev stack.** `supabase start` (about 2 GB) as a prod-like sandbox for
   migrations, RLS and Edge Function tests, separate from live sync.
3. **Full cutover**, only if the reachability question is settled and the
   64 GB machines are in place.

## Open decisions

- Front door: Funnel, Cloudflare Tunnel, own VPS relay, or tailnet only.
- Whether the work PC may install Tailscale.
- Whether sign-up should be disabled on the self-hosted GoTrue.
- Where the off-box backup lives.

## Stopgap: running the current app on the EVO-X1 Pro

Moved from the 2026-12-27 migration plan; nothing here has been run. It assumes the
machine is already set up as described in
the [new system's plan](https://github.com/efancher/satori-glossbook/blob/main/docs/PLAN.md#setting-up-the-machine) (private repository).

Measure first which traffic uses the hosted egress ([SUPABASE_BUDGET.md](SUPABASE_BUDGET.md)).
Reference audio already moved to R2, so the suspects are sync payloads and the
`source-audio` and `drill-takes` buckets. If the cause would stay outside this
machine, self-hosting does not help.

### What the current box holds

Checked on the box 2026-12-28.

- User units with copies in `server/youtube-mining/deploy/`: `youtube-mining-api`,
  `assist-queue-worker`, `alignment-backfill`, `box-metrics`, `r2-audio-backup`,
  `opencode-web`.
- User units in the `shadowing-analysis-api` repository: the aligner and its weekly
  restart. One setting exists only on the box, as a drop-in
  (`shadowing-analysis-api.service.d/override.conf`):
  `ANALYSIS_SOURCE_WORD_TIMESTAMPS_MAX_MINUTES=50`.
- Files outside git: `~/.config/youtube-mining/supabase.env` and `ntfy.env`,
  `~/.config/opencode-web.env`, `server/youtube-mining/youtube-cookies.txt`, and the
  `claude`, `codex` and `opencode` logins.
- Data: `~/backups/r2-reference-audio` (25,703 clips, 5.2 GB, mirrored daily),
  `~/.cache/youtube-mining/source-cache` (0.9 GB) and `jobs`.
- `tailscale serve` paths: `/youtube-mining` (8003), `/shadowing-analysis` (8002),
  and `opencode-web` on port 8445. The `/`, 8443 and 8444 entries point at local
  preview servers and are not needed.

### Service migration (non-database)

1. Clone the repositories (`jp_sentence_splits`, `shadowing-analysis-api`) in
   the same relative paths as on the old box, so the units' `%h/projects/...`
   paths work unchanged.
2. Recreate the Python venvs, MFA environment and models. Copy the model caches
   rather than re-downloading where licenses allow.
3. Copy the files listed under [What the current box holds](#what-the-current-box-holds) (env files, cookies, CLI logins). Use
   `rsync -a` over the tailnet. Secret files keep mode 600. Never commit them.
4. Copy units to `~/.config/systemd/user/`, `systemctl --user daemon-reload`,
   enable and start. Recreate the weekly aligner restart timer from its repo.
   With 64 GB the leak is tolerable, but keep the timer until memory over a
   week proves it unnecessary.
5. Recreate `tailscale serve` paths one at a time:
   `tailscale serve --bg --set-path /shadowing-analysis http://127.0.0.1:8002`
   and `/youtube-mining` to 8003. Never `funnel` these.
6. Test each service from the phone (cellular, tailnet on): analysis health
   endpoint, `/youtube-mining/status`, one import wizard run on a short video.
7. YouTube downloads still depend on the exit-node routing documented in the
   mining README (`MINING_EXIT_NODE`). The X1 is a new node: confirm the exit
   node setting works from it before relying on mining.

### Self-hosted Supabase

#### Stack

Use Supabase's official self-hosting Docker Compose project (the `docker`
directory of the `supabase/supabase` repository) as the base, pinned to specific
image tags, and trim it to what the app uses (see the audit table in the older
doc): **Postgres, GoTrue (Auth), PostgREST, Storage API, edge runtime
(`functions`) and `kong` or a smaller reverse proxy**. Realtime, imgproxy,
Supavisor, Vector and Logflare are not used by the app. In the official compose
file other services declare dependencies on the analytics and pooler services,
so removing them means editing `depends_on` and the logging configuration:
test the trimmed file before importing data. Studio is optional but useful for
inspection; if kept, do not expose it beyond the tailnet.

Pin versions close to the hosted project: GoTrue in particular must accept the
password hashes that `auth.users` carries over. Record the hosted Postgres major
version and use the same.

#### Layout on the SSD

```
/srv/supabase/
  compose/          # docker-compose.yml and .env (mode 600), kept out of git
  db/               # Postgres data volume
  storage/          # Storage API file backend
  backups/          # local dump staging (copied offsite, see Backups)
```

#### Reachability

- Reverse proxy (Kong or Caddy) listens on `127.0.0.1:8000`.
- `sudo tailscale serve --bg --set-path /supabase http://127.0.0.1:8000`
  would mount it at a path, but the Supabase client and GoTrue expect to sit at
  the root of a URL. Preferred: give Supabase its own root by serving it on a
  dedicated port (for example `tailscale serve --bg --https=8443
  http://127.0.0.1:8000`), so the API base is
  `https://<node>.<tailnet>.ts.net:8443`. Verify the CORS and redirect URLs
  (`SITE_URL`, `ADDITIONAL_REDIRECT_URLS`, allowed origins) include the GitHub
  Pages origin.
- The app's `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (GitHub Actions
  secrets used by `deploy.yml`) change to the new values at cutover. A wrong
  value silently disables sync, so verify each deploy from a real device.
- Set GoTrue to **disable public sign-up** once your account exists.
- Generate a new JWT secret, anon key and service-role key for the new
  instance. They cannot be copied from the hosted project, so **existing
  sessions are invalidated**: every device signs in again once.

#### Things that will break and must be fixed

1. **The R2 gateway cannot reach a tailnet-only Supabase.** The Cloudflare
   Worker (`cloudflare/r2-gateway`) verifies each login by calling
   `SUPABASE_URL` over the public internet and checks book membership through
   the `books` table under the caller's token. A Worker on Cloudflare cannot
   reach a tailnet address. This blocks reference-audio reads and writes after
   cutover. Options, in order of preference to evaluate:
   a. Move reference audio from R2 to the X1's Storage (it is about 0.7 GB, so
      disk is no issue), retire the gateway, and drop R2 as a dependency. Its
      egress then flows through the tailnet from your own box.
   b. Run an equivalent gateway on the X1 that fronts a local directory or R2,
      verifying logins locally.
   c. Verify JWTs inside the Worker with the JWT secret and skip the membership
      check (weakens the book-sharing rule: not recommended).
   d. Expose only `/auth/v1` and the membership query publicly through Funnel
      (public exposure of auth endpoints; least attractive).
   Decide this before cutover. It is the largest architectural change in this
   plan.
2. **GitHub Actions** workflows that talk to Supabase (`apply-migrations`,
   `check-*`, `backfill-*`) cannot reach the tailnet. Either run them as timers
   on the X1, or use the Tailscale GitHub Action with an auth key so runners
   join the tailnet temporarily. Replace `supabase link`/`db push` in
   `apply-migrations.yml` with `supabase db push --db-url` or a psql loop against
   the X1.
3. **Box code** with Supabase URLs and keys: `server/youtube-mining/app/source_backup.py`,
   `scripts/assist-queue-worker.ts`, `scripts/lib/scriptSupabaseClient.ts`,
   `alignment-backfill.service`. Update `~/.config/youtube-mining/supabase.env`.
4. **Edge Functions** (`meaning-assist`, `grammar-assist`, `chunk-why-assist`,
   `sentence-realign`, `invite-book-member`) need `ANTHROPIC_API_KEY`,
   `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` from the
   compose env file. They import from `esm.sh`, so the X1 needs outbound
   internet when functions start (or vendor the imports). Preserve the caller
   authentication and CORS behavior described in [../supabase/AGENTS.md](../supabase/AGENTS.md).
5. **Source-audio "backup to Supabase"** (the box mirrors source Opus to a
   private bucket, per the notes) stops being offsite once Supabase is local.
   Point the mirror at the offsite store instead (see Backups).

#### Data migration (rehearse first)

1. Stand up the new stack on a non-production port with empty data. Apply the
   64 migrations (`supabase/migrations`) to confirm a clean database builds, and
   run `npm run test:pg`.
2. **Rehearsal:** `pg_dump` the hosted database (schemas `public`, `auth`,
   `storage`; not Supabase's internal schemas), restore into the rehearsal
   instance, and run the app against it with a test build. Check row counts,
   `auth.users`, sync version columns, cursors and tombstones against the
   hosted values. Sync constraints are described in
   [../src/sync/AGENTS.md](../src/sync/AGENTS.md).
3. **Storage objects** (`source-audio`, `drill-takes`) are not in the SQL
   dump. Copy them with the Storage API or an S3-compatible client, preserving
   object paths, and compare counts and total bytes.
4. **Cutover window:** announce to yourself a freeze (no studying), take the
   final dump, restore, copy objects, switch `VITE_SUPABASE_URL` and the box
   env files, deploy, and sign in on each device. Because hosted sessions and
   keys do not carry over, expect the one-time re-login.
5. **Watch period:** keep the hosted project untouched for at least one full
   week of clean sync across every device you use. Writes made to the new
   instance during the trial cannot flow back automatically, so decide the
   rollback rule up front: before day 7, roll back by reverting the URL secrets
   only if no meaningful data was entered, otherwise dump the new database back.
6. **Pause, then delete,** the hosted project only after the watch period and a
   verified restore from backup.

### Backups

The 2 TB SSD is the only copy once Supabase is hosted locally, so backups are
mandatory before cutover, not after.

- **Nightly database dump:** `pg_dump -Fc` for the app database, plus
  `pg_dumpall --globals-only`. Keep 14 daily and 8 weekly dumps locally in
  `/srv/supabase/backups`.
- **Offsite copy until the NAS arrives:** encrypt and push to an object store
  with `restic` or `rclone crypt`. You already have a Cloudflare R2 account;
  check current free-tier size and pricing against the dump and Storage sizes
  before choosing. Keep the encryption key in your password manager and a
  second place, not only on the X1.
- **Storage objects:** nightly sync of `/srv/supabase/storage` to the same
  target (incremental).
- **Second M.2 slot (optional, cheap):** the box has a free PCIe 4.0 slot. A
  second NVMe drive of at least the data size can hold nightly local copies
  (`restic` or `rsync`) and survive a failure of the primary drive. It is the
  same chassis, so it does not protect against theft, fire, a power surge or
  deleting something by mistake. It adds a local layer, not an offsite one. Do
  not set up RAID 1 for this: a mirror copies deletions and corruption instantly,
  and a failed drive in a two-drive mirror still needs a replacement either way.
  Opening the case may affect the warranty (check GMKtec's terms).
- **Restore drill:** restore the latest dump into a scratch Postgres monthly
  and compare row counts. A backup never restored is a hope, not a backup.
- **When the NAS arrives:** back up to it over the LAN or tailnet, keep the
  encrypted offsite copy too. RAID protects against a disk failure, not against
  deletion, corruption, fire or theft, so it complements rather than replaces
  the offsite copy.
- **UPS:** an inexpensive UPS prevents database corruption from power cuts and
  gives time for a clean shutdown. Worth buying with the NAS.
