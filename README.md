# My Tube

A personal library of YouTube videos, playlists and channels that you can install as an app on iPhone, iPad, Android and desktop. Everything is stored in your browser (localStorage). There is no server and no account, and backups are plain files you export and import.

**App:** https://fyr-repo.github.io/my-tube/

## Install it

| Device | How |
|---|---|
| **Android** (Chrome) | Open the app → **⋯ → Install app** (or Chrome's menu → *Install app*). |
| **iPhone / iPad** | Open the app in **Safari** → **Share** → **Add to Home Screen** → **Add**. |
| **Desktop** (Chrome, Edge) | **⋯ → Install app**, or the install icon in the address bar. Mac Safari: *File → Add to Dock*. |

On iPhone and iPad, the home-screen app has **its own storage, separate from Safari**. If you added things in Safari first, export a backup there and import it in the app.

## Use it

- **+ Add** opens a popup. Paste one item per line:
  - a **video** link (`watch?v=`, `youtu.be/`, `/shorts/`, `/live/`)
  - a **playlist** link (`youtube.com/playlist?list=…`)
  - a **channel ID** (`UC…`) or a `youtube.com/channel/UC…` link. To find a channel's ID on YouTube: channel page → *…more* → *Share channel* → *Copy channel ID*. A bare ID works on its own line, in backticks, or inside other text such as `Channel ID: UC…`.
  - Some channels and playlists, often music labels like VEVO and kids' channels, can't be added: YouTube won't play their videos on other sites, and the popup says so.
  - `## Heading` lines set the category for the lines after them. The optional *Category* field does the same for the whole batch.
- **The accordion:** tap an entry to open it, then tap a video to watch. Playlists show all their videos (up to 200). Channels show their latest 200 long-form uploads; Shorts aren't included.
- **↻** re-reads a YouTube playlist or channel. Lists also refresh by themselves when you open them, if they're more than 6 hours old.
- **🗑** removes an entry, with **Undo** in the message that pops up.
- **Watch page:** Up next plays the rest of the entry, then the following entries. Turn *Autoplay* off to stop after each video.

### Background play

A web app can't keep playing once it's closed, and YouTube's embedded player stops when the page is hidden. Premium's background play only works in the YouTube app. So the watch page has an **Open in YouTube** button. It pauses here and continues in the YouTube app at the same moment:

- a video from a YouTube playlist or channel opens together with that list;
- a video from one of your own playlists opens with the next videos (up to 50) as a temporary YouTube list, starting from the beginning of the video;
- on iPhone and iPad it uses the YouTube app's own link (`youtube://`); on Android it opens the app, or the website if the app isn't installed; on a computer it opens youtube.com in a new tab.

### Pending, completed and priority

Every video has a **⋯** button. It opens a sheet where you set:

- **Status:** None, **Pending** (to watch) or **Completed** (watched). Nothing changes by itself; you mark videos yourself.
- **Priority:** None, **High**, **Medium** or **Low**.
- **Save to playlist**, which used to be its own button.

On the watch page, **Mark** opens the same sheet. Marks belong to the video, so a video shows the same tags wherever it appears. Completed videos are dimmed.

The **filter bar** above the library (**All · Pending · Completed · Priority**, with counts) shows the matching videos from across your library. The Priority list is sorted High, Medium, Low. **Play all** plays the list, and Up next follows it. If you change a video's marks while watching, Up next doesn't reshuffle; it updates the next time you start the list.

Marks are saved on the device and included in backups. Importing with *Merge* adds marks for videos you haven't marked; *Replace* swaps them too, with Undo.

### Your own playlists

- **Create one:** use **⋯ → New playlist**, or the *New playlist* box in the Save dialog. Give it a name and, optionally, a category. It appears in the accordion marked **My playlist**.
- **Add videos:**
  - Tap **⋯ → Save to playlist** next to any video in your library, or **Save to playlist** on the watch page. Tick or untick playlists, or create a new one right there.
  - Or open the playlist and tap **Add videos** to paste links. A video link adds that video; a YouTube playlist link adds all its videos. Channels can't go into your own playlists.
- **Play** starts from the top. Up next follows your order.
- **Edit** lets you rename it, change its category, move videos up and down, and remove them (with Undo). **🗑** deletes the whole playlist (also with Undo).
- Your playlists are saved on the device like everything else and are included in backups. Importing with *Merge* adds any videos a playlist is missing.

### Channel @handles

A browser can't turn an `@handle` into a channel ID without help. Either paste the channel ID instead, or add a free **YouTube Data API key** in **⋯ → Settings**:

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable **YouTube Data API v3**.
2. Under *Credentials*, create an **API key**. Restricting it to the YouTube Data API v3 and to `https://fyr-repo.github.io/*` is a good idea.
3. Paste it in Settings. It stays on that device and is never included in backups.

## Backups and moving between devices

- **⋯ → Export backup** saves `my-tube-backup-YYYY-MM-DD.json`. On phones it opens the share sheet, so you can save it to Files or Drive, or AirDrop it.
- **⋯ → Import backup** reads that file, then asks:
  - **Merge** adds only the entries you don't have.
  - **Replace** swaps your whole library for the backup, with Undo.
- The bottom of the library shows when you last backed up.

Your library lives only in that browser or app on that device. Clearing site data, uninstalling the app, or (in Safari) not visiting for about 7 days can erase it. Export a backup now and then.

**Persistent storage** isn't a setting you switch on. The app asks the browser for it automatically when you add, import or export, and the browser decides by itself (Firefox may ask you; Chrome and Safari decide silently, usually saying yes once the app is installed or used regularly). **⋯ → Settings** shows whether it's on, with a button to ask again. On iPhone and iPad, the home-screen app keeps its own storage and isn't cleared after 7 days like Safari.

## Ad-free playback

Videos play in YouTube's official embedded player. If you're signed in to YouTube in the same browser with a Premium account, they play without ads:

- **Desktop and Android (Chrome):** works when you're signed in to youtube.com in that browser. Private windows, ad blockers and strict tracking protection (Firefox's shield icon, Safari's cross-site tracking prevention) can make the player act signed out.
- **iPhone and iPad:** Apple's browser engine blocks the cookies the embedded player needs by default, so ads will probably appear. Turning off *Settings → Safari → Prevent Cross-Site Tracking* may help in Safari. Inside the home-screen app it's untested.

Google doesn't formally promise ad-free playback for embedded videos, so treat this as how it behaves in practice.

## How it works

Plain static files in `site/`, with no build step and no backend:

| File | Role |
|---|---|
| `index.html`, `styles.css` | The page, built for phones first. |
| `app.js` | Accordion, Add popup, your own playlists, menu, backups, install, watch page. |
| `youtube.js` | Link parsing and YouTube lookups: oEmbed for titles; a hidden embedded player's `getPlaylist()` for playlist and channel video lists (a channel's long-form uploads playlist is `UULF` + its ID); the Data API only for @handles when a key is set. |
| `store.js` | localStorage (library and your own playlists), title cache, undo, backup format and checks. |
| `sw.js`, `manifest.webmanifest`, `icons/` | What makes it installable and able to open offline. |

`.github/workflows/deploy.yml` publishes `site/` to GitHub Pages on every push to `main`.

**Run locally:** `python3 -m http.server 8000 -d site`, then open http://localhost:8000. It must be `http://`, not a `file://` page, for YouTube's player and the service worker to work.

**After changing files**, bump `VERSION` in `site/sw.js` so installed apps drop the old cached copy.

Videos are embedded, never downloaded. Playback is subject to the [YouTube Terms of Service](https://www.youtube.com/t/terms).
