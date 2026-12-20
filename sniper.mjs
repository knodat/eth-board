// Sniper cloud tracker. GitHub Actions runs this around the clock.
// It watches BTC and ETH 15-minute rounds, makes the 10-min and Sniper calls,
// scores them, learns from every round and saves everything to the "data" branch.
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const W = 900000, T0 = Date.now();
const RUN_MS = (+process.env.RUN_MINUTES || 55) * 60000;
const DIR = process.env.DATA_DIR || 'data';
const TZ = process.env.TZ_NAME || 'America/Los_Angeles';
const COINS = (process.env.COINS || 'BTC,ETH').split(',');
const FT = ['st1','st3','st15','ema','mom','rsi','book','flow','candle','sweep','setup'];
const W0 = {st1:.15,st3:.2,st15:.15,ema:.1,mom:.15,rsi:0,book:.1,flow:.1,candle:.1,sweep:.15,setup:.2};
const SN_MIN = .65, SN_MAX = .95, SN_START = .70;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sgm = x => 1/(1+Math.exp(-x)), lgt = p => { p = Math.min(.995, Math.max(.005, p)); return Math.log(p/(1-p)); };
const erf = x => { const s = Math.sign(x); x = Math.abs(x); const t = 1/(1+0.3275911*x); return s*(1-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*Math.exp(-x*x)); };
const Phi = z => 0.5*(1+erf(z/Math.SQRT2));
const fairP = (S,K,mins,sig) => Phi(Math.log(S/K)/(sig*Math.sqrt(Math.max(mins,0.05))));
const dkey = ms => new Date(ms).toLocaleDateString('en-CA', { timeZone: TZ });
const avg = a => a.reduce((s,x)=>s+x,0)/a.length;

async function j(url) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 7000);
  try { const r = await fetch(url, { signal: c.signal, headers: { 'User-Agent': 'sniper-tracker' } }); if (!r.ok) throw new Error(url+' '+r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

/* ---------- market data: Bitstamp, Coinbase, Kraken ---------- */
const pair = c => ({ cb: c+'-USD', bs: c.toLowerCase()+'usd', kr: c === 'BTC' ? 'XBTUSD' : c+'USD' });
async function prices(c) {
  const p = pair(c);
  const r = await Promise.allSettled([
    j(`https://www.bitstamp.net/api/v2/ticker/${p.bs}/`).then(x => +x.last),
    j(`https://api.exchange.coinbase.com/products/${p.cb}/ticker`).then(x => +x.price),
    j(`https://api.kraken.com/0/public/Ticker?pair=${p.kr}`).then(x => +Object.values(x.result)[0].c[0]),
  ]);
  return r.filter(x => x.status === 'fulfilled' && x.value > 0).map(x => x.value);
}
const toBars = a => a.map(x => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] })).filter(x => x.c > 0).sort((a,b) => a.t-b.t);
async function candles(c, g) {
  const p = pair(c);
  const tries = [
    async () => (await j(`https://api.exchange.coinbase.com/products/${p.cb}/candles?granularity=${g}`)).map(x => [x[0]*1000, x[3], x[2], x[1], x[4], x[5]]),
    async () => (await j(`https://www.bitstamp.net/api/v2/ohlc/${p.bs}/?step=${g}&limit=300`)).data.ohlc.map(x => [x.timestamp*1000, x.open, x.high, x.low, x.close, x.volume]),
    async () => { const r = await j(`https://api.kraken.com/0/public/OHLC?pair=${p.kr}&interval=${g/60}`); const k = Object.keys(r.result).find(x => x !== 'last'); return r.result[k].map(x => [x[0]*1000, x[1], x[2], x[3], x[4], x[6]]); },
  ];
  for (const f of tries) { try { const a = await f(); if (a.length) return toBars(a); } catch (e) {} }
  return null;
}
function imbalance(bb, aa) {
  if (!bb.length || !aa.length) return null;
  const mid = (bb[0][0]+aa[0][0])/2, band = mid*.0015;
  const B = bb.filter(x => x[0] >= mid-band).reduce((s,x) => s+x[1], 0), A = aa.filter(x => x[0] <= mid+band).reduce((s,x) => s+x[1], 0);
  return { imb: (B-A)/((B+A)||1) };
}
async function bookImb(c) {
  const p = pair(c);
  try { const b = await j(`https://www.bitstamp.net/api/v2/order_book/${p.bs}/`); return imbalance(b.bids.map(x => [+x[0], +x[1]]), b.asks.map(x => [+x[0], +x[1]])); } catch (e) {}
  try { const r = await j(`https://api.kraken.com/0/public/Depth?pair=${p.kr}&count=100`); const b = Object.values(r.result)[0]; return imbalance(b.bids.map(x => [+x[0], +x[1]]), b.asks.map(x => [+x[0], +x[1]])); } catch (e) {}
  return null;
}
async function flowImb(c) {
  const p = pair(c), now = Date.now(); let b = 0, s = 0, n = 0;
  try { for (const x of await j(`https://api.exchange.coinbase.com/products/${p.cb}/trades`)) { if (now-Date.parse(x.time) > 120000) continue; const q = +x.size; x.side === 'sell' ? b += q : s += q; n++; } } catch (e) {}
  try { for (const x of await j(`https://www.bitstamp.net/api/v2/transactions/${p.bs}/?time=minute`)) { const q = +x.amount; +x.type === 0 ? b += q : s += q; n++; } } catch (e) {}
  return n >= 5 ? { imb: (b-s)/((b+s)||1), n } : null;
}

/* ---------- indicators (same math as the boards) ---------- */
const ema = (a,n) => { const k = 2/(n+1); let e = a[0]; const o = [e]; for (let i = 1; i < a.length; i++) { e = a[i]*k+e*(1-k); o.push(e); } return o; };
function rsi(cl, n = 14) { if (cl.length < n+2) return null; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = cl[i]-cl[i-1]; d > 0 ? g += d : l -= d; } g /= n; l /= n; for (let i = n+1; i < cl.length; i++) { const d = cl[i]-cl[i-1]; g = (g*(n-1)+Math.max(d,0))/n; l = (l*(n-1)+Math.max(-d,0))/n; } return l === 0 ? 100 : 100-100/(1+g/l); }
const trendOf = a => { if (a.length < 22) return 0; const cl = a.map(x => x.c), f = ema(cl,9), s = ema(cl,21), n = cl.length-1, sl = f[n]-f[Math.max(0,n-3)]; return f[n] > s[n] && sl >= 0 ? 1 : f[n] < s[n] && sl <= 0 ? -1 : 0; };
function supertrend(a, n = 10, m = 3) { if (a.length < n+2) return null; let atr = 0; const dir = []; let up = 0, dn = 0, d = 1;
  for (let i = 0; i < a.length; i++) { const c = a[i], p = a[i-1], tr = i ? Math.max(c.h-c.l, Math.abs(c.h-p.c), Math.abs(c.l-p.c)) : c.h-c.l;
    atr = i < n ? (atr*i+tr)/(i+1) : (atr*(n-1)+tr)/n; const mid = (c.h+c.l)/2, bu = mid+m*atr, bl = mid-m*atr;
    if (i === 0) { up = bu; dn = bl; } else { up = (bu < up || p.c > up) ? bu : up; dn = (bl > dn || p.c < dn) ? bl : dn; }
    if (i > 0) { if (d === 1 && c.c < dn) d = -1; else if (d === -1 && c.c > up) d = 1; } dir.push(d); }
  return { d: dir.at(-1) }; }
function agg3(a) { const m = new Map(); for (const c of a) { const b = Math.floor(c.t/180000)*180000, x = m.get(b); if (!x) m.set(b, { t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }); else { x.h = Math.max(x.h,c.h); x.l = Math.min(x.l,c.l); x.c = c.c; x.v += c.v; } } return [...m.values()]; }
function sigmaOf(a) { const rs = []; for (let i = 1; i < a.length; i++) rs.push(Math.log(a[i].c/a[i-1].c)); if (rs.length < 6) return .0006;
  const m = avg(rs), sv = rs.reduce((s,x) => s+(x-m)**2, 0)/(rs.length-1); let ev = sv; for (const x of rs) ev = .9*ev+.1*x*x; return Math.max(.0001, Math.sqrt(.5*sv+.5*ev)); }
function cpat(c, p) { const body = Math.abs(c.c-c.o), rg = (c.h-c.l)||1e-9, up = c.h-Math.max(c.o,c.c), lo = Math.min(c.o,c.c)-c.l;
  if (p && c.c > c.o && p.c < p.o && c.c >= p.o && c.o <= p.c && body > Math.abs(p.c-p.o)) return 'bullish engulfing';
  if (p && c.c < c.o && p.c > p.o && c.c <= p.o && c.o >= p.c && body > Math.abs(p.c-p.o)) return 'bearish engulfing';
  if (body < .1*rg) return 'doji'; if (lo >= 2*body && up <= body) return 'hammer'; if (up >= 2*body && lo <= body) return 'shooting star';
  return c.c > c.o ? 'plain green' : 'plain red'; }

/* ---------- learning ---------- */
function candleScore(d, a) { if (a.length < 3) return { k: null, u: 0, n: 0, score: 0 }; const k = cpat(a.at(-1), a.at(-2)), s = d.pstat[k] || { u: 0, n: 0 }; return { k, u: s.u, n: s.n, score: s.n ? (2*s.u-s.n)/(s.n+4) : 0 }; }
function setupKey(f, z, left) { const zb = z > 1 ? '++' : z > .3 ? '+' : z < -1 ? '--' : z < -.3 ? '-' : '0', ph = left > 10 ? 'e' : left > 5 ? 'm' : 'l'; return `${f.st1}${f.st3}${f.st15}|${zb}|${ph}`; }
function mem(d, k, up) { const m = d.setupMem[k] || (d.setupMem[k] = { u: 0, n: 0 }); m.n++; if (up) m.u++; }
function featsAt(d, sig, a, S, T, left, h15, ex) {
  const f = {}, s1 = supertrend(a), b3 = agg3(a), s3 = b3.length > 12 ? supertrend(b3,10,3) : null, s15 = h15 && h15.length > 12 ? supertrend(h15,10,3) : null;
  f.st1 = s1 ? s1.d : 0; f.st3 = s3 ? s3.d : 0; f.st15 = s15 ? s15.d : 0; f.ema = trendOf(a);
  const c3 = a[a.length-4]; f.mom = c3 ? Math.tanh((S-c3.c)/(S*sig*Math.sqrt(3))) : 0;
  const r = rsi(a.slice(-60).map(x => x.c)); f.rsi = r == null ? 0 : (r-50)/50;
  const cr = candleScore(d, ex ? a.slice(0,-1) : a); f.candle = cr.score;
  f.book = ex ? ex.book : 0; f.flow = ex ? ex.flow : 0; f.sweep = 0;
  const z = (S-T)/(S*sig*Math.sqrt(Math.max(left,.5))), key = setupKey(f, z, left), sm = d.setupMem[key]; f.setup = sm && sm.n >= 3 ? (2*sm.u-sm.n)/(sm.n+4) : 0;
  return { f, key, cr };
}
function model(br, f, fair) { const L0 = lgt(fair); let x = br.a*L0+br.b; for (const k of FT) x += br.w[k]*(f[k]||0); return { p: sgm(x), L0 }; }
function train(br, snaps, up) { if (!snaps || !snaps.length) return; const y = up ? 1 : 0, lr = .12/Math.sqrt(1+br.n/25)/Math.sqrt(snaps.length);
  for (const s of snaps) { const p = model(br, s.f, s.fair).p, e = y-p; br.a = Math.min(2, Math.max(.3, br.a+lr*e*s.L0*.3)); br.b = Math.max(-1, Math.min(1, br.b+lr*e*.2));
    for (const k of FT) br.w[k] = Math.max(-1.5, Math.min(1.5, br.w[k]+lr*e*(s.f[k]||0))); }
  br.n++; }
function learnPatterns(S) { const d = S.d, a = S.full.slice(0,-1);
  for (let j = 1; j+5 < a.length; j++) { if (a[j].t <= d.pLast) continue; const k = cpat(a[j], a[j-1]), s = d.pstat[k] || (d.pstat[k] = { u: 0, n: 0 }); s.n++; if (a[j+5].c > a[j].c) s.u++; d.pLast = a[j].t; } }
function backfill(S) { const d = S.d, a = S.full; if (a.length < 45) return; const tset = new Set(d.trained); let hits = 0, tot = 0;
  const first = Math.ceil((a[0].t+35*60000)/W)*W, end = Math.floor(Date.now()/W)*W;
  for (let ws = first; ws+W <= end; ws += W) { const pre = a.find(c => c.t === ws-60000), endC = a.find(c => c.t === ws+W-60000); if (!pre || !endC) continue;
    const T = (pre.o+pre.h+pre.l+pre.c)/4, close = endC.c, up = close >= T;
    if (!d.rounds.find(r => r.t === ws)) d.rounds.push({ t: ws, tgt: T, close, up, ten: 0, sn: 0, est: 1 });
    if (tset.has(ws)) continue;
    const cut = a.filter(c => c.t < ws+5*60000); if (cut.length < 30) continue;
    const P = cut.at(-1).c, h15 = S.h15.filter(c => c.t+900000 <= ws+5*60000), fair = fairP(P, T, 10, S.sigma);
    const { f, key } = featsAt(d, S.sigma, cut, P, T, 10, h15, null), L0 = lgt(fair), p = model(d.brain, f, fair).p;
    tot++; if ((p >= .5) === up) hits++; train(d.brain, [{ f, fair, L0 }], up); mem(d, key, up); tset.add(ws); }
  d.rounds.sort((x,y) => x.t-y.t); d.rounds = d.rounds.slice(-300);
  if (tot) d.bt = { hits: (d.bt?.hits||0)+hits, tot: (d.bt?.tot||0)+tot };
  d.trained = [...tset].sort((x,y) => x-y).slice(-800); }

/* ---------- rounds ---------- */
const dayRec = (d, k) => d.days[k] || (d.days[k] = { ten: { w: 0, l: 0 }, snipe: { w: 0, l: 0 } });
function noteMiss(d, lab, c, o, close) { const m0 = (c.at-o.win)/60000; let s = null; for (const x of o.snaps||[]) if (!s || Math.abs(x.m-m0) < Math.abs(s.m-m0)) s = x;
  let worst = null, wv = 0; if (s) for (const k of FT) { const v = d.brain.w[k]*(s.f[k]||0)*c.dir; if (v > wv) { wv = v; worst = k; } }
  d.mistakes.unshift({ t: o.win, lab, dir: c.dir, p: c.p, by: Math.abs(close-o.tgt), blame: worst }); d.mistakes = d.mistakes.slice(0,8); }
function settle(S, o) { const d = S.d; if (!o.tgt) return;
  const lt = S.ticks.filter(x => x.t >= o.win+W-60000 && x.t < o.win+W);
  let close = lt.length ? avg(lt.map(x => x.p)) : null; if (close == null) { const c = S.full.find(c => c.t === o.win+W-60000); close = c ? c.c : null; } if (!close) return;
  const up = close >= o.tgt, dr = dayRec(d, dkey(o.win));
  d.rounds = d.rounds.filter(x => x.t !== o.win); d.rounds.push({ t: o.win, tgt: o.tgt, close, up, ten: o.ten ? o.ten.dir : 0, sn: o.snipe ? o.snipe.dir : 0 }); d.rounds = d.rounds.slice(-300);
  for (const [lab, c, rc] of [['10-min call', o.ten, dr.ten], ['Sniper', o.snipe, dr.snipe]]) if (c) { const ok = (c.dir > 0) === up; ok ? rc.w++ : rc.l++; if (!ok) noteMiss(d, lab, c, o, close); }
  const br = d.brain;
  if (o.snipe) { if ((o.snipe.dir > 0) === up) { br.streak = (br.streak||0)+1; if (br.streak >= 5) { br.snipeT = Math.max(SN_MIN, br.snipeT-.01); br.streak = 0; } } else { br.streak = 0; br.snipeT = Math.min(SN_MAX, br.snipeT+.02); } }
  if (!d.trained.includes(o.win)) { train(br, o.snaps, up); for (const k of new Set((o.snaps||[]).map(s => s.key))) mem(d, k, up); d.trained.push(o.win); d.trained = d.trained.slice(-800); }
  const keep = Object.keys(d.days).sort().slice(-90); for (const k of Object.keys(d.days)) if (!keep.includes(k)) delete d.days[k];
  console.log(`${S.c} ${new Date(o.win).toISOString()} closed ${up ? 'UP' : 'DOWN'} · 10-min ${o.ten ? (o.ten.dir > 0) === up ? 'W' : 'L' : '-'} · sniper ${o.snipe ? (o.snipe.dir > 0) === up ? 'W' : 'L' : '-'}`); }

function liveBars(a, P, now) { const t = Math.floor(now/60000)*60000, out = a.slice(), l = out.at(-1); if (l && l.t < t) out.push({ t, o: l.c, h: Math.max(l.c,P), l: Math.min(l.c,P), c: P, v: 0 }); else if (l) { l.c = P; l.h = Math.max(l.h,P); l.l = Math.min(l.l,P); } return out; }

async function step(S) {
  const now = Date.now(), d = S.d;
  const ps = await prices(S.c);
  if (ps.length) { ps.sort((a,b) => a-b); const k = ps.length, m = k%2 ? ps[(k-1)/2] : (ps[k/2-1]+ps[k/2])/2; S.ticks.push({ t: now, p: m, n: k }); S.ticks = S.ticks.filter(x => now-x.t < 40*60000); }
  if (!S.at.c || now-S.at.c > 30000) { const a = await candles(S.c, 60); if (a) { S.at.c = now; S.full = a; S.candles = a.slice(-90); S.sigma = sigmaOf(S.candles); } }
  if (!S.at.h || now-S.at.h > 120000) { const a = await candles(S.c, 900); if (a) { S.at.h = now; S.h15 = a; } }
  [S.book, S.flow] = await Promise.all([bookImb(S.c), flowImb(S.c)]);
  if (S.full.length && (!S.at.p || now-S.at.p > 60000)) { S.at.p = now; learnPatterns(S); }
  if (S.full.length > 45 && S.h15.length && (!S.at.b || now-S.at.b > 600000)) { S.at.b = now; backfill(S); }

  const ws = Math.floor(now/W)*W;
  if (d.cur && d.cur.win !== ws) { settle(S, d.cur); d.cur = null; S.event = true; }
  if (!d.cur) d.cur = { win: ws, tgt: null, snaps: [], ten: null, snipe: null, lastSnap: -1 };
  const cur = d.cur;
  if (!cur.tgt) { const pre = S.ticks.filter(x => x.t >= ws-60000 && x.t < ws); if (pre.length >= 3) cur.tgt = avg(pre.map(x => x.p)); else { const c = S.full.find(c => c.t === ws-60000); if (c) cur.tgt = (c.o+c.h+c.l+c.c)/4; } }
  const last = S.ticks.at(-1); if (!last || now-last.t > 30000 || !cur.tgt || S.candles.length < 25) return;
  const P = last.p, left = (ws+W-now)/60000, el = 15-left, a = liveBars(S.candles, P, now);
  const ex = { book: S.book ? S.book.imb : 0, flow: S.flow ? S.flow.imb : 0 };
  const { f, key, cr } = featsAt(d, S.sigma, a, P, cur.tgt, left, S.h15, ex), fair = fairP(P, cur.tgt, left, S.sigma), { p, L0 } = model(d.brain, f, fair);
  const m = Math.floor(el); if (m !== cur.lastSnap && left > .5) { cur.lastSnap = m; cur.snaps.push({ f, fair, L0, key, m }); }
  const dir = p >= .5 ? 1 : -1, pp = dir > 0 ? p : 1-p;
  if (!cur.ten && left <= 10 && left > 8) { cur.ten = { dir, p: pp, at: now, px: P }; S.event = true; console.log(`${S.c} 10-min call ${dir > 0 ? 'UP' : 'DOWN'} ${Math.round(pp*100)}%`); }
  const agree = [f.st1, f.st3, f.st15].filter(x => x === dir).length, sm = d.setupMem[key];
  const pass = last.n >= 1 && pp >= d.brain.snipeT && agree >= 2 && !(ex.book*dir < -.35) && !(ex.flow*dir < -.35) && !(cr.n >= 6 && cr.score*dir < -.15)
    && !(sm && sm.n >= 5 && (dir > 0 ? sm.u/sm.n : 1-sm.u/sm.n) < .5) && left > 1.5 && left < 14.5 && d.brain.n >= 5;
  if (!cur.snipe && pass) { cur.snipe = { dir, p: pp, at: now, px: P }; S.event = true; console.log(`${S.c} SNIPER ${dir > 0 ? 'UP' : 'DOWN'} ${Math.round(pp*100)}%`); }
}

/* ---------- save to the data branch (kept as one commit so the repo never grows) ---------- */
function blank() { return { brain: { a: 1, b: 0, w: { ...W0 }, n: 0, snipeT: SN_START, streak: 0 }, pstat: {}, pLast: 0, setupMem: {}, rounds: [], days: {}, mistakes: [], trained: [], bt: null, cur: null, updated: null }; }
function save(S) { S.d.updated = new Date().toISOString(); fs.writeFileSync(S.f, JSON.stringify(S.d)); }
function push(msg) {
  try {
    const g = c => execSync(`git -C ${DIR} ${c}`, { stdio: 'pipe' }).toString();
    g('add -A'); let has = true; try { g('rev-parse HEAD'); } catch (e) { has = false; }
    if (has) { try { g('diff --cached --quiet'); return; } catch (e) {} g(`commit -q --amend -m "${msg}"`); } else g(`commit -q -m "${msg}"`);
    g('push -q -f origin HEAD:data');
  } catch (e) { console.log('save to GitHub failed:', String(e.message).slice(0, 200)); }
}

fs.mkdirSync(DIR, { recursive: true });
const st = {};
for (const c of COINS) { const f = `${DIR}/${c.toLowerCase()}.json`; let d = blank(); try { d = { ...d, ...JSON.parse(fs.readFileSync(f, 'utf8')) }; } catch (e) {}
  for (const k of FT) if (d.brain.w[k] == null) d.brain.w[k] = W0[k];
  st[c] = { c, f, d, ticks: [], candles: [], full: [], h15: [], book: null, flow: null, sigma: .0006, at: {}, event: false }; }
console.log(`Tracking ${COINS.join(' + ')} for ${RUN_MS/60000} min`);
let lastPush = 0;
while (Date.now()-T0 < RUN_MS) {
  const t = Date.now(); let ev = false;
  for (const c of COINS) { try { await step(st[c]); } catch (e) { console.log(c, 'step error:', e.message); } if (st[c].event) { ev = true; st[c].event = false; } }
  if (ev || Date.now()-lastPush > 300000) { for (const c of COINS) save(st[c]); push('tracker ' + new Date().toISOString()); lastPush = Date.now(); }
  await sleep(Math.max(1000, 10000-(Date.now()-t)));
}
for (const c of COINS) save(st[c]);
push('tracker ' + new Date().toISOString());
console.log('Run finished, next run picks up where this left off.');
