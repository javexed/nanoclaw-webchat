/**
 * Builds without a registry request when the builder has the base already
 * (build-bases.ts), and Docker Hub's limit in plain words (docker.ts).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, describe, expect, it, vi } from 'vitest';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-bases-'));
vi.mock('../../config.js', async (orig) => ({ ...(await orig<object>()), DATA_DIR: DATA }));

const { cachedBases, forgetBases, pinFroms, readBases, resolvedBases, writeBases } = await import('./build-bases.js');
const { normalizeRef, pullLimitMessage } = await import('./docker.js');

afterAll(() => fs.rmSync(DATA, { recursive: true, force: true }));

const D = `sha256:${'a'.repeat(64)}`;
const E = `sha256:${'b'.repeat(64)}`;

describe('base images by the digest the builder already has', () => {
  it('names references the way the registry does', () => {
    expect(normalizeRef('node:20-alpine')).toBe('docker.io/library/node:20-alpine');
    expect(normalizeRef('nginx')).toBe('docker.io/library/nginx:latest');
    expect(normalizeRef('bitnami/redis:7')).toBe('docker.io/bitnami/redis:7');
    expect(normalizeRef('ghcr.io/o/app:1')).toBe('ghcr.io/o/app:1');
    expect(normalizeRef('localhost:5000/x')).toBe('localhost:5000/x:latest');
    expect(normalizeRef(`node:20@${D}`)).toBe(`docker.io/library/node:20@${D}`);
  });

  it('pins each FROM it knows; leaves stages, ARGs, scratch, pinned and unknown ones as written', () => {
    const bases = { 'docker.io/library/node:20-alpine': D, 'docker.io/library/nginx:1.27-alpine': E };
    const text = [
      'ARG BASE=node:20-alpine',
      'FROM node:20-alpine AS build',
      'RUN npm ci',
      'FROM --platform=$BUILDPLATFORM docker.io/library/nginx:1.27-alpine AS web',
      'FROM build AS test',
      'FROM ${BASE}',
      'FROM scratch',
      `FROM node:20-alpine@${E}`,
      'FROM python:3.12',
      '  from node:20-alpine',
    ].join('\n');
    expect(pinFroms(text, bases).split('\n')).toEqual([
      'ARG BASE=node:20-alpine',
      `FROM node:20-alpine@${D} AS build`,
      'RUN npm ci',
      `FROM --platform=$BUILDPLATFORM docker.io/library/nginx:1.27-alpine@${E} AS web`,
      'FROM build AS test',
      'FROM ${BASE}',
      'FROM scratch',
      `FROM node:20-alpine@${E}`,
      'FROM python:3.12',
      `  from node:20-alpine@${D}`,
    ]);
    expect(pinFroms(text, {})).toBe(text);
  });

  it('learns what each tag resolved to from the build output', () => {
    const out = [
      '#4 [internal] load metadata for docker.io/library/node:20-alpine',
      `#5 [build 1/6] FROM docker.io/library/node:20-alpine@${D}`,
      `#9 [stage-1 1/2] FROM docker.io/library/nginx:1.27-alpine@${E}`,
      `#9 resolve docker.io/library/nginx:1.27-alpine@${E} 0.1s done`,
    ].join('\n');
    expect(resolvedBases(out)).toEqual({
      'docker.io/library/node:20-alpine': D,
      'docker.io/library/nginx:1.27-alpine': E,
    });
  });

  it('falls back to what the builder cache says it pulled, unless a tag was pulled twice', () => {
    const du = [
      `Description:  pulled from docker.io/library/node:20-alpine@${D}`,
      `Description:  pulled from docker.io/library/node:20-alpine@${D}`,
      `Description:  pulled from docker.io/library/nginx:1.27@${D}`,
      `Description:  pulled from docker.io/library/nginx:1.27@${E}`,
      'Description:  mount / from exec /bin/sh -c npm ci',
    ].join('\n');
    expect(cachedBases(du)).toEqual({ 'docker.io/library/node:20-alpine': D });
  });

  it('never takes a digest from what a build step printed or quotes', () => {
    const forged = `sha256:${'f'.repeat(64)}`;
    const out = [
      `#5 [build 1/6] FROM docker.io/library/node:20-alpine@${D}`,
      `#7 0.214 FROM docker.io/library/node:20-alpine@${forged}`,
      `#7 0.215 #5 [build 1/6] FROM docker.io/library/nginx:1.27-alpine@${forged}`,
      `#7 0.216 x\r#6 [1/2] FROM docker.io/library/redis:7@${forged}`,
      `#7 [build 2/6] RUN echo FROM docker.io/library/python:3.12@${forged}`,
    ].join('\n');
    expect(resolvedBases(out)).toEqual({ 'docker.io/library/node:20-alpine': D });
    const du = [
      `Description:  mount / from exec /bin/sh -c echo pulled from docker.io/library/node:20-alpine@${forged}`,
      `Description:  pulled from docker.io/library/nginx:1.27@${D} pulled from docker.io/library/redis:7@${forged}`,
    ].join('\n');
    expect(cachedBases(du)).toEqual({});
  });

  it('keeps them per builder, and forgets them with its cache', () => {
    expect(readBases('ncb-x')).toEqual({});
    writeBases('ncb-x', { 'docker.io/library/node:20-alpine': D, bad: 'not-a-digest' });
    expect(readBases('ncb-x')).toEqual({ 'docker.io/library/node:20-alpine': D });
    forgetBases('ncb-x');
    expect(readBases('ncb-x')).toEqual({});
  });

  it('says plainly when Docker Hub refuses for its pull limit', () => {
    expect(
      pullLimitMessage(
        'ERROR: unexpected status from HEAD request to https://registry-1.docker.io/v2/library/node/manifests/20-alpine: 429 Too Many Requests',
      ),
    ).toBe("Docker Hub's pull limit is used up; try again within the hour");
    expect(pullLimitMessage('toomanyrequests: You have reached your pull rate limit.')).not.toBeNull();
    expect(pullLimitMessage('manifest unknown')).toBeNull();
  });
});
