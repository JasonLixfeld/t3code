import * as Workspace from "@t3tools/client-runtime/state/workspace";

import { m } from "../../i18n/messages";
import type { WorkspaceState } from "../../state/workspaceModel";

export type { HomeEmptyState } from "@t3tools/client-runtime/state/workspace";

export const homeHasRows = (input: {
  readonly threads: ReadonlyArray<{ readonly archivedAt: string | null }>;
  readonly pendingTaskCount: number;
  readonly settledCount: number;
  readonly missionCount: number;
}) =>
  input.threads.some((thread) => thread.archivedAt === null) ||
  input.pendingTaskCount > 0 ||
  input.settledCount > 0 ||
  input.missionCount > 0;

export function deriveHomeEmptyState(
  catalogState: WorkspaceState,
  projectCount: number,
  resolve = m,
) {
  return Workspace.deriveHomeEmptyState(catalogState, projectCount, resolve);
}
