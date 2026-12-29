const crypto = require('crypto');

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function verifyAdminPassword(inputPassword, configuredPassword) {
  if (typeof inputPassword !== 'string' || typeof configuredPassword !== 'string') {
    return false;
  }
  if (configuredPassword.length === 0 || inputPassword.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(hashValue(inputPassword), hashValue(configuredPassword));
}

function getClientIp(req) {
  return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function extractBearerToken(req) {
  const authHeader = req.headers && req.headers.authorization;
  if (typeof authHeader !== 'string') return null;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || !parts[1].trim()) {
    return null;
  }
  return parts[1].trim();
}

function createCorsOptions(rawAllowedOrigins) {
  const allowedOrigins = new Set(
    String(rawAllowedOrigins || 'https://iot-tracker-frontend.vercel.app')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );

  return {
    origin(origin, callback) {
      // Allow non-browser clients (Android app, curl, server-to-server) with no Origin header
      if (!origin) return callback(null, true);
      const normalized = String(origin).replace(/\/+$/, '');
      if (allowedOrigins.has(normalized)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false
  };
}

function createAdminAuth({
  getAdminPassword = () => process.env.ADMIN_PASSWORD,
  sessionTtlMs = Number(process.env.ADMIN_SESSION_TTL_MS) || 12 * 60 * 60 * 1000,
  maxFailedAttempts = 5,
  lockWindowMs = 15 * 60 * 1000,
  nowFn = () => Date.now()
} = {}) {
  const sessions = new Map(); // token -> { expiresAt }
  const failedAttempts = new Map(); // ip -> { count, resetAt }

  function pruneExpiredSessions(now) {
    for (const [token, data] of sessions.entries()) {
      if (data.expiresAt <= now) {
        sessions.delete(token);
      }
    }
  }

  function getActiveFailureRecord(ip, now) {
    const rec = failedAttempts.get(ip);
    if (!rec) return null;
    if (rec.resetAt <= now) {
      failedAttempts.delete(ip);
      return null;
    }
    return rec;
  }

  function recordFailure(ip, now) {
    const existing = getActiveFailureRecord(ip, now);
    if (existing) {
      existing.count += 1;
      return existing;
    }
    const created = { count: 1, resetAt: now + lockWindowMs };
    failedAttempts.set(ip, created);
    return created;
  }

  function loginHandler(req, res) {
    const configuredPassword = getAdminPassword();
    if (!configuredPassword) {
      return res.status(503).json({ error: 'Admin login is not configured on the server' });
    }

    const now = nowFn();
    pruneExpiredSessions(now);

    const ip = getClientIp(req);
    const activeFailure = getActiveFailureRecord(ip, now);
    if (activeFailure && activeFailure.count >= maxFailedAttempts) {
      const retryAfterSec = Math.max(1, Math.ceil((activeFailure.resetAt - now) / 1000));
      if (typeof res.set === 'function') {
        res.set('Retry-After', String(retryAfterSec));
      }
      return res.status(429).json({
        error: 'Too many failed login attempts. Please try again later.'
      });
    }

    const password = req.body && req.body.password;
    if (!verifyAdminPassword(password, configuredPassword)) {
      recordFailure(ip, now);
      return res.status(401).json({ error: 'Invalid password' });
    }

    failedAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + sessionTtlMs;
    sessions.set(token, { expiresAt });

    return res.json({
      success: true,
      token,
      expiresAt: new Date(expiresAt).toISOString()
    });
  }

  function requireAdmin(req, res, next) {
    const now = nowFn();
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }
    const session = sessions.get(token);
    if (!session || session.expiresAt <= now) {
      sessions.delete(token);
      return res.status(401).json({ error: 'Session expired or invalid' });
    }
    req.adminToken = token;
    return next();
  }

  function meHandler(req, res) {
    const session = sessions.get(req.adminToken);
    return res.json({
      authenticated: true,
      expiresAt: new Date(session.expiresAt).toISOString()
    });
  }

  function logoutHandler(req, res) {
    const token = extractBearerToken(req);
    if (token) {
      sessions.delete(token);
    }
    return res.json({ success: true });
  }

  return {
    loginHandler,
    requireAdmin,
    meHandler,
    logoutHandler,
    sessions,
    failedAttempts
  };
}

async function resetDeviceOwner(DeviceModel, deviceId) {
  return DeviceModel.findOneAndUpdate(
    { deviceId },
    { $set: { ownerMobile: '' } },
    { returnDocument: 'after' }
  );
}

module.exports = {
  verifyAdminPassword,
  createCorsOptions,
  createAdminAuth,
  resetDeviceOwner
};
