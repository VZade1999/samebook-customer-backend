-- Chat & Meetings (add-on "connect") — step 5: settings and phone notifications.
--
-- connect_settings
--     One row per company (no row = the defaults). Who may create groups and
--     who may schedule meetings: 'everyone' (the default) or 'roles' (only
--     people with one of the role ids in group_role_ids / meeting_role_ids,
--     a JSON list). Admins (connect.manage) always may.
-- push_subscriptions
--     Phones and computers that turned on notifications for when SameBook is
--     closed (Web Push). One row per browser: endpoint is the push service's
--     address for it, p256dh + auth the keys to encrypt for it. A row is
--     dropped when the push service says the browser is gone.
--
-- Additive only: two new tables. Safe to run more than once.

CREATE TABLE IF NOT EXISTS connect_settings (
  company_id        BIGINT         NOT NULL,
  groups_by         VARCHAR(10)    NOT NULL DEFAULT 'everyone',
  group_role_ids    VARCHAR(1000)  NULL,
  meetings_by       VARCHAR(10)    NOT NULL DEFAULT 'everyone',
  meeting_role_ids  VARCHAR(1000)  NULL,
  updated_by        BIGINT         NULL,
  updated_at        DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id             BIGINT         NOT NULL AUTO_INCREMENT,
  company_id     BIGINT         NOT NULL,
  user_id        BIGINT         NOT NULL,
  endpoint       VARCHAR(1000)  NOT NULL,
  endpoint_hash  CHAR(64)       NOT NULL,
  p256dh         VARCHAR(200)   NOT NULL,
  auth           VARCHAR(100)   NOT NULL,
  device         VARCHAR(120)   NULL,
  created_at     DATETIME       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at   DATETIME       NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_push_endpoint (endpoint_hash),
  KEY ix_push_user (company_id, user_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
