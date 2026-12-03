// The Forge app. Clients log the workout the Forgemaster gave them and their weight;
// the Forgemaster (role coach or admin) sees every client and can leave notes.
// Sign-in and data are Supabase (see supabase/app.sql); what each person can see is
// enforced by the database's Row Level Security, not by this page.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const SUPABASE_URL = 'https://oonmhcgaqirsyugorsde.supabase.co';
// The publishable (public) key: safe in a web page, because Row Level Security decides what it can do.
const SUPABASE_KEY = 'sb_publishable_F6cKmLjGdQrCRbbqYae3Bw_GPIPcY2f';
const APP_URL = `${location.origin}/app/`;
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/send-plan`; // emails a client about a new note
const LB_PER_KG = 2.20462;

// After an invite or password-reset email, the link brings a one-time session in the address.
const linkParams = new URLSearchParams(location.hash.slice(1));
let linkType = linkParams.get('type'); // 'invite' or 'recovery'
const linkError = linkParams.get('error_description');
if (linkError) history.replaceState(null, '', location.pathname);

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { flowType: 'implicit', persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = {
  user: null, profile: null, staff: false, screen: 'loading',
  msg: linkError ? `That link didn't work (${linkError}). It may have expired: use "Forgot your password?" for a new one.` : '',
  err: !!linkError,
  // client
  tab: 'workout', plan: null, workouts: [], weighIns: [], draft: null,
  // Forgemaster
  clients: [], client: null, ctab: 'workouts', cWorkouts: [], cWeighIns: [], editing: null,
};
let unit = 'lb';
let loadedFor = null;

// ---------- Small helpers ----------
const half = (n) => Math.round(n * 2) / 2;
const toUnit = (lb) => half(unit === 'kg' ? lb / LB_PER_KG : lb);
const fromUnit = (v) => (unit === 'kg' ? v * LB_PER_KG : v);
const fmtW = (lb) => `${toUnit(lb)} ${unit}`;
const fmtDate = (d) => d.toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' });
const shortDate = (d) => d.toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
const todayISO = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local
const displayName = (p) => p.name || p.email;
const initials = (p) => (p.name || p.email).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const daysAgo = (d) => {
  const n = Math.round((new Date(new Date().toDateString()) - new Date(d.toDateString())) / 864e5);
  return n === 0 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago`;
};

const asWorkout = (r) => ({ ...r, date: new Date(r.done_at) });
const asWeighIn = (r) => ({ ...r, lb: Number(r.lb), date: new Date(`${r.measured_on}T12:00:00`) });

function say(msg, isError = false) { S.msg = msg; S.err = isError; }
function friendly(error) {
  const m = error?.message || String(error);
  if (/invalid login credentials/i.test(m)) return 'That email and password don\'t match. Try again, or use "Forgot your password?".';
  if (/rate limit|too many/i.test(m)) return 'Too many tries for now. Please wait a few minutes and try again.';
  if (/failed to fetch|network/i.test(m)) return 'Can\'t reach the Forge right now. Check your connection and try again.';
  return m;
}

// ---------- Sign-in ----------
sb.auth.onAuthStateChange((event, session) => {
  if (event === 'PASSWORD_RECOVERY') linkType = 'recovery';
  // Supabase asks not to call it again from inside this callback, so wait a tick.
  setTimeout(() => onSession(session), 0);
});

async function onSession(session) {
  if (!session) {
    S.user = null; S.profile = null; loadedFor = null;
    S.screen = 'signin'; render(); return;
  }
  S.user = session.user;
  if (linkType === 'invite' || linkType === 'recovery') {
    if (S.screen !== 'setpw') { await loadProfile(); S.screen = 'setpw'; render(); }
    return;
  }
  if (loadedFor === session.user.id) return; // a token refresh, nothing to reload
  loadedFor = session.user.id;
  await loadEverything();
}

async function loadProfile() {
  const { data, error } = await sb.from('profiles').select('*').eq('id', S.user.id).maybeSingle();
  if (error) throw error;
  S.profile = data;
  if (data) unit = data.unit;
  S.staff = !!data && (data.role === 'coach' || data.role === 'admin');
}

async function loadEverything() {
  S.screen = 'loading'; render();
  try {
    await loadProfile();
    if (!S.profile) { S.screen = 'noprofile'; render(); return; }
    if (S.staff) {
      await loadClients();
      S.screen = 'coach';
    } else {
      await loadMine();
      S.screen = 'client';
    }
  } catch (e) {
    say(friendly(e), true); S.screen = 'failed';
  }
  render();
}

// ---------- Data: a client's own ----------
async function loadMine() {
  const planId = S.profile.plan_id || 'full-body-a';
  const [plan, workouts, weighIns] = await Promise.all([
    sb.from('plans').select('*').eq('id', planId).single(),
    sb.from('workouts').select('*').eq('user_id', S.user.id).order('done_at', { ascending: false }).limit(30),
    sb.from('weigh_ins').select('*').eq('user_id', S.user.id).order('measured_on').limit(1000),
  ]);
  for (const r of [plan, workouts, weighIns]) if (r.error) throw r.error;
  S.plan = plan.data;
  S.workouts = workouts.data.map(asWorkout);
  S.weighIns = weighIns.data.map(asWeighIn);
  S.draft = readDraft();
}

// The workout in progress is kept on the phone, so closing the app mid-workout loses nothing.
const draftKey = () => `forge-draft-${S.user.id}-${S.plan.id}`;
function newDraft() {
  const sets = {};
  for (const ex of S.plan.exercises) sets[ex.id] = Array.from({ length: ex.sets }, () => ({ w: '', r: '', done: false }));
  return { unit, sets };
}
function readDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(draftKey()));
    if (d && S.plan.exercises.every((ex) => d.sets[ex.id]?.length === ex.sets)) {
      if (d.unit !== unit) convertDraft(d, unit);
      return d;
    }
  } catch { /* start fresh */ }
  return newDraft();
}
const saveDraft = () => localStorage.setItem(draftKey(), JSON.stringify(S.draft));
function convertDraft(d, to) {
  for (const s of Object.values(d.sets).flat()) {
    if (s.w !== '' && !isNaN(+s.w)) s.w = String(half(to === 'kg' ? +s.w / LB_PER_KG : +s.w * LB_PER_KG));
  }
  d.unit = to;
}

// ---------- Data: the Forgemaster's ----------
async function loadClients() {
  const [people, workouts, weighIns] = await Promise.all([
    sb.from('profiles').select('id, email, name, created_at').eq('role', 'client').order('name'),
    sb.from('workouts').select('user_id, done_at, seen').order('done_at', { ascending: false }).limit(5000),
    sb.from('weigh_ins').select('user_id, measured_on, lb, seen').order('measured_on').limit(20000),
  ]);
  for (const r of [people, workouts, weighIns]) if (r.error) throw r.error;
  S.clients = people.data.map((p) => ({
    ...p,
    workouts: workouts.data.filter((w) => w.user_id === p.id).map(asWorkout),
    weighIns: weighIns.data.filter((w) => w.user_id === p.id).map(asWeighIn),
  }));
}

async function openClient(id) {
  S.client = S.clients.find((c) => c.id === id); S.ctab = 'workouts'; S.editing = null; say('');
  S.screen = 'loading'; render();
  try {
    const [workouts, weighIns, plan] = await Promise.all([
      sb.from('workouts').select('*').eq('user_id', id).order('done_at', { ascending: false }).limit(50),
      sb.from('weigh_ins').select('*').eq('user_id', id).order('measured_on').limit(1000),
      sb.from('profiles').select('plan_id').eq('id', id).single()
        .then((r) => sb.from('plans').select('*').eq('id', r.data?.plan_id || 'full-body-a').single()),
    ]);
    for (const r of [workouts, weighIns, plan]) if (r.error) throw r.error;
    S.cWorkouts = workouts.data.map(asWorkout);
    S.cWeighIns = weighIns.data.map(asWeighIn);
    S.cPlan = plan.data;
    S.screen = 'coach';
    render(); window.scrollTo({ top: 0 });
    // Now that Adam has seen them, they're no longer new (the dots stay until he goes back).
    if (S.cWorkouts.some((w) => !w.seen) || S.cWeighIns.some((w) => !w.seen)) {
      const { error } = await sb.rpc('mark_seen', { client: id });
      if (!error) S.client.workouts.concat(S.client.weighIns).forEach((x) => { x.seen = true; });
    }
  } catch (e) {
    say(friendly(e), true); S.screen = 'coach'; S.client = null; render();
  }
}

// Asks the send-plan function to email the client about a new note. Returns what to tell Adam.
async function emailNote(kind, entry) {
  const first = (S.client?.name || '').split(' ')[0] || 'Your client';
  try {
    const { data } = await sb.auth.getSession();
    const res = await fetch(FUNCTION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token}` },
      body: JSON.stringify({ action: 'note', kind, entry }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.ok) throw new Error(out.error || res.status);
    return out.emailed ? `Note sent. ${first} gets an email about it.` : `Note sent. ${first} already got an email in the last half hour, so they'll see this one in the app.`;
  } catch (e) {
    console.error('Note email failed', e);
    return `Note saved. ${first} will see it in the app (the email didn't go out).`;
  }
}

// ---------- Pieces of screens ----------
function setText(ex, s) {
  if (ex.kind === 'time') return `${s.reps}s`;
  if (ex.kind === 'body') return `${s.reps}`;
  return `${toUnit(s.lb)}×${s.reps}`;
}
const setsLine = (ex) => ex.sets.map((s) => setText(ex, s)).join(' · ');

function workoutRows(w) {
  return `<div class="hist-rows">${(w.exercises || []).map((ex) =>
    `<div><b>${esc(ex.name)}</b><span>${setsLine(ex)}</span></div>`).join('')}</div>`;
}

// Adam's note on a workout or weigh-in: read-only for the client, writable for the Forgemaster.
function noteBlock(entry, kind) {
  const key = `${kind}:${entry.id}`;
  if (S.staff && S.editing === key) {
    return `<div class="comment"><textarea data-text="${key}" maxlength="2000" placeholder="Leave a note for ${esc((S.client?.name || '').split(' ')[0] || 'them')}…">${esc(entry.coach_note)}</textarea>
      <div><button class="link-btn quiet" type="button" data-cancel>Cancel</button><button class="copy" type="button" data-save="${key}">Send note</button></div></div>`;
  }
  const note = entry.coach_note ? `<div class="note"><strong>Note from Adam</strong>${esc(entry.coach_note)}</div>` : '';
  if (!S.staff) return note;
  return note + `<button class="link-btn" type="button" data-edit="${key}">${entry.coach_note ? 'Edit note' : '+ Add a note'}</button>`;
}

function chart(list) {
  if (list.length < 2) return '<p class="sub center" style="margin:.6rem 0">The chart starts after two weigh-ins.</p>';
  const W = 400, H = 180, L = 34, R = 10, T = 12, B = 22;
  const vals = list.map((e) => toUnit(e.lb));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max(1, (hi - lo) * 0.15); lo -= pad; hi += pad;
  const t0 = list[0].date.getTime(), t1 = list[list.length - 1].date.getTime();
  const x = (d) => L + ((d.getTime() - t0) / (t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const pts = list.map((e, i) => `${x(e.date).toFixed(1)},${y(vals[i]).toFixed(1)}`);
  const grid = [0, 0.5, 1].map((f) => {
    const v = lo + f * (hi - lo), yy = y(v).toFixed(1);
    return `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="#3a2a1f" stroke-dasharray="3 4"/><text x="${L - 6}" y="${+yy + 3}" text-anchor="end">${Math.round(v)}</text>`;
  }).join('');
  const dots = list.length > 60 ? '' : list.map((e, i) => `<circle cx="${x(e.date).toFixed(1)}" cy="${y(vals[i]).toFixed(1)}" r="${e.coach_note ? 4.5 : 3}" fill="${e.coach_note ? '#ffb347' : '#ff7a1a'}" stroke="#16100c" stroke-width="1.5"/>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Weight over time">
    <defs><linearGradient id="fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ff7a1a" stop-opacity=".35"/><stop offset="1" stop-color="#ff7a1a" stop-opacity="0"/></linearGradient></defs>
    ${grid}
    <polygon points="${L},${H - B} ${pts.join(' ')} ${W - R},${H - B}" fill="url(#fill)"/>
    <polyline points="${pts.join(' ')}" fill="none" stroke="#ff7a1a" stroke-width="2.5" stroke-linejoin="round"/>
    ${dots}
    <text x="${L}" y="${H - 6}">${shortDate(list[0].date)}</text>
    <text x="${W - R}" y="${H - 6}" text-anchor="end">${shortDate(list[list.length - 1].date)}</text>
  </svg>`;
}

function weightStats(list) {
  if (!list.length) return '';
  const first = toUnit(list[0].lb), now = toUnit(list[list.length - 1].lb), diff = half(now - first);
  return `<div class="stats">
    <div class="stat"><small>Start</small><b>${first}</b></div>
    <div class="stat"><small>Now</small><b>${now}</b></div>
    <div class="stat"><small>Change</small><b class="${diff < 0 ? 'down' : ''}">${diff > 0 ? '+' : ''}${diff}</b></div>
  </div>`;
}

function weightEntries(list, limit = 12) {
  if (!list.length) return '<p class="sub">No weigh-ins yet.</p>';
  return list.slice().reverse().slice(0, limit).map((e) => `<div class="card compact">
    <div class="entry"><b>${S.staff && !e.seen ? '<i class="unseen"></i>' : ''}${fmtW(e.lb)}</b><span>${fmtDate(e.date)}</span></div>${noteBlock(e, 'weigh_in')}</div>`).join('');
}

const toast = () => (S.msg ? `<p class="toast${S.err ? ' error' : ''}">${esc(S.msg)}</p>` : '');

// ---------- Screens ----------
function signinScreen() {
  return `<h2 class="screen-title">Sign in</h2>
    <p class="sub">Your workouts and progress, and notes from the Forgemaster.</p>
    ${toast()}
    <form class="form" id="signin-form">
      <label>Email<input type="email" name="email" autocomplete="username" required></label>
      <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
      <button class="btn btn-fire wide" type="submit">Sign in</button>
    </form>
    <button class="link-btn" type="button" id="forgot">Forgot your password?</button>
    <p class="sub" style="margin-top:1.4rem">New to the Forge? Your account comes from the Forgemaster once you've started: watch for an email from Fitness Forge.</p>`;
}

function setPasswordScreen() {
  const invite = linkType === 'invite';
  return `<h2 class="screen-title">${invite ? 'Welcome to the Forge' : 'Choose a new password'}</h2>
    <p class="sub">${invite ? 'Choose a password for your account.' : 'Signed in as'} ${invite ? '' : esc(S.user.email)}</p>
    ${toast()}
    <form class="form" id="setpw-form">
      ${invite || !S.profile?.name ? `<label>Your name<input name="name" autocomplete="name" required maxlength="80" value="${esc(S.profile?.name)}"></label>` : ''}
      <input type="email" name="email" autocomplete="username" value="${esc(S.user.email)}" hidden>
      <label>Password (at least 8 characters)<input type="password" name="password" autocomplete="new-password" minlength="8" required></label>
      <button class="btn btn-fire wide" type="submit">Save and continue</button>
    </form>`;
}

function clientWorkoutScreen() {
  const plan = S.plan;
  const last = S.workouts[0];
  const lastFor = (id) => last?.exercises.find((e) => e.id === id)?.sets;
  const total = plan.exercises.reduce((n, ex) => n + ex.sets, 0);
  const done = Object.values(S.draft.sets).flat().filter((s) => s.done).length;
  const cards = plan.exercises.map((ex) => {
    const prev = lastFor(ex.id);
    const rows = S.draft.sets[ex.id].map((s, i) => {
      const p = prev?.[i];
      const wPh = p && ex.kind === 'weight' && p.lb != null ? toUnit(p.lb) : '';
      const rPh = p ? p.reps : ex.reps;
      const weightCell = ex.kind === 'weight'
        ? `<label><input inputmode="decimal" data-ex="${ex.id}" data-i="${i}" data-f="w" value="${esc(s.w)}" placeholder="${wPh}" aria-label="${esc(ex.name)}, weight, set ${i + 1}"><i>${unit}</i></label>`
        : `<span class="bw">${ex.kind === 'time' ? 'Hold' : 'Bodyweight'}</span>`;
      return `<div class="set${s.done ? ' done' : ''}"><span>Set ${i + 1}</span>${weightCell}
        <label><input inputmode="numeric" data-ex="${ex.id}" data-i="${i}" data-f="r" value="${esc(s.r)}" placeholder="${rPh}" aria-label="${esc(ex.name)}, ${ex.kind === 'time' ? 'seconds' : 'reps'}, set ${i + 1}"><i>${ex.kind === 'time' ? 'sec' : 'reps'}</i></label>
        <button class="tick${s.done ? ' on' : ''}" type="button" data-tick="${ex.id}" data-i="${i}" aria-pressed="${s.done}" aria-label="${esc(ex.name)}, set ${i + 1} done">✓</button></div>`;
    }).join('');
    const exLast = prev ? `Last time: ${setsLine({ ...ex, sets: prev })}` : 'First time: pick a weight that feels challenging.';
    return `<div class="card"><div class="ex-head"><h3>${esc(ex.name)}</h3><span class="target">${ex.sets} × ${ex.reps}${ex.kind === 'time' ? ' sec' : ''}</span></div>
      ${ex.note ? `<p class="ex-note">${esc(ex.note)}</p>` : ''}
      <p class="last">${ex.kind === 'weight' || prev ? exLast : ''}</p>${rows}</div>`;
  }).join('');

  const history = S.workouts.length ? S.workouts.slice(0, 10).map((w) => `<div class="card">
      <div class="hist-date">${fmtDate(w.date)}<span>${esc(w.plan_name)}</span></div>${workoutRows(w)}${noteBlock(w, 'workout')}
      <button class="link-btn quiet" type="button" data-delete="${w.id}">Delete</button></div>`).join('')
    : '<p class="sub">Your finished workouts will show here.</p>';

  return `<h2 class="screen-title">${esc(plan.name)}</h2>
    <p class="sub">From Adam · ${plan.exercises.length} exercises. Grey numbers are what you did last time: tick ✓ to keep them, or type new ones.</p>
    <div class="progress"><div style="width:${(done / total) * 100}%"></div></div>
    ${cards}
    <button class="btn btn-fire wide" type="button" id="finish" ${done ? '' : 'disabled'}>Finish workout (${done}/${total} sets)</button>
    ${done ? '<p class="center"><button class="link-btn quiet" type="button" id="clear">Start over</button></p>' : ''}
    ${toast()}
    <p class="section-label">Past workouts</p>${history}`;
}

function clientWeightScreen() {
  const today = S.weighIns.find((e) => e.measured_on === todayISO());
  return `<h2 class="screen-title">Weight</h2>
    <p class="sub">Weigh in at the same time of day, a few times a week.</p>
    <form class="field" id="weight-form"><label><input id="wt" inputmode="decimal" placeholder="Today's weight" value="${today ? toUnit(today.lb) : ''}" aria-label="Today's weight in ${unit}"><i>${unit}</i></label>
      <button class="copy" type="submit">${today ? 'Update' : 'Save'}</button></form>
    ${toast()}
    ${weightStats(S.weighIns)}
    <div class="card">${chart(S.weighIns)}</div>
    <p class="section-label">Weigh-ins</p>${weightEntries(S.weighIns)}`;
}

function clientSummary(c) {
  const lastW = c.workouts[0];
  const parts = [lastW ? `Last workout ${daysAgo(lastW.date)}` : 'No workouts yet'];
  if (c.weighIns.length > 1) {
    const change = half(toUnit(c.weighIns[c.weighIns.length - 1].lb) - toUnit(c.weighIns[0].lb));
    parts.push(`${change > 0 ? '+' : ''}${change} ${unit}`);
  }
  return parts.join(' · ');
}
const newCount = (c) => c.workouts.filter((w) => !w.seen).length + c.weighIns.filter((w) => !w.seen).length;

function coachListScreen() {
  const list = S.clients.length ? S.clients.map((c) => {
    const n = newCount(c);
    return `<button class="card client" type="button" data-client="${c.id}">
      <span class="avatar">${esc(initials(c))}</span>
      <span class="client-main"><b>${esc(displayName(c))}</b><span>${clientSummary(c)}</span></span>
      ${n ? `<span class="badge">${n} new</span>` : ''}</button>`;
  }).join('') : '<p class="sub">No clients yet. Once a client accepts their invitation, they show up here.</p>';
  return `<h2 class="screen-title">Your clients</h2>
    <p class="sub">${S.clients.length} client${S.clients.length === 1 ? '' : 's'} · new entries are marked.</p>
    ${toast()}${list}`;
}

function coachClientScreen() {
  const c = S.client;
  const tab = (id, label) => `<button type="button" data-ctab="${id}" class="${S.ctab === id ? 'on' : ''}">${label}</button>`;
  let body;
  if (S.ctab === 'workouts') {
    body = S.cWorkouts.length ? S.cWorkouts.map((w) => `<div class="card">
      <div class="hist-date"><span style="color:var(--text);font-weight:600">${w.seen ? '' : '<i class="unseen"></i>'}${fmtDate(w.date)}</span><span>${esc(w.plan_name)}</span></div>
      ${workoutRows(w)}${noteBlock(w, 'workout')}</div>`).join('') : '<p class="sub">No workouts logged yet.</p>';
  } else if (S.ctab === 'weight') {
    body = `${weightStats(S.cWeighIns)}<div class="card">${chart(S.cWeighIns)}</div><p class="section-label">Weigh-ins</p>${weightEntries(S.cWeighIns, 30)}`;
  } else {
    const p = S.cPlan;
    body = `<div class="card"><h3>${esc(p.name)}</h3><ol class="plan-list">${p.exercises.map((ex) =>
      `<li>${esc(ex.name)}: ${ex.sets} × ${ex.reps}${ex.kind === 'time' ? ' sec' : ''}</li>`).join('')}</ol></div>
      <p class="sub">Every client has this workout for now. Choosing a plan for each client comes next.</p>`;
  }
  return `<button class="back" type="button" id="back">‹ All clients</button>
    <h2 class="screen-title">${esc(displayName(c))}</h2>
    <p class="sub">${esc(c.email)}<br>${clientSummary(c)}</p>
    ${toast()}
    <div class="seg subtabs">${tab('workouts', 'Workouts')}${tab('weight', 'Weight')}${tab('plan', 'Plan')}</div>${body}`;
}

// ---------- Render ----------
const ICONS = {
  workout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 7v10M18 7v10M3 10v4M21 10v4M6 12h12"/></svg>',
  weight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5-5 4 3 8-8"/><path d="M15 7h5v5"/></svg>',
  clients: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c1.8.8 3 2.6 3.5 5.2"/></svg>',
};

function render() {
  const signedIn = ['client', 'coach'].includes(S.screen);
  $('#signed').hidden = !signedIn;
  $('#units').hidden = !signedIn;
  $('#tabbar').hidden = !signedIn;
  document.querySelectorAll('#units button').forEach((b) => b.classList.toggle('on', b.dataset.u === unit));
  if (signedIn) $('#signed-as').textContent = `Signed in as ${S.profile.name || S.user.email}${S.staff ? ' (Forgemaster)' : ''}`;

  let html;
  switch (S.screen) {
    case 'loading': html = '<p class="sub">Loading…</p>'; break;
    case 'signin': html = signinScreen(); break;
    case 'setpw': html = setPasswordScreen(); break;
    case 'noprofile': html = `<h2 class="screen-title">Almost there</h2><p class="sub">Your account isn't set up yet. Please contact the Forge.</p><button class="link-btn" type="button" data-signout>Sign out</button>`; break;
    case 'failed': html = `<h2 class="screen-title">Something went wrong</h2>${toast()}<button class="btn btn-fire wide" type="button" id="retry">Try again</button><p class="center"><button class="link-btn quiet" type="button" data-signout>Sign out</button></p>`; break;
    case 'client': html = S.tab === 'workout' ? clientWorkoutScreen() : clientWeightScreen(); break;
    case 'coach': html = S.client ? coachClientScreen() : coachListScreen(); break;
  }
  $('#screen').innerHTML = html;

  if (S.screen === 'client') {
    $('#tabbar').innerHTML = ['workout', 'weight'].map((t) =>
      `<button type="button" data-tab="${t}" class="${S.tab === t ? 'on' : ''}">${ICONS[t]}${t === 'workout' ? 'Workout' : 'Weight'}</button>`).join('');
  } else if (S.screen === 'coach') {
    $('#tabbar').innerHTML = `<button type="button" data-tab="clients" class="on">${ICONS.clients}Clients</button>`;
  }
}

// ---------- Actions ----------
async function busy(button, fn) {
  if (button) button.disabled = true;
  try { await fn(); } catch (e) { say(friendly(e), true); render(); } finally { if (button?.isConnected) button.disabled = false; }
}

$('#screen').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const button = form.querySelector('[type=submit]');
  const data = Object.fromEntries(new FormData(form));

  if (form.id === 'signin-form') {
    busy(button, async () => {
      say('');
      const { error } = await sb.auth.signInWithPassword({ email: data.email.trim(), password: data.password });
      if (error) throw error;
    });
  } else if (form.id === 'setpw-form') {
    busy(button, async () => {
      const { error } = await sb.auth.updateUser({ password: data.password });
      if (error) throw error;
      if (data.name?.trim()) {
        const r = await sb.from('profiles').update({ name: data.name.trim() }).eq('id', S.user.id);
        if (r.error) throw r.error;
      }
      linkType = null; loadedFor = null;
      history.replaceState(null, '', location.pathname);
      say('Password saved. You\'re in.');
      await onSession((await sb.auth.getSession()).data.session);
    });
  } else if (form.id === 'weight-form') {
    const v = parseFloat($('#wt').value.replace(',', '.'));
    if (!(v > 0 && v < (unit === 'kg' ? 450 : 1000))) { say('Enter your weight as a number.', true); render(); $('#wt').focus(); return; }
    busy(button, async () => {
      const lb = Math.round(fromUnit(v) * 10) / 10;
      const today = S.weighIns.find((x) => x.measured_on === todayISO());
      const q = today
        ? sb.from('weigh_ins').update({ lb }).eq('id', today.id).select().single()
        : sb.from('weigh_ins').insert({ measured_on: todayISO(), lb }).select().single();
      const { data: row, error } = await q;
      if (error) throw error;
      S.weighIns = S.weighIns.filter((x) => x.id !== row.id).concat(asWeighIn(row)).sort((a, b) => a.date - b.date);
      say(today ? 'Updated. Adam can see it.' : 'Saved. Adam can see it.');
      render();
    });
  }
});

$('#screen').addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.ex) { S.draft.sets[t.dataset.ex][+t.dataset.i][t.dataset.f] = t.value; saveDraft(); }
});

$('#screen').addEventListener('click', (e) => {
  const t = e.target.closest('button'); if (!t) return;

  if (t.id === 'forgot') {
    const email = $('#signin-form [name=email]').value.trim();
    if (!email) { say('Type your email above first, then tap "Forgot your password?" again.', true); render(); $('#signin-form [name=email]').focus(); return; }
    busy(t, async () => {
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: APP_URL });
      if (error) throw error;
      say(`If ${email} has an account, an email with a link to choose a new password is on its way.`);
      render(); $('#signin-form [name=email]').value = email;
    });
  } else if (t.dataset.tick) {
    const ex = S.plan.exercises.find((x) => x.id === t.dataset.tick);
    const i = +t.dataset.i;
    const s = S.draft.sets[ex.id][i];
    s.done = !s.done;
    // Ticking an empty set keeps last time's numbers.
    if (s.done) {
      const p = S.workouts[0]?.exercises.find((x) => x.id === ex.id)?.sets[i];
      if (s.w === '' && ex.kind === 'weight' && p?.lb != null) s.w = String(toUnit(p.lb));
      if (s.r === '') s.r = String(p ? p.reps : ex.reps);
    }
    saveDraft(); say(''); render();
  } else if (t.id === 'clear') {
    if (!confirm('Clear the sets you\'ve ticked so far?')) return;
    S.draft = newDraft(); saveDraft(); render();
  } else if (t.id === 'finish') {
    const exercises = [];
    for (const ex of S.plan.exercises) {
      const sets = S.draft.sets[ex.id].filter((s) => s.done).map((s) => ({
        lb: ex.kind === 'weight' ? Math.round(fromUnit(parseFloat(String(s.w).replace(',', '.')) || 0) * 10) / 10 : null,
        reps: parseInt(s.r, 10) || 0,
      }));
      if (sets.length) exercises.push({ id: ex.id, name: ex.name, kind: ex.kind, sets });
    }
    busy(t, async () => {
      const { data: row, error } = await sb.from('workouts').insert({ plan_name: S.plan.name, exercises }).select().single();
      if (error) throw error;
      S.workouts.unshift(asWorkout(row));
      S.draft = newDraft(); saveDraft();
      say('Workout saved. Adam can see it. Well forged!');
      render(); document.querySelector('.toast')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  } else if (t.dataset.delete) {
    if (!confirm('Delete this workout? This can\'t be undone.')) return;
    busy(t, async () => {
      const { error } = await sb.from('workouts').delete().eq('id', t.dataset.delete);
      if (error) throw error;
      S.workouts = S.workouts.filter((w) => w.id !== t.dataset.delete);
      say(''); render();
    });
  } else if (t.dataset.client) {
    openClient(t.dataset.client);
  } else if (t.id === 'back') {
    S.client = null; S.editing = null; say(''); render();
  } else if (t.dataset.ctab) {
    S.ctab = t.dataset.ctab; S.editing = null; render();
  } else if (t.dataset.edit) {
    S.editing = t.dataset.edit; render();
    const box = document.querySelector(`[data-text="${t.dataset.edit}"]`);
    box.focus(); box.setSelectionRange(box.value.length, box.value.length);
  } else if (t.dataset.cancel !== undefined) {
    S.editing = null; render();
  } else if (t.dataset.save) {
    const [kind, id] = t.dataset.save.split(':');
    const note = document.querySelector(`[data-text="${t.dataset.save}"]`).value.trim();
    busy(t, async () => {
      const { error } = await sb.rpc('set_note', { kind, entry: id, note });
      if (error) throw error;
      const entry = (kind === 'workout' ? S.cWorkouts : S.cWeighIns).find((x) => x.id === id);
      const isNew = !entry.coach_note && note;
      entry.coach_note = note || null; entry.seen = true;
      S.editing = null;
      // A new note (not an edit) emails the client.
      say(isNew ? await emailNote(kind, id) : ''); render();
      if (isNew) document.querySelector('.toast')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  } else if (t.id === 'retry') {
    loadedFor = null; sb.auth.getSession().then(({ data }) => onSession(data.session));
  } else if (t.dataset.signout !== undefined) {
    sb.auth.signOut();
  }
});

$('#tabbar').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (S.screen === 'client') S.tab = b.dataset.tab; else { S.client = null; S.editing = null; }
  say(''); render(); window.scrollTo({ top: 0 });
});

$('#units').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b || b.dataset.u === unit) return;
  unit = b.dataset.u;
  if (S.draft) { convertDraft(S.draft, unit); saveDraft(); }
  render();
  const { error } = await sb.from('profiles').update({ unit }).eq('id', S.user.id);
  if (error) { say(friendly(error), true); render(); }
});

$('#signout').addEventListener('click', () => { say(''); sb.auth.signOut(); });
