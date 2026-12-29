#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "AssetResolver.h"
#include "PropertyInspection.h"

void DispatchRecipeRequest(const FRecipeRequest& Request, FReceiptBuilder& Receipt)
{
    FViewContract Contract;
    if (!FindViewContract(Request.Operation, Request.View, Contract))
    {
        Receipt.Fail(TEXT("invalid_recipe_contract"));
        return;
    }
    Receipt.SetEnvelope(Contract, Request.View);
    if (Request.bLoadIfNeeded) { Receipt.Fail(TEXT("property_read_never_loads_assets")); return; }
    const FResolvedAsset Resolved = ResolveAsset(ObjectPathForPackage(Request.Asset), false);
    WriteResidency(Receipt.Get(), Resolved);
    if (!Resolved.ErrorCode.IsEmpty()) { Receipt.Fail(Resolved.ErrorCode, TEXT("unsupported")); return; }
    bool bComplete = false;
    FString Error;
    if (!InspectProperties(Request, Resolved, Receipt.Get(), bComplete, Error))
    { Receipt.Fail(Error, Error == TEXT("blueprint_compiling") || Error == TEXT("target_not_ready") ? TEXT("busy") : TEXT("unsupported")); return; }
    Receipt.CompleteEnvelope(Contract, bComplete);
    Receipt.SetStatus(TEXT("ok"));
}
