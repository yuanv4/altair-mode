#include "RecipeDispatch.h"
#include "ReceiptBuilder.h"
#include "DispatchBlueprintCommon.h"
#include "BlueprintReport.h"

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
    bool bPartial = false;
    if (BuildBlueprintReport(BP, Receipt.Get(), Request.View, Request.MemberNames, bPartial, Error))
    {
        Receipt.CompleteEnvelope(Contract, true);
        Receipt.SetStatus(TEXT("ok"));
    }
    else
    {
        Receipt.Fail(Error, TEXT("unsupported"));
    }
}
