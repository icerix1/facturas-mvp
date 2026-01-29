const fs = require("fs");
const path = require("path");
const { readDb } = require("./db");

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
}

function requireAuth(req, res, next) {
  if (res.locals.currentUser) return next();
  const nextUrl = encodeURIComponent(req.originalUrl || "/app");
  res.redirect(`/login?next=${nextUrl}`);
}

function requireWorkspaceMember(req, res, next) {
  const db = readDb();
  const wid = req.params.wid;
  const workspace = db.workspaces.find((w) => w.id === wid && w.active);
  if (!workspace) return res.status(404).send("Workspace no encontrado");

  const email = res.locals.currentUser.email;
  const member = db.members.find((m) => m.workspaceId === wid && m.email === email && m.active);
  if (!member) return res.status(403).send("No autorizado");
  res.locals.currentWorkspace = workspace;
  res.locals.currentMember = member;
  next();
}

function parseISODateOnly(value) {
  const s = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  return s;
}

function formatDateInputValue(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function csvEscape(value) {
  const s = String(value == null ? "" : value);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function parseListTextarea(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function defaultCategories() {
  return ["Office", "Software", "Travel", "Meals", "Services", "Supplies", "Other"];
}

function defaultPaymentMethods() {
  return ["Cash", "Card", "Transfer", "Other"];
}

function workspaceLists(workspace) {
  const categories = Array.isArray(workspace.categories) && workspace.categories.length ? workspace.categories : defaultCategories();
  const paymentMethods =
    Array.isArray(workspace.paymentMethods) && workspace.paymentMethods.length ? workspace.paymentMethods : defaultPaymentMethods();
  return { categories, paymentMethods };
}

function workspacePlanLimits(plan) {
  if (plan === "Team") return { invoicesPerMonth: 1000, membersMax: 10 };
  if (plan === "Solo") return { invoicesPerMonth: 300, membersMax: 1 };
  return { invoicesPerMonth: 30, membersMax: 1 };
}

function countInvoicesForMonth(db, workspaceId, date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const prefix = `${yyyy}-${mm}-`;
  return db.invoices.filter((inv) => inv.workspaceId === workspaceId && (inv.createdAt || "").startsWith(prefix)).length;
}

module.exports = {
  normalizeEmail,
  ensureDir,
  requireAuth,
  requireWorkspaceMember,
  parseISODateOnly,
  formatDateInputValue,
  csvEscape,
  parseListTextarea,
  defaultCategories,
  defaultPaymentMethods,
  workspaceLists,
  workspacePlanLimits,
  countInvoicesForMonth
};
