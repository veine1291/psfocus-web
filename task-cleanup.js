// Shared by desktop and mobile. Build a reviewable plan before changing any tasks.
(function(root) {
  'use strict';
  const valid = value => typeof value === 'number' && Number.isFinite(value);
  function dayStart(value) { const d = new Date(value); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function dayEnd(value) { const d = new Date(value); d.setHours(23, 59, 59, 999); return d.getTime(); }
  function deadline(s) {
    const end = valid(s.end) && s.end > s.start ? s.end : s.start;
    return s.allDay ? dayEnd(end) : end;
  }
  function schedulesOf(task) {
    if (task.schedules?.length) return task.schedules;
    if (valid(task.start) || valid(task.dueAt)) return [{ start: task.start ?? task.dueAt, end: task.end, allDay: task.allDay || !valid(task.start), repeat: 'none' }];
    return [];
  }
  function matchesDay(s, d) {
    const anchor = new Date(s.start), dow = d.getDay();
    if (s.repeat === 'daily') return true;
    if (s.repeat === 'weekly') return dow === anchor.getDay();
    if (s.repeat === 'monthly') return d.getDate() === anchor.getDate();
    if (s.repeat === 'workday') return dow > 0 && dow < 6;
    if (s.repeat === 'weekdays') return (s.weekdays || []).map(Number).includes(dow);
    if (s.repeat === 'every-n-days') return Math.round((dayStart(d.getTime()) - dayStart(s.start)) / 86400000) % Math.max(1, Math.min(365, parseInt(s.repeatN, 10) || 2)) === 0;
    return false;
  }
  function expiredOccurrences(task, s, now) {
    const completed = new Set(task.completedOccurrences || []), skipped = new Set(s.skippedOccurrences || []), expired = new Set();
    const duration = Math.max(0, (s.end || s.start) - s.start);
    function inspect(original) {
      if (completed.has(original) || skipped.has(original) || (valid(s.endDate) && original > s.endDate)) return;
      const override = s.occurrenceOverrides?.[original] || {};
      const start = valid(override.start) ? override.start : original;
      const end = valid(override.end) ? override.end : original + duration;
      if (deadline({ start, end, allDay: s.allDay }) < now) expired.add(original);
    }
    const stop = Math.min(now, valid(s.endDate) ? s.endDate : now);
    for (const d = new Date(s.start); d.getTime() <= stop; d.setDate(d.getDate() + 1)) {
      if (matchesDay(s, d)) inspect(d.getTime());
    }
    // A future occurrence may have been moved into the past (and vice versa).
    for (const key of Object.keys(s.occurrenceOverrides || {})) if (Number.isFinite(Number(key))) inspect(Number(key));
    return [...expired];
  }
  function plan(tasks, ids, now = Date.now()) {
    const scope = new Set(ids), byParent = new Map();
    for (const t of tasks) { if (!byParent.has(t.parentTaskId)) byParent.set(t.parentTaskId, []); byParent.get(t.parentTaskId).push(t.id); }
    for (const id of scope) for (const child of byParent.get(id) || []) scope.add(child);
    const remove = [], updates = [];
    let count = 0;
    for (const task of tasks) {
      if (!scope.has(task.id) || task.done || task.archived) continue;
      const schedules = schedulesOf(task), kept = [];
      let changed = false;
      for (const s of schedules) {
        if (!s || !valid(s.start)) { kept.push(s); continue; }
        if (s.repeat && s.repeat !== 'none') {
          const expired = expiredOccurrences(task, s, now);
          kept.push(expired.length ? { ...s, skippedOccurrences: [...new Set([...(s.skippedOccurrences || []), ...expired])].sort((a,b) => a-b) } : s);
          count += expired.length; changed ||= expired.length > 0;
        } else if (deadline(s) < now) { changed = true; count++; }
        else kept.push(s);
      }
      if (!changed) continue;
      if (!kept.length) remove.push(task.id);
      else updates.push({ id: task.id, schedules: kept });
    }
    return { remove, updates, count, now, ids: [...scope] };
  }
  function apply(tasks, reviewed) {
    // Recheck the reviewed records: a completed/rescheduled task must survive confirmation.
    const next = plan(tasks, reviewed.ids, reviewed.now), removed = new Set(next.remove), byId = new Map(tasks.map(t => [t.id, t]));
    for (const change of next.updates) {
      const task = byId.get(change.id), first = change.schedules[0];
      task.schedules = change.schedules;
      task.start = first?.start ?? null; task.end = first?.end ?? null; task.allDay = !!first?.allDay;
      task.updatedAt = Math.max(Date.now(), (task.updatedAt || 0) + 1);
    }
    // Keep completed/future children; lift them out of a deleted parent instead of cascading.
    for (const task of tasks) if (!removed.has(task.id) && removed.has(task.parentTaskId)) {
      let parent = task.parentTaskId; const seen = new Set();
      while (removed.has(parent) && !seen.has(parent)) { seen.add(parent); parent = byId.get(parent)?.parentTaskId; }
      task.parentTaskId = parent || null; task.updatedAt = Math.max(Date.now(), (task.updatedAt || 0) + 1);
    }
    return { tasks: tasks.filter(t => !removed.has(t.id)), count: next.count, removed: next.remove };
  }
  const api = { plan, apply };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PSFocusTaskCleanup = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
