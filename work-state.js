(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PSWorkState = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  const MINUTE = 60000;
  const valid = value => typeof value === 'number' && Number.isInteger(value) && value >= -10 && value <= 10;
  function dayKey(at) { const d = new Date(at); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); }
  function dayStart(at) { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
  function nextDay(at) { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); }
  const classify = value => !valid(value) ? 'unknown' : value < 0 ? 'bad' : value > 0 ? 'good' : 'neutral';
  // Timer emphasis keeps its own thresholds; statistical categories use the sign.
  const timerClassify = value => !valid(value) ? 'unknown' : value < -5 ? 'bad' : value > 5 ? 'good' : 'neutral';
  const label = value => ({ bad: '坏状态', neutral: '一般', good: '好状态', unknown: '未记录' })[classify(value)];
  const signed = value => valid(value) ? (value > 0 ? '+' : '') + value : '—';
  function records(state) {
    return (state?.summaries || []).filter(s => valid(s?.workState?.value) && Number.isFinite(s.createdAt))
      .slice().sort((a, b) => a.createdAt - b.createdAt);
  }
  function current(state, at = Date.now()) {
    const events = records(state).filter(s => s.createdAt <= at && dayKey(s.createdAt) === dayKey(at));
    return events.length ? events[events.length - 1].workState.value : null;
  }
  function record(state, value, at = Date.now(), source = 'summary') {
    if (!valid(value)) throw new Error('工作状态需要是 −10 到 10 的整数');
    if (current(state, at) === value) return null;
    const id = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : at.toString(36) + '-' + Math.random().toString(36).slice(2);
    const entry = { id: 'sum-work-state-' + id, title: '工作状态', createdAt: at, updatedAt: at,
      note: `工作状态：${signed(value)}（${label(value)}）`, tags: ['工作状态'], images: [],
      workState: { value, source, version: 1 } };
    if (!Array.isArray(state.summaries)) state.summaries = [];
    state.summaries.push(entry);
    if (!Array.isArray(state.summaryTags)) state.summaryTags = [];
    if (!state.summaryTags.some(t => (typeof t === 'string' ? t : t?.name) === '工作状态')) {
      state.summaryTags.push({ name: '工作状态', pinned: false, color: '', order: Math.max(0, ...state.summaryTags.map(t => +t?.order || 0)) + 100 });
    }
    return entry;
  }
  // Separate from the existing work-hour counter, whose pomodoro breaks are
  // intentionally included. These spans contain only actual focused activity.
  function track(session, at = Date.now(), closing = false) {
    if (!session) return;
    let tracking = session.workStateFocus;
    if (!tracking || tracking.version !== 1) tracking = session.workStateFocus = { version: 1, since: at, spans: [], openAt: null };
    const running = !closing && session.pausedAt == null && (session.mode !== 'pomodoro' || (session.pomodoroPhase || 'focus') === 'focus');
    const gap = Number.isFinite(session.lastTickAt) && at - session.lastTickAt > MINUTE;
    if (tracking.openAt != null && (!running || gap)) {
      const end = Math.max(tracking.openAt, Math.min(at, gap ? session.lastTickAt : at, session.pausedAt ?? at));
      if (end > tracking.openAt) {
        const last = tracking.spans[tracking.spans.length - 1];
        if (last && last.end === tracking.openAt) last.end = end;
        else tracking.spans.push({ start: tracking.openAt, end });
      }
      tracking.openAt = null;
    }
    if (running && tracking.openAt == null) tracking.openAt = at;
  }
  function week(at = Date.now(), offset = 0) {
    const d = new Date(dayStart(at)); d.setDate(d.getDate() - (d.getDay() + 6) % 7 + offset * 7);
    const start = d.getTime(); d.setDate(d.getDate() + 7);
    return { start, end: d.getTime() };
  }
  function analyze(state, start, end, now = Date.now()) {
    end = Math.min(end, now);
    const totals = { bad: 0, neutral: 0, good: 0, unknown: 0 }, days = new Map(), changes = [];
    const byDay = new Map();
    for (const entry of records(state)) {
      const key = dayKey(entry.createdAt);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push({ at: entry.createdAt, value: entry.workState.value });
    }
    const segments = [];
    const sessions = [...(state?.sessions || []), ...(state?.currentSession ? [state.currentSession] : [])];
    for (const session of sessions) {
      const tracking = session.workStateFocus;
      if (tracking?.version === 1) {
        const spans = [...(tracking.spans || [])];
        if (tracking.openAt != null && session === state.currentSession && session.pausedAt == null) {
          spans.push({ start: tracking.openAt, end: Math.min(now, (session.lastTickAt || now) + 1000) });
        }
        for (const span of spans) if (Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start) segments.push({ ...span, known: true });
      } else if (session !== state.currentSession && session.duration > 0 && session.duration <= 16 * 3600000) {
        // Old sessions do not have pause/rest boundaries. Preserve their original
        // duration as unrecorded rather than retroactively guessing a state.
        const s = +session.startedAt, e = Math.max(s + 1, +session.endedAt || s + session.duration);
        if (Number.isFinite(s) && Number.isFinite(e)) segments.push({ start: s, end: e, known: false, ratio: Math.min(1, session.duration / (e - s)) });
      }
    }
    segments.sort((a, b) => a.start - b.start || a.end - b.end);
    let coveredTo = -Infinity;
    for (const segment of segments) {
      let s = Math.max(segment.start, coveredTo), e = Math.min(segment.end, now);
      coveredTo = Math.max(coveredTo, e);
      while (s < e) {
        const limit = Math.min(e, nextDay(s)), key = dayKey(s);
        if (limit > start && s < end) {
          if (!days.has(key)) days.set(key, { key, bad: 0, good: 0, neutral: 0, unknown: 0, focus: 0, extreme: null });
          const day = days.get(key), events = byDay.get(key) || [];
          const cuts = [s, ...events.filter(r => r.at > s && r.at < limit).map(r => r.at), limit];
          for (let i = 0; i < cuts.length - 1; i++) {
            const a = cuts[i], b = cuts[i + 1], duration = (b - a) * (segment.ratio || 1);
            const event = segment.known ? events.filter(r => r.at <= a).pop() : null;
            const kind = classify(event?.value), visibleMs = Math.max(0, Math.min(b, end) - Math.max(a, start)) * (segment.ratio || 1);
            if (visibleMs) { day[kind] += visibleMs; totals[kind] += visibleMs; }
            if (kind === 'unknown') day.extreme = null;
            if (kind === 'bad' || kind === 'good') {
              if (day.extreme && day.extreme.kind !== kind && a >= start && a < end) {
                changes.push({ day: key, at: a, from: day.extreme.kind, to: kind, focusMinute: day.focus / MINUTE, intervalMs: day.focus - day.extreme.focus });
              }
              if (!day.extreme || day.extreme.kind !== kind) day.extreme = { kind, focus: day.focus };
            }
            day.focus += duration;
          }
        }
        s = limit;
      }
    }
    const recovery = changes.filter(c => c.from === 'bad' && c.to === 'good');
    const decline = changes.filter(c => c.from === 'good' && c.to === 'bad');
    const average = list => list.length ? list.reduce((sum, c) => sum + c.intervalMs, 0) / list.length : null;
    const bins = new Map();
    for (const change of recovery) { const bucket = Math.floor(change.focusMinute / 15); if (!bins.has(bucket)) bins.set(bucket, []); bins.get(bucket).push(change.focusMinute); }
    const ranked = [...bins].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
    const peak = recovery.length >= 2 && ranked[0]?.[1].length >= 2
      ? { minute: Math.round(ranked[0][1].reduce((a, b) => a + b, 0) / ranked[0][1].length), count: ranked[0][1].length, startMinute: ranked[0][0] * 15, endMinute: ranked[0][0] * 15 + 15 } : null;
    return { totals, total: Object.values(totals).reduce((a, b) => a + b, 0), days: [...days.values()], changes,
      recoveryCount: recovery.length, declineCount: decline.length, recoveryAverage: average(recovery), declineAverage: average(decline), peak,
      records: records(state).filter(s => s.createdAt >= start && s.createdAt < end) };
  }
  return { valid, classify, timerClassify, label, signed, dayKey, dayStart, nextDay, current, record, records, track, week, analyze };
});
