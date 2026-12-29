require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const mqtt = require('mqtt');
const cors = require('cors');

const Device = require('./models/Device');
const DeviceLog = require('./models/DeviceLog');
const { isValidRenewalMonths, runSubscriptionSweeper } = require('./lib/subscription');
const { createCorsOptions, createAdminAuth, resetDeviceOwner } = require('./lib/auth');

const app = express();
app.set('trust proxy', 1);
app.use(cors(createCorsOptions(process.env.ALLOWED_ORIGINS)));
app.use(express.json());

const adminAuth = createAdminAuth();

// 1. Connect to MongoDB (Optimized for 10,000 devices)
mongoose.connect(process.env.MONGODB_URI, { maxPoolSize: 500 })
  .then(() => console.log('Connected to MongoDB Atlas with maxPoolSize: 500'))
  .catch(err => console.error('MongoDB connection error:', err));

// 2. Setup MQTT
const MOTOR_CONTROL_TOPIC_PREFIX = (process.env.MOTOR_CONTROL_TOPIC_PREFIX || 'motor').replace(/\/+$/, '');
const clientId = "SmartFarm_Backend_" + Math.random().toString(16).substring(2, 10);
const client = mqtt.connect('ws://mqtt.agri-rana.in:8080/mqtt', { clientId });

client.on('connect', () => {
  console.log('Connected to MQTT Broker via WebSocket');
  client.subscribe('motor/status/#', (err) => {
    if (!err) {
      console.log('Subscribed to motor/status/#');
    }
  });
});

client.on('message', async (topic, message) => {
  const parts = topic.split('/');
  const deviceId = parts[parts.length - 1];

  if (!deviceId) return;

  try {
    const existing = await Device.findOne({ deviceId });
    if (!existing || existing.status === 'OFFLINE') {
      // Device just came online, log it
      await DeviceLog.create({ deviceId, event: 'ONLINE' });
    }

    await Device.findOneAndUpdate(
      { deviceId },
      { status: 'ACTIVE', lastSeen: new Date() },
      { upsert: true, returnDocument: 'after' }
    );
  } catch (err) {
    console.error('Error updating device:', err);
  }
});

// 3. Offline Sweeper (runs every 10 seconds)
const serverStartTime = Date.now();
const TIMEOUT_MS = 75000;
setInterval(async () => {
  try {
    // Skip sweeping during initial startup to prevent false offline transition logs
    if (Date.now() - serverStartTime < TIMEOUT_MS) {
      return;
    }

    const cutoffTime = new Date(Date.now() - TIMEOUT_MS);
    
    const devicesToOffline = await Device.find({ 
      status: 'ACTIVE', 
      lastSeen: { $lt: cutoffTime } 
    });

    if (devicesToOffline.length > 0) {
      const logs = devicesToOffline.map(d => ({ deviceId: d.deviceId, event: 'OFFLINE' }));
      await DeviceLog.insertMany(logs);
      
      const result = await Device.updateMany(
        { _id: { $in: devicesToOffline.map(d => d._id) } },
        { $set: { status: 'OFFLINE' } }
      );
      console.log(`Marked ${result.modifiedCount} devices as OFFLINE`);
    }
  } catch (err) {
    console.error('Sweeper error:', err);
  }
}, 10000);

// 3.5 Subscription Expiration Sweeper (2 minutes after startup, then every 24 hours)
const STARTUP_SWEEP_DELAY_MS = 2 * 60 * 1000;
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function triggerSubscriptionSweep() {
  try {
    await runSubscriptionSweeper({
      DeviceModel: Device,
      mqttClient: client,
      topicPrefix: MOTOR_CONTROL_TOPIC_PREFIX
    });
  } catch (err) {
    console.error('Subscription Sweeper error:', err);
  }
}

setTimeout(triggerSubscriptionSweep, STARTUP_SWEEP_DELAY_MS);
setInterval(triggerSubscriptionSweep, SWEEP_INTERVAL_MS);

// 4. API Endpoints
// 1. Check Subscription Status (Called by Android App)
app.get('/api/check-subscription/:deviceId', async (req, res) => {
  try {
    const { deviceId } = req.params;
    let device = await Device.findOne({ deviceId });

    // If device doesn't exist in DB yet, create it with a 2-year trial starting now
    if (!device) {
      device = await Device.create({
        deviceId,
        status: 'OFFLINE',
        expiresAt: new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000),
        subscriptionStatus: 'ACTIVE'
      });
    } else if (device.subscriptionStatus === 'PENDING' || !device.expiresAt) {
      // If the device exists (from MQTT tests) but hasn't started a trial yet, start it now!
      device.expiresAt = new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000);
      device.subscriptionStatus = 'ACTIVE';
      await device.save();
    }

    const now = new Date();
    const isActive = device.expiresAt > now && device.subscriptionStatus === 'ACTIVE';

    res.json({
      deviceId: device.deviceId,
      isActive: isActive,
      expiresAt: device.expiresAt,
      subscriptionStatus: device.subscriptionStatus
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to check subscription status' });
  }
});

// 2. Renew Subscription (Called by Android App on payment success)
app.post('/api/renew-subscription', async (req, res) => {
  try {
    const { deviceId, months } = req.body;
    if (typeof deviceId !== 'string' || !deviceId.trim() || !isValidRenewalMonths(months)) {
      return res.status(400).json({ error: 'deviceId is required and months must be one of the numbers 6, 12, or 24' });
    }

    let device = await Device.findOne({ deviceId });
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    const now = new Date();
    // If expired or null, start from today. If active, add to existing expiry.
    let baseDate = (!device.expiresAt || device.expiresAt < now) ? now : device.expiresAt;
    
    // Add months to base date
    const newExpiry = new Date(baseDate);
    newExpiry.setMonth(newExpiry.getMonth() + months);

    device.expiresAt = newExpiry;
    device.subscriptionStatus = 'ACTIVE';
    device.stopSent = false;
    await device.save();

    // Re-enable the motor automatically!
    client.publish(`${MOTOR_CONTROL_TOPIC_PREFIX}/${deviceId}`, 'START', { retain: true });

    res.json({
      success: true,
      message: `Subscription extended by ${months} months`,
      expiresAt: device.expiresAt
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to renew subscription' });
  }
});

// 3. Bind Device / Member Login (Called by Android App)
app.post('/api/bind-device', async (req, res) => {
  try {
    const { deviceId, mobileNumber } = req.body;
    if (!deviceId || !mobileNumber) {
      return res.status(400).json({ error: 'deviceId and mobileNumber are required' });
    }

    let device = await Device.findOne({ deviceId });
    if (!device) {
      // Device might not have pinged MQTT yet, let's create it as PENDING
      device = await Device.create({
        deviceId,
        status: 'OFFLINE',
        ownerMobile: mobileNumber,
        subscriptionStatus: 'PENDING'
      });
      return res.json({ success: true, role: 'owner', message: 'You are now the owner of this device.' });
    }

    if (!device.ownerMobile) {
      // No owner yet, claim it!
      device.ownerMobile = mobileNumber;
      await device.save();
      return res.json({ success: true, role: 'owner', message: 'You are now the owner of this device.' });
    } else {
      // Device is owned. Check password (mobileNumber must match ownerMobile)
      if (device.ownerMobile === mobileNumber) {
        return res.json({ success: true, role: 'member', message: 'Access granted.' });
      } else {
        return res.status(401).json({ error: 'already_bound', message: 'Device is already bound. Please provide the owner\'s 10-digit mobile number as the password.' });
      }
    }
  } catch (err) {
    res.status(500).json({ error: 'Failed to bind device' });
  }
});

// 4. Admin Auth Endpoints
app.post('/api/admin/login', adminAuth.loginHandler);
app.get('/api/admin/me', adminAuth.requireAdmin, adminAuth.meHandler);
app.post('/api/admin/logout', adminAuth.logoutHandler);

// 4. Reset Device Owner (Called by Admin Dashboard)
app.post('/api/reset-owner/:deviceId', adminAuth.requireAdmin, async (req, res) => {
  try {
    const { deviceId } = req.params;

    // Clear only ownerMobile; keep expiresAt, subscriptionStatus, and logs intact
    const device = await resetDeviceOwner(Device, deviceId);
    if (!device) {
      return res.status(404).json({ error: 'Device not found' });
    }

    res.json({ success: true, message: 'Device owner cleared' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reset device owner' });
  }
});

app.get('/', (req, res) => {
  res.send('IoT Tracker Backend is Running');
});

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'OK', uptime: process.uptime() });
});

app.get('/api/devices', adminAuth.requireAdmin, async (req, res) => {
  try {
    const devices = await Device.find();
    res.json(devices);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch devices' });
  }
});

function getISTDayBounds(dateParam) {
  let targetDate;
  if (dateParam) {
    const parts = dateParam.split('-');
    targetDate = new Date(Date.UTC(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2])));
  } else {
    const now = new Date();
    targetDate = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
    targetDate.setUTCHours(0, 0, 0, 0);
  }
  
  const startOfDayUTC = new Date(targetDate.getTime() - (5.5 * 60 * 60 * 1000));
  const endOfDayUTC = new Date(startOfDayUTC.getTime() + (24 * 60 * 60 * 1000));
  
  return { startOfDayUTC, endOfDayUTC };
}

async function calculateSimUptimeAnalysis(dateParam) {
  const { startOfDayUTC, endOfDayUTC } = getISTDayBounds(dateParam);
  const now = new Date();
  
  const calcEnd = endOfDayUTC < now ? endOfDayUTC : now;
  const totalDuration = calcEnd.getTime() - startOfDayUTC.getTime();

  if (totalDuration <= 0) {
    return {
      airtel: { uptimePercent: 0, deviceCount: 0 },
      vi: { uptimePercent: 0, deviceCount: 0 }
    };
  }

  const devices = await Device.find();
  const logs = await DeviceLog.find({ 
    timestamp: { $gte: startOfDayUTC, $lt: endOfDayUTC } 
  }).sort({ timestamp: 1 });

  const logsByDevice = {};
  logs.forEach(log => {
    if (!logsByDevice[log.deviceId]) {
      logsByDevice[log.deviceId] = [];
    }
    logsByDevice[log.deviceId].push(log);
  });

  let airtelTotalUptime = 0;
  let airtelCount = 0;
  let viTotalUptime = 0;
  let viCount = 0;

  devices.forEach(device => {
    const isAirtel = device.deviceId.startsWith('899110');
    const isVI = device.deviceId.startsWith('899111');
    if (!isAirtel && !isVI) return; 

    const devLogs = logsByDevice[device.deviceId] || [];
    let uptimeMs = 0;
    
    if (devLogs.length === 0) {
      if (device.status === 'ACTIVE') {
        uptimeMs = totalDuration;
      }
    } else {
      let currentPos = startOfDayUTC;
      let currentState = devLogs[0].event === 'ONLINE' ? 'OFFLINE' : 'ACTIVE';
      
      devLogs.forEach(log => {
        const logTime = log.timestamp;
        if (currentState === 'ACTIVE') {
          uptimeMs += logTime.getTime() - currentPos.getTime();
        }
        currentPos = logTime;
        currentState = log.event === 'ONLINE' ? 'ACTIVE' : 'OFFLINE';
      });
      
      if (currentState === 'ACTIVE') {
        uptimeMs += calcEnd.getTime() - currentPos.getTime();
      }
    }
    
    const uptimePercent = (uptimeMs / totalDuration) * 100;
    
    if (isAirtel) {
      airtelTotalUptime += uptimePercent;
      airtelCount++;
    } else if (isVI) {
      viTotalUptime += uptimePercent;
      viCount++;
    }
  });

  return {
    airtel: {
      uptimePercent: airtelCount > 0 ? Math.round(airtelTotalUptime / airtelCount) : 0,
      deviceCount: airtelCount
    },
    vi: {
      uptimePercent: viCount > 0 ? Math.round(viTotalUptime / viCount) : 0,
      deviceCount: viCount
    }
  };
}

app.get('/api/devices/:deviceId/logs', adminAuth.requireAdmin, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { date } = req.query;
    const { startOfDayUTC, endOfDayUTC } = getISTDayBounds(date);
    const logs = await DeviceLog.find({ 
      deviceId, 
      timestamp: { $gte: startOfDayUTC, $lt: endOfDayUTC } 
    }).sort({ timestamp: 1 });
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch logs' });
  }
});

app.get('/api/insights/daily', adminAuth.requireAdmin, async (req, res) => {
  try {
    const { date } = req.query;
    const { startOfDayUTC, endOfDayUTC } = getISTDayBounds(date);

    const logsToday = await DeviceLog.find({ 
      event: 'ONLINE', 
      timestamp: { $gte: startOfDayUTC, $lt: endOfDayUTC } 
    });
    const activeNow = await Device.find({ status: 'ACTIVE' });
    
    const uniqueDeviceIds = new Set();
    logsToday.forEach(log => uniqueDeviceIds.add(log.deviceId));
    
    const isToday = !date || date === new Date(Date.now() + 5.5 * 3600000).toISOString().split('T')[0];
    if (isToday) {
      activeNow.forEach(dev => uniqueDeviceIds.add(dev.deviceId));
    }

    const simAnalysis = await calculateSimUptimeAnalysis(date);
    
    res.json({ 
      totalActiveToday: uniqueDeviceIds.size,
      activeDevices: Array.from(uniqueDeviceIds),
      simAnalysis
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed' });
  }
});

app.get('/api/insights/hourly', adminAuth.requireAdmin, async (req, res) => {
  try {
    const { date } = req.query;
    const { startOfDayUTC, endOfDayUTC } = getISTDayBounds(date);
    const logs = await DeviceLog.find({ 
      timestamp: { $gte: startOfDayUTC, $lt: endOfDayUTC }, 
      event: 'ONLINE' 
    });
    
    const devicesPerHour = Array(24).fill(null).map(() => new Set());
    
    logs.forEach(log => {
      const istTime = new Date(log.timestamp.getTime() + (5.5 * 60 * 60 * 1000));
      const hour = istTime.getUTCHours();
      devicesPerHour[hour].add(log.deviceId);
    });
    
    const chartData = devicesPerHour.map((set, i) => ({
      hour: `${i}:00`,
      active: set.size
    }));
    
    res.json(chartData);
  } catch (err) {
    res.status(500).json({ error: 'Failed' });
  }
});

app.get('/api/insights/weekly', adminAuth.requireAdmin, async (req, res) => {
  try {
    const { date } = req.query;
    const data = [];
    
    let istEndDay;
    if (date) {
      const parts = date.split('-');
      istEndDay = new Date(Date.UTC(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2])));
    } else {
      const now = new Date();
      istEndDay = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
      istEndDay.setUTCHours(0, 0, 0, 0);
    }
    
    for (let i = 6; i >= 0; i--) {
      const d = new Date(istEndDay.getTime() - (i * 24 * 60 * 60 * 1000)); 
      const nextDay = new Date(d.getTime() + (24 * 60 * 60 * 1000));
      
      const dUTC = new Date(d.getTime() - (5.5 * 60 * 60 * 1000));
      const nextDayUTC = new Date(nextDay.getTime() - (5.5 * 60 * 60 * 1000));

      const logs = await DeviceLog.find({ event: 'ONLINE', timestamp: { $gte: dUTC, $lt: nextDayUTC }});
      const unique = new Set(logs.map(l => l.deviceId));
      
      const dayName = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
      data.push({ name: dayName, active: unique.size });
    }
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed' });
  }
});

app.get('/api/insights/rankings', adminAuth.requireAdmin, async (req, res) => {
  try {
    const devices = await Device.find();
    const logs = await DeviceLog.find().sort({ timestamp: 1 });
    
    const logsByDevice = {};
    logs.forEach(log => {
      if (!logsByDevice[log.deviceId]) {
        logsByDevice[log.deviceId] = [];
      }
      logsByDevice[log.deviceId].push(log);
    });

    const now = new Date();
    const rankings = [];

    devices.forEach(device => {
      const devLogs = logsByDevice[device.deviceId] || [];
      let uptimePercent = 0;

      if (devLogs.length === 0) {
        uptimePercent = device.status === 'ACTIVE' ? 100 : 0;
      } else {
        const firstLogTime = devLogs[0].timestamp;
        const totalDuration = now.getTime() - firstLogTime.getTime();

        if (totalDuration <= 0) {
          uptimePercent = device.status === 'ACTIVE' ? 100 : 0;
        } else {
          let uptimeMs = 0;
          let currentPos = firstLogTime;
          let currentState = devLogs[0].event === 'ONLINE' ? 'OFFLINE' : 'ACTIVE';

          devLogs.forEach(log => {
            const logTime = log.timestamp;
            if (currentState === 'ACTIVE') {
              uptimeMs += logTime.getTime() - currentPos.getTime();
            }
            currentPos = logTime;
            currentState = log.event === 'ONLINE' ? 'ACTIVE' : 'OFFLINE';
          });

          if (currentState === 'ACTIVE') {
            uptimeMs += now.getTime() - currentPos.getTime();
          }

          uptimePercent = Math.round((uptimeMs / totalDuration) * 100);
        }
      }

      rankings.push({
        deviceId: device.deviceId,
        uptimePercent
      });
    });

    res.json(rankings);
  } catch (err) {
    res.status(500).json({ error: 'Failed to calculate rankings' });
  }
});

const PORT = process.env.PORT || 5000;
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
app.listen(PORT, BIND_HOST, () => {
  console.log(`Backend server running on ${BIND_HOST}:${PORT}`);
});
