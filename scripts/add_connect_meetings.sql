-- Chat & Meetings (add-on "connect") — step 4: scheduled meetings.
--
-- meetings
--     One meeting, or a repeating series (repeat_rule daily / weekdays /
--     weekly / monthly, until repeat_until). starts_at is the first one, in
--     UTC; tz_offset (minutes, e.g. 330 for India) is the organiser's clock,
--     so "weekdays" and "monthly" follow their calendar. Each meeting has its
--     own chat (conversation_id, a group chat of the invited colleagues); its
--     call is a group call in that chat. guest_token = the join link for
--     people outside the company (NULL = no link). sequence counts changes
--     (calendar invites need it). reminded_for = the start of the last
--     meeting a reminder went out for. link_base = the app address used in
--     emails.
-- meeting_attendees
--     Who is invited: a colleague (user_id) or someone outside (email + name).
--     response pending / yes / maybe / no. The organiser is one of them.
-- meeting_guests
--     People outside who opened the join link: they wait (status waiting)
--     until someone in the meeting admits or denies them. Only a hash of
--     their secret is kept.
--
-- Additive only: three new tables. Safe to run more than once.

CREATE TABLE IF NOT EXISTS meetings (
  id               BIGINT        NOT NULL AUTO_INCREMENT,
  company_id       BIGINT        NOT NULL,
  conversation_id  BIGINT        NULL,
  title            VARCHAR(120)  NOT NULL,
  agenda           TEXT          NULL,
  notes            MEDIUMTEXT    NULL,
  notes_by         BIGINT        NULL,
  notes_at         DATETIME      NULL,
  kind             VARCHAR(8)    NOT NULL DEFAULT 'video',
  starts_at        DATETIME      NOT NULL,
  duration_min     INT           NOT NULL DEFAULT 30,
  repeat_rule      VARCHAR(10)   NOT NULL DEFAULT 'none',
  repeat_until     DATE          NULL,
  tz_offset        SMALLINT      NOT NULL DEFAULT 330,
  remind_min       SMALLINT      NOT NULL DEFAULT 10,
  organizer_id     BIGINT        NOT NULL,
  guest_token      VARCHAR(48)   NULL,
  link_base        VARCHAR(200)  NULL,
  sequence         INT           NOT NULL DEFAULT 0,
  reminded_for     DATETIME      NULL,
  cancelled_at     DATETIME      NULL,
  created_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY ux_mt_guest (guest_token),
  KEY ix_mt_company (company_id, cancelled_at, starts_at),
  KEY ix_mt_conv (conversation_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS meeting_attendees (
  id          BIGINT        NOT NULL AUTO_INCREMENT,
  meeting_id  BIGINT        NOT NULL,
  company_id  BIGINT        NOT NULL,
  user_id     BIGINT        NULL,
  email       VARCHAR(190)  NULL,
  name        VARCHAR(120)  NULL,
  response    VARCHAR(8)    NOT NULL DEFAULT 'pending',
  created_at  DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY ux_ma_user (meeting_id, user_id),
  KEY ix_ma_mine (company_id, user_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS meeting_guests (
  id           BIGINT       NOT NULL AUTO_INCREMENT,
  meeting_id   BIGINT       NOT NULL,
  company_id   BIGINT       NOT NULL,
  name         VARCHAR(80)  NOT NULL,
  secret_hash  CHAR(64)     NOT NULL,
  status       VARCHAR(10)  NOT NULL DEFAULT 'waiting',
  decided_by   BIGINT       NULL,
  decided_at   DATETIME     NULL,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY ux_mg_secret (secret_hash),
  KEY ix_mg_meeting (meeting_id, status)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
