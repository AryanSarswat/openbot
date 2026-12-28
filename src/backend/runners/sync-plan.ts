import type { RunnerFileEntry } from "@openbot/contracts/team-protocol/runner-v1";
import type { FolderListing } from "./sync-folder";

export type SyncBase = ReadonlyMap<string, string>;

export type SyncStep =
  | {
      readonly kind: "copy";
      readonly to: "home" | "runner";
      readonly file: RunnerFileEntry;
      readonly over: string | null;
    }
  | { readonly kind: "remove"; readonly at: "home" | "runner"; readonly path: string; readonly hash: string }
  | { readonly kind: "conflict"; readonly home: RunnerFileEntry; readonly runner: RunnerFileEntry }
  | { readonly kind: "keep-home"; readonly home: RunnerFileEntry | null; readonly runner: RunnerFileEntry | null };

export interface SyncPlan {
  readonly same: ReadonlyMap<string, string>;
  readonly forgotten: readonly string[];
  readonly steps: readonly SyncStep[];
}

interface SyncPlanInput {
  readonly home: FolderListing;
  readonly runner: FolderListing;
  readonly base: SyncBase;
  readonly repositories: boolean;
}

type Files = ReadonlyMap<string, RunnerFileEntry>;

function byPath(files: readonly RunnerFileEntry[]): Files {
  return new Map(files.map((file) => [file.path, file]));
}

function repositoryOf(path: string): string | null {
  const parts = path.split("/");
  const index = parts.indexOf(".git");
  return index === -1 ? null : parts.slice(0, index + 1).join("/");
}

function skippedTest(skipped: readonly string[]): (path: string) => boolean {
  const places = new Set(skipped);
  return (path) => {
    if (places.size === 0) return false;
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
      if (places.has(path.slice(0, end))) return true;
    return false;
  };
}

function changedPaths(files: Files, base: SyncBase, paths: readonly string[]): boolean {
  return paths.some((path) => files.get(path)?.hash !== base.get(path));
}

function repositoryLocked(home: Files, runner: Files, paths: readonly string[]): boolean {
  return paths.some((path) => path.endsWith(".lock") && (home.has(path) || runner.has(path)));
}

export function planSync(input: SyncPlanInput): SyncPlan {
  const home = byPath(input.home.files);
  const runner = byPath(input.runner.files);
  const base: SyncBase = home.size === 0 || runner.size === 0 ? new Map() : input.base;
  const skippedAtHome = skippedTest(input.home.skipped);
  const skippedAtRunner = skippedTest(input.runner.skipped);
  const same = new Map<string, string>();
  const forgotten: string[] = [];
  const steps: SyncStep[] = [];
  const repositories = new Map<string, string[]>();

  for (const path of new Set([...home.keys(), ...runner.keys(), ...base.keys()])) {
    if (skippedAtHome(path) || skippedAtRunner(path)) continue;
    const repository = repositoryOf(path);
    if (repository !== null) {
      const paths = repositories.get(repository);
      if (paths) paths.push(path);
      else repositories.set(repository, [path]);
      continue;
    }
    planFile(path, home.get(path), runner.get(path), base.get(path));
  }

  if (input.repositories)
    for (const paths of repositories.values()) {
      if (repositoryLocked(home, runner, paths)) continue;
      planRepository(paths.sort(repositoryOrder));
    }

  function planFile(
    path: string,
    atHome: RunnerFileEntry | undefined,
    atRunner: RunnerFileEntry | undefined,
    before: string | undefined,
  ): void {
    if (atHome?.hash === atRunner?.hash) {
      if (atHome) same.set(path, atHome.hash);
      else forgotten.push(path);
    } else if (atRunner?.hash === before) copyOrRemove(path, "runner", atHome, atRunner);
    else if (atHome?.hash === before) copyOrRemove(path, "home", atRunner, atHome);
    else if (atHome && atRunner) steps.push({ kind: "conflict", home: atHome, runner: atRunner });
    else if (atHome) copyOrRemove(path, "runner", atHome, undefined);
    else copyOrRemove(path, "home", atRunner, undefined);
  }

  function copyOrRemove(
    path: string,
    to: "home" | "runner",
    source: RunnerFileEntry | undefined,
    replaced: RunnerFileEntry | undefined,
  ): void {
    if (source) steps.push({ kind: "copy", to, file: source, over: replaced?.hash ?? null });
    else if (replaced) steps.push({ kind: "remove", at: to, path, hash: replaced.hash });
  }

  function planRepository(paths: readonly string[]): void {
    const homeChanged = changedPaths(home, base, paths);
    const runnerChanged = changedPaths(runner, base, paths);
    const bothSides = paths.some((path) => home.has(path)) && paths.some((path) => runner.has(path));
    const conflict = homeChanged && runnerChanged && bothSides;
    for (const path of paths) {
      const atHome = home.get(path);
      const atRunner = runner.get(path);
      if (atHome?.hash === atRunner?.hash) {
        if (atHome) same.set(path, atHome.hash);
        else forgotten.push(path);
      } else if (conflict) steps.push({ kind: "keep-home", home: atHome ?? null, runner: atRunner ?? null });
      else if (runnerChanged) copyOrRemove(path, "home", atRunner, atHome);
      else copyOrRemove(path, "runner", atHome, atRunner);
    }
  }

  return { same, forgotten, steps };
}

function repositoryRank(path: string): number {
  if (path.includes("/.git/objects/") || path.startsWith(".git/objects/")) return 0;
  if (path.endsWith("/.git/HEAD") || path.endsWith("/.git/index")) return 2;
  return 1;
}

function repositoryOrder(left: string, right: string): number {
  return repositoryRank(left) - repositoryRank(right) || (left < right ? -1 : 1);
}

export function conflictPath(path: string, machine: string, taken: (path: string) => boolean): string {
  const slash = path.lastIndexOf("/");
  const folder = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const label =
    machine
      .replace(/[\\/:*?"<>|\p{Cc}]/gu, " ")
      .trim()
      .slice(0, 60) || "runner";
  for (let count = 1; ; count += 1) {
    const candidate = `${folder}${stem} (from ${label}${count === 1 ? "" : ` ${count}`})${extension}`;
    if (!taken(candidate)) return candidate;
  }
}
