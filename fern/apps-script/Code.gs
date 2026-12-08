/**
 * Animals at Fern
 *
 * Every few minutes this script looks at the new motion snapshots your Dahua NVR
 * uploads to Google Drive, asks Claude whether an animal is in them, and records
 * the animal visits in a Google Sheet. The same script serves a kid-friendly
 * dashboard web page (with a TV mode for a home display).
 *
 * Everything stays in your Google Drive: the photos are never copied or moved.
 *
 * One-time setup: see README.md. In short: add the ANTHROPIC_API_KEY script
 * property, run setup() once, then Deploy > New deployment > Web app.
 */

const CONFIG = {
  // The Drive folder your NVR uploads into (…/upload/192.168.1.108).
  CAMERA_FOLDER_ID: '1F7DC45NwuRA0doImC1vWeP_4pwfF4RvK',

  // Friendly names for the NVR channels (the "ch5" in NVR_ch5_20261206121406_E.jpg).
  CAMERA_NAMES: { 1: 'Driveway', 2: 'Side door', 3: 'Barn', 4: 'Front door', 5: 'Backyard' },
  // What each camera looks at, for the prompt (by channel). Edit freely when a camera moves.
  CAMERA_NOTES: {
    1: 'looks up the long paved driveway to the road, with trash bins on the left and trees on both sides. Street and neighbors\' lights show at the far end, and Poppy, next door, parks and moves his pickups (a Silverado 1500 and a black 2500) at the far end.',
    2: 'looks along the house wall at a small porch with steps and a bench, three round shrubs beside a walkway, and lawn on the right.',
    3: 'looks across a gravel yard with a long metal barn on the right, woods behind, and the road at the far left.',
    4: 'looks at the covered front porch: a deck, a package bin, a small table and chairs, with Adirondack chairs and pumpkins on the lawn to the left. A porch light keeps this camera in color at night.',
    5: 'looks over the backyard: a deck, lawn, shrubs and a tree, with woods behind.',
  },

  // Claude model that looks at the pictures. Haiku 5.5 is the cheapest Claude model;
  // thinking is off and effort is low to keep each check small. For better species
  // names on hard pictures, try 'claude-opus-5-5' with THINKING: true (see README.md).
  MODEL: 'claude-haiku-5-5',
  EFFORT: 'low',
  THINKING: false,

  // Move "dud" bursts (no animal, person or vehicle: wind, shadows, rain) to the Drive
  // trash as soon as they are checked. Trashed photos can be restored for 30 days.
  TRASH_DUDS: true,

  // Also show people and vehicles (the pickup truck, a delivery van, someone walking up)
  // on the dashboard, under "People" and "Vehicles". The animal hero and TV mode stay animals only.
  RECORD_VISITORS: true,

  FRAMES_PER_VISIT: 8,          // frames from each motion burst that Claude looks at (spread evenly over the burst)
  VISIT_GAP_SECONDS: 20,        // a pause longer than this starts a new visit
  EVENT_GAP_MINUTES: 20,        // on the page, visits from one camera of the same kind (Deer, Vehicles)
                                // less than this apart show as one event
  MIN_PHOTO_BYTES: 1000,        // the recorder sometimes uploads empty files; those are skipped
  JUNK_PER_RUN: 1000,           // empty and cut-off uploads moved to the Drive trash per run (100 per fetch)
  WINDOW_MIN_BYTES: 100000,     // camera windows: a whole picture is 0.7-1.5 MB; smaller ones were cut off mid-upload
  SETTLE_SECONDS: 120,          // wait until a burst has finished uploading
  FIRST_RUN_LOOKBACK_HOURS: 24, // how far back the very first run looks
  MAX_FRAMES_SAVED: 30,         // frames kept per visit for the flipbook
  MAX_RUN_MS: 4 * 60 * 1000,    // Apps Script stops runs at 6 minutes; leave room to finish
  CHECK_EVERY_MINUTES: 5,
  SHEET_NAME: 'Animals at Fern – data',

  // Who can open the page. Names and private codes are NOT in this file: they live in the script property
  // VIEWERS (Project Settings > Script properties), as JSON: {"Me": "<code>", "Grandma": "<code>"}.
  // Each person's link is https://explore.photo/fern/#k=<their code>. Delete a line there to turn a link off.
  OWNER: 'Me',                  // this viewer's page also gets the owner tools (sheet, script, "Not a visit")
};

/** The viewers and their codes, from the script property VIEWERS. */
let VIEWERS_ = null;
function viewers_() {
  if (VIEWERS_) return VIEWERS_;
  const props = PropertiesService.getScriptProperties();
  try { VIEWERS_ = JSON.parse(props.getProperty('VIEWERS') || '{}'); } catch (e) { VIEWERS_ = {}; }
  return VIEWERS_;
}

// the "hidden" column: these take a visit off the page. "hidden" is what a re-check writes (a later re-check may
// bring it back); the rest are by hand and stay ("wrong" is the owner's "Not a visit" button on the page)
const HIDDEN_RE_ = /^(true|yes|x|hide|hidden|wrong)$/i;
const BY_HAND_RE_ = /^(true|yes|x|hide|wrong)$/i;
const FEEDBACK_HEADERS = ['logged_at', 'photo_id', 'taken_at', 'camera', 'kind', 'label', 'group', 'caption', 'where', 'note', 'by'];
const SIGHTING_HEADERS = ['photo_id', 'taken_at', 'camera', 'channel', 'animal', 'group',
  'count', 'caption', 'frame_ids', 'hidden', 'found_at', 'kind', 'shared', 'where'];
// seen: what Claude said was in the pictures, so a 'dud' can be checked from the sheet
const CHECKED_HEADERS = ['visit_key', 'taken_at', 'camera', 'result', 'checked_at', 'photos', 'trashed', 'seen'];
const PHOTO_SIZES = [320, 640, 1024, 1600, 3840]; // 3840 = full detail for zooming

/* ----------------------------------------------------------------- setup -- */

/** Run once from the editor. Creates the data sheet, the secret and the timer. */
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('ANTHROPIC_API_KEY')) {
    throw new Error('First add the script property ANTHROPIC_API_KEY (Project Settings > Script properties).');
  }
  if (!props.getProperty('PHOTO_SECRET')) props.setProperty('PHOTO_SECRET', Utilities.getUuid() + Utilities.getUuid());
  sheets_(); // creates the spreadsheet on first use

  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkForAnimals')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkForAnimals').timeBased().everyMinutes(CONFIG.CHECK_EVERY_MINUTES).create();

  checkForAnimals();
  Logger.log('Setup done. Data sheet: ' + SpreadsheetApp.openById(props.getProperty('SHEET_ID')).getUrl());
}

/* ---------------------------------------------------- the 5-minute check -- */

function checkForAnimals() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // a previous run is still going
  const started = Date.now();
  try {
    lookForVisits_(started);
  } finally {
    try { publish_(started, CONFIG.MAX_RUN_MS + 60e3); } catch (err) { console.warn('Publish: ' + err.message); }
    lock.releaseLock();
  }
}

/** Finds new motion visits, asks Claude about each, and saves what it sees. */
function lookForVisits_(started) {
  const props = PropertiesService.getScriptProperties();
  refreshWeather_(props);
  refreshWeatherHours_(props);
  const cursor = props.getProperty('CURSOR') ||
    new Date(Date.now() - CONFIG.FIRST_RUN_LOOKBACK_HOURS * 3600e3).toISOString();

  const files = listPhotosSince_(cursor);
  if (!files.length) { catchUp_(started); return; } // nothing new: still do the catch-up work
  rememberLatestPerCamera_(files);
  const newest = new Date(Math.max.apply(null, files.map(f => Date.parse(f.createdTime)))).toISOString();
  if (newest > (props.getProperty('LAST_UPLOAD') || '')) props.setProperty('LAST_UPLOAD', newest);

  const visits = groupIntoVisits_(files);
  const now = Date.now();
  const ready = visits.filter(v => now - v.lastCreated > CONFIG.SETTLE_SECONDS * 1000);
  const pending = visits.filter(v => now - v.lastCreated <= CONFIG.SETTLE_SECONDS * 1000);

  const { sightings, checked } = sheets_();
  const done = checkedKeys_(checked);

  try {
    for (const visit of ready) {
      if (done.has(visit.key)) continue;
      if (Date.now() - started > CONFIG.MAX_RUN_MS) break;
      const result = lookAtVisit_(visit, visits);
      const outcome = !result ? 'no image' : result.animal ? 'animal'
        : result.refused ? 'declined' : result.person_or_vehicle ? 'person/vehicle' : 'dud';
      if (outcome === 'animal' || (outcome === 'person/vehicle' && CONFIG.RECORD_VISITORS)) {
        appendTextRow_(sightings, sightingRow_(visit, result, outcome === 'animal' ? 'animal' : 'visitor'));
      }
      rememberAlert_(visit, outcome, result);
      const trashed = outcome === 'dud' && CONFIG.TRASH_DUDS ? trashPhotos_(visit.frames) : 0;
      // Saved right away, so a run that Apps Script cuts off never loses or repeats work.
      appendTextRow_(checked, [visit.key, visit.frames[0].takenAt, cameraName_(visit.ch), outcome,
        new Date().toISOString(), String(visit.frames.length), String(trashed), clip_((result && result.seen) || '', 300)]);
      done.add(visit.key);
      noteVerdict_(visit, outcome, result);
    }
  } catch (err) {
    // Claude busy, rate limited, network trouble: keep what we have, retry next run.
    console.warn('Stopped early: ' + err.message);
  }

  // Next run starts before any visit that is still uploading or was not reached.
  const holdBack = pending.concat(ready.filter(v => !done.has(v.key)));
  const newCursor = holdBack.length
    ? new Date(Math.min.apply(null, holdBack.map(v => v.firstCreated)) - 1000).toISOString()
    : new Date(Math.max.apply(null, files.map(f => Date.parse(f.createdTime)))).toISOString();
  if (newCursor > cursor) props.setProperty('CURSOR', newCursor);
  catchUp_(started);
}

/** Slow one-off jobs, a little each run, with whatever time is left. */
function catchUp_(started) {
  const { sightings, checked } = sheets_();
  try {
    // what is on the page first: re-judging listed visits is quick and fixes what people see
    if (Date.now() - started < CONFIG.MAX_RUN_MS / 2) rereviewSightings_(sightings, started);
    if (Date.now() - started < CONFIG.MAX_RUN_MS / 2) recheckNoImage_(checked, sightings, started);
    if (Date.now() - started < CONFIG.MAX_RUN_MS / 2) backfillVisitors_(checked, sightings, started);
    if (Date.now() - started < CONFIG.MAX_RUN_MS / 2) cleanJunk_(sightings, started);
  } catch (err) {
    console.warn('Catch-up stopped early: ' + err.message);
  }
}

/**
 * The recorder uploads lots of empty (0-byte) and cut-off files. Nothing can be checked in them, so they were never
 * trashed with the duds and piled up in Drive. This moves them to the Drive trash (restorable for 30 days), up to
 * JUNK_PER_RUN a run. It leaves the last hour's uploads to the check and never touches a saved visit's pictures.
 * Day folders older than 3 days that come up clean are remembered (JUNK_CLEAN_DAYS) and not listed again.
 */
function cleanJunk_(sightings, started) {
  const props = PropertiesService.getScriptProperties();
  // only what the check is past: an hour old, and before CURSOR (which can sit behind while a burst arrives)
  const hourAgo = new Date(Date.now() - 3600e3).toISOString(), cursor = props.getProperty('CURSOR') || hourAgo;
  const before = cursor < hourAgo ? cursor : hourAgo;
  const old = Utilities.formatDate(new Date(Date.now() - 3 * 86400e3), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const clean = new Set(JSON.parse(props.getProperty('JUNK_CLEAN_DAYS') || '[]'));
  const keep = new Set();
  const n = sightings.getLastRow() - 1;
  if (n > 0) sightings.getRange(2, 1, n, 9).getValues().forEach(r => {
    keep.add(String(r[0]));
    String(r[8]).split(/\s+/).forEach(id => id && keep.add(id));
  });
  const days = listAll_({
    q: `'${CONFIG.CAMERA_FOLDER_ID}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'nextPageToken, files(id, name)',
  }).filter(f => !clean.has(f.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
  let left = CONFIG.JUNK_PER_RUN, total = 0;
  for (const day of days) {
    if (left <= 0 || Date.now() - started > CONFIG.MAX_RUN_MS) break;
    const junk = listAll_({
      q: `'${day.id}' in parents and name contains 'NVR_' and trashed = false and createdTime < '${before}'`,
      fields: 'nextPageToken, files(id, size)',
    }).filter(f => Number(f.size || 0) < CONFIG.WINDOW_MIN_BYTES && !keep.has(f.id));
    const now = junk.slice(0, left);
    if (now.length) total += trashPhotos_(now);
    left -= now.length;
    if (junk.length === now.length && day.name < old) clean.add(day.name);
  }
  props.setProperty('JUNK_CLEAN_DAYS', JSON.stringify(Array.from(clean)));
  if (total) {
    props.setProperty('JUNK_TRASHED', String(Number(props.getProperty('JUNK_TRASHED') || 0) + total));
    console.log(`Moved ${total} empty or cut-off uploads to the Drive trash`);
  }
}

/**
 * One-time catch-up: the older version of this script checked some visits, found a person or
 * vehicle, and did not save them (it only saved animals). This looks at those visits again
 * and saves them to Sightings. Only rows checked before the new version went live count,
 * since the new version saves visitors itself. Runs a little at a time, then marks itself done.
 */
const BACKFILL_BEFORE = '2026-12-06T19:54:00Z';
function backfillVisitors_(checked, sightings, started) {
  const props = PropertiesService.getScriptProperties();
  if (!CONFIG.RECORD_VISITORS || props.getProperty('VISITOR_BACKFILL') === 'done') return;
  const done = new Set(JSON.parse(props.getProperty('VISITOR_BACKFILL_KEYS') || '[]'));
  const n = checked.getLastRow() - 1;
  const todo = n < 1 ? [] : checked.getRange(2, 1, n, 5).getValues()
    .filter(r => String(r[3]) === 'person/vehicle' && text_(r[4]) < BACKFILL_BEFORE && !done.has(String(r[0])))
    .map(r => String(r[0]));
  for (const key of todo) {
    if (Date.now() - started > CONFIG.MAX_RUN_MS) return; // finish on a later run
    const m = /^ch(\d+)-(\d{4}-\d\d-\d\d)T/.exec(key);
    const visit = m && findVisit_(Number(m[1]), m[2], key);
    if (visit) {
      const result = lookAtVisit_(visit);
      if (result && (result.animal || result.person_or_vehicle)) {
        appendTextRow_(sightings, sightingRow_(visit, result, result.animal ? 'animal' : 'visitor'));
      }
    } else {
      console.warn('Catch-up: photos for ' + key + ' are gone');
    }
    done.add(key);
    props.setProperty('VISITOR_BACKFILL_KEYS', JSON.stringify(Array.from(done)));
  }
  props.setProperty('VISITOR_BACKFILL', 'done');
  props.deleteProperty('VISITOR_BACKFILL_KEYS');
}

/**
 * Second look at visits marked "no image". On Dec 7 Google's daily fetch allowance ran out and
 * about 490 visits were marked that way without anyone looking at them. A few are redone each
 * run; the row's result is updated in place, so each is redone once.
 */
function recheckNoImage_(checked, sightings, started) {
  const last = checked.getLastRow();
  if (last < 2) return;
  const start = Math.max(2, last - 3000 + 1);
  const vals = checked.getRange(start, 1, last - start + 1, 4).getValues();
  const memo = {};
  for (let i = 0; i < vals.length; i++) {
    if (String(vals[i][3]) !== 'no image') continue;
    if (Date.now() - started > CONFIG.MAX_RUN_MS) return; // the rest on a later run
    const key = String(vals[i][0]);
    const m = /^ch(\d+)-(\d{4}-\d\d-\d\d)T/.exec(key);
    const visit = m && findVisit_(Number(m[1]), m[2], key, memo);
    let outcome = 'photos gone', trashed = 0, seen = '';
    if (visit) {
      const result = lookAtVisit_(visit); // stops the run if fetching is still used up
      seen = clip_((result && result.seen) || '', 300);
      outcome = !result ? 'no image again' : result.animal ? 'animal'
        : result.refused ? 'declined' : result.person_or_vehicle ? 'person/vehicle' : 'dud';
      if (outcome === 'animal' || (outcome === 'person/vehicle' && CONFIG.RECORD_VISITORS)) {
        appendTextRow_(sightings, sightingRow_(visit, result, outcome === 'animal' ? 'animal' : 'visitor'));
      }
      trashed = outcome === 'dud' && CONFIG.TRASH_DUDS ? trashPhotos_(visit.frames) : 0;
    }
    checked.getRange(start + i, 4).setValue(outcome);
    checked.getRange(start + i, 7).setValue(String(trashed));
    if (seen) checked.getRange(start + i, 8).setValue(seen);
  }
}

/**
 * One-time second look at sightings saved before the stricter rules (Dec 7): a blur called a
 * "Gray squirrel", the same parked car saved 26 times. Ones that don't pass now are marked hidden
 * in the sheet (clear the "hidden" cell to bring one back). A few each run, then it marks itself done.
 */
const REREVIEW_VERSION_ = 'weather-where-2';      // Dec 7 night: vehicles back in, rain/snow/wind out, where to look
const REREVIEW_CUTOFF_ = '2026-12-07T23:58';       // visits saved after this were judged by the current prompt

function rereviewSightings_(sightings, started, log) {
  const props = PropertiesService.getScriptProperties();
  // bump REREVIEW_VERSION (and the cutoff below) whenever the prompt changes enough to re-judge old visits
  if (props.getProperty('REREVIEW') === REREVIEW_VERSION_) return;
  const done = new Set(JSON.parse(props.getProperty('REREVIEW_KEYS_' + REREVIEW_VERSION_) || '[]'));
  const last = sightings.getLastRow();
  const rows = last < 2 ? [] : sightings.getRange(2, 1, last - 1, SIGHTING_HEADERS.length).getValues();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], id = String(r[0]);
    // skip ones hidden by hand; ones an earlier re-review hid ("hidden") get another look
    if (!id || done.has(id) || BY_HAND_RE_.test(String(r[9]).trim())) continue;
    if (text_(r[10]) > REREVIEW_CUTOFF_) { done.add(id); continue; } // saved under the current prompt
    if (Date.now() - started > CONFIG.MAX_RUN_MS) return;              // the rest on a later run
    const ids = String(r[8]).split(/\s+/).filter(Boolean);
    const v = lookAtVisit_({ ch: Number(r[3]), frames: (ids.length ? ids : [id]).map(x => ({ id: x, takenAt: text_(r[1]) })) });
    const keep = v && (String(r[11]) === 'visitor' ? v.person_or_vehicle : v.animal);
    const was = String(r[9]).trim() === 'hidden';
    if (log) log.push(`${text_(r[1])} ${r[4]}: ${!v ? 'no pictures' : keep ? 'shown' : 'hidden'} (${v ? v.seen : ''})`);
    if (v && !keep && !was) {
      sightings.getRange(i + 2, 10).setValue('hidden');
      console.log(`Re-review hid ${r[4]} (${text_(r[1])}): ${v.seen}`);
    }
    if (v && keep) {
      if (was) sightings.getRange(i + 2, 10).setValue('');
      // the name and caption from the same look, so a truck that drove in isn't called "parked"
      if (v.animal_name) sightings.getRange(i + 2, 5).setValue(clip_(v.animal_name, 60));
      if (v.caption) sightings.getRange(i + 2, 8).setValue(clip_(v.caption, 200));
      sightings.getRange(i + 2, 14).setValue(clip_(v.where, 80));
    }
    done.add(id);
    props.setProperty('REREVIEW_KEYS_' + REREVIEW_VERSION_, JSON.stringify(Array.from(done)));
  }
  props.setProperty('REREVIEW', REREVIEW_VERSION_);
  props.deleteProperty('REREVIEW_KEYS_' + REREVIEW_VERSION_);
}

/** Rebuilds one earlier visit (camera `ch`, day folder `day`) from the photos still in Drive. */
function findVisit_(ch, day, key, memo) {
  const mk = ch + '/' + day;
  if (memo && memo[mk]) return memo[mk].filter(v => v.key === key)[0] || null;
  const folder = listAll_({
    q: `'${CONFIG.CAMERA_FOLDER_ID}' in parents and name = '${day}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'nextPageToken, files(id, name)',
  })[0];
  if (!folder) return null;
  const files = listAll_({
    q: `'${folder.id}' in parents and mimeType = 'image/jpeg' and trashed = false and name contains '_ch${ch}_'`,
    fields: 'nextPageToken, files(id, name, createdTime, size)',
  }).filter(hasPicture_).map(f => Object.assign(f, parsePhotoName_(f.name))).filter(f => f.ch === ch);
  const visits = groupIntoVisits_(files);
  if (memo) memo[mk] = visits;
  return visits.filter(v => v.key === key)[0] || null;
}

/** Lists NVR snapshots created after `cursor`, from the per-day folders. */
function listPhotosSince_(cursor) {
  const since = new Date(Date.parse(cursor) - 24 * 3600e3);
  const minDay = Utilities.formatDate(since, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const dayFolders = listAll_({
    q: `'${CONFIG.CAMERA_FOLDER_ID}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'nextPageToken, files(id, name)',
  }).filter(f => f.name >= minDay);

  let files = [];
  dayFolders.forEach(folder => {
    files = files.concat(listAll_({
      q: `'${folder.id}' in parents and mimeType = 'image/jpeg' and trashed = false and createdTime > '${cursor}'`,
      fields: 'nextPageToken, files(id, name, createdTime, size)',
    }));
  });
  return files
    .filter(hasPicture_)
    .map(f => Object.assign(f, parsePhotoName_(f.name)))
    .filter(f => f.ch != null);
}

/** The recorder sometimes uploads a file with nothing in it; such a file can't be shown or checked. */
function hasPicture_(f) {
  return Number(f.size) >= CONFIG.MIN_PHOTO_BYTES;
}

function listAll_(args) {
  let out = [], pageToken;
  do {
    const res = Drive.Files.list(Object.assign({ pageSize: 1000, pageToken }, args));
    out = out.concat(res.files || []);
    pageToken = res.nextPageToken;
  } while (pageToken);
  return out;
}

/** NVR_ch5_20261206121406_E.jpg → { ch: 5, takenAt: '2026-12-06T12:14:06', time: Date } */
function parsePhotoName_(name) {
  const m = /_ch(\d+)_(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(name || '');
  if (!m) return { ch: null };
  const [, ch, y, mo, d, h, mi, s] = m;
  return {
    ch: Number(ch),
    takenAt: `${y}-${mo}-${d}T${h}:${mi}:${s}`,
    time: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(),
  };
}

/** One motion burst = consecutive snapshots from one camera with no long pause. */
function groupIntoVisits_(files) {
  const byCam = {};
  files.forEach(f => (byCam[f.ch] = byCam[f.ch] || []).push(f));
  const visits = [];
  Object.keys(byCam).forEach(ch => {
    const list = byCam[ch].sort((a, b) => a.time - b.time);
    let cur = null;
    list.forEach(f => {
      if (!cur || f.time - cur.frames[cur.frames.length - 1].time > CONFIG.VISIT_GAP_SECONDS * 1000) {
        cur = { ch: Number(ch), frames: [] };
        visits.push(cur);
      }
      cur.frames.push(f);
    });
  });
  visits.forEach(v => {
    v.key = `ch${v.ch}-${v.frames[0].takenAt}`;
    const created = v.frames.map(f => Date.parse(f.createdTime));
    v.firstCreated = Math.min.apply(null, created);
    v.lastCreated = Math.max.apply(null, created);
  });
  return visits.sort((a, b) => a.frames[0].time - b.frames[0].time);
}

/** Remembers each camera's newest photo and up to 12 frames of its latest motion burst. */
function rememberLatestPerCamera_(files) {
  const props = PropertiesService.getScriptProperties();
  const latest = JSON.parse(props.getProperty('LATEST') || '{}');
  const byCam = {};
  files.forEach(f => (byCam[f.ch] = byCam[f.ch] || []).push([f.id, f.takenAt]));
  Object.keys(byCam).forEach(ch => {
    const prev = latest[ch] || {};
    const seen = {};
    let all = (prev.recent || (prev.id ? [[prev.id, prev.takenAt]] : [])).concat(byCam[ch])
      .filter(r => !seen[r[0]] && (seen[r[0]] = true))
      .sort((a, b) => (a[1] < b[1] ? -1 : 1));
    // keep only the last burst (no pause longer than VISIT_GAP_SECONDS)
    let i = all.length - 1;
    while (i > 0 && parsePhotoTime_(all[i][1]) - parsePhotoTime_(all[i - 1][1]) <= CONFIG.VISIT_GAP_SECONDS * 1000) i--;
    all = all.slice(i);
    const recent = pickFrames_(all, 12);
    const last = all[all.length - 1];
    latest[ch] = { id: last[0], takenAt: last[1], recent };
  });
  props.setProperty('LATEST', JSON.stringify(latest));
}

function parsePhotoTime_(takenAt) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(takenAt || '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}

/**
 * Moves photos to the Drive trash (restorable for 30 days). Returns how many.
 * Up to 100 photos go in one Drive "batch" request. Google allows 20,000 fetches a day and
 * trashing one photo per fetch used all of them up (11,000 photos on Dec 7), leaving none for
 * showing photos on the dashboard.
 */
function trashPhotos_(frames) {
  const auth = 'Bearer ' + ScriptApp.getOAuthToken();
  let n = 0;
  for (let i = 0; i < frames.length; i += 100) {
    const part = frames.slice(i, i + 100);
    const b = 'fern' + Utilities.getUuid().replace(/-/g, '');
    const body = part.map((f, k) => `--${b}\r\nContent-Type: application/http\r\nContent-ID: <${k}>\r\n\r\n` +
      `PATCH /drive/v3/files/${f.id}?fields=id\r\nContent-Type: application/json\r\n\r\n{"trashed":true}\r\n`).join('') + `--${b}--`;
    const res = UrlFetchApp.fetch('https://www.googleapis.com/batch/drive/v3', {
      method: 'post', contentType: 'multipart/mixed; boundary=' + b, payload: body,
      headers: { Authorization: auth }, muteHttpExceptions: true,
    });
    const ok = res.getResponseCode() === 200 ? (res.getContentText().match(/HTTP\/1\.1 200/g) || []).length : 0;
    if (ok < part.length) console.warn(`Trashed ${ok} of ${part.length} photos (HTTP ${res.getResponseCode()})`);
    n += ok;
  }
  return n;
}

/* ------------------------------------------------------ asking Claude -- */

function pickFrames_(frames, n) {
  if (frames.length <= n) return frames.slice();
  const idx = new Set();
  for (let i = 0; i < n; i++) idx.add(Math.round(i * (frames.length - 1) / (n - 1)));
  return Array.from(idx).sort((a, b) => a - b).map(i => frames[i]);
}

/** True for a whole JPEG: starts with FF D8 and ends with FF D9. */
function jpegOk_(b) {
  return b.length > 500 && (b[0] & 255) === 0xFF && (b[1] & 255) === 0xD8 &&
    (b[b.length - 2] & 255) === 0xFF && (b[b.length - 1] & 255) === 0xD9;
}

/**
 * Returns Claude's verdict for one visit, or null if no frame could be read. `others` is every visit found in this
 * run (so the prompt can say which other cameras had motion at the same time); left out for re-checks of old visits.
 */
function lookAtVisit_(visit, others) {
  const picks = pickFrames_(visit.frames, CONFIG.FRAMES_PER_VISIT);
  // Without fetches Claude can't be asked either: stop here, and this visit is tried again next run.
  if (FETCH_OUT_) throw new Error("Google's daily fetch allowance is used up; trying again later");
  const images = [];
  photoBlobs_(picks.map(f => f.id), 1024).forEach((blob, i) => {
    // the recorder sometimes uploads junk that isn't a picture; Claude refuses the whole alert over one
    if (blob && jpegOk_(blob.getBytes())) images.push({ frame: picks[i], b64: Utilities.base64Encode(blob.getBytes()), mime: blob.getContentType() || 'image/jpeg' });
  });
  // Without fetches Claude can't be asked either: stop here, and this visit is tried again next run.
  if (FETCH_OUT_) throw new Error("Google's daily fetch allowance is used up; trying again later");
  if (!images.length) return null;
  const verdict = askClaude_(images, visit.ch, conditions_(images[0].frame.takenAt), memory_(visit, others));
  const best = Math.max(0, Math.min(images.length - 1, Number(verdict.best_frame) || 0));
  verdict.bestFrame = images[best].frame;
  return verdict;
}

// a vehicle Haiku itself calls parked, with no word of it going anywhere, isn't a visit
const STILL_WORDS_ = /\b(parked|stationary|not moving|same (spot|place|position))\b/i;
const MOVE_WORDS_ = /\b(drives?|driving|drove|pulls?|pulling|backs?|backing|arrives?|arriving|leaves?|leaving|turns?|turning|moves?|moving|comes?|coming|goes|going|enters?|entering|exits?|exiting)\b/i;

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    seen: { type: 'string' },                 // written first, so the verdict follows from what is really there
    animal_visibility: { type: 'string', enum: ['clear', 'unclear', 'none'] },
    animal: { type: 'boolean' },
    person: { type: 'boolean' },
    vehicles: { type: 'string' },             // where each vehicle is in the first and the last frame
    vehicle_moving: { type: 'boolean' },
    where: { type: 'string' },               // where in the picture to look
    best_frame: { type: 'integer' },
    animal_name: { type: 'string' },
    group: { type: 'string' },
    count: { type: 'integer' },
    caption: { type: 'string' },
  },
  required: ['seen', 'animal_visibility', 'animal', 'person', 'vehicles', 'vehicle_moving', 'where', 'best_frame', 'animal_name', 'group', 'count', 'caption'],
  additionalProperties: false,
};

function askClaude_(images, ch, conditions, memory) {
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) throw new Error('Missing ANTHROPIC_API_KEY script property.');

  const content = [];
  // label each frame with its time when the times are known (re-checks of old visits only know the first)
  const timed = new Set(images.map(img => img.frame.takenAt)).size > 1;
  images.forEach((img, i) => {
    content.push({ type: 'text', text: timed ? `Frame ${i} (${clock_(img.frame.takenAt, true)}):` : `Frame ${i}:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } });
  });
  content.push({ type: 'text', text: classifierPrompt_({ n: images.length, camera: cameraName_(ch), notes: CONFIG.CAMERA_NOTES[ch] || '', conditions, memory }) });

  const body = {
    model: CONFIG.MODEL,
    max_tokens: 4000,
    output_config: { effort: CONFIG.EFFORT, format: { type: 'json_schema', schema: VERDICT_SCHEMA } },
    messages: [{ role: 'user', content }],
  };
  // Only Haiku can turn thinking off (Opus 5.5 rejects it); otherwise it stays adaptive.
  if (!CONFIG.THINKING && /haiku/.test(CONFIG.MODEL)) body.thinking = { type: 'disabled' };
  const headers = { 'x-api-key': key, 'anthropic-version': '2026-10-21' };
  // Server-side fallback if a safety check declines (not offered for Haiku).
  if (!/haiku/.test(CONFIG.MODEL)) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', headers,
    payload: JSON.stringify(body), muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  if (code !== 200) throw new Error(`Claude API ${code}: ${res.getContentText().slice(0, 300)}`);

  const msg = JSON.parse(res.getContentText());
  if (msg.stop_reason === 'refusal') return { animal: false, refused: true };
  const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const v = JSON.parse(text);
  // Belt and braces: an animal counts only if it is clearly visible, and a vehicle only if it moves.
  if (v.animal && v.animal_visibility !== 'clear') { v.animal = false; v.person = false; v.vehicle_moving = false; }
  // and a vehicle only if it moves: if Haiku's own words say it is parked or far away, it isn't a visit
  const said = [v.animal_name, v.caption].join(' ');
  if (v.vehicle_moving && !v.person && STILL_WORDS_.test(said) && !MOVE_WORDS_.test(said)) v.vehicle_moving = false;
  v.person_or_vehicle = !!(v.person || v.vehicle_moving);
  return v;
}

/**
 * What Haiku is asked about one alert, after its frames. `conditions` is conditions_() (time, daylight, that hour's
 * weather) and `memory` is memory_() (what the cameras saw around then). The About page shows this word for word.
 */
function classifierPrompt_({ n, camera, notes, conditions, memory }) {
  return `These ${n} frames, in time order, are one motion alert from the "${camera}" security camera at Fern, a family home in the woods in Warwick, NY. Decide whether a real animal, person or moving vehicle is in them.

## The camera
${camera} ${notes || ''}

## When, and the weather that hour (from a weather service)
${conditions || 'Not known for this alert.'}

## What the cameras saw around this time
${memory || 'Nothing recorded around this time.'}
This is background to help you make sense of the frames: headlights here may be the car another camera saw, and a camera that keeps sending wind alerts is probably doing it again. Judge only what is in these frames, and never report something because another camera saw it.

## How to judge
Most alerts are nothing. These never count, however much they move:
- wind moving trees, branches, shrubs and leaves; shadows and sunlight changing; lights that glow or flicker in one place
- rain or snow falling, drops or flakes on the lens, bugs, moths, dust and cobwebs near the lens
- night-vision grain, and flat gray areas where the recorder cut a picture off (ignore those parts)
After dark most cameras switch to infrared night vision: black and white, with anything near the lens glowing white and blurry, animals' eyes shining, and frost, pale grass or dead leaves looking like snow. Say rain or snow was falling, or that snow is on the ground, only if the weather above says so (if the weather isn't known, only if it is plain to see); otherwise specks and streaks near the lens are bugs or dust.
A vehicle counts only if it moves: it drives in, out or through (it is in some frames and not others), or is in a clearly different place in the last frame than in the first, anywhere in the picture, the far end of the driveway included. At night a car may show only as its headlights: lights sweeping across the yard or driveway, one frame washed out by headlights pointing at the camera that are not in the other frames, or a pair of headlights in a different place from frame to frame all mean a car is driving, even if the car itself can't be made out. A vehicle that stays put doesn't count, even if its lights are on or change.
Report only what someone looking at the frames would plainly see. When in doubt, it is nothing.

## Your answer
seen: first, before deciding anything, one plain sentence about what is in the frames. If it is nothing, name the cause (wind in the shrubs, bugs at the lens, headlights of a parked car...).
animal_visibility: "clear" only if an animal is plainly visible: its body and shape, so a child looking would say "there's a deer" (or bird, fox, cat...). "unclear" for a blur, smudge, streak, glowing eyes alone, a dark shape, something tiny or mostly hidden, or anything you would have to guess at. "none" if there is no animal.
animal: true only when animal_visibility is "clear". Lawn ornaments, toys and statues are not animals.
person: true if a person is plainly visible: their body, not just a speck or a shadow.
vehicles: for each vehicle (or pair of headlights), where it is in the first frame and in the last (for example "gray pickup at the top of the driveway in frame 0; gone by frame 5"). "none" if there is none.
vehicle_moving: true if a vehicle moves as described above. If your vehicles note says a vehicle is in some frames and not others, or changes place, this must be true.
where: if animal, person or vehicle_moving is true, where to look in best_frame, in a few plain words someone can follow at a glance ("top left, at the end of the driveway", "middle, on the lawn", "right edge, by the barn"). Otherwise "".
If animal is true: best_frame is the frame where it is easiest to see; animal_name is the most specific name you are sure of ("White-tailed deer", "Wild turkey", "Red fox", "Gray squirrel"); group is a short kid-friendly category ("Deer", "Turkey", "Fox", "Squirrel", "Bird", "Rabbit", "Bear", "Cat", "Dog"); count is how many you can see; caption is one cheerful sentence for a young child about what it is doing, under 20 words, no emoji.
If animal is false but person or vehicle_moving is true: best_frame is the frame where it is easiest to see; animal_name is a short plain description ("Gray pickup truck", "Delivery van", "Person walking", "Car headlights"); group is "People" if a person is the main subject, otherwise "Vehicles"; count is how many; caption is one plain sentence about what happens, under 20 words, no emoji ("A gray pickup truck drives up the driveway."). Describe only what is visible; don't guess who anyone is.
Otherwise: best_frame 0, animal_name "", group "", count 0, caption "".`;
}

/** The prompt as the About page shows it, with an example of the part filled in for each alert. */
function aboutPrompt_() {
  const now = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ss");
  const example = conditions_(now);
  return { model: CONFIG.MODEL, frames: CONFIG.FRAMES_PER_VISIT,
    text: classifierPrompt_({ n: CONFIG.FRAMES_PER_VISIT, camera: 'Driveway', notes: CONFIG.CAMERA_NOTES[1] + ' <this line is each camera\'s own>',
      conditions: example ? '<filled in for each alert; right now it would say:>\n' + example : '<the time, daylight and that hour\'s weather>',
      memory: '<filled in for each alert from the last checks, for example:>\n' + (memory_(null) || 'Nothing recorded around this time.') }) };
}

function sightingRow_(visit, v, kind) {
  let frames = visit.frames.length > CONFIG.MAX_FRAMES_SAVED
    ? pickFrames_(visit.frames, CONFIG.MAX_FRAMES_SAVED) : visit.frames.slice();
  if (frames.indexOf(v.bestFrame) < 0) frames = frames.concat([v.bestFrame]).sort((a, b) => a.time - b.time);
  const fallback = kind === 'animal' ? 'Animal' : 'Visitor';
  return [v.bestFrame.id, v.bestFrame.takenAt, cameraName_(visit.ch), String(visit.ch),
    clip_(v.animal_name, 60) || fallback, clip_(v.group, 30) || fallback,
    String(Math.max(1, Math.min(50, Number(v.count) || 1))), clip_(v.caption, 200),
    frames.map(f => f.id).join(' '), '', new Date().toISOString(), kind, '', clip_(v.where, 80)];
}

/* ------------------------------------------------------------- photos -- */

/**
 * A resized JPEG of a Drive photo via its thumbnail. If the daily fetch allowance is used up
 * (or the thumbnail fails), it reads the photo straight from Drive instead: the original file
 * for big sizes, Drive's small preview for the smallest. Slower, but the picture still shows.
 */
let PHOTO_ERR_ = '';
let FETCH_OUT_ = false; // set once Google says the day's fetches are used up
function photoBlob_(fileId, size) {
  PHOTO_ERR_ = '';
  try {
    if (!FETCH_OUT_) {
      try {
        const meta = Drive.Files.get(fileId, { fields: 'thumbnailLink' });
        if (meta.thumbnailLink) {
          const url = meta.thumbnailLink.replace(/=s\d+$/, '') + '=s' + size;
          const res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
          if (res.getResponseCode() === 200 && res.getBlob().getBytes().length > 500) return res.getBlob();
          PHOTO_ERR_ = 'thumbnail HTTP ' + res.getResponseCode();
        } else PHOTO_ERR_ = 'no thumbnail';
      } catch (err) {
        if (/too many times/i.test(err.message)) FETCH_OUT_ = true;
        PHOTO_ERR_ = err.message;
      }
    }
    const file = DriveApp.getFileById(fileId);
    // Drive's own preview is 1600 wide: plenty for everything but full-detail zoom
    if (size <= 1600) { const small = file.getThumbnail(); if (small && small.getBytes().length > 500) return small.setContentType('image/jpeg'); }
    const whole = file.getBlob();
    if (whole.getBytes().length > 500) return whole.setContentType('image/jpeg');
    PHOTO_ERR_ += ' / Drive gave an empty file';
  } catch (err) {
    PHOTO_ERR_ += ' / Drive: ' + err.message;
    console.warn(`Photo ${fileId}: ${PHOTO_ERR_}`);
  }
  return null;
}

/**
 * Several photos at once: the thumbnails are fetched together (UrlFetchApp.fetchAll), which keeps 8 frames per
 * alert about as quick as 3 were. Any that fail are fetched one by one through photoBlob_(). Same order as `ids`.
 */
function photoBlobs_(ids, size) {
  if (FETCH_OUT_ || ids.length < 2) return ids.map(id => photoBlob_(id, size));
  const auth = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
  const reqs = ids.map(id => {
    try {
      const link = Drive.Files.get(id, { fields: 'thumbnailLink' }).thumbnailLink;
      return link ? { url: link.replace(/=s\d+$/, '') + '=s' + size, headers: auth, muteHttpExceptions: true } : null;
    } catch (err) { return null; }
  });
  let res;
  try {
    res = UrlFetchApp.fetchAll(reqs.filter(Boolean));
  } catch (err) {
    if (/too many times/i.test(err.message)) FETCH_OUT_ = true;
    return ids.map(id => photoBlob_(id, size));
  }
  let j = 0;
  return ids.map((id, i) => {
    const r = reqs[i] ? res[j++] : null;
    return r && r.getResponseCode() === 200 && r.getBlob().getBytes().length > 500 ? r.getBlob() : photoBlob_(id, size);
  });
}

/* ---------------------------------------------------------- dashboard -- */

/**
 * Joins visits from one camera of the same kind (the same group: Deer, Vehicles...) that are less
 * than EVENT_GAP_MINUTES apart into one event, so an evening of trucks coming and going is one card.
 * The event shows its best visit (the most animals; the first if tied) and plays all their frames.
 * `ids` lists every visit's photo, so a link to any one of them still opens the event.
 * `list` is newest first, and so is the result.
 */
function groupEvents_(list) {
  const gap = CONFIG.EVENT_GAP_MINUTES * 60e3, open = {}, events = [];
  list.slice().reverse().forEach(s => {
    // the same truck or deer often trips two cameras: one event, not two
    const key = s.group, t = parsePhotoTime_(s.takenAt), e = open[key];
    if (e && t - e.lastTime <= gap) {
      e.visits.push(s); e.lastTime = t;
    } else {
      open[key] = { visits: [s], lastTime: t };
      events.push(open[key]);
    }
  });
  return events.reverse().map(e => {
    const v = e.visits;
    if (v.length === 1) return v[0];
    const best = v.reduce((a, b) => (b.count > a.count ? b : a));
    const cams = v.map(x => x.camera).filter((c, i, all) => all.indexOf(c) === i);
    return Object.assign({}, best, {
      cameras: cams.length > 1 ? cams : undefined,
      takenAt: v[0].takenAt,
      endAt: v[v.length - 1].takenAt,
      visits: v.length,
      ids: v.map(x => x.photo),
      frames: pickFrames_([].concat.apply([], v.map(x => x.frames.length ? x.frames : [x.photo])), 60),
    });
  });
}

/*
 * The dashboard page lives on explore.photo/fern. It gets everything it shows from one data
 * file (?k=<code>&data=1) and loads photos straight from Google Drive's image servers
 * (lh3.googleusercontent.com/d/<id>=w640), which takes about 0.2 s a photo. For that, the photos
 * of visits on the dashboard and the cameras' latest frames are shared "anyone with the link"
 * (not listed or searchable anywhere); a visit that gets hidden is unshared again.
 */
const SITE_URL = 'https://explore.photo/fern';

/** Shares or unshares what changed, then saves a fresh data file. Stops sharing at `deadline` ms. */
function publish_(started, deadline) {
  const { sightings, checked } = sheets_();
  const last = sightings.getLastRow();
  const rows = last < 2 ? [] : sightings.getRange(2, 1, last - 1, SIGHTING_HEADERS.length).getValues();
  const isHidden = r => HIDDEN_RE_.test(String(r[9]).trim());
  // newest first, so a new visit is shared before old ones
  const order = rows.map((r, i) => i).sort((a, b) => (text_(rows[a][1]) < text_(rows[b][1]) ? 1 : -1));
  for (const i of order) {
    if (Date.now() - started > deadline) break;
    const r = rows[i], ids = [String(r[0])].concat(String(r[8]).split(/\s+/)).filter(Boolean);
    const want = isHidden(r) ? 'removed' : 'yes';
    if (!r[0] || String(r[12]) === want || (want === 'removed' && !r[12])) continue;
    ids.forEach(id => shareLink_(id, want === 'yes'));
    sightings.getRange(i + 2, 13).setValue(want);
    r[12] = want;
  }
  // the cameras' latest frames
  const props = PropertiesService.getScriptProperties();
  const latest = goodLatest_(props);
  const done = JSON.parse(props.getProperty('SHARED_RECENT') || '[]');
  const have = new Set(done);
  Object.keys(latest).forEach(ch => (latest[ch].recent || []).map(x => x[0]).concat([latest[ch].id]).forEach(id => {
    if (!id || have.has(id) || Date.now() - started > deadline) return;
    shareLink_(id, true); have.add(id); done.push(id);
  }));
  props.setProperty('SHARED_RECENT', JSON.stringify(done.slice(-150)));
  const data = dashboardData_(rows, checked, latest, have);
  toCache_(CacheService.getScriptCache(), 'data', JSON.stringify(data), 6 * 3600);
  return data;
}

/**
 * Each camera's latest pictures without empty files. When a camera's newest burst has nothing
 * usable, its last good pictures stay (LAST_GOOD), so the page never shows a blank window.
 * Sizes are looked up once per file (FRAME_BYTES); new photos are already filtered when listed.
 */
function goodLatest_(props) {
  const latest = JSON.parse(props.getProperty('LATEST') || '{}');
  const good = JSON.parse(props.getProperty('LAST_GOOD') || '{}');
  const known = JSON.parse(props.getProperty('FRAME_BYTES') || '{}');
  const bytes = id => {
    if (!(id in known)) {
      try { known[id] = Number(Drive.Files.get(id, { fields: 'size' }).size) || 0; } catch (err) { known[id] = 0; }
    }
    return known[id];
  };
  const whole = id => id && bytes(id) >= CONFIG.WINDOW_MIN_BYTES;
  // drop kept pictures that turn out to be cut-off uploads (kept before WINDOW_MIN_BYTES)
  Object.keys(good).forEach(ch => {
    const ok = (good[ch].recent || [[good[ch].id, good[ch].takenAt]]).filter(r => whole(r[0]));
    if (!ok.length) delete good[ch];
    else good[ch] = { id: ok[ok.length - 1][0], takenAt: ok[ok.length - 1][1], recent: ok };
  });
  Object.keys(latest).forEach(ch => {
    const L = latest[ch];
    const recent = (L.recent && L.recent.length ? L.recent : [[L.id, L.takenAt]]).filter(r => whole(r[0]));
    const last = recent[recent.length - 1];
    if (last && (!good[ch] || last[1] >= good[ch].takenAt)) good[ch] = { id: last[0], takenAt: last[1], recent };
  });
  // every camera gets a window: one with no good picture lately shows its newest good one in Drive, however old
  Object.keys(CONFIG.CAMERA_NAMES).forEach(ch => {
    if (good[ch]) return;
    try {
      const files = Drive.Files.list({ q: `name contains 'NVR_ch${ch}_' and mimeType = 'image/jpeg' and trashed = false`,
        orderBy: 'createdTime desc', pageSize: 1000, fields: 'files(id, name, size)' }).files || []; // the newest are often empty uploads
      const ok = files.filter(f => Number(f.size) >= CONFIG.WINDOW_MIN_BYTES).map(f => Object.assign(f, parsePhotoName_(f.name)))
        .filter(f => String(f.ch) === String(ch)).sort((x, y) => y.time - x.time).slice(0, 5).reverse();
      if (ok.length) {
        const last = ok[ok.length - 1];
        good[ch] = { id: last.id, takenAt: last.takenAt, recent: ok.map(f => [f.id, f.takenAt]) };
      }
    } catch (err) { console.warn(`Camera ${ch} has no good picture: ${err.message}`); }
  });
  const ids = Object.keys(known);
  ids.slice(0, Math.max(0, ids.length - 300)).forEach(id => delete known[id]);
  props.setProperty('FRAME_BYTES', JSON.stringify(known));
  props.setProperty('LAST_GOOD', JSON.stringify(good));
  return good;
}

/** Turns "anyone with the link can view" on or off for one Drive file. */
function shareLink_(id, on) {
  try {
    if (on) Drive.Permissions.create({ role: 'reader', type: 'anyone', allowFileDiscovery: false }, id, { fields: 'id' });
    else Drive.Permissions.remove(id, 'anyoneWithLink');
  } catch (err) {
    if (!/not found|notFound|404/i.test(err.message)) console.warn(`Share ${id}: ${err.message}`);
  }
}

/** Keeps what the check said about each camera's newest checked motion, for its camera window. */
function noteVerdict_(visit, outcome, v) {
  const props = PropertiesService.getScriptProperties();
  const all = JSON.parse(props.getProperty('LAST_VERDICT') || '{}');
  const to = visit.frames[visit.frames.length - 1].takenAt, prev = all[visit.ch];
  if (prev && prev.to > to) return;
  all[visit.ch] = { from: visit.frames[0].takenAt, to, outcome, seen: clip_((v && v.seen) || '', 200), where: clip_((v && v.where) || '', 80) };
  props.setProperty('LAST_VERDICT', JSON.stringify(all));
}

/** Everything the page shows. Only visits whose photos are shared are listed. */
function dashboardData_(rows, checked, latest, sharedRecent) {
  const shown = rows.filter(r => r[0] && !HIDDEN_RE_.test(String(r[9]).trim()));
  const list = shown.filter(r => String(r[12]) === 'yes')
    .map(r => ({
      photo: String(r[0]),
      takenAt: text_(r[1]),
      camera: savedCamera_(r),
      animal: String(r[4]) || 'Animal',
      group: String(r[5]) || 'Animal',
      count: Number(r[6]) || 1,
      caption: String(r[7]),
      frames: String(r[8]).split(/\s+/).filter(Boolean),
      kind: String(r[11] || 'animal'),
      where: String(r[13] || ''),
    }))
    .sort((a, b) => (a.takenAt < b.takenAt ? 1 : -1))
    .slice(0, 600);
  const events = groupEvents_(list).slice(0, 400);
  const verdicts = JSON.parse(PropertiesService.getScriptProperties().getProperty('LAST_VERDICT') || '{}');
  const cameras = Object.keys(latest).sort((a, b) => a - b).map(ch => {
    const vd = verdicts[ch], at = latest[ch].takenAt;
    return {
      name: cameraName_(ch), takenAt: at, photo: latest[ch].id,
      frames: (latest[ch].recent || []).map(r => r[0]).filter(id => sharedRecent.has(id)),
      // what the check made of this motion, once it has looked at it
      check: vd && at >= vd.from && at <= vd.to ? { outcome: vd.outcome, seen: vd.seen, where: vd.where } : undefined,
    };
  }).filter(c => sharedRecent.has(c.photo));
  // the newest upload seen (CURSOR can sit behind it while a long burst is still arriving)
  const P = PropertiesService.getScriptProperties();
  const syncedAt = P.getProperty('LAST_UPLOAD') || P.getProperty('CURSOR') || '';
  return { sightings: events, cameras, summary: summary_(shown, checked), weather: weather_(), prompt: aboutPrompt_(), syncedAt, now: new Date().toISOString() };
}

/**
 * One visit, for a shared link (explore.photo/fern?v=<photo id>): no code needed, and it shows
 * only that visit, and only while it is on the dashboard (not hidden). Photo ids are long and random.
 */
function visitResponse_(id) {
  let json = fromCache_(CacheService.getScriptCache(), 'data');
  const data = json ? JSON.parse(json) : publish_(Date.now(), 20e3);
  const s = /^[\w-]{20,80}$/.test(id) ? data.sightings.filter(x => x.photo === id || (x.ids || []).indexOf(id) >= 0)[0] : null;
  const out = s ? { sighting: s } : { error: 'This visit is not available any more.' };
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** The data file for ?k=<code>&data=1, as JSON. Saved by each 5-minute run; made here if missing. */
/** The places the app lives, for the owner's page. */
function ownerLinks_(k) {
  const props = PropertiesService.getScriptProperties();
  return [
    { label: 'Data sheet', url: 'https://docs.google.com/spreadsheets/d/' + props.getProperty('SHEET_ID') + '/edit',
      note: 'Every visit (Sightings tab): type TRUE under "hidden" to take one off, or fix a name. "Not a visit" logs to the Feedback tab.' },
    { label: 'Apps Script project', url: 'https://script.google.com/d/' + ScriptApp.getScriptId() + '/edit',
      note: 'The 5-minute check, the Claude prompt and the viewer codes.' },
    { label: 'Camera photos in Drive', url: 'https://drive.google.com/drive/folders/' + CONFIG.CAMERA_FOLDER_ID,
      note: 'What the recorder uploads.' },
    { label: 'Page code on GitHub', url: 'https://github.com/zouf/photo-portfolio',
      note: 'The explore.photo site; this page is public/fern/index.html.' },
    { label: 'Hosting (Firebase)', url: 'https://console.firebase.google.com/project/photo-portfolio-88316/hosting',
      note: 'Where explore.photo is served from.' },
    { label: 'Claude API console', url: 'https://console.anthropic.com/',
      note: 'Usage and the API key (' + CONFIG.MODEL + ').' },
    // buttons on the page, which add the code themselves: no link on the page carries it
    { label: 'Re-check saved visits now', action: 'rereview', note: 'Runs about 4 minutes, then updates this page.' },
    { label: 'Share and refresh now', action: 'publish', note: 'Rebuilds what this page shows.' },
  ];
}

function dataResponse_(k) {
  let json = fromCache_(CacheService.getScriptCache(), 'data');
  if (!json) json = JSON.stringify(publish_(Date.now(), 20e3));
  // the owner also gets the links behind the app; nobody else sees where those live
  if (viewer_(k) === CONFIG.OWNER) json = json.replace(/^\{/, '{"links":' + JSON.stringify(ownerLinks_(k)) + ',');
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}


function doGet(e) {
  const p = (e && e.parameter) || {};
  const k = String(p.k || '');
  if (p.visit) return visitResponse_(String(p.visit));
  if (!viewer_(k)) {
    if (p.data) return ContentService.createTextOutput('{"error":"This link has been turned off."}').setMimeType(ContentService.MimeType.JSON);
    return HtmlService.createHtmlOutput('<p style="font:18px system-ui;margin:3em auto;max-width:28em;padding:0 1em">' +
      'This page needs its private link. Ask whoever runs Animals at Fern to send it to you.</p>')
      .setTitle('Animals at Fern').addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  if (p.data) return dataResponse_(k);
  if (p.wrong) return wrongResponse_(k, String(p.wrong), String(p.note || ''));
  if (p.addviewer) return addViewerResponse_(k, String(p.addviewer));
  if (p.rereview) { // the re-check of saved visits, by hand: as much as fits in about 4 minutes, then publish
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(30e3)) return ContentService.createTextOutput('busy');
    try {
      const log = []; rereviewSightings_(sheets_().sightings, Date.now() - CONFIG.MAX_RUN_MS + 240e3, log);
      const d = publish_(Date.now(), 60e3);
      return ContentService.createTextOutput(log.join('\n') + '\n' + d.sightings.length + ' events listed');
    } finally { lock.releaseLock(); }
  }
  if (p.publish) { // catch-up: share as much as fits in about 5 minutes
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(30e3)) return ContentService.createTextOutput('busy');
    try { const d = publish_(Date.now(), 270e3); return ContentService.createTextOutput(d.sightings.length + ' visits listed'); }
    finally { lock.releaseLock(); }
  }
  // the dashboard itself moved to explore.photo
  const url = SITE_URL + '/' + (p.mode === 'tv' ? '?mode=tv' : '') + '#k=' + encodeURIComponent(k);
  return HtmlService.createHtmlOutput('<p style="font:20px system-ui;margin:3em auto;max-width:28em;padding:0 1em">' +
    'Animals at Fern has a new home: <a target="_top" href="' + url + '">open it here</a>.</p>')
    .setTitle('Animals at Fern').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * The owner's "Not a visit" button: takes the visits (comma-separated photo ids, an event's visits) off the
 * page and logs each to the Feedback tab, a set of the classifier's mistakes to test a new prompt against.
 */
/**
 * Owner only: gives a person their own private link (?k=<owner>&addviewer=Kate). Makes a random code and saves it in
 * the VIEWERS script property; a name already there gets its existing link back. Delete the line in VIEWERS
 * (Project Settings > Script properties) to turn that person's link off.
 */
function addViewerResponse_(k, name) {
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  if (viewer_(k) !== CONFIG.OWNER) return out({ error: 'Only the owner can do that.' });
  name = name.replace(/[^\w .'-]/g, '').trim().slice(0, 40);
  if (!name) return out({ error: 'No name given.' });
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30e3)) return out({ error: 'Busy, try again.' });
  try {
    const props = PropertiesService.getScriptProperties();
    const all = JSON.parse(props.getProperty('VIEWERS') || '{}');
    if (!all[name]) {
      all[name] = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 24);
      props.setProperty('VIEWERS', JSON.stringify(all));
      VIEWERS_ = null;
    }
    return out({ name, link: SITE_URL + '/#k=' + all[name] });
  } finally { lock.releaseLock(); }
}

function wrongResponse_(k, idList, note) {
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  if (viewer_(k) !== CONFIG.OWNER) return out({ error: 'Only the owner can do that.' });
  const ids = new Set(idList.split(',').map(x => x.trim()).filter(x => /^[\w-]{20,80}$/.test(x)));
  if (!ids.size || ids.size > 200) return out({ error: 'No visit given.' });
  const { sightings } = sheets_();
  const feedback = tab_(sightings.getParent(), 'Feedback', FEEDBACK_HEADERS);
  const last = sightings.getLastRow();
  const rows = last < 2 ? [] : sightings.getRange(2, 1, last - 1, SIGHTING_HEADERS.length).getValues();
  let n = 0;
  rows.forEach((r, i) => {
    if (!ids.has(String(r[0]))) return;
    sightings.getRange(i + 2, 10).setValue('wrong');
    appendTextRow_(feedback, [new Date().toISOString(), String(r[0]), text_(r[1]), savedCamera_(r), String(r[11] || 'animal'),
      String(r[4]), String(r[5]), String(r[7]), String(r[13] || ''), clip_(note, 200), viewer_(k)]);
    n++;
  });
  if (!n) return out({ error: 'That visit is not in the sheet.' });
  // take it out of the saved data file now; the next 5-minute run unshares its photos and rebuilds the file
  const cache = CacheService.getScriptCache(), json = fromCache_(cache, 'data');
  if (json) {
    const data = JSON.parse(json);
    data.sightings = data.sightings.filter(s => !ids.has(s.photo) && !(s.ids || []).some(id => ids.has(id)));
    toCache_(cache, 'data', JSON.stringify(data), 6 * 3600);
  }
  return out({ ok: true, hidden: n });
}

/** The name that goes with a private code, or '' for a wrong or missing one. */
function viewer_(k) {
  if (!k) return '';
  const v = viewers_(), names = Object.keys(v);
  for (let i = 0; i < names.length; i++) if (v[names[i]] === k) return names[i];
  return '';
}


/**
 * Current weather at Fern (Warwick, NY 10990) for the little sky picture in the header,
 * from Open-Meteo (free, no key), kept for 15 minutes. Returns null if it can't be reached.
 *   { temp: 38, code: 3, day: true, wind: 6 }   code is the WMO weather code
 */
function weather_() {
  const w = JSON.parse(PropertiesService.getScriptProperties().getProperty('WEATHER') || 'null');
  return w && Date.now() - w.at < 3 * 3600e3 ? w : null; // older than 3 hours: show no weather rather than stale
}

/**
 * Called by the timed check every 15 minutes or so. The dashboard never waits on Open-Meteo:
 * from Google's servers it can take 10 seconds to answer or fail, so it is fetched here and saved.
 */
function refreshWeather_(props) {
  const last = JSON.parse(props.getProperty('WEATHER') || props.getProperty('WEATHER_TRIED') || 'null');
  if (last && Date.now() - (last.at || last) < 15 * 60e3) return;
  props.setProperty('WEATHER_TRIED', String(Date.now()));
  try {
    const res = UrlFetchApp.fetch('https://api.open-meteo.com/v1/forecast?latitude=41.2565&longitude=-74.3599' +
      '&current=temperature_2m,weather_code,is_day,wind_speed_10m&temperature_unit=fahrenheit&wind_speed_unit=mph' +
      '&timezone=America%2FNew_York', { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { console.warn('Weather: HTTP ' + res.getResponseCode()); return; }
    const c = JSON.parse(res.getContentText()).current || {};
    props.setProperty('WEATHER', JSON.stringify({ temp: Math.round(c.temperature_2m), code: Number(c.weather_code),
      day: c.is_day === 1, wind: Math.round(c.wind_speed_10m), at: Date.now() }));
  } catch (err) {
    console.warn('Weather: ' + err.message);
  }
}

/**
 * Fern's weather by the hour for the last 4 days and today, plus sunrise and sunset, from Open-Meteo, kept in
 * WEATHER_HOURS (refreshed every 30 minutes) so each alert can be judged knowing whether it was dark and whether
 * rain or snow was really falling. The recorder can upload hours late, so "now" isn't enough.
 */
function refreshWeatherHours_(props) {
  const last = JSON.parse(props.getProperty('WEATHER_HOURS') || 'null');
  if (last && Date.now() - last.at < 30 * 60e3) return;
  try {
    const res = UrlFetchApp.fetch('https://api.open-meteo.com/v1/forecast?latitude=41.2565&longitude=-74.3599' +
      '&hourly=weather_code,precipitation,snowfall,snow_depth,temperature_2m,wind_gusts_10m&daily=sunrise,sunset' +
      '&past_days=4&forecast_days=1&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=America%2FNew_York',
      { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { console.warn('Weather hours: HTTP ' + res.getResponseCode()); return; }
    const j = JSON.parse(res.getContentText()), h = j.hourly || {}, d = j.daily || {};
    const num = (a, k) => (a || []).map(x => x == null ? null : Math.round(x * k) / k);
    props.setProperty('WEATHER_HOURS', JSON.stringify({ at: Date.now(),
      time: (h.time || []).map(t => t.slice(5, 13)),            // '12-07T22'
      code: h.weather_code, rain: num(h.precipitation, 10),      // mm in the hour before
      snow: num(h.snowfall, 10), depth: num(h.snow_depth, 100),  // cm in the hour before; m on the ground
      temp: num(h.temperature_2m, 1), gust: num(h.wind_gusts_10m, 1),
      day: (d.time || []).map(t => t.slice(5)), rise: (d.sunrise || []).map(t => t.slice(11)), set: (d.sunset || []).map(t => t.slice(11)) }));
  } catch (err) {
    console.warn('Weather hours: ' + err.message);
  }
}

const WMO_WORDS_ = { 0: 'clear sky', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'rain showers', 81: 'rain showers',
  82: 'heavy rain showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail',
  99: 'thunderstorm with hail' };

/**
 * A few plain lines for the prompt about when an alert was taken ('2026-12-07T22:24:37', Fern's time):
 * the time, whether it was dark (so night vision), and that hour's weather. '' if the time is unknown.
 */
function conditions_(takenAt) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(takenAt || '');
  if (!m) return '';
  const [, y, mo, d, hh, mm] = m, mins = +hh * 60 + +mm;
  const clock = (h, mi) => `${(h % 12) || 12}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  const date = new Date(+y, +mo - 1, +d);
  const lines = [`Taken at ${clock(+hh, +mm)} on ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][date.getDay()]}, ` +
    `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][+mo - 1]} ${+d}.`];
  const w = JSON.parse(PropertiesService.getScriptProperties().getProperty('WEATHER_HOURS') || 'null');
  const di = w ? w.day.indexOf(`${mo}-${d}`) : -1;
  if (di >= 0 && w.rise[di] && w.set[di]) {
    const toMin = t => +t.slice(0, 2) * 60 + +t.slice(3, 5), rise = toMin(w.rise[di]), set = toMin(w.set[di]);
    const sun = `Sunrise was at ${clock(Math.floor(rise / 60), rise % 60)} and sunset at ${clock(Math.floor(set / 60), set % 60)}`;
    if (mins < rise - 30 || mins > set + 30) lines.push(`${sun}, so it was dark: the picture is probably black-and-white infrared night vision, unless a porch light keeps it in color.`);
    else if (mins < rise + 20) lines.push(`${sun}, so it was dawn: the picture may be in color or in black-and-white night vision.`);
    else if (mins > set - 20) lines.push(`${sun}, so it was dusk: the picture may be in color or in black-and-white night vision.`);
    else lines.push(`${sun}, so it was daylight and the picture should be in color.`);
  }
  const i = w ? w.time.indexOf(`${mo}-${d}T${hh}`) : -1;
  if (i < 0) { lines.push("The weather for that hour isn't known."); return lines.join('\n'); }
  // each hour's rain and snow are what fell in the hour before it, so this hour's alert is between i and i + 1
  const most = a => Math.max(Number(a[i]) || 0, Number(a[i + 1]) || 0);
  const code = Number(w.code[i]), rainMm = most(w.rain), snowCm = most(w.snow);
  const snowing = snowCm >= 0.1 || (code >= 71 && code <= 77) || code === 85 || code === 86;
  const raining = !snowing && (rainMm >= 0.2 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95);
  const parts = [WMO_WORDS_[code] || 'weather code ' + code];
  if (w.temp[i] != null) parts.push(`${w.temp[i]}°F`);
  if (w.gust[i] != null) parts.push(`wind gusts up to ${w.gust[i]} mph`);
  lines.push(`Weather: ${parts.join(', ')}.`);
  const inch = x => Math.max(0.1, Math.round(x * 10) / 10);
  lines.push(snowing ? `Snow was falling (about ${inch(snowCm / 2.54)} in that hour).`
    : raining ? `Rain was falling (about ${inch(rainMm / 25.4)} in that hour).`
    : 'No rain or snow was falling.');
  const depthIn = (Number(w.depth[i]) || 0) * 39.37;
  lines.push(depthIn >= 0.5 ? `About ${Math.round(depthIn)} in of snow on the ground.` : 'No snow on the ground.');
  return lines.join('\n');
}

/** '2026-12-08T05:20:01' → '5:20 AM' (or '5:20:01 AM' with seconds). */
function clock_(takenAt, seconds) {
  const m = /T(\d\d):(\d\d):(\d\d)/.exec(takenAt || '');
  if (!m) return '';
  const h = +m[1];
  return `${(h % 12) || 12}:${m[2]}${seconds ? ':' + m[3] : ''} ${h < 12 ? 'AM' : 'PM'}`;
}

/** When `t` was, said from the point of view of `ref`: '5:20:01 AM', 'yesterday 4:12 PM', 'Dec 6, 4:12 PM'. */
function whenSaid_(t, ref, seconds) {
  const day = x => x.slice(0, 10);
  if (day(t) === day(ref)) return clock_(t, seconds);
  const y = new Date(parsePhotoTime_(ref) - 864e5);
  const yday = Utilities.formatDate(y, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  if (day(t) === yday) return 'yesterday ' + clock_(t);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[+t.slice(5, 7) - 1]} ${+t.slice(8, 10)}, ${clock_(t)}`;
}

/**
 * The check's short memory, kept in two script properties: RECENT_ALERTS (the last 30 alerts checked, whatever
 * they were) and RECENT_VISITS (the last 10 kept: animals, people, vehicles). Each entry is
 *   { ch: 3, t: '2026-12-08T05:20:01', o: 'person/vehicle', n: 'Dark pickup truck', s: what Claude saw }
 */
function rememberAlert_(visit, outcome, v) {
  if (!v || !/^(animal|person\/vehicle|dud)$/.test(outcome)) return;
  const props = PropertiesService.getScriptProperties();
  const item = { ch: visit.ch, t: visit.frames[0].takenAt, o: outcome,
    n: outcome === 'dud' ? '' : clip_(v.animal_name, 40), s: clip_(v.seen, 110) };
  const add = (name, keep) => {
    const list = JSON.parse(props.getProperty(name) || '[]').filter(a => !(a.ch === item.ch && a.t === item.t));
    list.push(item);
    list.sort((a, b) => (a.t < b.t ? -1 : 1));
    props.setProperty(name, JSON.stringify(list.slice(-keep)));
  };
  add('RECENT_ALERTS', 30);
  if (outcome !== 'dud') add('RECENT_VISITS', 10);
}

/**
 * What the cameras saw around one alert, for the prompt: other cameras within 5 minutes (checked, or with motion
 * not checked yet, from `others`), this camera's last few alerts, and recent visits anywhere. Only what came
 * before the alert, or within those 5 minutes, so re-checking an old visit gets nothing from later on.
 * With no visit (the About page) it is written for an alert on the Driveway now.
 */
function memory_(visit, others) {
  const props = PropertiesService.getScriptProperties();
  const alerts = JSON.parse(props.getProperty('RECENT_ALERTS') || '[]');
  const kept = JSON.parse(props.getProperty('RECENT_VISITS') || '[]');
  const ref = visit ? visit.frames[0].takenAt : Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ss");
  const ch = visit ? visit.ch : 1, t0 = parsePhotoTime_(ref), NEAR = 5 * 60e3;
  const ago = a => t0 - parsePhotoTime_(a.t);
  const said = a => a.o === 'dud' ? `nothing. ${a.s}` : `${a.n || 'a visit'}. ${a.s}`;
  const out = [];

  const near = alerts.filter(a => !(a.ch === ch && a.t === ref) && a.ch !== ch && Math.abs(ago(a)) <= NEAR);
  const judged = new Set(near.map(a => a.ch + '|' + a.t));
  const lines = near.map(a => `- ${cameraName_(a.ch)}, ${whenSaid_(a.t, ref, true)}: ${said(a)}`);
  (others || []).filter(o => o.ch !== ch && Math.abs(o.frames[0].time - t0) <= NEAR && !judged.has(o.ch + '|' + o.frames[0].takenAt))
    .forEach(o => lines.push(`- ${cameraName_(o.ch)}, ${whenSaid_(o.frames[0].takenAt, ref, true)}: also had motion (${o.frames.length} pictures), not checked yet.`));
  if (lines.length) out.push('Other cameras within 5 minutes of this alert:', ...lines);

  const mine = alerts.filter(a => a.ch === ch && ago(a) > 0 && ago(a) <= 12 * 3600e3).slice(-4);
  if (mine.length) out.push(`Earlier alerts on this camera (${cameraName_(ch)}):`, ...mine.map(a => `- ${whenSaid_(a.t, ref)}: ${said(a)}`));

  const visits = kept.filter(a => ago(a) > NEAR && ago(a) <= 48 * 3600e3).slice(-5);
  if (visits.length) out.push('Recent visits on any camera (last 2 days):', ...visits.map(a => `- ${cameraName_(a.ch)}, ${whenSaid_(a.t, ref)}: ${a.n}. ${a.s}`));
  return out.join('\n');
}

const SUMMARY_DAYS = 100;

/**
 * Visits added up per day for the summary view (day, week and month), from every row
 * rather than only the newest 400:
 *   days['2026-12-06'] = { a: camera alerts checked, g: { Deer: 2 }, c: { 'Back yard': 2 },
 *                          ha: { 14: 1 } animal visits by hour, hv: { 12: 1 } people and vehicles by hour }
 *   kinds = { Deer: 'animal', Vehicles: 'visitor' }
 */
function summary_(rows, checked) {
  const first = Utilities.formatDate(new Date(Date.now() - SUMMARY_DAYS * 864e5), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const days = {}, kinds = {};
  const day = k => days[k] || (days[k] = { a: 0, g: {}, c: {}, ha: {}, hv: {} });
  const add = (o, k) => { o[k] = (o[k] || 0) + 1; };
  rows.forEach(r => {
    const t = text_(r[1]), k = t.slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(k) || k < first) return;
    const kind = String(r[11] || 'animal') === 'visitor' ? 'visitor' : 'animal';
    const group = String(r[5]) || (kind === 'animal' ? 'Animal' : 'Visitor');
    const d = day(k);
    add(d.g, group); add(d.c, savedCamera_(r)); kinds[group] = kind;
    const h = Number(t.slice(11, 13));
    if (h >= 0 && h < 24) add(kind === 'animal' ? d.ha : d.hv, h);
  });
  const n = checked.getLastRow() - 1;
  if (n > 0) {
    const start = Math.max(2, checked.getLastRow() - 20000 + 1);
    checked.getRange(start, 2, checked.getLastRow() - start + 1, 1).getValues().forEach(r => {
      const k = text_(r[0]).slice(0, 10);
      if (/^\d{4}-\d\d-\d\d$/.test(k) && k >= first) day(k).a++;
    });
  }
  return { days, kinds, first };
}

/** A sheet value as text; a cell Sheets turned into a date goes back to 2026-12-06T14:18:17. */
function text_(v) {
  return v instanceof Date ? Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ss") : String(v);
}



function fromCache_(cache, key) {
  const n = Number(cache.get(key + ':n'));
  if (!n) return null;
  const keys = Array.from({ length: n }, (_, i) => key + ':' + i);
  const parts = cache.getAll(keys);
  return keys.every(k => parts[k] != null) ? keys.map(k => parts[k]).join('') : null;
}

function toCache_(cache, key, value, seconds) {
  const n = Math.ceil(value.length / 90000);
  if (n > 10) return; // about 1 MB: too big to keep
  const all = {};
  for (let i = 0; i < n; i++) all[key + ':' + i] = value.slice(i * 90000, (i + 1) * 90000);
  const ttl = seconds || 6 * 3600;
  try { cache.putAll(all, ttl); cache.put(key + ':n', String(n), ttl); } catch (e) { /* cache full: skip */ }
}

let SECRET_ = null; // read once per run: re-reading it for every frame made the page take many seconds
function sign_(id) {
  const secret = SECRET_ || (SECRET_ = PropertiesService.getScriptProperties().getProperty('PHOTO_SECRET') || 'unset');
  const sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(id, secret))
    .replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
  return `${id}.${sig}`;
}

/* -------------------------------------------------------------- sheet -- */

function sheets_() {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const id = props.getProperty('SHEET_ID');
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create(CONFIG.SHEET_NAME);
    props.setProperty('SHEET_ID', ss.getId());
  }
  return { sightings: tab_(ss, 'Sightings', SIGHTING_HEADERS), checked: tab_(ss, 'Checked', CHECKED_HEADERS) };
}

function tab_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    const blank = ss.getSheetByName('Sheet1');
    sh = blank && blank.getLastRow() === 0 ? blank.setName(name) : ss.insertSheet(name);
    sh.getRange('A:Z').setNumberFormat('@'); // keep times and ids as plain text
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (sh.getLastColumn() < headers.length) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  }
  return sh;
}

/**
 * Adds one row as plain text. (appendRow would turn "2026-12-06T14:18:17" into a date,
 * which breaks the dashboard's sorting and times.)
 */
function appendTextRow_(sh, row) {
  const r = sh.getLastRow() + 1;
  if (r > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 500);
  sh.getRange(r, 1, 1, row.length).setNumberFormat('@').setValues([row]);
}

function checkedKeys_(checked) {
  const n = checked.getLastRow() - 1;
  if (n < 1) return new Set();
  const start = Math.max(2, checked.getLastRow() - 5000 + 1); // recent rows are enough
  return new Set(checked.getRange(start, 1, checked.getLastRow() - start + 1, 1).getValues().map(r => String(r[0])));
}

/** A saved sighting's camera, named from its channel, so renaming a camera renames its old sightings too. */
function savedCamera_(r) { return /^\d+$/.test(String(r[3]).trim()) ? cameraName_(Number(r[3])) : String(r[2]); }

function cameraName_(ch) { return CONFIG.CAMERA_NAMES[ch] || `Camera ${ch}`; }
function clip_(s, n) { return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n); }

