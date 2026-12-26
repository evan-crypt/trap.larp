import { TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY } from './env.js';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const on = Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY);
if (!on && (TURNSTILE_SITE_KEY || TURNSTILE_SECRET_KEY)) console.warn('[captcha] off: set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY.');

export const siteKey = on ? TURNSTILE_SITE_KEY : null;

export async function checkCaptcha(token) {
  if (!on) return 'ok';
  if (typeof token !== 'string' || !token || token.length > 2048) return 'failed';
  try {
    const res = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: TURNSTILE_SECRET_KEY, response: token }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json();
    if (data.success === true) return 'ok';
    const codes = data['error-codes'] || [];
    if (!codes.some((c) => /secret|internal-error/.test(c))) return 'failed';
    console.error('[captcha] Cloudflare said:', codes.join(', '));
  } catch (err) {
    console.error('[captcha]', err.message);
  }
  return 'down';
}
