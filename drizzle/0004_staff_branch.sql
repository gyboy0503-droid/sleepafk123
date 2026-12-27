ALTER TABLE staff_users ADD COLUMN branch_id TEXT NOT NULL DEFAULT 'wenming'
  CONSTRAINT staff_users_branch_id CHECK (branch_id IN ('wenming', 'jingguo', 'minzu'));
