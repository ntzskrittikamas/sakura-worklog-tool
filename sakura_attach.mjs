#!/usr/bin/env node
/**
 * sakura_attach.mjs — Zero-Dependency Sakura Task Attachment Uploader
 *
 * Uses Node.js 20+/22+ built-in fetch, FormData, Blob, fs.
 *
 * Usage:
 *   node sakura_attach.mjs --project=OC --task=T_OC_332 --file="path\to\file.html"
 *   node sakura_attach.mjs --project=OC --task=T_OC_332 --file="file.html" --dry-run
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = import.meta.dirname;
const ENV_PATH = path.join(ROOT_DIR, '.env');
const BASE_URL = 'https://task.netizen.cloud/sakura';
const NEXT_ACTION_UPDATE_TASK = '40a8e097496356ebe46ace1db818eb7261f141a2f8';

function loadEnv(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    env[key] = val;
  }
  return env;
}

function parseArgs(argv) {
  const args = { dryRun: false };
  for (const a of argv) {
    if (a === '--dry-run') args.dryRun = true;
    else if (a.startsWith('--project=')) args.project = a.slice(10);
    else if (a.startsWith('--task=')) args.task = a.slice(7);
    else if (a.startsWith('--file=')) args.file = a.slice(7);
    else if (a === '--external') args.external = true;
  }
  return args;
}

function routerStateTree(projectId, taskId) {
  return encodeURIComponent(
    JSON.stringify([
      '',
      {
        children: [
          'projects',
          {
            children: [
              ['projectId', projectId, 'd', null],
              {
                children: [
                  'tasks',
                  {
                    children: [
                      ['taskId', taskId, 'd', null],
                      { children: ['__PAGE__', {}, null, null, 0] },
                      null,
                      null,
                      4,
                    ],
                  },
                  null,
                  null,
                  8,
                ],
              },
              null,
              null,
              12,
            ],
          },
          null,
          null,
          12,
        ],
      },
      null,
      null,
      24,
    ])
  );
}

function guessMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return 'application/octet-stream';
}

async function fetchExistingAttachments(projectId, taskId, cookie) {
  const url = `${BASE_URL}/projects/${projectId}/tasks/${taskId}`;
  const res = await fetch(url, { headers: { cookie, accept: 'text/html' } });
  if (!res.ok) throw new Error(`Failed to fetch task page (${res.status})`);
  const html = await res.text();
  // Match embedded Flight JSON array for "attachments":[...]
  const m = html.match(/\\"attachments\\":(\[[^\]]*\])/);
  if (m) {
    try {
      return JSON.parse(m[1].replace(/\\"/g, '"'));
    } catch {
      return [];
    }
  }
  const m2 = html.match(/"attachments":(\[[^\]]*\])/);
  if (m2) {
    try {
      return JSON.parse(m2[1]);
    } catch {
      return [];
    }
  }
  return [];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.project || !args.task || !args.file) {
    console.error('Usage: node sakura_attach.mjs --project=OC --task=T_OC_332 --file="path\\to\\file.html" [--dry-run]');
    process.exit(1);
  }
  const filePath = path.resolve(args.file);
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}`);
    process.exit(1);
  }
  const env = loadEnv(ENV_PATH);
  const cookie = env.SAKURA_COOKIE || process.env.SAKURA_COOKIE;
  if (!cookie) {
    console.error('Missing SAKURA_COOKIE in .env or environment.');
    process.exit(1);
  }

  const fileName = path.basename(filePath);
  const mime = guessMime(filePath);
  console.log(`[${args.task}] Preparing upload: ${fileName} (${mime})`);

  if (args.dryRun) {
    console.log('DRY RUN — no API calls sent.');
    return;
  }

  // Step 1: Upload binary/text file
  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), fileName);
  form.append('taskId', args.task);
  form.append('isExternalVisible', args.external ? 'true' : 'false');

  const upRes = await fetch(`${BASE_URL}/api/attachments/upload`, {
    method: 'POST',
    headers: { cookie, origin: 'https://task.netizen.cloud', referer: `${BASE_URL}/projects/${args.project}/tasks/${args.task}` },
    body: form,
  });
  const upJson = await upRes.json();
  if (!upRes.ok || !upJson?.success || !upJson?.attachment) {
    throw new Error(`Upload failed (${upRes.status}): ${JSON.stringify(upJson)}`);
  }
  console.log(`[${args.task}] Uploaded OK: id=${upJson.attachment.id} (${upJson.attachment.size} bytes)`);

  // Step 2: Link attachment to task preserving existing ones
  const existing = await fetchExistingAttachments(args.project, args.task, cookie);
  const attachments = [...existing, upJson.attachment];

  const linkRes = await fetch(`${BASE_URL}/projects/${args.project}/tasks/${args.task}`, {
    method: 'POST',
    headers: {
      cookie,
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      'next-action': NEXT_ACTION_UPDATE_TASK,
      'next-router-state-tree': routerStateTree(args.project, args.task),
      origin: 'https://task.netizen.cloud',
      referer: `${BASE_URL}/projects/${args.project}/tasks/${args.task}`,
    },
    body: JSON.stringify([{ id: args.task, attachments }]),
  });
  if (!linkRes.ok) {
    throw new Error(`Link failed (${linkRes.status}): ${await linkRes.text()}`);
  }
  console.log(`[${args.task}] Linked OK (total attachments: ${attachments.length})`);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
