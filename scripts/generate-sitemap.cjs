const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { MAX_EDITORIALS_PER_RUN, MIN_COLLECTION_VIDEOS, bootstrapCollections, buildFacts, discoverCandidates, getCollectionVideos, getOverlapBlocker, isQualified, trimEditorialIntro, validateManifest, wordCount } = require('./collection-engine.cjs');
const { buildModelsSitemap } = require('./build-models-sitemap.cjs');
const {
  TAG_DENYLIST,
  GENERIC_OR_BLOCKED_CATEGORY_SLUGS,
  CANONICAL_SLUG_ALIASES,
  toTagSlug,
  getQualifiedTagHubs,
} = require('../src/data/tagConfig.js');
const { ALL_CATEGORIES } = require('../src/data/allCategories.js');
const { PORNSTARS, MIN_PERFORMER_INDEX_VIDEOS, getVideosForPerformer } = require('../src/data/pornstars.js');
const { BEST_GUIDES } = require('../src/data/bestGuides.js');
const { EU_LANGS, EU_LOCALIZED_CATEGORY_SLUGS } = require('../src/lib/i18n.js');

const SITE_URL = 'https://www.nicevx.com';
const API_BASE = 'https://www.eporner.com/api/v2';
const PER_PAGE = 50;
// Start with a crawlable batch instead of submitting the full upstream catalog
// at once. Increase this only after Search Console shows the current batch is
// being crawled and indexed consistently.
// A rolling ceiling keeps Cloudflare's static file count and client payloads
// bounded while still allowing a 100-video daily refresh for many months.
const HARD_MAX_SITEMAP_VIDEOS = 8500;
const DEFAULT_MAX_SITEMAP_VIDEOS = HARD_MAX_SITEMAP_VIDEOS;
const requestedMaxVideos = Number.parseInt(process.env.SITEMAP_MAX_VIDEOS || '', 10);
const MAX_SITEMAP_VIDEOS = Number.isSafeInteger(requestedMaxVideos) && requestedMaxVideos > 0 ? Math.min(requestedMaxVideos, HARD_MAX_SITEMAP_VIDEOS) : DEFAULT_MAX_SITEMAP_VIDEOS;
const MAX_PAGES = Math.ceil(MAX_SITEMAP_VIDEOS / PER_PAGE);
const URLS_PER_SITEMAP = 5000; // Batas chunk
const BATCH_SIZE = 5;
// Expansion is opt-in. Existing curated records can refresh without spending
// DeepSeek credits or publishing a large untested batch.
const DEFAULT_MAX_AI_PER_RUN = 0;
const requestedAiBatchSize = Number.parseInt(process.env.SITEMAP_AI_BATCH_SIZE || '', 10);
const MAX_AI_PER_RUN = Number.isSafeInteger(requestedAiBatchSize) && requestedAiBatchSize >= 0 ? requestedAiBatchSize : DEFAULT_MAX_AI_PER_RUN;
const requestedMinimumNewVideos = Number.parseInt(process.env.SITEMAP_MIN_NEW_VIDEOS || '', 10);
const MIN_NEW_VIDEOS = Number.isSafeInteger(requestedMinimumNewVideos) && requestedMinimumNewVideos >= 0 ? requestedMinimumNewVideos : 0;
const requestedCollectionBatchSize = Number.parseInt(process.env.COLLECTION_AI_BATCH_SIZE || '', 10);
const MAX_COLLECTION_AI_PER_RUN = Number.isSafeInteger(requestedCollectionBatchSize) && requestedCollectionBatchSize >= 0 ? Math.min(requestedCollectionBatchSize, MAX_EDITORIALS_PER_RUN) : 0;
const requestedRevalidationBatchSize = Number.parseInt(process.env.SITEMAP_REVALIDATE_BATCH_SIZE || '', 10);
const REVALIDATE_BATCH_SIZE = Number.isSafeInteger(requestedRevalidationBatchSize) && requestedRevalidationBatchSize >= 0 ? Math.min(requestedRevalidationBatchSize, 200) : 0;
const REQUIRE_AI_CURATION = process.env.SITEMAP_REQUIRE_AI_CURATION !== 'false';
// Search snippets do not have a hard 120-180 character requirement. Keep a
// broad quality envelope so a factual DeepSeek response is not discarded just
// because it is a few words shorter or longer than the prompt target.
const MIN_DESCRIPTION_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 320;
const API_RETRIES = 3;
const API_TIMEOUT_MS = 15000;
const RUN_TIMESTAMP = new Date().toISOString();

// Konfigurasi AI
let aiProcessedCount = 0;
const newlyCuratedIds = new Set();
const AI_SEO_FILE = path.join(__dirname, '../src/data/ai-seo.json');
const CATALOG_FILE = path.join(__dirname, '../src/data/curated-video-catalog.json');
const SNAPSHOTS_FILE = path.join(__dirname, '../src/data/discovery-snapshots.json');
const COLLECTIONS_FILE = path.join(__dirname, '../src/data/collections.json');
let aiSeoData = {};
if (fs.existsSync(AI_SEO_FILE)) {
  try {
    aiSeoData = JSON.parse(fs.readFileSync(AI_SEO_FILE, 'utf-8'));
  } catch (e) {}
} else {
  if (!fs.existsSync(path.dirname(AI_SEO_FILE))) fs.mkdirSync(path.dirname(AI_SEO_FILE), { recursive: true });
}

let GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim() || null;
let DEEPSEEK_API_KEY = String(process.env.DEEPSEEK_API_KEY || '').trim() || null;
try {
  const envFile = fs.readFileSync(path.join(__dirname, '../.env'), 'utf-8');
  if (!GEMINI_API_KEY) {
    const geminiMatch = envFile.match(/GEMINI_API_KEY=["']?(.*?)["']?$/m);
    if (geminiMatch) GEMINI_API_KEY = geminiMatch[1].trim();
  }
  if (!DEEPSEEK_API_KEY) {
    const deepseekMatch = envFile.match(/DEEPSEEK_API_KEY=["']?(.*?)["']?$/m);
    if (deepseekMatch) DEEPSEEK_API_KEY = deepseekMatch[1].trim();
  }
} catch (e) {}

const GEMINI_MIN_INTERVAL_MS = Number.parseInt(process.env.GEMINI_MIN_INTERVAL_MS || '', 10) || 4300;
let lastGeminiCallAt = 0;

async function callGemini(prompt) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured');
  const model = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const elapsed = Date.now() - lastGeminiCallAt;
    const waitMs = lastGeminiCallAt > 0 ? Math.max(0, GEMINI_MIN_INTERVAL_MS - elapsed) : 0;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    lastGeminiCallAt = Date.now();

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.3
        }
      })
    });

    if ((res.status === 429 || res.status === 503) && attempt < 3) {
      const retryAfterSec = Number.parseInt(res.headers.get('retry-after') || '', 10);
      const backoffMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : res.status === 429
            ? attempt * 15000
            : attempt * 4000;
      console.warn(`[Gemini] HTTP ${res.status} (attempt ${attempt}/3); retrying in ${Math.round(backoffMs / 1000)}s...`);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      continue;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 160)}`);
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) throw new Error('Empty Gemini response text');
    return JSON.parse(rawText);
  }
}

async function callDeepSeek(prompt, maxTokens = 320, temperature = 0.3) {
  if (!DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY not configured');
  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEEPSEEK_API_KEY}`
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
      max_tokens: maxTokens,
      temperature
    })
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}`);
  const data = await res.json();
  return JSON.parse(data?.choices?.[0]?.message?.content || '{}');
}

const isResumeMode = process.argv.includes('--resume');
const isRebuildLocalMode = process.argv.includes('--rebuild-local-sitemaps');

const sitemapsDir = path.join(__dirname, '../public/sitemaps');
const publicDir = path.join(__dirname, '../public');
const sitemapStagingDir = path.join(publicDir, `.sitemaps-staging-${process.pid}`);
const sitemapIndexFile = path.join(publicDir, 'sitemap.xml');
const sitemapIndexStagingFile = path.join(publicDir, `.sitemap-${process.pid}.xml`);
let sitemapOutputDir = sitemapsDir;

// Global Set untuk mencegah duplikat 100%
const seenUrls = new Set();
let startPage = 1;
let currentChunkIndex = 1;
let currentChunkUrls = [];
let indexedVideoCount = 0;
let skippedUncuratedCount = 0;
let skippedSpamCount = 0;
let skippedEncodingCount = 0;
let skippedInvalidDateCount = 0;
const catalogCandidates = [];
const previouslyPublishedIds = new Set();
const chunkLastmods = new Map();
let staticSitemapLastmod = RUN_TIMESTAMP;
let categoriesSitemapLastmod = RUN_TIMESTAMP;
let modelsSitemapLastmod = RUN_TIMESTAMP;
let euSitemapLastmod = RUN_TIMESTAMP;

if (fs.existsSync(sitemapsDir)) {
  for (const file of fs.readdirSync(sitemapsDir).filter((name) => /^sitemap-video-\d+\.xml$/.test(name))) {
    const xml = fs.readFileSync(path.join(sitemapsDir, file), 'utf8');
    for (const match of xml.matchAll(/\/video\/[^<]*-([A-Za-z0-9]{11})<\/loc>/g)) previouslyPublishedIds.add(match[1]);
  }
}

// Daftar kategori valid (termasuk kategori utama pasar US & EU berdasarkan allCategories.js)
const VALID_CATEGORIES = ['adult porn', 'amateur', 'american', 'anal', 'anal teen', 'asian', 'asian anal', 'bbc', 'bbc interracial', 'bbw', 'bdsm', 'big ass', 'big ass latina', 'big boobs', 'big natural tits', 'big tits', 'black', 'blonde', 'blowjob', 'bondage', 'british', 'bukkake', 'busty', 'casting', 'cosplay', 'couple', 'creampie', 'cuckold', 'czech', 'deepthroat', 'dildo', 'double penetration', 'ebony', 'ebony big ass', 'european', 'female orgasm', 'fingering', 'first time', 'fisting', 'footjob', 'free porn', 'french', 'gangbang', 'german', 'hairy', 'handjob', 'hardcore', 'hd porn', 'hentai', 'homemade', 'hotwife', 'indian', 'indian homemade', 'interracial', 'interracial anal', 'italian', 'japanese', 'japanese milf', 'japanese sex', 'latina', 'latina anal', 'lesbian', 'lesbians', 'lingerie', 'massage', 'masturbation', 'mature', 'mature anal', 'milf', 'milf mom', 'mom', 'office', 'old man', 'orgasm', 'orgy', 'outdoor', 'pawg', 'petite', 'POV', 'public', 'redhead', 'rough', 'russian', 'solo', 'spanish', 'squirt', 'step', 'stepmom', 'stepsister', 'stockings', 'teen', 'teen anal', 'threesome'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NON_LATIN_TEST_RE = /[\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F]/;
const NON_LATIN_STRIP_RE = /[\u0400-\u04FF\u3000-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\uFF00-\uFFEF…「」『』【】（）〜・]+/g;

function normalizeUnicodeTypography(text) {
  return String(text || '').replace(/[\u{1D400}-\u{1D7FF}\uFF01-\uFF5E]+/gu, (m) => m.normalize('NFKC'));
}

// Eporner occasionally returns UTF-8 bytes that were decoded as Latin-1.
// Repair only when the candidate measurably removes mojibake markers, so valid
// accented text, Japanese, and emoji remain untouched.
function mojibakeScore(value) {
  const text = String(value || '');
  const replacementCharacters = (text.match(/\uFFFD/g) || []).length;
  const c1Controls = (text.match(/[\u0080-\u009F]/g) || []).length;
  const brokenUtf8Sequences = (text.match(/[\u00C2-\u00F4][\u0080-\u00BF]/g) || []).length;
  return replacementCharacters * 10 + c1Controls * 4 + brokenUtf8Sequences * 2;
}

function repairMojibake(value) {
  let current = String(value || '');

  for (let pass = 0; pass < 2; pass++) {
    const currentScore = mojibakeScore(current);
    if (currentScore === 0) break;

    // Latin-1 reversal is lossless only when every source character is a byte.
    if ([...current].some((character) => character.codePointAt(0) > 0xff)) break;

    const candidate = Buffer.from(current, 'latin1').toString('utf8');
    const candidateScore = mojibakeScore(candidate);
    if (candidate.includes('\uFFFD') || candidateScore >= currentScore) break;
    current = candidate;
  }

  return normalizeUnicodeTypography(current).normalize('NFC');
}

function toEnglishTitleCase(str) {
  const ACRONYMS = new Set(['HD', '4K', 'UHD', 'POV', 'MILF', 'JAV', 'BBC', 'BBW', 'BDSM', 'PAWG', 'VR', 'BWC', 'H-CUP', 'G-CUP', 'E-CUP', 'F-CUP', 'DSVR', 'SONE', 'ED093', 'URVRSP']);
  const MINOR = new Set(['a', 'an', 'the', 'and', 'or', 'for', 'in', 'on', 'with', 'to', 'by', 'at', 'of', 'from', 'as', 'into', 'her', 'his']);
  return String(str || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word, idx) => {
      const clean = word.replace(/[^A-Za-z0-9-]/g, '');
      const upper = clean.toUpperCase();
      if (ACRONYMS.has(upper) || /^[A-Z]{2,6}-\d{2,4}$/.test(upper)) return upper;
      const lower = clean.toLowerCase();
      if (idx > 0 && MINOR.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function needsEnglishTitleRepair(rawTitle, canonicalSlug = '') {
  const cleanTitle = normalizeUnicodeTypography(rawTitle || '').trim();
  const baseSlug = String(canonicalSlug || '').replace(/-[A-Za-z0-9]{11}$/, '');
  const hasNonLatin = NON_LATIN_TEST_RE.test(cleanTitle);
  const isCrypticHandle = /^badbarbiepriv\b/i.test(cleanTitle) || /^\d+[a-z]?$/i.test(cleanTitle);
  return hasNonLatin || isCrypticHandle || baseSlug === 'video' || (baseSlug.length > 0 && baseSlug.length < 4) || /^\d+$/.test(baseSlug);
}

function synthesizeEnglishTitle(rawTitle, seoDescription, canonicalSlug = '') {
  const nfkcTitle = normalizeUnicodeTypography(rawTitle || '').trim();
  if (!needsEnglishTitleRepair(rawTitle, canonicalSlug)) {
    return nfkcTitle;
  }

  const hasNonLatinAfterNfkc = NON_LATIN_TEST_RE.test(nfkcTitle);
  const isCrypticAfterNfkc = /^badbarbiepriv\b/i.test(nfkcTitle) || /^\d+[a-z]?$/i.test(nfkcTitle);
  const latinWordsAfterNfkc = nfkcTitle.match(/[A-Za-z]{3,}/g) || [];
  if (!hasNonLatinAfterNfkc && !isCrypticAfterNfkc && latinWordsAfterNfkc.length >= 4) {
    return toEnglishTitleCase(nfkcTitle);
  }

  const codeMatch = nfkcTitle.match(/\b([A-Z]{2,6}-?\d{2,4})\b/i);
  const codePrefix = codeMatch && !/^MILF\d+/i.test(codeMatch[1]) ? codeMatch[1].toUpperCase() : '';

  let desc = normalizeUnicodeTypography(seoDescription || '')
    .replace(NON_LATIN_STRIP_RE, ' ')
    .replace(/\bmilf\d+\b/gi, 'MILF')
    .replace(/\s+/g, ' ')
    .trim();

  if (!desc) return nfkcTitle || 'HD Adult Video';

  desc = desc
    .replace(/^(?:Watch|Experience|Explore|Discover|Enjoy|Stream)\s+(?:this\s+|a\s+|an\s+)?(?:exclusive\s+|raw\s+and\s+authentic\s+|raw\s+|vintage\s+)?/i, '')
    .replace(/^This\s+(?:amateur\s+webcam\s+clip|Japanese\s+amateur\s+hardcore\s+video|busty\s+brunette\s+amateur|brunette\s+teen)\s+(?:features\s+|delivers\s+)?(?:a\s+|an\s+)?/i, (m) => {
      return m.replace(/^This\s+/i, '').replace(/\s+(?:features|delivers)\s+(?:a\s+|an\s+)?/i, ' ');
    })
    .replace(/^A\s+suspicious\s+husband\s+sets\s+up\s+a\s+webcam\s+in\s+his\s+brother's\s+room\s+to\s+capture\s+/i, '');

  let clause = desc.split(/[.!?]/)[0].trim();
  clause = clause
    .replace(/\s*,?\s*with\s+the\s+title\s+.*$/i, '')
    .replace(/\s*,?\s*tagged\s+for\s+.*$/i, '')
    .replace(/\s*,?\s*offering\s+Asian\s+fans.*$/i, '')
    .replace(/\s*,?\s*delivering\s+an\s+intimate.*$/i, '')
    .replace(/\s+in\s+this\s+(?:amateur\s+|hardcore\s+)?(?:video|clip|scene|shoot).*$/i, '')
    .replace(/\s+stars\s+in\s+this\s+/i, ' in ')
    .replace(/\s+features\s+a\s+/i, ' with ')
    .replace(/\s+as\s+a\s+former\s+idol\s+/i, ' Former Idol ')
    .trim();

  const commaParts = clause.split(',');
  if (commaParts.length > 1 && commaParts[0].trim().split(/\s+/).length >= 6) {
    clause = commaParts[0].trim();
  }

  const words = clause.split(/\s+/).filter(Boolean);
  let selected = words.slice(0, 11).join(' ').replace(/[,:;–-]+$/, '');
  while (/\s+(?:with|in|on|for|by|and|or|to|from|at|as|while|before|after|under|between|during|her|his|their|my|a|an|the|this|that|of|into|featuring|using|showing|playing|sliding|holding|massaging|teasing|gently|deeply|two|natural|passionate|intimate|sensual|down|tiny|big|shy|public|rides|strips)$/i.test(selected)) {
    selected = selected.replace(/\s+\S+$/, '').replace(/[,:;–-]+$/, '');
  }

  let finalTitle = toEnglishTitleCase(selected);
  if (codePrefix && !finalTitle.toUpperCase().includes(codePrefix)) {
    finalTitle = `${codePrefix} ${finalTitle}`;
  }
  return finalTitle || nfkcTitle || 'HD Adult Video';
}

function hasSuspiciousEncoding(value) {
  return mojibakeScore(value) > 0;
}

function isLowQualityOrSpamVideo(video) {
  const title = repairMojibake(video?.title || '').trim();
  const tagsText = Array.isArray(video?.tags) ? video.tags.join(' ') : repairMojibake(video?.keywords || '');
  if (!title || title.length < 10) return 'short-title';
  if (/[\u200B-\u200D\uFEFF]/.test(title)) return 'zero-width-spam';
  if (/\b(chaturbate|stripchat|bongacams|camsoda|cam4|myfreecams|livejasmin|cb live)\b/i.test(`${title} ${tagsText}`)) return 'cam-brand';
  if (/webcam\s*room|(?:\*new\*|new!+)\s+.*webcam/i.test(title)) return 'dmca-webcam-spam';
  if (/^\s*[\p{L}\p{N}._\-@]{2,36}\s+(?:20\d{2}[-_\s./]\d{2}[-_\s./]\d{2}|\d{2}[-/.]\d{2}[-/.]20\d{2})(?:\s|$|T)/iu.test(title)) return 'cam-date';
  if (/^(?:BB\d+|HDR[A-Z0-9]+|[_A-Z0-9-]{4,14}|\d{6,}[a-z]?|link|thot|caty|chacha|goddess)$/i.test(title)) return 'bare-code';
  if (/\b(?:see everything at|watch more at|netlify\.app|ex vporn|porn one)\b/i.test(title)) return 'linkbait';
  if (/\d+(?:\.\d+)?[km]?\d*\s*days?\s+ago\b/i.test(title)) return 'scraped-age';
  if (/[\u{1F130}-\u{1F1FF}✔¿ĐɆ₱ⱤɄ฿ᖶᖇᗩᘺᘻᓰᒪ᙭ᓍ]/u.test(title)) return 'obfuscated-unicode';
  const nfkc = title.normalize('NFKC').trim();
  if (/[\u1D00-\u1DBF\u0250-\u02AF\u2100-\u214F\u{1D400}-\u{1D7FF}]/u.test(nfkc)) return 'weird-glyphs';
  if (/\$kv|Vv0|P4@11/i.test(title)) return 'leetspeak-spam';
  return null;
}

function normalizeVideo(video) {
  return {
    ...video,
    title: repairMojibake(video?.title),
    keywords: repairMojibake(video?.keywords)
  };
}

function normalizeAiSeoEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  return {
    ...entry,
    seoDescription: repairMojibake(entry.seoDescription),
    cleanedTags: Array.isArray(entry.cleanedTags) ? entry.cleanedTags.map((tag) => repairMojibake(tag)) : entry.cleanedTags,
    category: repairMojibake(entry.category)
  };
}

for (const [videoId, entry] of Object.entries(aiSeoData)) {
  aiSeoData[videoId] = normalizeAiSeoEntry(entry);
}

async function fetchJson(url, label, { retries = API_RETRIES, silent = false } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    let timeoutId;
    let timedOut = false;
    try {
      const controller = new AbortController();
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, API_TIMEOUT_MS);
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      const body = await response.text();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      try {
        return JSON.parse(body);
      } catch {
        throw new Error(`respons bukan JSON (${response.headers.get('content-type') || 'content-type tidak diketahui'})`);
      }
    } catch (error) {
      lastError = timedOut ? new Error(`timeout setelah ${API_TIMEOUT_MS / 1000} detik`) : error;
      if (!silent && attempt < retries) {
        console.warn(`[API] ${label} gagal (percobaan ${attempt}/${retries}): ${lastError.message}`);
      }
      if (attempt < retries) await sleep(attempt * 750);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }
  throw new Error(`${label} gagal setelah ${retries} percobaan: ${lastError?.message || 'unknown error'}`);
}

async function renameWithRetry(source, destination, label) {
  let lastError;
  for (let attempt = 1; attempt <= API_RETRIES; attempt++) {
    try {
      fs.renameSync(source, destination);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < API_RETRIES) await sleep(attempt * 250);
    }
  }
  throw new Error(`${label} gagal: ${lastError?.message || 'unknown error'}`);
}

async function persistAiSeoData() {
  const temporaryFile = `${AI_SEO_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(aiSeoData, null, 2), 'utf-8');
    await renameWithRetry(temporaryFile, AI_SEO_FILE, 'menyimpan ai-seo.json');
  } finally {
    if (fs.existsSync(temporaryFile)) fs.rmSync(temporaryFile, { force: true });
  }
}

function getPublicationDate(video) {
  const date = new Date(video?.added || '');
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function hasUsableCuration(entry) {
  const description = typeof entry?.seoDescription === 'string' ? entry.seoDescription.trim() : '';
  return !entry?.isSpam && typeof description === 'string' && description.length >= MIN_DESCRIPTION_LENGTH && description.length <= MAX_DESCRIPTION_LENGTH;
}

async function curateWithDeepSeek(video) {
  if (!GEMINI_API_KEY && !DEEPSEEK_API_KEY) return null;
  if (aiSeoData[video.id]) return aiSeoData[video.id]; // Sudah pernah diproses
  if (aiProcessedCount >= MAX_AI_PER_RUN) return null; // Limit tercapai

  aiProcessedCount++;
  console.log(`[AI] Menganalisis video: ${video.title}`);

  // priorityScore dihitung dari data views asli (bukan tebakan AI)
  // Views > 100k = 1.0, > 50k = 0.9, > 10k = 0.8, > 1k = 0.7, else = 0.6
  const views = parseInt(video.views) || 0;
  const priorityScore = views > 100000 ? 1.0 : views > 50000 ? 0.9 : views > 10000 ? 0.8 : views > 1000 ? 0.7 : 0.6;

  const categoryList = VALID_CATEGORIES.join(', ');

  // Fetch keywords nyata dari endpoint /video/id/ — endpoint /search/ hanya mengembalikan judul sebagai keywords
  let realKeywords = repairMojibake(video.keywords || '');
  try {
    const detailData = await fetchJson(`${API_BASE}/video/id/?id=${video.id}&format=json`, `detail video ${video.id}`, {
      retries: 2,
      silent: true
    });
    if (detailData?.keywords && detailData.keywords !== video.title) {
      realKeywords = repairMojibake(detailData.keywords);
    }
  } catch (_) {}

  const prompt = `Video details:
- Title: "${video.title}"
- Tags/keywords: ${realKeywords || 'none'}
- Views: ${views}

Tasks:
1. SEO Writer: Write a factually accurate, unique 1-2 sentence description in English (140–180 characters preferred).
   Rules:
   - MUST naturally incorporate 2–3 of the most relevant keywords from the Tags/keywords list above.
   - Base it strictly on the title AND tags — do NOT invent content not hinted at by the data.
   - Write for an adult (18+) audience. Do not hide the nature of the content.
   - Each video must have a structurally different sentence pattern — avoid starting every description with "Watch".

2. Keyword Cleanser: From the Tags/keywords above, return max 8 lowercase tags that are genuinely relevant to this specific video. Remove duplicates, typos, and tags unrelated to the title or content.

3. Category: Pick the single most specific category from this list ONLY: ${categoryList}. Avoid "adult porn" or "free porn" unless no specific act, performer trait, or niche applies.

4. Spam Detection: Set isSpam: true ONLY if the title shows clear signs of deception — e.g. keywords completely unrelated to each other (spam stuffing), nonsensical random characters, or obvious clickbait with no real content signal. Content category (straight, gay, lesbian, trans, etc.) is NEVER a spam indicator.

Respond ONLY with raw JSON:
{
  "seoDescription": "...",
  "cleanedTags": ["tag1", "tag2"],
  "category": "...",
  "isSpam": false
}`;

  try {
    let result = null;
    let usedProvider = 'unknown';
    if (GEMINI_API_KEY) {
      try {
        result = await callGemini(prompt);
        usedProvider = 'gemini';
      } catch (geminiErr) {
        console.warn(`[AI Warning] Gemini gagal (${geminiErr.message}). Fallback ke DeepSeek...`);
      }
    }
    if (!result && DEEPSEEK_API_KEY) {
      result = await callDeepSeek(prompt, 320, 0.3);
      usedProvider = 'deepseek';
    }
    if (!result) throw new Error('Semua provider AI (Gemini & DeepSeek) tidak menghasilkan respons');
    const seoDescription = repairMojibake(result.seoDescription).trim();
    if (!result.isSpam && (seoDescription.length < MIN_DESCRIPTION_LENGTH || seoDescription.length > MAX_DESCRIPTION_LENGTH)) {
      throw new Error(`deskripsi AI harus ${MIN_DESCRIPTION_LENGTH}-${MAX_DESCRIPTION_LENGTH} karakter`);
    }

    const cleanedTags = Array.isArray(result.cleanedTags) ? [...new Set(result.cleanedTags.map((tag) => repairMojibake(tag).trim().toLowerCase()).filter((tag) => tag.length > 1 && tag.length <= 40))].slice(0, 8) : [];
    const normalizedCategory = repairMojibake(result.category).trim().toLowerCase();
    const specificCategories = new Set(VALID_CATEGORIES.filter((c) => !['adult porn', 'free porn', 'hd porn'].includes(c)));
    const tagFallbackCategory = cleanedTags.find((tag) => specificCategories.has(tag)) || null;
    const category = specificCategories.has(normalizedCategory)
      ? normalizedCategory
      : tagFallbackCategory || (VALID_CATEGORIES.includes(normalizedCategory) ? normalizedCategory : 'adult porn');

    // Simpan secara atomik agar file tidak korup atau terkunci sementara di Windows.
    aiSeoData[video.id] = {
      seoDescription,
      cleanedTags,
      category,
      isSpam: Boolean(result.isSpam),
      priorityScore,
      ...(getPublicationDate(video) && {
        uploadDate: getPublicationDate(video)
      })
    };
    newlyCuratedIds.add(video.id);
    await persistAiSeoData();
    return aiSeoData[video.id];
  } catch (e) {
    console.error(`[AI Error] Gagal memproses ${video.id}: ${e.message}`);
    return null;
  }
}

function hasUnsafeCollectionEditorial(value) {
  const text = String(value || '');
  return hasSuspiciousEncoding(text) || /https?:\/\//i.test(text) || /\b(?:19|20)\d{2}\b/.test(text) || /\d/.test(text) || /\bNICEVX\s+(?:hosts|owns|produces|created)\b/i.test(text) || /\b(?:guaranteed|buffer-free|exclusive footage|watch time|interaction patterns|completion rates|publication gate|quality gate|sitemap|noindex|metadata packet|ranking algorithm|legal age|consensual|properly licensed)\b/i.test(text);
}

async function curateCollectionEditorial(collection, facts) {
  if ((!GEMINI_API_KEY && !DEEPSEEK_API_KEY) || MAX_COLLECTION_AI_PER_RUN === 0) return null;
  const prompt = `You are editing a factual collection page for NICEVX, an adult video discovery catalog that embeds third-party media.

Verified fact packet:
${JSON.stringify({
  name: facts.name,
  aliases: facts.aliases,
  videoCount: facts.videoCount,
  medianDurationSeconds: facts.medianDurationSeconds,
  totalViews: facts.totalViews,
  topTags: facts.topTags
})}

Return raw JSON with exactly these keys: intent, selectionRule, editorialIntro.

Rules:
- intent: one factual English sentence, between eighty and one hundred sixty characters.
- selectionRule: one factual English sentence, between eighty and two hundred twenty characters.
- editorialIntro: exactly five distinct paragraphs separated by blank lines. Each paragraph must contain ninety to one hundred five words, for a total between four hundred fifty and five hundred twenty five words.
- Write for a visitor choosing what to watch. Describe the category in plain English and explain how the visible duration, views, ratings, and related tags can help someone browse.
- Do not quote any number, date, performer, studio, website, or person name in the prose. The factual statistics panel displays numeric facts separately.
- Do not claim NICEVX hosts, owns, produces, endorses, or guarantees the videos.
- Do not invent scenes, performers, studios, production context, trends, or viewing quality.
- Do not discuss AI, prompts, metadata, algorithms, verification, publication rules, quality gates, indexing, sitemaps, APIs, or internal workflows.
- Do not claim access to watch time, interaction patterns, completion rates, consent checks, age checks, licensing reviews, or manual content reviews.
- Avoid repetitive promotional language and keyword stuffing.`;

  const messages = [{ role: 'user', content: prompt }];
  let previousDraft = '';
  let previousError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${DEEPSEEK_API_KEY}`
      },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages,
          response_format: { type: 'json_object' },
          max_tokens: 1800,
          temperature: 0.25
        })
      });
      if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
      const payload = await response.json();
      previousDraft = payload?.choices?.[0]?.message?.content || '';
      const result = JSON.parse(previousDraft);
      const intent = repairMojibake(result.intent).trim();
      const selectionRule = repairMojibake(result.selectionRule).trim();
      const untrimmedIntro = repairMojibake(result.editorialIntro).trim();
      const editorialIntro = trimEditorialIntro(untrimmedIntro);
      const paragraphs = editorialIntro.split(/\n\s*\n/).filter(Boolean);
      if (intent.length < 80 || intent.length > 160) throw new Error('intent harus 80-160 karakter');
      if (selectionRule.length < 80 || selectionRule.length > 220) throw new Error('selectionRule harus 80-220 karakter');
      if (wordCount(editorialIntro) < 400 || wordCount(editorialIntro) > 650) throw new Error(`editorialIntro berisi ${wordCount(editorialIntro)} kata; wajib 400-650 kata`);
      if (paragraphs.length < 4 || paragraphs.length > 6) throw new Error(`editorialIntro berisi ${paragraphs.length} paragraf; wajib 4-6 paragraf`);
      if ([intent, selectionRule, editorialIntro].some(hasUnsafeCollectionEditorial)) throw new Error('editorial mengandung klaim yang tidak diizinkan');
      return {
        ...collection,
        intent,
        selectionRule,
        editorialIntro,
        status: 'editorial-approved',
        editorialUpdatedAt: new Date().toISOString(),
        editorialFactsHash: facts.hash,
        source: editorialIntro !== untrimmedIntro ? 'deepseek-trimmed' : attempt === 0 ? 'deepseek' : 'deepseek-repaired'
      };
    } catch (error) {
      previousError = error.message;
      if (attempt < 2) {
        console.warn(`[Collection AI] ${collection.slug} memperbaiki draf: ${error.message}`);
        messages.push({ role: 'assistant', content: previousDraft });
        messages.push({
          role: 'user',
          content: `Rewrite the entire JSON response to fix this validation error: ${previousError}. Do not return the same draft. Keep every statement grounded in the original verified fact packet. The editorialIntro must have exactly five blank-line-separated paragraphs and total between four hundred fifty and five hundred twenty five words.`
        });
      } else console.error(`[Collection AI] ${collection.slug} ditolak setelah perbaikan: ${error.message}`);
    }
  }
  return null;
}

async function refreshCollections(catalog) {
  const original = readJsonFile(COLLECTIONS_FILE, []);
  let collections = bootstrapCollections(original, catalog);

  if (MAX_COLLECTION_AI_PER_RUN > 0) {
    const discovered = discoverCandidates(collections, catalog);
    if (discovered.length) {
      collections = [...collections, ...discovered];
      console.log(`[Collections] ${discovered.length} kandidat baru: ${discovered.map((item) => item.slug).join(', ')}`);
    }

    const editorialQueue = collections
      .filter((collection) => collection.status !== 'editorial-approved')
      .filter((collection) => getCollectionVideos(collection, catalog).length >= MIN_COLLECTION_VIDEOS)
      .filter((collection) => !getOverlapBlocker(collection, collections, catalog))
      .sort((left, right) => Number(left.source === 'automatic') - Number(right.source === 'automatic') || getCollectionVideos(right, catalog).length - getCollectionVideos(left, catalog).length || left.slug.localeCompare(right.slug))
      .slice(0, MAX_COLLECTION_AI_PER_RUN);

    for (const queued of editorialQueue) {
      const curated = await curateCollectionEditorial(queued, buildFacts(queued, catalog));
      if (curated) collections = collections.map((collection) => (collection.slug === curated.slug ? curated : collection));
    }
  }

  const errors = validateManifest(collections, catalog);
  if (errors.length) throw new Error(`Manifest collection tidak valid: ${errors.join('; ')}`);
  if (JSON.stringify(collections) !== JSON.stringify(original)) await writeJsonAtomic(COLLECTIONS_FILE, collections);
  return collections;
}

function slugify(text) {
  return (
    repairMojibake(text)
      .normalize('NFKC')
      .toLowerCase()
      // Keep this transformation aligned with VideoCard.createSlug so sitemap
      // URLs and internal links always resolve to the same canonical URL.
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '')
  );
}

function buildCanonicalSlug(title, id) {
  const titleSlug = slugify(title);
  return `${titleSlug || 'video'}-${id}`;
}

function initState() {
  if (!isResumeMode) {
    console.log('🧪 [Fresh Mode] Membuat sitemap di staging; sitemap aktif akan diganti hanya setelah proses berhasil.');
    if (fs.existsSync(sitemapStagingDir)) fs.rmSync(sitemapStagingDir, { recursive: true, force: true });
    fs.mkdirSync(sitemapStagingDir, { recursive: true });
    sitemapOutputDir = sitemapStagingDir;
    return;
  }

  if (!fs.existsSync(sitemapsDir)) fs.mkdirSync(sitemapsDir, { recursive: true });

  const files = fs.readdirSync(sitemapsDir).filter((f) => f.startsWith('sitemap-video-') && f.endsWith('.xml'));
  if (files.length === 0) return;

  let totalVideoUrls = 0;
  for (const file of files) {
    const num = parseInt(file.replace('sitemap-video-', '').replace('.xml', ''));
    if (num > currentChunkIndex) {
      currentChunkIndex = num;
    }

    const content = fs.readFileSync(path.join(sitemapsDir, file), 'utf-8');
    const matches = content.match(/<loc>(.*?)<\/loc>/g);
    if (matches) {
      matches.forEach((m) => {
        const url = m.replace('<loc>', '').replace('</loc>', '');
        seenUrls.add(url);
        totalVideoUrls++;
        indexedVideoCount++;
      });
    }
  }

  // Start a new chunk instead of appending to avoid parsing complex Video XMLs
  currentChunkIndex++;
  currentChunkUrls = [];

  // Hitung harus mulai dari halaman API ke berapa
  startPage = Math.floor(totalVideoUrls / PER_PAGE) + 1;
  if (startPage > 1) {
    console.log(`[Emergency Resume] Ditemukan ${totalVideoUrls} video di disk. Melanjutkan dari Halaman API ${startPage}...`);
  }
}

function escapeXml(unsafe) {
  const safeText = repairMojibake(unsafe).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  return safeText.replace(/[<>&'"]/g, function (c) {
    switch (c) {
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '&':
        return '&amp;';
      case "'":
        return '&apos;';
      case '"':
        return '&quot;';
    }
  });
}

function toW3cDate(value, fallback = '2025-01-01T00:00:00.000Z') {
  const timestamp = Date.parse(value || '');
  return Number.isNaN(timestamp) ? fallback : new Date(timestamp).toISOString();
}

function latestDate(values, fallback = '2025-01-01T00:00:00.000Z') {
  const timestamps = values.map((value) => Date.parse(value || '')).filter(Number.isFinite);
  return timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : fallback;
}

function gitLastModified(relativePath, fallback = '2025-01-01T00:00:00.000Z') {
  try {
    const result = execFileSync('git', ['log', '-1', '--format=%cI', '--', relativePath], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return toW3cDate(result, fallback);
  } catch (_) {
    return fallback;
  }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

async function writeJsonAtomic(file, value) {
  const temporaryFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(value, null, 2), 'utf8');
  try {
    await renameWithRetry(temporaryFile, file, `menyimpan ${path.basename(file)}`);
  } finally {
    if (fs.existsSync(temporaryFile)) fs.rmSync(temporaryFile, { force: true });
  }
}

function percentile(value, values) {
  if (values.length < 2) return 0.5;
  const below = values.filter((candidate) => candidate < value).length;
  const equal = values.filter((candidate) => candidate === value).length;
  return (below + (equal - 1) / 2) / (values.length - 1);
}

function isoDuration(seconds) {
  const duration = Number.parseInt(seconds, 10) || 0;
  if (!duration) return null;
  const hours = Math.floor(duration / 3600);
  const minutes = Math.floor((duration % 3600) / 60);
  const remainingSeconds = duration % 60;
  return `PT${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}${remainingSeconds ? `${remainingSeconds}S` : ''}`;
}

async function refreshCatalogBatch(catalog) {
  if (!REVALIDATE_BATCH_SIZE || catalog.length === 0) return catalog;
  const count = Math.min(REVALIDATE_BATCH_SIZE, catalog.length);
  // Always revalidate the oldest-synced videos first so dead videos are caught systematically.
  const orderedByAge = [...catalog].sort(
    (left, right) => (Date.parse(left.syncedAt || 0) || 0) - (Date.parse(right.syncedAt || 0) || 0)
  );
  const selectedIds = orderedByAge.slice(0, count).map((v) => v.id);
  const refreshedById = new Map();
  const confirmedDeadIds = new Set();

  for (let offset = 0; offset < selectedIds.length; offset += 10) {
    const ids = selectedIds.slice(offset, offset + 10);
    const details = await Promise.all(ids.map(async (id) => {
      try {
        const raw = await fetchJson(`${API_BASE}/video/id/?id=${id}&thumbsize=big&format=json`, `refresh video ${id}`, {
          retries: 2,
          silent: true
        });
        return { id, status: 'ok', raw };
      } catch (_) {
        return { id, status: 'error', raw: null };
      }
    }));

    for (const item of details) {
      if (item.status !== 'ok') continue;
      const raw = item.raw;
      // Eporner API v2 returns [] when a video has been permanently removed.
      if (!raw || Array.isArray(raw) || !raw.id || !raw.embed || !raw.default_thumb?.src || !raw.url) {
        confirmedDeadIds.add(item.id);
        continue;
      }
      refreshedById.set(raw.id, normalizeVideo(raw));
    }
  }

  console.log(`[Refresh] ${refreshedById.size}/${count} video diperbarui, ${confirmedDeadIds.size} video mati dihapus dari katalog.`);
  return catalog
    .filter((video) => !confirmedDeadIds.has(video.id))
    .map((video) => {
      const fresh = refreshedById.get(video.id);
      if (!fresh) return video;
      const durationSeconds = Number.parseInt(fresh.length_sec, 10) || video.durationSeconds || 0;
      const prevViews = Number(video.views) || 0;
      const nextViews = Number.parseInt(fresh.views, 10) || 0;
      const hasSignificantViewSurge =
        prevViews > 0 && nextViews >= prevViews * 1.25 && nextViews - prevViews >= 1000;
      const hasMaterialUpdate =
        video.thumbnail !== fresh.default_thumb.src ||
        video.embedUrl !== fresh.embed ||
        (video.durationSeconds || 0) !== durationSeconds ||
        video.sourceUrl !== fresh.url ||
        hasSignificantViewSurge;

      return {
        ...video,
        thumbnail: fresh.default_thumb.src,
        default_thumb: fresh.default_thumb,
        thumbs: Array.isArray(fresh.thumbs) ? fresh.thumbs : video.thumbs,
        embedUrl: fresh.embed,
        embed: fresh.embed,
        sourceUrl: fresh.url,
        durationSeconds,
        duration: isoDuration(durationSeconds),
        length_sec: durationSeconds,
        length_min: fresh.length_min || video.length_min,
        views: nextViews,
        rating: Number.parseFloat(fresh.rate) || 0,
        rate: Number.parseFloat(fresh.rate) || 0,
        availability: 'available',
        sitemapLastmod: hasMaterialUpdate ? RUN_TIMESTAMP : video.sitemapLastmod || video.uploadDate,
        syncedAt: RUN_TIMESTAMP
      };
    });
}

function buildDiscoveryCatalog(videos) {
  const previous = readJsonFile(SNAPSHOTS_FILE, { history: {} });
  const history = previous.history && typeof previous.history === 'object' ? previous.history : {};
  const snapshotDate = new Date().toISOString().slice(0, 10);
  const now = Date.now();
  const allRatings = videos.map((video) => video.rating);
  const byCategory = new Map();

  for (const video of videos) {
    const list = byCategory.get(video.category) || [];
    list.push(video.views);
    byCategory.set(video.category, list);
  }

  for (const video of videos) {
    const entries = Array.isArray(history[video.id]) ? history[video.id] : [];
    const withoutToday = entries.filter((entry) => entry.date !== snapshotDate);
    const wasSyncedToday = String(video.syncedAt || '').slice(0, 10) === snapshotDate;
    history[video.id] = (wasSyncedToday
      ? [
          ...withoutToday,
          {
            date: snapshotDate,
            views: video.views,
            rating: video.rating,
            category: video.category,
            availability: video.availability
          }
        ]
      : withoutToday
    ).slice(-8);
  }

  const finalized = videos
    .map((video) => {
      const entries = history[video.id] || [];
      const syncedToday = String(video.syncedAt || '').slice(0, 10) === snapshotDate;
      const previousEntry = syncedToday && entries.length >= 2 ? entries[entries.length - 2] : null;
      const viewGrowth = previousEntry ? Math.max(0, video.views - (Number(previousEntry.views) || 0)) : null;
      const sevenDayCutoff = new Date(`${snapshotDate}T00:00:00.000Z`).getTime() - 6 * 86400000;
      const sevenDayBaseline = syncedToday ? entries.find((entry) => new Date(`${entry.date}T00:00:00.000Z`).getTime() <= sevenDayCutoff) || null : null;
      const viewGrowth7d = sevenDayBaseline ? Math.max(0, video.views - (Number(sevenDayBaseline.views) || 0)) : null;
      const velocityValues = videos.map((candidate) => {
        if (String(candidate.syncedAt || '').slice(0, 10) !== snapshotDate) return 0;
        const candidateEntries = history[candidate.id] || [];
        const candidateBaseline = candidateEntries.find((entry) => new Date(`${entry.date}T00:00:00.000Z`).getTime() <= sevenDayCutoff) || null;
        return candidateBaseline ? Math.max(0, candidate.views - (Number(candidateBaseline.views) || 0)) : 0;
      });
      const velocity = sevenDayBaseline ? percentile(viewGrowth7d, velocityValues) : 0;
      const ratingPosition = percentile(video.rating, allRatings);
      const categoryViews = percentile(video.views, byCategory.get(video.category) || [video.views]);
      const ageDays = Math.max(0, (now - new Date(video.uploadDate).getTime()) / 86400000);
      const freshness = Math.max(0, 1 - Math.min(ageDays, 365) / 365);
      const completenessFields = [video.title, video.description, video.tags.length, video.thumbnail, video.embedUrl, video.durationSeconds, video.uploadDate, video.sourceUrl];
      const completeness = completenessFields.filter(Boolean).length / completenessFields.length;
      const score = Math.round((velocity * 40 + ratingPosition * 25 + categoryViews * 15 + freshness * 10 + completeness * 10) * 10) / 10;

      return {
        ...video,
        discoveryScore: score,
        scoreBreakdown: {
          viewGrowth7d: sevenDayBaseline ? Math.round(velocity * 400) / 10 : null,
          ratingPercentile: Math.round(ratingPosition * 250) / 10,
          categoryViewsPercentile: Math.round(categoryViews * 150) / 10,
          freshness: Math.round(freshness * 100) / 10,
          metadataCompleteness: Math.round(completeness * 100) / 10
        },
        viewGrowth,
        viewGrowth7d,
        trendStatus: previousEntry ? (viewGrowth > 0 ? 'rising' : 'steady') : 'insufficient-data',
        discoveryReason: sevenDayBaseline ? `Ranked from measured seven-day view growth, source rating, category popularity, freshness, and metadata completeness.` : `Ranked from source rating, category popularity, freshness, and metadata completeness; seven-day growth is waiting for enough snapshots.`
      };
    });

  return {
    finalized,
    snapshots: { generatedAt: new Date().toISOString(), history }
  };
}

function writeChunk(index, urlsArray) {
  const chunkLastmod = latestDate(urlsArray.map((item) => item.lastmod || item.publication_date));
  chunkLastmods.set(index, chunkLastmod);
  const xmlUrls = urlsArray
    .map(
      (item) => `
  <url>
    <loc>${item.url}</loc>
    <lastmod>${toW3cDate(item.lastmod || item.publication_date)}</lastmod>
    <video:video>
      <video:thumbnail_loc>${escapeXml(item.thumbnail_loc)}</video:thumbnail_loc>
      <video:title>${escapeXml(item.title)}</video:title>
      <video:description>${escapeXml(item.description)}</video:description>
      <video:player_loc>${escapeXml(item.player_loc)}</video:player_loc>
      ${item.duration > 0 && item.duration <= 28800 ? `<video:duration>${item.duration}</video:duration>` : ''}
      <video:publication_date>${item.publication_date}</video:publication_date>
      <video:family_friendly>no</video:family_friendly>
      ${item.tags && item.tags.length > 0 ? item.tags.map((t) => `<video:tag>${escapeXml(t)}</video:tag>`).join('\n      ') : ''}
    </video:video>
  </url>`
    )
    .join('');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
${xmlUrls}
</urlset>`.replace(/^[ \t]+$/gm, '');

  fs.writeFileSync(path.join(sitemapOutputDir, `sitemap-video-${index}.xml`), xml, 'utf-8');
}

function writeStaticSitemap(catalog, collections) {
  const qualifiedCollections = collections.filter((collection) => isQualified(collection, collections, catalog));
  const catalogLastmod = latestDate(catalog.map((video) => video.sitemapLastmod || video.uploadDate));
  const collectionsLastmod = latestDate([
    catalogLastmod,
    gitLastModified('src/data/collections.json'),
    gitLastModified('src/app/collections/page.jsx')
  ]);

  const staticBaseUrls = [
    { route: '/', lastmod: catalogLastmod },
    { route: '/best', lastmod: latestDate([catalogLastmod, gitLastModified('src/data/bestGuides.js')]) },
    ...BEST_GUIDES.map((guide) => ({
      route: `/best/${guide.slug}`,
      lastmod: latestDate([catalogLastmod, gitLastModified('src/data/bestGuides.js')]),
    })),
    { route: '/cats', lastmod: gitLastModified('src/data/allCategories.js') },
    { route: '/movies', lastmod: latestDate([catalogLastmod, gitLastModified('src/app/movies/page.jsx')]) },
    {
      route: '/collections',
      lastmod: collectionsLastmod
    },
    {
      route: '/content-sources',
      lastmod: gitLastModified('src/app/content-sources/page.jsx')
    },
    {
      route: '/editorial-policy',
      lastmod: gitLastModified('src/app/editorial-policy/page.jsx')
    },
    { route: '/report', lastmod: gitLastModified('src/app/report/page.jsx') },
    { route: '/about', lastmod: gitLastModified('src/app/about/page.jsx') },
    ...(catalog.some((video) => Number.isFinite(video.viewGrowth7d))
      ? [
          {
            route: '/trends/weekly',
            lastmod: catalogLastmod
          }
        ]
      : []),
    {
      route: '/terms',
      lastmod: gitLastModified('src/app/terms/page.jsx')
    },
    {
      route: '/privacy',
      lastmod: gitLastModified('src/app/privacy/page.jsx')
    },
    {
      route: '/dmca',
      lastmod: gitLastModified('src/app/dmca/page.jsx')
    },
    {
      route: '/usc2257',
      lastmod: gitLastModified('src/app/usc2257/page.jsx')
    }
  ]
    .map(
      (p) => `
  <url>
    <loc>${SITE_URL}${p.route}</loc>
    <lastmod>${p.lastmod}</lastmod>
  </url>`
    )
    .join('');

  const categoryUrls = qualifiedCollections
    .map((collection) => {
      const collectionVideos = getCollectionVideos(collection, catalog);
      const lastmod = latestDate([
        collection.editorialUpdatedAt,
        collection.generatedAt,
        ...collectionVideos.map((video) => video.sitemapLastmod || video.uploadDate)
      ]);
      return `
  <url>
    <loc>${SITE_URL}/collections/${collection.slug}</loc>
    <lastmod>${lastmod}</lastmod>
  </url>`;
    })
    .join('');

  const qualifiedTags = getQualifiedTagHubs(catalog, ALL_CATEGORIES, 12);
  const tagHubUrls = qualifiedTags
    .map((hub) => {
      const lastmod = latestDate(hub.videos.map((v) => v.sitemapLastmod || v.uploadDate));
      return `
  <url>
    <loc>${SITE_URL}/tag/${hub.slug}</loc>
    <lastmod>${lastmod}</lastmod>
  </url>`;
    })
    .join('');

  staticSitemapLastmod = latestDate([
    ...Array.from(staticBaseUrls.matchAll(/<lastmod>([^<]+)<\/lastmod>/g), (match) => match[1]),
    ...Array.from(categoryUrls.matchAll(/<lastmod>([^<]+)<\/lastmod>/g), (match) => match[1]),
    ...Array.from(tagHubUrls.matchAll(/<lastmod>([^<]+)<\/lastmod>/g), (match) => match[1])
  ]);

  const staticXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${staticBaseUrls}\n${categoryUrls}\n${tagHubUrls}\n</urlset>`;
  fs.writeFileSync(path.join(sitemapOutputDir, 'sitemap-static.xml'), staticXml, 'utf-8');
  console.log(`[Quality Gate] ${qualifiedCollections.length}/${collections.length} collection hub masuk sitemap.`);
}

function writeCategoriesSitemap(catalog) {
  const catFile = path.join(__dirname, '../src/data/allCategories.js');
  const rawCat = fs.readFileSync(catFile, 'utf8');
  const cjsRaw = rawCat.replace('export const ALL_CATEGORIES', 'ALL_CATEGORIES');
  const ALL_CATEGORIES = (new Function('return ' + cjsRaw))();

  const toSlug = (name) => name.toLowerCase().replace(/\s+/g, '-');
  const normalize = (value) => String(value || '').trim().toLowerCase();

  const signalsByVideo = new Map(
    catalog.map((v) => [v.id, new Set([v.category, ...(v.tags || [])].map(normalize))])
  );

  const qualifiedCategories = [];
  for (const cat of ALL_CATEGORIES) {
    const slug = toSlug(cat.name);
    if (GENERIC_OR_BLOCKED_CATEGORY_SLUGS.has(slug) || CANONICAL_SLUG_ALIASES[slug]) continue;
    const targetSignal = normalize(cat.name);
    const matches = catalog.filter((v) => {
      if (v.availability !== 'available') return false;
      const signals = signalsByVideo.get(v.id);
      return signals && (signals.has(targetSignal) || signals.has(slug));
    });

    if (matches.length >= 12) {
      const lastmod = latestDate(matches.map((v) => v.sitemapLastmod || v.uploadDate));
      qualifiedCategories.push({ slug, name: cat.name, count: matches.length, lastmod });
    }
  }

  const catUrlXml = qualifiedCategories
    .map(
      (c) => `
  <url>
    <loc>${SITE_URL}/cat/${c.slug}</loc>
    <lastmod>${c.lastmod}</lastmod>
  </url>`
    )
    .join('');

  categoriesSitemapLastmod = latestDate(qualifiedCategories.map((c) => c.lastmod));

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${catUrlXml}\n</urlset>`;
  fs.writeFileSync(path.join(sitemapOutputDir, 'sitemap-categories.xml'), xml, 'utf-8');
  console.log(`[Quality Gate] ${qualifiedCategories.length} category hub masuk sitemap-categories.xml.`);
}

function writeModelsSitemap(catalog) {
  const result = buildModelsSitemap({
    catalogVideos: catalog,
    outputDir: sitemapOutputDir,
    fallbackLastmod: latestDate(catalog.map((video) => video.sitemapLastmod || video.uploadDate)),
  });
  modelsSitemapLastmod = result.lastmod;
  console.log(`[Quality Gate] ${result.totalUrls} URL model (${result.qualifiedStars} profil terindeks) masuk sitemap-models.xml.`);
}

function writeEuSitemap(catalog) {
  const normalize = (value) => String(value || '').trim().toLowerCase();
  const toSlug = (name) => name.toLowerCase().replace(/\s+/g, '-');
  const signalsByVideo = new Map(
    catalog.map((v) => [v.id, new Set([v.category, ...(v.tags || [])].map(normalize))])
  );
  const catalogLastmod = latestDate(catalog.map((video) => video.sitemapLastmod || video.uploadDate));

  const qualifiedLocalizedCats = [];
  for (const slug of EU_LOCALIZED_CATEGORY_SLUGS) {
    if (GENERIC_OR_BLOCKED_CATEGORY_SLUGS.has(slug) || CANONICAL_SLUG_ALIASES[slug]) continue;
    const targetName = slug.replace(/-/g, ' ');
    const matches = catalog.filter((v) => {
      if (v.availability !== 'available') return false;
      const signals = signalsByVideo.get(v.id);
      return signals && (signals.has(targetName) || signals.has(slug));
    });
    if (matches.length >= 12) {
      const lastmod = latestDate(matches.map((v) => v.sitemapLastmod || v.uploadDate));
      qualifiedLocalizedCats.push({ slug, lastmod });
    }
  }

  const homeHreflangLinks = [
    `    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}/" />`,
    `    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}/" />`,
    ...EU_LANGS.map((l) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${SITE_URL}/${l}" />`),
  ].join('\n');

  const urlBlocks = [];
  for (const lang of EU_LANGS) {
    urlBlocks.push(`
  <url>
    <loc>${SITE_URL}/${lang}</loc>
    <lastmod>${catalogLastmod}</lastmod>
${homeHreflangLinks}
  </url>`);

    for (const cat of qualifiedLocalizedCats) {
      const catHreflangLinks = [
        `    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}/cat/${cat.slug}" />`,
        `    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}/cat/${cat.slug}" />`,
        ...EU_LANGS.map((l) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${SITE_URL}/${l}/cat/${cat.slug}" />`),
      ].join('\n');
      urlBlocks.push(`
  <url>
    <loc>${SITE_URL}/${lang}/cat/${cat.slug}</loc>
    <lastmod>${cat.lastmod}</lastmod>
${catHreflangLinks}
  </url>`);
    }
  }

  euSitemapLastmod = latestDate([catalogLastmod, ...qualifiedLocalizedCats.map((c) => c.lastmod)]);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n        xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urlBlocks.join('')}\n</urlset>`;
  fs.writeFileSync(path.join(sitemapOutputDir, 'sitemap-eu.xml'), xml, 'utf-8');
  console.log(`[Quality Gate] ${urlBlocks.length} URL multi-bahasa EU (${EU_LANGS.join('/')}) masuk sitemap-eu.xml.`);
}

function writeRssFeed(catalog) {
  const latest = [...catalog]
    .filter((v) => v && v.availability === 'available' && v.canonicalUrl && v.title && v.description && v.uploadDate)
    .sort((a, b) => Date.parse(b.uploadDate) - Date.parse(a.uploadDate))
    .slice(0, 50);

  const pubDate = latest[0]?.uploadDate ? new Date(latest[0].uploadDate).toUTCString() : new Date().toUTCString();
  const itemsXml = latest
    .map((v) => {
      const itemDate = new Date(v.uploadDate).toUTCString();
      const thumbXml = v.thumbnail
        ? `\n      <media:thumbnail url="${escapeXml(v.thumbnail)}" width="640" height="360" />`
        : '';
      return `    <item>
      <title>${escapeXml(v.title)}</title>
      <link>${escapeXml(v.canonicalUrl)}</link>
      <guid isPermaLink="true">${escapeXml(v.canonicalUrl)}</guid>
      <pubDate>${itemDate}</pubDate>
      <category>${escapeXml(v.category || 'HD Adult')}</category>
      <description>${escapeXml(v.description)}</description>${thumbXml}
    </item>`;
    })
    .join('\n');

  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>NICEVX — Latest Free HD Adult Videos</title>
    <link>${SITE_URL}/</link>
    <atom:link href="${SITE_URL}/feed.xml" rel="self" type="application/rss+xml" />
    <description>Daily curated HD adult videos, full-length movies, and European &amp; American performer scenes on NICEVX.</description>
    <language>en-us</language>
    <lastBuildDate>${pubDate}</lastBuildDate>
    <rating>(PICS-1.1 "http://www.classify.org/safesurf/" l r (SS~~000 9))</rating>
${itemsXml}
  </channel>
</rss>`;
  fs.writeFileSync(path.join(publicDir, 'feed.xml'), rssXml, 'utf-8');
  console.log(`[RSS] feed.xml diperbarui dengan ${latest.length} video terbaru.`);
}

function writeIndexSitemap() {
  let indexXml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;

  indexXml += `  <sitemap>\n    <loc>${SITE_URL}/sitemaps/sitemap-static.xml</loc>\n    <lastmod>${staticSitemapLastmod}</lastmod>\n  </sitemap>\n`;
  indexXml += `  <sitemap>\n    <loc>${SITE_URL}/sitemaps/sitemap-categories.xml</loc>\n    <lastmod>${categoriesSitemapLastmod}</lastmod>\n  </sitemap>\n`;
  indexXml += `  <sitemap>\n    <loc>${SITE_URL}/sitemaps/sitemap-models.xml</loc>\n    <lastmod>${modelsSitemapLastmod}</lastmod>\n  </sitemap>\n`;
  indexXml += `  <sitemap>\n    <loc>${SITE_URL}/sitemaps/sitemap-eu.xml</loc>\n    <lastmod>${euSitemapLastmod}</lastmod>\n  </sitemap>\n`;

  const maxChunk = currentChunkUrls.length > 0 ? currentChunkIndex : currentChunkIndex - 1;

  for (let i = 1; i <= maxChunk; i++) {
    const lastmod = chunkLastmods.get(i) || latestDate(catalogCandidates.map((video) => video.sitemapLastmod || video.uploadDate));
    indexXml += `  <sitemap>\n    <loc>${SITE_URL}/sitemaps/sitemap-video-${i}.xml</loc>\n    <lastmod>${lastmod}</lastmod>\n  </sitemap>\n`;
  }

  indexXml += `</sitemapindex>`;
  fs.writeFileSync(isResumeMode || isRebuildLocalMode ? sitemapIndexFile : sitemapIndexStagingFile, indexXml, 'utf-8');
}

async function publishSitemaps() {
  if (isResumeMode) return;
  const backupDir = `${sitemapsDir}.backup-${process.pid}`;
  let movedExistingSitemaps = false;

  try {
    if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
    if (fs.existsSync(sitemapsDir)) {
      await renameWithRetry(sitemapsDir, backupDir, 'membackup sitemap aktif');
      movedExistingSitemaps = true;
    }
    await renameWithRetry(sitemapStagingDir, sitemapsDir, 'menerbitkan sitemap baru');
    await renameWithRetry(sitemapIndexStagingFile, sitemapIndexFile, 'menerbitkan sitemap index baru');
    if (movedExistingSitemaps && fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    if (fs.existsSync(sitemapsDir) && !fs.existsSync(sitemapStagingDir)) {
      await renameWithRetry(sitemapsDir, sitemapStagingDir, 'memulihkan staging sitemap');
    }
    if (movedExistingSitemaps && fs.existsSync(backupDir) && !fs.existsSync(sitemapsDir)) {
      await renameWithRetry(backupDir, sitemapsDir, 'memulihkan sitemap aktif');
    }
    throw error;
  } finally {
    if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

async function admitDiscoveryVideo(rawVideo, removedIds, preferredActor = null, preferredCategory = null) {
  const video = normalizeVideo(rawVideo);
  if (!video?.id) return false;
  // A provider may edit a title, but an existing NICEVX ID must keep
  // its original canonical URL instead of creating a duplicate slug.
  if (previouslyPublishedIds.has(video.id)) return false;
  if (removedIds.has(video.id)) {
    console.log(`[Gatekeeper] Video dilewati karena sudah dihapus Eporner: ${video.id}`);
    return false;
  }
  const spamReason = isLowQualityOrSpamVideo(video);
  if (spamReason) {
    skippedSpamCount++;
    console.log(`[Gatekeeper] Video diblokir (${spamReason}): ${video.title}`);
    return false;
  }

  // Avoid admitting brand-new uploads (< 48h old) which have the highest upstream DMCA takedown rate.
  const addedAtMs = Date.parse(getPublicationDate(video) || '');
  if (Number.isFinite(addedAtMs) && Date.now() - addedAtMs < 48 * 3600 * 1000) {
    return false;
  }

  if (indexedVideoCount >= MAX_SITEMAP_VIDEOS) return false;

  // ---> AI Curation Tembak Disini <---
  await curateWithDeepSeek(video);

  const aiData = aiSeoData[video.id];

  // Existing AI output alone is not a publication authorization.
  if (!previouslyPublishedIds.has(video.id) && !newlyCuratedIds.has(video.id)) {
    skippedUncuratedCount++;
    return false;
  }

  if (aiData && aiData.isSpam) {
    skippedSpamCount++;
    console.log(`[Gatekeeper] Video diblokir karena terdeteksi spam: ${video.title}`);
    return false;
  }

  if (REQUIRE_AI_CURATION && !hasUsableCuration(aiData)) {
    skippedUncuratedCount++;
    return false;
  }

  const fallbackDesc = video.title + ' free HD porn video on NICEVX.';
  const finalDesc = hasUsableCuration(aiData) ? aiData.seoDescription.trim() : fallbackDesc;
  const rawCanonicalSlug = buildCanonicalSlug(video.title, video.id);
  const finalTitle = synthesizeEnglishTitle(video.title, finalDesc, rawCanonicalSlug);
  const canonicalSlug = buildCanonicalSlug(finalTitle, video.id);
  const url = `${SITE_URL}/video/${canonicalSlug}`;
  if (seenUrls.has(url)) return false;

  const baseTags = aiData && aiData.cleanedTags && aiData.cleanedTags.length > 0
    ? aiData.cleanedTags.map((tag) => repairMojibake(tag).toLowerCase().trim()).filter((tag) => tag && !NON_LATIN_TEST_RE.test(tag))
    : [];
  if (preferredCategory && !baseTags.includes(preferredCategory.toLowerCase())) {
    baseTags.unshift(preferredCategory.toLowerCase());
  }
  const finalTags = [...new Set(baseTags)].slice(0, 32);

  if ([finalTitle, finalDesc, ...finalTags].some(hasSuspiciousEncoding)) {
    skippedEncodingCount++;
    console.warn(`[Encoding] Video dilewati karena teks sumber masih rusak: ${video.id}`);
    return false;
  }

  const publicationDate = getPublicationDate(video);
  if (!publicationDate || !video.embed || !video.default_thumb?.src || !video.url) {
    skippedInvalidDateCount++;
    return false;
  }

  seenUrls.add(url);
  indexedVideoCount++;

  currentChunkUrls.push({
    url,
    lastmod: RUN_TIMESTAMP,
    title: finalTitle,
    description: finalDesc,
    thumbnail_loc: video.default_thumb ? video.default_thumb.src : '',
    player_loc: video.embed,
    duration: video.length_sec || 0,
    publication_date: publicationDate,
    tags: finalTags
  });

  catalogCandidates.push({
    id: video.id,
    canonicalSlug,
    canonicalUrl: url,
    title: finalTitle,
    description: finalDesc,
    tags: finalTags,
    keywords: finalTags.join(', '),
    category: preferredCategory || aiData?.category || 'adult porn',
    ...(preferredActor ? { actor: preferredActor } : {}),
    thumbnail: video.default_thumb.src,
    default_thumb: video.default_thumb,
    thumbs: Array.isArray(video.thumbs) ? video.thumbs : [],
    embedUrl: video.embed,
    embed: video.embed,
    sourceUrl: video.url,
    durationSeconds: Number.parseInt(video.length_sec, 10) || 0,
    duration: isoDuration(video.length_sec),
    length_sec: Number.parseInt(video.length_sec, 10) || 0,
    length_min: video.length_min || '',
    uploadDate: publicationDate,
    views: Number.parseInt(video.views, 10) || 0,
    rating: Number.parseFloat(video.rate) || 0,
    rate: Number.parseFloat(video.rate) || 0,
    availability: 'available',
    sitemapLastmod: RUN_TIMESTAMP,
    syncedAt: RUN_TIMESTAMP
  });

  if (currentChunkUrls.length >= URLS_PER_SITEMAP) {
    writeChunk(currentChunkIndex, currentChunkUrls);
    console.log(`Tersimpan: sitemap-video-${currentChunkIndex}.xml (${URLS_PER_SITEMAP} URLs) - RAM Dikeringkan.`);
    currentChunkIndex++;
    currentChunkUrls = [];
  }
  return true;
}

const US_EU_PRIORITY_CATEGORIES = [
  'stepsister',
  'bondage',
  'cosplay',
  'hairy',
  'british',
  'german',
  'french',
  'czech',
  'casting',
  'couple',
  'deepthroat',
  'redhead',
  'american',
  'spanish',
  'italian',
];

async function seedCategoryCandidates(removedIds, categoryBudget) {
  if (categoryBudget <= 0) return 0;
  let admittedForCategories = 0;
  const normalize = (val) => String(val || '').trim().toLowerCase();

  const targets = US_EU_PRIORITY_CATEGORIES.map((catName) => {
    const slug = catName.replace(/\s+/g, '-');
    const existingCount = catalogCandidates.filter((v) => {
      if (v.availability !== 'available') return false;
      const sigs = new Set([v.category, ...(v.tags || [])].map(normalize));
      return sigs.has(catName) || sigs.has(slug);
    }).length;
    return { catName, slug, existingCount };
  })
    .filter((entry) => entry.existingCount < 12)
    .sort((a, b) => b.existingCount - a.existingCount)
    .slice(0, 6);

  for (const { catName, existingCount } of targets) {
    if (aiProcessedCount >= MAX_AI_PER_RUN || admittedForCategories >= categoryBudget || indexedVideoCount >= MAX_SITEMAP_VIDEOS) break;
    const needed = Math.min(12 - existingCount, categoryBudget - admittedForCategories);
    if (needed <= 0) continue;

    console.log(`[Category Seed] Mencari ${needed} scene untuk kategori US/EU "${catName}" (${existingCount}/12)...`);
    try {
      const searchUrl = `${API_BASE}/video/search/?query=${encodeURIComponent(catName)}&per_page=15&page=1&order=top-weekly`;
      const data = await fetchJson(searchUrl, `category ${catName}`, { retries: 2, silent: true });
      const results = Array.isArray(data?.videos) ? data.videos : [];
      let addedForCat = 0;

      for (const rawVideo of results) {
        if (addedForCat >= needed || aiProcessedCount >= MAX_AI_PER_RUN || indexedVideoCount >= MAX_SITEMAP_VIDEOS) break;
        const admitted = await admitDiscoveryVideo(rawVideo, removedIds, null, catName);
        if (admitted) {
          addedForCat++;
          admittedForCategories++;
        }
      }
    } catch (err) {
      console.warn(`[Category Seed] Gagal mencari ${catName}: ${err.message}`);
    }
  }
  return admittedForCategories;
}

async function seedPerformerCandidates(removedIds, performerBudget) {
  if (performerBudget <= 0) return 0;
  let admittedForPerformers = 0;

  const targets = PORNSTARS.map((star) => ({
    star,
    existingCount: getVideosForPerformer(star, catalogCandidates).length,
  }))
    .filter((entry) => entry.existingCount < MIN_PERFORMER_INDEX_VIDEOS)
    .sort((a, b) => b.existingCount - a.existingCount || a.star.name.localeCompare(b.star.name))
    .slice(0, 8);

  for (const { star, existingCount } of targets) {
    if (aiProcessedCount >= MAX_AI_PER_RUN || admittedForPerformers >= performerBudget || indexedVideoCount >= MAX_SITEMAP_VIDEOS) break;
    const needed = Math.min(MIN_PERFORMER_INDEX_VIDEOS - existingCount, performerBudget - admittedForPerformers);
    if (needed <= 0) continue;

    console.log(`[Performer Seed] Mencari ${needed} scene untuk ${star.name} (${existingCount}/${MIN_PERFORMER_INDEX_VIDEOS})...`);
    try {
      const searchUrl = `${API_BASE}/video/search/?query=${encodeURIComponent(star.name)}&per_page=15&page=1&order=top-rated`;
      const data = await fetchJson(searchUrl, `performer ${star.slug}`, { retries: 2, silent: true });
      const results = Array.isArray(data?.videos) ? data.videos : [];
      let addedForStar = 0;
      const starNamePattern = new RegExp(`(?:^|[^a-z0-9])${star.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');

      for (const rawVideo of results) {
        if (addedForStar >= needed || aiProcessedCount >= MAX_AI_PER_RUN || indexedVideoCount >= MAX_SITEMAP_VIDEOS) break;
        const normalizedTitle = repairMojibake(rawVideo?.title || '');
        const normalizedKw = repairMojibake(rawVideo?.keywords || '');
        if (!starNamePattern.test(`${normalizedTitle} ${normalizedKw}`)) continue;
        const admitted = await admitDiscoveryVideo(rawVideo, removedIds, star.name);
        if (admitted) {
          addedForStar++;
          admittedForPerformers++;
        }
      }
    } catch (err) {
      console.warn(`[Performer Seed] Gagal mencari ${star.name}: ${err.message}`);
    }
  }
  return admittedForPerformers;
}

async function run() {
  if (isRebuildLocalMode) {
    console.log('Rebuilding video, static, category, model, and index sitemaps from local catalog...');
    const catalogPayload = readJsonFile(CATALOG_FILE, { videos: [] });
    const finalized = (Array.isArray(catalogPayload.videos) ? catalogPayload.videos : []).filter(
      (video) => video && video.availability === 'available' && !isLowQualityOrSpamVideo(video)
    );
    const collectionsRaw = readJsonFile(COLLECTIONS_FILE, []);
    const managedCollections = Array.isArray(collectionsRaw) ? collectionsRaw : collectionsRaw.collections || [];
    catalogCandidates.push(...finalized);
    sitemapOutputDir = sitemapsDir;
    fs.mkdirSync(sitemapOutputDir, { recursive: true });
    for (const stale of fs.readdirSync(sitemapsDir).filter((name) => /^sitemap-video-\d+\.xml$/.test(name))) {
      fs.rmSync(path.join(sitemapsDir, stale), { force: true });
    }
    currentChunkIndex = 1;
    currentChunkUrls = [];
    for (const video of finalized) {
      if (!video?.id || !video.canonicalUrl || !video.title || !video.description || !video.thumbnail || !video.embedUrl || !video.uploadDate) continue;
      if (seenUrls.has(video.canonicalUrl)) continue;
      seenUrls.add(video.canonicalUrl);
      currentChunkUrls.push({
        url: video.canonicalUrl,
        lastmod: video.sitemapLastmod || video.uploadDate,
        title: video.title,
        description: video.description,
        thumbnail_loc: video.thumbnail,
        player_loc: video.embedUrl,
        duration: video.durationSeconds || video.length_sec || 0,
        publication_date: video.uploadDate,
        tags: Array.isArray(video.tags) ? video.tags : []
      });
      if (currentChunkUrls.length >= URLS_PER_SITEMAP) {
        writeChunk(currentChunkIndex, currentChunkUrls);
        currentChunkIndex++;
        currentChunkUrls = [];
      }
    }
    if (currentChunkUrls.length > 0) {
      writeChunk(currentChunkIndex, currentChunkUrls);
    }
    const maxChunkDisplay = currentChunkUrls.length > 0 ? currentChunkIndex : Math.max(0, currentChunkIndex - 1);
    writeStaticSitemap(finalized, managedCollections);
    writeCategoriesSitemap(finalized);
    writeModelsSitemap(finalized);
    writeEuSitemap(finalized);
    writeRssFeed(finalized);
    writeIndexSitemap();
    console.log(`Rebuilt local sitemaps (${finalized.length} videos, ${maxChunkDisplay} video chunks).`);
    return;
  }
  console.log('dYs? Memulai pengumpulan data dari Eporner API...');

  // The provider's removed endpoint is a ~150 MB newline-delimited file, not
  // JSON. Avoid downloading it on every run: records found in active search are
  // available, while every older curated ID is revalidated through /video/id/.
  const removedIds = new Set();

  initState();

  // Preservation-first publication: existing videos occupy the catalog before
  // new candidates. Reaching the hard ceiling stops expansion instead of
  // silently replacing older canonical URLs.
  const previousCatalogPayload = readJsonFile(CATALOG_FILE, { videos: [] });
  const storedCatalog = Array.isArray(previousCatalogPayload.videos) ? previousCatalogPayload.videos : [];
  const previousCatalog = await refreshCatalogBatch(storedCatalog);
  for (const video of previousCatalog) {
    if (indexedVideoCount >= MAX_SITEMAP_VIDEOS) break;
    if (!video?.id || !video.canonicalUrl || !video.title || !video.description || !video.thumbnail || !video.embedUrl || !video.uploadDate) continue;
    if (isLowQualityOrSpamVideo(video)) continue;
    if (seenUrls.has(video.canonicalUrl)) continue;

    seenUrls.add(video.canonicalUrl);
    indexedVideoCount++;
    catalogCandidates.push(video);
    currentChunkUrls.push({
      url: video.canonicalUrl,
      lastmod: video.sitemapLastmod || video.uploadDate,
      title: video.title,
      description: video.description,
      thumbnail_loc: video.thumbnail,
      player_loc: video.embedUrl,
      duration: video.durationSeconds || video.length_sec || 0,
      publication_date: video.uploadDate,
      tags: Array.isArray(video.tags) ? video.tags : []
    });

    if (currentChunkUrls.length >= URLS_PER_SITEMAP) {
      writeChunk(currentChunkIndex, currentChunkUrls);
      currentChunkIndex++;
      currentChunkUrls = [];
    }
  }
  console.log(`[Retention] ${indexedVideoCount} video lama dipertahankan sebelum menambah kandidat baru.`);
  const minimumNewForRun = Math.min(MIN_NEW_VIDEOS, Math.max(0, MAX_SITEMAP_VIDEOS - indexedVideoCount));

  if (minimumNewForRun > 0 && MAX_AI_PER_RUN > 0 && indexedVideoCount < MAX_SITEMAP_VIDEOS) {
    const performerBudget = Math.min(12, Math.max(0, Math.floor(MAX_AI_PER_RUN * 0.35)));
    const seededPerformers = await seedPerformerCandidates(removedIds, performerBudget);
    if (seededPerformers > 0) {
      console.log(`[Performer Seed] Menambahkan ${seededPerformers} video untuk profil pornstar.`);
    }

    const categoryBudget = Math.min(12, Math.max(0, Math.floor(MAX_AI_PER_RUN * 0.3)));
    const seededCategories = await seedCategoryCandidates(removedIds, categoryBudget);
    if (seededCategories > 0) {
      console.log(`[Category Seed] Menambahkan ${seededCategories} video untuk kategori US/EU.`);
    }
  }

  for (let i = startPage; i <= MAX_PAGES && minimumNewForRun > 0; i += BATCH_SIZE) {
    if (MAX_AI_PER_RUN > 0 && aiProcessedCount >= MAX_AI_PER_RUN) {
      console.log(`[AI] Batas ${MAX_AI_PER_RUN} percobaan tercapai sebelum mengambil halaman berikutnya.`);
      break;
    }

    const batchPromises = [];
    const end = Math.min(i + BATCH_SIZE - 1, MAX_PAGES);

    console.log(`Mengambil halaman ${i} s/d ${end}...`);
    for (let p = i; p <= end; p++) {
      batchPromises.push(
        fetchJson(`${API_BASE}/video/search/?query=&per_page=${PER_PAGE}&page=${p}&order=top-weekly`, `halaman API ${p}`).catch((e) => {
          console.error(`[API] Gagal mengambil halaman ${p}: ${e.message}`);
          return null;
        })
      );
    }

    const results = await Promise.all(batchPromises);

    if (results.some((data) => !Array.isArray(data?.videos))) {
      throw new Error('Sitemap tidak diterbitkan karena satu atau lebih halaman sumber gagal dimuat. Sitemap aktif dipertahankan.');
    }

    for (const data of results) {
      if (data && data.videos) {
        for (const rawVideo of data.videos) {
          await admitDiscoveryVideo(rawVideo, removedIds);
        }
      }
    }

    if (MAX_AI_PER_RUN > 0 && aiProcessedCount >= MAX_AI_PER_RUN) {
      console.log(`[AI] Batas ${MAX_AI_PER_RUN} percobaan tercapai; pengambilan halaman sumber dihentikan.`);
      break;
    }
  }

  // A curated video does not become unavailable merely because it moved beyond
  // the upstream "latest" window. Revalidate every previously curated ID via
  // the detail endpoint so refreshes preserve good URLs and remove only items
  // that are actually unavailable or fail a factual metadata gate.
  const catalogIds = new Set(catalogCandidates.map((video) => video.id));
  const existingIds = [...previouslyPublishedIds].filter((id) => hasUsableCuration(aiSeoData[id])).filter((id) => !catalogIds.has(id));

  for (let offset = 0; offset < existingIds.length && indexedVideoCount < MAX_SITEMAP_VIDEOS; offset += 10) {
    const ids = existingIds.slice(offset, offset + 10);
    const details = await Promise.all(
      ids.map((id) =>
        fetchJson(`${API_BASE}/video/id/?id=${id}&thumbsize=big&format=json`, `validasi video ${id}`, {
          retries: 2,
          silent: true
        }).catch(() => null)
      )
    );

    for (const rawVideo of details) {
      if (indexedVideoCount >= MAX_SITEMAP_VIDEOS) break;
      if (!rawVideo?.id || removedIds.has(rawVideo.id)) continue;
      const video = normalizeVideo(rawVideo);
      if (isLowQualityOrSpamVideo(video)) continue;
      const entry = aiSeoData[video.id];
      const publicationDate = getPublicationDate(video) || entry?.uploadDate || null;
      const description = entry?.seoDescription?.trim();
      const tags = Array.isArray(entry?.cleanedTags) ? entry.cleanedTags.slice(0, 32) : [];
      const canonicalSlug = buildCanonicalSlug(video.title, video.id);
      const url = `${SITE_URL}/video/${canonicalSlug}`;
      if (!publicationDate || !video.embed || !video.default_thumb?.src || !video.url || seenUrls.has(url)) continue;
      if ([video.title, description, ...tags].some(hasSuspiciousEncoding)) continue;

      seenUrls.add(url);
      indexedVideoCount++;
      currentChunkUrls.push({
        url,
        lastmod: entry.sitemapLastmod || publicationDate,
        title: video.title,
        description,
        thumbnail_loc: video.default_thumb.src,
        player_loc: video.embed,
        duration: video.length_sec || 0,
        publication_date: publicationDate,
        tags
      });
      catalogCandidates.push({
        id: video.id,
        canonicalSlug,
        canonicalUrl: url,
        title: video.title,
        description,
        tags,
        keywords: tags.join(', '),
        category: entry.category || 'adult porn',
        thumbnail: video.default_thumb.src,
        default_thumb: video.default_thumb,
        thumbs: Array.isArray(video.thumbs) ? video.thumbs : [],
        embedUrl: video.embed,
        embed: video.embed,
        sourceUrl: video.url,
        durationSeconds: Number.parseInt(video.length_sec, 10) || 0,
        duration: isoDuration(video.length_sec),
        length_sec: Number.parseInt(video.length_sec, 10) || 0,
        length_min: video.length_min || '',
        uploadDate: publicationDate,
        views: Number.parseInt(video.views, 10) || 0,
        rating: Number.parseFloat(video.rate) || 0,
        rate: Number.parseFloat(video.rate) || 0,
        availability: 'available',
        sitemapLastmod: entry.sitemapLastmod || publicationDate,
        syncedAt: RUN_TIMESTAMP
      });
    }
  }

  const { finalized, snapshots } = buildDiscoveryCatalog(catalogCandidates);
  if (currentChunkUrls.length > 0) {
    writeChunk(currentChunkIndex, currentChunkUrls);
    console.log(`💾 Tersimpan: sitemap-video-${currentChunkIndex}.xml (${currentChunkUrls.length} URLs)`);
  }

  const publishedNewVideos = finalized.filter((video) => newlyCuratedIds.has(video.id)).length;
  if (publishedNewVideos < minimumNewForRun) {
    throw new Error(`Target video baru tidak tercapai: ${publishedNewVideos}/${minimumNewForRun}. Publikasi dibatalkan agar tidak menerbitkan batch parsial.`);
  }

  const managedCollections = await refreshCollections(finalized);
  console.log('📦 Membuat sitemap-static.xml dan Index Sitemap...');
  writeStaticSitemap(finalized, managedCollections);
  writeCategoriesSitemap(finalized);
  writeModelsSitemap(finalized);
  writeEuSitemap(finalized);
  writeRssFeed(finalized);
  writeIndexSitemap();
  await publishSitemaps();
  await writeJsonAtomic(CATALOG_FILE, {
    generatedAt: new Date().toISOString(),
    videos: finalized
  });
  await writeJsonAtomic(SNAPSHOTS_FILE, snapshots);

  console.log(`✅ Total URL video untuk sitemap: ${indexedVideoCount} (batas: ${MAX_SITEMAP_VIDEOS})`);
  console.log(`🆕 Video baru yang lolos seluruh gate: ${publishedNewVideos}/${minimumNewForRun}${minimumNewForRun < MIN_NEW_VIDEOS ? ' (kapasitas aman hampir/penuh)' : ''}`);
  console.log(`🧠 Kurasi AI: ${indexedVideoCount} diterbitkan, ${skippedUncuratedCount} belum layak, ${skippedSpamCount} spam, ${skippedEncodingCount} encoding rusak, ${skippedInvalidDateCount} metadata wajib tidak valid.`);
  console.log('🎉 Selesai 100%! Semua file tersimpan dengan aman.');
}

run().catch((error) => {
  console.error(`❌ Sitemap gagal diterbitkan: ${error.message}`);
  if (fs.existsSync(sitemapStagingDir)) fs.rmSync(sitemapStagingDir, { recursive: true, force: true });
  if (fs.existsSync(sitemapIndexStagingFile)) fs.rmSync(sitemapIndexStagingFile, { force: true });
  process.exitCode = 1;
});
