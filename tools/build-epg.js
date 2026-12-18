// Builds epg.json for the channel page: for every channel that has a public programme guide,
// the programmes from one hour ago to 30 hours ahead, as [start, stop, title] with times in
// minutes since 1970 (UTC). Needs Node 18 or newer, no packages.
//
//   node tools/build-epg.js out/epg.json
//
// Sources (both are public XMLTV files, refreshed daily by their publishers):
//   - ext.greektv.app : Greek and Cypriot channels, parsed from the broadcasters' own listings
//   - i.mjh.nz        : Samsung TV Plus UK, used only for MovieSphere (the stream we play is that feed)
// EPG_GREEK / EPG_SGB may point to a local .xml or .xml.gz file for testing.
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const GREEK = process.env.EPG_GREEK || 'https://ext.greektv.app/epg/epg.xml.gz';
const SGB = process.env.EPG_SGB || 'https://i.mjh.nz/SamsungTVPlus/gb.xml.gz';

// name on the page -> channel in the source: an id, or { name: text } to find it by its display name
const CHANNELS = {
  gr: {
    'ΣΚΑΪ': 'skai', 'Star': 'star', 'Alpha': 'alpha', 'ANT1': 'ant1', 'Mega': 'mega', 'Open': 'open',
    'ΕΡΤ1': 'ert1', 'ΕΡΤ2 Σπορ': 'ert2', 'ΕΡΤ3': 'ert3', 'ΕΡΤ News': 'ertnews', 'Mega News': 'meganews',
    'ERT Cosmos': 'ertworld', 'Action 24': 'action24', 'One Channel': 'onetv', 'Kontra': 'kontra',
    'Omega': 'omega', 'Sigma': 'sigma'
  },
  sgb: { 'MovieSphere': { name: 'moviesphere' } }
};
const BACK_MIN = 60, AHEAD_MIN = 30 * 60;

async function read(src) {
  let buf;
  if (/^https?:/.test(src)) {
    const r = await fetch(src, { headers: { 'user-agent': 'epg-builder' } });
    if (!r.ok) throw new Error(src + ' answered ' + r.status);
    buf = Buffer.from(await r.arrayBuffer());
  } else {
    buf = fs.readFileSync(src);
  }
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  return buf.toString('utf8');
}

function decode(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

// "20261217223000 +0200" -> minutes since 1970 UTC
function minutes(t) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?\s*([+-])?(\d\d)?(\d\d)?/.exec(t);
  if (!m) return NaN;
  let ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (m[7]) ms -= (m[7] === '-' ? -1 : 1) * ((+m[8] || 0) * 60 + (+m[9] || 0)) * 60000;
  return Math.round(ms / 60000);
}

function title(body) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/.exec(body);
  if (!m) return '';
  return decode(m[1]).replace(/\s+/g, ' ').trim()
    .replace(/^\[[^\]]{1,5}\]\s*/, '')      // age rating such as [K12]
    .slice(0, 90);
}

// source text + { page name: id | {name} } -> { page name: [[start, stop, title], ...] }
function extract(xml, wanted, nowMin) {
  const byId = {};
  for (const name of Object.keys(wanted)) {
    const w = wanted[name];
    if (typeof w === 'string') { byId[w] = name; continue; }
    const re = /<channel id="([^"]+)">\s*<display-name[^>]*>([^<]*)<\/display-name>/g;
    let m;
    while ((m = re.exec(xml))) if (decode(m[2]).toLowerCase().indexOf(w.name) >= 0) { byId[m[1]] = name; break; }
  }
  const out = {};
  const re = /<programme\s([^>]*)>([\s\S]*?)<\/programme>/g;
  let m;
  while ((m = re.exec(xml))) {
    const ch = /channel="([^"]*)"/.exec(m[1]);
    if (!ch || !byId.hasOwnProperty(ch[1])) continue;
    const a = /start="([^"]*)"/.exec(m[1]), b = /stop="([^"]*)"/.exec(m[1]);
    if (!a || !b) continue;
    const start = minutes(a[1]), stop = minutes(b[1]), t = title(m[2]);
    if (!(stop > start) || !t) continue;
    if (stop <= nowMin - BACK_MIN || start >= nowMin + AHEAD_MIN) continue;
    (out[byId[ch[1]]] = out[byId[ch[1]]] || []).push([start, stop, t]);
  }
  for (const name of Object.keys(out)) {
    const list = out[name].sort((x, y) => x[0] - y[0]), clean = [];
    for (const p of list) {
      const last = clean[clean.length - 1];
      if (last && p[0] < last[1]) { if (p[0] === last[0]) continue; last[1] = p[0]; }   // no overlaps
      clean.push(p);
    }
    out[name] = clean;
  }
  return out;
}

(async () => {
  const outFile = process.argv[2] || 'epg.json';
  const nowMin = Math.round(Date.now() / 60000);
  const ch = {};
  Object.assign(ch, extract(await read(GREEK), CHANNELS.gr, nowMin));
  try { Object.assign(ch, extract(await read(SGB), CHANNELS.sgb, nowMin)); }
  catch (e) { console.log('Samsung TV Plus guide skipped: ' + e.message); }

  const names = Object.keys(ch);
  const live = names.filter(n => ch[n].some(p => p[0] <= nowMin && nowMin < p[1]));
  for (const n of names) console.log(n + ': ' + ch[n].length + ' programmes');
  console.log(names.length + ' channels, ' + live.length + ' with a programme on right now');
  // refuse to publish a broken guide: the last good one stays in place
  if (live.length < 10) { console.error('Too few channels have a current programme; not writing.'); process.exit(1); }

  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ t: Math.round(Date.now() / 1000), ch }));
  console.log('wrote ' + outFile + ' (' + fs.statSync(outFile).size + ' bytes)');
})().catch(e => { console.error(e); process.exit(1); });
