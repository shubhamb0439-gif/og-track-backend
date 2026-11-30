/* Run this against CAJO's TENANT database (not OGCore). Wipes vendor master
   data and vendor purchase orders ONLY — does NOT touch inv_items, stock
   quantities, or stock lots created from opening-stock/manual/import/assembly
   (inv_stock_lots.source), unlike wipe-cajo-inventory.sql which clears the
   whole inventory stack.

   Lots and serial units that originated from a purchase (vendor_id /
   purchase_item_id) are NOT deleted — those columns are nullable, so they're
   set to NULL instead, which keeps quantities/history intact but drops the
   "which vendor/PO this came from" traceability for those receipts. If you'd
   rather also delete the purchase-sourced lots themselves (not just unlink
   them), add a scoped DELETE on inv_stock_lots WHERE source = 'purchase'
   before step 3 — but that also needs inv_stock_issue_lots/
   inv_purchase_serial_units/inv_stock_returns cleared first for any lots it
   targets, same as wipe-cajo-inventory.sql's fuller chain. */

UPDATE dbo.inv_stock_lots SET vendor_id = NULL, purchase_item_id = NULL
    WHERE vendor_id IS NOT NULL OR purchase_item_id IS NOT NULL;              -- 1

UPDATE dbo.inv_purchase_serial_units SET purchase_item_id = NULL
    WHERE purchase_item_id IS NOT NULL;                                      -- 2

DELETE FROM dbo.inv_purchase_items;                                          -- 3
DELETE FROM dbo.inv_purchases;                                               -- 4

DELETE FROM dbo.inv_vendors;                                                 -- 5
