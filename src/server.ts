import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { loadConfig } from "./config.js";
import { homePage } from "./home.js";
import { TtlCache } from "./cache.js";
import { AppError, badRequest, notFound } from "./errors.js";
import {
  normalizeTrack,
  streamResponse,
  upstreamIdFromPublicId,
} from "./normalize.js";
import { createProvider, createSourceProvider } from "./providers/index.js";
import { resolveGdStudioArtwork } from "./providers/gdstudio.js";
import type { QobuzProvider, Quality, PublicTrack } from "./types.js";

type Handler = (
  query: URLSearchParams,
  params: string[],
  send: Send,
  origin: string,
) => Promise<void>;
type Send = (
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) => void;
interface Route {
  method: "GET";
  pattern: RegExp;
  handler: Handler;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const config = loadConfig();
const routes: Route[] = [];
const artworkCache = new TtlCache<string>(24 * 60 * 60 * 1000);

const get = (pattern: RegExp, handler: Handler): void => {
  routes.push({ method: "GET", pattern, handler });
};

const manifests = {
  root: { id: "com.echomusic.lossless", name: "BitChord Lossless", version: "1.2.0" },
  qobuzdl: {
    id: "com.EchoMusic.qobuz.qobuzdl",
    name: "Qobuz-DL",
    version: "1.2.0",
  },
  lastbabe: {
    id: "com.EchoMusic.qobuz.lastbabe",
    name: "LastBabe",
    version: "1.2.0",
  },
  monochrome: {
    id: "com.EchoMusic.qobuz.monochrome",
    name: "Monochrome Lossless",
    version: "1.2.0",
  },
  deezer: {
    id: "com.EchoMusic.qobuz.deezer",
    name: "Deezer Fallback",
    version: "1.2.0",
  },
  eljohnzc: {
    id: "com.EchoMusic.qobuz.eljohnzc",
    name: "Eljohnzc Lossless",
    version: "1.2.0",
  },
  instable: {
    id: "com.EchoMusic.qobuz.instable",
    name: "Instable Lossless",
    version: "1.2.0",
  },
  gdstudio: {
    id: "com.EchoMusic.qobuz.gdstudio",
    name: "GDStudio NetEase",
    version: "1.2.0",
  },
} as const;

get(/^\/$/, async (_q, _p, send) =>
  send(200, homePage, { "Content-Type": "text/html; charset=utf-8" }),
);
get(/^\/health$/, async (_q, _p, send) => send(200, { ok: true }));

get(/^\/art\/([a-z0-9_-]+)\/([^/]+)$/, async (_q, [source, rawPicId], send) => {
  const picId = decodeURIComponent(rawPicId ?? "");
  const cacheKey = `${source}:${picId}`;
  let resolved = artworkCache.get(cacheKey);
  if (!resolved) {
    const fetched = await resolveGdStudioArtwork(
      config.gdStudioBaseUrl ?? "https://music-api.gdstudio.xyz",
      source ?? "netease",
      picId,
      config.requestTimeoutMs,
    );
    if (!fetched) throw notFound("artwork not found");
    artworkCache.set(cacheKey, fetched);
    resolved = fetched;
  }
  send(302, "", {
    Location: resolved,
    "Cache-Control": "public, max-age=86400, s-maxage=86400",
  });
});

registerAddon("", createProvider(config), manifests.root);
registerAddon("/a", createSourceProvider(config, "qobuzdl"), manifests.qobuzdl);
registerAddon(
  "/b",
  createSourceProvider(config, "lastbabe"),
  manifests.lastbabe,
);
registerAddon(
  "/c",
  createSourceProvider(config, "monochrome"),
  manifests.monochrome,
);
registerAddon("/d", createSourceProvider(config, "deezer"), manifests.deezer);
registerAddon(
  "/e",
  createSourceProvider(config, "eljohnzc"),
  manifests.eljohnzc,
);
registerAddon(
  "/f",
  createSourceProvider(config, "instable"),
  manifests.instable,
);
registerAddon(
  "/g",
  createSourceProvider(config, "gdstudio"),
  manifests.gdstudio,
);

function registerAddon(
  prefix: string,
  provider: QobuzProvider,
  manifest: { id: string; name: string; version: string },
): void {
  const searchCache = new TtlCache<PublicTrack[]>(config.cacheTtlMs);

  get(new RegExp(`^${prefix}/manifest\\.json$`), async (_q, _p, send) =>
    send(
      200,
      {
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
              { label: "Lossless (FLAC)", value: "lossless" },
              { label: "High (MP3 320)", value: "high" },
              { label: "Low (MP3)", value: "low" },
            ],
          },
        ],
      },
      { "Cache-Control": "public, max-age=3600, s-maxage=86400" },
    ),
  );

  get(new RegExp(`^${prefix}/search$`), async (params, _p, send, origin) => {
    const queries = buildSearchQueries(params);
    if (queries.length === 0) throw badRequest("q is required");
    const quality = parseQuality(params.get("quality") ?? undefined);
    const atmos = params.get("atmos") ?? "auto";
    const key = `${origin}\u0000${queries.join("\u0001")}\u0000${quality}\u0000${atmos}`;
    const cached = searchCache.get(key);
    if (cached)
      return send(
        200,
        { tracks: cached },
        {
          "Cache-Control":
            "public, max-age=30, s-maxage=300, stale-while-revalidate=600",
        },
      );
    try {
      let tracks: PublicTrack[] = [];
      for (const query of queries) {
        const rawTracks = await provider.search(query, quality, atmos);
        tracks = rawTracks.flatMap((track) => {
          try {
            const hydrated = hydrateArtworkUrl(track, origin);
            return [normalizeTrack(hydrated, config.idSecret)];
          } catch {
            return [];
          }
        });
        if (tracks.length > 0) break;
      }
      searchCache.set(key, tracks);
      return send(
        200,
        { tracks },
        {
          "Cache-Control":
            "public, max-age=30, s-maxage=300, stale-while-revalidate=600",
        },
      );
    } catch (error) {
      const stale = searchCache.getStale(key);
      if (stale)
        return send(
          200,
          { tracks: stale, stale: true },
          {
            "Cache-Control":
              "public, max-age=10, s-maxage=30, stale-while-revalidate=120",
          },
        );
      throw error;
    }
  });

  get(
    new RegExp(`^${prefix}/stream/([^/]+)$`),
    async (params, [rawId], send) => {
      const quality = parseQuality(params.get("quality") ?? undefined);
      const atmos = params.get("atmos") ?? "auto";
      const id = decodeURIComponent(rawId ?? "");
      if (!/^qobuz_[A-Za-z0-9_-]{10,160}$/.test(id))
        throw notFound("track not found");
      const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
      if (!upstreamId) throw notFound("track not available");
      const stream = await provider.getStream(upstreamId, quality, atmos);
      if (!stream) throw notFound("track not available");
      let result;
      try {
        result = streamResponse(stream, quality);
      } catch {
        throw notFound("track has no playable rendition");
      }
      send(200, result);
    },
  );
}

function buildSearchQueries(params: URLSearchParams): string[] {
  const q = params.get("q")?.trim() ?? "";
  const title = params.get("title")?.trim() ?? "";
  const artist = params.get("artist")?.trim() ?? "";
  const titleArtist = [title, artist].filter(Boolean).join(" ");
  return [...new Set([q, titleArtist, title].filter((value) => value.length > 0))];
}

function hydrateArtworkUrl<T extends { artworkURL?: string }>(
  track: T,
  origin: string,
): T {
  if (!track.artworkURL?.startsWith("art://")) return track;
  const suffix = track.artworkURL.slice("art://".length);
  return {
    ...track,
    artworkURL: `${origin}/art/${suffix}`,
  };
}

function resolveOrigin(req: IncomingMessage): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const proto = rawProto?.split(",")[0]?.trim() || "https";
  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers.host;
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const host = rawHost?.split(",")[0]?.trim() || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

function parseQuality(value?: string): Quality {
  const normalized = (value ?? "LOSSLESS").trim().toUpperCase();
  if (
    normalized === "LOSSLESS" ||
    normalized === "FLAC" ||
    normalized === "HIRES" ||
    normalized === "MAX"
  )
    return "LOSSLESS";
  if (normalized === "HIGH" || normalized === "320" || normalized === "MP3")
    return "HIGH";
  if (normalized === "LOW" || normalized === "128")
    return "LOW";
  throw badRequest("quality must be LOSSLESS, HIGH, or LOW");
}

export async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const send: Send = (status, body, headers = {}) => {
    const isText = typeof body === "string";
    const payload = isText ? body : JSON.stringify(body);
    res.writeHead(status, {
      ...CORS_HEADERS,
      ...(payload.length > 0
        ? {
            "Content-Type": isText
              ? "text/html; charset=utf-8"
              : "application/json; charset=utf-8",
          }
        : {}),
      ...headers,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(payload);
  };
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD")
      return send(405, { error: "method not allowed" });
    const origin = resolveOrigin(req);
    const url = new URL(req.url ?? "/", "http://localhost");
    for (const route of routes) {
      const match = route.pattern.exec(url.pathname);
      if (match)
        return await route.handler(url.searchParams, match.slice(1), send, origin);
    }
    send(404, { error: "not found" });
  } catch (error) {
    if (error instanceof AppError)
      return send(error.statusCode, { error: error.message });
    const candidate = error as { statusCode?: unknown; status?: unknown };
    const status =
      typeof candidate.statusCode === "number"
        ? candidate.statusCode
        : typeof candidate.status === "number"
          ? candidate.status
          : 500;
    console.error(
      JSON.stringify({
        level: "error",
        msg: error instanceof Error ? error.message : String(error),
      }),
    );
    send(status, {
      error: status >= 500 ? "upstream service unavailable" : "request failed",
    });
  }
}

const app = createServer((req, res) => {
  void handler(req, res);
});

if (process.env.VERCEL !== "1") {
  app.listen(config.port, config.host, () => {
    console.log(
      JSON.stringify({
        level: "info",
        msg: "BitChord Lossless addon listening",
        host: config.host,
        port: config.port,
        provider: config.provider,
      }),
    );
  });
  app.on("error", (error) => {
    console.error(error);
    process.exit(1);
  });
}

export { app, parseQuality };
