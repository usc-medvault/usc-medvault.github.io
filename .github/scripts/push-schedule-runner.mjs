import fs from 'node:fs';

const API_BASE = String(process.env.PUSH_API_BASE || 'https://usc-medvault.cloud.run').replace(/\/+$/, '');
const TOKEN = String(process.env.PUSH_ADMIN_TOKEN || '').trim();
const SUMMARY_PATH = process.env.GITHUB_STEP_SUMMARY || '';
const OUTPUT_PATH = process.env.GITHUB_OUTPUT || '';

function appendSummary(markdown) {
  if (!SUMMARY_PATH) return;
  fs.appendFileSync(SUMMARY_PATH, `${markdown}\n`, 'utf8');
}

function setOutput(key, value) {
  if (!OUTPUT_PATH) return;
  const safe = String(value ?? '').replace(/[\r\n]/g, ' ');
  fs.appendFileSync(OUTPUT_PATH, `${key}=${safe}\n`, 'utf8');
}

function escMdCell(val) {
  return String(val ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim();
}

async function apiRequest(method, route, body) {
  if (!TOKEN) {
    throw new Error('PUSH_ADMIN_TOKEN secret is not set in repository Settings → Secrets → Actions.');
  }
  const resp = await fetch(`${API_BASE}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await resp.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, json, text };
}

function formatDelay(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (rem || parts.length === 0) parts.push(`${rem}s`);
  return parts.join(' ');
}

async function sleepUntil(targetMs) {
  while (true) {
    const remaining = targetMs - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 60000)));
  }
}

function renderPendingTable(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return '_No pending scheduled notifications._';
  }
  const rows = [
    '| ID | Send Time (Egypt) | Category | Title | Link |',
    '| --- | --- | --- | --- | --- |'
  ];
  for (const item of items) {
    rows.push(
      `| \`${escMdCell(item.id)}\` | ${escMdCell(item.sendAtCairo)} | ${escMdCell(item.category)} | ${escMdCell(item.title)} | ${escMdCell(item.url)} |`
    );
  }
  return rows.join('\n');
}

async function cmdSendOrSchedule() {
  const allowedCategories = ['announcements', 'motivation', 'sessions', 'newContent'];
  const rawCategory = String(process.env.INPUT_CATEGORY || 'announcements').trim();
  const category = allowedCategories.includes(rawCategory) ? rawCategory : 'announcements';
  const title = Array.from(String(process.env.INPUT_TITLE || '').trim()).slice(0, 100).join('');
  const rawBody = String(process.env.INPUT_BODY || '').replace(/\\n/g, '\n').trim();
  const body = Array.from(rawBody).slice(0, 400).join('');
  const url = String(process.env.INPUT_URL || './').trim() || './';
  const sendAt = String(process.env.INPUT_SEND_AT || '').trim();
  const renotify = String(process.env.INPUT_RENOTIFY || '').trim().toLowerCase() === 'true';
  const tagPrefix = String(process.env.INPUT_TAG_PREFIX || `manual-${category}`).trim();
  const tag = `${tagPrefix}-${Date.now()}`;

  if (!title || !body) {
    throw new Error('title and body are required.');
  }

  if (!sendAt) {
    const res = await apiRequest('POST', '/api/push/send', { category, title, body, url, renotify, tag });
    console.log('Immediate push response:', res.status, res.text);
    if (!res.ok) process.exit(1);
    setOutput('direct_wait', 'false');
    setOutput('scheduled_id', '');
    appendSummary(
      `### Notification Sent Immediately\n- **Title:** ${escMdCell(title)}\n- **Category:** \`${category}\`\n- **Link:** \`${escMdCell(url)}\`\n- **Delivered:** ${res.json.sent ?? 0} / ${res.json.targeted ?? 0} targeted (pruned ${res.json.pruned ?? 0}, failed ${res.json.failed ?? 0})`
    );
    return;
  }

  const runId = String(process.env.GITHUB_RUN_ID || Date.now());
  const res = await apiRequest('POST', '/api/push/schedule', {
    category,
    title,
    body,
    url,
    renotify,
    tag,
    sendAt,
    claimBy: `gha-run-${runId}`,
    maxDirectClaimSec: 19200 // 5h 20m direct wait inside this job
  });
  console.log('Schedule response:', res.status, res.text);
  if (!res.ok) process.exit(1);

  const { id, sendAtMs, sendAtCairo, delaySec, directWait } = res.json;
  setOutput('scheduled_id', id);
  setOutput('send_at_ms', String(sendAtMs));
  setOutput('send_at_cairo', sendAtCairo);
  setOutput('direct_wait', directWait ? 'true' : 'false');

  if (directWait) {
    appendSummary(
      `### Notification Scheduled (Direct Exact Timer)\n- **ID:** \`${id}\`\n- **Fires At:** **${sendAtCairo}** (in ${formatDelay(delaySec)})\n- **Title:** ${escMdCell(title)}\n- **Category:** \`${category}\`\n- **Link:** \`${escMdCell(url)}\`\n- _This workflow run is waiting until the exact second. Cancel this run to cancel the notification._`
    );
  } else {
    appendSummary(
      `### Notification Queued for Exact Delivery\n- **ID:** \`${id}\`\n- **Fires At:** **${sendAtCairo}** (in ${formatDelay(delaySec)})\n- **Title:** ${escMdCell(title)}\n- **Category:** \`${category}\`\n- **Link:** \`${escMdCell(url)}\`\n- _Saved safely in Firestore. The auto-checker wakes up ~45 min early to fire on the dot. Use **Manage Scheduled Notifications** to view or cancel._`
    );
  }
}

async function cmdWaitAndDispatch() {
  const id = String(process.env.SCHEDULED_ID || '').trim();
  const targetMs = Number(process.env.SEND_AT_MS || 0);
  if (!id || !Number.isFinite(targetMs) || targetMs <= 0) {
    throw new Error('SCHEDULED_ID and valid SEND_AT_MS are required.');
  }
  const waitSec = Math.max(0, Math.round((targetMs - Date.now()) / 1000));
  console.log(`Waiting ${formatDelay(waitSec)} (${waitSec}s) to dispatch ${id} at ${new Date(targetMs).toISOString()}...`);
  await sleepUntil(targetMs);

  const res = await apiRequest('POST', '/api/push/scheduled/dispatch', { id });
  console.log('Dispatch response:', res.status, res.text);
  if (!res.ok) process.exit(1);

  if (res.json.skipped) {
    appendSummary(`### Dispatch Skipped\n- **ID:** \`${id}\`\n- **Reason:** \`${escMdCell(res.json.reason)}\``);
    return;
  }
  appendSummary(
    `### Notification Sent on Time\n- **ID:** \`${id}\`\n- **Sent At:** ${escMdCell(res.json.sentAtCairo || new Date().toISOString())}\n- **Delivered:** ${res.json.sent ?? 0} / ${res.json.targeted ?? 0} targeted (pruned ${res.json.pruned ?? 0}, failed ${res.json.failed ?? 0})`
  );
}

async function cmdCancelOne() {
  const id = String(process.env.SCHEDULED_ID || '').trim();
  if (!id) return;
  const res = await apiRequest('POST', '/api/push/scheduled/cancel', { id });
  console.log('Cancel response:', res.status, res.text);
  if (!res.ok && res.status !== 409 && res.status !== 404) {
    process.exit(1);
  }
  if (res.ok) {
    appendSummary(`### Notification Canceled\n- **ID:** \`${id}\` was canceled because this workflow run was stopped.`);
  }
}

async function cmdProcessDue() {
  const runId = String(process.env.GITHUB_RUN_ID || Date.now());
  const claimRes = await apiRequest('POST', '/api/push/scheduled/claim', {
    horizonSec: 2700,
    workerId: `gha-cron-${runId}`
  });
  console.log('Claim response:', claimRes.status, claimRes.text);
  if (!claimRes.ok) process.exit(1);

  const items = Array.isArray(claimRes.json.items) ? claimRes.json.items : [];
  if (claimRes.json.expiredCount > 0) {
    console.log(`Marked ${claimRes.json.expiredCount} stale notification(s) as expired.`);
  }
  if (items.length === 0) {
    console.log('No scheduled notifications due within 45 minutes.');
    return;
  }

  const lines = ['### Scheduled Notifications Processed'];
  let hadFailure = false;
  for (const item of items) {
    const targetMs = Number(item.sendAtMs) || Date.now();
    const waitSec = Math.max(0, Math.round((targetMs - Date.now()) / 1000));
    console.log(`Waiting ${formatDelay(waitSec)} for ${item.id} (${item.sendAtCairo}) — ${item.title}`);
    await sleepUntil(targetMs);

    const dRes = await apiRequest('POST', '/api/push/scheduled/dispatch', { id: item.id });
    console.log(`Dispatch ${item.id}:`, dRes.status, dRes.text);
    if (!dRes.ok) {
      hadFailure = true;
      lines.push(`- \`${item.id}\` (**${escMdCell(item.title)}**) — failed (HTTP ${dRes.status})`);
    } else if (dRes.json.skipped) {
      lines.push(`- \`${item.id}\` (**${escMdCell(item.title)}**) — skipped (\`${escMdCell(dRes.json.reason)}\`)`);
    } else {
      lines.push(`- \`${item.id}\` (**${escMdCell(item.title)}**) — sent to **${dRes.json.sent ?? 0}/${dRes.json.targeted ?? 0}** at ${escMdCell(dRes.json.sentAtCairo || '')}`);
    }
  }
  appendSummary(lines.join('\n'));
  if (hadFailure) process.exit(1);
}

async function cmdManage() {
  const action = String(process.env.INPUT_ACTION || 'list').trim();
  const id = String(process.env.INPUT_NOTIFICATION_ID || '').trim();

  if (action === 'cancel') {
    if (!id) throw new Error('notification_id is required when action is "cancel".');
    const cRes = await apiRequest('POST', '/api/push/scheduled/cancel', { id });
    console.log('Cancel response:', cRes.status, cRes.text);
    if (!cRes.ok) process.exit(1);
    appendSummary(`### Canceled Scheduled Notification\n- **ID:** \`${escMdCell(id)}\`\n- **Title:** ${escMdCell(cRes.json.title || '')}\n- **Was Scheduled For:** ${escMdCell(cRes.json.sendAtCairo || '')}`);
  } else if (action === 'cancel_all') {
    const cRes = await apiRequest('POST', '/api/push/scheduled/cancel', { cancelAll: true });
    console.log('Cancel all response:', cRes.status, cRes.text);
    if (!cRes.ok) process.exit(1);
    appendSummary(`### Canceled All Pending Notifications\n- **Canceled count:** ${cRes.json.canceledCount ?? 0}`);
  }

  const lRes = await apiRequest('GET', '/api/push/scheduled?status=pending');
  console.log('Pending list:', lRes.status, lRes.text);
  if (!lRes.ok) process.exit(1);
  appendSummary(
    `### Pending Scheduled Notifications (${lRes.json.count ?? 0})\n_Current Egypt time: ${escMdCell(lRes.json.nowCairo || '')}_\n\n${renderPendingTable(lRes.json.items)}`
  );
}

const cmd = process.argv[2];
try {
  if (cmd === 'send-or-schedule') await cmdSendOrSchedule();
  else if (cmd === 'wait-and-dispatch') await cmdWaitAndDispatch();
  else if (cmd === 'cancel-one') await cmdCancelOne();
  else if (cmd === 'process-due') await cmdProcessDue();
  else if (cmd === 'manage') await cmdManage();
  else throw new Error(`Unknown command: ${cmd}`);
} catch (err) {
  console.error('Error:', err && err.message ? err.message : err);
  process.exit(1);
}
