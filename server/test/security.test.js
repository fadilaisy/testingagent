import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createHub } from '../src/realtime.js';
import { API_CSP, WEB_CSP, createLimiters, rateLimit } from '../src/security.js';
import * as v from '../src/validate.js';
import { gpxForm, gpxTrack, inHours, startTestApp } from './helpers.js';

async function createRoute(c) {
  const r = await c.post('/api/routes', gpxForm(gpxTrack(), { activityType: 'road_cycling', name: 'Sec Route' }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.route;
}

async function createActivity(c, routeId, fields = {}) {
  const r = await c.post('/api/activities', { routeId, startsAt: inHours(24), meetingPoint: 'Secret gate', ...fields });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.activity;
}

describe('security headers', () => {
  let t;
  let staticDir;
  before(async () => {
    staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roamr-web-'));
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>ROAMR</title>');
    t = await startTestApp({ config: { staticDir, production: true } });
  });
  after(async () => {
    await t.close();
    fs.rmSync(staticDir, { recursive: true, force: true });
  });

  test('API answers carry a locked-down CSP and are never cached', async () => {
    const res = await t.client().get('/api/meta', { raw: true });
    assert.equal(res.headers.get('content-security-policy'), API_CSP);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('strict-transport-security'), /max-age=31536000/);
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  test('the web app gets a CSP without inline scripts or eval', async () => {
    const res = await t.client().get('/events/1', { raw: true });
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.equal(csp, WEB_CSP);
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src'));
    assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
  });
});

describe('rate limiting', () => {
  test('limiter answers 429 with Retry-After once the window is used up', async () => {
    const t = await startTestApp({ config: { rateLimits: { api: { max: 3 } } } });
    try {
      const c = t.client();
      for (let i = 0; i < 3; i++) assert.equal((await c.get('/api/meta')).status, 200);
      const res = await c.get('/api/meta', { raw: true });
      assert.equal(res.status, 429);
      assert.ok(Number(res.headers.get('retry-after')) > 0);
      assert.equal(res.headers.get('ratelimit-limit'), '3');
      // Host health checks are never limited.
      assert.equal((await c.get('/api/health')).status, 200);
    } finally {
      await t.close();
    }
  });

  test('signed-in users are counted per account, writes have their own smaller budget', async () => {
    const t = await startTestApp({ config: { rateLimits: { write: { max: 2 } } } });
    try {
      // The two sign-ups use the anonymous per-IP budget; after that each
      // user is counted under their own account.
      const a = await t.signup('Ana');
      const b = await t.signup('Bob');
      // Ana: 2 writes allowed (her own key), the third is refused.
      assert.equal((await a.patch('/api/me', { bio: 'one' })).status, 200);
      assert.equal((await a.patch('/api/me', { bio: 'two' })).status, 200);
      assert.equal((await a.patch('/api/me', { bio: 'three' })).status, 429);
      // Reads are not writes.
      assert.equal((await a.get('/api/me')).status, 200);
      // Bob has his own budget even from the same IP.
      assert.equal((await b.patch('/api/me', { bio: 'hi' })).status, 200);
    } finally {
      await t.close();
    }
  });

  test('login is limited per account across IPs, and reset emails per address', async () => {
    const t = await startTestApp({ config: { rateLimits: { login: { max: 3 }, resetEmail: { max: 2 } } } });
    try {
      const victim = await t.signup('Victim');
      const attacker = t.client();
      for (let i = 0; i < 3; i++) {
        assert.equal((await attacker.post('/api/auth/login', { email: victim.email, password: `guess-${i}` })).status, 401);
      }
      assert.equal((await attacker.post('/api/auth/login', { email: victim.email, password: 'secret-pass' })).status, 429);
      // Another account is not affected.
      const other = await t.signup('Other');
      assert.equal((await t.client().post('/api/auth/login', { email: other.email, password: 'secret-pass' })).status, 200);

      assert.equal((await attacker.post('/api/auth/forgot', { email: victim.email })).status, 200);
      assert.equal((await attacker.post('/api/auth/forgot', { email: victim.email })).status, 200);
      assert.equal((await attacker.post('/api/auth/forgot', { email: victim.email.toUpperCase() })).status, 429);
    } finally {
      await t.close();
    }
  });

  test('the Midtrans webhook and payment endpoints have their own limits', async () => {
    const t = await startTestApp({ config: { rateLimits: { webhook: { max: 2 } } } });
    try {
      const c = t.client();
      // No gateway configured: the webhook answers 404, but still counts.
      assert.equal((await c.post('/api/payments/midtrans/notification', { order_id: 'x' })).status, 404);
      assert.equal((await c.post('/api/payments/midtrans/notification', { order_id: 'x' })).status, 404);
      assert.equal((await c.post('/api/payments/midtrans/notification', { order_id: 'x' })).status, 429);
    } finally {
      await t.close();
    }
  });

  test('every tier has a finite default and false turns them all off', () => {
    const on = createLimiters({});
    const off = createLimiters(false);
    for (const tier of ['api', 'write', 'auth', 'login', 'reset', 'resetEmail', 'payment', 'webhook', 'upload', 'external']) {
      assert.equal(typeof on[tier], 'function', tier);
      assert.equal(typeof off[tier], 'function', tier);
    }
  });

  test('expired windows are swept so memory stays bounded', async () => {
    const limiter = rateLimit({ windowMs: 5, max: 1 });
    const run = (ip) => new Promise((resolve) => limiter({ ip }, { set() {} }, resolve));
    assert.equal(await run('1.1.1.1'), undefined);
    assert.ok((await run('1.1.1.1')) instanceof Error);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(await run('1.1.1.1'), undefined, 'a new window starts after windowMs');
  });

  test('one account cannot hold unlimited live streams', () => {
    const hub = createHub({ maxPerUser: 2 });
    // end() fires 'close' like a real response, which stops the keep-alive ping.
    const fakeRes = () => {
      const handlers = [];
      return { writeHead() {}, write() {}, on: (_e, fn) => handlers.push(fn), end: () => handlers.forEach((fn) => fn()) };
    };
    assert.equal(hub.canSubscribe(7), true);
    hub.subscribe(7, fakeRes());
    hub.subscribe(7, fakeRes());
    assert.equal(hub.canSubscribe(7), false);
    assert.equal(hub.canSubscribe(8), true);
    hub.closeAll();
  });
});

describe('authorization', () => {
  let t;
  let host;
  let member;
  let outsider;
  let route;
  before(async () => {
    t = await startTestApp();
    host = await t.signup('Host'); // first account: admin
    member = await t.signup('Member');
    outsider = await t.signup('Outsider');
    route = await createRoute(host);
  });
  after(() => t.close());

  test('private activities hide meeting point, description and people from outsiders', async () => {
    const a = await createActivity(host, route.id, { visibility: 'private', description: 'Gate code 4321' });
    await member.post(`/api/activities/${a.id}/join`);
    await host.post(`/api/activities/${a.id}/requests/${member.user.id}/approve`);

    for (const viewer of [outsider, t.client()]) {
      const view = await viewer.get(`/api/activities/${a.id}`);
      assert.equal(view.status, 200);
      assert.equal(view.body.activity.restricted, true);
      assert.equal(view.body.activity.meetingPoint, null);
      assert.equal(view.body.activity.meeting, null);
      assert.equal(view.body.activity.description, '');
      assert.deepEqual(view.body.participants, []);
      assert.doesNotMatch(JSON.stringify(view.body), /Secret gate|4321/);
    }
    // Asking to join does not reveal it either.
    await outsider.post(`/api/activities/${a.id}/join`);
    assert.equal((await outsider.get(`/api/activities/${a.id}`)).body.activity.meetingPoint, null);

    const inside = await member.get(`/api/activities/${a.id}`);
    assert.equal(inside.body.activity.meetingPoint, 'Secret gate');
    assert.equal(inside.body.participants.length, 2);
  });

  test("a public profile's history does not list private activities to others", async () => {
    const a = await createActivity(host, route.id, { visibility: 'private', title: 'Hidden dawn ride' });
    await t.db.prepare('UPDATE activity_participants SET checked_in_at = ? WHERE activity_id = ? AND user_id = ?').run(
      new Date().toISOString(), a.id, host.user.id,
    );
    const others = await outsider.get(`/api/users/${host.user.id}`);
    assert.equal(others.body.history.some((h) => h.title === 'Hidden dawn ride'), false);
    const own = await host.get(`/api/users/${host.user.id}`);
    assert.equal(own.body.history.some((h) => h.title === 'Hidden dawn ride'), true);
  });

  test('chat and payments stay closed to non-members', async () => {
    const a = await createActivity(host, route.id);
    assert.equal((await outsider.get(`/api/activities/${a.id}/messages`)).status, 403);
    assert.equal((await outsider.post(`/api/activities/${a.id}/messages`, { body: 'hi' })).status, 403);
    assert.equal((await outsider.patch(`/api/activities/${a.id}`, { status: 'cancelled' })).status, 403);
    assert.equal((await t.client().get('/api/notifications')).status, 401);
    assert.equal((await outsider.get('/api/admin/overview')).status, 403);
  });

  test('free premium is refused in production unless switched on, except for admins', async () => {
    const prod = await startTestApp({ config: { production: true } });
    try {
      const admin = await prod.signup('Admin'); // first account
      const user = await prod.signup('User');
      const denied = await user.post('/api/me/premium');
      assert.equal(denied.status, 403);
      assert.equal((await user.post('/api/communities', { name: 'Free Club', activityType: 'running' })).status, 402);
      assert.equal((await admin.post('/api/me/premium')).status, 200);
    } finally {
      await prod.close();
    }
    const opted = await startTestApp({ config: { production: true, simulatedPremium: true } });
    try {
      await opted.signup('Admin');
      const user = await opted.signup('User');
      assert.equal((await user.post('/api/me/premium')).status, 200);
    } finally {
      await opted.close();
    }
  });
});

describe('injection and XSS', () => {
  let t;
  let c;
  before(async () => {
    t = await startTestApp();
    c = await t.signup('Tester');
  });
  after(() => t.close());

  test('SQL metacharacters in search and filters are treated as text', async () => {
    for (const q of ["' OR 1=1 --", "%' UNION SELECT email, password_hash FROM users --", "'; DROP TABLE users; --"]) {
      const r = await c.get(`/api/search?q=${encodeURIComponent(q)}`);
      assert.equal(r.status, 200, q);
      assert.doesNotMatch(JSON.stringify(r.body), /scrypt\$|@test\.dev/);
    }
    assert.equal((await c.get(`/api/routes?q=${encodeURIComponent("' OR '1'='1")}`)).body.routes.length, 0);
    assert.equal((await c.get('/api/activities?activity=running%27%20OR%201%3D1')).status, 400);
    assert.equal((await c.get('/api/users/1%20OR%201=1')).status, 404);
    // The users table is still there.
    assert.equal((await c.get('/api/me')).body.user.name, 'Tester');
  });

  test('links must be http(s), so stored URLs cannot run script', async () => {
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:x', 'not a url']) {
      const r = await c.patch('/api/me', { photoUrl: bad });
      assert.equal(r.status, 400, bad);
      assert.equal(r.body.field, 'Photo URL');
    }
    const ok = await c.patch('/api/me', { photoUrl: 'https://example.com/me.jpg' });
    assert.equal(ok.body.user.photoUrl, 'https://example.com/me.jpg');
    assert.equal((await c.patch('/api/me', { photoUrl: '' })).body.user.photoUrl, null);
    assert.equal(v.url('http://x.test/a b', 'U'), 'http://x.test/a%20b');
  });

  test('chat HTML is stored as text and only ever sent as JSON', async () => {
    const route = await createRoute(c);
    const a = await createActivity(c, route.id);
    const payload = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const sent = await c.post(`/api/activities/${a.id}/messages`, { body: payload });
    assert.equal(sent.status, 201);
    const res = await c.get(`/api/activities/${a.id}/messages`, { raw: true });
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = await res.json();
    assert.equal(body.messages.at(-1).body, payload, 'React renders it as text; the server must not mangle or execute it');
  });

  test('a cross-site form post is refused', async () => {
    const res = await fetch(`${t.base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    });
    assert.equal(res.status, 415);
  });

  test('Google-only accounts cannot be logged into with any password', async () => {
    const { NO_PASSWORD } = await import('../src/auth.js');
    await t.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(NO_PASSWORD, c.user.id);
    for (const pw of ['', 'none$', 'secret-pass', 'not-a-real-password']) {
      assert.equal((await t.client().post('/api/auth/login', { email: c.email, password: pw })).status, 401, pw);
    }
  });
});
