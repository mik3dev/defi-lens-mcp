#!/usr/bin/env node
// Prints the CHANGELOG.md section for a version (between `## [x.y.z]` and the next `## [`).
// Usage: node scripts/changelog-notes.mjs <version>   (a leading "v" is accepted)
import { readFileSync } from 'node:fs';

const version = (process.argv[2] ?? '').replace(/^v/, '');
if (!version) {
  console.error('Usage: changelog-notes.mjs <version>');
  process.exit(1);
}

const lines = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').split('\n');
const heading = `## [${version}]`;
const start = lines.findIndex((line) => line.startsWith(heading));
if (start === -1) {
  console.error(`No CHANGELOG entry for ${version}.`);
  process.exit(1);
}
const rest = lines.slice(start + 1);
const end = rest.findIndex((line) => line.startsWith('## [') || /^\[[^\]]+\]: /.test(line));
const notes = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
if (!notes) {
  console.error(`CHANGELOG entry for ${version} is empty.`);
  process.exit(1);
}
console.log(notes);
