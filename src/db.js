const fs = require("fs");
const path = require("path");

const DB_PATH = path.join(__dirname, "..", "data", "db.json");

function defaultDb() {
  return { users: [], workspaces: [], members: [], invoices: [], invites: [] };
}

function readDb() {
  try {
    if (!fs.existsSync(DB_PATH)) return defaultDb();
    const raw = fs.readFileSync(DB_PATH, "utf8");
    if (!raw.trim()) return defaultDb();
    const parsed = JSON.parse(raw);
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
      members: Array.isArray(parsed.members) ? parsed.members : [],
      invoices: Array.isArray(parsed.invoices) ? parsed.invoices : [],
      invites: Array.isArray(parsed.invites) ? parsed.invites : []
    };
  } catch {
    return defaultDb();
  }
}

function writeDb(db) {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${DB_PATH}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
  fs.renameSync(tmp, DB_PATH);
}

module.exports = { readDb, writeDb };

