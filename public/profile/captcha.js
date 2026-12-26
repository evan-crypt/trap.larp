import { h } from './util.js';

const SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading = null;

function loadApi() {
  loading ||= new Promise((resolve, reject) => {
    const s = h('script', { src: SRC, async: true });
    s.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('Captcha missing')));
    s.onerror = () => { s.remove(); reject(new Error('Captcha blocked')); };
    document.head.append(s);
  }).catch((err) => { loading = null; throw err; });
  return loading;
}

export function captchaBox(siteKey, onError) {
  const el = h('div', { class: 'cm-captcha' });
  let api = null;
  let id = null;
  const start = async () => {
    try {
      api = await loadApi();
      if (!el.isConnected || id != null) return;
      id = api.render(el, {
        sitekey: siteKey,
        size: el.parentElement.clientWidth < 300 ? 'compact' : 'flexible',
        theme: 'dark',
        'error-callback': () => { onError(); return true; },
      });
    } catch { onError(); }
  };
  return {
    el,
    start,
    token: () => (id == null ? '' : api.getResponse(id) || ''),
    retry: () => { if (id == null) start(); },
    reset: () => (id == null ? start() : api.reset(id)),
    remove: () => { if (id != null) api.remove(id); },
  };
}
