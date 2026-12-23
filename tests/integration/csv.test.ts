import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../../src/lib/csv';

// Review finding 13 (phase 6): the export keeps the injection guard without losing data.
describe('CSV export cells', () => {
  it.each([
    ['plain text', 'Kantoor', 'Kantoor'],
    ['a formula gets an apostrophe', '=SUM(A1)', "'=SUM(A1)"],
    ['@ and a minus before text get one too', '@cmd', "'@cmd"],
    ['minus before text', '- korting', "'- korting"],
    ['a numeric string stays a number', '-12.50', '-12.50'],
    ['a phone number in international notation stays as it is', '+31612345678', '+31612345678'],
    ['a tab at the start is guarded', '\tx', "'\tx"],
    ['quotes are doubled', 'a "b"', '"a ""b"""'],
  ])('%s', (_name, input, expected) => {
    expect(csvCell(input)).toBe(expected);
  });

  it('numbers, including negative amounts in cents, are written as they are', () => {
    expect(csvCell(-12100)).toBe('-12100');
    expect(csvCell(0)).toBe('0');
  });

  it('NULL is an empty field, an empty string is a quoted empty field', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell('')).toBe('""');
    expect(toCsv(['a', 'b'], [[null, '']])).toBe('﻿a,b\r\n,""\r\n');
  });
});
