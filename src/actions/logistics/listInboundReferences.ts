import { action } from '@uibakery/data';

/**
 * Every inbound shipment reference number — the CSV import preview marks
 * references that already exist as "skipped". '#'-guarded (lib/dbText.ts):
 * a digit-only reference would otherwise come back as a float.
 */
function listInboundReferences() {
  return action('listInboundReferences', 'SQL', {
    datasourceName: 'Peptide Ops DB',
    query: `
      SELECT '#' || reference_number AS reference_number
      FROM shipments_inbound
      WHERE NULLIF(btrim(reference_number), '') IS NOT NULL
    `,
  });
}

export default listInboundReferences;
