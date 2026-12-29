const test = require('node:test');
const assert = require('node:assert/strict');
const { isValidRenewalMonths, runSubscriptionSweeper } = require('../lib/subscription');

function createMockDeviceModel(initialDevices, onBeforeFindOne) {
  const store = new Map(
    initialDevices.map((d) => [
      d.deviceId,
      {
        ...d,
        save: async function () {
          store.set(this.deviceId, { ...this });
          return this;
        }
      }
    ])
  );

  return {
    store,
    async find() {
      // Simulate initial query returning ACTIVE<=now or EXPIRED with stopSent!==true
      const out = [];
      for (const d of store.values()) {
        if (
          (d.subscriptionStatus === 'ACTIVE' && d.expiresAt && d.expiresAt <= new Date('2026-12-29T12:00:00Z')) ||
          (d.subscriptionStatus === 'EXPIRED' && d.stopSent !== true)
        ) {
          out.push({ ...d });
        }
      }
      return out;
    },
    async findOne({ deviceId }) {
      if (onBeforeFindOne) await onBeforeFindOne(deviceId, store);
      const found = store.get(deviceId);
      if (!found) return null;
      return {
        ...found,
        save: async function () {
          store.set(this.deviceId, { ...this });
          return this;
        }
      };
    }
  };
}

const silentLogger = { log() {}, error() {} };

test('isValidRenewalMonths accepts ONLY numbers 6, 12, or 24', () => {
  assert.equal(isValidRenewalMonths(6), true);
  assert.equal(isValidRenewalMonths(12), true);
  assert.equal(isValidRenewalMonths(24), true);

  for (const bad of [-6, -12, -1, 0, 1, 3, 5, 7, 18, 36, 6.5, '6', '12', '24', null, undefined, true, {}, []]) {
    assert.equal(isValidRenewalMonths(bad), false, `Expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('sweeper re-reads device before STOP and skips if renewed in between', async () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const published = [];

  const DeviceModel = createMockDeviceModel(
    [{ deviceId: 'dev-1', subscriptionStatus: 'ACTIVE', expiresAt: new Date('2026-12-01T00:00:00Z'), stopSent: false }],
    async (deviceId, store) => {
      // Simulate customer renewing right before sweeper sends STOP
      const d = store.get(deviceId);
      d.expiresAt = new Date('2027-06-01T00:00:00Z');
      d.subscriptionStatus = 'ACTIVE';
      store.set(deviceId, d);
    }
  );

  const mqttClient = {
    connected: true,
    publish(topic, msg, opts, cb) {
      published.push({ topic, msg, opts });
      cb(null);
    }
  };

  const result = await runSubscriptionSweeper({
    DeviceModel,
    mqttClient,
    topicPrefix: 'motor',
    nowFn: () => now,
    logger: silentLogger
  });

  assert.equal(published.length, 0);
  assert.deepEqual(result.skippedNotExpired, ['dev-1']);
  assert.equal(DeviceModel.store.get('dev-1').subscriptionStatus, 'ACTIVE');
  assert.equal(DeviceModel.store.get('dev-1').stopSent, false);
});

test('sweeper retries STOP on next run if MQTT publish fails', async () => {
  const now = new Date('2026-12-29T12:00:00Z');
  let failPublish = true;
  const published = [];

  const DeviceModel = createMockDeviceModel([
    { deviceId: 'dev-2', subscriptionStatus: 'ACTIVE', expiresAt: new Date('2026-12-01T00:00:00Z'), stopSent: false }
  ]);

  const mqttClient = {
    connected: true,
    publish(topic, msg, opts, cb) {
      if (failPublish) return cb(new Error('broker timeout'));
      published.push({ topic, msg, opts });
      cb(null);
    }
  };

  // Run 1: publish fails -> marked EXPIRED, stopSent stays false
  const run1 = await runSubscriptionSweeper({
    DeviceModel,
    mqttClient,
    topicPrefix: 'motor',
    nowFn: () => now,
    logger: silentLogger
  });
  assert.equal(run1.failed.length, 1);
  assert.equal(run1.stopped.length, 0);
  assert.equal(DeviceModel.store.get('dev-2').subscriptionStatus, 'EXPIRED');
  assert.equal(DeviceModel.store.get('dev-2').stopSent, false);

  // Run 2: publish succeeds -> sends retained STOP on motor/dev-2 and sets stopSent=true
  failPublish = false;
  const run2 = await runSubscriptionSweeper({
    DeviceModel,
    mqttClient,
    topicPrefix: 'motor',
    nowFn: () => now,
    logger: silentLogger
  });
  assert.equal(run2.stopped.length, 1);
  assert.deepEqual(published, [{ topic: 'motor/dev-2', msg: 'STOP', opts: { retain: true, qos: 1 } }]);
  assert.equal(DeviceModel.store.get('dev-2').stopSent, true);

  // Run 3: already EXPIRED with stopSent=true -> does NOT re-send STOP
  const run3 = await runSubscriptionSweeper({
    DeviceModel,
    mqttClient,
    topicPrefix: 'motor',
    nowFn: () => now,
    logger: silentLogger
  });
  assert.equal(run3.checked, 0);
  assert.equal(published.length, 1);
});

test('sweeper retries STOP if MQTT client is disconnected', async () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const DeviceModel = createMockDeviceModel([
    { deviceId: 'dev-3', subscriptionStatus: 'EXPIRED', expiresAt: new Date('2026-12-01T00:00:00Z') }
  ]);

  const result = await runSubscriptionSweeper({
    DeviceModel,
    mqttClient: { connected: false, publish() { throw new Error('should not call'); } },
    topicPrefix: 'motor',
    nowFn: () => now,
    logger: silentLogger
  });

  assert.equal(result.failed.length, 1);
  assert.equal(DeviceModel.store.get('dev-3').stopSent, false);
});
