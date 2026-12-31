import { readArguments } from '../../src/reading/reader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { resolve } from 'node:path';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequest } from '../../src/request.mjs';
import { editorRequest } from '../../src/client.js';
import { QUERY_VERSION } from '../../src/reading/query-contract.mjs';
import { queryArtifact } from '../fixtures/query-envelope.mjs';
import { project } from '../fixtures/support.mjs';

test('disabled registry inputs reject accessors without invoking them', () => {
  let accessed = 0;
  const args = { target: '/Game/Test', content: 'registry', get project() { accessed++; throw new Error('getter'); } };
  assert.throws(() => readArguments(args), TypeError);
  assert.equal(accessed, 0);
});

test('retired edits and stray top-level operations fail before publication', () => {
  const base = { project, asset: '/Game/Test', session: 's' };
  for (const operation of ['edit_blueprint', 'edit_data_table']) {
    assert.throws(() => createRequest({ ...base, operation }), /unsupported bridge operation/);
  }
  for (const input of [
    { project, operation: 'status' }, { ...base, operation: 'inspect' }, { ...base, operation: 'inspect_niagara' },
    { ...base, operation: 'blueprint_batch', batch: { expectedDirty: false, operations: [{ opId: 'fn', op: 'add_function', name: 'Test' }] } },
  ]) {
    assert.doesNotThrow(() => createRequest(input));
    for (const operations of [[], undefined, null]) assert.throws(() => createRequest({ ...input, operations }), /top-level operations/);
    assert.throws(() => createRequest({ ...input, get operations() { assert.fail('getter invoked'); } }), /top-level operations/);
  }
  assert.throws(() => createRequest({ operation: 'status', project, operations: [] }), /top-level operations/);
});

test('publish refusals precede signal validation and do not create mailbox', async t => {
  const root = await mkdtemp(resolve(os.tmpdir(), 'ue-live-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = { project: resolve(root, 'Test.uproject'), asset: '/Game/Test' };
  const requests = [
    [createRequest({ ...base, operation: 'inspect', view: 'static_mesh', loadIfNeeded: true }), 'static_mesh_inspection_disabled_pending_synchronization'],
    [createRequest({ ...base, operation: 'inspect', view: 'static_mesh', loadIfNeeded: false }), 'static_mesh_inspection_disabled_pending_synchronization'],
    [createRequest({ ...base, operation: 'inspect', view: 'data', loadIfNeeded: true }), 'asset_loading_disabled_pending_registry_synchronization; request not published'],
    [createRequest({ ...base, operation: 'inspect_niagara', loadIfNeeded: true }), 'asset_loading_disabled_pending_registry_synchronization; request not published'],
    [createRequest({ ...base, operation: 'inspect', view: 'full', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'inspect', view: 'functions', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'inspect', view: 'defaults', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'inspect', view: 'data', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'inspect', view: 'material', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'inspect', view: 'world', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'inspect_niagara', loadIfNeeded: false }), 'legacy_read_operation_disabled; request not published'],
    [createRequest({ ...base, operation: 'read', propertyNames: ['SRGB'] }), 'legacy_read_operation_disabled; request not published'],
  ];
  for (const [request, message] of requests) await assert.rejects(editorRequest(request, { signal: 'invalid' }), { message });
  assert.deepEqual(await readdir(root), []);
});

test('non-cpp query recipes require parameters.loadIfNeeded=false and forbid load_if_needed alias before publication', async t => {
  const root = await mkdtemp(resolve(os.tmpdir(), 'ue-query-load-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const localProject = resolve(root, 'Test.uproject');
  const query = (recipeId = 'properties') => ({ version: QUERY_VERSION, recipeId, queryHash: 'b'.repeat(64), artifact: queryArtifact });
  const make = (parameters, recipeId = 'properties') => createRequest({
    operation: 'query', view: 'query', project: localProject, asset: '/Game/Test', session: 's',
    query: query(recipeId), parameters,
  });
  let callbacks = 0;
  const beforeQueryPublish = () => { callbacks++; };

  const rejected = [
    make({ operation: 'read', view: 'properties', target: { kind: 'object' }, discover: false, propertyNames: ['SRGB'] }),
    make({ operation: 'read', view: 'properties', load_if_needed: false, target: { kind: 'object' }, discover: false, propertyNames: ['SRGB'] }),
    make({ operation: 'read', view: 'properties', loadIfNeeded: false, load_if_needed: false, target: { kind: 'object' }, discover: false, propertyNames: ['SRGB'] }),
    make({ operation: 'read', view: 'properties', loadIfNeeded: false, load_if_needed: true, target: { kind: 'object' }, discover: false, propertyNames: ['SRGB'] }),
    make({ operation: 'inspect', view: 'defaults', propertyNames: ['Mass'] }, 'blueprint.defaults'),
    // Mismatched recipeId='cpp.query' with non-cpp parameters.operation must still be checked.
    make({ operation: 'read', view: 'properties', target: { kind: 'object' }, discover: false, propertyNames: ['SRGB'] }, 'cpp.query'),
  ];
  for (const request of rejected) {
    await assert.rejects(editorRequest(request, { signal: 'invalid', beforeQueryPublish }), {
      name: 'TypeError',
      message: 'query recipe requires parameters.loadIfNeeded=false and forbids load_if_needed alias',
    });
  }
  assert.equal(callbacks, 0);
  assert.deepEqual(await readdir(root), []);

  // Valid recipe with explicit loadIfNeeded: false passes this gate (proceeds to signal validation).
  const validRecipe = make({ operation: 'read', view: 'properties', loadIfNeeded: false, target: { kind: 'object' }, discover: false, propertyNames: ['SRGB'] });
  await assert.rejects(editorRequest(validRecipe, { signal: 'invalid' }), /signal must be an AbortSignal/);
});
