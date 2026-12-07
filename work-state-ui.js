(function () {
  const model = window.PSWorkState;
  let adapter, editing = false, cancelled = false, weekOffset = 0, pointerHeld = false, refreshPending = false;
  function requestRefresh() {
    refreshPending = true;
    setTimeout(() => { if (!pointerHeld && refreshPending) { refreshPending = false; adapter?.refresh(); sync(); } }, 0);
  }
  const fmt = ms => ms == null ? '—' : ms === 0 ? '0 分钟' : ms < 60000 ? '不足 1 分钟' : ms < 3600000 ? Math.round(ms / 60000) + ' 分钟' : (ms / 3600000).toFixed(1) + ' 小时';
  const face = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 3 4 3 4-3 4-3M8 9h.01M16 9h.01"/></svg>';
  function editor(state, compact = false) {
    const current = model.current(state), value = current ?? 0;
    return `<section class="work-state-editor ${compact ? 'is-compact' : ''}" data-ws-editor>
      <div class="ws-editor-head"><span class="ws-heading">${face}工作状态</span><span class="ws-value" data-ws-value data-state="${model.classify(current)}">${model.signed(current)}<small>${model.label(current)}</small></span></div>
      <input class="work-state-slider" type="range" min="-10" max="10" step="1" value="${value}" aria-label="工作状态" aria-valuetext="${model.signed(current)} ${model.label(current)}">
      <div class="ws-scale"><span>−10<br>特别不好</span><span>0<br>一般</span><span>+10<br>状态最好</span></div>
      <div class="ws-editor-footer"><span data-ws-status role="status">松手自动记录到摘要</span><button type="button" data-ws-record>记录当前值</button></div>
    </section>`;
  }
  function bar(totals, total) {
    return `<div class="ws-bar" role="img" aria-label="${['bad', 'neutral', 'good', 'unknown'].map(k => ({ bad: '坏', good: '好', neutral: '一般', unknown: '未记录' })[k] + ' ' + (total ? (totals[k] / total * 100).toFixed(1) : '0') + '%').join('，')}">${total ? ['bad', 'neutral', 'good', 'unknown'].map(k => `<span data-state="${k}" style="width:${totals[k] / total * 100}%"></span>`).join('') : ''}</div>`;
  }
  function card(state, range) {
    const ownRange = !range, period = range || model.week(Date.now(), weekOffset);
    const result = model.analyze(state, period.start, period.end), date = at => { const d = new Date(at); return (d.getMonth() + 1) + '/' + d.getDate(); };
    const title = `${date(period.start)} — ${date(period.end - 1)}`;
    const peak = result.peak;
    return `<section class="work-state-card" data-ws-card>
      <header class="ws-card-head"><div><h3>工作状态</h3><span>${title} · 按专注时长统计</span></div>${ownRange ? '<div class="ws-week-nav"><button data-ws-week="-1" aria-label="上一周">‹</button><button data-ws-week="0">本周</button><button data-ws-week="1" aria-label="下一周">›</button></div>' : '<span class="ws-fixed-label">固定模块</span>'}</header>
      <div class="ws-card-layout">${editor(state)}<div class="ws-analysis">
        <div class="ws-total">专注时长 <strong>${fmt(result.total)}</strong></div>
        ${bar(result.totals, result.total)}
        <div class="ws-legend">${['bad', 'neutral', 'good', 'unknown'].map(k => `<div><i data-state="${k}"></i><span>${({ bad: '坏状态', neutral: '一般', good: '好状态', unknown: '未记录' })[k]}</span><b>${result.total ? (result.totals[k] / result.total * 100).toFixed(1) : '0'}%</b><small>${fmt(result.totals[k])}</small></div>`).join('')}</div>
      </div></div>
      <div class="ws-insights">
        <div><span>坏 → 好，常见转折点</span><strong>${peak ? '当天专注第 ' + peak.minute + ' 分钟附近' : '样本不足'}</strong><small>${peak ? `集中在第 ${peak.startMinute}–${peak.endMinute} 分钟 · ${peak.count} 次` : `已记录 ${result.recoveryCount} 次转好，需更多同区间记录`}</small></div>
        <div><span>坏 → 好，平均间隔</span><strong>${fmt(result.recoveryAverage)}</strong><small>${result.recoveryCount} 次 · 累计专注时间</small></div>
        <div><span>好 → 坏，平均间隔</span><strong>${fmt(result.declineAverage)}</strong><small>${result.declineCount} 次 · 累计专注时间</small></div>
      </div>
      ${result.days.length ? `<div class="ws-daily">${result.days.slice(-7).map(d => { const total = d.bad + d.neutral + d.good + d.unknown; return `<div class="ws-day"><time>${d.key.slice(5).replace('-', '/')}</time>${bar(d, total)}<span>${fmt(total)}</span></div>`; }).join('')}</div>` : '<p class="ws-empty">开始专注并记录状态后，这里会生成时长占比和切换统计。</p>'}
      <details class="ws-method"><summary>统计口径与状态记录（${result.records.length} 条）</summary>
        <p>低于 −5 为坏状态，高于 5 为好状态，中间为一般。状态从记录时刻起在当日生效，跨天需重新记录。新专注记录排除暂停、休眠与番茄休息；旧记录按原时长列为未记录。一般状态可连接前后的好坏切换，未记录时段和跨天不推测切换。常见转折点按 15 分钟分组；相同次数时展示较早区间。</p>
        <div class="ws-history">${result.records.slice(-30).reverse().map(r => `<div><time>${date(r.createdAt)} ${new Date(r.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time><b data-state="${model.classify(r.workState.value)}">${model.signed(r.workState.value)} · ${model.label(r.workState.value)}</b></div>`).join('') || '暂无状态记录'}</div>
      </details>
    </section>`;
  }
  function updateEditor(root, value, message) {
    root.querySelectorAll('[data-ws-value]').forEach(el => { el.dataset.state = model.classify(value); el.innerHTML = model.signed(value) + '<small>' + model.label(value) + '</small>'; });
    root.querySelectorAll('.work-state-slider').forEach(el => { el.setAttribute('aria-valuetext', model.signed(value) + ' ' + model.label(value)); });
    if (message) root.querySelectorAll('[data-ws-status]').forEach(el => { el.textContent = message; });
  }
  function sync() {
    if (!adapter || !adapter.getState()) return;
    const value = model.current(adapter.getState());
    if (!editing) document.querySelectorAll('[data-ws-editor]').forEach(el => { const slider = el.querySelector('.work-state-slider'); if (slider) slider.value = value ?? 0; updateEditor(el, value); });
    document.querySelectorAll('[data-work-state-toggle]').forEach(el => { el.dataset.state = model.classify(value); el.title = '记录工作状态 · ' + model.signed(value) + ' ' + model.label(value); });
    document.querySelectorAll('[data-work-state-toggle]').forEach(el => el.setAttribute('aria-expanded', String(!!document.getElementById('work-state-popover'))));
    if (!editing) adapter.preview?.(value);
  }
  function close() {
    document.getElementById('work-state-popover')?.remove();
    document.querySelectorAll('[data-work-state-toggle]').forEach(el => el.setAttribute('aria-expanded', 'false'));
    editing = false; sync(); requestRefresh();
  }
  function toggle(button) {
    if (document.getElementById('work-state-popover')) { close(); return; }
    const host = document.createElement('div'); host.id = 'work-state-popover'; host.className = 'work-state-popover';
    host.setAttribute('role', 'dialog'); host.setAttribute('aria-label', '记录工作状态');
    host.innerHTML = '<button class="ws-pop-close" aria-label="关闭工作状态" data-ws-close>×</button>' + editor(adapter.getState(), true);
    document.body.appendChild(host);
    const r = button.getBoundingClientRect();
    host.style.left = Math.max(8, Math.min(r.right - host.offsetWidth, innerWidth - host.offsetWidth - 8)) + 'px';
    host.style.top = Math.max(8, Math.min(r.top - host.offsetHeight - 8, innerHeight - host.offsetHeight - 8)) + 'px';
    button.setAttribute('aria-expanded', 'true'); host.querySelector('.work-state-slider').focus();
  }
  function commit(root) {
    if (cancelled || !adapter?.getState()) return;
    const value = Number(root.querySelector('.work-state-slider')?.value);
    if (!model.valid(value)) return;
    editing = false;
    const entry = model.record(adapter.getState(), value, Date.now(), adapter.source);
    if (entry) adapter.save();
    updateEditor(root, value, '已记录到摘要 · ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
    adapter.preview?.(value); adapter.refresh(); sync();
  }
  document.addEventListener('pointerdown', event => {
    pointerHeld = true;
    if (event.target.matches('.work-state-slider')) { editing = true; cancelled = false; }
    else if (document.getElementById('work-state-popover') && !event.target.closest('#work-state-popover, [data-work-state-toggle]')) close();
  }, true);
  document.addEventListener('input', event => {
    if (!event.target.matches('.work-state-slider')) return;
    editing = true; cancelled = false;
    const value = Number(event.target.value); updateEditor(event.target.closest('[data-ws-editor]'), value); adapter.preview?.(value);
  });
  document.addEventListener('change', event => { if (event.target.matches('.work-state-slider')) commit(event.target.closest('[data-ws-editor]')); });
  document.addEventListener('pointercancel', event => { pointerHeld = false; if (event.target.matches('.work-state-slider')) { cancelled = true; editing = false; sync(); } if (refreshPending) requestRefresh(); });
  document.addEventListener('pointerup', () => { pointerHeld = false; setTimeout(() => { if (editing) { editing = false; sync(); requestRefresh(); } else if (refreshPending) requestRefresh(); }, 0); });
  document.addEventListener('focusout', event => { if (event.target.matches('.work-state-slider')) { editing = false; requestRefresh(); } });
  document.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && (document.getElementById('work-state-popover') || event.target.matches('.work-state-slider'))) {
      cancelled = true; event.preventDefault(); event.stopImmediatePropagation(); close();
    }
  }, true);
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-work-state-toggle], [data-ws-record], [data-ws-close], [data-ws-week]');
    if (!button || !adapter) return;
    event.preventDefault(); event.stopPropagation();
    if (button.hasAttribute('data-work-state-toggle')) toggle(button);
    else if (button.hasAttribute('data-ws-close')) close();
    else if (button.hasAttribute('data-ws-week')) { weekOffset = button.dataset.wsWeek === '0' ? 0 : weekOffset + Number(button.dataset.wsWeek); adapter.refresh(); }
    else { cancelled = false; commit(button.closest('[data-ws-editor]')); }
  }, true);
  window.PSWorkStateUI = { configure: config => { adapter = config; }, editor, card, sync, close, face, isEditing: () => editing || !!document.activeElement?.matches('.work-state-slider') };
})();
