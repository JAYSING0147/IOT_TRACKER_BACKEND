const test = require('node:test');
const assert = require('node:assert/strict');
const {
  verifyAdminPassword,
  createCorsOptions,
  createAdminAuth,
  resetDeviceOwner
} = require('../lib/auth');

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    set(k, v) {
      headers[k] = v;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('verifyAdminPassword fails closed when env password missing or wrong', () => {
  assert.equal(verifyAdminPassword('anything', ''), false);
  assert.equal(verifyAdminPassword('anything', undefined), false);
  assert.equal(verifyAdminPassword('', 'secret-pass'), false);
  assert.equal(verifyAdminPassword('wrong-pass', 'secret-pass'), false);
  assert.equal(verifyAdminPassword('secret-pass', 'secret-pass'), true);
});

test('login issues expiring session token, requireAdmin enforces it, and logout revokes it', () => {
  let now = 1_000_000;
  const auth = createAdminAuth({
    getAdminPassword: () => 'test-only-pass',
    sessionTtlMs: 60_000,
    nowFn: () => now
  });

  // Unauthenticated request rejected with 401
  const noTokenRes = createMockRes();
  let nextCalled = false;
  auth.requireAdmin({ headers: {} }, noTokenRes, () => { nextCalled = true; });
  assert.equal(noTokenRes.statusCode, 401);
  assert.equal(nextCalled, false);

  // Login succeeds
  const loginRes = createMockRes();
  auth.loginHandler({ headers: {}, ip: '1.2.3.4', body: { password: 'test-only-pass' } }, loginRes);
  assert.equal(loginRes.statusCode, 200);
  assert.equal(loginRes.body.success, true);
  assert.ok(loginRes.body.token);

  // Valid token passes requireAdmin
  const authedReq = { headers: { authorization: `Bearer ${loginRes.body.token}` } };
  const okRes = createMockRes();
  auth.requireAdmin(authedReq, okRes, () => { nextCalled = true; });
  assert.equal(nextCalled, true);

  // Expired token rejected with 401
  now += 61_000;
  const expiredRes = createMockRes();
  nextCalled = false;
  auth.requireAdmin(authedReq, expiredRes, () => { nextCalled = true; });
  assert.equal(expiredRes.statusCode, 401);
  assert.equal(nextCalled, false);

  // Fresh login then logout revokes token immediately
  const loginRes2 = createMockRes();
  auth.loginHandler({ headers: {}, ip: '1.2.3.4', body: { password: 'test-only-pass' } }, loginRes2);
  const logoutRes = createMockRes();
  auth.logoutHandler({ headers: { authorization: `Bearer ${loginRes2.body.token}` } }, logoutRes);
  assert.equal(logoutRes.body.success, true);

  const afterLogoutRes = createMockRes();
  nextCalled = false;
  auth.requireAdmin({ headers: { authorization: `Bearer ${loginRes2.body.token}` } }, afterLogoutRes, () => { nextCalled = true; });
  assert.equal(afterLogoutRes.statusCode, 401);
  assert.equal(nextCalled, false);
});

test('login rate limits after 5 failed attempts per req.ip', () => {
  let now = 1_000_000;
  const auth = createAdminAuth({
    getAdminPassword: () => 'test-only-pass',
    maxFailedAttempts: 5,
    lockWindowMs: 15 * 60 * 1000,
    nowFn: () => now
  });

  for (let i = 0; i < 5; i++) {
    const res = createMockRes();
    auth.loginHandler({ headers: {}, ip: '9.9.9.9', body: { password: 'bad' } }, res);
    assert.equal(res.statusCode, 401);
  }

  // 6th attempt even with right password is blocked with 429
  const blockedRes = createMockRes();
  auth.loginHandler({ headers: {}, ip: '9.9.9.9', body: { password: 'test-only-pass' } }, blockedRes);
  assert.equal(blockedRes.statusCode, 429);
  assert.ok(blockedRes.headers['Retry-After']);

  // Different req.ip is not blocked
  const otherIpRes = createMockRes();
  auth.loginHandler({ headers: {}, ip: '8.8.8.8', body: { password: 'test-only-pass' } }, otherIpRes);
  assert.equal(otherIpRes.statusCode, 200);

  // After lock window expires, original req.ip can log in again
  now += 15 * 60 * 1000 + 1;
  const unlockedRes = createMockRes();
  auth.loginHandler({ headers: {}, ip: '9.9.9.9', body: { password: 'test-only-pass' } }, unlockedRes);
  assert.equal(unlockedRes.statusCode, 200);
});

test('changing X-Forwarded-For header does not bypass login rate limit', () => {
  let now = 2_000_000;
  const auth = createAdminAuth({
    getAdminPassword: () => 'test-only-pass',
    maxFailedAttempts: 5,
    lockWindowMs: 15 * 60 * 1000,
    nowFn: () => now
  });

  for (let i = 0; i < 5; i++) {
    const res = createMockRes();
    auth.loginHandler(
      { headers: { 'x-forwarded-for': `203.0.113.${i}` }, ip: '9.9.9.9', body: { password: 'bad' } },
      res
    );
    assert.equal(res.statusCode, 401);
  }

  // Spoofed X-Forwarded-For on the 6th attempt must still be blocked with 429
  const spoofedRes = createMockRes();
  auth.loginHandler(
    { headers: { 'x-forwarded-for': '198.51.100.77' }, ip: '9.9.9.9', body: { password: 'test-only-pass' } },
    spoofedRes
  );
  assert.equal(spoofedRes.statusCode, 429);
  assert.ok(spoofedRes.headers['Retry-After']);
});

test('CORS allows only configured website origin and non-browser requests', () => {
  const opts = createCorsOptions('https://iot-tracker-frontend.vercel.app');

  const check = (origin) => new Promise((resolve) => opts.origin(origin, (err, allowed) => resolve({ err, allowed })));

  return Promise.all([
    check(undefined).then((r) => assert.equal(r.allowed, true)),
    check('https://iot-tracker-frontend.vercel.app').then((r) => assert.equal(r.allowed, true)),
    check('https://evil.example.com').then((r) => assert.equal(r.allowed, false))
  ]);
});

test('resetDeviceOwner clears only ownerMobile and preserves expiresAt and subscriptionStatus', async () => {
  const originalExpiry = new Date('2027-08-15T00:00:00Z');
  const db = new Map([
    [
      'dev-100',
      {
        deviceId: 'dev-100',
        ownerMobile: '9876543210',
        expiresAt: originalExpiry,
        subscriptionStatus: 'EXPIRED',
        stopSent: true
      }
    ]
  ]);

  const MockDevice = {
    async findOneAndUpdate({ deviceId }, update) {
      const existing = db.get(deviceId);
      if (!existing) return null;
      const updated = { ...existing, ...(update.$set || {}) };
      db.set(deviceId, updated);
      return updated;
    }
  };

  const result = await resetDeviceOwner(MockDevice, 'dev-100');
  assert.equal(result.ownerMobile, '');
  assert.deepEqual(result.expiresAt, originalExpiry);
  assert.equal(result.subscriptionStatus, 'EXPIRED');
  assert.equal(result.stopSent, true);

  const missing = await resetDeviceOwner(MockDevice, 'no-such-device');
  assert.equal(missing, null);
});
