// --- WhatsApp message templates --------------------------------------------

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const STATUS_LABEL = { pending: 'Pending', 'in-progress': 'In progress', completed: 'Completed' };

// The app computes Monday in local time (UTC+2) and then serializes it with
// toISOString(), so most stored weekStart values are the Sunday *before* the
// real Monday. Normalize either form to the real Monday (YYYY-MM-DD).
function normalizeWeekStart(weekStart) {
  const date = new Date(`${weekStart}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return weekStart;
  if (date.getUTCDay() === 0) date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function taskDateLabel(task) {
  const date = new Date(`${normalizeWeekStart(task.weekStart)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + task.day);
  const dayName = DAY_NAMES[task.day] || '';
  const dateLabel = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${dayName}, ${dateLabel}`;
}

function assignedMessage(member, task) {
  const lines = [
    `Hi ${member.name}, you've been assigned a new activity on the Weekly Planner:`,
    '',
    `"${task.title}"`,
    `${taskDateLabel(task)}${task.time ? ' at ' + task.time : ''}`,
  ];
  if (task.notes) lines.push('', task.notes);
  lines.push('', '— Frame & Frqnc');
  return lines.join('\n');
}

function statusChangedMessage(member, task) {
  return `Hi ${member.name}, your activity "${task.title}" (${taskDateLabel(task)}) is now marked *${STATUS_LABEL[task.status]}*.`;
}

function reminderMessage(member, task) {
  return `Reminder from Frame & Frqnc: "${task.title}" is scheduled for ${taskDateLabel(task)}${task.time ? ' at ' + task.time : ''}. Status: ${STATUS_LABEL[task.status]}.`;
}

function sortTasks(tasks) {
  return [...tasks].sort((a, b) => a.day - b.day || (a.time || '99:99').localeCompare(b.time || '99:99'));
}

function digestLine(t, { weekly, members = [] }) {
  const owner = members.find((m) => m.id === t.assigneeId);
  return `• ${weekly ? taskDateLabel(t) + ' — ' : ''}${t.time ? t.time + ' ' : ''}${t.title}${owner ? ' (' + owner.name + ')' : ''} [${STATUS_LABEL[t.status]}]`;
}

// tasks: assigned to this member. teamTasks: everything else on the board for
// the same period (other members' and unassigned activities).
function digestMessage(member, tasks, { weekly = false, teamTasks = [], members = [] } = {}) {
  const period = weekly ? 'this week' : 'today';
  if (!tasks.length && !teamTasks.length) {
    return weekly
      ? `Hi ${member.name}, there are no activities on the planner this week. — Frame & Frqnc`
      : `Good morning ${member.name}! There are no activities on the planner today. — Frame & Frqnc`;
  }
  const lines = [weekly ? `Hi ${member.name}, here's the week on the Weekly Planner:` : `Good morning ${member.name}! Here's today on the Weekly Planner:`, ''];
  if (tasks.length) {
    lines.push(`Assigned to you ${period}:`, ...sortTasks(tasks).map((t) => digestLine(t, { weekly })));
  } else {
    lines.push(`Nothing is assigned to you ${period}.`);
  }
  if (teamTasks.length) {
    lines.push('', `Also on the team's plan ${period}:`, ...sortTasks(teamTasks).map((t) => digestLine(t, { weekly, members })));
  }
  lines.push('', '— Frame & Frqnc');
  return lines.join('\n');
}

// --- browser push (title + short body, vs. the longer WhatsApp text above) --

function pushAssigned(task) {
  return {
    title: 'New activity assigned',
    body: `${task.title} — ${taskDateLabel(task)}${task.time ? ' at ' + task.time : ''}`,
    tag: `task-${task.id}`,
  };
}

function pushStatusChanged(task) {
  return {
    title: `Marked ${STATUS_LABEL[task.status]}`,
    body: `${task.title} — ${taskDateLabel(task)}`,
    tag: `task-${task.id}`,
  };
}

function pushReminder(task) {
  return {
    title: 'Reminder',
    body: `${task.title} — ${taskDateLabel(task)}${task.time ? ' at ' + task.time : ''}`,
    tag: `task-${task.id}`,
  };
}

function pushDigest(tasks, { weekly = false, teamTasks = [] } = {}) {
  const title = weekly ? 'Your week ahead' : "Today's activities";
  const tag = weekly ? 'digest-weekly' : 'digest-daily';
  if (!tasks.length && !teamTasks.length) {
    return { title, body: weekly ? 'Nothing on the planner this week.' : 'Nothing on the planner today.', tag };
  }
  const fmt = (t) => `${weekly ? taskDateLabel(t) + ' ' : ''}${t.time ? t.time + ' ' : ''}${t.title}`;
  const parts = [];
  if (tasks.length) parts.push(...sortTasks(tasks).map(fmt));
  else parts.push(`Nothing assigned to you ${weekly ? 'this week' : 'today'}.`);
  if (teamTasks.length) parts.push(`Team: ${sortTasks(teamTasks).map(fmt).join(', ')}`);
  return { title, body: parts.join('\n'), tag };
}

module.exports = {
  normalizeWeekStart,
  taskDateLabel,
  assignedMessage,
  statusChangedMessage,
  reminderMessage,
  digestMessage,
  pushAssigned,
  pushStatusChanged,
  pushReminder,
  pushDigest,
};
