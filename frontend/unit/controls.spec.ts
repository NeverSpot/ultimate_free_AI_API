import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ALERT_ERROR,
  ALERT_OK,
  BUTTON,
  BUTTON_QUIET,
  FIELD,
  describeState,
} from '../src/components/site/controls';

/** Every class string the contract exports, with the base class it must lead with. */
const CONTROL_CLASSES = [
  { name: 'BUTTON', value: BUTTON, base: 'h-btn' },
  { name: 'BUTTON_QUIET', value: BUTTON_QUIET, base: 'h-btn' },
  { name: 'FIELD', value: FIELD, base: 'h-field' },
  { name: 'ALERT_ERROR', value: ALERT_ERROR, base: 'h-alert' },
  { name: 'ALERT_OK', value: ALERT_OK, base: 'h-alert' },
];

const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

describe('control class strings', () => {
  it('every constant is a non-empty class list led by its base class', () => {
    for (const control of CONTROL_CLASSES) {
      expect(control.value, control.name).not.toBe('');
      expect(control.value, control.name).toBe(control.value.trim());
      expect(control.value, control.name).not.toMatch(/\s{2,}/);
      expect(control.value.split(' ')[0], control.name).toBe(control.base);
    }
  });

  it('both buttons carry the shared h-btn box', () => {
    expect(BUTTON.split(' ')).toContain('h-btn');
    expect(BUTTON_QUIET.split(' ')).toContain('h-btn');
    expect(BUTTON).not.toBe(BUTTON_QUIET);
  });

  it('each variant also names its modifier', () => {
    expect(BUTTON).toContain('h-btn--primary');
    expect(BUTTON_QUIET).toContain('h-btn--quiet');
    expect(ALERT_ERROR).toContain('h-alert--error');
    expect(ALERT_OK).toContain('h-alert--ok');
  });
});

describe('describeState', () => {
  it('returns the documented label for each state', () => {
    expect(describeState('rest')).toBe('');
    expect(describeState('loading')).toBe('Working');
    expect(describeState('error')).toBe('Failed');
    expect(describeState('success')).toBe('Saved');
  });

  it('prefers an explicit detail over the state default', () => {
    expect(describeState('loading', 'Minting key')).toBe('Minting key');
    expect(describeState('error', 'That code expired')).toBe('That code expired');
    expect(describeState('success', 'Key copied')).toBe('Key copied');
    expect(describeState('rest', 'Paste a key')).toBe('Paste a key');
  });

  it('collapses inner whitespace and trims the ends', () => {
    expect(describeState('error', '  Rate   limit\n\texhausted  ')).toBe('Rate limit exhausted');
    expect(describeState('rest', '   ')).toBe('');
  });

  it('caps a long detail at 120 characters, with no ellipsis bolted on', () => {
    const out = describeState('error', 'a'.repeat(200));
    expect(out).toHaveLength(120);
    expect(out).toBe('a'.repeat(120));
    expect(out).not.toContain('...');
    expect(describeState('success', 'b'.repeat(121))).toHaveLength(120);
  });

  it('measures the cap after whitespace is collapsed', () => {
    const out = describeState('loading', `   ${'word '.repeat(40)}`);
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out.startsWith('word word')).toBe(true);
    expect(out).not.toMatch(/\s{2,}/);
  });
});

describe('the contract is declared in globals.css', () => {
  it('declares every class the constants name, inside @layer components', () => {
    const layerStart = css.indexOf('@layer components');
    expect(layerStart, 'globals.css has no @layer components block').toBeGreaterThan(-1);

    const block = css.slice(layerStart);
    const tokens = new Set<string>(['h-num']);
    for (const control of CONTROL_CLASSES) {
      for (const token of control.value.split(' ')) tokens.add(token);
    }
    for (const token of tokens) {
      expect(block, `missing .${token}`).toContain(`.${token}`);
    }
  });

  it('leaves the contract layered so utilities still win', () => {
    expect(css).toMatch(/@layer components\s*\{/);
    // An unlayered copy at column zero would outrank every Tailwind utility.
    expect(css).not.toMatch(/^\.h-(field|btn|alert|num)/m);
  });
});
