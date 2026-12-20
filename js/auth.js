// Warcraft Logs OAuth login using PKCE (no client secret needed, safe for a static site).

const TOKEN_KEY = 'fla.token';
const PKCE_KEY = 'fla.pkce';

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64url(a);
}

export function redirectUri() {
  return location.origin + location.pathname;
}

export function getToken() {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY));
    if (t && t.accessToken && t.expiresAt > Date.now() + 60000) return t.accessToken;
  } catch (e) { /* ignore */ }
  return null;
}

export function logout() {
  localStorage.removeItem(TOKEN_KEY);
}

export async function login(cfg, clientId) {
  const verifier = randomString(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = randomString(16);
  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, hash: location.hash }));
  const p = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  location.assign(`https://${cfg.authHost}/oauth/authorize?${p}`);
}

// Call on page load. Returns true if a login just completed.
export async function handleRedirect(cfg, clientId) {
  const q = new URLSearchParams(location.search);
  const code = q.get('code');
  const err = q.get('error');
  if (!code && !err) return false;

  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(PKCE_KEY)); } catch (e) { /* ignore */ }
  sessionStorage.removeItem(PKCE_KEY);
  history.replaceState(null, '', redirectUri() + ((saved && saved.hash) || ''));

  if (err) throw new Error('Warcraft Logs login was refused: ' + err);
  if (!saved || saved.state !== q.get('state')) throw new Error('Login state mismatch, please try logging in again.');

  const res = await fetch(`https://${cfg.authHost}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code_verifier: saved.verifier,
      redirect_uri: redirectUri(),
      code,
    }),
  });
  if (!res.ok) throw new Error(`Login token exchange failed (HTTP ${res.status}).`);
  const j = await res.json();
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    accessToken: j.access_token,
    expiresAt: Date.now() + (j.expires_in || 3600) * 1000,
  }));
  return true;
}
