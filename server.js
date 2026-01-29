const path = require("path");
const fs = require("fs");
const express = require("express");
const cookieSession = require("cookie-session");
const multer = require("multer");
const { nanoid } = require("nanoid");

const { readDb, writeDb } = require("./src/db");
const { hashPassword, verifyPassword } = require("./src/auth");
const { aiExtractInvoice } = require("./src/ai");
const { localExtractInvoice } = require("./src/local_extract");
const {
  csvEscape,
  formatDateInputValue,
  parseISODateOnly,
  requireAuth,
  requireWorkspaceMember,
  parseListTextarea,
  workspaceLists,
  workspacePlanLimits,
  countInvoicesForMonth,
  ensureDir,
  normalizeEmail
} = require("./src/utils");

const app = express();

const DATA_DIR = path.join(__dirname, "data");
const UPLOADS_DIR = path.join(__dirname, "uploads");

ensureDir(DATA_DIR);
ensureDir(UPLOADS_DIR);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.use(
  cookieSession({
    name: "session",
    keys: [process.env.SESSION_SECRET || "dev-session-secret"],
    httpOnly: true,
    sameSite: "lax",
    secure: false
  })
);

app.use((req, res, next) => {
  const db = readDb();
  const userId = req.session && req.session.userId;
  const user = userId ? db.users.find((u) => u.id === userId) : null;
  res.locals.currentUser = user || null;
  next();
});

app.use((req, res, next) => {
  res.locals.flash = req.session && req.session.flash ? req.session.flash : null;
  if (req.session) req.session.flash = null;
  next();
});

app.use((req, res, next) => {
  const user = res.locals.currentUser;
  if (!user) return next();
  if (user.tutorialCompletedAt) return next();

  const pathOnly = req.path || "";
  const allowed =
    pathOnly === "/tutorial" ||
    pathOnly === "/tutorial/complete" ||
    pathOnly === "/logout" ||
    pathOnly === "/login" ||
    pathOnly === "/register";
  if (allowed) return next();

  const nextUrl = encodeURIComponent(req.originalUrl || "/app");
  res.redirect(`/tutorial?next=${nextUrl}`);
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "");
    cb(null, `${nanoid()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const mimetype = String(file.mimetype || "").toLowerCase();
    const ext = path.extname(file.originalname || "").toLowerCase();
    const isPdf = mimetype === "application/pdf" || ext === ".pdf";
    const isImage = mimetype.startsWith("image/");
    if (isPdf || isImage) return cb(null, true);
    cb(new Error("Formato no soportado. Subí PDF o imagen."));
  }
});

app.get("/", (req, res) => {
  if (res.locals.currentUser) return res.redirect("/app");
  res.redirect("/login");
});

app.get("/register", (req, res) => {
  if (res.locals.currentUser) return res.redirect("/app");
  res.render("auth/register", { error: null, values: { email: "" } });
});

app.post("/register", (req, res) => {
  const email = normalizeEmail(req.body.email || "");
  const password = String(req.body.password || "");
  if (!email || !password || password.length < 6) {
    return res.status(400).render("auth/register", {
      error: "Ingresá un email válido y una contraseña de 6+ caracteres.",
      values: { email }
    });
  }

  const db = readDb();
  const exists = db.users.some((u) => u.email === email);
  if (exists) {
    return res.status(400).render("auth/register", {
      error: "Ese email ya existe. Probá iniciar sesión.",
      values: { email }
    });
  }

  const user = {
    id: nanoid(),
    email,
    passwordHash: hashPassword(password),
    tutorialCompletedAt: null,
    createdAt: new Date().toISOString()
  };
  db.users.push(user);

  const workspace = {
    id: nanoid(),
    name: "Mi Workspace",
    ownerEmail: email,
    plan: "Free",
    countryDefault: "AR",
    currencyDefault: "ARS",
    active: true,
    createdAt: new Date().toISOString()
  };
  db.workspaces.push(workspace);
  db.members.push({
    id: nanoid(),
    workspaceId: workspace.id,
    email,
    role: "Owner",
    active: true,
    createdAt: new Date().toISOString()
  });

  writeDb(db);
  req.session.userId = user.id;
  res.redirect("/tutorial?next=%2Fapp");
});

app.get("/login", (req, res) => {
  if (res.locals.currentUser) return res.redirect("/app");
  res.render("auth/login", { error: null, values: { email: "" }, next: String(req.query.next || "") });
});

app.post("/login", (req, res) => {
  const email = normalizeEmail(req.body.email || "");
  const password = String(req.body.password || "");
  const nextUrl = String(req.body.next || "");

  const db = readDb();
  const user = db.users.find((u) => u.email === email);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(400).render("auth/login", {
      error: "Email o contraseña incorrectos.",
      values: { email },
      next: nextUrl
    });
  }

  req.session.userId = user.id;
  if (nextUrl && nextUrl.startsWith("/")) return res.redirect(nextUrl);
  res.redirect("/app");
});

app.post("/logout", (req, res) => {
  req.session = null;
  res.redirect("/login");
});

app.get("/tutorial", requireAuth, (req, res) => {
  const db = readDb();
  const email = res.locals.currentUser.email;
  const memberWorkspaceIds = db.members
    .filter((m) => m.email === email && m.active)
    .map((m) => m.workspaceId);
  const firstWorkspace = db.workspaces.find((w) => memberWorkspaceIds.includes(w.id) && w.active) || null;

  res.render("app/tutorial", { next: String(req.query.next || "/app"), firstWorkspace });
});

app.post("/tutorial/complete", requireAuth, (req, res) => {
  const db = readDb();
  const user = db.users.find((u) => u.id === req.session.userId);
  if (user) user.tutorialCompletedAt = new Date().toISOString();
  writeDb(db);
  const nextUrl = String(req.body.next || "/app");
  if (nextUrl && nextUrl.startsWith("/")) return res.redirect(nextUrl);
  res.redirect("/app");
});

app.get("/app", requireAuth, (req, res) => {
  const db = readDb();
  const email = res.locals.currentUser.email;

  const memberWorkspaceIds = db.members
    .filter((m) => m.email === email && m.active)
    .map((m) => m.workspaceId);

  const workspaces = db.workspaces.filter((w) => memberWorkspaceIds.includes(w.id) && w.active);

  res.render("app/index", { workspaces });
});

app.get("/workspaces/new", requireAuth, (req, res) => {
  res.render("app/workspaces_new", { error: null, values: { name: "", countryDefault: "AR", currencyDefault: "ARS" } });
});

app.post("/workspaces/new", requireAuth, (req, res) => {
  const name = String(req.body.name || "").trim();
  const countryDefault = req.body.countryDefault === "US" ? "US" : "AR";
  const currencyDefault = req.body.currencyDefault === "USD" ? "USD" : "ARS";
  if (!name) {
    return res.status(400).render("app/workspaces_new", {
      error: "Ingresá un nombre.",
      values: { name, countryDefault, currencyDefault }
    });
  }

  const db = readDb();
  const email = res.locals.currentUser.email;
  const workspace = {
    id: nanoid(),
    name,
    ownerEmail: email,
    plan: "Free",
    countryDefault,
    currencyDefault,
    active: true,
    createdAt: new Date().toISOString()
  };
  db.workspaces.push(workspace);
  db.members.push({
    id: nanoid(),
    workspaceId: workspace.id,
    email,
    role: "Owner",
    active: true,
    createdAt: new Date().toISOString()
  });
  writeDb(db);

  res.redirect(`/w/${workspace.id}/invoices`);
});

app.get("/w/:wid", requireAuth, (req, res) => {
  res.redirect(`/w/${req.params.wid}/invoices`);
});

app.get("/w/:wid/invoices", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);

  const status = String(req.query.status || "");
  const month = String(req.query.month || "");
  const country = String(req.query.country || "");
  const q = String(req.query.q || "").trim();

  let invoices = db.invoices.filter((inv) => inv.workspaceId === workspace.id);
  if (status) invoices = invoices.filter((inv) => inv.status === status);
  if (country) invoices = invoices.filter((inv) => inv.country === country);
  if (month) {
    invoices = invoices.filter((inv) => (inv.invoiceDate || "").startsWith(month));
  }
  if (q) {
    const qLower = q.toLowerCase();
    invoices = invoices.filter((inv) => {
      const hay = `${inv.vendor || ""} ${inv.docNumber || ""} ${inv.notes || ""}`.toLowerCase();
      return hay.includes(qLower);
    });
  }

  invoices.sort((a, b) => (b.invoiceDate || "").localeCompare(a.invoiceDate || ""));

  const summaryByCurrency = {};
  for (const inv of invoices) {
    const currencyKey = inv.currency || "UNK";
    if (!summaryByCurrency[currencyKey]) summaryByCurrency[currencyKey] = { count: 0, total: 0 };
    summaryByCurrency[currencyKey].count += 1;
    summaryByCurrency[currencyKey].total += Number(inv.total || 0) || 0;
  }

  res.render("app/invoices_list", { workspace, invoices, filters: { status, month, country, q }, summaryByCurrency });
});

app.get("/w/:wid/invoices/new", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const { categories, paymentMethods } = workspaceLists(workspace);
  const defaults = {
    country: workspace.countryDefault || "AR",
    currency: workspace.currencyDefault || "ARS",
    invoiceDate: formatDateInputValue(new Date()),
    docType: "Invoice",
    docNumber: "",
    category: "Other",
    paymentMethod: "Other"
  };
  res.render("app/invoices_new", { workspace, error: null, values: defaults, categories, paymentMethods });
});

app.post(
  "/w/:wid/invoices/new",
  requireAuth,
  requireWorkspaceMember,
  upload.single("uploadedFile"),
  (req, res) => {
    const db = readDb();
    const workspace = db.workspaces.find((w) => w.id === req.params.wid);
    const { categories, paymentMethods } = workspaceLists(workspace);
    const limits = workspacePlanLimits(workspace.plan);

    const now = new Date();
    const monthlyCount = countInvoicesForMonth(db, workspace.id, now);
    if (monthlyCount >= limits.invoicesPerMonth) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(403).render("app/invoices_new", {
        workspace,
        error: `Límite del plan alcanzado (${workspace.plan}: ${limits.invoicesPerMonth} facturas/mes).`,
        categories,
        paymentMethods,
        values: {
          vendor: String(req.body.vendor || ""),
          invoiceDate: String(req.body.invoiceDate || ""),
          country: String(req.body.country || workspace.countryDefault || "AR"),
          currency: String(req.body.currency || workspace.currencyDefault || "ARS"),
          docType: String(req.body.docType || "Invoice"),
          docNumber: String(req.body.docNumber || ""),
          total: String(req.body.total || ""),
          category: String(req.body.category || "Other"),
          paymentMethod: String(req.body.paymentMethod || "Other"),
          notes: String(req.body.notes || "")
        }
      });
    }

    const vendor = String(req.body.vendor || "").trim();
    const invoiceDate = parseISODateOnly(String(req.body.invoiceDate || ""));
    const country = req.body.country === "US" ? "US" : "AR";
    const currency = req.body.currency === "USD" ? "USD" : "ARS";
    const docType = String(req.body.docType || "Invoice");
    const docNumber = String(req.body.docNumber || "").trim();
    const total = Number(req.body.total || 0);
    const category = String(req.body.category || "Other");
    const paymentMethod = String(req.body.paymentMethod || "Other");
    const notes = String(req.body.notes || "");
    const createdByEmail = res.locals.currentUser.email;

    if (!req.file) {
      return res.status(400).render("app/invoices_new", {
        workspace,
        error: "Subí un archivo (PDF o imagen).",
        categories,
        paymentMethods,
        values: {
          vendor,
          invoiceDate: String(req.body.invoiceDate || ""),
          country,
          currency,
          docType,
          docNumber,
          total: String(req.body.total || ""),
          category,
          paymentMethod,
          notes
        }
      });
    }

    if (!vendor || !invoiceDate || !Number.isFinite(total) || total <= 0) {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).render("app/invoices_new", {
        workspace,
        error: "Completá proveedor, fecha y total (mayor a 0).",
        categories,
        paymentMethods,
        values: {
          vendor,
          invoiceDate: String(req.body.invoiceDate || ""),
          country,
          currency,
          docType,
          docNumber,
          total: String(req.body.total || ""),
          category,
          paymentMethod,
          notes
        }
      });
    }

    const invoice = {
      id: nanoid(),
      workspaceId: workspace.id,
      uploadedFileName: req.file.filename,
      uploadedFileOriginalName: req.file.originalname,
      vendor,
      invoiceDate,
      country,
      currency,
      docType,
      docNumber,
      subtotal: null,
      tax: null,
      total,
      category,
      paymentMethod,
      notes,
      status: "Draft",
      createdByEmail,
      createdAt: now.toISOString()
    };
    db.invoices.push(invoice);
    writeDb(db);

    res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
  }
);

app.get("/w/:wid/invoices/:id/edit", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const { categories, paymentMethods } = workspaceLists(workspace);
  const invoice = db.invoices.find((inv) => inv.id === req.params.id && inv.workspaceId === workspace.id);
  if (!invoice) return res.status(404).send("No encontrado");

  res.render("app/invoices_edit", {
    workspace,
    invoice,
    error: null,
    categories,
    paymentMethods,
    hasOpenAI: Boolean(process.env.OPENAI_API_KEY)
  });
});

app.post("/w/:wid/invoices/:id/ocr-extract", requireAuth, requireWorkspaceMember, async (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const invoice = db.invoices.find((inv) => inv.id === req.params.id && inv.workspaceId === workspace.id);
  if (!invoice) return res.status(404).send("No encontrado");

  const filePath = path.join(UPLOADS_DIR, invoice.uploadedFileName);
  if (!fs.existsSync(filePath)) {
    req.session.flash = { type: "error", message: "No encontré el archivo para analizar." };
    return res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
  }

  const result = await localExtractInvoice({
    filePath,
    originalName: invoice.uploadedFileOriginalName,
    countryHint: invoice.country || workspace.countryDefault || "AR",
    currencyHint: invoice.currency || workspace.currencyDefault || "ARS"
  });

  if (!result.ok) {
    req.session.flash = { type: "error", message: `OCR: ${result.error}` };
    return res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
  }

  const extracted = result.extracted || {};

  if ((!invoice.vendor || !String(invoice.vendor).trim()) && extracted.vendor) invoice.vendor = extracted.vendor;
  if ((!invoice.invoiceDate || !String(invoice.invoiceDate).trim()) && extracted.invoiceDate) invoice.invoiceDate = extracted.invoiceDate;
  if ((!invoice.total || Number(invoice.total) <= 0) && extracted.total) invoice.total = extracted.total;
  if ((!invoice.currency || !String(invoice.currency).trim()) && extracted.currency) invoice.currency = extracted.currency;
  if ((!invoice.country || !String(invoice.country).trim()) && extracted.country) invoice.country = extracted.country;
  if ((!invoice.docType || !String(invoice.docType).trim()) && extracted.docType) invoice.docType = extracted.docType;
  if ((!invoice.docNumber || !String(invoice.docNumber).trim()) && extracted.docNumber) invoice.docNumber = extracted.docNumber;
  if (invoice.subtotal == null && extracted.subtotal != null) invoice.subtotal = extracted.subtotal;
  if (invoice.tax == null && extracted.tax != null) invoice.tax = extracted.tax;

  invoice.ocr = {
    extractedAt: new Date().toISOString(),
    text: extracted.text
  };

  writeDb(db);
  req.session.flash = { type: "success", message: "Listo: OCR local autocompletó los campos (revisalos)." };
  res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
});

app.post("/w/:wid/invoices/:id/ai-extract", requireAuth, requireWorkspaceMember, async (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const invoice = db.invoices.find((inv) => inv.id === req.params.id && inv.workspaceId === workspace.id);
  if (!invoice) return res.status(404).send("No encontrado");

  const filePath = path.join(UPLOADS_DIR, invoice.uploadedFileName);
  if (!fs.existsSync(filePath)) {
    req.session.flash = { type: "error", message: "No encontré el archivo para analizar." };
    return res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
  }

  const result = await aiExtractInvoice({
    filePath,
    originalName: invoice.uploadedFileOriginalName,
    countryHint: invoice.country || workspace.countryDefault || "AR",
    currencyHint: invoice.currency || workspace.currencyDefault || "ARS"
  });

  if (!result.ok) {
    req.session.flash = { type: "error", message: `IA: ${result.error}` };
    return res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
  }

  const extracted = result.extracted || {};

  if ((!invoice.vendor || !String(invoice.vendor).trim()) && extracted.vendor) invoice.vendor = extracted.vendor;
  if ((!invoice.invoiceDate || !String(invoice.invoiceDate).trim()) && extracted.invoiceDate) invoice.invoiceDate = extracted.invoiceDate;
  if ((!invoice.total || Number(invoice.total) <= 0) && extracted.total) invoice.total = extracted.total;
  if ((!invoice.currency || !String(invoice.currency).trim()) && extracted.currency) invoice.currency = extracted.currency;
  if ((!invoice.country || !String(invoice.country).trim()) && extracted.country) invoice.country = extracted.country;
  if ((!invoice.docType || !String(invoice.docType).trim()) && extracted.docType) invoice.docType = extracted.docType;
  if ((!invoice.docNumber || !String(invoice.docNumber).trim()) && extracted.docNumber) invoice.docNumber = extracted.docNumber;
  if (invoice.subtotal == null && extracted.subtotal != null) invoice.subtotal = extracted.subtotal;
  if (invoice.tax == null && extracted.tax != null) invoice.tax = extracted.tax;

  invoice.ai = {
    provider: result.provider,
    model: result.model,
    extractedAt: new Date().toISOString(),
    raw: result.raw
  };

  writeDb(db);
  req.session.flash = { type: "success", message: "Listo: la IA autocompletó los campos (revisalos)." };
  res.redirect(`/w/${workspace.id}/invoices/${invoice.id}/edit`);
});

app.post(
  "/w/:wid/invoices/:id/edit",
  requireAuth,
  requireWorkspaceMember,
  upload.single("uploadedFile"),
  (req, res) => {
    const db = readDb();
    const workspace = db.workspaces.find((w) => w.id === req.params.wid);
    const { categories, paymentMethods } = workspaceLists(workspace);
    const invoice = db.invoices.find((inv) => inv.id === req.params.id && inv.workspaceId === workspace.id);
    if (!invoice) return res.status(404).send("No encontrado");

    const vendor = String(req.body.vendor || "").trim();
    const invoiceDate = parseISODateOnly(String(req.body.invoiceDate || ""));
    const country = req.body.country === "US" ? "US" : "AR";
    const currency = req.body.currency === "USD" ? "USD" : "ARS";
    const docType = String(req.body.docType || "Invoice");
    const docNumber = String(req.body.docNumber || "").trim();
    const subtotal = req.body.subtotal === "" ? null : Number(req.body.subtotal);
    const tax = req.body.tax === "" ? null : Number(req.body.tax);
    const total = Number(req.body.total || 0);
    const category = String(req.body.category || "Other");
    const paymentMethod = String(req.body.paymentMethod || "Other");
    const notes = String(req.body.notes || "");
    const status = String(req.body.status || invoice.status);

    if (!vendor || !invoiceDate || !Number.isFinite(total) || total <= 0) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).render("app/invoices_edit", {
        workspace,
        invoice: { ...invoice, vendor, invoiceDate, country, currency, docType, docNumber, subtotal, tax, total, category, paymentMethod, notes, status },
        categories,
        paymentMethods,
        hasOpenAI: Boolean(process.env.OPENAI_API_KEY),
        error: "Completá proveedor, fecha y total (mayor a 0)."
      });
    }

    invoice.vendor = vendor;
    invoice.invoiceDate = invoiceDate;
    invoice.country = country;
    invoice.currency = currency;
    invoice.docType = docType;
    invoice.docNumber = docNumber;
    invoice.subtotal = Number.isFinite(subtotal) ? subtotal : null;
    invoice.tax = Number.isFinite(tax) ? tax : null;
    invoice.total = total;
    invoice.category = category;
    invoice.paymentMethod = paymentMethod;
    invoice.notes = notes;
    invoice.status = ["Draft", "Ready", "Exported"].includes(status) ? status : invoice.status;

    if (req.file) {
      const oldPath = path.join(UPLOADS_DIR, invoice.uploadedFileName);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      invoice.uploadedFileName = req.file.filename;
      invoice.uploadedFileOriginalName = req.file.originalname;
    }

    writeDb(db);
    res.redirect(`/w/${workspace.id}/invoices`);
  }
);

app.post("/w/:wid/invoices/:id/delete", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const invoiceIndex = db.invoices.findIndex((inv) => inv.id === req.params.id && inv.workspaceId === workspace.id);
  if (invoiceIndex === -1) return res.status(404).send("No encontrado");
  const invoice = db.invoices[invoiceIndex];

  const filePath = path.join(UPLOADS_DIR, invoice.uploadedFileName);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

  db.invoices.splice(invoiceIndex, 1);
  writeDb(db);
  res.redirect(`/w/${workspace.id}/invoices`);
});

app.get("/w/:wid/invoices/:id/file", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const invoice = db.invoices.find((inv) => inv.id === req.params.id && inv.workspaceId === workspace.id);
  if (!invoice) return res.status(404).send("No encontrado");

  const filePath = path.join(UPLOADS_DIR, invoice.uploadedFileName);
  if (!fs.existsSync(filePath)) return res.status(404).send("Archivo no encontrado");
  res.download(filePath, invoice.uploadedFileOriginalName || "factura");
});

app.get("/w/:wid/export", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const today = new Date();
  const yyyy = today.getFullYear();
  const mm = String(today.getMonth() + 1).padStart(2, "0");
  const from = `${yyyy}-${mm}-01`;
  const to = formatDateInputValue(today);

  res.render("app/export", { workspace, error: null, values: { from, to, includeStatus: "Ready", markExported: "yes" } });
});

app.post("/w/:wid/export", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);

  const from = parseISODateOnly(String(req.body.from || ""));
  const to = parseISODateOnly(String(req.body.to || ""));
  const includeStatus = String(req.body.includeStatus || "Ready");
  const markExported = String(req.body.markExported || "yes") === "yes";

  if (!from || !to || from > to) {
    return res.status(400).render("app/export", {
      workspace,
      error: "Fechas inválidas.",
      values: { from: String(req.body.from || ""), to: String(req.body.to || ""), includeStatus, markExported: markExported ? "yes" : "no" }
    });
  }

  const invoices = db.invoices
    .filter((inv) => inv.workspaceId === workspace.id)
    .filter((inv) => inv.invoiceDate >= from && inv.invoiceDate <= to)
    .filter((inv) => (includeStatus ? inv.status === includeStatus : true))
    .sort((a, b) => (a.invoiceDate || "").localeCompare(b.invoiceDate || ""));

  const headers = [
    "date",
    "vendor",
    "country",
    "currency",
    "doc_type",
    "doc_number",
    "subtotal",
    "tax",
    "total",
    "category",
    "payment_method",
    "notes"
  ];

  const lines = [headers.join(",")];
  for (const inv of invoices) {
    lines.push(
      [
        inv.invoiceDate,
        inv.vendor,
        inv.country,
        inv.currency,
        inv.docType,
        inv.docNumber || "",
        inv.subtotal == null ? "" : String(inv.subtotal),
        inv.tax == null ? "" : String(inv.tax),
        String(inv.total),
        inv.category,
        inv.paymentMethod,
        inv.notes || ""
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  if (markExported) {
    for (const inv of invoices) inv.status = "Exported";
    writeDb(db);
  }

  const filename = `invoices_${workspace.name.replace(/[^a-z0-9]+/gi, "_")}_${from}_to_${to}.csv`;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(lines.join("\n"));
});

app.get("/w/:wid/settings", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const { categories, paymentMethods } = workspaceLists(workspace);

  const currentMember = db.members.find(
    (m) => m.workspaceId === workspace.id && m.email === res.locals.currentUser.email && m.active
  );
  if (!currentMember || currentMember.role !== "Owner") return res.status(403).send("No autorizado");

  res.render("app/settings", {
    workspace,
    error: null,
    values: {
      name: workspace.name,
      plan: workspace.plan,
      countryDefault: workspace.countryDefault || "AR",
      currencyDefault: workspace.currencyDefault || "ARS",
      categoriesText: categories.join("\n"),
      paymentMethodsText: paymentMethods.join("\n")
    }
  });
});

app.post("/w/:wid/settings", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const currentLists = workspaceLists(workspace);

  const currentMember = db.members.find(
    (m) => m.workspaceId === workspace.id && m.email === res.locals.currentUser.email && m.active
  );
  if (!currentMember || currentMember.role !== "Owner") return res.status(403).send("No autorizado");

  const name = String(req.body.name || "").trim();
  const plan = ["Free", "Solo", "Team"].includes(String(req.body.plan || "")) ? String(req.body.plan) : workspace.plan;
  const countryDefault = req.body.countryDefault === "US" ? "US" : "AR";
  const currencyDefault = req.body.currencyDefault === "USD" ? "USD" : "ARS";
  const categoriesInput = parseListTextarea(req.body.categoriesText || "");
  const paymentMethodsInput = parseListTextarea(req.body.paymentMethodsText || "");
  const categories = categoriesInput.length ? categoriesInput : currentLists.categories;
  const paymentMethods = paymentMethodsInput.length ? paymentMethodsInput : currentLists.paymentMethods;

  if (!name) {
    return res.status(400).render("app/settings", {
      workspace,
      error: "Ingresá un nombre.",
      values: {
        name,
        plan,
        countryDefault,
        currencyDefault,
        categoriesText: categoriesInput.join("\n"),
        paymentMethodsText: paymentMethodsInput.join("\n")
      }
    });
  }

  workspace.name = name;
  workspace.plan = plan;
  workspace.countryDefault = countryDefault;
  workspace.currencyDefault = currencyDefault;
  workspace.categories = categories;
  workspace.paymentMethods = paymentMethods;
  writeDb(db);

  res.redirect(`/w/${workspace.id}/invoices`);
});

app.get("/w/:wid/members", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);
  const members = db.members.filter((m) => m.workspaceId === workspace.id && m.active);
  const invites = db.invites.filter((i) => i.workspaceId === workspace.id && !i.acceptedAt);

  const currentMember = db.members.find(
    (m) => m.workspaceId === workspace.id && m.email === res.locals.currentUser.email && m.active
  );

  res.render("app/members", { workspace, members, invites, currentMember, error: null, values: { email: "", role: "Member" } });
});

app.post("/w/:wid/members/invite", requireAuth, requireWorkspaceMember, (req, res) => {
  const db = readDb();
  const workspace = db.workspaces.find((w) => w.id === req.params.wid);

  const currentMember = db.members.find(
    (m) => m.workspaceId === workspace.id && m.email === res.locals.currentUser.email && m.active
  );
  if (!currentMember || currentMember.role !== "Owner") return res.status(403).send("No autorizado");

  const email = normalizeEmail(req.body.email || "");
  const role = req.body.role === "Owner" ? "Owner" : "Member";

  const members = db.members.filter((m) => m.workspaceId === workspace.id && m.active);
  const limits = workspacePlanLimits(workspace.plan);
  if (members.length >= limits.membersMax) {
    const invites = db.invites.filter((i) => i.workspaceId === workspace.id && !i.acceptedAt);
    return res.status(403).render("app/members", {
      workspace,
      members,
      invites,
      currentMember,
      error: `Límite del plan alcanzado (${workspace.plan}: ${limits.membersMax} miembros).`,
      values: { email, role }
    });
  }

  if (!email) return res.redirect(`/w/${workspace.id}/members`);

  const exists = members.some((m) => m.email === email);
  if (exists) return res.redirect(`/w/${workspace.id}/members`);

  const invite = {
    id: nanoid(),
    token: nanoid(),
    workspaceId: workspace.id,
    email,
    role,
    createdAt: new Date().toISOString(),
    acceptedAt: null
  };
  db.invites.push(invite);
  writeDb(db);
  res.redirect(`/w/${workspace.id}/members`);
});

app.get("/invite/:token", requireAuth, (req, res) => {
  const db = readDb();
  const invite = db.invites.find((i) => i.token === req.params.token && !i.acceptedAt);
  if (!invite) return res.status(404).send("Invitación inválida o vencida.");

  const email = res.locals.currentUser.email;
  if (invite.email !== email) return res.status(403).send("Esta invitación no corresponde a tu email.");

  const workspace = db.workspaces.find((w) => w.id === invite.workspaceId);
  const exists = db.members.some((m) => m.workspaceId === workspace.id && m.email === email && m.active);
  if (!exists) {
    const limits = workspacePlanLimits(workspace.plan);
    const members = db.members.filter((m) => m.workspaceId === workspace.id && m.active);
    if (members.length >= limits.membersMax) return res.status(403).send("El workspace alcanzó el límite de miembros.");

    db.members.push({
      id: nanoid(),
      workspaceId: workspace.id,
      email,
      role: invite.role,
      active: true,
      createdAt: new Date().toISOString()
    });
  }

  invite.acceptedAt = new Date().toISOString();
  writeDb(db);

  res.redirect(`/w/${workspace.id}/invoices`);
});

app.use((err, req, res, next) => {
  if (err && err.code === "LIMIT_FILE_SIZE") {
    return res.status(400).send("El archivo es muy grande. Máximo 10MB.");
  }
  if (err && err.message) {
    return res.status(400).send(err.message);
  }
  next(err);
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  process.stdout.write(`Server running on http://localhost:${port}\n`);
});
