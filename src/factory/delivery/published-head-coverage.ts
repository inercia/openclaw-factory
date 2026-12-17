export type PublishedHeadCoverageCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => Promise<string>;

export interface PublishedHeadCoverageInput {
  readonly repositoryRoot: string;
  readonly reviewedSha: string;
  readonly publishedSha: string;
  readonly requestId: string;
}

function publicationLines(message: string): readonly string[] {
  return message.split(/\r?\n/u).filter((line) => line.startsWith("OpenClaw-Publication: "));
}

async function git(
  run: PublishedHeadCoverageCommandRunner,
  cwd: string,
  args: readonly string[],
): Promise<string> {
  return run("git", args, cwd);
}

async function commitParents(
  run: PublishedHeadCoverageCommandRunner,
  cwd: string,
  commit: string,
): Promise<readonly string[]> {
  const fields = (await git(run, cwd, ["rev-list", "--parents", "-n", "1", commit])).split(/\s+/u);
  return fields.slice(1).filter(Boolean);
}

async function commitTree(
  run: PublishedHeadCoverageCommandRunner,
  cwd: string,
  commit: string,
): Promise<string> {
  return git(run, cwd, ["rev-parse", `${commit}^{tree}`]);
}

async function isAncestor(
  run: PublishedHeadCoverageCommandRunner,
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await git(run, cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

function hasExactPublicationTrailer(message: string, requestId: string): boolean {
  const markers = publicationLines(message);
  return markers.length === 1 && markers[0] === `OpenClaw-Publication: ${requestId}`;
}

/**
 * Proves that a published head adds only the broker's exact empty marker and,
 * optionally, the broker's clean target-tip merge to the reviewed commit.
 */
export async function publishedHeadCovers(
  run: PublishedHeadCoverageCommandRunner,
  input: PublishedHeadCoverageInput,
): Promise<boolean> {
  const { repositoryRoot, requestId } = input;
  const reviewedRevision = input.reviewedSha.toLowerCase();
  const publishedRevision = input.publishedSha.toLowerCase();
  if (!/^[0-9a-f]{7,64}$/u.test(reviewedRevision) || !/^[0-9a-f]{7,64}$/u.test(publishedRevision) ||
      !requestId.trim()) return false;
  try {
    const reviewedSha = await git(run, repositoryRoot, ["rev-parse", "--verify", `${reviewedRevision}^{commit}`]);
    const publishedSha = await git(run, repositoryRoot, ["rev-parse", "--verify", `${publishedRevision}^{commit}`]);
    if (reviewedSha === publishedSha) return true;
    await git(run, repositoryRoot, ["merge-base", "--is-ancestor", reviewedSha, publishedSha]);
    const commits = (await git(run, repositoryRoot, [
      "rev-list", "--first-parent", "--reverse", `${reviewedSha}..${publishedSha}`,
    ])).split("\n").filter(Boolean);
    if (commits.length < 1 || commits.length > 2) return false;

    const marker = commits[0]!;
    const markerParents = await commitParents(run, repositoryRoot, marker);
    if (markerParents.length !== 1 || markerParents[0] !== reviewedSha) return false;
    const markerTree = await commitTree(run, repositoryRoot, marker);
    if (markerTree !== await commitTree(run, repositoryRoot, reviewedSha)) return false;
    const markerMessage = await git(run, repositoryRoot, ["show", "-s", "--format=%B", marker]);
    if (!hasExactPublicationTrailer(markerMessage, requestId)) return false;
    if (commits.length === 1) return true;

    const merge = commits[1]!;
    const mergeParents = await commitParents(run, repositoryRoot, merge);
    if (mergeParents.length !== 2 || mergeParents[0] !== marker) return false;
    const targetTip = mergeParents[1]!;
    const repositoryHead = await git(run, repositoryRoot, ["rev-parse", "HEAD"]);
    if (await isAncestor(run, repositoryRoot, targetTip, marker) ||
        !await isAncestor(run, repositoryRoot, targetTip, repositoryHead)) {
      return false;
    }
    const mergeMessage = await git(run, repositoryRoot, ["show", "-s", "--format=%B", merge]);
    if (!hasExactPublicationTrailer(mergeMessage, requestId)) return false;
    const automaticTree = (await git(run, repositoryRoot, [
      "merge-tree", "--write-tree", mergeParents[0], targetTip,
    ])).split("\n")[0]?.trim();
    return automaticTree === await commitTree(run, repositoryRoot, merge);
  } catch {
    return false;
  }
}
