# Self-hosted Supabase migration (proposal)

Status: **proposal only.** Nothing here is implemented, deployed or tested. The
audit below was read from the repository (2026-12-18); memory figures are rough
estimates from general knowledge, not measurements. Re-check against current code
and current provider documentation before acting.

**Update 2026-12-27:** the decision to self-host on the EVO-X1, tailnet-only with
the phone as the work-day client, is recorded in
[X1_SERVER_MIGRATION.md](X1_SERVER_MIGRATION.md), which supersedes the
sequencing and front-door recommendations below. This file stays as the feature
audit and the comparison of the front-door options not chosen.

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
