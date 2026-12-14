-- Attendance HR upgrade: offices + Remote check-in, manager approvals,
-- leave types/balances, punch fixes, shifts and employee profiles.
--
-- ADDITIVE ONLY: 5 new tables + new NULL-able / defaulted columns.
-- The code already live keeps working after this runs (it never reads the
-- new columns). Safe to re-run: every statement uses IF NOT EXISTS.
-- Run against the SameBook MariaDB with ONE connection.

-- 1. Offices: a map pin + radius. Punch-in inside the radius = "Office",
--    outside = "Remote".
CREATE TABLE IF NOT EXISTS `attendance_offices` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `company_id` BIGINT NOT NULL,
  `name` VARCHAR(100) NOT NULL,
  `address` VARCHAR(255) NULL DEFAULT NULL,
  `latitude` DECIMAL(10,7) NOT NULL,
  `longitude` DECIMAL(10,7) NOT NULL,
  `radius_m` INT NOT NULL DEFAULT 300,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_by` BIGINT NULL DEFAULT NULL,
  `created_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `att_offices_company` (`company_id`),
  CONSTRAINT `fk_att_offices_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2. Shifts (day shifts: start before end). No shift on a person = the
--    company's default timings in attendance_settings.
CREATE TABLE IF NOT EXISTS `attendance_shifts` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `company_id` BIGINT NOT NULL,
  `name` VARCHAR(60) NOT NULL,
  `shift_start` TIME NOT NULL,
  `shift_end` TIME NOT NULL,
  `grace_minutes` INT NOT NULL DEFAULT 15,
  `half_day_minutes` INT NOT NULL DEFAULT 240,
  `full_day_minutes` INT NOT NULL DEFAULT 480,
  `weekly_offs` VARCHAR(20) NOT NULL DEFAULT '0',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `att_shifts_company` (`company_id`),
  CONSTRAINT `fk_att_shifts_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. Leave types with a yearly quota (NULL quota = no limit, e.g. Unpaid).
--    Balances are worked out from the leave requests, never stored, so a
--    cancelled or revoked leave gives its days back by itself.
CREATE TABLE IF NOT EXISTS `leave_types` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `company_id` BIGINT NOT NULL,
  `name` VARCHAR(60) NOT NULL,
  `code` VARCHAR(10) NULL DEFAULT NULL,
  `yearly_days` DECIMAL(5,1) NULL DEFAULT NULL,
  `is_paid` TINYINT(1) NOT NULL DEFAULT 1,
  `color` VARCHAR(9) NULL DEFAULT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `leave_types_company_name` (`company_id`, `name`),
  CONSTRAINT `fk_leave_types_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 4. Employee HR details (one row per person; missing row = nothing set yet).
CREATE TABLE IF NOT EXISTS `employee_profiles` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT NOT NULL,
  `company_id` BIGINT NOT NULL,
  `employee_code` VARCHAR(30) NULL DEFAULT NULL,
  `joining_date` DATE NULL DEFAULT NULL,
  `employment_type` VARCHAR(20) NULL DEFAULT NULL,
  `probation_end` DATE NULL DEFAULT NULL,
  `exit_date` DATE NULL DEFAULT NULL,
  `exit_reason` VARCHAR(255) NULL DEFAULT NULL,
  `office_id` BIGINT NULL DEFAULT NULL,
  `shift_id` BIGINT NULL DEFAULT NULL,
  `remote_rule` VARCHAR(10) NULL DEFAULT NULL,
  `onboarding_done` TEXT NULL DEFAULT NULL,
  `updated_by` BIGINT NULL DEFAULT NULL,
  `created_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `employee_profiles_user` (`user_id`),
  UNIQUE KEY `employee_profiles_code` (`company_id`, `employee_code`),
  KEY `employee_profiles_company` (`company_id`),
  CONSTRAINT `fk_emp_profiles_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`),
  CONSTRAINT `fk_emp_profiles_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`),
  CONSTRAINT `fk_emp_profiles_office` FOREIGN KEY (`office_id`) REFERENCES `attendance_offices` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_emp_profiles_shift` FOREIGN KEY (`shift_id`) REFERENCES `attendance_shifts` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 5. Punch fixes ("forgot to punch out", wrong time) waiting for the manager.
CREATE TABLE IF NOT EXISTS `attendance_corrections` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `company_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `work_date` DATE NOT NULL,
  `punch_in` DATETIME NOT NULL,
  `punch_out` DATETIME NULL DEFAULT NULL,
  `reason` VARCHAR(500) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'pending',
  `attendance_id` BIGINT NULL DEFAULT NULL,
  `old_punch_in` DATETIME NULL DEFAULT NULL,
  `old_punch_out` DATETIME NULL DEFAULT NULL,
  `reviewed_by` BIGINT NULL DEFAULT NULL,
  `reviewed_at` DATETIME NULL DEFAULT NULL,
  `review_note` VARCHAR(255) NULL DEFAULT NULL,
  `created_at` DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `att_corr_company_status` (`company_id`, `status`),
  KEY `att_corr_user_date` (`user_id`, `work_date`),
  CONSTRAINT `fk_att_corr_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`),
  CONSTRAINT `fk_att_corr_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 6. Where each punch happened. work_mode: OFFICE / REMOTE / NULL (no
--    offices set up). remote_status: NULL (no approval needed) / pending /
--    approved / rejected.
ALTER TABLE `attendance`
  ADD COLUMN IF NOT EXISTS `work_mode` VARCHAR(10) NULL DEFAULT NULL AFTER `notes`,
  ADD COLUMN IF NOT EXISTS `office_id` BIGINT NULL DEFAULT NULL AFTER `work_mode`,
  ADD COLUMN IF NOT EXISTS `distance_m` INT NULL DEFAULT NULL AFTER `office_id`,
  ADD COLUMN IF NOT EXISTS `punch_in_lat` DECIMAL(10,7) NULL DEFAULT NULL AFTER `distance_m`,
  ADD COLUMN IF NOT EXISTS `punch_in_lng` DECIMAL(10,7) NULL DEFAULT NULL AFTER `punch_in_lat`,
  ADD COLUMN IF NOT EXISTS `punch_in_accuracy_m` INT NULL DEFAULT NULL AFTER `punch_in_lng`,
  ADD COLUMN IF NOT EXISTS `punch_out_lat` DECIMAL(10,7) NULL DEFAULT NULL AFTER `punch_in_accuracy_m`,
  ADD COLUMN IF NOT EXISTS `punch_out_lng` DECIMAL(10,7) NULL DEFAULT NULL AFTER `punch_out_lat`,
  ADD COLUMN IF NOT EXISTS `remote_status` VARCHAR(10) NULL DEFAULT NULL AFTER `punch_out_lng`,
  ADD COLUMN IF NOT EXISTS `remote_reason` VARCHAR(255) NULL DEFAULT NULL AFTER `remote_status`,
  ADD COLUMN IF NOT EXISTS `reviewed_by` BIGINT NULL DEFAULT NULL AFTER `remote_reason`,
  ADD COLUMN IF NOT EXISTS `reviewed_at` DATETIME NULL DEFAULT NULL AFTER `reviewed_by`,
  ADD COLUMN IF NOT EXISTS `review_note` VARCHAR(255) NULL DEFAULT NULL AFTER `reviewed_at`;

-- 7. Leave: which type, how many working days, and who cancelled/revoked it.
--    New status values 'cancelled' and 'revoked' fit the existing VARCHAR(20).
ALTER TABLE `leave_requests`
  ADD COLUMN IF NOT EXISTS `leave_type_id` BIGINT NULL DEFAULT NULL AFTER `half_day_period`,
  ADD COLUMN IF NOT EXISTS `days` DECIMAL(5,1) NULL DEFAULT NULL AFTER `leave_type_id`,
  ADD COLUMN IF NOT EXISTS `cancelled_by` BIGINT NULL DEFAULT NULL AFTER `review_note`,
  ADD COLUMN IF NOT EXISTS `cancelled_at` DATETIME NULL DEFAULT NULL AFTER `cancelled_by`,
  ADD COLUMN IF NOT EXISTS `cancel_note` VARCHAR(255) NULL DEFAULT NULL AFTER `cancelled_at`;

-- 8. Company rules: what happens when someone punches in away from the
--    office (ALLOW = just marked Remote, APPROVAL = manager must approve,
--    BLOCK = not allowed), and the joining checklist (JSON list of steps).
ALTER TABLE `attendance_settings`
  ADD COLUMN IF NOT EXISTS `remote_policy` VARCHAR(10) NOT NULL DEFAULT 'ALLOW' AFTER `weekly_offs`,
  ADD COLUMN IF NOT EXISTS `onboarding_items` TEXT NULL DEFAULT NULL AFTER `remote_policy`;
