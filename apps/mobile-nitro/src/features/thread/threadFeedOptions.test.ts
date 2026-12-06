import { describe, expect, it } from "@effect/vitest";
import { buildThreadFeed } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { projectionFeedOptions } from "./threadFeedOptions.ts";

describe("projectionFeedOptions", () => {
  it("lets the feed fold a mission update the lead read quietly, as the other clients do", () => {
    const at = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
    const lead = ThreadId.make("lead");
    const runId = RunId.make("wake");
    const item = (id: string, rest: Partial<OrchestrationV2TurnItem>) =>
      ({
        id: TurnItemId.make(id),
        threadId: lead,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        ...rest,
      }) as OrchestrationV2TurnItem;
    const items: Array<OrchestrationV2ProjectedTurnItem> = [
      item("turn-item:message:message%3Amission-update%3Am1%3Awake", {
        type: "notification",
        source: { kind: "system" },
        outcome: "updated",
        summary: "Mission update",
        detail: "Mission update: member 1 is awaiting input.",
      }),
      item("read", { type: "dynamic_tool", toolName: "t3_mission_roster", input: {} }),
    ].map((entry, position) => ({
      position,
      visibility: "local",
      sourceThreadId: lead,
      sourceItemId: entry.id,
      item: { ...entry, ordinal: position },
    }));
    const projection = {
      runs: [{ id: runId, status: "completed" }],
      attempts: [{ runId, attemptOrdinal: 1, status: "completed" }],
      nodes: [],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(buildThreadFeed(items)).not.toEqual([]);
    expect(buildThreadFeed(items, projectionFeedOptions(projection))).toEqual([]);
  });
});
