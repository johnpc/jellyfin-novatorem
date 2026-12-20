const JELLYFIN_URL = process.env.JELLYFIN_URL!;
const JELLYFIN_API_KEY = process.env.JELLYFIN_API_KEY!;
const JELLYFIN_USERNAME = process.env.JELLYFIN_USERNAME!;
const JELLYFIN_HEADERS = {
  Authorization: `MediaBrowser Token="${JELLYFIN_API_KEY}"`,
};

// Books in Jellyfin are `Type: AudioBook` items. A multi-part book is a folder
// of several files sharing one ParentId; a single-file (m4b) book is one item.
interface BookItem {
  Name: string;
  Id: string;
  Type: string;
  Album?: string;
  AlbumArtist?: string;
  Artists?: string[];
  ParentId?: string;
  IndexNumber?: number | null;
  RunTimeTicks?: number;
  ImageTags?: { Primary?: string };
  UserData?: {
    PlaybackPositionTicks?: number;
    PlayedPercentage?: number;
    Played?: boolean;
    LastPlayedDate?: string;
  };
}

interface JellyfinSession {
  UserId: string;
  NowPlayingItem?: BookItem;
  PlayState?: { PositionTicks?: number };
}

const TICKS_PER_SECOND = 10_000_000;

let cachedUserId: string | null = null;

async function getUserId(): Promise<string> {
  if (cachedUserId) return cachedUserId;
  const res = await fetch(`${JELLYFIN_URL}/Users`, {
    headers: JELLYFIN_HEADERS,
  });
  const users = await res.json();
  const user = users.find(
    (u: { Name: string; Id: string }) =>
      u.Name.toLowerCase() === JELLYFIN_USERNAME.toLowerCase()
  );
  cachedUserId = user.Id;
  return user.Id;
}

async function getSessions(userId: string): Promise<JellyfinSession[]> {
  const res = await fetch(`${JELLYFIN_URL}/Sessions`, {
    headers: JELLYFIN_HEADERS,
  });
  const sessions = await res.json();
  return sessions.filter((s: JellyfinSession) => s.UserId === userId);
}

const BOOK_FIELDS =
  'Album,AlbumArtist,Artists,ParentId,IndexNumber,RunTimeTicks';

async function getBooks(
  userId: string,
  params: Record<string, string>
): Promise<BookItem[]> {
  const query = new URLSearchParams({
    IncludeItemTypes: 'AudioBook',
    Recursive: 'true',
    SortBy: 'DatePlayed',
    SortOrder: 'Descending',
    Fields: BOOK_FIELDS,
    ...params,
  });
  const res = await fetch(`${JELLYFIN_URL}/Users/${userId}/Items?${query}`, {
    headers: JELLYFIN_HEADERS,
  });
  const data = await res.json();
  return data.Items ?? [];
}

/** All parts of a multi-file book, in reading order. Single-file books return
 * just themselves. */
async function getBookParts(
  userId: string,
  item: BookItem
): Promise<BookItem[]> {
  if (!item.ParentId || item.IndexNumber == null) return [item];
  const parts = await getBooks(userId, {
    ParentId: item.ParentId,
    SortBy: 'IndexNumber',
    SortOrder: 'Ascending',
    Limit: '500',
  });
  return parts.length ? parts : [item];
}

/** Book-level progress: finished parts count in full, the current part counts
 * its resume position, later parts count zero. */
function bookProgress(
  parts: BookItem[],
  current: BookItem,
  currentPositionTicks: number
): { fraction: number; remainingTicks: number } {
  let total = 0;
  let listened = 0;
  let passedCurrent = false;
  for (const part of parts) {
    const run = part.RunTimeTicks ?? 0;
    total += run;
    if (part.Id === current.Id) {
      // A finished part reports position 0 but Played=true; count it in full.
      const finishedPart = currentPositionTicks === 0 && part.UserData?.Played;
      listened += finishedPart ? run : Math.min(currentPositionTicks, run);
      passedCurrent = true;
    } else if (!passedCurrent) {
      listened += part.UserData?.Played ? run : 0;
    }
  }
  if (total === 0) return { fraction: 0, remainingTicks: 0 };
  return {
    fraction: Math.max(0, Math.min(1, listened / total)),
    remainingTicks: Math.max(0, total - listened),
  };
}

function formatDuration(ticks: number): string {
  const totalMinutes = Math.round(ticks / TICKS_PER_SECOND / 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

async function getImageBase64(itemIds: string[]): Promise<string> {
  for (const id of itemIds) {
    const res = await fetch(`${JELLYFIN_URL}/Items/${id}/Images/Primary`, {
      headers: JELLYFIN_HEADERS,
    });
    if (res.ok) {
      const buffer = await res.arrayBuffer();
      return Buffer.from(buffer).toString('base64');
    }
  }
  return '';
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
  author: string,
  progressLabel: string,
  fraction: number,
  imageB64: string
): string {
  const pct = Math.round(fraction * 100);
  return `
    <svg width="480" height="133" xmlns="http://www.w3.org/2000/svg">
      <foreignObject width="480" height="133">
        <div xmlns="http://www.w3.org/1999/xhtml" class="container">
          <style>
            .main { display: flex; }
            .container { border-radius: 5px; padding: 10px 10px 10px 0px; }
            .art { width: 27%; float: left; margin-left: -5px; }
            .content { width: 71%; }
            .title { color: #666; overflow: hidden; margin-top: 3px; font-size: 24px; text-align: center; white-space: nowrap; text-overflow: ellipsis; }
            .author { color: #b3b3b3; font-size: 20px; margin-top: 4px; text-align: center; margin-bottom: 5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .progress { color: #b3b3b3; font-size: 15px; margin-top: 6px; text-align: center; }
            .track { width: 80%; height: 6px; margin: 8px auto 0 auto; border-radius: 3px; background: #e0e0e0; }
            .fill { width: ${pct}%; height: 6px; border-radius: 3px; background: #1DB954cc; }
            .cover { width: 100px; height: 100px; border-radius: 5px; object-fit: cover; }
            div { font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif, Apple Color Emoji, Segoe UI Emoji; }
          </style>
          <div class="main">
            <a class="art" href="#" target="_blank">
              <center>
                <img src="data:image/jpeg;base64,${imageB64}" class="cover" />
              </center>
            </a>
            <div class="content">
              <div class="title">${escapeXml(title)}</div>
              <div class="author">${escapeXml(author)}</div>
              <div class="track"><div class="fill"></div></div>
              <div class="progress">${escapeXml(progressLabel)}</div>
            </div>
          </div>
        </div>
      </foreignObject>
    </svg>
  `.trim();
}

export async function GET() {
  try {
    const userId = await getUserId();
    const [sessions, resumable, recent] = await Promise.all([
      getSessions(userId),
      getBooks(userId, { Filters: 'IsResumable', Limit: '1' }),
      getBooks(userId, { Limit: '1' }),
    ]);

    // Prefer a live session, then the most recently played in-progress book,
    // then whatever was played last.
    const live = sessions.find((s) => s.NowPlayingItem?.Type === 'AudioBook');
    let item: BookItem | undefined = live?.NowPlayingItem;
    let positionTicks = live?.PlayState?.PositionTicks ?? 0;
    let isLive = Boolean(item);

    if (!item && resumable[0]) {
      item = resumable[0];
      positionTicks = item.UserData?.PlaybackPositionTicks ?? 0;
    }
    if (!item && recent[0]) {
      item = recent[0];
      positionTicks = item.UserData?.PlaybackPositionTicks ?? 0;
      isLive = false;
    }

    if (!item) {
      return new Response('No book found', { status: 404 });
    }

    const parts = await getBookParts(userId, item);
    const { fraction, remainingTicks } = bookProgress(
      parts,
      item,
      positionTicks
    );
    const imageB64 = await getImageBase64(
      [item.Id, item.ParentId].filter((id): id is string => Boolean(id))
    );

    const title = item.Album || item.Name;
    const author = item.AlbumArtist || item.Artists?.[0] || '';
    const pct = Math.round(fraction * 100);
    const finished = !isLive && fraction >= 0.999;
    const progressLabel = finished
      ? 'Finished'
      : `${isLive ? 'Listening now · ' : ''}${pct}% · ${formatDuration(remainingTicks)} left`;

    const svg = generateSVG(title, author, progressLabel, fraction, imageB64);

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
