# 🌸 Sakura Worklog Tool

Standalone, zero-dependency Node.js CLI for logging and syncing daily worklogs (both **Plan** and **Actual**) to **Sakura Worklog Calendar** (`https://task.netizen.cloud/sakura/assistant/calendar`) without opening a browser.

---

## ส่วนที่ 1: Quick Setup (สำหรับคน)

### 1. Clone & ตั้งค่า `.env`
```bash
git clone <your-repo-url> sakura-worklog-tool
cd sakura-worklog-tool
cp .env.example .env
```
*(ต้องใช้ Node.js v20.11+ หรือ v22+ — ไม่ต้องรัน `npm install`)*

### 2. วิธีดึง `session` Cookie จาก Chrome
Sakura ใช้ **HttpOnly Cookie ชื่อ `session`** (JWT ที่มี `userId` อยู่ข้างในแล้ว สคริปต์จะแกะ `userId` ให้อัตโนมัติ)

> **หมายเหตุเรื่อง Bookmarklet:** เนื่องจาก Cookie `session` ของ Sakura ตั้งค่าเป็น **`HttpOnly`** เบราว์เซอร์จะบล็อกไม่ให้ JavaScript (`document.cookie`) อ่านค่านี้ได้โดยตรงเพื่อความปลอดภัย วิธีที่เร็วที่สุดคือดึงจาก Chrome DevTools ตามขั้นตอนนี้:

1. เปิด Chrome ไปที่หน้า [Sakura Calendar](https://task.netizen.cloud/sakura/assistant/calendar) (ล็อกอินให้เรียบร้อย)
2. กด **`F12`** (หรือ `Ctrl+Shift+I`) → แท็บ **Application** → ด้านซ้ายเลือก **Cookies** → `https://task.netizen.cloud`
3. หาแถวชื่อ **`session`** → ดับเบิลคลิกที่ช่อง **Value** แล้วคัดลอกค่าทั้งหมด (`eyJhbGci...`)
4. นำไปวางในไฟล์ `.env`:
   ```env
   SAKURA_COOKIE=session=eyJhbGci...
   ```

*(Optional — Chrome Bookmarklet สำหรับเปิดหน้า Sakura Calendar + เตือนขั้นตอนนี้ทันที)*:
สร้าง Bookmark ใหม่แล้ววางโค้ดนี้ในช่อง URL:
```javascript
javascript:(()=>{if(!location.href.includes('task.netizen.cloud/sakura')){location.href='https://task.netizen.cloud/sakura/assistant/calendar';return;}alert('Sakura uses an HttpOnly cookie ("session").\n\nPress F12 -> Application -> Cookies -> https://task.netizen.cloud -> copy the "session" Value into .env (SAKURA_COOKIE=session=...)');})();
```

### 3. คำสั่งใช้งาน (`sakura_sync.mjs`)

| คำสั่ง | ความหมาย |
|---|---|
| `node sakura_sync.mjs --dry-run` | ดูตารางเวลาและ Payload ที่จะส่ง (ไม่ยิง API จริง) |
| `node sakura_sync.mjs` | ยิงรายการทั้งหมดของวันนี้ที่ `"synced": false` ขึ้น Sakura และอัปเดตเป็น `"synced": true` |
| `node sakura_sync.mjs --date=2026-12-18` | ระบุวันที่ต้องการ sync (`logs/2026-12-18.json`) |
| `node sakura_sync.mjs --standup` | ยิงงานประจำ (Stand-up) จากค่าใน `.env` (`09:00-10:00`) |
| `node sakura_sync.mjs --standup --dry-run` | ทดสอบดู Payload ของงาน Stand-up |
| `node sakura_sync.mjs --sync-origami --date=2026-12-18 --dry-run` | ดูรายการงาน `COMPLETED` บน Sakura ที่ยังไม่ sync เข้า Origami ของวันที่ระบุ |
| `node sakura_sync.mjs --sync-origami --date=2026-12-18` | สั่ง **Sync to Origami Life** เฉพาะการ์ด `COMPLETED` ที่ยังไม่ sync ของวันที่ระบุ (ยิงตรงผ่าน `/sakura/api/sync/origami` และแสดง SSE log สด) |
| `node sakura_sync.mjs --map-list` | ดูตาราง Mapping ชื่อ Project ระหว่าง Sakura ↔ Origami (`project_map.json`) |
| `node sakura_sync.mjs --map-set <KEY> "<Origami Name>"` | เพิ่ม/แก้ไข Mapping เช่น `--map-set OC "OC : SAP S/4HANA Public Cloud IMP Project"` |
| `node sakura_sync.mjs --map-del <KEY>` | ลบ Mapping ออกจาก `project_map.json` |
| `node sakura_sync.mjs --search "<keyword>"` | ค้นหา Sakura Task ID จากคำสำคัญ (ไม่ต้องเปิด Browser) |

*(สำหรับ `--sync-origami`: ตั้งค่า `ORIGAMI_EMAIL` และ `ORIGAMI_PASSWORD` ใน `.env` ก่อน สคริปต์จะอ่าน Mapping จากไฟล์ `project_map.json` อัตโนมัติ หรือ override เฉพาะครั้งด้วย `--project="..."` และ `--activity-type="..."`)*

#### รูปแบบไฟล์ `logs/YYYY-MM-DD.json`
```json
[
  {
    "type": "actual",
    "taskId": "T_OC_123",
    "time": "2h",
    "description": "Fix GR posting validation and run ATC check",
    "synced": false
  },
  {
    "type": "plan",
    "taskId": "T_OC_124",
    "time": "1.5h",
    "description": "Prepare test result and check live PDF output",
    "synced": false
  }
]
```
- `time` รองรับทั้งช่วงเวลาตรง ๆ (`"10:00-12:00"`) และระยะเวลา (`"2h"`, `"1.5h"`, `"30m"`, `"1h30m"`)
- ถ้าระบุเป็นระยะเวลา สคริปต์จะจัดเวลาต่อจาก `STANDUP_END` (`10:00`) และ **ข้ามพักเที่ยง `12:00-13:00` ให้อัตโนมัติ** (หากงานคร่อมเที่ยงจะแบ่งเป็น 2 ช่วงก่อน-หลังเที่ยงให้ครบนาที)

### 4. คำสั่งจัดการ Sakura Task & Attachments (`sakura_task.mjs` — Zero-Browser, Internal Only Default)

ใช้จัดการอ่านข้อมูล Task, แก้ไข `Solution Details`, ลบไฟล์แนบเก่า, และอัปโหลด `test_result_*.html` ขึ้น Sakura โดยไม่ต้องเปิด Browser (**ค่าเริ่มต้นบังคับ `Internal Only` / `isExternalVisible: false` เสมอ เพื่อไม่ให้ไฟล์ภายในหลุดไปแสดงฝั่งลูกค้า**):

| คำสั่ง | ความหมาย |
|---|---|
| `node sakura_task.mjs --task=T_OC_338 --get` | อ่าน Title, Status, `Solution Details`, และรายการ Attachments พร้อมสถานะ `isExternalVisible` (แกะชื่อ Project จาก `T_<PROJECT>_*` ให้อัตโนมัติ) |
| `node sakura_task.mjs --task=T_OC_338 --delete-prefix=test_result_` | ลบไฟล์แนบที่ขึ้นต้นด้วย `test_result_` ออกทั้งหมด |
| `node sakura_task.mjs --task=T_OC_338 --upload="path/to/test_result.html"` | อัปโหลดไฟล์แนบใหม่แบบ **`Internal Only` (`isExternalVisible: false`)** (คั่นหลายไฟล์ด้วย `,` ได้) |
| `node sakura_task.mjs --task=T_OC_338 --internal-only=test_result_` | บังคับเปลี่ยนไฟล์แนบเดิมที่ขึ้นต้นด้วย `test_result_` ให้เป็น **`Internal Only` (`isExternalVisible: false`)** |
| `node sakura_task.mjs --task=T_OC_338 --append-solution="[2026-12-25] Verified PASS"` | ต่อท้ายข้อความในช่อง `Solution Details` |
| `node sakura_task.mjs --task=T_OC_338 --solution="Full text"` | เขียนทับช่อง `Solution Details` ทั้งหมด |

---

## ส่วนที่ 2: 🤖 Instructions for AI Agents

> Copy or reference this section in your AI IDE rules (Antigravity / Cursor / GitHub Copilot) so the AI can log your daily work directly into this standalone folder without touching any client workspace.

### Trigger Commands
When the user types:
- `/log <time_or_duration> [optional: taskId]` → Log an **Actual** (`"type": "actual"`) worklog entry.
- `/log plan <time_or_duration> [optional: taskId]` → Log a **Plan** (`"type": "plan"`) worklog entry.

### Mandatory Rules for AI Agents
1. **Resolve `taskId`**:
   - Use the `taskId` provided in the command if present (e.g., `T_OC_123`, `T_STD_13`).
   - Otherwise, infer it from the current chat context, active folder name, or current Git branch name.
   - **If still unknown (e.g. developer never mentioned a Sakura task in chat)**:
     1. Extract a short keyword from the work discussed (e.g., program name, form name, or feature) and run:
        ```bash
        node sakura_sync.mjs --search "<keyword>"
        ```
     2. If there is **1 clear match**, use that `taskId` directly.
     3. If there are **multiple matches**, show a short numbered list (`1, 2, 3`) and ask the user to pick one.
     4. If **no match** is found, ask the user **one short question** for the `taskId` (or use `DEFAULT_TASK_ID` from `.env` if configured).
2. **Summarize Description**:
   - Summarize the work discussed in the current chat into **1 concise line (max 60 characters)** in English or Thai matching the user's style.
3. **Target File Location (Strict)**:
   - Append the entry to `logs/YYYY-MM-DD.json` (using today's local date) **inside the exact same folder as this `README.md` only**.
   - **NEVER** create or modify log files inside any client/project workspace folder.
   - If `logs/YYYY-MM-DD.json` does not exist yet, create it as a JSON array `[...]`.
4. **Entry Schema**:
   ```json
   {
     "type": "actual",
     "taskId": "T_OC_123",
     "time": "2h",
     "description": "Short 1-line summary (<= 60 chars)",
     "synced": false
   }
   ```
5. **Confirmation & No Browser**:
   - Reply with a **single-line confirmation** showing the date, type, `taskId`, `time`, and `description`.
   - **NEVER open a browser** for `/log` commands.
