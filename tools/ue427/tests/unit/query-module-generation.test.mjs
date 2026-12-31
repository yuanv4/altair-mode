import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import Ajv from 'ajv/dist/2019.js';
import { generateRecipeModule, generateConstrainedQueryModule, RECIPE_DEFINITIONS } from '../../dev/generate-query-module.mjs';
import { QUERY_SPEC_SCHEMA, queryIdentity, validateQuerySpec } from '../../src/query/index.mjs';
import { planRead } from '../../src/reading/reader.mjs';
import { QUERY_POLICY, QUERY_VERSION } from '../../src/reading/query-contract.mjs';
import { createRequest } from '../../src/request.mjs';
import { requestBody } from '../../src/request-body.mjs';
import { BUILD_ID } from '../../src/contract/wire.mjs';

const hash = 'a'.repeat(64);
test('generates real UE plugin sources for a new constrained expression with an audited resident binding', async () => {
  const spec = { version: 'ue427-cpp-query-v1', target: { type: 'UTexture2D', objectPath: '/Game/Textures/T.T' }, source: 'emit("area", target.GetSizeX() * target.GetSizeY());' };
  const generated = await generateConstrainedQueryModule({ spec, identity: { engine: 'test-only-unverified' } });
  try {
    assert.equal(path.dirname(generated.root), os.tmpdir());
    assert.equal(generated.queryHash, queryIdentity(spec));
    const source = await fs.readFile(path.join(generated.sourceDir, 'ConstrainedQuery.cpp'), 'utf8');
    for (const required of ['FindObject<UTexture2D>', 'TStrongObjectPtr<UTexture2D>', 'UTexture2D::StaticClass()', 'ObjectPathToPackageName', 'RF_NeedPostLoad', 'IsGarbageCollecting()', 'IsAsyncLoading()', 'querySpec', 'target.GetSizeX()', 'target.GetSizeY()', 'UE427QueryRun']) assert.ok(source.includes(required), required);
    assert.ok(source.includes(generated.queryHash));
    assert.ok(!source.includes(spec.target.objectPath));
    const encodedPath = Array.from(Buffer.from(spec.target.objectPath), byte => '"\\x' + byte.toString(16) + '"').join('');
    assert.ok(source.includes('ExpectedTargetPathUtf8 = std::string(' + encodedPath + ', ' + spec.target.objectPath.length + ')'));
    assert.ok(source.includes('UTF8_TO_TCHAR(ExpectedTargetPathUtf8.c_str())'));
    assert.doesNotMatch(source, /LoadObject<|StaticLoadObject|GetDefaultObject\(true\)/);
    const rules = await fs.readFile(path.join(generated.sourceDir, `${generated.moduleName}.Build.cs`), 'utf8');
    assert.ok(rules.includes('bEnableExceptions = true'));
    assert.ok(rules.includes('CppStandardVersion.Cpp17'));
    assert.ok(rules.includes('"CoreUObject"'));
    assert.equal(JSON.parse(await fs.readFile(generated.pluginPath, 'utf8')).Modules[0].LoadingPhase, 'None');
    const plan = JSON.parse(await fs.readFile(path.join(generated.root, 'query-build-plan.json'), 'utf8'));
    assert.equal(plan.recipeId, 'cpp.query');
    assert.equal(plan.approved, false);
    assert.equal(plan.verified, false);
    assert.equal(plan.sourceHash, generated.sourceHash);
    assert.equal(plan.policyHash, generated.policyHash);
    assert.ok(generated.uat.args.includes(`-Plugin=${generated.pluginPath}`));
  } finally { await generated.cleanup(); }
  await assert.rejects(fs.stat(generated.root), { code: 'ENOENT' });
});
test('constrained object paths reject unsafe literals before source generation', async () => {
  const validate = new Ajv().compile(QUERY_SPEC_SCHEMA);
  const spec = { version: 'ue427-cpp-query-v1', target: { type: 'UTexture2D', objectPath: '/Game/T.T' }, source: 'emit("x", target.GetSizeX());' };
  assert.ok(validate(spec));
  for (const path of ['Game/T.T', '/Game/T', '/Game/T.', '/Game/T.T ', '/Game/T.T\n', '/Game/T.\0T', '/Game/T.贴图',
    '/Game/\\T.T', '/Game/T.T");', "/Game/T.T'", '/Game/T.' + 'x'.repeat(4096)]) {
    spec.target.objectPath = path;
    assert.equal(validate(spec), false, JSON.stringify(path));
    assert.throws(() => validateQuerySpec(spec), /target\.objectPath/);
    await assert.rejects(generateConstrainedQueryModule({ spec }), /target\.objectPath/);
  }
});
test('custom UE generation rejects unapproved APIs and forged public binding', async () => {
  const spec = { version: 'ue427-cpp-query-v1', target: { type: 'UTexture2D' }, source: 'emit("x", target.UpdateResource());' };
  await assert.rejects(generateConstrainedQueryModule({ spec }), error => error.diagnostic?.code === 'unapproved_member');
  await assert.rejects(generateConstrainedQueryModule({ spec: { ...spec, binding: { audited: true } } }), /Unknown public query field/);
});
const families = [
  ['Properties', ['properties', 'texture.settings'], ['PropertyInspection'], 'InspectProperties'],
  ['BlueprintFull', ['blueprint', 'blueprint.graphs', 'blueprint.functions', 'blueprint.variables', 'widget.tree', 'widget.animations'],
    ['BlueprintReport', 'WidgetAnimationReport'], 'BuildBlueprintReport'],
  ['BlueprintDefaults', ['blueprint.defaults'], ['BlueprintDefaults'], 'InspectBlueprintDefaults'],
  ['Data', ['data.asset', 'data.rows'], ['DataInspection'], 'InspectDataAsset'],
  ['Material', ['material.graph', 'material.structure', 'material.overrides', 'material.local-overrides'], ['MaterialInspection'], 'InspectMaterialAsset'],
  ['Niagara', ['niagara.structure'], ['NiagaraInspection'], 'InspectNiagaraAsset'],
  ['World', ['world.actors'], ['WorldInspection'], 'InspectEditorWorld'],
];
test('the 17 native recipes have an explicit dispatch family', () => {
  assert.equal(Object.keys(RECIPE_DEFINITIONS).length, 17);
  assert.deepEqual(Object.keys(RECIPE_DEFINITIONS).sort(), families.flatMap(([, ids]) => ids).sort());
});
test('all 17 official recipes send explicit boolean parameters.load_if_needed=false while cpp.query stays independent', () => {
  const project = path.resolve('Fixture.uproject');
  const artifact = { path: path.resolve('fixture.dll'), sha256: hash, engine: '4.27.2|fixture', bridge: BUILD_ID, toolchain: 'fixture', policy: QUERY_POLICY };
  for (const [recipeId, def] of Object.entries(RECIPE_DEFINITIONS)) {
    const input = { project, session: 'fixture-session', target: '/Game/Fixture', recipe: recipeId, ...(recipeId === 'properties' ? { fields: ['SRGB'] } : {}) };
    const plan = planRead(input);
    const parameters = Object.fromEntries(Object.entries(plan.request).filter(([k, v]) => !['project', 'asset', 'session'].includes(k) && v !== undefined));
    const request = createRequest({
      operation: 'query', view: 'query', project, asset: input.target, session: input.session,
      query: { version: QUERY_VERSION, recipeId: plan.queryPlan.recipeId, queryHash: plan.queryPlan.queryHash, artifact },
      parameters,
    });
    const wire = requestBody(request);
    assert.strictEqual(wire.load_if_needed, false, `${recipeId}: top-level load_if_needed`);
    assert.strictEqual(wire.parameters.load_if_needed, false, `${recipeId}: parameters.load_if_needed`);
    assert.strictEqual(wire.parameters.operation, def.operation, `${recipeId}: parameters.operation`);
    assert.strictEqual(wire.parameters.view, def.view, `${recipeId}: parameters.view`);
  }
  const cppSpec = { version: QUERY_VERSION, target: { type: 'UTexture2D' }, source: 'emit("w", target.GetSizeX());' };
  const cppPlan = planRead({ project, session: 'fixture-session', target: '/Game/T_Fixture', query: cppSpec });
  const cppWire = requestBody(createRequest({
    operation: 'query', view: 'query', project, asset: '/Game/T_Fixture', session: 'fixture-session',
    query: { version: QUERY_VERSION, recipeId: 'cpp.query', queryHash: cppPlan.queryPlan.queryHash, artifact },
    parameters: { operation: 'cpp', view: 'query', querySpec: cppSpec },
  }));
  assert.strictEqual(cppWire.load_if_needed, false);
  assert.strictEqual(cppWire.parameters.load_if_needed, undefined);
});
for (const [recipeId, recipe] of Object.entries(RECIPE_DEFINITIONS)) {
  test(`generates actual isolated source module for ${recipeId}`, async () => {
    const generated = await generateRecipeModule({ recipeId, queryHash: hash });
    try {
      assert.equal(path.dirname(generated.root), os.tmpdir());
      assert.equal(JSON.parse(await fs.readFile(generated.pluginPath, 'utf8')).Modules[0].LoadingPhase, 'None');
      const names = await fs.readdir(generated.sourceDir);
      const [family, , collectors, entryPoint] = families.find(([, ids]) => ids.includes(recipeId));
      assert.equal(recipe.dispatch, `Dispatch${family}.cpp`);
      assert.deepEqual(recipe.sources, collectors);
      const closure = {
        'QueryRecipes/Source': ['RecipeRequest.h', 'RecipeEntry.cpp', 'RecipeDispatch.h', 'RecipeParameters.cpp',
          'RecipeSelectors.cpp', 'RecipeSelectors.h', 'AssetResolver.cpp', 'AssetResolver.h', recipe.dispatch,
          ...(family.startsWith('Blueprint') ? ['DispatchBlueprintCommon.h'] : []),
          ...collectors.flatMap(name => [name + '.cpp', name + '.h'])],
        Shared: ['BridgeUtils.h', 'PropertyReadTypes.h', 'ReflectedFields.cpp', 'ReflectedFields.h',
          'ReflectedValueWriter.cpp', 'ReflectedValueWriter.h', 'ReflectedValueTraversal.h'],
        'UE427EditorBridge/Source/UE427EditorBridge': ['ViewContract.cpp', 'ViewContract.h', 'ReceiptBuilder.cpp', 'ReceiptBuilder.h'],
      };
      assert.deepEqual(names.sort(), [...Object.values(closure).flat(), 'RecipeBinding.h',
        generated.moduleName + '.cpp', generated.moduleName + '.Build.cs'].sort());
      for (const [dir, files] of Object.entries(closure)) {
        for (const name of files) {
          assert.deepEqual(await fs.readFile(path.join(generated.sourceDir, name)),
            await fs.readFile(new URL(`../../native/${dir}/${name}`, import.meta.url)), name);
        }
      }
      const dispatch = await fs.readFile(path.join(generated.sourceDir, recipe.dispatch), 'utf8');
      assert.ok(dispatch.includes('FindViewContract(Request.Operation, Request.View, Contract)'));
      for (const [, , , fn] of families) assert.equal(dispatch.includes(fn + '('), fn === entryPoint, fn);
      assert.ok(!dispatch.includes('DispatchBlueprintEdit'));
      assert.ok(!dispatch.includes('void DispatchRequest'));
      const parameters = await fs.readFile(path.join(generated.sourceDir, 'RecipeParameters.cpp'), 'utf8');
      assert.doesNotMatch(dispatch + parameters, /edit_blueprint|edit_data_table|EditOperation|RequestGate|FValidatedRequest/);
      assert.match(dispatch, /DispatchRecipeRequest\(const FRecipeRequest&/);
      assert.ok(!dispatch.includes('static_mesh_inspection'));
      const binding = await fs.readFile(path.join(generated.sourceDir, 'RecipeBinding.h'), 'utf8');
      assert.ok(binding.includes(`TEXT("${recipeId}")`));
      assert.ok(binding.includes(`TEXT("${recipe.operation}")`));
      assert.ok(binding.includes(`TEXT("${recipe.view}")`));
      const entry = await fs.readFile(path.join(generated.sourceDir, 'RecipeEntry.cpp'), 'utf8');
      assert.ok(entry.includes('extern "C" __declspec(dllexport) int UE427QueryRun('));
      assert.ok(generated.uat.args.includes('-TargetPlatforms=Win64'));
      assert.ok(generated.uat.args.every(arg => !arg.includes('D:\\UE_GitHub')));
      assert.equal(JSON.parse(await fs.readFile(path.join(generated.root, 'query-build-plan.json'), 'utf8')).approved, false);
    } finally { await generated.cleanup(); }
    await assert.rejects(fs.stat(generated.root), { code: 'ENOENT' });
  });
}
test('rejects disabled or unknown recipes and unbound query identity before creating output', async () => {
  for (const recipeId of ['registry', 'registry.discovery', 'registry.subpaths', 'static_mesh', '../blueprint', 'other']) await assert.rejects(generateRecipeModule({ recipeId, queryHash: hash }), /Unknown or disabled/);
  await assert.rejects(generateRecipeModule({ recipeId: 'blueprint', queryHash: '../bad' }), /SHA256/);
});
test('optional fixture module carries original property behavior tests and UHT fixture into temporary plugin', async () => {
  const generated = await generateRecipeModule({ recipeId: 'properties', queryHash: hash, includeTests: true });
  try {
    assert.equal(await fs.readFile(path.join(generated.sourceDir, 'Tests', 'AssetResolverTests.cpp'), 'utf8'),
      await fs.readFile(new URL('../../native/QueryRecipes/Source/Tests/AssetResolverTests.cpp', import.meta.url), 'utf8'));
    assert.equal(await fs.readFile(path.join(generated.sourceDir, 'Tests', 'PropertyReadTests.cpp'), 'utf8'), await fs.readFile(new URL('../../native/QueryRecipes/Source/Tests/PropertyReadTests.cpp', import.meta.url), 'utf8'));
    assert.ok((await fs.readFile(path.join(generated.sourceDir, 'PropertyReadFixture.h'), 'utf8')).includes('PropertyReadFixture.generated.h'));
    assert.ok((await fs.readFile(path.join(generated.sourceDir, 'Tests', 'RecipeTestAdapter.cpp'), 'utf8')).includes('#if WITH_DEV_AUTOMATION_TESTS'));
  } finally { await generated.cleanup(); }
});
test('each generation owns a unique temporary plugin', async () => {
  const a = await generateRecipeModule({ recipeId: 'properties', queryHash: hash });
  const b = await generateRecipeModule({ recipeId: 'properties', queryHash: hash });
  try { assert.notEqual(a.root, b.root); } finally { await a.cleanup(); await b.cleanup(); }
});
test('recipe fixture adapters and collectors have a closed set of local headers without the kernel gate', async () => {
  const local = new Set();
  for (const root of ['Shared', 'UE427EditorBridge/Source/UE427EditorBridge', 'QueryRecipes/Source']) {
    for (const name of await fs.readdir(new URL(`../../native/${root}/`, import.meta.url))) local.add(name);
  }
  for (const recipeId of ['properties', 'world.actors', 'data.rows', 'widget.tree']) {
    const generated = await generateRecipeModule({ recipeId, queryHash: hash, includeTests: true });
    try {
      const names = await fs.readdir(generated.sourceDir, { recursive: true });
      const rules = await fs.readFile(path.join(generated.sourceDir, generated.moduleName + '.Build.cs'), 'utf8');
      assert.ok(rules.includes('PrivateIncludePaths.Add(ModuleDirectory)'));
      assert.ok(names.includes('RecipeRequest.h'));
      assert.ok(!names.includes('RequestGate.h'));
      for (const file of names.filter(name => /\.(?:cpp|h)$/.test(name))) {
        const source = await fs.readFile(path.join(generated.sourceDir, file), 'utf8');
        assert.doesNotMatch(source, /RequestGate\.h|FValidatedRequest/, file);
        for (const [, header] of source.matchAll(/^#include "([^/"]+\.h)"/gm)) {
          if (local.has(header)) assert.ok(names.includes(header), file + ' needs ' + header);
        }
      }
    } finally { await generated.cleanup(); }
  }
});
test('generic bridge has no domain acquisition implementation or live legacy branch', async () => {
  const base = new URL('../../native/UE427EditorBridge/Source/UE427EditorBridge/', import.meta.url);
  const names = await fs.readdir(base);
  for (const name of ['AssetResolver', 'AssetResolverTests', 'BlueprintReport', 'BlueprintDefaults', 'WidgetAnimationReport', 'DataInspection', 'PropertyInspection', 'MaterialInspection', 'NiagaraInspection', 'WorldInspection', 'RegistryInspection', 'RegistryDiscovery', 'StaticMeshInspection']) assert.ok(!names.includes(`${name}.cpp`), name);
  const dispatcher = await fs.readFile(new URL('Dispatcher.cpp', base), 'utf8');
  assert.ok(dispatcher.includes('ExecuteQuery(Request, Receipt)'));
  assert.doesNotMatch(dispatcher, /Inspect(?:Niagara|Material|Data|Properties|EditorWorld)|BuildBlueprintReport|InspectBlueprintDefaults/);
  assert.doesNotMatch(dispatcher, /#include "(?:BlueprintReport|NiagaraInspection|MaterialInspection|PropertyInspection|WorldInspection)\.h"/);
  const gate = await fs.readFile(new URL('RequestGate.cpp', base), 'utf8');
  assert.ok(gate.includes('legacy_read_operation_disabled'));
  const host = await fs.readFile(new URL('QueryHost.cpp', base), 'utf8');
  for (const guard of ['query_trust_not_configured', 'query_manifest_untrusted', 'query_artifact_hash_mismatch', 'query_runtime_identity_mismatch', 'query_result_identity_mismatch', 'query_result_contract_mismatch', 'query_budget_exhausted', 'query_cancelled']) assert.ok(host.includes(guard), guard);
});
