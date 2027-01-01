require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { rateLimit } = require('express-rate-limit');
const helmet = require('helmet');
let xlsx = null;
try {
  xlsx = require('xlsx');
} catch (errXlsx) {
  console.warn('[Skinssence Server] Optional dependency "xlsx" not found. Excel download routes will return JSON notice.');
}
const db = require('./db');
const googleContactsService = require('./services/googleContactsService');

// Ensure unit_price and total_amount exist on inventory_stock_movements for Clinic Use tracking
try {
  db.run('ALTER TABLE inventory_stock_movements ADD COLUMN unit_price REAL DEFAULT 0', () => {});
  db.run('ALTER TABLE inventory_stock_movements ADD COLUMN total_amount REAL DEFAULT 0', () => {});
  db.run('ALTER TABLE visits ADD COLUMN followup_status TEXT DEFAULT NULL', () => {});
  db.run('ALTER TABLE visits ADD COLUMN followup_reason TEXT DEFAULT NULL', () => {});
  db.run('ALTER TABLE patient_packages ADD COLUMN original_price REAL DEFAULT 0', () => {});
  db.run('ALTER TABLE patient_packages ADD COLUMN discount_percent REAL DEFAULT 0', () => {});
  db.run('ALTER TABLE patient_packages ADD COLUMN discount_amount REAL DEFAULT 0', () => {});
  db.run("ALTER TABLE inventory ADD COLUMN company TEXT DEFAULT ''", () => {});

  // Secondary Performance & Relational Integrity Indexes (Non-destructive)
  db.run('CREATE INDEX IF NOT EXISTS idx_visits_patient_id ON visits(patient_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_visits_visit_date ON visits(visit_date)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_procedures_visit_id ON procedures(visit_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_medicines_visit_id ON medicines(visit_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_payments_visit_id ON payments(visit_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_payments_patient_id ON payments(patient_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_payments_payment_date ON payments(payment_date)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_invoices_visit_id ON invoices(visit_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_patient_packages_patient_id ON patient_packages(patient_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_appointments_patient_id ON appointments(patient_id)', () => {});
  db.run('CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments(appointment_date)', () => {});
} catch (eMigration) {}

// Process-level crash prevention handlers to prevent unexpected Node process terminations
process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL] Unhandled Promise Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[CRITICAL] Uncaught Process Exception:', err);
});

const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

// Phase 2C: Conservative CORS Configuration
// Primary client is React Native native mobile app (non-browser), which does not send Origin headers.
// For web clients (e.g. local Expo web or future configured web origins), restrict to verified origins.
const configuredOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim().replace(/\/$/, '')).filter(Boolean)
  : (process.env.NODE_ENV === 'production'
      ? []
      : [
          'http://localhost:8081',
          'http://localhost:19006',
          'http://localhost:3000',
          'http://127.0.0.1:3000',
          'http://127.0.0.1:8081'
        ]);

app.use(cors({
  origin: configuredOrigins,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-idempotency-key', 'X-Idempotency-Key', 'Bypass-Tunnel-Reminder', 'ngrok-skip-browser-warning'],
  credentials: false
}));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Serve Skinssence Lite Staff Web Portal (0 MB install, ultra-lightweight)
const publicDir = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, '..', 'public');

app.use(express.static(publicDir));
app.get(['/lite', '/reception', '/staff'], (req, res) => {
  const filePath = path.join(publicDir, 'lite.html');
  if (fs.existsSync(filePath)) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(fs.readFileSync(filePath, 'utf8'));
  }
  res.status(404).send('Skinssence Lite Portal is deploying, please refresh in a moment.');
});

// Lightweight Ping & Health Check Endpoints (Zero-dependency, immediate 200 response)
app.get(['/', '/ping', '/health', '/api/ping'], (req, res) => {
  res.status(200).json({
    status: 'ok',
    message: 'Skinssence API is active and healthy',
    app: 'skinssence-api',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});


// Rate limiter for heavy Excel/database exports to prevent memory exhaustion
const backupExportLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 10, // max 10 export/backup requests per 5 minutes per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many backup or export requests. Please wait 5 minutes before trying again.' }
});

// Phase 3A: Response Error Sanitizer Middleware
// Intercepts error responses (status >= 500) to ensure raw database details, SQL statements,
// table/column names, stack traces, and internal driver errors are never returned to clients.
function isInternalErrorDetails(val) {
  if (!val) return false;
  if (typeof val !== 'string') return true;
  const rawPatterns = [
    /sqlite/i,
    /libsql/i,
    /turso/i,
    /syntax\s+error/i,
    /no\s+such\s+(table|column)/i,
    /constraint\s+failed/i,
    /at\s+offset\s+\d+/i,
    /database\s+is\s+locked/i,
    /failed\s+to\s+prepare/i,
    /prepare\s+error/i,
    /execute\s+error/i,
    /\b(select|insert|update|delete|drop|alter|create|table|from|where)\b/i,
    /econnrefused/i,
    /econnreset/i,
    /etimedout/i,
    /enotfound/i,
    /node_modules/i,
    /stack\s+trace/i,
    /\.js:\d+/i,
    /at\s+[\w.<>]+(?:\s+\(.*?\))?:\d+:\d+/i
  ];
  return rawPatterns.some(rx => rx.test(val));
}

app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  const originalSend = res.send.bind(res);

  res.json = (body) => {
    if (res.statusCode >= 500 && body && typeof body === 'object') {
      if (body.error && isInternalErrorDetails(body.error)) {
        console.error(`[Internal Error Sanitized] ${req.method} ${req.path}:`, body.error);
        body.error = 'Internal server error';
      }
      if (body.message && isInternalErrorDetails(body.message)) {
        console.error(`[Internal Error Sanitized] ${req.method} ${req.path}:`, body.message);
        body.message = 'Internal server error';
      }
    }
    return originalJson(body);
  };

  res.send = (body) => {
    if (res.statusCode >= 500 && typeof body === 'string' && isInternalErrorDetails(body)) {
      console.error(`[Internal Error Sanitized] ${req.method} ${req.path}:`, body);
      return originalSend('Internal server error');
    }
    return originalSend(body);
  };

  next();
});

// ============================================================================
// EMBEDDED SMART PHARMACY CAMERA SERVICE (Self-contained for zero-dependency deploys)
// ============================================================================
const smartCameraService = (() => {
/**
 * Skinssence Smart Pharmacy Camera Service
 * - Multimodal / OCR image analysis
 * - Matches against 148-product Pharmacy Master
 * - FEFO (First Expiry First Out) auto-batch selection
 * - Patient auto-identification & candidate scoring
 * - Continuous learning from confirmed image references
 */

// 1. Expiry Date Parser (FEFO helper)
function parseExpiryDate(expStr) {
  if (!expStr || typeof expStr !== 'string') return 99999999;
  const clean = expStr.trim();
  if (!clean) return 99999999;

  // Format: YYYY-MM-DD or YYYY-MM
  if (/^\d{4}-\d{1,2}(-\d{1,2})?$/.test(clean)) {
    const parts = clean.split('-');
    const yr = parts[0];
    const mo = parts[1].padStart(2, '0');
    return parseInt(`${yr}${mo}01`, 10);
  }

  // Format: MM/YYYY
  if (/^\d{1,2}\/\d{4}$/.test(clean)) {
    const [mo, yr] = clean.split('/');
    return parseInt(`${yr}${mo.padStart(2, '0')}01`, 10);
  }

  // Format: MM/YY
  if (/^\d{1,2}\/\d{2}$/.test(clean)) {
    const [mo, yr] = clean.split('/');
    const fullYr = parseInt(yr, 10) > 70 ? `19${yr}` : `20${yr}`;
    return parseInt(`${fullYr}${mo.padStart(2, '0')}01`, 10);
  }

  // Fallback: extract year and month numbers
  const digits = clean.replace(/\D/g, '');
  if (digits.length === 6) { // e.g. 102028 or 202810
    if (parseInt(digits.slice(0, 4), 10) > 2000) return parseInt(digits + '01', 10);
    return parseInt(digits.slice(2) + digits.slice(0, 2) + '01', 10);
  } else if (digits.length === 4) { // e.g. 0427 -> 20270401
    return parseInt(`20${digits.slice(2)}${digits.slice(0, 2)}01`, 10);
  }

  return 99999999;
}

// Check if an expiry date is in the past (expired)
function isExpired(expStr) {
  if (!expStr || typeof expStr !== 'string' || !expStr.trim()) return false;
  const expVal = parseExpiryDate(expStr);
  const now = new Date();
  const currentMonthVal = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + 1;
  return expVal < currentMonthVal;
}

// 2. FEFO Batch Selection: Automatically selects earliest expiring batch with positive stock that is NOT expired
function selectBestBatchFEFO(batches) {
  if (!batches || batches.length === 0) return null;

  // Filter: MUST have quantity > 0 AND MUST NOT be expired for billing
  const validForBilling = batches.filter(b => {
    const hasStock = (b.quantity || 0) > 0;
    const notExpired = !isExpired(b.expiry_date);
    return hasStock && notExpired;
  });

  if (validForBilling.length === 0) {
    return {
      selectedBatch: null,
      availableBatches: [],
      isOutOfStockOrExpired: true
    };
  }

  // Sort by expiry date ascending (FEFO)
  const sorted = [...validForBilling].sort((a, b) => {
    const expA = parseExpiryDate(a.expiry_date);
    const expB = parseExpiryDate(b.expiry_date);
    if (expA !== expB) return expA - expB;
    // secondary sort: higher stock first
    return (b.quantity || 0) - (a.quantity || 0);
  });

  return {
    selectedBatch: sorted[0],
    availableBatches: sorted.map(b => ({
      id: b.id,
      batch_number: b.batch_number || 'N/A',
      expiry_date: b.expiry_date || 'N/A',
      quantity: b.quantity || 0,
      mrp: b.mrp || 0,
      is_early_expiry: b.id === sorted[0].id
    })),
    isOutOfStockOrExpired: false
  };
}

// 3. String Normalization & Levenshtein / Token Distance for Fuzzy Matching
function normalizeText(str) {
  if (!str) return '';
  return str
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshteinDistance(a, b) {
  const an = a ? a.length : 0;
  const bn = b ? b.length : 0;
  if (an === 0) return bn;
  if (bn === 0) return an;
  const matrix = Array.from({ length: bn + 1 }, (_, i) => [i]);
  for (let j = 0; j <= an; j++) matrix[0][j] = j;

  for (let i = 1; i <= bn; i++) {
    for (let j = 1; j <= an; j++) {
      if (b[i - 1] === a[j - 1]) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1, // substitution
          matrix[i][j - 1] + 1,     // insertion
          matrix[i - 1][j] + 1      // deletion
        );
      }
    }
  }
  return matrix[bn][an];
}

function computeSimilarity(str1, str2) {
  const norm1 = normalizeText(str1);
  const norm2 = normalizeText(str2);

  if (norm1 === norm2) return 1.0;
  if (!norm1 || !norm2) return 0;

  // Exact match or substring inclusion with spaces
  if (norm1.includes(norm2) || norm2.includes(norm1)) {
    const minLen = Math.min(norm1.length, norm2.length);
    const maxLen = Math.max(norm1.length, norm2.length);
    return Math.max(0.85, minLen / maxLen);
  }

  // Spaceless comparison (e.g. "acne moist" -> "acnemoist" inside "acnemoistcream")
  const stripped1 = norm1.replace(/\s+/g, '');
  const stripped2 = norm2.replace(/\s+/g, '');
  if (stripped1 === stripped2) return 0.98;
  if (stripped1.includes(stripped2) || stripped2.includes(stripped1)) {
    const minLen = Math.min(stripped1.length, stripped2.length);
    const maxLen = Math.max(stripped1.length, stripped2.length);
    return Math.max(0.88, minLen / maxLen);
  }

  // Token overlap (Jaccard / Dice on words)
  const words1 = norm1.split(' ').filter(w => w.length > 1);
  const words2 = norm2.split(' ').filter(w => w.length > 1);
  const common = words1.filter(w => words2.includes(w));
  const tokenScore = common.length / Math.max(words1.length, words2.length, 1);

  // Character Levenshtein similarity on core brand name
  const core1 = words1[0] || norm1;
  const core2 = words2[0] || norm2;
  const maxLen = Math.max(core1.length, core2.length);
  const levDist = levenshteinDistance(core1, core2);
  const coreLevScore = 1 - levDist / Math.max(maxLen, 1);

  const spacelessLev = 1 - levenshteinDistance(stripped1, stripped2) / Math.max(stripped1.length, stripped2.length, 1);

  return Math.max(tokenScore * 0.9, coreLevScore * 0.85, spacelessLev * 0.85, (tokenScore + coreLevScore + spacelessLev) / 3);
}

// 4. Match Detected Text / Item against 148-Product Master
function matchProduct(detectedName, catalogueGrouped, learnedKeywords = []) {
  const normDetected = normalizeText(detectedName);

  // Check learned keywords first
  for (const lk of learnedKeywords) {
    if (lk.label_keywords && normDetected.includes(normalizeText(lk.label_keywords))) {
      const match = catalogueGrouped[lk.product_name];
      if (match) {
        return {
          product: match,
          confidence: 'HIGH',
          similarity: 0.98,
          matchedName: lk.product_name,
          learned: true
        };
      }
    }
  }

  let bestMatch = null;
  let highestScore = 0;

  for (const [prodName, prodData] of Object.entries(catalogueGrouped)) {
    const score = computeSimilarity(detectedName, prodName);
    if (score > highestScore) {
      highestScore = score;
      bestMatch = { prodName, prodData };
    }
  }

  if (highestScore >= 0.80) {
    return {
      product: bestMatch.prodData,
      confidence: 'HIGH',
      similarity: highestScore,
      matchedName: bestMatch.prodName
    };
  } else if (highestScore >= 0.52) {
    return {
      product: bestMatch.prodData,
      confidence: 'MEDIUM',
      similarity: highestScore,
      matchedName: bestMatch.prodName
    };
  }

  return {
    product: null,
    confidence: 'LOW',
    similarity: highestScore,
    matchedName: null
  };
}

// 5. Patient Recognition & Search
function matchPatientFromText(detectedText, patientsList) {
  if (!detectedText || !patientsList || patientsList.length === 0) {
    return { matched: null, confidence: 'NONE', candidates: [] };
  }

  const normText = normalizeText(detectedText);
  const lines = detectedText.split('\n').map(l => normalizeText(l)).filter(Boolean);

  // Look for explicit prefix: patient / pt / name / mr / ms / mrs / dr
  const namePrefixRegex = /(?:patient|pt|name|mr|ms|mrs)\s*[:\-\s]\s*([a-z\s]+)/i;
  let extractedName = null;
  const matchPrefix = detectedText.match(namePrefixRegex);
  if (matchPrefix && matchPrefix[1]) {
    extractedName = normalizeText(matchPrefix[1]).slice(0, 30);
  }

  let bestPatient = null;
  let bestScore = 0;
  const candidates = [];

  for (const pt of patientsList) {
    const ptNameNorm = normalizeText(pt.name);
    const ptCodeNorm = normalizeText(pt.patient_code || '');
    const ptPhone = (pt.phone || '').trim();

    // Direct phone number match in text
    if (ptPhone && ptPhone.length >= 7 && normText.includes(ptPhone)) {
      return {
        matched: pt,
        confidence: 'HIGH',
        candidates: [pt]
      };
    }

    // Direct Patient Code match (e.g. S2858)
    if (ptCodeNorm && ptCodeNorm.length >= 3 && normText.includes(ptCodeNorm)) {
      return {
        matched: pt,
        confidence: 'HIGH',
        candidates: [pt]
      };
    }

    // Name matching
    let score = 0;
    if (extractedName) {
      score = computeSimilarity(extractedName, ptNameNorm);
    } else {
      for (const line of lines) {
        const lineScore = computeSimilarity(line, ptNameNorm);
        if (lineScore > score) score = lineScore;
      }
    }

    if (score > 0.6) {
      candidates.push({ ...pt, matchScore: score });
      if (score > bestScore) {
        bestScore = score;
        bestPatient = pt;
      }
    }
  }

  candidates.sort((a, b) => b.matchScore - a.matchScore);

  if (bestScore >= 0.82) {
    return {
      matched: bestPatient,
      confidence: 'HIGH',
      candidates: candidates.slice(0, 3)
    };
  } else if (bestScore >= 0.58) {
    return {
      matched: bestPatient,
      confidence: 'MEDIUM',
      candidates: candidates.slice(0, 4)
    };
  }

  return {
    matched: null,
    confidence: 'NONE',
    candidates: []
  };
}

// 6. Gemini Vision AI Analyzer (Multimodal Recognition against Catalogue)
async function analyzeWithGemini(imageBase64, catalogueNames, recentPatients) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  try {
    const axios = require('axios');
    const prompt = `You are an expert clinic pharmacy assistant at Skinssence Clinic.
Analyze this photo of pharmacy products/medicines handed over to a patient.
Known Clinic Product Catalogue (${catalogueNames.length} items):
${catalogueNames.join(', ')}

Known Recent Clinic Patients:
${recentPatients.slice(0, 50).map(p => `${p.name} (Code: ${p.patient_code || ''}, Phone: ${p.phone || ''})`).join(', ')}

Instructions:
1. Identify if a patient name or prescription slip is visible in the photo.
2. Identify all pharmacy products, creams, tubes, serums, tablets, shampoos visible in the image. Match each product against the Known Clinic Product Catalogue.
3. Detect unit count (quantity) for each product visible. If not clearly indicated, default to 1.
4. Extract any visible text (OCR).

Respond STRICTLY in JSON format without markdown wrapping:
{
  "patient_name_detected": "string or null",
  "patient_confidence": "HIGH" | "MEDIUM" | "LOW",
  "products": [
    {
      "detected_name": "exact catalogue name matched",
      "quantity": 1,
      "confidence": "HIGH" | "MEDIUM" | "LOW",
      "raw_text_seen": "text or label feature"
    }
  ],
  "raw_ocr_text": "all text extracted from photo"
}`;

    const cleanBase64 = imageBase64.replace(/^data:image\/[a-z]+;base64,/, '');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;

    const payload = {
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inline_data: {
                mime_type: 'image/jpeg',
                data: cleanBase64
              }
            }
          ]
        }
      ],
      generationConfig: {
        response_mime_type: 'application/json',
        temperature: 0.1
      }
    };

    const res = await axios.post(url, payload, { timeout: 15000 });
    const responseText = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (responseText) {
      return JSON.parse(responseText);
    }
  } catch (err) {
    console.log('[Gemini Vision] API error or skipped:', err.message);
  }
  return null;
}

// 7. Master Analyzer Pipeline: Produces Verified Draft Bill
async function createDraftFromImage({
  imageBase64,
  rawText,
  inventoryRows,
  patientsList,
  learnedReferences = []
}) {
  // Group inventory rows by medicine_name to aggregate all batches
  const catalogueGrouped = {};
  inventoryRows.forEach(row => {
    const nameKey = (row.medicine_name || '').trim();
    if (!nameKey) return;
    if (!catalogueGrouped[nameKey]) {
      catalogueGrouped[nameKey] = {
        medicine_name: nameKey,
        default_instructions: row.default_instructions || '',
        mrp: row.mrp || 0,
        batches: []
      };
    }
    catalogueGrouped[nameKey].batches.push(row);
    if (!catalogueGrouped[nameKey].default_instructions && row.default_instructions) {
      catalogueGrouped[nameKey].default_instructions = row.default_instructions;
    }
    if (!catalogueGrouped[nameKey].mrp && row.mrp) {
      catalogueGrouped[nameKey].mrp = row.mrp;
    }
  });

  const catalogueNames = Object.keys(catalogueGrouped);

  // Attempt Gemini Vision first if image provided
  let visionResult = null;
  if (imageBase64 && process.env.GEMINI_API_KEY) {
    visionResult = await analyzeWithGemini(imageBase64, catalogueNames, patientsList);
  }

  // Determine OCR / extracted text
  const extractedOcrText = visionResult?.raw_ocr_text || rawText || '';

  // Patient Identification
  let patientMatch = null;
  if (visionResult?.patient_name_detected) {
    patientMatch = matchPatientFromText(visionResult.patient_name_detected, patientsList);
    if (patientMatch.matched) {
      patientMatch.confidence = visionResult.patient_confidence || patientMatch.confidence;
    }
  } else {
    patientMatch = matchPatientFromText(extractedOcrText, patientsList);
  }

  // Product Matching
  const draftItems = [];
  const unmatchedDetections = [];

  const rawCandidateProducts = visionResult?.products || [];

  // If no Gemini vision result, parse candidate product names from raw text lines
  if (rawCandidateProducts.length === 0 && extractedOcrText) {
    const lines = extractedOcrText.split(/[\n,;]+/).map(l => l.trim()).filter(l => l.length > 2);
    lines.forEach(line => {
      // Check for quantity notation like "Product x 2" or "2 x Product"
      let qty = 1;
      let cleanLine = line;
      const qtyMatch1 = line.match(/(.+?)\s*[xX*]\s*(\d+)/);
      const qtyMatch2 = line.match(/^(\d+)\s*[xX*]\s*(.+)/);
      if (qtyMatch1) {
        cleanLine = qtyMatch1[1].trim();
        qty = parseInt(qtyMatch1[2], 10) || 1;
      } else if (qtyMatch2) {
        cleanLine = qtyMatch2[2].trim();
        qty = parseInt(qtyMatch2[1], 10) || 1;
      }
      rawCandidateProducts.push({
        detected_name: cleanLine,
        quantity: Math.max(1, qty),
        confidence: 'MEDIUM',
        raw_text_seen: line
      });
    });
  }

  // Match each candidate against 148 product catalogue with FEFO batch selection
  const outOfStockItems = [];

  for (const cand of rawCandidateProducts) {
    const matchRes = matchProduct(cand.detected_name, catalogueGrouped, learnedReferences);

    if (matchRes.product) {
      const prod = matchRes.product;
      const batchResult = selectBestBatchFEFO(prod.batches);
      const selBatch = batchResult?.selectedBatch;

      // REMOVE EXPIRED AND ZERO QUANTITY ITEMS FROM BILLING:
      // Product remains recognized for fast AI learning, but cannot be billed
      if (!selBatch || batchResult?.isOutOfStockOrExpired) {
        const hasAnyQty = prod.batches.some(b => (b.quantity || 0) > 0);
        outOfStockItems.push({
          product_name: prod.medicine_name,
          raw_detected_name: cand.detected_name,
          reason: hasAnyQty ? 'EXPIRED' : 'ZERO_QUANTITY'
        });
        continue;
      }

      const unitPrice = selBatch?.mrp || prod.mrp || 0;
      const qty = Math.max(1, cand.quantity || 1);
      const defaultInstr = prod.default_instructions 
        ? prod.default_instructions.split(',')[0].trim() 
        : (prod.medicine_name.toLowerCase().includes('piranid') ? 'Apply twice daily post-procedure' : '');

      // Avoid duplicate item row in draft: if already in draft, increment quantity
      const existingDraftItem = draftItems.find(it => it.medicine_name.toLowerCase() === prod.medicine_name.toLowerCase());
      if (existingDraftItem) {
        existingDraftItem.quantity += qty;
        existingDraftItem.amount = existingDraftItem.quantity * existingDraftItem.mrp;
      } else {
        draftItems.push({
          inventory_id: selBatch?.id || prod.batches[0]?.id,
          medicine_name: prod.medicine_name,
          quantity: qty,
          mrp: unitPrice,
          amount: unitPrice * qty,
          batch_number: selBatch?.batch_number || 'N/A',
          expiry_date: selBatch?.expiry_date || 'N/A',
          is_early_expiry: true,
          available_batches: batchResult?.availableBatches || [],
          default_instructions: defaultInstr,
          instruction: defaultInstr,
          confidence: matchRes.confidence,
          similarity: Math.round((matchRes.similarity || 0.8) * 100)
        });
      }
    } else {
      unmatchedDetections.push({
        raw_detected_name: cand.detected_name,
        quantity: cand.quantity || 1
      });
    }
  }

  const subtotal = draftItems.reduce((sum, it) => sum + (it.amount || 0), 0);

  return {
    patient: patientMatch.matched ? {
      id: patientMatch.matched.id,
      name: patientMatch.matched.name,
      phone: patientMatch.matched.phone,
      patient_code: patientMatch.matched.patient_code,
      confidence: patientMatch.confidence
    } : null,
    patient_candidates: patientMatch.candidates || [],
    items: draftItems,
    unmatched_items: unmatchedDetections,
    out_of_stock_items: outOfStockItems,
    subtotal: subtotal,
    raw_ocr_text: extractedOcrText
  };
}


  return {
    parseExpiryDate,
    isExpired,
    selectBestBatchFEFO,
    computeSimilarity,
    matchProduct,
    matchPatientFromText,
    createDraftFromImage
  };
})();


const PORT = process.env.PORT || 3000;

// JWT Secret Configuration
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === 'super_secret_jwt_key_for_local_testing' || JWT_SECRET === 'replace_with_a_long_random_secret') {
  JWT_SECRET = 'skinssence_secure_jwt_prod_secret_2026_clinic_key_9988';
}

// Ensure permissions column exists
db.run("ALTER TABLE users ADD COLUMN permissions TEXT DEFAULT '{}'", () => {});
// Add prepaid package balance
db.run("ALTER TABLE patients ADD COLUMN wallet_balance REAL DEFAULT 0", () => {});
// Add default_instructions to inventory
db.run("ALTER TABLE inventory ADD COLUMN default_instructions TEXT DEFAULT ''", () => {});
db.run("ALTER TABLE wallet_transactions ADD COLUMN mode TEXT DEFAULT 'CASH'", () => {});
db.run("ALTER TABLE wallet_transactions ADD COLUMN staff_id INTEGER", () => {});
db.run("ALTER TABLE visits ADD COLUMN consultation_fee REAL DEFAULT 0", () => {});
db.run("ALTER TABLE visits ADD COLUMN subtotal REAL DEFAULT 0", () => {});
db.run("ALTER TABLE visits ADD COLUMN discount_type TEXT DEFAULT 'NONE'", () => {});
db.run("ALTER TABLE visits ADD COLUMN discount_value REAL DEFAULT 0", () => {});
db.run("ALTER TABLE visits ADD COLUMN discount_amount REAL DEFAULT 0", () => {});
db.run("ALTER TABLE visits ADD COLUMN net_payable REAL DEFAULT 0", () => {});

db.run("ALTER TABLE payments ADD COLUMN patient_id INTEGER", () => {});
db.run("ALTER TABLE payments ADD COLUMN purpose TEXT DEFAULT 'VISIT'", () => {});

db.run("ALTER TABLE invoices ADD COLUMN discount_type TEXT DEFAULT 'NONE'", () => {});
db.run("ALTER TABLE invoices ADD COLUMN discount_value REAL DEFAULT 0", () => {});
db.run("ALTER TABLE invoices ADD COLUMN discount_amount REAL DEFAULT 0", () => {});
db.run("ALTER TABLE invoices ADD COLUMN net_payable REAL DEFAULT 0", () => {});

db.run(`CREATE TABLE IF NOT EXISTS wallet_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id INTEGER,
    amount REAL,
    type TEXT,
    description TEXT,
    mode TEXT DEFAULT 'CASH',
    staff_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

// Invoice entity — stores every generated bill permanently
db.run(`CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_number TEXT UNIQUE,
    patient_id INTEGER NOT NULL,
    visit_id INTEGER,
    items_json TEXT,
    subtotal REAL DEFAULT 0,
    discount REAL DEFAULT 0,
    grand_total REAL DEFAULT 0,
    payment_mode TEXT,
    amount_paid REAL DEFAULT 0,
    status TEXT DEFAULT 'PAID',
    created_by INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

// Clinic Daily Sessions (Morning Session 1 & Evening Session 2)
db.run(`CREATE TABLE IF NOT EXISTS clinic_daily_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_date TEXT NOT NULL,
    session_number INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN',
    opened_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    closed_at DATETIME,
    closed_by_id INTEGER,
    closed_by_name TEXT,
    procedure_collection REAL DEFAULT 0,
    medicine_collection REAL DEFAULT 0,
    grand_total REAL DEFAULT 0,
    reopened_at DATETIME,
    reopened_by_id INTEGER,
    reopened_by_name TEXT,
    reopen_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_date, session_number)
)`, () => {});

db.run("ALTER TABLE payments ADD COLUMN session_num INTEGER DEFAULT 1", () => {});

// Append-only audit log
db.run(`CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    username TEXT,
    action TEXT,
    entity TEXT,
    entity_id TEXT,
    old_value TEXT,
    new_value TEXT,
    reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

// Consultation fee rules — admin configurable
db.run(`CREATE TABLE IF NOT EXISTS consultation_fee_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    min_days INTEGER NOT NULL,
    max_days INTEGER,
    fee REAL NOT NULL,
    label TEXT,
    active INTEGER DEFAULT 1
)`, () => {});

// --- INVENTORY STOCK MOVEMENTS AUDIT SYSTEM ---
db.run("ALTER TABLE inventory ADD COLUMN unit TEXT DEFAULT 'units'", () => {});
db.run("ALTER TABLE inventory ADD COLUMN reorder_level INTEGER DEFAULT 5", () => {});

db.run(`CREATE TABLE IF NOT EXISTS inventory_stock_movements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id INTEGER NOT NULL,
    medicine_name TEXT,
    batch_number TEXT,
    movement_type TEXT NOT NULL,
    quantity REAL NOT NULL,
    previous_quantity REAL NOT NULL,
    new_quantity REAL NOT NULL,
    reason TEXT,
    reference_type TEXT,
    reference_id TEXT,
    user_id INTEGER,
    user_name TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});
db.run(`CREATE INDEX IF NOT EXISTS idx_stock_movements_item_id ON inventory_stock_movements(item_id)`, () => {});
db.run(`CREATE INDEX IF NOT EXISTS idx_stock_movements_created_at ON inventory_stock_movements(created_at)`, () => {});

// --- CONCURRENCY-SAFE SEQUENCES & IDEMPOTENCY TABLES ---
db.run(`CREATE TABLE IF NOT EXISTS app_sequences (
    name TEXT PRIMARY KEY,
    current_val INTEGER NOT NULL
)`, () => {});

db.run(`CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    user_id INTEGER,
    route TEXT,
    request_hash TEXT,
    status_code INTEGER,
    response_body TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});
db.run(`CREATE INDEX IF NOT EXISTS idx_idempotency_created_at ON idempotency_keys(created_at)`, () => {});
db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_skinssence_id ON patients(skinssence_id)`, () => {});

// --- TREATMENT PLANS & PRE-BRIDAL PROTOCOLS ---
db.run(`CREATE TABLE IF NOT EXISTS treatment_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id INTEGER NOT NULL,
    plan_type TEXT DEFAULT 'PRE_BRIDAL',
    plan_title TEXT NOT NULL,
    event_name TEXT DEFAULT 'Wedding',
    target_event_date TEXT,
    start_date TEXT,
    status TEXT DEFAULT 'ACTIVE',
    total_estimated_value REAL DEFAULT 0,
    agreed_package_price REAL DEFAULT 0,
    advance_amount REAL DEFAULT 0,
    payment_terms TEXT,
    doctor_notes TEXT,
    homecare_instructions TEXT,
    created_by INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

db.run(`CREATE TABLE IF NOT EXISTS treatment_plan_milestones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL,
    sequence_order INTEGER NOT NULL,
    milestone_title TEXT,
    target_date TEXT,
    days_before_event INTEGER,
    procedures_json TEXT,
    status TEXT DEFAULT 'PLANNED',
    completed_visit_id INTEGER,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

db.run(`CREATE INDEX IF NOT EXISTS idx_treatment_plans_patient ON treatment_plans(patient_id)`, () => {});
db.run(`CREATE INDEX IF NOT EXISTS idx_treatment_plan_milestones_plan ON treatment_plan_milestones(plan_id)`, () => {});

db.run(`CREATE TABLE IF NOT EXISTS bridal_followups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL,
    patient_id INTEGER NOT NULL,
    action_type TEXT DEFAULT 'NOTE',
    note TEXT,
    milestone_id INTEGER,
    staff_id INTEGER,
    staff_name TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

// Staff Daily Reports & Patient Review Requests Tables
db.run(`CREATE TABLE IF NOT EXISTS patient_review_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id INTEGER NOT NULL,
    visit_id INTEGER,
    staff_id INTEGER,
    staff_name TEXT,
    requested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    status TEXT DEFAULT 'SENT'
)`, () => {});

db.run(`CREATE TABLE IF NOT EXISTS staff_daily_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_date TEXT NOT NULL,
    staff_id INTEGER,
    staff_name TEXT,
    followup_calls_count INTEGER DEFAULT 0,
    followup_whatsapp_count INTEGER DEFAULT 0,
    birthday_messages_count INTEGER DEFAULT 0,
    reviews_collected_count INTEGER DEFAULT 0,
    total_visiting_patients INTEGER DEFAULT 0,
    summary_notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`, () => {});

db.run(`CREATE INDEX IF NOT EXISTS idx_staff_daily_reports_date ON staff_daily_reports(report_date)`, () => {});
db.run(`CREATE INDEX IF NOT EXISTS idx_patient_review_requests_pat ON patient_review_requests(patient_id)`, () => {});


// Helper: 2-digit year in IST (Asia/Kolkata) so rollover happens at midnight IST on Jan 1
const getPatientIdYearCode = () => {
  try {
    const parts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: '2-digit'
    }).formatToParts(new Date());
    const yy = parts.find(p => p.type === 'year')?.value;
    if (yy && /^\d{2}$/.test(yy)) return yy;
  } catch (e) {}
  return String(new Date().getFullYear()).slice(-2);
};

// Helper: Format yearly Skinssence ID as S<YY><NNNN> (e.g. S270001, S280001)
const formatYearlyPatientId = (yearCode, seqVal) => {
  return `S${yearCode}${String(seqVal).padStart(4, '0')}`;
};

// Seed current year's patient_s_number_<YY> sequence from any existing S<YY><4+ digits> IDs
// Legacy IDs (e.g. S1..S3656) are left untouched and never matched by the ^S<YY>\d{4,}$ pattern
(() => {
  const yearCode = getPatientIdYearCode();
  const seqName = `patient_s_number_${yearCode}`;
  const prefix = `S${yearCode}`;
  const pattern = new RegExp(`^S${yearCode}(\\d{4,})$`);

  db.all(
    `SELECT skinssence_id FROM patients WHERE skinssence_id LIKE ?`,
    [`${prefix}%`],
    (err, rows) => {
      if (err) {
        console.warn(`[SEQUENCE] Failed to inspect existing ${prefix}* IDs:`, err.message);
        return;
      }
      let maxNum = 0;
      for (const r of (rows || [])) {
        const m = String(r.skinssence_id || '').trim().toUpperCase().match(pattern);
        if (m) {
          const n = parseInt(m[1], 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      db.run(
        `INSERT OR IGNORE INTO app_sequences (name, current_val) VALUES (?, ?)`,
        [seqName, maxNum],
        () => {}
      );
    }
  );
})();

// Concurrency-safe atomic sequence allocator using SQLite/libSQL RETURNING
const getNextSequenceVal = async (seqName, fallbackInitial = 1) => {
  try {
    const res = await db.client.execute({
      sql: `UPDATE app_sequences SET current_val = current_val + 1 WHERE name = ? RETURNING current_val`,
      args: [seqName]
    });
    if (res.rows && res.rows.length > 0 && res.rows[0].current_val !== undefined) {
      return Number(res.rows[0].current_val);
    }
  } catch (err) {
    console.warn(`[SEQUENCE] Sequence update failed for ${seqName}, trying insert/fallback:`, err.message);
  }

  // Fallback: upsert and return
  const upsertRes = await db.client.execute({
    sql: `INSERT INTO app_sequences (name, current_val) VALUES (?, ?)
          ON CONFLICT(name) DO UPDATE SET current_val = current_val + 1
          RETURNING current_val`,
    args: [seqName, fallbackInitial]
  });
  return Number(upsertRes.rows[0].current_val);
};

// Global Server-Side Idempotency Middleware
const crypto = require('crypto');
function idempotencyMiddleware(req, res, next) {
  const idempotencyKey = req.headers['x-idempotency-key'] || req.headers['X-Idempotency-Key'] || req.body?.idempotency_key;
  if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
    return next();
  }

  const cleanKey = idempotencyKey.trim();
  const userId = req.user?.id || null;
  const route = req.originalUrl || req.url;
  const reqHash = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');

  db.get('SELECT status_code, response_body, request_hash FROM idempotency_keys WHERE key = ?', [cleanKey], (err, row) => {
    if (err) {
      console.error('[IDEMPOTENCY] Error looking up key:', err.message);
      return next();
    }

    if (row && row.response_body) {
      console.log(`[IDEMPOTENCY HIT] Returning cached response for key ${cleanKey} on route ${route}`);
      try {
        const parsed = JSON.parse(row.response_body);
        return res.status(row.status_code || 200).json(parsed);
      } catch (e) {
        return res.status(row.status_code || 200).send(row.response_body);
      }
    }

    // Capture response to persist
    const originalJson = res.json.bind(res);
    res.json = function(body) {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        try {
          const bodyStr = JSON.stringify(body);
          db.run(
            `INSERT OR REPLACE INTO idempotency_keys (key, user_id, route, request_hash, status_code, response_body)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [cleanKey, userId, route, reqHash, res.statusCode, bodyStr],
            (errSave) => {
              if (errSave) console.error('[IDEMPOTENCY] Failed to save idempotency response:', errSave.message);
            }
          );
        } catch (e) {
          console.error('[IDEMPOTENCY] Serialization error:', e.message);
        }
      }
      return originalJson(body);
    };

    next();
  });
}

// Atomic stock change with conditional deduction and transaction rollback
async function recordStockChangeAsync(params) {
  const {
    itemId,
    movementType,
    quantity,
    reason = '',
    referenceType = 'MANUAL_ENTRY',
    referenceId = '',
    userId = null,
    userName = 'Staff'
  } = params;

  const delta = parseFloat(quantity) || 0;
  if (delta === 0 && movementType !== 'OPENING_STOCK') {
    throw new Error('Quantity change cannot be zero.');
  }

  return await db.withTransaction(async (tx) => {
    const item = await tx.get('SELECT * FROM inventory WHERE id = ?', [itemId]);
    if (!item) {
      throw new Error('Inventory item not found.');
    }

    const prevQty = parseFloat(item.quantity) || 0;
    const newQty = prevQty + delta;

    if (newQty < 0) {
      throw new Error(`Insufficient stock. Current stock is ${prevQty}, requested reduction is ${Math.abs(delta)}.`);
    }

    // Conditional atomic update
    let updRes;
    if (delta < 0) {
      const deduction = Math.abs(delta);
      updRes = await tx.run(
        'UPDATE inventory SET quantity = quantity - ? WHERE id = ? AND quantity >= ?',
        [deduction, itemId, deduction]
      );
      if (updRes.changes === 0) {
        throw new Error(`Concurrent checkout conflict: Insufficient stock. Current stock could not satisfy reduction of ${deduction}.`);
      }
    } else {
      updRes = await tx.run('UPDATE inventory SET quantity = quantity + ? WHERE id = ?', [delta, itemId]);
    }

    const insRes = await tx.run(
      `INSERT INTO inventory_stock_movements (
        item_id, medicine_name, batch_number, movement_type, quantity,
        previous_quantity, new_quantity, reason, reference_type, reference_id,
        user_id, user_name, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [
        itemId,
        item.medicine_name,
        item.batch_number || '',
        movementType,
        delta,
        prevQty,
        newQty,
        reason || '',
        referenceType || '',
        referenceId ? String(referenceId) : '',
        userId,
        userName || 'Staff'
      ]
    );

    return {
      previousQuantity: prevQty,
      newQuantity: newQty,
      movementId: insRes.lastID,
      item: { ...item, quantity: newQty }
    };
  });
}

function recordStockChange(params, callback) {
  recordStockChangeAsync(params)
    .then(result => callback(null, result))
    .catch(err => callback(err));
}

// Seed default fee rules if table is empty
db.get('SELECT COUNT(*) as cnt FROM consultation_fee_rules', [], (err, row) => {
  if (!err && row && row.cnt === 0) {
    db.run("INSERT INTO consultation_fee_rules (min_days, max_days, fee, label) VALUES (0, 7, 0, 'Follow-up within 7 days')");
    db.run("INSERT INTO consultation_fee_rules (min_days, max_days, fee, label) VALUES (8, 14, 200, 'Return visit 8-14 days')");
    db.run("INSERT INTO consultation_fee_rules (min_days, max_days, fee, label) VALUES (15, NULL, 400, 'New consultation (>14 days)')");
  }
});

// Middleware for authentication
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) return res.sendStatus(401);

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (!err) {
      req.user = user;
      return next();
    }
    // Also try fallback / legacy secrets in case client has token signed with older key
    const fallbackSecrets = [
      'super_secret_jwt_key_for_local_testing',
      'replace_with_a_long_random_secret'
    ];
    for (const altSecret of fallbackSecrets) {
      try {
        const decoded = jwt.verify(token, altSecret);
        if (decoded) {
          req.user = decoded;
          return next();
        }
      } catch (e) {}
    }
    return res.sendStatus(403);
  });
};

// Middleware for RBAC
const authorizeRole = (role) => {
  return (req, res, next) => {
    if (req.user.role !== role && req.user.role !== 'DOCTOR') {
      return res.status(403).json({ error: 'Access denied.' });
    }
    next();
  };
};

// --- AUTH ROUTES ---

// Dedicated Login Rate Limiter (Brute-force protection)
// - Policy: 5 failed attempts per 1-minute window per IP.
// - skipSuccessfulRequests: true ensures legitimate logins NEVER consume attempts.
// - Resets automatically after 1 minute; no permanent locks.
const loginLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 5, // 5 failed attempts per IP per minute
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many login attempts. Please try again later.'
  }
});

const handleLogin = (req, res) => {
  const { username, password } = req.body;
  
  db.get('SELECT * FROM users WHERE username = ?', [username], (err, user) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!user) return res.status(400).json({ error: 'User not found' });
    
    bcrypt.compare(password, user.password_hash, (err, result) => {
      if (result) {
        const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, { expiresIn: '24h' });
        let userPermissions = {};
        try {
          userPermissions = user.permissions ? (typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions) : {};
        } catch (e) {
          userPermissions = {};
        }
        res.json({ token, role: user.role, name: user.name, permissions: userPermissions });
      } else {
        res.status(400).json({ error: 'Invalid password' });
      }
    });
  });
};

app.post('/api/login', loginLimiter, handleLogin);
app.post('/api/auth/login', loginLimiter, handleLogin);

// --- PATIENT ROUTES ---

// Helper: Concurrency-safe yearly Skinssence ID (e.g. S270001, S270002 ... S280001)
// Legacy IDs (S1..S3656) remain untouched; new registrations start at 0001 each calendar year (IST)
const allocateNextPatientId = async () => {
  const yearCode = getPatientIdYearCode();
  const seqName = `patient_s_number_${yearCode}`;
  const nextVal = await getNextSequenceVal(seqName, 1);
  return formatYearlyPatientId(yearCode, nextVal);
};

const generateNextId = (callback) => {
  const yearCode = getPatientIdYearCode();
  const prefix = `S${yearCode}`;
  const pattern = new RegExp(`^S${yearCode}(\\d{4,})$`);

  allocateNextPatientId()
    .then(newId => callback(newId))
    .catch(err => {
      console.error('Sequence generator error, using max fallback:', err.message);
      db.all(`SELECT skinssence_id FROM patients WHERE skinssence_id LIKE ?`, [`${prefix}%`], (errF, rows) => {
        let maxNum = 0;
        for (const r of (rows || [])) {
          const m = String(r.skinssence_id || '').trim().toUpperCase().match(pattern);
          if (m) {
            const n = parseInt(m[1], 10);
            if (Number.isFinite(n) && n > maxNum) maxNum = n;
          }
        }
        callback(formatYearlyPatientId(yearCode, maxNum + 1));
      });
    });
};

// Check if Mobile Exists (For Registration Warning)
app.get('/api/patients/check-mobile/:mobile', authenticateToken, (req, res) => {
  const mobile = req.params.mobile;
  db.get('SELECT COUNT(*) as count FROM patients WHERE mobile = ?', [mobile], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ exists: row.count > 0 });
  });
});

app.post('/api/patients', authenticateToken, idempotencyMiddleware, async (req, res) => {
  let { first_name, last_name, mobile, force_duplicate, dob, gender, email, emergency_mobile, address, city, concerns, other_concern, upcoming_event, event_date, last_hair_procedure, last_hair_procedure_date } = req.body;
  
  if (!first_name || !last_name || !mobile || !city) {
    return res.status(400).json({ error: 'Missing mandatory fields: First Name, Last Name, Mobile, or City' });
  }

  if (force_duplicate) {
    mobile = `${mobile} - ${first_name}`;
  }

  try {
    const newSkinssenceId = await allocateNextPatientId();

    const chargeConsultation = req.body.charge_consultation !== false && req.body.charge_consultation !== 'false';
    const cFee = chargeConsultation ? (parseFloat(req.body.consultation_fee) !== undefined && !isNaN(parseFloat(req.body.consultation_fee)) ? parseFloat(req.body.consultation_fee) : 400) : 0;
    const rawPayMode = req.body.consultation_payment_mode || 'CASH';
    const payMode = rawPayMode.includes('(') ? rawPayMode : rawPayMode.toUpperCase();
    const nowIso = new Date().toISOString();
    const staffId = req.user?.id || 1;

    const result = await db.withTransaction(async (tx) => {
      // 1. Insert patient record
      const insPat = await tx.run(
        `INSERT INTO patients (skinssence_id, first_name, last_name, mobile, dob, gender, email, emergency_mobile, address, city) 
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newSkinssenceId, first_name||null, last_name||null, mobile||null, dob||null, gender||null, email||null, emergency_mobile||null, address||null, city||null]
      );
      const patientId = insPat.lastID;

      // 2. Insert concerns
      await tx.run(
        `INSERT INTO skin_concerns (patient_id, concerns, other_concern, upcoming_event, event_date, last_hair_procedure, last_hair_procedure_date)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [patientId, JSON.stringify(concerns || []), other_concern||null, upcoming_event ? 1 : 0, event_date||null, last_hair_procedure||null, last_hair_procedure_date||null]
      );

      let visitId = null;

      // 3. Insert visit & payment if consultation fee
      if (cFee > 0) {
        const insV = await tx.run(
          `INSERT INTO visits (
            patient_id, staff_id, planned_procedures, consultation_fee, visit_date,
            subtotal, discount_type, discount_value, discount_amount, net_payable
          ) VALUES (?, ?, 'CONSULTATION', ?, ?, ?, 'NONE', 0, 0, ?)`,
          [patientId, staffId, cFee, nowIso, cFee, cFee]
        );
        visitId = insV.lastID;

        await tx.run(
          `INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose)
           VALUES (?, ?, ?, ?, ?, 'VISIT')`,
          [visitId, patientId, payMode, cFee, nowIso]
        );
      } else {
        const insV = await tx.run(
          `INSERT INTO visits (
            patient_id, staff_id, planned_procedures, consultation_fee, visit_date,
            subtotal, discount_type, discount_value, discount_amount, net_payable
          ) VALUES (?, ?, 'CONSULTATION (WAIVED)', 0, ?, 0, 'NONE', 0, 0, 0)`,
          [patientId, staffId, nowIso]
        );
        visitId = insV.lastID;
      }

      return {
        message: 'Patient Registered Successfully',
        skinssence_id: newSkinssenceId,
        patient_id: patientId,
        visit_id: visitId,
        consultation_fee: cFee,
        payment_mode: cFee > 0 ? payMode : null
      };
    });

    res.json(result);

    // Asynchronous Google Contacts Sync (non-blocking)
    googleContactsService.syncPatientContact({
      first_name,
      last_name,
      skinssence_id: result.skinssence_id,
      mobile,
      dob,
      gender,
      email,
      city
    }).catch(err => console.error('[GoogleSync Background Error]', err));
  } catch (err) {
    console.error('Patient registration failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/patients/:id', authenticateToken, (req, res) => {
  const { first_name, last_name, mobile, dob, gender, email, address, city } = req.body;
  const id = req.params.id;
  db.run(
    'UPDATE patients SET first_name = ?, last_name = ?, mobile = ?, dob = ?, gender = ?, email = ?, address = ?, city = ? WHERE id = ?',
    [first_name||null, last_name||null, mobile||null, dob||null, gender||null, email||null, address||null, city||null, id],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Patient updated successfully' });

      // Asynchronously update Google Contacts (non-blocking)
      db.get('SELECT skinssence_id FROM patients WHERE id = ?', [id], (e, row) => {
        if (!e && row) {
          googleContactsService.syncPatientContact({
            first_name,
            last_name,
            skinssence_id: row.skinssence_id,
            mobile,
            dob,
            gender,
            email,
            city
          }).catch(err => console.error('[GoogleSync Background Error]', err));
        }
      });
    }
  );
});

app.delete('/api/patients/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'DOCTOR' && req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const id = req.params.id;

  try {
    const existingPatient = await db.getAsync('SELECT * FROM patients WHERE id = ?', [id]);
    if (!existingPatient) {
      return res.status(404).json({ error: 'Patient not found' });
    }

    await db.withTransaction(async (tx) => {
      await tx.run('DELETE FROM skin_concerns WHERE patient_id = ?', [id]);
      await tx.run('DELETE FROM wallet_transactions WHERE patient_id = ?', [id]);
      await tx.run('DELETE FROM packages WHERE patient_id = ?', [id]);
      await tx.run('DELETE FROM patient_packages WHERE patient_id = ?', [id]);

      const visits = await tx.all('SELECT id FROM visits WHERE patient_id = ?', [id]);
      if (visits && visits.length > 0) {
        const placeholders = visits.map(() => '?').join(',');
        const visitIds = visits.map(r => r.id);
        await tx.run(`DELETE FROM procedures WHERE visit_id IN (${placeholders})`, visitIds);
        await tx.run(`DELETE FROM medicines WHERE visit_id IN (${placeholders})`, visitIds);
        await tx.run(`DELETE FROM payments WHERE visit_id IN (${placeholders})`, visitIds);
        await tx.run(`DELETE FROM visits WHERE patient_id = ?`, [id]);
      }

      await tx.run('DELETE FROM patients WHERE id = ?', [id]);
    });

    writeAudit(req.user, 'DELETE_PATIENT', 'PATIENTS', id, existingPatient, null, req.body?.reason || 'Patient deleted by admin');
    res.json({ message: 'Patient completely deleted' });
  } catch (err) {
    console.error('Delete patient failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

function sortPatientsNewestFirst(patients) {
  if (!Array.isArray(patients)) return [];
  const parseTs = (dStr) => {
    if (!dStr || typeof dStr !== 'string') return 0;
    const s = dStr.trim();
    if (/^\d{1,2}\/\d{1,2}\/\d{4}/.test(s)) {
      const parts = s.split(' ');
      const dParts = parts[0].split('/');
      const tParts = parts[1] ? parts[1].split(':') : ['00', '00', '00'];
      const dt = new Date(
        parseInt(dParts[2], 10),
        parseInt(dParts[1], 10) - 1,
        parseInt(dParts[0], 10),
        parseInt(tParts[0] || 0, 10),
        parseInt(tParts[1] || 0, 10),
        parseInt(tParts[2] || 0, 10)
      ).getTime();
      return isNaN(dt) ? 0 : dt;
    }
    const t = new Date(s).getTime();
    return isNaN(t) ? 0 : t;
  };

  return patients.sort((a, b) => {
    const timeA = parseTs(a.created_at);
    const timeB = parseTs(b.created_at);
    if (timeB !== timeA && timeA > 0 && timeB > 0) {
      return timeB - timeA;
    }
    return (b.id || 0) - (a.id || 0);
  });
}

// Search Patient (Ordered with newest registered clients first)
app.get('/api/patients/search', authenticateToken, (req, res) => {
  const query = req.query.query || req.query.q || ''; 
  const sql = `
    SELECT * FROM patients 
    WHERE skinssence_id LIKE ? OR mobile LIKE ? OR first_name LIKE ? OR last_name LIKE ? 
    ORDER BY id DESC 
    LIMIT 100
  `;
  const likeQuery = `%${query}%`;
  
  db.all(sql, [likeQuery, likeQuery, likeQuery, likeQuery], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const sorted = sortPatientsNewestFirst(rows || []);
    res.json(sorted.slice(0, 50));
  });
});

// Recent Patients for Skinssence Lite Portal
app.get('/api/patients/recent', authenticateToken, (req, res) => {
  const sql = `
    SELECT id, skinssence_id, first_name, last_name, mobile, city, gender, dob, created_at
    FROM patients 
    ORDER BY id DESC 
    LIMIT 25
  `;
  db.all(sql, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// Fetch Single Patient by S-Number
app.get('/api/patients/by-snumber/:snumber', authenticateToken, (req, res) => {
  const sn = (req.params.snumber || '').trim();
  db.get(`
    SELECT p.*, s.concerns, s.other_concern, s.upcoming_event, s.event_date, s.last_hair_procedure, s.last_hair_procedure_date 
    FROM patients p 
    LEFT JOIN skin_concerns s ON p.id = s.patient_id 
    WHERE UPPER(TRIM(p.skinssence_id)) = UPPER(?)
       OR UPPER(TRIM(p.skinssence_id)) = UPPER('S' || ?)
       OR UPPER(TRIM('S' || p.skinssence_id)) = UPPER(?)
    LIMIT 1
  `, [sn, sn, sn], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: 'Patient not found' });
    res.json(row);
  });
});

// Fetch Single Patient by ID (numeric ID or S-Number)
app.get('/api/patients/:id', authenticateToken, (req, res) => {
  const param = (req.params.id || '').trim();
  const isNumeric = /^\d+$/.test(param);
  const query = isNumeric 
    ? `SELECT p.*, s.concerns, s.other_concern, s.upcoming_event, s.event_date, s.last_hair_procedure, s.last_hair_procedure_date 
       FROM patients p 
       LEFT JOIN skin_concerns s ON p.id = s.patient_id 
       WHERE p.id = ? LIMIT 1`
    : `SELECT p.*, s.concerns, s.other_concern, s.upcoming_event, s.event_date, s.last_hair_procedure, s.last_hair_procedure_date 
       FROM patients p 
       LEFT JOIN skin_concerns s ON p.id = s.patient_id 
       WHERE UPPER(TRIM(p.skinssence_id)) = UPPER(?)
          OR UPPER(TRIM(p.skinssence_id)) = UPPER('S' || ?)
          OR UPPER(TRIM('S' || p.skinssence_id)) = UPPER(?)
       LIMIT 1`;
  const params = isNumeric ? [parseInt(param, 10)] : [param, param, param];
  db.get(query, params, (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: 'Patient not found' });
    res.json(row);
  });
});

// Get all patients (Doctor only)
app.get('/api/patients', authenticateToken, authorizeRole('DOCTOR'), (req, res) => {
  db.all('SELECT * FROM patients ORDER BY id DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const sorted = sortPatientsNewestFirst(rows || []);
    res.json(sorted);
  });
});

// --- PACKAGES ROUTES ---
app.get('/api/packages/:patient_id', authenticateToken, (req, res) => {
  const patient_id = req.params.patient_id;
  db.all(
    'SELECT * FROM packages WHERE patient_id = ? AND used_sessions < total_sessions ORDER BY id DESC',
    [patient_id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// ============================================================
// MASTER PROCEDURES CATALOG (LOCKED NAMES, FLEXIBLE PRICING)
// ============================================================

// Intelligent string normalizer for duplicate & similarity detection
function normalizeProcName(str) {
  if (!str) return '';
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Calculate word token overlap and stripped substring similarity (0 to 1)
function calcSimilarity(str1, str2) {
  const norm1 = normalizeProcName(str1);
  const norm2 = normalizeProcName(str2);
  if (norm1 === norm2) return 1.0;
  if (norm1.includes(norm2) || norm2.includes(norm1)) return 0.85;

  const stripped1 = norm1.replace(/\s+/g, '');
  const stripped2 = norm2.replace(/\s+/g, '');
  if (stripped1 === stripped2) return 0.95;
  if (stripped1.includes(stripped2) || stripped2.includes(stripped1)) return 0.8;

  const tokens1 = new Set(norm1.split(' ').filter(w => w.length > 1));
  const tokens2 = new Set(norm2.split(' ').filter(w => w.length > 1));
  if (tokens1.size === 0 || tokens2.size === 0) return 0;

  let common = 0;
  tokens1.forEach(t => { if (tokens2.has(t)) common++; });
  const total = new Set([...tokens1, ...tokens2]).size;
  return total > 0 ? (common / total) : 0;
}

// 1. GET Master Procedures with Dynamic Reference Prices (Non-binding, no locked price)
app.get('/api/procedures/master', authenticateToken, (req, res) => {
  const includeInactive = req.query.include_inactive === 'true' || req.query.all === 'true';
  const sql = includeInactive 
    ? 'SELECT * FROM master_procedures ORDER BY active DESC, name ASC'
    : 'SELECT * FROM master_procedures WHERE active = 1 OR active IS NULL ORDER BY name ASC';

  db.all(sql, [], (err, procs) => {
    if (err) return res.status(500).json({ error: err.message });

    // Fetch dynamic reference price stats from actual transactions
    db.all(`
      SELECT procedure_id, 
             COUNT(*) as total_sessions,
             ROUND(AVG(amount), 2) as avg_price,
             MIN(amount) as min_price,
             MAX(amount) as max_price
      FROM procedures 
      WHERE amount > 0 AND procedure_id IS NOT NULL
      GROUP BY procedure_id
    `, [], (err2, statsRows) => {
      const statsMap = {};
      (statsRows || []).forEach(s => { statsMap[s.procedure_id] = s; });

      // Fetch last used price for each procedure
      db.all(`
        SELECT p.procedure_id, p.amount as last_price
        FROM procedures p
        INNER JOIN (
          SELECT procedure_id, MAX(id) as max_id 
          FROM procedures 
          WHERE amount > 0 AND procedure_id IS NOT NULL 
          GROUP BY procedure_id
        ) latest ON p.id = latest.max_id
      `, [], (err3, lastRows) => {
        (lastRows || []).forEach(l => {
          if (statsMap[l.procedure_id]) statsMap[l.procedure_id].last_price = l.last_price;
          else statsMap[l.procedure_id] = { last_price: l.last_price };
        });

        const enhanced = (procs || []).map(p => {
          const s = statsMap[p.id] || {};
          return {
            id: p.id,
            code: p.code || `P${String(p.id).padStart(3, '0')}`,
            name: p.name,
            category: p.category || 'General',
            description: p.description || '',
            active: p.active !== 0 ? 1 : 0,
            created_at: p.created_at,
            updated_at: p.updated_at,
            // Non-binding dynamic price references (No locked price!)
            avg_price: s.avg_price || 0,
            last_price: s.last_price || 0,
            total_sessions: s.total_sessions || 0
          };
        });

        res.json(enhanced);
      });
    });
  });
});

// 2. POST Add New Procedure with Intelligent Duplicate & Similarity Engine
app.post('/api/procedures/master', authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Only Doctors and Admins can add to the Master Procedure Catalog.' });
  }

  const { name, category, description, force_create } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Procedure name is required' });

  const cleanName = name.trim().toUpperCase();
  const cleanCat = (category && category.trim()) ? category.trim() : 'General';
  const cleanDesc = (description && description.trim()) ? description.trim() : '';
  const inputNorm = normalizeProcName(cleanName);

  db.all('SELECT * FROM master_procedures', [], (err, allProcs) => {
    if (err) return res.status(500).json({ error: err.message });

    // A. Exact duplicate check (normalized)
    const exactMatch = (allProcs || []).find(p => normalizeProcName(p.name) === inputNorm);
    if (exactMatch) {
      return res.status(409).json({
        error: `Procedure already exists as [${exactMatch.code || 'P' + exactMatch.id}] "${exactMatch.name}" (${exactMatch.category}).`,
        existing: exactMatch
      });
    }

    // B. Fuzzy / Related / Similar Treatment Name check
    let mostSimilar = null;
    let highestSim = 0;

    (allProcs || []).forEach(p => {
      const sim = calcSimilarity(cleanName, p.name);
      if (sim > highestSim) {
        highestSim = sim;
        mostSimilar = p;
      }
    });

    // If similarity >= 0.45 and not confirmed with force_create, warn user with prompt
    if (highestSim >= 0.45 && !force_create && mostSimilar) {
      return res.status(200).json({
        warning: true,
        similar: true,
        existing: {
          id: mostSimilar.id,
          code: mostSimilar.code || `P${String(mostSimilar.id).padStart(3, '0')}`,
          name: mostSimilar.name,
          category: mostSimilar.category
        },
        message: `Similar procedure already present: [${mostSimilar.code || 'P' + mostSimilar.id}] "${mostSimilar.name}" (${mostSimilar.category}). Do you still want to add this new procedure?`
      });
    }

    // C. Generate next sequential Pxxx code
    let maxPNum = 0;
    (allProcs || []).forEach(p => {
      if (p.code && p.code.startsWith('P')) {
        const num = parseInt(p.code.substring(1), 10);
        if (!isNaN(num) && num > maxPNum) maxPNum = num;
      }
      if (p.id > maxPNum) maxPNum = p.id;
    });
    const nextCode = `P${String(maxPNum + 1).padStart(3, '0')}`;
    const nowStr = new Date().toISOString();

    db.run(
      'INSERT INTO master_procedures (code, name, category, description, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      [nextCode, cleanName, cleanCat, cleanDesc, nowStr, nowStr],
      function (insertErr) {
        if (insertErr) return res.status(500).json({ error: insertErr.message });
        const newId = this.lastID;
        res.json({
          message: `Procedure "${cleanName}" added successfully as ${nextCode}`,
          procedure: {
            id: newId,
            code: nextCode,
            name: cleanName,
            category: cleanCat,
            description: cleanDesc,
            active: 1
          }
        });
      }
    );
  });
});

// 3. PUT Update Master Procedure Details (Admin/Doctor)
app.put('/api/procedures/master/:id', authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const { name, category, description, active } = req.body;
  const nowStr = new Date().toISOString();

  db.run(
    'UPDATE master_procedures SET name=?, category=?, description=?, active=?, updated_at=? WHERE id=?',
    [name.trim().toUpperCase(), category || 'General', description || '', active !== undefined ? active : 1, nowStr, req.params.id],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Master procedure updated successfully' });
    }
  );
});

// 4. DELETE / Inactivate Master Procedure (Soft toggle to preserve history)
app.delete('/api/procedures/master/:id', authenticateToken, async (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  const id = req.params.id;
  try {
    const existing = await db.getAsync('SELECT * FROM master_procedures WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Master procedure not found' });
    const nowStr = new Date().toISOString();
    await db.runAsync('UPDATE master_procedures SET active = 0, updated_at = ? WHERE id = ?', [nowStr, id]);
    writeAudit(req.user, 'PROCEDURE_MASTER_DEACTIVATE', 'master_procedures', id, existing, { active: 0 }, 'Deactivated master procedure');
    res.json({ message: 'Procedure deactivated successfully. Historical records preserved.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. POST Merge Procedures (Admin feature to merge variations into one master procedure)
app.post('/api/procedures/master/merge', authenticateToken, async (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Only Admins can merge master procedures.' });
  }

  const { source_id, target_id } = req.body;
  if (!source_id || !target_id || source_id === target_id) {
    return res.status(400).json({ error: 'Valid and distinct source and target procedure IDs are required.' });
  }

  try {
    const targetProc = await db.getAsync('SELECT * FROM master_procedures WHERE id = ?', [target_id]);
    if (!targetProc) {
      return res.status(404).json({ error: 'Target procedure not found' });
    }

    const sourceProc = await db.getAsync('SELECT * FROM master_procedures WHERE id = ?', [source_id]);
    if (!sourceProc) {
      return res.status(404).json({ error: 'Source procedure not found' });
    }

    const nowStr = new Date().toISOString();
    const retiredDesc = `${sourceProc.description || ''} [Merged into ${targetProc.code || 'P' + targetProc.id} - ${targetProc.name}]`.trim();

    let reallocated = 0;
    await db.withTransaction(async (tx) => {
      // Reassign all procedures transactions from source to target
      const updateRes = await tx.run(
        'UPDATE procedures SET procedure_id = ?, name = ? WHERE procedure_id = ? OR UPPER(TRIM(name)) = UPPER(TRIM(?))',
        [target_id, targetProc.name, source_id, sourceProc.name]
      );
      reallocated = updateRes.changes || 0;

      // Soft-retire the source procedure with an audit note
      await tx.run(
        'UPDATE master_procedures SET active = 0, description = ?, updated_at = ? WHERE id = ?',
        [retiredDesc, nowStr, source_id]
      );
    });

    writeAudit(
      req.user,
      'PROCEDURE_MASTER_MERGE',
      'master_procedures',
      source_id,
      { source_id, source_name: sourceProc.name },
      { target_id, target_name: targetProc.name, reallocated_count: reallocated },
      `Merged procedure "${sourceProc.name}" into "${targetProc.name}"`
    );

    res.json({
      message: `Successfully merged "${sourceProc.name}" into [${targetProc.code}] "${targetProc.name}". ${reallocated} historical records updated.`,
      reallocated_count: reallocated
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- VISIT ENTRY ROUTES ---

app.post('/api/visits', authenticateToken, idempotencyMiddleware, async (req, res) => {
  const { patient_id, procedure_name, notes, procedure_amount, medicine_details, medicine_amount, payment_mode, amount_received, planned_procedures, package_sold, package_redeemed_id, existing_visit_id, split_payments } = req.body;
  const staff_id = req.user.id;
  const { 
    subtotal: rawSubtotal, 
    discount_type, 
    discount_value, 
    discount_amount, 
    net_payable: rawNetPayable 
  } = req.body;

  if (!patient_id) {
    return res.status(400).json({ error: 'Patient ID is required' });
  }

  // Financial validation for procedures
  if (req.body.procedures && Array.isArray(req.body.procedures)) {
    for (const p of req.body.procedures) {
      const pAmt = parseFloat(p.amount);
      if (!Number.isFinite(pAmt) || pAmt < 0) {
        return res.status(400).json({ error: 'Procedure amount must be a valid non-negative number' });
      }
    }
  } else if (procedure_amount !== undefined && procedure_amount !== null && procedure_amount !== '') {
    const pAmt = parseFloat(procedure_amount);
    if (!Number.isFinite(pAmt) || pAmt < 0) {
      return res.status(400).json({ error: 'Procedure amount must be a valid non-negative number' });
    }
  }

  // Financial validation for medicine amount
  if (medicine_amount !== undefined && medicine_amount !== null && medicine_amount !== '') {
    const mAmt = parseFloat(medicine_amount);
    if (!Number.isFinite(mAmt) || mAmt < 0) {
      return res.status(400).json({ error: 'Medicine amount must be a valid non-negative number' });
    }
  }

  // Financial validation for package sold
  if (package_sold) {
    const pkgAmt = parseFloat(package_sold.amount);
    const pkgSessions = parseInt(package_sold.total_sessions, 10);
    if (!Number.isFinite(pkgAmt) || pkgAmt < 0) {
      return res.status(400).json({ error: 'Package amount must be a valid non-negative number' });
    }
    if (!Number.isFinite(pkgSessions) || pkgSessions <= 0) {
      return res.status(400).json({ error: 'Package total sessions must be at least 1' });
    }
  }

  try {
    let consultation_fee = parseFloat(req.body.consultation_fee);
    if (!Number.isFinite(consultation_fee) || consultation_fee < 0) consultation_fee = 0;

    let hasProcWithFee = false;
    if (req.body.procedures && Array.isArray(req.body.procedures)) {
      hasProcWithFee = req.body.procedures.some(p => (parseFloat(p.amount) || 0) > 0);
    } else if (parseFloat(req.body.procedure_amount) > 0) {
      hasProcWithFee = true;
    }

    if (hasProcWithFee || package_redeemed_id) {
      consultation_fee = 0;
    }
    const finalVisitDate = req.body.visit_date || new Date().toISOString();
    const targetDateStr = (finalVisitDate || '').split('T')[0];

    const userRoleVisits = (req.user?.role || '').toUpperCase();
    let currentActiveSessionNum = 1;
    try {
      const sessionInfoVisits = await getActiveSessionForDate(targetDateStr);
      if (!sessionInfoVisits.can_transact && userRoleVisits !== 'ADMIN' && userRoleVisits !== 'DOCTOR') {
        return res.status(403).json({
          error: 'All clinic sessions for this date are closed. Please ask an Administrator to reopen the session before recording new transactions.'
        });
      }
      currentActiveSessionNum = sessionInfoVisits?.session_num || 1;
    } catch (eSess) {
      console.warn('Session check warning in /api/visits:', eSess.message);
    }

    let procSum = 0;
    if (req.body.procedures && Array.isArray(req.body.procedures)) {
      procSum = req.body.procedures.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
    } else if (req.body.procedure_amount) {
      procSum = parseFloat(req.body.procedure_amount) || 0;
    }

    const result = await db.withTransaction(async (tx) => {
      // 1. Verify package redemption if specified
      if (package_redeemed_id) {
        const pkgRow = await tx.get(
          'SELECT id, patient_id, total_sessions, sessions_used FROM patient_packages WHERE id = ?',
          [package_redeemed_id]
        );
        if (!pkgRow) throw new Error('Redeemed package not found');
        if (String(pkgRow.patient_id) !== String(patient_id)) {
          throw new Error('Redeemed package does not belong to this patient');
        }
        if ((pkgRow.sessions_used || 0) >= (pkgRow.total_sessions || 0)) {
          throw new Error('Package has no remaining sessions to redeem');
        }
      }

      // Check if pharmacy sale already exists for this patient on this date
      const existingPharmVisit = await tx.get(
        `SELECT id FROM visits WHERE patient_id = ? AND planned_procedures = 'PHARMACY SALE' AND date(visit_date) = date(?) LIMIT 1`,
        [patient_id, targetDateStr]
      );

      const isSeparatePharmacySale = !!existingPharmVisit;
      const medSum = isSeparatePharmacySale ? 0 : (parseFloat(req.body.medicine_amount) || 0);
      const calculatedSubtotal = consultation_fee + procSum + medSum;
      const rawSubNum = parseFloat(rawSubtotal);
      const finalSubtotal = rawSubtotal !== undefined && rawSubtotal !== null && Number.isFinite(rawSubNum) && rawSubNum >= 0
        ? (isSeparatePharmacySale && rawSubNum > procSum + consultation_fee ? (procSum + consultation_fee) : rawSubNum)
        : calculatedSubtotal;

      const finalDiscType = (discount_type || 'NONE').toUpperCase();
      const rawDiscVal = parseFloat(discount_value);
      const finalDiscVal = Number.isFinite(rawDiscVal) && rawDiscVal >= 0 ? (finalDiscType === 'PERCENTAGE' ? Math.min(100, rawDiscVal) : rawDiscVal) : 0;
      const rawDiscAmt = parseFloat(discount_amount);
      const finalDiscAmt = Number.isFinite(rawDiscAmt) && rawDiscAmt >= 0 ? Math.min(finalSubtotal, rawDiscAmt) : 0;
      const rawNet = parseFloat(rawNetPayable);
      const finalNetPayable = rawNetPayable !== undefined && rawNetPayable !== null && Number.isFinite(rawNet) && rawNet >= 0
        ? (isSeparatePharmacySale && rawNet > finalSubtotal ? finalSubtotal : rawNet)
        : Math.max(0, finalSubtotal - finalDiscAmt);

      let visit_id;
      if (existing_visit_id) {
        await tx.run(`
          UPDATE visits SET
            staff_id = ?,
            planned_procedures = ?,
            consultation_fee = ?,
            subtotal = ?,
            discount_type = ?,
            discount_value = ?,
            discount_amount = ?,
            net_payable = ?
          WHERE id = ?
        `, [
          staff_id, planned_procedures || 'CONSULTATION', consultation_fee,
          finalSubtotal, finalDiscType, finalDiscVal, finalDiscAmt, finalNetPayable,
          existing_visit_id
        ]);
        visit_id = existing_visit_id;
      } else {
        const insV = await tx.run(`
          INSERT INTO visits (
            patient_id, staff_id, planned_procedures, consultation_fee, visit_date,
            subtotal, discount_type, discount_value, discount_amount, net_payable
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          patient_id, staff_id, planned_procedures || '', consultation_fee, finalVisitDate,
          finalSubtotal, finalDiscType, finalDiscVal, finalDiscAmt, finalNetPayable
        ]);
        visit_id = insV.lastID;
      }

      // Add Procedures
      if (req.body.procedures && Array.isArray(req.body.procedures)) {
        for (const p of req.body.procedures) {
          if (p.name && p.name.trim() !== '') {
            await tx.run(
              'INSERT INTO procedures (visit_id, procedure_id, name, notes, amount, area) VALUES (?, ?, ?, ?, ?, ?)',
              [visit_id, p.procedure_id || null, p.name.trim(), notes || '', parseFloat(p.amount) || 0, p.area || '']
            );
          }
        }
      } else if (req.body.procedure_name && req.body.procedure_name.trim() !== '') {
        await tx.run(
          'INSERT INTO procedures (visit_id, name, notes, amount, area) VALUES (?, ?, ?, ?, ?)',
          [visit_id, req.body.procedure_name.trim(), notes || '', parseFloat(req.body.procedure_amount) || 0, req.body.area || '']
        );
      }

      // Package Redeemed usage count
      if (package_redeemed_id) {
        await tx.run('UPDATE patient_packages SET sessions_used = sessions_used + 1 WHERE id = ?', [package_redeemed_id]);
      }

      // Package Sold
      if (package_sold) {
        await tx.run(
          'INSERT INTO procedures (visit_id, name, notes, amount) VALUES (?, ?, ?, ?)',
          [visit_id, `[Package Sold] ${package_sold.name}`, 'Prepaid Package', package_sold.amount]
        );
        await tx.run(
          'INSERT INTO packages (patient_id, package_name, total_sessions) VALUES (?, ?, ?)',
          [patient_id, package_sold.name, package_sold.total_sessions]
        );
        await tx.run(
          'INSERT INTO patient_packages (patient_id, package_name, total_sessions, sessions_used, price_paid, mode, staff_id, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)',
          [patient_id, package_sold.name, package_sold.total_sessions, package_sold.amount, payment_mode || 'CASH', staff_id, finalVisitDate]
        );
      }

      // Medicine
      if (medicine_details && !isSeparatePharmacySale) {
        await tx.run(
          'INSERT INTO medicines (visit_id, details, amount) VALUES (?, ?, ?)',
          [visit_id, medicine_details, parseFloat(medicine_amount) || 0]
        );
      }

      // Recalculate true cumulative subtotal & net_payable when appending to an existing visit
      let trueNetPayable = finalNetPayable;
      if (existing_visit_id) {
        const allProcsRow = await tx.get('SELECT COALESCE(SUM(amount), 0) as p_sum FROM procedures WHERE visit_id = ?', [visit_id]);
        const allMedsRow = await tx.get('SELECT COALESCE(SUM(amount), 0) as m_sum FROM medicines WHERE visit_id = ?', [visit_id]);
        const vRow = await tx.get('SELECT consultation_fee, discount_amount FROM visits WHERE id = ?', [visit_id]);
        const trueSub = (parseFloat(vRow?.consultation_fee) || 0) + (parseFloat(allProcsRow?.p_sum) || 0) + (parseFloat(allMedsRow?.m_sum) || 0);
        trueNetPayable = Math.max(0, trueSub - (parseFloat(vRow?.discount_amount) || 0));
        await tx.run('UPDATE visits SET subtotal = ?, net_payable = ? WHERE id = ?', [trueSub, trueNetPayable, visit_id]);
      }

      // Payments
      const payAmount = Math.max(0, parseFloat(amount_received) || 0);
      const prevRow = await tx.get('SELECT COALESCE(SUM(amount_received), 0) as already_paid FROM payments WHERE visit_id = ?', [visit_id]);
      const alreadyPaid = prevRow ? (parseFloat(prevRow.already_paid) || 0) : 0;
      const isIncrementalForExisting = Boolean(existing_visit_id && alreadyPaid > 0 && payAmount > 0 && (alreadyPaid + payAmount) <= (trueNetPayable + 0.01));
      const netToRecord = isIncrementalForExisting ? payAmount : (payAmount - alreadyPaid);

      if (netToRecord > 0 && payment_mode !== 'PACKAGE_REDEMPTION') {
        if (payment_mode === 'PREPAID_WALLET') {
          const patRow = await tx.get('SELECT wallet_balance FROM patients WHERE id = ?', [patient_id]);
          const curBal = patRow ? (parseFloat(patRow.wallet_balance) || 0) : 0;
          if (curBal < netToRecord) {
            throw new Error(`Insufficient wallet balance (₹${curBal.toFixed(2)}) for payment of ₹${netToRecord.toFixed(2)}`);
          }
          await tx.run('UPDATE patients SET wallet_balance = wallet_balance - ? WHERE id = ?', [netToRecord, patient_id]);
          await tx.run(
            'INSERT INTO wallet_transactions (patient_id, amount, type, description, mode, staff_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [patient_id, netToRecord, 'DEBIT', 'Used for Visit #' + visit_id, 'SYSTEM', staff_id, finalVisitDate]
          );
        }

        if (Array.isArray(split_payments) && split_payments.length > 0) {
          for (const sp of split_payments) {
            const spAmt = parseFloat(sp.amount) || 0;
            if (spAmt > 0) {
              await tx.run(
                'INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose, session_num) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [visit_id, patient_id, sp.mode || 'CASH', spAmt, finalVisitDate, 'VISIT', currentActiveSessionNum]
              );
            }
          }
        } else {
          await tx.run(
            'INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose, session_num) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [visit_id, patient_id, payment_mode || 'CASH', netToRecord, finalVisitDate, 'VISIT', currentActiveSessionNum]
          );
        }
      }

      return {
        message: 'Visit recorded successfully!',
        visit_id,
        subtotal: finalSubtotal,
        discount_amount: finalDiscAmt,
        net_payable: finalNetPayable
      };
    });

    res.json(result);
  } catch (err) {
    console.error('Visit recording error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/visits/:id', authenticateToken, async (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Only admins can delete visits' });
  }
  const visit_id = req.params.id;

  try {
    const existingVisit = await db.getAsync('SELECT * FROM visits WHERE id = ?', [visit_id]);
    if (!existingVisit) {
      return res.status(404).json({ error: 'Visit not found' });
    }

    const meds = await db.allAsync('SELECT details, amount FROM medicines WHERE visit_id = ?', [visit_id]);

    await db.withTransaction(async (tx) => {
      // Restore inventory for medicines if details parseable
      if (meds && meds.length > 0) {
        for (const med of meds) {
          if (med.details) {
            const parsed = parseMedicineDetails(med.details);
            if (parsed && parsed.name && parsed.qty > 0) {
              await tx.run('UPDATE inventory SET quantity = quantity + ? WHERE medicine_name = ?', [parsed.qty, parsed.name]);
            }
          }
        }
      }

      await tx.run('DELETE FROM procedures WHERE visit_id = ?', [visit_id]);
      await tx.run('DELETE FROM medicines WHERE visit_id = ?', [visit_id]);
      await tx.run('DELETE FROM payments WHERE visit_id = ?', [visit_id]);
      await tx.run('DELETE FROM visits WHERE id = ?', [visit_id]);
    });

    writeAudit(req.user, 'DELETE_VISIT', 'VISITS', visit_id, existingVisit, null, req.body?.reason || 'Visit deleted by admin');
    res.json({ message: 'Visit and all associated records deleted successfully!' });
  } catch (err) {
    console.error('Visit deletion failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Helper: Check if a date string/timestamp is from "Today" in Indian Standard Time (IST)
// --- CLINIC SESSIONS (STAFF-CONTROLLED SESSION 1 & 2) ---
async function getActiveSessionForDate(targetDate) {
  const tDate = (targetDate || getISTDate()).slice(0, 10);
  const sessions = await db.allAsync(
    'SELECT * FROM clinic_daily_sessions WHERE session_date = ? ORDER BY session_number ASC',
    [tDate]
  );

  const s1 = (sessions || []).find(s => s.session_number === 1);
  const s2 = (sessions || []).find(s => s.session_number === 2);

  // If no session 1 or session 1 is open
  if (!s1 || s1.status === 'OPEN') {
    return {
      session_num: 1,
      s1_status: s1 ? s1.status : 'OPEN',
      s2_status: s2 ? s2.status : 'NOT_STARTED',
      s1: s1 || null,
      s2: s2 || null,
      can_transact: true,
      active_session_name: 'Session 1 (Morning)'
    };
  }

  // Session 1 is CLOSED. Check Session 2
  if (!s2 || s2.status === 'OPEN') {
    return {
      session_num: 2,
      s1_status: 'CLOSED',
      s2_status: s2 ? s2.status : 'OPEN',
      s1,
      s2: s2 || null,
      can_transact: true,
      active_session_name: 'Session 2 (Evening)'
    };
  }

  // Both are CLOSED
  return {
    session_num: 2,
    s1_status: 'CLOSED',
    s2_status: 'CLOSED',
    s1,
    s2,
    can_transact: false,
    active_session_name: 'Both Sessions Closed (Full Day Finalized)'
  };
}

async function calculateSessionFinancialReports(targetDate) {
  const tDate = (targetDate || getISTDate()).slice(0, 10);
  const sessions = await db.allAsync(
    'SELECT * FROM clinic_daily_sessions WHERE session_date = ? ORDER BY session_number ASC',
    [tDate]
  );
  const s1 = (sessions || []).find(s => s.session_number === 1);
  const s1ClosedAt = s1 && s1.closed_at ? s1.closed_at : null;

  const payments = await db.allAsync(`
    SELECT * FROM payments 
    WHERE date(payment_date) = date(?) OR payment_date LIKE ?
    ORDER BY id ASC
  `, [tDate, `${tDate}%`]);

  const vIds = Array.from(new Set(payments.map(p => p.visit_id).filter(Boolean)));
  let visits = [];
  let procs = [];
  let meds = [];

  if (vIds.length > 0) {
    const placeholders = vIds.map(() => '?').join(',');
    visits = await db.allAsync(`SELECT * FROM visits WHERE id IN (${placeholders})`, vIds);
    procs = await db.allAsync(`SELECT * FROM procedures WHERE visit_id IN (${placeholders})`, vIds);
    meds = await db.allAsync(`SELECT * FROM medicines WHERE visit_id IN (${placeholders})`, vIds);
  }

  const reports = {
    session_1: { procedure_collection: 0, medicine_collection: 0, grand_total: 0, count: 0 },
    session_2: { procedure_collection: 0, medicine_collection: 0, grand_total: 0, count: 0 },
    full_day: { procedure_collection: 0, medicine_collection: 0, grand_total: 0, count: 0 }
  };

  payments.forEach(pay => {
    const amt = parseFloat(pay.amount_received) || 0;
    if (amt <= 0) return;

    let sNum = pay.session_num;
    if (sNum !== 1 && sNum !== 2) {
      if (s1ClosedAt) {
        sNum = (pay.payment_date <= s1ClosedAt) ? 1 : 2;
      } else {
        const timePart = (pay.payment_date || '').includes('T') ? pay.payment_date.split('T')[1] : '';
        const hour = parseInt(timePart.slice(0, 2), 10) || 12;
        sNum = hour < 10 ? 1 : 2;
      }
    }

    const v = visits.find(v => v.id === pay.visit_id);
    let procPart = 0;
    let medPart = 0;

    if (!v) {
      if (pay.purpose === 'PHARMACY') medPart = amt;
      else procPart = amt;
    } else {
      const cFee = parseFloat(v.consultation_fee) || 0;
      const vProcs = procs.filter(p => p.visit_id === v.id);
      const vMeds = meds.filter(m => m.visit_id === v.id);
      const procSum = vProcs.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0) + cFee;
      const medSum = vMeds.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
      const totalBilled = procSum + medSum;

      if (pay.purpose === 'PHARMACY' || (totalBilled > 0 && procSum === 0)) {
        medPart = amt;
      } else if (medSum === 0) {
        procPart = amt;
      } else if (totalBilled > 0) {
        const ratio = procSum / totalBilled;
        procPart = Math.round(amt * ratio * 100) / 100;
        medPart = Math.round((amt - procPart) * 100) / 100;
      } else {
        procPart = amt;
      }
    }

    const targetKey = sNum === 1 ? 'session_1' : 'session_2';
    reports[targetKey].procedure_collection += procPart;
    reports[targetKey].medicine_collection += medPart;
    reports[targetKey].grand_total += amt;
    reports[targetKey].count += 1;

    reports.full_day.procedure_collection += procPart;
    reports.full_day.medicine_collection += medPart;
    reports.full_day.grand_total += amt;
    reports.full_day.count += 1;
  });

  ['session_1', 'session_2', 'full_day'].forEach(k => {
    reports[k].procedure_collection = Math.round(reports[k].procedure_collection * 100) / 100;
    reports[k].medicine_collection = Math.round(reports[k].medicine_collection * 100) / 100;
    reports[k].grand_total = Math.round(reports[k].grand_total * 100) / 100;
  });

  return reports;
}

function isTodayIST(dateInput) {
  if (!dateInput) return false;
  try {
    const options = { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' };
    const todayStr = new Intl.DateTimeFormat('en-CA', options).format(new Date()); // YYYY-MM-DD
    
    let targetDate;
    if (typeof dateInput === 'string' && dateInput.includes('T')) {
      targetDate = new Date(dateInput);
    } else if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateInput)) {
      targetDate = new Date(dateInput.substring(0, 10) + 'T12:00:00+05:30');
    } else {
      targetDate = new Date(dateInput);
    }
    
    if (isNaN(targetDate.getTime())) return false;
    const targetStr = new Intl.DateTimeFormat('en-CA', options).format(targetDate);
    return todayStr === targetStr;
  } catch (e) {
    return false;
  }
}

// Helper to find inventory item by name & batch with fallback matching
async function findInventoryItem(tx, medName, medBatch) {
  const cleanName = (medName || '').trim();
  const cleanBatch = (medBatch || '').trim();
  if (!cleanName) return null;

  // 1. Try name + batch exact
  if (cleanBatch) {
    const res = await tx.get(
      "SELECT id, medicine_name, batch_number, quantity, mrp FROM inventory WHERE LOWER(TRIM(medicine_name)) = LOWER(TRIM(?)) AND LOWER(TRIM(batch_number)) = LOWER(TRIM(?)) LIMIT 1",
      [cleanName, cleanBatch]
    );
    if (res) return res;
  }

  // 2. Try name exact
  const resName = await tx.get(
    "SELECT id, medicine_name, batch_number, quantity, mrp FROM inventory WHERE LOWER(TRIM(medicine_name)) = LOWER(TRIM(?)) ORDER BY quantity DESC LIMIT 1",
    [cleanName]
  );
  if (resName) return resName;

  // 3. Try collapsed whitespace
  const normalized = cleanName.replace(/\s+/g, ' ');
  const resNorm = await tx.get(
    "SELECT id, medicine_name, batch_number, quantity, mrp FROM inventory WHERE REPLACE(LOWER(medicine_name), '  ', ' ') = LOWER(?) ORDER BY quantity DESC LIMIT 1",
    [normalized]
  );
  if (resNorm) return resNorm;

  // 4. Try LIKE
  const resLike = await tx.get(
    "SELECT id, medicine_name, batch_number, quantity, mrp FROM inventory WHERE LOWER(medicine_name) LIKE ? ORDER BY quantity DESC LIMIT 1",
    [`%${normalized}%`]
  );
  if (resLike) return resLike;

  return null;
}

// GET /api/visits/:id/details - Fetch full bill breakdown for editing with role permission check
app.get('/api/visits/:id/details', authenticateToken, async (req, res) => {
  const visitId = parseInt(req.params.id, 10);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit ID' });

  try {
    const visit = await db.getAsync(`
      SELECT v.*, p.first_name, p.last_name, p.mobile, p.skinssence_id
      FROM visits v
      LEFT JOIN patients p ON v.patient_id = p.id
      WHERE v.id = ?
    `, [visitId]);

    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    const procs = await db.allAsync('SELECT * FROM procedures WHERE visit_id = ? ORDER BY id ASC', [visitId]);
    const meds = await db.allAsync('SELECT * FROM medicines WHERE visit_id = ? ORDER BY id ASC', [visitId]);
    const payments = await db.allAsync('SELECT * FROM payments WHERE visit_id = ? ORDER BY id ASC', [visitId]);

    // Check edit permission: Today's bill editable by Staff + Admin/Doctor; past bills editable by Admin/Doctor only
    const role = (req.user?.role || '').toUpperCase();
    const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');
    const isToday = isTodayIST(visit.visit_date || visit.created_at);
    const canEdit = isToday || isPrivileged;
    const restrictionReason = canEdit ? null : "Staff can only edit today's bills. Past bills can only be edited by Admin/Doctor.";

    res.json({
      visit,
      patient: {
        id: visit.patient_id,
        name: `${visit.first_name || ''} ${visit.last_name || ''}`.trim(),
        mobile: visit.mobile,
        skinssence_id: visit.skinssence_id
      },
      procedures: procs || [],
      medicines: meds || [],
      payments: payments || [],
      canEdit,
      isToday,
      userRole: role,
      restrictionReason
    });
  } catch (err) {
    console.error('Error fetching visit details:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/visits/:id - Edit prepared bill (procedures, fee, discount, payment, auto stock sync)
app.put('/api/visits/:id', authenticateToken, async (req, res) => {
  const visitId = parseInt(req.params.id, 10);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit ID' });

  const role = (req.user?.role || '').toUpperCase();
  const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');

  try {
    const existingVisit = await db.getAsync('SELECT * FROM visits WHERE id = ?', [visitId]);
    if (!existingVisit) return res.status(404).json({ error: 'Visit not found' });

    const visitDate = existingVisit.visit_date || existingVisit.created_at;
    const isToday = isTodayIST(visitDate);

    if (!isToday && !isPrivileged) {
      return res.status(403).json({
        error: "Permission denied: Staff can only edit today's bills. Past bills can only be edited by Admin/Doctor."
      });
    }

    const {
      consultation_fee,
      procedures = [],
      medicines: reqMeds,
      discount_type = 'NONE',
      discount_value = 0,
      discount_amount: reqDiscountAmount,
      planned_procedures,
      payment_mode = 'CASH',
      split_payments,
      amount_received,
      reason = 'Bill edited by user'
    } = req.body;

    // Calculate procedure total
    const procTotal = (procedures || []).reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);

    // Calculate medicine total
    let medTotal = 0;
    if (Array.isArray(reqMeds)) {
      medTotal = reqMeds.reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);
    } else {
      const existingMeds = await db.allAsync('SELECT amount FROM medicines WHERE visit_id = ?', [visitId]);
      medTotal = (existingMeds || []).reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);
    }

    const cFee = parseFloat(consultation_fee) || 0;
    const subtotal = cFee + procTotal + medTotal;

    // Discount calculation
    const dType = (discount_type || 'NONE').toUpperCase();
    const dVal = parseFloat(discount_value) || 0;
    let finalDiscountAmount = 0;
    if (dType === 'PERCENTAGE') {
      finalDiscountAmount = Math.round((subtotal * Math.min(100, Math.max(0, dVal))) / 100);
    } else if (dType === 'FLAT' || dType === 'FIXED') {
      finalDiscountAmount = Math.min(subtotal, Math.max(0, dVal));
    } else if (reqDiscountAmount !== undefined && reqDiscountAmount !== null) {
      finalDiscountAmount = Math.min(subtotal, Math.max(0, parseFloat(reqDiscountAmount) || 0));
    }

    const netPayable = Math.max(0, subtotal - finalDiscountAmount);
    
    // Check if split payment
    const isSplit = (payment_mode === 'SPLIT' || (Array.isArray(split_payments) && split_payments.length > 0));
    let finalPayment = 0;
    if (isSplit && Array.isArray(split_payments) && split_payments.length > 0) {
      finalPayment = split_payments.reduce((sum, sp) => sum + (parseFloat(sp.amount) || 0), 0);
    } else {
      finalPayment = (amount_received !== undefined && amount_received !== null)
        ? parseFloat(amount_received)
        : netPayable;
    }

    await db.withTransaction(async (tx) => {
      // 1. Update visit details
      await tx.run(`
        UPDATE visits 
        SET consultation_fee = ?,
            subtotal = ?,
            discount_type = ?,
            discount_value = ?,
            discount_amount = ?,
            net_payable = ?,
            planned_procedures = ?
        WHERE id = ?
      `, [
        cFee,
        subtotal,
        dType,
        dVal,
        finalDiscountAmount,
        netPayable,
        planned_procedures !== undefined ? planned_procedures : existingVisit.planned_procedures,
        visitId
      ]);

      // 2. Replace procedures list
      await tx.run('DELETE FROM procedures WHERE visit_id = ?', [visitId]);
      for (const p of procedures) {
        if (!p.name || !p.name.trim()) continue;
        await tx.run(`
          INSERT INTO procedures (visit_id, name, amount, notes, area, procedure_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `, [
          visitId,
          p.name.trim(),
          parseFloat(p.amount) || 0,
          p.notes ? p.notes.trim() : '',
          p.area ? p.area.trim() : '',
          p.procedure_id || null
        ]);
      }

      // 3. Replace medicines list if provided AND auto-adjust pharmacy stock
      if (Array.isArray(reqMeds)) {
        // Fetch existing medicines on the bill before modifying
        const existingMeds = await tx.all('SELECT * FROM medicines WHERE visit_id = ?', [visitId]);

        // Build map of previous items: key -> { name, batch, qty }
        const oldItemsMap = new Map();
        for (const em of (existingMeds || [])) {
          const parsed = parseMedicineDetails(em.details);
          const key = `${parsed.name.toLowerCase().trim()}|${(parsed.batch || '').toLowerCase().trim()}`;
          const current = oldItemsMap.get(key) || { name: parsed.name, batch: parsed.batch, qty: 0 };
          current.qty += (parsed.qty || 1);
          oldItemsMap.set(key, current);
        }

        const newItemsMap = new Map();
        for (const nm of reqMeds) {
          const rawName = (nm.name || nm.details || '').trim();
          if (!rawName) continue;
          const parsed = parseMedicineDetails(rawName);
          const finalName = (nm.name && !nm.name.includes('(Qty:')) ? nm.name.trim() : parsed.name;
          const batchStr = (nm.batch || parsed.batch || '').trim();
          const qty = parseInt(nm.qty || nm.quantity || parsed.qty, 10) || 1;
          const key = `${finalName.toLowerCase().trim()}|${batchStr.toLowerCase().trim()}`;
          const current = newItemsMap.get(key) || { name: finalName, batch: batchStr, qty: 0 };
          current.qty += qty;
          newItemsMap.set(key, current);
        }

        // Calculate delta for each item:
        // diff = oldQty - newQty
        // diff > 0 => items removed or made not sold: automatically RESTORE to inventory stock!
        // diff < 0 => items added or qty increased: automatically DEDUCT from inventory stock!
        const allKeys = new Set([...oldItemsMap.keys(), ...newItemsMap.keys()]);
        for (const k of allKeys) {
          const oldObj = oldItemsMap.get(k);
          const newObj = newItemsMap.get(k);
          const oldQty = oldObj ? oldObj.qty : 0;
          const newQty = newObj ? newObj.qty : 0;
          const diff = oldQty - newQty;

          if (diff !== 0) {
            const itemRef = oldObj || newObj;
            const inv = await findInventoryItem(tx, itemRef.name, itemRef.batch);
            if (inv) {
              const prevStock = parseFloat(inv.quantity) || 0;
              const newStock = Math.max(0, prevStock + diff);
              await tx.run('UPDATE inventory SET quantity = ? WHERE id = ?', [newStock, inv.id]);

              const movType = diff > 0 ? 'RESTOCKED' : 'SOLD';
              const movReason = diff > 0 
                ? `Bill #${visitId} edited: item removed/exchanged (restored +${diff})`
                : `Bill #${visitId} edited: item added/exchanged (sold ${Math.abs(diff)})`;

              await tx.run(`
                INSERT INTO inventory_stock_movements (
                  item_id, medicine_name, batch_number, movement_type, quantity,
                  previous_quantity, new_quantity, reason, reference_type, reference_id,
                  user_id, user_name, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'BILL_EDIT', ?, ?, ?, CURRENT_TIMESTAMP)
              `, [
                inv.id,
                inv.medicine_name,
                inv.batch_number || itemRef.batch || '',
                movType,
                diff,
                prevStock,
                newStock,
                movReason,
                String(visitId),
                req.user?.id || 1,
                req.user?.name || req.user?.username || 'Staff'
              ]);
            }
          }
        }

        // Replace medicines records
        await tx.run('DELETE FROM medicines WHERE visit_id = ?', [visitId]);
        for (const m of reqMeds) {
          const rawName = (m.name || m.details || '').trim();
          if (!rawName) continue;
          const parsed = parseMedicineDetails(rawName);
          const finalName = (m.name && !m.name.includes('(Qty:')) ? m.name.trim() : parsed.name;
          const qty = parseInt(m.qty || m.quantity || parsed.qty, 10) || 1;
          const batchStr = (m.batch || parsed.batch) ? ` [Batch: ${(m.batch || parsed.batch).trim()}]` : '';
          const detailsString = `${finalName}${batchStr} (Qty: ${qty})`;
          const itemAmt = parseFloat(m.amount) || 0;
          await tx.run(
            'INSERT INTO medicines (visit_id, details, amount) VALUES (?, ?, ?)',
            [visitId, detailsString, itemAmt]
          );
        }
      }

      // 4. Update payments (Preserve original session_num so editing never silently shifts session data)
      const origPayRow = await tx.get('SELECT session_num FROM payments WHERE visit_id = ? LIMIT 1', [visitId]);
      const sessionNumToPreserve = (origPayRow && origPayRow.session_num) ? origPayRow.session_num : ((await getActiveSessionForDate(visitDate)).session_num || 1);
      await tx.run('DELETE FROM payments WHERE visit_id = ?', [visitId]);
      if (isSplit && Array.isArray(split_payments) && split_payments.length > 0) {
        for (const sp of split_payments) {
          const spAmt = parseFloat(sp.amount) || 0;
          if (spAmt > 0) {
            await tx.run(`
              INSERT INTO payments (visit_id, mode, amount_received, payment_date, patient_id, purpose, session_num)
              VALUES (?, ?, ?, ?, ?, 'VISIT', ?)
            `, [visitId, (sp.mode || 'CASH').toUpperCase(), spAmt, visitDate, existingVisit.patient_id, sessionNumToPreserve]);
          }
        }
      } else if (finalPayment > 0) {
        await tx.run(`
          INSERT INTO payments (visit_id, mode, amount_received, payment_date, patient_id, purpose, session_num)
          VALUES (?, ?, ?, ?, ?, 'VISIT', ?)
        `, [visitId, payment_mode, finalPayment, visitDate, existingVisit.patient_id, sessionNumToPreserve]);
      }
    });

    writeAudit(
      req.user,
      'EDIT_BILL',
      'VISITS',
      visitId,
      { consultation_fee: existingVisit.consultation_fee, subtotal: existingVisit.subtotal, net_payable: existingVisit.net_payable },
      { consultation_fee: cFee, subtotal, net_payable: netPayable, procCount: (procedures || []).length, medCount: Array.isArray(reqMeds) ? reqMeds.length : undefined },
      reason
    );

    res.json({
      message: 'Bill updated successfully!',
      visit_id: visitId,
      subtotal,
      discount_amount: finalDiscountAmount,
      net_payable: netPayable,
      amount_received: finalPayment
    });

  } catch (err) {
    console.error('Error updating bill:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pharmacy/sell', authenticateToken, idempotencyMiddleware, async (req, res) => {
  const { 
    patient_id, 
    medicines_sold, 
    payment_mode, 
    amount_received, 
    visit_date, 
    existing_visit_id,
    subtotal: rawSubtotal,
    discount_type,
    discount_value,
    discount_amount,
    net_payable: rawNetPayable,
    split_payments
  } = req.body;
  const staff_id = req.user.id;
  const finalVisitDate = visit_date || new Date().toISOString();

    // Session safeguard for pharmacy sales
    const userRolePharm = (req.user?.role || '').toUpperCase();
    const sessionInfoPharm = await getActiveSessionForDate(finalVisitDate);
    if (!sessionInfoPharm.can_transact && userRolePharm !== 'ADMIN' && userRolePharm !== 'DOCTOR') {
      return res.status(403).json({
        error: 'All clinic sessions for this date are closed. Please ask an Administrator to reopen the session before recording new transactions.'
      });
    }
    const currentPharmSessionNum = sessionInfoPharm.session_num || 1;


  if (!patient_id) return res.status(400).json({ error: 'Patient ID is required' });
  if (!medicines_sold || !Array.isArray(medicines_sold) || medicines_sold.length === 0) {
    return res.status(400).json({ error: 'No medicines selected' });
  }

  // Validate each sold medicine
  for (const m of medicines_sold) {
    const qty = parseFloat(m.quantity);
    const amt = parseFloat(m.amount);
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: `Invalid quantity for medicine "${m.medicine_name || 'Item'}". Must be greater than 0.` });
    }
    if (!Number.isFinite(amt) || amt < 0) {
      return res.status(400).json({ error: `Invalid amount for medicine "${m.medicine_name || 'Item'}". Cannot be negative.` });
    }
  }

  // Calculate items subtotal and net payable
  const itemsSubtotal = medicines_sold.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
  const rawSubNum = parseFloat(rawSubtotal);
  const finalSubtotal = rawSubtotal !== undefined && rawSubtotal !== null && Number.isFinite(rawSubNum) && rawSubNum >= 0
    ? rawSubNum
    : itemsSubtotal;
  const finalDiscType = (discount_type || 'NONE').toUpperCase();
  const rawDiscVal = parseFloat(discount_value);
  const finalDiscVal = Number.isFinite(rawDiscVal) && rawDiscVal >= 0 ? (finalDiscType === 'PERCENTAGE' ? Math.min(100, rawDiscVal) : rawDiscVal) : 0;
  const rawDiscAmt = parseFloat(discount_amount);
  const finalDiscAmt = Number.isFinite(rawDiscAmt) && rawDiscAmt >= 0 ? Math.min(finalSubtotal, rawDiscAmt) : 0;
  const rawNet = parseFloat(rawNetPayable);
  const finalNetPayable = rawNetPayable !== undefined && rawNetPayable !== null && Number.isFinite(rawNet) && rawNet >= 0
    ? rawNet
    : Math.max(0, finalSubtotal - finalDiscAmt);

  // Enhanced duplicate submission protection: prevents same-day duplicate bills and updates uncollected bills
  const todayDateStr = (finalVisitDate || '').split('T')[0];
  db.all(
    `SELECT v.id as visit_id, v.visit_date, v.net_payable, COALESCE(p.amount_received, 0) as paid_amount, p.id as payment_id
     FROM visits v
     LEFT JOIN payments p ON p.visit_id = v.id
     WHERE v.patient_id = ? AND v.planned_procedures = 'PHARMACY SALE'
       AND (date(v.visit_date) = date(?) OR v.visit_date LIKE ?)
     ORDER BY v.id DESC`,
    [patient_id, todayDateStr, `${todayDateStr}%`],
    (errDup, todayPharmVisits) => {
      if (errDup || !todayPharmVisits || todayPharmVisits.length === 0 || existing_visit_id) {
        return executeSale();
      }

      const targetVisit = todayPharmVisits[0];
      db.all(`SELECT id, details, amount FROM medicines WHERE visit_id = ?`, [targetVisit.visit_id], (errM, recentMeds) => {
        const recentTotal = (recentMeds || []).reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
        const reqTotal = medicines_sold.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
        const itemsMatch = recentMeds && recentMeds.length === medicines_sold.length && Math.abs(recentTotal - reqTotal) < 1;

        if (itemsMatch) {
          const payAmount = (amount_received !== undefined && amount_received !== null)
            ? (parseFloat(amount_received) || 0)
            : finalNetPayable;

          // Case 1: If previous same-day bill was uncollected (paid 0) and now payment is received, update existing bill
          if (targetVisit.paid_amount == 0 && payAmount > 0) {
            console.log(`[Deduplication] Updating uncollected pharmacy sale #${targetVisit.visit_id} with payment of ₹${payAmount} (${payment_mode}) for patient ${patient_id}`);
            if (targetVisit.payment_id) {
              db.run(`UPDATE payments SET mode = ?, amount_received = ?, payment_date = ? WHERE id = ?`,
                [payment_mode || 'CASH', payAmount, finalVisitDate, targetVisit.payment_id]);
            } else {
              db.run(`INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose) VALUES (?, ?, ?, ?, ?, ?)`,
                [targetVisit.visit_id, patient_id, payment_mode || 'CASH', payAmount, finalVisitDate, 'PHARMACY']);
            }
            db.run(`UPDATE visits SET net_payable = ?, subtotal = ?, discount_type = ?, discount_value = ?, discount_amount = ? WHERE id = ?`,
              [finalNetPayable, finalSubtotal, finalDiscType, finalDiscVal, finalDiscAmt, targetVisit.visit_id]);

            return res.json({
              message: 'Pharmacy sale payment recorded successfully (updated existing bill)!',
              visit_id: targetVisit.visit_id,
              duplicate_prevented: true,
              subtotal: finalSubtotal,
              discount_amount: finalDiscAmt,
              net_payable: finalNetPayable
            });
          }

          // Case 2: Exact duplicate already recorded and paid today
          const timeDiffMs = Math.abs(new Date(finalVisitDate) - new Date(targetVisit.visit_date));
          if (timeDiffMs < 15 * 60 * 1000 || (targetVisit.paid_amount > 0 && Math.abs(targetVisit.paid_amount - reqTotal) < 1)) {
            console.log(`[Deduplication] Blocked duplicate pharmacy sale for patient ${patient_id}. Returning existing visit #${targetVisit.visit_id}`);
            return res.json({
              message: 'Pharmacy sale already recorded successfully!',
              visit_id: targetVisit.visit_id,
              duplicate_prevented: true,
              subtotal: finalSubtotal,
              discount_amount: finalDiscAmt,
              net_payable: finalNetPayable
            });
          }
        }

        executeSale();
      });
    }
  );

  const executeSale = async () => {
    try {
      const result = await db.withTransaction(async (tx) => {
        let visit_id;
        if (existing_visit_id) {
          await tx.run(
            'UPDATE visits SET subtotal = ?, discount_type = ?, discount_value = ?, discount_amount = ?, net_payable = ? WHERE id = ?',
            [finalSubtotal, finalDiscType, finalDiscVal, finalDiscAmt, finalNetPayable, existing_visit_id]
          );
          visit_id = existing_visit_id;
        } else {
          const insV = await tx.run(
            `INSERT INTO visits (
              patient_id, staff_id, planned_procedures, visit_date,
              subtotal, discount_type, discount_value, discount_amount, net_payable
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [patient_id, staff_id, 'PHARMACY SALE', finalVisitDate, finalSubtotal, finalDiscType, finalDiscVal, finalDiscAmt, finalNetPayable]
          );
          visit_id = insV.lastID;
        }

        // Deduct inventory and insert medicine records atomically
        for (const med of medicines_sold) {
          const soldQty = parseFloat(med.quantity) || 0;
          const itemAmt = parseFloat(med.amount) || 0;

          const invRow = await tx.get('SELECT quantity, medicine_name, batch_number FROM inventory WHERE id = ?', [med.id]);
          if (!invRow) {
            throw new Error(`Inventory item "${med.medicine_name || med.id}" not found.`);
          }

          const prevQty = parseFloat(invRow.quantity) || 0;
          if (prevQty < soldQty) {
            throw new Error(`Insufficient stock for "${invRow.medicine_name}". Available: ${prevQty}, Requested: ${soldQty}.`);
          }

          // Atomic conditional update: cannot reduce stock below zero
          const updRes = await tx.run(
            'UPDATE inventory SET quantity = quantity - ? WHERE id = ? AND quantity >= ?',
            [soldQty, med.id, soldQty]
          );
          if (updRes.changes === 0) {
            throw new Error(`Concurrent checkout conflict: Insufficient stock for "${invRow.medicine_name}".`);
          }

          const newQty = prevQty - soldQty;
          const medName = invRow.medicine_name || med.medicine_name;
          const batchNum = invRow.batch_number || med.batch_number || '';

          // Record stock movement audit entry
          await tx.run(
            `INSERT INTO inventory_stock_movements (
              item_id, medicine_name, batch_number, movement_type, quantity,
              previous_quantity, new_quantity, reason, reference_type, reference_id,
              user_id, user_name, created_at
            ) VALUES (?, ?, ?, 'SOLD', ?, ?, ?, 'Pharmacy sale', 'PHARMACY_SALE', ?, ?, ?, CURRENT_TIMESTAMP)`,
            [med.id, medName, batchNum, -soldQty, prevQty, newQty, String(visit_id), staff_id, req.user?.name || req.user?.username || 'Staff']
          );

          // Build detail string and insert medicine record
          const batchInfo = med.batch_number ? `Batch: ${med.batch_number}` : '';
          const expInfo = med.expiry_date ? `Exp: ${med.expiry_date}` : '';
          const instrInfo = med.instruction ? `Inst: ${med.instruction}` : '';
          const metaParts = [batchInfo, expInfo, instrInfo].filter(Boolean).join(', ');
          const detailsString = metaParts 
            ? `${med.medicine_name} [${metaParts}] (Qty: ${med.quantity})`
            : `${med.medicine_name} (Qty: ${med.quantity})`;

          await tx.run(
            'INSERT INTO medicines (visit_id, details, amount) VALUES (?, ?, ?)',
            [visit_id, detailsString, itemAmt]
          );
        }

        // Record payment
        const payAmount = (amount_received !== undefined && amount_received !== null) 
          ? (parseFloat(amount_received) || 0) 
          : finalNetPayable;

        if (payAmount > 0) {
          if (Array.isArray(split_payments) && split_payments.length > 0) {
            for (const sp of split_payments) {
              const spAmt = parseFloat(sp.amount) || 0;
              if (spAmt > 0) {
                await tx.run(
                  'INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose, session_num) VALUES (?, ?, ?, ?, ?, ?, ?)',
                  [visit_id, patient_id, sp.mode || 'CASH', spAmt, finalVisitDate, 'PHARMACY', currentPharmSessionNum]
                );
              }
            }
          } else {
            await tx.run(
              'INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose, session_num) VALUES (?, ?, ?, ?, ?, ?, ?)',
              [visit_id, patient_id, payment_mode || 'CASH', payAmount, finalVisitDate, 'PHARMACY', currentPharmSessionNum]
            );
          }
        }

        return {
          message: 'Pharmacy sale recorded successfully!',
          visit_id,
          subtotal: finalSubtotal,
          discount_amount: finalDiscAmt,
          net_payable: finalNetPayable
        };
      });

      res.json(result);
    } catch (err) {
      console.error('Pharmacy sale transaction failed:', err.message);
      res.status(400).json({ error: err.message });
    }
  };
});

// ==========================================
// SKINSSENCE SMART PHARMACY CAMERA ENDPOINTS
// ==========================================

// 1. SMART CAMERA ANALYZE: Analyze handover image & return draft bill (NO STOCK DEDUCTION)
app.post('/api/pharmacy/camera/analyze', authenticateToken, (req, res) => {
  const { image_base64, raw_text } = req.body;
  const staff_id = req.user.id;

  if (!image_base64 && !raw_text) {
    return res.status(400).json({ error: 'Please provide a handover photograph or text to analyze.' });
  }

  // Fetch all inventory products & batches
  db.all('SELECT id, medicine_name, batch_number, mrp, quantity, expiry_date, default_instructions FROM inventory', [], (errInv, inventoryRows) => {
    if (errInv) return res.status(500).json({ error: 'Failed to query inventory catalogue: ' + errInv.message });

    // Fetch active patients list
    db.all("SELECT id, TRIM(first_name || ' ' || COALESCE(last_name, '')) AS name, mobile AS phone, skinssence_id AS patient_code FROM patients ORDER BY id DESC LIMIT 500", [], (errPts, patientsList) => {
      if (errPts) return res.status(500).json({ error: 'Failed to query patient records: ' + errPts.message });

      // Fetch learned product image references
      db.all('SELECT product_name, label_keywords, reference_count FROM product_image_references ORDER BY reference_count DESC', [], async (errLrn, learnedRefs) => {
        try {
          const draftResult = await smartCameraService.createDraftFromImage({
            imageBase64: image_base64,
            rawText: raw_text,
            inventoryRows: inventoryRows || [],
            patientsList: patientsList || [],
            learnedReferences: learnedRefs || []
          });

          // Insert into pharmacy_camera_drafts (status: DRAFT, zero financial or stock impact)
          const insertDraftSql = `
            INSERT INTO pharmacy_camera_drafts (
              photo_uri, detected_patient_name, matched_patient_id, detected_raw_text,
              recognized_items_json, subtotal, net_payable, status, created_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?)
          `;
          const photoSnippet = image_base64 && image_base64.length > 300 ? image_base64.slice(0, 300) + '...' : (image_base64 || '');
          const draftParams = [
            photoSnippet,
            draftResult.patient?.name || '',
            draftResult.patient?.id || null,
            draftResult.raw_ocr_text || '',
            JSON.stringify(draftResult.items || []),
            draftResult.subtotal || 0,
            draftResult.subtotal || 0,
            staff_id
          ];

          db.run(insertDraftSql, draftParams, function(errDraft) {
            const draftId = this ? this.lastID : null;
            return res.json({
              draft_id: draftId,
              ...draftResult
            });
          });
        } catch (pipeErr) {
          console.error('[SmartCamera] Pipeline error:', pipeErr);
          return res.status(500).json({ error: 'Failed to analyze camera image: ' + pipeErr.message });
        }
      });
    });
  });
});

// 2. SMART CAMERA CONFIRM: Finalize verified bill, deduct stock, create payment & learn references
app.post('/api/pharmacy/camera/confirm', authenticateToken, (req, res) => {
  const {
    draft_id,
    patient_id,
    payment_mode,
    subtotal: rawSubtotal,
    discount_type,
    discount_value,
    discount_amount,
    net_payable: rawNetPayable,
    amount_received,
    medicines_sold,
    photo_uri
  } = req.body;
  const staff_id = req.user.id;

  if (!patient_id) return res.status(400).json({ error: 'Patient is required to finalize bill.' });
  if (!medicines_sold || !Array.isArray(medicines_sold) || medicines_sold.length === 0) {
    return res.status(400).json({ error: 'Cart has no medicines.' });
  }

  // Validate each sold medicine
  for (const m of medicines_sold) {
    const qty = parseFloat(m.quantity);
    const amt = parseFloat(m.amount);
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: `Invalid quantity for medicine "${m.medicine_name || 'Item'}". Must be greater than 0.` });
    }
    if (!Number.isFinite(amt) || amt < 0) {
      return res.status(400).json({ error: `Invalid amount for medicine "${m.medicine_name || 'Item'}". Cannot be negative.` });
    }
  }

  const itemsSubtotal = medicines_sold.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
  const rawSubNum = parseFloat(rawSubtotal);
  const finalSubtotal = rawSubtotal !== undefined && rawSubtotal !== null && Number.isFinite(rawSubNum) && rawSubNum >= 0
    ? rawSubNum
    : itemsSubtotal;
  const finalDiscType = (discount_type || 'NONE').toUpperCase();
  const rawDiscVal = parseFloat(discount_value);
  const finalDiscVal = Number.isFinite(rawDiscVal) && rawDiscVal >= 0 ? (finalDiscType === 'PERCENTAGE' ? Math.min(100, rawDiscVal) : rawDiscVal) : 0;
  const rawDiscAmt = parseFloat(discount_amount);
  const finalDiscAmt = Number.isFinite(rawDiscAmt) && rawDiscAmt >= 0 ? Math.min(finalSubtotal, rawDiscAmt) : 0;
  const rawNet = parseFloat(rawNetPayable);
  const finalNetPayable = rawNetPayable !== undefined && rawNetPayable !== null && Number.isFinite(rawNet) && rawNet >= 0
    ? rawNet
    : Math.max(0, finalSubtotal - finalDiscAmt);
  const finalVisitDate = new Date().toISOString();

  // Create visit record with photo_uri
  const insertVisitSql = `
    INSERT INTO visits (
      patient_id, staff_id, planned_procedures, visit_date,
      subtotal, discount_type, discount_value, discount_amount, net_payable, photo_uri
    ) VALUES (?, ?, 'PHARMACY SALE', ?, ?, ?, ?, ?, ?, ?)
  `;
  const insertVisitParams = [
    patient_id, staff_id, finalVisitDate,
    finalSubtotal, finalDiscType, finalDiscVal, finalDiscAmt, finalNetPayable, photo_uri || null
  ];

  db.run(insertVisitSql, insertVisitParams, function(errVisit) {
    if (errVisit) return res.status(500).json({ error: 'Failed to create visit: ' + errVisit.message });
    const visit_id = this.lastID;

    let pending = medicines_sold.length;
    let hasError = false;

    const completeConfirmation = (vId) => {
      // Mark draft as CONFIRMED if draft_id provided
      if (draft_id) {
        db.run(
          `UPDATE pharmacy_camera_drafts 
           SET status = 'CONFIRMED', visit_id = ?, confirmed_at = CURRENT_TIMESTAMP, 
               confirmed_items_json = ? WHERE id = ?`,
          [vId, JSON.stringify(medicines_sold), draft_id]
        );
      }

      // Continuous Learning: Retain product names & confirmed keywords
      medicines_sold.forEach(med => {
        const prodName = med.medicine_name.split('[')[0].split('|')[0].trim();
        db.get('SELECT id, reference_count FROM product_image_references WHERE LOWER(product_name) = LOWER(?)', [prodName], (errL, rowL) => {
          if (rowL) {
            db.run('UPDATE product_image_references SET reference_count = reference_count + 1, last_confirmed_at = CURRENT_TIMESTAMP WHERE id = ?', [rowL.id]);
          } else {
            db.run('INSERT INTO product_image_references (product_name, inventory_id, label_keywords, reference_count) VALUES (?, ?, ?, 1)', [prodName, med.id || null, prodName]);
          }
        });
      });

      return res.json({
        message: 'Pharmacy sale confirmed and recorded successfully!',
        visit_id: vId,
        subtotal: finalSubtotal,
        discount_amount: finalDiscAmt,
        net_payable: finalNetPayable
      });
    };

    const finalizeConfirmation = () => {
      if (hasError) return res.status(500).json({ error: 'Failed to process inventory deduction.' });

      const payAmount = (amount_received !== undefined && amount_received !== null)
        ? (parseFloat(amount_received) || 0)
        : finalNetPayable;

      if (payAmount > 0) {
        db.run(
          'INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose) VALUES (?, ?, ?, ?, ?, ?)',
          [visit_id, patient_id, payment_mode || 'CASH', payAmount, finalVisitDate, 'PHARMACY'],
          () => completeConfirmation(visit_id)
        );
      } else {
        completeConfirmation(visit_id);
      }
    };

    medicines_sold.forEach(med => {
      const batchInfo = med.batch_number ? `Batch: ${med.batch_number}` : '';
      const expInfo = med.expiry_date ? `Exp: ${med.expiry_date}` : '';
      const instrInfo = med.instruction ? `Inst: ${med.instruction}` : '';
      const metaParts = [batchInfo, expInfo, instrInfo].filter(Boolean).join(', ');
      const detailsString = metaParts 
        ? `${med.medicine_name} [${metaParts}] (Qty: ${med.quantity})`
        : `${med.medicine_name} (Qty: ${med.quantity})`;

      db.run(
        'INSERT INTO medicines (visit_id, details, amount) VALUES (?, ?, ?)',
        [visit_id, detailsString, parseFloat(med.amount) || 0],
        (errM) => {
          if (errM) {
            console.error('Error recording medicine item:', errM);
            hasError = true;
          }
          // Deduct stock from specific batch
          const invId = med.inventory_id || med.id;
          db.get('SELECT quantity, medicine_name, batch_number FROM inventory WHERE id = ?', [invId], (errG, invRow) => {
            const prevQty = invRow ? (parseFloat(invRow.quantity) || 0) : 0;
            const soldQty = parseFloat(med.quantity) || 0;
            const newQty = prevQty - soldQty;
            const medName = invRow?.medicine_name || med.medicine_name;
            const batchNum = invRow?.batch_number || med.batch_number || '';

            db.run(
              'UPDATE inventory SET quantity = ? WHERE id = ?',
              [newQty, invId],
              (errS) => {
                if (errS) {
                  console.error('Error deducting stock:', errS);
                  hasError = true;
                } else {
                  db.run(
                    `INSERT INTO inventory_stock_movements (
                      item_id, medicine_name, batch_number, movement_type, quantity,
                      previous_quantity, new_quantity, reason, reference_type, reference_id,
                      user_id, user_name, created_at
                    ) VALUES (?, ?, ?, 'SOLD', ?, ?, ?, 'Smart camera pharmacy sale', 'PHARMACY_SALE', ?, ?, ?, CURRENT_TIMESTAMP)`,
                    [invId, medName, batchNum, -soldQty, prevQty, newQty, String(visit_id), staff_id, req.user?.name || req.user?.username || 'Staff'],
                    (errMov) => {
                      if (errMov) console.error("Error inserting camera sale stock movement:", errMov);
                    }
                  );
                }
                pending--;
                if (pending === 0) finalizeConfirmation();
              }
            );
          });
        }
      );
    });
  });
});

// 3. GET SAVED DRAFT
app.get('/api/pharmacy/camera/drafts/:id', authenticateToken, (req, res) => {
  db.get('SELECT * FROM pharmacy_camera_drafts WHERE id = ?', [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: 'Draft not found' });
    try {
      row.recognized_items = JSON.parse(row.recognized_items_json || '[]');
      row.confirmed_items = JSON.parse(row.confirmed_items_json || '[]');
    } catch (e) {}
    res.json(row);
  });
});

// Get Pharmacy Bill / Medicines for a patient on a specific date (for auto-sync in Visit Entry)
app.get('/api/patients/:id/pharmacy-by-date', authenticateToken, (req, res) => {
  const patient_id = req.params.id;
  const targetDate = req.query.date || new Date().toISOString().split('T')[0];

  db.all(
    `SELECT v.id as visit_id, v.visit_date, v.planned_procedures
     FROM visits v
     WHERE v.patient_id = ? AND v.planned_procedures = 'PHARMACY SALE' AND date(v.visit_date) = date(?)
     ORDER BY v.id DESC`,
    [patient_id, targetDate],
    (err, visits) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!visits || visits.length === 0) {
        return res.json({ found: false, medicines: [], total_amount: 0, amount_paid: 0, payments: [] });
      }

      const placeholders = visits.map(() => '?').join(',');
      const vIdList = visits.map(v => v.visit_id);
      db.all(`SELECT * FROM medicines WHERE visit_id IN (${placeholders})`, vIdList, (errM, meds) => {
        if (errM) return res.status(500).json({ error: errM.message });

        db.all(`SELECT * FROM payments WHERE visit_id IN (${placeholders})`, vIdList, (errP, pays) => {
          if (errP) return res.status(500).json({ error: errP.message });

          const medicines = meds || [];
          const payments = pays || [];
          const total_amount = medicines.reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);
          const amount_paid = payments.reduce((sum, p) => sum + (parseFloat(p.amount_received) || 0), 0);

          res.json({
            found: true,
            date: targetDate,
            visits,
            medicines,
            total_amount,
            amount_paid,
            payments
          });
        });
      });
    }
  );
});

// --- INVENTORY MANAGEMENT ROUTES ---
app.get('/api/inventory/all', authenticateToken, (req, res) => {
  const query = `
    SELECT 
      i.*,
      COALESCE(m.total_prescribed_qty, n.name_prescribed_qty, 0) as total_prescribed_qty,
      COALESCE(m.last_prescribed_date, n.name_last_prescribed_date) as last_prescribed_date
    FROM inventory i
    LEFT JOIN (
      SELECT 
        item_id,
        ABS(SUM(quantity)) as total_prescribed_qty,
        MAX(created_at) as last_prescribed_date
      FROM inventory_stock_movements
      WHERE movement_type = 'SOLD'
      GROUP BY item_id
    ) m ON i.id = m.item_id
    LEFT JOIN (
      SELECT 
        LOWER(TRIM(medicine_name)) as med_name_clean,
        ABS(SUM(quantity)) as name_prescribed_qty,
        MAX(created_at) as name_last_prescribed_date
      FROM inventory_stock_movements
      WHERE movement_type = 'SOLD'
      GROUP BY LOWER(TRIM(medicine_name))
    ) n ON LOWER(TRIM(i.medicine_name)) = n.med_name_clean
    ORDER BY i.medicine_name ASC
  `;
  db.all(query, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/inventory', authenticateToken, (req, res) => {
  const { medicine_name, batch_number = '', mrp = 0, quantity = 0, expiry_date = '', default_instructions = '', unit = 'units', reorder_level = 5, company = '' } = req.body;
  if (!medicine_name || !medicine_name.trim()) return res.status(400).json({ error: 'Medicine name required' });

  const initialQty = parseFloat(quantity) || 0;
  if (!Number.isFinite(initialQty) || initialQty < 0) {
    return res.status(400).json({ error: 'Quantity must be a valid non-negative number' });
  }
  const parsedMrp = parseFloat(mrp) || 0;
  if (!Number.isFinite(parsedMrp) || parsedMrp < 0) {
    return res.status(400).json({ error: 'MRP must be a valid non-negative number' });
  }
  const parsedReorder = parseInt(reorder_level, 10);
  const finalReorder = Number.isFinite(parsedReorder) && parsedReorder >= 0 ? parsedReorder : 5;

  const userName = req.user?.name || req.user?.username || 'Staff';
  const userId = req.user?.id || null;

  const finalCompany = (company || '').trim();
  db.run('INSERT INTO inventory (medicine_name, batch_number, mrp, quantity, expiry_date, default_instructions, unit, reorder_level, company) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [medicine_name.trim(), batch_number, parsedMrp, initialQty, expiry_date, default_instructions, unit || 'units', finalReorder, finalCompany],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      const newItemId = this.lastID;

      if (initialQty > 0) {
        db.run(
          `INSERT INTO inventory_stock_movements (
            item_id, medicine_name, batch_number, movement_type, quantity,
            previous_quantity, new_quantity, reason, reference_type, reference_id,
            user_id, user_name, created_at
          ) VALUES (?, ?, ?, 'OPENING_STOCK', ?, 0, ?, 'Initial opening stock', 'OPENING_STOCK', ?, ?, ?, CURRENT_TIMESTAMP)`,
          [newItemId, medicine_name.trim(), batch_number, initialQty, initialQty, String(newItemId), userId, userName],
          (errMov) => {
            if (errMov) console.error('Failed to log opening stock movement:', errMov);
            res.json({ id: newItemId, message: 'Item created with opening stock' });
          }
        );
      } else {
        res.json({ id: newItemId });
      }
  });
});

app.put('/api/inventory/:id', authenticateToken, (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  const userName = req.user?.name || req.user?.username || 'Staff';
  const userId = req.user?.id || null;
  const id = req.params.id;
  const { medicine_name, batch_number = '', mrp = 0, quantity, expiry_date = '', default_instructions = '', unit, reorder_level, company } = req.body;

  db.get('SELECT * FROM inventory WHERE id = ?', [id], (errRow, existingRow) => {
    if (errRow) return res.status(500).json({ error: errRow.message });
    if (!existingRow) return res.status(404).json({ error: 'Inventory item not found.' });

    const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');
    const existingQty = parseFloat(existingRow.quantity) || 0;
    const newQty = (quantity !== undefined && quantity !== null) ? parseFloat(quantity) : existingQty;

    if (!Number.isFinite(newQty) || newQty < 0) {
      return res.status(400).json({ error: 'Stock quantity must be a valid non-negative number.' });
    }

    // Staff cannot reduce already entered stock quantity
    if (!isPrivileged && newQty < existingQty) {
      return res.status(403).json({
        error: `Permission denied: Staff cannot reduce stock quantity (Current: ${existingQty}, Requested: ${newQty}). Staff can add stock or edit details, but only Admin or Doctor can reduce stock.`
      });
    }

    const parsedMrp = mrp !== undefined ? parseFloat(mrp) : parseFloat(existingRow.mrp || 0);
    if (!Number.isFinite(parsedMrp) || parsedMrp < 0) {
      return res.status(400).json({ error: 'MRP must be a valid non-negative number.' });
    }

    const finalUnit = unit !== undefined ? unit : (existingRow.unit || 'units');
    const parsedReorder = reorder_level !== undefined ? parseInt(reorder_level, 10) : parseInt(existingRow.reorder_level || 5, 10);
    const finalReorder = Number.isFinite(parsedReorder) && parsedReorder >= 0 ? parsedReorder : 5;
    const finalName = medicine_name || existingRow.medicine_name;
    const finalBatch = batch_number !== undefined ? batch_number : existingRow.batch_number;
    const finalMrp = parsedMrp;
    const finalExp = expiry_date !== undefined ? expiry_date : existingRow.expiry_date;
    const finalInst = default_instructions !== undefined ? default_instructions : existingRow.default_instructions;
    const finalCompany = company !== undefined ? company.trim() : (existingRow.company || '');
    const finalDiscontinued = req.body.is_discontinued !== undefined 
      ? (req.body.is_discontinued ? 1 : 0) 
      : (existingRow.is_discontinued || 0);

    const delta = newQty - existingQty;

    db.run(
      'UPDATE inventory SET medicine_name=?, batch_number=?, mrp=?, quantity=?, expiry_date=?, default_instructions=?, unit=?, reorder_level=?, company=?, is_discontinued=? WHERE id=?',
      [finalName, finalBatch, finalMrp, newQty, finalExp, finalInst, finalUnit, finalReorder, finalCompany, finalDiscontinued, id],
      function(errUpd) {
        if (errUpd) return res.status(500).json({ error: errUpd.message });

        if (delta !== 0) {
          const movType = delta > 0 ? 'ADDED' : 'ADJUSTMENT';
          const reason = delta > 0 ? 'Manual stock increase via item edit' : 'Manual stock reduction via item edit';
          db.run(
            `INSERT INTO inventory_stock_movements (
              item_id, medicine_name, batch_number, movement_type, quantity,
              previous_quantity, new_quantity, reason, reference_type, reference_id,
              user_id, user_name, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'MANUAL_EDIT', ?, ?, ?, CURRENT_TIMESTAMP)`,
            [id, finalName, finalBatch, movType, delta, existingQty, newQty, reason, String(id), userId, userName],
            (errMov) => {
              if (errMov) console.error('Failed to log movement on item update:', errMov);
              res.json({ message: 'Updated', previousQuantity: existingQty, newQuantity: newQty });
            }
          );
        } else {
          res.json({ message: 'Updated' });
        }
    });
  });
});

// Dedicated stock addition endpoint
app.post('/api/inventory/:id/add-stock', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Admins or Doctors can add stock to inventory.' });
  }

  const id = req.params.id;
  const { quantity, batch_number, expiry_date, reason = '', notes = '' } = req.body;
  const addQty = parseFloat(quantity);

  if (!Number.isFinite(addQty) || addQty <= 0) {
    return res.status(400).json({ error: 'Quantity to add must be greater than zero.' });
  }

  const userName = req.user?.name || req.user?.username || 'Staff';
  const userId = req.user?.id || null;
  const fullReason = [reason || 'Stock added', notes].filter(Boolean).join(' - ');

  try {
    const item = await db.getAsync('SELECT * FROM inventory WHERE id = ?', [id]);
    if (!item) {
      return res.status(404).json({ error: 'Inventory item not found.' });
    }

    const prevQty = parseFloat(item.quantity) || 0;
    const newQty = prevQty + addQty;
    const finalBatch = (batch_number && batch_number.trim()) ? batch_number.trim() : (item.batch_number || '');
    const finalExp = (expiry_date && expiry_date.trim()) ? expiry_date.trim() : (item.expiry_date || '');

    let movementId = null;
    await db.withTransaction(async (tx) => {
      await tx.run(
        'UPDATE inventory SET quantity = ?, batch_number = ?, expiry_date = ? WHERE id = ?',
        [newQty, finalBatch, finalExp, id]
      );

      const insRes = await tx.run(
        `INSERT INTO inventory_stock_movements (
          item_id, medicine_name, batch_number, movement_type, quantity,
          previous_quantity, new_quantity, reason, reference_type, reference_id,
          user_id, user_name, created_at
        ) VALUES (?, ?, ?, 'ADDED', ?, ?, ?, ?, 'STOCK_ADDITION', ?, ?, ?, CURRENT_TIMESTAMP)`,
        [id, item.medicine_name, finalBatch, addQty, prevQty, newQty, fullReason, String(id), userId, userName]
      );
      movementId = insRes.lastID || insRes.lastInsertRowid;
    });

    writeAudit(
      req.user,
      'INVENTORY_ADD_STOCK',
      'inventory',
      id,
      { quantity: prevQty },
      { quantity: newQty, added: addQty, batch_number: finalBatch, expiry_date: finalExp },
      fullReason
    );

    res.json({
      message: `Successfully added ${addQty} ${item.unit || 'units'} to ${item.medicine_name}.`,
      movementId,
      previousQuantity: prevQty,
      newQuantity: newQty,
      item: { ...item, quantity: newQty, batch_number: finalBatch, expiry_date: finalExp }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dedicated stock adjustment endpoint
app.post('/api/inventory/:id/adjust', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');
  const id = req.params.id;
  const { quantity, reason_type = 'Stock count correction', notes = '', unit_price: reqUnitPrice } = req.body;
  const delta = parseFloat(quantity);

  if (!Number.isFinite(delta) || delta === 0) {
    return res.status(400).json({ error: 'Adjustment quantity cannot be zero.' });
  }

  const isClinicUse = (reason_type && (reason_type.includes('Clinic') || reason_type.includes('Procedure')));

  // Staff permission check:
  // Staff cannot reduce stock unless it is a clinic consumption authorized by doctor, limited to 1 unit at a time
  if (!isPrivileged && delta < 0) {
    if (!isClinicUse) {
      return res.status(403).json({
        error: 'Permission denied: Staff cannot reduce stock quantity for this reason. Only Admin or Doctor can reduce stock.'
      });
    }
    if (Math.abs(delta) !== 1) {
      return res.status(400).json({
        error: 'Staff permission limit: Staff can only deduct 1 unit at a time for Clinic Use. For bulk consumption, contact Doctor/Admin.'
      });
    }
  }

  const userName = req.user?.name || req.user?.username || 'Staff';
  const userId = req.user?.id || null;

  try {
    const item = await db.getAsync('SELECT * FROM inventory WHERE id = ?', [id]);
    if (!item) {
      return res.status(404).json({ error: 'Inventory item not found.' });
    }

    const prevQty = parseFloat(item.quantity) || 0;
    const newQty = prevQty + delta;

    // Prevent negative stock
    if (newQty < 0) {
      return res.status(400).json({
        error: `Adjustment rejected: Resulting stock cannot be negative. Current stock is ${prevQty} ${item.unit || 'units'}, reduction is ${Math.abs(delta)}.`
      });
    }

    const reqVal = reqUnitPrice !== undefined && reqUnitPrice !== null ? parseFloat(reqUnitPrice) : null;
    const unitVal = (reqVal !== null && Number.isFinite(reqVal) && reqVal >= 0) ? reqVal : (parseFloat(item.mrp) || 0);
    const totalVal = Math.abs(delta) * unitVal;
    const movementType = isClinicUse ? 'CLINIC_USE' : (delta > 0 ? 'ADJUSTMENT' : (['Damaged', 'Expired', 'Wastage'].includes(reason_type) ? 'REDUCED' : 'ADJUSTMENT'));
    const valueText = totalVal > 0 ? `Value: ₹${Math.round(totalVal)} (@₹${unitVal}/unit)` : '';
    const fullReason = [reason_type, notes, valueText].filter(Boolean).join(' • ');

    let movementId = null;
    await db.withTransaction(async (tx) => {
      // Conditional update for safety if reducing
      if (delta < 0) {
        const updRes = await tx.run(
          'UPDATE inventory SET quantity = ? WHERE id = ? AND quantity >= ?',
          [newQty, id, Math.abs(delta)]
        );
        if (updRes.changes === 0) {
          throw new Error('Insufficient stock for adjustment');
        }
      } else {
        await tx.run('UPDATE inventory SET quantity = ? WHERE id = ?', [newQty, id]);
      }

      const insRes = await tx.run(
        `INSERT INTO inventory_stock_movements (
          item_id, medicine_name, batch_number, movement_type, quantity,
          previous_quantity, new_quantity, reason, reference_type, reference_id,
          user_id, user_name, unit_price, total_amount, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'STOCK_ADJUSTMENT', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        [id, item.medicine_name, item.batch_number || '', movementType, delta, prevQty, newQty, fullReason, String(id), userId, userName, unitVal, totalVal]
      );
      movementId = insRes.lastID || insRes.lastInsertRowid;
    });

    writeAudit(
      req.user,
      'INVENTORY_ADJUST_STOCK',
      'inventory',
      id,
      { quantity: prevQty },
      { quantity: newQty, delta, movementType, reason: fullReason },
      fullReason
    );

    res.json({
      message: `Stock adjusted by ${delta > 0 ? '+' + delta : delta} ${item.unit || 'units'} (${fullReason}).`,
      movementId,
      previousQuantity: prevQty,
      newQuantity: newQty,
      item: { ...item, quantity: newQty }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Full Item Details & Stock Movement History

// GLOBAL CLINIC / IN-HOUSE CONSUMPTION SUMMARY
app.get('/api/inventory/clinic-use/summary', authenticateToken, (req, res) => {
  const sql = `
    SELECT m.*, i.unit, i.mrp
    FROM inventory_stock_movements m
    LEFT JOIN inventory i ON m.item_id = i.id
    WHERE m.movement_type = 'CLINIC_USE' OR m.reason LIKE '%Clinic%'
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 200
  `;
  db.all(sql, [], (err, rows = []) => {
    if (err) return res.status(500).json({ error: err.message });
    let totalQty = 0;
    let totalAmount = 0;
    rows.forEach(r => {
      const q = Math.abs(parseFloat(r.quantity) || 0);
      const amt = parseFloat(r.total_amount) || (q * (parseFloat(r.unit_price) || parseFloat(r.mrp) || 0));
      totalQty += q;
      totalAmount += amt;
      r.total_amount = amt;
    });
    res.json({
      total_quantity_consumed: totalQty,
      total_amount_consumed: Math.round(totalAmount),
      items_count: rows.length,
      records: rows
    });
  });
});

app.get('/api/inventory/:id/history', authenticateToken, (req, res) => {
  const id = req.params.id;
  const { type, startDate, endDate, user } = req.query;

  db.get('SELECT * FROM inventory WHERE id = ?', [id], (errItem, item) => {
    if (errItem) return res.status(500).json({ error: errItem.message });
    if (!item) return res.status(404).json({ error: 'Inventory item not found.' });

    let sql = 'SELECT * FROM inventory_stock_movements WHERE item_id = ?';
    const params = [id];

    if (type && type !== 'ALL') {
      if (type === 'CLINIC_USE') {
        sql += ` AND (movement_type = 'CLINIC_USE' OR reason LIKE '%Clinic%')`;
      } else if (type === 'REDUCED_OR_ADJUSTED') {
        sql += ` AND (movement_type IN ('REDUCED', 'ADJUSTMENT') OR quantity < 0) AND movement_type != 'CLINIC_USE'`;
      } else {
        sql += ` AND movement_type = ?`;
        params.push(type);
      }
    }

    if (startDate) {
      sql += ` AND created_at >= ?`;
      params.push(startDate);
    }

    if (endDate) {
      sql += ` AND created_at <= ?`;
      params.push(endDate);
    }

    if (user) {
      sql += ` AND (LOWER(user_name) LIKE LOWER(?) OR user_id = ?)`;
      params.push(`%${user}%`, parseInt(user, 10) || -1);
    }

    sql += ' ORDER BY created_at DESC, id DESC LIMIT 500';

    db.all(sql, params, (errMov, movements) => {
      if (errMov) return res.status(500).json({ error: errMov.message });

      // Fetch aggregated metrics over all history for this item
      db.all('SELECT movement_type, quantity, created_at FROM inventory_stock_movements WHERE item_id = ? ORDER BY created_at ASC', [id], (errAll, allMovs) => {
        if (errAll) return res.status(500).json({ error: errAll.message });

        let totalAdded = 0;
        let totalSold = 0;
        let totalReduced = 0;
        let totalAdjustments = 0;
        let totalClinicUse = 0;
        let totalClinicUseAmount = 0;
        let lastAdded = null;
        let lastSold = null;

        (allMovs || []).forEach(m => {
          const q = parseFloat(m.quantity) || 0;
          const mType = (m.movement_type || '').toUpperCase();
          const rStr = (m.reason || '').toUpperCase();

          if (mType === 'CLINIC_USE' || rStr.includes('CLINIC')) {
            totalClinicUse += Math.abs(q);
            const mVal = parseFloat(m.total_amount) || (Math.abs(q) * (parseFloat(m.unit_price) || parseFloat(item.mrp) || 0));
            totalClinicUseAmount += mVal;
          }

          if (mType === 'ADDED' || mType === 'OPENING_STOCK' || (mType === 'ADJUSTMENT' && q > 0)) {
            totalAdded += Math.abs(q);
            lastAdded = m.created_at;
          }

          if (mType === 'SOLD') {
            totalSold += Math.abs(q);
            lastSold = m.created_at;
          }

          if (mType === 'REDUCED' || mType === 'SOLD' || (mType === 'ADJUSTMENT' && q < 0)) {
            totalReduced += Math.abs(q);
          }

          if (mType === 'ADJUSTMENT' || mType === 'REDUCED' || mType === 'CLINIC_USE') {
            totalAdjustments += 1;
          }
        });

        res.json({
          item: {
            ...item,
            unit: item.unit || 'units',
            reorder_level: item.reorder_level !== null && item.reorder_level !== undefined ? item.reorder_level : 5
          },
          summary: {
            current_stock: parseFloat(item.quantity) || 0,
            unit: item.unit || 'units',
            reorder_level: item.reorder_level !== null && item.reorder_level !== undefined ? item.reorder_level : 5,
            total_added: totalAdded,
            total_sold: totalSold,
            total_reduced: totalReduced,
            total_adjustments: totalAdjustments,
          total_clinic_use: totalClinicUse,
          total_clinic_use_amount: Math.round(totalClinicUseAmount),
            last_added: lastAdded,
            last_sold: lastSold
          },
          movements: movements || []
        });
      });
    });
  });
});

app.delete('/api/inventory/:id', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Staff cannot delete stock items. Only Admin or Doctor can delete items.' });
  }
  const id = req.params.id;
  try {
    const item = await db.getAsync('SELECT * FROM inventory WHERE id = ?', [id]);
    if (!item) return res.status(404).json({ error: 'Item not found' });

    const result = await db.runAsync('DELETE FROM inventory WHERE id = ?', [id]);
    writeAudit(req.user, 'DELETE_INVENTORY', 'INVENTORY', id, item, null, req.body?.reason || 'Inventory item deleted by admin');
    res.json({ message: 'Deleted', changes: result.changes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory/:id/toggle-discontinue', authenticateToken, async (req, res) => {
  const id = req.params.id;
  try {
    const item = await db.getAsync('SELECT id, is_discontinued, medicine_name FROM inventory WHERE id = ?', [id]);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const newStatus = (item.is_discontinued === 1) ? 0 : 1;
    await db.runAsync('UPDATE inventory SET is_discontinued = ? WHERE id = ?', [newStatus, id]);
    res.json({ message: newStatus ? 'Item marked as discontinued' : 'Item marked as active', is_discontinued: newStatus });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory/toggle-medicine-discontinue', authenticateToken, async (req, res) => {
  const { medicine_name, is_discontinued } = req.body;
  if (!medicine_name) return res.status(400).json({ error: 'medicine_name is required' });
  const statusVal = is_discontinued ? 1 : 0;
  try {
    await db.runAsync('UPDATE inventory SET is_discontinued = ? WHERE LOWER(TRIM(medicine_name)) = LOWER(TRIM(?))', [statusVal, medicine_name]);
    res.json({ message: statusVal ? 'Medicine marked as discontinued' : 'Medicine marked as active', is_discontinued: statusVal });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inventory', authenticateToken, (req, res) => {
  db.all('SELECT * FROM inventory WHERE quantity > 0 AND (is_discontinued IS NULL OR is_discontinued = 0) ORDER BY medicine_name ASC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    // Remove expired items and zero quantity items for the purpose of billing
    const activeForBilling = (rows || []).filter(item => {
      if ((item.quantity || 0) <= 0) return false;
      return !smartCameraService.isExpired(item.expiry_date);
    });
    res.json(activeForBilling);
  });
});

// --- LIVE STOCK RECONCILIATION ROUTES ---
let findDefaultStockFile = () => null;
let parseStockFile = () => ({});
let generatePreview = () => ({ items: [], summary: {} });
try {
  const stockRec = require('./stockReconciliation.js');
  findDefaultStockFile = stockRec.findDefaultStockFile;
  parseStockFile = stockRec.parseStockFile;
  generatePreview = stockRec.generatePreview;
} catch (errStock) {
  // Graceful fallback if stockReconciliation.js is not present
}

app.get('/api/inventory/reconciliation/preview', authenticateToken, (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Doctor or Admin can preview stock reconciliation.' });
  }

  const filePath = req.query.file || findDefaultStockFile();
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Stock summary file not found on server.' });
  }

  try {
    const fileItems = parseStockFile(filePath);
    db.all('SELECT * FROM inventory', [], (err, currentInv) => {
      if (err) return res.status(500).json({ error: err.message });
      const preview = generatePreview(fileItems, currentInv || []);
      res.json({
        file_name: path.basename(filePath),
        file_path: filePath,
        summary: preview.summary,
        comparison: preview.comparison
      });
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/inventory/reconciliation/apply', authenticateToken, (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Doctor or Admin can apply stock reconciliation.' });
  }

  const filePath = req.body?.file_path || findDefaultStockFile();
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Stock summary file not found.' });
  }

  try {
    const fileItems = parseStockFile(filePath);
    db.all('SELECT * FROM inventory', [], (err, currentInv) => {
      if (err) return res.status(500).json({ error: err.message });

      const { summary, comparison } = generatePreview(fileItems, currentInv || []);
      const recCode = `REC-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
      const fileName = path.basename(filePath);
      const importedBy = req.user?.name || req.user?.username || 'Doctor / Admin';

      db.run(
        `INSERT INTO stock_reconciliations (reconciliation_code, file_name, total_items_in_file, items_replaced, items_added, items_zeroed, items_unchanged, total_stock_count, imported_by, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          recCode,
          fileName,
          summary.total_items_in_file,
          summary.items_replaced,
          summary.items_added,
          summary.items_zeroed,
          summary.items_unchanged,
          summary.total_stock_count,
          importedBy,
          'Live actual stock replacement override'
        ],
        function (errRec) {
          if (errRec) return res.status(500).json({ error: errRec.message });
          const reconciliationId = this.lastID;

          let pending = comparison.length;
          if (pending === 0) {
            return res.json({ message: 'No changes needed', summary });
          }

          const onDone = () => {
            res.json({
              message: 'Live stock reconciliation applied successfully! Current stock overridden to match Excel balance.',
              reconciliation_id: reconciliationId,
              reconciliation_code: recCode,
              summary
            });
          };

          comparison.forEach(item => {
            if (item.action === 'Replace') {
              db.run(
                `UPDATE inventory SET quantity = ?, mrp = CASE WHEN ? > 0 THEN ? ELSE mrp END, expiry_date = CASE WHEN ? != '' THEN ? ELSE expiry_date END WHERE id = ?`,
                [item.final_stock, item.mrp || 0, item.mrp || 0, item.expiry_date || '', item.expiry_date || '', item.db_id],
                () => {
                  db.run(
                    `INSERT INTO stock_adjustments (reconciliation_id, inventory_id, medicine_name, batch_number, previous_stock, new_stock, adjustment, action, reason, source, imported_by)
                     VALUES (?, ?, ?, ?, ?, ?, ?, 'REPLACE', 'Live Stock Reconciliation', ?, ?)`,
                    [reconciliationId, item.db_id, item.medicine, item.batch, item.existing_stock, item.final_stock, item.adjustment, fileName, importedBy]
                  );
                  pending--;
                  if (pending === 0) onDone();
                }
              );
            } else if (item.action === 'Add') {
              db.run(
                `INSERT INTO inventory (medicine_name, batch_number, mrp, quantity, expiry_date) VALUES (?, ?, ?, ?, ?)`,
                [item.medicine, item.batch === '-' ? '' : item.batch, item.mrp || 0, item.final_stock, item.expiry_date || ''],
                function () {
                  const newId = this ? this.lastID : null;
                  db.run(
                    `INSERT INTO stock_adjustments (reconciliation_id, inventory_id, medicine_name, batch_number, previous_stock, new_stock, adjustment, action, reason, source, imported_by)
                     VALUES (?, ?, ?, ?, 0, ?, ?, 'ADD', 'Live Stock Reconciliation', ?, ?)`,
                    [reconciliationId, newId, item.medicine, item.batch, item.final_stock, item.adjustment, fileName, importedBy]
                  );
                  pending--;
                  if (pending === 0) onDone();
                }
              );
            } else if (item.action.startsWith('Set to 0')) {
              db.run(
                `UPDATE inventory SET quantity = 0 WHERE id = ?`,
                [item.db_id],
                () => {
                  db.run(
                    `INSERT INTO stock_adjustments (reconciliation_id, inventory_id, medicine_name, batch_number, previous_stock, new_stock, adjustment, action, reason, source, imported_by)
                     VALUES (?, ?, ?, ?, ?, 0, ?, 'SET_ZERO', 'Live Stock Reconciliation', ?, ?)`,
                    [reconciliationId, item.db_id, item.medicine, item.batch, item.existing_stock, item.adjustment, fileName, importedBy]
                  );
                  pending--;
                  if (pending === 0) onDone();
                }
              );
            } else {
              pending--;
              if (pending === 0) onDone();
            }
          });
        }
      );
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/inventory/reconciliation/history', authenticateToken, (req, res) => {
  db.all('SELECT * FROM stock_reconciliations ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.get('/api/inventory/reconciliation/:id/details', authenticateToken, (req, res) => {
  db.all('SELECT * FROM stock_adjustments WHERE reconciliation_id = ? ORDER BY id ASC', [req.params.id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

// Get last visit date for a patient (for consultation fee calculation)
app.get('/api/patients/:id/last-visit', authenticateToken, (req, res) => {
  const patient_id = req.params.id;
  db.get(
    `SELECT v.id as visit_id, v.visit_date, v.consultation_fee, v.subtotal, v.net_payable, v.planned_procedures,
            (SELECT GROUP_CONCAT(p.name) FROM procedures p WHERE p.visit_id = v.id) as proc_names,
            (SELECT p.mode FROM payments p WHERE p.visit_id = v.id ORDER BY p.id DESC LIMIT 1) as payment_mode,
            (SELECT SUM(p.amount_received) FROM payments p WHERE p.visit_id = v.id) as total_paid
     FROM visits v
     WHERE v.patient_id = ? AND v.planned_procedures != 'PHARMACY SALE'
     ORDER BY v.visit_date DESC, v.id DESC LIMIT 1`,
    [patient_id],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!row) {
        return res.json({ last_visit_date: null });
      }

      const todayStr = new Date().toISOString().split('T')[0];
      const visitDateStr = (row.visit_date || '').split('T')[0];
      const isToday = visitDateStr === todayStr;

      res.json({
        last_visit_date: row.visit_date,
        last_visit_id: row.visit_id,
        is_today: isToday,
        consultation_fee: row.consultation_fee,
        planned_procedures: row.planned_procedures,
        proc_names: row.proc_names,
        has_procedures: !!(row.proc_names && row.proc_names.trim()),
        payment_mode: row.payment_mode || 'CASH',
        amount_received: parseFloat(row.total_paid) || 0
      });
    }
  );
});

// Robust Expiry Date Parser
function parseExpiryDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const s = dateStr.trim();
  if (!s) return null;

  // 1. ISO or YYYY-MM-DD
  if (/^\d{4}-\d{1,2}-\d{1,2}/.test(s)) {
    const parts = s.split('T')[0].split('-');
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    const dt = new Date(y, m, d);
    return isNaN(dt.getTime()) ? null : dt;
  }

  // 2. YYYY-MM
  if (/^\d{4}-\d{1,2}$/.test(s)) {
    const parts = s.split('-');
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    const dt = new Date(y, m, 0); // last day of month
    return isNaN(dt.getTime()) ? null : dt;
  }

  // 3. MM/YYYY or MM/YY or MM-YYYY or MM-YY
  if (/^\d{1,2}[\/\-]\d{2,4}$/.test(s)) {
    const parts = s.split(/[\/\-]/);
    const m = parseInt(parts[0], 10);
    let y = parseInt(parts[1], 10);
    if (y < 100) y = 2000 + y;
    if (m >= 1 && m <= 12) {
      const dt = new Date(y, m, 0); // last day of expiry month
      return isNaN(dt.getTime()) ? null : dt;
    }
  }

  // 4. DD/MM/YYYY or DD-MM-YYYY
  if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(s)) {
    const parts = s.split(/[\/\-]/);
    const d = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10) - 1;
    let y = parseInt(parts[2], 10);
    if (y < 100) y = 2000 + y;
    const dt = new Date(y, m, d);
    return isNaN(dt.getTime()) ? null : dt;
  }

  const fallback = new Date(s);
  return isNaN(fallback.getTime()) ? null : fallback;
}

app.get('/api/inventory/analytics', authenticateToken, (req, res) => {
  db.all('SELECT * FROM inventory', [], (err, inventoryRows) => {
    if (err) return res.status(500).json({ error: err.message });
    
    const salesQuery = `
      SELECT m.details, MAX(v.visit_date) as last_sale_date
      FROM medicines m
      JOIN visits v ON m.visit_id = v.id
      GROUP BY m.details
    `;
    
    db.all(salesQuery, [], (err, salesRows) => {
      const salesMap = {};
      if (!err && salesRows && salesRows.length > 0) {
        salesRows.forEach(row => {
          if (row.details) {
            const parsed = parseMedicineDetails(row.details);
            if (parsed && parsed.name) {
              salesMap[parsed.name.toLowerCase().trim()] = new Date(row.last_sale_date);
            }
          }
        });
      }

      const now = new Date();
      now.setHours(0, 0, 0, 0);

      const byCategory = {
        expired: [],
        in3Months: [],
        in3To6Months: [],
        in6To12Months: [],
        over12Months: [],
        invalidDate: []
      };

      const expiringSoonAlarm = [];
      const deadStock = {
        notSold7Days: [],
        notSold1Month: [],
        notSold3Months: [],
        notSold6Months: [],
        notSold9Months: [],
        notSold1Year: []
      };

      const processedItems = (inventoryRows || []).map(item => {
        const expDate = parseExpiryDate(item.expiry_date);
        
        if (!expDate) {
          const itemObj = {
            ...item,
            status: 'INVALID_DATE',
            statusLabel: 'MISSING / INVALID DATE',
            daysRemaining: null,
            color: '#6b7280',
            bgColor: '#f3f4f6',
            borderColor: '#d1d5db',
            formattedExpiry: item.expiry_date || 'Not Set'
          };
          byCategory.invalidDate.push(itemObj);
          return itemObj;
        }

        expDate.setHours(23, 59, 59, 999);
        const diffTime = expDate.getTime() - now.getTime();
        const daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

        let status = 'VALID_OVER_12M';
        let statusLabel = 'VALID (> 12 MONTHS)';
        let color = '#16a34a'; // Green
        let bgColor = '#f0fdf4';
        let borderColor = '#86efac';

        if (daysRemaining < 0) {
          status = 'EXPIRED';
          statusLabel = 'EXPIRED';
          color = '#7f1d1d'; // Dark Red
          bgColor = '#fee2e2';
          borderColor = '#ef4444';
        } else if (daysRemaining <= 90) {
          status = 'EXPIRING_SOON';
          statusLabel = 'EXPIRING SOON (≤ 3M)';
          color = '#dc2626'; // Red
          bgColor = '#fef2f2';
          borderColor = '#fca5a5';
        } else if (daysRemaining <= 180) {
          status = 'EXPIRING_3_6M';
          statusLabel = 'EXPIRING (3–6M)';
          color = '#d97706'; // Orange
          bgColor = '#fffbeb';
          borderColor = '#fcd34d';
        } else if (daysRemaining <= 365) {
          status = 'VALID_6_12M';
          statusLabel = 'VALID (6–12M)';
          color = '#2563eb'; // Blue
          bgColor = '#eff6ff';
          borderColor = '#93c5fd';
        }

        const formattedExpiry = expDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
        const itemObj = {
          ...item,
          status,
          statusLabel,
          daysRemaining,
          color,
          bgColor,
          borderColor,
          formattedExpiry
        };

        if (status === 'EXPIRED') byCategory.expired.push(itemObj);
        else if (status === 'EXPIRING_SOON') byCategory.in3Months.push(itemObj);
        else if (status === 'EXPIRING_3_6M') byCategory.in3To6Months.push(itemObj);
        else if (status === 'VALID_6_12M') byCategory.in6To12Months.push(itemObj);
        else byCategory.over12Months.push(itemObj);

        // Add to alarm list if expired or <= 3 months
        if (daysRemaining <= 90) {
          expiringSoonAlarm.push({
            id: item.id,
            name: item.medicine_name,
            batch: item.batch_number || 'N/A',
            qty: item.quantity,
            expiry: item.expiry_date,
            formattedExpiry,
            daysRemaining,
            status,
            statusLabel,
            color
          });
        }

        // Dead Stock Calculation
        const itemName = item.medicine_name ? item.medicine_name.toLowerCase().trim() : '';
        const lastSale = salesMap[itemName];
        const daysSinceSale = lastSale ? (now - lastSale) / (1000 * 60 * 60 * 24) : Infinity;

        if (daysSinceSale > 365) deadStock.notSold1Year.push(item);
        else if (daysSinceSale > 270) deadStock.notSold9Months.push(item);
        else if (daysSinceSale > 180) deadStock.notSold6Months.push(item);
        else if (daysSinceSale > 90) deadStock.notSold3Months.push(item);
        else if (daysSinceSale > 30) deadStock.notSold1Month.push(item);
        else if (daysSinceSale > 7) deadStock.notSold7Days.push(item);

        return itemObj;
      });

      // Sort nearest expiry first
      const validSorted = processedItems
        .filter(i => i.daysRemaining !== null)
        .sort((a, b) => a.daysRemaining - b.daysRemaining);
      const invalidList = processedItems.filter(i => i.daysRemaining === null);
      const allSorted = [...validSorted, ...invalidList];

      // Sort each category by nearest expiry
      Object.keys(byCategory).forEach(cat => {
        if (cat !== 'invalidDate') {
          byCategory[cat].sort((a, b) => a.daysRemaining - b.daysRemaining);
        }
      });
      expiringSoonAlarm.sort((a, b) => a.daysRemaining - b.daysRemaining);

      // Calculate Admin-Only MRP Valuations
      let totalInStockMrpValue = 0;
      let totalInStockUnits = 0;
      let activeBatchesCount = 0;
      let expiredMrpValue = 0;
      let expiringSoonMrpValue = 0;
      let validMrpValue = 0;

      (inventoryRows || []).forEach(item => {
        const qty = Number(item.quantity) || 0;
        const mrp = Number(item.mrp) || 0;
        if (qty > 0) {
          totalInStockUnits += qty;
          activeBatchesCount += 1;
          const val = qty * mrp;
          totalInStockMrpValue += val;

          const expDate = parseExpiryDate(item.expiry_date);
          if (expDate) {
            expDate.setHours(23, 59, 59, 999);
            const diffTime = expDate.getTime() - now.getTime();
            const daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
            if (daysRemaining < 0) {
              expiredMrpValue += val;
            } else if (daysRemaining <= 90) {
              expiringSoonMrpValue += val;
            } else {
              validMrpValue += val;
            }
          } else {
            validMrpValue += val;
          }
        }
      });

      const summary = {
        expiredCount: byCategory.expired.length,
        in3MonthsCount: byCategory.in3Months.length,
        in3To6MonthsCount: byCategory.in3To6Months.length,
        in6To12MonthsCount: byCategory.in6To12Months.length,
        over12MonthsCount: byCategory.over12Months.length,
        invalidCount: byCategory.invalidDate.length,
        totalMedicines: processedItems.length
      };

      // Admin & Doctor only: attach MRP valuation metrics
      const isUserAdmin = req.user && (req.user.role === 'ADMIN' || req.user.role === 'DOCTOR');
      if (isUserAdmin) {
        summary.totalInStockMrpValue = Math.round(totalInStockMrpValue * 100) / 100;
        summary.totalInStockUnits = totalInStockUnits;
        summary.activeBatchesCount = activeBatchesCount;
        summary.expiredMrpValue = Math.round(expiredMrpValue * 100) / 100;
        summary.expiringSoonMrpValue = Math.round(expiringSoonMrpValue * 100) / 100;
        summary.validMrpValue = Math.round(validMrpValue * 100) / 100;
      }

      res.json({
        summary,
        allSorted,
        expiringSoon: expiringSoonAlarm,
        byCategory,
        deadStock,
        expiring: {
          expired: byCategory.expired,
          in3Months: byCategory.in3Months,
          in6Months: byCategory.in3To6Months,
          in9Months: byCategory.in6To12Months,
          in12Months: byCategory.in6To12Months
        }
      });
    });
  });
});


// --- PHARMA COMPANY SALES ANALYTICS (BY MRP) ---
app.get('/api/inventory/company-sales', authenticateToken, async (req, res) => {
  try {
    const targetMonth = (req.query.month || 'ALL').trim();
    const targetCompany = (req.query.company || 'ALL').trim();

    // 1. Fetch inventory items
    const inventoryRows = await db.allAsync("SELECT id, medicine_name, company, mrp FROM inventory");
    
    const itemCompanyMap = {};
    const itemMrpMap = {};

    inventoryRows.forEach(item => {
      const rawName = (item.medicine_name || '').trim();
      let comp = (item.company || '').trim();
      if (!comp) {
        const prefixMatch = rawName.match(/^([A-Za-z0-9\s]+)\s*[-:]\s*(.+)$/);
        if (prefixMatch && prefixMatch[1].length <= 25) {
          comp = prefixMatch[1].trim();
        } else {
          const bracketMatch = rawName.match(/\[([A-Za-z0-9\s]+)\]/) || rawName.match(/\(([A-Za-z0-9\s]+)\)/);
          if (bracketMatch && !bracketMatch[1].toLowerCase().includes('batch') && !bracketMatch[1].toLowerCase().includes('qty')) {
            comp = bracketMatch[1].trim();
          }
        }
      }
      itemCompanyMap[rawName.toLowerCase()] = comp || 'Other';
      itemMrpMap[rawName.toLowerCase()] = item.mrp;
    });

    // Special brand standardizations for Velnourish items
    const velnourishPatterns = [
      { pattern: /depiscreen/i, standardName: 'Depiscreen Under Eye Cream', mrp: 550 },
      { pattern: /screenguard.*(tab|tablet)/i, standardName: 'Screenguard Tablet', mrp: 200 },
      { pattern: /screenguard/i, standardName: 'Screenguard SPF 50', mrp: 495 },
      { pattern: /aquaedge.*(bath|bar|soap)/i, standardName: 'Aquaedge Bathing Bar', mrp: 189 },
      { pattern: /aquaedge/i, standardName: 'Aquaedge Cleanser', mrp: 399 },
      { pattern: /acnepurge.*20/i, standardName: 'Acnepurge 20', mrp: 210 },
      { pattern: /acnepurge/i, standardName: 'Acnepurge Facewash', mrp: 259 },
      { pattern: /hebeda/i, standardName: 'Hebeda Serum', mrp: 770 },
      { pattern: /kalsma/i, standardName: 'Kalsma-D3', mrp: 104 },
      { pattern: /kezil/i, standardName: 'Kezil SL', mrp: 295 },
      { pattern: /velmect|velnact/i, standardName: 'Velmect / Velnact', mrp: 127 }
    ];

    function resolveItem(detailsOrName, fallbackAmount) {
      const raw = (detailsOrName || '').trim();
      const lower = raw.toLowerCase();

      for (const v of velnourishPatterns) {
        if (v.pattern.test(lower)) {
          return { name: v.standardName, company: 'Velnourish', mrp: v.mrp };
        }
      }

      const cleanName = raw.replace(/\s*\[.*?\]/g, '').replace(/\s*\(Qty:.*?\)/gi, '').replace(/\|.*/, '').trim();
      const cleanLower = cleanName.toLowerCase();
      
      let comp = itemCompanyMap[cleanLower];
      let mrp = itemMrpMap[cleanLower];

      if (!comp) {
        for (const [k, c] of Object.entries(itemCompanyMap)) {
          if (cleanLower.includes(k) || k.includes(cleanLower)) {
            comp = c;
            mrp = itemMrpMap[k];
            break;
          }
        }
      }

      if (!comp) comp = 'Other';
      if (!mrp) mrp = fallbackAmount || 0;

      return { name: cleanName, company: comp, mrp: mrp };
    }

    function extractQty(str, fallbackAmt, mrp) {
      const qm = (str || '').match(/\(Qty:\s*([0-9.]+)\)/i);
      if (qm) return parseFloat(qm[1]) || 1;
      if (fallbackAmt && mrp && fallbackAmt > 0) return Math.round(fallbackAmt / mrp) || 1;
      return 1;
    }

    // 2. Fetch sales from medicines table
    const meds = await db.allAsync(`
      SELECT m.id, m.visit_id, m.details, m.amount, v.visit_date
      FROM medicines m
      JOIN visits v ON m.visit_id = v.id
    `);

    const visitSales = {};

    for (const m of meds) {
      const vId = m.visit_id;
      if (!visitSales[vId]) visitSales[vId] = { date: m.visit_date, items: [] };
      
      const details = m.details || '';
      if (details.includes('),') || details.includes(', Screenguard') || details.includes(', Aquaedge')) {
        const parts = details.split(/,\s*(?=[A-Z0-9a-z])/);
        for (const p of parts) {
          const resItem = resolveItem(p, 0);
          const qty = extractQty(p, 0, resItem.mrp);
          visitSales[vId].items.push({ name: resItem.name, company: resItem.company, mrp: resItem.mrp, qty: qty });
        }
      } else {
        const resItem = resolveItem(details, m.amount);
        const qty = extractQty(details, m.amount, resItem.mrp);
        visitSales[vId].items.push({ name: resItem.name, company: resItem.company, mrp: resItem.mrp, qty: qty });
      }
    }

    // 3. Include non-overlapping invoices
    const invs = await db.allAsync("SELECT id, visit_id, items_json, created_at FROM invoices ORDER BY id ASC");
    const seenInvoiceVisits = new Set();

    for (const inv of invs) {
      const vId = inv.visit_id;
      if (vId && visitSales[vId] && visitSales[vId].items.length > 0) continue;
      if (vId && seenInvoiceVisits.has(vId)) continue;
      if (vId) seenInvoiceVisits.add(vId);

      let items = [];
      try { items = JSON.parse(inv.items_json || '[]'); } catch (e) {}

      const matchedInInv = [];
      for (const it of items) {
        if ((it.name || '').toLowerCase().includes('consultation')) continue;
        const resItem = resolveItem(it.name, it.amount);
        const qty = it.qty || extractQty(it.name, it.amount, resItem.mrp);
        matchedInInv.push({ name: resItem.name, company: resItem.company, mrp: resItem.mrp, qty: qty });
      }

      if (matchedInInv.length > 0) {
        const key = vId ? `v_${vId}` : `inv_${inv.id}`;
        visitSales[key] = { date: inv.created_at, items: matchedInInv };
      }
    }

    // 4. Aggregate by Month & Company
    const allMonthsSet = new Set();
    const allCompaniesSet = new Set();
    const grouped = {};

    for (const [key, vData] of Object.entries(visitSales)) {
      if (!vData.items || vData.items.length === 0) continue;
      let mKey = (vData.date || '').substring(0, 7);
      if (!mKey.match(/^\d{4}-\d{2}$/)) {
        const d = new Date(vData.date);
        if (!isNaN(d.getTime())) mKey = d.toISOString().substring(0, 7);
      }
      if (!mKey) continue;

      allMonthsSet.add(mKey);

      if (!grouped[mKey]) grouped[mKey] = {};

      for (const it of vData.items) {
        const comp = it.company || 'Other';
        allCompaniesSet.add(comp);

        if (!grouped[mKey][comp]) {
          grouped[mKey][comp] = {
            company: comp,
            totalUnits: 0,
            totalSalesMrp: 0,
            items: {}
          };
        }

        if (!grouped[mKey][comp].items[it.name]) {
          grouped[mKey][comp].items[it.name] = {
            name: it.name,
            mrp: it.mrp,
            qty: 0,
            totalAmount: 0
          };
        }

        const itemTotal = it.qty * it.mrp;
        grouped[mKey][comp].items[it.name].qty += it.qty;
        grouped[mKey][comp].items[it.name].totalAmount += itemTotal;
        grouped[mKey][comp].totalUnits += it.qty;
        grouped[mKey][comp].totalSalesMrp += itemTotal;
      }
    }

    const availableMonths = Array.from(allMonthsSet).sort().reverse();
    // Always put Velnourish first if present, then alphabetical
    const availableCompanies = Array.from(allCompaniesSet).sort((a, b) => {
      if (a === 'Velnourish') return -1;
      if (b === 'Velnourish') return 1;
      if (a === 'Other') return 1;
      if (b === 'Other') return -1;
      return a.localeCompare(b);
    });

    const monthsToInclude = targetMonth === 'ALL' ? availableMonths : [targetMonth];
    const companiesToInclude = targetCompany === 'ALL' ? availableCompanies : [targetCompany];

    const resultCompanies = {};
    let overallUnits = 0;
    let overallMrpValue = 0;

    for (const m of monthsToInclude) {
      if (!grouped[m]) continue;
      for (const c of companiesToInclude) {
        if (!grouped[m][c]) continue;
        if (!resultCompanies[c]) {
          resultCompanies[c] = {
            company: c,
            totalUnits: 0,
            totalSalesMrp: 0,
            items: {}
          };
        }
        resultCompanies[c].totalUnits += grouped[m][c].totalUnits;
        resultCompanies[c].totalSalesMrp += grouped[m][c].totalSalesMrp;
        overallUnits += grouped[m][c].totalUnits;
        overallMrpValue += grouped[m][c].totalSalesMrp;

        for (const [iName, iObj] of Object.entries(grouped[m][c].items)) {
          if (!resultCompanies[c].items[iName]) {
            resultCompanies[c].items[iName] = {
              name: iName,
              mrp: iObj.mrp,
              qty: 0,
              totalAmount: 0
            };
          }
          resultCompanies[c].items[iName].qty += iObj.qty;
          resultCompanies[c].items[iName].totalAmount += iObj.totalAmount;
        }
      }
    }

    const formattedCompanies = Object.values(resultCompanies).map(c => ({
      company: c.company,
      totalUnits: c.totalUnits,
      totalSalesMrp: Math.round(c.totalSalesMrp * 100) / 100,
      items: Object.values(c.items)
        .sort((a, b) => b.totalAmount - a.totalAmount)
        .map(it => ({
          name: it.name,
          mrp: it.mrp,
          qty: it.qty,
          totalAmount: Math.round(it.totalAmount * 100) / 100
        }))
    })).sort((a, b) => b.totalSalesMrp - a.totalSalesMrp);

    res.json({
      selectedMonth: targetMonth,
      selectedCompany: targetCompany,
      availableMonths,
      availableCompanies,
      summary: {
        totalUnits: overallUnits,
        totalSalesMrp: Math.round(overallMrpValue * 100) / 100,
        companiesCount: formattedCompanies.length
      },
      companies: formattedCompanies
    });

  } catch (err) {
    console.error('[CompanySales API Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// --- EXPENSE ROUTES ---
app.post('/api/expenses', authenticateToken, async (req, res) => {
  const { category, vendor, amount, expense_date, notes, raw_ocr_text, inventory_items, update_inventory } = req.body;
  const staff_id = req.user?.id;

  if (!category || !category.trim()) {
    return res.status(400).json({ error: 'Category is required' });
  }

  const parsedAmount = parseFloat(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ error: 'Amount must be a valid positive number' });
  }

  if (category === 'Pharmacy' && inventory_items && inventory_items.length > 0 && update_inventory) {
    for (const item of inventory_items) {
      const iQty = parseFloat(item.quantity);
      if (!Number.isFinite(iQty) || iQty <= 0) {
        return res.status(400).json({ error: `Invalid quantity for item "${item.medicine_name || 'Item'}". Must be greater than 0.` });
      }
      if (item.mrp !== undefined && item.mrp !== null && item.mrp !== '') {
        const iMrp = parseFloat(item.mrp);
        if (!Number.isFinite(iMrp) || iMrp < 0) {
          return res.status(400).json({ error: `Invalid MRP for item "${item.medicine_name || 'Item'}". Cannot be negative.` });
        }
      }
    }
  }

  try {
    let expense_id = null;
    await db.withTransaction(async (tx) => {
      const expRes = await tx.run(
        `INSERT INTO expenses (category, vendor, amount, expense_date, notes, raw_ocr_text, staff_id) 
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [category.trim(), vendor, parsedAmount, expense_date, notes, raw_ocr_text, staff_id]
      );
      expense_id = expRes.lastID || expRes.lastInsertRowid;

      if (category === 'Pharmacy' && inventory_items && inventory_items.length > 0 && update_inventory) {
        for (const item of inventory_items) {
          await tx.run(
            `INSERT INTO inventory (medicine_name, batch_number, mrp, quantity, expiry_date) VALUES (?, ?, ?, ?, ?)`,
            [item.medicine_name, item.batch_number, item.mrp, item.quantity, item.expiry_date]
          );
        }
      }
    });

    writeAudit(
      req.user,
      'EXPENSE_CREATE',
      'expenses',
      expense_id,
      null,
      { category: category.trim(), vendor, amount: parsedAmount, expense_date },
      'Recorded clinic expense'
    );

    const message = (category === 'Pharmacy' && inventory_items && inventory_items.length > 0 && update_inventory)
      ? 'Expense & Inventory recorded successfully!'
      : 'Expense recorded successfully!';
    res.json({ message, expense_id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Patient Visit History
app.get('/api/patients/:id/visits', authenticateToken, (req, res) => {
  const patient_id = req.params.id;

  db.all(
    `SELECT v.id as visit_id, v.visit_date as created_at, v.planned_procedures, v.consultation_fee,
            v.subtotal, v.discount_type, v.discount_value, v.discount_amount, v.net_payable,
            u.name as doctor_name
     FROM visits v
     JOIN users u ON v.staff_id = u.id
     WHERE v.patient_id = ? AND (v.planned_procedures IS NULL OR v.planned_procedures != 'PHARMACY SALE')
     ORDER BY v.visit_date DESC`,
    [patient_id],
    (err, visits) => {
      if (err) return res.status(500).json({ error: err.message });

      // Also get pharmacy-only visits for this patient separately
      db.all(
        `SELECT v.id as visit_id, v.visit_date as created_at, v.planned_procedures, v.consultation_fee,
                v.subtotal, v.discount_type, v.discount_value, v.discount_amount, v.net_payable,
                u.name as doctor_name
         FROM visits v
         JOIN users u ON v.staff_id = u.id
         WHERE v.patient_id = ? AND v.planned_procedures = 'PHARMACY SALE'
         ORDER BY v.visit_date DESC`,
        [patient_id],
        (err2, pharmacyVisits) => {
          if (err2) pharmacyVisits = [];

          // Also fetch package purchases for this patient to include in visit history
          db.all(
            `SELECT p.*, u.name as staff_name
             FROM patient_packages p
             LEFT JOIN users u ON p.staff_id = u.id
             WHERE p.patient_id = ?
             ORDER BY p.created_at DESC`,
            [patient_id],
            (errPkg, pkgRows) => {
              if (errPkg) pkgRows = [];

              const packageHistory = (pkgRows || []).map(pkg => ({
                visit_id: `pkg_${pkg.id}`,
                is_package: true,
                package_id: pkg.id,
                created_at: pkg.created_at,
                doctor_name: pkg.staff_name || 'Front Desk / Clinic',
                package_name: pkg.package_name,
                total_sessions: pkg.total_sessions,
                sessions_used: pkg.sessions_used || 0,
                price_paid: pkg.price_paid,
                mode: pkg.mode || 'CASH',
                consultation_fee: 0,
                planned_procedures: `Package: ${pkg.package_name} (${pkg.total_sessions} sessions)`,
                procedures: [
                  {
                    id: `pkg_proc_${pkg.id}`,
                    visit_id: `pkg_${pkg.id}`,
                    name: `🎁 Package Booked: ${pkg.package_name} (${pkg.total_sessions} Sessions)`,
                    notes: `Mode: ${pkg.mode || 'CASH'} • Remaining: ${(pkg.total_sessions || 0) - (pkg.sessions_used || 0)} sessions`,
                    amount: pkg.price_paid,
                    area: ''
                  }
                ],
                medicines: [],
                payments: [
                  {
                    id: `pkg_pay_${pkg.id}`,
                    visit_id: `pkg_${pkg.id}`,
                    mode: pkg.mode || 'CASH',
                    amount_received: pkg.price_paid
                  }
                ],
                pharmacy_total: 0,
                has_pharmacy: false
              }));

              // Combine all visit IDs to fetch sub-records
              const allVisits = [...visits, ...pharmacyVisits];
              if (allVisits.length === 0) {
                db.all(
                  `SELECT appointment_date, appointment_time, notes, status 
                   FROM appointments 
                   WHERE (patient_id = ? OR patient_id = (SELECT skinssence_id FROM patients WHERE id = ?) OR mobile = (SELECT mobile FROM patients WHERE id = ?))
                     AND (status IS NULL OR (status != 'CANCELLED' AND status != 'CANCEL'))
                     AND date(appointment_date) >= date('now', '-1 day')
                   ORDER BY appointment_date ASC, appointment_time ASC LIMIT 1`,
                  [patient_id, patient_id, patient_id],
                  (errAppt, apptRows = []) => {
                    const nA = (!errAppt && apptRows && apptRows.length > 0) ? apptRows[0] : null;
                    return res.json(packageHistory.map(pkg => ({ ...pkg, next_appointment: nA })));
                  }
                );
                return;
              }

              const placeholders = allVisits.map(() => '?').join(',');
              const allVisitIds = allVisits.map(v => v.visit_id);
              let procedures = [], medicines = [], payments = [];
              let nextAppt = null;
              let pending = 4;

              const checkDone = () => {
                pending--;
                if (pending === 0) {
                  // Build clinical visit records
                  const fullHistory = visits.map(v => {
                    const visitDate = v.created_at ? v.created_at.split('T')[0] : v.created_at;

                    // Find same-day pharmacy visits and merge their medicines/payments
                    const sameDayPharmacy = pharmacyVisits.filter(pv => {
                      const pvDate = pv.created_at ? pv.created_at.split('T')[0] : pv.created_at;
                      return pvDate === visitDate;
                    });
                    const sameDayPharmacyIds = sameDayPharmacy.map(pv => pv.visit_id);

                    const visitMeds = medicines.filter(m => m.visit_id === v.visit_id);
                    const pharmMeds = medicines.filter(m => sameDayPharmacyIds.includes(m.visit_id));
                    const visitPays = payments.filter(p => p.visit_id === v.visit_id);
                    const pharmPays = payments.filter(p => sameDayPharmacyIds.includes(p.visit_id));
                    const pharmTotal = pharmMeds.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);

                    const vProcs = procedures.filter(p => p.visit_id === v.visit_id);
                    const allMeds = [...visitMeds, ...pharmMeds];
                    const allPays = [...visitPays, ...pharmPays];

                    const cFee = parseFloat(v.consultation_fee) || 0;
                    const procTotal = vProcs.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
                    const medTotal = allMeds.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
                    const unifiedSubtotal = cFee + procTotal + medTotal;

                    const vDiscAmt = parseFloat(v.discount_amount) || 0;
                    const pharmDiscAmt = sameDayPharmacy.reduce((s, pv) => s + (parseFloat(pv.discount_amount) || 0), 0);
                    const totalDiscAmt = vDiscAmt + pharmDiscAmt;

                    const unifiedNet = Math.max(0, unifiedSubtotal - totalDiscAmt);
                    const totalPaid = allPays.reduce((s, p) => s + (parseFloat(p.amount_received) || 0), 0);

                    return {
                      ...v,
                      procedures: vProcs,
                      medicines: allMeds,
                      payments: allPays,
                      pharmacy_total: pharmTotal,
                      has_pharmacy: sameDayPharmacy.length > 0,
                      subtotal: unifiedSubtotal,
                      discount_amount: totalDiscAmt,
                      net_payable: unifiedNet,
                      amount_paid: totalPaid,
                      next_appointment: nextAppt
                    };
                  });

                  // Also add standalone pharmacy visits that have NO same-day clinical visit
                  const standalonePharmaVisits = pharmacyVisits.filter(pv => {
                    const pvDate = pv.created_at ? pv.created_at.split('T')[0] : pv.created_at;
                    return !visits.some(v => {
                      const vDate = v.created_at ? v.created_at.split('T')[0] : v.created_at;
                      return vDate === pvDate;
                    });
                  });

                  const standaloneHistory = standalonePharmaVisits.map(pv => ({
                    ...pv,
                    procedures: [],
                    medicines: medicines.filter(m => m.visit_id === pv.visit_id),
                    payments: payments.filter(p => p.visit_id === pv.visit_id),
                    pharmacy_total: medicines.filter(m => m.visit_id === pv.visit_id).reduce((s, m) => s + (parseFloat(m.amount) || 0), 0),
                    has_pharmacy: true,
                    next_appointment: nextAppt
                  }));

                  // Filter out packageHistory entries that already exist as [Package Sold] visits to prevent duplicates
                  const filteredPackageHistory = packageHistory.filter(pkgItem => {
                    return !fullHistory.some(v => (v.procedures || []).some(p => p.name && p.name.includes('[Package Sold]') && p.name.includes(pkgItem.package_name)));
                  }).map(pkg => ({ ...pkg, next_appointment: nextAppt }));

                  // Merge visits and package bookings, and sort by date descending
                  const combined = [...fullHistory, ...standaloneHistory, ...filteredPackageHistory].sort((a, b) =>
                    new Date(b.created_at) - new Date(a.created_at)
                  );
                  res.json(combined);
                }
              };

              db.all(`SELECT * FROM procedures WHERE visit_id IN (${placeholders})`, allVisitIds, (err, rows) => {
                if (!err) procedures = rows;
                checkDone();
              });
              db.all(`SELECT * FROM medicines WHERE visit_id IN (${placeholders})`, allVisitIds, (err, rows) => {
                if (!err) medicines = rows;
                checkDone();
              });
              db.all(`SELECT * FROM payments WHERE visit_id IN (${placeholders})`, allVisitIds, (err, rows) => {
                if (!err) payments = rows;
                checkDone();
              });
              db.all(
                `SELECT appointment_date, appointment_time, notes, status 
                 FROM appointments 
                 WHERE (patient_id = ? OR patient_id = (SELECT skinssence_id FROM patients WHERE id = ?) OR mobile = (SELECT mobile FROM patients WHERE id = ?))
                   AND (status IS NULL OR (status != 'CANCELLED' AND status != 'CANCEL'))
                   AND date(appointment_date) >= date('now', '-1 day')
                 ORDER BY appointment_date ASC, appointment_time ASC LIMIT 1`,
                [patient_id, patient_id, patient_id],
                (errAppt, apptRows = []) => {
                  if (!errAppt && apptRows && apptRows.length > 0) {
                    nextAppt = apptRows[0];
                  }
                  checkDone();
                }
              );
            }
          );
        }
      );
    }
  );
});

// --- REPORTS & COLLECTIONS ROUTES ---
// Helper for IST Date (UTC + 5:30)
const getISTDate = () => {
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  return new Date(now.getTime() + istOffset).toISOString().split('T')[0];
};

// Helper to parse DOB in various formats (DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD)
function parseDob(dobStr) {
  if (!dobStr) return null;
  const s = dobStr.trim();
  let day, month, year;
  if (s.includes('/')) {
    const p = s.split('/');
    if (p.length === 3) {
      if (p[0].length === 4) { year = parseInt(p[0], 10); month = parseInt(p[1], 10); day = parseInt(p[2], 10); }
      else { day = parseInt(p[0], 10); month = parseInt(p[1], 10); year = parseInt(p[2], 10); }
    }
  } else if (s.includes('-')) {
    const p = s.split('-');
    if (p.length === 3) {
      if (p[0].length === 4) { year = parseInt(p[0], 10); month = parseInt(p[1], 10); day = parseInt(p[2], 10); }
      else { day = parseInt(p[0], 10); month = parseInt(p[1], 10); year = parseInt(p[2], 10); }
    }
  }
  if (!day || !month || isNaN(day) || isNaN(month) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { day, month, year };
}

// Helper to get patients having birthdays today and in upcoming days
async function getUpcomingBirthdaysList(daysAhead = 3) {
  try {
    const rows = await db.allAsync("SELECT id, skinssence_id, first_name, last_name, mobile, dob FROM patients WHERE dob IS NOT NULL AND dob != ''");
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istDate = new Date(now.getTime() + istOffset);
    const currentMonth = istDate.getMonth() + 1;
    const currentDay = istDate.getDate();
    const currentYear = istDate.getFullYear();

    const list = [];
    rows.forEach(p => {
      const parsed = parseDob(p.dob);
      if (!parsed) return;
      const bdayThisYear = new Date(currentYear, parsed.month - 1, parsed.day);
      let diffDays = Math.round((bdayThisYear.setHours(0,0,0,0) - new Date(currentYear, currentMonth - 1, currentDay, 0,0,0,0).getTime()) / (1000 * 60 * 60 * 24));
      
      if (diffDays < 0) {
        const bdayNextYear = new Date(currentYear + 1, parsed.month - 1, parsed.day);
        diffDays = Math.round((bdayNextYear.setHours(0,0,0,0) - new Date(currentYear, currentMonth - 1, currentDay, 0,0,0,0).getTime()) / (1000 * 60 * 60 * 24));
      }

      if (diffDays >= 0 && diffDays <= daysAhead) {
        list.push({
          id: p.id,
          skinssence_id: p.skinssence_id,
          name: `${p.first_name} ${p.last_name || ''}`.trim(),
          mobile: p.mobile,
          dob: p.dob,
          is_today: diffDays === 0,
          days_until: diffDays,
          turning_age: parsed.year ? currentYear - parsed.year : null
        });
      }
    });

    list.sort((a, b) => a.days_until - b.days_until || a.name.localeCompare(b.name));
    return list;
  } catch (err) {
    console.error('Error fetching upcoming birthdays:', err);
    return [];
  }
}

// Helper to normalize payment modes for reporting
function normalizePaymentMode(rawMode) {
  if (!rawMode) return 'CASH';
  const upper = rawMode.toUpperCase();
  if (upper.includes('STORE')) return 'UPI (Store)';
  if (upper.includes('CLINIC')) return 'UPI (Clinic)';
  return upper;
}

// Helper to compute daily collection breakdown (Procedure Collection vs Medicine/Pharmacy Collection vs Total Collection)
function getDailyCollectionBreakdown(targetDate, callback) {
  const sqlPayments = `
    SELECT 
      p.id as payment_id,
      p.visit_id,
      p.amount_received,
      p.mode,
      p.purpose,
      p.payment_date,
      v.planned_procedures,
      (SELECT COALESCE(SUM(m.amount), 0) FROM medicines m WHERE m.visit_id = p.visit_id) as med_billed
    FROM payments p
    LEFT JOIN visits v ON p.visit_id = v.id
    WHERE (date(p.payment_date) = ? OR p.payment_date LIKE ?)
      AND p.amount_received > 0
      AND (v.planned_procedures IS NULL OR (v.planned_procedures NOT LIKE '%CANCEL%' AND v.planned_procedures NOT LIKE '%VOID%'))
  `;

  const sqlPackages = `
    SELECT pp.id, pp.price_paid, pp.mode, pp.created_at 
    FROM patient_packages pp
    WHERE (date(pp.created_at) = ? OR pp.created_at LIKE ?) 
      AND pp.price_paid > 0
      AND NOT EXISTS (
        SELECT 1 FROM payments p 
        WHERE p.patient_id = pp.patient_id 
          AND (date(p.payment_date) = date(pp.created_at) OR p.payment_date LIKE substr(pp.created_at, 1, 10) || '%')
      )
  `;

  const sqlWallet = `
    SELECT id, amount, mode, created_at
    FROM wallet_transactions
    WHERE (date(created_at) = ? OR created_at LIKE ?) AND type = 'CREDIT' AND amount > 0
  `;

  db.all(sqlPayments, [targetDate, `${targetDate}%`], (err, payRows) => {
    if (err) return callback(err);
    db.all(sqlPackages, [targetDate, `${targetDate}%`], (errPkg, pkgRows) => {
      if (errPkg) return callback(errPkg);
      db.all(sqlWallet, [targetDate, `${targetDate}%`], (errWal, walRows) => {
        if (errWal) return callback(errWal);

        let procedure_collection = 0;
        let medicine_collection = 0;
        let clinic_qr_count = 0;
        let clinic_qr_amount = 0;
        const modesMap = {};

        (payRows || []).forEach(p => {
          const amt = parseFloat(p.amount_received) || 0;
          const mode = normalizePaymentMode(p.mode);
          modesMap[mode] = (modesMap[mode] || 0) + amt;

          if (mode === 'UPI (Clinic)') {
            clinic_qr_count++;
            clinic_qr_amount += amt;
          }

          const isPharm = (p.purpose === 'PHARMACY') || (p.planned_procedures === 'PHARMACY SALE');
          if (isPharm) {
            medicine_collection += amt;
          } else {
            const medBilled = parseFloat(p.med_billed) || 0;
            if (medBilled > 0) {
              const medShare = Math.min(medBilled, amt);
              medicine_collection += medShare;
              procedure_collection += (amt - medShare);
            } else {
              procedure_collection += amt;
            }
          }
        });

        (pkgRows || []).forEach(pkg => {
          const amt = parseFloat(pkg.price_paid) || 0;
          const mode = normalizePaymentMode(pkg.mode);
          modesMap[mode] = (modesMap[mode] || 0) + amt;
          if (mode === 'UPI (Clinic)') {
            clinic_qr_count++;
            clinic_qr_amount += amt;
          }
          procedure_collection += amt;
        });

        (walRows || []).forEach(w => {
          const amt = parseFloat(w.amount) || 0;
          const mode = normalizePaymentMode(w.mode);
          modesMap[mode] = (modesMap[mode] || 0) + amt;
          if (mode === 'UPI (Clinic)') {
            clinic_qr_count++;
            clinic_qr_amount += amt;
          }
          procedure_collection += amt;
        });

        const total_collection = procedure_collection + medicine_collection;
        const modes = Object.keys(modesMap).map(m => ({ mode: m, total: modesMap[m] }));

        callback(null, {
          procedure_collection,
          medicine_collection,
          total_collection,
          modes,
          clinic_qr_count,
          clinic_qr_amount,
          clinic_qr_completed: clinic_qr_count >= 1
        });
      });
    });
  });
}

// Helper to calculate pending follow-up appointments for patients who visited on a given date (default today IST)
function getPendingFollowupsData(targetDate, callback) {
  const dateStr = targetDate || getISTDate();
  const sql = `
    SELECT p.id as patient_id, p.skinssence_id, p.first_name, p.last_name, p.mobile,
           MAX(v.id) as latest_visit_id,
           MAX(v.visit_date) as visit_date,
           MAX(COALESCE(v.followup_status, '')) as followup_status,
           MAX(COALESCE(v.followup_reason, '')) as followup_reason,
           (
             SELECT COUNT(*) 
             FROM appointments a 
             WHERE (a.patient_id = p.skinssence_id OR a.patient_id = CAST(p.id AS TEXT) OR a.mobile = p.mobile)
               AND date(a.appointment_date) > date(?)
               AND (a.status IS NULL OR a.status NOT IN ('CANCELLED', 'NO_SHOW'))
           ) as future_appointments_count,
           (
             SELECT MIN(a.appointment_date)
             FROM appointments a
             WHERE (a.patient_id = p.skinssence_id OR a.patient_id = CAST(p.id AS TEXT) OR a.mobile = p.mobile)
               AND date(a.appointment_date) > date(?)
               AND (a.status IS NULL OR a.status NOT IN ('CANCELLED', 'NO_SHOW'))
           ) as next_appointment_date
    FROM visits v
    JOIN patients p ON v.patient_id = p.id
    WHERE (date(v.visit_date) = ? OR v.visit_date LIKE ?)
      AND (v.planned_procedures IS NULL OR (v.planned_procedures NOT LIKE '%CANCEL%' AND v.planned_procedures NOT LIKE '%VOID%'))
    GROUP BY p.id, p.skinssence_id, p.first_name, p.last_name, p.mobile
    ORDER BY latest_visit_id DESC
  `;

  db.all(sql, [dateStr, dateStr, dateStr, `${dateStr}%`], (err, rows = []) => {
    if (err) return callback(err);

    const pendingPatients = rows.filter(r => 
      (parseInt(r.future_appointments_count, 10) || 0) === 0 && 
      r.followup_status !== 'NOT_REQUIRED'
    );

    callback(null, {
      date: dateStr,
      totalVisited: rows.length,
      pendingCount: pendingPatients.length,
      pendingPatients: pendingPatients,
      allVisitedPatients: rows
    });
  });
}

// 1. Staff: Today's Collection
app.get('/api/staff/collection/today', authenticateToken, (req, res) => {
  const today = req.query.date || getISTDate();
  const wantBreakdown = req.query.breakdown === 'true' || req.query.breakdown === '1';

  getDailyCollectionBreakdown(today, (err, data) => {
    if (err) return res.status(500).json({ error: err.message });
    if (wantBreakdown) {
      res.json(data);
    } else {
      // Return modes array for backward compatibility with older client builds
      res.json(data.modes || []);
    }
  });
});

// Daily Clinic QR Code Status Check (1 transaction required per day)
app.get('/api/payments/daily-clinic-qr-status', authenticateToken, (req, res) => {
  const today = req.query.date || getISTDate();
  getDailyCollectionBreakdown(today, (err, data) => {
    if (err) return res.status(500).json({ error: err.message });
    const count = data.clinic_qr_count || 0;
    const completed = count >= 1;
    res.json({
      date: today,
      clinic_qr_count: count,
      clinic_qr_amount: data.clinic_qr_amount || 0,
      clinic_qr_completed: completed,
      required_per_day: 1,
      message: completed
        ? 'Daily Clinic QR payment requirement satisfied.'
        : 'At least 1 transaction on Clinic QR code (Skinssence Laser & Skincare Clinic) is required today.'
    });
  });
});

// Helper to parse clean medicine name, quantity, batch
function parseMedicineDetails(details) {
  if (!details || typeof details !== 'string') return { name: 'Unknown', qty: 1, batch: '' };
  
  let name = details;
  let batch = '';
  let qty = 1;

  const qtyMatch = details.match(/\(Qty:\s*(\d+)\)/i);
  if (qtyMatch) qty = parseInt(qtyMatch[1], 10) || 1;

  const batchMatch = details.match(/\[Batch:\s*([^\]]+)\]/i);
  if (batchMatch) batch = batchMatch[1].trim();

  name = details.split('[')[0].split('(Qty:')[0].split('|')[0].trim();
  return { name: name || details, qty, batch };
}

const formatMonthLabel = (monthKey) => {
  const [year, month] = monthKey.split('-');
  const date = new Date(parseInt(year, 10), parseInt(month, 10) - 1, 1);
  return date.toLocaleString('en-IN', { month: 'short', year: 'numeric' });
};

const formatFullMonthLabel = (monthKey) => {
  const [year, month] = monthKey.split('-');
  const date = new Date(parseInt(year, 10), parseInt(month, 10) - 1, 1);
  return date.toLocaleString('en-IN', { month: 'long', year: 'numeric' });
};

// 2. Comprehensive Clinic Sales & Revenue Analytics Report (Includes Consultation Fees, Procedures, & Pharmacy)
app.get('/api/admin/reports', authenticateToken, authorizeRole('DOCTOR'), (req, res) => {
  const todayStr = getISTDate();
  const currMonthKey = todayStr.substring(0, 7); // "YYYY-MM"

  // Previous Month Key
  const d = new Date(parseInt(currMonthKey.split('-')[0], 10), parseInt(currMonthKey.split('-')[1], 10) - 2, 1);
  const prevMonthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

  // Fetch patient registration date (when S-number was created)
  db.all(`
    SELECT id as patient_id, skinssence_id, date(created_at) as reg_date, strftime('%Y-%m', created_at) as reg_month_key
    FROM patients
  `, [], (errPatients, patientRegRows = []) => {
    if (errPatients) return res.status(500).json({ error: errPatients.message });

    const patientRegMap = {};
    const registrationsPerMonth = {};
    (patientRegRows || []).forEach(p => {
      patientRegMap[p.patient_id] = p;
      if (p.reg_month_key) {
        registrationsPerMonth[p.reg_month_key] = (registrationsPerMonth[p.reg_month_key] || 0) + 1;
      }
    });

    db.all(`
      SELECT v.id, v.patient_id, v.consultation_fee, date(v.visit_date) as visit_date, strftime('%Y-%m', v.visit_date) as month_key
      FROM visits v
    `, [], (errV, visitRows) => {
    if (errV) return res.status(500).json({ error: errV.message });

    db.all(`
      SELECT p.id, p.name, p.amount, p.visit_id, v.patient_id, v.package_redeemed_id, date(v.visit_date) as visit_date, strftime('%Y-%m', v.visit_date) as month_key
      FROM procedures p
      JOIN visits v ON p.visit_id = v.id
    `, [], (err, procRows) => {
      if (err) return res.status(500).json({ error: err.message });

      db.all(`
        SELECT m.id, m.details, m.amount, date(v.visit_date) as visit_date, strftime('%Y-%m', v.visit_date) as month_key
        FROM medicines m
        JOIN visits v ON m.visit_id = v.id
      `, [], (err2, medRows) => {
        if (err2) return res.status(500).json({ error: err2.message });

        db.all(`SELECT id, patient_id, package_name, price_paid, total_sessions FROM patient_packages`, [], (errPkg, allPkgs = []) => {
        db.all(`
          SELECT m.*, i.mrp
          FROM inventory_stock_movements m
          LEFT JOIN inventory i ON m.item_id = i.id
          WHERE m.movement_type = 'CLINIC_USE' OR m.reason LIKE '%Clinic%'
          ORDER BY m.created_at DESC, m.id DESC
        `, [], (errMov, clinicMovs = []) => {
          const visits = visitRows || [];
          const procs = procRows || [];
          const meds = medRows || [];

          // Pre-calculate allocated value for each procedure (e.g. allocated package value for redeemed sessions)
          procs.forEach(p => {
            const isRedeemed = (p.name || '').includes('[Redeemed Session') || p.amount === 0;
            if (isRedeemed) {
              let matchedPkg = null;
              if (p.package_redeemed_id) {
                matchedPkg = allPkgs.find(pkg => pkg.id === p.package_redeemed_id);
              }
              if (!matchedPkg && p.patient_id) {
                const match = (p.name || '').match(/\[Redeemed Session \d+ of \d+\]\s*(.*)/i);
                const pName = match ? match[1].trim().toLowerCase() : '';
                matchedPkg = allPkgs.find(pkg => pkg.patient_id === p.patient_id && (pName ? (pkg.package_name || '').toLowerCase().includes(pName) : true));
              }
              const sessionVal = (matchedPkg && matchedPkg.total_sessions > 0) ? ((parseFloat(matchedPkg.price_paid) || 0) / matchedPkg.total_sessions) : 0;
              p.allocated_amount = sessionVal;
            } else {
              p.allocated_amount = parseFloat(p.amount) || 0;
            }
          });

          // 1. TODAY STATS
          const todayVisits = visits.filter(v => v.visit_date === todayStr);
          const todayProcs = procs.filter(p => p.visit_date === todayStr);
          const todayMeds = meds.filter(m => m.visit_date === todayStr);
          
          const todayConsultationRevenue = todayVisits.reduce((s, v) => s + (parseFloat(v.consultation_fee) || 0), 0);
          const todayConsultationCount = todayVisits.filter(v => (parseFloat(v.consultation_fee) || 0) > 0).length;
          const todayProcRevenue = todayProcs.reduce((s, p) => s + (parseFloat(p.allocated_amount) || 0), 0);
          const todayProcSessions = todayProcs.length;
          const todayRedeemedSessionsValue = todayProcs.filter(p => (p.name || '').includes('[Redeemed Session')).reduce((s, p) => s + (parseFloat(p.allocated_amount) || 0), 0);
          const todayMedRevenue = todayMeds.reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
          const todayMedTransactions = todayMeds.length;
          const todayMedUnitsSold = todayMeds.reduce((s, m) => s + parseMedicineDetails(m.details).qty, 0);
          const todayTotalClinicSale = todayConsultationRevenue + todayProcRevenue + todayMedRevenue;

          // Today's patient footfall calculation
          const todayPatientSet = new Set(todayVisits.filter(v => v.patient_id).map(v => v.patient_id));
          let todayNewPatients = 0;
          todayPatientSet.forEach(pId => {
            const preg = patientRegMap[pId];
            if (preg && preg.reg_date === todayStr) {
              todayNewPatients++;
            }
          });
          const todayRegistrations = (patientRegRows || []).filter(p => p.reg_date === todayStr).length;

          let todayClinicUseAmt = 0;
          let todayClinicUseQty = 0;
          (clinicMovs || []).forEach(m => {
            if ((m.created_at || '').startsWith(todayStr)) {
              const q = Math.abs(parseFloat(m.quantity) || 0);
              const amt = parseFloat(m.total_amount) || (q * (parseFloat(m.unit_price) || parseFloat(m.mrp) || 0));
              todayClinicUseAmt += amt;
              todayClinicUseQty += q;
            }
          });

          const todayStats = {
            totalClinicSale: todayTotalClinicSale,
            clinicUseAmount: todayClinicUseAmt,
            clinicUseQty: todayClinicUseQty,
            packageRedemptionValue: todayRedeemedSessionsValue,
            consultationRevenue: todayConsultationRevenue,
            consultationCount: todayConsultationCount,
            procedureRevenue: todayProcRevenue,
            procedureSessions: todayProcSessions,
            medicineRevenue: todayMedRevenue,
            medicineTransactions: todayMedTransactions,
            medicineUnitsSold: todayMedUnitsSold,
            totalPatients: todayPatientSet.size,
            newPatients: todayNewPatients,
            returningPatients: Math.max(0, todayPatientSet.size - todayNewPatients),
            totalRegistrations: todayRegistrations
          };

          // 2. MONTHS MAP
          const monthsMap = {};

          const getOrInitMonth = (mKey) => {
            if (!monthsMap[mKey]) {
              monthsMap[mKey] = {
                monthKey: mKey,
                monthLabel: formatMonthLabel(mKey),
                fullMonthLabel: formatFullMonthLabel(mKey),
                consultationRevenue: 0,
                consultationCount: 0,
                procedureRevenue: 0,
                procedureSessions: 0,
                medicineRevenue: 0,
                medicineTransactions: 0,
                medicineUnitsSold: 0,
                totalClinicSale: 0,
                clinicUseAmount: 0,
                clinicUseQty: 0,
                clinicUseList: [],
                totalPatients: 0,
                newPatients: 0,
                returningPatients: 0,
                patientSet: new Set(),
                newPatientSet: new Set(),
                procedures: {},
                medicines: {},
                dailyMap: {}
              };
            }
            return monthsMap[mKey];
          };

          // Ensure current & prev months are initialized
          getOrInitMonth(currMonthKey);
          getOrInitMonth(prevMonthKey);

          // Populate Clinic Use consumption per month
          (clinicMovs || []).forEach(m => {
            const mKey = (m.created_at || '').substring(0, 7) || currMonthKey;
            const mObj = getOrInitMonth(mKey);
            const q = Math.abs(parseFloat(m.quantity) || 0);
            const amt = parseFloat(m.total_amount) || (q * (parseFloat(m.unit_price) || parseFloat(m.mrp) || 0));
            mObj.clinicUseAmount = (mObj.clinicUseAmount || 0) + amt;
            mObj.clinicUseQty = (mObj.clinicUseQty || 0) + q;
            mObj.clinicUseList.push({
              id: m.id,
              date: (m.created_at || '').substring(0, 10),
              created_at: m.created_at,
              medicine_name: m.medicine_name,
              batch_number: m.batch_number,
              quantity: m.quantity,
              unit_price: parseFloat(m.unit_price) || parseFloat(m.mrp) || 0,
              total_amount: amt,
              notes: m.reason,
              user_name: m.user_name
            });
          });

          // Process Consultations & Patient Footfall
          visits.forEach(v => {
            const mKey = v.month_key || currMonthKey;
            const mObj = getOrInitMonth(mKey);

            if (v.patient_id) {
              mObj.patientSet.add(v.patient_id);
              const preg = patientRegMap[v.patient_id];
              if (preg && preg.reg_month_key === mKey) {
                mObj.newPatientSet.add(v.patient_id);
              }
            }
            const cFee = parseFloat(v.consultation_fee) || 0;
            if (cFee > 0) {
              mObj.consultationRevenue += cFee;
              mObj.consultationCount += 1;
              mObj.totalClinicSale += cFee;

              const dKey = v.visit_date;
              if (dKey) {
                if (!mObj.dailyMap[dKey]) mObj.dailyMap[dKey] = { date: dKey, consultationSale: 0, procedureSale: 0, medicineSale: 0, totalSale: 0 };
                mObj.dailyMap[dKey].consultationSale = (mObj.dailyMap[dKey].consultationSale || 0) + cFee;
                mObj.dailyMap[dKey].totalSale += cFee;
              }
            }
          });

          // Process Procedures
          procs.forEach(p => {
            const mKey = p.month_key || currMonthKey;
            const mObj = getOrInitMonth(mKey);
            const amt = parseFloat(p.allocated_amount) || 0;
            mObj.procedureRevenue += amt;
            mObj.procedureSessions += 1;
            mObj.totalClinicSale += amt;

            let pName = p.name ? p.name.trim() : 'General Procedure';
            if (pName.includes('[Redeemed Session')) {
              const match = pName.match(/\[Redeemed Session \d+ of \d+\]\s*(.*)/i);
              if (match && match[1]) pName = `${match[1].trim()} (Redeemed Session)`;
            }
            if (!mObj.procedures[pName]) mObj.procedures[pName] = { name: pName, sessions: 0, revenue: 0 };
            mObj.procedures[pName].sessions += 1;
            mObj.procedures[pName].revenue += amt;

            const dKey = p.visit_date;
            if (dKey) {
              if (!mObj.dailyMap[dKey]) mObj.dailyMap[dKey] = { date: dKey, consultationSale: 0, procedureSale: 0, medicineSale: 0, totalSale: 0 };
              mObj.dailyMap[dKey].procedureSale += amt;
              mObj.dailyMap[dKey].totalSale += amt;
            }
          });

      // Process Medicines
      meds.forEach(m => {
        const mKey = m.month_key || currMonthKey;
        const mObj = getOrInitMonth(mKey);
        const amt = parseFloat(m.amount) || 0;
        const parsed = parseMedicineDetails(m.details);
        mObj.medicineRevenue += amt;
        mObj.medicineTransactions += 1;
        mObj.medicineUnitsSold += parsed.qty;

        const mName = parsed.name;
        if (!mObj.medicines[mName]) mObj.medicines[mName] = { name: mName, unitsSold: 0, revenue: 0, transactions: 0 };
        mObj.medicines[mName].unitsSold += parsed.qty;
        mObj.medicines[mName].revenue += amt;
        mObj.medicines[mName].transactions += 1;

        const dKey = m.visit_date;
        if (dKey) {
          if (!mObj.dailyMap[dKey]) mObj.dailyMap[dKey] = { date: dKey, procedureSale: 0, medicineSale: 0, totalSale: 0 };
          mObj.dailyMap[dKey].medicineSale += amt;
          mObj.dailyMap[dKey].totalSale += amt;
        }
      });

      // Finalize totals and rankings for all months
      const allMonthsKeys = Object.keys(monthsMap).sort().reverse();
      const monthWiseSales = allMonthsKeys.map(mKey => {
        const mObj = monthsMap[mKey];
        mObj.totalSale = mObj.procedureRevenue + mObj.medicineRevenue;
        mObj.totalClinicSale = mObj.totalSale;
        mObj.avgMedicineSale = mObj.medicineTransactions > 0 ? (mObj.medicineRevenue / mObj.medicineTransactions) : 0;
        mObj.totalPatients = mObj.patientSet ? mObj.patientSet.size : 0;
        mObj.newPatients = mObj.newPatientSet ? mObj.newPatientSet.size : 0;
        mObj.returningPatients = Math.max(0, mObj.totalPatients - mObj.newPatients);
        mObj.totalRegistrations = registrationsPerMonth[mKey] || 0;
        delete mObj.patientSet;
        delete mObj.newPatientSet;

        // Procedure Rankings
        const procList = Object.values(mObj.procedures).map(p => ({
          ...p,
          avgRevenuePerSession: p.sessions > 0 ? (p.revenue / p.sessions) : 0
        }));
        mObj.topProceduresBySessions = [...procList]
          .sort((a, b) => b.sessions - a.sessions)
          .map((p, idx) => ({ rank: idx + 1, ...p }));
        
        mObj.topProceduresByRevenue = [...procList]
          .sort((a, b) => b.revenue - a.revenue)
          .map((p, idx) => ({ rank: idx + 1, ...p }));

        // Medicine Rankings
        const medList = Object.values(mObj.medicines);
        mObj.topMedicinesByQty = [...medList]
          .sort((a, b) => b.unitsSold - a.unitsSold)
          .map((m, idx) => ({ rank: idx + 1, ...m }));
        
        mObj.topMedicinesByRevenue = [...medList]
          .sort((a, b) => b.revenue - a.revenue)
          .map((m, idx) => ({ rank: idx + 1, ...m }));

        // Daily List
        mObj.dailySalesList = Object.values(mObj.dailyMap)
          .sort((a, b) => b.date.localeCompare(a.date))
          .map(dItem => {
            const parts = dItem.date.split('-');
            const dObj = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
            const dateLabel = dObj.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
            return { ...dItem, dateLabel };
          });

        return mObj;
      });

      const currMonthObj = monthsMap[currMonthKey];
      const prevMonthObj = monthsMap[prevMonthKey];

      // Monthly Comparison (Current vs Previous)
      const calcChange = (curr, prev) => {
        const diff = curr - prev;
        const pct = prev > 0 ? ((diff / prev) * 100).toFixed(1) : 'N/A';
        return { diff, pct };
      };

      const comparison = {
        totalSale: { curr: currMonthObj.totalClinicSale, prev: prevMonthObj.totalClinicSale, ...calcChange(currMonthObj.totalClinicSale, prevMonthObj.totalClinicSale) },
        procedureRevenue: { curr: currMonthObj.procedureRevenue, prev: prevMonthObj.procedureRevenue, ...calcChange(currMonthObj.procedureRevenue, prevMonthObj.procedureRevenue) },
        medicineRevenue: { curr: currMonthObj.medicineRevenue, prev: prevMonthObj.medicineRevenue, ...calcChange(currMonthObj.medicineRevenue, prevMonthObj.medicineRevenue) },
        totalPatients: { curr: currMonthObj.totalPatients || 0, prev: prevMonthObj.totalPatients || 0, ...calcChange(currMonthObj.totalPatients || 0, prevMonthObj.totalPatients || 0) },
        newPatients: { curr: currMonthObj.newPatients || 0, prev: prevMonthObj.newPatients || 0, ...calcChange(currMonthObj.newPatients || 0, prevMonthObj.newPatients || 0) },
        procedureSessions: { curr: currMonthObj.procedureSessions, prev: prevMonthObj.procedureSessions, ...calcChange(currMonthObj.procedureSessions, prevMonthObj.procedureSessions) },
        medicineTransactions: { curr: currMonthObj.medicineTransactions, prev: prevMonthObj.medicineTransactions, ...calcChange(currMonthObj.medicineTransactions, prevMonthObj.medicineTransactions) }
      };

      const availableMonths = allMonthsKeys.map(k => ({
        key: k,
        label: monthsMap[k].fullMonthLabel
      }));

      getPendingFollowupsData(todayStr, (errF, fData) => {
        todayStats.pendingFollowupsCount = fData ? fData.pendingCount : 0;
        res.json({
          today: todayStats,
          currentMonth: currMonthObj,
          previousMonth: prevMonthObj,
          comparison,
          monthWiseSales,
          availableMonths,
          // Legacy fields for backwards compatibility
          todayLegacy: { clinic_points: todayProcRevenue, medicine_points: todayMedRevenue, expense: 0 },
          months: {},
          years: {}
        });
      });
    });
    });
  });
  });
});
});
});

app.get('/api/reports/procedures', authenticateToken, (req, res) => {
  db.all(`
    SELECT COALESCE(m.code, 'N/A') as procedure_code,
           COALESCE(m.name, p.name) as name,
           COALESCE(m.category, 'General') as category,
           COUNT(*) as frequency,
           SUM(p.amount) as revenue,
           ROUND(AVG(p.amount), 2) as avg_revenue,
           MIN(p.amount) as min_price,
           MAX(p.amount) as max_price
    FROM procedures p
    LEFT JOIN master_procedures m ON p.procedure_id = m.id
    GROUP BY COALESCE(m.id, p.name)
    ORDER BY frequency DESC, revenue DESC
    LIMIT 50
  `, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});


// ============================================================
// DAILY DIARY / DAY BOOK (Day-Wise Complete Activity View)
// ============================================================
// Middleware checking DOCTOR role OR staff with can_see_daily_diary / can_view_diary permission
const authorizeDiaryAccess = (req, res, next) => {
  if (req.user.role === 'DOCTOR' || req.user.role === 'ADMIN') {
    return next();
  }
  db.get('SELECT permissions FROM users WHERE id = ?', [req.user.id], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(403).json({ error: 'Access denied: User account not found.' });
    let perms = {};
    try {
      perms = row.permissions ? (typeof row.permissions === 'string' ? JSON.parse(row.permissions) : row.permissions) : {};
    } catch(e) {}
    if (perms.can_see_daily_diary || perms.can_view_diary) {
      return next();
    }
    return res.status(403).json({ error: 'Access denied: Daily Diary viewing is disabled for your staff account.' });
  });
};

// --- SESSION MANAGEMENT APIS ---
// 1. Get current session status & 2-category financial reports (Session 1, Session 2, Full Day)
app.get('/api/sessions/status', authenticateToken, async (req, res) => {
  try {
    const targetDate = (req.query.date || getISTDate()).slice(0, 10);
    const sessionInfo = await getActiveSessionForDate(targetDate);
    const reportData = await calculateSessionFinancialReports(targetDate);
    const staffSummaryRow = await db.getAsync(
      'SELECT * FROM staff_daily_reports WHERE report_date = ? ORDER BY id DESC LIMIT 1',
      [targetDate]
    );

    res.json({
      date: targetDate,
      active_session_num: sessionInfo.session_num,
      can_transact: sessionInfo.can_transact,
      active_session_name: sessionInfo.active_session_name,
      session_1: sessionInfo.s1 || {
        session_date: targetDate,
        session_number: 1,
        status: 'OPEN',
        opened_at: null,
        closed_at: null
      },
      session_2: sessionInfo.s2 || {
        session_date: targetDate,
        session_number: 2,
        status: sessionInfo.s1 && sessionInfo.s1.status === 'CLOSED' ? 'OPEN' : 'NOT_STARTED',
        opened_at: sessionInfo.s1 ? sessionInfo.s1.closed_at : null,
        closed_at: null
      },
      reports: reportData,
      staff_submission: {
        submitted: !!staffSummaryRow,
        report: staffSummaryRow || null,
        staff_name: staffSummaryRow ? staffSummaryRow.staff_name : null,
        submission_date: staffSummaryRow ? (staffSummaryRow.created_at || staffSummaryRow.report_date) : null
      }
    });
  } catch (err) {
    console.error('Error in /api/sessions/status:', err);
    res.status(500).json({ error: err.message });
  }
});

// 2. End session (Staff or Admin closes Session 1 or Session 2)
app.post('/api/sessions/end', authenticateToken, async (req, res) => {
  try {
    const targetDate = (req.body.date || getISTDate()).slice(0, 10);
    const sessionNum = parseInt(req.body.session_number, 10);

    if (sessionNum !== 1 && sessionNum !== 2) {
      return res.status(400).json({ error: 'Invalid session number. Must be 1 or 2.' });
    }

    const userId = req.user.id;
    const userName = req.user.name || req.user.username || 'Staff';
    const nowIso = new Date().toISOString();

    const existingSessions = await db.allAsync(
      'SELECT * FROM clinic_daily_sessions WHERE session_date = ? ORDER BY session_number ASC',
      [targetDate]
    );

    const s1 = (existingSessions || []).find(s => s.session_number === 1);
    const s2 = (existingSessions || []).find(s => s.session_number === 2);

    if (sessionNum === 1) {
      if (s1 && s1.status === 'CLOSED') {
        return res.status(400).json({ error: 'Session 1 (Morning) is already closed for this date.' });
      }

      const rep = await calculateSessionFinancialReports(targetDate);
      const s1Rep = rep.session_1;

      if (s1) {
        await db.runAsync(`
          UPDATE clinic_daily_sessions 
          SET status = 'CLOSED', closed_at = ?, closed_by_id = ?, closed_by_name = ?,
              procedure_collection = ?, medicine_collection = ?, grand_total = ?, updated_at = ?
          WHERE id = ?
        `, [nowIso, userId, userName, s1Rep.procedure_collection, s1Rep.medicine_collection, s1Rep.grand_total, nowIso, s1.id]);
      } else {
        await db.runAsync(`
          INSERT INTO clinic_daily_sessions (
            session_date, session_number, status, opened_at, closed_at, closed_by_id, closed_by_name,
            procedure_collection, medicine_collection, grand_total, created_at, updated_at
          ) VALUES (?, 1, 'CLOSED', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [targetDate, nowIso, nowIso, userId, userName, s1Rep.procedure_collection, s1Rep.medicine_collection, s1Rep.grand_total, nowIso, nowIso]);
      }

      // Automatically open Session 2
      if (!s2) {
        await db.runAsync(`
          INSERT INTO clinic_daily_sessions (
            session_date, session_number, status, opened_at, created_at, updated_at
          ) VALUES (?, 2, 'OPEN', ?, ?, ?)
        `, [targetDate, nowIso, nowIso, nowIso]);
      } else if (s2.status === 'CLOSED') {
        // preserve
      } else {
        await db.runAsync('UPDATE clinic_daily_sessions SET status = \'OPEN\' WHERE id = ?', [s2.id]);
      }

      writeAudit(req.user, 'END_SESSION_1', 'SESSIONS', null, null, s1Rep, `Session 1 ended by ${userName}`);
    } else if (sessionNum === 2) {
      if (!s1 || s1.status !== 'CLOSED') {
        return res.status(400).json({ error: 'Session 1 must be closed before Session 2 can be closed.' });
      }
      if (s2 && s2.status === 'CLOSED') {
        return res.status(400).json({ error: 'Session 2 (Evening) is already closed for this date.' });
      }

      const rep = await calculateSessionFinancialReports(targetDate);
      const s2Rep = rep.session_2;

      if (s2) {
        await db.runAsync(`
          UPDATE clinic_daily_sessions 
          SET status = 'CLOSED', closed_at = ?, closed_by_id = ?, closed_by_name = ?,
              procedure_collection = ?, medicine_collection = ?, grand_total = ?, updated_at = ?
          WHERE id = ?
        `, [nowIso, userId, userName, s2Rep.procedure_collection, s2Rep.medicine_collection, s2Rep.grand_total, nowIso, s2.id]);
      } else {
        await db.runAsync(`
          INSERT INTO clinic_daily_sessions (
            session_date, session_number, status, opened_at, closed_at, closed_by_id, closed_by_name,
            procedure_collection, medicine_collection, grand_total, created_at, updated_at
          ) VALUES (?, 2, 'CLOSED', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [targetDate, nowIso, nowIso, userId, userName, s2Rep.procedure_collection, s2Rep.medicine_collection, s2Rep.grand_total, nowIso, nowIso]);
      }

      writeAudit(req.user, 'END_SESSION_2', 'SESSIONS', null, null, s2Rep, `Session 2 ended by ${userName}`);
    }

    const updatedReports = await calculateSessionFinancialReports(targetDate);
    const sessionStatus = await getActiveSessionForDate(targetDate);
    const endStaffSummaryRow = await db.getAsync(
      'SELECT * FROM staff_daily_reports WHERE report_date = ? ORDER BY id DESC LIMIT 1',
      [targetDate]
    );

    res.json({
      message: `Session ${sessionNum} closed successfully!`,
      session_number: sessionNum,
      reports: updatedReports,
      session_status: sessionStatus,
      staff_submission: {
        submitted: !!endStaffSummaryRow,
        report: endStaffSummaryRow || null,
        staff_name: endStaffSummaryRow ? endStaffSummaryRow.staff_name : null,
        submission_date: endStaffSummaryRow ? (endStaffSummaryRow.created_at || endStaffSummaryRow.report_date) : null
      }
    });
  } catch (err) {
    console.error('Error in /api/sessions/end:', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Reopen session (ADMIN ONLY - with mandatory audit log & reason)
app.post('/api/sessions/reopen', authenticateToken, async (req, res) => {
  try {
    const role = (req.user?.role || '').toUpperCase();
    if (role !== 'ADMIN' && role !== 'DOCTOR') {
      return res.status(403).json({ error: 'Access denied: Only an Administrator can reopen a closed session.' });
    }

    const targetDate = (req.body.date || getISTDate()).slice(0, 10);
    const sessionNum = parseInt(req.body.session_number, 10);
    const reason = (req.body.reason || '').trim();

    if (sessionNum !== 1 && sessionNum !== 2) {
      return res.status(400).json({ error: 'Invalid session number. Must be 1 or 2.' });
    }

    if (!reason) {
      return res.status(400).json({ error: 'A mandatory reason is required to reopen a closed session.' });
    }

    const userId = req.user.id;
    const userName = req.user.name || req.user.username || 'Admin';
    const nowIso = new Date().toISOString();

    const existingSessions = await db.allAsync(
      'SELECT * FROM clinic_daily_sessions WHERE session_date = ? ORDER BY session_number ASC',
      [targetDate]
    );

    const targetSession = (existingSessions || []).find(s => s.session_number === sessionNum);
    if (!targetSession || targetSession.status !== 'CLOSED') {
      return res.status(400).json({ error: `Session ${sessionNum} is not currently closed.` });
    }

    await db.runAsync(`
      UPDATE clinic_daily_sessions
      SET status = 'OPEN', reopened_at = ?, reopened_by_id = ?, reopened_by_name = ?, reopen_reason = ?, updated_at = ?
      WHERE id = ?
    `, [nowIso, userId, userName, reason, nowIso, targetSession.id]);

    writeAudit(req.user, 'REOPEN_SESSION', 'SESSIONS', targetSession.id, { status: 'CLOSED' }, { status: 'OPEN', reason }, reason);

    const updatedReports = await calculateSessionFinancialReports(targetDate);
    const sessionStatus = await getActiveSessionForDate(targetDate);

    res.json({
      message: `Session ${sessionNum} reopened successfully by Admin.`,
      session_number: sessionNum,
      reports: updatedReports,
      session_status: sessionStatus
    });
  } catch (err) {
    console.error('Error in /api/sessions/reopen:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/diary', authenticateToken, authorizeDiaryAccess, (req, res) => {
  const targetDate = req.query.date || getISTDate();

  // Helper for IST time formatting
  const formatISTTime = (dateStr) => {
    if (!dateStr) return '';
    try {
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) return dateStr;
      return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
    } catch (e) {
      return '';
    }
  };

  // 1. Visits for targetDate
  const visitsSql = `
    SELECT v.id as visit_id, v.patient_id, v.visit_date, v.consultation_fee, v.planned_procedures,
           v.subtotal, v.discount_type, v.discount_value, v.discount_amount, v.net_payable,
           v.bill_sent_at, v.bill_sent_by,
           p.first_name, p.last_name, p.skinssence_id, p.mobile,
           u.name as staff_name
    FROM visits v
    JOIN patients p ON v.patient_id = p.id
    LEFT JOIN users u ON v.staff_id = u.id
    WHERE date(v.visit_date) = date(?) OR v.visit_date LIKE ?
    ORDER BY v.visit_date ASC, v.id ASC
  `;

  db.all(visitsSql, [targetDate, `${targetDate}%`], (errV, visits = []) => {
    if (errV) return res.status(500).json({ error: errV.message });

    const vIds = visits.map(v => v.visit_id);
    const queryIds = vIds.length > 0 ? vIds : [0];
    const placeholders = queryIds.map(() => '?').join(',');

    // 2. Procedures for visits
    db.all(`SELECT * FROM procedures WHERE visit_id IN (${placeholders})`, queryIds, (errP, procs = []) => {
      if (errP) return res.status(500).json({ error: errP.message });

      // 3. Medicines for visits
      db.all(`SELECT * FROM medicines WHERE visit_id IN (${placeholders})`, queryIds, (errM, meds = []) => {
        if (errM) return res.status(500).json({ error: errM.message });

        // 4. Standalone Packages booked on this date
        const packSql = `
          SELECT pp.*, p.first_name, p.last_name, p.skinssence_id, p.mobile, u.name as staff_name
          FROM patient_packages pp
          JOIN patients p ON pp.patient_id = p.id
          LEFT JOIN users u ON pp.staff_id = u.id
          WHERE date(pp.created_at) = date(?) OR pp.created_at LIKE ?
          ORDER BY pp.created_at ASC, pp.id ASC
        `;
        db.all(packSql, [targetDate, `${targetDate}%`], (errPack, packages = []) => {
          if (errPack) return res.status(500).json({ error: errPack.message });

          // 5. Payments received on this date (actual payment date)
          const paySql = `
            SELECT pay.*, p.first_name, p.last_name, p.skinssence_id, p.mobile
            FROM payments pay
            LEFT JOIN patients p ON pay.patient_id = p.id
            WHERE date(pay.payment_date) = date(?) OR pay.payment_date LIKE ?
            ORDER BY pay.payment_date ASC, pay.id ASC
          `;
          db.all(paySql, [targetDate, `${targetDate}%`], (errPay, payments = []) => {
            if (errPay) return res.status(500).json({ error: errPay.message });

            // 6. Expenses on this date (actual expense date)
            const expSql = `
              SELECT e.*, u.name as staff_name
              FROM expenses e
              LEFT JOIN users u ON e.staff_id = u.id
              WHERE (COALESCE(NULLIF(e.expense_date, ''), date(e.created_at), substr(e.created_at, 1, 10)) = date(?)
                     OR e.expense_date LIKE ?
                     OR ((e.expense_date IS NULL OR e.expense_date = '') AND e.created_at LIKE ?))
              ORDER BY e.id ASC
            `;
            db.all(expSql, [targetDate, `${targetDate}%`, `${targetDate}%`], (errExp, expenses = []) => {
              if (errExp) return res.status(500).json({ error: errExp.message });

              // 7. Appointments on this date
              const apptSql = `
                SELECT a.*, p.skinssence_id
                FROM appointments a
                LEFT JOIN patients p ON (a.patient_id = p.id OR a.patient_id = p.skinssence_id OR a.mobile = p.mobile)
                WHERE a.appointment_date = ? OR a.appointment_date LIKE ?
                ORDER BY a.appointment_time ASC, a.id ASC
              `;
              db.all(apptSql, [targetDate, `${targetDate}%`], async (errAppt, appts = []) => {
                if (errAppt) return res.status(500).json({ error: errAppt.message });

                // Fetch session reports and status for this date
                const financialReports = await calculateSessionFinancialReports(targetDate);
                const sessionStatus = await getActiveSessionForDate(targetDate);

                // --- FINANCIAL SUMMARY & AGGREGATIONS ---
                const distinctPatients = new Set(visits.map(v => v.patient_id));
                const totalVisitsCount = distinctPatients.size;

                const consultationRevenue = visits.reduce((sum, v) => sum + (parseFloat(v.consultation_fee) || 0), 0);

                let procedureRevenue = 0;
                let packageRevenue = 0;
                let redeemedPkgTotal = 0;
                const standardProcedures = [];
                const packageSessionsRedeemed = [];
                const packagesSold = [];

                procs.forEach(p => {
                  const amt = parseFloat(p.amount) || 0;
                  const nameUpper = (p.name || '').toUpperCase();
                  if (nameUpper.includes('[PACKAGE SOLD]') || (p.notes && p.notes.includes('Prepaid Package'))) {
                    packageRevenue += amt;
                    packagesSold.push(p);
                  } else if (nameUpper.includes('[REDEEMED SESSION') || amt === 0) {
                    const v = visits.find(vr => vr.visit_id === p.visit_id);
                    let matchedPkg = null;
                    if (v && v.package_redeemed_id) {
                      matchedPkg = packages.find(pkg => pkg.id === v.package_redeemed_id);
                    }
                    if (!matchedPkg && v) {
                      const match = (p.name || '').match(/\[Redeemed Session \d+ of \d+\]\s*(.*)/i);
                      const pName = match ? match[1].trim().toLowerCase() : '';
                      matchedPkg = packages.find(pkg => pkg.patient_id === v.patient_id && (pName ? (pkg.package_name || '').toLowerCase().includes(pName) : true));
                    }
                    const sessionVal = (matchedPkg && matchedPkg.total_sessions > 0) ? ((parseFloat(matchedPkg.price_paid) || 0) / matchedPkg.total_sessions) : 0;
                    p.allocated_value = sessionVal;
                    redeemedPkgTotal += sessionVal;
                    packageSessionsRedeemed.push(p);
                  } else {
                    procedureRevenue += amt;
                    standardProcedures.push(p);
                  }
                });

                // Also include standalone packages if any that aren't already captured in visit procedures
                packages.forEach(pkg => {
                  const alreadyCounted = packagesSold.some(ps => ps.name && ps.name.includes(pkg.package_name) && Math.abs(ps.amount - pkg.price_paid) < 1);
                  if (!alreadyCounted) {
                    packageRevenue += (parseFloat(pkg.price_paid) || 0);
                    packagesSold.push({
                      id: `pkg-${pkg.id}`,
                      name: `[Package Sold] ${pkg.package_name}`,
                      amount: pkg.price_paid,
                      patient_id: pkg.patient_id,
                      notes: `${pkg.total_sessions} Sessions`
                    });
                  }
                });

                const medicineRevenue = meds.reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);
                const totalDiscounts = visits.reduce((sum, v) => sum + (parseFloat(v.discount_amount) || 0), 0);
                const grossSales = consultationRevenue + procedureRevenue + medicineRevenue + packageRevenue;
                const netSales = Math.max(0, grossSales - totalDiscounts);
                const totalSales = netSales;
                const adminTotalSale = consultationRevenue + procedureRevenue + medicineRevenue + redeemedPkgTotal;

                // Collections
                const collectionByMode = {};
                let totalCollection = 0;

                payments.forEach(pay => {
                  const amt = parseFloat(pay.amount_received) || 0;
                  const mode = (pay.mode || 'CASH').toUpperCase();
                  collectionByMode[mode] = (collectionByMode[mode] || 0) + amt;
                  totalCollection += amt;
                });

                // Expenses
                const expensesByCategory = {};
                let totalExpenses = 0;

                expenses.forEach(e => {
                  const amt = parseFloat(e.amount) || 0;
                  const cat = (e.category || 'OTHER').toUpperCase();
                  expensesByCategory[cat] = (expensesByCategory[cat] || 0) + amt;
                  totalExpenses += amt;
                });

                const netBalance = totalCollection - totalExpenses;

                // --- UNIFIED TIMELINE ENTRIES ---
                const s1ClosedAt = (sessionStatus?.s1 && sessionStatus.s1.closed_at) ? sessionStatus.s1.closed_at : null;
                function getItemSessionNum(itemDate, explicitSessionNum) {
                  if (explicitSessionNum === 1 || explicitSessionNum === 2) return explicitSessionNum;
                  if (!itemDate) return 1;
                  if (s1ClosedAt) return (itemDate <= s1ClosedAt) ? 1 : 2;
                  const timePart = itemDate.includes('T') ? itemDate.split('T')[1] : '';
                  const hour = parseInt(timePart.slice(0, 2), 10) || 12;
                  return hour < 10 ? 1 : 2;
                }

                const timeline = [];
                const todayVisitIdSet = new Set(visits.map(v => v.visit_id));

                // 1. Consultations (Paid and Complimentary)
                visits.forEach(v => {
                  const pName = `${v.first_name || ''} ${v.last_name || ''}`.trim() || 'Patient';
                  const pId = v.skinssence_id || `S-${v.patient_id}`;
                  const time = formatISTTime(v.visit_date);
                  const consFee = parseFloat(v.consultation_fee) || 0;

                  // Payments linked to this visit
                  const vPayments = payments.filter(pay => pay.visit_id === v.visit_id);
                  const totalPaidForVisit = vPayments.reduce((s, p) => s + (parseFloat(p.amount_received) || 0), 0);
                  let vPayInfo = '';
                  let vPayBadge = '';
                  if (vPayments.length === 1) {
                    const mode = (vPayments[0].mode || 'CASH').toUpperCase();
                    vPayInfo = `Paid ₹${parseFloat(vPayments[0].amount_received) || 0} via ${mode}`;
                    vPayBadge = mode;
                  } else if (vPayments.length > 1) {
                    const parts = vPayments.map(p => `${(p.mode || 'CASH').toUpperCase()}: ₹${parseFloat(p.amount_received) || 0}`);
                    vPayInfo = `Paid ₹${totalPaidForVisit} (${parts.join(', ')})`;
                    vPayBadge = 'SPLIT';
                  } else if ((parseFloat(v.net_payable) || 0) > 0) {
                    vPayInfo = `Unpaid (Due: ₹${v.net_payable})`;
                    vPayBadge = 'UNPAID';
                  }

                  if (consFee > 0) {
                    timeline.push({
                      id: `cons-${v.visit_id}`,
                      category: 'CONSULTATION',
                      category_label: 'Doctor Consultation',
                      title: `${pName} (${pId}) — Doctor Consultation`,
                      subtitle: `${vPayInfo ? vPayInfo + ' • ' : ''}Staff: ${v.staff_name || 'Clinic'}`,
                      amount: consFee,
                      is_debit: false,
                      badge: vPayBadge ? `CONSULTATION (${vPayBadge})` : 'CONSULTATION',
                      badge_color: '#3b82f6',
                      time: time,
                      patient_id: v.patient_id,
                      first_name: v.first_name,
                      last_name: v.last_name,
                      skinssence_id: v.skinssence_id,
                      mobile: v.mobile,
                      patient_name: pName,
                      visit_id: v.visit_id,
                      session_num: getItemSessionNum(v.visit_date)
                    });
                  } else {
                    // Check if complimentary / waived consultation
                    const pProcsStr = (v.planned_procedures || '').toUpperCase();
                    const hasProcs = procs.some(p => p.visit_id === v.visit_id);
                    const hasMeds = meds.some(m => m.visit_id === v.visit_id);
                    const isExplicitConsultation = pProcsStr.includes('CONSULTATION') || pProcsStr.includes('COMPLIMENTARY') || pProcsStr.includes('WAIVED');
                    const isPureNoChargeVisit = !hasProcs && !hasMeds && (parseFloat(v.net_payable) || 0) === 0;

                    if (isExplicitConsultation || isPureNoChargeVisit) {
                      timeline.push({
                        id: `cons-${v.visit_id}`,
                        category: 'CONSULTATION',
                        category_label: 'Complimentary Consultation',
                        title: `${pName} (${pId}) — Doctor Consultation`,
                        subtitle: `Doctor Consultation • Complimentary / Waived • Staff: ${v.staff_name || 'Clinic'}`,
                        amount: 0,
                        is_debit: false,
                        badge: 'COMPLIMENTARY',
                        badge_color: '#8b5cf6',
                        time: time,
                        patient_id: v.patient_id,
                        first_name: v.first_name,
                        last_name: v.last_name,
                        skinssence_id: v.skinssence_id,
                        mobile: v.mobile,
                        patient_name: pName,
                        visit_id: v.visit_id,
                        session_num: getItemSessionNum(v.visit_date)
                      });
                    }
                  }
                });

                // 2. Procedures & Packages
                procs.forEach(p => {
                  const v = visits.find(v => v.visit_id === p.visit_id);
                  const pName = v ? `${v.first_name || ''} ${v.last_name || ''}`.trim() : 'Patient';
                  const pId = v ? (v.skinssence_id || `S-${v.patient_id}`) : '';
                  const time = v ? formatISTTime(v.visit_date) : '';
                  const amt = parseFloat(p.amount) || 0;
                  const nameUpper = (p.name || '').toUpperCase();

                  const vPayments = v ? payments.filter(pay => pay.visit_id === v.visit_id) : [];
                  let procPayStr = '';
                  let procPayMode = '';
                  if (vPayments.length === 1) {
                    procPayMode = (vPayments[0].mode || 'CASH').toUpperCase();
                    procPayStr = `Paid via ${procPayMode}`;
                  } else if (vPayments.length > 1) {
                    procPayMode = 'SPLIT';
                    procPayStr = `Paid via Split (${vPayments.map(pay => (pay.mode || 'CASH').toUpperCase()).join('/')})`;
                  }

                  if (nameUpper.includes('[PACKAGE SOLD]')) {
                    timeline.push({
                      id: `procpkg-${p.id}`,
                      category: 'PACKAGES',
                      category_label: 'Package Sale',
                      title: `${pName} (${pId}) — ${p.name.replace(/\[Package Sold\]/i, '').trim()}`,
                      subtitle: `Prepaid Package Booked • ₹${amt.toFixed(2)}${procPayStr ? ' • ' + procPayStr : ''}`,
                      amount: amt,
                      is_debit: false,
                      badge: procPayMode ? `PACKAGE BOOKED (${procPayMode})` : 'PACKAGE BOOKED',
                      badge_color: '#8b5cf6',
                      time: time,
                      patient_id: v ? v.patient_id : null,
                      first_name: v ? v.first_name : null,
                      last_name: v ? v.last_name : null,
                      skinssence_id: v ? v.skinssence_id : null,
                      mobile: v ? v.mobile : null,
                      patient_name: pName,
                      visit_id: p.visit_id,
                      session_num: getItemSessionNum(v ? v.visit_date : targetDate)
                    });
                  } else if (nameUpper.includes('[REDEEMED SESSION') || amt === 0) {
                    const sessVal = p.allocated_value || 0;
                    timeline.push({
                      id: `procred-${p.id}`,
                      category: 'PACKAGES',
                      category_label: 'Package Session Redemption',
                      title: `${pName} (${pId}) — ${p.name}`,
                      subtitle: `Prepaid Session Delivered • Value: ₹${sessVal.toLocaleString('en-IN', {minimumFractionDigits: 0})} • Cash Collected: ₹0`,
                      amount: sessVal,
                      is_debit: false,
                      badge: `SESSION REDEEMED (₹${sessVal.toFixed(0)})`,
                      badge_color: '#059669',
                      time: time,
                      patient_id: v ? v.patient_id : null,
                      first_name: v ? v.first_name : null,
                      last_name: v ? v.last_name : null,
                      skinssence_id: v ? v.skinssence_id : null,
                      mobile: v ? v.mobile : null,
                      patient_name: pName,
                      visit_id: p.visit_id,
                      session_num: getItemSessionNum(v ? v.visit_date : targetDate)
                    });
                  } else {
                    timeline.push({
                      id: `proc-${p.id}`,
                      category: 'PROCEDURES',
                      category_label: 'Procedure / Treatment',
                      title: `${pName} (${pId}) — ${p.name}`,
                      subtitle: `${p.area ? 'Area: ' + p.area + ' | ' : ''}Billed: ₹${amt.toFixed(2)}${procPayStr ? ' • ' + procPayStr : ''}${p.notes ? ' • ' + p.notes : ''}`,
                      amount: amt,
                      is_debit: false,
                      badge: procPayMode ? `PROCEDURE (${procPayMode})` : 'PROCEDURE',
                      badge_color: '#0284c7',
                      time: time,
                      patient_id: v ? v.patient_id : null,
                      first_name: v ? v.first_name : null,
                      last_name: v ? v.last_name : null,
                      skinssence_id: v ? v.skinssence_id : null,
                      mobile: v ? v.mobile : null,
                      patient_name: pName,
                      visit_id: p.visit_id,
                      session_num: getItemSessionNum(v ? v.visit_date : targetDate)
                    });
                  }
                });

                // 3. Medicines (Consolidated per patient visit — eliminates individual line duplication)
                const medsByVisit = new Map();
                meds.forEach(m => {
                  const vId = m.visit_id;
                  if (!medsByVisit.has(vId)) {
                    medsByVisit.set(vId, []);
                  }
                  medsByVisit.get(vId).push(m);
                });

                medsByVisit.forEach((vMeds, vId) => {
                  const v = visits.find(vr => vr.visit_id === vId);
                  const pName = v ? `${v.first_name || ''} ${v.last_name || ''}`.trim() : 'Patient';
                  const pId = v ? (v.skinssence_id || `S-${v.patient_id}`) : '';
                  const time = v ? formatISTTime(v.visit_date) : '';
                  const visitMedsTotal = vMeds.reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);

                  const vPayments = v ? payments.filter(pay => pay.visit_id === v.visit_id) : [];
                  let medPayStr = '';
                  let medPayMode = '';
                  if (vPayments.length === 1) {
                    medPayMode = (vPayments[0].mode || 'CASH').toUpperCase();
                    medPayStr = `Paid via ${medPayMode}`;
                  } else if (vPayments.length > 1) {
                    medPayMode = 'SPLIT';
                    medPayStr = `Paid via Split (${vPayments.map(p => (p.mode || 'CASH').toUpperCase()).join('/')})`;
                  }

                  const medNamesList = vMeds.map(m => parseMedicineDetails(m.details).name).filter(Boolean);
                  const summaryText = medNamesList.length > 0
                    ? (medNamesList.length > 3 ? `${medNamesList.slice(0, 3).join(', ')} + ${medNamesList.length - 3} more` : medNamesList.join(', '))
                    : 'Pharmacy medicines';

                  timeline.push({
                    id: `medvisit-${vId}`,
                    category: 'MEDICINES',
                    category_label: 'Pharmacy Collection',
                    title: `${pName} (${pId}) — Pharmacy (${vMeds.length} ${vMeds.length === 1 ? 'item' : 'items'})`,
                    subtitle: `${summaryText} • Total ₹${visitMedsTotal.toLocaleString('en-IN')}${medPayStr ? ' • ' + medPayStr : ''}`,
                    amount: visitMedsTotal,
                    is_debit: false,
                    badge: medPayMode ? `PHARMACY (${medPayMode})` : `PHARMACY (${vMeds.length} ITEMS)`,
                    badge_color: '#d97706',
                    time: time,
                    patient_id: v ? v.patient_id : null,
                    first_name: v ? v.first_name : null,
                    last_name: v ? v.last_name : null,
                    skinssence_id: v ? v.skinssence_id : null,
                    mobile: v ? v.mobile : null,
                    patient_name: pName,
                    visit_id: vId,
                    items_count: vMeds.length,
                    session_num: getItemSessionNum(v ? v.visit_date : targetDate)
                  });
                });

                // 4. Standalone Payments ONLY (payments that do NOT belong to any visit of today)
                // Visit payments are already unified with the visit service card to avoid duplicate entries!
                payments.forEach(pay => {
                  if (pay.visit_id && todayVisitIdSet.has(pay.visit_id)) {
                    return; // Already cleanly represented inside consultation, procedure, or medicine card
                  }

                  const pName = `${pay.first_name || ''} ${pay.last_name || ''}`.trim() || 'Patient';
                  const pId = pay.skinssence_id || (pay.patient_id ? `S-${pay.patient_id}` : '');
                  const time = formatISTTime(pay.payment_date);
                  const amt = parseFloat(pay.amount_received) || 0;
                  const mode = (pay.mode || 'CASH').toUpperCase();

                  timeline.push({
                    id: `pay-${pay.id}`,
                    category: 'PAYMENTS',
                    category_label: 'Direct Payment',
                    title: `₹${amt.toFixed(2)} Received via ${mode}`,
                    subtitle: `From: ${pName} (${pId}) ${pay.purpose ? '• Purpose: ' + pay.purpose : ''} (Direct / Prior Due Payment)`,
                    amount: amt,
                    is_debit: false,
                    badge: `PAID (${mode})`,
                    badge_color: '#16a34a',
                    time: time,
                    patient_id: pay.patient_id,
                    first_name: pay.first_name,
                    last_name: pay.last_name,
                    skinssence_id: pay.skinssence_id,
                    mobile: pay.mobile,
                    patient_name: pName,
                    visit_id: pay.visit_id,
                    payment_id: pay.id,
                    payment_mode: mode,
                    session_num: getItemSessionNum(pay.payment_date, pay.session_num)
                  });
                });

                // 5. Expenses
                expenses.forEach(e => {
                  const amt = parseFloat(e.amount) || 0;
                  const cat = e.category || 'EXPENSE';

                  timeline.push({
                    id: `exp-${e.id}`,
                    category: 'EXPENSES',
                    category_label: 'Expense / Debit',
                    title: `₹${amt.toFixed(2)} — ${e.vendor || cat}`,
                    subtitle: `Category: ${cat} ${e.notes ? '• ' + e.notes : ''} ${e.staff_name ? '• Logged by: ' + e.staff_name : ''}`,
                    amount: amt,
                    is_debit: true,
                    badge: `EXPENSE (${cat})`,
                    badge_color: '#dc2626',
                    time: '',
                    patient_id: null,
                    expense_id: e.id,
                    session_num: getItemSessionNum(e.expense_date || e.created_at)
                  });
                });

                // Sort timeline by session and time
                timeline.sort((a, b) => {
                  const sA = a.session_num || 1;
                  const sB = b.session_num || 1;
                  if (sA !== sB) return sA - sB;
                  return (a.time || '').localeCompare(b.time || '');
                });

                const staffReportRow = await db.getAsync(
                  'SELECT * FROM staff_daily_reports WHERE report_date = ? ORDER BY id DESC LIMIT 1',
                  [targetDate]
                );

                // Detect any billing/payment mismatches on visits for this date
                const payment_mismatches = [];
                visits.forEach(v => {
                  const vProcsSum = procs.filter(p => p.visit_id === v.visit_id).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
                  const vMedsSum = meds.filter(m => m.visit_id === v.visit_id).reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
                  const trueSubtotal = (parseFloat(v.consultation_fee) || 0) + vProcsSum + vMedsSum;
                  const trueNet = Math.max(0, trueSubtotal - (parseFloat(v.discount_amount) || 0));
                  const vPaid = payments.filter(pay => pay.visit_id === v.visit_id).reduce((s, p) => s + (parseFloat(p.amount_received) || 0), 0);
                  if (Math.abs(vPaid - trueNet) >= 1 || Math.abs(trueSubtotal - (parseFloat(v.subtotal) || 0)) >= 1) {
                    payment_mismatches.push({
                      visit_id: v.visit_id,
                      patient_name: `${v.first_name || ''} ${v.last_name || ''}`.trim() || 'Patient',
                      skinssence_id: v.skinssence_id,
                      billed_amount: trueNet,
                      paid_amount: vPaid,
                      difference: trueNet - vPaid
                    });
                  }
                });

                // Return combined daily response with session status, financial reports and staff submission
                res.json({
                  date: targetDate,
                  payment_mismatches,
                  active_session_num: sessionStatus.session_num,
                  can_transact: sessionStatus.can_transact,
                  active_session_name: sessionStatus.active_session_name,
                  session_1: sessionStatus.s1 || {
                    session_date: targetDate,
                    session_number: 1,
                    status: 'OPEN',
                    opened_at: null,
                    closed_at: null
                  },
                  session_2: sessionStatus.s2 || {
                    session_date: targetDate,
                    session_number: 2,
                    status: sessionStatus.s1 && sessionStatus.s1.status === 'CLOSED' ? 'OPEN' : 'NOT_STARTED',
                    opened_at: sessionStatus.s1 ? sessionStatus.s1.closed_at : null,
                    closed_at: null
                  },
                  financial_reports: financialReports,
                  staff_submission: {
                    submitted: !!staffReportRow,
                    report: staffReportRow || null,
                    staff_name: staffReportRow ? staffReportRow.staff_name : null,
                    submission_date: staffReportRow ? (staffReportRow.created_at || staffReportRow.report_date) : null
                  },
                  summary: {
                    procedure_collection: financialReports.full_day.procedure_collection,
                    medicine_collection: financialReports.full_day.medicine_collection,
                    grand_total: financialReports.full_day.grand_total,
                    total_visits: totalVisitsCount,
                    consultation_revenue: consultationRevenue,
                    procedure_revenue: procedureRevenue,
                    medicine_revenue: medicineRevenue,
                    package_revenue: packageRevenue,
                    gross_sales: grossSales,
                    total_discounts: totalDiscounts,
                    net_sales: netSales,
                    total_sales: totalSales,
                    admin_total_sale: adminTotalSale,
                    package_redemption_value: redeemedPkgTotal,
                    total_collection: totalCollection,
                    collection_by_mode: collectionByMode,
                    total_expenses: totalExpenses,
                    expenses_by_category: expensesByCategory,
                    net_balance: netBalance,
                    appointments_count: appts.length
                  },
                  visits,
                  procedures: procs,
                  medicines: meds,
                  packages: packagesSold,
                  payments,
                  expenses,
                  appointments: appts,
                  timeline
                });
              });
            });
          });
        });
      });
    });
  });
});


// 4. Dashboard: Today's Metrics (Patients & Collection Breakdown)
app.get('/api/dashboard/today', authenticateToken, (req, res) => {
  const today = req.query.date || getISTDate();
  
  // Get unique non-cancelled patients count for today
  db.get(
    `SELECT COUNT(DISTINCT patient_id) as patients FROM visits 
     WHERE (date(visit_date) = ? OR visit_date LIKE ?)
       AND (planned_procedures IS NULL OR (planned_procedures NOT LIKE '%CANCEL%' AND planned_procedures NOT LIKE '%VOID%'))`,
    [today, `${today}%`],
    (err, patRow) => {
      if (err) return res.status(500).json({ error: err.message });
      
      getDailyCollectionBreakdown(today, (errCol, colData) => {
        if (errCol) return res.status(500).json({ error: errCol.message });

        // Calculate Admin Total Sale (Delivered Service Value)
        db.all(
          `SELECT v.id as visit_id, v.patient_id, v.consultation_fee, v.package_redeemed_id
           FROM visits v
           WHERE (date(v.visit_date) = ? OR v.visit_date LIKE ?)
             AND (v.planned_procedures IS NULL OR (v.planned_procedures NOT LIKE '%CANCEL%' AND v.planned_procedures NOT LIKE '%VOID%'))`,
          [today, `${today}%`],
          (errV, vRows = []) => {
            if (errV) return res.status(500).json({ error: errV.message });

            const vIds = vRows.map(v => v.visit_id);
            const cFeeTotal = vRows.reduce((s, v) => s + (parseFloat(v.consultation_fee) || 0), 0);

            if (vIds.length === 0) {
              return res.json({
                patients: patRow?.patients || 0,
                total_sale: 0,
                total_service_value: 0,
                package_redemption_value: 0,
                collection: colData?.total_collection || 0,
                total_collection: colData?.total_collection || 0,
                procedure_collection: colData?.procedure_collection || 0,
                medicine_collection: colData?.medicine_collection || 0,
                modes: colData?.modes || [],
                clinic_qr_count: colData?.clinic_qr_count || 0,
                clinic_qr_amount: colData?.clinic_qr_amount || 0,
                clinic_qr_completed: !!colData?.clinic_qr_completed,
                pending_followups_count: 0,
                pending_followup_patients: []
              });
            }

            const vPlaceholders = vIds.map(() => '?').join(',');
            db.all(`SELECT * FROM procedures WHERE visit_id IN (${vPlaceholders})`, vIds, (errP, pRows = []) => {
              db.all(`SELECT * FROM medicines WHERE visit_id IN (${vPlaceholders})`, vIds, (errM, mRows = []) => {
                db.all(`SELECT id, patient_id, package_name, price_paid, total_sessions FROM patient_packages`, [], (errPkg, allPkgs = []) => {
                  const medTotal = (mRows || []).reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
                  let procTotal = 0;
                  let redeemedPkgTotal = 0;

                  (pRows || []).forEach(p => {
                    const isRedeemed = (p.name || '').includes('[Redeemed Session') || p.amount === 0;
                    const isSold = (p.name || '').includes('[Package Sold]');
                    const v = vRows.find(vr => vr.visit_id === p.visit_id);

                    if (isRedeemed) {
                      let matchedPkg = null;
                      if (v && v.package_redeemed_id) {
                        matchedPkg = allPkgs.find(pkg => pkg.id === v.package_redeemed_id);
                      }
                      if (!matchedPkg && v) {
                        const match = (p.name || '').match(/\[Redeemed Session \d+ of \d+\]\s*(.*)/i);
                        const pName = match ? match[1].trim().toLowerCase() : '';
                        matchedPkg = allPkgs.find(pkg => pkg.patient_id === v.patient_id && (pName ? (pkg.package_name || '').toLowerCase().includes(pName) : true));
                      }
                      if (matchedPkg && matchedPkg.total_sessions > 0) {
                        const sessVal = (parseFloat(matchedPkg.price_paid) || 0) / matchedPkg.total_sessions;
                        redeemedPkgTotal += sessVal;
                      }
                    } else if (!isSold) {
                      procTotal += (parseFloat(p.amount) || 0);
                    }
                  });

                  const adminTotalSale = cFeeTotal + procTotal + medTotal + redeemedPkgTotal;

                  getPendingFollowupsData(today, async (errF, fData) => {
                    let bdaysToday = 0;
                    let bdaysUpcoming = 0;
                    let summarySubmitted = false;
                    let reviewsPending = 0;

                    try {
                      const bdays = await getUpcomingBirthdaysList(3);
                      bdaysToday = bdays.filter(b => b.is_today).length;
                      bdaysUpcoming = bdays.filter(b => !b.is_today).length;
                    } catch (e) {}

                    try {
                      const sumRow = await db.getAsync('SELECT id FROM staff_daily_reports WHERE report_date = ? LIMIT 1', [today]);
                      summarySubmitted = !!sumRow;
                    } catch (e) {}

                    try {
                      const unreviewed = await db.getAsync(`
                        SELECT COUNT(*) as cnt FROM visits v
                        WHERE (date(v.visit_date) = ? OR v.visit_date LIKE ?)
                          AND (v.planned_procedures IS NULL OR (v.planned_procedures NOT LIKE '%CANCEL%' AND v.planned_procedures NOT LIKE '%VOID%'))
                          AND v.patient_id NOT IN (
                            SELECT patient_id FROM patient_review_requests WHERE date(requested_at) = ? OR visit_id = v.id
                          )
                      `, [today, `${today}%`, today]);
                      reviewsPending = unreviewed?.cnt || 0;
                    } catch (e) {}

                    res.json({
                      patients: patRow?.patients || 0,
                      total_sale: adminTotalSale,
                      total_service_value: adminTotalSale,
                      package_redemption_value: redeemedPkgTotal,
                      consultation_sale: cFeeTotal,
                      procedure_sale: procTotal,
                      medicine_sale: medTotal,
                      collection: colData?.total_collection || 0,
                      total_collection: colData?.total_collection || 0,
                      procedure_collection: colData?.procedure_collection || 0,
                      medicine_collection: colData?.medicine_collection || 0,
                      modes: colData?.modes || [],
                      clinic_qr_count: colData?.clinic_qr_count || 0,
                      clinic_qr_amount: colData?.clinic_qr_amount || 0,
                      clinic_qr_completed: !!colData?.clinic_qr_completed,
                      pending_followups_count: fData ? fData.pendingCount : 0,
                      pending_followup_patients: fData ? fData.pendingPatients : [],
                      birthdays_today_count: bdaysToday,
                      birthdays_upcoming_count: bdaysUpcoming,
                      reviews_pending_count: reviewsPending,
                      daily_summary_submitted: summarySubmitted
                    });
                  });
                });
              });
            });
          }
        );
      });
    }
  );
});

// Drill-Down: Consolidated Today's Visited Patients (1 row per patient, aggregating all same-day entries)
app.get('/api/dashboard/today-visits', authenticateToken, (req, res) => {
  const today = req.query.date || getISTDate();

  const sql = `
    SELECT v.id as visit_id, v.patient_id, v.visit_date, v.consultation_fee, v.planned_procedures,
           v.followup_status, v.followup_reason, v.bill_sent_at, v.bill_sent_by,
           p.first_name, p.last_name, p.skinssence_id, p.mobile, u.name as staff_name
    FROM visits v
    JOIN patients p ON v.patient_id = p.id
    LEFT JOIN users u ON v.staff_id = u.id
    WHERE date(v.visit_date) = ? OR v.visit_date LIKE ?
    ORDER BY v.id ASC
  `;

  db.all(sql, [today, `${today}%`], (err, visits) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!visits || visits.length === 0) return res.json([]);

    const placeholders = visits.map(() => '?').join(',');
    const vIdList = visits.map(v => v.visit_id);

    db.all(`SELECT * FROM procedures WHERE visit_id IN (${placeholders})`, vIdList, (errP, procs) => {
      if (errP) return res.status(500).json({ error: errP.message });

      db.all(`SELECT * FROM medicines WHERE visit_id IN (${placeholders})`, vIdList, (errM, meds) => {
        if (errM) return res.status(500).json({ error: errM.message });

        db.all(`SELECT * FROM payments WHERE visit_id IN (${placeholders})`, vIdList, (errPay, pays) => {
          if (errPay) return res.status(500).json({ error: errPay.message });

          const patientMap = new Map();

          visits.forEach(v => {
            if (!patientMap.has(v.patient_id)) {
              patientMap.set(v.patient_id, {
                visit_id: v.visit_id,
                patient_id: v.patient_id,
                skinssence_id: v.skinssence_id,
                first_name: v.first_name,
                last_name: v.last_name,
                mobile: v.mobile,
                visit_ids: [],
                visit_date: v.visit_date,
                planned_procedures: v.planned_procedures || '',
                staff_name: v.staff_name,
                followup_status: v.followup_status || null,
                followup_reason: v.followup_reason || null,
                bill_sent_at: v.bill_sent_at || null,
                bill_sent_by: v.bill_sent_by || null,
                consultation_fee: 0,
                discount_total: 0,
                net_payable: 0,
                procedures: [],
                medicines: [],
                payments: [],
                procedure_total: 0,
                medicine_total: 0,
                total_amount: 0,
                amount_paid: 0,
                payment_mismatch: false
              });
            }

            const pat = patientMap.get(v.patient_id);
            pat.visit_ids.push(v.visit_id);
            pat.discount_total += (parseFloat(v.discount_amount) || 0);
            if (v.bill_sent_at && !pat.bill_sent_at) {
              pat.bill_sent_at = v.bill_sent_at;
              pat.bill_sent_by = v.bill_sent_by;
            }
            if (v.followup_status) {
              pat.followup_status = v.followup_status;
              pat.followup_reason = v.followup_reason;
            }

            const cFee = parseFloat(v.consultation_fee) || 0;
            pat.consultation_fee += cFee;

            const vProcs = (procs || []).filter(p => p.visit_id === v.visit_id);
            vProcs.forEach(p => {
              pat.procedures.push(p);
              pat.procedure_total += (parseFloat(p.amount) || 0);
            });

            const vMeds = (meds || []).filter(m => m.visit_id === v.visit_id);
            vMeds.forEach(m => {
              pat.medicines.push(m);
              pat.medicine_total += (parseFloat(m.amount) || 0);
            });

            const vPays = (pays || []).filter(p => p.visit_id === v.visit_id);
            vPays.forEach(p => {
              pat.payments.push(p);
              pat.amount_paid += (parseFloat(p.amount_received) || 0);
            });

            if (v.planned_procedures && !pat.planned_procedures) {
              pat.planned_procedures = v.planned_procedures;
            }
          });

          db.all(
            `SELECT a.patient_id, a.mobile, MIN(a.appointment_date) as next_appointment_date, COUNT(*) as cnt
             FROM appointments a
             WHERE date(a.appointment_date) > date(?)
               AND (a.status IS NULL OR a.status NOT IN ('CANCELLED', 'NO_SHOW'))
             GROUP BY a.patient_id, a.mobile`,
            [today],
            (errA, apptRows = []) => {
              const consolidated = Array.from(patientMap.values()).map(pat => {
                pat.total_amount = pat.consultation_fee + pat.procedure_total + pat.medicine_total;
                pat.net_payable = Math.max(0, pat.total_amount - (pat.discount_total || 0));
                pat.payment_mismatch = Math.abs((pat.amount_paid || 0) - pat.net_payable) >= 1;
                const appt = (apptRows || []).find(a => 
                  (a.patient_id && (a.patient_id === pat.skinssence_id || a.patient_id === String(pat.patient_id))) ||
                  (a.mobile && pat.mobile && a.mobile === pat.mobile)
                );
                pat.future_appointments_count = appt ? appt.cnt : 0;
                pat.next_appointment_date = appt ? appt.next_appointment_date : null;
                if (pat.future_appointments_count > 0) {
                  pat.computed_followup_status = 'BOOKED';
                } else if (pat.followup_status === 'NOT_REQUIRED') {
                  pat.computed_followup_status = 'NOT_REQUIRED';
                } else {
                  pat.computed_followup_status = 'PENDING';
                }
                return pat;
              });

              res.json(consolidated);
            }
          );
        });
      });
    });
  });
});

// Mark Bill as Sent on WhatsApp / Shared
app.post('/api/visits/:id/mark-bill-sent', authenticateToken, async (req, res) => {
  const visitId = req.params.id;
  const staffName = req.user?.name || req.user?.username || 'Staff';
  const nowIso = new Date().toISOString();
  try {
    await db.runAsync(
      'UPDATE visits SET bill_sent_at = ?, bill_sent_by = ? WHERE id = ?',
      [nowIso, staffName, visitId]
    );
    await db.runAsync(
      'UPDATE invoices SET bill_sent_at = ?, bill_sent_by = ? WHERE visit_id = ?',
      [nowIso, staffName, visitId]
    );
    res.json({ success: true, message: 'Bill marked as sent', bill_sent_at: nowIso, bill_sent_by: staffName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dismiss Bill Requirement (e.g. Free checkup / ₹0 review / not required)
app.post('/api/visits/:id/dismiss-bill-sent', authenticateToken, async (req, res) => {
  const visitId = req.params.id;
  const staffName = req.user?.name || req.user?.username || 'Staff';
  const nowIso = new Date().toISOString();
  try {
    await db.runAsync(
      'UPDATE visits SET bill_sent_at = ?, bill_sent_by = ? WHERE id = ?',
      [nowIso, `DISMISSED by ${staffName}`, visitId]
    );
    await db.runAsync(
      'UPDATE invoices SET bill_sent_at = ?, bill_sent_by = ? WHERE visit_id = ?',
      [nowIso, `DISMISSED by ${staffName}`, visitId]
    );
    res.json({ success: true, message: 'Bill requirement dismissed', bill_sent_at: nowIso, bill_sent_by: `DISMISSED by ${staffName}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/events/upcoming', authenticateToken, (req, res) => {
  db.all(
    `SELECT p.skinssence_id, p.first_name, p.last_name, p.mobile, p.dob, c.event_date 
     FROM patients p
     LEFT JOIN skin_concerns c ON p.id = c.patient_id`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });

      const upcoming = [];
      const today = new Date();
      const in10Days = new Date(today);
      in10Days.setDate(today.getDate() + 10);

      rows.forEach(row => {
        // Check Birthdays
        if (row.dob) {
          const parts = row.dob.split('/');
          if (parts.length === 3) {
            // mm/dd/yyyy
            const bMonth = parseInt(parts[0], 10) - 1;
            const bDay = parseInt(parts[1], 10);
            
            let nextBday = new Date(today.getFullYear(), bMonth, bDay);
            if (nextBday < today) {
              nextBday.setFullYear(today.getFullYear() + 1);
            }
            
            if (nextBday >= today && nextBday <= in10Days) {
              const diffTime = Math.abs(nextBday - today);
              const daysAway = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
              upcoming.push({
                type: 'Birthday 🎂',
                patient_name: `${row.first_name} ${row.last_name}`,
                skinssence_id: row.skinssence_id,
                mobile: row.mobile,
                date: nextBday.toLocaleDateString(),
                days_away: daysAway
              });
            }
          }
        }

        // Check Special Events
        if (row.event_date) {
          const eParts = row.event_date.split('/');
          if (eParts.length === 3) {
            const eDate = new Date(eParts[2], eParts[0] - 1, eParts[1]);
            eDate.setHours(0, 0, 0, 0);
            if (eDate >= today && eDate <= in10Days) {
              const diffTime = Math.abs(eDate - today);
              const daysAway = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
              upcoming.push({
                type: 'Special Event 🎉',
                patient_name: `${row.first_name} ${row.last_name}`,
                skinssence_id: row.skinssence_id,
                mobile: row.mobile,
                date: eDate.toLocaleDateString(),
                days_away: daysAway
              });
            }
          }
        }
      });

      // Sort by closest days_away
      upcoming.sort((a, b) => a.days_away - b.days_away);
      res.json(upcoming);
    }
  );
});

// --- APPOINTMENTS ROUTES ---
app.post('/api/appointments', authenticateToken, (req, res) => {
  const { patient_id, patient_name, mobile, appointment_date, appointment_time, notes } = req.body;
  
  if (!patient_name || !mobile || !appointment_date) {
    return res.status(400).json({ error: 'Name, Mobile, and Date are mandatory' });
  }

  db.run(
    `INSERT INTO appointments (patient_id, patient_name, mobile, appointment_date, appointment_time, notes) 
     VALUES (?, ?, ?, ?, ?, ?)`,
    [patient_id || null, patient_name, mobile, appointment_date, appointment_time, notes],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Appointment booked successfully', appointment_id: this.lastID });
    }
  );
});

app.get('/api/appointments', authenticateToken, (req, res) => {
  const { date } = req.query; // YYYY-MM-DD
  let query = 'SELECT * FROM appointments';
  let params = [];
  
  if (date) {
    query += ' WHERE appointment_date = ?';
    params.push(date);
  }
  
  query += ' ORDER BY appointment_time ASC';

  db.all(query, params, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.get('/api/appointments/reminders', authenticateToken, (req, res) => {
  db.all(
    `SELECT a.*, 
            p.first_name, p.last_name, p.mobile as patient_mobile, p.skinssence_id,
            (SELECT COUNT(*) 
             FROM visits v 
             JOIN patients p2 ON v.patient_id = p2.id 
             WHERE (p2.skinssence_id = a.patient_id OR CAST(p2.id AS TEXT) = a.patient_id OR v.patient_id = a.patient_id) 
               AND date(v.visit_date) >= date(a.appointment_date)
            ) as has_visited
     FROM appointments a
     LEFT JOIN patients p ON a.patient_id = p.skinssence_id OR a.patient_id = CAST(p.id AS TEXT)
     WHERE (a.status IS NULL OR a.status NOT IN ('CANCELLED', 'COMPLETED', 'VISITED', 'RESCHEDULED', 'RESPONSE_TAKEN', 'CONFIRMED', 'DONE'))
     ORDER BY a.appointment_date ASC, a.appointment_time ASC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      const filtered = (rows || []).filter(r => {
        // 1. Do not show patients that already visited
        if ((r.has_visited || 0) > 0) return false;

        // 2. Do not show rescheduled or cancelled appointments
        const st = (r.status || '').toUpperCase();
        if (st.includes('RESCHEDULE') || st === 'CANCELLED' || st === 'COMPLETED' || st === 'VISITED') return false;

        // 3. Do not show if staff marked response taken
        if (['RESPONSE_TAKEN', 'CONFIRMED', 'DONE', 'CALLED'].includes(st)) return false;
        if ((r.notes || '').includes('[Call: Spoke - Confirmed') || (r.notes || '').includes('[Call: Response Taken]')) return false;

        return true;
      }).map(r => {
        const name = (r.patient_name || `${r.first_name || ''} ${r.last_name || ''}`).trim() || 'Valued Client';
        const mobile = r.mobile || r.patient_mobile || '';
        return {
          ...r,
          patient_name: name,
          mobile: mobile
        };
      });
      res.json(filtered);
    }
  );
});

app.put('/api/appointments/:id/status', authenticateToken, (req, res) => {
  const { status, notes, call_outcome } = req.body;
  const { id } = req.params;

  let noteUpdate = null;
  if (call_outcome) {
    noteUpdate = `[Call: ${call_outcome}]${notes ? ' ' + notes : ''}`;
  } else if (notes) {
    noteUpdate = notes;
  }

  if (noteUpdate) {
    db.run(
      `UPDATE appointments 
       SET status = ?, notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || ' | ' || ? END 
       WHERE id = ?`,
      [status || 'SCHEDULED', noteUpdate, noteUpdate, id],
      function(err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Status and notes updated successfully' });
      }
    );
  } else {
    db.run(
      `UPDATE appointments SET status = ? WHERE id = ?`,
      [status || 'SCHEDULED', id],
      function(err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ message: 'Status updated successfully' });
      }
    );
  }
});

// --- PENDING FOLLOW-UP REMINDER ROUTES ---
// 1. Fetch pending follow-up appointments for today's visited patients
app.get('/api/appointments/pending-followups', authenticateToken, (req, res) => {
  const dateStr = req.query.date || getISTDate();
  getPendingFollowupsData(dateStr, (err, data) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(data);
  });
});

// 2. Mark patient's today's visit as Follow-up Not Required
app.post('/api/appointments/followup-not-required', authenticateToken, (req, res) => {
  const { patient_id, visit_id, reason, notes } = req.body;
  if (!patient_id && !visit_id) {
    return res.status(400).json({ error: 'patient_id or visit_id is required' });
  }

  const today = getISTDate();
  const trimmedReason = (reason || 'Follow-up Not Required').trim();
  const fullReason = notes && notes.trim() ? `${trimmedReason}: ${notes.trim()}` : trimmedReason;

  db.run(
    `UPDATE visits 
     SET followup_status = 'NOT_REQUIRED', followup_reason = ? 
     WHERE (id = ? AND id IS NOT NULL) OR (patient_id = ? AND (date(visit_date) = ? OR visit_date LIKE ?))`,
    [fullReason, visit_id || null, patient_id || null, today, `${today}%`],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, message: 'Follow-up marked as not required' });
    }
  );
});

// --- STAFF DAILY OPERATIONS & REMINDERS HUB ---

// 1. Fetch complete staff daily tasks (Followups, Birthdays, Visiting Patients Review Status, Day Summary)
app.get('/api/staff/daily-tasks', authenticateToken, async (req, res) => {
  try {
    const dateStr = req.query.date || getISTDate();

    // 1. Followups
    const followupsData = await new Promise((resolve, reject) => {
      getPendingFollowupsData(dateStr, (err, data) => {
        if (err) return reject(err);
        resolve(data);
      });
    });

    // 2. Birthdays (next 3 days)
    const birthdays = await getUpcomingBirthdaysList(3);

    // 3. Visiting patients today with review status
    const visitingPatients = await db.allAsync(`
      SELECT v.id as visit_id, v.patient_id, v.visit_date, v.planned_procedures, v.net_payable,
             p.skinssence_id, p.first_name, p.last_name, p.mobile,
             (SELECT COUNT(*) FROM patient_review_requests prr WHERE prr.patient_id = p.id AND (date(prr.requested_at) = ? OR prr.visit_id = v.id)) as review_sent_count
      FROM visits v
      JOIN patients p ON v.patient_id = p.id
      WHERE (date(v.visit_date) = ? OR v.visit_date LIKE ?)
        AND (v.planned_procedures IS NULL OR (v.planned_procedures NOT LIKE '%CANCEL%' AND v.planned_procedures NOT LIKE '%VOID%'))
      ORDER BY v.id DESC
    `, [dateStr, dateStr, `${dateStr}%`]);

    // 4. End-of-day summary status
    const summaryRow = await db.getAsync(`
      SELECT * FROM staff_daily_reports WHERE report_date = ? ORDER BY id DESC LIMIT 1
    `, [dateStr]);

    res.json({
      date: dateStr,
      followups: followupsData.pendingPatients || [],
      totalVisited: followupsData.totalVisited || visitingPatients.length,
      birthdays: birthdays,
      birthdaysTodayCount: birthdays.filter(b => b.is_today).length,
      birthdaysUpcomingCount: birthdays.filter(b => !b.is_today).length,
      visitingPatients: visitingPatients.map(vp => ({
        ...vp,
        review_sent: (vp.review_sent_count || 0) > 0
      })),
      reviewsPendingCount: visitingPatients.filter(vp => (vp.review_sent_count || 0) === 0).length,
      reviewsSentCount: visitingPatients.filter(vp => (vp.review_sent_count || 0) > 0).length,
      dailySummarySubmitted: !!summaryRow,
      lastSummary: summaryRow || null
    });
  } catch (err) {
    console.error('Error fetching staff daily tasks:', err);
    res.status(500).json({ error: 'Failed to fetch staff daily tasks' });
  }
});

// 2. Track when a Google Review Request WhatsApp was sent to a patient
app.post('/api/staff/review-requested', authenticateToken, async (req, res) => {
  try {
    const { patient_id, visit_id } = req.body;
    if (!patient_id) return res.status(400).json({ error: 'patient_id is required' });
    const staff_id = req.user?.id || null;
    const staff_name = req.user?.username || req.user?.name || 'Staff';

    await db.runAsync(`
      INSERT INTO patient_review_requests (patient_id, visit_id, staff_id, staff_name)
      VALUES (?, ?, ?, ?)
    `, [patient_id, visit_id || null, staff_id, staff_name]);

    res.json({ success: true, message: 'Review request tracked' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Submit End-of-Day Summary Report by Staff
app.post('/api/staff/daily-summary', authenticateToken, async (req, res) => {
  try {
    const {
      report_date,
      followup_calls_count,
      followup_whatsapp_count,
      birthday_messages_count,
      reviews_collected_count,
      total_visiting_patients,
      summary_notes
    } = req.body;

    const rDate = report_date || getISTDate();
    const staff_id = req.user?.id || null;
    const staff_name = req.user?.username || req.user?.name || 'Staff';

    // Check for existing submission for this date and staff to prevent duplicates
    const existing = await db.getAsync(
      'SELECT id FROM staff_daily_reports WHERE report_date = ? AND (staff_id = ? OR staff_name = ?) ORDER BY id DESC LIMIT 1',
      [rDate, staff_id, staff_name]
    );

    let reportId;
    if (existing) {
      await db.runAsync(`
        UPDATE staff_daily_reports
        SET followup_calls_count = ?, followup_whatsapp_count = ?,
            birthday_messages_count = ?, reviews_collected_count = ?,
            total_visiting_patients = ?, summary_notes = ?, staff_name = ?, created_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `, [
        parseInt(followup_calls_count, 10) || 0,
        parseInt(followup_whatsapp_count, 10) || 0,
        parseInt(birthday_messages_count, 10) || 0,
        parseInt(reviews_collected_count, 10) || 0,
        parseInt(total_visiting_patients, 10) || 0,
        summary_notes || '',
        staff_name,
        existing.id
      ]);
      reportId = existing.id;
    } else {
      const result = await db.runAsync(`
        INSERT INTO staff_daily_reports (
          report_date, staff_id, staff_name,
          followup_calls_count, followup_whatsapp_count,
          birthday_messages_count, reviews_collected_count,
          total_visiting_patients, summary_notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        rDate,
        staff_id,
        staff_name,
        parseInt(followup_calls_count, 10) || 0,
        parseInt(followup_whatsapp_count, 10) || 0,
        parseInt(birthday_messages_count, 10) || 0,
        parseInt(reviews_collected_count, 10) || 0,
        parseInt(total_visiting_patients, 10) || 0,
        summary_notes || ''
      ]);
      reportId = result?.lastID;
    }

    const savedSummary = await db.getAsync('SELECT * FROM staff_daily_reports WHERE id = ?', [reportId]);

    res.json({
      success: true,
      id: reportId,
      summary: savedSummary,
      message: existing ? 'Daily summary report updated successfully' : 'Daily summary report submitted successfully'
    });
  } catch (err) {
    console.error('Error submitting staff daily summary:', err);
    res.status(500).json({ error: err.message });
  }
});

// 4. Retrieve Staff Daily Summaries (Doctor / Admin review & Staff history)
app.get('/api/staff/daily-summary', authenticateToken, async (req, res) => {
  try {
    const { date, limit = 30 } = req.query;
    let rows;
    if (date) {
      rows = await db.allAsync(`
        SELECT * FROM staff_daily_reports WHERE report_date = ? ORDER BY id DESC
      `, [date]);
    } else {
      rows = await db.allAsync(`
        SELECT * FROM staff_daily_reports ORDER BY id DESC LIMIT ?
      `, [parseInt(limit, 10) || 30]);
    }
    res.json({ reports: rows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- USER & HR MANAGEMENT (ADMIN ONLY) ---
app.get('/api/users/me', authenticateToken, (req, res) => {
  db.get('SELECT id, username, role, name, monthly_salary, permissions FROM users WHERE id = ?', [req.user.id], (err, user) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!user) return res.status(404).json({ error: 'User not found' });
    let perms = {};
    try {
      perms = user.permissions ? (typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions) : {};
    } catch (e) {}
    res.json({
      id: user.id,
      username: user.username,
      role: user.role,
      name: user.name,
      monthly_salary: user.monthly_salary,
      permissions: perms
    });
  });
});

app.get('/api/users', authenticateToken, (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  db.all('SELECT id, username, role, name, monthly_salary, permissions FROM users', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/users', authenticateToken, async (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  const { username, password, name, role = 'STAFF', monthly_salary = 0 } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  try {
    const hash = await bcrypt.hash(password, 10);
    db.run(
      'INSERT INTO users (username, password_hash, role, name, monthly_salary) VALUES (?, ?, ?, ?, ?)',
      [username, hash, role, name || null, monthly_salary || 0],
      function (err) {
        if (err) {
          if (err.message.includes('UNIQUE')) return res.status(400).json({ error: 'Username already exists' });
          return res.status(500).json({ error: err.message });
        }
        res.json({ message: 'User created successfully', id: this.lastID });
      }
    );
  } catch (error) {
    res.status(500).json({ error: 'Encryption error' });
  }
});

app.put('/api/users/:id/salary', authenticateToken, (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  const salary = parseFloat(req.body.monthly_salary);
  if (!Number.isFinite(salary) || salary < 0) {
    return res.status(400).json({ error: 'Monthly salary must be a valid non-negative number' });
  }
  db.run('UPDATE users SET monthly_salary = ? WHERE id = ?', [salary, req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ message: 'Salary updated' });
  });
});

app.put('/api/users/:id/password', authenticateToken, async (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  const { newPassword } = req.body;
  try {
    const hash = await bcrypt.hash(newPassword, 10);
    db.run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.params.id], function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Password updated successfully' });
    });
  } catch (error) {
    res.status(500).json({ error: 'Encryption error' });
  }
});

app.put('/api/users/:id/permissions', authenticateToken, (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
    const { permissions } = req.body;
    const permString = typeof permissions === 'string' ? permissions : JSON.stringify(permissions || {});
    
    db.run('UPDATE users SET permissions = ? WHERE id = ?', [permString, req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ message: 'Permissions updated successfully' });
  });
});

app.delete('/api/users/:id', authenticateToken, async (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  if (req.params.id == 1) return res.status(400).json({ error: 'Cannot delete the master admin account' });
  try {
    const existingUser = await db.getAsync('SELECT id, username, role, name, mobile FROM users WHERE id = ?', [req.params.id]);
    if (!existingUser) return res.status(404).json({ error: 'User not found' });

    await db.runAsync('DELETE FROM users WHERE id = ?', [req.params.id]);
    writeAudit(req.user, 'DELETE_USER', 'USERS', req.params.id, existingUser, null, req.body?.reason || 'User deleted by doctor');
    res.json({ message: 'User deleted' });
  } catch (err) {
    console.error('Delete user error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance', authenticateToken, async (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  const { date, attendanceData } = req.body; 
  // attendanceData = [{ user_id: 2, status: 'PRESENT' }, ...]

  if (!attendanceData || !Array.isArray(attendanceData) || attendanceData.length === 0) {
    return res.json({ message: 'No data to save' });
  }

  try {
    await db.withTransaction(async (tx) => {
      for (const record of attendanceData) {
        await tx.run(
          `INSERT INTO attendance (user_id, date, status) VALUES (?, ?, ?)
           ON CONFLICT(user_id, date) DO UPDATE SET status = excluded.status`,
          [record.user_id, date, record.status]
        );
      }
    });
    res.json({ message: 'Attendance saved' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark attendance: ' + err.message });
  }
});

app.get('/api/attendance/summary', authenticateToken, (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  const { month } = req.query; // 'YYYY-MM'

  db.all(
    `SELECT u.id, u.name, u.role, u.monthly_salary,
            COUNT(CASE WHEN a.status = 'PRESENT' THEN 1 END) as days_worked,
            COUNT(CASE WHEN a.status = 'ABSENT' THEN 1 END) as days_absent
     FROM users u
     LEFT JOIN attendance a ON u.id = a.user_id AND a.date LIKE ?
     WHERE u.role = 'STAFF'
     GROUP BY u.id`,
    [`${month}%`],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      
      const summary = rows.map(staff => {
        const salary = staff.monthly_salary || 0;
        const dailyRate = salary / 30; // standard 30 day basis
        const worked = staff.days_worked || 0;
        
        let earnedLeaves = 0;
        if (worked >= 26) earnedLeaves = 4;
        else if (worked >= 20) earnedLeaves = 3;
        else if (worked >= 13) earnedLeaves = 2;
        else if (worked >= 6) earnedLeaves = 1;

        const payableDays = worked + earnedLeaves;
        const calculatedSalary = payableDays * dailyRate;

        return {
          ...staff,
          earned_leaves: earnedLeaves,
          payable_days: payableDays,
          calculated_salary: Math.round(calculatedSalary)
        };
      });

      res.json(summary);
    }
  );
});

// --- GEOFENCING & SETTINGS ---
app.get('/api/settings', authenticateToken, (req, res) => {
  db.all('SELECT key, value FROM settings', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const settings = {};
    rows.forEach(r => settings[r.key] = r.value);
    res.json(settings);
  });
});

app.post('/api/settings', authenticateToken, (req, res) => {
  if (req.user.role !== 'DOCTOR') return res.status(403).json({ error: 'Access denied' });
  const { key, value } = req.body;
  
  db.run(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Setting updated' });
    }
  );
});

// Haversine distance helper (Returns meters)
function getDistanceFromLatLonInM(lat1, lon1, lat2, lon2) {
  var R = 6371e3; // Radius of the earth in m
  var dLat = (lat2-lat1) * (Math.PI/180);
  var dLon = (lon2-lon1) * (Math.PI/180); 
  var a = Math.sin(dLat/2) * Math.sin(dLat/2) +
          Math.cos(lat1 * (Math.PI/180)) * Math.cos(lat2 * (Math.PI/180)) * 
          Math.sin(dLon/2) * Math.sin(dLon/2); 
  var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a)); 
  return R * c; 
}

app.get('/api/staff/my-attendance', authenticateToken, (req, res) => {
  db.all('SELECT date, status FROM attendance WHERE user_id = ? ORDER BY date DESC LIMIT 30', [req.user.id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/staff/attendance/geotag', authenticateToken, (req, res) => {
  const { lat, lng } = req.body;
  if (!lat || !lng) return res.status(400).json({ error: 'Location missing' });

  // Time Window Check (Enforcing IST UTC+5:30)
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istTime = new Date(now.getTime() + istOffset);
  const day = istTime.getUTCDay(); // 0 is Sunday
  const hour = istTime.getUTCHours();
  const min = istTime.getUTCMinutes();
  
  let validTime = false;
  let isLate = false;
  let lateMinutes = 0;

  if (hour === 10) {
    validTime = true;
    if (min > 30) {
      isLate = true;
      lateMinutes = min - 30;
    }
  } else if (hour === 16 && day !== 0) {
    validTime = true;
    if (min > 30) {
      isLate = true;
      lateMinutes = min - 30;
    }
  }

  if (!validTime) {
    if (day === 0) return res.status(400).json({ error: 'Sunday attendance is only allowed between 10:00 AM and 11:00 AM.' });
    return res.status(400).json({ error: 'Attendance must be marked between 10:00-11:00 AM or 4:00-5:00 PM.' });
  }

  db.all(`SELECT key, value FROM settings WHERE key IN ('clinic_lat', 'clinic_lng')`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    
    let clinic_lat, clinic_lng;
    rows.forEach(r => {
      if (r.key === 'clinic_lat') clinic_lat = parseFloat(r.value);
      if (r.key === 'clinic_lng') clinic_lng = parseFloat(r.value);
    });

    if (!clinic_lat || !clinic_lng) {
      return res.status(400).json({ error: 'Clinic location not set by Admin yet.' });
    }

    const distance = getDistanceFromLatLonInM(lat, lng, clinic_lat, clinic_lng);
    const ALLOWED_RADIUS = 100; // REDUCED TO 100 METERS

    if (distance <= ALLOWED_RADIUS) {
      const todayStr = istTime.toISOString().split('T')[0];
      
      db.run(
        `INSERT INTO attendance (user_id, date, status) VALUES (?, ?, ?)
         ON CONFLICT(user_id, date) DO UPDATE SET status = excluded.status`,
        [req.user.id, todayStr, 'PRESENT'],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          let msg = 'Attendance marked successfully!';
          if (isLate) {
            msg = `Attendance marked successfully, but you are LATE by ${lateMinutes} minutes!`;
          }
          res.json({ message: msg, distance: Math.round(distance) });
        }
      );
    } else {
      res.status(400).json({ error: `You are too far from the clinic (${Math.round(distance)}m away). Allowed radius is ${ALLOWED_RADIUS}m.` });
    }
  });
});

// 5. Excel Backup Download
app.get('/api/admin/backup', backupExportLimiter, async (req, res) => {
  // Support either query param ?token=... or standard Authorization Bearer header
  let token = req.query.token;
  if (!token && req.headers.authorization) {
    const parts = req.headers.authorization.split(' ');
    if (parts.length === 2 && parts[0] === 'Bearer') {
      token = parts[1];
    }
  }

  if (!token) {
    return res.status(401).json({ error: 'No authentication token provided' });
  }

  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err || !user || (user.role !== 'DOCTOR' && user.role !== 'ADMIN')) {
      return res.status(403).json({ error: 'Access denied. Doctor / Admin privileges required.' });
    }

    try {
      const wb = xlsx.utils.book_new();

      const safeQuery = async (sheetName, sql, params = []) => {
        try {
          const rows = await db.allAsync(sql, params);
          xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet(rows || []), sheetName);
        } catch (queryErr) {
          console.error(`[BACKUP WARNING] Failed to query sheet "${sheetName}":`, queryErr.message);
          xlsx.utils.book_append_sheet(wb, xlsx.utils.json_to_sheet([]), sheetName);
        }
      };

      // 1. Core Clinic Data
      await safeQuery('Patients', 'SELECT * FROM patients ORDER BY id ASC');
      
      await safeQuery('Visits', `
        SELECT v.id, v.visit_date, p.skinssence_id, p.first_name, p.last_name, p.mobile, 
               v.consultation_fee, v.subtotal, v.discount_amount, v.net_payable, 
               v.planned_procedures, u.name as staff_name 
        FROM visits v 
        JOIN patients p ON v.patient_id = p.id 
        LEFT JOIN users u ON v.staff_id = u.id 
        ORDER BY v.id DESC
      `);

      await safeQuery('Sales_Details', `
        SELECT p.visit_id, p.name as procedure_name, p.amount as procedure_amount, 
               m.details as medicine_details, m.amount as medicine_amount, 
               pay.mode, pay.amount_received 
        FROM procedures p 
        LEFT JOIN medicines m ON p.visit_id = m.visit_id 
        LEFT JOIN payments pay ON p.visit_id = pay.visit_id 
        ORDER BY p.visit_id DESC
      `);

      await safeQuery('Inventory', 'SELECT * FROM inventory ORDER BY medicine_name ASC');
      await safeQuery('Expenses', 'SELECT * FROM expenses ORDER BY id DESC');
      await safeQuery('Invoices', 'SELECT * FROM invoices ORDER BY id DESC');
      await safeQuery('Payments', 'SELECT * FROM payments ORDER BY id DESC');
      await safeQuery('Packages', 'SELECT * FROM patient_packages ORDER BY id DESC');
      await safeQuery('Appointments', 'SELECT * FROM appointments ORDER BY id DESC');

      const todayStr = new Date().toISOString().split('T')[0];
      const filename = `Skinssence_Backup_${todayStr}.xlsx`;
      const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (e) {
      console.error('[BACKUP CRITICAL] Generation error:', e);
      return res.status(500).json({ error: 'Error generating Excel backup file' });
    }
  });
});

// --- FREQUENT PROCEDURES STATS ---
app.get('/api/reports/procedures', authenticateToken, authorizeRole('DOCTOR'), (req, res) => {
    const period = req.query.period || 'all'; // 'monthly', 'yearly', 'all'
    let sql = `SELECT name, COUNT(*) as frequency, SUM(amount) as revenue FROM procedures`;
    
    if (period === 'monthly') {
      sql = `
        SELECT name, COUNT(*) as frequency, SUM(amount) as revenue, strftime('%Y-%m', v.visit_date) as period
        FROM procedures p
        JOIN visits v ON p.visit_id = v.id
        GROUP BY name, period
        ORDER BY period DESC, frequency DESC
        LIMIT 50
      `;
    } else if (period === 'yearly') {
      sql = `
        SELECT name, COUNT(*) as frequency, SUM(amount) as revenue, strftime('%Y', v.visit_date) as period
        FROM procedures p
        JOIN visits v ON p.visit_id = v.id
        GROUP BY name, period
        ORDER BY period DESC, frequency DESC
        LIMIT 50
      `;
    } else {
      sql = `
        SELECT name, COUNT(*) as frequency, SUM(amount) as revenue 
        FROM procedures 
        GROUP BY name 
        ORDER BY frequency DESC 
        LIMIT 20
      `;
    }

    db.all(sql, [], (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    });
  });

// --- WALLET BALANCE ENDPOINTS ---
app.post('/api/patients/:id/wallet', authenticateToken, async (req, res) => {
  const patientId = req.params.id;
  const { amount, type, description, mode } = req.body; 
  const staffId = req.user?.id;

  const parsedAmount = parseFloat(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ error: 'Amount must be a valid positive number' });
  }

  const txType = (type || '').toUpperCase();
  if (txType !== 'CREDIT' && txType !== 'DEBIT') {
    return res.status(400).json({ error: 'Transaction type must be CREDIT or DEBIT' });
  }

  try {
    const pat = await db.getAsync('SELECT wallet_balance FROM patients WHERE id = ?', [patientId]);
    if (!pat) return res.status(404).json({ error: 'Patient not found' });

    const curBal = parseFloat(pat.wallet_balance) || 0;
    if (txType === 'DEBIT' && curBal < parsedAmount) {
      return res.status(400).json({ 
        error: `Insufficient wallet balance (₹${curBal.toFixed(2)}) for debit of ₹${parsedAmount.toFixed(2)}` 
      });
    }

    const balanceChange = txType === 'CREDIT' ? parsedAmount : -parsedAmount;
    const newBal = curBal + balanceChange;

    await db.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO wallet_transactions (patient_id, amount, type, description, mode, staff_id) VALUES (?, ?, ?, ?, ?, ?)`,
        [patientId, parsedAmount, txType, description || '', mode || 'CASH', staffId]
      );

      if (txType === 'DEBIT') {
        const updRes = await tx.run(
          `UPDATE patients SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ? AND COALESCE(wallet_balance, 0) >= ?`,
          [balanceChange, patientId, parsedAmount]
        );
        if (updRes.changes === 0) {
          throw new Error('Insufficient wallet balance to complete transaction');
        }
      } else {
        await tx.run(
          `UPDATE patients SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`,
          [balanceChange, patientId]
        );
      }
    });

    writeAudit(
      req.user,
      'WALLET_TRANSACTION',
      'patients',
      patientId,
      { wallet_balance: curBal },
      { wallet_balance: newBal, amount: parsedAmount, type: txType, mode: mode || 'CASH' },
      description || `Wallet ${txType.toLowerCase()}`
    );

    res.json({ message: 'Wallet updated successfully', balance: newBal });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/advance-bookings - Dedicated advance booking creation with wallet credit, appointment scheduling, and English receipt
app.post('/api/advance-bookings', authenticateToken, async (req, res) => {
  const {
    patient_id,
    booking_date,
    appointment_date,
    appointment_time = '11:00 AM',
    planned_procedures = 'Treatment / Procedure',
    advance_amount,
    payment_mode = 'CASH',
    estimated_total,
    notes = ''
  } = req.body;

  const staffId = req.user?.id;
  const staffName = req.user?.name || req.user?.username || 'Staff';

  const parsedAdvance = parseFloat(advance_amount);
  if (!Number.isFinite(parsedAdvance) || parsedAdvance <= 0) {
    return res.status(400).json({ error: 'Advance amount must be a positive number.' });
  }

  if (!patient_id) {
    return res.status(400).json({ error: 'Patient ID is required.' });
  }

  if (!appointment_date) {
    return res.status(400).json({ error: 'Appointment date is required.' });
  }

  const effectiveBookingDate = booking_date || new Date().toISOString().split('T')[0];
  const nowIso = new Date().toISOString();
  const txCreatedAt = `${effectiveBookingDate}T${nowIso.split('T')[1] || '12:00:00.000Z'}`;

  try {
    const pat = await db.getAsync('SELECT * FROM patients WHERE id = ?', [patient_id]);
    if (!pat) return res.status(404).json({ error: 'Patient not found.' });

    const pName = `${pat.first_name || ''} ${pat.last_name || ''}`.trim() || 'Patient';
    const sId = pat.skinssence_id || `ID:${pat.id}`;
    const cleanMobile = (pat.mobile || '').replace(/\D/g, '').slice(-10);

    let appointmentId = null;
    let newBal = 0;

    await db.withTransaction(async (tx) => {
      // 1. Create or update scheduled appointment
      const apptNotes = `Advance Booking: ${planned_procedures} (Advance Paid: ₹${parsedAdvance.toFixed(0)} via ${payment_mode})${notes ? ' • Note: ' + notes : ''}`;
      const insAppt = await tx.run(
        `INSERT INTO appointments (patient_id, patient_name, mobile, appointment_date, appointment_time, status, notes)
         VALUES (?, ?, ?, ?, ?, 'SCHEDULED', ?)`,
        [String(patient_id), pName, pat.mobile || '', appointment_date, appointment_time, apptNotes]
      );
      appointmentId = insAppt.lastID;

      // 2. Record advance credit in wallet_transactions (linked to today's ledger)
      const walDesc = `Advance Booking for ${appointment_date} (${planned_procedures}) [Appt #${appointmentId}]`;
      await tx.run(
        `INSERT INTO wallet_transactions (patient_id, amount, type, description, mode, staff_id, created_at)
         VALUES (?, ?, 'CREDIT', ?, ?, ?, ?)`,
        [patient_id, parsedAdvance, walDesc, payment_mode, staffId, txCreatedAt]
      );

      // 3. Update patient wallet_balance
      const curBal = parseFloat(pat.wallet_balance) || 0;
      newBal = curBal + parsedAdvance;
      await tx.run(
        `UPDATE patients SET wallet_balance = COALESCE(wallet_balance, 0) + ? WHERE id = ?`,
        [parsedAdvance, patient_id]
      );
    });

    writeAudit(
      req.user,
      'ADVANCE_BOOKING',
      'appointments',
      appointmentId,
      null,
      { patient_id, advance_amount: parsedAdvance, appointment_date, appointment_time, planned_procedures, payment_mode },
      notes || `Advance booking recorded by ${staffName}`
    );

    // Format English receipt text
    const receiptId = `ADV-${pat.skinssence_id || pat.id}-${appointmentId}`;
    const estTotalNum = parseFloat(estimated_total) || 0;
    const approxBalance = Math.max(0, estTotalNum - parsedAdvance);

    let estPricingBlock = '';
    if (estTotalNum > 0) {
      estPricingBlock = `• Estimated Service Total: ₹${estTotalNum.toFixed(0)}\n• Approx. Balance Due on Visit: *₹${approxBalance.toFixed(0)}*\n`;
    } else {
      estPricingBlock = `• Remaining Balance: To be settled on treatment day based on final services\n`;
    }

    const receiptText = `*Skinssence Aesthetic Clinic & Pharmacy*\n` +
      `---------------------------------\n` +
      `*⭐ PRIORITY BOOKING RECEIPT*\n` +
      `Guaranteed & Pre-Paid Appointment Slot\n` +
      `Receipt No: ${receiptId}\n` +
      `Booking Date: ${effectiveBookingDate}\n` +
      `---------------------------------\n` +
      `*Patient Details:*\n` +
      `Name: ${pName} (${sId})\n` +
      `Phone: +91 ${cleanMobile}\n` +
      `Consultant: Dr. Ashima Madan (RMC Reg. No. 31793)\n\n` +
      `📅 *⭐ Priority Appointment Scheduled:*\n` +
      `Date: ${appointment_date}\n` +
      `Time: ${appointment_time}\n` +
      `Planned Service: ${planned_procedures}\n\n` +
      `💰 *Payment Summary:*\n` +
      `• Advance Amount Paid Today: *₹${parsedAdvance.toFixed(0)}*\n` +
      `• Payment Mode: ${payment_mode}\n` +
      `• Status: ⭐ Priority Confirmed & Credited to Account\n` +
      `${estPricingBlock}` +
      `---------------------------------\n` +
      `*Terms & Conditions:*\n` +
      `• ⭐ Priority Service: As an advance pre-paid client, your reserved time slot is guaranteed with priority consultation & zero wait time upon arrival.\n` +
      `• This advance deposit of ₹${parsedAdvance.toFixed(0)} is securely credited to your clinic account.\n` +
      `• It will be automatically deducted from your final bill on your appointment day.\n` +
      `• Treatment choices may be customized or changed upon doctor consultation during your visit.\n\n` +
      `Thank you for booking with Skinssence!\n` +
      `📞 Clinic Contact: +91 95091 97578\n` +
      `📍 Skinssence Clinic, Kota`;

    res.json({
      success: true,
      message: 'Advance booking recorded successfully!',
      booking_id: receiptId,
      appointment_id: appointmentId,
      new_wallet_balance: newBal,
      receipt_text: receiptText,
      clean_mobile: cleanMobile
    });
  } catch (err) {
    console.error('Error recording advance booking:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/staff/my-attendance', authenticateToken, (req, res) => {
  db.all('SELECT date, status FROM attendance WHERE user_id = ? ORDER BY date DESC LIMIT 30', [req.user.id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/staff/attendance/geotag', authenticateToken, (req, res) => {
  const { lat, lng } = req.body;
  if (!lat || !lng) return res.status(400).json({ error: 'Location missing' });

  // Time Window Check (Enforcing IST UTC+5:30)
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istTime = new Date(now.getTime() + istOffset);
  const day = istTime.getUTCDay(); // 0 is Sunday
  const hour = istTime.getUTCHours();
  const min = istTime.getUTCMinutes();
  
  let validTime = false;
  let isLate = false;
  let lateMinutes = 0;

  if (hour === 10) {
    validTime = true;
    if (min > 30) {
      isLate = true;
      lateMinutes = min - 30;
    }
  } else if (hour === 16 && day !== 0) {
    validTime = true;
    if (min > 30) {
      isLate = true;
      lateMinutes = min - 30;
    }
  }

  if (!validTime) {
    if (day === 0) return res.status(400).json({ error: 'Sunday attendance is only allowed between 10:00 AM and 11:00 AM.' });
    return res.status(400).json({ error: 'Attendance must be marked between 10:00-11:00 AM or 4:00-5:00 PM.' });
  }

  db.all(`SELECT key, value FROM settings WHERE key IN ('clinic_lat', 'clinic_lng')`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    
    let clinic_lat, clinic_lng;
    rows.forEach(r => {
      if (r.key === 'clinic_lat') clinic_lat = parseFloat(r.value);
      if (r.key === 'clinic_lng') clinic_lng = parseFloat(r.value);
    });

    if (!clinic_lat || !clinic_lng) {
      return res.status(400).json({ error: 'Clinic location not set by Admin yet.' });
    }

    const distance = getDistanceFromLatLonInM(lat, lng, clinic_lat, clinic_lng);
    const ALLOWED_RADIUS = 100; // REDUCED TO 100 METERS

    if (distance <= ALLOWED_RADIUS) {
      const todayStr = istTime.toISOString().split('T')[0];
      
      db.run(
        `INSERT INTO attendance (user_id, date, status) VALUES (?, ?, ?)
         ON CONFLICT(user_id, date) DO UPDATE SET status = excluded.status`,
        [req.user.id, todayStr, 'PRESENT'],
        function (err) {
          if (err) return res.status(500).json({ error: err.message });
          let msg = 'Attendance marked successfully!';
          if (isLate) {
            msg = `Attendance marked successfully, but you are LATE by ${lateMinutes} minutes!`;
          }
          res.json({ message: msg, distance: Math.round(distance) });
        }
      );
    } else {
      res.status(400).json({ error: `You are too far from the clinic (${Math.round(distance)}m away). Allowed radius is ${ALLOWED_RADIUS}m.` });
    }
  });
});



// --- PACKAGES ---
app.get('/api/patients/:id/packages', authenticateToken, (req, res) => {
  db.all('SELECT * FROM patient_packages WHERE patient_id = ? ORDER BY created_at DESC', [req.params.id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/patients/:id/packages', authenticateToken, (req, res) => {
  const patient_id = req.params.id;
  const staff_id = req.user?.id || 1;
  const { 
    package_name, 
    total_sessions, 
    price_paid, 
    original_price, 
    discount_percent, 
    discount_amount, 
    mode, 
    booking_date, 
    sessions_used,
    split_payments
  } = req.body;
  
  if (!package_name || typeof package_name !== 'string' || !package_name.trim()) {
    return res.status(400).json({ error: 'Package name is required' });
  }

  const total = parseInt(total_sessions, 10);
  if (!Number.isFinite(total) || total <= 0) {
    return res.status(400).json({ error: 'Total sessions must be at least 1' });
  }

  const price = parseFloat(price_paid);
  if (!Number.isFinite(price) || price < 0) {
    return res.status(400).json({ error: 'Price paid must be a valid non-negative number' });
  }

  const origPrice = parseFloat(original_price) || price;
  const discPercent = parseFloat(discount_percent) || 0;
  const discAmount = parseFloat(discount_amount) || Math.max(0, origPrice - price);

  const used = parseInt(sessions_used, 10) || 0;
  if (!Number.isFinite(used) || used < 0 || used > total) {
    return res.status(400).json({ error: 'Sessions used must be between 0 and total sessions' });
  }

  let createdAtVal = new Date().toISOString().replace('T', ' ').substring(0, 19);
  let visitIso = new Date().toISOString();
  if (booking_date && typeof booking_date === 'string' && booking_date.trim()) {
    const trimmed = booking_date.trim();
    if (trimmed.length === 10) {
      createdAtVal = `${trimmed} 12:00:00`;
      visitIso = `${trimmed}T12:00:00.000Z`;
    } else {
      createdAtVal = trimmed;
      try {
        visitIso = new Date(trimmed).toISOString();
      } catch (e) {}
    }
  }

  db.run(
    `INSERT INTO patient_packages (patient_id, package_name, total_sessions, sessions_used, price_paid, mode, staff_id, created_at, original_price, discount_percent, discount_amount) 
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [patient_id, package_name.trim(), total, used, price, mode || 'CASH', staff_id, createdAtVal, origPrice, discPercent, discAmount],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      const pkgId = this.lastID;

      // Automatically create a visit entry so this package transaction appears in Today's Patients, Diary, and Collections
      const plannedProcTitle = used > 0 ? 'PACKAGE SOLD & SESSION REDEEMED' : 'PACKAGE SOLD';
      const discType = discPercent > 0 ? 'PERCENT' : (discAmount > 0 ? 'FIXED' : 'NONE');
      const discVal = discPercent > 0 ? discPercent : discAmount;

      db.run(
        `INSERT INTO visits (
          patient_id, staff_id, visit_date, planned_procedures,
          consultation_fee, discount_type, discount_value, discount_amount,
          subtotal, net_payable, package_redeemed_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          patient_id, staff_id, visitIso, plannedProcTitle,
          0, discType, discVal, discAmount,
          origPrice, price, used > 0 ? pkgId : null
        ],
        function(errVis) {
          if (errVis) {
            console.error('Error auto-creating visit for package sale:', errVis.message);
            return res.json({ message: 'Package added successfully', id: pkgId });
          }
          const visitId = this.lastID;

          // Add procedure entry for the sold package
          const procNotes = discAmount > 0 
            ? `Package MRP: ₹${origPrice} (${discPercent > 0 ? discPercent + '% ' : ''}Discount: ₹${discAmount})`
            : 'Prepaid Package';

          db.run(
            `INSERT INTO procedures (visit_id, name, notes, amount) VALUES (?, ?, ?, ?)`,
            [visitId, `[Package Sold] ${package_name.trim()} (${total} Sessions)`, procNotes, price],
            (errP1) => {
              if (errP1) console.error('Error inserting package procedure:', errP1.message);

              // If a session was redeemed today, also add the redeemed session procedure at ₹0
              const finishVisit = () => {
                // If payment was made, record payment entry
                if (price > 0) {
                  if (Array.isArray(split_payments) && split_payments.length > 0) {
                    let pendingPay = split_payments.length;
                    split_payments.forEach(sp => {
                      const spAmt = parseFloat(sp.amount) || 0;
                      if (spAmt > 0) {
                        db.run(
                          `INSERT INTO payments (visit_id, patient_id, amount_received, mode, purpose, payment_date)
                           VALUES (?, ?, ?, ?, ?, ?)`,
                          [visitId, patient_id, spAmt, sp.mode || 'CASH', 'PROCEDURE', visitIso],
                          () => {
                            pendingPay--;
                            if (pendingPay <= 0) {
                              res.json({ message: 'Package added successfully', id: pkgId, visit_id: visitId });
                            }
                          }
                        );
                      } else {
                        pendingPay--;
                        if (pendingPay <= 0) {
                          res.json({ message: 'Package added successfully', id: pkgId, visit_id: visitId });
                        }
                      }
                    });
                  } else {
                    db.run(
                      `INSERT INTO payments (visit_id, patient_id, amount_received, mode, purpose, payment_date)
                       VALUES (?, ?, ?, ?, ?, ?)`,
                      [visitId, patient_id, price, mode || 'CASH', 'PROCEDURE', visitIso],
                      (errPay) => {
                        if (errPay) console.error('Error inserting package payment:', errPay.message);
                        res.json({ message: 'Package added successfully', id: pkgId, visit_id: visitId });
                      }
                    );
                  }
                } else {
                  res.json({ message: 'Package added successfully', id: pkgId, visit_id: visitId });
                }
              };

              if (used > 0) {
                db.run(
                  `INSERT INTO procedures (visit_id, name, notes, amount) VALUES (?, ?, ?, ?)`,
                  [visitId, `[Redeemed Session 1 of ${total}] ${package_name.trim()}`, `Prepaid Package Session 1 of ${total} Redeemed`, 0],
                  () => finishVisit()
                );
              } else {
                finishVisit();
              }
            }
          );
        }
      );
    }
  );
});

app.delete('/api/patients/:patient_id/packages/:package_id', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Admins or Doctors can delete packages.' });
  }
  const { patient_id, package_id } = req.params;
  try {
    const existingPkg = await db.getAsync(
      'SELECT * FROM patient_packages WHERE id = ? AND patient_id = ?',
      [package_id, patient_id]
    );
    if (!existingPkg) return res.status(404).json({ error: 'Package not found' });

    const result = await db.runAsync(
      'DELETE FROM patient_packages WHERE id = ? AND patient_id = ?',
      [package_id, patient_id]
    );
    writeAudit(req.user, 'DELETE_PACKAGE', 'PATIENT_PACKAGES', package_id, existingPkg, null, req.body?.reason || 'Package deleted by admin');
    res.json({ message: 'Package deleted successfully', changes: result.changes });
  } catch (err) {
    console.error('Delete package error:', err.message);
    res.status(500).json({ error: err.message });
  }
});


// --- FESTIVAL GREETINGS ---
app.get('/api/events/festival/:religion', authenticateToken, (req, res) => {
  const religion = req.params.religion;
  db.all('SELECT * FROM patients', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    
    const muslimKeywords = ['khan', 'syed', 'mohammed', 'mohd', 'abdul', 'shaikh', 'sheikh', 'ansari', 'qureshi', 'pathan', 'ali', 'hussain', 'hasan', 'begum', 'khatoon', 'bano', 'zoya', 'uzma', 'zainab', 'sana', 'tariq', 'imran', 'salman', 'shahrukh', 'aamir', 'nadeem', 'rizwan', 'irfan', 'fatima', 'ayesha', 'ahmed', 'sayyad', 'mirza', 'farooq', 'osman', 'umar', 'tahir', 'samina', 'yasmin', 'shabana', 'firdous', 'yusuf', 'ibrahim', 'mulla'];
    const christianKeywords = ['dsouza', 'fernandes', 'john', 'peter', 'paul', 'mary', 'thomas', 'george', 'joseph', 'mathew', 'philip', 'dsilva', 'gomes', 'lobo', 'pereira', 'pinto', 'rodrigues', 'costa', 'dcosta', 'baptista', 'anthony'];

    const festivalPatients = rows.filter(p => {
      const fullName = ((p.first_name || '') + ' ' + (p.last_name || '')).toLowerCase();
      
      const isMuslim = muslimKeywords.some(kw => fullName.includes(kw));
      const isChristian = christianKeywords.some(kw => fullName.includes(kw));

      if (religion === 'muslim') {
        return isMuslim;
      } else if (religion === 'hindu') {
        return !isMuslim && !isChristian;
      }
      return false;
    });
    
    res.json(festivalPatients);
  });
});

// --- BASIC SERVER START ---
// ============================================================
// INVOICE ROUTES
// ============================================================
app.post('/api/invoices', authenticateToken, idempotencyMiddleware, async (req, res) => {
  const { 
    patient_id, 
    visit_id, 
    items_json, 
    subtotal, 
    discount, 
    grand_total, 
    payment_mode, 
    amount_paid,
    discount_type,
    discount_value,
    discount_amount,
    net_payable
  } = req.body;
  const created_by = req.user.id;

  try {
    // Generate invoice number: SKN-YYYYMMDD-XXXX concurrency-safe
    const today = new Date();
    const dateStr = today.toISOString().split('T')[0].replace(/-/g, '');
    const dailySeq = await getNextSequenceVal(`invoice_${dateStr}`, 1);
    const seq = dailySeq.toString().padStart(4, '0');
    const invoice_number = `SKN-${dateStr}-${seq}`;

    const rawSub = parseFloat(subtotal);
    const finalSubtotal = Number.isFinite(rawSub) && rawSub >= 0 ? rawSub : 0;
    const rawDisc = parseFloat(discount_amount !== undefined && discount_amount !== null ? discount_amount : discount);
    const finalDiscAmt = Number.isFinite(rawDisc) && rawDisc >= 0 ? Math.min(finalSubtotal, rawDisc) : 0;
    const finalDiscType = (discount_type || (finalDiscAmt > 0 ? 'FIXED' : 'NONE')).toUpperCase();
    const rawDiscVal = parseFloat(discount_value);
    const finalDiscVal = Number.isFinite(rawDiscVal) && rawDiscVal >= 0 ? (finalDiscType === 'PERCENTAGE' ? Math.min(100, rawDiscVal) : rawDiscVal) : finalDiscAmt;
    const rawNet = parseFloat(net_payable !== undefined && net_payable !== null ? net_payable : grand_total);
    const finalNetPayable = Number.isFinite(rawNet) && rawNet >= 0 ? rawNet : Math.max(0, finalSubtotal - finalDiscAmt);
    const rawPaid = parseFloat(amount_paid);
    const finalAmountPaid = Number.isFinite(rawPaid) && rawPaid >= 0 ? rawPaid : finalNetPayable;

    const insRes = await db.runAsync(
      `INSERT INTO invoices (
        invoice_number, patient_id, visit_id, items_json, 
        subtotal, discount, grand_total, payment_mode, amount_paid, created_by,
        discount_type, discount_value, discount_amount, net_payable
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoice_number, patient_id, visit_id || null, JSON.stringify(items_json), 
        finalSubtotal, finalDiscAmt, finalNetPayable, payment_mode, finalAmountPaid, created_by,
        finalDiscType, finalDiscVal, finalDiscAmt, finalNetPayable
      ]
    );

    res.json({ id: insRes.lastID, invoice_number, subtotal: finalSubtotal, discount_amount: finalDiscAmt, net_payable: finalNetPayable });
  } catch (err) {
    console.error('Invoice creation failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Admin / Doctor: Edit / Adjust discount on an existing visit/bill
app.put('/api/visits/:id/discount', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Doctor or Admin can edit discounts.' });
  }

  const visitId = parseInt(req.params.id, 10);
  const { discount_type, discount_value, discount_amount, reason } = req.body;
  if (!visitId) return res.status(400).json({ error: 'Invalid visit ID' });

  try {
    const visit = await db.getAsync('SELECT * FROM visits WHERE id = ?', [visitId]);
    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    const procs = await db.allAsync('SELECT amount FROM procedures WHERE visit_id = ?', [visitId]);
    const meds = await db.allAsync('SELECT amount FROM medicines WHERE visit_id = ?', [visitId]);

    const procTotal = (procs || []).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
    const medTotal = (meds || []).reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
    const cFee = parseFloat(visit.consultation_fee) || 0;
    const subtotal = (visit.subtotal && parseFloat(visit.subtotal) > 0) ? parseFloat(visit.subtotal) : (procTotal + medTotal + cFee);

    const dType = (discount_type || 'NONE').toUpperCase();
    const dVal = parseFloat(discount_value) || 0;
    let dAmt = 0;
    if (dType === 'PERCENTAGE') {
      dAmt = Math.round((subtotal * Math.min(100, Math.max(0, dVal))) / 100);
    } else if (dType === 'FIXED') {
      dAmt = Math.min(subtotal, Math.max(0, parseFloat(discount_amount !== undefined ? discount_amount : dVal) || 0));
    }

    const netPayable = Math.max(0, subtotal - dAmt);

    await db.withTransaction(async (tx) => {
      // Update visits table
      await tx.run(
        `UPDATE visits SET subtotal = ?, discount_type = ?, discount_value = ?, discount_amount = ?, net_payable = ? WHERE id = ?`,
        [subtotal, dType, dVal, dAmt, netPayable, visitId]
      );

      // Update invoice if exists
      await tx.run(
        `UPDATE invoices SET subtotal = ?, discount = ?, discount_type = ?, discount_value = ?, discount_amount = ?, grand_total = ?, net_payable = ?, amount_paid = ? WHERE visit_id = ?`,
        [subtotal, dAmt, dType, dVal, dAmt, netPayable, netPayable, netPayable, visitId]
      );

      // Update existing payment amount without creating any duplicate records
      await tx.run(
        `UPDATE payments SET amount_received = ? WHERE visit_id = ?`,
        [netPayable, visitId]
      );
    });

    // Audit log
    const oldData = {
      discount_type: visit.discount_type,
      discount_value: visit.discount_value,
      discount_amount: visit.discount_amount,
      net_payable: visit.net_payable
    };
    const newData = {
      discount_type: dType,
      discount_value: dVal,
      discount_amount: dAmt,
      net_payable: netPayable
    };
    writeAudit(req.user, 'EDIT_DISCOUNT', 'VISIT', visitId, oldData, newData, reason || 'Discount modification');

    res.json({
      message: 'Discount updated successfully',
      subtotal,
      discount_type: dType,
      discount_value: dVal,
      discount_amount: dAmt,
      net_payable: netPayable
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/invoices/patient/:patient_id', authenticateToken, (req, res) => {
  db.all('SELECT * FROM invoices WHERE patient_id = ? ORDER BY created_at DESC', [req.params.patient_id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.get('/api/invoices/:id', authenticateToken, (req, res) => {
  db.get('SELECT * FROM invoices WHERE id = ?', [req.params.id], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.status(404).json({ error: 'Invoice not found' });
    res.json(row);
  });
});

// ============================================================
// CONSULTATION FEE RULES (Admin Configurable)
// ============================================================
app.get('/api/consultation-fee-rules', authenticateToken, (req, res) => {
  db.all('SELECT * FROM consultation_fee_rules WHERE active = 1 ORDER BY min_days ASC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

app.post('/api/consultation-fee-rules', authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Admin only' });
  }
  const { min_days, max_days, fee, label } = req.body;
  const parsedFee = parseFloat(fee);
  if (!Number.isFinite(parsedFee) || parsedFee < 0) {
    return res.status(400).json({ error: 'Fee must be a valid non-negative number' });
  }
  const minD = parseInt(min_days, 10);
  if (!Number.isFinite(minD) || minD < 0) {
    return res.status(400).json({ error: 'min_days must be a valid non-negative integer' });
  }
  const maxD = max_days !== undefined && max_days !== null && max_days !== '' ? parseInt(max_days, 10) : null;
  if (maxD !== null && (!Number.isFinite(maxD) || maxD < minD)) {
    return res.status(400).json({ error: 'max_days must be greater than or equal to min_days' });
  }

  db.run(
    'INSERT INTO consultation_fee_rules (min_days, max_days, fee, label) VALUES (?, ?, ?, ?)',
    [minD, maxD, parsedFee, label || ''],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ id: this.lastID });
    }
  );
});

app.put('/api/consultation-fee-rules/:id', authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Admin only' });
  }
  const { min_days, max_days, fee, label, active } = req.body;
  const parsedFee = parseFloat(fee);
  if (!Number.isFinite(parsedFee) || parsedFee < 0) {
    return res.status(400).json({ error: 'Fee must be a valid non-negative number' });
  }
  const minD = parseInt(min_days, 10);
  if (!Number.isFinite(minD) || minD < 0) {
    return res.status(400).json({ error: 'min_days must be a valid non-negative integer' });
  }
  const maxD = max_days !== undefined && max_days !== null && max_days !== '' ? parseInt(max_days, 10) : null;
  if (maxD !== null && (!Number.isFinite(maxD) || maxD < minD)) {
    return res.status(400).json({ error: 'max_days must be greater than or equal to min_days' });
  }

  db.run(
    'UPDATE consultation_fee_rules SET min_days=?, max_days=?, fee=?, label=?, active=? WHERE id=?',
    [minD, maxD, parsedFee, label || '', active !== undefined ? active : 1, req.params.id],
    (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Updated' });
    }
  );
});

app.delete('/api/consultation-fee-rules/:id', authenticateToken, async (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Admin only' });
  }
  const id = req.params.id;
  try {
    const existing = await db.getAsync('SELECT * FROM consultation_fee_rules WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Rule not found' });
    await db.runAsync('UPDATE consultation_fee_rules SET active = 0 WHERE id = ?', [id]);
    writeAudit(req.user, 'CONSULTATION_RULE_DEACTIVATE', 'consultation_fee_rules', id, existing, { active: 0 }, 'Deactivated consultation fee rule');
    res.json({ message: 'Deactivated' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// AUDIT LOG
// ============================================================
app.get('/api/audit-log', authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.all('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 200', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

// Helper: Write audit entry (called internally from routes)
function writeAudit(user, action, entity, entityId, oldVal, newVal, reason) {
  const userId = user?.id || null;
  const username = user?.username || (typeof user === 'string' ? user : (user?.name || 'SYSTEM'));
  db.run(
    'INSERT INTO audit_log (user_id, username, action, entity, entity_id, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      userId,
      username,
      action,
      entity,
      entityId ? String(entityId) : null,
      oldVal ? (typeof oldVal === 'object' ? JSON.stringify(oldVal) : String(oldVal)) : null,
      newVal ? (typeof newVal === 'object' ? JSON.stringify(newVal) : String(newVal)) : null,
      reason || null
    ],
    (err) => {
      if (err) console.error('[AUDIT WRITE ERROR]', err.message);
    }
  );
}

// Expose writeAudit for use in routes (attach to app)
app.locals.writeAudit = writeAudit;

// --- LEAD MANAGEMENT ROUTES (PHASE 1) ---
const { setupLeadRoutes } = require('./leadsRoutes');
setupLeadRoutes(app, db, authenticateToken, writeAudit, generateNextId);


// ============================================================
// ADMIN PHARMACY TRANSACTION CORRECTION / EDIT ENDPOINTS
// ============================================================

// 0. Get recent pharmacy bills for quick search and edit
app.get('/api/pharmacy/recent-bills', authenticateToken, async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    const limit = parseInt(req.query.limit, 10) || 40;

    let sql = `
      SELECT DISTINCT v.id as visit_id, v.patient_id, v.visit_date, v.created_at,
             v.consultation_fee, v.subtotal, v.discount_amount, v.net_payable,
             p.first_name, p.last_name, p.mobile, p.skinssence_id
      FROM visits v
      JOIN patients p ON v.patient_id = p.id
      JOIN medicines m ON m.visit_id = v.id
    `;
    const params = [];

    if (search) {
      sql += ` WHERE (p.first_name LIKE ? OR p.last_name LIKE ? OR p.mobile LIKE ? OR p.skinssence_id LIKE ? OR CAST(v.id AS TEXT) = ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, search);
    }

    sql += ` ORDER BY v.visit_date DESC, v.id DESC LIMIT ?`;
    params.push(limit);

    const rows = await db.allAsync(sql, params);

    if (rows && rows.length > 0) {
      const vIds = rows.map(r => r.visit_id);
      const placeholders = vIds.map(() => '?').join(',');
      const allMeds = await db.allAsync(`SELECT * FROM medicines WHERE visit_id IN (${placeholders}) ORDER BY id ASC`, vIds);
      const allPays = await db.allAsync(`SELECT * FROM payments WHERE visit_id IN (${placeholders}) ORDER BY id ASC`, vIds);

      rows.forEach(r => {
        r.medicines = (allMeds || []).filter(m => m.visit_id === r.visit_id);
        r.payments = (allPays || []).filter(p => p.visit_id === r.visit_id);
        r.patient_name = `${r.first_name || ''} ${r.last_name || ''}`.trim();
      });
    }

    res.json(rows || []);
  } catch (err) {
    console.error('Error fetching recent pharmacy bills:', err);
    res.status(500).json({ error: err.message });
  }
});

// 1. Get complete pharmacy sale details for inspection & modal
app.get('/api/admin/pharmacy/sales/:visit_id', authenticateToken, (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (!['ADMIN', 'DOCTOR', 'STAFF'].includes(role)) {
    return res.status(403).json({ error: 'Access denied. Admin, Doctor, or Staff role required.' });
  }

  const visitId = parseInt(req.params.visit_id, 10);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit ID' });

  db.get(
    `SELECT v.*, p.first_name, p.last_name, p.skinssence_id, p.mobile, u.username as staff_name
     FROM visits v
     LEFT JOIN patients p ON v.patient_id = p.id
     LEFT JOIN users u ON v.staff_id = u.id
     WHERE v.id = ?`,
    [visitId],
    (err, visit) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!visit) return res.status(404).json({ error: 'Sale / visit not found' });

      db.all(`SELECT * FROM medicines WHERE visit_id = ? ORDER BY id ASC`, [visitId], (errMeds, medicines) => {
        if (errMeds) return res.status(500).json({ error: errMeds.message });

        db.all(`SELECT * FROM payments WHERE visit_id = ? ORDER BY id ASC`, [visitId], (errPay, payments) => {
          if (errPay) return res.status(500).json({ error: errPay.message });

          db.all(`SELECT * FROM procedures WHERE visit_id = ? ORDER BY id ASC`, [visitId], (errProc, procedures) => {
            if (errProc) return res.status(500).json({ error: errProc.message });

            db.get(`SELECT * FROM invoices WHERE visit_id = ?`, [visitId], (errInv, invoice) => {
              if (errInv) return res.status(500).json({ error: errInv.message });

              // Annotate medicines with parsed details
              const parsedMedicines = (medicines || []).map(m => {
                const parsed = parseMedicineDetails(m.details);
                return {
                  ...m,
                  parsed_name: parsed.name,
                  parsed_qty: parsed.qty,
                  parsed_batch: parsed.batch
                };
              });

              res.json({
                visit,
                medicines: parsedMedicines,
                procedures: procedures || [],
                payments: payments || [],
                invoice: invoice || null
              });
            });
          });
        });
      });
    }
  );
});

// 1b. Correct / Edit consultation fee for a visit (e.g. set to ₹0 when procedure is performed)
app.put('/api/admin/pharmacy/sales/:visit_id/consultation-fee', authenticateToken, (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (!['ADMIN', 'DOCTOR', 'STAFF'].includes(role)) {
    return res.status(403).json({ error: 'Access denied. Admin, Doctor, or Staff role required.' });
  }

  const visitId = parseInt(req.params.visit_id, 10);
  if (!visitId) return res.status(400).json({ error: 'Invalid visit ID' });

  const rawFee = parseFloat(req.body.consultation_fee);
  if (!Number.isFinite(rawFee) || rawFee < 0) {
    return res.status(400).json({ error: 'Consultation fee must be a valid non-negative number' });
  }
  const newFee = rawFee;

  db.get(`SELECT * FROM visits WHERE id = ?`, [visitId], (errV, visit) => {
    if (errV) return res.status(500).json({ error: errV.message });
    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    db.all(`SELECT * FROM procedures WHERE visit_id = ?`, [visitId], (errP, procs) => {
      if (errP) return res.status(500).json({ error: errP.message });

      db.all(`SELECT * FROM medicines WHERE visit_id = ?`, [visitId], (errM, meds) => {
        if (errM) return res.status(500).json({ error: errM.message });

        const procTotal = (procs || []).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
        const medTotal = (meds || []).reduce((s, m) => s + (parseFloat(m.amount) || 0), 0);
        const newSubtotal = newFee + procTotal + medTotal;
        const discAmt = parseFloat(visit.discount_amount) || 0;
        const newNetPayable = Math.max(0, newSubtotal - discAmt);

        db.run(
          `UPDATE visits SET consultation_fee = ?, subtotal = ?, net_payable = ? WHERE id = ?`,
          [newFee, newSubtotal, newNetPayable, visitId],
          function(errUp) {
            if (errUp) return res.status(500).json({ error: errUp.message });

            // If an invoice exists, update its subtotal, grand_total, net_payable
            db.run(
              `UPDATE invoices SET subtotal = ?, grand_total = ?, net_payable = ?, amount_paid = CASE WHEN status = 'PAID' THEN ? ELSE amount_paid END WHERE visit_id = ?`,
              [newSubtotal, newNetPayable, newNetPayable, newNetPayable, visitId],
              () => {}
            );

            writeAudit(req.user, 'UPDATE_CONSULTATION_FEE', {
              visit_id: visitId,
              old_fee: visit.consultation_fee,
              new_fee: newFee,
              new_subtotal: newSubtotal,
              new_net_payable: newNetPayable,
              patient_id: visit.patient_id
            });

            res.json({
              message: `Consultation fee updated to ₹${newFee.toFixed(0)}`,
              consultation_fee: newFee,
              subtotal: newSubtotal,
              net_payable: newNetPayable
            });
          }
        );
      });
    });
  });
});

// 2. Change / Edit payment mode for a pharmacy sale
app.put('/api/admin/pharmacy/sales/:visit_id/payment-mode', authenticateToken, (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  if (!['ADMIN', 'DOCTOR', 'STAFF'].includes(role)) {
    return res.status(403).json({ error: 'Access denied. Admin, Doctor, or Staff role required.' });
  }

  const visitId = parseInt(req.params.visit_id, 10);
  const { payment_mode, reason } = req.body;
  if (!visitId) return res.status(400).json({ error: 'Invalid visit ID' });

  const rawMode = (payment_mode || '').trim();
  const upperMode = rawMode.toUpperCase();
  const validModes = ['CASH', 'UPI (STORE)', 'UPI (CLINIC)', 'UPI', 'CARD', 'WALLET', 'BANK TRANSFER'];
  if (!validModes.includes(upperMode)) {
    return res.status(400).json({ error: `Invalid payment mode. Supported modes: CASH, UPI (Store), UPI (Clinic), CARD, WALLET` });
  }
  const targetMode = upperMode === 'UPI (STORE)' ? 'UPI (Store)' : (upperMode === 'UPI (CLINIC)' ? 'UPI (Clinic)' : upperMode);

  db.get(`SELECT * FROM visits WHERE id = ?`, [visitId], (errV, visit) => {
    if (errV) return res.status(500).json({ error: errV.message });
    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    // Fetch existing payment(s) for this visit
    db.all(`SELECT * FROM payments WHERE visit_id = ?`, [visitId], (errP, existingPayments) => {
      if (errP) return res.status(500).json({ error: errP.message });

      if (existingPayments && existingPayments.length > 0) {
        // Update existing payment rows
        const oldModes = existingPayments.map(p => p.mode).join(', ');
        db.run(
          `UPDATE payments SET mode = ? WHERE visit_id = ?`,
          [targetMode, visitId],
          function(errUp) {
            if (errUp) return res.status(500).json({ error: errUp.message });

            // Also update invoice payment_mode if invoice exists
            db.run(`UPDATE invoices SET payment_mode = ? WHERE visit_id = ?`, [targetMode, visitId], () => {});

            // Record audit log
            writeAudit(
              req.user,
              'PHARMACY_PAYMENT_MODE_EDIT',
              'payments',
              visitId,
              { old_mode: oldModes, visit_id: visitId, patient_id: visit.patient_id },
              { new_mode: targetMode, visit_id: visitId },
              reason || 'Admin payment mode correction'
            );

            res.json({
              success: true,
              message: `Payment mode updated from ${oldModes} to ${targetMode}`,
              visit_id: visitId,
              payment_mode: targetMode
            });
          }
        );
      } else {
        // No payment row existed yet (e.g. sale was recorded with amount_received=0 or missed payment)
        db.get(`SELECT COALESCE(SUM(amount), 0) as med_total FROM medicines WHERE visit_id = ?`, [visitId], (errM, medRow) => {
          const totalAmount = medRow?.med_total || visit.consultation_fee || 0;
          const payDate = visit.visit_date || new Date().toISOString();

          db.run(
            `INSERT INTO payments (visit_id, patient_id, mode, amount_received, payment_date, purpose) VALUES (?, ?, ?, ?, ?, 'PHARMACY')`,
            [visitId, visit.patient_id, targetMode, totalAmount, payDate],
            function(errIns) {
              if (errIns) return res.status(500).json({ error: errIns.message });

              db.run(`UPDATE invoices SET payment_mode = ? WHERE visit_id = ?`, [targetMode, visitId], () => {});

              writeAudit(
                req.user,
                'PHARMACY_PAYMENT_MODE_EDIT',
                'payments',
                visitId,
                { old_mode: 'NONE', amount: 0 },
                { new_mode: targetMode, amount: totalAmount },
                reason || 'Created missing payment record with specified mode'
              );

              res.json({
                success: true,
                message: `Payment recorded as ${targetMode} for ₹${totalAmount}`,
                visit_id: visitId,
                payment_mode: targetMode,
                amount_received: totalAmount
              });
            }
          );
        });
      }
    });
  });
});

// 3b. Modify existing medicine line item in a pharmacy sale (quantity / amount)
app.put('/api/admin/pharmacy/sales/:visit_id/items/:medicine_id', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');

  const visitId = parseInt(req.params.visit_id, 10);
  const medicineId = parseInt(req.params.medicine_id, 10);
  const { new_qty, new_amount, new_name, restore_inventory = true, reason = 'Line item modified by user' } = req.body;

  if (!visitId || !medicineId) {
    return res.status(400).json({ error: 'Invalid visit ID or medicine ID' });
  }

  try {
    const existingVisit = await db.getAsync('SELECT * FROM visits WHERE id = ?', [visitId]);
    if (!existingVisit) return res.status(404).json({ error: 'Visit not found' });

    const isToday = isTodayIST(existingVisit.visit_date || existingVisit.created_at);
    if (!isPrivileged && !isToday) {
      return res.status(403).json({ error: "Staff can only edit today's pharmacy sales." });
    }

    const existingMed = await db.getAsync('SELECT * FROM medicines WHERE id = ? AND visit_id = ?', [medicineId, visitId]);
    if (!existingMed) return res.status(404).json({ error: 'Medicine item not found' });

    const oldParsed = parseMedicineDetails(existingMed.details);
    const oldQty = oldParsed.qty || 1;
    const targetQty = new_qty !== undefined ? parseInt(new_qty, 10) : oldQty;
    const targetAmount = new_amount !== undefined ? parseFloat(new_amount) : (parseFloat(existingMed.amount) || 0);
    const targetName = (new_name || oldParsed.name || 'Medicine').trim();
    const batchStr = oldParsed.batch ? ` [Batch: ${oldParsed.batch}]` : '';
    const updatedDetails = `${targetName}${batchStr} (Qty: ${targetQty})`;

    // Adjust inventory if needed
    if (restore_inventory && oldParsed.name) {
      const diffQty = oldQty - targetQty; // positive means we return stock, negative means we deduct more
      if (diffQty !== 0) {
        await db.runAsync('UPDATE inventory SET quantity = quantity + ? WHERE medicine_name = ?', [diffQty, oldParsed.name]);
      }
    }

    // Update medicine row
    await db.runAsync('UPDATE medicines SET details = ?, amount = ? WHERE id = ?', [updatedDetails, targetAmount, medicineId]);

    // Recalculate visit subtotal & payments
    const allMeds = await db.allAsync('SELECT amount FROM medicines WHERE visit_id = ?', [visitId]);
    const medsSum = (allMeds || []).reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);
    const cFee = parseFloat(existingVisit.consultation_fee) || 0;
    const newSubtotal = medsSum + cFee;
    const discountAmt = parseFloat(existingVisit.discount_amount) || 0;
    const newNetPayable = Math.max(0, newSubtotal - discountAmt);

    await db.runAsync('UPDATE visits SET subtotal = ?, net_payable = ? WHERE id = ?', [newSubtotal, newNetPayable, visitId]);
    await db.runAsync('UPDATE payments SET amount_received = ? WHERE visit_id = ?', [newNetPayable, visitId]);

    writeAudit(req.user, 'MODIFY_PHARMACY_ITEM', 'MEDICINES', medicineId, existingMed, { details: updatedDetails, amount: targetAmount }, reason);
    res.json({ message: 'Medicine line item updated successfully!', new_subtotal: newSubtotal, new_net_payable: newNetPayable });
  } catch (err) {
    console.error('Error modifying pharmacy item:', err);
    res.status(500).json({ error: err.message });
  }
});

// 3c. Add new medicine line item to an existing pharmacy sale
app.post('/api/admin/pharmacy/sales/:visit_id/items', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');
  const visitId = parseInt(req.params.visit_id, 10);
  const { medicine_name, qty = 1, amount = 0, batch = '', deduct_inventory = true, reason = 'Item added to sale' } = req.body;

  if (!visitId || !medicine_name) {
    return res.status(400).json({ error: 'Visit ID and medicine name are required' });
  }

  try {
    const existingVisit = await db.getAsync('SELECT * FROM visits WHERE id = ?', [visitId]);
    if (!existingVisit) return res.status(404).json({ error: 'Visit not found' });

    const isToday = isTodayIST(existingVisit.visit_date || existingVisit.created_at);
    if (!isPrivileged && !isToday) {
      return res.status(403).json({ error: "Staff can only edit today's pharmacy sales." });
    }

    const qtyNum = parseInt(qty, 10) || 1;
    const amtNum = parseFloat(amount) || 0;
    const batchStr = batch ? ` [Batch: ${batch.trim()}]` : '';
    const detailsString = `${medicine_name.trim()}${batchStr} (Qty: ${qtyNum})`;

    // Deduct stock from inventory
    if (deduct_inventory) {
      await db.runAsync('UPDATE inventory SET quantity = quantity - ? WHERE medicine_name = ?', [qtyNum, medicine_name.trim()]);
    }

    const result = await db.runAsync('INSERT INTO medicines (visit_id, details, amount) VALUES (?, ?, ?)', [visitId, detailsString, amtNum]);

    // Recalculate totals
    const allMeds = await db.allAsync('SELECT amount FROM medicines WHERE visit_id = ?', [visitId]);
    const medsSum = (allMeds || []).reduce((sum, m) => sum + (parseFloat(m.amount) || 0), 0);
    const cFee = parseFloat(existingVisit.consultation_fee) || 0;
    const newSubtotal = medsSum + cFee;
    const discountAmt = parseFloat(existingVisit.discount_amount) || 0;
    const newNetPayable = Math.max(0, newSubtotal - discountAmt);

    await db.runAsync('UPDATE visits SET subtotal = ?, net_payable = ? WHERE id = ?', [newSubtotal, newNetPayable, visitId]);
    await db.runAsync('UPDATE payments SET amount_received = ? WHERE visit_id = ?', [newNetPayable, visitId]);

    writeAudit(req.user, 'ADD_PHARMACY_ITEM', 'MEDICINES', result.lastID, null, { details: detailsString, amount: amtNum }, reason);
    res.json({ message: 'Medicine added to sale successfully!', new_subtotal: newSubtotal, new_net_payable: newNetPayable, item_id: result.lastID });
  } catch (err) {
    console.error('Error adding pharmacy item:', err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Remove duplicate or accidental medicine line item from a pharmacy sale
app.delete('/api/admin/pharmacy/sales/:visit_id/items/:medicine_id', authenticateToken, async (req, res) => {
  const role = req.user?.role ? req.user.role.toUpperCase() : '';
  const isPrivileged = (role === 'ADMIN' || role === 'DOCTOR');

  const visitId = parseInt(req.params.visit_id, 10);
  const medicineId = parseInt(req.params.medicine_id, 10);
  const restoreStock = req.body?.restore_stock !== false; // default true
  const reason = req.body?.reason || 'Duplicate/accidental medicine line item removed';

  if (!visitId || !medicineId) {
    return res.status(400).json({ error: 'Invalid visit ID or medicine ID' });
  }

  try {
    const existingVisit = await db.getAsync('SELECT * FROM visits WHERE id = ?', [visitId]);
    if (!existingVisit) return res.status(404).json({ error: 'Visit not found' });

    const isToday = isTodayIST(existingVisit.visit_date || existingVisit.created_at);
    if (!isPrivileged && !isToday) {
      return res.status(403).json({ error: "Permission denied: Staff can only edit today's pharmacy bills. Past bills require Admin/Doctor." });
    }
  } catch (errCheck) {
    return res.status(500).json({ error: errCheck.message });
  }

  // 1. Verify item exists for this visit
  db.get(`SELECT * FROM medicines WHERE id = ? AND visit_id = ?`, [medicineId, visitId], (errMed, medItem) => {
    if (errMed) return res.status(500).json({ error: errMed.message });
    if (!medItem) return res.status(404).json({ error: 'Medicine line item not found for this sale' });

    const parsed = parseMedicineDetails(medItem.details);
    const itemAmount = parseFloat(medItem.amount) || 0;

    // Helper to finish deletion after inventory update
    const executeItemDeletion = () => {
      // Delete from medicines table
      db.run(`DELETE FROM medicines WHERE id = ?`, [medicineId], function(errDel) {
        if (errDel) return res.status(500).json({ error: errDel.message });

        // Recalculate remaining total for this visit
        db.get(`SELECT COALESCE(SUM(amount), 0) as remaining_total, COUNT(*) as remaining_count FROM medicines WHERE visit_id = ?`, [visitId], (errTot, totRow) => {
          const newTotal = totRow ? parseFloat(totRow.remaining_total) : 0;
          const remainingCount = totRow ? parseInt(totRow.remaining_count, 10) : 0;

          // Adjust payment amount and visit totals
          db.run(`UPDATE payments SET amount_received = ? WHERE visit_id = ?`, [newTotal, visitId], () => {
            db.run(`UPDATE visits SET subtotal = ?, net_payable = ? WHERE id = ?`, [newTotal, newTotal, visitId], () => {
              if (remainingCount === 0) {
                db.get(`SELECT consultation_fee, planned_procedures FROM visits WHERE id = ?`, [visitId], (errV, vRow) => {
                  if (vRow && (parseFloat(vRow.consultation_fee) || 0) === 0 && vRow.planned_procedures === 'PHARMACY SALE') {
                    db.run(`DELETE FROM payments WHERE visit_id = ? AND (amount_received = 0 OR amount_received IS NULL)`, [visitId]);
                    db.run(`DELETE FROM visits WHERE id = ?`, [visitId]);
                  }
                });
              }
            });
            // Also adjust invoice if exists
            db.get(`SELECT * FROM invoices WHERE visit_id = ?`, [visitId], (errInv, invoice) => {
              if (invoice) {
                let updatedItems = [];
                try {
                  const items = JSON.parse(invoice.items_json || '[]');
                  let removed = false;
                  updatedItems = items.filter(it => {
                    if (!removed && (it.medicine_name === parsed.name || it.name === parsed.name)) {
                      removed = true;
                      return false;
                    }
                    return true;
                  });
                } catch (e) {
                  updatedItems = [];
                }
                db.run(
                  `UPDATE invoices SET grand_total = ?, subtotal = ?, items_json = ? WHERE id = ?`,
                  [newTotal, newTotal, JSON.stringify(updatedItems), invoice.id],
                  () => {}
                );
              }

              // Record audit log
              writeAudit(
                req.user,
                'PHARMACY_ITEM_REMOVE',
                'medicines',
                medicineId,
                { visit_id: visitId, details: medItem.details, amount: itemAmount },
                { restored_stock: restoreStock ? parsed.qty : 0, new_total: newTotal, remaining_count: remainingCount },
                reason
              );

              res.json({
                success: true,
                message: `Removed "${parsed.name}" successfully.${restoreStock ? ` Restored ${parsed.qty} unit(s) to stock.` : ''}`,
                deleted_medicine_id: medicineId,
                restored_quantity: restoreStock ? parsed.qty : 0,
                new_visit_total: newTotal,
                remaining_items_count: remainingCount
              });
            });
          });
        });
      });
    };

    // If restore_stock requested, increment inventory
    if (restoreStock && parsed && parsed.name && parsed.qty > 0) {
      db.get(
        `SELECT id, quantity FROM inventory WHERE LOWER(TRIM(medicine_name)) = LOWER(TRIM(?)) LIMIT 1`,
        [parsed.name],
        (errInvFind, invItem) => {
          if (invItem) {
            db.run(`UPDATE inventory SET quantity = quantity + ? WHERE id = ?`, [parsed.qty, invItem.id], (errUpd) => {
              if (errUpd) console.error('Failed to update inventory:', errUpd.message);
              executeItemDeletion();
            });
          } else {
            db.run(`UPDATE inventory SET quantity = quantity + ? WHERE LOWER(TRIM(medicine_name)) = LOWER(TRIM(?))`, [parsed.qty, parsed.name], () => {
              executeItemDeletion();
            });
          }
        }
      );
    } else {
      executeItemDeletion();
    }
  });
});

// Duplicate master procedure routes consolidated above

// --- GENERALIZED LEGACY RECONCILIATION ENDPOINTS ---
app.get('/api/admin/reconciliation/status', authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied' });
  }

  db.all("SELECT * FROM legacy_patients_master", [], (errL, legacyRows) => {
    if (errL) return res.status(500).json({ error: errL.message });

    db.all("SELECT id, skinssence_id, first_name, last_name, mobile, dob FROM patients", [], (errP, activeRows) => {
      if (errP) return res.status(500).json({ error: errP.message });

      const activeBySNum = new Map();
      activeRows.forEach(p => {
        if (p.skinssence_id) activeBySNum.set(p.skinssence_id.trim().toUpperCase(), p);
      });

      let reconciled = 0;
      let unmigrated = 0;
      const unmigratedList = [];

      (legacyRows || []).forEach(l => {
        const sNum = l.legacy_s_number ? l.legacy_s_number.trim().toUpperCase() : '';
        if (activeBySNum.has(sNum)) {
          reconciled++;
        } else {
          unmigrated++;
          unmigratedList.push(l);
        }
      });

      res.json({
        total_legacy_records: (legacyRows || []).length,
        total_active_patients: (activeRows || []).length,
        reconciled_count: reconciled,
        unmigrated_count: unmigrated,
        unmigrated_records: unmigratedList.slice(0, 50)
      });
    });
  });
});

// --- AUTOMATED DATABASE BACKUP SYSTEM & RECOVERY API ---
const { performBackup, BACKUP_DIR } = require('./scripts/backup');

app.post('/api/admin/system/backup', backupExportLimiter, authenticateToken, async (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Admins can trigger database backups.' });
  }

  try {
    const result = await performBackup({ triggeredBy: req.user.username });
    writeAudit(req.user, 'DATABASE_BACKUP', 'SYSTEM', result.filename, null, { totalRows: result.totalRows, sizeMb: result.fileSizeMb }, 'Manual admin backup trigger');
    res.json(result);
  } catch (err) {
    console.error('Backup trigger failed:', err);
    res.status(500).json({ error: 'Database backup failed: ' + err.message });
  }
});

app.post('/api/admin/google-sync-test', authenticateToken, async (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied' });
  }
  try {
    const testPatient = req.body.patient || {
      first_name: 'Test',
      last_name: 'Patient',
      skinssence_id: 'S000',
      mobile: '9876543210',
      city: 'Kota'
    };
    const result = await googleContactsService.syncPatientContact(testPatient);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

let googleSyncJobState = {
  running: false,
  totalPatients: 0,
  synced: 0,
  skipped: 0,
  failed: 0,
  completedAt: null,
  error: null
};

app.get('/api/admin/google-sync-status', authenticateToken, (req, res) => {
  const role = (req.user?.role || '').toUpperCase();
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied' });
  }
  res.json(googleSyncJobState);
});

// Backfill all patients missing from Google Contacts (Admin/Doctor) - runs asynchronously to avoid HTTP timeout
app.post('/api/admin/google-sync-all', authenticateToken, async (req, res) => {
  const role = (req.user?.role || '').toUpperCase();
  if (role !== 'ADMIN' && role !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied' });
  }
  if (googleSyncJobState.running) {
    return res.json({
      success: true,
      alreadyRunning: true,
      ...googleSyncJobState
    });
  }
  try {
    const patients = await db.allAsync(
      "SELECT id, skinssence_id, first_name, last_name, mobile, dob, gender, email, city FROM patients WHERE mobile IS NOT NULL AND TRIM(mobile) != '' ORDER BY id DESC"
    );
    const total = (patients || []).length;
    googleSyncJobState = {
      running: true,
      totalPatients: total,
      synced: 0,
      skipped: 0,
      failed: 0,
      completedAt: null,
      error: null
    };

    res.json({
      success: true,
      started: true,
      totalPatients: total
    });

    googleContactsService.syncAllMissingPatients(patients || [], (prog) => {
      googleSyncJobState = {
        ...googleSyncJobState,
        synced: prog.synced,
        skipped: prog.skipped,
        failed: prog.failed
      };
    }).then((result) => {
      googleSyncJobState = {
        running: false,
        totalPatients: result.totalPatients ?? total,
        synced: result.synced || 0,
        skipped: result.skipped || 0,
        failed: result.failed || 0,
        completedAt: new Date().toISOString(),
        error: result.success ? null : (result.error || result.reason || 'Sync failed')
      };
      console.log('[GoogleSync All Finished]', googleSyncJobState);
    }).catch((err) => {
      googleSyncJobState = {
        ...googleSyncJobState,
        running: false,
        completedAt: new Date().toISOString(),
        error: err.message
      };
      console.error('[GoogleSync All Error]', err);
    });
  } catch (err) {
    googleSyncJobState.running = false;
    console.error('[GoogleSync All Error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/system/backups', backupExportLimiter, authenticateToken, (req, res) => {
  if (req.user.role.toUpperCase() !== 'ADMIN' && req.user.role.toUpperCase() !== 'DOCTOR') {
    return res.status(403).json({ error: 'Access denied: Only Admins can list database backups.' });
  }

  try {
    if (!fs.existsSync(BACKUP_DIR)) return res.json([]);
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('skinssence_backup_') && f.endsWith('.json.gz'))
      .map(f => {
        const full = path.join(BACKUP_DIR, f);
        const stats = fs.statSync(full);
        return {
          filename: f,
          sizeMb: (stats.size / (1024 * 1024)).toFixed(2),
          createdAt: stats.birthtime || stats.mtime
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json(files);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Automated 24-hour backup scheduler in background
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
setInterval(() => {
  console.log('[SCHEDULED BACKUP] Running daily automated database backup...');
  performBackup({ triggeredBy: 'SCHEDULED_CRON' })
    .then(res => console.log('[SCHEDULED BACKUP SUCCESS]', res.filename))
    .catch(err => console.error('[SCHEDULED BACKUP FAILED]', err.message));
}, TWENTY_FOUR_HOURS_MS);

// ==========================================
// TREATMENT PLANS & PRE-BRIDAL PROTOCOLS API
// ==========================================

// 1. Get all treatment plans for a patient
app.get('/api/treatment-plans/patient/:patient_id', authenticateToken, (req, res) => {
  const patientId = req.params.patient_id;
  const sqlPlans = `
    SELECT tp.*, u.name as created_by_name
    FROM treatment_plans tp
    LEFT JOIN users u ON tp.created_by = u.id
    WHERE tp.patient_id = ?
    ORDER BY tp.created_at DESC
  `;
  db.all(sqlPlans, [patientId], (err, plans) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!plans || plans.length === 0) return res.json([]);

    const planIds = plans.map(p => p.id);
    const placeholders = planIds.map(() => '?').join(',');
    const sqlMilestones = `
      SELECT * FROM treatment_plan_milestones
      WHERE plan_id IN (${placeholders})
      ORDER BY sequence_order ASC, target_date ASC, id ASC
    `;
    db.all(sqlMilestones, planIds, (errM, milestones) => {
      if (errM) return res.status(500).json({ error: errM.message });
      const msMap = {};
      (milestones || []).forEach(m => {
        try {
          m.procedures = JSON.parse(m.procedures_json || '[]');
        } catch (e) {
          m.procedures = [];
        }
        if (!msMap[m.plan_id]) msMap[m.plan_id] = [];
        msMap[m.plan_id].push(m);
      });

      const result = plans.map(p => ({
        ...p,
        milestones: msMap[p.id] || []
      }));
      res.json(result);
    });
  });
});

// 2. Get single treatment plan by ID
app.get('/api/treatment-plans/:id', authenticateToken, (req, res) => {
  const planId = req.params.id;
  const sqlPlan = `
    SELECT tp.*, p.first_name, p.last_name, p.skinssence_id, p.mobile, p.gender, p.dob, u.name as created_by_name
    FROM treatment_plans tp
    JOIN patients p ON tp.patient_id = p.id
    LEFT JOIN users u ON tp.created_by = u.id
    WHERE tp.id = ?
  `;
  db.get(sqlPlan, [planId], (err, plan) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!plan) return res.status(404).json({ error: 'Treatment plan not found' });

    db.all(`SELECT * FROM treatment_plan_milestones WHERE plan_id = ? ORDER BY sequence_order ASC, target_date ASC, id ASC`, [planId], (errM, milestones) => {
      if (errM) return res.status(500).json({ error: errM.message });
      const parsedMilestones = (milestones || []).map(m => {
        try {
          m.procedures = JSON.parse(m.procedures_json || '[]');
        } catch (e) {
          m.procedures = [];
        }
        return m;
      });
      res.json({ ...plan, milestones: parsedMilestones });
    });
  });
});

// 3. Create a new treatment plan with sequenced milestones
app.post('/api/treatment-plans', authenticateToken, async (req, res) => {
  const {
    patient_id,
    plan_type = 'PRE_BRIDAL',
    plan_title,
    event_name = 'Wedding',
    target_event_date,
    start_date,
    total_estimated_value = 0,
    agreed_package_price = 0,
    advance_amount = 0,
    payment_terms = '',
    doctor_notes = '',
    homecare_instructions = '',
    milestones = []
  } = req.body;

  if (!patient_id || !plan_title) {
    return res.status(400).json({ error: 'Patient ID and Plan Title are required.' });
  }

  const staffId = req.user ? req.user.id : null;
  const startVal = start_date || new Date().toISOString().split('T')[0];

  try {
    let createdPlanId = null;
    await db.withTransaction(async (tx) => {
      const planRes = await tx.run(
        `INSERT INTO treatment_plans (
          patient_id, plan_type, plan_title, event_name, target_event_date, start_date,
          status, total_estimated_value, agreed_package_price, advance_amount,
          payment_terms, doctor_notes, homecare_instructions, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?)`,
        [
          patient_id,
          plan_type,
          plan_title.trim(),
          event_name,
          target_event_date || null,
          startVal,
          parseFloat(total_estimated_value) || 0,
          parseFloat(agreed_package_price) || 0,
          parseFloat(advance_amount) || 0,
          payment_terms,
          doctor_notes,
          homecare_instructions,
          staffId
        ]
      );
      createdPlanId = planRes.lastID;

      if (Array.isArray(milestones) && milestones.length > 0) {
        for (let i = 0; i < milestones.length; i++) {
          const m = milestones[i];
          const seq = m.sequence_order !== undefined ? m.sequence_order : (i + 1);
          const procsJson = JSON.stringify(m.procedures || []);
          await tx.run(
            `INSERT INTO treatment_plan_milestones (
              plan_id, sequence_order, milestone_title, target_date,
              days_before_event, procedures_json, status, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              createdPlanId,
              seq,
              m.milestone_title || `Milestone ${seq}`,
              m.target_date || null,
              m.days_before_event !== undefined ? m.days_before_event : null,
              procsJson,
              m.status || 'PLANNED',
              m.notes || ''
            ]
          );
        }
      }
    });

    writeAudit(req.user, 'CREATE_TREATMENT_PLAN', 'treatment_plans', createdPlanId, null, {
      plan_title,
      patient_id,
      milestones_count: milestones.length
    });

    res.json({ message: 'Treatment plan created successfully', plan_id: createdPlanId });
  } catch (err) {
    console.error('Error creating treatment plan:', err);
    res.status(500).json({ error: err.message || 'Failed to create treatment plan.' });
  }
});

// 4. Update an existing treatment plan and milestones
app.put('/api/treatment-plans/:id', authenticateToken, async (req, res) => {
  const planId = req.params.id;
  const {
    plan_title,
    event_name,
    target_event_date,
    start_date,
    status,
    total_estimated_value,
    agreed_package_price,
    advance_amount,
    payment_terms,
    doctor_notes,
    homecare_instructions,
    milestones
  } = req.body;

  try {
    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE treatment_plans SET
          plan_title = COALESCE(?, plan_title),
          event_name = COALESCE(?, event_name),
          target_event_date = COALESCE(?, target_event_date),
          start_date = COALESCE(?, start_date),
          status = COALESCE(?, status),
          total_estimated_value = COALESCE(?, total_estimated_value),
          agreed_package_price = COALESCE(?, agreed_package_price),
          advance_amount = COALESCE(?, advance_amount),
          payment_terms = COALESCE(?, payment_terms),
          doctor_notes = COALESCE(?, doctor_notes),
          homecare_instructions = COALESCE(?, homecare_instructions),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
        [
          plan_title,
          event_name,
          target_event_date,
          start_date,
          status,
          total_estimated_value !== undefined ? parseFloat(total_estimated_value) : null,
          agreed_package_price !== undefined ? parseFloat(agreed_package_price) : null,
          advance_amount !== undefined ? parseFloat(advance_amount) : null,
          payment_terms,
          doctor_notes,
          homecare_instructions,
          planId
        ]
      );

      // If milestones provided, refresh them
      if (Array.isArray(milestones)) {
        await tx.run('DELETE FROM treatment_plan_milestones WHERE plan_id = ?', [planId]);
        for (let i = 0; i < milestones.length; i++) {
          const m = milestones[i];
          const seq = m.sequence_order !== undefined ? m.sequence_order : (i + 1);
          const procsJson = JSON.stringify(m.procedures || []);
          await tx.run(
            `INSERT INTO treatment_plan_milestones (
              plan_id, sequence_order, milestone_title, target_date,
              days_before_event, procedures_json, status, completed_visit_id, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              planId,
              seq,
              m.milestone_title || `Milestone ${seq}`,
              m.target_date || null,
              m.days_before_event !== undefined ? m.days_before_event : null,
              procsJson,
              m.status || 'PLANNED',
              m.completed_visit_id || null,
              m.notes || ''
            ]
          );
        }
      }
    });

    res.json({ message: 'Treatment plan updated successfully' });
  } catch (err) {
    console.error('Error updating treatment plan:', err);
    res.status(500).json({ error: err.message || 'Failed to update treatment plan.' });
  }
});

// 5. Update milestone status
app.put('/api/treatment-plans/milestones/:id/status', authenticateToken, (req, res) => {
  const milestoneId = req.params.id;
  const { status, completed_visit_id } = req.body;
  if (!status) return res.status(400).json({ error: 'Status is required' });

  db.run(
    'UPDATE treatment_plan_milestones SET status = ?, completed_visit_id = COALESCE(?, completed_visit_id) WHERE id = ?',
    [status, completed_visit_id || null, milestoneId],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ message: 'Milestone status updated successfully' });
    }
  );
});

// 6. Delete treatment plan
app.delete('/api/treatment-plans/:id', authenticateToken, async (req, res) => {
  const planId = req.params.id;
  try {
    await db.withTransaction(async (tx) => {
      await tx.run('DELETE FROM treatment_plan_milestones WHERE plan_id = ?', [planId]);
      await tx.run('DELETE FROM treatment_plans WHERE id = ?', [planId]);
    });
    res.json({ message: 'Treatment plan deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- BRIDAL HUB: CLOSE FOLLOW-UP, REMINDERS & STATISTICS ---
app.get('/api/bridal/hub', authenticateToken, async (req, res) => {
  try {
    const todayStr = getISTDate();
    const todayMs = new Date(`${todayStr}T00:00:00+05:30`).getTime();

    const plans = await db.allAsync(`
      SELECT tp.*, p.first_name, p.last_name, p.mobile, p.skinssence_id, p.wallet_balance
      FROM treatment_plans tp
      JOIN patients p ON tp.patient_id = p.id
      WHERE UPPER(COALESCE(tp.plan_type, 'PRE_BRIDAL')) = 'PRE_BRIDAL'
         OR LOWER(COALESCE(tp.event_name, '')) LIKE '%wed%'
         OR LOWER(COALESCE(tp.event_name, '')) LIKE '%brid%'
         OR LOWER(COALESCE(tp.plan_title, '')) LIKE '%brid%'
      ORDER BY CASE WHEN tp.target_event_date IS NULL OR tp.target_event_date = '' THEN 1 ELSE 0 END,
               tp.target_event_date ASC, tp.id DESC
    `);

    const planIds = (plans || []).map(p => p.id);
    let milestones = [];
    let followups = [];
    if (planIds.length > 0) {
      const ph = planIds.map(() => '?').join(',');
      milestones = await db.allAsync(
        `SELECT * FROM treatment_plan_milestones WHERE plan_id IN (${ph}) ORDER BY sequence_order ASC, id ASC`,
        planIds
      );
      followups = await db.allAsync(
        `SELECT * FROM bridal_followups WHERE plan_id IN (${ph}) ORDER BY id DESC`,
        planIds
      ).catch(() => []);
    }

    const cases = (plans || []).map(plan => {
      const pName = `${plan.first_name || ''} ${plan.last_name || ''}`.trim() || 'Bride';
      const pMilestones = (milestones || []).filter(m => m.plan_id === plan.id).map(m => {
        let procs = [];
        try { procs = JSON.parse(m.procedures_json || '[]'); } catch (e) {}
        let daysToMilestone = null;
        if (m.target_date) {
          const mMs = new Date(`${m.target_date.slice(0, 10)}T00:00:00+05:30`).getTime();
          if (!isNaN(mMs)) daysToMilestone = Math.round((mMs - todayMs) / 86400000);
        }
        const isDone = (m.status || '').toUpperCase() === 'COMPLETED';
        return {
          ...m,
          procedures: procs,
          days_until_due: daysToMilestone,
          is_overdue: !isDone && daysToMilestone !== null && daysToMilestone < 0,
          is_due_today: !isDone && daysToMilestone === 0
        };
      });

      const completedCount = pMilestones.filter(m => (m.status || '').toUpperCase() === 'COMPLETED').length;
      const totalCount = pMilestones.length;
      const nextMilestone = pMilestones.find(m => (m.status || '').toUpperCase() !== 'COMPLETED') || null;
      const overdueCount = pMilestones.filter(m => m.is_overdue).length;
      const dueTodayCount = pMilestones.filter(m => m.is_due_today).length;

      let daysToWedding = null;
      if (plan.target_event_date) {
        const wMs = new Date(`${plan.target_event_date.slice(0, 10)}T00:00:00+05:30`).getTime();
        if (!isNaN(wMs)) daysToWedding = Math.round((wMs - todayMs) / 86400000);
      }

      let urgency = 'ON_TRACK';
      if ((plan.status || '').toUpperCase() === 'COMPLETED' || (daysToWedding !== null && daysToWedding < 0)) {
        urgency = 'COMPLETED';
      } else if (overdueCount > 0 || dueTodayCount > 0 || (daysToWedding !== null && daysToWedding <= 7)) {
        urgency = 'URGENT';
      } else if (daysToWedding !== null && daysToWedding <= 30) {
        urgency = 'THIS_MONTH';
      }

      const pFollowups = (followups || []).filter(f => f.plan_id === plan.id);
      const lastFollowup = pFollowups.length > 0 ? pFollowups[0] : null;

      return {
        ...plan,
        patient_name: pName,
        days_to_wedding: daysToWedding,
        urgency,
        milestones: pMilestones,
        completed_milestones: completedCount,
        total_milestones: totalCount,
        completion_percent: totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0,
        next_milestone: nextMilestone,
        overdue_milestones: overdueCount,
        due_today_milestones: dueTodayCount,
        last_followup: lastFollowup,
        followups: pFollowups.slice(0, 5)
      };
    });

    const activeCases = cases.filter(c => c.urgency !== 'COMPLETED');

    // Also include patients who marked upcoming_event = 1 at registration (skin_concerns) and don't have a treatment_plan yet
    const existingPatientIds = new Set(cases.map(c => c.patient_id));
    const eventRows = await db.allAsync(`
      SELECT p.id as patient_id, p.first_name, p.last_name, p.mobile, p.skinssence_id, p.wallet_balance,
             s.event_date, s.concerns, s.other_concern
      FROM skin_concerns s
      JOIN patients p ON s.patient_id = p.id
      WHERE s.upcoming_event = 1
        AND s.event_date IS NOT NULL
        AND TRIM(s.event_date) != ''
        AND UPPER(TRIM(s.event_date)) != 'NO'
    `).catch(() => []);

    const parseFlexibleEventDate = (raw) => {
      if (!raw) return null;
      const s = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
      const parts = s.split('/');
      if (parts.length === 3) {
        const a = parseInt(parts[0], 10);
        const b = parseInt(parts[1], 10);
        const y = parseInt(parts[2], 10);
        if (y > 2000 && a >= 1 && b >= 1) {
          // Stored as MM/DD/YYYY (e.g. 02/02/2027, 11/20/2026) or DD/MM/YYYY if a > 12
          const month = a > 12 ? b : a;
          const day = a > 12 ? a : b;
          return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
      }
      return null;
    };

    for (const er of (eventRows || [])) {
      if (existingPatientIds.has(er.patient_id)) continue;
      const isoDate = parseFlexibleEventDate(er.event_date);
      let daysToWedding = null;
      if (isoDate) {
        const wMs = new Date(`${isoDate}T00:00:00+05:30`).getTime();
        if (!isNaN(wMs)) daysToWedding = Math.round((wMs - todayMs) / 86400000);
      }
      if (daysToWedding !== null && daysToWedding < -30) continue; // skip very old past registration events

      let urgency = 'ON_TRACK';
      if (daysToWedding !== null && daysToWedding < 0) urgency = 'COMPLETED';
      else if (daysToWedding !== null && daysToWedding <= 7) urgency = 'URGENT';
      else if (daysToWedding !== null && daysToWedding <= 30) urgency = 'THIS_MONTH';

      const pName = `${er.first_name || ''} ${er.last_name || ''}`.trim() || 'Patient';
      cases.push({
        id: `event_${er.patient_id}`,
        patient_id: er.patient_id,
        patient_name: pName,
        mobile: er.mobile,
        skinssence_id: er.skinssence_id,
        wallet_balance: er.wallet_balance,
        plan_type: 'PRE_BRIDAL',
        plan_title: 'Registered with Upcoming Event',
        event_name: 'Wedding / Event',
        target_event_date: isoDate || er.event_date,
        days_to_wedding: daysToWedding,
        urgency,
        milestones: [],
        completed_milestones: 0,
        total_milestones: 0,
        completion_percent: 0,
        next_milestone: null,
        overdue_milestones: 0,
        due_today_milestones: 0,
        last_followup: null,
        followups: [],
        is_event_only: true
      });
    }

    const allActive = cases.filter(c => c.urgency !== 'COMPLETED');
    const stats = {
      total_active: allActive.length,
      urgent_count: allActive.filter(c => c.urgency === 'URGENT').length,
      this_month_count: allActive.filter(c => c.urgency === 'THIS_MONTH').length,
      marrying_this_week: allActive.filter(c => c.days_to_wedding !== null && c.days_to_wedding >= 0 && c.days_to_wedding <= 7).length,
      overdue_milestones: allActive.reduce((s, c) => s + (c.overdue_milestones || 0) + (c.due_today_milestones || 0), 0),
      completed_count: cases.filter(c => c.urgency === 'COMPLETED').length,
      total_package_value: allActive.reduce((s, c) => s + (parseFloat(c.agreed_package_price) || parseFloat(c.total_estimated_value) || 0), 0),
      total_advance_collected: allActive.reduce((s, c) => s + (parseFloat(c.advance_amount) || 0), 0)
    };

    res.json({ today: todayStr, stats, cases });
  } catch (err) {
    console.error('Error in GET /api/bridal/hub:', err);
    res.status(500).json({ error: err.message });
  }
});

// Enroll or update an existing/older patient as a Bridal Case (even if wedding date wasn't set at registration)
app.post('/api/bridal/enroll', authenticateToken, async (req, res) => {
  const {
    patient_id,
    target_event_date,
    plan_title = 'Customised Pre-Bridal Glow Protocol',
    event_name = 'Wedding',
    agreed_package_price = 0,
    advance_amount = 0,
    doctor_notes = ''
  } = req.body;

  if (!patient_id || !target_event_date) {
    return res.status(400).json({ error: 'Patient and Wedding Date are required' });
  }

  try {
    const todayStr = getISTDate();
    const wDate = new Date(`${target_event_date.slice(0, 10)}T00:00:00+05:30`);
    const tDate = new Date(`${todayStr}T00:00:00+05:30`);
    const daysLeft = Math.max(1, Math.round((wDate.getTime() - tDate.getTime()) / 86400000));

    const addDaysStr = (offset) => {
      const d = new Date(wDate.getTime() - offset * 86400000);
      if (d.getTime() < tDate.getTime()) return todayStr;
      return d.toISOString().slice(0, 10);
    };

    const defaultMilestones = daysLeft >= 25 ? [
      { title: 'Step 1: Skin Prep & Consultation / Peel', target_date: todayStr, days_before_event: daysLeft },
      { title: 'Step 2: Mid-Protocol Medi-Facial / Laser', target_date: addDaysStr(14), days_before_event: 14 },
      { title: 'Step 3: Final Bridal Glass Glow (Zero Downtime)', target_date: addDaysStr(3), days_before_event: 3 }
    ] : [
      { title: 'Step 1: Express Bridal Prep & Hydration', target_date: todayStr, days_before_event: daysLeft },
      { title: 'Step 2: Final Bridal Glass Glow (Zero Downtime)', target_date: addDaysStr(2), days_before_event: 2 }
    ];

    let planId;
    await db.withTransaction(async (tx) => {
      const ins = await tx.run(`
        INSERT INTO treatment_plans (
          patient_id, plan_type, plan_title, event_name, target_event_date, start_date,
          status, total_estimated_value, agreed_package_price, advance_amount, doctor_notes, created_by
        ) VALUES (?, 'PRE_BRIDAL', ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)
      `, [
        patient_id, plan_title, event_name, target_event_date.slice(0, 10), todayStr,
        parseFloat(agreed_package_price) || 0, parseFloat(agreed_package_price) || 0,
        parseFloat(advance_amount) || 0, doctor_notes || 'Enrolled via Bridal Hub', req.user?.id || null
      ]);
      planId = ins.lastID;

      for (let i = 0; i < defaultMilestones.length; i++) {
        const m = defaultMilestones[i];
        await tx.run(`
          INSERT INTO treatment_plan_milestones (
            plan_id, sequence_order, milestone_title, target_date, days_before_event, procedures_json, status
          ) VALUES (?, ?, ?, ?, ?, '[]', 'PLANNED')
        `, [planId, i + 1, m.title, m.target_date, m.days_before_event]);
      }
    });

    res.json({ message: 'Bridal case enrolled successfully!', plan_id: planId });
  } catch (err) {
    console.error('Error enrolling bridal case:', err);
    res.status(500).json({ error: err.message });
  }
});

// Log bridal follow-up call/WhatsApp/note and optionally mark next milestone complete
app.post('/api/bridal/:planId/followup', authenticateToken, async (req, res) => {
  const planId = parseInt(req.params.planId, 10);
  const { patient_id, action_type = 'NOTE', note = '', milestone_id = null, mark_milestone_done = false } = req.body;
  if (!planId || !patient_id) {
    return res.status(400).json({ error: 'planId and patient_id are required' });
  }

  try {
    await db.withTransaction(async (tx) => {
      if (mark_milestone_done && milestone_id) {
        await tx.run(
          "UPDATE treatment_plan_milestones SET status = 'COMPLETED' WHERE id = ? AND plan_id = ?",
          [milestone_id, planId]
        );
      }
      await tx.run(`
        INSERT INTO bridal_followups (plan_id, patient_id, action_type, note, milestone_id, staff_id, staff_name, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `, [
        planId,
        patient_id,
        action_type,
        note || (mark_milestone_done ? 'Milestone marked completed' : 'Follow-up logged'),
        milestone_id || null,
        req.user?.id || null,
        req.user?.name || req.user?.username || 'Staff'
      ]);
    });
    res.json({ message: 'Bridal follow-up recorded!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Phase 3A: Centralized Express Error Handler (catches unhandled exceptions and next(err))
app.use((err, req, res, next) => {
  console.error(`[Unhandled Server Error] ${req.method} ${req.path}:`, err?.message || err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(err.status || 500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`Skinssence API running on http://localhost:${PORT}`);

  // Automated Keep-Alive Pinger (prevents Render free tier from spinning down after 15 mins of inactivity)
  const https = require('https');
  const PING_INTERVAL_MS = 12 * 60 * 1000; // every 12 minutes
  const KEEP_ALIVE_URLS = [
    'https://skinssence-api-1.onrender.com/lite'
  ];

  setInterval(() => {
    KEEP_ALIVE_URLS.forEach(targetUrl => {
      https.get(targetUrl, (res) => {
        res.on('data', () => {}); // Consume response data to release memory
      }).on('error', () => {
        // Quietly ignore transient network glitches
      });
    });
  }, PING_INTERVAL_MS);
});

