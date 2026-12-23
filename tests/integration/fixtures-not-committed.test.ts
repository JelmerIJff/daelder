import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// CLAUDE.md: fixtures/ holds real bank data and receipts and is never committed (PLAN.md fase 4).
// Only the instructions in fixtures/LEESMIJ.md are in the repository, as .gitignore allows.

describe('fixtures/', () => {
  it('nothing from fixtures/ is tracked by git except LEESMIJ.md', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const tracked = execFileSync('git', ['ls-files', '--', 'fixtures'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    expect(tracked.filter((f) => f !== 'fixtures/LEESMIJ.md')).toEqual([]);
  });

  it('git ignores files in fixtures/', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const out = execFileSync('git', ['check-ignore', '--no-index', 'fixtures/bonnen/voorbeeld.pdf', 'fixtures/ing.csv'], { cwd: root, encoding: 'utf8' });
    expect(out.split('\n').filter(Boolean)).toEqual(['fixtures/bonnen/voorbeeld.pdf', 'fixtures/ing.csv']);
  });
});
