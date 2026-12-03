#!/usr/bin/env node
// Exits 0 when the release tag equals `v<package.json version>`, 1 otherwise.
// Usage: node scripts/check-tag-version.mjs [tag]   (defaults to GITHUB_REF_NAME)
import { readFileSync } from 'node:fs';

const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME;
if (!tag) {
  console.error('No tag given: pass it as an argument or set GITHUB_REF_NAME.');
  process.exit(1);
}

const pkgUrl = new URL('../package.json', import.meta.url);
const { version } = JSON.parse(readFileSync(pkgUrl, 'utf8'));
const expected = `v${version}`;

if (tag !== expected) {
  console.error(`Tag ${tag} does not match package.json version (expected ${expected}).`);
  process.exit(1);
}
console.log(`Tag ${tag} matches package.json version ${version}.`);
