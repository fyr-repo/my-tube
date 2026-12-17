# My Tube

A personal YouTube library. You list videos, playlists and channels in [`videos.md`](videos.md). GitHub Actions turns that list into a static site on GitHub Pages, and videos play in YouTube's official embedded player.

## Adding videos

Edit `videos.md` (on github.com with the pencil icon, or locally), then commit and push. The site rebuilds in about a minute.

```md
# My Tube              ← site name

## Music               ← category
- https://www.youtube.com/watch?v=VIDEO_ID
- https://www.youtube.com/playlist?list=PLAYLIST_ID

## Learning
- @3blue1brown
- https://www.youtube.com/@veritasium
- Kurzgesagt
```

| You paste | You get |
|---|---|
| Video link (`watch?v=`, `youtu.be/`, `/shorts/`, `/live/`) | That video |
| Playlist link (`youtube.com/playlist?list=…`) | The playlist's videos |
| Channel link (`/@name`, `/channel/UC…`, `/c/…`, `/user/…`), `@handle`, or `- Channel Name` | The channel's latest uploads |

- A link copied while watching a playlist (`watch?v=…&list=…`) counts as a single video. To add the whole playlist, use the playlist page's link.
- Sentences without links are ignored. So is anything inside `<!-- -->`.
- If a line can't be loaded, the site shows a banner listing it, and the Actions run shows a warning on that line.
- The workflow also runs daily, so new uploads from your channels appear without a push. GitHub pauses scheduled runs after 60 days with no commits; any push turns them back on.

## How many videos per playlist or channel

With no setup, the build uses YouTube's public feeds: **15** videos per playlist and the **15** latest uploads per channel.

To get more (up to 200 per playlist, 50 per channel), add a free YouTube Data API key:

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable **YouTube Data API v3**.
2. Under *Credentials*, create an **API key**. Restrict it to the YouTube Data API v3.
3. In this repo, go to *Settings → Secrets and variables → Actions → New repository secret*. Name it `YOUTUBE_API_KEY`.
4. Re-run the workflow from the *Actions* tab, or push any change.

The key lives only in GitHub's secrets. It is never written to the site.

## Ad-free playback

Premium works through the embedded player: if you are signed in to YouTube in the same browser, videos play without ads. If you see ads:

- Sign in at youtube.com in this browser (not in a private window).
- Allow youtube.com cookies on this site. Safari's *Prevent cross-site tracking*, Firefox's strict tracking protection (the shield icon) and ad blockers can make the player act signed-out.

Google doesn't formally promise ad-free playback for embeds, but signed-in Premium playback is how it behaves in practice.

## Running locally

```sh
node scripts/build.mjs                    # reads videos.md, writes _site/
python3 -m http.server 8000 -d _site     # open http://localhost:8000
```

The site must be opened over `http://`. YouTube refuses to play embeds on `file://` pages (error 153).

## Files

- `videos.md`: your list (the only file you need to edit)
- `scripts/build.mjs`: looks up each entry and writes `_site/videos.json`. Node 22, no dependencies.
- `site/`: the page (`index.html`, `styles.css`, `app.js`)
- `.github/workflows/deploy.yml`: builds and deploys to GitHub Pages on every push to `main`, daily, and on demand

Videos are embedded, never downloaded. Playback is subject to the [YouTube Terms of Service](https://www.youtube.com/t/terms).
