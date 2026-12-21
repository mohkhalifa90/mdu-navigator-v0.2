// MDU Navigator – relay (Cloudflare Worker)
//  1. /?url=<KronoX link>  -> forwards a KronoX iCal schedule (browsers block reading it directly)
//  2. /bus                 -> reads the MDU bus page on mdu.se and returns its timetables as JSON,
//                             so the app follows changes (reduced timetables, holidays) without a new version.
// Only these two things are allowed – nothing else is forwarded.

const ALLOWED_HOST = 'webbschema.mdu.se';
const ALLOWED_PATH = '/setup/jsp/SchemaICAL.ics';
const ALLOWED_ORIGINS = [
  'https://mohkhalifa90.github.io',
  'http://localhost:8765',
  'http://localhost:8799',
];
const BUS_PAGE = 'https://www.mdu.se/student/under-studietiden/campus-och-lokaler/mdu-bussen'; // Swedish page: its layout was checked against the real HTML

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });

    const reqUrl = new URL(request.url);

    // ---------- MDU bus timetable ----------
    if (reqUrl.pathname.replace(/\/+$/, '') === '/bus') {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
        status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=600' },
      });
      let html;
      try {
        const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 10000); // never hang: give up after 10 s
        const r = await fetch(BUS_PAGE, {
          signal: ac.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MDU-Navigator/1.0)', 'Accept': 'text/html', 'Accept-Language': 'sv' },
          cf: { cacheTtl: 20 * 60, cacheEverything: true }, // read mdu.se at most every 20 minutes
        });
        if (!r.ok) { clearTimeout(timer); return json({ ok: false, error: 'mdu.se ' + r.status }, 502); }
        html = await r.text(); clearTimeout(timer);
      } catch (e) { return json({ ok: false, error: e && e.name === 'AbortError' ? 'mdu.se did not answer in 10 s' : 'fetch failed: ' + (e && e.message) }, 502); }
      const data = parseBusPage(html, new Date());
      return json(data, data.ok ? 200 : 502);
    }

    // ---------- KronoX schedule relay ----------
    const target = reqUrl.searchParams.get('url');
    let u;
    try { u = new URL(target); } catch { return new Response('Missing or bad url', { status: 400, headers: cors }); }
    if (u.protocol !== 'https:' || u.hostname !== ALLOWED_HOST || u.pathname !== ALLOWED_PATH) {
      return new Response('Only KronoX schedule links are allowed', { status: 403, headers: cors });
    }

    const r = await fetch(u.toString(), {
      headers: { 'User-Agent': 'MDU-Navigator-relay' },
      cf: { cacheTtl: 600, cacheEverything: true }, // cache each schedule 10 min
    });
    if (!r.ok) return new Response('KronoX error ' + r.status, { status: 502, headers: cors });
    const text = await r.text();
    if (!text.includes('BEGIN:VCALENDAR')) return new Response('Not a calendar', { status: 502, headers: cors });

    return new Response(text, {
      headers: { ...cors, 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'public, max-age=600' },
    });
  },
};

/* ================= bus page parser =================
   The page has sections with a heading, then one table per direction:
     | Campus Västerås huvudentré | Campus Eskilstuna (Rademachergatan) |
     | 06:00                      | 06:40                               |
   A section whose headings name dates (e.g. "Reduced timetable 28–30 December") is a special timetable
   for those days; a section called "Regular schedule" is the normal one. Anything we cannot read with
   confidence is left out, and if the regular timetable cannot be read at all we answer ok:false so the
   app keeps its built-in timetable. */
const MONTHS = {
  january: 1, jan: 1, januari: 1, february: 2, feb: 2, februari: 2, march: 3, mar: 3, mars: 3, april: 4, apr: 4,
  may: 5, maj: 5, june: 6, jun: 6, juni: 6, july: 7, jul: 7, juli: 7, august: 8, aug: 8, augusti: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, okt: 10, oktober: 10, november: 11, nov: 11,
  december: 12, dec: 12,
};
const MON = '(' + Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|') + ')\\.?';
const DASH = '\\s*(?:–|—|-|till|to)\\s*';

function decode(s) {
  return s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&ndash;|&#8211;/g, '–').replace(/&mdash;|&#8212;/g, '—')
    .replace(/&amp;/g, '&').replace(/&aring;/g, 'å').replace(/&auml;/g, 'ä').replace(/&ouml;/g, 'ö')
    .replace(/&Aring;/g, 'Å').replace(/&Auml;/g, 'Ä').replace(/&Ouml;/g, 'Ö')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/\s+/g, ' ').trim();
}
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
// a date without a year: the nearest one that is not long past (timetables are about the coming months)
function pickYear(m, d, now) {
  const t0 = now.getTime();
  let best = null;
  for (const y of [now.getUTCFullYear() - 1, now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
    const t = Date.UTC(y, m - 1, d);
    const diff = (t - t0) / 864e5;
    if (diff < -60 || diff > 320) continue;
    if (best === null || Math.abs(diff) < Math.abs(best.diff)) best = { y, diff };
  }
  return best ? best.y : now.getUTCFullYear();
}
function expand(y, m1, d1, m2, d2) {
  const out = [];
  let t = Date.UTC(y, m1 - 1, d1);
  let y2 = y; if (m2 < m1) y2 = y + 1; // e.g. 30 December – 2 January
  const end = Date.UTC(y2, m2 - 1, d2);
  for (let i = 0; t <= end && i < 120; i++, t += 864e5) { const D = new Date(t); out.push(iso(D.getUTCFullYear(), D.getUTCMonth() + 1, D.getUTCDate())); }
  return out;
}
function parseDates(text, now) {
  let s = ' ' + text.toLowerCase() + ' ';
  const out = new Set();
  const take = (re, fn) => { s = s.replace(re, (...a) => { fn(a); return ' '; }); };
  // 30 December – 2 January
  take(new RegExp('(\\d{1,2})\\s+' + MON + DASH + '(\\d{1,2})\\s+' + MON, 'g'), a => {
    const m1 = MONTHS[a[2]], m2 = MONTHS[a[4]], y = pickYear(m1, +a[1], now);
    expand(y, m1, +a[1], m2, +a[3]).forEach(x => out.add(x));
  });
  // 28–30 December
  take(new RegExp('(\\d{1,2})' + DASH + '(\\d{1,2})\\s+' + MON, 'g'), a => {
    const m = MONTHS[a[3]], y = pickYear(m, +a[1], now); expand(y, m, +a[1], m, +a[2]).forEach(x => out.add(x));
  });
  // June 3–7
  take(new RegExp(MON + '\\s+(\\d{1,2})' + DASH + '(\\d{1,2})', 'g'), a => {
    const m = MONTHS[a[1]], y = pickYear(m, +a[2], now); expand(y, m, +a[2], m, +a[3]).forEach(x => out.add(x));
  });
  // 28 December  /  December 28
  take(new RegExp('(\\d{1,2})\\s+' + MON + '(?![a-zåäö])', 'g'), a => { const m = MONTHS[a[2]]; out.add(iso(pickYear(m, +a[1], now), m, +a[1])); });
  take(new RegExp(MON + '\\s+(\\d{1,2})(?!\\d)', 'g'), a => { const m = MONTHS[a[1]]; out.add(iso(pickYear(m, +a[2], now), m, +a[2])); });
  return [...out].sort();
}
const TIME = /(\d{1,2})[.:](\d{2})/;
function readTable(tableHtml) {
  const rows = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(r =>
    [...r[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(c => decode(c[1])));
  if (!rows.length) return null;
  const head = rows[0].join(' | ');
  let from = null;
  const first = (rows[0][0] || '').toLowerCase();
  if (!TIME.test(first)) { if (/västerås|vasteras/.test(first)) from = 'vas'; else if (/eskilstuna/.test(first)) from = 'esk'; }
  const times = [], mins = [];
  for (const r of rows) {
    const a = (r[0] || '').match(TIME), b = (r[1] || '').match(TIME);
    if (!a) continue;
    const h = +a[1], m = +a[2];
    if (h > 23 || m > 59) continue;
    times.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    if (b) { let d = (+b[1] * 60 + +b[2]) - (h * 60 + m); if (d < 0) d += 1440; if (d > 10 && d < 120) mins.push(d); }
  }
  return { from, head, times, mins };
}
function parseBusPage(html, now) {
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ');
  // headings, tables and paragraphs in page order. Fold-out sections ("accordions") have their title in a
  // <button> or <summary> instead of a heading, so those count as headings too.
  const tokens = [...body.matchAll(/<(h[1-6]|summary|button)\b[^>]*>([\s\S]*?)<\/\1>|(<table\b[\s\S]*?<\/table>)|<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .filter(t => !t[1] || /^h/i.test(t[1]) || decode(t[2]).length > 3);
  const lvl = tag => /^h/i.test(tag) ? +tag[1] : 3;
  const levels = tokens.filter(t => t[1] && /^h[2-6]$/i.test(t[1])).map(t => lvl(t[1]));
  const top = levels.length ? Math.min(...levels) : 2;
  const stack = []; let paras = [];
  const tables = [];
  for (const t of tokens) {
    if (t[1]) {
      const L = lvl(t[1]), text = decode(t[2]);
      if (!text) continue;
      while (stack.length && stack[stack.length - 1].L >= L) stack.pop();
      stack.push({ L, text });
      if (L <= top) paras = [];
    } else if (t[3]) {
      const tb = readTable(t[3]);
      if (!tb || tb.times.length < 2) continue;
      const heads = stack.map(x => x.text).join(' · ');
      if (!tb.from) { // direction from the heading ("Departure Västerås")
        const last = (stack[stack.length - 1] || { text: '' }).text.toLowerCase();
        if (/västerås|vasteras/.test(last) && !/eskilstuna/.test(last)) tb.from = 'vas';
        else if (/eskilstuna/.test(last) && !/västerås|vasteras/.test(last)) tb.from = 'esk';
      }
      if (!tb.from) continue;
      const regular = /regular|ordinary|ordinarie|normal/i.test(heads);
      let dates = parseDates(heads, now);
      if (!dates.length && !regular) dates = parseDates(paras.join(' '), now);
      // title shown in the app: the heading that names the dates (e.g. "Reduced timetable 28–30 December")
      const section = (stack.find(x => parseDates(x.text, now).length) || stack.find(x => x.L === top) || stack[0] || { text: '' }).text;
      tables.push({ ...tb, regular, dates, section });
    } else if (t[4]) {
      const p = decode(t[4]); if (p) paras.push(p);
    }
  }
  const ok = l => l.length >= 4 && l.every((x, i) => i === 0 || x > l[i - 1]);
  const regular = {};
  for (const dir of ['vas', 'esk']) {
    // the regular timetable is the undated one with the most departures (reduced ones always have fewer);
    // a table labelled "regular/ordinarie" wins a tie
    const cand = tables.filter(t => t.from === dir && !t.dates.length && ok(t.times))
      .sort((a, b) => (b.times.length - a.times.length) || (Number(b.regular) - Number(a.regular)));
    const r = cand[0];
    if (r) regular[dir] = r.times;
  }
  if (!regular.vas || !regular.esk) return { ok: false, error: 'regular timetable not found', tables: tables.length };
  const special = [];
  for (const t of tables.filter(t => t.dates.length && t.times.length)) {
    let s = special.find(x => x.dates.join() === t.dates.join());
    if (!s) { s = { title: t.section, dates: t.dates }; special.push(s); }
    if (!s[t.from]) s[t.from] = t.times;
  }
  // "regular timetable until 23 December" … "regular timetable from 2027-01-04": no buses in between (except special days)
  const text = decode(body);
  let gap = null;
  const until = text.match(new RegExp('(?:regular|ordinarie)[^.]{0,80}?(?:until|up to and including|till och med|t\\.o\\.m\\.?|till)\\s+(\\d{1,2}\\s+' + MON + '|' + MON + '\\s+\\d{1,2}|\\d{4}-\\d{2}-\\d{2})', 'i'));
  const from = text.match(/(?:regular|ordinarie)[^.]{0,80}?(?:from|fr\.?o\.?m\.?|från)\s+(\d{4}-\d{2}-\d{2})/i);
  if (until && from) {
    const u = /\d{4}-/.test(until[1]) ? until[1] : parseDates(until[1], now)[0];
    if (u && u < from[1]) gap = { after: u, before: from[1] };
  }
  const all = tables.flatMap(t => t.mins).sort((a, b) => a - b);
  const min = all.length ? all[all.length >> 1] : 40;
  return { ok: true, source: BUS_PAGE, fetched: now.toISOString(), min, regular, special, gap };
}

