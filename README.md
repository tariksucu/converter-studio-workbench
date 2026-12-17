# Converter Studio Self-Hosted Workbench

A lightweight, MIT-licensed, self-hosted file conversion workbench built on pure Node.js 24 with **zero npm runtime dependencies**. It runs completely offline out of the box using built-in tabular engines and standard open-source OS tools, includes an automatic watched-folder daemon for NAS shares, and optionally connects to the [Converter Studio](https://converter.studio) Cloud API to unlock 615 formats.

- **Website:** https://converter.studio
- **Developer Docs:** https://converter.studio/developers
- **License:** MIT

## Highlights

- **Works Immediately with Zero API Key & Zero Internet:**
  - Pure JavaScript RFC-4180 tabular converter (`CSV <-> TSV <-> JSON <-> JSONL`) handling quoted delimiters, embedded newlines, escaped quotes, and full Unicode.
  - Automatic detection of standard open-source OS CLI utilities (`ffmpeg`, `magick`/`convert`, `qpdf`, `pdftotext`, `pandoc`) invoked strictly via `child_process.execFile` with fixed argument arrays inside ephemeral per-job temp directories.
- **Watched-Folder NAS Auto-Converter:**
  - Point `WATCH_INPUT_DIR` and `WATCH_OUTPUT_DIR` at your TrueNAS, Unraid, Umbrel, or Linux directories with a JSON `WATCH_RULES` mapping (for example `{"csv":"json","pdf":"txt","heic":"jpg"}`).
  - Automatically converts newly dropped files without modifying originals, skips already-converted files, ignores hidden/partial download files, and rejects escaping symlinks.
- **Optional Converter Studio Cloud API (615 Formats):**
  - Provide `CONVERTER_STUDIO_API_KEY` via environment variable or enter an in-memory key per request in the Web UI to convert high-fidelity `PDF -> DOCX/XLSX/PPTX`, run multilingual OCR, convert Apple HEIC/RAW photos, compress video, or process e-Invoice and SQL files.
  - Clear in-UI disclosure whenever Cloud mode is selected (`Sends file to converter.studio API (uses credits)`), built-in credit balance check (`GET /v1/account`), and interactive `maxCredits` quote confirmation (`409` handling).
- **Hardened by Default:**
  - Strict Content-Security-Policy (`default-src 'self'`, zero external CDNs, fonts, or telemetry).
  - Runs as non-root `USER 1000:1000` with `read_only: true`, `tmpfs: [/tmp]`, `cap_drop: [ALL]`, and `no-new-privileges:true`.
  - HTTPS enforced on Cloud API base URLs (with `http://127.0.0.1` / `http://localhost` permitted for local testing).

## Quick Start

### Docker

```bash
docker run -d --name converter-studio-workbench \
  --user 1000:1000 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=512m \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  -p 127.0.0.1:8080:8080 \
  converterstudio/workbench:1.0.0
```

Open `http://127.0.0.1:8080` in your browser or check health at `http://127.0.0.1:8080/health`.

### Docker Compose (with Watched Folders)

```bash
mkdir -p data/input data/output
docker compose up -d
```

Edit `docker-compose.yml` to uncomment `WATCH_INPUT_DIR`, `WATCH_OUTPUT_DIR`, `WATCH_RULES`, and (optionally) `CONVERTER_STUDIO_API_KEY`.

### Local Node.js 24 (Zero Dependencies)

```bash
node src/server.mjs
```

By default, local execution binds to `127.0.0.1:8080` (`0.0.0.0:8080` inside containers).

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` (`0.0.0.0` in container) | Bind host address |
| `PORT` | `8080` | HTTP listening port |
| `MAX_UPLOAD_BYTES` | `99614720` (95 MB) | Maximum upload payload size |
| `CONVERTER_STUDIO_API_KEY` | *(empty)* | Optional API key from [converter.studio/account#api-keys](https://converter.studio/account#api-keys) |
| `CONVERTER_STUDIO_BASE_URL` | `https://converter.studio/api` | Cloud API base URL (HTTPS enforced except localhost/127.0.0.1) |
| `WATCH_INPUT_DIR` | *(empty)* | Enable watched folder by setting both input and output paths |
| `WATCH_OUTPUT_DIR` | *(empty)* | Output folder for automatically converted files |
| `WATCH_RULES` | `{"csv":"json","tsv":"csv"}` | JSON map of source extension to target format |
| `WATCH_USE_CLOUD` | `false` | Allow watched folder to fall back to Cloud API when no local tool handles the pair |
| `WATCH_MAX_CREDITS` | `20` | Automatic credit limit per watched-folder Cloud conversion |
| `WATCH_POLL_INTERVAL_MS` | `3000` | Polling interval in milliseconds for watched folders |

## HTTP API Endpoints

- `GET /health` — Health status, version, detected local tools, Cloud API configuration state, and watcher stats.
- `GET /api/capabilities` — Supported local conversions, detected binaries, and watcher status.
- `POST /api/local/convert?to=<fmt>&fileName=<name>` — Offline raw binary conversion (no API key required).
- `GET /api/cloud/formats` — Lists available Converter Studio Cloud API formats (`GET /v1/formats`).
- `GET /api/cloud/account` — Returns account plan and remaining credits (`GET /v1/account`).
- `POST /api/cloud/convert?to=<fmt>&fileName=<name>&maxCredits=20` — Proxies raw binary conversion via `POST /v1/convert` and polls `GET /v1/conversions/:id/result?wait=10` using header `X-Converter-Studio-Client: self-hosted-workbench/1.0.0`.
- `POST /api/cloud/conversions/:id/confirm` — Confirms a `409` quoted Cloud conversion and returns the result file.

## Self-Hosted App Store Templates

Ready-to-deploy templates are included under [`store-templates/`](./store-templates/):

- **Dokploy:** `store-templates/dokploy/`
- **TrueNAS SCALE:** `store-templates/truenas/`
- **Unraid Community Applications:** `store-templates/unraid/`
- **YunoHost (packaging_format 2):** `store-templates/yunohost/`
- **Umbrel (umbrelOS):** `store-templates/umbrel/`
- **DigitalOcean (App Platform & 1-Click Droplet):** `store-templates/digitalocean/`

## Development & Testing

```bash
# Run full automated test suite (local tabular, CLI, mock Cloud API, watcher, all 6 store templates)
node --test test/workbench.test.mjs

# Build standalone MIT release archive
npm run pack:release
```

## Security & Privacy

- Zero external scripts, fonts, stylesheets, or telemetry beacons in the Web UI.
- API keys passed via `X-Api-Key` or `CONVERTER_STUDIO_API_KEY` are never written to logs or persisted in browser `localStorage`.
- User filenames are validated against path traversal and shell metacharacters, and OS CLI binaries are executed via `execFile` using isolated temp directories with fixed internal filenames.
- Cloud API polling enforces same-origin `Location` checks so credentials can never be redirected to a third-party host.

## License

MIT — see [LICENSE](./LICENSE). Built for the [Converter Studio](https://converter.studio) developer ecosystem ([API docs](https://converter.studio/developers)).
