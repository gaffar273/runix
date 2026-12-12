// Paths use Git's forward slashes, regardless of the worker OS.
export const sourcePath = /^[a-zA-Z0-9_@-][a-zA-Z0-9_@. -]*(?:\/[a-zA-Z0-9_@-][a-zA-Z0-9_@. -]*)*$/;

type Changes = { added?: string[]; modified?: string[]; removed?: string[] };
export type PushChanges = { created?: boolean; forced?: boolean; size?: number; commits?: Changes[] };

export function affectsProject(push: PushChanges, root: string, watch: string[]) {
  const { commits } = push;
  // Missing or truncated details must never silently suppress a deployment.
  if (!root || push.created || push.forced || !Array.isArray(commits) || !commits.length ||
      commits.length >= 2048 || (push.size !== undefined && push.size !== commits.length)) return true;
  const paths = [root, ...watch];
  return commits.some(commit => [commit?.added, commit?.modified, commit?.removed].some(files =>
    !Array.isArray(files) || files.some(file => typeof file !== "string" ||
      paths.some(prefix => file === prefix || file.startsWith(prefix + "/")))));
}
