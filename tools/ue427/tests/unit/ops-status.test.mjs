import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createUE427Service } from '../../src/core/index.js';
import { assessOpsPack } from '../../src/ops/ops-status.mjs';
import { OPS_ABI, OPS_DOMAINS } from '../../src/ops/ops-contract.mjs';
import { BASE_CAPABILITIES, BUILD_ID, OPERATION_CAPABILITIES } from '../../src/contract/wire.mjs';
import { fixture as mcpFixture } from '../fixtures/mcp-fixture.mjs';
import { project, ready, CAPABILITIES, domainReport } from '../fixtures/support.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const allow = { authorize: () => true, assertWritable: () => true };
const checked = { outcome: 'checked', installed: 'current_unverified', pluginEnabled: true, editorCount: 1, conflicts: [] };
const allDomainCaps = Object.values(OPS_DOMAINS).flatMap(d => d.capabilities);
const fullLive = (overrides = {}) => ready({
  capabilities: [...CAPABILITIES, 'ops_pack_v1', 'runtime_identity_v1', ...allDomainCaps, ...Object.values(OPERATION_CAPABILITIES)],
  runtime_identity: {
    plugin_root: 'D:/UE/Engine/Plugins/UE427EditorBridge',
    module_path: 'D:/UE/Engine/Plugins/UE427EditorBridge/Binaries/Win64/UE4Editor-UE427EditorBridge.dll',
    module_manager_path: 'D:/UE/Engine/Plugins/UE427EditorBridge/Binaries/Win64/UE4Editor-UE427EditorBridge.dll',
    unavailable: [],
  },
  ...overrides,
});
const packWith = (overrides = {}) => ({ ...ready().ops_pack, ...overrides });

function serviceFor(live, reply) {
  const calls = [];
  const service = createUE427Service({
    policy: allow,
    manageBridge: async args => { calls.push(args.action); return checked; },
    editorRequest: async req => {
      calls.push(req.operation);
      if (req.operation === 'status') return { report: live, receiptPath: 'status.json', elapsedMs: 1 };
      return { report: reply ? reply(req) : domainReport(req, live.session), receiptPath: 'op.json', elapsedMs: 1 };
    },
  });
  return { service, calls };
}

const OPS_RUN_TABLE = [
  ['edit.actor_batch', 'actor_batch', { project, session: 's', asset: '/Game/Map', batch: { expectedDirty: false, operations: [{ opId: 'a', op: 'spawn_actor', classPath: '/Script/Engine.Actor' }] } }],
  ['edit.data_batch', 'data_batch', { project, session: 's', asset: '/Game/DA', batch: { expectedDirty: false, operations: [{ opId: 'd', op: 'set_scalar', target: { field: 'N', owner: '/Script/Test.Data' }, expected: { type: 'int', value: 1 }, value: { type: 'int', value: 2 } }] } }],
  ['load.data_structure', 'read_data_structure', { project, session: 's', target: '/Game/DA' }],
  ['edit.material_batch', 'material_batch', { project, session: 's', asset: '/Game/MI', batch: { expectedDirty: false, operations: [{ opId: 'm', expected: { name: 'A', kind: 'scalar', association: 'global', index: -1, base: '/Game/B.B', effective: 1, functions: [], levels: [{ path: '/Game/MI.MI', local: false }], sources: [{ guid: '1234567890abcdef1234567890abcdef', owner: '/Game/B.B', default: 1 }] }, value: 2 }] } }],
  ['load.material_structure', 'read_material_structure', { project, session: 's', target: '/Game/MI', name: 'A', kind: 'scalar', association: 'global', index: -1 }],
  ['edit.create_blueprint', 'create_blueprint', { project, session: 's', asset: '/Game/BP_New', parentClass: '/Script/Engine.Actor' }],
  ['edit.blueprint_batch', 'blueprint_batch', { project, session: 's', action: 'batch', asset: '/Game/BP', batch: { expectedDirty: false, operations: [{ opId: 'b', op: 'add_function', name: 'Foo' }] } }],
  ['load.blueprint_structure', 'read_blueprint_structure', { project, session: 's', target: '/Game/BP' }],
  ['load.graph', 'discover_blueprint_graph', { project, session: 's', asset: '/Game/BP', graph: { name: 'EventGraph' }, query: '', limit: 5 }],
];

test('all 9 Ops operations reject missing, legacy builtinDomains, and self-contradictory packs before publish', async () => {
  const validModules = ready().ops_pack.modules;
  const badPacks = [
    ['missing_ops_pack', undefined, 'ops_pack_missing'],
    ['null_ops_pack', null, 'ops_pack_missing'],
    ['wrong_abi', packWith({ abiVersion: 'ue427-ops-abi-v0' }), 'ops_pack_invalid'],
    ['wrong_bridge_build', packWith({ bridgeBuildId: 'UE427EditorBridge-0.13.0' }), 'ops_pack_invalid'],
    ['missing_epoch', packWith({ epoch: undefined }), 'ops_pack_invalid'],
    ['invalid_epoch', packWith({ epoch: 'not-an-epoch' }), 'ops_pack_invalid'],
    ['invalid_modules_type', packWith({ modules: null }), 'ops_pack_invalid'],
    ['modules_without_manifest_sha', packWith({ activeManifestSha256: '' }), 'ops_pack_invalid'],
    ['unknown_domain_key', packWith({ modules: { FakeOps: validModules.ActorOps } }), 'ops_pack_invalid'],
    ['empty_module_entry', packWith({ modules: { ActorOps: {} } }), 'ops_pack_invalid'],
    ['generation_only_no_sha', packWith({ modules: { ActorOps: { generation: 1 } } }), 'ops_pack_invalid'],
    ['zero_generation', packWith({ modules: { ActorOps: { ...validModules.ActorOps, generation: 0 } } }), 'ops_pack_invalid'],
    ['bad_dll_sha', packWith({ modules: { ActorOps: { ...validModules.ActorOps, dllSha256: 'BAD' } } }), 'ops_pack_invalid'],
    ['forged_operations', packWith({ modules: { ActorOps: { ...validModules.ActorOps, operations: ['save_packages'] } } }), 'ops_pack_invalid'],
    ['forged_capabilities', packWith({ modules: { ActorOps: { ...validModules.ActorOps, capabilities: ['native_action_v1'] } } }), 'ops_pack_invalid'],
    ['missing_operations', packWith({ modules: { ActorOps: { generation: 1, dllSha256: validModules.ActorOps.dllSha256, capabilities: validModules.ActorOps.capabilities } } }), 'ops_pack_invalid'],
    ['missing_capabilities', packWith({ modules: { ActorOps: { generation: 1, dllSha256: validModules.ActorOps.dllSha256, operations: validModules.ActorOps.operations } } }), 'ops_pack_invalid'],
    ['legacy_builtin_domains', packWith({ activeManifestSha256: '', modules: {}, builtinDomains: Object.keys(OPS_DOMAINS) }), 'empty', undefined],
  ];

  for (const [label, pack, expectedState, expectedReason] of badPacks.map(([label, pack, r]) =>
    r === 'empty' ? [label, pack, 'empty', undefined] : [label, pack, 'unavailable', r])) {
    const live = fullLive();
    if (pack === undefined) delete live.ops_pack;
    else live.ops_pack = pack;
    const summary = assessOpsPack(live);
    assert.equal(summary.state, expectedState, label);
    assert.equal(summary.reason, expectedReason, label);
    assert.deepEqual(summary.activeDomains, [], label);

    for (const [opId, wireOp, args] of OPS_RUN_TABLE) {
      const { service, calls } = serviceFor(live);
      if (opId === 'load.blueprint_structure') {
        const res = await service.run(opId, args);
        assert.equal(res.status, 'failed', `${label} / ${wireOp}`);
        assert.equal(res.error?.code, 'ops_module_unavailable', `${label} / ${wireOp}`);
        assert.equal(res.recovery?.automaticRetry, false, `${label} / ${wireOp}`);
      } else {
        await assert.rejects(
          () => service.run(opId, args),
          err => err.code === 'ops_module_unavailable' && err.rejectedBeforeExecution === true,
          `${label} / ${wireOp}`
        );
      }
      assert.deepEqual(calls, ['status'], `${label} / ${wireOp} must not publish business request`);
    }
  }
});

test('partial activation separates missing and degraded domains and enforces per-operation capability only', async () => {
  const validModules = ready().ops_pack.modules;
  const live = fullLive({
    capabilities: [...CAPABILITIES, 'ops_pack_v1', 'actor_batch_v1', OPERATION_CAPABILITIES.data_batch],
    ops_pack: packWith({
      modules: { ActorOps: validModules.ActorOps, DataOps: validModules.DataOps },
      diagnostics: { BlueprintOps: 'ops_dll_hash_mismatch' },
    }),
  });
  const summary = assessOpsPack(live);
  assert.equal(summary.state, 'partial');
  assert.deepEqual(summary.activeDomains, ['ActorOps']);
  assert.deepEqual(summary.degradedDomains, ['DataOps']);
  assert.deepEqual(summary.missingDomains, ['MaterialOps', 'BlueprintOps']);
  assert.equal(summary.domains.ActorOps.loaded, true);
  assert.equal(summary.domains.DataOps.loaded, true);
  assert.equal(summary.domains.DataOps.status, 'degraded');
  assert.deepEqual(summary.domains.DataOps.missingCapabilities, ['data_structure_typed_containers_v8']);
  assert.equal(summary.domains.BlueprintOps.loaded, false);
  assert.equal(summary.domains.BlueprintOps.status, 'missing');
  assert.deepEqual(summary.diagnosticKeys, ['BlueprintOps']);
  assert.equal(Object.hasOwn(summary, 'reason'), false);
  assert.equal(Object.hasOwn(summary, 'hasHistoricalDiagnostics'), false);

  // Single-op capability: data_batch succeeds on degraded DataOps, read_data_structure fails.
  const actorSvc = serviceFor(live, req => ({ status: 'ok', project: req.project, session: 's', request_id: 'r', operation: 'actor_batch', capabilities: ['actor_batch_v1'] }));
  await actorSvc.service.run(OPS_RUN_TABLE[0][0], OPS_RUN_TABLE[0][2]);
  assert.deepEqual(actorSvc.calls, ['status', 'actor_batch']);

  const dataBatchSvc = serviceFor(live, req => ({ status: 'ok', project: req.project, session: 's', request_id: 'r', operation: 'data_batch', capabilities: [OPERATION_CAPABILITIES.data_batch] }));
  await dataBatchSvc.service.run(OPS_RUN_TABLE[1][0], OPS_RUN_TABLE[1][2]);
  assert.deepEqual(dataBatchSvc.calls, ['status', 'data_batch']);

  const dataReadSvc = serviceFor(live);
  await assert.rejects(() => dataReadSvc.service.run(OPS_RUN_TABLE[2][0], OPS_RUN_TABLE[2][2]), { code: 'ops_module_unavailable', rejectedBeforeExecution: true });
  assert.deepEqual(dataReadSvc.calls, ['status']);

  const bpSvc = serviceFor(live);
  await assert.rejects(() => bpSvc.service.run(OPS_RUN_TABLE[6][0], OPS_RUN_TABLE[6][2]), { code: 'ops_module_unavailable', rejectedBeforeExecution: true });
  assert.deepEqual(bpSvc.calls, ['status']);
});

test('summary omits redundant raw ops_pack fields and diagnosticKeys do not block active domains', async () => {
  const live = fullLive({ ops_pack: packWith({ diagnostics: { ActorOps: 'ops_image_budget' } }) });
  const summary = assessOpsPack(live);
  assert.equal(summary.state, 'complete');
  assert.deepEqual(summary.diagnosticKeys, ['ActorOps']);
  for (const redundant of ['reason', 'hasHistoricalDiagnostics', 'diagnostics', 'manifestDrift', 'epoch', 'activeManifestSha256']) {
    assert.equal(Object.hasOwn(summary, redundant), false, `must not duplicate ${redundant}`);
  }
  const { service, calls } = serviceFor(live, req => ({ status: 'ok', project: req.project, session: 's', request_id: 'r', operation: 'actor_batch', capabilities: ['actor_batch_v1'] }));
  await service.run(OPS_RUN_TABLE[0][0], OPS_RUN_TABLE[0][2]);
  assert.deepEqual(calls, ['status', 'actor_batch']);
});

test('incompatible bridge reports unknown without claiming 4 missing domains and preserves session/version errors', async () => {
  const oldLive = fullLive({
    build_id: 'UE427EditorBridge-0.13.0',
    ops_pack: packWith({ activeManifestSha256: '', modules: {}, diagnostics: { trust: 'ops_trust_invalid' } }),
  });
  const oldSummary = assessOpsPack(oldLive);
  assert.equal(oldSummary.state, 'unknown');
  assert.equal(oldSummary.reason, 'bridge_incompatible');
  assert.deepEqual(oldSummary.activeDomains, []);
  assert.deepEqual(oldSummary.degradedDomains, []);
  assert.deepEqual(oldSummary.missingDomains, []);
  assert.deepEqual(oldSummary.domains, {});
  assert.deepEqual(oldSummary.diagnosticKeys, ['trust']);

  const oldEdit = serviceFor(oldLive);
  await assert.rejects(() => oldEdit.service.run(OPS_RUN_TABLE[0][0], OPS_RUN_TABLE[0][2]), { code: 'runtime_mismatch' });
  const oldBpRead = serviceFor(oldLive);
  const oldBpRes = await oldBpRead.service.run(OPS_RUN_TABLE[7][0], OPS_RUN_TABLE[7][2]);
  assert.equal(oldBpRes.status, 'failed');
  assert.equal(oldBpRes.error?.code, 'runtime_identity_unverified');

  const wrongSessionLive = fullLive({ session: 'other-session', ops_pack: packWith({ activeManifestSha256: '', modules: {} }) });
  const wrongEdit = serviceFor(wrongSessionLive);
  await assert.rejects(() => wrongEdit.service.run(OPS_RUN_TABLE[0][0], OPS_RUN_TABLE[0][2]), { code: 'runtime_mismatch' });
  const wrongBpRead = serviceFor(wrongSessionLive);
  const wrongBpRes = await wrongBpRead.service.run(OPS_RUN_TABLE[7][0], OPS_RUN_TABLE[7][2]);
  assert.equal(wrongBpRes.status, 'failed');
  assert.equal(wrongBpRes.error?.code, 'read_failed');
  assert.match(wrongBpRes.error?.message ?? '', /session mismatch/i);
});

test('extra Blueprint batch capabilities keep runtime_mismatch when base module and op capability are active', async () => {
  const live = fullLive({
    capabilities: [...CAPABILITIES, 'ops_pack_v1', ...OPS_DOMAINS.BlueprintOps.capabilities.filter(c => c !== 'blueprint_unlua_bind_v1')],
    ops_pack: packWith({ modules: { BlueprintOps: ready().ops_pack.modules.BlueprintOps } }),
  });
  const { service, calls } = serviceFor(live);
  await assert.rejects(
    () => service.run('edit.blueprint_batch', {
      project, session: 's', action: 'batch', asset: '/Game/BP',
      batch: { expectedDirty: false, operations: [{ opId: 'u', op: 'unlua_bind', expectedModule: '', module: 'UI.Main' }] },
    }),
    { code: 'runtime_mismatch' }
  );
  assert.deepEqual(calls, ['status']);
});

test('kernel-only operations are never gated by missing ops_pack', async () => {
  const bareLive = fullLive();
  delete bareLive.ops_pack;
  for (const [opId, args, wireOp] of [
    ['inspect.logs', { project, session: 's', action: 'logs', cursor: 0 }, 'inspect_runtime'],
    ['play.pie_start', { project, session: 's', action: 'pie_start' }, 'play_control'],
    ['search.assets', { project, session: 's', action: 'assets', packagePath: '/Game' }, 'search_assets'],
    ['python.exec', { project, session: 's', code: 'pass' }, 'exec_python'],
  ]) {
    const { service, calls } = serviceFor(bareLive, req => ({ status: 'ok', project: req.project, session: 's', request_id: 'r' }));
    await service.run(opId, args);
    assert.deepEqual(calls, ['status', wireOp]);
  }
});

test('MCP verify and status expose same-source opsReadiness without altering live_verified, raw ops_pack, or opsDiagnostic', async t => {
  const { dir, disk, ready: mcpReady, invoke } = mcpFixture(t, { ipc: true });
  const plugin = path.join(dir, 'Engine/Plugins/UE427EditorBridge');
  const dll = path.join(plugin, 'Binaries/Win64/UE4Editor-UE427EditorBridge.dll');
  const manifestA = sha('manifest-a');
  const manifestB = sha('manifest-b');
  disk.ops = { activeManifestSha256: manifestB };
  mcpReady.runtime_identity = { plugin_root: plugin, module_path: dll, module_manager_path: dll, unavailable: [] };
  mcpReady.capabilities = [...BASE_CAPABILITIES, 'runtime_identity_v1', 'ops_pack_v1', ...OPS_DOMAINS.ActorOps.capabilities];
  mcpReady.ops_pack = {
    epoch: randomUUID().replaceAll('-', ''),
    abiVersion: OPS_ABI,
    bridgeBuildId: BUILD_ID,
    activeManifestSha256: manifestA,
    modules: { ActorOps: mcpReady.ops_pack.modules.ActorOps },
    diagnostics: { DataOps: 'ops_dll_hash_mismatch' },
  };

  const verified = (await invoke('ue427_bridge', { action: 'verify' })).result;
  assert.equal(verified.status, 'live_verified');
  assert.deepEqual(verified.opsPack, mcpReady.ops_pack);
  assert.equal(verified.opsReadiness.state, 'partial');
  assert.deepEqual(verified.opsReadiness.activeDomains, ['ActorOps']);
  assert.deepEqual(verified.opsReadiness.degradedDomains, []);
  assert.deepEqual(verified.opsReadiness.missingDomains, ['DataOps', 'MaterialOps', 'BlueprintOps']);
  assert.deepEqual(verified.opsReadiness.diagnosticKeys, ['DataOps']);
  assert.equal(Object.hasOwn(verified.opsReadiness, 'reason'), false);

  const status = (await invoke('ue427_bridge', { action: 'status' })).result.report;
  assert.equal(status.status, 'ready');
  assert.deepEqual(status.ops_pack, mcpReady.ops_pack);
  assert.deepEqual(status.autoMaintenance.opsReadiness, verified.opsReadiness);
  assert.deepEqual(status.autoMaintenance.opsDiagnostic, {
    code: 'ops_session_manifest_differs',
    session: 's',
    trustedManifestSha256: manifestB,
    runtimeManifestSha256: manifestA,
  });
});
