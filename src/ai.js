const fs = require("fs");
const path = require("path");
const https = require("https");
const pdfParse = require("pdf-parse");

function isTruthy(value) {
  const v = String(value || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function toISODate(dateLike) {
  const s = String(dateLike || "").trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmy) {
    const dd = String(dmy[1]).padStart(2, "0");
    const mm = String(dmy[2]).padStart(2, "0");
    const yyyy = String(dmy[3]).length === 2 ? `20${dmy[3]}` : String(dmy[3]);
    return `${yyyy}-${mm}-${dd}`;
  }

  return "";
}

function safeNumber(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const s = String(value).replace(/[^\d,.\-]/g, "");
  if (!s) return null;
  const normalized = s.includes(",") && !s.includes(".") ? s.replace(",", ".") : s.replace(/,/g, "");
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function detectFileKind(filePath, originalName) {
  const ext = path.extname(originalName || filePath || "").toLowerCase();
  if (ext === ".pdf") return { kind: "pdf", mime: "application/pdf" };
  if (ext === ".png") return { kind: "image", mime: "image/png" };
  if (ext === ".jpg" || ext === ".jpeg") return { kind: "image", mime: "image/jpeg" };
  if (ext === ".webp") return { kind: "image", mime: "image/webp" };
  return { kind: "unknown", mime: "application/octet-stream" };
}

function readBase64(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf.toString("base64");
}

function httpsJson({ url, method, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method, headers },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          const status = res.statusCode || 0;
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = null;
          }
          if (status >= 200 && status < 300) return resolve(parsed);
          const msg = parsed && parsed.error && parsed.error.message ? parsed.error.message : data || `HTTP ${status}`;
          reject(new Error(msg));
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function buildExtractionPrompt({ countryHint, currencyHint }) {
  const hints = [];
  if (countryHint) hints.push(`country_hint=${countryHint}`);
  if (currencyHint) hints.push(`currency_hint=${currencyHint}`);

  return [
    "Extract invoice/receipt fields and return ONLY valid JSON.",
    "Use ISO date format YYYY-MM-DD.",
    "If you are not sure, use null.",
    "Fields: vendor, invoiceDate, total, currency, country, docNumber, docType, subtotal, tax.",
    "docType must be one of: Receipt, Invoice, Credit Note, Other.",
    "currency must be ARS or USD when possible.",
    "country must be AR or US when possible.",
    hints.length ? `Hints: ${hints.join(", ")}` : ""
  ]
    .filter(Boolean)
    .join("\n");
}

async function extractWithOpenAIFromImage({ apiKey, model, base64, mime, countryHint, currencyHint }) {
  const prompt = buildExtractionPrompt({ countryHint, currencyHint });
  const payload = JSON.stringify({
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } }
        ]
      }
    ]
  });

  return httpsJson({
    url: "https://api.openai.com/v1/chat/completions",
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload)
    },
    body: payload
  });
}

async function extractWithOpenAIFromText({ apiKey, model, text, countryHint, currencyHint }) {
  const prompt = buildExtractionPrompt({ countryHint, currencyHint });
  const payload = JSON.stringify({
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "text", text: `\n---\nTEXT:\n${text}\n---\n` }
        ]
      }
    ]
  });

  return httpsJson({
    url: "https://api.openai.com/v1/chat/completions",
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload)
    },
    body: payload
  });
}

function normalizeExtraction(raw) {
  const vendor = raw.vendor != null ? String(raw.vendor).trim() : "";
  const invoiceDate = toISODate(raw.invoiceDate);
  const total = safeNumber(raw.total);
  const currency = raw.currency === "USD" ? "USD" : raw.currency === "ARS" ? "ARS" : null;
  const country = raw.country === "US" ? "US" : raw.country === "AR" ? "AR" : null;
  const docType =
    raw.docType === "Receipt" || raw.docType === "Invoice" || raw.docType === "Credit Note" || raw.docType === "Other"
      ? raw.docType
      : null;
  const docNumber = raw.docNumber != null ? String(raw.docNumber).trim() : "";
  const subtotal = safeNumber(raw.subtotal);
  const tax = safeNumber(raw.tax);

  return {
    vendor: vendor || null,
    invoiceDate: invoiceDate || null,
    total: total != null && total > 0 ? total : null,
    currency,
    country,
    docType,
    docNumber: docNumber || null,
    subtotal: subtotal != null && subtotal >= 0 ? subtotal : null,
    tax: tax != null && tax >= 0 ? tax : null
  };
}

async function aiExtractInvoice({ filePath, originalName, countryHint, currencyHint }) {
  const apiKey = process.env.OPENAI_API_KEY || "";
  if (!apiKey) {
    return {
      ok: false,
      error: "Falta OPENAI_API_KEY en el entorno. Configuralo y reiniciá el server."
    };
  }

  const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
  const kind = detectFileKind(filePath, originalName);

  try {
    if (kind.kind === "image") {
      const base64 = readBase64(filePath);
      const resp = await extractWithOpenAIFromImage({
        apiKey,
        model,
        base64,
        mime: kind.mime,
        countryHint,
        currencyHint
      });
      const content = resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content;
      const parsed = content ? JSON.parse(content) : null;
      if (!parsed) return { ok: false, error: "La IA no devolvió JSON válido." };
      return { ok: true, provider: "openai", model, extracted: normalizeExtraction(parsed), raw: parsed };
    }

    if (kind.kind === "pdf") {
      const buf = fs.readFileSync(filePath);
      const parsedPdf = await pdfParse(buf);
      const text = String(parsedPdf.text || "").trim();
      if (!text) {
        return {
          ok: false,
          error: "No pude leer texto del PDF. Si es un PDF escaneado, probá subir la imagen."
        };
      }
      const resp = await extractWithOpenAIFromText({ apiKey, model, text, countryHint, currencyHint });
      const content = resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content;
      const parsed = content ? JSON.parse(content) : null;
      if (!parsed) return { ok: false, error: "La IA no devolvió JSON válido." };
      return { ok: true, provider: "openai", model, extracted: normalizeExtraction(parsed), raw: parsed };
    }

    return { ok: false, error: "Formato no soportado para IA. Usá PDF o imagen." };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : "Error de IA" };
  }
}

module.exports = { aiExtractInvoice, isTruthy };

