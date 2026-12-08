import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./tab-registry.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', source)(mod, mod.exports, mod.exports);
const { emptyState, normalizeState, attach, detach, prune, canAct, resolveTarget, notAttached } = mod.exports;

describe('normalizeState', () => {
  it('falls back to an empty state for anything unusable', () => {
    for (const raw of [null, undefined, 42, 'x', {}]) {
      expect(normalizeState(raw)).toEqual({ attached: [], mine: [], auto: false });
    }
  });

  it('drops non-positive, fractional and duplicate ids', () => {
    expect(normalizeState({ attached: [3, 3, 0, -1, 2.5, '4', 7], mine: [3] })).toEqual({
      attached: [3, 7],
      mine: [3],
      auto: false,
    });
  });

  it('only accepts a literal true for the auto flag', () => {
    expect(normalizeState({ auto: 'true' }).auto).toBe(false);
    expect(normalizeState({ auto: true }).auto).toBe(true);
  });
});

describe('attach / detach / prune', () => {
  it('attaches without duplicating and marks ownership only when asked', () => {
    let state = attach(emptyState(), [1, 2]);
    expect(state).toEqual({ attached: [1, 2], mine: [], auto: false });
    state = attach(state, [2, 3], { mine: true });
    expect(state.attached).toEqual([1, 2, 3]);
    // both requested ids become agent-opened tabs
    expect(state.mine).toEqual([2, 3]);
  });

  it('ignores an empty or invalid attach request', () => {
    const state = attach(emptyState(), []);
    expect(state.attached).toEqual([]);
    expect(attach(state, ['1', 0]).attached).toEqual([]);
  });

  it('drops ownership along with attachment', () => {
    const state = attach(emptyState(), [5], { mine: true });
    expect(detach(state, 5)).toEqual({ attached: [], mine: [], auto: false });
  });

  it('detaching all keeps the auto-attach preference', () => {
    const state = { attached: [1, 2], mine: [1], auto: true };
    expect(detach(state, undefined)).toEqual({ attached: [], mine: [], auto: true });
  });

  it('prunes closed tabs on both lists', () => {
    const state = { attached: [1, 2, 3], mine: [2, 3], auto: false };
    expect(prune(state, [1, 3])).toMatchObject({ attached: [1, 3], mine: [3] });
  });
});

describe('canAct / resolveTarget', () => {
  it('refuses a tab that was never attached', () => {
    expect(canAct(emptyState(), 9)).toBe(false);
    expect(canAct(attach(emptyState(), [9]), 9)).toBe(true);
  });

  it('resolves the single attached tab when no id is given', () => {
    expect(resolveTarget(attach(emptyState(), [4]), undefined)).toEqual({ tabId: 4 });
  });

  it('demands an explicit id when several tabs are attached', () => {
    expect(resolveTarget(attach(emptyState(), [4, 5]), undefined)).toMatchObject({ code: 'invalid_payload' });
  });

  it('explains how to attach when nothing is attached', () => {
    expect(resolveTarget(emptyState(), undefined)).toMatchObject({ code: 'tab_not_attached' });
    expect(resolveTarget(attach(emptyState(), [4]), 7)).toMatchObject({ code: 'tab_not_attached' });
  });

  it('produces the typed refusal code the client branches on', () => {
    expect(notAttached('nope')).toMatchObject({ ok: false, error: { code: 'tab_not_attached' } });
  });
});
