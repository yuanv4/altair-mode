#pragma once
#include "RecipeRequest.h"
#include "Misc/PackageName.h"

inline FString ObjectPathForPackage(const FString& Asset)
{
    return Asset + TEXT(".") + FPackageName::GetShortName(Asset);
}

class FReceiptBuilder;
void DispatchRecipeRequest(const FRecipeRequest&, FReceiptBuilder&);
