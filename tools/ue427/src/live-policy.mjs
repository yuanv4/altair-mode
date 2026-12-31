import { OPERATIONS } from './contract/operations.mjs';

const ACTIVE_WIRE_OPERATIONS = new Set(Object.values(OPERATIONS).map(spec => spec.wireOperation).filter(Boolean));

// Live admission only: wire contracts and native gates remain independent.
// Callers supply already-safe facts at the original guard location.
function liveRefusal(stage, facts) {
  const operation = Object.hasOwn(facts, 'operation') ? facts.operation : undefined;
  const view = Object.hasOwn(facts, 'view') ? facts.view : undefined;
  const loadIfNeeded = Object.hasOwn(facts, 'loadIfNeeded') ? facts.loadIfNeeded : undefined;
  if (stage === 'propertyTarget' && facts.expectedClass?.toLowerCase() === '/script/engine.staticmesh') {
    return { reason: 'static_mesh', message: 'static_mesh_inspection_disabled_pending_synchronization' };
  }
  if (stage === 'propertyTarget' && facts.expectedClass?.toLowerCase().startsWith('/script/assetregistry.')) {
    return { reason: 'registry', message: 'registry_inspection_disabled_pending_synchronization' };
  }
  if (stage === 'requestOperation' &&
      ['discover_registry', 'cached_registry_subpaths'].includes(operation)) {
    return { reason: 'registry', message: 'registry_inspection_disabled_pending_synchronization' };
  }
  if (stage === 'requestView' && operation === 'inspect' && view === 'registry') {
    return { reason: 'registry', message: 'registry_inspection_disabled_pending_synchronization' };
  }
  if (stage === 'publish' && operation === 'inspect' && view === 'static_mesh') {
    return { reason: 'static_mesh', message: 'static_mesh_inspection_disabled_pending_synchronization' };
  }
  if (stage === 'publish' && loadIfNeeded && (operation === 'read' || operation === 'inspect_niagara' || (operation === 'inspect' && ['full', 'defaults', 'functions', 'data', 'material'].includes(view)))) {
    return { reason: 'loading', message: 'asset_loading_disabled_pending_registry_synchronization; request not published' };
  }
  if (stage === 'publish' && !ACTIVE_WIRE_OPERATIONS.has(operation)) {
    return { reason: 'legacy_read_disabled', message: 'legacy_read_operation_disabled; request not published' };
  }
  return null;
}

export function rejectLive(stage, facts) {
  const refusal = liveRefusal(stage, facts);
  if (refusal) throw new Error(refusal.message);
}
