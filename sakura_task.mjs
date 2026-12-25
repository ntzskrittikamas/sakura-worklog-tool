#!/usr/bin/env node
/**
 * sakura_task.mjs — Zero-browser Sakura Task CLI
 * Supports reading tasks, updating Solution Details, and uploading/deleting/updating attachments
 * using SAKURA_COOKIE from .env (defaulting new uploads to Internal Only: isExternalVisible=false).
 *
 * Usage:
 *   node sakura_task.mjs --task=T_OC_335 --get
 *   node sakura_task.mjs --task=T_OC_335 --append-solution="[2026-12-25] Verified PASS"
 *   node sakura_task.mjs --task=T_OC_335 --delete-prefix=test_result --upload=file1.html,file2.html
 *   node sakura_task.mjs --task=T_OC_335 --internal-only=test_result
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = "https://task.netizen.cloud/sakura";
const GET_ACTION = "400b10f27c118c12e3f12495f58fdc5cd744a622af";
const UPDATE_ACTION = "40a8e097496356ebe46ace1db818eb7261f141a2f8";

function loadCookie() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) throw new Error("Missing .env in sakura-worklog-tool");
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("SAKURA_COOKIE=")) {
      return line.trim().slice("SAKURA_COOKIE=".length).trim().replace(/^['"]|['"]$/g, "");
    }
  }
  throw new Error("SAKURA_COOKIE not found in .env");
}

function cleanRsc(obj) {
  if (Array.isArray(obj)) return obj.map(cleanRsc);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && v.startsWith("$") && !v.startsWith("$D")) continue;
      out[k] = cleanRsc(v);
    }
    return out;
  }
  if (typeof obj === "string" && obj.startsWith("$D")) return obj.slice(2);
  return obj;
}

function extractTaskJson(full, taskId) {
  const needle = `{"id":"${taskId}"`;
  let idx = full.indexOf(needle);
  while (idx !== -1) {
    let depth = 0, inStr = false, esc = false;
    for (let i = idx; i < full.length; i++) {
      const ch = full[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            const obj = JSON.parse(full.slice(idx, i + 1));
            if ("attachments" in obj || "solution" in obj) return cleanRsc(obj);
            break;
          }
        }
      }
    }
    idx = full.indexOf(needle, idx + 1);
  }
  throw new Error(`Task JSON not found in getTask response for ${taskId}`);
}

async function getTask(cookie, project, taskId) {
  const url = `${BASE_URL}/projects/${project}/tasks/${taskId}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
      "next-action": GET_ACTION,
      Origin: "https://task.netizen.cloud",
      Referer: url,
    },
    body: JSON.stringify([taskId]),
  });
  if (!res.ok) throw new Error(`getTask HTTP ${res.status}`);
  const text = await res.text();
  return extractTaskJson(text, taskId);
}

async function uploadAttachment(cookie, project, taskId, filePath, isExternalVisible = false) {
  const abs = path.resolve(filePath);
  const buf = fs.readFileSync(abs);
  const name = path.basename(abs);
  const form = new FormData();
  form.append("file", new Blob([buf], { type: name.endsWith(".html") ? "text/html" : "application/octet-stream" }), name);
  form.append("taskId", taskId);
  form.append("isExternalVisible", isExternalVisible ? "true" : "false");

  const res = await fetch(`${BASE_URL}/api/attachments/upload`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: "https://task.netizen.cloud",
      Referer: `${BASE_URL}/projects/${project}/tasks/${taskId}`,
    },
    body: form,
  });
  const json = await res.json();
  if (!res.ok || !json.success || !json.attachment) {
    throw new Error(`Upload failed for ${name}: ${JSON.stringify(json)}`);
  }
  return json.attachment;
}

async function updateTask(cookie, project, taskId, payload) {
  const url = `${BASE_URL}/projects/${project}/tasks/${taskId}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
      "next-action": UPDATE_ACTION,
      Origin: "https://task.netizen.cloud",
      Referer: url,
    },
    body: JSON.stringify([{ id: taskId, ...payload }]),
  });
  if (!res.ok) throw new Error(`updateTask HTTP ${res.status}`);
  return res.status;
}

function parseArgs(argv) {
  const args = { project: "", external: false };
  for (const a of argv) {
    if (a.startsWith("--")) {
      const [k, ...rest] = a.slice(2).split("=");
      args[k] = rest.length ? rest.join("=") : true;
    }
  }
  if (!args.project && typeof args.task === "string") {
    const m = args.task.match(/^T_([A-Za-z0-9]+)_/);
    args.project = m ? m[1].toUpperCase() : "OC";
  }
  if (!args.project) args.project = "OC";
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.task) {
    console.error("Usage: node sakura_task.mjs --task=T_OC_335 [--project=OC] [--get] [--append-solution=...] [--delete-prefix=...] [--upload=a.html,b.html] [--internal-only=prefix] [--external]");
    process.exit(1);
  }
  const cookie = loadCookie();
  const task = await getTask(cookie, args.project, args.task);

  if (args.get) {
    console.log(JSON.stringify({
      id: task.id,
      title: task.title,
      status: task.status,
      attachments: (task.attachments || []).map((a) => ({ id: a.id, name: a.name, isExternalVisible: a.isExternalVisible })),
      solution: task.solution || "",
    }, null, 2));
    return;
  }

  const patch = {};
  let atts = Array.isArray(task.attachments) ? [...task.attachments] : [];
  let attChanged = false;

  if (args["delete-prefix"]) {
    const pfx = String(args["delete-prefix"]);
    const before = atts.length;
    atts = atts.filter((a) => !(a.name || "").startsWith(pfx));
    if (atts.length !== before) attChanged = true;
  }
  if (args["internal-only"]) {
    const pfx = String(args["internal-only"]);
    for (const a of atts) {
      if ((a.name || "").startsWith(pfx) && a.isExternalVisible !== false) {
        a.isExternalVisible = false;
        attChanged = true;
      }
    }
  }
  if (args.upload) {
    for (const fp of String(args.upload).split(",").map((s) => s.trim()).filter(Boolean)) {
      const att = await uploadAttachment(cookie, args.project, args.task, fp, Boolean(args.external));
      atts.push(att);
      attChanged = true;
    }
  }
  if (attChanged) patch.attachments = atts;

  if (args["append-solution"]) {
    const add = String(args["append-solution"]);
    const cur = String(task.solution || "");
    patch.solution = cur ? `${cur.trimEnd()}\n\n${add}` : add;
  } else if (args.solution !== undefined) {
    patch.solution = String(args.solution);
  }

  if (Object.keys(patch).length === 0) {
    console.log(`No changes for ${args.task}`);
    return;
  }
  const st = await updateTask(cookie, args.project, args.task, patch);
  console.log(`OK ${args.task}: HTTP ${st} | attachments=${atts.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
