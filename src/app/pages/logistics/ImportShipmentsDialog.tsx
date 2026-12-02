import React, { useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { rows as asRows } from '@/lib/rows';
import { dbText } from '@/lib/dbText';
import { useLoadAction, useMutateAction } from '@/lib/data';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Loader2, Upload, XCircle } from 'lucide-react';
import listInboundImportLookups from '@/actions/logistics/listInboundImportLookups';
import importInboundShipment from '@/actions/logistics/importInboundShipment';
import {
  IMPORT_COLUMNS, MAX_IMPORT_BYTES, MODE_LABELS, GENERIC_TEMPLATE_EXAMPLE,
  buildImportPlan, referenceKey, shipmentPayload, templateCsv,
  type ImportLookups, type PlannedShipment, type TemplateExample,
} from '@/lib/inboundShipmentCsv';

const TEMPLATE_FILENAME = 'inbound-shipments-template.csv';
const MAX_ERRORS_SHOWN = 100;

/** listInboundImportLookups row; text is '#'-guarded (read via dbText). */
type LookupRow = { kind: string; id: number; parent_id: number | null; text: unknown; is_active: unknown };
/**
 * 'unconfirmed': the call failed or returned nothing, so the write may or
 * may not have committed (a lost response looks the same as a failure).
 * The dialog re-reads the references afterwards; one that now exists
 * becomes 'exists_after_error' (shown with a link to check it).
 */
type Outcome = 'created' | 'duplicate' | 'invalid' | 'unconfirmed' | 'exists_after_error';
type ImportResult = { reference: string; outcome: Outcome; shipmentId?: number; lines?: number; message?: string };

const OUTCOME_TEXT: Record<'duplicate' | 'invalid' | 'unconfirmed', string> = {
  duplicate: 'Skipped — this reference already exists (imported earlier?).',
  invalid: "Not imported — the app's data changed since the preview (a factory, batch, warehouse or receive address no longer matches). Choose the file again to re-check.",
  unconfirmed: "Not imported, as far as the app can tell. Importing the same file again is safe — anything that was created is skipped.",
};

/**
 * Decode an uploaded CSV. Excel's "CSV UTF-8" is UTF-8 (with a BOM that
 * parseCsv strips); its plain "CSV" is Windows-1252, which shows up as
 * U+FFFD replacement characters under a UTF-8 decode — re-decode then.
 */
async function readCsvFile(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 4));
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    throw new Error('This is an Excel workbook, not a CSV. In Excel use File → Save As → "CSV UTF-8 (Comma delimited)" and choose that file.');
  }
  const utf8 = new TextDecoder('utf-8').decode(buf);
  return utf8.includes('�') ? new TextDecoder('windows-1252').decode(buf) : utf8;
}

function downloadText(filename: string, text: string) {
  // BOM so Excel opens non-ASCII names (e.g. accented factory names) correctly.
  const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** Called once after an import that created at least one shipment. */
  onImported: () => void;
}

export function ImportShipmentsDialog({ open, onClose, onImported }: Props) {
  const navigate = useNavigate();
  const fileInput = useRef<HTMLInputElement>(null);
  const importLock = useRef(false);
  // Bumped on every file pick and reset: a read only lands if no newer
  // pick or reset happened while it was in flight (an older, slower read
  // must never put file A's rows under file B's name).
  const readToken = useRef(0);
  const [fileName, setFileName] = useState('');
  const [fileText, setFileText] = useState<string | null>(null);
  const [fileError, setFileError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [results, setResults] = useState<ImportResult[] | null>(null);

  // Mounted per opening (LogisticsPage renders this conditionally), so each
  // opening reads fresh names — including which references already exist.
  const [lookupRows, lookupsLoading, lookupsErr] = useLoadAction(listInboundImportLookups, [], {});
  const [importOne] = useMutateAction(importInboundShipment);
  // Same read, run on demand after an unconfirmed write (see runImport).
  const [recheckLookups] = useMutateAction(listInboundImportLookups);
  const lookupsFailed = !!lookupsErr;

  const lookups: ImportLookups | null = useMemo(() => {
    if (lookupsLoading || lookupsFailed) return null;
    const all = asRows<LookupRow>(lookupRows);
    const of = (kind: string) => all.filter(r => r.kind === kind);
    const text = (r: LookupRow) => dbText(r.text);
    const active = (r: LookupRow) => !!r.is_active && String(r.is_active) !== 'false';
    return {
      factories: of('factory').map(r => ({ id: Number(r.id), name: text(r) })),
      products: of('product').map(r => ({ id: Number(r.id), sku: text(r) })),
      batches: of('batch').map(r => ({ id: Number(r.id), batch_number: text(r), product_id: Number(r.parent_id) })),
      warehouses: of('warehouse').map(r => ({ id: Number(r.id), name: text(r), is_active: active(r) })),
      receiveAddresses: of('address').map(r => ({
        id: Number(r.id), warehouse_id: Number(r.parent_id), label: text(r), is_active: active(r),
      })),
      existingReferences: of('reference').map(text),
    };
  }, [lookupsLoading, lookupsFailed, lookupRows]);

  const plan = useMemo(
    () => (fileText != null && lookups ? buildImportPlan(fileText, lookups) : null),
    [fileText, lookups],
  );

  const ready = plan ? plan.shipments.filter(s => !s.exists) : [];
  const skipped = plan ? plan.shipments.filter(s => s.exists) : [];
  const canImport = !!plan && plan.errorCount === 0 && ready.length > 0 && !importing;

  // The app's real names in the template's example rows, so the expected
  // spelling of each column is visible. Falls back to placeholders.
  const templateExample = (): TemplateExample => {
    if (!lookups) return GENERIC_TEMPLATE_EXAMPLE;
    const withBatches = lookups.products
      .map(p => ({ p, b: lookups.batches.find(b => Number(b.product_id) === Number(p.id)) }))
      .filter((x): x is { p: ImportLookups['products'][number]; b: ImportLookups['batches'][number] } => !!x.b);
    const activeWh = lookups.warehouses.filter(w => w.is_active);
    const wh1 = activeWh[0];
    const addr = wh1 && lookups.receiveAddresses.find(a => Number(a.warehouse_id) === Number(wh1.id) && a.is_active);
    const g = GENERIC_TEMPLATE_EXAMPLE;
    const first = withBatches[0];
    const second = withBatches[1] ?? first;
    return {
      factory: lookups.factories[0]?.name ?? g.factory,
      sku1: first ? String(first.p.sku) : g.sku1, batch1: first ? String(first.b.batch_number) : g.batch1,
      sku2: second ? String(second.p.sku) : g.sku2, batch2: second ? String(second.b.batch_number) : g.batch2,
      warehouse1: wh1?.name ?? g.warehouse1,
      warehouse2: (activeWh[1] ?? wh1)?.name ?? g.warehouse2,
      receiveAddress: addr ? addr.label : '',
    };
  };

  const resetFile = () => {
    readToken.current++;
    setFileName(''); setFileText(null); setFileError(''); setResults(null);
    if (fileInput.current) fileInput.current.value = '';
  };

  const takeFile = async (file: File | undefined) => {
    if (!file) return;
    const token = ++readToken.current;
    setResults(null); setFileError(''); setFileText(null); setFileName(file.name);
    if (file.size > MAX_IMPORT_BYTES) {
      setFileError(`This file is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_IMPORT_BYTES / 1024 / 1024} MB. Split it into smaller files.`);
      return;
    }
    try {
      const text = await readCsvFile(file);
      if (token === readToken.current) setFileText(text);
    } catch (e) {
      if (token === readToken.current) setFileError(e instanceof Error ? e.message : "Couldn't read this file.");
    }
  };

  const runImport = async () => {
    // A ref, not just the importing state: two clicks inside one frame both
    // see importing=false, and two runs racing on the same new reference
    // could both pass the statement's duplicate check.
    if (!canImport || importLock.current) return;
    importLock.current = true;
    setImporting(true);
    setProgress({ done: 0, total: ready.length });
    const out: ImportResult[] = skipped.map(s => ({ reference: s.reference_number, outcome: 'duplicate' }));
    // One shipment per call, sequentially: each is atomic on its own, and a
    // failure part-way leaves earlier shipments in place — re-importing the
    // same file then skips them as duplicates.
    for (const [i, s] of ready.entries()) {
      try {
        const res = await importOne({ payload: shipmentPayload(s) });
        const row = asRows<{ shipment_id: number | null; lines_created: number; outcome: string }>(res)[0];
        const outcome = (row?.outcome ?? '') as Outcome;
        if (outcome === 'created' && row?.shipment_id != null) {
          out.push({ reference: s.reference_number, outcome, shipmentId: Number(row.shipment_id), lines: Number(row.lines_created) });
        } else if (outcome === 'duplicate' || outcome === 'invalid') {
          out.push({ reference: s.reference_number, outcome });
        } else {
          out.push({ reference: s.reference_number, outcome: 'unconfirmed', message: 'The database returned no result.' });
        }
      } catch (e) {
        out.push({ reference: s.reference_number, outcome: 'unconfirmed', message: e instanceof Error ? e.message : String(e) });
      }
      setProgress({ done: i + 1, total: ready.length });
    }
    // A failed call may still have committed (the response can be lost
    // after the write). Re-read the references and surface any that now
    // exist, so nobody leaves believing a saved shipment wasn't made.
    const unconfirmed = out.filter(r => r.outcome === 'unconfirmed');
    if (unconfirmed.length) {
      try {
        const now = asRows<LookupRow>(await recheckLookups({}))
          .filter(r => r.kind === 'reference')
          .map(r => [referenceKey(dbText(r.text)), Number(r.id)] as const);
        const idByRef = new Map(now);
        for (const r of unconfirmed) {
          const id = idByRef.get(referenceKey(r.reference));
          if (id != null) { r.outcome = 'exists_after_error'; r.shipmentId = id; }
        }
      } catch {
        // Re-check failed too: results keep saying "as far as the app can
        // tell", and re-importing the file stays safe.
      }
    }
    importLock.current = false;
    setImporting(false);
    setResults(out);
    // Refresh after ANY write attempt, not only confirmed ones.
    if (ready.length > 0) onImported();
  };

  const close = () => { if (!importing) onClose(); };

  // ── Render pieces ──────────────────────────────────────────────────────

  const statusBadge = (s: PlannedShipment) => {
    if (s.errors.length) {
      return <Badge className="bg-red-100 text-red-700 whitespace-nowrap">{s.errors.length} problem{s.errors.length > 1 ? 's' : ''}</Badge>;
    }
    if (s.exists) return <Badge className="bg-gray-100 text-gray-600 whitespace-nowrap">Exists — skip</Badge>;
    return <Badge className="bg-green-100 text-green-700 whitespace-nowrap">Ready</Badge>;
  };

  const allErrors = plan
    ? [...plan.fileErrors, ...plan.shipments.flatMap(s => s.errors.map(e => `${s.reference_number} · ${e}`))]
    : [];

  const created = results?.filter(r => r.outcome === 'created') ?? [];
  const existsAfterError = results?.filter(r => r.outcome === 'exists_after_error') ?? [];
  const notCreated = results?.filter(r => r.outcome === 'duplicate' || r.outcome === 'invalid' || r.outcome === 'unconfirmed') ?? [];

  return (
    <Dialog open={open} onOpenChange={v => !v && close()}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import Inbound Shipments from CSV</DialogTitle>
          <DialogDescription>
            One row per line item. Rows that share a Reference Number become one shipment, and its
            shipment columns (factory, mode, dates…) only need filling on its first row.
          </DialogDescription>
        </DialogHeader>

        {results ? (
          // ── Results ──
          <div className="space-y-4">
            {created.length > 0 && (
              <div className="rounded-md border border-green-200 bg-green-50 p-3">
                <p className="flex items-center gap-2 text-sm font-medium text-green-800">
                  <CheckCircle2 className="h-4 w-4" />
                  Created {created.length} shipment{created.length > 1 ? 's' : ''}
                </p>
                <ul className="mt-2 space-y-1 text-sm">
                  {created.map(r => (
                    <li key={r.reference}>
                      <button
                        type="button"
                        className="font-mono text-blue-600 underline"
                        onClick={() => navigate(`/logistics/${r.shipmentId}`)}
                      >
                        {r.reference}
                      </button>
                      <span className="text-gray-500"> — {r.lines} line{r.lines === 1 ? '' : 's'}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {existsAfterError.length > 0 && (
              <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
                <p className="flex items-center gap-2 text-sm font-medium text-amber-800">
                  <AlertTriangle className="h-4 w-4" />
                  {existsAfterError.length} saved, but the app lost the reply — open to check {existsAfterError.length > 1 ? 'their' : 'its'} lines
                </p>
                <ul className="mt-2 space-y-1 text-sm">
                  {existsAfterError.map(r => (
                    <li key={r.reference}>
                      <button
                        type="button"
                        className="font-mono text-blue-600 underline"
                        onClick={() => navigate(`/logistics/${r.shipmentId}`)}
                      >
                        {r.reference}
                      </button>
                      <span className="text-amber-900"> — the import reported “{r.message}”, but this reference now exists.</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {notCreated.length > 0 && (
              <div className="rounded-md border border-amber-200 bg-amber-50 p-3">
                <p className="flex items-center gap-2 text-sm font-medium text-amber-800">
                  <AlertTriangle className="h-4 w-4" />
                  {notCreated.length} not imported
                </p>
                <ul className="mt-2 space-y-1 text-sm text-amber-900">
                  {notCreated.map(r => (
                    <li key={r.reference}>
                      <span className="font-mono">{r.reference}</span>
                      {' — '}
                      {r.outcome === 'unconfirmed'
                        ? `${r.message} ${OUTCOME_TEXT.unconfirmed}`
                        : OUTCOME_TEXT[r.outcome as 'duplicate' | 'invalid']}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {/* ── Template + file picker ── */}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => downloadText(TEMPLATE_FILENAME, templateCsv(templateExample()))}>
                <Download className="h-4 w-4 mr-1" /> Download template
              </Button>
              <span className="text-xs text-gray-500">
                The example rows use your real factory, SKU, batch and warehouse names — replace them with your shipments.
              </span>
            </div>

            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={e => takeFile(e.target.files?.[0])}
            />
            {!fileName ? (
              <div
                className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-8 text-center transition-colors ${dragOver ? 'border-blue-400 bg-blue-50' : 'border-gray-300'}`}
                onDragOver={e => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => { e.preventDefault(); setDragOver(false); takeFile(e.dataTransfer.files?.[0]); }}
              >
                <Upload className="h-6 w-6 text-gray-400" />
                <p className="text-sm text-gray-600">Drop a .csv file here, or</p>
                <Button size="sm" onClick={() => fileInput.current?.click()}>Choose file</Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-gray-50 px-3 py-2">
                <span className="flex items-center gap-2 text-sm">
                  <FileSpreadsheet className="h-4 w-4 text-gray-500" />
                  <span className="font-medium">{fileName}</span>
                </span>
                <Button variant="ghost" size="sm" onClick={resetFile} disabled={importing}>Choose a different file</Button>
              </div>
            )}

            {fileError && (
              <p className="flex items-start gap-2 text-sm text-red-600"><XCircle className="h-4 w-4 mt-0.5 shrink-0" />{fileError}</p>
            )}

            {/* ── Preview ── */}
            {fileText != null && !fileError && (
              lookupsFailed ? (
                <p className="text-sm text-red-600">Couldn't load the factories, SKUs, batches and warehouses to check the file against. Close this and try again.</p>
              ) : !plan ? (
                <p className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Checking the file…</p>
              ) : (
                <div className="space-y-3">
                  <p className="text-sm text-gray-700">
                    {plan.shipments.length} shipment{plan.shipments.length === 1 ? '' : 's'} from {plan.dataRows} row{plan.dataRows === 1 ? '' : 's'}
                    {ready.length > 0 && <> · <span className="text-green-700">{ready.length} to import</span></>}
                    {skipped.length > 0 && <> · <span className="text-gray-500">{skipped.length} already exist{skipped.length === 1 ? 's' : ''} (will be skipped)</span></>}
                    {plan.errorCount > 0 && <> · <span className="text-red-600">{plan.errorCount} problem{plan.errorCount > 1 ? 's' : ''}</span></>}
                  </p>

                  {plan.ignoredColumns.length > 0 && (
                    <p className="text-xs text-gray-500">
                      Ignored column{plan.ignoredColumns.length > 1 ? 's' : ''} (not part of the template): {plan.ignoredColumns.join(', ')}
                    </p>
                  )}

                  {allErrors.length > 0 && (
                    <div className="rounded-md border border-red-200 bg-red-50 p-3">
                      <p className="text-sm font-medium text-red-800">
                        Fix these in the file and choose it again — nothing is imported while any remain.
                      </p>
                      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs text-red-700">
                        {allErrors.slice(0, MAX_ERRORS_SHOWN).map((e, i) => <li key={i}>{e}</li>)}
                      </ul>
                      {allErrors.length > MAX_ERRORS_SHOWN && (
                        <p className="mt-1 text-xs text-red-700">…and {allErrors.length - MAX_ERRORS_SHOWN} more.</p>
                      )}
                    </div>
                  )}

                  {plan.shipments.length > 0 && (
                    <div className="overflow-x-auto rounded-md border">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-50 text-left text-xs text-gray-500">
                          <tr>
                            <th className="px-3 py-2 font-medium">Reference</th>
                            <th className="px-3 py-2 font-medium">Factory / Mode</th>
                            <th className="px-3 py-2 font-medium">Lines</th>
                            <th className="px-3 py-2 font-medium text-right">Units</th>
                            <th className="px-3 py-2 font-medium">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {plan.shipments.map(s => (
                            <tr key={s.reference_number} className="border-t align-top">
                              <td className="px-3 py-2 font-mono whitespace-nowrap">
                                {s.reference_number}
                                <div className="font-sans text-xs text-gray-400">
                                  row{s.rows.length > 1 ? 's' : ''} {s.rows.length > 3 ? `${s.rows[0]}–${s.rows[s.rows.length - 1]}` : s.rows.join(', ')}
                                </div>
                              </td>
                              <td className="px-3 py-2">
                                <div>{s.factory_name || '—'}</div>
                                <div className="text-xs text-gray-500">
                                  {MODE_LABELS[s.mode] || '—'}
                                  {s.arrival_date && <> · ETA {s.arrival_date}</>}
                                </div>
                              </td>
                              <td className="px-3 py-2 text-xs text-gray-600">
                                {s.lines.map(l => (
                                  <div key={l.row} className="whitespace-nowrap">
                                    {l.sku} · {l.batch_number} → {l.warehouse_name}
                                    {l.receive_address_label && ` (${l.receive_address_label})`} × {l.quantity_shipped}
                                  </div>
                                ))}
                                {s.lines.length === 0 && '—'}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                {s.lines.reduce((n, l) => n + l.quantity_shipped, 0).toLocaleString()}
                              </td>
                              <td className="px-3 py-2">{statusBadge(s)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )
            )}

            {/* ── Column guide ── */}
            <details className="rounded-md border px-3 py-2 text-sm">
              <summary className="cursor-pointer select-none font-medium text-gray-700">Column guide</summary>
              <p className="mt-2 text-xs text-gray-500">
                Names match ignoring capitals and extra spaces. Columns marked * are required
                (shipment columns: on the shipment's first row).
              </p>
              <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-[auto_1fr]">
                {IMPORT_COLUMNS.map(c => (
                  <React.Fragment key={c.key}>
                    <dt className="font-medium text-gray-800">
                      {c.header}{c.required && ' *'}
                      <span className="ml-1 font-normal text-gray-400">({c.level})</span>
                    </dt>
                    <dd className="text-gray-600 mb-1 sm:mb-0">{c.help}</dd>
                  </React.Fragment>
                ))}
              </dl>
            </details>
          </div>
        )}

        <DialogFooter>
          {results ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button variant="outline" onClick={close} disabled={importing}>Cancel</Button>
              <Button onClick={runImport} disabled={!canImport}>
                {importing
                  ? <><Loader2 className="h-4 w-4 mr-1 animate-spin" /> Importing {Math.min(progress.done + 1, progress.total)} of {progress.total}…</>
                  : ready.length ? `Import ${ready.length} shipment${ready.length === 1 ? '' : 's'}` : 'Import'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
