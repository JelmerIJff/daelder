import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { VERSION } from '../../src/lib/version';

// The version comes from package.json in one place, and package.json does not go to the browser.

const root = path.resolve(import.meta.dirname, '../..');
const sources = readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => ({ file: f.split(path.sep).join('/'), text: readFileSync(path.join(root, 'src', f), 'utf8') }));
const importing = (module: RegExp) => sources.filter((s) => module.test(s.text)).map((s) => s.file).sort();

it('is the version of package.json', () => {
  expect(VERSION).toBe((JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version);
});

it('only code on the server imports it', () => {
  expect(importing(/from '[./]*package\.json'/)).toEqual(['lib/version.ts']);
  // A new line here may not be a client component, or a module that one imports.
  expect(importing(/from '(@\/lib|[./]+)\/version'/)).toEqual(['app/(app)/instellingen/page.tsx', 'mcp/server.ts', 'services/auditfile.ts']);
  expect(sources.filter((s) => s.text.startsWith("'use client'") && /\/version'/.test(s.text))).toEqual([]);
});
