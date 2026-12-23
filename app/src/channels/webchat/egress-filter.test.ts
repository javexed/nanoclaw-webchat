/**
 * The egress filter over real sockets: a local agent's proxy client on one
 * side, a stand-in OneCLI gateway on the other.
 */
import net from 'net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __resetWorkloadTunnelsForTest, registerWorkloadTunnel } from './workload-tunnel.js';

import {
  connectBuild,
  __setOllamaTargetsForTest,
  __setResolverForTest,
  BUILD_SESSION,
  inOwnNetwork,
  isOllamaTarget,
  ollamaPin,
  parseProxyHead,
  serveModelPort,
  serveProxyClient,
  type EgressFilterDeps,
} from './egress-filter.js';
import { keyTargetFor, registerKeyTargets } from './egress-key-targets.js';
import { __resetRunnerEgressForTest, __setRunnerEgressForTest, allowlistFor, listBlocked } from './egress-policy.js';

let gateway: net.Server;
let gwPort: number;
let seen: string[];
let filter: net.Server;
let filterPort: number;
let deps: EgressFilterDeps;

beforeEach(async () => {
  __resetRunnerEgressForTest();
  seen = [];
  gateway = net.createServer((sock) => {
    let head = Buffer.alloc(0);
    const onData = (d: Buffer): void => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.off('data', onData);
      seen.push(head.subarray(0, end).toString());
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = head.subarray(end + 4);
      if (rest.length) sock.write(Buffer.concat([Buffer.from('echo:'), rest]));
      sock.on('data', (x) => sock.write(Buffer.concat([Buffer.from('echo:'), x])));
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });
  gwPort = await new Promise<number>((r) =>
    gateway.listen(0, '127.0.0.1', () => r((gateway.address() as net.AddressInfo).port)),
  );
  deps = {
    identify: async (ip) => (ip.includes('127.0.0.1') ? { agentGroupId: 'ag-1', sessionId: 's1' } : null),
    gateway: () => ({ host: '127.0.0.1', port: gwPort }),
    mode: async () => 'host-only',
    allowlist: async () => ['registry.npmjs.org'],
  };
  filter = net.createServer((sock) => void serveProxyClient(sock, deps));
  filterPort = await new Promise<number>((r) =>
    filter.listen(0, '127.0.0.1', () => r((filter.address() as net.AddressInfo).port)),
  );
});

afterEach(() => {
  filter.close();
  gateway.close();
  __resetRunnerEgressForTest();
  __setOllamaTargetsForTest([]);
  __setResolverForTest(null);
});

const cred = `Proxy-Authorization: Basic ${Buffer.from('x:aoc_tok').toString('base64')}`;
function ask(request: string, then?: string): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(filterPort, '127.0.0.1', () => c.write(request));
    let got = '';
    c.on('data', (d) => {
      got += d.toString();
      if (then && got.includes('200 Connection Established') && !got.includes('echo:')) c.write(then);
      if (got.includes('echo:')) c.end();
    });
    c.on('close', () => resolve(got));
    c.on('error', () => resolve(got));
    setTimeout(() => c.destroy(), 1500);
  });
}

describe('egress filter', () => {
  it('an allowed CONNECT reaches the gateway with the credential the container presented, and pipes both ways', async () => {
    const got = await ask(
      `CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n${cred}\r\n\r\n`,
      'hello',
    );
    expect(got).toContain('200 Connection Established');
    expect(got).toContain('echo:hello');
    expect(seen[0]).toContain('CONNECT registry.npmjs.org:443 HTTP/1.1');
    expect(seen[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from('x:aoc_tok').toString('base64')}`);
  });

  it('the model is always reachable under the allowlist', async () => {
    const got = await ask(`CONNECT api.anthropic.com:443 HTTP/1.1\r\n${cred}\r\n\r\n`, 'm');
    expect(got).toContain('200 Connection Established');
  });

  it('an unlisted host is refused with a 403 that names it, recorded, and the gateway is never dialled', async () => {
    const got = await ask(`CONNECT paste.example:443 HTTP/1.1\r\n${cred}\r\n\r\n`);
    expect(got).toMatch(/^HTTP\/1.1 403 Forbidden/);
    expect(got).toContain('paste.example is not on the allowlist');
    expect(seen).toEqual([]);
    expect(listBlocked().map((b) => [b.host, b.agentGroupIds])).toEqual([['paste.example', ['ag-1']]]);
  });

  it("an agent's own hosts add to the install list for that agent only", async () => {
    __setRunnerEgressForTest({ allowlist: ['registry.npmjs.org'], agentHosts: { 'ag-1': ['pkgs.example.org'] } });
    deps.allowlist = allowlistFor;
    expect(await ask(`CONNECT pkgs.example.org:443 HTTP/1.1\r\n${cred}\r\n\r\n`, 'x')).toContain(
      '200 Connection Established',
    );
    expect(await ask(`CONNECT registry.npmjs.org:443 HTTP/1.1\r\n${cred}\r\n\r\n`, 'y')).toContain(
      '200 Connection Established',
    );
    deps.identify = async () => ({ agentGroupId: 'ag-2', sessionId: 's2' });
    expect(await ask(`CONNECT pkgs.example.org:443 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403 Forbidden');
    // Model only ignores both lists.
    deps.identify = async () => ({ agentGroupId: 'ag-1', sessionId: 's1' });
    deps.mode = async () => 'none';
    expect(await ask(`CONNECT pkgs.example.org:443 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403 Forbidden');
  });

  it('model only refuses even listed hosts', async () => {
    deps.mode = async () => 'none';
    const got = await ask(`CONNECT registry.npmjs.org:443 HTTP/1.1\r\n${cred}\r\n\r\n`);
    expect(got).toContain('403 Forbidden');
    expect(got).toContain('only the model');
  });

  it('an unknown container, and a request without credentials, are refused', async () => {
    deps.identify = async () => null;
    expect(await ask(`CONNECT registry.npmjs.org:443 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('not known to NanoClaw');
    expect(await ask(`CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n`)).toContain('407 Proxy Authentication Required');
    expect(seen).toEqual([]);
  });

  // Not a CONNECT tunnel with the request inside: the gateway reads every
  // tunnel as TLS, and Claude Code's calls to the router behind it (plain HTTP)
  // came back as garbage ("Received HTTP/0.9"), so a cloud model never answered.
  it('a plain-HTTP request goes to the gateway as to any proxy: absolute form, the agent credentials, one request', async () => {
    deps.allowlist = async () => ['plain.example'];
    await ask(
      `GET http://plain.example/pkg?x=1 HTTP/1.1\r\nHost: plain.example\r\n${cred}\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n`,
    );
    expect(seen[0]).toBe(
      `GET http://plain.example/pkg?x=1 HTTP/1.1\r\nHost: plain.example\r\nConnection: close\r\n${cred}`,
    );
  });

  it('forwards the request body and nothing after it on the connection', async () => {
    deps.allowlist = async () => ['plain.example'];
    const got = await ask(
      `POST http://plain.example/x HTTP/1.1\r\nHost: plain.example\r\nContent-Length: 4\r\n${cred}\r\n\r\nbody` +
        `GET http://evil.example/ HTTP/1.1\r\nHost: evil.example\r\n\r\n`,
    );
    expect(got).toContain('echo:body');
    expect(got).not.toContain('evil.example');
  });

  // The policy checks the request line's host; a different Host header must not
  // travel with it, or whatever reads Host (the gateway picking a credential to
  // inject, a virtual host) could be steered somewhere the allowlist never saw.
  it("sends the checked host as Host, never the client's own", async () => {
    deps.allowlist = async () => ['plain.example'];
    await ask(`GET http://plain.example/x HTTP/1.1\r\nHost: router:4000\r\n${cred}\r\n\r\n`);
    expect(seen[0]).toContain('GET http://plain.example/x HTTP/1.1\r\nHost: plain.example\r\n');
    expect(seen[0]).not.toContain('router:4000');
  });

  it('a head with a bare LF, a bare CR or a NUL inside a line is refused before the gateway', async () => {
    deps.allowlist = async () => ['plain.example'];
    for (const sneak of ['X-A: b\nTransfer-Encoding: chunked', 'X-A: b\rTransfer-Encoding: chunked', 'X-A: b\0c']) {
      const got = await ask(
        `POST http://plain.example/x HTTP/1.1\r\nHost: plain.example\r\n${sneak}\r\nContent-Length: 4\r\n${cred}\r\n\r\nbody`,
      );
      expect(got).toMatch(/^HTTP\/1.1 400 Bad Request/);
    }
    expect(seen).toEqual([]);
  });

  it('a client that goes away mid-body closes the gateway side too', async () => {
    deps.allowlist = async () => ['plain.example'];
    const gatewayClosed = new Promise<boolean>((resolve) => {
      gateway.on('connection', (sock) => sock.on('close', () => resolve(true)));
      setTimeout(() => resolve(false), 3000);
    });
    const c = net.connect(filterPort, '127.0.0.1', () =>
      c.write(
        `POST http://plain.example/x HTTP/1.1\r\nHost: plain.example\r\nContent-Length: 100000\r\n${cred}\r\n\r\npartial`,
      ),
    );
    c.on('error', () => {});
    for (let i = 0; i < 100 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(seen).toHaveLength(1);
    c.destroy();
    expect(await gatewayClosed).toBe(true);
  });

  // The body of a resumed Claude session (hundreds of KB) arrives in many
  // chunks while the filter still awaits its checks; those chunks were dropped
  // and the gateway waited for the rest until the turn timed out.
  it('forwards a body that arrives in pieces while the checks run, every byte of it', async () => {
    const SIZE = 200_000;
    let received = 0;
    let done!: () => void;
    const all = new Promise<void>((r) => (done = r));
    const sink = net.createServer((sock) => {
      let inHead = true;
      let pending = Buffer.alloc(0);
      sock.on('data', (d: Buffer) => {
        if (inHead) {
          pending = Buffer.concat([pending, d]);
          const end = pending.indexOf('\r\n\r\n');
          if (end < 0) return;
          inHead = false;
          received += pending.length - end - 4;
        } else received += d.length;
        if (received >= SIZE) done();
      });
      sock.on('error', () => {});
    });
    const sinkPort = await new Promise<number>((r) =>
      sink.listen(0, '127.0.0.1', () => r((sink.address() as net.AddressInfo).port)),
    );
    deps.gateway = () => ({ host: '127.0.0.1', port: sinkPort });
    // Slow checks: the body keeps arriving while they run.
    deps.allowlist = () => new Promise((r) => setTimeout(() => r(['plain.example']), 150));
    const c = net.connect(filterPort, '127.0.0.1');
    c.on('error', () => {});
    await new Promise((r) => c.once('connect', r));
    c.write(
      `POST http://plain.example/big HTTP/1.1\r\nHost: plain.example\r\nContent-Length: ${SIZE}\r\n${cred}\r\n\r\n`,
    );
    const piece = Buffer.alloc(10_000, 'x');
    for (let sent = 0; sent < SIZE; sent += piece.length) {
      c.write(piece);
      await new Promise((r) => setTimeout(r, 5));
    }
    await Promise.race([all, new Promise((r) => setTimeout(r, 4000))]);
    c.destroy();
    sink.close();
    expect(received).toBe(SIZE);
  });

  it('a non-default port stays in the request the gateway is sent', async () => {
    deps.always = async () => ['nanoclaw-litellm:4000'];
    await ask(
      `POST http://nanoclaw-litellm:4000/v1/messages HTTP/1.1\r\nHost: nanoclaw-litellm:4000\r\n${cred}\r\n\r\n`,
    );
    expect(seen[0]).toMatch(/^POST http:\/\/nanoclaw-litellm:4000\/v1\/messages HTTP\/1\.1\r\n/);
  });

  it('parses what it is given and refuses what it cannot proxy', () => {
    expect(parseProxyHead('CONNECT [::1]:443 HTTP/1.1')).toMatchObject({ kind: 'connect', host: '::1', port: 443 });
    expect(parseProxyHead('GET /local HTTP/1.1')).toMatchObject({ status: '501 Not Implemented' });
  });

  it('refuses a body whose length is stated twice, badly, or two ways', () => {
    const h = (extra: string) =>
      parseProxyHead(`POST http://registry.npmjs.org/x HTTP/1.1\r\nProxy-Authorization: Basic eDp5\r\n${extra}`);
    for (const extra of [
      'Content-Length: 5\r\nContent-Length: 50',
      'Content-Length: 5\r\nTransfer-Encoding: chunked',
      'Transfer-Encoding: chunked\r\nTransfer-Encoding: identity',
      'Content-Length: 5x',
    ]) {
      expect(h(extra)).toMatchObject({ error: 'ambiguous body length', status: '400 Bad Request' });
    }
    expect(h('Content-Length: 5')).toMatchObject({ kind: 'absolute', bodyLength: 5 });
    expect(h('Transfer-Encoding: chunked')).toMatchObject({ kind: 'absolute', bodyLength: null });
  });

  it('accepts chunked as the only transfer coding, and nothing else', () => {
    const h = (extra: string) =>
      parseProxyHead(`POST http://registry.npmjs.org/x HTTP/1.1\r\nProxy-Authorization: Basic eDp5\r\n${extra}`);
    for (const te of ['gzip', 'gzip, chunked', 'chunked, gzip', 'identity', 'xchunked', 'chunked;q=1', '']) {
      expect(h(`Transfer-Encoding: ${te}`)).toMatchObject({
        error: 'ambiguous body length',
        status: '400 Bad Request',
      });
    }
    expect(h('transfer-encoding:  CHUNKED ')).toMatchObject({ kind: 'absolute', bodyLength: null });
  });

  it('refuses a folded header or one with space before its colon', () => {
    const h = (extra: string) =>
      parseProxyHead(`POST http://registry.npmjs.org/x HTTP/1.1\r\nProxy-Authorization: Basic eDp5\r\n${extra}`);
    for (const extra of [
      'Transfer-Encoding : chunked',
      'Transfer-Encoding\t: chunked',
      'X-A: b\r\n Transfer-Encoding: chunked',
      'Content-Length: 5\r\n\tx',
    ]) {
      expect(h(extra)).toMatchObject({ error: 'malformed request head', status: '400 Bad Request' });
    }
    expect(h('User-Agent: a :b')).toMatchObject({ kind: 'absolute' });
  });

  it('refuses a destination that would smuggle a second line into the gateway request', () => {
    const smuggled = 'CONNECT [10.0.0.5:22 HTTP/1.1\nX: a.githubusercontent.com]:443 HTTP/1.1';
    expect(parseProxyHead(smuggled)).toHaveProperty('error');
    expect(parseProxyHead(smuggled)).not.toHaveProperty('kind');
    expect(parseProxyHead('GET http://a_b!c/ HTTP/1.1')).toMatchObject({ status: '400 Bad Request' });
  });
});

// Registered once for the file: ag-1 holds a key for ssh.example.test:22.
const keyTargets = new Map<string, Array<{ host: string; port: number; allowPrivate: boolean }>>();
registerKeyTargets(async (agentGroupId) => keyTargets.get(agentGroupId) ?? []);

describe('a deploy key’s target', () => {
  afterEach(() => keyTargets.clear());

  it('matches the agent’s own targets by host and port only', async () => {
    keyTargets.set('ag-1', [{ host: 'ssh.example.test', port: 22, allowPrivate: false }]);
    expect(await keyTargetFor('ag-1', 'SSH.example.test.', 22)).not.toBeNull();
    expect(await keyTargetFor('ag-1', 'ssh.example.test', 2222)).toBeNull();
    expect(await keyTargetFor('ag-2', 'ssh.example.test', 22)).toBeNull();
  });

  it('when several keys name a host, an install admin’s target decides', async () => {
    keyTargets.set('ag-1', [
      { host: 'a.example.test', port: 22, allowPrivate: false },
      { host: 'b.example.test', port: 22, allowPrivate: false },
      { host: 'a.example.test', port: 22, allowPrivate: true },
    ]);
    expect(await keyTargetFor('ag-1', 'a.example.test', 22)).toMatchObject({ allowPrivate: true });
    expect(await keyTargetFor('ag-1', 'b.example.test', 22)).toMatchObject({ allowPrivate: false });
  });

  it('opens a direct tunnel for the agent holding the key, in Allowlist mode, never via the gateway', async () => {
    const dialled: string[] = [];
    const upstream = net.createServer((sock) =>
      sock.on('data', (d) => sock.write(Buffer.concat([Buffer.from('echo:'), d]))),
    );
    const port = await new Promise<number>((r) =>
      upstream.listen(0, '127.0.0.1', () => r((upstream.address() as net.AddressInfo).port)),
    );
    deps.direct = async (host, p) => {
      dialled.push(`${host}:${p}`);
      return net.connect(port, '127.0.0.1');
    };
    keyTargets.set('ag-1', [{ host: 'ssh.example.test', port: 22, allowPrivate: false }]);
    const got = await ask(`CONNECT ssh.example.test:22 HTTP/1.1\r\n${cred}\r\n\r\n`, 'SSH-2.0-test\r\n');
    expect(got).toContain('200 Connection Established');
    expect(got).toContain('echo:SSH-2.0-test');
    expect(dialled).toEqual(['ssh.example.test:22']);
    expect(seen).toEqual([]);
    upstream.close();
  });

  it('is refused to another agent, and in Model only', async () => {
    keyTargets.set('ag-2', [{ host: 'ssh.example.test', port: 22, allowPrivate: false }]);
    expect(await ask(`CONNECT ssh.example.test:22 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403');
    keyTargets.set('ag-1', [{ host: 'ssh.example.test', port: 22, allowPrivate: false }]);
    deps.mode = async () => 'none';
    expect(await ask(`CONNECT ssh.example.test:22 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403');
    expect(seen).toEqual([]);
  });

  it('a scoped admin’s target may not reach a private address, even named literally', async () => {
    keyTargets.set('ag-1', [{ host: '10.0.0.5', port: 22, allowPrivate: false }]);
    const got = await ask(`CONNECT 10.0.0.5:22 HTTP/1.1\r\n${cred}\r\n\r\n`);
    expect(got).toContain('502');
    expect(got).toContain('not allowed directly');
  });
});

describe('the agent’s own workload addresses', () => {
  it('matches literal addresses in its CIDRs only', () => {
    expect(inOwnNetwork('198.18.3.12', ['198.18.3.12/32'])).toBe(true);
    expect(inOwnNetwork('198.18.3.13', ['198.18.3.12/32'])).toBe(false);
    expect(inOwnNetwork('198.18.4.12', ['198.18.3.0/24'])).toBe(false);
    expect(inOwnNetwork('web.example', ['198.18.3.0/24'])).toBe(false);
    expect(inOwnNetwork('198.18.3.12', [])).toBe(false);
    expect(inOwnNetwork('10.0.0.1', ['0.0.0.0/0'])).toBe(false);
  });

  it('dials them directly, even when the mode allows nothing, and never via the gateway', async () => {
    const svc = net.createServer((sock) =>
      sock.once('data', (d) => sock.end(`HTTP/1.1 200 OK\r\n\r\nsvc:${d.toString().split('\r\n')[0]}echo:`)),
    );
    const port = await new Promise<number>((r) =>
      svc.listen(0, '127.0.0.1', () => r((svc.address() as net.AddressInfo).port)),
    );
    deps.mode = async () => 'none';
    deps.ownNetworks = async () => ['127.0.0.1/32'];
    const got = await ask(`GET http://127.0.0.1:${port}/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${cred}\r\n\r\n`);
    expect(got).toContain('svc:GET /health HTTP/1.1');
    expect(seen).toEqual([]);
    deps.ownNetworks = async () => ['127.0.1.0/24'];
    expect(await ask(`GET http://127.0.0.1:${port}/ HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403');
    svc.close();
  });

  it('is not open to the agent’s builder', async () => {
    deps.identify = async () => ({ agentGroupId: 'ag-1', sessionId: BUILD_SESSION });
    deps.mode = async () => 'none';
    deps.ownNetworks = async () => ['127.0.0.1/32'];
    expect(await ask(`GET http://127.0.0.1:9/ HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403');
  });
});

describe('an agent’s workload builds', () => {
  beforeEach(() => {
    deps.identify = async () => ({ agentGroupId: 'ag-1', sessionId: BUILD_SESSION });
    deps.mode = async () => 'none';
  });

  it('reach no registry unless an owner opted this agent in: there is no install-wide list', async () => {
    deps.buildRegistries = async () => [];
    expect(await ask(`CONNECT ghcr.io:443 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403');
    const refused = await ask(`CONNECT registry-1.docker.io:443 HTTP/1.1\r\n${cred}\r\n\r\n`);
    expect(refused).toContain('403');
    // Says where a person turns it on, not a host command.
    expect(refused).toContain('an admin can turn on its source under Build sources in Agent → Apps');
    expect(seen).toEqual([]);
  });

  it('reach an opted-in registry directly, never through the credential gateway', async () => {
    const dialled: string[] = [];
    const upstream = net.createServer((sock) =>
      sock.on('data', (d) => sock.write(Buffer.concat([Buffer.from('echo:'), d]))),
    );
    const port = await new Promise<number>((r) =>
      upstream.listen(0, '127.0.0.1', () => r((upstream.address() as net.AddressInfo).port)),
    );
    deps.buildRegistries = async (g) => (g === 'ag-1' ? ['registry.example'] : []);
    deps.direct = async (host, p) => {
      dialled.push(`${host}:${p}`);
      return net.connect(port, '127.0.0.1');
    };
    const got = await ask(`CONNECT registry.example:443 HTTP/1.1\r\n${cred}\r\n\r\n`, 'blob');
    expect(got).toContain('200 Connection Established');
    expect(got).toContain('echo:blob');
    expect(dialled).toEqual(['registry.example:443']);
    expect(seen).toEqual([]);
    // Opted in for builds only: the agent itself is still held to its own policy.
    deps.identify = async () => ({ agentGroupId: 'ag-1', sessionId: 's1' });
    expect(await ask(`CONNECT registry.example:443 HTTP/1.1\r\n${cred}\r\n\r\n`)).toContain('403');
    upstream.close();
  });
});

describe('the agent\u2019s own stack on a worker', () => {
  afterEach(() => __resetWorkloadTunnelsForTest());

  it('is reached through the worker link, not a connection from this host', async () => {
    const svc = net.createServer((sock) =>
      sock.once('data', (d) => sock.end(`HTTP/1.1 200 OK\r\n\r\nremote:${d.toString().split('\r\n')[0]}`)),
    );
    const port = await new Promise<number>((r) =>
      svc.listen(0, '127.0.0.1', () => r((svc.address() as net.AddressInfo).port)),
    );
    const asked: string[] = [];
    // The stack's address (198.18.1.10) exists on the worker only; the "link" here is a TCP connection to svc.
    registerWorkloadTunnel(async (host, p) =>
      host === '198.18.1.10' ? () => (asked.push(`${host}:${p}`), net.connect(port, '127.0.0.1')) : null,
    );
    deps.mode = async () => 'none';
    deps.ownNetworks = async () => ['198.18.1.10/32'];
    const got = await ask(`GET http://198.18.1.10:8080/health HTTP/1.1\r\nHost: 198.18.1.10:8080\r\n${cred}\r\n\r\n`);
    expect(got).toContain('remote:GET /health HTTP/1.1');
    expect(asked).toEqual(['198.18.1.10:8080']);
    expect(seen).toEqual([]);
    svc.close();
  });
});

describe('a host-local model port', () => {
  // A stand-in model server on the host, reached through the bridge listener.
  async function throughModelPort(d: EgressFilterDeps): Promise<string> {
    const model = net.createServer((sock) => sock.end('model-says-hi'));
    const mPort = await new Promise<number>((r) =>
      model.listen(0, '127.0.0.1', () => r((model.address() as net.AddressInfo).port)),
    );
    const bridge = net.createServer((sock) => void serveModelPort(sock, 11434, { host: '127.0.0.1', port: mPort }, d));
    const bPort = await new Promise<number>((r) =>
      bridge.listen(0, '127.0.0.1', () => r((bridge.address() as net.AddressInfo).port)),
    );
    try {
      return await new Promise<string>((resolve) => {
        let got = '';
        const c = net.connect(bPort, '127.0.0.1');
        c.on('data', (x) => (got += x.toString()));
        c.on('close', () => resolve(got));
        c.on('error', () => resolve(got));
      });
    } finally {
      bridge.close();
      model.close();
    }
  }

  it("reaches the agent's own model", async () => {
    const d = {
      ...deps,
      mode: async () => 'none' as const,
      always: async () => ['api.anthropic.com', 'host.docker.internal:11434'],
    };
    expect(await throughModelPort(d)).toBe('model-says-hi');
  });

  it('is refused to an agent whose model it is not, and recorded', async () => {
    const d = { ...deps, mode: async () => 'none' as const, always: async () => ['api.anthropic.com'] };
    expect(await throughModelPort(d)).toBe('');
    expect(listBlocked().map((b) => [b.host, b.port])).toEqual([['host.docker.internal', 11434]]);
  });

  it('is refused to a caller the filter cannot identify', async () => {
    const d = { ...deps, identify: async () => null, always: async () => ['host.docker.internal:11434'] };
    expect(await throughModelPort(d)).toBe('');
  });
});

describe('a relay to a model on another machine', () => {
  // A stand-in for the model on the LAN behind a relay port; `d` is given the model's address.
  async function throughRelay(d: (model: string) => EgressFilterDeps): Promise<string> {
    const model = net.createServer((sock) => sock.end('lan-model-says-hi'));
    const mPort = await new Promise<number>((r) =>
      model.listen(0, '127.0.0.1', () => r((model.address() as net.AddressInfo).port)),
    );
    const bridge = net.createServer(
      (sock) => void serveModelPort(sock, 47123, { host: '127.0.0.1', port: mPort }, d(`127.0.0.1:${mPort}`), true),
    );
    const bPort = await new Promise<number>((r) =>
      bridge.listen(0, '127.0.0.1', () => r((bridge.address() as net.AddressInfo).port)),
    );
    try {
      return await new Promise<string>((resolve) => {
        let got = '';
        const c = net.connect(bPort, '127.0.0.1');
        c.on('data', (x) => (got += x.toString()));
        c.on('close', () => resolve(got));
        c.on('error', () => resolve(got));
      });
    } finally {
      bridge.close();
      model.close();
    }
  }

  it('lets the agent whose model it is through, in either filtered mode', async () => {
    for (const mode of ['host-only', 'none'] as const) {
      const got = await throughRelay((m) => ({ ...deps, mode: async () => mode, ownModels: async () => [m] }));
      expect(got).toBe('lan-model-says-hi');
    }
  });

  it('refuses any other agent on the network, and records the model host it wanted', async () => {
    let wanted = '';
    const got = await throughRelay((m) => {
      wanted = m;
      return { ...deps, mode: async () => 'host-only', ownModels: async () => ['192.0.2.10:11434'] };
    });
    expect(got).toBe('');
    expect(listBlocked().map((b) => `${b.host}:${b.port}`)).toEqual([wanted]);
  });

  it('model only stays model only: an allowlisted model host is still refused to an agent it is not the model of', async () => {
    const got = await throughRelay((m) => ({
      ...deps,
      mode: async () => 'none',
      allowlist: async () => [m],
      ownModels: async () => [],
    }));
    expect(got).toBe('');
  });

  it('is refused to a caller the filter cannot identify', async () => {
    expect(await throughRelay((m) => ({ ...deps, identify: async () => null, ownModels: async () => [m] }))).toBe('');
  });
});

describe('a direct tunnel to an explicitly listed non-web port', () => {
  let target: net.Server;
  let dialled: string[];
  beforeEach(async () => {
    dialled = [];
    target = net.createServer((sock) => {
      sock.write('SSH-2.0-test\r\n');
      sock.on('data', (x) => sock.write(Buffer.concat([Buffer.from('echo:'), x])));
      sock.on('error', () => {});
    });
    const port = await new Promise<number>((r) =>
      target.listen(0, '127.0.0.1', () => r((target.address() as net.AddressInfo).port)),
    );
    // The install list (global admins) names the direct-tunnel entries; the
    // agent's own hosts come on top in `allowlist`.
    const install = ['app.internal:22', 'api.internal:443', '127.0.0.1:5432', 'plain.internal'];
    deps.installAllowlist = async () => install;
    deps.allowlist = async () => [...install, 'own.internal:22'];
    deps.direct = async (host, p) => {
      dialled.push(`${host}:${p}`);
      return net.connect(port, '127.0.0.1');
    };
  });
  afterEach(() => target.close());

  it('connects straight to the target, past the gateway, and pipes both ways', async () => {
    const got = await ask(`CONNECT app.internal:22 HTTP/1.1\r\n${cred}\r\n\r\n`, 'hi');
    expect(got).toContain('200 Connection Established');
    expect(got).toContain('SSH-2.0-test');
    expect(got).toContain('echo:hi');
    expect(dialled).toEqual(['app.internal:22']);
    expect(seen).toEqual([]);
  });

  it('leaves web ports, loopback and unported entries to the gateway or the allowlist', async () => {
    await ask(`CONNECT api.internal:443 HTTP/1.1\r\n${cred}\r\n\r\n`, 'x');
    await ask(`CONNECT 127.0.0.1:5432 HTTP/1.1\r\n${cred}\r\n\r\n`, 'x');
    expect(dialled).toEqual([]);
    expect(seen.map((s) => s.split('\r\n')[0])).toEqual([
      'CONNECT api.internal:443 HTTP/1.1',
      'CONNECT 127.0.0.1:5432 HTTP/1.1',
    ]);
    // A host listed without a port allows 443 and 80 only.
    expect(await ask(`CONNECT plain.internal:22 HTTP/1.1\r\n${cred}\r\n\r\n`)).toMatch(/^HTTP\/1.1 403/);
  });

  it("an agent's own host:port (its scoped admins') goes to the gateway, never direct", async () => {
    await ask(`CONNECT own.internal:22 HTTP/1.1\r\n${cred}\r\n\r\n`, 'x');
    expect(dialled).toEqual([]);
    expect(seen.map((s) => s.split('\r\n')[0])).toEqual(['CONNECT own.internal:22 HTTP/1.1']);
  });

  it('is refused under model only, and a target that does not answer is a 502', async () => {
    deps.mode = async () => 'none';
    expect(await ask(`CONNECT app.internal:22 HTTP/1.1\r\n${cred}\r\n\r\n`)).toMatch(/^HTTP\/1.1 403/);
    deps.mode = async () => 'host-only';
    deps.direct = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    const got = await ask(`CONNECT app.internal:22 HTTP/1.1\r\n${cred}\r\n\r\n`);
    expect(got).toMatch(/^HTTP\/1.1 502/);
    expect(got).toContain('could not reach app.internal:22');
  });
});

describe('which addresses a direct tunnel may reach', () => {
  const own = new Set(['172.17.0.1', '192.168.0.20', 'fd00::5']);

  it('refuses loopback, link-local (the metadata service) and unspecified, IPv4-mapped included', async () => {
    const { directAddressAllowed } = await import('./egress-policy.js');
    for (const a of [
      '127.0.0.1',
      '127.8.8.8',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      '::ffff:127.0.0.1',
    ])
      for (const literal of [false, true]) expect(directAddressAllowed(a, literal, own), a).toBe(false);
    for (const a of ['203.0.113.7', '2001:db8::1', '100.63.255.255', '100.128.0.1'])
      expect(directAddressAllowed(a, false, own), a).toBe(true);
  });

  it('refuses this machine itself: its own addresses and the docker bridge gateway, even listed literally', async () => {
    const { directAddressAllowed, hostOwnAddresses } = await import('./egress-policy.js');
    for (const a of ['172.17.0.1', '::ffff:172.17.0.1', '192.168.0.20', 'fd00::5'])
      expect(directAddressAllowed(a, true, own), a).toBe(false);
    // The real set: the bridge gateway always, and this machine's loopback.
    const real = hostOwnAddresses();
    expect(real.has('172.17.0.1')).toBe(true);
    expect(directAddressAllowed('172.17.0.1', true)).toBe(false);
  });

  it('a private address only when the entry is that address, never by a name resolving there', async () => {
    const { directAddressAllowed } = await import('./egress-policy.js');
    for (const a of ['10.0.0.5', '172.16.0.0', '192.168.0.7', 'fd00::7', '::ffff:10.0.0.5']) {
      expect(directAddressAllowed(a, false, own), a).toBe(false);
      expect(directAddressAllowed(a, true, own), a).toBe(true);
    }
    // 172.32.x is not RFC 1918.
    expect(directAddressAllowed('172.32.0.1', false, own)).toBe(true);
  });

  it('treats 100.64.0.0/10 (CGNAT, tailnet addresses) as private: a literal entry only', async () => {
    const { directAddressAllowed } = await import('./egress-policy.js');
    for (const a of ['100.64.0.0', '100.96.1.2', '100.96.255.254', '::ffff:100.96.0.9', '::FFFF:100.64.0.0']) {
      expect(directAddressAllowed(a, false, own), a).toBe(false);
      expect(directAddressAllowed(a, true, own), a).toBe(true);
    }
    // Either side of the /10 is ordinary public space.
    for (const a of ['100.63.255.255', '100.128.0.1', '::ffff:100.128.0.1'])
      expect(directAddressAllowed(a, false, own), a).toBe(true);
  });

  it('decides by the install list alone, and refuses a literal loopback, metadata or bridge address', async () => {
    const { directTunnel } = await import('./egress-policy.js');
    expect(directTunnel('host-only', 'git.example', 22, ['git.example:22'])).toBe(true);
    expect(directTunnel('host-only', 'git.example', 22, [])).toBe(false);
    expect(directTunnel('host-only', '169.254.169.254', 80, ['169.254.169.254:80'])).toBe(false);
    expect(directTunnel('host-only', '169.254.169.254', 8080, ['169.254.169.254:8080'])).toBe(false);
    expect(directTunnel('host-only', '172.17.0.1', 5432, ['172.17.0.1:5432'])).toBe(false);
    expect(directTunnel('host-only', '10.0.0.5', 22, ['10.0.0.5:22'])).toBe(true);
    expect(directTunnel('none', 'git.example', 22, ['git.example:22'])).toBe(false);
  });
});

describe('a plain-HTTP body that arrives while the filter is still checking the caller', () => {
  it('reaches the gateway whole', async () => {
    const BODY = 512 * 1024;
    let got = 0;
    let headSeen = false;
    const gw = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (d: Buffer) => {
        if (headSeen) return void (got += d.length);
        buf = Buffer.concat([buf, d]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        headSeen = true;
        got += buf.length - end - 4;
      });
      sock.on('error', () => {});
    });
    const port = await new Promise<number>((r) =>
      gw.listen(0, '127.0.0.1', () => r((gw.address() as net.AddressInfo).port)),
    );
    const identify = deps.identify;
    deps.gateway = () => ({ host: '127.0.0.1', port });
    deps.allowlist = async () => ['router.internal:4000'];
    // Slow checks: the body's later chunks arrive before the gateway is dialled.
    deps.identify = async (ip) => {
      await new Promise((r) => setTimeout(r, 150));
      return identify(ip);
    };
    const c = net.connect(filterPort, '127.0.0.1');
    await new Promise((r) => c.once('connect', r));
    c.write(
      `POST http://router.internal:4000/v1/chat/completions HTTP/1.1\r\nHost: router.internal:4000\r\nContent-Length: ${BODY}\r\n${cred}\r\n\r\n`,
    );
    for (let i = 0; i < 8; i++) {
      c.write(Buffer.alloc(BODY / 8, 120));
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 50 && got < BODY; i++) await new Promise((r) => setTimeout(r, 20));
    c.destroy();
    gw.close();
    expect(got).toBe(BODY);
  });
});

describe('Ollama through the general proxy', () => {
  const own = new Set(['172.17.0.1', '10.0.0.4']);
  const local = [{ host: '127.0.0.1', port: 11434 }];
  const remote = [{ host: '192.0.2.50', port: 11434 }];

  it('names an Ollama server by its address, or as this host for a local one', async () => {
    expect(await isOllamaTarget('192.0.2.50', 11434, remote, own)).toBe(true);
    expect(await isOllamaTarget('host.docker.internal', 11434, local, own)).toBe(true);
    expect(await isOllamaTarget('172.17.0.1', 11434, local, own)).toBe(true);
    expect(await isOllamaTarget('localhost', 11434, local, own)).toBe(true);
  });

  it('leaves other ports and other hosts alone', async () => {
    expect(await isOllamaTarget('192.0.2.50', 443, remote, own)).toBe(false);
    expect(await isOllamaTarget('192.0.2.51', 11434, remote, own)).toBe(false);
    expect(await isOllamaTarget('192.0.2.50', 11434, local, own)).toBe(false);
  });

  it('refuses it even when the agent may reach that host, and never dials the gateway', async () => {
    __setOllamaTargetsForTest(remote);
    deps.mode = async () => 'host-only';
    deps.allowlist = async () => ['192.0.2.50:11434'];
    const viaConnect = await ask(`CONNECT 192.0.2.50:11434 HTTP/1.1\r\n${cred}\r\n\r\n`);
    expect(viaConnect).toMatch(/^HTTP\/1.1 403 Forbidden/);
    expect(viaConnect).toContain('only through its model port');
    const viaHttp = await ask(
      `POST http://192.0.2.50:11434/api/pull HTTP/1.1\r\nHost: 192.0.2.50:11434\r\n${cred}\r\nContent-Length: 2\r\n\r\n{}`,
    );
    expect(viaHttp).toMatch(/^HTTP\/1.1 403 Forbidden/);
    expect(seen).toEqual([]);
  });
  describe('a name that resolves differently each time (DNS rebinding)', () => {
    // First answer an ordinary address, then the Ollama server's: the check
    // and the connection must use the same answer.
    const rebinding = (answers: string[]) => {
      const calls: string[] = [];
      __setResolverForTest(async (host) => {
        calls.push(host);
        return [answers[Math.min(calls.length - 1, answers.length - 1)]];
      });
      return calls;
    };

    beforeEach(() => {
      __setOllamaTargetsForTest(remote);
      deps.mode = async () => 'host-only';
      deps.allowlist = async () => ['rebind.example:11434'];
    });

    it('resolves once and sends the gateway the address it checked, for CONNECT', async () => {
      const calls = rebinding(['198.51.100.7', '192.0.2.50']);
      const got = await ask(`CONNECT rebind.example:11434 HTTP/1.1\r\n${cred}\r\n\r\n`, 'hi');
      expect(got).toContain('200 Connection Established');
      expect(calls).toEqual(['rebind.example']);
      expect(seen[0]).toContain('CONNECT 198.51.100.7:11434 HTTP/1.1');
    });

    it('resolves once and pins plain HTTP too, keeping the name in Host', async () => {
      rebinding(['198.51.100.7', '192.0.2.50']);
      await ask(`GET http://rebind.example:11434/api/tags HTTP/1.1\r\nHost: rebind.example:11434\r\n${cred}\r\n\r\n`);
      expect(seen[0]).toMatch(/^GET http:\/\/198\.51\.100\.7:11434\/api\/tags HTTP\/1\.1\r\n/);
      expect(seen[0]).toContain('Host: rebind.example:11434');
    });

    it('refuses when the one answer is the Ollama server', async () => {
      rebinding(['192.0.2.50', '198.51.100.7']);
      const got = await ask(`CONNECT rebind.example:11434 HTTP/1.1\r\n${cred}\r\n\r\n`);
      expect(got).toMatch(/^HTTP\/1.1 403 Forbidden/);
      expect(seen).toEqual([]);
    });

    it('refuses a name on an Ollama port that does not resolve', async () => {
      __setResolverForTest(async () => {
        throw new Error('ENOTFOUND');
      });
      const got = await ask(`CONNECT rebind.example:11434 HTTP/1.1\r\n${cred}\r\n\r\n`);
      expect(got).toMatch(/^HTTP\/1.1 403 Forbidden/);
      expect(got).toContain('could not be resolved');
      expect(seen).toEqual([]);
    });

    it('hands a direct tunnel the pinned address', async () => {
      rebinding(['198.51.100.7', '192.0.2.50']);
      const dialled: Array<[string, number, string | undefined]> = [];
      deps.installAllowlist = async () => ['rebind.example:11434'];
      deps.direct = async (host, port, pinned) => {
        dialled.push([host, port, pinned]);
        throw new Error('stop here');
      };
      await ask(`CONNECT rebind.example:11434 HTTP/1.1\r\n${cred}\r\n\r\n`);
      expect(dialled).toEqual([['rebind.example', 11434, '198.51.100.7']]);
    });

    it('pins nothing on other ports, and nothing for a literal address', async () => {
      const calls = rebinding(['192.0.2.50']);
      expect(await ollamaPin('rebind.example', 443, remote, own)).toEqual({ pin: null });
      expect(await ollamaPin('198.51.100.9', 11434, remote, own)).toEqual({ pin: null });
      expect(calls).toEqual([]);
    });
  });
});

describe('a build reaching a registry’s private endpoint', () => {
  const list = ['registry.example.com', '192.168.0.197:443'];
  it('refuses a private address the build list does not name as address:port', async () => {
    await expect(connectBuild('registry.example.com', 443, '192.168.0.198', list)).rejects.toThrow(
      /not allowed directly/,
    );
    await expect(connectBuild('registry.example.com', 8443, '192.168.0.197', list)).rejects.toThrow(
      /not allowed directly/,
    );
  });
  it('refuses this host, Docker, the tailnet and metadata even when listed', async () => {
    for (const addr of ['169.254.169.254', '127.0.0.1', '100.96.1.2', '172.17.0.1', '198.18.0.10'])
      await expect(connectBuild('registry.example.com', 443, addr, [...list, `${addr}:443`])).rejects.toThrow();
  });
});
