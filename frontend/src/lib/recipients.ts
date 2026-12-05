/**
 * Parses a recipient list pasted as text or uploaded as CSV/TXT.
 *
 * - CSV with a header row: the column named "email" (case-insensitive) is used.
 * - Otherwise every comma, semicolon, tab or newline separated token is a candidate.
 * Addresses are trimmed, lower-cased and de-duplicated, keeping first-seen order
 * (order decides send times). Invalid tokens are reported, never silently dropped.
 */

export const MAX_RECIPIENTS = 5_000;
export const MAX_FILE_BYTES = 1_000_000;

// Pragmatic check, aligned with what the API accepts: one @, a dotted domain, no spaces.
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface RecipientReport {
  valid: string[];
  invalid: string[];
  duplicates: number;
  /** True when more than `limit` valid addresses were found; `valid` is cut to the limit. */
  truncated: boolean;
}

export function isValidEmail(value: string): boolean {
  return value.length <= 320 && EMAIL.test(value);
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

function candidates(text: string): string[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((line) => line.trim().length > 0);
  const header = lines[0] ? splitCsvLine(lines[0]).map((cell) => cell.toLowerCase()) : [];
  const emailColumn = header.findIndex((cell) => cell === 'email' || cell === 'e-mail' || cell === 'email address');
  if (emailColumn >= 0) {
    return lines.slice(1).map((line) => splitCsvLine(line)[emailColumn] ?? '');
  }
  return text.split(/[\s,;]+/);
}

export function parseRecipients(text: string, limit = MAX_RECIPIENTS): RecipientReport {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  let duplicates = 0;
  let truncated = false;

  for (const raw of candidates(text)) {
    const candidate = raw.trim().replace(/^["'<]+|[>"']+$/g, '').toLowerCase();
    if (!candidate) continue;
    if (!isValidEmail(candidate)) {
      if (invalid.length < 1_000) invalid.push(raw.trim());
      continue;
    }
    if (seen.has(candidate)) {
      duplicates += 1;
      continue;
    }
    if (valid.length >= limit) {
      truncated = true;
      continue;
    }
    seen.add(candidate);
    valid.push(candidate);
  }
  return { valid, invalid, duplicates, truncated };
}
