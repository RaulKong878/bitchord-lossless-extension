import { UpstreamError } from "./http.js";
const DEFAULT_BASE_URL = "https://music-api.gdstudio.xyz";
const DEFAULT_SOURCE = "netease";
/**
 * GDStudio public music gateway adapter (NetEase Cloud Music by default).
 * Serves real FLAC (LOSSLESS), MP3 320 kbps (HIGH), and MP3 128 kbps (LOW)
 * without requiring an account, API key, or proof-of-work challenge.
 */
export class GdStudioProvider {
    config;
    baseUrl;
    source;
    fetchFn;
    constructor(config, options) {
        this.config = config;
        this.baseUrl = (options?.baseUrl ??
            config.gdStudioBaseUrl ??
            DEFAULT_BASE_URL).replace(/\/+$/, "");
        this.source = (options?.source ??
            config.gdStudioSource ??
            DEFAULT_SOURCE).trim().toLowerCase();
        this.fetchFn = options?.fetchFn ?? fetch;
    }
    async search(query, quality, _atmos) {
        const body = await this.request({
            types: "search",
            source: this.source,
            name: query,
            count: "20",
            pages: "1",
        });
        if (!Array.isArray(body))
            return [];
        const tracks = [];
        for (const item of body) {
            if (!isRecord(item))
                continue;
            const track = toTrack(item, this.source, quality);
            if (track)
                tracks.push(track);
        }
        return tracks;
    }
    async getStream(trackId, quality, _atmos) {
        if (!trackId.trim())
            return null;
        const bitrates = bitrateLadder(quality);
        for (const br of bitrates) {
            let body;
            try {
                body = await this.request({
                    types: "url",
                    source: this.source,
                    id: trackId,
                    br,
                });
            }
            catch {
                continue;
            }
            if (!isRecord(body))
                continue;
            const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
            if (!rawUrl)
                continue;
            const size = typeof body.size === "number" ? body.size : undefined;
            if (size === 0)
                continue;
            const url = normalizeAudioUrl(rawUrl);
            if (!url)
                continue;
            const reportedBr = Number(body.br) || Number(br) || 0;
            return buildStream(url, reportedBr, quality);
        }
        return null;
    }
    async request(params) {
        const url = new URL("/api.php", `${this.baseUrl}/`);
        for (const [key, value] of Object.entries(params)) {
            url.searchParams.set(key, value);
        }
        let lastError;
        const maxAttempts = Math.max(this.config.upstreamRetries, 1);
        for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), Math.max(this.config.requestTimeoutMs, 8000));
            try {
                const response = await this.fetchFn(url, {
                    headers: { accept: "application/json" },
                    signal: controller.signal,
                });
                let body;
                try {
                    body = await response.json();
                }
                catch {
                    const ct = response.headers.get("content-type") ?? "unknown";
                    throw new UpstreamError(502, `GDStudio returned non-JSON (HTTP ${response.status}, ${ct})`);
                }
                if (!response.ok) {
                    const retryable = response.status === 408 ||
                        response.status === 425 ||
                        response.status === 429 ||
                        response.status >= 500;
                    const error = new UpstreamError(retryable ? 502 : response.status, "GDStudio upstream request failed");
                    if (!retryable || attempt >= maxAttempts)
                        throw error;
                    lastError = error;
                }
                else {
                    return body;
                }
            }
            catch (error) {
                if (error instanceof UpstreamError) {
                    if (error.status !== 502 || attempt >= maxAttempts)
                        throw error;
                    lastError = error;
                }
                else {
                    lastError = error;
                }
            }
            finally {
                clearTimeout(timeout);
            }
            await delay(150 * 2 ** attempt);
        }
        throw lastError instanceof UpstreamError
            ? lastError
            : new UpstreamError(502, "GDStudio upstream request failed");
    }
}
export async function resolveGdStudioArtwork(baseUrl, source, picId, timeoutMs = 6000, fetchFn = fetch) {
    if (!/^[a-z0-9_-]{1,24}$/i.test(source) || !/^[A-Za-z0-9_=-]{1,128}$/.test(picId)) {
        return null;
    }
    const url = new URL("/api.php", `${baseUrl.replace(/\/+$/, "")}/`);
    url.searchParams.set("types", "pic");
    url.searchParams.set("source", source);
    url.searchParams.set("id", picId);
    url.searchParams.set("size", "500");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchFn(url, {
            headers: { accept: "application/json" },
            signal: controller.signal,
        });
        if (!response.ok)
            return null;
        const body = (await response.json());
        if (!isRecord(body) || typeof body.url !== "string")
            return null;
        const normalized = normalizeAudioUrl(body.url.trim());
        return normalized;
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timeout);
    }
}
function bitrateLadder(quality) {
    if (quality === "LOSSLESS")
        return ["999", "740", "320"];
    if (quality === "HIGH")
        return ["320", "192", "128"];
    return ["128", "192"];
}
function normalizeAudioUrl(raw) {
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === "http:") {
            parsed.protocol = "https:";
        }
        if (parsed.protocol !== "https:")
            return null;
        return parsed.toString();
    }
    catch {
        return null;
    }
}
function buildStream(url, reportedBr, requested) {
    const pathname = new URL(url).pathname.toLowerCase();
    const isFlac = pathname.endsWith(".flac") || reportedBr >= 500;
    if (isFlac) {
        // 16-bit / 44.1 kHz stereo PCM caps at 1411.2 kbps; anything above 1411 kbps in FLAC is 24-bit Hi-Res.
        const hiRes = reportedBr > 1411;
        const sampleRate = reportedBr >= 2400 ? 96000 : hiRes ? 48000 : 44100;
        return {
            url,
            format: "flac",
            codec: "flac",
            container: "flac",
            manifest: "none",
            encrypted: false,
            quality: hiRes ? "Hi-Res FLAC (24-bit)" : "FLAC (16-bit)",
            sampleRate,
            bitDepth: hiRes ? 24 : 16,
            bitrate: reportedBr > 0 ? reportedBr * 1000 : undefined,
        };
    }
    const isM4a = pathname.endsWith(".m4a") || pathname.endsWith(".mp4");
    const format = isM4a ? "aac" : "mp3";
    const label = reportedBr > 0
        ? `${format.toUpperCase()} ${reportedBr} kbps`
        : requested === "LOW"
            ? "MP3 128 kbps"
            : "MP3 320 kbps";
    return {
        url,
        format,
        codec: format,
        container: isM4a ? "mp4" : "mp3",
        manifest: "none",
        encrypted: false,
        quality: label,
        bitrate: reportedBr > 0 ? reportedBr * 1000 : undefined,
    };
}
function toTrack(raw, source, quality) {
    const id = raw.url_id ?? raw.id;
    const title = raw.name ?? raw.title;
    if ((typeof id !== "number" && typeof id !== "string") ||
        typeof title !== "string" ||
        !title.trim()) {
        return null;
    }
    const artist = Array.isArray(raw.artist)
        ? raw.artist
            .filter((v) => typeof v === "string" && v.trim().length > 0)
            .join(", ")
        : typeof raw.artist === "string"
            ? raw.artist.trim()
            : undefined;
    const album = typeof raw.album === "string" && raw.album.trim()
        ? raw.album.trim()
        : undefined;
    const picId = typeof raw.pic_id === "string" || typeof raw.pic_id === "number"
        ? String(raw.pic_id).trim()
        : "";
    return {
        upstreamId: String(id),
        title: title.trim(),
        artist: artist || undefined,
        album,
        artworkURL: picId ? `art://${source}/${encodeURIComponent(picId)}` : undefined,
        format: quality === "LOSSLESS" ? "flac" : "mp3",
        audioQuality: quality,
    };
}
function isRecord(value) {
    return typeof value === "object" && value !== null;
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
