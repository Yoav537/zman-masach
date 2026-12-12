// The phone page. Reads the TV's status and writes rules; the TV applies them within seconds.
// Everything it can touch is guarded by the database rules, not by anything in this file.
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithRedirect, signOut,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getDatabase, ref, onValue, get, set, update, remove,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

const $ = (id) => document.getElementById(id);
const views = ["loading", "signin", "denied", "pair", "main"];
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

function render() {
  if (!state.tv) { show("pair"); return; }
  show("main");
  renderStatus();
  renderLock();
  renderRequests();
  renderPending();
  renderParent();
  renderApps();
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
  } else {
    p.className = "muted";
    p.textContent = st.protection ? "ההגנה פועלת" : "";
  }
}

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
  settings: "מבקשים לפתוח את ההגדרות בטלוויזיה",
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
      ...(r.type === "settings" ? [] : [button("מצב הורה", "", () => resolve(id, r, "parent"))]),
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
    if (r.type === "unblock" && r.pkg) changes[`config/blockedApps/${key(r.pkg)}`] = null;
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
    const left = document.createElement("div");
    const n = document.createElement("div");
    n.className = "ltr name";
    n.textContent = a.label;
    const s = document.createElement("div");
    s.className = "muted small";
    s.textContent = blocked[a.k] ? "חסומה" : isPending(a) ? "מחכה לאישור" : "מותרת";
    left.append(n, s);

    const sw = document.createElement("label");
    sw.className = "switch";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!blocked[a.k];
    cb.setAttribute("aria-label", "חסימה");
    cb.onchange = () => set(ref(db, `home/config/blockedApps/${a.k}`), cb.checked ? true : null);
    sw.append(cb, document.createElement("span"));
    li.append(left, sw);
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
$("btn-parent-end").onclick = () => set(ref(db, "home/config/parentMode"), { on: false, untilServer: null });

// ---------- pairing ----------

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
