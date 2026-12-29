const domain = (operations, capabilities) => Object.freeze({ operations: Object.freeze(operations), capabilities: Object.freeze(capabilities) });
export const OPS_DOMAINS = Object.freeze({
  ActorOps: domain(['actor_batch'], ['actor_batch_v1']),
  DataOps: domain(['data_batch', 'read_data_structure'], ['data_batch_typed_containers_v10', 'data_structure_typed_containers_v8']),
  MaterialOps: domain(['material_batch', 'read_material_structure'], ['material_batch_v5', 'material_structure_v4']),
  BlueprintOps: domain(['create_blueprint', 'blueprint_batch', 'read_blueprint_structure', 'discover_blueprint_graph'],
    ['blueprint_create_v3', 'blueprint_batch_v4', 'blueprint_unlua_bind_v1', 'blueprint_delete_nodes_v1',
      'widget_set_variable_v1', 'widget_animation_playback_range_v1', 'blueprint_structure_v3', 'blueprint_graph_discovery_v2']),
});
export const OPS_EXPORTS = Object.freeze(['UE427OpsDescribe', 'UE427OpsValidate', 'UE427OpsRun']);

export const OPS_ABI = 'ue427-ops-abi-v1';
export const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
export const isEpoch = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export function normalizeImports(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected domain imports');
  return Object.fromEntries(Object.keys(value).sort().map(domain => {
    const imports = value[domain];
    if (!/^(Actor|Data|Material|Blueprint)Ops$/.test(domain) || !Array.isArray(imports) ||
        imports.some(name => typeof name !== 'string' || name.length > 511 || !/^[\w.-]+\.dll$/i.test(name))) throw new TypeError('Invalid Ops import list');
    return [domain, [...new Set(imports.map(name => name.toLowerCase()))].sort()];
  }));
}

export const opsArgs = ['reloadOps', 'session', 'candidateManifestSha256', 'approvedImports', 'recoverTransactionId'];
export function validateOpsArgs(args) {
  if (!opsArgs.some(key => args[key] !== undefined)) return;
  if (args.action !== 'deploy') throw new TypeError('Ops parameters require action=deploy');
  if (args.reloadOps !== undefined && typeof args.reloadOps !== 'boolean') throw new TypeError('reloadOps must be boolean');
  if (args.session !== undefined && (typeof args.session !== 'string' || !args.session.trim() || args.session.trim() !== args.session)) throw new TypeError('Invalid session');
  if (args.candidateManifestSha256 !== undefined && !isSha(args.candidateManifestSha256)) throw new TypeError('Invalid candidateManifestSha256');
  if (args.recoverTransactionId !== undefined) {
    if (!isUuid(args.recoverTransactionId) || args.reloadOps !== undefined || args.enableProject !== undefined ||
        args.reopenEditor !== undefined || args.candidateManifestSha256 !== undefined || args.approvedImports !== undefined)
      throw new TypeError('recoverTransactionId requires a UUID and only commits the recorded deployment');
  } else if (args.reloadOps) {
    if (!args.session || !args.candidateManifestSha256 || args.enableProject || args.reopenEditor)
      throw new TypeError('reloadOps requires session and candidateManifestSha256 and excludes enableProject and reopenEditor');
  } else if (args.session !== undefined) throw new TypeError('session requires reloadOps or recovery');
  if (args.approvedImports !== undefined) {
    if (!args.candidateManifestSha256) throw new TypeError('approvedImports requires candidateManifestSha256');
    normalizeImports(args.approvedImports);
  }
}
