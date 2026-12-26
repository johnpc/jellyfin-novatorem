#!/usr/bin/env node
// Tracks Steam play activity that the keyless profile XML does not expose:
// when each game was last played and when it was first seen. Run on a
// schedule (see .github/workflows/steam-track.yml) against a checkout of the
// `steam-data` branch; it rewrites steam-activity.json only when something changed.
//
// Detection: the profile reporting a game as the current game, or its lifetime
// or 2-week hours rising above the highest value seen since it was last played,
// marks it "played now". Steam's community servers return slightly stale,
// jittery hour counts (a 2-week figure that should only slide down can bounce
// up 0.1–0.6 h between polls), so a simple "higher than last poll" check
// produced phantom plays; only a new high-water mark counts. New games are
// seeded from public achievement unlock timestamps when the game has any.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const STEAM_ID64 = process.env.STEAM_ID64 || '76561198418389631';
const OUT = process.env.STEAM_ACTIVITY_FILE || 'steam-activity.json';
const USER_AGENT =
  'jellyfin-novatorem steam-track (+https://github.com/johnpc/jellyfin-novatorem)';
// Largest spurious upward wobble observed in Steam's hour counts between polls
// was 0.6 h; a real session shorter than this is still caught by `live`.
const JITTER_HOURS = 0.75;

const unwrap = (t) =>
  (t ?? '')
    .replace(/^<!\[CDATA\[/, '')
    .replace(/\]\]>$/, '')
    .trim();
const tag = (xml, name) =>
  unwrap(xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]);

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.text();
}

async function fetchProfile() {
  const xml = await fetchText(
    `https://steamcommunity.com/profiles/${STEAM_ID64}/?xml=1`
  );
  if (xml.includes('<error>')) throw new Error(`Steam: ${tag(xml, 'error')}`);
  const inGame =
    tag(xml, 'onlineState') === 'in-game'
      ? tag(xml, 'stateMessage')
          .split(/<br\s*\/?>/i)
          .slice(1)
          .join(' ')
          .trim() || null
      : null;
  const games = (
    xml.match(/<mostPlayedGame>[\s\S]*?<\/mostPlayedGame>/g) ?? []
  ).map((b) => ({
    name: tag(b, 'gameName'),
    appId: tag(b, 'gameLink').match(/\/app\/(\d+)/)?.[1] ?? null,
    hoursLast2Weeks: parseFloat(tag(b, 'hoursPlayed')) || 0,
    hoursOnRecord: parseFloat(tag(b, 'hoursOnRecord')) || 0,
  }));
  return { inGame, games };
}

/** Earliest and latest achievement unlock as ISO strings, or nulls. */
async function fetchAchievementSpan(appId) {
  try {
    const xml = await fetchText(
      `https://steamcommunity.com/profiles/${STEAM_ID64}/stats/${appId}/?xml=1`
    );
    const ts = [
      ...xml.matchAll(/<unlockTimestamp>(\d+)<\/unlockTimestamp>/g),
    ].map((m) => Number(m[1]));
    if (!ts.length) return { first: null, last: null };
    return {
      first: new Date(Math.min(...ts) * 1000).toISOString(),
      last: new Date(Math.max(...ts) * 1000).toISOString(),
    };
  } catch {
    return { first: null, last: null };
  }
}

async function loadExisting() {
  try {
    return JSON.parse(await readFile(OUT, 'utf8'));
  } catch {
    return { steamId64: STEAM_ID64, updatedAt: null, games: {} };
  }
}

const now = new Date().toISOString();
const existing = await loadExisting();
const games = { ...existing.games };
const profile = await fetchProfile();

for (const g of profile.games) {
  if (!g.appId) continue;
  const prev = games[g.appId];
  const live =
    profile.inGame && profile.inGame.toLowerCase() === g.name.toLowerCase();

  if (!prev) {
    const span = await fetchAchievementSpan(g.appId);
    // A game whose lifetime hours all fall inside the 2-week window is new.
    const newWhenSeen = g.hoursOnRecord - g.hoursLast2Weeks < 0.5;
    games[g.appId] = {
      name: g.name,
      hoursOnRecord: g.hoursOnRecord,
      hoursLast2Weeks: g.hoursLast2Weeks,
      firstSeen: span.first ?? now,
      firstSeenSource: span.first
        ? 'achievements'
        : newWhenSeen
          ? 'new-game'
          : 'tracker',
      lastPlayed: live ? now : span.last,
      lastPlayedSource: live ? 'live' : span.last ? 'achievements' : null,
      peakHoursOnRecord: g.hoursOnRecord,
      peakHoursLast2Weeks: g.hoursLast2Weeks,
      trackedSince: now,
    };
    continue;
  }

  // High-water marks since the last detected play. Older snapshots predate
  // these fields; fall back to the last observed values.
  const peakOnRecord = prev.peakHoursOnRecord ?? prev.hoursOnRecord ?? 0;
  const peak2Weeks = prev.peakHoursLast2Weeks ?? prev.hoursLast2Weeks ?? 0;
  const played =
    live ||
    g.hoursOnRecord > peakOnRecord + JITTER_HOURS ||
    g.hoursLast2Weeks > peak2Weeks + JITTER_HOURS;
  games[g.appId] = {
    ...prev,
    name: g.name,
    hoursOnRecord: g.hoursOnRecord,
    hoursLast2Weeks: g.hoursLast2Weeks,
    peakHoursOnRecord: played
      ? g.hoursOnRecord
      : Math.max(peakOnRecord, g.hoursOnRecord),
    peakHoursLast2Weeks: played
      ? g.hoursLast2Weeks
      : Math.max(peak2Weeks, g.hoursLast2Weeks),
    ...(played
      ? { lastPlayed: now, lastPlayedSource: live ? 'live' : 'hours' }
      : {}),
  };
}

const next = { steamId64: STEAM_ID64, updatedAt: existing.updatedAt, games };
const changed =
  JSON.stringify(next) !==
  JSON.stringify({ ...existing, games: existing.games ?? {} });
if (changed) {
  next.updatedAt = now;
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(next, null, 2) + '\n');
  console.log(`updated ${OUT}`);
} else {
  console.log('no change');
}
