const VALID_RENEWAL_MONTHS = new Set([6, 12, 24]);

function isValidRenewalMonths(months) {
  return typeof months === 'number' && Number.isInteger(months) && VALID_RENEWAL_MONTHS.has(months);
}

function publishRetainedCommand(mqttClient, topicPrefix, deviceId, command) {
  const topic = `${topicPrefix}/${deviceId}`;
  return new Promise((resolve, reject) => {
    if (!mqttClient || !mqttClient.connected) {
      return reject(new Error(`MQTT client not connected; cannot publish ${command} to ${topic}`));
    }
    mqttClient.publish(topic, command, { retain: true, qos: 1 }, (err) => {
      if (err) return reject(err);
      resolve(topic);
    });
  });
}

async function runSubscriptionSweeper({
  DeviceModel,
  mqttClient,
  topicPrefix,
  nowFn = () => new Date(),
  logger = console
}) {
  const now = nowFn();
  const summary = { checked: 0, stopped: [], skippedNotExpired: [], failed: [] };

  // Include ACTIVE devices past expiry AND EXPIRED devices whose STOP has not been confirmed sent yet
  const candidates = await DeviceModel.find({
    $or: [
      { subscriptionStatus: 'ACTIVE', expiresAt: { $lte: now } },
      { subscriptionStatus: 'EXPIRED', stopSent: { $ne: true } }
    ]
  });

  for (const candidate of candidates) {
    summary.checked++;

    // Re-read the device right before sending STOP to ensure it wasn't just renewed
    const fresh = await DeviceModel.findOne({ deviceId: candidate.deviceId });
    const checkNow = nowFn();
    const stillExpired =
      fresh &&
      (fresh.subscriptionStatus === 'ACTIVE' || fresh.subscriptionStatus === 'EXPIRED') &&
      fresh.expiresAt &&
      new Date(fresh.expiresAt).getTime() <= checkNow.getTime();

    if (!stillExpired) {
      summary.skippedNotExpired.push(candidate.deviceId);
      continue;
    }

    try {
      const topic = await publishRetainedCommand(mqttClient, topicPrefix, fresh.deviceId, 'STOP');
      fresh.subscriptionStatus = 'EXPIRED';
      fresh.stopSent = true;
      await fresh.save();
      summary.stopped.push(fresh.deviceId);
      logger.log(`[Subscription Sweeper] Sent STOP command to ${topic}`);
    } catch (err) {
      // Keep stopSent=false so the next sweeper run retries STOP
      fresh.subscriptionStatus = 'EXPIRED';
      fresh.stopSent = false;
      await fresh.save();
      summary.failed.push({ deviceId: fresh.deviceId, error: err.message });
      logger.error(`[Subscription Sweeper] Failed to send STOP to ${fresh.deviceId}: ${err.message}`);
    }
  }

  return summary;
}

module.exports = {
  VALID_RENEWAL_MONTHS,
  isValidRenewalMonths,
  publishRetainedCommand,
  runSubscriptionSweeper
};
