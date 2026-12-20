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
      hoursLast2Weeks: parseFloat(tag(block, 'hoursPlayed')) || 0,
      hoursOnRecord: parseFloat(tag(block, 'hoursOnRecord')) || 0,
    });
  }
  return { inGame, mostPlayed };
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

/** Portrait library art first, then the capsule from the XML. Returns the
 * base64 body and whether it is portrait (so the SVG can size it). */
async function getArtwork(
  game: SteamGame
): Promise<{ b64: string; portrait: boolean }> {
  const candidates: { url: string; portrait: boolean }[] = [];
  if (game.appId) {
    candidates.push({
      url: `${STEAM_ASSETS}/${game.appId}/library_600x900.jpg`,
      portrait: true,
    });
    candidates.push({
      url: `${STEAM_ASSETS}/${game.appId}/header.jpg`,
      portrait: false,
    });
  }
  if (game.logoUrl) candidates.push({ url: game.logoUrl, portrait: false });

  for (const c of candidates) {
    const res = await fetch(c.url, { headers: { 'User-Agent': USER_AGENT } });
    if (res.ok) {
      const buffer = await res.arrayBuffer();
      return {
        b64: Buffer.from(buffer).toString('base64'),
        portrait: c.portrait,
      };
    }
  }
  return { b64: '', portrait: false };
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
  art: { b64: string; portrait: boolean },
  live: boolean
): string {
  const coverStyle = art.portrait
    ? 'width: 75px; height: 112px;'
    : 'width: 120px; height: 56px;';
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
            .dot { display: inline-block; width: 10px; height: 10px; border-radius: 5px; background: #1DB954; margin-right: 8px; vertical-align: middle; animation: pulse 1.6s ease-in-out infinite; }
            div { font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif, Apple Color Emoji, Segoe UI Emoji; }
            @keyframes pulse { 0% { opacity: .35; } 50% { opacity: 1; } 100% { opacity: .35; } }
          </style>
          <div class="main">
            <a class="art" href="#" target="_blank">
              <center>
                <img src="data:image/jpeg;base64,${art.b64}" class="cover" />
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
    const profile = await fetchProfile();

    // Live game wins; otherwise the most-played game of the last two weeks.
    let game: SteamGame | undefined;
    const live = Boolean(profile.inGame);
    if (profile.inGame) {
      game = profile.mostPlayed.find(
        (g) => g.name.toLowerCase() === profile.inGame!.toLowerCase()
      ) ?? {
        name: profile.inGame,
        appId: null,
        logoUrl: null,
        hoursLast2Weeks: 0,
        hoursOnRecord: 0,
      };
    } else {
      game = [...profile.mostPlayed].sort(
        (a, b) => b.hoursLast2Weeks - a.hoursLast2Weeks
      )[0];
    }

    if (!game) {
      return new Response('No game found', { status: 404 });
    }

    const art = await getArtwork(game);
    const line1 = live ? 'Playing now' : 'Recently played';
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
