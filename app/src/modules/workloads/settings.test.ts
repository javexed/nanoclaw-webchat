import { afterEach, describe, expect, it } from 'vitest';

import { workloadHostServices } from './settings.js';

describe('NANOCLAW_WORKLOAD_HOST_SERVICES', () => {
  afterEach(() => {
    delete process.env.NANOCLAW_WORKLOAD_HOST_SERVICES;
  });

  it('is empty when unset', () => {
    expect(workloadHostServices()).toEqual([]);
  });

  it('keeps IPv4 address:port pairs only', () => {
    process.env.NANOCLAW_WORKLOAD_HOST_SERVICES =
      ' 192.168.0.132:18181, relay.example.com:80, 10.0.0.1, 300.1.1.1:80, 10.0.0.2:0, 10.0.0.3:70000, [::1]:80,10.0.0.4:8080';
    expect(workloadHostServices()).toEqual(['192.168.0.132:18181', '10.0.0.4:8080']);
  });
});
