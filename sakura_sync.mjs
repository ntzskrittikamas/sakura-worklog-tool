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
 *   node sakura_sync.mjs --sync-origami --date=2026-12-18 [--dry-run]
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = import.meta.dirname;
const ENV_PATH = path.join(ROOT_DIR, '.env');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const PROJECT_MAP_PATH = path.join(ROOT_DIR, 'project_map.json');

const SAKURA_CALENDAR_URL = 'https://task.netizen.cloud/sakura/assistant/calendar';
const SAKURA_ORIGAMI_SYNC_URL = 'https://task.netizen.cloud/sakura/api/sync/origami';
const NEXT_ACTION_CREATE_WORKLOG = '40598e2b64722edb6bda40c8c8dd691aa815479197';
const NEXT_ACTION_LIST_WORKLOGS = '703a9013c0b967a1486e348eb21cd7534b9d398c7e';
const NEXT_ACTION_SEARCH_TASKS = '609c930a3e070b5fc0f8ada6817e8aef84bbfa24c1';
const NEXT_ROUTER_STATE_TREE =
  '%5B%22%22%2C%7B%22children%22%3A%5B%22assistant%22%2C%7B%22children%22%3A%5B%22calendar%22%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C4%5D%7D%2Cnull%2Cnull%2C24%5D';

// Exact Sakura Project Key -> Origami Target Project Search Name mapping
const DEFAULT_ORIGAMI_PROJECT_MAP = {
  AJP: 'A.J.Plast : SAP S/4HANA Public Cloud Project (IMP)',
  TBAS: 'TBAS SSS - Handy  Project Development Program',
  SIC: 'SIC : SAP S/4HANA Public Cloud (IMP)',
  SMPC: 'SMPC : SAP S/4HANA Public Cloud Project (IMP)',
  STD: 'Standard Team',
  OC: 'OC : SAP S/4HANA Public Cloud IMP Project',
  RTC: 'RTC AMO Support',
  JOURNAL: 'Journal : SAP S/4HANA Public Cloud IMP Project',
  SWAN: 'SWAN : SAP HANA Private Cloud IMP Project',
  SC: 'SC : SAP S/4HANA Cloud Private IMP Project',
};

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

async function listWorklogs(cookieHeader, userId, startDate, endDate) {
  const res = await fetch(SAKURA_CALENDAR_URL, {
    method: 'POST',
    headers: {
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      cookie: cookieHeader,
      origin: 'https://task.netizen.cloud',
      referer: SAKURA_CALENDAR_URL,
      'next-action': NEXT_ACTION_LIST_WORKLOGS,
      'next-router-state-tree': NEXT_ROUTER_STATE_TREE,
    },
    body: JSON.stringify([userId, startDate, endDate]),
    redirect: 'manual',
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`HTTP ${res.status} Redirect — your SAKURA_COOKIE may be expired. Please refresh it in .env.`);
  }
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  // Parse Next.js RSC flight payload (line starting with "1:")
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('1:')) {
      const parsed = JSON.parse(line.slice(2));
      if (Array.isArray(parsed)) return parsed;
    }
  }
  return [];
}

async function searchTasks(cookieHeader, keyword) {
  const res = await fetch(SAKURA_CALENDAR_URL, {
    method: 'POST',
    headers: {
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      cookie: cookieHeader,
      origin: 'https://task.netizen.cloud',
      referer: SAKURA_CALENDAR_URL,
      'next-action': NEXT_ACTION_SEARCH_TASKS,
      'next-router-state-tree': NEXT_ROUTER_STATE_TREE,
    },
    body: JSON.stringify([keyword]),
    redirect: 'manual',
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`HTTP ${res.status} Redirect — your SAKURA_COOKIE may be expired. Please refresh it in .env.`);
  }
  const text = await res.text();
  if (res.status !== 200) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('1:')) {
      const parsed = JSON.parse(line.slice(2));
      if (Array.isArray(parsed)) return parsed;
    }
  }
  return [];
}

function loadProjectMap(env = {}) {
  let fileMap = {};
  if (fs.existsSync(PROJECT_MAP_PATH)) {
    try {
      fileMap = JSON.parse(fs.readFileSync(PROJECT_MAP_PATH, 'utf8'));
    } catch (err) {
      console.warn(`⚠️  Could not parse project_map.json: ${err.message}`);
    }
  }
  let envMap = {};
  if (env.ORIGAMI_PROJECT_MAP_JSON) {
    try {
      envMap = JSON.parse(env.ORIGAMI_PROJECT_MAP_JSON);
    } catch {
      // ignore invalid JSON
    }
  }
  return { ...DEFAULT_ORIGAMI_PROJECT_MAP, ...fileMap, ...envMap };
}

function saveProjectMap(mapObj) {
  const sorted = Object.fromEntries(
    Object.entries(mapObj).sort(([a], [b]) => a.localeCompare(b))
  );
  fs.writeFileSync(PROJECT_MAP_PATH, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
}

function resolveOrigamiProjectName(taskId, env, cliOverride) {
  if (cliOverride) return cliOverride;
  const map = loadProjectMap(env);
  const match = String(taskId || '').match(/^T_([A-Za-z0-9]+)_/i);
  const key = match ? match[1].toUpperCase() : '';
  return map[key] || key || '';
}

function resolveActivityType(taskId, comment, cliOverride) {
  if (cliOverride) return cliOverride;
  const id = String(taskId || '').toUpperCase();
  const text = String(comment || '').toLowerCase();
  if (
    id.startsWith('T_STD_') ||
    /\b(stand-?up|meeting|sync|self-planning)\b/i.test(text)
  ) {
    return 'Int-Meeting';
  }
  return 'Development';
}

async function syncWorklogToOrigami(cookieHeader, { worklogId, email, password, projectName, activityType }) {
  const res = await fetch(SAKURA_ORIGAMI_SYNC_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: cookieHeader,
      origin: 'https://task.netizen.cloud',
      referer: SAKURA_CALENDAR_URL,
    },
    body: JSON.stringify({ worklogId, email, password, projectName, activityType }),
    redirect: 'manual',
  });

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`HTTP ${res.status} Redirect — your SAKURA_COOKIE may be expired.`);
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  let syncComplete = false;
  let activityId = null;
  let lastError = null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('data: ')) continue;
      const msg = line.slice(6).trim();
      if (!msg) continue;
      console.log(`   ${msg}`);
      const idMatch = msg.match(/Activity ID:\s*([A-Za-z0-9_-]+)/i);
      if (idMatch) activityId = idMatch[1];
      if (msg === '✅ SYNC_COMPLETE') syncComplete = true;
      if (msg.startsWith('❌') || msg === '[!] NEED_PROJECT_NAME') lastError = msg;
    }
  }

  return { syncComplete, activityId, lastError };
}

// ---------------------------------------------------------------------------
// 5. CLI Argument Parsing & Main Flow
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    dryRun: false,
    standup: false,
    plan: false,
    syncOrigami: false,
    mapList: false,
    mapSet: null,
    mapDel: null,
    search: null,
    date: getLocalToday(),
    file: null,
    project: null,
    activityType: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--standup') opts.standup = true;
    else if (arg === '--plan') opts.plan = true;
    else if (arg === '--sync-origami') opts.syncOrigami = true;
    else if (arg === '--map-list') opts.mapList = true;
    else if (arg === '--map-set') {
      const key = argv[i + 1];
      const val = argv[i + 2];
      if (!key || !val || key.startsWith('--') || val.startsWith('--')) {
        console.error('❌ Usage: node sakura_sync.mjs --map-set <SAKURA_KEY> "<ORIGAMI_PROJECT_NAME>"');
        process.exit(1);
      }
      opts.mapSet = { key: key.toUpperCase(), val };
      i += 2;
    } else if (arg === '--map-del') {
      const key = argv[i + 1];
      if (!key || key.startsWith('--')) {
        console.error('❌ Usage: node sakura_sync.mjs --map-del <SAKURA_KEY>');
        process.exit(1);
      }
      opts.mapDel = key.toUpperCase();
      i += 1;
    } else if (arg === '--search') {
      const kw = argv[i + 1];
      if (!kw || kw.startsWith('--')) {
        console.error('❌ Usage: node sakura_sync.mjs --search "<keyword>"');
        process.exit(1);
      }
      opts.search = kw.trim();
      i += 1;
    } else if (arg.startsWith('--search=')) {
      opts.search = arg.slice('--search='.length).trim();
    } else if (arg.startsWith('--date=')) opts.date = arg.slice('--date='.length).trim();
    else if (arg.startsWith('--file=')) opts.file = arg.slice('--file='.length).trim();
    else if (arg.startsWith('--project=')) opts.project = arg.slice('--project='.length).trim();
    else if (arg.startsWith('--activity-type=')) opts.activityType = arg.slice('--activity-type='.length).trim();
    else if (arg === '--help' || arg === '-h') {
      console.log(`
Sakura Worklog Sync CLI
Usage:
  node sakura_sync.mjs [options]

Options:
  --date=YYYY-MM-DD            Target date (default: today ${getLocalToday()})
  --file=<path>                Override JSON log file path (default: logs/<date>.json)
  --standup                    Sync daily stand-up from .env
  --plan                       When used with --standup, log as PLANNED instead of COMPLETED
  --sync-origami               Sync completed Sakura calendar worklogs for --date to Origami Life
  --project="<name>"           Override Origami Target Project Search name (with --sync-origami)
  --activity-type="<type>"     Override Origami Activity Type: Development | Int-Meeting
  --map-list                   List all Sakura -> Origami project name mappings (project_map.json)
  --map-set <KEY> "<NAME>"     Add or update a Sakura -> Origami project mapping
  --map-del <KEY>              Delete a Sakura -> Origami project mapping
  --search "<keyword>"         Search Sakura tasks by keyword to find Task IDs
  --dry-run                    Preview schedule & payloads without calling Sakura/Origami write APIs
  -h, --help                   Show this help
`);
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = loadEnv(ENV_PATH);

  // Mode M: Project Mapping Maintenance (no auth required)
  if (opts.mapList) {
    const map = loadProjectMap(env);
    console.log(`\n🗺️  Sakura -> Origami Project Mapping (${path.basename(PROJECT_MAP_PATH)}):`);
    console.table(
      Object.entries(map)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([SakuraKey, OrigamiProjectName]) => ({ SakuraKey, OrigamiProjectName }))
    );
    return;
  }

  if (opts.mapSet) {
    const map = loadProjectMap({});
    map[opts.mapSet.key] = opts.mapSet.val;
    saveProjectMap(map);
    console.log(`✅ Saved mapping: ${opts.mapSet.key} -> "${opts.mapSet.val}" in project_map.json`);
    return;
  }

  if (opts.mapDel) {
    const map = loadProjectMap({});
    if (!(opts.mapDel in map)) {
      console.log(`ℹ️  Key "${opts.mapDel}" not found in project_map.json.`);
      return;
    }
    delete map[opts.mapDel];
    saveProjectMap(map);
    console.log(`🗑️  Removed mapping for "${opts.mapDel}" from project_map.json`);
    return;
  }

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

  // Mode S: --search "<keyword>"
  if (opts.search) {
    if (!jwt || !jwtPayload?.userId) {
      console.error('❌ Missing or invalid SAKURA_COOKIE in .env (required to search Sakura tasks).');
      process.exit(1);
    }
    console.log(`\n🔎 Searching Sakura tasks for "${opts.search}"...`);
    const tasks = await searchTasks(cookieHeader, opts.search);
    if (tasks.length === 0) {
      console.log(`ℹ️  No tasks found matching "${opts.search}".`);
      return;
    }
    console.table(
      tasks.slice(0, 15).map((t) => ({
        TaskId: t.id,
        Project: (t.projectId || '').replace(/^P_/, ''),
        Status: t.status || '-',
        Assignee: t.assignee?.name || '-',
        Title: (t.title || '').trim(),
      }))
    );
    if (tasks.length > 15) {
      console.log(`... and ${tasks.length - 15} more. Refine your keyword to narrow results.`);
    }
    return;
  }

  // Mode 0: --sync-origami
  if (opts.syncOrigami) {
    if (!jwt || !jwtPayload?.userId) {
      console.error('❌ Missing or invalid SAKURA_COOKIE in .env (required to fetch Sakura worklogs).');
      process.exit(1);
    }
    const origamiEmail = env.ORIGAMI_EMAIL || process.env.ORIGAMI_EMAIL || '';
    const origamiPassword = env.ORIGAMI_PASSWORD || process.env.ORIGAMI_PASSWORD || '';
    if (!opts.dryRun && (!origamiEmail || !origamiPassword)) {
      console.error('❌ Missing ORIGAMI_EMAIL or ORIGAMI_PASSWORD in .env.');
      process.exit(1);
    }

    console.log(`\n🔎 Fetching Sakura worklogs for ${opts.date}...`);
    const allWorklogs = await listWorklogs(cookieHeader, userId, opts.date, opts.date);
    const eligible = allWorklogs.filter(
      (w) => w.date === opts.date && w.status === 'COMPLETED' && w.origamiSyncStatus !== 'SUCCESS'
    );

    if (eligible.length === 0) {
      console.log(`✅ No unsynced COMPLETED worklogs found for ${opts.date}.`);
      return;
    }

    const planRows = eligible.map((w) => ({
      worklogId: w.id,
      Task: w.taskId,
      Time: `${w.startTime}-${w.endTime}`,
      ActivityType: resolveActivityType(w.taskId, w.comment, opts.activityType),
      OrigamiProject: resolveOrigamiProjectName(w.taskId, env, opts.project),
      Comment: w.comment || '',
    }));

    console.log(`\n📅 Origami Sync Plan for ${opts.date}${opts.dryRun ? ' [DRY-RUN]' : ''}`);
    console.table(planRows.map(({ worklogId, ...rest }) => rest));

    if (opts.dryRun) {
      console.log('🧪 Dry-run complete. No requests were sent to Origami.');
      return;
    }

    const results = [];
    for (const row of planRows) {
      console.log(`\n🚀 Syncing [${row.Task}] ${row.Time} -> "${row.OrigamiProject}" (${row.ActivityType})...`);
      try {
        const res = await syncWorklogToOrigami(cookieHeader, {
          worklogId: row.worklogId,
          email: origamiEmail,
          password: origamiPassword,
          projectName: row.OrigamiProject,
          activityType: row.ActivityType,
        });
        results.push({
          Task: row.Task,
          Time: row.Time,
          ActivityType: row.ActivityType,
          OrigamiID: res.activityId || '-',
          Status: res.syncComplete ? '✅ SYNC_COMPLETE' : `⚠️ ${res.lastError || 'Check logs'}`,
        });
      } catch (err) {
        console.error(`❌ Failed: ${err.message}`);
        results.push({
          Task: row.Task,
          Time: row.Time,
          ActivityType: row.ActivityType,
          OrigamiID: '-',
          Status: `❌ ${err.message}`,
        });
      }
    }

    console.log('\n📊 Origami Sync Summary:');
    console.table(results);
    return;
  }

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
        taskId: entry.taskId || env.DEFAULT_TASK_ID || 'T_STD_13',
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
        taskId: entry.taskId || env.DEFAULT_TASK_ID || 'T_STD_13',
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
