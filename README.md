<p align="center">
  <img src="assets/banner.png" alt="Echo Music · Lossless Extension" width="100%">
</p>

<p align="center">
  A self-hosted lossless & universal audio addon for <strong>BitChord</strong> and <strong>Echo Music</strong>, configured to work on <strong>all devices</strong> (including Bluetooth SBC/AAC and phone speakers without native lossless output).
</p>

## Overview

BitChord Lossless Extension resolves audio streams across multiple upstream providers in parallel, serving whichever responds first. Compared to standard lossless-only setups, this fork explicitly sets:

- `"checkValidLossless": 0` — allows playback in **BitChord** on **any device/output** (including devices without lossless output support such as phone speakers or standard SBC/AAC Bluetooth headphones).
- `"allowDownloads": 1` — enables offline downloads directly in BitChord.
- Quality tiers `lossless` (FLAC), `high` (MP3 320 kbps), and `low` (MP3) selectable right inside BitChord's addon settings.

> **Note:** Based on [EchoMusicApp/lossless-extension](https://github.com/EchoMusicApp/lossless-extension). This addon relies on third-party upstream providers whose availability may vary over time.

## Quick Setup

### 1. Deploy to Cloudflare Workers *(Recommended — 24-bit Hi-Res FLAC + Tidal + MP3 320/128)*

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/RaulKong878/bitchord-lossless-extension)

Cloudflare Workers (free tier, 100k req/day) works directly with `music-api.gdstudio.xyz` (24-bit Hi-Res FLAC + 16-bit FLAC + MP3 320/128) and auto-discovers live Tidal `hifi-api` instances from `sources.json` (plus optional `TIDAL_HIFI_BASE_URL`).

Or deploy to Vercel (use custom `GDSTUDIO_BASE_URL` / `TIDAL_HIFI_BASE_URL` if a public upstream blocks AWS IPs):

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/RaulKong878/bitchord-lossless-extension&project-name=bitchord-lossless-extension&repository-name=bitchord-lossless-extension&env=QOBUZ_ID_SECRET&envDescription=A%20long%20random%20secret%20used%20to%20sign%20track%20IDs.%20Generate%20one%20with%20openssl%20rand%20-hex%2032&envLink=https://github.com/RaulKong878/bitchord-lossless-extension%23configuration)

Configure the required environment variable during deployment:

| Variable | Required | Description |
| :--- | :---: | :--- |
| `QOBUZ_ID_SECRET` | Yes | 32-byte secret used to sign track IDs. Generate via `openssl rand -hex 32`. |

All other provider settings include preconfigured defaults.

### 2. Copy Deployment URL

From your Vercel project dashboard, copy the production deployment URL (e.g. `https://bitchord-lossless-extension.vercel.app`). Do not append `/search` or `/stream` paths.

### 3. Connect to BitChord / Echo Music

1. Open **BitChord** (or Echo Music).
2. Go to **Settings → Sources → Add an Addon**.
3. Set an addon name (e.g. `BitChord Lossless`) and paste your Vercel deployment URL into **Server URL**.
4. Pick your preferred quality (`Lossless (FLAC)`, `High (MP3 320)`, or `Low (MP3)`), save, and enable the addon.

## Configuration

Custom upstream URLs and provider modes can be customized using environment variables:

```dotenv
# Required
QOBUZ_ID_SECRET=                   # generate with: openssl rand -hex 32

# Optional (defaults shown)
QOBUZ_PROVIDER=multi               # multi | tidal | gdstudio | qobuzdl | http | stub
TIDAL_HIFI_BASE_URL=               # optional comma-separated Tidal hifi-api URL(s)
LOSSLESS_SOURCES_URL=https://raw.githubusercontent.com/kipavy/spotube-plugin-lossless-sources/main/sources.json
GDSTUDIO_BASE_URL=https://music-api.gdstudio.xyz
GDSTUDIO_SOURCE=netease
QOBUZ_UPSTREAM_BASE_URL=https://qobuz-dll.foreyou.workers.dev
LASTBABE_BASE_URL=https://lastbabe.velixir.run
MONOCHROME_BASE_URL=https://tracks.monochrome.st
DEEZER_BASE_URL=https://dzr.tabs-vs-spaces.wtf
ELJOHNZC_BASE_URL=https://eljohnzc-addon.de.deplexo.com/4433c7caff7fd070309e
INSTABLE_BASE_URL=https://instable.arcod.xyz
```

### Provider Routing

Providers can be queried collectively or routed individually using path prefixes:

| Route Prefix | Provider | Target Quality |
| :---: | :--- | :--- |
| `/` *(root)* | Blended Multi (Tidal Hi-Res/Atmos + NetEase 24-bit Hi-Res FLAC + SoundCloud Mixes) | 24-bit/192kHz Hi-Res FLAC → Atmos → 16-bit FLAC → 320/192/128/64 kbps |
| `/sc` | SoundCloud · Mixes & Tracks (isolated) | AAC 160k / MP3 128k / Opus (full mixes & exclusives) |
| `/t` | Tidal Hi-Res & Dolby Atmos (`hifi-api`, BTS + DASH) | 24-bit/192kHz Hi-Res FLAC / Dolby Atmos / Lossless |
| `/g` | GDStudio NetEase (isolated, exact durations + FLAC header probe) | 24-bit Hi-Res FLAC / 16-bit FLAC / MP3 320 / 192 / 128 |
| `/a` | Qobuz-DL | Lossless |
| `/b` | LastBabe | Lossless |
| `/c` | Monochrome | FLAC |
| `/d` | Deezer | High / Low |
| `/e` | Eljohnzc | Lossless |
| `/f` | Instable | Lossless |

Each route exposes standard addon endpoints:
- `GET /manifest.json`
- `GET /search?q=<query>&quality=<quality>`
- `GET /stream/:id`

## Local Development

Requires Node.js 20 or higher.

```bash
# Install dependencies
npm install

# Start local dev server
npm run dev

# Run test suite and build
npm test
npm run build
```

Example requests:

```bash
# Addon manifest
curl http://localhost:3000/manifest.json

# Search
curl "http://localhost:3000/search?q=kind+of+blue&quality=LOSSLESS"

# Stream metadata
curl -i "http://localhost:3000/stream/<track_id>?quality=LOSSLESS"
```

## Legal & Disclaimer

- **No Media Stored:** This server operates strictly as a real-time metadata resolver and stream redirector. No audio files or streams are cached, downloaded, or stored on this server.
- **Host Responsibility:** Users deploying and hosting this software are solely responsible for compliance with applicable local laws, regulations, and third-party terms of service.
- **Availability:** This project is maintained on a best-effort community basis. Upstream provider endpoints may change or go offline without notice; fixes are developed to restore streaming as quickly as possible.
- **Disclaimer:** This is an independent, community-driven project not affiliated with, endorsed by, or sponsored by Qobuz, Deezer, JioSaavn, or any upstream service providers.

## Credits

All source files and provider implementations provided by [Silly Kat](https://github.com/KATx-dev).

## License

Licensed under the [GNU General Public License v3.0](LICENSE).
