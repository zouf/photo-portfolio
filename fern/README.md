# Animals at Fern

The trail cameras at Fern (Warwick, NY), sorted by Claude. Lives at **https://explore.photo/fern/**.

The recorder uploads motion pictures to Google Drive. Every 5 minutes a Google Apps Script program groups new
pictures into visits, asks Claude (Haiku) what is in them, and saves the animals, people and vehicles to a Google
Sheet. Rain, snow, wind in the trees, glare and lights are skipped. The page reads one JSON file the script prepares
and shows photos straight from Google's image servers.

```
Recorder (NVR) ──SFTP──▶ fern-sftp (GCE VM) ──rclone move, every minute──▶ Google Drive (camera folder, owner-only)
                                      │  every 5 min, Apps Script (fern/apps-script/Code.gs)
                                      ▼
                     Claude Haiku: animal / person / vehicle moving / nothing (+ where to look)
                                      │
                     Google Sheet "Animals at Fern – data" (tabs Sightings, Checked, Feedback)
                                      │  publish_(): share the listed photos, build the data JSON (cached 6 h)
                                      ▼
   explore.photo/fern/  (public/fern/index.html, Firebase Hosting) ──fetch──▶ /exec?k=<code>&data=1
```

## Where everything lives

| What | Where |
|---|---|
| The page | `public/fern/index.html` in this repo (one file: HTML, CSS, JS). Served by the Astro build, Firebase project `photo-portfolio-88316` |
| Server (checker, Claude call, data) | `fern/apps-script/Code.gs`, pushed with clasp. Script ID in `fern/.clasp.json` |
| Web app address | `https://script.google.com/macros/s/AKfycbxjQr69fVUzga3ChN2G7yvcmzzFeYbMgPNbL2wzamqOzEGKKED8JqIj_mcQnDxLCWSd/exec` (deployment kept fixed with `clasp deploy -i`) |
| Upload server | GCE VM `fern-sftp` (project `zouf-dev`, zone `us-east1-b`, Debian 12, 60 GB disk). The NVR sends snapshots by SFTP to `/srv/nvr/upload`; the `fern-push.timer` runs `/usr/local/bin/fern-push` every minute, which `rclone move`s them to Drive `Fern Cameras` (12 at a time since Dec 8, set in the startup script too; `drive.file` scope). The VM is defined by its startup script, which rewrites `fern-push` on every boot, so changes go in systemd drop-ins: `fern-push.service.d/drop-junk.conf` (copy in `fern/server/`) deletes empty and cut-off files first |
| Data | Google Sheet "Animals at Fern – data" in the owner's Drive (its ID is the `SHEET_ID` script property) |
| Photos | Drive folder `CONFIG.CAMERA_FOLDER_ID` (owner-only; photos of listed visits are shared "anyone with the link") |
| Secrets and state | Apps Script > Project Settings > Script properties (below). Nothing secret is in this repo |
| Preview with fake data | `python3 fern/tools/preview.py`, then open `fern/preview/busy.html` |

## Pick up on a new machine

```bash
git clone https://github.com/zouf/photo-portfolio && cd photo-portfolio && npm install
npm install -g @google/clasp firebase-tools
clasp login            # the Google account that owns the Apps Script project
firebase login
```

Apps Script API must be on: https://script.google.com/home/usersettings

**Deploy the server** (from `fern/`; keeps the same /exec address; a new version takes ~30 s to reach every server;
the 5-minute timer always runs the newest pushed code):

```bash
cd fern && clasp push --force && clasp deploy -i AKfycbxjQr69fVUzga3ChN2G7yvcmzzFeYbMgPNbL2wzamqOzEGKKED8JqIj_mcQnDxLCWSd -d "what changed"
```

**Deploy the page** (from the repo root):

```bash
npm run build && firebase deploy --only hosting --project photo-portfolio-88316
```

Hosting keeps the 5 newest deploys. HTML is served `no-cache`, so a deploy reaches everyone on their next load.

## Private links

- Who can open the page is in the script property **`VIEWERS`**: JSON, `{"Me": "<code>", "Grandma": "<code>"}`.
  Codes are 8-64 letters and digits. Delete a line to turn that link off (no deploy needed).
- A person's link is `https://explore.photo/fern/#k=<their code>`. The part after `#` is never sent to any server.
  The page also remembers the code on that device (`localStorage` `fern-k`). Old `?k=` links are rewritten to `#k=`.
- `CONFIG.OWNER` names the viewer who also gets the owner tools: the Sheet/Apps Script/Drive links (About), "Re-check
  saved visits now" and "Share and refresh now" (Settings), and "Not a visit" in the picture viewer.
- Share in the viewer copies `https://explore.photo/fern/?v=<photo id>`: that one visit, no code.

### Script properties

| Property | What |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API key (rotate it in the Claude Console, then paste the new one here) |
| `VIEWERS` | Names and private codes (above) |
| `SHEET_ID` | The data sheet |
| `PHOTO_SECRET` | Older photo-link signing secret |
| `CURSOR` | Where the next check starts listing Drive (held back while a burst is still arriving) |
| `LAST_UPLOAD` | Newest Drive upload seen ("the recorder last sent pictures…" on the page) |
| `LATEST`, `LAST_GOOD`, `FRAME_BYTES`, `SHARED_RECENT` | Each camera's newest pictures for the Latest windows |
| `LAST_VERDICT` | What the check made of each camera's latest motion |
| `WEATHER`, `WEATHER_TRIED` | Open-Meteo weather for the cartoon, refreshed every 15 min |
| `RECENT_ALERTS`, `RECENT_VISITS` | The check's memory: the last 30 alerts checked and the last 10 kept visits |
| `WEATHER_HOURS` | Fern's weather by the hour (last 4 days and today) with sunrise and sunset, for the prompt; refreshed every 30 min |
| `JUNK_TRASHED`, `JUNK_CLEAN_DAYS` | How many empty or cut-off uploads `cleanJunk_` moved to the Drive trash; day folders already clean |
| `REREVIEW`, `REREVIEW_KEYS_<version>` | Progress of a re-check of saved visits |
| `VISITOR_BACKFILL`, `VISITOR_BACKFILL_KEYS` | One-off backfill of people and vehicles |

## Server routes (`/exec`)

| Route | Who | What |
|---|---|---|
| `?k=<code>&data=1` | any viewer | The page's data (JSON). The owner's also has `links` |
| `?visit=<photo id>` | anyone | One listed visit (share links) |
| `?k=<owner>&wrong=<ids>&note=` | owner | "Not a visit": marks the visits `wrong`, logs them to the Feedback tab, drops them from the data |
| `?k=<owner>&addviewer=<name>` | owner | Makes that person a private link (a random code saved in `VIEWERS`); a name already there gets its link back |
| `?k=<owner>&rereview=1` | viewers | Re-check saved visits for ~4 minutes, then publish |
| `?k=<code>&publish=1` | viewers | Share and rebuild the data now |
| `?k=<code>` | viewers | A link to the page |

A wrong or missing code gets "This link has been turned off" (JSON) or a "needs its private link" page.

## The classifier

- `classifierPrompt_()` and `VERDICT_SCHEMA` in Code.gs. Model: `CONFIG.MODEL` (Haiku), up to 8 frames per visit
  (`FRAMES_PER_VISIT`, spread over the burst, each labeled with its time, fetched together by `photoBlobs_()`).
- The prompt is in sections: the camera (`CONFIG.CAMERA_NOTES`, one line per camera on what it looks at; edit it when
  a camera moves), when and the weather, what the cameras saw around this time, how to judge, the answer.
- **Memory** (`memory_()`, added Dec 8): other cameras' alerts within 5 minutes (checked, or motion not checked yet),
  this camera's last 4 alerts, and the last 5 kept visits from the past 2 days, from `RECENT_ALERTS`/`RECENT_VISITS`.
  Haiku is told to use it as background only. Prompted by the Dec 8 5:20 AM pickup: Barn kept it, Driveway called
  the headlight glare nothing. Headlight glare and moving headlights now count as a car.
- Each alert's prompt says when it was taken, whether it was dark (so the camera was in black-and-white night vision),
  and that hour's weather: sky, temperature, gusts, whether rain or snow was falling, snow on the ground (`conditions_()`,
  from `WEATHER_HOURS`). Haiku may only call specks rain or snow when the weather says it was falling (added Dec 8, after
  it described "snowy shrubs" on a clear night with no snow on the ground).
- The About page shows the prompt word for word (`prompt` in the data, from `aboutPrompt_()`).
- Rain, snow, wind in trees, shadows, glare and lights in one place never count. Vehicles count when they drive in,
  out or through anywhere in the picture (Poppy, next door, moves his Silverado 1500 and black 2500 at the far end
  of the driveway). `where` tells you where to look; `STILL_WORDS_` drops a vehicle described as parked.
- Frames that aren't whole JPEGs (the recorder uploads some junk) are skipped (`jpegOk_`).
- **Re-judging saved visits after a prompt change:** bump `REREVIEW_VERSION_` and set `REREVIEW_CUTOFF_` (UTC) to
  the deploy time. It re-judges rows hidden by an earlier re-check (`hidden`), never rows hidden by hand
  (`TRUE`, `yes`, `x`, `hide`, `wrong`).
- **Regression set:** the Feedback tab collects every "Not a visit" (label, caption, where, the owner's note). Re-run
  those photos after a prompt change to check the mistakes stay fixed.
- Tested Dec 7 on 25 real alerts: all rain, snow and glare dropped; daytime truck moves kept; a faint far-off car at
  night is a coin flip.

## The Sightings sheet

Columns: `photo_id, taken_at, camera, channel, animal, group, count, caption, frame_ids, hidden, found_at, kind,
shared, where`. Type `TRUE` under `hidden` to take a visit off the page, or fix a name. Camera names come from the
channel (`CONFIG.CAMERA_NAMES`: 1 Driveway, 2 Side door, 3 Barn, 4 Front door, 5 Backyard), so renaming a camera
renames its old visits too.

## The page

Five tabs (`?view=`, Back works): **Home** (the weather cartoon, the last visitor and the two before it, the camera
windows, when the recorder last sent pictures), **Visits** (every visit with type and camera filters), **Timeline**
(a day at a time, a lane per camera, night shaded; "Who came by" follows the picked day), **Settings** (appearance;
owner tools) and **About**. Tabs sit in the pinned header on wide screens and in a bottom bar on phones. The viewer
has a frame count, Space to play, arrows for pictures and visits, zoom, and preloads the next pictures.

The page shows the last data it got (`localStorage` `fern-data`) at once, then refreshes every 2 minutes.
`?debug=1` adds an on-page log. `?mode=tv` is a full-screen slideshow.

## Known issues

- The recorder uploads hours late (a day, on Dec 7) and out of order, and sometimes uploads empty or half-written
  files. Camera windows only use pictures of at least `WINDOW_MIN_BYTES` (100 KB; a whole one is 0.7-1.5 MB) and
  fall back to earlier frames (`goodLatest_`, the page's `showFirst`/`cutOff`).
- Empty and cut-off uploads (under 100 KB) can't be checked, so `cleanJunk_` moves them to the Drive trash, up to
  1,000 a run, once the check is past them. Dud visits' pictures are trashed when they're checked. Drive empties its
  trash after 30 days.
- **Where uploads get slow:** Drive takes about 3.3 s to accept each file however small (measured Dec 8: one at a time 66 s for
  20 pictures, 12 at a time 11 s; a 50 MB file goes at ~2.8 MB/s; the VM's CPU sits idle). With 12 transfers the VM moves
  about 95 pictures a minute, about 1.6 a second, so the VM's queue grows whenever the
  cameras make more than that (5 cameras at 1 snapshot a second on a windy night made it a day late on Dec 7).
  Keep the NVR's snapshot interval at 3 s (Camera > Encode > Snapshot, quality 3) and motion detection masked
  (Alarm > Video Detection > Motion Detection > Area: trees and shrubs cleared, sensitivity ~40, threshold 6-12).
  Check the queue: `gcloud compute ssh fern-sftp --zone us-east1-b --command "sudo find /srv/nvr/upload -type f | wc -l; df -h /"`.
  A full VM disk makes the NVR leave empty and cut-off files (the disk was grown from 30 to 60 GB on Dec 8).
- The Checked tab's `seen` column is Claude's one line about each visit, so a `dud` can be checked from the sheet.
- Google allows 20,000 fetches a day; dud photos are trashed 100 per fetch to stay under it.
- The Anthropic key was pasted into a chat once; rotate it.

## Ideas for later

- **The cartoon should show more of what is really happening at Fern**, not only the weather: for example what the
  cameras saw today (`renderScene(d.weather, today)` in the page already gets today's visits). Asked for Dec 8; Matt
  wants to refine the idea before anything is built.
