import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_SKILL_FILES, NotASkillError, fetchGithubDir } from './server/skill-sources.js';

/** A fake GitHub: `tree` maps file paths to sizes; serves contents, trees and downloads. */
function fakeGithub(tree: Record<string, number>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    calls.push(url.pathname);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const contents = url.pathname.match(/^\/repos\/o\/r\/contents\/?(.*)$/);
    if (contents) {
      const dir = decodeURI(contents[1]);
      const prefix = dir ? dir + '/' : '';
      const seen = new Map<string, { type: string; path: string; download_url: string | null; size: number }>();
      for (const [p, size] of Object.entries(tree)) {
        if (!p.startsWith(prefix)) continue;
        const [head, ...rest] = p.slice(prefix.length).split('/');
        const full = prefix + head;
        if (rest.length) seen.set(full, { type: 'dir', path: full, download_url: null, size: 0 });
        else
          seen.set(full, {
            type: 'file',
            path: full,
            download_url: `https://raw.githubusercontent.com/o/r/main/${full}`,
            size,
          });
      }
      return json([...seen.values()]);
    }
    if (url.pathname.startsWith('/repos/o/r/git/trees/')) {
      return json({ tree: Object.keys(tree).map((path) => ({ path, type: 'blob' })) });
    }
    if (url.hostname === 'raw.githubusercontent.com') return new Response('x');
    return new Response('not found', { status: 404 });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchGithubDir as a skill import', () => {
  it('imports a skill of more than 60 files', async () => {
    const tree: Record<string, number> = { 'skills/big/SKILL.md': 10 };
    for (let i = 0; i < 75; i++) tree[`skills/big/reference/f${i}.md`] = 10;
    fakeGithub(tree);
    const files = await fetchGithubDir('o', 'r', 'main', 'skills/big', { skill: true });
    expect(files).toHaveLength(76);
    expect(files.some((f) => f.rel === 'SKILL.md')).toBe(true);
  });

  it('still refuses a skill over the file cap', async () => {
    const tree: Record<string, number> = { 'SKILL.md': 1 };
    for (let i = 0; i <= MAX_SKILL_FILES; i++) tree[`ref/f${i}.md`] = 1;
    fakeGithub(tree);
    await expect(fetchGithubDir('o', 'r', 'main', '', { skill: true })).rejects.toThrow(/Too many files/);
  });

  it('names a collection of skills at once, without walking it', async () => {
    const calls = fakeGithub({
      'README.md': 1,
      'Tosca/a/claude/skills/one/SKILL.md': 1,
      'Tosca/a/claude/skills/two/SKILL.md': 1,
      'Tosca/b/cursor/skills/three/SKILL.md': 1,
    });
    const err = await fetchGithubDir('o', 'r', 'main', '', { skill: true }).catch((e) => e);
    expect(err).toBeInstanceOf(NotASkillError);
    expect(err.message).toBe("This repo holds 3 skills. Import one skill's folder, or add the repo as a skill source.");
    expect(calls.filter((c) => c.includes('/contents'))).toHaveLength(1);
  });

  it('says folder for a folder URL, and points at a lone skill in a subfolder', async () => {
    fakeGithub({
      'Tosca/x/skills/one/SKILL.md': 1,
      'Tosca/x/skills/two/SKILL.md': 1,
      'Tosca/y/skills/solo/SKILL.md': 1,
    });
    await expect(fetchGithubDir('o', 'r', 'main', 'Tosca/x', { skill: true })).rejects.toThrow(
      /^This folder holds 2 skills/,
    );
    await expect(fetchGithubDir('o', 'r', 'main', 'Tosca/y', { skill: true })).rejects.toThrow(
      /skill is in a subfolder/,
    );
  });

  it('keeps the old message when there is no skill at all', async () => {
    fakeGithub({ 'docs/readme.md': 1 });
    await expect(fetchGithubDir('o', 'r', 'main', 'docs', { skill: true })).rejects.toThrow(/no SKILL\.md/);
  });

  it('fetches a non-skill folder as before when not asked to check', async () => {
    fakeGithub({ 'templates/t1/agent.json': 1 });
    const files = await fetchGithubDir('o', 'r', 'main', 'templates/t1');
    expect(files.map((f) => f.rel)).toEqual(['agent.json']);
  });
});
