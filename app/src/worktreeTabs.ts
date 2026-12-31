import { repositoryKey } from "./mcpNavigation.ts";

export type Worktree = { path: string; branch: string; head: string | null; bare: boolean; prunable: boolean; mergedInto?: string | null; createdAt?: number | null };
export type WorktreeRepository = { path: string; name: string; branch: string; head?: string | null; status?: { index: string }[]; commonGitDir?: string; repositoryName?: string; worktrees?: Worktree[] };

export function worktreeGroupKey(repo: WorktreeRepository): string {
  return repositoryKey(repo.commonGitDir || repo.path);
}

export async function verifyRemovedWorktrees(
  removed: ReadonlyMap<string, string>, sourceTrees: Worktree[], group: string, stillCurrent: () => boolean,
  read: (path: string) => Promise<WorktreeRepository | null | undefined>,
) {
  const verified = new Map(sourceTrees.map(tree => [repositoryKey(tree.path), tree]));
  const paths = [...removed];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, paths.length) }, async () => {
    while (next < paths.length && stillCurrent()) {
      const [key, path] = paths[next++];
      const current = await read(path);
      if (current === undefined) continue; // Inconclusive read.
      const own = current?.worktrees?.find(tree => repositoryKey(tree.path) === key);
      const sameGroup = current && worktreeGroupKey(current) === group;
      // A missing .git link can resolve to an enclosing repository. Its listing cannot disprove a stale registration.
      if (sameGroup && own) verified.set(key, own);
      else if (sameGroup || own || !verified.get(key)?.prunable) verified.delete(key);
    }
  }));
  if (stillCurrent()) return paths.flatMap(([key]) => verified.get(key) ?? []);
}

// Keep the actual checkout paths in the application store, including its MCP repository identities.
export function repositoryTabs<T extends WorktreeRepository>(tabs: T[], selectedPath: string | null, remembered: Record<string, string>): (T & { checkoutPath: string })[] {
  const groups = new Map<string, T[]>();
  for (const tab of tabs) {
    const key = worktreeGroupKey(tab);
    groups.set(key, [...(groups.get(key) ?? []), tab]);
  }
  return [...groups].map(([key, members]) => {
    const representative = members.find(tab => tab.path === selectedPath) ?? members.find(tab => tab.path === remembered[key]) ?? members[0];
    return { ...representative, path: members[0].path, checkoutPath: representative.path, name: representative.repositoryName || representative.name };
  });
}

export const isDefaultBranchWorktree = (tree: { branch: string }) => tree.branch === "main" || tree.branch === "master";

export function missingDefaultBranch(refs: { name: string; kind: string }[], trees: Worktree[]) {
  if (!trees.length || trees.some(isDefaultBranchWorktree)) return;
  return ["main", "master"].find(name => refs.some(ref => ref.kind === "branch" && ref.name === name));
}

export function availableWorktrees<T extends WorktreeRepository>(repo: T, tabs: T[], order: string[] = [], manualOrder = false): Worktree[] {
  const members = tabs.filter(tab => worktreeGroupKey(tab) === worktreeGroupKey(repo));
  const listed = (repo.worktrees ?? []).filter(entry => !entry.bare);
  const paths = new Map(listed.map(entry => [repositoryKey(entry.path), entry]));
  for (const tab of members) {
    const key = repositoryKey(tab.path);
    // A verified Git listing wins over old open-tab metadata after a checkout is removed.
    if (repo.worktrees?.length && !paths.has(key)) continue;
    // Only the selected checkout has live status. Inactive tabs may have switched branches externally.
    const listed = paths.get(key);
    if (listed?.prunable) continue;
    const branch = listed && key !== repositoryKey(repo.path) ? listed.branch : tab.branch;
    paths.set(key, { ...(listed ?? { head: null, bare: false, prunable: false }), path: tab.path, branch,
      mergedInto: !tab.status?.length && listed?.branch === tab.branch && (tab.head === undefined || tab.head === listed.head) ? listed?.mergedInto : null });
  }
  const positions = new Map(order.map((path, index) => [repositoryKey(path), index]));
  const primary = repo.worktrees?.[0];
  const primaryKey = primary && !primary.bare ? repositoryKey(primary.path) : undefined;
  const created = (tree: Worktree) => typeof tree.createdAt === "number" && Number.isFinite(tree.createdAt) && tree.createdAt >= 0 ? tree.createdAt : -1;
  const pinned = (tree: Worktree) => isDefaultBranchWorktree(tree) ? repositoryKey(tree.path) === primaryKey ? 0 : 1 : 2;
  return [...paths.values()].sort((a, b) => {
    const defaultBranch = pinned(a) - pinned(b);
    if (defaultBranch) return defaultBranch;
    // Unknown paths are new discoveries: put them ahead of the remembered tabs.
    const saved = (positions.get(repositoryKey(a.path)) ?? -1) - (positions.get(repositoryKey(b.path)) ?? -1);
    if (manualOrder && saved) return saved;
    return created(b) - created(a) || saved;
  });
}

export function worktreeLabel(tree: Worktree): string {
  if (tree.branch && tree.branch !== "Detached HEAD") return tree.branch;
  const name = tree.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || tree.path;
  return `${name} (detached)`;
}

export function reorderRepositoryTabs<T extends WorktreeRepository>(tabs: T[], path: string, to: number): T[] {
  const groups = repositoryTabs(tabs, null, {});
  const from = groups.findIndex(group => group.path === path);
  if (from < 0) return tabs;
  groups.splice(to, 0, groups.splice(from, 1)[0]);
  return groups.flatMap(group => tabs.filter(tab => worktreeGroupKey(tab) === worktreeGroupKey(group)));
}
