export const DEFAULT_BRANCH = 'wenming';
export const BRANCHES = Object.freeze([
  Object.freeze({ id: DEFAULT_BRANCH, name: '文明分店', road: '文明路' }),
  Object.freeze({ id: 'jingguo', name: '經國分店', road: '經國路' }),
  Object.freeze({ id: 'minzu', name: '民族分店', road: '民族路' }),
]);

export function branchWithId(id) {
  return BRANCHES.find(branch => branch.id === id);
}

export function branchPath(path, branchId) {
  const separator = path.includes('?') ? '&' : '?';
  return path + separator + 'branchId=' + encodeURIComponent(branchId);
}
