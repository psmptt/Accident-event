const crypto = require('crypto');

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const DEFAULT_WINDOW_DAYS = 7; // cron runs daily; the overlap makes a few missed days recoverable
const MAX_DAYS = 30;           // longest range one request may search (30 days took ~70s in testing)
const CHUNK_DAYS = 7;          // one Gemini call per 7 days keeps each answer within the token limit
const CONCURRENCY = 3;         // parallel Gemini calls, low enough to stay clear of rate limits
const GENERIC_WORDS = new Set(['plant', 'factory', 'refinery', 'works', 'company', 'province', 'district', 'county', 'city', 'industrial', 'chemical', 'mine', 'warehouse', 'port']);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

const dateOk = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Split [from, to] (inclusive) into windows of at most CHUNK_DAYS days
function splitRange(from, to) {
  const out = [];
  let start = from;
  while (start <= to) {
    const end = addDays(start, CHUNK_DAYS - 1);
    out.push([start, end < to ? end : to]);
    start = addDays(end, 1);
  }
  return out;
}

// Run fn over items with at most `limit` in flight; never rejects, each slot is {ok, v} or {ok:false, e}
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]).then(v => ({ ok: true, v }), e => ({ ok: false, e }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Gemini grounding returns temporary vertexaisearch redirect links; follow one hop to the real article.
async function resolveReference(url) {
  if (typeof url !== 'string' || !isHttpUrl(url)) return null;
  if (!new URL(url).hostname.endsWith('vertexaisearch.cloud.google.com')) return url;
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const loc = r.headers.get('location');
    return loc && isHttpUrl(loc) && !new URL(loc).hostname.endsWith('vertexaisearch.cloud.google.com') ? loc : null;
  } catch (_) {
    return null;
  }
}

function toCount(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 1e6 ? n : 0;
}

// Returns a clean record with only the expected fields, or null if it is unusable.
function sanitize(r, todayStr) {
  if (!r || typeof r !== 'object') return null;
  if (typeof r.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || isNaN(Date.parse(r.date)) || r.date > todayStr) return null;
  if (typeof r.location !== 'string' || !r.location.trim()) return null;
  const lat = Number(r.lat), lng = Number(r.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return {
    date: r.date,
    location: r.location.trim().slice(0, 200),
    country: typeof r.country === 'string' ? r.country.trim().slice(0, 80) : '',
    lat,
    lng,
    event: typeof r.event === 'string' ? r.event.trim().slice(0, 1500) : '',
    fatalities: toCount(r.fatalities),
    injuries: toCount(r.injuries),
    reference: r.reference
  };
}

function normUrl(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname).replace(/\/+$/, '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function locTokens(s) {
  return String(s).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !GENERIC_WORDS.has(w));
}

// Same article, or same day + country + a shared place-name word
function isDuplicate(a, b) {
  const ua = a.reference && normUrl(a.reference);
  if (ua && ua === normUrl(b.reference)) return true;
  if (a.date !== b.date || a.country.toLowerCase() !== b.country.toLowerCase()) return false;
  const tb = new Set(locTokens(b.location));
  return locTokens(a.location).some(t => tb.has(t));
}

function buildPrompt(fromDate, toDate) {
  return `You are a data extraction assistant. Search the web for major industrial accidents \
(explosions, fires, chemical leaks, structural collapses at factories, plants, refineries, mines, or warehouses) \
that occurred worldwide between ${fromDate} and ${toDate}.

CRITICAL RULES:
- Return ONLY a raw JSON array. No markdown, no code fences, no explanation text.
- Do NOT include any citation markers, [cite:], [1], footnotes, or reference annotations anywhere inside the JSON.
- All string values must be plain text with no special markers.

Each element must have exactly these fields:
{
  "date": "YYYY-MM-DD",
  "location": "Site/City, Country",
  "country": "English country name",
  "lat": <decimal number>,
  "lng": <decimal number>,
  "event": "<2-3 sentence Thai description of what happened and the cause if known>",
  "fatalities": <integer, 0 if unknown>,
  "injuries": <integer, 0 if unknown>,
  "reference": "<direct URL to a reliable news source>"
}

Include only confirmed events with a verifiable news source URL. Return [] if none found.`;
}

// One grounded Gemini call for [fromDate, toDate].
// Resolves { parts, records } (records is null when the answer had no parseable JSON array);
// rejects with { status, body } on an HTTP failure.
async function askGemini(apiKey, fromDate, toDate) {
  let geminiRes;
  let retries = 3;
  let delay = 2000; // Start with a 2-second delay

  for (let i = 0; i <= retries; i++) {
    geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: buildPrompt(fromDate, toDate) }] }],
          tools: [{ googleSearch: {} }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 8192 }
        })
      }
    );

    if (geminiRes.ok) break; // Success, exit the retry loop

    // If it's a 429 (Too Many Requests) or 50x (Server Error), wait and retry
    if (i < retries && (geminiRes.status === 429 || geminiRes.status >= 500)) {
      await new Promise(resolve => setTimeout(resolve, delay));
      delay *= 2; // Double the delay for exponential backoff (2s, 4s, 8s)
    } else {
      // If out of retries or a different error (e.g., 400 Bad Request), fail permanently
      throw { status: geminiRes.status, body: await geminiRes.text() };
    }
  }

  const geminiData = await geminiRes.json();

  // Thinking models output thinking parts (thought:true) before the actual answer — skip them
  // Also deduplicate identical parts (grounding sometimes returns the same chunk twice)
  const parts = geminiData?.candidates?.[0]?.content?.parts || [];
  const seen = new Set();
  const uniqueParts = parts.filter(p => {
    if (p.thought) return false;
    const key = p.text || '';
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const raw = uniqueParts.map(p => p.text || '').join('');

  // Strip markdown fences and Gemini grounding citation markers ([cite: "..."], [1], etc.)
  const stripped = raw
    .replace(/```(?:json)?/gi, '').replace(/```/g, '')
    .replace(/\[cite:[^\]]*\]/g, '')
    .replace(/\[cite_start\]|\[cite_end\]/g, '');

  // Extract JSON array — handle truncated responses by falling back to last complete object
  const arrayStart = stripped.indexOf('[');
  let parsed = null;
  if (arrayStart !== -1) {
    const chunk = stripped.slice(arrayStart);
    // Try full parse first
    const fullEnd = chunk.lastIndexOf(']');
    if (fullEnd !== -1) {
      try { parsed = JSON.parse(chunk.slice(0, fullEnd + 1)); } catch (_) {}
    }
    // If truncated (no closing ']'), close the array after the last complete object
    if (!parsed) {
      const lastObj = chunk.lastIndexOf('},');
      if (lastObj !== -1) {
        try { parsed = JSON.parse(chunk.slice(0, lastObj + 1) + ']'); } catch (_) {}
      }
    }
  }
  return { parts, records: Array.isArray(parsed) ? parsed : null };
}

module.exports = async function handler(req, res) {
  // Vercel Cron sends GET; allow manual POST triggers too
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Fail closed: a missing secret must never leave the endpoint open
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return res.status(500).json({ error: 'CRON_SECRET not set' });
  // Vercel Cron sends "Authorization: Bearer <CRON_SECRET>"; x-cron-secret is used by the site's update button
  const bearerOk = safeEqual(req.headers.authorization || '', `Bearer ${cronSecret}`);
  if (!bearerOk && !safeEqual(req.headers['x-cron-secret'] || '', cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'GEMINI_API_KEY not set' });

  const githubToken  = process.env.GITHUB_TOKEN;
  // Accept "owner/repo" or a full URL such as https://github.com/owner/repo(.git)
  const githubRepo   = (process.env.GITHUB_REPO || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const githubBranch = process.env.GITHUB_BRANCH || 'main';
  if (!githubToken || !githubRepo) {
    return res.status(500).json({ error: 'GITHUB_TOKEN or GITHUB_REPO not set' });
  }

  // 1. Work out the date range: ?days=N (1-MAX_DAYS), or ?from=YYYY-MM-DD&to=YYYY-MM-DD, else the default window
  const q = req.query || {};
  const todayStr = new Date().toISOString().slice(0, 10);
  const toDate = dateOk(q.to) ? q.to : todayStr;
  const days = Number.parseInt(q.days, 10);
  const fromDate = dateOk(q.from)
    ? q.from
    : addDays(toDate, -(Number.isInteger(days) && days >= 1 ? Math.min(days, MAX_DAYS) : DEFAULT_WINDOW_DAYS));
  const span = (Date.parse(toDate) - Date.parse(fromDate)) / 864e5;
  if (span < 0 || span > MAX_DAYS) {
    return res.status(400).json({ error: `Date range must be between 0 and ${MAX_DAYS} days` });
  }
  const windows = splitRange(fromDate, toDate);

  // Debug mode: return the raw Gemini output for the first window only, without saving anything
  if (q.debug === '1') {
    try {
      const { parts } = await askGemini(apiKey, windows[0][0], windows[0][1]);
      return res.status(200).json({ debug: true, window: windows[0], parts: parts.map(p => ({ thought: p.thought, textLength: p.text?.length, text: p.text })) });
    } catch (e) {
      return res.status(502).json({ error: `Gemini error ${e.status || ''}`.trim(), detail: e.body || String(e) });
    }
  }

  // 2. Ask Gemini (with Google Search grounding), one call per window, a few at a time
  const results = await mapLimit(windows, CONCURRENCY, ([from, to]) => askGemini(apiKey, from, to));
  const good = results.filter(r => r.ok && r.v.records);
  const failedWindows = results.length - good.length;
  if (good.length === 0) {
    const firstErr = results.find(r => !r.ok)?.e;
    if (firstErr && firstErr.status) {
      return res.status(502).json({ error: `Gemini error ${firstErr.status}`, detail: firstErr.body });
    }
    return res.status(500).json({ error: 'Gemini returned no valid JSON array', detail: firstErr ? String(firstErr.message || firstErr) : undefined });
  }
  const newRecords = good.flatMap(r => r.v.records);

  // 3. Validate each record and resolve its reference to a real article URL; drop anything unusable
  const candidates = newRecords.map(r => sanitize(r, todayStr)).filter(Boolean);
  const resolved = await Promise.all(candidates.map(async r => ({ ...r, reference: await resolveReference(r.reference) })));
  const valid = resolved.filter(r => r.reference);
  const skipped = newRecords.length - valid.length;

  // 4. Fetch current accidents.json from GitHub
  const ghHeaders = {
    Authorization: `Bearer ${githubToken}`,
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'accident-events-updater'
  };
  const contentsUrl = `https://api.github.com/repos/${githubRepo}/contents/data/accidents.json`;
  let existing = [];
  let fileSha = '';
  try {
    const ghRes = await fetch(`${contentsUrl}?ref=${githubBranch}`, { headers: ghHeaders });
    if (!ghRes.ok) return res.status(502).json({ error: `GitHub fetch failed: ${ghRes.status}` });
    const ghData = await ghRes.json();
    fileSha = ghData.sha;
    existing = JSON.parse(Buffer.from(ghData.content, 'base64').toString('utf8'));
  } catch (err) {
    return res.status(500).json({ error: 'Failed to read accidents.json from GitHub', detail: err.message });
  }

  // 5. Deduplicate against existing data and within this batch (windows can report the same event twice)
  const known = [...existing];
  const toAdd = [];
  for (const r of valid) {
    if (known.some(k => isDuplicate(r, k))) continue;
    toAdd.push(r);
    known.push(r);
  }

  const summary = { from: fromDate, to: toDate, windows: windows.length, failedWindows, skipped };
  if (toAdd.length === 0) {
    return res.status(200).json({ added: 0, ...summary, total: existing.length, message: 'No new accidents found' });
  }

  // Ids follow chronological order (oldest = 1) so they never look random; file is stored newest first
  const chrono = [...existing, ...toAdd].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.location).localeCompare(String(b.location)));
  const updated = chrono.map(({ id, ...rest }, i) => ({ id: i + 1, ...rest })).reverse();

  // 6. Commit updated file to GitHub
  const newContent = Buffer.from(JSON.stringify(updated, null, 2) + '\n').toString('base64');
  try {
    const putRes = await fetch(contentsUrl, {
      method: 'PUT',
      headers: { ...ghHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `chore: auto-update accidents data (${toAdd.length} new record${toAdd.length > 1 ? 's' : ''})`,
        content: newContent,
        sha: fileSha,
        branch: githubBranch
      })
    });
    if (!putRes.ok) {
      const txt = await putRes.text();
      return res.status(502).json({ error: `GitHub commit failed: ${putRes.status}`, detail: txt });
    }
  } catch (err) {
    return res.status(500).json({ error: 'Failed to commit to GitHub', detail: err.message });
  }

  return res.status(200).json({ added: toAdd.length, ...summary, total: updated.length });
};
