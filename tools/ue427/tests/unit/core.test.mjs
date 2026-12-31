import test from 'node:test';
import { OPERATION_CAPABILITIES } from '../../src/contract/wire.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUE427Service, CORE_OPERATION_IDS, OPERATIONS } from '../../src/core/index.js';
import { validateEditRequest } from '../../src/request.mjs';
import { callTool } from '../../mcp/ue427/run.mjs';
import { prepareQuery } from '../fixtures/query-envelope.mjs';
import { project, ready, CAPABILITIES, domainReport } from '../fixtures/support.mjs';

const inspect = { project, session: 's', target: '/Game/Test', content: 'blueprint' };
const editArgs = () => ({
  project, asset: '/Game/Test', session: 's', action: 'batch',
  batch: { expectedDirty: false, operations: [{ opId: 'health', op: 'add_variable', name: 'Health', type: { category: 'int', container: 'none' } }] },
});
const allow = { authorize: () => true, assertWritable: () => true };
const checked = { outcome: 'checked', installed: 'current_unverified', pluginEnabled: true, editorCount: 1, conflicts: [] };
const result = report => ({ report, receiptPath: 'receipt.json', elapsedMs: 1 });

function fixture(policy = allow, overrides = {}) {
  const calls = [];
  const service = createUE427Service({
    prepareQuery, policy,
    async manageBridge(input, options) {
      calls.push({ kind: 'manager', input });
      return overrides.manageBridge ? overrides.manageBridge(input, options) : checked;
    },
    async editorRequest(input, options) {
      calls.push({ kind: 'editor', input, signal: options.signal });
      if (overrides.editorRequest) return overrides.editorRequest(input, options);
      return result(input.operation === 'status' ? ready({ capabilities: [...CAPABILITIES, OPERATION_CAPABILITIES.blueprint_batch] }) : domainReport(input));
    },
  });
  return { service, calls };
}

test('core requires both host policy callbacks and exposes only run without execute', () => {
  for (const policy of [undefined, {}, { authorize() {} }, { assertWritable() {} }]) {
    assert.throws(() => createUE427Service({ policy }), TypeError);
  }
  const service = createUE427Service({ policy: allow });
  assert.equal(typeof service.run, 'function');
  assert.equal(Object.hasOwn(service, 'execute'), false);
  assert.equal(service.execute, undefined);
  assert.deepEqual(Object.keys(service), ['run']);
});

test('retired tool names and aliases have no dispatcher and batch discovery stays offline', async () => {
  const forbidden = () => assert.fail('unexpected authorization');
  const { service, calls } = fixture({ authorize: forbidden, assertWritable: forbidden });
  for (const opId of [
    'ue427_editor_edit', 'ue427_data_edit', 'ue427_editor_edit_schema',
    'ue427_editor_status', 'ue427_runtime_preflight', 'ue427_bridge_manage',
    'ue427_asset_inventory', 'ue427_actor_batch', 'ue427_material_inspect',
    'ue427_material_batch', 'ue427_data_inspect', 'ue427_data_batch',
  ]) {
    await assert.rejects(service.run(opId, { project }), /Unsupported domain operation/);
  }
  const schema = await service.run('read.offline', { action: 'discover', editAction: 'batch', op: 'add_variable' });
  assert.ok(schema.operationSchema.required.includes('name'));
  assert.deepEqual(calls, []);
});

test('edit and validate_edit preflight envelopes and batch descriptors before recursive snapshot', async () => {
  const forbidden = () => assert.fail('unexpected authorization or I/O');
  const { service, calls } = fixture({ authorize: forbidden, assertWritable: forbidden });
  let getterHits = 0;
  const badBatch = {
    expectedDirty: false,
    operations: [{ opId: 'x', op: 'add_variable', get name() { getterHits++; throw new Error('getter invoked'); } }],
  };
  const badEdit = { project, session: 's', action: 'batch', asset: '/Game/Test', batch: badBatch };
  const badSibling = { project, session: 's', action: 'batch', asset: '/Game/Test', batch: editArgs().batch, get extra() { getterHits++; throw new Error('sibling getter invoked'); } };
  await assert.rejects(service.run('edit.blueprint_batch', badEdit), TypeError);
  await assert.rejects(service.run('edit.blueprint_batch', badSibling), TypeError);
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: badEdit }), TypeError);
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: badSibling }), TypeError);
  assert.throws(() => validateEditRequest(badEdit), TypeError);
  assert.throws(() => validateEditRequest(badSibling), TypeError);
  const mcpEdit = await callTool('ue427_edit', badEdit, { ipc: true });
  assert.equal(mcpEdit.category, 'invalid');
  const mcpSibling = await callTool('ue427_edit', badSibling, { ipc: true });
  assert.equal(mcpSibling.category, 'invalid');
  const mcpValidate = await callTool('ue427_read', { action: 'validate_edit', edit: badEdit }, { ipc: false });
  assert.equal(mcpValidate.category, 'invalid');
  assert.equal(getterHits, 0);
  assert.deepEqual(calls, []);
});

test('preflightEditInput rejects hostile actions and non-plain objects with zero getter or toJSON execution and exact validate_edit depth', async () => {
  const forbidden = () => assert.fail('unexpected authorization or I/O');
  const { service, calls } = fixture({ authorize: forbidden, assertWritable: forbidden });
  let getterHits = 0;
  let toJsonHits = 0;

  const arrayWithActionGetter = [];
  Object.defineProperty(arrayWithActionGetter, 'action', {
    get() { getterHits++; return 'batch'; },
    enumerable: true,
  });
  const actionObjWithGetter = { get x() { getterHits++; return 1; } };
  const actionObjWithToJson = { toJSON() { toJsonHits++; return 'batch'; } };
  const longAction = 'x'.repeat(200);

  const longActionEdit = { project, session: 's', action: longAction, asset: '/Game/Test' };
  const hostileEdits = [
    arrayWithActionGetter,
    { project, session: 's', action: actionObjWithGetter, asset: '/Game/Test' },
    { project, session: 's', action: actionObjWithToJson, asset: '/Game/Test' },
    longActionEdit,
  ];

  for (const bad of hostileEdits) {
    assert.throws(() => validateEditRequest(bad), (err) => {
      assert.ok(err instanceof TypeError);
      if (bad === longActionEdit) {
        assert.match(err.message, /string\(200\)/);
        assert.ok(!err.message.includes(longAction));
      }
      return true;
    });
    await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: bad }), TypeError);
    const mcpEdit = await callTool('ue427_edit', bad, { ipc: true });
    assert.equal(mcpEdit.category, 'invalid');
    const mcpValidate = await callTool('ue427_read', { action: 'validate_edit', edit: bad }, { ipc: false });
    assert.equal(mcpValidate.category, 'invalid');
  }

  // Caller action conflicts on service.run('edit.blueprint_batch', ...) including hostile values and oversized string.
  const conflicts = [
    { project, session: 's', action: 'save', packages: ['/Game/Test'] },
    { project, session: 's', action: 'data_batch', asset: '/Game/Test', batch: editArgs().batch },
    { project, session: 's', action: actionObjWithGetter, asset: '/Game/Test', batch: editArgs().batch },
    { project, session: 's', action: actionObjWithToJson, asset: '/Game/Test', batch: editArgs().batch },
    { project, session: 's', action: longAction, asset: '/Game/Test', batch: editArgs().batch },
  ];
  for (const conflict of conflicts) {
    await assert.rejects(service.run('edit.blueprint_batch', conflict), (err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /edit\.blueprint_batch conflicts with action=/);
      if (conflict.action === longAction) {
        assert.match(err.message, /string\(200\)/);
        assert.ok(!err.message.includes(longAction));
      }
      return true;
    });
  }

  // Outer validate_edit envelope accessors must never fire.
  const getterValidateAction = {};
  Object.defineProperty(getterValidateAction, 'action', {
    get() { getterHits++; return 'validate_edit'; },
    enumerable: true,
  });
  const getterValidateEdit = { action: 'validate_edit' };
  Object.defineProperty(getterValidateEdit, 'edit', {
    get() { getterHits++; return editArgs(); },
    enumerable: true,
  });
  for (const badEnvelope of [getterValidateAction, getterValidateEdit]) {
    await assert.rejects(service.run('read.offline', badEnvelope), TypeError);
    const mcpRes = await callTool('ue427_read', badEnvelope, { ipc: false });
    assert.equal(mcpRes.category, 'invalid');
  }

  // Exact validate_edit outer snapshot depth parity (spec.depth + 1; create_blueprint inner createRequest enforces maxDepth 5).
  const nest = (levels) => (levels === 0 ? 1 : { n: nest(levels - 1) });
  const createAtLimit = { project, session: 's', action: 'create_blueprint', asset: '/Game/Test', parentClass: nest(5) };
  const createOverLimit = { project, session: 's', action: 'create_blueprint', asset: '/Game/Test', parentClass: nest(6) };
  const createOverOuter = { project, session: 's', action: 'create_blueprint', asset: '/Game/Test', parentClass: nest(7) };
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: createAtLimit }), /parentClass must be a reflected class path/);
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: createOverLimit }), /invalid request data depth/);
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: createOverOuter }), /invalid request data depth/);
  await assert.rejects(service.run('edit.create_blueprint', createAtLimit), /parentClass must be a reflected class path/);
  await assert.rejects(service.run('edit.create_blueprint', createOverLimit), /invalid request data depth/);
  assert.equal((await callTool('ue427_read', { action: 'validate_edit', edit: createOverOuter }, { ipc: false })).category, 'invalid');

  const dataAtLimit = { project, session: 's', action: 'data_batch', asset: nest(32), batch: { expectedDirty: false, operations: [] } };
  const dataOverLimit = { project, session: 's', action: 'data_batch', asset: nest(33), batch: { expectedDirty: false, operations: [] } };
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: dataAtLimit }), /asset must be a \/Game\/\.\.\./);
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: dataOverLimit }), /invalid request data depth/);
  await assert.rejects(service.run('edit.data_batch', dataAtLimit), /asset must be a \/Game\/\.\.\./);
  await assert.rejects(service.run('edit.data_batch', dataOverLimit), /invalid request data depth/);

  const batchNestedOk = { project, session: 's', action: 'data_batch', asset: '/Game/Test', batch: { expectedDirty: false, operations: [{ opId: 'x', op: 'set_scalar', value: nest(29) }] } };
  const batchNestedOver = { project, session: 's', action: 'data_batch', asset: '/Game/Test', batch: { expectedDirty: false, operations: [{ opId: 'x', op: 'set_scalar', value: nest(30) }] } };
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: batchNestedOk }), /invalid data operation/);
  await assert.rejects(service.run('read.offline', { action: 'validate_edit', edit: batchNestedOver }), /invalid data batch size/);

  assert.equal(getterHits, 0);
  assert.equal(toJsonHits, 0);
  assert.deepEqual(calls, []);
});

test('validation and disabled operations reject before host authorization or I/O', async () => {
  let authorizations = 0;
  const { service, calls } = fixture({ authorize() { authorizations++; return true; }, assertWritable: () => true });
  for (const [opId, args, pattern] of [
    ['unknown', inspect, /Unsupported domain operation/],
    ['native.query', { ...inspect, loadIfNeeded: true }, /unexpected key\(s\) loadIfNeeded/],
    ['native.query', { ...inspect, content: 'registry' }, /Registry live reads are disabled/],
    ['native.query', { ...inspect, content: 'static_mesh' }, /StaticMesh live reads are disabled/],
    ['edit.blueprint_batch', { ...editArgs(), operations: [] }, /unexpected key|invalid/i],
    ['edit.blueprint_batch', { ...editArgs(), batch: { expectedDirty: false, operations: [] } }, /invalid edit batch/i],
  ]) await assert.rejects(service.run(opId, args), pattern);
  assert.equal(authorizations, 0);
  assert.deepEqual(calls, []);
});

test('core requires an explicit true authorization before any read I/O', async () => {
  for (const decision of [false, undefined, null, 'allowed-once']) {
    const { service, calls } = fixture({ authorize: () => decision, assertWritable: () => true });
    assert.equal((await service.run('native.query', inspect)).error.code, 'approval_denied');
    assert.deepEqual(calls, []);
  }
});

test('host policy sees immutable request data and the same cancellation signal', async () => {
  const args = { ...inspect };
  const signal = new AbortController().signal;
  let authorization;
  const { service, calls } = fixture({
    assertWritable: () => true,
    authorize(context) {
      authorization = context;
      assert.equal(context.request.project, project);
      assert.equal(Object.isFrozen(context.request), true);
      args.target = '/Game/Changed';
      return true;
    },
  });
  const value = await service.run('native.query', args, { signal });
  assert.equal(value.identity.asset, '/Game/Test');
  assert.equal(authorization.signal, signal);
  assert.equal(authorization.viewOnly, true);
  assert.deepEqual(calls.map(call => call.input.operation ?? call.input.action), ['check', 'status', 'query']);
  assert.equal(calls.at(-1).input.session, 's');
  assert.equal(calls.at(-1).input.parameters.loadIfNeeded, false);
});

test('core refuses writes without explicit writable permission', async () => {
  for (const decision of [false, undefined, null]) {
    let authorized = false;
    const { service, calls } = fixture({ assertWritable: () => decision, authorize() { authorized = true; return true; } });
    await assert.rejects(service.run('edit.blueprint_batch', editArgs()), { code: 'approval_denied' });
    await assert.rejects(service.run('bridge.deploy', { project, action: 'deploy' }), { code: 'approval_denied' });
    assert.equal(authorized, false);
    assert.deepEqual(calls, []);
  }
});

test('edit uses the authorized snapshot and requires the matching live bridge', async () => {
  const args = editArgs();
  const { service, calls } = fixture({
    assertWritable: () => true,
    authorize({ request }) { assert.equal(request.batch.operations[0].name, 'Health'); args.batch.operations[0].name = 'Changed'; return true; },
  });
  await service.run('edit.blueprint_batch', args);
  assert.deepEqual(calls.map(call => call.input.operation), ['status', 'blueprint_batch']);
  assert.equal(calls[1].input.batch.operations[0].name, 'Health');
  for (const [live, pattern] of [
    [ready({ session: 'other', capabilities: [OPERATION_CAPABILITIES.blueprint_batch] }), /mismatch/],
    [ready({ build_id: 'old', capabilities: [OPERATION_CAPABILITIES.blueprint_batch] }), /mismatch/],
    [ready(), /ops_module_unavailable/],
  ]) {
    const rejected = fixture(allow, { editorRequest: () => result(live) });
    await assert.rejects(rejected.service.run('edit.blueprint_batch', editArgs()), pattern);
    assert.equal(rejected.calls.length, 1);
  }
});

test('cancellation before or during approval prevents publication', async () => {
  for (const before of [true, false]) {
    const controller = new AbortController();
    if (before) controller.abort();
    const { service, calls } = fixture({ assertWritable: () => true, authorize() { controller.abort(); return true; } });
    await assert.rejects(service.run('edit.blueprint_batch', editArgs(), { signal: controller.signal }), { code: 'cancelled' });
    assert.deepEqual(calls, []);
  }
});

test('cancellation during the live handshake prevents edit publication with a cancellation code', async () => {
  const controller = new AbortController();
  const { service, calls } = fixture(allow, { editorRequest() {
    controller.abort();
    return result(ready({ capabilities: [...CAPABILITIES, OPERATION_CAPABILITIES.blueprint_batch] }));
  } });
  await assert.rejects(service.run('edit.blueprint_batch', editArgs(), { signal: controller.signal }), { code: 'cancelled' });
  assert.deepEqual(calls.map(call => call.input.operation), ['status']);
});

test('published request errors retain identity and are never replayed', async () => {
  const error = Object.assign(new Error('result unknown'), { code: 'request_timeout', requestId: 'original', receiptPath: 'pending.json' });
  const { service, calls } = fixture(allow, { editorRequest(input) {
    if (input.operation === 'status') return result(ready({ capabilities: [...CAPABILITIES, OPERATION_CAPABILITIES.blueprint_batch] }));
    throw error;
  } });
  await assert.rejects(service.run('edit.blueprint_batch', editArgs()), actual => actual === error);
  assert.deepEqual(calls.map(call => call.input.operation), ['status', 'blueprint_batch']);
});

test('maintenance keeps prepare and deploy approvals separate, forbids prepare under deploy, and verify uses a fresh handshake', async () => {
  const reasons = [];
  const { service, calls } = fixture({ assertWritable: () => true, authorize(context) { reasons.push([context.opId, context.reason]); return true; } }, {
    async manageBridge(input, { approve }) {
      if (input.action === 'prepare') {
        await approve('build', 'prepare');
        return { outcome: 'prepared' };
      }
      if (input.action === 'deploy') {
        await approve('replace', 'deploy');
        return { outcome: 'deployed' };
      }
      return checked;
    },
  });
  assert.equal((await service.run('bridge.prepare', { project, action: 'prepare' })).outcome, 'prepared');
  assert.equal((await service.run('bridge.deploy', { project, action: 'deploy' })).outcome, 'deployed');
  assert.deepEqual(reasons, [['bridge.prepare', 'build'], ['bridge.deploy', 'replace']]);
  assert.equal((await service.run('bridge.verify', { project, action: 'verify' })).status, 'live_verified');
  assert.deepEqual(calls.map(call => call.input.action ?? call.input.operation), ['prepare', 'deploy', 'status']);
  await service.run('bridge.check', { project });
  assert.equal(calls.at(-1).input.action, 'check');

  let unauthorized = 0;
  const blocked = fixture({ assertWritable: () => true, authorize() { unauthorized++; return true; } }, {
    manageBridge: async (_input, { approve }) => { await approve('build', 'prepare'); return { outcome: 'deployed' }; },
  });
  await assert.rejects(blocked.service.run('bridge.deploy', { project, action: 'deploy' }), { code: 'approval_denied' });
  assert.equal(unauthorized, 0);
});

test('maintenance rejects missing or disallowed bridge sub-steps without invoking authorize', async () => {
  for (const [opId, parentAction, badStep] of [
    ['bridge.deploy', 'deploy', undefined],
    ['bridge.deploy', 'deploy', 'unknown_step'],
    ['bridge.prepare', 'prepare', 'deploy'],
    ['bridge.prepare', 'prepare', 'enable_project'],
    ['bridge.check', 'check', 'prepare'],
  ]) {
    let authorized = 0;
    const { service } = fixture(
      { assertWritable: () => true, authorize() { authorized++; return true; } },
      { async manageBridge(_input, { approve }) { await approve('step', badStep); return { outcome: 'deployed' }; } }
    );
    await assert.rejects(
      service.run(opId, { project, action: parentAction }),
      { code: 'approval_denied' },
      `${parentAction} with step=${String(badStep)}`
    );
    assert.equal(authorized, 0, `${parentAction} with step=${String(badStep)} must not call authorize`);
  }
});

test('bridge.deploy sub-actions require explicit snapshotted enableProject/reopenEditor true and still authorize', async () => {
  for (const [step, flag] of [['enable_project', 'enableProject'], ['reopen', 'reopenEditor']]) {
    for (const value of [undefined, false]) {
      const seen = [];
      const { service } = fixture(
        { assertWritable: () => true, authorize(ctx) { seen.push(ctx.opId); return true; } },
        { async manageBridge(_input, { approve }) { await approve('sub-step', step); return { outcome: 'deployed' }; } }
      );
      const args = { project, action: 'deploy', ...(value === undefined ? {} : { [flag]: value }) };
      await assert.rejects(service.run('bridge.deploy', args), { code: 'approval_denied' });
      assert.deepEqual(seen, [], `${flag}=${String(value)} must not forward ${step} to authorize`);
    }

    // Explicit true still passes through policy.authorize (both allow and deny honored).
    const allowedSeen = [];
    const allowed = fixture(
      { assertWritable: () => true, authorize(ctx) { allowedSeen.push(ctx.opId); return true; } },
      { async manageBridge(_input, { approve }) { await approve('sub-step', step); return { outcome: 'deployed' }; } }
    );
    assert.equal((await allowed.service.run('bridge.deploy', { project, action: 'deploy', [flag]: true })).outcome, 'deployed');
    assert.deepEqual(allowedSeen, [`bridge.${step}`]);

    const deniedSeen = [];
    const denied = fixture(
      { assertWritable: () => true, authorize(ctx) { deniedSeen.push(ctx.opId); return false; } },
      { async manageBridge(_input, { approve }) { await approve('sub-step', step); return { outcome: 'deployed' }; } }
    );
    await assert.rejects(denied.service.run('bridge.deploy', { project, action: 'deploy', [flag]: true }), { code: 'approval_denied' });
    assert.deepEqual(deniedSeen, [`bridge.${step}`]);

    // Mutating caller args to true after assertWritable awaits cannot bypass snapshot.
    const args = { project, action: 'deploy', [flag]: false };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const mutSeen = [];
    const mut = fixture(
      { assertWritable: () => gate, authorize(ctx) { mutSeen.push(ctx.opId); return true; } },
      { async manageBridge(_input, { approve }) { await approve('sub-step', step); return { outcome: 'deployed' }; } }
    );
    const pending = mut.service.run('bridge.deploy', args);
    args[flag] = true;
    release(true);
    await assert.rejects(pending, { code: 'approval_denied' });
    assert.deepEqual(mutSeen, []);
  }
});

test('bridge maintenance enforces per-action argument scoping and rejects closeEditor', async () => {
  let callbacks = 0;
  const { service, calls } = fixture({ authorize() { callbacks++; return true; }, assertWritable() { callbacks++; return true; } });
  const badCases = [
    ['bridge.deploy', { project, action: 'deploy', closeEditor: true }],
    ['bridge.deploy', { project, action: 'deploy', closeEditor: false }],
    ['bridge.prepare', { project, action: 'prepare', closeEditor: true }],
    ['bridge.check', { project, action: 'check', closeEditor: false }],
    ['bridge.verify', { project, action: 'verify', closeEditor: true }],
    ['bridge.prepare', { project, action: 'prepare', enableProject: true }],
    ['bridge.prepare', { project, action: 'prepare', reopenEditor: true }],
    ['bridge.check', { project, action: 'check', enableProject: false }],
    ['bridge.check', { project, action: 'check', reopenEditor: false }],
    ['bridge.verify', { project, action: 'verify', enableProject: true }],
    ['bridge.verify', { project, action: 'verify', reopenEditor: true }],
    ['bridge.verify', { project, action: 'verify', engineRoot: 'C:/UE427' }],
    ['bridge.verify', { project, action: 'verify', cacheRoot: 'C:/Cache' }],
    ['bridge.prepare', { project, action: 'prepare', reloadOps: true, session: 's', candidateManifestSha256: 'a'.repeat(64) }],
    ['bridge.check', { project, action: 'check', reloadOps: true, session: 's', candidateManifestSha256: 'a'.repeat(64) }],
    ['bridge.verify', { project, action: 'verify', recoverTransactionId: '11111111-1111-4111-8111-111111111111' }],
  ];
  for (const [opId, args] of badCases) {
    await assert.rejects(service.run(opId, args), TypeError, `${opId} ${JSON.stringify(args)}`);
  }
  assert.equal(callbacks, 0);
  assert.deepEqual(calls, []);
});

test('maintenance snapshots action and project before writable permission awaits', async () => {
  const args = { project, action: 'prepare' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service, calls } = fixture({ authorize: () => true, assertWritable: () => gate });
  const pending = service.run('bridge.prepare', args);
  args.action = 'deploy';
  args.project = 'changed.uproject';
  release(true);
  await pending;
  assert.equal(calls[0].input.action, 'prepare');
  assert.equal(calls[0].input.project, project);
});

test('maintenance verify uses the project authorized before awaiting approval', async () => {
  const args = { project, action: 'verify' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reason;
  const { service, calls } = fixture({ assertWritable: () => true, authorize(context) { reason = context.reason; return gate; } });
  const pending = service.run('bridge.verify', args);
  args.project = project.replace('Fixture.uproject', 'Other.uproject');
  release(true);
  const value = await pending;
  assert.match(reason, /Verify the running/);
  assert.ok(reason.includes(project));
  assert.equal(calls[0].input.project, project);
  assert.equal(value.project, project);
});

test('invalid maintenance input causes no policy callbacks or I/O', async () => {
  let callbacks = 0;
  const { service, calls } = fixture({ authorize() { callbacks++; return true; }, assertWritable() { callbacks++; return true; } });
  for (const [opId, args] of [
    ['bridge.prepare', { project: 'relative.uproject', action: 'prepare' }],
    ['bridge.verify', { project: 'relative.uproject', action: 'verify' }],
    ['bridge.deploy', { project, action: 'deploy', engineRoot: 'relative' }],
    ['bridge.deploy', { project, action: 'deploy', extra: {} }],
  ]) {
    const value = await service.run(opId, args).catch(error => error);
    assert.ok(value instanceof Error || value.outcome === 'failed');
  }
  assert.equal(callbacks, 0);
  assert.deepEqual(calls, []);
});

test('service.run dispatches structured domain operations and passes opId to host policy', async () => {
  const seen = [];
  const { service } = fixture({
    assertWritable(context) { seen.push(['writable', context.opId]); return true; },
    authorize(context) { seen.push(['authorize', context.opId, context.viewOnly ?? false]); return true; },
  }, {
    async manageBridge(input, { approve }) {
      if (input.action === 'deploy') {
        await approve('deploy plugin', 'deploy');
        return { outcome: 'deployed' };
      }
      return checked;
    },
  });
  const catalog = await service.run('read.offline', { action: 'discover' });
  assert.equal(catalog.freshness, 'offline_catalog');
  await service.run('bridge.status', { project });
  await service.run('bridge.deploy', { project });
  assert.deepEqual(seen, [
    ['authorize', 'bridge.status', true],
    ['writable', 'bridge.deploy'],
    ['authorize', 'bridge.deploy', false],
  ]);
  await assert.rejects(service.run('unknown.op', {}), /Unsupported domain operation/);
  assert.ok(OPERATIONS['bridge.deploy'].mcpTool === 'ue427_bridge_maintain');
});

test('service.run strictly binds opId and rejects conflicting actions, contents, or stray bridge.status fields before policy or I/O', async () => {
  let policyCalls = 0;
  const { service, calls } = fixture({
    assertWritable() { policyCalls++; return true; },
    authorize() { policyCalls++; return true; },
  });
  const conflicts = [
    ['inspect.logs', { project, session: 's', action: 'screenshot', output_path: 'C:/tmp/shot.png' }],
    ['edit.blueprint_batch', { project, session: 's', action: 'save', packages: ['/Game/Test'] }],
    ['edit.save_packages', { project, session: 's', action: 'batch', asset: '/Game/Test', batch: { expectedDirty: false, operations: [] } }],
    ['edit.blueprint_batch', { ...editArgs(), operation: 'save_packages' }],
    ['play.pie_status', { project, session: 's', action: 'pie_start' }],
    ['search.assets', { project, session: 's', action: 'graph', asset: '/Game/Test' }],
    ['build.plan', { project, action: 'compile' }],
    ['bridge.check', { project, action: 'deploy' }],
    ['bridge.status', { project, session: 'unexpected' }],
    ['bridge.preflight', { project, action: 'deploy' }],
    ['read.offline', { project, target: '/Game/Test', fields: ['SRGB'] }],
    ['load.blueprint_structure', { project, session: 's', target: '/Game/Test', content: 'data.structure' }, /conflicts with content="data\.structure"/],
    ['native.query', { action: 'discover', project, session: 's' }, /native\.query requires target/],
    ['native.query', { action: 'discover' }, /requires a non-empty session/],
    ['native.query', { project, target: '/Game/Test', content: 'blueprint.structure', session: 's' }, /does not accept structure load contents/],
    ['native.query', { project, target: '/Game/Test', fields: ['SRGB'] }, /requires a non-empty session/],
    ['load.blueprint_structure', { project, target: '/Game/Test' }, /requires a non-empty session/],
    ['python.exec', { project, session: 's', code: 'pass', action: 'exec' }],
  ];
  for (const [opId, args, pattern] of conflicts) {
    await assert.rejects(service.run(opId, args), pattern ?? TypeError, `${opId} must reject conflicting args`);
  }
  assert.equal(policyCalls, 0);
  assert.deepEqual(calls, []);
});

test('every registered core operation dispatches with its own policy and wire identity', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ue427-core-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = join(dir, 'Demo.uproject');
  const logPath = join(dir, 'build.log');
  writeFileSync(project, '{}');
  writeFileSync(logPath, 'Build succeeded');
  const asset = '/Game/Test', session = 's';
  const material = { kind: 'scalar', name: 'Amount', association: 'global', index: -1 };
  const expected = { ...material, base: '/Game/Base.Base', effective: 2, sources: [
    { guid: '1234567890abcdef1234567890abcdef', owner: '/Game/Base.Base', default: 2 },
  ], functions: [], levels: [{ path: '/Game/Inst.Inst', local: false }] };
  const batch = op => ({ asset, batch: { expectedDirty: false, operations: [op] } });
  const inputs = {
    'read.offline': { action: 'discover' },
    'search.inventory': { roots: [{ directory: dir, mountPath: '/Game' }] },
    'search.assets': { packagePath: '/Game' },
    'load.graph': { asset, graph: { name: 'Graph' } },
    'load.blueprint_structure': { target: asset },
    'load.data_structure': { target: asset },
    'load.material_structure': { target: asset, ...material },
    'native.query': { target: asset, content: 'blueprint' },
    'inspect.logs': {}, 'inspect.state': {}, 'inspect.screenshot': { output_path: join(dir, 'shot.png') },
    'play.pie_start': {}, 'play.pie_status': {}, 'play.pie_stop': { run_id: 'pie' },
    'play.automation_list': {}, 'play.automation_status': {},
    'play.automation_run': { tests: ['Fixture'] }, 'play.automation_stop': { run_id: 'test' },
    'edit.create_blueprint': { asset, parentClass: '/Script/Engine.Actor' },
    'edit.blueprint_batch': { asset, batch: editArgs().batch },
    'edit.data_batch': batch({ opId: 'field', op: 'set_scalar', target: { field: 'Number', owner: '/Script/Test.Data' },
      expected: { type: 'int', value: 7 }, value: { type: 'int', value: 11 } }),
    'edit.material_batch': batch({ opId: 'material', expected, value: 7 }),
    'edit.actor_batch': batch({ opId: 'spawn', op: 'spawn_actor', classPath: '/Script/Engine.Actor' }),
    'edit.save_packages': { packages: [asset] },
    'python.exec': { code: 'pass' },
    'bridge.status': {}, 'bridge.check': {}, 'bridge.preflight': {}, 'bridge.verify': {},
    'bridge.prepare': {}, 'bridge.deploy': {},
    'build.plan': { engineRoot: dir }, 'build.check': {}, 'build.diagnose_log': { logPath },
    'build.compile': { engineRoot: dir, skipStaticCheck: true },
  };
  assert.ok(Object.isFrozen(CORE_OPERATION_IDS));
  assert.deepEqual([...CORE_OPERATION_IDS].sort(), Object.keys(inputs).sort());
  const plugin = 'C:/Fixture/Plugins/UE427EditorBridge';
  const dll = plugin + '/Binaries/Win64/UE4Editor-UE427EditorBridge.dll';
  const handshake = ready({
    capabilities: [...CAPABILITIES, 'runtime_identity_v1', ...Object.values(OPERATION_CAPABILITIES)],
    runtime_identity: { unavailable: [], module_path: dll, module_manager_path: dll, plugin_root: plugin },
  });
  const signal = new AbortController().signal;
  for (const [opId, spec] of Object.entries(OPERATIONS)) {
    const events = [], approvals = [], requests = [];
    const service = createUE427Service({
      prepareQuery,
      policy: {
        assertWritable(ctx) { events.push('write:' + ctx.opId); return true; },
        authorize(ctx) { events.push('authorize:' + ctx.opId); approvals.push(ctx); return true; },
      },
      listDirectory() { events.push('list'); return { entries: [], skipped: {} }; },
      async manageBridge({ action }, { approve }) {
        if (action !== 'check') await approve(action, action);
        events.push(action);
        return checked;
      },
      editorRequest(request) {
        events.push(request.operation);
        requests.push(request);
        return result(request.operation === 'status' ? handshake : domainReport(request));
      },
      buildDependencies: {
        logDir: dir,
        findEditorPids() { events.push('probe'); return []; },
        runProcess() { events.push('ubt'); return { exitCode: 0, output: 'Build succeeded' }; },
      },
    });
    if (spec.layer !== 'core') {
      await assert.rejects(service.run(opId, {}), /Unsupported domain operation/);
      assert.deepEqual(events, [], opId);
      continue;
    }
    assert.ok(Object.hasOwn(inputs, opId), opId);
    const args = { ...(spec.requiresProject && { project }), ...(spec.requiresSession && { session }), ...inputs[opId] };
    const value = await service.run(opId, args, { signal });
    const expectedEvents = [];
    if (!spec.viewOnly && spec.effect !== 'load') expectedEvents.push('write:' + opId);
    if (!['read.offline', 'search.inventory', 'bridge.check'].includes(opId)) {
      expectedEvents.push('authorize:' + opId);
      assert.equal(approvals.length, 1, opId);
      const [approval] = approvals;
      assert.equal(approval.toolName, spec.mcpTool, opId);
      assert.equal(approval.viewOnly ?? false, spec.viewOnly, opId);
      assert.equal(approval.signal, signal, opId);
      if (approval.request) assert.equal(approval.request.operation, spec.wireOperation, opId);
    }
    const special = {
      'read.offline': [], 'search.inventory': ['list'], 'native.query': ['check', 'status', 'query'],
      'bridge.status': ['check', 'status'], 'bridge.check': ['check'], 'bridge.preflight': ['status'],
      'bridge.verify': ['status'], 'bridge.prepare': ['prepare'], 'bridge.deploy': ['deploy'],
      'build.plan': ['probe'], 'build.compile': ['probe', 'ubt'], 'build.check': [], 'build.diagnose_log': [],
    };
    assert.deepEqual(events, expectedEvents.concat(special[opId] ?? ['status', spec.wireOperation]), opId);
    if (opId === 'read.offline') assert.equal(value.freshness, 'offline_catalog');
    if (opId.startsWith('build.')) assert.equal(value.action, opId.slice(6));
    if (opId === 'build.compile') assert.equal(value.ok, true);
    if (spec.requiresSession) {
      const published = requests.at(-1);
      assert.equal(published.session, session, opId);
      assert.equal(published.operation, spec.wireOperation, opId);
      if (published.play || published.runtime) assert.equal((published.play ?? published.runtime).action, opId.split('.')[1]);
      if (!['native.query', 'load.blueprint_structure'].includes(opId)) assert.equal(published, approvals[0].request, opId);
    }
  }
});

test('Ops preflight rejects missing ops_pack, legacy builtinDomains, and malformed module entries', async () => {
  const basePack = ready().ops_pack;
  for (const [pack, accepted] of [
    [undefined, false],
    [{ ...basePack, activeManifestSha256: '', modules: {} }, false],
    [{ ...basePack, activeManifestSha256: '', modules: {}, builtinDomains: ['BlueprintOps'] }, false],
    [{ ...basePack, modules: { BlueprintOps: { generation: 1 } } }, false],
    [{ ...basePack, modules: { BlueprintOps: basePack.modules.BlueprintOps } }, true],
  ]) {
    const live = ready({ capabilities: ['ops_pack_v1', OPERATION_CAPABILITIES.blueprint_batch] });
    if (pack === undefined) delete live.ops_pack;
    else live.ops_pack = pack;
    const { service, calls } = fixture(allow, { editorRequest: () => result(live) });
    const attempt = service.run('edit.blueprint_batch', editArgs());
    if (!accepted) await assert.rejects(attempt, { code: 'ops_module_unavailable', rejectedBeforeExecution: true });
    else await attempt;
    assert.equal(calls.length, accepted ? 2 : 1);
  }
});
