/**
 * Builds a plain FHIR R4 Bundle from the structured extraction produced by /api/extract.
 *
 * Resources are base FHIR R4 — no profile canonicals are declared.
 *
 * PHN identifier system: pan-Canadian generic NamingSystem. When deploying
 * to a specific province, replace PHN_SYSTEM with the provincial canonical
 * (e.g. ca-bc-patient-hcn for BC, ca-on-patient-hcn for Ontario).
 */

const PHN_SYSTEM = 'https://fhir.infoway-inforoute.ca/NamingSystem/ca-patient-hcn';

// ─── Utilities ────────────────────────────────────────────────────────────────

// crypto.randomUUID() is available in Node 14.17+, modern browsers, and Vercel.
const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

const LOINC_FOR_TYPE = {
  referral:        '57133-1',
  lab_result:      '11502-2',
  imaging_report:  '18748-4',
  consult_note:    '11488-4',
  prescription:    '57833-6',
  unknown:         '34109-9',
};

const DISPLAY_FOR_TYPE = {
  referral:        'Referral note',
  lab_result:      'Laboratory report',
  imaging_report:  'Diagnostic imaging study',
  consult_note:    'Consult note',
  prescription:    'Prescription',
  unknown:         'Document',
};

const INTERP_DISPLAY = {
  H: 'High', L: 'Low', N: 'Normal',
  A: 'Abnormal', HH: 'Critical high', LL: 'Critical low',
};

function splitName(full) {
  if (!full?.trim()) return { family: undefined, given: undefined };
  const parts = full.trim().split(/\s+/);
  return parts.length === 1
    ? { family: parts[0], given: undefined }
    : { family: parts.at(-1), given: parts.slice(0, -1) };
}

// ─── Resource builders ────────────────────────────────────────────────────────

function buildPatient(id, { patientName, patientDOB, patientPHN }) {
  const { family, given } = splitName(patientName);
  return {
    resourceType: 'Patient',
    id,
    identifier: patientPHN
      ? [{ use: 'official', system: PHN_SYSTEM, value: String(patientPHN) }]
      : [],
    name: [{ use: 'official', text: patientName ?? undefined, family, given }],
    ...(patientDOB && { birthDate: patientDOB }),
  };
}

function buildDocumentReference(id, patientRef, docType, ts) {
  const loincCode = LOINC_FOR_TYPE[docType] ?? '34109-9';
  const display   = DISPLAY_FOR_TYPE[docType] ?? 'Document';
  return {
    resourceType: 'DocumentReference',
    id,
    status: 'current',
    // preliminary until a clinician confirms the document is correctly classified
    docStatus: 'preliminary',
    type: {
      coding: [{ system: 'http://loinc.org', code: loincCode, display }],
    },
    subject: patientRef,
    date: ts,
    content: [{
      attachment: {
        contentType: 'application/pdf',
        title: `Inbound fax — ${display}`,
        creation: ts,
      },
    }],
  };
}

function buildServiceRequest(id, patientRef, kf, ts) {
  const isUrgent = /urgent|stat/i.test(kf.urgency ?? '');
  return {
    resourceType: 'ServiceRequest',
    id,
    // draft = AI-extracted, pending clinical review before submission
    status: 'draft',
    intent: 'order',
    priority: isUrgent ? 'urgent' : 'routine',
    code: {
      coding: [{
        system: 'http://snomed.info/sct',
        code:   '3457005',
        display: 'Patient referral',
      }],
    },
    subject: patientRef,
    authoredOn: ts,
    ...(kf.orderingProvider && { requester:   { display: kf.orderingProvider } }),
    ...(kf.referredTo       && { performer:   [{ display: kf.referredTo }]    }),
    ...(kf.referralReason   && { reasonCode:  [{ text: kf.referralReason }]   }),
    ...(kf.clinicalHistory  && { note:        [{ text: kf.clinicalHistory }]  }),
  };
}

function buildObservationEntries(patientRef, kf, ts) {
  const results = Array.isArray(kf.testResults) ? kf.testResults : [];
  return results.map((r) => {
    const id = uuid();
    const hasNumericValue = r.value != null && r.unit;
    return {
      fullUrl: `urn:uuid:${id}`,
      resource: {
        resourceType: 'Observation',
        id,
        // preliminary = AI-extracted, not yet verified by a clinician
        status: 'preliminary',
        category: [{
          coding: [{
            system: 'http://terminology.hl7.org/CodeSystem/observation-category',
            code: 'laboratory',
            display: 'Laboratory',
          }],
        }],
        code: {
          text: r.name ?? 'Unknown test',
          // loinc is optional; AI may or may not supply it — we never fabricate codes
          ...(r.loinc && {
            coding: [{ system: 'http://loinc.org', code: r.loinc, display: r.name }],
          }),
        },
        subject: patientRef,
        effectiveDateTime: ts,
        // Prefer valueQuantity for numeric results with a unit, fall back to valueString
        ...(hasNumericValue
          ? {
              valueQuantity: {
                value:  parseFloat(r.value),
                unit:   r.unit,
                system: 'http://unitsofmeasure.org',
                code:   r.unit,
              },
            }
          : r.value != null
          ? { valueString: String(r.value) }
          : {}),
        ...(r.interpretation && {
          interpretation: [{
            coding: [{
              system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
              code:    r.interpretation,
              display: INTERP_DISPLAY[r.interpretation] ?? r.interpretation,
            }],
          }],
        }),
        ...(r.referenceRange && {
          referenceRange: [{ text: r.referenceRange }],
        }),
      },
    };
  });
}

function buildDiagnosticReport(id, patientRef, obsRefs, kf, ts, category) {
  const isLab = category === 'LAB';
  return {
    resourceType: 'DiagnosticReport',
    id,
    status: 'preliminary',
    category: [{
      coding: [{
        system: 'http://terminology.hl7.org/CodeSystem/v2-0074',
        code:    isLab ? 'LAB' : 'RAD',
        display: isLab ? 'Laboratory' : 'Radiology',
      }],
    }],
    code: {
      coding: isLab
        ? [{ system: 'http://loinc.org', code: '11502-2', display: 'Laboratory report' }]
        : [{ system: 'http://loinc.org', code: '18748-4', display: 'Diagnostic imaging study' }],
      text: kf.reportTitle ?? kf.studyType ?? (isLab ? 'Laboratory Report' : 'Imaging Report'),
    },
    subject: patientRef,
    effectiveDateTime: kf.collectionDate ?? kf.studyDate ?? ts,
    issued: ts,
    ...(kf.orderingProvider && { performer: [{ display: kf.orderingProvider }] }),
    ...(obsRefs.length       && { result: obsRefs }),
    // conclusion holds clinical findings / impression text
    ...((kf.impression || kf.findings) && {
      conclusion: [kf.impression, kf.findings].filter(Boolean).join('\n\n'),
    }),
  };
}

function buildMedicationRequest(id, patientRef, kf, ts) {
  return {
    resourceType: 'MedicationRequest',
    id,
    status: 'draft',
    intent: 'order',
    medicationCodeableConcept: {
      text: [kf.medication, kf.strength].filter(Boolean).join(' ') || 'See original document',
    },
    subject: patientRef,
    authoredOn: ts,
    ...(kf.orderingProvider && { requester: { display: kf.orderingProvider } }),
    ...((kf.dosage || kf.frequency) && {
      dosageInstruction: [{
        text: [kf.dosage, kf.frequency].filter(Boolean).join(', '),
      }],
    }),
    ...(kf.quantity && {
      dispenseRequest: {
        quantity: { value: parseFloat(kf.quantity) || undefined, unit: 'tablet' },
      },
    }),
  };
}

function buildClinicalImpression(id, patientRef, kf, ts) {
  return {
    resourceType: 'ClinicalImpression',
    id,
    status: 'in-progress',
    subject: patientRef,
    date: ts,
    ...(kf.consultant          && { assessor: { display: kf.consultant }               }),
    ...(kf.reasonForConsult    && { description: kf.reasonForConsult                   }),
    ...((kf.assessment || kf.impression) && {
      summary: kf.assessment ?? kf.impression,
    }),
    ...(kf.plan && { note: [{ text: kf.plan }] }),
  };
}

function buildProvenance(id, targetRefs, confidence, ts) {
  return {
    resourceType: 'Provenance',
    id,
    target: targetRefs,
    recorded: ts,
    activity: {
      coding: [{
        system: 'http://terminology.hl7.org/CodeSystem/v3-DataOperation',
        code: 'CREATE', display: 'create',
      }],
    },
    agent: [{
      type: {
        coding: [{
          system: 'http://terminology.hl7.org/CodeSystem/provenance-participant-type',
          code: 'assembler', display: 'Assembler',
        }],
      },
      who: { display: 'FaxBridge AI Extraction (Azure OpenAI GPT-4o)' },
    }],
    entity: [{
      role: 'source',
      what: {
        display: `Inbound fax — AI extraction confidence: ${confidence ?? 'unknown'}%`,
      },
    }],
    extension: [{
      // Local extension recording extraction confidence; replace with a formal
      // StructureDefinition URL in production.
      url: 'http://faxbridge.local/StructureDefinition/ai-extraction-confidence',
      valueInteger: typeof confidence === 'number' ? confidence : 0,
    }],
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * @param {object} extracted  The JSON object returned by POST /api/extract.
 * @returns {object}          A FHIR R4 Bundle of type "collection".
 */
export function buildFhirBundle(extracted) {
  const {
    documentType        = 'unknown',
    documentTypeConfidence,
    keyFields           = {},
  } = extracted;

  const ts        = now();
  const patientId = uuid();
  const patientRef = { reference: `urn:uuid:${patientId}` };
  const entries   = [];

  // 1. Patient — always included
  entries.push({
    fullUrl:  `urn:uuid:${patientId}`,
    resource: buildPatient(patientId, extracted),
  });

  // 2. DocumentReference — always included; preserves provenance of the source fax
  const docRefId = uuid();
  entries.push({
    fullUrl:  `urn:uuid:${docRefId}`,
    resource: buildDocumentReference(docRefId, patientRef, documentType, ts),
  });

  // 3. Clinical resource(s) — shape depends on document type
  switch (documentType) {
    case 'referral': {
      const id = uuid();
      entries.push({ fullUrl: `urn:uuid:${id}`, resource: buildServiceRequest(id, patientRef, keyFields, ts) });
      break;
    }

    case 'lab_result': {
      const obsEntries = buildObservationEntries(patientRef, keyFields, ts);
      entries.push(...obsEntries);
      const drId   = uuid();
      const obsRefs = obsEntries.map((e) => ({ reference: e.fullUrl }));
      entries.push({ fullUrl: `urn:uuid:${drId}`, resource: buildDiagnosticReport(drId, patientRef, obsRefs, keyFields, ts, 'LAB') });
      break;
    }

    case 'imaging_report': {
      const id = uuid();
      entries.push({ fullUrl: `urn:uuid:${id}`, resource: buildDiagnosticReport(id, patientRef, [], keyFields, ts, 'RAD') });
      break;
    }

    case 'prescription': {
      const id = uuid();
      entries.push({ fullUrl: `urn:uuid:${id}`, resource: buildMedicationRequest(id, patientRef, keyFields, ts) });
      break;
    }

    case 'consult_note': {
      const id = uuid();
      entries.push({ fullUrl: `urn:uuid:${id}`, resource: buildClinicalImpression(id, patientRef, keyFields, ts) });
      break;
    }

    // 'unknown': only Patient + DocumentReference + Provenance are generated
  }

  // 4. Provenance — always last; targets every resource added above
  const provId = uuid();
  entries.push({
    fullUrl:  `urn:uuid:${provId}`,
    resource: buildProvenance(
      provId,
      entries.map((e) => ({ reference: e.fullUrl })),
      documentTypeConfidence,
      ts,
    ),
  });

  return {
    resourceType: 'Bundle',
    id:           uuid(),
    meta:         { lastUpdated: ts },
    type:         'collection',
    timestamp:    ts,
    entry:        entries,
  };
}
