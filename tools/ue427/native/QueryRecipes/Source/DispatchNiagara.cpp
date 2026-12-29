#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "AssetResolver.h"
#include "NiagaraInspection.h"
#include "ReflectedFields.h"

void DispatchRecipeRequest(const FRecipeRequest& Request, FReceiptBuilder& Receipt)
{
    FViewContract Contract;
    if (!FindViewContract(Request.Operation, Request.View, Contract))
    {
        Receipt.Fail(TEXT("invalid_recipe_contract"));
        return;
    }
    Receipt.SetEnvelope(Contract, Request.View);
    ReflectedFields::EchoFieldSets(Request.FieldSets, Receipt.Get());
    if (!IsNiagaraAvailable())
    {
        Receipt.Fail(TEXT("niagara_unavailable"), TEXT("unsupported"));
        return;
    }
    FResolvedAsset Resolved = ResolveAsset(ObjectPathForPackage(Request.Asset), Request.bLoadIfNeeded);
    WriteResidency(Receipt.Get(), Resolved);
    if (!Resolved.ErrorCode.IsEmpty())
    {
        Receipt.Fail(Resolved.ErrorCode, TEXT("unsupported"));
        return;
    }
    bool bPartial = false;
    FString Error;
    if (InspectNiagaraAsset(Resolved, Request.NiagaraSections, Request.NiagaraObjectPaths, Request.FieldSets, Receipt.Get(), bPartial, Error))
    {
        Receipt.CompleteEnvelope(Contract, !bPartial);
        Receipt.SetStatus(TEXT("ok"));
    }
    else
    {
        Receipt.Fail(Error, TEXT("unsupported"));
    }
}
