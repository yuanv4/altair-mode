#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "AssetResolver.h"
#include "DataInspection.h"

void DispatchRecipeRequest(const FRecipeRequest& Request, FReceiptBuilder& Receipt)
{
    FViewContract Contract;
    if (!FindViewContract(Request.Operation, Request.View, Contract))
    {
        Receipt.Fail(TEXT("invalid_recipe_contract"));
        return;
    }
    Receipt.SetEnvelope(Contract, Request.View);
    FResolvedAsset Resolved = ResolveAsset(ObjectPathForPackage(Request.Asset), Request.bLoadIfNeeded);
    WriteResidency(Receipt.Get(), Resolved);
    if (!Resolved.ErrorCode.IsEmpty())
    {
        Receipt.Fail(Resolved.ErrorCode, TEXT("unsupported"));
        return;
    }
    bool bPartial = false;
    FString Error;
    if (InspectDataAsset(Resolved, Request.PropertyNames, Request.RowNames, Receipt.Get(), bPartial, Error))
    {
        Receipt.CompleteEnvelope(Contract, true);
        Receipt.SetStatus(TEXT("ok"));
    }
    else
    {
        Receipt.Fail(Error, TEXT("unsupported"));
    }
}
