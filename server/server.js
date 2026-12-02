'use strict';
/* MDF Program 2027 server: serves the landing page, the public registration API,
   the email-verification + hold flow, and the admin dashboard API. No framework, no database. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStore } = require('./store');
const { createMailer } = require('./mailer');
const { createEmails, esc, money, fmt } = require('./emails');

const ROOT = path.resolve(__dirname, '..');

/* ── env ── */
(function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();
const env = process.env;
const PORT = Number(env.PORT || 8000);
const BASE_URL = (env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DATA_DIR = path.resolve(ROOT, env.DATA_DIR || 'data');
// One dashboard account, tied to the Marcom mailbox: every sign-in, password reset/change and settings change needs a code sent there.
const ADMIN_EMAIL = (env.ADMIN_EMAIL || 'marcom@matbao.com').toLowerCase();

const store = createStore(path.join(DATA_DIR, 'db.json'));
const db = store.db;
// Account record lives in the data file (never in the repo or env). No password until one is set through "Forgot password".
db.auth = db.auth || {};
if (!db.auth.secret) { db.auth.secret = crypto.randomBytes(32).toString('hex'); store.save(); }
const SESSION_SECRET = env.SESSION_SECRET || db.auth.secret;
const mailer = createMailer(env, path.join(DATA_DIR, 'outbox'));
const emails = createEmails(ROOT, BASE_URL, env.EMAIL_ASSET_URL);

const PLAN_KEYS = ['silver', 'gold', 'diamond'];
const { createOutreach } = require('./outreach');
const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail|qq|163|126|mail|gmx|yandex|zoho)\./i;
const ACTIVE = ['on_hold', 'confirmed'];

/* ── helpers ── */
const now = () => Date.now();
const iso = (t) => new Date(t).toISOString();
const token = () => crypto.randomBytes(24).toString('base64url');
const domainOf = (email) => String(email).split('@')[1].toLowerCase();

function programState(s) {
  const t = now();
  if (t < Date.parse(s.program.startAt)) return 'upcoming';
  if (t > Date.parse(s.program.endAt)) return 'closed';
  return 'open';
}
function availability() {
  const out = {};
  for (const k of PLAN_KEYS) {
    const p = db.settings.plans[k];
    const regs = db.registrations.filter((r) => r.plan === k);
    const confirmed = regs.filter((r) => r.status === 'confirmed').length;
    const onHold = regs.filter((r) => r.status === 'on_hold').length;
    const waitlist = regs.filter((r) => r.status === 'waitlist').length;
    out[k] = { total: p.slots, confirmed, onHold, waitlist, available: Math.max(0, p.slots - confirmed - onHold), list: p.list, half: p.half };
  }
  return out;
}
function priceFor(plan, billing) {
  const s = db.settings, p = s.plans[plan];
  if (billing === 'half') return { price: p.half, earlyBird: false };
  const early = now() < Date.parse(s.program.earlyBirdUntil);
  return { price: early ? Math.round(p.list * (100 - s.program.earlyBirdPct)) / 100 : p.list, earlyBird: early };
}
function nextRef(plan) {
  let ref;
  do { ref = 'MDF27-' + plan[0].toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase(); }
  while (db.registrations.some((r) => r.ref === ref));
  return ref;
}
async function sendMail(msg, reg) {
  const entry = { at: new Date().toISOString(), tag: msg.tag, to: msg.to.join(', '), subject: msg.subject, regId: reg ? reg.id : null };
  try {
    const res = await mailer.send(msg);
    Object.assign(entry, { ok: true, provider: res.provider, id: res.id });
  } catch (e) {
    Object.assign(entry, { ok: false, error: String(e.message || e).slice(0, 300) });
    console.error('mail failed', msg.tag, e.message);
  }
  db.mailLog.unshift(entry);
  if (db.mailLog.length > 1000) db.mailLog.length = 1000;
  store.save();
  return entry.ok;
}
function flagsFor(r) {
  const f = [];
  if (FREE_MAIL.test(r.email)) f.push('Email cá nhân (không phải email công ty)');
  const sameDomain = db.registrations.filter((x) => x.id !== r.id && domainOf(x.email) === domainOf(r.email) && ['on_hold', 'confirmed', 'waitlist'].includes(x.status));
  if (sameDomain.length) f.push(`Cùng tên miền email với ${sameDomain.length} đăng ký khác`);
  return f;
}

/* ── rate limiting (in memory) ── */
const buckets = new Map();
function limited(key, max, windowMs) {
  const t = now(), b = (buckets.get(key) || []).filter((x) => t - x < windowMs);
  b.push(t); buckets.set(key, b);
  return b.length > max;
}
setInterval(() => { const t = now(); for (const [k, v] of buckets) if (!v.some((x) => t - x < 3600e3)) buckets.delete(k); }, 600e3).unref();

/* ── HTTP plumbing ── */
function clientIp(req) { return (env.TRUST_PROXY ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || ''; }
function send(res, status, body, headers) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(status, Object.assign({
    'Content-Type': isStr ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store'
  }, headers || {}));
  res.end(isStr ? body : JSON.stringify(body));
}
function readJson(req, max = 32e3) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

/* ── admin session (signed cookie) ── */
function sign(v) { return crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url'); }
function makeSession(name) { const v = Buffer.from(JSON.stringify({ n: name, a: db.auth.version || 0, e: now() + 12 * 3600e3 })).toString('base64url'); return v + '.' + sign(v); }
function readSession(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)mdf_admin=([^;]+)/);
  if (!m) return null;
  const [v, sig] = m[1].split('.');
  if (!v || !sig) return null;
  const expected = sign(v);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try { const s = JSON.parse(Buffer.from(v, 'base64url').toString()); return s.e > now() && db.auth.hash && db.auth.totp && s.a === (db.auth.version || 0) ? s : null; } catch (e) { return null; }
}
const cookieFlags = BASE_URL.startsWith('https') ? '; Secure' : '';

/* ── dashboard account: scrypt password + one-time codes by email ── */
function hashPassword(pw, salt) { return crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex'); }
function checkPassword(pw) {
  if (!db.auth.hash) return false;
  const a = Buffer.from(hashPassword(String(pw || ''), db.auth.salt), 'hex'), b = Buffer.from(db.auth.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function passwordProblem(pw) {
  pw = String(pw || '');
  if (pw.length < 12) return 'Mật khẩu cần ít nhất 12 ký tự.';
  if (pw.length > 128) return 'Mật khẩu quá dài.';
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw)) return 'Mật khẩu cần có chữ thường, chữ hoa và số.';
  if (pw.toLowerCase().includes('mdf') || pw.toLowerCase().includes('matbao')) return 'Mật khẩu không được chứa "mdf" hoặc "matbao".';
  return '';
}
function setPassword(pw, by) {
  db.auth.salt = crypto.randomBytes(16).toString('hex');
  db.auth.hash = hashPassword(pw, db.auth.salt);
  db.auth.version = (db.auth.version || 0) + 1;   // signs out every existing session
  db.auth.passwordSetAt = iso(now());
  store.audit('password set', null, by);
  store.save();
}
// Codes are kept in memory only, hashed, 10 minutes, 5 tries, one use.
const challenges = new Map();
const codeHash = (id, code) => crypto.createHmac('sha256', SESSION_SECRET).update(id + ':' + code).digest('hex');
async function sendCode(purpose, req, data) {
  const ip = clientIp(req);
  if (limited('otp:' + purpose + ':' + ip, 5, 900e3) || limited('otp-all', 30, 3600e3)) throw Object.assign(new Error('Đã gửi quá nhiều mã. Vui lòng đợi 15 phút.'), { status: 429 });
  const id = crypto.randomBytes(16).toString('base64url');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  for (const [k, c] of challenges) if (c.exp < now() || (c.purpose === purpose && c.sid && data && c.sid === data.sid)) challenges.delete(k);
  challenges.set(id, Object.assign({ purpose, hash: codeHash(id, code), exp: now() + 600e3, tries: 0 }, data || {}));
  const ok = await sendMail(emails.adminOtp(code, purpose, ip, ADMIN_EMAIL));
  if (!ok) { challenges.delete(id); throw Object.assign(new Error('Không gửi được email chứa mã. Thử lại sau.'), { status: 502 }); }
  store.audit('code sent', null, (data && data.name) || 'system', purpose);
  return id;
}
function useCode(id, code, purpose) {
  const c = challenges.get(String(id || ''));
  if (!c || c.purpose !== purpose || c.exp < now()) { challenges.delete(String(id || '')); return { error: 'Mã đã hết hạn. Vui lòng gửi lại mã mới.' }; }
  const a = Buffer.from(codeHash(id, String(code || '').replace(/\D/g, ''))), b = Buffer.from(c.hash);
  if (!crypto.timingSafeEqual(a, b)) {
    if (++c.tries >= 5) { challenges.delete(id); return { error: 'Sai mã quá 5 lần. Vui lòng gửi lại mã mới.' }; }
    return { error: 'Mã không đúng. Còn ' + (5 - c.tries) + ' lần thử.' };
  }
  challenges.delete(id);
  return { ok: true, c };
}
/* ── Authenticator (TOTP, RFC 6238: SHA-1, 30 s, 6 digits) ── */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; }
function b32decode(str) { let bits = ''; for (const ch of str.replace(/=+$/, '').toUpperCase()) { const v = B32.indexOf(ch); if (v < 0) continue; bits += v.toString(2).padStart(5, '0'); } const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function totpAt(secret, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
// Accepts the current 30-second step ±1; a step can be used once (no replay).
function totpCheck(secret, code, lastStep) {
  code = String(code || '').replace(/\D/g, '');
  if (code.length !== 6) return 0;
  const step = Math.floor(now() / 30000);
  for (const d of [0, -1, 1]) {
    const c = step + d;
    if (c > (lastStep || 0) && crypto.timingSafeEqual(Buffer.from(totpAt(secret, c)), Buffer.from(code))) return c;
  }
  return 0;
}
const recoveryHash = (c) => crypto.createHash('sha256').update(String(c).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () => { const x = b32encode(crypto.randomBytes(5)); return x.slice(0, 4) + '-' + x.slice(4, 8); });
  db.auth.recovery = codes.map(recoveryHash);
  return codes;
}
// Second factor at sign-in: an Authenticator code, or a one-time recovery code.
function secondFactor(code) {
  const raw = String(code || '').trim();
  if (/^\d{6}$/.test(raw.replace(/\s/g, ''))) {
    const step = totpCheck(db.auth.totp, raw, db.auth.totpStep);
    if (step) { db.auth.totpStep = step; store.save(); return 'totp'; }
    return '';
  }
  const h = recoveryHash(raw), i = (db.auth.recovery || []).indexOf(h);
  if (i < 0) return '';
  db.auth.recovery.splice(i, 1); store.save();
  return 'recovery';
}
const maskEmail = (e) => e.replace(/^(.)(.*)(@.*)$/, (m, a, b, c) => a + '•'.repeat(Math.min(6, b.length)) + c);

/* ── public API ── */
function publicStatus() {
  const s = db.settings;
  return {
    state: programState(s), now: iso(now()),
    program: s.program, holdHours: s.holdHours,
    plans: availability()
  };
}

async function register(req, res) {
  const ip = clientIp(req);
  if (limited('reg:' + ip, Number(env.REG_LIMIT_PER_HOUR || 10), 3600e3)) return send(res, 429, { error: 'Too many registrations from this network. Please try again later or email marcom@matbao.com.' });
  const b = await readJson(req);
  // Bot traps: hidden field must stay empty, and a human takes more than a few seconds to fill the form.
  if (b.website || (typeof b.elapsedMs === 'number' && b.elapsedMs < 4000)) return send(res, 400, { error: 'Please try again.' });
  const s = db.settings;
  const state = programState(s);
  if (state !== 'open') return send(res, 409, { error: state === 'upcoming' ? `Registration opens on ${fmt(s.program.startAt)}.` : 'Registration for MDF 2027 is closed.' });

  const cycle = (v) => (v === 'half' ? 'half' : 'annual');
  const email = String(b.email || '').trim().toLowerCase();
  const normTld = (x) => { x = String(x || '').trim().toLowerCase(); return x ? (x[0] === '.' ? x : '.' + x) : ''; };
  // New form sends items [{ tld, plan }]: one package per TLD. Older clients sent one plan + several TLDs.
  let items = Array.isArray(b.items) ? b.items.map((x) => ({ tld: normTld(x && x.tld), plan: String((x && x.plan) || ''), billing: cycle((x && x.billing) || b.billing) }))
    : (Array.isArray(b.tlds) ? b.tlds : []).map((t) => ({ tld: normTld(t), plan: String(b.plan || ''), billing: cycle(b.billing) }));
  items = items.filter((x) => x.tld || x.plan).slice(0, 5);
  const text = (v, max) => String(v || '').trim().slice(0, max);
  const errors = {};
  if (!items.length) errors.tld0 = 'Add at least one TLD.';
  const seen = {};
  items.forEach((x, i) => {
    if (!/^\.[\p{L}\p{N}-]{2,63}$/u.test(x.tld)) errors['tld' + i] = 'Enter a valid TLD, for example .cloud';
    else if (seen[x.tld]) errors['tld' + i] = 'This TLD is already in your list.';
    else if (db.registrations.some((r) => ['on_hold', 'confirmed', 'waitlist'].includes(r.status) && r.tlds.includes(x.tld) && r.email !== email))
      errors['tld' + i] = `${x.tld} is already registered in MDF 2027. Email marcom@matbao.com if this is your TLD.`;
    seen[x.tld] = 1;
    if (!PLAN_KEYS.includes(x.plan)) errors['plan' + i] = 'Choose a package for this TLD.';
  });
  if (text(b.registry, 120).length < 2) errors.registry = 'Enter your registry or company name.';
  if (text(b.contactName, 80).length < 2) errors.contactName = 'Enter the contact person.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) errors.email = 'Enter a valid work email.';
  if (b.consent !== true) errors.consent = 'Please confirm to reserve your slots.';
  if (Object.keys(errors).length) return send(res, 400, { error: 'Please check the highlighted fields.', fields: errors });

  // Same person sending the same TLDs again while the first link is still valid: resend instead of creating duplicates.
  const pending = db.registrations.filter((r) => r.status === 'unverified' && r.email === email && items.some((x) => r.tlds.includes(x.tld)));
  if (pending.length) {
    if (limited('resend:' + email, 1, 600e3)) return send(res, 429, { error: 'We already sent a confirmation link to this email. Check your inbox (and spam folder).' });
    const group = db.registrations.filter((r) => r.verifyToken === pending[0].verifyToken);
    await sendMail(emails.verifyGroup(group, s), group[0]);
    return send(res, 200, { items: group.map((r) => ({ ref: r.ref, tld: r.tlds[0], plan: r.plan })), email, verifyExpiresAt: group[0].verifyExpiresAt, resent: true });
  }
  // Cap active packages per organisation (email domain), so one sender cannot lock every slot.
  const activeForDomain = db.registrations.filter((r) => ACTIVE.includes(r.status) && domainOf(r.email) === domainOf(email)).length;
  if (activeForDomain + items.length > s.maxActivePerDomain) return send(res, 409, { error: `Your organisation can hold up to ${s.maxActivePerDomain} packages in MDF 2027 (currently ${activeForDomain}). Please email marcom@matbao.com to book more.` });

  const groupId = crypto.randomUUID(), verifyToken = token(), at = iso(now()), verifyExpiresAt = iso(now() + s.verifyHours * 3600e3);
  const group = items.map((x) => {
    const billing = x.billing, { price, earlyBird } = priceFor(x.plan, billing);
    return {
      id: crypto.randomUUID(), ref: nextRef(x.plan), groupId, status: 'unverified',
      plan: x.plan, billing, price, earlyBird,
      registry: text(b.registry, 120), tlds: [x.tld], contactName: text(b.contactName, 80), jobTitle: text(b.jobTitle, 80),
      email, phone: text(b.phone, 40), participated2026: b.participated2026 === true, notes: text(b.notes, 1000),
      createdAt: at, verifyToken, verifyExpiresAt,
      obligationToken: token(), ip, userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
      payment: 'unpaid', contractSigned: false, internalNote: '', history: [{ at, by: 'registry', action: 'submitted' + (items.length > 1 ? ` (${items.length} TLDs)` : '') }]
    };
  });
  group.forEach((r) => { db.registrations.push(r); store.audit('submitted', r.id, 'registry', `${r.registry} · ${r.tlds[0]} · ${r.plan}`); });
  const ok = await sendMail(emails.verifyGroup(group, s), group[0]);
  if (!ok) {
    db.registrations = db.registrations.filter((x) => x.groupId !== groupId); store.save();
    return send(res, 502, { error: 'We could not send the confirmation email. Please try again or contact marcom@matbao.com.' });
  }
  store.save();
  send(res, 200, { items: group.map((r) => ({ ref: r.ref, tld: r.tlds[0], plan: r.plan })), email, verifyExpiresAt });
}

function page(title, heading, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Mat Bao MDF 2027</title>
<link rel="stylesheet" href="/css/fonts.css"><style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;box-sizing:border-box;font-family:Poppins,Arial,sans-serif;color:#fff;
background:#060a26 url(/images/background.jpg) center 74%/cover no-repeat}
body::before{content:'';position:fixed;inset:0;backdrop-filter:blur(10px);background:rgba(3,6,24,.55)}
.card{position:relative;max-width:560px;width:100%;padding:32px 28px;border-radius:18px;background:rgba(10,16,53,.82);border:1px solid rgba(127,231,255,.35);box-shadow:0 30px 80px rgba(0,0,0,.5)}
h1{margin:0 0 10px;font-size:26px;line-height:34px;color:#7fe7ff}p{margin:0 0 12px;line-height:24px;color:rgba(255,255,255,.88)}b{color:#fff}
.tag{display:inline-block;margin-bottom:14px;font-size:12px;letter-spacing:2px;color:#7fe7ff;font-weight:600}
a.btn{display:inline-block;margin-top:10px;padding:12px 20px;border-radius:8px;background:linear-gradient(90deg,#22d3ee,#4f6bff);color:#fff;font-weight:700;text-decoration:none}
</style></head><body><main class="card"><div class="tag">MAT BAO · MDF PROGRAM 2027</div><h1>${heading}</h1>${body}<a class="btn" href="/">Back to the MDF 2027 page</a></main></body></html>`;
}

async function verify(req, res, url) {
  const t = url.searchParams.get('t') || '';
  const group = db.registrations.filter((x) => x.verifyToken === t);
  if (!group.length) return send(res, 404, page('Link not found', 'This link is not valid', '<p>The confirmation link is incorrect or has been replaced by a newer one. Please use the latest email we sent, or register again.</p>'));
  const s = db.settings, r0 = group[0];
  group.forEach((r) => { if (r.status === 'unverified' && now() > Date.parse(r.verifyExpiresAt)) r.status = 'expired'; });
  if (group.every((r) => r.status === 'expired')) { store.save(); return send(res, 410, page('Link expired', 'This link has expired', `<p>Registration <b>${esc(group.map((r) => r.ref).join(', '))}</b> was not confirmed within ${s.verifyHours} hours, so no slot was held. Please register again on the MDF 2027 page.</p>`)); }
  const fresh = group.filter((r) => r.status === 'unverified');
  if (fresh.length) {
    const at = iso(now());
    for (const r of fresh) {   // in order, so a registry booking 2 Gold with 1 free slot gets 1 hold + 1 waitlist
      r.verifiedAt = at;
      if (availability()[r.plan].available > 0) { r.status = 'on_hold'; r.holdUntil = iso(now() + s.holdHours * 3600e3); }
      else r.status = 'waitlist';
      r.history.push({ at, by: 'registry', action: 'email verified → ' + r.status });
      store.audit('verified', r.id, 'registry', r.status);
    }
    store.save();
    await sendMail(emails.receivedGroup(fresh, s), r0);
    await sendMail(emails.teamNewGroup(fresh, s, flagsFor(r0)), r0);
  }
  const label = { on_hold: 'On hold, Mat Bao confirms within ' + s.holdHours + ' hours', waitlist: 'Waitlist, all slots reserved', confirmed: 'Confirmed', rejected: 'Not confirmed', cancelled: 'Cancelled', expired: 'Expired' };
  const rows = group.map((r) => `<li><b>${esc(r.tlds[0])}</b> · ${esc(r.plan.toUpperCase())} · ${esc(r.ref)}<br><span style="color:#7fe7ff">${esc(label[r.status] || r.status)}</span></li>`).join('');
  const held = group.filter((r) => r.status === 'on_hold');
  const heading = held.length ? (group.length > 1 ? 'Your slots are on hold' : 'Your slot is on hold') : group.some((r) => r.status === 'waitlist') ? 'You are on the waitlist' : 'Registration status';
  send(res, 200, page('Registration status', heading, `<p>Thank you, ${esc(r0.contactName)}. Here is the status of your registration:</p><ul style="padding-left:18px;line-height:24px">${rows}</ul>` +
    (held.length ? `<p>The Mat Bao team will confirm by <b>${esc(fmt(held[0].holdUntil))}</b> and contact you about the next steps.</p>` : '')));
}

function obligationPage(req, res, tok) {
  const r = db.registrations.find((x) => x.obligationToken === tok && x.status === 'confirmed');
  if (!r) return send(res, 404, page('Not found', 'Document not available', '<p>This Registrar Obligation is not available. It is published once the package is confirmed.</p>'));
  send(res, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Registrar Obligation ${esc(r.ref)}</title>
<style>body{margin:0;background:#eef1fb;font-family:Arial,Helvetica,sans-serif;color:#1b2347}main{max-width:760px;margin:24px auto;padding:36px 40px;background:#fff;border-radius:12px}
.bar{max-width:760px;margin:24px auto 0;display:flex;justify-content:flex-end}button{padding:10px 18px;border:0;border-radius:8px;background:#0b1440;color:#fff;font-weight:700;cursor:pointer}
@media print{body{background:#fff}.bar{display:none}main{margin:0;padding:0}}@media(max-width:600px){main{padding:22px 18px;margin:12px}}</style></head>
<body><div class="bar"><button onclick="window.print()">Save as PDF / Print</button></div><main>${emails.obligationHtml(r, true)}
<p style="margin-top:24px;font-size:12px;color:#6b7395">This document lists Mat Bao's obligations under the MDF Program 2027 and is intended to be attached to the agreement between the Registry and Mat Bao. Confirmed on ${esc(fmt(r.confirmedAt))}.</p></main></body></html>`);
}

/* ── admin API ── */
function stats() {
  const regs = db.registrations;
  const sum = (arr) => arr.reduce((a, r) => a + r.price, 0);
  const byStatus = {};
  for (const r of regs) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const confirmed = regs.filter((r) => r.status === 'confirmed');
  const byPlan = {};
  for (const k of PLAN_KEYS) {
    const c = confirmed.filter((r) => r.plan === k), h = regs.filter((r) => r.plan === k && r.status === 'on_hold');
    byPlan[k] = { confirmedValue: sum(c), onHoldValue: sum(h) };
  }
  return {
    byStatus, byPlan,
    confirmedValue: sum(confirmed), onHoldValue: sum(regs.filter((r) => r.status === 'on_hold')),
    paidValue: sum(confirmed.filter((r) => r.payment === 'paid')), invoicedValue: sum(confirmed.filter((r) => r.payment === 'invoiced')),
    earlyBirdDiscount: confirmed.filter((r) => r.earlyBird).reduce((a, r) => a + (db.settings.plans[r.plan].list - r.price), 0)
  };
}
const publicReg = (r) => { const { verifyToken, obligationToken, ...rest } = r; return Object.assign(rest, { obligationUrl: r.status === 'confirmed' ? emails.obligationLink(r) : null, flags: flagsFor(r) }); };

async function adminAction(req, res, id, who) {
  const r = db.registrations.find((x) => x.id === id);
  if (!r) return send(res, 404, { error: 'Registration not found.' });
  const b = await readJson(req);
  const s = db.settings, act = b.action, note = String(b.note || '').slice(0, 500);
  const log = (action) => { r.history.push({ at: iso(now()), by: who, action, note }); store.audit(action, r.id, who, note); };
  const bad = (m) => send(res, 409, { error: m });

  if (act === 'confirm') {
    if (r.status !== 'on_hold') return bad('Only registrations on hold can be confirmed.');
    r.status = 'confirmed'; r.confirmedAt = iso(now()); r.confirmedBy = who; log('confirmed');
    store.save(); await sendMail(emails.confirmed(r, s), r);
  } else if (act === 'reject') {
    if (!['unverified', 'on_hold', 'waitlist'].includes(r.status)) return bad('This registration cannot be rejected.');
    const notify = r.status !== 'unverified';
    r.status = 'rejected'; log('rejected'); store.save();
    if (notify && b.notify !== false) await sendMail(emails.released(r, s, note), r);
  } else if (act === 'cancel') {
    if (r.status !== 'confirmed') return bad('Only confirmed registrations can be cancelled.');
    r.status = 'cancelled'; log('cancelled'); store.save();
    if (b.notify) await sendMail(emails.released(r, s, note), r);
  } else if (act === 'promote') {
    if (r.status !== 'waitlist') return bad('Only waitlisted registrations can be moved to on hold.');
    if (availability()[r.plan].available < 1) return bad('No free slot in this package. Increase slots or release a hold first.');
    r.status = 'on_hold'; r.holdUntil = iso(now() + s.holdHours * 3600e3); r.overdueNotified = false; log('promoted from waitlist');
    store.save(); await sendMail(emails.promoted(r, s), r);
  } else if (act === 'resend') {
    const map = { unverified: 'verify', on_hold: 'received', waitlist: 'waitlist', confirmed: 'confirmed' };
    if (!map[r.status]) return bad('Nothing to resend for this status.');
    if (r.status === 'unverified') { r.verifyExpiresAt = iso(now() + s.verifyHours * 3600e3); }
    log('resent ' + map[r.status] + ' email'); store.save();
    if (r.status === 'unverified') { const g = db.registrations.filter((x) => x.verifyToken === r.verifyToken && x.status === 'unverified'); g.forEach((x) => { x.verifyExpiresAt = r.verifyExpiresAt; }); await sendMail(emails.verifyGroup(g, s), r); }
    else await sendMail(emails[map[r.status]](r, s), r);
  } else if (act === 'update') {
    if (['unpaid', 'invoiced', 'paid'].includes(b.payment)) r.payment = b.payment;
    if (typeof b.contractSigned === 'boolean') r.contractSigned = b.contractSigned;
    if (typeof b.internalNote === 'string') r.internalNote = b.internalNote.slice(0, 2000);
    if (typeof b.price === 'number' && b.price >= 0 && b.price < 1e6) r.price = b.price;
    log('updated'); store.save();
  } else return send(res, 400, { error: 'Unknown action.' });
  send(res, 200, { ok: true, registration: publicReg(r) });
}

function updateSettings(b, who) {
  const s = db.settings;
  const d = (v) => (v && !isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  if (b.program) {
    for (const k of ['startAt', 'endAt', 'earlyBirdUntil']) if (d(b.program[k])) s.program[k] = d(b.program[k]);
    if (Number.isFinite(b.program.earlyBirdPct) && b.program.earlyBirdPct >= 0 && b.program.earlyBirdPct <= 50) s.program.earlyBirdPct = b.program.earlyBirdPct;
  }
  if (b.plans) for (const k of PLAN_KEYS) {
    const p = b.plans[k]; if (!p) continue;
    for (const f of ['list', 'half', 'slots']) if (Number.isFinite(p[f]) && p[f] >= 0 && p[f] < 1e6) s.plans[k][f] = f === 'slots' ? Math.floor(p[f]) : p[f];
  }
  for (const f of ['holdHours', 'verifyHours', 'maxActivePerDomain']) if (Number.isFinite(b[f]) && b[f] > 0 && b[f] < 1000) s[f] = Math.floor(b[f]);
  if (Array.isArray(b.teamEmails)) s.teamEmails = b.teamEmails.map((e) => String(e).trim()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)).slice(0, 20);
  if (typeof b.replyTo === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.replyTo)) s.replyTo = b.replyTo;
  store.audit('settings updated', null, who); store.save();
}

function csv() {
  const cols = ['ref', 'status', 'plan', 'billing', 'price', 'earlyBird', 'registry', 'tlds', 'contactName', 'jobTitle', 'email', 'phone', 'participated2026', 'payment', 'contractSigned', 'createdAt', 'verifiedAt', 'holdUntil', 'confirmedAt', 'confirmedBy', 'notes', 'internalNote'];
  const cell = (v) => { let s = Array.isArray(v) ? v.join(' ') : String(v == null ? '' : v); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  return '﻿' + [cols.join(',')].concat(db.registrations.map((r) => cols.map((c) => cell(r[c])).join(','))).join('\r\n');
}

let outreach = null;
const getOutreach = () => outreach || (outreach = createOutreach({ root: ROOT, dataDir: DATA_DIR, baseUrl: BASE_URL, db, store, availability }));

async function admin(req, res, url) {
  const p = url.pathname;
  const sessCookie = (v) => ({ 'Set-Cookie': `mdf_admin=${v}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${v ? 43200 : 0}${cookieFlags}` });
  if (req.method === 'POST' && req.headers['x-mdf-admin'] !== '1') return send(res, 403, { error: 'Missing header.' });
  if (p === '/admin/api/account' && req.method === 'GET') return send(res, 200, { email: maskEmail(ADMIN_EMAIL), hasPassword: !!db.auth.hash, hasTotp: !!db.auth.totp });
  // Sign-in: password, then the Authenticator app (mandatory). First sign-in links the app, which also needs a code from the Marcom mailbox.
  if (p === '/admin/api/login' && req.method === 'POST') {
    if (limited('login:' + clientIp(req), 10, 900e3)) return send(res, 429, { error: 'Sai quá nhiều lần. Vui lòng đợi 15 phút.' });
    const b = await readJson(req);
    const name = String(b.name || '').trim().slice(0, 40);
    if (!db.auth.hash) return send(res, 409, { error: 'Chưa đặt mật khẩu. Bấm "Quên / đặt mật khẩu" để nhận mã qua email.' });
    if (!name || !checkPassword(b.password)) { store.audit('login failed', null, name || '?', clientIp(req)); return send(res, 401, { error: 'Sai tên hoặc mật khẩu.' }); }
    if (db.auth.totp) {
      const id = crypto.randomBytes(16).toString('base64url');
      challenges.set(id, { purpose: 'login-totp', name, exp: now() + 300e3, tries: 0 });
      return send(res, 200, { step: 'totp', challenge: id });
    }
    const secret = b32encode(crypto.randomBytes(20));
    const challenge = await sendCode('enroll', req, { name, secret });
    const label = encodeURIComponent('Mat Bao MDF 2027:' + ADMIN_EMAIL);
    return send(res, 200, { step: 'enroll', challenge, email: maskEmail(ADMIN_EMAIL), secret, otpauth: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Mat Bao MDF 2027')}&algorithm=SHA1&digits=6&period=30` });
  }
  if (p === '/admin/api/login/verify' && req.method === 'POST') {
    if (limited('otpv:' + clientIp(req), 20, 900e3)) return send(res, 429, { error: 'Thử quá nhiều lần. Vui lòng đợi 15 phút.' });
    const b = await readJson(req);
    const c = challenges.get(String(b.challenge || ''));
    if (!c || c.purpose !== 'login-totp' || c.exp < now() || !db.auth.totp) { challenges.delete(String(b.challenge || '')); return send(res, 401, { error: 'Phiên đăng nhập đã hết hạn. Vui lòng nhập lại mật khẩu.', restart: true }); }
    const how = secondFactor(b.code);
    if (!how) {
      if (++c.tries >= 5) { challenges.delete(b.challenge); store.audit('login failed', null, c.name, '2FA'); return send(res, 401, { error: 'Sai mã quá 5 lần. Vui lòng nhập lại mật khẩu.', restart: true }); }
      return send(res, 401, { error: 'Mã Authenticator không đúng. Còn ' + (5 - c.tries) + ' lần thử.' });
    }
    challenges.delete(b.challenge);
    store.audit('login', null, c.name, how === 'recovery' ? 'mã khôi phục · còn ' + db.auth.recovery.length : clientIp(req));
    return send(res, 200, { ok: true, name: c.name, recoveryLeft: db.auth.recovery.length }, sessCookie(makeSession(c.name)));
  }
  if (p === '/admin/api/login/enroll' && req.method === 'POST') {
    if (limited('otpv:' + clientIp(req), 20, 900e3)) return send(res, 429, { error: 'Thử quá nhiều lần. Vui lòng đợi 15 phút.' });
    const b = await readJson(req);
    const pending = challenges.get(String(b.challenge || ''));
    if (!pending || pending.purpose !== 'enroll' || !pending.secret) return send(res, 401, { error: 'Phiên đã hết hạn. Vui lòng đăng nhập lại.', restart: true });
    const step = totpCheck(pending.secret, b.totp, 0);
    if (!step) return send(res, 401, { error: 'Mã Authenticator không đúng. Kiểm tra giờ trên điện thoại rồi thử lại.' });
    const r = useCode(b.challenge, b.code, 'enroll');
    if (r.error) return send(res, 401, { error: r.error, restart: /hết hạn|quá 5/.test(r.error) });
    db.auth.totp = r.c.secret; db.auth.totpStep = step; db.auth.totpAt = iso(now());
    const codes = newRecoveryCodes(); store.save();
    store.audit('authenticator linked', null, r.c.name);
    return send(res, 200, { ok: true, name: r.c.name, recoveryCodes: codes }, sessCookie(makeSession(r.c.name)));
  }
  // Forgot password: code from the Marcom mailbox + the Authenticator (or a recovery code) once the app is linked.
  if (p === '/admin/api/forgot' && req.method === 'POST') {
    const b = await readJson(req);
    return send(res, 200, { challenge: await sendCode('reset', req, { name: String(b.name || '').trim().slice(0, 40) || 'reset' }), email: maskEmail(ADMIN_EMAIL), needTotp: !!db.auth.totp });
  }
  if (p === '/admin/api/forgot/reset' && req.method === 'POST') {
    if (limited('otpv:' + clientIp(req), 20, 900e3)) return send(res, 429, { error: 'Thử quá nhiều lần. Vui lòng đợi 15 phút.' });
    const b = await readJson(req);
    const bad = passwordProblem(b.password);
    if (bad) return send(res, 400, { error: bad });
    if (db.auth.totp && !secondFactor(b.totp)) return send(res, 401, { error: 'Mã Authenticator (hoặc mã khôi phục) không đúng.' });
    const r = useCode(b.challenge, b.code, 'reset');
    if (r.error) return send(res, 401, { error: r.error });
    setPassword(String(b.password), r.c.name + ' (quên mật khẩu)');
    return send(res, 200, { ok: true });
  }
  const sess = readSession(req);
  if (!sess) return send(res, 401, { error: 'Please sign in.' });
  // CSRF: SameSite=Strict cookie plus a custom header that cross-site forms cannot set.
  const who = sess.n;
  if (p === '/admin/api/logout') return send(res, 200, { ok: true }, sessCookie(''));
  // Sensitive actions: ask for a code first, then send it with the change.
  if (p === '/admin/api/otp' && req.method === 'POST') {
    const b = await readJson(req);
    if (!['password', 'settings', 'totp-reset'].includes(b.purpose)) return send(res, 400, { error: 'Unknown action.' });
    return send(res, 200, { challenge: await sendCode(b.purpose, req, { name: who }), email: maskEmail(ADMIN_EMAIL) });
  }
  if (p === '/admin/api/password' && req.method === 'POST') {
    const b = await readJson(req);
    if (!checkPassword(b.current)) return send(res, 401, { error: 'Mật khẩu hiện tại không đúng.', keep: true });
    const bad = passwordProblem(b.password);
    if (bad) return send(res, 400, { error: bad, keep: true });
    const r = useCode(b.challenge, b.code, 'password');
    if (r.error) return send(res, 401, { error: r.error, keep: true });
    setPassword(String(b.password), who);
    return send(res, 200, { ok: true }, sessCookie(makeSession(who)));
  }
  if (p === '/admin/api/data' && req.method === 'GET') {
    return send(res, 200, {
      me: who, security: { email: ADMIN_EMAIL, totpAt: db.auth.totpAt || null, recoveryLeft: (db.auth.recovery || []).length, passwordSetAt: db.auth.passwordSetAt || null }, mailProvider: mailer.provider, baseUrl: BASE_URL, status: publicStatus(), settings: db.settings, stats: stats(),
      registrations: db.registrations.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicReg),
      audit: db.audit.slice(0, 200), mailLog: db.mailLog.slice(0, 200), outreach: getOutreach().summary(), summit: db.summit, groupInterest: db.groupInterest.slice(0, 200)
    });
  }
  const m = p.match(/^\/admin\/api\/reg\/([\w-]+)$/);
  if (m && req.method === 'POST') return adminAction(req, res, m[1], who);
  // New phone: unlink the app (password + mailbox code). Everyone is signed out and the next sign-in links the new phone.
  if (p === '/admin/api/totp-reset' && req.method === 'POST') {
    const b = await readJson(req);
    if (!checkPassword(b.current)) return send(res, 401, { error: 'Mật khẩu hiện tại không đúng.', keep: true });
    const r = useCode(b.challenge, b.code, 'totp-reset');
    if (r.error) return send(res, 401, { error: r.error, keep: true });
    delete db.auth.totp; delete db.auth.totpStep; db.auth.recovery = []; db.auth.version = (db.auth.version || 0) + 1; store.save();
    store.audit('authenticator removed', null, who);
    return send(res, 200, { ok: true }, sessCookie(''));
  }
  if (p === '/admin/api/settings' && req.method === 'POST') {
    const b = await readJson(req);
    const r = useCode(b.challenge, b.code, 'settings');
    if (r.error) return send(res, 401, { error: r.error, keep: true });
    updateSettings(b, who); return send(res, 200, { ok: true, settings: db.settings });
  }
  // Outreach: schedule, contacts, drafts, reports (admin only; contacts and reports stay in the data folder).
  if (p === '/admin/api/outreach/wave' && req.method === 'POST') { getOutreach().updateWave(await readJson(req), who); return send(res, 200, { ok: true }); }
  if (p === '/admin/api/outreach/contact' && req.method === 'POST') return send(res, 200, { ok: true, contact: getOutreach().updateContact(await readJson(req), who) });
  if (p === '/admin/api/outreach/import' && req.method === 'POST') return send(res, 200, Object.assign({ ok: true }, getOutreach().importBundle(await readJson(req, 30e6), who)));
  if (p === '/admin/api/outreach/download' && req.method === 'GET') {
    const z = getOutreach().waveZip(url.searchParams.get('wave'));
    store.audit('drafts downloaded', null, who, `${url.searchParams.get('wave')} · ${z.count} email`);
    return send(res, 200, z.data, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${z.name}"` });
  }
  if (p === '/admin/api/outreach/email' && req.method === 'GET') {
    const e = getOutreach().emailParts(url.searchParams.get('wave'), url.searchParams.get('contact'));
    return send(res, e ? 200 : 404, e || { error: 'Không có email.' });
  }
  if (p === '/admin/api/outreach/preview' && req.method === 'GET') {
    const h = getOutreach().preview(url.searchParams.get('wave'), url.searchParams.get('contact'));
    return send(res, h ? 200 : 404, h || 'Không có email để xem trước.', { 'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'" });
  }
  if (p === '/admin/api/reports/file' && req.method === 'GET') {
    const f = getOutreach().reportFile(url.searchParams.get('name'));
    if (!f) return send(res, 404, 'Not found');
    const csp = f.type.startsWith('text/html') ? { 'Content-Security-Policy': "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; connect-src 'none'" } : {};
    return send(res, 200, fs.readFileSync(f.path), Object.assign({ 'Content-Type': f.type, 'Content-Disposition': 'inline' }, csp));
  }
  // Registration agreed directly with a registry (e.g. by email): reserve the slot, with custom price and obligation if needed.
  if (p === '/admin/api/reg-manual' && req.method === 'POST') {
    const b = await readJson(req);
    const plan = String(b.plan || ''), billing = b.billing === 'half' ? 'half' : 'annual';
    const tld = (() => { const x = String(b.tld || '').trim().toLowerCase(); return x ? (x[0] === '.' ? x : '.' + x) : ''; })();
    const email = String(b.email || '').trim().toLowerCase();
    const text = (v, max) => String(v || '').trim().slice(0, max);
    if (!PLAN_KEYS.includes(plan)) return send(res, 400, { error: 'Chọn gói.' });
    if (!/^\.[\p{L}\p{N}-]{2,63}$/u.test(tld)) return send(res, 400, { error: 'TLD không hợp lệ.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return send(res, 400, { error: 'Email liên hệ không hợp lệ.' });
    if (text(b.registry, 120).length < 2 || text(b.contactName, 80).length < 2) return send(res, 400, { error: 'Nhập tên registry và người liên hệ.' });
    const price = Number(b.price);
    if (!(price > 0 && price < 100000)) return send(res, 400, { error: 'Nhập giá (USD).' });
    if (db.registrations.some((r) => ['on_hold', 'confirmed', 'waitlist'].includes(r.status) && r.tlds.includes(tld))) return send(res, 409, { error: tld + ' đã có đăng ký đang hoạt động.' });
    if (availability()[plan].available < 1) return send(res, 409, { error: 'Gói ' + plan.toUpperCase() + ' đã hết suất.' });
    const st = db.settings, status = b.status === 'on_hold' ? 'on_hold' : 'confirmed', at = iso(now());
    const custom = !!(b.noBundle || b.cartSuggestion || text(b.extraTerms, 600));
    const r = {
      id: crypto.randomUUID(), ref: nextRef(plan), groupId: crypto.randomUUID(), status, plan, billing, price: Math.round(price * 100) / 100,
      earlyBird: billing === 'annual' && price < st.plans[plan].list,
      registry: text(b.registry, 120), tlds: [tld], contactName: text(b.contactName, 80), jobTitle: text(b.jobTitle, 80), email, phone: text(b.phone, 40),
      participated2026: b.participated2026 === true, notes: text(b.notes, 1000), createdAt: at, verifiedAt: at,
      holdUntil: iso(now() + st.holdHours * 3600e3), obligationToken: token(), ip: 'admin', userAgent: 'dashboard',
      payment: 'unpaid', contractSigned: false, internalNote: text(b.internalNote, 1000), manual: true,
      obligation: custom ? emails.obligationSections(plan, { noBundle: !!b.noBundle, cartSuggestion: !!b.cartSuggestion, note: text(b.extraTerms, 600) }) : undefined,
      history: [{ at, by: who, action: 'created in dashboard (agreed directly with the registry)' }]
    };
    if (status === 'confirmed') { r.confirmedAt = at; r.confirmedBy = who; r.history.push({ at, by: who, action: 'confirmed' }); }
    db.registrations.push(r);
    store.audit('manual registration', r.id, who, `${r.registry} · ${tld} · ${plan} · $${r.price}`);
    store.save();
    let mailed = null;
    if (b.notify !== false) mailed = await sendMail(status === 'confirmed' ? emails.confirmed(r, st) : emails.received(r, st), r);
    return send(res, 200, { ok: true, id: r.id, ref: r.ref, mailed, obligationUrl: status === 'confirmed' ? emails.obligationLink(r) : null });
  }
  // Domain Summit hub: meeting list imported from the prepared workbook (JSON), then tracked here.
  if (p === '/admin/api/summit/import' && req.method === 'POST') {
    const b = await readJson(req, 2e6);
    if (!Array.isArray(b.items)) return send(res, 400, { error: 'File không đúng định dạng (thiếu items).' });
    const keep = new Map((db.summit.items || []).map((x) => [x.key, x]));
    db.summit = { event: b.event || null, importedAt: iso(now()), items: b.items.slice(0, 300).map((x) => {
      const old = keep.get(x.key) || {};
      return Object.assign({}, x, { status: old.status || x.status || 'todo', outcome: old.outcome || '', followUp: old.followUp || '', updatedAt: old.updatedAt || null, updatedBy: old.updatedBy || '' });
    }) };
    for (const [k, v] of keep) if (v.manual && !db.summit.items.some((x) => x.key === k)) db.summit.items.push(v);
    store.audit('summit import', null, who, db.summit.items.length + ' mục'); store.save();
    return send(res, 200, { ok: true, count: db.summit.items.length });
  }
  if (p === '/admin/api/summit/item' && req.method === 'POST') {
    const b = await readJson(req, 64e3);
    const t = (v, n) => String(v == null ? '' : v).slice(0, n);
    if (b.remove) { db.summit.items = db.summit.items.filter((x) => x.key !== b.key); store.save(); return send(res, 200, { ok: true }); }
    let it = db.summit.items.find((x) => x.key === b.key);
    if (!it) {
      if (t(b.company, 120).trim().length < 2) return send(res, 400, { error: 'Nhập tên công ty.' });
      it = { key: 'm-' + crypto.randomBytes(6).toString('hex'), manual: true, priority: 'B', group: 'mdf', relation: 'Mới', company: '', people: [], status: 'todo' };
      db.summit.items.push(it);
    }
    for (const k of ['company', 'tlds', 'who', 'background', 'goal', 'talk', 'care', 'mdf', 'vibeShare', 'vibe', 'next', 'outcome', 'followUp', 'relation', 'priority', 'group', 'status', 'contactNote']) if (k in b) it[k] = t(b[k], 3000);
    it.updatedAt = iso(now()); it.updatedBy = who;
    store.save();
    return send(res, 200, { ok: true, item: it });
  }
  if (p === '/admin/api/group-interest' && req.method === 'POST') {
    const b = await readJson(req);
    const x = db.groupInterest.find((g) => g.id === b.id);
    if (!x) return send(res, 404, { error: 'Không tìm thấy.' });
    if (['new', 'contacted', 'won', 'lost'].includes(b.status)) x.status = b.status;
    if (typeof b.note === 'string') x.note = b.note.slice(0, 1000);
    store.save(); return send(res, 200, { ok: true });
  }
  if (p === '/admin/api/export.csv' && req.method === 'GET') return send(res, 200, csv(), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="mdf-2027-registrations.csv"' });
  if (p === '/admin/api/test-email' && req.method === 'POST') {
    const b = await readJson(req);
    const to = String(b.to || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return send(res, 400, { error: 'Enter a valid email.' });
    const ok = await sendMail({ tag: 'test', to: [to], subject: 'MDF 2027 test email', html: emails.layout('Test', '<p>This is a test email from the MDF 2027 dashboard.</p>'), text: 'Test email from the MDF 2027 dashboard.' });
    return send(res, ok ? 200 : 502, ok ? { ok: true } : { error: db.mailLog[0].error });
  }
  send(res, 404, { error: 'Not found.' });
}

/* ── static files ── */
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.json': 'application/json' };
const BLOCKED = /^\/(server|data|node_modules|\.git|\.env|\.env\.example|\.dockerignore|Dockerfile|index\.js|package(-lock)?\.json|README\.md|\.gitignore)(\/|$)/;
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (BLOCKED.test(p) || p.includes('\0')) return send(res, 404, 'Not found');
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(ROOT, path.normalize(p));
  if (!file.startsWith(ROOT + path.sep)) return send(res, 404, 'Not found');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Content-Length': st.size, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/* ── router ── */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/status' && req.method === 'GET') {
      if (limited('status:' + clientIp(req), 120, 60e3)) return send(res, 429, { error: 'Slow down.' });
      return send(res, 200, publicStatus());
    }
    if (url.pathname === '/api/register' && req.method === 'POST') return await register(req, res);
    if (url.pathname === '/api/verify' && req.method === 'GET') return await verify(req, res, url);
    const ob = url.pathname.match(/^\/obligation\/([\w-]+)$/);
    if (ob && req.method === 'GET') return obligationPage(req, res, ob[1]);
    const rp = url.pathname.match(/^\/r\/([\w-]{20,64})$/);
    if (rp && req.method === 'GET') {
      if (limited('report:' + clientIp(req), 60, 3600e3)) return send(res, 429, 'Too many requests');
      const f = getOutreach().reportByToken(rp[1]);
      if (!f) return send(res, 404, 'Not found');
      store.audit('report opened', null, 'registry', f.name);
      return send(res, 200, fs.readFileSync(f.path), { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${f.filename.replace(/[^\x20-\x7e]/g, '')}"`, 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
    }
    if (url.pathname.startsWith('/admin/api/')) return await admin(req, res, url);
    if (url.pathname === '/api/group-interest' && req.method === 'POST') {
      const ip = clientIp(req);
      if (limited('gi:' + ip, 5, 3600e3)) return send(res, 429, { error: 'Too many requests. Please email marcom@matbao.com.' });
      const b = await readJson(req);
      if (b.website || (typeof b.elapsedMs === 'number' && b.elapsedMs < 3000)) return send(res, 400, { error: 'Please try again.' });
      const t = (v, n) => String(v || '').trim().slice(0, n);
      const x = { id: crypto.randomUUID(), at: iso(now()), registry: t(b.registry, 120), pkg: ['title', 'builder', 'drop', 'unsure'].includes(b.pkg) ? b.pkg : 'unsure',
        name: t(b.name, 80), email: t(b.email, 120).toLowerCase(), message: t(b.message, 1500), timing: ['tet', 'custom', 'unsure'].includes(b.timing) ? b.timing : 'unsure', when: t(b.when, 120), status: 'new', ip };
      if (x.registry.length < 2 || x.name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(x.email)) return send(res, 400, { error: 'Please fill in your registry, name and a valid work email.' });
      db.groupInterest.unshift(x);
      store.audit('group interest', null, x.email, x.registry + ' · ' + x.pkg);
      store.save();
      await sendMail(emails.groupInterest(x, db.settings));
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/group-proposal') { res.writeHead(301, { Location: '/group-proposal/' }); return res.end(); }
    if (url.pathname === '/admin') { res.writeHead(301, { Location: '/admin/' }); return res.end(); }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
    send(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong. Please try again.' });
  }
});

/* ── background sweep: expire unverified requests, remind the team about overdue holds ── */
async function sweep() {
  const s = db.settings, t = now();
  let changed = false;
  for (const r of db.registrations) {
    if (r.status === 'unverified' && t > Date.parse(r.verifyExpiresAt)) {
      r.status = 'expired'; r.history.push({ at: iso(t), by: 'system', action: 'verification expired' }); store.audit('expired', r.id); changed = true;
    }
    if (r.status === 'on_hold' && !r.overdueNotified && t > Date.parse(r.holdUntil)) {
      r.overdueNotified = true; changed = true;
      await sendMail(emails.teamOverdue(r, s), r);
    }
  }
  if (changed) store.save();
}
setInterval(() => sweep().catch((e) => console.error('sweep', e)), 60e3).unref();

function start() {
  server.listen(PORT, '0.0.0.0', () => console.log(`MDF 2027 server on port ${PORT} · public ${BASE_URL} · mail: ${mailer.provider}`));
}
if (require.main === module) start();
module.exports = { server, sweep, db, start };
