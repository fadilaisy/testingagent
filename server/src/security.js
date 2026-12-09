import { HttpError } from './auth.js';

// HTTP security headers and request rate limits (PRD §42).

// Content Security Policy for the web app. Scripts only come from this site
// and the pinned Leaflet/MapLibre files on unpkg (index.html also checks
// their hashes). Map tiles, glyphs and sprites load from OpenFreeMap; MapLibre
// runs its worker from a blob: URL. Inline styles stay allowed because React
// style props and Leaflet set them; inline scripts do not.
export const WEB_CSP = [
  "default-src 'self'",
  "script-src 'self' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://tiles.openfreemap.org",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// API answers are data, never pages: nothing in them may run or be framed.
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export function securityHeaders({ production = false } = {}) {
  return (req, res, next) => {
    const api = req.path.startsWith('/api/') || req.path === '/api';
    res.set({
      'content-security-policy': api ? API_CSP : WEB_CSP,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
      'permissions-policy': 'geolocation=(self), camera=(), microphone=(), payment=(), usb=()',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'x-dns-prefetch-control': 'off',
    });
    // HTTPS only once deployed; a year, as browsers expect for preload.
    if (production) res.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    // Signed-in answers must not sit in shared or browser caches. Routes that
    // want caching (e.g. /api/health) set their own header afterwards.
    if (api) res.set('cache-control', 'no-store');
    next();
  };
}

// Rate limit keys: a signed-in user is counted as themselves wherever they
// connect from (many Indonesian mobile users share one carrier IP); anyone
// else by IP address.
export const byIp = (req) => `ip:${req.ip ?? 'unknown'}`;
export const byUserOrIp = (req) => (req.user ? `user:${req.user.id}` : byIp(req));

// Fixed-window limiter kept in memory. The app runs as one process (SQLite
// before, one container now), so the counts are shared by every request.
// `key` picks what is counted; returning null skips the request.
export function rateLimit({ windowMs, max, key = byIp, message = 'Too many requests, please slow down and try again in a moment' }) {
  const hits = new Map();
  let nextSweep = Date.now() + windowMs;
  const limiter = (req, res, next) => {
    if (!max || max === Infinity) return next();
    const k = key(req);
    if (k == null) return next();
    const now = Date.now();
    // Drop finished windows now and then so the map can't grow forever.
    if (now > nextSweep) {
      for (const [hk, entry] of hits) if (now - entry.start >= windowMs) hits.delete(hk);
      nextSweep = now + windowMs;
    }
    let entry = hits.get(k);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      hits.set(k, entry);
    }
    entry.count += 1;
    res.set('ratelimit-limit', String(max));
    res.set('ratelimit-remaining', String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      res.set('retry-after', String(Math.ceil((entry.start + windowMs - now) / 1000)));
      return next(new HttpError(429, message));
    }
    next();
  };
  limiter.reset = () => hits.clear();
  return limiter;
}

const MINUTE = 60 * 1000;

// Default limits per tier. Every /api request passes `api`; state-changing
// ones also pass `write`. The other tiers sit on the routes they name and are
// stricter because those routes cost money, send email, or guard accounts.
export const DEFAULT_RATE_LIMITS = {
  api: { windowMs: MINUTE, max: 300, key: byUserOrIp },
  write: { windowMs: MINUTE, max: 60, key: byUserOrIp },
  // Login, sign-up and Google sign-in, per IP.
  auth: { windowMs: 10 * MINUTE, max: 30, key: byIp },
  // Password guesses against one account from anywhere.
  login: { windowMs: 15 * MINUTE, max: 10, key: (req) => accountKey(req) },
  // "Forgot password" and reset links, per IP.
  reset: { windowMs: 15 * MINUTE, max: 5, key: byIp },
  // Reset emails to one address (stops mail bombing a victim).
  resetEmail: { windowMs: 60 * MINUTE, max: 3, key: (req) => accountKey(req) },
  // Paid registrations and payment status changes.
  payment: { windowMs: MINUTE, max: 10, key: byUserOrIp },
  // Midtrans notifications, per sending IP.
  webhook: { windowMs: MINUTE, max: 120, key: byIp },
  // GPX uploads and previews (parsing is the heaviest work the API does).
  upload: { windowMs: 60 * MINUTE, max: 30, key: byUserOrIp },
  // Endpoints that call Open-Meteo or Overpass for the caller.
  external: { windowMs: MINUTE, max: 30, key: byUserOrIp },
};

// Open live-chat streams one user may hold (one per tab).
export const MAX_STREAMS_PER_USER = 5;

function accountKey(req) {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  return email ? `email:${email}` : null;
}

// Builds the limiters for one app. `overrides` comes from config.rateLimits:
// false turns every limit off (unit tests), and { tier: { max, windowMs } }
// changes single tiers. config.authRateLimit (older setting) still sets the
// auth tier.
export function createLimiters(overrides = {}, { authRateLimit } = {}) {
  const limiters = {};
  for (const [name, defaults] of Object.entries(DEFAULT_RATE_LIMITS)) {
    const tier = { ...defaults };
    if (name === 'auth' && authRateLimit) tier.max = authRateLimit;
    if (overrides === false) tier.max = Infinity;
    else if (overrides?.[name]) Object.assign(tier, overrides[name]);
    limiters[name] = rateLimit(tier);
  }
  limiters.write = onlyWrites(limiters.write);
  return limiters;
}

function onlyWrites(limiter) {
  return (req, res, next) => (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? next() : limiter(req, res, next));
}
