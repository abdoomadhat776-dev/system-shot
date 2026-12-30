"use strict";
/* سيستم شوت — البرنامج الكامل على الموبايل.
   محلي أولًا: كل عملية تتسجل على الجهاز بـoperationId، والمزامنة للشيت
   ما بتتأكدش غير برد الخدمة، وإعادة المحاولة آمنة من غير تكرار. */
const STORE_KEY = "shot_pwa_v2";
const OLD_STORE_KEY = "shot_pwa_v1";
const STOCK_KEY = "shot_pwa_stock_v1";
const ENDPOINT_KEY = "shot_pwa_endpoint";   // نفس مفاتيح النسخة القديمة: إعداد تيمو ما يضيعش
const TOKEN_KEY = "shot_pwa_token";
const DATA = (typeof window !== "undefined" && window.SHOT_DATA) || { menu: [], stock: [], history: [], fixed: [] };
/* تاريخ الشغل دايمًا بتوقيت القاهرة، مش UTC ولا توقيت جهاز ممكن يتغير. */
function cairoDateString(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const v = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${v.year}-${v.month}-${v.day}`;
}
function businessDate(op) {
  if (!op) return "";
  if (op.businessDate) return op.businessDate;
  const at = String(op.occurredAt || "");
  return /Z$|[+-]\d\d:\d\d$/.test(at) ? cairoDateString(at) : at.slice(0, 10);
}
function makeBackup(state, stock, nowISO) {
  return { app: "shot-system", version: 12, exportedAt: nowISO || new Date().toISOString(),
    state: JSON.parse(JSON.stringify(state || { ops: [] })), stock: JSON.parse(JSON.stringify(stock || [])) };
}
function validateBackup(obj) {
  if (!obj || obj.app !== "shot-system" || !obj.state || !Array.isArray(obj.state.ops) || !Array.isArray(obj.stock))
    throw new Error("ملف النسخة الاحتياطية مش صالح");
  for (const op of obj.state.ops) if (!op.operationId || !op.type || !op.occurredAt) throw new Error("في عملية ناقصة في النسخة");
  for (const item of obj.stock) if (!item.name) throw new Error("في مكوّن ناقص في النسخة");
  return obj;
}
function enqueueCorrection(list, action, op, now) {
  const snap = JSON.parse(JSON.stringify(op));
  const rest = (list || []).filter((c) => !(c.operationId === op.operationId && c.action === action));
  return [...rest, { operationId: op.operationId, action, op: snap, attempts: 0,
    nextRetryAt: 0, lastError: "تصحيح مستني يوصل الشيت", queuedAt: now || new Date().toISOString() }];
}

/* ---------- منطق نقي قابل للاختبار ---------- */
function deductionsFor(menuItem, qty) {
  if (!menuItem || !menuItem.recipe) return [];
  return menuItem.recipe.map((r) => ({ ing: r.ing, q: Math.round(r.q * qty * 100) / 100, unit: r.unit || "" }));
}
function applyDeductions(stock, deductions) {
  const next = stock.map((s) => ({ ...s }));
  for (const d of deductions) {
    const s = next.find((x) => x.name === d.ing);
    if (s && s.known && s.qty != null) s.qty = Math.round((s.qty - d.q) * 100) / 100;
    else if (!s) next.push({ name: d.ing, qty: null, known: false, cost: null });
  }
  return next;
}
function applyPurchase(stock, ingredient, qty, amount) {
  const next = stock.map((s) => ({ ...s }));
  let s = next.find((x) => x.name === ingredient);
  if (!s) { s = { name: ingredient, qty: null, known: false, cost: null }; next.push(s); }
  if (qty > 0) {
    // شراء خامة رصيدها مجهول ما يخليهاش معروفة: اللي كان موجود قبل الشراء لسه مجهول لحد الجرد.
    if (s.known && s.qty != null) s.qty = Math.round((s.qty + qty) * 100) / 100;
    if (amount > 0) s.cost = Math.round((amount / qty) * 10000) / 10000; // تكلفة الوحدة
  }
  return next;
}
function summarize(ops, fromISO, toISO) {
  const inRange = ops.filter((o) => businessDate(o) >= fromISO.slice(0, 10) && businessDate(o) < toISO.slice(0, 10));
  const sum = (f) => inRange.filter(f).reduce((a, o) => a + o.amountPiasters, 0) / 100;
  const sales = sum((o) => o.type === "sale");
  const purchases = sum((o) => o.type === "expense" && o.kind === "ingredient");
  const operating = sum((o) => o.type === "expense" && o.kind === "operating");
  const fixed = sum((o) => o.type === "expense" && o.kind === "fixed");
  const advances = sum((o) => o.type === "expense" && o.kind === "advance");
  return { sales, purchases, operating, fixed, advances,
    netBeforeFixed: sales - purchases - operating,
    netAfterFixed: sales - purchases - operating - fixed,
    drawer: sales - purchases - operating - fixed - advances, count: inRange.length };
}
/* ترحيل v8/v9: عمليات تاريخية جديدة في البيانات (زي ربع ساده فاتح 20/12)
   لازم تدخل قايمة عمليات الجهاز مرة واحدة عشان إجماليات الشهر والتفصيل
   يبقوا صح، وكميات مصاريف الخامات التاريخية (كانت في تصنيف/ملاحظات الشيت،
   زي كرواسون 17/12 = 5 قطع بـ100) لازم تتحدث على العمليات الموجودة أصلًا
   على الجهاز. الدمج والتحديث بالـoperationId فمش بيتكرر، ومش بيطبق أثر
   مخزون: أساس الجرد أصلًا شامل الشراء بالكمية الصحيحة، فالرصيد ما يتأثرش. */
function mergeHistory(ops, history) {
  const have = new Set(ops.map((o) => o.operationId));
  const missing = (history || []).filter((o) => !have.has(o.operationId));
  return missing.length ? [...ops, ...missing] : ops;
}
function refreshHistory(ops, history) {
  const byId = new Map((history || []).map((o) => [o.operationId, o]));
  const fields = ["qty", "ingredientQty", "unit", "ingredient", "unitPricePiasters", "displayQty"];
  let changed = false;
  const next = ops.map((o) => {
    const h = o.historical && byId.get(o.operationId);
    if (!h) return o;
    const upd = { ...o };
    for (const f of fields) {
      if (h[f] !== undefined && upd[f] !== h[f]) { upd[f] = h[f]; changed = true; }
    }
    return upd;
  });
  const merged = mergeHistory(next, history);
  return (changed || merged !== next) ? merged : ops;
}
/* تفصيل كروت الرئيسية: كل كارت قايمة عملياته، والمجموع لازم يطابق رقم الكارت. */
function detailFor(kind, ops, ctx) {
  const inRange = (from, to) => ops.filter((o) => businessDate(o) >= from.slice(0, 10) && businessDate(o) < to.slice(0, 10));
  const row = (o, sign) => ({ operationId: o.operationId, historical: !!o.historical,
    discount: o.discountPiasters ? o.discountPiasters / 100 : 0,
    date: businessDate(o), item: o.itemName,
    qty: o.displayQty ? o.displayQty
      : o.type === "expense" && o.kind === "ingredient" && o.ingredientQty
      ? o.ingredientQty + (o.unit ? " " + o.unit : "") : (o.qty || 1),
    unitPrice: o.type === "expense" && o.kind === "ingredient" && o.unitPricePiasters
      ? o.unitPricePiasters / 100 : null,
    amount: (sign || 1) * o.amountPiasters / 100, note: o.note || "" });
  const byDate = (rows) => rows.sort((x, y) => x.date.localeCompare(y.date));
  const totalOf = (rows) => Math.round(rows.reduce((a, r) => a + r.amount, 0) * 100) / 100;
  const month = inRange(ctx.monthFrom, ctx.monthTo);
  if (kind === "salesToday" || kind === "salesMonth") {
    const src = kind === "salesToday" ? inRange(ctx.todayFrom, ctx.todayTo) : month;
    const rows = byDate(src.filter((o) => o.type === "sale").map((o) => row(o)));
    return { title: kind === "salesToday" ? "تفصيل مبيعات النهاردة" : "تفصيل مبيعات الشهر", rows, total: totalOf(rows) };
  }
  const kindMap = { purchases: ["ingredient", "تفصيل مشتريات خامات الشهر"],
    operating: ["operating", "تفصيل مصاريف تشغيل الشهر"],
    advances: ["advance", "تفصيل سلف شخصية الشهر (منفصلة)"] };
  if (kindMap[kind]) {
    const [k, title] = kindMap[kind];
    const rows = byDate(month.filter((o) => o.type === "expense" && o.kind === k).map((o) => row(o)));
    return { title, rows, total: totalOf(rows) };
  }
  // صافي بعد الثابت: مبيعات الشهر − خامات − تشغيل − الثابت المستحق
  const mr = summarize(ops, ctx.monthFrom, ctx.monthTo);
  const rows = [
    { date: "", item: "مبيعات الشهر", qty: "", amount: mr.sales, note: "" },
    { date: "", item: "مشتريات خامات", qty: "", amount: -mr.purchases, note: "" },
    { date: "", item: "مصاريف تشغيل", qty: "", amount: -mr.operating, note: "" },
  ];
  if (mr.fixed > ctx.fixedTotal) {
    rows.push({ date: "", item: "ثابت شهري مسجل", qty: "", amount: -mr.fixed, note: "" });
  } else {
    for (const f of ctx.fixedEntries) rows.push({ date: "", item: "ثابت: " + f.name, qty: "", amount: -f.amount, note: "" });
  }
  return { title: "تفصيل صافي الشهر بعد الثابت", rows, total: totalOf(rows) };
}
function topItems(ops, fromISO, toISO, n) {
  const map = new Map();
  for (const o of ops) {
    if (o.type !== "sale" || businessDate(o) < fromISO.slice(0, 10) || businessDate(o) >= toISO.slice(0, 10)) continue;
    const cur = map.get(o.itemName) || { name: o.itemName, qty: 0, amount: 0 };
    cur.qty += Number(o.qty) || 1; cur.amount += o.amountPiasters / 100;
    map.set(o.itemName, cur);
  }
  return [...map.values()].sort((a, b) => b.amount - a.amount).slice(0, n || 10);
}

/* تعديل/حذف عملية: عكس أثر المخزون ثم تطبيق الجديد. الدرج بيتحسب من
   العمليات نفسها فبيتعدل تلقائيًا. العملية اللي وصلت الشيت تعديلها محلي
   وبتتوسم localCorrection عشان يتصحح الشيت يدويًا، من غير حذف صامت. */
function applyOpStock(stock, op, sign) {
  let next = stock.map((s) => ({ ...s }));
  if (op.type === "sale" && Array.isArray(op.recipeDeductions)) {
    const ded = op.recipeDeductions.map((d) => ({ ing: d.ing, q: sign * d.q, unit: d.unit || "" }));
    next = applyDeductions(next, ded);
    for (const d of ded) { const s = next.find((x) => x.name === d.ing); if (s && d.unit && !s.unit) s.unit = d.unit; }
  } else if (op.type === "expense" && op.kind === "ingredient" && op.ingredient && op.ingredientQty) {
    const s = next.find((x) => x.name === op.ingredient);
    if (s && s.known && s.qty != null) s.qty = Math.round((s.qty + sign * op.ingredientQty) * 100) / 100;
    else if (!s) next.push({ name: op.ingredient, qty: null, known: false, cost: null, unit: op.unit || "" });
  }
  return next;
}
function editOp(ops, stock, operationId, changes, menu) {
  const idx = ops.findIndex((o) => o.operationId === operationId);
  if (idx < 0) return null;
  const old = ops[idx];
  let nextStock = applyOpStock(stock, old, -1);
  const op = { ...old };
  if (changes.itemName != null) op.itemName = changes.itemName;
  if (changes.qty != null) op.qty = changes.qty;
  if (changes.amount != null) op.amountPiasters = Math.round(changes.amount * 100);
  if (changes.ingredientQty != null) op.ingredientQty = changes.ingredientQty;
  if (changes.discount != null) op.discountPiasters = Math.round(changes.discount * 100);
  if (changes.unitPrice != null) op.unitPricePiasters = Math.round(changes.unitPrice * 100);
  if (op.type === "sale") {
    const item = (menu || []).find((m) => m.name === op.itemName);
    op.recipeDeductions = deductionsFor(item, op.qty || 1);
    if (changes.unitPrice == null && changes.discount == null)
      op.unitPricePiasters = op.qty ? Math.round(op.amountPiasters / op.qty) : op.amountPiasters;
  }
  const wasSynced = old.status === "synced" || (old.attempts || 0) > 0;
  if (wasSynced) { op.localCorrection = true; }
  else { op.status = "pending"; op.nextRetryAt = 0; op.lastError = null; }
  nextStock = applyOpStock(nextStock, op, 1);
  const nextOps = ops.slice(); nextOps[idx] = op;
  return { ops: nextOps, stock: nextStock, op, wasSynced };
}
function deleteOp(ops, stock, operationId) {
  const idx = ops.findIndex((o) => o.operationId === operationId);
  if (idx < 0) return null;
  const old = ops[idx];
  const nextStock = applyOpStock(stock, old, -1);
  return { ops: ops.filter((o) => o.operationId !== operationId), stock: nextStock, op: old,
    wasSynced: old.status === "synced" || (old.attempts || 0) > 0 };
}
function drawerCloseEntry(date, counted, expected) {
  const diff = Math.round((counted - expected) * 100) / 100;
  return { date, counted: Math.round(counted * 100) / 100,
    expected: Math.round(expected * 100) / 100, diff, at: new Date().toISOString() };
}
function upsertDrawerClose(list, entry) {
  return [...(list || []).filter((c) => c.date !== entry.date), entry]
    .sort((a, b) => a.date.localeCompare(b.date));
}
function negativeStockItems(stock) {
  return stock.filter((s) => s.known && s.qty != null && s.qty < 0);
}
function lowStockItems(stock) {
  return stock.filter((s) => s.known && s.qty != null &&
    ((s.min != null && s.qty <= s.min) || s.qty <= 0));
}
function stockValue(stock) {
  return stock.filter((s) => s.known && s.qty != null && s.cost != null)
    .reduce((a, s) => a + s.qty * s.cost, 0);
}
/* مزامنة على شبكة ضعيفة: مهلة طويلة، وتراجع تدريجي، والرفض الحقيقي بس
   هو اللي يتسمى فشل. انقطاع النت أو تأخر الرد = العملية مستنية النت. */
const SYNC_TIMEOUT_MS = 90000;
function syncBackoffMs(attempts) {
  return Math.min(300000, 15000 * Math.pow(2, Math.max(0, (attempts || 1) - 1)));
}
function isServiceRejection(status, data) {
  if (data && data.ok === false && data.error) return true;
  return status === 400 || status === 401 || status === 403;
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { cairoDateString, businessDate, makeBackup, validateBackup, enqueueCorrection, deductionsFor, applyDeductions, applyPurchase, summarize, topItems, stockValue, mergeHistory, refreshHistory, detailFor,
    applyOpStock, editOp, deleteOp, drawerCloseEntry, upsertDrawerClose, lowStockItems, negativeStockItems,
    SYNC_TIMEOUT_MS, syncBackoffMs, isServiceRejection };
}

/* ---------- واجهة المتصفح ---------- */
if (typeof document !== "undefined") {
const $ = (s) => document.querySelector(s);
const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString("ar-EG") + " ج";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function loadJSON(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } }
let state = loadJSON(STORE_KEY, null);
if (!state) { // ترحيل عمليات النسخة المختصرة + تاريخ ديسمبر
  const old = loadJSON(OLD_STORE_KEY, { ops: [] });
  state = { ops: [...(old.ops || []), ...DATA.history] };
  localStorage.setItem(STORE_KEY, JSON.stringify(state));
}
// v8/v9: ادمج أي عملية تاريخية ناقصة على الجهاز وحدث كميات مصاريف
// الخامات التاريخية الموجودة، مرة واحدة بالـoperationId ومن غير أثر مخزون.
{ const merged = refreshHistory(state.ops, DATA.history);
  if (merged !== state.ops) { state.ops = merged; localStorage.setItem(STORE_KEY, JSON.stringify(state)); } }
for (const op of state.ops) { // v4: «فشلت» القديمة كانت غالبًا نت واقع، رجعها للطابور
  if (op.status === "failed") { op.status = "pending"; op.lastError = "مستنية النت، محفوظة على موبايلك"; op.nextRetryAt = 0; }
}
let stock = loadJSON(STOCK_KEY, null);
if (!stock) { stock = DATA.stock.map((s) => ({ ...s })); localStorage.setItem(STOCK_KEY, JSON.stringify(stock)); state.stockV6 = true; state.stockV7 = true; state.stockV9 = true; state.stockV10 = true; localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
else if (!state.stockV7) {
  // v7 مرة واحدة: أساس v6 + ربع ساده فاتح 20/12، وتركي صغير = ساده فاتح بتأكيد تيمو
  // لحد 22/12 بقى هو الأساس، وبعدين نعيد تطبيق عمليات الجهاز غير التاريخية
  // (بيع 23/12 وطالع وشراء الخامات) عشان ما تضيعش ولا تتعد مرتين.
  const mins = {};
  for (const s of stock) if (s.min != null) mins[s.name] = s.min;
  stock = DATA.stock.map((s) => ({ ...s, min: mins[s.name] != null ? mins[s.name] : s.min }));
  const localOps = state.ops.filter((o) => !o.historical)
    .slice().sort((x, y) => String(x.occurredAt).localeCompare(String(y.occurredAt)));
  for (const op of localOps) stock = applyOpStock(stock, op, 1);
  state.stockV6 = true; state.stockV7 = true; state.stockV9 = true; state.stockV10 = true; localStorage.setItem(STORE_KEY, JSON.stringify(state)); localStorage.setItem(STOCK_KEY, JSON.stringify(stock));
} else {
  let changed = false;
  for (const ds of DATA.stock) {
    const s = stock.find((x) => x.name === ds.name);
    if (!s) { stock.push({ ...ds }); changed = true; }
    else {
      if (ds.unit && !s.unit) { s.unit = ds.unit; changed = true; }
      // v9: تكلفة وحدة من آخر شراء معروف للي كانت فاضية (كرواسون سادة 20/قطعة)
      if (!state.stockV9 && s.cost == null && ds.cost != null) { s.cost = ds.cost; changed = true; }
    }
  }
  if (!state.stockV9) { state.stockV9 = true; localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
  if (!state.stockV10) {
    // v10 مرة واحدة: لبن البان كيك اتصحح (نص كيلو دقيق = 500 مل لبن،
    // القطعة 10 جم = 10 مل). استهلاك ديسمبر التاريخي زاد 360 مل
    // (4×30 للـ12 قطعة + 4×60 للـ24)، فالرصيد ينقص 360 مرة واحدة،
    // وأي بيع بان كيك محلي اتخصم بالريسبي القديمة يتصحح فرقه بس.
    const milk = stock.find((x) => x.name === "لبن");
    if (milk && milk.qty != null) {
      let extra = 360;
      const oldMilk = { "بان كيك 12 قطعة": 30, "بان كيك 24 قطعة": 60,
        "بان كيك نوتيلا موز كبير": 30, "بان كيك فورسيزون كبير": 30,
        "بان كيك كلاسيك صغير": 20, "بان كيك نوتيلا موز صغير": 20,
        "بان كيك فورسيزون صغير": 20, "بان كيك إضافي": 50 };
      for (const op of state.ops) {
        if (!op.historical && op.type === "sale" && oldMilk[op.itemName] != null)
          extra += oldMilk[op.itemName] * (op.qty || 1);
      }
      milk.qty -= extra; changed = true;
    }
    state.stockV10 = true; localStorage.setItem(STORE_KEY, JSON.stringify(state));
  }
  if (changed) localStorage.setItem(STOCK_KEY, JSON.stringify(stock));
}
if (!Array.isArray(state.drawerCloses)) state.drawerCloses = [];
if (!Array.isArray(state.corrections)) state.corrections = [];
const save = () => localStorage.setItem(STORE_KEY, JSON.stringify(state));
const saveStock = () => localStorage.setItem(STOCK_KEY, JSON.stringify(stock));

(function applySetupFragment() {
  try {
    const m = location.hash.match(/setup=([A-Za-z0-9_-]+)/); if (!m) return;
    const cfg = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")))));
    if (cfg.endpoint) localStorage.setItem(ENDPOINT_KEY, cfg.endpoint);
    if (cfg.token) localStorage.setItem(TOKEN_KEY, cfg.token);
    history.replaceState(null, "", location.pathname + location.search);
  } catch (e) { /* تجاهل إعداد غير صالح */ }
})();

const newId = () => (crypto.randomUUID ? crypto.randomUUID()
  : "op-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 3400); }

function addOp(type, fields) {
  const op = { operationId: newId(), type, kind: fields.kind || null, itemName: fields.item,
    qty: fields.qty || 1, unitPricePiasters: fields.unitPrice != null ? Math.round(fields.unitPrice * 100) : null,
    amountPiasters: Math.round(fields.amount * 100), note: fields.note || "",
    recipeDeductions: fields.deductions || [], ingredient: fields.ingredient || null,
    ingredientQty: fields.ingredientQty || null, unit: fields.unit || "",
    occurredAt: new Date().toISOString(), businessDate: cairoDateString(), source: "shot-pwa", status: "pending", attempts: 0, lastError: null, sheetRow: null };
  state.ops.unshift(op); save(); render();
  toast("اتسجلت على الموبايل. لسه ما وصلتش الشيت.");
  syncOp(op);
  return op;
}

const inFlight = new Set();
let retryTimer = null;
function scheduleRetry() {
  clearTimeout(retryTimer);
  const pending = [...state.ops.filter((o) => o.status === "pending" && !o.historical), ...(state.corrections || [])];
  if (!pending.length || !localStorage.getItem(ENDPOINT_KEY)) return;
  const nextAt = Math.min(...pending.map((o) => o.nextRetryAt || 0));
  const wait = Math.max(1000, Math.min(30000, nextAt - Date.now()));
  retryTimer = setTimeout(() => syncAll({ quiet: true }), wait);
}
async function syncOp(op, opts) {
  const quiet = !!(opts && opts.quiet);
  if (op.status === "synced" || op.historical || inFlight.has(op.operationId)) return true;
  const endpoint = localStorage.getItem(ENDPOINT_KEY);
  if (!endpoint) { op.lastError = "خدمة المزامنة لسه مش مربوطة"; save(); render(); return false; }
  inFlight.add(op.operationId);
  op.attempts = (op.attempts || 0) + 1; save(); render();
  const ctrl = new AbortController();
  const killer = setTimeout(() => ctrl.abort(), SYNC_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, { method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ operationId: op.operationId, type: op.type, kind: op.kind, itemName: op.itemName,
        qty: op.qty, unitPricePiasters: op.unitPricePiasters, amountPiasters: op.amountPiasters, note: op.note,
        recipeDeductions: op.recipeDeductions, ingredient: op.ingredient, ingredientQty: op.ingredientQty,
        unit: op.unit, occurredAt: op.occurredAt, source: op.source, token: localStorage.getItem(TOKEN_KEY) || "" }) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok === true && data.operationId === op.operationId) {
      op.status = "synced"; op.sheetRow = data.sheetRow ?? null; op.lastError = null; op.nextRetryAt = 0;
      save(); render();
      if (!quiet || data.duplicate) toast(data.duplicate ? "كانت وصلت قبل كده، ما اتكررتش." : "وصلت الشيت واتأكدت.");
      return true;
    }
    if (isServiceRejection(res.status, data)) {
      op.status = "failed"; op.lastError = "الخدمة رفضت العملية" + (data.error ? ": " + data.error : "");
      op.nextRetryAt = 0; save(); render();
      toast("الخدمة رفضت العملية. العملية محفوظة على موبايلك، راجع إعداد المزامنة.");
      return false;
    }
    throw new Error("unconfirmed");
  } catch (err) {
    // نت واقع أو رد متأخر: العملية ممكن تكون وصلت فعلًا، ونفس operationId
    // بيمنع التكرار عند إعادة المحاولة، وduplicate بيتحسب نجاح.
    op.status = "pending"; op.lastError = "مستنية النت، محفوظة على موبايلك";
    op.nextRetryAt = Date.now() + syncBackoffMs(op.attempts);
    save(); render(); scheduleRetry();
    if (!quiet) toast("مستنية النت، محفوظة على موبايلك. هتتزامن لوحدها لما النت يرجع.");
    return false;
  } finally { clearTimeout(killer); inFlight.delete(op.operationId); }
}
/* تعديل/حذف عملية وصلت الشيت: نفس operationId مع action، والخدمة
   المحدثة بتعدل/تمسح نفس الصف وترجع updated/deleted. لو الخدمة لسه
   قديمة هترجع duplicate من غير تحديث، فنوسم العملية تصحيح محلي
   مستني تحديث الخدمة، من غير أي تكرار في الشيت. */
async function syncCorrection(corr) {
  const endpoint = localStorage.getItem(ENDPOINT_KEY);
  if (!endpoint) { corr.lastError = "تصحيح مستني ربط المزامنة"; save(); render(); return false; }
  const op = corr.op, action = corr.action;
  corr.attempts = (corr.attempts || 0) + 1; save(); render();
  const ctrl = new AbortController(); const killer = setTimeout(() => ctrl.abort(), SYNC_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, { method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action, operationId: op.operationId, type: op.type, kind: op.kind,
        itemName: op.itemName, qty: op.qty, unitPricePiasters: op.unitPricePiasters,
        amountPiasters: op.amountPiasters, discountPiasters: op.discountPiasters || 0, note: op.note,
        recipeDeductions: op.recipeDeductions, ingredient: op.ingredient,
        ingredientQty: op.ingredientQty, unit: op.unit, occurredAt: op.occurredAt, businessDate: businessDate(op),
        source: op.source, token: localStorage.getItem(TOKEN_KEY) || "" }) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok === true && (data.updated || data.deleted)) {
      state.corrections = state.corrections.filter((c) => c !== corr);
      const live = state.ops.find((o) => o.operationId === op.operationId);
      if (live && action === "update") { live.localCorrection = false; live.status = "synced"; live.lastError = null; }
      save(); render(); if (currentDetailKind) openDetail(currentDetailKind);
      toast(action === "update" ? "اتعدلت ووصل التعديل للشيت." : "اتحذفت من الشيت كمان.");
      return true;
    }
    corr.lastError = isServiceRejection(res.status, data) ? "الخدمة رفضت التصحيح — راجع الإعداد" : "تصحيح مستني يوصل الشيت";
  } catch (e) { corr.lastError = "تصحيح مستني النت، محفوظ على موبايلك"; }
  finally { clearTimeout(killer); }
  corr.nextRetryAt = Date.now() + syncBackoffMs(corr.attempts);
  save(); render(); scheduleRetry(); return false;
}
function queueCorrection(op, action) {
  state.corrections = enqueueCorrection(state.corrections, action, op); save(); render();
  const corr = state.corrections.find((c) => c.operationId === op.operationId && c.action === action);
  if (corr) syncCorrection(corr);
}
let syncingAll = false;
async function syncAll(opts) {
  if (syncingAll) return;
  const quiet = !!(opts && opts.quiet);
  const now = Date.now();
  const pending = state.ops.filter((o) => o.status === "pending" && !o.historical &&
    (quiet ? (o.nextRetryAt || 0) <= now : true));
  const corrections = (state.corrections || []).filter((c) => quiet ? (c.nextRetryAt || 0) <= now : true);
  if (!pending.length && !corrections.length) { if (!quiet) toast("مفيش عمليات أو تصحيحات مستنية المزامنة."); scheduleRetry(); return; }
  syncingAll = true;
  try { for (const op of pending) await syncOp(op, opts); for (const corr of corrections) await syncCorrection(corr); }
  finally { syncingAll = false; scheduleRetry(); }
}

/* ----- البيع والمنيو ----- */
let selectedItem = null, activeCat = "الكل";
const cats = ["الكل", ...new Set(DATA.menu.map((m) => m.cat))];
function selectSaleItem(item) {
  selectedItem = item; const f = $("#saleForm");
  f.item.value = item.name; f.price.value = item.price; if (!Number(f.qty.value)) f.qty.value = 1;
  $("#saleTitle").textContent = item.name + (item.note ? " — " + item.note : "");
  renderMenu(); updateSalePreview();
}
function renderQuickSale() {
  const ds = cairoDateString(), [a, b] = monthRange(ds.slice(0, 7));
  const top = topItems(state.ops, a, b, 6).map((t) => DATA.menu.find((m) => m.name === t.name)).filter(Boolean);
  const last = state.ops.find((o) => o.type === "sale" && !o.historical);
  const lastItem = last && DATA.menu.find((m) => m.name === last.itemName);
  const items = [...new Map([...(lastItem ? [lastItem] : []), ...top].map((m) => [m.id, m])).values()].slice(0, 7);
  $("#quickSale").innerHTML = items.length ? `<span class="quick-label">الأسرع:</span>` + items.map((m) =>
    `<button type="button" class="chip" data-quick="${m.id}">${lastItem && m.id === lastItem.id ? "آخر بيع: " : ""}${esc(m.name)}</button>`).join("") : "";
  document.querySelectorAll("[data-quick]").forEach((btn) => btn.addEventListener("click", () =>
    selectSaleItem(DATA.menu.find((m) => m.id === Number(btn.dataset.quick)))));
}
function renderMenu() {
  $("#catChips").innerHTML = cats.map((c) =>
    `<button type="button" class="chip ${c === activeCat ? "active" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`).join("");
  document.querySelectorAll("[data-cat]").forEach((b) => b.addEventListener("click", () => { activeCat = b.dataset.cat; renderMenu(); }));
  const q = ($("#menuSearch").value || "").trim();
  const items = DATA.menu.filter((m) => (activeCat === "الكل" || m.cat === activeCat) && (!q || m.name.includes(q)));
  $("#menuGrid").innerHTML = items.length ? items.map((m) =>
    `<button type="button" class="menu-item ${selectedItem && selectedItem.id === m.id ? "sel" : ""}" data-menu="${m.id}">
       <span>${esc(m.name)}</span><b>${fmt(m.price)}</b>${m.recipe.length ? "" : '<small>من غير ريسبي</small>'}</button>`).join("")
    : '<p class="empty">مفيش صنف بالاسم ده</p>';
  document.querySelectorAll("[data-menu]").forEach((b) => b.addEventListener("click", () =>
    selectSaleItem(DATA.menu.find((m) => m.id === Number(b.dataset.menu)))));
}
function updateSalePreview() {
  const f = $("#saleForm"), qty = Number(f.qty.value) || 1, price = Number(f.price.value) || 0;
  const ded = selectedItem && f.item.value === selectedItem.name ? deductionsFor(selectedItem, qty) : [];
  $("#salePreview").innerHTML = `الإجمالي: <b>${fmt(qty * price)}</b><br>هيتخصم من المخزون: ` +
    (ded.length ? ded.map((d) => `${esc(d.ing)} ${d.q}${d.unit ? " " + esc(d.unit) : ""}`).join(" + ") : "مفيش ريسبي للصنف ده، مش هيتخصم حاجة");
  const bar = $("#saleBar");
  if (selectedItem && f.item.value === selectedItem.name) {
    bar.hidden = false; $("#saleBarName").textContent = selectedItem.name;
    $("#saleBarQty").textContent = qty; $("#saleBarTotal").textContent = fmt(qty * price);
  } else bar.hidden = true;
}
$("#menuSearch").addEventListener("input", renderMenu);
$("#saleForm").addEventListener("input", updateSalePreview);
$("#saleBarMinus").addEventListener("click", () => { const f = $("#saleForm"); f.qty.value = Math.max(1, (Number(f.qty.value) || 1) - 1); updateSalePreview(); });
$("#saleBarPlus").addEventListener("click", () => { const f = $("#saleForm"); f.qty.value = (Number(f.qty.value) || 1) + 1; updateSalePreview(); });
$("#saleBarConfirm").addEventListener("click", () => $("#saleForm").requestSubmit());
$("#saleBarCancel").addEventListener("click", () => { selectedItem = null; $("#saleBar").hidden = true; renderMenu(); });
$("#saleForm").addEventListener("submit", (e) => {
  e.preventDefault(); const f = new FormData(e.target);
  const qty = Number(f.get("qty")) || 1, price = Number(f.get("price")) || 0;
  const item = selectedItem && f.get("item") === selectedItem.name ? selectedItem : null;
  const ded = deductionsFor(item, qty);
  stock = applyDeductions(stock, ded); saveStock();
  addOp("sale", { item: f.get("item"), qty, unitPrice: price, amount: qty * price, note: f.get("note"), deductions: ded });
  e.target.reset(); e.target.qty.value = 1; selectedItem = null; $("#saleTitle").textContent = "اختار صنف من فوق";
  renderMenu(); updateSalePreview();
});

/* ----- المصروف ----- */
function renderIngredients() {
  const cur = $("#ingredientSelect").value;
  $("#ingredientSelect").innerHTML = stock.map((s) => `<option>${esc(s.name)}</option>`).join("");
  if (cur) $("#ingredientSelect").value = cur;
  syncExpenseUnit();
}
function syncExpenseUnit() {
  const s = stock.find((x) => x.name === $("#ingredientSelect").value);
  const unit = $("#expenseForm").unit; unit.value = s && s.unit ? s.unit : ""; unit.readOnly = true;
}
function updateExpensePreview() {
  const kind = $("#expenseKind").value, isIng = kind === "ingredient";
  $("#ingWrap").style.display = isIng ? "" : "none";
  $("#ingQtyWrap").style.display = isIng ? "" : "none";
  const f = $("#expenseForm"), qty = Number(f.ingredientQty.value) || 0, amt = Number(f.amount.value) || 0;
  const ing = stock.find((x) => x.name === f.ingredient.value);
  $("#expensePreview").textContent = isIng
    ? (qty > 0 ? (ing && !ing.known ? `رصيد ${f.ingredient.value} مجهول، الشراء هيتسجل ويفضل محتاج جرد، وتكلفة الوحدة ${fmt(amt / qty)}` : `هيتزود مخزون ${f.ingredient.value} بـ${qty} ${f.unit.value}، وتكلفة الوحدة هتبقى ${fmt(amt / qty)}`) : "اكتب الكمية المشتراة عشان المخزون يتزود")
    : kind === "advance" ? "سلفة شخصية: تنقص الدرج، ومش بتتحسب مصروف كافيه" : "";
}
$("#expenseForm").addEventListener("input", updateExpensePreview);
$("#ingredientSelect").addEventListener("change", () => { syncExpenseUnit(); updateExpensePreview(); });
$("#expenseForm").addEventListener("submit", (e) => {
  e.preventDefault(); const f = new FormData(e.target), kind = f.get("kind");
  const qty = Number(f.get("ingredientQty")) || 0, amt = Number(f.get("amount")) || 0;
  if (kind === "ingredient" && qty <= 0) return toast("اكتب كمية الخامة المشتراة الأول");
  const ingStock = stock.find((x) => x.name === f.get("ingredient"));
  const lockedUnit = kind === "ingredient" && ingStock ? (ingStock.unit || "") : (f.get("unit") || "");
  if (kind === "ingredient") { stock = applyPurchase(stock, f.get("ingredient"), qty, amt); saveStock(); }
  addOp("expense", { kind, item: f.get("item"), amount: amt, note: f.get("note"),
    ingredient: kind === "ingredient" ? f.get("ingredient") : null,
    ingredientQty: kind === "ingredient" ? qty : null, unit: lockedUnit });
  e.target.reset(); renderIngredients(); updateExpensePreview();
});

/* ----- المخزون ----- */
let stockFilter = "all";
document.querySelectorAll("[data-stockfilter]").forEach((b) => b.addEventListener("click", () => { stockFilter = b.dataset.stockfilter; document.querySelectorAll("[data-stockfilter]").forEach((x) => x.classList.toggle("active", x === b)); render(); }));
$("#stockSearch").addEventListener("input", render);
function stockRow(s) {
  const low = s.known && s.qty != null && ((s.min != null && s.qty <= s.min) || s.qty <= 0);
  const badge = !s.known ? '<span class="badge failed">محتاج جرد</span>'
    : s.qty < 0 ? '<span class="badge failed">فرق سالب — محتاج تأكيد</span>'
    : low ? '<span class="badge pending">قرب يخلص</span>' : '<span class="badge synced">معروف</span>';
  return `<li><div><div>${esc(s.name)}</div>
    <div class="meta">الكمية: ${s.known && s.qty != null ? s.qty + (s.unit ? " " + esc(s.unit) : "") : "غير معروفة"}${s.min != null ? " · حد أدنى: " + s.min + (s.unit ? " " + esc(s.unit) : "") : ""}${s.cost != null ? " · تكلفة الوحدة: " + fmt(s.cost) : " · التكلفة غير معروفة"}</div>
    <div class="count-row"><input type="number" step="0.01" min="0" placeholder="جرد فعلي${s.unit ? " (" + esc(s.unit) + ")" : ""}" id="count-${esc(s.name)}">
    <button class="retry" data-count="${esc(s.name)}">ثبت الجرد</button></div>
    <div class="min-row"><input type="number" step="0.01" min="0" placeholder="حد أدنى للتنبيه" id="min-${esc(s.name)}" value="${s.min != null ? s.min : ""}">
    <button class="retry" data-min="${esc(s.name)}">ثبت الحد</button></div></div>${badge}</li>`;
}

/* ----- التقارير والإقفال ----- */
const monthRange = (ym) => { const [y, m] = ym.split("-").map(Number);
  return [ym + "-01T00:00:00", `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01T00:00:00`]; };
const dayRange = (d) => { const next = new Date(d + "T12:00:00"); next.setDate(next.getDate() + 1);
  return [d + "T00:00:00", next.toISOString().slice(0, 10) + "T00:00:00"]; };
function reportHTML(title, r) {
  return `<div class="panel"><h2>${title}</h2><table class="report">
    <tr><td>المبيعات</td><td>${fmt(r.sales)}</td></tr>
    <tr><td>شراء خامات</td><td>${fmt(r.purchases)}</td></tr>
    <tr><td>مصروف تشغيل</td><td>${fmt(r.operating)}</td></tr>
    <tr><td>ثابت شهري مسجل</td><td>${fmt(r.fixed)}</td></tr>
    <tr><td>سلف شخصية (منفصلة)</td><td>${fmt(r.advances)}</td></tr>
    <tr class="strong"><td>صافي قبل الثابت</td><td>${fmt(r.netBeforeFixed)}</td></tr>
    <tr class="strong"><td>صافي بعد الثابت المسجل</td><td>${fmt(r.netAfterFixed)}</td></tr>
    <tr class="strong"><td>حركة الدرج</td><td>${fmt(r.drawer)}</td></tr></table></div>`;
}
let reportFilter = "month";
document.querySelectorAll("[data-reportfilter]").forEach((btn) => btn.addEventListener("click", () => {
  reportFilter = btn.dataset.reportfilter;
  document.querySelectorAll("[data-reportfilter]").forEach((x) => x.classList.toggle("active", x === btn));
  renderReports(); renderDrawerCloses();
}));
function renderReports() {
  const ym = $("#reportMonth").value, day = $("#reportDay").value;
  const todayDs = cairoDateString();
  let html = "";
  if (reportFilter === "today") { const [a, b] = dayRange(todayDs); html += reportHTML("النهاردة " + todayDs, summarize(state.ops, a, b)); }
  else if (reportFilter === "since") { const [, b] = dayRange(todayDs); html += reportHTML("من 1/12 لحد النهاردة", summarize(state.ops, "2026-12-01T00:00:00", b)); }
  else if (reportFilter === "custom") {
    if (day) { const [a, b] = dayRange(day); html += reportHTML("يوم " + day, summarize(state.ops, a, b)); }
    if (ym) { const [a, b] = monthRange(ym); html += reportHTML("شهر " + ym, summarize(state.ops, a, b)); }
  } else if (ym) { const [a, b] = monthRange(ym); html += reportHTML("الشهر ده " + ym, summarize(state.ops, a, b)); }
  if (ym) { const [a, b] = monthRange(ym);
    $("#topItems").innerHTML = topItems(state.ops, a, b).map((t) =>
      `<li><div>${esc(t.name)}</div><div class="meta">${t.qty} مرة · ${fmt(t.amount)}</div></li>`).join("") || '<li class="empty">مفيش مبيعات</li>'; }
  $("#reportBox").innerHTML = html;
}
$("#reportMonth").addEventListener("change", renderReports);
$("#reportDay").addEventListener("change", renderReports);

function closeCSV(ym) {
  const [a, b] = monthRange(ym), r = summarize(state.ops, a, b);
  const q = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const rows = [["إقفال شهر", ym], [], ["الملخص", "جنيه"],
    ["المبيعات", r.sales], ["شراء خامات", r.purchases], ["مصروف تشغيل", r.operating],
    ["ثابت شهري مسجل", r.fixed], ["سلف شخصية منفصلة", r.advances],
    ["صافي قبل الثابت", r.netBeforeFixed], ["صافي بعد الثابت المسجل", r.netAfterFixed], ["حركة الدرج", r.drawer],
    ["قيمة المخزون المعروف التكلفة", Math.round(stockValue(stock) * 100) / 100],
    ["مكونات محتاجة جرد", stock.filter((s) => !s.known).length], [],
    ["يوم بيوم", "مبيعات", "خامات", "تشغيل", "سلف", "درج"]];
  const [y, m] = ym.split("-").map(Number), days = new Date(y, m, 0).getDate();
  for (let d = 1; d <= days; d++) {
    const ds = `${ym}-${String(d).padStart(2, "0")}`, [da, db] = dayRange(ds), dr = summarize(state.ops, da, db);
    if (dr.count) rows.push([ds, dr.sales, dr.purchases, dr.operating, dr.advances, dr.drawer]);
  }
  rows.push([], ["المبيعات", "الصنف", "الكمية", "المبلغ"]);
  state.ops.filter((o) => o.type === "sale" && businessDate(o) >= a.slice(0, 10) && businessDate(o) < b.slice(0, 10))
    .forEach((o) => rows.push([businessDate(o), o.itemName, o.qty, o.amountPiasters / 100]));
  rows.push([], ["المصاريف والسلف", "البيان", "النوع", "المبلغ"]);
  const kindAr = { ingredient: "شراء خامة", operating: "تشغيل", advance: "سلفة شخصية", fixed: "ثابت" };
  state.ops.filter((o) => o.type === "expense" && businessDate(o) >= a.slice(0, 10) && businessDate(o) < b.slice(0, 10))
    .forEach((o) => rows.push([businessDate(o), o.itemName, kindAr[o.kind] || o.kind, o.amountPiasters / 100]));
  rows.push([], ["الجرد", "الكمية", "تكلفة الوحدة", "الحالة"]);
  stock.forEach((s) => rows.push([s.name, s.known ? s.qty : "", s.cost ?? "", s.known ? "معروف" : "محتاج جرد"]));
  return "\ufeff" + rows.map((r2) => r2.map(q).join(",")).join("\r\n");
}
function pendingSyncCount() {
  return state.ops.filter((o) => o.status !== "synced" && !o.historical).length + (state.corrections || []).length;
}
function confirmCloseWithPending() {
  const n = pendingSyncCount();
  return !n || confirm(`في ${n} عملية/تصحيح لسه ما وصلش الشيت. الإقفال هيطلع من بيانات الموبايل الحالية. أكمل؟`);
}
$("#closeDownloadBtn").addEventListener("click", () => {
  const ym = $("#reportMonth").value; if (!ym) return toast("اختار الشهر الأول"); if (!confirmCloseWithPending()) return;
  const blob = new Blob([closeCSV(ym)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = `إقفال-شوت-${ym}.csv`; a.click(); URL.revokeObjectURL(a.href);
  toast("نزل ملف إقفال الشهر، ابعته لمستر وليد");
});
$("#closeShareBtn").addEventListener("click", async () => {
  const ym = $("#reportMonth").value; if (!ym) return toast("اختار الشهر الأول"); if (!confirmCloseWithPending()) return;
  const [a, b] = monthRange(ym), r = summarize(state.ops, a, b);
  const text = `إقفال شوت ${ym}\nالمبيعات: ${fmt(r.sales)}\nشراء خامات: ${fmt(r.purchases)}\nتشغيل: ${fmt(r.operating)}\nثابت مسجل: ${fmt(r.fixed)}\nسلف منفصلة: ${fmt(r.advances)}\nصافي بعد الثابت: ${fmt(r.netAfterFixed)}\nحركة الدرج: ${fmt(r.drawer)}`;
  if (navigator.share) { try { await navigator.share({ title: "إقفال شوت " + ym, text }); } catch (e) {} }
  else { await navigator.clipboard.writeText(text).catch(() => {}); toast("اتنسخ ملخص الإقفال"); }
});

/* ----- العرض العام ----- */
const statusLabel = { pending: "مستنية النت، محفوظة على موبايلك", synced: "وصلت الشيت", failed: "الخدمة رفضت — راجع الإعداد" };
const kindAr = { ingredient: "شراء خامة", operating: "تشغيل", advance: "سلفة شخصية", fixed: "ثابت" };
function opRow(op) {
  const li = document.createElement("li");
  const when = new Date(op.occurredAt).toLocaleString("ar-EG");
  const label = op.type === "sale" ? "بيع" : (kindAr[op.kind] || "مصروف");
  const qtyTxt = op.displayQty ? op.displayQty
    : (op.qty || 1) + (op.type === "expense" && op.kind === "ingredient" && op.unit ? " " + op.unit : "");
  const unitTxt = op.type === "expense" && op.kind === "ingredient" && op.unitPricePiasters
    ? ` (سعر الوحدة ${fmt(op.unitPricePiasters / 100)})` : "";
  li.innerHTML = `<div><div>${label}: ${esc(op.itemName)} × ${esc(qtyTxt)} — ${fmt(op.amountPiasters / 100)}${unitTxt}</div>
    <div class="meta">${when}${op.historical ? " · تاريخي من الشيت" : ""}${op.attempts ? " · محاولات: " + op.attempts : ""}${op.lastError ? " · " + esc(op.lastError) : ""}</div></div>
    <div style="display:grid;gap:6px;justify-items:end"><span class="badge ${op.status}">${statusLabel[op.status]}</span>
    ${op.localCorrection ? '<span class="badge failed">اتعدلت محليًا — صحح الشيت</span>' : ""}
    <div class="op-actions">
    ${op.status !== "synced" ? `<button class="retry" data-retry="${op.operationId}">إعادة</button>` : ""}
    ${!op.historical ? `<button class="retry" data-edit="${op.operationId}">تعديل</button><button class="retry danger" data-delete="${op.operationId}">حذف</button>` : ""}
    </div></div>`;
  return li;
}
function render() {
  const today = new Date(), ds = cairoDateString(today), ymNow = ds.slice(0, 7);
  const [a, b] = dayRange(ds), r = summarize(state.ops, a, b);
  const [ma, mb] = monthRange(ymNow), mr = summarize(state.ops, ma, mb);
  const since = summarize(state.ops, "2026-12-01T00:00:00", b);
  const fixedEntries = (DATA.fixed || []).filter((f) => f.month === ymNow);
  const fixedTotal = fixedEntries.reduce((x, f) => x + f.amount, 0);
  const fixedDue = Math.max(fixedTotal, mr.fixed);
  $("#todayLabel").textContent = today.toLocaleDateString("ar-EG", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("#drawerBalance").textContent = fmt(since.drawer);
  const pct = fixedTotal > 0 ? Math.min(100, Math.round(mr.sales / fixedTotal * 100)) : 0;
  $("#monthProgressBar").style.width = pct + "%";
  $("#monthProgressLabel").textContent = `مبيعات الشهر ${fmt(mr.sales)} من الثابت ${fmt(fixedTotal)} (${pct}%)`;
  $("#sumSalesToday").textContent = fmt(r.sales);
  $("#sumSalesMonth").textContent = fmt(mr.sales);
  $("#sumPurchases").textContent = fmt(mr.purchases);
  $("#sumOperating").textContent = fmt(mr.operating);
  $("#sumAdvances").textContent = fmt(mr.advances);
  $("#sumNetAfterFixed").textContent = fmt(mr.sales - mr.purchases - mr.operating - fixedDue);
  const hospitality = state.ops.filter((o) => o.occurredAt >= ma && o.occurredAt < mb && (o.note || "").includes("ضيافة"))
    .reduce((x, o) => x + o.amountPiasters, 0) / 100;
  $("#hospitalityLine").textContent = hospitality > 0 ? `منها ضيافة كوكيز ترحيبية: ${fmt(hospitality)}` : "";
  const pending = pendingSyncCount(); const correctionCount = (state.corrections || []).length;
  const unknown = stock.filter((s) => !s.known).length;
  const lowItems = lowStockItems(stock).filter((s) => s.qty >= 0); const low = lowItems.length;
  const attention = [];
  if (pending) attention.push({ text: `${pending} عملية/تصحيح مستني يوصل الشيت، محفوظ على موبايلك وهيتزامن لوحده`, tab: "queue", badge: "مزامنة" });
  if (!localStorage.getItem(ENDPOINT_KEY)) attention.push({ text: "المزامنة لسه مش مربوطة على الجهاز ده", tab: "queue", badge: "ربط" });
  if (!state.ops.length) attention.push({ text: "جهاز جديد أو بيانات فاضية: استرجع نسخة JSON من طابور المزامنة أو ابدأ بجرد فعلي", tab: "queue", badge: "استرجاع" });
  const negItems = negativeStockItems(stock);
  if (negItems.length) attention.push({ text: `فروق سالبة محتاجة تأكيدك: ${negItems.map((s) => s.name + " (" + s.qty + (s.unit ? " " + s.unit : "") + ")").join("، ")}`, tab: "stock", badge: "فرق" });
  for (const alert of (DATA.stockAlerts || [])) attention.push({ text: alert, tab: "stock", badge: "تأكيد" });
  if (unknown) attention.push({ text: `${unknown} مكوّن محتاج جرد فعلي`, tab: "stock", badge: "جرد" });
  if (low) attention.push({ text: `قرب يخلص: ${lowItems.slice(0, 5).map((s) => s.name + " (" + s.qty + (s.unit ? " " + s.unit : "") + ")").join("، ")}${low > 5 ? " و" + (low - 5) + " غيرهم" : ""}`, tab: "stock", badge: "ناقص" });
  $("#attentionList").innerHTML = attention.length ? attention.map((x) =>
    `<li><button type="button" class="attention-btn" data-goto="${x.tab}"><span>${esc(x.text)}</span><span class="badge pending">${esc(x.badge)}</span></button></li>`).join("")
    : '<li class="empty">مفيش حاجة محتاجة انتباهك دلوقتي</li>';
  document.querySelectorAll("#attentionList [data-goto]").forEach((btn) => btn.addEventListener("click", () => goTab(btn.dataset.goto)));
  $("#syncPill").textContent = localStorage.getItem(ENDPOINT_KEY)
    ? (pending ? `المزامنة: ${pending} مستني${correctionCount ? " منهم " + correctionCount + " تصحيح" : ""}` : "المزامنة: الكل وصل") : "المزامنة: غير مربوطة";
  const recent = $("#recentOps"); recent.innerHTML = state.ops.length ? "" : '<li class="empty">مفيش عمليات لسه</li>';
  state.ops.slice(0, 10).forEach((op) => recent.appendChild(opRow(op)));
  const queue = $("#queueOps");
  const qops = state.ops.filter((o) => !o.historical);
  queue.innerHTML = qops.length ? "" : '<li class="empty">الطابور فاضي</li>';
  qops.forEach((op) => queue.appendChild(opRow(op)));
  for (const corr of (state.corrections || [])) {
    const li = document.createElement("li");
    li.innerHTML = `<div><div>${corr.action === "delete" ? "حذف" : "تعديل"} مستني يوصل الشيت: ${esc(corr.op.itemName)} — ${fmt(corr.op.amountPiasters / 100)}</div>
      <div class="meta">${esc(corr.lastError || "")}${corr.attempts ? " · محاولات: " + corr.attempts : ""}</div></div>
      <span class="badge pending">تصحيح مستني</span>`;
    queue.appendChild(li);
  }
  document.querySelectorAll("[data-retry]").forEach((btn) => btn.addEventListener("click", () => {
    const op = state.ops.find((o) => o.operationId === btn.dataset.retry); if (op) { op.status = "pending"; op.nextRetryAt = 0; syncOp(op); }
  }));

  renderQuickSale(); renderStockAndReports();
  bindOpActions(document);
}
let currentDetailKind = null;
function bindOpActions(root) {
  root.querySelectorAll("[data-edit]").forEach((btn) => { if (btn.dataset.bound) return; btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
    const op = state.ops.find((o) => o.operationId === btn.dataset.edit); if (!op) return;
    const wasSynced = op.status === "synced" || (op.attempts || 0) > 0;
    if (wasSynced && !confirm("العملية دي وصلت الشيت أو ممكن تكون وصلته. هنعدلها هنا ونبعت التعديل للشيت. أكمل؟")) return;
    const itemName = prompt("اسم الصنف/البيان", op.itemName); if (itemName == null || !itemName.trim()) return;
    let qty = op.qty || 1, ingredientQty = op.ingredientQty, unitPrice = null, discount = null, amount;
    if (op.type === "sale") {
      const v = prompt("الكمية", qty); if (v == null) return; qty = Number(v) || qty;
      const curPrice = op.unitPricePiasters != null ? op.unitPricePiasters / 100
        : (op.qty ? op.amountPiasters / 100 / op.qty : op.amountPiasters / 100);
      const pv = prompt("سعر الوحدة (جنيه)", curPrice); if (pv == null) return;
      unitPrice = Number(pv); if (isNaN(unitPrice) || unitPrice < 0) return toast("اكتب سعر صح");
      const curDisc = op.discountPiasters ? op.discountPiasters / 100
        : Math.max(0, Math.round((curPrice * (op.qty || 1) - op.amountPiasters / 100) * 100) / 100);
      const dv = prompt("خصم إجمالي على العملية (جنيه، 0 لو مفيش)", curDisc); if (dv == null) return;
      discount = Number(dv); if (isNaN(discount) || discount < 0) return toast("اكتب خصم صح");
      amount = Math.round((qty * unitPrice - discount) * 100) / 100;
      if (amount < 0) return toast("الخصم أكبر من الإجمالي");
    } else {
      if (op.kind === "ingredient") { const v = prompt("كمية الخامة المشتراة", ingredientQty || ""); if (v == null) return; ingredientQty = Number(v) || ingredientQty; }
      const amtV = prompt("المبلغ الإجمالي (جنيه)", op.amountPiasters / 100); if (amtV == null) return;
      amount = Number(amtV); if (isNaN(amount) || amount < 0) return toast("اكتب مبلغ صح");
    }
    const res = editOp(state.ops, stock, op.operationId,
      { itemName: itemName.trim(), qty, amount, ingredientQty, unitPrice, discount }, DATA.menu);
    if (!res) return;
    state.ops = res.ops; stock = res.stock; save(); saveStock(); render();
    toast(res.wasSynced ? "اتعدلت على موبايلك. فاضل تصحيحها في الشيت." : "اتعدلت، وهتتزامن بالجديد.");
    if (!res.wasSynced) syncOp(res.op); else queueCorrection(res.op, "update");
    if (currentDetailKind) openDetail(currentDetailKind);
    });
  });
  root.querySelectorAll("[data-delete]").forEach((btn) => { if (btn.dataset.bound) return; btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
    const op = state.ops.find((o) => o.operationId === btn.dataset.delete); if (!op) return;
    const wasSynced = op.status === "synced" || (op.attempts || 0) > 0;
    const msg = wasSynced
      ? "العملية دي وصلت الشيت أو ممكن تكون وصلته. هنحذفها هنا ونبعت الحذف للشيت. أحذف؟"
      : "أحذف العملية دي؟ أثرها على المخزون والدرج هيتعكس.";
    if (!confirm(msg)) return;
    const res = deleteOp(state.ops, stock, op.operationId); if (!res) return;
    state.ops = res.ops; stock = res.stock; save(); saveStock(); render();
    toast(res.wasSynced ? "اتحذفت من موبايلك. فاضل تصحيحها في الشيت." : "اتحذفت واتعكس أثرها.");
    if (res.wasSynced) queueCorrection(res.op, "delete");
    if (currentDetailKind) openDetail(currentDetailKind);
    });
  });
}
function renderStockAndReports() {
  const unknown = stock.filter((s) => !s.known).length;
  document.querySelectorAll("[data-min]").forEach((btn) => btn.addEventListener("click", () => {
    const input = document.getElementById("min-" + btn.dataset.min);
    const s = stock.find((x) => x.name === btn.dataset.min); if (!s) return;
    if (input.value === "") { s.min = null; saveStock(); render(); return toast("اتشال الحد الأدنى لـ" + s.name); }
    const v = Number(input.value); if (isNaN(v) || v < 0) return toast("اكتب حد أدنى صح");
    s.min = v; saveStock(); render(); toast(`حد تنبيه ${s.name}: ${v}${s.unit ? " " + s.unit : ""}`);
  }));
  $("#stockValue").textContent = fmt(stockValue(stock));
  $("#stockUnknown").textContent = unknown;
  $("#stockNote").textContent = DATA.stockNote || "";
  const sq = ($("#stockSearch").value || "").trim();
  const list = stock.filter((s) => (!sq || s.name.includes(sq)) &&
    (stockFilter === "all" || (stockFilter === "unknown" ? !s.known
      : stockFilter === "known" ? s.known
      : s.known && s.qty != null && ((s.min != null && s.qty <= s.min) || s.qty <= 0))));
  $("#stockList").innerHTML = list.length ? list.map(stockRow).join("") : '<li class="empty">مفيش مكونات مطابقة</li>';
  document.querySelectorAll("[data-count]").forEach((btn) => btn.addEventListener("click", () => {
    const input = document.getElementById("count-" + btn.dataset.count);
    const v = Number(input.value); if (input.value === "" || isNaN(v) || v < 0) return toast("اكتب كمية الجرد الأول");
    const s = stock.find((x) => x.name === btn.dataset.count);
    s.qty = v; s.known = true; saveStock(); render(); toast(`اتثبت جرد ${s.name}: ${v}`);
  }));
  renderReports(); renderDrawerCloses();
}

function renderDrawerCloses() {
  const box = $("#drawerCloses"); if (!box) return;
  const list = (state.drawerCloses || []).slice().reverse();
  box.innerHTML = list.length ? list.map((c) => {
    const diffTxt = c.diff === 0 ? "مظبوط" : c.diff < 0 ? `عجز ${fmt(-c.diff)}` : `زيادة ${fmt(c.diff)}`;
    const cls = c.diff < 0 ? "diff-neg" : c.diff > 0 ? "diff-pos" : "";
    return `<li><div><div>إقفال ${esc(c.date)}</div><div class="meta">المعدود: ${fmt(c.counted)} · المسجل: ${fmt(c.expected)} · <span class="${cls}">${diffTxt}</span></div></div></li>`;
  }).join("") : '<li class="empty">لسه مفيش إقفال درج</li>';
}
$("#drawerCloseBtn").addEventListener("click", () => {
  const v = Number($("#drawerCounted").value);
  if ($("#drawerCounted").value === "" || isNaN(v) || v < 0) return toast("اكتب الكاش المعدود الأول");
  const ds = cairoDateString();
  const [, b] = dayRange(ds);
  const expected = summarize(state.ops, "2026-12-01T00:00:00", b).drawer;
  const entry = drawerCloseEntry(ds, v, expected);
  state.drawerCloses = upsertDrawerClose(state.drawerCloses, entry);
  save(); render();
  toast(entry.diff === 0 ? "الدرج مظبوط على المسجل" : entry.diff < 0 ? `في عجز ${fmt(-entry.diff)} عن المسجل` : `في زيادة ${fmt(entry.diff)} عن المسجل`);
});
/* ----- تفصيل كروت الرئيسية ----- */
function openDetail(kind) {
  currentDetailKind = kind;
  const ds = new Date().toISOString().slice(0, 10), ymNow = ds.slice(0, 7);
  const [todayFrom, todayTo] = dayRange(ds), [monthFrom, monthTo] = monthRange(ymNow);
  const fixedEntries = (DATA.fixed || []).filter((f) => f.month === ymNow);
  const entries = fixedEntries;
  const fixedTotal = entries.reduce((x, f) => x + f.amount, 0);
  const d = detailFor(kind, state.ops, { todayFrom, todayTo, monthFrom, monthTo, fixedEntries: entries, fixedTotal });
  $("#detailTitle").textContent = d.title;
  $("#detailList").innerHTML = d.rows.length ? d.rows.map((r) => {
    const when = r.date ? new Date(r.date + "T12:00:00").toLocaleDateString("ar-EG", { day: "numeric", month: "numeric" }) : "";
    const disc = r.discount ? " · خصم " + fmt(r.discount) : "";
    const actions = r.operationId && !r.historical
      ? `<div class="op-actions"><button class="retry" data-edit="${r.operationId}">تعديل</button><button class="retry danger" data-delete="${r.operationId}">حذف</button></div>` : "";
    return `<li><div><div>${esc(r.item)}${r.qty !== "" ? " × " + esc(r.qty) : ""}</div>
      <div class="meta">${when}${r.unitPrice ? " · سعر الوحدة " + fmt(r.unitPrice) : ""}${disc}${r.note ? " · " + esc(r.note) : ""}</div></div>
      <div style="display:grid;gap:6px;justify-items:end"><strong class="${r.amount < 0 ? "diff-neg" : ""}">${fmt(r.amount)}</strong>${actions}</div></li>`;
  }).join("") : '<li class="empty">مفيش عمليات في الفترة دي</li>';
  $("#detailTotal").innerHTML = `<span>المجموع</span><strong class="${d.total < 0 ? "diff-neg" : ""}">${fmt(d.total)}</strong>`;
  bindOpActions($("#detailList"));
  goTab("detail");
}
document.querySelectorAll("[data-detail]").forEach((btn) => btn.addEventListener("click", () => openDetail(btn.dataset.detail)));
$("#detailBack").addEventListener("click", () => { currentDetailKind = null; goTab("summary"); });
function goTab(name) {
  document.querySelectorAll(".bottomnav button").forEach((x) => x.classList.toggle("active", x.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
  window.scrollTo(0, 0);
}
document.querySelectorAll(".bottomnav button").forEach((btn) => btn.addEventListener("click", () => goTab(btn.dataset.tab)));
document.querySelectorAll(".actions [data-goto]").forEach((btn) => btn.addEventListener("click", () => goTab(btn.dataset.goto)));
$("#syncPill").addEventListener("click", () => goTab("queue"));
document.querySelectorAll("[data-kind]").forEach((btn) => btn.addEventListener("click", () => {
  $("#expenseKind").value = btn.dataset.kind;
  document.querySelectorAll("[data-kind]").forEach((x) => x.classList.toggle("active", x === btn));
  updateExpensePreview();
}));
$("#retryAllBtn").addEventListener("click", syncAll);
$("#retryAllBtn2").addEventListener("click", syncAll);
$("#backupDownloadBtn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(makeBackup(state, stock), null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = `نسخة-شوت-احتياطية-${cairoDateString()}.json`; a.click(); URL.revokeObjectURL(a.href);
  toast("نزلت نسخة احتياطية كاملة من غير سر المزامنة");
});
$("#backupRestoreInput").addEventListener("change", async (e) => {
  const file = e.target.files[0]; e.target.value = ""; if (!file) return;
  try {
    const backup = validateBackup(JSON.parse(await file.text()));
    if (!confirm(`استرجاع نسخة ${backup.exportedAt || ""}؟ هتستبدل بيانات الموبايل الحالية.`)) return;
    state = backup.state; stock = backup.stock;
    if (!Array.isArray(state.corrections)) state.corrections = [];
    if (!Array.isArray(state.drawerCloses)) state.drawerCloses = [];
    save(); saveStock(); renderMenu(); renderIngredients(); render(); syncAll({ quiet: true });
    toast("اتسترجعت النسخة الاحتياطية");
  } catch (err) { toast(err.message || "ملف النسخة مش صالح"); }
});
$("#saveEndpointBtn").addEventListener("click", () => {
  const v = $("#endpointInput").value.trim();
  if (v) localStorage.setItem(ENDPOINT_KEY, v); else localStorage.removeItem(ENDPOINT_KEY);
  const tk = $("#tokenInput").value.trim(); if (tk) localStorage.setItem(TOKEN_KEY, tk);
  render(); toast(v ? "اتحفظ رابط المزامنة على الجهاز." : "اتشال رابط المزامنة.");
});
$("#endpointInput").value = localStorage.getItem(ENDPOINT_KEY) || "";
const now = new Date();
$("#reportMonth").value = cairoDateString(now).slice(0, 7);
$("#reportDay").value = cairoDateString(now);
renderMenu(); renderIngredients(); updateExpensePreview(); render();
window.addEventListener("online", () => { for (const o of state.ops) o.nextRetryAt = 0; syncAll({ quiet: true }); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) syncAll({ quiet: true }); });
window.addEventListener("pageshow", () => syncAll({ quiet: true }));
window.addEventListener("focus", () => syncAll({ quiet: true }));
setInterval(() => syncAll({ quiet: true }), 30000);
scheduleRetry(); syncAll({ quiet: true });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js?v=10").catch(() => {});
}
