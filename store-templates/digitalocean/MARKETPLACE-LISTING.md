# DigitalOcean Marketplace Vendor Listing — Converter Studio Workbench

## Listing Metadata
- **App Name:** Converter Studio Workbench
- **Vendor Name:** Converter Studio
- **Vendor Website:** https://converter.studio
- **Developer Documentation:** https://converter.studio/developers
- **Support URL:** https://converter.studio/support
- **Source Repository:** https://github.com/tariksucu/converter-studio-workbench
- **License:** MIT
- **Category:** Developer Tools / Utilities
- **Deployment Options:** DigitalOcean App Platform (`app-spec.yaml`) & 1-Click Droplet (`cloud-init.yml`)

## Short Summary (140 chars)
Self-hosted file conversion server on DigitalOcean. Run offline with local engines and watched folders, or unlock 615 formats via Cloud API.

## Full Overview (Unique to DigitalOcean Marketplace)
Deploy **Converter Studio Workbench** on a DigitalOcean Droplet or App Platform service in minutes to give your engineering team, agency, or internal apps a dedicated file conversion endpoint with a clean web UI.

Built on minimal Node.js 24 with zero npm runtime dependencies and hardened container isolation (`read_only`, non-root `1000:1000`, `cap_drop: ALL`), the Workbench starts immediately with **no API key required**:

- **Local Offline Engines:** Lossless RFC-4180 `CSV <-> TSV <-> JSON <-> JSONL` conversion plus bundled open-source `ffmpeg`, `qpdf`, and `poppler-utils` (`pdftotext`) executed in ephemeral per-job sandboxes.
- **Automated Drop-Folder Pipeline (Droplet):** Drop files into `/var/lib/converter-studio/input` over SFTP or rsync and collect converted outputs from `/var/lib/converter-studio/output` without touching originals.
- **Optional 615-Format Cloud Expansion:** Add a `CONVERTER_STUDIO_API_KEY` from [converter.studio](https://converter.studio) (either in App Platform secrets or `/etc/converter-studio-workbench.env`) to convert PDF to DOCX/XLSX/PPTX, run multilingual OCR, handle HEIC/RAW photos, compress videos, and process e-Invoice or SQL files.
- **Strict Security Defaults:** Enforces a strict `'self'` Content-Security-Policy, zero third-party CDNs or analytics, and explicit credit-usage disclosures before sending any file to the Cloud API.

## Getting Started After Deployment

### DigitalOcean App Platform
1. Import `app-spec.yaml` via the DigitalOcean control panel or `doctl apps create --spec store-templates/digitalocean/app-spec.yaml`.
2. Verify health at `https://<your-app-domain>/health`.
3. Optionally configure `CONVERTER_STUDIO_API_KEY` in **Settings -> App-Level Environment Variables** (marked as Encrypted).

### DigitalOcean 1-Click Droplet
1. Visit `http://<droplet-ip>:8080` (or place a TLS reverse proxy such as Caddy or Nginx in front of port `8080`).
2. Check service status: `systemctl status converter-studio-workbench`.
3. To enable Cloud API formats, edit `/etc/converter-studio-workbench.env`, add `CONVERTER_STUDIO_API_KEY=...`, and run `systemctl restart converter-studio-workbench`.

## Recommended Sizing
- **Light tabular & PDF workloads:** Basic Droplet (1 vCPU / 1 GB RAM) or App Platform `apps-s-1vcpu-0.5gb`.
- **Concurrent FFmpeg audio/video transcoding:** Regular CPU Droplet (2 vCPU / 4 GB RAM).
