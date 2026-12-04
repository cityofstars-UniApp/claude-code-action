import { createHash } from "node:crypto";
import { isPullRequestEvent, type GitHubContext } from "../../context";

export function stickyCommentMarker(
  context: GitHubContext,
  workflowRef = process.env.GITHUB_WORKFLOW_REF,
): string | undefined {
  if (
    !context.inputs.useStickyComment ||
    !isPullRequestEvent(context) ||
    !workflowRef
  ) {
    return undefined;
  }
  const digest = createHash("sha256").update(workflowRef).digest("hex");
  return `<!-- agent-tracking:${digest} -->`;
}

export function markStickyComment(body: string, marker?: string): string {
  if (!marker) return body;
  // Only the host-selected marker should be used to find the comment later.
  const content = body.replace(
    /^<!-- agent-tracking:[a-f0-9]{64} -->\r?\n*/gm,
    "",
  );
  return `${marker}\n\n${content}`;
}
