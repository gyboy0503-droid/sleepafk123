CREATE TABLE `member_users` (
  `id` text PRIMARY KEY NOT NULL,
  `username` text UNIQUE NOT NULL,
  `name` text NOT NULL,
  `password_hash` text NOT NULL,
  `auth_version` integer NOT NULL DEFAULT 0,
  `favorites_json` text NOT NULL DEFAULT '[]' CONSTRAINT `member_users_favorites_json_array` CHECK (json_valid(`favorites_json`) AND json_type(`favorites_json`) = 'array'),
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `member_sessions` (
  `token_hash` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL REFERENCES `member_users` (`id`) ON DELETE CASCADE,
  `auth_version` integer NOT NULL,
  `created_at` integer NOT NULL,
  `expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `member_sessions_user_idx` ON `member_sessions` (`user_id`);
--> statement-breakpoint
CREATE INDEX `member_sessions_expiry_idx` ON `member_sessions` (`expires_at`);
--> statement-breakpoint
CREATE TABLE `member_auth_limits` (
  `key` text PRIMARY KEY NOT NULL,
  `attempts` integer NOT NULL,
  `window_start` integer NOT NULL
);
