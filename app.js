/* =========================================================
   PS Focus Mobile — 完整版(任务/日历/统计/设置)
   ========================================================= */

// ===== 持久化日志系统 =====
// 用户反馈「上去就刷新一下然后崩溃 — Script error.」无法定位根因。
// Safari/Chrome 标签崩溃 → 控制台清空,Wi-Fi 调试又没法每次都接;
// 用 localStorage 写一个环形日志,崩溃后下次打开能看到上次崩前的最后 200 条事件 +
// 一并暴露在"加载失败"卡片里(有「复制」+「查看完整日志」按钮),用户能直接发给我看。
const _PSLOG_KEY = 'psfocus.boot.log.v1';
const _PSLOG_MAX = 300;
let _psLogBuf = [];
try {
  const raw = localStorage.getItem(_PSLOG_KEY);
  if (raw) _psLogBuf = JSON.parse(raw) || [];
  if (!Array.isArray(_psLogBuf)) _psLogBuf = [];
} catch (_) { _psLogBuf = []; }
let _psLogFlushTimer = null;
function _psLogFlush() {
  _psLogFlushTimer = null;
  try { localStorage.setItem(_PSLOG_KEY, JSON.stringify(_psLogBuf.slice(-_PSLOG_MAX))); } catch (_) {}
}
function psLog(level, ...args) {
  const t = new Date();
  const ts = `${t.getHours().toString().padStart(2,'0')}:${t.getMinutes().toString().padStart(2,'0')}:${t.getSeconds().toString().padStart(2,'0')}.${t.getMilliseconds().toString().padStart(3,'0')}`;
  let msg = '';
  try {
    msg = args.map(a => {
      if (a === null) return 'null';
      if (a === undefined) return 'undefined';
      if (typeof a === 'string') return a;
      if (a instanceof Error) return (a.stack || a.message || String(a));
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }).join(' ');
  } catch (_) { msg = '[unstringifiable]'; }
  // 限单条长度,防一条巨长 stack 把环形 buf 撑爆 localStorage
  if (msg.length > 800) msg = msg.slice(0, 800) + '…[truncated]';
  _psLogBuf.push(`[${ts}] ${level} ${msg}`);
  if (_psLogBuf.length > _PSLOG_MAX) _psLogBuf.splice(0, _psLogBuf.length - _PSLOG_MAX);
  // 同步 console
  try {
    const fn = level === 'ERR' ? console.error : level === 'WARN' ? console.warn : console.log;
    fn.apply(console, ['[' + level + ']', ...args]);
  } catch (_) {}
  // 节流写 localStorage — 1s 内合并,避免高频写盘拖慢主线程
  if (!_psLogFlushTimer) _psLogFlushTimer = setTimeout(_psLogFlush, 1000);
  // 2026-07-11:不再把日志注入 state —— 那会让每次业务 push 都捎带日志、且日志强推变成
  // 「整份 stale 业务快照旁路」(审计确认的跨端回滚源头)。日志现在走独立 action 'log' 独立文档。
  // ERR 级别 → 立刻强推一次到云端,即便 tab 接下来被 kill 我也能看到崩前痕迹
  if (level === 'ERR') {
    try { _pushMobileLogCloud(true); } catch (_) {}
  }
}

// 推日志到云端 — 走云函数 syncState/push(唯一被授权写 user_states 的管道,
// 直接 db.collection.update 在默认权限下被拒)。
// 日志已被 psLog 实时注入 state._mobileDebugLog,所以这里只负责"现在就推一次"。
// 正常 pushState(用户操作触发)会自动捎带最新日志,不需要单独推;
// 仅在 ERR / showFatal / pagehide 时强推,确保崩前痕迹真的飞到云端。
let _logPushInFlight = false;
let _logPushPending = false;
let _lastForcePushAt = 0;
function _pushMobileLogCloud(force) {
  if (!uid) return;
  if (!force) return;   // 不再做 timer-based 推送,等正常 pushState 捎带
  // ERR 风暴节流:同一秒内多条 ERR 只推一次
  const now = Date.now();
  if (now - _lastForcePushAt < 1000) return;
  _lastForcePushAt = now;
  _doPushLogCloud();
}
async function _doPushLogCloud() {
  if (!uid) return;
  if (_logPushInFlight) { _logPushPending = true; return; }
  _logPushInFlight = true;
  try {
    const meta = {
      build: (typeof _PSFOCUS_BUILD !== 'undefined' ? _PSFOCUS_BUILD : '?'),
      ua: ((navigator && navigator.userAgent) || '').slice(0, 200),
      url: location.href,
      updatedAt: Date.now(),
    };
    const lines = (_psLogBuf || []).slice(-_PSLOG_MAX);
    // 2026-07-11:日志走独立 action 'log' → 独立文档 user_states_logs,与业务 state 完全解耦。
    // 旧方案(注入 state 整份 push + bump ts)= 每次心跳/ERR 把整份可能 stale 的业务快照以更高
    // ts 覆盖云端,不 strip currentSession、绕过一切 merge —— 跨端数据回滚的一大源头(审计确认)。
    if (typeof tcbApp !== 'undefined' && tcbApp.callFunction) {
      const res = await tcbApp.callFunction({
        name: 'syncState',
        data: { action: 'log', docId: uid, lines, meta },
      });
      const r = res && res.result;
      if (!r || r.ok !== true) {
        try { console.warn('[mlog push] cloud-fn returned !ok', r && r.error); } catch (_) {}
      }
    }
  } catch (e) {
    // 写失败别再 psLog,会引发递归。控制台一笔就够
    try { console.warn('[mlog push fail]', e && e.message || e); } catch (_) {}
  } finally {
    _logPushInFlight = false;
    if (_logPushPending) { _logPushPending = false; setTimeout(_doPushLogCloud, 100); }
  }
}
// 进程任何"该坐下来想想"的点(crash 前)立刻把 buf 同步写盘,
// 否则节流 timer 还没跑就崩了,日志丢
function _psLogFlushNow() {
  if (_psLogFlushTimer) { clearTimeout(_psLogFlushTimer); _psLogFlushTimer = null; }
  _psLogFlush();
}
// 早期标记 — 后面 _PSFOCUS_BUILD 还没定义,先写个 marker
psLog('LOG', '=== boot start === ua=' + (navigator && navigator.userAgent ? navigator.userAgent.slice(0, 120) : '?'));
psLog('LOG', 'href=' + location.href, 'persisted=' + (typeof PerformanceNavigationTiming !== 'undefined'));

// 内存观察(Chrome 才有 performance.memory;Safari 没有)
function _psMemSnapshot(tag) {
  try {
    if (performance && performance.memory) {
      const m = performance.memory;
      psLog('MEM', tag, 'used=' + Math.round(m.usedJSHeapSize/1024/1024) + 'MB',
                       'total=' + Math.round(m.totalJSHeapSize/1024/1024) + 'MB',
                       'limit=' + Math.round(m.jsHeapSizeLimit/1024/1024) + 'MB');
    }
  } catch (_) {}
}
_psMemSnapshot('boot');

// ===== 全局错误捕获 =====
function showFatal(msg, opts) {
  // 把崩前最后 30 行日志拼到 msg 后面 — 同一张卡片直接呈现,用户不用再点
  const tail = (_psLogBuf || []).slice(-30).join('\n');
  const ver = (typeof _PSFOCUS_BUILD !== 'undefined') ? _PSFOCUS_BUILD : 'unknown';
  const body = String(msg || '未知错误').slice(0, 1500);
  const composed = `[v${ver}] ${body}\n\n— 最近日志 (${(_psLogBuf||[]).length} 条) —\n${tail}`;
  psLog('ERR', 'showFatal:', body);
  _psLogFlushNow();
  // 立即把日志推一份到云端 — 即便接下来 tab 被 kill,我从桌面端落盘文件也能看到完整崩前痕迹
  try { _pushMobileLogCloud(true); } catch (_) {}
  const box = document.getElementById('fatal-err');
  const m = document.getElementById('fatal-err-msg');
  if (!box || !m) return;
  m.textContent = composed.slice(0, 4000);
  // 注入复制 + 查看完整日志按钮(若 index.html 老版没有,这里补)
  if (!box.querySelector('[data-action="fatal-copy-log"]')) {
    const card = box.querySelector('.fatal-err-card') || box;
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;';
    bar.innerHTML = `
      <button data-action="fatal-copy-log" style="flex:1;min-width:120px;padding:10px;border:1px solid #999;border-radius:6px;background:#fff;color:#333;font-size:14px;">复制全部日志</button>
      <button data-action="fatal-clear-log" style="padding:10px 14px;border:1px solid #999;border-radius:6px;background:#fff;color:#333;font-size:14px;">清空日志</button>
      <button data-action="fatal-reload" style="padding:10px 14px;border:1px solid #4a90e2;border-radius:6px;background:#4a90e2;color:#fff;font-size:14px;">硬刷新</button>
    `;
    card.appendChild(bar);
    bar.querySelector('[data-action="fatal-copy-log"]').onclick = () => {
      const full = '=== PSFocus mobile fatal log ===\n' +
                   `version: ${ver}\n` +
                   `ua: ${navigator.userAgent}\n` +
                   `error: ${body}\n\n` +
                   _psLogBuf.join('\n');
      const ok = (txt) => alert('已复制 ' + txt.length + ' 字到剪贴板,发给我即可');
      const fail = () => {
        // 失败兜底:把日志渲到一个可选的 textarea 里
        const ta = document.createElement('textarea');
        ta.value = full;
        ta.style.cssText = 'width:100%;height:200px;font-size:11px;font-family:monospace;margin-top:8px;';
        card.appendChild(ta); ta.select();
        alert('自动复制不被允许,日志已展开 — 长按全选复制即可');
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(full).then(() => ok(full)).catch(fail);
        } else { fail(); }
      } catch (_) { fail(); }
    };
    bar.querySelector('[data-action="fatal-clear-log"]').onclick = () => {
      _psLogBuf = []; _psLogFlushNow();
      alert('已清空');
    };
    bar.querySelector('[data-action="fatal-reload"]').onclick = () => {
      try { _psLogFlushNow(); } catch (_) {}
      try { location.reload(); } catch (_) {}
    };
  }
  box.classList.remove('hidden');
  const auth = document.getElementById('auth-screen');
  if (auth) auth.classList.add('hidden');
  const app = document.getElementById('app');
  if (app) app.classList.add('hidden');
}
window.addEventListener('error', (e) => {
  // e.message 跨源时为 "Script error.",没 stack 没 filename(CORS 屏蔽)。
  // 这种几乎总是 cloudbase SDK 内部跨源脚本的暂态异常(WS 抖、call 失败、SDK 内部 promise),
  // SDK 自己会重试。不要把它当致命错挡住 UI — 之前会让 Kayu 看到红卡片以为崩了,
  // 实际 app 还在正常跑。只 log 不 fatal。
  const msg = (e && e.message) || 'JS 错误';
  const stack = e && e.error && e.error.stack;
  const filename = (e && e.filename) || '';
  const isOpaqueCrossOrigin = (msg === 'Script error.' && !stack && !filename);
  if (isOpaqueCrossOrigin) {
    psLog('WARN', 'cross-origin Script error swallowed (likely cloudbase SDK transient)');
    return;
  }
  const fileInfo = (filename || e.lineno != null)
    ? ` @ ${filename || '?'}:${e.lineno || '?'}:${e.colno || '?'}`
    : '';
  const detail = stack || (msg + fileInfo);
  psLog('ERR', 'window.error:', detail);
  _psLogFlushNow();
  showFatal(detail);
});
window.addEventListener('unhandledrejection', (e) => {
  const msg = String(e?.reason?.message || e?.reason || '');
  const stack = (e && e.reason && e.reason.stack) || '';
  // 已知暂态错误 — CloudBase SDK 内部 ws 超时会自动重连,iOS Safari 切后台 / 网络抖动会触发
  // 这种全屏报错只会让用户以为"挂了"。日志记一下就好,不要 hijack 整个 app。
  const isTransient =
    /wsclient\.send timedout/i.test(msg) ||
    /Failed to fetch/i.test(msg) ||
    /Network request failed/i.test(msg) ||
    /timeout/i.test(msg) ||
    /WebSocket/i.test(msg) ||
    /AbortError/i.test(msg) ||
    /callFunction/i.test(msg) ||
    /cloudbase|tcb/i.test(msg) ||
    /Load failed/i.test(msg) ||
    msg === '';   // 空消息 = 跨源屏蔽,跟 "Script error." 同理
  if (isTransient) {
    psLog('WARN', 'transient rejection swallowed:', msg);
    e.preventDefault && e.preventDefault();
    return;
  }
  psLog('ERR', 'unhandledrejection:', stack || msg);
  _psLogFlushNow();
  showFatal('未处理的 Promise:' + (stack || msg));
});
// 页面隐藏/卸载前把日志强写一次 — iOS Safari 经常在切到后台时被冷冻,日志可能丢
// 同时强推一份到云端,即便后续被 kill 我也能从云端 + 桌面端落盘文件看到崩前的日志
window.addEventListener('pagehide', () => {
  _psLogFlushNow();
  try { _pushMobileLogCloud(true); } catch (_) {}
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    _psLogFlushNow();
    try { _pushMobileLogCloud(true); } catch (_) {}
  }
});

// ===== TCB 初始化 =====
// SDK 不再是首屏的硬前置(2026-08-20)。原来 index.html 里是一个同步 <script>,
// 824KB 的 cloudbase.full.js 下完 + 解析完,app.js 才开始跑 —— 而本地快照渲染
// 根本不需要它。现在改成:app.js 先跑、先用快照把画面画出来,SDK 在后台加载,
// 加载完再 init + setupAuth。顺带两个好处:
//   · 离线 / CDN 被挡时不再是白屏 throw,而是照常显示本地数据(只是不能同步)
//   · SDK 放自己域名(web/cloudbase.full.js)→ 进 Service Worker 缓存 → 真离线可用,
//     也不再受 CDN 的 `latest` 路径随时换版本影响;本地拿不到才回落 CDN
const ENV_ID = 'psfocus-1921-d1g0x0og7e99d5502';
const REGION = 'ap-shanghai';
const COLLECTION = 'user_states';
const _SDK_LOCAL = 'cloudbase.full.js?v=20261116-focus-cleanup';
const _SDK_CDN = 'https://static.cloudbase.net/cloudbase-js-sdk/latest/cloudbase.full.js';
let tcbApp, auth, db;

function _loadScript(url) {
  return new Promise((res, rej) => {
    const el = document.createElement('script');
    el.src = url;
    el.async = true;
    el.onload = () => (window.cloudbase ? res() : rej(new Error('loaded but no cloudbase: ' + url)));
    el.onerror = () => rej(new Error('load fail: ' + url));
    document.head.appendChild(el);
  });
}
async function _ensureCloudSdk() {
  if (window.cloudbase) return;
  try {
    await _loadScript(_SDK_LOCAL);
  } catch (e1) {
    psLog('WARN', 'sdk local fail, fallback cdn', (e1 && e1.message) || e1);
    await _loadScript(_SDK_CDN);
  }
}
// 拉 SDK → init → 交给 setupAuth 走登录/同步。失败时:已有快照画面就只降级成
// 「离线,不能同步」;连快照都没有(首次使用)才是真的没法用,显示 fatal。
async function _initCloud() {
  const t0 = Date.now();
  try {
    await _ensureCloudSdk();
    psLog('LOG', 'cloudbase SDK ready in ' + (Date.now() - t0) + 'ms, init env');
    tcbApp = cloudbase.init({ env: ENV_ID, region: REGION });
    auth = tcbApp.auth({ persistence: 'local' });
    db = tcbApp.database();
    psLog('LOG', 'tcbApp/auth/db ready');
  } catch (e) {
    psLog('ERR', 'cloudbase init/load failed', (e && e.message) || e);
    _psLogFlushNow();
    if (_bootedFromSnapshot) {
      setSync('error', '离线 — 显示本地缓存,暂不能同步');
      return;
    }
    showFatal('CloudBase 没加载到。检查网络,或浏览器是否拦了 static.cloudbase.net。\n' + ((e && e.message) || e));
    return;
  }
  setupAuth();
}

// ===== 全局状态 =====
let state = null;
let uid = null;
let watcher = null;
let pushTimer = null;
let lastPushAt = 0;
let applyingRemote = false;

const LS_KEY = 'psfocus.mobile.v2';
let ui = loadUI();

// ===== Helpers =====
const $ = (id) => document.getElementById(id);
const elView = () => $('view');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// 自定义 SVG 图标 — 与桌面端 _findIconInLibrary / _renderCustomIconHtml 等价(只读侧)
// project.icon / folder.icon 字段格式为 'lib:<id>',对应 state.settings.iconLib[i]
function findIconInLibrary(ref) {
  if (typeof ref !== 'string' || !ref.startsWith('lib:')) return null;
  const id = ref.slice(4);
  return (state && state.settings && Array.isArray(state.settings.iconLib))
    ? (state.settings.iconLib.find(x => x.id === id) || null)
    : null;
}
function renderCustomIconHtml(ref, extraClass, tintColor) {
  const it = findIconInLibrary(ref);
  if (!it) return null;
  const style = tintColor ? ` style="color:${esc(tintColor)}"` : '';
  return `<span class="nav-icon-svg ${extraClass || ''}"${style}>${it.content}</span>`;
}
function uniq(arr) { return Array.from(new Set(arr)); }
function showToast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function genId(prefix) { return prefix + '-' + Math.random().toString(36).slice(2, 10); }

// ===== 时间工具 =====
function startOfDay(d) { const x = new Date(d); x.setHours(0,0,0,0); return x; }
function endOfDay(d)   { const x = new Date(d); x.setHours(23,59,59,999); return x; }
function startOfMonth(d){ return new Date(d.getFullYear(), d.getMonth(), 1); }
function startOfWeek(d) {
  // 周一为周首日
  const x = startOfDay(d); const dow = (x.getDay() + 6) % 7;
  x.setDate(x.getDate() - dow); return x;
}
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function addMonths(d, n) { const x = new Date(d); x.setMonth(x.getMonth() + n); return x; }
function pad(n) { return String(n).padStart(2, '0'); }
function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return '今天';
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return '明天';
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth()+1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${pad(d.getMonth()+1)}/${pad(d.getDate())}`;
}
function fmtTime(ts) { if (!ts) return ''; const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function fmtTaskTime(t) {
  if (!t) return '';
  // 重复任务 — 显示"下一个未完成 occurrence"的时间(对齐桌面 renderTodoItem 的 dispStart 替换)
  if (typeof _isRecurringTask === 'function' && _isRecurringTask(t)) {
    const pending = (typeof _nextPendingOccurrence === 'function') ? _nextPendingOccurrence(t) : null;
    if (pending != null) {
      const recur = (t.schedules || []).find(s => s && s.repeat && s.repeat !== 'none');
      const dur = (recur && recur.end && recur.start) ? (recur.end - recur.start) : 0;
      const allDay = !!(recur && recur.allDay);
      const a = fmtDate(pending);
      if (allDay) return a;
      if (dur > 0) return `${a} ${fmtTime(pending)}-${fmtTime(pending + dur)}`;
      return `${a} ${fmtTime(pending)}`;
    }
  }
  const start = t.start, end = t.end;
  if (start) {
    const a = fmtDate(start);
    const b = end ? `${fmtTime(start)}-${fmtTime(end)}` : fmtTime(start);
    return t.allDay ? a : `${a} ${b}`;
  }
  if (t.dueAt) return fmtDate(t.dueAt);
  return '';
}
// 时间状态:overdue / today / future / ''(已完成或无时间)
function timeStateClass(t) {
  if (!t || t.done) return '';
  // 每日重复的任务/事件天天都有,标过期只会常年飘红 — 不显示时间状态(Kayu 2026-07-24)
  if ((t.schedules || []).some(s => s && s.repeat === 'daily')) return '';
  let ts;
  // 重复任务用 nextPendingOccurrence(显示下一个未完成的)
  if (typeof _isRecurringTask === 'function' && _isRecurringTask(t)) {
    ts = (typeof _nextPendingOccurrence === 'function') ? _nextPendingOccurrence(t) : null;
  } else {
    ts = t.dueAt || t.start;
  }
  if (!ts) return '';
  const today0 = startOfDay(new Date()).getTime();
  const today1 = today0 + 86400000;
  if (ts < today0) return 'overdue';
  if (ts < today1) return 'today';
  return 'future';
}
function tsToDateInput(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
}
function tsToTimeInput(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function combineDateAndTime(dateStr, timeStr) {
  if (!dateStr) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  let h = 9, mi = 0;
  if (timeStr) { const [hh, mm] = timeStr.split(':').map(Number); h = hh; mi = mm; }
  return new Date(y, m-1, d, h, mi, 0, 0).getTime();
}

// ===== UI 状态 =====
function loadUI() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (_) {}
  return {
    tab: saved.tab || 'tasks',
    selectedKind: saved.selectedKind || 'smart',
    selectedId: saved.selectedId || 'all',
    settingsPage: null,
    calMode: saved.calMode || 'month',
    // 日历游标不从 localStorage 恢复 —— 冷启动进日历必须落在今天,而不是上次翻到的某天
    // (切 tab 进日历时 renderTabBar 里也会重置一次;Kayu 2026-07-26)
    calCursor: Date.now(),
    calSelectedDay: startOfDay(new Date()).getTime(),
    collapsedFolders: new Set(saved.collapsedFolders || []),
    collapsedSections: new Set(saved.collapsedSections || []),
    calSideOpen: !!saved.calSideOpen,
    calSideExpanded: new Set(saved.calSideExpanded || []),
    // 新建任务的清单记忆:非清单上下文(日历滑动新建等)默认沿用上次选的(Kayu 2026-07-24)
    lastCreateProjectId: saved.lastCreateProjectId || null,
    // 任务列表里展开了子任务区的任务 id(默认折叠,Kayu 2026-07-25)
    expandedSubtasks: new Set(saved.expandedSubtasks || []),
    // 非项目列表的「隐藏已完成」开关(项目清单有各自的 p.hideCompleted)
    hideCompletedSmart: !!saved.hideCompletedSmart,
    // 「已完成」分区展开态(默认折叠,Kayu 2026-07-26)
    expandedDoneSections: new Set(saved.expandedDoneSections || []),
  };
}
function saveUI() {
  const data = {
    tab: ui.tab,
    selectedKind: ui.selectedKind, selectedId: ui.selectedId,
    calMode: ui.calMode, calCursor: ui.calCursor, calSelectedDay: ui.calSelectedDay,
    collapsedFolders: Array.from(ui.collapsedFolders),
    collapsedSections: Array.from(ui.collapsedSections),
    calSideOpen: !!ui.calSideOpen,
    calSideExpanded: Array.from(ui.calSideExpanded || []),
    lastCreateProjectId: ui.lastCreateProjectId || null,
    expandedSubtasks: Array.from(ui.expandedSubtasks || []),
    hideCompletedSmart: !!ui.hideCompletedSmart,
    expandedDoneSections: Array.from(ui.expandedDoneSections || []),
  };
  try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (_) {}
}

// ===== 主题 =====
function getThemeMode() {
  return (state && state.settings && state.settings.theme) || 'auto';
}
function applyTheme() {
  const mode = getThemeMode();
  const dark = mode === 'dark' || (mode === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
}
function applyAccent(hex) {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return;
  document.documentElement.style.setProperty('--accent', hex);
  const r = parseInt(hex.slice(1,3),16), g = parseInt(hex.slice(3,5),16), b = parseInt(hex.slice(5,7),16);
  document.documentElement.style.setProperty('--accent-soft', `rgba(${r},${g},${b},0.10)`);
  document.documentElement.style.setProperty('--accent-glow', `rgba(${r},${g},${b},0.22)`);
  const dr = (r*0.55)|0, dg = (g*0.55)|0, db = (b*0.55)|0;
  const dark = `#${dr.toString(16).padStart(2,'0')}${dg.toString(16).padStart(2,'0')}${db.toString(16).padStart(2,'0')}`;
  document.documentElement.style.setProperty('--accent-text', dark);
}
function applyContrast(hex) {
  const root = document.documentElement.style;
  if (hex && /^#[0-9a-f]{6}$/i.test(hex)) root.setProperty('--accent-contrast', hex);
  else root.removeProperty('--accent-contrast');
}
function applyBgPage(hex) {
  const root = document.documentElement.style;
  if (hex && /^#[0-9a-f]{6}$/i.test(hex)) root.setProperty('--bg-page', hex);
  else root.removeProperty('--bg-page');
}
function applyAllAppearance() {
  applyTheme();
  if (state && state.settings) {
    if (state.settings.accentColor) applyAccent(state.settings.accentColor);
    applyContrast(state.settings.contrastColor);
    applyBgPage(state.settings.bgPage);
  }
  applySkin();
}
// 毛玻璃皮肤(跟桌面共用同一份 state.settings.uiSkin / glassBg)
function applySkin() {
  // 默认皮肤改成毛玻璃 —— 与 Kayu 在用的配置一致(2026-07-26)
  const s = (state && state.settings && state.settings.uiSkin) || 'glass';
  document.body.classList.toggle('skin-glass', s === 'glass');
  const body = document.body;
  body.style.removeProperty('background');
  body.style.removeProperty('background-color');
  body.style.removeProperty('background-image');
  body.style.removeProperty('background-size');
  body.style.removeProperty('background-position');
  body.style.removeProperty('background-repeat');
  body.style.removeProperty('background-attachment');
  if (s !== 'glass') return;
  const g = (state.settings && state.settings.glassBg) || {};
  if (g.type === 'solid' && g.solidColor) {
    body.style.background = g.solidColor;
  } else if (g.type === 'gradient' && g.gradient) {
    const a = g.gradient.angle != null ? +g.gradient.angle : 135;
    const from = g.gradient.from || '#e6e6e6';
    const to   = g.gradient.to   || '#edecf3';
    body.style.background = `linear-gradient(${a}deg, ${from}, ${to})`;
  } else if (!g.type) {
    // 没配过玻璃背景 → 用默认渐变(同 Kayu 在用的浅灰紫)
    body.style.background = 'linear-gradient(135deg, #e6e6e6, #edecf3)';
  } else if (g.type === 'image' && g.imageDataUrl) {
    body.style.background = `url("${g.imageDataUrl}") center/cover no-repeat fixed`;
  }
  const blur = (g.blur != null) ? +g.blur : 24;
  document.documentElement.style.setProperty('--glass-blur-px', blur + 'px');
}
async function _downscaleImageToDataUrl(file, maxDim, quality) {
  maxDim = maxDim || 1600; quality = quality || 0.85;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = (e) => rej(e);
      i.src = url;
    });
    let w = img.naturalWidth, h = img.naturalHeight;
    if (w > maxDim || h > maxDim) {
      const r = Math.min(maxDim / w, maxDim / h);
      w = Math.round(w * r); h = Math.round(h * r);
    }
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    return c.toDataURL('image/jpeg', quality);
  } finally {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }
}
// 系统配色变化时,如果是 auto 模式,跟随刷新
try {
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (getThemeMode() === 'auto') applyTheme();
  });
} catch (_) {}

// ===== 鉴权 =====
const CREDS_KEY = 'psfocus.auth.creds';
function _saveCreds(username, password) {
  try { localStorage.setItem(CREDS_KEY, btoa(unescape(encodeURIComponent(JSON.stringify({ u: username, p: password }))))); } catch (_) {}
}
function _loadCreds() {
  try {
    const raw = localStorage.getItem(CREDS_KEY);
    if (!raw) return null;
    const o = JSON.parse(decodeURIComponent(escape(atob(raw))));
    return (o && o.u && o.p) ? o : null;
  } catch (_) { return null; }
}
function _clearCreds() { try { localStorage.removeItem(CREDS_KEY); } catch (_) {} }

// 节流:同一时刻只能有一次 auto-relogin 在飞;失败后短退避内不再触发;成功后 reset。
// 不再用永久 flag(老代码 bug:首次重登后再次掉线就不再重试,用户被甩到登录页要手动输密码)。
let _autoReloginInFlight = false;
let _autoReloginCooldownUntil = 0;
// 启动遮罩(index.html 的 #boot-cover)— 盖住自动重登空窗
let _bootCoverFallbackTimer = null;
function _hideBootCover() {
  clearTimeout(_bootCoverFallbackTimer);
  const c = $('boot-cover');
  if (c) c.classList.add('hidden');
}
function _showAuthScreen() {
  _hideBootCover();
  $('auth-screen').classList.remove('hidden');
}
function _scheduleAutoRelogin() {
  if (_autoReloginInFlight) return;
  if (Date.now() < _autoReloginCooldownUntil) return;
  _autoReloginInFlight = true;
  setTimeout(async () => {
    if (uid) { _autoReloginInFlight = false; return; }   // 期间已经登上了
    const creds = _loadCreds();
    if (!creds) { _autoReloginInFlight = false; _showAuthScreen(); return; }
    const msg = $('auth-msg');
    if (msg) msg.textContent = '自动重新登录…';
    try {
      await auth.signIn({ username: creds.u, password: creds.p });
      // onLoginStateChanged 会接管(隐藏 auth-screen + bindCloud)
      _autoReloginCooldownUntil = 0;   // 成功 → 不再退避
    } catch (e) {
      // 凭证错(USER_PASSWORD_INVALID / USER_NOT_FOUND)→ 清掉,不再重试
      const code = (e && (e.code || '')) + ''; const m = (e && (e.message || '')) + '';
      if (/USER_PASSWORD_INVALID|USER_NOT_FOUND|password.*incorrect|wrong.*password|user.*not.*exist/i.test(code + m)) {
        _clearCreds();
        _showAuthScreen();
        if (msg) msg.textContent = '凭证失效,请重新登录';
      } else {
        // 网络/服务暂时不可达 → 30s 后允许再试
        _autoReloginCooldownUntil = Date.now() + 30000;
        _showAuthScreen();
        if (msg) msg.textContent = '自动登录失败,30 秒后再试';
      }
    } finally {
      _autoReloginInFlight = false;
    }
  }, 250);   // 原 1500ms —— 启动期这段等待正是「闪一下登录页」的窗口
}

// ===== 启动快照:上次云端 state 在本地存一份,打开时先拿它渲染 =====
// 起因(Kayu 2026-08-20 报「每次打开都要加载好久」):真机日志实测
//   bindCloud:pull done in 3807~5840ms / size=3053197B
// 每次冷启都要干等 4~6 秒下完 3MB 全量 state 才出内容,期间是空屏。
// 桌面端一直是「先读本地 state.json 秒开 → 再拉云端对齐」,手机端缺的就是这一层。
//
// 用 IndexedDB 不用 localStorage:3MB 会顶爆 Safari 的 5MB 配额,而且 localStorage
// 是同步 API,写 3MB 会卡住主线程。
//
// 安全性(对照同步铁律):
//   · 快照只是「上一次 pull 回来的云端数据」,不是新的真值来源;
//   · `_initialPullOk` 这道既有闸门保持 false,所以快照期间任何 push 都推不出去;
//   · 快照期间用户真改了东西 → 标记 _snapDirty,等 pull 落地后走 additive merge
//     再推联合集(铁律 3 / 铁律 7:挡下的操作必须补做,不许静默丢);
//   · 套用快照 = 整份替换,立刻 _tombSyncBaselineM 重置墓碑/指纹基线(铁律 12/14)。
const _SNAP_DB = 'psfocus-snap', _SNAP_STORE = 'kv', _SNAP_KEY = 'state';
let _bootedFromSnapshot = false;   // 这次启动是靠本地快照出的画面(首次 pull 还没落地)
let _snapDirty = false;            // 快照期间用户改过 state,pull 回来要 merge 不能整份替换
let _snapSaveAt = 0;               // 上次写快照时间;3MB 序列化不便宜,节流

function _snapOpen() {
  return new Promise((res, rej) => {
    try {
      const q = indexedDB.open(_SNAP_DB, 1);
      q.onupgradeneeded = () => { try { q.result.createObjectStore(_SNAP_STORE); } catch (_) {} };
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    } catch (e) { rej(e); }
  });
}
function _snapLoad() {
  return _snapOpen().then(db => new Promise((res) => {
    try {
      const q = db.transaction(_SNAP_STORE, 'readonly').objectStore(_SNAP_STORE).get(_SNAP_KEY);
      q.onsuccess = () => res(q.result || null);
      q.onerror = () => res(null);
    } catch (_) { res(null); }
  })).catch(() => null);
}
// force=true 用在 pull 刚落地那一次(必存);其余 60s 节流
function _snapSave(force) {
  if (!state || !uid || !_initialPullOk) return;
  const now = Date.now();
  if (!force && now - _snapSaveAt < 60000) return;
  _snapSaveAt = now;
  const write = () => {
    _snapOpen().then(db => {
      try {
        db.transaction(_SNAP_STORE, 'readwrite').objectStore(_SNAP_STORE)
          .put({ uid: uid, at: now, state: state }, _SNAP_KEY);
      } catch (_) {}
    }).catch(() => {});
  };
  // 3MB 的结构化克隆别去抢首屏渲染的帧
  if (typeof requestIdleCallback === 'function') requestIdleCallback(write, { timeout: 3000 });
  else setTimeout(write, 400);
}
function _snapClear() {
  _snapOpen().then(db => {
    try { db.transaction(_SNAP_STORE, 'readwrite').objectStore(_SNAP_STORE).delete(_SNAP_KEY); } catch (_) {}
  }).catch(() => {});
}
// 启动即渲染。拿不到快照就静默返回,走原来的「等 pull」路径,不改变任何既有行为。
async function _bootFromSnapshot() {
  try {
    const creds = _loadCreds();
    if (!creds) return;                       // 没凭证 = 要走登录页,快照没意义
    const snap = await _snapLoad();
    if (!snap || !snap.state) return;
    if (snap.uid && creds.u && snap.uid !== creds.u) { _snapClear(); return; }   // 换账号了
    if (state || _initialPullOk) return;      // pull 已经抢先落地 → 别倒退
    state = sanitizeState(snap.state);
    try { _tombSyncBaselineM(state); } catch (_) {}   // 整份替换 → 重置墓碑/指纹基线
    _bootedFromSnapshot = true;
    _hideBootCover();
    $('app').classList.remove('hidden');
    try { applyAllAppearance(); } catch (_) {}
    renderAll();
    setSync('syncing', '同步中…');
    psLog('LOG', 'boot:from-snapshot at=' + new Date(snap.at || 0).toISOString()
               + ' tasks=' + ((state.tasks || []).length)
               + ' projects=' + ((state.projects || []).length));
  } catch (e) {
    psLog('ERR', 'boot:from-snapshot fail', e);
  }
}

function setupAuth() {
  auth.onLoginStateChanged((loginState) => {
    if (loginState && (loginState.user || loginState.uid)) {
      const u = loginState.user || loginState;
      uid = u.username || u.email || u.uid || u.userId || '';
      $('auth-screen').classList.add('hidden');
      _hideBootCover();
      $('app').classList.remove('hidden');
      bindCloud();
    } else {
      uid = null;
      stopWatch();
      // 已经用本地快照渲染出内容、凭证也还在(= 正在后台自动重登)→ 别把画面清空退回遮罩,
      // 让用户接着看上次的数据,重登 + pull 跑完再无缝换成最新(2026-08-20 秒开)
      const _keepSnapView = _bootedFromSnapshot && !!_loadCreds();
      if (!_keepSnapView) {
        state = null;
        $('app').classList.add('hidden');
      }
      // 有存档凭证 → 先别露登录页,让启动遮罩盖住自动重登的空窗(Kayu 2026-07-26);
      // 重登失败(或本来就没凭证)时 _showAuthScreen() 才把它放出来
      if (_loadCreds()) {
        // 兜底:8s 还没登上就显示登录页,别让用户对着遮罩干等
        clearTimeout(_bootCoverFallbackTimer);
        _bootCoverFallbackTimer = setTimeout(() => { if (!uid) _showAuthScreen(); }, 8000);
      } else {
        _snapClear();          // 没凭证 = 真登出 → 清掉本地快照,别把上个账号的数据留在机器上
        _showAuthScreen();
      }
      // 没登上 → 试一次自动重登(只在启动期触发一次)
      _scheduleAutoRelogin();
    }
  });
  $('auth-login-btn').addEventListener('click', () => doAuth(false));
  $('auth-signup-btn').addEventListener('click', () => doAuth(true));
  $('auth-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') doAuth(false); });
}
async function doAuth(isSignup) {
  const username = $('auth-email').value.trim();
  const password = $('auth-pass').value;
  const remember = $('auth-remember') ? $('auth-remember').checked : true;
  const msg = $('auth-msg');
  msg.textContent = '';
  if (!username || !password) { msg.textContent = '请输入用户名和密码'; return; }
  if (isSignup && password.length < 6) { msg.textContent = '密码至少 6 位'; return; }
  $('auth-login-btn').disabled = true;
  $('auth-signup-btn').disabled = true;
  try {
    if (isSignup) { await auth.signUp({ username, password }); msg.textContent = '注册成功'; }
    else { await auth.signIn({ username, password }); }
    if (remember) _saveCreds(username, password); else _clearCreds();
  } catch (e) { msg.textContent = mapAuthError(e); }
  finally { $('auth-login-btn').disabled = false; $('auth-signup-btn').disabled = false; }
}
function mapAuthError(e) {
  const code = (e?.code || '') + ''; const m = (e?.message || '') + '';
  if (/USER_PASSWORD_INVALID|password.*incorrect|wrong.*password/i.test(code + m)) return '用户名或密码错误';
  if (/USER_NOT_FOUND|user.*not.*exist/i.test(code + m)) return '用户不存在,请先注册';
  if (/USER_ALREADY_EXIST|already.*exist/i.test(code + m)) return '用户名已被注册';
  if (/INVALID_USERNAME|username.*invalid/i.test(code + m)) return '用户名格式不对(5-24 位,字母数字下划线)';
  if (/INVALID_PASSWORD|weak.*password/i.test(code + m)) return '密码格式不对(至少 6 位)';
  if (/network|timeout/i.test(code + m)) return '网络错误,请重试';
  return '失败:' + (m || code || '未知错误');
}

// 客户端构建版本(每次发新代码会改这个,Kayu 能在 sync-bar 看到当前版本号识别是否拿到最新)
const _PSFOCUS_BUILD = '20261116-focus-cleanup';
console.log('[PSFocus mobile] build', _PSFOCUS_BUILD);
psLog('LOG', 'PSFOCUS_BUILD=' + _PSFOCUS_BUILD);

// 注册 Service Worker — Chrome / Safari 杀掉 tab 重新加载时,直接吃缓存起来,不依赖网络
// 防「无法打开此网页」白屏(iOS 切回 app 时常见)
//
// 升级链路 — 之前的 stale-while-revalidate 让用户必须刷两次才看到新版(第一次仍吃旧缓存,
// 后台静默更新;第二次才拿到新),这次部署用户就反馈"版本号没变"。
// 解法:监听 controllerchange — 新 SW 接管页面那一刻自动 reload 一次,刷一次立马用新版。
// 加 _refreshing 闸防 reload loop;新 SW 首次启动时页面是不带 controller 的,reload 后页面就以新 SW 为 controller,
// 此后不会再触发 controllerchange,所以不会循环。
let _swRefreshing = false;
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (_swRefreshing) return;
    _swRefreshing = true;
    psLog('LOG', 'SW controllerchange → auto reload to apply new build');
    _psLogFlushNow();
    try { location.reload(); } catch (_) {}
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then(reg => {
        psLog('LOG', 'sw registered scope=' + reg.scope);
        // 主动让浏览器检查更新 — 不依赖默认 24h 周期(用户也许整天不关 tab)
        try { reg.update(); } catch (_) {}
        // 1h 周期再检查一次,让长时间挂着的 tab 也能跟上新版
        setInterval(() => { try { reg.update(); } catch (_) {} }, 60 * 60 * 1000);
      })
      .catch(err => psLog('WARN', 'sw register failed:', err && err.message || err));
  });
}

// ===== 同步层 =====
function setSync(kind, msg) {
  const bar = $('sync-bar'); if (!bar) return;
  bar.classList.remove('is-syncing','is-error');
  if (kind === 'syncing') bar.classList.add('is-syncing');
  if (kind === 'error')   bar.classList.add('is-error');
  $('sync-text').textContent = (msg || '') + '  · v' + _PSFOCUS_BUILD;
  if (kind === 'synced') {
    bar.classList.remove('hidden');
    clearTimeout(setSync._t);
    setSync._t = setTimeout(() => bar.classList.add('hidden'), 1500);
  } else { bar.classList.remove('hidden'); }
}
// 安全闸:bindCloud 第一次没成功拉到云端 → 任何 pushState 都会被拒,
// 防"加载失败 → 空 state → 用户操作 → push 空 state → 覆盖云端真实数据"的灾难场景
let _initialPullOk = false;
let _lastKnownGoodTaskCount = -1;  // 最近一次拉到 / push 时的任务数(用作骤降检测)

// 跨设备防丢:把云端较新快照中本地没有的"新增"合并进 local,而不是用 stale local 覆盖云端
// 触发场景:iPad/手机刚 visibilitychange/pageshow 醒来,pull/watcher 在飞,用户已经点了东西
// 把 pushTimer 触发了。如果直接 flushPendingPush 就会用 stale local(无近期 summary)覆盖云端,
// 这是用户报告"笔记跨设备消失"的根因。改成 merge:按 id 合并集合类字段,settings 留 local。
function _mergeRemoteAdditive(remote) {
  if (!state || !remote || typeof remote !== 'object') return false;
  const _byId = (arr) => {
    const m = new Map();
    if (!Array.isArray(arr)) return m;
    for (const x of arr) if (x && x.id) m.set(x.id, x);
    return m;
  };
  // 墓碑并集(2026-07-11,修「删掉的任务过两秒又回来」):merge 天生会复活删除
  // (分不清「对端还没同步」和「我刚删掉」)。墓碑压住(ts ≥ 条目最后编辑)的不复活、删除传播;
  // 删除之后对端又编辑过 → 编辑胜出允许回来。
  const tombs = new Map();
  for (const t of (state._tombstones || [])) if (t && t.id) tombs.set(t.id, Math.max(t.ts || 0, tombs.get(t.id) || 0));
  for (const t of (remote._tombstones || [])) if (t && t.id) tombs.set(t.id, Math.max(t.ts || 0, tombs.get(t.id) || 0));
  const buried = (item) => {
    const ts = tombs.get(item && item.id);
    return ts != null && ts >= ((item && (item.updatedAt || item.createdAt)) || 0);
  };
  // updatedAt-aware:本地有同 id 但远端 updatedAt 更新 → 用远端(对方做了 edit)
  // 本地没有该 id → 补上(对方新增,不能丢);本地有远端没有 → 保留本地(本地新增云端没收到)
  const _mergeArr = (localArr, remoteArr) => {
    const out = [];
    const lm = _byId(localArr);
    const rm = _byId(remoteArr);
    const seen = new Set();
    for (const [id, l] of lm) {
      seen.add(id);
      if (buried(l) && !rm.has(id)) continue;
      const r = rm.get(id);
      if (r) {
        const lt = (l && l.updatedAt) || 0;
        const rt = (r && r.updatedAt) || 0;
        const win = rt > lt ? r : l;
        if (buried(win)) continue;
        out.push(win);
      } else {
        out.push(l);
      }
    }
    for (const [id, r] of rm) {
      if (seen.has(id)) continue;
      if (buried(r)) continue;
      out.push(r);
    }
    return out;
  };
  const _tombsAfter = (didChange) => {
    if (tombs.size) state._tombstones = Array.from(tombs, ([id, ts]) => ({ id, ts }));
    if (tombs.size || didChange) { try { _tombSyncBaselineM(state); } catch (_) {} }   // merge 带入/移除的不算本机修改
  };
  let changed = false;
  const keys = ['summaries', 'tasks', 'events', 'projects', 'folders', 'taskLists',
                'smartLists', 'templates', 'concepts', 'meditationSessions', 'sessions', 'foodEntries'];
  for (const k of keys) {
    const ra = Array.isArray(remote[k]) ? remote[k] : null;
    if (!ra) continue;
    const la = Array.isArray(state[k]) ? state[k] : [];
    const merged = k === 'foodEntries' ? window.PSFood.merge(la, ra) : _mergeArr(la, ra);
    if (merged.length !== la.length || (k === 'foodEntries' && JSON.stringify(merged) !== JSON.stringify(la))) changed = true;
    state[k] = merged;
  }
  // 标签 / 概念别名 等简单字符串数组:并集
  if (Array.isArray(remote.tags)) {
    const s = new Set([...(state.tags || []), ...remote.tags]);
    if (s.size !== (state.tags || []).length) changed = true;
    state.tags = Array.from(s);
  }
  if (Array.isArray(remote.summaryTags)) {
    // summaryTags 是 [{name,...}] 对象, 直接 Set 合并按引用去重无意义
    // 按 name 合并: 本地优先, 远端缺的补; 类型容错 (string 也认, 不合法的丢)
    const _normTag = (t) => {
      if (typeof t === 'string') {
        const nm = t.trim();
        return nm ? { name: nm, pinned: false, color: '', order: 0 } : null;
      }
      if (t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim()) {
        return { name: t.name.trim(), pinned: !!t.pinned, color: t.color || '', order: t.order || 0 };
      }
      return null;
    };
    const byName = new Map();
    for (const t of (state.summaryTags || [])) {
      const n = _normTag(t); if (n) byName.set(n.name, n);
    }
    const before = byName.size;
    for (const t of remote.summaryTags) {
      const n = _normTag(t);
      if (!n) continue;
      if (!byName.has(n.name)) byName.set(n.name, n);
    }
    if (byName.size !== before) changed = true;
    state.summaryTags = Array.from(byName.values());
  }
  // 按天的模块字典:按 date key 合并;同一天的话 entries 数组按 id 合并
  if (remote.summaryDayModules && typeof remote.summaryDayModules === 'object') {
    state.summaryDayModules = state.summaryDayModules || {};
    for (const dk of Object.keys(remote.summaryDayModules)) {
      const rl = remote.summaryDayModules[dk] || [];
      const ll = state.summaryDayModules[dk] || [];
      const merged = _mergeArr(ll, rl);
      if (merged.length !== ll.length) changed = true;
      state.summaryDayModules[dk] = merged;
    }
  }
  // settings 不动:用户最近的 UI 偏好优先;远端的旧 settings 不该覆盖
  _tombsAfter(changed);
  return changed;
}

// ===== 删除墓碑(2026-07-11,与桌面同款):自动差分记录本机删除,merge/救援不复活 =====
const TOMB_KEYS_M = ['tasks', 'events', 'summaries', 'projects', 'smartLists'];
let _tombBaselineM = null;
let _fpBaselineM = null;   // Map('key:id' → 内容指纹)— updatedAt 自动 bump 用
function _itemFpM(item) {
  let str;
  try { str = JSON.stringify(item, (k, v) => k === 'updatedAt' ? undefined : v); } catch (_) { return 0; }
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return h;
}
// 多级嵌套(2026-07-12):删除任务 = 删除整棵子树(只删一层会留下永远隐身的深层孤儿)
function _taskSubtreeIdsM(rootIds) {
  const ids = new Set(Array.isArray(rootIds) ? rootIds : [rootIds]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of (state.tasks || [])) {
      if (x && x.parentTaskId && ids.has(x.parentTaskId) && !ids.has(x.id)) { ids.add(x.id); grew = true; }
    }
  }
  return ids;
}
function _tombSyncBaselineM(s) {
  // 基线必须在【本端 canonical 形态】上取(2026-07-11 反向覆盖修复)— 否则收到对端形态后,
  // 本端下次 normalize 一改形态,指纹误判「本机修改」→ 旧内容 updatedAt 被顶到最新 → 反向覆盖真实编辑
  try { _normalizeEntitiesLightM(s); } catch (_) {}
  _tombBaselineM = {};
  _fpBaselineM = new Map();
  for (const k of TOMB_KEYS_M) {
    const ids = new Set();
    for (const x of ((s && s[k]) || [])) {
      if (!x || !x.id) continue;
      ids.add(x.id);
      _fpBaselineM.set(k + ':' + x.id, _itemFpM(x));
    }
    _tombBaselineM[k] = ids;
  }
}
function _tombAutoDiffM(s) {
  if (!s) return;
  if (!Array.isArray(s._tombstones)) s._tombstones = [];
  if (!_tombBaselineM) { _tombSyncBaselineM(s); return; }
  const now = Date.now();
  for (const k of TOMB_KEYS_M) {
    const cur = new Set();
    for (const x of ((s[k]) || [])) {
      if (!x || !x.id) continue;
      cur.add(x.id);
      // updatedAt 自动 bump(2026-07-11 #3):没 bump updatedAt 的修改在 merge 里必输被反向覆盖
      const key = k + ':' + x.id;
      const fp = _itemFpM(x);
      const prev = _fpBaselineM.get(key);
      if (prev !== undefined && prev !== fp) {
        x.updatedAt = Math.max(now, (+x.updatedAt || 0) + 1);
      }
      _fpBaselineM.set(key, fp);
    }
    for (const id of _tombBaselineM[k] || []) {
      if (!cur.has(id)) { s._tombstones.push({ id, ts: now }); _fpBaselineM.delete(k + ':' + id); }
    }
    _tombBaselineM[k] = cur;
  }
  if (s._tombstones.length) {
    s._tombstones = s._tombstones.filter(t => t && t.id && now - t.ts < 7 * 86400000);
    if (s._tombstones.length > 800) s._tombstones = s._tombstones.slice(-800);
  }
}

// 抢救本地草稿:每次 sanitize/push 时把最近 30 天的 summaries 写到 localStorage,
// 万一云端被 stale 覆盖了,下次冷启时能从本地兜底捞回来 push 上去
const _LS_SUM_BACKUP_KEY = 'psf-sum-backup-v1';
const _LS_SUM_BACKUP_DAYS = 30;
function _saveSummariesBackupLS() {
  try {
    if (!state || !Array.isArray(state.summaries)) return;
    const cutoff = Date.now() - _LS_SUM_BACKUP_DAYS * 86400000;
    const recent = state.summaries.filter(s => s && ((s.updatedAt || s.createdAt || 0) >= cutoff));
    localStorage.setItem(_LS_SUM_BACKUP_KEY, JSON.stringify({ ts: Date.now(), summaries: recent }));
  } catch (_) {}
}
function _restoreSummariesFromBackupLS() {
  // 在 bindCloud pull 成功后调用:对比 LS 备份,本地有但云端没有的近期 summary 自动补回
  try {
    if (!state || !Array.isArray(state.summaries)) return;
    const raw = localStorage.getItem(_LS_SUM_BACKUP_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.summaries)) return;
    const cloudIds = new Set(state.summaries.map(s => s && s.id).filter(Boolean));
    const cutoff = Date.now() - _LS_SUM_BACKUP_DAYS * 86400000;
    const recovered = [];
    for (const s of data.summaries) {
      if (!s || !s.id) continue;
      if (cloudIds.has(s.id)) continue;
      const ts = s.updatedAt || s.createdAt || 0;
      if (ts < cutoff) continue;
      recovered.push(s);
    }
    if (recovered.length) {
      console.warn('[backup-restore] 从本地备份补回', recovered.length, '条云端缺失的笔记');
      psLog('LOG', 'backup-restore: 从本地备份补回 ' + recovered.length + ' 条云端缺失的笔记');
      state.summaries = state.summaries.concat(recovered);
      // 触发一次 push 把恢复的笔记送回云端
      setTimeout(() => { try { pushState(); } catch (_) {} }, 2000);
    }
  } catch (e) {
    psLog('WARN', 'backup-restore fail', e && e.message || e);
  }
}

async function bindCloud() {
  psLog('LOG', 'bindCloud:start uid=' + (uid || '?'));
  setSync('syncing', '加载中…');
  try {
    const t0 = Date.now();
    const res = await tcbApp.callFunction({ name: 'syncState', data: { action: 'pull', docId: uid } });
    psLog('LOG', 'bindCloud:pull done in', (Date.now() - t0) + 'ms');
    const r = res && res.result;
    const remote = (r && r.ok) ? r.state : null;
    if (remote) {
      const _sz = (() => { try { return JSON.stringify(remote).length; } catch (_) { return -1; } })();
      psLog('LOG', 'bindCloud:remote ok size=' + _sz + 'B',
                  'tasks=' + ((remote.tasks||[]).length),
                  'projects=' + ((remote.projects||[]).length),
                  'summaries=' + ((remote.summaries||[]).length),
                  'sessions=' + ((remote.sessions||[]).length));
      if (_bootedFromSnapshot && _snapDirty) {
        // 快照渲染期间用户改过东西:整份替换会把这些改动冲掉。
        // 按铁律 3 走 additive merge(id + updatedAt 并集,尊重双方墓碑),再推联合集。
        _initialPullOk = true;
        try { _mergeRemoteAdditive(remote); } catch (e) { psLog('ERR', 'snap merge fail', e); }
        _lastKnownGoodTaskCount = (state.tasks || []).length;
        _bootedFromSnapshot = false; _snapDirty = false;
        pushState();
      } else {
        state = sanitizeState(window.PSFood.preserve(remote, state));
        try { _tombSyncBaselineM(state); } catch (_) {}   // 整份替换不算本机删除(墓碑差分基线重置)
        _initialPullOk = true;
        _lastKnownGoodTaskCount = (state.tasks || []).length;
        _bootedFromSnapshot = false; _snapDirty = false;
      }
      _snapSave(true);   // 这份就是下次冷启的秒开数据
      // 预热完成音解码:第一次勾完成时就能即时响,不用等几十毫秒的 decode
      try { _mEnsureCompletionBuffer(); } catch (_) {}
      // 兜底:对比 localStorage 备份,本地有但云端没有的近期 summaries 自动补回
      // 防"跨设备 stale push 覆盖云端"导致用户笔记凭空消失
      try { _restoreSummariesFromBackupLS(); } catch (_) {}
      setSync('synced', '已同步');
    } else {
      psLog('LOG', 'bindCloud:remote empty — new account?');
      if (_bootedFromSnapshot) {
        // 本地明明有这个账号的快照,云端却回空 —— 多半是服务端出岔子,不是新账号。
        // 保住画面上的数据,并且【不】放开 _initialPullOk:push 继续锁死,
        // 绝不能拿空 state 去覆盖云端(2026-06-21 清空事故就是这么来的)
        psLog('WARN', 'bindCloud:remote empty 但本地有快照 — 保留本地,push 保持锁定');
        setSync('error', '云端返回空,已保留本地数据(未解锁同步)');
      } else {
        state = emptyState();
        _initialPullOk = true;
        _lastKnownGoodTaskCount = 0;
        setSync('synced', '已同步(空)');
      }
    }
  } catch (e) {
    psLog('ERR', 'bindCloud:pull fail', (e && e.message) || e);
    // 已经用本地快照渲染出内容(离线 / 网络抖动)→ 别把它换成空 state 让画面归零,
    // 让用户接着看上次的数据。_initialPullOk 保持 false,push 依旧锁死,不可能覆盖云端。
    if (!_bootedFromSnapshot) state = emptyState();
    _initialPullOk = false;
    _lastKnownGoodTaskCount = -1;
    setSync('error', _bootedFromSnapshot
      ? '拉取失败,先看本地缓存 — 已锁定,不会覆盖云端'
      : '加载失败,本地暂用空数据 — 已锁定,不会覆盖云端');
    console.error('[bindCloud pull]', e);
  }
  _psMemSnapshot('bindCloud after pull');
  try { psLog('LOG', 'bindCloud:restoreWorksUiPrefs'); restoreWorksUiPrefs(); }
  catch (e) { psLog('ERR', 'restoreWorksUiPrefs throw', e); }
  try { psLog('LOG', 'bindCloud:applyAllAppearance'); applyAllAppearance(); }
  catch (e) { psLog('ERR', 'applyAllAppearance throw', e); }
  try { psLog('LOG', 'bindCloud:renderAll tab=' + (ui && ui.tab)); renderAll(); psLog('LOG', 'bindCloud:renderAll done'); }
  catch (e) { psLog('ERR', 'renderAll throw', e); _psLogFlushNow(); showFatal('首次渲染失败:' + (e && (e.stack || e.message) || e)); return; }
  _psMemSnapshot('bindCloud after render');
  try { startWatch(); psLog('LOG', 'bindCloud:startWatch ok'); }
  catch (e) { psLog('ERR', 'startWatch throw', e); }
  try { startPeriodicPull(); }
  catch (e) { psLog('ERR', 'startPeriodicPull throw', e); }
  // 拉到云端旧数据后,如果 sanitize 补了缺字段,立刻 push 回去让云端自愈
  if (_stateNeedsBackfillPush) {
    _stateNeedsBackfillPush = false;
    setTimeout(() => { try { pushState(); } catch (e) { psLog('ERR', 'backfill push fail', e); } }, 1500);
  }
  // 加载稳定后,后台慢慢把所有项目封面图预缓存到本地 — 之后进项目 tab 不再走网络
  setTimeout(() => { try { prefetchWorksCovers(); } catch (e) { psLog('ERR', 'prefetchWorksCovers throw', e); } }, 6000);
  psLog('LOG', 'bindCloud:done');
  // 兜底:一登入成功立即推一次日志 — 把累在 localStorage 里的(上次崩前 + 本次 boot)
  // 一次性飞到云端。若用户登进来就崩,异步 push 飞不出去,这次会丢;但 *下* 一次再登
  // 时就会把上次崩的日志带过来,desktop 那边就能落到 mobile-debug.log。
  setTimeout(() => { try { _pushMobileLogCloud(true); } catch (_) {} }, 500);
  // 心跳 — 每 5 秒一行 + 每 30 秒强推一次,即便没异常也能持续给云端拍照片
  // 这样下次崩前 / 崩后只丢失最近 30 秒的事件,而不是整段几分钟
  _startAliveHeartbeat();
}

let _aliveTimer = null;
let _aliveCount = 0;
let _lastHeartbeatPushAt = 0;
function _startAliveHeartbeat() {
  if (_aliveTimer) return;
  // 调稀版 — prefetch 修好后心跳改为兜底用途,不再高频
  // ping 30s 一次(每小时 120 行,对 300 行环形 buf 一致;留约 1 小时事件)
  // push 5min 一次(每小时 12 次 ≈ 28MB 上行 + CloudBase 函数调用)
  _aliveTimer = setInterval(() => {
    _aliveCount++;
    const memHint = (() => {
      try {
        if (performance && performance.memory) {
          const m = performance.memory;
          return 'mem=' + Math.round(m.usedJSHeapSize/1024/1024) + '/' + Math.round(m.jsHeapSizeLimit/1024/1024) + 'MB';
        }
      } catch (_) {}
      return '';
    })();
    psLog('PING', 'alive #' + _aliveCount, 'vis=' + document.visibilityState, memHint);
    // 10 次 ping = 5 分钟推一次
    if (_aliveCount % 10 === 0) {
      try { _pushMobileLogCloud(true); } catch (_) {}
    }
  }, 30000);
}
function _stopAliveHeartbeat() {
  if (_aliveTimer) { clearInterval(_aliveTimer); _aliveTimer = null; }
}
function stopWatch() {
  if (watcher) { try { watcher.close(); } catch(_) {} watcher = null; }
  if (_watchHeartbeatId) { clearInterval(_watchHeartbeatId); _watchHeartbeatId = null; }
}
let _watchReconnectTimer = null;
let _watchHeartbeatId = null;
let _lastWatchAt = 0;          // 上次 watcher onChange 触发的时间
let _lastStartWatchAt = 0;     // 上次 startWatch 实际跑的时间;用来节流防止 visibilitychange / online / heartbeat 同时撞
let _lastPullAt = 0;           // 上次 pullStateOnce 完成的时间;节流防止短时间内多次大 payload 拉
// 节流:visibilitychange / online 触发的 watcher 重启,5s 内只能跑一次,避免 iOS 唤醒后短时间内多次连续启停
function startWatchThrottled(reason) {
  const now = Date.now();
  if (now - _lastStartWatchAt < 5000) {
    console.log('[cloud] startWatch skip (', reason, ') — last start', now - _lastStartWatchAt, 'ms ago');
    return;
  }
  _lastStartWatchAt = now;
  try { startWatch(); } catch (_) {}
}
// 节流 pull:3s 内只允许一次,避免 visibilitychange + online + watcher restart 三路并发都各拉一遍
function pullStateOnceThrottled(reason) {
  const now = Date.now();
  if (now - _lastPullAt < 3000) {
    console.log('[cloud] pull skip (', reason, ') — last pull', now - _lastPullAt, 'ms ago');
    return;
  }
  _lastPullAt = now;
  pullStateOnce();
}
function _scheduleWatchReconnect(delay) {
  if (_watchReconnectTimer) return;
  _watchReconnectTimer = setTimeout(() => {
    _watchReconnectTimer = null;
    // 后台时不重连,但要清掉 watcher,visibilitychange 时再重启
    if (!uid) return;
    if (document.visibilityState !== 'visible') return;
    console.log('[cloud] reconnecting watcher…');
    startWatch();
  }, delay != null ? delay : 2500);
}
// ── 输入法保护:正在打字/拼音组合中时,延后应用远端快照 ──────────────
// 根因:云端 watcher / 定时 pull 收到远端 state 后会 renderAll(),
// 整页重建会销毁当前聚焦的 <input>,正在拼音组合的中文输入因此被打断。
// 方案:用户正在输入(IME 组合中 或 焦点在输入框)时,把远端快照暂存,
// 等组合结束 + 失焦后再应用;应用前重新比对 _cloudUpdatedAt 决定用谁。
let _imeComposingM = false;
let _pendingRemoteRaw = null;
function _isTypingNowM() {
  if (_imeComposingM) return true;
  const el = document.activeElement;
  // SELECT 也算"正在交互" — 原生下拉菜单展开时 activeElement 是 SELECT,
  // 这时若 render() 重建 DOM, dropdown 会被销毁 (用户感觉"点开一秒就收回")
  // 时间编辑里的"重复规则"是 SELECT, 之前桌面端修过这个 bug, mobile 也得加
  return !!(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
}
function _applyRemoteSnapshot(rawState) {
  if (!rawState || typeof rawState !== 'object') return;
  if (_isTypingNowM()) { _pendingRemoteRaw = rawState; return; }
  _pendingRemoteRaw = null;
  const _sz = (() => { try { return JSON.stringify(rawState).length; } catch (_) { return -1; } })();
  psLog('LOG', 'applyRemote:start size=' + _sz + 'B',
              'tasks=' + ((rawState.tasks||[]).length),
              'projects=' + ((rawState.projects||[]).length),
              'summaries=' + ((rawState.summaries||[]).length));
  _psMemSnapshot('applyRemote before');
  try {
    applyingRemote = true;
    state = sanitizeState(window.PSFood.preserve(rawState, state));
    try { _tombSyncBaselineM(state); } catch (_) {}   // 整份替换不算本机删除(墓碑差分基线重置)
    applyingRemote = false;
    _initialPullOk = true;
    _lastKnownGoodTaskCount = (state.tasks || []).length;
    setSync('synced', '已同步');
    applyAllAppearance();
    renderAll();
    _psMemSnapshot('applyRemote after render');
    _snapSave(false);   // 顺带刷新冷启快照(60s 节流)
    psLog('LOG', 'applyRemote:done');
  } catch (e) {
    applyingRemote = false;
    psLog('ERR', 'applyRemote throw', e);
    _psLogFlushNow();
    showFatal('应用远端快照失败:' + (e && (e.stack || e.message) || e));
  }
}
function _flushPendingRemoteM() {
  if (!_pendingRemoteRaw || _isTypingNowM()) return;
  const raw = _pendingRemoteRaw; _pendingRemoteRaw = null;
  const rt = (raw && raw._cloudUpdatedAt) || 0;
  const lt = (state && state._cloudUpdatedAt) || 0;
  if (rt >= lt) _applyRemoteSnapshot(raw);
  else {
    // 同 watcher:较旧的远端也可能带对端新条目,先并集再推,别直接反推冲掉
    try { _mergeRemoteAdditive(raw); } catch (_) {}
    try { pushState(); } catch (_) {}
    try { renderAll(); } catch (_) {}
  }
}
document.addEventListener('compositionstart', () => { _imeComposingM = true; });
document.addEventListener('compositionend', () => { _imeComposingM = false; setTimeout(_flushPendingRemoteM, 0); });
document.addEventListener('focusout', () => { setTimeout(_flushPendingRemoteM, 0); });
// 防 iPad 锁屏 / 切 app 时把防抖窗口里的 push 丢掉 —
// pagehide / visibilitychange-hidden 都尽力调一次 flush, 让 push 尽量在 JS 被挂起前发出
// fetch 还在飞的话, 浏览器会尽量让它跑完 (Beacon-like 行为, 不保证但比啥都不做强)
const _flushOnHide = () => {
  if (typeof flushPendingPush === 'function') {
    try { flushPendingPush(); } catch (_) {}
  }
};
window.addEventListener('pagehide', _flushOnHide);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') _flushOnHide();
});

function startWatch() {
  stopWatch();
  _lastWatchAt = Date.now();      // 重置心跳基准
  _lastStartWatchAt = Date.now(); // 让节流闸感知到「刚启动过」
  try {
    watcher = db.collection(COLLECTION).doc(uid).watch({
      onChange: (snapshot) => {
        _lastWatchAt = Date.now();   // 收到任何变更都算心跳
        const docs = snapshot && snapshot.docs ? snapshot.docs : [];
        if (!docs.length) return;
        const data = docs[0];
        if (!data || !data.state) return;
        // 本地有还没推上去的改动(还在防抖窗口里)→ 绝不能用远端覆盖,
        // 否则刚勾的「完成」会被并发的桌面端快照冲掉。
        // 但也不能直接 flush 本地 stale state, 那会把对端刚 push 上来的新内容(如刚发布的笔记)冲掉。
        // 改成:把远端 additive merge 进本地(按 id 并集,本地新增保留,远端新增补回),
        // 然后 flushPendingPush 把合并后的完整 state 推上去。
        if (pushTimer) {
          console.warn('[watch] 本地有未推送改动 — additive merge 远端,再 flush');
          try { _mergeRemoteAdditive(data.state); } catch (e) { console.warn('[watch] merge fail', e); }
          flushPendingPush();
          return;
        }
        const remoteTs = (data.state && data.state._cloudUpdatedAt) || 0;
        const localTs  = (state && state._cloudUpdatedAt) || 0;
        // 精确跳过"自己的回声"(同 _cloudUpdatedAt)。不再用「push 后 2 秒盲窗」——
        // 旧逻辑会把桌面端在这 2 秒内推上来的改动整段丢弃,导致刚同步的状态收不到。
        if (remoteTs && remoteTs === localTs) return;
        // 时间戳防御:云端比本地旧 → 不整份应用,但也不能直接反推 ——
        // 跨设备时钟偏移/并发写时,"较旧"的远端快照可能带着对端刚创建的条目
        // (桌面端在手机 push 前后一瞬也写了 state,或桌面时钟偏快)。
        // 先 additive merge 把远端新增并进来,再推联合集(跟 dashboard 同款修复)。
        if (remoteTs < localTs) {
          console.warn('[watch] older snapshot:', remoteTs, '<', localTs, '— additive merge 后推联合集');
          try { _mergeRemoteAdditive(data.state); } catch (e) { console.warn('[watch] merge fail', e); }
          try { pushState(); } catch (_) {}
          try { renderAll(); } catch (_) {}
          return;
        }
        _applyRemoteSnapshot(data.state);
      },
      onError: (err) => {
        console.warn('[cloud watch error]', err);
        setSync('error', '监听断线,重连中…');
        stopWatch();
        _scheduleWatchReconnect();
      },
    });
    // 心跳:每 120s 检查 watcher 是否还活着。watcher 在某些环境(WS 被中间设备截断 / iOS Safari 后台休眠醒来)
    // 不一定触发 onError,需要主动监测。超过 5 分钟没动静(且当前前台 + 网络在线)→ 重连。
    // 节流走 startWatchThrottled,避免心跳跟 visibilitychange 抢着 stop+start。
    if (_watchHeartbeatId) clearInterval(_watchHeartbeatId);
    _watchHeartbeatId = setInterval(() => {
      if (!uid) return;
      if (document.visibilityState !== 'visible') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const idle = Date.now() - _lastWatchAt;
      if (idle > 5 * 60000) {
        console.warn('[cloud] watcher silent for', Math.round(idle / 1000), 's — restart');
        startWatchThrottled('heartbeat');
      }
    }, 120000);
  } catch (e) {
    console.warn('[cloud startWatch fail]', e);
    _scheduleWatchReconnect();
  }
}
// 兜底:每 60 秒主动 pull 一次(只在前台),防 watcher silent 断线导致 Kayu 看不到桌面更新
// 之前是 30s — watcher 活着的时候纯粹是浪费,频繁拉大 payload 在 iOS 上容易让 tab 被回收
let _periodicPullId = null;
function startPeriodicPull() {
  if (_periodicPullId) return;
  _periodicPullId = setInterval(() => {
    if (!uid || !state) return;
    if (document.visibilityState !== 'visible') return;
    pullStateOnceThrottled('periodic');
  }, 60000);
}
// 写入时轻量规范化(2026-07-11 可见性审计)— sanitizeState 只在 pull/收远端时跑,
// 本会话自建对象不过它;push 前在原地补全缺失字段 + schedules↔legacy 双向镜像
// (sanitize 只做 legacy→schedules 单向,反向缺失会让 legacy 读者看不到 schedules-only 条目)。
// 只补 undefined,绝不覆盖已有值、不 bump updatedAt。
function _normalizeEntitiesLightM(s) {
  if (!s) return;
  const mkSched = (t) => ({
    id: 'sl-' + Math.random().toString(36).slice(2, 10),
    kind: (t.end && t.end > t.start + 60000) ? 'range' : 'date',
    start: t.start, end: t.end || undefined,
    allDay: !!t.allDay, repeat: 'none', reminderOffset: null,
  });
  const fix = (t, isTask) => {
    if (!t) return;
    if (isTask) {
      if (t.parentTaskId === undefined)  t.parentTaskId = null;
      if (t.parentEventId === undefined) t.parentEventId = null;
      if (t.projectId === undefined)     t.projectId = null;
      if (t.done === undefined)          t.done = false;
      if (t.doneAt === undefined)        t.doneAt = null;
      if (!Number.isFinite(+t.order))    t.order = 100;
      if (!Array.isArray(t.completedOccurrences)) t.completedOccurrences = [];
      if (t.kanbanColumn === undefined)  t.kanbanColumn = null;
    }
    if (!t.createdAt) t.createdAt = Date.now();
    if (!t.updatedAt) t.updatedAt = t.createdAt;
    if (!Array.isArray(t.tags))   t.tags = [];
    if (isTask && !Array.isArray(t.images)) t.images = [];
    // +null 是 0,Number.isFinite(+null) 为 true — 必须先判 != null,
    // 否则 start:null 的条目每次 normalize 都无中生有一条随机 id 的 schedule(指纹永远在变 → 反向覆盖)
    if ((!Array.isArray(t.schedules) || !t.schedules.length) && t.start != null && Number.isFinite(+t.start)) t.schedules = [mkSched(t)];
    if (Array.isArray(t.schedules) && t.schedules.length) {
      const s0 = t.schedules[0];
      if (s0 && s0.start != null && Number.isFinite(+s0.start)) {
        if (t.start == null) t.start = s0.start;
        if (isTask && t.dueAt == null) t.dueAt = s0.start;
        if (t.end == null && s0.end) t.end = s0.end;
        if (t.allDay === undefined) t.allDay = !!s0.allDay;
      }
    }
    // 跨端 canonical 兜底 — 与 dashboard 形态对齐,三端指纹必须一致
    if (t.start === undefined)  t.start = null;
    if (t.end === undefined)    t.end = null;
    if (t.allDay === undefined) t.allDay = false;
    if (isTask && t.dueAt === undefined) t.dueAt = null;
    if (!Array.isArray(t.schedules)) t.schedules = [];
    // schedule id 去重/补漏(与 dashboard _dedupeScheduleIds 同款,2026-07-20 #1):
    // 同任务多条 schedule 撞 id(时间选择器曾继承 'legacy' 哨兵)会让「按 id 删」连删多条
    {
      const seen = new Set();
      for (const sc of t.schedules) {
        if (!sc) continue;
        if (!sc.id || sc.id === 'legacy' || seen.has(sc.id)) sc.id = 'sl-' + Math.random().toString(36).slice(2, 10);
        seen.add(sc.id);
      }
    }
  };
  for (const t of (s.tasks || [])) fix(t, true);
  // 多级嵌套(2026-07-12):任意深度父子链合法,只防自指/成环(环会让整棵子树隐身);断链孤儿不动
  {
    const byId = new Map();
    for (const t of (s.tasks || [])) if (t && t.id) byId.set(t.id, t);
    for (const t of (s.tasks || [])) {
      if (!t || !t.parentTaskId) continue;
      if (t.parentTaskId === t.id) { t.parentTaskId = null; continue; }
      const seen = new Set([t.id]);
      let p = byId.get(t.parentTaskId);
      while (p) {
        if (seen.has(p.id)) { t.parentTaskId = null; break; }   // 成环 → 切断这条链
        seen.add(p.id);
        p = p.parentTaskId ? byId.get(p.parentTaskId) : null;
      }
    }
  }
  // 子任务 projectId 级联(2026-07-11 #5):与 dashboard 同款,改归属瞬间级联 + 存量自愈
  {
    const byId = new Map();
    for (const t of (s.tasks || [])) if (t && t.id) byId.set(t.id, t);
    // 多级嵌套:级联到收敛(深链上父级先变、子级下一趟才跟)
    for (let pass = 0; pass < 12; pass++) {
      let changed = false;
      for (const t of (s.tasks || [])) {
        if (!t || !t.parentTaskId) continue;
        const parent = byId.get(t.parentTaskId);
        if (parent && t.projectId !== parent.projectId) { t.projectId = (parent.projectId == null ? null : parent.projectId); changed = true; }
      }
      if (!changed) break;
    }
  }
  for (const ev of (s.events || [])) fix(ev, false);
  for (const p of (s.projects || [])) {
    if (!p) continue;
    if (!p.name && p.title) p.name = p.title;
    if (p.archived === undefined) p.archived = false;
  }
}

function pushState(opts) {
  if (applyingRemote || !uid) return;
  try { _normalizeEntitiesLightM(state); } catch (_) {}
  try { _tombAutoDiffM(state); } catch (_) {}
  // 安全闸:第一次 pull 没成功 → 严禁 push(否则会用空 state 覆盖云端真实数据)
  if (!_initialPullOk) {
    if (_bootedFromSnapshot) {
      // 本地快照已经出画面,但首次 pull(3MB,4~6 秒)还在飞。改动先留在内存 state 里,
      // 等 pull 落地后走 additive merge 推联合集 —— 铁律 7:挡下的操作必须补做,不许静默丢
      _snapDirty = true;
      setSync('syncing', '同步中…');
      return;
    }
    console.warn('[push blocked] initial pull not ok — refusing to push (data protection)');
    setSync('error', '云端未拉取成功,push 已锁定保护数据');
    return;
  }
  // 骤降检测:任务数从 N 突然降到 < N-5(或一半)→ 拒绝 push,要用户手动确认
  const nowCount = (state && state.tasks ? state.tasks.length : 0);
  const confirmedCleanup = opts?.cleanupBeforeCount === _lastKnownGoodTaskCount && opts?.cleanupRemovedCount === _lastKnownGoodTaskCount - nowCount;
  if (_lastKnownGoodTaskCount > 5 && nowCount < _lastKnownGoodTaskCount - 5 && !confirmedCleanup) {
    const ok = confirm(`⚠️ 任务数从 ${_lastKnownGoodTaskCount} 骤降到 ${nowCount},可能误删?\n点确定继续推送(覆盖云端),点取消保护数据。`);
    if (!ok) {
      console.warn('[push blocked by user] task count drop', _lastKnownGoodTaskCount, '->', nowCount);
      setSync('error', '已取消推送(防误删)');
      return;
    }
  }
  // 关键:_cloudUpdatedAt 同步 bump,不要等防抖 — 否则在防抖窗口(0~1s)内 watcher
  // 收到旧云端 snapshot 时,localTs 还是旧值,会被误判为"远端较新"而覆盖本地刚改的字段
  // (如:模块标题改了但还没 push,watcher 把还没同步的旧云端推回来,标题被复原)
  state._cloudUpdatedAt = Math.max(Date.now(), (+state._cloudUpdatedAt || 0) + 1);   // 单调递增防时钟偏移
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(_performPush, 1000);
}
// 真正执行云端写入(pushState 防抖后调,或 flushPendingPush 立即调)
// 失败自动重试,最多 3 次,指数退避 — 防一次网络抖动就把这次改动丢掉
async function _performPush(attempt) {
  attempt = attempt || 0;
  pushTimer = null;
  if (applyingRemote || !uid || !_initialPullOk) return;
  try {
    setSync('syncing', '同步中…');
    lastPushAt = Date.now();
    // 关键: 手机端永远不要 push currentSession 字段
    //   手机端不跟踪专注计时, 这字段只是 pull 回来的 stale snapshot,
    //   一旦 push 上去, tray watcher 会把活的 currentSession 用旧值覆盖,
    //   用户停止专注时 finalize 算出的 duration 就变成 0 / 几秒 (4m → 0m bug 元凶之一)
    const _payload = Object.assign({}, state, { currentSession: null });
    const res = await tcbApp.callFunction({ name: 'syncState', data: { action: 'push', docId: uid, state: _payload } });
    const r = res && res.result;
    if (!r || r.ok !== true) {
      // 防清空闸门拒写 → 盲目重试同一份残缺 state 只会永远被拦(该设备从此推不上任何改动)。
      // 自愈:拉云端完整数据 → additive merge 进本地 → 推联合集(只多不少,闸门放行)。
      if (r && r.blocked) {
        console.warn('[push] 被服务端闸门拦下(' + (r.detail || r.error) + ')→ 自愈:拉云端合并再推');
        setSync('syncing', '云端数据更完整,合并中…');
        try {
          const pres = await tcbApp.callFunction({ name: 'syncState', data: { action: 'pull', docId: uid } });
          const remote = pres && pres.result && pres.result.ok ? pres.result.state : null;
          if (remote) {
            try { _mergeRemoteAdditive(remote); } catch (_) {}
            state._cloudUpdatedAt = Math.max(Date.now(), (+state._cloudUpdatedAt || 0) + 1, (+remote._cloudUpdatedAt || 0) + 1);
            renderAll();
            pushTimer = setTimeout(() => _performPush(0), 500);   // 推联合集
          }
        } catch (e2) { console.warn('[push] blocked 自愈失败', e2); setSync('error', '同步被保护闸拦下,合并失败'); }
        return;
      }
      throw new Error((r && r.error) || '云函数返回失败');
    }
    if (r.sizeNotice) setSync('synced', r.sizeNotice);
    _lastKnownGoodTaskCount = (state.tasks || []).length;  // push 成功后更新基准
    if (!r.sizeNotice) setSync('synced', '已同步');
    _saveSummariesBackupLS();   // push 成功 → 把最近 summaries 落地一份, 万一云端被覆盖能恢复
  } catch (e) {
    const errMsg = (e && (e.message || e.code || String(e))) || '未知';
    console.error('[push error attempt ' + attempt + ']', e);
    if (attempt < 3 && !pushTimer) {
      const delay = 3000 * (attempt + 1);
      setSync('syncing', '同步失败,' + (delay / 1000) + ' 秒后重试…');
      pushTimer = setTimeout(() => _performPush(attempt + 1), delay);
    } else {
      setSync('error', '同步失败:' + errMsg);
    }
  }
}
// 立刻把防抖窗口里待推送的本地改动推上去(watcher 检测到并发远端写入时调)
// 会重新 bump _cloudUpdatedAt,确保本地这次写入的时间戳压过并发远端,避免被覆盖
function flushPendingPush() {
  if (!pushTimer) return;
  clearTimeout(pushTimer);
  pushTimer = null;
  if (applyingRemote || !uid || !_initialPullOk) return;
  state._cloudUpdatedAt = Math.max(Date.now(), (+state._cloudUpdatedAt || 0) + 1);   // 单调递增防时钟偏移
  _performPush();
}
let _pullInflight = false;
async function pullStateOnce() {
  // 本地有还没推上去的改动 → 别拉远端覆盖,先把本地 flush 上去
  if (pushTimer) { flushPendingPush(); return; }
  if (_pullInflight) return;   // 同一时刻只允许一个 pull 在飞,防止并发拉两份大 payload 双倍解析内存
  _pullInflight = true;
  // 关键: 记录 await 开始前的 localTs。await 期间用户可能点东西触发 pushState,
  // 把 state._cloudUpdatedAt bump 到 now。如果用 await 后的 localTs 判定"远端更新与否",
  // 会误以为本地更新, 然后用 stale local push 覆盖云端真实数据 — 这是"跨设备笔记消失"bug 的根因
  const localBefore = state && state._cloudUpdatedAt || 0;
  try {
    const res = await tcbApp.callFunction({ name: 'syncState', data: { action: 'pull', docId: uid } });
    const r = res && res.result;
    const remote = (r && r.ok) ? r.state : null;
    if (!remote) return;
    const remoteTs = remote._cloudUpdatedAt || 0;
    // await 期间产生了本地改动:不能 flush stale local 盖掉远端新内容,
    // 而是把远端 additive merge 进 local,再让 flushPendingPush 推合并后的完整 state
    if (pushTimer) {
      if (remoteTs > localBefore) {
        console.warn('[pull] await 期间本地有改动 + 远端更新 — additive merge, 再 flush');
        try { _mergeRemoteAdditive(remote); } catch (e) { console.warn('[pull] merge fail', e); }
      }
      flushPendingPush();
      return;
    }
    if (remoteTs > localBefore) {
      _applyRemoteSnapshot(remote);
    } else if (remote) {
      // 哪怕没更新也算云端可达
      _initialPullOk = true;
      // 「较旧」的远端也可能带对端新条目(时钟偏移/并发写;watcher 断线期间这是唯一接收通道)
      // → 静默并集,不 push(下次任何 push 自然带上)。审计 2026-07-11 补。
      if (remoteTs && remoteTs < localBefore) {
        try { if (_mergeRemoteAdditive(remote)) renderAll(); } catch (_) {}
      }
    }
  } catch (_) {}
  finally { _pullInflight = false; }
}
// 手动下拉刷新 — 强制从云拉一次,用任务指纹比较判断有无变化
// (不再依赖 _cloudUpdatedAt — 桌面 push 不一定更新这个字段;用户手动触发就是要拉)
function _stateFingerprint(s) {
  if (!s || !Array.isArray(s.tasks)) return '0';
  const parts = [];
  parts.push('t' + s.tasks.length);
  for (const t of s.tasks) {
    const ocs = Array.isArray(t.completedOccurrences) ? t.completedOccurrences.length : 0;
    const reps = (t.schedules || []).map(x => x && x.repeat || '').join(',');
    parts.push(`${t.id}:${t.done?1:0}:${ocs}:${reps}:${t.start||0}:${t.end||0}:${t.title||''}`);
  }
  parts.push('p' + (s.projects||[]).length);
  parts.push('e' + (s.events||[]).length);
  return parts.join('|');
}
let _lastSyncErrorMsg = '';
async function manualPullState() {
  _lastSyncErrorMsg = '';
  if (!tcbApp) { _lastSyncErrorMsg = 'tcbApp 未就绪'; return 'no-cloud'; }
  if (!uid) { _lastSyncErrorMsg = '未登录(uid 为空)'; return 'no-cloud'; }
  // 本地有还没推上去的改动 → 先 flush 上去再说,别让下拉刷新拉回旧数据盖掉
  if (pushTimer) { flushPendingPush(); _lastSyncErrorMsg = ''; return 'no-change'; }
  try {
    const res = await tcbApp.callFunction({ name: 'syncState', data: { action: 'pull', docId: uid } });
    const r = res && res.result;
    if (!r) { _lastSyncErrorMsg = '云函数无返回'; return 'error'; }
    if (r.ok === false) { _lastSyncErrorMsg = r.error || 'fn ok=false'; return 'error'; }
    const remote = r.state || null;
    if (!remote) { _lastSyncErrorMsg = '云端无 state'; return 'no-change'; }
    if (pushTimer) { flushPendingPush(); return 'no-change'; }   // await 期间又产生了本地改动
    const before = _stateFingerprint(state);
    // 下拉刷新 = 用户要求强拉云端;但若本地 ts 更新(比如之前 push 三连败,云端其实落后),
    // 直接整份覆盖会无提示回滚本地改动 → 覆盖后把旧本地 additive merge 回来并推联合集(审计 2026-07-11)
    const prevLocal = state;
    const prevTs = (state && state._cloudUpdatedAt) || 0;
    const remoteTs2 = (remote && remote._cloudUpdatedAt) || 0;
    applyingRemote = true;
    state = sanitizeState(window.PSFood.preserve(remote, state));
    try { _tombSyncBaselineM(state); } catch (_) {}   // 整份替换不算本机删除(墓碑差分基线重置)
    applyingRemote = false;
    if (prevTs > remoteTs2 && prevLocal) {
      try { if (_mergeRemoteAdditive(prevLocal)) { pushState(); } } catch (_) {}
    }
    _initialPullOk = true;
    _lastKnownGoodTaskCount = (state.tasks || []).length;
    applyAllAppearance();
    renderAll();
    const after = _stateFingerprint(state);
    return (before !== after) ? 'updated' : 'no-change';
  } catch (e) {
    _lastSyncErrorMsg = (e && (e.message || e.code || String(e))) || 'unknown';
    console.warn('[pull-refresh]', e);
    return 'error';
  }
}

function emptyState() {
  return {
    folders: [], projects: [], taskLists: [], tasks: [],
    events: [], sessions: [], tags: [], smartLists: [], templates: [],
    summaries: [], summaryTags: [], summaryDayModules: {},
    concepts: [],   // Obsidian-style [[xxx]] 双向链接 (2026-05-27)
    meditationSessions: [],   // 冥想计时记录 (Kayu 2026-05-28) — 跟 sessions (专注) 分开存
    settings: {}, currentSession: null,
  };
}
// sanitize 时如果发现需要 backfill 字段,把这个标志置 true,bindCloud 会触发一次 push 让云端自愈
let _stateNeedsBackfillPush = false;

function sanitizeState(s) {
  const e = emptyState();
  const arr = (v) => Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : []);
  const settings = (s.settings && typeof s.settings === 'object' && !Array.isArray(s.settings)) ? { ...s.settings } : {};
  if (settings.calShowDone      === undefined) settings.calShowDone      = true;
  if (settings.calShowFocus     === undefined) settings.calShowFocus     = true;
  if (settings.calShowAllRepeat === undefined) settings.calShowAllRepeat = true;
  if (settings.calColorMode     === undefined) settings.calColorMode     = 'project';
  if (settings.calMergeGapMin   === undefined) settings.calMergeGapMin   = 15;
  if (!Array.isArray(settings.mobileTabOrder))  settings.mobileTabOrder  = ['tasks','calendar','stats','timer','settings'];
  if (!Array.isArray(settings.mobileTabHidden)) settings.mobileTabHidden = [];

  // task / event 缺字段 backfill — 让旧版 mobile 创建的 task 也能通过桌面 4576 行的严格 === null 过滤
  const tasks = arr(s.tasks);
  let dirty = false;
  for (const t of tasks) {
    if (t.parentTaskId  === undefined) { t.parentTaskId  = null; dirty = true; }
    if (t.parentEventId === undefined) { t.parentEventId = null; dirty = true; }
    if (!Array.isArray(t.schedules)) {
      // 从 legacy 字段同步生成 schedules[0]
      if (t.start) {
        t.schedules = [{
          id: 'sl-' + Math.random().toString(36).slice(2, 10),
          kind: (t.end && t.end > t.start + 60000) ? 'range' : 'date',
          start: t.start, end: t.end || undefined,
          allDay: !!t.allDay, repeat: 'none', reminderOffset: null,
        }];
      } else {
        t.schedules = [];
      }
      dirty = true;
    }
    if (!Array.isArray(t.completedOccurrences)) { t.completedOccurrences = []; dirty = true; }
    if (t.kanbanColumn === undefined) { t.kanbanColumn = null; dirty = true; }
    if (t.order === undefined) { t.order = null; dirty = true; }
    if (!Array.isArray(t.tags)) { t.tags = []; dirty = true; }
    if (!Array.isArray(t.images)) { t.images = []; dirty = true; }
    // 重复任务:历史 t.done=true 残留 → 转成 occurrence-level 完成,t.done 清回 false
    // (对齐桌面 main.js:1131 的迁移)
    const isRecurring = (t.schedules || []).some(s => s && s.repeat && s.repeat !== 'none');
    if (t.done && isRecurring) {
      const sched = (t.schedules || []).find(s => s && s.start && s.repeat && s.repeat !== 'none');
      if (sched && t.doneAt) {
        // 走 occurrence 序列,找最后一个 ≤ doneAt 的实例
        let occ = new Date(sched.start);
        if (sched.repeat === 'workday' && (occ.getDay() === 0 || occ.getDay() === 6)) {
          do { occ.setDate(occ.getDate() + 1); } while (occ.getDay() === 0 || occ.getDay() === 6);
        }
        let lastOcc = null, safety = 5000;
        while (safety-- > 0 && occ.getTime() <= t.doneAt) {
          lastOcc = occ.getTime();
          const next = new Date(occ);
          if (sched.repeat === 'daily') next.setDate(next.getDate() + 1);
          else if (sched.repeat === 'weekly') next.setDate(next.getDate() + 7);
          else if (sched.repeat === 'monthly') next.setMonth(next.getMonth() + 1);
          else if (sched.repeat === 'workday') {
            do { next.setDate(next.getDate() + 1); } while (next.getDay() === 0 || next.getDay() === 6);
          } else break;
          occ = next;
        }
        if (lastOcc != null && !t.completedOccurrences.includes(lastOcc)) {
          t.completedOccurrences.push(lastOcc);
          t.completedOccurrences.sort((a, b) => a - b);
        }
      }
      t.done = false;
      t.doneAt = null;
      dirty = true;
    }
  }
  const events = arr(s.events);
  for (const ev of events) {
    if (!Array.isArray(ev.schedules)) {
      if (ev.start) {
        ev.schedules = [{
          id: 'sl-' + Math.random().toString(36).slice(2, 10),
          kind: (ev.end && ev.end > ev.start + 60000) ? 'range' : 'date',
          start: ev.start, end: ev.end || undefined,
          allDay: !!ev.allDay, repeat: 'none', reminderOffset: null,
        }];
      } else {
        ev.schedules = [];
      }
      dirty = true;
    }
    if (!Array.isArray(ev.tags)) { ev.tags = []; dirty = true; }
  }
  if (dirty) _stateNeedsBackfillPush = true;

  // 摘要笔记 + 标签库 + 按天的模块(对齐桌面 main.js 的 schema)
  const summaries = arr(s.summaries);
  for (const sum of summaries) {
    if (!Array.isArray(sum.tags))    sum.tags    = [];
    if (!Array.isArray(sum.images))  sum.images  = [];
    if (typeof sum.note !== 'string') sum.note   = '';
    if (typeof sum.title !== 'string') sum.title = '';   // 概要 (2026-05-27)
    if (!sum.createdAt) sum.createdAt = sum.updatedAt || Date.now();
    if (!sum.updatedAt) sum.updatedAt = sum.createdAt;
    if (sum.modules) delete sum.modules;
  }
  // summaryTags 形状: [{name,pinned,color,order}]。手机/tray 老代码可能推过纯 string,
  // 一旦混入 dashboard 侧栏 t.name.startsWith() 整个 section 进不去 → 这里统一规范化
  const _rawSumTags = arr(s.summaryTags);
  const summaryTags = (() => {
    const seen = new Set();
    const out = [];
    let maxOrder = 0;
    for (const t of _rawSumTags) {
      if (typeof t === 'string') {
        const nm = t.trim();
        if (!nm || seen.has(nm)) continue;
        seen.add(nm); maxOrder += 100;
        out.push({ name: nm, pinned: false, color: '', order: maxOrder });
      } else if (t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim()) {
        const nm = t.name.trim();
        if (seen.has(nm)) continue;
        seen.add(nm);
        if (typeof t.order === 'number' && t.order > maxOrder) maxOrder = t.order;
        out.push({
          name: nm,
          pinned: !!t.pinned,
          color: typeof t.color === 'string' ? t.color : '',
          order: typeof t.order === 'number' ? t.order : (maxOrder += 100, maxOrder),
        });
      }
    }
    return out;
  })();
  // 概念库 — Obsidian 风格 [[xxx]] 双向链接 (2026-05-27)
  const concepts = arr(s.concepts);
  for (const c of concepts) {
    if (!Array.isArray(c.aliases)) c.aliases = [];
    if (typeof c.description !== 'string') c.description = '';
  }
  const summaryDayModules = (s.summaryDayModules && typeof s.summaryDayModules === 'object' && !Array.isArray(s.summaryDayModules)) ? s.summaryDayModules : {};
  for (const k of Object.keys(summaryDayModules)) {
    if (!Array.isArray(summaryDayModules[k])) summaryDayModules[k] = [];
    for (const m of summaryDayModules[k]) {
      if (!Array.isArray(m.entries)) m.entries = [];
    }
  }
  // 文件夹补 kind 字段 — 老数据没设的视为 'project' 文件夹
  const _folders = arr(s.folders);
  for (const f of _folders) {
    if (!f.kind) f.kind = 'project';
  }

  return {
    ...e, ...s,
    folders: _folders, projects: arr(s.projects), taskLists: arr(s.taskLists),
    tasks, events, sessions: arr(s.sessions),
    tags: arr(s.tags), smartLists: arr(s.smartLists), templates: arr(s.templates),
    summaries, summaryTags, summaryDayModules,
    concepts,
    meditationSessions: arr(s.meditationSessions),   // 冥想计时记录 (Kayu 2026-05-28)
    settings,
  };
}

// 是否子任务(挂在父任务下,不应该在顶级清单里平铺)
function _isChildTask(t) { return !!(t && (t.parentTaskId || t.parentEventId)); }
function _topLevelTasks(arr) { return (arr || []).filter(t => !_isChildTask(t)); }

// ===== 当前清单解析 =====
function getCurrentList() {
  if (!state) return { title: '任务', tasks: [], project: null };
  const { selectedKind, selectedId } = ui;
  if (selectedKind === 'smart-list' && selectedId === SHOPPING_LIST_ID_M) {
    // 购物清单(2026-09-08):账本消耗品的清单化视图,不需要开账本 tab
    return { title: '购物清单', tasks: [], project: null, kind: 'shopping' };
  }
  if (selectedKind === 'smart-list') {
    const sl = (state.smartLists || []).find(x => x.id === selectedId);
    if (!sl) return { title: '所有任务', tasks: _topLevelTasks((state.tasks || []).filter(t => !t.archived)), project: null, kind: 'smart-list-fallback' };
    return { title: sl.name || '智能清单', tasks: _topLevelTasks(smartListTasks(sl)), events: smartListEvents(sl), projects: smartListProjects(sl), project: null, kind: 'smart-list', smartList: sl };
  }
  if (selectedKind === 'tag') {
    return { title: '#' + selectedId, tasks: _topLevelTasks(state.tasks.filter(t => Array.isArray(t.tags) && t.tags.includes(selectedId))), project: null, kind: 'tag', tag: selectedId };
  }
  if (selectedKind === 'project') {
    const p = state.projects.find(x => x.id === selectedId);
    if (!p) return { title: '任务', tasks: [], project: null };
    return { title: p.name || '未命名', tasks: _topLevelTasks(state.tasks.filter(t => t.projectId === selectedId)), project: p, kind: 'project' };
  }
  if (selectedKind === 'folder') {
    const f = state.folders.find(x => x.id === selectedId);
    if (!f) return { title: '任务', tasks: [], project: null };
    const projIds = state.projects.filter(p => p.folderId === selectedId).map(p => p.id);
    return { title: f.name || '未命名文件夹', tasks: _topLevelTasks(state.tasks.filter(t => projIds.includes(t.projectId))), project: null, folder: f, kind: 'folder' };
  }
  // fallback:显示所有未归档任务
  return { title: '所有任务', tasks: _topLevelTasks((state.tasks || []).filter(t => !t.archived)), project: null, kind: 'smart-list-fallback' };
}
function taskHitDate(t, a, b) {
  if (t.archived) return false;
  if (t.dueAt && t.dueAt >= a && t.dueAt <= b) return true;
  if (t.start) {
    const e = t.end || t.start;
    if (t.start <= b && e >= a) return true;
  }
  return false;
}
function projectOf(t) { if (!t || !t.projectId) return null; return state.projects.find(p => p.id === t.projectId) || null; }

// ===== 智能清单 filter(从桌面端 _sl* 系列简化移植,只关心 task)=====
function _slMatchesSource(item, sources, kind) {
  if (!sources || sources.length === 0) return true;
  for (const src of sources) {
    if (src === 'unsorted') {
      if (kind === 'project') { if (!item.folderId) return true; }
      else                    { if (!item.projectId) return true; }
      continue;
    }
    if (typeof src === 'string' && src.startsWith('folder:')) {
      const fid = src.slice(7);
      if (kind === 'project') { if (item.folderId === fid) return true; }
      else {
        const proj = state.projects.find(p => p.id === item.projectId);
        if (proj && proj.folderId === fid) return true;
      }
      continue;
    }
    // 直接 id:项目比自己的 id,任务/事件比 projectId
    if (kind === 'project') { if (item.id === src) return true; }
    else                    { if (item.projectId === src) return true; }
  }
  return false;
}
function _slDateWindow(filter) {
  const today = startOfDay(new Date()).getTime();
  if (filter === 'today')    return [today, endOfDay(new Date(today)).getTime()];
  if (filter === 'tomorrow') return [today + 86400000, today + 86400000*2 - 1];
  if (filter === 'week')     return [startOfWeek(new Date(today)).getTime(), startOfWeek(new Date(today)).getTime() + 7*86400000 - 1];
  if (filter && typeof filter === 'object' && filter.from) return [filter.from, filter.to || (filter.from + 86400000 - 1)];
  return null;
}
// 智能清单「日期窗口」命中 — 逐天调用 expandItemOccurrencesInDay(与日历/计时小部件同源),
// 覆盖重复任务的 occurrence。修:之前 taskHitDate 只看 flat start/end/dueAt,重复任务(日期在
// schedules[] 里、flat start 是过去锚点)在「今日/本周/本月」窗口全漏(2026-07-04 Kayu:今日清单空)
function _slItemHitsWindow(item, winStart, winEnd) {
  for (let d = startOfDay(new Date(winStart)).getTime(); d <= winEnd; d += 86400000) {
    const dEnd = d + 86400000;
    if (expandItemOccurrencesInDay(item, d, dEnd).length) return true;
    // dueAt-only(无 start / 无 schedule)
    if (!item.start && item.dueAt != null && item.dueAt >= d && item.dueAt < dEnd) return true;
  }
  return false;
}
function _slMatchesDate(item, filter, kind) {
  if (!filter || filter === 'any') return true;
  // 项目用 dueStart/dueEnd,任务/事件用 start/end
  const start = (kind === 'project') ? (item.dueStart || null) : (item.start || null);
  const end   = (kind === 'project') ? (item.dueEnd   || null) : (item.end   || null);
  const dueAt = (kind === 'project') ? null : (item.dueAt || null);
  const hasSched = (item.schedules || []).some(s => s && typeof s.start === 'number');
  if (filter === 'none')    return !start && !end && !dueAt && !hasSched;
  if (filter === 'overdue') {
    if (item.done) return false;
    const e = end || start || dueAt;
    return e != null && e < Date.now();
  }
  if (filter === 'recurring') return _isRecurringTask(item);   // 项目无 schedule → false
  let win;
  if (filter === 'month') {                                  // 对齐桌面「本月」
    win = [startOfMonth(new Date()).getTime(), addMonths(startOfMonth(new Date()), 1).getTime() - 1];
  } else {
    win = _slDateWindow(filter);
  }
  if (!win) return true;
  if (kind === 'project') {
    // 项目按 dueStart/dueEnd 覆盖窗口(项目无 schedule / occurrence)
    if (start == null && end == null) return false;
    const s = start || end, e = end || start;
    return s <= win[1] && e >= win[0];
  }
  return _slItemHitsWindow(item, win[0], win[1]);
}
function _slMatchesKeyword(t, keyword) {
  if (!keyword) return true;
  const k = String(keyword).trim().toLowerCase();
  if (!k) return true;
  return String(t.title || t.name || '').toLowerCase().includes(k);   // 项目用 name
}
function _slMatchesType(types, kind) {
  if (!types || types.length === 0 || types.includes('all')) return true;
  return types.includes(kind || 'task');
}
function smartListTasks(sl) {
  const f = sl.filters || {};
  if (!_slMatchesType(f.types, 'task')) return [];
  const tagFilter = Array.isArray(f.tags) ? f.tags : [];
  return (state.tasks || []).filter(t => {
    if (t.archived) return false;
    if (t.parentTaskId) return false;   // 只看顶级任务(对齐桌面 collectSmartListItems + 计时小部件)
    if (tagFilter.length && !tagFilter.some(tg => (t.tags || []).includes(tg))) return false;
    return _slMatchesSource(t, f.sources, 'task')
        && _slMatchesDate(t, f.date, 'task')
        && _slMatchesKeyword(t, f.keyword);
  });
}
// 智能清单里的事件 / 项目(对齐桌面 collectSmartListItems 返回 {tasks, events, projects})
function smartListEvents(sl) {
  const f = sl.filters || {};
  if (!_slMatchesType(f.types, 'event')) return [];
  const tagFilter = Array.isArray(f.tags) ? f.tags : [];
  return (state.events || []).filter(e => {
    if (e.archived) return false;
    if (tagFilter.length && !tagFilter.some(tg => (e.tags || []).includes(tg))) return false;
    return _slMatchesSource(e, f.sources, 'event')
        && _slMatchesDate(e, f.date, 'event')
        && _slMatchesKeyword(e, f.keyword);
  });
}
function smartListProjects(sl) {
  const f = sl.filters || {};
  if (!_slMatchesType(f.types, 'project')) return [];
  const tagFilter = Array.isArray(f.tags) ? f.tags : [];
  return (state.projects || []).filter(p => {
    if (p.archived) return false;
    if ((p.kind || 'project') === 'tasklist') return false;   // 任务清单是容器,本身不算 item
    if (tagFilter.length && !tagFilter.some(tg => (p.tags || []).includes(tg))) return false;
    return _slMatchesSource(p, f.sources, 'project')
        && _slMatchesDate(p, f.date, 'project')
        && _slMatchesKeyword(p, f.keyword);
  });
}

// 底部 tab 注册表
const TAB_DEFS = {
  tasks:    { label: '任务', icon: 'ico-folder' },
  works:    { label: '项目', icon: 'ico-image' },
  calendar: { label: '日历', icon: 'ico-calendar' },
  summary:  { label: '摘要', icon: 'ico-pencil' },
  ledger:   { label: '账本', icon: 'ico-wallet' },
  food: { label: '饮食', icon: 'ico-food' },
  stats:    { label: '统计', icon: 'ico-history' },
  timer:    { label: '冥想', icon: 'ico-clock' },
  settings: { label: '设置', icon: 'ico-settings' },
};
function getMobileTabOrder() {
  const known = Object.keys(TAB_DEFS);
  const saved = (state && state.settings && state.settings.mobileTabOrder) || [];
  const filtered = saved.filter(id => known.includes(id) && id !== 'settings');
  // 把 known 中没有出现在 saved 的 tab(未来新加的)追加到末尾(settings 前)
  for (const id of known) if (id !== 'settings' && !filtered.includes(id)) filtered.push(id);
  filtered.push('settings'); // settings 永远固定最右
  return filtered;
}
function getMobileTabHiddenSet() {
  const arr = (state && state.settings && state.settings.mobileTabHidden) || [];
  const set = new Set(arr.filter(id => id !== 'settings')); // settings 不可隐藏
  return set;
}
function getVisibleMobileTabs() {
  const hidden = getMobileTabHiddenSet();
  return getMobileTabOrder().filter(id => !hidden.has(id));
}

// 默认标签色板(同桌面端 main.js TAG_COLORS)
const TAG_COLORS = ['#4cc26a','#e8a04a','#5aa6e8','#c66e5c','#8b6d8e','#5a8472','#d9a35a','#3f6b7c'];
function colorOfTag(tag) {
  const meta = (state && state.settings && Array.isArray(state.settings.tags))
    ? state.settings.tags.find(t => t && t.name === tag) : null;
  if (meta && meta.color) return meta.color;
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}
// 日历上某 task/event 显示什么颜色 — 受 state.settings.calColorMode 影响
function colorOfCalItem(item) {
  if (!item) return null;
  const byTag = state && state.settings && state.settings.calColorMode === 'tag';
  if (byTag && Array.isArray(item.tags) && item.tags.length) return colorOfTag(item.tags[0]);
  if (item.color) return item.color;
  const proj = projectOf(item);
  return proj && proj.color || null;
}

// ===== 渲染主入口 =====
// 跨 renderAll 保留 view scroll 位置 — 否则云端 watcher 一来 / 折叠区一开关,
// 用户在长 timeline / 长任务列表的滚动位置就被 reset 到 0, 体感"反复上拉视图"
//   key 设计: tab + 当前选中的清单/项目 id, 切换视图自然清零
//   只在同 key 下复用; 用户切 tab 或切清单时不会拿别的视图的位置乱填
const _viewScrollMemo = new Map();
function _viewScrollKey() {
  const sel = (ui.tab === 'tasks') ? ((ui.selectedKind || '') + ':' + (ui.selectedId || '')) : '';
  return ui.tab + '|' + sel;
}
function renderAll() {
  if (!state) return;
  const _renderT0 = Date.now();
  // 当前 tab 被隐藏了 → 自动切到第一个可见的
  const visible = getVisibleMobileTabs();
  if (!visible.includes(ui.tab)) ui.tab = visible[0] || 'tasks';
  // 渲染前保存当前 view.scrollTop (按当前视图 key 记)
  const _scrollKeyBefore = _viewScrollKey();
  const _viewEl = $('view');
  if (_viewEl) _viewScrollMemo.set(_scrollKeyBefore, _viewEl.scrollTop || 0);
  try { applyTheme(); }   catch (e) { psLog('ERR', 'applyTheme throw', e); }
  try { renderTabBar(); } catch (e) { psLog('ERR', 'renderTabBar throw', e); }
  try { renderTopbar(); } catch (e) { psLog('ERR', 'renderTopbar throw', e); }
  try {
    const _tt0 = Date.now();
    renderTab(ui.tab);
    const _tEl = Date.now() - _tt0;
    if (_tEl > 200) psLog('WARN', 'renderTab slow tab=' + ui.tab, _tEl + 'ms');
  } catch (e) {
    psLog('ERR', 'renderTab throw tab=' + ui.tab, e);
    throw e;   // 让 _applyRemoteSnapshot / bindCloud 的 catch 接住
  }
  // 渲染完恢复 view.scrollTop — 用户刚改的 key 才生效, 不会拿别的视图的位置乱填
  // 关键: 立刻同步写 + rAF 再写一次. 同步写让画面不出现"先回顶再跳"的闪烁;
  // rAF 兜底是因为如果新内容里有云图懒加载, 第一次写 scrollTop 可能被 clamp 到当时的短 scrollHeight
  const _scrollKeyAfter = _viewScrollKey();
  if (_viewEl && _scrollKeyBefore === _scrollKeyAfter) {
    const _saved = _viewScrollMemo.get(_scrollKeyAfter);
    if (_saved != null && _saved > 0) {
      _viewEl.scrollTop = _saved;
      requestAnimationFrame(() => {
        const v2 = $('view');
        if (v2 && _viewScrollKey() === _scrollKeyAfter && Math.abs((v2.scrollTop || 0) - _saved) > 4) {
          v2.scrollTop = _saved;
        }
      });
    }
  }
  if ($('drawer-nav').classList.contains('open')) {
    try { renderDrawerNav(); } catch (e) { psLog('ERR', 'renderDrawerNav throw', e); }
  }
  if ($('drawer-right') && $('drawer-right').classList.contains('open')) {
    try { renderCalendarSidebar(); } catch (e) { psLog('ERR', 'renderCalendarSidebar throw', e); }
  }
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === ui.tab));
  const activeBar = document.querySelector('.tabbar'), activeTab = activeBar?.querySelector('.tab.active');
  if (activeTab && activeBar.dataset.visibleActiveTab !== ui.tab) {
    activeBar.dataset.visibleActiveTab = ui.tab;
    activeBar.scrollLeft = Math.max(0, activeTab.offsetLeft - (activeBar.clientWidth - activeTab.offsetWidth) / 2);
  }
  const _shopFabHide = ui.tab === 'tasks' && ui.selectedKind === 'smart-list' && ui.selectedId === SHOPPING_LIST_ID_M;
  $('fab').classList.toggle('hidden', _shopFabHide || !(ui.tab === 'tasks' || ui.tab === 'calendar'
    || ui.tab === 'ledger'
    || (ui.tab === 'summary' && summaryState.tab !== 'data')));
  // 引用源剪贴板浮动 chip — 任一界面只要 pendingQuoteSource 存在就显示
  try { _renderQuoteClipboardChip(); } catch (e) { psLog('ERR', 'renderQuoteChip throw', e); }
  const _renderEl = Date.now() - _renderT0;
  if (_renderEl > 300) psLog('WARN', 'renderAll slow', _renderEl + 'ms tab=' + ui.tab);
}
function renderTabBar() {
  const bar = document.querySelector('.tabbar');
  if (!bar) return;
  // 只有 tab 集合变化才重建 DOM — 每次重建会掐掉 active 高亮的 CSS 过渡动画(Kayu 2026-07-25)
  const _sig = getVisibleMobileTabs().join(',');
  if (bar.dataset.tabsSig === _sig) return;
  bar.dataset.tabsSig = _sig;
  bar.innerHTML = getVisibleMobileTabs().map(id => {
    const t = TAB_DEFS[id];
    return `<button class="tab" data-tab="${id}">
      <span class="tab-icon ${t.icon}"></span>
      <span class="tab-label">${esc(t.label)}</span>
    </button>`;
  }).join('');
  bar.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => {
    const newTab = b.dataset.tab;
    // 切到日历 tab(也包括从日历切回日历)→ 重置 cursor 到今天 + 清掉 selected day +
    // 强制 day 模式(用户预期:进日历=看今日的时间轴),不会停在上次浏览的某周某月
    if (newTab === 'calendar') {
      ui.calCursor = Date.now();
      ui.calSelectedDay = null;
      ui.calMode = 'day';
    }
    ui.tab = newTab;
    ui.settingsPage = null;
    saveUI(); renderAll();
    // 切 tab 也顺带拉一次云(防 watcher silent 断线)
    if (typeof pullStateOnce === 'function' && uid) {
      try { pullStateOnce(); } catch (_) {}
    }
  }));
}
function renderTopbar() {
  $('app').classList.toggle('is-calendar', ui.tab === 'calendar');
  const leftBtn = $('topbar-left-btn');
  // 离开日历 tab 时移除 cal-nav-row 类(防止 #topbar-title 被定型成 flex row,影响其它 tab 的标题显示)
  $('topbar-title').classList.remove('cal-nav-row');
  // 重置右上按钮的占位态(账本 tab 用它占位以保证标题居中)
  $('topbar-right-btn').classList.remove('topbar-btn-spacer');
  // 第二个右上按钮默认隐藏 — 只有项目 tab 用(视图切换)
  $('topbar-right-btn2').classList.add('hidden');
  if (ui.tab === 'tasks') {
    // 滴答式:任务 tab 的标题/计数移入内容区大标题(_insertBigTitleM),topbar 只留两侧按钮
    $('topbar-title').innerHTML = '';
    $('topbar-subtitle').textContent = '';
    leftBtn.innerHTML = `<span class="ico-list"></span>`;
    leftBtn.setAttribute('aria-label', '清单');
    leftBtn.classList.remove('hidden');
    // 右上按钮图标要显式重置 — 从摘要(搜索icon)切回来会残留 🔍
    $('topbar-right-btn').innerHTML = `<span class="ico-more"></span>`;
    $('topbar-right-btn').classList.remove('hidden');
  } else if (ui.tab === 'calendar') {
    const c = new Date(ui.calCursor);
    let dateText;
    if (ui.calMode === 'month') dateText = c.getFullYear() === new Date().getFullYear() ? `${c.getMonth()+1}月` : `${c.getFullYear()}年${c.getMonth()+1}月`;
    else if (ui.calMode === 'week') {
      const ws = startOfWeek(c), we = addDays(ws, 6);
      dateText = ws.getFullYear() !== new Date().getFullYear() ? `${ws.getFullYear()}年${ws.getMonth()+1}月` : (ws.getMonth() === we.getMonth() ? `${ws.getMonth()+1}月` : `${ws.getMonth()+1}–${we.getMonth()+1}月`);
    } else dateText = `${c.getMonth()+1} 月 ${c.getDate()} 日`;
    // 顶部标题改成 prev / 中间日期(=回今日按钮) / next 三段式 — 对齐桌面端 < 今天 > UI
    const titleEl = $('topbar-title');
    titleEl.classList.add('cal-nav-row');
    titleEl.innerHTML = `
      <button class="cal-nav-btn" data-action="cal-prev" aria-label="上一${ui.calMode==='month'?'月':ui.calMode==='week'?'周':'日'}"><span class="ico-chevron-left"></span></button>
      <button class="cal-nav-today" data-action="cal-today" aria-label="${esc(dateText)}，回到今天">${esc(dateText)}</button>
      <button class="cal-nav-btn" data-action="cal-next" aria-label="下一${ui.calMode==='month'?'月':ui.calMode==='week'?'周':'日'}"><span class="ico-chevron-right"></span></button>
    `;
    titleEl.querySelector('[data-action="cal-prev"]').onclick = (ev) => { ev.stopPropagation(); calNavigate(-1); };
    titleEl.querySelector('[data-action="cal-next"]').onclick = (ev) => { ev.stopPropagation(); calNavigate(1); };
    titleEl.querySelector('[data-action="cal-today"]').onclick = (ev) => {
      ev.stopPropagation();
      ui.calCursor = Date.now();
      ui.calSelectedDay = null;
      _calScrollMemo.clear();
      saveUI(); renderAll();
    };
    // 日视图副标题显示星期几(原来只是重复视图名「日」,没信息量;Kayu 2026-07-26)
    $('topbar-subtitle').textContent = ui.calMode === 'day' ? ['周日','周一','周二','周三','周四','周五','周六'][c.getDay()] : '';
    // 日历 tab: 左按钮 = 视图切换(显示当前视图字)
    const label = ui.calMode === 'month' ? '月' : (ui.calMode === 'week' ? '周' : '日');
    leftBtn.innerHTML = `<span class="cal-view-switch-pill"><span class="cal-view-switch-label">${esc(label)}</span><span class="ico-chevron-down"></span></span>`;
    leftBtn.setAttribute('aria-label', '视图切换');
    leftBtn.classList.remove('hidden');
    const listBtn = $('topbar-right-btn2');
    listBtn.innerHTML = '<span class="ico-list"></span>';
    listBtn.setAttribute('aria-label', '任务清单');
    listBtn.classList.remove('hidden');
    $('topbar-right-btn').innerHTML = '<span class="ico-more"></span>';
    $('topbar-right-btn').classList.remove('hidden');
  } else if (ui.tab === 'stats') {
    $('topbar-title').textContent = '统计'; $('topbar-subtitle').textContent = '';
    $('topbar-left-btn').classList.add('hidden'); $('topbar-right-btn').classList.add('hidden');
  } else if (ui.tab === 'works') {
    $('topbar-title').textContent = '项目';
    $('topbar-subtitle').textContent = _worksTabSubtitle();
    leftBtn.innerHTML = `<span class="ico-list"></span>`;
    leftBtn.setAttribute('aria-label', '分类');
    leftBtn.classList.remove('hidden');
    // 右上两个按钮:① 视图切换(点击直接在列表/相册间切,无菜单)② 排序(菜单)
    const isGallery = worksState.view === 'gallery';
    const viewBtn = $('topbar-right-btn2');
    viewBtn.innerHTML = `<span class="${isGallery ? 'ico-grid' : 'ico-list'}"></span>`;
    viewBtn.setAttribute('aria-label', isGallery ? '当前相册视图,点击切列表' : '当前列表视图,点击切相册');
    viewBtn.classList.remove('hidden');
    const rightBtn = $('topbar-right-btn');
    rightBtn.innerHTML = `<span class="ico-history"></span>`;
    rightBtn.setAttribute('aria-label', '排序');
    rightBtn.classList.remove('hidden');
  } else if (ui.tab === 'summary') {
    const sumIsData = summaryState.tab === 'data';
    const titleEl = $('topbar-title');
    // 当前筛选的 tag 名 — 在 tag 筛选下显示 #xxx 替代 "摘要" (Kayu 2026-05-27)
    let label = sumIsData ? '数据' : '摘要';
    const f = summaryState.filter || 'all';
    if (!sumIsData && f.startsWith('tag:')) {
      const tg = f.slice(4);
      if (tg) label = '#' + tg;
    }
    // 标题可点 → 切换 摘要 / 数据
    titleEl.innerHTML = `<button class="topbar-title-switch" data-action="summary-toggle-mode">${esc(label)}<span class="ico-chevron-down topbar-title-chev"></span></button>`;
    const tsw = titleEl.querySelector('[data-action="summary-toggle-mode"]');
    if (tsw) tsw.onclick = (ev) => {
      ev.stopPropagation();
      summaryState.tab = sumIsData ? 'summary' : 'data';
      renderAll();
    };
    $('topbar-subtitle').textContent = '';
    if (sumIsData) {
      leftBtn.classList.add('hidden');
      $('topbar-right-btn').classList.add('hidden');
    } else {
      leftBtn.innerHTML = `<span class="ico-list"></span>`;
      leftBtn.setAttribute('aria-label', '标签');
      leftBtn.classList.remove('hidden');
      const rightBtn = $('topbar-right-btn');
      rightBtn.innerHTML = `<span class="ico-search"></span>`;
      rightBtn.setAttribute('aria-label', '搜索');
      rightBtn.classList.remove('hidden');
      rightBtn.classList.toggle('active', !!summaryState.searchOpen);
    }
  } else if (ui.tab === 'food') {
    renderFoodHeader();
    $('topbar-subtitle').textContent = '';
    leftBtn.classList.add('hidden');
    $('topbar-right-btn').classList.add('hidden');
  } else if (ui.tab === 'ledger') {
    // 顶栏对齐日历:中间 = ‹ 期间日期(点击回本期)›,左上 = 月/季/年 切换 pill
    const lgWord = _ledgerViewWord();
    const titleEl = $('topbar-title');
    titleEl.classList.add('cal-nav-row');
    titleEl.innerHTML = `
      <button class="cal-nav-btn" data-action="lg-prev" aria-label="上一${lgWord}"><span class="ico-chevron-left"></span></button>
      <button class="cal-nav-today" data-action="lg-today">${esc(_ledgerViewLabel())}</button>
      <button class="cal-nav-btn" data-action="lg-next" aria-label="下一${lgWord}"><span class="ico-chevron-right"></span></button>
    `;
    titleEl.querySelector('[data-action="lg-prev"]').onclick = (ev) => { ev.stopPropagation(); _ledgerNav(-1); };
    titleEl.querySelector('[data-action="lg-next"]').onclick = (ev) => { ev.stopPropagation(); _ledgerNav(1); };
    titleEl.querySelector('[data-action="lg-today"]').onclick = (ev) => {
      ev.stopPropagation();
      const d = new Date();
      ledgerMState.monthTs = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      renderAll();
    };
    $('topbar-subtitle').textContent = lgWord;
    const lgViewLabel = ledgerMState.view === 'year' ? '年' : (ledgerMState.view === 'quarter' ? '季' : '月');
    leftBtn.innerHTML = `<span class="cal-view-switch-pill"><span class="cal-view-switch-label">${esc(lgViewLabel)}</span><span class="ico-chevron-down"></span></span>`;
    leftBtn.setAttribute('aria-label', '账本期间切换');
    leftBtn.classList.remove('hidden');
    // 右上无功能,但保留 40px 占位 — 否则中间日期不居中
    const lgRb = $('topbar-right-btn');
    lgRb.classList.remove('hidden');
    lgRb.classList.add('topbar-btn-spacer');
    lgRb.innerHTML = '';
  } else if (ui.tab === 'settings') {
    const subTitles = { appearance: '外观', system: '系统', templates: '模板', account: '账号', about: '关于' };
    if (ui.settingsPage && subTitles[ui.settingsPage]) {
      $('topbar-title').textContent = subTitles[ui.settingsPage];
      $('topbar-subtitle').textContent = '';
      leftBtn.innerHTML = `<span class="ico-chevron-left"></span>`;
      leftBtn.setAttribute('aria-label', '返回');
      leftBtn.classList.remove('hidden');
      $('topbar-right-btn').classList.add('hidden');
    } else {
      $('topbar-title').textContent = '设置';
      $('topbar-subtitle').textContent = '';
      leftBtn.classList.add('hidden');
      $('topbar-right-btn').classList.add('hidden');
    }
  }
}
// 滴答式大标题 — 任务 tab 的清单名 + 计数放进内容区顶部(topbar 只留按钮)
function _insertBigTitleM(view) {
  if (!view) return;
  const cl = getCurrentList();
  const ico = (cl.project && cl.project.icon)
    ? renderCustomIconHtml(cl.project.icon, 'topbar-title-ico', cl.project.color || '')
    : (cl.folder && cl.folder.icon)
      ? renderCustomIconHtml(cl.folder.icon, 'topbar-title-ico', '')
      : '';
  const undone = cl.tasks.filter(t => !t.done).length;
  const done = cl.tasks.length - undone;
  view.insertAdjacentHTML('afterbegin', `
    <div class="view-bigtitle">
      <div class="view-bigtitle-text">${ico || ''}${esc(cl.title)}</div>
      ${cl.tasks.length ? `<div class="view-bigtitle-sub">${undone} 待办 · ${done} 已完成</div>` : ''}
    </div>`);
}
function renderFoodHeader(){
  if(ui.tab!=='food')return;
  const names={overview:'饮食',recipes:'菜谱',stock:'库存',plan:'排餐',shop:'采购'},current=window.PSFoodUI.getTab();
  const title=$('topbar-title');
  title.innerHTML='<button type="button" class="topbar-title-switch topbar-food-switch" aria-haspopup="menu" aria-expanded="false" aria-controls="popover-body" aria-label="切换饮食板块，当前'+names[current]+'">'+names[current]+'<span class="ico-chevron-down topbar-title-chev" aria-hidden="true"></span></button>';
  title.firstElementChild.onclick=e=>{e.stopPropagation();openFoodSectionMenu(title.firstElementChild);};
}
function openFoodSectionMenu(anchor){
  const tabs=[['overview','概览'],['recipes','菜谱'],['stock','库存'],['plan','排餐'],['shop','采购']],current=window.PSFoodUI.getTab();
  showPopover(tabs.map(([id,label])=>({label,toggle:true,checked:id===current,stateText:id===current?'当前':'',action:()=>{closePopover();window.PSFoodUI.switchTab(id);$('topbar-title').firstElementChild?.focus({preventScroll:true});}})),{anchor});
  anchor.setAttribute('aria-expanded','true');const menu=$('popover-body');menu.dataset.foodMenu='1';menu.setAttribute('role','menu');menu.setAttribute('aria-label','饮食板块');
  menu.querySelectorAll('button').forEach((b,i)=>{b.dataset.foodTab=tabs[i][0];b.setAttribute('role','menuitemradio');b.setAttribute('aria-checked',tabs[i][0]===current);});
  menu.querySelector('[aria-checked=true]')?.focus({preventScroll:true});
  menu.onkeydown=e=>{if(e.isComposing)return;const buttons=[...menu.querySelectorAll('button')],i=buttons.indexOf(document.activeElement);if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closePopover();anchor.focus({preventScroll:true});}else if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length]?.focus();}};
}
function openFoodStockSheet({html,onMount,onClose,titleId}){
  const sheet=$('sheet'),body=$('sheet-body'),anchor=document.activeElement,view=elView();let raf=0;
  const scroll=view.scrollTop,previousOverflow=view.style.overflow,app=$('app'),oldInert=app.inert;
  const fit=()=>{cancelAnimationFrame(raf);raf=requestAnimationFrame(()=>{if(sheet.classList.contains('hidden'))return;const vv=window.visualViewport,h=vv?.height||innerHeight,offset=vv?.offsetTop||0;body.style.bottom=Math.max(0,innerHeight-h-offset)+'px';body.style.setProperty('--food-sheet-height',Math.floor(h*.90)+'px');body.style.maxHeight=Math.floor(h-12)+'px';const active=document.activeElement,form=body.querySelector('form');if(form?.contains(active)){const a=active.getBoundingClientRect(),r=form.getBoundingClientRect();if(a.top<r.top||a.bottom>r.bottom)active.scrollIntoView({block:'nearest'});}});};
  const key=e=>{if(e.isComposing||document.querySelector('.ps-date-picker'))return;if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeSheet();}else if(e.key==='Tab'){const controls=[...body.querySelectorAll('button,input:not([type=hidden]),select,textarea,summary')].filter(el=>!el.disabled&&el.getClientRects().length),first=controls[0],last=controls[controls.length-1];if(e.shiftKey&&e.target===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&e.target===last){e.preventDefault();first.focus();}}};
  showSheet('<div class="sheet-handle"></div>'+html,{onMount:()=>{sheet.classList.remove('td-p1','td-p2');sheet.classList.add('food-stock-sheet');body.setAttribute('role','dialog');body.setAttribute('aria-modal','true');body.setAttribute('aria-labelledby',titleId);body.style.paddingBottom='';view.style.overflow='hidden';app.inert=true;onMount(body);document.addEventListener('keydown',key,true);window.visualViewport?.addEventListener('resize',fit);window.visualViewport?.addEventListener('scroll',fit);window.addEventListener('resize',fit);fit();body.querySelector('[data-food-action=close-stock-drawer]')?.focus({preventScroll:true});},onClose:()=>{onClose();closeSingleDatePicker?.();cancelAnimationFrame(raf);document.removeEventListener('keydown',key,true);window.visualViewport?.removeEventListener('resize',fit);window.visualViewport?.removeEventListener('scroll',fit);window.removeEventListener('resize',fit);sheet.classList.remove('food-stock-sheet');body.removeAttribute('role');body.removeAttribute('aria-modal');body.removeAttribute('aria-labelledby');body.style.bottom='';body.style.removeProperty('--food-sheet-height');view.style.overflow=previousOverflow;view.scrollTop=scroll;app.inert=oldInert;if(anchor?.isConnected)anchor.focus({preventScroll:true});}});
}


function renderFoodTab(view) {
  window.PSFoodUI.mount(view, {
    mobileNavigation: true,
    onViewChange: renderFoodHeader,
    openStockEditor: openFoodStockSheet,
    closeStockEditor: message => { closeSheet(); if(message)showToast(message); },
    getState: () => state,
    pickDate: opts => openDatePicker(opts),
    save: () => { pushState(); _snapSave(true); },
    importRecipe: async data => {
      if (!uid || !tcbApp) throw new Error('请先登录云同步，再使用图片或链接导入');
      const res = await tcbApp.callFunction({ name: 'ocrHandwriting', data });
      return res.result;
    },
    openCalendar: date => { ui.tab = 'calendar'; ui.calCursor = new Date(date + 'T12:00:00').getTime(); ui.calSelectedDay = null; ui.calMode = 'day'; saveUI(); renderAll(); },
  });
}
function renderTab(tab) {
  const view = elView();
  // 切 tab 时清掉 view 上可能残留的 transform / scrollTop(防下拉刷新等手势之后切 tab,影响内部布局)
  // 关键修复:只在「真切 tab」时清,同 tab re-render(展开 / 折叠 / 打卡 / 任何 action 后 render)保留 scrollTop,
  // 不再依赖 _viewScrollMemo 兜底(reflow 时机不稳,经常被 clamp 到 0 导致回顶)
  if (view) {
    if (view.dataset.lastTab !== tab) {
      view.style.transform = '';
      view.style.clipPath = '';
      view.style.webkitClipPath = '';
      view.style.transition = '';
      view.scrollTop = 0;
      view.dataset.lastTab = tab;
      // 切 tab 的轻量入场动画(只在真切 tab 时,同 tab re-render 不闪)
      view.classList.remove('tab-anim');
      void view.offsetWidth;
      view.classList.add('tab-anim');
      setTimeout(() => view.classList.remove('tab-anim'), 250);
    }
  }
  // 重置 pull-refresh indicator(防上次切走时还有 transform 残留)
  const _pri = document.getElementById('pull-refresh-indicator');
  if (_pri) {
    _pri.style.transform = '';
    _pri.style.opacity = '';
    _pri.classList.remove('ready', 'refreshing');
  }
  // 日历任务清单按钮 — 仅日历 tab 显示;切走时关掉抽屉
  if (typeof _ensureCalSideToggleBtn === 'function') _ensureCalSideToggleBtn();
  if (tab !== 'calendar' && ui.calSideOpen) closeCalSideDrawer();
  if (tab === 'tasks') { renderTasksTab(view); _insertBigTitleM(view); return; }
  if (tab === 'works') return renderWorksTab(view);
  if (tab === 'calendar') return renderCalendarTab(view);
  if (tab === 'summary') return renderSummaryTab(view);
  if (tab === 'food') return renderFoodTab(view);
  if (tab === 'ledger') return renderLedgerTab(view);
  if (tab === 'stats') return renderStatsTab(view);
  if (tab === 'timer') return renderTimerTab(view);
  if (tab === 'settings') return renderSettingsTab(view);
}

// ============================================================
// ===== 摘要 tab(类 flomo)— 移动端完整实现,跟桌面 main.js 同款架构
// ============================================================

// 「加子任务」输入框的模式:true = 把新加的当成检查事项 (checklistItem:true, 重复每次重置),
// false = 普通子任务。全局共享, 跨 reload 保留, 跟桌面端 _addAsChecklistItem 行为对齐
let _addAsChecklistItem = (() => {
  try { return localStorage.getItem('psfocus_addAsChecklist') === '1'; } catch (_) { return false; }
})();
function _saveAddAsChecklist() {
  try { localStorage.setItem('psfocus_addAsChecklist', _addAsChecklistItem ? '1' : '0'); } catch (_) {}
}

// === state ===
let summaryState = {
  tab: 'summary',              // 'summary' | 'data'
  filter: 'all',               // 'all' | 'tag:<name>'
  searchQuery: '',
  searchOpen: false,           // 顶栏搜索按钮控制的搜索框开关
  // 高级筛选 (Kayu 2026-05-28): 跟 searchQuery 叠加, 不动 sidebar 的 filter
  searchTime: { mode: 'all', start: null, end: null },   // mode: all|this-week|this-month|custom
  searchTags: { mode: 'all', list: [] },                 // mode: all|none|include|exclude; list = tag 名数组
  searchFav: false,                                      // 只看收藏(s.fav)开关
  // 排序方式 (Kayu 2026-05-30): created (默认, 发布时间倒序) / updated (编辑时间倒序, 回退到 createdAt)
  sortMode: (() => {
    try { return localStorage.getItem('psfocus_sumSortMode') || 'created'; }
    catch (_) { return 'created'; }
  })(),
  // 日期折叠状态 — 跨刷新保留(per-device UI 偏好,不走云端)
  collapsedDays: (() => {
    try { return new Set(JSON.parse(localStorage.getItem('psfocus_collapsedDays') || '[]')); }
    catch (_) { return new Set(); }
  })(),
  // 默认只渲染最近 N 天,余下点"加载更早"。iPhone Safari 的 tab 内存预算 ~384MB,
  // 用户有 100+ 个项目 + 大量摘要带云图时,20 天初始 HTML + 几百个 img DOM 节点 + observer
  // 容易把 BFCache 重渲那一瞬挤爆,Safari 直接 kill 标签。默认从 7 天起步,要看更早 tap 一下按钮。
  visibleDaysCount: 7,
  // 单天展开 — 默认每天只渲染最近 40 条,余下 tap 「显示本天更早」拉开
  expandedDays: new Set(),
  pendingImages: [],           // [{ id, cloudFileID, name }]
  pendingModuleValues: {},     // { [modId]: value/valueMs }
  draftNote: '',               // 输入框未发布的笔记草稿 — 防 renderAll 时清空
  draftTitle: '',              // 概要(title)草稿 — 同 draftNote 持久化
  draftCreatedAt: null,        // 草稿预定发布日期 (null = today), 改了录入模块也跟着切到该日的
  // 路径 A 跨笔记引用: { id, text } — 从一条笔记 ⋯ "复制为引用源" 后存在这。
  // 初始值从 localStorage 恢复 (刷新 / 切回 app 不丢) — Kayu 2026-06-05 反馈"复制 ok 但找不到地方粘贴"
  // 关键修复: 旧版只在 summaryState (内存), 切页 / 刷新就丢, 又只在工具栏 ⋯ 深埋, 用户找不到
  // 新方案: localStorage 持久化 + 顶部浮动剪贴板 chip (清晰可见 + 一键粘贴)
  pendingQuoteSource: (() => {
    try {
      const raw = localStorage.getItem('psfocus_pendingQuoteSource');
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (o && o.id && typeof o.text === 'string') return o;
    } catch (_) {}
    return null;
  })(),
  modulePopoverForDay: null,   // sheet 形式打开时的 dayKey
  modulePickerOpenInPopover: false,
  expandedModuleCards: new Set(),
  // 输入框下方"今日 · 待录入"面板的折叠状态 — 跨刷新保留
  inputModsCollapsed: (() => { try { return localStorage.getItem('psfocus_inputModsCollapsed') === '1'; } catch (_) { return false; } })(),
  // tag 侧栏:父 tag 折叠子 tag 状态 — localStorage 持久化
  collapsedTags: (() => {
    try {
      const raw = localStorage.getItem('psfocus_sumCollapsedTags');
      if (raw == null) return new Set();
      return new Set(JSON.parse(raw));
    } catch (_) { return new Set(); }
  })(),
  // 大类折叠状态 — localStorage 跨刷新保留;首次默认「项目标签」折叠
  // (项目 tag 是时间轴自动生成的,通常一大堆,默认占视野不合理)
  collapsedSections: (() => {
    try {
      const raw = localStorage.getItem('psfocus_sumCollapsedSections');
      if (raw == null) return new Set(['project']);
      return new Set(JSON.parse(raw));
    } catch (_) { return new Set(['project']); }
  })(),
};

// === 辅助函数(对齐桌面 main.js)===
function _summaryDayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function _summaryDayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = (a, b) => a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate();
  const yest = new Date(today); yest.setDate(yest.getDate()-1);
  if (sameDay(d, today)) return '今天';
  if (sameDay(d, yest)) return '昨天';
  return `${d.getFullYear()}/${d.getMonth()+1}/${d.getDate()}`;
}
function _summaryEnsureTag(name) {
  if (!Array.isArray(state.summaryTags)) state.summaryTags = [];
  const parts = name.split('/').filter(Boolean);
  let acc = '';
  for (const p of parts) {
    acc = acc ? acc + '/' + p : p;
    if (!state.summaryTags.find(t => t.name === acc)) {
      const max = state.summaryTags.length ? Math.max(...state.summaryTags.map(x => x.order || 0)) : 0;
      state.summaryTags.push({ name: acc, pinned: false, color: '', order: max + 100 });
    }
  }
}
function _summaryParseTagsFromText(text) {
  const re = /#([^\s#,。、,]+)/g;
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const tg = m[1].trim();
    if (tg && !out.includes(tg)) out.push(tg);
  }
  return out;
}
function _summaryModulesForDay(dayKey) {
  if (!state.summaryDayModules) state.summaryDayModules = {};
  if (!Array.isArray(state.summaryDayModules[dayKey])) state.summaryDayModules[dayKey] = [];
  return state.summaryDayModules[dayKey];
}
// 让"今天"自动继承"最近一天"的模板(空 entries),实现"添加过的模块每天都在,无需每天单独加"
// 只在今天 key 完全不存在时跑一次;用户删了今天的模块后,本次不会自动恢复 — 明天 ensure 会照搬今天(含删除)
// 注:用"最近一天"(可能是空数组)而不是"最近有模块的一天" — 这样用户清空今天意图能传递到后续
// 给指定日期补一份模块模板 (复制最近一天的模块结构, entries 清空)
// 用在: 今日 (启动时) / 改草稿日期到一个还没设过模块的日 (Kayu 2026-05-29)
// 关键: 空数组也复制 (key 存在 + 空, 是 bug case — 用户切日期就消失面板)
function _summaryEnsureDayHasTemplates(dayKey) {
  if (!dayKey) return;
  if (!state.summaryDayModules) state.summaryDayModules = {};
  // 已经有非空模块 → 不动
  const existing = state.summaryDayModules[dayKey];
  if (Array.isArray(existing) && existing.length > 0) return;
  // key 不存在 / 是空数组 → 都尝试复制最近一天的模板
  // 找最接近 dayKey 但比它早 (或一样) 的最近一天 — 必须是**有内容**的, 跳过空数组的 key
  const keys = Object.keys(state.summaryDayModules).sort();
  let templateKey = null;
  for (let i = keys.length - 1; i >= 0; i--) {
    if (keys[i] === dayKey) continue;   // 不能拿自己
    const arr = state.summaryDayModules[keys[i]];
    if (!Array.isArray(arr) || !arr.length) continue;   // 跳过空数组
    if (keys[i] <= dayKey) { templateKey = keys[i]; break; }
  }
  // 没找到比 dayKey 早的非空 → 找全局最近的非空 (可能是未来日期)
  if (!templateKey) {
    for (let i = keys.length - 1; i >= 0; i--) {
      if (keys[i] === dayKey) continue;
      const arr = state.summaryDayModules[keys[i]];
      if (Array.isArray(arr) && arr.length) { templateKey = keys[i]; break; }
    }
  }
  const template = templateKey ? state.summaryDayModules[templateKey] : null;
  if (!template) { state.summaryDayModules[dayKey] = []; return; }
  state.summaryDayModules[dayKey] = template.map(m => {
    const out = {
      id: 'mod-' + Math.random().toString(36).slice(2, 10),
      kind: m.kind,
      title: m.title,
      entries: [],
    };
    if (m.max != null) out.max = m.max;
    if (m.source) out.source = m.source;
    if (m.taskId) out.taskId = m.taskId;
    if (m.mode) out.mode = m.mode;     // 打卡 once/count 模式必须保留,不然新一天默认回 once
    return out;
  });
}
function _summaryEnsureTodayHasTemplates() {
  _summaryEnsureDayHasTemplates(_todayKey());
}
function _todayKey() { return _summaryDayKey(Date.now()); }
function _dayKeyToTs(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}
function _newSummaryModule(kind) {
  const id = 'mod-' + Math.random().toString(36).slice(2, 10);
  if (kind === 'rating')   return { id, kind, title: '心情', max: 5, entries: [] };
  if (kind === 'duration') return { id, kind, title: '睡眠时长', source: 'manual', entries: [] };
  if (kind === 'checkin')  return { id, kind, title: '打卡', mode: 'once', entries: [] };
  return null;
}
function _summaryFocusMsForDay(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dayStart = new Date(y, m - 1, d, 0, 0, 0).getTime();
  const dayEnd = dayStart + 86400000;
  let total = 0;
  for (const s of (state.sessions || [])) {
    if (!s.startedAt) continue;
    if (s.startedAt < dayStart || s.startedAt >= dayEnd) continue;
    // 防御:单条 session > 16h 不合理(老 bug 留下的脏数据 — OS 休眠没被捕获),跳过不计
    const dur = s.duration || 0;
    if (dur > 16 * 3600_000) {
      console.warn('[summary] skip outlier session', s.id, Math.round(dur/3600000), 'h');
      continue;
    }
    total += dur;
  }
  return total;
}
function _summaryFmtDurationMs(ms) {
  if (ms == null || !isFinite(ms) || ms < 0) ms = 0;
  const totalMin = Math.round(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}
function _summaryParseDuration(s) {
  if (!s) return 0;
  s = String(s).trim().toLowerCase();
  const mH = s.match(/(\d+(?:\.\d+)?)\s*h/);
  const mM = s.match(/(\d+(?:\.\d+)?)\s*m/);
  if (mH || mM) {
    const h = mH ? parseFloat(mH[1]) : 0;
    const m = mM ? parseFloat(mM[1]) : 0;
    return Math.round((h * 60 + m) * 60000);
  }
  const num = parseFloat(s);
  if (!isNaN(num)) return Math.round(num * 60000);
  return 0;
}
function _summaryFmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}
function _checkinCountForTask(taskId) {
  if (!taskId) return 0;
  const t = (state.tasks || []).find(x => x.id === taskId);
  if (!t) return 0;
  return Array.isArray(t.completedOccurrences) ? t.completedOccurrences.length : 0;
}
function _isCheckinDoneToday(taskId) {
  if (!taskId) return false;
  const t = (state.tasks || []).find(x => x.id === taskId);
  if (!t) return false;
  const today0 = startOfDay(new Date()).getTime();
  const today1 = today0 + 86400000;
  return (t.completedOccurrences || []).some(occ => occ >= today0 && occ < today1);
}
// 打卡模式 — 'task'(关联重复任务)/ 'once'(单次:今日 ✓ / ○)/ 'count'(累计 N 次)
function _checkinMode(m) {
  if (!m) return 'once';
  if (m.taskId) return 'task';
  return m.mode || 'once';
}
// 当天某 checkin module 累计次数(once 模式 0 或 1,count 模式 0~N)
function _checkinCountForDay(m, dayKey) {
  if (!m) return 0;
  if (m.taskId) return _isCheckinDoneToday(m.taskId) ? 1 : 0;
  if (!Array.isArray(m.entries)) return 0;
  const parts = String(dayKey).split('-').map(Number);
  if (!parts[0]) return 0;
  const day0 = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0).getTime();
  const day1 = day0 + 86400000;
  let count = 0;
  for (const e of m.entries) {
    if (e && e.at >= day0 && e.at < day1) count++;
  }
  return count;
}

// markdown 渲染(同桌面)
function _renderSummaryNoteHtml(text) {
  let html = esc(text || '');
  const _PA = String.fromCharCode(0xE001);
  const _PB = String.fromCharCode(0xE002);
  html = html.replace(/\*\*([^\n]+?)\*\*/g, _PA + '$1' + _PB);
  html = html.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<i>$1</i>');
  html = html.split(_PA).join('<b>').split(_PB).join('</b>');
  // 吞孤立未配对 ** — 配对的已被 bold regex 吃成 <b></b>; 剩下来的必然 unpaired
  html = html.replace(/\*\*/g, '');
  // {{x|y}} 注释 — 在 [[xxx]] 之前处理 (避免里面 [[xxx]] 被错误剥离)
  // 内联 chip: 点击弹出注释内容; 注释正文也支持 #tag / [[concept]] (内联另一遍解析)
  html = html.replace(/\{\{([^|}\n]+)\|([^}\n]+)\}\}/g, (m, t, ann) => {
    return '<span class="sum-md-annot" data-action="summary-show-annotation"'
         + ' data-annot="' + esc(ann.trim()) + '">'
         + esc(t.trim()) + '<span class="sum-md-annot-mark">ⓘ</span></span>';
  });
  // [[xxx]] 概念链接 — 在 #tag 替换之前做, 防止 [[xxx]] 内含 # 被误抓
  // 'sum-' 前缀 = 跨笔记引用源, 显示成纯 "引自" chip (不带内容预览), 点击弹源笔记选择框
  // 不带预览的原因: 内容可能含 #tag / [[concept]] 等 chip 元素, 内嵌进 title attr 会破坏 HTML
  // 而且用户反馈"标签太长占视野", 改成简洁 chip + 点开弹层
  html = html.replace(/\[\[([^\]\n]+?)\]\]/g, (m, name) => {
    const n = name.trim();
    if (/^sum-[a-zA-Z0-9]/.test(n)) {
      return '<a class="sum-md-quote-link" data-action="summary-show-quote-source"'
           + ' data-id="' + esc(n) + '" title="点开查看引用源">↩ 引自</a>';
    }
    return '<span class="concept-link" data-action="concept-open" data-name="' + esc(n) + '">' + esc(n) + '</span>';
  });
  // inline #xxx 转 clickable tag span(行级标题 "# " 形式跳过)
  html = html.replace(/(^|[^&\w])#([^\s#,。、,<&]+)/g, (m, before, tag) => {
    return before + '<span class="sum-md-tag" data-action="summary-filter" data-filter="tag:' + esc(tag) + '">#' + esc(tag) + '</span>';
  });
  const lines = html.split('\n');
  const out = [];
  let listKind = null;
  let inQuote = false;
  const closeList = () => { if (listKind) { out.push(`</${listKind}>`); listKind = null; } };
  const closeQuote = () => { if (inQuote) { out.push('</blockquote>'); inQuote = false; } };
  for (const line of lines) {
    if (/^# (.+)$/.test(line)) {
      closeList(); closeQuote();
      out.push(`<h3 class="sum-md-h">${line.replace(/^# /, '')}</h3>`);
    } else if (/^&gt;\s?(.*)$/.test(line)) {
      // 注意:esc 已把 > 转成 &gt;
      closeList();
      if (!inQuote) { out.push('<blockquote class="sum-md-quote">'); inQuote = true; }
      const inner = line.replace(/^&gt;\s?/, '');
      out.push(`<div class="sum-md-line">${inner || '<br>'}</div>`);
    } else if (/^- (.+)$/.test(line)) {
      closeQuote();
      if (listKind !== 'ul') { closeList(); out.push('<ul class="sum-md-ul">'); listKind = 'ul'; }
      out.push(`<li>${line.replace(/^- /, '')}</li>`);
    } else if (/^\d+\. (.+)$/.test(line)) {
      closeQuote();
      if (listKind !== 'ol') { closeList(); out.push('<ol class="sum-md-ol">'); listKind = 'ol'; }
      out.push(`<li>${line.replace(/^\d+\. /, '')}</li>`);
    } else {
      closeList(); closeQuote();
      if (line.trim()) out.push(`<div class="sum-md-line">${line}</div>`);
      else out.push('<div class="sum-md-blank"></div>');
    }
  }
  closeList(); closeQuote();
  return out.join('');
}

// === 主渲染 ===
function renderSummaryTab(view) {
  // 进 tab 时让"今天"自动继承前一天的模板(若今天还没设过)
  _summaryEnsureTodayHasTemplates();
  const isData = summaryState.tab === 'data';
  view.innerHTML = `<div class="sum-view">
    ${(!isData && summaryState.searchOpen)
      ? `<div class="sum-search-row">
           <span class="ico-search sum-search-ico"></span>
           <input type="text" class="sum-search" placeholder="搜索摘要…" value="${esc(summaryState.searchQuery)}" data-action-input="summary-search-input">
           <button class="sum-filter-btn ${_summaryAnyFilterActive() ? 'active' : ''}" data-action="summary-open-filter" aria-label="筛选">
             <span class="ico-filter"></span>
             ${_summaryAnyFilterActive() ? '<span class="sum-filter-dot"></span>' : ''}
           </button>
         </div>`
      : ''}
    ${isData
      ? `<div class="sum-data-empty">
          <div class="sum-data-empty-title">数据</div>
          <div class="sum-data-empty-hint">敬请期待 — 这里会展示模块多日趋势</div>
        </div>`
      : `<div class="sum-main">
           <div class="sum-list">${_renderSummaryList()}</div>
         </div>`
    }
  </div>`;
  if (!isData && summaryState.searchOpen) {
    const si = view.querySelector('.sum-search');
    if (si) setTimeout(() => si.focus(), 60);
  }
  // 异步加载摘要里的云图 — 跟 task detail 共用 bindCloudTimelineImages
  if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(view);
}

// 摘要输入面板 — 浮动 FAB 点开的底部输入(参考 flomo:不常驻,用时弹出)
function openSummaryInputSheet() {
  // 在某个 tag 筛选下激活输入框 → 自动把该 tag 预填到草稿,
  // 这样新发的笔记天然就被打上这个标签,不用每次手动 # 一遍
  // 仅当 draft 为空时预填,避免覆盖用户已写的草稿
  _summaryPrefillFilterTagIfEmpty();
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content sum-input-sheet">
      ${_renderSummaryInputBox()}
    </div>
  `, (body) => {
    const ed = body.querySelector('.sum-input');
    if (ed) {
      ed.addEventListener('paste', _summaryHandlePaste);
      ed.addEventListener('keydown', (e) => {
        // 行首退格 → 清掉本行块格式,不并进上一行
        if (_sumHandleBlockFmtBackspace(ed, e)) { _syncEditorToState(ed); return; }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          if (actions['summary-submit']) actions['summary-submit']();
        }
      });
      ed.focus();
      _caretToEnd(ed);
      // 草稿非空 (用户之前写过/粘过) → 编辑框初始就很高, iOS Safari contenteditable
      // 的 overflow:auto 不一定生效, 工具栏+发送键会被推出 sheet 可视区。
      // sheet 打开后把工具栏 scroll 回视野, 保证发送键永远可见
      setTimeout(() => {
        try {
          const tb = body.querySelector('.sum-input-toolbar');
          if (tb && tb.scrollIntoView) tb.scrollIntoView({ block: 'end', behavior: 'auto' });
        } catch (_) {}
      }, 80);
    }
    // 工具栏按钮 mousedown 阻止默认焦点转移 — 编辑器不失焦,选区保住,
    // execCommand 才能正确作用于当前选区(WYSIWYG 标准做法)
    body.querySelectorAll('.sum-input-toolbar .sum-tb-btn').forEach(b => {
      b.addEventListener('mousedown', e => e.preventDefault());
    });
    if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(body);
  });
}

// ============================================================
// 全屏笔记编辑页 (Kayu 2026-05-29) — 长文本 sheet 体验差, 改全屏
// 跟 sheet 不一样:
//  - 全屏 fixed 覆盖, 不动 ui.tab
//  - 顶栏: 返回 + 标题 + 发布/保存
//  - 数据进:mode='new' 用 summaryState.draftNote / draftTitle / pendingImages
//          mode='edit' 用 _summaryEditorPage.editing 保存原 note + tempMd 编辑中
//  - 数据出:发布 → 走 summary-submit; 保存 → 改原笔记并 pushState
// ============================================================
let _summaryEditorPage = {
  open: false,
  mode: 'new',          // 'new' | 'edit'
  noteId: null,         // 编辑时的 summary id
  editingTitle: '',     // 编辑模式下的 title 临时值
  editingMd: '',        // 编辑模式下的 note md 临时值
  editingCreatedAt: 0,  // 编辑模式下的 createdAt 临时值
};

function openSummaryEditorPage(opts) {
  const mode = (opts && opts.mode) || 'new';
  _summaryEditorPage.open = true;
  _summaryEditorPage.mode = mode;
  // 记下当前 view 的滚动位置, close 后 renderAll 会重渲 list, 复位时恢复
  // 这样筛选/搜索状态下编辑回来不会被拉到顶 (Kayu 2026-05-30)
  const view = document.getElementById('view');
  _summaryEditorPage._savedScrollTop = view ? view.scrollTop : 0;
  if (mode === 'edit') {
    const id = opts.id;
    const s = (state.summaries || []).find(x => x.id === id);
    if (!s) { _summaryEditorPage.open = false; return; }
    _summaryEditorPage.noteId = id;
    _summaryEditorPage.editingTitle = s.title || '';
    _summaryEditorPage.editingMd = s.note || '';
    _summaryEditorPage.editingCreatedAt = s.createdAt || Date.now();
  } else {
    // new: 复用 draft (跟 sheet 一致, 用户跨次进出保留)
    _summaryEditorPage.noteId = null;
    _summaryPrefillFilterTagIfEmpty();
  }
  _renderSummaryEditorPage();
}
function closeSummaryEditorPage(opts) {
  // opts.discardDraft = true 时清空草稿 (发布后)
  const page = document.getElementById('sum-editor-page');
  if (page) page.classList.add('hidden');
  document.body.classList.remove('sum-editor-open');
  _summaryEditorPage.open = false;
  _summaryEditorPage.noteId = null;
  _summaryEditorPage.editingTitle = '';
  _summaryEditorPage.editingMd = '';
  // 恢复 view 滚动位置 — 防筛选模式下编辑结束被拉回顶
  // 等 renderAll 重渲列表完成后再恢复 (双 RAF: 渲染 → 布局 → restore)
  const saved = _summaryEditorPage._savedScrollTop || 0;
  if (saved > 0) {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const view = document.getElementById('view');
      if (view) view.scrollTop = saved;
    }));
  }
}

function _renderSummaryEditorPage() {
  const page = document.getElementById('sum-editor-page');
  const body = document.getElementById('sum-editor-page-body');
  if (!page || !body) return;
  const isEdit = _summaryEditorPage.mode === 'edit';
  // 编辑模式下当前值取 editingTitle/editingMd; 新建模式下 取 draft
  const title = isEdit ? _summaryEditorPage.editingTitle : (summaryState.draftTitle || '');
  const md    = isEdit ? _summaryEditorPage.editingMd    : (summaryState.draftNote || '');
  const pendingImgs = isEdit ? '' : summaryState.pendingImages.map(im => `<div class="sum-pending-img" data-img-id="${esc(im.id)}">
    <img data-cloud-file-id="${esc(im.cloudFileID)}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=">
    <button class="sum-pending-img-x" data-action="summary-pending-img-del" data-img-id="${esc(im.id)}">×</button>
  </div>`).join('');
  // 编辑模式下顶栏多显示日期 picker
  const dtStr = isEdit ? (() => {
    const pad = n => String(n).padStart(2, '0');
    const d = new Date(_summaryEditorPage.editingCreatedAt || Date.now());
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  })() : '';
  // 今日待录入模块 (只新建模式显)
  // 新建模式: 模块按 draftCreatedAt 拉 (默认 today, 用户可点"今日"改其它日期 → 模块跟着切)
  // 编辑模式: 不显示录入模块面板 (编辑现有笔记不录新模块)
  const draftKey = !isEdit ? _draftDateKey() : null;
  const todayMods = !isEdit ? _summaryModulesForDay(draftKey).filter(m => m.kind === 'rating' || m.kind === 'duration' || m.kind === 'checkin') : [];
  const inputModsCollapsed = !!summaryState.inputModsCollapsed;
  const draftDateLabel = !isEdit ? _draftDateLabel() : '';
  const draftDateInputVal = !isEdit ? _msToDateInputVal(summaryState.draftCreatedAt || Date.now()) : '';
  // body 永远渲染 — collapsed CSS class 控制 display:none, 这样 toggle 不需要重渲就能立即生效
  // 用 div 而非 button 包外层 — 这样里面可以嵌 label/input 实现"今日"日期 pill 不冲突按钮嵌套规则
  // dispatcher 按 closest data-action 派发: 点 label 走 summary-noop (拦截不展开), 点其它走 toggle
  // 用 button 而非 label+input — iOS Safari 嵌 input type=date 在 label 里 picker 渲染不稳
  // 改成点 button 弹我们自己的 sheet, 完全控制 UI 不受 iOS 行为变化影响
  const todayModsHtml = todayMods.length ? `<div class="sum-input-day-mods ${inputModsCollapsed ? 'collapsed' : ''}">
    <div class="sum-input-day-mods-head" data-action="summary-toggle-input-mods">
      <span class="sum-input-day-mods-chev">${inputModsCollapsed ? '▶' : '▼'}</span>
      <button type="button" class="sum-input-date-pill" data-action="summary-pick-draft-date" title="点击改这条笔记的日期">
        ${esc(draftDateLabel)}
      </button>
      <span class="sum-input-day-mods-label">· 待录入 <span class="sum-input-day-mods-count">(${todayMods.length})</span></span>
    </div>
    <div class="sum-input-day-mods-body">
      ${todayMods.map(m => _renderSummaryModuleEditor(m, draftKey)).join('')}
    </div>
  </div>` : '';
  body.innerHTML = `
    <header class="sep-topbar">
      <button class="sep-topbar-btn" data-action="summary-editor-page-close" aria-label="返回">
        <span class="ico-chevron-left"></span>
      </button>
      <div class="sep-topbar-title">${isEdit ? '编辑笔记' : '新建摘要'}</div>
      <button class="sep-topbar-btn sep-topbar-more" data-action="summary-publish-more" title="更多操作 — 储存模板 / 套用模板 / 加模块" aria-label="更多">
        <span class="ico-more"></span>
      </button>
      <button class="sep-topbar-publish" data-action="${isEdit ? 'summary-editor-page-save' : 'summary-editor-page-publish'}">
        ${isEdit ? '保存' : '发布'}
      </button>
    </header>
    <div class="sep-scroll">
      <input id="sum-main-input-title" type="text" class="sep-title-input"
        placeholder="概要(可选)" value="${esc(title)}" data-action-input="summary-draft-title">
      ${isEdit ? `<div class="sep-date-row">
        <span class="ico-calendar sep-date-ico"></span>
        <input id="sum-editor-page-date" type="datetime-local" class="sep-date-input" value="${esc(dtStr)}">
      </div>` : ''}
      <div class="sum-input-card sep-card">
        <div class="sum-input sep-editor" contenteditable="true"
          data-action-input="summary-input-autosize">${_mdToEditHtml(md)}</div>
        ${pendingImgs ? `<div class="sum-input-pending">${pendingImgs}</div>` : ''}
        ${todayModsHtml}
      </div>
    </div>
    <div class="sep-toolbar">
      <button class="sum-tb-btn" data-action="summary-tb-tag" title="加标签 #"><span class="sum-tb-hash">#</span></button>
      ${isEdit ? '' : `<label class="sum-tb-btn sum-tb-img" title="上传图片">
        <input type="file" accept="image/*" multiple data-action="summary-upload-image" hidden>
        <span class="ico-image"></span>
      </label>`}
      ${isEdit ? '' : `<button class="sum-tb-btn" data-action="summary-canvas-open" title="手写画布"><span class="ico-edit-pen"></span></button>`}
      ${_sumTbPinnedButtonsHtml()}
      <button class="sum-tb-btn sum-tb-more" data-action="summary-tb-more" title="格式 / 注释 / 引用 / 工具"><span class="ico-more"></span></button>
    </div>
  `;
  page.classList.remove('hidden');
  document.body.classList.add('sum-editor-open');
  // 自动聚焦编辑器
  const ed = body.querySelector('.sum-input.sep-editor');
  if (ed) {
    ed.addEventListener('paste', _summaryHandlePaste);
    // iPad Safari 已知 bug: IME compositionend 后某些情况不再 fire input event,
    // 导致 _tagSuggestUpdate 永远不触发 → 输入 #日 没 tag 联想菜单 (Kayu 2026-05-30 报)
    // 显式监听 compositionend, IME 完成时也走一次 update
    ed.addEventListener('compositionend', () => {
      requestAnimationFrame(() => {
        try { _syncEditorToState(ed); _tagSuggestUpdate(ed); } catch (_) {}
      });
    });
    // Tag chip 可编辑 (Kayu 2026-05-30):
    // Backspace 在 chip 之后 → 解构 chip 成 plain text "#xxx" 让用户改字
    // 空格 → 检查光标前的 plain "#xxx", wrap 回 chip
    ed.addEventListener('keydown', (e) => {
      // 行首退格 → 清掉本行块格式,不并进上一行(chip 之后的退格不受影响,见 _sumBlockFmtAtLineStart)
      if (_sumHandleBlockFmtBackspace(ed, e)) { _syncEditorToState(ed); return; }
      if (e.key === 'Backspace' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0);
          if (r.collapsed) {
            // 找光标前一个 sibling 是 chip?
            let prev = null;
            if (r.startContainer.nodeType === 1) {
              // element 内, 看 childNodes[startOffset - 1]
              prev = r.startContainer.childNodes[r.startOffset - 1];
            } else if (r.startOffset === 0) {
              // text node 开头, 看 parent 的 previousSibling
              prev = r.startContainer.previousSibling;
            }
            if (prev && prev.nodeType === 1 && prev.classList && prev.classList.contains('tag-chip-edit')) {
              e.preventDefault();
              const txt = prev.textContent || '';   // "#xxx"
              const tn = document.createTextNode(txt);
              prev.parentNode.replaceChild(tn, prev);
              const nr = document.createRange();
              nr.setStart(tn, txt.length);
              nr.collapse(true);
              sel.removeAllRanges();
              sel.addRange(nr);
              // 触发 input 同步 + tag suggest
              ed.dispatchEvent(new InputEvent('input', { bubbles: true }));
              return;
            }
          }
        }
      }
      // 空格 → 检查光标前是否是 plain "#xxx", 是则 wrap 回 chip
      if (e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space') {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0);
          if (r.collapsed && r.startContainer.nodeType === 3) {
            const text = r.startContainer.textContent || '';
            const caret = r.startOffset;
            // 从 caret 往前找 # 或空白
            let i = caret - 1;
            while (i >= 0 && !/[\s　#]/.test(text[i])) i--;
            if (i >= 0 && text[i] === '#') {
              const tagName = text.slice(i + 1, caret);
              if (tagName && !/[\s　]/.test(tagName)) {
                const before = i > 0 ? text[i - 1] : '';
                if (!before || /[\s　]/.test(before) || /[,.，。;:!?]/.test(before)) {
                  // wrap 成 chip + 空格 + 光标
                  e.preventDefault();
                  const tn = r.startContainer;
                  const after = text.slice(caret);
                  // 拆 text node 成: 前缀 + chip + 空格 + 后缀
                  const prefix = text.slice(0, i);
                  tn.textContent = prefix;
                  const span = document.createElement('span');
                  span.className = 'sum-md-tag tag-chip-edit';
                  span.contentEditable = 'false';
                  span.textContent = '#' + tagName;
                  const sp = document.createTextNode(' ' + after);
                  tn.parentNode.insertBefore(span, tn.nextSibling);
                  tn.parentNode.insertBefore(sp, span.nextSibling);
                  // 光标放空格后
                  const nr = document.createRange();
                  nr.setStart(sp, 1);
                  nr.collapse(true);
                  sel.removeAllRanges();
                  sel.addRange(nr);
                  // 关 tag suggest (这里已经选完一个 tag 了)
                  if (typeof _tagSuggestClose === 'function') _tagSuggestClose();
                  ed.dispatchEvent(new InputEvent('input', { bubbles: true }));
                  return;
                }
              }
            }
          }
        }
      }
    });
    // 原 keydown (Ctrl+Enter publish 等)
    ed.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        const a = isEdit ? 'summary-editor-page-save' : 'summary-editor-page-publish';
        if (_summaryActions[a]) _summaryActions[a]();
      }
    });
    setTimeout(() => { try { ed.focus(); _caretToEnd(ed); } catch (_) {} }, 30);
  }
  // 编辑模式下的日期 picker change → 同步到 _summaryEditorPage.editingCreatedAt
  const dateInp = body.querySelector('#sum-editor-page-date');
  if (dateInp) {
    dateInp.addEventListener('change', () => {
      const ts = Date.parse(dateInp.value);
      if (Number.isFinite(ts)) _summaryEditorPage.editingCreatedAt = ts;
    });
  }
  // 新建模式"今日" pill 改用独立 sheet (不再用内嵌 input[type=date], iOS 渲染不稳)
  // 见 _summaryActions['summary-pick-draft-date'] — 走 showSheet 弹底部日历
  // 工具栏按钮 mousedown 阻止失焦 (保选区)
  body.querySelectorAll('.sep-toolbar .sum-tb-btn').forEach(b => {
    b.addEventListener('mousedown', e => e.preventDefault());
  });
  if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(body);
}

// ============================================================
// 全屏手写画布 (Kayu 2026-05-29) — 矢量笔画 + 框选 + 缩放; 完成时只导出 PNG 上传
// 数据非持久 (退出即丢), 持久化的是导出的 PNG
// ============================================================
const _CV_COLOR_PRESETS = ['#000000', '#1a1a1a', '#C84545', '#3B82F6', '#22A55D', '#F59E0B', '#9333EA', '#EC4899'];
const _CV_WIDTHS = [1, 2, 3, 5, 8, 14, 22];
let _canvasState = {
  open: false,
  // 多页画布 (Kayu 2026-05-29) — 每页有自己的 strokes / images / history
  // _canvasState.strokes / images / history / histIdx 始终引用当前页的字段, 切页时换引用
  pages: [],           // [{ id, strokes:[], images:[], history:[], histIdx:-1 }]
  activePageIdx: 0,
  pagesSidebarOpen: false,
  strokes: [],         // [{ id, color, width, points: [{x,y}] }] — 引用 pages[active].strokes
  images: [],          // [{ id, x, y, w, h, img: HTMLImageElement, src }] — 引用 pages[active].images
  tool: 'pen',         // 'pen' | 'eraser' | 'select'
  // 8 个颜色槽 (Kayu 2026-05-29) — 点槽选色 + 在 "自定义" 改 active 槽颜色
  // localStorage 持久化, 跨会话保留
  colorSlots: (() => {
    try {
      const v = JSON.parse(localStorage.getItem('psfocus_canvasColorSlots') || 'null');
      if (Array.isArray(v) && v.length === 8) return v;
    } catch (_) {}
    return ['#000000', '#1a1a1a', '#C84545', '#3B82F6', '#22A55D', '#F59E0B', '#9333EA', '#EC4899'];
  })(),
  activeSlotIdx: (() => {
    try {
      const v = parseInt(localStorage.getItem('psfocus_canvasActiveSlotIdx'), 10);
      if (Number.isFinite(v) && v >= 0 && v < 8) return v;
    } catch (_) {}
    return 0;
  })(),
  color: '#000000',    // 派生, 初始化在下面: colorSlots[activeSlotIdx]
  width: (() => {
    try {
      const v = parseInt(localStorage.getItem('psfocus_canvasWidth'), 10);
      if (Number.isFinite(v) && v >= 1 && v <= 30) return v;
    } catch (_) {}
    return 3;
  })(),
  // 抖动修正强度 0-10 (EMA 平滑), 0 = 关闭, 10 = 最强 (但延迟也最大)
  stabilize: (() => {
    try {
      const v = parseInt(localStorage.getItem('psfocus_canvasStabilize'), 10);
      return Number.isFinite(v) && v >= 0 && v <= 10 ? v : 0;
    } catch (_) { return 0; }
  })(),
  // 压感曲线范围 0-10, 控制粗细对比度。
  // 0 = 完全不响应压感 (固定宽度), 10 = 极端对比 (轻按几乎不见, 重按 2x 宽).
  // 默认 4 → 范围 0.6x ~ 1.4x, 自然 (之前默认 0.2 ~ 1.2 太陡)
  pressureRange: (() => {
    try {
      const v = parseInt(localStorage.getItem('psfocus_canvasPressureRange'), 10);
      return Number.isFinite(v) && v >= 0 && v <= 10 ? v : 4;
    } catch (_) { return 4; }
  })(),
  // 仅笔模式 — 强制只接 pointerType='pen' 的输入, 手指/鼠标全 reject
  // 默认 auto: 自动判断 (一旦本次会话出现 pen, 后续 touch 全拒, palm rejection)
  // 'pen-only': 用户手动开关, 永远只接 pen
  inputMode: (() => {
    try {
      const v = localStorage.getItem('psfocus_canvasInputMode');
      return (v === 'pen-only' || v === 'auto') ? v : 'auto';
    } catch (_) { return 'auto'; }
  })(),
  // 自动 palm rejection 内部标记 — 本次会话见过 pen 则置 true, 后续 touch 拒
  // openCanvasPage 时重置
  _penSeen: false,
  colorHistory: (() => {
    try { return JSON.parse(localStorage.getItem('psfocus_canvasColors') || '[]'); }
    catch (_) { return []; }
  })(),
  history: [],         // strokes 快照栈
  histIdx: -1,
  selection: null,     // { ids: Set<id>, bbox: {x,y,w,h}, mode: 'idle'|'move'|'scale-br' }
  currentStroke: null, // 正在画的
  marquee: null,       // { x0, y0, x1, y1 }
  // 入口上下文: 'summary-editor' (从摘要编辑页打开) — done 时把 PNG 上传到 summary pendingImages
  origin: 'summary-editor',
  // DPR + 画布逻辑尺寸 (CSS px)
  dpr: 1, w: 0, h: 0,
  // 渲染 throttle
  needRedraw: false,
};
// 初始化 color = 当前 active 槽的色
_canvasState.color = _canvasState.colorSlots[_canvasState.activeSlotIdx] || '#000000';

// ===== 画布草稿 (Kayu 2026-05-29) — 未完成退出时保留所有页面, 下次能恢复 =====
function _canvasHasAnyContent() {
  for (const p of (_canvasState.pages || [])) {
    if ((p.strokes && p.strokes.length) || (p.images && p.images.length)) return true;
  }
  return false;
}
function _canvasSaveDraft() {
  try {
    const data = {
      pages: _canvasState.pages.map(p => ({
        id: p.id,
        strokes: p.strokes || [],
        // images 的 src 是 base64 dataUrl, 大图占空间多; localStorage 上限 5MB
        // 实际几张手写画布的小图不会超 — 超了 catch 报错让用户知
        images: (p.images || []).map(im => ({
          id: im.id, x: im.x, y: im.y, w: im.w, h: im.h, src: im.src,
        })),
      })),
      activePageIdx: _canvasState.activePageIdx,
      savedAt: Date.now(),
    };
    const json = JSON.stringify(data);
    localStorage.setItem('psfocus_canvasDraft', json);
    return { ok: true, bytes: json.length };
  } catch (err) {
    return { ok: false, err: (err && err.message) || String(err) };
  }
}
function _canvasLoadDraft() {
  try {
    const s = localStorage.getItem('psfocus_canvasDraft');
    if (!s) return null;
    return JSON.parse(s);
  } catch (_) { return null; }
}
function _canvasClearDraft() {
  try { localStorage.removeItem('psfocus_canvasDraft'); } catch (_) {}
}
function _canvasHasDraft() {
  try { return !!localStorage.getItem('psfocus_canvasDraft'); }
  catch (_) { return false; }
}

// === 多页画布 helpers ===
function _canvasNewPage() {
  return {
    id: 'p-' + Math.random().toString(36).slice(2, 10),
    strokes: [],
    images: [],
    history: [{ strokes: [], images: [] }],
    histIdx: 0,
  };
}
// 把 _canvasState.strokes/images/history/histIdx 切换到指定 page 的引用
function _canvasBindPage(idx) {
  const page = _canvasState.pages[idx];
  if (!page) return;
  _canvasState.activePageIdx = idx;
  _canvasState.strokes = page.strokes;
  _canvasState.images = page.images;
  _canvasState.history = page.history;
  _canvasState.histIdx = page.histIdx;
  _canvasState.currentStroke = null;
  _canvasState.selection = null;
  _canvasState.marquee = null;
}
// pushHistory 等改 histIdx, 同步回 page 对象 (引用是同一数组, 但 histIdx 是 primitive)
function _canvasSyncPageMeta() {
  const page = _canvasState.pages[_canvasState.activePageIdx];
  if (!page) return;
  page.histIdx = _canvasState.histIdx;
}

function _canvasSaveColorHistory(color) {
  if (!color) return;
  const hist = (_canvasState.colorHistory || []).filter(c => c !== color);
  hist.unshift(color);
  _canvasState.colorHistory = hist.slice(0, 8);
  try { localStorage.setItem('psfocus_canvasColors', JSON.stringify(_canvasState.colorHistory)); } catch (_) {}
}
// 快照: strokes + images (images 的 HTMLImageElement 不能序列化, 存 src 字符串)
function _canvasMakeSnapshot() {
  return {
    strokes: JSON.parse(JSON.stringify(_canvasState.strokes)),
    images: (_canvasState.images || []).map(im => ({
      id: im.id, x: im.x, y: im.y, w: im.w, h: im.h, src: im.src,
    })),
  };
}
// 从快照恢复: images 重建 Image 对象, redraw 时 drawImage 用
function _canvasRestoreSnapshot(snap) {
  if (!snap) return;
  // 重建 strokes (原地改, 保持引用)
  _canvasState.strokes.length = 0;
  for (const s of (snap.strokes || [])) _canvasState.strokes.push(s);
  // 重建 images, 异步加载 Image
  _canvasState.images.length = 0;
  for (const im of (snap.images || [])) {
    const obj = { id: im.id, x: im.x, y: im.y, w: im.w, h: im.h, src: im.src };
    if (im.src) {
      obj.img = new Image();
      obj.img.onload = () => _canvasRedraw();   // 加载完触发重绘
      obj.img.src = im.src;
    }
    _canvasState.images.push(obj);
  }
}
function _canvasPushHistory() {
  const snap = _canvasMakeSnapshot();
  _canvasState.history.length = _canvasState.histIdx + 1;
  _canvasState.history.push(snap);
  if (_canvasState.history.length > 50) _canvasState.history.shift();
  _canvasState.histIdx = _canvasState.history.length - 1;
  _canvasSyncPageMeta();
  _canvasRefreshToolbar();
}
function _canvasUndo() {
  if (_canvasState.histIdx <= 0) return;
  _canvasState.histIdx--;
  _canvasRestoreSnapshot(_canvasState.history[_canvasState.histIdx]);
  _canvasState.selection = null;
  _dbgLastStrokesCount = _canvasState.strokes.length;
  _canvasSyncPageMeta();
  _canvasRedraw();
  _canvasRefreshToolbar();
}
function _canvasRedo() {
  if (_canvasState.histIdx >= _canvasState.history.length - 1) return;
  _canvasState.histIdx++;
  _canvasRestoreSnapshot(_canvasState.history[_canvasState.histIdx]);
  _canvasState.selection = null;
  _canvasSyncPageMeta();
  _canvasRedraw();
  _canvasRefreshToolbar();
}

// 笔画的 bounding box (含线宽)
function _strokeBBox(s) {
  if (!s || !s.points || !s.points.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of s.points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = (s.width || 1) / 2;
  return { x: minX - pad, y: minY - pad, w: (maxX - minX) + pad * 2, h: (maxY - minY) + pad * 2 };
}
function _bboxesOverlap(a, b) {
  if (!a || !b) return false;
  return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
}
function _pointInBBox(p, b) {
  if (!b) return false;
  return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
}
// 点到线段距离 — 橡皮判断用
function _pointSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}
function _strokeNearPoint(s, x, y, threshold) {
  if (!s || !s.points || !s.points.length) return false;
  const th = threshold + (s.width || 1) / 2;
  // 先粗筛 bbox
  const b = _strokeBBox(s);
  if (!b || !_pointInBBox({ x, y }, { x: b.x - th, y: b.y - th, w: b.w + th * 2, h: b.h + th * 2 })) return false;
  if (s.points.length === 1) {
    return Math.hypot(s.points[0].x - x, s.points[0].y - y) <= th;
  }
  for (let i = 1; i < s.points.length; i++) {
    if (_pointSegDist(x, y, s.points[i-1].x, s.points[i-1].y, s.points[i].x, s.points[i].y) <= th) return true;
  }
  return false;
}

// 选区相关
function _canvasRecalcSelectionBBox() {
  const sel = _canvasState.selection;
  if (!sel || !sel.ids || !sel.ids.size) { _canvasState.selection = null; return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of _canvasState.strokes) {
    if (!sel.ids.has(s.id)) continue;
    const b = _strokeBBox(s);
    if (!b) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  if (minX === Infinity) { _canvasState.selection = null; return; }
  sel.bbox = { x: minX - 6, y: minY - 6, w: (maxX - minX) + 12, h: (maxY - minY) + 12 };
}

// === 渲染 ===
function _canvasGetCtx() {
  const canvas = document.getElementById('cvp-canvas');
  if (!canvas) return null;
  return canvas.getContext('2d');
}

// 抖动修正:指数移动平均 (EMA) 平滑笔尖位置
// stab=0 → alpha=1 (无修正), stab=10 → alpha≈0.17 (强修正, 笔触跟随有 lag)
// 平滑后的点会用作 stroke 数据存储, 渲染时直接画
function _canvasSmoothPoint(rawX, rawY) {
  const stab = _canvasState.stabilize || 0;
  if (stab <= 0) return { x: rawX, y: rawY };
  const stroke = _canvasState.currentStroke;
  if (!stroke || !stroke.points || !stroke.points.length) return { x: rawX, y: rawY };
  const last = stroke.points[stroke.points.length - 1];
  const alpha = Math.max(0.1, 1 - stab / 12);
  return {
    x: alpha * rawX + (1 - alpha) * last.x,
    y: alpha * rawY + (1 - alpha) * last.y,
  };
}

// ===== 调试 overlay (Kayu 2026-05-29 报"画着画着笔画消失") =====
// 默认隐藏。仅当 strokes 突然减少时 (alarm) 才出现, 5 秒后自动消失。
let _dbgLastStrokesCount = 0;
let _dbgLastEvent = '';
let _dbgAlarmTimer = null;
function _dbgUpdate(eventLabel) {
  if (eventLabel) _dbgLastEvent = eventLabel;
  const cur = (_canvasState.strokes || []).length;
  const dropped = cur < _dbgLastStrokesCount;
  if (dropped) {
    _dbgLastEvent = `${_dbgLastStrokesCount}→${cur} via ${eventLabel || _dbgLastEvent}`;
    const el = document.getElementById('cvp-debug');
    if (el) {
      el.classList.add('alarm');
      el.textContent = `⚠ ${_dbgLastEvent}`;
      if (_dbgAlarmTimer) clearTimeout(_dbgAlarmTimer);
      _dbgAlarmTimer = setTimeout(() => {
        const ee = document.getElementById('cvp-debug');
        if (ee) ee.classList.remove('alarm');
      }, 5000);
    }
  }
  _dbgLastStrokesCount = cur;
}
function _canvasRedraw() {
  // alarm 监测: 每次 redraw 检查 strokes 是否突然减少 (用户主动操作会更新 baseline, 这里仅捕获"莫名消失")
  _dbgUpdate('redraw');
  const ctx = _canvasGetCtx();
  if (!ctx) return;
  const dpr = _canvasState.dpr || 1;
  // ctx.scale 应用在初始化时, 这里坐标按 CSS px 操作
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);     // reset 给 clear 用
  const canvas = ctx.canvas;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // 应用 DPR
  // 背景 (白)
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, _canvasState.w, _canvasState.h);
  // 先画图片 (放在笔下面)
  for (const im of (_canvasState.images || [])) {
    if (im.img && im.img.complete && im.img.naturalWidth > 0) {
      try { ctx.drawImage(im.img, im.x, im.y, im.w, im.h); } catch (_) {}
    }
  }
  // 再画笔画
  for (const s of _canvasState.strokes) _canvasDrawStroke(ctx, s);
  if (_canvasState.currentStroke) _canvasDrawStroke(ctx, _canvasState.currentStroke);
  // 选区框 + 手柄
  if (_canvasState.selection && _canvasState.selection.bbox) {
    const b = _canvasState.selection.bbox;
    ctx.save();
    ctx.strokeStyle = '#3B82F6';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(b.x, b.y, b.w, b.h);
    ctx.setLineDash([]);
    // 右下角缩放手柄
    ctx.fillStyle = '#3B82F6';
    ctx.fillRect(b.x + b.w - 8, b.y + b.h - 8, 14, 14);
    ctx.restore();
  }
  // 框选预览
  if (_canvasState.marquee) {
    const m = _canvasState.marquee;
    const x = Math.min(m.x0, m.x1), y = Math.min(m.y0, m.y1);
    const w = Math.abs(m.x1 - m.x0), h = Math.abs(m.y1 - m.y0);
    ctx.save();
    ctx.strokeStyle = '#3B82F6';
    ctx.fillStyle = 'rgba(59,130,246,0.10)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }
  ctx.restore();
}
// 压感曲线 — pressure (0~1) → 笔粗倍数, 范围受 pressureRange 控制
// pressureRange=0 → 全 1.0 (无对比); pressureRange=10 → 范围 0~2 (极致)
// 默认 4 → 范围约 0.6~1.4 (自然), Kayu 2026-05-29 反馈之前太陡 ↓
function _mapPressureToScale(p) {
  if (p == null || !Number.isFinite(p)) return 1;
  const rangeStrength = (_canvasState.pressureRange != null ? _canvasState.pressureRange : 4) / 10;
  // 中心点 1.0, 围绕 ±range 调整
  // p=0 → 1 - range; p=0.5 → 1; p=1 → 1 + range
  const scale = 1 + (p - 0.5) * rangeStrength * 2;
  return Math.max(0.15, Math.min(2.0, scale));
}
// 判断这条 stroke 是否有压感数据 (任一点 p 不是 1 / 不存在 一致值)
function _strokeHasPressure(s) {
  if (!s || !s.points || s.points.length < 2) return false;
  const first = s.points[0].p;
  if (first == null) return false;
  for (let i = 1; i < s.points.length; i++) {
    const pi = s.points[i].p;
    if (pi == null) return false;
    // 任何一点跟首点差距 > 0.02 → 视为有压感
    if (Math.abs(pi - first) > 0.02) return true;
  }
  // 全部一致, 仍当固定宽度 (不浪费分段)
  return false;
}

function _canvasDrawStroke(ctx, s) {
  if (!s || !s.points || !s.points.length) return;
  ctx.save();
  ctx.strokeStyle = s.color || '#000';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const pts = s.points;
  const baseW = s.width || 2;
  // 单点 → 画个小圆 (用首点 pressure 决定大小)
  if (pts.length < 2) {
    const p = pts[0].p != null ? pts[0].p : 1;
    const r = (baseW * _mapPressureToScale(p)) / 2;
    ctx.fillStyle = s.color || '#000';
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, Math.max(0.5, r), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  // 无压感 (或全一致) → 原路径一次画完, 性能好
  if (!_strokeHasPressure(s)) {
    ctx.lineWidth = baseW;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const cx = (pts[i].x + pts[i+1].x) / 2;
      const cy = (pts[i].y + pts[i+1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, cx, cy);
    }
    ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    ctx.stroke();
    ctx.restore();
    return;
  }
  // 有压感 → 每相邻两点一段 Catmull-Rom→Bezier 曲线 (比 lineTo 直线段平滑得多)
  // Catmull-Rom 4 控制点: p[i-1], p[i], p[i+1], p[i+2] → 段就是 p[i]→p[i+1] 这段曲线
  // 转 Bezier: cp1 = p[i] + (p[i+1] - p[i-1]) / 6;  cp2 = p[i+1] - (p[i+2] - p[i]) / 6
  // 段宽度仍按压感平均 (Canvas lineWidth 段内不能渐变, 所以靠"段细"模拟渐变)
  const smoothP = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)].p != null ? pts[Math.max(0, i - 1)].p : 1;
    const b = pts[i].p != null ? pts[i].p : 1;
    const c = pts[Math.min(pts.length - 1, i + 1)].p != null ? pts[Math.min(pts.length - 1, i + 1)].p : 1;
    smoothP[i] = (a + b + c) / 3;
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i+1];
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 2)];
    const avgP = (smoothP[i] + smoothP[i+1]) / 2;
    ctx.lineWidth = Math.max(0.3, baseW * _mapPressureToScale(avgP));
    // Catmull-Rom → Bezier 控制点 (tension=0.5 标准)
    const cp1x = a.x + (b.x - prev.x) / 6;
    const cp1y = a.y + (b.y - prev.y) / 6;
    const cp2x = b.x - (next.x - a.x) / 6;
    const cp2y = b.y - (next.y - a.y) / 6;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, b.x, b.y);
    ctx.stroke();
  }
  ctx.restore();
}

// 缩放手柄 hit test (右下角 14px)
function _canvasHandleHit(x, y) {
  const sel = _canvasState.selection;
  if (!sel || !sel.bbox) return null;
  const b = sel.bbox;
  if (x >= b.x + b.w - 10 && x <= b.x + b.w + 10 && y >= b.y + b.h - 10 && y <= b.y + b.h + 10) {
    return 'scale-br';
  }
  return null;
}

function openCanvasPage(opts) {
  _canvasState.open = true;
  _canvasState.origin = (opts && opts.origin) || 'summary-editor';
  _canvasState.pagesSidebarOpen = false;
  // 检查草稿 — 上次未保存退出过 → 询问是否恢复
  const draft = _canvasLoadDraft();
  if (draft && Array.isArray(draft.pages) && draft.pages.length) {
    const ageMin = Math.max(1, Math.round((Date.now() - (draft.savedAt || 0)) / 60000));
    const pageCount = draft.pages.length;
    const ok = confirm(`检测到上次未保存的画布草稿 (${pageCount} 页, 保存于 ${ageMin} 分钟前)\n\n要恢复继续画吗?\n\n确定 = 恢复草稿\n取消 = 丢弃草稿, 新建空白画布`);
    if (ok) {
      // 恢复 pages
      _canvasState.pages = draft.pages.map(p => {
        const np = {
          id: p.id || ('p-' + Math.random().toString(36).slice(2, 10)),
          strokes: Array.isArray(p.strokes) ? p.strokes : [],
          images: [],
          history: [{ strokes: p.strokes || [], images: [] }],
          histIdx: 0,
        };
        // 重建 Image 对象 (从 src)
        for (const im of (p.images || [])) {
          const obj = { id: im.id, x: im.x, y: im.y, w: im.w, h: im.h, src: im.src };
          if (im.src) {
            obj.img = new Image();
            obj.img.onload = () => _canvasRedraw();
            obj.img.src = im.src;
          }
          np.images.push(obj);
        }
        return np;
      });
      const restoredIdx = Math.max(0, Math.min(_canvasState.pages.length - 1, draft.activePageIdx || 0));
      _canvasBindPage(restoredIdx);
      _canvasClearDraft();  // 恢复后清掉草稿 (避免下次重复 prompt)
      showToast(`已恢复草稿 (${pageCount} 页)`);
    } else {
      _canvasClearDraft();
      _canvasState.pages = [_canvasNewPage()];
      _canvasBindPage(0);
    }
  } else {
    // 没草稿 → 新建空页
    _canvasState.pages = [_canvasNewPage()];
    _canvasBindPage(0);
  }
  _canvasState.selection = null;
  _canvasState.currentStroke = null;
  _canvasState.marquee = null;
  _canvasState.tool = 'pen';
  _canvasState._diagShown = false;
  _canvasState._penSeen = false;
  const page = document.getElementById('canvas-page');
  if (page) page.classList.remove('hidden');
  document.body.classList.add('canvas-open');
  // 渲染工具栏 + 初始化 canvas size
  _canvasRefreshToolbar();
  // 延后到下一帧再初始化 canvas (DOM 显示后 getBoundingClientRect 才准)
  requestAnimationFrame(() => {
    _canvasInitSize();
    _canvasBindEvents();
    _canvasBindWindowDiag();
    _canvasBindPageTouchBlock();
    _canvasRedraw();
    _dbgLastStrokesCount = 0;  // 重置 alarm 比对基线
  });
}

// 整个 canvas-page 级别的 touch 拦截 — Pencil 在 toolbar / stage padding 上也不能触发 iOS 手势
// 注意:不能在 toolbar 按钮上 preventDefault, 否则点击失效。在 capture phase 用 stopPropagation 跳过 button
function _canvasBindPageTouchBlock() {
  const page = document.getElementById('canvas-page');
  if (!page || page._touchBound) return;
  page._touchBound = true;
  ['touchstart', 'touchmove'].forEach(ev => {
    page.addEventListener(ev, (e) => {
      // 在交互元素上 (按钮 / input / 滑条 / label) 不 preventDefault, 让 iOS 处理 tap
      // 也豁免侧栏 / popover 整个区域 — 它们里面有非 button 元素 (div 卡片 / mask) 需要点击
      const t = e.target;
      if (t && t.closest && t.closest('button, input, label, [role="button"], #cvp-pages-sidebar, #cvp-popover')) return;
      // 其它区域 (canvas / stage padding / topbar 空白) 全 reject
      e.preventDefault();
    }, { passive: false });
  });
}

// 保留这些 noop listener — 加上后用户反馈"笔画消失" bug 没了, 不确定根因, 保险起见保留 (Heisenbug 调试常见)
// callback 全空, 不做任何写 DOM 操作, 避免触发额外的 layout
function _canvasBindWindowDiag() {
  if (window._canvasDiagBound) return;
  window._canvasDiagBound = true;
  window.addEventListener('resize', () => {});
  window.addEventListener('orientationchange', () => {});
  document.addEventListener('visibilitychange', () => {});
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {});
    window.visualViewport.addEventListener('scroll', () => {});
  }
  // 不监听 click capture — 那会被每次 click 触发 closest 查询, 可能拖慢 pointer events 节奏
}
function closeCanvasPage() {
  const page = document.getElementById('canvas-page');
  if (page) page.classList.add('hidden');
  document.body.classList.remove('canvas-open');
  _canvasState.open = false;
  // 清干净 (下次 open 会重置 pages)
  _canvasState.pages = [];
  _canvasState.activePageIdx = 0;
  _canvasState.pagesSidebarOpen = false;
  _canvasState.strokes = [];
  _canvasState.images = [];
  _canvasState.history = [];
  _canvasState.histIdx = -1;
  _canvasState.selection = null;
  _canvasState.currentStroke = null;
}
function _canvasInitSize() {
  const canvas = document.getElementById('cvp-canvas');
  const stage = document.getElementById('cvp-stage');
  if (!canvas || !stage) return;
  const r = stage.getBoundingClientRect();
  const w = Math.max(100, Math.floor(r.width));
  const h = Math.max(100, Math.floor(r.height));
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  _canvasState.dpr = dpr;
  _canvasState.w = w;
  _canvasState.h = h;
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  // 这次只设尺寸, transform 应用在每次 redraw 开头 (setTransform)
}
function _canvasBindEvents() {
  const canvas = document.getElementById('cvp-canvas');
  if (!canvas || canvas._bound) return;
  canvas._bound = true;
  canvas.style.touchAction = 'none';   // 关键: 阻止 iOS 双指缩放/滑动
  // 多层防 iOS Pencil 触发"选择内容"高亮 / "Scribble" / contextmenu
  ['selectstart', 'dragstart', 'contextmenu', 'gesturestart', 'gesturechange', 'gestureend'].forEach(ev => {
    canvas.addEventListener(ev, (e) => e.preventDefault());
  });
  // ⭐ iOS Safari 关键: Pencil 触发 Scribble / "选择并显示拷贝菜单" 是走 TouchEvents 的,
  // 光拦 PointerEvents 不够 — Safari 同时分发两套事件流, 必须 touch 也 preventDefault
  // 否则 iOS 会判断"Pencil 划过文本" → 弹 Edit Menu (拷贝/查找/翻译...)
  ['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach(ev => {
    canvas.addEventListener(ev, (e) => {
      e.preventDefault();   // 阻止 iOS 默认手势, pointer events 仍正常分发
    }, { passive: false });
  });
  let dragLast = null;     // pointermove 上次位置 (移/缩放用)
  let scaleAnchor = null;  // 缩放时的固定锚点和原始 bbox
  function localXY(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  // 真实压感:Apple Pencil / Wacom / Surface Pen 通过 PointerEvents 的 e.pressure 报告 (0~1)
  function _readPressure(e) {
    const p = e.pressure;
    if (p > 0 && p < 1 && Math.abs(p - 0.5) > 0.001) {
      return p;
    }
    return 1;   // 没法判定 → 固定宽度 (退化到旧行为)
  }
  // 当前激活的 pointerId — 只跟踪第一根, 其它 (多指/手掌误触) 一律忽略
  let _activePointerId = null;
  // RAF 节流: pointermove 60Hz 触发, 但 redraw 集成到下一帧, 避免每个 move 都同步重渲整个 canvas
  let _moveRAF = null;
  function _scheduleRedraw() {
    if (_moveRAF) return;
    _moveRAF = requestAnimationFrame(() => { _moveRAF = null; _canvasRedraw(); });
  }
  canvas.addEventListener('pointerdown', (e) => {
    // Palm rejection — 区分手和笔 (Kayu 2026-05-29 反馈: 画字时 iOS 误把 Pencil 当"选择内容"高亮)
    if (e.pointerType === 'pen') {
      _canvasState._penSeen = true;   // 标记本次会话用过 pen
    } else if (e.pointerType === 'touch') {
      // 模式 1: 仅笔模式 — touch 全 reject
      if (_canvasState.inputMode === 'pen-only') {
        e.preventDefault();
        return;
      }
      // 模式 2: auto + 已见 pen → 后续 touch (手掌/误触) 拒掉
      if (_canvasState._penSeen) {
        e.preventDefault();
        return;
      }
    }
    // 关键保护 1: 只接受 primary pointer (主指), 多指 / Pencil + 手掌 同时下 → 丢非主
    if (!e.isPrimary) { e.preventDefault(); return; }
    // 关键保护 2: 若 currentStroke 还在 (上一次 pointerup 漏触发 / cancel 没清),
    // 先把它入 strokes 库, 别让新 down 直接覆盖丢笔画
    if (_canvasState.currentStroke && _canvasState.currentStroke.points && _canvasState.currentStroke.points.length >= 1) {
      _canvasState.strokes.push(_canvasState.currentStroke);
      _canvasState.currentStroke = null;
      _canvasPushHistory();
    }
    e.preventDefault();
    _activePointerId = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    const p = localXY(e);
    if (_canvasState.tool === 'pen') {
      _canvasState.currentStroke = {
        id: 'st-' + Math.random().toString(36).slice(2, 10),
        color: _canvasState.color,
        width: _canvasState.width,
        points: [{ x: p.x, y: p.y, p: _readPressure(e) }],
      };
      _canvasState.selection = null;
      _scheduleRedraw();
    } else if (_canvasState.tool === 'eraser') {
      _canvasEraseAt(p.x, p.y);
      dragLast = p;
    } else if (_canvasState.tool === 'select') {
      // 优先看缩放手柄
      const handle = _canvasHandleHit(p.x, p.y);
      if (handle === 'scale-br' && _canvasState.selection) {
        _canvasState.selection.mode = 'scale-br';
        const b = _canvasState.selection.bbox;
        scaleAnchor = { ax: b.x, ay: b.y, origW: b.w, origH: b.h, origStrokes: JSON.parse(JSON.stringify(_canvasState.strokes.filter(s => _canvasState.selection.ids.has(s.id)))) };
        dragLast = p;
        return;
      }
      // 点选区内部 → 拖动
      if (_canvasState.selection && _pointInBBox(p, _canvasState.selection.bbox)) {
        _canvasState.selection.mode = 'move';
        dragLast = p;
        return;
      }
      // 否则开始框选
      _canvasState.selection = null;
      _canvasState.marquee = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      _canvasRedraw();
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    // 忽略非激活 pointer (多指/手掌)
    if (_activePointerId != null && e.pointerId !== _activePointerId) return;
    // Palm rejection — touch 在 pen 模式 / 已见 pen 时直接 swallow
    if (e.pointerType === 'touch' && (_canvasState.inputMode === 'pen-only' || _canvasState._penSeen)) {
      e.preventDefault();
      return;
    }
    // 笔工具 — 用 getCoalescedEvents 把 60Hz pointermove 内合并掉的所有原始 sub-events 拿出来,
    // Apple Pencil 原始报告频率 240Hz, 一帧能合 4 个点; 不拿出来就丢 3/4 采样 → 笔触锯齿/卡
    if (_canvasState.currentStroke) {
      const subs = (e.getCoalescedEvents && typeof e.getCoalescedEvents === 'function')
        ? e.getCoalescedEvents() : null;
      const events = (subs && subs.length) ? subs : [e];
      const pts = _canvasState.currentStroke.points;
      for (const ev of events) {
        const sp = localXY(ev);
        const last = pts[pts.length - 1];
        // 间距 < 0.8px 跳过 (比之前 1.5px 更密, 适合高采样率)
        if (last && Math.hypot(sp.x - last.x, sp.y - last.y) < 0.8) continue;
        // 应用抖动修正 (开启时), 否则直接 raw 点
        const sm = _canvasSmoothPoint(sp.x, sp.y);
        pts.push({ x: sm.x, y: sm.y, p: _readPressure(ev) });
      }
      _scheduleRedraw();
      return;
    }
    const p = localXY(e);
    if (_canvasState.tool === 'eraser' && (e.buttons & 1 || e.pressure > 0)) {
      _canvasEraseAt(p.x, p.y);
      dragLast = p;
    } else if (_canvasState.marquee) {
      _canvasState.marquee.x1 = p.x;
      _canvasState.marquee.y1 = p.y;
      _scheduleRedraw();
    } else if (_canvasState.selection && _canvasState.selection.mode === 'move' && dragLast) {
      const dx = p.x - dragLast.x, dy = p.y - dragLast.y;
      for (const s of _canvasState.strokes) {
        if (!_canvasState.selection.ids.has(s.id)) continue;
        for (const pt of s.points) { pt.x += dx; pt.y += dy; }
      }
      _canvasState.selection.bbox.x += dx;
      _canvasState.selection.bbox.y += dy;
      dragLast = p;
      _scheduleRedraw();
    } else if (_canvasState.selection && _canvasState.selection.mode === 'scale-br' && scaleAnchor) {
      // 以 (ax, ay) 为锚, 拖动右下角缩放
      const newW = Math.max(20, p.x - scaleAnchor.ax);
      const newH = Math.max(20, p.y - scaleAnchor.ay);
      const sx = newW / scaleAnchor.origW;
      const sy = newH / scaleAnchor.origH;
      // 等比 (取较大方向, 避免变形)? 用户可能要等比, 也可能要自由. 默认等比, 取 min
      const ratio = Math.min(sx, sy);
      const finalW = scaleAnchor.origW * ratio;
      const finalH = scaleAnchor.origH * ratio;
      // 重建 strokes 中的选中部分: pt = ax + (origPt.x - ax) * ratio
      const origMap = new Map(scaleAnchor.origStrokes.map(s => [s.id, s]));
      for (const s of _canvasState.strokes) {
        if (!_canvasState.selection.ids.has(s.id)) continue;
        const orig = origMap.get(s.id);
        if (!orig) continue;
        for (let i = 0; i < s.points.length; i++) {
          s.points[i].x = scaleAnchor.ax + (orig.points[i].x - scaleAnchor.ax) * ratio;
          s.points[i].y = scaleAnchor.ay + (orig.points[i].y - scaleAnchor.ay) * ratio;
        }
        s.width = (orig.width || 2) * ratio;
      }
      _canvasState.selection.bbox = { x: scaleAnchor.ax, y: scaleAnchor.ay, w: finalW, h: finalH };
      _scheduleRedraw();
    }
  });
  canvas.addEventListener('pointerup', (e) => {
    // 仅处理 active pointer 的 up; 别的 (多指/手掌) up 不影响主笔
    if (_activePointerId != null && e.pointerId !== _activePointerId) return;
    _activePointerId = null;
    // 取消 pending RAF, 立即同步落地一次, 保证 currentStroke 入库前最后一帧渲染到位
    if (_moveRAF) { cancelAnimationFrame(_moveRAF); _moveRAF = null; }
    if (_canvasState.currentStroke) {
      // 抖动修正模式下补一个 raw 末点, 否则平滑后笔触末端会比实际位置短一截
      if (_canvasState.stabilize > 0) {
        const p = localXY(e);
        const pts = _canvasState.currentStroke.points;
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 2) {
          pts.push({ x: p.x, y: p.y, p: _readPressure(e) });
        }
      }
      // 笔画结束 — 入 strokes
      const justFinished = _canvasState.currentStroke;
      _canvasState.strokes.push(justFinished);
      _canvasState.currentStroke = null;
      _canvasPushHistory();
      _canvasRedraw();
    } else if (_canvasState.marquee) {
      // 框选结束 — 算出选中的 strokes
      const m = _canvasState.marquee;
      const rect = {
        x: Math.min(m.x0, m.x1), y: Math.min(m.y0, m.y1),
        w: Math.abs(m.x1 - m.x0), h: Math.abs(m.y1 - m.y0),
      };
      _canvasState.marquee = null;
      if (rect.w > 4 && rect.h > 4) {
        const ids = new Set();
        for (const s of _canvasState.strokes) {
          const b = _strokeBBox(s);
          if (_bboxesOverlap(b, rect)) ids.add(s.id);
        }
        if (ids.size) {
          _canvasState.selection = { ids, bbox: null, mode: 'idle' };
          _canvasRecalcSelectionBBox();
        }
      }
      _canvasRedraw();
    } else if (_canvasState.selection && (_canvasState.selection.mode === 'move' || _canvasState.selection.mode === 'scale-br')) {
      _canvasState.selection.mode = 'idle';
      scaleAnchor = null;
      _canvasPushHistory();
    } else if (_canvasState.tool === 'eraser') {
      _canvasPushHistory();
    }
    dragLast = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
  });
  canvas.addEventListener('pointercancel', (e) => {
    if (_activePointerId != null && e.pointerId !== _activePointerId) return;
    _activePointerId = null;
    if (_moveRAF) { cancelAnimationFrame(_moveRAF); _moveRAF = null; }
    // cancel 不是 up — 笔画半途取消 (如 iOS 滑出/手势), 保住已画的部分: push 入 strokes
    // 这避免 currentStroke 被丢, 用户画一半被系统打断后整笔消失
    if (_canvasState.currentStroke && _canvasState.currentStroke.points && _canvasState.currentStroke.points.length >= 1) {
      _canvasState.strokes.push(_canvasState.currentStroke);
      _canvasState.currentStroke = null;
      _canvasPushHistory();
    }
    _canvasState.marquee = null;
    if (_canvasState.selection) _canvasState.selection.mode = 'idle';
    dragLast = null;
    scaleAnchor = null;
    _canvasRedraw();
  });
  // 窗口 resize → 重新初始化 (按比例保留 strokes 较复杂, 简单起见: 不缩放, 只重设 canvas size 让用户继续画)
  window.addEventListener('resize', () => {
    if (!_canvasState.open) return;
    _canvasInitSize();
    _canvasRedraw();
  });
}

function _canvasEraseAt(x, y) {
  const th = 8;  // 容差
  const before = _canvasState.strokes.length;
  _canvasState.strokes = _canvasState.strokes.filter(s => !_strokeNearPoint(s, x, y, th));
  if (_canvasState.strokes.length !== before) {
    _dbgLastStrokesCount = _canvasState.strokes.length;   // 先重置 baseline, 再 redraw, 防 alarm 误报
    _canvasRedraw();
  }
}

// === 工具栏 ===
function _canvasRefreshToolbar() {
  const tb = document.getElementById('cvp-toolbar');
  if (!tb) return;
  const st = _canvasState;
  const canUndo = st.histIdx > 0;
  const canRedo = st.histIdx < st.history.length - 1;
  // 笔工具按钮:颜色/笔粗合并进它的 popover, 工具栏不再单独显示
  // 笔下方一个小色条预览当前笔的颜色 + 粗细, GoodNotes 风格
  const isPen = st.tool === 'pen';
  tb.innerHTML = `
    <button class="cvp-tool cvp-tool-pen ${isPen ? 'active' : ''}" data-action="canvas-tool" data-tool="pen" title="笔 (再点配置颜色/笔粗)">
      <span class="ico-pencil"></span>
      <span class="cvp-pen-preview" style="background:${esc(st.color)}; height:${Math.max(2, Math.min(6, st.width / 4))}px;"></span>
    </button>
    <button class="cvp-tool ${st.tool === 'eraser' ? 'active' : ''}" data-action="canvas-tool" data-tool="eraser" title="橡皮">
      <span class="ico-eraser"></span>
    </button>
    <button class="cvp-tool ${st.tool === 'select' ? 'active' : ''}" data-action="canvas-tool" data-tool="select" title="选择">
      <span class="ico-select"></span>
    </button>
    <button class="cvp-tool" data-action="canvas-insert-image" title="插入图片">
      <span class="ico-image"></span>
      <input type="file" accept="image/*" id="cvp-image-input" hidden>
    </button>
    <span class="cvp-sep"></span>
    <button class="cvp-tool" data-action="canvas-undo" ${canUndo ? '' : 'disabled'} title="撤销">
      <span class="ico-undo"></span>
    </button>
    <button class="cvp-tool" data-action="canvas-redo" ${canRedo ? '' : 'disabled'} title="重做">
      <span class="ico-redo"></span>
    </button>
    <button class="cvp-tool cvp-tool-clear" data-action="canvas-clear" title="清空当前页">
      <span class="ico-trash"></span>
    </button>
    <span class="cvp-spacer"></span>
    <button class="cvp-tool cvp-tool-pages" data-action="canvas-pages-toggle" title="页面 (点开看缩略图 / 新增页)">
      <span class="ico-pages"></span>
      <span class="cvp-page-num">${(_canvasState.activePageIdx ?? 0) + 1}/${(_canvasState.pages || []).length || 1}</span>
    </button>
  `;
  // 顶栏识别按钮态同步
  const ocrBtn = document.getElementById('cvp-topbar-ocr');
  if (ocrBtn) {
    if (_canvasState.ocrPending) {
      ocrBtn.classList.add('pending');
      ocrBtn.disabled = true;
      ocrBtn.textContent = '识别中…';
    } else {
      ocrBtn.classList.remove('pending');
      ocrBtn.disabled = false;
      ocrBtn.textContent = '识别';
    }
  }
}

// 笔工具设置 — 整合颜色 + 笔粗 + 压感 + 抖动修正 + 输入方式 (Kayu 2026-05-29)
// 单击笔按钮:首次切到笔工具, 再单击 toggle 此 popover
function _canvasOpenPenSettingsPopover(anchorBtn) {
  const pop = document.getElementById('cvp-popover');
  if (!pop) return;
  const slots = _canvasState.colorSlots;
  const active = _canvasState.activeSlotIdx;
  const cur = _canvasState.color;
  pop.innerHTML = `
    <div class="cvp-pop-section">
      <div class="cvp-pop-title">颜色槽 <span class="cvp-pop-hint-inline">点选 / 用下方"自定义"改 active 槽颜色</span></div>
      <div class="cvp-pop-row">
        ${slots.map((c, i) => `<button class="cvp-color-chip ${i === active ? 'active' : ''}" data-action="canvas-pick-color-slot" data-idx="${i}" style="background:${esc(c)};" title="槽 ${i + 1}"></button>`).join('')}
      </div>
      <div class="cvp-pop-row">
        <label class="cvp-color-custom">
          <input type="color" id="cvp-color-input" value="${esc(cur)}">
          <span>改"槽 ${active + 1}"的颜色</span>
        </label>
      </div>
    </div>
    <div class="cvp-pop-section">
      <div class="cvp-pop-title">笔粗</div>
      <div class="cvp-pop-row cvp-width-row">
        ${_CV_WIDTHS.map(w => `<button class="cvp-width-chip ${w === _canvasState.width ? 'active' : ''}" data-action="canvas-pick-width" data-w="${w}">
          <span class="cvp-width-preview" style="width:${Math.min(24, w + 4)}px; height:${Math.min(24, w + 4)}px; background:${esc(cur)};"></span>
        </button>`).join('')}
      </div>
      <div class="cvp-pop-row">
        <input type="range" id="cvp-width-slider" min="1" max="30" value="${_canvasState.width}" class="cvp-width-slider">
        <span class="cvp-width-num" id="cvp-width-num">${_canvasState.width}</span>
      </div>
    </div>
    <div class="cvp-pop-section">
      <div class="cvp-pop-title">压感曲线</div>
      <div class="cvp-pop-row">
        <input type="range" id="cvp-press-slider" min="0" max="10" value="${_canvasState.pressureRange}" class="cvp-width-slider">
        <span class="cvp-width-num" id="cvp-press-num">${_canvasState.pressureRange}</span>
      </div>
      <div class="cvp-pop-hint">0 = 关闭压感 · 越大粗细对比越强 (Pencil 等才有效)</div>
    </div>
    <div class="cvp-pop-section">
      <div class="cvp-pop-title">抖动修正</div>
      <div class="cvp-pop-row">
        <input type="range" id="cvp-stab-slider" min="0" max="10" value="${_canvasState.stabilize}" class="cvp-width-slider">
        <span class="cvp-width-num" id="cvp-stab-num">${_canvasState.stabilize}</span>
      </div>
      <div class="cvp-pop-hint">0 = 关闭 · 越大笔触越平滑 (但跟随会延迟)</div>
    </div>
    <div class="cvp-pop-section">
      <div class="cvp-pop-title">输入方式</div>
      <div class="cvp-pop-row cvp-input-mode-row">
        <button class="cvp-mode-chip ${_canvasState.inputMode === 'auto' ? 'active' : ''}" data-action="canvas-pick-input-mode" data-mode="auto">自动</button>
        <button class="cvp-mode-chip ${_canvasState.inputMode === 'pen-only' ? 'active' : ''}" data-action="canvas-pick-input-mode" data-mode="pen-only">仅笔</button>
      </div>
      <div class="cvp-pop-hint">自动:见过 Pencil 后, 手指 / 手掌都拒。仅笔:永远只接 Pencil。</div>
    </div>
  `;
  _canvasShowPopover(pop, anchorBtn);
  // 颜色 native picker — 改的是当前 active 槽的色
  const inp = document.getElementById('cvp-color-input');
  if (inp) {
    let _slotEditTimer = null;
    inp.addEventListener('input', () => {
      const idx = _canvasState.activeSlotIdx;
      _canvasState.colorSlots[idx] = inp.value;
      _canvasState.color = inp.value;
      _canvasRefreshToolbar();
      // 重渲 popover 让槽颜色 chip 跟着更新 — 防抖一下别抖
      if (_slotEditTimer) clearTimeout(_slotEditTimer);
      _slotEditTimer = setTimeout(() => {
        try { localStorage.setItem('psfocus_canvasColorSlots', JSON.stringify(_canvasState.colorSlots)); } catch (_) {}
        // 刷新 popover 让槽 chip 颜色变化可见
        const slot = document.querySelector(`.cvp-color-chip[data-idx="${idx}"]`);
        if (slot) slot.style.background = inp.value;
      }, 150);
    });
  }
  // 笔粗滑条 — 持久化 width
  const slider = document.getElementById('cvp-width-slider');
  const num = document.getElementById('cvp-width-num');
  if (slider) slider.addEventListener('input', () => {
    _canvasState.width = parseInt(slider.value, 10) || 3;
    if (num) num.textContent = _canvasState.width;
    try { localStorage.setItem('psfocus_canvasWidth', String(_canvasState.width)); } catch (_) {}
    _canvasRefreshToolbar();
  });
  // 抖动修正
  const stabSlider = document.getElementById('cvp-stab-slider');
  const stabNum = document.getElementById('cvp-stab-num');
  if (stabSlider) stabSlider.addEventListener('input', () => {
    _canvasState.stabilize = parseInt(stabSlider.value, 10) || 0;
    if (stabNum) stabNum.textContent = _canvasState.stabilize;
    try { localStorage.setItem('psfocus_canvasStabilize', String(_canvasState.stabilize)); } catch (_) {}
  });
  // 压感曲线
  const pressSlider = document.getElementById('cvp-press-slider');
  const pressNum = document.getElementById('cvp-press-num');
  if (pressSlider) pressSlider.addEventListener('input', () => {
    _canvasState.pressureRange = parseInt(pressSlider.value, 10);
    if (!Number.isFinite(_canvasState.pressureRange)) _canvasState.pressureRange = 4;
    if (pressNum) pressNum.textContent = _canvasState.pressureRange;
    try { localStorage.setItem('psfocus_canvasPressureRange', String(_canvasState.pressureRange)); } catch (_) {}
    _canvasRedraw();
  });
}
// 旧 width popover stub — 现在合并到笔设置 popover, 留兼容
function _canvasOpenWidthPopover(anchorBtn) { _canvasOpenPenSettingsPopover(anchorBtn); }

// 页面侧栏渲染 — 显示所有页缩略图 + 切换 / 删除
function _canvasRenderPagesSidebar() {
  const sb = document.getElementById('cvp-pages-sidebar');
  if (!sb) return;
  if (!_canvasState.pagesSidebarOpen) {
    sb.classList.add('hidden');
    return;
  }
  sb.classList.remove('hidden');
  const pages = _canvasState.pages || [];
  const active = _canvasState.activePageIdx ?? 0;
  // 缩略图: 在小 offscreen canvas 上画当前页内容缩放到 120x160
  const thumbs = pages.map((p, i) => _canvasMakePageThumbnail(p, i, 140, 180));
  sb.innerHTML = `
    <div class="cvp-pages-mask" data-action="canvas-pages-close"></div>
    <div class="cvp-pages-panel">
      <div class="cvp-pages-head">
        <span>页面 (${pages.length})</span>
        <button class="cvp-pages-add-btn" data-action="canvas-page-add" title="新增一页"><span class="ico-plus"></span>新增</button>
      </div>
      <div class="cvp-pages-list">
        ${pages.map((p, i) => `
          <div class="cvp-page-card ${i === active ? 'active' : ''}" data-action="canvas-page-switch" data-idx="${i}">
            <div class="cvp-page-thumb">${thumbs[i]}</div>
            <div class="cvp-page-foot">
              <span class="cvp-page-label">第 ${i + 1} 页</span>
              ${pages.length > 1 ? `<button class="cvp-page-del" data-action="canvas-page-delete" data-idx="${i}" title="删除"><span class="ico-x"></span></button>` : ''}
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

// 给单页生成缩略图 (SVG 形式, 笔画 + 图片框)
function _canvasMakePageThumbnail(page, idx, tw, th) {
  if (!page) return '';
  const cw = _canvasState.w || 360;
  const ch = _canvasState.h || 600;
  const scale = Math.min(tw / cw, th / ch);
  const sw = cw * scale, sh = ch * scale;
  const strokesSvg = (page.strokes || []).map(s => {
    if (!s.points || s.points.length < 2) return '';
    const d = s.points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${(p.x * scale).toFixed(1)} ${(p.y * scale).toFixed(1)}`).join(' ');
    const w = Math.max(0.4, (s.width || 2) * scale * 0.8);
    return `<path d="${d}" stroke="${esc(s.color || '#000')}" stroke-width="${w}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
  }).join('');
  // 图片用小占位框 (不嵌入实际图避免缩略图巨大)
  const imgsSvg = (page.images || []).map(im => {
    return `<rect x="${(im.x * scale).toFixed(1)}" y="${(im.y * scale).toFixed(1)}" width="${(im.w * scale).toFixed(1)}" height="${(im.h * scale).toFixed(1)}" fill="#3B82F6" fill-opacity="0.18" stroke="#3B82F6" stroke-width="1" stroke-dasharray="3 2"/>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${sw} ${sh}" width="${sw}" height="${sh}" style="background:#fff;">
    ${imgsSvg}${strokesSvg}
  </svg>`;
}
function _canvasShowPopover(pop, anchor) {
  pop.classList.remove('hidden');
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.max(8, r.left) + 'px';
    pop.style.top = (r.bottom + 6) + 'px';
    // 防超右边
    requestAnimationFrame(() => {
      const pr = pop.getBoundingClientRect();
      if (pr.right > window.innerWidth - 8) pop.style.left = Math.max(8, window.innerWidth - pr.width - 8) + 'px';
    });
  }
  // 点空白关 — 监听 pointerdown 而非 click (canvas-page 上 touchstart preventDefault 会
  // 阻断 iOS 的 click 合成, 所以监听 click 不会触发)
  const onDoc = (e) => {
    if (pop.contains(e.target)) return;
    if (e.target.closest && (e.target.closest('[data-action="canvas-open-color"]') || e.target.closest('[data-action="canvas-open-width"]'))) return;
    _canvasHidePopover();
    document.removeEventListener('pointerdown', onDoc);
  };
  setTimeout(() => document.addEventListener('pointerdown', onDoc), 50);
}
function _canvasHidePopover() {
  const pop = document.getElementById('cvp-popover');
  if (pop) pop.classList.add('hidden');
}

// 把当前画布按内容 bbox 裁剪, 导出 base64 PNG (去掉 data: 前缀) — 给 OCR 用
// 返回 null 如果画布为空
function _canvasExportCroppedBase64() {
  const canvas = document.getElementById('cvp-canvas');
  if (!canvas) return null;
  if (!_canvasState.strokes.length && !_canvasState.images.length) return null;
  _canvasState.selection = null;
  _canvasState.marquee = null;
  _canvasRedraw();
  // 计算内容 bbox (笔画 + 图片)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of _canvasState.strokes) {
    const b = _strokeBBox(s);
    if (!b) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  for (const im of (_canvasState.images || [])) {
    if (im.x < minX) minX = im.x;
    if (im.y < minY) minY = im.y;
    if (im.x + im.w > maxX) maxX = im.x + im.w;
    if (im.y + im.h > maxY) maxY = im.y + im.h;
  }
  if (!Number.isFinite(minX)) return null;
  const pad = 12;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(_canvasState.w, maxX + pad); maxY = Math.min(_canvasState.h, maxY + pad);
  const cropW = Math.max(40, maxX - minX), cropH = Math.max(40, maxY - minY);
  const dpr = _canvasState.dpr || 1;
  const off = document.createElement('canvas');
  off.width = Math.round(cropW * dpr);
  off.height = Math.round(cropH * dpr);
  off.getContext('2d').drawImage(canvas,
    Math.round(minX * dpr), Math.round(minY * dpr),
    Math.round(cropW * dpr), Math.round(cropH * dpr),
    0, 0, off.width, off.height);
  return off.toDataURL('image/png').split(',')[1];
}

// 把当前画布渲染成 PNG → 上传 CloudBase → push 到 summaryState.pendingImages
// 成功 return true, 失败 return false (并 alert)
// 不关 canvas — 调用方决定是否关
async function _canvasUploadPngToPending() {
  const canvas = document.getElementById('cvp-canvas');
  if (!canvas) return false;
  if (!_canvasState.strokes.length) return false;
  if (typeof tcbApp === 'undefined' || !tcbApp || !tcbApp.uploadFile) {
    alert('云同步还没就绪 — 无法保存画布到云图。\n请检查登录 / 网络后重试。');
    return false;
  }
  // 取消选区/框选高亮再导出 (避免蓝框入 PNG)
  _canvasState.selection = null;
  _canvasState.marquee = null;
  _canvasRedraw();
  // 裁到内容 bbox + padding
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of _canvasState.strokes) {
    const b = _strokeBBox(s);
    if (!b) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  const pad = 12;
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(_canvasState.w, maxX + pad); maxY = Math.min(_canvasState.h, maxY + pad);
  const cropW = Math.max(40, maxX - minX), cropH = Math.max(40, maxY - minY);
  const dpr = _canvasState.dpr || 1;
  const off = document.createElement('canvas');
  off.width = Math.round(cropW * dpr);
  off.height = Math.round(cropH * dpr);
  off.getContext('2d').drawImage(canvas,
    Math.round(minX * dpr), Math.round(minY * dpr),
    Math.round(cropW * dpr), Math.round(cropH * dpr),
    0, 0, off.width, off.height);
  const blob = await new Promise(res => off.toBlob(b => res(b), 'image/png'));
  if (!blob) { alert('导出 PNG 失败'); return false; }
  // 关键: uid 必须有效, 否则桌面端拉图找不到 (跟现有上传逻辑一致 — 不加 || 'anon' 兜底, 没 uid 就报错)
  if (!uid) {
    alert('未登录, 无法上传画布');
    return false;
  }
  showToast('保存画布…');
  try {
    const fname = `handwriting-${Date.now()}.png`;
    const cloudPath = `psfocus-summary-images/${uid}/${Date.now()}-${fname}`;
    const file = new File([blob], fname, { type: 'image/png' });
    const res = await tcbApp.uploadFile({ cloudPath, filePath: file });
    const fileID = res && res.fileID;
    if (!fileID) {
      alert('上传失败 (没拿到 fileID)');
      return false;
    }
    summaryState.pendingImages.push({
      id: 'img-' + Math.random().toString(36).slice(2, 10),
      cloudFileID: fileID, name: fname, uploadedAt: Date.now(),
    });
    psLog('LOG', '[canvas-upload] ok fileID=' + String(fileID).slice(0, 60));
    return true;
  } catch (err) {
    console.warn('[canvas-upload]', err);
    alert('上传失败: ' + (err && err.message || err));
    return false;
  }
}

// "插入笔记" 按钮 → 把所有页 (非空) 都上传 PNG, 进 pendingImages, 关 canvas
async function _canvasFinish() {
  const pages = _canvasState.pages || [];
  // 收集所有非空页 idx
  const nonEmpty = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if ((p.strokes && p.strokes.length) || (p.images && p.images.length)) nonEmpty.push(i);
  }
  if (!nonEmpty.length) {
    showToast('画布是空的');
    closeCanvasPage();
    return;
  }
  // 多页时依次切到每页 → 渲染 → 上传, 失败任一页就停 (保留画布让用户重试)
  let uploaded = 0;
  const origIdx = _canvasState.activePageIdx;
  for (const i of nonEmpty) {
    if (i !== _canvasState.activePageIdx) {
      _canvasBindPage(i);
      _canvasRedraw();
      // 等一帧让 redraw 完成 + image 加载
      await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    }
    const ok = await _canvasUploadPngToPending();
    if (!ok) {
      // 失败时切回原页让用户看到错误位置
      if (origIdx !== _canvasState.activePageIdx) _canvasBindPage(origIdx);
      _canvasRedraw();
      return;
    }
    uploaded++;
  }
  showToast(uploaded > 1 ? `已加 ${uploaded} 页到笔记` : '已加到笔记');
  _canvasClearDraft();   // 内容已上传到 pendingImages, 草稿不需要了
  closeCanvasPage();
  if (_summaryEditorPage.open) _renderSummaryEditorPage();
  _refreshSumPendingImagesInSheet();
}

// 新建笔记的草稿日期 helpers (Kayu 2026-05-29) — 默认 today, 可点"今日"改
function _draftDateKey() {
  const ts = summaryState.draftCreatedAt || Date.now();
  return _summaryDayKey(ts);
}
function _draftDateLabel() {
  const ts = summaryState.draftCreatedAt || Date.now();
  const d = new Date(ts);
  const today = new Date();
  const todayKey = _summaryDayKey(today.getTime());
  const yKey = _summaryDayKey(today.getTime() - 86400000);
  const tKey = _summaryDayKey(today.getTime() + 86400000);
  const k = _summaryDayKey(ts);
  if (k === todayKey) return '今日';
  if (k === yKey) return '昨日';
  if (k === tKey) return '明日';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function _summaryPrefillFilterTagIfEmpty() {
  const f = summaryState.filter || '';
  if (!f.startsWith('tag:')) return;
  const tagName = f.slice(4);
  if (!tagName) return;
  const draft = summaryState.draftNote || '';
  // 草稿空 → 直接预填 "#tag "
  if (!draft.trim()) { summaryState.draftNote = '#' + tagName + ' '; return; }
  // 草稿非空但已经带了 #tag → 不重复加
  // 用 (^|非词) 边界判断, 防 #日记 被 #日 命中
  const re = new RegExp('(^|[^A-Za-z0-9_\\u4e00-\\u9fa5])#' + tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_\\u4e00-\\u9fa5])');
  if (re.test(draft)) return;
  // 草稿非空且没带 — 前缀加上, 用户在 tag 筛选下打开输入框就期望发到这个 tag
  summaryState.draftNote = '#' + tagName + ' ' + draft;
}

function _renderSummaryTagBar() {
  // 字典序排:子标签紧跟父级,避免 order 字段把不同父的标签穿插
  const tags = (state.summaryTags || []).slice().sort((a,b) => (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN'));
  // 项目时间轴加图自动生成的「项目名 tag」单独成一段,排在我的自建 tag 之后,中间用分隔标签隔开
  const _projNamesForTag = new Set((state.projects || []).map(p => p && p.name).filter(Boolean));
  const _isProjectSumTag = (name) => !!name && _projNamesForTag.has(name.split('/')[0]);
  const projectTags = tags.filter(t => _isProjectSumTag(t.name));
  const userTags    = tags.filter(t => !_isProjectSumTag(t.name));
  const chipOf = (tg) => {
    const active = summaryState.filter === ('tag:' + tg.name);
    return `<button class="sum-chip ${active?'active':''}" data-action="summary-filter" data-filter="tag:${esc(tg.name)}">#${esc(tg.name)}</button>`;
  };
  const chips = [`<button class="sum-chip ${summaryState.filter==='all'?'active':''}" data-action="summary-filter" data-filter="all">全部</button>`];
  for (const tg of userTags) chips.push(chipOf(tg));
  if (projectTags.length) {
    chips.push(`<span class="sum-chip-sep" title="以下为项目时间轴自动生成的标签">项目</span>`);
    for (const tg of projectTags) chips.push(chipOf(tg));
  }
  return chips.join('');
}

function _renderSummaryInputBox() {
  const pendingImgs = summaryState.pendingImages.map(im => `<div class="sum-pending-img" data-img-id="${esc(im.id)}">
    <img data-cloud-file-id="${esc(im.cloudFileID)}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=">
    <button class="sum-pending-img-x" data-action="summary-pending-img-del" data-img-id="${esc(im.id)}">×</button>
  </div>`).join('');
  // 输入框下方录入区(只 rating/duration,checkin 不录入)
  // 折叠面板 — 折叠状态记 localStorage,跨刷新保留
  const todayKey = _todayKey();
  const todayMods = _summaryModulesForDay(todayKey).filter(m => m.kind === 'rating' || m.kind === 'duration' || m.kind === 'checkin');
  const inputModsCollapsed = !!summaryState.inputModsCollapsed;
  const todayModsHtml = todayMods.length ? `<div class="sum-input-day-mods ${inputModsCollapsed ? 'collapsed' : ''}">
    <button class="sum-input-day-mods-head" data-action="summary-toggle-input-mods" type="button">
      <span class="sum-input-day-mods-chev">${inputModsCollapsed ? '▶' : '▼'}</span>
      <span class="sum-input-day-mods-label">今日 · 待录入 <span class="sum-input-day-mods-count">(${todayMods.length})</span></span>
    </button>
    <div class="sum-input-day-mods-body">
      ${todayMods.map(m => _renderSummaryModuleEditor(m, todayKey)).join('')}
    </div>
  </div>` : '';
  const hasPending = Object.keys(summaryState.pendingModuleValues || {}).length > 0;
  const draft = summaryState.draftNote || '';
  const draftTitle = summaryState.draftTitle || '';
  // 2026-05-27 textarea + 预览框 → contenteditable WYSIWYG。Kayu 要实时看效果不分两块。
  // 编辑器 IS 预览:粗体直接显示加粗、标题直接显示大字。底层保存还是 markdown 串。
  // 概要 (title) 输入 — 概念页反链里会高亮显示 (Kayu 2026-05-27)
  return `<div class="sum-input-card ${hasPending ? 'has-pending-modules' : ''}">
    <div class="sum-input" contenteditable="true"
      data-action-input="summary-input-autosize">${_mdToEditHtml(draft)}</div>
    ${pendingImgs ? `<div class="sum-input-pending">${pendingImgs}</div>` : ''}
    ${todayModsHtml}
    <div class="sum-input-toolbar">
      <button class="sum-tb-btn" data-action="summary-tb-tag" title="加标签 #"><span class="sum-tb-hash">#</span></button>
      <label class="sum-tb-btn sum-tb-img" title="上传图片">
        <input type="file" accept="image/*" multiple data-action="summary-upload-image" hidden>
        <span class="ico-image"></span>
      </label>
      ${_sumTbPinnedButtonsHtml()}
      <button class="sum-tb-btn sum-tb-more" data-action="summary-tb-more" title="格式 / 模板 / 模块"><span class="ico-more"></span></button>
      <div class="sum-input-spacer"></div>
      <button class="sum-tb-btn sum-publish-more" data-action="summary-publish-more" title="更多操作"><span class="ico-more"></span></button>
      <button class="sum-input-submit" data-action="summary-submit" title="发布">→</button>
    </div>
  </div>`;
}

// ===== 摘要工具栏可固定项 (Kayu 2026-05-28) =====
// 用户可以从 ⋯ 菜单里把某些格式按钮 pin 到主工具栏, 长期常驻
// 每个 def 有 styled preview, 在菜单和工具栏都直接显示带样式的小预览, 不只是文字
// 2026-06-01: +模块 / +模板 / 套用模板 都搬到"发布旁 ⋯"那个菜单, 不再在富文本工具栏里
//             这里只留纯格式工具 (Kayu 反馈: 两套 ⋯ 容易分不清, 现在职责清晰)
const _SUM_TB_DEFS = [
  { id: 'wikilink', label: '概念链接',  preview: '<span class="sum-tb-prev sum-tb-prev-wiki">[[…]]</span>' },
  { id: 'head',     label: '标题',      preview: '<span class="sum-tb-prev sum-tb-prev-head">H</span>' },
  { id: 'bold',     label: '粗体',      preview: '<span class="sum-tb-prev"><b>B</b></span>' },
  { id: 'italic',   label: '斜体',      preview: '<span class="sum-tb-prev"><i>I</i></span>' },
  { id: 'ul',       label: '无序列表',   preview: '<span class="sum-tb-prev"><span class="ico-list"></span></span>' },
  { id: 'ol',       label: '有序列表',   preview: '<span class="sum-tb-prev">1.</span>' },
  { id: 'quote',    label: '引用',      preview: '<span class="sum-tb-prev sum-tb-prev-quote">""</span>' },
];

// 读 / 写 pinned list — 跟桌面共用 state.settings.summaryToolbarPinned
// 手机默认 [] (空主栏), 桌面默认全 pin (preserve 旧行为) — 各自代码里读时给不同 fallback
function _sumTbPinned() {
  if (!state || !state.settings) return [];
  const v = state.settings.summaryToolbarPinned;
  if (Array.isArray(v)) return v;
  return [];  // mobile fallback: empty
}
function _sumTbSetPinned(arr) {
  if (!state.settings) state.settings = {};
  state.settings.summaryToolbarPinned = arr.slice();
  // mobile 没有 saveState() (那是桌面 API), 用 pushState() 同步 + 推云
  pushState();
}
function _sumTbTogglePin(fmtId) {
  const cur = _sumTbPinned();
  const i = cur.indexOf(fmtId);
  if (i >= 0) cur.splice(i, 1);
  else cur.push(fmtId);
  _sumTbSetPinned(cur);
}
function _sumTbPinnedButtonsHtml() {
  // 简化版: 只有纯格式工具 (module/template 已经从 _SUM_TB_DEFS 移除, 走发布旁 ⋯)
  const pinned = _sumTbPinned();
  return pinned.map(id => {
    const def = _SUM_TB_DEFS.find(d => d.id === id);
    if (!def) return '';
    return `<button class="sum-tb-btn sum-tb-pinned" data-action="summary-tb-apply" data-fmt-id="${id}" title="${esc(def.label)}">${def.preview}</button>`;
  }).join('');
}

// 工具栏 inline 重画 — pin/unpin 后调, 不重画整个 sheet
function _rerenderSumToolbar() {
  // 全屏编辑页 — 它有自己的 .sep-toolbar (顶栏才有发布键, 底栏没 submit)
  const sepTb = document.querySelector('#sum-editor-page-body .sep-toolbar');
  if (sepTb && _summaryEditorPage.open) {
    const isEdit = _summaryEditorPage.mode === 'edit';
    sepTb.innerHTML = `
      <button class="sum-tb-btn" data-action="summary-tb-tag" title="加标签 #"><span class="sum-tb-hash">#</span></button>
      ${isEdit ? '' : `<label class="sum-tb-btn sum-tb-img" title="上传图片">
        <input type="file" accept="image/*" multiple data-action="summary-upload-image" hidden>
        <span class="ico-image"></span>
      </label>`}
      ${isEdit ? '' : `<button class="sum-tb-btn" data-action="summary-canvas-open" title="手写画布"><span class="ico-edit-pen"></span></button>`}
      ${_sumTbPinnedButtonsHtml()}
      <button class="sum-tb-btn sum-tb-more" data-action="summary-tb-more" title="格式 / 注释 / 引用 / 工具"><span class="ico-more"></span></button>
    `;
    sepTb.querySelectorAll('.sum-tb-btn').forEach(b => {
      b.addEventListener('mousedown', e => e.preventDefault());
    });
    return;
  }
  const tb = document.querySelector('#sheet-body .sum-input-toolbar')
    || document.querySelector('.sum-input-toolbar');
  if (!tb) return;
  // 取出 pinned 部分 + ⋯ 之前的固定部分 + 之后的 ⋯/spacer/submit
  // 简化:整段重画
  tb.innerHTML = `
    <button class="sum-tb-btn" data-action="summary-tb-tag" title="加标签 #"><span class="sum-tb-hash">#</span></button>
    <label class="sum-tb-btn sum-tb-img" title="上传图片">
      <input type="file" accept="image/*" multiple data-action="summary-upload-image" hidden>
      <span class="ico-image"></span>
    </label>
    ${_sumTbPinnedButtonsHtml()}
    <button class="sum-tb-btn sum-tb-more" data-action="summary-tb-more" title="格式 / 模板 / 模块"><span class="ico-more"></span></button>
    <div class="sum-input-spacer"></div>
    <button class="sum-tb-btn sum-publish-more" data-action="summary-publish-more" title="更多操作"><span class="ico-more"></span></button>
    <button class="sum-input-submit" data-action="summary-submit" title="发布">→</button>
  `;
}

// 应用 fmt — wikilink / module 单独走, 其它走 summary-tb-format
function _sumTbApplyFmt(fmtId) {
  if (!fmtId) return;
  if (fmtId === 'wikilink') {
    if (_summaryActions['summary-tb-wikilink']) _summaryActions['summary-tb-wikilink']();
  } else {
    if (_summaryActions['summary-tb-format']) _summaryActions['summary-tb-format']({ dataset: { fmt: fmtId } });
  }
}

// ===== 注释 / 引用 helpers =====
// 当前选中区的纯文本; 没选区返回空串
function _summaryCurrentSelectionText() {
  try {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return '';
    const ed = _summaryInputTa();
    if (!ed) return '';
    // 只取在编辑器内的选区 — 别误读到 sheet 里其它 input 的选区
    const range = sel.getRangeAt(0);
    if (!ed.contains(range.commonAncestorContainer)) return '';
    return String(sel.toString() || '');
  } catch (_) { return ''; }
}
// 在编辑器光标处替换选区为指定 markdown 文本; 然后 sync 回 draftNote 并重渲
function _summaryReplaceSelectionWithMd(mdText) {
  const ed = _summaryInputTa();
  if (!ed) return;
  ed.focus();
  const sel = window.getSelection();
  if (sel && sel.rangeCount && !sel.isCollapsed) {
    const range = sel.getRangeAt(0);
    if (ed.contains(range.commonAncestorContainer)) {
      range.deleteContents();
      const node = document.createTextNode(mdText);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      _syncEditorToState(ed);
      renderAll();
      return;
    }
  }
  // 没选区 → 插到末尾
  _insertTextAtCaret(mdText);
  _syncEditorToState(ed);
  renderAll();
}
// 打开注释 sheet — 选中文字 (如有) 预填到"文字"输入框
function openAnnotationSheet() {
  const ed = _summaryInputTa();
  // 提前抓住选中文字 — sheet 弹出后焦点会移走, 选区可能丢
  const selText = _summaryCurrentSelectionText();
  // 备份选区 range 让保存时还能精确替换 (没有就追加到末尾)
  let savedRange = null;
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount && ed && ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      savedRange = sel.getRangeAt(0).cloneRange();
    }
  } catch (_) {}
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 6px;">注释</div>
      <div class="settings-hint" style="padding:0 0 12px;">注释正文里的 #tag / [[概念]] 会被识别 — 跟主笔记一样进概念反链</div>
      <div class="form-row" style="flex-direction:column;align-items:stretch;gap:6px;">
        <label style="font-size:12px;color:var(--text-dim);">被注释的文字</label>
        <input type="text" id="annot-text" value="${esc(selText)}" placeholder="选中的话自动填" autocomplete="off"
               style="padding:8px 10px;border:1px solid var(--border-soft);background:var(--bg-input);border-radius:6px;font-size:13px;color:var(--text);outline:none;">
      </div>
      <div class="form-row" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:10px;">
        <label style="font-size:12px;color:var(--text-dim);">注释正文</label>
        <textarea id="annot-content" rows="4" placeholder="想说的话 / 引用 / #tag / [[概念]]"
                  style="padding:8px 10px;border:1px solid var(--border-soft);background:var(--bg-input);border-radius:6px;font-size:13px;color:var(--text);outline:none;resize:vertical;"></textarea>
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const tEl = body.querySelector('#annot-text');
    const aEl = body.querySelector('#annot-content');
    setTimeout(() => (selText ? aEl : tEl).focus(), 60);
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const t = (tEl.value || '').trim();
      const a = (aEl.value || '').trim();
      if (!t || !a) { showToast('被注释的文字 和 注释正文 都得填'); return; }
      if (/[|}]/.test(t) || /\}/.test(a)) { showToast('文字 / 注释里不能含 | 或 }'); return; }
      const insert = '{{' + t + '|' + a + '}}';
      closeSheet();
      // 恢复选区 (sheet 关后焦点回到 editor; 用 savedRange 替换 selection)
      const editor = _summaryInputTa();
      if (editor && savedRange) {
        try {
          editor.focus();
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(savedRange);
        } catch (_) {}
      }
      _summaryReplaceSelectionWithMd(insert);
    };
  });
}
// "引用本段" — 把选中的行 (按 \n 拆) 每行加 "> " 前缀; 没选区时追加 "> " 到末尾让用户接着写
function _summaryQuoteSection() {
  const selText = _summaryCurrentSelectionText();
  if (selText) {
    const lines = selText.split('\n');
    const quoted = lines.map(l => '> ' + l).join('\n');
    _summaryReplaceSelectionWithMd(quoted);
  } else {
    _insertTextAtCaret('\n> ');
    const ed = _summaryInputTa();
    if (ed) { _syncEditorToState(ed); renderAll(); }
  }
}
// "粘贴引用源" — 旧函数: 依赖 selection range, 给工具栏 ⋯ 用 (此时已在编辑器里, 有 caret)
function _summaryPasteQuote() {
  const q = summaryState.pendingQuoteSource;
  if (!q || !q.id) { showToast('剪贴板里没有引用源'); return; }
  // 多行: 每行加 "> " 前缀; 末尾再补一行 "> — [[sum-id]]" 当源链接
  const lines = String(q.text || '').replace(/\n+$/, '').split('\n');
  const quoted = lines.map(l => '> ' + l).join('\n');
  const block = '\n' + quoted + '\n> — [[' + q.id + ']]\n';
  _insertTextAtCaret(block);
  const ed = _summaryInputTa();
  if (ed) { _syncEditorToState(ed); renderAll(); }
  showToast('已粘贴, 引用源还留着可以再粘');
}
// 新版: 直接操作 md (state) 层, 给 chip "粘贴" 按钮用 — 不依赖 DOM selection
// chip 点击时焦点在 chip 上, getSelection 在 body, _insertTextAtCaret 插不进编辑器
// 改成: 算好 newMd → 写到 state → 重渲编辑器 innerHTML → 光标移到末尾
function _pasteQuoteIntoEditor(ed, q) {
  if (!ed || !q || !q.id) return;
  const lines = String(q.text || '').replace(/\n+$/, '').split('\n');
  const quoted = lines.map(l => '> ' + l).join('\n');
  const block = '\n' + quoted + '\n> — [[' + q.id + ']]\n';
  // 1. 读当前 md (按 mode 分流)
  const inSepEdit = ed.classList && ed.classList.contains('sep-editor')
                 && _summaryEditorPage && _summaryEditorPage.open;
  let curMd;
  if (inSepEdit && _summaryEditorPage.mode === 'edit') curMd = _summaryEditorPage.editingMd || '';
  else if (inSepEdit) curMd = summaryState.draftNote || '';
  else curMd = summaryState.draftNote || '';
  // 2. 追加到末尾 (永远 append, 不删原内容; 保证不丢)
  const newMd = curMd && !/\n\s*$/.test(curMd) ? curMd + '\n' + block : curMd + block;
  // 3. 写回 state
  if (inSepEdit && _summaryEditorPage.mode === 'edit') _summaryEditorPage.editingMd = newMd;
  else summaryState.draftNote = newMd;
  // 4. 重渲编辑器 innerHTML + 光标移末尾
  ed.innerHTML = _mdToEditHtml(newMd);
  setTimeout(() => {
    try {
      ed.focus();
      _caretToEnd(ed);
      ed.scrollTop = ed.scrollHeight;
    } catch (_) {}
  }, 0);
  // 5. 解析 tags + 概念 (跟手动输入同款), 防引用块里 #tag 没建索引
  if (typeof _summaryParseTagsFromText === 'function') {
    const tags = _summaryParseTagsFromText(newMd);
    for (const tg of tags) _summaryEnsureTag && _summaryEnsureTag(tg);
  }
  if (typeof _extractWikilinks === 'function') {
    for (const wn of _extractWikilinks(newMd)) _ensureConcept && _ensureConcept(wn);
  }
  showToast('已粘贴, 引用源还留着可以再粘');
}
// chip 1 分钟自动关 — 计时器引用 + 起算时间戳 (用于进度条算 %)
let _quoteChipExpireTimer = null;
let _quoteChipExpireAt = 0;
const _QUOTE_CHIP_TTL_MS = 60000;
// 启动时如果 localStorage 已有引用源 (上次未到期), 也启 60s 倒计时
// 直接 setTimeout 调一次 _setPendingQuoteSource 重置, 别在文件初始化时阻塞
if (typeof window !== 'undefined') {
  setTimeout(() => {
    try {
      if (summaryState && summaryState.pendingQuoteSource && summaryState.pendingQuoteSource.id && !_quoteChipExpireTimer) {
        _setPendingQuoteSource(summaryState.pendingQuoteSource);
      }
    } catch (_) {}
  }, 0);
}
// 引用源剪贴板的统一写入口 — 同步落 localStorage + 重渲 chip + 重置 60s 倒计时
function _setPendingQuoteSource(v) {
  summaryState.pendingQuoteSource = v || null;
  try {
    if (v && v.id) localStorage.setItem('psfocus_pendingQuoteSource', JSON.stringify(v));
    else localStorage.removeItem('psfocus_pendingQuoteSource');
  } catch (_) {}
  // 计时器重置
  if (_quoteChipExpireTimer) { clearTimeout(_quoteChipExpireTimer); _quoteChipExpireTimer = null; }
  if (v && v.id) {
    _quoteChipExpireAt = Date.now() + _QUOTE_CHIP_TTL_MS;
    _quoteChipExpireTimer = setTimeout(() => {
      _quoteChipExpireTimer = null;
      _quoteChipExpireAt = 0;
      // 1 分钟后自动清; 走 setter 防忘了清 localStorage
      summaryState.pendingQuoteSource = null;
      try { localStorage.removeItem('psfocus_pendingQuoteSource'); } catch (_) {}
      try { _renderQuoteClipboardChip(); } catch (_) {}
    }, _QUOTE_CHIP_TTL_MS);
  } else {
    _quoteChipExpireAt = 0;
  }
  try { _renderQuoteClipboardChip(); } catch (_) {}
}
// 顶部浮动剪贴板 chip — 引用源就绪时一直可见, 让用户清楚知道在哪粘 + 一键粘贴
// 之前藏在工具栏 ⋯ 工具组里, 用户找不到 (Kayu 2026-06-05 反馈"复制 OK 但提示框空白")
function _renderQuoteClipboardChip() {
  let host = document.getElementById('quote-clipboard-chip');
  const q = summaryState && summaryState.pendingQuoteSource;
  if (!q || !q.id) {
    if (host) host.remove();
    return;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = 'quote-clipboard-chip';
    host.className = 'quote-clip-chip';
    document.body.appendChild(host);
  }
  const preview = String(q.text || '').replace(/\s+/g, ' ').slice(0, 40)
    + (q.text && q.text.length > 40 ? '…' : '');
  host.innerHTML = `
    <div class="qcc-row">
      <span class="qcc-icon">"</span>
      <span class="qcc-text" title="${esc(q.text || '')}">${esc(preview || '(空)')}</span>
      <button class="qcc-paste" data-action="summary-quote-chip-paste" aria-label="粘贴到当前编辑器">粘贴</button>
      <button class="qcc-clear" data-action="summary-quote-chip-clear" aria-label="清掉引用源">×</button>
    </div>
    <div class="qcc-progress"><div class="qcc-progress-bar"></div></div>
  `;
  // 进度条 CSS 动画 — JS 算实际剩余时间, 防 chip 是从 localStorage 恢复
  // (例如刷新页面, expireAt 是新计算的, 跟 ttl 一致)
  const bar = host.querySelector('.qcc-progress-bar');
  if (bar && _quoteChipExpireAt > 0) {
    const remain = Math.max(0, _quoteChipExpireAt - Date.now());
    const pct = (remain / _QUOTE_CHIP_TTL_MS) * 100;
    // CSS transition 让宽度从当前 → 0 平滑过渡 remain ms
    bar.style.transition = 'none';
    bar.style.width = pct + '%';
    // 强制 reflow 让上面的 width 先生效, 然后再加 transition + 设为 0
    bar.offsetHeight;
    bar.style.transition = 'width ' + remain + 'ms linear';
    bar.style.width = '0%';
  }
}

// ===== 笔记模板 helpers (mobile) =====
// 数据模型: state.templates 共享 (kind='note' 区别于 task/event/project).
// payload: { note: md串, title?: 概要标题, tags?: [], modules?: 暂不存 }
function _buildNoteTemplatePayload(noteOrSummary) {
  const o = noteOrSummary || {};
  return {
    note: o.note || '',
    title: o.title || '',
    tags: Array.isArray(o.tags) ? o.tags.slice() : [],
  };
}
function _createNoteTemplate(name, payload) {
  if (!Array.isArray(state.templates)) state.templates = [];
  state.templates.push({
    id: 'tmpl-' + genId('x').slice(2, 10),
    kind: 'note',
    name: (name || '').trim() || '未命名笔记模板',
    payload,
    createdAt: Date.now(),
  });
}
// 把模板插入到当前 draft 编辑器里 — 优先追加 (光标在末尾的常见场景), 顺带 union tags
function _applyNoteTemplateToDraft(tmpl) {
  if (!tmpl || !tmpl.payload) return;
  const p = tmpl.payload;
  // 1. note: 追加到 draftNote, 中间留空行
  const cur = summaryState.draftNote || '';
  const sep = cur && !/\n\s*$/.test(cur) ? '\n\n' : '';
  summaryState.draftNote = cur + sep + (p.note || '');
  // 2. title: 只在草稿无 title 时填
  if (p.title && !(summaryState.draftTitle || '').trim()) summaryState.draftTitle = p.title;
  // 3. tags: 草稿没有专门 tag 列表 (它从 note 里 #xxx 解析), 模板里的 tags 已经融在 note 中
  //    若有额外 tags 但 note 里没提及, 这里也不强插; 保持纯 note 注入
  renderAll();
  showToast('已套用模板');
}
// 笔记模板 picker — 沿用 sheet 风格, 列表选; 空态引导用户「在发布旁 ⋯ 中储存」
function openNoteTemplatePickerSheet() {
  const tmpls = ((state.templates || []).filter(t => t && t.kind === 'note'))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (!tmpls.length) {
    showToast('还没有笔记模板 — 在输入框旁 ⋯ 中先存一个');
    return;
  }
  const items = tmpls.map(t => {
    const preview = ((t.payload && t.payload.note) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return `<button class="sheet-item" data-tmpl-id="${esc(t.id)}" style="display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:12px 14px;text-align:left;">
      <span style="font-size:14px;font-weight:500;">${esc(t.name || '未命名')}</span>
      ${preview ? `<span style="font-size:12px;color:var(--text-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;">${esc(preview)}${(t.payload?.note?.length || 0) > 60 ? '…' : ''}</span>` : ''}
    </button>`;
  }).join('');
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 8px;">笔记模板</div>
      <div style="display:flex;flex-direction:column;gap:2px;">
        ${items}
      </div>
    </div>
  `, (body) => {
    body.querySelectorAll('[data-tmpl-id]').forEach(btn => btn.onclick = () => {
      const id = btn.dataset.tmplId;
      const tmpl = (state.templates || []).find(t => t.id === id);
      closeSheet();
      if (tmpl) _applyNoteTemplateToDraft(tmpl);
    });
  });
}
// 把当前草稿保存为笔记模板 — 提示用户起名
function openSaveDraftAsTemplateSheet() {
  const draft = (summaryState.draftNote || '').trim();
  if (!draft) { showToast('输入框是空的'); return; }
  const defaultName = draft.slice(0, 20).replace(/\s+/g, ' ') || '未命名笔记模板';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 6px;">储存为笔记模板</div>
      <div class="form-row"><label>模板名</label><input type="text" id="note-tmpl-name" value="${esc(defaultName)}" maxlength="60"></div>
      <div class="settings-hint" style="padding:8px 0 0;">下次在 +模板 里调用</div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const inp = body.querySelector('#note-tmpl-name');
    setTimeout(() => inp.focus(), 50);
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      _createNoteTemplate(inp.value, _buildNoteTemplatePayload({
        note: summaryState.draftNote || '',
        title: summaryState.draftTitle || '',
        tags: [],
      }));
      pushState();
      closeSheet();
      showToast('模板已保存');
    };
  });
}
// 把已有的 summary 笔记设置为模板 — 走同样的提示流, 内容从那条 summary 取
function openSaveSummaryAsTemplateSheet(summaryId) {
  const s = (state.summaries || []).find(x => x.id === summaryId);
  if (!s) return;
  const noteContent = s.note || '';
  if (!noteContent.trim()) { showToast('该笔记是空的'); return; }
  const defaultName = (s.title || '').trim() || noteContent.slice(0, 20).replace(/\s+/g, ' ') || '未命名笔记模板';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 6px;">将笔记设为模板</div>
      <div class="form-row"><label>模板名</label><input type="text" id="note-tmpl-name" value="${esc(defaultName)}" maxlength="60"></div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const inp = body.querySelector('#note-tmpl-name');
    setTimeout(() => inp.focus(), 50);
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      _createNoteTemplate(inp.value, _buildNoteTemplatePayload(s));
      pushState();
      closeSheet();
      showToast('模板已保存');
    };
  });
}

// 取摘要输入框 — contenteditable div (优先 sheet 里的, 避免误打到主视图同名 class)
// 2026-05-27 textarea + 独立预览框 → contenteditable WYSIWYG 重构,Kayu 要实时显示不分两块
function _summaryInputTa() {
  return document.querySelector('#sheet-body .sum-input')
      || document.querySelector('.sum-input');
}

// ===== Markdown <-> contenteditable HTML 双向转换 =====
// 保存格式仍是 markdown 字符串(summaryState.draftNote / state.summaries[].note),
// 编辑器渲染时 md → editable HTML, input 事件时反向 HTML → md 同步回 draftNote。
function _mdToEditHtml(md) {
  const txt = String(md || '');
  if (!txt) return '<div><br></div>';
  const _e = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const _inline = (s) => {
    let h = _e(s);
    const _PA = '', _PB = '';
    h = h.replace(/\*\*([^\n]+?)\*\*/g, _PA + '$1' + _PB);
    h = h.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<i>$1</i>');
    h = h.split(_PA).join('<b>').split(_PB).join('</b>');
    // 吞孤立未配对 ** 防 unpaired 字面跑到编辑器
    h = h.replace(/\*\*/g, '');
    // {{x|y}} 注释 chip — contenteditable=false 整块. 点 chip 弹注释 popup
    //   data-annot-text / data-annot-content 给 _editNodeToMd 用来还原 md
    //   data-annot 给点击时显示用 (与显示路径同 action)
    h = h.replace(/\{\{([^|}\n]+)\|([^}\n]+)\}\}/g, (m, t, ann) => {
      const tEsc = String(t).replace(/"/g, '&quot;');
      const aEsc = String(ann).replace(/"/g, '&quot;');
      return '<span class="sum-md-annot annot-chip-edit" contenteditable="false"'
           + ' data-action="summary-show-annotation" data-annot="' + aEsc + '"'
           + ' data-annot-text="' + tEsc + '" data-annot-content="' + aEsc + '"'
           + ' title="点这看注释; 整块选中再 Delete 删除">' + _e(t) + '<span class="sum-md-annot-mark">ⓘ</span></span>';
    });
    // [[xxx]] — 区分概念 vs 跨笔记引用源 (sum- 前缀)
    // 编辑器里显示成简洁 "↩ 引自" chip, 跟显示视图一致, 避免 chip 内嵌 #tag/[[concept]] 破坏 HTML
    h = h.replace(/\[\[([^\]\n]+?)\]\]/g, (m, name) => {
      const n = name.trim();
      if (/^sum-[a-zA-Z0-9]/.test(n)) {
        return '<span class="sum-md-quote-link sum-md-quote-link-edit" contenteditable="false"'
             + ' data-action="summary-show-quote-source"'
             + ' data-id="' + n.replace(/"/g, '&quot;') + '" title="点开查看引用源">↩ 引自</span>';
      }
      return '<span class="concept-link concept-link-edit" data-action="concept-open" data-name="'
        + n.replace(/"/g, '&quot;') + '">[[' + n + ']]</span>';
    });
    // #xxx tag chip — contenteditable=false 让它整体作为一个原子单元 (backspace 一下就整块删)
    // 落到 md 时 _editNodeToMd 走 span fallback 读 textContent = "#xxx" 还原成普通 #xxx 文本
    h = h.replace(/(^|[^&\w一-龥])#([^\s#,。、,<&]+)/g, (m, before, tag) => {
      return before + '<span class="sum-md-tag tag-chip-edit" contenteditable="false">#' + tag + '</span>';
    });
    return h;
  };
  const lines = txt.split('\n');
  const blocks = [];
  let listType = null, listItems = [];
  let quoteLines = null;          // 连续 > 行 → 同一个 <blockquote>
  const flushList = () => {
    if (listType) {
      blocks.push('<' + listType + '>' + listItems.join('') + '</' + listType + '>');
      listType = null; listItems = [];
    }
  };
  const flushQuote = () => {
    if (quoteLines) {
      blocks.push('<blockquote>' + quoteLines.join('') + '</blockquote>');
      quoteLines = null;
    }
  };
  for (const line of lines) {
    if (/^# (.+)$/.test(line)) {
      flushList(); flushQuote();
      blocks.push('<h3>' + _inline(line.slice(2)) + '</h3>');
    } else if (/^>\s?(.*)$/.test(line)) {
      flushList();
      if (!quoteLines) quoteLines = [];
      const inner = line.replace(/^>\s?/, '');
      quoteLines.push('<div>' + (inner.trim() ? _inline(inner) : '<br>') + '</div>');
    } else if (/^- (.+)$/.test(line)) {
      flushQuote();
      if (listType !== 'ul') { flushList(); listType = 'ul'; }
      listItems.push('<li>' + _inline(line.slice(2)) + '</li>');
    } else if (/^\d+\. (.+)$/.test(line)) {
      flushQuote();
      if (listType !== 'ol') { flushList(); listType = 'ol'; }
      listItems.push('<li>' + _inline(line.replace(/^\d+\. /, '')) + '</li>');
    } else {
      flushList(); flushQuote();
      blocks.push(line.trim() ? '<div>' + _inline(line) + '</div>' : '<div><br></div>');
    }
  }
  flushList(); flushQuote();
  return blocks.join('') || '<div><br></div>';
}

function _editHtmlToMd(root) {
  if (!root) return '';
  let md = '';
  for (const child of root.childNodes) md += _editNodeToMd(child);
  return md.replace(/\n+$/, '');
}
function _editNodeToMd(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent || '';
  if (node.nodeType !== 1) return '';
  const tag = node.tagName.toLowerCase();
  // 注释 chip → 还原成 {{x|y}}; 跨笔记引用 chip → 还原成 [[sum-xxx]]
  if (node.classList) {
    if (node.classList.contains('annot-chip-edit')) {
      const t = node.dataset.annotText || '';
      const a = node.dataset.annotContent || '';
      return '{{' + t + '|' + a + '}}';
    }
    if (node.classList.contains('sum-md-quote-link-edit')) {
      const id = node.dataset.id || '';
      return id ? '[[' + id + ']]' : '';
    }
  }
  if (tag === 'br') return '\n';
  if (tag === 'b' || tag === 'strong') {
    const inner = _editHtmlToMd(node);
    return inner ? '**' + inner + '**' : '';
  }
  if (tag === 'i' || tag === 'em') {
    const inner = _editHtmlToMd(node);
    return inner ? '*' + inner + '*' : '';
  }
  if (/^h[1-6]$/.test(tag)) return '# ' + _editHtmlToMd(node) + '\n';
  if (tag === 'ul') {
    let out = '';
    for (const li of node.children) {
      if (li.tagName.toLowerCase() === 'li') out += '- ' + _editHtmlToMd(li) + '\n';
    }
    return out;
  }
  if (tag === 'ol') {
    let i = 1, out = '';
    for (const li of node.children) {
      if (li.tagName.toLowerCase() === 'li') { out += i + '. ' + _editHtmlToMd(li) + '\n'; i++; }
    }
    return out;
  }
  if (tag === 'blockquote') {
    // 内部按 div / 文本拆行, 每行前缀 "> "
    const inner = _editHtmlToMd(node).replace(/\n+$/, '');
    const lines = inner.split('\n');
    return lines.map(l => '> ' + l).join('\n') + '\n';
  }
  if (tag === 'div' || tag === 'p') {
    const inner = _editHtmlToMd(node);
    return inner + (inner.endsWith('\n') ? '' : '\n');
  }
  // span, font 等 inline — 仅取内容
  return _editHtmlToMd(node);
}

// contenteditable 里:在当前光标处插入纯文本
function _insertTextAtCaret(text) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) {
    try { document.execCommand('insertText', false, text); } catch (_) {}
    return;
  }
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

// 光标移到 contenteditable 末尾(替代 textarea.setSelectionRange)
function _caretToEnd(el) {
  if (!el) return;
  const r = document.createRange();
  r.selectNodeContents(el);
  r.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

// 同步 contenteditable 内容 → 对应的 state(主输入 draftNote / 编辑 modalState.value)
// ===== 行首退格 = 清掉本行的块格式(不并进上一行) =====
// Kayu 2026-08-20 报:手机上想删掉行首的格式,原生行为是把整行并进上一行 ——
// 文字跑到上一行去了,格式反而还留着,等于根本清不掉。
// 改成:光标停在【带块格式的行】的行首按退格,只脱掉这一行的格式(标题/引用/有序无序
// 列表 → 普通行),再按一次才是正常的并进上一行。
// 想延续上一行的格式,从那行有格式的文字里回车即可(contenteditable 原生就会延续),
// 所以「行首退格」这个位置留给清格式更值。
// 返回 { fmt, fmtEl, lineEl };null = 不接管,走原生退格
function _sumBlockFmtAtLineStart(ed) {
  if (!ed) return null;
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!r.collapsed) return null;
  if (!ed.contains(r.startContainer)) return null;
  let fmt = null, fmtEl = null;
  let el = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentNode;
  while (el && el !== ed) {
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'li') {
      const pt = (el.parentNode && el.parentNode.tagName) ? el.parentNode.tagName.toLowerCase() : '';
      fmt = pt === 'ol' ? 'ol' : 'ul'; fmtEl = el; break;
    }
    if (tag === 'blockquote') { fmt = 'quote'; fmtEl = el; break; }
    if (/^h[1-6]$/.test(tag)) { fmt = 'head'; fmtEl = el; break; }
    el = el.parentNode;
  }
  if (!fmt) return null;
  // 行首判定 = 从「这一行」的起点到光标之间没有任何文字(chip 也算文字,所以
  // 光标在行首 chip 之后不算行首,退格照旧解构 chip)。
  // 引用是 <blockquote><div>每行</div></blockquote>,行 = 里面那层 div,不是 blockquote 本身;
  // 工具栏现做的引用可能是裸文本直接挂 blockquote,那时行就是 blockquote 自己
  let lineEl = fmtEl;
  if (fmt === 'quote') {
    let p = r.startContainer;
    while (p && p !== fmtEl && p.parentNode !== fmtEl) p = p.parentNode;
    if (p && p !== fmtEl && p.nodeType === 1) lineEl = p;
  }
  const probe = document.createRange();
  probe.selectNodeContents(lineEl);
  try { probe.setEnd(r.startContainer, r.startOffset); } catch (_) { return null; }
  if (probe.toString().length) return null;
  return { fmt: fmt, fmtEl: fmtEl, lineEl: lineEl };
}
// 把引用里的当前行拆出来变普通行 —— 手搓 DOM,不用 execCommand('outdent')。
// 原因(Kayu 2026-08-20 实测):iOS Safari 上 outdent 对 blockquote 不生效,
// 表现就是「标题/列表都能清格式,唯独引用清不掉」。Chromium 下手搓与 outdent 结果一致。
// 拆法 = 把 blockquote 切成 [前半段引用] + [这一行的普通 div] + [后半段引用],空段丢掉。
function _sumUnwrapQuoteLine(bq, lineEl) {
  if (!bq || !bq.parentNode) return false;
  const kids = Array.prototype.slice.call(bq.childNodes);
  let before = [], lineNodes = [], after = [];
  if (lineEl && lineEl !== bq) {
    const i = kids.indexOf(lineEl);
    if (i < 0) return false;
    before = kids.slice(0, i);
    lineNodes = Array.prototype.slice.call(lineEl.childNodes);
    after = kids.slice(i + 1);
  } else {
    // 裸文本 / <br> 分行:光标必在第一段(有文字就不会接管),切到第一个顶层 <br>
    let bi = -1;
    for (let k = 0; k < kids.length; k++) {
      const n = kids[k];
      if (n.nodeType === 1 && n.tagName && n.tagName.toLowerCase() === 'br') { bi = k; break; }
    }
    if (bi < 0) { lineNodes = kids; }
    else { lineNodes = kids.slice(0, bi); after = kids.slice(bi + 1); }
  }
  const div = document.createElement('div');
  lineNodes.forEach(n => div.appendChild(n));
  if (!div.childNodes.length) div.appendChild(document.createElement('br'));
  const frag = document.createDocumentFragment();
  if (before.length) {
    const b1 = bq.cloneNode(false);           // cloneNode(false) 保留 type="cite" 之类属性
    before.forEach(n => b1.appendChild(n));
    frag.appendChild(b1);
  }
  frag.appendChild(div);
  if (after.length) {
    const b2 = bq.cloneNode(false);
    after.forEach(n => b2.appendChild(n));
    frag.appendChild(b2);
  }
  bq.parentNode.replaceChild(frag, bq);
  // 光标回到这一行开头
  try {
    const sel = window.getSelection();
    const rr = document.createRange();
    const w = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
    const tn = w.nextNode();
    if (tn) rr.setStart(tn, 0); else rr.setStart(div, 0);
    rr.collapse(true);
    sel.removeAllRanges(); sel.addRange(rr);
  } catch (_) {}
  return true;
}
// 脱掉当前行的块格式。列表/标题交给 execCommand(列表拆分 + 序号重排浏览器做得比手搓稳,
// 且 iOS 上这两条命令实测正常);引用手搓,见上。
function _sumStripBlockFmt(info) {
  if (!info) return;
  try {
    if (info.fmt === 'quote') { _sumUnwrapQuoteLine(info.fmtEl, info.lineEl); return; }
    if (info.fmt === 'ul') document.execCommand('insertUnorderedList');
    else if (info.fmt === 'ol') document.execCommand('insertOrderedList');
    // 列表脱出来是「裸文本 + <br>」直接挂在编辑器根上,再包回 <div>,
    // 跟 _mdToEditHtml 生成的结构保持一致(标题这一步本身就是脱格式)
    document.execCommand('formatBlock', false, 'div');
  } catch (_) {}
}
// 退格接管入口:true = 已处理(已 preventDefault 并改好 DOM,调用方只需同步 state)
function _sumHandleBlockFmtBackspace(ed, e) {
  if (!ed || !e) return false;
  if (e.key !== 'Backspace' || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (e.isComposing || e.keyCode === 229) return false;   // IME 组词中的退格归输入法
  const info = _sumBlockFmtAtLineStart(ed);
  if (!info) return false;
  e.preventDefault();
  _sumStripBlockFmt(info);
  return true;
}

function _syncEditorToState(ed) {
  if (!ed) return;
  const md = _editHtmlToMd(ed);
  if (ed.id === 'sum-edit-note-text') {
    summaryState._editingNoteMd = md;
  } else if (ed.id === 'concept-desc-input') {
    // 概念描述编辑
    const cid = ed.dataset.conceptId;
    const c = (state.concepts || []).find(x => x.id === cid);
    if (c) { c.description = md; c.updatedAt = Date.now(); }
  } else if (ed.classList && ed.classList.contains('sep-editor') && _summaryEditorPage.open && _summaryEditorPage.mode === 'edit') {
    // 全屏编辑页 · 编辑模式 → 写到 editingMd
    _summaryEditorPage.editingMd = md;
  } else {
    summaryState.draftNote = md;
  }
}

// ===== 概念 [[xxx]] (Obsidian 风格 双向链接, 2026-05-27) =====
function _findConcept(name) {
  if (!name || !Array.isArray(state.concepts)) return null;
  const n = String(name).trim();
  for (const c of state.concepts) {
    if (c.name === n) return c;
    if (Array.isArray(c.aliases) && c.aliases.indexOf(n) >= 0) return c;
  }
  return null;
}
function _ensureConcept(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const found = _findConcept(n);
  if (found) return found;
  if (!Array.isArray(state.concepts)) state.concepts = [];
  const c = {
    id: 'cpt-' + Math.random().toString(36).slice(2, 10),
    name: n, aliases: [], description: '', color: '',
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  state.concepts.push(c);
  return c;
}
function _extractWikilinks(text) {
  const out = [];
  const re = /\[\[([^\]\n]+?)\]\]/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const n = m[1].trim();
    // [[sum-xxx]] 是跨笔记引用源, 不是概念 — 跳过, 不污染概念库
    if (!n || /^sum-[a-zA-Z0-9]/.test(n)) continue;
    out.push(n);
  }
  return out;
}
// 把 note 拆成段落(按换行,跳过空行),带字符偏移 — 反链/未链接提及以段落为粒度 (2026-07-02,与桌面端对齐)
function _noteParagraphs(note) {
  const out = [];
  let start = 0;
  for (const p of String(note).split('\n')) {
    if (p.trim()) out.push({ start, end: start + p.length, text: p });
    start += p.length + 1;   // +1 = 换行符
  }
  return out;
}
// 段落做上下文:短段全文;长段裁到命中位置附近(内含省略号,渲染层不再额外加)
function _paraClamp(text, idx, len) {
  if (text.length <= 220) return text;
  const a = Math.max(0, idx - 80), b = Math.min(text.length, idx + len + 120);
  return (a > 0 ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : '');
}
function _extractBacklinks(concept) {
  if (!concept) return [];
  const names = [concept.name].concat(concept.aliases || []).filter(Boolean);
  if (!names.length) return [];
  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reAlt = names.map(escRe).join('|');
  const re = new RegExp('\\[\\[(' + reAlt + ')\\]\\]');
  const out = [];
  // (1) summaries — 逐段落出条目(同一篇多个段落各链了 [[name]] → 一段一条)
  for (const s of (state.summaries || [])) {
    const note = s.note || '';
    if (!re.test(note)) continue;
    for (const para of _noteParagraphs(note)) {
      const m = para.text.match(re);
      if (!m) continue;
      out.push({
        summary: s,
        ts: s.createdAt || 0,
        context: _paraClamp(para.text, m.index, m[0].length),
        paraStart: para.start,
      });
    }
  }
  // (2) 别的概念的描述里引用本概念 — Obsidian 标准的概念间双向链接
  for (const c of (state.concepts || [])) {
    if (c === concept || c.id === concept.id) continue;
    const desc = c.description || '';
    const m = desc.match(re);
    if (!m) continue;
    const idx = m.index;
    out.push({
      concept: c,
      ts: c.updatedAt || 0,
      context: (idx > 30 ? '…' : '') + desc.slice(Math.max(0, idx - 30), idx) + m[0] + desc.slice(idx + m[0].length, idx + m[0].length + 30) + (idx + m[0].length + 30 < desc.length ? '…' : ''),
    });
  }
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return out;
}
// 段落粒度规则:某段已有 [[name]] → 该段是反链;同篇其它段的裸提及各自出条目,可逐段「+链上」
function _extractUnlinkedMentions(concept) {
  if (!concept) return [];
  const names = [concept.name].concat(concept.aliases || []).filter(Boolean);
  if (!names.length) return [];
  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linkedRe = new RegExp('\\[\\[(' + names.map(escRe).join('|') + ')\\]\\]');
  // 跳过 [[...]] 区段查找 name 位置 — 否则刚包过的还会显示成 "未链接" 重复
  const findUnwrappedIdx = (text, name) => {
    let i = 0;
    while (i < text.length) {
      if (text.startsWith('[[', i)) {
        const end = text.indexOf(']]', i + 2);
        if (end === -1) { i++; continue; }
        i = end + 2;
        continue;
      }
      if (text.startsWith(name, i)) return i;
      i++;
    }
    return -1;
  };
  const out = [];
  for (const s of (state.summaries || [])) {
    const note = s.note || '';
    for (const para of _noteParagraphs(note)) {
      if (linkedRe.test(para.text)) continue;   // 该段已链接 → 只进反链区
      for (const n of names) {
        const idx = findUnwrappedIdx(para.text, n);
        if (idx < 0) continue;
        const marked = para.text.slice(0, idx) + '〚' + n + '〛' + para.text.slice(idx + n.length);
        out.push({
          summary: s, name: n,
          context: _paraClamp(marked, idx, n.length + 2),
          paraStart: para.start,
          paraEnd: para.end,
        });
        break;   // 每段一条(「+链上」会把该段所有裸提及一起包)
      }
    }
  }
  out.sort((a, b) => (b.summary.createdAt || 0) - (a.summary.createdAt || 0));
  return out;
}
// 传 paraStart/paraEnd 时只包该段落内的裸提及(段落级选择性加链);不传 = 整篇
function _wrapMentionWithLink(summaryId, name, paraStart, paraEnd) {
  const s = (state.summaries || []).find(x => x.id === summaryId);
  if (!s || !s.note) return false;
  const from = (paraStart != null && paraStart >= 0) ? Math.min(paraStart, s.note.length) : 0;
  const to   = (paraEnd != null && paraEnd >= from)  ? Math.min(paraEnd, s.note.length)   : s.note.length;
  let out = s.note.slice(0, from);
  let i = from;
  let changed = false;
  while (i < to) {
    if (s.note.startsWith('[[', i)) {
      const end = s.note.indexOf(']]', i + 2);
      if (end === -1) { out += s.note[i]; i++; continue; }
      out += s.note.slice(i, end + 2);
      i = end + 2;
      continue;
    }
    if (s.note.startsWith(name, i)) {
      out += '[[' + name + ']]';
      i += name.length;
      changed = true;
      continue;
    }
    out += s.note[i];
    i++;
  }
  out += s.note.slice(Math.max(i, to));
  if (!changed) return false;
  s.note = out;
  s.updatedAt = Date.now();
  return true;
}
function _renameOrMergeConcept(oldName, newName) {
  if (!oldName || !newName || oldName === newName) return;
  const oldC = _findConcept(oldName);
  if (!oldC) return;
  const dup = (state.concepts || []).find(c => c !== oldC && c.name === newName);
  const doApply = () => {
    if (dup) {
      const set = new Set(dup.aliases || []);
      for (const a of (oldC.aliases || [])) set.add(a);
      set.add(oldName);
      dup.aliases = Array.from(set);
      if (oldC.description && !dup.description) dup.description = oldC.description;
      else if (oldC.description) dup.description += '\n\n' + oldC.description;
      dup.updatedAt = Date.now();
      state.concepts = state.concepts.filter(c => c !== oldC);
    } else {
      oldC.name = newName;
      oldC.updatedAt = Date.now();
    }
    const escRe = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('\\[\\[' + escRe + '\\]\\]', 'g');
    for (const s of (state.summaries || [])) {
      if (!s.note || !re.test(s.note)) { re.lastIndex = 0; continue; }
      re.lastIndex = 0;
      s.note = s.note.replace(re, '[[' + newName + ']]');
      s.updatedAt = Date.now();
    }
    pushState();
    renderAll();
  };
  if (dup) {
    const msg = '已存在概念 [[' + newName + ']]。\n'
      + '继续将把 [[' + oldName + ']] 合并进 [[' + newName + ']]:\n'
      + '· 笔记里所有 [[' + oldName + ']] 改为 [[' + newName + ']]\n'
      + '· 旧名 "' + oldName + '" 自动作为别名\n'
      + '· 旧描述追加到新描述末尾';
    if (typeof showConfirm === 'function') {
      showConfirm({ title: '合并概念', message: msg, okText: '合并', onOk: doApply });
    } else if (confirm(msg + '\n\n确定合并?')) {
      doApply();
    }
  } else {
    doApply();
  }
}

// 用 _savedTaSel 兜底:格式按钮 tap 时 textarea 短暂失焦,iOS 可能 selectionStart 归零;
// 我们在 textarea blur 时保存最后一次 sel,format 触发时若发现 sel=0..0 且我们有备份就还原
let _savedTaSel = null;
function _restoreTaSelIfBlurred(ta) {
  if (!ta || !_savedTaSel) return;
  if ((ta.selectionStart || 0) === 0 && (ta.selectionEnd || 0) === 0
      && (ta.value || '').length > 0) {
    try { ta.setSelectionRange(_savedTaSel.start, _savedTaSel.end); } catch (_) {}
  }
}

// 同步 ta.value → draftNote 并刷新预览块 + 重排高度;
// 任何修改 textarea 的格式按钮都得调它,否则:
//   1) draftNote 滞后 → renderAll 重新挂载时撤销了用户的格式编辑
//   2) 预览块跟手输入不一致
function _syncDraftFromTa(ta) {
  if (!ta) return;
  summaryState.draftNote = ta.value;
  try { _refreshSummaryInputPreview(); } catch (_) {}
  try {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px';
  } catch (_) {}
}

// 刷新输入框下方的实时预览 — 内容空时显示 hint,有内容时渲染 markdown
function _refreshSummaryInputPreview() {
  const preview = document.getElementById('sum-input-preview');
  if (!preview) return;
  const v = summaryState.draftNote || '';
  if (v.trim() && typeof _renderSummaryNoteHtml === 'function') {
    preview.innerHTML = _renderSummaryNoteHtml(v);
    preview.classList.remove('sum-input-preview-empty');
  } else {
    preview.innerHTML = '<span class="sum-input-preview-hint">预览效果会显示在这里</span>';
    preview.classList.add('sum-input-preview-empty');
  }
}

function _renderSummaryModuleEditor(m, dayKey) {
  const dataAttrs = `data-day-key="${esc(dayKey)}" data-mod-id="${esc(m.id)}"`;
  // 标题改成可编辑 input — input 事件实时保存(blur 不可靠,iOS 上有时不触发),blur 兜底
  const titleHtml = `<input class="sum-mod-editor-title-input" type="text" ${dataAttrs}
    value="${esc(m.title || '')}"
    data-action-input="summary-mod-edit-title"
    data-action-blur="summary-mod-edit-title"
    placeholder="标题"
    autocomplete="off"
    autocorrect="off"
    autocapitalize="off"
    spellcheck="false">`;
  const delBtn = `<button class="sum-mod-editor-del" ${dataAttrs} data-action="summary-mod-del" title="删除此模块">×</button>`;
  if (m.kind === 'rating') {
    const max = Math.max(1, parseInt(m.max, 10) || 5);
    const pending = summaryState.pendingModuleValues[m.id];
    const pendingNum = (pending != null) ? Math.max(0, Math.min(max, parseInt(pending, 10))) : null;
    let dotsHtml = '';
    for (let i = 1; i <= max; i++) {
      const filled = pendingNum != null && i <= pendingNum;
      dotsHtml += `<button class="sum-mod-dot ${filled?'filled':''}" ${dataAttrs} data-action="summary-rating-pending" data-i="${i}">●</button>`;
    }
    // 满分:/N 可编辑
    const maxHtml = `<input class="sum-mod-editor-max-input" type="number" min="1" max="20" step="1" ${dataAttrs}
      data-action-blur="summary-mod-edit-max"
      value="${max}"
      title="改满分">`;
    return `<div class="sum-mod-editor">
      ${titleHtml}
      <div class="sum-mod-rating-dots">${dotsHtml}</div>
      <span class="sum-mod-editor-slash">/</span>${maxHtml}
      ${delBtn}
    </div>`;
  }
  if (m.kind === 'duration') {
    const isAuto = m.source === 'focus';
    // 来源切换 — 一个小 pill,点切换 manual ↔ focus
    const sourceBtn = `<button class="sum-mod-editor-src-btn ${isAuto?'auto':''}" ${dataAttrs}
      data-action="summary-mod-toggle-src"
      title="${isAuto?'点切到手填':'点切到自动(读专注时长)'}">${isAuto?'自动':'手填'}</button>`;
    if (isAuto) {
      return `<div class="sum-mod-editor">
        ${titleHtml}
        ${sourceBtn}
        ${delBtn}
      </div>`;
    }
    const pending = summaryState.pendingModuleValues[m.id];
    const pendingMs = (pending != null) ? (parseInt(pending, 10) || 0) : null;
    // 分两栏 h + m,跟编辑详情同款 — 单字段「7h30m」解析在 render 重渲染时会把输入裁断,改成 number 双框稳
    const pendingH = pendingMs != null ? Math.floor(pendingMs / 3600000) : '';
    const pendingM = pendingMs != null ? Math.floor((pendingMs % 3600000) / 60000) : '';
    return `<div class="sum-mod-editor">
      ${titleHtml}
      <input class="sum-mod-duration-h" type="number" min="0" max="24" step="1" inputmode="numeric" ${dataAttrs}
        data-action-input="summary-duration-pending-hm"
        value="${pendingH === '' ? '' : pendingH}" placeholder="时">
      <span class="sum-mod-editor-unit">h</span>
      <input class="sum-mod-duration-m" type="number" min="0" max="59" step="1" inputmode="numeric" ${dataAttrs}
        data-action-input="summary-duration-pending-hm"
        value="${pendingM === '' ? '' : pendingM}" placeholder="分">
      <span class="sum-mod-editor-unit">m</span>
      ${sourceBtn}
      ${delBtn}
    </div>`;
  }
  if (m.kind === 'checkin') {
    const mode = _checkinMode(m);
    if (mode === 'task') {
      const t = m.taskId ? (state.tasks || []).find(x => x.id === m.taskId) : null;
      const taskName = t ? (t.title || '未命名') : '未关联';
      const doneToday = _isCheckinDoneToday(m.taskId);
      return `<div class="sum-mod-editor">
        ${titleHtml}
        <span class="sum-mod-checkin-task-label">${esc(taskName)}</span>
        <span class="sum-mod-checkin-state ${doneToday?'on':''}">${doneToday ? '✓' : '○'}</span>
        ${delBtn}
      </div>`;
    }
    const cnt = _checkinCountForDay(m, dayKey);
    if (mode === 'once') {
      const on = cnt > 0;
      return `<div class="sum-mod-editor">
        ${titleHtml}
        <button class="sum-mod-checkin-once ${on?'on':''}" ${dataAttrs}
          data-action="summary-mod-checkin-toggle">${on?'✓ 已打卡':'○ 打卡'}</button>
        ${delBtn}
      </div>`;
    }
    // count 模式 — 单一数字按钮,点 +1,长按 / 右键 -1
    return `<div class="sum-mod-editor">
      ${titleHtml}
      <button class="sum-mod-checkin-count" ${dataAttrs}
        data-action="summary-mod-checkin-add"
        data-action-contextmenu="summary-mod-checkin-dec"
        title="点 +1 / 长按 -1">${cnt}</button>
      ${delBtn}
    </div>`;
  }
  return '';
}

// 高级搜索筛选 — 计算时间范围 (本周 / 本月 / 自定义) + tag 包含/排除
// 跟基础 searchQuery + sidebar filter 叠加
function _summaryApplySearchFilters(list) {
  const t = summaryState.searchTime || { mode: 'all' };
  const tg = summaryState.searchTags || { mode: 'all', list: [] };
  // 时间范围
  if (t.mode !== 'all') {
    let lo, hi;
    const now = new Date();
    if (t.mode === 'this-week') {
      // 周一 00:00 → 周日 23:59 (中国习惯周一为周首)
      const day = (now.getDay() + 6) % 7;   // 周一=0, 周日=6
      const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day, 0, 0, 0);
      lo = monday.getTime();
      hi = lo + 7 * 86400000;
    } else if (t.mode === 'this-month') {
      const first = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
      const next = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0);
      lo = first.getTime();
      hi = next.getTime();
    } else if (t.mode === 'custom') {
      if (Number.isFinite(t.start)) lo = t.start;
      if (Number.isFinite(t.end))   hi = t.end + 86400000;   // end 算到当天 23:59:59
    }
    if (lo != null || hi != null) {
      list = list.filter(s => {
        const c = s.createdAt;
        if (lo != null && c < lo) return false;
        if (hi != null && c >= hi) return false;
        return true;
      });
    }
  }
  // 标签
  if (tg.mode === 'none') {
    list = list.filter(s => !((s.tags || []).length));
  } else if (tg.mode === 'include' && tg.list && tg.list.length) {
    list = list.filter(s => {
      const stags = s.tags || [];
      // 命中任一指定 tag (或其子 tag) 就算 — OR 语义, 跟 sidebar 多选 AND 不同, 更宽松
      return tg.list.some(want => stags.some(x => x === want || x.startsWith(want + '/')));
    });
  } else if (tg.mode === 'exclude' && tg.list && tg.list.length) {
    list = list.filter(s => {
      const stags = s.tags || [];
      // 必须 不含 任何指定 tag
      return !tg.list.some(want => stags.some(x => x === want || x.startsWith(want + '/')));
    });
  }
  // 收藏
  if (summaryState.searchFav) list = list.filter(s => !!s.fav);
  return list;
}
// 高级筛选是否在生效 (任一项不是默认值 = 在生效) — 用于 UI 显 active badge / 判定是否计入'搜索态'
function _summaryAnyFilterActive() {
  const t = summaryState.searchTime || {};
  const tg = summaryState.searchTags || {};
  return (t.mode && t.mode !== 'all') || (tg.mode && tg.mode !== 'all') || !!summaryState.searchFav;
}

// ms → YYYY-MM-DD (本地时区,给 <input type="date"> 用)
function _msToDateInputVal(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
// YYYY-MM-DD → 当天 00:00 的 ms (本地时区)
function _dateInputValToMs(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0).getTime();
}

// 高级筛选 sheet —— 移动端
function openSummaryFilterSheet() {
  const renderSheet = () => {
    const t = summaryState.searchTime || { mode: 'all', start: null, end: null };
    const tg = summaryState.searchTags || { mode: 'all', list: [] };
    const tMode = t.mode || 'all';
    const tgMode = tg.mode || 'all';
    // 时间预设按钮
    const timeChips = [
      ['all', '不限时间'],
      ['this-week', '本周'],
      ['this-month', '本月'],
      ['custom', '自定义'],
    ].map(([m, label]) =>
      `<button class="sf-chip ${tMode === m ? 'active' : ''}" data-action="summary-filter-time-mode" data-mode="${m}">${esc(label)}</button>`
    ).join('');
    const customTimeHtml = tMode === 'custom'
      ? `<div class="sf-custom-row">
           <input type="date" class="sf-date-input" data-action-change="summary-filter-time-custom" data-field="start" value="${esc(_msToDateInputVal(t.start))}">
           <span class="sf-date-sep">—</span>
           <input type="date" class="sf-date-input" data-action-change="summary-filter-time-custom" data-field="end" value="${esc(_msToDateInputVal(t.end))}">
         </div>`
      : '';
    // 标签预设按钮
    const tagChips = [
      ['all', '全部内容'],
      ['none', '无标签'],
      ['include', '包含指定标签'],
      ['exclude', '排除指定标签'],
    ].map(([m, label]) =>
      `<button class="sf-chip ${tgMode === m ? 'active' : ''}" data-action="summary-filter-tag-mode" data-mode="${m}">${esc(label)}</button>`
    ).join('');
    // 标签池(包含/排除模式下显示)
    let tagPoolHtml = '';
    if (tgMode === 'include' || tgMode === 'exclude') {
      const allTags = (state.summaryTags || []).slice().sort((a, b) =>
        (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN'));
      if (!allTags.length) {
        tagPoolHtml = `<div class="sf-tag-pool-empty">还没有标签 — 写笔记时输入 #xxx 自动建立</div>`;
      } else {
        const picked = new Set(tg.list || []);
        tagPoolHtml = `<div class="sf-tag-pool">
          ${allTags.map(tg2 => {
            const active = picked.has(tg2.name);
            return `<button class="sf-tag-chip ${active ? 'active' : ''}" data-action="summary-filter-tag-toggle" data-tag="${esc(tg2.name)}">
              <span class="sf-tag-hash">#</span>${esc(tg2.name)}
            </button>`;
          }).join('')}
        </div>`;
      }
    }
    // 排序
    const sortMode = summaryState.sortMode || 'created';
    const sortChips = [
      ['created', '发布时间'],
      ['updated', '编辑时间'],
    ].map(([m, label]) =>
      `<button class="sf-chip ${sortMode === m ? 'active' : ''}" data-action="summary-set-sort" data-mode="${m}">${esc(label)}</button>`
    ).join('');
    return `
      <div class="sheet-handle"></div>
      <div class="sheet-content sf-sheet">
        <div class="sf-section">
          <div class="sf-section-title">排序</div>
          <div class="sf-chip-row">${sortChips}</div>
        </div>
        <div class="sf-section">
          <div class="sf-section-title">时间范围</div>
          <div class="sf-chip-row">${timeChips}</div>
          ${customTimeHtml}
        </div>
        <div class="sf-section">
          <div class="sf-section-title">标签</div>
          <div class="sf-chip-row">${tagChips}</div>
          ${tagPoolHtml}
        </div>
        <div class="sf-section">
          <div class="sf-section-title">收藏</div>
          <div class="sf-chip-row">
            <button class="sf-chip ${!summaryState.searchFav ? 'active' : ''}" data-action="summary-filter-fav-mode" data-mode="all">全部内容</button>
            <button class="sf-chip ${summaryState.searchFav ? 'active' : ''}" data-action="summary-filter-fav-mode" data-mode="fav"><span class="ico-star sf-chip-star"></span>只看收藏</button>
          </div>
        </div>
        <div class="sf-actions">
          <button class="sf-btn-clear" data-action="summary-filter-clear">清除筛选</button>
          <button class="sf-btn-done" data-action="summary-filter-done">完成</button>
        </div>
      </div>
    `;
  };
  // 重渲整个 sheet body (chip 切换 / tag 多选都需要)
  summaryState._filterSheetRerender = () => {
    const body = document.getElementById('sheet-body');
    if (body) body.innerHTML = renderSheet();
  };
  showSheet(renderSheet());
}

function _renderSummaryList() {
  const filter = summaryState.filter || 'all';
  const q = (summaryState.searchQuery || '').toLowerCase().trim();
  let list = (state.summaries || []).slice();
  if (filter.startsWith('tag:')) {
    const tg = filter.slice(4);
    list = list.filter(s => (s.tags || []).some(x => x === tg || x.startsWith(tg + '/')));
  }
  if (q) {
    list = list.filter(s =>
      (s.note || '').toLowerCase().includes(q) ||
      (s.tags || []).some(t => t.toLowerCase().includes(q))
    );
  }
  // 高级筛选 (时间范围 / tag 包含-排除) — 在 q 之上再 narrow
  list = _summaryApplySearchFilters(list);
  // 排序: 按 createdAt (发布时间) 或 updatedAt (编辑时间, 回退到 createdAt)
  // 关键: 分组 day key 也跟着 sortMode 切 — 否则一条 createdAt=5/22 即使 updatedAt=今天,
  // 仍归在 5/22 那天显示 (Kayu 2026-05-30 反馈 "切了排序还是按日期")
  const sortMode = summaryState.sortMode || 'created';
  const _sortTs = (s) => sortMode === 'updated' ? (s.updatedAt || s.createdAt || 0) : (s.createdAt || 0);
  list.sort((a, b) => _sortTs(b) - _sortTs(a));
  const byDay = new Map();
  for (const s of list) {
    const k = _summaryDayKey(_sortTs(s));
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(s);
  }
  // 收集所有"有活动"的天:笔记 / session / 模块 / 今天
  // 过滤模式(tag / search / 高级筛选)下只看笔记 days,避免无关空 day 干扰筛选结果
  const advActive = (typeof _summaryAnyFilterActive === 'function') && _summaryAnyFilterActive();
  const isMainView = filter === 'all' && !q && !advActive;
  const activeDays = new Set(byDay.keys());
  if (isMainView) {
    for (const s of (state.sessions || [])) {
      if (s.startedAt) activeDays.add(_summaryDayKey(s.startedAt));
    }
    for (const k of Object.keys(state.summaryDayModules || {})) {
      const arr = state.summaryDayModules[k];
      if (Array.isArray(arr) && arr.length) activeDays.add(k);
    }
    activeDays.add(_todayKey());
  }
  if (!activeDays.size) {
    return `<div class="sum-empty">${q || filter !== 'all' || advActive ? '没有符合的笔记' : '还没有笔记 — 上面输入框写一条'}</div>`;
  }
  const maxDays = Math.max(1, summaryState.visibleDaysCount || 20);
  let sortedKeys, moreDays;
  if (isMainView) {
    // 主视图:从今天往回连续 N 天(空天也显示 — 可点铅笔补录)+ 更早的活跃天
    const now = new Date();
    const contiguous = [];
    for (let i = 0; i < maxDays; i++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      contiguous.push(_summaryDayKey(d.getTime()));
    }
    const cutoffKey = contiguous[contiguous.length - 1];
    const olderActiveSorted = Array.from(activeDays).filter(k => k < cutoffKey).sort().reverse();
    const olderShown = olderActiveSorted.slice(0, maxDays);
    moreDays = olderActiveSorted.length - olderShown.length;
    sortedKeys = contiguous.concat(olderShown);
  } else {
    // 搜索 / 筛选 / 高级筛选:只显示有结果的天,不补空
    const sortedAllKeys = Array.from(activeDays).sort().reverse();
    sortedKeys = sortedAllKeys.slice(0, maxDays);
    moreDays = sortedAllKeys.length - sortedKeys.length;
  }
  let html = '';
  // 每天最多先渲染 N 条;余下 tap 「显示本天更早」展开。
  // 防止某天写了几百条笔记带云图 → DOM 太大把 iPhone Safari 内存挤爆
  const PER_DAY_INIT = 40;
  for (const k of sortedKeys) {
    const items = byDay.get(k) || [];
    const hasNotes = items.length > 0;
    const collapsed = summaryState.collapsedDays.has(k);
    const refTs = hasNotes ? items[0].createdAt : _dayKeyToTs(k);
    const dayLabel = _summaryDayLabel(refTs);
    const modSummary = _renderSummaryDayHeaderModules(k);
    const editBtn = `<button class="sum-day-edit-btn" data-action="summary-day-edit" data-day-key="${esc(k)}" title="编辑此天的模块"><span class="ico-pencil"></span></button>`;
    if (hasNotes) {
      const expanded = summaryState.expandedDays && summaryState.expandedDays.has(k);
      const visibleItems = expanded ? items : items.slice(0, PER_DAY_INIT);
      const hiddenCount  = items.length - visibleItems.length;
      const moreBtn = hiddenCount > 0
        ? `<button class="sum-day-more-in" data-action="summary-expand-day" data-day-key="${esc(k)}">显示本天更早 (${hiddenCount} 条)</button>`
        : '';
      html += `<div class="sum-day ${collapsed?'collapsed':''}">
        <div class="sum-day-header">
          <button class="sum-day-toggle" data-action="summary-toggle-day" data-day-key="${esc(k)}">
            <span class="sum-day-chev">${collapsed ? '▶' : '▼'}</span>
            <span class="sum-day-label">${dayLabel}</span>
            <span class="sum-day-count">${items.length} 条</span>
          </button>
          ${editBtn}
          ${modSummary ? `<div class="sum-day-mods">${modSummary}</div>` : ''}
        </div>
        ${collapsed ? '' : `<div class="sum-day-body">
          <div class="sum-day-items">${visibleItems.map(_renderSummaryItem).join('')}</div>
          ${moreBtn}
        </div>`}
      </div>`;
    } else {
      // 无笔记:只显示 header,不显示 chevron / count / body
      html += `<div class="sum-day sum-day-empty">
        <div class="sum-day-header">
          <div class="sum-day-toggle sum-day-toggle-static">
            <span class="sum-day-chev-spacer"></span>
            <span class="sum-day-label">${dayLabel}</span>
          </div>
          ${editBtn}
          ${modSummary ? `<div class="sum-day-mods">${modSummary}</div>` : ''}
        </div>
      </div>`;
    }
  }
  if (moreDays > 0) {
    html += `<button class="sum-day-load-more" data-action="summary-load-more">查看更早(还有 ${moreDays} 天)</button>`;
  }
  return html;
}

// 双向反链索引 — 扫一遍所有 summaries, 算每条笔记被哪些笔记引用 (note 含 [[sum-id]])
// 缓存到模块变量, sanitize / push 时让 watcher 重建. renderAll 多次调用同 cache 不重算
let _summaryBacklinksCache = null;
let _summaryBacklinksKey = '';
function _summaryBacklinksMap() {
  // 用 summaries 长度 + 最后 updatedAt 组合做缓存 key, 廉价但够用
  const arr = state.summaries || [];
  const key = arr.length + ':' + arr.reduce((a, s) => Math.max(a, s.updatedAt || s.createdAt || 0), 0);
  if (_summaryBacklinksCache && _summaryBacklinksKey === key) return _summaryBacklinksCache;
  const map = new Map();   // sumId → [{id, snippet}]
  const re = /\[\[(sum-[^\]\n]+?)\]\]/g;
  for (const src of arr) {
    const txt = src.note || '';
    if (!txt.includes('[[sum-')) continue;
    let m;
    re.lastIndex = 0;
    const seen = new Set();
    while ((m = re.exec(txt)) !== null) {
      const targetId = m[1];
      if (seen.has(targetId)) continue;   // 同一条笔记多次引同源, 算一次反链
      seen.add(targetId);
      if (!map.has(targetId)) map.set(targetId, []);
      map.get(targetId).push({
        id: src.id,
        snippet: (src.title || '').trim() || (src.note || '').replace(/\s+/g, ' ').slice(0, 24) || '笔记',
      });
    }
  }
  _summaryBacklinksCache = map;
  _summaryBacklinksKey = key;
  return map;
}
function _renderSummaryItem(s) {
  // tag chip 行不再单独渲染 — note 里的 #xxx 已被转 clickable;只为 orphan tag(没出现在 note 里)显示
  const noteTagsInText = new Set();
  const noteText = s.note || '';
  let mm;
  const tagRe = /#([^\s#,。、,]+)/g;
  while ((mm = tagRe.exec(noteText)) !== null) noteTagsInText.add(mm[1].trim());
  const orphanTags = (s.tags || []).filter(tg => !noteTagsInText.has(tg));
  const tagsHtml = orphanTags.map(tg => `<span class="sum-item-tag" data-action="summary-filter" data-filter="tag:${esc(tg)}">#${esc(tg)}</span>`).join(' ');
  const imagesHtml = (s.images || []).length
    ? `<div class="sum-item-images">${(s.images||[]).map(im => `<img class="sum-item-image" data-cloud-file-id="${esc(im.cloudFileID)}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=">`).join('')}</div>`
    : '';
  // 自动从项目时间轴生成的摘要 (snapshot) 带 _sourceProjectId — 加跳转项目详情入口
  const sourceProj = s._sourceProjectId ? (state.projects || []).find(x => x.id === s._sourceProjectId) : null;
  const sourceLinkHtml = sourceProj
    ? `<button class="sum-item-source-link" data-action="summary-goto-source-project" data-project-id="${esc(sourceProj.id)}" title="跳转到该项目详情">
         <span class="ico-folder"></span><span>${esc(sourceProj.name || '未命名项目')}</span>
       </button>`
    : '';
  // 反链: 这条笔记被几条引用 (Kayu 2026-06-06 — 双向索引诉求)
  // 用 inline SVG 链条 icon, 跟其他 ico-* 自定义 mask 走的 css 变量解耦, 防"纯色方块"
  const backlinks = _summaryBacklinksMap().get(s.id) || [];
  const backlinkBadge = backlinks.length
    ? `<button class="sum-item-backlink-badge" data-action="summary-show-backlinks" data-id="${esc(s.id)}" title="${backlinks.length} 条笔记引用了这条">
         <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M6.5 9.5l3-3"/><path d="M9 5l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L12.5 8.5"/><path d="M7 11l-1.5 1.5a2.5 2.5 0 0 1-3.5-3.5L3.5 7.5"/></svg>
         被 ${backlinks.length} 条引用
       </button>`
    : '';
  const tStr = new Date(s.createdAt).toLocaleString('zh-CN');
  return `<div class="sum-item ${backlinks.length ? 'has-backlinks' : ''}" data-summary-id="${esc(s.id)}">
    <div class="sum-item-meta">
      <span class="sum-item-time">${esc(tStr)}</span>
      ${s.fav ? `<span class="ico-star sum-item-fav" title="已收藏"></span>` : ''}
      <button class="sum-item-more" data-action="summary-item-more" data-id="${esc(s.id)}">⋯</button>
    </div>
    ${(s.note||'').trim() ? `<div class="sum-item-note">${_renderSummaryNoteHtml(s.note)}</div>` : ''}
    ${tagsHtml || sourceLinkHtml || backlinkBadge ? `<div class="sum-item-tags">${tagsHtml}${sourceLinkHtml}${backlinkBadge}</div>` : ''}
    ${imagesHtml}
  </div>`;
}

function _renderSummaryDayHeaderModules(dayKey) {
  const parts = [];
  const focusMs = _summaryFocusMsForDay(dayKey);
  // 始终显示专注 chip — 0 显示 "—"(用户:"专注时长 0 也要记录")
  parts.push(`<span class="sum-day-mod sum-day-mod-focus">专注 ${focusMs > 0 ? _summaryFmtDurationMs(focusMs) : '—'}</span>`);
  // 冥想 chip — 当天有记录才显示 (跟专注 chip 一行排;用户:"如果冥想计时器有记录就记录在摘要")
  const medMs = _meditationMsForDay(dayKey);
  if (medMs > 0) {
    parts.push(`<span class="sum-day-mod sum-day-mod-meditation">冥想 ${_summaryFmtDurationMs(medMs)}</span>`);
  }
  const mods = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
  for (const m of mods) {
    let txt = '';
    const dataAttrs = `data-day-key="${esc(dayKey)}" data-mod-id="${esc(m.id)}"`;
    if (m.kind === 'rating') {
      const max = m.max || 5;
      const entries = m.entries || [];
      const count = entries.length;
      if (count) {
        // 多条 → 平均值;单条 → 该值
        const avg = entries.reduce((sum, e) => sum + (e.value || 0), 0) / count;
        const avgStr = count > 1 ? avg.toFixed(1) : String(entries[0].value || 0);
        txt = `${m.title || '打分'} ${avgStr}/${max}${count > 1 ? ` <span class="sum-day-mod-extra">平均 ×${count}</span>` : ''}`;
      } else {
        continue;   // 当天这个模块没记录 → 不出 chip(对齐桌面,Kayu:没内容就别占位)
      }
    } else if (m.kind === 'duration') {
      if (m.source === 'focus') continue;
      const entries = m.entries || [];
      const count = entries.length;
      if (count) {
        // 多条 → 平均值;单条 → 该值
        const total = entries.reduce((sum, e) => sum + (e.valueMs || 0), 0);
        const avg = total / count;
        const display = count > 1 ? _summaryFmtDurationMs(avg) : _summaryFmtDurationMs(total);
        txt = `${m.title || '时长'} ${display}${count > 1 ? ` <span class="sum-day-mod-extra">平均 ×${count}</span>` : ''}`;
      } else {
        continue;   // 同上,没记录不显示
      }
    } else if (m.kind === 'checkin') {
      const mode = _checkinMode(m);
      if (mode === 'task') {
        const done = _isCheckinDoneToday(m.taskId);
        txt = `${m.title || '打卡'} ${done?'✓':'○'}`;
      } else if (mode === 'count') {
        const cnt = _checkinCountForDay(m, dayKey);
        if (cnt <= 0) continue;   // 当天没打卡 → 不显示
        txt = `${m.title || '打卡'} ${cnt} 次`;
      } else {   // once
        const cnt = _checkinCountForDay(m, dayKey);
        txt = `${m.title || '打卡'} ${cnt > 0 ? '✓' : '○'}`;
      }
    }
    // 改成 button:点击弹详情 sheet,列出当天该模块的所有 entries
    if (txt) parts.push(`<button class="sum-day-mod sum-day-mod-clickable" data-action="summary-mod-detail" ${dataAttrs} title="查看 / 编辑详情">${txt}</button>`);
  }
  return parts.join('');
}

// 打开模块管理 sheet(手机版用底部 sheet 替代桌面的 popover)
// 编辑某天的全部模块 — 跟 _openSummaryModSheet 的 picker 不同,这里是完整管理面板
function _openSummaryDayEditSheet(dayKey) {
  const dayMods = _summaryModulesForDay(dayKey);
  const cardsHtml = dayMods.length
    ? dayMods.map(m => _renderSummaryModuleCard(m, dayKey)).join('')
    : '<div style="color:var(--text-dim);font-size:13px;padding:14px 0;text-align:center;">该天还没有模块</div>';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 4px;">${esc(_summaryDayLabel(_dayKeyToTs(dayKey)))} · 模块编辑</div>
      <div style="color:var(--text-dim);font-size:11px;margin-bottom:10px;">改标题/满分/来源,展开看历史 entries,× 删模块</div>
      <div class="sum-mod-popover-cards">${cardsHtml}</div>
      <div style="display:flex;gap:6px;margin-top:14px;flex-wrap:wrap;">
        <button class="sum-mod-picker-item" data-action="summary-add-module" data-kind="rating" data-day-key="${esc(dayKey)}" style="flex:1;min-width:0;border:1px dashed var(--border-soft);border-radius:8px;padding:8px;background:var(--bg-section);">
          <span class="ico-target sum-mod-picker-icon"></span> 打分
        </button>
        <button class="sum-mod-picker-item" data-action="summary-add-module" data-kind="duration" data-day-key="${esc(dayKey)}" style="flex:1;min-width:0;border:1px dashed var(--border-soft);border-radius:8px;padding:8px;background:var(--bg-section);">
          <span class="ico-clock sum-mod-picker-icon"></span> 时长
        </button>
        <button class="sum-mod-picker-item" data-action="summary-add-module" data-kind="checkin" data-day-key="${esc(dayKey)}" style="flex:1;min-width:0;border:1px dashed var(--border-soft);border-radius:8px;padding:8px;background:var(--bg-section);">
          <span class="ico-check sum-mod-picker-icon"></span> 打卡
        </button>
      </div>
    </div>
  `);
}
// 小菜单 — 只 3 项 add;管理(改名/删除)用每个 editor 的 × 按钮
function _openSummaryModSheet(dayKey) {
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 8px;">加模块</div>
      <div class="sum-mod-picker sum-mod-picker-vertical">
        <button class="sum-mod-picker-item" data-action="summary-add-module" data-kind="rating"   data-day-key="${esc(dayKey)}"><span class="ico-target sum-mod-picker-icon"></span><span>打分模块</span></button>
        <button class="sum-mod-picker-item" data-action="summary-add-module" data-kind="duration" data-day-key="${esc(dayKey)}"><span class="ico-clock sum-mod-picker-icon"></span><span>时长模块</span></button>
        <button class="sum-mod-picker-item" data-action="summary-add-module" data-kind="checkin"  data-day-key="${esc(dayKey)}"><span class="ico-check sum-mod-picker-icon"></span><span>打卡模块</span></button>
      </div>
    </div>
  `);
}

function _renderSummaryModuleCard(m, dayKey) {
  const dataAttrs = `data-day-key="${esc(dayKey)}" data-mod-id="${esc(m.id)}"`;
  const expanded = summaryState.expandedModuleCards.has(m.id);
  const kindLabel = m.kind === 'rating' ? '打分' : m.kind === 'duration' ? '时长' : '打卡';
  const titleHtml = `<input class="sum-mod-title-input" type="text" ${dataAttrs}
    data-action-blur="summary-mod-edit-title" value="${esc(m.title || '')}" placeholder="标题">`;
  const delBtn = `<button class="sum-mod-del" ${dataAttrs} data-action="summary-mod-del">×</button>`;
  const expandBtn = `<button class="sum-mod-expand" ${dataAttrs} data-action="summary-mod-toggle-expand">${expanded ? '▴' : '▾'}</button>`;
  let detailsHtml = '';
  if (expanded) {
    if (m.kind === 'rating') {
      const max = Math.max(1, parseInt(m.max, 10) || 5);
      const entries = m.entries || [];
      // 补加一条:点 dot 即立即写入
      let addDots = '';
      for (let i = 1; i <= max; i++) {
        addDots += `<button class="sum-mod-add-dot" ${dataAttrs} data-action="summary-mod-add-entry-rating" data-value="${i}">${i}</button>`;
      }
      const addRow = `<div class="sum-mod-add-row">
        <span class="sum-mod-add-label">+ 加一条</span>
        <div class="sum-mod-add-dots">${addDots}</div>
      </div>`;
      detailsHtml = `<div class="sum-mod-card-details">
        <label class="sum-mod-meta-label">满分
          <input class="sum-mod-rating-max" type="number" min="1" max="20" step="1" ${dataAttrs}
            data-action-blur="summary-mod-edit-max" value="${max}"></label>
        ${entries.length ? `<div class="sum-mod-entries">${entries.map(e => `
          <span class="sum-mod-entry sum-mod-entry-editable">
            <input class="sum-mod-entry-val-input" type="number" min="1" max="${max}" step="1" inputmode="numeric"
              value="${e.value}" ${dataAttrs} data-entry-id="${esc(e.id)}"
              data-action-blur="summary-mod-entry-edit-rating">
            <span class="sum-mod-entry-slash">/${max}</span>
            <span class="sum-mod-entry-time">${_summaryFmtTime(e.at)}</span>
            <button class="sum-mod-entry-del" ${dataAttrs} data-action="summary-mod-entry-del" data-entry-id="${esc(e.id)}">×</button>
          </span>`).join('')}</div>` : '<div class="sum-mod-empty">还没有记录</div>'}
        ${addRow}
      </div>`;
    } else if (m.kind === 'duration') {
      const isAuto = m.source === 'focus';
      const entries = isAuto ? null : (m.entries || []);
      const addRow = isAuto ? '' : `<div class="sum-mod-add-row">
        <span class="sum-mod-add-label">+ 加一条</span>
        <input class="sum-mod-add-h" type="number" min="0" max="24" step="1" ${dataAttrs} placeholder="时" inputmode="numeric">
        <input class="sum-mod-add-m" type="number" min="0" max="59" step="1" ${dataAttrs} placeholder="分" inputmode="numeric">
        <button class="sum-mod-add-btn" ${dataAttrs} data-action="summary-mod-add-entry-duration">添加</button>
      </div>`;
      detailsHtml = `<div class="sum-mod-card-details">
        <label class="sum-mod-meta-label">来源
          <select class="sum-mod-duration-source" ${dataAttrs} data-action-change="summary-mod-edit-source">
            <option value="manual" ${!isAuto?'selected':''}>手动</option>
            <option value="focus"  ${ isAuto?'selected':''}>自动:专注</option>
          </select></label>
        ${isAuto
          ? '<div class="sum-mod-empty">自动来源 — 实时算,不存历史</div>'
          : (entries.length ? `<div class="sum-mod-entries">${entries.map(e => {
              const totalMin = Math.round((e.valueMs || 0) / 60000);
              const eh = Math.floor(totalMin / 60);
              const em = totalMin % 60;
              return `<span class="sum-mod-entry sum-mod-entry-editable">
                <input class="sum-mod-entry-h-input" type="number" min="0" max="24" step="1" inputmode="numeric"
                  value="${eh}" ${dataAttrs} data-entry-id="${esc(e.id)}"
                  data-action-blur="summary-mod-entry-edit-duration">
                <span class="sum-mod-entry-unit">h</span>
                <input class="sum-mod-entry-m-input" type="number" min="0" max="59" step="1" inputmode="numeric"
                  value="${em}" ${dataAttrs} data-entry-id="${esc(e.id)}"
                  data-action-blur="summary-mod-entry-edit-duration">
                <span class="sum-mod-entry-unit">m</span>
                <span class="sum-mod-entry-time">${_summaryFmtTime(e.at)}</span>
                <button class="sum-mod-entry-del" ${dataAttrs} data-action="summary-mod-entry-del" data-entry-id="${esc(e.id)}">×</button>
              </span>`;
            }).join('')}</div>` : '<div class="sum-mod-empty">还没有记录</div>')}
        ${addRow}
      </div>`;
    } else if (m.kind === 'checkin') {
      const t = m.taskId ? (state.tasks || []).find(x => x.id === m.taskId) : null;
      const taskName = t ? (t.title || '未命名任务') : '未关联';
      const doneToday = _isCheckinDoneToday(m.taskId);
      const total = _checkinCountForTask(m.taskId);
      detailsHtml = `<div class="sum-mod-card-details">
        <button class="sum-mod-checkin-pick" ${dataAttrs} data-action="summary-mod-pick-task">${esc(taskName)}</button>
        <span class="sum-mod-checkin-status ${doneToday?'done':''}">${doneToday ? '✓ 已打卡' : '○ 未打卡'}</span>
        <span class="sum-mod-checkin-streak">累计 ${total} 天</span>
      </div>`;
    }
  }
  return `<div class="sum-mod-card ${expanded?'expanded':''}">
    <div class="sum-mod-card-head">
      <span class="sum-mod-kind-tag">${kindLabel}</span>
      ${titleHtml}
      ${expandBtn}
      ${delBtn}
    </div>
    ${detailsHtml}
  </div>`;
}

// Sheet 里的摘要输入卡 — 上传/删图后单独刷新预览块, 不触发 renderAll
// (renderAll 只重画主视图, sheet 是独立 overlay, pendingImages 不会跟着更新)
function _refreshSumPendingImagesInSheet() {
  const card = document.querySelector('#sheet-body .sum-input-card')
    || document.querySelector('.sum-input-card');
  if (!card) return;
  const imgs = summaryState.pendingImages || [];
  const existing = card.querySelector(':scope > .sum-input-pending');
  if (!imgs.length) {
    if (existing) existing.remove();
    return;
  }
  const html = imgs.map(im => `<div class="sum-pending-img" data-img-id="${esc(im.id)}">
    <img data-cloud-file-id="${esc(im.cloudFileID)}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=">
    <button class="sum-pending-img-x" data-action="summary-pending-img-del" data-img-id="${esc(im.id)}">×</button>
  </div>`).join('');
  if (existing) {
    existing.innerHTML = html;
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'sum-input-pending';
    wrap.innerHTML = html;
    const editor = card.querySelector(':scope > .sum-input');
    if (editor) editor.insertAdjacentElement('afterend', wrap);
    else card.insertAdjacentElement('afterbegin', wrap);
  }
  if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(card);
}

// ===== Tag 联想 (输入 # 立即弹, 模糊匹配, 选中后插入 chip) =====
// state + helpers, action 里在 input 事件后调 _tagSuggestUpdate(editor)
let _tagSuggest = { open: false, query: '', editor: null, selectedIdx: 0, items: [] };

// 找当前光标所在的 #xxx token, 返回 {range, text} 或 null
function _tagSuggestCurrentToken(editor) {
  if (!editor) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const r = sel.getRangeAt(0);
  if (!r.collapsed) return null;
  if (!editor.contains(r.startContainer)) return null;
  const node = r.startContainer;
  if (node.nodeType !== 3) return null;
  const text = node.textContent || '';
  const caret = r.startOffset;
  // 从光标向前走找最近的 #, 不能跨空白
  let i = caret - 1;
  while (i >= 0 && !/[\s　#]/.test(text[i])) i--;
  // 找到 # 还是空白?要求是 # 且前面是行首/空白/非词字符
  if (i < 0 || text[i] !== '#') {
    // i 可能停在空格, 看看再往前是不是 #
    // 但 token 不允许有空格, 直接 fail
    return null;
  }
  // # 前一个字符必须是空白 / 行首 / 标点 (避免 a#b 这种误命中)
  if (i > 0) {
    const prev = text[i - 1];
    if (/[A-Za-z0-9_一-龥]/.test(prev)) return null;
  }
  const tagText = text.slice(i + 1, caret);
  if (/\s/.test(tagText)) return null;
  const range = document.createRange();
  range.setStart(node, i);
  range.setEnd(node, caret);
  return { range, text: tagText, node, startOffset: i, endOffset: caret };
}

function _tagSuggestMatching(query) {
  const all = ((state && state.summaryTags) || []).map(t => t.name).filter(Boolean);
  if (!query) return all.slice().sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')).slice(0, 30);
  const q = query.toLowerCase();
  const scored = [];
  for (const name of all) {
    const lower = name.toLowerCase();
    const segs = name.split('/');
    const lastSeg = segs[segs.length - 1].toLowerCase();
    // 评分:整名以 query 开头 0, 末段以 query 开头 1, 整名/段含 query 2
    let score = -1;
    if (lower.startsWith(q)) score = 0;
    else if (lastSeg.startsWith(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else if (segs.some(s => s.toLowerCase().includes(q))) score = 3;
    if (score >= 0) scored.push({ name, score });
  }
  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return scored.slice(0, 30).map(x => x.name);
}

function _tagSuggestClose() {
  if (!_tagSuggest.open) return;
  _tagSuggest.open = false;
  _tagSuggest.editor = null;
  const host = document.getElementById('tag-suggest-host');
  if (host) host.innerHTML = '';
}

function _tagSuggestRender(editor) {
  let host = document.getElementById('tag-suggest-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'tag-suggest-host';
    document.body.appendChild(host);
  }
  if (!_tagSuggest.open || !_tagSuggest.items.length) {
    host.innerHTML = '';
    return;
  }
  const items = _tagSuggest.items.map((name, i) => {
    const isSel = i === _tagSuggest.selectedIdx;
    return `<button type="button" class="tag-suggest-item ${isSel ? 'active' : ''}" data-tag-suggest-pick="${esc(name)}">
      <span class="tag-suggest-hash">#</span><span class="tag-suggest-name">${esc(name)}</span>
    </button>`;
  }).join('');
  host.innerHTML = `<div class="tag-suggest-popup">${items}</div>`;
  // 定位:editor 上方, 跟键盘 + 工具栏错开
  const editorRect = editor.getBoundingClientRect();
  const popup = host.querySelector('.tag-suggest-popup');
  popup.style.left = Math.max(8, editorRect.left) + 'px';
  popup.style.bottom = Math.max(8, window.innerHeight - editorRect.top + 8) + 'px';
  popup.style.maxWidth = Math.min(window.innerWidth - 16, Math.max(220, editorRect.width)) + 'px';
  // 绑定 — 用 pointerdown 统一处理所有设备 (mouse/touch/pen):
  // - mousedown preventDefault 防 editor 失焦
  // - pointerdown 立即触发 pick (在 click 之前, 不依赖 click 合成)
  // iPad Safari 上 click 合成不稳, 之前的 click+touchend 在 iPad 上偶尔都不 fire (Kayu 2026-05-30 报)
  host.querySelectorAll('[data-tag-suggest-pick]').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    let _picked = false;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (_picked) return;
      _picked = true;
      _tagSuggestPick(btn.dataset.tagSuggestPick);
    });
    // fallback: 老 Safari 不支持 PointerEvents → click 兜底
    btn.addEventListener('click', () => {
      if (_picked) return;
      _picked = true;
      _tagSuggestPick(btn.dataset.tagSuggestPick);
    });
  });
}

function _tagSuggestUpdate(editor) {
  const token = _tagSuggestCurrentToken(editor);
  if (!token) { _tagSuggestClose(); return; }
  _tagSuggest.editor = editor;
  _tagSuggest.query = token.text;
  _tagSuggest.items = _tagSuggestMatching(token.text);
  _tagSuggest.selectedIdx = 0;
  _tagSuggest.open = true;
  _tagSuggestRender(editor);
}

function _tagSuggestPick(tagName) {
  const editor = _tagSuggest.editor;
  if (!editor || !tagName) { _tagSuggestClose(); return; }
  const token = _tagSuggestCurrentToken(editor);
  if (!token) { _tagSuggestClose(); return; }
  // 删 token 文本, 插 chip span + 尾巴 space
  const r = document.createRange();
  r.setStart(token.node, token.startOffset);
  r.setEnd(token.node, token.endOffset);
  r.deleteContents();
  const chip = document.createElement('span');
  chip.className = 'sum-md-tag tag-chip-edit';
  chip.setAttribute('contenteditable', 'false');
  chip.textContent = '#' + tagName;
  r.insertNode(chip);
  // 在 chip 后插 space + 移光标到 space 之后
  const space = document.createTextNode(' ');
  chip.parentNode.insertBefore(space, chip.nextSibling);
  const sel = window.getSelection();
  const nr = document.createRange();
  nr.setStart(space, 1);
  nr.collapse(true);
  sel.removeAllRanges();
  sel.addRange(nr);
  // 同步到 state (chip 用 textContent '#xxx', _editHtmlToMd 走 span fallback 读 textContent → 还原成 #xxx)
  if (typeof _syncEditorToState === 'function') _syncEditorToState(editor);
  _tagSuggestClose();
  editor.focus();
}

// 全局 keydown / pointerdown 兜底关 popup
document.addEventListener('keydown', (e) => {
  if (!_tagSuggest.open) return;
  if (e.key === 'Escape') { e.preventDefault(); _tagSuggestClose(); return; }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    _tagSuggest.selectedIdx = (_tagSuggest.selectedIdx + 1) % _tagSuggest.items.length;
    _tagSuggestRender(_tagSuggest.editor);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    _tagSuggest.selectedIdx = (_tagSuggest.selectedIdx - 1 + _tagSuggest.items.length) % _tagSuggest.items.length;
    _tagSuggestRender(_tagSuggest.editor);
    return;
  }
  if (e.key === 'Enter') {
    if (_tagSuggest.items.length) {
      e.preventDefault();
      _tagSuggestPick(_tagSuggest.items[_tagSuggest.selectedIdx]);
    }
  }
}, true);
document.addEventListener('pointerdown', (e) => {
  if (!_tagSuggest.open) return;
  const popup = document.querySelector('.tag-suggest-popup');
  if (popup && popup.contains(e.target)) return;
  if (_tagSuggest.editor && _tagSuggest.editor.contains(e.target)) return;
  _tagSuggestClose();
}, true);

// === actions ===
const _summaryActions = {
  'summary-set-tab': (el) => {
    summaryState.tab = el.dataset.tab || 'summary';
    renderAll();
  },
  'summary-filter': (el) => {
    summaryState.filter = el.dataset.filter || 'all';
    // 在 drawer 里点的话也要关掉 drawer(全局 dispatcher 在这里跑;_renderSummaryDrawerNav 的 local listener 先关了 drawer 就不重复)
    if (document.getElementById('drawer-nav').classList.contains('open')) closeDrawerNav();
    renderAll();
  },
  // 单个 module chip 点击 → 弹详情 sheet,列出当天该模块所有 entries(可单条删)
  'summary-mod-detail': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId  = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod) return;
    const entries = mod.entries || [];
    const kindLabel = mod.kind === 'rating' ? '打分' : mod.kind === 'duration' ? '时长' : '打卡';
    const max = mod.max || 5;
    // checkin 模块特殊处理 — 详情列表展示每条打卡时间,底部按钮改成「打卡」直接触发动作
    const isCheckin = mod.kind === 'checkin';
    const checkinMode = isCheckin ? _checkinMode(mod) : null;
    const dataAttrs = `data-day-key="${esc(dayKey)}" data-mod-id="${esc(modId)}"`;
    let entriesHtml;
    let bottomBtn;
    if (isCheckin) {
      const cnt = _checkinCountForDay(mod, dayKey);
      if (checkinMode === 'task') {
        const t = mod.taskId ? (state.tasks || []).find(x => x.id === mod.taskId) : null;
        const taskName = t ? (t.title || '未命名') : '未关联';
        const done = _isCheckinDoneToday(mod.taskId);
        entriesHtml = `<div style="color:var(--text-dim);font-size:13px;padding:14px 0;text-align:center;">
          ${esc(taskName)} · ${done ? '✓ 已打卡' : '○ 未打卡'}
        </div>`;
        bottomBtn = '';   // task 模式不在这里改状态
      } else {
        // once / count — 列出所有打卡时间
        entriesHtml = entries.length ? `<div class="sum-mod-detail-list">
          ${entries.map(e => `
            <div class="sum-mod-detail-entry">
              <span class="sum-mod-detail-val">${esc(_summaryFmtTime(e.at))} 打卡</span>
              <button class="sum-mod-detail-del" data-action="summary-mod-entry-del" data-day-key="${esc(dayKey)}" data-mod-id="${esc(modId)}" data-entry-id="${esc(e.id)}" title="删除此条">×</button>
            </div>
          `).join('')}
        </div>` : '<div style="color:var(--text-dim);font-size:13px;padding:14px 0;text-align:center;">今天还没打卡</div>';
        if (checkinMode === 'once') {
          const on = cnt > 0;
          bottomBtn = `<button class="modal-btn ${on ? '' : 'modal-btn-primary'}"
            ${dataAttrs} data-action="summary-mod-checkin-toggle"
            style="margin-top:14px;width:100%;">${on ? '取消今日打卡' : '✓ 打卡'}</button>`;
        } else {
          bottomBtn = `<div style="display:flex;gap:8px;margin-top:14px;">
            <button class="modal-btn" ${dataAttrs} data-action="summary-mod-checkin-dec"
              style="flex:1;" ${cnt > 0 ? '' : 'disabled'}>− 撤销 1 次</button>
            <button class="modal-btn modal-btn-primary" ${dataAttrs} data-action="summary-mod-checkin-add"
              style="flex:2;">+ 累计打卡</button>
          </div>`;
        }
      }
    } else {
      // rating / duration — 详情列表 + 快速录入控件
      entriesHtml = entries.length ? `<div class="sum-mod-detail-list">
        ${entries.map(e => `
          <div class="sum-mod-detail-entry">
            <span class="sum-mod-detail-val">${mod.kind === 'rating' ? `${e.value}/${max}` : _summaryFmtDurationMs(e.valueMs)}</span>
            <span class="sum-mod-detail-time">${_summaryFmtTime(e.at)}</span>
            <button class="sum-mod-detail-del" data-action="summary-mod-entry-del" data-day-key="${esc(dayKey)}" data-mod-id="${esc(modId)}" data-entry-id="${esc(e.id)}" title="删除此条">×</button>
          </div>
        `).join('')}
      </div>` : '<div style="color:var(--text-dim);font-size:13px;padding:14px 0;text-align:center;">还没有记录</div>';
      // 快速录入区
      let quickInputHtml = '';
      if (mod.kind === 'rating') {
        // N 个 dot 直接点选,push entry 后保留 sheet 打开
        let dots = '';
        for (let i = 1; i <= max; i++) {
          dots += `<button class="sum-mod-quick-dot" ${dataAttrs} data-action="summary-mod-add-entry-rating" data-value="${i}" title="${i}/${max}">${i}</button>`;
        }
        quickInputHtml = `<div class="sum-mod-quick-row">
          <span class="sum-mod-quick-label">打分:</span>
          <div class="sum-mod-quick-dots">${dots}</div>
        </div>`;
      } else if (mod.kind === 'duration' && mod.source !== 'focus') {
        quickInputHtml = `<div class="sum-mod-quick-row sum-mod-add-row">
          <span class="sum-mod-quick-label">加一条:</span>
          <input class="sum-mod-add-h" type="number" min="0" max="24" inputmode="numeric" placeholder="时">
          <span class="sum-mod-quick-unit">h</span>
          <input class="sum-mod-add-m" type="number" min="0" max="59" inputmode="numeric" placeholder="分">
          <span class="sum-mod-quick-unit">m</span>
          <button class="sum-mod-quick-add" ${dataAttrs} data-action="summary-mod-add-entry-duration">+</button>
        </div>`;
      } else if (mod.kind === 'duration' && mod.source === 'focus') {
        quickInputHtml = `<div style="color:var(--text-dim);font-size:12px;padding:10px 0;text-align:center;">自动读专注时长 — 不需要手填</div>`;
      }
      bottomBtn = `${quickInputHtml}
        <button class="modal-btn" data-action="summary-day-edit-from-detail" data-day-key="${esc(dayKey)}" style="margin-top:10px;width:100%;">编辑此天模块</button>`;
    }
    // 记下当前打开的详情 sheet,add-entry actions 完成后据此重开 sheet(保留 UI 上下文)
    summaryState._modDetailOpen = { dayKey, modId };
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 4px;">${esc(mod.title || kindLabel)}</div>
        <div style="color:var(--text-dim);font-size:11px;margin-bottom:10px;">${kindLabel} · ${esc(_summaryDayLabel(_dayKeyToTs(dayKey)))}</div>
        ${entriesHtml}
        ${bottomBtn}
      </div>
    `);
  },
  // 从详情 sheet 跳到 day-edit
  'summary-day-edit-from-detail': (el) => {
    closeSheet();
    setTimeout(() => {
      _summaryActions['summary-day-edit']({ dataset: { dayKey: el.dataset.dayKey } });
    }, 100);
  },
  // 编辑当天 — 弹 sheet,列出所有模块卡片(标题/满分/source 可编辑,entries 可删),+ 加模块按钮
  'summary-day-edit': (el) => {
    const dayKey = el.dataset.dayKey;
    if (!dayKey) return;
    summaryState.modulePopoverForDay = dayKey;
    summaryState._dayEditOpen = dayKey;     // 标记当前在 day-edit 上下文
    _openSummaryDayEditSheet(dayKey);
  },
  // tag 子层级折叠
  'summary-tag-toggle-collapse': (el, e) => {
    if (e) e.stopPropagation();
    const t = el.dataset.tag;
    if (!t) return;
    if (!summaryState.collapsedTags) summaryState.collapsedTags = new Set();
    if (summaryState.collapsedTags.has(t)) summaryState.collapsedTags.delete(t);
    else summaryState.collapsedTags.add(t);
    try {
      localStorage.setItem('psfocus_sumCollapsedTags',
        JSON.stringify(Array.from(summaryState.collapsedTags)));
    } catch (_) {}
    _renderSummaryDrawerNav();
  },
  // 大分类(置顶/项目/全部)折叠 — localStorage 持久化跨刷新保留
  'summary-section-toggle': (el) => {
    const k = el.dataset.section;
    if (!k) return;
    if (!summaryState.collapsedSections) summaryState.collapsedSections = new Set();
    if (summaryState.collapsedSections.has(k)) summaryState.collapsedSections.delete(k);
    else summaryState.collapsedSections.add(k);
    try {
      localStorage.setItem('psfocus_sumCollapsedSections',
        JSON.stringify(Array.from(summaryState.collapsedSections)));
    } catch (_) {}
    _renderSummaryDrawerNav();
  },
  // ===== 概念 [[xxx]] 双向链接 actions =====
  'concept-open': (el) => {
    const id = el.dataset.conceptId;
    const name = el.dataset.name;
    let c = null;
    if (id) c = (state.concepts || []).find(x => x.id === id);
    if (!c && name) c = _ensureConcept(name);
    if (!c) return;
    // drawer 打开同时关闭可能开着的左侧 nav drawer
    try { closeDrawerNav(); } catch (_) {}
    _openConceptSheet(c.id);
  },
  'concept-close': () => { try { closeSheet(); } catch (_) {} },
  'concept-desc-input': (el, e) => {
    if (e && e.isComposing) return;
    const id = el.dataset.conceptId;
    const c = (state.concepts || []).find(x => x.id === id);
    if (!c) return;
    if (el._syncRAF) cancelAnimationFrame(el._syncRAF);
    el._syncRAF = requestAnimationFrame(() => {
      el._syncRAF = null;
      c.description = _editHtmlToMd(el);
      c.updatedAt = Date.now();
      // 描述里的 [[xxx]] 自动建概念 — 概念间互链一等公民
      const wl = _extractWikilinks(c.description);
      for (const wn of wl) _ensureConcept(wn);
      pushState();
    });
  },
  'concept-rename': (el) => {
    const id = el.dataset.conceptId;
    const c = (state.concepts || []).find(x => x.id === id);
    if (!c) return;
    const newName = String(el.value || '').trim();
    if (!newName || newName === c.name) { el.value = c.name; return; }
    _renameOrMergeConcept(c.name, newName);
  },
  'concept-delete': (el) => {
    const id = el.dataset.conceptId;
    const c = (state.concepts || []).find(x => x.id === id);
    if (!c) return;
    if (!confirm('删除概念 [[' + c.name + ']]?\n笔记里 [[' + c.name + ']] 文本不会自动删除。')) return;
    state.concepts = (state.concepts || []).filter(x => x.id !== id);
    pushState();
    closeSheet();
    renderAll();
  },
  'concept-add-alias': (el) => {
    const id = el.dataset.conceptId;
    const c = (state.concepts || []).find(x => x.id === id);
    if (!c) return;
    const a = (prompt('为 [[' + c.name + ']] 添加别名:', '') || '').trim();
    if (!a || a === c.name) return;
    const collide = (state.concepts || []).find(x => x !== c &&
      (x.name === a || (x.aliases || []).indexOf(a) >= 0));
    if (collide) { showToast && showToast('「' + a + '」已被 [[' + collide.name + ']] 占用'); return; }
    if (!Array.isArray(c.aliases)) c.aliases = [];
    if (c.aliases.indexOf(a) < 0) c.aliases.push(a);
    c.updatedAt = Date.now();
    pushState();
    _openConceptSheet(c.id);   // 重渲 sheet
  },
  'concept-remove-alias': (el) => {
    const id = el.dataset.conceptId;
    const a = el.dataset.alias;
    const c = (state.concepts || []).find(x => x.id === id);
    if (!c || !Array.isArray(c.aliases)) return;
    c.aliases = c.aliases.filter(x => x !== a);
    c.updatedAt = Date.now();
    pushState();
    _openConceptSheet(c.id);
  },
  'concept-goto-summary': (el) => {
    const sid = el.dataset.summaryId;
    if (!sid) return;
    const s = (state.summaries || []).find(x => x.id === sid);
    if (!s) { closeSheet(); return; }
    closeSheet();
    // 清筛选 + 扩可见窗口 + 展开该天, 防止 target 不在 DOM 里点不到
    summaryState.searchQuery = '';
    summaryState.filter = 'all';
    const targetDayKey = _summaryDayKey(s.createdAt);
    const today0 = startOfDay(new Date()).getTime();
    const target0 = startOfDay(new Date(s.createdAt || Date.now())).getTime();
    const daysAgo = Math.max(0, Math.round((today0 - target0) / 86400000));
    const needDays = daysAgo + 1;
    if ((summaryState.visibleDaysCount || 7) < needDays) {
      summaryState.visibleDaysCount = needDays + 5;
    }
    if (!summaryState.expandedDays) summaryState.expandedDays = new Set();
    summaryState.expandedDays.add(targetDayKey);
    if (summaryState.collapsedDays) summaryState.collapsedDays.delete(targetDayKey);
    renderAll();
    // 即时(非 smooth)滚到位置, 老笔记很远也不卡动画
    requestAnimationFrame(() => {
      const item = document.querySelector('.sum-item[data-summary-id="' + sid + '"]');
      if (item) {
        item.scrollIntoView({ behavior: 'auto', block: 'center' });
        item.classList.add('sum-item-flash');
        setTimeout(() => item.classList.remove('sum-item-flash'), 1400);
      }
    });
  },
  'concept-wrap-mention': (el) => {
    const sid = el.dataset.summaryId;
    const name = el.dataset.name;
    if (!sid || !name) return;
    // 段落级:只包该段落内的裸提及,同篇其它段落不动(可逐段选择性加链)
    const ps = el.dataset.paraStart != null ? parseInt(el.dataset.paraStart, 10) : null;
    const pe = el.dataset.paraEnd != null ? parseInt(el.dataset.paraEnd, 10) : null;
    if (_wrapMentionWithLink(sid, name, isFinite(ps) ? ps : null, isFinite(pe) ? pe : null)) {
      pushState();
      const cid = (state.concepts || []).find(c => c.name === name || (c.aliases||[]).indexOf(name) >= 0);
      if (cid) _openConceptSheet(cid.id);
      else renderAll();
    }
  },
  // 工具栏的 ⋯ → 走 sheet (不是 popover) — 滑下关 / 点外面关 / 标题栏带 × 都行
  // 之前是自定义 popover, 在 iPad 上 mask 可能没盖到, 用户报"点开了收不上"
  'summary-tb-more': () => {
    const pinned = _sumTbPinned();
    const rows = _SUM_TB_DEFS.map(def => {
      const isPin = pinned.includes(def.id);
      return `<div class="sum-tb-menu-item" data-fmt-id="${def.id}" title="${esc(def.label)}">
        <span class="sum-tb-menu-item-preview">${def.preview}</span>
        <span class="sum-tb-menu-item-label">${esc(def.label)}</span>
        <button type="button" class="sum-tb-pin ${isPin ? 'pinned' : ''}" data-pin-id="${def.id}" title="${isPin ? '取消固定' : '固定到工具栏'}"><span class="ico-pin"></span></button>
      </div>`;
    }).join('');
    // 工具区: 注释 / 引用本段 / 粘贴引用源
    const hasPendingQuote = !!(summaryState.pendingQuoteSource && summaryState.pendingQuoteSource.id);
    const toolItemStyle = 'display:flex;align-items:center;gap:10px;padding:10px 12px;width:100%;border:0;background:transparent;text-align:left;cursor:pointer;border-radius:6px;';
    const toolsHtml = `
      <button class="sum-tb-tool" data-tool="annotate" style="${toolItemStyle}">
        <span style="font-size:14px;width:22px;text-align:center;">ⓘ</span>
        <span style="flex:1;font-size:13px;color:var(--text);">注释选中文字</span>
      </button>
      <button class="sum-tb-tool" data-tool="quote-section" style="${toolItemStyle}">
        <span style="font-size:14px;width:22px;text-align:center;color:var(--accent);">"</span>
        <span style="flex:1;font-size:13px;color:var(--text);">引用本段(把选中行加上 &gt; 前缀)</span>
      </button>
      ${hasPendingQuote ? `
        <button class="sum-tb-tool" data-tool="paste-quote" style="${toolItemStyle}">
          <span style="font-size:14px;width:22px;text-align:center;color:var(--accent);">📥</span>
          <span style="flex:1;font-size:13px;color:var(--text);">粘贴引用源(剪贴板里有一条)</span>
        </button>
        <button class="sum-tb-tool" data-tool="clear-quote" style="${toolItemStyle}">
          <span style="font-size:14px;width:22px;text-align:center;color:var(--text-faint);">×</span>
          <span style="flex:1;font-size:13px;color:var(--text-faint);">清掉引用源剪贴板</span>
        </button>
      ` : ''}
    `;
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">工具</div>
        <div style="display:flex;flex-direction:column;gap:2px;">${toolsHtml}</div>
        <div class="section-title" style="padding:14px 0 8px;">格式</div>
        <div class="sum-tb-menu sum-tb-menu-list">${rows}</div>
      </div>
    `, (body) => {
      body.querySelectorAll('.sum-tb-menu-item').forEach(row => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('[data-pin-id]')) return;
          const fmtId = row.dataset.fmtId;
          closeSheet();
          _sumTbApplyFmt(fmtId);
        });
      });
      body.querySelectorAll('[data-pin-id]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const id = btn.dataset.pinId;
          _sumTbTogglePin(id);
          btn.classList.toggle('pinned', _sumTbPinned().includes(id));
          _rerenderSumToolbar();
        });
      });
      body.querySelectorAll('[data-tool]').forEach(btn => {
        btn.addEventListener('click', () => {
          const t = btn.dataset.tool;
          closeSheet();
          if (t === 'annotate')       openAnnotationSheet();
          else if (t === 'quote-section') _summaryQuoteSection();
          else if (t === 'paste-quote')    _summaryPasteQuote();
          else if (t === 'clear-quote')    { _setPendingQuoteSource(null); showToast('已清掉'); }
        });
      });
    });
  },
  // 工具栏 inline pinned 按钮的点 → 应用 fmt
  'summary-tb-apply': (el) => {
    const id = el && el.dataset && el.dataset.fmtId;
    _sumTbApplyFmt(id);
  },
  // 发布旁的 ⋯ → 三件大事都在这: 储存模板 / 套用模板 / 加模块
  // 富文本工具栏 ⋯ 只管文本格式 (粗体/标题等), 职责清晰
  'summary-publish-more': () => {
    const itemStyle = 'display:flex;align-items:center;gap:12px;padding:14px;text-align:left;width:100%;border:0;background:transparent;';
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">更多操作</div>
        <button class="sheet-item" data-pub-act="save-template" style="${itemStyle}">
          <span class="ico-template" style="width:18px;height:18px;background-color:var(--text-dim);"></span>
          <span style="flex:1;font-size:14px;">将当前输入储存为笔记模板</span>
        </button>
        <button class="sheet-item" data-pub-act="pick-template" style="${itemStyle}">
          <span class="ico-folder" style="width:18px;height:18px;background-color:var(--text-dim);"></span>
          <span style="flex:1;font-size:14px;">套用已有模板</span>
        </button>
        <button class="sheet-item" data-pub-act="add-module" style="${itemStyle}">
          <span class="ico-plus" style="width:18px;height:18px;background-color:var(--text-dim);"></span>
          <span style="flex:1;font-size:14px;">加模块 (打分 / 时长 / 打卡)</span>
        </button>
      </div>
    `, (body) => {
      body.querySelector('[data-pub-act="save-template"]').onclick = () => {
        closeSheet();
        openSaveDraftAsTemplateSheet();
      };
      body.querySelector('[data-pub-act="pick-template"]').onclick = () => {
        closeSheet();
        openNoteTemplatePickerSheet();
      };
      body.querySelector('[data-pub-act="add-module"]').onclick = () => {
        closeSheet();
        if (_summaryActions['summary-open-mod-sheet']) {
          _summaryActions['summary-open-mod-sheet']({ dataset: {} });
        }
      };
    });
  },
  'summary-tb-wikilink': (el) => {
    const ed = _summaryInputTa();
    if (!ed) return;
    ed.focus();
    // 直接 Range API: 插入 "[[]]" 文本节点, 把光标设到 textNode 偏移 2 (= "[[" 之后, "]]" 之前)
    // 不能用先插入再 setStart(parent, offset-2) — 那是子节点 offset 不是字符 offset, 落点错
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = document.createTextNode('[[]]');
        range.insertNode(node);
        range.setStart(node, 2);
        range.setEnd(node, 2);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (_) {}
    _syncEditorToState(ed);
  },
  // 单条 tag 的更多菜单(置顶 / 编辑 / 删除)
  'summary-tag-menu': (el, e) => {
    if (e) e.stopPropagation();
    const tagName = el.dataset.tag;
    if (!tagName) return;
    const tg = (state.summaryTags || []).find(t => t.name === tagName);
    if (!tg) return;
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">#${esc(tagName)}</div>
        <button class="modal-list-row" data-tag-action="pin">${tg.pinned?'取消置顶':'置顶'}</button>
        <button class="modal-list-row" data-tag-action="rename">重命名</button>
        <button class="modal-list-row modal-list-row-danger" data-tag-action="delete">删除</button>
      </div>
    `, (body) => {
      body.querySelector('[data-tag-action="pin"]').onclick = () => {
        tg.pinned = !tg.pinned;
        pushState();
        closeSheet();
        _renderSummaryDrawerNav();
      };
      body.querySelector('[data-tag-action="rename"]').onclick = () => {
        closeSheet();
        _openSummaryTagRenameSheet(tagName);
      };
      body.querySelector('[data-tag-action="delete"]').onclick = () => {
        closeSheet();
        _openSummaryTagDeleteSheet(tagName);
      };
    });
  },
  'summary-draft-title': (el) => {
    // 全屏编辑页 · 编辑模式 → 写到 editingTitle; 否则同步到 draftTitle
    if (_summaryEditorPage.open && _summaryEditorPage.mode === 'edit') {
      _summaryEditorPage.editingTitle = el.value || '';
    } else {
      summaryState.draftTitle = el.value || '';
    }
  },
  // ===== 全屏笔记编辑页 (Kayu 2026-05-29) =====
  // ===== 手写画布入口 + 内部操作 (Kayu 2026-05-29) =====
  // canvas-* 走 _summaryActions 注:dispatcher 只接 summary-* / concept-*, 这些 canvas-*
  // 我得在 dispatcher 里加 'canvas-' 前缀;但更简单: 直接前缀改成 summary-canvas-*
  'summary-canvas-open': () => {
    // 当前从摘要编辑页打开; 关闭弹出的 popover/sheet
    closeSheet();
    openCanvasPage({ origin: 'summary-editor' });
  },
  'canvas-close': () => {
    // 有任何页非空 → prompt 是否存草稿 (覆盖所有页面)
    if (_canvasHasAnyContent()) {
      // 用 confirm: 确定=存草稿, 取消=丢弃 (不存)
      const saveIt = confirm('画布还有内容, 要保存为草稿吗?\n\n确定 = 保存草稿 (下次打开能继续)\n取消 = 直接丢弃');
      if (saveIt) {
        const r = _canvasSaveDraft();
        if (r.ok) {
          showToast(`草稿已保存 (${Math.round(r.bytes / 1024)} KB)`);
        } else {
          // 失败 (可能 localStorage 超限) → 警告 + 二次确认是否继续退
          const stillExit = confirm('草稿保存失败: ' + r.err + '\n\n这通常因为画布太大 (含大图)。\n\n确定 = 仍然退出 (内容会丢)\n取消 = 留在画布编辑');
          if (!stillExit) return;
        }
      } else {
        // 用户选不存 → 清掉旧草稿 (如果有)
        _canvasClearDraft();
      }
    }
    closeCanvasPage();
  },
  'canvas-done': () => { _canvasFinish(); },
  'canvas-tool': (el) => {
    const t = el && el.dataset && el.dataset.tool;
    if (!t) return;
    const wasPenActive = _canvasState.tool === 'pen';
    const popOpen = !document.getElementById('cvp-popover').classList.contains('hidden');
    // 笔工具已 active + 再点笔 → toggle 设置 popover (GoodNotes 风格)
    if (t === 'pen' && wasPenActive) {
      if (popOpen) {
        _canvasHidePopover();
      } else {
        _canvasOpenPenSettingsPopover(el);
      }
      return;
    }
    _canvasState.tool = t;
    if (t !== 'select') _canvasState.selection = null;
    _canvasHidePopover();
    _canvasRefreshToolbar();
    _canvasRedraw();
  },
  // 点颜色槽 — 切到该槽 (改 activeSlotIdx + color); 不关 popover, 让用户能继续点别的槽 / 改自定义色
  'canvas-pick-color-slot': (el) => {
    const idx = parseInt(el && el.dataset && el.dataset.idx, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= 8) return;
    _canvasState.activeSlotIdx = idx;
    _canvasState.color = _canvasState.colorSlots[idx];
    try { localStorage.setItem('psfocus_canvasActiveSlotIdx', String(idx)); } catch (_) {}
    _canvasRefreshToolbar();
    // 重渲 popover, 让 active 高亮 + 自定义 input 初值 + "改'槽 N'" 文案跟着切
    const btn = document.querySelector('[data-action="canvas-tool"][data-tool="pen"]');
    if (btn) _canvasOpenPenSettingsPopover(btn);
  },
  'canvas-pick-width': (el) => {
    const w = parseInt(el && el.dataset && el.dataset.w, 10);
    if (!Number.isFinite(w)) return;
    _canvasState.width = w;
    try { localStorage.setItem('psfocus_canvasWidth', String(w)); } catch (_) {}
    _canvasRefreshToolbar();
    _canvasHidePopover();
  },
  'canvas-pick-input-mode': (el) => {
    const m = el && el.dataset && el.dataset.mode;
    if (m !== 'auto' && m !== 'pen-only') return;
    _canvasState.inputMode = m;
    try { localStorage.setItem('psfocus_canvasInputMode', m); } catch (_) {}
    // 切到仅笔模式 → 立刻视作"已见 pen", 后续 touch 一律拒
    if (m === 'pen-only') _canvasState._penSeen = true;
    // 切回 auto 也保留 _penSeen (这次会话见过就是见过)
    // 重渲 popover 让 active 状态更新
    const widthBtn = document.querySelector('[data-action="canvas-open-width"]');
    if (widthBtn) _canvasOpenWidthPopover(widthBtn);
  },
  'canvas-undo': () => { _canvasUndo(); },
  'canvas-redo': () => { _canvasRedo(); },
  'canvas-clear': () => {
    if (!_canvasState.strokes.length && !_canvasState.images.length) return;
    if (!confirm('清空当前页 (笔画 + 图片)?')) return;
    _canvasState.strokes.length = 0;
    _canvasState.images.length = 0;
    _canvasState.selection = null;
    _dbgLastStrokesCount = 0;   // 主动清空, alarm baseline 重置 (先于 redraw)
    _canvasPushHistory();
    _canvasRedraw();
  },
  // ===== 插入图片 (Kayu 2026-05-29) =====
  'canvas-insert-image': () => {
    const input = document.getElementById('cvp-image-input');
    if (!input) return;
    input.value = '';
    input.click();
    input.onchange = () => {
      const f = input.files && input.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        const img = new Image();
        img.onload = () => {
          // 缩放到画布 60% 长边内
          const maxW = _canvasState.w * 0.6;
          const maxH = _canvasState.h * 0.6;
          let w = img.naturalWidth, h = img.naturalHeight;
          const scale = Math.min(maxW / w, maxH / h, 1);
          w = Math.max(60, w * scale);
          h = Math.max(60, h * scale);
          const x = Math.max(0, (_canvasState.w - w) / 2);
          const y = Math.max(0, (_canvasState.h - h) / 2);
          _canvasState.images.push({
            id: 'cvimg-' + Math.random().toString(36).slice(2, 10),
            x, y, w, h, img, src: dataUrl,
          });
          _canvasPushHistory();
          _canvasRedraw();
          showToast('已插入图片');
        };
        img.onerror = () => alert('图片加载失败');
        img.src = dataUrl;
      };
      reader.onerror = () => alert('读图失败');
      reader.readAsDataURL(f);
    };
  },
  // ===== 多页画布 (Kayu 2026-05-29) =====
  'canvas-page-add': () => {
    // 当前页是空的就不重复加
    if (!_canvasState.strokes.length && !_canvasState.images.length && _canvasState.pages.length >= 1) {
      showToast('当前页是空的, 不用新增');
      return;
    }
    _canvasState.pages.push(_canvasNewPage());
    _canvasBindPage(_canvasState.pages.length - 1);
    _canvasRedraw();
    _canvasRefreshToolbar();
    _canvasRenderPagesSidebar();
  },
  'canvas-page-switch': (el) => {
    const idx = parseInt(el && el.dataset && el.dataset.idx, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= _canvasState.pages.length) return;
    if (idx === _canvasState.activePageIdx) {
      _canvasState.pagesSidebarOpen = false;
      _canvasRenderPagesSidebar();
      return;
    }
    _canvasBindPage(idx);
    _canvasRedraw();
    _canvasRefreshToolbar();
    _canvasState.pagesSidebarOpen = false;
    _canvasRenderPagesSidebar();
  },
  'canvas-page-delete': (el) => {
    const idx = parseInt(el && el.dataset && el.dataset.idx, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= _canvasState.pages.length) return;
    if (_canvasState.pages.length <= 1) {
      showToast('至少保留 1 页');
      return;
    }
    if (!confirm(`删除第 ${idx + 1} 页?`)) return;
    _canvasState.pages.splice(idx, 1);
    // 重新 bind 当前页 (如果删的是当前页, 切到前一页)
    let newIdx = _canvasState.activePageIdx;
    if (idx < newIdx) newIdx--;
    if (newIdx >= _canvasState.pages.length) newIdx = _canvasState.pages.length - 1;
    _canvasBindPage(newIdx);
    _canvasRedraw();
    _canvasRefreshToolbar();
    _canvasRenderPagesSidebar();
  },
  'canvas-pages-toggle': () => {
    _canvasState.pagesSidebarOpen = !_canvasState.pagesSidebarOpen;
    _canvasRenderPagesSidebar();
  },
  'canvas-pages-close': () => {
    _canvasState.pagesSidebarOpen = false;
    _canvasRenderPagesSidebar();
  },
  // OCR — 调云函数 ocrHandwriting (用户需在 CloudBase 控制台部署, 见 cloudfunctions/ocrHandwriting/README.md)
  // 识别 — 多页:依次切到每个非空页, 截图调 OCR, 拼接所有页文字 + 上传所有页 PNG
  'canvas-ocr': async () => {
    if (_canvasState.ocrPending) return;
    const pages = _canvasState.pages || [];
    const nonEmpty = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      if ((p.strokes && p.strokes.length) || (p.images && p.images.length)) nonEmpty.push(i);
    }
    if (!nonEmpty.length) { alert('画布是空的, 先画点字'); return; }
    if (typeof tcbApp === 'undefined' || !tcbApp || !tcbApp.callFunction) {
      alert('云同步还没就绪 — 无法识别为文字。\n\n不想识别也没关系: 直接按"插入笔记"就会把画布作为图片附到笔记里。');
      return;
    }
    _canvasState.ocrPending = true;
    _canvasRefreshToolbar();
    const origIdx = _canvasState.activePageIdx;
    const allTexts = [];      // 每页识别文字 (顺序)
    let fatalErr = null;       // 致命错误 (函数未部署 / 全部失败) → 中止
    try {
      for (let n = 0; n < nonEmpty.length; n++) {
        const i = nonEmpty[n];
        // 切到该页 (跟 _canvasFinish 一样, 等一帧让 redraw 完成)
        if (i !== _canvasState.activePageIdx) {
          _canvasBindPage(i);
          _canvasRedraw();
          await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
        }
        // 截当前页 → base64
        const b64 = _canvasExportCroppedBase64();
        if (!b64) { allTexts.push(''); continue; }
        if (nonEmpty.length > 1) showToast(`识别 ${n + 1}/${nonEmpty.length} 页…`);
        else showToast('识别中…');
        let res;
        try {
          res = await tcbApp.callFunction({ name: 'ocrHandwriting', data: { imageBase64: b64 } });
        } catch (err) {
          const msg = (err && err.message) || String(err);
          if (/FUNCTION_?S?_?NOT_?FOUND|FunctionName parameter|not found|没找到|函数不存在|function .{0,30}not exist/i.test(msg)) {
            fatalErr = 'not-deployed';
            break;
          }
          throw err;
        }
        const r = res && res.result;
        if (!r || r.code !== 0) {
          const msg = (r && r.msg) || '识别失败';
          if (/FUNCTION_?S?_?NOT_?FOUND|FunctionName parameter|not found|没找到|函数不存在|function .{0,30}not exist/i.test(msg)) {
            fatalErr = 'not-deployed';
            break;
          }
          // 单页失败不中止, 记错累计
          console.warn('[canvas-ocr] page', i, 'failed:', msg);
          allTexts.push('');
          continue;
        }
        allTexts.push((r.text || '').trim());
      }
      // 致命错误退出
      if (fatalErr === 'not-deployed') {
        if (origIdx !== _canvasState.activePageIdx) { _canvasBindPage(origIdx); _canvasRedraw(); }
        alert('"识别"需要 OCR 云函数, 但还没部署。\n\n不影响使用 — 直接按右上"插入笔记"就会把画布作为图片附到笔记里发布。\n\n要部署 OCR (可选): 见 cloudfunctions/ocrHandwriting/README.md');
        return;
      }
      // 拼接所有页文字 (各页之间 \n\n 分隔, 表示分页; 空页跳过)
      const combinedText = allTexts.filter(t => t).join('\n\n').trim();
      // 把识别结果追加到摘要编辑页 draft / editingMd
      if (combinedText && _summaryEditorPage.open) {
        if (_summaryEditorPage.mode === 'edit') {
          _summaryEditorPage.editingMd = ((_summaryEditorPage.editingMd || '').trimEnd() + '\n' + combinedText).trim();
        } else {
          summaryState.draftNote = ((summaryState.draftNote || '').trimEnd() + '\n' + combinedText).trim();
        }
      }
      // 同时把所有非空页上传 PNG 进 pendingImages (跟 _canvasFinish 同款)
      let uploadedCount = 0;
      for (const i of nonEmpty) {
        if (i !== _canvasState.activePageIdx) {
          _canvasBindPage(i);
          _canvasRedraw();
          await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
        }
        const ok = await _canvasUploadPngToPending();
        if (ok) uploadedCount++;
      }
      // 反馈 — 综合识别 + 上传结果
      const pageNoun = nonEmpty.length > 1 ? `${nonEmpty.length} 页` : '';
      if (combinedText && uploadedCount === nonEmpty.length) {
        showToast(`${pageNoun}识别 ${combinedText.length} 字 + ${uploadedCount} 张图`);
      } else if (combinedText) {
        showToast(`${pageNoun}识别 ${combinedText.length} 字 (部分图上传失败)`);
      } else if (uploadedCount) {
        alert(`${pageNoun}没识别到文字, 但 ${uploadedCount} 张图已插入笔记。`);
      } else {
        alert('没识别到文字, 图也上传失败。');
        return;
      }
      // 内容已发布到 summary, 清掉草稿
      _canvasClearDraft();
      // 关画布回编辑页
      closeCanvasPage();
      if (_summaryEditorPage.open) _renderSummaryEditorPage();
    } catch (err) {
      console.warn('[canvas-ocr]', err);
      if (origIdx !== _canvasState.activePageIdx) { _canvasBindPage(origIdx); _canvasRedraw(); }
      const msg = (err && err.message) || String(err);
      alert('OCR 出错:\n' + msg + '\n\n不识别也行: 直接按"插入笔记"把画布作为图片。');
    } finally {
      _canvasState.ocrPending = false;
      _canvasRefreshToolbar();
    }
  },
  'summary-editor-page-close': () => {
    // 返回前先把编辑器最新值同步到 state (防 RAF 还没跑就退出)
    const ed = document.querySelector('#sum-editor-page-body .sum-input.sep-editor');
    if (ed) _syncEditorToState(ed);
    closeSummaryEditorPage();
  },
  // 发布 — 新建模式: 复用现有 summary-submit (它会读 .sum-input + #sum-main-input-title)
  'summary-editor-page-publish': () => {
    // 先 sync 一次保最新
    const ed = document.querySelector('#sum-editor-page-body .sum-input.sep-editor');
    if (ed) _syncEditorToState(ed);
    const before = (state.summaries || []).length;
    if (_summaryActions['summary-submit']) _summaryActions['summary-submit']();
    // 发成功 (summaries +1 或被 toast'空') → 关页面
    // 简单粗暴:summaries 数量比 before 多就视为成功
    const after = (state.summaries || []).length;
    if (after > before) closeSummaryEditorPage();
  },
  // 保存 — 编辑模式: 直接改原 summary
  'summary-editor-page-save': () => {
    const id = _summaryEditorPage.noteId;
    const s = (state.summaries || []).find(x => x.id === id);
    if (!s) { closeSummaryEditorPage(); return; }
    const ed = document.querySelector('#sum-editor-page-body .sum-input.sep-editor');
    if (ed) _syncEditorToState(ed);
    const nextNote = _summaryEditorPage.editingMd || (s.note || '');
    const nextTitle = _summaryEditorPage.editingTitle || '';
    let nextCreatedAt = s.createdAt;
    const dateInp = document.getElementById('sum-editor-page-date');
    if (dateInp && dateInp.value) {
      const ts = Date.parse(dateInp.value);
      if (Number.isFinite(ts)) nextCreatedAt = ts;
    } else if (Number.isFinite(_summaryEditorPage.editingCreatedAt)) {
      nextCreatedAt = _summaryEditorPage.editingCreatedAt;
    }
    s.note = nextNote;
    s.title = nextTitle;
    s.createdAt = nextCreatedAt;
    s.updatedAt = Date.now();
    // 重新解析 tags + 概念
    s.tags = _summaryParseTagsFromText(nextNote);
    for (const tg of s.tags) _summaryEnsureTag(tg);
    const wikiLinks = _extractWikilinks(nextNote);
    for (const wn of wikiLinks) _ensureConcept(wn);
    pushState();
    // 同 summary-submit: 立即 flush, 别等 1s 防抖 — iPad 用户保存完锁屏就可能丢
    try { flushPendingPush(); } catch (_) {}
    try { _saveSummariesBackupLS(); } catch (_) {}   // 写一份 LS 备份, 防云端被覆盖
    closeSummaryEditorPage();
    renderAll();
    if (typeof showToast === 'function') showToast('已保存');
  },
  'summary-search-input': (el, e) => {
    summaryState.searchQuery = el.value || '';
    // IME 拼音组词期间 input 事件每段都会 fire,跳过不触发重渲(等 compositionend 后正常 input 才走)
    if (e && e.isComposing) return;
    // 250ms 防抖 — 停止打字后才重渲整个 list,避免每键一次几百条 DOM 重建
    if (_summaryActions._searchDebounce) clearTimeout(_summaryActions._searchDebounce);
    _summaryActions._searchDebounce = setTimeout(() => {
      const listEl = document.querySelector('.sum-list');
      if (listEl) {
        listEl.innerHTML = _renderSummaryList();
        if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(listEl);
      }
    }, 250);
  },
  // 高级筛选入口 — 打开 sheet
  'summary-open-filter': () => {
    openSummaryFilterSheet();
  },
  // 时间范围模式切换 (all/this-week/this-month/custom)
  'summary-filter-time-mode': (el) => {
    const m = el && el.dataset && el.dataset.mode;
    if (!m) return;
    if (!summaryState.searchTime) summaryState.searchTime = { mode: 'all', start: null, end: null };
    summaryState.searchTime.mode = m;
    // 切到自定义时若没有起止默认取今天 → 今天
    if (m === 'custom') {
      const todayMs = (() => { const d = new Date(); d.setHours(0,0,0,0); return d.getTime(); })();
      if (!Number.isFinite(summaryState.searchTime.start)) summaryState.searchTime.start = todayMs;
      if (!Number.isFinite(summaryState.searchTime.end))   summaryState.searchTime.end   = todayMs;
    }
    if (summaryState._filterSheetRerender) summaryState._filterSheetRerender();
  },
  // 自定义起止日期变更
  'summary-filter-time-custom': (el) => {
    const field = el && el.dataset && el.dataset.field;
    if (!field) return;
    if (!summaryState.searchTime) summaryState.searchTime = { mode: 'custom', start: null, end: null };
    summaryState.searchTime.mode = 'custom';
    summaryState.searchTime[field] = _dateInputValToMs(el.value);
    // 不重渲整个 sheet — 不然会让用户失去 input 焦点;直接保留状态等"完成"再 apply
  },
  // 标签模式切换 (all/none/include/exclude)
  'summary-filter-tag-mode': (el) => {
    const m = el && el.dataset && el.dataset.mode;
    if (!m) return;
    if (!summaryState.searchTags) summaryState.searchTags = { mode: 'all', list: [] };
    summaryState.searchTags.mode = m;
    // all/none 不需要 list;include/exclude 保留已有 list
    if (m === 'all' || m === 'none') summaryState.searchTags.list = [];
    if (summaryState._filterSheetRerender) summaryState._filterSheetRerender();
  },
  // 多选 tag chip 切换
  'summary-filter-tag-toggle': (el) => {
    const tg = el && el.dataset && el.dataset.tag;
    if (!tg) return;
    if (!summaryState.searchTags) summaryState.searchTags = { mode: 'include', list: [] };
    if (!Array.isArray(summaryState.searchTags.list)) summaryState.searchTags.list = [];
    const i = summaryState.searchTags.list.indexOf(tg);
    if (i >= 0) summaryState.searchTags.list.splice(i, 1);
    else summaryState.searchTags.list.push(tg);
    if (summaryState._filterSheetRerender) summaryState._filterSheetRerender();
  },
  // 清除全部筛选 (含 sheet 关闭)
  'summary-filter-clear': () => {
    summaryState.searchTime = { mode: 'all', start: null, end: null };
    summaryState.searchTags = { mode: 'all', list: [] };
    summaryState.searchFav = false;
    closeSheet();
    renderAll();
  },
  // 收藏筛选 chips(全部 / 只看收藏)
  'summary-filter-fav-mode': (el) => {
    summaryState.searchFav = (el && el.dataset && el.dataset.mode) === 'fav';
    if (summaryState._filterSheetRerender) summaryState._filterSheetRerender();
  },
  // 完成 — 应用筛选并关闭 sheet
  'summary-filter-done': () => {
    closeSheet();
    renderAll();
  },
  // 切换排序方式
  'summary-set-sort': (el) => {
    const m = el && el.dataset && el.dataset.mode;
    if (m !== 'created' && m !== 'updated') return;
    summaryState.sortMode = m;
    try { localStorage.setItem('psfocus_sumSortMode', m); } catch (_) {}
    if (summaryState._filterSheetRerender) summaryState._filterSheetRerender();
    // list 也要重渲, 因为排序变了 — 但 sheet 关之后才重渲, 避免 sheet 内 active 状态闪
    const listEl = document.querySelector('.sum-list');
    if (listEl) {
      listEl.innerHTML = _renderSummaryList();
      if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(listEl);
    }
  },
  'summary-toggle-day': (el) => {
    const k = el.dataset.dayKey;
    if (!k) return;
    if (summaryState.collapsedDays.has(k)) summaryState.collapsedDays.delete(k);
    else summaryState.collapsedDays.add(k);
    try { localStorage.setItem('psfocus_collapsedDays', JSON.stringify(Array.from(summaryState.collapsedDays))); } catch (_) {}
    renderAll();
  },
  // 分页:加载更多天
  'summary-load-more': () => {
    summaryState.visibleDaysCount = (summaryState.visibleDaysCount || 7) + 14;
    // 只重渲列表,不全 renderAll
    const listEl = document.querySelector('.sum-list');
    if (listEl) {
      listEl.innerHTML = _renderSummaryList();
      if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(listEl);
    }
  },
  // 展开单天的余下条目(原本只渲染最近 40 条)
  'summary-expand-day': (el) => {
    const k = el && el.dataset && el.dataset.dayKey;
    if (!k) return;
    if (!summaryState.expandedDays) summaryState.expandedDays = new Set();
    summaryState.expandedDays.add(k);
    const listEl = document.querySelector('.sum-list');
    if (listEl) {
      listEl.innerHTML = _renderSummaryList();
      if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(listEl);
    }
  },
  // 占位 action — 用于在外层 toggle 区域内放"非 toggle"子区, 阻止 dispatcher 派发到外层
  // (示例: "今日" pill 在"待录入"行内, 点 pill 不能触发 toggle)
  'summary-noop': () => {},
  // 草稿日期选择 sheet (Kayu 2026-05-29) — 替代内嵌 input[type=date] (iOS 渲染问题)
  // iPad 上 picker 弹出会缩 viewport, 多种事件叠加; 让 input change 立即应用 + 关 sheet,
  // 不靠"确认"按钮 (跟 iOS native picker 行为对齐), 避免 sheet 因 viewport 变化提前消失
  'summary-pick-draft-date': () => {
    const cur = summaryState.draftCreatedAt || Date.now();
    const curInputVal = _msToDateInputVal(cur);
    const todayMs = (() => { const d = new Date(); d.setHours(0,0,0,0); return d.getTime(); })();
    const yMs = todayMs - 86400000;
    const tMs = todayMs + 86400000;
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content sum-date-sheet">
        <div class="sum-date-sheet-title">这条笔记的日期</div>
        <div class="sum-date-sheet-current" id="sum-date-current-label">当前: ${esc(_draftDateLabel())}</div>
        <div class="sum-date-sheet-quick">
          <button class="sum-date-quick-btn" data-action="summary-draft-date-pick-quick" data-ms="${yMs}">昨日</button>
          <button class="sum-date-quick-btn" data-action="summary-draft-date-pick-quick" data-ms="${todayMs}">今日</button>
          <button class="sum-date-quick-btn" data-action="summary-draft-date-pick-quick" data-ms="${tMs}">明日</button>
        </div>
        <div class="sum-date-sheet-input-row">
          <span>自定义</span>
          <input type="date" id="sum-date-sheet-input" class="sum-date-sheet-input" value="${esc(curInputVal)}">
        </div>
        <div class="sum-date-sheet-actions">
          <button class="modal-btn" data-action="summary-draft-date-cancel">取消</button>
          <button class="modal-btn modal-btn-primary" data-action="summary-draft-date-done">完成</button>
        </div>
      </div>
    `, {
      noSwipeClose: true,   // iPad picker 弹起时手指容易碰 sheet 顶部, 关掉滑动关
      noMaskClose: true,    // iPad date picker 点日期触发 mask 误关
      onMount: (body) => {
        // input change → 只更新草稿日期 (不关 sheet, 让用户能反复调)
        // 关 sheet 改成用户主动点"完成"按钮 (iPad 上 native picker 是日历样式, 点日期立刻 fire change,
        // 如果 change 关 sheet 用户看一眼就消失了; 必须用户明确点"完成")
        const inp = body.querySelector('#sum-date-sheet-input');
        const curLbl = body.querySelector('#sum-date-current-label');
        if (inp) {
          // 记下打开时的原 draft, 取消时回滚
          if (typeof summaryState._draftDateBackup === 'undefined') {
            summaryState._draftDateBackup = summaryState.draftCreatedAt;
          }
          inp.addEventListener('change', () => {
            const ts = _dateInputValToMs(inp.value);
            if (Number.isFinite(ts)) {
              summaryState.draftCreatedAt = ts;
              if (curLbl) curLbl.textContent = '当前: ' + _draftDateLabel();
              // 不关 sheet, 不重渲编辑页 (等"完成"再渲)
            }
          });
        }
      },
    });
  },
  // 选了快捷按钮 (昨/今/明) → 立即 apply, 关 sheet (快捷按钮就是一键设置, 不需要再点完成)
  'summary-draft-date-pick-quick': (el) => {
    const ms = parseInt(el && el.dataset && el.dataset.ms, 10);
    if (!Number.isFinite(ms)) return;
    summaryState.draftCreatedAt = ms;
    _summaryEnsureDayHasTemplates(_summaryDayKey(ms));
    delete summaryState._draftDateBackup;
    closeSheet();
    if (_summaryEditorPage.open) _renderSummaryEditorPage();
  },
  // 完成 — 把 draftCreatedAt 落实, 关 sheet
  'summary-draft-date-done': () => {
    const ts = summaryState.draftCreatedAt;
    if (Number.isFinite(ts)) _summaryEnsureDayHasTemplates(_summaryDayKey(ts));
    delete summaryState._draftDateBackup;
    closeSheet();
    if (_summaryEditorPage.open) _renderSummaryEditorPage();
  },
  // 取消 — 回滚到打开 sheet 之前的草稿日期, 关 sheet
  'summary-draft-date-cancel': () => {
    if (typeof summaryState._draftDateBackup !== 'undefined') {
      summaryState.draftCreatedAt = summaryState._draftDateBackup;
      delete summaryState._draftDateBackup;
    }
    closeSheet();
  },
  // "今日 · 待录入" 折叠/展开 — 记到 localStorage
  'summary-toggle-input-mods': () => {
    summaryState.inputModsCollapsed = !summaryState.inputModsCollapsed;
    try { localStorage.setItem('psfocus_inputModsCollapsed', summaryState.inputModsCollapsed ? '1' : '0'); } catch (_) {}
    // 直接改 DOM(输入框在浮动 sheet 里,renderAll 不会重渲它)— 同时保住 textarea 焦点/内容
    const wrap = document.querySelector('.sum-input-day-mods');
    if (wrap) {
      wrap.classList.toggle('collapsed', summaryState.inputModsCollapsed);
      const chev = wrap.querySelector('.sum-input-day-mods-chev');
      if (chev) chev.textContent = summaryState.inputModsCollapsed ? '▶' : '▼';
    }
  },
  'summary-input-autosize': (el, e) => {
    // contenteditable WYSIWYG — input / compositionend event 时 HTML → md 同步回 draftNote / 编辑 modal value。
    // 组词期间跳过, 等 compositionend 触发再处理 (防 IME 拼音被打断)
    // 例外: compositionend 类型本身就是 IME 完成, 不能跳过
    const isCompEnd = e && e.type === 'compositionend';
    if (e && e.isComposing && !isCompEnd) return;
    // 标签联想要跟手(轻量,读 DOM 选区)→ rAF 每帧
    if (el._tagRAF) cancelAnimationFrame(el._tagRAF);
    el._tagRAF = requestAnimationFrame(() => { el._tagRAF = null; _tagSuggestUpdate(el); });
    // HTML→md 同步对长文是 O(n) 全量序列化,每帧跑会越打越卡 → 防抖 250ms。
    // 安全:submit 直接读实时 editor(_editHtmlToMd),不依赖 draftNote 即时;blur / compositionend 另有即时 flush。
    if (el._syncTimer) { clearTimeout(el._syncTimer); el._syncTimer = null; }
    if (isCompEnd) {
      _syncEditorToState(el);                 // 组词完成 → 立即同步,别等防抖
    } else {
      el._syncTimer = setTimeout(() => { el._syncTimer = null; _syncEditorToState(el); }, 250);
    }
  },
  'summary-tb-tag': () => {
    const ed = _summaryInputTa();
    if (!ed) return;
    ed.focus();
    // 当前光标前是字才补空格,行首/已经有空格就不加(避免行首出现 " #")
    let sep = '';
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const r = sel.getRangeAt(0).cloneRange();
        r.setStart(ed, 0);
        const txt = r.toString();
        if (txt && !/\s$/.test(txt)) sep = ' ';
      }
    } catch (_) {}
    _insertTextAtCaret(sep + '#');
    _syncEditorToState(ed);
  },
  'summary-tb-format': (el) => {
    const fmt = el.dataset.fmt;
    const ed = _summaryInputTa();
    if (!ed) return;
    ed.focus();
    // execCommand 已 deprecated 但浏览器都还支持, contenteditable WYSIWYG 标准做法
    try {
      if (fmt === 'bold')         document.execCommand('bold');
      else if (fmt === 'italic')  document.execCommand('italic');
      else if (fmt === 'head')    document.execCommand('formatBlock', false, 'H3');
      else if (fmt === 'ul')      document.execCommand('insertUnorderedList');
      else if (fmt === 'ol')      document.execCommand('insertOrderedList');
      else if (fmt === 'quote')   document.execCommand('formatBlock', false, 'BLOCKQUOTE');
      else if (fmt === 'mention') _insertTextAtCaret('@');
    } catch (_) {}
    _syncEditorToState(ed);
  },
  'summary-upload-image': async (el) => {
    const files = Array.from(el.files || []);
    if (!files.length) return;
    showToast(`上传 ${files.length} 张图…`);
    let okCount = 0;
    for (const f of files) {
      try {
        const cloudPath = `psfocus-summary-images/${uid}/${Date.now()}-${(f.name||'img').replace(/[^a-zA-Z0-9._-]/g,'_')}`;
        const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
        const fileID = res && res.fileID;
        if (fileID) {
          summaryState.pendingImages.push({
            id: 'img-' + Math.random().toString(36).slice(2, 10),
            cloudFileID: fileID, name: f.name, uploadedAt: Date.now(),
          });
          okCount++;
        }
      } catch (err) { console.warn('[sum-upload]', err); }
    }
    // 移动端(尤其 iOS Safari)已知坑:hidden file input 用过一次后,只清 .value 再点常唤不起选图
    // → 第二张/第三张加不了。换成一个全新的 input 节点(保留 multiple/accept/data-action/hidden 属性),
    //   保证后续每次点都能正常弹出选择器。
    try {
      if (el.parentNode) {
        const fresh = el.cloneNode(false);
        fresh.value = '';
        el.parentNode.replaceChild(fresh, el);
      } else { el.value = ''; }
    } catch (_) { try { el.value = ''; } catch (__) {} }
    if (okCount) showToast(`已加 ${okCount} 张`);
    _refreshSumPendingImagesInSheet();   // 关键: sheet 里的预览要刷, renderAll 只动主视图
    renderAll();
  },
  'summary-pending-img-del': (el) => {
    const id = el.dataset.imgId;
    summaryState.pendingImages = summaryState.pendingImages.filter(x => x.id !== id);
    _refreshSumPendingImagesInSheet();
    renderAll();
  },
  'summary-rating-pending': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId  = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'rating') return;
    const i = parseInt(el.dataset.i, 10);
    const max = Math.max(1, parseInt(mod.max, 10) || 5);
    const value = Math.max(0, Math.min(max, i));
    const cur = summaryState.pendingModuleValues[modId];
    if (cur === value) delete summaryState.pendingModuleValues[modId];
    else summaryState.pendingModuleValues[modId] = value;
    renderAll();
  },
  'summary-duration-pending': (el) => {
    const modId = el.dataset.modId;
    const v = (el.value || '').trim();
    if (!v) {
      delete summaryState.pendingModuleValues[modId];
      return;
    }
    const ms = _summaryParseDuration(v);
    if (!ms) return;
    summaryState.pendingModuleValues[modId] = ms;
  },
  // 时长 h + m 双字段 — 读同行的 .sum-mod-duration-h / -m,实时算 pending ms
  'summary-duration-pending-hm': (el) => {
    const modId = el.dataset.modId;
    const row = el.closest('.sum-mod-editor');
    if (!row) return;
    const hInp = row.querySelector('.sum-mod-duration-h');
    const mInp = row.querySelector('.sum-mod-duration-m');
    const h = Math.max(0, Math.min(24, parseInt((hInp && hInp.value) || '0', 10) || 0));
    const m = Math.max(0, Math.min(59, parseInt((mInp && mInp.value) || '0', 10) || 0));
    const ms = (h * 3600 + m * 60) * 1000;
    if (ms > 0) summaryState.pendingModuleValues[modId] = ms;
    else delete summaryState.pendingModuleValues[modId];
  },
  'summary-submit': () => {
    const ed = _summaryInputTa();
    // 优先实时 editor → md;兜底 summaryState.draftNote
    let text = '';
    if (ed) {
      try { text = _editHtmlToMd(ed).trim(); } catch (_) {}
    }
    if (!text) text = String(summaryState.draftNote || '').trim();
    const imgs = summaryState.pendingImages.slice();
    const pendingMods = Object.keys(summaryState.pendingModuleValues || {});
    const hasNoteOrImg = !!text || imgs.length > 0;
    if (!hasNoteOrImg && !pendingMods.length) {
      // 给用户反馈 — 之前是静默 return,Kayu 反复点都不响应根本看不出原因
      if (typeof showToast === 'function') showToast('内容是空的,先写点啥');
      // ed 是 _summaryInputTa() 找到的 contenteditable; .value 不存在, 改读 textContent
      psLog('WARN', 'summary-submit: empty (ed.textContent=' + (ed ? JSON.stringify((ed.textContent||'').slice(0,50)) : 'no-ed')
        + ' draftNote=' + JSON.stringify((summaryState.draftNote||'').slice(0,50)) + ')');
      return;
    }
    const now = Date.now();
    if (pendingMods.length) {
      const todayKey = _todayKey();
      const arr = (state.summaryDayModules && state.summaryDayModules[todayKey]) || [];
      for (const modId of pendingMods) {
        const mod = arr.find(x => x.id === modId);
        if (!mod) continue;
        const v = summaryState.pendingModuleValues[modId];
        if (v == null) continue;
        if (!Array.isArray(mod.entries)) mod.entries = [];
        if (mod.kind === 'rating') {
          mod.entries.push({ id: 'e-' + Math.random().toString(36).slice(2, 8), value: parseInt(v, 10), at: now });
        } else if (mod.kind === 'duration') {
          mod.entries.push({ id: 'e-' + Math.random().toString(36).slice(2, 8), valueMs: parseInt(v, 10), at: now });
        }
      }
    }
    // 读概要 (title) — 优先 sheet 里的输入,兜底 draftTitle
    let title = '';
    const titleEl = document.querySelector('#sheet-body #sum-main-input-title')
      || document.getElementById('sum-main-input-title');
    if (titleEl) title = String(titleEl.value || '').trim();
    if (!title) title = String(summaryState.draftTitle || '').trim();
    if (hasNoteOrImg) {
      const tags = _summaryParseTagsFromText(text);
      for (const tg of tags) _summaryEnsureTag(tg);
      // [[xxx]] 概念自动建库
      const wikiLinks = _extractWikilinks(text);
      for (const wn of wikiLinks) _ensureConcept(wn);
      if (!Array.isArray(state.summaries)) state.summaries = [];
      // 用户改了草稿日期 (点了"今日" pill 选别的日子) → 用 draftCreatedAt 当 createdAt
      // 但保留改后的时分秒 (用 now 的 hh:mm:ss + draftCreatedAt 的 y-m-d), 这样发布顺序还是按真实时间
      let createdAt = now;
      if (Number.isFinite(summaryState.draftCreatedAt)) {
        const drafted = new Date(summaryState.draftCreatedAt);
        const nowD = new Date(now);
        createdAt = new Date(
          drafted.getFullYear(), drafted.getMonth(), drafted.getDate(),
          nowD.getHours(), nowD.getMinutes(), nowD.getSeconds(), nowD.getMilliseconds()
        ).getTime();
      }
      state.summaries.push({
        id: 'sum-' + Math.random().toString(36).slice(2, 10),
        createdAt, updatedAt: now,
        note: text, title, tags, images: imgs,
      });
    }
    summaryState.pendingImages = [];
    summaryState.pendingModuleValues = {};
    summaryState.draftNote = '';
    summaryState.draftTitle = '';
    summaryState.draftCreatedAt = null;   // 草稿日期一并清
    if (ed) ed.innerHTML = '<div><br></div>';
    if (titleEl) titleEl.value = '';
    pushState();
    // 关键: 发布是关键操作, 别等 1s 防抖 — iPad 用户点完锁屏 / 切 app, 1s 内 JS 被挂起,
    // 防抖 timer 不一定能跑到, push 就丢了, 用户看到笔记发出去过一会儿"消失"
    // flushPendingPush 立即清掉防抖直接发, 保证笔记真的上云
    try { flushPendingPush(); } catch (_) {}
    // 立即落一份 LS 备份: 即便云端 push 因竞态被另一台设备 stale state 覆盖,
    // 下次冷启 bindCloud 会从 LS 备份恢复并重推
    try { _saveSummariesBackupLS(); } catch (_) {}
    if (typeof closeSheet === 'function') closeSheet();   // 收起浮动输入面板
    renderAll();
  },
  // 摘要快照 → 跳转到来源项目详情 (切 tasks tab + 选中该项目)
  'summary-goto-source-project': (el, e) => {
    if (e) e.stopPropagation();
    const id = el.dataset.projectId;
    if (!id) return;
    const p = (state.projects || []).find(x => x.id === id);
    if (!p) { showToast('该项目已被删除'); return; }
    ui.tab = 'tasks';
    ui.selectedKind = 'project';
    ui.selectedId = id;
    saveUI();
    renderAll();
  },
  // 笔记右上 ⋯ → 弹一个小 sheet:编辑 / 设为模板 / 复制为引用源 / 删除
  'summary-item-more': (el) => {
    const id = el.dataset.id;
    const s = (state.summaries || []).find(x => x.id === id);
    if (!s) return;
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <button class="sheet-item" data-action="summary-item-edit" data-id="${esc(id)}">
          <span class="ico-pencil sheet-item-icon"></span><span>编辑</span>
        </button>
        <button class="sheet-item" data-action="summary-item-toggle-fav" data-id="${esc(id)}">
          <span class="ico-star sheet-item-icon ${s.fav ? 'sum-menu-star-on' : ''}"></span><span>${s.fav ? '取消收藏' : '收藏'}</span>
        </button>
        <button class="sheet-item" data-action="summary-item-set-template" data-id="${esc(id)}">
          <span class="ico-template sheet-item-icon"></span><span>设为模板</span>
        </button>
        <button class="sheet-item" data-action="summary-item-copy-as-quote" data-id="${esc(id)}">
          <span style="display:inline-block;width:18px;text-align:center;color:var(--accent);font-weight:600;">"</span><span>复制为引用源</span>
        </button>
        <button class="sheet-item sheet-item-danger" data-action="summary-item-delete" data-id="${esc(id)}">
          <span class="ico-trash sheet-item-icon"></span><span>删除</span>
        </button>
      </div>
    `);
  },
  'summary-item-set-template': (el) => {
    const id = el.dataset.id;
    closeSheet();
    openSaveSummaryAsTemplateSheet(id);
  },
  // 收藏 / 取消收藏 — s.fav 布尔;不 bump updatedAt(收藏不算编辑,别影响「编辑时间」排序)
  'summary-item-toggle-fav': (el) => {
    const s = (state.summaries || []).find(x => x.id === el.dataset.id);
    closeSheet();
    if (!s) return;
    if (s.fav) delete s.fav; else s.fav = true;
    pushState();
    renderAll();
    showToast(s.fav ? '已收藏' : '已取消收藏');
  },
  // 把这条笔记内容暂存到 pendingQuoteSource — 顶部浮动 chip 立刻出现, 点 chip 一键粘贴
  'summary-item-copy-as-quote': (el) => {
    const id = el.dataset.id;
    const s = (state.summaries || []).find(x => x.id === id);
    closeSheet();
    if (!s) return;
    _setPendingQuoteSource({ id: s.id, text: (s.note || '').trim() });
    showToast('已复制 — 顶部出现引用 chip, 进任意笔记编辑器点"粘贴"即可');
  },
  // 浮动 chip 上的"粘贴"按钮 — 直接操作 md (state) 层, 不依赖 DOM selection
  // 关键修复: 之前用 _insertTextAtCaret 依赖 window.getSelection, 但点 chip 时焦点不在编辑器
  // selection 落在 body 上, 文本插不进去 → "空白提示框" 现象 (Kayu 2026-06-06 报)
  // 名字必须 summary- 开头 — 全局 dispatcher 只放行 summary-/concept-/canvas-, 不然 click 派发不到!
  'summary-quote-chip-paste': () => {
    const q = summaryState && summaryState.pendingQuoteSource;
    if (!q || !q.id) { showToast('剪贴板里没有引用源'); return; }
    const ed = _summaryInputTa();
    if (ed) {
      _pasteQuoteIntoEditor(ed, q);
      return;
    }
    // 没编辑器: 先打开主输入 sheet, 等 DOM 渲染好再粘
    if (typeof openSummaryInputSheet === 'function') openSummaryInputSheet();
    setTimeout(() => {
      const e2 = _summaryInputTa();
      if (e2) _pasteQuoteIntoEditor(e2, q);
      else showToast('打不开编辑器, 请先点 + 新建');
    }, 120);
  },
  // 浮动 chip 上的 × 清掉
  'summary-quote-chip-clear': () => {
    _setPendingQuoteSource(null);
    showToast('已清掉引用源');
  },
  // 点 [[sum-xxx]] 引用 chip → 弹 sheet 显示源笔记 (跟反链同款列表), 点行跳转
  // 之前 chip 内嵌源标题导致 HTML attr 被污染 (#tag 内嵌后正则误抓),
  // 改成纯 "↩ 引自" chip + 点开弹层, 列出源的预览, 一致体验
  'summary-show-quote-source': (el) => {
    const id = el && el.dataset && el.dataset.id;
    if (!id) return;
    const src = (state.summaries || []).find(s => s.id === id);
    if (!src) { showToast('源笔记已删除'); return; }
    const snippet = (src.title || '').trim()
                 || (src.note || '').replace(/\s+/g, ' ').slice(0, 60) || '笔记';
    const tStr = new Date(src.createdAt).toLocaleString('zh-CN');
    const itemStyle = 'display:flex;align-items:flex-start;gap:10px;padding:12px 14px;text-align:left;width:100%;border:0;background:transparent;border-radius:6px;';
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">引用源</div>
        <div style="display:flex;flex-direction:column;gap:2px;">
          <button class="sheet-item" data-quote-src-id="${esc(id)}" style="${itemStyle}">
            <span style="font-size:14px;width:16px;text-align:center;color:var(--accent);font-weight:600;flex-shrink:0;line-height:1.4;">↩</span>
            <span style="flex:1;min-width:0;">
              <span style="display:block;font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(snippet)}</span>
              <span style="display:block;font-size:11px;color:var(--text-dim);margin-top:2px;">${esc(tStr)}</span>
            </span>
          </button>
        </div>
      </div>
    `, (body) => {
      body.querySelectorAll('[data-quote-src-id]').forEach(btn => {
        btn.addEventListener('click', () => {
          const targetId = btn.dataset.quoteSrcId;
          closeSheet();
          requestAnimationFrame(() => {
            const target = document.querySelector('[data-summary-id="' + targetId + '"]');
            if (target) {
              target.scrollIntoView({ behavior: 'smooth', block: 'center' });
              target.classList.add('sum-item-flash');
              setTimeout(() => target.classList.remove('sum-item-flash'), 1500);
            } else {
              showToast('源笔记不在当前筛选范围 — 可能被过滤了');
            }
          });
        });
      });
    });
  },
  // 反链 badge — 弹 sheet 列出引用了这条的所有笔记, 点跳转
  'summary-show-backlinks': (el) => {
    const id = el.dataset.id;
    const backlinks = _summaryBacklinksMap().get(id) || [];
    if (!backlinks.length) { showToast('没有引用'); return; }
    const itemStyle = 'display:flex;align-items:flex-start;gap:10px;padding:12px 14px;text-align:left;width:100%;border:0;background:transparent;border-radius:6px;';
    const rows = backlinks.map(b => {
      const src = (state.summaries || []).find(x => x.id === b.id);
      const tStr = src ? new Date(src.createdAt).toLocaleString('zh-CN') : '';
      return `<button class="sheet-item" data-bl-id="${esc(b.id)}" style="${itemStyle}">
        <span style="font-size:14px;width:16px;text-align:center;color:var(--accent);font-weight:600;flex-shrink:0;line-height:1.4;">↩</span>
        <span style="flex:1;min-width:0;">
          <span style="display:block;font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(b.snippet)}</span>
          <span style="display:block;font-size:11px;color:var(--text-dim);margin-top:2px;">${esc(tStr)}</span>
        </span>
      </button>`;
    }).join('');
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">被这 ${backlinks.length} 条笔记引用</div>
        <div style="display:flex;flex-direction:column;gap:2px;">${rows}</div>
      </div>
    `, (body) => {
      body.querySelectorAll('[data-bl-id]').forEach(btn => {
        btn.addEventListener('click', () => {
          const targetId = btn.dataset.blId;
          closeSheet();
          requestAnimationFrame(() => {
            const target = document.querySelector('[data-summary-id="' + targetId + '"]');
            if (target) {
              target.scrollIntoView({ behavior: 'smooth', block: 'center' });
              target.classList.add('sum-item-flash');
              setTimeout(() => target.classList.remove('sum-item-flash'), 1500);
            } else {
              showToast('源笔记不在当前列表 — 可能被筛选掉了');
            }
          });
        });
      });
    });
  },
  // 点注释 chip → 显示 / 编辑注释正文
  'summary-show-annotation': (el) => {
    const ann = (el && el.dataset && el.dataset.annot) || '';
    if (!ann) return;
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">注释</div>
        <div class="sum-md-annot-popup-text" style="padding:10px 12px;background:var(--bg-section);border-radius:8px;font-size:14px;line-height:1.55;white-space:pre-wrap;">${_renderSummaryNoteHtml(ann)}</div>
        <div class="settings-hint" style="padding:8px 0 0;">在编辑器里改这条笔记可以改注释 — 注释 chip 整块删 / 重写</div>
      </div>
    `);
  },
  // 点跨笔记引用源链接 → 切换到那条笔记 (用 lightbox 之类的, 简化: 跳到那条所在的 day 段, scrollIntoView)
  'summary-goto-source': (el) => {
    const id = el && el.dataset && el.dataset.id;
    if (!id) return;
    closeSheet();
    closePopover && closePopover();
    // 滚到目标摘要 item — 它们用 data-summary-id 标记
    requestAnimationFrame(() => {
      const target = document.querySelector('[data-summary-id="' + id + '"]');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('sum-item-flash');
        setTimeout(() => target.classList.remove('sum-item-flash'), 1500);
      } else {
        showToast('源笔记不在当前列表 — 可能被筛选掉了');
      }
    });
  },
  'summary-item-delete': (el) => {
    const id = el.dataset.id;
    closeSheet();
    if (!confirm('删除这条摘要笔记?')) return;
    state.summaries = (state.summaries || []).filter(s => s.id !== id);
    pushState();
    renderAll();
  },
  // 打开编辑笔记 — 全屏页 (Kayu 2026-05-29 反馈)
  'summary-item-edit': (el) => {
    const id = el.dataset.id;
    closeSheet();
    openSummaryEditorPage({ mode: 'edit', id });
  },
  // 保存编辑后的笔记 — note + createdAt + 重新解析 tags
  'summary-edit-note-save': (el) => {
    const id = el.dataset.id;
    const s = (state.summaries || []).find(x => x.id === id);
    if (!s) { closeSheet(); return; }
    const ed = document.getElementById('sum-edit-note-text');
    const dateInp = document.getElementById('sum-edit-note-date');
    // contenteditable → md;兜底 _editingNoteMd
    let nextNote;
    if (ed) {
      try { nextNote = _editHtmlToMd(ed); } catch (_) { nextNote = summaryState._editingNoteMd || (s.note || ''); }
    } else {
      nextNote = summaryState._editingNoteMd || (s.note || '');
    }
    let nextCreatedAt = s.createdAt;
    if (dateInp && dateInp.value) {
      const parsed = new Date(dateInp.value).getTime();
      if (Number.isFinite(parsed)) nextCreatedAt = parsed;
    }
    // 概要 (title) — 概念页上显示
    const titleInp = document.getElementById('sum-edit-note-title');
    const nextTitle = titleInp ? String(titleInp.value || '').trim() : (s.title || '');
    const dateChanged = nextCreatedAt && nextCreatedAt !== s.createdAt;
    const noteChanged = nextNote !== (s.note || '');
    const titleChanged = nextTitle !== (s.title || '');
    if (!dateChanged && !noteChanged && !titleChanged) { closeSheet(); return; }
    if (titleChanged) { s.title = nextTitle; s.updatedAt = Date.now(); }
    if (noteChanged) {
      s.note = nextNote;
      // 重新解析 tags
      const newTags = [];
      const tagRe = /#([^\s#,。、,]+)/g;
      let mm;
      while ((mm = tagRe.exec(nextNote)) !== null) {
        const tg = mm[1].trim();
        if (tg && !newTags.includes(tg)) newTags.push(tg);
      }
      s.tags = newTags;
      for (const tg of newTags) _summaryEnsureTag(tg);
      // [[xxx]] 概念自动建库
      const wikiLinks = _extractWikilinks(nextNote);
      for (const wn of wikiLinks) _ensureConcept(wn);
    }
    if (dateChanged) s.createdAt = nextCreatedAt;
    s.updatedAt = Date.now();
    pushState();
    closeSheet();
    renderAll();
  },
  // 模块管理 sheet — 默认 today;day-header 已不再触发,这里就是 input 工具栏的 "管理模块" 按钮
  'summary-open-mod-sheet': (el) => {
    try {
      const k = (el && el.dataset.dayKey) || _todayKey();
      summaryState.modulePopoverForDay = k;
      summaryState.modulePickerOpenInPopover = false;
      _openSummaryModSheet(k);
    } catch (err) {
      console.error('[summary-open-mod-sheet]', err);
      showToast('打开模块管理失败:' + (err && err.message || err));
    }
  },
  'summary-toggle-picker-in-popover': (el) => {
    summaryState.modulePickerOpenInPopover = !summaryState.modulePickerOpenInPopover;
    const k = el.dataset.dayKey || summaryState.modulePopoverForDay;
    if (k) _openSummaryModSheet(k);
  },
  'summary-add-module': (el) => {
    const kind = el.dataset.kind;
    const dayKey = el.dataset.dayKey;
    if (!dayKey) return;
    const m = _newSummaryModule(kind);
    if (!m) return;
    _summaryModulesForDay(dayKey).push(m);
    summaryState.modulePickerOpenInPopover = false;
    pushState();
    // 在 day-edit sheet 里加的话,sheet 继续开着重渲;在小菜单里加的话,关掉 sheet
    if (summaryState._dayEditOpen === dayKey) {
      _openSummaryDayEditSheet(dayKey);
      renderAll();
    } else {
      summaryState.modulePopoverForDay = null;
      closeSheet();
      renderAll();
    }
  },
  'summary-mod-toggle-expand': (el) => {
    const id = el.dataset.modId;
    if (!id) return;
    if (summaryState.expandedModuleCards.has(id)) summaryState.expandedModuleCards.delete(id);
    else summaryState.expandedModuleCards.add(id);
    const k = el.dataset.dayKey;
    if (summaryState._dayEditOpen === k) _openSummaryDayEditSheet(k);
  },
  'summary-mod-del': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    if (!dayKey || !modId) return;
    if (!confirm('删除此模块?当天的录入会一起删除,其它日期的历史保留。')) return;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    state.summaryDayModules[dayKey] = arr.filter(m => m.id !== modId);
    if (summaryState.pendingModuleValues) delete summaryState.pendingModuleValues[modId];
    pushState();
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    renderAll();
  },
  'summary-mod-edit-title': (el, e) => {
    // IME 组词中跳过,避免每段拼音都触发 pushState debounce 起来仍累
    if (e && e.isComposing) return;
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod) return;
    const v = (el.value || '').trim();
    if (v === mod.title) return;
    mod.title = v;
    pushState();
  },
  'summary-mod-edit-max': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'rating') return;
    const v = Math.max(1, Math.min(20, parseInt(el.value, 10) || 5));
    if (v === mod.max) return;
    mod.max = v;
    pushState();
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    renderAll();
  },
  // 一键切 duration source(manual ↔ focus)
  // 打卡(once)— 切换今日 ✓/○
  'summary-mod-checkin-toggle': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const m = arr.find(x => x.id === modId);
    if (!m || m.kind !== 'checkin' || m.taskId) return;
    if (!Array.isArray(m.entries)) m.entries = [];
    const parts = String(dayKey).split('-').map(Number);
    const day0 = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0).getTime();
    const day1 = day0 + 86400000;
    const hadToday = m.entries.some(e => e && e.at >= day0 && e.at < day1);
    if (hadToday) {
      m.entries = m.entries.filter(e => !(e && e.at >= day0 && e.at < day1));
    } else {
      const todayKey = _todayKey();
      const at = (dayKey === todayKey) ? Date.now() : (day0 + 12 * 3600 * 1000);
      m.entries.push({ id: 'e-' + Math.random().toString(36).slice(2, 8), value: 1, at });
    }
    pushState();
    // 详情 sheet 开着就重开刷新,否则关掉
    const md1 = summaryState._modDetailOpen;
    if (md1 && md1.dayKey === dayKey && md1.modId === modId) {
      setTimeout(() => _summaryActions['summary-mod-detail']({ dataset: { dayKey, modId } }), 0);
    } else closeSheet();
    renderAll();
  },
  // 打卡(count)— 累计 +1
  'summary-mod-checkin-add': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const m = arr.find(x => x.id === modId);
    if (!m || m.kind !== 'checkin' || m.taskId) return;
    if (!Array.isArray(m.entries)) m.entries = [];
    const todayKey = _todayKey();
    const parts = String(dayKey).split('-').map(Number);
    const day0 = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0).getTime();
    const at = (dayKey === todayKey) ? Date.now() : (day0 + 12 * 3600 * 1000);
    m.entries.push({ id: 'e-' + Math.random().toString(36).slice(2, 8), value: 1, at });
    pushState();
    const md2 = summaryState._modDetailOpen;
    if (md2 && md2.dayKey === dayKey && md2.modId === modId) {
      setTimeout(() => _summaryActions['summary-mod-detail']({ dataset: { dayKey, modId } }), 0);
    } else closeSheet();
    renderAll();
  },
  // 打卡(count)— 撤销最后 1 次
  'summary-mod-checkin-dec': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const m = arr.find(x => x.id === modId);
    if (!m || m.kind !== 'checkin' || m.taskId) return;
    if (!Array.isArray(m.entries) || !m.entries.length) return;
    const parts = String(dayKey).split('-').map(Number);
    const day0 = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0).getTime();
    const day1 = day0 + 86400000;
    for (let i = m.entries.length - 1; i >= 0; i--) {
      if (m.entries[i].at >= day0 && m.entries[i].at < day1) {
        m.entries.splice(i, 1);
        break;
      }
    }
    pushState();
    const md3 = summaryState._modDetailOpen;
    if (md3 && md3.dayKey === dayKey && md3.modId === modId) {
      setTimeout(() => _summaryActions['summary-mod-detail']({ dataset: { dayKey, modId } }), 0);
    } else closeSheet();
    renderAll();
  },
  'summary-mod-toggle-src': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'duration') return;
    mod.source = (mod.source === 'focus') ? 'manual' : 'focus';
    pushState();
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    renderAll();
  },
  'summary-mod-edit-source': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'duration') return;
    mod.source = el.value === 'focus' ? 'focus' : 'manual';
    pushState();
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    renderAll();
  },
  'summary-mod-entry-del': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod) return;
    const eid = el.dataset.entryId;
    mod.entries = (mod.entries || []).filter(e => e.id !== eid);
    pushState();
    // 详情 sheet 或 day-edit sheet 都需要重新打开刷新
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    else if (summaryState.modulePopoverForDay === dayKey) {
      // 详情 sheet 上下文 — 重新触发 detail 视图
      _summaryActions['summary-mod-detail']({ dataset: { dayKey, modId } });
    }
    renderAll();
  },
  // 改某条 rating entry 的值
  'summary-mod-entry-edit-rating': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId  = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'rating') return;
    const eid = el.dataset.entryId;
    const entry = (mod.entries || []).find(x => x.id === eid);
    if (!entry) return;
    const max = Math.max(1, parseInt(mod.max, 10) || 5);
    const v = Math.max(1, Math.min(max, parseInt(el.value, 10) || entry.value));
    if (v === entry.value) return;
    entry.value = v;
    el.value = String(v);
    pushState();
    // 不 renderAll,避免抢 focus
  },
  // 改某条 duration entry — h / m 任一框 blur 都触发,读 row 里两个 input 重算 valueMs
  'summary-mod-entry-edit-duration': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId  = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'duration' || mod.source === 'focus') return;
    const eid = el.dataset.entryId;
    const entry = (mod.entries || []).find(x => x.id === eid);
    if (!entry) return;
    const row = el.closest('.sum-mod-entry');
    if (!row) return;
    const hInp = row.querySelector('.sum-mod-entry-h-input');
    const mInp = row.querySelector('.sum-mod-entry-m-input');
    const h = Math.max(0, Math.min(24, parseInt((hInp && hInp.value) || '0', 10) || 0));
    const mm = Math.max(0, Math.min(59, parseInt((mInp && mInp.value) || '0', 10) || 0));
    const valueMs = (h * 3600 + mm * 60) * 1000;
    if (valueMs === entry.valueMs) return;
    entry.valueMs = valueMs;
    pushState();
  },
  // 补加一条 rating entry — 立即写入,at = 当天中午(非今天)或当前(今天)
  'summary-mod-add-entry-rating': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId  = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'rating') return;
    const v = parseInt(el.dataset.value, 10);
    if (!Number.isFinite(v) || v < 1) return;
    const max = Math.max(1, parseInt(mod.max, 10) || 5);
    const value = Math.min(max, v);
    const todayKey = _todayKey ? _todayKey() : _summaryDayKey(Date.now());
    const at = (dayKey === todayKey) ? Date.now() : (_dayKeyToTs(dayKey) + 12 * 3600 * 1000);
    if (!Array.isArray(mod.entries)) mod.entries = [];
    mod.entries.push({ id: 'e-' + Math.random().toString(36).slice(2, 8), value, at });
    pushState();
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    // chip 详情 sheet 内点 dot 打分 → 保持 sheet 开着,重新渲染显示最新 entries
    const md = summaryState._modDetailOpen;
    if (md && md.dayKey === dayKey && md.modId === modId) {
      setTimeout(() => _summaryActions['summary-mod-detail']({ dataset: { dayKey, modId } }), 0);
    }
    renderAll();
  },
  // 补加一条 duration entry — 读同卡内 h / m 输入框
  'summary-mod-add-entry-duration': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId  = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'duration' || mod.source === 'focus') return;
    const row = el.closest('.sum-mod-add-row');
    if (!row) return;
    const hInp = row.querySelector('.sum-mod-add-h');
    const mInp = row.querySelector('.sum-mod-add-m');
    const h = Math.max(0, Math.min(24, parseInt((hInp && hInp.value) || '0', 10) || 0));
    const mm = Math.max(0, Math.min(59, parseInt((mInp && mInp.value) || '0', 10) || 0));
    const valueMs = (h * 3600 + mm * 60) * 1000;
    if (valueMs <= 0) { showToast && showToast('请填写有效的时长'); return; }
    const todayKey = _todayKey ? _todayKey() : _summaryDayKey(Date.now());
    const at = (dayKey === todayKey) ? Date.now() : (_dayKeyToTs(dayKey) + 12 * 3600 * 1000);
    if (!Array.isArray(mod.entries)) mod.entries = [];
    mod.entries.push({ id: 'e-' + Math.random().toString(36).slice(2, 8), valueMs, at });
    pushState();
    if (summaryState._dayEditOpen === dayKey) _openSummaryDayEditSheet(dayKey);
    // chip 详情 sheet 内点 + 添加 → 保持 sheet 开着,清空 h/m 输入
    const md = summaryState._modDetailOpen;
    if (md && md.dayKey === dayKey && md.modId === modId) {
      setTimeout(() => _summaryActions['summary-mod-detail']({ dataset: { dayKey, modId } }), 0);
    }
    renderAll();
  },
  'summary-mod-pick-task': (el) => {
    const dayKey = el.dataset.dayKey;
    const modId = el.dataset.modId;
    const arr = (state.summaryDayModules && state.summaryDayModules[dayKey]) || [];
    const mod = arr.find(m => m.id === modId);
    if (!mod || mod.kind !== 'checkin') return;
    const recurringTasks = (state.tasks || []).filter(t => {
      const sched = (t.schedules || []).find(s => s && s.repeat && s.repeat !== 'none');
      return !!sched;
    });
    if (!recurringTasks.length) {
      showToast('没有重复任务,先在「任务」section 创建一个');
      return;
    }
    const rows = recurringTasks.map(t => `<button class="modal-list-row" data-summary-pick-task-id="${esc(t.id)}">${esc(t.title || '未命名')}</button>`).join('');
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 8px;">选关联的重复任务</div>
        <div style="display:flex;flex-direction:column;gap:6px;max-height:50vh;overflow-y:auto;">${rows}</div>
      </div>
    `, (body) => {
      body.querySelectorAll('[data-summary-pick-task-id]').forEach(b => b.onclick = () => {
        mod.taskId = b.dataset.summaryPickTaskId;
        pushState();
        closeSheet();
        _openSummaryModSheet(dayKey);
        renderAll();
      });
    });
  },
};

// 全局 dispatcher — 把 summary-* / concept-* / canvas-* 的 click/input/blur/change 路由到 _summaryActions
function _bindSummaryGlobalDispatchers() {
  if (window._summaryDispatchersBound) return;
  window._summaryDispatchersBound = true;
  const _isMyAction = (a) => a && (a.startsWith('summary-') || a.startsWith('concept-') || a.startsWith('canvas-'));
  document.addEventListener('click', (e) => {
    const el = e.target.closest && e.target.closest('[data-action]');
    if (!el) return;
    const a = el.dataset.action;
    if (_isMyAction(a) && _summaryActions[a]) _summaryActions[a](el, e);
  });
  document.addEventListener('input', (e) => {
    const el = e.target.closest && e.target.closest('[data-action-input]');
    if (!el) return;
    const a = el.dataset.actionInput;
    if (_isMyAction(a) && _summaryActions[a]) _summaryActions[a](el, e);
  });
  // iPad Safari 已知 bug: IME compositionend 后某些情况不再 fire input,
  // 给所有 [data-action-input] 元素的 compositionend 也派发 action (e.isComposing=false)
  document.addEventListener('compositionend', (e) => {
    const el = e.target.closest && e.target.closest('[data-action-input]');
    if (!el) return;
    const a = el.dataset.actionInput;
    if (_isMyAction(a) && _summaryActions[a]) _summaryActions[a](el, e);
  });
  document.addEventListener('change', (e) => {
    const el = e.target.closest && e.target.closest('[data-action-change],[data-action]');
    if (!el) return;
    const a = el.dataset.actionChange || el.dataset.action;
    if (_isMyAction(a) && _summaryActions[a]) _summaryActions[a](el, e);
  });
  document.addEventListener('blur', (e) => {
    const el = e.target.closest && e.target.closest('[data-action-blur]');
    if (!el) return;
    const a = el.dataset.actionBlur;
    if (_isMyAction(a) && _summaryActions[a]) _summaryActions[a](el, e);
  }, true);
  // 摘要编辑器失焦 → 立即把 HTML→md flush 进 draftNote(因为 input 里同步是 250ms 防抖的)
  document.addEventListener('blur', (e) => {
    const ed = e.target;
    if (!ed || !ed.classList) return;
    if (ed.classList.contains('sum-input') || ed.classList.contains('sep-editor')) {
      if (ed._syncTimer) { clearTimeout(ed._syncTimer); ed._syncTimer = null; }
      try { _syncEditorToState(ed); } catch (_) {}
    }
  }, true);
}
_bindSummaryGlobalDispatchers();

// 粘贴 — 图片直接上传; 文本/HTML 强制走纯文本插入
// iPad Safari 上从网页粘贴富文本会带 inline style / <p> / <h1> 等, 会把 contenteditable
// 撑高超过 max-height (overflow:auto 在 iOS contenteditable 上不总生效),
// 工具栏就被推到 sheet 可视区外。统一剥光样式 + 粘完后把工具栏 scroll 回视口。
async function _summaryHandlePaste(ev) {
  const cd = ev.clipboardData;
  const items = (cd && cd.items) || [];
  const imgItems = [];
  for (const it of items) if (it.type && it.type.startsWith('image/')) imgItems.push(it);
  if (imgItems.length) {
    ev.preventDefault();
    showToast(`上传 ${imgItems.length} 张图…`);
    let okCount = 0;
    for (const it of imgItems) {
      const f = it.getAsFile();
      if (!f) continue;
      try {
        const cloudPath = `psfocus-summary-images/${uid}/${Date.now()}-paste.png`;
        const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
        const fileID = res && res.fileID;
        if (fileID) {
          summaryState.pendingImages.push({
            id: 'img-' + Math.random().toString(36).slice(2, 10),
            cloudFileID: fileID, name: f.name || 'paste.png', uploadedAt: Date.now(),
          });
          okCount++;
        }
      } catch (err) { console.warn('[sum-paste]', err); }
    }
    if (okCount) { showToast(`已粘贴 ${okCount} 张`); renderAll(); }
    else { showToast('粘贴失败'); }
    return;
  }
  // 文本路径:强制纯文本,杜绝富 HTML 进编辑器
  const text = (cd && (cd.getData('text/plain') || cd.getData('text'))) || '';
  if (!text) return;  // 没有可识别内容就让浏览器自己处理
  ev.preventDefault();
  try { document.execCommand('insertText', false, text); }
  catch (_) { try { _insertTextAtCaret(text); } catch (__) {} }
  const ed = ev.currentTarget || ev.target;
  if (ed) {
    try { _syncEditorToState(ed); } catch (_) {}
    // 粘贴后保证工具栏 & 发送键还在视野里
    setTimeout(() => {
      try {
        const card = ed.closest && ed.closest('.sum-input-card');
        const tb = card && card.querySelector('.sum-input-toolbar');
        if (tb && tb.scrollIntoView) tb.scrollIntoView({ block: 'end', behavior: 'smooth' });
      } catch (_) {}
    }, 60);
  }
}

// ===== 冥想计时器 (Kayu 2026-05-28) =====
// 数据走 state.meditationSessions[] = [{id, startedAt, duration, kind, targetMs?}]
// kind: 'count-up' 正计时 / 'count-down' 倒计时
// UI 状态(不持久, 关闭刷新即重置):
let meditationState = {
  running: false,
  kind: 'count-up',   // 启动时锁定; 未启动时跟随 UI tab
  startedAt: null,
  targetMs: null,
};
let _meditationModeUI = 'count-up';  // 模式 tab 选择 (count-up / count-down)
let _meditationTargetMin = 15;       // 倒计时目标分钟数 (默认 15)
let _meditationTickerId = null;      // setInterval id

// 倒计时结束铃声 (Web Audio API 合成 — 不依赖外部文件)
// 持久化到 localStorage,跨刷新保留;不同步到云端(per-device 偏好)
const _MED_BELLS = [
  { id: 'bowl',  label: '颂钵',
    desc: '低沉绵长,经典冥想钵',
    // 合成参数: 一个主频 + 一个泛音,慢衰减
    play: () => _playMedTone({ freqs: [196, 392, 588], gains: [0.45, 0.22, 0.10], decay: 5.5, type: 'sine' }) },
  { id: 'bell',  label: '钟声',
    desc: '明亮清晰,寺院钟',
    play: () => _playMedTone({ freqs: [440, 880, 1320], gains: [0.40, 0.20, 0.08], decay: 3.5, type: 'sine' }) },
  { id: 'chime', label: '风铃',
    desc: '高频短促',
    play: () => _playMedTone({ freqs: [1568, 2349], gains: [0.30, 0.18], decay: 1.8, type: 'sine' }) },
  { id: 'wood',  label: '木鱼',
    desc: '低频闷响',
    play: () => _playMedTone({ freqs: [110, 165], gains: [0.50, 0.20], decay: 0.25, type: 'triangle' }) },
  { id: 'none',  label: '静音',
    desc: '不播放',
    play: () => {} },
];
function _medBellGetId() {
  try { return localStorage.getItem('psfocus_medBell') || 'bowl'; } catch (_) { return 'bowl'; }
}
function _medBellSetId(id) {
  try { localStorage.setItem('psfocus_medBell', id); } catch (_) {}
}
let _medAudioCtx = null;
function _medGetAudioCtx() {
  if (_medAudioCtx) return _medAudioCtx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { _medAudioCtx = new AC(); } catch (_) { return null; }
  return _medAudioCtx;
}

// ===== 完成任务提示音 (2026-07-01) =====
// 默认合成明亮上行三音琶音(复用冥想的 AudioContext);用户可在设置里上传自定义音效,
// 存 settings.completionSoundData (data URL) 随 state 同步到电脑端 —— 一处上传三端通用。
// 2026-08-20:自定义音效改走 Web Audio,不再用 <audio> 元素。
// 原因(Kayu 报「完成音挤占背景音」):iOS 上只要页面播过一次 HTMLMediaElement,
// 整个页面的音频会话就被切成独占类别,用户正在听的 BGM 会被直接掐掉。
// AudioContext 走的是可混音的会话,提示音叠在 BGM 上响,不打断。
// 代价是 data URL 要先解码成 AudioBuffer(异步),所以登录后预热一次,之后即点即响。
// 现在全 web 端已经没有任何 new Audio / <audio> —— 这是保住「不抢音频会话」的前提,
// 以后要加音效请一律走 AudioContext。
let _completionBufM = null;        // 解码好的 AudioBuffer
let _completionBufKeyM = '';       // 它对应的 data URL(用户换音效要重新解码)
let _completionDecodeFailM = false;

async function _mEnsureCompletionBuffer() {
  const data = (state && state.settings && state.settings.completionSoundData) || '';
  if (!data) return null;
  if (_completionBufM && _completionBufKeyM === data) return _completionBufM;
  if (_completionDecodeFailM && _completionBufKeyM === data) return null;   // 已知解不出,别每次重试
  const ctx = _medGetAudioCtx();
  if (!ctx) return null;
  try {
    const raw = await (await fetch(data)).arrayBuffer();
    const decoded = await ctx.decodeAudioData(raw);
    _completionBufM = decoded; _completionBufKeyM = data; _completionDecodeFailM = false;
    return decoded;
  } catch (e) {
    // 解不出来(编码 Web Audio 不支持)→ 退回内置合成音。
    // 【不】退回 <audio>:那正是会掐掉 BGM 的东西,宁可换个声音也不打断用户听歌。
    _completionBufKeyM = data; _completionDecodeFailM = true; _completionBufM = null;
    psLog('WARN', 'completion sound decode fail, fallback to tones', (e && e.message) || e);
    return null;
  }
}
function _mPlayBuffer(buf) {
  const ctx = _medGetAudioCtx();
  if (!ctx || !buf) return false;
  try {
    if (ctx.state === 'suspended') ctx.resume();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start();
    return true;
  } catch (_) { return false; }
}
function _mCompletionTones() {
  _mPlayTone(659.25, 0,    0.45, 0.14);   // E5
  _mPlayTone(830.61, 0.09, 0.45, 0.13);   // G#5
  _mPlayTone(987.77, 0.18, 0.55, 0.13);   // B5
}
function _playCompletionSoundM() {
  const s = (state && state.settings) || {};
  if (s.completionSoundEnabled === false) return;
  const data = s.completionSoundData;
  if (data && !(_completionDecodeFailM && _completionBufKeyM === data)) {
    if (_completionBufM && _completionBufKeyM === data) {
      if (_mPlayBuffer(_completionBufM)) return;
    } else {
      // 还没解码(首次 / 刚换过音效)→ 解完再响,只晚几十毫秒
      _mEnsureCompletionBuffer().then(buf => { if (!_mPlayBuffer(buf)) _mCompletionTones(); });
      return;
    }
  }
  _mCompletionTones();
}
function _mPlayTone(freq, delay, dur, peak) {
  const ctx = _medGetAudioCtx();
  if (!ctx) return;
  try { if (ctx.state === 'suspended') ctx.resume(); } catch (_) {}
  const t0 = ctx.currentTime + (delay || 0);
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, t0);
  osc.connect(gain).connect(ctx.destination);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(peak || 0.13, t0 + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}
// 开始冥想(用户手势内)时:resume 音频上下文 + 挂一个近乎静音的持续源占住音频会话。
// iOS 网页无法可靠穿透侧边静音开关(系统级限制),这只是尽量提高静音下钵声出声的概率,不保证。
let _medKeepAlive = null;
function _medUnlockAudio() {
  const ctx = _medGetAudioCtx();
  if (!ctx) return;
  try { if (ctx.state === 'suspended') ctx.resume(); } catch (_) {}
  if (_medKeepAlive) return;
  try {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, ctx.currentTime);   // 近乎静音,听不见
    osc.frequency.setValueAtTime(1, ctx.currentTime);
    osc.connect(g); g.connect(ctx.destination);
    osc.start();
    _medKeepAlive = { osc, g };
  } catch (_) {}
}
function _medStopKeepAlive() {
  if (!_medKeepAlive) return;
  try { _medKeepAlive.osc.stop(); } catch (_) {}
  try { _medKeepAlive.osc.disconnect(); _medKeepAlive.g.disconnect(); } catch (_) {}
  _medKeepAlive = null;
}
// 结束提醒兜底 —— 静音下声音出不来,用全屏闪一下 + 大字 + 震动(Android 有效,iOS 忽略)提醒。
function _medEndAlert() {
  try { if (navigator.vibrate) navigator.vibrate([200, 120, 200]); } catch (_) {}
  try {
    let el = document.getElementById('med-end-flash');
    if (!el) { el = document.createElement('div'); el.id = 'med-end-flash'; el.className = 'med-end-flash'; document.body.appendChild(el); }
    el.innerHTML = '<div class="med-end-flash-card"><div class="med-end-flash-title">冥想结束</div><div class="med-end-flash-sub">点击关闭</div></div>';
    el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 2800);
    el.onclick = () => { el.classList.remove('show'); };
  } catch (_) {}
}
// 加成式合成 — 同时叠几个正弦/三角波,指数衰减包络,模拟敲击+衰减声
function _playMedTone({ freqs, gains, decay, type = 'sine' }) {
  const ctx = _medGetAudioCtx();
  if (!ctx) return;
  // iOS Safari: AudioContext 默认 suspended, 必须 resume (用户交互内调用 OK)
  if (ctx.state === 'suspended') { try { ctx.resume(); } catch (_) {} }
  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.setValueAtTime(1.0, now);
  master.connect(ctx.destination);
  for (let i = 0; i < freqs.length; i++) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqs[i], now);
    // ADSR 简化版: 快 attack (10ms), 长 exponential decay
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(gains[i] || 0.2, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + decay);
    osc.connect(g);
    g.connect(master);
    osc.start(now);
    osc.stop(now + decay + 0.05);
  }
}
function _playMedBellById(id) {
  const b = _MED_BELLS.find(x => x.id === id) || _MED_BELLS[0];
  if (b && b.play) b.play();
}

function _meditationMsForDay(dayKey) {
  if (!Array.isArray(state.meditationSessions)) return 0;
  // 跟 _summaryFocusMsForDay 同款:dayKey 形如 "YYYY-MM-DD", 拆数字避免时区误判
  const [y, m, d] = String(dayKey).split('-').map(Number);
  if (!y) return 0;
  const day0 = new Date(y, m - 1, d, 0, 0, 0).getTime();
  const day1 = day0 + 86400000;
  let sum = 0;
  for (const s of state.meditationSessions) {
    if (!s || !s.startedAt) continue;
    if (s.startedAt < day0 || s.startedAt >= day1) continue;
    // 异常防御:>4 小时单次冥想不正常 (大概率忘按停止)
    if ((s.duration || 0) > 4 * 3600000) continue;
    sum += s.duration || 0;
  }
  return sum;
}

function _fmtClock(ms) {
  ms = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(ms / 60);
  const s = ms % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}
function _fmtDurShort(ms) {
  if (!ms || ms < 60000) return Math.round((ms || 0) / 1000) + ' 秒';
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 60) return totalMin + ' 分钟';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

function _meditationStartTicker() {
  if (_meditationTickerId) return;
  _meditationTickerId = setInterval(() => {
    if (!meditationState.running) {
      clearInterval(_meditationTickerId);
      _meditationTickerId = null;
      return;
    }
    // 倒计时到点自动结束
    if (meditationState.kind === 'count-down') {
      const elapsed = Date.now() - meditationState.startedAt;
      if (elapsed >= meditationState.targetMs) {
        _meditationStop(true);   // auto-saved
        return;
      }
    }
    // 只更新显示元素, 不重渲整个 tab
    const el = document.querySelector('#med-display');
    if (el) {
      const elapsed = Date.now() - meditationState.startedAt;
      const showMs = meditationState.kind === 'count-down'
        ? Math.max(0, meditationState.targetMs - elapsed)
        : elapsed;
      el.textContent = _fmtClock(showMs);
    }
  }, 500);
}

function _meditationStart(kind, targetMs) {
  meditationState.running = true;
  meditationState.kind = kind;
  meditationState.startedAt = Date.now();
  meditationState.targetMs = kind === 'count-down' ? targetMs : null;
  _medUnlockAudio();   // 在开始的用户手势内解锁 + 占住音频会话(尽量让结束钵声在静音下也能出)
  _meditationStartTicker();
  renderAll();
}

function _meditationStop(autoComplete) {
  if (!meditationState.running) return;
  const now = Date.now();
  let dur = now - meditationState.startedAt;
  // 倒计时自动完成 → 写满 target;手动结束 → 写实际经过 (无论 count-up/down)
  if (autoComplete && meditationState.kind === 'count-down') dur = meditationState.targetMs;
  if (dur < 1000) {
    // 不足 1 秒 → 不记录, 直接复位
    meditationState.running = false;
    meditationState.startedAt = null;
    meditationState.targetMs = null;
    renderAll();
    return;
  }
  if (!Array.isArray(state.meditationSessions)) state.meditationSessions = [];
  state.meditationSessions.push({
    id: 'med-' + Math.random().toString(36).slice(2, 10),
    startedAt: meditationState.startedAt,
    duration: dur,
    kind: meditationState.kind,
    targetMs: meditationState.targetMs || undefined,
    completed: !!autoComplete,
  });
  meditationState.running = false;
  meditationState.startedAt = null;
  meditationState.targetMs = null;
  _medStopKeepAlive();
  pushState();
  renderAll();
  if (autoComplete) {
    showToast('冥想结束 · ' + _fmtDurShort(dur));
    // 倒计时到点自动播放选中的铃声 (用户主动按"结束"不播 — 不打扰)
    _playMedBellById(_medBellGetId());
    _medEndAlert();   // 视觉闪 + 震动兜底 —— 静音下声音出不来时也能收到提醒
  }
}

function renderTimerTab(view) {
  const day0 = startOfDay(new Date()).getTime();
  const todaySessions = (state.meditationSessions || [])
    .filter(s => s && s.startedAt && s.startedAt >= day0)
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  const totalMs = todaySessions.reduce((a, s) => a + (s.duration || 0), 0);
  const running = meditationState.running;
  // 显示时钟 — running 时由 ticker 更新; 静止时根据模式预览
  let displayMs;
  if (running) {
    const elapsed = Date.now() - meditationState.startedAt;
    displayMs = meditationState.kind === 'count-down'
      ? Math.max(0, meditationState.targetMs - elapsed)
      : elapsed;
  } else {
    displayMs = _meditationModeUI === 'count-down' ? _meditationTargetMin * 60000 : 0;
  }
  const presets = [5, 10, 15, 20, 30, 45];
  view.innerHTML = `
    <div class="med-tab">
      <div class="med-today">
        <span class="med-today-label">今日冥想</span>
        <span class="med-today-value">${totalMs > 0 ? _fmtDurShort(totalMs) : '—'}</span>
        ${todaySessions.length ? `<span class="med-today-count">${todaySessions.length} 次</span>` : ''}
      </div>

      ${!running ? `
        <div class="med-mode-tabs">
          <button class="med-mode ${_meditationModeUI === 'count-up' ? 'active' : ''}" data-action="med-mode" data-mode="count-up">正计时</button>
          <button class="med-mode ${_meditationModeUI === 'count-down' ? 'active' : ''}" data-action="med-mode" data-mode="count-down">倒计时</button>
        </div>
      ` : `
        <div class="med-running-label">${meditationState.kind === 'count-down' ? '倒计时进行中' : '正计时进行中'}</div>
      `}

      <div class="med-display" id="med-display">${_fmtClock(displayMs)}</div>

      ${!running && _meditationModeUI === 'count-down' ? `
        <div class="med-presets">
          ${presets.map(m => `<button class="med-preset ${_meditationTargetMin === m ? 'active' : ''}" data-action="med-preset" data-min="${m}">${m} 分钟</button>`).join('')}
        </div>
        <div class="med-custom-row">
          <span class="med-custom-label">或自定义</span>
          <input type="number" class="med-custom-input" id="med-custom-input" min="1" max="240" value="${_meditationTargetMin}" data-action-input="med-custom-min">
          <span class="med-custom-unit">分钟</span>
        </div>
        ${(() => {
          const curBellId = _medBellGetId();
          return `<div class="med-bell-section">
            <div class="med-bell-label">结束铃声</div>
            <div class="med-bell-list">
              ${_MED_BELLS.map(b => {
                const active = curBellId === b.id;
                return `<div class="med-bell-row ${active ? 'active' : ''}">
                  <button class="med-bell-pick" data-action="med-bell-pick" data-bell="${esc(b.id)}">
                    <span class="med-bell-radio ${active ? 'on' : ''}"></span>
                    <span class="med-bell-name">${esc(b.label)}</span>
                    <span class="med-bell-desc">${esc(b.desc)}</span>
                  </button>
                  ${b.id === 'none' ? '' : `<button class="med-bell-preview" data-action="med-bell-preview" data-bell="${esc(b.id)}" title="试听" aria-label="试听">
                    <span class="ico-volume"></span>
                  </button>`}
                </div>`;
              }).join('')}
            </div>
          </div>`;
        })()}
      ` : ''}

      <div class="med-actions">
        ${running
          ? `<button class="med-action-btn med-stop" data-action="med-stop">结束</button>`
          : `<button class="med-action-btn med-start" data-action="med-start">开始</button>`}
      </div>

      ${todaySessions.length ? `
        <div class="med-history">
          <div class="med-history-title">今日记录</div>
          ${todaySessions.map(s => {
            const t = new Date(s.startedAt);
            const pad = n => String(n).padStart(2, '0');
            const timeLabel = pad(t.getHours()) + ':' + pad(t.getMinutes());
            const kindLabel = s.kind === 'count-down' ? '倒计时' : '正计时';
            return `<div class="med-history-row">
              <span class="med-history-time">${timeLabel}</span>
              <span class="med-history-kind">${kindLabel}</span>
              <span class="med-history-dur">${_fmtDurShort(s.duration)}</span>
              <button class="med-history-del" data-action="med-delete" data-id="${esc(s.id)}" title="删除这条记录">×</button>
            </div>`;
          }).join('')}
        </div>
      ` : ''}
    </div>
  `;
  if (running) _meditationStartTicker();

  // 直接绑定 — med-* action 不走 _summaryActions 全局 dispatcher
  view.querySelectorAll('[data-action="med-mode"]').forEach(b => b.onclick = () => {
    if (meditationState.running) return;
    _meditationModeUI = b.dataset.mode;
    renderAll();
  });
  view.querySelectorAll('[data-action="med-preset"]').forEach(b => b.onclick = () => {
    _meditationTargetMin = parseInt(b.dataset.min, 10);
    renderAll();
  });
  const customInp = view.querySelector('#med-custom-input');
  if (customInp) customInp.addEventListener('input', () => {
    const v = parseInt(customInp.value, 10);
    if (Number.isFinite(v) && v >= 1 && v <= 240) {
      _meditationTargetMin = v;
      // 不 renderAll, 实时跟随输入; 切模式时再刷
    }
  });
  const startBtn = view.querySelector('[data-action="med-start"]');
  if (startBtn) startBtn.onclick = () => {
    const kind = _meditationModeUI;
    const targetMs = kind === 'count-down' ? Math.max(1, _meditationTargetMin) * 60000 : null;
    _meditationStart(kind, targetMs);
  };
  const stopBtn = view.querySelector('[data-action="med-stop"]');
  if (stopBtn) stopBtn.onclick = () => {
    _meditationStop(false);
  };
  view.querySelectorAll('[data-action="med-delete"]').forEach(b => b.onclick = () => {
    const id = b.dataset.id;
    state.meditationSessions = (state.meditationSessions || []).filter(x => x.id !== id);
    pushState();
    renderAll();
  });
  // 铃声选择 — 点行换 (radio 行为)
  view.querySelectorAll('[data-action="med-bell-pick"]').forEach(b => b.onclick = () => {
    const id = b.dataset.bell;
    if (!id) return;
    _medBellSetId(id);
    // 选 "静音" 不试听 (无意义); 其它选中即试听一次, 让用户立刻听到效果
    if (id !== 'none') _playMedBellById(id);
    renderAll();
  });
  // 试听按钮 — 单独的扬声器图标, 不改选择
  view.querySelectorAll('[data-action="med-bell-preview"]').forEach(b => b.onclick = (e) => {
    e.stopPropagation();
    const id = b.dataset.bell;
    if (id) _playMedBellById(id);
  });
}

// =========================================================
// ===== 任务 tab =====
// =========================================================
// =====================================================================
// 购物清单(2026-09-08,对齐桌面 renderShoppingListView)
// 虚拟智能清单 __shopping__:账本「消耗品」按预测的下次购买日排成一张清单,
// 勾选 = 记一笔购买(数量/单价沿用上一笔),再点 = 撤销今天这笔。数据仍是 state.ledger.consumables。
// =====================================================================
const SHOPPING_LIST_ID_M = '__shopping__';
function _shoppingAvailableM() {
  return !!(state && state.ledger && Array.isArray(state.ledger.consumables) && state.ledger.consumables.length);
}
function _dayStartM(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); }
function _shoppingTodayPurchaseM(c) {
  const t0 = _dayStartM(Date.now());
  const ps = ((c && c.purchases) || []).filter(p => p && p.ts >= t0 && p.ts < t0 + 86400000);
  ps.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return ps[0] || null;
}
function _shoppingCountdownM(c) {
  const s = _consumableStats(c);
  if (!s || s.empty) return { state: 'unknown', text: '还没有购买记录', days: null, lastTs: null };
  if (s.needMore || !s.nextTs) return { state: 'unknown', text: '上次 ' + _consumableFmtDate(s.lastTs) + ' · 再记一笔就能预测', days: null, lastTs: s.lastTs };
  const days = Math.round((_dayStartM(s.nextTs) - _dayStartM(Date.now())) / 86400000);
  if (days < 0)  return { state: 'overdue', text: '该买了 · 过了 ' + (-days) + ' 天', days };
  if (days === 0) return { state: 'today', text: '今天该买', days };
  if (days <= 3) return { state: 'soon', text: '还剩 ' + days + ' 天', days };
  return { state: 'ok', text: '还剩 ' + days + ' 天 · ' + _consumableFmtDate(s.nextTs), days };
}
function _shoppingSortedM() {
  const order = { overdue: 0, today: 1, soon: 2, ok: 3, unknown: 4 };
  // 同为「没法预测」的:有过购买记录的排前(上次越久越靠前),从没买过的垫底(与桌面一致)
  return ((state.ledger && state.ledger.consumables) || []).slice().map(c => ({ c, cd: _shoppingCountdownM(c) }))
    .sort((a, b) => (order[a.cd.state] - order[b.cd.state]) || ((a.cd.days ?? 9e9) - (b.cd.days ?? 9e9)) || ((a.cd.lastTs ?? 9e15) - (b.cd.lastTs ?? 9e15)));
}
function _shoppingDueCountM() {
  return _shoppingSortedM().filter(x => x.cd.state === 'overdue' || x.cd.state === 'today').length;
}
function _shoppingLastDefaultsM(c) {
  const sorted = ((c && c.purchases) || []).filter(p => p && p.ts).slice().sort((a, b) => a.ts - b.ts);
  const last = sorted[sorted.length - 1] || null;
  return { qty: last && +last.qty > 0 ? +last.qty : 1, price: last && +last.price >= 0 ? +last.price : 0 };
}
// 勾选表单里的参考:最近三笔(新的在前)
function _shoppingRecentHtmlM(c) {
  const ps = ((c && c.purchases) || []).filter(p => p && p.ts).slice().sort((a, b) => b.ts - a.ts).slice(0, 3);
  if (!ps.length) return '';
  const unit = c.unit ? esc(c.unit) : '';
  const d = (ts) => { const x = new Date(ts); return `${x.getMonth() + 1}月${x.getDate()}日`; };
  return `<div class="shop-buy-recent"><span class="shop-buy-recent-label">最近</span>${ps.map(p =>
    `<span class="shop-buy-recent-item">${d(p.ts)} ×${_consumableFmtNum(p.qty)}${unit}${+p.price > 0 ? ` ¥${_consumableFmtNum(p.price)}` : ''}</span>`
  ).join('<span class="dot">·</span>')}</div>`;
}
// opts.qty / opts.price = 用户这次填的;没传就沿用上一笔
function _shoppingRecordPurchaseM(c, opts) {
  if (!c) return null;
  if (!Array.isArray(c.purchases)) c.purchases = [];
  const def = _shoppingLastDefaultsM(c);
  const qty = opts && Number.isFinite(+opts.qty) && +opts.qty > 0 ? +opts.qty : def.qty;
  const price = opts && Number.isFinite(+opts.price) && +opts.price >= 0 ? +opts.price : def.price;
  const rec = { id: genId('cp'), ts: Date.now(), qty, price };
  c.purchases.push(rec);
  _shoppingSyncGenEventM(c);
  return rec;
}
function _shoppingUndoTodayM(c) {
  const p = _shoppingTodayPurchaseM(c);
  if (!p) return false;
  c.purchases = (c.purchases || []).filter(x => x !== p && x.id !== p.id);
  _shoppingSyncGenEventM(c);
  return true;
}
// 开了「自动生成日历事件」的消耗品:购买后重算下次提醒事件(与桌面 cons-save 同一套规则;
// 事件只写 schedules,legacy 字段由 pushState 里的 normalize 镜像补齐)
function _shoppingSyncGenEventM(c) {
  if (!c) return;
  if (c.nextEventId) {
    state.events = (state.events || []).filter(ev => ev.id !== c.nextEventId);
    c.nextEventId = null;
  }
  if (!c.genEvent) return;
  const stats = _consumableStats(c);
  if (!stats || !stats.nextTs) return;
  const today0 = _dayStartM(Date.now());
  let evTs = stats.nextTs;
  if (evTs < today0) evTs = today0 + 86400000;
  const ev0 = _dayStartM(evTs);
  const newEv = {
    id: genId('e'), title: `补 ${c.name || '消耗品'}`,
    schedules: [{ id: genId('sch'), kind: 'date', start: ev0, allDay: true, repeat: 'none', reminderOffset: null }],
    color: '', tags: [], createdAt: Date.now(), updatedAt: Date.now(), consumableId: c.id,
  };
  if (!Array.isArray(state.events)) state.events = [];
  state.events.push(newEv);
  c.nextEventId = newEv.id;
}
// 勾选后的底部小表单:数量 / 总价,默认沿用上一笔;回车或「记一笔」确认。
// 用 sheet 而不是行内展开:手机上键盘一弹起,列表里的行内输入框容易被盖住,
// 而 #sheet 已经有一套跟着键盘抬升的逻辑(visualViewport),复用最稳。
function openShoppingPurchaseSheetM(c) {
  if (!c) return;
  const def = _shoppingLastDefaultsM(c);
  const unit = c.unit ? esc(c.unit) : '';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content shop-buy">
      <div class="shop-buy-title">记一笔 · ${esc(c.name || '未命名')}</div>
      <div class="shop-buy-sub">默认沿用上一笔,改成这次的实际数量和价格</div>
      ${_shoppingRecentHtmlM(c)}
      <div class="shop-buy-row">
        <label class="shop-buy-field">数量${unit ? `(${unit})` : ''}
          <input type="text" inputmode="decimal" class="shop-buy-qty" value="${esc(_consumableFmtNum(def.qty))}" placeholder="1">
        </label>
        <label class="shop-buy-field">总价 ¥
          <input type="text" inputmode="decimal" class="shop-buy-price" value="${def.price > 0 ? esc(_consumableFmtNum(def.price)) : ''}" placeholder="0">
        </label>
      </div>
      <div class="shop-buy-actions">
        <button class="shop-buy-cancel" data-action="close-sheet">取消</button>
        <button class="shop-buy-ok btn-primary">记一笔</button>
      </div>
    </div>`, (body) => {
    const qEl = body.querySelector('.shop-buy-qty'), pEl = body.querySelector('.shop-buy-price');
    const commit = () => {
      const qty = _parseConsNum(qEl.value), price = _parseConsNum(pEl.value);
      if (!(qty > 0)) { showToast('数量得大于 0'); qEl.focus(); qEl.select(); return; }
      qEl.blur(); pEl.blur();
      const live = ((state.ledger && state.ledger.consumables) || []).find(x => x.id === c.id) || c;   // sheet 挂着期间 state 可能被替换,按 id 重取
      const rec = _shoppingRecordPurchaseM(live, { qty, price });
      pushState();
      try { _playCompletionSoundM(); } catch (_) {}
      closeSheet();
      renderAll();
      showToast('已记一笔:' + (live.name || '') + ' ×' + _consumableFmtNum(rec.qty) + (rec.price > 0 ? ' ¥' + _consumableFmtNum(rec.price) : '') + ' · 再点勾选框可撤销');
    };
    body.querySelector('.shop-buy-ok').addEventListener('click', commit);
    // 回车 = 确认(组词中的回车不算);数量框回车先跳到价格框
    qEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); pEl.focus(); pEl.select(); } });
    pEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); commit(); } });
    setTimeout(() => { try { qEl.focus(); qEl.select(); } catch (_) {} }, 60);
  });
}
function renderShoppingListM(view, cl) {
  const rows = _shoppingSortedM();
  if (!rows.length) {
    view.innerHTML = `<div class="empty">账本里还没有消耗品<br><br>在电脑端「账本 → 消耗品」加上常买的东西,这里就会出现</div>`;
    return;
  }
  const due = rows.filter(x => x.cd.state === 'overdue' || x.cd.state === 'today').length;
  let html = `<div class="shop-hint-m">按预测的下次购买日排序 · 勾选后填这次的数量和价格(默认沿用上一笔) · 再点一下撤销${due ? ` · <b>${due} 项该买</b>` : ''}</div>`;
  html += `<div class="card-list">` + rows.map(({ c, cd }) => {
    const today = _shoppingTodayPurchaseM(c);
    const s = _consumableStats(c);
    const unit = c.unit ? esc(c.unit) : '';
    const meta = [];
    if (s && !s.empty && !s.needMore) meta.push(`月消耗 ${_consumableFmtNum(s.perMonth)}${unit}`);
    if (s && !s.empty) meta.push(`上次 ${_consumableFmtDate(s.lastTs)}`);
    if (today) meta.push(`今天记了 ${_consumableFmtNum(today.qty)}${unit}${today.price > 0 ? ` ¥${_consumableFmtNum(today.price)}` : ''}`);
    return `<div class="card shop-card ${today ? 'completed' : ''} st-${cd.state}" data-shop-id="${esc(c.id)}">
      <div class="card-checkbox ${today ? 'checked' : ''}" data-shop-toggle="${esc(c.id)}"><span class="ico-check"></span></div>
      <div class="card-body" data-shop-edit="${esc(c.id)}">
        <div class="card-title">${esc(c.name || '未命名')}</div>
        <div class="card-meta">
          <span class="shop-cd st-${cd.state}">${esc(today ? '今天已买' : cd.text)}</span>
          ${meta.length ? `<span class="dot">·</span>${meta.map(esc).join('<span class="dot">·</span>')}` : ''}
        </div>
      </div>
    </div>`;
  }).join('') + `</div>`;
  view.innerHTML = html;
  // 勾选 = 记一笔 / 撤销;点正文 = 打开消耗品编辑(改数量单价、看统计)
  view.querySelectorAll('[data-shop-toggle]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const c = ((state.ledger && state.ledger.consumables) || []).find(x => x.id === el.dataset.shopToggle);
    if (!c) return;
    if (_shoppingTodayPurchaseM(c)) {
      _shoppingUndoTodayM(c);
      pushState(); renderAll();
      showToast('已撤销「' + (c.name || '') + '」今天这一笔');
      return;
    }
    openShoppingPurchaseSheetM(c);   // 填这次的数量/单价(默认上一笔),确认才记
  }));
  view.querySelectorAll('[data-shop-edit]').forEach(el => el.addEventListener('click', () => {
    const c = ((state.ledger && state.ledger.consumables) || []).find(x => x.id === el.dataset.shopEdit);
    if (c && typeof openConsumableEditSheet === 'function') openConsumableEditSheet(c);
  }));
}
function renderTasksTab(view) {
  const cl = getCurrentList();
  const project = cl.project;
  const viewMode = project ? (project.viewMode || 'list') : 'list';
  if (viewMode === 'kanban') return renderKanbanView(view, cl);
  if (viewMode === 'gantt')  return renderGanttView(view, cl);
  return renderListView(view, cl);
}

function renderListView(view, cl) {
  if (cl.kind === 'shopping') return renderShoppingListM(view, cl);
  const project = cl.project;
  // 项目视图走专门的渲染器(带累计专注 + 可折叠区 + 详情)
  if (project) return renderProjectView(view, cl);
  const hideCompleted = !!ui.hideCompletedSmart;
  let tasks = cl.tasks.slice();
  tasks.sort((a, b) => {
    if ((a.done?1:0) !== (b.done?1:0)) return (a.done?1:0) - (b.done?1:0);
    const ta = a.dueAt || a.start || Infinity;
    const tb = b.dueAt || b.start || Infinity;
    if (ta !== tb) return ta - tb;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  const undone = tasks.filter(t => !t.done);
  const done = tasks.filter(t => t.done);
  // 智能清单额外带事件 / 项目(对齐桌面:类型筛选含事件/项目时都要显示)
  const slEvents = (cl.kind === 'smart-list' && Array.isArray(cl.events)) ? cl.events : [];
  const slProjects = (cl.kind === 'smart-list' && Array.isArray(cl.projects)) ? cl.projects : [];
  const isEmpty = !tasks.length && !slEvents.length && !slProjects.length;
  let html = '';
  if (isEmpty) {
    html += `<div class="empty">这里还没有内容<br><br>点右下角 <span class="ico-plus" style="vertical-align:-2px"></span> 新建</div>`;
  } else {
    if (undone.length) html += `<div class="card-list">${undone.map(taskCardHtml).join('')}</div>`;
    if (slEvents.length) {
      html += `<div class="section-title">事件 (${slEvents.length})</div>`;
      html += `<div class="card-list">${slEvents.map(eventCardHtml).join('')}</div>`;
    }
    if (slProjects.length) {
      html += `<div class="section-title">项目 (${slProjects.length})</div>`;
      html += `<div class="card-list">${slProjects.map(projectCardHtml).join('')}</div>`;
    }
    if (done.length && !hideCompleted) {
      html += _doneSectionHtml(done, 'done:' + (ui.selectedKind || '') + ':' + (ui.selectedId || ''));
    }
  }
  view.innerHTML = html;
  bindTaskCards(view);
}

// ===== 项目视图 — 累计专注 + 可折叠任务区 + 项目信息 / 时间轴 =====
function projectFocusMs(projectId) {
  return (state.sessions || [])
    .filter(s => s.projectId === projectId)
    .reduce((sum, s) => sum + (s.duration || 0), 0);
}
function fmtFocusMs(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

// ===== 薪酬格式化(对齐桌面 formatPayment)=====
const PAYMENT_UNITS = [
  { id: 'none',     label: '',  multiplier: 1     },
  { id: 'hundred',  label: '百', multiplier: 100   },
  { id: 'thousand', label: '千', multiplier: 1000  },
  { id: 'tenK',     label: '万', multiplier: 10000 },
];
function paymentUnitMeta(id) { return PAYMENT_UNITS.find(u => u.id === id) || PAYMENT_UNITS[0]; }
function paymentCurrencyMeta(id) {
  const list = (state && state.settings && state.settings.currencies) || [];
  return list.find(c => c.id === id) || list[0] || { id: 'CNY', symbol: '¥', name: '人民币', rate: 1 };
}
function formatPayment(payment) {
  if (!payment || !payment.value) return '';
  const u = paymentUnitMeta(payment.unit);
  const c = paymentCurrencyMeta(payment.currencyId);
  const v = payment.value;
  const formatted = Number.isInteger(v) ? v.toLocaleString('zh-CN') : v.toFixed(2);
  return `${c.symbol}${formatted}${u.label}`;
}

// ===== 时间轴 helpers(对齐桌面 _ensureTimeline / _fmtTimelineElapsed / _projectFocusMsBefore)=====
function ensureProjectTimeline(p) {
  if (!Array.isArray(p.timeline)) {
    p.timeline = [{
      id: 'tl-' + genId('x').slice(2, 10),
      type: 'created',
      ts: p.createdAt || Date.now(),
      title: '项目创建',
    }];
  }
  return p.timeline;
}
function fmtTimelineElapsed(ms) {
  if (ms < 0) ms = 0;
  const totalMin = Math.floor(ms / 60000);
  const days = Math.floor(totalMin / (60 * 24));
  const hr   = Math.floor((totalMin % (60 * 24)) / 60);
  const min  = totalMin % 60;
  if (days > 0) return `第 ${days}天 ${hr}小时 ${min}分钟`;
  if (hr > 0)   return `第 ${hr}小时 ${min}分钟`;
  return `第 ${min}分钟`;
}
function projectFocusMsBefore(projectId, ts) {
  if (!projectId) return 0;
  return (state.sessions || [])
    .filter(s => s.projectId === projectId && (s.startedAt + (s.duration || 0)) <= ts)
    .reduce((sum, s) => sum + (s.duration || 0), 0);
}
function renderProjectView(view, cl) {
  const p = cl.project;
  const pid = p.id;
  const isProj = (p.kind || 'project') === 'project';   // false = 任务清单
  // 全局「隐藏已完成」开关同样约束项目清单(Kayu 2026-07-26)
  const hideCompleted = !!p.hideCompleted || !!ui.hideCompletedSmart;

  let tasks = cl.tasks.slice();
  tasks.sort((a, b) => {
    if ((a.done?1:0) !== (b.done?1:0)) return (a.done?1:0) - (b.done?1:0);
    const ta = a.dueAt || a.start || Infinity;
    const tb = b.dueAt || b.start || Infinity;
    if (ta !== tb) return ta - tb;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  // 未完成区:手动 order 优先(长按拖拽排序写这里),order 相同回落时间序
  const undone = tasks.filter(t => !t.done).sort((a, b) => {
    const oa = a.order || 100, ob = b.order || 100;
    if (oa !== ob) return oa - ob;
    const ta = a.dueAt || a.start || Infinity;
    const tb = b.dueAt || b.start || Infinity;
    if (ta !== tb) return ta - tb;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  const done = tasks.filter(t => t.done);

  // 任务区 body
  let taskBody = '';
  if (!tasks.length) {
    taskBody = `<div class="empty" style="padding:18px;">这里还没有任务<br><br>点右下角 <span class="ico-plus" style="vertical-align:-2px"></span> 新建</div>`;
  } else {
    if (undone.length) taskBody += `<div class="card-list">${undone.map(taskCardHtml).join('')}</div>`;
    if (done.length && !hideCompleted) {
      taskBody += _doneSectionHtml(done, 'done:project:' + pid);
    }
  }

  // 任务清单(tasklist)— 简化:不显示累计专注 / 项目信息 / 时间轴(对齐桌面 isProj 判断)
  if (!isProj) {
    view.innerHTML = `<div class="tasklist-view">${taskBody}</div>`;
    bindTaskCards(view);
    return;
  }

  // 项目(project)— 完整渲染
  const focusMs = projectFocusMs(pid);
  const sessionCount = (state.sessions || []).filter(s => s.projectId === pid).length;
  const tasksKey   = 'proj-tasks:' + pid;
  const infoKey    = 'proj-info:'  + pid;
  const tlKey      = 'proj-tl:'    + pid;
  const tasksOpen  = !ui.collapsedSections.has(tasksKey);
  const infoOpen   = !ui.collapsedSections.has(infoKey);
  const tlOpen     = !ui.collapsedSections.has(tlKey);

  view.innerHTML = `
    <div class="proj-stat-strip">
      ${p.color ? `<span class="proj-stat-color" style="background:${esc(p.color)}"></span>` : ''}
      <div class="proj-stat-main">
        <div class="proj-stat-num">${esc(fmtFocusMs(focusMs))}</div>
        <div class="proj-stat-label">累计专注 · ${sessionCount} 次</div>
      </div>
    </div>

    ${collapseSectionHtml(tasksKey, '任务', `${undone.length} 待办 · ${done.length} 已完成`, tasksOpen, taskBody)}
    ${collapseSectionHtml(infoKey,  '项目信息', null, infoOpen, projectInfoBodyHtml(p))}
    ${collapseSectionHtml(tlKey,    '时间轴',   null, tlOpen,   projectTimelineBodyHtml(pid))}
  `;
  bindTaskCards(view);
  view.querySelectorAll('[data-collapse-key]').forEach(el => el.addEventListener('click', () => {
    const k = el.dataset.collapseKey;
    if (ui.collapsedSections.has(k)) ui.collapsedSections.delete(k);
    else ui.collapsedSections.add(k);
    saveUI(); renderAll();
  }));
  // 异步加载时间轴节点的云图
  bindCloudTimelineImages(view);
  // 时间轴节点编辑(只 manual 类型可编辑)— 点节点 body 弹 sheet,点图走 lightbox
  view.querySelectorAll('.proj-tl-node.editable[data-tl-node-id]').forEach(el => {
    el.addEventListener('click', (ev) => {
      // 忽略图片点击(让 lightbox 接管)
      if (ev.target && ev.target.closest && ev.target.closest('.proj-tl-img, .proj-tl-img-wrap, img')) return;
      const projId = el.dataset.tlProjId;
      const nodeId = el.dataset.tlNodeId;
      if (projId && nodeId) openTimelineNodeEditSheet(projId, nodeId);
    });
  });
  // 时间轴「+ 加节点」按钮
  view.querySelectorAll('[data-tl-add-proj]').forEach(el => {
    el.addEventListener('click', () => openTimelineNodeAddSheet(el.dataset.tlAddProj));
  });
}
function collapseSectionHtml(key, title, sub, open, body) {
  return `<section class="proj-section ${open?'is-open':''}">
    <button class="proj-section-head" data-collapse-key="${esc(key)}">
      <span class="ico-chevron-down proj-section-chev"></span>
      <span class="proj-section-title">${esc(title)}</span>
      ${sub ? `<span class="proj-section-sub">${esc(sub)}</span>` : ''}
    </button>
    ${open ? `<div class="proj-section-body">${body}</div>` : ''}
  </section>`;
}
function openProjectFocusDetailSheet(pid) {
  const p = state.projects.find(x => x.id === pid);
  if (!p) return;
  const sessions = (state.sessions || []).filter(s => s.projectId === pid && s.startedAt);
  const totalMs = sessions.reduce((sum, s) => sum + (s.duration || 0), 0);
  const today0 = startOfDay(new Date()).getTime();
  const week0  = startOfWeek(new Date()).getTime();
  const month0 = startOfMonth(new Date()).getTime();
  const sumOf = (filter) => sessions.filter(filter).reduce((sum, s) => sum + (s.duration || 0), 0);
  const todayMs = sumOf(s => s.startedAt >= today0);
  const weekMs  = sumOf(s => s.startedAt >= week0);
  const monthMs = sumOf(s => s.startedAt >= month0);
  // 按任务聚合
  const byTask = new Map();
  for (const s of sessions) {
    const key = s.taskId || '__none__';
    byTask.set(key, (byTask.get(key) || 0) + (s.duration || 0));
  }
  const taskAgg = Array.from(byTask.entries())
    .map(([tid, ms]) => ({ tid, ms, task: tid !== '__none__' ? state.tasks.find(t => t.id === tid) : null }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 8);

  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 6px;">${esc(p.name || '未命名')} · 专注详情</div>
      <div class="focus-stat-grid">
        <div class="focus-stat"><div class="focus-stat-num">${esc(fmtFocusMs(todayMs))}</div><div class="focus-stat-label">今天</div></div>
        <div class="focus-stat"><div class="focus-stat-num">${esc(fmtFocusMs(weekMs))}</div><div class="focus-stat-label">本周</div></div>
        <div class="focus-stat"><div class="focus-stat-num">${esc(fmtFocusMs(monthMs))}</div><div class="focus-stat-label">本月</div></div>
        <div class="focus-stat"><div class="focus-stat-num">${esc(fmtFocusMs(totalMs))}</div><div class="focus-stat-label">累计 · ${sessions.length}</div></div>
      </div>
      ${taskAgg.length ? `
        <div class="settings-sub-title" style="padding:18px 0 4px;">按任务</div>
        <div class="focus-task-list">
          ${taskAgg.map(a => `
            <div class="focus-task-row">
              <span class="focus-task-title">${a.task ? esc(a.task.title || '(无标题)') : '<span style="opacity:.5;">(无任务关联)</span>'}</span>
              <span class="focus-task-dur">${esc(fmtFocusMs(a.ms))}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
      <div class="settings-hint" style="padding:14px 0 0;">详细 session 列表见桌面端</div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">关闭</button>
    </div>
  `, (body) => {
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
  });
}
function projectInfoBodyHtml(p) {
  // 对齐桌面右侧详情:薪酬 / 客户 / 备注(只读)
  const paymentText = formatPayment(p.payment);
  const clientName = (p.clientName || '').trim();
  const clientContact = (p.clientContact || '').trim();
  const note = (p.note || '').trim();
  const placeholder = (s) => s ? esc(s) : `<span class="proj-info-placeholder">未设</span>`;
  const clientCombined = clientName
    ? (clientContact ? `${esc(clientName)} · ${esc(clientContact)}` : esc(clientName))
    : (clientContact ? esc(clientContact) : `<span class="proj-info-placeholder">未设</span>`);
  return `<div class="proj-info-list">
    <div class="proj-info-row">
      <span class="proj-info-key">薪酬</span>
      <span class="proj-info-val">${paymentText ? esc(paymentText) : `<span class="proj-info-placeholder">未设</span>`}</span>
    </div>
    <div class="proj-info-row">
      <span class="proj-info-key">客户</span>
      <span class="proj-info-val">${clientCombined}</span>
    </div>
    <div class="proj-info-row proj-info-row-multiline">
      <span class="proj-info-key">备注</span>
      <span class="proj-info-val">${placeholder(note)}</span>
    </div>
  </div>`;
}
// 云存储图片 URL 缓存(fileID -> { url, expiry })
// CloudBase 临时 URL 默认 2 小时有效,提前 5 分钟视为过期
const _cloudImageCache = new Map();
async function getCloudImageUrl(fileID) {
  if (!fileID) return null;
  const now = Date.now();
  const cached = _cloudImageCache.get(fileID);
  if (cached && cached.expiry > now) return cached.url;
  try {
    const res = await tcbApp.getTempFileURL({ fileList: [fileID] });
    const item = (res && res.fileList && res.fileList[0]) || null;
    if (!item || item.code !== 'SUCCESS' || !item.tempFileURL) return null;
    _cloudImageCache.set(fileID, { url: item.tempFileURL, expiry: now + 110 * 60 * 1000 });
    return item.tempFileURL;
  } catch (e) {
    console.warn('[cloud image]', fileID, e && e.message);
    return null;
  }
}
// 1×1 透明占位图 — 卸载离屏图时回填,释放解码内存
const _IMG_PH = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
// 云图持久缓存(Cache Storage)— 按 fileID + 缩略尺寸 存图片 blob,跨会话保留
const _IMG_CACHE_NAME = 'psfocus-cloud-img-v2';
function _imgCacheKey(fid, thumb) {
  return 'https://psfocus-img-cache.local/' + encodeURIComponent(fid) + (thumb ? '@' + thumb : '');
}
// 清掉旧版缓存(v1 存的是未缩略原图,白占磁盘)
try { if (window.caches) caches.delete('psfocus-cloud-img-v1'); } catch (_) {}
// COS 服务端缩略 — 项目图常 4000px+,原图一张解码就吃几十 MB,画廊几十张一起 decode
// 直接撑爆内存掉线。改成服务端缩到合适尺寸再下发(只减像素 → 解码内存暴降)。
// CloudBase 临时 URL 的 q-url-param-list 为空,签名不覆盖额外 query,可安全追加 imageMogr2。
// ignore-error/1:COS 处理不了(非图片等)时回退原图,不报错。
function _thumbifyUrl(url, thumb) {
  if (!url || !thumb) return url;
  if (/imageMogr2/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?')
    + 'imageMogr2/thumbnail/!' + thumb + 'x' + thumb + 'r/quality/80/ignore-error/1';
}
function _cloudImgFailDiv() {
  return Object.assign(document.createElement('div'), {
    className: 'proj-tl-img-placeholder',
    innerHTML: '<span class="ico-eye"></span><span>附图加载失败</span>',
  });
}
// 一张图要的缩略尺寸:data-cloud-thumb 显式指定;否则默认 600(从 900 降下来 — 单张 decode 内存 ~1.5MB,
// 一屏 8-12 张峰值控制在 20MB 内, 避免 iOS WebKit OOM)。data-cloud-thumb="0" = 不缩略(走 lightbox)
function _imgThumbSize(img) {
  const v = img.dataset.cloudThumb;
  if (v == null || v === '') return 600;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
// ====== 云图并发闸 ======
// 防止下滑太快时几十张图同时 src= 触发 decode → 内存峰值爆表 → iOS Safari 杀 tab
// 设计: 任何时刻最多 _CLOUD_IMG_MAX_CONCURRENT 张图在 loading(等 load/error 才放下一张)
// 等候队列按入队顺序; 出列时守门 isConnected + 仍在 viewport 才执行
const _CLOUD_IMG_MAX_CONCURRENT = 3;
let _cloudImgLoadingCount = 0;
const _cloudImgQueue = [];   // [{ img, src, fid, thumb, onDone }]
const _cloudImgVisibleSet = new Set();   // IntersectionObserver 维护: 当前在 viewport 内的 img
function _cloudImgPump() {
  while (_cloudImgLoadingCount < _CLOUD_IMG_MAX_CONCURRENT && _cloudImgQueue.length) {
    const job = _cloudImgQueue.shift();
    // 出列时再守门: img 已脱离 DOM / 已被卸载 / 已加载完 / 已离开 viewport → 跳过
    // (快速下滑时一批 job 入队后, 等闸的过程中其中一些 img 已经滚出视口, 不再值得 decode)
    if (!job.img.isConnected
        || job.img.dataset.cloudLoaded === '1'
        || !_cloudImgVisibleSet.has(job.img)) {
      if (job.onDone) job.onDone(false);
      continue;
    }
    _cloudImgLoadingCount++;
    const finish = (ok) => {
      _cloudImgLoadingCount = Math.max(0, _cloudImgLoadingCount - 1);
      if (job.onDone) job.onDone(ok);
      _cloudImgPump();
    };
    const onLoad = () => { job.img.removeEventListener('error', onError); finish(true); };
    const onError = () => { job.img.removeEventListener('load', onLoad); finish(false); };
    job.img.addEventListener('load', onLoad, { once: true });
    job.img.addEventListener('error', onError, { once: true });
    job.img.src = job.src;
    job.img.dataset.cloudLoaded = '1';
  }
}
// Cache Storage 写入并发闸 — 同一时刻最多 2 个 fetch(...) 进 cache, 防几十个并发抓原始 URL
// 写入失败也 swallow, 仅是优化, 不影响功能
const _CACHE_WRITE_MAX = 2;
let _cacheWriteInflight = 0;
const _cacheWriteQueue = [];
function _enqueueCacheWrite(cache, key, url) {
  if (!cache || !url) return;
  _cacheWriteQueue.push({ cache, key, url });
  _pumpCacheWrite();
}
function _pumpCacheWrite() {
  while (_cacheWriteInflight < _CACHE_WRITE_MAX && _cacheWriteQueue.length) {
    const job = _cacheWriteQueue.shift();
    _cacheWriteInflight++;
    fetch(job.url)
      .then(r => { if (r && r.ok) return job.cache.put(job.key, r); })
      .catch(() => {})
      .finally(() => { _cacheWriteInflight = Math.max(0, _cacheWriteInflight - 1); _pumpCacheWrite(); });
  }
}
// 批量换 src:① 持久缓存命中 → 本地 blob 立刻出图 ② 未命中 → 解析临时 URL + 服务端缩略
async function _loadCloudImages(imgs) {
  // 按 fileID + 缩略尺寸分组(同组共用最终 URL)
  const byKey = new Map();
  for (const img of imgs) {
    const fid = img.dataset.cloudFileId;
    if (!fid || img.dataset.cloudLoaded === '1') continue;
    const thumb = _imgThumbSize(img);
    const key = fid + '@' + thumb;
    if (!byKey.has(key)) byKey.set(key, { fid, thumb, imgs: [] });
    byKey.get(key).imgs.push(img);
  }
  if (!byKey.size) return;

  let cache = null;
  try { cache = window.caches ? await caches.open(_IMG_CACHE_NAME) : null; } catch (_) { cache = null; }

  // ① 持久缓存命中 → 本地 blob;objectURL 在 load 后立即 revoke,防句柄堆积
  // 关键: 上图走 _cloudImgQueue 并发闸 (最多 N 张同时 decode), 防快速下滑时几十张同时 src=
  // 触发 decode → iOS WebKit OOM kill tab
  const need = [];
  await Promise.all(Array.from(byKey.values()).map(async (entry) => {
    if (cache) {
      try {
        const hit = await cache.match(_imgCacheKey(entry.fid, entry.thumb));
        if (hit) {
          const blob = await hit.blob();
          if (blob && blob.size > 0) {
            const objUrl = URL.createObjectURL(blob);
            // 第一张走队列, 其余直接复用同一 objUrl (它们是同一张图共用)
            const first = entry.imgs.find(im => im.isConnected);
            if (!first) { try { URL.revokeObjectURL(objUrl); } catch (_) {} return; }
            _cloudImgQueue.push({
              img: first, src: objUrl, fid: entry.fid, thumb: entry.thumb,
              onDone: (ok) => {
                // 第一张完成 (成功/失败) 后, 把同 fid 的其它 img 也填上 (它们已经在 viewport 里, 同图)
                for (const im of entry.imgs) {
                  if (im === first) continue;
                  if (!im.isConnected) continue;
                  if (im.dataset.cloudLoaded === '1') continue;
                  im.src = objUrl; im.dataset.cloudLoaded = '1';
                }
                // load 后 revoke; 失败时也 revoke (没人会再用)
                try { URL.revokeObjectURL(objUrl); } catch (_) {}
              },
            });
            _cloudImgPump();
            return;
          }
        }
      } catch (_) {}
    }
    need.push(entry);
  }));
  if (!need.length) return;

  // ② 解析临时 URL(按 fid 去重,50 个一批)
  const now = Date.now();
  const fidsToResolve = Array.from(new Set(need.map(e => e.fid)))
    .filter(fid => { const c = _cloudImageCache.get(fid); return !(c && c.expiry > now); });
  for (let i = 0; i < fidsToResolve.length; i += 50) {
    const chunk = fidsToResolve.slice(i, i + 50);
    try {
      const res = await tcbApp.getTempFileURL({ fileList: chunk });
      for (const item of ((res && res.fileList) || [])) {
        if (item && item.code === 'SUCCESS' && item.tempFileURL && item.fileID) {
          _cloudImageCache.set(item.fileID, { url: item.tempFileURL, expiry: Date.now() + 110 * 60 * 1000 });
        }
      }
    } catch (e) { console.warn('[cloud images batch]', e && e.message); }
  }

  // ③ 上图 — 走并发闸, 同一时刻最多 N 张图在 decode
  for (const entry of need) {
    const c = _cloudImageCache.get(entry.fid);
    const imgs = entry.imgs.filter(im => im.isConnected);
    if (!imgs.length) continue;
    if (!c || !c.url) { for (const im of imgs) im.replaceWith(_cloudImgFailDiv()); continue; }
    const thumbUrl = _thumbifyUrl(c.url, entry.thumb);
    const first = imgs[0];
    _cloudImgQueue.push({
      img: first, src: thumbUrl, fid: entry.fid, thumb: entry.thumb,
      onDone: (ok) => {
        if (ok) {
          // 同 fid 的其它 img 也直接复用相同 src (浏览器 HTTP cache 命中, 不会重新下载)
          for (const im of imgs) {
            if (im === first) continue;
            if (!im.isConnected) continue;
            if (im.dataset.cloudLoaded === '1') continue;
            im.src = thumbUrl; im.dataset.cloudLoaded = '1';
          }
          // 写入持久缓存 — 走单独的 cache 队列, 限并发防写入风暴
          if (cache) {
            const u = first.currentSrc || first.src;
            if (u && /^https?:/.test(u)) _enqueueCacheWrite(cache, _imgCacheKey(entry.fid, entry.thumb), u);
          }
        } else {
          // 缩略 URL 失败 → 退到原图 (走队列重排, 别绕过并发闸)
          if (thumbUrl !== c.url && first.isConnected) {
            first.dataset.cloudLoaded = '';   // 让 pump 把它当未加载重入
            _cloudImgQueue.push({
              img: first, src: c.url, fid: entry.fid, thumb: entry.thumb,
              onDone: (ok2) => {
                if (ok2) {
                  for (const im of imgs) {
                    if (im === first) continue;
                    if (!im.isConnected) continue;
                    im.src = c.url; im.dataset.cloudLoaded = '1';
                  }
                } else {
                  for (const im of imgs) { if (im.isConnected) im.replaceWith(_cloudImgFailDiv()); }
                }
              },
            });
            _cloudImgPump();
          } else {
            for (const im of imgs) { if (im.isConnected) im.replaceWith(_cloudImgFailDiv()); }
          }
        }
      },
    });
  }
  _cloudImgPump();
}
// 云图懒加载 — IntersectionObserver 双向管控:
//  · 进视口 → 加载  · 离视口 → 卸载(src 回填占位图,释放解码内存)
// 只「加载」不「卸载」时,滚过几百张图后所有图仍占着解码内存,累计一样爆。
// 卸载后内存始终只占当前视口附近的一屏,滚回来会自动重载(URL/blob 有缓存,秒出)。
let _cloudImgObserver = null;
const _cloudImgObserved = new Set();
function _ensureCloudImgObserver() {
  if (_cloudImgObserver) return _cloudImgObserver;
  if (typeof IntersectionObserver === 'undefined') return null;
  // 共享 _cloudImgVisibleSet (而不是局部 visible) — 让并发闸 pump 出列时也能判断 img 是否还在视口
  let flushTimer = null;
  const flush = () => {
    flushTimer = null;
    const toLoad = [];
    for (const img of Array.from(_cloudImgVisibleSet)) {
      if (!img.isConnected) { _cloudImgVisibleSet.delete(img); continue; }
      if (img.dataset.cloudLoaded === '1') continue;
      toLoad.push(img);
    }
    if (toLoad.length) _loadCloudImages(toLoad);
  };
  _cloudImgObserver = new IntersectionObserver((entries) => {
    let dirty = false;
    for (const e of entries) {
      const img = e.target;
      if (e.isIntersecting) {
        _cloudImgVisibleSet.add(img);
        dirty = true;
      } else {
        _cloudImgVisibleSet.delete(img);
        // 离开视口且已加载 → 卸载,释放解码内存(滚回来时 flush 会自动重载)
        if (img.dataset.cloudLoaded === '1') {
          const prev = img.src;
          img.dataset.cloudLoaded = '';
          try { img.src = _IMG_PH; } catch (_) {}
          if (prev && prev.indexOf('blob:') === 0) { try { URL.revokeObjectURL(prev); } catch (_) {} }
        }
      }
    }
    // 250ms 防抖 (从 120ms 提高) — 快速下滑时尽量多图合一批, 一批进 _loadCloudImages 后走并发闸
    // 还在视口里没加载完的图自然被并发闸限速, 离视口的图在 pump 出列时被 isConnected/cloudLoaded 守门跳过
    if (dirty && !flushTimer) flushTimer = setTimeout(flush, 250);
  }, { rootMargin: '80px 0px' });   // 250 → 80: 缩小预加载缓冲,快速下滑时少触发"路过即刻加载"
  return _cloudImgObserver;
}
function bindCloudTimelineImages(root) {
  // (1) 云图:用 IntersectionObserver 懒加载,只加载视口附近的图
  const imgs = Array.from(root.querySelectorAll('img[data-cloud-file-id]'));
  // 即使本次 root 里没图(比如切去日历 tab),也得做一次扫泄清理,
  // 否则 _cloudImgObserved 会无限增长,每个 detached <img> 都被强引用着,iOS 上很容易把 tab 撑爆
  const obs = _ensureCloudImgObserver();
  if (obs) {
    for (const old of Array.from(_cloudImgObserved)) {
      if (!old.isConnected) { try { obs.unobserve(old); } catch (_) {} _cloudImgObserved.delete(old); }
    }
  }
  if (imgs.length) {
    if (obs) {
      for (const img of imgs) {
        if (_cloudImgObserved.has(img)) continue;
        try { obs.observe(img); _cloudImgObserved.add(img); } catch (_) {}
      }
    } else {
      _loadCloudImages(imgs);   // 不支持 IntersectionObserver → 回退到一次性加载
    }
  }
  // (2) 时间轴节点大图 click → lightbox(同一 .proj-tl-line 容器内为一组)
  root.querySelectorAll('.proj-tl-line').forEach(line => {
    const tlImgs = Array.from(line.querySelectorAll('.proj-tl-img'));
    if (!tlImgs.length) return;
    const slides = tlImgs.map(img => ({ cloudFileID: img.dataset.cloudFileId || '', title: img.alt || '' }));
    tlImgs.forEach((img, i) => {
      img.style.cursor = 'zoom-in';
      img.addEventListener('click', (ev) => { ev.stopPropagation(); openImageLightbox(slides, i); });
    });
  });
  // (3) 任务详情图 grid 也支持
  root.querySelectorAll('.dp-image-grid').forEach(grid => {
    const cells = Array.from(grid.querySelectorAll('.dp-image-cell'));
    if (!cells.length) return;
    const slides = cells
      .map(c => c.querySelector('.dp-image'))
      .filter(Boolean)
      .map(img => ({ cloudFileID: img.dataset.cloudFileId || '', title: img.alt || '' }));
    // 大图里也能删:找到这组图属于哪个任务(详情 sheet 的 body 上有 data-task-id)
    const gridHost = grid.closest('[data-task-id]');
    const gridTaskId = gridHost ? gridHost.dataset.taskId : '';
    const imgIds = cells.map(c => c.dataset.imgId || '');
    const lbOpts = gridTaskId
      ? { onDelete: (k) => _mDeleteTaskImage(gridTaskId, imgIds[k]) }
      : null;
    cells.forEach((cell, i) => {
      const img = cell.querySelector('.dp-image');
      if (!img) return;
      img.style.cursor = 'zoom-in';
      img.addEventListener('click', (ev) => {
        // 删除按钮在图上,得让删除走自己的 handler
        if (ev.target.closest('[data-action="dp-task-del-image"]')) return;
        ev.stopPropagation();
        openImageLightbox(slides, i, lbOpts);
      });
    });
  });
  // (4) 摘要笔记图片 → lightbox(同条 summary 内的图为一组)
  root.querySelectorAll('.sum-item').forEach(item => {
    const imgs = Array.from(item.querySelectorAll('.sum-item-image'));
    if (!imgs.length) return;
    const slides = imgs.map(img => ({ cloudFileID: img.dataset.cloudFileId || '', title: img.alt || '' }));
    imgs.forEach((img, i) => {
      img.style.cursor = 'zoom-in';
      img.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openImageLightbox(slides, i);
      });
    });
  });
  // (5) 作品完成图集 → lightbox(整组可左右切换)
  root.querySelectorAll('.works-finals-grid').forEach(grid => {
    const imgs = Array.from(grid.querySelectorAll('.works-final-img'));
    if (!imgs.length) return;
    const slides = imgs.map(img => ({ cloudFileID: img.dataset.cloudFileId || '', title: img.alt || '' }));
    imgs.forEach((img, i) => {
      img.style.cursor = 'zoom-in';
      img.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openImageLightbox(slides, i);
      });
    });
  });
}

// =========================================================
// ===== 图片 Lightbox(全屏 + 横向 swipe 切换)=====
// =========================================================
// lightbox 是全局单例,这两个跟着每次 open 更新:当前图 index + 本次的删除回调
let _lbOnDelete = null;
let _lbCurIdx = 0;

// opts.onDelete(idx) —— 传了才在右上角出删除按钮(返回 false = 用户取消,不关 lightbox)
function openImageLightbox(images, startIdx, opts) {
  if (!Array.isArray(images) || !images.length) return;
  startIdx = Math.max(0, Math.min(startIdx || 0, images.length - 1));
  _lbOnDelete = (opts && typeof opts.onDelete === 'function') ? opts.onDelete : null;
  let lb = document.getElementById('img-lightbox');
  if (!lb) {
    lb = document.createElement('div');
    lb.id = 'img-lightbox';
    lb.className = 'img-lightbox hidden';
    lb.innerHTML = `
      <div class="img-lb-mask"></div>
      <div class="img-lb-stage">
        <button class="img-lb-del hidden" type="button" aria-label="删除这张图" title="删除"><span class="ico-trash"></span></button>
        <button class="img-lb-close" type="button" aria-label="关闭">×</button>
        <div class="img-lb-viewport">
          <div class="img-lb-track"></div>
        </div>
        <div class="img-lb-foot">
          <span class="img-lb-counter"></span>
          <span class="img-lb-title"></span>
        </div>
      </div>`;
    document.body.appendChild(lb);
    lb.querySelector('.img-lb-mask').addEventListener('click', closeImageLightbox);
    // 删除按钮:lightbox 是全局单例、被多处复用(时间轴/摘要/任务/作品),
    // 只有传了 onDelete 的调用方才显示它 —— 所以 handler 绑一次,读当前的 _lbOnDelete
    const delBtn = lb.querySelector('.img-lb-del');
    const doDel = (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (typeof _lbOnDelete !== 'function') return;
      const fn = _lbOnDelete, i = _lbCurIdx;
      if (fn(i) !== false) closeImageLightbox();
    };
    delBtn.addEventListener('click', doDel);
    delBtn.addEventListener('touchend', doDel, { passive: false });
    const closeBtn = lb.querySelector('.img-lb-close');
    closeBtn.addEventListener('click', closeImageLightbox);
    // touch fallback — 防 iOS Safari 上 viewport touch-action:none 偶发把附近 tap 吞掉
    closeBtn.addEventListener('touchend', (ev) => { ev.preventDefault(); ev.stopPropagation(); closeImageLightbox(); }, { passive: false });
  }
  const track = lb.querySelector('.img-lb-track');
  track.innerHTML = images.map(im => `
    <div class="img-lb-slide">
      <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" data-cloud-file-id="${esc(im.cloudFileID || '')}" alt="${esc(im.title || '')}">
    </div>`).join('');
  // 懒加载:只加载当前 ±2 张 — 跨项目浏览时 slides 可能上百张,不能一次性全发请求
  const _loadSlide = (i) => {
    if (i < 0 || i >= images.length) return;
    const sEl = track.children[i];
    const img = sEl && sEl.querySelector('img[data-cloud-file-id]');
    if (!img || img.dataset.loaded) return;
    img.dataset.loaded = '1';
    getCloudImageUrl(img.dataset.cloudFileId).then(url => { if (url) img.src = url; });
  };
  const _loadAround = (i) => { for (let d = -2; d <= 2; d++) _loadSlide(i + d); };
  let idx = startIdx;
  const counter = lb.querySelector('.img-lb-counter');
  const titleEl = lb.querySelector('.img-lb-title');

  // ===== zoom + pan 状态 (per-lightbox 实例) =====
  let scale = 1, tx = 0, ty = 0;
  const MIN_SCALE = 1, MAX_SCALE = 4, ZOOM_TAP_SCALE = 2.5;
  const getCurImg = () => track.children[idx] && track.children[idx].querySelector('img');
  const setImgTransition = (img, on) => {
    if (img) img.style.transition = on ? 'transform .22s cubic-bezier(.2,.7,.3,1)' : 'none';
  };
  const applyImgTransform = (img) => {
    if (img) img.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
  };
  const clampPan = () => {
    const img = getCurImg();
    if (!img || scale <= 1.001) { tx = 0; ty = 0; return; }
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    // base size 不带 transform — 用 offsetWidth (虽然 img 自身有 max-width 等,offsetWidth 是其 layout box)
    const w = img.offsetWidth * scale;
    const h = img.offsetHeight * scale;
    const maxX = Math.max(0, (w - vw) / 2);
    const maxY = Math.max(0, (h - vh) / 2);
    if (tx > maxX) tx = maxX;
    if (tx < -maxX) tx = -maxX;
    if (ty > maxY) ty = maxY;
    if (ty < -maxY) ty = -maxY;
  };
  const resetZoom = () => { scale = 1; tx = 0; ty = 0; };

  const updateUI = (animate) => {
    track.style.transition = animate ? 'transform .26s cubic-bezier(.2,.7,.3,1)' : 'none';
    track.style.transform = `translateX(${-idx * 100}%)`;
    counter.textContent = `${idx + 1} / ${images.length}`;
    titleEl.textContent = images[idx].title || '';
    _lbCurIdx = idx;          // 删除按钮要知道当前看的是第几张
    _loadAround(idx);
  };
  // 只有调用方给了 onDelete 才露删除按钮(时间轴/作品图不给,就没有)
  const delBtnEl = lb.querySelector('.img-lb-del');
  if (delBtnEl) delBtnEl.classList.toggle('hidden', !_lbOnDelete);
  updateUI(false);

  const viewport = lb.querySelector('.img-lb-viewport');

  // ===== 手势:swipe / pan / pinch / 双击 zoom =====
  let mode = null; // 'swipe' | 'pan' | 'pinch' | null
  let sx = 0, sy = 0, dx = 0, dy = 0, locked = null;
  let stTx = 0, stTy = 0, stScale = 1;
  let stDist = 0, stMidX = 0, stMidY = 0;
  let baseCx = 0, baseCy = 0; // 图像 layout 中心(无 transform)— pinch 锚点
  let lastTapTime = 0, lastTapX = 0, lastTapY = 0;
  const dist2 = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const mid2 = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
  const computeBaseCenter = (img) => {
    if (!img) return;
    const r = img.getBoundingClientRect();
    baseCx = (r.left + r.width / 2) - tx;
    baseCy = (r.top + r.height / 2) - ty;
  };

  const doZoomToPoint = (clientX, clientY, newScale, animate) => {
    const cur = getCurImg();
    if (!cur) return;
    computeBaseCenter(cur);
    // 当前 scale 下, P_local = (client - baseC - tx) / scale
    const pLx = (clientX - baseCx - tx) / scale;
    const pLy = (clientY - baseCy - ty) / scale;
    tx = clientX - baseCx - pLx * newScale;
    ty = clientY - baseCy - pLy * newScale;
    scale = newScale;
    clampPan();
    setImgTransition(cur, !!animate);
    applyImgTransform(cur);
  };

  const onStart = (e) => {
    const ts = e.touches;
    if (!ts) return;
    if (ts.length === 1) {
      const t = ts[0];
      const now = Date.now();
      const isDouble = (now - lastTapTime) < 280
        && Math.abs(t.clientX - lastTapX) < 30
        && Math.abs(t.clientY - lastTapY) < 30;
      if (isDouble) {
        if (scale > 1.05) {
          resetZoom();
          const cur = getCurImg();
          setImgTransition(cur, true);
          applyImgTransform(cur);
        } else {
          doZoomToPoint(t.clientX, t.clientY, ZOOM_TAP_SCALE, true);
        }
        lastTapTime = 0; mode = null;
        if (e.cancelable) e.preventDefault();
        return;
      }
      lastTapTime = now;
      lastTapX = t.clientX; lastTapY = t.clientY;
      sx = t.clientX; sy = t.clientY; dx = 0; dy = 0;
      if (scale > 1.001) {
        mode = 'pan';
        stTx = tx; stTy = ty;
        const cur = getCurImg();
        setImgTransition(cur, false);
      } else {
        mode = 'swipe';
        locked = null;
        track.style.transition = 'none';
      }
    } else if (ts.length === 2) {
      mode = 'pinch';
      stDist = dist2(ts[0], ts[1]);
      const m = mid2(ts[0], ts[1]);
      stMidX = m.x; stMidY = m.y;
      stScale = scale; stTx = tx; stTy = ty;
      const cur = getCurImg();
      computeBaseCenter(cur);
      setImgTransition(cur, false);
      lastTapTime = 0;
    }
  };

  const onMove = (e) => {
    if (!mode) return;
    const ts = e.touches;
    if (!ts) return;
    if (mode === 'pinch') {
      if (ts.length < 2) return;
      const d = dist2(ts[0], ts[1]);
      const m = mid2(ts[0], ts[1]);
      let newScale = stScale * (d / (stDist || 1));
      if (newScale < 0.5) newScale = 0.5;
      if (newScale > MAX_SCALE + 0.5) newScale = MAX_SCALE + 0.5;
      // P_local 用 pinch 起始锚点(stMidX/stMidY 在起始 transform 下的 image-local 坐标)
      const pLx = (stMidX - baseCx - stTx) / stScale;
      const pLy = (stMidY - baseCy - stTy) / stScale;
      tx = m.x - baseCx - pLx * newScale;
      ty = m.y - baseCy - pLy * newScale;
      scale = newScale;
      applyImgTransform(getCurImg());
      if (e.cancelable) e.preventDefault();
    } else if (mode === 'pan') {
      if (ts.length !== 1) return;
      const t = ts[0];
      tx = stTx + (t.clientX - sx);
      ty = stTy + (t.clientY - sy);
      applyImgTransform(getCurImg());
      if (e.cancelable) e.preventDefault();
    } else if (mode === 'swipe') {
      if (ts.length !== 1) return;
      const t = ts[0];
      dx = t.clientX - sx;
      dy = t.clientY - sy;
      if (locked == null && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
        locked = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      }
      if (locked === 'x') {
        const w = viewport.clientWidth;
        track.style.transform = `translateX(${-idx * w + dx}px)`;
        if (e.cancelable) e.preventDefault();
      } else if (locked === 'y') {
        // 上 / 下滑动 — lightbox 跟手指走 + 渐变透明,松手时按 |dy| 判退出
        const stage = lb.querySelector('.img-lb-stage');
        const mask  = lb.querySelector('.img-lb-mask');
        if (stage) {
          stage.style.transition = 'none';
          stage.style.transform = `translateY(${dy}px)`;
        }
        if (mask) {
          mask.style.transition = 'none';
          mask.style.opacity = String(Math.max(0.3, 1 - Math.abs(dy) / 400));
        }
        if (e.cancelable) e.preventDefault();
      }
    }
  };

  const onEnd = (e) => {
    if (!mode) return;
    const ts = e.touches;
    if (mode === 'pinch') {
      let snap = false;
      if (scale < MIN_SCALE) { resetZoom(); snap = true; }
      else if (scale > MAX_SCALE) { scale = MAX_SCALE; snap = true; }
      const cur = getCurImg();
      clampPan();
      setImgTransition(cur, true);
      applyImgTransform(cur);
      // pinch 结束如果还有一根手指,转为 pan(避免下次必须重新触摸)
      if (ts && ts.length === 1 && scale > 1.001) {
        const t = ts[0];
        sx = t.clientX; sy = t.clientY;
        stTx = tx; stTy = ty;
        mode = 'pan';
        setImgTransition(cur, false);
      } else {
        mode = null;
      }
    } else if (mode === 'pan') {
      const cur = getCurImg();
      const bx = tx, by = ty;
      clampPan();
      if (tx !== bx || ty !== by) {
        setImgTransition(cur, true);
        applyImgTransform(cur);
      }
      mode = null;
    } else if (mode === 'swipe') {
      if (locked === 'x') {
        const w = viewport.clientWidth;
        const threshold = w * 0.18;
        if (dx < -threshold && idx < images.length - 1) idx++;
        else if (dx > threshold && idx > 0) idx--;
        resetZoom();
        updateUI(true);
      } else if (locked === 'y') {
        // 上下划:超过 80px 关闭 lightbox;否则平滑还原
        const stage = lb.querySelector('.img-lb-stage');
        const mask  = lb.querySelector('.img-lb-mask');
        if (Math.abs(dy) > 80) {
          closeImageLightbox();
          // 关闭后清掉残留 transform / opacity,免得下次开 lightbox 还带着
          if (stage) { stage.style.transition = ''; stage.style.transform = ''; }
          if (mask)  { mask.style.transition  = ''; mask.style.opacity   = ''; }
        } else {
          if (stage) {
            stage.style.transition = 'transform .22s cubic-bezier(.2,.7,.3,1)';
            stage.style.transform = '';
          }
          if (mask) {
            mask.style.transition = 'opacity .22s';
            mask.style.opacity = '';
          }
        }
      }
      mode = null; locked = null;
    }
  };

  viewport.addEventListener('touchstart', onStart, { passive: false });
  viewport.addEventListener('touchmove', onMove, { passive: false });
  viewport.addEventListener('touchend', onEnd, { passive: false });
  viewport.addEventListener('touchcancel', onEnd, { passive: false });
  lb.classList.remove('hidden');
}
function closeImageLightbox() {
  const lb = document.getElementById('img-lightbox');
  if (lb) lb.classList.add('hidden');
}

// =========================================================
// ===== 日历侧边抽屉 — 对齐桌面 cal-side-panel,可拖任务到日历 =====
// =========================================================
function _ensureCalSideToggleBtn() {
  // Task list now lives in the top bar, clear any old floating instance.
  document.getElementById('cal-side-toggle-btn')?.remove();
}

function _ensureCalSideDrawer() {
  let dr = document.getElementById('cal-side-drawer');
  if (dr) return dr;
  dr = document.createElement('aside');
  dr.id = 'cal-side-drawer';
  dr.className = 'cal-side-drawer hidden';
  dr.innerHTML = `
    <div class="cal-side-drawer-mask" data-action="cal-side-close"></div>
    <div class="cal-side-drawer-body">
      <div class="cal-side-drawer-head">
        <span class="ico-list cal-side-drawer-head-ico"></span>
        <span class="cal-side-drawer-title">任务清单</span>
        <span class="cal-side-drawer-hint">长按拖到日历</span>
        <button class="cal-side-drawer-close" type="button" data-action="cal-side-close" title="关闭">×</button>
      </div>
      <div class="cal-side-drawer-list" id="cal-side-drawer-list"></div>
    </div>`;
  document.body.appendChild(dr);
  dr.querySelectorAll('[data-action="cal-side-close"]').forEach(el => el.addEventListener('click', closeCalSideDrawer));
  return dr;
}

function openCalSideDrawer() {
  const dr = _ensureCalSideDrawer();
  ui.calSideOpen = true; saveUI();
  renderCalSideDrawer();
  dr.classList.remove('hidden');
  // 双 rAF + setTimeout fallback,确保 transition 触发(preview/不可见标签下 rAF 可能不跑)
  setTimeout(() => dr.classList.add('open'), 16);
}
function closeCalSideDrawer() {
  const dr = document.getElementById('cal-side-drawer');
  if (!dr) return;
  ui.calSideOpen = false; saveUI();
  dr.classList.remove('open');
  setTimeout(() => dr.classList.add('hidden'), 280);
}

// ============================================================
// ===== 项目(作品)tab — 移动端项目画廊,对齐桌面 works 模块
// ============================================================
let worksState = {
  filter: { kind: 'all' },   // all | category{id} | uncategorized | tag{path} | rating{stars} | untagged | time{year}
  sort: 'time',              // 'time' | 'custom' | 'updated'
  view: 'list',              // 'list' | 'gallery'(相册模式)
};
// 从 state.settings 还原项目 tab 的视图/排序偏好 — 重开 / 重新登录后保留上次设置
function restoreWorksUiPrefs() {
  const s = (state && state.settings) || {};
  if (s.worksViewMode === 'list' || s.worksViewMode === 'gallery') worksState.view = s.worksViewMode;
  if (['custom', 'time', 'updated', 'time-grouped'].includes(s.worksSortMode)) worksState.sort = s.worksSortMode;
}
// 改项目 tab 视图/排序时:更新运行态 + 持久化进 state.settings + 推云端
function setWorksUiPref(patch) {
  Object.assign(worksState, patch);
  if (state) {
    if (!state.settings) state.settings = {};
    if (patch.view !== undefined) state.settings.worksViewMode = patch.view;
    if (patch.sort !== undefined) state.settings.worksSortMode = patch.sort;
    pushState();
  }
  closePopover();
  renderAll();
}

function worksProjects() {
  return (state.projects || []).filter(p => (p.kind || 'project') === 'project');
}
// 某分类的所有子孙分类 id(含自己)
function worksCategoryDescendants(catId) {
  const ids = new Set([catId]);
  let added = true;
  while (added) {
    added = false;
    for (const c of (state.workCategories || [])) {
      if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); added = true; }
    }
  }
  return ids;
}
function filterWorksList(list) {
  const f = worksState.filter || { kind: 'all' };
  if (f.kind === 'category') {
    const ids = worksCategoryDescendants(f.id);
    return list.filter(p => p.categoryId && ids.has(p.categoryId));
  }
  if (f.kind === 'uncategorized') return list.filter(p => !p.categoryId);
  if (f.kind === 'untagged') return list.filter(p => !(p.tags || []).length && !(p.workTags || []).length);
  if (f.kind === 'tag') return list.filter(p => {
    const all = [...(p.tags || []), ...(p.workTags || [])];
    return all.some(t => t === f.path || t.startsWith(f.path + '/'));
  });
  if (f.kind === 'rating') return list.filter(p => (p.rating || 0) === f.stars);
  if (f.kind === 'time') return list.filter(p => p.completedAt && new Date(p.completedAt).getFullYear() === f.year);
  return list;
}
// 项目「最近更新」时间 = max(updatedAt, createdAt, 最新时间轴节点 ts)
function _worksUpdatedTs(p) {
  let t = Math.max(p.updatedAt || 0, p.createdAt || 0);
  if (Array.isArray(p.timeline)) {
    for (const n of p.timeline) { if (n && n.ts > t) t = n.ts; }
  }
  return t;
}
function sortWorksList(list) {
  return list.slice().sort((a, b) => {
    if (worksState.sort === 'custom') return (a.order || 0) - (b.order || 0);
    if (worksState.sort === 'updated') return _worksUpdatedTs(b) - _worksUpdatedTs(a);
    const ta = a.completedAt || a.dueEnd || a.dueStart || a.createdAt || 0;
    const tb = b.completedAt || b.dueEnd || b.dueStart || b.createdAt || 0;
    return tb - ta;
  });
}
function worksStatusOf(p) {
  if (p.completedAt || p.archived) return 'done';
  if (p.status === 'pending') return 'pending';
  return 'active';
}
const WORKS_STATUS_TEXT = { done: '已完成', pending: '未开始', active: '进行中' };

// 项目封面云图 ID — 跟随桌面端逻辑:显式封面 → 完成图集首图 → 时间轴最新带图节点
function worksCoverCloudID(p) {
  if (!p) return null;
  if (p.coverImageCloudID) return p.coverImageCloudID;
  const finals = (p.finalImages || []).filter(f => f && f.cloudFileID);
  if (finals.length) return finals[0].cloudFileID;
  const tlImgs = (p.timeline || []).filter(n => n && n.cloudFileID);
  if (tlImgs.length) {
    tlImgs.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return tlImgs[0].cloudFileID;
  }
  return null;
}

// ── 项目封面图后台预缓存 ───────────────────────────────────────────
// 一劳永逸方案:把所有项目封面缩略图「慢慢地」逐个抓下来存进 Cache Storage。
// · 后台串行下载,每张间隔一下 → 不会一次性涌入大量请求把页面压垮/掉线
// · 存进持久缓存后,以后每次进项目 tab 都直接本地出图,零网络请求
// · 已缓存的自动跳过 → 只有第一次会真正下载,以后几乎瞬间完成
let _prefetchState = { running: false, done: 0, total: 0 };
function _worksTabSubtitle() {
  const total = worksProjects().length;
  if (_prefetchState.running) return `${total} 个项目 · 预缓存 ${_prefetchState.done}/${_prefetchState.total}`;
  return total ? `${total} 个项目` : '';
}
function _refreshWorksSubtitle() {
  if (ui.tab === 'works') { const el = $('topbar-subtitle'); if (el) el.textContent = _worksTabSubtitle(); }
}
async function prefetchWorksCovers() {
  if (_prefetchState.running || !tcbApp || !uid) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  // iOS Safari 整个 tab 内存预算 ~384MB。370 个项目 × 2 个尺寸 = 740 张图,
  // 哪怕 200ms 一张串行抓,fetch Response buffer + Cache API put 累计能撑爆。
  // iOS 上完全跳过预缓存,等用户实际滚到时再走 IntersectionObserver 懒加载
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  if (isIOS) {
    psLog('LOG', 'prefetchWorksCovers SKIP (iOS — memory protection)');
    return;
  }
  let cache = null;
  try { cache = window.caches ? await caches.open(_IMG_CACHE_NAME) : null; } catch (_) {}
  if (!cache) return;
  // 收集所有项目封面 — 列表(320)+ 相册(480)两种尺寸都缓上,两个视图都能秒出
  const SIZES = [480, 320];
  const want = [];
  const seen = new Set();
  for (const p of worksProjects()) {
    const fid = worksCoverCloudID(p);
    if (!fid) continue;
    for (const thumb of SIZES) {
      const k = fid + '@' + thumb;
      if (!seen.has(k)) { seen.add(k); want.push({ fid, thumb }); }
    }
  }
  psLog('LOG', 'prefetchWorksCovers start: want=' + want.length);
  // 过滤掉已缓存的
  const todo = [];
  for (const t of want) {
    try { if (!(await cache.match(_imgCacheKey(t.fid, t.thumb)))) todo.push(t); }
    catch (_) { todo.push(t); }
  }
  if (!todo.length) return;   // 全缓存好了
  _prefetchState = { running: true, done: 0, total: todo.length };
  _refreshWorksSubtitle();
  // 批量解析临时 URL(只是拿 URL 字符串,很轻)
  const fids = Array.from(new Set(todo.map(t => t.fid)))
    .filter(fid => { const c = _cloudImageCache.get(fid); return !(c && c.expiry > Date.now()); });
  for (let i = 0; i < fids.length; i += 50) {
    try {
      const res = await tcbApp.getTempFileURL({ fileList: fids.slice(i, i + 50) });
      for (const item of ((res && res.fileList) || [])) {
        if (item && item.code === 'SUCCESS' && item.tempFileURL && item.fileID) {
          _cloudImageCache.set(item.fileID, { url: item.tempFileURL, expiry: Date.now() + 110 * 60 * 1000 });
        }
      }
    } catch (_) {}
  }
  // 逐个慢抓 — 每张之间歇 200ms,温和不压垮
  for (const t of todo) {
    const c = _cloudImageCache.get(t.fid);
    if (c && c.url) {
      try {
        const r = await fetch(_thumbifyUrl(c.url, t.thumb));
        if (r && r.ok) await cache.put(_imgCacheKey(t.fid, t.thumb), r);
      } catch (_) {}
    }
    _prefetchState.done++;
    _refreshWorksSubtitle();
    await new Promise(res => setTimeout(res, 200));
  }
  _prefetchState.running = false;
  _refreshWorksSubtitle();
}

function worksCardHtml(p) {
  const status = worksStatusOf(p);
  const rating = p.rating || 0;
  const stars = rating
    ? `<span class="works-card-stars">${'★'.repeat(rating)}<span class="works-card-stars-dim">${'★'.repeat(5 - rating)}</span></span>`
    : '';
  const allTags = Array.from(new Set([...(p.tags || []), ...(p.workTags || [])]));
  const tagsHtml = allTags.slice(0, 4).map(t =>
    `<span class="works-card-tag" data-works-tag="${esc(t)}">#${esc(t.split('/').pop())}</span>`).join('');
  const metaParts = [];
  const dt = p.completedAt || p.dueEnd || p.dueStart;
  if (dt) metaParts.push((p.completedAt ? '完成 ' : '') + fmtDate(dt));
  if (p.clientName) metaParts.push(esc(p.clientName));
  const pay = formatPayment(p.payment); if (pay) metaParts.push(esc(pay));
  const ms = projectFocusMs(p.id); if (ms > 0) metaParts.push(esc(fmtFocusMs(ms)));
  const color = p.color || '#8b8f96';
  const initial = esc((p.name || '?').slice(0, 1));
  const coverCloudID = worksCoverCloudID(p);
  const thumbHtml = coverCloudID
    ? `<div class="works-card-thumb works-card-thumb-img"><img class="works-card-cover" loading="lazy" data-cloud-file-id="${esc(coverCloudID)}" data-cloud-thumb="320" alt="${esc(p.name || '')}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="></div>`
    : `<div class="works-card-thumb" style="background:${esc(color)}">${initial}</div>`;
  return `<div class="works-card" data-works-card="${esc(p.id)}">
    ${thumbHtml}
    <div class="works-card-main">
      <div class="works-card-top">
        <span class="works-card-name">${esc(p.name || '未命名')}</span>
        <span class="works-card-status works-card-status-${status}">${WORKS_STATUS_TEXT[status]}</span>
      </div>
      ${stars}
      ${tagsHtml ? `<div class="works-card-tags">${tagsHtml}</div>` : ''}
      ${metaParts.length ? `<div class="works-card-meta">${metaParts.join(' · ')}</div>` : ''}
    </div>
  </div>`;
}

// 相册模式的封面格子
function worksGalleryCellHtml(p) {
  const coverID = worksCoverCloudID(p);
  const _ph = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const inner = coverID
    ? `<img class="works-gallery-img" loading="lazy" data-cloud-file-id="${esc(coverID)}" data-cloud-thumb="480" alt="${esc(p.name || '')}" src="${_ph}">`
    : `<div class="works-gallery-noimg" style="background:${esc(p.color || '#8b8f96')}">${esc((p.name || '?').slice(0, 1))}</div>`;
  // 右下角进入项目详情入口 — 点格子本身是看大图, 这个按钮单独走详情 sheet
  const detailBtn = `<button class="works-gallery-detail-btn" data-works-detail="${esc(p.id)}" title="进入项目详情"><span class="ico-list"></span></button>`;
  return `<div class="works-gallery-cell" data-works-cell="${esc(p.id)}" title="${esc(p.name || '')}">${inner}${detailBtn}</div>`;
}

function renderWorksTab(view) {
  const all = worksProjects();
  const filtered = sortWorksList(filterWorksList(all));
  const isGallery = worksState.view === 'gallery';
  const grouped = worksState.sort === 'time-grouped';
  const _monthKey = (p) => {
    const ts = p.completedAt || p.dueEnd || p.dueStart || p.createdAt || 0;
    if (!ts) return '__none__';
    const d = new Date(ts);
    return d.getFullYear() + '-' + (d.getMonth() + 1);
  };
  const _monthLabel = (p) => {
    const ts = p.completedAt || p.dueEnd || p.dueStart || p.createdAt || 0;
    if (!ts) return '无日期';
    const d = new Date(ts);
    return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月';
  };
  const groupedHtml = (renderItem, dividerExtra) => {
    let html = ''; let cur = null;
    for (const p of filtered) {
      const k = _monthKey(p);
      if (k !== cur) {
        cur = k;
        html += `<div class="works-month-divider ${dividerExtra || ''}"><span>${esc(_monthLabel(p))}</span></div>`;
      }
      html += renderItem(p);
    }
    return html;
  };
  const body = !filtered.length
    ? `<div class="empty" style="padding:32px 18px;">没有符合条件的项目</div>`
    : grouped
      ? (isGallery
          ? `<div class="works-gallery">${groupedHtml(worksGalleryCellHtml, 'works-month-divider-gallery')}</div>`
          : `<div class="works-list">${groupedHtml(worksCardHtml)}</div>`)
      : (isGallery
          ? `<div class="works-gallery">${filtered.map(worksGalleryCellHtml).join('')}</div>`
          : `<div class="works-list">${filtered.map(worksCardHtml).join('')}</div>`);
  view.innerHTML = `<div class="works-wrap">${body}</div>`;
  view.querySelectorAll('[data-works-card]').forEach(c => c.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-works-tag]')) return;
    // 点缩略图 → 看项目大图;点右侧文字区 → 进项目详情
    if (ev.target.closest('.works-card-thumb')) openWorksImages(c.dataset.worksCard);
    else openWorksDetailSheet(c.dataset.worksCard);
  }));
  // 相册格子 → 点开看大图 (右下角 detail btn 单独捕获, stopPropagation 不冒到这里)
  view.querySelectorAll('[data-works-cell]').forEach(c => c.addEventListener('click', (ev) => {
    if (ev.target && ev.target.closest && ev.target.closest('[data-works-detail]')) return;
    openWorksImages(c.dataset.worksCell);
  }));
  // 相册格子右下角 → 进入项目详情 sheet (不是大图)
  view.querySelectorAll('[data-works-detail]').forEach(b => b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openWorksDetailSheet(b.dataset.worksDetail);
  }));
  view.querySelectorAll('[data-works-tag]').forEach(t => t.addEventListener('click', (ev) => {
    ev.stopPropagation();
    worksState.filter = { kind: 'tag', path: t.dataset.worksTag };
    renderAll();
  }));
  // 异步加载项目卡片封面大图(云存储)
  if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(view);
}

// 取一个项目的灯箱图组(完成图集;没有则封面)
function _worksProjectSlides(p) {
  const finals = (p.finalImages || []).filter(f => f && f.cloudFileID);
  if (finals.length) return finals.map(f => ({ cloudFileID: f.cloudFileID, title: p.name || '' }));
  const coverID = worksCoverCloudID(p);
  return coverID ? [{ cloudFileID: coverID, title: p.name || '' }] : [];
}
// 点项目缩略图 → 看大图;左右滑跨项目 — slides 拼接当前列表里所有项目的图
function openWorksImages(pid) {
  const p0 = state.projects.find(x => x.id === pid);
  if (!p0) return;
  if (!_worksProjectSlides(p0).length) { openWorksDetailSheet(pid); return; }   // 这个项目没图 → 开详情
  // 按项目页当前可见顺序拼所有项目的图,起点 = 点中项目的封面
  const list = sortWorksList(filterWorksList(worksProjects()));
  const p0cover = worksCoverCloudID(p0);
  const slides = [];
  let startIdx = 0;
  for (const p of list) {
    const imgs = _worksProjectSlides(p);
    if (p.id === pid) {
      const off = imgs.findIndex(im => im.cloudFileID === p0cover);
      startIdx = slides.length + (off < 0 ? 0 : off);
    }
    for (const im of imgs) slides.push(im);
  }
  if (!slides.length) { openWorksDetailSheet(pid); return; }
  openImageLightbox(slides, Math.min(startIdx, slides.length - 1));
}

function openWorksDetailSheet(pid) {
  const p = state.projects.find(x => x.id === pid);
  if (!p) return;
  const status = worksStatusOf(p);
  const rating = p.rating || 0;
  const starsHtml = `<span class="works-detail-stars">${'★'.repeat(rating)}<span class="works-card-stars-dim">${'★'.repeat(5 - rating)}</span></span>`;
  const cat = (state.workCategories || []).find(c => c.id === p.categoryId);
  const allTags = Array.from(new Set([...(p.tags || []), ...(p.workTags || [])]));
  const tagsHtml = allTags.length
    ? `<div class="works-detail-tags">${allTags.map(t => `<span class="works-card-tag">#${esc(t)}</span>`).join('')}</div>`
    : '<span class="proj-info-placeholder">无标签</span>';
  const focusMs = projectFocusMs(pid);
  const sessionCount = (state.sessions || []).filter(s => s.projectId === pid).length;
  const fmtRange = (a, b) => {
    if (a && b) return `${fmtDate(a)} ~ ${fmtDate(b)}`;
    if (b) return `截止 ${fmtDate(b)}`;
    if (a) return `开始 ${fmtDate(a)}`;
    return '';
  };
  const dueText = fmtRange(p.dueStart, p.dueEnd);
  const galleryNote = (p.galleryNote || '').trim();
  const color = p.color || '#8b8f96';
  const _imgPlaceholder = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  // 完成图集(只取已同步云端的)+ 封面缩略(跟随桌面逻辑:显式封面→完成图→时间轴最新带图节点)
  const finals = (p.finalImages || []).filter(f => f && f.cloudFileID);
  const detailCoverID = worksCoverCloudID(p);
  const detailThumb = detailCoverID
    ? `<div class="works-card-thumb works-detail-thumb works-card-thumb-img"><img class="works-card-cover" data-cloud-file-id="${esc(detailCoverID)}" alt="${esc(p.name || '')}" src="${_imgPlaceholder}"></div>`
    : `<div class="works-card-thumb works-detail-thumb" style="background:${esc(color)}">${esc((p.name || '?').slice(0, 1))}</div>`;
  const finalsHtml = finals.length
    ? `<div class="section-title" style="padding:14px 0 6px;">完成图集 · ${finals.length}</div>
       <div class="works-finals-grid">${finals.map(f =>
         `<div class="works-final-cell"><img class="works-final-img" loading="lazy" data-cloud-file-id="${esc(f.cloudFileID)}" alt="${esc(f.name || '')}" src="${_imgPlaceholder}"></div>`
       ).join('')}</div>`
    : '';

  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content works-detail">
      <div class="works-detail-head">
        ${detailThumb}
        <div class="works-detail-headmain">
          <div class="works-detail-name">${esc(p.name || '未命名')}</div>
          <div class="works-detail-badges">
            <span class="works-card-status works-card-status-${status}">${WORKS_STATUS_TEXT[status]}</span>
            ${rating ? starsHtml : ''}
          </div>
        </div>
        <button class="works-detail-edit" data-works-edit type="button" title="编辑信息"><span class="ico-edit"></span></button>
      </div>

      <div class="proj-info-list works-detail-info">
        <div class="proj-info-row">
          <span class="proj-info-key">分类</span>
          <span class="proj-info-val">${cat ? esc(cat.name) : '<span class="proj-info-placeholder">未分类</span>'}</span>
        </div>
        <div class="proj-info-row proj-info-row-multiline">
          <span class="proj-info-key">标签</span>
          <span class="proj-info-val">${tagsHtml}</span>
        </div>
        <div class="proj-info-row">
          <span class="proj-info-key">薪酬</span>
          <span class="proj-info-val">${formatPayment(p.payment) ? esc(formatPayment(p.payment)) : '<span class="proj-info-placeholder">未设</span>'}</span>
        </div>
        <div class="proj-info-row">
          <span class="proj-info-key">客户</span>
          <span class="proj-info-val">${p.clientName ? esc(p.clientName) + (p.clientContact ? ' · ' + esc(p.clientContact) : '') : '<span class="proj-info-placeholder">未设</span>'}</span>
        </div>
        <div class="proj-info-row">
          <span class="proj-info-key">周期</span>
          <span class="proj-info-val">${dueText ? esc(dueText) : '<span class="proj-info-placeholder">未设</span>'}</span>
        </div>
        ${p.completedAt ? `<div class="proj-info-row">
          <span class="proj-info-key">完成于</span>
          <span class="proj-info-val">${esc(fmtDate(p.completedAt))}</span>
        </div>` : ''}
        <div class="proj-info-row">
          <span class="proj-info-key">累计专注</span>
          <span class="proj-info-val">${esc(fmtFocusMs(focusMs))} · ${sessionCount} 次</span>
        </div>
        ${galleryNote ? `<div class="proj-info-row proj-info-row-multiline">
          <span class="proj-info-key">简介</span>
          <span class="proj-info-val">${esc(galleryNote)}</span>
        </div>` : ''}
        ${(p.note || '').trim() ? `<div class="proj-info-row proj-info-row-multiline">
          <span class="proj-info-key">备注</span>
          <span class="proj-info-val">${esc((p.note || '').trim())}</span>
        </div>` : ''}
      </div>

      ${finalsHtml}

      <div class="section-title" style="padding:14px 0 6px;">时间轴</div>
      ${projectTimelineBodyHtml(pid)}
    </div>
  `, (body) => {
    bindCloudTimelineImages(body);
    const editBtnEl = body.querySelector('[data-works-edit]');
    if (editBtnEl) editBtnEl.onclick = () => openWorksEditSheet(pid);
    // 头部封面缩略图 → 点击看大图(并入完成图集那一组)
    const coverThumb = body.querySelector('.works-detail-thumb .works-card-cover');
    if (coverThumb) {
      coverThumb.style.cursor = 'zoom-in';
      coverThumb.addEventListener('click', () => {
        if (finals.length) {
          const slides = finals.map(f => ({ cloudFileID: f.cloudFileID, title: f.name || '' }));
          let start = finals.findIndex(f => f.cloudFileID === detailCoverID);
          openImageLightbox(slides, start < 0 ? 0 : start);
        } else if (detailCoverID) {
          openImageLightbox([{ cloudFileID: detailCoverID, title: p.name || '' }], 0);
        }
      });
    }
  });
}

// 项目信息编辑 — 状态 / 完成日期 / 期限 / 客户 / 薪酬 / 评分(对齐桌面端能编辑的字段)
function openWorksEditSheet(pid) {
  const p = state.projects.find(x => x.id === pid);
  if (!p) return;
  let pendingStatus = worksStatusOf(p);
  let pendingRating = p.rating || 0;
  const pay = p.payment || {};
  const UNIT_OPTS = [['none', '无'], ['hundred', '百'], ['thousand', '千'], ['tenK', '万']];
  const dInput = (ts) => ts ? tsToDateInput(ts) : '';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">编辑项目信息</div>
      <div class="form-row" style="align-items:flex-start;">
        <label>状态</label>
        <div class="we-status-pills">
          ${['pending', 'active', 'done'].map(s =>
            `<button class="we-status-pill ${s === pendingStatus ? 'active' : ''}" data-we-status="${s}" type="button">${WORKS_STATUS_TEXT[s]}</button>`).join('')}
        </div>
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>完成日期</label>
        <div class="we-date-wrap">
          <input type="date" id="we-completed" value="${esc(dInput(p.completedAt))}">
          <button class="we-mini-btn" id="we-use-due" type="button">用截止</button>
        </div>
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>开始日期</label>
        <input type="date" id="we-start" value="${esc(dInput(p.dueStart))}">
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>截止日期</label>
        <input type="date" id="we-end" value="${esc(dInput(p.dueEnd))}">
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>客户</label>
        <input type="text" id="we-client" value="${esc(p.clientName || '')}" placeholder="客户 / 来源">
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>联系</label>
        <input type="text" id="we-contact" value="${esc(p.clientContact || '')}" placeholder="联系方式(可选)">
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>薪酬</label>
        <div class="we-pay-wrap">
          <input type="number" id="we-pay-val" value="${pay.value ? esc(String(pay.value)) : ''}" placeholder="金额" step="0.01" min="0">
          <select id="we-pay-unit">
            ${UNIT_OPTS.map(([v, l]) => `<option value="${v}" ${(pay.unit || 'none') === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>评分</label>
        <div class="we-stars">
          ${[1, 2, 3, 4, 5].map(s => `<button class="we-star ${s <= pendingRating ? 'on' : ''}" data-we-star="${s}" type="button">★</button>`).join('')}
        </div>
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    body.querySelectorAll('[data-we-status]').forEach(b => b.onclick = () => {
      pendingStatus = b.dataset.weStatus;
      body.querySelectorAll('[data-we-status]').forEach(x => x.classList.toggle('active', x === b));
    });
    body.querySelectorAll('[data-we-star]').forEach(b => b.onclick = () => {
      const s = parseInt(b.dataset.weStar, 10);
      pendingRating = (pendingRating === s) ? 0 : s;   // 再点当前分 = 清零
      body.querySelectorAll('[data-we-star]').forEach(x => x.classList.toggle('on', parseInt(x.dataset.weStar, 10) <= pendingRating));
    });
    body.querySelector('#we-use-due').onclick = () => {
      const v = body.querySelector('#we-end').value || body.querySelector('#we-start').value;
      if (!v) { showToast('还没设截止日期'); return; }
      body.querySelector('#we-completed').value = v;
    };
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const parseD = (s) => s ? (combineDateAndTime(s, '') || null) : null;
      p.status = pendingStatus;
      if (pendingStatus === 'done') {
        p.completedAt = parseD(body.querySelector('#we-completed').value) || p.completedAt || Date.now();
        p.archived = true;
      } else {
        p.completedAt = null;
        p.archived = false;
      }
      p.dueStart = parseD(body.querySelector('#we-start').value);
      p.dueEnd = parseD(body.querySelector('#we-end').value);
      p.clientName = body.querySelector('#we-client').value.trim();
      p.clientContact = body.querySelector('#we-contact').value.trim();
      const pv = parseFloat(body.querySelector('#we-pay-val').value);
      p.payment = {
        value: Number.isFinite(pv) && pv > 0 ? pv : 0,
        unit: body.querySelector('#we-pay-unit').value || 'none',
        currencyId: (p.payment && p.payment.currencyId) || 'CNY',
      };
      p.rating = pendingRating;
      p.updatedAt = Date.now();
      pushState();
      closeSheet();
      openWorksDetailSheet(pid);
      renderAll();
    };
  });
}

// ============================================================
// ===== 账本 tab — 查看月/季/年收支 + 预算 + 资产 + 流水;手动记一笔
// ============================================================
let ledgerMState = { monthTs: 0, view: 'month' };   // monthTs = 当前月 startOfMonth ms
let _lgAddDraft = {};
function _ledgerCurMonthTs() {
  if (!ledgerMState.monthTs) {
    const d = new Date();
    ledgerMState.monthTs = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }
  return ledgerMState.monthTs;
}
function _ledgerMoney(n) {
  const v = Math.round((n || 0) * 100) / 100;
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function _ledgerViewMonths() { return ledgerMState.view === 'year' ? 12 : ledgerMState.view === 'quarter' ? 3 : 1; }
function _ledgerViewWord() { return ledgerMState.view === 'year' ? '年度' : ledgerMState.view === 'quarter' ? '季度' : '月度'; }
function _ledgerViewLabel() {
  const m = new Date(_ledgerCurMonthTs());
  if (ledgerMState.view === 'year') return `${m.getFullYear()} 年`;
  if (ledgerMState.view === 'quarter') return `${m.getFullYear()} 年 Q${Math.floor(m.getMonth() / 3) + 1}`;
  return `${m.getFullYear()} 年 ${m.getMonth() + 1} 月`;
}
function _ledgerViewRange() {
  const m = new Date(_ledgerCurMonthTs());
  if (ledgerMState.view === 'year') {
    const y = m.getFullYear();
    return { start: new Date(y, 0, 1).getTime(), end: new Date(y + 1, 0, 1).getTime() };
  }
  if (ledgerMState.view === 'quarter') {
    const q = Math.floor(m.getMonth() / 3);
    return { start: new Date(m.getFullYear(), q * 3, 1).getTime(), end: new Date(m.getFullYear(), q * 3 + 3, 1).getTime() };
  }
  return { start: m.getTime(), end: new Date(m.getFullYear(), m.getMonth() + 1, 1).getTime() };
}
function _ledgerViewTx() {
  const { start, end } = _ledgerViewRange();
  return ((state.ledger && state.ledger.transactions) || []).filter(t => t.ts >= start && t.ts < end);
}
function _ledgerNav(dir) {
  const m = new Date(_ledgerCurMonthTs());
  if (ledgerMState.view === 'year') m.setFullYear(m.getFullYear() + dir);
  else if (ledgerMState.view === 'quarter') m.setMonth(m.getMonth() + dir * 3);
  else m.setMonth(m.getMonth() + dir);
  ledgerMState.monthTs = new Date(m.getFullYear(), m.getMonth(), 1).getTime();
  renderAll();
}
function _ledgerCatById(id) { return ((state.ledger && state.ledger.categories) || []).find(c => c.id === id) || null; }

// ===== 重复任务的「检查事项」per-occurrence 完成态(对齐桌面 _isPerOccChecklist 等) =====
function _isRecurringTaskM(t) {
  return !!(t && Array.isArray(t.schedules) && t.schedules.some(s => s && s.repeat && s.repeat !== 'none'));
}
function _occDayKeyM(occStart) {
  if (occStart == null) return null;
  const d = new Date(occStart);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
// 「今天对应的 occurrence」— 跟自然时间走,不看 completedOccurrences。
// 用来作 checklist 上下文,这样勾的检查事项只属于今天那次出现,明天另算
function _currentOccurrenceForTaskM(task) {
  const schedules = (task.schedules || []).filter(s => s && s.start && s.repeat && s.repeat !== 'none');
  if (!schedules.length) return null;
  const today0 = (() => { const d = new Date(); d.setHours(0,0,0,0); return d.getTime(); })();
  const today1 = today0 + 86400000;
  let bestTs = null;
  for (const s of schedules) {
    let occ = new Date(s.start);
    if (s.repeat === 'workday' && (occ.getDay() === 0 || occ.getDay() === 6)) {
      do { occ.setDate(occ.getDate() + 1); } while (occ.getDay() === 0 || occ.getDay() === 6);
    }
    let safety = 5000;
    while (safety-- > 0 && occ.getTime() < today0) {
      const next = new Date(occ);
      if (s.repeat === 'daily') next.setDate(next.getDate() + 1);
      else if (s.repeat === 'weekly') next.setDate(next.getDate() + 7);
      else if (s.repeat === 'monthly') next.setMonth(next.getMonth() + 1);
      else if (s.repeat === 'workday') {
        do { next.setDate(next.getDate() + 1); } while (next.getDay() === 0 || next.getDay() === 6);
      } else { occ = null; break; }
      occ = next;
    }
    if (!occ) continue;
    const ts = occ.getTime();
    if (ts >= today0 && ts < today1) return ts;
    if (bestTs === null || ts < bestTs) bestTs = ts;
  }
  return bestTs;
}
// 切换检查事项在该 occurrence 的勾选状态
function _toggleSubtaskForM(sub, parent, occStart) {
  if (!sub || sub.checklistItem !== true || !_isRecurringTaskM(parent) || occStart == null) {
    // 普通路径:写 sub.done
    sub.done = !sub.done; sub.doneAt = sub.done ? Date.now() : null; sub.updatedAt = Date.now();
    if (sub.done) _playCompletionSoundM();
    return;
  }
  const key = _occDayKeyM(occStart);
  if (!parent.subtaskCompletions) parent.subtaskCompletions = {};
  // 同时迁移老 ts key 到规范化 day key,避免数据分散
  if (parent.subtaskCompletions[occStart] && occStart !== key) {
    parent.subtaskCompletions[key] = Object.assign({}, parent.subtaskCompletions[key] || {}, parent.subtaskCompletions[occStart]);
    delete parent.subtaskCompletions[occStart];
  }
  if (!parent.subtaskCompletions[key]) parent.subtaskCompletions[key] = {};
  const occ = parent.subtaskCompletions[key];
  if (occ[sub.id]) delete occ[sub.id]; else { occ[sub.id] = true; _playCompletionSoundM(); }
  if (!Object.keys(occ).length) delete parent.subtaskCompletions[key];
  parent.updatedAt = Date.now();
}

// ===== 消耗品(对齐桌面端 state.ledger.consumables 结构) =====
// c = { id, name, unit, purchases:[{id,ts,qty,price}], genEvent?, nextEventId?, checklistItem? }
// 容错数字解析:中文输入法下「1」可能是全角「１」(U+FF11),原生 parseFloat 会失败
function _parseConsNum(s) {
  if (s == null) return 0;
  let str = String(s).trim();
  if (!str) return 0;
  str = str.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  str = str.replace(/[．。]/g, '.').replace(/[,,\s]/g, '');
  const n = parseFloat(str);
  return Number.isFinite(n) ? n : 0;
}
function _consumableFmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function _consumableFmtNum(n, digits) {
  if (n == null || !isFinite(n)) return '—';
  if (n === 0) return '0';
  const d = digits != null ? digits : (n >= 100 ? 0 : n >= 10 ? 1 : 2);
  return (Math.round(n * Math.pow(10, d)) / Math.pow(10, d)).toLocaleString('zh-CN');
}
function _consumableStats(c) {
  const ps = ((c && c.purchases) || [])
    .filter(p => p && p.ts)
    .map(p => ({ ts: +p.ts, qty: Math.max(0, +p.qty || 0), price: Math.max(0, +p.price || 0) }))
    .sort((a, b) => a.ts - b.ts);
  const n = ps.length;
  if (n === 0) return { empty: true };
  const totalQty   = ps.reduce((s, p) => s + p.qty, 0);
  const totalSpend = ps.reduce((s, p) => s + p.price, 0);
  const lastTs  = ps[n - 1].ts;
  const lastQty = ps[n - 1].qty;
  const firstTs = ps[0].ts;
  const avgUnitPrice = totalQty > 0 ? totalSpend / totalQty : 0;
  if (n < 2) return { lastTs, lastQty, totalQty, totalSpend, avgUnitPrice, needMore: true };
  // 消耗速率:用「除最后一笔外的总数量」÷ 跨度天数(最后一笔还没用,不能算进消耗)
  const consumedQty = Math.max(0, totalQty - lastQty);
  const spanDays = Math.max(1, (lastTs - firstTs) / 86400000);
  const perDayQty = consumedQty / spanDays;
  const perMonth   = perDayQty * 30;
  const perYear    = perDayQty * 365;
  const costPerMonth = avgUnitPrice * perMonth;
  const costPerYear  = avgUnitPrice * perYear;
  let runoutDays = 0, nextTs = null;
  if (perDayQty > 0 && lastQty > 0) {
    runoutDays = lastQty / perDayQty;
    nextTs = lastTs + runoutDays * 86400000;
  }
  return { lastTs, lastQty, totalQty, totalSpend, avgUnitPrice, perMonth, perYear, costPerMonth, costPerYear, runoutDays, nextTs };
}

function renderLedgerTab(view) {
  const lg = state.ledger || {};
  const cats = lg.categories || [];
  const vtx = _ledgerViewTx();
  const expTx = vtx.filter(t => t.dir === 'expense');
  const incTx = vtx.filter(t => t.dir === 'income');
  const expTotal = expTx.reduce((s, t) => s + t.amount, 0);
  const incTotal = incTx.reduce((s, t) => s + t.amount, 0);
  const byCat = (txs) => {
    const m = new Map();
    for (const t of txs) {
      const k = t.categoryId || '__none__';
      if (!m.has(k)) m.set(k, { amt: 0, txs: [] });
      const o = m.get(k); o.amt += t.amount; o.txs.push(t);
    }
    return Array.from(m.entries()).map(([id, o]) => {
      const c = id === '__none__' ? null : _ledgerCatById(id);
      return { id, amt: o.amt, txs: o.txs, name: c ? c.name : '未分类', color: c ? c.color : '#9aa0a8' };
    }).sort((a, b) => b.amt - a.amt);
  };
  const expRows = byCat(expTx), incRows = byCat(incTx);
  const vm = _ledgerViewMonths();
  const expCats = cats.filter(c => (c.kind || 'expense') === 'expense');
  const catBudgetSum = expCats.reduce((s, c) => s + ((c.monthBudget || 0) * vm), 0);
  const totalBudget = Math.max((lg.monthBudget || 0) * vm, catBudgetSum);
  const assetTotal = (lg.accounts || []).reduce((s, a) => s + (a.amount || 0), 0);

  const breakdown = (rows, total, tappable) => {
    if (!rows.length) return '<div class="lg-empty">这段时间没有记录</div>';
    const bar = `<div class="lg-bar">${rows.map(r => {
      const pct = total > 0 ? r.amt / total * 100 : 0;
      return `<span class="lg-bar-seg" style="width:${pct}%;background:${esc(r.color)}"></span>`;
    }).join('')}</div>`;
    const lines = rows.map(r => `<div class="lg-cat-line${tappable ? ' lg-cat-line-tap' : ''}"${tappable ? ` data-lg-cat-detail="${esc(r.id)}"` : ''}>
      <span class="lg-dot" style="background:${esc(r.color)}"></span>
      <span class="lg-cat-name">${esc(r.name)}</span>
      <span class="lg-cat-pct">${total > 0 ? Math.round(r.amt / total * 100) : 0}%</span>
      <span class="lg-cat-amt" style="color:${esc(r.color)}">¥${_ledgerMoney(r.amt)}</span>
      ${tappable ? '<span class="lg-cat-chev">›</span>' : ''}
    </div>`).join('');
    return bar + `<div class="lg-cat-lines">${lines}</div>`;
  };

  view.innerHTML = `
    <div class="lg-view">
      <div class="lg-card">
        <div class="lg-card-head"><span class="lg-card-title">${_ledgerViewWord()}支出</span>
          <span class="lg-card-num exp">¥${_ledgerMoney(expTotal)}</span></div>
        ${breakdown(expRows, expTotal, true)}
      </div>
      <div class="lg-card">
        <div class="lg-card-head"><span class="lg-card-title">${_ledgerViewWord()}收入</span>
          <span class="lg-card-num inc">¥${_ledgerMoney(incTotal)}</span></div>
        ${breakdown(incRows, incTotal, false)}
      </div>
      <div class="lg-card">
        <div class="lg-card-head"><span class="lg-card-title">${_ledgerViewWord()}预算</span>
          <span class="lg-card-num">${totalBudget > 0 ? '¥' + _ledgerMoney(expTotal) + ' / ¥' + _ledgerMoney(totalBudget) : '未设'}</span></div>
        ${totalBudget > 0 ? (() => {
          const tpct = expTotal / totalBudget * 100;
          const tover = expTotal > totalBudget;
          return `<div class="lg-budget-track"><span class="lg-budget-fill ${tover ? 'over' : ''}" style="width:${Math.min(100, tpct)}%"></span></div>
        <div class="lg-budget-pctline ${tover ? 'over' : ''}">已用 ${Math.round(tpct)}%${tover ? ' · 超支 ¥' + _ledgerMoney(expTotal - totalBudget) : ' · 剩余 ¥' + _ledgerMoney(totalBudget - expTotal)}</div>`;
        })() : ''}
        ${expCats.length ? `<div class="lg-budget-cats">${expCats.map(c => {
          const spent = (expRows.find(r => r.id === c.id) || {}).amt || 0;
          const bd = (c.monthBudget || 0) * vm;
          const pct = bd > 0 ? spent / bd * 100 : 0;
          const over = bd > 0 && spent > bd;
          return `<div class="lg-budget-cat">
            <div class="lg-budget-cat-head">
              <span class="lg-dot" style="background:${esc(c.color)}"></span>
              <span class="lg-cat-name">${esc(c.name)}</span>
              ${bd > 0 ? `<span class="lg-budget-cat-pct${over ? ' over' : ''}">${Math.round(pct)}%</span>` : ''}
              <span class="lg-cat-amt" style="color:${esc(c.color)}">¥${_ledgerMoney(spent)}${bd > 0 ? ' / ¥' + _ledgerMoney(bd) : ''}</span>
            </div>
            ${bd > 0 ? `<div class="lg-budget-track lg-budget-track-sm"><span class="lg-budget-fill${over ? ' over' : ''}" style="width:${Math.min(100, pct)}%;${over ? '' : 'background:' + esc(c.color)}"></span></div>` : ''}
          </div>`;
        }).join('')}</div>` : ''}
      </div>
      <div class="lg-card">
        <div class="lg-card-head"><span class="lg-card-title">总资产</span>
          <span class="lg-card-num">¥${_ledgerMoney(assetTotal)}</span></div>
        ${(lg.accounts || []).length ? `<div class="lg-cat-lines">${(lg.accounts || []).map(a =>
          `<div class="lg-cat-line"><span class="lg-cat-name">${esc(a.name || '账户')}</span>
           <span class="lg-cat-amt">¥${_ledgerMoney(a.amount || 0)}</span></div>`).join('')}</div>` : ''}
      </div>
      ${_renderConsumablesCardMobile()}
      <div class="section-title" style="padding:14px 12px 6px;">流水</div>
      ${_ledgerTxListHtml(vtx)}
    </div>`;

  // 期间切换(月/季/年)与前后导航已移到顶栏 — 见 renderTopbar 的 ledger 分支
  // 支出分类单击 → 详情抽屉(tag 拆解 + 最大支出账单)
  view.querySelectorAll('[data-lg-cat-detail]').forEach(el => {
    el.addEventListener('click', () => openLedgerCatDetailSheet(el.dataset.lgCatDetail));
  });
  // 消耗品:卡片点击 = 编辑;右上 + = 新增
  view.querySelectorAll('[data-cons-id]').forEach(el => {
    el.addEventListener('click', () => {
      const id = el.dataset.consId;
      const c = ((state.ledger && state.ledger.consumables) || []).find(x => x.id === id);
      if (c) openConsumableEditSheet(c);
    });
  });
  const consAdd = view.querySelector('[data-cons-add]');
  if (consAdd) consAdd.addEventListener('click', () => openConsumableEditSheet(null));
}

// 账本主视图底部:消耗品卡(对齐桌面 _renderConsumablesCard)
function _renderConsumablesCardMobile() {
  const list = ((state.ledger && state.ledger.consumables) || []);
  const cards = list.map(c => {
    const s = _consumableStats(c);
    const unitStr = c.unit ? ' ' + c.unit : '';
    let stat;
    if (s.empty) stat = '<span class="lg-cons-mute">还没有购买记录</span>';
    else if (s.needMore) stat = `<span class="lg-cons-mute">上次 ${_consumableFmtDate(s.lastTs)} · 再加一笔即可统计</span>`;
    else stat = `<div class="lg-cons-stat-grid">
      <div><span>月消耗</span><b>${_consumableFmtNum(s.perMonth)}${esc(unitStr)}</b></div>
      <div><span>月支出</span><b>¥${_consumableFmtNum(s.costPerMonth)}</b></div>
      <div><span>下次</span><b>${_consumableFmtDate(s.nextTs)}</b></div>
    </div>`;
    return `<div class="lg-cons-item" data-cons-id="${esc(c.id)}">
      <div class="lg-cons-name">${esc(c.name || '未命名')}</div>
      ${stat}
    </div>`;
  }).join('');
  return `<div class="lg-card lg-cons-card">
    <div class="lg-card-head">
      <span class="lg-card-title">消耗品</span>
      <button class="lg-cons-add-btn" data-cons-add aria-label="新增消耗品">+</button>
    </div>
    ${list.length ? `<div class="lg-cons-list">${cards}</div>`
      : '<div class="lg-empty">点右上 + 加上常买的东西(牙膏 / 卫生纸 / 猫粮…)</div>'}
  </div>`;
}

// 消耗品编辑 sheet — 新建或编辑现有(existing 可为 null = 新建)
function openConsumableEditSheet(existing) {
  const isNew = !existing;
  const todayStr = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  // 把 modal-state-like 对象挂在闭包里;UI 操作都改它,保存时一次性写到 state
  const m = isNew
    ? {
        id: 'cs-' + Math.random().toString(36).slice(2, 10),
        name: '', unit: '',
        purchases: [{ id: 'cp-' + Math.random().toString(36).slice(2, 10), dateStr: todayStr, qty: '1', price: '' }],
        isNew: true,
      }
    : {
        id: existing.id,
        name: existing.name || '',
        unit: existing.unit || '',
        purchases: (existing.purchases || []).map(p => ({
          id: p.id || ('cp-' + Math.random().toString(36).slice(2, 10)),
          dateStr: p.ts ? _consumableFmtDate(p.ts) : todayStr,
          qty: p.qty != null ? String(p.qty) : '',
          price: p.price != null ? String(p.price) : '',
        })),
        isNew: false,
      };
  if (!m.purchases.length) {
    m.purchases.push({ id: 'cp-' + Math.random().toString(36).slice(2, 10), dateStr: todayStr, qty: '1', price: '' });
  }
  // 日期按钮点开的内联小月历:哪一行在选 / 当前翻到哪个月(和滴答风一致,单日、无时间)
  let pickerRow = null;
  let pickerMonth = null;

  // 日期按钮文案 + 行内小月历(单日,无时间;替换掉原来的 <input type="date">)
  const _pickDateLabel = (dateStr) => {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '选日期';
    const diff = Math.round((startOfDay(d).getTime() - startOfDay(new Date()).getTime()) / 86400000);
    const md = `${d.getMonth() + 1}/${d.getDate()}`;
    if (diff === 0) return `今天 ${md}`;
    if (diff === -1) return `昨天 ${md}`;
    // 列很窄(1.3fr),同年只显示 M月D日,跨年才带年份
    if (d.getFullYear() === new Date().getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };
  const calendarInlineHtml = () => {
    if (pickerRow == null) return '';
    const curRaw = new Date(((m.purchases[pickerRow] || {}).dateStr) || Date.now());
    const curTs = isNaN(curRaw.getTime()) ? null : startOfDay(curRaw).getTime();
    const vm = pickerMonth || startOfMonth(isNaN(curRaw.getTime()) ? new Date() : curRaw);
    const gridStart = startOfWeek(vm);
    const today0 = startOfDay(new Date()).getTime();
    let cells = '';
    for (let k = 0; k < 42; k++) {
      const d = addDays(gridStart, k);
      const ts = startOfDay(d).getTime();
      const cls = ['sa-cal-cell',
        d.getMonth() === vm.getMonth() ? '' : 'out',
        ts === today0 ? 'today' : '',
        ts === curTs ? 'start' : '',
      ].filter(Boolean).join(' ');
      cells += `<button type="button" class="${cls}" data-pick-day="${ts}">${d.getDate()}</button>`;
    }
    return `<div class="cons-edit-cal"><div class="sa-cal">
      <div class="sa-cal-head">
        <button type="button" class="sa-cal-nav" data-pick-nav="-1" aria-label="上个月">‹</button>
        <span class="sa-cal-title">${vm.getFullYear()} 年 ${vm.getMonth() + 1} 月</span>
        <button type="button" class="sa-cal-nav" data-pick-nav="1" aria-label="下个月">›</button>
      </div>
      <div class="sa-cal-week">${'一二三四五六日'.split('').map(w => `<span>${w}</span>`).join('')}</div>
      <div class="sa-cal-grid">${cells}</div>
      <div class="sa-cal-quick">
        <button type="button" data-pick-quick="today">今天</button>
        <button type="button" data-pick-quick="yesterday">昨天</button>
        <button type="button" data-pick-quick="tomorrow">明天</button>
      </div>
    </div></div>`;
  };

  const renderBody = () => {
    const previewItem = {
      purchases: m.purchases.map(p => ({
        ts: (() => { const x = new Date(p.dateStr); return isNaN(x.getTime()) ? 0 : x.getTime(); })(),
        qty: _parseConsNum(p.qty),
        price: _parseConsNum(p.price),
      })).filter(p => p.ts && p.qty > 0),
    };
    const s = _consumableStats(previewItem);
    const unitStr = m.unit ? ' ' + m.unit : '';
    let previewHtml;
    if (s.empty) previewHtml = '<span class="lg-cons-mute">填几次购买记录,这里就会出现统计</span>';
    else if (s.needMore) previewHtml = `<div class="lg-cons-preview-grid">
      <div><span>已记录</span><b>1 次</b></div>
      <div><span>上次</span><b>${_consumableFmtDate(s.lastTs)}</b></div>
    </div><div class="lg-cons-mute" style="margin-top:4px;">再加一笔即可计算消耗节奏</div>`;
    else previewHtml = `<div class="lg-cons-preview-grid">
      <div><span>上次</span><b>${_consumableFmtDate(s.lastTs)}</b></div>
      <div><span>预计还能用</span><b>${s.runoutDays ? _consumableFmtNum(s.runoutDays, 0) + ' 天' : '—'}</b></div>
      <div><span>下次预计</span><b>${_consumableFmtDate(s.nextTs)}</b></div>
      <div><span>月消耗</span><b>${_consumableFmtNum(s.perMonth)}${esc(unitStr)}</b></div>
      <div><span>月支出</span><b>¥${_consumableFmtNum(s.costPerMonth)}</b></div>
      <div><span>平均单价</span><b>¥${_consumableFmtNum(s.avgUnitPrice)}</b></div>
      <div><span>累计已花</span><b>¥${_consumableFmtNum(s.totalSpend)}</b></div>
    </div>`;

    // 单位 input 嵌在每行数量后面 (Kayu 2026-05-30) — 共享 m.unit, 任一行改都同步
    // 只第一行可见 (其它行共享同一 unit 显示成只读小标签更清爽? 用 input 让任一行都能改)
    const rowsHtml = m.purchases.map((p, i) => `
      <div class="cons-edit-row" data-row-i="${i}">
        <button type="button" class="cons-edit-date" data-pick-date="${i}">${esc(_pickDateLabel(p.dateStr))}</button>
        <input type="text" inputmode="decimal" class="cons-edit-qty" data-field="qty" data-i="${i}" value="${esc(p.qty)}" placeholder="1" />
        <input type="text" class="cons-edit-unit-inline" data-field="unit" value="${esc(m.unit)}" placeholder="单位" />
        <input type="text" inputmode="decimal" class="cons-edit-price" data-field="price" data-i="${i}" value="${esc(p.price)}" placeholder="总价" />
        <button class="cons-edit-row-del" data-row-del="${i}" aria-label="删除这笔">×</button>
      </div>
    `).join('');

    return `
      <div class="sheet-handle"></div>
      <div class="cons-edit-head">
        <button class="cons-edit-cancel">取消</button>
        <span class="cons-edit-title">${m.isNew ? '新增消耗品' : '编辑消耗品'}</span>
        <button class="cons-edit-save">保存</button>
      </div>
      <div class="cons-edit-body">
        <label class="cons-edit-label">名称</label>
        <input id="cons-edit-name" class="cons-edit-input" type="text" value="${esc(m.name)}" placeholder="如 牙膏" />
        <label class="cons-edit-label">购买记录(每次总花费,系统自动算单价)</label>
        <div class="cons-edit-row cons-edit-row-head">
          <span>日期</span><span>数量</span><span>单位</span><span>总价</span><span></span>
        </div>
        <div class="cons-edit-rows">${rowsHtml}</div>
        ${calendarInlineHtml()}
        <button class="cons-edit-add-row">+ 加一笔购买</button>
        <div class="cons-edit-preview">${previewHtml}</div>
        ${m.isNew ? '' : '<button class="cons-edit-delete">删除消耗品</button>'}
      </div>
    `;
  };

  // 把 DOM 输入的最新值统一回写到 m(任何重渲 / 保存 / 删行 之前都调一遍)
  const syncFromDom = (body) => {
    const nm = body.querySelector('#cons-edit-name');
    if (nm) m.name = nm.value;
    body.querySelectorAll('[data-row-i]').forEach(rowEl => {
      const i = +rowEl.dataset.rowI;
      if (!m.purchases[i]) return;
      const d = rowEl.querySelector('[data-field="dateStr"]');
      const q = rowEl.querySelector('[data-field="qty"]');
      const p = rowEl.querySelector('[data-field="price"]');
      if (d) m.purchases[i].dateStr = d.value;
      if (q) m.purchases[i].qty = q.value;
      if (p) m.purchases[i].price = p.value;
    });
    // 行内 unit 是共享的, 取最后一个非空(若都空则空字符串)
    const unitInputs = body.querySelectorAll('[data-field="unit"]');
    let lastUnit = m.unit || '';
    unitInputs.forEach(u => { lastUnit = u.value; });
    m.unit = lastUnit;
  };

  showSheet(`<div class="sheet-content cons-edit-sheet">${renderBody()}</div>`, (body) => {
    const rerender = () => {
      const focusKey = (() => {
        const ae = document.activeElement;
        if (!ae || !body.contains(ae)) return null;
        if (ae.id) return '#' + ae.id;
        if (ae.dataset && ae.dataset.field && ae.dataset.i != null) {
          return `[data-field="${ae.dataset.field}"][data-i="${ae.dataset.i}"]`;
        }
        return null;
      })();
      body.innerHTML = `<div class="sheet-content cons-edit-sheet">${renderBody()}</div>`;
      bindAll(body);
      if (focusKey) {
        const next = body.querySelector(focusKey);
        if (next) { try { next.focus(); } catch (_) {} }
      }
    };
    const bindAll = (b) => {
      // 名称 input
      const nameInp = b.querySelector('#cons-edit-name');
      if (nameInp) {
        nameInp.addEventListener('input', () => { m.name = nameInp.value; });
      }
      // 局部刷新 preview(不动整体, 保留焦点)
      const refreshPreview = () => {
        syncFromDom(b);
        const tempBody = document.createElement('div');
        tempBody.innerHTML = `<div>${renderBody()}</div>`;
        const newPv = tempBody.querySelector('.cons-edit-preview');
        const oldPv = b.querySelector('.cons-edit-preview');
        if (oldPv && newPv) oldPv.innerHTML = newPv.innerHTML;
      };
      // 行内字段(date/qty/price/unit)
      b.querySelectorAll('[data-field]').forEach(inp => {
        inp.addEventListener('input', () => {
          const field = inp.dataset.field;
          if (field === 'unit') {
            // 共享 unit — 同步到其它行(避免重渲打断输入)
            m.unit = inp.value;
            b.querySelectorAll('[data-field="unit"]').forEach(other => {
              if (other !== inp && other.value !== inp.value) other.value = inp.value;
            });
            refreshPreview();
            return;
          }
          const i = +inp.dataset.i;
          if (!m.purchases[i]) return;
          m.purchases[i][field] = inp.value;
          refreshPreview();
        });
      });
      // 日期按钮 → 行内小月历(单日;原来这里是原生 date input)
      const setRowDate = (i, ts) => {
        const d = new Date(ts);
        m.purchases[i].dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        pickerRow = null;
        rerender();
      };
      b.querySelectorAll('[data-pick-date]').forEach(btn => btn.addEventListener('click', () => {
        syncFromDom(b);
        const i = +btn.dataset.pickDate;
        const wasSame = pickerRow === i;
        const cur = new Date((m.purchases[i] || {}).dateStr || Date.now());
        pickerMonth = isNaN(cur.getTime()) ? startOfMonth(new Date()) : startOfMonth(cur);
        pickerRow = wasSame ? null : i;
        rerender();
      }));
      b.querySelectorAll('[data-pick-nav]').forEach(btn => btn.addEventListener('click', () => {
        syncFromDom(b);
        pickerMonth = addMonths(pickerMonth || new Date(), parseInt(btn.dataset.pickNav, 10) || 0);
        rerender();
      }));
      b.querySelectorAll('[data-pick-day]').forEach(btn => btn.addEventListener('click', () => {
        syncFromDom(b);
        if (pickerRow == null) return;
        setRowDate(pickerRow, parseInt(btn.dataset.pickDay, 10));
      }));
      b.querySelectorAll('[data-pick-quick]').forEach(btn => btn.addEventListener('click', () => {
        syncFromDom(b);
        if (pickerRow == null) return;
        const q = btn.dataset.pickQuick;
        const off = q === 'yesterday' ? -1 : q === 'tomorrow' ? 1 : 0;
        setRowDate(pickerRow, startOfDay(new Date()).getTime() + off * 86400000);
      }));
      // 删某行
      b.querySelectorAll('[data-row-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          syncFromDom(b);
          const i = +btn.dataset.rowDel;
          m.purchases.splice(i, 1);
          if (!m.purchases.length) {
            m.purchases.push({ id: 'cp-' + Math.random().toString(36).slice(2, 10), dateStr: todayStr, qty: '1', price: '' });
          }
          rerender();
        });
      });
      // + 加一笔
      const addBtn = b.querySelector('.cons-edit-add-row');
      if (addBtn) addBtn.addEventListener('click', () => {
        syncFromDom(b);
        // 新行日期 = 最新已填日期(没就今日)
        let baseTs = 0;
        for (const p of m.purchases) {
          const d = new Date(p.dateStr);
          if (!isNaN(d.getTime()) && d.getTime() > baseTs) baseTs = d.getTime();
        }
        const d = new Date(baseTs || Date.now());
        m.purchases.push({
          id: 'cp-' + Math.random().toString(36).slice(2, 10),
          dateStr: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
          qty: '1', price: '',
        });
        rerender();
        // 滚到底 + focus 新行 qty
        setTimeout(() => {
          const rows = b.querySelectorAll('[data-row-i]');
          const last = rows[rows.length - 1];
          if (last) {
            try { last.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
            const q = last.querySelector('[data-field="qty"]');
            if (q) { try { q.focus(); q.select(); } catch (_) {} }
          }
        }, 30);
      });
      // 取消
      const cancelBtn = b.querySelector('.cons-edit-cancel');
      if (cancelBtn) cancelBtn.addEventListener('click', () => closeSheet());
      // 保存
      const saveBtn = b.querySelector('.cons-edit-save');
      if (saveBtn) saveBtn.addEventListener('click', () => {
        syncFromDom(b);
        const name = (m.name || '').trim();
        if (!name) { showToast('填个名称'); return; }
        const rawCount = m.purchases.length;
        const purchases = m.purchases.map(p => {
          const d = new Date(p.dateStr);
          const ts = !isNaN(d.getTime()) ? d.getTime() : 0;
          const qty = _parseConsNum(p.qty);
          const price = _parseConsNum(p.price);
          return { id: p.id, ts, qty, price };
        }).filter(p => p.ts && p.qty > 0);
        const dropped = rawCount - purchases.length;
        if (!state.ledger) state.ledger = {};
        if (!Array.isArray(state.ledger.consumables)) state.ledger.consumables = [];
        const idx = state.ledger.consumables.findIndex(c => c.id === m.id);
        // 保留原 genEvent/nextEventId/checklistItem 等字段(只动名称 / unit / purchases)
        const oldRec = idx >= 0 ? state.ledger.consumables[idx] : {};
        const rec = { ...oldRec, id: m.id, name, unit: (m.unit || '').trim(), purchases };
        if (idx >= 0) state.ledger.consumables[idx] = rec;
        else          state.ledger.consumables.push(rec);
        pushState(); renderAll(); closeSheet();
        showToast((m.isNew ? '已添加' : '已保存') + (dropped > 0 ? ` · ${dropped} 行因没填日期 / 数量被忽略` : ''));
      });
      // 删除消耗品(仅编辑模式有)
      const delBtn = b.querySelector('.cons-edit-delete');
      if (delBtn) delBtn.addEventListener('click', () => {
        if (!confirm(`删除「${m.name || '未命名'}」?所有购买记录会一并删除,无法恢复。`)) return;
        if (state.ledger && Array.isArray(state.ledger.consumables)) {
          state.ledger.consumables = state.ledger.consumables.filter(c => c.id !== m.id);
        }
        pushState(); renderAll(); closeSheet();
        showToast('已删除');
      });
    };
    bindAll(body);
  });
}

function _ledgerTagById(id) { return ((state.ledger && state.ledger.tags) || []).find(t => t.id === id) || null; }

// 支出分类详情抽屉 — 该分类下:二级标签占比/额度 + 金额最大的账单
function openLedgerCatDetailSheet(catId) {
  const vtx = _ledgerViewTx();
  const txs = vtx.filter(t => t.dir === 'expense' && (t.categoryId || '__none__') === catId);
  const cat = catId === '__none__' ? null : _ledgerCatById(catId);
  const catName = cat ? cat.name : '未分类';
  const catColor = cat ? cat.color : '#9aa0a8';
  const catTotal = txs.reduce((s, t) => s + t.amount, 0);

  // 二级标签拆解 — 一笔可挂多 tag,各计一次(合计可超分类总额);无 tag 计入「未标记」
  const tagMap = new Map();
  let untagged = 0;
  for (const t of txs) {
    const tids = t.tagIds || [];
    if (!tids.length) { untagged += t.amount; continue; }
    for (const tid of tids) tagMap.set(tid, (tagMap.get(tid) || 0) + t.amount);
  }
  const tagRows = Array.from(tagMap.entries())
    .map(([tid, amt]) => { const tg = _ledgerTagById(tid); return { name: tg ? tg.name : '(标签)', color: tg ? tg.color : '#9aa0a8', amt }; })
    .sort((a, b) => b.amt - a.amt);
  if (untagged > 0) tagRows.push({ name: '未标记', color: '#c8ccd2', amt: untagged, untag: true });

  const tagHtml = tagRows.length
    ? tagRows.map(r => `<div class="lg-cat-line">
        <span class="lg-dot" style="background:${esc(r.color)}"></span>
        <span class="lg-cat-name${r.untag ? ' lg-cat-name-dim' : ''}">${esc(r.name)}</span>
        <span class="lg-cat-pct">${catTotal > 0 ? Math.round(r.amt / catTotal * 100) : 0}%</span>
        <span class="lg-cat-amt" style="color:${esc(r.untag ? '#9aa0a8' : r.color)}">¥${_ledgerMoney(r.amt)}</span>
      </div>`).join('')
    : '<div class="lg-empty">该分类账单还没打标签</div>';

  // 金额最大的账单(最多 8 笔)
  const topTx = txs.slice().sort((a, b) => b.amount - a.amount).slice(0, 8);
  const txHtml = topTx.length
    ? topTx.map(t => {
        const d = new Date(t.ts);
        const cp = (t.counterparty || '').trim();
        return `<div class="lg-detail-tx">
          <span class="lg-detail-tx-date">${d.getFullYear()}.${d.getMonth() + 1}.${String(d.getDate()).padStart(2, '0')}</span>
          <div class="lg-detail-tx-mid">
            <div class="lg-detail-tx-title">${esc(t.title || '(无名)')}</div>
            ${cp ? `<div class="lg-detail-tx-cp">对方 · ${esc(cp)}</div>` : ''}
          </div>
          <span class="lg-detail-tx-amt" style="color:${esc(catColor)}">¥${_ledgerMoney(t.amount)}</span>
        </div>`;
      }).join('')
    : '<div class="lg-empty">该分类暂无账单</div>';

  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="lg-detail-head">
        <span class="lg-dot" style="background:${esc(catColor)};width:12px;height:12px;"></span>
        <span class="lg-detail-name">${esc(catName)}</span>
        <span class="lg-detail-sub">${txs.length} 笔 · ¥${_ledgerMoney(catTotal)}</span>
      </div>
      <div class="lg-detail-sec-title">标签拆解</div>
      <div class="lg-cat-lines">${tagHtml}</div>
      <div class="lg-detail-sec-title">最大支出账单</div>
      <div class="lg-detail-txs">${txHtml}</div>
    </div>
    <div class="sheet-actions">
      <button class="primary" data-action="close">关闭</button>
    </div>
  `, (body) => {
    body.querySelector('[data-action="close"]').onclick = closeSheet;
  });
}

function _ledgerTxListHtml(txs) {
  if (!txs.length) return '<div class="lg-empty" style="margin:0 12px;">这段时间还没有账单 — 桌面端导入 CSV 或点右下角记一笔</div>';
  const sorted = txs.slice().sort((a, b) => b.ts - a.ts);
  const groups = [];
  let cur = null;
  for (const t of sorted) {
    const d = new Date(t.ts);
    const key = `${d.getMonth() + 1}.${String(d.getDate()).padStart(2, '0')}`;
    if (!cur || cur.key !== key) {
      const wd = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
      cur = { key, label: `${key} 周${wd}`, items: [] };
      groups.push(cur);
    }
    cur.items.push(t);
  }
  return groups.map(g => {
    const exp = g.items.filter(t => t.dir === 'expense').reduce((s, t) => s + t.amount, 0);
    const rows = g.items.map(t => {
      const c = t.categoryId ? _ledgerCatById(t.categoryId) : null;
      const cat = t.dir === 'income' ? '收入' : (c ? c.name : '未分类');
      const color = t.dir === 'income' ? '#4cae8f' : (c ? c.color : '#9aa0a8');
      const cp = (t.counterparty || '').trim();
      return `<div class="lg-tx-row">
        <span class="lg-tx-ico" style="background:${esc(color)}22;color:${esc(color)}">${esc((cat || '?').slice(0, 1))}</span>
        <div class="lg-tx-main">
          <div class="lg-tx-title">${esc(t.title || '')}</div>
          <div class="lg-tx-cat">${esc(cat)}${cp ? ' · 对方 ' + esc(cp) : ''}</div>
        </div>
        <span class="lg-tx-amt ${t.dir}">${t.dir === 'income' ? '+' : '-'}${_ledgerMoney(t.amount)}</span>
      </div>`;
    }).join('');
    return `<div class="lg-tx-group">
      <div class="lg-tx-day"><span>${esc(g.label)}</span><span class="lg-tx-daysum">支 ¥${_ledgerMoney(exp)}</span></div>
      ${rows}
    </div>`;
  }).join('');
}

// 手动记一笔 — 底部 sheet
function openLedgerAddSheet() {
  if (!state.ledger) state.ledger = { transactions: [], rules: [], categories: [], tags: [], accounts: [], monthBudget: 0 };
  const lg = state.ledger;
  if (!Array.isArray(lg.transactions)) lg.transactions = [];
  let dir = 'expense';
  const now = new Date();
  const pd = (n) => String(n).padStart(2, '0');
  const todayStr = `${now.getFullYear()}-${pd(now.getMonth() + 1)}-${pd(now.getDate())}`;
  _lgAddDraft = {};
  const draw = () => {
    const dcats = (lg.categories || []).filter(c => (c.kind || 'expense') === dir);
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 12px;">手动记一笔</div>
        <div class="lg-add-dir">
          <button class="lg-add-dir-btn ${dir === 'expense' ? 'on exp' : ''}" data-lg-dir="expense">支出</button>
          <button class="lg-add-dir-btn ${dir === 'income' ? 'on inc' : ''}" data-lg-dir="income">收入</button>
        </div>
        <div class="form-row" style="margin-top:10px;"><label>金额</label>
          <input type="number" id="lg-amt" step="0.01" min="0" placeholder="0.00" value="${esc(_lgAddDraft.amount || '')}"></div>
        <div class="form-row" style="margin-top:8px;"><label>名称</label>
          <input type="text" id="lg-title" placeholder="这笔是什么" value="${esc(_lgAddDraft.title || '')}"></div>
        <div class="form-row" style="margin-top:8px;"><label>日期</label>
          <input type="date" id="lg-date" value="${esc(_lgAddDraft.date || todayStr)}"></div>
        <div class="form-row" style="margin-top:8px;"><label>分类</label>
          <select id="lg-cat">
            <option value="">未分类</option>
            ${dcats.map(c => `<option value="${esc(c.id)}" ${_lgAddDraft.categoryId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select></div>
      </div>
      <div class="sheet-actions">
        <button data-action="cancel">取消</button>
        <button class="primary" data-action="save">保存</button>
      </div>
    `, (body) => {
      const sync = () => {
        _lgAddDraft.amount = body.querySelector('#lg-amt').value;
        _lgAddDraft.title = body.querySelector('#lg-title').value;
        _lgAddDraft.date = body.querySelector('#lg-date').value;
        _lgAddDraft.categoryId = body.querySelector('#lg-cat').value;
      };
      body.querySelectorAll('[data-lg-dir]').forEach(b => b.onclick = () => {
        sync(); dir = b.dataset.lgDir; _lgAddDraft.categoryId = ''; draw();
      });
      body.querySelector('[data-action="cancel"]').onclick = closeSheet;
      body.querySelector('[data-action="save"]').onclick = () => {
        sync();
        const amt = parseFloat(_lgAddDraft.amount);
        if (!Number.isFinite(amt) || amt <= 0) { showToast('填一个有效金额'); return; }
        const parts = (_lgAddDraft.date || todayStr).split('-').map(Number);
        const ts = new Date(parts[0], (parts[1] || 1) - 1, parts[2] || 1, 12, 0, 0).getTime();
        const title = (_lgAddDraft.title || '').trim() || (dir === 'income' ? '收入' : '支出');
        const picked = !!_lgAddDraft.categoryId;
        lg.transactions.push({
          id: genId('lt'),
          tradeNo: 'manual-' + genId('m'),
          ts, amount: amt, dir, title, counterparty: '',
          categoryId: _lgAddDraft.categoryId || null,
          tagIds: [], manual: true,
          ...(picked ? { manualCat: true } : {}),
        });
        _lgAddDraft = {};
        pushState();
        closeSheet();
        renderAll();
        showToast(dir === 'income' ? '已记一笔收入' : '已记一笔支出');
      };
    });
  };
  draw();
}

function renderCalSideDrawer() {
  const dr = _ensureCalSideDrawer();
  const list = dr.querySelector('#cal-side-drawer-list');
  if (!list) return;
  if (!ui.calSideExpanded) ui.calSideExpanded = new Set();
  const projects = (state.projects || []).filter(p => !p.archived).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const folders = (state.folders || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const folderIds = new Set(folders.map(f => f.id));
  const pinned    = projects.filter(p => p.pinned);
  const ungrouped = projects.filter(p => !p.pinned && (!p.folderId || !folderIds.has(p.folderId)));

  const rowDot = (p) => {
    const ci = p.icon ? renderCustomIconHtml(p.icon, 'cal-sd-row-ico', p.color || '') : null;
    if (ci) return ci;
    if (p.color) return `<span class="cal-sd-row-dot" style="background:${esc(p.color)}"></span>`;
    return `<span class="${p.kind === 'tasklist' ? 'ico-list' : 'ico-folder'} cal-sd-row-ico"></span>`;
  };
  const projRow = (p) => {
    const key = 'p:' + p.id;
    const expanded = ui.calSideExpanded.has(key);
    let html = `<div class="cal-sd-group">
      <div class="cal-sd-row cal-sd-group-head" data-row-kind="project" data-row-id="${esc(p.id)}">
        <button class="cal-sd-chev ${expanded ? 'expanded' : ''}" data-action="cal-sd-toggle" data-key="${esc(key)}"><span class="ico-chevron-down"></span></button>
        ${rowDot(p)}
        <span class="cal-sd-row-title">${esc(p.name || '')}</span>
      </div>`;
    if (expanded) {
      const inner = (state.tasks || []).filter(t => t.projectId === p.id && !t.parentTaskId && !t.parentEventId && !t.done).sort((a, b) => (a.order || 0) - (b.order || 0));
      if (!inner.length) {
        html += `<div class="cal-sd-empty-inner">暂无未完成任务</div>`;
      } else {
        for (const t of inner) {
          const firstSched = (t.schedules || []).find(s => s && s.start);
          const hint = firstSched ? fmtSchedule(firstSched) : '';
          html += `<div class="cal-sd-row indent" data-row-kind="task" data-row-id="${esc(t.id)}">
            <span class="cal-sd-row-check"></span>
            <span class="cal-sd-row-title">${esc(t.title || '(无标题)')}</span>
            ${hint ? `<span class="cal-sd-row-sched">${esc(hint)}</span>` : ''}
          </div>`;
        }
      }
    }
    html += '</div>';
    return html;
  };
  let html = '';
  if (pinned.length) {
    html += `<div class="cal-sd-subhead">已置顶</div>`;
    for (const p of pinned) html += projRow(p);
  }
  for (const p of ungrouped) html += projRow(p);
  for (const f of folders) {
    const inFolder = projects.filter(p => !p.pinned && p.folderId === f.id);
    if (!inFolder.length) continue;
    const fkey = 'f:' + f.id;
    const fopen = ui.calSideExpanded.has(fkey);
    html += `<div class="cal-sd-folder">
      <div class="cal-sd-row cal-sd-folder-head">
        <button class="cal-sd-chev ${fopen ? 'expanded' : ''}" data-action="cal-sd-toggle" data-key="${esc(fkey)}"><span class="ico-chevron-down"></span></button>
        ${renderCustomIconHtml(f.icon, 'cal-sd-row-ico', '') || `<span class="ico-folder cal-sd-row-ico"></span>`}
        <span class="cal-sd-row-title">${esc(f.name || '')}</span>
      </div>`;
    if (fopen) for (const p of inFolder) html += projRow(p);
    html += '</div>';
  }
  if (!html) html = `<div class="cal-sd-empty">还没有项目</div>`;
  list.innerHTML = html;
  list.querySelectorAll('[data-action="cal-sd-toggle"]').forEach(b => b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const k = b.dataset.key;
    if (ui.calSideExpanded.has(k)) ui.calSideExpanded.delete(k); else ui.calSideExpanded.add(k);
    saveUI();
    renderCalSideDrawer();
  }));
  list.querySelectorAll('[data-row-kind][data-row-id]').forEach(row => {
    bindCalSideDragOut(row, { kind: row.dataset.rowKind, id: row.dataset.rowId });
  });
}

// 长按 350ms → ghost 跟手 → touchend hit-test 落点
function bindCalSideDragOut(row, payload) {
  let timer = null;
  let ghost = null;
  let dragging = false;
  let sx = 0, sy = 0;
  let lastHover = null;
  const LONG_PRESS_MS = 350;
  const MOVE_CANCEL = 12;

  function startDrag(t) {
    dragging = true;
    try { navigator.vibrate && navigator.vibrate(15); } catch (_) {}
    const dr = document.getElementById('cal-side-drawer');
    if (dr) dr.classList.add('drag-fade');
    ghost = document.createElement('div');
    ghost.className = 'cal-sd-ghost';
    let label = '任务';
    if (payload.kind === 'task') {
      const src = state.tasks.find(x => x.id === payload.id);
      label = (src && src.title) || '任务';
    } else if (payload.kind === 'project') {
      const src = state.projects.find(x => x.id === payload.id);
      label = (src && src.name) || '项目';
    }
    ghost.textContent = label;
    document.body.appendChild(ghost);
    moveGhost(t.clientX, t.clientY);
  }
  function moveGhost(x, y) {
    if (!ghost) return;
    ghost.style.left = (x - 70) + 'px';
    ghost.style.top  = (y - 18) + 'px';
  }
  function findDropTarget(x, y) {
    const elems = document.elementsFromPoint(x, y);
    for (const el of elems) {
      if (!el || !el.closest) continue;
      const cell = el.closest('[data-cal-day]');
      if (cell) return { kind: 'month', el: cell, dayMs: +cell.dataset.calDay };
      const col = el.closest('.cal-week-col[data-day-ms]');
      if (col) return { kind: 'time', el: col, dayMs: +col.dataset.dayMs, clientY: y };
    }
    return null;
  }
  function setHover(target) {
    const newEl = target ? target.el : null;
    if (lastHover === newEl) return;
    if (lastHover) lastHover.classList.remove('cal-sd-drop-hover');
    lastHover = newEl;
    if (lastHover) lastHover.classList.add('cal-sd-drop-hover');
  }
  function endDrag(t) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dragging) return;
    const target = t ? findDropTarget(t.clientX, t.clientY) : null;
    if (target) _calApplyDrop(payload, target);
    setHover(null);
    if (ghost) { ghost.remove(); ghost = null; }
    const dr = document.getElementById('cal-side-drawer');
    if (dr) dr.classList.remove('drag-fade');
    dragging = false;
    if (target) closeCalSideDrawer();
  }

  row.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    if (e.target.closest('button')) return;
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => startDrag(t), LONG_PRESS_MS);
  }, { passive: true });
  row.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (!dragging) {
      if (Math.hypot(t.clientX - sx, t.clientY - sy) > MOVE_CANCEL) {
        if (timer) { clearTimeout(timer); timer = null; }
      }
      return;
    }
    e.preventDefault();
    moveGhost(t.clientX, t.clientY);
    setHover(findDropTarget(t.clientX, t.clientY));
  }, { passive: false });
  row.addEventListener('touchend', (e) => {
    const t = (e.changedTouches && e.changedTouches[0]) || null;
    endDrag(t);
  });
  row.addEventListener('touchcancel', () => endDrag(null));
}

// 把 sidebar 的源(task / project)落到日历:复制 task / 改 project.dueStart-End
function _calApplyDrop(payload, target) {
  const buildSchedule = (startTs, endTs, allDay) => ({
    id: 'sl-' + Math.random().toString(36).slice(2, 10),
    kind: allDay ? 'date' : 'range',
    start: startTs,
    end: allDay ? undefined : endTs,
    allDay: !!allDay,
    repeat: 'none',
    reminderOffset: null,
  });
  let startTs, endTs, allDay;
  if (target.kind === 'month') {
    const d0 = startOfDay(new Date(target.dayMs)).getTime();
    startTs = d0;
    endTs = d0 + 24 * 3600000 - 1;
    allDay = true;
  } else {
    const r = target.el.getBoundingClientRect();
    const hourPx = (typeof MOBILE_CAL_HOUR_PX === 'function') ? MOBILE_CAL_HOUR_PX() : 48;
    const minutes = Math.max(0, Math.min(24 * 60 - 30, ((target.clientY - r.top) / hourPx) * 60));
    const SNAP = 15;
    const snapped = Math.round(minutes / SNAP) * SNAP;
    startTs = target.dayMs + snapped * 60000;
    endTs = startTs + 30 * 60000;
    allDay = false;
  }

  if (payload.kind === 'task') {
    const source = state.tasks.find(t => t.id === payload.id);
    if (!source) return;
    const sibs = state.tasks.filter(t => t.projectId === source.projectId && !t.parentTaskId && !t.parentEventId);
    const newOrder = sibs.length ? Math.max(...sibs.map(s => s.order || 0)) + 100 : 100;
    state.tasks.push({
      id: genId('t'),
      title: source.title || '',
      done: false,
      doneAt: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectId: source.projectId || null,
      parentTaskId: null,
      parentEventId: null,
      schedules: [buildSchedule(startTs, endTs, allDay)],
      tags: Array.isArray(source.tags) ? source.tags.slice() : [],
      images: [],
      completedOccurrences: [],
      order: newOrder,
      kanbanColumn: null,
      start: startTs,
      end: allDay ? null : endTs,
      allDay: !!allDay,
      dueAt: startTs,
    });
    pushState();
    showToast('已排上日历');
    renderAll();
  } else if (payload.kind === 'project') {
    // 改: 项目拖到日历不再设 dueStart/dueEnd, 而是建一个 event (跟该 project 关联,
    // 不进任务列表). 桌面看到的 cal-block-event 同一份数据
    const proj = state.projects.find(p => p.id === payload.id);
    if (!proj) return;
    if (!Array.isArray(state.events)) state.events = [];
    const newEv = {
      id: genId('e'),
      title: proj.name || '事件',
      projectId: proj.id,
      schedules: [buildSchedule(startTs, endTs, allDay)],
      color: proj.color || '',
      tags: Array.isArray(proj.tags) ? proj.tags.slice() : [],
      icon: proj.icon || '',
      note: '',
      images: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      start: startTs,
      end: allDay ? null : endTs,
      allDay: !!allDay,
    };
    state.events.push(newEv);
    pushState();
    showToast('已建为事件');
    renderAll();
  }
}

function projectTimelineBodyHtml(pid) {
  const p = state.projects.find(x => x.id === pid);
  if (!p) return '';
  const tl = ensureProjectTimeline(p);
  // 倒序:最新进度在最前;起点(最旧)沉到底部
  const nodes = [...tl].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const fmtTs = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const renderImage = (n) => {
    if (!n.image) return '';
    if (n.cloudFileID) {
      // 占位 src(1x1 透明 png),JS 异步替换为临时 URL
      return `<div class="proj-tl-img-wrap"><img class="proj-tl-img" data-cloud-file-id="${esc(n.cloudFileID)}" alt="${esc(n.title || '')}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="></div>`;
    }
    // 桌面还没上传(或上传失败)→ 占位提示
    return `<div class="proj-tl-img-placeholder"><span class="ico-eye"></span><span>附图(等待桌面上传)</span></div>`;
  };
  const renderNode = (n) => {
    const elapsedLabel = (n.type === 'created') ? '起点' : fmtTimelineElapsed(projectFocusMsBefore(p.id, n.ts));
    const typeIcon = n.type === 'created' ? '◉'
      : n.type === 'task-done' ? '✓'
      : n.type === 'snapshot' ? '◷'   // 进度快照 — 跟普通手动节点视觉区分
      : '◆';
    // manual 节点和 snapshot (PS 自动快照) 都允许编辑/删除 (Kayu 2026-05-29 反馈, 对齐桌面端)
    // created (项目起点) 和 task-done (任务完成自动生成) 不能编辑
    const editable = (n.type === 'manual' || n.type === 'snapshot');
    const editAttr = editable ? ` data-tl-node-id="${esc(n.id)}" data-tl-proj-id="${esc(p.id)}"` : '';
    return `<div class="proj-tl-node proj-tl-${esc(n.type || 'manual')} ${editable ? 'editable' : ''}"${editAttr}>
      <div class="proj-tl-marker">${typeIcon}</div>
      <div class="proj-tl-body">
        <div class="proj-tl-meta">
          <span class="proj-tl-elapsed">${esc(elapsedLabel)}</span>
          <span class="proj-tl-time">${esc(fmtTs(n.ts || 0))}</span>
        </div>
        <div class="proj-tl-title">${esc(n.title || '')}</div>
        ${n.note ? `<div class="proj-tl-note">${esc(n.note)}</div>` : ''}
        ${renderImage(n)}
      </div>
    </div>`;
  };
  // 加节点按钮放在列表上方 —— 倒序后顶部即「最新」,新增的节点也会出现在那里,贴近按钮
  const addBtn = `<button class="proj-tl-add-btn" data-tl-add-proj="${esc(p.id)}">
    <span class="ico-plus"></span><span>加节点</span>
  </button>`;
  if (!nodes.length) {
    return `${addBtn}<div class="empty" style="padding:14px;">还没有节点</div>`;
  }
  return `${addBtn}<div class="proj-tl-line">${nodes.map(renderNode).join('')}</div>`;
}

// 时间轴新建 manual 节点 sheet — 跟 edit 共用一套表单
function openTimelineNodeAddSheet(projId) {
  const p = state.projects.find(x => x.id === projId);
  if (!p) return;
  const now = new Date();
  const pd = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pd(now.getMonth()+1)}-${pd(now.getDate())}`;
  const timeStr = `${pd(now.getHours())}:${pd(now.getMinutes())}`;
  let pendingImg = null;   // { name, cloudFileID } or null
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="dp-detail">
      <div class="dp-section">
        <input type="text" class="dp-title-input" id="tl-new-title">
      </div>
      <div class="dp-section">
        <textarea class="dp-note-input" id="tl-new-note" rows="3"></textarea>
      </div>
      <div class="dp-section">
        <div class="dp-section-title">时间</div>
        <div style="display:flex;gap:8px;">
          <input type="date" id="tl-new-date" value="${dateStr}" style="flex:1;padding:8px;border:1px solid var(--border-soft);background:var(--bg-input);color:var(--text);border-radius:8px;font-size:13px;">
          <input type="time" id="tl-new-time" value="${timeStr}" style="flex:1;padding:8px;border:1px solid var(--border-soft);background:var(--bg-input);color:var(--text);border-radius:8px;font-size:13px;">
        </div>
      </div>
      <div class="dp-section">
        <div class="dp-section-title">图片</div>
        <div id="tl-new-img-wrap" class="tl-img-wrap"></div>
        <label class="tl-img-add-btn">
          <input type="file" accept="image/*" id="tl-new-img-input" hidden>
          <span class="ico-plus"></span><span>选图片</span>
        </label>
      </div>
    </div>
    <div class="dp-footer">
      <button class="dp-more-btn" data-action="cancel">取消</button>
      <button class="dp-more-btn" data-action="save" style="background:var(--accent);color:#fff;">添加</button>
    </div>
  `, (body) => {
    const titleEl = body.querySelector('#tl-new-title');
    const imgWrap = body.querySelector('#tl-new-img-wrap');
    setTimeout(() => titleEl.focus(), 80);
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    const refreshImg = () => {
      if (!pendingImg) { imgWrap.innerHTML = ''; return; }
      imgWrap.innerHTML = `<div class="tl-img-preview">
        <span>📎 ${esc(pendingImg.name)}</span>
        <button class="tl-img-x" title="移除">×</button>
      </div>`;
      imgWrap.querySelector('.tl-img-x').onclick = () => { pendingImg = null; refreshImg(); };
    };
    body.querySelector('#tl-new-img-input').addEventListener('change', async (e) => {
      const f = (e.target.files || [])[0];
      if (!f) return;
      if (!tcbApp || !uid) { showToast('未登录,不能上传'); return; }
      showToast('上传中…');
      try {
        const cloudPath = `psfocus-timeline/${p.id}/${Date.now()}-${f.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
        const fid = res && res.fileID;
        if (fid) { pendingImg = { name: f.name, cloudFileID: fid }; refreshImg(); showToast('已上传'); }
        else showToast('上传失败');
      } catch (err) { console.warn('[tl-upload]', err); showToast('上传失败'); }
      e.target.value = '';
    });
    body.querySelector('[data-action="save"]').onclick = () => {
      const newTitle = (titleEl.value || '').trim();
      if (!newTitle) { showToast('标题不能为空'); return; }
      const newNote = (body.querySelector('#tl-new-note').value || '').trim();
      const dateStr2 = body.querySelector('#tl-new-date').value;
      const timeStr2 = body.querySelector('#tl-new-time').value;
      const ts = combineDateAndTime(dateStr2, timeStr2);
      const node = {
        id: 'tl-' + genId('x').slice(2, 10),
        type: 'manual',
        ts: Number.isFinite(ts) ? ts : Date.now(),
        title: newTitle,
      };
      if (newNote) node.note = newNote;
      if (pendingImg) { node.image = pendingImg.name; node.cloudFileID = pendingImg.cloudFileID; }
      ensureProjectTimeline(p).push(node);
      p.updatedAt = Date.now();   // 时间轴节点变动算作项目更新
      pushState();
      closeSheet();
      renderAll();
      showToast('节点已添加');
    };
  });
}

// 时间轴节点编辑 sheet — 点击节点触发(只 manual 类型可编辑)
function openTimelineNodeEditSheet(projId, nodeId) {
  const p = state.projects.find(x => x.id === projId);
  if (!p) return;
  const n = (p.timeline || []).find(x => x.id === nodeId);
  if (!n) return;
  const tsToInputs = (ts) => {
    const d = new Date(ts || Date.now());
    const pd = (n) => String(n).padStart(2, '0');
    return {
      date: `${d.getFullYear()}-${pd(d.getMonth()+1)}-${pd(d.getDate())}`,
      time: `${pd(d.getHours())}:${pd(d.getMinutes())}`,
    };
  };
  const t0 = tsToInputs(n.ts);
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="dp-detail">
      <div class="dp-section">
        <input type="text" class="dp-title-input" id="tl-edit-title" value="${esc(n.title || '')}">
      </div>
      <div class="dp-section">
        <textarea class="dp-note-input" id="tl-edit-note" rows="3">${esc(n.note || '')}</textarea>
      </div>
      <div class="dp-section">
        <div class="dp-section-title">时间</div>
        <div style="display:flex;gap:8px;">
          <input type="date" id="tl-edit-date" value="${t0.date}" style="flex:1;padding:8px;border:1px solid var(--border-soft);background:var(--bg-input);color:var(--text);border-radius:8px;font-size:13px;">
          <input type="time" id="tl-edit-time" value="${t0.time}" style="flex:1;padding:8px;border:1px solid var(--border-soft);background:var(--bg-input);color:var(--text);border-radius:8px;font-size:13px;">
        </div>
      </div>
      <div class="dp-section">
        <div class="dp-section-title">图片</div>
        <div id="tl-edit-img-wrap" class="tl-img-wrap"></div>
        <label class="tl-img-add-btn">
          <input type="file" accept="image/*" id="tl-edit-img-input" hidden>
          <span class="ico-plus"></span><span>${n.cloudFileID ? '换图' : '加图'}</span>
        </label>
      </div>
    </div>
    <div class="dp-footer">
      <button class="dp-project-pill" data-action="del" style="color:var(--danger);"><span class="ico-trash"></span><span>删除</span></button>
      <button class="dp-more-btn" data-action="cancel">取消</button>
      <button class="dp-more-btn" data-action="save" style="background:var(--accent);color:#fff;">保存</button>
    </div>
  `, (body) => {
    // 编辑模式:本地暂存「待应用」的图片状态(避免改了 cancel 还是改了)
    let imgState = n.cloudFileID
      ? { name: n.image || '已附图', cloudFileID: n.cloudFileID, _orig: true }
      : null;
    const imgWrap = body.querySelector('#tl-edit-img-wrap');
    const refreshImg = () => {
      if (!imgState) { imgWrap.innerHTML = ''; return; }
      imgWrap.innerHTML = `<div class="tl-img-preview">
        <span>📎 ${esc(imgState.name)}</span>
        <button class="tl-img-x" title="移除">×</button>
      </div>`;
      imgWrap.querySelector('.tl-img-x').onclick = () => { imgState = null; refreshImg(); };
    };
    refreshImg();
    body.querySelector('#tl-edit-img-input').addEventListener('change', async (e) => {
      const f = (e.target.files || [])[0];
      if (!f) return;
      if (!tcbApp || !uid) { showToast('未登录,不能上传'); return; }
      showToast('上传中…');
      try {
        const cloudPath = `psfocus-timeline/${p.id}/${Date.now()}-${f.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
        const fid = res && res.fileID;
        if (fid) { imgState = { name: f.name, cloudFileID: fid }; refreshImg(); showToast('已上传'); }
        else showToast('上传失败');
      } catch (err) { console.warn('[tl-upload]', err); showToast('上传失败'); }
      e.target.value = '';
    });
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const newTitle = (body.querySelector('#tl-edit-title').value || '').trim();
      const newNote = (body.querySelector('#tl-edit-note').value || '').trim();
      const dateStr = body.querySelector('#tl-edit-date').value;
      const timeStr = body.querySelector('#tl-edit-time').value;
      if (!newTitle) { showToast('标题不能为空'); return; }
      n.title = newTitle;
      if (newNote) n.note = newNote; else delete n.note;
      const newTs = combineDateAndTime(dateStr, timeStr);
      if (Number.isFinite(newTs)) n.ts = newTs;
      // 图片同步
      if (imgState) {
        n.image = imgState.name;
        n.cloudFileID = imgState.cloudFileID;
      } else {
        delete n.image;
        delete n.cloudFileID;
      }
      p.updatedAt = Date.now();   // 时间轴节点变动算作项目更新
      pushState();
      closeSheet();
      renderAll();
      showToast('节点已更新');
    };
    body.querySelector('[data-action="del"]').onclick = () => {
      if (!confirm('删除这个节点?')) return;
      p.timeline = (p.timeline || []).filter(x => x.id !== nodeId);
      p.updatedAt = Date.now();   // 时间轴节点变动算作项目更新
      pushState();
      closeSheet();
      renderAll();
      showToast('节点已删除');
    };
  });
}

// 子任务完成态(列表侧)— 检查事项 + 直接父级是重复任务 → per-occurrence,否则 done
// 语义与详情 _subDoneNow 一致(那边是闭包,这里全局复刻)
function _childDoneNowM(child) {
  if (child && child.checklistItem === true) {
    const par = (state.tasks || []).find(x => x.id === child.parentTaskId);
    if (par && _isRecurringTaskM(par)) {
      const occ = _currentOccurrenceForTaskM(par);
      if (occ == null) return false;
      const key = _occDayKeyM(occ);
      const all = par.subtaskCompletions || {};
      const m = all[key] || all[occ] || {};
      return !!m[child.id];
    }
  }
  return !!(child && child.done);
}
// 列表里勾子任务 — 与详情 toggle-sub 的 source==='task' 分支同语义
function toggleChildTaskDone(sid) {
  const child = state.tasks.find(x => x.id === sid);
  if (!child) return;
  const par = state.tasks.find(x => x.id === child.parentTaskId);
  if (child.checklistItem === true && par && _isRecurringTaskM(par)) {
    const occ = _currentOccurrenceForTaskM(par);
    if (occ != null) {
      _toggleSubtaskForM(child, par, occ);
      pushState(); renderAll();
      return;
    }
  }
  child.done = !child.done;
  child.doneAt = child.done ? Date.now() : null;
  child.updatedAt = Date.now();
  if (child.done) _playCompletionSoundM();
  pushState(); renderAll();
}
// 当前上下文是否隐藏已完成 —— 项目清单看 p.hideCompleted,其它看全局 ui.hideCompletedSmart,
// 任一开启即隐藏。子任务树 / 详情抽屉 / 列表分区共用同一判定(Kayu 2026-07-26 二修)
function _hideDoneNowM() {
  if (ui.hideCompletedSmart) return true;
  try {
    const cl = getCurrentList();
    if (cl && cl.kind === 'project' && cl.project && cl.project.hideCompleted) return true;
  } catch (_) {}
  return false;
}
// 「已完成」分区 — 可折叠(默认折叠,滴答式;Kayu 2026-07-26)
function _doneSectionHtml(done, key) {
  const open = ui.expandedDoneSections.has(key);
  let h = `<div class="section-title done-sec-toggle" data-done-key="${esc(key)}">
    <span>已完成 (${done.length})</span>
    <button class="card-expander ${open ? 'open' : ''}"></button>
  </div>`;
  if (open) h += `<div class="card-list">${done.map(taskCardHtml).join('')}</div>`;
  return h;
}
function taskCardHtml(t) {
  const proj = projectOf(t);
  const projColor = proj?.color || '';
  const timeStr = fmtTaskTime(t);
  const tCls = timeStateClass(t);
  const tags = (t.tags || []).slice(0, 3);
  const animCls = _animateDoneIds.has(t.id) ? ' just-done-anim' : '';
  // 子任务树(滴答式,Kayu 2026-07-25):多级递归缩进、每级独立折叠箭头、≡ n/m 徽标;
  // 桌面模型子任务(parentTaskId)可勾选可点进详情,检查事项走 per-occurrence;
  // 老 mobile t.subtasks 平铺行只能勾选
  const _kidsOfM = (pid) => (state.tasks || [])
    .filter(x => x.parentTaskId === pid)
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  const kids = _kidsOfM(t.id);
  const legacySubs = Array.isArray(t.subtasks) ? t.subtasks : [];
  const subTotal = kids.length + legacySubs.length;
  const subDone = kids.filter(c => _childDoneNowM(c)).length + legacySubs.filter(s => s.done).length;
  const expanded = subTotal && ui.expandedSubtasks.has(t.id);
  let subsHtml = '';
  if (expanded) {
    const _hideDone = _hideDoneNowM();
    let rows = '';
    const walk = (c, depth) => {
      if (_hideDone && _childDoneNowM(c)) return;   // 隐藏已完成:整棵剪掉
      const g = _kidsOfM(c.id);
      const cd = _childDoneNowM(c);
      const cOpen = ui.expandedSubtasks.has(c.id);
      const cTime = fmtTaskTime(c);
      const metaBits = [];
      if (g.length) metaBits.push(`<span class="card-subcount">≡ ${g.filter(x => _childDoneNowM(x)).length}/${g.length}</span>`);
      if (cTime) metaBits.push(`<span class="meta-due ${timeStateClass(c)}">${esc(cTime)}</span>`);
      rows += `<div class="card-sub" data-sub-task-id="${esc(c.id)}"${depth ? ` style="margin-left:${depth * 22}px"` : ''}>
        <span class="card-sub-check ${cd ? 'checked' : ''}">${cd ? '✓' : ''}</span>
        <span class="card-sub-body">
          <span class="card-sub-title ${cd ? 'done' : ''}">${esc(c.title || '(无标题)')}</span>
          ${metaBits.length ? `<span class="card-sub-meta">${metaBits.join('')}</span>` : ''}
        </span>
        ${g.length ? `<button class="card-expander ${cOpen ? 'open' : ''}" data-expander-id="${esc(c.id)}"></button>` : ''}
      </div>`;
      if (g.length && cOpen) g.forEach(k => walk(k, depth + 1));
    };
    kids.forEach(k => walk(k, 0));
    legacySubs.forEach(s => {
      if (_hideDone && s.done) return;
      rows += `<div class="card-sub" data-sub-legacy-id="${esc(s.id)}">
        <span class="card-sub-check ${s.done ? 'checked' : ''}">${s.done ? '✓' : ''}</span>
        <span class="card-sub-body"><span class="card-sub-title ${s.done ? 'done' : ''}">${esc(s.title || '')}</span></span>
      </div>`;
    });
    subsHtml = `<div class="card-subs">${rows}</div>`;
  }
  return `
    <div class="card ${t.done ? 'completed' : ''}${animCls}" data-task-id="${esc(t.id)}">
      <div class="card-checkbox ${t.done ? 'checked' : ''}"><span class="ico-check"></span></div>
      <div class="card-body">
        <div class="card-title">${esc(t.title || '(无标题)')}</div>
        ${(timeStr || proj || tags.length || subTotal) ? `<div class="card-meta">
          ${proj ? `${projColor ? `<span class="proj-color" style="background:${esc(projColor)}"></span>`:''}<span>${esc(proj.name)}</span>` : ''}
          ${(proj && (timeStr || tags.length)) ? `<span class="dot">·</span>` : ''}
          ${timeStr ? `<span class="meta-due ${tCls}">${esc(timeStr)}</span>` : ''}
          ${(timeStr && tags.length) ? `<span class="dot">·</span>` : ''}
          ${tags.map(tg => `<span class="tag-chip">${esc(tg)}</span>`).join('')}
          ${(subTotal && (proj || timeStr || tags.length)) ? `<span class="dot">·</span>` : ''}
          ${subTotal ? `<span class="card-subcount">≡ ${subDone}/${subTotal}</span>` : ''}
        </div>` : ''}
        ${subsHtml}
      </div>
      ${subTotal ? `<button class="card-expander ${expanded ? 'open' : ''}" data-expander-id="${esc(t.id)}"></button>` : ''}
    </div>`;
}

// 智能清单里的事件卡片(无勾选框,日历图标 + 时间);点开事件详情
function eventCardHtml(e) {
  const proj = e.projectId ? state.projects.find(p => p.id === e.projectId) : null;
  const dotColor = e.color || (proj && proj.color) || '';
  const timeStr = fmtTaskTime(e);
  const tCls = timeStateClass(e);
  const tags = (e.tags || []).slice(0, 3);
  return `
    <div class="card card-event" data-event-id="${esc(e.id)}">
      <div class="card-kind-ico"><span class="ico-calendar"></span></div>
      <div class="card-body">
        <div class="card-title">${esc(e.title || '(未命名事件)')}</div>
        ${(timeStr || proj || tags.length) ? `<div class="card-meta">
          ${dotColor ? `<span class="proj-color" style="background:${esc(dotColor)}"></span>` : ''}
          ${proj ? `<span>${esc(proj.name)}</span>` : ''}
          ${(proj && timeStr) ? `<span class="dot">·</span>` : ''}
          ${timeStr ? `<span class="meta-due ${tCls}">${esc(timeStr)}</span>` : ''}
          ${((proj || timeStr) && tags.length) ? `<span class="dot">·</span>` : ''}
          ${tags.map(tg => `<span class="tag-chip">${esc(tg)}</span>`).join('')}
        </div>` : ''}
      </div>
    </div>`;
}
// 智能清单里的项目卡片;点击导航到该项目
function projectCardHtml(p) {
  const ico = renderCustomIconHtml(p.icon, 'card-kind-ico-svg', p.color || '');
  const range = (p.dueStart || p.dueEnd)
    ? (fmtDate(p.dueStart || p.dueEnd) + (p.dueEnd && p.dueEnd !== p.dueStart ? ' - ' + fmtDate(p.dueEnd) : ''))
    : '';
  const undone = state.tasks.filter(t => t.projectId === p.id && !t.done).length;
  return `
    <div class="card card-project" data-project-nav="${esc(p.id)}">
      <div class="card-kind-ico">${ico || `<span class="${p.color ? '' : 'ico-folder'}" ${p.color ? `style="width:11px;height:11px;border-radius:50%;background:${esc(p.color)}"` : ''}></span>`}</div>
      <div class="card-body">
        <div class="card-title">${esc(p.name || '未命名项目')}</div>
        ${(range || undone) ? `<div class="card-meta">
          ${range ? `<span class="meta-due">${esc(range)}</span>` : ''}
          ${(range && undone) ? `<span class="dot">·</span>` : ''}
          ${undone ? `<span>${undone} 个未完成</span>` : ''}
        </div>` : ''}
      </div>
    </div>`;
}
function bindTaskCards(view) {
  view.querySelectorAll('.card[data-task-id]').forEach(card => {
    const id = card.dataset.taskId;
    card.querySelector('.card-checkbox').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleTaskDone(id);
    });
    card.addEventListener('click', () => openTaskDetail(id, { mode: 'p1' }));
    // 子任务树:折叠箭头(卡片级 + 任意子级共用);真任务行勾选/点进详情;legacy 行只能勾选
    card.querySelectorAll('[data-expander-id]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const eid = btn.dataset.expanderId;
        if (ui.expandedSubtasks.has(eid)) ui.expandedSubtasks.delete(eid);
        else ui.expandedSubtasks.add(eid);
        saveUI(); renderAll();
      });
    });
    card.querySelectorAll('.card-sub[data-sub-task-id]').forEach(row => {
      const sid = row.dataset.subTaskId;
      row.querySelector('.card-sub-check').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleChildTaskDone(sid);
      });
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        openTaskDetail(sid, { mode: 'p1' });
      });
    });
    card.querySelectorAll('.card-sub[data-sub-legacy-id]').forEach(row => {
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        const t = state.tasks.find(x => x.id === id);
        const s = t && (t.subtasks || []).find(x => x.id === row.dataset.subLegacyId);
        if (!s) return;
        s.done = !s.done;
        s.doneAt = s.done ? Date.now() : null;
        if (s.done) _playCompletionSoundM();
        pushState(); renderAll();
      });
    });
  });
  view.querySelectorAll('.card[data-event-id]').forEach(card => {
    card.addEventListener('click', () => openEventDetail(card.dataset.eventId));
  });
  view.querySelectorAll('.card[data-project-nav]').forEach(card => {
    card.addEventListener('click', () => {
      ui.selectedKind = 'project'; ui.selectedId = card.dataset.projectNav;
      saveUI(); renderAll();
    });
  });
  // 「已完成」分区折叠开关
  view.querySelectorAll('.done-sec-toggle').forEach(el => {
    el.addEventListener('click', () => {
      const k = el.dataset.doneKey;
      if (ui.expandedDoneSections.has(k)) ui.expandedDoneSections.delete(k);
      else ui.expandedDoneSections.add(k);
      saveUI(); renderAll();
    });
  });
  // 长按拖拽排序 / 拖到卡片上变子任务(项目/任务清单内,Kayu 2026-07-26)
  bindTaskDragSort(view);
}

// 长按 380ms 抬起卡片 → 上下拖动重排(写 order)/ 横向偏移 44px 悬到别的卡上 → 变它的子任务。
// 只在项目/任务清单启用:智能清单按时间排序,手动顺序无处落地。
function bindTaskDragSort(view) {
  const cl = getCurrentList();
  if (cl.kind !== 'project') return;
  const list = view.querySelector('.card-list');   // 第一个 card-list = 未完成区
  if (!list) return;
  let timer = null, dragEl = null, startX = 0, startY = 0, baseY = 0, ontoEl = null, moved = false;
  const cards = () => Array.from(list.children).filter(el => el.classList && el.classList.contains('card'));
  const clear = () => {
    clearTimeout(timer); timer = null;
    if (dragEl) { dragEl.classList.remove('drag-lift'); dragEl.style.transform = ''; }
    if (ontoEl) ontoEl.classList.remove('drag-onto');
    dragEl = null; ontoEl = null;
  };
  list.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const card = e.target.closest && e.target.closest('.card[data-task-id]');
    if (!card || card.parentElement !== list) return;
    if (e.target.closest('.card-checkbox, .card-expander, .card-sub')) return;
    const t = e.touches[0];
    startX = t.clientX; startY = baseY = t.clientY; moved = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      dragEl = card;
      card.classList.add('drag-lift');
      try { navigator.vibrate && navigator.vibrate(12); } catch (_) {}
    }, 380);
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (!dragEl) {
      // 长按成立前明显移动 = 用户在滚列表,取消
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > 9) { clearTimeout(timer); timer = null; }
      return;
    }
    if (e.cancelable) e.preventDefault();   // 拖拽中锁页面滚动
    moved = true;
    dragEl.style.transform = `translateY(${t.clientY - baseY}px) scale(1.02)`;
    const sibs = cards().filter(c => c !== dragEl);
    // onto 判定:横向拖出 44px 且指针落在某兄弟卡片中带
    let hit = null;
    for (const s of sibs) {
      const r = s.getBoundingClientRect();
      if (t.clientY > r.top + r.height * 0.25 && t.clientY < r.bottom - r.height * 0.25) { hit = s; break; }
    }
    const ontoIntent = hit && (t.clientX - startX) > 44;
    if (ontoEl && ontoEl !== hit) { ontoEl.classList.remove('drag-onto'); ontoEl = null; }
    if (ontoIntent) {
      ontoEl = hit; hit.classList.add('drag-onto');
      return;
    }
    if (ontoEl) { ontoEl.classList.remove('drag-onto'); ontoEl = null; }
    // 排序:越过相邻卡片中点就交换 DOM 位置(监听器随节点走,不丢)
    for (const s of sibs) {
      const r = s.getBoundingClientRect();
      const before = !!(dragEl.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_PRECEDING);
      if (before && t.clientY < r.top + r.height / 2) {
        list.insertBefore(dragEl, s); dragEl.style.transform = ''; baseY = t.clientY; break;
      }
      if (!before && t.clientY > r.top + r.height / 2) {
        list.insertBefore(dragEl, s.nextSibling); dragEl.style.transform = ''; baseY = t.clientY; break;
      }
    }
  }, { passive: false });
  const end = () => {
    clearTimeout(timer); timer = null;
    if (!dragEl) return;
    const el = dragEl, onto = ontoEl, didMove = moved;
    clear();
    if (!didMove) return;
    const id = el.dataset.taskId;
    const t = state.tasks.find(x => x.id === id);
    if (!t) return;
    if (onto && onto.dataset.taskId && onto.dataset.taskId !== id) {
      // 变子任务(更改所属)
      const newPid = onto.dataset.taskId;
      t.parentTaskId = newPid;
      const maxOrder = state.tasks.filter(x => x.parentTaskId === newPid).reduce((m, x) => Math.max(m, x.order || 0), 0);
      t.order = maxOrder + 100;
      t.updatedAt = Date.now();
      ui.expandedSubtasks.add(newPid); saveUI();
      showToast('已设为子任务');
    } else {
      // 重排:按当前 DOM 顺序重写 order
      cards().forEach((c, i) => {
        const tt = state.tasks.find(x => x.id === c.dataset.taskId);
        const no = (i + 1) * 100;
        if (tt && tt.order !== no) { tt.order = no; tt.updatedAt = Date.now(); }
      });
    }
    pushState(); renderAll();
  };
  list.addEventListener('touchend', end);
  list.addEventListener('touchcancel', () => clear());
}

// 完成动画:勾选时把 task id 加进 Set,renderAll 后渲染时给对应行加 .just-done-anim class
const _animateDoneIds = new Set();
function _markDoneAnim(id) {
  if (!id) return;
  _animateDoneIds.add(id);
  setTimeout(() => _animateDoneIds.delete(id), 600);
}

function toggleTaskDone(id) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  // 重复任务勾选 = 完成 nextPending occurrence;非重复切 t.done
  const isRecurring = _isRecurringTask(t);
  if (isRecurring) {
    const recur = (t.schedules || []).find(s => s && s.repeat && s.repeat !== 'none');
    const pendingTs = _nextPendingOccurrence(t);
    if (recur && pendingTs != null) {
      toggleOccurrenceDone(t, recur, pendingTs);
      _markDoneAnim(id);
      pushState(); renderAll();
      showToast('已完成本次');
    }
    return;
  }
  const willBeDone = !t.done;
  t.done = !t.done;
  t.doneAt = t.done ? Date.now() : null;
  let storyPlayed = false;
  if (willBeDone) {
    _markDoneAnim(id);
    _playCompletionSoundM();
    // 滴答风完成动效:动画层挂 body,列表怎么重渲都不打断(和桌面同一套做法)
    try {
      const row = Array.from(document.querySelectorAll('[data-task-id]'))
        .find(el => el.dataset.taskId === id && el.classList.contains('task-card'));
      if (row) storyPlayed = _playDoneStoryM(row);
    } catch (_) {}
  }
  pushState();
  if (storyPlayed) setTimeout(renderAll, 420); else renderAll();
}

// 移动端完成故事:勾选框画弧 + 打勾 + 暖黄横扫(与桌面同语言,尺寸按手机行高)
function _playDoneStoryM(rowEl) {
  const r = rowEl.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const host = document.createElement('div');
  host.className = 'm-done-story';
  host.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;`;
  host.innerHTML = `<span class="m-done-sweep"></span>
    <svg class="m-done-ring" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9"></circle>
      <path class="m-done-check" d="M7.4 12.3l3.1 3.1 6.1-6.6"></path>
    </svg>`;
  document.body.appendChild(host);
  rowEl.classList.add('m-done-out');
  setTimeout(() => { try { host.remove(); } catch (_) {} }, 800);
  return true;
}

// ----- 看板视图 -----
function renderKanbanView(view, cl) {
  const p = cl.project;
  const cols = (Array.isArray(p.kanbanColumns) && p.kanbanColumns.length) ? p.kanbanColumns : ['未开始', '进行中', '已完成'];
  const grouped = cols.map(col => ({
    name: col,
    tasks: cl.tasks.filter(t => (t.kanbanColumn || cols[0]) === col),
  }));
  const hideCompleted = !!p.hideCompleted;
  let html = `<div class="kanban">`;
  grouped.forEach(g => {
    let ts = g.tasks.slice();
    if (hideCompleted) ts = ts.filter(t => !t.done);
    ts.sort((a, b) => (a.done?1:0)-(b.done?1:0) || (b.createdAt||0)-(a.createdAt||0));
    html += `<div class="kanban-col">
      <div class="kanban-col-head"><span class="kanban-col-name">${esc(g.name)}</span><span class="kanban-col-count">${ts.length}</span></div>
      <div class="kanban-col-body">${ts.map(t => kanbanCardHtml(t, cols, g.name)).join('')}</div>
    </div>`;
  });
  html += `</div>`;
  view.innerHTML = html;
  bindTaskCards(view);
  // 绑定看板列切换:点卡片右下「⇄」可以切到下一列
  view.querySelectorAll('[data-kanban-next]').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = el.dataset.kanbanNext;
      const t = state.tasks.find(x => x.id === id);
      if (!t) return;
      const i = cols.indexOf(t.kanbanColumn || cols[0]);
      t.kanbanColumn = cols[(i+1) % cols.length];
      pushState(); renderAll();
    });
  });
}
function kanbanCardHtml(t, cols, curCol) {
  const proj = projectOf(t);
  const tags = (t.tags || []).slice(0, 2);
  const timeStr = fmtTaskTime(t);
  const tCls = timeStateClass(t);
  return `
    <div class="card ${t.done ? 'completed' : ''}" data-task-id="${esc(t.id)}">
      <div class="card-checkbox ${t.done ? 'checked' : ''}"><span class="ico-check"></span></div>
      <div class="card-body">
        <div class="card-title">${esc(t.title || '(无标题)')}</div>
        ${(timeStr || tags.length) ? `<div class="card-meta">
          ${timeStr ? `<span class="meta-due ${tCls}">${esc(timeStr)}</span>` : ''}
          ${tags.map(tg => `<span class="tag-chip">${esc(tg)}</span>`).join('')}
        </div>` : ''}
        <div class="kanban-col-switch" data-kanban-next="${esc(t.id)}">→ ${esc(cols[(cols.indexOf(curCol)+1)%cols.length])}</div>
      </div>
    </div>`;
}

// ----- 甘特图视图(简化版) -----
function renderGanttView(view, cl) {
  const tasks = cl.tasks.filter(t => t.start || t.dueAt).slice();
  if (!tasks.length) {
    view.innerHTML = `<div class="empty">这个项目里没有任务设置时间<br><br>设置时间后,任务会显示在甘特图上</div>`;
    return;
  }
  // 找时间范围
  let minMs = Infinity, maxMs = -Infinity;
  tasks.forEach(t => {
    const a = t.start || t.dueAt, b = t.end || t.dueAt || a;
    if (a < minMs) minMs = a;
    if (b > maxMs) maxMs = b;
  });
  // 最少 14 天范围
  const DAY = 86400000;
  if (maxMs - minMs < 14*DAY) maxMs = minMs + 14*DAY;
  const min0 = startOfDay(new Date(minMs)).getTime();
  const max0 = startOfDay(new Date(maxMs)).getTime() + DAY;
  const totalDays = Math.ceil((max0 - min0) / DAY);
  const COL_W = 36, ROW_H = 40, TITLE_W = 120;
  // 表头
  let header = '';
  for (let i = 0; i < totalDays; i++) {
    const d = new Date(min0 + i*DAY);
    const isToday = d.toDateString() === new Date().toDateString();
    const isWk = d.getDay() === 0 || d.getDay() === 6;
    header += `<div class="gantt-day ${isToday?'today':''} ${isWk?'weekend':''}" style="width:${COL_W}px">
      <div class="gantt-day-num">${d.getDate()}</div>
      <div class="gantt-day-dow">${'日一二三四五六'[d.getDay()]}</div>
    </div>`;
  }
  // 任务行
  const rows = tasks.map(t => {
    const a = t.start || t.dueAt, b = t.end || t.dueAt || a;
    const left = TITLE_W + ((a - min0) / DAY) * COL_W;
    const width = Math.max(8, ((b - a) / DAY) * COL_W);
    const proj = projectOf(t);
    const color = proj?.color || 'var(--accent)';
    return `<div class="gantt-row" data-task-id="${esc(t.id)}">
      <div class="gantt-row-title">${esc(t.title || '(无标题)')}</div>
      <div class="gantt-bar ${t.done?'done':''}" style="left:${left}px;width:${width}px;background:${esc(color)}1a;border-color:${esc(color)};color:${esc(color)};">
        <span class="gantt-bar-label">${esc(t.title || '')}</span>
      </div>
    </div>`;
  }).join('');
  view.innerHTML = `
    <div class="gantt-wrap">
      <div class="gantt-scroll">
        <div class="gantt-header" style="width:${totalDays*COL_W}px;">${header}</div>
        <div class="gantt-body" style="width:${totalDays*COL_W + TITLE_W}px;">${rows}</div>
      </div>
    </div>`;
  view.querySelectorAll('.gantt-row[data-task-id]').forEach(row => {
    row.addEventListener('click', () => openTaskDetail(row.dataset.taskId, { mode: 'p1' }));
  });
}

// =========================================================
// ===== 任务详情抽屉 =====
// =========================================================
// 任务详情两种模式 (Kayu 2026-05-28 第 2 轮):
//   p1 = 只查看小抽屉 (60svh, 没退出按钮, 没底栏, inputs readonly)
//   p2 = 输入态全屏 (95svh, 左上角 ← 退出, 底栏有 tag/sub/img/收起 图标)
// 全局保留 — 关闭 sheet 后下次开同一任务记住偏好;但每次从外部打开(列表点)默认 p1
let _taskDetailMode = 'p1';
// _restoreFocus = 重渲后要把光标聚回哪个 input (p1→p2 切换用)
let _taskDetailRestoreFocus = null;
// 详情抽屉「新增子任务」输入框里没提交的草稿 — 重建 DOM 会连锅端掉,这里跨重建带过去
let _taskDetailPendingSubText = '';
// 重建详情前抢救未落库的输入:标题 / 备注直接写回 state(不依赖 blur 时序),
// 子任务输入框没有落库路径 → 存进模块变量,渲染后再填回去。
// 参照时间选择器已有的 _readInputs-before-rerender 模式(见 openQuickTimePickerSheet)。
function _flushTaskDetailInputs() {
  try {
    const body = $('sheet-body');
    if (!body) return;
    const sub = body.querySelector('.dp-sub-add-input');
    if (sub && sub.value.trim()) _taskDetailPendingSubText = sub.value;
    const titleEl = body.querySelector('.dp-title-input');
    const noteEl = body.querySelector('.dp-note-input');
    const tid = body.dataset.taskId;
    if (!tid) return;
    const cur = (state.tasks || []).find(x => x.id === tid);
    if (!cur) return;
    let dirty = false;
    // 标题空值不落库(沿用原 blur 守卫:清空标题视为误操作,不写)
    if (titleEl && titleEl.value.trim() && titleEl.value.trim() !== cur.title) {
      cur.title = titleEl.value.trim(); dirty = true;
    }
    // 备注允许清空 —— 清备注是正常意图
    if (noteEl && (noteEl.value || '') !== (cur.note || '')) {
      cur.note = noteEl.value || ''; dirty = true;
    }
    if (dirty) { cur.updatedAt = Date.now(); pushState(); }
  } catch (_) {}
}

// 手机端事件详情 sheet — 看详情 / 改时间(含重复)/ 删除。颜色、项目归属等高级编辑仍在桌面端。
// 复用任务那套时间编辑器 openQuickTimePickerSheet + legacy 镜像同步。
function openEventDetail(id) {
  const foodEvent = (state.events || []).find(e => e.id === id && e.foodMealId);
  if (foodEvent) { ui.tab = 'food'; renderAll(); window.PSFoodUI.openMeal(foodEvent.foodMealId); window.PSFoodUI.render(); return; }
  const ev = (state.events || []).find(x => x.id === id);
  if (!ev) { showToast('该事件已被删除'); return; }
  const body = $('sheet-body'); const sheet = $('sheet');
  if (!body || !sheet) return;
  const _syncLegacy = () => {
    if (!ev.schedules || !ev.schedules.length) { ev.start = null; ev.end = null; ev.allDay = false; }
    else { const s0 = ev.schedules[0]; ev.start = s0.start || null; ev.end = s0.end || null; ev.allDay = !!s0.allDay; }
  };
  const schedules = (ev.schedules && ev.schedules.length)
    ? ev.schedules
    : (ev.start ? [{ id: 'legacy', start: ev.start, end: ev.end, allDay: ev.allDay, repeat: 'none', kind: ev.end ? 'range' : 'date' }] : []);
  const color = colorOfCalItem(ev) || 'var(--accent)';
  const schedHtml = schedules.map(s => `<span class="dp-sched-pill">
      <span class="ico-clock"></span>
      <span class="dp-sched-text">${esc(fmtSchedule(s))}</span>
      <button class="dp-sched-x" data-ev-sched-x="${esc(s.id || 'legacy')}" title="删除此时间">×</button>
    </span>`).join('');
  body.innerHTML = `<div class="dp-detail" style="padding:16px;">
    <div style="display:inline-block;font-size:11px;color:#fff;background:${esc(color)};border-radius:5px;padding:1px 8px;margin-bottom:10px;">事件</div>
    <input class="dp-title-input" id="ev-detail-title" value="${esc(ev.title || '')}" placeholder="事件标题" style="width:100%;font-size:17px;font-weight:600;border:0;outline:0;background:transparent;margin-bottom:12px;" />
    <div class="dp-sched-row" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
      ${schedHtml}
      <button class="dp-add-sched-btn" id="ev-add-sched"><span class="ico-plus"></span> 加时间</button>
    </div>
    <div class="dp-merged-tags">${(ev.tags || []).map(tg => '<span class="dp-tag-chip"><button class="tag-chip-label" data-replace-event-tag="' + esc(tg) + '" title="替换标签">' + esc(tg) + '</button><button class="dp-tag-chip-x" data-remove-event-tag="' + esc(tg) + '" title="移除">×</button></span>').join('')}</div>
    <button id="ev-delete" style="margin-top:22px;width:100%;padding:11px;border:1px solid var(--danger,#d54141);border-radius:10px;background:transparent;color:var(--danger,#d54141);font-size:14px;">删除事件</button>
    <div style="margin-top:12px;color:var(--text-dim);font-size:11.5px;text-align:center;">颜色 / 项目归属等更多设置请在桌面端编辑</div>
  </div>`;
  sheet.classList.remove('hidden');

  const titleEl = body.querySelector('#ev-detail-title');
  if (titleEl) {
    const saveTitle = () => { const v = (titleEl.value || '').trim(); if (v !== (ev.title || '')) { ev.title = v; pushState(); renderAll(); } };
    titleEl.addEventListener('blur', saveTitle);
    titleEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); titleEl.blur(); } });
  }
  // +加时间 → 永远【新增】一段(不再覆盖第一段);单击已有 pill 才是改那一段(与任务详情/桌面一致)
  const addBtn = body.querySelector('#ev-add-sched');
  if (addBtn) addBtn.onclick = () => {
    openQuickTimePickerSheet(null, (newSched) => {
      if (!newSched) return;
      if (!Array.isArray(ev.schedules)) ev.schedules = [];
      ev.schedules.push(newSched);
      _syncLegacy();
      pushState(); openEventDetail(id); renderAll();
    });
  };
  // 单击已有时间 pill 的文字/时钟 → 编辑该 schedule
  body.querySelectorAll('.dp-sched-pill').forEach(pill => {
    const xBtn = pill.querySelector('[data-ev-sched-x]');
    const sid = xBtn && xBtn.dataset.evSchedX;
    const editAreas = [pill.querySelector('.dp-sched-text'), pill.querySelector('.ico-clock')].filter(Boolean);
    editAreas.forEach(el => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', (evt) => {
        evt.stopPropagation();
        const existing = (sid && sid !== 'legacy')
          ? (ev.schedules || []).find(s => s.id === sid)
          : (ev.schedules || [])[0] || (ev.start ? { start: ev.start, end: ev.end, allDay: !!ev.allDay, repeat: 'none' } : null);
        openQuickTimePickerSheet(existing || null, (newSched) => {
          if (!newSched) return;
          if (!Array.isArray(ev.schedules)) ev.schedules = [];
          if (sid && sid !== 'legacy') {
            const idx = ev.schedules.findIndex(s => s.id === sid);
            if (idx >= 0) ev.schedules[idx] = newSched; else ev.schedules.push(newSched);
          } else {
            if (ev.schedules.length) ev.schedules[0] = newSched; else ev.schedules.push(newSched);
          }
          _syncLegacy();
          pushState(); openEventDetail(id); renderAll();
        });
      });
    });
  });
  body.querySelectorAll('[data-ev-sched-x]').forEach(b => b.onclick = () => {
    const sid = b.dataset.evSchedX;
    if (!Array.isArray(ev.schedules)) ev.schedules = [];
    if (sid === 'legacy') ev.schedules = [];
    else ev.schedules = ev.schedules.filter(s => s.id !== sid);
    _syncLegacy();
    pushState(); openEventDetail(id); renderAll();
  });
  body.querySelectorAll('[data-replace-event-tag]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    _showTagReplacement(b, b.dataset.replaceEventTag, next => {
      ev.tags = [...new Set((ev.tags || []).map(tg => tg === b.dataset.replaceEventTag ? next : tg))];
      ev.updatedAt = Date.now(); pushState(); openEventDetail(id); renderAll();
    });
  });
  body.querySelectorAll('[data-remove-event-tag]').forEach(b => b.onclick = e => {
    e.stopPropagation(); ev.tags = (ev.tags || []).filter(tg => tg !== b.dataset.removeEventTag);
    ev.updatedAt = Date.now(); pushState(); openEventDetail(id); renderAll();
  });
  const delBtn = body.querySelector('#ev-delete');
  if (delBtn) delBtn.onclick = () => {
    const doDelete = () => {
      state.events = (state.events || []).filter(x => x.id !== id);
      // 级联删事件下的检查事项/子任务整棵子树,否则留下永远隐身还一直同步的孤儿(桌面两端已级联)
      const _seed = (state.tasks || []).filter(x => x.parentEventId === id).map(x => x.id);
      const _del = _taskSubtreeIdsM(_seed);
      state.tasks = (state.tasks || []).filter(x => !_del.has(x.id));
      pushState(); closeSheet(); renderAll();
    };
    if (typeof showConfirm === 'function') {
      showConfirm({
        title: '删除事件',
        message: `删除事件「${ev.title || '(无标题)'}」?此操作不可恢复。`,
        okText: '删除', danger: true, onOk: doDelete,
      });
    } else if (confirm(`删除事件「${ev.title || '(无标题)'}」?`)) {
      doDelete();
    }
  };
}
// 删任务附图 —— 缩略图右上角的 × 和大图查看器里的删除都走这一个入口,
// 免得两处各写一份、改一处漏一处(2026-08-20)
function _mDeleteTaskImage(taskId, imgId) {
  if (!taskId || !imgId) return false;
  const t = (state.tasks || []).find(x => x.id === taskId);
  if (!t) return false;
  if (!confirm('删除这张图?')) return false;
  t.images = (t.images || []).filter(x => x.id !== imgId);
  t.updatedAt = Date.now();
  pushState();
  openTaskDetail(taskId);   // 重开详情刷新图片网格
  return true;
}

function openTaskDetail(id, opts) {
  try {
    return _openTaskDetailInner(id, opts);
  } catch (err) {
    // 详情打开崩了 — 把错误显出来, 别让用户看着空白界面卡死
    console.error('[task-detail crash]', err && err.stack || err);
    try {
      const body = document.getElementById('sheet-body');
      const sheet = document.getElementById('sheet');
      if (body && sheet) {
        body.innerHTML = `<div class="dp-detail" style="padding:18px;">
          <h3 style="margin:0 0 8px;color:#c84545;">打开任务详情失败</h3>
          <pre style="white-space:pre-wrap;font-size:11.5px;color:#444;background:#f4f4f6;padding:10px;border-radius:6px;overflow:auto;max-height:300px;">${String((err && err.stack) || err)}</pre>
          <button onclick="closeSheet()" style="margin-top:10px;padding:8px 18px;border:1px solid #ddd;border-radius:6px;background:#fff;">关闭</button>
        </div>`;
        sheet.classList.remove('hidden');
      }
    } catch (_) {}
  }
}
function _openTaskDetailInner(id, opts) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  if (opts && opts.mode) _taskDetailMode = opts.mode;
  const _mode = _taskDetailMode;
  // 保留 sheet 已打开时的滚动位置(子任务勾选/添加/删除等局部操作不要回顶)
  const _sheetEl = $('sheet');
  const _wasOpen = _sheetEl && !_sheetEl.classList.contains('hidden');
  const _prevScrollTop = _wasOpen ? (($('sheet-body').querySelector('.dp-detail') || {}).scrollTop || 0) : 0;
  // 重建前 flush 未提交的输入(2026-07-18)—— 本函数用 body.innerHTML 整块重建 DOM,任何触发它的
  // 操作(删时间/删标签/删图/切项目…)都会把没落库的输入连锅端掉。标题/备注靠 blur 落库、次序不可靠;
  // 「新增子任务」输入框更是压根没有落库路径,值只活在 DOM 里。这里统一在重建前抢救一次。
  if (_wasOpen) _flushTaskDetailInputs();
  const proj = projectOf(t);
  const projColor = proj ? (proj.color || '') : '';
  const projLabel = proj ? proj.name : '未分类';

  const isRecurring = _isRecurringTask(t);
  // 显示完成态:重复任务 → 看 nextPending occurrence 是否在已完成集合(永远 false:nextPending = 未完成的下一个)
  // 实际上 nextPending 永远是"未完成"的 → 显示未勾。点击 = 把它推进 completedOccurrences
  // 非重复 → 看 t.done
  const checked = isRecurring ? false : !!t.done;

  // 累计专注
  const ms = (state.sessions || []).filter(s => s.taskId === t.id).reduce((sum, s) => sum + (s.duration || 0), 0);
  const focusedHtml = ms >= 1000 ? `<div class="dp-meta"><span class="dp-meta-pill"><span class="ico-clock"></span>${esc(fmtHuman(ms))}</span></div>` : '';

  // schedule pill 行
  const schedules = (t.schedules && t.schedules.length)
    ? t.schedules
    : (t.start ? [{ id: 'legacy', start: t.start, end: t.end, allDay: t.allDay, repeat: 'none', kind: 'range' }] : []);
  // 对齐列表 fmtTaskTime:重复任务的 pill 显示"下一次未完成 occurrence",而不是原始 start
  const completedOcc = new Set(Array.isArray(t.completedOccurrences) ? t.completedOccurrences : []);
  const _effectiveSchedule = (s) => {
    if (!s || !s.start || !s.repeat || s.repeat === 'none') return s;
    const dur = (s.end && s.start) ? (s.end - s.start) : 0;
    let occ = new Date(s.start);
    if (s.repeat === 'workday' && (occ.getDay() === 0 || occ.getDay() === 6)) {
      do { occ.setDate(occ.getDate() + 1); } while (occ.getDay() === 0 || occ.getDay() === 6);
    }
    let safety = 5000;
    while (safety-- > 0) {
      const ts = occ.getTime();
      if (!completedOcc.has(ts)) {
        return { ...s, start: ts, end: dur > 0 ? ts + dur : null };
      }
      const next = new Date(occ);
      if (s.repeat === 'daily') next.setDate(next.getDate() + 1);
      else if (s.repeat === 'weekly') next.setDate(next.getDate() + 7);
      else if (s.repeat === 'monthly') next.setMonth(next.getMonth() + 1);
      else if (s.repeat === 'workday') {
        do { next.setDate(next.getDate() + 1); } while (next.getDay() === 0 || next.getDay() === 6);
      } else break;
      occ = next;
      if (occ.getTime() - Date.now() > 365 * 86400000 * 5) break;
    }
    return s;
  };
  const _schedStateClass = (s) => {
    if (t.done) return '';
    if (!s || !s.start) return '';
    if (s.repeat === 'daily') return '';   // 每日重复不标过期,同 timeStateClass
    const today0 = startOfDay(new Date()).getTime();
    const today1 = today0 + 86400000;
    if (s.start < today0) return 'overdue';
    if (s.start < today1) return 'today';
    return 'future';
  };
  // 是否是「由 t.start 合成的伪 schedule」(任务只有 legacy 时间字段,没有 schedules 数组)
  const _isLegacySynth = !(t.schedules && t.schedules.length);
  const schedHtml = schedules.map((s, i) => {
    const eff = _effectiveSchedule(s);
    // data-sched-idx 是删除的兜底身份:老数据 / 非本端写入的 schedule 可能没有 id,
    // 原来一律回落成字符串 'legacy',会命中 handler 的「清空整个 schedules」分支 → 删一条把别的全带走
    return `<span class="dp-sched-pill ${_schedStateClass(eff)}">
      <span class="ico-clock"></span>
      <span class="dp-sched-text">${esc(fmtSchedule(eff))}</span>
      <button class="dp-sched-x" data-action="dp-remove-schedule" data-task-id="${t.id}" data-sched-id="${esc(s.id || '')}" data-sched-idx="${i}"${_isLegacySynth ? ' data-sched-legacy="1"' : ''} title="删除此时间">×</button>
    </span>`;
  }).join('');

  // 子任务 — union 桌面模型(parentTaskId)+ 老 mobile 模型(t.subtasks 数组)
  const _kidsOf = (pid) => (state.tasks || [])
    .filter(x => x.parentTaskId === pid)
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  const childTasks = _kidsOf(t.id);
  const legacySubs = Array.isArray(t.subtasks) ? t.subtasks : [];
  // 完成态:检查事项 + 【直接父级】是重复任务 → per-occurrence(parent.subtaskCompletions[dayKey]),
  // 否则 !!c.done。对齐桌面 _renderDpSubRow;多级嵌套后直接父级不一定是本详情的任务 t,现场解析。
  // (旧实现只处理「直属 t」的检查事项,深层检查事项恒回落 c.done → 勾了永不亮,toggle 却在暗改 map)
  const _subDoneNow = (c) => {
    if (c && c.checklistItem === true) {
      const par = c.parentTaskId === t.id ? t : (state.tasks || []).find(x => x.id === c.parentTaskId);
      if (par && _isRecurringTaskM(par)) {
        const occ = _currentOccurrenceForTaskM(par);
        if (occ == null) return false;
        const key = _occDayKeyM(occ);
        const all = par.subtaskCompletions || {};
        const m = all[key] || all[occ] || {};
        return !!m[c.id];
      }
    }
    return !!(c && c.done);
  };
  const _renderSubRow = (s) => `
    <li class="dp-sub ${s.done?'done':''}" data-sub-id="${esc(s.id)}" data-sub-source="${s.source}" data-sub-parent="${esc(s.parent || '')}"${s.checklistItem ? ' data-sub-checklist="1"' : ''}${s.depth ? ` style="margin-left:${s.depth * 14}px"` : ''}>
      <button class="dp-sub-check ${s.done?'done':''}" data-action="toggle-sub">${s.done ? '✓' : ''}</button>
      ${s.checklistItem ? '<span class="dp-sub-checklist-mark" title="检查事项 — 每次重复都会重置">≡</span>' : ''}
      <span class="dp-sub-title" contenteditable="true" spellcheck="false" data-action="edit-sub-title">${esc(s.title || '')}</span>
      <button class="dp-sub-del" data-action="del-sub" title="删除">×</button>
    </li>`;
  // 多级嵌套(2026-07-12):每行后递归渲染它的子树,depth 递进缩进
  const _hideDoneSubs = _hideDoneNowM();   // 「隐藏已完成」也约束详情里的子任务(Kayu 2026-07-26)
  const _renderSubTree = (c, depth) => {
    if (depth > 40) return '';   // 深度守卫:normalize 前的瞬时环不至于爆栈白屏
    if (_hideDoneSubs && _subDoneNow(c)) return '';
    let h = _renderSubRow({
      source: 'task', id: c.id, title: c.title, parent: c.parentTaskId || '',
      checklistItem: c.checklistItem === true,
      done: _subDoneNow(c), depth,
    });
    for (const k of _kidsOf(c.id)) h += _renderSubTree(k, depth + 1);
    return h;
  };
  // 普通子任务(checklistItem=false)在上,检查事项在下;同组内未完成在前已完成在后
  const _doneSort = (a, b) => (_subDoneNow(a) ? 1 : 0) - (_subDoneNow(b) ? 1 : 0);
  const normalKids = childTasks.filter(c => c.checklistItem !== true).sort(_doneSort);
  const checklistKids = childTasks.filter(c => c.checklistItem === true).sort(_doneSort);
  const legacyRows = legacySubs
    .filter(s => !(_hideDoneSubs && s.done))
    .map(s => ({
      source: 'legacy', id: s.id, title: s.title, parent: t.id,
      checklistItem: false, done: !!s.done, depth: 0,
    }));
  let subsInner = normalKids.map(c => _renderSubTree(c, 0)).join('')
    + legacyRows.map(_renderSubRow).join('');
  if (checklistKids.length) {
    if (normalKids.length + legacyRows.length) subsInner += `<li class="dp-sub-divider"><span>检查事项</span></li>`;
    subsInner += checklistKids.map(c => _renderSubTree(c, 0)).join('');
  }
  const subsHtml = (childTasks.length + legacySubs.length)
    ? `<ul class="dp-sub-list">${subsInner}</ul>`
    : '<div class="dp-empty">还没有子任务</div>';

  // 标签 chips + 全局 tag 列表(用于 datalist)
  const tags = Array.isArray(t.tags) ? t.tags : [];
  const allTagNames = (() => {
    const reg = ((state.settings && state.settings.tags) || []).map(x => x && x.name).filter(Boolean);
    const seen = new Set(reg);
    const out = reg.slice();
    for (const tk of (state.tasks || [])) for (const tg of (tk.tags || [])) if (!seen.has(tg)) { seen.add(tg); out.push(tg); }
    return out;
  })();
  const tagChipsHtml = tags.map(tg => {
    const c = colorOfTag(tg);
    // bg 15→24%, 不要 border (没了之后 chip 跟 sheet 反差也清楚, 比双层细描更耐看 Kayu 2026-05-28)
    return `<span class="dp-tag-chip" style="background:color-mix(in srgb,${esc(c)} 24%,transparent);color:${esc(c)};">
      <button class="tag-chip-label" data-replace-task-tag="${esc(tg)}" title="替换标签">${esc(tg)}</button>
      <button class="dp-tag-chip-x" data-action="dp-remove-tag" data-tag="${esc(tg)}" title="移除">×</button>
    </span>`;
  }).join('');
  const datalistId = 'dp-all-tags-' + t.id;

  // 图片(任务自身的)
  const images = Array.isArray(t.images) ? t.images : [];
  const imagesHtml = images.map(im => `
    <div class="dp-image-cell" data-img-id="${esc(im.id)}">
      <img class="dp-image" data-cloud-file-id="${esc(im.cloudFileID)}" alt="${esc(im.name || '')}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=">
      <button class="dp-image-del" data-action="dp-task-del-image" data-img-id="${esc(im.id)}" title="删除" aria-label="删除这张图"><span class="ico-x"></span></button>
    </div>
  `).join('');

  const sheet = $('sheet'), body = $('sheet-body');
  // 滴答清单风重排 (Kayu 2026-05-28 第 1 轮):
  // - 顶部: folder pill (左) + 更多 ⋯ (右)
  // - 日期行: 勾选 + 多 schedule pills + "+加"
  // - 大标题 (粗字), 描述 (小灰字)
  // - tags / images / sub-todos 分别 section, 不再挤在 merged-row
  // - 底部图标条: 附件 + 收起
  // 兼容性:保留所有 dp-* 类名以便 bindTaskDetailEvents 不动
  body.dataset.taskId = t.id;   // 给 _flushTaskDetailInputs 认领「当前 DOM 属于哪个任务」
  body.classList.add('td-detail-wrap');   // 让 CSS 藏掉这个抽屉的把手(手势区域不受影响)
  body.innerHTML = `
    <div class="sheet-handle"></div>
    <div class="dp-detail td-detail">

      <!-- 顶部行: ← 退出 (P2) + 文件夹 pill + 更多 (flag 删了, 用户没此功能) -->
      <div class="td-top">
        <button class="td-back" data-action="td-collapse" title="返回小抽屉">
          <span class="ico-chevron-left"></span>
        </button>
        <button class="td-folder dp-project-pill" data-action="dp-pick-project">
          ${projColor ? `<span class="dp-project-dot" style="background:${esc(projColor)}"></span>` : '<span class="ico-folder"></span>'}
          <span>${esc(projLabel)}</span>
          <span class="ico-chevron-down td-folder-chev"></span>
        </button>
        <button class="td-more dp-more-btn" data-action="task-detail-more" title="更多">
          <span class="ico-more"></span>
        </button>
      </div>

      <!-- 日期行: 勾选 + 多 schedule + 加 (+号 + 时间图标 only, 无 bg) -->
      <div class="td-date-row">
        <button class="td-check dp-check ${checked ? 'done' : ''}" data-action="toggle-done" title="${checked ? '标记未完成' : '标记完成'}">${checked ? '✓' : ''}</button>
        <div class="td-scheds">
          ${schedHtml}
          ${schedules.length
            // 已有时间 → 只留一个加号(继续加时间段)
            ? `<button class="td-add-sched-icon is-plus" data-action="dp-add-schedule" title="加一个时间">
                 <span class="ico-plus"></span>
               </button>`
            // 没有时间 → 文字提示,别让用户猜两个小图标什么意思(Kayu 2026-07-26)
            : `<button class="td-add-sched-icon is-empty" data-action="dp-add-schedule" title="加日期与时间">
                 <span class="ico-calendar"></span>
                 <span>日期 & 时间</span>
               </button>`}
        </div>
      </div>

      ${focusedHtml}

      <!-- 大标题 -->
      <textarea rows="1" class="td-title dp-title-input ${checked ? 'done' : ''}" aria-label="任务名称">${esc(t.title || '')}</textarea>

      <!-- 描述 -->
      <textarea class="td-note dp-note-input" rows="2">${esc(t.note || '')}</textarea>

      <!-- tags (无则隐藏) -->
      ${tagChipsHtml ? `<div class="td-tags dp-merged-tags">${tagChipsHtml}</div>` : ''}

      <!-- 图片网格 -->
      ${images.length ? `<div class="td-imgs dp-image-grid">${imagesHtml}</div>` : ''}

      <!-- 子待办 (列表 + 加新入口)
       * enterkeyhint=send 让 iOS 软键盘上显送出键 (不是"下一项"/"换行")
       * + 按钮兜底 — 拼音 IME 第一下 Enter 用来确认输入, 不一定触发 keydown,
         所以提供显式 + 按钮一定能加
       ⚠ 这条注释曾以 */ 结尾(JS 写法)—— HTML 注释没闭合,把整个子待办区+底栏吞成注释文本,
         表现为「详情里子任务 UI 点了没反应」(2026-07-11 #1)。HTML 注释必须 - - > 闭合! -->
      <div class="td-subs">
        ${subsHtml}
        <div class="td-sub-add dp-sub-add">
          <input type="text" class="dp-sub-add-input ${_addAsChecklistItem ? 'as-checklist' : ''}" enterkeyhint="send" autocapitalize="off">
          <button type="button" class="dp-sub-add-plus" data-action="sub-add-submit" title="加">+</button>
          <button type="button" class="dp-sub-add-mode ${_addAsChecklistItem ? 'active' : ''}" data-action="toggle-add-as-checklist" title="${_addAsChecklistItem ? '当前:加检查事项(每次重复重置)— 点击切回普通子任务' : '当前:加普通子任务(持久)— 点击切到加检查事项'}">≡</button>
        </div>
      </div>

      <datalist id="${datalistId}">
        ${allTagNames.filter(x => !tags.includes(x)).map(x => `<option value="${esc(x)}"></option>`).join('')}
      </datalist>
    </div>

    <!-- 底部图标条 (P2 才显示, P1 整条隐藏) -->
    <div class="td-bar">
      <button class="td-bar-btn" data-action="td-bar-tag" title="加标签 (note 里输 #)">
        <span class="ico-tag"></span>
      </button>
      <button class="td-bar-btn" data-action="td-bar-sub" title="加子待办">
        <span class="ico-list"></span>
      </button>
      <label class="td-bar-btn" title="附件 / 上传图片">
        <input type="file" accept="image/*" multiple data-action="dp-task-add-images" hidden>
        <span class="ico-image"></span>
      </label>
      <div class="td-bar-spacer"></div>
      <button class="td-bar-btn" data-action="close-sheet" title="收起">
        <span class="ico-chevron-down"></span>
      </button>
    </div>
  `;
  // 应用模式 class 到 #sheet — 控制 sheet-body max-height / 隐藏 back/bar 等
  sheet.classList.remove('td-p1', 'td-p2');
  sheet.classList.add('td-' + _mode);
  // P1 模式: input 加 readonly + 监听 click → 切到 P2
  // (用 click 不用 focus — readonly input 在 iOS 上 tap 不触发 focus, 用 focus 切不过去会卡死)
  if (_mode === 'p1') {
    body.querySelectorAll('.dp-title-input, .dp-note-input, .dp-sub-add-input').forEach(el => {
      el.setAttribute('readonly', '');
      const fld = el.classList.contains('dp-title-input') ? 'title'
                : el.classList.contains('dp-note-input')  ? 'note'
                : 'sub';
      el.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        _taskDetailRestoreFocus = fld;
        _taskDetailMode = 'p2';
        openTaskDetail(id);
      });
    });
  } else if (_taskDetailRestoreFocus) {
    // P2 模式 + 上一次有要恢复的焦点 → 聚过去
    const target = body.querySelector(
      _taskDetailRestoreFocus === 'title' ? '.dp-title-input' :
      _taskDetailRestoreFocus === 'note'  ? '.dp-note-input'  :
      _taskDetailRestoreFocus === 'sub'   ? '.dp-sub-add-input' : null
    );
    _taskDetailRestoreFocus = null;
    if (target) setTimeout(() => {
      target.focus();
      try {
        if (target.value) target.setSelectionRange(target.value.length, target.value.length);
      } catch (_) {}
    }, 30);
  }
  // 把重建前抢救下来的子任务草稿填回去(见 _flushTaskDetailInputs)
  if (_taskDetailPendingSubText) {
    const _subEl = body.querySelector('.dp-sub-add-input');
    if (_subEl) {
      _subEl.value = _taskDetailPendingSubText;
      _taskDetailPendingSubText = '';
    }
  }
  body.style.transform = '';
  body.style.transition = '';
  _applySheetHeight();      // 套用用户拉过的高度(没拉过则回 CSS 默认档)
  sheet.classList.remove('hidden');
  bindTaskDetailEvents(body, id);
  bindSheetSwipeClose(body);
  // 恢复滚动位置(在 bind 之后,DOM 已就绪)
  if (_wasOpen && _prevScrollTop > 0) {
    const dp = body.querySelector('.dp-detail');
    if (dp) dp.scrollTop = _prevScrollTop;
  }
}
// ===== 详情里的子任务 / 检查事项:长按拖拽调序(2026-08-21)=====
// 桌面早就能拖(HTML5 draggable),手机一直没有 —— 触屏没有 dragstart 事件,得自己做
// 长按 + touchmove。规则跟桌面 _dpSubDrag 对齐:**只在同一父级 + 同类别(子任务 / 检查事项
// 各自排)内调序**,跨组不动,免得两端排出来的顺序不一样。
// 落位时按 DOM 顺序整组重编 order(100/200/300…)而不是取中点 —— 老数据 order 普遍是 0,
// 取中点会算出同一个值、拖了等于没拖。只给 order 真变了的条目 bump updatedAt。
function _subGroupKeyM(li) {
  return (li.dataset.subParent || '') + '|' + (li.dataset.subChecklist || '') + '|' + (li.dataset.subSource || '');
}
function _commitSubOrderM(taskId, list, dragEl) {
  const key = _subGroupKeyM(dragEl);
  const rows = Array.from(list.querySelectorAll('li.dp-sub')).filter(li => _subGroupKeyM(li) === key);
  if (rows.length < 2) return false;
  let changed = false;
  if (dragEl.dataset.subSource === 'legacy') {
    // 老模型:t.subtasks 数组,按 DOM 顺序重排数组本身
    const t = (state.tasks || []).find(x => x.id === taskId);
    if (!t || !Array.isArray(t.subtasks)) return false;
    const ids = rows.map(li => li.dataset.subId);
    const byId = new Map(t.subtasks.map(s => [s.id, s]));
    const reordered = ids.map(i => byId.get(i)).filter(Boolean);
    const rest = t.subtasks.filter(s => !ids.includes(s.id));
    if (reordered.length !== ids.length) return false;
    t.subtasks = reordered.concat(rest);
    t.updatedAt = Date.now();
    changed = true;
  } else {
    rows.forEach((li, i) => {
      const x = (state.tasks || []).find(y => y.id === li.dataset.subId);
      if (!x) return;
      const want = (i + 1) * 100;
      if ((x.order || 0) !== want) { x.order = want; x.updatedAt = Date.now(); changed = true; }
    });
  }
  if (changed) pushState();
  return changed;
}
function bindSubDragSortM(body, taskId) {
  const list = body.querySelector('.dp-sub-list');
  if (!list) return;
  let timer = null, dragEl = null, startX = 0, startY = 0, baseY = 0, moved = false;
  const clear = () => {
    clearTimeout(timer); timer = null;
    if (dragEl) { dragEl.classList.remove('drag-lift'); dragEl.style.transform = ''; }
    dragEl = null;
  };
  list.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const li = e.target.closest && e.target.closest('li.dp-sub');
    if (!li) return;
    if (e.target.closest('.dp-sub-check, .dp-sub-del, input, textarea, select, [contenteditable]')) return; // 文字选择留给系统，行空白处仍可长按排序
    const t = e.touches[0];
    startX = t.clientX; startY = baseY = t.clientY; moved = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      dragEl = li;
      li.classList.add('drag-lift');
      // 长按可能落在可编辑标题上,iOS 会起选区 / 放大镜 —— 拖起来就把焦点和选区清掉
      try { const ae = document.activeElement; if (ae && li.contains(ae) && ae.blur) ae.blur(); } catch (_) {}
      try { const sel = window.getSelection(); if (sel) sel.removeAllRanges(); } catch (_) {}
      try { navigator.vibrate && navigator.vibrate(12); } catch (_) {}
    }, 380);
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (!dragEl) {
      // 长按成立前明显移动 = 用户在滚列表,取消
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > 9) { clearTimeout(timer); timer = null; }
      return;
    }
    if (e.cancelable) e.preventDefault();   // 拖拽中锁页面滚动
    moved = true;
    dragEl.style.transform = `translate3d(0, ${t.clientY - baseY}px, 0) scale(1.02)`;
    const key = _subGroupKeyM(dragEl);
    const sibs = Array.from(list.querySelectorAll('li.dp-sub'))
      .filter(s => s !== dragEl && _subGroupKeyM(s) === key);
    for (const s of sibs) {
      const r = s.getBoundingClientRect();
      const before = !!(dragEl.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_PRECEDING);
      if (before && t.clientY < r.top + r.height / 2) {
        list.insertBefore(dragEl, s); dragEl.style.transform = ''; baseY = t.clientY; break;
      }
      if (!before && t.clientY > r.top + r.height / 2) {
        list.insertBefore(dragEl, s.nextSibling); dragEl.style.transform = ''; baseY = t.clientY; break;
      }
    }
  }, { passive: false });
  const end = () => {
    clearTimeout(timer); timer = null;
    if (!dragEl) return;
    const el = dragEl, didMove = moved;
    if (el) { el.classList.remove('drag-lift'); el.style.transform = ''; }
    dragEl = null;
    if (!didMove) return;
    if (_commitSubOrderM(taskId, list, el)) openTaskDetail(taskId);
  };
  list.addEventListener('touchend', end);
  list.addEventListener('touchcancel', end);
}

function bindTaskDetailEvents(body, id) {
  bindSubDragSortM(body, id);
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  // task-detail-close × 按钮早就在'sheet 设计语言去掉×'的清理里删了, 但这里 binding 还在
  // → querySelector null → .onclick 抛 TypeError 整个详情打不开 (Kayu 2026-05-28 报)
  const closeBtn = body.querySelector('[data-action="task-detail-close"]');
  if (closeBtn) closeBtn.onclick = closeSheet;
  const moreBtn = body.querySelector('[data-action="task-detail-more"]');
  if (moreBtn) moreBtn.onclick = (ev) => { ev.stopPropagation(); openTaskDetailMenu(id, ev.currentTarget); };
  // 第 2 轮新加 ──────────────────────
  // ← 返回 (P2 → P1)
  const backBtn = body.querySelector('[data-action="td-collapse"]');
  if (backBtn) backBtn.onclick = () => { _taskDetailMode = 'p1'; openTaskDetail(id); };
  // (flag 按钮已删除 — 用户没此功能需求)
  // 🏷 工具栏 tag — 切到 P2 (如已 P2 就不切), focus note, 插 # 到末尾
  const barTag = body.querySelector('[data-action="td-bar-tag"]');
  if (barTag) barTag.onclick = () => {
    if (_taskDetailMode === 'p1') { _taskDetailRestoreFocus = 'note'; _taskDetailMode = 'p2'; openTaskDetail(id); return; }
    const noteEl = body.querySelector('.dp-note-input');
    if (!noteEl) return;
    noteEl.focus();
    const v = noteEl.value || '';
    const needSpace = v && !/\s$/.test(v);
    noteEl.value = v + (needSpace ? ' #' : '#');
    try { noteEl.setSelectionRange(noteEl.value.length, noteEl.value.length); } catch (_) {}
  };
  // ≡ 工具栏 sub — 切到 P2, focus sub-add 输入框
  const barSub = body.querySelector('[data-action="td-bar-sub"]');
  if (barSub) barSub.onclick = () => {
    if (_taskDetailMode === 'p1') { _taskDetailRestoreFocus = 'sub'; _taskDetailMode = 'p2'; openTaskDetail(id); return; }
    const subEl = body.querySelector('.dp-sub-add-input');
    if (subEl) { subEl.scrollIntoView({ block: 'center', behavior: 'smooth' }); setTimeout(() => subEl.focus(), 80); }
  };

  // 标题
  const titleEl = body.querySelector('.dp-title-input');
  if (titleEl) {
    const fitTitle = () => { titleEl.style.height = 'auto'; titleEl.style.height = titleEl.scrollHeight + 'px'; };
    fitTitle();
    titleEl.addEventListener('input', fitTitle);
    // 抽屉拉伸或设备旋转时宽度会变，长标题仍应完整展开。
    let titleWidth = titleEl.clientWidth;
    body._taskTitleResizeCleanup?.();
    const resizeTitle = new ResizeObserver(() => {
      if (titleEl.clientWidth !== titleWidth) { titleWidth = titleEl.clientWidth; fitTitle(); }
    });
    resizeTitle.observe(titleEl);
    body._taskTitleResizeCleanup = () => { resizeTitle.disconnect(); body._taskTitleResizeCleanup = null; };
    titleEl.addEventListener('blur', () => {
      const v = titleEl.value.trim();
      if (v && v !== t.title) { t.title = v; pushState(); renderAll(); }
    });
    titleEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); titleEl.blur(); } });
  }

  // 大勾选 — 重复任务切 nextPending occurrence,非重复切全局
  // 同时绑 click 和 touchend,防 iOS Safari 上 sheet swipe 的 passive:false touchmove 偶尔吞掉后续 click
  const checkBtn = body.querySelector('[data-action="toggle-done"]');
  if (checkBtn) {
    let _checkBusy = false;
    const doToggle = (ev) => {
      if (ev) { ev.stopPropagation(); ev.preventDefault(); }
      if (_checkBusy) return;
      _checkBusy = true;
      setTimeout(() => { _checkBusy = false; }, 350);
      const isRecurring = _isRecurringTask(t);
      if (isRecurring) {
        const pendingTs = _nextPendingOccurrence(t);
        const recur = (t.schedules || []).find(s => s && s.repeat && s.repeat !== 'none');
        if (recur && pendingTs != null) {
          toggleOccurrenceDone(t, recur, pendingTs);
          pushState(); openTaskDetail(id); renderAll();
          showToast('已完成本次');
        }
      } else {
        t.done = !t.done;
        t.doneAt = t.done ? Date.now() : null;
        if (t.done) _playCompletionSoundM();
        pushState(); openTaskDetail(id); renderAll();
      }
    };
    checkBtn.addEventListener('click', doToggle);
    checkBtn.addEventListener('touchend', doToggle);
  }

  // 把第一个 schedule 同步回 legacy 字段(start/end/allDay/dueAt)— 老桌面端只看 legacy
  const _syncLegacyFromSchedules = () => {
    if (!t.schedules || !t.schedules.length) {
      t.start = null; t.end = null; t.allDay = false; t.dueAt = null;
    } else {
      const s0 = t.schedules[0];
      t.start = s0.start || null;
      t.end = s0.end || null;
      t.allDay = !!s0.allDay;
      t.dueAt = s0.start || null;
    }
  };

  // 加时间按钮 → 走支持重复的 picker
  const addSchedBtn = body.querySelector('[data-action="dp-add-schedule"]');
  if (addSchedBtn) addSchedBtn.onclick = () => {
    openQuickTimePickerSheet(null, (newSched) => {
      if (!newSched) return;
      if (!Array.isArray(t.schedules)) t.schedules = [];
      t.schedules.push(newSched);
      _syncLegacyFromSchedules();
      pushState(); openTaskDetail(id); renderAll();
    });
  };

  // schedule pill 点击文字/图标区域 → 编辑该 schedule(支持改重复设置)
  body.querySelectorAll('.dp-sched-pill').forEach(pill => {
    const xBtn = pill.querySelector('.dp-sched-x');
    const sid = xBtn?.dataset.schedId;
    const editArea = pill.querySelector('.dp-sched-text');
    if (!editArea) return;
    // 同时让 ico-clock 也能点
    const clickAreas = [editArea, pill.querySelector('.ico-clock')].filter(Boolean);
    clickAreas.forEach(el => {
      el.style.cursor = 'pointer';
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const existing = (sid && sid !== 'legacy')
          ? (t.schedules || []).find(s => s.id === sid)
          : (t.schedules || [])[0] || (t.start ? { start: t.start, end: t.end, allDay: !!t.allDay, repeat: 'none' } : null);
        openQuickTimePickerSheet(existing || null, (newSched) => {
          if (!newSched) return;
          if (!Array.isArray(t.schedules)) t.schedules = [];
          if (sid && sid !== 'legacy') {
            const idx = t.schedules.findIndex(s => s.id === sid);
            if (idx >= 0) t.schedules[idx] = newSched;
            else t.schedules.push(newSched);
          } else {
            // legacy 或第一段:整体覆盖第一段
            if (t.schedules.length) t.schedules[0] = newSched;
            else t.schedules.push(newSched);
          }
          _syncLegacyFromSchedules();
          pushState(); openTaskDetail(id); renderAll();
        });
      });
    });
  });

  // schedule pill ×按钮 → 删除
  body.querySelectorAll('[data-action="dp-remove-schedule"]').forEach(b => {
    const doRemove = (ev) => {
      if (ev) { ev.stopPropagation(); ev.preventDefault(); }
      if (b._schedRemoving) return;      // click + touchend 双绑 → 防重入(别一下删两条)
      b._schedRemoving = true;
      const sid = b.dataset.schedId || '';
      const idx = parseInt(b.dataset.schedIdx, 10);
      if (b.dataset.schedLegacy === '1') {
        // 任务本来就没有 schedules 数组,pill 是从 t.start 合成的 → 清掉 legacy 时间字段
        t.schedules = [];
      } else if (Array.isArray(t.schedules)) {
        // 有 id 按 id 删;没 id(老数据 / 别处写入)按下标删,绝不再回落成「清空全部」
        t.schedules = sid
          ? t.schedules.filter(s => s.id !== sid)
          : t.schedules.filter((s, i) => i !== idx);
      }
      _syncLegacyFromSchedules();
      pushState(); openTaskDetail(id); renderAll();
    };
    // 同时绑 click 和 touchend — sheet 的 passive:false touchmove 在 iOS Safari 上偶尔吞掉后续 click
    // (与 toggle-done 同款兜底,见本文件 checkBtn 的处理)
    b.addEventListener('click', doRemove);
    b.addEventListener('touchend', doRemove);
  });

  // 备注 + #tag 自动解析:blur 时把 note 里的 #xxx 抽取为标签(去重),note 文本保留
  const noteEl = body.querySelector('.dp-note-input');
  if (noteEl) {
    noteEl.addEventListener('blur', () => {
      const v = noteEl.value;
      const noteChanged = v !== (t.note || '');
      // 解析 #xxx(支持中英文 / 数字 / _),停在空白或换行处
      const found = [];
      const re = /#([^\s#,。、,]+)/g;
      let m;
      while ((m = re.exec(v)) !== null) {
        const tg = m[1].trim();
        if (tg) found.push(tg);
      }
      const before = (t.tags || []).slice();
      const tagsChanged = found.length && (() => {
        let changed = false;
        for (const tg of found) {
          if (!before.includes(tg)) {
            t.tags = t.tags || [];
            t.tags.push(tg);
            // 注册到 settings.tags(若不存在)
            if (!Array.isArray(state.settings.tags)) state.settings.tags = [];
            if (!state.settings.tags.find(x => x.name === tg)) {
              const max = state.settings.tags.length ? Math.max(...state.settings.tags.map(x => x.order || 0)) : 0;
              state.settings.tags.push({ name: tg, color: '', order: max + 100 });
            }
            changed = true;
          }
        }
        return changed;
      })();
      if (noteChanged) t.note = v;
      if (noteChanged || tagsChanged) {
        pushState();
        if (tagsChanged) { openTaskDetail(id); renderAll(); }
      }
    });
    // 粘贴图片直接上传
    noteEl.addEventListener('paste', async (ev) => {
      const items = (ev.clipboardData && ev.clipboardData.items) || [];
      const imgItems = [];
      for (const it of items) if (it.type && it.type.startsWith('image/')) imgItems.push(it);
      if (!imgItems.length) return;
      ev.preventDefault();
      showToast(`上传 ${imgItems.length} 张图…`);
      t.images = Array.isArray(t.images) ? t.images : [];
      let okCount = 0;
      for (const it of imgItems) {
        const f = it.getAsFile();
        if (!f) continue;
        try {
          const cloudPath = `psfocus-task-images/${uid}/${t.id}/${Date.now()}-paste.png`;
          const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
          const fileID = res && res.fileID;
          if (fileID) {
            t.images.push({ id: 'img-' + Math.random().toString(36).slice(2, 10), cloudFileID: fileID, name: f.name || 'paste.png', uploadedAt: Date.now() });
            okCount++;
          }
        } catch (err) { console.warn('[paste-upload]', err); }
      }
      if (okCount) {
        t.updatedAt = Date.now();
        pushState();
        showToast(`已粘贴 ${okCount} 张`);
        openTaskDetail(id);
      } else {
        showToast('粘贴失败');
      }
    });
  }

  // 标签 chip × 删除(只此一个入口,合并 UI 后不再有 input 加标签 — 改在 note 里输 #xxx)
  body.querySelectorAll('[data-replace-task-tag]').forEach(b => b.onclick = e => {
    e.stopPropagation(); _flushTaskDetailInputs();
    _showTagReplacement(b, b.dataset.replaceTaskTag, next => {
      const task = state.tasks.find(x => x.id === id);
      if (!task) return;
      task.tags = [...new Set((task.tags || []).map(tg => tg === b.dataset.replaceTaskTag ? next : tg))];
      task.updatedAt = Date.now(); pushState(); openTaskDetail(id); renderAll();
    });
  });
  body.querySelectorAll('[data-action="dp-remove-tag"]').forEach(b => b.onclick = (ev) => {
    ev.stopPropagation();
    const tg = b.dataset.tag;
    t.tags = (t.tags || []).filter(x => x !== tg);
    pushState(); openTaskDetail(id); renderAll();
  });

  // 子任务行 binding — 抽成函数, 新加 sub 后 surgically append 时复用
  function _bindOneSubRow(row) {
    const sid = row.dataset.subId;
    const source = row.dataset.subSource;
    const toggleBtn = row.querySelector('[data-action="toggle-sub"]');
    if (toggleBtn) toggleBtn.onclick = () => {
      if (source === 'task') {
        const child = state.tasks.find(x => x.id === sid);
        if (!child) { pushState(); openTaskDetail(id); return; }
        // 检查事项 per-occurrence 判定看【直接父级】(多级嵌套后不一定是本详情的任务)
        const par = child.parentTaskId === t.id ? t : state.tasks.find(x => x.id === child.parentTaskId);
        if (child.checklistItem === true && par && _isRecurringTaskM(par)) {
          const occ = _currentOccurrenceForTaskM(par);
          if (occ != null) {
            _toggleSubtaskForM(child, par, occ);
            pushState(); openTaskDetail(id); return;
          }
        }
        child.done = !child.done; child.doneAt = child.done ? Date.now() : null; child.updatedAt = Date.now();
        if (child.done) _playCompletionSoundM();
      } else {
        const s = (t.subtasks || []).find(x => x.id === sid);
        if (s) { s.done = !s.done; s.doneAt = s.done ? Date.now() : null; if (s.done) _playCompletionSoundM(); }
      }
      pushState(); openTaskDetail(id);
    };
    const delBtn = row.querySelector('[data-action="del-sub"]');
    if (delBtn) delBtn.onclick = () => {
      if (source === 'task') {
        const _del = _taskSubtreeIdsM(sid);
        state.tasks = state.tasks.filter(x => !_del.has(x.id));
      } else {
        t.subtasks = (t.subtasks || []).filter(x => x.id !== sid);
      }
      pushState(); openTaskDetail(id); renderAll();
    };
    const titleEl = row.querySelector('[data-action="edit-sub-title"]');
    if (titleEl) {
      titleEl.onblur = () => {
        const v = (titleEl.textContent || '').trim();
        if (source === 'task') {
          const child = state.tasks.find(x => x.id === sid);
          if (child && v && child.title !== v) { child.title = v; child.updatedAt = Date.now(); pushState(); }
        } else {
          const s = (t.subtasks || []).find(x => x.id === sid);
          if (s && v && s.title !== v) { s.title = v; pushState(); }
        }
      };
      titleEl.onkeydown = (e) => {
        if (e.key === 'Enter') { e.preventDefault(); titleEl.blur(); }
      };
    }
  }
  body.querySelectorAll('[data-sub-id]').forEach(_bindOneSubRow);
  const addSubInput = body.querySelector('.dp-sub-add-input');
  // 提交一条子待办 — Enter 键 / + 按钮 共用
  function _submitNewSub() {
    if (!addSubInput) return;
    const v = (addSubInput.value || '').trim();
    if (!v) return;
    const maxOrder = state.tasks
      .filter(x => x.parentTaskId === t.id)
      .reduce((m, x) => Math.max(m, x.order || 0), 0);
    const newSub = {
      id: genId('t'),
      title: v,
      done: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      projectId: t.projectId || null,
      parentTaskId: t.id,
      parentEventId: null,
      schedules: [],
      tags: [],
      completedOccurrences: [],
      order: maxOrder + 100,
      kanbanColumn: null,
    };
    if (_addAsChecklistItem) newSub.checklistItem = true;
    state.tasks.push(newSub);
    pushState();
    // 局部刷新:append <li> 到 sub list — 不重渲整 sheet, 输入框焦点保住,
    // 连续 Enter (或连续点 +) 输下一条
    let subList = body.querySelector('.dp-sub-list');
    if (!subList) {
      const empty = body.querySelector('.td-subs .dp-empty');
      if (empty) {
        const ul = document.createElement('ul');
        ul.className = 'dp-sub-list';
        empty.replaceWith(ul);
        subList = ul;
      } else {
        _taskDetailRestoreFocus = 'sub';
        openTaskDetail(id);
        renderAll();
        return;
      }
    }
    const newLiHtml = `<li class="dp-sub" data-sub-id="${esc(newSub.id)}" data-sub-source="task"${newSub.checklistItem ? ' data-sub-checklist="1"' : ''}>
      <button class="dp-sub-check" data-action="toggle-sub"></button>
      ${newSub.checklistItem ? '<span class="dp-sub-checklist-mark" title="检查事项 — 每次重复都会重置">≡</span>' : ''}
      <span class="dp-sub-title" contenteditable="true" spellcheck="false" data-action="edit-sub-title">${esc(newSub.title)}</span>
      <button class="dp-sub-del" data-action="del-sub" title="删除">×</button>
    </li>`;
    subList.insertAdjacentHTML('beforeend', newLiHtml);
    const newLi = subList.lastElementChild;
    if (newLi) _bindOneSubRow(newLi);
    addSubInput.value = '';
    addSubInput.focus();
    renderAll();
  }
  if (addSubInput) addSubInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    // IME 组词中的 Enter (拼音确认) 不算 — keyCode 229 是 IME composition 标志
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    _submitNewSub();
  });
  // + 按钮 — IME 行为不稳时的兜底入口, 一定能加
  const subAddBtn = body.querySelector('[data-action="sub-add-submit"]');
  if (subAddBtn) subAddBtn.onclick = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    _submitNewSub();
  };
  // ≡ 切换:加普通子任务 vs 加检查事项 (持久, 跟桌面共用 _addAsChecklistItem)
  const subModeBtn = body.querySelector('.dp-sub-add-mode');
  if (subModeBtn) subModeBtn.onclick = (ev) => {
    ev.preventDefault();
    _addAsChecklistItem = !_addAsChecklistItem;
    _saveAddAsChecklist();
    openTaskDetail(id);
  };

  // 项目 pill — 切换所属清单/项目
  const projPillBtn = body.querySelector('[data-action="dp-pick-project"]');
  if (projPillBtn) projPillBtn.onclick = (ev) => {
    ev.stopPropagation();
    openProjectPicker(t.projectId, ev.currentTarget, (newPid) => {
      t.projectId = newPid;
      t.updatedAt = Date.now();
      pushState();
      openTaskDetail(id);
      renderAll();
    });
  };

  // 图片:上传 + 删除
  const fileInput = body.querySelector('[data-action="dp-task-add-images"]');
  if (fileInput) fileInput.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    showToast(`上传 ${files.length} 张图…`);
    t.images = Array.isArray(t.images) ? t.images : [];
    let okCount = 0;
    for (const f of files) {
      try {
        const cloudPath = `psfocus-task-images/${uid}/${t.id}/${Date.now()}-${f.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
        const fileID = res && res.fileID;
        if (fileID) {
          t.images.push({ id: 'img-' + Math.random().toString(36).slice(2, 10), cloudFileID: fileID, name: f.name, uploadedAt: Date.now() });
          okCount++;
        }
      } catch (err) {
        console.warn('[upload]', err);
      }
    }
    fileInput.value = '';
    if (okCount) {
      t.updatedAt = Date.now();
      pushState();
      showToast(`已上传 ${okCount} 张`);
      openTaskDetail(id); // 刷新图片网格
    } else {
      showToast('上传失败');
    }
  });
  body.querySelectorAll('[data-action="dp-task-del-image"]').forEach(b => b.onclick = (ev) => {
    ev.stopPropagation();
    _mDeleteTaskImage(id, b.dataset.imgId);
  });

  // 异步加载所有云图(图片 + 时间轴 placeholder 等任何 data-cloud-file-id)
  bindCloudTimelineImages(body);
}

// ----- 时间编辑器 -----
function openTimeEditor(id) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  const dateVal = tsToDateInput(t.dueAt || t.start);
  const timeVal = tsToTimeInput(t.dueAt || t.start);
  const allDay = !!t.allDay;
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 8px;">设置时间</div>
      <div class="form-row"><label>日期</label><input type="date" id="time-date" value="${esc(dateVal)}"></div>
      <div class="form-row"><label>时间</label><input type="time" id="time-time" value="${esc(timeVal)}" ${allDay?'disabled':''}></div>
      <div class="form-row"><label>全天</label><label class="form-toggle"><input type="checkbox" id="time-allday" ${allDay?'checked':''}><span></span></label></div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button data-action="clear" class="danger">清除</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const dEl = body.querySelector('#time-date');
    const tEl = body.querySelector('#time-time');
    const aEl = body.querySelector('#time-allday');
    aEl.onchange = () => { tEl.disabled = aEl.checked; };
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="clear"]').onclick = () => {
      t.dueAt = null; t.start = null; t.end = null; t.allDay = false;
      pushState(); closeSheet(); openTaskDetail(id);
    };
    body.querySelector('[data-action="save"]').onclick = () => {
      const ts = combineDateAndTime(dEl.value, aEl.checked ? '' : tEl.value);
      if (!ts) return;
      t.dueAt = ts;
      t.start = ts;
      t.allDay = aEl.checked;
      pushState(); closeSheet(); openTaskDetail(id);
    };
  });
}

// ----- 标签编辑器 -----
function openTagEditor(id) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  const allTags = uniq([
    ...(state.tags || []).map(x => typeof x === 'string' ? x : x?.name).filter(Boolean),
    ...state.tasks.flatMap(x => Array.isArray(x.tags) ? x.tags : []),
  ]).filter(Boolean);
  const cur = new Set(t.tags || []);
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 8px;">选择标签</div>
      <input id="tag-new-input" placeholder="输入新标签按回车添加" style="margin-bottom:10px;">
      <div class="tag-list">
        ${allTags.length ? allTags.map(tg => `
          <label class="tag-row">
            <input type="checkbox" data-tag="${esc(tg)}" ${cur.has(tg)?'checked':''}>
            <span>${esc(tg)}</span>
          </label>
        `).join('') : '<div class="empty" style="padding:20px;">还没有标签,在上面输入框新建</div>'}
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const newInput = body.querySelector('#tag-new-input');
    const list = body.querySelector('.tag-list');
    newInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const v = newInput.value.trim();
        if (!v || allTags.includes(v)) return;
        allTags.push(v); cur.add(v);
        list.insertAdjacentHTML('afterbegin', `<label class="tag-row"><input type="checkbox" data-tag="${esc(v)}" checked><span>${esc(v)}</span></label>`);
        newInput.value = '';
      }
    });
    list.addEventListener('change', (e) => {
      const cb = e.target;
      if (!(cb instanceof HTMLInputElement)) return;
      const tag = cb.dataset.tag;
      if (cb.checked) cur.add(tag); else cur.delete(tag);
    });
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      t.tags = Array.from(cur);
      // 把新标签登记到 state.tags
      const known = new Set((state.tags || []).map(x => typeof x === 'string' ? x : x?.name));
      t.tags.forEach(tg => { if (!known.has(tg)) state.tags.push(tg); });
      pushState(); closeSheet(); openTaskDetail(id);
    };
  });
}

// ----- 通用 sheet 显示 -----
// 第二参数可以是 function (老接口, onMount) 或 object ({ onMount, noSwipeClose, noMaskClose })
// - noSwipeClose: 不绑顶部下拉关闭手势 (iPad picker 弹起时手指容易碰)
// - noMaskClose: 点 mask 不关 sheet (iOS native picker 关闭瞬间合成 click 容易落在 mask 上误关)
let _sheetOnClose = null;
function showSheet(html, onMountOrOpts) {
  if(_sheetOnClose){const close=_sheetOnClose;_sheetOnClose=null;close();}
  const sheet = $('sheet'), body = $('sheet-body');
  body._taskTitleResizeCleanup?.();
  body.classList.remove('td-detail-wrap');   // 别把任务详情的「藏把手」样式带给别的抽屉
  body.innerHTML = html;
  body.style.transform = '';
  body.style.transition = '';
  sheet.classList.remove('hidden');
  let onMount = null, noSwipeClose = false, noMaskClose = false;
  if (typeof onMountOrOpts === 'function') {
    onMount = onMountOrOpts;
  } else if (onMountOrOpts && typeof onMountOrOpts === 'object') {
    onMount = onMountOrOpts.onMount;
    _sheetOnClose = onMountOrOpts.onClose || null;
    noSwipeClose = !!onMountOrOpts.noSwipeClose;
    noMaskClose = !!onMountOrOpts.noMaskClose;
  }
  // 标记到 DOM 上, 全局 close-sheet handler 会检查 (line ~14393)
  sheet.dataset.noMaskClose = noMaskClose ? '1' : '';
  if (onMount) onMount(body);
  if (!noSwipeClose) bindSheetSwipeClose(body);
}
// 日历拖选留屏占位块(2026-07-25 #2)— sheet 关闭时统一移除
function _calRemoveDragPlaceholderM() {
  const el = document.getElementById('cal-drag-placeholder-m');
  if (el) el.remove();
}
function closeSheet() {
  if(_sheetOnClose){const close=_sheetOnClose;_sheetOnClose=null;close();}
  _calRemoveDragPlaceholderM();
  const body = $('sheet-body');
  body._taskTitleResizeCleanup?.();
  body.style.transform = '';
  body.style.transition = '';
  // 清掉拉高留下的内联高度 —— 否则会串到下一个打开的 sheet(通用 sheet 各有自己的高度预期)
  body.style.height = '';
  body.style.maxHeight = '';
  delete body.dataset.taskId;
  $('sheet').classList.add('hidden');
  body.innerHTML = '';
  // 清掉 sheet 上下文标记(day-edit / 模块详情)
  if (typeof summaryState !== 'undefined') {
    summaryState._dayEditOpen = null;
    summaryState._modDetailOpen = null;
  }
}
// ===== 抽屉可拉高(2026-07-18)=====
// 存「占视口高度的比例」而不是 px —— 换设备 / 转屏 / 键盘弹出改变视口时仍然合理。
// 本机 UI 偏好,走 localStorage 不进云同步(与 psfocus_* 其它 UI 态一致)。
let _sheetHeightRatio = (() => {
  try {
    const v = parseFloat(localStorage.getItem('psfocus_sheetHeightRatio'));
    return (v >= 0.3 && v <= 0.96) ? v : 0;   // 0 = 没自定义过,用 CSS 默认档
  } catch (_) { return 0; }
})();
let _sheetHeightPx = 0;
function _vh() { return (window.visualViewport && window.visualViewport.height) || window.innerHeight || 800; }
function _sheetMinPx() { return Math.round(_vh() * 0.3); }
function _sheetMaxPx() { return Math.round(_vh() * 0.96); }
function _setSheetHeightPx(body, px) {
  if (!body) return;
  // height 和 max-height 一起写:CSS 里 P1/P2 各有 max-height 档位,只写 height 会被它压回去
  body.style.height = px + 'px';
  body.style.maxHeight = px + 'px';
}
function _saveSheetHeight() {
  try {
    _sheetHeightRatio = Math.min(0.96, Math.max(0.3, _sheetHeightPx / _vh()));
    localStorage.setItem('psfocus_sheetHeightRatio', _sheetHeightRatio.toFixed(3));
  } catch (_) {}
}
// 打开抽屉时套用记住的高度;没自定义过就清掉内联样式回到 CSS 默认档(P1 60svh / P2 95svh)
function _applySheetHeight() {
  const body = $('sheet-body');
  if (!body) return;
  if (_sheetHeightRatio) {
    const px = Math.min(_sheetMaxPx(), Math.max(_sheetMinPx(), Math.round(_vh() * _sheetHeightRatio)));
    _sheetHeightPx = px;
    _setSheetHeightPx(body, px);
  } else {
    body.style.height = '';
    body.style.maxHeight = '';
  }
}
// 抽屉手势 — 顶部 60px 区域内触摸:【下拉】关闭(原有),【上拉】增高(2026-07-18 新增)
// 触摸点落在输入控件 / 按钮上时跳过(避免影响打字 / 点击)
// 方向在首次有效位移时锁定,拖动过程中不再翻转,避免手抖来回切模式。
function bindSheetSwipeClose(body) {
  body._sheetSwipeCleanup?.();
  let startY = 0, dy = 0, dragging = false;
  let startH = 0, mode = null;           // mode: null 未定 | 'close' 下拉关 | 'grow' 上拉增高
  const HIT_AREA_PX = 60; // 顶部 60px 内任何空白区域可下拉
  const DIR_LOCK_PX = 6;  // 位移超过这个值才锁定方向
  function isInteractive(target) {
    if (!(target instanceof Element)) return false;
    return !!target.closest('input, textarea, select, button, [contenteditable="true"]');
  }
  function onStart(e) {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const r = body.getBoundingClientRect();
    if (t.clientY - r.top > HIT_AREA_PX) return;
    if (isInteractive(t.target)) return;
    startY = t.clientY;
    dy = 0;
    mode = null;
    startH = r.height;
    dragging = true;
    body.style.transition = 'none';
  }
  function onMove(e) {
    if (!dragging) return;
    const raw = e.touches[0].clientY - startY;
    if (!mode) {
      if (Math.abs(raw) < DIR_LOCK_PX) return;
      mode = raw > 0 ? 'close' : 'grow';
    }
    if (mode === 'grow') {
      // 上拉增高:直接改高度跟手(不能用 transform,那样只是把抽屉整体往上挪、露出下方空隙)
      const h = Math.min(_sheetMaxPx(), Math.max(_sheetMinPx(), startH - raw));
      _setSheetHeightPx(body, h);
      if (e.cancelable) e.preventDefault();
      return;
    }
    dy = Math.max(0, raw);
    body.style.transform = `translateY(${dy}px)`;
    if (dy > 5 && e.cancelable) e.preventDefault();
  }
  function onEnd() {
    if (!dragging) return;
    dragging = false;
    if (mode === 'grow') {
      _sheetHeightPx = body.getBoundingClientRect().height;
      // 只有任务详情抽屉记住高度 —— 其它 sheet(创建任务/时间选择等)各有自己的内容高度预期,
      // 让它们把比例写进去会串味;那些 sheet 上拉高只在本次有效,关掉即还原。
      if (body.dataset.taskId) _saveSheetHeight();
      body.style.transition = '';
      mode = null;
      return;
    }
    body.style.transition = 'transform .22s ease';
    const threshold = Math.max(80, body.offsetHeight * 0.25);
    if (dy > threshold) {
      body.style.transform = `translateY(${body.offsetHeight}px)`;
      setTimeout(() => closeSheet(), 220);
    } else {
      body.style.transform = '';
    }
    mode = null;
  }
  body.addEventListener('touchstart', onStart, { passive: true });
  body.addEventListener('touchmove',  onMove,  { passive: false });
  body.addEventListener('touchend',   onEnd,   { passive: true });
  body.addEventListener('touchcancel',onEnd,   { passive: true });
  body._sheetSwipeCleanup=()=>{body.removeEventListener('touchstart',onStart);body.removeEventListener('touchmove',onMove);body.removeEventListener('touchend',onEnd);body.removeEventListener('touchcancel',onEnd);};
}

// ----- 详情更多菜单 -----
// 任务 → 事件 转换 — 复用 schedules/color/tags/note 等; 丢 done/completedOccurrences/subtasks 重挂为 parentEventId
// (与桌面 _convertTaskEventKind 同语义, 只是命名加 Mobile 前缀避免冲突)
function _mobileConvertTaskToEvent(task) {
  if (!task) return null;
  const newId = genId('e');
  const now = Date.now();
  if (!Array.isArray(state.events)) state.events = [];
  const newEv = {
    id: newId,
    title: task.title || '',
    schedules: Array.isArray(task.schedules) ? task.schedules.slice() : [],
    color: task.color || '',
    tags: Array.isArray(task.tags) ? task.tags.slice() : [],
    icon: task.icon || '',
    note: task.note || '',
    images: Array.isArray(task.images) ? task.images.slice() : [],
    projectId: task.projectId || null,
    createdAt: task.createdAt || now,
    updatedAt: now,
  };
  // legacy 镜像 — 从 schedules[0] 复制 start/end/allDay (mobile 没 _syncLegacyFromSchedules)
  const s0 = (newEv.schedules || [])[0];
  if (s0) {
    newEv.start = s0.start;
    newEv.end = (s0.kind === 'range') ? s0.end : null;
    newEv.allDay = !!s0.allDay;
  }
  state.events.push(newEv);
  // 子任务 (parentTaskId === task.id) 改成 parentEventId
  for (const sub of (state.tasks || [])) {
    if (sub.parentTaskId === task.id) {
      delete sub.parentTaskId;
      sub.parentEventId = newId;
    }
  }
  state.tasks = (state.tasks || []).filter(x => x.id !== task.id);
  return newEv;
}

function openTaskDetailMenu(id, anchor) {
  const t = state.tasks.find(x => x.id === id);
  if (!t) return;
  const items = [
    { label: '保存为模板', icon: 'ico-template', action: () => { closePopover(); openSaveTaskAsTemplateSheet(id); } },
    { label: '转换为事件', icon: 'ico-calendar', action: () => {
      closePopover(); closeSheet();
      const ev = _mobileConvertTaskToEvent(t);
      if (ev) { pushState(); showToast('已转换为事件'); renderAll(); }
    }},
  ];
  // 重复任务专属: 一键把过往所有未完成 occurrence 跳过 (已完成的保留)
  const hasRecurring = Array.isArray(t.schedules) && t.schedules.some(s => s && s.repeat && s.repeat !== 'none');
  if (hasRecurring) {
    items.push({ label: '删除所有此前未完成', icon: 'ico-x', action: () => {
      const now = Date.now();
      const completed = new Set(Array.isArray(t.completedOccurrences) ? t.completedOccurrences : []);
      let skippedCount = 0;
      for (const s of t.schedules) {
        if (!s || !s.repeat || s.repeat === 'none') continue;
        if (!Array.isArray(s.skippedOccurrences)) s.skippedOccurrences = [];
        const already = new Set(s.skippedOccurrences);
        // 用循环展开 — 从 s.start 起按 repeat 走, 到 now-1 截止
        let occ = new Date(s.start);
        if (s.repeat === 'workday' && (occ.getDay() === 0 || occ.getDay() === 6)) {
          do { occ.setDate(occ.getDate() + 1); } while (occ.getDay() === 0 || occ.getDay() === 6);
        }
        let safety = 5000;
        while (safety-- > 0) {
          const ts = occ.getTime();
          if (ts >= now) break;
          if (typeof s.endDate === 'number' && ts > s.endDate) break;
          if (!completed.has(ts) && !already.has(ts)) {
            s.skippedOccurrences.push(ts);
            already.add(ts);
            skippedCount++;
          }
          const next = new Date(occ);
          if (s.repeat === 'daily')   next.setDate(next.getDate() + 1);
          else if (s.repeat === 'weekly')  next.setDate(next.getDate() + 7);
          else if (s.repeat === 'monthly') next.setMonth(next.getMonth() + 1);
          else if (s.repeat === 'workday') {
            do { next.setDate(next.getDate() + 1); } while (next.getDay() === 0 || next.getDay() === 6);
          } else break;
          occ = next;
        }
        s.skippedOccurrences.sort((a, b) => a - b);
      }
      t.updatedAt = Date.now();
      pushState();
      closePopover();
      showToast(skippedCount > 0 ? `已隐藏 ${skippedCount} 个过往未完成出现` : '没有过往未完成的出现');
      renderAll();
    }});
  }
  items.push({ divider: true });
  items.push({ label: '删除任务', icon: 'ico-trash', danger: true, action: () => {
    // 级联删整棵子树,否则留下永远隐身还一直同步的孤儿(多级嵌套后必须递归)
    const _del = _taskSubtreeIdsM(id);
    state.tasks = state.tasks.filter(x => !_del.has(x.id));
    pushState(); closePopover(); closeSheet(); renderAll();
  }});
  showPopover(items, { anchor });
}

// ===== 模板系统 =====
function buildTaskTemplatePayload(task) {
  return {
    title: task.title || '',
    duration: (task.start && task.end) ? (task.end - task.start) : null,
    allDay: !!task.allDay,
    color: task.color || '',
    tags: Array.isArray(task.tags) ? [...task.tags] : [],
    subtasks: (Array.isArray(task.subtasks) ? task.subtasks : [])
      .map(s => ({ title: s.title || '' })),
  };
}
// 模板套用的时间推导(task / event 共用):
//   opts.startTs(明确传)→ 直接用(从时间轴拖出来时,只接管起点;时长仍走模板)
//   日历选中日 = 今天 → 当前时刻 + 5min snap;≠ 今天 → 那天 09:00;未传 dayMs → 当前时刻
//   end 始终用模板 duration(Kayu 要求模板保留模板时长)
function _tmplDeriveStartEnd(p, dayMs, opts) {
  opts = opts || {};
  const hasExplicitStart = Number.isFinite(opts.startTs);
  let start;
  if (hasExplicitStart) {
    start = opts.startTs;
  } else if (Number.isFinite(dayMs)) {
    const today0 = startOfDay(new Date()).getTime();
    const day0 = startOfDay(new Date(dayMs)).getTime();
    if (day0 === today0) {
      const now = new Date();
      now.setSeconds(0, 0);
      const SNAP = 5;
      const min = now.getMinutes();
      now.setMinutes(Math.ceil(min / SNAP) * SNAP);
      start = now.getTime();
    } else {
      start = combineDateAndTime(tsToDateInput(dayMs), '09:00');
    }
  } else {
    const now = new Date(); now.setSeconds(0, 0);
    const min = now.getMinutes();
    now.setMinutes(Math.ceil(min / 5) * 5);
    start = now.getTime();
  }
  const dur = (Number.isFinite(p.duration) && p.duration > 0) ? p.duration : 30 * 60000;
  return { start, end: start + dur };
}

function applyTaskTemplate(tmpl, dayMs, projectId, opts) {
  const p = tmpl.payload || {};
  opts = opts || {};
  const { start, end } = _tmplDeriveStartEnd(p, dayMs, opts);
  const sibs = state.tasks.filter(t => t.projectId === (projectId || null) && !t.parentTaskId && !t.parentEventId);
  const newOrder = sibs.length ? Math.max(...sibs.map(s => s.order || 0)) + 100 : 100;
  // 新 task 字段对齐桌面 sanitize 期望(防被严格过滤过滤掉)
  const newTask = {
    id: genId('t'),
    title: p.title || '新任务',
    done: false,
    doneAt: null,
    createdAt: Date.now(), updatedAt: Date.now(),
    projectId: projectId || null,
    parentTaskId: null,
    parentEventId: null,
    dueAt: start,
    start,
    end: p.allDay ? null : end,
    allDay: !!p.allDay,
    color: p.color || '',
    tags: Array.isArray(p.tags) ? [...p.tags] : [],
    subtasks: [],   // 子待办不再内嵌 —— 桌面/小部件只渲染 parentTaskId 子任务,内嵌数组在桌面永久不可见(2026-07-11 审计)
    schedules: [{
      id: 'sl-' + Math.random().toString(36).slice(2, 10),
      kind: p.allDay ? 'date' : 'range',
      start,
      end: p.allDay ? undefined : end,
      allDay: !!p.allDay,
      repeat: 'none',
      reminderOffset: null,
    }],
    images: [],
    completedOccurrences: [],
    kanbanColumn: null,
    order: newOrder,
  };
  state.tasks.push(newTask);
  // 模板子待办 → 独立子任务(parentTaskId 挂接),与桌面 _applyTaskTemplate 同模型,三端都可见
  (Array.isArray(p.subtasks) ? p.subtasks : []).forEach((s, i) => {
    state.tasks.push({
      id: genId('t'),
      title: (s && s.title) || '',
      done: false, doneAt: null,
      createdAt: Date.now(), updatedAt: Date.now(),
      projectId: projectId || null,
      parentTaskId: newTask.id,
      parentEventId: null,
      dueAt: null, start: null, end: null, allDay: false,
      tags: [], subtasks: [], images: [], completedOccurrences: [],
      kanbanColumn: null, order: (i + 1) * 100,
      schedules: [],
    });
  });
  return newTask;
}

// 事件模板 → 建事件(与桌面 _applyEventTemplate 对齐)。
// 以前手机把 kind==='event' 的模板也建成任务:同一模板两端产出不同实体,
// 手机套的「事件」永远进不了任何事件分区(2026-07-11 审计 confirmed)。
function applyEventTemplate(tmpl, dayMs, opts) {
  const p = tmpl.payload || {};
  const { start, end } = _tmplDeriveStartEnd(p, dayMs, opts);
  if (!Array.isArray(state.events)) state.events = [];
  const newEv = {
    id: genId('e'),
    title: p.title || '新事件',
    projectId: null,
    schedules: [{
      id: 'sl-' + Math.random().toString(36).slice(2, 10),
      kind: p.allDay ? 'date' : 'range',
      start,
      end: p.allDay ? undefined : end,
      allDay: !!p.allDay,
      repeat: 'none',
      reminderOffset: null,
    }],
    color: p.color || '',
    tags: Array.isArray(p.tags) ? [...p.tags] : [],
    icon: p.icon || '',
    note: '',
    images: [],
    createdAt: Date.now(), updatedAt: Date.now(),
    start,
    end: p.allDay ? null : end,
    allDay: !!p.allDay,
  };
  state.events.push(newEv);
  // 事件检查事项 → parentEventId 子任务(桌面同模型)
  (Array.isArray(p.subtasks) ? p.subtasks : []).forEach((s, i) => {
    state.tasks.push({
      id: genId('t'),
      title: (s && s.title) || '',
      done: false, doneAt: null,
      createdAt: Date.now(), updatedAt: Date.now(),
      projectId: null,
      parentTaskId: null,
      parentEventId: newEv.id,
      dueAt: null, start: null, end: null, allDay: false,
      tags: [], subtasks: [], images: [], completedOccurrences: [],
      kanbanColumn: null, order: (i + 1) * 100,
      schedules: [],
    });
  });
  return newEv;
}

// 多任务模板 —— 桌面端「日历框选多个任务块 → 储存为任务模板」产出的 kind='tasks'。
// 结构与桌面 _applyMultiTaskTemplate 同模型:锚点 = 派生出的起点,payload.tasks[].startOffset 相对锚点。
// 以前手机只认 task / event 两种 kind,桌面存的任务组在手机上永远列不出来(2026-10-28 修)。
function applyMultiTaskTemplate(tmpl, dayMs, projectId, opts) {
  const p = (tmpl && tmpl.payload) || {};
  const rows = Array.isArray(p.tasks) ? p.tasks : [];
  if (!rows.length) return [];
  const anchor = _tmplDeriveStartEnd({ duration: 0 }, dayMs, opts || {}).start;
  const created = [];
  const sibs = state.tasks.filter(t => t.projectId === (projectId || null) && !t.parentTaskId && !t.parentEventId);
  let order = sibs.length ? Math.max(...sibs.map(s => s.order || 0)) : 0;
  for (const row of rows) {
    const start  = anchor + (Number(row.startOffset) || 0);
    const dur    = Number(row.duration);
    const end    = (Number.isFinite(dur) && dur > 0) ? start + dur : start + 30 * 60000;
    const allDay = !!row.allDay;
    // 模板里记的项目仍存在就沿用,否则落到当前清单的项目
    const pj = (row.projectId && (state.projects || []).some(pp => pp.id === row.projectId))
      ? row.projectId : (projectId || null);
    order += 100;
    const t = {
      id: genId('t'),
      title: row.title || '新任务',
      done: false, doneAt: null,
      createdAt: Date.now(), updatedAt: Date.now(),
      projectId: pj,
      parentTaskId: null, parentEventId: null,
      dueAt: start,
      start,
      end: allDay ? null : end,
      allDay,
      color: row.color || '',
      tags: Array.isArray(row.tags) ? [...row.tags] : [],
      subtasks: [], images: [], completedOccurrences: [],
      kanbanColumn: null,
      order,
      schedules: [{
        id: 'sl-' + Math.random().toString(36).slice(2, 10),
        kind: allDay ? 'date' : 'range',
        start,
        end: allDay ? undefined : end,
        allDay,
        repeat: 'none',
        reminderOffset: null,
      }],
    };
    state.tasks.push(t);
    created.push(t);
  }
  return created;
}

function openSaveTaskAsTemplateSheet(taskId) {
  const t = state.tasks.find(x => x.id === taskId);
  if (!t) return;
  const defaultName = t.title || '未命名模板';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 6px;">保存为模板</div>
      <div class="form-row"><label>模板名</label><input type="text" id="tmpl-name" value="${esc(defaultName)}" maxlength="60"></div>
      <div class="settings-hint" style="padding:8px 0 0;">将保存:标题、时长、颜色、标签、${(t.subtasks||[]).length} 个子任务</div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const inp = body.querySelector('#tmpl-name');
    setTimeout(() => inp.focus(), 50);
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const name = inp.value.trim() || defaultName;
      state.templates = state.templates || [];
      state.templates.push({
        id: 'tmpl-' + genId('x').slice(2, 10),
        kind: 'task',
        name,
        payload: buildTaskTemplatePayload(t),
        createdAt: Date.now(),
      });
      pushState();
      closeSheet();
      showToast('模板已保存');
    };
  });
}

// 手机端「从模板创建」是否可用 — task / event / tasks(桌面任务组) 都算
function hasUsableTemplatesM() {
  return (state.templates || []).some(t => t && (t.kind === 'task' || t.kind === 'event' || t.kind === 'tasks'));
}

function openCreateFromTemplatePicker(opts) {
  // task / event / tasks(桌面存的"任务组") 三种都能用 —— 对齐桌面 cal-from-template 的口径
  opts = opts || {};
  const all = (state.templates || []).filter(t => t && (t.kind === 'task' || t.kind === 'event' || t.kind === 'tasks'));
  if (!all.length) {
    showToast('还没有可用模板,在桌面端创建模板后会同步过来');
    closePopover();
    return;
  }
  const tasks  = all.filter(t => t.kind === 'task');
  const groups = all.filter(t => t.kind === 'tasks');
  const events = all.filter(t => t.kind === 'event');
  const items = [];
  const apply = (tmpl) => {
    closePopover();
    const cl = getCurrentList();
    const projectId = (opts.projectId !== undefined && opts.projectId !== null)
      ? opts.projectId
      : (cl.kind === 'project' ? cl.project?.id : null);
    const day = Number.isFinite(opts.startTs) ? null
      : (ui.tab === 'calendar' ? (ui.calSelectedDay || ui.calCursor) : Date.now());
    const tOpts = Number.isFinite(opts.startTs) ? { startTs: opts.startTs } : undefined;
    // 按模板类型分派 —— 事件建事件、任务建任务、任务组建一组任务(与桌面一致)
    if (tmpl.kind === 'event') {
      const newEv = applyEventTemplate(tmpl, day, tOpts);
      pushState();
      renderAll();
      showToast(`已新建事件「${newEv.title}」`);
    } else if (tmpl.kind === 'tasks') {
      const made = applyMultiTaskTemplate(tmpl, day, projectId, tOpts);
      if (!made.length) { showToast('这个任务组模板是空的'); return; }
      pushState();
      renderAll();
      showToast(`已新建 ${made.length} 个任务`);
    } else {
      const newTask = applyTaskTemplate(tmpl, day, projectId, tOpts);
      pushState();
      renderAll();
      showToast(`已新建任务「${newTask.title}」`);
    }
  };
  if (tasks.length) {
    items.push({ sectionTitle: '任务模板' });
    for (const tmpl of tasks) items.push({ label: tmpl.name || '未命名', icon: 'ico-template', action: () => apply(tmpl) });
  }
  if (groups.length) {
    if (items.length) items.push({ divider: true });
    items.push({ sectionTitle: '任务组模板' });
    for (const tmpl of groups) {
      const n = (tmpl.payload && Array.isArray(tmpl.payload.tasks)) ? tmpl.payload.tasks.length : 0;
      items.push({ label: `${tmpl.name || '未命名'} · ${n} 个任务`, icon: 'ico-list', action: () => apply(tmpl) });
    }
  }
  if (events.length) {
    if (items.length) items.push({ divider: true });
    items.push({ sectionTitle: '事件模板' });
    for (const tmpl of events) items.push({ label: tmpl.name || '未命名', icon: 'ico-calendar', action: () => apply(tmpl) });
  }
  showPopover(items, opts);
}

// ----- 项目 / 清单 / 文件夹 / 标签 编辑 sheet -----
function openEditProjectSheet(p) {
  const isProj = (p.kind || 'project') === 'project';
  const label = isProj ? '编辑项目' : '编辑清单';
  const wantedFolderKind = isProj ? 'project' : 'tasklist';
  // 文件夹下拉只显示同 kind 的文件夹(项目挂项目文件夹,清单挂清单文件夹)
  const folders = (state.folders || [])
    .filter(f => (f.kind || 'project') === wantedFolderKind)
    .slice().sort((a,b)=> (a.order||0)-(b.order||0));
  const presetColors = ['#FF6B6B','#FFB86B','#FFD93D','#6BCB77','#4D96FF','#9B5DE5','#FF6FB5','','#888888'];
  const currentColor = p.color || '';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">${label}</div>
      <div class="form-row"><label>名称</label>
        <input type="text" id="ep-name" value="${esc(p.name||'')}" maxlength="40">
      </div>
      <div class="form-row" style="margin-top:8px;align-items:flex-start;">
        <label>颜色</label>
        <div class="ep-color-swatches">
          ${presetColors.map(c => `<button class="ep-color-swatch ${c===currentColor?'active':''}" data-color="${esc(c)}" style="${c?`background:${esc(c)};`:'background:transparent;border:1px dashed var(--border-soft);'}" title="${c||'无色'}"></button>`).join('')}
          <label class="ep-color-native-wrap" title="自定义"><input type="color" id="ep-color" value="${esc(currentColor || '#888888')}"><span class="ep-color-native-label">自定义</span></label>
        </div>
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>文件夹</label>
        <select id="ep-folder">
          <option value="">未分组</option>
          ${folders.map(f => `<option value="${esc(f.id)}" ${(p.folderId===f.id)?'selected':''}>${esc(f.name||'未命名')}</option>`).join('')}
          <option value="__new__">+ 新建文件夹…</option>
        </select>
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>置顶</label>
        <label class="form-toggle"><input type="checkbox" id="ep-pin" ${p.pinned?'checked':''}><span></span></label>
      </div>
      <div class="form-row" style="margin-top:8px;">
        <label>归档</label>
        <label class="form-toggle"><input type="checkbox" id="ep-arch" ${p.archived?'checked':''}><span></span></label>
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="danger" data-action="del">删除</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    let pickedColor = currentColor;
    const colorInp = body.querySelector('#ep-color');
    const refreshSwatches = () => {
      body.querySelectorAll('.ep-color-swatch').forEach(el => {
        el.classList.toggle('active', el.dataset.color === pickedColor);
      });
    };
    body.querySelectorAll('.ep-color-swatch').forEach(el => {
      el.onclick = () => {
        pickedColor = el.dataset.color;
        if (pickedColor) colorInp.value = pickedColor;
        refreshSwatches();
      };
    });
    colorInp.onchange = () => { pickedColor = colorInp.value; refreshSwatches(); };
    // 文件夹下拉:选「+ 新建文件夹」→ 弹输入名 → 建好并选中
    const folderSel = body.querySelector('#ep-folder');
    let _prevFolderVal = folderSel.value;
    folderSel.addEventListener('change', () => {
      if (folderSel.value !== '__new__') { _prevFolderVal = folderSel.value; return; }
      const name = (prompt('新文件夹名称') || '').trim();
      if (!name) { folderSel.value = _prevFolderVal; return; }
      const maxOrder = (state.folders || []).reduce((m, x) => Math.max(m, x.order || 0), 0);
      const nf = {
        id: 'f-' + Math.random().toString(36).slice(2, 10),
        name, color: '', icon: '', order: maxOrder + 100,
        kind: wantedFolderKind,
        createdAt: Date.now(), updatedAt: Date.now(),
      };
      if (!Array.isArray(state.folders)) state.folders = [];
      state.folders.push(nf);
      pushState();
      // 重建下拉:未分组 + 同 kind 文件夹 + 新建项,选中刚建的
      const sameKind = (state.folders || [])
        .filter(f => (f.kind || 'project') === wantedFolderKind)
        .slice().sort((a, b) => (a.order || 0) - (b.order || 0));
      folderSel.innerHTML = '<option value="">未分组</option>'
        + sameKind.map(f => `<option value="${esc(f.id)}" ${f.id === nf.id ? 'selected' : ''}>${esc(f.name || '未命名')}</option>`).join('')
        + '<option value="__new__">+ 新建文件夹…</option>';
      folderSel.value = nf.id;
      _prevFolderVal = nf.id;
    });
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="del"]').onclick = () => {
      if (!confirm(`删除${isProj?'项目':'清单'}「${p.name||'未命名'}」?该${isProj?'项目':'清单'}下的任务也会被删除。`)) return;
      state.tasks = state.tasks.filter(t => t.projectId !== p.id);
      state.projects = state.projects.filter(x => x.id !== p.id);
      ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI();
      pushState(); closeSheet(); renderAll();
    };
    body.querySelector('[data-action="save"]').onclick = () => {
      const name = body.querySelector('#ep-name').value.trim();
      if (!name) { showToast('请输入名称'); return; }
      p.name = name;
      p.color = pickedColor;
      p.folderId = body.querySelector('#ep-folder').value || null;
      p.pinned = body.querySelector('#ep-pin').checked;
      p.archived = body.querySelector('#ep-arch').checked;
      p.updatedAt = Date.now();
      pushState(); closeSheet(); renderAll();
    };
  });
}

function openEditFolderSheet(f) {
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">编辑文件夹</div>
      <div class="form-row"><label>名称</label>
        <input type="text" id="ef-name" value="${esc(f.name||'')}" maxlength="40">
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="danger" data-action="del">删除</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="del"]').onclick = () => {
      if (!confirm(`删除文件夹「${f.name||'未命名'}」?里面的项目会变成"未分组"。`)) return;
      state.projects.forEach(p => { if (p.folderId === f.id) p.folderId = null; });
      state.folders = state.folders.filter(x => x.id !== f.id);
      ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI();
      pushState(); closeSheet(); renderAll();
    };
    body.querySelector('[data-action="save"]').onclick = () => {
      const name = body.querySelector('#ef-name').value.trim();
      if (!name) { showToast('请输入名称'); return; }
      f.name = name;
      f.updatedAt = Date.now();
      pushState(); closeSheet(); renderAll();
    };
  });
}

function openEditTagSheet(tagName) {
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">编辑标签</div>
      <div class="form-row"><label>名称</label>
        <input type="text" id="et-name" value="${esc(tagName)}" maxlength="40">
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const newName = body.querySelector('#et-name').value.trim();
      if (!newName) { showToast('请输入名称'); return; }
      if (newName === tagName) { closeSheet(); return; }
      state.tasks.forEach(t => {
        if (Array.isArray(t.tags)) t.tags = t.tags.map(x => x === tagName ? newName : x);
      });
      if (state.settings && Array.isArray(state.settings.tags)) {
        state.settings.tags.forEach(x => { if (x && x.name === tagName) x.name = newName; });
      }
      if (Array.isArray(state.tags)) {
        state.tags = state.tags.map(x =>
          typeof x === 'string'
            ? (x === tagName ? newName : x)
            : (x && x.name === tagName ? { ...x, name: newName } : x)
        );
      }
      if (ui.selectedKind === 'tag' && ui.selectedId === tagName) { ui.selectedId = newName; saveUI(); }
      pushState(); closeSheet(); renderAll();
    };
  });
}

// ----- 列表更多菜单(右上 ⋯)-----
function reviewOverdueTasksMobile(cl) {
  const plan = PSFocusTaskCleanup.plan(state.tasks, cl.tasks.map(t => t.id));
  if (!plan.count) { closePopover(); showToast('当前清单没有过期未完成任务'); return; }
  showPopover([
    { sectionTitle: `「${cl.title}」· ${plan.count} 项过期安排` },
    { sectionTitle: '已完成和未来安排保留；重复任务只清过期次数。保留的子任务提升一级。' },
    { label: `确认清除 ${plan.count} 项`, icon: 'ico-trash', danger: true, action: () => {
      _tombAutoDiffM(state);
      const before = state.tasks.length, result = PSFocusTaskCleanup.apply(state.tasks, plan);
      state.tasks = result.tasks;
      pushState({ cleanupBeforeCount: before, cleanupRemovedCount: result.removed.length });
      closePopover(); renderAll(); showToast(`已清除 ${result.count} 项过期安排`);
    } },
    { label: '取消', action: () => closePopover() }
  ]);
}
function openListMoreMenu() {
  const cl = getCurrentList();
  const items = [];
  // 隐藏已完成 — 项目清单用 p.hideCompleted(云同步),其它列表(智能清单等)用
  // ui.hideCompletedSmart(本机偏好,Kayu 2026-07-25 反馈:主界面要跟随此开关)
  if (cl.kind !== 'project') {
    items.push({ toggle: true, label: '隐藏已完成', icon: 'ico-eye',
      stateText: ui.hideCompletedSmart ? '已开' : '',
      action: () => { ui.hideCompletedSmart = !ui.hideCompletedSmart; saveUI(); closePopover(); renderAll(); } });
    items.push({ divider: true });
  }
  if (cl.kind === 'smart-list' && cl.smartList) {
    // 智能清单 ⋯ 菜单 — 对齐桌面端与普通清单的「编辑 / 删除」结构
    const sl = cl.smartList;
    items.push({ label: '编辑智能清单', icon: 'ico-edit', action: () => { closePopover(); _openSmartListEdit(sl.id); } });
    if (!sl.builtin) {
      items.push({ divider: true });
      items.push({ label: '删除智能清单', icon: 'ico-trash', danger: true, action: () => {
        if (!confirm('删除智能清单「' + (sl.name || '未命名') + '」?筛选器配置会被清掉,但底下的任务/事件不会被删。')) return;
        state.smartLists = (state.smartLists || []).filter(x => x.id !== sl.id);
        if (ui.selectedKind === 'smart-list' && ui.selectedId === sl.id) {
          ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI();
        }
        pushState(); closePopover(); renderAll();
      } });
    }
  }
  if (cl.kind === 'project' && cl.project) {
    const p = cl.project;
    const isProj = (p.kind || 'project') === 'project';
    items.push({ label: isProj ? '编辑项目' : '编辑清单', icon: 'ico-edit', action: () => { closePopover(); openEditProjectSheet(p); } });
    // 专注详情只对真正的项目显示;任务清单不挂时间不计专注,没意义
    if (isProj) items.push({ label: '专注详情', icon: 'ico-clock', action: () => { closePopover(); openProjectFocusDetailSheet(p.id); } });
    items.push({ label: p.pinned ? '取消置顶' : '置顶', icon: 'ico-pin', action: () => { p.pinned = !p.pinned; pushState(); closePopover(); renderAll(); } });
    items.push({ label: p.archived ? '取消归档' : '归档', icon: 'ico-archive', action: () => { p.archived = !p.archived; pushState(); closePopover(); renderAll(); } });
    // 自动标签 — 只在任务清单上有意义 (新任务自动加这些标签); 项目用 workTags 走另外路径
    if (!isProj) {
      const n = (p.autoTag || []).length;
      items.push({ label: '设置自动标签' + (n ? ` (${n})` : ''), icon: 'ico-magic',
        action: () => { closePopover(); openAutoTagSheet({ kind: 'tasklist', item: p }); } });
    }
    items.push({ divider: true });
    items.push({ sectionTitle: '视图' });
    [
      { id: 'list', label: '列表', icon: 'ico-list' },
      { id: 'kanban', label: '看板', icon: 'ico-kanban' },
      { id: 'gantt', label: '甘特图', icon: 'ico-gantt' },
    ].forEach(vm => items.push({
      toggle: true, label: vm.label, icon: vm.icon,
      stateText: (p.viewMode || 'list') === vm.id ? '已选' : '',
      action: () => { p.viewMode = vm.id; pushState(); closePopover(); renderAll(); },
    }));
    items.push({ divider: true });
    items.push({ toggle: true, label: '隐藏已完成', icon: 'ico-eye', stateText: p.hideCompleted ? '已开' : '', action: () => { p.hideCompleted = !p.hideCompleted; pushState(); closePopover(); renderAll(); } });
    items.push({ toggle: true, label: '显示时间', icon: 'ico-clock', stateText: p.showTime !== false ? '已开' : '', action: () => { p.showTime = !(p.showTime !== false); pushState(); closePopover(); renderAll(); } });
    items.push({ divider: true });
    items.push({ label: '删除项目', icon: 'ico-trash', danger: true, action: () => {
      if (!confirm('删除项目「' + (p.name||'未命名') + '」?该项目下的任务也会被删除。')) return;
      state.tasks = state.tasks.filter(t => t.projectId !== p.id);
      state.projects = state.projects.filter(x => x.id !== p.id);
      ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI();
      pushState(); closePopover(); renderAll();
    }});
  } else if (cl.kind === 'folder' && cl.folder) {
    const f = cl.folder;
    items.push({ label: '编辑文件夹', icon: 'ico-edit', action: () => { closePopover(); openEditFolderSheet(f); } });
    {
      const n = (f.autoTag || []).length;
      items.push({ label: '设置自动标签' + (n ? ` (${n})` : ''), icon: 'ico-magic',
        action: () => { closePopover(); openAutoTagSheet({ kind: 'folder', item: f }); } });
    }
    items.push({ divider: true });
    items.push({ label: '删除文件夹', icon: 'ico-trash', danger: true, action: () => {
      if (!confirm('删除文件夹「' + (f.name||'未命名') + '」?里面的项目会变成"未分组"。')) return;
      state.projects.forEach(p => { if (p.folderId === f.id) p.folderId = null; });
      state.folders = state.folders.filter(x => x.id !== f.id);
      ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI();
      pushState(); closePopover(); renderAll();
    }});
  } else if (cl.kind === 'tag') {
    items.push({ label: '编辑标签', icon: 'ico-edit', action: () => { closePopover(); openEditTagSheet(cl.tag); } });
    items.push({ label: '删除标签', icon: 'ico-trash', danger: true, action: () => {
      if (!confirm('删除标签「' + cl.tag + '」?引用此标签的任务会移除该标签。')) return;
      state.tasks.forEach(t => { if (Array.isArray(t.tags)) t.tags = t.tags.filter(x => x !== cl.tag); });
      state.tags = state.tags.filter(x => (typeof x === 'string' ? x : x?.name) !== cl.tag);
      ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI();
      pushState(); closePopover(); renderAll();
    }});
  } else {
    items.push({ label: '当前清单不可编辑', disabled: true });
  }
  // 通用项:从模板创建(task / event 模板都能用)
  if (cl.kind !== 'shopping') {
    items.push({ divider: true });
    items.push({ label: '清除所有过期未完成任务', icon: 'ico-trash', danger: true, action: () => reviewOverdueTasksMobile(cl) });
  }
  if (hasUsableTemplatesM()) {
    items.push({ divider: true });
    items.push({ label: '从模板创建任务', icon: 'ico-template', action: () => { closePopover(); openCreateFromTemplatePicker(); } });
  }
  showPopover(items);
}

// ----- 自动标签编辑 sheet (任务清单 / 文件夹) -----
// 跟桌面 'auto-tag-edit' 同一份数据 (item.autoTag) 和同一份回溯语义:
//   - 加 tag → 注册 settings.tags + 现有子级未完成 task / 项目 都补上
//   - 删 tag → 仅从 autoTag 移除, 不回收子级 (跟桌面一致, 用户可单独清子级)
function openAutoTagSheet(opts) {
  const isFolder = opts && opts.kind === 'folder';
  const item = opts && opts.item;
  if (!item) return;
  const childLabel = isFolder ? '加入此文件夹的项目' : '加到此清单的任务';

  function renderSheet() {
    const tags = Array.isArray(item.autoTag) ? item.autoTag : [];
    const chipsHtml = tags.map(tg => {
      const c = colorOfTag(tg);
      return `<span class="dp-tag-chip" style="background:color-mix(in srgb,${esc(c)} 24%,transparent);color:${esc(c)};">
        <span>${esc(tg)}</span>
        <button class="dp-tag-chip-x" data-at-remove="${esc(tg)}" title="移除">×</button>
      </span>`;
    }).join('');
    const datalistId = `auto-tag-${isFolder?'f':'p'}-${item.id}-dl`;
    const suggestList = _planCollectAllTags().filter(t => !tags.includes(t));
    showSheet(`
      <div class="sheet-handle"></div>
      <div class="sheet-content">
        <div class="section-title" style="padding:0 0 4px;">自动标签</div>
        <div class="settings-hint" style="padding:0 0 12px;">${esc(childLabel)}时,会自动加上这些标签</div>
        <div class="dp-tags-row" style="display:flex;flex-wrap:wrap;gap:6px;">
          ${chipsHtml}
          <input type="text" class="dp-tag-add" id="auto-tag-add-input" placeholder="加标签,回车确认" list="${datalistId}" autocomplete="off" />
          <datalist id="${datalistId}">
            ${suggestList.map(t => `<option value="${esc(t)}"></option>`).join('')}
          </datalist>
        </div>
        <div style="display:flex;gap:8px;margin-top:18px;">
          <button class="modal-btn modal-btn-primary" data-action="close-sheet" style="flex:1;">完成</button>
        </div>
      </div>
    `, (body) => {
      const inp = body.querySelector('#auto-tag-add-input');
      if (inp) {
        inp.addEventListener('keydown', (ev) => {
          if (ev.key !== 'Enter') return;
          ev.preventDefault();
          const name = (inp.value || '').trim();
          if (!name) return;
          if (!Array.isArray(item.autoTag)) item.autoTag = [];
          if (!item.autoTag.includes(name)) item.autoTag.push(name);
          _planEnsureTagRegistered(name);
          // 回溯应用到现有子级 (跟桌面 auto-tag-add 同语义)
          if (isFolder) {
            for (const p of (state.projects || [])) {
              if (p.folderId !== item.id || p.archived) continue;
              if (!Array.isArray(p.tags)) p.tags = [];
              if (!p.tags.includes(name)) p.tags.push(name);
            }
          } else {
            for (const t of (state.tasks || [])) {
              if (t.projectId !== item.id) continue;
              // 已完成的非重复任务跳过 — 别污染历史
              if (t.done && !_isRecurringTask(t)) continue;
              if (!Array.isArray(t.tags)) t.tags = [];
              if (!t.tags.includes(name)) t.tags.push(name);
            }
          }
          pushState();
          renderSheet();   // 重渲 sheet 显示新 chip
        });
        setTimeout(() => { try { inp.focus(); } catch (_) {} }, 50);
      }
      body.querySelectorAll('[data-at-remove]').forEach(el => el.onclick = (ev) => {
        ev.stopPropagation();
        const tg = el.dataset.atRemove;
        if (!Array.isArray(item.autoTag)) return;
        item.autoTag = item.autoTag.filter(x => x !== tg);
        pushState();
        renderSheet();
      });
    });
  }
  renderSheet();
}

// ----- 弹层菜单 -----
// opts.anchor:把 popover 定位在该元素附近(优先放在元素上方/下方,自动避免溢出)
// opts.side:left|right(无 anchor 时的默认侧)
function showPopover(items, opts) {
  closePopover();
  const pop = $('popover'), body = $('popover-body');
  body.classList.toggle('popover-left', !!(opts && opts.side === 'left'));
  // 重置 anchor 定位
  body.style.top = '';
  body.style.left = '';
  body.style.right = '';
  body.style.bottom = '';
  body.classList.toggle('popover-anchored', !!(opts && opts.anchor));
  body.innerHTML = items.map((it, i) => {
    if (it.divider) return `<div class="popover-divider"></div>`;
    if (it.sectionTitle) return `<div class="popover-section-title">${esc(it.sectionTitle)}</div>`;
    if (it.numberInput) {
      return `<div class="popover-row-input">
        ${it.icon ? `<span class="popover-icon ${it.icon}"></span>` : ''}
        <span class="popover-row-label">${esc(it.label)}</span>
        <input type="number" class="popover-num-input" data-num-i="${i}"
          value="${esc(String(it.value))}" min="${it.min ?? 0}" max="${it.max ?? 999}" step="${it.step ?? 1}"
          inputmode="numeric">
        ${it.unit ? `<span class="popover-row-unit">${esc(it.unit)}</span>` : ''}
      </div>`;
    }
    if (it.toggle) {
      return `<button class="popover-toggle ${it.checked?'checked':''}" data-i="${i}" ${it.disabled?'disabled':''}>
        ${it.icon ? `<span class="popover-icon ${it.icon}"></span>` : ''}
        <span>${esc(it.label)}</span>
        ${it.stateText ? `<span class="toggle-state">${esc(it.stateText)}</span>` : ''}
      </button>`;
    }
    // it.iconHtml 优先(用于项目色点/自定义 SVG),否则 fallback 到 it.icon class
    const iconBlock = it.iconHtml
      ? `<span class="popover-icon popover-icon-custom">${it.iconHtml}</span>`
      : (it.icon ? `<span class="popover-icon ${it.icon}"></span>` : '');
    return `<button class="popover-item ${it.danger?'danger':''}" data-i="${i}" ${it.disabled?'disabled':''}>
      ${iconBlock}
      <span>${esc(it.label)}</span>
    </button>`;
  }).join('');
  pop.classList.remove('hidden');
  body.querySelectorAll('[data-i]').forEach(el => {
    const i = +el.dataset.i;
    const it = items[i];
    if (it && it.action && !it.disabled) el.addEventListener('click', it.action);
  });
  body.querySelectorAll('.popover-num-input[data-num-i]').forEach(el => {
    const i = +el.dataset.numI;
    const it = items[i];
    el.addEventListener('click', e => e.stopPropagation());
    el.addEventListener('change', () => {
      const v = parseInt(el.value, 10);
      if (it && it.onChange) it.onChange(Number.isFinite(v) ? v : (it.value || 0));
    });
  });
  pop.querySelector('.popover-mask').onclick = closePopover;
  // 若提供 anchor,弹在锚点附近(下方优先,空间不够则放上方,左右贴齐避免溢出)
  if (opts && opts.anchor instanceof Element) {
    requestAnimationFrame(() => {
      const ar = opts.anchor.getBoundingClientRect();
      const br = body.getBoundingClientRect();
      const margin = 8;
      const vw = window.innerWidth, vh = window.innerHeight;
      let top = ar.bottom + 6;
      if (top + br.height + margin > vh) top = Math.max(margin, ar.top - br.height - 6);
      let left = ar.right - br.width;
      if (left < margin) left = margin;
      if (left + br.width > vw - margin) left = vw - margin - br.width;
      body.style.top = top + 'px';
      body.style.left = left + 'px';
      body.style.right = 'auto';
    });
  }
}
function _showTagReplacement(anchor, current, onPick) {
  const names = _planCollectAllTags();
  showPopover(names.map(name => ({
    label: name === current ? name + ' · 当前' : name, disabled: name === current,
    iconHtml: '<span class="tag-replace-dot" style="background:' + esc(colorOfTag(name)) + '"></span>',
    action: () => { closePopover(); onPick(name); },
  })), {anchor});
  const body = $('popover-body');
  body.classList.add('tag-replace-menu');
  body.setAttribute('aria-label', '替换标签');
  const search = document.createElement('input');
  search.className = 'tag-replace-search'; search.placeholder = '搜索标签';
  search.setAttribute('aria-label', '搜索标签');
  body.prepend(search);
  search.oninput = () => body.querySelectorAll('[data-i]').forEach(el => {
    el.hidden = !names[+el.dataset.i].toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase());
  });
  search.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Escape') { e.stopPropagation(); closePopover(); anchor.focus(); }
  };
  // Keep the mobile keyboard closed until the user actually chooses to search.
}
function closePopover() { $('popover-body').classList.remove('tag-replace-menu'); $('popover').classList.add('hidden');const menu=$('popover-body');if(menu.dataset.foodMenu){delete menu.dataset.foodMenu;menu.removeAttribute('role');menu.removeAttribute('aria-label');menu.onkeydown=null;document.querySelector('.topbar-food-switch')?.setAttribute('aria-expanded','false');} }

// =========================================================
// ===== 左抽屉(清单导航)=====
// =========================================================
function openDrawerNav() {
  const dr = $('drawer-nav');
  dr.classList.remove('hidden');
  // setTimeout 替代 rAF — 防 preview / 不可见标签下 rAF 不跑
  setTimeout(() => dr.classList.add('open'), 16);
  renderDrawerNav();
}
function closeDrawerNav() {
  $('drawer-nav').classList.remove('open');
  setTimeout(() => $('drawer-nav').classList.add('hidden'), 280);
}
// 重命名标签 sheet
// 概念页 sheet (2026-05-27, Obsidian-style [[xxx]] 双向链接)
function _openConceptSheet(conceptId) {
  const c = (state.concepts || []).find(x => x.id === conceptId);
  if (!c) return;
  const backlinks = _extractBacklinks(c);
  const unlinked = _extractUnlinkedMentions(c);
  const _ctxHtml = (ctx) => esc(ctx).replace(/\[\[([^\]\n]+?)\]\]/g, '<span class="concept-link-ctx">[[$1]]</span>');
  const _summaryBlMeta = (s) => {
    const time = esc(_summaryDayLabel(s.createdAt));
    const tags = (s.tags || []).slice(0, 5).map(t =>
      '<span class="concept-bl-tag">#' + esc(t) + '</span>').join('');
    return '<div class="concept-backlink-meta">' + time + (tags ? ' ' + tags : '') + '</div>';
  };
  const _summaryTitle = (s) =>
    (s.title && s.title.trim()) ? '<div class="concept-backlink-title">' + esc(s.title) + '</div>' : '';
  const backlinksHtml = backlinks.length
    ? backlinks.map(bl => {
        if (bl.summary) {
          return `<button class="concept-backlink" data-action="concept-goto-summary" data-summary-id="${esc(bl.summary.id)}">
            ${_summaryBlMeta(bl.summary)}
            ${_summaryTitle(bl.summary)}
            <div class="concept-backlink-ctx">${_ctxHtml(bl.context)}</div>
          </button>`;
        } else if (bl.concept) {
          return `<button class="concept-backlink concept-backlink-cpt" data-action="concept-open" data-concept-id="${esc(bl.concept.id)}">
            <div class="concept-backlink-meta">概念 <span class="concept-link-bracket">[[</span>${esc(bl.concept.name)}<span class="concept-link-bracket">]]</span></div>
            <div class="concept-backlink-ctx">${_ctxHtml(bl.context)}</div>
          </button>`;
        }
        return '';
      }).join('')
    : '<div class="concept-empty">还没有笔记或概念引用 [[' + esc(c.name) + ']]</div>';
  const unlinkedHtml = unlinked.length
    ? '<div class="concept-section-title">未链接提及 (' + unlinked.length + ')</div>'
      + unlinked.map(u => `<div class="concept-unlinked">
          <button class="concept-unlinked-main" data-action="concept-goto-summary" data-summary-id="${esc(u.summary.id)}">
            ${_summaryBlMeta(u.summary)}
            ${_summaryTitle(u.summary)}
            <div class="concept-backlink-ctx">${esc(u.context).replace(/〚([^〛]*)〛/g, '<span class="concept-mention-hl">$1</span>')}</div>
          </button>
          <button class="concept-wrap-btn" data-action="concept-wrap-mention" data-summary-id="${esc(u.summary.id)}" data-name="${esc(u.name)}" data-para-start="${u.paraStart}" data-para-end="${u.paraEnd}">+ 链上</button>
        </div>`).join('')
    : '';
  const aliasesHtml = (c.aliases || []).map(a =>
    `<span class="concept-alias-chip">${esc(a)}<button class="concept-alias-x" data-action="concept-remove-alias" data-concept-id="${esc(c.id)}" data-alias="${esc(a)}">×</button></span>`
  ).join('');
  // 结构:固定头 (sheet-handle + concept-sheet-fixed-head) 在 sheet-body 顶部不滚,
  // 滚动内容 (.sheet-content.concept-sheet) 独立滚 — 这样关闭按钮永远固定可见
  // (Kayu 2026-05-27 反馈:之前 sticky 在 flex 容器里不稳, 顶端跑出画面)
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="concept-sheet-fixed-head">
      <input type="text" class="concept-title-input" value="${esc(c.name)}" data-action-blur="concept-rename" data-action-enter="concept-rename" data-concept-id="${esc(c.id)}">
    </div>
    <div class="sheet-content concept-sheet">
      <div class="concept-aliases">
        ${aliasesHtml}
        <button class="concept-alias-add" data-action="concept-add-alias" data-concept-id="${esc(c.id)}">+ 别名</button>
      </div>
      <div class="concept-desc">
        <div class="sum-input-card">
          <div id="concept-desc-input" class="sum-input" contenteditable="true"
            data-action-input="concept-desc-input"
            data-concept-id="${esc(c.id)}">${_mdToEditHtml(c.description || '')}</div>
        </div>
      </div>
      <div class="concept-backlinks">
        <div class="concept-section-title">反链 (${backlinks.length})</div>
        ${backlinksHtml}
        ${unlinkedHtml}
      </div>
      <div style="display:flex;justify-content:flex-end;padding-top:8px;border-top:1px solid var(--border-soft);margin-top:8px;">
        <button class="concept-delete-btn" data-action="concept-delete" data-concept-id="${esc(c.id)}">删除概念</button>
      </div>
    </div>
  `, (body) => {
    if (typeof bindCloudTimelineImages === 'function') bindCloudTimelineImages(body);
  });
}

function _openSummaryTagRenameSheet(oldName) {
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 8px;">重命名 #${esc(oldName)}</div>
      <input type="text" id="sum-tag-rename-input" value="${esc(oldName)}" style="width:100%;padding:10px;border:1px solid var(--border-soft);border-radius:8px;font-size:14px;background:var(--bg-section);color:var(--text);outline:none;" autocomplete="off">
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button class="modal-btn" data-rename-action="cancel" style="flex:1;">取消</button>
        <button class="modal-btn modal-btn-primary" data-rename-action="ok" style="flex:1;">保存</button>
      </div>
    </div>
  `, (body) => {
    const input = body.querySelector('#sum-tag-rename-input');
    setTimeout(() => input.focus(), 50);
    body.querySelector('[data-rename-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-rename-action="ok"]').onclick = () => {
      const newName = (input.value || '').trim();
      if (!newName || newName === oldName) { closeSheet(); return; }
      _summaryRenameOrMergeTag(oldName, newName, () => closeSheet());
    };
  });
}

// 重命名 tag — 撞名时弹合并确认 + 去重(同 desktop 端逻辑,2026-05-27 加)
// 之前直接改名会让 summaryTags 表里出现两条同名 entry,后续删除时两条都被命中,
// 该 tag 下的所有笔记一起失去标签(Kayu 真实事故 — #日記 改 #日记 后 52 条笔记 tag 消失)
function _summaryRenameOrMergeTag(oldName, newName, onDone) {
  if (!oldName || !newName || oldName === newName) { if (onDone) onDone(); return; }
  const tags = state.summaryTags || [];
  const movingEntries = tags.filter(t =>
    t.name === oldName || t.name.startsWith(oldName + '/'));
  const targetNames = movingEntries.map(t =>
    t.name === oldName ? newName : newName + t.name.slice(oldName.length));
  const existingInNewNs = tags.filter(t =>
    t.name !== oldName && !t.name.startsWith(oldName + '/') &&
    (t.name === newName || t.name.startsWith(newName + '/')));
  const collisionNames = existingInNewNs
    .map(t => t.name)
    .filter(n => targetNames.includes(n));

  const _doApply = () => {
    for (const me of movingEntries) {
      const newTagName = me.name === oldName ? newName : newName + me.name.slice(oldName.length);
      const dup = state.summaryTags.find(t => t !== me && t.name === newTagName);
      if (dup) {
        state.summaryTags = state.summaryTags.filter(t => t !== me);
      } else {
        me.name = newTagName;
      }
    }
    for (const s of (state.summaries || [])) {
      if (!Array.isArray(s.tags)) continue;
      let changed = false;
      const mapped = s.tags.map(x => {
        if (x === oldName) { changed = true; return newName; }
        if (x.startsWith(oldName + '/')) { changed = true; return newName + x.slice(oldName.length); }
        return x;
      });
      const deduped = [];
      const seen = new Set();
      for (const t of mapped) { if (!seen.has(t)) { seen.add(t); deduped.push(t); } }
      if (deduped.length !== s.tags.length || changed) {
        s.tags = deduped;
        const re = new RegExp('#' + oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
        s.note = (s.note || '').replace(re, '#' + newName);
        s.updatedAt = Date.now();
      }
    }
    if (Array.isArray(summaryState.tagFilters)) {
      const f = summaryState.tagFilters.map(t =>
        (t === oldName || t.startsWith(oldName + '/'))
          ? newName + t.slice(oldName.length) : t);
      const fSeen = new Set();
      summaryState.tagFilters = f.filter(t => fSeen.has(t) ? false : (fSeen.add(t), true));
    }
    pushState();
    if (onDone) onDone();
    renderAll();
  };

  if (collisionNames.length) {
    const tagsText = collisionNames.slice(0, 5).map(n => '#' + n).join(' ');
    const more = collisionNames.length > 5 ? ` 等 ${collisionNames.length} 个` : '';
    const msg = '已存在同名标签 ' + tagsText + more + '。\n\n'
      + '继续将把 #' + oldName + (movingEntries.length > 1 ? ' 及其子标签' : '')
      + ' 合并进 #' + newName + ':\n'
      + '· 两边笔记一起共用合并后的标签\n'
      + '· 每条笔记的 tags 自动去重\n'
      + '· 保留已存在那条的设置(置顶/颜色/排序)';
    if (typeof showConfirm === 'function') {
      showConfirm({
        title: '合并标签',
        message: msg,
        okText: '合并',
        onOk: _doApply,
      });
    } else if (confirm(msg + '\n\n确定合并?')) {
      _doApply();
    } else {
      if (onDone) onDone();
    }
    return;
  }
  _doApply();
}
// 删除标签 sheet
function _openSummaryTagDeleteSheet(tagName) {
  const noteCount = (state.summaries || []).filter(s =>
    (s.tags || []).some(x => x === tagName || x.startsWith(tagName + '/'))).length;
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 8px;">删除 #${esc(tagName)}</div>
      <div style="color:var(--text-dim);font-size:13px;line-height:1.5;margin-bottom:12px;">
        ${noteCount > 0
          ? `这个标签被 ${noteCount} 条笔记使用。删除后笔记保留,但标签会从这些笔记中移除。`
          : '这个标签还没被任何笔记使用,可以放心删。'}
      </div>
      <div style="display:flex;gap:8px;">
        <button class="modal-btn" data-del-action="cancel" style="flex:1;">取消</button>
        <button class="modal-btn modal-btn-danger" data-del-action="ok" style="flex:1;">删除</button>
      </div>
    </div>
  `, (body) => {
    body.querySelector('[data-del-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-del-action="ok"]').onclick = () => {
      state.summaryTags = (state.summaryTags || []).filter(t => t.name !== tagName && !t.name.startsWith(tagName + '/'));
      for (const s of (state.summaries || [])) {
        if (Array.isArray(s.tags)) s.tags = s.tags.filter(x => x !== tagName && !x.startsWith(tagName + '/'));
      }
      if (summaryState.filter === 'tag:' + tagName) summaryState.filter = 'all';
      pushState();
      closeSheet();
      renderAll();
    };
  });
}

// 摘要 tab 的左侧 drawer — 跟桌面 _renderSummarySidebar 一致(标签列表 + 折叠 + 编辑)
function _renderSummaryDrawerNav() {
  const body = $('drawer-nav-body');
  const tags = (state.summaryTags || []).slice().sort((a, b) =>
    (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN'));
  const pinned = tags.filter(t => t.pinned);
  // 项目时间轴加图会自动生成「项目名」tag —— 单独归到「项目」大类,不混在我的自建 tag 里。
  // 规则:tag 顶层段 = 某个项目名 → 整棵子树归项目类
  const _projNamesForTag = new Set((state.projects || []).map(p => p && p.name).filter(Boolean));
  const _isProjectSumTag = (name) => !!name && _projNamesForTag.has(name.split('/')[0]);
  const projectTags = tags.filter(t => _isProjectSumTag(t.name));
  const userTags    = tags.filter(t => !_isProjectSumTag(t.name));
  const tagCount = (tagName) => (state.summaries || []).filter(s =>
    (s.tags || []).some(x => x === tagName || x.startsWith(tagName + '/'))).length;
  const hasChildren = (tagName) => tags.some(t => t.name.startsWith(tagName + '/'));
  if (!summaryState.collapsedTags) summaryState.collapsedTags = new Set();
  if (!summaryState.collapsedSections) summaryState.collapsedSections = new Set();
  const collapsedTags = summaryState.collapsedTags;
  const sec = summaryState.collapsedSections;
  const _isVisibleTag = (name) => {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (collapsedTags.has(parts.slice(0, i).join('/'))) return false;
    }
    return true;
  };
  const renderTagRow = (tg) => {
    if (!_isVisibleTag(tg.name)) return '';
    const parts = tg.name.split('/').filter(Boolean);
    const indent = (parts.length - 1) * 12;
    const label = parts[parts.length - 1];
    const active = summaryState.filter === ('tag:' + tg.name);
    const count = tagCount(tg.name);
    const hasC = hasChildren(tg.name);
    const isC = collapsedTags.has(tg.name);
    const chev = hasC
      ? `<button class="sum-nav-chev ${isC?'collapsed':''}" data-action="summary-tag-toggle-collapse" data-tag="${esc(tg.name)}" title="${isC?'展开':'折叠'}子标签">▾</button>`
      : `<span class="sum-nav-chev sum-nav-chev-spacer"></span>`;
    return `<div class="sum-nav-row ${active?'active':''}" style="padding-left:${4 + indent}px;">
      ${chev}
      <button class="sum-nav-row-main-btn" data-action="summary-filter" data-filter="tag:${esc(tg.name)}" data-tag-name="${esc(tg.name)}">
        <span class="sum-tag-hash">#</span><span class="sum-tag-label">${esc(label)}</span>
      </button>
      <span class="sum-tag-count">${count}</span>
      <button class="sum-tag-more" data-action="summary-tag-menu" data-tag="${esc(tg.name)}" title="更多"><span class="ico-more"></span></button>
    </div>`;
  };
  const sectionHead = (key, label) => {
    const isHidden = sec.has(key);
    return `<button class="sum-nav-section-title ${isHidden?'collapsed':''}" data-action="summary-section-toggle" data-section="${key}">
      <span class="sum-nav-section-chev">▾</span>
      <span>${esc(label)}</span>
    </button>`;
  };
  const pinnedHidden  = sec.has('pinned');
  const projectHidden = sec.has('project');
  const allHidden     = sec.has('all');
  const conceptsHidden = sec.has('concepts');
  // 概念列表 — Obsidian 风格 [[xxx]] (2026-05-27)
  const concepts = (state.concepts || []).slice().sort((a, b) =>
    (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN'));
  const renderConceptRow = (c) => {
    const cnt = _extractBacklinks(c).length;
    return `<div class="sum-nav-row concept-nav-row" title="${cnt} 条笔记引用">
      <span class="sum-nav-chev sum-nav-chev-spacer"></span>
      <button class="sum-nav-row-main-btn" data-action="concept-open" data-concept-id="${esc(c.id)}" data-name="${esc(c.name)}">
        <span class="concept-link-bracket">[[</span><span class="sum-tag-label">${esc(c.name)}</span><span class="concept-link-bracket">]]</span>
      </button>
      <span class="sum-tag-count">${cnt}</span>
    </div>`;
  };
  // 「我的标签」放在「项目标签」之上 — 用户自建 tag 是主用例;项目标签默认折叠(也是项目自动生成的辅料,默认占视野不合理)
  body.innerHTML = `
    <button class="sum-nav-row sum-nav-row-main ${summaryState.filter==='all'?'active':''}"
      data-action="summary-filter" data-filter="all">
      <span class="ico-list"></span><span>全部笔记</span>
    </button>
    ${pinned.length ? `${sectionHead('pinned', '置顶标签')}
      ${pinnedHidden ? '' : pinned.map(renderTagRow).join('')}` : ''}
    ${userTags.length ? `${sectionHead('all', '我的标签')}
      ${allHidden ? '' : userTags.map(renderTagRow).join('')}` : (tags.length ? '' : '<div class="sum-nav-empty">还没有标签 — 写笔记时输入 #xxx 自动建立</div>')}
    ${concepts.length ? `${sectionHead('concepts', '概念')}
      ${conceptsHidden ? '' : concepts.map(renderConceptRow).join('')}` : ''}
    ${projectTags.length ? `${sectionHead('project', '项目标签')}
      ${projectHidden ? '' : projectTags.map(renderTagRow).join('')}` : ''}
  `;
  // tag 点击 filter:本地 listener 关 drawer + 触发 filter(全局 dispatcher 也会接,但顺序保证 close drawer)
  body.querySelectorAll('[data-action="summary-filter"]').forEach(b => {
    b.addEventListener('click', () => {
      summaryState.filter = b.dataset.filter || 'all';
      closeDrawerNav();
      renderAll();
    });
  });
}

// 项目 tab 的左侧 drawer — 桌面端同款:全部 + 分类 / 标签 / 评分 / 完成时间 分区
function _renderWorksDrawerNav() {
  const body = $('drawer-nav-body');
  const all = worksProjects();
  const cats = (state.workCategories || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const f = worksState.filter || { kind: 'all' };
  const row = (active, label, count, attrs) =>
    `<button class="sum-nav-row works-nav-row ${active ? 'active' : ''}" ${attrs}>
       <span class="works-nav-label">${esc(label)}</span>
       <span class="works-nav-count">${count}</span>
     </button>`;
  const sectionHead = (label) => `<div class="works-nav-section">${esc(label)}</div>`;

  let html = row(f.kind === 'all', '全部项目', all.length, 'data-wf="all"');

  // 分类
  const topCats = cats.filter(x => !x.parentId);
  const uncat = all.filter(p => !p.categoryId).length;
  if (topCats.length || uncat) {
    html += sectionHead('分类');
    for (const c of topCats) {
      const ids = worksCategoryDescendants(c.id);
      const n = all.filter(p => p.categoryId && ids.has(p.categoryId)).length;
      html += row(f.kind === 'category' && f.id === c.id, c.name || '未命名', n, `data-wf="cat" data-wf-id="${esc(c.id)}"`);
    }
    if (uncat) html += row(f.kind === 'uncategorized', '未分类', uncat, 'data-wf="uncat"');
  }

  // 标签 — 按层级展示(跟桌面 sidebar 一致):/ 分级缩进 + 父级可折叠子级
  const tagSet = new Set();
  for (const p of all) {
    for (const t of new Set([...(p.tags || []), ...(p.workTags || [])])) if (t) tagSet.add(t);
  }
  // workTagPool 里登记但还没挂作品的标签也纳入(跟桌面一致)
  for (const e of (state.workTagPool || [])) if (e && e.name) tagSet.add(e.name);
  // 展开所有中间分组节点 — "a/b/c" 也算上 "a"、"a/b"
  const allTagPaths = new Set();
  for (const t of tagSet) {
    const parts = t.split('/');
    for (let i = 1; i <= parts.length; i++) allTagPaths.add(parts.slice(0, i).join('/'));
  }
  // 层级排序:子标签紧跟父级
  const sortedTagPaths = Array.from(allTagPaths).sort((a, b) => {
    const ap = a.split('/'), bp = b.split('/');
    const n = Math.min(ap.length, bp.length);
    for (let i = 0; i < n; i++) {
      if (ap[i] !== bp[i]) return ap[i].localeCompare(bp[i], 'zh-Hans-CN');
    }
    return ap.length - bp.length;
  });
  const tagAggCount = (path) => {
    let n = 0;
    for (const p of all) {
      const ts = new Set([...(p.tags || []), ...(p.workTags || [])]);
      for (const t of ts) {
        if (t === path || t.startsWith(path + '/')) { n++; break; }
      }
    }
    return n;
  };
  const tagHasChildren = (path) => sortedTagPaths.some(p => p.startsWith(path + '/'));
  const collapsedTags = worksState.drawerCollapsedTags || (worksState.drawerCollapsedTags = new Set());
  const isVisibleTagPath = (path) => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (collapsedTags.has(parts.slice(0, i).join('/'))) return false;
    }
    return true;
  };
  const untaggedN = all.filter(p => !(p.tags || []).length && !(p.workTags || []).length).length;
  if (sortedTagPaths.length || untaggedN) {
    html += sectionHead('标签');
    for (const path of sortedTagPaths) {
      if (!isVisibleTagPath(path)) continue;
      const parts = path.split('/');
      const indent = (parts.length - 1) * 12;
      const leaf = parts[parts.length - 1];
      const active = f.kind === 'tag' && f.path === path;
      const hasC = tagHasChildren(path);
      const isC = collapsedTags.has(path);
      const count = tagAggCount(path);
      const chev = hasC
        ? `<button class="sum-nav-chev ${isC ? 'collapsed' : ''}" data-wt-toggle="${esc(path)}" type="button" aria-label="${isC ? '展开' : '折叠'}子标签">▾</button>`
        : `<span class="sum-nav-chev sum-nav-chev-spacer"></span>`;
      html += `<div class="sum-nav-row ${active ? 'active' : ''}" style="padding-left:${4 + indent}px;">
        ${chev}
        <button class="sum-nav-row-main-btn" data-wf="tag" data-wf-path="${esc(path)}" type="button">
          <span class="sum-tag-hash">#</span><span class="sum-tag-label">${esc(leaf)}</span>
        </button>
        <span class="sum-tag-count">${count}</span>
      </div>`;
    }
    if (untaggedN) html += row(f.kind === 'untagged', '无标签', untaggedN, 'data-wf="untagged"');
  }

  // 评分
  if (all.some(p => (p.rating || 0) > 0)) {
    html += sectionHead('评分');
    for (let s = 5; s >= 1; s--) {
      const n = all.filter(p => (p.rating || 0) === s).length;
      if (n) html += row(f.kind === 'rating' && f.stars === s, '★'.repeat(s), n, `data-wf="rating" data-wf-stars="${s}"`);
    }
  }

  // 完成时间分类已去除 — 改用右上「排序」里的「按时间分组」(按月分隔线呈现)

  body.innerHTML = html;
  body.querySelectorAll('[data-wf]').forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.wf;
    if (k === 'cat')          worksState.filter = { kind: 'category', id: b.dataset.wfId };
    else if (k === 'uncat')   worksState.filter = { kind: 'uncategorized' };
    else if (k === 'tag')     worksState.filter = { kind: 'tag', path: b.dataset.wfPath };
    else if (k === 'untagged')worksState.filter = { kind: 'untagged' };
    else if (k === 'rating')  worksState.filter = { kind: 'rating', stars: parseInt(b.dataset.wfStars, 10) };
    else if (k === 'time')    worksState.filter = { kind: 'time', year: parseInt(b.dataset.wfYear, 10) };
    else                      worksState.filter = { kind: 'all' };
    closeDrawerNav();
    renderAll();
  }));
  // 标签层级折叠 — 点 chev 切换该 path 的折叠态,不触发筛选
  body.querySelectorAll('[data-wt-toggle]').forEach(b => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const p = b.dataset.wtToggle;
    if (!p) return;
    if (collapsedTags.has(p)) collapsedTags.delete(p); else collapsedTags.add(p);
    _renderWorksDrawerNav();
  }));
}

// 项目 tab 排序菜单(顶栏右上角;视图切换已独立成左边那个按钮)
function openWorksSortMenu(anchor) {
  showPopover([
    { sectionTitle: '排序' },
    { label: '按时间', icon: 'ico-history', stateText: worksState.sort === 'time' ? '当前' : '',
      action: () => setWorksUiPref({ sort: 'time' }) },
    { label: '最近更新', icon: 'ico-clock', stateText: worksState.sort === 'updated' ? '当前' : '',
      action: () => setWorksUiPref({ sort: 'updated' }) },
    { label: '自定义顺序', icon: 'ico-template', stateText: worksState.sort === 'custom' ? '当前' : '',
      action: () => setWorksUiPref({ sort: 'custom' }) },
    { label: '按时间分组(按月分隔)', icon: 'ico-calendar', stateText: worksState.sort === 'time-grouped' ? '当前' : '',
      action: () => setWorksUiPref({ sort: 'time-grouped' }) },
  ], { anchor });
}

function renderDrawerNav() {
  $('drawer-user-name').textContent = uid || '未登录';
  // 头部旧 + 按钮移除 — 新建入口改为底部「+ 添加」(2026-07-04,仿滴答清单)
  const _oldCreate = document.querySelector('#drawer-nav .drawer-head [data-action="drawer-create"]');
  if (_oldCreate) _oldCreate.remove();
  // 底部固定「+ 添加」栏(create-once)— 点击弹小菜单选 清单/项目/文件夹
  const drawerPanel = document.querySelector('#drawer-nav .drawer-panel');
  let foot = drawerPanel && drawerPanel.querySelector('.drawer-foot');
  if (drawerPanel && !foot) {
    foot = document.createElement('div');
    foot.className = 'drawer-foot';
    foot.innerHTML = `
      <div class="drawer-add-menu hidden">
        <button data-add-kind="tasklist"><span class="ico-list"></span><span>任务清单</span></button>
        <button data-add-kind="project"><span class="ico-grid"></span><span>项目</span></button>
        <button data-add-kind="folder"><span class="ico-folder"></span><span>文件夹</span></button>
        <button data-add-kind="smart-list"><span class="ico-magic"></span><span>智能清单</span></button>
        <button data-add-kind="tag"><span class="ico-tag"></span><span>标签</span></button>
      </div>
      <button class="drawer-add-btn"><span class="ico-plus"></span><span>添加</span></button>`;
    drawerPanel.appendChild(foot);
    const menu = foot.querySelector('.drawer-add-menu');
    foot.querySelector('.drawer-add-btn').onclick = (e) => {
      e.stopPropagation();
      menu.classList.toggle('hidden');
    };
    // 点抽屉其它区域收起菜单
    drawerPanel.addEventListener('click', (e) => {
      if (!foot.contains(e.target)) menu.classList.add('hidden');
    });
    foot.querySelectorAll('[data-add-kind]').forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      menu.classList.add('hidden');
      const k = b.dataset.addKind;
      if (k === 'smart-list' || k === 'tag') {
        closeDrawerNav();
        setTimeout(() => _openCreateSimpleSheet(k), 220);
        return;
      }
      closeDrawerNav();
      // 等抽屉动画收完再开 sheet,避免 transition 期间 layout 抖动
      setTimeout(() => openCreateProjectSheet(k), 220);
    });
  }
  if (foot) foot.style.display = (ui.tab === 'summary' || ui.tab === 'works') ? 'none' : '';
  // 根据当前 tab 决定渲染什么 — 摘要 tab 用 tag 侧栏,项目 tab 用分类列表,其它用任务清单导航
  if (ui.tab === 'summary') { _renderSummaryDrawerNav(); return; }
  if (ui.tab === 'works')   { _renderWorksDrawerNav();   return; }
  const body = $('drawer-nav-body');
  const smartLists = (state.smartLists || []);
  let html = '';
  if (smartLists.length || _shoppingAvailableM()) {
    html += navSectionTitle('__smart__', '智能清单');
    if (!ui.collapsedSections.has('__smart__')) {
      html += smartLists.map(sl => {
        const cnt = smartListTasks(sl).filter(t => !t.done).length
          + smartListEvents(sl).length + smartListProjects(sl).length;
        return navRowHtml({ kind: 'smart-list', id: sl.id, label: sl.name || '未命名', icon: 'ico-magic', count: cnt });
      }).join('');
      // 购物清单:账本消耗品(该买了 / 今天到期 的条数做角标)
      if (_shoppingAvailableM()) {
        const due = _shoppingDueCountM();
        html += navRowHtml({ kind: 'smart-list', id: SHOPPING_LIST_ID_M, label: '购物清单', icon: 'ico-wallet', count: due > 0 ? due : null });
      }
    }
  }
  const tagNames = uniq([
    ...(state.tags || []).map(t => typeof t === 'string' ? t : t?.name).filter(Boolean),
    ...state.tasks.flatMap(t => Array.isArray(t.tags) ? t.tags : []),
  ]).filter(Boolean);
  if (tagNames.length) {
    html += navSectionTitle('__tags__', '标签');
    if (!ui.collapsedSections.has('__tags__')) {
      html += tagNames.map(tg => {
        const cnt = state.tasks.filter(t => Array.isArray(t.tags) && t.tags.includes(tg) && !t.done).length;
        return navRowHtml({ kind: 'tag', id: tg, label: '#' + tg, icon: 'ico-tag', count: cnt });
      }).join('');
    }
  }
  // 项目 / 清单按 folder.kind 各自归类 — 文件夹是「项目文件夹」就出现在「项目」section,
  // 是「清单文件夹」就出现在「任务清单」section
  const byOrder = (a, b) => (a.order || 0) - (b.order || 0);
  const folderKindOf = (f) => f.kind || 'project';   // 老数据兼容
  const folderById = new Map((state.folders || []).map(f => [f.id, f]));
  const projectFolders  = state.folders.filter(f => folderKindOf(f) === 'project').slice().sort(byOrder);
  const tasklistFolders = state.folders.filter(f => folderKindOf(f) === 'tasklist').slice().sort(byOrder);

  const projectFolderIds  = new Set(projectFolders.map(f => f.id));
  const tasklistFolderIds = new Set(tasklistFolders.map(f => f.id));

  // ===== 任务清单 section =====
  const allTasklists = state.projects.filter(p => !p.archived && p.kind === 'tasklist').slice().sort(byOrder);
  const folderlessTasklists = allTasklists.filter(p => !p.folderId || !tasklistFolderIds.has(p.folderId));
  const tasklistsInFolder = (fid) => allTasklists.filter(p => p.folderId === fid);
  if (allTasklists.length || tasklistFolders.length) {
    html += navSectionTitle('__tasklists__', '任务清单');
    if (!ui.collapsedSections.has('__tasklists__')) {
      tasklistFolders.forEach(f => {
        const collapsed = ui.collapsedFolders.has(f.id);
        const children = tasklistsInFolder(f.id);
        const folderCustomIco = renderCustomIconHtml(f.icon, 'nav-folder-ico', '') || '';
        const active = ui.selectedKind === 'folder' && ui.selectedId === f.id;
        const undoneCnt = state.tasks.filter(t => children.some(p => p.id === t.projectId) && !t.done).length;
        html += `<div class="nav-folder-head ${collapsed?'collapsed':''} ${active?'active':''}" data-select-kind="folder" data-select-id="${esc(f.id)}">
          ${folderCustomIco || `<span class="nav-icon ico-folder"></span>`}
          <span class="nav-folder-name">${esc(f.name || '未命名')}</span>
          <span class="nav-count">${undoneCnt || children.length}</span>
          <button class="nav-folder-chev" data-folder-toggle="${esc(f.id)}" aria-label="${collapsed?'展开':'折叠'}"><span class="ico-chevron-down"></span></button>
        </div>`;
        html += `<div class="nav-folder-children">`;
        html += children.map(p => projectRowHtml(p)).join('');
        html += `</div>`;
      });
      if (folderlessTasklists.length) {
        if (tasklistFolders.length) html += `<div class="nav-section-title">未分组</div>`;
        html += folderlessTasklists.map(p => projectRowHtml(p)).join('');
      }
    }
  }

  // ===== 项目 section =====
  html += navSectionTitle('__tasks__', '项目');
  if (!ui.collapsedSections.has('__tasks__')) {
    const allProjects = state.projects
      .filter(p => !p.archived && (p.kind || 'project') === 'project')
      .slice().sort(byOrder);
    const pinned = allProjects.filter(p => p.pinned);
    const projectsInFolder = (fid) => allProjects.filter(p => !p.pinned && p.folderId === fid);
    const ungroupedProjects = allProjects.filter(p => !p.pinned && (!p.folderId || !projectFolderIds.has(p.folderId)));
    if (pinned.length) {
      html += `<div class="nav-section-title">已置顶</div>`;
      html += pinned.map(p => projectRowHtml(p)).join('');
    }
    projectFolders.forEach(f => {
      const collapsed = ui.collapsedFolders.has(f.id);
      const children = projectsInFolder(f.id);
      const folderCustomIco = renderCustomIconHtml(f.icon, 'nav-folder-ico', '') || '';
      const active = ui.selectedKind === 'folder' && ui.selectedId === f.id;
      const undoneCnt = state.tasks.filter(t => children.some(p => p.id === t.projectId) && !t.done).length;
      html += `<div class="nav-folder-head ${collapsed?'collapsed':''} ${active?'active':''}" data-select-kind="folder" data-select-id="${esc(f.id)}">
        ${folderCustomIco || `<span class="nav-icon ico-folder"></span>`}
        <span class="nav-folder-name">${esc(f.name || '未命名')}</span>
        <span class="nav-count">${undoneCnt || children.length}</span>
        <button class="nav-folder-chev" data-folder-toggle="${esc(f.id)}" aria-label="${collapsed?'展开':'折叠'}"><span class="ico-chevron-down"></span></button>
      </div>`;
      html += `<div class="nav-folder-children">`;
      html += children.map(p => projectRowHtml(p)).join('');
      html += `</div>`;
    });
    if (ungroupedProjects.length) {
      html += `<div class="nav-section-title">未分组</div>`;
      html += ungroupedProjects.map(p => projectRowHtml(p)).join('');
    }
    // 已归档项目不在任务视图列出 — 归档后就从清单导航里隐藏(项目 tab 仍可查看)
  }
  body.innerHTML = html;
  body.querySelectorAll('[data-folder-toggle]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation(); // 别冒泡到 folder head 选中
    const id = el.dataset.folderToggle;
    if (ui.collapsedFolders.has(id)) ui.collapsedFolders.delete(id); else ui.collapsedFolders.add(id);
    saveUI(); renderDrawerNav();
  }));
  body.querySelectorAll('[data-section-toggle]').forEach(el => el.addEventListener('click', () => {
    const id = el.dataset.sectionToggle;
    if (ui.collapsedSections.has(id)) ui.collapsedSections.delete(id); else ui.collapsedSections.add(id);
    saveUI(); renderDrawerNav();
  }));
  body.querySelectorAll('[data-select-kind]').forEach(el => el.addEventListener('click', () => {
    ui.selectedKind = el.dataset.selectKind;
    ui.selectedId = el.dataset.selectId;
    saveUI(); closeDrawerNav(); renderAll();
  }));
}
function navSectionTitle(id, label) {
  const collapsed = ui.collapsedSections.has(id);
  return `<div class="nav-section-title ${collapsed?'collapsed':''}" data-section-toggle="${esc(id)}">
    <span class="ico-chevron-down"></span><span>${esc(label)}</span>
  </div>`;
}
function navRowHtml({ kind, id, label, icon, customIcon, count, color, pinned }) {
  const active = ui.selectedKind === kind && ui.selectedId === id;
  // 优先级:customIcon (project/folder 选过的 SVG) > color (项目色块) > icon (类名 fallback)
  const customHtml = customIcon ? renderCustomIconHtml(customIcon, '', color || '') : null;
  const iconHtml = customHtml
    ? customHtml
    : color
      ? `<span class="nav-icon color-dot" style="background:${esc(color)}"></span>`
      : `<span class="nav-icon ${esc(icon || 'ico-list')}"></span>`;
  return `<div class="nav-row ${active?'active':''}" data-select-kind="${esc(kind)}" data-select-id="${esc(id)}">
    ${iconHtml}<span class="nav-label">${esc(label)}</span>
    ${pinned ? `<span class="nav-pin ico-pin"></span>` : ''}
    ${count != null ? `<span class="nav-count">${count}</span>` : ''}
  </div>`;
}
function projectRowHtml(p) {
  const cnt = state.tasks.filter(t => t.projectId === p.id && !t.done).length;
  return navRowHtml({ kind: 'project', id: p.id, label: p.name || '未命名', color: p.color, customIcon: p.icon, pinned: p.pinned, count: cnt });
}
function smartCount(id) {
  if (!state) return 0;
  if (id === 'all') return state.tasks.filter(t => !t.done && !t.archived).length;
  if (id === 'today') {
    const a = startOfDay(new Date()).getTime(), b = endOfDay(new Date()).getTime();
    return state.tasks.filter(t => taskHitDate(t, a, b) && !t.done).length;
  }
  if (id === 'next7') {
    const a = startOfDay(new Date()).getTime(), b = a + 7*86400000;
    return state.tasks.filter(t => taskHitDate(t, a, b) && !t.done).length;
  }
  if (id === 'noDate') return state.tasks.filter(t => !t.dueAt && !t.start && !t.done).length;
  if (id === 'completed') return state.tasks.filter(t => t.done).length;
  return 0;
}

// =========================================================
// ===== 日历 tab =====
// =========================================================
function renderCalendarTab(view) {
  if (ui.calMode === 'month') return renderMonthView(view);
  if (ui.calMode === 'week') return renderWeekView(view);
  return renderDayView(view);
}
function calendarFocusByDay() {
  const totals = new Map();
  for (const session of state.sessions || []) {
    if (!session.startedAt || !Number.isFinite(session.duration) || session.duration <= 0) continue;
    const day = startOfDay(new Date(session.startedAt)).getTime();
    totals.set(day, (totals.get(day) || 0) + session.duration);
  }
  return totals;
}
function calendarFocusLabel(ms) {
  const minutes = Math.floor(ms / 60000), h = Math.floor(minutes / 60), m = minutes % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

function tasksOnDay(dayMs) {
  const a = startOfDay(new Date(dayMs)).getTime();
  const b = a + 86400000;
  const showDone   = !state || !state.settings || state.settings.calShowDone   !== false;
  const showRepeat = !state || !state.settings || state.settings.calShowAllRepeat !== false;
  const today0 = startOfDay(new Date()).getTime();
  const out = [];
  for (const t of (state.tasks || [])) {
    if (t.archived) continue;
    // 按 occurrence 展开(覆盖重复任务的后续重复天)
    const occs = expandItemOccurrencesInDay(t, a, b);
    let occ = occs[0] || null;
    if (!occ && !t.start && t.dueAt != null && t.dueAt >= a && t.dueAt < b) {
      occ = { start: t.dueAt, schedule: null };
    }
    if (!occ) continue;
    const isRepeat = occ.schedule && occ.schedule.repeat && occ.schedule.repeat !== 'none';
    const occKey = occ._origStart != null ? occ._origStart : occ.start;
    const occDone = occ.schedule ? isOccDone(t, occ.schedule, occKey) : !!t.done;
    if (!showDone && occDone) continue;
    if (!showRepeat && isRepeat && a > today0) continue;
    out.push(t);
  }
  return out;
}

function renderMonthView(view) {
  const cursor = new Date(ui.calCursor);
  const today0 = startOfDay(new Date()).getTime();
  const sel0 = startOfDay(new Date(ui.calSelectedDay || today0)).getTime();
  // 连续周流:从 cursor 月份前 6 个月的第 1 周到后 6 个月最后 1 周
  const startMonth = startOfMonth(addMonths(cursor, -6));
  const endMonth = startOfMonth(addMonths(cursor, 7));
  const firstWeek = startOfWeek(startMonth);
  const lastWeek = startOfWeek(endMonth);
  const totalWeeks = Math.round((lastWeek - firstWeek) / (7*86400000));

  // 索引构建(尊重 calShowDone / calShowAllRepeat)
  // 对齐桌面:任务/事件都要按 schedule 展开重复 occurrence,覆盖每个 occurrence 覆盖的天
  const showDone   = !state.settings || state.settings.calShowDone   !== false;
  const showRepeat = !state.settings || state.settings.calShowAllRepeat !== false;
  const showFocus  = !state.settings || state.settings.calShowFocus  !== false;

  // dayMs → 该天的 pill 列表(只放真正的单日条目;多天 span 单独走 row-level ribbon overlay)
  // pill: { id, kind, title, color, done }
  const pillsByDay = new Map();
  const addPill = (dayMs, pill) => {
    if (!pillsByDay.has(dayMs)) pillsByDay.set(dayMs, []);
    pillsByDay.get(dayMs).push(pill);
  };
  // 多天 ribbon 收集(项目 / 跨日 task / 跨日 event)— 渲染时按周切片 + lane 分配,贴在 row 顶部
  // span: { id, kind, title, color, done, start: dayMs, end: dayMs(含末天) }
  const allSpans = [];
  const addSpan = (span) => { allSpans.push(span); };

  const rangeStart = firstWeek.getTime();
  const rangeEnd   = addDays(firstWeek, totalWeeks * 7).getTime();
  // 对每个 task/event 在视图范围内逐天 expand;单日塞 pillsByDay,跨日塞 allSpans(去重)
  function _expandAndBucket(item, kind) {
    if (kind === 'task' && item.archived) return;
    const seen = new Set();   // 同一个 occurrence 在每天的 expand 都会返回,要去重
    for (let dms = rangeStart; dms < rangeEnd; dms += 86400000) {
      const dayEnd = dms + 86400000;
      const occs = expandItemOccurrencesInDay(item, dms, dayEnd);
      for (const occ of occs) {
        let occDone = false;
        const occKey = occ._origStart != null ? occ._origStart : occ.start;
        if (kind === 'task') {
          occDone = (typeof isOccDone === 'function') ? isOccDone(item, occ.schedule, occKey) : !!item.done;
          if (!showDone && occDone) continue;
        }
        const isRepeat = occ.schedule && occ.schedule.repeat && occ.schedule.repeat !== 'none';
        if (!showRepeat && isRepeat && occ.start > today0 + 86400000 - 1) continue;
        const occStartDay = startOfDay(new Date(occ.start)).getTime();
        const occEndDay = startOfDay(new Date(occ.end - 1)).getTime();
        if (occStartDay === occEndDay) {
          // 单日 → cell-level pill
          addPill(dms, {
            id: item.id, kind,
            title: item.title || '(无标题)',
            color: colorOfCalItem(item) || 'var(--accent)',
            done: occDone,
          });
        } else {
          // 跨日 → row-level ribbon(去重:同 occStart 只加一次)
          const key = `${kind}:${item.id}:${occ.start}`;
          if (seen.has(key)) continue;
          seen.add(key);
          addSpan({
            id: item.id, kind,
            title: item.title || '(无标题)',
            color: colorOfCalItem(item) || 'var(--accent)',
            done: occDone,
            start: occStartDay,
            end: occEndDay,
          });
        }
      }
    }
  }
  for (const t of (state.tasks || [])) {
    _expandAndBucket(t, 'task');
    // dueAt-only 任务 → 单日 pill
    const hasSchedule = (Array.isArray(t.schedules) && t.schedules[0]) || t.start;
    if (!hasSchedule && t.dueAt && !t.archived) {
      if (!showDone && t.done) continue;
      const k = startOfDay(new Date(t.dueAt)).getTime();
      if (k < rangeStart || k >= rangeEnd) continue;
      addPill(k, {
        id: t.id, kind: 'task',
        title: t.title || '(无标题)',
        color: colorOfCalItem(t) || 'var(--accent)',
        done: !!t.done,
      });
    }
  }
  for (const ev of (state.events || [])) _expandAndBucket(ev, 'event');
  // 项目 dueStart/dueEnd → ribbon
  for (const proj of (state.projects || [])) {
    if (proj.archived) continue;
    if ((proj.kind || 'project') !== 'project') continue;
    if (!proj.dueStart && !proj.dueEnd) continue;
    const ps = startOfDay(new Date(proj.dueStart || proj.dueEnd)).getTime();
    const pe = startOfDay(new Date(proj.dueEnd   || proj.dueStart)).getTime();
    if (pe < rangeStart || ps >= rangeEnd) continue;
    if (ps === pe) {
      addPill(ps, {
        id: proj.id, kind: 'project',
        title: proj.name || '(无名项目)',
        color: proj.color || 'var(--accent)',
        done: false,
      });
    } else {
      addSpan({
        id: proj.id, kind: 'project',
        title: proj.name || '(无名项目)',
        color: proj.color || 'var(--accent)',
        done: false,
        start: ps, end: pe,
      });
    }
  }
  // 单日 pills 按 occStart / 类型排序(项目优先?— 先按 kind,再按色稳定)
  for (const arr of pillsByDay.values()) {
    arr.sort((a, b) => (a.kind || '').localeCompare(b.kind || '') || (a.title || '').localeCompare(b.title || ''));
  }
  // 按 start 升序排 allSpans,让 lane 分配稳定(同 lane 上的 ribbon 不会回头堆)
  allSpans.sort((a, b) => a.start - b.start || (b.end - a.start) - (a.end - a.start));

  // 计算某周里的 ribbon 切片 + lane 分配
  // 返回 { ribbons: [{ ..., startIdx 0-6, endIdx 0-6, isFirstWeek, isLastWeek, lane }], laneCount }
  function _ribbonsForWeek(weekStartMs) {
    const weekEndMs = weekStartMs + 7 * 86400000;
    const list = [];
    for (const s of allSpans) {
      const sEndExcl = s.end + 86400000;
      if (sEndExcl <= weekStartMs) continue;
      if (s.start >= weekEndMs) continue;
      const a = Math.max(s.start, weekStartMs);
      const b = Math.min(s.end, weekEndMs - 86400000);
      const startIdx = Math.round((a - weekStartMs) / 86400000);
      const endIdx   = Math.round((b - weekStartMs) / 86400000);
      list.push({
        ...s,
        startIdx, endIdx,
        isFirstWeek: s.start === a,
        isLastWeek:  s.end === b,
      });
    }
    list.sort((a, b) => a.startIdx - b.startIdx || (b.endIdx - b.startIdx) - (a.endIdx - a.startIdx));
    // Greedy lane:第一个空闲 lane(其上一条 ribbon 已经在 startIdx 前结束)
    const lanesEnd = []; // lanesEnd[i] = 该 lane 上一条 ribbon 的 endIdx
    for (const r of list) {
      let lane = 0;
      while (lane < lanesEnd.length && lanesEnd[lane] >= r.startIdx) lane++;
      r.lane = lane;
      lanesEnd[lane] = r.endIdx;
    }
    return { ribbons: list, laneCount: lanesEnd.length };
  }

  // sessByDay → 当日合计专注时长(ms)
  const sessByDay = showFocus ? calendarFocusByDay() : new Map();
  const _fmtMs = calendarFocusLabel;

  let weeksHtml = '';
  const RIBBON_H = 14;         // 单条 ribbon 高度(px)— 跟单日 chip 视觉接近
  const RIBBON_GAP = 2;        // ribbon 之间的间距(px)
  const NUM_AREA_H = 52;       // 日期区域(label + num + focus)预留高度,ribbon 起始 top — 给月初(有「5月」label)留足空间
  for (let w = 0; w < totalWeeks; w++) {
    const ws = addDays(firstWeek, w * 7);
    const weekStartMs = startOfDay(ws).getTime();
    const { ribbons, laneCount } = _ribbonsForWeek(weekStartMs);
    // ribbon 占用条带高度;cell-pills 用 margin-top 让出对应空间,这样 ribbon 落在「日期 → 单日 chip」之间
    const ribbonStripH = laneCount > 0 ? (laneCount * (RIBBON_H + RIBBON_GAP) + 2) : 0;
    // 渲染 ribbon overlay(绝对定位)— top = 日期区高度,落在日期下方
    const ribbonsHtml = ribbons.map(r => {
      const leftPct = (r.startIdx / 7) * 100;
      const widthPct = ((r.endIdx - r.startIdx + 1) / 7) * 100;
      const topPx = r.lane * (RIBBON_H + RIBBON_GAP);
      const rTL = r.isFirstWeek ? '4px' : '0';
      const rTR = r.isLastWeek  ? '4px' : '0';
      const labelHtml = r.isFirstWeek ? `<span class="cal-ribbon-label">${esc(r.title)}</span>` : '';
      return `<div class="cal-ribbon ${r.done?'done':''}" data-item-kind="${esc(r.kind)}" data-item-id="${esc(r.id)}"
        style="left:${leftPct}%;width:${widthPct}%;top:${topPx}px;height:${RIBBON_H}px;background:${esc(r.color)};border-top-left-radius:${rTL};border-bottom-left-radius:${rTL};border-top-right-radius:${rTR};border-bottom-right-radius:${rTR};"
        title="${esc(r.title)}">${labelHtml}</div>`;
    }).join('');

    let cells = '';
    for (let c = 0; c < 7; c++) {
      const d = addDays(ws, c);
      const dms = startOfDay(d).getTime();
      const isFirst = d.getDate() === 1;
      const isToday = dms === today0;
      const isSel = dms === sel0;
      const cellMonth = d.getFullYear() * 100 + d.getMonth();
      const pills = pillsByDay.get(dms) || [];
      const MAX_PILLS = 3;
      const pillsHtml = pills.slice(0, MAX_PILLS).map(p => {
        return `<div class="cal-cell-pill ${p.done?'done':''}" data-item-kind="${esc(p.kind)}" data-item-id="${esc(p.id)}" style="--pill-color:${esc(p.color)}" title="${esc(p.title)}">${esc(p.title)}</div>`;
      }).join('');
      const moreHtml = pills.length > MAX_PILLS
        ? `<div class="cal-cell-more">+${pills.length - MAX_PILLS}</div>`
        : '';
      const monthLabel = isFirst ? `<span class="cal-month-label">${d.getMonth()+1}月</span>` : '';
      const focusMs = sessByDay.get(dms) || 0;
      const focusHtml = focusMs > 0
        ? `<span class="cal-cell-focus">${_fmtMs(focusMs)}</span>`
        : '';
      cells += `<div class="cal-cell ${isToday?'today':''} ${isSel?'sel':''}" data-cal-day="${dms}" data-cell-month="${cellMonth}" data-cal-anchor-month="${isFirst ? cellMonth : ''}">
        <div class="cal-cell-num-wrap">
          ${monthLabel}
          <div class="cal-cell-num">${d.getDate()}</div>
          ${focusHtml}
        </div>
        <div class="cal-cell-pills">${pillsHtml}${moreHtml}</div>
      </div>`;
    }
    // row 不再 padding-top;改用 CSS var 让每个 cell-pills 自己 margin-top 让位
    // ribbon overlay 用绝对定位锚在 NUM_AREA_H 下方
    weeksHtml += `<div class="cal-week-row" style="--ribbon-strip-h:${ribbonStripH}px;">
      ${cells}
      ${ribbonsHtml ? `<div class="cal-week-ribbons" style="top:${NUM_AREA_H}px;height:${ribbonStripH}px;">${ribbonsHtml}</div>` : ''}
    </div>`;
  }

  view.innerHTML = `
    <div class="cal-month-flow">
      <div class="cal-weekhead">
        ${'一二三四五六日'.split('').map(w => `<div class="cal-weekhead-cell">${w}</div>`).join('')}
      </div>
      <div class="cal-flow-grid" id="cal-flow-grid">
        <svg class="cal-month-card" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="none">
          <defs>
            <filter id="cal-card-shadow" x="-30%" y="-30%" width="160%" height="160%">
              <feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#000" flood-opacity="0.06"/>
              <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.12"/>
            </filter>
          </defs>
          <path d="" filter="url(#cal-card-shadow)"/>
        </svg>
        ${weeksHtml}
      </div>
      <div class="cal-day-detail" id="cal-day-detail"></div>
    </div>`;

  // 滚到 cursor 月份的位置
  const cursorMonthEl = view.querySelector(`[data-cal-anchor-month="${cursor.getFullYear()*100+cursor.getMonth()}"]`);
  if (cursorMonthEl) {
    requestAnimationFrame(() => {
      const row = cursorMonthEl.closest('.cal-week-row');
      if (row) row.scrollIntoView({ block: 'start' });
    });
  }

  // 滚动监听:更新 topbar 当前月份 + 当前月描边框
  const grid = view.querySelector('#cal-flow-grid');
  applyActiveMonth(grid, cursor.getFullYear()*100 + cursor.getMonth());

  // 绑定日格点击(grid 提前定义,这里能访问)
  view.querySelectorAll('[data-cal-day]').forEach(c => {
    c.addEventListener('click', () => {
      if (_calDragCreating) return; // 拖拽刚结束的 ghost click,忽略
      const dms = +c.dataset.calDay;
      ui.calSelectedDay = dms;
      ui.calCursor = dms;
      saveUI();
      view.querySelectorAll('.cal-cell.sel').forEach(el => el.classList.remove('sel'));
      c.classList.add('sel');
      if (c.dataset.cellMonth) applyActiveMonth(grid, +c.dataset.cellMonth);
      renderCalDayDetail();
      renderTopbar();
    });
  });

  // 点任务条 / 项目条 / 单日 chip → 直接打开对应详情。
  // 之前月视图只有「整格选日」,条目本身没有 id 也没有 handler,所以点任务条打不开详情。
  // 跟周/日视图 pill 点击对齐:task→详情 sheet;event→事件详情;project→跳到该项目任务视图。
  const _openCalItemDetail = (kind, id) => {
    if (!id) return;
    if (kind === 'task') {
      try { openTaskDetail(id); }
      catch (err) { showToast('打开任务详情失败: ' + (err && err.message || err)); }
    } else if (kind === 'event') {
      openEventDetail(id);
    } else if (kind === 'project') {
      const p = (state.projects || []).find(x => x.id === id);
      if (!p) { showToast('该项目已被删除'); return; }
      ui.tab = 'tasks';
      ui.selectedKind = 'project';
      ui.selectedId = id;
      saveUI();
      renderAll();
    }
  };
  view.querySelectorAll('.cal-ribbon[data-item-id], .cal-cell-pill[data-item-id]').forEach(el => {
    el.addEventListener('click', (e) => {
      if (_calDragCreating) return;   // 拖拽刚结束的 ghost click,忽略
      e.stopPropagation();            // 别冒到 cell 只选日,而是直接开条目详情
      _openCalItemDetail(el.dataset.itemKind, el.dataset.itemId);
    });
  });

  let scrollT = null;
  view.addEventListener('scroll', () => {
    // 滚动期间立即淡出阴影
    const cardEl = grid.querySelector('.cal-month-card');
    if (cardEl) cardEl.style.opacity = '0';
    clearTimeout(scrollT);
    scrollT = setTimeout(() => {
      const rows = grid.querySelectorAll('.cal-week-row');
      const viewMid = view.scrollTop + view.clientHeight / 2;
      let bestRow = null, bestDelta = Infinity;
      rows.forEach(r => {
        const rowMid = r.offsetTop + r.offsetHeight / 2;
        const d = Math.abs(rowMid - viewMid);
        if (d < bestDelta) { bestDelta = d; bestRow = r; }
      });
      if (bestRow) {
        const midCell = bestRow.querySelectorAll('.cal-cell')[3];
        const firstCell = bestRow.querySelector('.cal-cell');
        const ref = midCell || firstCell;
        if (ref) {
          const mid = new Date(+ref.dataset.calDay);
          const activeKey = mid.getFullYear()*100 + mid.getMonth();
          applyActiveMonth(grid, activeKey);
          // 滚动停止后总是淡入(即使月份未变)
          if (cardEl) cardEl.style.opacity = '1';
          const newCursor = mid.getTime();
          if (Math.abs(newCursor - ui.calCursor) > 2*86400000) {
            ui.calCursor = newCursor;
            saveUI();
            renderTopbar();
          }
        }
      }
    }, 80);
  }, { passive: true });

  renderCalDayDetail();
  bindCalendarGestures(view);
  bindMonthDragCreate(grid);
}

// 月视图:长按某日 → 拖动到另一日 → 弹新建任务浮窗(预填日期范围)
function bindMonthDragCreate(grid) {
  if (!grid) return;
  let startCell = null, endCell = null;
  let sx = 0, sy = 0;
  let longPressTimer = null;
  let dragging = false;
  const LONG_PRESS_MS = 400;
  const MOVE_CANCEL_PX = 10;

  function clearHighlight() {
    grid.querySelectorAll('.cal-cell.dragging-from, .cal-cell.in-range').forEach(el => {
      el.classList.remove('dragging-from', 'in-range');
    });
  }
  function applyHighlight() {
    if (!startCell) return;
    const a = +startCell.dataset.calDay;
    const b = +(endCell || startCell).dataset.calDay;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    grid.querySelectorAll('.cal-cell[data-cal-day]').forEach(el => {
      const d = +el.dataset.calDay;
      el.classList.toggle('in-range', d >= lo && d <= hi);
      el.classList.toggle('dragging-from', el === startCell);
    });
  }
  function onTouchStart(e) {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const cell = (t.target instanceof Element) && t.target.closest('[data-cal-day]');
    if (!cell || !grid.contains(cell)) return;
    sx = t.clientX; sy = t.clientY;
    startCell = cell; endCell = cell;
    clearTimeout(longPressTimer);
    longPressTimer = setTimeout(() => {
      dragging = true;
      _calDragCreating = true;
      try { navigator.vibrate && navigator.vibrate(15); } catch (_) {}
      applyHighlight();
    }, LONG_PRESS_MS);
  }
  function onTouchMove(e) {
    if (!startCell) return;
    const t = e.touches[0];
    if (!dragging) {
      // 长按未触发就移动 → 当作普通滚动/滑动,取消长按
      if (Math.hypot(t.clientX - sx, t.clientY - sy) > MOVE_CANCEL_PX) {
        clearTimeout(longPressTimer);
        startCell = null;
      }
      return;
    }
    // 拖拽中 — 阻止页面滚动,跟踪手指下方的 cell
    e.preventDefault();
    const elem = document.elementFromPoint(t.clientX, t.clientY);
    const cell = elem && elem.closest && elem.closest('[data-cal-day]');
    if (cell && grid.contains(cell) && cell !== endCell) {
      endCell = cell;
      applyHighlight();
    }
  }
  function onTouchEnd() {
    clearTimeout(longPressTimer);
    if (dragging && startCell) {
      const a = +startCell.dataset.calDay;
      const b = +(endCell || startCell).dataset.calDay;
      const lo = Math.min(a, b), hi = Math.max(a, b);
      clearHighlight();
      // 先复位,延迟开 sheet 避免 ghost click
      const s = startCell;
      startCell = null; endCell = null; dragging = false;
      setTimeout(() => {
        _calDragCreating = false;
        openCreateTaskSheet({ startDay: lo, endDay: hi });
      }, 0);
      return;
    }
    startCell = null; endCell = null; dragging = false;
  }
  function onTouchCancel() {
    clearTimeout(longPressTimer);
    clearHighlight();
    startCell = null; endCell = null; dragging = false;
    _calDragCreating = false;
  }

  grid.addEventListener('touchstart', onTouchStart, { passive: true });
  grid.addEventListener('touchmove',  onTouchMove,  { passive: false });
  grid.addEventListener('touchend',   onTouchEnd,   { passive: true });
  grid.addEventListener('touchcancel',onTouchCancel,{ passive: true });
}
let _calDragCreating = false;

// 给当前月生成一个整体 polygon,通过 clip-path 应用到 .cal-month-card 浮层上
function applyActiveMonth(grid, activeMonthKey) {
  if (!grid) return;
  if (grid.dataset.activeMonth === String(activeMonthKey)) return;
  grid.dataset.activeMonth = String(activeMonthKey);

  // 维护 in-active-month 标记(供 sel/today 等其他样式判断)
  grid.querySelectorAll('.cal-cell').forEach(cell => {
    cell.classList.toggle('in-active-month', +cell.dataset.cellMonth === activeMonthKey);
  });

  const card = grid.querySelector('.cal-month-card');
  if (!card) return;
  const activeCells = grid.querySelectorAll(`.cal-cell[data-cell-month="${activeMonthKey}"]`);
  if (!activeCells.length) {
    card.style.display = 'none';
    return;
  }
  card.style.display = '';

  // 按行聚合 active cells:每行 (top, bottom, left, right)
  const gridRect = grid.getBoundingClientRect();
  const rowMap = new Map();
  activeCells.forEach(c => {
    const r = c.getBoundingClientRect();
    const key = Math.round(r.top - gridRect.top);
    if (!rowMap.has(key)) {
      rowMap.set(key, {
        top: r.top - gridRect.top,
        bottom: r.bottom - gridRect.top,
        left: Infinity,
        right: -Infinity
      });
    }
    const row = rowMap.get(key);
    row.left = Math.min(row.left, r.left - gridRect.left);
    row.right = Math.max(row.right, r.right - gridRect.left);
  });
  const rows = [...rowMap.values()].sort((a, b) => a.top - b.top);

  // 顺时针构建 polygon 顶点
  const pts = [];
  pts.push([rows[0].left, rows[0].top]);
  pts.push([rows[0].right, rows[0].top]);
  for (let i = 0; i < rows.length - 1; i++) {
    if (rows[i+1].right !== rows[i].right) {
      pts.push([rows[i].right, rows[i].bottom]);
      pts.push([rows[i+1].right, rows[i].bottom]);
    }
  }
  const last = rows[rows.length - 1];
  pts.push([last.right, last.bottom]);
  pts.push([last.left, last.bottom]);
  for (let i = rows.length - 1; i > 0; i--) {
    if (rows[i-1].left !== rows[i].left) {
      pts.push([rows[i].left, rows[i].top]);
      pts.push([rows[i-1].left, rows[i].top]);
    }
  }

  // 将 polygon 顶点转成带圆角的 SVG path(凸角加 14px 圆弧,凹角保持直角)
  const path = card.querySelector('path');
  if (path) path.setAttribute('d', buildRoundedPolygonPath(pts, 14));
  card.style.opacity = '1';
}

function buildRoundedPolygonPath(pts, radius) {
  const n = pts.length;
  const cmds = [];
  for (let i = 0; i < n; i++) {
    const cur = pts[i];
    const prev = pts[(i + n - 1) % n];
    const next = pts[(i + 1) % n];
    const dxIn = cur[0] - prev[0], dyIn = cur[1] - prev[1];
    const dxOut = next[0] - cur[0], dyOut = next[1] - cur[1];
    // 屏幕坐标(Y 朝下),顺时针 polygon:cross > 0 → 凸角
    const cross = dxIn * dyOut - dyIn * dxOut;
    const isConvex = cross > 0;
    if (!isConvex) {
      cmds.push((i === 0 ? 'M' : 'L') + ` ${cur[0].toFixed(2)} ${cur[1].toFixed(2)}`);
      continue;
    }
    const lenIn = Math.hypot(dxIn, dyIn);
    const lenOut = Math.hypot(dxOut, dyOut);
    const r = Math.min(radius, lenIn / 2, lenOut / 2);
    const bx = cur[0] - (dxIn / lenIn) * r;
    const by = cur[1] - (dyIn / lenIn) * r;
    const ax = cur[0] + (dxOut / lenOut) * r;
    const ay = cur[1] + (dyOut / lenOut) * r;
    cmds.push((i === 0 ? 'M' : 'L') + ` ${bx.toFixed(2)} ${by.toFixed(2)}`);
    cmds.push(`A ${r} ${r} 0 0 1 ${ax.toFixed(2)} ${ay.toFixed(2)}`);
  }
  cmds.push('Z');
  return cmds.join(' ');
}

function renderCalDayDetail() {
  const det = $('cal-day-detail');
  if (!det) return;
  const sel0 = startOfDay(new Date(ui.calSelectedDay || Date.now())).getTime();
  const tks = tasksOnDay(sel0);
  const dt = new Date(sel0);
  det.innerHTML = `
    <div class="section-title">${dt.getMonth()+1} 月 ${dt.getDate()} 日(${'日一二三四五六'[dt.getDay()]})· ${tks.length} 条</div>
    ${tks.length
      ? `<div class="card-list">${tks.map(taskCardHtml).join('')}</div>`
      : `<div class="empty" style="padding:20px;">这天没有任务</div>`}
  `;
  bindTaskCards(det);
}

// ===== Schedule 展开(简化版,对齐桌面 expandScheduleInRange)=====
// 把一个 item(task/event)在 [dayStart, dayEnd) 内的所有 occurrence 展开
// 支持 repeat: 'none'/'daily'/'weekly'/'monthly'/'workday';不识别的当 'none'
function expandItemOccurrencesInDay(item, dayStart, dayEnd) {
  const sched = (Array.isArray(item.schedules) && item.schedules[0])
    || (item.start ? { start: item.start, end: item.end || null, allDay: !!item.allDay, repeat: 'none' } : null);
  if (!sched || !sched.start) return [];
  // 多 schedule (例如 ctrl-drag 分裂后) — 遍历所有, 不只第一个
  const allSchedules = (Array.isArray(item.schedules) && item.schedules.length)
    ? item.schedules : [sched];
  const out = [];

  for (const s of allSchedules) {
    if (!s || !s.start) continue;
    const dur = (s.end && s.end > s.start) ? (s.end - s.start) : 0;
    const repeat = s.repeat || 'none';
    const allDay = !!s.allDay;
    const skipSet = new Set(s.skippedOccurrences || []);
    const overrides = (s.occurrenceOverrides && typeof s.occurrenceOverrides === 'object') ? s.occurrenceOverrides : null;

    // 把 origStart 推入 out, 应用 override/skip/endDate
    const pushOcc = (origStart) => {
      if (skipSet.has(origStart)) return;
      if (typeof s.endDate === 'number' && origStart > s.endDate) return;
      let instStart = origStart;
      let instEnd = origStart + (dur || 30 * 60000);
      if (overrides && overrides[origStart]) {
        const ovr = overrides[origStart];
        if (typeof ovr.start === 'number') instStart = ovr.start;
        if (typeof ovr.end === 'number') instEnd = ovr.end;
      }
      // 范围相交检查 (visual times)
      if (instEnd <= dayStart || instStart >= dayEnd) return;
      out.push({ start: instStart, end: instEnd, allDay, schedule: s, _origStart: origStart });
    };

    if (repeat === 'none') {
      pushOcc(s.start);
    } else {
      // 也展开此前开始但延续到今天的周期，跨午夜不能丢掉第二天的一截。
      const anchorD = new Date(s.start);
      const firstDay = Math.max(startOfDay(anchorD).getTime(), startOfDay(new Date(dayStart - dur)).getTime());
      for (let dayD = new Date(firstDay); dayD.getTime() < dayEnd; dayD = addDays(dayD, 1)) {
        const occ = new Date(dayD);
        occ.setHours(anchorD.getHours(), anchorD.getMinutes(), 0, 0);
        if (occ.getTime() < s.start) continue;
        const dow = dayD.getDay();
        let hit;
        if (repeat === 'daily')   hit = true;
        else if (repeat === 'weekly')  hit = (anchorD.getDay() === dow);
        else if (repeat === 'monthly') hit = (anchorD.getDate() === dayD.getDate());
        else if (repeat === 'workday') hit = (dow !== 0 && dow !== 6);
        else if (repeat === 'every-n-days') {
          const n = Math.max(1, Math.min(365, parseInt(s.repeatN, 10) || 2));
          const anchorDay = startOfDay(new Date(s.start)).getTime();
          const diff = Math.round((dayD.getTime() - anchorDay) / 86400000);
          hit = (diff >= 0) && (diff % n === 0);
        }
        else if (repeat === 'weekdays') {
          const set = new Set((Array.isArray(s.weekdays) ? s.weekdays : []).map(n => +n));
          hit = set.has(dow);
        }
        else hit = false;
        if (hit) pushOcc(occ.getTime());
      }
    }

    // override 单独再过一遍: 处理"原 occurrence 在别的日子, 被 override 拖到 dayStart..dayEnd"
    if (overrides) {
      for (const origStartStr of Object.keys(overrides)) {
        const origStart = parseInt(origStartStr, 10);
        if (!Number.isFinite(origStart)) continue;
        if (skipSet.has(origStart)) continue;
        if (typeof s.endDate === 'number' && origStart > s.endDate) continue;
        const ovr = overrides[origStartStr];
        const dur2 = (s.end && s.end > s.start) ? (s.end - s.start) : 0;
        const origEnd = origStart + (dur2 || 30 * 60000);
        // 已被上面 pushOcc 覆盖 (origStart 落在 dayStart..dayEnd) → 跳过避免重复
        if (origEnd > dayStart && origStart < dayEnd) continue;
        const instStart = typeof ovr.start === 'number' ? ovr.start : origStart;
        const instEnd   = typeof ovr.end   === 'number' ? ovr.end   : origEnd;
        if (instEnd <= dayStart || instStart >= dayEnd) continue;
        out.push({ start: instStart, end: instEnd, allDay: !!s.allDay, schedule: s, _origStart: origStart });
      }
    }
  }
  return out;
}
// 全天任务是否落在某天 — 支持重复展开 / 多天 range / dueAt-only;命中返回 {done},否则 null
// 修复:旧版用 taskHitDate 只看原始 start,重复的全天任务在后续重复天不显示
function allDayTaskOnDay(t, dStart) {
  if (!t || t.archived) return null;
  const dEnd = dStart + 86400000;
  const occs = expandItemOccurrencesInDay(t, dStart, dEnd);
  for (const o of occs) {
    if (o.allDay) {
      const occKey = o._origStart != null ? o._origStart : o.start;
      return { done: isOccDone(t, o.schedule, occKey) };
    }
  }
  if (!t.start && t.dueAt != null && t.dueAt >= dStart && t.dueAt < dEnd) {
    return { done: !!t.done };
  }
  return null;
}
// 事件作为顶部 banner 条是否落在某天 — 支持重复展开 + 多天 range(对齐 task 的 allDayTaskOnDay)。
// 修复:周/日视图原来直接用 ev.start/ev.end,重复事件只在首次那天显示,后续重复天不出现。
function bannerEventOnDay(ev, dStart) {
  if (!ev || !ev.start) return null;
  const dEnd = dStart + 86400000;
  const occs = expandItemOccurrencesInDay(ev, dStart, dEnd);
  for (const o of occs) {
    const isMultiDay = startOfDay(new Date(o.start)).getTime() !== startOfDay(new Date(o.end - 1)).getTime();
    if (o.allDay || isMultiDay) return { occ: o };   // 全天 或 跨日 → 进 banner;单日带时间走时间轴
  }
  return null;
}
function _isRecurringTask(t) {
  return Array.isArray(t.schedules) && t.schedules.some(s => s && s.repeat && s.repeat !== 'none');
}
// 重复任务下一个未完成 occurrence 的开始时刻(过期/今天/未来),没有则 null
function _nextPendingOccurrence(t) {
  const schedules = (t.schedules || []).filter(s => s && s.start);
  if (!schedules.length) return null;
  const completed = new Set(Array.isArray(t.completedOccurrences) ? t.completedOccurrences : []);
  const today = new Date();
  let bestTs = null;
  for (const s of schedules) {
    let occ = new Date(s.start);
    if (s.repeat === 'workday' && (occ.getDay() === 0 || occ.getDay() === 6)) {
      do { occ.setDate(occ.getDate() + 1); } while (occ.getDay() === 0 || occ.getDay() === 6);
    }
    let safety = 5000;
    while (safety-- > 0) {
      const ts = occ.getTime();
      if (typeof s.endDate === 'number' && ts > s.endDate) break;
      if (!completed.has(ts) && !(s.skippedOccurrences || []).includes(ts)) {
        if (bestTs == null || ts < bestTs) bestTs = ts;
        break;
      }
      // 找下一个 occurrence
      const next = new Date(occ);
      const r = s.repeat;
      if (r === 'daily') next.setDate(next.getDate() + 1);
      else if (r === 'weekly') next.setDate(next.getDate() + 7);
      else if (r === 'monthly') next.setMonth(next.getMonth() + 1);
      else if (r === 'workday') {
        do { next.setDate(next.getDate() + 1); } while (next.getDay() === 0 || next.getDay() === 6);
      } else if (r === 'every-n-days') {
        next.setDate(next.getDate() + Math.max(1, Math.min(365, parseInt(s.repeatN, 10) || 2)));
      } else if (r === 'weekdays' && s.weekdays?.length) {
        do { next.setDate(next.getDate() + 1); } while (!s.weekdays.map(Number).includes(next.getDay()));
      } else break;
      occ = next;
      // 防 forever 循环
      if (occ.getTime() - new Date().getTime() > 365 * 86400000 * 5) break;
    }
  }
  return bestTs;
}
// 每周指定天 label: weekdays=[1,3,5] → "每周一三五" (周一→周日 顺序)
function _formatWeekdaysLabel(weekdays) {
  if (!Array.isArray(weekdays) || !weekdays.length) return '每周?';
  const chars = '日一二三四五六';
  const order = [1, 2, 3, 4, 5, 6, 0];
  const set = new Set(weekdays.map(n => +n));
  let s = '';
  for (const d of order) if (set.has(d)) s += chars[d];
  return '每周' + s;
}
function _repeatLabelOfSched(s) {
  if (!s.repeat || s.repeat === 'none') return '';
  if (s.repeat === 'daily')   return '每天';
  if (s.repeat === 'weekly')  return '每周';
  if (s.repeat === 'monthly') return '每月';
  if (s.repeat === 'workday') return '工作日';
  if (s.repeat === 'every-n-days') return `每${parseInt(s.repeatN, 10) || 2}天`;
  if (s.repeat === 'weekdays') return _formatWeekdaysLabel(s.weekdays);
  return s.repeat;
}
function fmtSchedule(s) {
  if (!s || !s.start) return '';
  const d = new Date(s.start);
  const pad = n => String(n).padStart(2, '0');
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  const repL = _repeatLabelOfSched(s);
  const repeatLabel = repL ? ` · ${repL}` : '';
  if (s.allDay) return `${dateStr}${repeatLabel}`;
  const startTime = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (s.end && s.end > s.start) {
    const e = new Date(s.end);
    const sameDay = e.getFullYear() === d.getFullYear() && e.getMonth() === d.getMonth() && e.getDate() === d.getDate();
    const endTime = `${pad(e.getHours())}:${pad(e.getMinutes())}`;
    return sameDay
      ? `${dateStr} ${startTime}-${endTime}${repeatLabel}`
      : `${dateStr} ${startTime} → ${e.getMonth()+1}/${e.getDate()} ${endTime}${repeatLabel}`;
  }
  return `${dateStr} ${startTime}${repeatLabel}`;
}
function fmtHuman(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

function isOccDone(item, schedule, occStart) {
  // 重复任务:完全忽略全局 item.done(老数据 / 误操作可能让它残留 true),只看 occurrence-level 完成
  const isRecurring = schedule && schedule.repeat && schedule.repeat !== 'none';
  if (isRecurring) {
    return Array.isArray(item.completedOccurrences) && item.completedOccurrences.includes(occStart);
  }
  return !!item.done;
}
function toggleOccurrenceDone(item, schedule, occStart) {
  const isRecurring = schedule && schedule.repeat && schedule.repeat !== 'none';
  if (!isRecurring) {
    item.done = !item.done;
    item.doneAt = item.done ? Date.now() : null;
    if (item.done) _playCompletionSoundM();
  } else {
    if (!Array.isArray(item.completedOccurrences)) item.completedOccurrences = [];
    const idx = item.completedOccurrences.indexOf(occStart);
    if (idx >= 0) {
      // 取消已完成的 occurrence —— 不动 subtasks(用户可能想看回上次到哪)
      item.completedOccurrences.splice(idx, 1);
    } else {
      // 完成本次 → 推进到下一次 occurrence,**重置子任务**(对齐 TickTick/Todoist:
      // 子任务的勾选属于当次出现,新一次出现应当从未勾选开始)
      _playCompletionSoundM();
      item.completedOccurrences.push(occStart);
      item.completedOccurrences.sort((a, b) => a - b);
      const now = Date.now();
      // legacy 行内 subtasks
      if (Array.isArray(item.subtasks)) {
        item.subtasks.forEach(s => {
          if (s.done) { s.done = false; s.doneAt = null; }
        });
      }
      // 通过 parentTaskId 挂的真任务子任务
      if (typeof state !== 'undefined' && Array.isArray(state.tasks)) {
        state.tasks.forEach(c => {
          if (c.parentTaskId === item.id && c.done) {
            c.done = false;
            c.doneAt = null;
            c.updatedAt = now;
          }
        });
      }
    }
  }
  item.updatedAt = Date.now();
}

// 同项目相邻 session 合并(对齐桌面 _mergeAdjacentSessions)
// 间隔判断用 startedAt + duration(纯专注时间结束),不用 endedAt(后者含暂停)
function mergeAdjacentSessions(sessions, gapMs) {
  if (!sessions.length) return [];
  const focusEndOf = (s) => s.startedAt + (s.duration || 0);
  const groups = new Map();
  for (const s of sessions) {
    if (!s.projectId) continue;
    if (!groups.has(s.projectId)) groups.set(s.projectId, []);
    groups.get(s.projectId).push(s);
  }
  const out = [];
  for (const [, list] of groups) {
    list.sort((a, b) => a.startedAt - b.startedAt);
    let cur = null;
    for (const s of list) {
      if (cur && s.startedAt - cur._lastFocusEnd <= gapMs) {
        cur.endedAt = Math.max(cur.endedAt || 0, s.endedAt || focusEndOf(s));
        cur.duration = (cur.duration || 0) + (s.duration || 0);
        cur._sessions.push(s);
        cur._mergedCount = cur._sessions.length;
        cur._lastFocusEnd = focusEndOf(s);
        if (cur.taskId !== s.taskId) cur.taskId = null;
      } else {
        cur = { ...s, _mergedCount: 1, _sessions: [s], _lastFocusEnd: focusEndOf(s) };
        out.push(cur);
      }
    }
  }
  return out;
}

// =========================================================
// ===== 计划模式 (Plan Mode) =====
// state.settings.planMode (bool): 开启后, 日历进入"规划"模式 —
//   1) 未完成任务渲染为虚线浅色框 (代表"打算做的")
//   2) 显示日程模板配色段在时间刻度上 (代表"日常节奏")
//   3) 更多菜单中显示"日程模板规划"入口
// state.dayTemplates: [{ id, name, color, icon: 'lib:<id>', blocks: [{ id, startMin, endMin, name, color? }] }]
//   blocks 用分钟数 0..1440, 必须不重叠, 按 startMin 升序; 颜色为空时继承模板色
// state.dayTemplateAssignments: { '0': tplId, '1': tplId, ..., '6': tplId }
//   key 是周中的 dow 索引 (周一=0, 周日=6) — 与 startOfWeek 周一首日 / week head '一二三...日' 一致
// =========================================================
function _isPlanMode() { return !!(state && state.settings && state.settings.planMode); }
function _ensurePlanState() {
  if (!state.settings) state.settings = {};
  if (!Array.isArray(state.dayTemplates)) state.dayTemplates = [];
  if (!state.dayTemplateAssignments || typeof state.dayTemplateAssignments !== 'object') {
    state.dayTemplateAssignments = {};
  }
}
function _dayTemplateForDay(dayMs) {
  _ensurePlanState();
  // 与 startOfWeek (周一为首日) 对齐: 周一=0, 周日=6
  const dow = (new Date(dayMs).getDay() + 6) % 7;
  const tplId = state.dayTemplateAssignments[String(dow)];
  if (!tplId) return null;
  return state.dayTemplates.find(t => t.id === tplId) || null;
}
function _dayTemplateById(id) {
  _ensurePlanState();
  return state.dayTemplates.find(t => t.id === id) || null;
}
// 默认色板 (与项目编辑共用)
const _PLAN_PRESET_COLORS = ['#FF6B6B','#FFB86B','#FFD93D','#6BCB77','#4D96FF','#9B5DE5','#FF6FB5','#888888'];
const _PLAN_WEEKDAYS = ['周一','周二','周三','周四','周五','周六','周日'];

// 与桌面端 collectAllTags 等价 — reg 表 + 任务/项目/事件/dayTemplates 出现过的 tag
function _planCollectAllTags() {
  const reg = ((state && state.settings && state.settings.tags) || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const seen = new Set(reg.map(t => t.name));
  const out  = reg.map(t => t.name);
  for (const t of (state.tasks    || [])) for (const tg of (t.tags || [])) if (!seen.has(tg)) { seen.add(tg); out.push(tg); }
  for (const p of (state.projects || [])) for (const tg of (p.tags || [])) if (!seen.has(tg)) { seen.add(tg); out.push(tg); }
  for (const p of (state.projects || [])) for (const tg of (p.workTags || [])) if (!seen.has(tg)) { seen.add(tg); out.push(tg); }
  for (const ev of (state.events  || [])) for (const tg of (ev.tags || [])) if (!seen.has(tg)) { seen.add(tg); out.push(tg); }
  for (const dt of (state.dayTemplates || [])) for (const b of (dt.blocks || [])) for (const tg of (b.tags || [])) if (!seen.has(tg)) { seen.add(tg); out.push(tg); }
  return out;
}
function _planEnsureTagRegistered(name) {
  if (!name) return false;
  if (!state.settings) state.settings = {};
  if (!Array.isArray(state.settings.tags)) state.settings.tags = [];
  if (state.settings.tags.find(t => t.name === name)) return false;
  const maxOrder = state.settings.tags.length ? Math.max(...state.settings.tags.map(t => t.order || 0)) : 0;
  state.settings.tags.push({ name, color: '', order: maxOrder + 100 });
  return true;
}
// 周时长统计 (同桌面 _planWeeklyTagStats) — 加 tagDays / untaggedDays 让日均按 per-tag 出现天数算
function _planWeeklyTagStats() {
  _ensurePlanState();
  const assigns = state.dayTemplateAssignments || {};
  const tagMinutes = new Map();
  const tagDays = new Map();
  let untaggedMinutes = 0;
  let untaggedDays = 0;
  let assignedDays = 0;
  for (let dow = 0; dow < 7; dow++) {
    const tplId = assigns[String(dow)];
    if (!tplId) continue;
    const tpl = _dayTemplateById(tplId);
    if (!tpl || !Array.isArray(tpl.blocks)) continue;
    assignedDays++;
    const dayTags = new Set();
    let dayHadUntagged = false;
    for (const b of tpl.blocks) {
      const dur = Math.max(0, (b.endMin || 0) - (b.startMin || 0));
      if (!dur) continue;
      const tags = Array.isArray(b.tags) ? b.tags : [];
      if (!tags.length) { untaggedMinutes += dur; dayHadUntagged = true; continue; }
      for (const tg of tags) {
        tagMinutes.set(tg, (tagMinutes.get(tg) || 0) + dur);
        dayTags.add(tg);
      }
    }
    for (const tg of dayTags) tagDays.set(tg, (tagDays.get(tg) || 0) + 1);
    if (dayHadUntagged) untaggedDays++;
  }
  return { totalAssignedDays: assignedDays, tagMinutes, tagDays, untaggedMinutes, untaggedDays };
}
function _planFmtMinutesHM(mn) {
  const h = Math.floor(mn / 60), m = Math.round(mn % 60);
  if (h && m) return `${h}h${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

// 通用色板 — 优先用用户在桌面设的 active palette, 没有 fallback 到 preset
function _planActivePaletteColors() {
  if (!state || !state.settings) return _PLAN_PRESET_COLORS.slice();
  const pals = Array.isArray(state.settings.palettes) ? state.settings.palettes : [];
  if (!pals.length) return _PLAN_PRESET_COLORS.slice();
  const apId = state.settings.activePaletteId;
  const ap = pals.find(p => p.id === apId) || pals[0];
  return (ap && Array.isArray(ap.colors) && ap.colors.length) ? ap.colors.slice() : _PLAN_PRESET_COLORS.slice();
}
// 给单选 swatch 列表 + 原生 HSV picker 入口的统一 HTML
// opts: { currentColor, action (data-action 属性值), allowNone (bool), nativeId (color input id) }
function _planSwatchesHtml({ currentColor, action, allowNone, nativeId }) {
  const cols = _planActivePaletteColors();
  const cur = (currentColor || '').toLowerCase();
  let html = '';
  if (allowNone) {
    html += `<button class="ep-color-swatch ${!currentColor?'active':''}" data-${action}="" title="继承模板色" style="background:transparent;border:1px dashed var(--border-soft);">×</button>`;
  }
  for (const c of cols) {
    const active = cur === c.toLowerCase() ? 'active' : '';
    html += `<button class="ep-color-swatch ${active}" data-${action}="${esc(c)}" style="background:${esc(c)};" title="${esc(c)}"></button>`;
  }
  // 原生颜色选择器 — iOS / Android 系统 picker, 跟其它 mobile 场景一致
  html += `<label class="ep-color-native-wrap" title="自定义">
    <input type="color" id="${esc(nativeId)}" value="${esc(currentColor || '#7eb6e8')}" data-${action}-native="1">
    <span class="ep-color-native-label">+</span>
  </label>`;
  return html;
}

// ===== 时间轴块描述符(对齐桌面 _renderColumnBlocks)— 含 sessions / events / tasks =====
// 一天范围内取所有"时间块"(非全天的)
function dayTimedBlockDescs(dayStartMs) {
  const dayEnd = dayStartMs + 86400000;
  const descs = [];
  const showDone   = !state.settings || state.settings.calShowDone   !== false;
  const showFocus  = !state.settings || state.settings.calShowFocus  !== false;
  const showRepeat = !state.settings || state.settings.calShowAllRepeat !== false;
  const today0 = startOfDay(new Date()).getTime();

  // sessions(已完成的专注)— 同项目相邻段按用户设的合并间隔合并
  if (showFocus) {
    // 对齐桌面 renderDayGrid:**按 startedAt 的日**归属,不用 [startedAt, endedAt] range overlap
    // 否则 endedAt 错乱(session 没正常 finalize,被推到几小时/几天后)的脏数据会污染好几天
    const daySessions = (state.sessions || []).filter(s => {
      if (!s.startedAt || !s.duration || !s.projectId) return false;
      return s.startedAt >= dayStartMs && s.startedAt < dayEnd;
    });
    const gapMin = (state.settings && typeof state.settings.calMergeGapMin === 'number')
      ? state.settings.calMergeGapMin : 15;
    const merged = mergeAdjacentSessions(daySessions, gapMin * 60 * 1000);
    for (const m of merged) {
      const a = m.startedAt;
      // 块宽度用「真专注时长」(startedAt + duration),**不用 endedAt** — endedAt 含暂停 / 异常拉伸,会让一个 1 分钟 session 视觉上拉到 6 小时
      const b = m.startedAt + (m.duration || 0);
      if (b <= dayStartMs || a >= dayEnd) continue;
      const proj = state.projects.find(p => p.id === m.projectId);
      const tk   = m.taskId ? state.tasks.find(t => t.id === m.taskId) : null;
      const merged2 = m._mergedCount > 1;
      descs.push({
        kind: 'session',
        start: Math.max(a, dayStartMs),
        end:   Math.min(b, dayEnd),
        origStart: a, origEnd: b,
        color: (proj && proj.color) || 'var(--accent)',
        title: tk ? (tk.title || '专注') : (proj ? proj.name : '专注'),
        sub:   merged2 ? `${m._mergedCount} 段` : (tk && proj ? proj.name : ''),
        sessionId: m.id, taskId: m.taskId,
        focusMs: m.duration || 0,
        mergedCount: m._mergedCount || 1,
      });
    }
  }

  // events(用户日程)— 展开 schedule 重复
  for (const ev of (state.events || [])) {
    const occs = expandItemOccurrencesInDay(ev, dayStartMs, dayEnd);
    for (const occ of occs) {
      if (occ.allDay) continue; // 全天事件由顶部 banner 处理
      const isRepeat = occ.schedule && occ.schedule.repeat && occ.schedule.repeat !== 'none';
      if (!showRepeat && isRepeat && occ.start > today0 + 86400000 - 1) continue;
      descs.push({
        kind: 'event',
        start: Math.max(occ.start, dayStartMs),
        end:   Math.min(occ.end,   dayEnd),
        origStart: occ.start, origEnd: occ.end,
        color: colorOfCalItem(ev) || 'var(--accent)',
        title: ev.title || '(无标题)',
        eventId: ev.id,
      });
    }
  }

  // tasks(有时间的任务)— 展开 schedule 重复 + occurrence-level 完成判断
  for (const t of (state.tasks || [])) {
    if (t.archived) continue;
    const occs = expandItemOccurrencesInDay(t, dayStartMs, dayEnd);
    for (const occ of occs) {
      if (occ.allDay) continue;
      const occKey = occ._origStart != null ? occ._origStart : occ.start;
      const occDone = isOccDone(t, occ.schedule, occKey);
      if (!showDone && occDone) continue;
      const isRepeat = occ.schedule && occ.schedule.repeat && occ.schedule.repeat !== 'none';
      if (!showRepeat && isRepeat && occ.start > today0 + 86400000 - 1) continue;
      descs.push({
        kind: 'task',
        start: Math.max(occ.start, dayStartMs),
        end:   Math.min(occ.end,   dayEnd),
        origStart: occ.start, origEnd: occ.end,
        color: colorOfCalItem(t) || 'var(--accent)',
        title: t.title || '(无标题)',
        taskId: t.id, done: occDone,
        scheduleId: occ.schedule && occ.schedule.id,
        occurrenceStart: occKey,    // 用 origStart 作为 completion 的 key (从 data-occurrence-start 读)
        project: t.projectId ? state.projects.find(p => p.id === t.projectId) : null,
      });
    }
  }
  return descs;
}

// Lane 分配(对齐桌面 _assignBlockLanes):
//   1) 块按"长度降序 → 起点升序"排;贪心分配 lane(找第一个不冲突的跑道)
//   2) BFS 找重叠连通簇,每个簇内统一 laneCount = max(lane in cluster) + 1
// 这样不重叠的块各自占 100% 宽,只有时间真正重叠的块才并列分跑道
function assignLanes(descs) {
  if (descs.length <= 1) {
    if (descs.length === 1) { descs[0].lane = 0; descs[0].laneCount = 1; }
    return descs;
  }
  const overlaps = (a, b) => a.start < b.end && b.start < a.end;
  // 1) 长度降序 → 起点升序;长块抢 lane 0
  const sorted = descs.slice().sort((a, b) => ((b.end - b.start) - (a.end - a.start)) || (a.start - b.start));
  const lanes = []; // lanes[i] = 数组,保存该 lane 上已放的块
  for (const d of sorted) {
    let li = 0;
    while (li < lanes.length && lanes[li].some(x => overlaps(x, d))) li++;
    if (li === lanes.length) lanes.push([]);
    lanes[li].push(d);
    d.lane = li;
  }
  // 2) BFS 连通簇:任两块重叠就连边,簇内共享 maxLane+1
  const adj = sorted.map(() => new Set());
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      if (overlaps(sorted[i], sorted[j])) { adj[i].add(j); adj[j].add(i); }
    }
  }
  const seen = new Array(sorted.length).fill(false);
  for (let i = 0; i < sorted.length; i++) {
    if (seen[i]) continue;
    const queue = [i]; seen[i] = true;
    const cluster = [];
    while (queue.length) {
      const x = queue.shift();
      cluster.push(x);
      for (const y of adj[x]) if (!seen[y]) { seen[y] = true; queue.push(y); }
    }
    let maxLane = 0;
    for (const j of cluster) if (sorted[j].lane > maxLane) maxLane = sorted[j].lane;
    const count = maxLane + 1;
    for (const j of cluster) sorted[j].laneCount = count;
  }
  return descs;
}

function calBlockHtml(d, dayStartMs) {
  const startMin  = (d.start - dayStartMs) / 60000;
  const heightMin = (d.end - d.start) / 60000;
  const startStr = `${pad(new Date(d.origStart).getHours())}:${pad(new Date(d.origStart).getMinutes())}`;
  const compact = heightMin * MOBILE_CAL_HOUR_PX() / 60 < 32;
  const endStr = `${pad(new Date(d.origEnd).getHours())}:${pad(new Date(d.origEnd).getMinutes())}`;
  const shortTime = value => value.replace(/^0/, '').replace(/:00$/, '');
  const timeRange = ui.calMode === 'week' ? `${shortTime(startStr)}–${shortTime(endStr)}` : `${startStr}–${endStr}`;
  const readableLabel = esc(`${d.title}，${startStr} 至 ${endStr}`);
  const styleVars = `--top-min:${startMin};--height-min:${heightMin};--lane-idx:${d.lane};--lane-count:${d.laneCount};--block-color:${esc(d.color)};`;

  if (d.kind === 'task') {
    const sidAttr = d.scheduleId ? `data-schedule-id="${esc(d.scheduleId)}"` : '';
    const occAttr = d.occurrenceStart != null ? `data-occurrence-start="${d.occurrenceStart}"` : '';
    const animCls = _animateDoneIds.has(d.taskId) ? ' just-done-anim' : '';
    // 已安排任务保留类别标记，手机端使用清晰文字配项目染色背景。
    const planCls = !d.done ? ' plan-scheduled' : '';
    return `<div class="cal-block cal-block-task ${compact?'compact':''}${d.done?' task-done':''}${animCls}${planCls}" data-task-id="${esc(d.taskId)}" ${sidAttr} ${occAttr} data-orig-start="${d.origStart}" data-orig-end="${d.origEnd}" role="button" tabindex="0" aria-label="${readableLabel}" style="${styleVars}">
      <div class="cal-task-row">
        <span class="cal-task-check ${d.done?'checked':''}" data-action="cal-task-toggle" data-task-id="${esc(d.taskId)}" ${sidAttr} ${occAttr}></span>
        <div class="cal-task-title">${esc(d.title)}</div>
      </div>
      ${d.project ? `<div class="cal-task-sub">${esc(d.project.name || '')}</div>` : ''}
      <div class="cal-task-meta">${timeRange}</div>
    </div>`;
  }

  if (d.kind === 'event') {
    return `<div class="cal-block cal-block-event ${compact?'compact':''}" data-event-id="${esc(d.eventId)}" role="button" tabindex="0" aria-label="${readableLabel}" style="${styleVars}">
      <div class="cal-block-title">${esc(d.title)}</div>
      <div class="cal-block-time">${timeRange}</div>
    </div>`;
  }

  // session — origStart/origEnd 给详情 sheet 用来在 state.sessions 里找回合并组里所有段
  // 块上直接写「真专注时长」(对齐桌面),如 "8m" / "1h 30m";合并段加 ×N
  const focusMs = d.focusMs || 0;
  const totalMin = Math.round(focusMs / 60000);
  const h = Math.floor(totalMin / 60), mn = totalMin % 60;
  const durStr = h ? (mn ? `${h}h ${mn}m` : `${h}h`) : `${mn}m`;
  const countStr = (d.mergedCount > 1) ? ` ×${d.mergedCount}` : '';
  return `<div class="cal-block cal-block-session ${compact?'compact':''}"
    data-session-id="${esc(d.sessionId || '')}"
    data-orig-start="${d.origStart}"
    data-orig-end="${d.origEnd}"
    role="button" tabindex="0" aria-label="${readableLabel}，专注 ${esc(durStr)}" style="${styleVars}">
    <div class="cal-block-title">${esc(d.title)}${countStr}</div>
    <div class="cal-block-dur">${esc(durStr)}${heightMin >= 30 ? ' · ' + esc(startStr) : ''}</div>
  </div>`;
}

function calHourLinesHtml(hours) {
  let html = '';
  for (let h = 0; h <= hours; h++) {
    html += `<div class="cal-hour-line" style="--hour-idx:${h};"></div>`;
  }
  return html;
}
function calHourLabelsHtml(hours) {
  let html = '';
  for (let h = 0; h <= hours; h++) {
    html += `<div class="cal-hour-label" style="--hour-idx:${h};">${pad(h % 24)}</div>`;   // 滴答式:只显示小时数
  }
  return html;
}

// 时间刻度旁的"模板颜色条" — 由 state.settings.showDayTemplate 开关控制 (独立于 plan mode)
// dayMs 为该天 startOfDay ms; CAL_HOURS 是 24, 每分钟换算到 px = var(--cal-hour-px)/60
function calPlanRailHtml(dayMs) {
  if (!(state && state.settings && state.settings.showDayTemplate === true)) return '';
  const tpl = _dayTemplateForDay(dayMs);
  if (!tpl || !Array.isArray(tpl.blocks) || !tpl.blocks.length) return '';
  const segs = tpl.blocks.slice().sort((a, b) => a.startMin - b.startMin).map(b => {
    const color = b.color || tpl.color || 'var(--accent)';
    return `<div class="cal-plan-rail-seg" title="${esc(b.name || '')} ${pad(Math.floor(b.startMin/60))}:${pad(b.startMin%60)}-${pad(Math.floor(b.endMin/60))}:${pad(b.endMin%60)}"
      style="--seg-top-min:${b.startMin};--seg-height-min:${b.endMin - b.startMin};background:${esc(color)}"></div>`;
  }).join('');
  return `<div class="cal-plan-rail" aria-hidden="true">${segs}</div>`;
}

// 计划模式 — 把模板的每段渲染成 full-width 虚线块 (覆盖在 col 上, 双击展开侧栏对应 tag)
function calPlanBlockHtml(dayMs) {
  if (!_isPlanMode()) return '';
  const tpl = _dayTemplateForDay(dayMs);
  if (!tpl || !Array.isArray(tpl.blocks) || !tpl.blocks.length) return '';
  return tpl.blocks.slice().sort((a, b) => a.startMin - b.startMin).map(b => {
    const color = b.color || tpl.color || 'var(--accent)';
    const tagsAttr = (Array.isArray(b.tags) && b.tags.length) ? `data-block-tags="${esc(b.tags.join(','))}"` : '';
    const sh = `${pad(Math.floor(b.startMin/60))}:${pad(b.startMin%60)}`;
    const eh = `${pad(Math.floor(b.endMin/60))}:${pad(b.endMin%60)}`;
    return `<div class="cal-plan-block" ${tagsAttr}
      style="--top-min:${b.startMin};--height-min:${b.endMin - b.startMin};--block-color:${esc(color)};"
      title="${esc(b.name || '')} ${sh}-${eh}">
      <span class="cal-plan-block-name">${esc(b.name || '')}</span>
    </div>`;
  }).join('');
}

const CAL_HOURS = 24;
// 每小时像素高度 — mobile 端独立持久化在 localStorage(不污染桌面 state.settings.calHourPx)
let _mobileCalHourPx = null;
function MOBILE_CAL_HOUR_PX() {
  if (_mobileCalHourPx == null) {
    const v = parseInt(localStorage.getItem('psfocus.mobile.calHourPx') || '', 10);
    _mobileCalHourPx = (Number.isFinite(v) && v >= 24 && v <= 160) ? Math.max(32, v) : 36;
  }
  return _mobileCalHourPx;
}
function setMobileCalHourPx(v) {
  const clamped = Math.max(32, Math.min(160, Math.round(v)));
  _mobileCalHourPx = clamped;
  try { localStorage.setItem('psfocus.mobile.calHourPx', String(clamped)); } catch (_) {}
  return clamped;
}

// 时间轴长按拖拽创建任务(日/周视图)— 长按 col 内某点 → 拖到另一点 → 弹新建任务窗口预填时间范围
function bindCalGridDragCreate(host) {
  if (!host) return;
  const bodyEl = host.querySelector('.cal-week-body');
  if (!bodyEl) return;
  let startCol = null;       // 起点所在的 col 元素(决定哪一天)
  let startMin = 0, endMin = 0;
  let sx = 0, sy = 0;
  let longPressTimer = null;
  let dragging = false;
  let overlay = null;        // 范围高亮的 div
  const LONG_PRESS_MS = 400;
  const MOVE_CANCEL_PX = 10;
  const SNAP_MIN = 15;

  function pointToMinutes(col, clientY) {
    const r = col.getBoundingClientRect();
    const hourPx = MOBILE_CAL_HOUR_PX();
    const yInCol = clientY - r.top;
    const min = Math.max(0, Math.min(24 * 60, (yInCol / hourPx) * 60));
    // 吸附到 SNAP_MIN
    return Math.round(min / SNAP_MIN) * SNAP_MIN;
  }
  function clearOverlay() {
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null;
  }
  function applyOverlay() {
    if (!startCol) return;
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'cal-drag-create-overlay';
      startCol.appendChild(overlay);
    }
    const lo = Math.min(startMin, endMin);
    const hi = Math.max(startMin, endMin);
    const hourPx = MOBILE_CAL_HOUR_PX();
    overlay.style.top    = `${(lo / 60) * hourPx}px`;
    overlay.style.height = `${Math.max(8, ((hi - lo) / 60) * hourPx)}px`;
  }
  function onTouchStart(e) {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const col = (t.target instanceof Element) && t.target.closest('.cal-week-col');
    if (!col || !host.contains(col)) return;
    // 落在时间块上 → 让块自己处理(打开详情等),不进 drag-create
    if (t.target.closest('.cal-block')) return;
    sx = t.clientX; sy = t.clientY;
    startCol = col;
    startMin = endMin = pointToMinutes(col, t.clientY);
    clearTimeout(longPressTimer);
    longPressTimer = setTimeout(() => {
      dragging = true;
      _calDragCreating = true;
      try { navigator.vibrate && navigator.vibrate(15); } catch (_) {}
      applyOverlay();
    }, LONG_PRESS_MS);
  }
  function onTouchMove(e) {
    if (!startCol) return;
    const t = e.touches[0];
    if (!dragging) {
      if (Math.hypot(t.clientX - sx, t.clientY - sy) > MOVE_CANCEL_PX) {
        clearTimeout(longPressTimer);
        startCol = null;
      }
      return;
    }
    // 长按激活后锁定原生滚动(2026-07-25 #3,滴答式):划范围时页面不再跟着滚;
    // 长按前的移动仍是普通滚动(上面 MOVE_CANCEL_PX 分支已取消长按)
    if (e.cancelable) e.preventDefault();
    endMin = pointToMinutes(startCol, t.clientY);
    applyOverlay();
    _calEdgeAutoScroll(bodyEl, t.clientY);
  }
  function onTouchEnd() {
    clearTimeout(longPressTimer);
    if (dragging && startCol) {
      const lo = Math.min(startMin, endMin);
      const hi = Math.max(startMin, endMin);
      const dayMs = +startCol.dataset.dayMs || (function() {
        // day view 的 col 没 data-day-ms,fallback 用 ui.calCursor 当天
        return startOfDay(new Date(ui.calCursor)).getTime();
      })();
      // 划出的范围转成 fixed 占位块留在屏上(2026-07-25 #2,对齐桌面):
      // 填新建 sheet 时仍能看到安排的时间段;closeSheet 统一移除
      if (overlay) {
        const r = overlay.getBoundingClientRect();
        _calRemoveDragPlaceholderM();
        document.body.appendChild(overlay);
        overlay.id = 'cal-drag-placeholder-m';
        overlay.style.position = 'fixed';
        overlay.style.left   = r.left + 'px';
        overlay.style.top    = r.top  + 'px';
        overlay.style.width  = r.width  + 'px';
        overlay.style.height = r.height + 'px';
        overlay.style.zIndex = '40';
        overlay = null;
      }
      const sCol = startCol;
      startCol = null; dragging = false;
      const startTs = dayMs + lo * 60000;
      const endTs   = dayMs + Math.max(hi, lo + SNAP_MIN) * 60000;
      setTimeout(() => {
        _calDragCreating = false;
        openCreateTaskSheet({ startTs, endTs });
      }, 0);
      return;
    }
    startCol = null; dragging = false;
  }
  function onTouchCancel() {
    clearTimeout(longPressTimer);
    clearOverlay();
    startCol = null; dragging = false;
    _calDragCreating = false;
  }
  host.addEventListener('touchstart', onTouchStart, { passive: true });
  // move 必须 non-passive 才能在长按激活后 preventDefault 锁滚(未激活时不 prevent,滚动照常)
  host.addEventListener('touchmove',  onTouchMove,  { passive: false });
  host.addEventListener('touchend',   onTouchEnd,   { passive: true });
  host.addEventListener('touchcancel',onTouchCancel,{ passive: true });
}

// 拖拽接近时间轴上下沿 → 自动滚动(滴答式边缘滚屏;创建划选与块拖移共用)
function _calEdgeAutoScroll(bodyEl, clientY) {
  if (!bodyEl) return;
  const r = bodyEl.getBoundingClientRect();
  const EDGE = 44, STEP = 14;
  if (clientY < r.top + EDGE) bodyEl.scrollTop -= STEP;
  else if (clientY > r.bottom - EDGE) bodyEl.scrollTop += STEP;
}


// 双指捏合缩放时间轴(mobile-only)— 直接改 host 上的 --cal-hour-px,
// 块/线/标签都用此变量算位置,自动 reflow,无需重渲染
// Keep whole text lines as cards resize, instead of clipping a half line at low zoom.
// Use the actual painted card color so custom palettes and both themes remain readable.
function refreshCalBlockColors(host) {
  if (!host) return;
  const canvas=document.createElement('canvas'); canvas.width=canvas.height=1;
  const ctx=canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  const read=color=>{
    ctx.clearRect(0,0,1,1); ctx.fillStyle=color; ctx.fillRect(0,0,1,1);
    return Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3);
  };
  const luminance=rgb=>rgb.map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
  const contrast=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
  const theme=getComputedStyle($('app'));
  const dark=read(theme.getPropertyValue('--cal-ink-dark').trim());
  const light=read(theme.getPropertyValue('--cal-ink-light').trim());
  const entries=Array.from(host.querySelectorAll('.cal-block,.cal-allday-pill')).map(el=>{
    const style=getComputedStyle(el);
    return [el,style.backgroundColor,style.getPropertyValue('--block-color').trim()];
  });
  const cache=new Map();
  for (const [el,color,source] of entries) {
    const key=color+'|'+source;
    let inks=cache.get(key);
    if (!inks) {
      const bg=read(color),rgb=read(source).map(v=>v/255);
      const max=Math.max(...rgb),min=Math.min(...rgb),delta=max-min,level=(max+min)/2;
      let hue=0;
      if(delta) {
        hue=(max===rgb[0]?(rgb[1]-rgb[2])/delta+(rgb[1]<rgb[2]?6:0):max===rgb[1]?(rgb[2]-rgb[0])/delta+2:(rgb[0]-rgb[1])/delta+4)*60;
      }
      // Keep the project hue visible; mixing a pastel fill with 82% black erased it.
      const saturation=delta?Math.min(.45,delta/(1-Math.abs(2*level-1))*.65):0;
      const useDark=contrast(bg,dark)>=contrast(bg,light);
      const ink=(target,sat)=>{
        let result;
        for(let step=0;step<=100;step++) {
          const lightness=useDark?.5-step*.005:.5+step*.005;
          result=read('hsl('+hue+' '+(sat*100)+'% '+(lightness*100)+'%)');
          if(contrast(bg,result)>=target || step===100) break;
        }
        return 'rgb('+result.join(',')+')';
      };
      inks=[ink(5.1,saturation),ink(4.5,saturation*.8)];cache.set(key,inks);
    }
    el.style.setProperty('--cal-block-ink',inks[0]);
    el.style.setProperty('--cal-block-meta',inks[1]);
  }
}

function refreshCalBlockDensity(host) {
  if (!host) return;
  const hourPx = Number(host.style.getPropertyValue('--cal-hour-px')) || MOBILE_CAL_HOUR_PX();
  host.querySelectorAll('.cal-block').forEach(block => {
    const height = Math.max(18, Number(block.style.getPropertyValue('--height-min')) * hourPx / 60);
    const hasMeta = height >= 48;
    block.classList.toggle('compact', height < 32);
    block.classList.toggle('cal-has-meta', hasMeta);
    block.style.setProperty('--cal-title-lines', Math.max(1, Math.floor((height - 4 - (hasMeta ? 14 : 0)) / 13)));
  });
}

function bindCalPinchZoom(host) {
  if (!host) return;
  const bodyEl = host.querySelector('.cal-week-body');
  if (!bodyEl) return;
  let pinching = false;
  let initialDist = 0;
  let initialHourPx = 0;
  let pinchAnchorY = 0;       // body 内的内容 Y(scroll + viewport offset)
  let initialMidClientY = 0;  // 两指中点的 client Y
  const dist = (a, b) => Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
  const midY = (a, b) => (a.clientY + b.clientY) / 2;

  host.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2) return;
    pinching = true;
    initialDist = dist(e.touches[0], e.touches[1]);
    initialHourPx = MOBILE_CAL_HOUR_PX();
    initialMidClientY = midY(e.touches[0], e.touches[1]);
    const r = bodyEl.getBoundingClientRect();
    pinchAnchorY = (initialMidClientY - r.top) + bodyEl.scrollTop;
    e.preventDefault();
  }, { passive: false });

  host.addEventListener('touchmove', (e) => {
    if (!pinching || e.touches.length !== 2) return;
    e.preventDefault();
    const newDist = dist(e.touches[0], e.touches[1]);
    if (initialDist < 1) return;
    const ratio = newDist / initialDist;
    const newHourPx = Math.max(32, Math.min(160, Math.round(initialHourPx * ratio)));
    host.style.setProperty('--cal-hour-px', newHourPx);
    refreshCalBlockDensity(host);
    // 强制 reflow,让 scrollHeight 立即按新 hour-px 算 — 否则 scrollTop 被旧 maxScroll clamp,中心点偏移
    void bodyEl.scrollHeight;
    // 让捏合中心点的内容 Y 保持在屏幕同一位置
    const r = bodyEl.getBoundingClientRect();
    const newMidClientY = midY(e.touches[0], e.touches[1]);
    const newAnchorY = pinchAnchorY * (newHourPx / initialHourPx);
    bodyEl.scrollTop = newAnchorY - (newMidClientY - r.top);
  }, { passive: false });

  function endPinch() {
    if (!pinching) return;
    pinching = false;
    const cur = parseInt(host.style.getPropertyValue('--cal-hour-px'), 10);
    if (Number.isFinite(cur) && cur !== initialHourPx) setMobileCalHourPx(cur);
  }
  host.addEventListener('touchend',    () => endPinch(), { passive: true });
  host.addEventListener('touchcancel', () => endPinch(), { passive: true });
}

function _calScrollToHour(view, hour) {
  requestAnimationFrame(() => {
    const body = view.querySelector('.cal-week-body');
    if (!body) return;
    body.scrollTop = Math.max(0, hour * MOBILE_CAL_HOUR_PX() - 12);
  });
}

// 记忆 day/week 视图的 scroll 位置 — 同 mode 同 anchor day 直接复用,跨日才回到默认
const _calScrollMemo = new Map();
function _calScrollKey() {
  const cursor = new Date(ui.calCursor);
  const day0 = (ui.calMode === 'week' ? startOfWeek(cursor) : startOfDay(cursor)).getTime();
  return `${ui.calMode}::${day0}`;
}
function _calApplyScrollMemo(view, defaultHour) {
  const body = view.querySelector('.cal-week-body');
  if (!body) return;
  const key = _calScrollKey();
  const saved = _calScrollMemo.get(key);
  // 用 setTimeout 0/50ms 双保险 — rAF 在 tab 切换/不可见时可能不跑,导致 cal 卡在顶
  const apply = () => {
    if (!body || !body.isConnected) return;
    if (saved != null && Number.isFinite(saved)) {
      body.scrollTop = saved;
    } else {
      body.scrollTop = Math.max(0, defaultHour * MOBILE_CAL_HOUR_PX() - 12);
    }
  };
  setTimeout(apply, 0);
  setTimeout(apply, 60);
  // 监听滚动实时记忆(防 pinch 时被覆盖,只在用户主动滚才记;passive 不阻塞)
  body.addEventListener('scroll', () => {
    _calScrollMemo.set(key, body.scrollTop);
  }, { passive: true });
}

function _bindCalBlocks(view) {
  view.querySelectorAll('.cal-block[role="button"]').forEach(block => block.addEventListener('keydown', e => {
    if (e.target !== block || e.isComposing || !['Enter', ' '].includes(e.key)) return;
    e.preventDefault(); block.click();
  }));
  // 计划模式模板虚线块 — 点(移动用 tap, 对齐桌面 dblclick 意图)→ 展开侧栏对应 tag, 打开侧栏
  view.querySelectorAll('.cal-plan-block').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const raw = el.dataset.blockTags || '';
    const tags = raw.split(',').map(t => t.trim()).filter(Boolean);
    if (!tags.length) { showToast('该时间段未打标签'); return; }
    if (!ui.calSideTagExpanded) ui.calSideTagExpanded = new Set();
    for (const tg of tags) ui.calSideTagExpanded.add('tag:' + tg);
    openCalendarSidebar();
  }));
  // 勾选框 — 优先绑定,stopPropagation 防止冒到 task block 打开详情
  view.querySelectorAll('[data-action="cal-task-toggle"]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const tid = el.dataset.taskId;
    const t = state.tasks.find(x => x.id === tid);
    if (!t) return;
    const sid = el.dataset.scheduleId;
    const occStart = el.dataset.occurrenceStart ? +el.dataset.occurrenceStart : null;
    const sched = sid ? (t.schedules || []).find(s => s.id === sid)
                      : (t.schedules && t.schedules[0]) || null;
    toggleOccurrenceDone(t, sched, occStart);
    _markDoneAnim(tid);
    pushState();
    renderAll();
  }));
  // task block 主体 → 打开详情(checkbox 因为 stopPropagation 不会触发)
  // 包了 try/catch — 任务详情 sheet 内任何 throw 都被这里接住, toast 显示错误而不是整页白屏崩溃
  const _safeOpenTaskDetail = (taskId) => {
    try { openTaskDetail(taskId); }
    catch (err) {
      const msg = (err && (err.stack || err.message || String(err))) || '未知错误';
      console.error('[openTaskDetail]', err);
      showToast('打开任务详情失败: ' + (err && err.message || err));
      try { psLog && psLog('ERR', 'openTaskDetail throw', err); } catch (_) {}
    }
  };
  view.querySelectorAll('.cal-block-task[data-task-id]').forEach(el => el.addEventListener('click', (e) => {
    // 编辑模式下吞掉 click(避免触发 openTaskDetail)
    if (_calBlockEditing && _calBlockEditing.el === el) {
      e.stopPropagation();
      e.preventDefault();
      return;
    }
    e.stopPropagation();
    _safeOpenTaskDetail(el.dataset.taskId);
  }));
  // 全天 pill 也要响应(它们在 banner row 里,带 data-task-id,但没 cal-block-task class)
  view.querySelectorAll('.cal-allday-pill[data-task-id]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    _safeOpenTaskDetail(el.dataset.taskId);
  }));
  // 项目 pill → 跳到该项目的任务视图(跟侧栏点项目一致)
  view.querySelectorAll('.cal-allday-pill[data-project-id]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const id = el.dataset.projectId;
    const p = (state.projects || []).find(x => x.id === id);
    if (!p) { showToast('该项目已被删除'); return; }
    ui.tab = 'tasks';
    ui.selectedKind = 'project';
    ui.selectedId = id;
    saveUI();
    renderAll();
  }));
  view.querySelectorAll('[data-event-id]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    openEventDetail(el.dataset.eventId);
  }));
  // session 块点击 → 弹详情 sheet,可看合并段 / 删除单段 / 删除整组
  view.querySelectorAll('.cal-block-session[data-session-id]').forEach(el => el.addEventListener('click', (e) => {
    e.stopPropagation();
    const sid = el.dataset.sessionId;
    const origStart = parseInt(el.dataset.origStart, 10);
    const origEnd   = parseInt(el.dataset.origEnd, 10);
    openSessionDetailSheet(sid, origStart, origEnd);
  }));
  // 长按编辑模式
  bindCalBlockEdit(view);
}

// 专注段详情 sheet — 点日历块触发,显示合并组所有段,可单删 / 全删
function openSessionDetailSheet(seedId, origStart, origEnd) {
  if (!seedId) return;
  const seed = (state.sessions || []).find(x => x.id === seedId);
  if (!seed) { showToast('session 已不存在'); return; }
  const proj = state.projects.find(p => p.id === seed.projectId);
  const task = seed.taskId ? state.tasks.find(t => t.id === seed.taskId) : null;
  // 找回合并组里所有段:同 project + 时间落在 [origStart, origEnd] 内
  const groupSessions = (state.sessions || [])
    .filter(s => s.projectId === seed.projectId && s.startedAt >= origStart - 1 && s.startedAt <= origEnd + 1)
    .sort((a, b) => a.startedAt - b.startedAt);
  const totalMs = groupSessions.reduce((sum, s) => sum + (s.duration || 0), 0);
  const startStr = new Date(origStart).toLocaleString('zh-CN');
  const endStr = origEnd ? new Date(origEnd).toLocaleString('zh-CN') : '未结束';
  const segsHtml = groupSessions.map(s => {
    const t = s.taskId ? state.tasks.find(x => x.id === s.taskId) : null;
    return `<div class="sess-seg">
      <div class="sess-seg-meta">
        <span class="sess-seg-time">${esc(new Date(s.startedAt).toLocaleString('zh-CN'))}</span>
        <span class="sess-seg-dur">${esc(fmtHuman(s.duration || 0))}</span>
      </div>
      ${t ? `<div class="sess-seg-task">${esc(t.title || '(无标题)')}</div>` : ''}
      <div class="sess-seg-id" title="${esc(s.id)}">${esc(s.id)}</div>
      <button class="sess-seg-del" data-sess-id="${esc(s.id)}" title="删除此段">×</button>
    </div>`;
  }).join('');
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">专注详情</div>
      ${proj ? `<div class="form-row"><label>项目</label><span class="sess-proj-name">${proj.color?`<span class="sess-color-dot" style="background:${esc(proj.color)};"></span>`:''}${esc(proj.name)}</span></div>` : '<div class="form-row"><label>项目</label><span style="color:var(--text-faint);">(无项目)</span></div>'}
      ${task ? `<div class="form-row"><label>任务</label><span>${esc(task.title || '(无标题)')}</span></div>` : ''}
      <div class="form-row"><label>开始</label><span>${esc(startStr)}</span></div>
      <div class="form-row"><label>结束</label><span>${esc(endStr)}</span></div>
      <div class="form-row"><label>总时长</label><span>${esc(fmtHuman(totalMs))}</span></div>
      <div class="form-row"><label>段数</label><span>${groupSessions.length}</span></div>
      <div class="section-title" style="padding:12px 0 6px;font-size:13px;">所有段</div>
      <div class="sess-seg-list">${segsHtml}</div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">关闭</button>
      <button class="danger" data-action="del-all">删除整组(${groupSessions.length} 段)</button>
    </div>
  `, (body) => {
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="del-all"]').onclick = () => {
      if (!confirm(`删除这 ${groupSessions.length} 段专注(${fmtHuman(totalMs)})?`)) return;
      const ids = new Set(groupSessions.map(s => s.id));
      state.sessions = (state.sessions || []).filter(x => !ids.has(x.id));
      pushState(); closeSheet(); renderAll();
      showToast('已删除');
    };
    body.querySelectorAll('.sess-seg-del').forEach(btn => {
      btn.onclick = () => {
        const id = btn.dataset.sessId;
        const s = (state.sessions || []).find(x => x.id === id);
        if (!s) return;
        if (!confirm(`删除此段(${fmtHuman(s.duration||0)})?`)) return;
        state.sessions = (state.sessions || []).filter(x => x.id !== id);
        pushState();
        // 重打开 sheet 刷新(若组里只剩 0 段就关掉)
        const remaining = groupSessions.filter(x => x.id !== id);
        if (!remaining.length) { closeSheet(); renderAll(); return; }
        openSessionDetailSheet(remaining[0].id, origStart, origEnd);
        renderAll();
      };
    });
  });
}

// =========================================================
// ===== 时间轴块长按编辑 — 拖动 / 拉长缩短 / 边界滚 / 点空白退出 =====
// =========================================================
let _calBlockEditing = null;          // { el, taskId, scheduleId, occStart, dayMs }
let _calBlockEditDocBound = false;

function _exitBlockEdit(commit, redraw = true) {
  if (!_calBlockEditing) return;
  const { el, taskId, scheduleId, occStart } = _calBlockEditing;
  // 日格只显示完整时间段的一截，不能拿午夜处的裁切坐标覆盖原始时间。
  const edit = _calBlockEditing;
  const changed = edit.start !== edit.originalStart || edit.end !== edit.originalEnd;
  if (commit && changed) {
    const t = state.tasks.find(x => x.id === taskId);
    if (t) {
      const newStart = edit.start;
      const newEnd = edit.end;
      const sched = scheduleId ? (t.schedules || []).find(s => s.id === scheduleId)
                  : ((t.schedules || [])[0]);
      const isRecurring = sched && sched.repeat && sched.repeat !== 'none';
      if (isRecurring && occStart != null) {
        // 重复任务: 写 per-occurrence override, key 是原 rule-生成的 occStart
        if (!sched.occurrenceOverrides || typeof sched.occurrenceOverrides !== 'object') {
          sched.occurrenceOverrides = {};
        }
        sched.occurrenceOverrides[occStart] = { start: newStart, end: newEnd };
        t.updatedAt = Date.now();
        pushState();
      } else if (sched) {
        sched.start = newStart;
        sched.end = newEnd;
        sched.allDay = false;
        sched.kind = 'range';
        // legacy 始终镜像第一段；编辑第二段不能改写第一段的镜像。
        const first = t.schedules[0];
        t.start = first.start;
        t.end = first.end;
        t.allDay = !!first.allDay;
        t.dueAt = first.start;
        t.updatedAt = Date.now();
        pushState();
      }
    }
  }
  el.classList.remove('editing');
  // 移除手柄
  el.querySelectorAll('.cal-block-handle').forEach(h => h.remove());
  document.body.classList.remove('cal-block-editing');
  el.style.transform = '';   // 清掉跨日拖动的 translateX
  _calBlockEditing = null;
  if (redraw && changed) renderAll();
}

function bindCalBlockEdit(view) {
  if (!_calBlockEditDocBound) {
    _calBlockEditDocBound = true;
    // 全局:点空白(块外)退出并保存
    document.addEventListener('click', (e) => {
      if (!_calBlockEditing) return;
      const insideEditing = e.target.closest && e.target.closest('.cal-block.editing');
      // 也忽略点 sheet/popover/抽屉(不算"空白")
      const insidePopup = e.target.closest && e.target.closest('#sheet, #popover, #drawer-nav, #cal-side-drawer, #img-lightbox');
      if (insideEditing || insidePopup) return;
      _exitBlockEdit(true);
    }, true);
    document.addEventListener('touchstart', (e) => {
      if (!_calBlockEditing) return;
      const t = e.target;
      const insideEditing = t.closest && t.closest('.cal-block.editing');
      const insidePopup = t.closest && t.closest('#sheet, #popover, #drawer-nav, #cal-side-drawer, #img-lightbox');
      if (insideEditing || insidePopup) return;
      _exitBlockEdit(true);
    }, true);
  }
  view.querySelectorAll('.cal-block-task[data-task-id]').forEach(el => {
    let pressTimer = null;
    let pressX = 0, pressY = 0, pressT0 = 0;
    let touchMoved = false;
    let dragMode = null;       // 'move' | 'resize-top' | 'resize-bottom'
    let startTop = 0, startH = 0, startY = 0;
    let gestureStart = 0, gestureEnd = 0, gestureDay = 0;
    const snapshotGesture = () => {
      gestureStart = _calBlockEditing.start;
      gestureEnd = _calBlockEditing.end;
      gestureDay = _calBlockEditing.dayMs;
    };
    const SNAP = 15;
    const LONG_PRESS_MS = 320;
    const FALLBACK_LONG_PRESS_MS = 260;  // touchend 时若 duration > 这个值也算长按
    const MOVE_CANCEL_PX = 15;
    const HOUR_PX = () => MOBILE_CAL_HOUR_PX();
    const snap = (m) => Math.round(m / SNAP) * SNAP;
    const setVars = (top, h) => {
      el.style.setProperty('--top-min', String(top));
      el.style.setProperty('--height-min', String(h));
    };
    const readVars = () => {
      const m = el.getAttribute('style') || '';
      const top = parseFloat((m.match(/--top-min:([\d.\-]+)/) || [])[1] || el.style.getPropertyValue('--top-min') || '0');
      const h = parseFloat((m.match(/--height-min:([\d.\-]+)/) || [])[1] || el.style.getPropertyValue('--height-min') || '30');
      return { top, h };
    };
    const autoScroll = (clientY) => {
      const body = el.closest('.cal-week-body');
      if (!body) return;
      const r = body.getBoundingClientRect();
      const margin = 60;
      if (clientY > r.bottom - margin) body.scrollTop += 6;
      else if (clientY < r.top + margin) body.scrollTop -= 6;
    };
    const enterEditMode = () => {
      if (_calBlockEditing && _calBlockEditing.el === el) return;
      if (_calBlockEditing && _calBlockEditing.el !== el) _exitBlockEdit(true, false);
      const col = el.closest('.cal-week-col');
      const dayMs = col ? +col.dataset.dayMs : 0;
      const visible = readVars();
      const fullStart = Number(el.dataset.origStart) || dayMs + visible.top * 60000;
      const fullEnd = Number(el.dataset.origEnd) || dayMs + (visible.top + visible.h) * 60000;
      // 续接处不是任务真正的端点，不给它拉伸手柄。
      if (fullStart >= dayMs && !el.querySelector('.cal-block-handle.top')) {
        el.insertAdjacentHTML('afterbegin', '<span class="cal-block-handle top"></span>');
      }
      if (fullEnd <= dayMs + 86400000 && !el.querySelector('.cal-block-handle.bottom')) {
        el.insertAdjacentHTML('beforeend', '<span class="cal-block-handle bottom"></span>');
      }
      el.classList.add('editing');
      document.body.classList.add('cal-block-editing');
      _calBlockEditing = {
        el,
        taskId: el.dataset.taskId,
        scheduleId: el.dataset.scheduleId || null,
        occStart: el.dataset.occurrenceStart != null ? +el.dataset.occurrenceStart : null,
        dayMs, origDayMs: dayMs,
        originalStart: fullStart, originalEnd: fullEnd,
        start: fullStart, end: fullEnd,
      };
      try { navigator.vibrate && navigator.vibrate(15); } catch (_) {}
    };

    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      pressX = t.clientX; pressY = t.clientY;
      pressT0 = Date.now();
      touchMoved = false;
      // 已经在编辑中:决定 move/resize
      if (_calBlockEditing && _calBlockEditing.el === el) {
        const handle = (t.target instanceof Element) && t.target.closest('.cal-block-handle');
        dragMode = handle ? (handle.classList.contains('top') ? 'resize-top' : 'resize-bottom') : 'move';
        const cur = readVars();
        startTop = cur.top; startH = cur.h; startY = t.clientY;
        snapshotGesture();
        e.stopPropagation();
        return;
      }
      // 未编辑:启动长按 timer。长按触发后【同一根手指】直接进入拖动(滴答式,2026-07-25 #3)——
      // 不用抬手再按第二次;dragMode 就位后 touchmove 会 preventDefault 锁页面滚动
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        pressTimer = null;
        enterEditMode();
        dragMode = 'move';
        const cur = readVars();
        startTop = cur.top; startH = cur.h; startY = pressY;
        snapshotGesture();
      }, LONG_PRESS_MS);
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      // 长按未触发 + 移动太多 → 取消
      if (pressTimer && Math.hypot(t.clientX - pressX, t.clientY - pressY) > MOVE_CANCEL_PX) {
        clearTimeout(pressTimer); pressTimer = null;
        touchMoved = true;
      }
      if (_calBlockEditing && _calBlockEditing.el === el && dragMode) {
        // 编辑态拖动/拉伸中锁定页面滚动(2026-07-25 #3,滴答式;listener 已改 non-passive)——
        // 之前 passive:true 没法 preventDefault,拖块时日历跟着滚 = 用户报的「误触划动」
        if (e.cancelable) e.preventDefault();
        const dy = t.clientY - startY;
        const dMin = (dy / HOUR_PX()) * 60;
        if (dragMode === 'move') {
          let nt = startTop + snap(dMin);
          nt = Math.max(0, Math.min(24 * 60 - startH, nt));
          setVars(nt, startH);
          // 跨日拖动 (仅 move; resize 不允许跨日, start>end 没意义) — 用 elementFromPoint 找当前 col
          // 周视图才有多列; 日视图只有一列, _calBlockEditing.dayMs 不会动
          const probe = (typeof document !== 'undefined') ? document.elementFromPoint(t.clientX, t.clientY) : null;
          const overCol = probe && probe.closest ? probe.closest('.cal-week-col[data-day-ms]') : null;
          if (overCol) {
            const overDayMs = +overCol.dataset.dayMs;
            if (Number.isFinite(overDayMs) && overDayMs !== _calBlockEditing.dayMs) {
              const origDayMs = _calBlockEditing.origDayMs || _calBlockEditing.dayMs;
              if (!_calBlockEditing.origDayMs) _calBlockEditing.origDayMs = origDayMs;
              _calBlockEditing.dayMs = overDayMs;
              // 视觉反馈: translateX 到目标列 (列宽 = 当前 col 宽)
              const myCol = el.closest('.cal-week-col');
              if (myCol) {
                const colW = myCol.getBoundingClientRect().width;
                const dayDelta = Math.round((overDayMs - origDayMs) / 86400000);
                el.style.transform = `translateX(${dayDelta * colW}px)`;
              }
            }
          }
        } else if (dragMode === 'resize-top') {
          let nt = startTop + snap(dMin);
          let nh = startH - (nt - startTop);
          if (nh < SNAP) { nt = startTop + startH - SNAP; nh = SNAP; }
          if (nt < 0) { nh += nt; nt = 0; }
          setVars(nt, nh);
        } else {
          let nh = startH + snap(dMin);
          nh = Math.max(SNAP, Math.min(24 * 60 - startTop, nh));
          setVars(startTop, nh);
        }
        const current = readVars();
        const edit = _calBlockEditing;
        if (dragMode === 'move') {
          const delta = edit.dayMs - gestureDay + (current.top - startTop) * 60000;
          edit.start = gestureStart + delta;
          edit.end = gestureEnd + delta;
        } else if (dragMode === 'resize-top') {
          edit.start = gestureStart + (current.top - startTop) * 60000;
        } else {
          edit.end = gestureEnd + (current.h - startH) * 60000;
        }
        autoScroll(t.clientY);
      }
    }, { passive: false });   // non-passive:编辑态拖动才能 preventDefault 锁滚(未编辑时不 prevent,滚动照常)

    el.addEventListener('touchend', () => {
      // 还没进入 edit 模式 — 检查 fallback:duration 够长但 timer 还没跑就抬手 → 视为长按
      if (pressTimer) {
        clearTimeout(pressTimer); pressTimer = null;
        if (!touchMoved && Date.now() - pressT0 >= FALLBACK_LONG_PRESS_MS) {
          enterEditMode();
        }
      }
      if (_calBlockEditing && _calBlockEditing.el === el) {
        dragMode = null;
        // 不退出 edit;等用户点空白才退出
      }
    });
    el.addEventListener('touchcancel', () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
      if (dragMode && _calBlockEditing?.el === el) {
        Object.assign(_calBlockEditing, { start: gestureStart, end: gestureEnd, dayMs: gestureDay });
        setVars(startTop, startH);
        const col = el.closest('.cal-week-col');
        const dx = (gestureDay - _calBlockEditing.origDayMs) / 86400000 * (col?.getBoundingClientRect().width || 0);
        el.style.transform = dx ? `translateX(${dx}px)` : '';
      }
      dragMode = null;
    });
    // 阻止 iOS 长按弹系统选择/Look Up 菜单
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); });
  });
}

// 顶部全天 banner 的单个 pill HTML(task / event / project 三种,各带对应 data-* 供点击分发)
function _calAllDayPillHtml(it) {
  const attr = it.kind === 'task' ? `data-task-id="${esc(it.id)}"`
    : it.kind === 'project' ? `data-project-id="${esc(it.id)}"`
    : `data-event-id="${esc(it.id)}"`;
  return `<div class="cal-allday-pill cal-allday-pill-${it.kind || 'event'} ${it.done ? 'done' : ''}" ${attr} style="--block-color:${esc(it.color)}">${esc(it.title)}</div>`;
}
function renderDayView(view) {
  const cursor = new Date(ui.calCursor);
  const dayStart = startOfDay(cursor).getTime();
  const today0 = startOfDay(new Date()).getTime();
  const isToday = dayStart === today0;
  const showDone = !state.settings || state.settings.calShowDone !== false;

  // 顶部 banner — 跟桌面端时间轴视图一致:项目 due 条 + 全天/多天事件 + 全天/多天任务
  const allDayItems = [];
  const dayEndMs = dayStart + 86400000;
  // 1) 项目:dueStart/dueEnd 覆盖当天 → 顶部条(桌面端 _allDayBarsInRange 有,手机端原来漏了)
  for (const p of (state.projects || [])) {
    if (p.archived) continue;
    if ((p.kind || 'project') !== 'project') continue;
    if (!p.dueStart && !p.dueEnd) continue;
    const ps = startOfDay(new Date(p.dueStart || p.dueEnd)).getTime();
    const pe = startOfDay(new Date(p.dueEnd   || p.dueStart)).getTime();
    if (dayStart < ps || dayStart > pe) continue;   // 区间覆盖当天
    allDayItems.push({ kind: 'project', id: p.id, title: p.name || '(无名项目)', color: p.color || 'var(--accent)', done: false });
  }
  // 2) 任务:全天 / dueAt / 多天 range 覆盖当天
  for (const t of (state.tasks || [])) {
    if (t.archived) continue;
    if (t.start && !t.allDay) continue;
    const r = allDayTaskOnDay(t, dayStart);
    if (!r) continue;
    if (!showDone && r.done) continue;
    allDayItems.push({ kind: 'task', id: t.id, title: t.title || '(无标题)', color: colorOfCalItem(t) || 'var(--accent)', done: r.done });
  }
  // 3) 事件:全天 OR 多天(支持重复展开 — 重复事件每个 occurrence 都要进 banner,不能只看原始 ev.start)
  for (const ev of (state.events || [])) {
    if (!bannerEventOnDay(ev, dayStart)) continue;
    allDayItems.push({ kind: 'event', id: ev.id, title: ev.title || '(无标题)', color: colorOfCalItem(ev) || 'var(--accent)' });
  }
  // 时间块
  const descs = assignLanes(dayTimedBlockDescs(dayStart));
  const blocksHtml = descs.map(d => calBlockHtml(d, dayStart)).join('');

  view.innerHTML = `
    <div class="cal-day-view" style="--cal-hour-px:${MOBILE_CAL_HOUR_PX()};--cal-hours:${CAL_HOURS};">
      <div class="cal-day-focus-summary"><span>当日专注</span><strong>${calendarFocusLabel(calendarFocusByDay().get(dayStart) || 0)}</strong></div>
      ${allDayItems.length ? `<div class="cal-week-allday-row">
        <div class="cal-week-allday-spacer">全天</div>
        <div class="cal-week-allday-bars">
          ${allDayItems.map(_calAllDayPillHtml).join('')}
        </div>
      </div>` : ''}
      <div class="cal-time-viewport"><div class="cal-week-body">
        <div class="cal-week-gutter">${calHourLabelsHtml(CAL_HOURS)}${isToday ? renderNowLabelHtml() : ''}</div>
        <div class="cal-week-cols">
          <div class="cal-week-col cal-day-col" data-day-ms="${dayStart}">
            ${calHourLinesHtml(CAL_HOURS)}
            ${calPlanRailHtml(dayStart)}
            ${calPlanBlockHtml(dayStart)}
            ${blocksHtml}
            ${isToday ? renderNowLineHtml() : ''}
          </div>
        </div>
      </div>
      </div>
    </div>`;
  refreshCalBlockDensity(view.querySelector('.cal-day-view'));
  refreshCalBlockColors(view);
  _bindCalBlocks(view);
  bindCalendarGestures(view);
  bindCalPinchZoom(view.querySelector('.cal-day-view'));
  bindCalGridDragCreate(view.querySelector('.cal-day-view'));
  _calApplyScrollMemo(view, isToday ? Math.max(0, new Date().getHours() - 1) : 8);
}

function renderWeekView(view) {
  const cursor = new Date(ui.calCursor);
  const ws = startOfWeek(cursor);
  const today0 = startOfDay(new Date()).getTime();
  const days = []; for (let i = 0; i < 7; i++) days.push(addDays(ws, i));
  const focusTotals = calendarFocusByDay();

  // 头部:每日 dow + date
  let head = `<div class="cal-week-head"><div class="cal-week-weekno"></div>`;
  for (let i = 0; i < 7; i++) {
    const d = days[i];
    const isToday = startOfDay(d).getTime() === today0;
    head += `<button type="button" class="cal-week-day-head ${isToday?'today':''}" data-week-day-ms="${startOfDay(d).getTime()}" aria-label="${d.getMonth()+1}月${d.getDate()}日，查看日程" ${isToday ? 'aria-current="date"' : ''}>
      <span class="cal-week-dow">${'一二三四五六日'[i]}</span>
      <span class="cal-week-num">${d.getDate()}</span>
      <span class="cal-week-day-total" aria-label="当日专注 ${calendarFocusLabel(focusTotals.get(startOfDay(d).getTime()) || 0)}">${focusTotals.has(startOfDay(d).getTime()) ? calendarFocusLabel(focusTotals.get(startOfDay(d).getTime())) : ''}</span>
    </button>`;
  }
  head += `</div>`;

  // 全天 banner row(7 天 union)
  const showDone = !state.settings || state.settings.calShowDone !== false;
  const allDayPerDay = days.map(() => []);
  for (const t of (state.tasks || [])) {
    if (t.archived) continue;
    if (t.start && !t.allDay) continue;
    for (let i = 0; i < 7; i++) {
      const dStart = startOfDay(days[i]).getTime();
      const r = allDayTaskOnDay(t, dStart);
      if (!r) continue;
      if (!showDone && r.done) continue;
      allDayPerDay[i].push({ kind: 'task', id: t.id, title: t.title || '(无标题)', color: colorOfCalItem(t) || 'var(--accent)', done: r.done });
    }
  }
  for (const ev of (state.events || [])) {
    if (!ev.start) continue;
    for (let i = 0; i < 7; i++) {
      const dStart = startOfDay(days[i]).getTime();
      if (!bannerEventOnDay(ev, dStart)) continue;   // 支持重复展开,逐天判定
      allDayPerDay[i].push({ kind: 'event', id: ev.id, title: ev.title || '(无标题)', color: colorOfCalItem(ev) || 'var(--accent)' });
    }
  }
  // 项目 dueStart/dueEnd 覆盖某天 → 顶部条(跟桌面一致,手机原来漏了)
  for (const p of (state.projects || [])) {
    if (p.archived) continue;
    if ((p.kind || 'project') !== 'project') continue;
    if (!p.dueStart && !p.dueEnd) continue;
    const ps = startOfDay(new Date(p.dueStart || p.dueEnd)).getTime();
    const pe = startOfDay(new Date(p.dueEnd   || p.dueStart)).getTime();
    for (let i = 0; i < 7; i++) {
      const dStart = startOfDay(days[i]).getTime();
      if (dStart < ps || dStart > pe) continue;
      allDayPerDay[i].push({ kind: 'project', id: p.id, title: p.name || '(无名项目)', color: p.color || 'var(--accent)', done: false });
    }
  }
  const allDayHtml = allDayPerDay.some(a => a.length) ? `<div class="cal-week-allday-row">
    <div class="cal-week-allday-spacer">全天</div>
    ${allDayPerDay.map((items, i) => `<div class="cal-week-allday-cell">
      ${items.slice(0, 3).map(_calAllDayPillHtml).join('')}
      ${items.length > 3 ? `<button class="cal-allday-more" data-week-day-ms="${startOfDay(days[i]).getTime()}" aria-label="查看当天全部全天日程">+${items.length - 3}</button>` : ''}
    </div>`).join('')}
  </div>` : '';

  // 7 列时间块
  const colsHtml = days.map((d, i) => {
    const dStart = startOfDay(d).getTime();
    const isToday = dStart === today0;
    const descs = assignLanes(dayTimedBlockDescs(dStart));
    return `<div class="cal-week-col ${isToday?'today':''}" data-day-ms="${dStart}">
      ${calHourLinesHtml(CAL_HOURS)}
      ${calPlanRailHtml(dStart)}
      ${calPlanBlockHtml(dStart)}
      ${descs.map(de => calBlockHtml(de, dStart)).join('')}
      ${isToday ? renderNowLineHtml() : ''}
    </div>`;
  }).join('');

  view.innerHTML = `
    <div class="cal-week" style="--cal-hour-px:${MOBILE_CAL_HOUR_PX()};--cal-hours:${CAL_HOURS};">
      ${head}
      ${allDayHtml}
      <div class="cal-time-viewport"><div class="cal-week-body">
        <div class="cal-week-gutter">${calHourLabelsHtml(CAL_HOURS)}${days.some(d => startOfDay(d).getTime() === today0) ? renderNowLabelHtml() : ''}</div>
        <div class="cal-week-cols">${colsHtml}</div>
      </div>
      </div>
    </div>`;
  // 周视图日格点击 → 切到日视图当天
  view.querySelectorAll('[data-week-day-ms]').forEach(el => el.addEventListener('click', () => {
    ui.calCursor = +el.dataset.weekDayMs;
    ui.calMode = 'day';
    saveUI(); renderAll();
  }));
  refreshCalBlockDensity(view.querySelector('.cal-week'));
  refreshCalBlockColors(view);
  _bindCalBlocks(view);
  bindCalendarGestures(view);
  bindCalPinchZoom(view.querySelector('.cal-week'));
  bindCalGridDragCreate(view.querySelector('.cal-week'));
  // 首次查看一周从 8 点开始；完整 24 小时可滚动，用户滚动位置仍会保留。

  _calApplyScrollMemo(view, 8);
}

function renderNowLabelHtml() {
  const now = new Date(), minutes = now.getHours()*60+now.getMinutes();
  return `<span class="cal-now-label" style="--now-min:${minutes}">${pad(now.getHours())}:${pad(now.getMinutes())}</span>`;
}
function renderNowLineHtml() {
  const now = new Date();
  const minNow = now.getHours() * 60 + now.getMinutes();
  return `<div class="cal-now-line" style="--now-min:${minNow};"></div>`;
}

function bindCalendarGestures(el) {
  // el = #view,跨渲染持久 — 每次 renderCalendarTab 都绑一次会无限累积,
  // 一次横滑触发 N 个监听 → 跳 N 天(iPhone 实机「滑一下跳好几天」的根源,Kayu 2026-07-26)
  if (el._calGesturesBound) return;
  el._calGesturesBound = true;
  let sx = 0, sy = 0, t0 = 0, swiping = false;
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; t0 = Date.now(); swiping = true;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (!swiping) return; swiping = false;
    if (ui.tab !== 'calendar') return;  // #view 是全 tab 共用的,别在任务页横滑时偷偷翻日历
    if (_calDragCreating) return; // 拖拽创建优先,跳过 swipe 翻月
    if (typeof _calBlockEditing !== 'undefined' && _calBlockEditing) return; // 块编辑拖动中不翻页
    // 月视图是连续滚动流(13 个月一锅渲染),不接收左右翻月手势 — 跟垂直滚动冲突 + 不必要
    if (ui.calMode === 'month') return;
    const dx = (e.changedTouches[0].clientX - sx);
    const dy = (e.changedTouches[0].clientY - sy);
    const dt = Date.now() - t0;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)*1.5 && dt < 800) {
      if (dx > 0) calNavigate(-1); else calNavigate(1);
    }
  }, { passive: true });
}
function calNavigate(dir) {
  const c = new Date(ui.calCursor);
  if (ui.calMode === 'month') { c.setMonth(c.getMonth() + dir); }
  else if (ui.calMode === 'week') { c.setDate(c.getDate() + dir*7); }
  else { c.setDate(c.getDate() + dir); }
  ui.calCursor = c.getTime();
  saveUI(); renderAll();
}

function openCalendarModeSwitcher() {
  showPopover([
    { toggle: true, label: '月', icon: 'ico-calendar', stateText: ui.calMode==='month'?'已选':'', action: () => { ui.calMode = 'month'; saveUI(); closePopover(); renderAll(); } },
    { toggle: true, label: '周', icon: 'ico-calendar', stateText: ui.calMode==='week'?'已选':'', action: () => { ui.calMode = 'week'; saveUI(); closePopover(); renderAll(); } },
    { toggle: true, label: '日', icon: 'ico-calendar', stateText: ui.calMode==='day'?'已选':'', action: () => { ui.calMode = 'day'; saveUI(); closePopover(); renderAll(); } },
  ], { side: 'left' });
}

// 账本期间切换(月/季/年)— 顶栏左上 pill 点出,样式对齐日历视图切换
function openLedgerViewSwitcher() {
  showPopover([
    { toggle: true, label: '月', icon: 'ico-calendar', stateText: ledgerMState.view==='month'?'已选':'',   action: () => { ledgerMState.view = 'month';   closePopover(); renderAll(); } },
    { toggle: true, label: '季', icon: 'ico-calendar', stateText: ledgerMState.view==='quarter'?'已选':'', action: () => { ledgerMState.view = 'quarter'; closePopover(); renderAll(); } },
    { toggle: true, label: '年', icon: 'ico-calendar', stateText: ledgerMState.view==='year'?'已选':'',    action: () => { ledgerMState.view = 'year';    closePopover(); renderAll(); } },
  ], { side: 'left' });
}

function openCalendarDensityMenu() {
  showPopover([{ sectionTitle: '时间轴密度 · 也可双指缩放' }, ...[
    ['紧凑', 32], ['标准', 48], ['宽松', 72]
  ].map(([label, px]) => ({ label, toggle: true, stateText: MOBILE_CAL_HOUR_PX() === px ? '已选' : '', action: () => {
    const body = $('view').querySelector('.cal-week-body');
    const hour = body ? body.scrollTop / MOBILE_CAL_HOUR_PX() : 8;
    setMobileCalHourPx(px); _calScrollMemo.set(_calScrollKey(), hour * px);
    closePopover(); renderAll();
  } }))]);
}
function openCalendarMoreMenu() {
  const s = state.settings;
  const showDone   = s.calShowDone      !== false;
  const showFocus  = s.calShowFocus     !== false;
  const showRepeat = s.calShowAllRepeat !== false;
  const colorByTag = (s.calColorMode || 'project') === 'tag';
  const mergeGap   = (typeof s.calMergeGapMin === 'number') ? s.calMergeGapMin : 15;
  const planMode   = !!s.planMode;
  // 视图切换在左上 pill 已经能用,这里不重复
  const items = [
    { label: '展开任务侧栏', icon: 'ico-list', action: () => { closePopover(); openCalendarSidebar(); } },
    { divider: true },
    { toggle: true, label: '计划模式', icon: 'ico-target', stateText: planMode ? '已开' : '',
      action: () => { s.planMode = !planMode; pushState(); closePopover(); renderAll(); } },
  ];
  // 日程模板规划入口常驻 — 不需要开规划模式也能进
  items.push({ label: '日程模板规划', icon: 'ico-calendar', action: () => { closePopover(); openDayTemplatesSheet(); } });
  const showDayTpl = s.showDayTemplate === true;
  items.push(
    { divider: true },
    { toggle: true, label: '显示已完成',       icon: 'ico-check',  stateText: showDone   ? '已开' : '', action: () => { s.calShowDone      = !showDone;   pushState(); closePopover(); renderAll(); } },
    { toggle: true, label: '显示专注记录',     icon: 'ico-clock',  stateText: showFocus  ? '已开' : '', action: () => { s.calShowFocus     = !showFocus;  pushState(); closePopover(); renderAll(); } },
    { toggle: true, label: '显示所有重复周期', icon: 'ico-clock',  stateText: showRepeat ? '已开' : '', action: () => { s.calShowAllRepeat = !showRepeat; pushState(); closePopover(); renderAll(); } },
    { toggle: true, label: '颜色用标签(否则项目)', icon: 'ico-tag', stateText: colorByTag ? '已开' : '', action: () => { s.calColorMode = colorByTag ? 'project' : 'tag'; pushState(); closePopover(); renderAll(); } },
    { toggle: true, label: '显示日程模板', icon: 'ico-calendar', stateText: showDayTpl ? '已开' : '', action: () => { s.showDayTemplate = !showDayTpl; pushState(); closePopover(); renderAll(); } },
    { numberInput: true, label: '专注合并间隔', icon: 'ico-clock', value: mergeGap, min: 0, max: 240, step: 1, unit: '分钟',
      onChange: (v) => { s.calMergeGapMin = Math.max(0, Math.min(240, v)); pushState(); renderAll(); } },
    { divider: true },
    ...(ui.calMode !== 'month' ? [{ label: '时间轴密度', icon: 'ico-clock', stateText: MOBILE_CAL_HOUR_PX() <= 36 ? '紧凑' : MOBILE_CAL_HOUR_PX() <= 56 ? '标准' : '宽松', action: () => { closePopover(); openCalendarDensityMenu(); } }] : []),
    { label: '回到今日', icon: 'ico-today', action: () => {
      ui.calCursor = Date.now();
      ui.calSelectedDay = startOfDay(new Date()).getTime();
      saveUI(); closePopover(); renderAll();
    }},
  );
  showPopover(items);
}

// =========================================================
// ===== 日程模板规划 sheet (计划模式专属) =====
// =========================================================
function openDayTemplatesSheet() {
  _ensurePlanState();
  const renderBody = () => {
    const tpls = state.dayTemplates;
    const assigns = state.dayTemplateAssignments;
    const fmtDur = (mn) => {
      const h = Math.floor(mn / 60), m2 = mn % 60;
      if (h && m2) return `${h}h${m2}m`;
      if (h) return `${h}h`;
      return `${m2}m`;
    };
    // 模板卡片: 单行紧凑 — icon + 名 + (段数·总时长) + ›  点整张卡进编辑
    const tplCardHtml = tpls.length
      ? tpls.map(t => {
          const iconHtml = renderCustomIconHtml(t.icon, '', t.color) || `<span class="ico-calendar" style="color:${esc(t.color || 'var(--accent)')}"></span>`;
          const blocks = (t.blocks || []).slice();
          const totalMin = blocks.reduce((s, b) => s + Math.max(0, (b.endMin - b.startMin)), 0);
          const summary = blocks.length
            ? `${blocks.length} 段 · ${fmtDur(totalMin)}`
            : '空模板';
          return `<div class="dt-card" style="--card-accent:${esc(t.color || 'var(--accent)')};" data-edit-tpl="${esc(t.id)}">
            <span class="dt-card-icon">${iconHtml}</span>
            <div class="dt-card-main">
              <span class="dt-card-name">${esc(t.name || '未命名模板')}</span>
              <span class="dt-card-summary">${esc(summary)}</span>
            </div>
            <span class="dt-card-edit-mark">›</span>
          </div>`;
        }).join('')
      : '<div class="dt-empty">还没有模板,点下方添加</div>';
    // 周分配 — 横向 7 列 chip
    const assignHtml = _PLAN_WEEKDAYS.map((wd, i) => {
      const tplId = assigns[String(i)];
      const tpl = tplId ? state.dayTemplates.find(x => x.id === tplId) : null;
      const color = tpl ? (tpl.color || 'var(--accent)') : '';
      const tplName = tpl ? (tpl.name || '未命名') : '无';
      const iconHtml = (tpl && tpl.icon)
        ? (renderCustomIconHtml(tpl.icon, 'dt-chip-ico', color) || `<span class="dt-chip-dot" style="background:${esc(color)};"></span>`)
        : (tpl ? `<span class="dt-chip-dot" style="background:${esc(color)};"></span>` : `<span class="dt-chip-dot dt-chip-dot-empty"></span>`);
      return `<button class="dt-chip ${tpl?'has-tpl':'empty'}" data-assign-dow="${i}" title="${esc(wd)} → ${esc(tplName)}">
        <span class="dt-chip-wd">${esc(wd)}</span>
        ${iconHtml}
        <span class="dt-chip-name ${tpl?'':'dt-mute'}">${esc(tplName)}</span>
      </button>`;
    }).join('');
    // 周时长统计 — 同桌面: 同段多 tag 各计一份, 日均按该 tag 出现的天数算
    const stats = _planWeeklyTagStats();
    let statsHtml = '';
    if (stats.totalAssignedDays) {
      const rows = Array.from(stats.tagMinutes.entries()).sort((a, b) => b[1] - a[1]);
      if (rows.length || stats.untaggedMinutes) {
        const rowHtml = rows.map(([tg, mn]) => {
          const c = colorOfTag(tg);
          const days = stats.tagDays.get(tg) || 1;
          return `<div class="dt-stat-row">
            <span class="dt-stat-dot" style="background:${esc(c)}"></span>
            <span class="dt-stat-name">${esc(tg)}</span>
            <span class="dt-stat-total">${_planFmtMinutesHM(mn)} · ${days}天</span>
            <span class="dt-stat-avg">日均 ${_planFmtMinutesHM(mn / days)}</span>
          </div>`;
        }).join('');
        const untagHtml = stats.untaggedMinutes
          ? `<div class="dt-stat-row dt-stat-row-untag">
               <span class="dt-stat-dot" style="background:transparent;border:1px dashed var(--border-soft);"></span>
               <span class="dt-stat-name">未打标签</span>
               <span class="dt-stat-total">${_planFmtMinutesHM(stats.untaggedMinutes)} · ${stats.untaggedDays || 1}天</span>
               <span class="dt-stat-avg">日均 ${_planFmtMinutesHM(stats.untaggedMinutes / (stats.untaggedDays || 1))}</span>
             </div>`
          : '';
        statsHtml = `
          <div class="dt-section-title" style="margin-top:18px;">周时长统计</div>
          <div class="dt-stat-meta">日均 = 该 tag 总时长 / 该 tag 出现的天数</div>
          <div class="dt-stat-list">${rowHtml}${untagHtml}</div>`;
      }
    }
    return `
      <div class="sheet-handle"></div>
      <div class="sheet-content dt-sheet">
        <div class="dt-section-title">模板</div>
        <div class="dt-list">${tplCardHtml}</div>
        <button class="dt-add-btn" data-action="dt-add"><span class="ico-plus"></span>新建模板</button>
        <div class="dt-section-title" style="margin-top:18px;">周分配</div>
        <div class="dt-assign-grid">${assignHtml}</div>
        ${statsHtml}
        <div class="dt-tip">关闭计划模式后这些设置仍然保留, 下次开启计划模式直接生效。</div>
      </div>
    `;
  };
  const bindAll = (body) => {
    body.querySelectorAll('[data-edit-tpl]').forEach(el => el.onclick = () => {
      openEditDayTemplateSheet(el.dataset.editTpl);
    });
    const addBtn = body.querySelector('[data-action="dt-add"]');
    if (addBtn) addBtn.onclick = () => {
      const tpl = {
        id: 'dt-' + Math.random().toString(36).slice(2, 10),
        name: '新模板',
        color: _PLAN_PRESET_COLORS[state.dayTemplates.length % _PLAN_PRESET_COLORS.length],
        icon: '',
        blocks: [],
      };
      state.dayTemplates.push(tpl);
      pushState();
      openEditDayTemplateSheet(tpl.id);
    };
    body.querySelectorAll('[data-assign-dow]').forEach(el => el.onclick = () => {
      const dow = el.dataset.assignDow;
      openAssignTemplateForDowPopover(dow, el);
    });
  };
  // 注意: 不能再额外裹一层 <div> — sheet-body 是 flex column, 外层 div 会破坏
  //       .sheet-content 的 flex:1+overflow:auto, 导致内容超过 sheet 时无法下滑
  showSheet(renderBody(), (body) => bindAll(body));
}

function openAssignTemplateForDowPopover(dow, anchorEl) {
  _ensurePlanState();
  const items = [];
  const curId = state.dayTemplateAssignments[String(dow)];
  items.push({ label: '不使用模板', icon: 'ico-x', stateText: !curId ? '已选' : '', action: () => {
    delete state.dayTemplateAssignments[String(dow)];
    pushState(); closePopover();
    openDayTemplatesSheet();
  } });
  if (state.dayTemplates.length) items.push({ divider: true });
  for (const t of state.dayTemplates) {
    const dotHtml = `<span class="color-dot" style="background:${esc(t.color || 'var(--accent)')}"></span>`;
    items.push({
      label: t.name || '未命名',
      iconHtml: dotHtml,
      stateText: curId === t.id ? '已选' : '',
      action: () => {
        state.dayTemplateAssignments[String(dow)] = t.id;
        pushState(); closePopover();
        openDayTemplatesSheet();
      },
    });
  }
  showPopover(items, { anchor: anchorEl });
}

// 单模板编辑 sheet — 24h 时间轴拖动划区
function openEditDayTemplateSheet(tplId) {
  _ensurePlanState();
  const tpl = _dayTemplateById(tplId);
  if (!tpl) { showToast('模板不存在'); return; }
  if (!Array.isArray(tpl.blocks)) tpl.blocks = [];

  // 像素/分钟 = HOUR_PX / 60; HOUR_PX 取窄一些, 24h 视图能塞进 sheet 不过分长
  const HOUR_PX = 26;
  const TOTAL_PX = HOUR_PX * 24;

  // 拖动 / 编辑 状态 (局部)
  const ed = {
    pickedBlockId: null,   // 当前选中的 block (用于显示编辑面板)
    dragMode: null,        // 'create' | 'move' | 'resize-start' | 'resize-end' | null
    dragBlockId: null,
    dragStartY: 0,
    dragStartMin: 0,
    dragOrigStart: 0,
    dragOrigEnd: 0,
    // 临时新建块的 min/max
    newStartMin: 0,
    newEndMin: 0,
  };

  const _snap = (min) => Math.max(0, Math.min(1440, Math.round(min / 5) * 5));
  const _fmtMin = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

  const renderBody = () => {
    const iconHtml = renderCustomIconHtml(tpl.icon, '', tpl.color) || `<span class="ico-calendar" style="color:${esc(tpl.color || 'var(--accent)')}"></span>`;
    // 24h hour 线 + 单独 hour 标签 gutter (避免被 .dte-timeline 的 overflow:hidden 裁掉)
    let hourLinesHtml = '';
    let hourLabelsHtml = '';
    for (let h = 0; h < 24; h++) {
      hourLinesHtml += `<div class="dte-hour-line" style="top:${h * HOUR_PX}px;"></div>`;
      hourLabelsHtml += `<div class="dte-hour-label" style="top:${h * HOUR_PX}px;">${pad(h)}:00</div>`;
    }
    // 已存在的块
    const blocksHtml = tpl.blocks.slice().sort((a, b) => a.startMin - b.startMin).map(b => {
      const top = b.startMin * HOUR_PX / 60;
      const height = Math.max(8, (b.endMin - b.startMin) * HOUR_PX / 60);
      const color = b.color || tpl.color || 'var(--accent)';
      const sel = ed.pickedBlockId === b.id ? ' selected' : '';
      // 块上小 tag 点 (最多 3 个, 多了显示 +N)
      const blockTags = Array.isArray(b.tags) ? b.tags : [];
      const tagDotsHtml = blockTags.length
        ? `<span class="dte-block-tags">${blockTags.slice(0,3).map(tg => `<span class="dte-block-tag-dot" style="background:${esc(colorOfTag(tg))}" title="${esc(tg)}"></span>`).join('')}${blockTags.length > 3 ? `<span class="dte-block-tag-more">+${blockTags.length - 3}</span>` : ''}</span>`
        : '';
      return `<div class="dte-block${sel}" data-block-id="${esc(b.id)}" style="top:${top}px;height:${height}px;--block-color:${esc(color)};">
        <span class="dte-block-resize dte-block-resize-top" data-resize="start" data-block-id="${esc(b.id)}"></span>
        <span class="dte-block-name">${esc(b.name || '')}</span>
        <span class="dte-block-time">${_fmtMin(b.startMin)} - ${_fmtMin(b.endMin)}</span>
        ${tagDotsHtml}
        <span class="dte-block-resize dte-block-resize-bot" data-resize="end" data-block-id="${esc(b.id)}"></span>
      </div>`;
    }).join('');

    // 选中块的编辑面板 — 改成浮窗 popup, 不再占用 timeline 下方空间
    // (原来 inline 在 sheet-content 底部, 加上 24h 时间轴撑得 sheet 几乎看不见编辑栏)
    const picked = ed.pickedBlockId ? tpl.blocks.find(b => b.id === ed.pickedBlockId) : null;
    let pickedPopupHtml = '';
    if (picked) {
      const pickedTags = Array.isArray(picked.tags) ? picked.tags : [];
      const tagChipsHtml = pickedTags.map(tg => {
        const c = colorOfTag(tg);
        return `<span class="dp-tag-chip" style="background:color-mix(in srgb,${esc(c)} 24%,transparent);color:${esc(c)};">
          <button class="tag-chip-label" data-replace-block-tag="${esc(tg)}" title="替换标签">${esc(tg)}</button>
          <button class="dp-tag-chip-x" data-remove-block-tag="${esc(tg)}" title="移除">×</button>
        </span>`;
      }).join('');
      const datalistId = `plan-tpl-tags-${picked.id}`;
      const suggestList = _planCollectAllTags().filter(t => !pickedTags.includes(t));
      pickedPopupHtml = `
        <div class="dte-edit-popup-mask" data-action="dte-close-edit-popup"></div>
        <div class="dte-edit-popup" role="dialog" aria-label="编辑时间段">
          <div class="dte-edit-popup-head">
            <span class="dte-edit-popup-title">编辑时间段</span>
            <button class="dte-popup-close" data-action="dte-close-edit-popup" aria-label="关闭">×</button>
          </div>
          <div class="dte-edit-row">
            <input class="dte-edit-name" type="text" value="${esc(picked.name || '')}" placeholder="时间段名称, 如 工作 / 午休">
          </div>
          <div class="dte-edit-row dte-edit-time-row">
            <input class="dte-edit-time" type="time" data-time-field="start" value="${_fmtMin(picked.startMin)}">
            <span class="dte-edit-time-sep">—</span>
            <input class="dte-edit-time" type="time" data-time-field="end" value="${_fmtMin(picked.endMin)}">
          </div>
          <div class="dte-edit-row dte-color-row">
            <span class="dte-edit-label">颜色</span>
            <div class="ep-color-swatches">
              ${_planSwatchesHtml({ currentColor: picked.color || '', action: 'pick-color', allowNone: true, nativeId: 'dte-block-color-native' })}
            </div>
          </div>
          <div class="dte-edit-row dte-tag-row">
            <span class="dte-edit-label">标签</span>
            <div class="dp-tags-row">
              ${tagChipsHtml}
              <input type="text" class="dp-tag-add" id="dte-block-add-tag" placeholder="加标签, 回车 (与任务共享)" list="${datalistId}" />
              <datalist id="${datalistId}">
                ${suggestList.map(t => `<option value="${esc(t)}"></option>`).join('')}
              </datalist>
            </div>
          </div>
          <div class="dte-edit-row">
            <button class="dte-del-block" data-del-block="${esc(picked.id)}">删除该时间段</button>
          </div>
        </div>`;
    }

    return `
      <div class="sheet-handle"></div>
      <div class="dte-head">
        <button class="dte-back" data-action="dte-back">< 模板列表</button>
        <input class="dte-name-input" id="dte-name" type="text" value="${esc(tpl.name || '')}" placeholder="模板名" />
        <button class="dte-del-tpl" data-action="dte-del-tpl">删除</button>
      </div>
      <div class="dte-meta-row">
        <span class="dte-icon-box" data-action="dte-pick-icon" title="设置图标">${iconHtml}</span>
        <div class="dte-color-row-top">
          ${_planSwatchesHtml({ currentColor: tpl.color || '', action: 'tpl-color', allowNone: false, nativeId: 'dte-tpl-color-native' })}
        </div>
      </div>
      <div class="sheet-content dte-content">
        <div class="dte-tip">空白处拖动 → 新建段; 单击进入选中, 整段可上下拖动; 顶/底手柄调起止</div>
        <div class="dte-timeline-wrap" style="height:${TOTAL_PX}px;">
          <div class="dte-hour-gutter">${hourLabelsHtml}</div>
          <div class="dte-timeline" id="dte-timeline" style="height:${TOTAL_PX}px;">
            ${hourLinesHtml}
            ${blocksHtml}
          </div>
        </div>
      </div>
      ${pickedPopupHtml}
    `;
  };

  const rerender = () => {
    const sb = $('sheet-body');
    if (!sb) return;
    sb.innerHTML = `<div>${renderBody()}</div>`;
    bindAll(sb);
  };

  const bindAll = (body) => {
    // 顶部模板名 input
    const nameInp = body.querySelector('#dte-name');
    if (nameInp) nameInp.oninput = () => { tpl.name = nameInp.value; };

    // 顶部色板 (palette swatches)
    body.querySelectorAll('[data-tpl-color]').forEach(el => {
      // input[type="color"] 用 change, button 用 click
      if (el.tagName === 'INPUT') {
        el.onchange = () => { tpl.color = el.value; pushState(); rerender(); };
      } else {
        el.onclick = () => { tpl.color = el.dataset.tplColor; pushState(); rerender(); };
      }
    });

    // 图标 — 简单 prompt (mobile 没图标库管理 UI, 至少能粘 svg)
    const iconBox = body.querySelector('[data-action="dte-pick-icon"]');
    if (iconBox) iconBox.onclick = () => openTemplateIconPicker(tpl, () => {
      pushState();
      // picker 切走 sheet 内容, 用 openEditDayTemplateSheet 重新打开本 sheet
      openEditDayTemplateSheet(tpl.id);
    });

    // 返回 & 删模板
    const backBtn = body.querySelector('[data-action="dte-back"]');
    if (backBtn) backBtn.onclick = () => { pushState(); openDayTemplatesSheet(); };
    const delTplBtn = body.querySelector('[data-action="dte-del-tpl"]');
    if (delTplBtn) delTplBtn.onclick = () => {
      if (!confirm('删除该模板?周分配中引用它的日子会改为"无模板"。')) return;
      state.dayTemplates = state.dayTemplates.filter(t => t.id !== tpl.id);
      // 清掉对该模板的分配
      Object.keys(state.dayTemplateAssignments).forEach(k => {
        if (state.dayTemplateAssignments[k] === tpl.id) delete state.dayTemplateAssignments[k];
      });
      pushState();
      openDayTemplatesSheet();
    };

    // 块点击 → 选中
    body.querySelectorAll('.dte-block').forEach(el => {
      el.addEventListener('click', (ev) => {
        // resize 把子上的 click 不冒到这里, 但 safari 偶尔冒, 加守门
        if (ev.target && ev.target.classList && ev.target.classList.contains('dte-block-resize')) return;
        ed.pickedBlockId = el.dataset.blockId;
        rerender();
      });
    });

    // 编辑面板内的输入
    const editNameInp = body.querySelector('.dte-edit-name');
    if (editNameInp) editNameInp.oninput = () => {
      const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
      if (b) b.name = editNameInp.value;
    };
    body.querySelectorAll('[data-time-field]').forEach(inp => {
      inp.onchange = () => {
        const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
        if (!b) return;
        const [hh, mm] = inp.value.split(':').map(x => parseInt(x, 10));
        const v = (hh * 60 + mm) || 0;
        if (inp.dataset.timeField === 'start') b.startMin = Math.min(v, b.endMin - 5);
        else b.endMin = Math.max(v, b.startMin + 5);
        pushState();
        rerender();
      };
    });
    // 块颜色 swatches + 原生 HSV (input[type=color] 走 change 事件)
    body.querySelectorAll('[data-pick-color]').forEach(el => {
      if (el.tagName === 'INPUT') {
        el.onchange = () => {
          const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
          if (!b) return;
          b.color = el.value;
          pushState();
          rerender();
        };
      } else {
        el.onclick = () => {
          const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
          if (!b) return;
          b.color = el.dataset.pickColor;
          pushState();
          rerender();
        };
      }
    });
    // 块加标签 — 共享 state.settings.tags 库
    const addTagInp = body.querySelector('#dte-block-add-tag');
    if (addTagInp) addTagInp.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const name = (addTagInp.value || '').trim();
      if (!name) return;
      const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
      if (!b) return;
      if (!Array.isArray(b.tags)) b.tags = [];
      if (!b.tags.includes(name)) b.tags.push(name);
      _planEnsureTagRegistered(name);
      pushState();
      addTagInp.value = '';
      rerender();
    });
    body.querySelectorAll('[data-replace-block-tag]').forEach(el => el.onclick = ev => {
      ev.stopPropagation();
      _showTagReplacement(el, el.dataset.replaceBlockTag, next => {
        const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
        if (!b) return;
        b.tags = [...new Set((b.tags || []).map(t => t === el.dataset.replaceBlockTag ? next : t))];
        b.updatedAt = Date.now(); pushState(); rerender();
      });
    });
    body.querySelectorAll('[data-remove-block-tag]').forEach(el => el.onclick = (ev) => {
      ev.stopPropagation();
      const b = tpl.blocks.find(x => x.id === ed.pickedBlockId);
      if (!b || !Array.isArray(b.tags)) return;
      b.tags = b.tags.filter(t => t !== el.dataset.removeBlockTag);
      pushState();
      rerender();
    });
    const delBlockBtn = body.querySelector('[data-del-block]');
    if (delBlockBtn) delBlockBtn.onclick = () => {
      tpl.blocks = tpl.blocks.filter(x => x.id !== ed.pickedBlockId);
      ed.pickedBlockId = null;
      pushState();
      rerender();
    };

    // 浮窗关闭: × 按钮 / 点 mask 都关
    body.querySelectorAll('[data-action="dte-close-edit-popup"]').forEach(el => el.onclick = (ev) => {
      ev.stopPropagation();
      ed.pickedBlockId = null;
      rerender();
    });

    // 时间轴 — 空白拖动 = 创建; resize 手柄拖动 = 调起止
    const timeline = body.querySelector('#dte-timeline');
    if (!timeline) return;
    const yToMin = (clientY) => {
      const rect = timeline.getBoundingClientRect();
      const y = clientY - rect.top;
      return _snap(y / HOUR_PX * 60);
    };
    let activePointerId = null;
    let previewEl = null;
    let dragMoved = false;
    let dragStartMin = 0;     // move 模式按下时鼠标对应的分钟
    const onPointerDown = (ev) => {
      dragMoved = false;
      // resize 手柄优先
      const handle = ev.target.closest && ev.target.closest('.dte-block-resize');
      if (handle) {
        const b = tpl.blocks.find(x => x.id === handle.dataset.blockId);
        if (!b) return;
        ed.dragMode = handle.dataset.resize === 'start' ? 'resize-start' : 'resize-end';
        ed.dragBlockId = b.id;
        ed.dragOrigStart = b.startMin; ed.dragOrigEnd = b.endMin;
        activePointerId = ev.pointerId;
        try { timeline.setPointerCapture(activePointerId); } catch (_) {}
        ev.preventDefault();
        return;
      }
      // 点已有块: 选中态 → 进入 move; 未选中态 → 不拦截 (block click 走选中)
      const blockEl = ev.target.closest && ev.target.closest('.dte-block');
      if (blockEl && !blockEl.classList.contains('dte-block-preview')) {
        if (blockEl.classList.contains('selected')) {
          const b = tpl.blocks.find(x => x.id === blockEl.dataset.blockId);
          if (!b) return;
          ed.dragMode = 'move';
          ed.dragBlockId = b.id;
          ed.dragOrigStart = b.startMin; ed.dragOrigEnd = b.endMin;
          dragStartMin = yToMin(ev.clientY);
          activePointerId = ev.pointerId;
          try { timeline.setPointerCapture(activePointerId); } catch (_) {}
          ev.preventDefault();
        }
        return;
      }
      // 空白拖动 = 创建新块
      ed.dragMode = 'create';
      ed.newStartMin = yToMin(ev.clientY);
      ed.newEndMin = ed.newStartMin + 30;
      activePointerId = ev.pointerId;
      try { timeline.setPointerCapture(activePointerId); } catch (_) {}
      // 预览块
      previewEl = document.createElement('div');
      previewEl.className = 'dte-block dte-block-preview';
      previewEl.style.setProperty('--block-color', tpl.color || 'var(--accent)');
      timeline.appendChild(previewEl);
      _updatePreview();
      ev.preventDefault();
    };
    const _updatePreview = () => {
      if (!previewEl) return;
      const a = Math.min(ed.newStartMin, ed.newEndMin);
      const b = Math.max(ed.newStartMin, ed.newEndMin);
      previewEl.style.top = (a * HOUR_PX / 60) + 'px';
      previewEl.style.height = Math.max(8, (b - a) * HOUR_PX / 60) + 'px';
      previewEl.textContent = `${_fmtMin(a)} - ${_fmtMin(b)}`;
    };
    const onPointerMove = (ev) => {
      if (activePointerId == null || ev.pointerId !== activePointerId) return;
      dragMoved = true;
      const min = yToMin(ev.clientY);
      if (ed.dragMode === 'create') {
        ed.newEndMin = min;
        _updatePreview();
      } else if (ed.dragMode === 'resize-start') {
        const b = tpl.blocks.find(x => x.id === ed.dragBlockId);
        if (b) { b.startMin = Math.min(min, b.endMin - 5); _liveRedrawBlocks(); }
      } else if (ed.dragMode === 'resize-end') {
        const b = tpl.blocks.find(x => x.id === ed.dragBlockId);
        if (b) { b.endMin = Math.max(min, b.startMin + 5); _liveRedrawBlocks(); }
      } else if (ed.dragMode === 'move') {
        const b = tpl.blocks.find(x => x.id === ed.dragBlockId);
        if (!b) return;
        const len = ed.dragOrigEnd - ed.dragOrigStart;
        let newStart = ed.dragOrigStart + (min - dragStartMin);
        if (newStart < 0) newStart = 0;
        if (newStart + len > 1440) newStart = 1440 - len;
        b.startMin = _snap(newStart);
        b.endMin = b.startMin + len;
        _liveRedrawBlocks();
      }
    };
    const _liveRedrawBlocks = () => {
      // 只更新尺寸, 不重渲整个 sheet (避免拖动期间 layout 跳)
      timeline.querySelectorAll('.dte-block:not(.dte-block-preview)').forEach(el => {
        const b = tpl.blocks.find(x => x.id === el.dataset.blockId);
        if (!b) return;
        el.style.top = (b.startMin * HOUR_PX / 60) + 'px';
        el.style.height = Math.max(8, (b.endMin - b.startMin) * HOUR_PX / 60) + 'px';
        const tEl = el.querySelector('.dte-block-time');
        if (tEl) tEl.textContent = `${_fmtMin(b.startMin)} - ${_fmtMin(b.endMin)}`;
      });
    };
    const onPointerUp = (ev) => {
      if (activePointerId == null || ev.pointerId !== activePointerId) return;
      try { timeline.releasePointerCapture(activePointerId); } catch (_) {}
      activePointerId = null;
      if (ed.dragMode === 'create') {
        const a = Math.min(ed.newStartMin, ed.newEndMin);
        const b = Math.max(ed.newStartMin, ed.newEndMin);
        if (b - a >= 5) {
          const nb = {
            id: 'b-' + Math.random().toString(36).slice(2, 8),
            startMin: a, endMin: b, name: '', color: '',
          };
          tpl.blocks.push(nb);
          ed.pickedBlockId = nb.id;
          pushState();
        }
        if (previewEl && previewEl.parentNode) previewEl.parentNode.removeChild(previewEl);
        previewEl = null;
        rerender();
      } else if (ed.dragMode === 'resize-start' || ed.dragMode === 'resize-end' || ed.dragMode === 'move') {
        if (dragMoved) {
          pushState();
          rerender();
        }
      }
      ed.dragMode = null;
      ed.dragBlockId = null;
      dragMoved = false;
    };
    timeline.addEventListener('pointerdown', onPointerDown);
    timeline.addEventListener('pointermove', onPointerMove);
    timeline.addEventListener('pointerup', onPointerUp);
    timeline.addEventListener('pointercancel', onPointerUp);
  };

  // 同 openDayTemplatesSheet: 不能裹外层 div, 否则 .sheet-content 不滚, 24h 时间轴看不全
  showSheet(renderBody(), (body) => bindAll(body));
}

// 模板图标 — 简易 picker: 选已有 lib 项 / 粘贴 SVG 新建
function openTemplateIconPicker(tpl, onDone) {
  if (!state.settings) state.settings = {};
  if (!Array.isArray(state.settings.iconLib)) state.settings.iconLib = [];
  const lib = state.settings.iconLib;
  const libHtml = lib.length
    ? lib.map(it => {
        const sel = tpl.icon === ('lib:' + it.id) ? ' selected' : '';
        return `<button class="dt-icon-pick${sel}" data-pick-icon="lib:${esc(it.id)}" title="${esc(it.name || '')}">${it.content}</button>`;
      }).join('')
    : '<div class="dt-icon-empty">图标库为空,粘贴 SVG 添加</div>';
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="dt-section-title">选择图标</div>
      <div class="dt-icon-grid">
        ${libHtml}
        <button class="dt-icon-pick dt-icon-clear" data-pick-icon="" title="无图标">×</button>
      </div>
      <div class="dt-section-title" style="margin-top:18px;">粘贴新 SVG</div>
      <textarea id="dt-svg-input" class="dt-svg-input" rows="4" placeholder="<svg ...>...</svg>"></textarea>
      <button class="dt-icon-add" data-action="dt-icon-add">添加到图标库</button>
    </div>
  `, (body) => {
    body.querySelectorAll('[data-pick-icon]').forEach(el => el.onclick = () => {
      tpl.icon = el.dataset.pickIcon;
      if (typeof onDone === 'function') onDone();   // 上层重新 showSheet 覆盖 picker
    });
    const addBtn = body.querySelector('[data-action="dt-icon-add"]');
    if (addBtn) addBtn.onclick = () => {
      const txt = (body.querySelector('#dt-svg-input').value || '').trim();
      if (!txt || !/<svg[\s\S]*<\/svg>/i.test(txt)) { showToast('请粘贴完整 SVG 标记'); return; }
      const it = {
        id: 'ic-' + Math.random().toString(36).slice(2, 8),
        name: '自定义',
        content: txt,
      };
      lib.push(it);
      tpl.icon = 'lib:' + it.id;
      if (typeof onDone === 'function') onDone();
    };
  });
}

// ----- 右抽屉(任务侧栏)-----
function openCalendarSidebar() {
  $('drawer-right').classList.remove('hidden');
  requestAnimationFrame(() => $('drawer-right').classList.add('open'));
  renderCalendarSidebar();
}
function closeCalendarSidebar() {
  $('drawer-right').classList.remove('open');
  setTimeout(() => $('drawer-right').classList.add('hidden'), 280);
}
// 侧栏 tag section 的展开状态 — 记忆在 ui (在 sheet 关掉之间保留)
if (!ui.calSideTagExpanded) ui.calSideTagExpanded = new Set();

function renderCalendarSidebar() {
  const body = $('drawer-right-body');
  if (!body) return;
  const dms = ui.calSelectedDay || startOfDay(new Date()).getTime();
  const tks = tasksOnDay(dms);
  const undone = tks.filter(t => !t.done);
  const done = tks.filter(t => t.done);
  const dt = new Date(dms);
  let html = `<div class="drawer-right-head">
    <div class="drawer-right-title">${dt.getMonth()+1} 月 ${dt.getDate()} 日</div>
    <div class="drawer-right-sub">${tks.length} 条任务</div>
  </div>`;
  html += `<div class="drawer-body">`;
  if (undone.length) html += `<div class="card-list">${undone.map(taskCardHtml).join('')}</div>`;
  if (done.length && state.settings.calShowDone !== false) {
    html += `<div class="section-title">已完成 (${done.length})</div>`;
    html += `<div class="card-list">${done.map(taskCardHtml).join('')}</div>`;
  }
  if (!tks.length) html += `<div class="empty" style="padding:24px;">这天没有任务</div>`;

  // === 标签 section — 只列规划标签 (dayTemplate 上的 tag), 不混项目自带 tag ===
  // 项目/任务通过 .tags / .workTags 名字匹配, 由用户自己同名
  const planTagsSet = new Set();
  for (const dt of (state.dayTemplates || [])) {
    for (const b of (dt.blocks || [])) {
      for (const tg of (b.tags || [])) planTagsSet.add(tg);
    }
  }
  const allTags = Array.from(planTagsSet).sort((a, b) => a.localeCompare(b));
  if (allTags.length) {
    html += `<div class="section-title">标签</div><div class="cal-side-tags">`;
    for (const tg of allTags) {
      const tagKey = 'tag:' + tg;
      const expanded = ui.calSideTagExpanded.has(tagKey);
      const c = colorOfTag(tg);
      const taskItems = (state.tasks || []).filter(t =>
        !t.archived && !t.done && Array.isArray(t.tags) && t.tags.includes(tg)
      );
      // 项目 — tags (任务面板) ∪ workTags (画廊) 任一命中
      const projItems = (state.projects || []).filter(p =>
        !p.archived &&
        ((Array.isArray(p.tags) && p.tags.includes(tg)) ||
         (Array.isArray(p.workTags) && p.workTags.includes(tg)))
      );
      const totalNum = taskItems.length + projItems.length;
      html += `<div class="cal-side-tag-group ${expanded?'expanded':''}">
        <button class="cal-side-tag-head" data-cal-side-tag="${esc(tg)}">
          <span class="cal-side-tag-chevron ico-chevron-right"></span>
          <span class="cal-side-tag-dot" style="background:${esc(c)}"></span>
          <span class="cal-side-tag-name">${esc(tg)}</span>
          <span class="cal-side-tag-num">${totalNum}</span>
        </button>`;
      if (expanded) {
        if (!totalNum) {
          html += `<div class="cal-side-tag-empty">该标签下没有内容</div>`;
        } else {
          // 任务在前
          html += `<div class="cal-side-tag-list">`;
          html += taskItems.map(taskCardHtml).join('');
          // 项目在后 — 简洁 row (色点 + 名 + 图标)
          for (const p of projItems) {
            const iconHtml = renderCustomIconHtml(p.icon, '', p.color)
              || `<span class="ico-folder" style="color:${esc(p.color || 'var(--text-dim)')}"></span>`;
            html += `<button class="cal-side-tag-proj" data-cal-tag-proj-id="${esc(p.id)}">
              <span class="cal-side-tag-proj-icon">${iconHtml}</span>
              <span class="cal-side-tag-proj-name">${esc(p.name || '未命名项目')}</span>
              ${p.kind === 'tasklist' ? '<span class="cal-side-tag-proj-kind">清单</span>' : ''}
            </button>`;
          }
          html += `</div>`;
        }
      }
      html += `</div>`;
    }
    html += `</div>`;
  }

  html += `</div>`;
  body.innerHTML = html;
  bindTaskCards(body);
  // 侧栏 tag chevron 点击 → 展开/收起
  body.querySelectorAll('[data-cal-side-tag]').forEach(el => el.onclick = () => {
    const tagKey = 'tag:' + el.dataset.calSideTag;
    if (ui.calSideTagExpanded.has(tagKey)) ui.calSideTagExpanded.delete(tagKey);
    else ui.calSideTagExpanded.add(tagKey);
    renderCalendarSidebar();
  });
  // 标签下的项目行 — 点 → 跳到该项目页 + 收起侧栏
  body.querySelectorAll('[data-cal-tag-proj-id]').forEach(el => el.onclick = () => {
    const pid = el.dataset.calTagProjId;
    closeCalendarSidebar();
    ui.selectedKind = 'project';
    ui.selectedId = pid;
    ui.tab = 'tasks';
    saveUI();
    renderAll();
  });
}

// =========================================================
// ===== 统计 tab =====
// =========================================================
function renderStatsTab(view) {
  const sessions = state.sessions || [];
  const today0 = startOfDay(new Date()).getTime();
  const week0 = startOfWeek(new Date()).getTime();
  const minOf = (s) => Math.max(0, (s.duration || 0) / 60000);
  const todayMin = Math.round(sessions.filter(s => s.startedAt >= today0).reduce((a,s) => a+minOf(s), 0));
  const weekMin = Math.round(sessions.filter(s => s.startedAt >= week0).reduce((a,s) => a+minOf(s), 0));
  const totalMin = Math.round(sessions.reduce((a,s) => a+minOf(s), 0));

  // 最近 7 天每日专注分钟
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDays(startOfDay(new Date()), -i);
    const a = d.getTime(), b = a + 86400000;
    const m = Math.round(sessions.filter(s => s.startedAt >= a && s.startedAt < b).reduce((acc,s) => acc + minOf(s), 0));
    days.push({ d, min: m });
  }
  const max = Math.max(60, ...days.map(x => x.min));

  // 最近 7 天每日完成任务数
  const doneDays = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDays(startOfDay(new Date()), -i);
    const a = d.getTime(), b = a + 86400000;
    const c = state.tasks.filter(t => t.done && t.doneAt && t.doneAt >= a && t.doneAt < b).length;
    doneDays.push({ d, c });
  }
  const maxDone = Math.max(3, ...doneDays.map(x => x.c));

  view.innerHTML = `
    <div class="stat-grid">
      <div class="stat-card"><div class="stat-num">${todayMin}<span>分</span></div><div class="stat-label">今日专注</div></div>
      <div class="stat-card"><div class="stat-num">${weekMin}<span>分</span></div><div class="stat-label">本周专注</div></div>
      <div class="stat-card"><div class="stat-num">${state.tasks.filter(t=>t.done).length}</div><div class="stat-label">累计完成</div></div>
      <div class="stat-card"><div class="stat-num">${Math.round(totalMin/60)}<span>时</span></div><div class="stat-label">累计专注</div></div>
    </div>
    <div class="section-title">最近 7 天专注分钟</div>
    <div class="stat-bars">
      ${days.map(x => `<div class="stat-bar-col">
        <div class="stat-bar" style="height:${(x.min/max*100)|0}%"><span>${x.min || ''}</span></div>
        <div class="stat-bar-label">${x.d.getMonth()+1}/${x.d.getDate()}</div>
      </div>`).join('')}
    </div>
    <div class="section-title">最近 7 天完成任务</div>
    <div class="stat-bars">
      ${doneDays.map(x => `<div class="stat-bar-col">
        <div class="stat-bar accent2" style="height:${(x.c/maxDone*100)|0}%"><span>${x.c || ''}</span></div>
        <div class="stat-bar-label">${x.d.getMonth()+1}/${x.d.getDate()}</div>
      </div>`).join('')}
    </div>
  `;
}

// =========================================================
// ===== 设置 tab =====
// =========================================================
function renderSettingsTab(view) {
  if (ui.settingsPage === 'appearance') return renderSettingsAppearance(view);
  if (ui.settingsPage === 'system')     return renderSettingsSystem(view);
  if (ui.settingsPage === 'templates')  return renderSettingsTemplates(view);
  if (ui.settingsPage === 'account')    return renderSettingsAccount(view);
  if (ui.settingsPage === 'about')      return renderSettingsAbout(view);
  return renderSettingsRoot(view);
}

function _settingsRowCard(page, icon, title) {
  return `<button class="settings-cat-row" data-action="open-settings-page" data-page="${page}">
    <span class="settings-cat-icon ${icon}"></span>
    <span class="settings-cat-title">${esc(title)}</span>
    <span class="settings-cat-arrow ico-chevron-right"></span>
  </button>`;
}

function renderSettingsRoot(view) {
  view.innerHTML = `
    <div class="settings-cat-list">
      ${_settingsRowCard('appearance', 'ico-palette',  '外观')}
      ${_settingsRowCard('system',     'ico-grid',     '系统')}
      ${_settingsRowCard('templates',  'ico-template', '模板')}
    </div>
    <div class="settings-cat-list">
      ${_settingsRowCard('account', 'ico-user', '账号')}
      ${_settingsRowCard('about',   'ico-info', '关于')}
    </div>
  `;
  view.querySelectorAll('[data-action="open-settings-page"]').forEach(b => b.onclick = () => {
    ui.settingsPage = b.dataset.page;
    renderAll();
  });
}

function _renderMobileGlassBgSettings(s) {
  const g = s.glassBg || {};
  const type = g.type || 'gradient';
  const typeSeg = ['solid','gradient','image'].map(t => {
    const labelMap = { solid:'纯色', gradient:'渐变', image:'图片' };
    return `<button class="${type===t?'on':''}" data-action="glass-bg-type" data-type="${t}">${labelMap[t]}</button>`;
  }).join('');
  let detail = '';
  if (type === 'solid') {
    const c = g.solidColor || '#eef1f5';
    detail = `<label class="color-input-wrap"><input type="color" class="color-input" data-glass-field="solidColor" value="${esc(c)}"><span class="color-input-hex">${esc(c)}</span></label>`;
  } else if (type === 'gradient') {
    const f = (g.gradient && g.gradient.from) || '#e8eef5';
    const tCol = (g.gradient && g.gradient.to)   || '#c9d4e3';
    const a = (g.gradient && g.gradient.angle != null) ? +g.gradient.angle : 135;
    detail = `
      <label class="color-input-wrap"><span class="color-input-label">起</span><input type="color" class="color-input" data-glass-field="gradFrom" value="${esc(f)}"></label>
      <label class="color-input-wrap"><span class="color-input-label">止</span><input type="color" class="color-input" data-glass-field="gradTo" value="${esc(tCol)}"></label>
      <div class="settings-glass-angle">
        <input type="range" min="0" max="360" step="5" value="${a}" data-glass-field="gradAngle">
        <span class="settings-glass-angle-val">${a}°</span>
      </div>`;
  } else if (type === 'image') {
    const has = !!g.imageDataUrl;
    detail = `
      <button class="settings-mini-btn" data-action="glass-image-pick">${has ? '换图' : '选图'}</button>
      ${has ? `<button class="settings-mini-btn" data-action="glass-image-clear">清除</button>` : ''}
      ${has ? `<img class="settings-glass-img-preview" src="${esc(g.imageDataUrl)}" alt="">` : '<div class="settings-hint">建议横版,会自动压到 1600px JPEG</div>'}
    `;
  }
  const blur = (g.blur != null) ? +g.blur : 24;
  return `
    <div class="settings-row">
      <div class="settings-row-label">背景类型</div>
      <div class="settings-segment">${typeSeg}</div>
    </div>
    <div class="settings-row">
      <div class="settings-row-label">背景内容</div>
      <div class="settings-glass-detail">${detail}</div>
    </div>
    <div class="settings-row">
      <div class="settings-row-label">玻璃模糊</div>
      <div class="settings-glass-blur">
        <input type="range" min="0" max="60" step="2" value="${blur}" data-glass-field="blur">
        <span class="settings-glass-blur-val">${blur}px</span>
      </div>
    </div>`;
}
function renderSettingsAppearance(view) {
  const s = state.settings = state.settings || {};
  const themeMode  = s.theme || 'auto';
  const accent     = s.accentColor   || '#4cc26a';
  const contrast   = s.contrastColor || '';
  const bgPage     = s.bgPage        || '';
  const presets    = Array.isArray(s.themePresets) ? s.themePresets : [];
  const palettes   = Array.isArray(s.palettes) ? s.palettes : [];
  const activePid  = s.activePaletteId || (palettes[0] && palettes[0].id) || '';

  const themeBtns = [
    { id: 'light', label: '浅色' },
    { id: 'dark',  label: '深色' },
    { id: 'auto',  label: '跟随系统' },
  ].map(t => `<button class="${themeMode===t.id?'on':''}" data-action="set-theme" data-theme="${t.id}">${t.label}</button>`).join('');

  const presetCards = presets.map(tp => `
    <button class="theme-preset-card" data-action="apply-preset" data-preset-id="${esc(tp.id)}" title="${esc(tp.desc || tp.name || '')}">
      <div class="theme-preset-swatches">
        <span style="background:${esc(tp.bgPage || '#fff')}"></span>
        <span style="background:${esc(tp.accentColor || '#000')}"></span>
        <span style="background:${esc(tp.contrastColor || '#000')}"></span>
      </div>
      <div class="theme-preset-name">${esc(tp.name || '未命名')}</div>
    </button>
  `).join('');

  const paletteCards = palettes.map(p => {
    const dots = (p.colors || []).slice(0, 6).map(c => `<span class="palette-card-dot" style="background:${esc(c)}"></span>`).join('');
    const isDefault = p.id === activePid;
    return `<button class="palette-card ${isDefault?'is-default':''}" data-action="set-palette" data-palette-id="${esc(p.id)}" title="${isDefault?'当前默认色板':'点击设为默认'}">
      <div class="palette-card-dots">${dots}</div>
      <div class="palette-card-name">${esc(p.name || '未命名')}${isDefault ? ' <span class="palette-card-default-tag">默认</span>' : ''}</div>
    </button>`;
  }).join('');

  view.innerHTML = `
    <div class="settings-row">
      <div class="settings-row-label">主题</div>
      <div class="settings-segment">${themeBtns}</div>
    </div>

    <div class="settings-sub-title">主题预设</div>
    <div class="settings-hint">点击应用 = 主色 + 对比色 + 页底色 一键替换</div>
    <div class="theme-preset-grid">
      ${presetCards || '<div class="settings-hint" style="grid-column:1/-1;">还没有主题预设,在桌面端创建后会同步过来</div>'}
    </div>

    <div class="settings-row">
      <div class="settings-row-label">主色</div>
      <label class="color-input-wrap"><input type="color" class="color-input" data-color-key="accentColor" value="${esc(accent)}"><span class="color-input-hex">${esc(accent)}</span></label>
    </div>
    <div class="settings-row">
      <div class="settings-row-label">对比色</div>
      <label class="color-input-wrap"><input type="color" class="color-input" data-color-key="contrastColor" value="${esc(contrast || '#1a1a1a')}"><span class="color-input-hex">${esc(contrast || '默认')}</span></label>
      ${contrast ? `<button class="color-input-clear" data-action="clear-color" data-color-key="contrastColor">恢复默认</button>` : ''}
    </div>
    <div class="settings-row">
      <div class="settings-row-label">页底色</div>
      <label class="color-input-wrap"><input type="color" class="color-input" data-color-key="bgPage" value="${esc(bgPage || '#f1f2f4')}"><span class="color-input-hex">${esc(bgPage || '默认')}</span></label>
      ${bgPage ? `<button class="color-input-clear" data-action="clear-color" data-color-key="bgPage">恢复默认</button>` : ''}
    </div>

    <div class="settings-sub-title">界面风格</div>
    <div class="settings-hint">默认扁平 / 毛玻璃(半透明 + 模糊)</div>
    <div class="settings-row">
      <div class="settings-row-label">风格</div>
      <div class="settings-segment">
        <button class="${(s.uiSkin || 'flat')==='flat'?'on':''}" data-action="set-skin" data-skin="flat">默认</button>
        <button class="${s.uiSkin==='glass'?'on':''}" data-action="set-skin" data-skin="glass">毛玻璃</button>
      </div>
    </div>
    ${s.uiSkin === 'glass' ? _renderMobileGlassBgSettings(s) : ''}

    <div class="settings-sub-title">默认色板</div>
    <div class="settings-hint">编辑项目 / 事件颜色时从默认色板取色</div>
    <div class="palette-card-grid">
      ${paletteCards || '<div class="settings-hint" style="grid-column:1/-1;">还没有色板,在桌面端创建后会同步过来</div>'}
    </div>
  `;

  view.querySelectorAll('[data-action="set-theme"]').forEach(b => b.onclick = () => {
    s.theme = b.dataset.theme;
    pushState(); applyTheme();
    renderSettingsAppearance(view);
  });
  view.querySelectorAll('[data-action="apply-preset"]').forEach(b => b.onclick = () => {
    const id = b.dataset.presetId;
    const tp = presets.find(x => x.id === id);
    if (!tp) return;
    if (tp.accentColor)   s.accentColor   = tp.accentColor;
    if (tp.contrastColor) s.contrastColor = tp.contrastColor;
    if (tp.bgPage)        s.bgPage        = tp.bgPage;
    applyAllAppearance();
    pushState();
    renderSettingsAppearance(view);
  });
  view.querySelectorAll('[data-action="set-palette"]').forEach(b => b.onclick = () => {
    s.activePaletteId = b.dataset.paletteId;
    pushState();
    renderSettingsAppearance(view);
  });
  view.querySelectorAll('.color-input').forEach(inp => {
    inp.addEventListener('input', () => {
      const key = inp.dataset.colorKey;
      const v = inp.value;
      s[key] = v;
      if (key === 'accentColor')   applyAccent(v);
      if (key === 'contrastColor') applyContrast(v);
      if (key === 'bgPage')        applyBgPage(v);
      const hexEl = inp.parentElement.querySelector('.color-input-hex');
      if (hexEl) hexEl.textContent = v;
    });
    inp.addEventListener('change', () => { pushState(); renderSettingsAppearance(view); });
  });
  view.querySelectorAll('[data-action="clear-color"]').forEach(b => b.onclick = () => {
    const key = b.dataset.colorKey;
    s[key] = '';
    if (key === 'contrastColor') applyContrast('');
    if (key === 'bgPage')        applyBgPage('');
    pushState();
    renderSettingsAppearance(view);
  });
  // ===== 毛玻璃皮肤 =====
  view.querySelectorAll('[data-action="set-skin"]').forEach(b => b.onclick = () => {
    const v = b.dataset.skin;
    if (v !== 'flat' && v !== 'glass') return;
    s.uiSkin = v;
    if (v === 'glass' && !s.glassBg) {
      s.glassBg = { type: 'gradient', gradient: { from: '#e8eef5', to: '#c9d4e3', angle: 135 }, blur: 24 };
    }
    applySkin();
    pushState();
    renderSettingsAppearance(view);
  });
  view.querySelectorAll('[data-action="glass-bg-type"]').forEach(b => b.onclick = () => {
    if (!s.glassBg) s.glassBg = {};
    s.glassBg.type = b.dataset.type;
    applySkin();
    pushState();
    renderSettingsAppearance(view);
  });
  view.querySelectorAll('[data-glass-field]').forEach(inp => {
    inp.addEventListener('input', () => {
      if (!s.glassBg) s.glassBg = {};
      const f = inp.dataset.glassField;
      const v = inp.value;
      if (f === 'solidColor') s.glassBg.solidColor = v;
      else if (f === 'gradFrom' || f === 'gradTo' || f === 'gradAngle') {
        if (!s.glassBg.gradient) s.glassBg.gradient = { from:'#e8eef5', to:'#c9d4e3', angle:135 };
        if (f === 'gradFrom')  s.glassBg.gradient.from = v;
        if (f === 'gradTo')    s.glassBg.gradient.to = v;
        if (f === 'gradAngle') {
          s.glassBg.gradient.angle = parseInt(v, 10) || 0;
          const lbl = inp.parentElement && inp.parentElement.querySelector('.settings-glass-angle-val');
          if (lbl) lbl.textContent = s.glassBg.gradient.angle + '°';
        }
      } else if (f === 'blur') {
        s.glassBg.blur = parseInt(v, 10) || 0;
        const lbl = inp.parentElement && inp.parentElement.querySelector('.settings-glass-blur-val');
        if (lbl) lbl.textContent = s.glassBg.blur + 'px';
      }
      applySkin();
      // hex 显示同步(纯色)
      const hex = inp.parentElement && inp.parentElement.querySelector('.color-input-hex');
      if (hex) hex.textContent = v;
    });
    inp.addEventListener('change', () => { pushState(); });
  });
  view.querySelectorAll('[data-action="glass-image-pick"]').forEach(b => b.onclick = async () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/*';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.addEventListener('change', async () => {
      const f = inp.files && inp.files[0];
      if (f) {
        try {
          const dataUrl = await _downscaleImageToDataUrl(f, 1600, 0.85);
          if (!s.glassBg) s.glassBg = {};
          s.glassBg.imageDataUrl = dataUrl;
          s.glassBg.type = 'image';
          applySkin();
          pushState();
          renderSettingsAppearance(view);
        } catch (e) { showToast('图片处理失败:' + (e && e.message || e)); }
      }
      try { document.body.removeChild(inp); } catch (_) {}
    });
    inp.click();
  });
  view.querySelectorAll('[data-action="glass-image-clear"]').forEach(b => b.onclick = () => {
    if (s.glassBg) delete s.glassBg.imageDataUrl;
    applySkin();
    pushState();
    renderSettingsAppearance(view);
  });
}

function renderSettingsSystem(view) {
  const order = getMobileTabOrder();
  const hidden = getMobileTabHiddenSet();
  const _cs = state.settings || {};
  const csEnabled = _cs.completionSoundEnabled !== false;
  const csName = _cs.completionSoundData ? esc(_cs.completionSoundName || '自定义') : '内置默认';
  const rowsHtml = order.map(id => {
    const t = TAB_DEFS[id];
    const isFixed = id === 'settings';
    const isHidden = hidden.has(id);
    return `<div class="tab-order-row ${isFixed?'is-fixed':''} ${isHidden?'is-hidden':''}" data-tab="${id}">
      <span class="tab-order-handle ${isFixed?'is-disabled':''}" aria-hidden="${isFixed?'true':'false'}"><span class="ico-grip"></span></span>
      <span class="tab-order-icon ${t.icon}"></span>
      <span class="tab-order-label">${esc(t.label)}</span>
      ${isFixed
        ? `<span class="tab-order-fixed-tag">固定最右</span>`
        : `<button class="tab-order-toggle ${isHidden?'is-off':'is-on'}" data-action="toggle-tab-visible" data-tab-id="${id}">${isHidden?'已隐藏':'显示中'}</button>`}
    </div>`;
  }).join('');
  view.innerHTML = `
    <div class="settings-sub-title">完成提示音</div>
    <div class="settings-cs-row">
      <span class="settings-cs-label">勾选任务时播放</span>
      <button class="tab-order-toggle ${csEnabled ? 'is-on' : 'is-off'}" data-action="completion-sound-toggle">${csEnabled ? '开' : '关'}</button>
    </div>
    <div class="settings-cs-row">
      <span class="settings-cs-label">当前音效</span>
      <span class="settings-cs-name">${csName}</span>
    </div>
    <div class="settings-cs-btns">
      <button class="settings-mini-btn" data-action="completion-sound-preview">试听</button>
      <button class="settings-mini-btn" data-action="completion-sound-upload">上传音效</button>
      ${_cs.completionSoundData ? `<button class="settings-mini-btn" data-action="completion-sound-reset">恢复默认</button>` : ''}
    </div>
    <div class="settings-hint">上传的音效会同步到电脑端;请用 ≤ 1MB 的短音频。</div>

    <div class="settings-sub-title" style="margin-top:24px;">底部 tab</div>
    <div class="settings-hint">长按 ☰ 拖拽重新排序;开关控制是否显示。设置永远固定在最右</div>
    <div class="tab-order-list" id="tab-order-list">${rowsHtml}</div>
    <div class="settings-sub-title" style="margin-top:24px;">版本</div>
    <div class="settings-version-row">
      <span class="settings-version-label">移动端构建</span>
      <span class="settings-version-value">${esc(_PSFOCUS_BUILD || '未知')}</span>
    </div>
    <button class="settings-mini-btn" data-action="force-refresh-app" style="margin-top:10px;width:100%;padding:12px;border-radius:8px;border:1px solid var(--border-soft);background:var(--bg-section);color:var(--text);font-size:13px;cursor:pointer;-webkit-tap-highlight-color:transparent;">
      强制刷新到最新版
    </button>
    <div class="settings-hint" style="padding:6px 0 0;">iOS / iPad Safari 老抓不到新版本时点这个 — 清掉 Service Worker + 全部 Cache Storage + 强制网络拉</div>
  `;
  bindTabOrderDrag(view.querySelector('#tab-order-list'), view);
  view.querySelectorAll('[data-action="toggle-tab-visible"]').forEach(b => b.onclick = () => {
    const id = b.dataset.tabId;
    if (id === 'settings') return;
    const set = new Set(state.settings.mobileTabHidden || []);
    if (set.has(id)) set.delete(id); else set.add(id);
    state.settings.mobileTabHidden = Array.from(set);
    pushState();
    renderSettingsSystem(view);
    renderTabBar();
  });
  // 强制刷新按钮 — 清 SW + caches + 加 cache-buster query 重载
  const refreshBtn = view.querySelector('[data-action="force-refresh-app"]');
  if (refreshBtn) refreshBtn.onclick = async () => {
    refreshBtn.textContent = '清理中…';
    refreshBtn.disabled = true;
    try {
      // 1) 注销所有 service workers — 否则下次仍然走老 SW 拦截
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister().catch(() => false)));
      }
      // 2) 清掉所有 Cache Storage 条目 (包括 SW 的 shell cache + 我们自己的 psfocus-cloud-img-*)
      if (window.caches && caches.keys) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k).catch(() => false)));
      }
      // 3) 清掉 localStorage 里跟版本可能挂钩的 key (保留登录凭证、UI 偏好)
      //    暂时啥都不删 — 让用户改完登录态能保留, 主要是 SW + cache 出问题
      showToast('已清理,正在重新加载…');
    } catch (e) {
      console.warn('[force-refresh]', e);
    }
    // 4) 重载, 加时间戳 query 强制绕过任何 HTTP 层缓存
    setTimeout(() => {
      try {
        const url = location.pathname + '?_=' + Date.now() + (location.hash || '');
        location.replace(url);
      } catch (_) {
        location.reload();
      }
    }, 400);
  };
  // 完成提示音 — 开关 / 试听 / 上传 / 恢复默认
  const csToggle = view.querySelector('[data-action="completion-sound-toggle"]');
  if (csToggle) csToggle.onclick = () => {
    const cur = state.settings.completionSoundEnabled !== false;
    state.settings.completionSoundEnabled = !cur;
    pushState();
    renderSettingsSystem(view);
  };
  const csPreview = view.querySelector('[data-action="completion-sound-preview"]');
  if (csPreview) csPreview.onclick = () => _playCompletionSoundM();
  const csReset = view.querySelector('[data-action="completion-sound-reset"]');
  if (csReset) csReset.onclick = () => {
    delete state.settings.completionSoundData;
    delete state.settings.completionSoundName;
    pushState();
    renderSettingsSystem(view);
  };
  const csUpload = view.querySelector('[data-action="completion-sound-upload"]');
  if (csUpload) csUpload.onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'audio/*';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.addEventListener('change', () => {
      const f = inp.files && inp.files[0];
      if (f) {
        if (f.size > 1024 * 1024) {
          showToast('音效文件太大(需 ≤ 1MB),换个更短的片段');
        } else {
          const reader = new FileReader();
          reader.onload = () => {
            state.settings.completionSoundData = reader.result;   // data URL,随 state 同步电脑端
            state.settings.completionSoundName = f.name;
            pushState();
            renderSettingsSystem(view);
            _playCompletionSoundM();   // 上传后自动试听
          };
          reader.onerror = () => showToast('读取音效失败');
          reader.readAsDataURL(f);
        }
      }
      try { document.body.removeChild(inp); } catch (_) {}
    });
    inp.click();
  };
}

// 触摸 / 鼠标 拖拽排序
function bindTabOrderDrag(list, view) {
  if (!list) return;
  let dragRow = null, startY = 0, dragging = false;

  function commitOrder() {
    const order = Array.from(list.querySelectorAll('.tab-order-row')).map(r => r.dataset.tab);
    state.settings.mobileTabOrder = order;
    pushState();
    renderTabBar();
  }
  function clientY(e) { return e.touches ? e.touches[0].clientY : e.clientY; }
  function onStart(e) {
    const handle = (e.target instanceof Element) && e.target.closest('.tab-order-handle');
    if (!handle || handle.classList.contains('is-disabled')) return;
    const row = handle.closest('.tab-order-row');
    if (!row || row.classList.contains('is-fixed')) return;
    e.preventDefault();
    dragRow = row;
    startY = clientY(e);
    dragging = false;
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend',  onEnd);
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup',   onEnd);
  }
  function onMove(e) {
    if (!dragRow) return;
    const y = clientY(e);
    if (!dragging) {
      if (Math.abs(y - startY) < 4) return;
      dragging = true;
      dragRow.classList.add('dragging');
    }
    if (e.cancelable) e.preventDefault();
    const rows = Array.from(list.querySelectorAll('.tab-order-row'));
    for (const r of rows) {
      if (r === dragRow || r.classList.contains('is-fixed')) continue;
      const rect = r.getBoundingClientRect();
      if (y < rect.top || y > rect.bottom) continue;
      const before = (y - rect.top) < (rect.height / 2);
      const ref = before ? r : r.nextSibling;
      if (ref !== dragRow && ref !== dragRow.nextSibling) list.insertBefore(dragRow, ref);
      break;
    }
  }
  function onEnd() {
    document.removeEventListener('touchmove', onMove);
    document.removeEventListener('touchend',  onEnd);
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup',   onEnd);
    if (!dragRow) return;
    dragRow.classList.remove('dragging');
    if (dragging) commitOrder();
    dragRow = null; dragging = false;
  }
  list.addEventListener('touchstart', onStart, { passive: false });
  list.addEventListener('mousedown',  onStart);
}

function renderSettingsTemplates(view) {
  const all = state.templates || [];
  const groups = [
    { kind: 'task',    label: '任务模板', icon: 'ico-folder' },
    { kind: 'tasks',   label: '多任务模板', icon: 'ico-list' },
    { kind: 'event',   label: '事件模板', icon: 'ico-calendar' },
    { kind: 'project', label: '项目模板', icon: 'ico-template' },
    { kind: 'note',    label: '笔记模板', icon: 'ico-pencil' },
  ];
  let html = '';
  for (const g of groups) {
    const list = all.filter(t => t.kind === g.kind);
    if (!list.length) continue;
    html += `<div class="settings-sub-title">${esc(g.label)} · ${list.length}</div>`;
    html += '<div class="tmpl-list">';
    for (const tmpl of list) {
      const meta = [];
      if (g.kind === 'note') {
        // 笔记模板: 显示开头预览 + 字数
        const note = (tmpl.payload && tmpl.payload.note) || '';
        const len = note.length;
        if (len) meta.push(`${len} 字`);
      } else if (g.kind === 'tasks') {
        // 多任务模板(桌面框选任务块存下来的):显示任务数 + 前几个标题
        const arr = (tmpl.payload && Array.isArray(tmpl.payload.tasks)) ? tmpl.payload.tasks : [];
        if (arr.length) {
          meta.push(`${arr.length} 个任务`);
          const titles = arr.slice(0, 3).map(x => (x && x.title) || '无标题').join(' / ');
          if (titles) meta.push(titles);
        }
      } else {
        const sub = tmpl.payload && Array.isArray(tmpl.payload.subtasks) ? tmpl.payload.subtasks.length : 0;
        const tagCnt = tmpl.payload && Array.isArray(tmpl.payload.tags) ? tmpl.payload.tags.length : 0;
        if (sub) meta.push(`${sub} 个子任务`);
        if (tagCnt) meta.push(`${tagCnt} 个标签`);
        if (tmpl.payload && tmpl.payload.duration) meta.push(`${Math.round(tmpl.payload.duration/60000)} 分钟`);
      }
      html += `<button class="tmpl-row" data-action="edit-template" data-tmpl-id="${esc(tmpl.id)}">
        <span class="tmpl-row-icon ${g.icon}"></span>
        <span class="tmpl-row-body">
          <span class="tmpl-row-title">${esc(tmpl.name || '未命名模板')}</span>
          ${meta.length ? `<span class="tmpl-row-meta">${esc(meta.join(' · '))}</span>` : ''}
        </span>
        <span class="tmpl-row-arrow ico-chevron-right"></span>
      </button>`;
    }
    html += '</div>';
  }
  if (!html) {
    html = `<div class="settings-hint" style="padding:32px 18px; text-align:center;">还没有模板。<br>任务模板:任务详情 ⋯「保存为模板」<br>笔记模板:摘要发布旁 ⋯「储存为笔记模板」</div>`;
  }
  view.innerHTML = html;
  view.querySelectorAll('[data-action="edit-template"]').forEach(b => b.onclick = () => openTemplateEditSheet(b.dataset.tmplId));
}

function openTemplateEditSheet(id) {
  const tmpl = (state.templates || []).find(x => x.id === id);
  if (!tmpl) return;
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 6px;">编辑模板</div>
      <div class="form-row"><label>名称</label><input type="text" id="tmpl-edit-name" value="${esc(tmpl.name || '')}" maxlength="60"></div>
      <div class="settings-hint" style="padding:8px 0 0;">类型:${tmpl.kind === 'task' ? '任务' : tmpl.kind === 'tasks' ? '多任务' : tmpl.kind === 'event' ? '事件' : tmpl.kind === 'note' ? '笔记' : '项目'} · 创建于 ${new Date(tmpl.createdAt || 0).toLocaleDateString('zh-CN')}</div>
    </div>
    <div class="sheet-actions">
      <button data-action="delete" class="danger">删除</button>
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">保存</button>
    </div>
  `, (body) => {
    const inp = body.querySelector('#tmpl-edit-name');
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const name = inp.value.trim();
      if (!name) return;
      tmpl.name = name;
      pushState();
      closeSheet();
      const view = elView();
      if (ui.tab === 'settings' && ui.settingsPage === 'templates') renderSettingsTemplates(view);
    };
    body.querySelector('[data-action="delete"]').onclick = () => {
      if (!confirm(`删除模板「${tmpl.name || '未命名'}」?此操作不可撤销。`)) return;
      state.templates = (state.templates || []).filter(x => x.id !== id);
      pushState();
      closeSheet();
      const view = elView();
      if (ui.tab === 'settings' && ui.settingsPage === 'templates') renderSettingsTemplates(view);
    };
  });
}

function renderSettingsAccount(view) {
  view.innerHTML = `
    <div class="card-list">
      <div class="card"><div class="card-body">
        <div class="card-title">${esc(uid || '未登录')}</div>
        <div class="card-meta">已与桌面端云同步</div>
      </div></div>
      <div class="card" data-action="logout"><div class="card-body">
        <div class="card-title" style="color:var(--danger);">退出登录</div>
      </div></div>
    </div>
  `;
  view.querySelector('[data-action="logout"]').onclick = async () => {
    if (!confirm('确定退出登录?')) return;
    _clearCreds();          // 主动登出 → 清凭证,避免下次启动自动登回去
    _snapClear();           // 连本地秒开快照一起清,别把数据留在机器上
    // 加长冷却到 1 小时,期间不允许自动重登(用户明确想退出)
    _autoReloginCooldownUntil = Date.now() + 3600 * 1000;
    try { await auth.signOut(); } catch (_) {}
  };
}

function renderSettingsAbout(view) {
  view.innerHTML = `
    <div class="card-list">
      <div class="card"><div class="card-body">
        <div class="card-title">PS Focus Mobile</div>
        <div class="card-meta">桌面端数据通过腾讯云开发同步</div>
      </div></div>
    </div>
  `;
}

// =========================================================
// ===== FAB / 新建任务 =====
// =========================================================
// 智能清单编辑器 — 新建(slId=null)/ 编辑 共用;字段与桌面端 showSmartListEdit 全量对齐:
// 名称 / 类型 / 来源(未分类+文件夹+清单+项目)/ 日期(含时间段)/ 关键词 / 标签
function _openSmartListEdit(slId) {
  const exist = slId ? (state.smartLists || []).find(x => x.id === slId) : null;
  // 深拷贝草稿,取消不污染 state
  const draft = exist ? JSON.parse(JSON.stringify(exist)) : {
    id: 'sl_' + Math.random().toString(36).slice(2, 10),
    name: '',
    builtin: false,
    filters: { sources: [], date: 'any', keyword: '', types: ['all'] },
  };
  const f = draft.filters = draft.filters || {};
  if (!Array.isArray(f.sources)) f.sources = [];
  if (f.date === undefined)      f.date = 'any';
  if (f.keyword === undefined)   f.keyword = '';
  if (!Array.isArray(f.types))   f.types = ['all'];
  if (!Array.isArray(f.tags))    f.tags = [];

  const byOrder = (a, b) => (a.order || 0) - (b.order || 0);
  const folderKindOf = (x) => x.kind || 'project';
  const folders = (state.folders || []).slice().sort(byOrder);
  const lists = (state.projects || []).filter(p => !p.archived).slice().sort(byOrder);
  const srcChecked = (key) => f.sources.includes(key);
  // 实体自己的视觉:自定义图标 > 颜色点 > 默认图标 —— 全局规则:可设颜色/图标的东西在任何复用处都要体现
  const entityIcon = (entity, fallbackIco) => {
    const custom = entity && entity.icon ? renderCustomIconHtml(entity.icon, 'sle-src-ico', entity.color || '') : null;
    if (custom) return custom;
    if (entity && entity.color) return `<span class="sle-src-dot" style="background:${esc(entity.color)}"></span>`;
    return `<span class="${fallbackIco}"></span>`;
  };
  // 来源行:未分类 + (清单文件夹 → 其下清单) + (项目文件夹 → 其下项目) + 未分组
  const srcRow = (key, label, indent, iconHtml) => `
    <label class="sle-src-row" style="padding-left:${8 + indent * 18}px;">
      <input type="checkbox" data-sle-src="${esc(key)}" ${srcChecked(key) ? 'checked' : ''}>
      ${iconHtml}<span class="sle-src-label">${esc(label)}</span>
    </label>`;
  let srcHtml = srcRow('unsorted', '未分类(无归属)', 0, '<span class="ico-magic"></span>');
  const buildGroup = (kind, title, icoRow) => {
    const gFolders = folders.filter(x => folderKindOf(x) === kind);
    const gLists = lists.filter(p => (p.kind || 'project') === (kind === 'tasklist' ? 'tasklist' : 'project'));
    const inFolder = (fid) => gLists.filter(p => p.folderId === fid);
    const folderIds = new Set(gFolders.map(x => x.id));
    const loose = gLists.filter(p => !p.folderId || !folderIds.has(p.folderId));
    if (!gLists.length && !gFolders.length) return;
    srcHtml += `<div class="sle-src-group">${title}</div>`;
    gFolders.forEach(fd => {
      srcHtml += srcRow('folder:' + fd.id, fd.name || '未命名', 0, entityIcon(fd, 'ico-folder'));
      inFolder(fd.id).forEach(p => { srcHtml += srcRow(p.id, p.name || '未命名', 1, entityIcon(p, icoRow)); });
    });
    loose.forEach(p => { srcHtml += srcRow(p.id, p.name || '未命名', 0, entityIcon(p, icoRow)); });
  };
  buildGroup('tasklist', '任务清单', 'ico-list');
  buildGroup('project', '项目', 'ico-grid');
  // 标签 chip 的着色:选中 = 该标签色的浅底 + 同色文字;未选中也带色点,一眼识别
  const tagChipStyle = (tg, on) => {
    const c = colorOfTag(tg);
    return on ? `background:color-mix(in srgb, ${c} 16%, transparent);color:${c};border-color:${c};` : '';
  };

  const dateOpts = [
    ['any', '全部'], ['none', '无日期'], ['overdue', '已过期'], ['recurring', '重复日期'],
    ['today', '今天'], ['tomorrow', '明天'], ['week', '本周'], ['month', '本月'], ['range', '时间段…'],
  ];
  const curDateKey = (f.date && typeof f.date === 'object') ? 'range' : (f.date || 'any');
  const dToInput = (ts) => { if (!ts) return ''; const d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };

  const typeOpts = [['all', '所有'], ['event', '事件'], ['task', '任务'], ['project', '项目']];
  const allTagNames = uniq([
    ...(state.tags || []).map(x => typeof x === 'string' ? x : x?.name).filter(Boolean),
    ...state.tasks.flatMap(t => Array.isArray(t.tags) ? t.tags : []),
  ]).filter(Boolean);

  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content sle-sheet">
      <div class="section-title" style="padding:0 0 12px;">${exist ? '编辑智能清单' : '新建智能清单'}</div>
      <div class="form-row"><label>名称</label>
        <input type="text" id="sle-name" placeholder="如 本周要做" maxlength="30" value="${esc(draft.name)}">
      </div>
      <div class="sle-field-title">类型</div>
      <div class="sle-chips" id="sle-types">
        ${typeOpts.map(([v, l]) => `<button class="sle-chip ${f.types.includes(v) ? 'on' : ''}" data-sle-type="${v}">${l}</button>`).join('')}
      </div>
      <div class="sle-field-title">日期</div>
      <div class="form-row">
        <select id="sle-date">${dateOpts.map(([v, l]) => `<option value="${v}" ${curDateKey === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      <div class="form-row sle-range-row" id="sle-range" style="display:${curDateKey === 'range' ? '' : 'none'};">
        <input type="date" id="sle-range-from" value="${curDateKey === 'range' ? dToInput(f.date.from) : ''}">
        <span style="color:var(--text-dim);">→</span>
        <input type="date" id="sle-range-to" value="${curDateKey === 'range' ? dToInput(f.date.to) : ''}">
      </div>
      <div class="sle-field-title">关键词</div>
      <div class="form-row"><input type="text" id="sle-keyword" placeholder="标题包含的文字(可选)" value="${esc(f.keyword || '')}"></div>
      <div class="sle-field-title">标签(任一命中)</div>
      <div class="sle-chips" id="sle-tags">
        ${allTagNames.length ? allTagNames.map(tg => `<button class="sle-chip ${f.tags.includes(tg) ? 'on' : ''}" data-sle-tag="${esc(tg)}" style="${tagChipStyle(tg, f.tags.includes(tg))}"><span class="sle-chip-dot" style="background:${esc(colorOfTag(tg))}"></span>${esc(tg)}</button>`).join('') : '<span class="sle-empty">还没有标签</span>'}
      </div>
      <div class="sle-field-title">来源(不勾 = 全部)</div>
      <div class="sle-src-list">${srcHtml}</div>
      ${exist && !exist.builtin ? '<button class="sle-delete" id="sle-delete">删除智能清单</button>' : ''}
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">${exist ? '保存' : '创建'}</button>
    </div>
  `, {
    noMaskClose: true,   // 有原生 date picker,iOS 收 picker 的合成点击易误关
    onMount: (body) => {
      const nameEl = body.querySelector('#sle-name');
      if (!exist) setTimeout(() => { try { nameEl.focus(); } catch (_) {} }, 100);
      // 类型 chips:'all' 与其它互斥
      body.querySelectorAll('[data-sle-type]').forEach(b => b.onclick = () => {
        const v = b.dataset.sleType;
        let set = new Set(f.types);
        if (v === 'all') set = new Set(['all']);
        else {
          set.delete('all');
          if (set.has(v)) set.delete(v); else set.add(v);
          if (!set.size) set.add('all');
        }
        f.types = Array.from(set);
        body.querySelectorAll('[data-sle-type]').forEach(x => x.classList.toggle('on', f.types.includes(x.dataset.sleType)));
      });
      body.querySelectorAll('[data-sle-tag]').forEach(b => b.onclick = () => {
        const v = b.dataset.sleTag;
        const i = f.tags.indexOf(v);
        if (i >= 0) f.tags.splice(i, 1); else f.tags.push(v);
        const on = f.tags.includes(v);
        b.classList.toggle('on', on);
        b.style.cssText = tagChipStyle(v, on);   // 选中态跟标签自身颜色走
      });
      const dateSel = body.querySelector('#sle-date');
      dateSel.onchange = () => { body.querySelector('#sle-range').style.display = dateSel.value === 'range' ? '' : 'none'; };
      body.querySelector('[data-action="cancel"]').onclick = closeSheet;
      const delBtn = body.querySelector('#sle-delete');
      if (delBtn) delBtn.onclick = () => {
        if (!confirm('删除智能清单「' + (draft.name || '未命名') + '」?筛选器配置会被清掉,任务/事件不会被删。')) return;
        state.smartLists = (state.smartLists || []).filter(x => x.id !== draft.id);
        if (ui.selectedKind === 'smart-list' && ui.selectedId === draft.id) { ui.selectedKind = 'smart'; ui.selectedId = 'all'; saveUI(); }
        pushState(); closeSheet(); renderDrawerNav(); renderAll();
      };
      body.querySelector('[data-action="save"]').onclick = () => {
        const name = (nameEl.value || '').trim();
        if (!name) { nameEl.focus(); return; }
        draft.name = name;
        f.keyword = (body.querySelector('#sle-keyword').value || '').trim();
        f.sources = Array.from(body.querySelectorAll('[data-sle-src]:checked')).map(x => x.dataset.sleSrc);
        if (dateSel.value === 'range') {
          const from = body.querySelector('#sle-range-from').value;
          const to = body.querySelector('#sle-range-to').value;
          const fromTs = from ? new Date(from + 'T00:00:00').getTime() : null;
          const toTs = to ? new Date(to + 'T23:59:59').getTime() : null;
          f.date = fromTs ? { from: fromTs, to: toTs || (fromTs + 86400000 - 1) } : 'any';
        } else {
          f.date = dateSel.value;
        }
        if (!Array.isArray(state.smartLists)) state.smartLists = [];
        if (exist) {
          const real = state.smartLists.find(x => x.id === draft.id);
          if (real) { real.name = draft.name; real.filters = f; }
        } else {
          state.smartLists.push(draft);
          showToast('已创建智能清单「' + name + '」');
        }
        pushState(); closeSheet(); renderDrawerNav(); renderAll();
      };
    },
  });
}
// 新建标签 — 只需要一个名字的简单 sheet(抽屉底部「+ 添加」菜单入口)
function _openCreateSimpleSheet(kind) {
  if (kind === 'smart-list') return _openSmartListEdit(null);
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">新建标签</div>
      <div class="form-row"><label>名称</label>
        <input type="text" id="cs-name" placeholder="标签名" maxlength="30">
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">创建</button>
    </div>
  `, (body) => {
    const nameEl = body.querySelector('#cs-name');
    setTimeout(() => { try { nameEl.focus(); } catch (_) {} }, 100);
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const name = (nameEl.value || '').trim();
      if (!name) { nameEl.focus(); return; }
      // 双注册,和桌面端对齐:手机端抽屉读 state.tags,桌面端侧栏读 settings.tags 注册表
      if (!Array.isArray(state.tags)) state.tags = [];
      const known = new Set(state.tags.map(x => typeof x === 'string' ? x : x?.name));
      if (!known.has(name)) state.tags.push(name);
      if (!Array.isArray(state.settings.tags)) state.settings.tags = [];
      if (!state.settings.tags.find(t => t && t.name === name)) {
        const maxOrder = state.settings.tags.length ? Math.max(...state.settings.tags.map(t => (t && t.order) || 0)) : 0;
        state.settings.tags.push({ name, color: '', order: maxOrder + 100 });
      }
      showToast('已创建标签 #' + name);
      pushState();
      closeSheet();
      renderDrawerNav();
      renderAll();
    };
  });
}
// 新建项目 / 任务清单 / 文件夹
function openCreateProjectSheet(presetKind) {
  const folders = (state.folders || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  // 帮 select 选项做 kind 标签 — 没设 kind 的老 folder 默认当 'project'
  const folderKindOf = (f) => f.kind || 'project';
  const projectFolders  = folders.filter(f => folderKindOf(f) === 'project');
  const tasklistFolders = folders.filter(f => folderKindOf(f) === 'tasklist');
  const folderOpts = (list) => `<option value="">未分组</option>` + list.map(f => `<option value="${esc(f.id)}">${esc(f.name || '未命名')}</option>`).join('');
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="sheet-content">
      <div class="section-title" style="padding:0 0 12px;">新建</div>
      <div class="form-row"><label>类型</label>
        <select id="cp-kind">
          <option value="project" selected>项目</option>
          <option value="tasklist">任务清单</option>
          <option value="folder">文件夹</option>
        </select>
      </div>
      <div class="form-row" style="margin-top:8px;"><label>名称</label>
        <input type="text" id="cp-name" placeholder="名称" maxlength="40">
      </div>
      <div class="form-row" id="cp-folder-row" style="margin-top:8px;">
        <label>所属文件夹</label>
        <select id="cp-folder"></select>
      </div>
      <!-- 仅在 kind=folder 时显示:文件夹自己的分类 -->
      <div class="form-row" id="cp-folder-kind-row" style="margin-top:8px;display:none;">
        <label>文件夹类型</label>
        <select id="cp-folder-kind">
          <option value="project" selected>项目文件夹</option>
          <option value="tasklist">任务清单文件夹</option>
        </select>
      </div>
    </div>
    <div class="sheet-actions">
      <button data-action="cancel">取消</button>
      <button class="primary" data-action="save">创建</button>
    </div>
  `, (body) => {
    const nameEl = body.querySelector('#cp-name');
    const kindEl = body.querySelector('#cp-kind');
    if (presetKind && ['project', 'tasklist', 'folder'].includes(presetKind)) kindEl.value = presetKind;
    const folderRow = body.querySelector('#cp-folder-row');
    const folderKindRow = body.querySelector('#cp-folder-kind-row');
    const folderSelect = body.querySelector('#cp-folder');
    // 根据当前 kind 切 folder 下拉里的选项 + 显隐
    const refreshFolderSelect = () => {
      const k = kindEl.value;
      if (k === 'folder') {
        folderRow.style.display = 'none';
        folderKindRow.style.display = '';
      } else {
        folderKindRow.style.display = 'none';
        // project 类型只显示项目文件夹,tasklist 类型只显示清单文件夹
        const list = (k === 'tasklist') ? tasklistFolders : projectFolders;
        folderSelect.innerHTML = folderOpts(list);
        folderRow.style.display = list.length ? '' : 'none';
      }
    };
    refreshFolderSelect();
    kindEl.onchange = refreshFolderSelect;
    body.querySelector('[data-action="cancel"]').onclick = closeSheet;
    body.querySelector('[data-action="save"]').onclick = () => {
      const name = nameEl.value.trim();
      if (!name) { showToast('请输入名称'); return; }
      const kind = kindEl.value;
      const folderId = (kind === 'folder') ? null : (folderSelect.value || null);
      if (kind === 'folder') {
        const folderKind = body.querySelector('#cp-folder-kind').value || 'project';
        const maxOrder = (state.folders || []).reduce((m, x) => Math.max(m, x.order || 0), 0);
        state.folders.push({
          id: 'f-' + Math.random().toString(36).slice(2, 10),
          name, color: '', icon: '', order: maxOrder + 100,
          kind: folderKind,   // 'project' | 'tasklist' — 决定它出现在哪个 section + 哪些 item 能挂进来
          createdAt: Date.now(), updatedAt: Date.now(),
        });
      } else {
        const maxOrder = (state.projects || []).reduce((m, x) => Math.max(m, x.order || 0), 0);
        const newId = 'p-' + Math.random().toString(36).slice(2, 10);
        state.projects.push({
          id: newId,
          name, color: '', icon: '',
          kind,                              // 'project' | 'tasklist'
          folderId,
          pinned: false, archived: false,
          dueStart: null, dueEnd: null,
          payment: { value: 0, unit: 'none', currencyId: 'CNY' },
          clientName: '', clientContact: '', note: '',
          tags: [], kanbanColumns: ['未开始', '进行中', '已完成'],
          filePatterns: [], referenceImages: [], timeline: [],
          sortMode: 'custom', groupMode: 'custom',
          hideCompleted: false, viewMode: 'list',
          order: maxOrder + 100,
          createdAt: Date.now(), updatedAt: Date.now(),
        });
        // 创建后自动跳转进去
        ui.selectedKind = 'project';
        ui.selectedId = newId;
      }
      pushState();
      closeSheet();
      saveUI();
      renderAll();
      if (document.getElementById('drawer-nav').classList.contains('open')) renderDrawerNav();
    };
  });
}

// 切换任务所属:popover 列出所有项目/清单(按抽屉同款排序),选了 callback
function openProjectPicker(currentProjectId, anchor, onPick) {
  const items = [];
  items.push({ sectionTitle: '清单' });
  // inbox / 收件箱(无项目)
  items.push({
    label: '收件箱(未分类)',
    icon: 'ico-inbox',
    action: () => { closePopover(); onPick(null); },
  });
  const byOrder = (a, b) => (a.order || 0) - (b.order || 0);
  // 项目/清单图标:自定义 SVG > 项目色点 > fallback 类名(清单 ico-list / 项目 ico-folder)
  const buildIconHtml = (p, fallbackClass) => {
    const custom = p.icon ? renderCustomIconHtml(p.icon, '', p.color || '') : null;
    if (custom) return custom;
    if (p.color) return `<span class="nav-icon color-dot" style="background:${esc(p.color)}"></span>`;
    return `<span class="${fallbackClass}"></span>`;
  };
  // 任务清单
  const tasklists = (state.projects || []).filter(p => !p.archived && p.kind === 'tasklist').slice().sort(byOrder);
  if (tasklists.length) {
    items.push({ divider: true });
    items.push({ sectionTitle: '任务清单' });
    for (const p of tasklists) {
      items.push({
        label: (p.id === currentProjectId ? '✓ ' : '') + (p.name || '未命名'),
        iconHtml: buildIconHtml(p, 'ico-list'),
        action: () => { closePopover(); onPick(p.id); },
      });
    }
  }
  // 项目(按抽屉:置顶 → 文件夹 → 未分组)
  const activeProjects = (state.projects || []).filter(p => !p.archived && (p.kind || 'project') === 'project').slice().sort(byOrder);
  const folderIds = new Set((state.folders || []).map(f => f.id));
  const pinned = activeProjects.filter(p => p.pinned);
  const ungrouped = activeProjects.filter(p => !p.pinned && (!p.folderId || !folderIds.has(p.folderId)));
  const projItem = (p) => ({
    label: (p.id === currentProjectId ? '✓ ' : '') + (p.name || '未命名'),
    iconHtml: buildIconHtml(p, 'ico-folder'),
    action: () => { closePopover(); onPick(p.id); },
  });
  if (pinned.length) {
    items.push({ divider: true });
    items.push({ sectionTitle: '已置顶项目' });
    for (const p of pinned) items.push(projItem(p));
  }
  for (const f of (state.folders || []).slice().sort(byOrder)) {
    const inFolder = activeProjects.filter(p => !p.pinned && p.folderId === f.id);
    if (!inFolder.length) continue;
    items.push({ divider: true });
    items.push({ sectionTitle: f.name || '未命名文件夹' });
    for (const p of inFolder) items.push(projItem(p));
  }
  if (ungrouped.length) {
    items.push({ divider: true });
    items.push({ sectionTitle: '未分组项目' });
    for (const p of ungrouped) items.push(projItem(p));
  }
  showPopover(items, { anchor });
}

function openCreateTaskSheet(opts) {
  opts = opts || {};
  // _restore: 时间选择 sheet 回来时带回闭包状态 — sheet body innerHTML 替换会丢
  const _r = opts._restore || null;
  const cl = getCurrentList();
  // 默认清单:清单上下文优先;否则沿用上次创建任务时选的(日历滑动新建等场景,Kayu 2026-07-24)
  const _lastPid = ui.lastCreateProjectId;
  const _lastPidValid = _lastPid && (state.projects || []).some(p => p.id === _lastPid && !p.archived);   // 归档清单不沿用
  // 上下文优先仅限「任务 tab 里正开着某清单」;从日历等其它 tab 进来时,
  // ui.selectedKind 残留的清单不算上下文,一律沿用上次选择(Kayu 2026-07-25 反馈)
  const _inListContext = ui.tab === 'tasks' && cl.kind === 'project';
  let pickedProjectId = _r ? _r.pickedProjectId
    : (_inListContext ? cl.project?.id : (_lastPidValid ? _lastPid : null));

  // 滴答清单风:新建任务默认建立在今天 (allDay) — 用户不点日期 pill 也有一个默认值。
  // opts.startTs/startDay (从日历视图拖拽进来) 仍然优先, _restore 用回存的 sched
  let startTs = opts.startTs || null;
  let endTs   = opts.endTs   || null;
  let allDayDefault = false;
  if (!startTs && !_r) {
    const startDay = opts.startDay || (ui.tab === 'calendar' ? (ui.calSelectedDay || ui.calCursor) : null);
    if (startDay) {
      startTs = combineDateAndTime(tsToDateInput(startDay), '09:00');
      const endDay = opts.endDay || startDay;
      const isRange = endDay && startOfDay(new Date(endDay)).getTime() !== startOfDay(new Date(startDay)).getTime();
      endTs = isRange ? combineDateAndTime(tsToDateInput(endDay), '17:00') : null;
      allDayDefault = true;
    } else {
      // 真的没指定 → 默认今天 allDay (Kayu 2026-05-28: 滴答清单"默认建立在今天")
      startTs = startOfDay(new Date()).getTime();
      allDayDefault = true;
    }
  }
  // 多 schedule 支持 (Kayu 2026-05-28): 一个任务可以挂多个时间段
  // _restore 时把数组带回来; 没 restore 时初始 = [今天] 或 opts 指定的那个
  let schedules;
  if (_r && Array.isArray(_r.schedules)) {
    schedules = _r.schedules.slice();
  } else if (startTs) {
    schedules = [{
      id: 'sl-' + Math.random().toString(36).slice(2, 10),
      kind: (endTs && endTs > startTs) ? 'range' : 'date',
      start: startTs,
      end: endTs || undefined,
      allDay: allDayDefault,
      repeat: 'none',
      reminderOffset: null,
    }];
  } else {
    schedules = [];
  }

  // 紧凑日期标签 — 今天/明天/5月29日 形式, 跟滴答清单一致
  function _compactDateLabel(s) {
    if (!s || !s.start) return '无日期';
    const d = new Date(s.start);
    const today0 = startOfDay(new Date()).getTime();
    const ddiff = Math.round((startOfDay(d).getTime() - today0) / 86400000);
    let dayLabel;
    if (ddiff === 0) dayLabel = '今天';
    else if (ddiff === 1) dayLabel = '明天';
    else if (ddiff === -1) dayLabel = '昨天';
    else if (d.getFullYear() === new Date().getFullYear()) dayLabel = `${d.getMonth()+1}月${d.getDate()}日`;
    else dayLabel = `${d.getFullYear()}/${d.getMonth()+1}/${d.getDate()}`;
    if (s.allDay) return dayLabel;
    const pad = n => String(n).padStart(2, '0');
    const t = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (s.end && s.end > s.start) {
      const e = new Date(s.end);
      const sameDay = startOfDay(e).getTime() === startOfDay(d).getTime();
      const et = `${pad(e.getHours())}:${pad(e.getMinutes())}`;
      return sameDay ? `${dayLabel} ${t}-${et}` : `${dayLabel} ${t}…`;
    }
    return `${dayLabel} ${t}`;
  }
  function _projectLabel() {
    const p = pickedProjectId ? state.projects.find(x => x.id === pickedProjectId) : null;
    return p ? (p.name || '未命名') : '收件箱';
  }

  // 渲染整个时间段行 — 0/1/N 都给清晰显示, 每个 pill 可独立编辑/删除, 末尾"+" 加新时间段
  function _renderSchedRowHtml() {
    if (!schedules.length) {
      return `<button class="qe-pill qe-pill-add-sched" data-action="qe-sched-add" title="加日期 / 时间">
        <span class="ico-calendar"></span>
        <span>+ 加日期</span>
      </button>`;
    }
    const pills = schedules.map((s, i) => `<span class="qe-sched-pill">
      <button class="qe-sched-pill-label" data-action="qe-sched-edit" data-idx="${i}" title="编辑此时间">
        <span class="ico-calendar"></span>
        <span>${esc(_compactDateLabel(s))}</span>
      </button>
      <button class="qe-sched-pill-x" data-action="qe-sched-remove" data-idx="${i}" title="删除此时间">×</button>
    </span>`).join('');
    return pills + `<button class="qe-sched-add-mini" data-action="qe-sched-add" title="再加一个时间段">
      <span class="ico-plus"></span>
    </button>`;
  }

  // 滴答清单风:整 sheet 单一色, 无 panel 分栏 / 无 ×按钮 / 无勾选框 / 无 sub-todos 区
  // (sub-todos 放到任务详情里加, 创建时尽量简洁)
  // 多 schedule: date 不在 qe-bar 里, 单独成行 (qe-sched-row), 放在 note 下面
  showSheet(`
    <div class="sheet-handle"></div>
    <div class="qe-content">
      <textarea rows="1" class="qe-title" id="qe-title" placeholder="准备做什么?"></textarea>
      <textarea class="qe-note" id="qe-note" rows="2" placeholder="描述"></textarea>
      <div id="qe-img-list" class="qe-img-list"></div>
      <div id="qe-sub-wrap" class="qe-sub-wrap"></div>
      <div id="qe-sched-row" class="qe-sched-row">${_renderSchedRowHtml()}</div>
    </div>
    <div class="qe-bar">
      <button class="qe-pill" data-action="qe-pick-project" id="qe-pill-folder" title="项目 / 清单">
        <span class="ico-folder"></span>
        <span class="qe-pill-label" id="qe-folder-label">${esc(_projectLabel())}</span>
      </button>
      <label class="qe-icon-btn" title="图片">
        <input type="file" accept="image/*" multiple id="qe-img-input" hidden>
        <span class="ico-image"></span>
      </label>
      <button class="qe-icon-btn" data-action="qe-more" title="更多"><span class="ico-more"></span></button>
      <div class="qe-spacer"></div>
      <button class="qe-send" data-action="save" title="保存"><span class="ico-check"></span></button>
    </div>
  `, (body) => {
    const titleEl = body.querySelector('#qe-title');
    const noteEl  = body.querySelector('#qe-note');
    const imgList = body.querySelector('#qe-img-list');
    const pendingImages = _r && Array.isArray(_r.pendingImages) ? _r.pendingImages.slice() : [];
    // 创建时就能加子任务(2026-07-18):先攒进 pendingSubs,保存时连同主任务一起写入。
    // 与 pendingImages / schedules 同款「待提交列表」模式,必须一并进 _captureRestore —— 否则
    // 中途开时间 picker 会替换 sheet body,攒好的子任务全丢。
    const pendingSubs = _r && Array.isArray(_r.pendingSubs) ? _r.pendingSubs.slice() : [];
    const subWrap = body.querySelector('#qe-sub-wrap');
    if (_r) {
      if (titleEl && _r.title) titleEl.value = _r.title;
      if (noteEl  && _r.note ) noteEl.value  = _r.note;
    }
    // 子任务区:有内容才显示列表,输入框常驻(留空即不加)
    const refreshSubs = (focusInput) => {
      if (!subWrap) return;
      const rows = pendingSubs.map((s, i) => `
        <li class="qe-sub-row" data-sub-idx="${i}">
          <span class="qe-sub-dot"></span>
          <span class="qe-sub-title">${esc(s.title)}</span>
          <button type="button" class="qe-sub-del" data-sub-idx="${i}" title="删除">×</button>
        </li>`).join('');
      subWrap.innerHTML = `
        ${pendingSubs.length ? `<ul class="qe-sub-list">${rows}</ul>` : ''}
        <div class="qe-sub-add">
          <input type="text" class="qe-sub-input" placeholder="添加子任务" enterkeyhint="done" autocapitalize="off">
          <button type="button" class="qe-sub-plus" title="加">+</button>
        </div>`;
      subWrap.querySelectorAll('.qe-sub-del').forEach(b => b.onclick = (ev) => {
        ev.stopPropagation();
        const i = +b.dataset.subIdx;
        if (i >= 0 && i < pendingSubs.length) { pendingSubs.splice(i, 1); refreshSubs(); }
      });
      const subInput = subWrap.querySelector('.qe-sub-input');
      const addSub = () => {
        const v = (subInput.value || '').trim();
        if (!v) return;
        pendingSubs.push({ title: v });
        subInput.value = '';
        refreshSubs(true);
      };
      subWrap.querySelector('.qe-sub-plus').onclick = addSub;
      subInput.addEventListener('keydown', (e) => {
        // 中文输入法组词中的 Enter 是选字,不能当提交(否则拼音串被当成标题)
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); addSub(); }
      });
      if (focusInput) subInput.focus();
    };
    refreshSubs();
    const refreshImgs = () => {
      imgList.innerHTML = pendingImages.map(im => `
        <div class="qe-img-cell" data-img-id="${esc(im.id)}">
          <img class="qe-img" data-cloud-file-id="${esc(im.cloudFileID)}" alt="${esc(im.name||'')}" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=">
          <button class="qe-img-del" data-img-id="${esc(im.id)}" title="删除">×</button>
        </div>
      `).join('');
      bindCloudTimelineImages(imgList);
      imgList.querySelectorAll('.qe-img-del').forEach(b => b.onclick = (ev) => {
        ev.stopPropagation();
        const i = pendingImages.findIndex(x => x.id === b.dataset.imgId);
        if (i >= 0) { pendingImages.splice(i, 1); refreshImgs(); }
      });
    };
    if (_r && pendingImages.length) refreshImgs();
    body.querySelector('#qe-img-input').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      if (!tcbApp || !uid) { showToast('未登录,不能上传'); return; }
      showToast(`上传 ${files.length} 张图…`);
      for (const f of files) {
        try {
          const cloudPath = `psfocus-task-images/${uid}/_pending/${Date.now()}-${f.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
          const res = await tcbApp.uploadFile({ cloudPath, filePath: f });
          const fid = res && res.fileID;
          if (fid) pendingImages.push({ id: 'img-' + Math.random().toString(36).slice(2, 10), cloudFileID: fid, name: f.name, uploadedAt: Date.now() });
        } catch (err) { console.warn('[qe-upload]', err); }
      }
      e.target.value = '';
      refreshImgs();
    });
    titleEl.focus();
    if (_r && _r.title) {
      try { titleEl.setSelectionRange(_r.title.length, _r.title.length); } catch (_) {}
    }

    function _captureRestore() {
      // 连同「输入框里没按回车的那条子任务」一起快照 — 否则开时间 picker 回来就没了
      const _subIn = subWrap ? subWrap.querySelector('.qe-sub-input') : null;
      const _typed = _subIn && _subIn.value.trim() ? [{ title: _subIn.value.trim() }] : [];
      return {
        title: titleEl ? titleEl.value : '',
        note:  noteEl  ? noteEl.value  : '',
        pickedProjectId,
        schedules: schedules.slice(),
        pendingImages: pendingImages.slice(),
        pendingSubs: pendingSubs.concat(_typed),
      };
    }
    function _updateFolderPill() {
      const lbl = body.querySelector('#qe-folder-label');
      if (lbl) lbl.textContent = _projectLabel();
    }
    // 时间段 in-place 刷新 — × 删除不需要重开 sheet (no picker 涉及)
    function _refreshSchedRow() {
      const row = body.querySelector('#qe-sched-row');
      if (row) {
        row.innerHTML = _renderSchedRowHtml();
        _bindSchedRowHandlers();
      }
    }
    function _bindSchedRowHandlers() {
      // 加新时间段 → snapshot 状态, 打开 picker, save 后 reopen task sheet 并 append
      body.querySelectorAll('[data-action="qe-sched-add"]').forEach(b => b.onclick = () => {
        const _stash = _captureRestore();
        openQuickTimePickerSheet(null, (newSched) => {
          if (newSched && newSched !== null && typeof newSched === 'object' && newSched.start) {
            _stash.schedules.push(newSched);
          }
          openCreateTaskSheet({ _restore: _stash });
        });
      });
      // 编辑某一段 → snapshot, 打开 picker (pre-fill), save 后 reopen task sheet 替换该 idx
      body.querySelectorAll('[data-action="qe-sched-edit"]').forEach(b => b.onclick = () => {
        const idx = parseInt(b.dataset.idx, 10);
        const cur = schedules[idx];
        if (!cur) return;
        const _stash = _captureRestore();
        openQuickTimePickerSheet(cur, (newSched) => {
          if (newSched && newSched.start) {
            // 用返回的新值替换该 idx (id 沿用旧的, picker 已经处理)
            if (_stash.schedules[idx]) _stash.schedules[idx] = newSched;
            else _stash.schedules.push(newSched);
          }
          // newSched 为 currentSched (cancel) 时, _stash.schedules[idx] 不变
          openCreateTaskSheet({ _restore: _stash });
        });
      });
      // 删除某一段 → in-place 更新 schedules + 重渲 row
      body.querySelectorAll('[data-action="qe-sched-remove"]').forEach(b => b.onclick = (ev) => {
        ev.stopPropagation();
        const idx = parseInt(b.dataset.idx, 10);
        if (idx >= 0 && idx < schedules.length) {
          schedules.splice(idx, 1);
          _refreshSchedRow();
        }
      });
    }
    _bindSchedRowHandlers();

    // 文件夹 pill 点 → 项目 picker (overlay, 不替换 sheet, 不需要 _restore)
    body.querySelector('[data-action="qe-pick-project"]').onclick = (ev) => {
      ev.stopPropagation();
      openProjectPicker(pickedProjectId, ev.currentTarget, (newPid) => {
        pickedProjectId = newPid;
        ui.lastCreateProjectId = newPid || null;   // 选择即记 → 下次日历新建默认它
        saveUI();
        _updateFolderPill();
      });
    };
    // 更多 — 从模板创建. 模板带的时间从第一段 schedule 拿 (够用), 多段不传给模板
    body.querySelector('[data-action="qe-more"]').onclick = (ev) => {
      ev.stopPropagation();
      const menuItems = [];
      // 加子待办 — 先存任务,再打开详情聚焦子任务输入框(创建 sheet 本身保持简洁不内嵌子任务区)
      menuItems.push({ label: '加子待办', icon: 'ico-list', action: () => {
        closePopover();
        save({ thenOpenSub: true });
      }});
      const hasUsable = hasUsableTemplatesM();
      if (hasUsable) {
        menuItems.push({ label: '从模板创建', icon: 'ico-template', action: () => {
          closePopover();
          const s0 = schedules[0];
          const carryStart = s0 && Number.isFinite(s0.start) ? s0.start : undefined;
          const carryEnd   = s0 && Number.isFinite(s0.end)   ? s0.end   : undefined;
          const carryProj  = pickedProjectId || undefined;
          closeSheet();
          openCreateFromTemplatePicker({ startTs: carryStart, endTs: carryEnd, projectId: carryProj });
        }});
      } else {
        menuItems.push({ label: '从模板创建(暂无可用模板)', icon: 'ico-template', disabled: true });
      }
      showPopover(menuItems, { anchor: ev.currentTarget });
    };

    const save = (saveOpts) => {
      saveOpts = saveOpts || {};
      const title = titleEl.value.trim();
      if (!title) {
        if (saveOpts.thenOpenSub) { showToast('先填任务标题'); titleEl.focus(); return; }
        closeSheet(); return;
      }
      const note = noteEl ? noteEl.value : '';
      const tags = [];
      const tagRe = /#([^\s#,。、,]+)/g;
      let mm;
      while ((mm = tagRe.exec(note)) !== null) {
        const tg = mm[1].trim();
        if (tg && !tags.includes(tg)) tags.push(tg);
      }
      // 任务清单的"自动标签" — 新任务建在 tasklist 下时自动补 (跟桌面 _applyTasklistAutoTagToTask 等价)
      if (pickedProjectId) {
        const _picked = state.projects.find(x => x.id === pickedProjectId);
        if (_picked && _picked.kind === 'tasklist' && Array.isArray(_picked.autoTag)) {
          for (const tg of _picked.autoTag) if (tg && !tags.includes(tg)) tags.push(tg);
        }
      }
      // 多段:legacy 字段 (start/end/allDay/dueAt) 镜像第一段 — 老桌面端依赖 (sync 见 _syncLegacyFromSchedules)
      schedules.sort((a, b) => (a.start || 0) - (b.start || 0));
      const s0 = schedules[0] || null;
      const startMs = s0 ? s0.start : null;
      const endMs   = s0 ? (s0.end || null) : null;
      const newTask = {
        id: genId('t'),
        title,
        note,
        done: false,
        doneAt: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        projectId: pickedProjectId || null,
        parentTaskId: null,
        parentEventId: null,
        dueAt: startMs,
        start:  startMs,
        end:    endMs && endMs > startMs ? endMs : null,
        allDay: s0 ? !!s0.allDay : false,
        color: '',
        tags,
        subtasks: [],
        schedules: schedules.slice(),
        images: pendingImages.slice(),
        completedOccurrences: [],
        kanbanColumn: null,
        order: 100,
      };
      state.tasks.push(newTask);
      // 记住这次选的清单,下次非清单上下文新建时沿用
      ui.lastCreateProjectId = pickedProjectId || null;
      saveUI();
      // 攒好的子任务 → 独立 task 靠 parentTaskId 挂接(内嵌 subtasks 数组桌面端永久不可见,见 12508 审计注释)。
      // 输入框里还没提交的那条也一起收(用户打完字直接点保存,不该丢)。
      const _subIn = subWrap ? subWrap.querySelector('.qe-sub-input') : null;
      const _typed = _subIn && _subIn.value.trim() ? [{ title: _subIn.value.trim() }] : [];
      pendingSubs.concat(_typed).forEach((ps, i) => {
        state.tasks.push({
          id: genId('t'),
          title: ps.title,
          done: false, doneAt: null,
          createdAt: Date.now(), updatedAt: Date.now(),
          projectId: newTask.projectId || null,
          parentTaskId: newTask.id,
          parentEventId: null,
          dueAt: null, start: null, end: null, allDay: false,
          color: '',
          tags: [], subtasks: [], images: [], completedOccurrences: [],
          kanbanColumn: null,
          order: (i + 1) * 100,
          schedules: [],
        });
      });
      pushState();
      // 加子待办:存完直接打开该任务详情(P2)并聚焦子任务输入框
      if (saveOpts.thenOpenSub) {
        closeSheet();
        _taskDetailMode = 'p2';
        _taskDetailRestoreFocus = 'sub';
        openTaskDetail(newTask.id);
        return;
      }
      closeSheet();
      renderAll();
    };
    body.querySelector('[data-action="save"]').onclick = () => save();
    // 标题已是 textarea(2026-07-25 自动换行):Enter=保存(标题是单逻辑行,视觉换行交给自动 wrap),
    // Shift+Enter 留给手动换行;IME 组词中的 Enter 不劫持
    titleEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); save(); }
    });
    // 单行起步自适应长高(组词中不动布局 — IME 铁律⑤)
    const _qeTitleAutosize = () => {
      titleEl.style.height = 'auto';
      titleEl.style.height = Math.min(titleEl.scrollHeight, 120) + 'px';
    };
    titleEl.addEventListener('input', (e) => { if (!e.isComposing) _qeTitleAutosize(); });
    titleEl.addEventListener('compositionend', _qeTitleAutosize);
    _qeTitleAutosize();
  });
}

// 简易时间选择 sheet — 改/加 schedule(只设第一个,不做多 schedule 编辑)
// Single-date edition of the dashboard's common drp calendar, anchored to the field.
let closeSingleDatePicker = null;
function openDatePicker({anchorEl,current=null,onApply}) {
  closeSingleDatePicker?.();
  let selected=current==null?'':tsToDateInput(current),month=startOfMonth(current==null?new Date():new Date(current));
  const popup=document.createElement('div');popup.className='drp-popup drp-popup-compact ps-date-picker';popup.setAttribute('role','dialog');popup.setAttribute('aria-label','选择日期');
  document.body.appendChild(popup);
  const close=()=>{popup.remove();document.removeEventListener('pointerdown',outside,true);document.removeEventListener('keydown',key,true);window.removeEventListener('resize',position);window.visualViewport?.removeEventListener('resize',position);closeSingleDatePicker=null;if(anchorEl.isConnected)anchorEl.focus({preventScroll:true});};
  const outside=e=>{if(!popup.contains(e.target)&&!anchorEl.contains(e.target))close();};
  const key=e=>{if(e.isComposing)return;if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();close();}};
  function position(){const r=anchorEl.getBoundingClientRect(),v=window.visualViewport,w=v?.width||innerWidth,h=v?.height||innerHeight,left=v?.offsetLeft||0,top=v?.offsetTop||0;popup.style.maxHeight=Math.max(160,h-16)+'px';popup.style.left=(left+Math.max(8,Math.min(r.left,w-popup.offsetWidth-8)))+'px';popup.style.top=(top+Math.max(8,Math.min(r.bottom+6,h-popup.offsetHeight-8)))+'px';}
  function apply(){const input=popup.querySelector('.drp-date-input'),value=input.value.trim().replace(/\//g,'-').replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3');if(value&&!window.PSFood.validDate(value)){popup.querySelector('.drp-summary').textContent='请输入有效日期，如 2026-09-24';input.focus();return;}selected=value;const ts=selected?new Date(selected+'T00:00:00').getTime():null;close();onApply(ts);}
  function draw(){const first=new Date(month);first.setDate(1-((first.getDay()+6)%7));let cells='';for(let i=0;i<42;i++){const d=addDays(first,i),value=tsToDateInput(d.getTime());cells+='<button type="button" class="drp-cell '+(d.getMonth()!==month.getMonth()?'out-month ':'')+(value===tsToDateInput(Date.now())?'today ':'')+(value===selected?'start':'')+'" data-date="'+value+'" aria-label="'+value+'" aria-pressed="'+(value===selected)+'">'+d.getDate()+'</button>';}
    popup.innerHTML='<div class="drp-header"><button type="button" class="drp-nav" data-month="-12" aria-label="上一年">«</button><button type="button" class="drp-nav" data-month="-1" aria-label="上一月">‹</button><div class="drp-month-labels"><span>'+month.getFullYear()+' 年 '+(month.getMonth()+1)+' 月</span></div><button type="button" class="drp-nav" data-month="1" aria-label="下一月">›</button><button type="button" class="drp-nav" data-month="12" aria-label="下一年">»</button></div><div class="drp-weekrow">'+Array.from('一二三四五六日',x=>'<div class="drp-weekday">'+x+'</div>').join('')+'</div><div class="drp-grid">'+cells+'</div><label class="drp-input-row"><span>日期</span><input class="drp-date-input" type="text" inputmode="numeric" aria-label="手动输入日期" placeholder="YYYY-MM-DD" value="'+selected+'"></label><div class="drp-footer"><span class="drp-summary" role="status">'+(selected||'请选择日期')+'</span><div class="drp-actions"><button type="button" class="drp-btn" data-pick="today">今天</button><button type="button" class="drp-btn" data-pick="clear">清除</button><button type="button" class="drp-btn" data-pick="cancel">取消</button><button type="button" class="drp-btn drp-btn-apply" data-pick="apply">确定</button></div></div>';position();
  }
  popup.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;e.stopPropagation();if(b.dataset.month){month=addMonths(month,+b.dataset.month);draw();return;}if(b.dataset.date){selected=b.dataset.date;popup.querySelector('.drp-date-input').value=selected;popup.querySelector('.drp-summary').textContent=selected;popup.querySelectorAll('.drp-cell').forEach(cell=>{const yes=cell.dataset.date===selected;cell.classList.toggle('start',yes);cell.setAttribute('aria-pressed',yes);});return;}if(b.dataset.pick==='apply')apply();else if(b.dataset.pick==='cancel')close();else if(b.dataset.pick==='clear'){selected='';draw();}else if(b.dataset.pick==='today'){selected=tsToDateInput(Date.now());month=startOfMonth(new Date());draw();}});
  popup.addEventListener('keydown',e=>{if(e.isComposing)return;if(e.key==='Enter'&&e.target.matches('input')){e.preventDefault();apply();}if(e.key==='Tab'){const items=[...popup.querySelectorAll('button,input')],first=items[0],last=items[items.length-1];if(e.shiftKey&&e.target===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&e.target===last){e.preventDefault();first.focus();}}});
  document.addEventListener('pointerdown',outside,true);document.addEventListener('keydown',key,true);window.addEventListener('resize',position);window.visualViewport?.addEventListener('resize',position);closeSingleDatePicker=close;draw();popup.querySelector('.drp-cell.start,.drp-cell.today,.drp-cell').focus({preventScroll:true});
}


function openQuickTimePickerSheet(currentSched, onSave) {
  const now = currentSched && currentSched.start ? new Date(currentSched.start) : new Date();
  // 状态 (跟桌面 schedule-add modal 一致): mode (日期/时间段) + start/end + allDay + repeat + reminderOffset
  let mode = currentSched && currentSched.kind === 'range' ? 'range' : 'date';
  let start = currentSched ? currentSched.start : (now.getTime() - now.getTime() % 60000);
  let end   = currentSched && currentSched.end ? currentSched.end : (start + 60 * 60000);
  let allDay = currentSched ? !!currentSched.allDay : false;
  let repeat = currentSched ? (currentSched.repeat || 'none') : 'none';
  let reminderOffset = currentSched && currentSched.reminderOffset != null ? currentSched.reminderOffset : null;
  // 新增 2 种 repeat 的参数
  let repeatN  = currentSched && currentSched.repeatN ? +currentSched.repeatN : 2;
  let weekdays = Array.isArray(currentSched && currentSched.weekdays) ? currentSched.weekdays.slice() : null;

  let panel = 'time';
  let timePart = mode === 'range' ? 'duration' : 'start';
  let savedTimedRange = null;
  // 滴答风:日期面板直接给月历(不再跳到另一个日期 sheet),range 时点两下选起止
  let viewMonth = startOfMonth(new Date(start));
  let pickEnd = false;
  function calendarHtml() {
    const gridStart = startOfWeek(viewMonth);
    const today0 = startOfDay(new Date()).getTime();
    const startDay = startOfDay(new Date(start)).getTime();
    const endDay = startOfDay(new Date(end)).getTime();
    let cells = '';
    for (let i = 0; i < 42; i++) {
      const d = addDays(gridStart, i);
      const ts = startOfDay(d).getTime();
      const cls = ['sa-cal-cell',
        d.getMonth() === viewMonth.getMonth() ? '' : 'out',
        ts === today0 ? 'today' : '',
        ts === startDay ? 'start' : '',
        (mode === 'range' && ts === endDay) ? 'end' : '',
        (mode === 'range' && ts > startDay && ts < endDay) ? 'in' : '',
      ].filter(Boolean).join(' ');
      cells += `<button type="button" class="${cls}" data-sa-day="${ts}">${d.getDate()}</button>`;
    }
    return `<div class="sa-cal">
      <div class="sa-cal-head">
        <button type="button" class="sa-cal-nav" data-sa-nav="-1" aria-label="上个月">‹</button>
        <span class="sa-cal-title">${viewMonth.getFullYear()} 年 ${viewMonth.getMonth() + 1} 月</span>
        <button type="button" class="sa-cal-nav" data-sa-nav="1" aria-label="下个月">›</button>
      </div>
      <div class="sa-cal-week">${'一二三四五六日'.split('').map(w => `<span>${w}</span>`).join('')}</div>
      <div class="sa-cal-grid">${cells}</div>
      <div class="sa-cal-quick">
        <button type="button" data-sa-quick="today">今天</button>
        <button type="button" data-sa-quick="tomorrow">明天</button>
        <button type="button" data-sa-quick="weekend">本周六</button>
        <button type="button" data-sa-quick="nextweek">下周一</button>
      </div>
    </div>`;
  }
  const minutes = () => Math.max(1, Math.round((end - start) / 60000));
  const clockText = ts => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const dateText = ts => { const d = new Date(ts); return `${d.getFullYear()}年${d.getMonth()+1}月${d.getDate()}日 周${'日一二三四五六'[d.getDay()]}`; };
  const durationText = () => {
    if (allDay) return `共 ${Math.max(1, Math.round((startOfDay(new Date(end)) - startOfDay(new Date(start))) / 86400000) + 1)} 天`;
    const m = minutes(), h = Math.floor(m / 60);
    return `共 ${h ? h + ' 小时' : ''}${m % 60 ? (h ? ' ' : '') + m % 60 + ' 分钟' : ''}`;
  };
  const options = (max, value, suffix) => Array.from({length: max + 1}, (_, n) => `<option value="${n}" ${n === value ? 'selected' : ''}>${n} ${suffix}</option>`).join('');
  function timeFields() {
    const range = mode === 'range';
    const differentDay = tsToDateInput(start) !== tsToDateInput(end);
    const duration = timePart === 'duration';
    const selected = new Date(timePart === 'end' ? end : start);
    const h = duration ? Math.floor(minutes() / 60) : selected.getHours();
    const m = duration ? minutes() % 60 : selected.getMinutes();
    return `<div class="sa-summary-grid">
      <button type="button" class="sa-summary-card ${panel === 'date' ? 'active' : ''}" data-sa-panel="date" aria-expanded="${panel === 'date'}">
        <span>日期</span><strong>${new Date(start).getMonth()+1}月${new Date(start).getDate()}日 周${'日一二三四五六'[new Date(start).getDay()]}</strong>
        <small>${range && differentDay ? '至 ' + dateText(end) : new Date(start).getFullYear() + ' 年'}</small>
      </button>
      <button type="button" class="sa-summary-card ${panel === 'time' ? 'active' : ''}" data-sa-panel="time" aria-expanded="${panel === 'time'}" ${allDay ? 'disabled' : ''}>
        <span>时间</span><strong>${allDay ? '全天' : clockText(start) + (range ? ' – ' + clockText(end) : '')}</strong>
        <small>${range ? durationText() : '指定时间'}</small>
      </button>
    </div>
    <div class="sa-time-editor">
      ${panel === 'date' || allDay ? `${calendarHtml()}${['start', ...(range ? ['end'] : [])].map(part => `<div class="sa-date-row"><span>${part === 'start' ? '开始日期' : '结束日期'}</span><button type="button" class="sa-date-value" data-sa-date="${part}">${dateText(part === 'end' ? end : start)}<span class="ico-chevron-down" aria-hidden="true"></span></button></div>`).join('')}` : `
        ${range ? `<div class="sa-time-parts" aria-label="调整时间">${[['start','开始'],['end','结束'],['duration','时长']].map(([part,label]) => `<button type="button" data-sa-part="${part}" class="${timePart === part ? 'active' : ''}" aria-pressed="${timePart === part}">${label}</button>`).join('')}</div>` : ''}
        ${!duration ? `<button type="button" class="sa-edit-date" data-sa-date="${timePart}">${dateText(timePart === 'end' ? end : start)}<span class="ico-chevron-down" aria-hidden="true"></span></button>` : ''}
        <div class="sa-time-values">
          <label><select id="sa-hours" aria-label="${duration ? '时长小时' : '小时'}">${options(duration ? Math.max(168,h) : 23,h,duration ? '小时' : '时')}</select></label>
          <label><select id="sa-minutes" aria-label="${duration ? '时长分钟' : '分钟'}">${options(59,m,'分')}</select></label>
        </div>
        ${duration ? `<div class="sa-duration-presets">${[[30,'30 分钟'],[60,'1 小时'],[120,'2 小时'],[180,'3 小时']].map(([value,label]) => `<button type="button" data-sa-duration="${value}" class="${minutes() === value ? 'active' : ''}" aria-pressed="${minutes() === value}">${label}</button>`).join('')}</div>` : ''}
      `}
      <div class="sa-range-summary" role="status">${range ? `${dateText(start)} ${allDay ? '' : clockText(start)}<br>至 ${dateText(end)} ${allDay ? '' : clockText(end)} · ${durationText()}` : `${dateText(start)} ${allDay ? '全天' : clockText(start)}`}</div>
      <div class="sa-time-error" role="alert"></div>
    </div>`;
  }

  function _render() {
    const repeatOn   = repeat && repeat !== 'none';
    const reminderOn = reminderOffset != null;
    return `
      <div class="sheet-handle"></div>
      <div class="sa-sheet">
        <div class="sa-title">${currentSched ? '编辑时间' : '设置时间'}</div>
        <div class="sa-tabs">
          <button class="sa-tab ${mode === 'date'  ? 'active' : ''}" data-sa-mode="date">日期</button>
          <button class="sa-tab ${mode === 'range' ? 'active' : ''}" data-sa-mode="range">时间段</button>
        </div>
        <div class="sa-body">
          ${timeFields()}
          <div class="sa-toggle-row">
            <span class="sa-toggle-label">全天</span>
            <label class="form-toggle"><input type="checkbox" id="sa-allday" ${allDay?'checked':''}><span></span></label>
          </div>
          <div class="sa-toggle-row">
            <span class="sa-toggle-label">重复</span>
            <label class="form-toggle"><input type="checkbox" id="sa-repeat-toggle" ${repeatOn?'checked':''}><span></span></label>
          </div>
          ${repeatOn ? `
            <div class="sa-toggle-row sa-sub-row">
              <span class="sa-toggle-label">规则</span>
              <select class="sa-select" id="sa-repeat-rule">
                <option value="daily"        ${repeat==='daily'?'selected':''}>每天</option>
                <option value="every-n-days" ${repeat==='every-n-days'?'selected':''}>每 N 天</option>
                <option value="weekly"       ${repeat==='weekly'?'selected':''}>每周</option>
                <option value="weekdays"     ${repeat==='weekdays'?'selected':''}>每周指定天</option>
                <option value="monthly"      ${repeat==='monthly'?'selected':''}>每月</option>
                <option value="workday"      ${repeat==='workday'?'selected':''}>工作日</option>
              </select>
            </div>
            ${repeat === 'every-n-days' ? `
              <div class="sa-toggle-row sa-sub-row">
                <span class="sa-toggle-label">间隔</span>
                <span class="sa-n-row">
                  <span>每</span>
                  <input type="number" class="sa-n-input" id="sa-repeat-n" min="1" max="365" step="1" value="${repeatN}">
                  <span>天</span>
                </span>
              </div>
            ` : ''}
            ${repeat === 'weekdays' ? `
              <div class="sa-toggle-row sa-sub-row sa-wd-row">
                <span class="sa-toggle-label">星期</span>
                <span class="sa-wd-chips">
                  ${[1,2,3,4,5,6,0].map((wd, i) => {
                    const chosen = Array.isArray(weekdays) && weekdays.map(n=>+n).includes(wd);
                    const lbl = '一二三四五六日'[i];
                    return `<button type="button" class="sa-wd-chip ${chosen?'active':''}" data-sa-wd="${wd}">${lbl}</button>`;
                  }).join('')}
                </span>
              </div>
            ` : ''}
          ` : ''}
          <div class="sa-toggle-row">
            <span class="sa-toggle-label">提醒</span>
            <label class="form-toggle"><input type="checkbox" id="sa-reminder-toggle" ${reminderOn?'checked':''}><span></span></label>
          </div>
          ${reminderOn ? `
            <div class="sa-toggle-row sa-sub-row">
              <span class="sa-toggle-label">时间</span>
              <select class="sa-select" id="sa-reminder-offset">
                <option value="0"    ${reminderOffset===0?'selected':''}>准时</option>
                <option value="5"    ${reminderOffset===5?'selected':''}>提前 5 分钟</option>
                <option value="15"   ${reminderOffset===15?'selected':''}>提前 15 分钟</option>
                <option value="30"   ${reminderOffset===30?'selected':''}>提前 30 分钟</option>
                <option value="60"   ${reminderOffset===60?'selected':''}>提前 1 小时</option>
                <option value="1440" ${reminderOffset===1440?'selected':''}>提前 1 天</option>
              </select>
            </div>
          ` : ''}
        </div>
        <div class="sa-actions">
          <button class="sa-btn sa-btn-cancel" data-action="cancel">取消</button>
          <button class="sa-btn sa-btn-save" data-action="save">完成</button>
        </div>
      </div>
    `;
  }

  function _readInputs(body) {
    // 兜底读 sa-repeat-n: 用户在输入框里改了数字但 change 事件还没触发 (iOS Safari 偶发)
    // 就点了"保存", 会导致 repeatN 取旧值. _readInputs 在 save / rerender 都跑, 这里同步读最新
    const nEl = body.querySelector('#sa-repeat-n');
    if (nEl && nEl.value !== '') {
      let n = parseInt(nEl.value, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 365) repeatN = n;
    }
  }

  function _rerender() {
    const body = $('sheet-body');
    if (!body) return;
    _readInputs(body);
    body.innerHTML = _render();
    _bind(body);
  }

  function _bind(body) {
    body.querySelectorAll('[data-sa-mode]').forEach(b => b.onclick = () => {
      _readInputs(body);
      mode = b.dataset.saMode;
      timePart = mode === 'range' ? 'duration' : 'start';
      if (mode === 'range' && end <= start) end = start + 60 * 60000;
      _rerender();
    });
    const allDayEl = body.querySelector('#sa-allday');
    if (allDayEl) allDayEl.onchange = () => {
      _readInputs(body);
      const next = !!allDayEl.checked;
      if (next) {
        savedTimedRange = {start, end};
        start = startOfDay(new Date(start)).getTime();
        end = startOfDay(new Date(end)).getTime();
        panel = 'date';
      } else {
        if (savedTimedRange) {
          const keepClock = (date, ts) => { const d = new Date(date), t = new Date(ts); d.setHours(t.getHours(), t.getMinutes(), 0, 0); return d.getTime(); };
          start = keepClock(start, savedTimedRange.start);
          end = keepClock(end, savedTimedRange.end);
        }
        if (end <= start) end = start + 60 * 60000;
        panel = 'time';
      }
      allDay = next;
      _rerender();
    };
    body.querySelectorAll('[data-sa-panel]').forEach(b => b.onclick = () => { panel = b.dataset.saPanel; _rerender(); });
    // 月历:翻月 / 选日 / 快捷日
    body.querySelectorAll('[data-sa-nav]').forEach(b => b.onclick = () => {
      viewMonth = addMonths(viewMonth, parseInt(b.dataset.saNav, 10) || 0);
      _rerender();
    });
    const _saSetDay = (dayTs) => {
      const withDay = (ts, day) => {
        const d = new Date(ts), base = new Date(day);
        base.setHours(allDay ? 0 : d.getHours(), allDay ? 0 : d.getMinutes(), 0, 0);
        return base.getTime();
      };
      if (mode === 'range' && pickEnd) {
        const ns = withDay(start, dayTs);
        let ne = withDay(end, dayTs);
        if (ne <= ns) ne = ns + 60 * 60000;
        start = ns; end = ne; pickEnd = false;
      } else if (mode === 'range') {
        const dur = Math.max(60 * 60000, end - start);
        start = withDay(start, dayTs);
        end = start + dur;
        pickEnd = true;
      } else {
        const delta = withDay(start, dayTs) - start;
        start += delta;
        if (Number.isFinite(end)) end += delta;
      }
      viewMonth = startOfMonth(new Date(dayTs));
      _rerender();
    };
    body.querySelectorAll('[data-sa-day]').forEach(b => b.onclick = () => {
      _readInputs(body);
      _saSetDay(parseInt(b.dataset.saDay, 10));
    });
    body.querySelectorAll('[data-sa-quick]').forEach(b => b.onclick = () => {
      _readInputs(body);
      const now = new Date();
      const today0 = startOfDay(now).getTime();
      let dayTs = today0;
      const q = b.dataset.saQuick;
      if (q === 'tomorrow') dayTs = addDays(new Date(today0), 1).getTime();
      else if (q === 'weekend') {
        const dow = (now.getDay() + 6) % 7;                        // 0=周一 … 5=周六
        dayTs = addDays(new Date(today0), dow <= 5 ? (5 - dow) : 0).getTime();
      } else if (q === 'nextweek') {
        dayTs = addDays(startOfWeek(now), 7).getTime();
      }
      _saSetDay(dayTs);
    });
    body.querySelectorAll('[data-sa-part]').forEach(b => b.onclick = () => { timePart = b.dataset.saPart; _rerender(); });
    body.querySelectorAll('[data-sa-date]').forEach(b => b.onclick = () => {
      const part = b.dataset.saDate;
      openDatePicker({anchorEl: b, current: part === 'end' ? end : start, onApply: ts => {
        if (ts == null) return;
        const d = new Date(ts), old = new Date(part === 'end' ? end : start);
        d.setHours(allDay ? 0 : old.getHours(), allDay ? 0 : old.getMinutes(), 0, 0);
        if (part === 'start') { const delta = d.getTime() - start; start += delta; end += delta; }
        else end = d.getTime();
        _rerender();
      }});
    });
    const changeTime = () => {
      const h = +body.querySelector('#sa-hours').value, m = +body.querySelector('#sa-minutes').value;
      if (timePart === 'duration') end = start + Math.max(1, h * 60 + m) * 60000;
      else {
        const d = new Date(timePart === 'end' ? end : start);
        d.setHours(h, m, 0, 0);
        if (timePart === 'start') { const delta = d.getTime() - start; start += delta; end += delta; }
        else {
          end = d.getTime();
          // 结束时刻早于起点表示跨夜，保留用户显式选过的其他结束日期。
          if (end <= start && tsToDateInput(end) === tsToDateInput(start)) { d.setDate(d.getDate()+1); end = d.getTime(); }
        }
      }
      _rerender();
    };
    body.querySelectorAll('#sa-hours, #sa-minutes').forEach(el => el.onchange = changeTime);
    body.querySelectorAll('[data-sa-duration]').forEach(b => b.onclick = () => {
      end = start + Number(b.dataset.saDuration) * 60000; _rerender();
    });
    const repeatToggle = body.querySelector('#sa-repeat-toggle');
    if (repeatToggle) repeatToggle.onchange = () => {
      _readInputs(body);
      repeat = repeatToggle.checked ? 'daily' : 'none';
      _rerender();
    };
    const repeatRule = body.querySelector('#sa-repeat-rule');
    if (repeatRule) repeatRule.onchange = () => {
      repeat = repeatRule.value;
      // 切到新规则时给合理默认
      if (repeat === 'every-n-days' && !repeatN) repeatN = 2;
      if (repeat === 'weekdays' && !(Array.isArray(weekdays) && weekdays.length)) {
        weekdays = [new Date(start).getDay()];
      }
      _rerender();   // 需要展示对应副控件
    };
    const repeatNEl = body.querySelector('#sa-repeat-n');
    if (repeatNEl) repeatNEl.onchange = () => {
      let n = parseInt(repeatNEl.value, 10);
      if (!Number.isFinite(n) || n < 1) n = 1;
      if (n > 365) n = 365;
      repeatN = n;
    };
    body.querySelectorAll('[data-sa-wd]').forEach(b => b.onclick = () => {
      const wd = parseInt(b.dataset.saWd, 10);
      if (!Array.isArray(weekdays)) weekdays = [];
      const set = new Set(weekdays.map(n => +n));
      if (set.has(wd)) set.delete(wd); else set.add(wd);
      weekdays = Array.from(set).sort((a, b) => a - b);
      _rerender();
    });
    const reminderToggle = body.querySelector('#sa-reminder-toggle');
    if (reminderToggle) reminderToggle.onchange = () => {
      _readInputs(body);
      reminderOffset = reminderToggle.checked ? 0 : null;
      _rerender();
    };
    const reminderOffsetEl = body.querySelector('#sa-reminder-offset');
    if (reminderOffsetEl) reminderOffsetEl.onchange = () => {
      reminderOffset = parseInt(reminderOffsetEl.value, 10);
    };
    body.querySelector('[data-action="cancel"]').onclick = () => {
      closeSheet();
      if (typeof onSave === 'function') onSave(currentSched);  // 不变
    };
    body.querySelector('[data-action="save"]').onclick = () => {
      _readInputs(body);
      if (!Number.isFinite(start) || !Number.isFinite(end) || (mode === 'range' && (allDay ? end < start : end <= start))) {
        body.querySelector('.sa-time-error').textContent = '结束时间需要晚于开始时间，请调整结束日期或时长。';
        return;
      }
      const out = {
        ...(currentSched || {}),
        // 'legacy' 是「从 t.start 合成的伪 schedule」哨兵,不许继承成真实 id ——
        // 两条都叫 legacy 时按 id 删除会连删多条(2026-07-20 #1 根源)
        id: (currentSched && currentSched.id && currentSched.id !== 'legacy')
          ? currentSched.id
          : ('sl-' + Math.random().toString(36).slice(2, 10)),
        kind: mode === 'range' ? 'range' : 'date',
        start,
        allDay,
        repeat,
        reminderOffset,
      };
      if (mode === 'range') out.end = end; else delete out.end;
      // 新增 2 种 repeat 的参数
      if (repeat === 'every-n-days') {
        out.repeatN = Math.max(1, Math.min(365, parseInt(repeatN, 10) || 2));
      }
      if (repeat === 'weekdays') {
        out.weekdays = Array.isArray(weekdays) && weekdays.length
          ? weekdays.map(n => +n).filter(n => n >= 0 && n <= 6).sort((a, b) => a - b)
          : [new Date(start).getDay()];
      }
      closeSheet();
      onSave(out);
    };
  }

  showSheet(_render(), {
    onMount: body => {
      $('sheet').classList.remove('td-p1', 'td-p2');
      $('sheet').classList.add('schedule-time-sheet');
      body.style.height = ''; body.style.maxHeight = '';
      _bind(body);
    },
    onClose: () => { closeSingleDatePicker?.(); $('sheet').classList.remove('schedule-time-sheet'); },
  });
}

// 子任务 ↔ 检查事项 互转(2026-07-11 #7)— contextmenu(安卓长按触发;iOS Safari 无此事件)
document.addEventListener('contextmenu', (e) => {
  const li = e.target.closest && e.target.closest('li.dp-sub[data-sub-id]');
  if (!li || e.target.closest('input, textarea, select, [contenteditable]')) return;
  const sub = (state && state.tasks || []).find(x => x.id === li.dataset.subId);
  if (!sub || !sub.parentTaskId) return;
  e.preventDefault();
  showPopover([{
    label: sub.checklistItem ? '转为普通子任务(持久)' : '转为检查事项(每次重复重置)',
    icon: 'ico-list',
    action: () => {
      closePopover();
      sub.checklistItem = !sub.checklistItem;
      if (!sub.checklistItem) { sub.done = false; sub.doneAt = null; }   // 回持久语义,默认未完成
      sub.updatedAt = Date.now();
      pushState();
      openTaskDetail(sub.parentTaskId);
      renderAll();
    },
  }], { anchor: li });
});

// =========================================================
// ===== 全局事件绑定 =====
// =========================================================
function bindGlobalEvents() {
  $('topbar-left-btn').addEventListener('click', () => {
    if (ui.tab === 'calendar') openCalendarModeSwitcher();
    else if (ui.tab === 'ledger') openLedgerViewSwitcher();
    else if (ui.tab === 'settings' && ui.settingsPage) { ui.settingsPage = null; renderAll(); }
    else openDrawerNav();
  });
  $('topbar-right-btn').addEventListener('click', () => {
    if (ui.tab === 'tasks') openListMoreMenu();
    else if (ui.tab === 'calendar') openCalendarMoreMenu();
    else if (ui.tab === 'works') openWorksSortMenu($('topbar-right-btn'));
    else if (ui.tab === 'summary') {
      summaryState.searchOpen = !summaryState.searchOpen;
      if (!summaryState.searchOpen) summaryState.searchQuery = '';
      renderAll();
    }
  });
  // 第二个右上按钮 — 项目 tab:点击直接切换列表/相册视图(无菜单)
  $('topbar-right-btn2').addEventListener('click', () => {
    if (ui.tab === 'calendar') {
      if (ui.calSideOpen) closeCalSideDrawer(); else openCalSideDrawer();
    } else if (ui.tab === 'works') {
      setWorksUiPref({ view: worksState.view === 'gallery' ? 'list' : 'gallery' });
    }
  });
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!(t instanceof Element)) return;
    if (t.dataset && t.dataset.action === 'close-drawer-nav') closeDrawerNav();
    if (t.dataset && t.dataset.action === 'close-drawer-right') closeCalendarSidebar();
    if (t.dataset && t.dataset.action === 'close-popover') closePopover();
    if (t.dataset && t.dataset.action === 'close-sheet') {
      // 防误关: sheet 标记了 noMaskClose 且 target 是 mask → 拒绝
      // 适合需要 native picker (input[type=date] 等) 的 sheet, iOS 关 picker 时
      // 合成 click 容易落在 mask 上把 sheet 一起关掉
      const sheet = $('sheet');
      if (sheet && sheet.dataset.noMaskClose === '1' && t.classList && t.classList.contains('sheet-mask')) {
        // 让用户必须点 sheet 内的"取消"按钮 (那是 .modal-btn, 不是 .sheet-mask)
        return;
      }
      closeSheet();
    }
  });
  // tab bar 由 renderTabBar 自带 click handler,这里不再重复绑定
  // FAB 短按 = 新建任务;长按 = 从模板创建
  (function bindFab() {
    const fab = $('fab');
    let timer = null, longPressed = false;
    function clearTimer() { if (timer) { clearTimeout(timer); timer = null; } }
    function start() {
      longPressed = false;
      clearTimer();
      timer = setTimeout(() => {
        if (ui.tab === 'summary' || ui.tab === 'ledger') return;   // 这些 tab 的 FAB 无长按动作
        longPressed = true;
        try { navigator.vibrate && navigator.vibrate(15); } catch (_) {}
        if (hasUsableTemplatesM()) {
          openCreateFromTemplatePicker();
        } else {
          showToast('还没有可用模板,在桌面端创建后会同步过来');
        }
      }, 450);
    }
    function cancel() { clearTimer(); }
    fab.addEventListener('touchstart', start, { passive: true });
    fab.addEventListener('touchend',   cancel, { passive: true });
    fab.addEventListener('touchmove',  cancel, { passive: true });
    fab.addEventListener('touchcancel', cancel, { passive: true });
    fab.addEventListener('mousedown',  start);
    fab.addEventListener('mouseup',    cancel);
    fab.addEventListener('mouseleave', cancel);
    fab.addEventListener('click', (e) => {
      if (longPressed) { e.preventDefault(); e.stopPropagation(); longPressed = false; return; }
      if (ui.tab === 'summary') openSummaryEditorPage({ mode: 'new' });
      else if (ui.tab === 'ledger') openLedgerAddSheet();
      else openCreateTaskSheet();
    });
  })();
  // 顶部标题点击:日历 tab 时回今日
  $('topbar-title').parentElement.addEventListener('click', () => {
    if (ui.tab === 'calendar') {
      ui.calCursor = Date.now();
      ui.calSelectedDay = startOfDay(new Date()).getTime();
      saveUI(); renderAll();
    }
  });
  // 切回前台 / 切到后台 — visibilitychange 处理:
  //   - 后台时:主动关 watcher(WebSocket)→ 让页面 BFCache 资格成立,iOS 不会强制 reload
  //   - 前台时:重启 watcher + 拉一次 state
  // 节流版避免 visibilitychange 风暴(iOS 切换 / 键盘弹出都会触发)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      // 切到后台 — 关掉 WebSocket。BFCache 不允许开放 WS;关了之后 iOS / Chrome 能把 tab 整个冷冻起来
      // 切回前台时再 reopen(下面的 visible 分支)。即使 iOS 没用 BFCache,关 WS 也省电
      try { stopWatch(); } catch (_) {}
      return;
    }
    if (!uid || !state) return;
    startWatchThrottled('visibilitychange');
    pullStateOnceThrottled('visibilitychange');
  });
  // BFCache 恢复事件:页面从 BFCache 复原(没触发 load / DOMContentLoaded)。
  // 这时 watcher 一定是关的(上面 hidden 分支关掉的),要重启
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && uid && state) {
      console.log('[bfcache] restored, restart watcher + pull');
      startWatchThrottled('pageshow-bfcache');
      pullStateOnceThrottled('pageshow-bfcache');
    }
  });
  // 网络从断开恢复 → 重启 watcher + 拉一次状态。手机在地铁、电梯进出 / WiFi 切 4G 时常见
  window.addEventListener('online', () => {
    if (!uid || !state) return;
    console.log('[cloud] network online — restart watcher + pull');
    startWatchThrottled('online');
    pullStateOnceThrottled('online');
  });
  // 离线时把同步条标红,用户知道现在不是 app 出问题,是网络断了
  window.addEventListener('offline', () => {
    setSync('error', '网络断开,等待恢复…');
  });
}

// iOS / Android 软键盘弹起时把 sheet 上移,避免输入框被遮
// visualViewport.height 在键盘弹起时会变小(键盘占用部分);用 window.innerHeight - vv.height 算键盘高度
// 是否独立 PWA(加到主屏)运行 — 此时没有浏览器返回手势
const _PSF_STANDALONE = window.navigator.standalone === true
  || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

// ===== 任务页左边缘右拉 → 呼出 drawer-nav(仅独立 PWA;浏览器内交给下面的历史守卫)=====
(function bindEdgeSwipeDrawer() {
  // 浏览器内 iOS Safari 的「边缘返回」拦不干净 — 改由 bindHistoryGuard 的 popstate 兜底。
  // 这套拖拽手势只在独立 PWA(无浏览器返回)里用,避免和系统返回打架导致抽屉一闪就关。
  if (!_PSF_STANDALONE) return;
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false, locked = null;
  let panel = null, drawer = null, mask = null;
  const EDGE_SIZE = 24;
  const OPEN_THRESHOLD = 80;

  function reset(open) {
    dragging = false;
    locked = null;
    if (panel) { panel.style.transition = ''; panel.style.transform = ''; }
    if (mask) mask.style.background = '';
    if (drawer && !open && !drawer.classList.contains('open')) {
      // 没打开 → 加回 hidden(避免遮其它点击)
      setTimeout(() => {
        if (drawer && !drawer.classList.contains('open')) drawer.classList.add('hidden');
      }, 260);
    }
  }
  document.body.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    if (typeof ui === 'undefined' || ui.tab !== 'tasks') return;
    drawer = document.getElementById('drawer-nav');
    if (!drawer) return;
    if (drawer.classList.contains('open')) return;
    panel = drawer.querySelector('.drawer-panel');
    mask = drawer.querySelector('.drawer-mask');
    if (!panel) return;
    const t = e.touches[0];
    if (t.clientX > EDGE_SIZE) return;
    // 别拦输入 / sheet / popover
    if (e.target.closest && e.target.closest('input, textarea, button, .sheet-body, #sheet, .popover-body')) return;
    startX = t.clientX; startY = t.clientY;
    dx = 0; dy = 0;
    dragging = true; locked = null;
    drawer.classList.remove('hidden');
    panel.style.transition = 'none';
    panel.style.transform = 'translateX(-100%)';
  }, { passive: true });
  document.body.addEventListener('touchmove', (e) => {
    if (!dragging) return;
    const t = e.touches[0];
    dx = t.clientX - startX;
    dy = t.clientY - startY;
    if (locked == null && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
      locked = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    }
    if (locked === 'y') { reset(false); return; }
    // 关键:从左边缘开始的横向拖拽 → preventDefault 吃掉 iOS Safari 的「边缘返回」系统手势,
    // 否则系统返回会和呼出抽屉同时触发(监听器必须 passive:false 才能 preventDefault)
    if (e.cancelable) e.preventDefault();
    if (locked !== 'x' || dx <= 0) return;
    const w = panel.getBoundingClientRect().width || 280;
    const ratio = Math.min(1, dx / w);
    panel.style.transform = `translateX(${(ratio - 1) * 100}%)`;
    if (mask) mask.style.background = `rgba(0, 0, 0, ${0.34 * ratio})`;
  }, { passive: false });
  document.body.addEventListener('touchend', () => {
    if (!dragging) return;
    if (panel) panel.style.transition = '';
    if (mask) mask.style.background = '';
    if (locked === 'x' && dx >= OPEN_THRESHOLD) {
      if (panel) panel.style.transform = '';
      // 走 openDrawerNav 让它 render + 加 open class(rAF)
      if (typeof openDrawerNav === 'function') openDrawerNav();
      else drawer.classList.add('open');
      reset(true);
    } else {
      reset(false);
    }
  });
  document.body.addEventListener('touchcancel', () => reset(false));
})();

// ===== 历史守卫:浏览器内吃掉「边缘返回」,改成关浮层 / 任务页呼出左侧栏 =====
// iOS Safari 的边缘返回是系统手势,preventDefault 拦不住;改用 pushState 守卫:
// 任何「返回」都先弹到守卫条目(不离开 app),由 popstate 接管处理。
(function bindHistoryGuard() {
  if (_PSF_STANDALONE) return;   // 独立 PWA 没有浏览器返回,不需要守卫
  const _t0 = Date.now();
  try { history.pushState({ _psfGuard: 1 }, ''); } catch (_) {}
  window.addEventListener('popstate', () => {
    // 立刻补一个守卫,保证下次返回还被接住,不会真的退出 app
    try { history.pushState({ _psfGuard: 1 }, ''); } catch (_) {}
    if (Date.now() - _t0 < 600) return;   // 忽略加载初期可能的 popstate
    const shown = (id, cls) => {
      const el = document.getElementById(id);
      return el && (cls ? el.classList.contains(cls) : !el.classList.contains('hidden'));
    };
    // 返回 = 先收起最上层浮层
    if (shown('img-lightbox') && typeof closeImageLightbox === 'function') { try { closeImageLightbox(); } catch (_) {} return; }
    if (shown('sheet') && typeof closeSheet === 'function') { try { closeSheet(); } catch (_) {} return; }
    if (shown('popover') && typeof closePopover === 'function') { try { closePopover(); } catch (_) {} return; }
    if (shown('cal-side-drawer', 'open') && typeof closeCalSideDrawer === 'function') { try { closeCalSideDrawer(); } catch (_) {} return; }
    if (shown('drawer-nav', 'open')) { try { closeDrawerNav(); } catch (_) {} return; }
    // 没有浮层:任务页 → 呼出左侧清单栏
    if (typeof ui !== 'undefined' && ui.tab === 'tasks' && typeof openDrawerNav === 'function') {
      try { openDrawerNav(); } catch (_) {}
    }
  });
})();

// ===== 下拉刷新 — 在主 view 顶部下拉超过阈值触发 manualPullState =====
(function bindPullRefresh() {
  const view = document.getElementById('view');
  if (!view) return;
  let indicator = document.getElementById('pull-refresh-indicator');
  if (!indicator) {
    indicator = document.createElement('div');
    indicator.id = 'pull-refresh-indicator';
    indicator.className = 'pull-refresh';
    indicator.innerHTML = `<span class="pull-refresh-arrow"></span><span class="pull-refresh-label">下拉刷新</span>`;
    view.parentElement.insertBefore(indicator, view);
  }
  const THRESHOLD = 130;        // 拉超过这个距离才触发刷新(以前 80 太低,正常滑就过)
  const MAX = 160;
  const TRIGGER_AFTER = 14;     // 第一次明确运动阈值,防短滑误锁
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false, locked = null, busy = false;

  function setIndicator(d) {
    const clamped = Math.min(d, MAX);
    indicator.style.transform = `translateY(${clamped - 50}px)`;
    indicator.style.opacity = String(Math.min(1, d / 30));
    // 让整个 view 跟着手指一起下移,看起来像把列表从顶部"拽下来"露出 indicator
    view.style.transform = `translateY(${clamped}px)`;
    // 底边裁掉下移量 — 玻璃皮肤 tabbar 是透明的,不裁的话列表内容会从 tabbar 后面透出来
    // (iPhone 17e 实机反馈 2026-07-24);不透明皮肤下等价无感
    view.style.clipPath = `inset(0 0 ${clamped}px 0)`;
    view.style.webkitClipPath = view.style.clipPath;
    const ready = d >= THRESHOLD;
    indicator.classList.toggle('ready', ready);
    const lbl = indicator.querySelector('.pull-refresh-label');
    if (lbl) lbl.textContent = ready ? '松开刷新' : '下拉刷新';
  }
  function reset() {
    indicator.style.transition = 'transform .22s ease, opacity .22s ease';
    view.style.transition = 'transform .22s ease, clip-path .22s ease';
    indicator.style.transform = '';
    indicator.style.opacity = '';
    view.style.transform = '';
    view.style.clipPath = '';
    view.style.webkitClipPath = '';
    setTimeout(() => {
      indicator.style.transition = '';
      view.style.transition = '';
    }, 250);
  }
  view.addEventListener('touchstart', (e) => {
    if (busy) return;
    if (e.touches.length !== 1) return;
    // 只在任务 tab 启用下拉刷新 — 日历/统计/设置 各自有内部滚动容器,view.scrollTop 永远是 0,
    // 不限定 tab 会让日历下拉误触发(cal-week-body 才是真滚动容器)
    if (typeof ui !== 'undefined' && ui.tab !== 'tasks') return;
    // 起手时必须已经在顶部(允许 1px 浮动)— 如果在中间下滑回顶,不会触发
    if (view.scrollTop > 1) return;
    // 不拦输入 / sheet / popover
    if (e.target.closest && e.target.closest('input, textarea, button, .sheet-body, #sheet, .popover-body')) return;
    const t = e.touches[0];
    startX = t.clientX; startY = t.clientY;
    dx = 0; dy = 0;
    dragging = true; locked = null;
    indicator.style.transition = 'none';
    view.style.transition = 'none';
  }, { passive: true });
  view.addEventListener('touchmove', (e) => {
    if (!dragging) return;
    const t = e.touches[0];
    dx = t.clientX - startX;
    dy = t.clientY - startY;
    // 方向锁定:第一次明显运动决定走哪条路
    if (locked == null) {
      const ax = Math.abs(dx), ay = Math.abs(dy);
      if (ax > TRIGGER_AFTER || ay > TRIGGER_AFTER) {
        // 必须明确向下 + 垂直主导,才接管;否则放弃,让 native 处理
        if (dy > 0 && ay > ax) locked = 'pull';
        else { locked = 'cancel'; dragging = false; reset(); return; }
      } else {
        return;
      }
    }
    if (locked !== 'pull' || dy <= 0) return;
    setIndicator(dy);
  }, { passive: true });
  // 第二个 listener:passive: false。
  // 必须从第一次 touchmove 就 preventDefault,否则 Android Chrome 在前 10-15px 内已经启动 native pull-to-reload,
  // 等我们的 locked='pull' 设值再 preventDefault 已经晚了。
  // 条件:dragging(touchstart 已经过 tab/顶部检查) + 向下 + 垂直主导 — 满足才 preventDefault。
  view.addEventListener('touchmove', (e) => {
    if (!dragging) return;
    if (locked === 'cancel') return;
    const t = e.touches[0];
    const _dy = t.clientY - startY;
    const _dx = t.clientX - startX;
    if (_dy > 0 && Math.abs(_dy) >= Math.abs(_dx)) {
      if (e.cancelable) e.preventDefault();
    }
  }, { passive: false });
  async function endDrag() {
    if (!dragging) { reset(); return; }
    dragging = false;
    // 只在锁定为 pull 且过阈值才触发刷新;其它情况直接静默
    if (locked === 'pull' && dy >= THRESHOLD) {
      busy = true;
      indicator.classList.remove('ready');
      indicator.classList.add('refreshing');
      indicator.style.transition = 'transform .22s ease';
      view.style.transition = 'transform .22s ease';
      indicator.style.transform = 'translateY(20px)';
      indicator.style.opacity = '1';
      // refreshing 状态下让 view 留在 indicator 下方一段距离,跟手指松开后视觉连贯
      view.style.transform = 'translateY(70px)';
      view.style.clipPath = 'inset(0 0 70px 0)';
      view.style.webkitClipPath = view.style.clipPath;
      const lbl = indicator.querySelector('.pull-refresh-label');
      if (lbl) lbl.textContent = '正在同步…';
      let result = 'error';
      try {
        result = await (typeof manualPullState === 'function' ? manualPullState() : 'no-cloud');
      } catch (_) {}
      busy = false;
      indicator.classList.remove('refreshing');
      reset();
      const errSuffix = (typeof _lastSyncErrorMsg === 'string' && _lastSyncErrorMsg) ? (':' + _lastSyncErrorMsg) : '';
      const msg =
        result === 'updated'   ? '已拉取云端更新' :
        result === 'no-change' ? ('已是最新' + (errSuffix && _lastSyncErrorMsg === '云端无 state' ? errSuffix : '')) :
        result === 'no-cloud'  ? ('请先登录或检查网络' + errSuffix) :
                                 ('同步失败' + errSuffix);
      try { showToast && showToast(msg, 4500); } catch (_) {}
    } else {
      reset();
    }
    dy = 0;
  }
  view.addEventListener('touchend', endDrag);
  view.addEventListener('touchcancel', endDrag);
})();

(function bindSheetKeyboardLift() {
  const vv = window.visualViewport;
  if (!vv) return;
  let lastOffset = 0;
  // 算法:每次 apply 都先复原 transform 再测真位置, 算需要 lift 的绝对值, 一次性 set。
  // 不再累加 (旧 0703 的 bug: 多次 vv.resize 期间 lift 滚雪球, 把 sheet 顶部跑出视窗)。
  // (Kayu 2026-05-27 第三次报: 新建/编辑 sheet 一开始输入框完全看不见, 关键盘才能下来)
  let applying = false;
  const apply = () => {
    if (applying) return;
    const sheet = $('sheet');
    if (!sheet || sheet.classList.contains('hidden')) return;
    if(sheet.classList.contains('food-stock-sheet')){lastOffset=0;return;}
    const body = $('sheet-body');
    if (!body) return;
    const kbHeight = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    const ae = document.activeElement;
    const focused = ae && body.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);

    // 没键盘 或 焦点不在 sheet 里 → 复位 (transform + padding-bottom 都清, 让 css 默认值 calc(20+safe-bottom) 回来)
    if (kbHeight < 50 || !focused) {
      if (lastOffset !== 0) {
        applying = true;
        // ⚠ 别在两帧后把 transition 清掉:.18s 的过渡才跑了 ~32ms 就被撤掉,
        // 属性会直接跳到终值 —— 看起来就是「顶一下」而不是滑上去(Kayu 2026-08-21 报的卡顿)。
        // 让它自己跑完;transition 留在 inline style 上没有副作用(transform 只有这里写)。
        body.style.transition = 'transform .18s ease, padding-bottom .18s ease';
        body.style.transform = '';
        body.style.paddingBottom = '';
        lastOffset = 0;
        applying = false;
      }
      return;
    }

    // 键盘开了 + 焦点在 sheet 里 — 整个 sheet body 上抬一个键盘高度, sheet 底跟键盘顶贴齐。
    // 但 .sheet-body 默认 padding-bottom = calc(20px + safe-bottom), 工具栏在这个 padding 之上
    // 还有 20-50px 空白(iPhone 有 home indicator 时尤其明显)。键盘开起来这片本来就被键盘盖了,
    // 不需要 safe-area, 所以把 padding-bottom 临时压成 0; 键盘关了再还原。
    // (Kayu 2026-05-28 报: 工具栏底部跟输入法之间总有空白)
    applying = true;
    const newOffset = -kbHeight;

    if (newOffset === lastOffset) {
      applying = false;
      return;
    }
    body.style.transition = 'transform .18s ease, padding-bottom .18s ease';
    body.style.transform = `translate3d(0, ${newOffset}px, 0)`;
    body.style.paddingBottom = '0px';
    lastOffset = newOffset;
    applying = false;
    // 抬完了再看要不要把焦点滚进视野。
    // 只在【真的看不见】时才滚 —— 以前无条件 scrollIntoView({block:'center'}),
    // 焦点本来就可见时也硬把它拽到正中间,叠在抬升动画上就是那一下顿挫(Kayu 2026-08-21 报)
    requestAnimationFrame(() => {
      try {
        if (!ae || typeof ae.getBoundingClientRect !== 'function') return;
        const r = ae.getBoundingClientRect();
        const visTop = vv.offsetTop;
        const visBottom = vv.offsetTop + vv.height;
        if (r.top >= visTop + 8 && r.bottom <= visBottom - 8) return;   // 已经看得见,别动
        if (typeof ae.scrollIntoView === 'function') {
          ae.scrollIntoView({ block: 'nearest', behavior: 'auto' });    // nearest:最小位移
        }
      } catch (_) {}
    });
  };
  // vv 的 resize/scroll 在键盘弹出动画期间会连发几十次 —— 用 rAF 合并成每帧最多一次,
  // 否则每次事件都读一遍布局再写一次 style,自己把自己顶卡(渲染规范 5.4)
  let rafId = 0;
  const applyThrottled = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; apply(); });
  };
  vv.addEventListener('resize', applyThrottled);
  vv.addEventListener('scroll', applyThrottled);
  // focus/blur 触发 — 键盘可能在 vv 事件之前调起
  document.addEventListener('focusin', () => setTimeout(applyThrottled, 80), true);
  document.addEventListener('focusout', () => setTimeout(applyThrottled, 80), true);
})();

// 启动耗时体检 —— 把每一段单独记下来,下次看 mobile-debug.log 就能直接读出
// 时间花在哪(导航 / SDK / app.js / css / 首次绘制),不用再靠猜。
function _logBootTiming() {
  setTimeout(() => {
    try {
      const nav = (performance.getEntriesByType('navigation') || [])[0];
      const res = performance.getEntriesByType('resource') || [];
      const one = (needle) => {
        const r = res.find(x => (x.name || '').indexOf(needle) >= 0);
        return r ? Math.round(r.responseEnd - r.startTime) : -1;
      };
      const fcp = (performance.getEntriesByName('first-contentful-paint') || [])[0];
      psLog('LOG', 'boot-timing'
        + ' nav=' + (nav ? Math.round(nav.responseEnd - nav.startTime) : -1) + 'ms'
        + ' css=' + one('style.css') + 'ms'
        + ' appjs=' + one('app.js') + 'ms'
        + ' sdk=' + one('cloudbase') + 'ms'
        + ' dcl=' + (nav ? Math.round(nav.domContentLoadedEventEnd) : -1) + 'ms'
        + ' fcp=' + (fcp ? Math.round(fcp.startTime) : -1) + 'ms'
        + ' snapshot=' + (_bootedFromSnapshot ? 'yes' : 'no'));
    } catch (_) {}
  }, 4000);
}

// 启动
applyTheme();
_bootFromSnapshot();   // 先用本地快照秒开;没快照就静默跳过,走原来的「等 pull」路径
bindGlobalEvents();
_initCloud();          // SDK 后台加载 → init → setupAuth(不挡首屏)
_logBootTiming();
