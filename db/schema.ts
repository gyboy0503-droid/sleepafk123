import { sqliteTable, text, integer, index, check } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// The prototype's linked orders, inventory and service tasks commit atomically
// as one versioned restaurant snapshot. Later growth can normalize this schema.
export const restaurantState = sqliteTable('restaurant_state', {
  id: text('id').primaryKey(),
  version: integer('version').notNull().default(0),
  payload: text('payload').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const staffUsers = sqliteTable('staff_users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  name: text('name').notNull(),
  role: text('role', { enum: ['admin', 'warehouse', 'chef', 'waiter'] }).notNull(),
  branchId: text('branch_id', { enum: ['wenming', 'jingguo', 'minzu'] }).notNull().default('wenming'),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  passwordHash: text('password_hash').notNull(),
  authVersion: integer('auth_version').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [check('staff_users_branch_id', sql`${table.branchId} IN ('wenming', 'jingguo', 'minzu')`)]);
export const staffSessions = sqliteTable('staff_sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => staffUsers.id, { onDelete: 'cascade' }),
  authVersion: integer('auth_version').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, table => [index('staff_sessions_user_idx').on(table.userId), index('staff_sessions_expiry_idx').on(table.expiresAt)]);
export const staffLoginLimits = sqliteTable('staff_login_limits', {
  key: text('key').primaryKey(),
  attempts: integer('attempts').notNull(),
  windowStart: integer('window_start').notNull(),
});

// Customer accounts and cookies are independent from staff identities and roles.
export const memberUsers = sqliteTable('member_users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  authVersion: integer('auth_version').notNull().default(0),
  favoritesJson: text('favorites_json').notNull().default('[]'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [check('member_users_favorites_json_array', sql`json_valid(${table.favoritesJson}) AND json_type(${table.favoritesJson}) = 'array'`)]);
export const memberSessions = sqliteTable('member_sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => memberUsers.id, { onDelete: 'cascade' }),
  authVersion: integer('auth_version').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, table => [index('member_sessions_user_idx').on(table.userId), index('member_sessions_expiry_idx').on(table.expiresAt)]);
export const memberAuthLimits = sqliteTable('member_auth_limits', {
  key: text('key').primaryKey(),
  attempts: integer('attempts').notNull(),
  windowStart: integer('window_start').notNull(),
});
