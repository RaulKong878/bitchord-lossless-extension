import { TtlCache } from "../cache.js";
const SC_API = "https://api-v2.soundcloud.com";
const CLIENT_ID_TTL_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/**
 * Full SoundCloud public catalog & streaming provider (DJ mixes, remixes,
 * bootlegs, underground tracks not available on YouTube Music or Spotify).
 *
 * - Auto-discovers and caches the public anonymous SoundCloud web `client_id`
 *   (or uses optional `SOUNDCLOUD_CLIENT_ID` env var).
 * - Filters out 30-second Go+ preview snips (`policy === "SNIP"` / `snipped`).
 * - Returns exact track duration (seconds) & 500x500 artwork so BitChord's
 *   Addons Search, playback, and offline downloads work seamlessly.
 * - Ranks streams highest quality first (progressive / AAC 160k HLS → MP3 128k → AAC 96k / Opus).
 */
export class SoundCloudProvider {
    config;
    fetchFn;
    trackCache = new TtlCache(10 * 60 * 1000);
    clientId;
    clientIdExpiresAt = 0;
    resolvingClientId;
    constructor(config, options) {
        this.config = config;
        this.fetchFn = options?.fetchFn ?? fetch;
        const configured = options?.clientId ?? config.soundCloudClientId;
        if (configured) {
            this.clientId = configured;
            this.clientIdExpiresAt = Date.now() + 365 * 24 * 60 * 60 * 1000;
        }
    }
    async search(query, quality, _atmos) {
        const cid = await this.ensureClientId();
        if (!cid)
            return [];
        const payload = await this.scGetJson(`search/tracks?q=${encodeURIComponent(query)}&limit=20&access=playable`);
        if (!isRecord(payload) || !Array.isArray(payload.collection))
            return [];
        const tracks = [];
        for (const raw of payload.collection) {
            if (!isRecord(raw))
                continue;
            if (raw.policy === "SNIP")
                continue;
            const transcodings = extractTranscodings(raw);
            if (transcodings.length === 0)
                continue;
            const id = typeof raw.id === "number" || typeof raw.id === "string"
                ? String(raw.id)
                : "";
            const title = typeof raw.title === "string" ? raw.title.trim() : "";
            if (!id || !title)
                continue;
            const user = isRecord(raw.user) ? raw.user : undefined;
            const artist = user && typeof user.username === "string" && user.username.trim()
                ? user.username.trim()
                : undefined;
            const durMs = typeof raw.full_duration === "number" && raw.full_duration > 0
                ? raw.full_duration
                : typeof raw.duration === "number" && raw.duration > 0
                    ? raw.duration
                    : 0;
            const duration = durMs > 0 ? Math.round(durMs / 1000) : undefined;
            const rawArt = typeof raw.artwork_url === "string" && raw.artwork_url.trim()
                ? raw.artwork_url.trim()
                : user && typeof user.avatar_url === "string"
                    ? user.avatar_url.trim()
                    : undefined;
            const artworkURL = rawArt ? upgradeArtwork(rawArt) : undefined;
            const trackAuthorization = typeof raw.track_authorization === "string"
                ? raw.track_authorization
                : undefined;
            this.trackCache.set(id, { id, trackAuthorization, transcodings });
            const top = rankTranscodings(transcodings, quality)[0];
            const topFmt = top ? formatOf(top) : "aac";
            const topKbps = top ? bitrateOf(top) : 128;
            // Report exact real codec + bitrate (e.g. "AAC 160kbps", "AAC 96kbps", "MP3 128kbps", "OPUS 64kbps")
            // so BitChord never stamps fake Hi-Res, Lossless, Atmos, or High Quality onto low-bitrate streams.
            tracks.push({
                upstreamId: id,
                title,
                artist,
                album: "SoundCloud",
                duration,
                artworkURL,
                format: topFmt,
                audioQuality: `${topFmt.toUpperCase()} ${topKbps}kbps`,
            });
        }
        return tracks;
    }
    async getStream(trackId, quality, _atmos) {
        if (!/^\d+$/.test(trackId))
            return null;
        const cid = await this.ensureClientId();
        if (!cid)
            return null;
        let cached = this.trackCache.get(trackId);
        if (!cached) {
            const raw = await this.scGetJson(`tracks/${encodeURIComponent(trackId)}`);
            if (!isRecord(raw) || raw.policy === "SNIP")
                return null;
            const transcodings = extractTranscodings(raw);
            if (transcodings.length === 0)
                return null;
            cached = {
                id: trackId,
                trackAuthorization: typeof raw.track_authorization === "string"
                    ? raw.track_authorization
                    : undefined,
                transcodings,
            };
            this.trackCache.set(trackId, cached);
        }
        const candidates = rankTranscodings(cached.transcodings, quality);
        for (const candidate of candidates) {
            const resolvedUrl = await this.resolveTranscoding(candidate, cached);
            if (!resolvedUrl)
                continue;
            const fmt = formatOf(candidate);
            const bitrateKbps = bitrateOf(candidate);
            const isHls = candidate.protocol === "hls";
            return {
                url: resolvedUrl,
                format: fmt,
                codec: fmt === "opus" ? "opus" : fmt === "mp3" ? "mp3" : "aac",
                container: fmt === "opus" ? "ogg" : fmt === "mp3" ? "mp3" : "mp4",
                manifest: isHls ? "hls" : "none",
                encrypted: false,
                audioMode: "STEREO",
                quality: `SoundCloud · ${fmt.toUpperCase()} ${bitrateKbps} kbps${isHls ? " (HLS)" : ""}`,
                bitrate: bitrateKbps * 1000,
            };
        }
        return null;
    }
    async resolveTranscoding(transcoding, track) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const cid = await this.ensureClientId(attempt > 0);
            if (!cid)
                return null;
            const url = new URL(transcoding.url);
            url.searchParams.set("client_id", cid);
            if (track.trackAuthorization) {
                url.searchParams.set("track_authorization", track.trackAuthorization);
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.min(this.config.requestTimeoutMs, 5000));
            try {
                const response = await this.fetchFn(url, {
                    headers: { accept: "application/json", "user-agent": USER_AGENT },
                    signal: controller.signal,
                });
                if ((response.status === 401 || response.status === 403) && attempt === 0) {
                    this.invalidateClientId();
                    continue;
                }
                if (!response.ok)
                    return null;
                const body = (await response.json());
                if (isRecord(body) &&
                    typeof body.url === "string" &&
                    /^https:\/\//i.test(body.url)) {
                    return body.url;
                }
                return null;
            }
            catch {
                return null;
            }
            finally {
                clearTimeout(timer);
            }
        }
        return null;
    }
    async scGetJson(path) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const cid = await this.ensureClientId(attempt > 0);
            if (!cid)
                return null;
            const sep = path.includes("?") ? "&" : "?";
            const url = `${SC_API}/${path}${sep}client_id=${encodeURIComponent(cid)}`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.min(this.config.requestTimeoutMs, 5000));
            try {
                const response = await this.fetchFn(url, {
                    headers: { accept: "application/json", "user-agent": USER_AGENT },
                    signal: controller.signal,
                });
                if ((response.status === 401 || response.status === 403) && attempt === 0) {
                    this.invalidateClientId();
                    continue;
                }
                if (!response.ok)
                    return null;
                return await response.json();
            }
            catch {
                return null;
            }
            finally {
                clearTimeout(timer);
            }
        }
        return null;
    }
    invalidateClientId() {
        this.clientId = undefined;
        this.clientIdExpiresAt = 0;
    }
    async ensureClientId(force = false) {
        if (!force && this.clientId && Date.now() < this.clientIdExpiresAt) {
            return this.clientId;
        }
        if (!this.resolvingClientId) {
            this.resolvingClientId = this.discoverClientId().finally(() => {
                this.resolvingClientId = undefined;
            });
        }
        return this.resolvingClientId;
    }
    async discoverClientId() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4500);
        try {
            const pageResp = await this.fetchFn("https://soundcloud.com/", {
                headers: { "user-agent": USER_AGENT },
                signal: controller.signal,
            });
            if (!pageResp.ok)
                return null;
            const html = await pageResp.text();
            const inlineMatch = html.match(/["']?client_id["']?\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/);
            if (inlineMatch?.[1]) {
                this.clientId = inlineMatch[1];
                this.clientIdExpiresAt = Date.now() + CLIENT_ID_TTL_MS;
                return this.clientId;
            }
            const scriptUrls = [
                ...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
            ].map((m) => m[1]);
            const tail = scriptUrls.slice(-6).reverse();
            // Probe tail bundles in parallel so client_id discovery takes ~150ms instead of sequential seconds.
            const results = await Promise.allSettled(tail.map(async (bundleUrl) => {
                const resp = await this.fetchFn(bundleUrl, {
                    headers: { "user-agent": USER_AGENT },
                    signal: controller.signal,
                });
                if (!resp.ok)
                    return null;
                const js = await resp.text();
                const m = js.match(/["']?client_id["']?\s*[:=]\s*["']([a-zA-Z0-9]{32})["']/) ??
                    js.match(/client_id=([a-zA-Z0-9]{32})/);
                return m?.[1] ?? null;
            }));
            for (const r of results) {
                if (r.status === "fulfilled" && r.value) {
                    this.clientId = r.value;
                    this.clientIdExpiresAt = Date.now() + CLIENT_ID_TTL_MS;
                    return this.clientId;
                }
            }
            return null;
        }
        catch {
            return null;
        }
        finally {
            clearTimeout(timer);
        }
    }
}
function extractTranscodings(raw) {
    const media = isRecord(raw.media) ? raw.media : undefined;
    const list = media && Array.isArray(media.transcodings) ? media.transcodings : [];
    const out = [];
    for (const item of list) {
        if (!isRecord(item) || typeof item.url !== "string" || !item.url)
            continue;
        if (item.snipped === true)
            continue;
        const preset = typeof item.preset === "string" ? item.preset : "";
        if (/preview/i.test(preset))
            continue;
        const fmt = isRecord(item.format) ? item.format : undefined;
        const protocol = fmt?.protocol;
        if (protocol !== "progressive" && protocol !== "hls")
            continue;
        const mimeType = typeof fmt?.mime_type === "string" ? fmt.mime_type : "";
        // Skip encrypted or adaptive ABR master playlists when concrete codecs exist
        if (mimeType.includes("mpegurl") && preset === "abr_sq")
            continue;
        out.push({
            url: item.url,
            preset,
            quality: typeof item.quality === "string" ? item.quality : "sq",
            snipped: false,
            protocol,
            mimeType,
        });
    }
    return out;
}
function rankTranscodings(transcodings, quality) {
    const wantLow = quality === "LOW" || quality === "LOWEST";
    return [...transcodings].sort((a, b) => {
        const scoreA = scoreTranscoding(a, wantLow);
        const scoreB = scoreTranscoding(b, wantLow);
        return scoreB - scoreA;
    });
}
function scoreTranscoding(t, wantLow) {
    const br = bitrateOf(t);
    const isProgressive = t.protocol === "progressive";
    const fmt = formatOf(t);
    if (wantLow) {
        // Smallest clean stream first for Low/Minimum tiers
        return (isProgressive ? 15 : 0) + (200 - Math.min(200, br));
    }
    // Highest fidelity first: HQ AAC 256/160 > Progressive MP3 128 > HLS MP3 128 > AAC 96 > Opus 64
    let score = br * 2;
    if (t.quality === "hq")
        score += 120;
    if (isProgressive)
        score += 80;
    if (fmt === "aac")
        score += 30;
    else if (fmt === "mp3")
        score += 15;
    return score;
}
function formatOf(t) {
    const combined = `${t.preset} ${t.mimeType}`.toLowerCase();
    if (combined.includes("aac") || combined.includes("mp4"))
        return "aac";
    if (combined.includes("opus") || combined.includes("ogg"))
        return "opus";
    return "mp3";
}
function bitrateOf(t) {
    const m = t.preset.match(/_(\d+)k/i);
    if (m)
        return Number(m[1]);
    const fmt = formatOf(t);
    if (fmt === "aac")
        return t.quality === "hq" ? 256 : 160;
    if (fmt === "opus")
        return 64;
    return 128;
}
function upgradeArtwork(url) {
    return url
        .replace(/^http:\/\//i, "https://")
        .replace(/-large(\.[a-z]+)$/i, "-t500x500$1");
}
function isRecord(value) {
    return typeof value === "object" && value !== null;
}
