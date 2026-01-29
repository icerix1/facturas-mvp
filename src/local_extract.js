const path = require("path");
const fs = require("fs");
const pdfParse = require("pdf-parse");
const { createWorker } = require("tesseract.js");

function normalizeWhitespace(text) {
  return String(text || "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseAmount(value) {
  if (value == null) return null;
  const s = String(value)
    .replace(/[^\d,.\-]/g, "")
    .trim();
  if (!s) return null;
  const normalized = s.includes(",") && !s.includes(".") ? s.replace(",", ".") : s.replace(/,/g, "");
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function parseISODate(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  const iso = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = s.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (dmy) {
    const dd = String(dmy[1]).padStart(2, "0");
    const mm = String(dmy[2]).padStart(2, "0");
    const yyyy = String(dmy[3]).length === 2 ? `20${dmy[3]}` : String(dmy[3]);
    return `${yyyy}-${mm}-${dd}`;
  }
  return "";
}

function detectCurrencyCountry(text, hints) {
  const t = text.toUpperCase();
  let currency = null;
  let country = null;

  if (/\bUSD\b|US\$|U\$S/.test(t)) currency = "USD";
  if (/\bARS\b|AR\$|\$\s*AR|\bPESOS\b/.test(t)) currency = "ARS";
  if (/\bCUIT\b|\bIVA\b|\bAFIP\b/.test(t)) country = "AR";
  if (/\bEIN\b|\bIRS\b|\bSALES TAX\b/.test(t)) country = "US";

  if (!currency && hints && hints.currencyHint) currency = hints.currencyHint;
  if (!country && hints && hints.countryHint) country = hints.countryHint;

  if (!country && currency === "ARS") country = "AR";
  if (!country && currency === "USD") country = "US";
  if (!currency && country === "AR") currency = "ARS";
  if (!currency && country === "US") currency = "USD";

  return { currency, country };
}

function pickVendor(text) {
  const lines = String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const bad = /\b(invoice|factura|receipt|recibo|total|subtotal|tax|iva|cuit|date|fecha|nro|no\.|n°)\b/i;
  for (const line of lines.slice(0, 12)) {
    const letters = (line.match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g) || []).length;
    if (letters < 3) continue;
    if (bad.test(line)) continue;
    if (line.length > 60) continue;
    return line;
  }
  return "";
}

function pickDocType(text) {
  const t = text.toLowerCase();
  if (/\bcredit\s*note\b|\bnota\s*de\s*cr[eé]dito\b/.test(t)) return "Credit Note";
  if (/\breceipt\b|\brecibo\b/.test(t)) return "Receipt";
  if (/\binvoice\b|\bfactura\b/.test(t)) return "Invoice";
  return "Other";
}

function pickDocNumber(text) {
  const t = text.replace(/\s+/g, " ");
  const m =
    t.match(/\b(?:factura|invoice)\s*(?:n|no|n°|#|num|número)\s*[:\-]?\s*([A-Za-z0-9\-\/]{3,})/i) ||
    t.match(/\b(?:n|no|n°|#)\s*[:\-]?\s*([A-Za-z0-9\-\/]{5,})/i);
  return m ? String(m[1] || "").trim() : "";
}

function pickDate(text) {
  const iso = text.match(/\b\d{4}-\d{2}-\d{2}\b/);
  if (iso) return parseISODate(iso[0]);
  const dmy = text.match(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/);
  if (dmy) return parseISODate(dmy[0]);
  return "";
}

function pickLabeledAmount(text, labelRegex) {
  const lines = String(text || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!labelRegex.test(line)) continue;
    const m = line.match(/(-?\d[\d.,]{1,})/);
    const n = m ? parseAmount(m[1]) : null;
    if (n != null) return n;
  }
  return null;
}

function pickTotal(text) {
  const labeled = pickLabeledAmount(text, /\b(total|importe\s*total|monto\s*total|grand\s*total)\b/i);
  if (labeled != null) return labeled;

  const nums = [];
  const re = /(-?\d[\d.,]{1,})/g;
  let m;
  while ((m = re.exec(text))) {
    const n = parseAmount(m[1]);
    if (n != null && n > 0) nums.push(n);
  }
  if (!nums.length) return null;
  nums.sort((a, b) => b - a);
  return nums[0];
}

function pickSubtotal(text) {
  return pickLabeledAmount(text, /\b(subtotal)\b/i);
}

function pickTax(text) {
  const iva = pickLabeledAmount(text, /\b(iva|vat)\b/i);
  if (iva != null) return iva;
  return pickLabeledAmount(text, /\b(tax)\b/i);
}

function extractInvoiceFromText(text, hints) {
  const cleaned = normalizeWhitespace(text);
  const vendor = pickVendor(cleaned);
  const invoiceDate = pickDate(cleaned);
  const total = pickTotal(cleaned);
  const subtotal = pickSubtotal(cleaned);
  const tax = pickTax(cleaned);
  const docType = pickDocType(cleaned);
  const docNumber = pickDocNumber(cleaned);
  const { currency, country } = detectCurrencyCountry(cleaned, hints);

  return {
    vendor: vendor || null,
    invoiceDate: invoiceDate || null,
    total: total != null && total > 0 ? total : null,
    currency: currency || null,
    country: country || null,
    docType: docType || null,
    docNumber: docNumber || null,
    subtotal: subtotal != null && subtotal >= 0 ? subtotal : null,
    tax: tax != null && tax >= 0 ? tax : null,
    text: cleaned
  };
}

async function ocrImageToText(filePath) {
  const langs = process.env.OCR_LANGS || "eng+spa";
  const worker = await createWorker();
  await worker.loadLanguage(langs);
  await worker.initialize(langs);
  const result = await worker.recognize(filePath);
  await worker.terminate();
  return String(result && result.data && result.data.text ? result.data.text : "");
}

async function extractTextFromPdf(filePath) {
  const buf = fs.readFileSync(filePath);
  const parsed = await pdfParse(buf);
  return String(parsed.text || "");
}

function detectKind(filePath, originalName) {
  const ext = path.extname(originalName || filePath || "").toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") return "image";
  return "unknown";
}

async function localExtractInvoice({ filePath, originalName, countryHint, currencyHint }) {
  const kind = detectKind(filePath, originalName);
  const hints = { countryHint, currencyHint };

  try {
    if (kind === "pdf") {
      const text = await extractTextFromPdf(filePath);
      if (!String(text || "").trim()) {
        return { ok: false, error: "No pude leer texto del PDF. Si es escaneado, subí una imagen." };
      }
      const extracted = extractInvoiceFromText(text, hints);
      return { ok: true, provider: "local", extracted };
    }

    if (kind === "image") {
      const text = await ocrImageToText(filePath);
      if (!String(text || "").trim()) return { ok: false, error: "OCR no encontró texto en la imagen." };
      const extracted = extractInvoiceFromText(text, hints);
      return { ok: true, provider: "local", extracted };
    }

    return { ok: false, error: "Formato no soportado para OCR. Usá PDF o imagen." };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : "Error OCR" };
  }
}

module.exports = { localExtractInvoice, extractInvoiceFromText };

