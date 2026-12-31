import { isCompatibleBridge } from '../bridge-compatibility.js';
import { BUILD_ID, OPERATION_CAPABILITIES } from '../contract/wire.mjs';
import { OPS_ABI, OPS_DOMAINS, isEpoch, isSha } from './ops-contract.mjs';

const DOMAIN_NAMES = Object.freeze(Object.keys(OPS_DOMAINS));
const OPERATION_TO_DOMAIN = Object.freeze(
  Object.fromEntries(DOMAIN_NAMES.flatMap(domain => OPS_DOMAINS[domain].operations.map(op => [op, domain])))
);

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function exactStringSet(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const seen = new Set();
  for (const item of actual) {
    if (typeof item !== 'string' || seen.has(item) || !expected.includes(item)) return false;
    seen.add(item);
  }
  return true;
}

function isValidModuleEntry(domain, entry) {
  if (!isPlainObject(entry)) return false;
  if (!isSha(entry.dllSha256) || !Number.isSafeInteger(entry.generation) || entry.generation < 1) return false;
  const spec = OPS_DOMAINS[domain];
  return exactStringSet(entry.operations, spec.operations) && exactStringSet(entry.capabilities, spec.capabilities);
}

function checkLiveContext(live, expectedSession) {
  if (!isPlainObject(live) || !isCompatibleBridge(live)) return { ok: false, reason: 'bridge_incompatible' };
  if (expectedSession !== undefined && live.session !== expectedSession) return { ok: false, reason: 'session_mismatch' };
  return { ok: true };
}

export function validateOpsPack(pack, expectedBuild = BUILD_ID) {
  if (!isPlainObject(pack)) return { ok: false, reason: 'ops_pack_missing' };
  if (pack.abiVersion !== OPS_ABI || pack.bridgeBuildId !== expectedBuild) return { ok: false, reason: 'ops_pack_invalid' };
  if (!isEpoch(pack.epoch)) return { ok: false, reason: 'ops_pack_invalid' };
  const manifestValid = pack.activeManifestSha256 === '' || isSha(pack.activeManifestSha256);
  if (!manifestValid || !isPlainObject(pack.modules)) return { ok: false, reason: 'ops_pack_invalid' };
  const keys = Object.keys(pack.modules);
  if (keys.length > 0 && !isSha(pack.activeManifestSha256)) return { ok: false, reason: 'ops_pack_invalid' };
  for (const key of keys) {
    if (!Object.hasOwn(OPS_DOMAINS, key) || !isValidModuleEntry(key, pack.modules[key])) {
      return { ok: false, reason: 'ops_pack_invalid' };
    }
  }
  return { ok: true, pack };
}

function diagnosticKeysOf(pack) {
  if (!isPlainObject(pack?.diagnostics)) return [];
  return Object.entries(pack.diagnostics)
    .filter(([, value]) => typeof value === 'string' && value.length > 0)
    .map(([key]) => key);
}

function inspectDomain(domain, pack, liveCapabilities) {
  const entry = Object.hasOwn(pack.modules, domain) ? pack.modules[domain] : undefined;
  const requiredCaps = OPS_DOMAINS[domain].capabilities;
  if (!entry) return { status: 'missing', loaded: false, missingCapabilities: [...requiredCaps] };
  const missingCapabilities = requiredCaps.filter(cap => !liveCapabilities.includes(cap));
  return {
    status: missingCapabilities.length === 0 ? 'active' : 'degraded',
    loaded: true,
    generation: entry.generation,
    dllSha256: entry.dllSha256,
    missingCapabilities,
  };
}

function summary(state, diagnosticKeys, { reason, activeDomains = [], degradedDomains = [], missingDomains = [], domains = {} } = {}) {
  return {
    state,
    ...(reason !== undefined && { reason }),
    activeDomains,
    degradedDomains,
    missingDomains,
    domains,
    diagnosticKeys,
  };
}

/**
 * Pure read-only readiness summary derived from a live status handshake.
 * Never duplicates raw ops_pack fields (epoch, activeManifestSha256, diagnostic
 * text) or treats legacy builtinDomains as active DLLs.
 */
export function assessOpsPack(live) {
  const diagnosticKeys = diagnosticKeysOf(live?.ops_pack);
  const context = checkLiveContext(live);
  if (!context.ok) return summary('unknown', diagnosticKeys, { reason: context.reason });

  const checked = validateOpsPack(live.ops_pack);
  if (!checked.ok) return summary('unavailable', diagnosticKeys, { reason: checked.reason });

  const liveCapabilities = Array.isArray(live.capabilities) ? live.capabilities : [];
  const activeDomains = [];
  const degradedDomains = [];
  const missingDomains = [];
  const domains = {};

  for (const domain of DOMAIN_NAMES) {
    const info = inspectDomain(domain, checked.pack, liveCapabilities);
    domains[domain] = info;
    if (info.status === 'active') activeDomains.push(domain);
    else if (info.status === 'degraded') degradedDomains.push(domain);
    else missingDomains.push(domain);
  }

  const state = activeDomains.length === DOMAIN_NAMES.length
    ? 'complete'
    : (activeDomains.length > 0 || degradedDomains.length > 0)
      ? 'partial'
      : 'empty';

  return summary(state, diagnosticKeys, { activeDomains, degradedDomains, missingDomains, domains });
}

/**
 * Enforce active Ops DLL residency and the requested operation's own capability
 * on a compatible, matching-session live handshake. Version/session mismatches
 * are left to the caller's diagnostic checks.
 */
export function assertOpsDomainActive(live, request) {
  const operation = request?.operation;
  const domain = typeof operation === 'string' && Object.hasOwn(OPERATION_TO_DOMAIN, operation)
    ? OPERATION_TO_DOMAIN[operation]
    : undefined;
  if (!domain) return;
  if (!checkLiveContext(live, request.session).ok) return;

  const checked = validateOpsPack(live.ops_pack);
  const liveCapabilities = Array.isArray(live.capabilities) ? live.capabilities : [];
  const domainState = checked.ok ? inspectDomain(domain, checked.pack, liveCapabilities) : null;
  const requiredCap = OPERATION_CAPABILITIES[operation];
  if (!domainState?.loaded || !liveCapabilities.includes(requiredCap)) {
    throw Object.assign(
      new Error('ops_module_unavailable: ' + domain + ' is not active for ' + operation),
      { code: 'ops_module_unavailable', rejectedBeforeExecution: true }
    );
  }
}
