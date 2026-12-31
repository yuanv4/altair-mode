import { opsArgs, validateOpsArgs } from '../ops/ops-contract.mjs';
import { assessOpsPack, assertOpsDomainActive } from '../ops/ops-status.mjs';
import path from 'node:path';
import { createQueryArtifactResolver } from '../reading/query-artifacts.mjs';
import { inventoryAssets } from '../asset-inventory.mjs';
export { inventoryAssets } from '../asset-inventory.mjs';

import { createRequest, EDIT_ACTION_SPECS, preflightEditInput, preflightValidateEditEnvelope, statusRequest, withSession } from '../request.mjs';
import { editorRequest as defaultEditorRequest } from '../client.js';
import { manageBridge as defaultManageBridge } from '../bridge-manager.js';
import { isCompatibleBridge } from '../bridge-compatibility.js';
import { createAutoMaintenance } from '../auto-maintenance.js';
import { runtimePreflight } from '../runtime-preflight.mjs';
import { assessRuntimeIdentity } from '../runtime-identity.mjs';
import { snapshot } from '../snapshot.mjs';
import { CODES, fail } from '../errors.mjs';
import { isStrictAbsolute } from '../fs-safety.mjs';
import { BUILD_ID, OPERATION_CAPABILITIES, operationEffect } from '../contract/wire.mjs';
import { runBuildTool } from '../build/build-runner.mjs';
import { batchEffects, blueprintBatchCapabilities } from '../blueprint/blueprint-batch.mjs';
import { isStructureContent } from '../reading/registry.mjs';
import { isOfflineRead, planRead, executeRead } from '../reading/reader.mjs';
export { readArguments, isOfflineRead, planRead } from '../reading/reader.mjs';

import { OPERATIONS, MCP_TOOL_ANNOTATIONS, getOperation } from '../contract/operations.mjs';
export { OPERATIONS, MCP_TOOL_ANNOTATIONS, getOperation };

function pythonExecution() {
  return {
    write: true,
    effects: Object.freeze({ arbitraryCodeExecution: true, sandboxed: false, externalOrDiskSideEffects: true, undoGuaranteesFullRollback: false, disabledDuringPie: true }),
    denial: 'In-editor Python execution not approved',
    reason: 'Execute arbitrary Python code inside the UE4.27 Editor via IPythonScriptPlugin::ExecPythonCommandEx. Not sandboxed; may cause external, disk, or asset side effects. Default single Undo group does not guarantee full rollback. Disabled during PIE. Timeout or cancellation does not prove the script stopped.',
    mismatchMessage: 'Editor session or Python capability mismatch; request not published',
    cancelMessage: 'Python execution cancelled before publication',
  };
}

function playControl(request) {
  const mutating = operationEffect(request.operation, request) === 'write';
  return {
    write: mutating,
    viewOnly: !mutating,
    effects: Object.freeze({ modify: mutating, executeGameplayOrTests: mutating, save: false }),
    denial: 'Play control not approved',
    reason: mutating
      ? `Execute ${request.play.action} in UE4.27 Editor. Bridge only stops PIE sessions it owns; cancellation or stop requests do not guarantee immediate termination.`
      : `Query UE4.27 Editor ${request.play.action} status without starting or stopping PIE or tests.`,
    mismatchMessage: 'Editor session or play control capability mismatch; request not published',
    cancelMessage: 'Play control cancelled before publication; no stop claimed',
  };
}

function runtimeInspection(request) {
  const isScreenshot = request.runtime.action === 'screenshot';
  return {
    write: isScreenshot,
    viewOnly: !isScreenshot,
    effects: Object.freeze({
      loadTarget: false, modify: false, writeFile: isScreenshot,
      ...(isScreenshot ? { outputPath: request.runtime.output_path } : {}),
      compile: false, save: false,
    }),
    denial: 'Runtime inspection not approved',
    reason: isScreenshot
      ? `Capture a PNG screenshot of the UE4.27 ${request.runtime.target ?? 'auto'} viewport and write it to ${request.runtime.output_path} (disk write side effect; does not compile, load assets, or start PIE).`
      : request.runtime.action === 'logs'
        ? 'Read bounded Editor output log entries using an explicit cursor without loading assets, compiling, or starting PIE.'
        : 'Read current Editor runtime state and existing in-memory Blueprint compile diagnostics without loading assets, compiling, or starting PIE.',
    mismatchMessage: 'Editor session or runtime inspect capability mismatch; request not published',
    cancelMessage: 'Runtime inspection cancelled before publication',
  };
}

function savePackages(request) {
  return {
    write: true,
    effects: Object.freeze({ save: true, packages: request.packages, disabledDuringPie: true }),
    denial: 'Explicit asset save not approved',
    reason: `Save ${request.packages.length} explicitly listed UE4.27 package(s) to disk (${request.packages.join(', ')}). Disabled during PIE; never performs blind save_all.`,
    mismatchMessage: 'Editor session or explicit save capability mismatch; request not published',
    cancelMessage: 'Explicit save cancelled before publication',
  };
}

function actorBatch(request) {
  const effects = Object.freeze({ loadTarget: false, loadDependenciesAndPostLoad: false, modify: true, editorCallbacks: true, save: false });
  const reason = `Edit actors in active Editor World ${request.asset} in one Undo group when the transaction remains active. Does not load worlds or save. Editor callbacks may alter state or cancel the transaction. First failure stops later operations; partial changes remain. No automatic retry.`;
  return {
    write: true,
    effects, denial: 'Actor batch not approved', reason,
    mismatchMessage: 'Editor session or actor batch capability mismatch; request not published',
    cancelMessage: 'Actor batch cancelled before publication',
  };
}

function materialOperation(request) {
  const write = request.operation === 'material_batch';
  const reason = write ? 'Edit material instance ' + request.asset + ' in one Undo group when its transaction remains active. Target and dependencies may load and run PostLoad; static switches update permutation resources, and callbacks may alter state or cancel the transaction. First failure stops later operations; partial changes remain. Undo does not unload dependencies or reverse all callbacks. No save or retry.' : 'Read material parameter ' + request.name + ' in ' + request.asset + '. Target and dependencies may load and run PostLoad, which can modify other assets or state. No save or retry.';
  const effects = Object.freeze({ loadTarget: true, loadDependenciesAndPostLoad: true, modify: write, editorCallbacks: true, save: false });
  return {
    write,
    effects, denial: 'Material operation not approved', reason,
    mismatchMessage: 'Editor session or material capability mismatch; request not published',
    cancelMessage: 'Material operation cancelled before publication',
  };
}

function dataInspection(request) {
  return {
    write: false,
    denial: 'Data inspection not approved', reason: `Read reflected fields and current values from data asset ${request.asset}. The target and dependencies may load and run PostLoad, which can modify other assets or state.`,
    mismatchMessage: 'Editor session or data structure capability mismatch; request not published',
    cancelMessage: 'Data inspection cancelled before publication',
  };
}

function dataBatch(request) {
  const effects = Object.freeze({ loadTarget: true, loadDependenciesAndPostLoad: true, modify: true, editorCallbacks: true, save: false });
  const reason = `Edit data asset ${request.asset} in one Undo group when the transaction remains active. The target and dependencies may load and run PostLoad, which can modify other assets or state. Editor callbacks may change state or cancel the transaction, including on failure. The first failure stops the batch; partial changes remain. Undo does not reverse loading or all callback effects. No save or automatic retry.`;
  return {
    write: true,
    effects, denial: 'Data batch not approved', reason,
    mismatchMessage: 'Editor session or data batch capability mismatch; request not published',
    cancelMessage: 'Data batch cancelled before publication',
  };
}

function blueprintBatch(request) {
  const effects = batchEffects(request.batch);
  const reason = `Edit Blueprint ${request.asset} in one Undo group. Target and type dependencies may load and run PostLoad. ${effects.widgetCreationCallbacks ? 'Widget creation runs palette callbacks. ' : ''}Structural edits can compile implicitly${effects.explicitCompile ? ' and an explicit compile follows' : ''}. Compilation can reinstance objects and callbacks can modify state. The first failure stops later operations; dependency loading may have side effects even before any edit. Partial edits remain; Undo does not reverse loading or all compilation effects. No save and no automatic retry.`;
  return {
    write: true, capabilities: blueprintBatchCapabilities(request.batch),
    effects, denial: 'Blueprint batch not approved', reason,
    mismatchMessage: 'Editor session or Blueprint batch capability mismatch; update the bridge through ue427_bridge before retrying; request not published',
    cancelMessage: 'Blueprint batch cancelled before publication',
  };
}

function createBlueprint(request) {
  const reason = `Create ${request.kind} ${request.asset} with parent ${request.parentClass}. The parent class and its dependencies may be loaded, running PostLoad. Creation performs a full compile, may reinstance objects, and runs engine and plugin callbacks. No save; Undo does not guarantee removal of the new asset. A failure may still modify state; do not replay an unknown result.`;
  return {
    write: true,
    denial: 'Blueprint creation not approved', reason,
    mismatchMessage: 'Editor session or Blueprint creation capability mismatch; update the bridge through ue427_bridge before retrying; request not published',
    cancelMessage: 'Blueprint creation cancelled before publication',
  };
}

function graphDiscovery(request) {
  return {
    write: false,
    denial: 'Blueprint graph discovery not approved', reason: `Discover up to ${request.limit} nodes or functions in ${request.asset}, graph ${request.graph.name ?? request.graph.guid}, owner ${request.owner ?? 'self'}, matching ${request.query || 'all'}. The Blueprint, owner and dependencies may load and run PostLoad or compilation callbacks. No save or automatic retry.`,
    mismatchMessage: 'Editor session or graph discovery capability mismatch; update the bridge through ue427_bridge before retrying; request not published',
    cancelMessage: 'Blueprint graph discovery cancelled before publication',
  };
}

function assetSearch(request) {
  const reason = `Search the UE4.27 AssetRegistry disk index under ${request.packagePath}. The result may be incomplete or stale. No asset is loaded or saved.`;
  return {
    write: false,
    viewOnly: true, denial: 'Asset search not approved', reason,
    mismatchMessage: 'Editor session or asset search capability mismatch; request not published',
    cancelMessage: 'Asset search cancelled before publication',
  };
}

function bindAction(input, opId, expected = opId.split('.')[1]) {
  if (input.action !== undefined && (expected === null || input.action !== expected)) {
    throw new TypeError(`${opId} conflicts with action=${JSON.stringify(input.action)}`);
  }
  return expected === null ? input : { ...input, action: expected };
}

function structure(content, describe) {
  return ({ read, executeLiveOperation }, input, { opId, signal }) => {
    if (input.source !== undefined) throw new TypeError(`${opId} does not accept offline source`);
    if (input.content !== undefined && input.content !== content) {
      throw new TypeError(`${opId} conflicts with content=${JSON.stringify(input.content)}`);
    }
    const args = { ...bindAction(input, opId, 'read'), content };
    if (!describe) return read(args, { opId, signal });
    const { params } = planRead(args);
    const spec = OPERATIONS[opId];
    const target = createRequest({ ...params, operation: spec.wireOperation });
    return executeLiveOperation({ opId, toolName: spec.mcpTool, request: target, signal, ...describe(target) });
  };
}

function nativeQuery({ read }, input, options) {
  if (input.source !== undefined) throw new TypeError('native.query does not accept offline source');
  if (input.action !== undefined && !['read', 'discover'].includes(input.action)) {
    throw new TypeError(`native.query conflicts with action=${JSON.stringify(input.action)}`);
  }
  if (['blueprint.structure', 'data.structure', 'material.structure'].includes(input.content) || input.recipe === 'blueprint.structure') {
    throw new TypeError('native.query does not accept structure load contents');
  }
  if (input.target === undefined) throw new TypeError('native.query requires target');
  return read(input, options);
}

function bridgeOperation({ bridge }, input, { opId, signal }) {
  return bridge(bindAction(input, opId), { signal, toolName: OPERATIONS[opId].mcpTool });
}

function buildOperation({ build }, input, { opId, signal }) {
  return build(bindAction(input, opId), { signal, toolName: OPERATIONS[opId].mcpTool });
}

function inventoryOperation({ inventory }, input, { opId, signal }) {
  const { action, ...args } = bindAction(input, opId);
  return inventory(args, { signal });
}

function liveOperation(describe, { action, payload } = {}) {
  return ({ executeLiveOperation }, input, { opId, signal }) => {
    const spec = OPERATIONS[opId];
    if (Object.hasOwn(input, 'operation')) throw new TypeError('Unexpected operation argument');
    const bound = bindAction(input, opId, action);
    const operation = spec.wireOperation;
    let request;
    if (payload) {
      const { project, session, ...params } = bound;
      request = createRequest({ project, session, operation, [payload]: params });
    } else {
      const { action: _action, ...params } = bound;
      request = createRequest({ operation, ...params });
    }
    return executeLiveOperation({ opId, toolName: spec.mcpTool, request, signal, ...describe(request) });
  };
}

const inspect = liveOperation(runtimeInspection, { payload: 'runtime' });
const play = liveOperation(playControl, { payload: 'play' });
const CORE_HANDLERS = Object.freeze({
  'read.offline': ({ read }, input, options) => read(input, options),
  'native.query': nativeQuery,
  'load.blueprint_structure': structure('blueprint.structure'),
  'load.data_structure': structure('data.structure', dataInspection),
  'load.material_structure': structure('material.structure', materialOperation),
  'load.graph': liveOperation(graphDiscovery),
  'search.assets': liveOperation(assetSearch),
  'search.inventory': inventoryOperation,
  'inspect.logs': inspect,
  'inspect.state': inspect,
  'inspect.screenshot': inspect,
  'play.pie_status': play,
  'play.automation_list': play,
  'play.automation_status': play,
  'play.pie_start': play,
  'play.pie_stop': play,
  'play.automation_run': play,
  'play.automation_stop': play,
  'bridge.status': bridgeOperation,
  'bridge.preflight': bridgeOperation,
  'bridge.check': bridgeOperation,
  'bridge.verify': bridgeOperation,
  'bridge.prepare': bridgeOperation,
  'bridge.deploy': bridgeOperation,
  'build.plan': buildOperation,
  'build.check': buildOperation,
  'build.compile': buildOperation,
  'build.diagnose_log': buildOperation,
  'edit.create_blueprint': liveOperation(createBlueprint),
  'edit.blueprint_batch': liveOperation(blueprintBatch, { action: 'batch' }),
  'edit.data_batch': liveOperation(dataBatch),
  'edit.material_batch': liveOperation(materialOperation),
  'edit.actor_batch': liveOperation(actorBatch),
  'edit.save_packages': liveOperation(savePackages, { action: 'save' }),
  'python.exec': liveOperation(pythonExecution, { payload: 'python', action: null }),
});
export const CORE_OPERATION_IDS = Object.freeze(Object.keys(CORE_HANDLERS));
const EDIT_ACTION_BY_OP_ID = Object.freeze(Object.fromEntries(Object.entries(EDIT_ACTION_SPECS).map(([action, spec]) => [spec.opId, action])));

/** Policy callbacks must return true to approve communication or writes. */
export function createUE427Service({ editorRequest = defaultEditorRequest, manageBridge = defaultManageBridge, readReceipt, listDirectory, policy, prepareQuery, queryManifestPath, buildDependencies, approvalBase, writeOpsGrant } = {}) {
  if (typeof editorRequest !== 'function') throw new TypeError('editorRequest is required');
  if (typeof manageBridge !== 'function') throw new TypeError('manageBridge is required');
  if (!policy || typeof policy.authorize !== 'function' || typeof policy.assertWritable !== 'function') {
    throw new TypeError('policy.authorize and policy.assertWritable are required');
  }
  const autoMaintenance = createAutoMaintenance({ manageBridge, editorRequest });
  const resolveQuery = prepareQuery ?? createQueryArtifactResolver({ manifestPath: queryManifestPath, readText: readReceipt });

  async function authorize(context) {
    if (context.signal?.aborted) throw Object.assign(new Error('UE4.27 bridge operation cancelled'), { code: CODES.cancelled });
    const decision = await policy.authorize(Object.freeze(context));
    if (decision !== true) throw Object.assign(new Error(`${context.denial}: not authorized`), { code: CODES.approvalDenied });
    if (context.signal?.aborted) throw Object.assign(new Error('UE4.27 bridge operation cancelled'), { code: CODES.cancelled });
    return true;
  }

  async function assertWritable(context) {
    const decision = await policy.assertWritable(context);
    if (decision !== true) throw Object.assign(new Error('UE4.27 bridge writes are unavailable in the current permission policy.'), { code: CODES.approvalDenied });
    return true;
  }

  async function maintain(args, { signal, toolName }) {
    args = snapshot(args);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('invalid maintenance arguments');
    const ALLOWED_BRIDGE_KEYS = Object.freeze({
      verify: new Set(['project', 'action']),
      check: new Set(['project', 'action', 'engineRoot', 'cacheRoot']),
      prepare: new Set(['project', 'action', 'engineRoot', 'cacheRoot']),
      deploy: new Set(['project', 'action', 'engineRoot', 'cacheRoot', 'reopenEditor', 'enableProject', ...opsArgs]),
    });
    const action = args.action ?? 'check';
    let error;
    if (!['check', 'prepare', 'deploy', 'verify'].includes(action)) error = 'action must be check, prepare, deploy, or verify';
    else {
      validateOpsArgs(args);
      for (const key of Object.keys(args)) {
        if (!ALLOWED_BRIDGE_KEYS[action].has(key)) throw new TypeError(`Unsupported argument: ${key}`);
      }
    }
    if (!error && (!isStrictAbsolute(args.project, { rejectC1: true }) || path.extname(args.project).toLowerCase() !== '.uproject')) error = 'project must be an absolute .uproject path';
    if (!error) for (const key of ['engineRoot', 'cacheRoot']) {
      if (args[key] !== undefined && !isStrictAbsolute(args[key], { rejectC1: true })) { error = key + ' must be absolute'; break; }
    }
    if (!error) for (const key of ['reopenEditor', 'enableProject']) {
      if (args[key] !== undefined && typeof args[key] !== 'boolean') { error = key + ' must be boolean'; break; }
    }
    if (error) return { action, liveVerified: false, outcome: 'failed', errorCode: CODES.invalidArgs, error, nextAction: 'Resolve the error and run check again; retained build logs/backups are diagnostic evidence.' };
    const ALLOWED_BRIDGE_STEPS = Object.freeze({
      verify: new Set(['verify']),
      prepare: new Set(['prepare']),
      deploy: new Set(['deploy', 'enable_project', 'reopen', 'ops_reload']),
    });
    const verifyRequest = action === 'verify' ? statusRequest(args.project) : undefined;
    if (action === 'prepare' || action === 'deploy') await assertWritable({ opId: `bridge.${action}`, toolName, operation: 'maintain', action });
    const approve = (reason, step, viewOnly = false, request) => {
      if (step === 'ops_reload' && (!args.reloadOps || request?.project !== args.project || request?.session !== args.session ||
          request?.manifestSha256 !== args.candidateManifestSha256 || viewOnly))
        throw Object.assign(new Error('Ops reload identity mismatch'), { code: CODES.approvalDenied });
      if (step === 'enable_project' && args.enableProject !== true)
        throw Object.assign(new Error('enableProject=true is required to modify the project descriptor'), { code: CODES.approvalDenied });
      if (step === 'reopen' && args.reopenEditor !== true)
        throw Object.assign(new Error('reopenEditor=true is required to reopen the Editor'), { code: CODES.approvalDenied });
      if (typeof step !== 'string' || !ALLOWED_BRIDGE_STEPS[action]?.has(step)) {
        throw Object.assign(new Error(`Invalid bridge approval step ${JSON.stringify(step)} for action ${action}`), { code: CODES.approvalDenied });
      }
      return authorize({
        opId: `bridge.${step}`,
        toolName,
        operation: 'maintain',
        action: step, request,
        reason,
        denial: 'Bridge maintenance not approved',
        viewOnly,
        signal,
      });
    };
    if (action === 'verify') {
      await approve(`Verify the running UE4.27 bridge for ${args.project}. Write request/receipt communication files only; do not load or save assets.`, 'verify', true);
      const result = await editorRequest(verifyRequest, { signal });
      const report = result.report;
      const compatible = isCompatibleBridge(report);
      return { status: compatible ? 'live_verified' : 'live_version_mismatch', project: args.project, buildId: report.build_id, expectedBuildId: BUILD_ID, session: report.session,
        opsPack: report.ops_pack, opsReadiness: assessOpsPack(report), capabilities: report.capabilities, receiptPath: result.receiptPath, installationCheck: 'not_performed', nextAction: compatible ? 'inspect' : 'check' };
    }
    return manageBridge(args, { signal, approve, editorRequest, approvalBase, writeOpsGrant });
  }

  async function runStatus(args, { signal }) {
    const request = statusRequest(args.project);
    await authorize({
      opId: 'bridge.status',
      toolName: 'ue427_bridge',
      request,
      signal,
      operation: 'status',
      viewOnly: true,
      denial: 'Mailbox access not approved',
      reason: `Read UE4.27 status for ${request.project}. Write local bridge communication files; never automatically prepare or deploy.`,
    });
    return autoMaintenance(request, { signal });
  }

  async function runPreflight(args, { signal }) {
    const input = snapshot(args);
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['project', 'session', 'expectedPluginPath'].includes(key))) throw new TypeError('invalid runtime preflight arguments');
    if (input.expectedPluginPath !== undefined && !isStrictAbsolute(input.expectedPluginPath, { rejectC1: true })) throw new TypeError('expectedPluginPath must be absolute');
    const request = statusRequest(input.project, input.session);
    await authorize({
      opId: 'bridge.preflight',
      toolName: 'ue427_bridge',
      request,
      signal,
      operation: 'status',
      viewOnly: true,
      denial: 'Runtime handshake not approved',
      reason: `Read the running UE4.27 bridge for ${request.project}. Write status communication files only; no disk installation check, asset inspection, build or deployment.`,
    });
    const runtime = await runtimePreflight(request, { editorRequest, pluginPath: input.expectedPluginPath, signal });
    return { ...runtime.receipt, report: { ...runtime.receipt.report, runtimePreflight: {
      compatible: runtime.compatible, expectedBuildId: BUILD_ID, identity: runtime.identity, installationCheck: 'not_performed',
      limitations: ['Compatibility and path agreement do not prove the absence of duplicate plugins, on-disk bytes, freshness beyond this handshake, or authorization for an asset operation. Blueprint structure reads use runtime identity and capability checks; live queries and editor status retain disk checks, while historical source offline reads perform no bridge installation check.'],
    } } };
  }

  async function executeLiveOperation({
    opId, toolName, request, signal, write, viewOnly, effects, denial, reason,
    capabilities = [OPERATION_CAPABILITIES[request.operation]], mismatchMessage, cancelMessage,
  }) {
    const context = { opId, toolName, request, signal, operation: request.operation };
    if (write) await assertWritable({ ...context });
    await authorize({ ...context, denial, reason, ...(viewOnly !== undefined && { viewOnly }), ...(effects && { effects }) });
    const { report: live } = await editorRequest(statusRequest(request.project, request.session), { signal });
    assertOpsDomainActive(live, request);
    if (!isCompatibleBridge(live) || live.session !== request.session ||
        !capabilities.every(capability => live.capabilities.includes(capability))) {
      fail(CODES.runtimeMismatch, mismatchMessage);
    }
    if (signal?.aborted) throw Object.assign(new Error(cancelMessage), { code: CODES.cancelled });
    return editorRequest(request, { signal });
  }

  function build(args, { signal, toolName }) {
    return runBuildTool(args, { ...buildDependencies, editorRequest }, { signal, toolName, assertWritable, authorize });
  }

  function inventory(args, { signal }) {
    return inventoryAssets(args, { readReceipt, listDirectory }, { signal });
  }

  function bridge(args, { signal, toolName }) {
    const input = snapshot(args);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('invalid bridge arguments');
    const action = input.action ?? 'status';
    if (action === 'status') {
      if (Object.keys(input).some(k => !['action', 'project'].includes(k))) throw new TypeError('invalid bridge status arguments');
      return runStatus({ project: input.project }, { signal });
    }
    if (action === 'preflight') {
      if (Object.keys(input).some(k => !['action', 'project', 'session', 'expectedPluginPath'].includes(k))) throw new TypeError('invalid bridge preflight arguments');
      const { action: _a, ...rest } = input;
      return runPreflight(rest, { signal });
    }
    if (['check', 'verify', 'prepare', 'deploy'].includes(action)) {
      return maintain({ ...input, action }, { signal, toolName });
    }
    throw new TypeError('invalid bridge action');
  }

  function read(args, { opId, signal }) {
    if (opId === 'read.offline' && !isOfflineRead(args)) {
      throw new TypeError('read.offline only accepts offline discovery, receipt expansion, validate_edit, or validate_query');
    }
    let plan;
    try { plan = planRead(args); }
    catch (error) {
      if (error.name !== 'QueryError' || !error.diagnostic) throw error;
      return { content: 'cpp.query', status: 'failed', diagnostic: { ...error.diagnostic, message: String(error.diagnostic.message).slice(0, 2048) }, recovery: { automaticRetry: false, nextAction: 'Correct the constrained query at the reported source offset, then explicitly submit it again.' } };
    }
    if (opId === 'read.offline' && !plan.offline) {
      throw new TypeError('read.offline only accepts offline discovery, receipt expansion, validate_edit, or validate_query');
    }
    if (isStructureContent(plan.args.content)) {
      throw new TypeError('Read plan conflicts with the requested domain operation');
    }
    return executeRead(plan, { readReceipt, prepareQuery: resolveQuery, async acquire(request) {
      const id = plan.native ? 'load.blueprint_structure' : 'native.query';
      if (opId !== id) throw new TypeError('Read plan conflicts with the requested domain operation');
      const toolName = OPERATIONS[id].mcpTool;
      await authorize({ opId: id, toolName, request, signal, operation: request.operation, viewOnly: !plan.native, denial: 'Mailbox access not approved',
        reason: plan.native ? `Read authored Blueprint structure for ${request.project} (${request.asset}). The target and dependencies may load and run PostLoad or plugin callbacks, even if it is already resident. No save, bridge preparation, deployment or automatic retry.` : `Read resident UE4.27 facts for ${request.project} (${request.asset}). Run an approved native query DLL. New session code requires separate host consent to stage and load it. Never load, compile, save, prepare or deploy project assets.`,
      });
      if (plan.native) {
        const runtime = await runtimePreflight(request, { editorRequest, signal });
        const live = runtime.receipt.report;
        assertOpsDomainActive(live, request);
        const identity = assessRuntimeIdentity(live, { pluginPath: live.runtime_identity?.plugin_root });
        if (!runtime.compatible || identity.state !== 'matched') throw Object.assign(new Error('Running bridge identity or Blueprint structure capability could not be verified; update the bridge through ue427_bridge before retrying; read not published'), { code: 'runtime_identity_unverified' });
        signal?.throwIfAborted();
        return editorRequest(withSession(request, request.session ?? live.session), { signal });
      }
      return autoMaintenance(request, { signal });
    } }, { signal });
  }

  const domain = { read, inventory, build, bridge, executeLiveOperation };

  async function run(opId, args, { signal } = {}) {
    if (typeof opId !== 'string' || !Object.hasOwn(CORE_HANDLERS, opId) || OPERATIONS[opId]?.layer !== 'core') {
      throw new TypeError(`Unsupported domain operation: ${String(opId)}`);
    }
    let depth = 32;
    if (Object.hasOwn(EDIT_ACTION_BY_OP_ID, opId)) {
      depth = preflightEditInput(args, { expectedAction: EDIT_ACTION_BY_OP_ID[opId] }).spec.depth;
    } else if (opId === 'read.offline') {
      const editSpec = preflightValidateEditEnvelope(args);
      if (editSpec) depth = editSpec.depth + 1;
    }
    const input = snapshot(args, 0, 'operation arguments', depth);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected operation arguments object');
    if (OPERATIONS[opId].requiresSession && (typeof input.session !== 'string' || !input.session.trim())) {
      throw new TypeError(`${opId} requires a non-empty session`);
    }
    return CORE_HANDLERS[opId](domain, input, { opId, signal });
  }

  return { run };
}
