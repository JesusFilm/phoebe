import { statSync } from "node:fs";

/** Where the Dockerfile creates it. */
export const MINT_DROP_DIR = "/run/phoebe-mint";

/** What the doctor check reads about the drop. */
export type MintDropFacts = {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  ownedByRoot: boolean;
};

/** Look at the drop. Injectable `stat` so a test never needs root. */
export function inspectMintDrop(
  stat: (path: string) => { isDirectory: () => boolean; uid: number } = statSync,
  path: string = MINT_DROP_DIR,
): MintDropFacts {
  try {
    const info = stat(path);
    return { path, exists: true, isDirectory: info.isDirectory(), ownedByRoot: info.uid === 0 };
  } catch {
    return { path, exists: false, isDirectory: false, ownedByRoot: false };
  }
}
