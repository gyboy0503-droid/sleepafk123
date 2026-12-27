import { handleApi, readState } from './repository.js';

export default {
  async scheduled(event, env, context) { context.waitUntil(readState(env.DB)); },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env);
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
    if (url.pathname === '/enterprise/') return new Response(null, { status: 302, headers: { Location: '/enterprise' } });
    const assets = __SITE_ASSETS__;
    const body = assets[url.pathname];
    if (body === undefined) return new Response('找不到頁面', { status: 404 });
    if (url.pathname === '/magong-branch-map.png') {
      const image = request.method === 'HEAD' ? null : Uint8Array.from(atob(body), value => value.charCodeAt(0));
      return new Response(image, { headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' } });
    }
    const type = url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.js') ? 'text/javascript' : url.pathname.endsWith('.txt') ? 'text/plain' : 'text/html';
    return new Response(request.method === 'HEAD' ? null : body, { headers: { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'" } });
  },
};
