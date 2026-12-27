export const ROLE_NAMES = Object.freeze({ admin: '管理員', warehouse: '倉管', chef: '廚師', waiter: '服務員' });

export function initializeAuth({ $, onChange, toast, scopePath = path => path }) {
  let session = { user: null, needsSetup: false, aiConfigured: false }, submitting = false;
  function showSession() {
    const signedIn = !!session.user;
    $('auth-screen').hidden = signedIn;
    $('app-workspace').hidden = !signedIn;
    $('session-actions').hidden = !signedIn;
    $('current-staff').textContent = session.user?.name || '';
    $('session-role').textContent = ROLE_NAMES[session.user?.role] || '';
    $('auth-title').textContent = session.needsSetup ? '第一次使用，建立管理員' : '登入工作帳號';
    $('auth-description').textContent = session.needsSetup ? '建立第一位管理員後，即可為廚師、倉管與服務員新增帳號。' : '使用自己的帳號登入，開始今天的工作。';
    $('setup-name-field').hidden = !session.needsSetup;
    $('auth-name').required = session.needsSetup;
    $('auth-password').autocomplete = session.needsSetup ? 'new-password' : 'current-password';
    $('auth-password-note').textContent = session.needsSetup ? '密碼至少 10 個字元，請妥善保存。' : '由管理員提供工作帳號與密碼。';
    $('auth-submit').textContent = session.needsSetup ? '建立管理員並登入' : '登入';
    $('auth-form').hidden = signedIn;
    $('auth-retry').hidden = true;
  }
  async function change(next) {
    session = { ...session, ...next };
    showSession();
    await onChange(session);
  }
  function expire(message = '登入已失效，請重新登入。') {
    session = { user: null, needsSetup: false, aiConfigured: false };
    showSession();
    $('auth-password').value = '';
    $('auth-error').textContent = message;
    $('auth-error').hidden = false;
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    onChange(session);
  }
  async function request(path, options = {}) {
    let response;
    try { response = await fetch(scopePath(path), { credentials: 'same-origin', cache: 'no-store', ...options }); }
    catch { throw new Error('無法連線到伺服器，請確認連線後重試。'); }
    let data;
    try { data = await response.json(); } catch { throw new Error('伺服器回傳異常，請重新連線。'); }
    if (!response.ok) {
      if (response.status === 401 && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/setup')) expire();
      const error = new Error(data.error || '這項操作未成功。'); error.status = response.status; throw error;
    }
    return data;
  }
  const post = (path, data) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  async function refresh() {
    $('auth-error').hidden = true;
    try { await change(await request('/api/auth/session')); }
    catch (error) {
      $('auth-title').textContent = '暫時無法取得登入狀態';
      $('auth-description').textContent = '連線恢復後，即可繼續工作。';
      $('auth-form').hidden = true;
      $('auth-error').textContent = error.message; $('auth-error').hidden = false; $('auth-retry').hidden = false;
    }
  }
  $('auth-form').addEventListener('submit', async event => {
    event.preventDefault(); if (submitting) return; submitting = true;
    $('auth-submit').disabled = true; $('auth-error').hidden = true;
    try {
      const data = { username: $('auth-username').value.trim(), password: $('auth-password').value };
      if (session.needsSetup) data.name = $('auth-name').value.trim();
      await post(session.needsSetup ? '/api/auth/setup' : '/api/auth/login', data);
      $('auth-password').value = '';
      await refresh();
    } catch (error) { $('auth-error').textContent = error.message; $('auth-error').hidden = false; }
    finally { submitting = false; $('auth-submit').disabled = false; }
  });
  $('auth-retry').addEventListener('click', refresh);
  $('logout-button').addEventListener('click', async () => {
    $('logout-button').disabled = true;
    try { await post('/api/auth/logout', {}); expire('已登出，可以切換同事的帳號。'); }
    catch (error) { toast(error.message); }
    finally { $('logout-button').disabled = false; }
  });
  return { refresh, request, post, expire, scopePath, getSession: () => session, getUser: () => session.user };
}
