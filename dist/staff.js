import { ROLE_NAMES } from './auth-ui.js';
import { BRANCHES, DEFAULT_BRANCH, branchWithId } from './branches.js';

export function initializeStaff({ $, esc, auth, toast, confirm, applyPermissions, getActiveBranch = () => DEFAULT_BRANCH }) {
  let users = [], editing = null, fetching = false, saving = false;
  const isAdmin = () => auth.getUser()?.role === 'admin';
  function render() {
    if (!isAdmin()) { users = []; $('staff-list').innerHTML = ''; return; }
    $('new-user').disabled = saving;
    $('staff-list').innerHTML = users.length ? users.map(user => {
      const own = user.id === auth.getUser()?.id;
      return `<article class="staff-card" data-staff-id="${esc(user.id)}"><div class="staff-card-head"><div><h3>${esc(user.name)}</h3><p>${esc(user.username)}</p></div><span class="tag ${user.active ? 'tag-done' : 'tag-cancelled'}">${user.active ? '啟用中' : '已停用'}</span></div><p class="staff-role">${user.branchId ? esc(branchWithId(user.branchId)?.name) + " · " : ""}${ROLE_NAMES[user.role]}${own ? ' · 目前登入' : ''}</p><div class="staff-actions"><button class="button button-secondary" data-edit-user="${esc(user.id)}"${saving ? ' disabled' : ''}>編輯／重設密碼</button><button class="button button-secondary" data-toggle-user="${esc(user.id)}"${saving || own ? ' disabled' : ''}>${user.active ? '停用帳號' : '啟用帳號'}</button><button class="button button-delete-user" data-delete-user="${esc(user.id)}"${saving || own ? ' disabled' : ''}>刪除帳號</button></div>${own ? '<p class="field-note">目前登入的帳號不能停用或刪除。</p>' : ''}</article>`;
    }).join('') : '<div class="empty-panel"><p>尚未取得人員帳號。</p></div>';
    applyPermissions();
  }
  async function load() {
    if (!isAdmin() || fetching) return;
    fetching = true; $('staff-error').hidden = true;
    try { users = (await auth.request('/api/auth/users')).users; render(); }
    catch (error) { $('staff-error').textContent = error.message; $('staff-error').hidden = false; }
    finally { fetching = false; }
  }
  function open(user = null) {
    if (!isAdmin() || saving) return;
    editing = user;
    $('user-form').reset();
    $('user-dialog-title').textContent = user ? '編輯工作帳號' : '新增工作帳號';
    $('user-name').value = user?.name || '';
    $('user-username').value = user?.username || '';
    $('user-username').disabled = false;
    $('user-username-note').textContent = user ? '3～40 個英文字母、數字、底線、句點或連字號，以英數字開頭。變更後此帳號須重新登入，歷史紀錄仍保留。' : '3～40 個英文字母、數字、底線、句點或連字號，以英數字開頭；不分大小寫。';
    $('user-role').value = user?.role || 'waiter';
    const branch = $('user-branch');
    $('user-branch-label').hidden = branch.hidden = !auth.getUser()?.branchId;
    branch.replaceChildren(...BRANCHES.map(item => new Option(item.name, item.id)));
    branch.value = user?.branchId ?? getActiveBranch();
    $('user-password').required = !user;
    $('user-password-label').textContent = user ? '重設密碼（留空則維持原密碼）' : '初始密碼';
    $('user-active-field').hidden = !user;
    $('user-active').checked = user?.active ?? true;
    $('user-active').disabled = user?.id === auth.getUser()?.id;
    $('user-error').hidden = true;
    $('user-dialog').showModal();
  }
  $('refresh-data').addEventListener('click', () => { if (!saving) load(); });
  $('new-user').addEventListener('click', () => open());
  $('close-user').addEventListener('click', () => { if (!saving) $('user-dialog').close(); });
  $('user-dialog').addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  $('user-dialog').addEventListener('close', () => { $('user-password').value = ''; editing = null; });
  $('staff-list').addEventListener('click', async event => {
    if (!isAdmin() || saving) return;
    const edit = event.target.closest('[data-edit-user]');
    if (edit) { open(users.find(user => user.id === edit.dataset.editUser)); return; }
    const toggle = event.target.closest('[data-toggle-user]');
    const remove = event.target.closest('[data-delete-user]');
    if (!toggle && !remove) return;
    const user = users.find(user => user.id === (toggle?.dataset.toggleUser || remove?.dataset.deleteUser));
    if (!user || user.id === auth.getUser()?.id) return;
    saving = true; render();
    try {
      if (remove) {
        if (!await confirm('永久刪除這個帳號？', `「${user.name}」（${user.username}）將無法登入，帳號無法恢復。訂單、操作紀錄與員工餐評價會保留；日後同名新增會視為另一個人。`)) return;
        await auth.post('/api/auth/users/' + encodeURIComponent(user.id) + '/delete', { username: user.username });
        await load(); toast('帳號已刪除，歷史紀錄仍保留');
      } else {
        if (user.active && !await confirm('停用這個帳號？', `${user.name} 將無法繼續登入或操作；既有紀錄仍會保留。`)) return;
        await auth.post('/api/auth/users/' + encodeURIComponent(user.id), { active: !user.active });
        await load(); toast(user.active ? '帳號已停用' : '帳號已啟用');
      }
    } catch (error) {
      $('staff-error').textContent = `${error.message} 可按上方「更新資料」重新核對帳號清單，再決定下一步。`;
      $('staff-error').hidden = false;
      toast(error.message);
    } finally { saving = false; render(); }
  });
  $('user-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!isAdmin() || saving) return;
    const target = editing;
    const own = target?.id === auth.getUser()?.id;
    const username = $('user-username').value.trim().toLowerCase();
    const mustSignIn = own && (username !== target.username || $('user-role').value !== target.role || !!$('user-password').value || (!$('user-branch').hidden && $('user-branch').value !== target.branchId));
    saving = true; render(); $('save-user').disabled = true; $('close-user').disabled = true; $('user-error').hidden = true;
    try {
      const data = { name: $('user-name').value.trim(), role: $('user-role').value, username };
      if (!$('user-branch').hidden) data.branchId = $('user-branch').value;
      if (target) { data.active = $('user-active').checked; if ($('user-password').value) data.password = $('user-password').value; }
      else data.password = $('user-password').value;
      await auth.post(target ? '/api/auth/users/' + encodeURIComponent(target.id) : '/api/auth/users', data);
      $('user-dialog').close(); $('user-password').value = '';
      if (mustSignIn) {
        auth.expire('帳號設定已保存，請使用更新後的帳號與密碼重新登入。');
        $('auth-username').value = username;
        return;
      }
      if (own) await auth.refresh();
      await load(); toast(target ? '已保存帳號設定' : '已建立工作帳號');
    } catch (error) { $('user-error').textContent = error.message; $('user-error').hidden = false; }
    finally { saving = false; $('save-user').disabled = false; $('close-user').disabled = false; render(); }
  });
  return { load, render, clear() { users = []; editing = null; $('staff-list').innerHTML = ''; } };
}
