  -- Customer history: a row for each change that matters later, starting with
  -- "Change type" (Individual <-> Business). old_value / new_value are JSON text
  -- (the type, names, GSTIN, website, industry, PO flag, and which contacts and
  -- addresses were archived), so a change can be read back and undone by hand.
  --
  -- customer_activity_logs
  --   action      TYPE_CHANGED (more may follow)
  --   note        the reason typed in the dialog (optional)
  --   documents   how many open quotations / draft challans were updated too
  --
  -- Run this BEFORE deploying the backend that writes it (until then a type
  -- change still works, it just isn't recorded). Safe to run more than once.

  CREATE TABLE IF NOT EXISTS customer_activity_logs (
    id           BIGINT       NOT NULL AUTO_INCREMENT,
    company_id   BIGINT       NOT NULL,
    customer_id  BIGINT       NOT NULL,
    action       VARCHAR(32)  NOT NULL,
    old_value    TEXT         NULL,
    new_value    TEXT         NULL,
    note         VARCHAR(255) NULL,
    documents    INT          NOT NULL DEFAULT 0,
    changed_by   BIGINT       NULL,
    created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_cal_customer (company_id, customer_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
