import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { cppString } from '../src/query/compiler.mjs';
import { APPROVED_UE_POLICY, validateQuerySpec, generateQueryModule as compileQueryModule, queryIdentity } from '../src/query/index.mjs';

const ueRoot = fileURLToPath(new URL('../', import.meta.url));
const def = (operation, view, dispatch, sources, headers = []) =>
  Object.freeze({ operation, view, dispatch, sources: Object.freeze(sources), headers: Object.freeze(headers) });

const properties = def('read', 'properties', 'DispatchProperties.cpp', ['PropertyInspection']);
const blueprint = view => def('inspect', view, 'DispatchBlueprintFull.cpp', ['BlueprintReport', 'WidgetAnimationReport'], ['DispatchBlueprintCommon.h']);
const full = blueprint('full');
const data = def('inspect', 'data', 'DispatchData.cpp', ['DataInspection']);
const material = def('inspect', 'material', 'DispatchMaterial.cpp', ['MaterialInspection']);
export const RECIPE_DEFINITIONS = Object.freeze({
  properties,
  'texture.settings': properties,
  blueprint: full,
  'blueprint.graphs': full,
  'blueprint.functions': blueprint('functions'),
  'blueprint.variables': full,
  'blueprint.defaults': def('inspect', 'defaults', 'DispatchBlueprintDefaults.cpp', ['BlueprintDefaults'], ['DispatchBlueprintCommon.h']),
  'data.asset': data,
  'data.rows': data,
  'material.graph': material,
  'material.structure': material,
  'material.overrides': material,
  'material.local-overrides': material,
  'niagara.structure': def('inspect_niagara', 'full', 'DispatchNiagara.cpp', ['NiagaraInspection']),
  'widget.tree': full,
  'widget.animations': full,
  'world.actors': def('inspect', 'world', 'DispatchWorld.cpp', ['WorldInspection']),
});
const recipeSupport = ['AssetResolver.h', 'AssetResolver.cpp', 'RecipeRequest.h', 'RecipeParameters.cpp',
  'RecipeDispatch.h', 'RecipeEntry.cpp', 'RecipeSelectors.h', 'RecipeSelectors.cpp'];
const shared = ['BridgeUtils.h', 'ReflectedFields.h', 'ReflectedFields.cpp', 'ReflectedValueWriter.h', 'ReflectedValueWriter.cpp', 'ReflectedValueTraversal.h', 'PropertyReadTypes.h'];
const bridgeSupport = ['ReceiptBuilder.h', 'ReceiptBuilder.cpp', 'ViewContract.h', 'ViewContract.cpp'];
const modules = ['Core', 'CoreUObject', 'Engine', 'UnrealEd', 'Slate', 'SlateCore', 'UMG', 'UMGEditor', 'MovieScene', 'MovieSceneTracks', 'BlueprintGraph', 'Json', 'Projects'];

async function moduleDirectory(queryHash, hostParent, prefix) {
  const root = await fs.mkdtemp(hostParent ? path.join(hostParent, 'q-') : path.join(os.tmpdir(), prefix));
  const moduleName = `UE427Query_${queryHash.slice(0, 20)}`;
  const pluginRoot = path.join(root, hostParent ? 'Plugins' : '', moduleName);
  const sourceDir = path.join(pluginRoot, 'Source', moduleName);
  const cleanup = () => fs.rm(root, { recursive: true, force: true });
  return { root, moduleName, pluginRoot, sourceDir, cleanup };
}

export async function generateRecipeModule({ recipeId, queryHash, identity = {}, includeTests = false, hostParent } = {}) {
  const recipe = RECIPE_DEFINITIONS[recipeId];
  if (typeof recipeId !== 'string' || !Object.hasOwn(RECIPE_DEFINITIONS, recipeId)) throw new TypeError('Unknown or disabled native recipe');
  if (!/^[a-f0-9]{64}$/.test(queryHash ?? '')) throw new TypeError('queryHash must be lowercase SHA256');
  const { root, moduleName, pluginRoot, sourceDir, cleanup } = await moduleDirectory(queryHash, hostParent, 'ue427-query-module-');
  try {
    await fs.mkdir(sourceDir, { recursive: true });
    const bridge = path.join(ueRoot, 'native/UE427EditorBridge/Source/UE427EditorBridge');
    const sources = path.join(ueRoot, 'native/QueryRecipes/Source');
    for (const name of shared) await fs.copyFile(path.join(ueRoot, 'native/Shared', name), path.join(sourceDir, name));
    for (const name of bridgeSupport) await fs.copyFile(path.join(bridge, name), path.join(sourceDir, name));
    const collectors = recipe.sources.flatMap(name => [name + '.cpp', name + '.h']);
    for (const name of [...recipeSupport, recipe.dispatch, ...recipe.headers, ...collectors]) {
      await fs.copyFile(path.join(sources, name), path.join(sourceDir, name));
    }
    await fs.writeFile(path.join(sourceDir, 'RecipeBinding.h'), `#pragma once\n#define UE427_RECIPE_ID TEXT(${JSON.stringify(recipeId)})\n#define UE427_RECIPE_OPERATION TEXT(${JSON.stringify(recipe.operation)})\n#define UE427_RECIPE_VIEW TEXT(${JSON.stringify(recipe.view)})\n#define UE427_QUERY_HASH TEXT(${JSON.stringify(queryHash)})\n`);
    await fs.writeFile(path.join(sourceDir, `${moduleName}.cpp`), `#include "Modules/ModuleManager.h"\nIMPLEMENT_MODULE(FDefaultModuleImpl, ${moduleName})\n`);
    await fs.writeFile(path.join(sourceDir, `${moduleName}.Build.cs`), `using UnrealBuildTool;\npublic class ${moduleName} : ModuleRules { public ${moduleName}(ReadOnlyTargetRules Target) : base(Target) { PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs; bUseUnity = false; PrivateIncludePaths.Add(ModuleDirectory); PrivateDependencyModuleNames.AddRange(new string[] { ${modules.map(n => JSON.stringify(n)).join(', ')} }); } }\n`);
    if (includeTests) {
      const fixtures = recipe.view === 'properties' ? ['PropertyReadTests.cpp'] : recipe.view === 'data' ? ['DataSchemaIdentityTests.cpp'] : recipe.view === 'world' ? ['WorldInspectionTests.cpp', 'WorldFlagsTests.cpp', 'WorldAsyncLoadingTests.cpp'] : recipe.sources.includes('BlueprintReport') ? ['WidgetAnimationReportTests.cpp'] : [];
      const fixtureDir = path.join(sourceDir, 'Tests');
      await fs.mkdir(fixtureDir);
      for (const fixture of ['AssetResolverTests.cpp', ...fixtures]) await fs.copyFile(path.join(sources, 'Tests', fixture), path.join(fixtureDir, fixture));
      if (recipe.view === 'properties') await fs.copyFile(path.join(sources, 'Tests', 'PropertyReadFixture.h'), path.join(sourceDir, 'PropertyReadFixture.h'));
      await fs.writeFile(path.join(sourceDir, 'Dispatcher.h'), '#pragma once\n#include "RecipeDispatch.h"\nvoid DispatchRequest(const FRecipeRequest&, FReceiptBuilder&);\n');
      await fs.writeFile(path.join(fixtureDir, 'RecipeTestAdapter.cpp'), '#if WITH_DEV_AUTOMATION_TESTS\n#include "RecipeRequest.h"\n#include "RecipeDispatch.h"\nvoid DispatchRequest(const FRecipeRequest& Request, FReceiptBuilder& Receipt) { DispatchRecipeRequest(Request, Receipt); }\n#endif\n');
    }
    const pluginPath = path.join(pluginRoot, `${moduleName}.uplugin`);
    await fs.writeFile(pluginPath, JSON.stringify({ FileVersion: 3, Version: 1, VersionName: '1', FriendlyName: recipeId, CanContainContent: false, Modules: [{ Name: moduleName, Type: 'Editor', LoadingPhase: 'None' }] }, null, 2));
    await fs.writeFile(path.join(root, 'query-build-plan.json'), JSON.stringify({ version: 'ue427-cpp-query-v1', recipeId, queryHash, identity, approved: false, note: 'Generation is not compilation or policy approval.' }, null, 2));
    return { root, pluginPath, sourceDir, moduleName, uat: { command: 'RunUAT.bat', args: ['BuildPlugin', `-Plugin=${pluginPath}`, `-Package=${path.join(root, 'Package')}`, '-TargetPlatforms=Win64', '-VS2019'] }, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
export const generateQueryModule = generateRecipeModule;

export async function generateConstrainedQueryModule({ spec, identity = {}, hostParent } = {}) {
  validateQuerySpec(spec);
  const queryHash = queryIdentity(spec);
  const objectPath = spec.target.objectPath ?? '';
  const binding = {
    preamble: `#include "CoreMinimal.h"
#include "Json.h"
#include "Engine/Texture2D.h"
#include "Containers/StringConv.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Misc/PackageName.h"
#include "UObject/UObjectGlobals.h"
#include "UObject/StrongObjectPtr.h"
#include "UObject/Package.h"
#include "UObject/GarbageCollection.h"
#include "Editor.h"
`,
    targetBinding: `
    if (!IsInGameThread() || IsGarbageCollecting() || GIsSavingPackage || IsLoading() || IsAsyncLoading() || (GEditor && GEditor->PlayWorld)) throw std::runtime_error("editor_busy");
    FUTF8ToTCHAR Decoded(inputUtf8, static_cast<int32>(inputBytes));
    TSharedPtr<FJsonObject> Envelope;
    if (!FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(FString(Decoded.Length(), Decoded.Get())), Envelope) || !Envelope.IsValid()) throw std::runtime_error("invalid_input");
    const TSharedPtr<FJsonObject>* Query = nullptr;
    const TSharedPtr<FJsonObject>* Parameters = nullptr;
    const TSharedPtr<FJsonObject>* QuerySpec = nullptr;
    const TSharedPtr<FJsonObject>* TargetSpec = nullptr;
    FString Asset, Hash, RecipeId, Type, TargetPath;
    if (!Envelope->TryGetStringField(TEXT("asset"), Asset) || !FPackageName::IsValidLongPackageName(Asset) ||
        !Envelope->TryGetObjectField(TEXT("query"), Query) || !Query ||
        !(*Query)->TryGetStringField(TEXT("queryHash"), Hash) || Hash != TEXT(${JSON.stringify(queryHash)}) ||
        !(*Query)->TryGetStringField(TEXT("recipeId"), RecipeId) || RecipeId != TEXT("cpp.query") ||
        !Envelope->TryGetObjectField(TEXT("parameters"), Parameters) || !Parameters ||
        !(*Parameters)->TryGetObjectField(TEXT("querySpec"), QuerySpec) || !QuerySpec ||
        !(*QuerySpec)->TryGetObjectField(TEXT("target"), TargetSpec) || !TargetSpec ||
        !(*TargetSpec)->TryGetStringField(TEXT("type"), Type) || Type != TEXT("UTexture2D")) throw std::runtime_error("target_binding_mismatch");
    (*TargetSpec)->TryGetStringField(TEXT("objectPath"), TargetPath);
    const std::string ExpectedTargetPathUtf8 = ${cppString(objectPath)};
    const FString ExpectedTargetPath(UTF8_TO_TCHAR(ExpectedTargetPathUtf8.c_str()));
    if (TargetPath != ExpectedTargetPath) throw std::runtime_error("target_path_mismatch");
    if (TargetPath.IsEmpty()) TargetPath = Asset + TEXT(".") + FPackageName::GetShortName(Asset);
    if (FPackageName::ObjectPathToPackageName(TargetPath) != Asset) throw std::runtime_error("target_package_mismatch");
    UTexture2D* Resident = FindObject<UTexture2D>(nullptr, *TargetPath);
    const EObjectFlags UnsafeFlags = RF_NeedLoad | RF_NeedPostLoad | RF_NeedPostLoadSubobjects | RF_BeginDestroyed | RF_FinishDestroyed;
    if (!IsValid(Resident) || Resident->HasAnyFlags(UnsafeFlags) || !IsValid(Resident->GetClass()) ||
        Resident->GetClass()->HasAnyFlags(UnsafeFlags) || Resident->GetClass() != UTexture2D::StaticClass() ||
        Resident->GetOutermost()->GetName() != Asset) throw std::runtime_error("target_not_resident_or_ready");
    TStrongObjectPtr<UTexture2D> Lifetime(Resident);
    const UTexture2D& target = *Lifetime.Get();
`,
  };
  const generated = compileQueryModule(spec, { policy: APPROVED_UE_POLICY, binding });
  const { root, moduleName, pluginRoot, sourceDir, cleanup } = await moduleDirectory(queryHash, hostParent, 'ue427-cpp-query-module-');
  try {
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'ConstrainedQuery.cpp'), generated.source);
    await fs.writeFile(path.join(sourceDir, `${moduleName}.cpp`), `#include "Modules/ModuleManager.h"\nIMPLEMENT_MODULE(FDefaultModuleImpl, ${moduleName})\n`);
    await fs.writeFile(path.join(sourceDir, `${moduleName}.Build.cs`), `using UnrealBuildTool;\npublic class ${moduleName} : ModuleRules { public ${moduleName}(ReadOnlyTargetRules Target) : base(Target) { PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs; bUseUnity = false; bEnableExceptions = true; CppStandard = CppStandardVersion.Cpp17; PrivateDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "UnrealEd", "Json" }); } }\n`);
    const pluginPath = path.join(pluginRoot, `${moduleName}.uplugin`);
    await fs.writeFile(pluginPath, JSON.stringify({ FileVersion: 3, Version: 1, VersionName: '1', FriendlyName: 'Constrained C++ query', CanContainContent: false, Modules: [{ Name: moduleName, Type: 'Editor', LoadingPhase: 'None' }] }, null, 2));
    await fs.writeFile(path.join(root, 'query-build-plan.json'), JSON.stringify({ version: generated.version, recipeId: 'cpp.query', queryHash, sourceHash: generated.sourceHash, policyHash: generated.policyHash, policy: APPROVED_UE_POLICY.id, identity, approved: false, verified: false, note: 'Source generation only. Native compilation and execution are separate authorization boundaries.' }, null, 2));
    return { ...generated, root, pluginPath, sourceDir, moduleName, uat: { command: 'RunUAT.bat', args: ['BuildPlugin', `-Plugin=${pluginPath}`, `-Package=${path.join(root, 'Package')}`, '-TargetPlatforms=Win64', '-VS2019'] }, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
