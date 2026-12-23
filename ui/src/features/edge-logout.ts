/** Where to go after signing out: the front door's own sign-out when the server names it. */
export function edgeLogoutFrom(body: unknown): string {
  const edge = (body as { edgeLogout?: unknown } | null)?.edgeLogout;
  return typeof edge === 'string' && edge.startsWith('/.auth/logout?') ? edge : '/';
}
