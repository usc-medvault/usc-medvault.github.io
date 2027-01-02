import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import * as webpush from 'web-push';

const PORT = Number(process.env.PORT || 8080);
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || 'responsible-seat-34flp';
const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || 'medvault-db';
const QUIZ_BASE_URL = (process.env.QUIZ_BASE_URL || 'https://usc-medvault.github.io/quizzes').replace(/\/+$/, '');
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:95.zaak@gmail.com').trim();
const PUSH_ADMIN_TOKEN = (process.env.PUSH_ADMIN_TOKEN || '').trim();
const PUSH_COLLECTION = 'pushSubscriptions';
const PUSH_SEND_CONCURRENCY = 20;
const SCHEDULED_PUSH_COLLECTION = 'scheduledNotifications';
const SCHEDULE_TIME_ZONE = 'Africa/Cairo';
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_DIRECT_CLAIM_SEC = 19800; // 5h 30m (safe under GitHub Actions 6h cap)
const SCHEDULE_CLAIM_GRACE_MS = 180 * 1000;
const SCHEDULED_ID_RE = /^sch_[a-z0-9_]+$/;
const NOTIFICATION_FEED_COLLECTION = 'appMeta';
const NOTIFICATION_FEED_DOC_ID = 'notificationFeed';
const NOTIFICATION_FEED_MAX_ITEMS = 25;
const NOTIFICATION_FEED_CACHE_TTL_MS = 5 * 60 * 1000;
const NOTIFICATION_FEED_ERROR_BACKOFF_MS = 60 * 1000;

let vapidConfigured = false;
function ensureWebPush() {
  if (vapidConfigured) return true;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return false;
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  vapidConfigured = true;
  return true;
}

const MAX_BODY_BYTES = 128 * 1024;
const MAX_ATTEMPTS_PER_REQ = 100;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const MIN_REFRESH_INTERVAL_MS = 30 * 1000;
const TEA_CUP_MIN_PCT = 75;
const TEA_CUP_SUGAR_BONUS = 10;

export const NAMEPLATE_PRICES = Object.freeze({
  moon_bloom_noir: 95,
  ghost_moth: 105,
  amethyst_moon: 135,
  spirit_wolf_noir: 145,
  dream_hop: 155,
  dark_roses_white: 165,
  dark_roses_noir: 165,
  phantom_gaze: 185,
  dark_moon_raven: 190,
  frosty_skater: 195,
  moonflowers_spirit: 200
});

const DECOR_MIN_SOLVED = Object.freeze({
  none: 0,
  bronze: 25,
  tea_steam: 75,
  clinical_pulse: 150,
  laurel: 250,
  royal_halo: 400,
  hizb_crown: 600
});

export function sanitizeOwnedNameplates(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (typeof item === 'string' && Object.prototype.hasOwnProperty.call(NAMEPLATE_PRICES, item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function sanitizeEquippedNameplate(id, owned) {
  if (typeof id === 'string' && id === 'none') return 'none';
  if (typeof id === 'string' && Array.isArray(owned) && owned.includes(id) && Object.prototype.hasOwnProperty.call(NAMEPLATE_PRICES, id)) {
    return id;
  }
  return 'none';
}

export function computeSugarEconomy(firstTryCorrect, cupsEarned, spentSugarCubes) {
  const safeFirstTry = clampInt(firstTryCorrect || 0, 0, 10000);
  const safeCups = clampInt(cupsEarned || 0, 0, 500);
  const earnedSugarCubes = clampInt(safeFirstTry + safeCups * TEA_CUP_SUGAR_BONUS, 0, 1000000);
  const safeSpent = clampInt(spentSugarCubes || 0, 0, 1000000);
  const sugarCubes = Math.max(0, earnedSugarCubes - safeSpent);
  return { earnedSugarCubes, spentSugarCubes: safeSpent, sugarCubes };
}

function computeCupsFromQuizStats(quizStats, maxCups = 500) {
  let verifiedCups = 0;
  if (quizStats && typeof quizStats === 'object') {
    for (const qs of Object.values(quizStats)) {
      if (!qs || typeof qs !== 'object') continue;
      const safeAttempted = clampInt(qs.attempted || 0, 0, 10000);
      const safeCorrect = clampInt(qs.correct || 0, 0, safeAttempted);
      const safeTotal = clampInt(qs.totalMcqs || 0, 0, 10000);
      if (safeTotal > 0 && safeAttempted >= safeTotal && Math.round((safeCorrect / safeTotal) * 100) >= TEA_CUP_MIN_PCT) {
        verifiedCups++;
      }
    }
  }
  return clampInt(verifiedCups, 0, Math.min(500, Math.max(maxCups, 1)));
}

const GOOGLE_PHOTO_RE = /^https:\/\/lh[0-9]+\.googleusercontent\.com\/[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$/;
const SAFE_QUIZ_FILE_RE = /^[a-zA-Z0-9._-]+\.json$/;
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const UNICODE_CTRL_OR_FMT_RE = /\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}/gu;
const DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const catalogCache = {
  items: [],
  byId: new Map(),
  fetchedAt: 0,
  quizCache: new Map(), // quizId -> { rev, questionsByKey: Map, mcqCount: number, fetchedAt }
  quizFailAt: new Map() // quizId -> timestamp of last failed fetch
};

let firebaseAuth = null;
let firestoreDb = null;

function ensureFirebase() {
  if (firestoreDb && firebaseAuth) return { auth: firebaseAuth, db: firestoreDb };
  const app = getApps().length > 0 ? getApps()[0] : initializeApp({ projectId: PROJECT_ID });
  firebaseAuth = getAuth(app);
  firestoreDb = getFirestore(app, DATABASE_ID);
  return { auth: firebaseAuth, db: firestoreDb };
}

export function hashString(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (ch + i);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return 'q_' + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

export function computeQuestionBaseKey(q) {
  const normType = q && q.type === 'essay' ? 'essay' : 'mcq';
  const normText = String((q && q.question) || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (normType === 'mcq' && Array.isArray(q.options)) {
    const normOpts = q.options
      .map(o => String(o || '').trim().toLowerCase().replace(/\s+/g, ' '))
      .join('||');
    return hashString('v3|mcq|' + normText + '|' + normOpts + '|' + q.correctIndex);
  }
  const normModel = String((q && q.modelAnswer) || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return hashString('v3|essay|' + normText + '|' + normModel);
}

export function ensureQuestionKeys(questions) {
  if (!Array.isArray(questions)) return questions;
  const seen = Object.create(null);
  questions.forEach(q => {
    if (!q) return;
    const base = computeQuestionBaseKey(q);
    const count = (seen[base] || 0) + 1;
    seen[base] = count;
    q.key = count === 1 ? base : `${base}_${count}`;
  });
  return questions;
}

// Server-verified leaderboard grading accepts official MCQs ONLY (no self-graded essays).
export function isAnswerGraded(q, ans) {
  if (!q || q.type === 'essay' || ans === undefined || ans === null) return false;
  if (!Array.isArray(q.options) || !Number.isInteger(q.correctIndex)) return false;
  if (q.correctIndex < 0 || q.correctIndex >= q.options.length) return false;
  return Number.isInteger(ans) && ans >= 0 && ans < q.options.length;
}

export function isAnswerCorrect(q, ans) {
  if (!isAnswerGraded(q, ans)) return false;
  return ans === q.correctIndex;
}

export function sanitizeDisplayName(raw, fallback = 'Doctor') {
  const clean = (val) => {
    if (typeof val !== 'string') return '';
    const normalized = val
      .replace(/[\r\n\t]+/g, ' ')
      .replace(UNICODE_CTRL_OR_FMT_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
    return Array.from(normalized).slice(0, 40).join('').trim();
  };
  return clean(raw) || clean(fallback) || 'Doctor';
}

export function sanitizePhotoUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return '';
  return GOOGLE_PHOTO_RE.test(trimmed) ? trimmed : '';
}

const AVATAR_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export function sanitizeAvatarDataUrl(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (Buffer.byteLength(raw, 'utf8') > 150000) return '';
  return AVATAR_DATA_URL_RE.test(raw) ? raw : '';
}

export function resolveDecoration(rawId, verifiedTotalSolved) {
  if (typeof rawId !== 'string') return 'none';
  if (!Object.prototype.hasOwnProperty.call(DECOR_MIN_SOLVED, rawId)) return 'none';
  return verifiedTotalSolved >= DECOR_MIN_SOLVED[rawId] ? rawId : 'none';
}

export function clampInt(val, min, max) {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function makeLedgerKey(quizId, questionKey) {
  return crypto
    .createHash('sha256')
    .update(`${quizId}\0${questionKey}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

function getCairoDateStr(dateObj = new Date()) {
  return DAY_FORMATTER.format(dateObj);
}

function getYesterdayCairoStr(todayStr) {
  const [y, m, d] = todayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

export function computeNextServerStreak(prevStreak, hasNewVerifiedAttempt, todayStr = getCairoDateStr()) {
  const prev = prevStreak && typeof prevStreak === 'object' ? prevStreak : {};
  let count = clampInt(prev.count || 0, 0, 3650);
  let best = clampInt(Math.max(prev.best || 0, count), 0, 3650);
  let lastDate = typeof prev.lastDate === 'string' ? prev.lastDate : '';
  const yesterdayStr = getYesterdayCairoStr(todayStr);

  if (hasNewVerifiedAttempt) {
    if (lastDate === todayStr) {
      if (count < 1) count = 1;
    } else if (lastDate === yesterdayStr) {
      count = Math.min(3650, count + 1);
      lastDate = todayStr;
    } else {
      count = 1;
      lastDate = todayStr;
    }
    best = Math.max(best, count);
  } else if (lastDate !== todayStr && lastDate !== yesterdayStr) {
    count = 0;
  }

  return { count, best, lastDate };
}

function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (origin === 'https://usc-medvault.github.io') return true;
  return LOCALHOST_ORIGIN_RE.test(origin);
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        req.destroy();
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('Body must be a JSON object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching ${url}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function loadCatalog(force = false) {
  const now = Date.now();
  const age = now - catalogCache.fetchedAt;
  if (!force && catalogCache.items.length > 0 && age < CATALOG_TTL_MS) {
    return catalogCache;
  }
  if (force && catalogCache.fetchedAt > 0 && age < MIN_REFRESH_INTERVAL_MS) {
    return catalogCache;
  }
  const raw = await fetchJsonWithTimeout(`${QUIZ_BASE_URL}/index.json`);
  if (!Array.isArray(raw)) throw new Error('Invalid quiz catalog index');
  const items = [];
  const byId = new Map();
  for (const item of raw) {
    if (!item || typeof item.id !== 'string' || typeof item.file !== 'string') continue;
    if (!SAFE_QUIZ_FILE_RE.test(item.file) || item.file.includes('..')) continue;
    const entry = {
      id: item.id,
      file: item.file,
      rev: typeof item.rev === 'string' ? item.rev : '',
      questionCount: clampInt(item.questionCount || 0, 0, 10000)
    };
    items.push(entry);
    byId.set(entry.id, entry);
  }
  catalogCache.items = items;
  catalogCache.byId = byId;
  catalogCache.fetchedAt = now;
  return catalogCache;
}

async function loadQuizQuestions(quizId, forceRefresh = false) {
  await loadCatalog(forceRefresh);
  let meta = catalogCache.byId.get(quizId);
  if (!meta && !forceRefresh) {
    await loadCatalog(true);
    meta = catalogCache.byId.get(quizId);
  }
  if (!meta) return null;

  const now = Date.now();
  const lastFailAt = catalogCache.quizFailAt.get(quizId) || 0;
  if (lastFailAt > 0 && (now - lastFailAt) < MIN_REFRESH_INTERVAL_MS) {
    return null;
  }
  const cached = catalogCache.quizCache.get(quizId);
  if (cached && cached.rev === meta.rev && !forceRefresh && (now - cached.fetchedAt) < CATALOG_TTL_MS) {
    return cached;
  }
  if (cached && forceRefresh && (now - cached.fetchedAt) < MIN_REFRESH_INTERVAL_MS) {
    return cached;
  }

  let data;
  try {
    data = await fetchJsonWithTimeout(`${QUIZ_BASE_URL}/${encodeURIComponent(meta.file)}`);
    catalogCache.quizFailAt.delete(quizId);
  } catch (err) {
    catalogCache.quizFailAt.set(quizId, now);
    throw err;
  }
  const questions = Array.isArray(data && data.questions) ? data.questions.map(q => ({ ...q })) : [];
  ensureQuestionKeys(questions);
  const questionsByKey = new Map();
  let mcqCount = 0;
  for (const q of questions) {
    if (q && typeof q.key === 'string') {
      questionsByKey.set(q.key, q);
      if (
        q.type !== 'essay' &&
        Array.isArray(q.options) &&
        Number.isInteger(q.correctIndex) &&
        q.correctIndex >= 0 &&
        q.correctIndex < q.options.length
      ) {
        mcqCount++;
      }
    }
  }
  const entry = { rev: meta.rev, questionsByKey, mcqCount, fetchedAt: now };
  catalogCache.quizCache.set(quizId, entry);
  return entry;
}

function parseBearerToken(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return '';
  return header.slice(7).trim();
}

async function verifyGoogleUser(req, res) {
  const { auth, db } = ensureFirebase();
  const idToken = parseBearerToken(req);
  if (!idToken) {
    sendJson(res, 401, { ok: false, error: 'Missing Authorization Bearer token' });
    return null;
  }

  let decoded;
  try {
    decoded = await auth.verifyIdToken(idToken, false);
  } catch (err) {
    console.warn('ID token verification failed:', err && err.code ? err.code : 'unknown', err && err.message ? err.message : '');
    sendJson(res, 401, { ok: false, error: 'Invalid or expired ID token' });
    return null;
  }

  if (!decoded || !decoded.uid || decoded.firebase?.sign_in_provider !== 'google.com') {
    sendJson(res, 403, { ok: false, error: 'Google Sign-In is required' });
    return null;
  }
  return { decoded, db };
}

export function applyLegacyProgressBackfill({ progressJson, catalogById, quizLookup, recorded, quizStats }) {
  if (typeof progressJson !== 'string' || !progressJson.trim()) {
    return { complete: true, backfilledCount: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(progressJson);
  } catch {
    return { complete: true, backfilledCount: 0 };
  }
  const progressMap = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed.progressMap
    : null;
  if (!progressMap || typeof progressMap !== 'object' || Array.isArray(progressMap)) {
    return { complete: true, backfilledCount: 0 };
  }

  let complete = true;
  let backfilledCount = 0;
  for (const [quizId, prog] of Object.entries(progressMap)) {
    if (!catalogById.has(quizId) || !prog || typeof prog !== 'object' || Array.isArray(prog)) continue;
    const answers = prog.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) continue;
    const answerEntries = Object.entries(answers);
    if (answerEntries.length === 0) continue;

    const qEntry = quizLookup(quizId);
    if (!qEntry || !qEntry.questionsByKey) {
      complete = false;
      continue;
    }

    for (const [questionKey, answer] of answerEntries) {
      const q = qEntry.questionsByKey.get(questionKey);
      if (!q || q.type === 'essay') continue;
      if (!isAnswerGraded(q, answer)) continue;
      const entryKey = makeLedgerKey(quizId, questionKey);
      // Never overwrite an already-locked ledger record (e.g., post-update 1st try locked as 0)
      if (Object.prototype.hasOwnProperty.call(recorded, entryKey)) continue;
      const correct = isAnswerCorrect(q, answer) ? 1 : 0;
      recorded[entryKey] = correct;
      backfilledCount++;
      const prevQs = quizStats[quizId] || { attempted: 0, correct: 0, totalMcqs: qEntry.mcqCount || 0 };
      quizStats[quizId] = {
        attempted: clampInt(prevQs.attempted + 1, 0, 10000),
        correct: clampInt(prevQs.correct + correct, 0, 10000),
        totalMcqs: clampInt(qEntry.mcqCount || prevQs.totalMcqs, 0, 10000)
      };
    }
  }

  return { complete, backfilledCount };
}

async function handleSync(req, res) {
  const verified = await verifyGoogleUser(req, res);
  if (!verified) return;
  const { decoded, db } = verified;

  const body = await readJsonBody(req);
  const rawAttempts = Array.isArray(body.attempts) ? body.attempts : [];
  if (rawAttempts.length > MAX_ATTEMPTS_PER_REQ) {
    return sendJson(res, 400, { ok: false, error: `Maximum ${MAX_ATTEMPTS_PER_REQ} attempts per request` });
  }

  const profileInput = body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
    ? body.profile
    : {};

  let catalog;
  try {
    catalog = await loadCatalog(false);
  } catch (err) {
    console.error('Catalog load failed:', err.message);
    return sendJson(res, 502, { ok: false, error: 'Failed to load official quiz catalog' });
  }

  const gradedAttempts = [];
  const skippedKeys = [];
  const quizIdsNeeded = new Set();
  for (const a of rawAttempts) {
    if (a && typeof a.quizId === 'string' && a.quizId.length > 0 && a.quizId.length <= 80 &&
        typeof a.questionKey === 'string' && a.questionKey.length > 0 && a.questionKey.length <= 80) {
      quizIdsNeeded.add(a.quizId.trim());
    }
  }

  const loadedQuizzes = new Map();
  const retriedQuizIds = new Set();
  for (const quizId of quizIdsNeeded) {
    if (!catalog.byId.has(quizId)) continue;
    try {
      const qEntry = await loadQuizQuestions(quizId, false);
      if (qEntry) loadedQuizzes.set(quizId, qEntry);
    } catch (err) {
      console.error(`Failed loading quiz ${quizId}:`, err.message);
    }
  }

  // Pre-warm all official quiz JSONs before entering the Firestore transaction for one-time legacy backfill
  if (body.needsLegacyBackfill === true) {
    const missing = catalog.items.filter((item) => {
      if (loadedQuizzes.has(item.id)) return false;
      const cached = catalogCache.quizCache.get(item.id);
      return !(cached && cached.rev === item.rev);
    });
    if (missing.length > 0) {
      await Promise.allSettled(
        missing.map(async (item) => {
          try {
            const qEntry = await loadQuizQuestions(item.id, false);
            if (qEntry) loadedQuizzes.set(item.id, qEntry);
          } catch (err) {
            console.error(`Backfill quiz load failed ${item.id}:`, err.message);
          }
        })
      );
    }
  }

  for (const a of rawAttempts) {
    if (!a || typeof a.quizId !== 'string' || typeof a.questionKey !== 'string') continue;
    const quizId = a.quizId.trim();
    const questionKey = a.questionKey.trim();
    if (!quizId || !questionKey || quizId.length > 80 || questionKey.length > 80) continue;
    if (!catalog.byId.has(quizId)) continue;

    let qEntry = loadedQuizzes.get(quizId);
    let q = qEntry ? qEntry.questionsByKey.get(questionKey) : null;
    if (!q && !retriedQuizIds.has(quizId)) {
      retriedQuizIds.add(quizId);
      try {
        qEntry = await loadQuizQuestions(quizId, true);
        if (qEntry) {
          loadedQuizzes.set(quizId, qEntry);
          q = qEntry.questionsByKey.get(questionKey);
        }
      } catch (err) {
        console.error(`Retry quiz load failed ${quizId}:`, err.message);
      }
    }

    if (!q) continue;
    // Exclude self-graded essay questions from server-verified leaderboard; drain them from client queue
    if (q.type === 'essay') {
      skippedKeys.push(`${quizId}::${questionKey}`);
      continue;
    }
    if (!isAnswerGraded(q, a.answer)) continue;

    gradedAttempts.push({
      quizId,
      questionKey,
      entryKey: makeLedgerKey(quizId, questionKey),
      rawKey: `${quizId}::${questionKey}`,
      totalMcqs: qEntry.mcqCount,
      correct: isAnswerCorrect(q, a.answer) ? 1 : 0
    });
  }

  const uid = decoded.uid;
  const ledgerRef = db.collection('leaderboardLedger').doc(uid);
  const progressRef = db.collection('userProgress').doc(uid);
  const leaderboardRef = db.collection('leaderboard').doc(uid);
  const photoURL = sanitizePhotoUrl(decoded.picture || '');
  const processedKeys = [...skippedKeys];

  const txResult = await db.runTransaction(async (tx) => {
    const [ledgerSnap, progressSnap] = await Promise.all([
      tx.get(ledgerRef),
      tx.get(progressRef)
    ]);

    const prevLedger = ledgerSnap.exists ? (ledgerSnap.data() || {}) : null;
    const progData = progressSnap.exists ? (progressSnap.data() || {}) : null;

    const recorded = Object.create(null);
    if (prevLedger && prevLedger.recorded && typeof prevLedger.recorded === 'object') {
      for (const [k, v] of Object.entries(prevLedger.recorded)) {
        if (/^[a-f0-9]{32}$/.test(k) && (v === 1 || v === 0)) {
          recorded[k] = v;
        }
      }
    }

    const quizStats = Object.create(null);
    if (prevLedger && prevLedger.quizStats && typeof prevLedger.quizStats === 'object') {
      for (const [qid, qs] of Object.entries(prevLedger.quizStats)) {
        if (!catalog.byId.has(qid) || !qs || typeof qs !== 'object') continue;
        quizStats[qid] = {
          attempted: clampInt(qs.attempted || 0, 0, 10000),
          correct: clampInt(qs.correct || 0, 0, 10000),
          totalMcqs: clampInt(qs.totalMcqs || 0, 0, 10000)
        };
      }
    }

    let newRecordedCount = 0;
    for (const item of gradedAttempts) {
      if (!Object.prototype.hasOwnProperty.call(recorded, item.entryKey)) {
        recorded[item.entryKey] = item.correct;
        newRecordedCount++;
        const prevQs = quizStats[item.quizId] || { attempted: 0, correct: 0, totalMcqs: item.totalMcqs };
        quizStats[item.quizId] = {
          attempted: clampInt(prevQs.attempted + 1, 0, 10000),
          correct: clampInt(prevQs.correct + item.correct, 0, 10000),
          totalMcqs: clampInt(item.totalMcqs || prevQs.totalMcqs, 0, 10000)
        };
      } else if (quizStats[item.quizId] && item.totalMcqs > 0) {
        quizStats[item.quizId].totalMcqs = clampInt(item.totalMcqs, 0, 10000);
      }
      processedKeys.push(item.rawKey);
    }

    let legacyBackfilled = !!(prevLedger && prevLedger.legacyBackfilled === true);
    let backfilledCount = 0;
    if (!legacyBackfilled && progData && typeof progData.progressJson === 'string') {
      const bf = applyLegacyProgressBackfill({
        progressJson: progData.progressJson,
        catalogById: catalog.byId,
        quizLookup: (qid) => loadedQuizzes.get(qid) || catalogCache.quizCache.get(qid) || null,
        recorded,
        quizStats
      });
      backfilledCount = bf.backfilledCount;
      if (bf.complete) {
        legacyBackfilled = true;
      }
    } else if (!legacyBackfilled && !progData) {
      // No saved progress doc yet — nothing legacy to backfill
      legacyBackfilled = true;
    }

    let firstTryAttempted = 0;
    let firstTryCorrect = 0;
    const recordedObj = {};
    for (const [k, v] of Object.entries(recorded)) {
      recordedObj[k] = v;
      firstTryAttempted++;
      if (v === 1) firstTryCorrect++;
    }
    firstTryAttempted = clampInt(firstTryAttempted, 0, 10000);
    firstTryCorrect = clampInt(firstTryCorrect, 0, firstTryAttempted);
    const firstTryAccuracy = firstTryAttempted > 0
      ? clampInt(Math.round((firstTryCorrect / firstTryAttempted) * 100), 0, 100)
      : 0;

    // Every published leaderboard metric derives strictly from server-verified ledger data
    const quizStatsObj = {};
    for (const [qid, qs] of Object.entries(quizStats)) {
      const safeAttempted = clampInt(qs.attempted, 0, 10000);
      const safeCorrect = clampInt(qs.correct, 0, safeAttempted);
      const safeTotal = clampInt(qs.totalMcqs, 0, 10000);
      quizStatsObj[qid] = { attempted: safeAttempted, correct: safeCorrect, totalMcqs: safeTotal };
    }
    const maxCups = Math.min(500, Math.max(catalog.items.length, 1));
    const cupsEarned = computeCupsFromQuizStats(quizStatsObj, maxCups);
    const totalSolved = firstTryAttempted;
    const nextStreak = computeNextServerStreak(prevLedger ? prevLedger.streak : null, newRecordedCount > 0);
    const streakCount = clampInt(nextStreak.count, 0, 3650);

    // Preserve Sugar Cubes spending and owned/equipped nameplates across syncs
    const ownedNameplates = sanitizeOwnedNameplates(prevLedger && prevLedger.ownedNameplates);
    const equippedNameplate = sanitizeEquippedNameplate(prevLedger && prevLedger.equippedNameplate, ownedNameplates);
    const spentSugarCubes = clampInt((prevLedger && prevLedger.spentSugarCubes) || 0, 0, 1000000);
    const economy = computeSugarEconomy(firstTryCorrect, cupsEarned, spentSugarCubes);

    // Authoritative opt-in: /userProgress/{uid} MUST exist and explicitly have showOnLeaderboard === true
    const showOnLeaderboard = !!(progData && progData.showOnLeaderboard === true);

    const displayName = sanitizeDisplayName(
      (progData && progData.displayName) || profileInput.displayName || '',
      decoded.name || 'Doctor'
    );
    const effectiveSolvedForDecor = Math.max(
      totalSolved,
      clampInt((progData && progData.lifetimeSolved) || 0, 0, 100000)
    );
    const avatarDecoration = resolveDecoration(
      (progData && progData.avatarDecoration) || profileInput.avatarDecoration || 'none',
      effectiveSolvedForDecor
    );
    const avatarDataUrl = sanitizeAvatarDataUrl(progData && progData.avatarDataUrl);

    const ledgerWrite = {
      uid,
      recorded: recordedObj,
      quizStats: quizStatsObj,
      streak: nextStreak,
      firstTryCorrect,
      firstTryAttempted,
      showOnLeaderboard,
      ownedNameplates,
      equippedNameplate,
      spentSugarCubes: economy.spentSugarCubes,
      legacyBackfilled,
      createdAt: prevLedger && prevLedger.createdAt ? prevLedger.createdAt : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };
    tx.set(ledgerRef, ledgerWrite);

    if (showOnLeaderboard) {
      tx.set(leaderboardRef, {
        uid,
        displayName,
        avatarDecoration,
        nameplate: equippedNameplate,
        avatarDataUrl,
        photoURL: '',
        firstTryCorrect,
        firstTryAttempted,
        firstTryAccuracy,
        cupsEarned,
        totalSolved,
        streakCount,
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      tx.delete(leaderboardRef);
    }

    return {
      backfilledCount,
      stats: {
        firstTryCorrect,
        firstTryAttempted,
        firstTryAccuracy,
        cupsEarned,
        totalSolved,
        streakCount,
        avatarDecoration,
        showOnLeaderboard,
        ownedNameplates,
        equippedNameplate,
        legacyBackfilled,
        ...economy
      }
    };
  });

  if (!txResult.stats.showOnLeaderboard) {
    removeUserFromLeaderboardCache(uid);
  }

  const uniqueProcessed = Array.from(new Set(processedKeys));
  return sendJson(res, 200, {
    ok: true,
    processedKeys: uniqueProcessed,
    backfilledCount: txResult.backfilledCount,
    stats: txResult.stats
  });
}

const LEADERBOARD_LIMIT = 20;
const LEADERBOARD_CACHE_TTL_MS = 5 * 60 * 1000;
const LEADERBOARD_ERROR_BACKOFF_MS = 60 * 1000;
const leaderboardCache = {
  rows: [],
  fetchedAt: 0,
  inflight: null,
  lastErrorAt: 0
};

function isFirestoreQuotaErr(err) {
  if (!err) return false;
  if (err.code === 8 || String(err.code || '').toLowerCase() === 'resource-exhausted') return true;
  return /quota|resource[-_ ]?exhausted/i.test(String(err.message || ''));
}

function sanitizeLeaderboardRow(data) {
  const d = data && typeof data === 'object' ? data : {};
  return {
    uid: typeof d.uid === 'string' ? d.uid : '',
    displayName: typeof d.displayName === 'string' ? d.displayName : 'Doctor',
    avatarDecoration: typeof d.avatarDecoration === 'string' ? d.avatarDecoration : 'none',
    nameplate: typeof d.nameplate === 'string' ? d.nameplate : 'none',
    avatarDataUrl: typeof d.avatarDataUrl === 'string' ? d.avatarDataUrl : '',
    photoURL: '',
    firstTryCorrect: Number(d.firstTryCorrect) || 0,
    firstTryAttempted: Number(d.firstTryAttempted) || 0,
    firstTryAccuracy: Number(d.firstTryAccuracy) || 0,
    cupsEarned: Number(d.cupsEarned) || 0,
    totalSolved: Number(d.totalSolved) || 0,
    streakCount: Number(d.streakCount) || 0
  };
}

function removeUserFromLeaderboardCache(uid) {
  if (!uid || leaderboardCache.rows.length === 0) return;
  leaderboardCache.rows = leaderboardCache.rows.filter((r) => r && r.uid !== uid);
}

function patchNameplateInLeaderboardCache(uid, nameplateId) {
  if (!uid || leaderboardCache.rows.length === 0) return;
  leaderboardCache.rows = leaderboardCache.rows.map((r) => (
    r && r.uid === uid ? { ...r, nameplate: nameplateId } : r
  ));
}

async function fetchLeaderboardRowsFromDb(db) {
  const snap = await db.collection('leaderboard')
    .orderBy('firstTryCorrect', 'desc')
    .limit(LEADERBOARD_LIMIT)
    .get();
  return snap.docs.map((doc) => sanitizeLeaderboardRow(doc.data())).filter((r) => !!r.uid);
}

async function handleGetLeaderboard(req, res) {
  const verified = await verifyGoogleUser(req, res);
  if (!verified) return;
  const { db } = verified;

  const now = Date.now();
  const isFresh = leaderboardCache.fetchedAt > 0 && (now - leaderboardCache.fetchedAt) < LEADERBOARD_CACHE_TTL_MS;
  if (isFresh) {
    res.setHeader('Cache-Control', 'private, max-age=60');
    return sendJson(res, 200, {
      ok: true,
      limit: LEADERBOARD_LIMIT,
      fetchedAt: leaderboardCache.fetchedAt,
      cached: true,
      rows: leaderboardCache.rows
    });
  }

  if (leaderboardCache.lastErrorAt > 0 && (now - leaderboardCache.lastErrorAt) < LEADERBOARD_ERROR_BACKOFF_MS && leaderboardCache.rows.length > 0) {
    res.setHeader('Cache-Control', 'private, max-age=30');
    return sendJson(res, 200, {
      ok: true,
      limit: LEADERBOARD_LIMIT,
      fetchedAt: leaderboardCache.fetchedAt,
      cached: true,
      stale: true,
      rows: leaderboardCache.rows
    });
  }

  try {
    if (!leaderboardCache.inflight) {
      leaderboardCache.inflight = fetchLeaderboardRowsFromDb(db)
        .then((rows) => {
          leaderboardCache.rows = rows;
          leaderboardCache.fetchedAt = Date.now();
          leaderboardCache.lastErrorAt = 0;
          return rows;
        })
        .catch((err) => {
          leaderboardCache.lastErrorAt = Date.now();
          throw err;
        })
        .finally(() => {
          leaderboardCache.inflight = null;
        });
    }
    await leaderboardCache.inflight;
    res.setHeader('Cache-Control', 'private, max-age=60');
    return sendJson(res, 200, {
      ok: true,
      limit: LEADERBOARD_LIMIT,
      fetchedAt: leaderboardCache.fetchedAt,
      cached: false,
      rows: leaderboardCache.rows
    });
  } catch (err) {
    if (leaderboardCache.rows.length > 0) {
      res.setHeader('Cache-Control', 'private, max-age=30');
      return sendJson(res, 200, {
        ok: true,
        limit: LEADERBOARD_LIMIT,
        fetchedAt: leaderboardCache.fetchedAt,
        cached: true,
        stale: true,
        rows: leaderboardCache.rows
      });
    }
    if (isFirestoreQuotaErr(err)) {
      return sendJson(res, 429, {
        ok: false,
        code: 'resource-exhausted',
        error: 'Daily cloud quota reached — rankings will return after reset.'
      });
    }
    console.error('Leaderboard fetch failed:', err && err.message ? err.message : err);
    return sendJson(res, 502, { ok: false, error: 'Failed to load leaderboard' });
  }
}

const FIREBASE_AUTH_ORIGIN = 'https://responsible-seat-34flp.firebaseapp.com';
const CUSTOM_AUTH_HOST = 'usc-medvault.cloud.run';
const SAFE_PROXY_REQ_HEADERS = ['accept', 'accept-language', 'content-type', 'cookie', 'user-agent'];
const SAFE_PROXY_RES_HEADERS = ['content-type', 'cache-control', 'x-frame-options', 'content-security-policy', 'vary'];

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        req.destroy();
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

function isSafeProxyPath(rawPath) {
  if (rawPath.includes('..') || rawPath.includes('\\')) return false;
  try {
    const decoded = decodeURIComponent(rawPath);
    if (decoded.includes('..') || decoded.includes('\\')) return false;
  } catch {
    return false;
  }
  return true;
}

async function handleFirebaseAuthProxy(req, res, urlPath) {
  const isAuthPath = urlPath.startsWith('/__/auth/');
  const isFirebasePath = urlPath.startsWith('/__/firebase/');
  if (!isAuthPath && !isFirebasePath) return false;

  if (!isSafeProxyPath(urlPath)) {
    sendJson(res, 400, { ok: false, error: 'Invalid path' });
    return true;
  }

  const allowedMethods = isAuthPath ? ['GET', 'POST', 'HEAD'] : ['GET', 'HEAD'];
  if (!allowedMethods.includes(req.method)) {
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return true;
  }

  const forwardHeaders = {};
  for (const h of SAFE_PROXY_REQ_HEADERS) {
    if (req.headers[h] !== undefined) {
      forwardHeaders[h] = String(req.headers[h]);
    }
  }

  const fetchOpts = {
    method: req.method,
    headers: forwardHeaders,
    redirect: 'manual'
  };
  if (req.method === 'POST') {
    fetchOpts.body = await readRawBody(req);
  }

  const upstreamUrl = `${FIREBASE_AUTH_ORIGIN}${req.url}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, { ...fetchOpts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }

  res.statusCode = upstream.status;
  for (const h of SAFE_PROXY_RES_HEADERS) {
    const val = upstream.headers.get(h);
    if (val !== null) res.setHeader(h, val);
  }

  const location = upstream.headers.get('location');
  if (location !== null) {
    const host = String(req.headers.host || '').split(':')[0];
    const authPrefix = `${FIREBASE_AUTH_ORIGIN}/__/auth/`;
    if (host === CUSTOM_AUTH_HOST && location.startsWith(authPrefix)) {
      res.setHeader('location', `https://${CUSTOM_AUTH_HOST}/__/auth/${location.slice(authPrefix.length)}`);
    } else {
      res.setHeader('location', location);
    }
  }

  if (typeof upstream.headers.getSetCookie === 'function') {
    const cookies = upstream.headers.getSetCookie();
    if (cookies.length > 0) res.setHeader('set-cookie', cookies);
  }

  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.end(buf);
  return true;
}

const PUSH_CATEGORIES = Object.freeze(['newContent', 'sessions', 'motivation', 'announcements']);
const TRUSTED_EXTERNAL_PUSH_HOSTS = new Set([
  'meet.google.com',
  'zoom.us',
  'teams.microsoft.com',
  'teams.live.com',
  't.me',
  'telegram.me',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'discord.gg',
  'discord.com',
  'chat.whatsapp.com',
  'drive.google.com',
  'docs.google.com',
  'forms.gle'
]);

function isTrustedExternalPushHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return TRUSTED_EXTERNAL_PUSH_HOSTS.has(host) || host.endsWith('.zoom.us');
}

function isValidPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 16 || endpoint.length > 1024) return false;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || /^[0-9.]+$/.test(host) || host.includes(':')) {
    return false;
  }
  return true;
}

function isValidBase64UrlKey(val, minLen, maxLen) {
  return typeof val === 'string' && val.length >= minLen && val.length <= maxLen && /^[A-Za-z0-9_-]+=*$/.test(val);
}

function pushSubDocId(endpoint) {
  return crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 40);
}

export function normalizePushPrefs(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    newContent: src.newContent !== false,
    sessions: src.sessions !== false,
    motivation: src.motivation !== false,
    announcements: src.announcements !== false
  };
}

export function sanitizeNotificationUrl(rawUrl, category = 'announcements') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return './';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('./') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    return trimmed.slice(0, 512);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      const host = parsed.hostname.toLowerCase();
      if (host === 'usc-medvault.github.io') {
        return parsed.toString().slice(0, 512);
      }
      if ((category === 'sessions' || category === 'announcements') && isTrustedExternalPushHost(host)) {
        return parsed.toString().slice(0, 512);
      }
    }
  } catch {}
  return './';
}

export function sanitizePushTitle(val, maxLen = 100) {
  if (typeof val !== 'string') return '';
  const cleaned = val
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, maxLen).join('');
}

export function sanitizePushBody(val, maxLen = 400) {
  if (typeof val !== 'string') return '';
  const cleaned = val
    .replace(/\r\n|\r|\u2028|\u2029/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, '')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return Array.from(cleaned).slice(0, maxLen).join('');
}

function verifyAdminToken(req) {
  if (!PUSH_ADMIN_TOKEN) return false;
  const supplied = parseBearerToken(req);
  if (!supplied) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(PUSH_ADMIN_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function handlePushPublicKey(req, res) {
  const enabled = ensureWebPush();
  return sendJson(res, 200, {
    ok: true,
    enabled,
    publicKey: enabled ? VAPID_PUBLIC_KEY : ''
  });
}

async function handlePushSubscribe(req, res) {
  if (!ensureWebPush()) {
    return sendJson(res, 503, { ok: false, error: 'Push notifications are not configured yet' });
  }
  const body = await readJsonBody(req);
  const sub = body && body.subscription;
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
    return sendJson(res, 400, { ok: false, error: 'Missing subscription object' });
  }
  const endpoint = String(sub.endpoint || '').trim();
  const keys = sub.keys && typeof sub.keys === 'object' ? sub.keys : {};
  const p256dh = String(keys.p256dh || '').trim();
  const auth = String(keys.auth || '').trim();

  if (!isValidPushEndpoint(endpoint)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid push endpoint' });
  }
  if (!isValidBase64UrlKey(p256dh, 60, 140) || !isValidBase64UrlKey(auth, 16, 48)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid push encryption keys' });
  }

  const oldEndpoint = typeof body.oldEndpoint === 'string' ? body.oldEndpoint.trim() : '';
  const keepExistingPrefs = body.keepExistingPrefs === true;
  const hasRotation = keepExistingPrefs && isValidPushEndpoint(oldEndpoint) && oldEndpoint !== endpoint;
  let savedPrefs = normalizePushPrefs(body.prefs);

  const { db } = ensureFirebase();
  const ref = db.collection(PUSH_COLLECTION).doc(pushSubDocId(endpoint));
  const oldRef = hasRotation ? db.collection(PUSH_COLLECTION).doc(pushSubDocId(oldEndpoint)) : null;

  try {
    await db.runTransaction(async (tx) => {
      const reads = [tx.get(ref)];
      if (oldRef) reads.push(tx.get(oldRef));
      const [snap, oldSnap] = await Promise.all(reads);

      if (hasRotation && oldSnap && oldSnap.exists) {
        savedPrefs = normalizePushPrefs(oldSnap.data()?.prefs);
      }

      tx.set(ref, {
        subscription: {
          endpoint,
          keys: { p256dh, auth }
        },
        prefs: savedPrefs,
        createdAt: snap.exists && snap.data()?.createdAt ? snap.data().createdAt : FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      if (oldRef) {
        tx.delete(oldRef);
      }
    });
  } catch (err) {
    if (isFirestoreQuotaErr(err)) {
      return sendJson(res, 429, {
        ok: false,
        code: 'resource-exhausted',
        error: 'Daily cloud quota reached — will retry automatically after reset.'
      });
    }
    throw err;
  }

  return sendJson(res, 200, { ok: true, prefs: savedPrefs });
}

async function handlePushUnsubscribe(req, res) {
  const body = await readJsonBody(req);
  const endpoint = String((body && body.endpoint) || '').trim();
  if (!isValidPushEndpoint(endpoint)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid push endpoint' });
  }
  const { db } = ensureFirebase();
  await db.collection(PUSH_COLLECTION).doc(pushSubDocId(endpoint)).delete();
  return sendJson(res, 200, { ok: true });
}

const PUSH_TEST_COOLDOWN_MS = 15000;
const pushTestLastSent = new Map();

function prunePushTestCooldowns(now) {
  if (pushTestLastSent.size <= 2000) return;
  for (const [k, ts] of pushTestLastSent.entries()) {
    if ((now - ts) >= PUSH_TEST_COOLDOWN_MS) {
      pushTestLastSent.delete(k);
    }
  }
}

async function handlePushTest(req, res) {
  if (!ensureWebPush()) {
    return sendJson(res, 503, { ok: false, error: 'Push notifications are not configured yet' });
  }
  const body = await readJsonBody(req);
  const sub = body && body.subscription;
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
    return sendJson(res, 400, { ok: false, error: 'Missing subscription object' });
  }
  const endpoint = String(sub.endpoint || '').trim();
  const keys = sub.keys && typeof sub.keys === 'object' ? sub.keys : {};
  const p256dh = String(keys.p256dh || '').trim();
  const auth = String(keys.auth || '').trim();

  if (!isValidPushEndpoint(endpoint)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid push endpoint' });
  }
  if (!isValidBase64UrlKey(p256dh, 60, 140) || !isValidBase64UrlKey(auth, 16, 48)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid push encryption keys' });
  }

  const docId = pushSubDocId(endpoint);
  const now = Date.now();
  prunePushTestCooldowns(now);
  const lastSent = pushTestLastSent.get(docId) || 0;
  if (lastSent > 0 && (now - lastSent) < PUSH_TEST_COOLDOWN_MS) {
    return sendJson(res, 429, { ok: false, error: 'Please wait a few seconds before testing again.' });
  }

  let savedPrefs = normalizePushPrefs(body.prefs);
  const { db } = ensureFirebase();
  const ref = db.collection(PUSH_COLLECTION).doc(docId);

  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const existing = snap.data() || {};
        const exSub = existing.subscription || {};
        const exKeys = exSub.keys || {};
        const exPrefs = normalizePushPrefs(existing.prefs);
        const same = exSub.endpoint === endpoint
          && exKeys.p256dh === p256dh
          && exKeys.auth === auth
          && exPrefs.newContent === savedPrefs.newContent
          && exPrefs.sessions === savedPrefs.sessions
          && exPrefs.motivation === savedPrefs.motivation
          && exPrefs.announcements === savedPrefs.announcements;
        if (same) return;
      }
      tx.set(ref, {
        subscription: {
          endpoint,
          keys: { p256dh, auth }
        },
        prefs: savedPrefs,
        createdAt: snap.exists && snap.data()?.createdAt ? snap.data().createdAt : FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    });
  } catch (err) {
    if (isFirestoreQuotaErr(err)) {
      return sendJson(res, 429, {
        ok: false,
        code: 'resource-exhausted',
        error: 'Daily cloud quota reached — will retry automatically after reset.'
      });
    }
    throw err;
  }

  const payload = JSON.stringify({
    title: 'USC MedVault',
    body: 'الإشعارات شغالة بنجاح — أهلاً بك في حزب الشاي ☕',
    url: './',
    tag: 'medvault-test',
    category: 'announcements',
    renotify: true
  });

  try {
    await webpush.sendNotification(
      { endpoint, keys: { p256dh, auth } },
      payload,
      { TTL: 300, urgency: 'high' }
    );
  } catch (err) {
    const status = err && err.statusCode;
    if (status === 404 || status === 410) {
      ref.delete().catch(() => {});
      return sendJson(res, 410, {
        ok: false,
        expired: true,
        error: 'Push subscription expired — renewing automatically'
      });
    }
    console.warn('Web push test send failed:', status || 'unknown', err && err.message ? err.message : '');
    return sendJson(res, 502, { ok: false, error: 'Push service could not reach this device right now' });
  }

  pushTestLastSent.set(docId, Date.now());
  return sendJson(res, 200, { ok: true, delivered: true, prefs: savedPrefs });
}

const CAIRO_PARTS_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: SCHEDULE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

function getCairoParts(utcMs) {
  const parts = CAIRO_PARTS_FMT.formatToParts(new Date(utcMs));
  const out = {};
  for (const p of parts) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

export function formatCairoDateTime(utcMs) {
  const p = getCairoParts(utcMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)} (${SCHEDULE_TIME_ZONE})`;
}

export function cairoLocalToUtcMs(year, month, day, hour, minute, second = 0) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    throw Object.assign(new Error('Invalid Egypt date or time values'), { statusCode: 400 });
  }
  // Validate real calendar date (reject 2027-02-31, etc.)
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw Object.assign(new Error(`Invalid calendar date: ${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`), { statusCode: 400 });
  }
  const desiredAsUtc = check.getTime();
  // Two-pass offset convergence handles both UTC+2 winter and UTC+3 DST summer cleanly
  let guess = desiredAsUtc;
  for (let i = 0; i < 3; i++) {
    const p = getCairoParts(guess);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = desiredAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  // Verify the resolved UTC instant maps back to the requested local wall time
  const verified = getCairoParts(guess);
  if (verified.year !== year || verified.month !== month || verified.day !== day || verified.hour !== hour || verified.minute !== minute || verified.second !== second) {
    throw Object.assign(new Error('Requested time does not exist in Egypt (DST transition)'), { statusCode: 400 });
  }
  return guess;
}

function to24Hour(hour, ampm) {
  if (!ampm) {
    if (hour < 0 || hour > 23) throw Object.assign(new Error('Hour must be 0–23'), { statusCode: 400 });
    return hour;
  }
  if (hour < 1 || hour > 12) throw Object.assign(new Error('12-hour clock hour must be 1–12'), { statusCode: 400 });
  const isPm = ampm.toLowerCase() === 'pm';
  if (hour === 12) return isPm ? 12 : 0;
  return isPm ? hour + 12 : hour;
}

export function parseScheduleInput(raw, nowMs = Date.now()) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Object.assign(new Error('Missing send_at schedule value'), { statusCode: 400 });
  }
  const trimmed = raw.trim();
  let sendAtMs = null;
  let mode = 'date';

  // 1) Relative countdown timer (e.g. "3h 15m", "45m", "1d 2h 30m", "in 2 hours 15 mins", "+30s")
  const relClean = trimmed.replace(/^(?:in\s+|\+)/i, '').replace(/,/g, ' ').replace(/\band\b/gi, ' ').trim();
  const relTokenRe = /^(?:(\d+(?:\.\d+)?)\s*(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\s*)+$/i;
  if (relTokenRe.test(relClean)) {
    const unitRe = /(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)/gi;
    let totalMs = 0;
    let match;
    while ((match = unitRe.exec(relClean)) !== null) {
      const amount = Number(match[1]);
      const unit = match[2].toLowerCase();
      if (!Number.isFinite(amount) || amount < 0) {
        throw Object.assign(new Error(`Invalid timer value: "${trimmed}"`), { statusCode: 400 });
      }
      if (unit.startsWith('d')) totalMs += amount * 86400000;
      else if (unit.startsWith('h')) totalMs += amount * 3600000;
      else if (unit.startsWith('m')) totalMs += amount * 60000;
      else totalMs += amount * 1000;
    }
    if (totalMs < 1000) {
      throw Object.assign(new Error('Timer must be at least 1 second'), { statusCode: 400 });
    }
    sendAtMs = nowMs + Math.round(totalMs);
    mode = 'timer';
  }

  // 2) Time-only Egypt time (e.g. "20:00", "23:15:30", "8:30 PM", "8 PM")
  if (sendAtMs === null) {
    const timeOnlyMatch = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i.exec(trimmed);
    if (timeOnlyMatch && (timeOnlyMatch[2] !== undefined || timeOnlyMatch[4] !== undefined)) {
      const hour = to24Hour(Number(timeOnlyMatch[1]), timeOnlyMatch[4] || '');
      const minute = timeOnlyMatch[2] !== undefined ? Number(timeOnlyMatch[2]) : 0;
      const second = timeOnlyMatch[3] !== undefined ? Number(timeOnlyMatch[3]) : 0;
      const todayCairo = getCairoParts(nowMs);
      let candidate = cairoLocalToUtcMs(todayCairo.year, todayCairo.month, todayCairo.day, hour, minute, second);
      if (candidate <= nowMs - 30000) {
        const nextDayUtc = new Date(Date.UTC(todayCairo.year, todayCairo.month - 1, todayCairo.day + 1));
        candidate = cairoLocalToUtcMs(nextDayUtc.getUTCFullYear(), nextDayUtc.getUTCMonth() + 1, nextDayUtc.getUTCDate(), hour, minute, second);
      }
      sendAtMs = candidate;
      mode = 'time';
    }
  }

  // 3) Egypt local date + time without timezone suffix (e.g. "2026-12-30 20:00", "2026-12-30 8:30 PM", "2026-12-30T20:00:00")
  if (sendAtMs === null) {
    const dateTimeMatch = /^(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(trimmed);
    if (dateTimeMatch) {
      const year = Number(dateTimeMatch[1]);
      const month = Number(dateTimeMatch[2]);
      const day = Number(dateTimeMatch[3]);
      const hour = to24Hour(Number(dateTimeMatch[4]), dateTimeMatch[7] || '');
      const minute = Number(dateTimeMatch[5]);
      const second = dateTimeMatch[6] !== undefined ? Number(dateTimeMatch[6]) : 0;
      sendAtMs = cairoLocalToUtcMs(year, month, day, hour, minute, second);
      mode = 'date';
    }
  }

  // 4) Explicit ISO-8601 timestamp with Z or ±HH:MM offset
  if (sendAtMs === null && /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = Date.parse(trimmed.replace(' ', 'T'));
    if (Number.isFinite(parsed)) {
      sendAtMs = parsed;
      mode = 'iso';
    }
  }

  if (sendAtMs === null || !Number.isFinite(sendAtMs)) {
    throw Object.assign(
      new Error(`Could not understand send_at "${trimmed}". Use a timer like "45m" or "3h 15m", Egypt time like "20:00", or Egypt date/time like "2026-12-30 20:00".`),
      { statusCode: 400 }
    );
  }

  if (sendAtMs < nowMs - 60000) {
    throw Object.assign(
      new Error(`Scheduled time is in the past (current Egypt time: ${formatCairoDateTime(nowMs)}).`),
      { statusCode: 400 }
    );
  }
  if (sendAtMs < nowMs) sendAtMs = nowMs;
  if (sendAtMs - nowMs > MAX_SCHEDULE_AHEAD_MS) {
    throw Object.assign(new Error('Cannot schedule more than 365 days in advance'), { statusCode: 400 });
  }

  return {
    sendAtMs,
    sendAtIso: new Date(sendAtMs).toISOString(),
    sendAtCairo: formatCairoDateTime(sendAtMs),
    delaySec: Math.max(0, Math.round((sendAtMs - nowMs) / 1000)),
    mode
  };
}

export function makeScheduledId() {
  return `sch_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function requirePushAdmin(req, res) {
  if (!PUSH_ADMIN_TOKEN || !ensureWebPush()) {
    sendJson(res, 503, { ok: false, error: 'Push admin sending is not configured' });
    return false;
  }
  if (!verifyAdminToken(req)) {
    sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    return false;
  }
  return true;
}

export function sanitizeNotificationLinks(rawLinks, category = 'announcements', maxLinks = 6) {
  if (!Array.isArray(rawLinks)) return [];
  const safeMax = clampInt(Number(maxLinks) || 6, 1, 10);
  const out = [];
  const seen = new Set();
  for (const entry of rawLinks) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const label = sanitizePushTitle(entry.label, 80);
    const url = sanitizeNotificationUrl(entry.url, category);
    if (!label || !url || url === './' || seen.has(url)) continue;
    seen.add(url);
    out.push({ label, url });
    if (out.length >= safeMax) break;
  }
  return out;
}

function validatePushMessageInput(body) {
  const rawCategory = body && body.category !== undefined ? String(body.category).trim() : '';
  const category = rawCategory === '' ? 'announcements' : rawCategory;
  if (!PUSH_CATEGORIES.includes(category)) {
    throw Object.assign(new Error('Invalid notification category'), { statusCode: 400 });
  }
  const title = sanitizePushTitle(body && body.title, 100);
  const message = sanitizePushBody(body && body.body, 400);
  if (!title || !message) {
    throw Object.assign(new Error('title and body are required'), { statusCode: 400 });
  }
  const url = sanitizeNotificationUrl(body && body.url, category);
  const links = sanitizeNotificationLinks(body && body.links, category);
  const tag = sanitizePushTitle((body && body.tag) || `${category}-${Date.now()}`, 64) || `${category}-${Date.now()}`;
  const renotify = !!(body && body.renotify === true);
  return { category, title, body: message, url, links, tag, renotify };
}

const notificationFeedCache = {
  items: [],
  loaded: false,
  fetchedAt: 0,
  inflight: null,
  lastErrorAt: 0
};

export function makeNotificationFeedId() {
  return `ntf_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function sanitizeNotificationFeedItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!rawId) return null;
  const id = Array.from(rawId).slice(0, 64).join('');
  const rawCategory = typeof raw.category === 'string' ? raw.category.trim() : '';
  const category = PUSH_CATEGORIES.includes(rawCategory) ? rawCategory : 'announcements';
  const title = sanitizePushTitle(raw.title, 100);
  const body = sanitizePushBody(raw.body, 400);
  if (!title || !body) return null;
  const url = sanitizeNotificationUrl(raw.url, category);
  const links = sanitizeNotificationLinks(raw.links, category);
  const rawMs = Number(raw.createdAtMs);
  const createdAtMs = Number.isFinite(rawMs) && rawMs > 0 ? Math.round(rawMs) : 0;
  return links.length > 0
    ? { id, category, title, body, url, links, createdAtMs }
    : { id, category, title, body, url, createdAtMs };
}

export function mergeNotificationFeedItems(existingItems, newItem, maxItems = NOTIFICATION_FEED_MAX_ITEMS) {
  const safeMax = clampInt(Number(maxItems) || NOTIFICATION_FEED_MAX_ITEMS, 1, 100);
  const seen = new Set();
  const merged = [];
  const add = (candidate) => {
    const clean = sanitizeNotificationFeedItem(candidate);
    if (!clean || seen.has(clean.id)) return;
    seen.add(clean.id);
    merged.push(clean);
  };
  if (newItem) add(newItem);
  if (Array.isArray(existingItems)) {
    for (const item of existingItems) add(item);
  }
  merged.sort((a, b) => b.createdAtMs - a.createdAtMs);
  return merged.slice(0, safeMax);
}

async function appendNotificationFeedItem(db, item) {
  const ref = db.collection(NOTIFICATION_FEED_COLLECTION).doc(NOTIFICATION_FEED_DOC_ID);
  const nextItems = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prevItems = snap.exists && snap.data() && Array.isArray(snap.data().items)
      ? snap.data().items
      : [];
    const merged = mergeNotificationFeedItems(prevItems, item, NOTIFICATION_FEED_MAX_ITEMS);
    tx.set(ref, {
      items: merged,
      updatedAtMs: item.createdAtMs,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return merged;
  });
  notificationFeedCache.items = nextItems;
  notificationFeedCache.loaded = true;
  notificationFeedCache.fetchedAt = Date.now();
  notificationFeedCache.lastErrorAt = 0;
  return nextItems;
}

async function fetchNotificationFeedFromDb(db) {
  const snap = await db.collection(NOTIFICATION_FEED_COLLECTION).doc(NOTIFICATION_FEED_DOC_ID).get();
  if (!snap.exists) return [];
  const data = snap.data() || {};
  const rawItems = Array.isArray(data.items) ? data.items : [];
  return mergeNotificationFeedItems(rawItems, null, NOTIFICATION_FEED_MAX_ITEMS);
}

async function handleGetNotifications(req, res) {
  const now = Date.now();
  const isFresh = notificationFeedCache.loaded &&
    notificationFeedCache.fetchedAt > 0 &&
    (now - notificationFeedCache.fetchedAt) < NOTIFICATION_FEED_CACHE_TTL_MS;
  if (isFresh) {
    res.setHeader('Cache-Control', 'public, max-age=60');
    return sendJson(res, 200, {
      ok: true,
      fetchedAt: notificationFeedCache.fetchedAt,
      cached: true,
      items: notificationFeedCache.items
    });
  }

  if (
    notificationFeedCache.loaded &&
    notificationFeedCache.lastErrorAt > 0 &&
    (now - notificationFeedCache.lastErrorAt) < NOTIFICATION_FEED_ERROR_BACKOFF_MS
  ) {
    res.setHeader('Cache-Control', 'public, max-age=30');
    return sendJson(res, 200, {
      ok: true,
      fetchedAt: notificationFeedCache.fetchedAt,
      cached: true,
      stale: true,
      items: notificationFeedCache.items
    });
  }

  const { db } = ensureFirebase();
  try {
    if (!notificationFeedCache.inflight) {
      notificationFeedCache.inflight = fetchNotificationFeedFromDb(db)
        .then((items) => {
          notificationFeedCache.items = items;
          notificationFeedCache.loaded = true;
          notificationFeedCache.fetchedAt = Date.now();
          notificationFeedCache.lastErrorAt = 0;
          return items;
        })
        .catch((err) => {
          notificationFeedCache.lastErrorAt = Date.now();
          throw err;
        })
        .finally(() => {
          notificationFeedCache.inflight = null;
        });
    }
    await notificationFeedCache.inflight;
    res.setHeader('Cache-Control', 'public, max-age=60');
    return sendJson(res, 200, {
      ok: true,
      fetchedAt: notificationFeedCache.fetchedAt,
      cached: false,
      items: notificationFeedCache.items
    });
  } catch (err) {
    if (notificationFeedCache.loaded) {
      res.setHeader('Cache-Control', 'public, max-age=30');
      return sendJson(res, 200, {
        ok: true,
        fetchedAt: notificationFeedCache.fetchedAt,
        cached: true,
        stale: true,
        items: notificationFeedCache.items
      });
    }
    if (isFirestoreQuotaErr(err)) {
      return sendJson(res, 429, {
        ok: false,
        code: 'resource-exhausted',
        error: 'Notifications temporarily unavailable — try again shortly.'
      });
    }
    console.error('Notification feed fetch failed:', err && err.message ? err.message : err);
    return sendJson(res, 502, { ok: false, error: 'Failed to load notifications' });
  }
}

async function dispatchPushNow(db, { category, title, body, url, links, tag, renotify }) {
  const snap = await db.collection(PUSH_COLLECTION).get();
  const targets = [];
  snap.forEach((doc) => {
    const data = doc.data() || {};
    const prefs = normalizePushPrefs(data.prefs);
    if (prefs[category] && data.subscription && isValidPushEndpoint(data.subscription.endpoint)) {
      targets.push({ ref: doc.ref, subscription: data.subscription });
    }
  });

  const payload = JSON.stringify({ title, body, url, tag, category, renotify });
  const pushOptions = {
    TTL: category === 'sessions' ? 7200 : 86400,
    urgency: 'high'
  };
  let sent = 0;
  let failed = 0;
  let pruned = 0;

  for (let i = 0; i < targets.length; i += PUSH_SEND_CONCURRENCY) {
    const batch = targets.slice(i, i + PUSH_SEND_CONCURRENCY);
    await Promise.all(batch.map(async (target) => {
      try {
        await webpush.sendNotification(target.subscription, payload, pushOptions);
        sent++;
      } catch (err) {
        const status = err && err.statusCode;
        if (status === 404 || status === 410) {
          pruned++;
          try { await target.ref.delete(); } catch {}
        } else {
          failed++;
          console.warn('Web push send failed:', status || 'unknown', err && err.message ? err.message : '');
        }
      }
    }));
  }

  const feedItem = sanitizeNotificationFeedItem({
    id: makeNotificationFeedId(),
    category,
    title,
    body,
    url,
    links,
    createdAtMs: Date.now()
  });
  if (feedItem) {
    try {
      await appendNotificationFeedItem(db, feedItem);
    } catch (err) {
      console.warn('Notification feed append failed:', err && err.message ? err.message : err);
    }
  }

  return {
    category,
    totalSubscribers: snap.size,
    targeted: targets.length,
    sent,
    failed,
    pruned,
    feedId: feedItem ? feedItem.id : ''
  };
}

async function handlePushSend(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const body = await readJsonBody(req);
  const msg = validatePushMessageInput(body);
  const { db } = ensureFirebase();
  const result = await dispatchPushNow(db, msg);
  return sendJson(res, 200, { ok: true, ...result });
}

async function handlePushSchedule(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const body = await readJsonBody(req);
  const msg = validatePushMessageInput(body);
  const nowMs = Date.now();

  let sched;
  if (typeof body.sendAt === 'string' && body.sendAt.trim()) {
    sched = parseScheduleInput(body.sendAt, nowMs);
  } else if (typeof body.sendAtMs === 'number' && Number.isFinite(body.sendAtMs)) {
    let targetMs = Math.round(body.sendAtMs);
    if (targetMs < nowMs - 60000) {
      throw Object.assign(new Error(`Scheduled time is in the past (current Egypt time: ${formatCairoDateTime(nowMs)}).`), { statusCode: 400 });
    }
    if (targetMs < nowMs) targetMs = nowMs;
    if (targetMs - nowMs > MAX_SCHEDULE_AHEAD_MS) {
      throw Object.assign(new Error('Cannot schedule more than 365 days in advance'), { statusCode: 400 });
    }
    sched = {
      sendAtMs: targetMs,
      sendAtIso: new Date(targetMs).toISOString(),
      sendAtCairo: formatCairoDateTime(targetMs),
      delaySec: Math.max(0, Math.round((targetMs - nowMs) / 1000)),
      mode: 'ms'
    };
  } else {
    throw Object.assign(new Error('sendAt or sendAtMs is required'), { statusCode: 400 });
  }

  const claimBy = sanitizePushTitle(body && typeof body.claimBy === 'string' ? body.claimBy : '', 80);
  const maxDirectClaimSec = clampInt(Number(body && body.maxDirectClaimSec) || 0, 0, MAX_DIRECT_CLAIM_SEC);
  const directWait = Boolean(claimBy && sched.delaySec <= maxDirectClaimSec);
  const id = makeScheduledId();

  const { db } = ensureFirebase();
  await db.collection(SCHEDULED_PUSH_COLLECTION).doc(id).set({
    id,
    status: 'pending',
    category: msg.category,
    title: msg.title,
    body: msg.body,
    url: msg.url,
    tag: msg.tag,
    renotify: msg.renotify,
    sendAtMs: sched.sendAtMs,
    sendAtIso: sched.sendAtIso,
    sendAtCairo: sched.sendAtCairo,
    claimedBy: directWait ? claimBy : '',
    claimedUntilMs: directWait ? (sched.sendAtMs + SCHEDULE_CLAIM_GRACE_MS) : 0,
    sentAtMs: 0,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  invalidateScheduledNextCache(sched.sendAtMs);

  return sendJson(res, 200, {
    ok: true,
    id,
    status: 'pending',
    directWait,
    mode: sched.mode,
    category: msg.category,
    title: msg.title,
    url: msg.url,
    sendAtMs: sched.sendAtMs,
    sendAtIso: sched.sendAtIso,
    sendAtCairo: sched.sendAtCairo,
    delaySec: sched.delaySec
  });
}

async function handlePushScheduledList(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const parsedUrl = new URL(req.url || '/', 'http://localhost');
  const statusParam = (parsedUrl.searchParams.get('status') || 'pending').trim().toLowerCase();
  const showAll = statusParam === 'all';
  const nowMs = Date.now();
  const { db } = ensureFirebase();

  let snap;
  if (showAll) {
    snap = await db.collection(SCHEDULED_PUSH_COLLECTION).limit(100).get();
  } else {
    snap = await db.collection(SCHEDULED_PUSH_COLLECTION).where('status', '==', 'pending').limit(200).get();
  }

  const items = [];
  snap.forEach((doc) => {
    const d = doc.data() || {};
    items.push({
      id: d.id || doc.id,
      status: d.status || 'pending',
      category: d.category || 'announcements',
      title: d.title || '',
      body: d.body || '',
      url: d.url || './',
      renotify: !!d.renotify,
      sendAtMs: Number(d.sendAtMs) || 0,
      sendAtIso: d.sendAtIso || '',
      sendAtCairo: d.sendAtCairo || (d.sendAtMs ? formatCairoDateTime(Number(d.sendAtMs)) : ''),
      sentAtMs: Number(d.sentAtMs) || 0,
      claimedBy: d.claimedBy || '',
      claimedUntilMs: Number(d.claimedUntilMs) || 0,
      sendResult: d.sendResult || null
    });
  });

  items.sort((a, b) => (showAll ? b.sendAtMs - a.sendAtMs : a.sendAtMs - b.sendAtMs));
  return sendJson(res, 200, {
    ok: true,
    nowMs,
    nowCairo: formatCairoDateTime(nowMs),
    count: items.length,
    items
  });
}

async function handlePushScheduleCancel(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const body = await readJsonBody(req);
  const { db } = ensureFirebase();

  if (body && body.cancelAll === true) {
    const snap = await db.collection(SCHEDULED_PUSH_COLLECTION).where('status', '==', 'pending').limit(200).get();
    const batch = db.batch();
    const canceledIds = [];
    snap.forEach((doc) => {
      canceledIds.push(doc.id);
      batch.update(doc.ref, {
        status: 'canceled',
        updatedAt: FieldValue.serverTimestamp()
      });
    });
    if (canceledIds.length > 0) await batch.commit();
    return sendJson(res, 200, {
      ok: true,
      canceledCount: canceledIds.length,
      canceledIds
    });
  }

  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || id.length > 64 || !SCHEDULED_ID_RE.test(id)) {
    return sendJson(res, 400, { ok: false, error: 'Valid scheduled notification id is required' });
  }

  const ref = db.collection(SCHEDULED_PUSH_COLLECTION).doc(id);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw Object.assign(new Error('Scheduled notification not found'), { statusCode: 404 });
    }
    const data = snap.data() || {};
    if (data.status !== 'pending') {
      throw Object.assign(new Error(`Cannot cancel notification in status "${data.status}"`), { statusCode: 409 });
    }
    tx.update(ref, {
      status: 'canceled',
      updatedAt: FieldValue.serverTimestamp()
    });
    return { id, status: 'canceled', title: data.title || '', sendAtCairo: data.sendAtCairo || '' };
  });
  invalidateScheduledNextCache();

  return sendJson(res, 200, { ok: true, ...result });
}

async function handlePushScheduleClaim(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const body = await readJsonBody(req);
  const horizonSec = clampInt(Number(body && body.horizonSec) || 2700, 60, 3600);
  const workerId = sanitizePushTitle((body && body.workerId) || `cron-${Date.now()}`, 80) || `cron-${Date.now()}`;
  const nowMs = Date.now();
  const horizonMs = nowMs + horizonSec * 1000;

  const { db } = ensureFirebase();
  const snap = await db.collection(SCHEDULED_PUSH_COLLECTION).where('status', '==', 'pending').limit(200).get();

  const expiredRefs = [];
  const candidates = [];
  snap.forEach((doc) => {
    const d = doc.data() || {};
    const sendAtMs = Number(d.sendAtMs) || 0;
    const category = d.category || 'announcements';
    const maxLateMs = category === 'sessions' ? 2 * 3600 * 1000 : 6 * 3600 * 1000;
    if (sendAtMs > 0 && sendAtMs < nowMs - maxLateMs) {
      expiredRefs.push(doc.ref);
      return;
    }
    const claimedUntilMs = Number(d.claimedUntilMs) || 0;
    if (sendAtMs <= horizonMs && (!claimedUntilMs || claimedUntilMs <= nowMs)) {
      candidates.push({ ref: doc.ref, id: d.id || doc.id, sendAtMs, title: d.title || '', category, sendAtCairo: d.sendAtCairo || formatCairoDateTime(sendAtMs) });
    }
  });

  if (expiredRefs.length > 0) {
    const batch = db.batch();
    expiredRefs.forEach((ref) => {
      batch.update(ref, { status: 'expired', updatedAt: FieldValue.serverTimestamp() });
    });
    await batch.commit();
  }

  candidates.sort((a, b) => a.sendAtMs - b.sendAtMs);
  const claimed = [];
  for (const cand of candidates.slice(0, 10)) {
    const okItem = await db.runTransaction(async (tx) => {
      const s = await tx.get(cand.ref);
      if (!s.exists) return null;
      const d = s.data() || {};
      if (d.status !== 'pending') return null;
      const curClaimedUntil = Number(d.claimedUntilMs) || 0;
      if (curClaimedUntil > Date.now()) return null;
      const nextSendAtMs = Number(d.sendAtMs) || cand.sendAtMs;
      tx.update(cand.ref, {
        claimedBy: workerId,
        claimedUntilMs: Math.max(nextSendAtMs, Date.now()) + SCHEDULE_CLAIM_GRACE_MS,
        updatedAt: FieldValue.serverTimestamp()
      });
      return {
        id: d.id || cand.id,
        title: d.title || '',
        category: d.category || 'announcements',
        sendAtMs: nextSendAtMs,
        sendAtCairo: d.sendAtCairo || formatCairoDateTime(nextSendAtMs),
        waitMs: Math.max(0, nextSendAtMs - Date.now())
      };
    });
    if (okItem) claimed.push(okItem);
  }

  return sendJson(res, 200, {
    ok: true,
    nowMs,
    nowCairo: formatCairoDateTime(nowMs),
    expiredCount: expiredRefs.length,
    items: claimed
  });
}

async function handlePushScheduleDispatch(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const body = await readJsonBody(req);
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || id.length > 64 || !SCHEDULED_ID_RE.test(id)) {
    return sendJson(res, 400, { ok: false, error: 'Valid scheduled notification id is required' });
  }

  const { db } = ensureFirebase();
  const ref = db.collection(SCHEDULED_PUSH_COLLECTION).doc(id);

  const lock = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw Object.assign(new Error('Scheduled notification not found'), { statusCode: 404 });
    }
    const data = snap.data() || {};
    if (data.status !== 'pending') {
      return { skipped: true, reason: data.status || 'unknown', title: data.title || '' };
    }
    const sendAtMs = Number(data.sendAtMs) || 0;
    if (sendAtMs - Date.now() > 15000) {
      throw Object.assign(new Error('Too early to dispatch notification'), { statusCode: 409 });
    }
    tx.update(ref, {
      status: 'sending',
      updatedAt: FieldValue.serverTimestamp()
    });
    return { skipped: false, doc: data };
  });

  if (lock.skipped) {
    return sendJson(res, 200, { ok: true, id, skipped: true, reason: lock.reason, title: lock.title });
  }

  try {
    const sendResult = await dispatchPushNow(db, {
      category: lock.doc.category || 'announcements',
      title: lock.doc.title || '',
      body: lock.doc.body || '',
      url: lock.doc.url || './',
      tag: lock.doc.tag || `${lock.doc.category || 'announcements'}-${Date.now()}`,
      renotify: lock.doc.renotify === true
    });
    const sentAtMs = Date.now();
    await ref.update({
      status: 'sent',
      sentAtMs,
      sendResult,
      updatedAt: FieldValue.serverTimestamp()
    });
    invalidateScheduledNextCache();
    return sendJson(res, 200, {
      ok: true,
      id,
      status: 'sent',
      sentAtMs,
      sentAtCairo: formatCairoDateTime(sentAtMs),
      ...sendResult
    });
  } catch (err) {
    try {
      await ref.update({
        status: 'failed',
        lastError: String(err && err.message ? err.message : 'dispatch error').slice(0, 240),
        updatedAt: FieldValue.serverTimestamp()
      });
    } catch {}
    throw err;
  }
}

const SCHEDULED_TICK_CACHE_TTL_MS = 15 * 60 * 1000;
const SCHEDULED_TICK_ERROR_BACKOFF_MS = 60 * 1000;
const SCHEDULED_TICK_DUE_WINDOW_MS = 15 * 1000;
const scheduledNextCache = {
  nextSendAtMs: 0,
  loaded: false,
  fetchedAt: 0,
  lastErrorAt: 0
};

function invalidateScheduledNextCache(hintSendAtMs = 0) {
  const hint = Number(hintSendAtMs) || 0;
  if (hint > 0 && scheduledNextCache.loaded) {
    if (scheduledNextCache.nextSendAtMs === 0 || hint < scheduledNextCache.nextSendAtMs) {
      scheduledNextCache.nextSendAtMs = hint;
    }
    return;
  }
  scheduledNextCache.loaded = false;
  scheduledNextCache.fetchedAt = 0;
}

export function classifyScheduledPendingItems(items, nowMs, dueWindowMs = SCHEDULED_TICK_DUE_WINDOW_MS) {
  const due = [];
  const expired = [];
  let nextSendAtMs = 0;
  for (const item of (Array.isArray(items) ? items : [])) {
    if (!item || item.status !== 'pending') continue;
    const sendAtMs = Number(item.sendAtMs) || 0;
    const category = item.category || 'announcements';
    const maxLateMs = category === 'sessions' ? 2 * 3600 * 1000 : 6 * 3600 * 1000;
    if (sendAtMs > 0 && sendAtMs < nowMs - maxLateMs) {
      expired.push(item);
      continue;
    }
    if (sendAtMs > 0 && sendAtMs <= nowMs + dueWindowMs) {
      due.push(item);
    } else if (sendAtMs > 0 && (nextSendAtMs === 0 || sendAtMs < nextSendAtMs)) {
      nextSendAtMs = sendAtMs;
    }
  }
  due.sort((a, b) => (Number(a.sendAtMs) || 0) - (Number(b.sendAtMs) || 0));
  return { due, expired, nextSendAtMs };
}

async function handlePushScheduleTick(req, res) {
  if (!requirePushAdmin(req, res)) return;
  const nowMs = Date.now();

  if (
    scheduledNextCache.loaded &&
    scheduledNextCache.fetchedAt > 0 &&
    (nowMs - scheduledNextCache.fetchedAt) < SCHEDULED_TICK_CACHE_TTL_MS &&
    (scheduledNextCache.nextSendAtMs === 0 || scheduledNextCache.nextSendAtMs > nowMs + 60000)
  ) {
    return sendJson(res, 200, {
      ok: true,
      skipped: true,
      reason: 'none-due',
      cached: true,
      nextSendAtMs: scheduledNextCache.nextSendAtMs,
      nextSendAtCairo: scheduledNextCache.nextSendAtMs ? formatCairoDateTime(scheduledNextCache.nextSendAtMs) : '',
      nowCairo: formatCairoDateTime(nowMs)
    });
  }

  if (
    scheduledNextCache.lastErrorAt > 0 &&
    (nowMs - scheduledNextCache.lastErrorAt) < SCHEDULED_TICK_ERROR_BACKOFF_MS
  ) {
    return sendJson(res, 200, {
      ok: true,
      skipped: true,
      reason: 'error-backoff',
      nowCairo: formatCairoDateTime(nowMs)
    });
  }

  const { db } = ensureFirebase();
  let snap;
  try {
    snap = await db.collection(SCHEDULED_PUSH_COLLECTION).where('status', '==', 'pending').limit(50).get();
  } catch (err) {
    scheduledNextCache.lastErrorAt = Date.now();
    if (isFirestoreQuotaErr(err)) {
      return sendJson(res, 429, { ok: false, code: 'resource-exhausted', error: 'Daily cloud quota reached' });
    }
    throw err;
  }

  const rawItems = [];
  const refById = new Map();
  snap.forEach((doc) => {
    const d = doc.data() || {};
    const id = d.id || doc.id;
    refById.set(id, doc.ref);
    rawItems.push({ ...d, id });
  });

  const { due, expired, nextSendAtMs } = classifyScheduledPendingItems(rawItems, nowMs);

  if (expired.length > 0) {
    const batch = db.batch();
    for (const ex of expired) {
      const ref = refById.get(ex.id);
      if (ref) batch.update(ref, { status: 'expired', updatedAt: FieldValue.serverTimestamp() });
    }
    await batch.commit();
  }

  const dispatched = [];
  for (const cand of due.slice(0, 10)) {
    const ref = refById.get(cand.id);
    if (!ref) continue;
    const lock = await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return null;
      const d = s.data() || {};
      if (d.status !== 'pending') return null;
      const sendAtMs = Number(d.sendAtMs) || 0;
      if (sendAtMs - Date.now() > SCHEDULED_TICK_DUE_WINDOW_MS) return null;
      tx.update(ref, { status: 'sending', updatedAt: FieldValue.serverTimestamp() });
      return d;
    });
    if (!lock) continue;
    try {
      const sendResult = await dispatchPushNow(db, {
        category: lock.category || 'announcements',
        title: lock.title || '',
        body: lock.body || '',
        url: lock.url || './',
        tag: lock.tag || `${lock.category || 'announcements'}-${Date.now()}`,
        renotify: lock.renotify === true
      });
      const sentAtMs = Date.now();
      await ref.update({
        status: 'sent',
        sentAtMs,
        sendResult,
        updatedAt: FieldValue.serverTimestamp()
      });
      dispatched.push({ id: cand.id, title: lock.title || '', status: 'sent', sent: sendResult.sent, targeted: sendResult.targeted });
    } catch (err) {
      try {
        await ref.update({
          status: 'failed',
          lastError: String(err && err.message ? err.message : 'dispatch error').slice(0, 240),
          updatedAt: FieldValue.serverTimestamp()
        });
      } catch {}
      dispatched.push({ id: cand.id, title: lock.title || '', status: 'failed' });
    }
  }

  scheduledNextCache.nextSendAtMs = nextSendAtMs;
  scheduledNextCache.loaded = true;
  scheduledNextCache.fetchedAt = Date.now();
  scheduledNextCache.lastErrorAt = 0;

  return sendJson(res, 200, {
    ok: true,
    skipped: false,
    cached: false,
    expiredCount: expired.length,
    dispatchedCount: dispatched.length,
    dispatched,
    nextSendAtMs,
    nextSendAtCairo: nextSendAtMs ? formatCairoDateTime(nextSendAtMs) : '',
    nowCairo: formatCairoDateTime(nowMs)
  });
}

async function handleNameplateBuy(req, res) {
  const verified = await verifyGoogleUser(req, res);
  if (!verified) return;
  const { decoded, db } = verified;

  const body = await readJsonBody(req);
  const nameplateId = typeof body.nameplateId === 'string' ? body.nameplateId.trim() : '';
  if (!Object.prototype.hasOwnProperty.call(NAMEPLATE_PRICES, nameplateId)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid nameplate ID' });
  }

  const price = NAMEPLATE_PRICES[nameplateId];
  const uid = decoded.uid;
  const ledgerRef = db.collection('leaderboardLedger').doc(uid);
  const progressRef = db.collection('userProgress').doc(uid);
  const leaderboardRef = db.collection('leaderboard').doc(uid);

  const result = await db.runTransaction(async (tx) => {
    const [ledgerSnap, progressSnap, lbSnap] = await Promise.all([
      tx.get(ledgerRef),
      tx.get(progressRef),
      tx.get(leaderboardRef)
    ]);

    const prevLedger = ledgerSnap.exists ? (ledgerSnap.data() || {}) : {};
    const progData = progressSnap.exists ? (progressSnap.data() || {}) : null;
    const firstTryCorrect = clampInt(prevLedger.firstTryCorrect || 0, 0, 10000);
    const cupsEarned = computeCupsFromQuizStats(prevLedger.quizStats, 500);
    const owned = sanitizeOwnedNameplates(prevLedger.ownedNameplates);
    let spent = clampInt(prevLedger.spentSugarCubes || 0, 0, 1000000);

    let nextOwned = owned;
    if (!owned.includes(nameplateId)) {
      const currentEcon = computeSugarEconomy(firstTryCorrect, cupsEarned, spent);
      if (currentEcon.sugarCubes < price) {
        throw Object.assign(new Error('Not enough Sugar Cubes'), { statusCode: 400 });
      }
      nextOwned = [...owned, nameplateId];
      spent = clampInt(spent + price, 0, 1000000);
    }

    const equippedNameplate = nameplateId;
    const nextEconomy = computeSugarEconomy(firstTryCorrect, cupsEarned, spent);

    const ledgerPatch = {
      uid,
      ownedNameplates: nextOwned,
      equippedNameplate,
      spentSugarCubes: nextEconomy.spentSugarCubes,
      updatedAt: FieldValue.serverTimestamp()
    };
    if (!ledgerSnap.exists) {
      ledgerPatch.recorded = {};
      ledgerPatch.quizStats = {};
      ledgerPatch.streak = { count: 0, best: 0, lastDate: '' };
      ledgerPatch.firstTryCorrect = 0;
      ledgerPatch.firstTryAttempted = 0;
      ledgerPatch.showOnLeaderboard = !!(progData && progData.showOnLeaderboard === true);
      ledgerPatch.createdAt = FieldValue.serverTimestamp();
    }
    tx.set(ledgerRef, ledgerPatch, { merge: true });

    if (lbSnap.exists && progData && progData.showOnLeaderboard === true) {
      tx.update(leaderboardRef, {
        nameplate: equippedNameplate,
        updatedAt: FieldValue.serverTimestamp()
      });
    }

    return {
      ownedNameplates: nextOwned,
      equippedNameplate,
      ...nextEconomy
    };
  });

  return sendJson(res, 200, { ok: true, ...result });
}

async function handleNameplateEquip(req, res) {
  const verified = await verifyGoogleUser(req, res);
  if (!verified) return;
  const { decoded, db } = verified;

  const body = await readJsonBody(req);
  const nameplateId = typeof body.nameplateId === 'string' ? body.nameplateId.trim() : '';
  if (nameplateId !== 'none' && !Object.prototype.hasOwnProperty.call(NAMEPLATE_PRICES, nameplateId)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid nameplate ID' });
  }

  const uid = decoded.uid;
  const ledgerRef = db.collection('leaderboardLedger').doc(uid);
  const lbRef = db.collection('leaderboard').doc(uid);

  const result = await db.runTransaction(async (tx) => {
    const [ledgerSnap, lbSnap] = await Promise.all([
      tx.get(ledgerRef),
      tx.get(lbRef)
    ]);

    const prevLedger = ledgerSnap.exists ? (ledgerSnap.data() || {}) : {};
    const firstTryCorrect = clampInt(prevLedger.firstTryCorrect || 0, 0, 10000);
    const cupsEarned = computeCupsFromQuizStats(prevLedger.quizStats, 500);
    const owned = sanitizeOwnedNameplates(prevLedger.ownedNameplates);
    const spent = clampInt(prevLedger.spentSugarCubes || 0, 0, 1000000);

    if (nameplateId !== 'none' && !owned.includes(nameplateId)) {
      throw Object.assign(new Error('You do not own this nameplate yet'), { statusCode: 403 });
    }

    const ledgerPatch = {
      uid,
      ownedNameplates: owned,
      equippedNameplate: nameplateId,
      spentSugarCubes: spent,
      updatedAt: FieldValue.serverTimestamp()
    };
    if (!ledgerSnap.exists) {
      ledgerPatch.recorded = {};
      ledgerPatch.quizStats = {};
      ledgerPatch.streak = { count: 0, best: 0, lastDate: '' };
      ledgerPatch.firstTryCorrect = 0;
      ledgerPatch.firstTryAttempted = 0;
      ledgerPatch.showOnLeaderboard = false;
      ledgerPatch.createdAt = FieldValue.serverTimestamp();
    }
    tx.set(ledgerRef, ledgerPatch, { merge: true });

    if (lbSnap.exists) {
      tx.update(lbRef, {
        nameplate: nameplateId,
        updatedAt: FieldValue.serverTimestamp()
      });
    }

    return {
      ownedNameplates: owned,
      equippedNameplate: nameplateId,
      ...computeSugarEconomy(firstTryCorrect, cupsEarned, spent)
    };
  });

  patchNameplateInLeaderboardCache(uid, nameplateId);

  return sendJson(res, 200, { ok: true, ...result });
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0];

      if (urlPath.startsWith('/__/auth/') || urlPath.startsWith('/__/firebase/')) {
        await handleFirebaseAuthProxy(req, res, urlPath);
        return;
      }

      applyCors(req, res);

      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      if (req.method === 'GET' && urlPath === '/health') {
        return sendJson(res, 200, { ok: true, service: 'medvault-leaderboard-api' });
      }

      if (req.method === 'GET' && urlPath === '/api/leaderboard') {
        return await handleGetLeaderboard(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/leaderboard/sync') {
        return await handleSync(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/nameplate/buy') {
        return await handleNameplateBuy(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/nameplate/equip') {
        return await handleNameplateEquip(req, res);
      }

      if (req.method === 'GET' && urlPath === '/api/notifications') {
        return await handleGetNotifications(req, res);
      }

      if (req.method === 'GET' && urlPath === '/api/push/public-key') {
        return await handlePushPublicKey(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/subscribe') {
        return await handlePushSubscribe(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/unsubscribe') {
        return await handlePushUnsubscribe(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/test') {
        return await handlePushTest(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/send') {
        return await handlePushSend(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/schedule') {
        return await handlePushSchedule(req, res);
      }

      if (req.method === 'GET' && urlPath === '/api/push/scheduled') {
        return await handlePushScheduledList(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/scheduled/cancel') {
        return await handlePushScheduleCancel(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/scheduled/claim') {
        return await handlePushScheduleClaim(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/push/scheduled/dispatch') {
        return await handlePushScheduleDispatch(req, res);
      }

      if ((req.method === 'GET' || req.method === 'POST') && urlPath === '/api/push/scheduled/tick') {
        return await handlePushScheduleTick(req, res);
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const code = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
      if (code >= 500) console.error('Unhandled API error:', err);
      return sendJson(res, code, { ok: false, error: code >= 500 ? 'Internal server error' : err.message });
    }
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  ensureFirebase();
  const server = createServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`medvault-leaderboard-api listening on :${PORT} (project=${PROJECT_ID}, db=${DATABASE_ID})`);
  });
}
