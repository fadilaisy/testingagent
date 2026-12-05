import assert from 'node:assert/strict';
import { test } from 'node:test';
import { densestCenter } from '../src/geo.js';
import { FALLBACK_CENTER } from '../src/api/misc.js';
import { seed } from '../src/seed.js';
import { startTestApp } from './helpers.js';

test('densestCenter picks the biggest group, not the middle of all points', () => {
  const bsd = [
    [-6.30, 106.65],
    [-6.31, 106.66],
    [-6.29, 106.64],
  ];
  const bandung = [
    [-6.91, 107.61],
    [-6.92, 107.62],
  ];
  const c = densestCenter([...bsd, ...bandung]);
  assert.equal(c.lat, -6.3);
  assert.equal(c.lng, 106.65);
  assert.equal(densestCenter([]), null);
  assert.equal(densestCenter([[NaN, 1], [100, 200]]), null, 'invalid points are ignored');
});

test('an empty app centers maps on BSD City', async () => {
  const t = await startTestApp();
  try {
    const meta = (await t.client().get('/api/meta')).body;
    assert.equal(meta.defaultCenter.source, 'default');
    assert.equal(meta.defaultCenter.lat, FALLBACK_CENTER.lat);
    assert.equal(meta.defaultCenter.lng, FALLBACK_CENTER.lng);
  } finally {
    await t.close();
  }
});

test('maps open where the riders are, unless the viewer shares a location', async () => {
  const t = await startTestApp();
  try {
    // Riders far from BSD: a cluster in Yogyakarta and one lone Bali member.
    const insert = t.db.prepare(
      `INSERT INTO users (email, password_hash, name, lat, lng, activities) VALUES (?, 'x', ?, ?, ?, '[]')`,
    );
    for (const [i, [lat, lng]] of [[-7.79, 110.36], [-7.80, 110.37], [-7.78, 110.38], [-8.67, 115.21]].entries()) {
      await insert.run(`r${i}@roamr.test`, `Rider ${i}`, lat, lng);
    }
    const guest = t.client();
    const meta = (await guest.get('/api/meta')).body;
    assert.equal(meta.defaultCenter.source, 'riders');
    assert.equal(meta.defaultCenter.name, 'Yogyakarta');
    assert.ok(Math.abs(meta.defaultCenter.lat - -7.79) < 0.02);

    const home = (await guest.get('/api/home')).body;
    assert.equal(home.center.source, 'riders');
    assert.equal(home.center.name, 'Yogyakarta');

    const here = (await guest.get('/api/home?lat=-6.2&lng=106.8')).body;
    assert.deepEqual(here.center, { lat: -6.2, lng: 106.8, source: 'you' });
  } finally {
    await t.close();
  }
});

test('a signed-in member without a shared location sees their home area', async () => {
  const t = await startTestApp();
  try {
    await seed(t.db);
    const kevin = t.client();
    await kevin.post('/api/auth/login', { email: 'kevin@roamr.test', password: 'password123' });
    const home = (await kevin.get('/api/home')).body;
    assert.equal(home.center.source, 'home');
    assert.equal(home.center.name, 'BSD / Tangerang Selatan');

    // With seed data the riders' center lands in Greater Jakarta, not the empty-app fallback.
    const meta = (await t.client().get('/api/meta')).body;
    assert.equal(meta.defaultCenter.source, 'riders');
    assert.ok(meta.defaultCenter.lat > -6.7 && meta.defaultCenter.lat < -6.0);
  } finally {
    await t.close();
  }
});
