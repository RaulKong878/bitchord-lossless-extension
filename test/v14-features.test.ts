import test from "node:test";
import assert from "node:assert/strict";
import { parseFlacStreamInfo } from "../src/providers/flac-probe.js";
import { GdStudioProvider } from "../src/providers/gdstudio.js";
import { SoundCloudProvider } from "../src/providers/soundcloud.js";
import { BlendedProvider } from "../src/providers/blended.js";
import { parseQuality } from "../src/router.js";
import worker from "../src/worker.js";
import type { Config } from "../src/config.js";
import type { QobuzProvider } from "../src/types.js";

const baseConfig: Config = {
  host: "127.0.0.1",
  port: 3000,
  requestTimeoutMs: 4000,
  upstreamRetries: 0,
  cacheTtlMs: 60000,
  idSecret: "test-secret",
  provider: "multi",
  upstreamAddonUrls: [],
  tidalBaseUrls: [],
  sourcesListUrl: "",
  gdStudioBaseUrl: "https://music-api.gdstudio.xyz",
  gdStudioSource: "netease",
  soundCloudClientId: "0123456789abcdef0123456789abcdef",
};

function makeFlacHeader(sampleRate: number, channels: number, bitDepth: number, totalSamples: number): Uint8Array {
  const b = new Uint8Array(42);
  b[0] = 0x66; // f
  b[1] = 0x4c; // L
  b[2] = 0x61; // a
  b[3] = 0x43; // C
  b[4] = 0x00; // STREAMINFO type 0
  b[18] = (sampleRate >> 12) & 0xff;
  b[19] = (sampleRate >> 4) & 0xff;
  const chBits = (channels - 1) & 0x07;
  const bpsBits = (bitDepth - 1) & 0x1f;
  b[20] = ((sampleRate & 0x0f) << 4) | (chBits << 1) | ((bpsBits >> 4) & 0x01);
  b[21] = ((bpsBits & 0x0f) << 4) | (Math.floor(totalSamples / 4294967296) & 0x0f);
  const low = totalSamples >>> 0;
  b[22] = (low >>> 24) & 0xff;
  b[23] = (low >>> 16) & 0xff;
  b[24] = (low >>> 8) & 0xff;
  b[25] = low & 0xff;
  return b;
}

test("parseFlacStreamInfo reads exact 24-bit/192kHz and 16-bit/44.1kHz headers", () => {
  const hiRes = parseFlacStreamInfo(makeFlacHeader(192000, 2, 24, 192000 * 240));
  assert.deepEqual(hiRes, {
    sampleRate: 192000,
    channels: 2,
    bitDepth: 24,
    durationSec: 240,
  });

  const cd = parseFlacStreamInfo(makeFlacHeader(44100, 2, 16, 44100 * 180));
  assert.deepEqual(cd, {
    sampleRate: 44100,
    channels: 2,
    bitDepth: 16,
    durationSec: 180,
  });
});

test("GdStudioProvider hydrates exact NetEase durations and probes FLAC headers", async () => {
  const flacBytes = makeFlacHeader(96000, 2, 24, 96000 * 337);
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("types=search")) {
      return new Response(
        JSON.stringify([
          {
            id: "26349639",
            url_id: "26349639",
            name: "Instant Crush",
            artist: ["Daft Punk"],
            album: "Random Access Memories",
            pic_id: "109951167934241950",
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("music.163.com/api/song/detail")) {
      return new Response(
        JSON.stringify({
          songs: [
            {
              id: 26349639,
              duration: 337500,
              album: { picUrl: "http://p1.music.126.net/cover/abc.jpg" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("types=url")) {
      return new Response(
        JSON.stringify({
          url: "https://m801.music.126.net/track.flac",
          br: 2800,
          size: 80_000_000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/track.flac")) {
      return new Response(flacBytes, { status: 206 });
    }
    return new Response("{}", { status: 404 });
  };

  const provider = new GdStudioProvider(baseConfig, { fetchFn: fetchMock });
  const tracks = await provider.search("instant crush", "MAX", "auto");
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].duration, 338);
  assert.equal(tracks[0].audioQuality, undefined); // Never fabricates HI_RES_LOSSLESS on search rows
  assert.equal(
    tracks[0].artworkURL,
    "https://p1.music.126.net/cover/abc.jpg?param=500y500",
  );

  const stream = await provider.getStream("26349639", "MAX", "auto");
  assert.ok(stream);
  assert.equal(stream.bitDepth, 24);
  assert.equal(stream.sampleRate, 96000);
  assert.equal(stream.quality, "Hi-Res FLAC (24-bit / 96 kHz)");
});

test("GdStudioProvider labels 24-bit/44.1kHz honestly as Lossless FLAC (NOT Hi-Res)", async () => {
  const flac44 = makeFlacHeader(44100, 2, 24, 44100 * 240);
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("types=url")) {
      return new Response(
        JSON.stringify({ url: "https://m7.music.126.net/vali.flac", br: 1745, size: 52362451 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/vali.flac")) return new Response(flac44, { status: 206 });
    return new Response("{}", { status: 404 });
  };
  const provider = new GdStudioProvider(baseConfig, { fetchFn: fetchMock });
  const stream = await provider.getStream("1479493268", "MAX", "auto");
  assert.ok(stream);
  assert.equal(stream.bitDepth, 24);
  assert.equal(stream.sampleRate, 44100);
  assert.equal(stream.quality, "Lossless FLAC (24-bit / 44.1 kHz)");
});

test("UpstreamAddonProvider preserves real Dolby Atmos & 24-bit/192kHz metadata untouched", async () => {
  const { UpstreamAddonProvider } = await import("../src/providers/upstream-addon.js");
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/search")) {
      return new Response(
        JSON.stringify({
          tracks: [
            {
              id: "am_99",
              title: "Blinding Lights",
              artist: "The Weeknd",
              duration: 200,
              audioQuality: "DOLBY_ATMOS",
              audioModes: ["DOLBY_ATMOS"],
              atmos: true,
              format: "eac3",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/stream/am_99")) {
      return new Response(
        JSON.stringify({
          url: "https://cdn.upstream.example/atmos.m3u8",
          format: "eac3",
          codec: "ec-3",
          manifest: "hls",
          audioMode: "DOLBY_ATMOS",
          quality: "Dolby Atmos",
          bitrate: 768000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  };

  const up = new UpstreamAddonProvider(
    { ...baseConfig, upstreamAddonUrls: ["https://custom-addon.example/tok123"] },
    { fetchFn: fetchMock },
  );
  const tracks = await up.search("Blinding Lights", "ATMOS", "auto");
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].atmos, true);
  assert.deepEqual(tracks[0].audioModes, ["DOLBY_ATMOS"]);

  const stream = await up.getStream(tracks[0].upstreamId, "ATMOS", "auto");
  assert.ok(stream);
  assert.equal(stream.audioMode, "DOLBY_ATMOS");
  assert.equal(stream.manifest, "hls");
  assert.equal(stream.codec, "ec-3");
});

test("SoundCloudProvider filters Go+ snips, keeps full DJ mixes, and resolves highest stream", async () => {
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("api-v2.soundcloud.com/search/tracks")) {
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 111,
              title: "Preview Only Track",
              policy: "SNIP",
              duration: 30000,
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/111/hls",
                    preset: "aac_160k",
                    snipped: true,
                    format: { protocol: "hls", mime_type: "audio/mp4" },
                  },
                ],
              },
            },
            {
              id: 540166911,
              title: "Underground Techno Mix 2026",
              policy: "ALLOW",
              full_duration: 3600000,
              user: { username: "DJ Underground" },
              artwork_url: "https://i1.sndcdn.com/artworks-abc-large.jpg",
              track_authorization: "auth-tok",
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/540166911/aac96",
                    preset: "aac_96k",
                    quality: "sq",
                    snipped: false,
                    format: { protocol: "hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
                  },
                  {
                    url: "https://api-v2.soundcloud.com/media/540166911/aac160",
                    preset: "aac_160k",
                    quality: "sq",
                    snipped: false,
                    format: { protocol: "hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("media/540166911/aac160")) {
      return new Response(
        JSON.stringify({ url: "https://cf-hls-media.sndcdn.com/mix-160k.m3u8" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  };

  const sc = new SoundCloudProvider(baseConfig, { fetchFn: fetchMock });
  const tracks = await sc.search("underground techno mix", "MAX", "auto");
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].title, "Underground Techno Mix 2026");
  assert.equal(tracks[0].artist, "DJ Underground");
  assert.equal(tracks[0].duration, 3600);
  assert.equal(tracks[0].artworkURL, "https://i1.sndcdn.com/artworks-abc-t500x500.jpg");
  assert.equal(tracks[0].format, "aac");
  assert.equal(tracks[0].audioQuality, "AAC 160kbps");

  const lowTracks = await sc.search("underground techno mix", "LOW", "auto");
  assert.equal(lowTracks[0].audioQuality, "AAC 96kbps");

  const stream = await sc.getStream("540166911", "MAX", "auto");
  assert.ok(stream);
  assert.equal(stream.url, "https://cf-hls-media.sndcdn.com/mix-160k.m3u8");
  assert.equal(stream.manifest, "hls");
  assert.equal(stream.bitrate, 160000);
  assert.equal(stream.quality, "SoundCloud · AAC 160 kbps (HLS)");
  assert.equal(stream.bitDepth, undefined);
  assert.equal(stream.sampleRate, undefined);
});

test("BlendedProvider puts Studio Hi-Res first and merges SoundCloud mixes", async () => {
  const empty: QobuzProvider = { search: async () => [], getStream: async () => null };
  const studio: QobuzProvider = {
    search: async () => [{ upstreamId: "10", title: "Studio FLAC", duration: 200 }],
    getStream: async () => ({ url: "https://cdn.example/10.flac", format: "flac" }),
  };
  const sc: QobuzProvider = {
    search: async () => [{ upstreamId: "20", title: "SoundCloud Remix", duration: 350 }],
    getStream: async () => ({ url: "https://sc.example/20.m3u8", manifest: "hls" }),
  };

  const blended = new BlendedProvider({
    tidal: empty,
    studio,
    soundcloud: sc,
    legacy: empty,
  });
  const tracks = await blended.search("track", "MAX", "auto");
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].upstreamId, "gdstudio:10");
  assert.equal(tracks[1].upstreamId, "soundcloud:20");
});

test("parseQuality supports full quality ladder and /sc manifest exposes SoundCloud route", async () => {
  assert.equal(parseQuality("max"), "MAX");
  assert.equal(parseQuality("atmos"), "ATMOS");
  assert.equal(parseQuality("hires"), "HIRES");
  assert.equal(parseQuality("lossless"), "LOSSLESS");
  assert.equal(parseQuality("high"), "HIGH");
  assert.equal(parseQuality("medium"), "MEDIUM");
  assert.equal(parseQuality("low"), "LOW");
  assert.equal(parseQuality("lowest"), "LOWEST");

  const env = { QOBUZ_PROVIDER: "stub", QOBUZ_ID_SECRET: "secret-v14" };
  const scManifest = await worker.fetch(
    new Request("https://addon.vercel.app/sc/manifest.json"),
    env,
  );
  assert.equal(scManifest.status, 200);
  const body = (await scManifest.json()) as {
    name: string;
    checkValidLossless: number;
    allowDownloads: number;
    settings: Array<{ key: string; options: Array<{ label: string; value: string }> }>;
  };
  assert.equal(body.name, "SoundCloud · Mixes & Tracks");
  assert.equal(body.checkValidLossless, 0);
  assert.equal(body.allowDownloads, 1);
  // /sc must never advertise fake Hi-Res, Lossless, or Dolby Atmos options
  const serializedSettings = JSON.stringify(body.settings);
  assert.ok(!/hi-res|lossless|atmos|flac/i.test(serializedSettings));
});
