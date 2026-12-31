// Drop alert: sends one phone notification when Kalshi's price on a live Top Pick falls to 65% or lower
// while our own chance for that pick is still 80%+. It also logs how picks end after dropping to 70, 65, 60, 50 and 40%.
// It only reads public prices and cannot place a bet. The phone channel name is a GitHub secret (NTFY_TOPIC): this repo is public.
import fs from 'node:fs';
import { market, ticker, side, fee, RULE } from './practice.mjs';
export const DROP = .65, LEVELS = [70, 65, 60, 50, 40];
const DAY = 86400000, SEND = process.env.NTFY_HOST || 'https://ntfy.sh';
const zero = () => ({ w: 0, l: 0, pl: 0 }); // pl: profit per $1 contract, bought at the price seen, fees included
const blank = now => ({ v: 1, since: now, on: 0, hi: 0, sent: 0, days: {}, lv: Object.fromEntries(LEVELS.map(k => [k, { all: zero(), ok: zero() }])), open: {}, log: [] });
let S = null, busy = false, dirty = false, hiAt = 0;
const load = (f, now) => { if (S) return; if (fs.existsSync(f)) S = JSON.parse(fs.readFileSync(f, 'utf8')); else { S = blank(now); dirty = true; }
  for (const k of LEVELS) if (!S.lv[k]) { S.lv[k] = { all: zero(), ok: zero() }; dirty = true; } };
/* the same link the boards use: straight to this coin's live round */
export const link = (c, t) => { const k = c.toLowerCase(); return `https://kalshi.com/markets/kx${k}15m/${k}-15-min/${ticker(c, t).toLowerCase().replace(/-\d+$/, '')}`; };
const topic = () => { const t = (process.env.NTFY_TOPIC || '').trim(); return /^[A-Za-z0-9_-]{6,64}$/.test(t) ? t : ''; };
async function send(title, message, click) { const c = new AbortController(), k = setTimeout(() => c.abort(), 6000);
  try { const r = await fetch(SEND, { method: 'POST', signal: c.signal, body: JSON.stringify({ topic: topic(), title, message, priority: 5, tags: ['rotating_light'], ...(click ? { click } : {}) }) });
    if (!r.ok) throw new Error('ntfy ' + r.status); return true; } catch (e) { console.log('Phone alert failed:', e.message); return false; } finally { clearTimeout(k); } }
/* live: this round's Top Picks from picks.mjs. done: finished ones, with ok = 1 or 0 */
export async function dips(dir, ws, left, views, live, done, dkey, now = Date.now()) { if (busy) return false; busy = true; const f = `${dir}/dips.json`;
  try { load(f, now); const on = topic() ? 1 : 0; if (S.on !== on) { S.on = on; dirty = true; }
    if (on && !S.hi && now >= hiAt) { hiAt = now+60000; if (await send('Drop alerts are on', `You will get one when a Top Pick falls to ${Math.round(DROP*100)}% or lower on Kalshi while your board still has it at 80%+.`)) { S.hi = 1; dirty = true; } }
    if (left >= 1.5) await Promise.all(live.map(async o => { const v = views.find(q => q.c === o.c); if (!v) return;
      let m = null; try { m = await market(ticker(o.c, o.t)); } catch (e) {} const a = m && side(m, o.d).ask; if (!a) return;
      const h = v.ch(o.d), key = o.c+o.t, still = h >= RULE; let p = S.open[key];
      for (const L of LEVELS) if (a <= L/100+1e-9) { p = p || (S.open[key] = { c: o.c, t: o.t, d: o.d, hit: {} }); const x = p.hit[L] || (p.hit[L] = {});
        if (!x.all) { x.all = a; dirty = true; } if (still && !x.ok) { x.ok = a; dirty = true; } }
      if (p && !p.at && on && still && a <= DROP+1e-9) { const mins = Math.floor(left), secs = String(Math.floor(left*60)%60).padStart(2, '0');
        p.at = now; // claimed first, so one pick can never send twice
        if (await send(`${o.c} ${o.d > 0 ? 'UP' : 'DOWN'} dropped to ${Math.round(a*100)}%`, `Pays ${(1/a).toFixed(2)}x. Your board still has it at ${Math.round(Math.min(o.r, h)*100)}%. ${mins}:${secs} left. Not a sure thing.`, link(o.c, o.t))) {
          const k = dkey(now); S.sent++; S.days[k] = (S.days[k] || 0)+1; for (const z of Object.keys(S.days).sort().slice(0, -90)) delete S.days[z]; p.a = a; } else if ((p.n = (p.n || 0)+1) < 3) p.at = 0;
        dirty = true; } }));
    for (const [k, p] of Object.entries(S.open)) { const r = done.find(x => x.c === p.c && x.t === p.t);
      if (!r) { if (now-p.t > 3*DAY) { delete S.open[k]; dirty = true; } continue; }
      for (const L in p.hit) for (const g of ['all', 'ok']) { const a = p.hit[L][g]; if (!a) continue; const z = S.lv[L][g]; r.ok ? z.w++ : z.l++; z.pl = +(z.pl+(r.ok ? 1 : 0)-a-fee(a)).toFixed(4); }
      if (p.a) { S.log.unshift({ c: p.c, t: p.t, d: p.d, a: p.a, ok: r.ok }); S.log = S.log.slice(0, 30); }
      delete S.open[k]; dirty = true; }
    return dirty;
  } finally { if (dirty) { fs.writeFileSync(f, JSON.stringify(S)); dirty = false; } busy = false; } }
export const _reset = () => { S = null; busy = dirty = false; hiAt = 0; };
