"use strict";
/* Shot Cafe mobile PWA — local-first prototype.
   Every operation is saved on-device first with a unique operationId.
   It is only marked "synced" after the sync service confirms receipt.
   The service must deduplicate by operationId (see README-AR.md). */
const STORE_KEY = "shot_pwa_v1";
const ENDPOINT_KEY = "shot_pwa_endpoint";
const TOKEN_KEY = "shot_pwa_token";

const $ = (s) => document.querySelector(s);
const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString("ar-EG") + " ج";

function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || { ops: [] }; }
  catch { return { ops: [] }; }
}
function save(state) { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
let state = load();
// إعداد من رابط بfragment: #setup=<base64url JSON {endpoint,token}> — بيتحفظ على الجهاز ويتمسح من العنوان
(function applySetupFragment() {
  try {
    const m = location.hash.match(/setup=([A-Za-z0-9_-]+)/);
    if (!m) return;
    const json = decodeURIComponent(escape(atob(m[1].replace(/-/g, "+").replace(/_/g, "/"))));
    const cfg = JSON.parse(json);
    if (cfg.endpoint) localStorage.setItem(ENDPOINT_KEY, cfg.endpoint);
    if (cfg.token) localStorage.setItem(TOKEN_KEY, cfg.token);
    history.replaceState(null, "", location.pathname + location.search);
  } catch (e) { /* إعداد غير صالح: تجاهل */ }
})();

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "op-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 3200);
}

function addOp(type, fields) {
  const op = {
    operationId: newId(),
    type,                       // "sale" | "expense"
    kind: fields.kind || null,  // expense kind
    itemName: fields.item,
    qty: fields.qty || 1,
    amountPiasters: Math.round(fields.amount * 100),
    note: fields.note || "",
    occurredAt: new Date().toISOString(),
    source: "shot-pwa",
    status: "pending",          // pending | synced | failed
    attempts: 0,
    lastError: null,
    sheetRow: null,
  };
  state.ops.unshift(op);
  save(state);
  render();
  toast("اتسجلت على الموبايل. لسه ما وصلتش الشيت.");
  syncOp(op); // fire and forget; status updates honestly
  return op;
}

async function syncOp(op) {
  if (op.status === "synced") return true;
  const endpoint = localStorage.getItem(ENDPOINT_KEY);
  if (!endpoint) {
    op.lastError = "خدمة المزامنة لسه مش مربوطة";
    save(state); render();
    return false;
  }
  op.attempts += 1;
  save(state); render();
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        operationId: op.operationId,
        type: op.type,
        kind: op.kind,
        itemName: op.itemName,
        qty: op.qty,
        amountPiasters: op.amountPiasters,
        note: op.note,
        occurredAt: op.occurredAt,
        source: op.source,
        token: localStorage.getItem(TOKEN_KEY) || "",
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true || data.operationId !== op.operationId) {
      throw new Error(data.error || ("رد غير مؤكد من الخدمة (" + res.status + ")"));
    }
    // duplicate:true means the sheet already had this operationId — still synced, never double-counted.
    op.status = "synced";
    op.sheetRow = data.sheetRow ?? null;
    op.lastError = null;
    save(state); render();
    toast(data.duplicate ? "كانت وصلت قبل كده، ما اتكررتش." : "وصلت الشيت واتأكدت.");
    return true;
  } catch (err) {
    op.status = "failed";
    op.lastError = String(err && err.message ? err.message : err);
    save(state); render();
    toast("المزامنة فشلت، العملية محفوظة على الموبايل وتقدر تعيد المحاولة.");
    return false;
  }
}

async function syncAll() {
  const pending = state.ops.filter((o) => o.status !== "synced");
  if (!pending.length) { toast("مفيش عمليات مستنية المزامنة."); return; }
  for (const op of pending) await syncOp(op);
}

const statusLabel = { pending: "في الانتظار", synced: "وصلت الشيت", failed: "فشلت — أعد المحاولة" };

function opRow(op) {
  const li = document.createElement("li");
  const when = new Date(op.occurredAt).toLocaleString("ar-EG");
  const kindTxt = op.type === "sale" ? "بيع" : "مصروف";
  li.innerHTML = `
    <div>
      <div>${kindTxt}: ${escapeHtml(op.itemName)} — ${fmt(op.amountPiasters / 100)}</div>
      <div class="meta">${when}${op.attempts ? " · محاولات: " + op.attempts : ""}${op.lastError ? " · " + escapeHtml(op.lastError) : ""}</div>
    </div>
    <div style="display:grid;gap:6px;justify-items:end">
      <span class="badge ${op.status}">${statusLabel[op.status]}</span>
      ${op.status !== "synced" ? `<button class="retry" data-retry="${op.operationId}">إعادة</button>` : ""}
    </div>`;
  return li;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function render() {
  const today = new Date().toDateString();
  const todays = state.ops.filter((o) => new Date(o.occurredAt).toDateString() === today);
  const sales = todays.filter((o) => o.type === "sale").reduce((a, o) => a + o.amountPiasters, 0) / 100;
  const expenses = todays.filter((o) => o.type === "expense").reduce((a, o) => a + o.amountPiasters, 0) / 100;
  const pending = state.ops.filter((o) => o.status !== "synced").length;
  $("#sumSales").textContent = fmt(sales);
  $("#sumExpenses").textContent = fmt(expenses);
  $("#sumNet").textContent = fmt(sales - expenses);
  $("#sumPending").textContent = pending;
  const endpoint = localStorage.getItem(ENDPOINT_KEY);
  $("#syncPill").textContent = endpoint
    ? (pending ? `المزامنة: ${pending} عملية مستنية` : "المزامنة: الكل وصل")
    : "المزامنة: غير مربوطة";
  const recent = $("#recentOps");
  recent.innerHTML = state.ops.length ? "" : '<li class="empty">مفيش عمليات لسه</li>';
  state.ops.slice(0, 8).forEach((op) => recent.appendChild(opRow(op)));
  const queue = $("#queueOps");
  queue.innerHTML = state.ops.length ? "" : '<li class="empty">الطابور فاضي</li>';
  state.ops.forEach((op) => queue.appendChild(opRow(op)));
  document.querySelectorAll("[data-retry]").forEach((b) =>
    b.addEventListener("click", () => {
      const op = state.ops.find((o) => o.operationId === b.dataset.retry);
      if (op) syncOp(op);
    })
  );
}

// Tabs
document.querySelectorAll(".bottomnav button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll(".bottomnav button").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + b.dataset.tab));
  })
);

$("#saleForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  addOp("sale", { item: f.get("item"), qty: Number(f.get("qty")), amount: Number(f.get("amount")), note: f.get("note") });
  e.target.reset(); e.target.qty.value = 1;
});
$("#expenseForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  addOp("expense", { kind: f.get("kind"), item: f.get("item"), amount: Number(f.get("amount")), note: f.get("note") });
  e.target.reset();
});
$("#retryAllBtn").addEventListener("click", syncAll);
$("#retryAllBtn2").addEventListener("click", syncAll);
$("#saveEndpointBtn").addEventListener("click", () => {
  const v = $("#endpointInput").value.trim();
  if (v) localStorage.setItem(ENDPOINT_KEY, v); else localStorage.removeItem(ENDPOINT_KEY);
  const tk = $("#tokenInput") ? $("#tokenInput").value.trim() : "";
  if (tk) localStorage.setItem(TOKEN_KEY, tk);
  render();
  toast(v ? "اتحفظ رابط المزامنة على الجهاز." : "اتشال رابط المزامنة.");
});
$("#endpointInput").value = localStorage.getItem(ENDPOINT_KEY) || "";

window.addEventListener("online", syncAll);
render();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
