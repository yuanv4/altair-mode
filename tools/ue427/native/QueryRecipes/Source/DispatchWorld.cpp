#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "WorldInspection.h"

void DispatchRecipeRequest(const FRecipeRequest& Request, FReceiptBuilder& Receipt)
{
    FViewContract Contract;
    if (!FindViewContract(Request.Operation, Request.View, Contract))
    {
        Receipt.Fail(TEXT("invalid_recipe_contract"));
        return;
    }
    Receipt.SetEnvelope(Contract, Request.View);
    Receipt.Get()->SetStringField(TEXT("asset"), Request.Asset);
    FString Error;
    if (InspectEditorWorld(Request.Asset, Receipt.Get(), Error))
    {
        Receipt.Get()->SetStringField(TEXT("asset_kind"), TEXT("editor_world"));
        Receipt.CompleteEnvelope(Contract, true);
        Receipt.SetStatus(TEXT("ok"));
    }
    else
    {
        Receipt.Fail(Error, TEXT("unsupported"));
    }
}
