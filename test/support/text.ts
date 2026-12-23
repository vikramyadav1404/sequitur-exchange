// A text file of this repository with "\n" line ends: Git on Windows checks text files out with "\r\n".

import { readFileSync } from "node:fs";

export const readText = (file: string): string => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
