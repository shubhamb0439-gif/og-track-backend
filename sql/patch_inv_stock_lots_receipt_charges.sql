/* ============================================================================
   PATCH: freight / import charges entered PER RECEIPT, not per PO line
          (dbo.inv_stock_lots.freight_cost / import_charges /
           original_freight_cost / original_import_charges)

   Today, freight_cost and import_charges live on dbo.inv_purchase_items (the
   PO line) and are spread evenly across the line's FULL ordered quantity —
   so if a PO for 20 units is received in two batches against two different
   invoices, both batches get charged the exact same per-unit freight/import
   share, even though each invoice really only covers its own batch's
   quantity and has its own freight/import amount.

   These two columns let freight/import be entered per RECEIPT instead
   (src/routes/inventory.js's /receive and /receive-lines), divided only
   across the quantity actually received in that call, and folded into that
   lot's own landed unit_cost — the same way exchange_rate/original_unit_cost
   (sql/patch_inv_stock_lots_exchange_rate.sql) already work per lot.

   - freight_cost            DECIMAL(14,2) NULL — this receipt's own freight
                                                   charge, in BASE_CURRENCY
                                                   (INR) — same convention as
                                                   unit_cost. NULL = not
                                                   entered this way; the app
                                                   falls back to the PO line's
                                                   amortized share, exactly as
                                                   before.
   - import_charges          DECIMAL(14,2) NULL — this receipt's own import
                                                   charge, same convention
   - original_freight_cost   DECIMAL(14,2) NULL — the freight amount actually
                                                   entered, in the PO's own
                                                   currency, before conversion
                                                   (so a later exchange-rate
                                                   correction can re-convert
                                                   it, same as
                                                   original_unit_cost)
   - original_import_charges DECIMAL(14,2) NULL — same, for import charges

   All four are NULL-able and nothing is back-filled: existing lots keep NULL
   and keep using the PO line's amortized freight/import share, unchanged.

   Safe to re-run: each step checks first. Run on each tenant database that
   has the inventory module.
   ============================================================================ */

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'freight_cost')
    ALTER TABLE dbo.inv_stock_lots ADD freight_cost DECIMAL(14,2) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'import_charges')
    ALTER TABLE dbo.inv_stock_lots ADD import_charges DECIMAL(14,2) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'original_freight_cost')
    ALTER TABLE dbo.inv_stock_lots ADD original_freight_cost DECIMAL(14,2) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'original_import_charges')
    ALTER TABLE dbo.inv_stock_lots ADD original_import_charges DECIMAL(14,2) NULL;
GO
