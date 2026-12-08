# Animals at Fern: rewrite with proper sign-in (notes, not a design yet)

Started Dec 8, 2026. Paused by Matt: "a full rewrite is warranted with proper auth... this is pictures of my
family. But not now, later." Pick up the design conversation from here.

## Why

These are pictures of Matt's family and home. Today's protection is "hard to guess" links, not sign-in, and Matt
doesn't want anyone outside the two people below to be able to see anything.

## Decided (by Matt)

- **Only Matt and Kate** can see the app. Nobody else, no guest or family links.
- **A full rewrite with proper authentication and authorization**, not patches to the Apps Script version.
- **Nothing opens without signing in.** Someone with the address and no allowed account sees a sign-in screen,
  nothing else (no pictures, no data, no hint of what's there).
- **No share links of any kind**, including expiring ones: whoever holds a link can forward it.
- The only thing that ever leaves the app is **a photo one of them chose to send** (save / share sheet), with no
  link back into the app.

## Proposed, not yet confirmed

- **Google sign-in with an allowlist of exactly two Google accounts** (Matt's and Kate's), checked on the server
  for every request. The page is already on Firebase Hosting, so Firebase Auth fits. Confirm Kate has a Google
  account; if not, a one-time email code instead.
- **Pictures in a private Cloud Storage bucket instead of Drive**, served only to signed-in users through
  addresses that expire after minutes. Also likely fixes the upload bottleneck: Drive takes ~3.3 s per file
  (measured Dec 8), which is why the queue fell a day behind.
- That means moving the 5-minute check (grouping, Claude Haiku, sheet) off Apps Script to a small server
  (e.g. Cloud Run job). The recorder side stays: NVR -> SFTP (password only) -> fern-sftp VM. Google's Cloud FTP
  doesn't fit (SSH keys only, lands in Cloud Storage but the NVR can't use keys).
- When the new version goes live: remove every "anyone with the link" share on the old Drive photos, delete the
  VIEWERS codes (Me, Claude (for testing), Kate), and turn off the Apps Script web app.

## How the current version leaks (verified Dec 7-8)

- Every picture on the page is a Drive file shared "anyone with the link" (lh3.googleusercontent.com/d/<id>).
  Anyone holding a picture's address can open it with no code. Trashing doesn't stop it: a trashed, shared
  picture still loaded on Dec 8.
- Private links (`#k=<code>`) are bearer codes: whoever has the link sees everything; no sign-in, no expiry, no
  record of who looked. Kate's link was created Dec 8 (VIEWERS line "Kate").
- Share links (`?v=<photo id>`) open one visit to anyone, no code.
- What does hold: codes are random and unguessable, the data JSON refuses without one, the Drive folder and the
  sheet are owner-only, nothing is indexed.

## Still to talk through

- Storage: Drive vs Cloud Storage (above), and what happens to existing visits and the sheet's history.
- Where the classifier and data live (Cloud Run + Firestore? keep the sheet?).
- Phone experience: home-screen icon stays signed in.
- Owner tools ("Not a visit", re-check) for both of them, or Matt only?
