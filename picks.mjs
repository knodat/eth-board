// Top Pick record: writes down every Top Pick the moment it shows up, then scores it with Kalshi's own official result.
// Nothing is picked after the fact, and a pick is never removed or changed once it's written. It only reads public prices.
import fs from 'node:fs';
import { market, ticker, side, worth, tStats, tCands, RULE } from './practice.mjs';
const W = 900000, H = 3600000, KEEP = 60, DAYS = 90;
const zero = () => ({ w: 0, l: 0, pw: 0, pl: 0 }); // pw / pl: only the picks Kalshi paid enough on
const blank = now => ({ v: 1, since: now, st: 0, all: zero(), coins: {}, days: {}, open: [], log: [] });
let S = null, busy = false;
const add = (r, ok, paid) => { ok ? r.w++ : r.l++; if (paid) ok ? r.pw++ : r.pl++; };
export function score(S, p, up, day, src) { const ok = (p.d > 0) === up, paid = p.x > 0;
  for (const r of [S.all, S.coins[p.c] || (S.coins[p.c] = zero()), S.days[day] || (S.days[day] = zero())]) add(r, ok, paid);
  S.st = ok ? (S.st > 0 ? S.st+1 : 1) : (S.st < 0 ? S.st-1 : -1);
  S.log.unshift({ c: p.c, t: p.t, d: p.d, p: p.p, k: p.k, x: p.x, s: p.s, ok: ok ? 1 : 0, src }); S.log.sort((a, b) => b.t-a.t); S.log = S.log.slice(0, KEEP);
  for (const k of Object.keys(S.days).sort().slice(0, -DAYS)) delete S.days[k]; }
/* views are the same ones practice mode gets. ours(coin, t) is our own up/down for a finished round, used only if Kalshi never answers.
   Returns true when something changed. */
export async function picks(dir, ws, left, views, rounds, cals, dkey, ours, now = Date.now()) { if (busy) return false; busy = true; const f = `${dir}/picks.json`; let ch = false;
  try { if (!S) { if (fs.existsSync(f)) S = JSON.parse(fs.readFileSync(f, 'utf8')); else { S = blank(now); ch = true; } }
    /* new picks: one per coin per round, written down the first time it shows */
    if (left >= 1.5) { const st = tStats(rounds, cals); for (const v of views) { if (S.open.some(o => o.c === v.c && o.t === ws) || S.log.some(o => o.c === v.c && o.t === ws)) continue;
      const t = tCands(v, st); if (!t) continue; const h = v.ch(t.d); if (h < RULE) continue;
      S.open.push({ c: v.c, t: ws, d: t.d, p: +Math.min(t.r, h).toFixed(3), r: t.r, k: t.l, x: 0, s: 0, at: now }); ch = true; console.log(`Top Pick: ${v.c} ${t.d > 0 ? 'UP' : 'DOWN'} ${Math.round(Math.min(t.r, h)*100)}%`); } }
    await Promise.all(S.open.slice().map(async o => { if (now < (o.nx||0)) return;
      if (o.t === ws) { /* did Kalshi pay enough at any point while the pick was up? */
        if (o.x || left < 1.5) return; const v = views.find(q => q.c === o.c), h = v ? v.ch(o.d) : 0; if (h < RULE) return; o.nx = now+15000;
        let m = null; try { m = await market(ticker(o.c, o.t)); } catch (e) {} const a = m && side(m, o.d).ask; if (a && !o.s) { o.s = 1; ch = true; } if (a && worth(a, Math.min(o.r, h))) { o.x = +(1/a).toFixed(2); ch = true; } return; }
      const age = now-o.t-W; if (age < 60000) return; o.nx = now+30000;
      let m = null; try { m = await market(ticker(o.c, o.t)); } catch (e) {}
      let up = m && (m.result === 'yes' || m.result === 'no') ? m.result === 'yes' : null, src = 'k';
      if (up == null && age > 6*H) { up = ours(o.c, o.t); src = 'us'; if (up == null && age < 48*H) return; }
      if (up == null && age <= 6*H) return;
      S.open = S.open.filter(q => q !== o); if (up != null) score(S, o, up, dkey(o.t), src); ch = true; }));
    return ch;
  } finally { if (ch) fs.writeFileSync(f, JSON.stringify(S)); busy = false; } }
/* for the drop alert: this round's picks, and the finished ones */
export const live = ws => S ? S.open.filter(o => o.t === ws) : [], done = () => S ? S.log : [];
export const _reset = () => { S = null; };
