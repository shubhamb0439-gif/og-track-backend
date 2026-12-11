/* ============================================================================
   PATCH: remember the exchange rate used for each purchase receipt
          (dbo.inv_stock_lots.exchange_rate / original_currency / original_unit_cost)

   When stock from a foreign-currency purchase (USD, EUR, ...) is received,
   the lot's unit_cost is stored in INR, but the rate used and the original
   price are not kept anywhere. These columns keep them, so:
     - the user can enter the real rate from the invoice when receiving,
     - a wrong rate can be corrected later (unit_cost is recalculated as
       original_unit_cost x new rate),
     - vendor totals can use the rate actually used for that receipt.

   - exchange_rate       DECIMAL(18,6) NULL — 1 unit of the PO currency = X INR
                                              (1 for INR purchases)
   - original_currency   NVARCHAR(3)   NULL — the PO currency, e.g. 'USD'
   - original_unit_cost  DECIMAL(14,4) NULL — the lot's unit cost in the PO
                                              currency, before conversion
                                              (landed: includes the line's
                                              freight/import share, exactly
                                              like unit_cost does in INR)

   All three are NULL-able and nothing is back-filled: existing lots keep
   NULL and the app falls back to today's behaviour (automatic rate) for
   them. No existing data is changed.

   Safe to re-run: each step checks first. Run on each tenant database that
   has the inventory module.
   ============================================================================ */

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'exchange_rate')
    ALTER TABLE dbo.inv_stock_lots ADD exchange_rate DECIMAL(18,6) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'original_currency')
    ALTER TABLE dbo.inv_stock_lots ADD original_currency NVARCHAR(3) NULL;
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.inv_stock_lots') AND name = 'original_unit_cost')
    ALTER TABLE dbo.inv_stock_lots ADD original_unit_cost DECIMAL(14,4) NULL;
GO
