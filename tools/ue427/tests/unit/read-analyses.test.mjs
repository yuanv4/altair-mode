import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createUE427Service } from '../../src/core/index.js';
import { parseOfflineObservation, readOfflineObservation } from '../../src/protocol.mjs';
import { READ_ANALYSES, runReadAnalysis, validateAnalysisSelection } from '../../src/read-analyses.mjs';
import { indexNiagaraStructure } from '../../src/reading/recipes/offline/niagara-structure-index.mjs';
import { contents, readArguments } from '../../src/reading/registry.mjs';
import { queryArtifact, queryEnvelope } from '../fixtures/query-envelope.mjs';
import { recipeQueryPlan } from '../../src/reading/query-contract.mjs';
import { dataAsset, dataTable, full, materialInstance, material, niagaraSystem } from '../fixtures/receipts.mjs';
import { BLUEPRINT_WIDGET_ANIMATION_STRUCTURE_CAPABILITY, PREVIOUS_READ_BUILD_ID } from '../../src/contract/wire.mjs';

const forbidden = () => { throw new Error('Analysis must not contact Editor, maintenance or authorization'); };
function ref(report, name = report.request_id) {
  return { receiptPath: path.resolve(`${name}.json`), project: report.project, asset: report.asset, session: report.session, build: report.build_id, requestId: report.request_id, operation: 'inspect', view: report.view, selection: { ...(report.requested_property_names ? { propertyNames: report.requested_property_names } : {}), ...(report.requested_row_names ? { rowNames: report.requested_row_names } : {}) } };
}
function service(reports) {
  const accesses = [];
  return { accesses, core: createUE427Service({ policy: { authorize: forbidden, assertWritable: forbidden }, editorRequest: forbidden, manageBridge: forbidden, readReceipt: async (file, options) => { accesses.push(file); const text = reports[file]; assert.ok(text, `explicit source only ${file}`); assert.ok(Buffer.byteLength(text, 'utf8') <= options.maxInputBytes); return text; } }) };
}

const transform = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const worldFixture = { schema: 'ue427-editor-receipt-v1', request_id: 'world', status: 'ok', project: dataAsset.project, session: dataAsset.session, build_id: dataAsset.build_id, asset: '/Game/Map', view: 'world', scope: 'current-editor-world-attached-levels-streaming-levels-valid-actors-owned-components-and-cached-world-transforms', report_version: 'ue427-world-report-v1', capabilities: ['editor_world_v1', 'editor_world_components_v1', 'editor_world_actor_owner_v1', 'editor_world_static_mesh_v1'], complete_for_scope: true, limitations: ['fixture'], world: { object_path: '/Game/Map.Map', package_name: '/Game/Map', levels: [{ object_path: '/Game/Map.Map:PersistentLevel', package_name: '/Game/Map', actors: [{ object_path: '/Game/Map.Map:Actor', class_path: '/Script/Engine.Actor', root_component_path: '', owner_actor_path: null, ...transform, components: [] }] }] } };
const registryFixture = { schema: 'ue427-editor-receipt-v1', request_id: 'registry', status: 'ok', project: dataAsset.project, session: dataAsset.session, build_id: dataAsset.build_id, complete_for_scope: true, limitations: ['fixture'], asset: '/Game/A', view: 'registry', scope: 'on-disk-registry-single-package-assets-and-direct-package-dependencies-referencers', report_version: 'ue427-registry-report-v1', capabilities: ['asset_registry_v1', 'asset_registry_package_edges_v1'], registry: { is_loading_assets: false, dependencies_available: true, referencers_available: true, assets: [{ package_name: '/Game/A', package_path: '/Game', asset_name: 'A', asset_class: 'Blueprint', object_path: '/Game/A.A' }], dependencies: [], dependency_edges: [], referencers: [], referencer_edges: [] } };
for (const [id, spec] of Object.entries(READ_ANALYSES)) test(`registered analysis route executes ${id} without live access`, async () => {
  const original = spec.operation === 'inspect_niagara' ? niagaraSystem : spec.view === 'world' ? worldFixture : spec.view === 'registry' ? registryFixture : spec.view === 'material' ? materialInstance : spec.view === 'data' ? id.includes('table-') ? dataTable : dataAsset : full;
  const report = structuredClone(original);
  report.request_id = `route-${id}`;
  const source = ref(report);
  if (spec.operation === 'inspect_niagara') { source.operation = 'inspect_niagara'; source.selection = { sections: report.requested_sections, ...(report.requested_object_paths.length ? { objectPaths: report.requested_object_paths } : {}) }; }
  const args = { content: id, source, ...(id === 'analysis.data.table-fields' ? { selector: { rowName: 'Example' } } : {}) };
  const texts = { [source.receiptPath]: JSON.stringify(report) };
  if (spec.mode === 'pair') {
    const second = { ...structuredClone(report), request_id: `after-${id}` };
    const reference = ref(second); args.relatedSources = [reference]; texts[reference.receiptPath] = JSON.stringify(second);
  }
  const { core } = service(texts);
  const result = await core.run('read.offline', args);
  assert.notEqual(result.status, 'failed', JSON.stringify(result));
  assert.ok(result.facts?.[id], id);
  assert.notEqual(result.facts[id].state, 'omitted', id);
  assert.equal(result.freshness, 'historical');
});

test('every analysis is discoverable as an executable recipe with its own input and source contract', async () => {
  for (const [id, spec] of Object.entries(READ_ANALYSES)) {
    assert.equal(contents[id], spec);
    assert.equal(spec.id, id);
    assert.equal(typeof spec.execute, 'function');
    assert.equal(typeof spec.mapInput, 'function');
    assert.deepEqual(spec.sources.primary.views, [spec.view]);
    assert.equal(spec.sources.primary.operation, spec.operation);
    assert.equal(spec.selector.additionalProperties, false);
    assert.equal(Object.hasOwn(spec, 'module'), false);
    assert.equal(Object.hasOwn(spec, 'symbol'), false);
  }
  const { core, accesses } = service({});
  const catalog = await core.run('read.offline', { action: 'discover', content: 'analysis.data.table-fields', maxOutputBytes: 65536 });
  assert.equal(catalog.contents[0].id, 'analysis.data.table-fields');
  assert.deepEqual(catalog.contents[0].parameters.properties.selector.required, ['rowName']);
  assert.deepEqual(accesses, []);
});

test('recipe source contracts enforce single, pair and collection cardinalities and declared views before I/O', () => {
  for (const [id, spec] of Object.entries(READ_ANALYSES)) {
    const source = { ...ref(dataAsset), operation: spec.operation, view: spec.view };
    const related = { ...source, operation: spec.sources.related.operation, view: spec.sources.related.views[0] };
    const args = { action: 'read', content: id, source, selector: id === 'analysis.data.table-fields' ? { rowName: 'Example' } : {}, relatedSources: Array(spec.sources.related.minimum).fill(related) };
    assert.equal(validateAnalysisSelection(args), spec, id);
    assert.throws(() => validateAnalysisSelection({ ...args, relatedSources: Array(spec.sources.related.maximum + 1).fill(related) }), TypeError, id);
    assert.throws(() => validateAnalysisSelection({ ...args, source: { ...source, view: 'undeclared' } }), TypeError, id);
    if (spec.sources.related.minimum) assert.throws(() => validateAnalysisSelection({ ...args, relatedSources: [] }), TypeError, id);
    if (spec.sources.related.maximum) assert.throws(() => validateAnalysisSelection({ ...args, relatedSources: [{ ...related, view: 'undeclared' }] }), TypeError, id);
  }
  const source = { ...ref(registryFixture) };
  assert.throws(() => validateAnalysisSelection({ action: 'read', content: 'analysis.impact', source, relatedSources: [ref(worldFixture), ref(worldFixture)] }), /at most 1 world/);
});

test('analysis reads typed source identity once and preserves the existing conservative data result', async () => {
  const source = ref(dataAsset);
  const { core, accesses } = service({ [source.receiptPath]: JSON.stringify(dataAsset) });
  const args = { content: 'analysis.data.asset-fields', source };
  const result = await core.run('read.offline', args);
  assert.ok(result.facts?.[args.content], JSON.stringify(result));
  assert.equal(result.freshness, 'historical');
  assert.deepEqual(accesses, [source.receiptPath]);
  const raw = result.facts[args.content];
  const { indexDataAssetFields } = await import('../../src/reading/recipes/offline/data-asset-field-index.mjs');
  const options = { ...source, maxInputBytes: 67108864, maxFields: 4096 };
  assert.deepEqual(raw, indexDataAssetFields({ ...options, text: JSON.stringify(dataAsset) }));
  const forged = { inputBytes: 1, report: dataAsset };
  assert.throws(() => indexDataAssetFields({ ...options, text: forged }), TypeError);
  assert.throws(() => indexDataAssetFields({ ...options, text: '{}', observation: forged }), /mismatch/);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 16384);
});

test('Niagara receipt handles enforce the same section and object path echoes as receipt text', () => {
  const { project, session, build, requestId } = ref(niagaraSystem);
  const asset = niagaraSystem.asset.split('.')[0], sections = niagaraSystem.requested_sections;
  const request = { project, session, asset, operation: 'inspect_niagara', view: 'full', sections };
  const raw = JSON.stringify(niagaraSystem);
  const options = { project, session, asset, requestId, build, sections, maxInputBytes: 65536, maxOutputBytes: 65536, maxRecords: 100 };
  const { receipt } = parseOfflineObservation(raw, { request, requestId, build }, 65536, 65536);
  assert.deepEqual(indexNiagaraStructure({ ...options, receipt }), indexNiagaraStructure({ ...options, receipt: raw }));
  for (const override of [{ sections: ['graphs'] }, { objectPaths: [niagaraSystem.asset + ':Other'] }]) {
    for (const input of [raw, receipt]) {
      assert.throws(() => indexNiagaraStructure({ ...options, ...override, receipt: input }), /selector echo mismatch/);
    }
  }
});

test('mutations through returned reports and recipe inputs cannot change validated observations', () => {
  const data = { ...dataAsset, project: path.resolve('Fixture.uproject'), load_if_needed: false };
  const { project, session, build, requestId, selection } = ref(data);
  const identity = { project, session, asset: data.asset.split('.')[0] };
  const parameters = { operation: 'inspect', view: 'data', ...selection };
  const request = { ...identity, ...parameters };
  const query = { ...recipeQueryPlan('data.asset'), artifact: queryArtifact };
  const wrapped = { ...identity, operation: 'query', view: 'query', query, parameters };
  const expected = { request, requestId, build };
  for (const [original, input] of [[request, data], [wrapped, queryEnvelope(wrapped, data)]]) {
    const { report, receipt } = parseOfflineObservation(JSON.stringify(input), { ...expected, request: original }, 65536, 65536);
    const exposed = report.result ?? report;
    Reflect.set(exposed, 'status', 'error');
    Reflect.set(exposed.data.schema[0], 'name', 'Changed');
    const read = () => readOfflineObservation(receipt, () => expected);
    const first = read();
    assert.deepEqual(first, data);
    Reflect.set(first.data.properties[0], 'value', 42);
    assert.deepEqual(read(), data);
    assert.throws(() => readOfflineObservation(receipt, () => ({
      ...expected, request: { ...request, propertyNames: ['Other'] },
    })), /filter mismatch/);
  }
});

test('data and query-backed graph analyses parse only the original JSON and charge its UTF-8 bytes', async () => {
  const query = { ...recipeQueryPlan('blueprint.graphs'), artifact: queryArtifact };
  const parameters = { operation: 'inspect', view: 'full', loadIfNeeded: false };
  const graph = queryEnvelope({ query }, { ...full, load_if_needed: false });
  const graphSource = { ...ref(full), operation: 'query', view: 'query', selection: { query, parameters } };
  for (const [content, source, report] of [
    ['analysis.data.asset-fields', ref(dataAsset), dataAsset],
    ['analysis.graph.links', graphSource, graph],
  ]) {
    const raw = JSON.stringify({ ...report, limitations: ['历史回执'] }, null, 2);
    const maxInputBytes = Buffer.byteLength(raw, 'utf8');
    const { core } = service({ [source.receiptPath]: raw });
    const parse = JSON.parse;
    const parsed = [];
    let result;
    try {
      JSON.parse = (text, ...args) => {
        const value = parse(text, ...args);
        if (value?.request_id === source.requestId) parsed.push(text);
        return value;
      };
      result = await core.run('read.offline', { source, content, selector: { maxInputBytes } });
    } finally {
      JSON.parse = parse;
    }
    assert.deepEqual(parsed, [raw], content);
    assert.equal(result.facts?.[content]?.input_bytes, maxInputBytes, result.error?.message);
    for (const overrides of [{ selector: { maxInputBytes: maxInputBytes - 1 } }, { source: { ...source, requestId: 'other' } }]) {
      const rejected = await core.run('read.offline', { source, content, ...overrides });
      assert.equal(rejected.status, 'failed');
      assert.equal(rejected.facts, undefined);
      assert.equal(rejected.recovery.automaticRetry, false);
    }
  }
});

test('a field cap propagates boolean analysis truncation without discarding the result', async () => {
  const content = 'analysis.data.asset-fields', source = ref(dataAsset);
  const { core } = service({ [source.receiptPath]: JSON.stringify(dataAsset) });
  const result = await core.run('read.offline', { source, content, selector: { maxFields: 0 } });
  assert.equal(result.facts[content].truncated, true);
  assert.deepEqual(result.facts[content].fields, []);
  assert.equal(result.output.complete, false);
  assert.equal(result.output.omissions[0].content, content);
  assert.equal(result.recovery.automaticRetry, false);
});

test('a direct analysis honors the numeric budget supplied by the host', async () => {
  const content = 'analysis.niagara.structure';
  const source = { ...ref(niagaraSystem), operation: 'inspect_niagara', selection: { sections: niagaraSystem.requested_sections } };
  const payload = await runReadAnalysis({ action: 'read', source, content, maxOutputBytes: 16384 }, {
    readReceipt: async () => JSON.stringify(niagaraSystem), outputBudget: () => 0,
  });
  assert.deepEqual(payload, { state: 'omitted', reason: 'output_budget' });
});

test('a minimal read budget preserves recovery when Niagara metadata alone cannot fit', async () => {
  const content = 'analysis.niagara.structure';
  const report = { ...niagaraSystem, limitations: ['x'.repeat(600)] };
  const source = { ...ref(report), operation: 'inspect_niagara', selection: { sections: report.requested_sections } };
  const { core } = service({ [source.receiptPath]: JSON.stringify(report) });
  const result = await core.run('read.offline', { source, content, maxOutputBytes: 4096 });
  assert.equal(result.facts[content].reason, 'output_budget');
  assert.equal(result.output.complete, false);
  assert.equal(result.recovery.automaticRetry, false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
});

test('a complete analysis can fill its byte budget and record limits are visible in the envelope', async () => {
  const content = 'analysis.niagara.structure';
  const report = structuredClone(niagaraSystem);
  report.niagara.emitters = Array(8).fill(report.niagara.emitters[0]);
  const source = { ...ref(report), operation: 'inspect_niagara', selection: { sections: report.requested_sections } };
  const { core } = service({ [source.receiptPath]: JSON.stringify(report) });
  const read = options => core.run('read.offline', { source, content, ...options });
  const full = await read({ maxOutputBytes: 8192 });
  const exact = Buffer.byteLength(JSON.stringify(full));
  assert.ok(exact >= 4096 && exact < 8192);
  const complete = await read({ maxOutputBytes: exact });
  assert.equal(complete.output.complete, true);
  assert.deepEqual(complete.facts, full.facts);
  assert.equal(complete.recovery, undefined);
  const oneLess = await read({ maxOutputBytes: exact - 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(oneLess)) <= exact - 1);
  assert.equal(oneLess.output.complete, false);
  assert.equal(oneLess.recovery.automaticRetry, false);
  const limited = await read({ selector: { maxRecords: 0 } });
  assert.equal(limited.facts[content].status, 'truncated');
  assert.equal(limited.output.complete, false);
  assert.equal(limited.output.omissions[0].content, content);
  assert.equal(limited.recovery.automaticRetry, false);
});

test('report.partial is accounted for by exact UTF-8 JSON bytes without over-reserving when absent', async () => {
  const content = 'analysis.niagara.structure';
  for (const flag of [true, false]) {
    const report = structuredClone(niagaraSystem);
    report.niagara.emitters = Array(8).fill(report.niagara.emitters[0]);
    report.partial = flag;
    const source = { ...ref(report), operation: 'inspect_niagara', selection: { sections: report.requested_sections } };
    const { core } = service({ [source.receiptPath]: JSON.stringify(report) });
    const fullWithPartial = await core.run('read.offline', { source, content, maxOutputBytes: 8192 });
    assert.equal(fullWithPartial.coverage.partial, flag);
    const exact = Buffer.byteLength(JSON.stringify(fullWithPartial));
    const atExact = await core.run('read.offline', { source, content, maxOutputBytes: exact });
    assert.equal(atExact.output.complete, true);
    assert.equal(atExact.coverage.partial, flag);
    assert.equal(Buffer.byteLength(JSON.stringify(atExact)), exact);
    const minusOne = await core.run('read.offline', { source, content, maxOutputBytes: exact - 1 });
    assert.ok(Buffer.byteLength(JSON.stringify(minusOne)) <= exact - 1);
    assert.equal(minusOne.output.complete, false);
    assert.equal(minusOne.coverage.partial, flag);
    assert.equal(minusOne.recovery.automaticRetry, false);
  }
});

for (const maxOutputBytes of [4096, 16384, 65536]) {
  for (const content of ['analysis.niagara.structure', 'analysis.widget.animations']) {
    if (maxOutputBytes === 4096 && content === 'analysis.niagara.structure') continue;
    test(`${content} retains truncated records within the ${maxOutputBytes}-byte envelope`, async () => {
      const niagara = content === 'analysis.niagara.structure';
      const report = structuredClone(niagara ? niagaraSystem : full);
      const source = ref(report, '历史回执');
      if (niagara) {
        source.operation = 'inspect_niagara';
        source.selection = { sections: report.requested_sections };
        const [emitter] = report.niagara.emitters;
        report.niagara.emitters = Array.from({ length: 256 }, (_, i) => ({ ...emitter, path: report.asset + ':粒子_' + i }));
      } else {
        report.umg_applicable = true;
        report.capabilities.push(BLUEPRINT_WIDGET_ANIMATION_STRUCTURE_CAPABILITY);
        report.widget_animation_structure = { version: 1, generated: [], authored: Array.from({ length: 512 }, (_, i) => ({
          source: 'authored', path: report.asset + ':动画_' + i, owner: report.asset, name: 'Fade' + i,
          animation_bindings: [], movie_scene_bindings: [], master_tracks: [],
        })) };
      }
      const { core, accesses } = service({ [source.receiptPath]: JSON.stringify(report) });
      const result = await core.run('read.offline', { source, content, maxOutputBytes });
      assert.notEqual(result.status, 'failed', result.error?.message);
      const facts = result.facts[content];
      assert.notEqual(facts.state, 'omitted');
      assert.equal(facts.status, 'truncated');
      assert.ok(facts.records.length > 0);
      assert.equal(result.output.maxBytes, maxOutputBytes);
      assert.equal(result.output.complete, false);
      assert.deepEqual(result.output.omissions, [{ content, reason: 'output_budget' }]);
      assert.equal(result.recovery.automaticRetry, false);
      assert.match(result.recovery.nextAction, /maxOutputBytes/);
      assert.equal(result.nextCursor, undefined);
      const size = Buffer.byteLength(JSON.stringify(result), 'utf8');
      assert.ok(size <= maxOutputBytes);
      assert.deepEqual(accesses, [source.receiptPath]);
      if (!niagara && size - 7 >= 4096) {
        // The last admitted record fits with status "ok", before it grows to "truncated".
        const tight = await core.run('read.offline', { source, content, maxOutputBytes: size - 7 });
        assert.equal(tight.facts?.[content].status, 'truncated', tight.error?.message);
        assert.equal(tight.output.complete, false);
        assert.equal(tight.recovery.automaticRetry, false);
        assert.ok(Buffer.byteLength(JSON.stringify(tight), 'utf8') <= size - 7);
      }
    });
  }
}

test('multi-source analysis validates each expected identity and preserves parent-chain unknowns', async () => {
  const child = structuredClone(materialInstance), parent = structuredClone(material);
  child.request_id = 'child'; parent.request_id = 'parent';
  const source = ref(child), related = ref(parent);
  source.selection.fieldSets = { instance: ['ScalarParameterValues', 'BasePropertyOverrides'] };
  child.requested_field_sets = source.selection.fieldSets;
  const args = { content: 'analysis.material.parents', source, relatedSources: [related], selector: { maxDepth: 4 } };
  const { core, accesses } = service({ [source.receiptPath]: JSON.stringify(child), [related.receiptPath]: JSON.stringify(parent) });
  const result = await core.run('read.offline', args);
  assert.equal(result.facts?.[args.content]?.status, 'unknown', JSON.stringify(result));
  assert.equal(result.facts[args.content].layers.length, 2);
  assert.deepEqual(accesses, [source.receiptPath, related.receiptPath]);
  const bad = structuredClone(args); bad.relatedSources[0].requestId = 'different';
  const rejected = await core.run('read.offline', bad);
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.recovery.automaticRetry, false);
});

test('analysis rejects malformed requests before file or live I/O', async () => {
  const { core, accesses } = service({});
  for (const [args, pattern] of [
    [{ project: dataAsset.project, session: dataAsset.session, target: '/Game/Data/DA_Test', content: 'analysis.data.asset-fields' }, /Analysis requires receipt sources/],
    [{ content: 'analysis.data.table-fields', source: ref(dataTable) }, /Invalid analysis selector/],
    [{ content: 'analysis.widget.tree-diff', source: ref(full) }, /related analysis sources/],
    [{ content: 'analysis.data.asset-fields', source: ref(dataAsset), relatedSources: [ref(dataAsset)] }, /related analysis sources/],
    [{ content: 'analysis.data.asset-fields', source: ref(dataAsset), selector: { maxFields: -1 } }, /Invalid analysis selector\.maxFields/],
    [{ content: 'analysis.data.asset-fields', source: ref(dataAsset), selector: { operation: 'anything' } }, /Invalid analysis selector/],
    [{ content: 'analysis.material.parents', source: ref(materialInstance), relatedSources: [{ ...ref(material), selection: { unknown: true } }] }, /Invalid original analysis source selection/],
  ]) await assert.rejects(core.run(args.source ? 'read.offline' : 'native.query', args), pattern);
  assert.deepEqual(accesses, []);
});

test('previous-build sources remain historical and mismatched receipt identities never become facts', async () => {
  const report = { ...structuredClone(dataAsset), build_id: PREVIOUS_READ_BUILD_ID };
  const source = ref(report);
  const { core } = service({ [source.receiptPath]: JSON.stringify(report) });
  const result = await core.run('read.offline', { content: 'analysis.data.asset-fields', source });
  assert.ok(result.facts?.['analysis.data.asset-fields'], JSON.stringify(result));
  const wrong = { ...source, asset: '/Game/Other.Other' };
  const rejected = await core.run('read.offline', { content: 'analysis.data.asset-fields', source: wrong });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.facts, undefined);
  assert.throws(() => validateAnalysisSelection({ ...readArguments({ content: 'analysis.data.asset-fields', source }), relatedSources: [source] }));
});

for (const cached of [false, true]) test(`disabled Registry ${cached ? 'subpaths' : 'discovery'} supports strict historical expansion only`, async () => {
  const operation = cached ? 'cached_registry_subpaths' : 'discover_registry';
  const content = cached ? 'registry.subpaths' : 'registry.discovery';
  const report = { schema: 'ue427-editor-receipt-v1', request_id: operation, status: 'ok', project: dataAsset.project, session: dataAsset.session, build_id: PREVIOUS_READ_BUILD_ID, report_version: cached ? 'ue427-registry-cached-subpaths-report-v1' : 'ue427-registry-discovery-report-v1', capabilities: [cached ? 'asset_registry_cached_subpaths_v1' : 'asset_registry_discovery_v1'], operation, source: cached ? 'cached_registry_paths' : 'disk_asset_registry', load_if_needed: false, scope: cached ? 'cached-registry-strict-subpaths' : 'disk-asset-registry-assets-under-package-path', complete_for_scope: true, truncated: false, limitations: ['historical fixture'], ...(cached ? { cached_subpaths: { package_path: '/Game/UI', recursive: false, source: 'cached_registry_paths', paths: ['/Game/UI/A'] } } : { discovery: { package_path: '/Game/UI', recursive: false, source: 'disk_asset_registry', assets: [{ object_path: '/Game/UI/A.A', package_name: '/Game/UI/A', package_path: '/Game/UI', asset_name: 'A', asset_class: 'Blueprint' }] } }) };
  const source = { receiptPath: path.resolve(`${operation}.json`), project: report.project, asset: '/Game/UI', session: report.session, build: report.build_id, requestId: report.request_id, operation, view: 'full', selection: { packagePath: '/Game/UI', recursive: false } };
  const { core, accesses } = service({ [source.receiptPath]: JSON.stringify(report) });
  await assert.rejects(core.run('native.query', { project: report.project, session: report.session, target: '/Game/UI', content }), /disabled/);
  assert.deepEqual(accesses, []);
  const result = await core.run('read.offline', { source });
  assert.notEqual(result.status, 'failed', JSON.stringify(result));
  assert.equal(result.content, content);
  assert.equal(result.identity.asset, '/Game/UI');
  assert.equal(result.freshness, 'historical');
  assert.deepEqual(result.facts[content], cached ? report.cached_subpaths : report.discovery);
  const wrong = { ...source, selection: { ...source.selection, recursive: true } };
  const rejected = await core.run('read.offline', { source: wrong });
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.facts, undefined);
});
