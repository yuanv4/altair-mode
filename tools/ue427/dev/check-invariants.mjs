import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModuleBoundaries } from './module-boundaries.mjs';
import { checkUe427CppDirectory, checkUe427ModuleBoundaries } from '../src/build/ue427-static-check.mjs';
import { BUILD_ID } from '../src/contract/wire.mjs';
import { MCP_TOOL_ANNOTATIONS, OPERATIONS } from '../src/contract/operations.mjs';
import * as coreModule from '../src/core/index.js';
import * as coreToolsModule from '../src/core/tools.js';
const { CORE_OPERATION_IDS } = coreModule;
import * as registryModule from '../src/reading/registry.mjs';
const { contents, readCatalog, recipes } = registryModule;
import { toolDefinitions as mcpToolDefinitions } from '../mcp/ue427/run.mjs';

const ueRoot = fileURLToPath(new URL('../', import.meta.url));
export const EXPECTED_MCP_TOOL_ANNOTATIONS = MCP_TOOL_ANNOTATIONS;

const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', '.pnpm-store', 'Binaries', 'Intermediate', 'Saved']);

function walk(dir, pred, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, pred, out);
    else if (pred(full)) out.push(full);
  }
  return out;
}

export function checkUe427Invariants() {
  const errors = [];
  const check = (cond, msg) => { if (!cond) errors.push(msg); };

  // 1. UE4.27 C++ invariants: *.generated.h last #include, no UE5-only APIs, FGCObject implements AddReferencedObjects
  const cppCheck = checkUe427CppDirectory(join(ueRoot, 'native'), { baseDir: ueRoot });
  check(cppCheck.checkedFiles > 0, 'tools/ue427/native/ must contain C++ source files');
  for (const issue of cppCheck.issues) check(false, issue.message);

  // 2. Runtime .uplugin module must not depend on Editor-only modules in .Build.cs
  const modCheck = checkUe427ModuleBoundaries(join(ueRoot, 'native'), { baseDir: ueRoot, allowEditorGuards: false });
  for (const issue of modCheck.issues) check(false, issue.message);

  // 3. Standalone entry points must not depend on host adapters. Offline recipes also exclude the Editor.
  const modules = directory => readdirSync(join(ueRoot, directory), { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory() && /\.[cm]?[jt]sx?$/i.test(entry.name))
    .map(entry => relative(ueRoot, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  errors.push(...checkModuleBoundaries({
    standalone: [...modules('src'), 'mcp/server.mjs'],
    offline: [...modules('src/reading'), 'src/performance-evidence.mjs', 'src/asset-inventory.mjs', 'mcp/ue427/offline.mjs'],
  }, file => readFileSync(join(ueRoot, file), 'utf8')));

  // 4. Legacy 8-tool list must stay retired; single public schema surface is the 16 MCP definitions.
  check(!Object.hasOwn(coreModule, 'toolDefinitions') && !Object.hasOwn(coreModule, 'rawToolDefinitions'), 'src/core/index.js must not export legacy toolDefinitions');
  check(!Object.hasOwn(coreToolsModule, 'rawToolDefinitions') && !Object.hasOwn(coreToolsModule, 'toolDefinitions'), 'src/core/tools.js must not export legacy rawToolDefinitions');
  check(!Object.hasOwn(coreToolsModule.coreParameterSchemas?.bridge ?? {}, 'closeEditor'), 'coreParameterSchemas.bridge must exclude closeEditor');
  check(!Object.hasOwn(registryModule, 'readToolDefinition'), 'src/reading/registry.mjs must not export legacy readToolDefinition');
  for (const disabledId of ['registry', 'registry.discovery', 'registry.subpaths', 'static_mesh']) {
    check(typeof contents[disabledId]?.disabled === 'string' && contents[disabledId].disabled.length > 0, `${disabledId} must remain fail-closed disabled`);
  }
  const catalog = readCatalog();
  check(Object.keys(catalog.recipes ?? recipes).length >= Object.keys(recipes).length, 'readCatalog must expose all recipes');

  // 4b. MCP 16-tool risk split, exact R/D/I/O annotations snapshot, action/field boundaries, and no server-side elicitation gate
  const expectedMcpTools = Object.keys(EXPECTED_MCP_TOOL_ANNOTATIONS);
  check(mcpToolDefinitions.length === expectedMcpTools.length, `expected ${expectedMcpTools.length} MCP tools, got ${mcpToolDefinitions.length}`);
  const mcpByName = new Map(mcpToolDefinitions.map(t => [t.name, t]));
  const legacyReplacedTools = ['ue427_editor_inspect', 'ue427_niagara_inspect', 'ue427_widget_query', 'ue427_receipt_query', 'ue427_registry_discover', 'ue427_registry_cached_subpaths', 'ue427_editor_status', 'ue427_editor_edit', 'ue427_bridge_manage', 'ue427_asset_inventory'];
  for (const oldName of legacyReplacedTools) {
    check(!mcpByName.has(oldName), `MCP definitions must not expose legacy tool: ${oldName}`);
  }
  for (const [name, expectedAnn] of Object.entries(EXPECTED_MCP_TOOL_ANNOTATIONS)) {
    const def = mcpByName.get(name);
    check(Boolean(def), `missing MCP tool definition: ${name}`);
    if (!def) continue;
    check(def.parameters?.additionalProperties === false, `${name}: parameters.additionalProperties must be false`);
    const annActual = def.annotations;
    for (const field of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      check(annActual?.[field] === expectedAnn[field], `${name}: annotations.${field} expected ${expectedAnn[field]}, got ${JSON.stringify(annActual?.[field])}`);
    }
  }
  const exactEnum = (actual, expected, label) => check(
    Array.isArray(actual) && actual.length === expected.length && expected.every(v => actual.includes(v)),
    `${label} enum mismatch: ${JSON.stringify(actual)}`
  );
  const mcpEdit = mcpByName.get('ue427_edit');
  exactEnum(mcpEdit?.parameters?.properties?.action?.enum, ['create_blueprint', 'batch', 'data_batch', 'material_batch', 'actor_batch'], 'MCP ue427_edit action');
  check(/binary32/i.test(mcpEdit?.description ?? '') && /compil/i.test(mcpEdit?.description ?? ''), 'MCP ue427_edit description must document compile-before-CDO and exact raw binary32 float CAS rule');
  check(!Object.hasOwn(mcpEdit?.parameters?.properties ?? {}, 'packages') && !Object.hasOwn(mcpEdit?.parameters?.properties ?? {}, 'actionCandidate'), 'MCP ue427_edit must exclude packages and actionCandidate');
  const mcpSave = mcpByName.get('ue427_save');
  check(['project', 'session', 'packages'].every(k => mcpSave?.parameters?.required?.includes(k)), 'MCP ue427_save must require project, session, packages');
  check(!Object.hasOwn(mcpSave?.parameters?.properties ?? {}, 'action'), 'MCP ue427_save must exclude action');
  check(!/action=save/i.test(mcpSave?.parameters?.properties?.packages?.description ?? ''), 'MCP ue427_save packages description must not reference action=save');
  const mcpBridge = mcpByName.get('ue427_bridge');
  exactEnum(mcpBridge?.parameters?.properties?.action?.enum, ['status', 'preflight', 'check', 'verify'], 'MCP ue427_bridge action');
  check(!Object.hasOwn(mcpBridge?.parameters?.properties ?? {}, 'closeEditor') && !Object.hasOwn(mcpBridge?.parameters?.properties ?? {}, 'reopenEditor'), 'MCP ue427_bridge must exclude closeEditor and reopenEditor');
  const mcpBridgeMaintain = mcpByName.get('ue427_bridge_maintain');
  exactEnum(mcpBridgeMaintain?.parameters?.properties?.action?.enum, ['prepare', 'deploy'], 'MCP ue427_bridge_maintain action');
  check(!Object.hasOwn(mcpBridgeMaintain?.parameters?.properties ?? {}, 'closeEditor'), 'MCP ue427_bridge_maintain must exclude closeEditor');
  const mcpBuild = mcpByName.get('ue427_build');
  exactEnum(mcpBuild?.parameters?.properties?.action?.enum, ['plan', 'check', 'diagnose_log'], 'MCP ue427_build action');
  const mcpCompile = mcpByName.get('ue427_compile');
  check(!Object.hasOwn(mcpCompile?.parameters?.properties ?? {}, 'action') && !Object.hasOwn(mcpCompile?.parameters?.properties ?? {}, 'logPath'), 'MCP ue427_compile must exclude action and logPath');
  check(!mcpByName.get('ue427_search')?.parameters?.properties?.action?.enum?.includes('graph'), 'MCP ue427_search must exclude graph');
  check(!mcpByName.get('ue427_inspect_runtime')?.parameters?.properties?.action?.enum?.includes('screenshot'), 'MCP ue427_inspect_runtime must exclude screenshot');
  const mcpPlayActions = mcpByName.get('ue427_play')?.parameters?.properties?.action?.enum ?? [];
  for (const forbidden of ['pie_status', 'automation_list', 'automation_status', 'native']) {
    check(!mcpPlayActions.includes(forbidden), `MCP ue427_play must exclude ${forbidden}`);
  }
  check(!Object.hasOwn(mcpByName.get('ue427_read')?.parameters?.properties ?? {}, 'queryCandidate'), 'MCP ue427_read must exclude queryCandidate');
  check(!existsSync(join(ueRoot, 'mcp/ue427/confirmation.mjs')), 'tools/ue427/mcp/ue427/confirmation.mjs must remain removed');
  for (const file of walk(join(ueRoot, 'mcp'), p => /\.[cm]?js$/.test(p))) {
    check(!/elicitation\/create|UE427_QUERY_DIALOG/.test(readFileSync(file, 'utf8')), `${relative(ueRoot, file).replaceAll('\\', '/')}: forbidden server-side elicitation reference`);
  }

  // 4c. Operation registry integrity: layers, effects, viewOnly/annotation alignment, and core service.run dispatch parity.
  const validLayers = new Set(['core', 'adapter', 'bridge_substep']);
  const readEffects = new Set(['offline', 'read', 'disk', 'local_read']);
  const sideEffects = new Set(['load', 'write_memory', 'write_disk', 'control', 'exec']);
  const validWireOps = new Set([
    'status', 'query', 'ops_reload', 'inspect_runtime', 'play_control', 'search_assets',
    'read_blueprint_structure', 'read_data_structure', 'read_material_structure', 'discover_blueprint_graph',
    'create_blueprint', 'blueprint_batch', 'data_batch', 'material_batch', 'actor_batch', 'save_packages',
    'exec_python', 'live_coding', 'native_action',
  ]);
  const coreHandlers = new Set(CORE_OPERATION_IDS);
  const coveredTools = new Set();
  for (const [opId, spec] of Object.entries(OPERATIONS)) {
    check(spec.opId === opId, `OPERATIONS[${opId}].opId mismatch`);
    check(mcpByName.has(spec.mcpTool), `OPERATIONS[${opId}] references unknown MCP tool ${spec.mcpTool}`);
    check(validLayers.has(spec.layer), `OPERATIONS[${opId}] has invalid layer ${JSON.stringify(spec.layer)}`);
    check(readEffects.has(spec.effect) || sideEffects.has(spec.effect), `OPERATIONS[${opId}] has invalid effect ${JSON.stringify(spec.effect)}`);
    check(typeof spec.viewOnly === 'boolean', `OPERATIONS[${opId}].viewOnly must be boolean`);
    check(spec.wireOperation === null || validWireOps.has(spec.wireOperation), `OPERATIONS[${opId}] has invalid wireOperation ${JSON.stringify(spec.wireOperation)}`);
    const ann = EXPECTED_MCP_TOOL_ANNOTATIONS[spec.mcpTool];
    if (ann?.readOnlyHint === true) {
      check(spec.viewOnly === true && readEffects.has(spec.effect), `OPERATIONS[${opId}] on read-only tool ${spec.mcpTool} must be viewOnly with a read/offline effect`);
    } else if (ann?.readOnlyHint === false) {
      check(sideEffects.has(spec.effect), `OPERATIONS[${opId}] on side-effect tool ${spec.mcpTool} must declare a side-effect category`);
      if (opId === 'native.query') {
        check(spec.viewOnly === true, 'OPERATIONS[native.query] must explicitly set viewOnly: true');
      } else {
        check(spec.viewOnly === false, `OPERATIONS[${opId}] on side-effect tool ${spec.mcpTool} must set viewOnly: false`);
      }
    }
    if (spec.layer === 'core') {
      check(coreHandlers.has(opId), `OPERATIONS[${opId}] declares layer='core' but is missing from src/core/index.js run()`);
    } else {
      check(!coreHandlers.has(opId), `OPERATIONS[${opId}] declares layer='${spec.layer}' but is dispatched in src/core/index.js run()`);
    }
    coveredTools.add(spec.mcpTool);
  }
  for (const dispatched of coreHandlers) {
    check(Object.hasOwn(OPERATIONS, dispatched) && OPERATIONS[dispatched].layer === 'core', `src/core/index.js run() dispatches unregistered or non-core opId ${dispatched}`);
  }
  for (const name of expectedMcpTools) {
    check(coveredTools.has(name), `MCP tool ${name} has no registered operation in src/contract/operations.mjs`);
  }

  // 4d. Mechanical doc-parity check: required docs must exist and list each of the 16 tools exactly once with matching R/D/I/O.
  const formatRdio = a => `${a.readOnlyHint}/${a.destructiveHint}/${a.idempotentHint}/${a.openWorldHint}`;
  const repoRoot = resolve(ueRoot, '../..');
  const highImpact = new Set(['ue427_save', 'ue427_compile', 'ue427_bridge_maintain', 'ue427_native', 'ue427_python']);
  check(expectedMcpTools.length === 16 && expectedMcpTools.filter(t => EXPECTED_MCP_TOOL_ANNOTATIONS[t].readOnlyHint).length === 7,
    'Expected 16 tools with 7 read-only and 9 side-effect annotations');
  for (const name of highImpact) check(EXPECTED_MCP_TOOL_ANNOTATIONS[name]?.readOnlyHint === false, `${name} must require approval`);
  const hostGuide = join(ueRoot, 'docs/mcp.md');
  for (const docPath of [hostGuide, join(repoRoot, 'skills/altair-mode/references/ue427/mcp-guide.md')]) {
    const relDoc = relative(repoRoot, docPath).replaceAll('\\', '/');
    check(existsSync(docPath), `required doc missing for ToolAnnotations parity: ${relDoc}`);
    if (!existsSync(docPath)) continue;
    const docText = readFileSync(docPath, 'utf8');
    const seen = new Map();
    const rowRe = /^\| *`(ue427_[a-z_]+)` *\| *`([^`\r\n]+)` *\|([^\r\n]*)$/gm;
    for (const m of docText.matchAll(rowRe)) {
      const [, toolName, rdio, policy] = m;
      check(!seen.has(toolName), `${relDoc}: duplicate ToolAnnotations table row for ${toolName}`);
      seen.set(toolName, rdio);
      check(Object.hasOwn(EXPECTED_MCP_TOOL_ANNOTATIONS, toolName), `${relDoc}: unknown tool ${toolName} in ToolAnnotations table`);
      if (Object.hasOwn(EXPECTED_MCP_TOOL_ANNOTATIONS, toolName)) {
        const annotations = EXPECTED_MCP_TOOL_ANNOTATIONS[toolName];
        const expectedRdio = formatRdio(annotations);
        check(rdio === expectedRdio, `${relDoc}: ToolAnnotations mismatch for ${toolName} (got ${rdio}, expected ${expectedRdio})`);
        const columns = policy.split('|').map(cell => cell.trim().replace(/^始终 /, '').replace(/（宿主配置）$/, ''));
        if (docPath === hostGuide) {
          check(columns.shift() === (annotations.readOnlyHint ? 'Allow' : 'Ask'), `${relDoc}: strict approval mismatch for ${toolName}`);
        }
        check(columns[0] === (highImpact.has(toolName) ? 'Ask' : 'Allow'), `${relDoc}: personal approval mismatch for ${toolName}`);
      }
    }
    for (const toolName of expectedMcpTools) {
      check(seen.has(toolName), `${relDoc}: missing ToolAnnotations table row for ${toolName}`);
    }
  }
  // 5. Native plugin version parity with wire BUILD_ID
  const bridgeUplugin = JSON.parse(readFileSync(join(ueRoot, 'native/UE427EditorBridge/UE427EditorBridge.uplugin'), 'utf8'));
  check(BUILD_ID.includes(bridgeUplugin.VersionName), `BUILD_ID (${BUILD_ID}) must include UE427EditorBridge VersionName (${bridgeUplugin.VersionName})`);

  // 6. UE workspace package must not require DSH, and legacy mcp/package.json must be removed.
  const uePkg = JSON.parse(readFileSync(join(ueRoot, 'package.json'), 'utf8'));
  const allDeps = Object.keys({ ...uePkg.dependencies, ...uePkg.peerDependencies, ...uePkg.devDependencies });
  check(!uePkg.dsh && !uePkg.engines?.dsh && !allDeps.some(name => name.startsWith('@deepseek-ai/')), 'tools/ue427 requires DSH');
  check(!existsSync(join(ueRoot, 'mcp/package.json')), 'tools/ue427/mcp/package.json must remain removed');

  // 7. Scoped legacy UE skill name check under UE docs & MCP.
  const legacySkillName = /\bue427-(mcp|bridge|develop|system-change|diagnose|build-package)\b/;
  for (const dir of ['docs', 'mcp']) {
    for (const path of walk(join(ueRoot, dir), () => true)) {
      const rel = relative(ueRoot, path).replaceAll('\\', '/');
      const source = readFileSync(path, 'utf8');
      check(!legacySkillName.test(rel) && !legacySkillName.test(source), `${rel}: legacy UE skill name`);
    }
  }

  return {
    errors,
    checkedFiles: cppCheck.checkedFiles,
    coreOperations: CORE_OPERATION_IDS.length,
    mcpTools: mcpToolDefinitions.length,
  };
}

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
if (process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const result = checkUe427Invariants();
  if (result.errors.length > 0) {
    console.error('UE4.27 invariant check failed:\n' + result.errors.map(e => '  - ' + e).join('\n'));
    process.exit(1);
  }
  console.log(`PASS: ue427-invariants (${result.checkedFiles} C++ files, ${result.coreOperations} core operations, ${result.mcpTools} MCP tools checked)`);
}
