import { useState, useEffect, useMemo, useRef } from "react";
import {
  FileText, FlaskConical, ScanLine, Inbox, Check, AlertTriangle,
  ArrowRight, Clock, ShieldCheck, CheckCircle2, Building2, ClipboardList, Upload
} from "lucide-react";
import { buildFhirBundle } from "./lib/buildFhir.js";

// ---------------------------------------------------------------------------
// Inbound — intelligent fax handling for Canadian clinics (concept prototype)
// Demo data only. No real patient information.
// The tool reads each inbound fax, classifies it, matches it to a patient,
// extracts the key fields, then either files it or hands the uncertain ones
// to a human. The review cases are the point: the tool defers, it doesn't guess.
// ---------------------------------------------------------------------------

const AUTO_FILE_THRESHOLD = 0.85;
const MINUTES_PER_FAX = 5;

const ROSTER = [
  { id: "p1", name: "Margaret Chen",   dob: "1958-03-12", phn: "9876 543 210" },
  { id: "p2", name: "Margaret Chan",   dob: "1961-11-02", phn: "9123 456 789" },
  { id: "p3", name: "David Okafor",    dob: "1979-06-25", phn: "9011 223 344" },
  { id: "p4", name: "Priya Sandhu",    dob: "1990-09-14", phn: "9555 667 788" },
  { id: "p5", name: "Liam O'Brien",    dob: "2015-01-30", phn: "9333 221 100" },
  { id: "p6", name: "Robert Tremblay", dob: "1948-07-19", phn: "9777 889 900" },
];
const patientById = (id) => ROSTER.find((p) => p.id === id);

function formatTestResult(r) {
  const flags = { H: ' ▲', HH: ' ▲▲', L: ' ▼', LL: ' ▼▼', A: ' !' };
  const flag = r.interpretation ? (flags[r.interpretation] ?? '') : '';
  return ([r.value, r.unit].filter(Boolean).join(' ') + flag).trim();
}

// ── Roster matching ───────────────────────────────────────────────────────────
function matchToRoster({ patientPHN, patientDOB, patientName }) {
  // Rule B: no identifiers at all → cannot attribute to any chart
  if (!patientName && !patientDOB && !patientPHN) {
    return { matchId: null, matchConf: 0, candidates: [], allIdentifiersNull: true };
  }

  const digits = (s) => (s || '').replace(/\D/g, '');
  const extractedPHN = digits(patientPHN);

  // Exact PHN hit → very high confidence
  if (extractedPHN.length >= 9) {
    const hit = ROSTER.find((p) => digits(p.phn) === extractedPHN);
    if (hit) return { matchId: hit.id, matchConf: 0.97, candidates: [hit.id] };
  }

  // Rule A: name-only match (no PHN, no DOB) — lower threshold; never auto-file
  const nameOnly = !extractedPHN && !patientDOB;

  const nameLower = (patientName || '').toLowerCase();
  const scored = ROSTER.map((p) => {
    let score = 0;
    if (patientDOB && p.dob === patientDOB) score += 0.5;
    const words = nameLower.split(/\s+/).filter((w) => w.length > 2);
    const pName = p.name.toLowerCase();
    const hits = words.filter((w) => pName.includes(w));
    if (words.length > 0) score += (hits.length / words.length) * 0.5;
    return { p, score };
  }).filter((s) => nameOnly ? s.score > 0 : s.score > 0.25)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return { matchId: null, matchConf: 0, candidates: [] };
  const best = scored[0];

  if (nameOnly) {
    return { matchId: null, matchConf: best.score, candidates: scored.map((s) => s.p.id), nameOnly: true };
  }

  const nearBest = scored.filter((s) => s.score >= best.score - 0.08);
  const candidates = nearBest.map((s) => s.p.id);
  if (best.score >= AUTO_FILE_THRESHOLD && nearBest.length === 1) {
    return { matchId: best.p.id, matchConf: best.score, candidates };
  }
  return { matchId: null, matchConf: best.score, candidates };
}

// ── Build a scripted fax entry from real extraction JSON ──────────────────────
function scriptedFax(meta, extracted) {
  const { documentType, documentTypeConfidence, patientName, patientDOB, patientPHN, patientPhone, keyFields = {} } = extracted;

  const typeMap = {
    referral: 'Referral', lab_result: 'Lab result',
    imaging_report: 'Diagnostic imaging report',
    consult_note: 'Specialist consult note',
    prescription: 'Prescription renewal', unknown: null,
  };
  const type = typeMap[documentType] ?? null;
  const typeConf = (documentTypeConfidence ?? 0) / 100;

  const { matchId, matchConf, candidates, allIdentifiersNull, nameOnly } = matchToRoster(extracted);
  const matchedPatient = matchId ? patientById(matchId) : null;
  const autoFile = !!(matchId && matchConf >= AUTO_FILE_THRESHOLD && type && typeConf >= AUTO_FILE_THRESHOLD);
  const hasPatientInfo = !!(patientName || patientPHN || patientDOB);
  const isNewPatient = !matchId && candidates.length === 0 && hasPatientInfo && !allIdentifiersNull;

  let reviewReason = '';
  if (!autoFile) {
    if (allIdentifiersNull) {
      reviewReason = 'This document has no readable patient identifiers. It cannot be attributed to any chart and requires manual handling.';
    } else if (isNewPatient) {
      reviewReason = 'No chart on the roster matches this name, date of birth, or health number. This looks like a new patient — please verify and create a chart if appropriate.';
    } else if (nameOnly && candidates.length > 1) {
      reviewReason = 'Only a patient name is readable — no PHN or date of birth to confirm the match. More than one chart matches this name. Confirm identity before filing.';
    } else if (candidates.length > 1) {
      reviewReason = 'More than one roster patient partially matches this document. Please confirm the correct patient before filing.';
    } else {
      reviewReason = 'The patient match or document type confidence is below the auto-file threshold. Please verify both before filing.';
    }
  }

  const fields = [];
  Object.entries(keyFields).forEach(([k, v]) => {
    if (typeof v === 'string' && v && fields.length < 5)
      fields.push([k.replace(/([A-Z])/g, ' $1').replace(/^[a-z]/, (c) => c.toUpperCase()), v]);
  });
  if (Array.isArray(keyFields.testResults)) {
    keyFields.testResults.slice(0, 3).forEach((r) => {
      const val = formatTestResult(r);
      if (r.name && val && fields.length < 8) fields.push([r.name, val]);
    });
  }

  const fhirResources = buildFhirBundle(extracted).entry.map((e) => e.resource);
  const derivedStatus = autoFile ? 'filed' : 'review';
  const status = meta.initialStatus || derivedStatus;

  return {
    id: meta.id,
    from: meta.from,
    channel: meta.channel || 'Cloud fax',
    receivedAt: meta.receivedAt,
    pages: meta.pages || 1,
    pdfUrl: meta.pdfUrl || null,
    lowQuality: meta.lowQuality || false,
    type,
    typeConf,
    matchId: autoFile ? matchId : null,
    matchConf: matchConf || null,
    candidates,
    routedTo: autoFile && matchedPatient ? `EMR · ${matchedPatient.name}` : null,
    status,
    filedBy: autoFile && status !== 'processing' ? 'auto' : null,
    dataVerified: false,
    reviewReason: autoFile ? undefined : reviewReason,
    isNewPatient: isNewPatient || undefined,
    allIdentifiersNull: allIdentifiersNull || undefined,
    newDemographics: isNewPatient ? {
      name: patientName || 'Unknown',
      dob: patientDOB || '—',
      phn: patientPHN ? String(patientPHN) : '—',
      sex: '—',
      phone: patientPhone || '—',
    } : undefined,
    fields,
    fhirResources,
  };
}

const DOC_TYPES = [
  "Specialist consult note",
  "Lab result",
  "Diagnostic imaging report",
  "Records request",
  "Prescription renewal",
  "Referral",
];

const TYPE_ICON = {
  "Specialist consult note": FileText,
  "Lab result": FlaskConical,
  "Diagnostic imaging report": ScanLine,
  "Records request": ClipboardList,
  "Prescription renewal": FileText,
  "Referral": FileText,
};

const initialFaxes = [
  scriptedFax(
    { id: "FX-2041", from: "Cardiology — St. Paul's Hospital", receivedAt: "08:14", pages: 2,
      pdfUrl: "/faxes/fax-1-consult-okafor.pdf" },
    { documentType: "consult_note", documentTypeConfidence: 100,
      patientName: "David Okafor", patientDOB: "1979-06-25", patientPHN: "9011 223 344",
      keyFields: {
        consultant: "Dr. R. Patel, Cardiologist",
        referringProvider: "Dr. S. Mehta, Family Medicine",
        reasonForConsult: "Post-MI follow-up, 6 weeks",
        assessment: "Stable post-MI. BP 128/78. Tolerating bisoprolol well. No further chest pain.",
        plan: "Continue bisoprolol, repeat lipid panel in 3 months.",
      } }
  ),
  scriptedFax(
    { id: "FX-2042", from: "LifeLabs", receivedAt: "08:31", pages: 1,
      pdfUrl: "/faxes/fax-2-lab-sandhu.pdf" },
    { documentType: "lab_result", documentTypeConfidence: 100,
      patientName: "Priya Sandhu", patientDOB: "1990-09-14", patientPHN: "9555 667 788",
      keyFields: {
        orderingProvider: "Dr. S. Mehta",
        collectionDate: "2026-07-13",
        reportTitle: "Complete Blood Count",
        testResults: [
          { name: "Hemoglobin",       value: "131",  unit: "g/L",      referenceRange: "120–160 g/L",    interpretation: "N" },
          { name: "White Blood Cells", value: "13.8", unit: "×10⁹/L", referenceRange: "4.0–11.0 ×10⁹/L", interpretation: "H" },
          { name: "Platelets",        value: "265",  unit: "×10⁹/L", referenceRange: "150–400 ×10⁹/L",  interpretation: "N" },
        ],
      } }
  ),
  scriptedFax(
    { id: "FX-2043", from: "Fraser Health · Medical Imaging", receivedAt: "09:02", pages: 1,
      pdfUrl: "/faxes/fax-3-imaging-tremblay.pdf" },
    { documentType: "imaging_report", documentTypeConfidence: 100,
      patientName: "Robert Tremblay", patientDOB: "1948-07-19", patientPHN: "9777 889 900",
      keyFields: {
        orderingProvider: "Dr. S. Mehta",
        studyType: "Chest X-ray, PA and lateral",
        studyDate: "2026-07-13",
        bodyPart: "Chest",
        findings: "Lungs clear. Heart size normal. No pleural effusion.",
        impression: "No acute cardiopulmonary process.",
      } }
  ),
  scriptedFax(
    { id: "FX-2044", from: "Beacon Law LLP · Records dept", receivedAt: "09:20", pages: 3,
      pdfUrl: "/faxes/fax-5-records-request-ambiguous.pdf" },
    { documentType: "unknown", documentTypeConfidence: 50,
      patientName: "Margaret Chen", patientDOB: null, patientPHN: null,
      keyFields: {
        referralReason: "Release of medical records 2019–present",
        relevantHistory: "Signed authorization attached. PHN on cover page partly cut off. No date of birth provided.",
      } }
  ),
  scriptedFax(
    { id: "FX-2045", from: "Unrecognized sender", receivedAt: "09:41", pages: 2,
      pdfUrl: "/faxes/fax-6-unreadable-scan.pdf", lowQuality: true },
    { documentType: "referral", documentTypeConfidence: 95,
      patientName: null, patientDOB: null, patientPHN: null,
      keyFields: {
        orderingProvider: "Dr. (signature illegible)",
        referralReason: "See attached re: above patient — please review and advise.",
      } }
  ),
  scriptedFax(
    { id: "FX-2046", from: "Sunrise Family Pharmacy", receivedAt: "09:58", pages: 1,
      pdfUrl: "/faxes/fax-4-rx-chen.pdf", initialStatus: "processing" },
    { documentType: "prescription", documentTypeConfidence: 100,
      patientName: "Margaret Chen", patientDOB: "1958-03-12", patientPHN: "9876 543 210",
      keyFields: {
        orderingProvider: "Dr. S. Mehta",
        medication: "Levothyroxine",
        strength: "75 mcg",
        dosage: "Once daily",
        frequency: "Once daily",
        quantity: "90",
        refills: "2",
      } }
  ),
  scriptedFax(
    { id: "FX-2047", from: "Burnaby Urgent Care · Dr. N. Reyes", receivedAt: "10:12", pages: 2,
      pdfUrl: "/faxes/fax-7-referral-okonkwo.pdf" },
    { documentType: "referral", documentTypeConfidence: 100,
      patientName: "Amara Okonkwo", patientDOB: "1992-08-04", patientPHN: "9244 110 836",
      patientPhone: "604-555-0173",
      keyFields: {
        orderingProvider: "Burnaby Urgent Care · Dr. N. Reyes",
        referralReason: "New patient, establish primary care",
        relevantHistory: "Seen in urgent care this week. No current family physician. Needs ongoing follow-up.",
        referredTo: "Westside Family Practice",
      } }
  ),
];

// ── Build a fax entry from /api/extract JSON ──────────────────────────────────
function extractedToFax(extracted) {
  const { documentType, documentTypeConfidence, patientName, patientDOB, patientPHN, keyFields = {}, _pageImage, ...rest } = extracted;
  // Omit the image blob from the dev panel — it would be unreadable noise.
  const _rawExtracted = { documentType, documentTypeConfidence, patientName, patientDOB, patientPHN, keyFields, ...rest };

  const typeMap = {
    referral: 'Referral', lab_result: 'Lab result',
    imaging_report: 'Diagnostic imaging report',
    consult_note: 'Specialist consult note',
    prescription: 'Prescription renewal', unknown: null,
  };
  const type    = typeMap[documentType] ?? null;
  const typeConf = (documentTypeConfidence ?? 0) / 100;

  const { matchId, matchConf, candidates } = matchToRoster(extracted);
  const matchedPatient = matchId ? patientById(matchId) : null;
  const autoFile = !!(matchId && matchConf >= AUTO_FILE_THRESHOLD && type && typeConf >= AUTO_FILE_THRESHOLD);
  const hasPatientInfo = !!(patientName || patientPHN || patientDOB);
  const isNewPatient = !matchId && candidates.length === 0 && hasPatientInfo;

  let reviewReason = '';
  if (!autoFile) {
    if (isNewPatient) {
      reviewReason = 'No chart on the roster matches this name, date of birth, or health number. This looks like a new patient — please verify and create a chart if appropriate.';
    } else if (candidates.length > 1) {
      reviewReason = 'More than one roster patient partially matches this document. Please confirm the correct patient before filing.';
    } else {
      reviewReason = 'The patient match or document type confidence is below the auto-file threshold. Please verify both before filing.';
    }
  }

  // Fields list for "Key information pulled out" panel
  const fields = [];
  Object.entries(keyFields).forEach(([k, v]) => {
    if (typeof v === 'string' && v && fields.length < 5)
      fields.push([k.replace(/([A-Z])/g, ' $1').replace(/^[a-z]/, (c) => c.toUpperCase()), v]);
  });
  if (Array.isArray(keyFields.testResults)) {
    keyFields.testResults.slice(0, 3).forEach((r) => {
      const val = formatTestResult(r);
      if (r.name && val && fields.length < 8) fields.push([r.name, val]);
    });
  }

  const now = new Date();
  const t = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
  const docMeta = [
    patientName && ['Patient', patientName],
    patientPHN  && ['PHN',     String(patientPHN)],
    patientDOB  && ['DOB',     patientDOB],
  ].filter(Boolean);
  const docBody = Object.entries(keyFields)
    .filter(([, v]) => typeof v === 'string' && v)
    .slice(0, 3)
    .map(([k, v]) => `${k.replace(/([A-Z])/g, ' $1').replace(/^[a-z]/, (c) => c.toUpperCase())}: ${v}`);

  // Pre-build FHIR resources from the real extracted data (shown in FHIR view)
  const fhirResources = buildFhirBundle(extracted).entry.map((e) => e.resource);

  return {
    id: `FX-UP-${Date.now().toString().slice(-5)}`,
    from: keyFields.orderingProvider || keyFields.consultant || 'Uploaded document',
    channel: 'Direct upload',
    receivedAt: t,
    pages: 1,
    isLive: true,
    pageImage: _pageImage || null,
    type,
    typeConf,
    matchId:  autoFile ? matchId : null,
    matchConf: matchConf || null,
    candidates,
    routedTo: autoFile && matchedPatient ? `EMR · ${matchedPatient.name}` : null,
    status:   autoFile ? 'filed' : 'review',
    filedBy:  autoFile ? 'auto'  : null,
    dataVerified: false,
    reviewReason: autoFile ? undefined : reviewReason,
    isNewPatient: isNewPatient || undefined,
    newDemographics: isNewPatient ? {
      name:  patientName || 'Unknown',
      dob:   patientDOB  || '—',
      phn:   patientPHN  ? String(patientPHN) : '—',
      sex:   '—', phone: '—',
    } : undefined,
    fields,
    fhirResources,
    _rawExtracted,
    doc: {
      heading: (type || 'DOCUMENT').toUpperCase(),
      subhead: keyFields.orderingProvider || keyFields.consultant || 'Uploaded via FaxBridge',
      meta: docMeta,
      body: docBody.length > 0 ? docBody : ['Document uploaded and processed by FaxBridge AI.'],
    },
  };
}

function DevPanel({ data }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const json = JSON.stringify(data, null, 2);
  function copy() {
    navigator.clipboard.writeText(json).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); });
  }
  return (
    <div className="dev-panel">
      <button className="dev-toggle" onClick={() => setOpen((o) => !o)}>
        <span className="dev-label">Developer · raw /api/extract response</span>
        <span className="dev-chevron">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="dev-body">
          <button className="dev-copy" onClick={copy}>{copied ? 'Copied!' : 'Copy JSON'}</button>
          <pre className="dev-json">{json}</pre>
        </div>
      )}
    </div>
  );
}

function Confidence({ value, label }) {
  const pct = Math.round(value * 100);
  const clears = value >= AUTO_FILE_THRESHOLD;
  return (
    <div className="conf">
      <div className="conf-top">
        <span className="conf-label">{label}</span>
        <span className="conf-val" data-clears={clears}>{pct}%</span>
      </div>
      <div className="conf-track">
        <div className="conf-fill" data-clears={clears} style={{ width: `${pct}%` }} />
        <div className="conf-threshold" style={{ left: `${AUTO_FILE_THRESHOLD * 100}%` }} title="Auto-file threshold" />
      </div>
    </div>
  );
}

function StatusPill({ status, filedBy }) {
  if (status === "filed")
    return <span className="pill pill-good"><Check size={12} strokeWidth={3} />{filedBy === "auto" ? "Filed automatically" : "Filed"}</span>;
  if (status === "review")
    return <span className="pill pill-warn"><AlertTriangle size={12} strokeWidth={2.5} />Needs review</span>;
  return <span className="pill pill-proc"><span className="dot-pulse" />Processing</span>;
}

function QueueRow({ fax, active, onClick }) {
  const Icon = TYPE_ICON[fax.type] || ScanLine;
  return (
    <button className={`row${active ? " row-active" : ""}`} onClick={onClick}>
      <span className="row-icon"><Icon size={16} /></span>
      <span className="row-main">
        <span className="row-top">
          <span className="row-type">{fax.type || "Unread document"}</span>
          <span className="row-time">{fax.receivedAt}</span>
        </span>
        <span className="row-from">{fax.from}</span>
        {fax.isLive && <span className="live-badge">Live upload</span>}
      </span>
      <span className="row-pill"><StatusPill status={fax.status} filedBy={fax.filedBy} /></span>
    </button>
  );
}

function DocPreview({ fax }) {
  const d = fax.doc;
  return (
    <div className={`doc${fax.lowQuality ? " doc-bad" : ""}`}>
      <div className="doc-band">
        <span>INBOUND FAX · {fax.id}</span>
        <span>{fax.pages} {fax.pages === 1 ? "page" : "pages"}</span>
      </div>
      {fax.pageImage ? (
        <div className="doc-img-wrap">
          <img
            src={`data:image/png;base64,${fax.pageImage}`}
            alt="Uploaded fax — page 1"
            className="doc-img"
          />
        </div>
      ) : fax.pdfUrl ? (
        <div className="doc-pdf-wrap">
          <iframe
            src={`${fax.pdfUrl}#toolbar=0&navpanes=0&scrollbar=0&view=FitH`}
            className="doc-pdf"
            title={`Fax ${fax.id}`}
          />
        </div>
      ) : d ? (
        <div className="doc-paper">
          <div className="doc-heading">{d.heading}</div>
          <div className="doc-subhead">{d.subhead}</div>
          <div className="doc-meta">
            {d.meta.map(([k, v]) => (
              <div className="doc-meta-row" key={k}><span>{k}</span><span>{v}</span></div>
            ))}
          </div>
          <div className="doc-body">
            {d.body.map((line, i) => <p key={i}>{line}</p>)}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// --- FHIR generation -------------------------------------------------------
// Illustrative FHIR R4 resources. The point is to show fax becoming computable
// data, with status and Provenance encoding the human-in-the-loop.

const PHN_SYSTEM = "https://fhir.infoway-inforoute.ca/NamingSystem/ca-bc-patient-hcn";

function patientRef(fax, registeredName) {
  if (fax.matchId) {
    const p = patientById(fax.matchId);
    return { reference: `Patient/${fax.matchId}`, display: p.name };
  }
  if (fax.isNewPatient) {
    const nm = registeredName || fax.newDemographics.name;
    return { reference: "Patient/new-okonkwo", display: nm };
  }
  return { display: "unresolved — pending review" };
}

function provenance(fax, verified, resourceTypes) {
  const agents = [
    { type: { text: "AI extraction" }, who: { display: "Inbound IDP model (Azure Canada Central)" } },
  ];
  if (verified) {
    agents.push({ type: { text: "verifier" }, who: { display: "Clinic staff (MOA)" } });
  }
  return {
    resourceType: "Provenance",
    target: resourceTypes.map((t) => ({ reference: `${t}/…` })),
    recorded: "2026-06-20T10:14:00-07:00",
    activity: { text: verified ? "AI-extracted, human-verified" : "AI-extracted, awaiting verification" },
    agent: agents,
     "//confidence": fax.typeConf ? `${Math.round(fax.typeConf * 100)}% document-type confidence` : undefined,
  };
}

function docReference(fax, verified) {
  return {
    resourceType: "DocumentReference",
    status: "current",
    type: { text: fax.type || "Unclassified inbound document" },
    subject: patientRef(fax),
    date: "2026-06-20T10:12:00-07:00",
    content: [{ attachment: { contentType: "application/pdf", title: `${fax.id}-source.pdf`, creation: "2026-06-20" } }],
    description: `Original inbound fax from ${fax.from}, preserved as source.`,
  };
}

function buildBundle(fax, verified, registeredName) {
  const obsStatus = verified ? "final" : "preliminary";
  const reqStatus = verified ? "active" : "draft";
  const res = [];

  res.push(docReference(fax, verified));

  if (fax.type === "Specialist consult note") {
    res.push({
      resourceType: "Condition",
      clinicalStatus: { coding: [{ code: "active" }] },
      code: { coding: [{ system: "http://snomed.info/sct", code: "22298006", display: "Myocardial infarction" }], text: "Post-MI, follow-up" },
      subject: patientRef(fax, registeredName), verificationStatus: { text: verified ? "confirmed" : "provisional" },
    });
    res.push({
      resourceType: "Observation", status: obsStatus,
      code: { coding: [{ system: "http://loinc.org", code: "85354-9", display: "Blood pressure panel" }] },
      subject: patientRef(fax, registeredName),
      component: [
        { code: { coding: [{ system: "http://loinc.org", code: "8480-6", display: "Systolic" }] }, valueQuantity: { value: 128, unit: "mmHg" } },
        { code: { coding: [{ system: "http://loinc.org", code: "8462-4", display: "Diastolic" }] }, valueQuantity: { value: 78, unit: "mmHg" } },
      ],
    });
    res.push({
      resourceType: "MedicationStatement", status: verified ? "active" : "draft",
      medicationCodeableConcept: { text: "Bisoprolol (CCDD)" },
      subject: patientRef(fax, registeredName), dosage: [{ text: "Continue current dose" }],
    });
  } else if (fax.type === "Lab result") {
    res.push({
      resourceType: "DiagnosticReport", status: obsStatus,
      category: [{ coding: [{ code: "LAB" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "58410-2", display: "Complete blood count panel" }] },
      subject: patientRef(fax, registeredName), result: [{ reference: "Observation/hgb" }, { reference: "Observation/wbc" }, { reference: "Observation/plt" }],
    });
    res.push({ resourceType: "Observation", status: obsStatus, code: { coding: [{ system: "http://loinc.org", code: "718-7", display: "Hemoglobin" }] }, valueQuantity: { value: 131, unit: "g/L" }, subject: patientRef(fax, registeredName) });
    res.push({ resourceType: "Observation", status: obsStatus, code: { coding: [{ system: "http://loinc.org", code: "6690-2", display: "Leukocytes" }] }, valueQuantity: { value: 13.8, unit: "10*9/L" }, interpretation: [{ coding: [{ code: "H", display: "High" }] }], subject: patientRef(fax, registeredName) });
    res.push({ resourceType: "Observation", status: obsStatus, code: { coding: [{ system: "http://loinc.org", code: "777-3", display: "Platelets" }] }, valueQuantity: { value: 265, unit: "10*9/L" }, subject: patientRef(fax, registeredName) });
  } else if (fax.type === "Diagnostic imaging report") {
    res.push({
      resourceType: "DiagnosticReport", status: obsStatus,
      category: [{ coding: [{ code: "RAD", display: "Radiology" }] }],
      code: { coding: [{ system: "http://loinc.org", code: "36643-5", display: "Chest X-ray" }] },
      subject: patientRef(fax, registeredName),
      conclusion: "No acute cardiopulmonary process.",
    });
  } else if (fax.type === "Prescription renewal") {
    res.push({
      resourceType: "MedicationRequest", status: reqStatus, intent: "order",
      medicationCodeableConcept: { text: "Levothyroxine 75 mcg (CCDD)" },
      subject: patientRef(fax, registeredName),
      dispenseRequest: { quantity: { value: 90, unit: "days" } },
    });
  } else if (fax.type === "Referral" || fax.isNewPatient) {
    if (fax.isNewPatient) {
      res.unshift({
        resourceType: "Patient",
        identifier: [{ system: PHN_SYSTEM, value: fax.newDemographics.phn.replace(/ /g, "") }],
        name: [{ family: "Okonkwo", given: ["Amara"] }],
        gender: "female", birthDate: fax.newDemographics.dob,
        active: verified, "//note": verified ? "new chart created" : "provisional — not yet registered",
      });
    }
    res.push({
      resourceType: "ServiceRequest",
      status: reqStatus, intent: "order",
      code: { text: "Referral — establish primary care" },
      subject: patientRef(fax, registeredName),
      requester: { display: "Burnaby Urgent Care · Dr. N. Reyes" },
      reasonCode: [{ text: "New patient, ongoing follow-up after ED visit" }],
    });
  } else if (fax.type === "Records request") {
    res.push({
      resourceType: "Task", status: verified ? "accepted" : "draft", intent: "order",
      code: { text: "Fulfil release-of-information request" },
      for: patientRef(fax, registeredName),
      requester: { display: "Beacon Law LLP" },
      description: "Full chart 2019–present; signed authorization attached.",
    });
  }

  if (fax.type) {
    res.push(provenance(fax, verified, res.map((r) => r.resourceType)));
  }
  return res;
}

function prune(obj) {
  return JSON.parse(JSON.stringify(obj, (k, v) => (v === undefined ? undefined : v)));
}

function FhirView({ fax, verified, registeredName }) {
  if (!fax.type && !fax.fhirResources) {
    return (
      <div className="fhir-wrap">
        <div className="fhir-banner fhir-banner-warn">
          Document type was not read with enough confidence, so no structured resources were generated. Only the source is preserved.
        </div>
        <ResourceCard res={docReference(fax, false)} verified={false} />
        <div className="fhir-note">Structured FHIR is generated only once a confident type and patient are set.</div>
      </div>
    );
  }
  const bundle = (fax.fhirResources || buildBundle(fax, verified, registeredName)).map(prune);
  const types = [...new Set(bundle.map((r) => r.resourceType))];
  return (
    <div className="fhir-wrap">
      <div className="fhir-caption">
        FHIR Bundle · {bundle.length} resources · FHIR R4
      </div>
      {verified ? (
        <div className="fhir-banner fhir-banner-good">
          Verified by staff. Resources promoted to <code>final</code> / <code>active</code>, and Provenance records the verifier.
        </div>
      ) : fax.status === "filed" ? (
        <div className="fhir-banner fhir-banner-warn">
          Document is filed to the chart, but the extracted data is <code>preliminary</code> and not yet verified by a clinician. Verify it from the Human view to promote these to <code>final</code>.
        </div>
      ) : (
        <div className="fhir-banner fhir-banner-warn">
          Generated from AI extraction, pending human review. Clinical resources are <code>preliminary</code> / <code>draft</code> until verified.
        </div>
      )}
      <div className="fhir-chips">
        {types.map((t) => <span className="fhir-chip" key={t}>{t}</span>)}
      </div>
      {bundle.map((r, i) => <ResourceCard key={i} res={r} verified={verified} />)}
      <div className="fhir-note">Codes shown are LOINC and SNOMED CT.</div>
    </div>
  );
}

function ResourceCard({ res, verified }) {
  const status = res.status || (res.resourceType === "DocumentReference" ? "current" : null);
  const final = ["final", "active", "current", "accepted", "completed"].includes(status);
  return (
    <div className="res-card">
      <div className="res-head">
        <span className="res-type">{res.resourceType}</span>
        {status && (
          <span className={`res-status ${final ? "rs-good" : "rs-warn"}`}>{status}</span>
        )}
      </div>
      <pre className="res-json">{JSON.stringify(res, null, 2)}</pre>
    </div>
  );
}

export default function InboundFaxConsole() {
  const [faxes, setFaxes] = useState(initialFaxes);
  const [selectedId, setSelectedId] = useState("FX-2047");
  const [chosenCandidate, setChosenCandidate] = useState(null);
  const [manualType, setManualType] = useState("");
  const [manualPatient, setManualPatient] = useState("");
  const [justFiled, setJustFiled] = useState(null);
  const [registeredName, setRegisteredName] = useState(null);
  const [view, setView] = useState("human");
  const fileInputRef = useRef(null);
  const [uploadState, setUploadState] = useState(null); // null | 'loading' | { error: string }

  // One item lands as "processing" and resolves shortly, to show the intake is live.
  useEffect(() => {
    const t = setTimeout(() => {
      setFaxes((prev) =>
        prev.map((f) =>
          f.id === "FX-2046" ? { ...f, status: "filed", filedBy: "auto", dataVerified: false } : f
        )
      );
    }, 2600);
    return () => clearTimeout(t);
  }, []);

  const selected = faxes.find((f) => f.id === selectedId);

  useEffect(() => {
    setChosenCandidate(null);
    setManualType("");
    setManualPatient("");
    setJustFiled(null);
    setRegisteredName(null);
    setView("human");
  }, [selectedId]);

  const groups = useMemo(() => ({
    review: faxes.filter((f) => f.status === "review"),
    processing: faxes.filter((f) => f.status === "processing"),
    filed: faxes.filter((f) => f.status === "filed"),
  }), [faxes]);

  const summary = useMemo(() => {
    const received = faxes.length;
    const filed = faxes.filter((f) => f.status === "filed").length;
    const review = faxes.filter((f) => f.status === "review").length;
    const auto = faxes.filter((f) => f.status === "filed" && f.filedBy === "auto").length;
    return { received, filed, review, auto, saved: filed * MINUTES_PER_FAX };
  }, [faxes]);

  function fileFromReview(faxId, patientId, type) {
    const p = patientById(patientId);
    setFaxes((prev) =>
      prev.map((f) =>
        f.id === faxId
          ? { ...f, status: "filed", filedBy: "manual", matchId: patientId,
              type: type || f.type, routedTo: `EMR · ${p.name}`, dataVerified: true }
          : f
      )
    );
    setJustFiled(p.name);
  }

  function registerAndFile(faxId, name) {
    setFaxes((prev) =>
      prev.map((f) =>
        f.id === faxId
          ? { ...f, status: "filed", filedBy: "manual",
              routedTo: `EMR · ${name} (new chart)`, dataVerified: true }
          : f
      )
    );
    setRegisteredName(name);
  }

  function verifyData(faxId) {
    setFaxes((prev) => prev.map((f) => (f.id === faxId ? { ...f, dataVerified: true } : f)));
  }

  async function handleUpload(file) {
    setUploadState('loading');
    try {
      const body = new FormData();
      body.append('file', file);
      const res  = await fetch('/api/extract', { method: 'POST', body });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `Server error ${res.status}`);
      const fax = extractedToFax(json);
      setFaxes((prev) => [fax, ...prev]);
      setSelectedId(fax.id);
      setUploadState(null);
    } catch (err) {
      setUploadState({ error: err.message || 'Could not read this document. Please try again.' });
    }
  }

  return (
    <div className="fax-app">
      <style>{css}</style>

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark"><Inbox size={18} strokeWidth={2.25} /></span>
          <span className="brand-text">
            <span className="brand-name">Inbound</span>
            <span className="brand-sub">Fax intake · Westside Family Practice</span>
          </span>
        </div>
        <div className="topbar-right">
          {import.meta.env.VITE_ENABLE_UPLOAD === 'true' && (
            <>
              {uploadState === 'loading' ? (
                <span className="upload-loading"><span className="dot-pulse" />Reading document…</span>
              ) : (
                <button className="upload-btn" onClick={() => fileInputRef.current?.click()}>
                  <Upload size={14} strokeWidth={2} /> Upload a fax
                </button>
              )}
              {uploadState?.error && (
                <span className="upload-error" title={uploadState.error}>
                  {uploadState.error.length > 42 ? uploadState.error.slice(0, 42) + '…' : uploadState.error}
                </span>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                style={{ display: 'none' }}
                onChange={(e) => { const f = e.target.files[0]; if (f) handleUpload(f); e.target.value = ''; }}
              />
            </>
          )}
          <span className="demo-tag">Concept prototype · demo data only</span>
        </div>
      </header>

      <section className="thesis">
        <div className="thesis-lead">
          <strong>{summary.auto}</strong> of <strong>{summary.received}</strong> faxes filed to the right chart on their own.
          <span className="thesis-sub">
            {summary.review > 0
              ? `${summary.review} need your eyes. Everything else is already done.`
              : `Nothing left to review. Everything else is already done.`}
          </span>
        </div>
        <div className="thesis-stats">
          <div className="stat"><span className="stat-n">{summary.received}</span><span className="stat-l">Received today</span></div>
          <div className="stat"><span className="stat-n stat-good">{summary.filed}</span><span className="stat-l">Filed</span></div>
          <div className="stat"><span className="stat-n stat-warn">{summary.review}</span><span className="stat-l">To review</span></div>
          <div className="stat"><span className="stat-n">≈{summary.saved}<span className="stat-unit">min</span></span><span className="stat-l">Manual entry avoided</span></div>
        </div>
      </section>

      <div className="workspace">
        {/* Queue */}
        <aside className="queue">
          {groups.review.length > 0 && (
            <div className="qgroup">
              <div className="qgroup-h qgroup-warn">
                <AlertTriangle size={13} strokeWidth={2.5} /> Needs your review
                <span className="qcount">{groups.review.length}</span>
              </div>
              {groups.review.map((f) => (
                <QueueRow key={f.id} fax={f} active={f.id === selectedId} onClick={() => setSelectedId(f.id)} />
              ))}
            </div>
          )}
          {groups.processing.length > 0 && (
            <div className="qgroup">
              <div className="qgroup-h">Processing<span className="qcount">{groups.processing.length}</span></div>
              {groups.processing.map((f) => (
                <QueueRow key={f.id} fax={f} active={f.id === selectedId} onClick={() => setSelectedId(f.id)} />
              ))}
            </div>
          )}
          <div className="qgroup">
            <div className="qgroup-h qgroup-good">
              <CheckCircle2 size={13} strokeWidth={2.5} /> Filed automatically
              <span className="qcount">{groups.filed.length}</span>
            </div>
            {groups.filed.map((f) => (
              <QueueRow key={f.id} fax={f} active={f.id === selectedId} onClick={() => setSelectedId(f.id)} />
            ))}
          </div>
        </aside>

        {/* Detail */}
        <main className="detail">
          {selected && (
            <>
              <div className="detail-head">
                <div>
                  <div className="detail-from"><Building2 size={14} />{selected.from}</div>
                  <div className="detail-id">{selected.id} · {selected.channel} · {selected.receivedAt}</div>
                </div>
                <StatusPill status={selected.status} filedBy={selected.filedBy} />
              </div>

              <div className="detail-grid">
                <DocPreview fax={selected} />

                <div className="readout">
                  <div className="view-toggle">
                    <button className={view === "human" ? "vt-on" : ""} onClick={() => setView("human")}>Human view</button>
                    <button className={view === "fhir" ? "vt-on" : ""} onClick={() => setView("fhir")}>FHIR view</button>
                  </div>

                  {view === "human" && (
                  <>
                  {/* Classification */}
                  <div className="card">
                    <div className="card-h">What the tool read</div>
                    {selected.type ? (
                      <div className="kv-strong">{selected.type}</div>
                    ) : (
                      <div className="kv-strong kv-unknown">Document type unclear</div>
                    )}
                    <Confidence value={selected.typeConf} label="Document type confidence" />
                  </div>

                  {/* Patient match */}
                  <div className="card">
                    <div className="card-h">Patient match</div>

                    {selected.status === "filed" && selected.matchId && (
                      <>
                        <div className="match-confirmed">
                          <ShieldCheck size={15} />
                          <div>
                            <div className="kv-strong">{patientById(selected.matchId).name}</div>
                            <div className="kv-sub">PHN {patientById(selected.matchId).phn} · DOB {patientById(selected.matchId).dob}</div>
                          </div>
                        </div>
                        {selected.matchConf != null && <Confidence value={selected.matchConf} label="Match confidence" />}
                      </>
                    )}

                    {selected.status === "filed" && !selected.matchId && selected.isNewPatient && (
                      <div className="match-confirmed">
                        <ShieldCheck size={15} />
                        <div>
                          <div className="kv-strong">{selected.newDemographics.name}</div>
                          <div className="kv-sub">PHN {selected.newDemographics.phn} · DOB {selected.newDemographics.dob} · new chart</div>
                        </div>
                      </div>
                    )}

                    {/* Ambiguous match → choose a candidate */}
                    {selected.status === "review" && selected.candidates.length > 0 && (
                      <>
                        <Confidence value={selected.matchConf} label="Best match confidence" />
                        <div className="review-note"><AlertTriangle size={13} />{selected.reviewReason}</div>
                        <div className="candidates">
                          {selected.candidates.map((cid) => {
                            const p = patientById(cid);
                            const chosen = chosenCandidate === cid;
                            return (
                              <button key={cid} className={`cand${chosen ? " cand-on" : ""}`} onClick={() => setChosenCandidate(cid)}>
                                <span className="cand-radio" data-on={chosen} />
                                <span className="cand-body">
                                  <span className="cand-name">{p.name}</span>
                                  <span className="cand-meta">PHN {p.phn} · DOB {p.dob}</span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                        <button
                          className="action"
                          disabled={!chosenCandidate}
                          onClick={() => fileFromReview(selected.id, chosenCandidate, selected.type)}
                        >
                          {chosenCandidate
                            ? <>Confirm and file to {patientById(chosenCandidate).name.split(" ")[0]}'s chart <ArrowRight size={15} /></>
                            : "Select the correct patient to file"}
                        </button>
                      </>
                    )}

                    {/* No match → likely new patient → register flow */}
                    {selected.status === "review" && selected.isNewPatient && (
                      <>
                        <div className="nomatch"><span className="nomatch-x">no match</span> on the clinic roster</div>
                        <div className="review-note"><AlertTriangle size={13} />{selected.reviewReason}</div>
                        <div className="reg-label">New chart, pre-filled from the referral</div>
                        <div className="reg-form">
                          <div className="reg-row"><span>Name</span><span>{selected.newDemographics.name}</span></div>
                          <div className="reg-row"><span>Date of birth</span><span>{selected.newDemographics.dob}</span></div>
                          <div className="reg-row"><span>PHN</span><span>{selected.newDemographics.phn}</span></div>
                          <div className="reg-row"><span>Sex</span><span>{selected.newDemographics.sex}</span></div>
                          <div className="reg-row"><span>Phone</span><span>{selected.newDemographics.phone}</span></div>
                        </div>
                        <button
                          className="action"
                          onClick={() => registerAndFile(selected.id, selected.newDemographics.name)}
                        >
                          Create chart for {selected.newDemographics.name.split(" ")[0]} and file referral <ArrowRight size={15} />
                        </button>
                        <button className="action-ghost" onClick={() => alert("In a real build, this returns the fax to the sender and logs it as not for this clinic. Nothing is stored.")}>
                          Not our patient · return to sender
                        </button>
                      </>
                    )}

                    {/* Low-quality → manual type + patient */}
                    {selected.status === "review" && !selected.isNewPatient && selected.candidates.length === 0 && (
                      <>
                        <div className="review-note"><AlertTriangle size={13} />{selected.reviewReason}</div>
                        <label className="field-label">Document type</label>
                        <select className="select" value={manualType} onChange={(e) => setManualType(e.target.value)}>
                          <option value="">Choose a type…</option>
                          {DOC_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                        </select>
                        <label className="field-label">Patient</label>
                        <select className="select" value={manualPatient} onChange={(e) => setManualPatient(e.target.value)}>
                          <option value="">Choose a patient…</option>
                          {ROSTER.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.phn}</option>)}
                        </select>
                        <button
                          className="action"
                          disabled={!manualType || !manualPatient}
                          onClick={() => fileFromReview(selected.id, manualPatient, manualType)}
                        >
                          File to chart <ArrowRight size={15} />
                        </button>
                      </>
                    )}

                    {selected.status === "processing" && (
                      <div className="proc-line"><span className="dot-pulse" />Reading and matching…</div>
                    )}
                  </div>

                  {/* Extracted fields */}
                  {selected.fields.length > 0 && (
                    <div className="card">
                      <div className="card-h">Key information pulled out</div>
                      <dl className="fields">
                        {selected.fields.map(([k, v]) => (
                          <div className="field-row" key={k}>
                            <dt>{k}</dt>
                            <dd className={/[▲▼!]/.test(v) ? "field-flag" : ""}>{v}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}

                  {/* Routing decision */}
                  <div className="routing">
                    {selected.status === "filed" ? (
                      selected.dataVerified ? (
                      <div className="routed-good">
                        <CheckCircle2 size={16} />
                        <div>
                          <div className="routed-h">
                            {registeredName ? `New chart created for ${registeredName}`
                              : justFiled ? `Filed to ${justFiled}'s chart` : "Filed and verified"}
                          </div>
                          <div className="routed-sub">
                            {registeredName
                              ? `Registered from the referral and filed in one step. → ${selected.routedTo}`
                              : selected.filedBy === "manual"
                              ? `Confirmed by you. → ${selected.routedTo}`
                              : `Filed automatically, data verified by you. → ${selected.routedTo}`}
                          </div>
                        </div>
                      </div>
                      ) : (
                      <div className="routed-warn">
                        <AlertTriangle size={16} />
                        <div style={{ flex: 1 }}>
                          <div className="routed-h">Document filed, data not yet verified</div>
                          <div className="routed-sub">
                            Filed to the right chart automatically. The values pulled off the page stay preliminary until a person confirms them. → {selected.routedTo}
                          </div>
                          <button className="action" style={{ marginTop: 10 }} onClick={() => verifyData(selected.id)}>
                            <ShieldCheck size={15} /> Verify extracted data
                          </button>
                        </div>
                      </div>
                      )
                    ) : selected.status === "review" ? (
                      <div className="routed-warn">
                        <AlertTriangle size={16} />
                        <div>
                          <div className="routed-h">{selected.allIdentifiersNull ? "Cannot attribute document" : selected.isNewPatient ? "No chart exists yet" : "Held for a person"}</div>
                          <div className="routed-sub">
                            {selected.allIdentifiersNull
                              ? "No patient identifiers were found. The document cannot be automatically attributed to any chart."
                              : selected.isNewPatient
                              ? "The tool won't create a patient on its own. Creating or merging charts is a person's call, to avoid duplicates and misdirected records."
                              : `Below the ${Math.round(AUTO_FILE_THRESHOLD * 100)}% threshold. The tool won't guess on a patient match.`}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="routed-proc"><Clock size={15} /> Deciding where this goes…</div>
                    )}
                  </div>
                  </>
                  )}

                  {view === "fhir" && (
                    <FhirView fax={selected} verified={selected.dataVerified === true} registeredName={registeredName} />
                  )}
                </div>
              </div>
              {selected.isLive && selected._rawExtracted && (
                <DevPanel data={selected._rawExtracted} />
              )}
            </>
          )}
        </main>
      </div>

      <footer className="foot">
        Concept by Rashi Goel · inbound-document handling for Canadian primary care · matches against the clinic roster, routes to the EMR, defers the uncertain calls to staff.
      </footer>
    </div>
  );
}

const css = `
.fax-app{
  --bg:#EDF0F3; --surface:#FFFFFF; --surface-2:#F6F8FA;
  --ink:#16212E; --muted:#5C6B7A; --faint:#8E9BA8; --line:#E3E8ED;
  --brand:#0E7669; --brand-ink:#0A574E; --brand-tint:#E2F1EE;
  --good:#15815A; --good-tint:#E4F2EB; --good-line:#BFE3D1;
  --warn:#A8650A; --warn-tint:#FBEFD8; --warn-line:#EBCB8C;
  --font-display:'Bricolage Grotesque',system-ui,sans-serif;
  --font-sans:'IBM Plex Sans',system-ui,sans-serif;
  --font-mono:'IBM Plex Mono',ui-monospace,monospace;
  font-family:var(--font-sans); color:var(--ink); background:var(--bg);
  max-width:1080px; margin:0 auto; border-radius:14px; overflow:hidden;
  border:1px solid var(--line); box-shadow:0 1px 2px rgba(20,33,46,.04);
}
@import url('https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,600;12..96,700&family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap');
.fax-app *{box-sizing:border-box}
.fax-app button{font-family:inherit; cursor:pointer}

/* top bar */
.fax-app .topbar{display:flex; align-items:center; justify-content:space-between;
  padding:14px 18px; background:var(--surface); border-bottom:1px solid var(--line)}
.fax-app .brand{display:flex; align-items:center; gap:11px}
.fax-app .brand-mark{width:34px; height:34px; border-radius:9px; display:grid; place-items:center;
  background:var(--brand); color:#fff}
.fax-app .brand-text{display:flex; flex-direction:column; line-height:1.15}
.fax-app .brand-name{font-family:var(--font-display); font-weight:700; font-size:17px; letter-spacing:-.01em}
.fax-app .brand-sub{font-size:12px; color:var(--muted)}
.fax-app .demo-tag{font-family:var(--font-mono); font-size:11px; color:var(--faint);
  border:1px solid var(--line); padding:4px 9px; border-radius:999px}

/* thesis strip */
.fax-app .thesis{display:flex; align-items:center; justify-content:space-between; gap:24px; flex-wrap:wrap;
  padding:20px 22px; background:linear-gradient(180deg,var(--surface),var(--surface-2)); border-bottom:1px solid var(--line)}
.fax-app .thesis-lead{font-family:var(--font-display); font-size:21px; font-weight:500; line-height:1.32; letter-spacing:-.01em; max-width:540px}
.fax-app .thesis-lead strong{font-weight:700; color:var(--brand-ink)}
.fax-app .thesis-sub{display:block; font-family:var(--font-sans); font-size:13.5px; font-weight:400; color:var(--muted); margin-top:6px}
.fax-app .thesis-stats{display:flex; gap:10px}
.fax-app .stat{background:var(--surface); border:1px solid var(--line); border-radius:11px; padding:11px 14px;
  min-width:78px; display:flex; flex-direction:column; gap:3px}
.fax-app .stat-n{font-family:var(--font-mono); font-size:22px; font-weight:500; letter-spacing:-.02em}
.fax-app .stat-unit{font-size:12px; margin-left:2px; color:var(--muted)}
.fax-app .stat-good{color:var(--good)} .fax-app .stat-warn{color:var(--warn)}
.fax-app .stat-l{font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em}

/* workspace */
.fax-app .workspace{display:grid; grid-template-columns:316px 1fr; min-height:540px}
.fax-app .queue{border-right:1px solid var(--line); background:var(--surface-2); padding:14px 12px; overflow-y:auto}
.fax-app .qgroup{margin-bottom:16px}
.fax-app .qgroup-h{display:flex; align-items:center; gap:6px; font-size:11.5px; font-weight:600;
  text-transform:uppercase; letter-spacing:.05em; color:var(--muted); padding:0 6px 8px}
.fax-app .qgroup-warn{color:var(--warn)} .fax-app .qgroup-good{color:var(--good)}
.fax-app .qcount{margin-left:auto; font-family:var(--font-mono); font-size:11px; background:var(--surface);
  border:1px solid var(--line); border-radius:999px; padding:1px 7px; color:var(--muted)}

.fax-app .row{display:flex; gap:10px; width:100%; text-align:left; align-items:flex-start;
  background:var(--surface); border:1px solid var(--line); border-radius:10px; padding:10px 11px; margin-bottom:7px;
  transition:border-color .15s, box-shadow .15s, transform .05s}
.fax-app .row:hover{border-color:#CBD4DC}
.fax-app .row-active{border-color:var(--brand); box-shadow:0 0 0 3px var(--brand-tint)}
.fax-app .row-icon{flex-shrink:0; width:28px; height:28px; border-radius:8px; display:grid; place-items:center;
  background:var(--surface-2); color:var(--muted); border:1px solid var(--line)}
.fax-app .row-main{flex:1; min-width:0; display:flex; flex-direction:column; gap:2px}
.fax-app .row-top{display:flex; justify-content:space-between; gap:8px; align-items:baseline}
.fax-app .row-type{font-size:13.5px; font-weight:600; color:var(--ink); white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.fax-app .row-time{font-family:var(--font-mono); font-size:11px; color:var(--faint); flex-shrink:0}
.fax-app .row-from{font-size:12px; color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis}
.fax-app .row-pill{flex-shrink:0; margin-top:2px}

/* pills */
.fax-app .pill{display:inline-flex; align-items:center; gap:4px; font-size:11px; font-weight:600;
  padding:3px 8px; border-radius:999px; white-space:nowrap}
.fax-app .pill-good{background:var(--good-tint); color:var(--good); border:1px solid var(--good-line)}
.fax-app .pill-warn{background:var(--warn-tint); color:var(--warn); border:1px solid var(--warn-line)}
.fax-app .pill-proc{background:var(--surface-2); color:var(--muted); border:1px solid var(--line)}
.fax-app .dot-pulse{width:7px; height:7px; border-radius:50%; background:var(--brand); animation:pulse 1.1s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:.3; transform:scale(.8)} 50%{opacity:1; transform:scale(1.1)}}

/* detail */
.fax-app .detail{padding:18px 20px; overflow-y:auto}
.fax-app .detail-head{display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:16px}
.fax-app .detail-from{display:flex; align-items:center; gap:7px; font-family:var(--font-display); font-weight:600; font-size:16px; letter-spacing:-.01em}
.fax-app .detail-from svg{color:var(--muted)}
.fax-app .detail-id{font-family:var(--font-mono); font-size:11.5px; color:var(--faint); margin-top:4px; margin-left:21px}
.fax-app .detail-grid{display:grid; grid-template-columns:minmax(0,0.92fr) minmax(0,1.08fr); gap:18px; align-items:start}

/* document */
.fax-app .doc{border:1px solid var(--line); border-radius:11px; overflow:hidden; background:var(--surface)}
.fax-app .doc-band{display:flex; justify-content:space-between; font-family:var(--font-mono); font-size:10.5px;
  color:var(--faint); background:var(--surface-2); padding:7px 12px; border-bottom:1px solid var(--line)}
.fax-app .doc-paper{padding:22px 20px; background:
  repeating-linear-gradient(0deg,transparent,transparent 27px,#F1F4F6 27px,#F1F4F6 28px)}
.fax-app .doc-heading{font-family:var(--font-mono); font-weight:500; font-size:14px; letter-spacing:.03em}
.fax-app .doc-subhead{font-size:11.5px; color:var(--muted); margin-top:2px; margin-bottom:14px}
.fax-app .doc-meta{border-top:1px dashed var(--line); border-bottom:1px dashed var(--line); padding:10px 0; margin-bottom:14px}
.fax-app .doc-meta-row{display:flex; justify-content:space-between; font-family:var(--font-mono); font-size:12px; padding:2px 0}
.fax-app .doc-meta-row span:first-child{color:var(--faint)} .fax-app .doc-meta-row span:last-child{color:var(--ink)}
.fax-app .doc-body p{font-family:var(--font-mono); font-size:12px; line-height:1.95; margin:0; color:#33424F}
.fax-app .doc-bad .doc-paper{filter:blur(.6px) contrast(.82) brightness(1.05); opacity:.72; transform:rotate(-.5deg)}
.fax-app .doc-bad .doc-body p{color:#6C7986}
.fax-app .doc-img-wrap{background:#D8D4CF; padding:10px}
.fax-app .doc-img{width:100%; display:block; border-radius:2px; box-shadow:0 2px 10px rgba(0,0,0,.18)}
.fax-app .doc-pdf-wrap{aspect-ratio:17/22; overflow:hidden; background:#fff; position:relative}
.fax-app .doc-pdf{position:absolute; top:-14px; left:-1px; width:calc(100% + 2px); height:calc(100% + 28px); border:none; display:block}

/* readout cards */
.fax-app .readout{display:flex; flex-direction:column; gap:12px}
.fax-app .card{border:1px solid var(--line); border-radius:11px; background:var(--surface); padding:14px 15px}
.fax-app .card-h{font-size:11.5px; font-weight:600; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); margin-bottom:10px}
.fax-app .kv-strong{font-family:var(--font-display); font-weight:600; font-size:16px; letter-spacing:-.01em}
.fax-app .kv-unknown{color:var(--warn)}
.fax-app .kv-sub{font-family:var(--font-mono); font-size:11.5px; color:var(--muted); margin-top:2px}

/* confidence meter */
.fax-app .conf{margin-top:11px}
.fax-app .conf-top{display:flex; justify-content:space-between; align-items:baseline; margin-bottom:5px}
.fax-app .conf-label{font-size:11px; color:var(--muted)}
.fax-app .conf-val{font-family:var(--font-mono); font-size:12.5px; font-weight:500; color:var(--warn)}
.fax-app .conf-val[data-clears="true"]{color:var(--good)}
.fax-app .conf-track{position:relative; height:7px; background:var(--surface-2); border:1px solid var(--line); border-radius:999px; overflow:hidden}
.fax-app .conf-fill{height:100%; border-radius:999px; background:var(--warn); transition:width .5s ease}
.fax-app .conf-fill[data-clears="true"]{background:var(--good)}
.fax-app .conf-threshold{position:absolute; top:-2px; width:2px; height:11px; background:var(--ink); opacity:.32}

/* match confirmed */
.fax-app .match-confirmed{display:flex; align-items:center; gap:10px; background:var(--good-tint);
  border:1px solid var(--good-line); border-radius:9px; padding:10px 12px}
.fax-app .match-confirmed svg{color:var(--good); flex-shrink:0}

/* review note */
.fax-app .review-note{display:flex; gap:7px; align-items:flex-start; font-size:12.5px; line-height:1.5; color:#6A4A12;
  background:var(--warn-tint); border:1px solid var(--warn-line); border-radius:9px; padding:9px 11px; margin:11px 0}
.fax-app .review-note svg{color:var(--warn); flex-shrink:0; margin-top:2px}

/* candidates */
.fax-app .candidates{display:flex; flex-direction:column; gap:8px; margin-bottom:12px}
.fax-app .cand{display:flex; align-items:center; gap:11px; text-align:left; width:100%;
  background:var(--surface); border:1px solid var(--line); border-radius:9px; padding:11px 12px; transition:border-color .15s, box-shadow .15s}
.fax-app .cand:hover{border-color:#CBD4DC}
.fax-app .cand-on{border-color:var(--brand); box-shadow:0 0 0 3px var(--brand-tint)}
.fax-app .cand-radio{width:16px; height:16px; border-radius:50%; border:2px solid #C3CDD5; flex-shrink:0; transition:.15s}
.fax-app .cand-radio[data-on="true"]{border-color:var(--brand); background:var(--brand); box-shadow:inset 0 0 0 3px var(--surface)}
.fax-app .cand-body{display:flex; flex-direction:column; gap:2px}
.fax-app .cand-name{font-weight:600; font-size:14px}
.fax-app .cand-meta{font-family:var(--font-mono); font-size:11.5px; color:var(--muted)}

/* action button */
.fax-app .action{display:flex; align-items:center; justify-content:center; gap:7px; width:100%;
  background:var(--brand); color:#fff; border:none; border-radius:9px; padding:11px 14px; font-size:14px; font-weight:600;
  transition:background .15s, opacity .15s}
.fax-app .action:hover:not(:disabled){background:var(--brand-ink)}
.fax-app .action:disabled{background:var(--surface-2); color:var(--faint); border:1px solid var(--line); cursor:not-allowed}
.fax-app .action-ghost{display:block; width:100%; margin-top:8px; background:transparent; color:var(--muted);
  border:1px solid var(--line); border-radius:9px; padding:9px 14px; font-size:13px; font-weight:500; transition:.15s}
.fax-app .action-ghost:hover{border-color:var(--warn-line); color:var(--warn); background:var(--warn-tint)}

/* no-match / new patient */
.fax-app .nomatch{font-size:13px; color:var(--muted); margin-bottom:2px}
.fax-app .nomatch-x{font-family:var(--font-mono); font-size:11px; font-weight:500; color:var(--warn);
  background:var(--warn-tint); border:1px solid var(--warn-line); border-radius:5px; padding:1px 6px; margin-right:6px}
.fax-app .reg-label{font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.04em; color:var(--brand-ink); margin:4px 0 7px}
.fax-app .reg-form{border:1px solid var(--brand-tint); border-radius:9px; background:var(--surface-2); padding:6px 12px; margin-bottom:12px}
.fax-app .reg-row{display:flex; justify-content:space-between; gap:12px; padding:6px 0; border-bottom:1px solid var(--line)}
.fax-app .reg-row:last-child{border-bottom:none}
.fax-app .reg-row span:first-child{font-size:12px; color:var(--muted)}
.fax-app .reg-row span:last-child{font-family:var(--font-mono); font-size:12.5px; color:var(--ink)}

/* selects */
.fax-app .field-label{display:block; font-size:11.5px; font-weight:600; color:var(--muted); margin:10px 0 5px}
.fax-app .select{width:100%; font-family:var(--font-sans); font-size:13.5px; color:var(--ink);
  background:var(--surface); border:1px solid var(--line); border-radius:8px; padding:9px 11px; margin-bottom:2px}
.fax-app .select:focus{outline:2px solid var(--brand-tint); border-color:var(--brand)}

/* fields */
.fax-app .fields{margin:0; display:flex; flex-direction:column; gap:0}
.fax-app .field-row{display:flex; justify-content:space-between; gap:14px; padding:7px 0; border-bottom:1px solid var(--line)}
.fax-app .field-row:last-child{border-bottom:none}
.fax-app .field-row dt{font-size:12.5px; color:var(--muted); flex-shrink:0}
.fax-app .field-row dd{margin:0; font-family:var(--font-mono); font-size:12.5px; text-align:right; color:var(--ink)}
.fax-app .field-flag{color:var(--warn); font-weight:500}

/* routing */
.fax-app .routing{margin-top:2px}
.fax-app .routed-good,.fax-app .routed-warn{display:flex; gap:10px; align-items:flex-start; border-radius:11px; padding:13px 15px}
.fax-app .routed-good{background:var(--good-tint); border:1px solid var(--good-line)}
.fax-app .routed-good svg{color:var(--good); flex-shrink:0; margin-top:1px}
.fax-app .routed-warn{background:var(--warn-tint); border:1px solid var(--warn-line)}
.fax-app .routed-warn svg{color:var(--warn); flex-shrink:0; margin-top:1px}
.fax-app .routed-h{font-weight:600; font-size:14px} .fax-app .routed-sub{font-size:12.5px; color:var(--muted); margin-top:2px; line-height:1.5}
.fax-app .routed-proc,.fax-app .proc-line{display:flex; align-items:center; gap:8px; font-size:13px; color:var(--muted)}
.fax-app .proc-line{margin-top:4px}

/* footer */
.fax-app .foot{font-size:12px; color:var(--faint); padding:14px 20px; border-top:1px solid var(--line); background:var(--surface); line-height:1.5}

/* view toggle */
.fax-app .view-toggle{display:inline-flex; gap:3px; background:var(--surface-2); border:1px solid var(--line);
  border-radius:9px; padding:3px; margin-bottom:4px}
.fax-app .view-toggle button{border:none; background:transparent; color:var(--muted); font-size:13px; font-weight:600;
  padding:6px 14px; border-radius:7px; transition:.15s}
.fax-app .view-toggle button.vt-on{background:var(--surface); color:var(--brand-ink); box-shadow:0 1px 2px rgba(20,33,46,.08)}

/* fhir view */
.fax-app .fhir-wrap{display:flex; flex-direction:column; gap:10px}
.fax-app .fhir-caption{font-family:var(--font-mono); font-size:11.5px; color:var(--muted); letter-spacing:.01em}
.fax-app .fhir-banner{font-size:12.5px; line-height:1.5; border-radius:9px; padding:9px 12px}
.fax-app .fhir-banner code{font-family:var(--font-mono); font-size:11.5px; background:rgba(0,0,0,.05); padding:1px 5px; border-radius:4px}
.fax-app .fhir-banner-warn{background:var(--warn-tint); border:1px solid var(--warn-line); color:#6A4A12}
.fax-app .fhir-banner-good{background:var(--good-tint); border:1px solid var(--good-line); color:#155f43}
.fax-app .fhir-chips{display:flex; flex-wrap:wrap; gap:5px}
.fax-app .fhir-chip{font-family:var(--font-mono); font-size:11px; color:var(--brand-ink); background:var(--brand-tint);
  border:1px solid #BFE0DB; border-radius:6px; padding:2px 8px}
.fax-app .res-card{border:1px solid var(--line); border-radius:10px; overflow:hidden; background:#0F1B26}
.fax-app .res-head{display:flex; align-items:center; justify-content:space-between; padding:8px 12px;
  background:#16252F; border-bottom:1px solid #223240}
.fax-app .res-type{font-family:var(--font-mono); font-size:12.5px; font-weight:500; color:#7FE0CF}
.fax-app .res-status{font-family:var(--font-mono); font-size:10.5px; font-weight:500; padding:2px 8px; border-radius:999px}
.fax-app .rs-good{background:rgba(33,157,107,.18); color:#5FD3A0; border:1px solid rgba(33,157,107,.4)}
.fax-app .rs-warn{background:rgba(199,123,23,.18); color:#E6B266; border:1px solid rgba(199,123,23,.4)}
.fax-app .res-json{margin:0; padding:12px 14px; font-family:var(--font-mono); font-size:11.5px; line-height:1.7;
  color:#C7D2DC; white-space:pre-wrap; word-break:break-word; overflow-x:auto; text-align:left}
.fax-app .fhir-note{font-size:11px; color:var(--faint); line-height:1.5; font-style:normal}

@media (max-width:880px){
  .fax-app .workspace{grid-template-columns:1fr}
  .fax-app .queue{border-right:none; border-bottom:1px solid var(--line); max-height:300px}
  .fax-app .detail-grid{grid-template-columns:1fr}
  .fax-app .thesis-stats{width:100%}
}
@media (prefers-reduced-motion:reduce){
  .fax-app *{animation:none !important; transition:none !important}
}

/* upload button & live badge */
.fax-app .topbar-right{display:flex; align-items:center; gap:10px}
.fax-app .upload-btn{display:flex; align-items:center; gap:6px; font-family:var(--font-sans); font-size:13px; font-weight:600; color:var(--brand-ink); background:var(--brand-tint); border:1px solid #BFE0DB; border-radius:8px; padding:7px 12px; transition:.15s}
.fax-app .upload-btn:hover{background:#d0e9e5; border-color:var(--brand)}
.fax-app .upload-loading{display:flex; align-items:center; gap:7px; font-size:13px; color:var(--muted)}
.fax-app .upload-error{font-size:11.5px; color:var(--warn); background:var(--warn-tint); border:1px solid var(--warn-line); border-radius:6px; padding:4px 9px; max-width:200px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; cursor:default}
.fax-app .live-badge{font-family:var(--font-mono); font-size:10px; font-weight:500; background:var(--brand-tint); color:var(--brand-ink); border:1px solid #BFE0DB; border-radius:4px; padding:1px 6px; align-self:flex-start; margin-top:3px}

/* dev panel — temporary; remove when no longer needed */
.fax-app .dev-panel{margin-top:18px; border:1px dashed #8A9BAA; border-radius:10px; overflow:hidden}
.fax-app .dev-toggle{display:flex; align-items:center; justify-content:space-between; width:100%; background:var(--surface-2); border:none; padding:9px 14px; cursor:pointer; text-align:left; transition:.15s}
.fax-app .dev-toggle:hover{background:#E8ECF0}
.fax-app .dev-label{font-family:var(--font-mono); font-size:11px; font-weight:500; color:var(--muted); text-transform:uppercase; letter-spacing:.04em}
.fax-app .dev-chevron{font-family:var(--font-mono); font-size:10px; color:var(--faint)}
.fax-app .dev-body{position:relative; border-top:1px dashed #8A9BAA; background:var(--surface-2)}
.fax-app .dev-copy{position:absolute; top:9px; right:12px; font-family:var(--font-mono); font-size:11px; background:var(--surface); border:1px solid var(--line); border-radius:6px; padding:3px 10px; color:var(--muted); cursor:pointer; transition:.15s; z-index:1}
.fax-app .dev-copy:hover{border-color:var(--brand); color:var(--brand-ink)}
.fax-app .dev-json{margin:0; padding:12px 14px; padding-top:40px; font-family:var(--font-mono); font-size:11px; line-height:1.65; color:#4A6070; white-space:pre-wrap; word-break:break-all; text-align:left; max-height:380px; overflow-y:auto}
`;