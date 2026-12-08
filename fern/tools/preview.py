#!/usr/bin/env python3
"""Builds local preview pages of public/fern/index.html (the explore.photo/fern page) with fake data, for design work.

    python3 fern/tools/preview.py -> fern/preview/empty.html, preview/busy.html, preview/tv.html

window.FERN_TEST hands the page sample sightings and drawn placeholder photos, so it can be
opened straight from disk without Apps Script or Drive.
"""
import json, os, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # fern/
SRC = open(os.path.join(ROOT, '..', 'public', 'fern', 'index.html')).read()  # the page itself
OUT = os.path.join(ROOT, 'preview')

def ts(h, m, days_ago=0):
    return {'h': h, 'm': m, 'd': days_ago}

CAMS = [('Driveway', '#7d8f6a', 3 * 60), ('Front door', '#8a7a62', 49), ('Back yard', '#5f8a55', 34)]
BUSY = [
    ('White-tailed deer', 'Deer', 'animal', 'Back yard', 2, 'Two deer nibble the grass at the edge of the woods.', ts(14, 2)),
    ('White pickup truck', 'Vehicles', 'visitor', 'Driveway', 1, 'A white pickup truck pulls into the driveway.', ts(12, 16)),
    ('Wild turkey', 'Turkey', 'animal', 'Back yard', 5, 'Five turkeys march across the lawn in a line.', ts(10, 41)),
    ('Gray squirrel', 'Squirrel', 'animal', 'Front door', 1, 'A squirrel hops along the porch railing.', ts(8, 5)),
    ('Red fox', 'Fox', 'animal', 'Back yard', 1, 'A red fox trots past the woodpile.', ts(6, 12, 1)),
    ('Person walking', 'People', 'visitor', 'Front door', 1, 'Someone walks up to the front door.', ts(16, 40, 1)),
    ('White-tailed deer', 'Deer', 'animal', 'Driveway', 1, 'A deer crosses the driveway.', ts(19, 3, 1)),
    ('Northern cardinal', 'Bird', 'animal', 'Back yard', 1, 'A bright red cardinal lands on the deck.', ts(7, 30, 2)),
    ('Wild turkey', 'Turkey', 'animal', 'Back yard', 3, 'Three turkeys peck at the grass.', ts(9, 10, 4)),
    ('White-tailed deer', 'Deer', 'animal', 'Back yard', 1, 'A deer looks right at the camera.', ts(17, 45, 5)),
    ('Delivery van', 'Vehicles', 'visitor', 'Driveway', 1, 'A delivery van stops in the driveway.', ts(11, 20, 6)),
    ('White-tailed deer', 'Deer', 'animal', 'Back yard', 2, 'Two deer walk by in the snow.', ts(6, 50, 9)),
    ('Raccoon', 'Raccoon', 'animal', 'Front door', 1, 'A raccoon sniffs around the porch.', ts(23, 15, 12)),
    ('Wild turkey', 'Turkey', 'animal', 'Back yard', 6, 'Six turkeys cross the yard.', ts(8, 0, 15)),
]

STUB = r"""
<script>
(function(){
  const scen = __SCEN__;
  const q = new URLSearchParams(location.search); // ?code=71&day=0&temp=28 to try other weather
  const now = new Date();
  const iso = t => { const d = new Date(now); d.setDate(d.getDate() - t.d); d.setHours(t.h, t.m, 0, 0);
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes())+':00'; };
  const pic = (label, color) => 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="${color}"/>` +
    `<path d="M0 620 Q400 540 800 600 T1600 580 V900 H0Z" fill="#00000022"/>` +
    `<text x="60" y="110" font-family="sans-serif" font-size="64" fill="#fff" opacity=".85">${label}</text>` +
    `<text x="1540" y="70" text-anchor="end" font-family="monospace" font-size="44" fill="#fff">2026-12-06 14:26</text></svg>`);
  const photos = {};
  const cameras = scen.cams.map(([name, color, ago], i) => {
    const t = new Date(now - ago * 60000); photos['cam'+i] = pic(name, color);
    if (i === 2) photos['cam'+i] = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#808080"/><rect width="1600" height="60" fill="#334"/></svg>');
    const p = n => String(n).padStart(2, '0');
    return { name, photo: 'cam'+i, frames: Array.from({length: 8}, (_, k) => (photos['cam'+i+'f'+k] = pic(name+' '+(k+1), color), 'cam'+i+'f'+k)),
      takenAt: t.getFullYear()+'-'+p(t.getMonth()+1)+'-'+p(t.getDate())+'T'+p(t.getHours())+':'+p(t.getMinutes())+':00' , check: i === 0 ? { outcome: 'dud', seen: 'Rain streaks near the lens and a porch light; no animal, person or vehicle.', where: '' } : undefined };
  });
  const colors = { Deer:'#8b6b3e', Turkey:'#6b5a3a', Squirrel:'#7b7b70', Fox:'#b5632b', Bird:'#a33a2a', Vehicles:'#5d6670', People:'#62707e' };
  const sightings = scen.sightings.map(([animal, group, kind, camera, count, caption, t], i) => {
    photos['s'+i] = pic(animal, colors[group] || '#557');
    return { photo: 's'+i, takenAt: iso(t), camera, animal, group, count, caption, kind,
      frames: Array.from({length: 14}, (_, k) => (photos['s'+i+'f'+k] = pic(animal+' '+(k+1), colors[group] || '#557'), 's'+i+'f'+k)) };
  });
  // an event of several visits, as Code.gs groupEvents_() sends it
  if (sightings[1]) Object.assign(sightings[1], { visits: 7, endAt: iso({ h: 13, m: 48, d: 0 }), ids: ['s1', 'old-link-id'], cameras: ['Driveway', 'Side door'], where: 'top left, at the end of the driveway' });
  // the same day-by-day totals Code.gs summary_() sends, plus made-up camera alert counts
  const days = {}, kinds = {};
  const day = k => days[k] || (days[k] = { a: 0, g: {}, c: {}, ha: {}, hv: {} });
  for (let i = 0; i < 40; i++) { const d = new Date(now); d.setDate(d.getDate() - i); day(iso({ h: 0, m: 0, d: i }).slice(0, 10)).a = 40 + (i * 37) % 90; }
  sightings.forEach(s => { const d = day(s.takenAt.slice(0, 10)); const k = s.kind === 'visitor' ? 'hv' : 'ha', h = +s.takenAt.slice(11, 13);
    d.g[s.group] = (d.g[s.group] || 0) + 1; d.c[s.camera] = (d.c[s.camera] || 0) + 1; d[k][h] = (d[k][h] || 0) + 1; kinds[s.group] = s.kind; });
  const first = iso({ h: 0, m: 0, d: 99 }).slice(0, 10);
  const api = {
    // ?owner=1: the links only the owner's private link gets
    getDashboardData: () => ({ links: q.get('owner') ? [{ label: 'Data sheet', url: 'https://docs.google.com/spreadsheets/', note: 'Every visit.' },
        { label: 'Apps Script project', url: 'https://script.google.com/', note: 'The 5-minute check.' },
        { label: 'Re-check saved visits now', action: 'rereview', note: 'Runs about 4 minutes, then updates this page.' },
        { label: 'Share and refresh now', action: 'publish', note: 'Rebuilds what this page shows.' }] : undefined,
      sightings, cameras, summary: { days, kinds, first },
      weather: { temp: +(q.get('temp') || 38), code: +(q.get('code') || 3), day: q.get('day') !== '0', wind: 6 },
      syncedAt: new Date(now - (+(q.get('late') || 0) || 0.6) * 3600e3).toISOString(), now: new Date(now - 4 * 60e3).toISOString() }),
    getPhoto: (ref) => photos[ref],
    getPhotos: (refs) => refs.map(r => photos[r]),
  };
  window.FERN_TEST = { data: () => api.getDashboardData(), photo: (id) => photos[id],
    visit: (id) => { const s = sightings.find(x => x.photo === id || (x.ids || []).includes(id)); return s ? { sighting: s } : { error: 'This visit is not available any more.' }; } };
})();
</script>
"""

def build(name, mode, sightings):
    html = SRC
    stub = STUB.replace('__SCEN__', json.dumps({'cams': CAMS, 'sightings': sightings}))
    html = html.replace('<script>\n{', stub + '<script>\n{', 1)
    os.makedirs(OUT, exist_ok=True)
    open(os.path.join(OUT, name), 'w').write(html)

build('empty.html', 'home', [])
build('busy.html', 'home', BUSY)
build('tv.html', 'tv', BUSY)  # open as tv.html?mode=tv
print('Wrote', ', '.join(sorted(os.listdir(OUT))))
