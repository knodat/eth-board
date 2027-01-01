// 2x Sniper: a checklist for calls that pay 2x or better. Every check has to pass. Checked once a minute, right after the minute turns,
// which is how it was tested on 38 days of real Kalshi prices (Nov 24 to Jan 1: 55 of 80 right, 45% needed to break even).
// It only reads public prices and cannot place a bet. A call is written down when it fires and is never removed or changed.
import fs from 'node:fs';
import { market, ticker, fee } from './practice.mjs';
import { send, topic, link } from './dips.mjs';
export const R = { lo: .30, hi: .50, left: 5, edge: .03, none: .25, push: .5, move: .20, group: .40, btc: -.02, fav: .70 };
/* each coin's normal one-minute move, the middle value over the 38 days studied */
export const NORM = { BTC: 0.0006804, ETH: 0.0007338, SOL: 0.0007759, XRP: 0.0006921 };
const W = 900000, H = 3600000, zero = () => ({ w: 0, l: 0, pl: 0 }); // pl: profit per $1 contract held to the end, fees included
const blank = now => ({ v: 1, since: now, hi: 0, sent: 0, st: 0, all: zero(), coins: {}, days: {}, quiet: { push: zero(), pull: zero(), lite: zero(), eight: zero() }, open: [], log: [], mem: null, now: null });
const erf = x => { const s = Math.sign(x); x = Math.abs(x); const t = 1/(1+0.3275911*x); return s*(1-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*Math.exp(-x*x)); };
const Phi = z => .5*(1+erf(z/Math.SQRT2)), rms = a => Math.sqrt(a.reduce((s, x) => s+x*x, 0)/Math.max(1, a.length));
const rets = a => a.slice(1).map((x, i) => Math.log(x/a[i]));
/* our own chance of UP. v: { P, P1, tgt, pre: closes before the round, cl: closes up to now } K: Kalshi's target */
export function fairUp(v, K, left) { const s0 = Math.max(1e-5, rms(rets(v.pre).slice(-50))), s1 = Math.max(1e-5, Math.sqrt(.5*rms(rets(v.cl).slice(-30))**2+.5*s0*s0));
  let bas = v.tgt > 0 ? Math.log(K/v.tgt) : 0; if (Math.abs(bas) > .004) bas = 0; return { up: Phi((Math.log(v.P/K)+bas)/(s1*Math.sqrt(Math.max(.33, left-.67)))), push: Math.log(v.P/v.P1)/s0, s0 }; }
/* mids: { ETH: [UP price at minute 1, 2, ...] }. Returns the checks for one coin and one side. */
export function checks(c, d, k, q, mids, f, left) { const g = p => d > 0 ? p : 1-p, at = (o, i) => { const x = (mids[o] || [])[i]; return x == null ? null : g(x); }, oth = Object.keys(mids).filter(o => o !== c);
  const ask = d > 0 ? q.ask : +(1-q.bid).toFixed(4), own = at(c, k), was = at(c, Math.max(0, k-3)), ot = oth.map(o => at(o, k)), full = oth.length === 3 && ot.every(x => x != null), grp = full ? ot.reduce((a, b) => a+b, 0)/3 : null;
  const b0 = at('BTC', k), b1 = k ? at('BTC', k-1) : b0, fr = f ? g(f.up) : null, ps = f ? f.push*d : null, hi = Math.max(0, ...(mids[c] || []).slice(0, k+1).filter(x => x != null).map(g));
  const P = x => Math.round(x*100), sg = x => (x > 0 ? '+' : x < 0 ? '−' : '')+Math.abs(x), e = 1e-9;
  return { ask, hi, grp, ck: [
    ['Pays 2x or better', ask >= R.lo-e && ask <= R.hi+e, ask > 0 && ask < 1 ? `${(Math.floor(100/ask+1e-6)/100).toFixed(2)}x${ask < R.lo ? ', too long a shot' : ''}` : 'no price'],
    ['Enough time left', left >= R.left, `${left} min left${left < R.left ? ', needs 5' : ''}`],
    ['Your odds beat Kalshi’s price', fr != null && fr-ask >= R.edge-e, fr == null ? 'waiting' : `yours ${P(fr)}%, Kalshi ${P(ask)}%`],
    ['Coin is pushing this way', ps != null && ps >= R.push, ps == null ? 'waiting' : ps >= R.push ? 'strong last minute' : ps > 0 ? 'weak last minute' : 'going the other way'],
    ['Big move on Kalshi', own != null && was != null && own-was >= R.move-e, own == null || was == null ? 'waiting' : `${sg(P(own-was))} of +20 in 3 min`],
    ['Other coins aren’t against it', grp != null && grp >= R.group-e, grp == null ? 'waiting' : `group ${P(grp)}%, needs 40%`],
    ['No coin is strongly against it', full && Math.min(...ot) >= R.none-e, !full ? 'waiting' : `lowest ${P(Math.min(...ot))}%, needs 25%`],
    ['Moving more than usual', f != null && f.s0 >= NORM[c], f == null ? 'waiting' : `${(Math.floor(f.s0/NORM[c]*100)/100).toFixed(2)}x normal`],
    ['BTC isn’t falling away', b0 != null && b1 != null && b0-b1 >= R.btc-e, b0 == null || b1 == null ? 'waiting' : `${sg(P(b0-b1))} last minute`]] }; }
const med = m => { const b = +m.yes_bid_dollars, a = +m.yes_ask_dollars; return a > 0 && a <= 1 && b >= 0 && a > b ? { bid: b, ask: a, mid: (a+b)/2, K: +m.floor_strike || 0 } : null; };
const add = (r, ok, a) => { ok ? r.w++ : r.l++; r.pl = +(r.pl+(ok ? 1 : 0)-a-fee(a)).toFixed(4); };
let S = null, busy = false, hiAt = 0;
/* get: for tests. views: [{ c, P, P1, tgt, pre, cl }] */
export async function shot(dir, ws, views, dkey, now = Date.now(), get = market) { if (busy) return false; busy = true; const f = `${dir}/shot.json`; let ch = false;
  try { if (!S) { if (fs.existsSync(f)) S = JSON.parse(fs.readFileSync(f, 'utf8')); else { S = blank(now); ch = true; } }
    if (topic() && !S.hi && now >= hiAt) { hiAt = now+60000; if (await send('2x Sniper is on', 'You will get one when a call passes every check and pays 2x or better. These replace the 65% drop alerts.')) { S.hi = 1; ch = true; } }
    const m = Math.floor((now-ws)/60000), late = (now-ws)%60000;
    if (!S.mem || S.mem.t !== ws) S.mem = { t: ws, m: 0, mids: { ETH: [], BTC: [], XRP: [], SOL: [] } };
    if (m >= 1 && m <= 13 && S.mem.m < m && late < 30000) { S.mem.m = m; ch = true; const k = m-1, left = 15-m, q = {};
      await Promise.all(Object.keys(S.mem.mids).map(async c => { try { q[c] = med(await get(ticker(c, ws))); } catch (e) { q[c] = null; } S.mem.mids[c][k] = q[c] ? +q[c].mid.toFixed(4) : null; }));
      const M = S.mem.mids, rows = {};
      for (const c in M) { const v = views.find(x => x.c === c); if (!q[c]) { rows[c] = null; continue; } const fr = v && v.P > 0 && v.P1 > 0 && v.pre.length > 30 && q[c].K ? fairUp(v, q[c].K, left) : null;
        const both = [1, -1].map(d => ({ d, ...checks(c, d, k, q[c], M, fr, left) })), n = x => x.ck.filter(y => y[1]).length, b = both.sort((x, y) => n(y)-n(x) || y.ck[0][1]-x.ck[0][1])[0];
        rows[c] = { d: b.d, n: n(b), a: b.ask, ck: b.ck.map(x => [x[0], x[1] ? 1 : 0, x[2]]) };
        if (n(b) === b.ck.length && !S.open.some(o => o.c === c && o.t === ws && !o.q)) { const o = { c, t: ws, d: b.d, a: b.ask, k: b.ck.length, g: +b.grp.toFixed(2), s: b.hi >= R.fav ? 1 : 0, at: now }; S.open.push(o); console.log(`2x SNIPER ${c} ${b.d > 0 ? 'UP' : 'DOWN'} ${(1/b.ask).toFixed(2)}x`);
          const T = S.all, w = T.w+T.l >= 20 ? `Live record ${T.w}-${T.l}.` : 'Won 69% in testing, so expect less live.';
          if (topic()) for (let i = 0; i < 2; i++) if (await send(`🎯 ${c} ${b.d > 0 ? 'UP' : 'DOWN'} pays ${(Math.floor(100/b.ask+1e-6)/100).toFixed(2)}x`, `All 9 checks passed${o.s ? ', plus it’s a dropped favorite' : ''}. ${left} min left. Only at 2x or better. ${w}`, link(c, ws))) { o.p = 1; S.sent++; break; } }
        /* other setups, logged only. They never alert. */
        for (const x of both) { const g = p => x.d > 0 ? p : 1-p, oth = Object.keys(M).filter(z => z !== c), A = (z, i) => M[z][i] == null ? null : g(M[z][i]), i3 = Math.max(0, k-3); if (x.ask < R.lo || x.ask > R.hi || left < 2) continue;
          const all = oth.every(z => A(z, k) != null && A(z, i3) != null), put = y => { if (!S.open.some(o => o.c === c && o.t === ws && o.q === y && o.d === x.d)) S.open.push({ c, t: ws, d: x.d, a: x.ask, q: y, at: now }); };
          if (fr && (x.d > 0 ? fr.up : 1-fr.up)-x.ask >= .02-1e-9 && x.ck.every((y, i) => y[1] || i === 1 || i === 2 || y[0].startsWith('No coin') || y[0].startsWith('Moving')) && !S.open.some(o => o.c === c && o.t === ws && !o.q)) put('lite');
          if (x.ck.every(y => y[1] || y[0].startsWith('Moving')) && !S.open.some(o => o.c === c && o.t === ws && o.q === 'eight')) put('eight');
          if (fr && fr.push*x.d >= 1 && left >= 5 && left <= 7 && oth.some(z => A(z, k) >= .5 && A(z, k-2) != null && A(z, k-2) < .5)) put('push');
          if (all && k && A(c, k) != null && A(c, k-1) != null && A(c, k)-A(c, k-1) <= -.05 && oth.reduce((s, z) => s+A(z, k)-A(z, i3), 0)/3 >= .1 && x.grp <= .5) put('pull'); } }
      S.now = { t: ws, m, at: now, rows, mid: Object.fromEntries(Object.keys(M).map(c => [c, M[c][k]])) }; }
    await Promise.all(S.open.filter(o => now-o.t-W > 60000 && now >= (o.nx || 0)).map(async o => { o.nx = now+30000; let r = null; try { r = (await get(ticker(o.c, o.t))).result; } catch (e) {}
      if (r !== 'yes' && r !== 'no') { if (now-o.t > 48*H) { S.open = S.open.filter(x => x !== o); ch = true; } return; }
      const ok = (r === 'yes') === (o.d > 0); S.open = S.open.filter(x => x !== o); ch = true; if (o.q) return add(S.quiet[o.q] || (S.quiet[o.q] = zero()), ok, o.a);
      const k = dkey(o.t); for (const z of [S.all, S.coins[o.c] || (S.coins[o.c] = zero()), S.days[k] || (S.days[k] = zero())]) add(z, ok, o.a); S.st = ok ? (S.st > 0 ? S.st+1 : 1) : (S.st < 0 ? S.st-1 : -1);
      S.log.unshift({ c: o.c, t: o.t, d: o.d, a: o.a, s: o.s, ok: ok ? 1 : 0 }); S.log.sort((a, b) => b.t-a.t); S.log = S.log.slice(0, 40); for (const z of Object.keys(S.days).sort().slice(0, -90)) delete S.days[z]; }));
    return ch;
  } finally { if (ch) fs.writeFileSync(f, JSON.stringify(S)); busy = false; } }
export const _reset = () => { S = null; busy = false; hiAt = 0; }, _state = () => S;
