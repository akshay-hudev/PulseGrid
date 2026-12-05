import { describe, expect, it } from 'vitest';
import { parseRecipients } from '../recipients';

describe('parseRecipients', () => {
  it('reads the email column of a CSV with a header, including quoted cells', () => {
    const csv = 'name,Email,company\n"Doe, Jane",jane@example.com,Acme\nBob,BOB@example.com,"Big, Co"\n';
    expect(parseRecipients(csv).valid).toEqual(['jane@example.com', 'bob@example.com']);
  });

  it('accepts free text separated by commas, semicolons, tabs and newlines', () => {
    const report = parseRecipients('a@example.com, b@example.com;c@example.com\td@example.com\n<e@example.com>');
    expect(report.valid).toEqual(['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com']);
  });

  it('reports invalid tokens and counts duplicates instead of dropping them silently', () => {
    const report = parseRecipients('a@example.com\nA@Example.com\nnot-an-email\nb@localhost\n');
    expect(report.valid).toEqual(['a@example.com']);
    expect(report.duplicates).toBe(1);
    expect(report.invalid).toEqual(['not-an-email', 'b@localhost']);
  });

  it('stops at the limit and says so', () => {
    const report = parseRecipients('a@example.com b@example.com c@example.com', 2);
    expect(report.valid).toHaveLength(2);
    expect(report.truncated).toBe(true);
  });

  it('ignores a UTF-8 byte order mark from spreadsheet exports', () => {
    expect(parseRecipients('\uFEFFemail\nx@example.com').valid).toEqual(['x@example.com']);
  });
});
