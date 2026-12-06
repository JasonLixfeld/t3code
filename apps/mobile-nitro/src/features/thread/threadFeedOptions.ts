import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

/** What the feed reads from a projection: runs and attempts let it fold quiet mission updates. */
export const projectionFeedOptions = (
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "nodes"> | null,
) =>
  projection === null
    ? {}
    : { runs: projection.runs, attempts: projection.attempts, nodes: projection.nodes };
