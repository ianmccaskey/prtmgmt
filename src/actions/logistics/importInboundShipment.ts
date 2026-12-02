import { action } from '@uibakery/data';

/**
 * Create ONE inbound shipment and all its lines in a single statement —
 * the CSV import's write (lib/inboundShipmentCsv.ts builds the payload).
 * Either the header and every line land, or nothing does.
 *
 * params.payload is a JSON string: the shipment's header fields plus
 * `lines` [{ line_no, product_id, batch_id, destination_warehouse_id,
 * receive_address_id, quantity_shipped, expected_arrival_date }], ids
 * already resolved by the client. Blank optional fields arrive as JSON
 * null, never '' (a '' date would fail the cast).
 *
 * The statement re-checks what the client resolved instead of trusting it:
 * the reference is new (by referenceKey's exact rule: listed whitespace
 * collapsed, A–Z folded), the factory exists, the mode is valid, and
 * EVERY line's batch belongs to its product (no FK says so), its warehouse
 * is active and its receive address is active and belongs to that
 * warehouse. If any check fails, nothing is written.
 *
 * Always returns one row: shipment_id (null unless created), lines_created
 * and outcome — 'created', 'duplicate' (reference already exists; the file
 * was probably imported before) or 'invalid' (a re-check failed; the app's
 * data changed since the preview). Known residual (accepted for now): two
 * people importing the same new reference at the same instant can both
 * pass the duplicate check — the dialog serializes its own calls, but only
 * a unique index on the normalized reference closes it across sessions,
 * and live data already holds one duplicate pair (PRT-SC-RT10-0726-1) that
 * would have to be resolved first.
 */
function importInboundShipment() {
  return action('importInboundShipment', 'SQL', {
    datasourceName: 'Peptide Ops DB',
    query: `
      WITH input AS (
        SELECT {{params.payload}}::jsonb AS j
      ),
      hdr_in AS (
        SELECT
          -- Same rule as referenceText() in lib/inboundShipmentCsv.ts:
          -- tab/LF/VT/FF/CR/no-break space become a space, runs collapse, ends trim.
          NULLIF(btrim(regexp_replace(
            translate(j->>'reference_number', chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160), '      '),
            ' +', ' ', 'g')), '') AS reference_number,
          (j->>'factory_id')::bigint AS factory_id,
          NULLIF(btrim(j->>'freight_forwarder'), '') AS freight_forwarder,
          j->>'mode' AS mode,
          NULLIF(btrim(j->>'tracking_number'), '') AS tracking_number,
          NULLIF(j->>'departure_date', '')::date AS departure_date,
          NULLIF(j->>'arrival_date', '')::date AS arrival_date,
          NULLIF(j->>'customs_status', '') AS customs_status,
          NULLIF(btrim(j->>'hts_code'), '') AS hts_code,
          NULLIF(j->>'declared_value', '')::numeric AS declared_value,
          NULLIF(btrim(j->>'notes'), '') AS notes
        FROM input
      ),
      lines_in AS (
        SELECT l.*
        FROM input, jsonb_to_recordset(input.j->'lines') AS l(
          line_no INT,
          product_id BIGINT,
          batch_id BIGINT,
          destination_warehouse_id BIGINT,
          receive_address_id BIGINT,
          quantity_shipped INT,
          expected_arrival_date DATE
        )
      ),
      chk AS (
        SELECT
          EXISTS (
            SELECT 1 FROM shipments_inbound s, hdr_in h
            -- referenceKey(): referenceText() + fold A-Z only (locale-proof,
            -- unlike lower()).
            WHERE translate(
                    btrim(regexp_replace(
                      translate(s.reference_number, chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160), '      '),
                      ' +', ' ', 'g')),
                    'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
                = translate(h.reference_number, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
          ) AS duplicate,
          (SELECT h.reference_number IS NOT NULL
                  AND h.mode IN ('air', 'ocean', 'express_courier')
                  AND COALESCE(h.customs_status, 'pending') IN ('pending', 'cleared', 'held')
                  AND EXISTS (SELECT 1 FROM factories f WHERE f.id = h.factory_id)
           FROM hdr_in h) AS header_ok,
          (SELECT COUNT(*) FROM lines_in) AS lines_in,
          (SELECT COUNT(*)
           FROM lines_in l
           JOIN product_batches b ON b.id = l.batch_id AND b.product_id = l.product_id
           JOIN warehouses w ON w.id = l.destination_warehouse_id AND w.is_active
           WHERE l.quantity_shipped > 0
             AND (l.receive_address_id IS NULL OR EXISTS (
               SELECT 1 FROM warehouse_receive_addresses ra
               WHERE ra.id = l.receive_address_id
                 AND ra.warehouse_id = l.destination_warehouse_id
                 AND ra.is_active
             ))
          ) AS lines_ok
      ),
      hdr AS (
        INSERT INTO shipments_inbound (
          reference_number, factory_id, freight_forwarder, mode, tracking_number,
          departure_date, arrival_date, status, customs_status, hts_code,
          declared_value, notes
        )
        SELECT
          h.reference_number, h.factory_id, h.freight_forwarder, h.mode, h.tracking_number,
          h.departure_date, h.arrival_date, 'freight_forwarder', h.customs_status, h.hts_code,
          h.declared_value, h.notes
        FROM hdr_in h, chk
        WHERE NOT chk.duplicate
          AND chk.header_ok
          AND chk.lines_in > 0
          AND chk.lines_ok = chk.lines_in
        RETURNING id
      ),
      items AS (
        INSERT INTO shipments_inbound_items (
          shipment_id, product_id, batch_id, destination_warehouse_id,
          quantity_shipped, expected_arrival_date, receive_address_id
        )
        SELECT
          hdr.id, l.product_id, l.batch_id, l.destination_warehouse_id,
          l.quantity_shipped, l.expected_arrival_date, l.receive_address_id
        FROM hdr, lines_in l
        ORDER BY l.line_no
        RETURNING id
      )
      SELECT
        (SELECT id FROM hdr) AS shipment_id,
        (SELECT COUNT(*) FROM items)::int AS lines_created,
        CASE
          WHEN EXISTS (SELECT 1 FROM hdr) THEN 'created'
          WHEN (SELECT duplicate FROM chk) THEN 'duplicate'
          ELSE 'invalid'
        END AS outcome
    `,
  });
}

export default importInboundShipment;
