// Everything that talks to YouTube. No backend: only endpoints that browsers
// may call directly (oEmbed, the IFrame player API, and the Data API with a key).

export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
export const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
export const PLAYLIST_ID = /^(PL|OL|UU|FL|LL|RD|UL)[A-Za-z0-9_-]{12,}$/;

export class LookupError extends Error {}

const CHANNEL_ID_HELP =
  'paste the channel ID instead (channel page → …more → Share channel → Copy channel ID), ' +
  'or add a YouTube API key in Settings';

const RESERVED_PATHS = new Set([
  'feed', 'results', 'watch', 'playlist', 'shorts', 'embed', 'live', 'channel', 'c', 'user',
  'about', 'account', 'premium', 'music', 'gaming', 'kids', 'tv', 'redirect', 'hashtag', 'post',
]);

// ---------------------------------------------------------------------------
// Parsing what the user pastes

/**
 * Turns pasted text into things to look up. Every non-empty line is an entry,
 * except `#` headings, which set the category for the lines after them.
 * HTML comments are ignored, so an old videos.md can be pasted whole.
 */
export function parseInput(text, defaultCategory = '') {
  const items = [];
  let category = defaultCategory;
  const lines = text.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^(```|~~~)/.test(line)) continue;

    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) { category = stripFormatting(heading[1]); continue; }

    const content = line.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').trim();
    const base = { text: line, category };

    const urls = content.match(
      /(?:https?:\/\/)?(?:[\w-]+\.)*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\/[^\s<>()[\]"'`]*/gi,
    );
    if (urls) {
      for (const url of urls) items.push({ ...base, ...classifyUrl(url) });
      continue;
    }

    // IDs may contain "_" and "-", so try the text as typed before any markdown clean-up.
    const token = stripFormatting(content);
    const bare = [content, unwrap(content), token].map(idOf).find(Boolean);
    if (bare) { items.push({ ...base, ...bare }); continue; }

    const embedded = content.match(/(?<![\w-])UC[\w-]{22}(?![\w-])/);
    if (embedded) items.push({ ...base, kind: 'channel', id: embedded[0] });
    else if (/^@[A-Za-z0-9._-]{3,30}$/.test(token)) items.push({ ...base, kind: 'channel', handle: token.slice(1) });
    else if (/https?:\/\//i.test(token)) items.push({ ...base, kind: 'invalid', reason: 'Not a YouTube link' });
    else if (token) items.push({ ...base, kind: 'channel', name: token });
  }
  return items;
}

function idOf(s) {
  if (CHANNEL_ID.test(s)) return { kind: 'channel', id: s };
  if (PLAYLIST_ID.test(s)) return { kind: 'playlist', id: s };
  if (VIDEO_ID.test(s) && !/^[a-z]+$/i.test(s)) return { kind: 'video', id: s };
  return null;
}

// Removes one pair of wrapping markdown marks: `x`, **x**, *x*, __x__, ~~x~~.
function unwrap(s) {
  const m = s.match(/^(`+|\*\*|\*|__|~~)(.+)\1$/);
  return m ? m[2].trim() : s;
}

function stripFormatting(s) {
  return s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').trim();
}

export function classifyUrl(raw) {
  let s = raw.replace(/[.,;:!?]+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return { kind: 'invalid', reason: 'Malformed link' }; }

  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const parts = u.pathname.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const v = u.searchParams.get('v');
  const list = u.searchParams.get('list');
  const video = (id) =>
    VIDEO_ID.test(id || '') ? { kind: 'video', id } : { kind: 'invalid', reason: 'That link has no valid video ID' };

  if (host === 'youtu.be') return video(parts[0]);
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return { kind: 'invalid', reason: 'Not a YouTube link' };

  const [first = '', second] = parts;
  if (first === 'playlist') {
    return list ? { kind: 'playlist', id: list } : { kind: 'invalid', reason: 'Playlist link has no list= ID' };
  }
  if (first === 'watch') return video(v);
  if (first === 'embed' && second === 'videoseries' && list) return { kind: 'playlist', id: list };
  if (['shorts', 'embed', 'live', 'v', 'e'].includes(first)) return video(second);
  if (first.startsWith('@')) return { kind: 'channel', handle: first.slice(1) };
  if (first === 'channel' && CHANNEL_ID.test(second || '')) return { kind: 'channel', id: second };
  if (first === 'c' && second) return { kind: 'channel', name: second };
  if (first === 'user' && second) return { kind: 'channel', username: second };
  if (parts.length === 1 && !RESERVED_PATHS.has(first)) return { kind: 'channel', name: first };
  return { kind: 'invalid', reason: 'Unrecognised YouTube link' };
}

// ---------------------------------------------------------------------------
// oEmbed: titles for videos and playlists

export async function oembed(url) {
  let res;
  try {
    res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`);
  } catch {
    throw new LookupError('Network error. Are you offline?');
  }
  if (res.ok) return res.json();
  if (res.status === 401 || res.status === 403) throw new LookupError('The owner does not allow playing it on other sites');
  if (res.status === 400 || res.status === 404) throw new LookupError('Not found (private, deleted or a typo?)');
  throw new LookupError(`YouTube answered ${res.status}`);
}

export async function videoMeta(id) {
  const data = await oembed(`https://www.youtube.com/watch?v=${id}`);
  return { title: data.title || '', channel: data.author_name || '' };
}

// ---------------------------------------------------------------------------
// The IFrame API, shared by the probe below and the watch-page player

let ytPromise = null;

export function loadYT() {
  if (!ytPromise) {
    ytPromise = new Promise((resolve, reject) => {
      if (window.YT && window.YT.Player) { resolve(window.YT); return; }
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof previous === 'function') previous();
        resolve(window.YT);
      };
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        ytPromise = null;
        reject(new LookupError('YouTube\u2019s player did not load. Are you offline, or is a blocker blocking youtube.com?'));
      };
      document.head.append(script);
    });
  }
  return ytPromise;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, message) {
  return Promise.race([promise, sleep(ms).then(() => { throw new LookupError(message); })]);
}

// Lists a playlist's video IDs (up to 200) with no API key: load the list in a
// hidden, muted 1×1 player and read getPlaylist(). Each lookup gets its own
// player, destroyed afterwards, so one list can never leak into the next.
// Lookups run one at a time.
let probeQueue = Promise.resolve();

async function probeList(listId) {
  const YT = await withTimeout(loadYT(), 20000, 'YouTube\u2019s player did not load. Check your connection.');
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:-20px;top:-20px;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;';
  const target = document.createElement('div');
  host.append(target);
  document.body.append(host);

  let player;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let errorCode = null;
      const read = () => {
        const ids = player && player.getPlaylist ? player.getPlaylist() : null;
        return ids && ids.length ? ids.filter((id) => VIDEO_ID.test(id)) : null;
      };
      const finish = (ids) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timer);
        if (ids && ids.length) { resolve(ids); return; }
        // 101 and 150: YouTube won't play these videos outside youtube.com.
        const blocked = errorCode === 101 || errorCode === 150;
        reject(Object.assign(new LookupError(blocked ? 'Blocked on other sites' : 'Not found, private or empty'), {
          code: blocked ? 'blocked' : 'empty',
        }));
      };
      const poll = setInterval(() => { const ids = read(); if (ids) finish(ids); }, 250);
      const timer = setTimeout(() => finish(read()), 15000);
      player = new YT.Player(target, {
        width: 1,
        height: 1,
        playerVars: { listType: 'playlist', list: listId, autoplay: 0, mute: 1, playsinline: 1, controls: 0 },
        // An error can be about the first video only; give the list a moment, then decide.
        events: { onError: (e) => { errorCode = e.data; setTimeout(() => finish(read()), 1500); } },
      });
    });
  } finally {
    try { player && player.destroy(); } catch {}
    host.remove();
  }
}

export function listVideoIds(listId) {
  const run = () => probeList(listId);
  const result = probeQueue.then(run, run);
  probeQueue = result.catch(() => {});
  return result;
}

// ---------------------------------------------------------------------------
// YouTube Data API (optional key): only used to turn @handles and names into channel IDs

async function api(endpoint, params, key) {
  let res;
  try {
    res = await fetch(`https://www.googleapis.com/youtube/v3/${endpoint}?${new URLSearchParams({ ...params, key })}`);
  } catch {
    throw new LookupError('Network error. Are you offline?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new LookupError(`YouTube API key problem: ${data?.error?.message || `HTTP ${res.status}`}`);
  return data;
}

async function channelIdFor(item, apiKey) {
  if (item.id) return item.id;
  const label = item.handle ? `@${item.handle}` : item.username || item.name;
  if (!apiKey) throw new LookupError(`To add ${label}, ${CHANNEL_ID_HELP}`);

  let params;
  if (item.handle) params = { forHandle: `@${item.handle}` };
  else if (item.username) params = { forUsername: item.username };
  else params = { forHandle: `@${item.name.replace(/\s+/g, '')}` };

  let found = (await api('channels', { part: 'id', ...params }, apiKey)).items?.[0]?.id;
  if (!found && (item.name || item.username)) {
    const hit = (await api('search', { part: 'snippet', type: 'channel', q: item.name || item.username, maxResults: '1' }, apiKey)).items?.[0];
    found = hit?.id?.channelId || hit?.snippet?.channelId;
  }
  if (!found) throw new LookupError(`No channel found for ${label}`);
  return found;
}

// ---------------------------------------------------------------------------
// One pasted item → one library entry

/**
 * Returns { type, ref, title, channel, videos } or throws LookupError.
 * `videos` are video IDs. `titles` are any video titles learnt on the way.
 */
export async function resolveItem(item, { apiKey = '' } = {}) {
  if (item.kind === 'invalid') throw new LookupError(item.reason);

  if (item.kind === 'video') {
    const meta = await videoMeta(item.id);
    return { type: 'video', ref: item.id, title: meta.title, channel: meta.channel, videos: [item.id], titles: { [item.id]: meta } };
  }

  if (item.kind === 'playlist') {
    const [info, videos] = await Promise.all([
      oembed(`https://www.youtube.com/playlist?list=${item.id}`).catch(() => ({})),
      listVideoIds(item.id).catch((e) => {
        throw new LookupError(listFailure(e, 'playlist', 'Playlist not found, private or empty'));
      }),
    ]);
    return { type: 'playlist', ref: item.id, title: info.title || 'Playlist', channel: info.author_name || '', videos, titles: {} };
  }

  // Channel: its long-form uploads playlist is "UULF" + the channel ID without "UC".
  const id = await channelIdFor(item, apiKey);
  const videos = await listVideoIds(`UULF${id.slice(2)}`).catch((e) => {
    throw new LookupError(listFailure(e, 'channel', 'No long-form videos found for that channel ID'));
  });
  const first = await videoMeta(videos[0]).catch(() => ({ title: '', channel: '' }));
  return {
    type: 'channel',
    ref: id,
    title: first.channel || 'Channel',
    channel: first.channel || '',
    videos,
    titles: first.title ? { [videos[0]]: first } : {},
  };
}

function listFailure(error, kind, emptyText) {
  if (error.code === 'blocked') {
    return `YouTube doesn\u2019t let this ${kind}\u2019s videos play on other sites (common for music labels like VEVO and for kids\u2019 channels)`;
  }
  return error.code === 'empty' ? emptyText : error.message;
}

/** Re-reads a playlist's or channel's video list. */
export function refreshVideos(entry) {
  if (entry.type === 'video') return Promise.resolve([entry.ref]);
  const listId = uploadsList(entry);
  return listVideoIds(listId).catch((e) => {
    throw new LookupError(listFailure(e, entry.type,
      entry.type === 'channel' ? 'No long-form videos found for this channel' : 'Playlist not found, private or empty'));
  });
}

/** The YouTube list behind a playlist or channel entry ('' for others). */
export const uploadsList = (entry) =>
  entry.type === 'channel' ? `UULF${entry.ref.slice(2)}` : entry.type === 'playlist' ? entry.ref : '';

/**
 * A youtube.com link to hand playback over to YouTube: one video (optionally
 * inside a list, from a time in seconds), or several videos as a temporary list.
 */
export function youtubeLink({ id, list = '', ids = null, t = 0 }) {
  if (ids && ids.length > 1) {
    return `https://www.youtube.com/watch_videos?video_ids=${ids.slice(0, 50).join(',')}`;
  }
  const params = new URLSearchParams({ v: id });
  if (list) params.set('list', list);
  if (t >= 1) params.set('t', `${Math.floor(t)}s`);
  return `https://www.youtube.com/watch?${params}`;
}

export const thumbUrl = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
export const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
export const sourceUrl = (entry) =>
  entry.type === 'video' ? watchUrl(entry.ref)
    : entry.type === 'playlist' ? `https://www.youtube.com/playlist?list=${entry.ref}`
      : `https://www.youtube.com/channel/${entry.ref}`;
