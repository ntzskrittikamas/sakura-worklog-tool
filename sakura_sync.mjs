#!/usr/bin/env node
/**
 * sakura_sync.mjs — Standalone Zero-Dependency Sakura Worklog Sync CLI
 *
 * Uses Node.js built-in fetch + fs + import.meta.dirname (Node 20.11+ / 22+).
 * Reads logs/YYYY-MM-DD.json and syncs entries with synced: false to Sakura
 * via Next.js Server Action (POST /sakura/assistant/calendar).
 *
 * Usage:
 *   node sakura_sync.mjs                    # Sync today's unsynced entries
 *   node sakura_sync.mjs --dry-run          # Preview schedule & payloads only
 *   node sakura_sync.mjs --date=2026-12-18  # Sync a specific date
 *   node sakura_sync.mjs --standup          # Sync daily stand-up from .env
 *   node sakura_sync.mjs --standup --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = import.meta.dirname;
const ENV_PATH = path.join(ROOT_DIR, '.env');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');

const SAKURA_CALENDAR_URL = 'https://task.netizen.cloud/sakura/assistant/calendar';
const NEXT_ACTION_CREATE_WORKLOG = '4077c73626aeea40d2f5b4954e16829afac8ce4f27';
const NEXT_ROUTER_STATE_TREE =
  '%5B%22%22%2C%7B%22children%22%3A%5B%22assistant%22%2C%7B%22children%22%3A%5B%22calendar%22%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C4%5D%7D%2Cnull%2Cnull%2C24%5D';

const LUNCH_START_MIN = 12 * 60; // 12:00
const LUNCH_END_MIN = 13 * 60;   // 13:00

// ---------------------------------------------------------------------------
// 1. Minimal .env Loader (zero dependencies)
// ---------------------------------------------------------------------------
function loadEnv(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

// ---------------------------------------------------------------------------
// 2. JWT & Auth Helpers
// ---------------------------------------------------------------------------
function extractSessionJwt(cookieValue) {
  if (!cookieValue) return '';
  const match = cookieValue.match(/(?:^|;\s*)session=([^;]+)/);
  if (match) return match[1].trim();
  // Allow user to paste raw JWT without "session=" prefix
  if (cookieValue.split('.').length === 3) return cookieValue.trim();
  return '';
}

function decodeJwtPayload(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(b64, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function buildCookieHeader(cookieValue) {
  if (!cookieValue) return '';
  return cookieValue.includes('session=') ? cookieValue : `session=${cookieValue}`;
}

// ---------------------------------------------------------------------------
// 3. Date & Time Scheduling Helpers
// ---------------------------------------------------------------------------
function getLocalToday() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function toHHMM(totalMinutes) {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Parse a time specification:
 *  - Range:    "10:00-12:00" or "13:30 - 15:00"
 *  - Duration: "2h", "1.5h", "30m", "90m", "1h30m"
 */
function parseTimeSpec(spec) {
  const clean = String(spec || '').trim();
  const rangeMatch = clean.match(/^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/);
  if (rangeMatch) {
    const startMin = toMinutes(rangeMatch[1]);
    const endMin = toMinutes(rangeMatch[2]);
    if (endMin <= startMin) {
      throw new Error(`Invalid time range "${clean}": end must be after start.`);
    }
    return { kind: 'range', startMin, endMin, durationMin: endMin - startMin };
  }

  let durationMin = 0;
  const hmMatch = clean.match(/^(\d+(?:\.\d+)?)h(?:(\d+)m)?$/i);
  const mOnlyMatch = clean.match(/^(\d+)m$/i);

  if (hmMatch) {
    durationMin = Math.round(parseFloat(hmMatch[1]) * 60) + (hmMatch[2] ? parseInt(hmMatch[2], 10) : 0);
  } else if (mOnlyMatch) {
    durationMin = parseInt(mOnlyMatch[1], 10);
  } else {
    throw new Error(`Unsupported time format "${clean}". Use "HH:MM-HH:MM", "2h", "1.5h", "30m", or "1h30m".`);
  }

  if (durationMin <= 0) {
    throw new Error(`Duration must be > 0 minutes (got "${clean}").`);
  }
  return { kind: 'duration', durationMin };
}

/**
 * Allocate one or more [startMin, endMin] slots for a duration,
 * automatically skipping the 12:00-13:00 lunch break.
 */
function allocateDurationSlots(cursorMin, durationMin) {
  const slots = [];
  let remaining = durationMin;
  let current = cursorMin;

  while (remaining > 0) {
    // Jump over lunch break if cursor falls inside 12:00-12:59
    if (current >= LUNCH_START_MIN && current < LUNCH_END_MIN) {
      current = LUNCH_END_MIN;
    }

    // If current is before lunch and this block would cross 12:00, split at 12:00
    if (current < LUNCH_START_MIN && current + remaining > LUNCH_START_MIN) {
      const beforeLunch = LUNCH_START_MIN - current;
      slots.push({ startMin: current, endMin: LUNCH_START_MIN, minutes: beforeLunch });
      remaining -= beforeLunch;
      current = LUNCH_END_MIN;
    } else {
      slots.push({ startMin: current, endMin: current + remaining, minutes: remaining });
      current += remaining;
      remaining = 0;
    }
  }

  return { slots, nextCursor: current };
}

// ---------------------------------------------------------------------------
// 4. Sakura API Call
// ---------------------------------------------------------------------------
function buildPayload({ date, startTime, endTime, minutes, taskId, description, type, userId }) {
  const isPlan = String(type || 'actual').toLowerCase() === 'plan';
  return [
    {
      date,
      timeSpent: minutes,
      plannedTime: minutes,
      comment: description,
      startTime,
      endTime,
      taskId,
      userId,
      status: isPlan ? 'PLANNED' : 'COMPLETED',
      createdById: userId,
    },
  ];
}

async function postWorklog(cookieHeader, payload) {
  const res = await fetch(SAKURA_CALENDAR_URL, {
    method: 'POST',
    headers: {
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      cookie: cookieHeader,
      origin: 'https://task.netizen.cloud',
      referer: SAKURA_CALENDAR_URL,
      'next-action': NEXT_ACTION_CREATE_WORKLOG,
      'next-router-state-tree': NEXT_ROUTER_STATE_TREE,
    },
    body: JSON.stringify(payload),
    redirect: 'manual',
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`HTTP ${res.status} Redirect — your SAKURA_COOKIE may be expired. Please refresh it in .env.`);
  }
  const text = await res.text();
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return { status: res.status, revalidated: res.headers.get('x-action-revalidated') };
}

// ---------------------------------------------------------------------------
// 5. CLI Argument Parsing & Main Flow
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    dryRun: false,
    standup: false,
    plan: false,
    date: getLocalToday(),
    file: null,
  };

  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--standup') opts.standup = true;
    else if (arg === '--plan') opts.plan = true;
    else if (arg.startsWith('--date=')) opts.date = arg.slice('--date='.length).trim();
    else if (arg.startsWith('--file=')) opts.file = arg.slice('--file='.length).trim();
    else if (arg === '--help' || arg === '-h') {
      console.log(`
Sakura Worklog Sync CLI
Usage:
  node sakura_sync.mjs [options]

Options:
  --date=YYYY-MM-DD   Target date (default: today ${getLocalToday()})
  --file=<path>       Override JSON log file path (default: logs/<date>.json)
  --standup           Sync daily stand-up from .env
  --plan              When used with --standup, log as PLANNED instead of COMPLETED
  --dry-run           Preview schedule & payloads without calling Sakura API
  -h, --help          Show this help
`);
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = loadEnv(ENV_PATH);

  const rawCookie = env.SAKURA_COOKIE || env.SAKURA_TOKEN || process.env.SAKURA_COOKIE || '';
  const jwt = extractSessionJwt(rawCookie);
  const jwtPayload = jwt ? decodeJwtPayload(jwt) : null;
  const userId = jwtPayload?.userId || env.SAKURA_USER_ID || 'UNKNOWN_USER_ID';
  const cookieHeader = buildCookieHeader(rawCookie);

  if (!opts.dryRun && (!jwt || !jwtPayload?.userId)) {
    console.error('❌ Missing or invalid SAKURA_COOKIE in .env.');
    console.error('   Copy .env.example to .env and paste your Chrome "session" cookie.');
    process.exit(1);
  }

  // Check JWT expiry warning
  if (jwtPayload?.exp && jwtPayload.exp * 1000 < Date.now()) {
    console.warn('⚠️  Warning: Your SAKURA_COOKIE JWT appears to be expired. Refresh it from Chrome if sync fails.');
  }

  const standupStart = env.STANDUP_START || '09:00';
  const standupEnd = env.STANDUP_END || '10:00';

  // Mode A: --standup
  if (opts.standup) {
    const taskId = env.STANDUP_TASK_ID || 'T_STD_13';
    const description = env.STANDUP_DESC || 'Self-planning and stand-up meeting';
    const minutes = toMinutes(standupEnd) - toMinutes(standupStart);
    const type = opts.plan ? 'plan' : 'actual';
    const payload = buildPayload({
      date: opts.date,
      startTime: standupStart,
      endTime: standupEnd,
      minutes,
      taskId,
      description,
      type,
      userId,
    });

    console.log(`\n📅 Date: ${opts.date} | Mode: STANDUP (${type.toUpperCase()})${opts.dryRun ? ' [DRY-RUN]' : ''}`);
    console.table([
      {
        Type: type.toUpperCase(),
        Task: taskId,
        Start: standupStart,
        End: standupEnd,
        Min: minutes,
        Description: description,
      },
    ]);

    if (opts.dryRun) {
      console.log('📦 Payload:\n', JSON.stringify(payload, null, 2));
      return;
    }

    const res = await postWorklog(cookieHeader, payload);
    console.log(`✅ Standup synced! (HTTP ${res.status})`);
    return;
  }

  // Mode B: Sync logs/YYYY-MM-DD.json
  const logPath = opts.file
    ? path.isAbsolute(opts.file)
      ? opts.file
      : path.join(ROOT_DIR, opts.file)
    : path.join(LOGS_DIR, `${opts.date}.json`);

  if (!fs.existsSync(logPath)) {
    console.log(`ℹ️  No log file found at ${logPath}`);
    return;
  }

  const entries = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  if (!Array.isArray(entries) || entries.length === 0) {
    console.log(`ℹ️  Log file ${path.basename(logPath)} is empty.`);
    return;
  }

  // Build schedule for all entries so cursor advances properly even past already-synced items
  let cursorMin = toMinutes(standupEnd); // Default 10:00
  const scheduled = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const parsed = parseTimeSpec(entry.time);
    let slots;

    if (parsed.kind === 'range') {
      slots = [{ startMin: parsed.startMin, endMin: parsed.endMin, minutes: parsed.durationMin }];
      if (parsed.endMin > cursorMin) cursorMin = parsed.endMin;
    } else {
      const alloc = allocateDurationSlots(cursorMin, parsed.durationMin);
      slots = alloc.slots;
      cursorMin = alloc.nextCursor;
    }

    if (entry.synced === false) {
      scheduled.push({ index: i, entry, slots });
    }
  }

  if (scheduled.length === 0) {
    console.log(`✅ All entries in ${path.basename(logPath)} are already synced.`);
    return;
  }

  // Display summary table
  const tableRows = [];
  const payloadsToPreview = [];

  for (const item of scheduled) {
    const { entry, slots } = item;
    for (const slot of slots) {
      const startTime = toHHMM(slot.startMin);
      const endTime = toHHMM(slot.endMin);
      const payload = buildPayload({
        date: opts.date,
        startTime,
        endTime,
        minutes: slot.minutes,
        taskId: entry.taskId,
        description: entry.description,
        type: entry.type || 'actual',
        userId,
      });
      tableRows.push({
        Type: String(entry.type || 'actual').toUpperCase(),
        Task: entry.taskId,
        Start: startTime,
        End: endTime,
        Min: slot.minutes,
        Description: entry.description,
      });
      payloadsToPreview.push({ index: item.index, payload });
    }
  }

  console.log(`\n📅 Date: ${opts.date} | File: ${path.basename(logPath)}${opts.dryRun ? ' [DRY-RUN]' : ''}`);
  console.table(tableRows);

  if (opts.dryRun) {
    console.log('📦 Payloads to send:');
    for (const p of payloadsToPreview) {
      console.log(JSON.stringify(p.payload));
    }
    console.log('\n🧪 Dry-run complete. No requests were sent and no files were modified.');
    return;
  }

  // Execute live sync
  let syncedCount = 0;
  for (const item of scheduled) {
    const { index, entry, slots } = item;
    let allSlotsOk = true;

    for (const slot of slots) {
      const startTime = toHHMM(slot.startMin);
      const endTime = toHHMM(slot.endMin);
      const payload = buildPayload({
        date: opts.date,
        startTime,
        endTime,
        minutes: slot.minutes,
        taskId: entry.taskId,
        description: entry.description,
        type: entry.type || 'actual',
        userId,
      });

      try {
        const res = await postWorklog(cookieHeader, payload);
        console.log(`✅ [${entry.taskId}] ${startTime}-${endTime} (${slot.minutes}m) -> HTTP ${res.status}`);
      } catch (err) {
        console.error(`❌ [${entry.taskId}] ${startTime}-${endTime} failed: ${err.message}`);
        allSlotsOk = false;
        break;
      }
    }

    if (allSlotsOk) {
      entries[index].synced = true;
      syncedCount++;
    }
  }

  fs.writeFileSync(logPath, JSON.stringify(entries, null, 2) + '\n', 'utf8');
  console.log(`\n🎉 Done! Synced ${syncedCount}/${scheduled.length} item(s) and updated ${path.basename(logPath)}.`);
}

main().catch((err) => {
  console.error('❌ Fatal error:', err.message);
  process.exit(1);
});
