# Setting up the GMKtec EVO-X1 Pro (Ubuntu Server 26.04 LTS)

Status: **plan only.** Nothing here has been run on the machine. Written
2026-12-27 before the hardware arrived and re-homed 2026-12-28. Facts about the
hardware, drivers and models come from web searches (listed under
[Sources](#sources)) and are marked **Unverified** where no source confirmed them
on this exact machine. Re-check every command against current vendor and project
documentation before running it.

Scope: the machine only (firmware, operating system, base hardening, local
Whisper and language models). What runs on it, and how the app moves onto it, is
decided elsewhere: the new-system plan is [REBUILD_AND_MIGRATION.md](REBUILD_AND_MIGRATION.md), and
[SELF_HOSTED_SUPABASE_MIGRATION.md](SELF_HOSTED_SUPABASE_MIGRATION.md) holds the
Supabase feature audit and stopgap. Related:
[ASSIST_MODEL_EVAL_PLAN.md](ASSIST_MODEL_EVAL_PLAN.md),
[../server/youtube-mining/README.md](../server/youtube-mining/README.md).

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
    2 TB drive uses one, leaving a free slot (a local backup disk; see the new-system plan).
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
     physical access can read the disk. Encrypt the backups instead.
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

## Local AI

Run model servers as `systemd --user` units bound to `127.0.0.1` and exposed (if
at all) with `tailscale serve`. Pin model files by name and checksum.

### Memory budget (64 GB, rough planning only)

| Component | Approx. RAM | Notes |
| --- | --- | --- |
| OS, page cache, Docker | 4-6 GB | Page cache helps Postgres. |
| Supabase stack (trimmed, only if self-hosted) | 2-4 GB | Postgres `shared_buffers` modest. |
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
