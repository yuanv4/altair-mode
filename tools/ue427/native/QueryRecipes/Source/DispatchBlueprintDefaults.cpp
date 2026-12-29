#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "DispatchBlueprintCommon.h"
#include "BlueprintDefaults.h"

void DispatchRecipeRequest(const FRecipeRequest& Request, FReceiptBuilder& Receipt)
{
    FViewContract Contract;
    if (!FindViewContract(Request.Operation, Request.View, Contract))
    {
        Receipt.Fail(TEXT("invalid_recipe_contract"));
        return;
    }
    UBlueprint* BP = BeginBlueprintInspection(Request, Contract, Receipt);
    if (!BP) return;

    FString Error;
    if (InspectBlueprintDefaults(BP, Receipt.Get(), Request.PropertyNames, Error))
    {
        Receipt.CompleteEnvelope(Contract, true);
        Receipt.SetStatus(TEXT("ok"));
    }
    else
    {
        Receipt.Fail(Error, TEXT("unsupported"));
    }
}
