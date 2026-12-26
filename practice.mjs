// Practice mode: pretend money only. Takes the best Top Pick each round by the owner's rules and keeps score at Kalshi's real prices.
// It only reads Kalshi's public prices. It has no key and cannot place an order.
import fs from 'node:fs';
const HOST = process.env.KALSHI_HOST || 'https://external-api.kalshi.com', W = 900000;
export const START = 20, RULE = .80, MINN = 30, QUARTER = .25, PAYS = 1.25, GAIN = .20, SURE = .95;
export const fee = p => .07*p*(1-p), up2 = v => Math.ceil(v*100-1e-9)/100, r2 = v => Math.round(v*100)/100;
export function sellAt(p) { const need = (1+GAIN)*(p+fee(p)); for (let q = Math.ceil(p*100); q <= 99; q++) if (q/100-fee(q/100) >= need) return q/100; return null; }
export const worth = (ask, ch) => ask + fee(ask) <= ch && 1/ask >= PAYS-1e-9;
/* Every call that has PROVEN itself counts: its own record must be 80%+ over 30 or more rounds, on all four coins together.
   If two proven calls point opposite ways, the coin is skipped. */
export const tBk=p=>p>=.9?'90':p>=.8?'80':p>=.7?'70':p>=.6?'60':'50',tBn=b=>b==='90'?'90%+':b+'–'+(+b+9)+'%';
export function tCands(c,S){const o=[],add=(d,z,l)=>{if(z&&z[1]>=MINN&&z[0]/z[1]>=RULE)o.push({d,r:z[0]/z[1],w:z[0],n:z[1],l})};
  if(c.e&&c.ep)add(c.e,S.cal[tBk(c.ep)],`8-min call at ${tBn(tBk(c.ep))}`);
  if(c.s)add(c.s,!c.e?S.sn:c.e===c.s?S.both:S.split,!c.e?'Sniper call':c.e===c.s?'Sniper and 8-min agree':'Sniper call');
  if(c.t&&c.tp)add(c.t,S.ten[tBk(c.tp)],`10-min call at ${tBn(tBk(c.tp))}`);
  if(!o.length||o.some(x=>x.d!==o[0].d))return null;return o.sort((a,b)=>b.r-a.r)[0]}
export function tStats(all,cals){const o={both:[0,0],split:[0,0],sn:[0,0],ten:{},cal:{}};
  for(const r of all){if(r.ten&&r.tp){const z=o.ten[tBk(r.tp)]||(o.ten[tBk(r.tp)]=[0,0]);z[0]+=(r.ten>0)===r.up?1:0;z[1]++}if(!r.sn)continue;const e=r.e8||0,ok=(r.sn>0)===r.up?1:0;o.sn[0]+=ok;o.sn[1]++;if(e){const k=e===r.sn?'both':'split';o[k][0]+=ok;o[k][1]++}}
  for(const c of cals)for(const b in c||{}){const z=o.cal[b]||(o.cal[b]=[0,0]);z[0]+=c[b].w;z[1]+=c[b].n}return o}
const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function ticker(c, ws) { const q = {}; for (const x of NY.formatToParts(new Date(ws+W))) q[x.type] = x.value; return `KX${c}15M-${q.year}${q.month.toUpperCase()}${q.day}${q.hour}${q.minute}-${q.minute}`; }
const blank = () => ({ v: 1, since: Date.now(), px: null, seen: 0, low: 0, last: 0, scalp: { bal: START, w: 0, l: 0, st: 0, open: null, log: [] }, hold: { bal: START, w: 0, l: 0, st: 0, open: null, log: [] } });
export async function market(t) { const c = new AbortController(), k = setTimeout(() => c.abort(), 6000); try { const r = await fetch(`${HOST}/trade-api/v2/markets/${t}`, { signal: c.signal, headers: { 'User-Agent': 'sniper-tracker' } }); if (!r.ok) throw new Error(String(r.status)); return (await r.json()).market; } finally { clearTimeout(k); } }
const px = v => +v > 0 && +v < 1 ? +v : null;
export const side = (m, d) => ({ ask: px(d > 0 ? m.yes_ask_dollars : m.no_ask_dollars), bid: px(d > 0 ? m.yes_bid_dollars : m.no_bid_dollars) });
/* spend at most a quarter, fees included */
export function buy(a, k) { const cap = Math.floor(a.bal*QUARTER*100+1e-9)/100, n = Math.floor(cap/(k.ask+fee(k.ask))*100)/100; if (cap < .5 || n <= 0) return false; let cost = r2(up2(n*k.ask)+up2(n*fee(k.ask))), m = n; while (cost > cap && m > .01) { m = r2(m-.01); cost = r2(up2(m*k.ask)+up2(m*fee(k.ask))); }
  a.bal = r2(a.bal-cost); a.open = { c: k.c, t: k.ws, d: k.d, k: k.kind, tk: k.tk, p: k.ask, n: m, cost, at: k.now }; return true; }
export function close(a, back, how) { const o = a.open, pl = r2(back-o.cost); a.bal = r2(a.bal+back); a.open = null; if (pl > 0) { a.w++; a.st = a.st > 0 ? a.st+1 : 1; } else if (pl < 0) { a.l++; a.st = a.st < 0 ? a.st-1 : -1; } a.log.unshift({ c: o.c, t: o.t, d: o.d, x: +(1/o.p).toFixed(2), in: o.cost, pl, how }); a.log = a.log.slice(0, 40); }
let S = null, busy = false, miss = 0, wait = 0;
/* views: [{c, e, ep, s, t, tp, ch(dir)}] for the current round. Returns true when something changed. */
export async function practice(dir, ws, left, views, rounds, cals = []) { if (busy) return false; busy = true; const f = `${dir}/practice.json`, now = Date.now(); let ch = false;
  try { if (!S) { try { S = JSON.parse(fs.readFileSync(f, 'utf8')); if (!S.scalp || !S.hold) S = null; } catch (e) {} if (!S) { S = blank(); ch = true; } }
    const got = {}, get = async t => { if (got[t] !== undefined) return got[t]; try { got[t] = await market(t); miss = 0; if (S.px !== 'ok') { S.px = 'ok'; ch = true; } } catch (e) { got[t] = null; if (++miss >= 3) { wait = now+60000; if (S.px !== 'no') { S.px = 'no'; ch = true; console.log('Practice: Kalshi prices not readable (' + e.message + ')'); } } } return got[t]; };
    if (now < wait) return ch;
    for (const n of ['scalp', 'hold']) { const a = S[n], o = a.open; if (!o) continue;
      if (o.t !== ws) { if (now-(o.chk||0) < 20000) continue; o.chk = now; const m = await get(o.tk); if (m && (m.result === 'yes' || m.result === 'no')) { const won = (m.result === 'yes') === (o.d > 0); close(a, won ? r2(Math.floor(o.n*100+1e-9)/100) : 0, won ? 'won' : 'lost'); ch = true; } continue; }
      if (n === 'hold' || left < 1) continue; const q = sellAt(o.p), v = views.find(x => x.c === o.c); if (!q || !v || v.ch(o.d) >= SURE) continue; const m = await get(o.tk), b = m && side(m, o.d).bid;
      if (b && b >= q) { close(a, r2(Math.floor(o.n*b*100+1e-9)/100-up2(o.n*fee(b))), 'sold +20%'); ch = true; } }
    if (S.last === ws || left < 1.5 || S.scalp.open && S.hold.open) return ch;
    const st = tStats(rounds, cals), all = []; for (const v of views) { const t = tCands(v, st); if (!t) continue; const h = v.ch(t.d); if (h >= RULE) all.push({ c: v.c, d: t.d, kind: t.l, ch: Math.min(t.r, h) }); }
    all.sort((x, y) => y.ch-x.ch); if (!all.length) return ch; if (S.seenT !== ws) { S.seenT = ws; S.seen++; ch = true; }
    let p = null, tk, ask, read = false; for (const q of all) { const t = ticker(q.c, ws), m = await get(t), a = m && side(m, q.d).ask; if (!a) continue; read = true; if (worth(a, q.ch)) { p = q; tk = t; ask = a; break; } }
    if (!p) { if (read && S.lowT !== ws) { S.lowT = ws; S.low++; ch = true; } return ch; }
    if (S.lowT === ws) { S.lowT = 0; S.low--; } S.last = ws; for (const n of ['scalp', 'hold']) if (!S[n].open) buy(S[n], { c: p.c, d: p.d, kind: p.kind, tk, ask, ws, now }); console.log(`Practice: ${p.c} ${p.d > 0 ? 'UP' : 'DOWN'} at ${(1/ask).toFixed(2)}x`); return true;
  } finally { if (ch || S && S.last === ws) try { fs.writeFileSync(f, JSON.stringify(S)); } catch (e) {} busy = false; } }
export const _reset = () => { S = null; miss = 0; wait = 0; };
