import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createUE427Service, OPERATIONS } from '../../src/core/index.js';
import { toolDefinitions as mcpToolDefinitions } from '../../mcp/ue427/run.mjs';
import { planRead } from '../../src/reading/reader.mjs';
import { BUILD_ID as WIRE_BUILD_ID } from '../../src/contract/wire.mjs';
import { OPS_ABI, OPS_DOMAINS } from '../../src/ops/ops-contract.mjs';
import { CODES } from '../../src/errors.mjs';
import { createRequest } from '../../src/request.mjs';
import { parseReceipt } from '../../src/protocol.mjs';
import { prepareQuery, validatedQueryEnvelope } from './query-envelope.mjs';
import * as corpus from './receipts.mjs';

function createTestPolicy(ctx, exec) {
  const agent = exec?.agent;
  const callId = exec?.callId;
  const preset = agent?.session ? ctx.permissionPresets?.current(agent.session) : undefined;
  return {
    assertWritable() {
      if (preset === 'read-only') {
        throw Object.assign(new Error('UE4.27 bridge writes are unavailable in the read-only preset.'), { code: CODES.approvalDenied });
      }
      return true;
    },
    async authorize({ opId, toolName, reason, denial, effects, viewOnly = false, signal }) {
      if (signal?.aborted) throw Object.assign(new Error('UE4.27 bridge operation cancelled'), { code: CODES.cancelled });
      if (preset === 'read-only' && !viewOnly) {
        throw Object.assign(new Error('Asset loading and bridge maintenance are unavailable in the read-only preset.'), { code: CODES.approvalDenied });
      }
      if (preset !== 'danger-full-access' && preset !== 'auto') {
        const decision = await ctx.approval.request({ agent, opId, toolName, callId, signal, reason, effects, viewOnly });
        if (decision !== 'allowed-once') {
          throw Object.assign(new Error(`${denial}: ${decision}`), { code: CODES.approvalDenied });
        }
      }
      if (signal?.aborted) throw Object.assign(new Error('UE4.27 bridge operation cancelled'), { code: CODES.cancelled });
      return true;
    },
  };
}

export function domainReport(request, session = request.session ?? 's') {
  if (request.operation === 'query') return validatedQueryEnvelope(request, domainReport({ ...request, ...request.parameters }, session));
  const fixture = request.operation === 'inspect_niagara' ? corpus.niagaraSystem : corpus[({ full: 'full', defaults: 'defaults', data: 'dataAsset', material: 'material', world: 'world' })[request.view ?? 'full']];
  const report = { ...structuredClone(fixture ?? corpus.full), project: request.project, asset: request.asset, session, request_id: 'test', build_id: BUILD_ID, load_if_needed: false, loaded_by_request: false };
  for (const [input, output] of [['propertyNames', 'requested_property_names'], ['rowNames', 'requested_row_names'], ['sections', 'requested_sections'], ['objectPaths', 'requested_object_paths'], ['fieldSets', 'requested_field_sets']]) {
    if (request[input] !== undefined) report[output] = structuredClone(request[input]);
    else delete report[output];
  }
  return report;
}

/** Shared fixtures: one place for the project path, capability set and request factory. */
export const project = resolve('Fixture.uproject');
export const BUILD_ID = WIRE_BUILD_ID;
export const CAPABILITIES = Object.freeze([
  'cpp_query_v1', 'inspect', 'read_editor_memory', 'member_name_filter', 'animations',
  'inherited_contracts', 'graph_node_identity_v1', 'load_if_needed_v1',
]);

export function makeRequest(overrides = {}) {
  const { operation = 'inspect', ...rest } = overrides;
  const base = { project, operation, loadIfNeeded: true, ...(operation === 'status' ? {} : { asset: '/Game/Test' }) };
  return createRequest({ ...base, ...rest });
}

export function makeReceipt(overrides = {}) {
  return { schema: 'ue427-editor-receipt-v1', request_id: 'test', project, session: 's', status: 'ok', ...overrides };
}

export function parseWith(value, request, requestId = 'test') {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return parseReceipt(text, { request, requestId });
}

const opsSha = value => createHash('sha256').update(value).digest('hex');

export function ready(overrides = {}) {
  const modules = Object.fromEntries(Object.entries(OPS_DOMAINS).map(([domain, spec]) => [
    domain,
    { dllSha256: opsSha(domain), generation: 1, operations: [...spec.operations], capabilities: [...spec.capabilities] },
  ]));
  const ops_pack = {
    epoch: 'a'.repeat(32), abiVersion: OPS_ABI, bridgeBuildId: BUILD_ID,
    activeManifestSha256: opsSha('fixture-manifest'), modules, diagnostics: {},
  };
  return { status: 'ready', build_id: BUILD_ID, session: 's', capabilities: CAPABILITIES, ops_pack, ...overrides };
}

/**
 * Mount the core UE4.27 tools against a lightweight in-memory policy harness.
 * `outcome` may be a function returning the approval outcome, so a test can act
 * between request publication and the approval decision.
 */
export function mount(outcome = 'allowed-once', dependencies, preset) {
  const definitions = [];
  const requests = [];
  const disposers = [];
  const ctx = {
    effect(fn) { disposers.push(fn()); },
    tools: { register(definition) { definitions.push(definition); return () => { const index = definitions.indexOf(definition); if (index >= 0) definitions.splice(index, 1); }; } },
    approval: { async request(request) { requests.push(request); return typeof outcome === 'function' ? outcome(request) : outcome; } },
  };
  if (preset !== undefined) ctx.permissionPresets = { current: (session) => session.preset ?? preset };
  const run = async (opId, args, exec) => {
    const spec = OPERATIONS[opId];
    if (!spec || spec.layer !== 'core') throw new TypeError(`Unsupported domain operation: ${String(opId)}`);
    const service = createUE427Service({
      editorRequest: dependencies?.editorRequest,
      manageBridge: dependencies?.manageBridge,
      prepareQuery: dependencies?.prepareQuery,
      queryManifestPath: dependencies?.queryManifestPath,
      readReceipt: dependencies?.readReceipt,
      listDirectory: dependencies?.listDirectory,
      policy: createTestPolicy(ctx, exec),
    });
    if (opId === 'native.query' && !exec?.agent) {
      try { planRead(args); }
      catch (error) {
        if (error?.name === 'QueryError') return service.run(opId, args, { signal: exec?.signal });
        throw error;
      }
    }
    if (spec.effect !== 'offline' && spec.effect !== 'disk' && !exec?.agent) {
      throw new Error(spec.mcpTool === 'ue427_bridge' || spec.mcpTool === 'ue427_bridge_maintain'
        ? 'An initiating agent is required for bridge maintenance approval.'
        : 'An initiating agent is required for mailbox approval.');
    }
    return service.run(opId, args, { signal: exec?.signal });
  };
  for (const definition of mcpToolDefinitions) {
    ctx.effect(() => ctx.tools.register({
      ...definition,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    }));
  }
  return { definitions, requests, disposers, run };
}

export function tool(mounted, name) {
  const definition = mounted.definitions.find((candidate) => candidate.name === name);
  if (definition) return definition;
  throw new Error(`tool ${name} not registered`);
}

export function mountFixture(outcome = 'allowed-once', dependencies, preset) {
  return mount(outcome, { prepareQuery, ...dependencies }, preset);
}
