// The phone page. Reads the TV's status and writes rules; the TV applies them within seconds.
// Everything it can touch is guarded by the database rules, not by anything in this file.
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getDatabase, ref, onValue, get, set, update, remove, push,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

const $ = (id) => document.getElementById(id);
const views = ["loading", "signin", "denied", "pair", "main", "editor"];
function show(name) {
  for (const v of views) $("view-" + v).hidden = v !== name;
}

// Package names have dots, which database keys cannot.
const key = (pkg) => pkg.replaceAll(".", ",");
const unkey = (k) => k.replaceAll(",", ".");

let serverOffset = 0;
const serverNow = () => Date.now() + serverOffset;
let state = { tv: null, config: {}, status: {}, requests: {} };
let unsubs = [];

function stopListening() { unsubs.forEach((u) => u()); unsubs = []; }

// ---------- sign-in ----------

$("btn-signin").onclick = async () => {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    // Some phone browsers block pop-ups; a full-page redirect still works.
    if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment")) {
      await signInWithRedirect(auth, provider);
    } else if (e && e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") {
      alert("הכניסה נכשלה. נסו שוב.");
    }
  }
};
for (const id of ["btn-signout", "btn-signout-denied"]) $(id).onclick = () => signOut(auth);

onAuthStateChanged(auth, async (user) => {
  stopListening();
  if (!user) { show("signin"); return; }
  $("me").textContent = user.email || "";
  try {
    // The rules refuse this read for anyone who is not a listed parent.
    await get(ref(db, "home"));
  } catch (e) {
    $("denied-email").textContent = user.email || "";
    show("denied");
    return;
  }
  listen();
});

// ---------- live data ----------

function listen() {
  unsubs.push(onValue(ref(db, ".info/serverTimeOffset"), (s) => { serverOffset = s.val() || 0; }));
  unsubs.push(onValue(ref(db, "home"), (s) => {
    const h = s.val() || {};
    state = { tv: h.tv || null, config: h.config || {}, status: h.status || {}, requests: h.requests || {} };
    render();
  }, () => show("denied")));
  cleanOldRequests();
  // Re-render every 30 s so "last seen", "not responding" and parent-mode minutes stay current.
  const t = setInterval(render, 30_000);
  unsubs.push(() => clearInterval(t));
}

// An open editor keeps its own draft, so new data from the TV (usage arrives every minute)
// must not throw the parent out of it.
let editing = null;
// Re-pairing: after a reinstall the TV has a new identity and shows a new code.
let repairing = false;

function render() {
  $("btn-pair-cancel").hidden = !state.tv;
  if (!state.tv || repairing) { show("pair"); return; }
  show(editing ? "editor" : "main");
  renderStatus();
  renderLock();
  renderTimeLeft();
  renderRequests();
  renderPending();
  renderParent();
  renderSystemSettings();
  renderApps();
  renderDevice();
  renderGroups();
  renderFinish();
}

function ago(ms) {
  const m = Math.round((serverNow() - ms) / 60000);
  if (m < 1) return "לפני פחות מדקה";
  if (m < 60) return `לפני ${m} דקות`;
  const h = Math.round(m / 60);
  if (h < 48) return `לפני ${h} שעות`;
  return `לפני ${Math.round(h / 24)} ימים`;
}

// The TV writes lastSeen every minute. Firebase's own "offline" flag can lag by many minutes
// when the connection dies abruptly, so silence for 2.5 minutes counts as not responding.
const SILENT_MS = 150_000;

function renderStatus() {
  const st = state.status;
  const el = $("st-online");
  const silent = !st.lastSeen || serverNow() - st.lastSeen > SILENT_MS;
  if (st.online && silent) {
    el.className = "warn";
    el.textContent = "הטלוויזיה לא מגיבה כרגע. ייתכן שהיא כבויה או בלי אינטרנט. השינויים יחולו כשהיא תחזור." +
      (st.lastSeen ? ` (נראתה ${ago(st.lastSeen)})` : "");
  } else if (st.online) {
    el.className = "good";
    el.textContent = st.screenOn === false ? "הטלוויזיה מחוברת, המסך כבוי" : "הטלוויזיה מחוברת";
  } else {
    el.className = "warn";
    el.textContent = "הטלוויזיה לא מחוברת כרגע. השינויים יחולו כשהיא תתחבר." +
      (st.lastSeen ? ` (נראתה ${ago(st.lastSeen)})` : "");
  }
  const p = $("st-protection");
  if (st.protection === false) {
    p.className = "bad";
    p.textContent = "ההגנה בטלוויזיה כבויה! ייתכן שמישהו כיבה אותה.";
  } else if (st.admin === false) {
    p.className = "bad";
    p.textContent = "ההגנה מפני מחיקת האפליקציה כבויה.";
  } else {
    p.className = "muted";
    p.textContent = st.protection ? "ההגנה פועלת" : "";
  }
}

// The TV's own Settings can uninstall or stop the app, so they open only for a while.
const SETTINGS_OPEN_MS = 15 * 60_000;

function renderLock() {
  const locked = !!state.config.deviceBlocked;
  $("lock-state").textContent = locked ? "הטלוויזיה נעולה" : "הטלוויזיה פתוחה";
  const b = $("btn-lock");
  b.textContent = locked ? "ביטול נעילה" : "נעילה עכשיו";
  b.className = locked ? "primary huge" : "danger huge";
}
$("btn-lock").onclick = () => set(ref(db, "home/config/deviceBlocked"), !state.config.deviceBlocked);

// ---------- requests from the TV ----------

const requestText = {
  unlock: "מבקשים לבטל את נעילת הטלוויזיה",
  unblock: "מבקשים לבטל חסימה של אפליקציה",
  approve: "מבקשים לאשר אפליקציה חדשה",
  settings: "מבקשים לפתוח את ההגדרות של זמן מסך",
  system: "מבקשים לפתוח את ההגדרות של הטלוויזיה",
};

function renderRequests() {
  const box = $("requests");
  box.replaceChildren();
  const pending = Object.entries(state.requests)
    .filter(([, r]) => r && r.status === "pending")
    .sort(([, a], [, b]) => (a.at || 0) - (b.at || 0));
  for (const [id, r] of pending) {
    const card = document.createElement("div");
    card.className = "card request";
    const h = document.createElement("h2");
    h.textContent = requestText[r.type] || "בקשה מהטלוויזיה";
    card.append(h);
    if (r.label) {
      const n = document.createElement("p");
      n.className = "ltr name";
      n.textContent = r.label;
      card.append(n);
    }
    if (r.at) {
      const t = document.createElement("p");
      t.className = "muted small";
      t.textContent = ago(r.at);
      card.append(t);
    }
    const row = document.createElement("div");
    row.className = "row wrap";
    row.append(
      button("אישור", "primary", () => resolve(id, r, "approve")),
      ...(r.type === "settings" || r.type === "system" ? [] : [button("מצב הורה", "", () => resolve(id, r, "parent"))]),
      button("דחייה", "", () => resolve(id, r, "refuse")),
    );
    card.append(row);
    box.append(card);
  }
}

function button(text, cls, onclick) {
  const b = document.createElement("button");
  b.textContent = text;
  if (cls) b.className = cls;
  b.onclick = onclick;
  return b;
}

async function resolve(id, r, how) {
  const changes = {};
  if (how === "approve") {
    if (r.type === "unlock") changes["config/deviceBlocked"] = false;
    if (r.type === "system") changes["config/settingsOpenUntilServer"] = serverNow() + SETTINGS_OPEN_MS;
    if (r.type === "unblock" && r.pkg) {
      changes[`config/blockedApps/${key(r.pkg)}`] = null;
      // The block may come from the app's group instead.
      const gid = state.config.apps?.[key(r.pkg)]?.group;
      if (gid && state.config.groups?.[gid]?.blocked) changes[`config/groups/${gid}/blocked`] = false;
    }
    if (r.type === "approve" && r.pkg) {
      const fit = state.status.apps?.[key(r.pkg)]?.fit;
      if (fit != null) changes[`config/approved/${key(r.pkg)}`] = fit;
    }
  }
  if (how === "parent") changes["config/parentMode"] = { on: true, untilServer: null };
  changes[`requests/${id}/status`] = how === "refuse" ? "refused" : "approved";
  changes[`requests/${id}/by`] = auth.currentUser?.email || "";
  await update(ref(db, "home"), changes);
}

async function cleanOldRequests() {
  const s = await get(ref(db, "home/requests"));
  const all = s.val() || {};
  const dayAgo = serverNow() - 24 * 3600_000;
  const gone = {};
  for (const [id, r] of Object.entries(all)) {
    if (!r || (r.status !== "pending" && (r.at || 0) < dayAgo)) gone[id] = null;
  }
  if (Object.keys(gone).length) await update(ref(db, "home/requests"), gone);
}

// ---------- apps ----------

function appsSorted() {
  const apps = state.status.apps || {};
  return Object.entries(apps)
    .map(([k, a]) => ({ k, pkg: unkey(k), label: a.label || unkey(k), fit: a.fit }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function isPending(a) {
  return state.config.setupDone !== false && (state.config.approved || {})[a.k] !== a.fit;
}

function renderPending() {
  const list = $("pending-list");
  list.replaceChildren();
  const pending = appsSorted().filter(isPending);
  $("pending-card").hidden = pending.length === 0;
  for (const a of pending) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "ltr name";
    n.textContent = a.label;
    li.append(n, button("אישור", "primary", () => set(ref(db, `home/config/approved/${a.k}`), a.fit)));
    list.append(li);
  }
}

function renderApps() {
  const list = $("apps-list");
  list.replaceChildren();
  const blocked = state.config.blockedApps || {};
  for (const a of appsSorted()) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    info.className = "info";
    const n = document.createElement("div");
    n.className = "ltr name";
    n.textContent = a.label;
    const s = document.createElement("div");
    s.className = "muted small";
    const parts = [blocked[a.k] ? "חסומה" : isPending(a) ? "מחכה לאישור" : "מותרת"];
    const used = usedMinutes(a.k);
    if (used) parts.push(`היום ${used} דקות`);
    const g = groupName(state.config.apps?.[a.k]?.group);
    if (g) parts.push(g);
    s.textContent = parts.join(" · ");
    info.append(n, s);
    const rules = appRulesSummary(a.k);
    if (rules) {
      const r = document.createElement("div");
      r.className = "muted small";
      r.textContent = rules;
      info.append(r);
    }

    const sw = document.createElement("label");
    sw.className = "switch";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!blocked[a.k];
    cb.setAttribute("aria-label", "חסימה");
    cb.onchange = () => set(ref(db, `home/config/blockedApps/${a.k}`), cb.checked ? true : null);
    sw.append(cb, document.createElement("span"));
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(button("הגדרות", "", () => openAppEditor(a)), sw);
    li.append(info, actions);
    list.append(li);
  }
  if (!list.children.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "הרשימה תופיע כשהטלוויזיה תתחבר.";
    list.append(li);
  }
}

// ---------- parent mode ----------

function renderParent() {
  const pm = state.config.parentMode || {};
  const active = pm.on && (pm.untilServer == null || pm.untilServer > serverNow());
  let text = "כבוי";
  if (active) {
    text = pm.untilServer == null
      ? "פעיל עד שהטלוויזיה נכבית"
      : `פעיל. נשארו ${Math.ceil((pm.untilServer - serverNow()) / 60000)} דקות`;
  }
  $("parent-state").textContent = text;
  $("parent-buttons").hidden = active;
  $("btn-parent-end").hidden = !active;
}
for (const b of document.querySelectorAll("[data-parent]")) {
  b.onclick = () => {
    const v = b.dataset.parent;
    const untilServer = v === "sleep" ? null : serverNow() + Number(v) * 60_000;
    set(ref(db, "home/config/parentMode"), { on: true, untilServer });
  };
}
function renderSystemSettings() {
  const until = state.config.settingsOpenUntilServer;
  const open = until && until > serverNow();
  $("sys-state").textContent = open
    ? `פתוחות עוד ${Math.ceil((until - serverNow()) / 60000)} דקות`
    : "נעולות. כך אי אפשר למחוק או לעצור את זמן מסך.";
  $("btn-sys").textContent = open ? "נעילת ההגדרות עכשיו" : "פתיחה ל־15 דקות";
}
$("btn-sys").onclick = () => {
  const until = state.config.settingsOpenUntilServer;
  const open = until && until > serverNow();
  set(ref(db, "home/config/settingsOpenUntilServer"), open ? null : serverNow() + SETTINGS_OPEN_MS);
};
$("btn-parent-end").onclick = () => set(ref(db, "home/config/parentMode"), { on: false, untilServer: null });

// ---------- time: usage and what is left ----------

const DAY_NAMES = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const DAY_LETTERS = ["א", "ב", "ג", "ד", "ה", "ו", "ש"];

// The usage day starts at 04:00 Israel time, as on the TV.
function usageDay(ms) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  let t = Date.UTC(+p.year, +p.month - 1, +p.day);
  if (+p.hour < 4) t -= 86_400_000;
  const d = new Date(t);
  return { day: d.toISOString().slice(0, 10), weekday: d.getUTCDay() };
}

function todayUsage() {
  const u = state.status.usage;
  return u && u.day === usageDay(serverNow()).day ? u : null;
}

function usedMinutes(k) {
  const sec = todayUsage()?.apps?.[k] || 0;
  return Math.round(sec / 60);
}

function renderTimeLeft() {
  const { weekday } = usageDay(serverNow());
  const limit = state.config.deviceLimit?.["d" + weekday];
  const used = Math.floor((todayUsage()?.device || 0) / 60);
  const el = $("time-left");
  if (limit == null) {
    el.textContent = used ? `היום נצפו ${used} דקות. אין מגבלה יומית לכל הטלוויזיה.` : "אין מגבלה יומית לכל הטלוויזיה.";
  } else {
    el.textContent = `נשארו היום ${Math.max(0, limit - used)} דקות מתוך ${limit}.`;
  }
}

// ---------- rule summaries ----------

function groupName(id) {
  if (!id) return "";
  if (id === "unlimited") return "ללא הגבלה";
  return state.config.groups?.[id]?.name ? `קבוצה: ${state.config.groups[id].name}` : "";
}

function hhmm(min) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

function daysText(days) {
  if (!days || days.length === 7) return "כל יום";
  return [...days].sort().map((d) => DAY_LETTERS[+d]).join(" ");
}

function limitSummary(l) {
  if (!l) return "";
  const vals = [0, 1, 2, 3, 4, 5, 6].map((d) => l["d" + d]);
  if (vals.every((v) => v == null)) return "";
  if (vals.every((v) => v === vals[0])) return `${vals[0]} דקות ביום`;
  // Runs of equal days read better: "א–ה 90 דקות, ו–ש 120 דקות".
  const runs = [];
  for (let d = 0; d < 7; d++) {
    const last = runs.at(-1);
    if (last && last.v === vals[d]) last.to = d; else runs.push({ from: d, to: d, v: vals[d] });
  }
  return "זמן יומי: " + runs.map((r) => {
    const days = r.from === r.to ? DAY_LETTERS[r.from] : `${DAY_LETTERS[r.from]}–${DAY_LETTERS[r.to]}`;
    return `${days} ${r.v == null ? "בלי מגבלה" : r.v + " דקות"}`;
  }).join(", ");
}

function hoursSummary(h) {
  const ws = Object.values(h?.windows || {});
  if (!ws.length) return "";
  const range = (w) => w.start === w.end ? `כל היום (${daysText(w.days)})` : `מ־${hhmm(w.start)} עד ${hhmm(w.end)} (${daysText(w.days)})`;
  return (h.mode === "allowed" ? "מותר רק " : "חסום ") + ws.map(range).join("; ");
}

function appRulesSummary(k) {
  const r = state.config.apps?.[k];
  if (!r) return "";
  return [r.group === "unlimited" ? "" : limitSummary(r.limit), hoursSummary(r.hours)].filter(Boolean).join(" · ");
}

function renderDevice() {
  const parts = [limitSummary(state.config.deviceLimit), hoursSummary(state.config.deviceHours)].filter(Boolean);
  $("device-summary").textContent = parts.length ? parts.join(" · ") : "אין מגבלת זמן ואין שעות חסומות.";
}

function membersOf(id) {
  return appsSorted().filter((a) => state.config.apps?.[a.k]?.group === id);
}

function renderGroups() {
  const list = $("groups-list");
  list.replaceChildren();
  const entries = [["unlimited", { name: "ללא הגבלה" }], ...Object.entries(state.config.groups || {})
    .sort(([, a], [, b]) => (a.name || "").localeCompare(b.name || ""))];
  for (const [id, g] of entries) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    info.className = "info";
    const n = document.createElement("div");
    n.className = "name";
    n.textContent = g.name || "קבוצה בלי שם";
    const s = document.createElement("div");
    s.className = "muted small";
    const members = membersOf(id);
    const parts = [members.length === 0 ? "אין אפליקציות" : members.length === 1 ? "אפליקציה אחת" : `${members.length} אפליקציות`];
    if (id === "unlimited") parts.push("לא נספרות בזמן היומי");
    else {
      if (g.blocked) parts.push("חסומה");
      const l = limitSummary(g.limit); if (l) parts.push(l);
      const h = hoursSummary(g.hours); if (h) parts.push(h);
    }
    s.textContent = parts.join(" · ");
    info.append(n, s);
    li.append(info, button("עריכה", "", () => openGroupEditor(id)));
    list.append(li);
  }
}

function renderFinish() {
  const f = state.config.finish || {};
  $("finish-on").checked = f.enabled !== false;
  $("finish-minutes").value = String(f.minutes || 10);
}
$("finish-on").onchange = () => set(ref(db, "home/config/finish/enabled"), $("finish-on").checked);
$("finish-minutes").onchange = () => set(ref(db, "home/config/finish/minutes"), Number($("finish-minutes").value));

// ---------- editor ----------

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/** Minutes per weekday. An empty box means no limit that day; 0 means none at all. */
function limitEditor(limit, title) {
  const box = el("div", "section");
  box.append(el("h3", "", title), el("p", "muted small", "משאירים ריק כדי שלא תהיה מגבלה באותו יום. 0 פירושו בלי זמן בכלל."));
  const all = el("div", "row");
  const allInput = el("input");
  allInput.type = "number"; allInput.min = "0"; allInput.max = "1440"; allInput.inputMode = "numeric";
  allInput.placeholder = "דקות לכל הימים";
  const inputs = [];
  all.append(allInput, button("לכל הימים", "", () => { for (const i of inputs) i.value = allInput.value; }));
  const grid = el("div", "days");
  for (let d = 0; d < 7; d++) {
    const i = el("input");
    i.type = "number"; i.min = "0"; i.max = "1440"; i.inputMode = "numeric"; i.placeholder = "בלי מגבלה";
    const v = limit?.["d" + d];
    if (v != null) i.value = String(v);
    i.setAttribute("aria-label", `דקות ביום ${DAY_NAMES[d]}`);
    inputs.push(i);
    grid.append(el("span", "", DAY_NAMES[d]), i);
  }
  box.append(all, grid);
  return {
    el: box,
    read() {
      const out = {};
      inputs.forEach((i, d) => {
        if (i.value.trim() === "") return;
        const n = Math.round(Number(i.value));
        if (Number.isFinite(n)) out["d" + d] = Math.min(1440, Math.max(0, n));
      });
      return Object.keys(out).length ? out : null;
    },
  };
}

function parseTime(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v || "");
  return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : null;
}

function hoursEditor(hours, title) {
  const box = el("div", "section");
  box.append(el("h3", "", title));
  const mode = el("select");
  mode.setAttribute("aria-label", "סוג ההגבלה");
  for (const [v, t] of [["none", "בלי הגבלת שעות"], ["blocked", "חסום בשעות האלה"], ["allowed", "מותר רק בשעות האלה"]]) {
    const o = el("option", "", t); o.value = v; mode.append(o);
  }
  const ws = Object.values(hours?.windows || {});
  mode.value = ws.length ? (hours.mode === "allowed" ? "allowed" : "blocked") : "none";
  const list = el("div");
  const hint = el("p", "muted small", "טווח שעובר את חצות, למשל מ־20:30 עד 07:00, נמשך עד הבוקר שאחרי. אותה שעה בהתחלה ובסוף פירושה כל היום.");
  const rows = [];

  function addWindow(w) {
    const box = el("div", "window");
    const times = el("div", "times");
    const from = el("input"); from.type = "time"; from.value = hhmm(w?.start ?? 20 * 60);
    const to = el("input"); to.type = "time"; to.value = hhmm(w?.end ?? 7 * 60);
    from.setAttribute("aria-label", "משעה"); to.setAttribute("aria-label", "עד שעה");
    times.append(el("span", "", "מ־"), from, el("span", "", "עד"), to);
    const chips = el("div", "chips");
    const boxes = [];
    const days = w?.days ?? "0123456";
    for (let d = 0; d < 7; d++) {
      const c = el("label", "chip");
      const cb = el("input"); cb.type = "checkbox"; cb.checked = days.includes(String(d));
      cb.setAttribute("aria-label", DAY_NAMES[d]);
      c.append(cb, el("span", "", DAY_LETTERS[d]));
      boxes.push(cb);
      chips.append(c);
    }
    const row = { box, read: () => ({
      start: parseTime(from.value), end: parseTime(to.value),
      days: boxes.map((b, d) => (b.checked ? String(d) : "")).join(""),
    }) };
    box.append(times, chips, button("הסרת הטווח", "link", () => { rows.splice(rows.indexOf(row), 1); box.remove(); }));
    rows.push(row);
    list.append(box);
  }
  ws.forEach(addWindow);
  const add = button("הוספת טווח שעות", "", () => addWindow(null));
  const sync = () => { const on = mode.value !== "none"; list.hidden = add.hidden = hint.hidden = !on; if (on && !rows.length) addWindow(null); };
  mode.onchange = sync;
  box.append(mode, hint, list, add);
  sync();
  return {
    el: box,
    read() {
      if (mode.value === "none") return { value: null };
      const windows = {};
      for (const [i, r] of rows.map((r) => r.read()).entries()) {
        if (r.start == null || r.end == null) return { error: "יש טווח שעות בלי שעה מלאה." };
        if (!r.days) return { error: "בכל טווח שעות צריך לבחור לפחות יום אחד." };
        windows["w" + i] = r;
      }
      if (!Object.keys(windows).length) return { error: "צריך להוסיף לפחות טווח שעות אחד, או לבחור בלי הגבלת שעות." };
      return { value: { mode: mode.value, windows } };
    },
  };
}

function openEditor({ title, name, build, save, del }) {
  editing = true;
  $("ed-title").textContent = title;
  $("ed-name").textContent = name || "";
  $("ed-name").hidden = !name;
  $("ed-msg").textContent = "";
  const body = $("ed-body");
  body.replaceChildren();
  const parts = build(body);
  $("ed-save").onclick = async () => {
    $("ed-msg").textContent = "";
    const err = await save(parts);
    if (err) { $("ed-msg").textContent = err; return; }
    closeEditor();
  };
  $("ed-cancel").onclick = closeEditor;
  $("ed-delete").hidden = !del;
  $("ed-delete").onclick = async () => { if (confirm("למחוק את הקבוצה? האפליקציות שבה יישארו בלי קבוצה.")) { await del(); closeEditor(); } };
  show("editor");
  window.scrollTo(0, 0);
}

function closeEditor() {
  editing = null;
  render();
}

function openAppEditor(a) {
  const cur = state.config.apps?.[a.k] || {};
  openEditor({
    title: "הגדרות זמן לאפליקציה",
    name: a.label,
    build(body) {
      const gsec = el("div", "section");
      gsec.append(el("h3", "", "קבוצה"));
      const sel = el("select");
      sel.setAttribute("aria-label", "קבוצה");
      const opts = [["", "בלי קבוצה"], ["unlimited", "ללא הגבלה (אפליקציות למידה)"],
        ...Object.entries(state.config.groups || {}).map(([id, g]) => [id, g.name || "קבוצה בלי שם"])];
      for (const [v, t] of opts) { const o = el("option", "", t); o.value = v; sel.append(o); }
      sel.value = cur.group && (cur.group === "unlimited" || state.config.groups?.[cur.group]) ? cur.group : "";
      gsec.append(sel);
      const limit = limitEditor(cur.limit, "זמן יומי לאפליקציה הזו");
      const note = el("p", "muted small", "לאפליקציות ללא הגבלה אין זמן יומי, והן לא נספרות בזמן של כל הטלוויזיה. חסימה ושעות חסומות עדיין חלות עליהן.");
      const showLimit = () => { limit.el.hidden = sel.value === "unlimited"; note.hidden = sel.value !== "unlimited"; };
      sel.onchange = showLimit;
      gsec.append(note);
      const hours = hoursEditor(cur.hours, "שעות");
      body.append(gsec, limit.el, hours.el);
      showLimit();
      return { sel, limit, hours };
    },
    async save({ sel, limit, hours }) {
      const h = hours.read();
      if (h.error) return h.error;
      const v = { group: sel.value || null, limit: sel.value === "unlimited" ? null : limit.read(), hours: h.value };
      await set(ref(db, `home/config/apps/${a.k}`), v.group || v.limit || v.hours ? v : null);
    },
  });
}

$("btn-device-edit").onclick = () => openEditor({
  title: "כללי זמן לכל הטלוויזיה",
  build(body) {
    const limit = limitEditor(state.config.deviceLimit, "זמן מסך יומי");
    const hours = hoursEditor(state.config.deviceHours, "שעות לכל הטלוויזיה");
    body.append(
      el("p", "muted small", "הזמן היומי נספר בכל האפליקציות חוץ מאלה שבקבוצת ללא הגבלה. בשעות חסומות כל הטלוויזיה ננעלת."),
      limit.el, hours.el,
    );
    return { limit, hours };
  },
  async save({ limit, hours }) {
    const h = hours.read();
    if (h.error) return h.error;
    await update(ref(db, "home/config"), { deviceLimit: limit.read(), deviceHours: h.value });
  },
});

function membersEditor(id) {
  const box = el("div", "section");
  box.append(el("h3", "", "אפליקציות בקבוצה"));
  const boxes = [];
  for (const a of appsSorted()) {
    const row = el("label", "member");
    const cb = el("input"); cb.type = "checkbox";
    const g = state.config.apps?.[a.k]?.group;
    cb.checked = g === id;
    const name = el("span", "ltr name", a.label);
    row.append(cb, name);
    // Ticking it moves the app here: it can only be in one group.
    if (g && g !== id && groupName(g)) row.append(el("span", "muted small other", groupName(g)));
    boxes.push({ a, cb, was: g === id });
    box.append(row);
  }
  return { el: box, changes(newId) {
    const out = {};
    for (const { a, cb, was } of boxes) {
      if (cb.checked && !was) out[`apps/${a.k}/group`] = newId;
      if (!cb.checked && was) out[`apps/${a.k}/group`] = null;
    }
    return out;
  } };
}

function openGroupEditor(id) {
  if (id === "unlimited") {
    openEditor({
      title: "קבוצת ללא הגבלה",
      build(body) {
        body.append(el("p", "muted small", "לאפליקציות למידה. אין להן זמן יומי, הן לא נספרות בזמן של כל הטלוויזיה, ונפתחות גם אחרי שהזמן היומי נגמר. חסימה ושעות חסומות עדיין חלות עליהן."));
        const members = membersEditor("unlimited");
        body.append(members.el);
        return { members };
      },
      async save({ members }) {
        const ch = members.changes("unlimited");
        if (Object.keys(ch).length) await update(ref(db, "home/config"), ch);
      },
    });
    return;
  }
  const isNew = id == null;
  const g = isNew ? {} : state.config.groups?.[id] || {};
  openEditor({
    title: isNew ? "קבוצה חדשה" : "עריכת קבוצה",
    build(body) {
      const nsec = el("div");
      const name = el("input"); name.value = g.name || ""; name.placeholder = "שם הקבוצה, למשל משחקים";
      name.setAttribute("aria-label", "שם הקבוצה");
      const blk = el("div", "row between");
      const sw = el("label", "switch");
      const cb = el("input"); cb.type = "checkbox"; cb.checked = !!g.blocked; cb.setAttribute("aria-label", "חסימת הקבוצה");
      sw.append(cb, el("span"));
      blk.append(el("span", "", "לחסום את כל הקבוצה"), sw);
      nsec.append(name, blk);
      const members = membersEditor(id);
      const limit = limitEditor(g.limit, "זמן יומי משותף");
      const hours = hoursEditor(g.hours, "שעות");
      body.append(nsec, members.el, limit.el, hours.el);
      return { name, cb, members, limit, hours };
    },
    async save({ name, cb, members, limit, hours }) {
      if (!name.value.trim()) return "צריך לתת לקבוצה שם.";
      const h = hours.read();
      if (h.error) return h.error;
      const gid = id || push(ref(db, "home/config/groups")).key;
      const ch = members.changes(gid);
      ch[`groups/${gid}`] = { name: name.value.trim(), blocked: cb.checked, limit: limit.read(), hours: h.value };
      await update(ref(db, "home/config"), ch);
    },
    del: isNew ? null : async () => {
      const ch = { [`groups/${id}`]: null };
      for (const a of membersOf(id)) ch[`apps/${a.k}/group`] = null;
      await update(ref(db, "home/config"), ch);
    },
  });
}
$("btn-group-new").onclick = () => openGroupEditor(null);

// ---------- pairing ----------

$("btn-repair").onclick = () => { repairing = true; render(); window.scrollTo(0, 0); };
$("btn-pair-cancel").onclick = () => { repairing = false; $("pair-msg").textContent = ""; render(); };

$("btn-pair").onclick = async () => {
  const code = $("pair-code").value.trim();
  const msg = $("pair-msg");
  if (!/^[0-9]{6}$/.test(code)) { msg.textContent = "הקוד צריך להיות בן 6 ספרות."; return; }
  msg.textContent = "";
  try {
    const s = await get(ref(db, `pairing/${code}`));
    const p = s.val();
    if (!p || !p.uid || p.expires < serverNow()) { msg.textContent = "הקוד לא נמצא או שפג תוקפו. בקשו קוד חדש בטלוויזיה."; return; }
    await set(ref(db, "home/tv"), p.uid);
    await remove(ref(db, `pairing/${code}`));
    $("pair-code").value = "";
    repairing = false;
    render();
  } catch (e) {
    msg.textContent = "החיבור נכשל. נסו שוב.";
  }
};

// ---------- PIN ----------

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));

// Same format the TV uses: PBKDF2-SHA256, 10,000 iterations, 16-byte salt, 32-byte hash, base64.
// The PIN itself never leaves this phone.
async function makePinRecord(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 10000 }, k, 256);
  return { salt: b64(salt), hash: b64(new Uint8Array(bits)), iterations: 10000 };
}

$("btn-pin").onclick = async () => {
  const a = $("pin1").value, b = $("pin2").value, msg = $("pin-msg");
  if (!/^[0-9]{4,6}$/.test(a)) { msg.textContent = "הקוד צריך להיות בן 4 עד 6 ספרות."; return; }
  if (a !== b) { msg.textContent = "הקודים לא תואמים."; return; }
  await set(ref(db, "home/config/pin"), await makePinRecord(a));
  $("pin1").value = $("pin2").value = "";
  msg.textContent = "הקוד נשמר. הוא יעבור לטלוויזיה תוך כמה שניות.";
};

// ---------- install as an app ----------

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
