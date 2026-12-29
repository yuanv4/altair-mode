#pragma once

#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "AssetResolver.h"
#include "BridgeUtils.h"
#include "Engine/Blueprint.h"
#include "UObject/Package.h"
#include "UObject/UObjectGlobals.h"

inline UBlueprint* BeginBlueprintInspection(const FRecipeRequest& Request, const FViewContract& Contract, FReceiptBuilder& Receipt)
{
    const FString ObjectPathName = ObjectPathForPackage(Request.Asset);
    FResolvedAsset Resolved;
    Resolved.bLoadIfNeeded = Request.bLoadIfNeeded;
    UBlueprint* BP = FindObject<UBlueprint>(nullptr, *ObjectPathName);
    Resolved.bWasLoaded = BP != nullptr;
    Resolved.Asset = BP;
    if (!BP) Resolved.ErrorCode = Request.bLoadIfNeeded
        ? TEXT("asset_loading_disabled_pending_registry_synchronization") : TEXT("asset_not_loaded");
    WriteResidency(Receipt.Get(), Resolved);
    if (!Resolved.ErrorCode.IsEmpty())
    {
        Receipt.Fail(Resolved.ErrorCode);
        return nullptr;
    }
    if (BP->bBeingCompiled)
    {
        Receipt.Fail(TEXT("blueprint_compiling"), TEXT("busy"));
        return nullptr;
    }
    const TSharedRef<FJsonObject> Out = Receipt.Get();
    Out->SetStringField(TEXT("asset"), ObjectPath(BP));
    Out->SetStringField(TEXT("asset_class"), ObjectPath(BP->GetClass()));
    Out->SetNumberField(TEXT("blueprint_type"), static_cast<int32>(BP->BlueprintType));
    Out->SetStringField(TEXT("parent_class"), ObjectPath(BP->ParentClass));
    Out->SetBoolField(TEXT("dirty"), BP->GetOutermost()->IsDirty());
    Receipt.SetEnvelope(Contract, Request.View);
    return BP;
}
