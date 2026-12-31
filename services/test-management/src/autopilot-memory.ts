import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AutopilotJob } from "@testpilot/detect";
import type { Scope } from "./autopilot-scope.js";

/** A tab is resumed by matching its hash against fresh, safe navigation locators. */
export type PageRef = {
  path: string;
  tabKey?: string;
  /** Ordered hashes of the preceding switches. Omitted for legacy single tabs. */
  parents?: string[];
};

export type LearnedPage = PageRef & {
  fingerprint: string;
  controls: string[];
  missing?: string[];
  /** Hash outgoing destinations so a lost menu entry is visible even when direct URLs still pass. */
  navigation?: string[];
  /** Controls visible before the switch cannot be new child destinations. */
  inherited?: string[];
  missingNavigation?: string[];
  unverified?: boolean;
  /** A client action stopped by the guard may leave only a shell or an error banner. */
  blocked?: boolean;
  /** After a redirect or a SPA switch, path is the starting point, not the view. */
  route?: string;
};

export type Memory = {
  version: 1;
  pages: Record<string, LearnedPage>;
  pending: PageRef[];
  overflow?: boolean;
  advice: Record<string, string>;
  lastJob?: AutopilotJob;
};

export function knownPages(memory: Memory): number {
  return Object.values(memory.pages).filter(page => page.fingerprint !== "unchanged").length;
}

function memoryPath(root: string, scope: Scope) {
  return join(root, "autopilot", scope.key + ".json");
}

/** Kept outside expiring evidence sessions. Only store structural hashes and result references. */
export async function loadMemory(root: string, scope: Scope): Promise<Memory> {
  const empty: Memory = { version: 1, pages: {}, pending: [], advice: {} };
  try {
    const saved = JSON.parse(await readFile(memoryPath(root, scope), "utf8")) as Memory;
    if (saved?.version !== 1 || !saved.pages || !saved.advice || !Array.isArray(saved.pending)) throw new Error();
    return saved;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw new Error("无法读取该环境的学习记录，请检查 data/autopilot 目录");
  }
}

export async function saveMemory(root: string, scope: Scope, memory: Memory): Promise<void> {
  await mkdir(join(root, "autopilot"), { recursive: true });
  const dest = memoryPath(root, scope);
  const tmp = dest + "." + randomUUID() + ".tmp";
  await writeFile(tmp, JSON.stringify(memory, null, 2), { mode: 0o600 });
  await rename(tmp, dest);
}
