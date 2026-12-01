export type Sha = string & { readonly __brand: "Sha" };
export type BranchRef = string & { readonly __brand: "BranchRef" };
export type PrNumber = number & { readonly __brand: "PrNumber" };

export const asSha = (value: string): Sha => value as Sha;
export const asBranchRef = (value: string): BranchRef => value as BranchRef;
export const asPrNumber = (value: number): PrNumber => value as PrNumber;
