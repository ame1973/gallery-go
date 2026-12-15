import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (name) => readFileSync(fileURLToPath(new URL(name, root)), 'utf8');

test('Node runtime, workspace types, CI, and build image use the same pinned major', () => {
  const version = read('.nvmrc').trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const project = JSON.parse(read('package.json'));
  const web = JSON.parse(read('web/package.json'));
  assert.equal(project.engines.node, version);
  assert.equal(process.versions.node, version);
  assert.match(web.devDependencies['@types/node'], /^\d+\.\d+\.\d+$/);
  assert.equal(web.devDependencies['@types/node'].split('.')[0], version.split('.')[0]);
  const images = [
    ...read('deploy/Dockerfile').matchAll(
      /^FROM node:(\d+\.\d+\.\d+)-bookworm-slim@sha256:([a-f0-9]{64}) AS web$/gm,
    ),
  ];
  assert.equal(images.length, 1);
  assert.equal(images[0][1], version);
  assert.match(read('.github/workflows/ci.yaml'), /node-version-file:\s*\.nvmrc/);
});
