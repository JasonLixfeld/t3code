import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId } from "../composerDraftStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useComposerDraftStore } from "../composerDraftStore";
import { clearMissionDraft, markMissionDraft, missionDraftOf } from "./sidebar/missionDraftStore";
import { useMissionHosts, useMissionStartMachines } from "./sidebar/MissionsSection";
import { makeThreadFixture } from "../test-fixtures";
import type { Thread } from "../types";
import type { MissionDraftIntent } from "@t3tools/client-runtime/missions";

const createdProject = {
  _tag: "Success",
  value: { projectId: "project-created", workspaceRoot: "/workspace/new-project" },
} as const;

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  isBrowsePending: false,
  lookupRepository: vi.fn(),
  projects: [] as ReadonlyArray<EnvironmentProject>,
  threads: [] as ReadonlyArray<Thread>,
  hasRemote: false,
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  createNewProject: vi.fn<() => Promise<typeof createdProject>>(),
  openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
  addProject:
    vi.fn<
      (command?: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly projectId: ProjectId; readonly workspaceRoot: string };
      }) => Promise<{ _tag: "Success"; value: Partial<EnvironmentProject> }>
    >(),
  waitForProject: vi.fn<() => Promise<EnvironmentProject | undefined>>(),
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.projects = [];
  scopes.threads = [];
  scopes.hasRemote = false;
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.createNewProject.mockReset().mockResolvedValue(createdProject);
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { id: ProjectId.make("project-cloned") },
  });
  scopes.isBrowsePending = isBrowsePending;
  scopes.waitForProject.mockReset().mockResolvedValue(undefined);
};

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.createNew
      ? scopes.createNewProject
      : command === projectEnvironment.create
        ? scopes.addProject
        : command === projectEnvironment.moveThreadWorkspace
          ? scopes.moveWorkspace
          : async () => ({ _tag: "Success", value: { projectId: "project-cloned" } }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/" },
          newProjectsRoot: "/workspace/",
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/" },
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  useThreadShells: () => [],
  useVisibleThreadShells: () => scopes.threads,
  useDelegatedUnderParent: () => new Set(),
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : scopes.sourceControl;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./sidebar/MissionsSection", { spy: true });
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

async function submitProjectAdd(source: string, input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText(source, { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

const environmentId = EnvironmentId.make("local");

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing create command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.input.workspaceRoot, reply);
    await reply.promise;
    return { _tag: "Success", value: { id: command.input.projectId } };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd("Local folder", `/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates.map((command) => [command?.environmentId, command?.input.workspaceRoot])).toEqual([
    [environmentId, "/workspace/next"],
    [environmentId, "/workspace/right"],
  ]);
  const opened = creates.find(
    (command) => command?.input.workspaceRoot === `/workspace/${row.opens}`,
  );
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: opened?.input.projectId }),
  );
});

const homeProject = scopeProjectRef(EnvironmentId.make("home"), ProjectId.make("web"));
const localProject = (id: string, workspaceRoot: string): EnvironmentProject => ({
  id: ProjectId.make(id),
  environmentId: EnvironmentId.make("local"),
  title: id,
  workspaceRoot,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  scripts: [],
});
const writeHomeDraft = () => {
  const draftId = DraftId.make("mission-draft");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(homeProject, draftId);
  store.setPrompt(draftId, "Plan the release");
  onTestFinished(() => {
    useComposerDraftStore.getState().clearDraftThread(draftId);
    clearMissionDraft(draftId);
  });
  const threadId = store.getDraftSession(draftId)!.threadId;
  const markForMission = (intent: MissionDraftIntent = { kind: "new" }) =>
    markMissionDraft(draftId, {
      intent,
      thread: { environmentId: homeProject.environmentId, threadId },
    });
  return { draftId, threadId, markForMission };
};
const allowMissionsOn = (machines: ReadonlyArray<EnvironmentId>) => {
  vi.mocked(useMissionStartMachines).mockReturnValue(new Set(machines));
  onTestFinished(() => vi.mocked(useMissionStartMachines).mockRestore());
};

it.each([
  { machine: "a machine its mission cannot use", allowed: false, linksHidden: false },
  { machine: "a machine its mission can start on", allowed: true, linksHidden: false },
  {
    machine: "its mission's machine when the mission hides its links",
    allowed: true,
    linksHidden: true,
  },
])(
  "moves a mission draft to Add project's pick only on $machine",
  async ({ allowed, linksHidden }) => {
    setup();
    const api = localProject("api", "/workspace/api");
    const latest = makeThreadFixture({
      environmentId: api.environmentId,
      projectId: api.id,
      id: ThreadId.make("api-latest"),
    });
    scopes.projects = [api];
    scopes.threads = [latest];
    const { draftId, threadId, markForMission } = writeHomeDraft();
    if (linksHidden) {
      vi.mocked(useMissionHosts).mockReturnValue([
        {
          environmentId: api.environmentId,
          snapshot: { missions: [], links: [], claims: [], linksHidden: true },
        },
      ]);
      onTestFinished(() => vi.mocked(useMissionHosts).mockRestore());
      markForMission({
        kind: "member",
        host: api.environmentId,
        missionId: "0123456789ab",
        name: "Ship v2",
      });
    } else {
      markForMission();
      if (allowed) allowMissionsOn([api.environmentId]);
    }
    const mark = missionDraftOf(draftId)!;

    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project", draftId }));
    await page.getByText("Local folder", { exact: true }).click();
    await page.getByRole("combobox").fill(api.workspaceRoot);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();

    const target = allowed ? scopeProjectRef(api.environmentId, api.id) : homeProject;
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject(target);
    expect(missionDraftOf(draftId)).toEqual({
      ...mark,
      thread: { environmentId: target.environmentId, threadId },
    });
    expect(screen.router!.state.location.pathname).toBe(
      allowed ? `/draft/${draftId}` : `/${latest.environmentId}/${latest.id}`,
    );
  },
);

it.each([
  { change: "the draft joins a mission", markedAtStart: false },
  { change: "the draft's mission loses the clone's machine", markedAtStart: true },
  { change: "the draft leaves its mission", markedAtStart: true },
])(
  "leaves the draft where it is when $change while the clone starts",
  async ({ change, markedAtStart }) => {
    setup();
    const cloned = localProject("project-cloned", "/workspace/cloned");
    const cloneReady = Promise.withResolvers<EnvironmentProject>();
    scopes.waitForProject.mockImplementation(() => cloneReady.promise);
    const { draftId, threadId, markForMission } = writeHomeDraft();
    if (markedAtStart) {
      markForMission();
      allowMissionsOn([cloned.environmentId]);
    }

    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project", draftId }));
    await page.getByText("Git URL", { exact: true }).click();
    await page.getByRole("combobox").fill("https://example.com/team/cloned.git");
    await userEvent.keyboard("{Enter}");
    await page.getByRole("combobox").fill(cloned.workspaceRoot);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    if (change === "the draft joins a mission") markForMission();
    else if (change === "the draft leaves its mission") clearMissionDraft(draftId);
    else allowMissionsOn([]);
    const mark = missionDraftOf(draftId);

    await act(async () => cloneReady.resolve(cloned));
    const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
    await vi.waitFor(() =>
      expect(
        scopes.openDraft.mock.calls.length > 0 || draft()?.environmentId === cloned.environmentId,
      ).toBe(true),
    );
    expect(draft()).toMatchObject(homeProject);
    expect(missionDraftOf(draftId)).toEqual(mark);
    if (mark !== undefined) {
      expect(mark.thread).toEqual({ environmentId: homeProject.environmentId, threadId });
    }
  },
);
