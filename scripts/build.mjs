#!/usr/bin/env node
// Builds the static site into _site/ from videos.md + site/.
//
//   node scripts/build.mjs [path/to/videos.md]
//
// With no YOUTUBE_API_KEY it uses YouTube's public oEmbed and RSS feeds
// (playlists and channels: latest 15 videos). With a key it uses the
// YouTube Data API v3 (playlists: up to 200, channels: latest 50).

import { readFile, writeFile, mkdir, cp, rm, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INPUT = path.resolve(process.cwd(), process.argv[2] || path.join(ROOT, 'videos.md'));
const SITE_DIR = path.join(ROOT, 'site');
const OUT_DIR = path.join(ROOT, '_site');
const API_KEY = (process.env.YOUTUBE_API_KEY || '').trim();
const IN_CI = process.env.GITHUB_ACTIONS === 'true';
const INPUT_LABEL = path.relative(ROOT, INPUT).startsWith('..') ? path.basename(INPUT) : path.relative(ROOT, INPUT);

const RSS_LIMIT = 15; // what YouTube's feeds return
const API_PLAYLIST_LIMIT = 200;
const API_CHANNEL_LIMIT = 50;
const CONCURRENCY = 4;

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  // Skips the EU cookie-consent interstitial on channel pages.
  Cookie: 'SOCS=CAI; CONSENT=YES+',
};

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const RESERVED_PATHS = new Set([
  'feed', 'results', 'watch', 'playlist', 'shorts', 'embed', 'live', 'channel', 'c', 'user',
  'about', 'account', 'premium', 'music', 'gaming', 'kids', 'tv', 'redirect', 'hashtag', 'post',
]);

// ---------------------------------------------------------------------------
// Markdown → entries

/** One thing to look up: a video, playlist or channel, with where it came from. */
function parseMarkdown(md) {
  // Drop HTML comments but keep line numbers stable.
  md = md.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));

  const entries = [];
  let title = 'My Tube';
  let sawTitle = false;
  let category = 'Videos';
  let inFence = false;

  md.split(/\r?\n/).forEach((rawLine, i) => {
    const lineNo = i + 1;
    const line = rawLine.trim();
    if (/^(```|~~~)/.test(line)) { inFence = !inFence; return; }
    if (inFence || !line) return;

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      const text = stripFormatting(heading[2]);
      if (heading[1].length === 1 && !sawTitle) { title = text; sawTitle = true; }
      else category = text;
      return;
    }

    const listItem = line.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    const content = listItem ? listItem[1].trim() : line;
    const base = { line: lineNo, text: line, category };

    const urls = content.match(
      /(?:https?:\/\/)?(?:[\w-]+\.)*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\/[^\s<>()[\]"'`]*/gi,
    );
    if (urls) {
      for (const url of urls) entries.push({ ...base, ...classifyUrl(url) });
      return;
    }

    const handle = content.match(/^@([A-Za-z0-9._-]{3,30})$/);
    if (handle) { entries.push({ ...base, kind: 'channel', handle: handle[1] }); return; }

    if (!listItem) return; // plain paragraph: a note, ignored

    if (/https?:\/\//i.test(content)) {
      entries.push({ ...base, kind: 'invalid', reason: 'Not a YouTube link' });
      return;
    }
    const name = stripFormatting(content);
    if (name) entries.push({ ...base, kind: 'channel', name });
  });

  return { title, entries };
}

function stripFormatting(s) {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim();
}

function classifyUrl(raw) {
  let s = raw.replace(/[.,;:!?]+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return { kind: 'invalid', reason: 'Malformed URL' }; }

  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const v = u.searchParams.get('v');
  const list = u.searchParams.get('list');
  const video = (id) =>
    VIDEO_ID.test(id || '') ? { kind: 'video', id } : { kind: 'invalid', reason: 'Bad video ID' };

  if (host === 'youtu.be') return video(parts[0]);
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') {
    return { kind: 'invalid', reason: 'Not a YouTube link' };
  }

  const [first = '', second] = parts;
  if (first === 'playlist') {
    return list ? { kind: 'playlist', id: list } : { kind: 'invalid', reason: 'Playlist link has no list= ID' };
  }
  if (first === 'watch') return video(v);
  if (first === 'embed' && second === 'videoseries' && list) return { kind: 'playlist', id: list };
  if (['shorts', 'embed', 'live', 'v', 'e'].includes(first)) return video(second);
  if (first.startsWith('@')) return { kind: 'channel', handle: first.slice(1) };
  if (first === 'channel' && CHANNEL_ID.test(second || '')) return { kind: 'channel', id: second };
  if (first === 'c' && second) return { kind: 'channel', customPath: `c/${second}` };
  if (first === 'user' && second) return { kind: 'channel', username: second };
  if (parts.length === 1 && !RESERVED_PATHS.has(first)) return { kind: 'channel', customPath: first };
  return { kind: 'invalid', reason: 'Unrecognised YouTube link' };
}

// ---------------------------------------------------------------------------
// HTTP helpers

class LookupError extends Error {}

async function request(url, { asJson = false, headers = {} } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { ...HEADERS, ...headers }, signal: AbortSignal.timeout(20000) });
      if (res.ok) return asJson ? res.json() : res.text();
      const body = await res.text().catch(() => '');
      const err = new LookupError(`HTTP ${res.status}`);
      err.status = res.status;
      err.body = body;
      if (res.status < 500 && res.status !== 429) throw err; // not worth retrying
      lastErr = err;
    } catch (e) {
      if (e instanceof LookupError && e.status && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
  throw lastErr;
}

const xmlDecode = (s) =>
  s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
    if (named) return named;
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : m;
  });

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? xmlDecode(m[1].trim()) : '';
};

// ---------------------------------------------------------------------------
// Keyless lookups (oEmbed + RSS + channel page)

async function oembed(url) {
  try {
    return await request(
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`,
      { asJson: true },
    );
  } catch (e) {
    if (e.status === 401 || e.status === 403) throw new LookupError('The owner has disabled embedding');
    if (e.status === 404 || e.status === 400) throw new LookupError('Not found (private, deleted or a typo?)');
    throw e;
  }
}

async function rssFeed(query) {
  let xml;
  try {
    xml = await request(`https://www.youtube.com/feeds/videos.xml?${query}`);
  } catch (e) {
    if (e.status === 404) throw new LookupError('Feed not found');
    throw e;
  }
  const head = xml.split('<entry>')[0];
  const items = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, entry]) => ({
    id: tag(entry, 'yt:videoId'),
    title: tag(entry, 'title'),
    channel: tag(entry.match(/<author>[\s\S]*?<\/author>/)?.[0] || '', 'name'),
    published: tag(entry, 'published'),
  })).filter((it) => VIDEO_ID.test(it.id));
  return { title: tag(head, 'title'), author: tag(head.match(/<author>[\s\S]*?<\/author>/)?.[0] || '', 'name'), items };
}

async function resolveChannelPage(pagePath) {
  let html;
  try {
    html = await request(`https://www.youtube.com/${pagePath}`);
  } catch (e) {
    if (e.status === 404) throw new LookupError(`No channel at youtube.com/${pagePath}`);
    throw e;
  }
  const id =
    html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1] ||
    html.match(/"externalId":"(UC[\w-]{22})"/)?.[1] ||
    html.match(/"channelId":"(UC[\w-]{22})"/)?.[1];
  if (!id) throw new LookupError(`Couldn't read a channel ID from youtube.com/${pagePath}`);
  const name = xmlDecode(html.match(/<meta property="og:title" content="([^"]*)"/)?.[1] || '');
  return { id, name };
}

function channelPagePath(entry) {
  if (entry.handle) return `@${entry.handle}`;
  if (entry.customPath) return entry.customPath;
  if (entry.username) return `user/${entry.username}`;
  if (entry.name) return `@${entry.name.replace(/\s+/g, '')}`;
  return null;
}

const keyless = {
  async video(entry) {
    const data = await oembed(`https://www.youtube.com/watch?v=${entry.id}`);
    return { videos: [{ id: entry.id, title: data.title, channel: data.author_name }] };
  },

  async playlist(entry) {
    const feed = await rssFeed(`playlist_id=${encodeURIComponent(entry.id)}`).catch((e) => {
      throw e.message === 'Feed not found' ? new LookupError('Playlist not found or private') : e;
    });
    let title = feed.title;
    if (!title) title = (await oembed(`https://www.youtube.com/playlist?list=${entry.id}`).catch(() => ({}))).title || '';
    return {
      source: { type: 'playlist', title, id: entry.id },
      videos: feed.items,
      note: feed.items.length >= RSS_LIMIT ? `first ${RSS_LIMIT} only (add a YOUTUBE_API_KEY for more)` : '',
    };
  },

  async channel(entry) {
    let id = entry.id;
    if (!id) {
      try {
        id = (await resolveChannelPage(channelPagePath(entry))).id;
      } catch (e) {
        if (entry.name && e instanceof LookupError) {
          throw new LookupError(
            `No channel with the handle @${entry.name.replace(/\s+/g, '')}; paste the channel's URL or @handle instead`,
          );
        }
        throw e;
      }
    }
    let feed;
    try {
      feed = await rssFeed(`channel_id=${id}`);
    } catch {
      feed = await rssFeed(`playlist_id=UU${id.slice(2)}`); // uploads playlist: same videos
    }
    return {
      source: { type: 'channel', title: feed.author || feed.title, id },
      videos: feed.items,
      note: feed.items.length >= RSS_LIMIT ? `latest ${RSS_LIMIT} only (add a YOUTUBE_API_KEY for more)` : '',
    };
  },
};

// ---------------------------------------------------------------------------
// YouTube Data API v3 lookups (used when YOUTUBE_API_KEY is set)

async function api(endpoint, params) {
  const qs = new URLSearchParams({ ...params, key: API_KEY });
  try {
    return await request(`https://www.googleapis.com/youtube/v3/${endpoint}?${qs}`, { asJson: true });
  } catch (e) {
    let reason = '';
    try { reason = JSON.parse(e.body).error.errors[0].reason; } catch {}
    const err = new Error(`YouTube API ${endpoint}: ${e.message}${reason ? ` (${reason})` : ''}`);
    err.apiFailure = true; // key/quota problem: fall back to keyless
    throw err;
  }
}

async function apiPlaylistItems(playlistId, limit) {
  const videos = [];
  let pageToken;
  do {
    const data = await api('playlistItems', {
      part: 'snippet,contentDetails,status',
      playlistId,
      maxResults: '50',
      ...(pageToken ? { pageToken } : {}),
    }).catch((e) => {
      if (/playlistNotFound/.test(e.message)) throw new LookupError('Playlist not found or private');
      throw e;
    });
    for (const item of data.items || []) {
      const s = item.snippet;
      if (!s || ['private', 'privacyStatusUnspecified'].includes(item.status?.privacyStatus)) continue;
      if (s.title === 'Private video' || s.title === 'Deleted video') continue;
      videos.push({
        id: item.contentDetails.videoId,
        title: s.title,
        channel: s.videoOwnerChannelTitle || s.channelTitle,
        published: item.contentDetails.videoPublishedAt || s.publishedAt,
      });
    }
    pageToken = data.nextPageToken;
  } while (pageToken && videos.length < limit);
  return videos.slice(0, limit);
}

const withApi = {
  video: keyless.video, // oEmbed already gives everything a card needs

  async playlist(entry) {
    const meta = await api('playlists', { part: 'snippet', id: entry.id });
    const pl = meta.items?.[0];
    if (!pl) throw new LookupError('Playlist not found or private');
    return {
      source: { type: 'playlist', title: pl.snippet.title, id: entry.id },
      videos: await apiPlaylistItems(entry.id, API_PLAYLIST_LIMIT),
    };
  },

  async channel(entry) {
    let params;
    if (entry.id) params = { id: entry.id };
    else if (entry.handle) params = { forHandle: `@${entry.handle}` };
    else if (entry.username) params = { forUsername: entry.username };
    else if (entry.customPath) params = { id: (await resolveChannelPage(entry.customPath)).id };
    else params = { forHandle: `@${entry.name.replace(/\s+/g, '')}` };

    let ch = (await api('channels', { part: 'snippet,contentDetails', ...params })).items?.[0];
    if (!ch && entry.name) {
      // Plain name that isn't a handle: take the top channel search result.
      const hit = (await api('search', { part: 'snippet', type: 'channel', q: entry.name, maxResults: '1' })).items?.[0];
      if (hit) ch = (await api('channels', { part: 'snippet,contentDetails', id: hit.id.channelId })).items?.[0];
    }
    if (!ch) throw new LookupError('Channel not found');
    return {
      source: { type: 'channel', title: ch.snippet.title, id: ch.id },
      videos: await apiPlaylistItems(ch.contentDetails.relatedPlaylists.uploads, API_CHANNEL_LIMIT),
    };
  },
};

// ---------------------------------------------------------------------------
// Build

let apiDisabledReason = '';

async function resolveEntry(entry) {
  if (entry.kind === 'invalid') throw new LookupError(entry.reason);
  if (API_KEY && !apiDisabledReason) {
    try {
      return await withApi[entry.kind](entry);
    } catch (e) {
      if (!e.apiFailure) throw e;
      apiDisabledReason = e.message;
      warn(`YouTube API unavailable, falling back to RSS feeds: ${e.message}`);
    }
  }
  return keyless[entry.kind](entry);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}

function warn(msg, line) {
  if (IN_CI) console.log(`::warning file=${INPUT_LABEL}${line ? `,line=${line}` : ''}::${msg}`);
  else console.warn(`warning: ${line ? `${INPUT_LABEL}:${line}: ` : ''}${msg}`);
}

async function main() {
  let md;
  try {
    md = await readFile(INPUT, 'utf8');
  } catch {
    console.error(`Can't read ${INPUT}`);
    process.exit(1);
  }

  const { title, entries } = parseMarkdown(md);
  const mode = API_KEY ? 'api' : 'rss';
  console.log(`Building "${title}" from ${path.relative(process.cwd(), INPUT) || INPUT}: ${entries.length} entries, ${mode} mode`);

  const results = await mapLimit(entries, CONCURRENCY, async (entry) => {
    try {
      return { entry, ...(await resolveEntry(entry)) };
    } catch (e) {
      return { entry, error: e instanceof LookupError ? e.message : `Lookup failed: ${e.message}` };
    }
  });

  const seen = new Set();
  const videos = [];
  const errors = [];
  const categories = [];

  for (const r of results) {
    const { entry } = r;
    if (r.error) {
      errors.push({ line: entry.line, text: entry.text, reason: r.error });
      warn(r.error, entry.line);
      continue;
    }
    if (!r.videos.length) {
      errors.push({ line: entry.line, text: entry.text, reason: 'No playable videos found' });
      warn('No playable videos found', entry.line);
      continue;
    }
    let added = 0;
    for (const v of r.videos) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      videos.push({
        id: v.id,
        title: v.title || 'Untitled',
        channel: v.channel || r.source?.title || '',
        category: entry.category,
        ...(r.source ? { source: r.source } : {}),
        ...(v.published ? { published: v.published } : {}),
      });
      added++;
    }
    if (added && !categories.includes(entry.category)) categories.push(entry.category);
    const label = r.source ? `${r.source.type} "${r.source.title}"` : `video "${r.videos[0].title}"`;
    const count = added ? `${added} added` : 'already listed above, skipped';
    console.log(`  line ${entry.line}: ${label}: ${count}${r.note ? `, ${r.note}` : ''}`);
  }

  console.log(`${videos.length} videos, ${errors.length} problem(s)`);

  if (entries.length && !videos.length) {
    console.error('No videos could be loaded at all; not publishing an empty site.');
    process.exit(1);
  }

  const data = {
    title,
    generatedAt: new Date().toISOString(),
    mode: apiDisabledReason ? 'rss' : mode,
    categories,
    videos,
    errors,
  };

  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });
  await cp(SITE_DIR, OUT_DIR, { recursive: true });
  await writeFile(path.join(OUT_DIR, 'videos.json'), JSON.stringify(data, null, 2));
  console.log(`Wrote ${path.relative(process.cwd(), OUT_DIR) || OUT_DIR}/`);

  if (IN_CI && process.env.GITHUB_STEP_SUMMARY) {
    const rows = errors.map((e) => `| ${e.line} | \`${e.text.replace(/[|`]/g, ' ')}\` | ${e.reason} |`).join('\n');
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `### ${title}\n\n${videos.length} videos in ${categories.length} categories (${data.mode} mode).\n\n` +
        (errors.length ? `**${errors.length} line(s) in videos.md couldn't be loaded:**\n\n| Line | Text | Reason |\n|---|---|---|\n${rows}\n` : ''),
    );
  }
}

main();
