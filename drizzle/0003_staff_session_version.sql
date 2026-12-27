ALTER TABLE staff_users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE staff_sessions ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
