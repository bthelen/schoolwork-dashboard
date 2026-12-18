const app = document.getElementById('app');
const state = { data: null, child: null, showAll: {}, pollTimer: null, notice: null };

/** Tiny DOM helper. Text always goes through textContent, so scraped data can never inject markup. */
const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
};

const tzQuery = () => {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz ? `?tz=${encodeURIComponent(tz)}` : '';
  } catch {
    return '';
  }
};

const api = async (path, opts) => {
  const res = await fetch(path, { credentials: 'same-origin', ...opts });
  const body = await res.json().catch(() => null);
  if (res.status === 401) {
    throw Object.assign(new Error(body?.message || body?.error || 'unauthorized'), { code: 401, reason: body?.error });
  }
  if (!res.ok && res.status !== 202) {
    throw Object.assign(new Error(body?.error || `Request failed (${res.status})`), { code: res.status });
  }
  return body;
};
const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

/* ---------- dates ---------- */
const hasDate = (iso) => typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso) && !Number.isNaN(Date.parse(`${iso}T00:00:00Z`));
const dayNum = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const fmtDate = (iso) => hasDate(iso)
  ? new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
  : '';
const rel = (due, today) => {
  if (!hasDate(due)) return 'No due date';
  const d = dayNum(due) - dayNum(today);
  if (d < -1) return `${-d} days overdue`;
  if (d === -1) return '1 day overdue';
  if (d === 0) return 'Due today';
  if (d === 1) return 'Due tomorrow';
  if (d <= 7) return `Due ${fmtDate(due).split(',')[0]}`;
  return `Due ${fmtDate(due)}`;
};
const ago = (iso) => {
  if (!iso) return 'never';
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} sec ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.floor(m / 60);
  return hr < 24 ? `${hr} hr ago` : `${Math.round(hr / 24)} days ago`;
};

/* ---------- views ---------- */
const gradeChip = (g) => {
  const cls = g == null ? 'g-na' : g >= 90 ? 'g-a' : g >= 80 ? 'g-b' : g >= 70 ? 'g-c' : 'g-d';
  return h('span', { class: `grade ${cls}`, title: g == null ? 'No grades entered yet' : `Current average ${g}` }, g == null ? 'No grades' : String(Math.round(g)));
};

const scoreText = (a) => {
  const v = a.gradeValue.trim();
  if (/^\d+(\.\d+)?$/.test(v) && a.maxValue) return `${v}/${a.maxValue}`;
  return v;
};

const LOW_SCORE_PCT = 75;
/** Score as a percentage, or null for codes like PRF or when the maximum is unknown. */
const scorePct = (a) => {
  const v = a.gradeValue.trim();
  return /^\d+(\.\d+)?$/.test(v) && a.maxValue ? (Number.parseFloat(v) / a.maxValue) * 100 : null;
};

const item = (a, today, kind) => {
  const isGraded = kind === 'good';
  const pct = isGraded ? scorePct(a) : null;
  const low = pct != null && pct < LOW_SCORE_PCT;
  const unknown = a.status === 'unknown' || a.gradeValue.trim().toLowerCase() === 'pnd';
  return h('li', { class: 'item' },
    h('div', { class: 't' },
      h('b', {}, a.title),
      unknown ? h('span', { class: 'tag', title: 'Grade code from Frontline' }, a.gradeValue.trim().toUpperCase()) : null,
      h('span', {}, `${a.course}${a.category ? ' · ' + a.category : ''}`)),
    h('div', { class: 'r' },
      isGraded
        ? h('strong', { class: low ? 'low' : null, title: pct != null ? `${Math.round(pct)}%` : null }, scoreText(a))
        : h('strong', {}, rel(a.dueDate, today)),
      fmtDate(a.dueDate) || (isGraded ? 'No due date' : null)));
};

const section = ({ key, kind, title, items, today, empty, limit, hideWhenEmpty }) => {
  if (!items.length && hideWhenEmpty) return null;
  const shown = state.showAll[key] ? items : items.slice(0, limit ?? items.length);
  return h('section', { class: `sec ${kind}` },
    h('h2', {}, title, h('span', { class: 'count' }, String(items.length))),
    items.length
      ? h('ul', { class: 'list' }, shown.map((a) => item(a, today, kind)))
      : h('div', { class: 'empty' }, empty),
    limit && items.length > limit
      ? h('button', { class: 'btn more', onclick: () => { state.showAll[key] = !state.showAll[key]; render(); } },
          state.showAll[key] ? 'Show fewer' : `Show all ${items.length}`)
      : null);
};

const childView = (c, today) => h('div', {},
  h('div', { class: 'chips' }, c.courses.map((co) =>
    h('div', { class: 'chip' }, h('div', { class: 'nm' }, h('b', { title: co.name }, co.name), h('span', {}, co.teacher)), gradeChip(co.currentGrade)))),
  section({ key: 'nt', kind: 'bad', title: 'Not turned in', items: c.buckets.notTurnedIn, today, empty: 'Nothing marked missing.' }),
  section({ key: 'wk', kind: 'soon', title: 'Due within a week', items: c.buckets.dueThisWeek, today, empty: 'Nothing due in the next 7 days.' }),
  section({ key: 'aw', kind: 'warn', title: 'Awaiting status', items: c.buckets.awaitingStatus, today, empty: 'Nothing waiting on a grade.' }),
  section({ key: 'gr', kind: 'good', title: 'Graded', items: c.buckets.graded, today, empty: 'No graded work yet.', limit: 5 }),
  section({ key: 'lt', kind: 'soon', title: 'Later', items: c.buckets.later, today, empty: '', limit: 5, hideWhenEmpty: true }));

const header = (d) => {
  const busy = d?.refreshing;
  return h('div', { class: 'top' },
    h('h1', {}, 'Schoolwork'),
    h('span', { class: 'updated' }, d ? `Updated ${ago(d.scrapedAt)}` : ''),
    h('button', { class: 'btn primary', disabled: busy, onclick: reload, 'aria-label': 'Reload from Frontline' },
      busy ? h('span', { class: 'spin' }) : null, busy ? 'Refreshing…' : 'Reload'),
    h('button', { class: 'linkbtn', onclick: logout }, 'Sign out'));
};

const render = () => {
  const d = state.data;
  if (!d) return;
  if (!d.children.some((c) => c.name === state.child)) state.child = d.children[0]?.name ?? null;
  const cur = d.children.find((c) => c.name === state.child);
  const waiting = d.refreshing && !d.scrapedAt;
  app.replaceChildren(...[
    header(d),
    d.error ? h('div', { class: 'banner err', role: 'alert' }, `Last refresh from Frontline failed (${d.error}). Showing the previous data.`) : null,
    state.notice ? h('div', { class: `banner ${state.notice.kind}`, role: state.notice.kind === 'err' ? 'alert' : 'status' }, state.notice.text) : null,
    waiting ? h('div', { class: 'banner info' }, 'Loading from Frontline for the first time. This takes about 10 seconds.') : null,
    d.children.length > 1
      ? h('div', { class: 'tabs', role: 'tablist' }, d.children.map((c) => {
          const attention = c.buckets.notTurnedIn.length + c.buckets.awaitingStatus.length;
          return h('button', { class: 'tab', role: 'tab', 'aria-selected': String(c.name === state.child),
            onclick: () => { state.child = c.name; try { localStorage.setItem('child', c.name); } catch {} render(); } },
            c.name, h('small', {}, attention ? `${attention} need attention` : 'All clear'));
        }))
      : null,
    cur ? childView(cur, d.today) : (waiting ? null : h('div', { class: 'empty' }, 'No students to show.')),
  ].filter(Boolean));
};

/* ---------- data flow ---------- */
const load = async () => {
  try {
    const prev = state.data?.scrapedAt;
    state.data = await api(`/api/dashboard${tzQuery()}`);
    if (state.data.refreshing || state.data.scrapedAt !== prev) state.notice = null;
    render();
    schedulePoll();
  } catch (e) {
    if (e.code === 401) return showLogin(e.reason === 'reauth_required' ? e.message : '');
    app.replaceChildren(header(null), h('div', { class: 'banner err', role: 'alert' }, `Couldn't load the dashboard: ${e.message}`));
  }
};

const schedulePoll = () => {
  clearTimeout(state.pollTimer);
  if (state.data?.refreshing) state.pollTimer = setTimeout(load, 2500);
};

const reload = async () => {
  state.notice = null;
  try {
    const res = await post(`/api/refresh${tzQuery()}`);
    state.data = res;
    if (!res.refreshing && !res.error) {
      state.notice = { kind: 'info', text: 'Refreshed less than a minute ago. Please wait a moment before reloading again.' };
    }
    render();
    schedulePoll();
  } catch (e) {
    if (e.code === 401) return showLogin(e.reason === 'reauth_required' ? e.message : '');
    state.notice = { kind: 'err', text: `Couldn't start a refresh: ${e.message}` };
    render();
  }
};

const logout = async () => {
  try { localStorage.removeItem('child'); } catch {}
  await post('/auth/logout').catch(() => {});
  showLogin();
};

/* ---------- login ---------- */
const showLogin = async (initialError = '') => {
  clearTimeout(state.pollTimer);
  state.data = null;
  state.notice = null;
  const cfg = await api('/api/config').catch(() => ({}));

  let accountType = 'parent';
  const msg = h('p', { class: 'login-err', role: 'alert' }, initialError);
  const userInput = h('input', {
    id: 'fl-user', name: 'username', type: 'text', required: true,
    autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    placeholder: 'Frontline username',
  });
  const passInput = h('input', {
    id: 'fl-pass', name: 'password', type: 'password', required: true,
    autocomplete: 'current-password', placeholder: 'Password',
  });
  const submitBtn = h('button', { type: 'submit', class: 'btn primary login-submit' }, 'Sign in');

  const parentBtn = h('button', { type: 'button', 'aria-pressed': 'true' }, 'Parent');
  const studentBtn = h('button', { type: 'button', 'aria-pressed': 'false' }, 'Student');
  const setType = (t) => {
    accountType = t;
    parentBtn.setAttribute('aria-pressed', String(t === 'parent'));
    studentBtn.setAttribute('aria-pressed', String(t === 'student'));
  };
  parentBtn.addEventListener('click', () => setType('parent'));
  studentBtn.addEventListener('click', () => setType('student'));

  const setBusy = (busy) => {
    submitBtn.disabled = busy;
    userInput.disabled = busy;
    passInput.disabled = busy;
    parentBtn.disabled = busy;
    studentBtn.disabled = busy;
    submitBtn.replaceChildren(...(busy ? [h('span', { class: 'spin' }), 'Signing in…'] : ['Sign in']));
  };

  const form = h('form', {
    class: 'login-form',
    onsubmit: async (e) => {
      e.preventDefault();
      msg.textContent = '';
      setBusy(true);
      try {
        await post('/auth/login', { user: userInput.value.trim(), pass: passInput.value, accountType });
        await load();
      } catch (err) {
        msg.textContent = err.message || 'Sign-in failed. Please check your username and password.';
        setBusy(false);
        passInput.focus();
        passInput.select();
      }
    },
  },
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Account type' }, parentBtn, studentBtn),
    h('div', { class: 'field' }, h('label', { for: 'fl-user' }, 'Frontline username'), userInput),
    h('div', { class: 'field' }, h('label', { for: 'fl-pass' }, 'Password'), passInput),
    msg,
    submitBtn);

  const devBtn = cfg.devLogin
    ? h('button', {
        type: 'button',
        class: 'btn dev-btn',
        onclick: async () => {
          msg.textContent = '';
          devBtn.disabled = true;
          try { await post('/auth/dev'); await load(); }
          catch (err) { msg.textContent = err.message || 'Dev sign-in failed.'; devBtn.disabled = false; }
        },
      }, 'Dev sign-in (.envrc)')
    : null;

  const card = h('div', { class: 'login-card' },
    h('h1', {}, 'Schoolwork'),
    h('p', { class: 'login-sub' }, 'Sign in with your Austin ISD Frontline account to see grades and assignments.'),
    form,
    devBtn,
    h('p', { class: 'privacy-note' }, 'Your credentials stay only in an encrypted cookie on this device — never in a database. Sign out anytime to clear cached data.'));

  app.replaceChildren(h('div', { class: 'login' }, card));
  userInput.focus();
};

try { state.child = localStorage.getItem('child'); } catch {}
app.replaceChildren(h('div', { class: 'loading' }, 'Loading…'));
load();
// Keep "Updated X ago" live: retext the label in place every 15 s without rebuilding the page.
const tickUpdated = () => {
  const el = document.querySelector('.updated');
  if (el && state.data) el.textContent = `Updated ${ago(state.data.scrapedAt)}`;
};
setInterval(() => { if (!document.hidden) tickUpdated(); }, 15000);
// Pick up scrapes that finished in the background (the server refreshes stale data on each fetch).
// A background fetch must not surface an error or the login screen mid-view unless re-auth is required.
const quietRefetch = async () => {
  if (!state.data || document.hidden || state.data.refreshing) return;
  try { state.data = await api(`/api/dashboard${tzQuery()}`); render(); schedulePoll(); }
  catch (e) { if (e.code === 401) showLogin(e.reason === 'reauth_required' ? e.message : ''); }
};
setInterval(quietRefetch, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { tickUpdated(); quietRefetch(); } });
