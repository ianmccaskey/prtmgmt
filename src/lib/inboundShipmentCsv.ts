/**
 * CSV import of inbound (factory → warehouse) shipments.
 *
 * File shape: ONE ROW PER LINE ITEM. Rows that share a Reference Number
 * become one shipment. Shipment-level columns (factory, mode, dates, …)
 * only need filling on the shipment's first row; later rows may leave them
 * blank or repeat the same value, but a DIFFERENT value is an error.
 *
 * Everything is matched by name, the way people write it, never by id:
 * factory and warehouse by name, product by SKU, batch by batch number
 * (within that SKU), receive address by its label (blank = the warehouse's
 * main address). Matching ignores case and extra spaces.
 *
 * This module is pure (no React, no data hooks) so the parse/validate
 * rules can be exercised on their own. The importInboundShipment action
 * re-checks the ids it is handed and writes each shipment in one statement.
 */

// ── Columns (single source for the template, the header map and the help) ─

export type ColumnKey =
  | 'reference' | 'factory' | 'mode' | 'freightForwarder' | 'tracking'
  | 'departure' | 'arrival' | 'customs' | 'hts' | 'declaredValue' | 'notes'
  | 'sku' | 'batch' | 'warehouse' | 'receiveAddress' | 'quantity' | 'lineArrival';

export type ColumnSpec = {
  key: ColumnKey;
  header: string;
  required: boolean;
  level: 'shipment' | 'line';
  help: string;
  /** Other spellings accepted in a header row (normalized like headers). */
  aliases?: string[];
};

export const IMPORT_COLUMNS: ColumnSpec[] = [
  { key: 'reference', header: 'Reference Number', required: true, level: 'shipment',
    help: 'Groups rows into one shipment. Must not already exist in the app.',
    aliases: ['reference', 'ref', 'shipment reference'] },
  { key: 'factory', header: 'Factory', required: true, level: 'shipment',
    help: 'Factory name as it appears in the app.', aliases: ['factory name'] },
  { key: 'mode', header: 'Mode', required: true, level: 'shipment',
    help: 'air, ocean or express_courier.', aliases: ['shipping mode'] },
  { key: 'freightForwarder', header: 'Freight Forwarder', required: false, level: 'shipment',
    help: 'Forwarder company name.', aliases: ['forwarder'] },
  { key: 'tracking', header: 'Tracking Number', required: false, level: 'shipment',
    help: 'Carrier tracking number. In Excel, format this column as Text.',
    aliases: ['tracking', 'tracking no'] },
  { key: 'departure', header: 'Departure Date', required: false, level: 'shipment',
    help: 'YYYY-MM-DD (M/D/YYYY also accepted).', aliases: ['departure'] },
  { key: 'arrival', header: 'Estimated Arrival', required: false, level: 'shipment',
    help: 'YYYY-MM-DD (M/D/YYYY also accepted).', aliases: ['arrival date', 'eta'] },
  { key: 'customs', header: 'Customs Status', required: false, level: 'shipment',
    help: 'pending, cleared or held. Blank for none.', aliases: ['customs'] },
  { key: 'hts', header: 'HTS Code', required: false, level: 'shipment',
    help: 'e.g. 2937.19', aliases: ['hts'] },
  { key: 'declaredValue', header: 'Declared Value (USD)', required: false, level: 'shipment',
    help: 'Number; $ and commas are fine.', aliases: ['declared value'] },
  { key: 'notes', header: 'Notes', required: false, level: 'shipment',
    help: 'Internal notes.' },
  { key: 'sku', header: 'SKU', required: true, level: 'line',
    help: 'Product SKU as it appears in the app.', aliases: ['product sku'] },
  { key: 'batch', header: 'Batch Number', required: true, level: 'line',
    help: 'An existing batch of that SKU (create it on the Batches page first).',
    aliases: ['batch', 'lot', 'lot number'] },
  { key: 'warehouse', header: 'Destination Warehouse', required: true, level: 'line',
    help: 'Active warehouse name.', aliases: ['warehouse', 'destination warehouse id'] },
  { key: 'receiveAddress', header: 'Receive Address', required: false, level: 'line',
    help: "That warehouse's receive-address label. Blank = its main address.",
    aliases: ['receive address label'] },
  { key: 'lineArrival', header: 'Line Expected Arrival', required: false, level: 'line',
    help: "Optional per-line override of the shipment's arrival date.",
    aliases: ['line arrival', 'expected arrival date'] },
  // Quantity stays LAST. Excel and LibreOffice drop trailing EMPTY cells on
  // longer files, so rows may legitimately be shorter than the header; a
  // required last column means a valid row is always full width, and an
  // unquoted "1,000" there always shows up as one cell too many (refused).
  { key: 'quantity', header: 'Quantity', required: true, level: 'line',
    help: 'Whole number of units shipped on this line. Keep this as the LAST column.',
    aliases: ['qty', 'quantity shipped'] },
];

/** Hard limits — a file past these is refused before any matching runs. */
export const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

// ── CSV parsing (RFC 4180: quoted fields, "" escapes, CRLF/LF, BOM) ──────

export type CsvRecord = { line: number; cells: string[] };

/**
 * Split CSV text into records. Each record carries the 1-based line number
 * it starts on, so errors can point at the row a spreadsheet shows (a
 * quoted cell with a line break inside spans several text lines).
 */
export function parseCsv(input: string): { records: CsvRecord[]; error?: string } {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let inQuotes = false;
  let afterQuote = false; // just closed a quoted cell: only , or a line break may follow
  let line = 1;
  let recordLine = 1;
  let quoteStartLine = 1;
  let i = 0;
  const endCell = () => { cells.push(cell); cell = ''; };
  const endRecord = () => {
    endCell();
    records.push({ line: recordLine, cells });
    cells = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        inQuotes = false; afterQuote = true; i++; continue;
      }
      if (ch === '\r' && text[i + 1] === '\n') { i++; continue; } // keep line breaks as \n
      if (ch === '\n') line++;
      cell += ch; i++; continue;
    }
    if (afterQuote && ch !== ',' && ch !== '\r' && ch !== '\n') {
      return {
        records,
        error: `Line ${line}: there is text after a closing quote. A quote inside a quoted cell must be doubled ("").`,
      };
    }
    afterQuote = false;
    if (ch === '"' && cell === '') { inQuotes = true; quoteStartLine = line; i++; continue; }
    if (ch === ',') { endCell(); i++; continue; }
    if (ch === '\r' || ch === '\n') {
      endRecord();
      if (ch === '\r' && text[i + 1] === '\n') i++;
      i++; line++; recordLine = line;
      continue;
    }
    cell += ch; i++;
  }
  if (inQuotes) {
    return { records, error: `Line ${quoteStartLine}: a quoted cell is never closed (missing ").` };
  }
  // Last record when the file doesn't end in a newline.
  if (cell !== '' || cells.length > 0) endRecord();
  return { records };
}

/** CSV-escape one cell. */
export function csvCell(v: string | number | null | undefined): string {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ── Normalizers ──────────────────────────────────────────────────────────

/** Header form: lowercase letters/digits only ("Declared Value (USD)" → "declaredvalueusd"). */
const headerKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Name-matching form: trimmed, single-spaced, lowercase. */
export const nameKey = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Reference numbers are also compared by importInboundShipment's SQL, so
 * their rule is spelled out exactly instead of leaning on \s / [[:space:]]
 * and toLowerCase / lower(), which differ by engine and database locale:
 * tab, LF, VT, FF, CR and no-break space count as spaces, runs collapse
 * to one, ends are trimmed, and only A–Z fold to lowercase. The SQL
 * mirrors this with translate() — keep the two in step.
 */
const REF_SPACE = /[ \t\n\v\f\r\xa0]+/g;
export const referenceText = (s: string) => s.replace(REF_SPACE, ' ').replace(/^ +| +$/g, '');
export const referenceKey = (s: string) => referenceText(s).replace(/[A-Z]/g, c => c.toLowerCase());

const COLUMN_BY_HEADER: Map<string, ColumnKey> = (() => {
  const m = new Map<string, ColumnKey>();
  for (const c of IMPORT_COLUMNS) {
    m.set(headerKey(c.header), c.key);
    for (const a of c.aliases ?? []) m.set(headerKey(a), c.key);
  }
  return m;
})();

const MODES: Record<string, string> = {
  air: 'air', ocean: 'ocean', sea: 'ocean',
  express_courier: 'express_courier', express: 'express_courier', courier: 'express_courier',
};
export const MODE_LABELS: Record<string, string> = {
  air: 'Air', ocean: 'Ocean', express_courier: 'Express Courier',
};
const CUSTOMS = new Set(['pending', 'cleared', 'held']);

function daysInMonth(y: number, m: number) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

/**
 * A DATE cell → 'YYYY-MM-DD', '' for blank, or null when unreadable.
 * Accepts ISO and the M/D/YYYY (or M/D/YY) form Excel rewrites ISO dates
 * into when a CSV is opened and re-saved on a US-locale machine.
 */
export function parseDateCell(raw: string): string | null {
  const s = raw.trim();
  if (!s) return '';
  let y: number, m: number, d: number;
  let mt = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (mt) { y = +mt[1]; m = +mt[2]; d = +mt[3]; }
  else {
    mt = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (!mt) return null;
    m = +mt[1]; d = +mt[2]; y = mt[3].length === 2 ? 2000 + +mt[3] : +mt[3];
  }
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Plain digits, or digits grouped in threes by commas (1,000 / 12,500). */
const WHOLE_NUMBER = /^(\d+|\d{1,3}(,\d{3})+)$/;
/** WHOLE_NUMBER with optional decimals (12,500.00 / 0.5). */
const MONEY = /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/;

/** Excel shows long digit strings as 1.23457E+11 and SAVES them that way. */
const looksScientific = (s: string) => /^\d+(\.\d+)?e\+?\d+$/i.test(s.trim());

// ── Lookups (what the app already knows) ─────────────────────────────────

export type ImportLookups = {
  factories: { id: number; name: string }[];
  products: { id: number; sku: string }[];
  batches: { id: number; batch_number: string; product_id: number }[];
  warehouses: { id: number; name: string; is_active: boolean }[];
  receiveAddresses: { id: number; warehouse_id: number; label: string; is_active: boolean }[];
  /** Reference numbers already in shipments_inbound. */
  existingReferences: string[];
};

// ── Plan (the validated result the dialog previews and imports) ──────────

export type PlannedLine = {
  row: number;
  sku: string;
  product_id: number;
  batch_number: string;
  batch_id: number;
  warehouse_name: string;
  destination_warehouse_id: number;
  receive_address_label: string | null;
  receive_address_id: number | null;
  quantity_shipped: number;
  expected_arrival_date: string | null;
};

export type PlannedShipment = {
  reference_number: string;
  rows: number[];
  factory_id: number | null;
  factory_name: string;
  mode: string;
  freight_forwarder: string | null;
  tracking_number: string | null;
  departure_date: string | null;
  arrival_date: string | null;
  customs_status: string | null;
  hts_code: string | null;
  declared_value: number | null;
  notes: string | null;
  lines: PlannedLine[];
  /** Reference already exists in the app — skipped, not imported. */
  exists: boolean;
  /** "Row N: …" messages; any error blocks the whole import. */
  errors: string[];
};

export type ImportPlan = {
  shipments: PlannedShipment[];
  /** Problems not tied to one shipment (missing columns, unreadable rows). */
  fileErrors: string[];
  /** Columns in the file this importer doesn't use (shown, not an error). */
  ignoredColumns: string[];
  dataRows: number;
  errorCount: number;
};

const SHIPMENT_FIELDS: { key: ColumnKey; label: string }[] = [
  { key: 'factory', label: 'Factory' }, { key: 'mode', label: 'Mode' },
  { key: 'freightForwarder', label: 'Freight Forwarder' }, { key: 'tracking', label: 'Tracking Number' },
  { key: 'departure', label: 'Departure Date' }, { key: 'arrival', label: 'Estimated Arrival' },
  { key: 'customs', label: 'Customs Status' }, { key: 'hts', label: 'HTS Code' },
  { key: 'declaredValue', label: 'Declared Value (USD)' }, { key: 'notes', label: 'Notes' },
];

function listNames(names: string[], max = 8): string {
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown}, … (${names.length - max} more)` : shown;
}

/**
 * Parse + validate a whole file against what the app knows. Never throws;
 * every problem comes back as a message. The import may run only when
 * errorCount is 0.
 */
export function buildImportPlan(text: string, lk: ImportLookups): ImportPlan {
  const plan: ImportPlan = { shipments: [], fileErrors: [], ignoredColumns: [], dataRows: 0, errorCount: 0 };
  const finish = () => {
    plan.errorCount = plan.fileErrors.length + plan.shipments.reduce((n, s) => n + s.errors.length, 0);
    return plan;
  };

  const { records, error } = parseCsv(text);
  if (error) { plan.fileErrors.push(error); return finish(); }
  const nonBlank = records.filter(r => r.cells.some(c => c.trim() !== ''));
  if (nonBlank.length === 0) { plan.fileErrors.push('The file is empty.'); return finish(); }

  // Header row → column index per key.
  const [headerRec, ...dataRecs] = nonBlank;
  const idx = new Map<ColumnKey, number>();
  headerRec.cells.forEach((h, i) => {
    if (!h.trim()) return;
    const key = COLUMN_BY_HEADER.get(headerKey(h));
    if (!key) { plan.ignoredColumns.push(h.trim()); return; }
    if (idx.has(key)) {
      const spec = IMPORT_COLUMNS.find(c => c.key === key)!;
      plan.fileErrors.push(`The "${spec.header}" column appears more than once.`);
      return;
    }
    idx.set(key, i);
  });
  const missing = IMPORT_COLUMNS.filter(c => c.required && !idx.has(c.key)).map(c => `"${c.header}"`);
  if (missing.length) {
    plan.fileErrors.push(
      `Missing required column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. ` +
      'Start from the template so the header row matches.',
    );
    return finish();
  }
  if (plan.fileErrors.length) return finish();

  // Quantity must be the LAST named column. It is required, so in every
  // valid row the row's last value sits in the Quantity column; an
  // unquoted comma anywhere in the row (1,000 in Quantity, 12,500.00 in
  // Declared Value, "a, b" in Notes) shifts that value one cell further
  // right — into a column after Quantity, which the row check below
  // refuses. A named or unknown column after Quantity would give the
  // shifted value somewhere to hide, so such a header is refused. (Rows
  // may still be SHORTER than the header: Excel and LibreOffice drop
  // trailing empty cells on longer files.)
  const qIdx = idx.get('quantity')!;
  const lastNamed = headerRec.cells.reduce((last, h, i) => (h.trim() ? i : last), -1);
  if (qIdx !== lastNamed) {
    const after = headerRec.cells.slice(qIdx + 1).map(h => h.trim()).filter(Boolean);
    plan.fileErrors.push(
      `Quantity must be the last column — move it after ${after.map(h => `"${h}"`).join(', ')}. ` +
      '(With Quantity last, a number typed with a comma but no quotes, like 1,000, is caught instead of read as 1.)',
    );
    return finish();
  }

  plan.dataRows = dataRecs.length;
  if (dataRecs.length === 0) { plan.fileErrors.push('The file has a header row but no shipment rows.'); return finish(); }
  if (dataRecs.length > MAX_IMPORT_ROWS) {
    plan.fileErrors.push(`The file has ${dataRecs.length} rows; split it into files of at most ${MAX_IMPORT_ROWS}.`);
    return finish();
  }

  // Lookup maps (name-keyed, every match kept so a shared name is caught
  // as ambiguous instead of silently resolving to one of them).
  const groupBy = <T,>(items: T[], key: (t: T) => string) => {
    const m = new Map<string, T[]>();
    for (const it of items) { const k = key(it); m.set(k, [...(m.get(k) ?? []), it]); }
    return m;
  };
  const factoryMatches = groupBy(lk.factories, f => nameKey(String(f.name ?? '')));
  const skuMatches = groupBy(lk.products, p => nameKey(String(p.sku ?? '')));
  const skuById = new Map(lk.products.map(p => [Number(p.id), String(p.sku)]));
  const warehouseMatches = groupBy(lk.warehouses, w => nameKey(String(w.name ?? '')));
  const activeWarehouseNames = lk.warehouses.filter(w => w.is_active).map(w => w.name);
  const existing = new Set(lk.existingReferences.map(referenceKey));

  const cellOf = (rec: CsvRecord, key: ColumnKey) => {
    const i = idx.get(key);
    return i === undefined ? '' : (rec.cells[i] ?? '').trim();
  };

  const byRef = new Map<string, PlannedShipment>();
  // First non-blank value of each shipment-level field + the row it came from.
  const firstSeen = new Map<string, Map<ColumnKey, { value: string; row: number }>>();

  for (const rec of dataRecs) {
    const row = rec.line;
    // A value after the Quantity column means an unquoted comma split a
    // cell somewhere in this row (see the Quantity-last rule above).
    const stray = rec.cells.slice(qIdx + 1).find(c => c.trim() !== '');
    if (stray !== undefined) {
      plan.fileErrors.push(
        `Row ${row}: has a value ("${stray.trim()}") after the Quantity column, so a comma split one of its cells. ` +
        'A value containing a comma (like 1,000 or 12,500.00) must be in double quotes.',
      );
      continue;
    }
    const reference = cellOf(rec, 'reference');
    if (!reference) {
      plan.fileErrors.push(`Row ${row}: Reference Number is blank — every row needs one (it groups rows into shipments).`);
      continue;
    }
    const refKey = referenceKey(reference);
    let s = byRef.get(refKey);
    if (!s) {
      s = {
        reference_number: referenceText(reference), rows: [], factory_id: null, factory_name: '',
        mode: '', freight_forwarder: null, tracking_number: null, departure_date: null, arrival_date: null,
        customs_status: null, hts_code: null, declared_value: null, notes: null, lines: [],
        exists: existing.has(refKey), errors: [],
      };
      if (/^example/i.test(reference)) {
        s.errors.push(`Row ${row}: "${reference}" is the template's example — replace the example rows with your shipments.`);
      }
      if (reference.length > 100) s.errors.push(`Row ${row}: Reference Number is longer than 100 characters.`);
      byRef.set(refKey, s);
      firstSeen.set(refKey, new Map());
    }
    s.rows.push(row);
    const seen = firstSeen.get(refKey)!;

    // Shipment-level fields: first non-blank wins; a different later value is an error.
    for (const f of SHIPMENT_FIELDS) {
      const v = cellOf(rec, f.key);
      if (!v) continue;
      const prev = seen.get(f.key);
      if (!prev) { seen.set(f.key, { value: v, row }); continue; }
      if (nameKey(prev.value) !== nameKey(v)) {
        s.errors.push(`Row ${row}: ${f.label} "${v}" differs from "${prev.value}" on row ${prev.row} — a shipment has one ${f.label}.`);
      }
    }

    // Line fields.
    const sku = cellOf(rec, 'sku');
    const batchNo = cellOf(rec, 'batch');
    const whName = cellOf(rec, 'warehouse');
    const addrLabel = cellOf(rec, 'receiveAddress');
    const qtyRaw = cellOf(rec, 'quantity');
    const lineArrRaw = cellOf(rec, 'lineArrival');
    const rowErrors: string[] = [];

    let product: ImportLookups['products'][number] | undefined;
    if (!sku) rowErrors.push('SKU is blank.');
    else {
      const hits = skuMatches.get(nameKey(sku)) ?? [];
      if (hits.length === 0) rowErrors.push(`SKU "${sku}" isn't in the app.`);
      else if (hits.length > 1) rowErrors.push(`SKU "${sku}" matches ${hits.length} products — fix the duplicate SKU first.`);
      else product = hits[0];
    }

    let batchId: number | null = null;
    if (!batchNo) rowErrors.push('Batch Number is blank.');
    else if (product) {
      const bk = nameKey(batchNo);
      const sameNumber = lk.batches.filter(b => nameKey(String(b.batch_number ?? '')) === bk);
      const mine = sameNumber.filter(b => Number(b.product_id) === Number(product!.id));
      if (mine.length === 1) batchId = Number(mine[0].id);
      else if (mine.length > 1) rowErrors.push(`Batch "${batchNo}" exists ${mine.length} times for SKU ${product.sku} — fix the duplicate batch first.`);
      else if (sameNumber.length > 0) {
        const owners = Array.from(new Set(sameNumber.map(b => skuById.get(Number(b.product_id)) ?? `product #${b.product_id}`)));
        rowErrors.push(`Batch "${batchNo}" belongs to SKU ${owners.join(', ')}, not ${product.sku}.`);
      } else {
        rowErrors.push(`Batch "${batchNo}" doesn't exist for SKU ${product.sku} — create it on the Batches page first.`);
      }
    }

    let warehouse: ImportLookups['warehouses'][number] | undefined;
    if (!whName) rowErrors.push('Destination Warehouse is blank.');
    else {
      const hits = warehouseMatches.get(nameKey(whName)) ?? [];
      const active = hits.filter(w => w.is_active);
      if (hits.length === 0) rowErrors.push(`Warehouse "${whName}" isn't in the app. Warehouses: ${listNames(activeWarehouseNames) || 'none'}.`);
      else if (active.length > 1) rowErrors.push(`Warehouse "${whName}" matches ${active.length} active warehouses — rename one first.`);
      else if (active.length === 0) rowErrors.push(`Warehouse "${hits[0].name}" is inactive.`);
      else warehouse = active[0];
    }

    let addressId: number | null = null;
    let addressLabel: string | null = null;
    // Blank is the ONLY way to say "main address": a label such as
    // "Main PMB" exists, so a "main" shortcut could silently misroute.
    if (addrLabel && warehouse) {
      const options = lk.receiveAddresses.filter(a => Number(a.warehouse_id) === Number(warehouse!.id) && a.is_active);
      const hits = options.filter(a => nameKey(String(a.label ?? '')) === nameKey(addrLabel));
      if (hits.length === 1) { addressId = Number(hits[0].id); addressLabel = hits[0].label; }
      else if (hits.length > 1) rowErrors.push(`Receive address "${addrLabel}" matches ${hits.length} addresses at ${warehouse.name}.`);
      else rowErrors.push(
        options.length
          ? `Receive address "${addrLabel}" isn't one of ${warehouse.name}'s: ${listNames(options.map(a => a.label))}. Leave it blank for the main address.`
          : `${warehouse.name} has no receive addresses — leave Receive Address blank to use its main address.`,
      );
    }

    let qty = 0;
    // Commas only as thousands grouping: "1,5" must not become 15.
    const qtyClean = WHOLE_NUMBER.test(qtyRaw) ? qtyRaw.replace(/,/g, '') : '';
    if (!qtyRaw) rowErrors.push('Quantity is blank.');
    else if (!qtyClean || Number(qtyClean) < 1) rowErrors.push(`Quantity "${qtyRaw}" must be a whole number of at least 1 (commas only as thousands separators, like 1,000).`);
    else if (Number(qtyClean) > 1_000_000) rowErrors.push(`Quantity "${qtyRaw}" is over 1,000,000 — check the number.`);
    else qty = Number(qtyClean);

    const lineArr = parseDateCell(lineArrRaw);
    if (lineArr === null) rowErrors.push(`Line Expected Arrival "${lineArrRaw}" isn't a date — use YYYY-MM-DD.`);

    for (const e of rowErrors) s.errors.push(`Row ${row}: ${e}`);
    if (rowErrors.length === 0 && product && batchId != null && warehouse) {
      s.lines.push({
        row, sku: String(product.sku), product_id: Number(product.id),
        batch_number: batchNo, batch_id: batchId,
        warehouse_name: warehouse.name, destination_warehouse_id: Number(warehouse.id),
        receive_address_label: addressLabel, receive_address_id: addressId,
        quantity_shipped: qty, expected_arrival_date: lineArr || null,
      });
    }
  }

  // Resolve each shipment's header fields once all its rows are in.
  for (const [refKey, s] of byRef) {
    const seen = firstSeen.get(refKey)!;
    const get = (k: ColumnKey) => seen.get(k);
    const at = (k: ColumnKey) => `Row ${get(k)?.row ?? s.rows[0]}`;

    const factory = get('factory');
    if (!factory) s.errors.push(`Row ${s.rows[0]}: Factory is blank for shipment ${s.reference_number}.`);
    else {
      const hits = factoryMatches.get(nameKey(factory.value)) ?? [];
      if (hits.length === 1) { s.factory_id = Number(hits[0].id); s.factory_name = hits[0].name; }
      else if (hits.length > 1) s.errors.push(`${at('factory')}: Factory "${factory.value}" matches ${hits.length} factories — rename one first.`);
      else s.errors.push(`${at('factory')}: Factory "${factory.value}" isn't in the app. Factories: ${listNames(lk.factories.map(x => x.name)) || 'none'}.`);
    }

    const mode = get('mode');
    if (!mode) s.errors.push(`Row ${s.rows[0]}: Mode is blank for shipment ${s.reference_number}.`);
    else {
      const m = MODES[nameKey(mode.value).replace(/[\s-]+/g, '_')];
      if (m) s.mode = m;
      else s.errors.push(`${at('mode')}: Mode "${mode.value}" must be air, ocean or express_courier.`);
    }

    const tracking = get('tracking')?.value ?? '';
    if (tracking && looksScientific(tracking)) {
      s.errors.push(`${at('tracking')}: Tracking Number "${tracking}" was turned into scientific notation by Excel — format the column as Text and re-type the number.`);
    } else s.tracking_number = tracking || null;

    for (const [k, label, field] of [
      ['departure', 'Departure Date', 'departure_date'],
      ['arrival', 'Estimated Arrival', 'arrival_date'],
    ] as const) {
      const raw = get(k)?.value ?? '';
      const d = parseDateCell(raw);
      if (d === null) s.errors.push(`${at(k)}: ${label} "${raw}" isn't a date — use YYYY-MM-DD.`);
      else s[field] = d || null;
    }
    if (s.departure_date && s.arrival_date && s.arrival_date < s.departure_date) {
      s.errors.push(`${at('arrival')}: Estimated Arrival ${s.arrival_date} is before Departure Date ${s.departure_date}.`);
    }

    const customs = get('customs')?.value ?? '';
    const ck = nameKey(customs);
    if (ck && ck !== 'none') {
      if (CUSTOMS.has(ck)) s.customs_status = ck;
      else s.errors.push(`${at('customs')}: Customs Status "${customs}" must be pending, cleared or held (or blank).`);
    }

    const dvRaw = (get('declaredValue')?.value ?? '').replace(/^\$\s*/, '');
    if (dvRaw) {
      // Commas only as thousands grouping ("12,50" must not become 1250).
      const dv = MONEY.test(dvRaw) ? dvRaw.replace(/,/g, '') : '';
      // Rounded to cents BEFORE the range check: 99999999.999 rounds to
      // 100000000, which NUMERIC(10,2) can't hold.
      const n = Math.round(Number(dv) * 100) / 100;
      if (!dv || !Number.isFinite(n)) s.errors.push(`${at('declaredValue')}: Declared Value "${get('declaredValue')!.value}" isn't a number (commas only as thousands separators, like 12,500.00).`);
      else if (n > 99_999_999.99) s.errors.push(`${at('declaredValue')}: Declared Value is too large (max 99,999,999.99).`);
      else s.declared_value = n;
    }

    s.freight_forwarder = get('freightForwarder')?.value || null;
    s.hts_code = get('hts')?.value || null;
    s.notes = get('notes')?.value || null;
  }

  // Row-level and shipment-level checks ran in two passes; list in row order.
  const rowOf = (e: string) => Number(e.match(/^Row (\d+)/)?.[1] ?? 0);
  for (const s of byRef.values()) s.errors.sort((a, b) => rowOf(a) - rowOf(b));

  plan.shipments = Array.from(byRef.values());
  return finish();
}

/** The one JSON parameter importInboundShipment takes. */
export function shipmentPayload(s: PlannedShipment): string {
  return JSON.stringify({
    reference_number: s.reference_number,
    factory_id: s.factory_id,
    mode: s.mode,
    freight_forwarder: s.freight_forwarder,
    tracking_number: s.tracking_number,
    departure_date: s.departure_date,
    arrival_date: s.arrival_date,
    customs_status: s.customs_status,
    hts_code: s.hts_code,
    declared_value: s.declared_value,
    notes: s.notes,
    lines: s.lines.map((l, i) => ({
      line_no: i + 1,
      product_id: l.product_id,
      batch_id: l.batch_id,
      destination_warehouse_id: l.destination_warehouse_id,
      receive_address_id: l.receive_address_id,
      quantity_shipped: l.quantity_shipped,
      expected_arrival_date: l.expected_arrival_date,
    })),
  });
}

// ── Template ─────────────────────────────────────────────────────────────

export type TemplateExample = {
  factory: string; sku1: string; batch1: string; sku2: string; batch2: string;
  warehouse1: string; warehouse2: string; receiveAddress: string;
};

/** Placeholders used when the app's own names aren't available. */
export const GENERIC_TEMPLATE_EXAMPLE: TemplateExample = {
  factory: 'Your Factory Name', sku1: 'SKU-A', batch1: 'BATCH-A-001', sku2: 'SKU-B', batch2: 'BATCH-B-001',
  warehouse1: 'Your Warehouse Name', warehouse2: 'Another Warehouse Name', receiveAddress: '',
};

/**
 * Header row + example rows: EXAMPLE-001 is a two-line shipment whose
 * second row leaves the shipment columns blank; EXAMPLE-002 is a second
 * shipment. References starting "EXAMPLE" are refused on import, so an
 * unedited template can't create anything.
 */
export function templateCsv(ex: TemplateExample = GENERIC_TEMPLATE_EXAMPLE): string {
  // Keyed by column so the cells always follow IMPORT_COLUMNS' order.
  const examples: Partial<Record<ColumnKey, string>>[] = [
    { reference: 'EXAMPLE-001', factory: ex.factory, mode: 'air', freightForwarder: 'Example Freight Co',
      tracking: '1Z999AA10123456784', departure: '2026-12-01', arrival: '2026-12-10', customs: 'pending',
      hts: '2937.19', declaredValue: '12500.00', notes: 'Replace these example rows with your shipments',
      sku: ex.sku1, batch: ex.batch1, warehouse: ex.warehouse1, quantity: '200' },
    { reference: 'EXAMPLE-001', sku: ex.sku2, batch: ex.batch2, warehouse: ex.warehouse1,
      receiveAddress: ex.receiveAddress, lineArrival: '2026-12-12', quantity: '150' },
    { reference: 'EXAMPLE-002', factory: ex.factory, mode: 'ocean', departure: '2026-12-05', arrival: '2027-01-20',
      sku: ex.sku1, batch: ex.batch1, warehouse: ex.warehouse2, quantity: '500' },
  ];
  const rows = [
    IMPORT_COLUMNS.map(c => c.header),
    ...examples.map(e => IMPORT_COLUMNS.map(c => e[c.key] ?? '')),
  ];
  return rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
