// The server injects this roster when a tasting opens. Client-supplied identities
// are never used, and passwords, usernames and sessions are not returned.
import { listStaffUsers } from './auth.js';
import { DEFAULT_BRANCH } from '../dist/branches.js';

export async function readActiveStaffRoster(db, branchId = DEFAULT_BRANCH) {
  const users = await listStaffUsers(db);
  return users.filter(user => user.active && (user.branchId ?? DEFAULT_BRANCH) === branchId).map(({ id, name, role }) => ({ id, name, role }));
}
