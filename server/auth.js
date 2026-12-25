import crypto from 'node:crypto';
import { DASHBOARD_PASSWORD, SESSION_SECRET, SESSION_DAYS, USE_VERCEL } from './env.js';
import { store } from './store/index.js';
import { ipKey } from './analytics.js';
import { allow } from './limits.js';

const COOKIE = 'tl_session';
const DEVICE = 'tl_device';
const DEVICE_DAYS = 365;

// The signing key mixes a random secret kept in storage with the password. Without it, a session
// cookie or a comment form token (which anyone can get) would let someone test password guesses
// offline. Changing DASHBOARD_PASSWORD or SESSION_SECRET still signs everyone out.
let secret = null;
let revoked = new Map();
let ready = null;
let loadedAt = 0;
let refreshing = null;
const derive = (s) => crypto.createHash('sha256').update(`trap.larp|${s}|${SESSION_SECRET}|${DASHBOARD_PASSWORD}`).digest();
// Bumped on every rotation, so a read that started before one can't put the old key back.
let generation = 0;
const load = (fresh) => {
  const gen = generation;
  return store.serverSecret({ fresh }).then((s) => {
    if (gen !== generation) return;
    secret = derive(s.key);
    revoked = new Map(Object.entries(s.revoked));
    loadedAt = Date.now();
  });
};
// How often each server re-reads the key, so "Sign out everywhere" reaches all of Vercel's servers.
const REFRESH_MS = 60e3;

export function authReady() {
  ready ||= load(false).catch((err) => {
    ready = null;
    throw err;
  });
  if (secret && !refreshing && Date.now() - loadedAt > REFRESH_MS) {
    refreshing = load(true).catch(() => {}).finally(() => { refreshing = null; });
  }
  return ready;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const hmac = (data) => {
  if (!secret) throw new Error('Signing key not loaded yet.');
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
};
// Signs short values (like comment form tokens) with the same server secret as logins.
export const sign = hmac;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* bad */ }
  }
  return out;
}

export function sameSig(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getSession(req) {
  if (!DASHBOARD_PASSWORD || !secret) return null;
  const [payload, sig] = String(parseCookies(req)[COOKIE] || '').split('.');
  if (!payload || !sameSig(sig, hmac(payload))) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return Number(s.exp) > Date.now() && !revoked.has(s.n) ? s : null;
  } catch {
    return null;
  }
}

export const isAuthed = (req) => Boolean(getSession(req));

function getDevice(req) {
  if (!secret) return null;
  const [id, sig] = String(parseCookies(req)[DEVICE] || '').split('.');
  return id && sameSig(sig, hmac(`device|${id}`)) ? id : null;
}

function addCookie(req, res, name, value, days) {
  res.append('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${days * 86400}${req.secure ? '; Secure' : ''}`);
}

// Skips the site limit
export function setDevice(req, res) {
  const id = getDevice(req) || crypto.randomBytes(12).toString('hex');
  addCookie(req, res, DEVICE, `${id}.${hmac(`device|${id}`)}`, DEVICE_DAYS);
}

function setSession(req, res) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const payload = b64url(JSON.stringify({ exp, n: crypto.randomBytes(8).toString('hex') }));
  addCookie(req, res, COOKIE, `${payload}.${hmac(payload)}`, SESSION_DAYS);
}

const clearSession = (req, res) => addCookie(req, res, COOKIE, '', 0);

export async function logout(req, res) {
  // Stops CSRF
  if (req.get('x-trap') !== '1') return res.status(403).json({ error: 'Missing request header.' });
  const session = getSession(req);
  clearSession(req, res);
  if (session) {
    generation += 1;
    revoked.set(session.n, session.exp);
    await store.revoke(session.n, session.exp);
  }
  res.json({ ok: true });
}

// Brute-force protection: 8 attempts per 15 minutes per IP (IPv6 counted per /64, so hopping
// between addresses doesn't reset the count), and 100 per 15 minutes for the whole site, against
// guesses spread over many addresses. Both counters live in the store and are updated atomically,
// so parallel guesses can't slip past them, and they hold across Vercel's short-lived servers too.
const WINDOW = 15 * 60 * 1000;
const PER_IP = 8;
const SITE_WIDE = 100;
const minutes = (seconds) => Math.max(1, Math.ceil(seconds / 60));
let siteLockedUntil = 0;

export async function login(req, res) {
  if (!DASHBOARD_PASSWORD) {
    return res.status(503).json({ error: `DASHBOARD_PASSWORD is not set on the server. Add it in your ${USE_VERCEL ? 'Vercel' : 'Railway'} variables and redeploy.` });
  }
  const ip = ipKey(req.ip) || 'unknown';
  const busy = (s) => res.status(429).json({ error: `Too many sign-in attempts on this site right now. Try again in ${minutes(s)} min.` });
  const device = getDevice(req);
  const bucket = device ? 'login-device' : 'login';
  const who = device || ip;
  if (!device && siteLockedUntil > Date.now()) return busy((siteLockedUntil - Date.now()) / 1000);
  const local = allow(`${bucket}-try`, who, WINDOW, PER_IP);
  if (!local.ok) return res.status(429).json({ error: `Too many attempts. Try again in ${minutes(local.retryIn)} min.` });
  const mine = await store.hit(bucket, who, WINDOW, PER_IP);
  if (!mine.ok) return res.status(429).json({ error: `Too many attempts. Try again in ${minutes(mine.retryIn)} min.` });
  if (!device) {
    const all = await store.hit('login-all', 'all', WINDOW, SITE_WIDE);
    if (!all.ok) {
      siteLockedUntil = Date.now() + all.retryIn * 1000;
      return busy(all.retryIn);
    }
  }
  const given = sha(req.body?.password ?? '');
  if (!crypto.timingSafeEqual(given, sha(DASHBOARD_PASSWORD))) return res.status(401).json({ error: 'Wrong password.' });
  // Sign with the newest key, in case "Sign out everywhere" was used on another server.
  await load(true);
  setSession(req, res);
  setDevice(req, res);
  res.json({ ok: true });
}

// Replaces the signing key, so every login cookie (on every device) stops working. Other servers
// pick the new key up within REFRESH_MS.
export async function signOutEverywhere(req, res) {
  generation += 1;
  secret = derive(await store.rotateSecret());
  revoked = new Map();
  loadedAt = Date.now();
  clearSession(req, res);
  setDevice(req, res);
  res.json({ ok: true });
}

export async function requireAuth(req, res, next) {
  await refreshing;
  if (!isAuthed(req)) return res.status(401).json({ error: 'Not signed in.' });
  // Mutating requests must carry a custom header, which cross-site forms cannot send.
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.get('x-trap') !== '1') {
    return res.status(403).json({ error: 'Missing request header.' });
  }
  next();
}
