const express = require('express');
const multer = require('multer');
const { GoogleGenAI } = require('@google/genai');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { createAuthSessions, constantTimeEqual } = require('./auth-sessions');
const dotenv = require('dotenv');
const { normalizeUploadedImages } = require('./image-processing');
const { saveExportImage } = require('./image-export');
const { prepareImageExport, DEFAULT_DESCRIPTION_MODEL } = require('./image-description');
const { suggestImageModels } = require('./image-model-advice');
const { isWidgetUpload } = require('./image-upload-app');
const {
  XAI_MAX_INPUT_IMAGES,
  requestXaiImage,
  resolveXaiAspectRatio,
  resolveXaiResolution
} = require('./xai-image');
const dotenvResult = dotenv.config();
const envFromFile = dotenvResult.parsed || {};
// No-op change to verify Railway auto-deploy trigger.

const app = express();
const PORT = process.env.PORT || 7654;
function readEnv(name) {
  const fromProcess = process.env[name];
  if (typeof fromProcess === 'string' && fromProcess.trim() !== '') {
    return fromProcess.trim();
  }
  const fromFile = envFromFile[name];
  if (typeof fromFile === 'string' && fromFile.trim() !== '') {
    return fromFile.trim();
  }
  return '';
}

function readEnvNumber(name, fallback) {
  const value = readEnv(name);
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

const BASIC_AUTH_USER = readEnv('BASIC_AUTH_USERNAME') || readEnv('USERNAME');
const BASIC_AUTH_PASSWORD = readEnv('BASIC_AUTH_PASSWORD') || readEnv('PASSWORD');
const authEnabled = Boolean(BASIC_AUTH_USER && BASIC_AUTH_PASSWORD);
const AUTH_COOKIE_NAME = 'studio_auth';
const AUTH_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 12; // 12 hours
const ALLOW_UNAUTHENTICATED = readEnv('ALLOW_UNAUTHENTICATED').toLowerCase() === 'true';
const isProduction = readEnv('NODE_ENV') === 'production' || Boolean(readEnv('RAILWAY_ENVIRONMENT_ID'));
const LOGIN_WINDOW_MS = readEnvNumber('LOGIN_WINDOW_SECONDS', 10 * 60) * 1000;
const LOGIN_MAX_ATTEMPTS_PER_IP = readEnvNumber('LOGIN_MAX_ATTEMPTS_PER_IP', 15);
const LOGIN_FAILED_WINDOW_MS = readEnvNumber('LOGIN_FAILED_WINDOW_SECONDS', 15 * 60) * 1000;
const LOGIN_MAX_FAILED_ATTEMPTS_PER_IP = readEnvNumber('LOGIN_MAX_FAILED_ATTEMPTS_PER_IP', 8);
const LOGIN_FAILED_LOCKOUT_SECONDS = readEnvNumber('LOGIN_FAILED_LOCKOUT_SECONDS', 30 * 60);
const GENERATE_WINDOW_MS = readEnvNumber('GENERATE_WINDOW_SECONDS', 10 * 60) * 1000;
const GENERATE_MAX_REQUESTS_PER_IP = readEnvNumber('GENERATE_MAX_REQUESTS_PER_IP', 40);
const GENERATE_MAX_REQUESTS_PER_USER = readEnvNumber('GENERATE_MAX_REQUESTS_PER_USER', 120);
const GENERATE_MAX_PER_HOUR = readEnvNumber('GENERATE_MAX_PER_HOUR', 300);
const GENERATE_MAX_PER_DAY = readEnvNumber('GENERATE_MAX_PER_DAY', 1200);
const authSessions = createAuthSessions({ ttlMs: AUTH_COOKIE_MAX_AGE_SECONDS * 1000 });

if (!authEnabled && (isProduction || !ALLOW_UNAUTHENTICATED)) {
  throw new Error('Auth credentials are required. Set BASIC_AUTH_USERNAME/BASIC_AUTH_PASSWORD (or USERNAME/PASSWORD). Use ALLOW_UNAUTHENTICATED=true only for local testing.');
}

// Railway terminates TLS at its proxy. Local runs trust no forwarded headers.
app.set('trust proxy', isProduction ? 1 : 0);
app.disable('x-powered-by');
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
  // no-referrer turns Origin into "null" on browser form POSTs, including login.
  // same-origin retains the origin for our own forms while hiding it cross-site.
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'private, no-store');
  if (isProduction) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  // The widget upload route authenticates with its own single-use grant, without cookies.
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isWidgetUpload(req)) {
    const site = req.get('sec-fetch-site');
    if (site && !['same-origin', 'none'].includes(site)) {
      return res.status(403).json({ error: 'Forespørselen må komme fra appens egen side.' });
    }
    const origin = req.get('origin');
    if (origin) {
      try {
        if (new URL(origin).origin !== `${req.protocol}://${req.get('host')}`) {
          return res.status(403).json({ error: 'Forespørselen må komme fra appens egen side.' });
        }
      } catch { return res.status(403).json({ error: 'Ugyldig avsender.' }); }
    }
  }
  next();
});

app.get('/health', (req, res) => {
  res.set('X-Studio-Features', 'images,video,fal-catalogue,motion-compression');
  res.set('X-Studio-Version', /^[a-f0-9]{7,40}$/.test(readEnv('RAILWAY_GIT_COMMIT_SHA')) ? readEnv('RAILWAY_GIT_COMMIT_SHA').slice(0, 7) : 'fal-video-20261119');
  res.status(200).json({ status: 'ok' });
});

function getClientIp(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function createRateLimiter({ windowMs, max, keyFn, onLimit }) {
  const eventsByKey = new Map();

  return (req, res, next) => {
    if (max <= 0 || windowMs <= 0) {
      return next();
    }

    const key = keyFn(req);
    const now = Date.now();
    const windowStart = now - windowMs;
    const events = eventsByKey.get(key) || [];

    while (events.length > 0 && events[0] <= windowStart) {
      events.shift();
    }

    if (events.length >= max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((events[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return onLimit(req, res, retryAfterSeconds);
    }

    events.push(now);
    eventsByKey.set(key, events);

    if (eventsByKey.size > 5000) {
      for (const [storedKey, storedEvents] of eventsByKey.entries()) {
        while (storedEvents.length > 0 && storedEvents[0] <= windowStart) {
          storedEvents.shift();
        }
        if (storedEvents.length === 0) {
          eventsByKey.delete(storedKey);
        }
      }
    }

    return next();
  };
}

const imageAdviceRateLimiter = createRateLimiter({
  windowMs: GENERATE_WINDOW_MS,
  max: GENERATE_MAX_REQUESTS_PER_IP,
  keyFn: getClientIp,
  onLimit: (_req, res) => res.status(429).json({ error: 'For mange modellanalyser på kort tid. Prøv igjen om litt.' })
});

const loginRateLimiter = createRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  max: LOGIN_MAX_ATTEMPTS_PER_IP,
  keyFn: (req) => getClientIp(req),
  onLimit: (_req, res) => res.redirect('/login?error=rate')
});

// Also bound guesses across changing IPs against this single-user account.
const loginAccountRateLimiter = createRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  max: 60,
  keyFn: () => 'studio-login',
  onLimit: (_req, res) => res.redirect('/login?error=rate')
});

const generateIpRateLimiter = createRateLimiter({
  windowMs: GENERATE_WINDOW_MS,
  max: GENERATE_MAX_REQUESTS_PER_IP,
  keyFn: (req) => getClientIp(req),
  onLimit: (_req, res, retryAfterSeconds) => res.status(429).json({
    error: `For mange foresporsler fra denne IP-en. Prov igjen om ${retryAfterSeconds} sekunder.`
  })
});

const generateUserRateLimiter = createRateLimiter({
  windowMs: GENERATE_WINDOW_MS,
  max: GENERATE_MAX_REQUESTS_PER_USER,
  keyFn: () => (authEnabled ? `user:${BASIC_AUTH_USER}` : 'public'),
  onLimit: (_req, res, retryAfterSeconds) => res.status(429).json({
    error: `For mange foresporsler for denne brukeren. Prov igjen om ${retryAfterSeconds} sekunder.`
  })
});

const generateBudgetState = {
  hourKey: '',
  hourCount: 0,
  dayKey: '',
  dayCount: 0
};
const failedLoginByIp = new Map();

function getUtcHourKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 13);
}

function getUtcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function secondsUntilNextUtcHour(nowMs) {
  const nextHourMs = (Math.floor(nowMs / 3600000) + 1) * 3600000;
  return Math.max(1, Math.ceil((nextHourMs - nowMs) / 1000));
}

function secondsUntilNextUtcDay(nowMs) {
  const now = new Date(nowMs);
  const nextDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
  return Math.max(1, Math.ceil((nextDayMs - nowMs) / 1000));
}

function consumeGenerateBudget(requestCount = 1) {
  if (GENERATE_MAX_PER_HOUR <= 0 && GENERATE_MAX_PER_DAY <= 0) {
    return { allowed: true };
  }

  const nowMs = Date.now();
  const hourKey = getUtcHourKey(nowMs);
  const dayKey = getUtcDayKey(nowMs);

  if (generateBudgetState.hourKey !== hourKey) {
    generateBudgetState.hourKey = hourKey;
    generateBudgetState.hourCount = 0;
  }

  if (generateBudgetState.dayKey !== dayKey) {
    generateBudgetState.dayKey = dayKey;
    generateBudgetState.dayCount = 0;
  }

  if (GENERATE_MAX_PER_HOUR > 0 && generateBudgetState.hourCount + requestCount > GENERATE_MAX_PER_HOUR) {
    return {
      allowed: false,
      error: 'Timekvoten for bildegenerering er brukt opp. Prov igjen neste time.',
      retryAfterSeconds: secondsUntilNextUtcHour(nowMs)
    };
  }

  if (GENERATE_MAX_PER_DAY > 0 && generateBudgetState.dayCount + requestCount > GENERATE_MAX_PER_DAY) {
    return {
      allowed: false,
      error: 'Dognkvoten for bildegenerering er brukt opp. Prov igjen i morgen.',
      retryAfterSeconds: secondsUntilNextUtcDay(nowMs)
    };
  }

  generateBudgetState.hourCount += requestCount;
  generateBudgetState.dayCount += requestCount;
  return { allowed: true };
}

function getOrInitFailedLoginState(ip, nowMs) {
  const existing = failedLoginByIp.get(ip);
  if (!existing) {
    const state = { firstFailedAtMs: nowMs, failedAttempts: 0, blockedUntilMs: 0 };
    failedLoginByIp.set(ip, state);
    return state;
  }

  if (existing.blockedUntilMs > 0 && existing.blockedUntilMs <= nowMs) {
    existing.blockedUntilMs = 0;
    existing.failedAttempts = 0;
    existing.firstFailedAtMs = nowMs;
  }

  if (existing.failedAttempts > 0 && nowMs - existing.firstFailedAtMs > LOGIN_FAILED_WINDOW_MS) {
    existing.failedAttempts = 0;
    existing.firstFailedAtMs = nowMs;
  }

  return existing;
}

function cleanupFailedLoginState(nowMs) {
  if (failedLoginByIp.size <= 5000) {
    return;
  }

  const staleBefore = nowMs - LOGIN_FAILED_WINDOW_MS - (LOGIN_FAILED_LOCKOUT_SECONDS * 1000);
  for (const [ip, state] of failedLoginByIp.entries()) {
    if (state.blockedUntilMs > 0 && state.blockedUntilMs > nowMs) {
      continue;
    }
    if (state.firstFailedAtMs < staleBefore) {
      failedLoginByIp.delete(ip);
    }
  }
}

function getLoginLockoutSeconds(req) {
  if (LOGIN_MAX_FAILED_ATTEMPTS_PER_IP <= 0 || LOGIN_FAILED_LOCKOUT_SECONDS <= 0) {
    return 0;
  }

  const ip = getClientIp(req);
  const nowMs = Date.now();
  const state = getOrInitFailedLoginState(ip, nowMs);
  if (state.blockedUntilMs <= nowMs) {
    return 0;
  }

  return Math.max(1, Math.ceil((state.blockedUntilMs - nowMs) / 1000));
}

function recordFailedLoginAttempt(req) {
  if (LOGIN_MAX_FAILED_ATTEMPTS_PER_IP <= 0 || LOGIN_FAILED_LOCKOUT_SECONDS <= 0) {
    return 0;
  }

  const ip = getClientIp(req);
  const nowMs = Date.now();
  const state = getOrInitFailedLoginState(ip, nowMs);

  if (state.failedAttempts === 0) {
    state.firstFailedAtMs = nowMs;
  }
  state.failedAttempts += 1;

  if (state.failedAttempts >= LOGIN_MAX_FAILED_ATTEMPTS_PER_IP) {
    state.blockedUntilMs = nowMs + (LOGIN_FAILED_LOCKOUT_SECONDS * 1000);
    state.failedAttempts = 0;
    state.firstFailedAtMs = nowMs;
  }

  cleanupFailedLoginState(nowMs);
  return getLoginLockoutSeconds(req);
}

function clearFailedLoginAttempts(req) {
  const ip = getClientIp(req);
  failedLoginByIp.delete(ip);
}

function parseCookies(req) {
  const cookies = Object.create(null);
  const header = req.headers.cookie || '';
  if (!header) {
    return cookies;
  }

  header.split(';').forEach((part) => {
    const trimmed = part.trim();
    if (!trimmed) {
      return;
    }
    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) {
      return;
    }
    const key = trimmed.slice(0, separatorIndex);
    const value = trimmed.slice(separatorIndex + 1);
    try {
      cookies[key] = decodeURIComponent(value);
    } catch (_error) {
      cookies[key] = value;
    }
  });

  return cookies;
}

function hasValidAuthCookie(req) {
  if (!authEnabled) {
    return true;
  }

  return authSessions.valid(parseCookies(req)[AUTH_COOKIE_NAME]);
}

function authCookieHeader(req, token) {
  const isSecureRequest = isProduction || req.secure;
  const securePart = isSecureRequest ? '; Secure' : '';
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE_SECONDS}${securePart}`;
}

function clearAuthCookieHeader(req) {
  const isSecureRequest = isProduction || req.secure;
  const securePart = isSecureRequest ? '; Secure' : '';
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${securePart}`;
}

app.get('/login', (req, res) => {
  if (!authEnabled || hasValidAuthCookie(req)) {
    return res.redirect('/');
  }
  return res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', loginRateLimiter, loginAccountRateLimiter, (req, res) => {
  if (!authEnabled) {
    return res.redirect('/');
  }

  const lockoutSeconds = getLoginLockoutSeconds(req);
  if (lockoutSeconds > 0) {
    res.setHeader('Retry-After', String(lockoutSeconds));
    return res.redirect('/login?error=locked');
  }

  const { username = '', password = '' } = req.body;
  const validUser = constantTimeEqual(username, BASIC_AUTH_USER);
  const validPassword = constantTimeEqual(password, BASIC_AUTH_PASSWORD);
  if (validUser && validPassword) {
    clearFailedLoginAttempts(req);
    authSessions.revoke(parseCookies(req)[AUTH_COOKIE_NAME]);
    res.setHeader('Set-Cookie', authCookieHeader(req, authSessions.issue()));
    return res.redirect('/');
  }

  const updatedLockoutSeconds = recordFailedLoginAttempt(req);
  if (updatedLockoutSeconds > 0) {
    res.setHeader('Retry-After', String(updatedLockoutSeconds));
    return res.redirect('/login?error=locked');
  }

  return res.redirect('/login?error=1');
});

app.post('/logout', (req, res) => {
  authSessions.revoke(parseCookies(req)[AUTH_COOKIE_NAME]);
  res.setHeader('Set-Cookie', clearAuthCookieHeader(req));
  return res.redirect('/login');
});

const upload = multer({
  dest: 'uploads/',
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB per file
    files: 14
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'), false);
    }
  }
});

const GOOGLE_API_BASE_URL = readEnv('GOOGLE_API_BASE_URL');
const genAI = new GoogleGenAI({
  apiKey: readEnv('GOOGLE_API_KEY'),
  ...(GOOGLE_API_BASE_URL ? { httpOptions: { baseUrl: GOOGLE_API_BASE_URL } } : {})
});
const OPENAI_API_KEY = readEnv('OPENAI_API_KEY');
const OPENAI_API_BASE_URL = readEnv('OPENAI_API_BASE_URL') || 'https://api.openai.com/v1';
const XAI_API_KEY = readEnv('XAI_API_KEY');
const XAI_API_BASE_URL = readEnv('XAI_API_BASE_URL') || 'https://api.x.ai/v1';
const BFL_API_KEY = readEnv('BFL_API_KEY');
const BFL_API_BASE_URL = readEnv('BFL_API_BASE_URL') || 'https://api.bfl.ai/v1';
const BFL_POLL_INTERVAL_MS = readEnvNumber('BFL_POLL_INTERVAL_MS', 750);
const BFL_POLL_TIMEOUT_MS = readEnvNumber('BFL_POLL_TIMEOUT_SECONDS', 120) * 1000;

const NANO_BANANA_3 = 'gemini-nano-banana-3';
const OPENAI_IMAGE_QUALITY = ['auto', 'low', 'medium', 'high'];
const OPENAI_EXTENDED_IMAGE_QUALITY = [...OPENAI_IMAGE_QUALITY, 'xhigh', 'max'];
const OPENAI_IMAGE_26_SETTINGS = { quality: OPENAI_EXTENDED_IMAGE_QUALITY, complexity: ['low', 'medium', 'high'] };
const IMAGE_MODEL_CONFIGS = {
  [NANO_BANANA_3]: {
    label: 'Gemini Nano Banana 3',
    provider: 'google',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    resolutions: ['1K', '2K', '4K', '8K'],
    outputFormats: ['standard', 'transparent-png', 'layered-svg'],
    settings: { thinkingLevel: ['minimal', 'medium', 'high'] }
  },
  'gemini-3.1-flash-image': {
    label: 'Gemini 3.1 Flash Image',
    provider: 'google',
    listed: false,
    supportsAspectRatio: true,
    supportsGoogleSearch: false
  },
  'gemini-3.1-flash-lite-image': {
    label: 'Gemini 3.1 Flash Lite Image',
    provider: 'google',
    listed: false,
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    maxResolution: '1K'
  },
  'gemini-3-pro-image': {
    label: 'Gemini 3 Pro Image',
    provider: 'google',
    listed: false,
    supportsAspectRatio: true,
    supportsGoogleSearch: false
  },
  'gpt-image-2.6-sunburst': {
    label: 'GPT Image 2.6 Sunburst',
    provider: 'openai',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    supportsExactSize: true,
    settings: OPENAI_IMAGE_26_SETTINGS
  },
  'gpt-image-2.6-flare': {
    label: 'GPT Image 2.6 Flare',
    provider: 'openai',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    supportsExactSize: true,
    settings: OPENAI_IMAGE_26_SETTINGS
  },
  'gpt-image-2.5-sunburst': {
    label: 'GPT Image 2.5 Sunburst',
    provider: 'openai',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    supportsExactSize: true,
    settings: { quality: OPENAI_EXTENDED_IMAGE_QUALITY }
  },
  'gpt-image-2.5-flare': {
    label: 'GPT Image 2.5 Flare',
    provider: 'openai',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    supportsExactSize: true,
    settings: { quality: OPENAI_EXTENDED_IMAGE_QUALITY }
  },
  'gpt-image-2': {
    label: 'GPT Image 2',
    provider: 'openai',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    supportsExactSize: true,
    settings: { quality: OPENAI_IMAGE_QUALITY }
  },
  'grok-imagine-image-2.0': {
    label: 'Grok Imagine Image 2.0',
    provider: 'xai',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    maxInputImages: XAI_MAX_INPUT_IMAGES,
    settings: { quality: ['auto', 'low', 'medium'] },
    defaultSettings: { quality: 'medium' }
  },
  'flux-3.1-image-fast': {
    label: 'FLUX 3.1 Image Fast',
    provider: 'bfl',
    endpoint: 'flux-3.1-image',
    mode: 'fast',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    maxInputImages: 10
  },
  'flux-3.1-image-quality': {
    label: 'FLUX 3.1 Image Quality',
    provider: 'bfl',
    endpoint: 'flux-3.1-image',
    mode: 'quality',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    maxInputImages: 10
  },
  'flux-2-max': {
    label: 'FLUX.2 Max',
    provider: 'bfl',
    endpoint: 'flux-2-max',
    supportsAspectRatio: true,
    supportsGoogleSearch: false,
    supportsExactSize: true,
    maxInputImages: 10
  }
};
const DEFAULT_IMAGE_MODEL = 'gpt-image-2.5-sunburst';
const DEFAULT_IMAGE_RESOLUTION = '1K';
const INTUVIO_LOGOS = {
  'wordmark-color': { label: 'Intuvio-logo i farger', filename: 'intuvio-wordmark-color.png' },
  'wordmark-white': { label: 'Intuvio-logo i hvitt', filename: 'intuvio-wordmark-white.png' },
  'mark-color': { label: 'Intuvio-logomark i farger', filename: 'intuvio-mark-color.png' },
  'mark-white': { label: 'Intuvio-logomark i hvitt', filename: 'intuvio-mark-white.png' }
};
const INTUVIO_BRAND_GUIDELINES = `Intuvio Brand Guidelines for this image:
- Use Inter Tight for any visible typography. If exact font rendering is unavailable, make the lettering as close to Inter Tight as possible.
- Primary colors: white (#FFFFFF), deep purple (#211446), and light blue (#83AEEA). Use #6C3DED for buttons and calls to action.
- Secondary colors, for restrained accents only: #D4A7F4, #A1DF83, #EBD16A, #EA9460, and #ED6060.
- Never add visible text, numbers, labels, slogans, URLs, or other lettering that is not explicitly specified in the input prompt or supplied reference images. Copy specified text exactly; do not invent filler text.
- Keep graphic elements, backgrounds, and permitted text within this palette. Maintain clear contrast and a consistent Intuvio look.
- When editing a reference photo, preserve the original people, products, and photographic colors unless the user explicitly asks to change them. Apply these brand rules to new graphic elements instead.`;

function buildGenerationPrompt(prompt, useIntuvioBrandGuidelines, selectedLogo) {
  const instructions = [prompt];
  if (useIntuvioBrandGuidelines === 'true') {
    instructions.push(INTUVIO_BRAND_GUIDELINES);
  }
  instructions.push(selectedLogo
    ? `The final supplied reference image is the selected ${selectedLogo.label}. Use only that exact logo when a logo is needed in the output. Preserve its shape, proportions, colors, and lettering. Do not redraw, reinterpret, or invent any logo or additional brand mark.`
    : 'Do not add an Intuvio logo unless one is provided as a reference. Include other logos, wordmarks, and brand symbols only when explicitly requested or supplied as references.');
  return instructions.join('\n\n');
}

function getIntuvioLogoFile(logoId) {
  if (!Object.hasOwn(INTUVIO_LOGOS, logoId)) return null;
  const logo = INTUVIO_LOGOS[logoId];
  const logoPath = path.join(__dirname, 'public', 'brand', logo.filename);
  return {
    path: logoPath,
    mimetype: 'image/png',
    originalname: logo.filename,
    label: logo.label,
    size: fs.statSync(logoPath).size
  };
}
// Gemini inline requests must stay below 20 MB in total. Keeping the raw image
// payload below 14 MiB also leaves room for base64 expansion and prompt data.
const GEMINI_INLINE_IMAGE_BUDGET_BYTES = 14 * 1024 * 1024;
const BFL_MAX_INPUT_IMAGES = 10;
const BFL_MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;
const INPUT_IMAGE_MAX_EDGE = readEnvNumber('INPUT_IMAGE_MAX_EDGE', 2048);
const BFL_MIN_IMAGE_EDGE = 64;
const BFL_MAX_IMAGE_PIXELS = 2048 * 2048;
const BFL_SIZE_MULTIPLE = 16;
const BFL_DEFAULT_OUTPUT_FORMAT = 'png';
const BFL_DEFAULT_SIZE_MODE = 'aspect';
const OPENAI_MIN_IMAGE_PIXELS = 655360;
const OPENAI_MAX_IMAGE_PIXELS = 8294400;
const OPENAI_MAX_IMAGE_EDGE = 3840;
const OPENAI_MAX_IMAGE_RATIO = 3;
const OPENAI_SIZE_MULTIPLE = 16;
const OPENAI_DEFAULT_SIZE_MODE = 'aspect';
const GEMINI_BLOCKED_FINISH_REASONS = new Set([
  'SAFETY', 'IMAGE_SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT',
  'IMAGE_PROHIBITED_CONTENT', 'SPII', 'RECITATION', 'IMAGE_RECITATION'
]);

function normalizeSelectedModels(rawModels) {
  const values = Array.isArray(rawModels) ? rawModels : [rawModels];
  const requested = values
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => value.trim());
  const fallbackModels = requested.length > 0 ? requested : [DEFAULT_IMAGE_MODEL];
  const uniqueModels = [...new Set(fallbackModels)];
  return uniqueModels.filter((model) => Object.hasOwn(IMAGE_MODEL_CONFIGS, model));
}

function getModelProvider(modelId) {
  return IMAGE_MODEL_CONFIGS[modelId] && IMAGE_MODEL_CONFIGS[modelId].provider;
}

function selectedModelsIncludeProvider(selectedModels, provider) {
  return selectedModels.some((modelId) => getModelProvider(modelId) === provider);
}

function onlySelectedProvider(selectedModels, provider) {
  return selectedModels.length === 1 && getModelProvider(selectedModels[0]) === provider;
}

function summarizeResponseForDebug(response) {
  if (!response || typeof response !== 'object') {
    return 'No response object';
  }

  const segments = [];
  if (Array.isArray(response.candidates)) {
    segments.push(`candidates=${response.candidates.length}`);
  }
  if (response.promptFeedback && response.promptFeedback.blockReason) {
    segments.push(`blockReason=${response.promptFeedback.blockReason}`);
  }
  if (response.promptFeedback && response.promptFeedback.blockReasonMessage) {
    segments.push(`blockReasonMessage=${response.promptFeedback.blockReasonMessage}`);
  }
  const finishReason = response.candidates?.[0]?.finishReason;
  if (finishReason) {
    segments.push(`finishReason=${finishReason}`);
  }
  if (response.modelVersion) {
    segments.push(`modelVersion=${response.modelVersion}`);
  }
  return segments.length > 0 ? segments.join(', ') : 'No extra metadata';
}

function validateBflInputFiles(files, selectedModels) {
  if (!files || !Array.isArray(files) || files.length === 0) {
    return null;
  }

  if (!selectedModelsIncludeProvider(selectedModels, 'bfl')) {
    return null;
  }

  if (files.length > BFL_MAX_INPUT_IMAGES) {
    return `FLUX støtter maks ${BFL_MAX_INPUT_IMAGES} referansebilder via API. Fjern ${files.length - BFL_MAX_INPUT_IMAGES} bilde(r) og prøv igjen.`;
  }

  return null;
}

function validateXaiInputFiles(files, selectedModels) {
  if (!files || !Array.isArray(files) || files.length === 0) {
    return null;
  }

  if (!selectedModelsIncludeProvider(selectedModels, 'xai')) {
    return null;
  }

  if (files.length > XAI_MAX_INPUT_IMAGES) {
    return `Grok Imagine stotter maks ${XAI_MAX_INPUT_IMAGES} referansebilder via API. Fjern ${files.length - XAI_MAX_INPUT_IMAGES} bilde(r) og prov igjen.`;
  }

  return null;
}

function parseAspectRatio(aspectRatio) {
  const [rawWidth, rawHeight] = String(aspectRatio || '16:9').split(':');
  const width = Number.parseFloat(rawWidth);
  const height = Number.parseFloat(rawHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 16, height: 9 };
  }
  return { width, height };
}

function floorToMultiple(value, multiple) {
  return Math.floor(value / multiple) * multiple;
}

function mapComparisonSizeToBfl(aspectRatio, resolution) {
  const { width: ratioWidth, height: ratioHeight } = parseAspectRatio(aspectRatio);
  const ratio = ratioWidth / ratioHeight;
  const longEdgeByResolution = {
    '1K': 1024,
    '2K': 2048,
    '4K': 3840
  };
  const requestedLongEdge = longEdgeByResolution[resolution] || longEdgeByResolution[DEFAULT_IMAGE_RESOLUTION];
  let desiredWidth = ratio >= 1 ? requestedLongEdge : requestedLongEdge * ratio;
  let desiredHeight = ratio >= 1 ? requestedLongEdge / ratio : requestedLongEdge;
  const desiredPixels = desiredWidth * desiredHeight;

  if (desiredPixels > BFL_MAX_IMAGE_PIXELS) {
    const scale = Math.sqrt(BFL_MAX_IMAGE_PIXELS / desiredPixels);
    desiredWidth *= scale;
    desiredHeight *= scale;
  }

  const width = Math.max(BFL_MIN_IMAGE_EDGE, floorToMultiple(desiredWidth, BFL_SIZE_MULTIPLE));
  const height = Math.max(BFL_MIN_IMAGE_EDGE, floorToMultiple(desiredHeight, BFL_SIZE_MULTIPLE));

  if (width * height > BFL_MAX_IMAGE_PIXELS) {
    throw new Error('Valgt FLUX.2-storrelse overstiger 4MP-grensen.');
  }

  return { width, height };
}

function validateExactBflImageSize(widthValue, heightValue) {
  const width = Number(widthValue);
  const height = Number(heightValue);

  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error('Eksakt FLUX.2-storrelse ma ha gyldig bredde og hoyde.');
  }
  if (width < BFL_MIN_IMAGE_EDGE || height < BFL_MIN_IMAGE_EDGE) {
    throw new Error(`FLUX.2 krever minst ${BFL_MIN_IMAGE_EDGE}px pa hver kant.`);
  }

  const totalPixels = width * height;
  if (totalPixels > BFL_MAX_IMAGE_PIXELS) {
    throw new Error(`FLUX.2 stotter opptil ${BFL_MAX_IMAGE_PIXELS.toLocaleString('nb-NO')} pixler totalt.`);
  }

  return { width, height };
}

function resolveBflImageSize({ selectedModels, aspectRatio, resolution, bflSizeMode, bflWidth, bflHeight }) {
  const canUseBflFlexibleSize = onlySelectedProvider(selectedModels, 'bfl');
  const normalizedSizeMode = typeof bflSizeMode === 'string' && bflSizeMode.trim() !== ''
    ? bflSizeMode.trim()
    : BFL_DEFAULT_SIZE_MODE;

  if (canUseBflFlexibleSize && normalizedSizeMode === 'auto') {
    return { mode: 'auto', width: null, height: null };
  }

  if (canUseBflFlexibleSize && normalizedSizeMode === 'exact') {
    return {
      ...validateExactBflImageSize(bflWidth, bflHeight),
      mode: 'exact'
    };
  }

  return {
    ...mapComparisonSizeToBfl(aspectRatio, resolution),
    mode: 'aspect'
  };
}

function isValidOpenAIImageSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    return false;
  }
  if (width <= 0 || height <= 0) {
    return false;
  }
  if (width > OPENAI_MAX_IMAGE_EDGE || height > OPENAI_MAX_IMAGE_EDGE) {
    return false;
  }
  if (width % OPENAI_SIZE_MULTIPLE !== 0 || height % OPENAI_SIZE_MULTIPLE !== 0) {
    return false;
  }
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  if (longEdge / shortEdge > OPENAI_MAX_IMAGE_RATIO) {
    return false;
  }
  const totalPixels = width * height;
  return totalPixels >= OPENAI_MIN_IMAGE_PIXELS && totalPixels <= OPENAI_MAX_IMAGE_PIXELS;
}

function nearestValidOpenAIImageSize(desiredWidth, desiredHeight) {
  const desiredRatio = desiredWidth / desiredHeight;
  let best = null;

  for (let width = OPENAI_SIZE_MULTIPLE; width <= OPENAI_MAX_IMAGE_EDGE; width += OPENAI_SIZE_MULTIPLE) {
    for (let height = OPENAI_SIZE_MULTIPLE; height <= OPENAI_MAX_IMAGE_EDGE; height += OPENAI_SIZE_MULTIPLE) {
      if (!isValidOpenAIImageSize(width, height)) {
        continue;
      }

      const ratioScore = Math.abs(Math.log((width / height) / desiredRatio)) * 4;
      const widthScore = Math.abs(Math.log(width / desiredWidth));
      const heightScore = Math.abs(Math.log(height / desiredHeight));
      const score = ratioScore + widthScore + heightScore;

      if (!best || score < best.score) {
        best = { width, height, score };
      }
    }
  }

  if (!best) {
    throw new Error('Klarte ikke finne en gyldig GPT Image-storrelse for valgt aspektforhold.');
  }

  return `${best.width}x${best.height}`;
}

function mapComparisonSizeToOpenAI(aspectRatio, resolution) {
  const { width: ratioWidth, height: ratioHeight } = parseAspectRatio(aspectRatio);
  const ratio = ratioWidth / ratioHeight;
  const longEdgeByResolution = {
    '1K': 1024,
    '2K': 2048,
    '4K': 3840
  };
  const longEdge = longEdgeByResolution[resolution] || longEdgeByResolution[DEFAULT_IMAGE_RESOLUTION];
  const desiredWidth = ratio >= 1 ? longEdge : longEdge * ratio;
  const desiredHeight = ratio >= 1 ? longEdge / ratio : longEdge;
  return nearestValidOpenAIImageSize(desiredWidth, desiredHeight);
}

function validateExactOpenAIImageSize(widthValue, heightValue) {
  const width = Number(widthValue);
  const height = Number(heightValue);

  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error('Eksakt GPT Image-storrelse ma ha gyldig bredde og hoyde.');
  }
  if (width <= 0 || height <= 0) {
    throw new Error('Eksakt GPT Image-storrelse ma vaere storre enn 0 px.');
  }
  if (width > OPENAI_MAX_IMAGE_EDGE || height > OPENAI_MAX_IMAGE_EDGE) {
    throw new Error(`GPT Image tillater maks ${OPENAI_MAX_IMAGE_EDGE}px pa lengste kant.`);
  }
  if (width % OPENAI_SIZE_MULTIPLE !== 0 || height % OPENAI_SIZE_MULTIPLE !== 0) {
    throw new Error(`GPT Image krever at bredde og hoyde er delelige med ${OPENAI_SIZE_MULTIPLE}.`);
  }

  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  if (longEdge / shortEdge > OPENAI_MAX_IMAGE_RATIO) {
    throw new Error(`GPT Image tillater maks ${OPENAI_MAX_IMAGE_RATIO}:1 forhold mellom lengste og korteste kant.`);
  }

  const totalPixels = width * height;
  if (totalPixels < OPENAI_MIN_IMAGE_PIXELS || totalPixels > OPENAI_MAX_IMAGE_PIXELS) {
    throw new Error(`GPT Image krever mellom ${OPENAI_MIN_IMAGE_PIXELS.toLocaleString('nb-NO')} og ${OPENAI_MAX_IMAGE_PIXELS.toLocaleString('nb-NO')} pixler totalt.`);
  }

  return `${width}x${height}`;
}

function resolveOpenAIImageSize({ selectedModels, aspectRatio, resolution, openaiSizeMode, openaiWidth, openaiHeight }) {
  const canUseOpenAIFlexibleSize = onlySelectedProvider(selectedModels, 'openai');
  const normalizedSizeMode = typeof openaiSizeMode === 'string' && openaiSizeMode.trim() !== ''
    ? openaiSizeMode.trim()
    : OPENAI_DEFAULT_SIZE_MODE;

  if (canUseOpenAIFlexibleSize && normalizedSizeMode === 'auto') {
    return { size: 'auto', mode: 'auto' };
  }

  if (canUseOpenAIFlexibleSize && normalizedSizeMode === 'exact') {
    return {
      size: validateExactOpenAIImageSize(openaiWidth, openaiHeight),
      mode: 'exact'
    };
  }

  return {
    size: mapComparisonSizeToOpenAI(aspectRatio, resolution),
    mode: 'aspect'
  };
}

function buildAttemptPlan(resolution, includeAspectRatio) {
  const attempts = [{ resolution, includeAspectRatio, label: 'requested' }];
  if (includeAspectRatio) {
    attempts.push({ resolution, includeAspectRatio: false, label: 'no-aspect-ratio' });
  }
  if (resolution !== '1K') {
    attempts.push({ resolution: '1K', includeAspectRatio, label: 'fallback-1k' });
    if (includeAspectRatio) {
      attempts.push({ resolution: '1K', includeAspectRatio: false, label: 'fallback-1k-no-aspect-ratio' });
    }
  }
  return attempts;
}

function fileToGenerativePart(path, mimeType) {
  return {
    inlineData: {
      data: fs.readFileSync(path).toString('base64'),
      mimeType
    }
  };
}

function saveInlineImage(base64Data, modelId, context) {
  return saveImageBuffer(Buffer.from(base64Data, 'base64'), modelId, context);
}

function saveImageBuffer(imageBuffer, modelId, context) {
  return prepareImageExport(imageBuffer, modelId, context, {
    client: genAI,
    descriptionModel: readEnv('IMAGE_DESCRIPTION_MODEL') || DEFAULT_DESCRIPTION_MODEL,
    save: saveExportImage,
    directory: context.outputDirectory || path.join(__dirname, 'public', 'generated')
  });
}

function createImageModelResult(modelId, modelConfigMeta) {
  return {
    model: modelId,
    label: modelConfigMeta.label,
    text: null,
    image: null,
    groundingMetadata: null,
    error: null,
    debug: {
      attempts: []
    }
  };
}

function getOpenAIErrorMessage(status, responseData, responseText) {
  if (responseData && responseData.error && responseData.error.message) {
    return responseData.error.message;
  }
  if (responseData && responseData.error && typeof responseData.error === 'string') {
    return responseData.error;
  }
  if (responseText && responseText.trim()) {
    return responseText.trim().slice(0, 500);
  }
  return `OpenAI API returnerte status ${status}.`;
}

async function requestOpenAIImages(pathname, { jsonBody, formData }) {
  if (!OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY mangler. Sett miljovariabelen for a bruke GPT Image.');
  }

  const headers = {
    Authorization: `Bearer ${OPENAI_API_KEY}`
  };
  const requestOptions = {
    method: 'POST',
    headers
  };

  if (jsonBody) {
    headers['Content-Type'] = 'application/json';
    requestOptions.body = JSON.stringify(jsonBody);
  } else {
    requestOptions.body = formData;
  }

  const baseUrl = OPENAI_API_BASE_URL.replace(/\/+$/, '');
  const response = await fetch(`${baseUrl}${pathname}`, requestOptions);
  const responseText = await response.text();
  let responseData = null;

  if (responseText) {
    try {
      responseData = JSON.parse(responseText);
    } catch (_error) {
      responseData = null;
    }
  }

  if (!response.ok) {
    const message = getOpenAIErrorMessage(response.status, responseData, responseText);
    if (responseData?.error?.code === 'moderation_blocked' || /rejected by the safety system/i.test(message)) {
      const error = new Error('OpenAI avviste forespørselen i modereringskontrollen.');
      error.code = 'CONTENT_BLOCKED';
      error.requestId = response.headers.get('x-request-id') || message.match(/\breq_[a-zA-Z0-9]+\b/)?.[0];
      throw error;
    }
    throw new Error(message);
  }

  if (!responseData || !Array.isArray(responseData.data) || !responseData.data[0] || !responseData.data[0].b64_json) {
    throw new Error('OpenAI returnerte ikke et base64-bilde.');
  }

  return responseData;
}

async function generateWithOpenAIImageModel(modelId, modelConfigMeta, requestContext) {
  const modelResult = createImageModelResult(modelId, modelConfigMeta);
  try {
    const { prompt, files, selectedModels, aspectRatio, resolution, openaiSizeMode, openaiWidth, openaiHeight, settings } = requestContext;
    const resolvedSize = resolveOpenAIImageSize({
      selectedModels,
      aspectRatio,
      resolution,
      openaiSizeMode,
      openaiWidth,
      openaiHeight
    });

    modelResult.debug.attempts.push({
      label: 'requested',
      size: resolvedSize.size,
      sizeMode: resolvedSize.mode
    });

    const hasInputImages = files && files.length > 0;
    const responseData = hasInputImages
      ? await generateOpenAIImageEdit(modelId, prompt, files, resolvedSize.size, settings)
      : await generateOpenAIImage(modelId, prompt, resolvedSize.size, settings);

    Object.assign(modelResult, await saveInlineImage(responseData.data[0].b64_json, modelId, requestContext));
    if (responseData.data[0].revised_prompt) {
      modelResult.text = responseData.data[0].revised_prompt;
    }
    if (responseData.usage) {
      modelResult.debug.usage = responseData.usage;
    }
  } catch (error) {
    const message = error && error.message ? error.message : 'Ukjent OpenAI-feil';
    console.error(`Image provider failed: ${modelId} (${error?.name || 'Error'})`);
    modelResult.error = message;
    if (error?.code === 'CONTENT_BLOCKED') {
      modelResult.errorCode = error.code;
      modelResult.requestId = error.requestId;
    }
    if (modelResult.debug.attempts.length === 0) {
      modelResult.debug.attempts.push({
        label: 'requested',
        summary: `exception=${message}`
      });
    } else {
      modelResult.debug.attempts[modelResult.debug.attempts.length - 1].summary = `exception=${message}`;
    }
  }

  return modelResult;
}

async function generateOpenAIImage(modelId, prompt, size, settings) {
  const payload = {
    model: modelId,
    prompt,
    size,
    ...settings
  };

  return requestOpenAIImages('/images/generations', { jsonBody: payload });
}

async function generateOpenAIImageEdit(modelId, prompt, files, size, settings) {
  const formData = new FormData();
  formData.append('model', modelId);
  formData.append('prompt', prompt);
  formData.append('size', size);
  for (const [field, value] of Object.entries(settings)) formData.append(field, value);

  for (const file of files) {
    const imageBlob = new Blob([fs.readFileSync(file.path)], { type: file.mimetype });
    formData.append('image[]', imageBlob, file.originalname || file.filename || 'image.png');
  }

  return requestOpenAIImages('/images/edits', { formData });
}

async function generateWithXaiImageModel(modelId, modelConfigMeta, requestContext) {
  const modelResult = createImageModelResult(modelId, modelConfigMeta);
  const { prompt, files, aspectRatio, resolution, settings: { quality } } = requestContext;
  const resolvedAspectRatio = resolveXaiAspectRatio(aspectRatio);
  const resolvedResolution = resolveXaiResolution(resolution);

  modelResult.debug.attempts.push({
    label: 'requested',
    aspectRatio: resolvedAspectRatio,
    resolution: resolvedResolution,
    quality,
    inputImages: files ? files.length : 0
  });

  try {
    const responseData = await requestXaiImage({
      apiKey: XAI_API_KEY,
      baseUrl: XAI_API_BASE_URL,
      modelId,
      prompt,
      files,
      aspectRatio,
      resolution,
      quality
    });

    Object.assign(modelResult, await saveImageBuffer(
      responseData.imageBuffer,
      modelId,
      requestContext
    ));
    modelResult.text = responseData.revisedPrompt;
    if (responseData.usage) {
      modelResult.debug.usage = responseData.usage;
    }
  } catch (error) {
    const message = error && error.message ? error.message : 'Ukjent xAI-feil';
    console.error(`Image provider failed: ${modelId} (${error?.name || 'Error'})`);
    modelResult.error = message;
    modelResult.debug.attempts[modelResult.debug.attempts.length - 1].summary = `exception=${message}`;
  }

  return modelResult;
}

function getBflErrorMessage(status, responseData, responseText) {
  if (responseData && responseData.detail) {
    if (Array.isArray(responseData.detail)) {
      return responseData.detail
        .map((item) => item && item.msg ? item.msg : JSON.stringify(item))
        .join('; ');
    }
    if (typeof responseData.detail === 'string') {
      return responseData.detail;
    }
  }
  if (responseData && responseData.error) {
    return typeof responseData.error === 'string'
      ? responseData.error
      : JSON.stringify(responseData.error);
  }
  if (responseData && responseData.message) {
    return responseData.message;
  }
  if (responseText && responseText.trim()) {
    return responseText.trim().slice(0, 500);
  }
  return `BFL API returnerte status ${status}.`;
}

function resolveBflUrl(pathOrUrl) {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    return pathOrUrl;
  }
  const baseUrl = BFL_API_BASE_URL.replace(/\/+$/, '');
  return `${baseUrl}/${String(pathOrUrl || '').replace(/^\/+/, '')}`;
}

async function requestBflJson(pathOrUrl, { method = 'GET', jsonBody = null } = {}) {
  if (!BFL_API_KEY) {
    throw new Error('BFL_API_KEY mangler. Sett miljovariabelen for a bruke FLUX.2 Max.');
  }

  const headers = {
    accept: 'application/json',
    'x-key': BFL_API_KEY
  };
  const requestOptions = {
    method,
    headers
  };

  if (jsonBody) {
    headers['Content-Type'] = 'application/json';
    requestOptions.body = JSON.stringify(jsonBody);
  }

  const response = await fetch(resolveBflUrl(pathOrUrl), requestOptions);
  const responseText = await response.text();
  let responseData = null;

  if (responseText) {
    try {
      responseData = JSON.parse(responseText);
    } catch (_error) {
      responseData = null;
    }
  }

  if (!response.ok) {
    throw new Error(getBflErrorMessage(response.status, responseData, responseText));
  }

  if (!responseData || typeof responseData !== 'object') {
    throw new Error('BFL returnerte ikke gyldig JSON.');
  }

  return responseData;
}

function getBflResultErrorMessage(resultData) {
  if (!resultData || typeof resultData !== 'object') {
    return 'BFL returnerte et ugyldig resultat.';
  }
  if (resultData.details && typeof resultData.details === 'object' && Object.keys(resultData.details).length > 0) {
    return `${resultData.status}: ${JSON.stringify(resultData.details).slice(0, 500)}`;
  }
  return `BFL-status: ${resultData.status || 'ukjent'}`;
}

async function pollBflResult(pollingUrl) {
  const deadline = Date.now() + BFL_POLL_TIMEOUT_MS;

  while (Date.now() <= deadline) {
    const resultData = await requestBflJson(pollingUrl);
    const status = resultData.status;

    if (status === 'Ready') {
      const sampleUrl = resultData.result && resultData.result.sample;
      if (!sampleUrl) {
        throw new Error('BFL-resultatet manglet result.sample.');
      }
      return resultData;
    }

    if (status === 'Error' || status === 'Failed' || status === 'Task not found' || status === 'Request Moderated' || status === 'Content Moderated') {
      throw new Error(getBflResultErrorMessage(resultData));
    }

    await new Promise((resolve) => setTimeout(resolve, BFL_POLL_INTERVAL_MS));
  }

  throw new Error(`BFL-resultatet ble ikke klart innen ${Math.ceil(BFL_POLL_TIMEOUT_MS / 1000)} sekunder.`);
}

function appendBflInputImages(payload, files, maxInputImages) {
  if (!files || files.length === 0) {
    return;
  }

  files.slice(0, maxInputImages).forEach((file, index) => {
    const fieldName = index === 0 ? 'input_image' : `input_image_${index + 1}`;
    payload[fieldName] = fs.readFileSync(file.path).toString('base64');
  });
}

async function downloadBflImage(sampleUrl, modelId, context) {
  const response = await fetch(sampleUrl);
  if (!response.ok) {
    const responseText = await response.text();
    throw new Error(responseText && responseText.trim()
      ? responseText.trim().slice(0, 500)
      : `Klarte ikke laste ned BFL-bildet (${response.status}).`);
  }

  const imageBuffer = Buffer.from(await response.arrayBuffer());
  return saveImageBuffer(imageBuffer, modelId, context);
}

async function generateWithBflImageModel(modelId, modelConfigMeta, requestContext) {
  const modelResult = createImageModelResult(modelId, modelConfigMeta);
  try {
    const { prompt, files, selectedModels, aspectRatio, resolution, bflSizeMode, bflWidth, bflHeight } = requestContext;
    const resolvedSize = modelConfigMeta.mode ? { mode: 'aspect' } : resolveBflImageSize({
      selectedModels,
      aspectRatio,
      resolution,
      bflSizeMode,
      bflWidth,
      bflHeight
    });
    const outputFormat = BFL_DEFAULT_OUTPUT_FORMAT;
    const payload = {
      prompt,
      safety_tolerance: 2,
      output_format: outputFormat
    };
    if (modelConfigMeta.mode) {
      Object.assign(payload, { mode: modelConfigMeta.mode, aspect_ratio: aspectRatio, resolution: resolution.toLowerCase(), grounding: 'off' });
      if (files.length) payload.images = files.map(file => fs.readFileSync(file.path).toString('base64'));
    } else if (resolvedSize.width && resolvedSize.height) {
      payload.width = resolvedSize.width;
      payload.height = resolvedSize.height;
    }
    if (!modelConfigMeta.mode) appendBflInputImages(payload, files, modelConfigMeta.maxInputImages || BFL_MAX_INPUT_IMAGES);

    modelResult.debug.attempts.push({
      label: 'requested',
      width: resolvedSize.width,
      height: resolvedSize.height,
      sizeMode: resolvedSize.mode,
      ...(modelConfigMeta.mode && { mode: modelConfigMeta.mode, aspectRatio, resolution }),
      inputImages: files ? files.length : 0,
      outputFormat
    });

    const submitResponse = await requestBflJson(modelConfigMeta.endpoint, {
      method: 'POST',
      jsonBody: payload
    });
    const pollingUrl = submitResponse.polling_url || (submitResponse.id
      ? resolveBflUrl(`/get_result?id=${encodeURIComponent(submitResponse.id)}`)
      : '');

    if (!pollingUrl) {
      throw new Error('BFL returnerte ikke polling_url.');
    }

    modelResult.debug.requestId = submitResponse.id || null;
    modelResult.debug.cost = submitResponse.cost || null;
    modelResult.debug.inputMp = submitResponse.input_mp || null;
    modelResult.debug.outputMp = submitResponse.output_mp || null;

    const resultData = await pollBflResult(pollingUrl);
    Object.assign(modelResult, await downloadBflImage(resultData.result.sample, modelId, requestContext));
    modelResult.debug.status = resultData.status;
    if (resultData.details) {
      modelResult.debug.details = resultData.details;
    }
  } catch (error) {
    const message = error && error.message ? error.message : 'Ukjent BFL-feil';
    console.error(`Image provider failed: ${modelId} (${error?.name || 'Error'})`);
    modelResult.error = message;
    if (modelResult.debug.attempts.length === 0) {
      modelResult.debug.attempts.push({
        label: 'requested',
        summary: `exception=${message}`
      });
    } else {
      modelResult.debug.attempts[modelResult.debug.attempts.length - 1].summary = `exception=${message}`;
    }
  }

  return modelResult;
}

async function generateWithGeminiImageModel(modelId, modelConfigMeta, requestContext) {
  const { parts, aspectRatio, resolution, useGoogleSearch } = requestContext;
  const modelResult = createImageModelResult(modelId, modelConfigMeta);
  const attemptPlan = buildAttemptPlan(
    resolution,
    Boolean(modelConfigMeta.supportsAspectRatio && aspectRatio)
  );
  for (const attempt of requestContext.outputDirectory ? attemptPlan.slice(0, 1) : attemptPlan) {
    const config = {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: {
        imageSize: attempt.resolution
      }
    };

    if (attempt.includeAspectRatio) {
      config.imageConfig.aspectRatio = aspectRatio;
    }

    if (useGoogleSearch === 'true' && modelConfigMeta.supportsGoogleSearch) {
      config.tools = [{ googleSearch: {} }];
    }

    try {
      console.log(`Calling model: ${modelId} (attempt=${attempt.label}, resolution=${attempt.resolution}, aspectRatio=${attempt.includeAspectRatio ? aspectRatio : 'none'})`);
      const response = await genAI.models.generateContent({
        model: modelId,
        contents: [{ role: 'user', parts: parts.map((part) => typeof part === 'string' ? { text: part } : part) }],
        config
      });
      const candidates = response.candidates || [];
      const debugSummary = summarizeResponseForDebug(response);
      modelResult.debug.attempts.push({
        label: attempt.label,
        resolution: attempt.resolution,
        aspectRatio: attempt.includeAspectRatio ? aspectRatio : null,
        summary: debugSummary
      });

      const candidate = candidates[0];
      const blockReason = response.promptFeedback?.blockReason;
      const blockedPrompt = blockReason && blockReason !== 'BLOCKED_REASON_UNSPECIFIED';
      if (blockedPrompt || GEMINI_BLOCKED_FINISH_REASONS.has(candidate?.finishReason)) {
        modelResult.errorCode = 'CONTENT_BLOCKED';
        modelResult.error = blockedPrompt
          ? 'Gemini avviste forespørselen.'
          : 'Gemini stoppet genereringen på grunn av en innholdsbegrensning.';
        return modelResult;
      }

      for (const part of candidate?.content?.parts || []) {
        if (part.text) {
          modelResult.text = `${modelResult.text || ''}${part.text}`;
        } else if (part.inlineData && part.inlineData.data) {
          Object.assign(modelResult, await saveInlineImage(part.inlineData.data, modelId, requestContext));
        }
      }

      if (candidate?.groundingMetadata) {
        modelResult.groundingMetadata = {
          searchEntryPoint: candidate.groundingMetadata.searchEntryPoint || null,
          groundingChunks: candidate.groundingMetadata.groundingChunks || null,
          webSearchQueries: candidate.groundingMetadata.webSearchQueries || null
        };
      }

      if (!modelResult.text && !modelResult.image) {
        modelResult.error = 'Gemini returnerte verken bilde eller tekst.';
        continue;
      }

      modelResult.error = null;
      return modelResult;
    } catch (modelError) {
      console.error(`Image provider failed: ${modelId}, ${attempt.label} (${modelError?.name || 'Error'})`);
      const message = modelError && modelError.message
        ? modelError.message
        : 'Ukjent modellfeil';
      modelResult.debug.attempts.push({
        label: attempt.label,
        resolution: attempt.resolution,
        aspectRatio: attempt.includeAspectRatio ? aspectRatio : null,
        summary: `exception=${message}`
      });
      modelResult.error = message;

      // Retry only for model-content issues; invalid API key/quota should fail fast.
      if (message.includes('API_KEY') || message.includes('quota') || message.includes('QUOTA_EXCEEDED') || message.includes('INVALID_ARGUMENT') || message.includes('not found')) {
        break;
      }
    }
  }

  return modelResult;
}

async function generateWithNanoBananaExport(modelId, modelConfig, context) {
  const { parts, aspectRatio, resolution, outputFormat, settings: { thinkingLevel } } = context;
  const result = createImageModelResult(modelId, modelConfig);
  const layered = outputFormat === 'layered-svg';
  const transparent = outputFormat === 'transparent-png';
  const responseFormat = { type: 'image', aspect_ratio: aspectRatio, image_size: resolution };
  if (transparent) Object.assign(responseFormat, { background: 'transparent', mime_type: 'image/png' });

  const response = await fetch(new URL('/v1beta/interactions', GOOGLE_API_BASE_URL || 'https://generativelanguage.googleapis.com'), {
    method: 'POST',
    headers: {
      'x-goog-api-key': readEnv('GOOGLE_API_KEY'),
      'content-type': 'application/json',
      'Api-Revision': '2026-05-20'
    },
    body: JSON.stringify({
      model: modelId,
      input: parts.map(part => typeof part === 'string'
        ? { type: 'text', text: part }
        : { type: 'image', mime_type: part.inlineData.mimeType, data: part.inlineData.data }),
      response_modalities: ['text', 'image'],
      response_format: responseFormat,
      ...((layered || thinkingLevel) && { generation_config: {
        ...(layered && { image_config: { task: 'svg_layering' } }),
        ...(thinkingLevel && { thinking_level: thinkingLevel })
      } }),
      store: false
    }),
    signal: AbortSignal.timeout(300_000)
  });
  const interaction = await response.json();
  if (!response.ok) throw new Error(interaction.error?.message || `Gemini API svarte med HTTP ${response.status}.`);

  const images = (interaction.steps || []).filter(step => step.type === 'model_output')
    .flatMap(step => step.content || []).filter(item => item.type === 'image' && item.data);
  const rasterTypes = layered || transparent ? ['image/png'] : ['image/png', 'image/jpeg', 'image/webp'];
  const raster = images.find(item => rasterTypes.includes(item.mime_type));
  const svg = images.find(item => item.mime_type === 'image/svg+xml');
  if (!raster || (layered && !svg)) {
    throw new Error(layered ? 'Gemini returnerte ikke både en SVG og en forhåndsvisning.' : 'Gemini returnerte ikke et bilde.');
  }
  const buffer = Buffer.from(raster.data, 'base64');
  const { width, height, format, hasAlpha } = await sharp(buffer).metadata();
  if (transparent && (format !== 'png' || !hasAlpha)) throw new Error('Gemini returnerte ikke en PNG med alfakanal.');
  Object.assign(result, await saveImageBuffer(buffer, modelId, context), { width, height });
  if (layered) {
    const directory = context.outputDirectory || webSvgDirectory;
    const filename = `${randomUUID()}.svg`;
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(directory, filename), Buffer.from(svg.data, 'base64'), { mode: 0o600 });
    result.svg = `/generated-svg/${filename}`;
  }
  return result;
}

async function generateWithSelectedImageModel(modelId, requestContext) {
  const modelConfigMeta = IMAGE_MODEL_CONFIGS[modelId];
  if (modelId === NANO_BANANA_3 && (requestContext.outputFormat !== 'standard' || requestContext.resolution === '8K' || requestContext.settings.thinkingLevel)) {
    return generateWithNanoBananaExport(modelId, modelConfigMeta, requestContext);
  }
  if (modelConfigMeta.provider === 'openai') {
    return generateWithOpenAIImageModel(modelId, modelConfigMeta, requestContext);
  }
  if (modelConfigMeta.provider === 'bfl') {
    return generateWithBflImageModel(modelId, modelConfigMeta, requestContext);
  }
  if (modelConfigMeta.provider === 'xai') {
    return generateWithXaiImageModel(modelId, modelConfigMeta, requestContext);
  }
  return generateWithGeminiImageModel(modelId, modelConfigMeta, requestContext);
}

function createUnhandledModelErrorResult(modelId, error) {
  const modelConfigMeta = IMAGE_MODEL_CONFIGS[modelId] || { label: modelId || 'Modell' };
  const message = error && error.message ? error.message : 'Ukjent modellfeil';
  const modelResult = createImageModelResult(modelId, modelConfigMeta);
  modelResult.error = message;
  modelResult.debug.attempts.push({
    label: 'unhandled',
    summary: `exception=${message}`
  });
  return modelResult;
}

function cleanupUploadedFiles(files) {
  if (!files || !Array.isArray(files)) {
    return;
  }

  files.forEach((file) => {
    if (file && file.path && fs.existsSync(file.path)) {
      fs.unlinkSync(file.path);
    }
  });
}

function imageCatalogue({ includeUnlisted = false } = {}) {
  const keys = { google: 'GOOGLE_API_KEY', openai: 'OPENAI_API_KEY', xai: 'XAI_API_KEY', bfl: 'BFL_API_KEY' };
  return Object.entries(IMAGE_MODEL_CONFIGS)
    .filter(([, config]) => includeUnlisted || config.listed !== false)
    .map(([id, { listed, ...config }]) => ({
      id, ...config, connected: Boolean(readEnv(keys[config.provider])),
      supportsExactSize: Boolean(config.supportsExactSize)
    }));
}

function validateImageModelSettings(rawSettings, selectedModels) {
  const requested = typeof rawSettings === 'string' ? JSON.parse(rawSettings) : rawSettings;
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) {
    throw new Error('Modellinnstillinger må sendes som et objekt.');
  }
  const settings = Object.fromEntries(selectedModels.map(id => [id, { ...IMAGE_MODEL_CONFIGS[id].defaultSettings }]));
  for (const [id, options] of Object.entries(requested)) {
    if (!selectedModels.includes(id) || !options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('Oppgi innstillinger for valgte modeller.');
    }
    const config = IMAGE_MODEL_CONFIGS[id];
    for (const [key, value] of Object.entries(options)) {
      if (!Object.hasOwn(config.settings || {}, key) || !config.settings[key].includes(value)) {
        throw new Error(`Ugyldig verdi for ${key} på ${config.label}.`);
      }
      settings[id][key] = value;
    }
  }
  return settings;
}

function validateImageRequest(body, files, { describeFormats = false } = {}) {
  const {
    prompt,
    aspectRatio = '16:9',
    resolution = DEFAULT_IMAGE_RESOLUTION,
    outputFormat = 'standard',
    modelSettings: requestedSettings = {},
    openaiSizeMode = OPENAI_DEFAULT_SIZE_MODE,
    openaiWidth,
    openaiHeight,
    bflSizeMode = BFL_DEFAULT_SIZE_MODE,
    bflWidth,
    bflHeight,
    useGoogleSearch,
    useIntuvioBrandGuidelines,
    useIntuvioLogo,
    intuvioLogo,
    models
  } = body;

  if (!prompt) {
    throw new Error('Prompt is required');
  }

  const selectedModels = normalizeSelectedModels(models);
  if (selectedModels.length === 0) {
    throw new Error(`Ingen gyldige modeller valgt. Tillatte modeller: ${Object.keys(IMAGE_MODEL_CONFIGS).join(', ')}`);
  }
  const modelSettings = validateImageModelSettings(requestedSettings, selectedModels);
  const bananaConfig = IMAGE_MODEL_CONFIGS[NANO_BANANA_3];
  if (!bananaConfig.resolutions.includes(resolution) || !bananaConfig.outputFormats.includes(outputFormat)) {
    throw new Error('Velg en gyldig oppløsning og et gyldig bildeformat.');
  }
  if ((resolution === '8K' || outputFormat !== 'standard') &&
      (selectedModels.length !== 1 || selectedModels[0] !== NANO_BANANA_3)) {
    throw new Error('Velg bare Gemini Nano Banana 3 for 8K, gjennomsiktig PNG eller redigerbar SVG.');
  }

  const logoFile = useIntuvioLogo === 'true' ? getIntuvioLogoFile(intuvioLogo) : null;
  if (useIntuvioLogo === 'true' && !logoFile) {
    throw new Error('Velg en gyldig Intuvio-logo.');
  }
  const inputFiles = [...files, ...(logoFile ? [logoFile] : [])];
  if (inputFiles.length > 14) {
    throw new Error('Maksimalt 14 referansebilder totalt, inkludert valgt logo.');
  }

  const limitedModel = selectedModels.find((modelId) => {
    const maxResolution = IMAGE_MODEL_CONFIGS[modelId].maxResolution;
    return maxResolution && resolution !== maxResolution;
  });
  if (limitedModel) {
    const modelConfig = IMAGE_MODEL_CONFIGS[limitedModel];
    throw new Error(`${modelConfig.label} stotter bare ${modelConfig.maxResolution}-opplosning.`);
  }

  const bflFileValidationError = validateBflInputFiles(inputFiles, selectedModels);
  if (bflFileValidationError) {
    throw new Error(bflFileValidationError);
  }

  const xaiFileValidationError = validateXaiInputFiles(inputFiles, selectedModels);
  if (xaiFileValidationError) {
    throw new Error(xaiFileValidationError);
  }

  const formats = [];
  for (const model of selectedModels) {
    const { provider, mode } = IMAGE_MODEL_CONFIGS[model];
    if (provider === 'openai') {
      const { size } = resolveOpenAIImageSize({ selectedModels, aspectRatio, resolution, openaiSizeMode, openaiWidth, openaiHeight });
      const [width, height] = size.split('x').map(Number);
      formats.push({ model, width, height });
    } else if (provider === 'bfl' && !mode) {
      const { width, height } = resolveBflImageSize({ selectedModels, aspectRatio, resolution, bflSizeMode, bflWidth, bflHeight });
      formats.push({ model, width, height });
    } else if (describeFormats && provider === 'xai') {
      formats.push({ model, aspectRatio: resolveXaiAspectRatio(aspectRatio), resolution: resolveXaiResolution(resolution).toUpperCase() });
    } else if (describeFormats) {
      formats.push({ model, aspectRatio, resolution });
    }
  }

  return { prompt, aspectRatio, resolution, outputFormat, modelSettings, openaiSizeMode, openaiWidth, openaiHeight,
    bflSizeMode, bflWidth, bflHeight, useGoogleSearch, useIntuvioBrandGuidelines, intuvioLogo,
    selectedModels, inputFiles, logoFile, formats };
}

async function generateImages(body, files = [], { outputDirectory, budgetReserved = false } = {}) {
  let inputProcessing;
  try {
    let validated;
    try {
      validated = validateImageRequest(body, files);
    } catch (error) {
      return { status: 400, data: { error: error.message } };
    }
    const {
      prompt, aspectRatio, resolution, outputFormat, modelSettings, openaiSizeMode, openaiWidth, openaiHeight,
      bflSizeMode, bflWidth, bflHeight, useGoogleSearch, useIntuvioBrandGuidelines, intuvioLogo,
      selectedModels, inputFiles, logoFile
    } = validated;

    try {
      const hasGemini = selectedModelsIncludeProvider(selectedModels, 'google');
      const fileCount = Math.max(1, files.length);
      inputProcessing = await normalizeUploadedImages(files, {
        maxEdge: INPUT_IMAGE_MAX_EDGE,
        maxTotalBytes: hasGemini
          ? GEMINI_INLINE_IMAGE_BUDGET_BYTES - (logoFile ? logoFile.size : 0)
          : BFL_MAX_INPUT_IMAGE_BYTES * fileCount,
        maxFileBytes: BFL_MAX_INPUT_IMAGE_BYTES
      });
    } catch (processingError) {
      return { status: 400, data: { error: processingError.message } };
    }

    if (!budgetReserved) {
      const budgetResult = consumeGenerateBudget(selectedModels.length);
      if (!budgetResult.allowed) {
        return { status: 429, retryAfter: budgetResult.retryAfterSeconds, data: { error: budgetResult.error } };
      }
    }

    const generationPrompt = buildGenerationPrompt(prompt, useIntuvioBrandGuidelines, logoFile);

    // Build parts array based on input
    const parts = [];
    parts.push(generationPrompt);
    
    // Add images after the prompt for Gemini. Other providers read the uploaded files directly in their adapters.
    if (selectedModelsIncludeProvider(selectedModels, 'google') && inputFiles.length > 0) {
      for (const file of inputFiles) {
        const imagePart = fileToGenerativePart(file.path, file.mimetype);
        parts.push(imagePart);
      }
    }

    console.log('Sending image generation request');
    console.log('Intuvio brand guidelines:', useIntuvioBrandGuidelines === 'true' ? 'enabled' : 'disabled');
    console.log('Intuvio logo:', logoFile ? intuvioLogo : 'none');
    console.log('Number of input images:', inputFiles.length);
    console.log('Total parts in request:', parts.length);

    console.log(`Calling ${selectedModels.length} selected model(s) in parallel: ${selectedModels.join(', ')}`);
    const modelPromises = selectedModels.map((selectedModel) => generateWithSelectedImageModel(selectedModel, {
      prompt: generationPrompt,
      originalPrompt: prompt,
      imageTitle: body.imageTitle,
      imageKeywords: body.imageKeywords,
      files: inputFiles,
      selectedModels,
      aspectRatio,
      resolution,
      outputFormat,
      settings: modelSettings[selectedModel],
      openaiSizeMode,
      openaiWidth,
      openaiHeight,
      bflSizeMode,
      bflWidth,
      bflHeight,
      useGoogleSearch,
      parts,
      outputDirectory
    }));
    const settledModelResults = await Promise.allSettled(modelPromises);
    const modelResults = settledModelResults.map((settledResult, index) => {
      const id = selectedModels[index];
      const result = settledResult.status === 'fulfilled'
        ? settledResult.value : createUnhandledModelErrorResult(id, settledResult.reason);
      return { ...result, settings: modelSettings[id] };
    });

    const hasAnySuccess = modelResults.some((item) => item.image || item.text);
    if (!hasAnySuccess) {
      const allBlocked = modelResults.every((item) => item.errorCode === 'CONTENT_BLOCKED');
      return { status: allBlocked ? 422 : 502, data: {
        error: allBlocked
          ? 'Forespørselen ble avvist av alle valgte modeller.'
          : 'Ingen av de valgte modellene leverte et resultat.',
        inputProcessing,
        results: modelResults
      } };
    }

    if (modelResults.length === 1) {
      const single = modelResults[0];
      return { status: 200, data: {
        text: single.text,
        image: single.image,
        groundingMetadata: single.groundingMetadata,
        inputProcessing,
        results: modelResults
      } };
    }

    return { status: 200, data: {
      inputProcessing,
      results: modelResults
    } };

  } catch (error) {
    console.error('Image generation failed:', error?.name || 'Error');

    let errorMessage = 'Failed to generate content';
    
    if (error.message.includes('API_KEY')) {
      errorMessage = 'Invalid or missing Google API key. Please check your .env file.';
    } else if (error.message.includes('INVALID_ARGUMENT')) {
      errorMessage = 'Ugyldig foresporsel til modellen. Sjekk modellvalg og parametre.';
    } else if (error.message.includes('quota') || error.message.includes('QUOTA_EXCEEDED')) {
      errorMessage = 'API quota exceeded. Please try again later.';
    } else if (error.message.includes('safety') || error.message.includes('SAFETY')) {
      errorMessage = 'Content blocked by safety filters. Please try a different prompt.';
    } else if (error.message.includes('network') || error.message.includes('NETWORK')) {
      errorMessage = 'Network error. Please check your internet connection.';
    } else if (error.message.includes('UNSUPPORTED') || error.message.includes('not supported')) {
      errorMessage = 'This type of request is not supported by the model yet.';
    }
    
    return { status: 500, data: { error: errorMessage } };
  } finally {
    cleanupUploadedFiles(files);
  }
}

const studioData = path.resolve(readEnv('STUDIO_DATA_DIR') || path.join(__dirname, 'data'));
const webSvgDirectory = path.join(studioData, 'svg');
const videoStudio = require('./video-studio').createVideoStudio({ readEnv, directory: path.join(studioData, 'video') });
const { createStudioMcp } = require('./studio-mcp');
const studioMcp = createStudioMcp({
  readEnv, videoStudio, generateImages, reserveImageRuns: consumeGenerateBudget, validateImageRequest, imageCatalogue,
  defaultImageModel: DEFAULT_IMAGE_MODEL,
  directory: path.join(studioData, 'mcp')
});
app.use('/mcp', studioMcp.router);

app.use((req, res, next) => {
  if (!authEnabled) {
    return next();
  }

  const publicPaths = new Set(['/health', '/login', '/favicon.svg', '/robots.txt']);
  if (publicPaths.has(req.path)) {
    return next();
  }

  if (req.method === 'POST' && req.path === '/login') {
    return next();
  }

  if (hasValidAuthCookie(req)) {
    return next();
  }

  if (req.path.startsWith('/generate') || req.path.startsWith('/api/video') || req.path === '/api/image/model-advice') {
    return res.status(401).json({ error: 'Autentisering kreves.' });
  }

  return res.redirect('/login');
});
app.use('/api/video', videoStudio.router);
app.locals.videoStudio = videoStudio;
app.locals.studioMcp = studioMcp;

app.get('/generated-svg/:filename', (req, res) => {
  const { filename } = req.params;
  if (!/^[a-f0-9-]{36}\.svg$/.test(filename)) return res.sendStatus(404);
  res.set('Content-Security-Policy', "sandbox; default-src 'none'");
  return res.download(path.join(webSvgDirectory, filename), 'nano-banana-3.svg');
});
app.use(express.static('public'));

app.post('/api/image/model-advice', imageAdviceRateLimiter, async (req, res) => {
  const { aspectRatio = '16:9', resolution = '1K', outputFormat = 'standard', referenceCount = 0 } = req.body;
  const prompt = typeof req.body.prompt === 'string' ? req.body.prompt.trim() : '';
  const banana = IMAGE_MODEL_CONFIGS[NANO_BANANA_3];
  if (!prompt || prompt.length > 12000) return res.status(400).json({ error: 'Skriv en prompt på mellom 1 og 12 000 tegn.' });
  if (!banana.resolutions.includes(resolution) || !banana.outputFormats.includes(outputFormat)
      || typeof aspectRatio !== 'string' || !/^[1-9]\d?:[1-9]\d?$/.test(aspectRatio)
      || !Number.isInteger(referenceCount) || referenceCount < 0 || referenceCount > 14) {
    return res.status(400).json({ error: 'Sjekk oppløsning, format og antall referansebilder.' });
  }
  try {
    const advice = await suggestImageModels({
      client: genAI, model: DEFAULT_DESCRIPTION_MODEL, catalogue: imageCatalogue(),
      prompt, aspectRatio, resolution, outputFormat, referenceCount
    });
    return res.json(advice);
  } catch (error) {
    console.error(`Image model advice failed (${error?.name || 'Error'})`);
    return res.status(502).json({ error: 'Flash-Lite kunne ikke gi et modellforslag akkurat nå. Prøv igjen.' });
  }
});

app.post('/generate', generateIpRateLimiter, generateUserRateLimiter, upload.array('images', 14), async (req, res) => {
  const result = await generateImages(req.body, req.files);
  if (result.retryAfter) res.setHeader('Retry-After', String(result.retryAfter));
  res.status(result.status).json(result.data);
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Filen er for stor. Maksimum størrelse er 50MB per fil.' });
    }
    if (error.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ error: 'For mange filer. Maksimum 14 filer tillatt.' });
    }
    return res.status(400).json({ error: 'Fileopplastingsfeil: ' + error.message });
  }

  if (req.path && req.path.startsWith('/generate')) {
    return res.status(500).json({ error: 'Server feil: ' + error.message });
  }

  return next(error);
});

module.exports = app;
