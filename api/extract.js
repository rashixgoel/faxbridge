/**
 * POST /api/extract
 *
 * Accepts a multipart/form-data upload with a single PDF in the field "file".
 * Renders the first page to a PNG, sends it to Azure OpenAI GPT-4o (vision),
 * and returns a structured JSON object describing the document.
 *
 * The AZURE_OPENAI_KEY never leaves this function — it is read only from
 * server-side environment variables and is never included in the response.
 */

// Vercel must not try to parse the raw multipart body itself.
export const config = {
  api: { bodyParser: false },
};

import formidable from 'formidable';
import { readFileSync, unlinkSync } from 'fs';
import { createCanvas } from 'canvas';

// pdfjs-dist legacy build is CommonJS. Use createRequire so this ESM file
// can load it without relying on default-export interop quirks.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');

// Disable the web worker — we are running in Node.js, not a browser.
pdfjsLib.GlobalWorkerOptions.workerSrc = false;

// ─── Canvas factory ───────────────────────────────────────────────────────────
// pdfjs-dist calls this to create / reset / destroy canvas objects during render.
class NodeCanvasFactory {
  create(width, height) {
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext('2d') };
  }
  reset({ canvas }, width, height) {
    canvas.width = width;
    canvas.height = height;
  }
  destroy(canvasAndContext) {
    canvasAndContext.canvas.width = 0;
    canvasAndContext.canvas.height = 0;
    canvasAndContext.canvas = null;
    canvasAndContext.context = null;
  }
}

// ─── Extraction prompt ────────────────────────────────────────────────────────
const EXTRACTION_PROMPT = `
You are reading a scanned Canadian medical fax document.
Extract the following information and return ONLY a valid JSON object — no prose, no markdown, no code fences.

Required fields:
{
  "documentType": one of "referral" | "lab_result" | "imaging_report" | "consult_note" | "prescription" | "unknown",
  "documentTypeConfidence": integer 0–100 representing your confidence in the documentType,
  "patientName": full name as written on the document, or null,
  "patientDOB": date of birth in YYYY-MM-DD format, or null,
  "patientPHN": provincial health card / PHN number as a string, or null,
  "patientPhone": patient phone number as a string, or null,
  "keyFields": {
    // Include every clinically significant field found in the document.
    // Shape depends on type:
    //
    // referral      → orderingProvider, referralReason, urgency, referredTo, clinicalHistory
    // lab_result    → orderingProvider, collectionDate, reportTitle,
    //                 testResults: [{ name, value, unit, referenceRange, interpretation }]
    // imaging_report→ orderingProvider, studyType, studyDate, bodyPart, findings, impression
    // consult_note  → consultant, referringProvider, reasonForConsult, history, assessment, plan
    // prescription  → orderingProvider, medication, strength, dosage, frequency, quantity, refills
    //
    // In addition, capture the following cross-type fields whenever they are clearly present:
    //   "referringProvider": name of the referring clinician, if stated
    //   "referralReason": the stated reason for the referral or reason for encounter
    //   "relevantHistory": a one-to-two sentence summary of pertinent medical, family, or
    //                      surgical history — only what is explicitly written on the document
    //   "medications": list of current medications, each as a string (name + dose if given)
    //
    // Add any other relevant fields you find; omit fields that are absent.
  }
}

Only extract values you can read clearly from the document.
If a field is absent or illegible, omit it from keyFields or set it to null at the top level. Never guess or infer values that are not explicitly stated.
`.trim();

// ─── Handler ──────────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let tempPath = null;

  try {
    // Parse the multipart upload (max 20 MB).
    const form = formidable({ maxFileSize: 20 * 1024 * 1024 });
    const [, files] = await form.parse(req);
    const uploaded = files.file?.[0];

    if (!uploaded) {
      return res.status(400).json({
        error: 'No file received. POST the PDF as a multipart field named "file".',
      });
    }

    const isPdf =
      uploaded.mimetype?.includes('pdf') ||
      uploaded.originalFilename?.toLowerCase().endsWith('.pdf');

    if (!isPdf) {
      return res.status(400).json({ error: 'Only PDF files are accepted.' });
    }

    tempPath = uploaded.filepath;
    const pdfBuffer = readFileSync(tempPath);

    const base64Image = await pdfFirstPageToPng(pdfBuffer);
    const extracted = await callAzureOpenAI(base64Image);

    // Return the rendered page alongside the extraction so the browser can
    // display exactly what the AI saw, without a second server round-trip.
    return res.status(200).json({ ...extracted, _pageImage: base64Image });

  } catch (err) {
    console.error('[/api/extract]', err);
    return res.status(err.status ?? 500).json({
      error: err.message ?? 'Extraction failed.',
    });
  } finally {
    if (tempPath) {
      try { unlinkSync(tempPath); } catch { /* ignore cleanup errors */ }
    }
  }
}

// ─── PDF → PNG (base64) ───────────────────────────────────────────────────────
async function pdfFirstPageToPng(pdfBuffer) {
  const pdfDoc = await pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
  }).promise;

  // Page numbers are 1-indexed in pdfjs-dist.
  const page = await pdfDoc.getPage(1);

  // Scale 2.0 ≈ 144 DPI — sharp enough for GPT-4o, small enough to stay well
  // within the 20 MB image limit and avoid excessive token consumption.
  const viewport = page.getViewport({ scale: 2.0 });
  const factory = new NodeCanvasFactory();
  const { canvas, context } = factory.create(viewport.width, viewport.height);

  await page.render({ canvasContext: context, viewport, canvasFactory: factory }).promise;

  return canvas.toBuffer('image/png').toString('base64');
}

// ─── Azure OpenAI call ────────────────────────────────────────────────────────
async function callAzureOpenAI(base64Image) {
  const { AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_KEY, AZURE_OPENAI_DEPLOYMENT } = process.env;

  if (!AZURE_OPENAI_ENDPOINT || !AZURE_OPENAI_KEY || !AZURE_OPENAI_DEPLOYMENT) {
    const err = new Error(
      'Azure OpenAI credentials are missing. Set AZURE_OPENAI_ENDPOINT, ' +
      'AZURE_OPENAI_KEY, and AZURE_OPENAI_DEPLOYMENT in your environment.'
    );
    err.status = 503;
    throw err;
  }

  // azure api version that supports gpt-4o vision + json_object response_format
  const apiVersion = '2024-05-01-preview';
  const url =
    `${AZURE_OPENAI_ENDPOINT.replace(/\/$/, '')}` +
    `/openai/deployments/${AZURE_OPENAI_DEPLOYMENT}` +
    `/chat/completions?api-version=${apiVersion}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': AZURE_OPENAI_KEY,
    },
    body: JSON.stringify({
      messages: [
        {
          role: 'system',
          content:
            'You are a clinical document parser. You extract structured data from medical ' +
            'fax documents. Always respond with valid JSON only — no prose, no markdown, no code fences.',
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: EXTRACTION_PROMPT },
            {
              type: 'image_url',
              image_url: {
                url: `data:image/png;base64,${base64Image}`,
                detail: 'high',
              },
            },
          ],
        },
      ],
      max_tokens: 1500,
      temperature: 0,
      response_format: { type: 'json_object' },
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    const err = new Error(`Azure OpenAI returned HTTP ${response.status}: ${body}`);
    err.status = 502;
    throw err;
  }

  const data = await response.json();
  const rawContent = data.choices?.[0]?.message?.content;

  if (!rawContent) {
    throw new Error('Azure OpenAI returned an empty response.');
  }

  try {
    return JSON.parse(rawContent);
  } catch {
    // response_format: json_object should prevent this, but handle it gracefully.
    const match = rawContent.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error(
      'AI response was not valid JSON. First 200 chars: ' + rawContent.slice(0, 200)
    );
  }
}
