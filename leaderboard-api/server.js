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
  moon_bloom_noir: 245,
  ghost_moth: 255,
  star_struck_noir: 285,
  spirit_wolf_noir: 295,
  dream_hop: 310,
  dark_roses_white: 320,
  amethyst_moon: 340,
  phantom_gaze: 360,
  dark_moon_raven: 380,
  frosty_skater: 390,
  moonflowers_spirit: 410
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

  const resultStats = await db.runTransaction(async (tx) => {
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
    const avatarDecoration = resolveDecoration(
      (progData && progData.avatarDecoration) || profileInput.avatarDecoration || 'none',
      totalSolved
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
      ...economy
    };
  });

  const uniqueProcessed = Array.from(new Set(processedKeys));
  return sendJson(res, 200, {
    ok: true,
    processedKeys: uniqueProcessed,
    stats: resultStats
  });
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

async function handlePushSend(req, res) {
  if (!PUSH_ADMIN_TOKEN || !ensureWebPush()) {
    return sendJson(res, 503, { ok: false, error: 'Push admin sending is not configured' });
  }
  if (!verifyAdminToken(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
  }

  const body = await readJsonBody(req);
  const rawCategory = body && body.category !== undefined ? String(body.category).trim() : '';
  const category = rawCategory === '' ? 'announcements' : rawCategory;
  if (!PUSH_CATEGORIES.includes(category)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid notification category' });
  }

  const title = sanitizePushTitle(body && body.title, 100);
  const message = sanitizePushBody(body && body.body, 400);
  const url = sanitizeNotificationUrl(body && body.url, category);
  const tag = sanitizePushTitle((body && body.tag) || `${category}-${Date.now()}`, 64) || `${category}-${Date.now()}`;
  const renotify = body && body.renotify === true;

  if (!title || !message) {
    return sendJson(res, 400, { ok: false, error: 'title and body are required' });
  }

  const { db } = ensureFirebase();
  const snap = await db.collection(PUSH_COLLECTION).get();
  const targets = [];
  snap.forEach((doc) => {
    const data = doc.data() || {};
    const prefs = normalizePushPrefs(data.prefs);
    if (prefs[category] && data.subscription && isValidPushEndpoint(data.subscription.endpoint)) {
      targets.push({ ref: doc.ref, subscription: data.subscription });
    }
  });

  const payload = JSON.stringify({ title, body: message, url, tag, category, renotify });
  const pushOptions = {
    TTL: category === 'sessions' ? 7200 : 86400,
    urgency: category === 'sessions' ? 'high' : 'normal'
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

  return sendJson(res, 200, {
    ok: true,
    category,
    totalSubscribers: snap.size,
    targeted: targets.length,
    sent,
    failed,
    pruned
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

      if (req.method === 'POST' && urlPath === '/api/leaderboard/sync') {
        return await handleSync(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/nameplate/buy') {
        return await handleNameplateBuy(req, res);
      }

      if (req.method === 'POST' && urlPath === '/api/nameplate/equip') {
        return await handleNameplateEquip(req, res);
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

      if (req.method === 'POST' && urlPath === '/api/push/send') {
        return await handlePushSend(req, res);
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
