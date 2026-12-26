// Links, as far as the system lets this user make them.

import { symlinkSync } from "node:fs";
import type { TestContext } from "vitest";

export const WINDOWS = process.platform === "win32";

/** A link to a folder. Everybody may make one, on Windows as a junction. For the program it is a link like any other. */
export const linkToFolder = (folder: string, path: string): void => symlinkSync(folder, path, "junction");

/**
 * A symbolic link to a file. Windows lets only an administrator make one, and everybody else if Developer Mode is on. Where it refuses, the test can't be done:
 * it is skipped, and its report says why.
 */
export function linkToFile(test: TestContext, file: string, path: string): void {
  try {
    symlinkSync(file, path, "file");
  } catch (e) {
    if (WINDOWS && (e as NodeJS.ErrnoException).code === "EPERM") test.skip("Windows lets this user make no symbolic link to a file: that takes an administrator, or Developer Mode");
    throw e;
  }
}
