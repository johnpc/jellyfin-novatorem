// Steam "currently playing" card. Uses the keyless Steam Community profile XML
// (works for public profiles with public game details) rather than the Web API,
// which needs an API key gated behind the Steam Guard mobile authenticator.
//
// The XML gives us: onlineState/stateMessage ("In-Game<br/>Game Name") and
// mostPlayedGames (top games over the last two weeks with 2-week + lifetime
// hours and capsule art). Portrait library art is fetched from the public CDN.
const STEAM_ID64 = process.env.STEAM_ID64!;
const STEAM_PROFILE_XML = `https://steamcommunity.com/profiles/${STEAM_ID64}/?xml=1`;
const STEAM_ASSETS =
  'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps';
const USER_AGENT =
  'jellyfin-novatorem (+https://github.com/johnpc/jellyfin-novatorem)';

interface SteamGame {
  name: string;
  appId: string | null;
  logoUrl: string | null;
  iconUrl: string | null;
  hoursLast2Weeks: number;
  hoursOnRecord: number;
}

interface SteamProfile {
  inGame: string | null;
  mostPlayed: SteamGame[];
}

function unwrap(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(/^<!\[CDATA\[/, '')
    .replace(/\]\]>$/, '')
    .trim();
}

function tag(xml: string, name: string): string {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return unwrap(match?.[1]);
}

function parseProfile(xml: string): SteamProfile {
  const state = tag(xml, 'onlineState');
  const stateMessage = tag(xml, 'stateMessage');
  // "In-Game<br/>Divinity: Original Sin 2" → "Divinity: Original Sin 2"
  const inGame =
    state === 'in-game'
      ? stateMessage
          .split(/<br\s*\/?>/i)
          .slice(1)
          .join(' ')
          .trim() || null
      : null;

  const mostPlayed: SteamGame[] = [];
  const blocks = xml.match(/<mostPlayedGame>[\s\S]*?<\/mostPlayedGame>/g) ?? [];
  for (const block of blocks) {
    const link = tag(block, 'gameLink');
    const appId = link.match(/\/app\/(\d+)/)?.[1] ?? null;
    mostPlayed.push({
      name: tag(block, 'gameName'),
      appId,
      logoUrl: tag(block, 'gameLogo') || null,
      iconUrl: tag(block, 'gameIcon') || null,
      hoursLast2Weeks: parseFloat(tag(block, 'hoursPlayed')) || 0,
      hoursOnRecord: parseFloat(tag(block, 'hoursOnRecord')) || 0,
    });
  }
  return { inGame, mostPlayed };
}

// Play history the XML lacks (last played / first seen), written every 30 min
// by scripts/steam-track.mjs via GitHub Actions. Read from the repo so the app
// needs no datastore; a fetch failure just falls back to most-played.
const ACTIVITY_URL =
  process.env.STEAM_ACTIVITY_URL ||
  'https://raw.githubusercontent.com/johnpc/jellyfin-novatorem/steam-data/steam-activity.json';

interface ActivityEntry {
  name: string;
  hoursOnRecord?: number;
  hoursLast2Weeks?: number;
  firstSeen?: string | null;
  firstSeenSource?: 'achievements' | 'new-game' | 'tracker' | null;
  lastPlayed?: string | null;
}

async function fetchActivity(): Promise<Record<string, ActivityEntry>> {
  try {
    const res = await fetch(ACTIVITY_URL, {
      headers: { 'User-Agent': USER_AGENT },
      cache: 'no-store',
    });
    if (!res.ok) return {};
    const data = await res.json();
    return data?.games ?? {};
  } catch {
    return {};
  }
}

function relativeDay(iso: string, now = new Date()): string {
  const then = new Date(iso);
  const ms = now.getTime() - then.getTime();
  const hours = ms / 36e5;
  if (hours < 1) return 'just now';
  if (hours < 24) return `${Math.floor(hours)}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return then.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** "since Jun 2024" when we actually know when the game started: achievement
 * history, or a game that was brand new when first tracked. */
function sinceLabel(entry: ActivityEntry | undefined): string | null {
  if (!entry?.firstSeen) return null;
  if (
    entry.firstSeenSource !== 'achievements' &&
    entry.firstSeenSource !== 'new-game'
  )
    return null;
  const d = new Date(entry.firstSeen);
  return `since ${d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`;
}

async function fetchProfile(): Promise<SteamProfile> {
  const res = await fetch(STEAM_PROFILE_XML, {
    headers: { 'User-Agent': USER_AGENT },
  });
  if (!res.ok) throw new Error(`Steam profile fetch failed: ${res.status}`);
  const xml = await res.text();
  if (xml.includes('<error>'))
    throw new Error(`Steam profile error: ${tag(xml, 'error')}`);
  return parseProfile(xml);
}

interface Artwork {
  b64: string;
  mime: string;
  shape: 'portrait' | 'landscape' | 'icon' | null;
}

const NO_ART: Artwork = { b64: '', mime: 'image/jpeg', shape: null };

async function fetchImage(
  url: string
): Promise<{ b64: string; mime: string } | null> {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) return null;
  const mime = res.headers.get('content-type') ?? 'image/jpeg';
  if (!mime.startsWith('image/')) return null;
  const buffer = await res.arrayBuffer();
  return { b64: Buffer.from(buffer).toString('base64'), mime };
}

/** Resolve an app id from the public store search (keyless). Used when the
 * live game is not in the most-played list, or when its own assets are
 * missing (Steam "tool" apps such as mod toolkits have no store art). */
async function searchStoreAppId(name: string): Promise<string | null> {
  try {
    const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(name)}&cc=us&l=en`;
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return null;
    const data = await res.json();
    const id = data?.items?.[0]?.id;
    return id ? String(id) : null;
  } catch {
    return null;
  }
}

function storeArtCandidates(
  appId: string
): { url: string; shape: Artwork['shape'] }[] {
  return [
    { url: `${STEAM_ASSETS}/${appId}/library_600x900.jpg`, shape: 'portrait' },
    { url: `${STEAM_ASSETS}/${appId}/header.jpg`, shape: 'landscape' },
    { url: `${STEAM_ASSETS}/${appId}/capsule_231x87.jpg`, shape: 'landscape' },
  ];
}

/** Portrait library art, then landscape capsules, then store-search art for
 * a related listing, then the tiny community icon. Empty when nothing exists
 * so the SVG can draw a placeholder instead of a broken image. */
async function getArtwork(game: SteamGame): Promise<Artwork> {
  const candidates: { url: string; shape: Artwork['shape'] }[] = [];
  if (game.appId) candidates.push(...storeArtCandidates(game.appId));
  if (game.logoUrl) candidates.push({ url: game.logoUrl, shape: 'landscape' });

  for (const c of candidates) {
    const img = await fetchImage(c.url);
    if (img) return { ...img, shape: c.shape };
  }

  const searchedId = await searchStoreAppId(game.name);
  if (searchedId && searchedId !== game.appId) {
    for (const c of storeArtCandidates(searchedId)) {
      const img = await fetchImage(c.url);
      if (img) return { ...img, shape: c.shape };
    }
  }

  if (game.iconUrl) {
    const img = await fetchImage(game.iconUrl);
    if (img) return { ...img, shape: 'icon' };
  }
  return NO_ART;
}

function formatHours(hours: number): string {
  if (hours >= 10) return `${Math.round(hours)}h`;
  return `${Math.round(hours * 10) / 10}h`;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function generateSVG(
  title: string,
  line1: string,
  line2: string,
  art: Artwork,
  live: boolean
): string {
  const coverStyle =
    art.shape === 'portrait'
      ? 'width: 75px; height: 112px;'
      : art.shape === 'icon'
        ? 'width: 64px; height: 64px; image-rendering: auto;'
        : 'width: 120px; height: 56px;';
  const artMarkup = art.b64
    ? `<img src="data:${art.mime};base64,${art.b64}" class="cover" />`
    : `<div class="placeholder">🎮</div>`;
  const dot = live ? '<span class="dot"></span>' : '';
  return `
    <svg width="480" height="133" xmlns="http://www.w3.org/2000/svg">
      <foreignObject width="480" height="133">
        <div xmlns="http://www.w3.org/1999/xhtml" class="container">
          <style>
            .main { display: flex; align-items: center; }
            .container { border-radius: 5px; padding: 10px 10px 10px 0px; }
            .art { width: 27%; float: left; margin-left: -5px; }
            .content { width: 71%; }
            .title { color: #666; overflow: hidden; margin-top: 3px; font-size: 24px; text-align: center; white-space: nowrap; text-overflow: ellipsis; }
            .line { color: #b3b3b3; font-size: 18px; margin-top: 6px; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .cover { ${coverStyle} border-radius: 5px; object-fit: cover; }
            .placeholder { width: 100px; height: 100px; border-radius: 5px; background: #f0f0f0; font-size: 48px; line-height: 100px; text-align: center; margin: 0 auto; }
            .dot { display: inline-block; width: 10px; height: 10px; border-radius: 5px; background: #1DB954; margin-right: 8px; vertical-align: middle; animation: pulse 1.6s ease-in-out infinite; }
            div { font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif, Apple Color Emoji, Segoe UI Emoji; }
            @keyframes pulse { 0% { opacity: .35; } 50% { opacity: 1; } 100% { opacity: .35; } }
          </style>
          <div class="main">
            <a class="art" href="#" target="_blank">
              <center>
                ${artMarkup}
              </center>
            </a>
            <div class="content">
              <div class="title">${escapeXml(title)}</div>
              <div class="line">${dot}${escapeXml(line1)}</div>
              <div class="line">${escapeXml(line2)}</div>
            </div>
          </div>
        </div>
      </foreignObject>
    </svg>
  `.trim();
}

export async function GET() {
  try {
    const [profile, activity] = await Promise.all([
      fetchProfile(),
      fetchActivity(),
    ]);

    // Live game wins; otherwise the most recently played game per the tracker;
    // otherwise the most-played game of the last two weeks.
    let game: SteamGame | undefined;
    const live = Boolean(profile.inGame);
    if (profile.inGame) {
      game = profile.mostPlayed.find(
        (g) => g.name.toLowerCase() === profile.inGame!.toLowerCase()
      ) ?? {
        name: profile.inGame,
        appId: null,
        logoUrl: null,
        iconUrl: null,
        hoursLast2Weeks: 0,
        hoursOnRecord: 0,
      };
    } else {
      const recent = Object.entries(activity)
        .filter(([, e]) => e.lastPlayed)
        .sort(([, a], [, b]) => (b.lastPlayed! > a.lastPlayed! ? 1 : -1))[0];
      if (recent) {
        const [appId, entry] = recent;
        game = profile.mostPlayed.find((g) => g.appId === appId) ?? {
          name: entry.name,
          appId,
          logoUrl: null,
          iconUrl: null,
          hoursLast2Weeks: entry.hoursLast2Weeks ?? 0,
          hoursOnRecord: entry.hoursOnRecord ?? 0,
        };
      } else {
        game = [...profile.mostPlayed].sort(
          (a, b) => b.hoursLast2Weeks - a.hoursLast2Weeks
        )[0];
      }
    }

    if (!game) {
      return new Response('No game found', { status: 404 });
    }

    if (!game.appId) game.appId = await searchStoreAppId(game.name);
    const art = await getArtwork(game);
    const entry = game.appId ? activity[game.appId] : undefined;
    const since = sinceLabel(entry);
    const when = live
      ? 'Playing now'
      : entry?.lastPlayed
        ? `Last played ${relativeDay(entry.lastPlayed)}`
        : 'Recently played';
    const line1 = since ? `${when} · ${since}` : when;
    const stats: string[] = [];
    if (game.hoursLast2Weeks > 0)
      stats.push(`${formatHours(game.hoursLast2Weeks)} past 2 weeks`);
    if (game.hoursOnRecord > 0)
      stats.push(`${formatHours(game.hoursOnRecord)} total`);
    const line2 = stats.join(' · ');

    const svg = generateSVG(game.name, line1, line2, art, live);

    return new Response(svg, {
      headers: {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 's-maxage=60, stale-while-revalidate=2592000',
      },
    });
  } catch (error) {
    console.error(error);
    return new Response('Error', { status: 500 });
  }
}
