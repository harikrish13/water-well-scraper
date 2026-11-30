import { describe, expect, it } from 'vitest';
import { dateFromParts, inDateRange, mapLevelStatus, mapWellStatus, mapWellUse, num, parseDate } from '../../src/core/util.js';

describe('parseDate', () => {
  it.each([
    ['1943', { date: '1943', precision: 'year' }],
    ['1974-12', { date: '1974-12', precision: 'month' }],
    ['1974-12-23', { date: '1974-12-23', precision: 'day' }],
    ['1986-05-17T00:00:00', { date: '1986-05-17', precision: 'day' }],
    ['1975-06-30T00:00:00-06:00', { date: '1975-06-30', precision: 'day' }],
    ['2026-01-05T10:30:00Z', { date: '2026-01-05T10:30:00Z', precision: 'datetime' }],
    ['12/23/1974', { date: '1974-12-23', precision: 'day' }],
    ['10-Jul-1978', { date: '1978-07-10', precision: 'day' }],
    ['1974-00-00', { date: '1974', precision: 'year' }],
    ['/Date(1413266400000)/', { date: '2014-10-14', precision: 'day' }],
  ])('%s', (input, expected) => {
    expect(parseDate(input)).toEqual(expected);
  });
  it('rejects placeholders and impossible dates', () => {
    expect(parseDate('0000-00-00')).toBeNull();
    expect(parseDate('2021-02-30')).toBeNull();
    expect(parseDate('')).toBeNull();
    expect(parseDate('n/a')).toBeNull();
  });
  it('accepts epoch milliseconds (ArcGIS dates)', () => {
    expect(parseDate(Date.UTC(2001, 4, 2))).toEqual({ date: '2001-05-02', precision: 'day' });
  });
  it('builds dates from parts', () => {
    expect(dateFromParts('1974', '12', '23')).toEqual({ date: '1974-12-23', precision: 'day' });
    expect(dateFromParts('1965', '', '')).toEqual({ date: '1965', precision: 'year' });
    expect(dateFromParts('', '', '')).toBeNull();
  });
});

describe('num', () => {
  it('parses numbers and drops blanks, text and sentinels', () => {
    expect(num('470')).toBe(470);
    expect(num(' 1,204.5 ')).toBe(1204.5);
    expect(num('')).toBeNull();
    expect(num('N/A')).toBeNull();
    expect(num('-9999')).toBeNull();
    expect(num('0', { allowZero: false })).toBeNull();
    expect(num('0')).toBe(0);
  });
});

describe('inDateRange', () => {
  it('compares partial dates sensibly', () => {
    expect(inDateRange('2016-03-01', '2015-01-01')).toBe(true);
    expect(inDateRange('2014-12-31', '2015-01-01')).toBe(false);
    expect(inDateRange('2015', '2015-06-01')).toBe(true); // year-only overlaps
    expect(inDateRange('2020-01-01', undefined, '2019-12-31')).toBe(false);
  });
});

describe('enum mapping', () => {
  it('maps well use, status and level status', () => {
    expect(mapWellUse('Irrigation')).toBe('irrigation');
    expect(mapWellUse('Household use only')).toBe('domestic');
    expect(mapWellUse('Monitoring')).toBe('monitoring');
    expect(mapWellUse(null)).toBe('unknown');
    expect(mapWellStatus('Well Abandoned')).toBe('abandoned');
    expect(mapWellStatus('PLUGGED')).toBe('plugged');
    expect(mapLevelStatus('Well pumped recently')).toBe('recently_pumped');
    expect(mapLevelStatus('Dry')).toBe('dry');
    expect(mapLevelStatus(null)).toBe('static');
  });
});
