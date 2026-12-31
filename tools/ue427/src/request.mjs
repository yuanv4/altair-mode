import { OPERATIONS as DOMAIN_OPERATIONS } from './contract/operations.mjs';
import { isSha, isUuid } from './ops/ops-contract.mjs';
import { isStrictAbsolute } from './fs-safety.mjs';
import { queryRequestData } from './reading/query-contract.mjs';
import { rejectLive } from './live-policy.mjs';
import { propertyReadSelection, domainFieldSets } from './property-read-contract.mjs';
import { preflightBatchDescriptor } from './contract/batch-primitives.mjs';
import { parseDataBatch } from './data/data-batch.mjs';
import { parseMaterialBatch, materialName } from './material/material-batch.mjs';
import { parseActorBatch } from './actor/actor-batch.mjs';
import { parseSavePackages } from './asset-save.mjs';
import { parseRuntimeInspectParams } from './runtime-inspect.mjs';
import { parsePlayControlParams } from './play-control.mjs';
import { parsePythonExecParams } from './python-exec.mjs';
import { snapshot } from './snapshot.mjs';
import { parseEditBatch, preflightBatchInput, parseGraphSelector } from './blueprint/blueprint-batch.mjs';
import {
  ACTION_SLOT, MAX_NAMES, MAX_NAME_LENGTH, NIAGARA_SECTIONS, OPERATIONS,
} from './contract/wire.mjs';

const REQUEST_BRAND = Symbol('ue427.request');
const REQUESTS = new WeakSet();
const brandRequest = (request) => {
  Object.defineProperty(request, REQUEST_BRAND, { value: true });
  Object.freeze(request);
  REQUESTS.add(request);
  return request;
};
const VIEW_NAMES = new Set(['full', 'functions', 'defaults', 'data', 'material', 'static_mesh', 'registry', 'world']);
const ASSET_PATH = /^\/(?:[^\s./\\\x00-\x1f]+\/)*[^\s./\\\x00-\x1f]+$/;
const CONTROL_C0 = /[\x00-\x1f]/;
const CONTROL_C0_C1 = /[\x00-\x1f\x7f-\x9f]/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function assertAllowedKeys(value, allowed, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label}: expected an object; allowed keys: ${allowed.join(', ')}`);
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new TypeError(`${label}: unexpected key(s) ${extra.join(', ')}; allowed keys: ${allowed.join(', ')}`);
}

// Reject unexpected keys and accessors before deep snapshotting so unpreflighted
// sibling fields cannot carry deep DAGs or invoke getters.
function preflightEnvelopeKeys(input, allowed, label) {
  if (!isPlainObject(input)) throw new TypeError(`${label}: expected an object; allowed keys: ${allowed.join(', ')}`);
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const extra = [];
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key];
    if (!Object.hasOwn(descriptor, 'value')) throw new TypeError(`${label}: accessors are not allowed`);
    if (typeof key === 'string' && !allowed.includes(key)) extra.push(key);
  }
  if (extra.length > 0) throw new TypeError(`${label}: unexpected key(s) ${extra.join(', ')}; allowed keys: ${allowed.join(', ')}`);
}

function assertProjectAndSession(value, label, { requireSession = true } = {}) {
  if (!isStrictAbsolute(value.project, { rejectC1: true }) || !value.project.toLowerCase().endsWith('.uproject')) {
    throw new TypeError(`${label}: project must be an absolute .uproject path`);
  }
  const hasSession = value.session !== undefined;
  if ((requireSession || hasSession) && (typeof value.session !== 'string' || !value.session || value.session.trim() !== value.session || CONTROL_C0.test(value.session))) {
    throw new TypeError(`${label}: session must be a non-empty string (obtain from ue427_bridge action="status")`);
  }
}

function assertGameAsset(value, label, { allowTemp = false } = {}) {
  const validPrefix = typeof value.asset === 'string' && (value.asset.startsWith('/Game/') || (allowTemp && value.asset.startsWith('/Temp/')));
  if (!validPrefix || value.asset.length > 512 || !ASSET_PATH.test(value.asset)) {
    throw new TypeError(`${label}: asset must be a ${allowTemp ? '/Game/... or /Temp/...' : '/Game/...'} long package path without .ObjectName or :SubObject`);
  }
}

// Bounds known selectors before cloning; this is not a total resource limit or Proxy defense.
function preflightSelectors(input, keys) {
  if (!input || typeof input !== 'object') return;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !Array.isArray(descriptor.value)) continue;
    const length = Object.getOwnPropertyDescriptor(descriptor.value, 'length');
    if (length && Object.hasOwn(length, 'value') && length.value > (key === 'sections' ? NIAGARA_SECTIONS.length : MAX_NAMES)) throw new TypeError(`invalid ${key}`);
  }
}

function nameListError(names, control) {
  if (!Array.isArray(names) || names.length < 1 || names.length > MAX_NAMES) return true;
  if (Array.from(names).some((name) => typeof name !== 'string' || !name || name.length > MAX_NAME_LENGTH ||
      name.trim() !== name || control.test(name))) return true;
  return new Set(names.map((name) => name.toLowerCase())).size !== names.length;
}

/**
 * Create the immutable request value object shared by validation, transport,
 * receipt checking and the reading policy.
 */
export function createRequest(input) {
  if (input && Object.hasOwn(input, 'operations')) throw new TypeError('unsupported top-level operations field');
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'ops_reload') {
    const value = snapshot(input, 0, 'Ops reload');
    assertAllowedKeys(value, ['operation', 'project', 'session', 'transactionId', 'manifestSha256', 'expectedRuntimeManifestSha256'], 'Ops reload');
    assertProjectAndSession(value, 'Ops reload');
    if (!isUuid(value.transactionId) || !isSha(value.manifestSha256) ||
        !(value.expectedRuntimeManifestSha256 === '' || isSha(value.expectedRuntimeManifestSha256))) throw new TypeError('Invalid Ops reload identity');
    return brandRequest({ ...value });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'native_action') {
    const value = snapshot(input, 0, 'native action');
    assertAllowedKeys(value, ['operation', 'project', 'session', 'slot', 'manifest', 'input', 'sha256'], 'native action');
    assertProjectAndSession(value, 'native action');
    if (typeof value.slot !== 'string' || !ACTION_SLOT.test(value.slot) ||
        ![value.manifest, value.sha256].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) ||
        typeof value.input !== 'string' || Buffer.byteLength(value.input) > 8192 || JSON.parse(value.input)?.slot !== value.slot) {
      throw new TypeError('Invalid native action identity or input (8 KiB maximum)');
    }
    return brandRequest({ ...value });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'query') return brandRequest(queryRequestData(input));
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'discover_blueprint_graph') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset', 'graph', 'owner', 'query', 'limit'], 'invalid Blueprint graph discovery');
    assertProjectAndSession(value, 'invalid Blueprint graph discovery');
    assertGameAsset(value, 'invalid Blueprint graph discovery');
    if (value.owner !== undefined && (typeof value.owner !== 'string' || !value.owner.startsWith('/') || value.owner.length > 1024 || value.owner.trim() !== value.owner || CONTROL_C0.test(value.owner))) {
      throw new TypeError('invalid Blueprint graph discovery: owner must be a reflected class path starting with "/"');
    }
    if (value.query !== undefined && (typeof value.query !== 'string' || value.query.length > 100 || CONTROL_C0.test(value.query))) {
      throw new TypeError('invalid Blueprint graph discovery: query must be a string up to 100 chars');
    }
    if (value.limit !== undefined && (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 100)) {
      throw new TypeError('invalid Blueprint graph discovery: limit must be an integer 1..100');
    }
    return brandRequest({ operation: 'discover_blueprint_graph', project: value.project, session: value.session, asset: value.asset, graph: parseGraphSelector(value.graph), ...(value.owner === undefined ? {} : { owner: value.owner }), query: value.query ?? '', limit: value.limit ?? 50 });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'read_blueprint_structure') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset'], 'invalid Blueprint structure target');
    assertProjectAndSession(value, 'invalid Blueprint structure target', { requireSession: false });
    assertGameAsset(value, 'invalid Blueprint structure target');
    return brandRequest({ operation: 'read_blueprint_structure', project: value.project, session: value.session, asset: value.asset });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'exec_python') {
    const value = snapshot(input, 0, 'python exec request', 16);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'python'], 'invalid python exec target');
    assertProjectAndSession(value, 'invalid python exec target');
    return brandRequest({ operation: 'exec_python', project: value.project, session: value.session, python: parsePythonExecParams(value.python) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'play_control') {
    const value = snapshot(input, 0, 'play control request', 16);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'play'], 'invalid play control target');
    assertProjectAndSession(value, 'invalid play control target');
    return brandRequest({ operation: 'play_control', project: value.project, session: value.session, play: parsePlayControlParams(value.play) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'inspect_runtime') {
    const value = snapshot(input, 0, 'runtime inspect request', 16);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'runtime'], 'invalid runtime inspect target');
    assertProjectAndSession(value, 'invalid runtime inspect target');
    return brandRequest({ operation: 'inspect_runtime', project: value.project, session: value.session, runtime: parseRuntimeInspectParams(value.runtime) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'live_coding') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'liveCoding'], 'invalid live_coding request');
    assertProjectAndSession(value, 'invalid live_coding request');
    assertAllowedKeys(value.liveCoding, ['action'], 'invalid live_coding parameters');
    if (!['status', 'compile'].includes(value.liveCoding.action)) throw new TypeError('invalid live_coding action');
    return brandRequest({ ...value });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'save_packages') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'packages'], 'invalid save_packages request');
    assertProjectAndSession(value, 'invalid save_packages request');
    return brandRequest({ operation: 'save_packages', project: value.project, session: value.session, packages: parseSavePackages(value.packages) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'actor_batch') {
    preflightEnvelopeKeys(input, ['operation', 'project', 'session', 'asset', 'batch'], 'invalid actor batch target');
    const rawBatch = Object.getOwnPropertyDescriptor(input, 'batch')?.value;
    if (rawBatch !== undefined) preflightBatchDescriptor(rawBatch, { label: 'actor batch' });
    const value = snapshot(input, 0, 'actor request', 32);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset', 'batch'], 'invalid actor batch target');
    assertProjectAndSession(value, 'invalid actor batch target');
    assertGameAsset(value, 'invalid actor batch target', { allowTemp: true });
    return brandRequest({ operation: 'actor_batch', project: value.project, session: value.session, asset: value.asset, batch: parseActorBatch(value.batch) });
  }
  if (input && ['read_material_structure','material_batch'].includes(Object.getOwnPropertyDescriptor(input, 'operation')?.value)) {
    const operation=Object.getOwnPropertyDescriptor(input,'operation').value;
    const read=operation==='read_material_structure';
    const keys=read ? ['operation','project','session','asset','name','kind','association','index'] : ['operation','project','session','asset','batch'];
    preflightEnvelopeKeys(input, keys, 'invalid material target');
    const rawBatch=Object.getOwnPropertyDescriptor(input,'batch')?.value; if (rawBatch !== undefined) preflightBatchDescriptor(rawBatch, { label: 'material batch' });
    const value=snapshot(input,0,'material request',read ? 6 : 32);
    assertAllowedKeys(value, keys, 'invalid material target');
    assertProjectAndSession(value, 'invalid material target');
    assertGameAsset(value, 'invalid material target');
    if (read) {
      if (!materialName(value.name)) throw new TypeError('invalid material target: name must be a non-empty parameter name (max 128 chars)');
      if (!['scalar','vector','static_switch','texture'].includes(value.kind)) throw new TypeError(`invalid material target: kind must be one of scalar, vector, static_switch, texture (got ${JSON.stringify(value.kind)})`);
      if (!(value.association==='global' && value.index===-1 || value.kind!=='static_switch' && value.association==='layer' && Number.isInteger(value.index) && value.index>=0 && value.index<4)) {
        throw new TypeError('invalid material target: use association="global" with index=-1, or association="layer" with index 0..3 (non-static_switch)');
      }
    }
    return brandRequest(read ? {operation,project:value.project,session:value.session,asset:value.asset,name:value.name,kind:value.kind,association:value.association,index:value.index} : {operation,project:value.project,session:value.session,asset:value.asset,batch:parseMaterialBatch(value.batch)});
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'read_data_structure') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset', 'row'], 'invalid data structure target');
    assertProjectAndSession(value, 'invalid data structure target');
    assertGameAsset(value, 'invalid data structure target');
    if (value.row !== undefined && (typeof value.row !== 'string' || !value.row || value.row.length > 256 || value.row.trim() !== value.row || CONTROL_C0_C1.test(value.row))) {
      throw new TypeError('invalid data structure target: row must be a trimmed non-empty string (max 256 chars)');
    }
    return brandRequest({ operation: 'read_data_structure', project: value.project, session: value.session, asset: value.asset, ...(value.row === undefined ? {} : { row: value.row }) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'data_batch') {
    preflightEnvelopeKeys(input, ['operation', 'project', 'session', 'asset', 'batch'], 'invalid data batch target');
    const rawBatch = Object.getOwnPropertyDescriptor(input, 'batch')?.value;
    if (rawBatch !== undefined) preflightBatchDescriptor(rawBatch);
    const value = snapshot(input, 0, 'request', 32);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset', 'batch'], 'invalid data batch target');
    assertProjectAndSession(value, 'invalid data batch target');
    assertGameAsset(value, 'invalid data batch target');
    return brandRequest({ operation: 'data_batch', project: value.project, session: value.session, asset: value.asset, batch: parseDataBatch(value.batch) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'blueprint_batch') {
    preflightEnvelopeKeys(input, ['operation', 'project', 'session', 'asset', 'batch'], 'invalid Blueprint batch target');
    const rawBatch = Object.getOwnPropertyDescriptor(input, 'batch')?.value;
    if (rawBatch !== undefined) preflightBatchInput(rawBatch);
    const value = snapshot(input, 0, 'request', 16);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset', 'batch'], 'invalid Blueprint batch target');
    assertProjectAndSession(value, 'invalid Blueprint batch target');
    assertGameAsset(value, 'invalid Blueprint batch target');
    return brandRequest({ operation: 'blueprint_batch', project: value.project, session: value.session, asset: value.asset, batch: parseEditBatch(value.batch) });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'create_blueprint') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'asset', 'parentClass', 'kind'], 'invalid blueprint creation');
    assertProjectAndSession(value, 'invalid blueprint creation');
    assertGameAsset(value, 'invalid blueprint creation');
    if (typeof value.parentClass !== 'string' || value.parentClass.length > 1024 || !value.parentClass.startsWith('/') || value.parentClass.trim() !== value.parentClass || CONTROL_C0_C1.test(value.parentClass)) {
      throw new TypeError('invalid blueprint creation: parentClass must be a reflected class path starting with "/"');
    }
    const { kind = 'blueprint' } = value;
    if (!['blueprint', 'widget_blueprint'].includes(kind) || (kind === 'widget_blueprint' && value.parentClass !== '/Script/UMG.UserWidget') || (kind === 'blueprint' && value.parentClass === '/Script/UMG.UserWidget')) throw new TypeError('unsupported Blueprint kind or parent');
    return brandRequest({ operation: 'create_blueprint', project: value.project, session: value.session, asset: value.asset, parentClass: value.parentClass, kind });
  }
  if (input && Object.getOwnPropertyDescriptor(input, 'operation')?.value === 'search_assets') {
    const value = snapshot(input);
    assertAllowedKeys(value, ['operation', 'project', 'session', 'packagePath', 'recursive', 'limit'], 'invalid asset search');
    assertProjectAndSession(value, 'invalid asset search');
    if (typeof value.packagePath !== 'string' || value.packagePath.length > 512 || !/^\/(?:[^\s./\\*?\x00-\x1f\x7f-\x9f]+\/)*[^\s./\\*?\x00-\x1f\x7f-\x9f]+$/.test(value.packagePath) || /[:"<>|,;'\[\]{}()&!~@#%^=+]/.test(value.packagePath)) {
      throw new TypeError(`invalid asset search: packagePath must be a valid long package path like /Game/Folder (got ${JSON.stringify(value.packagePath)})`);
    }
    if (value.recursive !== undefined && typeof value.recursive !== 'boolean') throw new TypeError('invalid asset search: recursive must be a boolean');
    if (value.limit !== undefined && (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 100)) throw new TypeError('invalid asset search: limit must be an integer 1..100');
    return brandRequest({ operation: 'search_assets', project: value.project, session: value.session, packagePath: value.packagePath, recursive: value.recursive ?? false, limit: value.limit ?? 50 });
  }
  const operationDescriptor = input && typeof input === 'object' ? Object.getOwnPropertyDescriptor(input, 'operation') : undefined;
  const requestedOperation = operationDescriptor && Object.hasOwn(operationDescriptor, 'value') ? operationDescriptor.value : undefined;
  rejectLive('requestOperation', { operation: requestedOperation });
  const discovery = ['discover_registry', 'cached_registry_subpaths'].includes(requestedOperation);
  const keys = requestedOperation === 'read'
    ? ['operation', 'project', 'asset', 'session', 'view', 'loadIfNeeded', 'propertyNames', 'target', 'discover', 'readBudget']
    : discovery
      ? ['operation', 'project', 'packagePath', 'recursive', 'session', 'loadIfNeeded', ...(requestedOperation === 'discover_registry' ? ['assetClass', 'tagNames'] : [])]
      : ['operation', 'project', 'asset', 'session', 'view', 'loadIfNeeded', 'memberNames', 'propertyNames', 'rowNames', 'sections', 'objectPaths', 'fieldSets'];
  preflightSelectors(input, discovery ? (requestedOperation === 'discover_registry' ? ['tagNames'] : []) : ['memberNames', 'propertyNames', 'rowNames', 'sections']);
  if (isPlainObject(input) && [Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    if (discovery && Object.keys(input).some(key => !keys.includes(key))) throw new TypeError('discovery does not accept asset, view, filters or loading');
    if (requestedOperation === 'read' && Object.keys(input).some(key => !keys.includes(key))) throw new TypeError('unsupported property read argument');
    const selected = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (descriptor) Object.defineProperty(selected, key, descriptor);
    }
    input = selected;
  }
  input = snapshot(input);
  if (!isPlainObject(input)) throw new TypeError('request must be an object');
  const operation = input.operation;
  if (!OPERATIONS.includes(operation)) throw new TypeError('unsupported bridge operation');
  if (operation === 'read') {
    const { project, asset, session } = input;
    if (!isStrictAbsolute(project, { rejectC1: true }) || !project.toLowerCase().endsWith('.uproject')) throw new TypeError('project must be an absolute .uproject path');
    if (typeof asset !== 'string' || !ASSET_PATH.test(asset)) throw new TypeError('asset must be a long package path');
    if (session !== undefined && (typeof session !== 'string' || !session || session.trim() !== session || CONTROL_C0.test(session))) throw new TypeError('invalid session');
    return brandRequest({ project, operation, asset, session, ...propertyReadSelection(input) });
  }
  if (['discover_registry', 'cached_registry_subpaths'].includes(operation)) {
    const allowed = ['operation', 'project', 'packagePath', 'recursive', 'session', 'loadIfNeeded', ...(operation === 'discover_registry' ? ['assetClass', 'tagNames'] : [])];
    if (Object.keys(input).some(key => !allowed.includes(key)) || (input.loadIfNeeded !== undefined && input.loadIfNeeded !== false)) throw new TypeError('discovery does not accept asset, view, filters or loading');
    if (!isStrictAbsolute(input.project, { rejectC1: true }) || !input.project.toLowerCase().endsWith('.uproject')) throw new TypeError('project must be an absolute .uproject path');
    if (typeof input.packagePath !== 'string' || !/^\/(?:[^\s./\\*?\x00-\x1f\x7f-\x9f]+\/)*[^\s./\\*?\x00-\x1f\x7f-\x9f]+$/.test(input.packagePath) || /[:"<>|,;'\[\]{}()&!~@#%^=+]/.test(input.packagePath)) throw new TypeError('packagePath must be a canonical package directory');
    if (input.recursive !== undefined && typeof input.recursive !== 'boolean') throw new TypeError('recursive must be a boolean');
    if (input.session !== undefined && (typeof input.session !== 'string' || !input.session || input.session.trim() !== input.session || CONTROL_C0.test(input.session))) throw new TypeError('invalid session');
    if (input.assetClass !== undefined && (typeof input.assetClass !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(input.assetClass))) throw new TypeError('assetClass must be an exact short class name');
    if (input.tagNames !== undefined && (nameListError(input.tagNames, CONTROL_C0_C1) || input.tagNames.some(name => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || name.toLowerCase() === 'none'))) throw new TypeError('invalid tagNames');
    const request = { operation, ...(operation === 'discover_registry' ? { tagNames: input.tagNames === undefined ? undefined : Object.freeze([...input.tagNames]), assetClass: input.assetClass } : {}), project: input.project, packagePath: input.packagePath, recursive: input.recursive ?? false, session: input.session, loadIfNeeded: false };
    return brandRequest(request);
  }
  const view = input.view === undefined ? 'full' : input.view;
  rejectLive('requestView', { operation, view });
  if (typeof view !== 'string' || !VIEW_NAMES.has(view)) throw new TypeError('view must be full, functions, defaults, data, material, static_mesh, registry, or world');
  // status never loads, so the field is absent instead of a misleading true.
  if (['registry', 'world'].includes(view) && input.loadIfNeeded !== undefined && input.loadIfNeeded !== false) throw new TypeError(`${view} view never loads assets`);
  const loadIfNeeded = operation === 'status' ? undefined : ['registry', 'world'].includes(view) ? false : (input.loadIfNeeded === undefined ? false : input.loadIfNeeded);
  if (operation !== 'status' && typeof loadIfNeeded !== 'boolean') throw new TypeError('loadIfNeeded must be a boolean');

  const { project, asset, session, memberNames, propertyNames, rowNames, sections, objectPaths } = input;
  if (!isStrictAbsolute(project, { rejectC1: true }) || !project.toLowerCase().endsWith('.uproject')) {
    throw new TypeError('project must be an absolute .uproject path');
  }
  if ((asset !== undefined || operation !== 'status') && (typeof asset !== 'string' || !ASSET_PATH.test(asset))) {
    throw new TypeError('asset must be a long package path, e.g. /Game/Folder/BP_Example; object paths are not accepted');
  }
  if (session !== undefined && (typeof session !== 'string' || !session || session.trim() !== session || CONTROL_C0.test(session))) {
    throw new TypeError('session must be a non-empty string');
  }
  if (memberNames !== undefined && nameListError(memberNames, CONTROL_C0_C1)) {
    throw new TypeError('memberNames must contain 1-128 unique non-empty names of at most 128 characters');
  }
  if (propertyNames !== undefined && (operation !== 'inspect' || !['defaults', 'data'].includes(view) || nameListError(propertyNames, CONTROL_C0_C1))) {
    throw new TypeError('propertyNames requires defaults or data view and 1-128 unique names of at most 128 characters');
  }
  if (rowNames !== undefined && (operation !== 'inspect' || view !== 'data' || nameListError(rowNames, CONTROL_C0_C1))) {
    throw new TypeError('rowNames requires data view and 1-128 unique names of at most 128 characters');
  }
  if (['defaults', 'data', 'material', 'static_mesh', 'registry', 'world'].includes(view) && memberNames !== undefined) {
    throw new TypeError(`${view} does not accept memberNames`);
  }
  if (operation !== 'inspect_niagara' && (sections !== undefined || objectPaths !== undefined)) {
    throw new TypeError(`${operation} does not accept Niagara sections or objectPaths`);
  }
  if (sections !== undefined && (!Array.isArray(sections) || sections.length < 1 ||
      Array.from(sections).some((section) => !NIAGARA_SECTIONS.includes(section)) ||
      new Set(sections).size !== sections.length)) {
    throw new TypeError('sections must contain unique Niagara sections: system, emitters, renderers, scripts, graphs');
  }
  if (objectPaths !== undefined && (!Array.isArray(objectPaths) || objectPaths.length < 1 ||
      Array.from(objectPaths).some((path) => typeof path !== 'string' || path.trim() !== path ||
        !path.startsWith('/') || !path.includes('.') || /[\\\x00-\x1f\x7f-\x9f]/.test(path)) ||
      new Set(objectPaths.map((path) => path.toLowerCase())).size !== objectPaths.length)) {
    throw new TypeError('objectPaths must contain unique case-insensitive exact object paths starting with / and containing ., without surrounding whitespace, backslashes, or control characters');
  }
  if (operation === 'inspect_niagara' && (view !== 'full' || memberNames !== undefined)) {
    throw new TypeError('Niagara inspection accepts full view only and no memberNames');
  }
  if (operation === 'status' && (asset !== undefined || memberNames !== undefined || view !== 'full')) {
    throw new TypeError('status does not accept asset, memberNames, or a scoped view');
  }

  const request = {
    project,
    operation,
    view,
    asset,
    session,
    loadIfNeeded,
    memberNames: memberNames === undefined ? undefined : Object.freeze([...memberNames]),
    propertyNames: propertyNames === undefined ? undefined : Object.freeze([...propertyNames]),
    rowNames: rowNames === undefined ? undefined : Object.freeze([...rowNames]),
    sections: sections === undefined ? undefined : Object.freeze([...sections]),
    objectPaths: objectPaths === undefined ? undefined : Object.freeze([...objectPaths]),
    ...(input.fieldSets === undefined ? {} : { fieldSets: domainFieldSets(input.fieldSets, operation === 'inspect_niagara' ? 'niagara' : operation === 'inspect' && view === 'material' ? 'material' : undefined) }),
  };
  return brandRequest(request);
}

export function isRequest(value) {
  return REQUESTS.has(value);
}

/** A status handshake for the same project, optionally bound to an expected session. */
export function statusRequest(project, session) {
  return createRequest({ project, operation: 'status', session });
}

/** Bind a request to the session reported by a fresh handshake. */
export function withSession(request, session) {
  return createRequest({ ...request, session });
}

const editSpec = (opId, depth, keys) => Object.freeze({ opId, depth, keys: Object.freeze(keys) });
/** Canonical edit action envelopes shared by core run(), MCP callTool(), and offline validate_edit. */
export const EDIT_ACTION_SPECS = Object.freeze({
  create_blueprint: editSpec('edit.create_blueprint', 6, ['action', 'project', 'session', 'asset', 'parentClass', 'kind']),
  batch: editSpec('edit.blueprint_batch', 16, ['action', 'project', 'session', 'asset', 'batch']),
  data_batch: editSpec('edit.data_batch', 32, ['action', 'project', 'session', 'asset', 'batch']),
  material_batch: editSpec('edit.material_batch', 32, ['action', 'project', 'session', 'asset', 'batch']),
  actor_batch: editSpec('edit.actor_batch', 32, ['action', 'project', 'session', 'asset', 'batch']),
  save: editSpec('edit.save_packages', 6, ['action', 'project', 'session', 'packages']),
});

function formatActionValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value.length <= 64 ? JSON.stringify(value) : `string(${value.length})`;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

// Preflight edit envelopes and nested batch descriptors before recursive snapshot().
export function preflightEditInput(args, { expectedAction } = {}) {
  const allowedActions = Object.keys(EDIT_ACTION_SPECS).join(', ');
  if (!isPlainObject(args)) {
    throw new TypeError(`invalid UE4.27 edit action: expected an object; allowed actions: ${allowedActions}`);
  }
  const actionDesc = Object.getOwnPropertyDescriptor(args, 'action');
  if (actionDesc && !Object.hasOwn(actionDesc, 'value')) throw new TypeError('invalid UE4.27 edit action: accessors are not allowed');
  const rawAction = actionDesc?.value;
  let action;
  if (expectedAction !== undefined) {
    if (rawAction !== undefined && rawAction !== expectedAction) {
      throw new TypeError(`${EDIT_ACTION_SPECS[expectedAction].opId} conflicts with action=${formatActionValue(rawAction)}`);
    }
    action = expectedAction;
  } else {
    if (typeof rawAction !== 'string' || !Object.hasOwn(EDIT_ACTION_SPECS, rawAction)) {
      throw new TypeError(`invalid UE4.27 edit action: got ${formatActionValue(rawAction)}; expected one of ${allowedActions}`);
    }
    action = rawAction;
  }
  const spec = EDIT_ACTION_SPECS[action];
  preflightEnvelopeKeys(args, spec.keys, `invalid UE4.27 edit fields for action "${action}"`);
  const rawBatch = Object.getOwnPropertyDescriptor(args, 'batch')?.value;
  if (rawBatch !== undefined) {
    if (['data_batch', 'material_batch', 'actor_batch'].includes(action)) preflightBatchDescriptor(rawBatch, { label: action.replace('_', ' ') });
    else if (action === 'batch') preflightBatchInput(rawBatch);
  }
  return { action, spec };
}

// Preflight offline action=validate_edit envelopes before recursive snapshot().
// Returns the inner edit spec so callers bound the outer snapshot to spec.depth + 1.
export function preflightValidateEditEnvelope(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const actionDesc = Object.getOwnPropertyDescriptor(input, 'action');
  if (actionDesc && !Object.hasOwn(actionDesc, 'value')) throw new TypeError('validate_edit arguments: accessors are not allowed');
  if (actionDesc?.value !== 'validate_edit') return null;
  preflightEnvelopeKeys(input, ['action', 'edit'], 'validate_edit arguments');
  return preflightEditInput(Object.getOwnPropertyDescriptor(input, 'edit')?.value).spec;
}

/** Validate complete offline ue427_edit arguments (including documented action="save") for validate_edit. */
export function validateEditRequest(args) {
  const { spec } = preflightEditInput(args);
  const input = snapshot(args, 0, 'request', spec.depth);
  assertAllowedKeys(input, spec.keys, `invalid UE4.27 edit fields for action "${input.action}"`);
  const { action: _a, ...rest } = input;
  return createRequest({ operation: DOMAIN_OPERATIONS[spec.opId].wireOperation, ...rest });
}
