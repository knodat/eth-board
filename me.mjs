// My Trades: reads the owner's own Kalshi results and saves them LOCKED (encrypted) to data/me.json.
// Needs three GitHub Actions secrets: KALSHI_KEY_ID, KALSHI_PRIVATE_KEY, BOARD_PASSCODE.
// It only ever sends GET requests, and it refuses to run with a key that is allowed to trade or move money.
// Workflow logs are public, so amounts, trades and keys are never printed.
import fs from 'node:fs';
import crypto from 'node:crypto';

const HOST = process.env.KALSHI_HOST || 'https://external-api.kalshi.com', API = '/trade-api/v2', W = 900000, DAY = 86400000, KEEP = 30, ITER = 600000;
const MON = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const NYF = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/* secrets pasted on a phone can lose their line breaks, so rebuild the key text */
export function fixPem(s) { s = String(s || '').replace(/\\n/g, '\n').trim(); const m = s.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/); if (!m) return s;
  return `-----BEGIN ${m[1]}-----\n${m[2].replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${m[1]}-----\n`; }
export function sign(key, ts, method, path) { const msg = Buffer.from(ts + method + path.split('?')[0]);
  return (key.asymmetricKeyType === 'ed25519' ? crypto.sign(null, msg, key) : crypto.sign('sha256', msg, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })).toString('base64'); }
async function get(a, path) { const c = new AbortController(), t = setTimeout(() => c.abort(), 10000), ts = String(Date.now()), p = API + path;
  try { const r = await fetch(HOST + p, { signal: c.signal, headers: { 'KALSHI-ACCESS-KEY': a.id, 'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sign(a.key, ts, 'GET', p) } });
    if (!r.ok) { const e = new Error('Kalshi answered ' + r.status); e.code = r.status; throw e; } return await r.json(); } finally { clearTimeout(t); } }
async function all(a, path, k) { const out = []; let cur = ''; for (let i = 0; i < 40; i++) { const d = await get(a, `${path}&limit=1000${cur ? '&cursor=' + encodeURIComponent(cur) : ''}`); out.push(...(d[k] || [])); cur = d.cursor; if (!cur) return out; } throw new Error('too many pages'); }

/* KXETH15M-26DEC251745-45 -> coin and the start of that round. The name holds the closing time in New York. */
export function parse(tk) { const m = /^KX(BTC|ETH|XRP|SOL)15M-(\d\d)([A-Z]{3})(\d\d)(\d\d)(\d\d)-/.exec(tk || ''); if (!m) return null; const mo = MON.indexOf(m[3]); if (mo < 0) return null;
  for (const off of [4, 5]) { const t = Date.UTC(2000 + +m[2], mo, +m[4], +m[5] + off, +m[6]), q = {}; for (const x of NYF.formatToParts(new Date(t))) q[x.type] = x.value; if (q.day === m[4] && q.hour === m[5] && q.minute === m[6]) return { coin: m[1], t: t - W }; } return null; }

/* Money per round, counted in Yes contracts: buying No at (1-p) is the same as selling Yes at p. Early sells are included. */
export function trades(fills, sets, calls, from) { const R = {}, V = new Map(sets.map(s => [s.ticker, s.market_result === 'yes' ? 1 : s.market_result === 'no' ? 0 : s.value != null ? s.value / 100 : null]));
  for (const f of [...fills].sort((a, b) => Date.parse(a.created_time) - Date.parse(b.created_time))) { const tk = f.ticker || f.market_ticker, i = parse(tk); if (!i || i.t < from) continue;
    const y = f.outcome_side === 'yes', n = +f.count_fp, p = +f.yes_price_dollars; if (!(n > 0) || !(p >= 0)) continue;
    const r = R[tk] || (R[tk] = { tk, ...i, side: y ? 1 : -1, pos: 0, cash: 0, fee: 0, inN: 0, inC: 0 });
    if ((y ? 1 : -1) === r.side) { r.inN += n; r.inC += n * (y ? p : 1 - p); }
    r.pos += y ? n : -n; r.cash += y ? -n * p : n * p; r.fee += +f.fee_cost || 0; }
  return Object.values(R).map(r => { const flat = Math.abs(r.pos) < .005, v = V.get(r.tk), done = flat || v != null;
    return { tk: r.tk, c: r.coin, t: r.t, s: r.side, x: r.inC > 0 ? +(r.inN / r.inC).toFixed(2) : null, in: +r.inC.toFixed(2), pl: done ? +(r.cash + (flat ? 0 : r.pos * v) - r.fee).toFixed(2) : null, fee: +r.fee.toFixed(2), sold: flat ? 1 : 0, k: calls(r.coin, r.t) || null }; }).sort((a, b) => b.t - a.t); }

export function lock(code, obj, salt) { salt = salt || crypto.randomBytes(16); if (lock.c !== code + salt.toString('hex')) { lock.k = crypto.pbkdf2Sync(code, salt, ITER, 32, 'sha256'); lock.c = code + salt.toString('hex'); }
  const iv = crypto.randomBytes(12), e = crypto.createCipheriv('aes-256-gcm', lock.k, iv), b = Buffer.concat([e.update(JSON.stringify(obj), 'utf8'), e.final(), e.getAuthTag()]);
  return { status: 'on', v: 1, iter: ITER, salt: salt.toString('base64'), iv: iv.toString('base64'), box: b.toString('base64') }; }
export function unlock(code, d) { const k = crypto.pbkdf2Sync(code, Buffer.from(d.salt, 'base64'), d.iter, 32, 'sha256'), b = Buffer.from(d.box, 'base64'), x = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(d.iv, 'base64')); x.setAuthTag(b.subarray(-16));
  return JSON.parse(Buffer.concat([x.update(b.subarray(0, -16)), x.final()]).toString('utf8')); }

let busy = false, seen = null, salt = null, last = '', checked = false, stopped = false;
/* calls(coin, roundStart) -> [8-min, 10-min, sniper] directions, or null. Returns true when there is something new to save. */
export async function meTick(dir, calls) { if (busy || stopped) return false; busy = true; const file = `${dir}/me.json`;
  const say = st => { let o = null; try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {} if (o && o.status === st) return false; fs.writeFileSync(file, JSON.stringify({ status: st })); return true; };
  try { const id = (process.env.KALSHI_KEY_ID || '').trim(), pem = process.env.KALSHI_PRIVATE_KEY || '', code = (process.env.BOARD_PASSCODE || '').trim();
    if (!id && !pem && !code) { stopped = true; return say('off'); } if (!id || !pem || !code) { stopped = true; return say('missing'); } if (code.length < 10) { stopped = true; return say('short'); }
    const a = { id }; try { a.key = crypto.createPrivateKey(fixPem(pem)); } catch (e) { stopped = true; return say('badkey'); }
    if (!checked) { const l = await get(a, '/api_keys'), me = (l.api_keys || []).find(k => k.api_key_id === id); if (!me || !Array.isArray(me.scopes)) { stopped = true; return say('unknown'); }
      if (!me.scopes.length || me.scopes.some(s => !/^read(::|$)/.test(s))) { stopped = true; console.log('My Trades: this key can trade, so it was not used'); return say('canwrite'); } checked = true; }
    if (!seen) { seen = {}; try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); if (o.box) { for (const x of unlock(code, o).trades || []) if (x.k) seen[x.tk] = x.k; salt = Buffer.from(o.salt, 'base64'); } } catch (e) {} salt = salt || crypto.randomBytes(16); }
    const from = Date.now() - KEEP * DAY, ts = Math.floor((from - W) / 1000), [f, s, b] = await Promise.all([all(a, `/portfolio/fills?min_ts=${ts}`, 'fills'), all(a, `/portfolio/settlements?min_ts=${ts}`, 'settlements'), get(a, '/portfolio/balance')]), bal = b.balance >= 0 ? +(b.balance / 100).toFixed(2) : null;
    const t = trades(f, s, calls, from); for (const x of t) { if (seen[x.tk]) x.k = x.k ? x.k.map((q, i) => q || seen[x.tk][i]) : seen[x.tk]; if (x.k) seen[x.tk] = x.k; }
    const sig = JSON.stringify([t, bal]); if (sig === last) return false; last = sig; fs.writeFileSync(file, JSON.stringify(lock(code, { at: Date.now(), bal, trades: t }, salt))); console.log('My Trades: updated'); return true;
  } catch (e) { console.log('My Trades: ' + (e.code ? 'Kalshi answered ' + e.code : 'could not update, will retry')); if (e.code === 401 || e.code === 403) { stopped = true; return say('denied'); } return false; } finally { busy = false; } }
