// ── Auth & onboarding ────────────────────────────────────────────────────────
// The login screen, the bearer-token path, and the first-run onboarding gate
// that decides whether the wizard opens.
import { $ } from '../core/dom.js';
import { permsCreateChannelTouched } from './perms-list-state.js';
import { showToast } from '../core/toast.js';
import { apiJson, authFetch, getAuthToken, setAuthToken } from '../core/api.js';
import { state } from '../core/state.js';
import { connect } from '../core/ws.js';
import { checkSessionExpired, settleStaleToken } from '../core/session-expiry.js';
import { loadLearningMaster } from './learn.js';
import { rememberServerAuthHint } from './members.js';
import { enableWebPush } from './settings.js';
import { initSttFeature, loadTtsConfig } from './voice.js';
import { maybeAutoOpenWizard } from './wizard.js';

/** Supplied by provideAuthDeps in composition-root.ts. `any` marks a signature not yet typed, not an opt-out of checking. */
export interface AuthDeps {
  permsRefreshCreateUI: () => any;
}

const deps = {} as AuthDeps;

/** Wire the composition-root helpers this module calls. Call once at startup. */
export function provideAuthDeps(provided: Partial<AuthDeps>): void {
  Object.assign(deps, provided);
}

/**
 * Four outcomes, not two: 'ok' | 'unauthenticated' | 'unreachable' | 'expired'
 * (a sign-in front door's session ended: session-expiry.ts takes it from there).
 *
 * The SW serves the shell cache-first but `/api/` bypasses it, so on a cold
 * start (radio waking, Tailscale not up, host mid-restart) this probe can fail
 * for a user who is authenticated. Only a real 401/403 sends anyone to the login
 * screen; anything else retries briefly, then defers to the WS reconnect + banner.
 */
export async function checkAuth() {
  // Always ask, localhost included: the server signs loopback in only when no
  // other sign-in method is configured.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const headers = getAuthToken() ? { Authorization: `Bearer ${getAuthToken()}` } : {};
      // redirect: 'manual' — a sign-in front door's redirect to its login page is an answer
      // ('expired'), not the network error following it cross-origin would make it.
      const res = await fetch('/api/auth/check', {
        headers: headers as HeadersInit,
        cache: 'no-store',
        redirect: 'manual',
      });
      if (res.type === 'opaqueredirect') return 'expired';
      if (res.ok) return 'ok';
      // The front door's stored token lapsed: renew it, then ask again.
      if (res.status === 401 && res.headers.get('x-webchat-auth-hint') === 'token-stale') {
        if (await settleStaleToken()) return 'stale';
        continue;
      }
      // A real verdict from the server — stop retrying, show the login screen.
      if (res.status === 401 || res.status === 403) return 'unauthenticated';
      // Anything else (502 while the host restarts, other 5xx) is worth a retry.
    } catch {
      // Network error — retry.
    }
    if (!navigator.onLine) break; // no point spinning with no network
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  return 'unreachable';
}

/**
 * We entered the app without a verdict (see checkAuth). Once the network is
 * genuinely back, settle it: a real 401/403 means show the login screen after
 * all. Runs at most once, and only while still on the optimistic path.
 */
export async function reprobeAuthWhenOnline() {
  if (!navigator.onLine) {
    await new Promise((r) => window.addEventListener('online', r, { once: true }));
  }
  const verdict = await checkAuth();
  if (verdict === 'stale') return; // the banner has it
  if (verdict === 'expired') {
    void checkSessionExpired();
    return;
  }
  if (verdict !== 'unauthenticated') return; // 'ok', or still unreachable — leave the banner to it
  $('#login-screen')!.hidden = false;
  $('#app')!.hidden = true;
  void applyLoginHint();
}

// Shared post-auth entry: reveal the app, open the socket, and run first-run
// hooks. Called from BOTH initApp (reload with a stored token) and the login
// form (fresh token entry) — the wizard must auto-open in both, not only on a
// later reload, or a just-logged-in owner never sees it.
export function enterAuthedApp() {
  $('#login-screen')!.hidden = true;
  $('#app')!.hidden = false;
  connect();
  // Cache the server's auth mode so the connection-lost banner can suggest
  // Tailscale later, even if the network drops (authed users skip the login
  // screen where applyLoginHint would otherwise cache it).
  void cacheAuthHint();
  // Re-subscribe to push silently once permission is granted; the first grant
  // needs a user gesture (the Settings toggle).
  if (state.settings?.notifications && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    enableWebPush();
  }
  // First-run: owner/global-admin sees the setup wizard once until finished.
  void maybeAutoOpenWizard();
  // Nudge to retire the shared bearer token once a stronger identity is live.
  void maybeSuggestBearerRetire();
  // Voice dictation: reveal the mic when the server has an STT backend.
  void initSttFeature();
  // Learning master: gate the 🎓 controls workspace-wide.
  void loadLearningMaster();
  // Probe whether server-backed TTS is available so agent bubbles can offer a
  // play control (falls back to the browser's Web Speech voices when off).
  void loadTtsConfig();
}

// ── Suggest retiring the bearer token once a stronger identity is live ───────
// Fires when THIS session authenticated via Tailscale/proxy (not bearer), the
// shared bearer token is still active, and an alternative method works.
// Dismissible; the same control lives in Admin → Sign-in.
let bearerRetireWired = false;

async function maybeSuggestBearerRetire() {
  const banner = $('#bearer-retire-banner');
  if (!banner) return;
  if (localStorage.getItem('nanoclaw-bearer-retire-dismissed') === '1') return;
  let info: any = null;
  try {
    info = await apiJson('/api/webchat/auth'); // owner/global-admin only (403 otherwise)
  } catch {
    info = null;
  }
  // Only when the token is still live, an alternative can authenticate, AND this
  // very session is non-bearer — otherwise the retire endpoint would refuse it.
  if (!info || !info.bearerActive || !info.canDisableBearer || info.sessionSource === 'bearer') return;

  if (!bearerRetireWired) {
    bearerRetireWired = true;
    $('#bearer-retire-disable')?.addEventListener('click', () => retireBearerFromBanner());
    $('#bearer-retire-dismiss')?.addEventListener('click', () => {
      localStorage.setItem('nanoclaw-bearer-retire-dismissed', '1');
      banner.hidden = true;
    });
  }
  banner.hidden = false;
}

async function retireBearerFromBanner() {
  const banner = $('#bearer-retire-banner');
  const btn = $('#bearer-retire-disable')! as HTMLInputElement;
  if (btn) (btn as HTMLInputElement).disabled = true;
  try {
    const r = await authFetch('/api/webchat/auth/bearer', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Webchat-CSRF': '1' },
      body: JSON.stringify({ active: false }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      showToast('Bearer token disabled — access is via Tailscale/SSO', { kind: 'success' });
      localStorage.setItem('nanoclaw-bearer-retire-dismissed', '1');
      if (banner) banner.hidden = true;
    } else {
      showToast(data.error || 'Could not disable the bearer token', { kind: 'error', timeout: 8000 });
    }
  } catch {
    showToast('Connection failed', { kind: 'error' });
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Best-effort: cache the server's auth mode even for already-authenticated
// users who never see the login screen (so applyLoginHint never runs for them).
async function cacheAuthHint() {
  try {
    const r = await fetch('/api/auth/info');
    if (r.ok) {
      const info = await r.json();
      rememberServerAuthHint(info.methods, info.internetProbe);
    }
  } catch {}
}

/**
 * Fetch `/api/auth/info` and rewrite the login subtitle so the user knows
 * what's expected (Tailscale on this device vs token entry vs server
 * misconfig) instead of facing a generic token prompt.
 */
export async function applyLoginHint() {
  let info;
  try {
    const r = await fetch('/api/auth/info');
    if (!r.ok) return;
    info = await r.json();
  } catch {
    return;
  }
  const subtitle = $('.login-subtitle')!;
  subtitle.hidden = false; // default visible; a branch below may hide it
  const m = info.methods || {};
  rememberServerAuthHint(m, info.internetProbe);

  // Hide the token entry path when the server has no bearer method
  // configured — a tailscale-only or proxy-only deployment shouldn't show
  // a token field that can never work.
  if (!m.bearer) {
    $('#login-form')!.hidden = true;
  }

  // Reached at localhost on an install that signs people in over Tailscale:
  // point at the address where this person IS signed in. (A page load is
  // redirected there already; this covers the rest.)
  if (typeof info.tailnetUrl === 'string' && /^https?:\/\//.test(info.tailnetUrl)) {
    subtitle.textContent = 'This install signs you in over Tailscale. Open it at ';
    const a = document.createElement('a');
    a.href = info.tailnetUrl;
    a.textContent = info.tailnetUrl.replace(/^https?:\/\//, '');
    subtitle.append(a, '.');
    $('#login-form')!.hidden = true;
    return;
  }
  // The server's own OIDC sign-in (Admin → Sign-in): a button alongside
  // whatever else is offered.
  const sso = $('#login-microsoft')!;
  sso.hidden = !m.oidcLogin;
  sso.textContent = `Sign in with ${info.oidcName || 'SSO'}`;
  if (m.oidcLogin && !m.bearer && !(m.tailscale && info.tailscaleHealthy)) {
    subtitle.textContent = 'Sign in with your work account.';
    return;
  }
  if (m.tailscale && info.tailscaleHealthy) {
    // The common case: tailscale is set up on the server; the user just
    // needs Tailscale running on the device they're reading this on.
    subtitle.textContent =
      'Tailscale should sign you in automatically — make sure it’s running on this device, then refresh.';
  } else if (m.tailscale && !info.tailscaleHealthy) {
    // The rare case: server-side Tailscale is actually down — no prose, the token
    // box speaks for itself.
    subtitle.hidden = true;
  } else if (m.proxy && !m.bearer) {
    subtitle.innerHTML =
      "Couldn't sign you in — your reverse proxy didn't pass an identity through. " +
      'Try refreshing, or ask whoever sent you the link.';
  } else if (m.bearer) {
    subtitle.textContent = 'Enter the access token you were given below.';
  } else {
    subtitle.textContent = "This server isn't ready to sign anyone in yet. Whoever installed it needs to finish setup.";
    $('#login-form')!.hidden = true;
  }
}

let serverAuthMethods: any = null;

export async function ensureServerAuthMethods() {
  if (serverAuthMethods) return serverAuthMethods;
  try {
    const r = await fetch('/api/auth/info');
    if (r.ok) serverAuthMethods = (await r.json()).methods || null;
  } catch {}
  return serverAuthMethods;
}

export function applyCreateAuthDefault() {
  const m = serverAuthMethods || {};
  // Don't clobber a prefix the admin picked by hand (the change listener marks
  // it touched); this only steers the untouched default.
  if (!permsCreateChannelTouched.value) {
    $<HTMLInputElement>('#perms-create-channel')!.value = m.tailscale ? 'webchat:tailscale' : 'webchat';
  }
  const hint = $('#perms-create-method-hint')!;
  if (m.tailscale) {
    hint.textContent = 'This install signs people in via Tailscale — they appear as webchat:tailscale:<email>.';
  } else if (m.proxy) {
    hint.textContent =
      'This install signs people in via SSO / reverse proxy (e.g. Entra ID) — they appear as webchat:<email>.';
  } else if (m.bearer) {
    hint.textContent =
      'This install uses a shared bearer token — per-user ids only differ when a proxy or Tailscale also fronts it.';
  } else {
    hint.textContent = '';
  }
  deps.permsRefreshCreateUI();
}

// ── Panel wiring ─────────────────────────────────────────────────────────────
// The sign-in surface: the login form submit, its error line and the token field.
// Called from composition-root.ts at its place in boot order rather than run at module scope (check-boot-order.sh).

/** The login form's only error surface — guarded once instead of at four sites. */
function showLoginError(message: string): void {
  const el = $('#login-error');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

export function wireAuthPanel(): void {
  const tokenInput = $<HTMLInputElement>('#login-token');
  $<HTMLFormElement>('#login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = tokenInput?.value.trim() ?? '';
    if (!token) return;
    // Test the token
    try {
      const res = await fetch('/api/auth/check', { headers: { Authorization: `Bearer ${token}` } });
      if (res.ok) {
        setAuthToken(token);
        sessionStorage.setItem('nanoclaw-token', token);
        enterAuthedApp();
      } else {
        showLoginError('Invalid token');
      }
    } catch {
      showLoginError('Connection failed');
    }
  });
}
