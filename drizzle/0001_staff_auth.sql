CREATE TABLE `staff_users` (
  `id` text PRIMARY KEY NOT NULL,
  `username` text UNIQUE NOT NULL,
  `name` text NOT NULL,
  `role` text NOT NULL CHECK (`role` IN ('admin', 'warehouse', 'chef', 'waiter')),
  `active` integer NOT NULL DEFAULT 1 CHECK (`active` IN (0, 1)),
  `password_hash` text NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `staff_sessions` (
  `token_hash` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL REFERENCES `staff_users` (`id`) ON DELETE CASCADE,
  `created_at` integer NOT NULL,
  `expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `staff_sessions_user_idx` ON `staff_sessions` (`user_id`);
--> statement-breakpoint
CREATE INDEX `staff_sessions_expiry_idx` ON `staff_sessions` (`expires_at`);
--> statement-breakpoint
CREATE TABLE `staff_login_limits` (
  `key` text PRIMARY KEY NOT NULL,
  `attempts` integer NOT NULL,
  `window_start` integer NOT NULL
);
