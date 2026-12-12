'use strict';

// T7: prevent runtime configuration drifting away from the operator docs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const runtimeFiles = ['server.js', 'oci.js', 'autobots.js', 'bedrock.js', 'search-providers.js'];

function runtimeEnvNames() {
  const names = new Set();
  for (const file of runtimeFiles) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const match of source.matchAll(/(?:process\.env|env)\.([A-Z][A-Z0-9_]+)/g)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

test('env.example documents every runtime environment variable', () => {
  const example = fs.readFileSync(path.join(root, 'env.example'), 'utf8');
  const documented = new Set(
    [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1])
  );
  const runtimeNames = runtimeEnvNames();
  assert.deepEqual(
    runtimeNames.filter((name) => !documented.has(name)),
    [],
    'add each missing variable to env.example'
  );
  assert.deepEqual(
    [...documented].filter((name) => !runtimeNames.includes(name)).sort(),
    [],
    'remove stale variables from env.example'
  );
});

test('README covers configuration, persistence and Coolify deployment', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /npm ci/);
  assert.match(readme, /npm test/);
  assert.match(readme, /npm start/);
  assert.match(readme, /Coolify/);
  assert.match(readme, /AUTOBOTS_DATA_DIR/);
  assert.match(readme, /AUTOBOTS_USAGE_TOKEN/);
  assert.match(readme, /brave-usage\.json/);
  assert.match(readme, /\/data\b/);
  assert.match(readme, /Cloudflare/);
  assert.match(readme, /LLMAPI_API_KEY/);
  assert.match(readme, /SARVAM_CREDITS_LAST_KNOWN/);
  assert.match(readme, /AWS_CREDITS_EXPIRY_DATE/);
  assert.match(readme, /TINYFISH_MTD_SPEND_LAST_KNOWN/);
});