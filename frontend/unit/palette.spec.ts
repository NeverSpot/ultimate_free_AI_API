import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PALETTE } from '../src/lib/palette';

// The social card renders with satori, outside CSS, so its palette is a module
// rather than a custom property. This keeps the two in step.
const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');

const token = (name: string) =>
  css.match(new RegExp(`--color-${name}\\s*:\\s*(#[0-9a-fA-F]{6})`))?.[1]?.toLowerCase();

describe('social card palette', () => {
  it('mirrors the @theme tokens it stands for', () => {
    expect(PALETTE.ground.toLowerCase()).toBe(token('slate-950'));
    expect(PALETTE.ink.toLowerCase()).toBe(token('slate-100'));
    expect(PALETTE.muted.toLowerCase()).toBe(token('slate-400'));
    expect(PALETTE.copper.toLowerCase()).toBe(token('copper'));
  });

  it('declares nothing the stylesheet does not carry', () => {
    for (const [name, hex] of Object.entries(PALETTE)) {
      expect(css.toLowerCase(), name).toContain(hex.toLowerCase());
    }
  });
});
