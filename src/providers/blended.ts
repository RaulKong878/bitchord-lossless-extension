import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from "../types.js";

export interface BlendedConfig {
  tidal: QobuzProvider;
  studio: QobuzProvider;
  soundcloud: QobuzProvider;
  legacy: QobuzProvider;
}

/**
 * Low-latency blended multi-source provider for `/`:
 * - Runs Studio Hi-Res/Lossless (GDStudio NetEase with exact duration),
 *   Tidal Hi-Res/Atmos (zero-stall when offline), and SoundCloud (DJ mixes,
 *   remixes & SoundCloud-exclusive tracks) IN PARALLEL.
 * - Studio Hi-Res / Lossless rows ALWAYS appear first so BitChord's auto-upgrade
 *   immediately picks 24-bit Hi-Res FLAC / 16-bit FLAC for studio tracks.
 * - SoundCloud results merge right after (capped to a fast 650ms grace window
 *   after Studio answers so Play never slows down; if Studio has 0 results, e.g.
 *   for a SoundCloud-only DJ mix, awaits SoundCloud in full).
 */
export class BlendedProvider implements QobuzProvider {
  constructor(private readonly sources: BlendedConfig) {}

  async search(
    query: string,
    quality: Quality,
    atmos: string,
  ): Promise<QobuzTrack[]> {
    const tidalP = safeSearch(this.sources.tidal, "tidal", query, quality, atmos);
    const studioP = safeSearch(this.sources.studio, "gdstudio", query, quality, atmos);
    const scP = safeSearch(this.sources.soundcloud, "soundcloud", query, quality, atmos);

    // Wait for studio + tidal first (tidal returns [] in 0ms when no public host is up)
    const [tidalTracks, studioTracks] = await Promise.all([tidalP, studioP]);
    const primary = [...tidalTracks, ...studioTracks];

    let scTracks: QobuzTrack[] = [];
    if (primary.length > 0) {
      // Zero stall for studio Hi-Res tracks: merge SoundCloud only if it ALREADY
      // finished in parallel (20ms window); never delay playback by 650ms!
      scTracks = await withSoftTimeout(scP, 20, []);
    } else {
      // Studio returned nothing (e.g. SoundCloud-only DJ mix) -> await SoundCloud!
      scTracks = await scP;
    }

    const combined = [...primary, ...scTracks];
    if (combined.length > 0) return combined;

    // Last resort fallback to legacy providers if all live sources returned empty
    return await safeSearch(this.sources.legacy, "legacy", query, quality, atmos);
  }

  async getStream(
    trackId: string,
    quality: Quality,
    atmos: string,
  ): Promise<QobuzStream | null> {
    const sep = trackId.indexOf(":");
    if (sep <= 0) return null;
    const prefix = trackId.slice(0, sep);
    const upstreamId = trackId.slice(sep + 1);
    if (prefix === "tidal")
      return this.sources.tidal.getStream(upstreamId, quality, atmos);
    if (prefix === "gdstudio")
      return this.sources.studio.getStream(upstreamId, quality, atmos);
    if (prefix === "soundcloud")
      return this.sources.soundcloud.getStream(upstreamId, quality, atmos);
    if (prefix === "legacy")
      return this.sources.legacy.getStream(upstreamId, quality, atmos);
    return null;
  }
}

async function safeSearch(
  provider: QobuzProvider,
  prefix: string,
  query: string,
  quality: Quality,
  atmos: string,
): Promise<QobuzTrack[]> {
  try {
    const tracks = await provider.search(query, quality, atmos);
    return tracks.map((t) => ({ ...t, upstreamId: `${prefix}:${t.upstreamId}` }));
  } catch {
    return [];
  }
}

function withSoftTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}
