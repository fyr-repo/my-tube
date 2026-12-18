# My Tube

A personal library of YouTube videos, playlists and channels that you can install as an app on iPhone, iPad, Android and desktop. Everything is stored in your browser (localStorage), so it opens and works offline. You can also sign in to keep your library the same on all your devices, through your own free Firebase project (see [Sync across devices](#sync-across-devices)). Without signing in there is no server and no account, and backups are plain files you export and import.

**App:** https://fyr-repo.github.io/my-tube/

## Install it

| Device | How |
|---|---|
| **Android** (Chrome) | Open the app → **⋯ → Install app** (or Chrome's menu → *Install app*). |
| **iPhone / iPad** | Open the app in **Safari** → **Share** → **Add to Home Screen** → **Add**. |
| **Desktop** (Chrome, Edge) | **⋯ → Install app**, or the install icon in the address bar. Mac Safari: *File → Add to Dock*. |

On iPhone and iPad, the home-screen app has **its own storage, separate from Safari**. If you added things in Safari first, sign in to sync in the app (**⋯ → Settings**), or export a backup in Safari and import it in the app.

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

Marks are saved on the device, sync if you've signed in, and are included in backups. Importing with *Merge* adds marks for videos you haven't marked; *Replace* swaps them too, with Undo.

### Your own playlists

- **Create one:** use **⋯ → New playlist**, or the *New playlist* box in the Save dialog. Give it a name and, optionally, a category. It appears in the accordion marked **My playlist**.
- **Add videos:**
  - Tap **⋯ → Save to playlist** next to any video in your library, or **Save to playlist** on the watch page. Tick or untick playlists, or create a new one right there.
  - Or open the playlist and tap **Add videos** to paste links. A video link adds that video; a YouTube playlist link adds all its videos. Channels can't go into your own playlists.
- **Play** starts from the top. Up next follows your order.
- **Edit** lets you rename it, change its category, move videos up and down, and remove them (with Undo). **🗑** deletes the whole playlist (also with Undo).
- Your playlists are saved and synced like everything else, and are included in backups. Importing with *Merge* adds any videos a playlist is missing.

### Channel @handles

A browser can't turn an `@handle` into a channel ID without help. Either paste the channel ID instead, or add a free **YouTube Data API key** in **⋯ → Settings**:

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable **YouTube Data API v3**.
2. Under *Credentials*, create an **API key**. Restricting it to the YouTube Data API v3 and to `https://fyr-repo.github.io/*` is a good idea.
3. Paste it in Settings. It stays on that device and is never included in backups.

## Sync across devices

Sign in under **⋯ → Settings → Sync across devices** and your library stays the same on every device where you've signed in: the iPhone home-screen app, Safari, your computer. It uses a Firebase project of your own on Google's free plan. Setting it up takes about 15 minutes, once: see [Set up sync](#set-up-sync-once).

**What syncs:** every entry (videos, YouTube playlists and channels with their video lists, your own playlists), the order of your library, and Pending / Completed / Priority marks. Your YouTube API key, autoplay and backup date stay on each device.

**When:**

- Your changes upload a couple of seconds after you make them. Deletions, removals from a playlist and *Replace* imports wait 10 seconds first, so **Undo** can cancel them before they reach your other devices.
- Changes from your other devices arrive when you open the app or switch back to it, and every minute while it's on screen. It isn't instant.
- Offline, everything still works. Changes wait on the device and upload when you're back online. The line under the library says how many are waiting.

Each device keeps its own full copy, so the app never waits for the network to show your library.

### Signing in on a device that already has a library

- If either side is empty, it simply copies: an empty device downloads your synced library, and the first device you sign in on uploads its library.
- If both have things, it asks. **Merge** adds this device's entries (all ticked; untick any you don't want), any videos missing from playlists you have on both, and optionally this device's marks. **Use the synced library only** replaces what's on this device with the synced copy. **Cancel** leaves everything as it was. There's a link to export a backup of the device first.
- Sign in on the **iPhone home-screen app first**: it's probably the copy you use most. Safari on the same iPhone counts as another device.

### When two devices change the same thing

- **An entry** (title, category, video list) or **a video's marks:** the later change wins.
- **Your own playlists** are combined. Videos added on either device are kept and videos removed on either are removed. If both devices reorder the same playlist while apart, the later order wins.
- **A delete against an edit:** whichever happened later wins. Edit something on your phone after deleting it on your computer, and it comes back.
- **Importing a backup** counts as a new change. *Replace* swaps the library on **all** your signed-in devices; the import dialog says so and offers to export a backup first.
- If the database ever refuses a change, Settings lists it, and that change stays on that device. **Sync now** tries again.

### Signing out

**⋯ → Settings → Sign out** first tries to upload anything waiting, then asks:

- **Keep the library on this device** (the default). It stops syncing until you sign in again. Changes you make meanwhile, deletions included, upload when you do, so something you deleted while signed out stays deleted.
- **Also remove it from this device.** The synced copy and your other devices keep it.

Never delete and re-create your account in the Firebase console: the new account gets a new user ID, and the rules only let in the old one. To change the email or password, edit the existing user in the console instead.

### Set up sync (once)

1. **Create a project.** In the [Firebase console](https://console.firebase.google.com/), add a project. Google Analytics isn't needed. It stays on the free **Spark** plan.
2. **Turn on email sign-in.** *Build → Authentication → Get started → Sign-in method*: enable **Email/Password** only.
3. **Create your account.** *Authentication → Users → Add user*: your email and a long password (save it in your password manager). Copy the **User UID** it shows.
4. **Lock sign-up.** *Authentication → Settings → User actions*: untick *Enable create (sign-up)* and *Enable deletion*. The rules keep everyone else out anyway.
5. **Allow the app's address.** *Authentication → Settings → Authorized domains*: add `fyr-repo.github.io`.
6. **Create the database.** *Build → Firestore Database → Create database*: Standard edition, the `(default)` database, **production mode**, and a location near you. The location can't be changed later.
7. **Get the web config.** *Project settings → General → Your apps → Web (`</>`)*: register an app called "My Tube" (no Hosting). Copy `apiKey`, `authDomain`, `projectId` and `appId` into `FIREBASE_CONFIG` in `site/firebase-config.js`. These values are public: they only say which project to talk to.
8. **Put your UID in the rules.** In `firestore.rules`, put the User UID from step 3 on the line marked `// the owner` (in `isOwner`). Then publish the rules and the index settings, either:
   - from this repo: `npm --prefix tests install`, `npx --prefix tests firebase login`, then `npx --prefix tests firebase deploy --only firestore:rules,firestore:indexes --project <your-project-id>`; or
   - by hand: paste `firestore.rules` into *Firestore → Rules → Publish*, and under *Firestore → Indexes → Single field → Add exemption*, turn off indexing for `videos`, `title` and `channel` in the `entries` collection and for `m` in the `marks` collection (as listed in `firestore.indexes.json`).
9. **Publish the app** (push to `main`), then sign in under **⋯ → Settings**.

If you restrict the API key in Google Cloud Console (optional), allow both `https://fyr-repo.github.io/*` and `https://<your-project-id>.firebaseapp.com/*`. The second is the page your password-reset email links to.

### Privacy, costs and safety

- **Who can see it:** only you. The database rules let in just your user ID; everyone else, signed in or not, is refused. Nothing can be deleted from the database either: a deletion is stored as a small "deleted" marker, so it reaches your other devices.
- **Where it's stored:** in your Firebase project, in the location you chose in step 6. The app talks to it directly from the browser; there's no other server.
- **Staying signed in:** the sign-in is kept in the browser's storage for this site. Every `fyr-repo.github.io` project shares that storage, so don't publish pages you don't trust on this account's other GitHub Pages sites. A custom domain for My Tube would avoid that.
- **Cost:** nothing. The Spark plan has no billing. Typical use is a few percent of its daily allowance (50,000 reads, 20,000 writes). If a day's allowance runs out, syncing pauses until midnight Pacific time and changes wait on your devices.
- **History:** the free plan has no point-in-time recovery, so a mistaken *Replace* that you don't undo reaches every device. Keep exporting a backup now and then.
- **Emergency pause:** if something goes wrong and you want every device to stop syncing at once, publish `firestore.pause.rules` instead of `firestore.rules`: `npx --prefix tests firebase deploy --config firebase.pause.json --only firestore:rules --project <your-project-id>`. Devices say "sync is blocked by the database rules" and keep their changes. Publish `firestore.rules` again to resume. To turn sync off in the app itself, set `SYNC_ENABLED = false` in `site/firebase-config.js` and push.

## Backups and moving between devices

- **⋯ → Export backup** saves `my-tube-backup-YYYY-MM-DD.json`. On phones it opens the share sheet, so you can save it to Files or Drive, or AirDrop it.
- **⋯ → Import backup** reads that file, then asks:
  - **Merge** adds only the entries you don't have.
  - **Replace** swaps your whole library for the backup, with Undo. If you've signed in to sync, it does so on all your signed-in devices.
- The bottom of the library shows when you last backed up (or, once you've signed in, how syncing is going).

Without sync, your library lives only in that browser or app on that device. Clearing site data, uninstalling the app, or (in Safari) not visiting for about 7 days can erase it. With sync, your Firebase project keeps a copy, but a mistake (a deletion, a *Replace*) reaches every device. Either way, export a backup now and then.

**Persistent storage** isn't a setting you switch on. The app asks the browser for it automatically when you add, import or export, and the browser decides by itself (Firefox may ask you; Chrome and Safari decide silently, usually saying yes once the app is installed or used regularly). **⋯ → Settings** shows whether it's on, with a button to ask again. On iPhone and iPad, the home-screen app keeps its own storage and isn't cleared after 7 days like Safari.

## Ad-free playback

Videos play in YouTube's official embedded player. If you're signed in to YouTube in the same browser with a Premium account, they play without ads:

- **Desktop and Android (Chrome):** works when you're signed in to youtube.com in that browser. Private windows, ad blockers and strict tracking protection (Firefox's shield icon, Safari's cross-site tracking prevention) can make the player act signed out.
- **iPhone and iPad:** Apple's browser engine blocks the cookies the embedded player needs by default, so ads will probably appear. Turning off *Settings → Safari → Prevent Cross-Site Tracking* may help in Safari. Inside the home-screen app it's untested.

Google doesn't formally promise ad-free playback for embedded videos, so treat this as how it behaves in practice.

## How it works

Plain static files in `site/`, with no build step. Sync talks to Firestore straight from the browser, so there's no server of its own:

| File | Role |
|---|---|
| `index.html`, `styles.css` | The page, built for phones first. |
| `app.js` | Accordion, Add popup, your own playlists, menu, backups, install, watch page. |
| `youtube.js` | Link parsing and YouTube lookups: oEmbed for titles; a hidden embedded player's `getPlaylist()` for playlist and channel video lists (a channel's long-form uploads playlist is `UULF` + its ID); the Data API only for @handles when a key is set. |
| `store.js` | localStorage (library and your own playlists), title cache, undo, backup format and checks, and the record of changes waiting to sync. |
| `sync.js` | Sign-in, uploading and downloading changes. It loads only once you sign in, together with the pinned Firebase SDK (Auth and Firestore Lite) from Google's CDN. |
| `merge.js` | How two copies are combined (the rules above), as plain functions tested in Node. |
| `firebase-config.js` | Your Firebase project's web config, the SDK version, and the switch that turns sync off. |
| `sw.js`, `manifest.webmanifest`, `icons/` | What makes it installable and able to open offline. Each version's files are kept together, and the app reloads into a new version when it arrives. |

Outside `site/`, and not published: `firestore.rules` (who may read and write what), `firestore.pause.rules` (the emergency pause), `firestore.indexes.json`, `firebase.json` and `.firebaserc` (for the Firebase command-line tool and the local emulators), and `tests/`.

`.github/workflows/deploy.yml` publishes `site/` to GitHub Pages on every push to `main`.

**Run locally:** `python3 -m http.server 8000 -d site`, then open http://localhost:8000. It must be `http://`, not a `file://` page, for YouTube's player and the service worker to work.

**After changing files**, bump the version so installed apps load the new files: `VERSION` in `site/sw.js` and `BUILD` in `site/store.js` and `site/sync.js`, all to the same value.

**Tests** (dev only; the app itself has no npm dependencies). They need Node 24.12+, and the Firebase emulators need Java 25+. Run them from the repo root after `npm --prefix tests install`:

- Merge rules and storage: `node --test tests/merge.test.mjs`
- Database rules, in the Firestore emulator: `npx --prefix tests firebase emulators:exec --only firestore --project demo-mytube 'node --test tests/rules.test.mjs'`
- Two devices end to end, in two headless Chrome windows against the Auth and Firestore emulators (also needs python3 and Google Chrome): `npx --prefix tests firebase emulators:exec --only auth,firestore --project demo-mytube 'node tests/e2e-sync.mjs'`

Videos are embedded, never downloaded. Playback is subject to the [YouTube Terms of Service](https://www.youtube.com/t/terms).
