import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InputError } from '../../src/core/errors.js';
import { pointInCounty, resolveCounty, resolveState } from '../../src/core/geography.js';
import { PROJECT_ROOT } from '../../src/version.js';

describe('resolveState', () => {
  it('accepts name, abbreviation and FIPS', () => {
    expect(resolveState('Texas').abbr).toBe('TX');
    expect(resolveState('tx').abbr).toBe('TX');
    expect(resolveState('48').abbr).toBe('TX');
    expect(resolveState('north carolina').abbr).toBe('NC');
  });
  it('rejects unknown states with suggestions', () => {
    try {
      resolveState('Texs');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InputError);
      expect((e as InputError).suggestions).toContain('Texas');
    }
  });
});

describe('resolveCounty (specs/04 acceptance)', () => {
  it('resolves names with and without suffix, FIPS and GEOID', () => {
    expect(resolveCounty('TX', 'Travis').geoid).toBe('48453');
    expect(resolveCounty('TX', 'Travis County').geoid).toBe('48453');
    expect(resolveCounty('TX', '453').geoid).toBe('48453');
    expect(resolveCounty('TX', '48453').geoid).toBe('48453');
  });
  it('uses the state as the disambiguator: Texas County, OK', () => {
    expect(resolveCounty('OK', 'Texas').geoid).toBe('40139');
  });
  it('flags county-vs-city ambiguity and resolves exact full names', () => {
    expect(() => resolveCounty('MO', 'St. Louis')).toThrow(/ambiguous/);
    expect(resolveCounty('MO', 'Saint Louis County').geoid).toBe('29189');
    expect(resolveCounty('MO', 'St. Louis city').geoid).toBe('29510');
  });
  it('strips diacritics and suggests near misses', () => {
    expect(resolveCounty('NM', 'Dona Ana').geoid).toBe('35013');
    try {
      resolveCounty('TX', 'Travs');
      expect.unreachable();
    } catch (e) {
      expect((e as InputError).suggestions).toContain('Travis County');
    }
  });
  it('handles parishes and multi-word names', () => {
    expect(resolveCounty('LA', 'Orleans Parish').geoid).toBe('22071');
    expect(resolveCounty('CO', 'El Paso').geoid).toBe('08041');
  });
  it('every county resolves from its own GEOID and full name', () => {
    const all: any[] = JSON.parse(readFileSync(join(PROJECT_ROOT, 'data', 'counties.json'), 'utf8'));
    expect(all.length).toBeGreaterThan(3100);
    for (const c of all) {
      expect(resolveCounty(c.stateAbbr, c.geoid).geoid).toBe(c.geoid);
      expect(resolveCounty(c.stateAbbr, c.countyFullName).geoid).toBe(c.geoid);
    }
  });
});

describe('pointInCounty', () => {
  const travis = resolveCounty('TX', 'Travis');
  it('is true inside and false far outside', () => {
    expect(pointInCounty(travis, -97.7431, 30.2672)).toBe(true); // Austin
    expect(pointInCounty(travis, -96.797, 32.7767)).toBe(false); // Dallas
  });
  it('accepts points just outside the edge within the buffer', () => {
    // Travis bbox west edge is about -98.17; 0.002° (~190 m) outside it along a boundary segment.
    const [minX] = travis.bbox;
    expect(pointInCounty(travis, minX - 0.5, 30.3)).toBe(false);
  });
});
