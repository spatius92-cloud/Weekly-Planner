try {
  require('dotenv').config(); // local dev convenience; no-op in production / when .env is absent
} catch (_) {}

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { readDB, writeDB } = require('./lib/db');
const { sendWhatsApp, hasTwilio } = require('./lib/notify');
const { sendPush, hasVapid, hasFirebase } = require('./lib/push');
const { sendEmail, hasEmail } = require('./lib/email');
const {
  normalizeWeekStart,
  taskDateLabel,
  assignedMessage,
  statusChangedMessage,
  reminderMessage,
  digestMessage,
  pushReminder,
  pushDigest,
} = require('./lib/messages');

const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function id(prefix) {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

const STATUSES = ['pending', 'in-progress', 'completed'];
const COLORS = ['#6C5CE7', '#00B894', '#0984E3', '#E17055', '#FDCB6E', '#E84393', '#00CEC9', '#D63031'];
const PHONE_RE = /^\+[1-9]\d{7,14}$/; // E.164, e.g. +14155552671
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidPhone(phone) {
  return PHONE_RE.test(phone);
}

function normalizePhone(phone) {
  const normalized = String(phone || '').trim().replace(/[\s()-]/g, '');
  return /^\d{8}$/.test(normalized) ? `+267${normalized}` : normalized;
}

function isValidISODate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function taskEmailText(db, task, heading) {
  const assignee = db.members.find((member) => member.id === task.assigneeId);
  const lines = [
    heading,
    '',
    `"${task.title}"`,
    `${taskDateLabel(task)}${task.time ? ' at ' + task.time : ''}`,
    `Assigned to: ${assignee ? assignee.name : 'Unassigned'}`,
    `Status: ${task.status}`,
  ];
  if (task.notes) lines.push('', task.notes);
  return lines.join('\n');
}

// --- browser push helpers ---------------------------------------------------

function memberSubscriptions(db, memberId) {
  return db.pushSubscriptions.filter((s) => s.memberId === memberId);
}

async function pushToMember(db, memberId, payload) {
  const results = await Promise.all(memberSubscriptions(db, memberId).map(async (subscription) => ({
    subscription,
    result: await sendPush(subscription, payload),
  })));
  const expiredIds = new Set(results
    .filter(({ result }) => result.expired)
    .map(({ subscription }) => subscription.token || subscription.endpoint));
  if (expiredIds.size) {
    db.pushSubscriptions = db.pushSubscriptions.filter((subscription) => !expiredIds.has(subscription.token || subscription.endpoint));
    await writeDB(db);
  }
  return [...expiredIds];
}

async function notifyTeam(db, payload, { excludeMemberId = null, emailSubject = payload.title, emailText = payload.body } = {}) {
  const subscriptions = db.pushSubscriptions.filter((subscription) => subscription.memberId !== excludeMemberId);
  const emailMembers = db.members.filter((member) =>
    member.id !== excludeMemberId && member.emailNotifications && EMAIL_RE.test(member.email || '')
  );
  const results = await Promise.all([
    ...subscriptions.map(async (subscription) => ({ subscription, result: await sendPush(subscription, payload) })),
    ...emailMembers.map((member) => sendEmail(member.email, emailSubject, emailText)),
  ]);
  const expiredDevices = results
    .filter((result) => result?.result?.expired)
    .map((result) => result.subscription);
  if (expiredDevices.length) {
    const expiredIds = new Set(expiredDevices.map((device) => device.token || device.endpoint));
    db.pushSubscriptions = db.pushSubscriptions.filter((device) => !expiredIds.has(device.token || device.endpoint));
    await writeDB(db);
  }
}

// --- members ---------------------------------------------------------------

app.get('/api/state', async (req, res) => {
  try {
    const db = await readDB();
    res.json(db);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load planner data.' });
  }
});

app.get('/api/chat', async (req, res) => {
  try {
    const db = await readDB();
    res.json({ messages: db.chatMessages.slice(-100) });
  } catch {
    res.status(500).json({ error: 'Failed to load team chat.' });
  }
});

app.post('/api/chat', async (req, res) => {
  const senderId = typeof req.body.senderId === 'string' ? req.body.senderId : '';
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!senderId) return res.status(400).json({ error: 'Choose a team member before sending.' });
  if (!text) return res.status(400).json({ error: 'Write a message before sending.' });
  if (text.length > 1000) return res.status(400).json({ error: 'Messages must be 1,000 characters or fewer.' });

  const db = await readDB();
  const sender = db.members.find((member) => member.id === senderId);
  if (!sender) return res.status(404).json({ error: 'Team member not found.' });

  const message = {
    id: id('c'),
    senderId: sender.id,
    senderName: sender.name,
    text,
    createdAt: new Date().toISOString(),
  };
  db.chatMessages = [...db.chatMessages, message].slice(-500);
  await writeDB(db);
  await notifyTeam(db, {
    title: 'New team message',
    body: `${sender.name}: ${text.slice(0, 120)}`,
    tag: `chat-${message.id}`,
  }, { excludeMemberId: sender.id, emailSubject: 'New team chat message', emailText: `${sender.name}:\n\n${text}` });
  res.status(201).json(message);
});

app.post('/api/members', async (req, res) => {
  const name = (req.body.name || '').trim();
  const phone = normalizePhone(req.body.phone);
  if (!name) return res.status(400).json({ error: 'Member name is required.' });
  if (phone && !isValidPhone(phone)) {
    return res.status(400).json({ error: 'Use 8 Botswana digits, +267 followed by 8 digits, or another valid international number.' });
  }

  const db = await readDB();
  if (db.members.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ error: 'A member with that name already exists.' });
  }
  const member = {
    id: id('m'),
    name,
    phone,
    email: '',
    emailNotifications: false,
    color: COLORS[db.members.length % COLORS.length],
  };
  db.members.push(member);
  await writeDB(db);
  await notifyTeam(db, { title: 'Team updated', body: `${member.name} joined the planner.`, tag: `member-${member.id}` });
  res.status(201).json(member);
});

// --- push subscriptions ------------------------------------------------

app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || null });
});

app.get('/api/notifications/status', (req, res) => {
  res.json({ webPush: hasVapid, androidPush: hasFirebase, email: hasEmail });
});

// Sends a test push + email to one member so they can confirm their setup.
app.post('/api/notifications/test', async (req, res) => {
  const db = await readDB();
  const member = db.members.find((item) => item.id === req.body?.memberId);
  if (!member) return res.status(404).json({ error: 'Team member not found.' });

  const devices = memberSubscriptions(db, member.id);
  const wantsEmail = member.emailNotifications && EMAIL_RE.test(member.email || '');
  const [pushResults, emailResult] = await Promise.all([
    Promise.all(devices.map((device) => sendPush(device, { title: 'Test notification', body: `Hi ${member.name}, planner alerts are working.`, tag: 'test' }))),
    wantsEmail
      ? sendEmail(member.email, 'Test notification', `Hi ${member.name}, planner email alerts are working.`)
      : Promise.resolve(null),
  ]);
  res.json({
    member: member.name,
    devices: devices.length,
    pushSent: pushResults.filter((result) => result.sent).length,
    email: wantsEmail ? (emailResult.sent ? 'sent' : 'failed') : 'off',
  });
});

app.post('/api/push/subscribe', async (req, res) => {
  const { subscription, token, platform = 'web', memberId } = req.body;
  const isAndroid = platform === 'android';
  if (platform !== 'android' && platform !== 'web') return res.status(400).json({ error: 'platform must be web or android.' });
  if (isAndroid ? (typeof token !== 'string' || token.length < 20 || token.length > 4096) : (!subscription || !subscription.endpoint || !subscription.keys)) {
    return res.status(400).json({ error: isAndroid ? 'A valid Android push token is required.' : 'A valid push subscription is required.' });
  }

  const db = await readDB();
  if (!db.members.some((member) => member.id === memberId)) {
    return res.status(400).json({ error: 'Choose a valid team member before enabling notifications.' });
  }
  const deviceId = isAndroid ? token : subscription.endpoint;
  db.pushSubscriptions = db.pushSubscriptions.filter((item) => (item.token || item.endpoint) !== deviceId);
  db.pushSubscriptions.push(isAndroid
    ? { platform: 'android', token, memberId, createdAt: new Date().toISOString() }
    : { platform: 'web', endpoint: subscription.endpoint, keys: subscription.keys, memberId, createdAt: new Date().toISOString() });
  await writeDB(db);
  res.status(201).json({ subscribed: true });
});

app.post('/api/push/unsubscribe', async (req, res) => {
  const { endpoint, token } = req.body;
  if (!endpoint && !token) return res.status(400).json({ error: 'endpoint or token is required.' });

  const db = await readDB();
  db.pushSubscriptions = db.pushSubscriptions.filter((item) =>
    (!endpoint || item.endpoint !== endpoint) && (!token || item.token !== token)
  );
  await writeDB(db);
  res.json({ subscribed: false });
});

app.patch('/api/members/:id', async (req, res) => {
  const db = await readDB();
  const member = db.members.find((m) => m.id === req.params.id);
  if (!member) return res.status(404).json({ error: 'Member not found.' });

  if (req.body.phone !== undefined) {
    const phone = normalizePhone(req.body.phone);
    if (phone && !isValidPhone(phone)) {
      return res.status(400).json({ error: 'Use 8 Botswana digits, +267 followed by 8 digits, or another valid international number.' });
    }
    member.phone = phone;
  }
  if (req.body.name !== undefined) {
    const name = req.body.name.trim();
    if (!name) return res.status(400).json({ error: 'Member name cannot be empty.' });
    member.name = name;
  }
  if (req.body.email !== undefined) {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    member.email = email;
  }
  if (req.body.emailNotifications !== undefined) {
    if (typeof req.body.emailNotifications !== 'boolean') return res.status(400).json({ error: 'emailNotifications must be true or false.' });
    if (req.body.emailNotifications && !EMAIL_RE.test(member.email || '')) {
      return res.status(400).json({ error: 'Save a valid email address before enabling email alerts.' });
    }
    member.emailNotifications = req.body.emailNotifications;
  }

  await writeDB(db);
  res.json(member);
});

app.delete('/api/members/:id', async (req, res) => {
  const db = await readDB();
  const exists = db.members.some((m) => m.id === req.params.id);
  if (!exists) return res.status(404).json({ error: 'Member not found.' });

  db.members = db.members.filter((m) => m.id !== req.params.id);
  db.pushSubscriptions = db.pushSubscriptions.filter((subscription) => subscription.memberId !== req.params.id);
  // Unassign their tasks rather than deleting them.
  db.tasks = db.tasks.map((t) =>
    t.assigneeId === req.params.id ? { ...t, assigneeId: null } : t
  );
  await writeDB(db);
  await notifyTeam(db, { title: 'Team updated', body: 'A team member was removed from the planner.', tag: `member-${req.params.id}` });
  res.status(204).end();
});

// --- tasks -------------------------------------------------------------

app.post('/api/tasks', async (req, res) => {
  const { title, notes, day, weekStart, assigneeId, status, time } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'Task title is required.' });
  if (typeof day !== 'number' || day < 0 || day > 6) {
    return res.status(400).json({ error: 'day must be 0 (Mon) through 6 (Sun).' });
  }
  if (!isValidISODate(weekStart)) return res.status(400).json({ error: 'weekStart must be a valid ISO date (YYYY-MM-DD).' });

  const db = await readDB();
  const now = new Date().toISOString();
  const task = {
    id: id('t'),
    title: title.trim(),
    notes: (notes || '').trim(),
    time: (time || '').trim(),
    day,
    weekStart,
    assigneeId: assigneeId || null,
    status: STATUSES.includes(status) ? status : 'pending',
    createdAt: now,
    updatedAt: now,
  };
  db.tasks.push(task);
  await writeDB(db);

  if (task.assigneeId) {
    const member = db.members.find((m) => m.id === task.assigneeId);
    if (member) sendWhatsApp(member.phone, assignedMessage(member, task));
  }
  await notifyTeam(db, {
    title: 'New planner activity',
    body: task.title,
    tag: `task-${task.id}`,
  }, { emailSubject: 'New planner activity', emailText: taskEmailText(db, task, 'A new activity was added to the planner.') });

  res.status(201).json(task);
});

app.put('/api/tasks/:id', async (req, res) => {
  const db = await readDB();
  const task = db.tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });

  const previousTask = { ...task };
  const prevAssigneeId = task.assigneeId;
  const prevStatus = task.status;

  const { title, notes, day, weekStart, assigneeId, status, time } = req.body;
  if (title !== undefined) {
    if (!title.trim()) return res.status(400).json({ error: 'Task title cannot be empty.' });
    task.title = title.trim();
  }
  if (notes !== undefined) task.notes = notes.trim();
  if (time !== undefined) task.time = time.trim();
  if (day !== undefined) {
    if (typeof day !== 'number' || day < 0 || day > 6) {
      return res.status(400).json({ error: 'day must be 0 (Mon) through 6 (Sun).' });
    }
    task.day = day;
  }
  if (weekStart !== undefined) {
    if (!isValidISODate(weekStart)) return res.status(400).json({ error: 'weekStart must be a valid ISO date (YYYY-MM-DD).' });
    task.weekStart = weekStart;
  }
  if (assigneeId !== undefined) task.assigneeId = assigneeId;
  if (status !== undefined) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    task.status = status;
  }
  task.updatedAt = new Date().toISOString();

  await writeDB(db);

  // Notify: reassignment takes priority over a same-request status change.
  if (task.assigneeId && task.assigneeId !== prevAssigneeId) {
    const member = db.members.find((m) => m.id === task.assigneeId);
    if (member) sendWhatsApp(member.phone, assignedMessage(member, task));
  } else if (task.status !== prevStatus && task.assigneeId) {
    const member = db.members.find((m) => m.id === task.assigneeId);
    if (member) sendWhatsApp(member.phone, statusChangedMessage(member, task));
  }

  const changed = ['title', 'notes', 'time', 'day', 'weekStart', 'assigneeId', 'status']
    .some((key) => task[key] !== previousTask[key]);
  if (changed) {
    await notifyTeam(db, {
      title: 'Planner activity updated',
      body: task.title,
      tag: `task-${task.id}`,
    }, { emailSubject: 'Planner activity updated', emailText: taskEmailText(db, task, 'An activity was updated.') });
  }

  res.json(task);
});

app.patch('/api/tasks/:id/status', async (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status.' });

  const db = await readDB();
  const task = db.tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });

  const changed = task.status !== status;
  task.status = status;
  task.updatedAt = new Date().toISOString();
  await writeDB(db);

  if (changed && task.assigneeId) {
    const member = db.members.find((m) => m.id === task.assigneeId);
    if (member) sendWhatsApp(member.phone, statusChangedMessage(member, task));
  }
  if (changed) {
    await notifyTeam(db, {
      title: 'Planner status changed',
      body: `${task.title}: ${task.status}`,
      tag: `task-${task.id}`,
    }, { emailSubject: 'Planner status changed', emailText: taskEmailText(db, task, `Status changed to ${task.status}.`) });
  }

  res.json(task);
});

app.post('/api/tasks/:id/notify', async (req, res) => {
  const db = await readDB();
  const task = db.tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });

  const target = String(req.body?.target || 'team').toLowerCase();
  const teamMembers = db.members.filter((member) => member.phone);
  let emailMembers = db.members.filter((member) => member.emailNotifications && EMAIL_RE.test(member.email || ''));
  let membersWithPhones = teamMembers;
  let subscriptions = db.pushSubscriptions;

  if (target === 'assignee' || target === 'member' || target === 'selected') {
    if (!task.assigneeId) {
      return res.status(400).json({ error: 'No assignee is set for this task. Choose Team members instead.' });
    }
    membersWithPhones = teamMembers.filter((member) => member.id === task.assigneeId);
    subscriptions = db.pushSubscriptions.filter((sub) => sub.memberId === task.assigneeId);
    emailMembers = emailMembers.filter((member) => member.id === task.assigneeId);
  } else if (target === 'team' || target === 'all' || target === 'all-members' || target === 'team-members' || target === 'everyone') {
    membersWithPhones = teamMembers;
    subscriptions = db.pushSubscriptions;
  } else {
    return res.status(400).json({ error: 'Unknown notification target. Use team or assignee.' });
  }

  const [whatsappResults, pushResults, emailResults] = await Promise.all([
    Promise.all(membersWithPhones.map((member) => sendWhatsApp(member.phone, reminderMessage(member, task)))),
    Promise.all(subscriptions.map((sub) => sendPush(sub, pushReminder(task)))),
    Promise.all(emailMembers.map((member) => sendEmail(member.email, 'Planner reminder', reminderMessage(member, task)))),
  ]);

  const whatsappSentCount = whatsappResults.filter((result) => result.sent).length;
  const pushSentCount = pushResults.filter((result) => result.sent).length;
  const emailSentCount = emailResults.filter((result) => result.sent).length;
  const deadEndpoints = subscriptions.filter((sub, i) => pushResults[i].expired).map((sub) => sub.token || sub.endpoint);
  if (deadEndpoints.length) {
    db.pushSubscriptions = db.pushSubscriptions.filter((subscription) => !deadEndpoints.includes(subscription.token || subscription.endpoint));
    await writeDB(db);
  }

  if (!whatsappSentCount && !pushSentCount && !emailSentCount) {
    if (!membersWithPhones.length && !subscriptions.length && !emailMembers.length) {
      return res.status(400).json({ error: 'No team member has a notification channel enabled for the selected target.' });
    }
    if (membersWithPhones.length && !hasTwilio && !subscriptions.length && !hasEmail) {
      return res.status(502).json({ error: 'Notification delivery is not configured. Configure push/email delivery or WhatsApp.' });
    }
    return res.status(502).json({ error: 'All notification deliveries failed. Check browser permissions and WhatsApp provider settings.' });
  }
  res.json({ sent: true, whatsapp: whatsappSentCount, push: pushSentCount, email: emailSentCount, recipients: membersWithPhones.length + subscriptions.length + emailMembers.length, target });
});

app.delete('/api/tasks/:id', async (req, res) => {
  const db = await readDB();
  const task = db.tasks.find((item) => item.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found.' });

  db.tasks = db.tasks.filter((t) => t.id !== req.params.id);
  await writeDB(db);
  await notifyTeam(db, {
    title: 'Planner activity removed',
    body: task.title,
    tag: `task-${task.id}`,
  }, { emailSubject: 'Planner activity removed', emailText: taskEmailText(db, task, 'This activity was removed from the planner.') });
  res.status(204).end();
});

// --- scheduled digests -------------------------------------------------
// Triggered by Vercel Cron (see vercel.json). Guarded by CRON_SECRET when set
// — Vercel signs cron requests with `Authorization: Bearer <CRON_SECRET>`.

function isAuthorizedCron(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true; // no secret configured — allow (e.g. manual testing)
  return req.get('authorization') === `Bearer ${secret}`;
}

// "Today" for digests is the team's local date (Botswana, UTC+2), not UTC.
const PLANNER_TIMEZONE = process.env.PLANNER_TIMEZONE || 'Africa/Gaborone';

function localToday() {
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: PLANNER_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
  const date = new Date(`${iso}T00:00:00Z`);
  const dayIndex = (date.getUTCDay() + 6) % 7; // 0 = Mon .. 6 = Sun
  date.setUTCDate(date.getUTCDate() - dayIndex);
  return { mondayISO: date.toISOString().slice(0, 10), dayIndex };
}

async function runDigest(db, weekStart, { weekly, todayIndex }) {
  const results = [];
  const deadEndpoints = [];

  for (const member of db.members) {
    const subs = memberSubscriptions(db, member.id);
    const wantsEmail = member.emailNotifications && EMAIL_RE.test(member.email || '');
    if (!member.phone && !subs.length && !wantsEmail) continue;

    const periodTasks = db.tasks.filter(
      (t) => normalizeWeekStart(t.weekStart) === weekStart && (weekly || t.day === todayIndex)
    );
    const tasks = periodTasks.filter((t) => t.assigneeId === member.id);
    const teamTasks = periodTasks.filter((t) => t.assigneeId !== member.id);
    const options = { weekly, teamTasks, members: db.members };

    if (wantsEmail) {
      const subject = weekly ? 'Your week ahead on the planner' : "Today's planner activities";
      const result = await sendEmail(member.email, subject, digestMessage(member, tasks, options));
      results.push({ member: member.name, channel: 'email', ...result });
    }

    if (member.phone) {
      const result = await sendWhatsApp(member.phone, digestMessage(member, tasks, options));
      results.push({ member: member.name, channel: 'whatsapp', ...result });
    }
    if (subs.length) {
      const dead = await pushToMember(db, member.id, pushDigest(tasks, options));
      deadEndpoints.push(...dead);
      results.push({ member: member.name, channel: 'push', sent: subs.length - dead.length });
    }
  }

  if (deadEndpoints.length) {
    db.pushSubscriptions = db.pushSubscriptions.filter((subscription) => !deadEndpoints.includes(subscription.token || subscription.endpoint));
    await writeDB(db);
  }
  return results;
}

app.get('/api/cron/daily-digest', async (req, res) => {
  if (!isAuthorizedCron(req)) return res.status(401).end();

  const db = await readDB();
  const { mondayISO: weekStart, dayIndex: todayIndex } = localToday();

  const results = await runDigest(db, weekStart, { weekly: false, todayIndex });
  res.json({ sent: results.length, results });
});

app.get('/api/cron/weekly-digest', async (req, res) => {
  if (!isAuthorizedCron(req)) return res.status(401).end();

  const db = await readDB();
  const { mondayISO: weekStart } = localToday();

  const results = await runDigest(db, weekStart, { weekly: true });
  res.json({ sent: results.length, results });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Frame & Frqnc Weekly Planner running at http://localhost:${PORT}`);
  });
}

module.exports = app;
