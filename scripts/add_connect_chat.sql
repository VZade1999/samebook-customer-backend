-- Chat & Meetings (add-on "connect") — step 1: chat.
--
-- chat_conversations
--     A 1-to-1 chat (kind DIRECT, direct_key = "<small id>:<big id>", one per
--     pair per company) or a group (kind GROUP, with a title). last_message_*
--     keeps the chats list fast.
-- chat_members
--     Who is in a chat. role OWNER/ADMIN may rename the group and add or remove
--     people. left_at set = no longer in it (and no longer sees it).
--     last_read_message_id drives unread counts and read ticks.
-- chat_messages
--     kind TEXT (may carry files), SYSTEM ("Ravi added Priya"), and later CARD
--     and CALL. A deleted message keeps its row (deleted_at) but loses its
--     text. meta = JSON text: mentions, file ids, card or call details.
-- chat_reactions
--     One emoji per person per message per emoji.
-- chat_attachments
--     Files sent in chats, stored exactly like Drive files (same storage, same
--     key format). message_id is NULL until the message is sent.
--
-- Messages are kept for life (the owner's rule, 8 Dec 2026). Chats never
-- cross companies. Admins (connect.manage) can read every chat; staff are told.
--
-- Additive only: five new tables, two permissions and the "connect" add-on
-- (switched on for every existing company). Safe to run more than once.

CREATE TABLE IF NOT EXISTS chat_conversations (
  id               BIGINT       NOT NULL AUTO_INCREMENT,
  company_id       BIGINT       NOT NULL,
  kind             VARCHAR(10)  NOT NULL,
  title            VARCHAR(80)  NULL,
  description      VARCHAR(300) NULL,
  color            VARCHAR(12)  NULL,
  direct_key       VARCHAR(41)  NULL,
  created_by       BIGINT       NULL,
  last_message_id  BIGINT       NULL,
  last_message_at  DATETIME     NULL,
  created_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY ux_cc_direct (company_id, direct_key),
  KEY ix_cc_company (company_id, last_message_at)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_members (
  id                   BIGINT      NOT NULL AUTO_INCREMENT,
  conversation_id      BIGINT      NOT NULL,
  company_id           BIGINT      NOT NULL,
  user_id              BIGINT      NOT NULL,
  role                 VARCHAR(10) NOT NULL DEFAULT 'MEMBER',
  last_read_message_id BIGINT      NOT NULL DEFAULT 0,
  pinned               TINYINT(1)  NOT NULL DEFAULT 0,
  muted                TINYINT(1)  NOT NULL DEFAULT 0,
  added_by             BIGINT      NULL,
  joined_at            DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  left_at              DATETIME    NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_cm_member (conversation_id, user_id),
  KEY ix_cm_user (company_id, user_id, left_at)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_messages (
  id              BIGINT       NOT NULL AUTO_INCREMENT,
  company_id      BIGINT       NOT NULL,
  conversation_id BIGINT       NOT NULL,
  sender_id       BIGINT       NULL,
  kind            VARCHAR(10)  NOT NULL DEFAULT 'TEXT',
  body            TEXT         NULL,
  reply_to_id     BIGINT       NULL,
  meta            TEXT         NULL,
  client_id       VARCHAR(40)  NULL,
  edited_at       DATETIME     NULL,
  deleted_at      DATETIME     NULL,
  deleted_by      BIGINT       NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY ix_cmsg_conv (conversation_id, id),
  KEY ix_cmsg_company (company_id, id),
  UNIQUE KEY ux_cmsg_client (conversation_id, sender_id, client_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_reactions (
  message_id BIGINT      NOT NULL,
  user_id    BIGINT      NOT NULL,
  emoji      VARCHAR(16) NOT NULL,
  company_id BIGINT      NOT NULL,
  created_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (message_id, user_id, emoji)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS chat_attachments (
  id              BIGINT       NOT NULL AUTO_INCREMENT,
  company_id      BIGINT       NOT NULL,
  conversation_id BIGINT       NOT NULL,
  message_id      BIGINT       NULL,
  uploaded_by     BIGINT       NOT NULL,
  storage_key     VARCHAR(120) NOT NULL,
  original_name   VARCHAR(200) NOT NULL,
  extension       VARCHAR(15)  NULL,
  mime_type       VARCHAR(150) NOT NULL,
  size_bytes      BIGINT       NOT NULL,
  checksum_sha256 CHAR(64)     NULL,
  width           INT          NULL,
  height          INT          NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY ux_ca_key (storage_key),
  KEY ix_ca_message (message_id),
  KEY ix_ca_conv (conversation_id, id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The two permissions. Company Admins get every permission automatically.
INSERT INTO `permissions` (`name`, `module_name`, `description`)
SELECT * FROM (SELECT 'connect.use' AS name, 'Chat & Meetings' AS module_name, 'Chat with colleagues, create groups, share files, make calls and join meetings' AS description) t
WHERE NOT EXISTS (SELECT 1 FROM `permissions` WHERE `name` = 'connect.use');
INSERT INTO `permissions` (`name`, `module_name`, `description`)
SELECT * FROM (SELECT 'connect.manage' AS name, 'Chat & Meetings' AS module_name, 'Read every chat in the company, manage any group and delete any message' AS description) t
WHERE NOT EXISTS (SELECT 1 FROM `permissions` WHERE `name` = 'connect.manage');

-- Staff may chat: give connect.use to the standard staff roles every company
-- starts with (Manager, Accountant, Sales, Employee). Roles a company made
-- itself (e.g. one for customers or an outside CA) are left to its Admin, so
-- nobody outside the company gets chat by surprise. Admins have it anyway.
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.name = 'connect.use'
WHERE r.company_id IS NOT NULL
  AND r.scope = 'COMPANY'
  AND r.name IN ('MANAGER', 'ACCOUNTANT', 'SALES', 'EMPLOYEE')
  AND NOT EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = r.id AND rp.permission_id = p.id);

-- Chat & Meetings as an add-on, switched on for every existing company.
INSERT INTO company_modules (company_id, module_key, enabled, plan, enabled_at)
SELECT c.id, 'connect', 1, 'FREE', NOW()
FROM companies c
WHERE NOT EXISTS (SELECT 1 FROM company_modules m WHERE m.company_id = c.id AND m.module_key = 'connect');
