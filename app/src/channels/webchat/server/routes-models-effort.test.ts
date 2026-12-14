import { describe, expect, it } from 'vitest';

import { effortFields } from './routes-models.js';

describe('effortFields', () => {
  it('leaves absent fields untouched, clears empty ones, keeps allowed values', () => {
    expect(effortFields({})).toEqual({});
    expect(effortFields({ agent_effort: '', quick_effort: null })).toEqual({ agent_effort: null, quick_effort: null });
    expect(effortFields({ agent_effort: 'low', quick_effort: 'none' })).toEqual({
      agent_effort: 'low',
      quick_effort: 'none',
    });
  });

  it('refuses a value the field does not take', () => {
    expect(effortFields({ agent_effort: 'none' })).toHaveProperty('error');
    expect(effortFields({ quick_effort: 'max' })).toHaveProperty('error');
    expect(effortFields({ agent_effort: 3 })).toHaveProperty('error');
  });
});
