import { BRANCHES, DEFAULT_BRANCH, branchWithId } from '../dist/branches.js';
import { AuthError } from './auth.js';

export function availableBranches(db) {
  return db.staffBranches ? BRANCHES : BRANCHES.slice(0, 1);
}

export function resolveBranch(db, url, user) {
  const requested = url.searchParams.getAll('branchId');
  const id = requested[0] ?? user?.branchId ?? DEFAULT_BRANCH;
  if (requested.length > 1 || !branchWithId(id) || (!db.staffBranches && id !== DEFAULT_BRANCH)) {
    throw new AuthError('請選擇有效的分店。');
  }
  if (user && user.role !== 'admin' && id !== (user.branchId ?? DEFAULT_BRANCH)) {
    throw new AuthError('您的帳號只能操作所屬分店。', 403);
  }
  return id;
}
