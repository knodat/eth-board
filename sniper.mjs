// Sniper cloud tracker. GitHub Actions runs this around the clock.
// It watches BTC, ETH, XRP and SOL 15-minute rounds, makes the 10-min, Sniper and 8-min calls plus early warnings,
// scores them, learns from every round and saves everything to the "data" branch.
import fs from 'node:fs';
import { execSync } from 'node:child_process';
import { meTick } from './me.mjs';
import { practice, market, ticker } from './practice.mjs';
import { picks, live, done } from './picks.mjs';
import { dips } from './dips.mjs';
import { shot } from './shot.mjs';

const W = 900000, T0 = Date.now();
const RUN_MS = (+process.env.RUN_MINUTES || 55) * 60000;
const DIR = process.env.DATA_DIR || 'data';
const TZ = process.env.TZ_NAME || 'America/Los_Angeles';
const COINS = (process.env.COINS || 'BTC,ETH,XRP,SOL').split(',');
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

/* ===== CORE v8: 8-minute decision + early warning. Same code in the pages and in sniper.mjs ===== */
const C8=(()=>{
const M=60000,W15=900000,sg=x=>1/(1+Math.exp(-x)),cl=(x,a,b)=>Math.min(b,Math.max(a,x)),lg=p=>{p=cl(p,.004,.996);return Math.log(p/(1-p))};
const avg=a=>a.reduce((s,x)=>s+x,0)/(a.length||1);
/* the 8-minute brain's inputs. "sim" is trusted from the start, the rest have to earn it */
const F8=['sim','bias','m3','m10','hour','spot','st1','st3','st15','rsi','press','pat','streak','book','flow','early'];
const N8={sim:'100,000-path simulation',bias:'Overall lean',m3:'Last 3 minutes',m10:'Last 10 minutes',hour:'One-hour trend',spot:'Place in the hour range',st1:'1-min Supertrend',st3:'3-min Supertrend',st15:'15-min Supertrend',rsi:'RSI',press:'Candle buy/sell pressure',pat:'Candle pattern',streak:'Last rounds',book:'Order book',flow:'Live trade flow',early:'Early warning'};
/* the early warning's signs */
const FE=['bias','flip','div','turn','vol','struct','sweep','pat','brk','vwap','rsi','hour','push'];
const NE={bias:'Overall lean',flip:'Supertrend about to flip',div:'Momentum divergence',turn:'Fast average turning',vol:'Heavy volume',struct:'Higher lows / lower highs',sweep:'Sweep and snap back',pat:'Reversal candle',brk:'20-minute breakout',vwap:'Crossing the hour average (VWAP)',rsi:'RSI extreme',hour:'One-hour trend',push:'Last 3 minutes'};
/* online Bayesian logistic regression: remembers how sure it is of every weight */
function mk(ids,mean,sd){const n=ids.length,P=Array(n*n).fill(0);ids.forEach((k,i)=>P[i*n+i]=sd(k)**2);return{m:ids.map(mean),P,n:0}}
const mkB=()=>mk(F8,k=>k==='sim'?1:0,k=>k==='sim'?.25:k==='bias'?.08:.12);
const mkE=()=>mk(FE,k=>k==='bias'||k==='push'||k==='rsi'?0:.09,k=>k==='bias'?.04:.09);
function pred(L,x){const n=x.length;let u=0,v=0;for(let i=0;i<n;i++){u+=L.m[i]*x[i];let s=0;for(let j=0;j<n;j++)s+=L.P[i*n+j]*x[j];v+=x[i]*s}return sg(u/Math.sqrt(1+Math.PI*v/8))}
function learn(L,x,y,wt,ids,sd){const n=x.length,Px=Array(n).fill(0);let u=0,v=0;for(let i=0;i<n;i++){u+=L.m[i]*x[i];for(let j=0;j<n;j++)Px[i]+=L.P[i*n+j]*x[j]}for(let i=0;i<n;i++)v+=x[i]*Px[i];
  const p=sg(u),q=wt*Math.max(.02,p*(1-p)),g=1/(1+q*v);for(let i=0;i<n;i++){L.m[i]+=Px[i]*wt*(y-p)*g;for(let j=0;j<n;j++)L.P[i*n+j]-=q*g*Px[i]*Px[j]}
  for(let i=0;i<n;i++){const s=sd(ids[i])**2;L.P[i*n+i]=Math.min(s,L.P[i*n+i]+s*.0002*wt)}L.n++}
const sdB=k=>k==='sim'?.25:k==='bias'?.08:.12,sdE=k=>k==='bias'?.04:.09;
/* ---- candles ---- */
function fill(a){const o=[];for(const c of a){let l=o[o.length-1];if(l&&c.t<=l.t)continue;while(l&&c.t-l.t>M&&c.t-l.t<=30*M){l={t:l.t+M,o:l.c,h:l.c,l:l.c,c:l.c,v:0};o.push(l)}o.push(c)}return o}
/* finished candles only, patched with the live prices seen since the last download */
function closed(a,ticks,now){if(!a.length)return[];const nm=Math.floor(now/M)*M,o=a.filter(c=>c.t<nm).map(c=>({...c})),from=o.length?o[o.length-1].t:0,m=new Map(o.slice(-1).map(c=>[c.t,c]));
  for(const x of ticks){const t=Math.floor(x.t/M)*M;if(t<from||t>=nm)continue;let c=m.get(t);if(!c){const l=o[o.length-1];c={t,o:l?l.c:x.p,h:x.p,l:x.p,c:x.p,v:0};m.set(t,c);o.push(c)}c.h=Math.max(c.h,x.p);c.l=Math.min(c.l,x.p);c.c=x.p}
  return fill(o)}
const agg=(a,ms)=>{const m=new Map();for(const c of a){const b=Math.floor(c.t/ms)*ms,x=m.get(b);if(!x)m.set(b,{t:b,o:c.o,h:c.h,l:c.l,c:c.c,v:c.v});else{x.h=Math.max(x.h,c.h);x.l=Math.min(x.l,c.l);x.c=c.c;x.v+=c.v}}return[...m.values()]};
const emaA=(a,n)=>{const k=2/(n+1);let e=a[0];return a.map(x=>e=x*k+e*(1-k))};
function stx(a,n=10,m=3){if(a.length<n+2)return null;let atr=0,up=0,dn=0,d=1;for(let i=0;i<a.length;i++){const c=a[i],p=a[i-1],tr=i?Math.max(c.h-c.l,Math.abs(c.h-p.c),Math.abs(c.l-p.c)):c.h-c.l;atr=i<n?(atr*i+tr)/(i+1):(atr*(n-1)+tr)/n;const mid=(c.h+c.l)/2,bu=mid+m*atr,bl=mid-m*atr;
  if(!i){up=bu;dn=bl}else{up=bu<up||p.c>up?bu:up;dn=bl>dn||p.c<dn?bl:dn}if(i){if(d===1&&c.c<dn)d=-1;else if(d===-1&&c.c>up)d=1}}return{d,lv:d===1?dn:up}}
function rsiA(c,n=14){const o=Array(c.length).fill(50);let g=0,l=0;for(let i=1;i<c.length;i++){const d=c[i]-c[i-1],u=Math.max(d,0),w=Math.max(-d,0);if(i<=n){g+=u/n;l+=w/n}else{g=(g*(n-1)+u)/n;l=(l*(n-1)+w)/n}if(i>=n)o[i]=l+g===0?50:100*g/(g+l)}return o}
function rets(a){const r=[];for(let i=Math.max(1,a.length-60);i<a.length;i++)r.push(Math.log(a[i].c/a[i-1].c));return r}
function sig(a){const r=rets(a);if(r.length<10)return .0006;const sv=avg(r.map(x=>x*x));let ev=sv;for(const x of r)ev=.92*ev+.08*x*x;return Math.max(5e-5,Math.sqrt(.5*sv+.5*ev))}
/* ---- simulation: real moves from the last hour reshuffled, unknown volatility, and Kalshi's final-60-second average ---- */
let sd=(Date.now()^0x9e3779b9)>>>0;const rnd=()=>{sd^=sd<<13;sd>>>=0;sd^=sd>>>17;sd^=sd<<5;sd>>>=0;return sd/4294967296};
function sim(S,T,left,a,N,seen){const s=sig(a);let r=rets(a);const rs=Math.sqrt(avg(r.map(x=>x*x)))||1;r=r.length>=20?r.map(x=>cl(x/rs,-4,4)):[-1,1];const n=r.length,k=Math.log(T/S);
  const pre=Math.max(0,left-1),st=Math.ceil(pre),ps=st?Math.sqrt(pre/st):0,fin=Math.min(1,left),fs=Math.sqrt(fin/6),done=1-fin,mix=Math.sqrt(1/1.09);let up=0;
  for(let i=0;i<N;i+=2){const vv=s*mix*(1+.6*(rnd()+rnd()-1));let x=0;for(let j=0;j<st;j++)x+=r[(rnd()*n)|0]*(rnd()<.5?-1:1)*ps+(rnd()-.5)*.9*ps;let f=0;for(let j=0;j<6;j++){x+=(rnd()+rnd()+rnd()-1.5)*2*fs;f+=x}
    const e=vv*(fin>=1?f/6:f/6*fin),lvl=done>0&&seen?k-done*Math.log(seen/S):k;if(e>lvl)up++;if(-e>lvl)up++}
  return cl((up+1)/(N+2),.004,.996)}
/* ---- early warning signs from finished candles ---- */
function signs(a){const w=a.slice(-75),n=w.length-1;if(n<34)return null;const c=w.map(x=>x.c),s=sig(w)*c[n],e9=emaA(c,9),R=rsiA(c),x={},t=[],L=w[n],P=w[n-1];const add=(k,d,txt)=>{x[k]=d;t.push([k,d,txt])};
  const S1=stx(w);if(S1&&Math.abs(c[n]-S1.lv)<.7*s)add('flip',-S1.d,`Supertrend about to flip ${S1.d<0?'up':'down'}`);
  const i0=n-10,mn=(i,j)=>Math.min(...w.slice(i,j).map(q=>q.l)),mx=(i,j)=>Math.max(...w.slice(i,j).map(q=>q.h));
  if(mn(n-3,n+1)<mn(i0-3,i0+2)&&R[n]>R[i0]+4)add('div',1,'new low but momentum is rising');else if(mx(n-3,n+1)>mx(i0-3,i0+2)&&R[n]<R[i0]-4)add('div',-1,'new high but momentum is fading');
  const s0=e9[n-2]-e9[n-5],s1=e9[n]-e9[n-1];if(s0<0&&s1>0)add('turn',1,'fast average turning up');else if(s0>0&&s1<0)add('turn',-1,'fast average turning down');
  const av=avg(w.slice(-24,-2).map(q=>q.v)),l2=w.slice(-2),nv=l2.reduce((z,q)=>z+(q.c>q.o?q.v:q.c<q.o?-q.v:0),0);if(av>0&&Math.abs(nv)>3*av)add('vol',Math.sign(nv),nv>0?'heavy buying volume':'heavy selling volume');
  const z=w.slice(-3);if(z[0].l<z[1].l&&z[1].l<z[2].l&&c[n]<e9[n]+.5*s)add('struct',1,'higher lows forming');else if(z[0].h>z[1].h&&z[1].h>z[2].h&&c[n]>e9[n]-.5*s)add('struct',-1,'lower highs forming');
  const lo=mn(n-32,n-2),hi=mx(n-32,n-2),l3=mn(n-2,n+1),h3=mx(n-2,n+1);if(l3<lo-.1*s&&c[n]>lo+.1*s)add('sweep',1,'swept the 30-minute low and snapped back');else if(h3>hi+.1*s&&c[n]<hi-.1*s)add('sweep',-1,'swept the 30-minute high and got rejected');
  const b=Math.abs(L.c-L.o),rg=L.h-L.l,ut=L.h-Math.max(L.c,L.o),lt=Math.min(L.c,L.o)-L.l,pb=P.c-P.o;if(rg>.6*s){if((L.c>L.o&&pb<0&&b>Math.abs(pb)&&L.c>=P.o)||(lt>=2*b&&lt>2*ut))add('pat',1,'bullish reversal candle');else if((L.c<L.o&&pb>0&&b>pb&&L.c<=P.o)||(ut>=2*b&&ut>2*lt))add('pat',-1,'bearish reversal candle')}
  if(c[n]>mx(n-20,n)&&L.v>1.2*av)add('brk',1,'broke the 20-minute high on volume');else if(c[n]<mn(n-20,n)&&L.v>1.2*av)add('brk',-1,'broke the 20-minute low on volume');
  const w6=w.slice(-60),V=w6.reduce((q,k)=>q+k.v,0);if(V>0){const vw=w6.reduce((q,k)=>q+k.v*(k.h+k.l+k.c)/3,0)/V;if(c[n]>vw&&c[n-2]<vw)add('vwap',1,'crossed above the hour average (VWAP)');else if(c[n]<vw&&c[n-2]>vw)add('vwap',-1,'crossed below the hour average (VWAP)')}
  if(R[n]<=28)add('rsi',1,`oversold (RSI ${R[n].toFixed(0)})`);else if(R[n]>=72)add('rsi',-1,`overbought (RSI ${R[n].toFixed(0)})`);
  const hm=(c[n]-c[Math.max(0,n-60)])/(s*Math.sqrt(Math.min(60,n)));if(Math.abs(hm)>1.2)add('hour',Math.sign(hm),`one-hour trend is ${hm>0?'up':'down'}`);
  x.push=Math.tanh((c[n]-c[n-3])/(s*Math.sqrt(3)));
  const r1=avg(w.slice(-10).map(q=>q.h-q.l)),r2=avg(w.slice(-32,-10).map(q=>q.h-q.l));
  return{v:FE.map(k=>k==='bias'?1:x[k]||0),t,sq:r1<.6*r2,px:c[n]}}
function early(V,a){const g=signs(a);if(!g)return null;const p=pred(V.E,g.v),d=p>=.5?1:-1,pp=Math.max(p,1-p),ok=g.t.filter(q=>q[1]===d&&V.E.m[FE.indexOf(q[0])]>0),ag=g.t.filter(q=>q[1]===-d&&V.E.m[FE.indexOf(q[0])]>0);
  return{p,d,pp,ok,ag,sq:g.sq,v:g.v,px:g.px,fire:pp>=V.et&&ok.length>=2&&ok.length>ag.length}}
/* learn every finished minute: did price go up or down over the next 5 minutes? */
function runEarly(V,a,to){if(!a.length)return;const t0=a[0].t;for(let i=Math.max(60,Math.round((V.eAt-t0)/M)+1);i+5<a.length&&a[i+5].t<=to;i++){V.eAt=a[i].t;const r=early(V,a.slice(Math.max(0,i-74),i+1));if(!r)continue;const f=a[i+5].c;
    V.et=cl(V.et+.0015*((r.pp>V.et?1:0)-.1),.525,.66);if(f===r.px)continue;const up=f>r.px;
    if(r.fire&&a[i].t-V.eF>=5*M){V.eF=a[i].t;V.eT.n++;if(up===(r.d>0))V.eT.w++;for(const q of r.ok){const z=V.eS[q[0]]||(V.eS[q[0]]={w:0,n:0});z.n++;if(up===(r.d>0))z.w++}}
    learn(V.E,r.v,up?1:0,.2,FE,sdE)}}
/* ---- the 8-minute decision ---- */
function feats(V,a,S,T,left,h15,ex,rs,N){const w=a.slice(-90),c=w.map(q=>q.c),n=c.length-1,s=sig(w)*S,ps=sim(S,T,left,w,N),x={sim:lg(ps),bias:1};
  const mv=k=>Math.tanh((S-c[Math.max(0,n-k)])/(s*Math.sqrt(k)));x.m3=mv(3);x.m10=mv(10);x.hour=mv(60);const w6=w.slice(-60),hi=Math.max(...w6.map(q=>q.h)),lo=Math.min(...w6.map(q=>q.l));x.spot=hi>lo?cl((S-lo)/(hi-lo),0,1)*2-1:0;
  const s1=stx(w),s3=stx(agg(w,3*M)),s15=stx(h15);x.st1=s1?s1.d:0;x.st3=s3?s3.d:0;x.st15=s15?s15.d:0;x.rsi=(rsiA(c)[n]-50)/25;
  const l6=w.slice(-6),tv=l6.reduce((z,q)=>z+q.v,0);x.press=tv?l6.reduce((z,q)=>z+q.v*(q.h>q.l?(2*q.c-q.h-q.l)/(q.h-q.l):0),0)/tv:0;
  const e=early(V,w);x.early=e?(e.p-.5)*8:0;x.pat=e?e.v[FE.indexOf('pat')]:0;x.streak=rs.length?avg(rs.slice(-3).map(u=>u?1:-1)):0;x.book=ex?ex.book||0:0;x.flow=ex?ex.flow||0:0;
  const v=F8.map(k=>+(x[k]||0).toFixed(4)),z=[v[0]/1.2,x.m3*.5,x.m10*.5,x.hour*.4,x.early*.5];return{v,ps,z}}
function alike(V,z,ps){if(V.bank.length<80)return{p:ps,n:0};const q=V.bank.map(b=>[(b[0]-z[0])**2+(b[1]-z[1])**2+(b[2]-z[2])**2+(b[3]-z[3])**2+(b[4]-z[4])**2,b[5]]).sort((a,b)=>a[0]-b[0]).slice(0,40),u=q.reduce((s,b)=>s+b[1],0);return{p:(u+12*ps)/52,n:40,u}}
function decide(V,a,S,T,left,h15,ex,rs,N=100000){const f=feats(V,a,S,T,left,h15,ex,rs,N),pb=pred(V.B,f.v),k=alike(V,f.z,f.ps),e=[f.ps,pb,k.p],p=V.hw.reduce((s,w,i)=>s+w*e[i],0),d=p>=.5?1:-1;
  const c=F8.map((id,i)=>[id,id==='sim'||id==='bias'?0:V.B.m[i]*f.v[i]]).filter(q=>Math.abs(q[1])>.02).sort((x,y)=>Math.abs(y[1])-Math.abs(x[1])).slice(0,3);
  return{dir:d,p:d>0?p:1-p,up:p,e,v:f.v,z:f.z.map(q=>+q.toFixed(3)),lead:S>=T?1:-1,al:k.n?[k.u,k.n]:null,why:c}}
const bk=p=>p>=.9?'90':p>=.8?'80':p>=.7?'70':p>=.6?'60':'50';
function score(V,r,up){/* score first, then learn */const ok=(r.dir>0)===up;V.bt.n++;if(ok)V.bt.w++;if((r.lead>0)===up)V.bt.b++;const q=V.cal[bk(r.p)]||(V.cal[bk(r.p)]={w:0,n:0});q.n++;if(ok)q.w++;
  V.last.push([ok?1:0,(r.lead>0)===up?1:0]);V.last=V.last.slice(-200);
  let w=V.hw.map((h,i)=>Math.pow(h,.995)*cl(up?r.e[i]:1-r.e[i],.01,.99)),s=w.reduce((x,y)=>x+y,0);w=w.map(x=>Math.max(.05,x/s));s=w.reduce((x,y)=>x+y,0);V.hw=w.map(x=>x/s);
  learn(V.B,r.v,up?1:0,1,F8,sdB);V.bank.push([...r.z,up?1:0]);if(V.bank.length>900)V.bank=V.bank.slice(-800)}
const tp=c=>(c.o+c.h+c.l+c.c)/4;
/* walk forward through finished rounds: predict each one first, score it, then learn from it */
function walk(V,a,skip,ex,N=8000){if(a.length<100)return 0;const t0=a[0].t,at=t=>a[Math.round((t-t0)/M)],end=a[a.length-1].t+M;let done=0;
  for(let ws=Math.max(Math.ceil((t0+62*M)/W15)*W15,V.at+W15);ws+W15<=end;ws+=W15){if(ws===skip)break;const pre=at(ws-M),cl8=at(ws+6*M),z=at(ws+14*M);if(!pre||!cl8||!z||pre.t!==ws-M||z.t!==ws+14*M)continue;
    const T=tp(pre),up=tp(z)>=T,hist=[];for(let k=3;k>0;k--){const p0=at(ws-k*W15-M),p1=at(ws-(k-1)*W15-M);if(p0&&p1)hist.push(tp(p1)>=tp(p0))}
    runEarly(V,a,ws+6*M);const i=Math.round((ws+6*M-t0)/M),h15=agg(a.slice(Math.max(0,i-900),i+1),W15).slice(0,-1);
    const r=ex&&ex[ws]||decide(V,a.slice(Math.max(0,i-89),i+1),cl8.c,T,8,h15,null,hist,N);score(V,r,up);V.at=ws;done++}
  runEarly(V,a,end-M);return done}
const blank=()=>({ver:1,B:mkB(),E:mkE(),hw:[.4,.35,.25],bank:[],bt:{n:0,w:0,b:0},cal:{},last:[],et:.535,eAt:0,eF:0,eT:{n:0,w:0},eS:{},at:0,deep:0,day:null});
const good=V=>V&&V.ver===1&&V.B&&V.B.m.length===F8.length&&V.E&&V.E.m.length===FE.length;
/* remembers what it believed when the day started, so the notes can say what changed */
function newDay(V,k){if(!V.day||V.day.k!==k)V.day={k,B:V.B.m.slice(),E:V.E.m.slice(),bt:{...V.bt},eT:{...V.eT},hw:V.hw.slice()}}
const pack=V=>JSON.parse(JSON.stringify(V,(k,v)=>typeof v==='number'&&!Number.isInteger(v)?+v.toPrecision(6):v));
/* ---- daily notes, written from the record ---- */
const lowB=(w,n)=>{if(!n)return 0;const p=w/n,z=1.28;return(p+z*z/(2*n)-z*Math.sqrt(p*(1-p)/n+z*z/(4*n*n)))/(1+z*z/n)};
function notes(V,rounds,day,isToday){const P=(w,n)=>`${Math.round(w/n*100)}% (${w} of ${n})`,o={learned:[],improving:[],look:[]},D=V.day;
  if(D){const ch=(m,m0,ids,nm)=>ids.map((k,i)=>[nm[k],m[i]-m0[i],m[i],k]).filter(x=>x[3]!=='bias'&&Math.abs(x[1])>.006).sort((x,y)=>Math.abs(y[1])-Math.abs(x[1]));
    const say=x=>Math.sign(x[2])!==Math.sign(x[2]-x[1])&&Math.abs(x[2])>.05?`now reads ${x[0]} ${x[2]>0?'as a go-with sign':'as a fade (bet the other way)'}`:Math.abs(x[2])>Math.abs(x[2]-x[1])?`trusts ${x[0]} more`:`trusts ${x[0]} less`;
    const b=ch(V.B.m,D.B,F8,N8).slice(0,3),e=ch(V.E.m,D.E,FE,NE).slice(0,2);if(b.length)o.learned.push('8-min decision '+b.map(say).join(', ')+'.');if(e.length)o.learned.push('Early warning '+e.map(say).join(', ')+'.');
    const n=V.bt.n-D.bt.n;if(n>0)o.learned.push(`Studied ${n} round${n>1?'s':''} today.`)}
  if(V.deep)o.learned.push(`It started with ${V.deep.toLocaleString('en-US')} past rounds of homework.`);
  if(!o.learned.length)o.learned.push('Nothing has moved much yet today. It updates after every round.');
  const calls=[['8-min decision',day.e8],['10-min call',day.ten],['Sniper',day.snipe],['Early warning',day.early]].filter(x=>x[1]&&x[1].w+x[1].l>=5).map(x=>[x[0],x[1].w,x[1].w+x[1].l]).sort((x,y)=>x[1]/x[2]-y[1]/y[2]);
  if(calls.length>1)o.improving.push(`Weakest today: ${calls[0][0]}, ${P(calls[0][1],calls[0][2])}.`);
  const L=V.last,h=L.slice(-50),q=L.slice(0,-50);if(q.length>=50){const s=a=>a.reduce((x,y)=>x+y[0],0),r1=s(h)/h.length,r0=s(q)/q.length;o.improving.push(`8-min accuracy over the last 50 rounds is ${Math.round(r1*100)}%, ${Math.abs(r1-r0)<.03?'about the same as':r1>r0?'up from':'down from'} ${Math.round(r0*100)}% before that.`)}
  if(V.bt.n>=50){const g=(V.bt.w-V.bt.b)/V.bt.n*100;o.improving.push(g>.5?`It beats just picking whichever side is ahead by ${g.toFixed(1)} points over ${V.bt.n} rounds.`:`Still working to beat just picking whichever side is ahead (${P(V.bt.w,V.bt.n)} vs ${Math.round(V.bt.b/V.bt.n*100)}%).`)}
  const bad=Object.entries(V.eS).filter(x=>x[1].n>=25).sort((x,y)=>x[1].w/x[1].n-y[1].w/y[1].n)[0];if(bad&&bad[1].w/bad[1].n<.5)o.improving.push(`Weakest early sign: ${NE[bad[0]]}, right ${P(bad[1].w,bad[1].n)}. It is being trusted less.`);
  if(!o.improving.length)o.improving.push('Needs more finished rounds before it can compare itself.');
  const c=[],g=(t,f)=>{const a=rounds.filter(f);if(a.length>=10)c.push([t,a.filter(r=>r.ok).length,a.length])};
  for(const k of['90','80','70','60','50']){const z=V.cal[k];if(z&&z.n>=15)c.push([`8-min decision at ${k==='90'?'90% or more':k+'–'+(+k+9)+'%'}`,z.w,z.n])}
  const R=rounds.filter(r=>r.e8||r.ten||r.sn).map(r=>({...r}));const G=(t,f,d)=>{const a=R.filter(f);if(a.length>=10)c.push([t,a.filter(r=>(d(r)>0)===r.up).length,a.length])};
  G('8-min and Sniper on the same side',r=>r.e8&&r.sn&&r.e8===r.sn,r=>r.e8);G('8-min and 10-min on the same side',r=>r.e8&&r.ten&&r.e8===r.ten,r=>r.e8);G('8-min flipped away from the 10-min call',r=>r.e8&&r.ten&&r.e8!==r.ten,r=>r.e8);G('10-min and Sniper on the same side',r=>r.sn&&r.ten&&r.sn===r.ten,r=>r.sn);G('Sniper calls',r=>r.sn,r=>r.sn);
  c.sort((x,y)=>lowB(y[1],y[2])-lowB(x[1],x[2]));if(c.length){o.look.push(...c.slice(0,3).map((x,i)=>`${i?'':'Most accurate: '}${x[0]}, right ${P(x[1],x[2])}.`));const w=c[c.length-1];if(c.length>3)o.look.push(`Be careful with: ${w[0]}, right only ${P(w[1],w[2])}.`)}
  const es=Object.entries(V.eS).filter(x=>x[1].n>=25).sort((x,y)=>lowB(y[1].w,y[1].n)-lowB(x[1].w,x[1].n))[0];if(es&&es[1].w/es[1].n>.5)o.look.push(`Best early sign: ${NE[es[0]]}, right ${P(es[1].w,es[1].n)}.`);
  if(!o.look.length)o.look.push('Not enough results yet to say what is most accurate.');return o}
return{F8,N8,FE,NE,fill,closed,sim,sig,early,decide,score,walk,runEarly,blank,good,newDay,pack,notes,tp,agg}})();
/* ===== end CORE v8 ===== */
/* ===== SUPER ALERT rule. Same code in the pages and in sniper.mjs =====
   A call is locked on one side, price is on the other side by a good amount, and there is still time to come back. */
const SUP={max:.35,min:.05,left:1.5,z:1};
function supCheck(S,T,left,sg,dir){const lead=S>=T?1:-1,z=Math.abs(Math.log(S/T))/sg,up=Phi(Math.log(S/T)/(sg*Math.sqrt(Math.max(left,.05)))),ch=dir>0?up:1-up;
  return{lead,z,ch,ok:lead!==dir&&left>=SUP.left&&z>=SUP.z&&ch<=SUP.max&&ch>=SUP.min}}
/* ===== end SUPER ALERT rule ===== */

/* 1-minute history from Coinbase (Bitstamp as backup), used to study past rounds */
async function history(c, from, to) { const p = pair(c), out = new Map(); let bad = 0;
  for (let t = from; t < to && bad < 6; t += 300*60000) { const e = Math.min(to, t+300*60000)-60000; let a = null;
    for (let k = 0; k < 2 && !a; k++) try { a = (await j(`https://api.exchange.coinbase.com/products/${p.cb}/candles?granularity=60&start=${new Date(t).toISOString()}&end=${new Date(e).toISOString()}`)).map(x => [x[0]*1000, x[3], x[2], x[1], x[4], x[5]]); } catch (x) { await sleep(700); }
    if (!a) try { a = (await j(`https://www.bitstamp.net/api/v2/ohlc/${p.bs}/?step=60&limit=300&start=${t/1000}`)).data.ohlc.map(x => [x.timestamp*1000, x.open, x.high, x.low, x.close, x.volume]); } catch (x) {}
    if (a) for (const b of toBars(a)) out.set(b.t, b); else bad++;
    await sleep(150); }
  return C8.fill([...out.values()].sort((x,y) => x.t-y.t)); }
const STUDY_DAYS = +process.env.STUDY_DAYS || 14;
async function study(S) { const V = S.d.v8, now = Math.floor(Date.now()/60000)*60000, gap = now-V.at;
  if (V.deep && gap < 3.5*3600000) return;
  const from = V.deep ? Math.max(now-STUDY_DAYS*86400000, V.at-16*3600000) : now-STUDY_DAYS*86400000;
  const a = await history(S.c, from, now); if (a.length < 600) { console.log(`${S.c} history not available, will retry next run`); return; }
  const first = !V.deep, n = C8.walk(V, a, null, S.d.pend, 6000); if (first) V.deep = n;
  console.log(`${S.c} studied ${n} past rounds: ${V.bt.w}/${V.bt.n} right, side-that-is-ahead ${V.bt.b}/${V.bt.n}, early warnings ${V.eT.w}/${V.eT.n}`); }

/* super alert homework: replay the last two weeks. Each round is called before its result is seen, then checked minute by minute */
async function supStudy(S) { if (S.d.sup) return; const now = Math.floor(Date.now()/60000)*60000, a = await history(S.c, now-STUDY_DAYS*86400000, now); if (a.length < 600) return;
  const V = C8.blank(), M = 60000, t0 = a[0].t, r = { n: 0, b: 0, w: 0, c: 0 };
  for (let ws = Math.ceil((t0+64*M)/W)*W; ws+W <= a.at(-1).t; ws += W) { const i = Math.round((ws-t0)/M), w = a.slice(Math.max(0, i-1000), i+15); if (w.at(-1).t !== ws+14*M) continue;
    V.at = ws-W; const n0 = V.bt.n; C8.walk(V, w, ws+W, null, 3000); if (V.bt.n === n0 || V.bt.n < 100) continue;
    const T = C8.tp(a[i-1]), up = C8.tp(a[i+14]) >= T, dir = (V.last.at(-1)[0] === 1) === up ? 1 : -1;
    for (let k = 7; k <= 13; k++) { const c = a[i+k-1], q = supCheck(c.c, T, 15-k, C8.sig(a.slice(Math.max(0, i+k-90), i+k)), dir); if (!q.ok) continue;
      r.n++; r.c += q.ch; if (up === (dir > 0)) r.w++; if (a.slice(i+k, i+15).some(x => dir > 0 ? x.h >= T : x.l <= T)) r.b++; break; } }
  S.d.sup = r; console.log(`${S.c} super alert homework: ${r.n} alerts, ${r.b} got back to target, ${r.w} won, odds said ${(r.c).toFixed(0)}`); }
/* live super alerts: one per round per coin */
function stepSup(S, cur, P, left, now) { const a = C8.closed(C8.fill(S.full), S.ticks, now); if (a.length < 60) return;
  if (cur.sup) { if (!cur.sup.back && (P >= cur.tgt) === (cur.sup.dir > 0)) { cur.sup.back = now; S.event = true; } return; }
  const lead = P >= cur.tgt ? 1 : -1, c = [cur.e8, cur.snipe].find(x => x && x.dir !== lead); if (!c) return;
  const q = supCheck(P, cur.tgt, left, C8.sig(a), c.dir); if (!q.ok) return;
  cur.sup = { dir: c.dir, at: now, px: P, ch: +q.ch.toFixed(4), back: 0 }; S.event = true; console.log(`${S.c} SUPER ALERT ${c.dir > 0 ? 'YES' : 'NO'} at ${Math.round(q.ch*100)}%`); }

/* ---------- rounds ---------- */
const dayRec = (d, k) => d.days[k] || (d.days[k] = { ten: { w: 0, l: 0 }, snipe: { w: 0, l: 0 } });
function noteMiss(d, lab, c, o, close) { const m0 = (c.at-o.win)/60000; let s = null; for (const x of o.snaps||[]) if (!s || Math.abs(x.m-m0) < Math.abs(s.m-m0)) s = x;
  let worst = null, wv = 0; if (s) for (const k of FT) { const v = d.brain.w[k]*(s.f[k]||0)*c.dir; if (v > wv) { wv = v; worst = k; } }
  d.mistakes.unshift({ t: o.win, lab, dir: c.dir, p: c.p, by: Math.abs(close-o.tgt), blame: worst }); d.mistakes = d.mistakes.slice(0,8); }
function settle(S, o) { const d = S.d; if (!o.tgt) return;
  const lt = S.ticks.filter(x => x.t >= o.win+W-60000 && x.t < o.win+W);
  let close = lt.length ? avg(lt.map(x => x.p)) : null; if (close == null) { const c = S.full.find(c => c.t === o.win+W-60000); close = c ? c.c : null; } if (!close) return;
  const up = close >= o.tgt, dr = dayRec(d, dkey(o.win));
  if (o.e8) { const r = dr.e8 || (dr.e8 = { w: 0, l: 0 }), ok = (o.e8.dir > 0) === up; ok ? r.w++ : r.l++; d.pend[o.win] = o.e8; for (const k of Object.keys(d.pend).sort().slice(0,-40)) delete d.pend[k];
    if (!ok) { const w = (o.e8.why||[]).find(q => q[1]*o.e8.dir > 0); d.mistakes.unshift({ t: o.win, lab: '8-min decision', dir: o.e8.dir, p: o.e8.p, by: Math.abs(close-o.tgt), blame: w ? 'e_'+w[0] : null }); d.mistakes = d.mistakes.slice(0,8); } }
  if (o.sup) { const ok = (o.sup.dir > 0) === up, r = dr.sup || (dr.sup = { w: 0, l: 0, b: 0 }), t = d.sup || (d.sup = { n: 0, b: 0, w: 0, c: 0 }), b = o.sup.back || ok ? 1 : 0; ok ? r.w++ : r.l++; r.b += b; t.n++; t.b += b; t.c += o.sup.ch; if (ok) t.w++; }
  d.rounds = d.rounds.filter(x => x.t !== o.win); d.rounds.push({ e8: o.e8 ? o.e8.dir : 0, t: o.win, tgt: o.tgt, close, up, ten: o.ten ? o.ten.dir : 0, tp: o.ten ? +o.ten.p.toFixed(2) : 0, sn: o.snipe ? o.snipe.dir : 0 }); d.rounds = d.rounds.slice(-300);
  for (const [lab, c, rc] of [['10-min call', o.ten, dr.ten], ['Sniper', o.snipe, dr.snipe]]) if (c) { const ok = (c.dir > 0) === up; ok ? rc.w++ : rc.l++; if (!ok) noteMiss(d, lab, c, o, close); }
  const br = d.brain;
  if (o.snipe) { if ((o.snipe.dir > 0) === up) { br.streak = (br.streak||0)+1; if (br.streak >= 5) { br.snipeT = Math.max(SN_MIN, br.snipeT-.01); br.streak = 0; } } else { br.streak = 0; br.snipeT = Math.min(SN_MAX, br.snipeT+.02); } }
  if (!d.trained.includes(o.win)) { train(br, o.snaps, up); for (const k of new Set((o.snaps||[]).map(s => s.key))) mem(d, k, up); d.trained.push(o.win); d.trained = d.trained.slice(-800); }
  const keep = Object.keys(d.days).sort().slice(-90); for (const k of Object.keys(d.days)) if (!keep.includes(k)) delete d.days[k];
  console.log(`${S.c} ${new Date(o.win).toISOString()} closed ${up ? 'UP' : 'DOWN'} · 10-min ${o.ten ? (o.ten.dir > 0) === up ? 'W' : 'L' : '-'} · 8-min ${o.e8 ? (o.e8.dir > 0) === up ? 'W' : 'L' : '-'} · sniper ${o.snipe ? (o.snipe.dir > 0) === up ? 'W' : 'L' : '-'}`); }

function liveBars(a, P, now) { const t = Math.floor(now/60000)*60000, out = a.slice(), l = out.at(-1); if (l && l.t < t) out.push({ t, o: l.c, h: Math.max(l.c,P), l: Math.min(l.c,P), c: P, v: 0 }); else if (l) { l.c = P; l.h = Math.max(l.h,P); l.l = Math.min(l.l,P); } return out; }

function step8(S, cur, P, left, now, ex) { const d = S.d, V = d.v8, a = C8.closed(C8.fill(S.full), S.ticks, now); if (a.length < 60) return;
  C8.newDay(V, dkey(now));
  if (!S.at.w || now-S.at.w > 60000) { S.at.w = now; C8.walk(V, a, cur.win, d.pend, 6000); }
  if (!cur.e8 && left <= 8 && left > 6.5) { const hist = d.rounds.filter(r => r.t >= cur.win-3*W && r.t < cur.win).map(r => r.up);
    cur.e8 = { ...C8.decide(V, a, P, cur.tgt, left, S.h15.filter(c => c.t+W <= now), ex, hist, 100000), at: now, px: P }; S.event = true; console.log(`${S.c} 8-min decision ${cur.e8.dir > 0 ? 'UP' : 'DOWN'} ${Math.round(cur.e8.p*100)}%`); }
  const w = d.ew; if (w && !w.done && now-w.t >= 300000) { w.done = 1; if (now-w.t < 390000 && P !== w.px) { const dr = dayRec(d, dkey(w.t)), r = dr.early || (dr.early = { w: 0, l: 0 }); (P > w.px) === (w.dir > 0) ? r.w++ : r.l++; S.event = true; } }
  if (!d.ew || d.ew.done) { const e = C8.early(V, a); if (e && e.fire) { d.ew = { t: now, dir: e.d, p: e.pp, px: P, txt: e.ok.map(x => x[2]), done: 0 }; S.event = true; console.log(`${S.c} early warning ${e.d > 0 ? 'BULLISH' : 'BEARISH'} ${Math.round(e.pp*100)}%`); } } }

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
  if (!d.cur) d.cur = { win: ws, tgt: null, snaps: [], ten: null, snipe: null, e8: null, lastSnap: -1 };
  const cur = d.cur;
  if (!cur.tgt) { const pre = S.ticks.filter(x => x.t >= ws-60000 && x.t < ws); if (pre.length >= 3) cur.tgt = avg(pre.map(x => x.p)); else { const c = S.full.find(c => c.t === ws-60000); if (c) cur.tgt = (c.o+c.h+c.l+c.c)/4; } }
  const last = S.ticks.at(-1); if (!last || now-last.t > 30000 || !cur.tgt || S.candles.length < 25) return;
  const P = last.p, left = (ws+W-now)/60000, el = 15-left, a = liveBars(S.candles, P, now);
  const ex = { book: S.book ? S.book.imb : 0, flow: S.flow ? S.flow.imb : 0 };
  const { f, key, cr } = featsAt(d, S.sigma, a, P, cur.tgt, left, S.h15, ex), fair = fairP(P, cur.tgt, left, S.sigma), { p, L0 } = model(d.brain, f, fair);
  try { step8(S, cur, P, left, now, ex); } catch (e) { console.log(S.c, '8-min error:', e.message); }
  const m = Math.floor(el); if (m !== cur.lastSnap && left > .5) { cur.lastSnap = m; cur.snaps.push({ f, fair, L0, key, m }); }
  const dir = p >= .5 ? 1 : -1, pp = dir > 0 ? p : 1-p;
  if (!cur.ten && left <= 10 && left > 8) { cur.ten = { dir, p: pp, at: now, px: P }; S.event = true; console.log(`${S.c} 10-min call ${dir > 0 ? 'UP' : 'DOWN'} ${Math.round(pp*100)}%`); }
  const agree = [f.st1, f.st3, f.st15].filter(x => x === dir).length, sm = d.setupMem[key];
  const pass = last.n >= 1 && pp >= d.brain.snipeT && agree >= 2 && !(ex.book*dir < -.35) && !(ex.flow*dir < -.35) && !(cr.n >= 6 && cr.score*dir < -.15)
    && !(sm && sm.n >= 5 && (dir > 0 ? sm.u/sm.n : 1-sm.u/sm.n) < .5) && left > 1.5 && left < 14.5 && d.brain.n >= 5;
  if (!cur.snipe && pass) { cur.snipe = { dir, p: pp, at: now, px: P }; S.event = true; console.log(`${S.c} SNIPER ${dir > 0 ? 'UP' : 'DOWN'} ${Math.round(pp*100)}%`); }
  try { stepSup(S, cur, P, left, now); } catch (e) { console.log(S.c, 'super alert error:', e.message); }
}

/* ---------- save to the data branch (kept as one commit so the repo never grows) ---------- */
function blank() { return { brain: { a: 1, b: 0, w: { ...W0 }, n: 0, snipeT: SN_START, streak: 0 }, pstat: {}, pLast: 0, setupMem: {}, rounds: [], days: {}, mistakes: [], trained: [], bt: null, cur: null, v8: null, pend: {}, ew: null, sup: null, updated: null }; }
function save(S) { S.d.updated = new Date().toISOString(); fs.writeFileSync(S.f, JSON.stringify({ ...S.d, v8: C8.pack(S.d.v8) })); }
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
  if (!C8.good(d.v8)) d.v8 = C8.blank();
  st[c] = { c, f, d, ticks: [], candles: [], full: [], h15: [], book: null, flow: null, sigma: .0006, at: {}, event: false }; }
console.log(`Tracking ${COINS.join(' + ')} for ${RUN_MS/60000} min`);
for (const c of COINS) { try { await study(st[c]); } catch (e) { console.log(c, 'study error:', e.message); } }
for (const c of COINS) { try { await supStudy(st[c]); } catch (e) { console.log(c, 'super alert homework error:', e.message); } }
let lastPush = 0, meAt = 0, meNew = false;
/* Kalshi's own target (kt) for the live round and its official result (kr) for finished ones. Saved for the pages and to check our scoring; calls still use our own prices. */
const kAt = {};
async function kalshi(c) { const n = Date.now(); if (n < (kAt[c]||0)) return; const d = st[c].d, u = d.cur; if (u && u.win === Math.floor(n/W)*W && !u.kt && n-u.win > 3000) { kAt[c] = n+15000; const m = await market(ticker(c, u.win)), v = +m.floor_strike || +String(m.yes_sub_title||'').replace(/[^0-9.]/g, ''); if (v > 0) { u.kt = v; st[c].event = true; } return; }
  const r = d.rounds.find(x => !x.kr && n-x.t > W+90000 && n-x.t < 8*W); if (!r) return; kAt[c] = n+20000; const m = await market(ticker(c, r.t)); if (m.result === 'yes' || m.result === 'no') { r.kr = m.result === 'yes' ? 1 : -1; r.kt = +m.floor_strike || 0; } }
const meCalls = (c, t) => { const r = st[c] && st[c].d.rounds.find(x => x.t === t); return r && (r.e8 || r.ten || r.sn) ? [r.e8 || 0, r.ten || 0, r.sn || 0] : null; };
while (Date.now()-T0 < RUN_MS) {
  const t = Date.now(); let ev = false;
  await Promise.all(COINS.map(async c => { try { await step(st[c]); } catch (e) { console.log(c, 'step error:', e.message); } if (st[c].event) { ev = true; st[c].event = false; } }));
  try { const n = Date.now(), ws = Math.floor(n/W)*W, left = (ws+W-n)/60000, vs = [];
    for (const c of COINS) { const x = st[c], u = x.d.cur, l = x.ticks.at(-1); if (!u || u.win !== ws || !u.tgt || !l || n-l.t > 30000) continue; const a = C8.closed(C8.fill(x.full), x.ticks, n); if (a.length < 60) continue; const sg = C8.sig(a), b4 = x.ticks.filter(z => n-z.t >= 50000 && n-z.t <= 80000).at(-1); vs.push({ c, P: l.p, P1: b4 ? b4.p : 0, tgt: u.tgt, pre: a.filter(z => z.t < ws).slice(-60).map(z => z.c), cl: a.slice(-31).map(z => z.c), e: u.e8 ? u.e8.dir : 0, ep: u.e8 ? u.e8.p : 0, s: u.snipe ? u.snipe.dir : 0, t: u.ten ? u.ten.dir : 0, tp: u.ten ? u.ten.p : 0, ch: d => Math.min(.99, Math.max(.01, supCheck(l.p, u.tgt, left, sg, d).ch)) }); }
    picks(DIR, ws, left, vs, COINS.flatMap(c => st[c].d.rounds), COINS.map(c => st[c].d.v8 && st[c].d.v8.cal), dkey, (c, t) => { const r = st[c] && st[c].d.rounds.find(x => x.t === t); return r ? r.up : null; }).then(x => { if (x) meNew = true; }, e => console.log('Top Pick record error:', e.message));
    shot(DIR, ws, vs, dkey).then(x => { if (x) meNew = true; }, e => console.log('2x Sniper error:', e.message));
    dips(DIR, ws, left, vs, live(ws), done(), dkey).then(x => { if (x) meNew = true; }, e => console.log('Drop alert error:', e.message));
    practice(DIR, ws, left, vs, COINS.flatMap(c => st[c].d.rounds), COINS.map(c => st[c].d.v8 && st[c].d.v8.cal)).then(x => { if (x) meNew = true; }, e => console.log('practice error:', e.message)); } catch (e) { console.log('practice error:', e.message); }
  for (const c of COINS) kalshi(c).catch(() => {});
  if (Date.now()-meAt > 120000) { meAt = Date.now(); meTick(DIR, meCalls).then(x => { if (x) meNew = true; }, () => {}); }
  if (meNew) { ev = true; meNew = false; }
  if (ev || Date.now()-lastPush > 300000) { for (const c of COINS) save(st[c]); push('tracker ' + new Date().toISOString()); lastPush = Date.now(); }
  await sleep(Math.max(1000, 10000-(Date.now()-t)));
}
for (const c of COINS) save(st[c]);
push('tracker ' + new Date().toISOString());
console.log('Run finished, next run picks up where this left off.');
