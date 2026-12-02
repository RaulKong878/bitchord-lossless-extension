import type { Config } from "../config.js";
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from "../types.js";
import { TtlCache } from "../cache.js";

type RecordValue = Record<string, unknown>;
type FetchFn = typeof fetch;

const SOURCES_TTL_MS = 60 * 60 * 1000; // 1 hour
const DOWN_TTL_MS = 2 * 60 * 1000; // 2 minutes

/**
 * Tidal Hi-Res Lossless (24-bit / up to 192 kHz) & Lossless (16-bit / 44.1 kHz)
 * provider over hifi-api compatible endpoints.
 *
 * Uses configured `TIDAL_HIFI_BASE_URL` hosts first, then auto-discovers live
 * healthy `hifi-api` hosts from `LOSSLESS_SOURCES_URL` (`sources.json`).
 * When no healthy Tidal host is currently online, returns `[]` immediately
 * without stalling fallback providers.
 */
export class TidalHifiProvider implements QobuzProvider {
  private readonly fetchFn: FetchFn;
  private readonly dashStore: TtlCache<string>;
  private readonly downHosts = new Map<string, number>();
  private discoveredHosts: string[] = [];
  private discoveredAt = 0;

  constructor(
    private readonly config: Config,
    options?: { fetchFn?: FetchFn; dashStore?: TtlCache<string> },
  ) {
    this.fetchFn = options?.fetchFn ?? fetch;
    this.dashStore = options?.dashStore ?? new TtlCache<string>(15 * 60 * 1000);
  }

  getDashManifest(token: string): string | undefined {
    return this.dashStore.get(token);
  }

  async search(
    query: string,
    _quality: Quality,
    _atmos: string,
  ): Promise<QobuzTrack[]> {
    const hosts = await this.activeHosts();
    for (const base of hosts) {
      const payload = await this.fetchJson(
        `${base}/search/?s=${encodeURIComponent(query)}&limit=20`,
      );
      if (!payload) {
        this.markDown(base);
        continue;
      }
      const data = isRecord(payload) && isRecord(payload.data) ? payload.data : undefined;
      const items = data && Array.isArray(data.items) ? data.items : undefined;
      if (!items) {
        this.markDown(base);
        continue;
      }
      const tracks = items
        .filter(isRecord)
        .map(toTidalTrack)
        .filter((t): t is QobuzTrack => t !== null);
      if (tracks.length > 0) return tracks;
    }
    return [];
  }

  async getStream(
    trackId: string,
    quality: Quality,
    _atmos: string,
  ): Promise<QobuzStream | null> {
    if (!/^[A-Za-z0-9_-]+$/.test(trackId)) return null;
    const hosts = await this.activeHosts();
    const tiers = tidalQualityLadder(quality);
    for (const base of hosts) {
      let hostDown = false;
      for (const tier of tiers) {
        const res = await this.fetchTrack(base, trackId, tier);
        if (res === "down") {
          this.markDown(base);
          hostDown = true;
          break;
        }
        if (res) return res;
      }
      if (hostDown) continue;
    }
    return null;
  }

  private async activeHosts(): Promise<string[]> {
    const configured = this.config.tidalBaseUrls ?? [];
    const discovered = await this.loadDiscoveredHosts();
    const now = Date.now();
    const all = [...new Set([...configured, ...discovered])];
    return all.filter((host) => {
      const until = this.downHosts.get(host);
      if (until && until > now) return false;
      if (until) this.downHosts.delete(host);
      return true;
    });
  }

  private async loadDiscoveredHosts(): Promise<string[]> {
    const listUrl = this.config.sourcesListUrl;
    if (!listUrl) return [];
    const now = Date.now();
    if (this.discoveredAt > 0 && now - this.discoveredAt < SOURCES_TTL_MS) {
      return this.discoveredHosts;
    }
    this.discoveredAt = now;
    const payload = await this.fetchJson(listUrl, 4000);
    if (!isRecord(payload) || !Array.isArray(payload.sources)) {
      return this.discoveredHosts;
    }
    const found: string[] = [];
    for (const entry of payload.sources) {
      if (!isRecord(entry) || entry.type !== "hifi-api") continue;
      if (typeof entry.base !== "string") continue;
      const clean = entry.base.trim().replace(/\/+$/, "");
      if (/^https:\/\//i.test(clean) && !found.includes(clean)) {
        found.push(clean);
      }
    }
    this.discoveredHosts = found;
    return found;
  }

  private markDown(base: string): void {
    this.downHosts.set(base, Date.now() + DOWN_TTL_MS);
  }

  private async fetchJson(url: string, timeoutOverride?: number): Promise<unknown | null> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      timeoutOverride ?? this.config.requestTimeoutMs,
    );
    try {
      const response = await this.fetchFn(url, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fetchTrack(
    base: string,
    trackId: string,
    tier: string,
  ): Promise<QobuzStream | null | "down"> {
    const url = `${base}/track/?id=${encodeURIComponent(trackId)}&quality=${encodeURIComponent(tier)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    try {
      const response = await this.fetchFn(url, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (
        response.status === 403 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        return "down";
      }
      if (!response.ok) return null;
      const payload = (await response.json()) as unknown;
      if (!isRecord(payload) || payload.detail || !isRecord(payload.data)) {
        return null;
      }
      return this.decodeTidalData(payload.data, trackId, tier);
    } catch {
      return "down";
    } finally {
      clearTimeout(timeout);
    }
  }

  private decodeTidalData(
    data: RecordValue,
    trackId: string,
    tier: string,
  ): QobuzStream | null {
    const mime = typeof data.manifestMimeType === "string" ? data.manifestMimeType : "";
    const rawManifest = typeof data.manifest === "string" ? data.manifest : "";
    if (!rawManifest) return null;

    const sampleRate = Number(data.sampleRate) || 44100;
    const bitDepth = Number(data.bitDepth) || (tier === "HI_RES_LOSSLESS" ? 24 : 16);
    const isHiRes = bitDepth > 16 || sampleRate > 48000 || tier === "HI_RES_LOSSLESS";

    if (mime === "application/vnd.tidal.bts") {
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(rawManifest, "base64").toString("utf8"));
      } catch {
        return null;
      }
      if (!isRecord(decoded) || !Array.isArray(decoded.urls)) return null;
      const streamUrl = typeof decoded.urls[0] === "string" ? decoded.urls[0].trim() : "";
      if (!/^https:\/\//i.test(streamUrl)) return null;
      const codecs = typeof decoded.codecs === "string" ? decoded.codecs.toLowerCase() : "";
      const isFlac = codecs.includes("flac");
      return {
        url: streamUrl,
        format: isFlac ? "flac" : "aac",
        codec: isFlac ? "flac" : "aac",
        container: isFlac ? "flac" : "mp4",
        manifest: "none",
        encrypted: false,
        quality: isFlac
          ? isHiRes
            ? `Tidal · Hi-Res FLAC (${bitDepth}-bit/${Math.round(sampleRate / 100) / 10}kHz)`
            : "Tidal · FLAC (16-bit)"
          : tier === "LOW"
            ? "Tidal · AAC 96 kbps"
            : "Tidal · AAC 320 kbps",
        sampleRate: isFlac ? sampleRate : undefined,
        bitDepth: isFlac ? bitDepth : undefined,
        bitrate: isFlac ? undefined : tier === "LOW" ? 96000 : 320000,
      };
    }

    if (mime === "application/dash+xml") {
      let xml: string;
      try {
        xml = Buffer.from(rawManifest, "base64").toString("utf8");
      } catch {
        return null;
      }
      if (!xml.includes("<MPD")) return null;
      const token = `${trackId}_${tier}_${Date.now().toString(36)}`;
      this.dashStore.set(token, xml);
      return {
        url: `dash://${token}`,
        format: "flac",
        codec: "flac",
        container: "mp4",
        manifest: "dash",
        encrypted: false,
        quality: `Tidal · Hi-Res FLAC (${bitDepth}-bit/${Math.round(sampleRate / 100) / 10}kHz DASH)`,
        sampleRate,
        bitDepth,
      };
    }

    return null;
  }
}

function tidalQualityLadder(quality: Quality): string[] {
  if (quality === "LOSSLESS") return ["HI_RES_LOSSLESS", "LOSSLESS", "HIGH"];
  if (quality === "HIGH") return ["HIGH", "LOSSLESS"];
  return ["LOW", "HIGH"];
}

function toTidalTrack(item: RecordValue): QobuzTrack | null {
  const id = item.id;
  const title = item.title;
  if (
    (typeof id !== "number" && typeof id !== "string") ||
    typeof title !== "string" ||
    !title.trim()
  ) {
    return null;
  }
  const artists: string[] = [];
  const pushArtist = (name: unknown) => {
    if (typeof name === "string" && name.trim() && !artists.includes(name.trim())) {
      artists.push(name.trim());
    }
  };
  if (isRecord(item.artist)) pushArtist(item.artist.name);
  if (Array.isArray(item.artists)) {
    for (const a of item.artists) {
      if (isRecord(a)) pushArtist(a.name);
    }
  }
  const album = isRecord(item.album) ? item.album : undefined;
  const cover = album && typeof album.cover === "string" && album.cover.trim()
    ? `https://resources.tidal.com/images/${album.cover.trim().replace(/-/g, "/")}/640x640.jpg`
    : undefined;
  const duration = typeof item.duration === "number" && item.duration > 0 ? item.duration : undefined;
  const audioQuality = typeof item.audioQuality === "string" ? item.audioQuality : "LOSSLESS";
  return {
    upstreamId: String(id),
    title: title.trim(),
    artist: artists.join(", ") || undefined,
    album: album && typeof album.title === "string" ? album.title.trim() : undefined,
    duration,
    artworkURL: cover,
    format: "flac",
    audioQuality,
  };
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null;
}
