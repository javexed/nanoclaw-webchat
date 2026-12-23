import { describe, expect, it } from 'vitest';
import { edgeLogoutFrom } from './edge-logout.js';

describe('edgeLogoutFrom', () => {
  it('goes to the front door sign-out only when the server names it', () => {
    expect(edgeLogoutFrom({ ok: true, edgeLogout: '/.auth/logout?post_logout_redirect_uri=/' })).toBe(
      '/.auth/logout?post_logout_redirect_uri=/',
    );
    expect(edgeLogoutFrom({ ok: true })).toBe('/');
    expect(edgeLogoutFrom(null)).toBe('/');
    expect(edgeLogoutFrom({ edgeLogout: 'https://evil.example/' })).toBe('/');
  });
});
