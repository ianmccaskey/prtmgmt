import { action } from '@uibakery/data';

/**
 * Everything the inbound-shipment CSV import matches names against, in one
 * read: factories, product SKUs, batch numbers, warehouses, receive-address
 * labels and the reference numbers that already exist. One row per item,
 * tagged by `kind`; parent_id is a batch's product or an address's
 * warehouse.
 *
 * Every text is '#'-guarded (lib/dbText.ts): the datasource would turn a
 * digit-only SKU, batch number or name such as "00123" into the number 123,
 * which then never matches what the file says. The general list actions
 * (listProducts, listBatches, …) aren't guarded, so the import doesn't use
 * them.
 */
function listInboundImportLookups() {
  return action('listInboundImportLookups', 'SQL', {
    datasourceName: 'Peptide Ops DB',
    query: `
      SELECT 'factory' AS kind, id, NULL::bigint AS parent_id, '#' || name AS text, true AS is_active
      FROM factories
      UNION ALL
      SELECT 'product', id, NULL::bigint, '#' || sku, is_active
      FROM products
      UNION ALL
      SELECT 'batch', id, product_id, '#' || batch_number, true
      FROM product_batches
      UNION ALL
      SELECT 'warehouse', id, NULL::bigint, '#' || name, is_active
      FROM warehouses
      UNION ALL
      SELECT 'address', id, warehouse_id, '#' || label, is_active
      FROM warehouse_receive_addresses
      UNION ALL
      SELECT 'reference', id, NULL::bigint, '#' || reference_number, true
      FROM shipments_inbound
      WHERE NULLIF(btrim(reference_number), '') IS NOT NULL
    `,
  });
}

export default listInboundImportLookups;
