export interface ProofFileEntry {
  url: string;
  storagePath?: string;
  name?: string;
  size?: number;
}

export interface ProofExportRow {
  id: string;
  subcustomerId: string;
  subcustomerName: string;
  serviceId: string;
  serviceName: string;
  deliveryDate: string;
  deliveryTime: string;
  proofTimestamp?: string;
  proofType: 'pod' | 'excess_weight';
  imageUrls: string[];
  files?: ProofFileEntry[];
  notes?: string | null;
  uploadedByEmail?: string;
  uploadedByName?: string;
  excessWeightQty?: number | null;
  excessWeightUnitKg?: number | null;
  excessWeightRateIncGst?: number | null;
  excessWeightTotalIncGst?: number | null;
  createdAtMs: number;
}

export interface SubcustomerProofSummary {
  subcustomerId: string;
  subcustomerName: string;
  podCount: number;
  excessWeightCount: number;
  totalSubmissions: number;
  totalExcessWeightQty: number;
  totalExtraKg: number;
  totalExcessChargeIncGst: number;
  dates: string[];
  rows: ProofExportRow[];
}

export function buildSubcustomerSummaries(rows: ProofExportRow[]): SubcustomerProofSummary[] {
  const map = new Map<string, SubcustomerProofSummary>();

  rows.forEach((row) => {
    const key = row.subcustomerId || row.subcustomerName || 'unknown';
    let entry = map.get(key);
    if (!entry) {
      entry = {
        subcustomerId: row.subcustomerId || key,
        subcustomerName: row.subcustomerName || 'Unknown Subcustomer',
        podCount: 0,
        excessWeightCount: 0,
        totalSubmissions: 0,
        totalExcessWeightQty: 0,
        totalExtraKg: 0,
        totalExcessChargeIncGst: 0,
        dates: [],
        rows: [],
      };
      map.set(key, entry);
    }

    entry.totalSubmissions += 1;
    entry.rows.push(row);

    if (row.proofType === 'excess_weight') {
      entry.excessWeightCount += 1;
      const qty = row.excessWeightQty || 0;
      const unitKg = row.excessWeightUnitKg || 16;
      const rate = row.excessWeightRateIncGst || 3.85;
      const total = row.excessWeightTotalIncGst ?? qty * rate;
      entry.totalExcessWeightQty += qty;
      entry.totalExtraKg += qty * unitKg;
      entry.totalExcessChargeIncGst = Number((entry.totalExcessChargeIncGst + total).toFixed(2));
    } else {
      entry.podCount += 1;
    }

    if (row.deliveryDate && !entry.dates.includes(row.deliveryDate)) {
      entry.dates.push(row.deliveryDate);
    }
  });

  return Array.from(map.values())
    .map((s) => ({
      ...s,
      dates: [...s.dates].sort((a, b) => b.localeCompare(a)),
    }))
    .sort((a, b) => a.subcustomerName.localeCompare(b.subcustomerName));
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function triggerCsvDownload(csvContent: string, filename: string): void {
  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function exportDetailedProofsCsv(
  rows: ProofExportRow[],
  filenamePrefix = 'proof-uploads-detailed'
): void {
  const headers = [
    'Subcustomer',
    'Service',
    'Proof Type',
    'Date',
    'Time',
    'Excess Weight Qty',
    'Extra Kg',
    'Total Inc GST (AUD)',
    'Notes',
    'Uploaded By',
    'Image Count',
    'Image URLs',
  ];

  const lines = [headers.map(escapeCsvCell).join(',')];

  rows.forEach((r) => {
    const isExcess = r.proofType === 'excess_weight';
    const qty = isExcess ? r.excessWeightQty || 0 : '';
    const extraKg = isExcess && r.excessWeightQty ? r.excessWeightQty * (r.excessWeightUnitKg || 16) : '';
    const totalAud =
      isExcess && r.excessWeightQty
        ? (r.excessWeightTotalIncGst ?? r.excessWeightQty * (r.excessWeightRateIncGst || 3.85)).toFixed(2)
        : '';

    const rowCells = [
      r.subcustomerName,
      r.serviceName,
      isExcess ? 'Proof of Excess Weight' : 'Proof of Delivery',
      r.deliveryDate || '',
      r.deliveryTime || '',
      qty,
      extraKg,
      totalAud,
      r.notes || '',
      r.uploadedByName || r.uploadedByEmail || '',
      r.imageUrls.length,
      r.imageUrls.join(' | '),
    ];
    lines.push(rowCells.map(escapeCsvCell).join(','));
  });

  const dateStamp = new Date().toISOString().slice(0, 10);
  triggerCsvDownload(lines.join('\r\n'), `${filenamePrefix}-${dateStamp}.csv`);
}

export function exportSubcustomerSummaryCsv(
  summaries: SubcustomerProofSummary[],
  filenamePrefix = 'proof-uploads-by-subcustomer'
): void {
  const headers = [
    'Subcustomer',
    'POD Count',
    'Excess Weight Count',
    'Total Excess Qty',
    'Total Extra Kg',
    'Total Excess Charge Inc GST (AUD)',
    'Dates',
  ];

  const lines = [headers.map(escapeCsvCell).join(',')];

  summaries.forEach((s) => {
    const rowCells = [
      s.subcustomerName,
      s.podCount,
      s.excessWeightCount,
      s.totalExcessWeightQty,
      s.totalExtraKg,
      s.totalExcessChargeIncGst.toFixed(2),
      s.dates.join(' | '),
    ];
    lines.push(rowCells.map(escapeCsvCell).join(','));
  });

  const dateStamp = new Date().toISOString().slice(0, 10);
  triggerCsvDownload(lines.join('\r\n'), `${filenamePrefix}-${dateStamp}.csv`);
}
