# Migration to the GMKtec EVO-X1 home server

Status: **plan only.** Nothing here has been run, built or deployed. Written
2026-12-27 before the hardware arrived. Facts from the repository were read from
the code; facts about the hardware, drivers and models come from web searches
(listed under [Sources](#sources)) and are marked **Unverified** where no source
confirmed them on this exact machine. Re-check every command against current
vendor and project documentation before running it.

This document supersedes the reachability and sequencing parts of
[SELF_HOSTED_SUPABASE_MIGRATION.md](SELF_HOSTED_SUPABASE_MIGRATION.md) (which
remains the reference for the app's Supabase feature audit and the front-door
options we did not choose). Related:
[CLOUDFLARE_R2_PLAN.md](CLOUDFLARE_R2_PLAN.md),
[DEFERRED_ASSIST_QUEUE.md](DEFERRED_ASSIST_QUEUE.md),
[ASSIST_MODEL_EVAL_PLAN.md](ASSIST_MODEL_EVAL_PLAN.md),
[SUPABASE_BUDGET.md](SUPABASE_BUDGET.md),
[supabase-setup.md](supabase-setup.md),
[../server/youtube-mining/README.md](../server/youtube-mining/README.md).

## Goals and decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Replace the rented box (`codex-dev`, Hetzner, 8 GB, swapping) | EVO-X1 Pro (HX 470), 64 GB, 2 TB SSD | Memory headroom; parked ideas (vocal-stem separation, bigger ASR) become possible. |
| Database | **Self-host Supabase** (trimmed stack) on the X1 | Hosted egress limits are being hit. |
| Front door | **Tailnet only** (`tailscale serve`); phone is the client at work | Phone is already on the tailnet; the work PC has a corporate VPN and may not be able to run Tailscale. No public exposure. |
| Fallbacks if a non-tailnet device is ever needed | Tailscale Funnel (API path only), or a small VPS relay | See the older doc's options table. |
| Backups for now | Nightly encrypted offsite copy (see [Backups](#backups)); NAS later | The 2 TB SSD cannot be its own backup. |
| Local AI | Larger Whisper plus a small Japanese/English LLM, both on the X1 | Evaluated, not assumed better: see [Local AI](#local-ai). |

Not yet measured: **which traffic is causing the hosted egress.** Reference audio
already moved to Cloudflare R2 in October (see the R2 plan), so the remaining
suspects are PostgREST sync payloads, the `source-audio` bucket and the
`drill-takes` bucket. Run the budget report described in
[SUPABASE_BUDGET.md](SUPABASE_BUDGET.md) (needs credentials), or read the
dashboard's per-category egress, before cutover. If the dominant source is
something that stays outside the X1 (R2 reads, for instance), self-hosting the
database will not fix the limit.

## Hardware assumptions

- GMKtec **EVO-X1 Pro** (US order: 64 GB RAM + 2 TB SSD). From the spec sheet
  supplied by the owner (2026-12-27; not independently checked):
  - Ryzen AI 9 **HX 470**: 12 cores / 24 threads (4 Zen 5 + 8 Zen 5c), 2.0 GHz
    base, up to 5.2 GHz boost, 24 MB L3. Radeon 890M, 16 CUs, up to 3.1 GHz.
    NPU up to 55 TOPS.
  - **64 GB onboard LPDDR5 at 6400 MT/s**, soldered, shared by CPU and GPU. On a
    128-bit bus that is about 100 GB/s theoretical peak (my arithmetic, assumes
    the usual 128-bit width), which is the ceiling for LLM token speed.
  - **Two M.2 2280 PCIe 4.0 x4 slots** (up to 8 TB each; **no SATA SSDs**). The
    2 TB drive uses one, leaving a free slot (see [Backups](#backups)).
  - **Dual 2.5 GbE** (Intel I226-V), Wi-Fi 7, USB4, OCuLink, HDMI 2.1 and
    DisplayPort 2.1. Use Ethernet only; leave Wi-Fi off on a server.
  - Cooling modes: Silent 35 W, Balanced 54 W, Performance up to 65 W peak.
  - **Ships with Windows 11 Pro** and a pre-installed "GMKtec Claw" local-AI
    app. The plan wipes both. Boot Windows once only if you want to check
    hardware or update firmware through GMKtec's tools; no other Windows data
    needs preserving.
  - 120 W adapter, DC input 19 V / 6.32 A. Footprint 107 x 111 x 63 mm.
- The HX 470 is a refresh of the HX 370 ("Gorgon Point" versus "Strix Point"),
  with the same CPU core counts and the same 890M graphics, a slightly faster NPU
  and marginally higher clocks. Driver, Vulkan and ROCm findings for the HX 370
  and for the 890M apply here; the `gfx1150` target name is from memory and
  **unconfirmed** (check `rocminfo` or `vulkaninfo` on the box).
- The OCuLink port could attach an external GPU later. Not part of this plan.
- Your notes also mention an EVO-X2 order. The X2 uses a different chip
  (Strix Halo, `gfx1151`); this document covers the X1 only. Where the X2 would
  differ it is called out.
- Memory bandwidth, not compute, limits LLM token speed on an iGPU like this.
  With about 100 GB/s theoretical, a dense 8B model at Q4 (about 5 GB read per
  generated token) cannot exceed roughly 20 tokens per second, and real speeds
  are lower. Mixture-of-experts models (few active parameters) fare better.
  Numbers below are to be **measured**, not trusted.

## Phase 0: before the box arrives

1. **Measure egress** (above). Decide whether to continue.
2. **Inventory the current box.** Everything that must move, from the repo and
   notes:
   - `shadowing-analysis-api.service` (MFA forced alignment plus faster-whisper,
     port 8002, `/shadowing-analysis`). Lives in the separate
     `~/projects/shadowing-analysis-api` repo, including the weekly restart
     timer. Record its model names, venv, MFA models and the Conda or pip
     environment it uses.
   - `youtube-mining-api.service` (port 8003, `/youtube-mining`), plus
     `assist-queue-worker`, `alignment-backfill` and `box-metrics` units from
     `server/youtube-mining/deploy/`.
   - Files outside git: `~/.config/youtube-mining/supabase.env`, `ntfy.env`,
     `server/youtube-mining/youtube-cookies.txt`, the nvm Node install,
     `~/.local/bin/claude`, `codex`, `opencode` and their logins, and
     `~/.cache/youtube-mining/` (jobs, source cache, metrics).
   - The `voicevox` container (stopped; `tailscale serve /` still points at it).
     Do not migrate unless needed.
   - `tailscale serve status` output, to recreate every mounted path.
3. **Write down current database facts** for the restore: Postgres major
   version, extensions enabled, row counts of the main synced tables, total
   size, and the Supabase Storage bucket sizes (`source-audio`, `drill-takes`,
   and the ~294 leftover reference-audio objects).
4. **Download and verify the installer** (see [Installing Ubuntu](#installing-ubuntu)).
   Prepare the USB stick before the box arrives.
5. **Pick the tailnet name.** URLs of the form
   `https://codex-dev.tailfbd89c.ts.net/...` are baked into app configuration and
   the mining wizard. The simplest cutover is to give the X1 the same machine
   name after the old node is removed from the tailnet. Otherwise every
   configured URL must be updated.
6. **Tailnet policy.** Add `tag:server` for the X1 in the admin console ACL so
   it is not tied to a personal login that expires. Decide whether to disable
   key expiry for it.

## BIOS and firmware

Menu names differ by BIOS version, and no source I found documents the EVO-X1's
exact menu. Look for the equivalents below and note what is actually present.

1. **Check the BIOS version** on first boot (the Del or F2 key opens setup on
   many GMKtec units; F7 is commonly the one-time boot menu: **Unverified**,
   confirm on screen). Compare against GMKtec's support page for a newer version
   and update before installing an OS if one exists. Do the update on AC power,
   without interruption.
2. **Boot settings:** boot from the USB stick for installation, then put the
   NVMe first. Leave Secure Boot **on** (Ubuntu supports it) unless a driver
   later requires otherwise.
3. **Power:** set "restore on AC power loss" (or "power on after power failure")
   to **Power On**, so the server comes back after an outage. Enable Wake-on-LAN
   if offered.
4. **Virtualization:** enable SVM if you want KVM or nested containers.
   Docker does not need it.
5. **GPU memory (UMA frame buffer).** Integrated GPUs reserve a fixed slice of
   RAM in firmware, then can also borrow more at runtime (GTT). For this box:
   - Keep the reserved slice **moderate**. A review of the sibling EVO-X1 Pro
     Gen 2 (also HX 470) reportedly tested with a 16 GB frame buffer raised from
     a 4 GB default, and a 12 GB option was not offered in its BIOS; the exact
     options on your unit are **Unverified**. Do not give the GPU most of 64 GB:
     Postgres, the aligner and the OS need RAM too.
   - On Linux the runtime-allocatable GTT limit can be raised with kernel
     parameters (`ttm.pages_limit`, and possibly `amdgpu.gttsize` on older
     kernels). Newer kernels may also expose a sysfs control for the
     reservation on this GPU family. **Unverified on the X1 / Ubuntu**:
     test after installing. Read the real value with
     `cat /sys/class/drm/card*/device/mem_info_vram_total` and
     `.../mem_info_gtt_total`.
   - Starting point: smallest reservation offered at or above 8 GB if the BIOS
     offers a choice, and about 32 GB maximum for GPU use in total. Adjust after
     measuring.
6. **Fan and power profile:** the box has Silent (35 W), Balanced (54 W) and
   Performance (up to 65 W peak) modes. Where they are switched (BIOS, a
   hardware button or Windows software) is **Unverified**; if only Windows
   tooling changes it, set it before wiping Windows. Start with Balanced for an
   always-on server and use Performance only if benchmarks justify the extra
   heat and noise. The box is small (about 0.6 kg), so give it airflow and check
   temperatures during the burn-in (below).
7. **Save, exit, and photograph the final settings screens** for the record.

## Installing Ubuntu

The current box is a Linux server, and the service units use `systemctl --user`
with lingering, so Ubuntu Server keeps everything familiar. **Decision
(2026-12-27): Ubuntu Server 26.04 LTS**, the plain "Ubuntu Server" ISO (not
Desktop, not a minimal or cloud image). Download it from
<https://ubuntu.com/download/server>; use the point release (26.04.x) if one is
listed, since it ships the newest kernel. No need to pick a flavour or special
variant.

Why 26.04 and not 24.04: this is a recent GPU generation. Older kernels and
Mesa builds can miss Vulkan features or perform poorly, and 26.04 ships a much
newer kernel and Mesa out of the box. Phoronix's review of a different HX 470
mini PC (BOSGAME VTA-439) reports that **Ubuntu 26.04 LTS** ran uneventfully on
it; that is one machine's experience, not a support statement for the EVO-X1
Pro. Stay on the stock kernel first. Only if the GPU or network misbehaves, try
the HWE or OEM kernel track (a guide for the sibling EVO-X2 recommends OEM;
**Unverified** for this model). Skip the Ubuntu Pro/ESM prompt unless wanted.
Verify with `vulkaninfo --summary` that the Radeon 890M shows up under the RADV
driver.

### Create the installer

On any Linux or Mac machine:

```bash
# Download the Ubuntu Server ISO and its SHA256SUMS from ubuntu.com, then:
sha256sum -c SHA256SUMS --ignore-missing      # must print OK for your ISO
lsblk                                         # identify the USB stick CAREFULLY
sudo dd if=ubuntu-<version>-live-server-amd64.iso of=/dev/sdX bs=4M status=progress conv=fsync
```

`/dev/sdX` must be the USB stick: `dd` overwrites the target without asking. On
Windows or Mac, Balena Etcher or Rufus does the same job with a safety prompt.

### Install

1. Plug in Ethernet (not Wi-Fi), the USB stick, a monitor and keyboard. Boot,
   choose the one-time boot menu, and pick the USB stick.
2. Language and keyboard: English (US), or your preference.
3. Network: confirm the wired interface gets an address. Reserve that address in
   your router (DHCP reservation) so the box is always found at the same place
   on the LAN.
4. Storage: use the **whole 2 TB NVMe**, standard partitioning with ext4. Notes:
   - **Do not enable full-disk encryption** unless you plan to type the
     passphrase after every reboot. An unattended home server that must come
     back after a power cut cannot do that. The trade-off is that someone with
     physical access can read the disk. Encrypt the backups instead (below).
   - Keep one large root partition, or put `/srv` (database and storage) on its
     own partition so a runaway log cannot fill the database volume. Leave
     roughly 10 percent unpartitioned, which helps SSD longevity.
5. Profile: create your user. **SSH:** install OpenSSH server and import your
   public key from GitHub if offered.
6. Skip optional snap bundles (including Docker): install Docker from Docker's
   own apt repository later, so the version is managed.
7. Finish, remove the USB stick when prompted, and reboot.

### First-boot checks

```bash
uname -r                       # kernel version
lspci | grep -i -E 'vga|display'
vulkaninfo --summary           # sudo apt install vulkan-tools mesa-vulkan-drivers
sudo dmesg | grep -i -E 'amdgpu|firmware' | head -40   # missing-firmware errors
free -h; lsblk -f; df -h /
sudo smartctl -a /dev/nvme0n1  # sudo apt install smartmontools
```

If `amdgpu` complains about missing firmware, install `linux-firmware` and
reboot. If Vulkan shows only a software renderer (`llvmpipe`), the GPU driver
stack is not working yet: fix this before any AI work.

### Burn-in (one hour)

Run `stress-ng --cpu 0 --vm 2 --vm-bytes 8G --timeout 30m` while watching
`sensors` (package `lm-sensors`) and `sudo smartctl -a`. Look for thermal
throttling, memory errors in `dmesg`, and unexpected reboots. A defective unit is
far cheaper to return now than after the data moves.

## Base server configuration

1. **Updates and hostname:** `sudo apt update && sudo apt full-upgrade`;
   `sudo hostnamectl set-hostname <name>`; enable `unattended-upgrades` for
   security updates (reboots scheduled for 04:30, away from the Sunday aligner
   restart).
2. **SSH hardening:** key-only login (`PasswordAuthentication no`), no root
   login. Prefer connecting over the tailnet.
3. **Firewall:** `sudo ufw default deny incoming`, allow SSH from the LAN
   subnet and the `tailscale0` interface only. Services listen on `127.0.0.1`
   and are exposed solely through `tailscale serve`.
4. **Tailscale:** install from Tailscale's apt repository, then
   `sudo tailscale up --ssh --advertise-tags=tag:server` (adjust to your policy).
   Set `sudo tailscale set --operator=$USER`. Enable MagicDNS and HTTPS
   certificates in the admin console (already on for the current box).
5. **Lingering:** `loginctl enable-linger $USER`, so `systemctl --user` services
   survive logout and reboot.
6. **Time and swap:** `chrony` for time sync. Install `zram-generator` or leave
   a modest swap file; with 64 GB the system should not swap in normal use, and
   swapping becomes a signal to investigate, as on the old box.
7. **Docker:** from Docker's official apt repository; add your user to the
   `docker` group; set log rotation in `/etc/docker/daemon.json`
   (`{"log-driver":"local"}`).
8. **Monitoring:** keep `box-metrics.timer` and the `/youtube-mining/status`
   page; add SMART health and database-volume free space to the metrics.

## Service migration (non-database)

1. Clone the repositories (`jp_sentence_splits`, `shadowing-analysis-api`) in
   the same relative paths as on the old box, so the units' `%h/projects/...`
   paths work unchanged.
2. Recreate the Python venvs, MFA environment and models. Copy the model caches
   rather than re-downloading where licenses allow.
3. Copy the files listed in Phase 0 (env files, cookies, CLI logins). Use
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

## Self-hosted Supabase

### Stack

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

### Layout on the SSD

```
/srv/supabase/
  compose/          # docker-compose.yml and .env (mode 600), kept out of git
  db/               # Postgres data volume
  storage/          # Storage API file backend
  backups/          # local dump staging (copied offsite, see Backups)
```

### Reachability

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

### Things that will break and must be fixed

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

### Data migration (rehearse first)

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

## Backups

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

## Local AI

Run model servers as `systemd --user` units bound to `127.0.0.1` and exposed (if
at all) with `tailscale serve`. Pin model files by name and checksum.

### Memory budget (64 GB, rough planning only)

| Component | Approx. RAM | Notes |
| --- | --- | --- |
| OS, page cache, Docker | 4-6 GB | Page cache helps Postgres. |
| Supabase stack (trimmed) | 2-4 GB | Postgres `shared_buffers` modest. |
| `shadowing-analysis-api` (MFA) | 3-5 GB | Leaks over a week; keep the restart timer. |
| Whisper large | 3-6 GB | Depends on runtime and precision. |
| LLM | 5-25 GB | Depends on model; see below. |
| Headroom | 15+ GB | Leave it. Do not fill the machine. |

GPU-visible memory counts against the same 64 GB. If the LLM and Whisper run on
the GPU, the BIOS reservation plus GTT limit must cover them, but never
configure the GPU's allowed memory above what the remaining services leave free.

### Whisper

Current state: `shadowing-analysis-api` uses faster-whisper (CTranslate2), and
notes record that word timestamps are disabled in production and that Kotoba
models lack usable word timestamps. See the notes on clip-boundary ASR
experiments before choosing; they are the acceptance data.

Candidate runtimes on this hardware (benchmark all three on a held-out set of
real episodes, measuring real-time factor, memory, and boundary quality):

1. **faster-whisper on the CPU** (int8, 12 cores). Same code as today. The
   baseline to beat. CTranslate2 does not use the AMD iGPU through the usual
   packages.
2. **whisper.cpp with the Vulkan backend** on the 890M. Release 1.8.3 reported
   large speedups on integrated AMD and Intel graphics (reported figures are
   headline-level; verify). Build with `-DGGML_VULKAN=1` from source or use a
   community prebuilt. It runs `large-v3` and `large-v3-turbo`.
3. **CTranslate2 on ROCm.** One community project reports faster-than-real-time
   large-v3 on a Strix Halo iGPU with ROCm. ROCm support for `gfx1150` (the
   890M) is **Unverified** and sources disagree about whether it is supported at
   all; treat as optional and time-box the attempt.

Model candidates: `large-v3`, `large-v3-turbo` (faster, small accuracy cost), and
Japanese-tuned Whisper variants. Judge on your own audio, especially podcast
audio with background music, where past mining runs degraded.

Integration constraint: `analysis-api` must keep returning the same shape of
results. Add the new runtime behind a setting so the old path remains the
fallback. Acceptance: no regression in the clip-boundary experiments, and a
documented real-time factor per episode length.

### Small local LLM (Japanese and English)

Serve with **llama.cpp's `llama-server`** (OpenAI-compatible HTTP API), built
with Vulkan: `cmake -B build -DGGML_VULKAN=ON && cmake --build build -j`
(needs `libvulkan-dev` and a shader compiler such as `glslc`). Vulkan is the
lower-risk backend on this GPU: ROCm support for the 890M is unconfirmed, and
published comparisons are on the sibling Strix Halo chip with mixed results.
Compare backends yourself with `llama-bench`.

Candidates, from search results (a mix of benchmarks and blog posts; none
tested on this machine):

| Model | Size class | Notes |
| --- | --- | --- |
| PLaMo 3 Translate 8B | 8B dense | Led Japanese-to-English in a 40-system translation benchmark. |
| Hy-MT2 (30B-A3B and a 1.8B variant) | MoE and small | The 30B-A3B scored best English-to-Japanese in the same test; few active parameters suit memory-bandwidth-bound iGPUs. Check license terms. |
| CAT-Translate 0.8B | tiny | Small, offline EN-JA translation; likely a quality floor. |
| Qwen family (2.5 or 3, 7B-14B) | 7-14B dense | General-purpose with strong Japanese; fine-tunes such as VNTL exist for translation. |

Quantization: start at Q4_K_M or Q5_K_M GGUF files. Model sizes at Q4 are roughly
0.6 GB per billion parameters, so an 8B model is about 5 GB and a 30B MoE about
18 GB. Verify actual file sizes.

How it plugs into the app: the mining wizard and assist features call backends
listed in `MINING_ASSIST_BACKENDS` (currently `claude,opencode`) through the
queue and worker described in [DEFERRED_ASSIST_QUEUE.md](DEFERRED_ASSIST_QUEUE.md).
Add the local server as an additional backend and judge it with the process in
[ASSIST_MODEL_EVAL_PLAN.md](ASSIST_MODEL_EVAL_PLAN.md) against your own book
sentences. Likely good fits: translation drafts, segmentation suggestions,
bulk glossing. Tasks that need judgment (grammar explanation quality, ambiguity
notes) stay on the stronger hosted models unless the evaluation shows
otherwise. Book sentences are acceptable for evaluation per your notes; no
personal data goes to any external provider.

## Cutover checklist

1. [ ] Egress source measured; decision to proceed recorded.
2. [ ] BIOS updated; settings photographed; burn-in clean.
3. [ ] Ubuntu installed; Vulkan shows the 890M (not `llvmpipe`).
4. [ ] Tailscale up, tagged, HTTPS enabled; SSH key-only; firewall on.
5. [ ] Non-database services running on the X1 and tested from the phone on
       cellular. Old box still serving production.
6. [ ] R2 gateway decision made and implemented (see above).
7. [ ] Supabase stack up; migrations clean; `npm run test:pg` green; rehearsal
       restore verified.
8. [ ] Backups running and one restore drill passed.
9. [ ] Freeze, final dump and restore, object copy, env and secret changes,
       deploy, sign in on every device, sync round trip on each, using
       [supabase-manual-test-checklist.md](supabase-manual-test-checklist.md).
10. [ ] One clean week; then pause the hosted project; later delete it.
11. [ ] Remove the old node from the tailnet, rename the X1 if reusing the old
        name, then cancel the Hetzner rental after a final copy of anything not
        yet moved. Keep the overlap period in the budget.
12. [ ] Update STATUS, ARCHITECTURE, AI_OVERVIEW and ROADMAP per the docs
        guidance. Do not mark anything shipped until it has been done and
        verified.

## Risks

- Home-server uptime depends on residential power and internet. The app works
  offline, but sync stops until the box returns.
- Single machine, single disk: backups must be proven before cutover.
- Tailnet-only access means any device without Tailscale running does not sync.
- The iGPU's driver stack is new; ROCm may never be practical on it. Vulkan is
  the plan, and CPU is the fallback.
- Hosted-key and session invalidation forces one re-login per device.
- GitHub Actions and Cloudflare Workers cannot reach a tailnet-only service
  without the changes listed above.

## Open questions

- What is actually consuming the hosted egress?
- R2 gateway: move reference audio to the X1, or run a local gateway?
- Offsite backup target and budget until the NAS arrives.
- Do you also want the X2 configured, and for what role?
- Whether to keep Studio running on the X1.

## Sources

- [EVO-X1 Pro with HX 470 and OCuLink (Igor's Lab)](https://www.igorslab.de/en/gmktec-evo-x1-pro-mini-pc-ryzen-ai-9-hx-470-radeon-890m-oculink/),
  [TechRadar](https://techradar.com/pro/gmktec-launches-the-new-evo-x1-pro-mini-pc-with-ryzen-ai-9-hx-470-and-oculink-and-it-already-has-an-early-bird-deal)
  and [Guru3D](https://guru3d.com/story/gmktec-refreshes-evox1-pro-mini-pc-with-amd-ryzen-ai-9-hx-470/)
- [HX 470 versus HX 370 (Notebookcheck)](https://www.notebookcheck.net/Ryzen-AI-9-HX-470-vs-Ryzen-AI-9-HX-370-More-expensive-but-barely-any-faster.1327087.0.html)
  and [Ubuntu 26.04 on an HX 470 mini PC (Phoronix)](https://phoronix.com/review/bosgame-vta-439)
- [GMKtec EVO-X1 review (Liliputing)](https://liliputing.com/gmktec-evo-x1-review-mini-pc-shows-big-performance-can-come-from-small-packages/)
  and [Notebookcheck's review](https://www.notebookcheck.net/GMKtec-EVO-X1-mini-PC-review-New-boxy-design-with-Oculink-and-Ryzen-AI-9.961452.0.html)
- [Qubes OS hardware report for the EVO-X1](https://forum.qubes-os.org/t/hcl-gmktec-nucbox-evo-x1-mini-pc-amd-ryzen-ai-9-hx-370-w-radeon-890m/31755)
- [UMA size discussion (Framework community)](https://community.frame.work/t/bios-feature-request-add-ability-to-specify-uma-size-on-amd-apus/41930)
- [Linux UMA carveout sysfs on a Radeon 890M system (Linux Links)](https://www.linuxlinks.com/bosgame-vta-439-mini-pc-linux-gpu-memory-sysfs/)
- [Ubuntu on the EVO-X2 (zenn.dev)](https://zenn.dev/nabe2030/articles/3a00431db065a1)
- [llama.cpp ROCm vs Vulkan on Strix Halo (Phoronix)](https://www.phoronix.com/review/lemonade-vulkan-rocm/3)
- [Radeon 890M Windows vs Linux notes (DEV Community)](https://dev.to/lanternproton/windows-vs-linux-for-local-ai-my-radeon-890m-has-96gb-of-ram-but-windows-only-lets-me-use-35gb-39ln)
- [whisper.cpp project](https://github.com/ggml-org/whisper.cpp) and
  [whisper.cpp 1.8.3 iGPU speedup (Phoronix)](https://phoronix.com/news/whisper-cpp-1.8.3-12x-perf)
- [Whisper ROCm project](https://github.com/davidguttman/whisper-rocm)
- [40-system translation benchmark (Towards Data Science)](https://towardsdatascience.com/i-tested-40-translation-systems-local-llms-kept-up-until-the-hard-cases/)
  and [local LLM guide (Classmethod)](https://dev.classmethod.jp/en/articles/local-llm-guide-2026-summer/)
