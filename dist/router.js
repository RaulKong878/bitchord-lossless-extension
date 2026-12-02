import { loadConfig } from "./config.js";
import { homePage } from "./home.js";
import { TtlCache } from "./cache.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { normalizeTrack, streamResponse, upstreamIdFromPublicId, } from "./normalize.js";
import { createProvider, createSourceProvider } from "./providers/index.js";
import { resolveGdStudioArtwork } from "./providers/gdstudio.js";
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
};
const manifests = {
    root: {
        id: "com.echomusic.lossless",
        name: "BitChord Hi-Res & Lossless",
        version: "1.3.0",
    },
    tidal: {
        id: "com.EchoMusic.qobuz.tidal",
        name: "Tidal Hi-Res",
        version: "1.3.0",
    },
    gdstudio: {
        id: "com.EchoMusic.qobuz.gdstudio",
        name: "GDStudio NetEase Hi-Res",
        version: "1.3.0",
    },
    qobuzdl: {
        id: "com.EchoMusic.qobuz.qobuzdl",
        name: "Qobuz-DL",
        version: "1.3.0",
    },
    lastbabe: {
        id: "com.EchoMusic.qobuz.lastbabe",
        name: "LastBabe",
        version: "1.3.0",
    },
    monochrome: {
        id: "com.EchoMusic.qobuz.monochrome",
        name: "Monochrome Lossless",
        version: "1.3.0",
    },
    deezer: {
        id: "com.EchoMusic.qobuz.deezer",
        name: "Deezer Fallback",
        version: "1.3.0",
    },
    eljohnzc: {
        id: "com.EchoMusic.qobuz.eljohnzc",
        name: "Eljohnzc Lossless",
        version: "1.3.0",
    },
    instable: {
        id: "com.EchoMusic.qobuz.instable",
        name: "Instable Lossless",
        version: "1.3.0",
    },
};
export function parseQuality(value) {
    const normalized = (value ?? "LOSSLESS").trim().toUpperCase();
    if (normalized === "LOSSLESS" ||
        normalized === "HI_RES_LOSSLESS" ||
        normalized === "HIRES_LOSSLESS" ||
        normalized === "FLAC" ||
        normalized === "HIRES" ||
        normalized === "MAX")
        return "LOSSLESS";
    if (normalized === "HIGH" || normalized === "320" || normalized === "MP3")
        return "HIGH";
    if (normalized === "LOW" || normalized === "128")
        return "LOW";
    throw badRequest("quality must be LOSSLESS, HIGH, or LOW");
}
function jsonResponse(status, body, headers = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            ...headers,
        },
    });
}
function buildSearchQueries(params) {
    const q = params.get("q")?.trim() ?? "";
    const title = params.get("title")?.trim() ?? "";
    const artist = params.get("artist")?.trim() ?? "";
    const titleArtist = [title, artist].filter(Boolean).join(" ");
    return [
        ...new Set([q, titleArtist, title].filter((value) => value.length > 0)),
    ];
}
function hydrateArtworkUrl(track, origin) {
    if (!track.artworkURL?.startsWith("art://"))
        return track;
    const suffix = track.artworkURL.slice("art://".length);
    return {
        ...track,
        artworkURL: `${origin}/art/${suffix}`,
    };
}
function resolveRequestOrigin(request) {
    const protoHeader = request.headers.get("x-forwarded-proto");
    const hostHeader = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
    if (hostHeader) {
        const proto = protoHeader?.split(",")[0]?.trim() || "https";
        const host = hostHeader.split(",")[0]?.trim();
        if (host)
            return `${proto}://${host}`;
    }
    const parsed = new URL(request.url);
    return parsed.origin;
}
export function createApp(env = {}, overrides) {
    const config = overrides?.config ?? loadConfig(env);
    const routes = [];
    const artworkCache = new TtlCache(24 * 60 * 60 * 1000);
    const dashStore = new TtlCache(15 * 60 * 1000);
    const get = (pattern, handler) => {
        routes.push({ pattern, handler });
    };
    get(/^\/$/, async () => {
        return new Response(homePage, {
            status: 200,
            headers: {
                ...CORS_HEADERS,
                "Content-Type": "text/html; charset=utf-8",
            },
        });
    });
    get(/^\/health$/, async () => jsonResponse(200, { ok: true }));
    get(/^\/art\/([a-z0-9_-]+)\/([^/]+)$/, async (_q, [source, rawPicId]) => {
        const picId = decodeURIComponent(rawPicId ?? "");
        const cacheKey = `${source}:${picId}`;
        let resolved = artworkCache.get(cacheKey);
        if (!resolved) {
            const fetched = await resolveGdStudioArtwork(config.gdStudioBaseUrl ?? "https://music-api.gdstudio.xyz", source ?? "netease", picId, config.requestTimeoutMs);
            if (!fetched)
                throw notFound("artwork not found");
            artworkCache.set(cacheKey, fetched);
            resolved = fetched;
        }
        return new Response(null, {
            status: 302,
            headers: {
                ...CORS_HEADERS,
                Location: resolved,
                "Cache-Control": "public, max-age=86400, s-maxage=86400",
            },
        });
    });
    get(/^\/dash\/([A-Za-z0-9_-]+)$/, async (_q, [token]) => {
        const xml = token ? dashStore.get(token) : undefined;
        if (!xml)
            throw notFound("dash manifest expired or not found");
        return new Response(xml, {
            status: 200,
            headers: {
                ...CORS_HEADERS,
                "Content-Type": "application/dash+xml; charset=utf-8",
                "Cache-Control": "private, max-age=600",
            },
        });
    });
    function registerAddon(prefix, provider, manifest) {
        const searchCache = new TtlCache(config.cacheTtlMs);
        get(new RegExp(`^${prefix}/manifest\\.json$`), async () => jsonResponse(200, {
            ...manifest,
            resources: ["search", "stream"],
            allowDownloads: 1,
            checkValidLossless: 0,
            settings: [
                {
                    key: "quality",
                    type: "select",
                    default: "lossless",
                    options: [
                        { label: "Hi-Res / Lossless (FLAC)", value: "lossless" },
                        { label: "High (MP3 320)", value: "high" },
                        { label: "Low (MP3 128)", value: "low" },
                    ],
                },
            ],
        }, { "Cache-Control": "public, max-age=3600, s-maxage=86400" }));
        get(new RegExp(`^${prefix}/search$`), async (params, _p, origin) => {
            const queries = buildSearchQueries(params);
            if (queries.length === 0)
                throw badRequest("q is required");
            const quality = parseQuality(params.get("quality") ?? undefined);
            const atmos = params.get("atmos") ?? "auto";
            const key = `${origin}\u0000${queries.join("\u0001")}\u0000${quality}\u0000${atmos}`;
            const cached = searchCache.get(key);
            if (cached) {
                return jsonResponse(200, { tracks: cached }, {
                    "Cache-Control": "public, max-age=30, s-maxage=300, stale-while-revalidate=600",
                });
            }
            try {
                let tracks = [];
                for (const query of queries) {
                    const rawTracks = await provider.search(query, quality, atmos);
                    tracks = rawTracks.flatMap((track) => {
                        try {
                            const hydrated = hydrateArtworkUrl(track, origin);
                            return [normalizeTrack(hydrated, config.idSecret)];
                        }
                        catch {
                            return [];
                        }
                    });
                    if (tracks.length > 0)
                        break;
                }
                searchCache.set(key, tracks);
                return jsonResponse(200, { tracks }, {
                    "Cache-Control": "public, max-age=30, s-maxage=300, stale-while-revalidate=600",
                });
            }
            catch (error) {
                const stale = searchCache.getStale(key);
                if (stale) {
                    return jsonResponse(200, { tracks: stale, stale: true }, {
                        "Cache-Control": "public, max-age=10, s-maxage=30, stale-while-revalidate=120",
                    });
                }
                throw error;
            }
        });
        get(new RegExp(`^${prefix}/stream/([^/]+)$`), async (params, [rawId], origin) => {
            const quality = parseQuality(params.get("quality") ?? undefined);
            const atmos = params.get("atmos") ?? "auto";
            const id = decodeURIComponent(rawId ?? "");
            if (!/^qobuz_[A-Za-z0-9_-]{10,160}$/.test(id))
                throw notFound("track not found");
            const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
            if (!upstreamId)
                throw notFound("track not available");
            const stream = await provider.getStream(upstreamId, quality, atmos);
            if (!stream)
                throw notFound("track not available");
            const hydratedStream = stream.url.startsWith("dash://")
                ? {
                    ...stream,
                    url: `${origin}/dash/${encodeURIComponent(stream.url.slice("dash://".length))}`,
                }
                : stream;
            let result;
            try {
                result = streamResponse(hydratedStream, quality);
            }
            catch {
                throw notFound("track has no playable rendition");
            }
            return jsonResponse(200, result);
        });
    }
    registerAddon("", createProvider(config, dashStore), manifests.root);
    registerAddon("/t", createSourceProvider(config, "tidal", dashStore), manifests.tidal);
    registerAddon("/g", createSourceProvider(config, "gdstudio", dashStore), manifests.gdstudio);
    registerAddon("/a", createSourceProvider(config, "qobuzdl", dashStore), manifests.qobuzdl);
    registerAddon("/b", createSourceProvider(config, "lastbabe", dashStore), manifests.lastbabe);
    registerAddon("/c", createSourceProvider(config, "monochrome", dashStore), manifests.monochrome);
    registerAddon("/d", createSourceProvider(config, "deezer", dashStore), manifests.deezer);
    registerAddon("/e", createSourceProvider(config, "eljohnzc", dashStore), manifests.eljohnzc);
    registerAddon("/f", createSourceProvider(config, "instable", dashStore), manifests.instable);
    async function fetchHandler(request) {
        try {
            if (request.method === "OPTIONS") {
                return new Response(null, { status: 204, headers: CORS_HEADERS });
            }
            if (request.method !== "GET" && request.method !== "HEAD") {
                return jsonResponse(405, { error: "method not allowed" });
            }
            const origin = resolveRequestOrigin(request);
            const url = new URL(request.url);
            for (const route of routes) {
                const match = route.pattern.exec(url.pathname);
                if (match) {
                    const response = await route.handler(url.searchParams, match.slice(1), origin);
                    if (request.method === "HEAD") {
                        return new Response(null, {
                            status: response.status,
                            headers: response.headers,
                        });
                    }
                    return response;
                }
            }
            return jsonResponse(404, { error: "not found" });
        }
        catch (error) {
            if (error instanceof AppError) {
                return jsonResponse(error.statusCode, { error: error.message });
            }
            const candidate = error;
            const status = typeof candidate.statusCode === "number"
                ? candidate.statusCode
                : typeof candidate.status === "number"
                    ? candidate.status
                    : 500;
            console.error(JSON.stringify({
                level: "error",
                msg: error instanceof Error ? error.message : String(error),
            }));
            return jsonResponse(status, {
                error: status >= 500 ? "upstream service unavailable" : "request failed",
            });
        }
    }
    return { config, fetch: fetchHandler };
}
