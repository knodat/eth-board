// One-time look-back: finished rounds, Kalshi's public minute prices, and 1-minute coin prices. Read only, no keys.
import fs from 'node:fs'; import zlib from 'node:zlib';
import { ticker } from './practice.mjs';
const K = 'https://external-api.kalshi.com/trade-api/v2', W = 900000, DAYS = 40, COINS = ['BTC', 'ETH', 'XRP', 'SOL'];
const sleep = ms => new Promise(r => setTimeout(r, ms)), notes = []; const note = s => { console.log(s); notes.push(s); };
fs.mkdirSync('out', { recursive: true });
async function j(u, tries = 5) { for (let i = 0; ; i++) { try { const r = await fetch(u, { headers: { 'User-Agent': 'sniper-tracker' }, signal: AbortSignal.timeout(20000) }); if (r.status === 429) { await sleep(1500*(i+1)); throw new Error('429'); } if (!r.ok) throw new Error(r.status+' '+(await r.text()).slice(0, 200)); return await r.json(); } catch (e) { if (i >= tries || /^4(00|04)/.test(e.message)) throw e; await sleep(400*(i+1)); } } }
const end = Math.floor(Date.now()/W)*W-2*W, start = end-DAYS*96*W, P = {}, M = {};
const num = (o, k) => { if (!o) return null; const d = o[k+'_dollars']; if (d != null) return +d; const v = o[k]; return v == null ? null : typeof v === 'string' ? +v : v > 1 ? v/100 : v; };
const put = (c, ws, cs) => { const r = P[c][ws] = Array(15).fill(0); for (const x of cs || []) { const i = Math.round((x.end_period_ts*1000-ws)/60000)-1; if (i < 0 || i > 14) continue; const b = num(x.yes_bid, 'close'), a = num(x.yes_ask, 'close'), q = num(x.yes_ask, 'low'), h = num(x.yes_bid, 'high'); r[i] = [b, a, h, q, +(x.volume_fp ?? x.volume ?? 0)]; } };
for (const c of COINS) { M[c] = {}; P[c] = {}; let cur = '', n = 0;
  for (let p = 0; p < 40; p++) { const r = await j(`${K}/markets?series_ticker=KX${c}15M&status=settled&limit=1000&min_close_ts=${start/1000}&max_close_ts=${end/1000+900}${cur ? '&cursor='+cur : ''}`);
    for (const m of r.markets || []) { const ws = Date.parse(m.close_time)-W; M[c][ws] = [m.ticker, +m.floor_strike || 0, m.result === 'yes' ? 1 : m.result === 'no' ? 0 : -1]; n++; if (n === 1) fs.writeFileSync(`out/sample-market-${c}.json`, JSON.stringify(m, null, 1)); }
    cur = r.cursor; if (!cur) break; }
  note(`${c}: ${n} finished markets`); }
let batch = true, done = 0, bad = 0;
const jobs = []; for (const c of COINS) for (const ws of Object.keys(M[c]).map(Number).sort((a, b) => a-b)) jobs.push([c, ws]);
jobs.sort((a, b) => a[1]-b[1]);
for (let i = 0; i < jobs.length; i += 80) { const g = jobs.slice(i, i+80); if (!batch) break;
  try { const s = g[0][1]/1000, e = g.at(-1)[1]/1000+900, r = await j(`${K}/markets/candlesticks?market_tickers=${g.map(([c, w]) => M[c][w][0]).join(',')}&start_ts=${s}&end_ts=${e}&period_interval=1`);
    if (i === 0) fs.writeFileSync('out/sample-candles.json', JSON.stringify(r.markets?.[0], null, 1)?.slice(0, 4000) || JSON.stringify(r).slice(0, 2000));
    const by = Object.fromEntries((r.markets || []).map(m => [m.market_ticker || m.ticker, m.candlesticks])); for (const [c, w] of g) { const cs = by[M[c][w][0]]; if (cs && cs.length) { put(c, w, cs); done++; } } await sleep(150);
  } catch (e) { note(`batch ${i}: ${e.message}`); if (i === 0) batch = false; } }
note(`batch got ${done} of ${jobs.length}`);
const miss = jobs.filter(([c, w]) => !P[c][w]).reverse(); let at = 0, tStop = Date.now()+60*60000;
await Promise.all([1, 2, 3, 4, 5, 6].map(async () => { while (at < miss.length && Date.now() < tStop) { const [c, w] = miss[at++]; try { const r = await j(`${K}/series/KX${c}15M/markets/${M[c][w][0]}/candlesticks?start_ts=${w/1000}&end_ts=${w/1000+900}&period_interval=1`); put(c, w, r.candlesticks); done++; if (done === 1) fs.writeFileSync('out/sample-candles.json', JSON.stringify(r, null, 1).slice(0, 4000)); } catch (e) { if (bad++ < 5) note(`${M[c][w][0]}: ${e.message}`); } await sleep(350); } }));
note(`prices for ${done} of ${jobs.length}, ${bad} failed`);
const X = {};
for (const c of COINS) { const o = {}; for (let t = start-6*3600000; t < end+W; t += 300*60000) { const e = Math.min(end+W, t+300*60000)-60000; try { for (const x of await j(`https://api.exchange.coinbase.com/products/${c}-USD/candles?granularity=60&start=${new Date(t).toISOString()}&end=${new Date(e).toISOString()}`)) o[x[0]*1000] = [x[3], x[2], x[1], x[4], +(+x[5]).toPrecision(4)]; } catch (e) { note(`${c} candles: ${e.message}`); } await sleep(160); }
  X[c] = o; note(`${c}: ${Object.keys(o).length} minutes`); }
fs.writeFileSync('out/data.json.gz', zlib.gzipSync(JSON.stringify({ start, end, M, P, X }))); fs.writeFileSync('out/notes.txt', notes.join('\n'));
