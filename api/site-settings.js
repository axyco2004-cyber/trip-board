const { createHash, timingSafeEqual } = require('node:crypto');

const SETTINGS_KEY = 'ca2026:site-settings';
const RATE_LIMIT = 30;
const RATE_WINDOW_SECONDS = 3600;

function setHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Password');
  res.setHeader('Cache-Control', 'no-store');
}

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); }
    catch { return null; }
  }
  return {};
}

function isAdminPasswordValid(req) {
  const supplied = req.headers['x-admin-password'];
  if (typeof process.env.CA2026_ADMIN_PASSWORD !== 'string'
    || process.env.CA2026_ADMIN_PASSWORD.length < 16
    || typeof supplied !== 'string') return false;
  const expectedHash = createHash('sha256').update(process.env.CA2026_ADMIN_PASSWORD).digest();
  const suppliedHash = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(expectedHash, suppliedHash);
}

async function redisCommand(...command) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Site settings storage is not configured.');

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error('Site settings storage request failed.');
  const result = await response.json();
  if (result.error) throw new Error('Site settings storage command failed.');
  return result.result;
}

async function rateLimit(req) {
  const forwardedFor = req.headers['x-forwarded-for'];
  const ip = typeof forwardedFor === 'string' ? forwardedFor.split(',').pop().trim() : 'unknown';
  const ipHash = createHash('sha256').update(ip || 'unknown').digest('hex').slice(0, 24);
  const key = `ca2026:site-settings-rate:${ipHash}`;
  const count = await redisCommand('INCR', key);
  if (count === 1) await redisCommand('EXPIRE', key, RATE_WINDOW_SECONDS);
  return count <= RATE_LIMIT;
}

function isWebUrl(value) {
  if (value === '') return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

// Empty strings mean "use the built-in default".
function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const read = key => (typeof input[key] === 'string' ? input[key].trim() : null);
  const settings = {
    title: read('title'),
    subtitle: read('subtitle'),
    heroImageUrl: read('heroImageUrl'),
    heroCreditLabel: read('heroCreditLabel'),
    heroCreditUrl: read('heroCreditUrl')
  };
  if (Object.values(settings).some(value => value === null)) return null;
  if (settings.title.length > 80 || settings.subtitle.length > 200 || settings.heroCreditLabel.length > 120
    || settings.heroImageUrl.length > 1000 || settings.heroCreditUrl.length > 1000
    || !isWebUrl(settings.heroImageUrl) || !isWebUrl(settings.heroCreditUrl)) return null;
  return settings;
}

module.exports = async function handler(req, res) {
  setHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    if (req.method === 'GET') {
      const value = await redisCommand('GET', SETTINGS_KEY);
      let settings = null;
      if (typeof value === 'string') {
        try { settings = validateSettings(JSON.parse(value)); }
        catch { settings = null; }
      }
      return res.status(200).json({ settings });
    }

    if (req.method === 'PUT') {
      if (typeof process.env.CA2026_ADMIN_PASSWORD !== 'string'
        || process.env.CA2026_ADMIN_PASSWORD.length < 16) {
        return sendError(res, 503, 'Admin access is not configured.');
      }
      if (!isAdminPasswordValid(req)) return sendError(res, 401, 'Admin password is incorrect.');
      if (!await rateLimit(req)) return sendError(res, 429, 'Too many requests. Please try again later.');
      const body = parseBody(req);
      const settings = validateSettings(body?.settings);
      if (!settings) return sendError(res, 400, 'The site settings are invalid. Check lengths and that links start with http(s).');
      await redisCommand('SET', SETTINGS_KEY, JSON.stringify(settings));
      return res.status(200).json({ settings });
    }

    res.setHeader('Allow', 'GET, PUT, OPTIONS');
    return sendError(res, 405, 'Method not allowed.');
  } catch (error) {
    console.error('Site settings API request failed.', {
      method: req.method,
      errorName: error instanceof Error ? error.name : 'UnknownError'
    });
    return sendError(res, 500, 'Could not access site settings.');
  }
};
