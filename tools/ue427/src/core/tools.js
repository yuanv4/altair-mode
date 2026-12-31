import { readCatalogParameters, readParameters } from '../reading/registry.mjs';
import { INVENTORY_LIMITS } from '../asset-inventory.mjs';
import { batchParameters } from '../edit-catalog.mjs';
import { runtimeInspectSchema } from '../runtime-inspect.mjs';
import { playControlSchema } from '../play-control.mjs';
import { pythonExecSchema } from '../python-exec.mjs';
import { buildToolSchema } from '../build/build-runner.mjs';

const project = Object.freeze({ type: 'string', description: 'Absolute path to the active local .uproject.' });
const session = Object.freeze({ type: 'string' });

/**
 * Reusable parameter property groups shared by MCP tool definitions.
 * Contains no legacy tool registry list; the sole public tool catalog is the 16 MCP definitions.
 */
export const coreParameterSchemas = Object.freeze({
  search: Object.freeze({
    project,
    session,
    packagePath: { type: 'string' },
    recursive: { type: 'boolean' },
    asset: { type: 'string' },
    graph: { oneOf: [{ type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false }, { type: 'object', properties: { guid: { type: 'string' } }, required: ['guid'], additionalProperties: false }] },
    owner: { type: 'string', description: 'Optional exact reflected class path for action=graph.' },
    query: { type: 'string', maxLength: 100 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    roots: { type: 'array', minItems: 1, maxItems: INVENTORY_LIMITS.maxRoots, items: { type: 'object', properties: { directory: { type: 'string' }, mountPath: { type: 'string' } }, required: ['directory', 'mountPath'], additionalProperties: false } },
    receipts: { type: 'array', maxItems: INVENTORY_LIMITS.maxReceipts, items: { type: 'object', properties: { receiptPath: { type: 'string' }, asset: { type: 'string' }, session: { type: 'string' }, build: { type: 'string' }, requestId: { type: 'string' }, view: { type: 'string', enum: ['full', 'defaults', 'data', 'material', 'world', 'niagara', 'properties'] }, source: readParameters.properties.source }, required: ['receiptPath', 'asset', 'session', 'build', 'requestId', 'view'], additionalProperties: false } },
    maxDepth: { type: 'integer', minimum: 1, maximum: INVENTORY_LIMITS.maxDepth },
    maxEntries: { type: 'integer', minimum: 1, maximum: INVENTORY_LIMITS.maxEntries },
    maxCandidates: { type: 'integer', minimum: 1, maximum: INVENTORY_LIMITS.maxCandidates },
    maxOutputBytes: { type: 'integer', minimum: INVENTORY_LIMITS.minOutputBytes, maximum: INVENTORY_LIMITS.maxOutputBytesCap },
  }),
  read: readCatalogParameters,
  inspect_runtime: Object.freeze({
    project,
    session,
    ...runtimeInspectSchema.properties,
  }),
  edit: Object.freeze({
    project,
    session,
    asset: { type: 'string', description: 'Target asset long package path.' },
    parentClass: { type: 'string' },
    kind: { type: 'string', enum: ['blueprint', 'widget_blueprint'], default: 'blueprint' },
    batch: batchParameters,
    packages: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', minLength: 7, maxLength: 512 }, description: 'Explicit /Game/... long package paths to save (no blind save_all).' },
  }),
  play: Object.freeze({
    project,
    session,
    ...playControlSchema.properties,
  }),
  python: Object.freeze({
    project,
    session,
    ...pythonExecSchema.properties,
  }),
  pythonDescription: 'Optional in-editor Python execution via IPythonScriptPlugin::ExecPythonCommandEx. Requires PythonScriptPlugin to be enabled in the target project; returns python_plugin_unavailable when disabled. Arbitrary code execution boundary with NO security sandbox: scripts may modify assets, write files, or cause external side effects. Wraps execution in one Editor Undo transaction by default (undo_group=true), which does NOT guarantee full rollback. Disabled while PIE is active. Timeout or cancellation does NOT prove the script stopped.',
  bridge: Object.freeze({
    project,
    session: { type: 'string', description: 'Expected Editor session for preflight or Ops reload.' },
    reloadOps: { type: 'boolean', description: 'Activate a reviewed Ops pack in this session without replacing the kernel.' },
    candidateManifestSha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Exact Ops candidate returned by prepare or check.' },
    approvedImports: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'Reviewed full import lists by Ops domain.' },
    recoverTransactionId: { type: 'string', description: 'Commit OpsTrust for a verified activated_not_committed transaction. Never resubmits.' },
    expectedPluginPath: { type: 'string', description: 'Optional absolute plugin root for action=preflight path comparison.' },
    engineRoot: { type: 'string', description: 'Optional absolute UE4.27 engine root override for check/prepare/deploy.' },
    cacheRoot: { type: 'string', description: 'Optional absolute build cache directory for prepare/deploy.' },
    reopenEditor: { type: 'boolean', description: 'Allow deploy to reopen the project Editor after replacing the engine plugin.' },
  }),
  build: buildToolSchema.properties,
});
