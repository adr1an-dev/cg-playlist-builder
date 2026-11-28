// CyberGrindPlaylistBuilder: Spotify reader
// Reads the track list of a public Spotify playlist or album and returns it as JSON.
// Paste this whole file into a Cloudflare Worker and click Deploy.
//
// Try it in your browser after deploying:
//   https://YOUR-WORKER.workers.dev/?url=https://open.spotify.com/playlist/5b2DOkMte7Q5w3CIhZznpd

const ALLOWED_ORIGINS = [
  "https://cybergrindplaylist.online",
  "https://www.cybergrindplaylist.online",
  "https://adr1an-dev.github.io",
];
const CACHE_SECONDS = 3600;
const MAX_TRACKS = 1000;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const allowed = ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = {
      "Access-Control-Allow-Origin": allowed ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Vary": "Origin",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405, cors);
    // Other websites can't use this worker. Opening it directly in a browser tab still works, for testing.
    if (origin && !allowed) return reply({ error: "forbidden" }, 403, cors);

    const target = parseSpotifyLink(new URL(request.url).searchParams.get("url") || "");
    if (!target) return reply({ error: "bad_link" }, 400, cors);

    // Serve recent results from the cache, so Spotify only gets asked once an hour per playlist.
    const cache = caches.default;
    const cacheKey = new Request(`https://cgpb-cache.invalid/${target.type}/${target.id}`);
    const hit = await cache.match(cacheKey);
    if (hit) return new Response(await hit.text(), { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "HIT" } });

    let res;
    try {
      res = await fetch(`https://open.spotify.com/embed/${target.type}/${target.id}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          "Accept-Language": "en",
        },
      });
    } catch {
      return reply({ error: "spotify_unreachable" }, 502, cors);
    }
    if (res.status === 404) return reply({ error: "not_found" }, 404, cors);
    if (!res.ok) return reply({ error: "spotify_error", status: res.status }, 502, cors);

    const data = readTracks(await res.text());
    if (!data) return reply({ error: "parse_failed" }, 502, cors);
    if (!data.tracks.length) return reply({ error: "not_found" }, 404, cors);

    const body = JSON.stringify({ type: target.type, id: target.id, ...data });
    ctx.waitUntil(cache.put(cacheKey, new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
    })));
    return new Response(body, { headers: { ...cors, "Content-Type": "application/json", "X-Cache": "MISS" } });
  },
};

function reply(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

// Accepts open.spotify.com links (with or without /intl-xx/ or /embed/) and spotify: URIs.
function parseSpotifyLink(input) {
  const m = input.trim().match(/(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?|spotify:)(playlist|album)[\/:]([A-Za-z0-9]{22})/);
  return m ? { type: m[1], id: m[2] } : null;
}

// The embed page is a Next.js page with its data in a <script id="__NEXT_DATA__"> tag.
// Instead of relying on one exact path, look for the first list of Spotify tracks anywhere in it.
function readTracks(html) {
  const m = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  let root;
  try { root = JSON.parse(m[1]); } catch { return null; }

  let name = "";
  let list = null;
  const isTrack = t => t && typeof t === "object" && typeof t.uri === "string" && t.uri.startsWith("spotify:track:");

  (function walk(node) {
    if (list || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      if (node.some(isTrack)) { list = node; return; }
      node.forEach(walk);
      return;
    }
    if (!name && Array.isArray(node.trackList) && typeof (node.name || node.title) === "string") name = node.name || node.title;
    Object.values(node).forEach(walk);
  })(root);

  if (!list) return null;
  const tracks = list.filter(isTrack).slice(0, MAX_TRACKS).map(t => ({
    id: t.uri.split(":")[2],
    title: String(t.title || t.name || ""),
    artist: typeof t.subtitle === "string" ? t.subtitle
      : Array.isArray(t.artists) ? t.artists.map(a => a && a.name).filter(Boolean).join(", ")
      : "",
  }));
  return { name, tracks };
}
