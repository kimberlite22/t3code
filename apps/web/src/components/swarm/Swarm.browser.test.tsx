import { RegistryContext } from "@effect/atom-react";
import { AuthOrchestrationReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SwarmDetails, SwarmMessage, SwarmPeer, SwarmSummary } from "@t3tools/contracts/swarm";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { act, render } from "../../../test/render";
import { SwarmPanel } from "./SwarmPanel";

const swarmId = "routes";
const coordinatorThreadId = ThreadId.make("planner");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 14, minute)).toISOString();

function message(seq: number, author: string, text: string): SwarmMessage {
  return {
    id: `m${seq}`,
    swarmId,
    seq,
    author,
    text,
    createdAt: at(seq),
    kind: "message",
    mentions: [],
    wake: [],
    steer: [],
  };
}

const updates = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) =>
    message(first + index, "map", `Update ${first + index}`),
  );

async function capture(name: string) {
  if (import.meta.env.VITE_SWARM_UI_SCREENSHOTS !== "1") return;
  await document.fonts.ready;
  await page.screenshot({ path: `__screenshots__/swarm-${name}.png`, animations: "disabled" });
}

let environments = 0;

function setup({
  readOnly = false,
  initial = [message(1, "routing", "The detour works.")],
}: { readOnly?: boolean; initial?: ReadonlyArray<SwarmMessage> } = {}) {
  using stack = new DisposableStack();
  // Its own environment, so no test reads what an earlier one left in the registry.
  const environmentId = EnvironmentId.make(`swarm-${++environments}`);
  const peer = (name: string, state: SwarmPeer["state"]): SwarmPeer => ({
    name,
    swarmId,
    threadId: ThreadId.make(`thread-${name}`),
    brief: `Own ${name}.`,
    spawnedBy: "coordinator",
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
    environmentId,
    workspaceMode: "worktree",
    worktreePath: `/work/${name}`,
    branch: `feat/${name}`,
    state,
    lastError: state === "error" ? "Request timed out" : null,
    lastReadSeq: 0,
    joinedAt: at(0),
    killedAt: state === "killed" ? at(12) : null,
    tokens: { input: 900, output: 100, total: 1_000, status: "complete" },
    quota: null,
  });
  const messages = [...initial];
  let current: SwarmDetails = {
    swarm: {
      swarmId,
      projectId: ProjectId.make("atlas"),
      coordinatorThreadId,
      title: "Route planner",
      baseBranch: "main",
      baseCommit: "fc31add",
      status: "active",
      createdAt: at(0),
      settledAt: null,
      stallTimeoutSeconds: 600,
    },
    peers: [
      peer("routing", "working"),
      peer("map", "error"),
      peer("review", "waiting"),
      peer("metrics", "killed"),
    ],
    tokens: { input: 3_600, output: 400, total: 4_000, status: "complete" },
    latestSeq: messages.length,
  };
  const revision = Atom.make(0);
  const list = Atom.make((get) => {
    get(revision);
    return AsyncResult.success<ReadonlyArray<SwarmSummary>>([
      { ...current.swarm, peers: current.peers },
    ]);
  });
  const details = Atom.make((get) => {
    get(revision);
    return AsyncResult.success(current);
  });
  const allowed = Atom.make(!readOnly);
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthOrchestrationReadScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  stack.use(vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(session));
  stack.use(vi.spyOn(serverEnvironment, "swarmList").mockReturnValue(list));
  stack.use(vi.spyOn(serverEnvironment, "swarmDetails").mockReturnValue(details));
  stack.use(
    vi
      .spyOn(serverEnvironment, "swarmRead")
      .mockImplementation(({ input: { afterSeq = 0, limit = 50 } }) => {
        const rows = messages.slice(afterSeq, afterSeq + limit);
        const nextSeq = rows.at(-1)?.seq ?? afterSeq;
        return Atom.make(
          AsyncResult.success({ messages: rows, nextSeq, hasMore: nextSeq < messages.length }),
        );
      }),
  );
  stack.use(vi.spyOn(serverEnvironment.swarmControl, "permissionAtom").mockReturnValue(allowed));
  stack.use(vi.spyOn(serverEnvironment.swarmPost, "permissionAtom").mockReturnValue(allowed));
  const publish = (next: SwarmDetails) => {
    current = next;
    appAtomRegistry.update(revision, (count) => count + 1);
  };
  const append = (added: ReadonlyArray<SwarmMessage>) => {
    messages.push(...added);
    publish({ ...current, latestSeq: messages.length });
  };
  const post = stack.use(
    vi.spyOn(serverEnvironment.swarmPost, "run").mockImplementation((_, { input }) => {
      const sent = message(messages.length + 1, "user", input.text);
      append([sent]);
      return Effect.succeed(sent);
    }),
  );
  const forceReply = Promise.withResolvers<void>();
  const control = stack.use(
    vi.spyOn(serverEnvironment.swarmControl, "run").mockImplementation((_, { input }) => {
      if (input.action === "settle" && !input.force) {
        const work = { branch: null, worktreePath: null };
        return Effect.succeed({
          ...current,
          stranded: [
            { ...work, name: "routing", working: true, dirty: true, unmerged: false },
            { ...work, name: "map", working: false, dirty: false, unmerged: true },
          ],
        });
      }
      return Effect.promise(async () => {
        if (input.force) await forceReply.promise;
        publish({
          ...current,
          peers: current.peers.map((entry) =>
            entry.name === input.name ? { ...entry, state: "killed" as const } : entry,
          ),
          swarm: {
            ...current.swarm,
            status:
              input.action === "settle"
                ? "settled"
                : input.action === "unsettle"
                  ? "active"
                  : current.swarm.status,
          },
        });
        return current;
      });
    }),
  );
  const owned = stack.move();
  return {
    panel: (width = 480) => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width, height: 700 }}>
          <SwarmPanel threadRef={{ environmentId, threadId: coordinatorThreadId }} />
        </div>
      </RegistryContext.Provider>
    ),
    panelRef: { environmentId, threadId: coordinatorThreadId },
    allowed,
    append,
    control,
    forceReply,
    post,
    [Symbol.dispose]: () => owned.dispose(),
  };
}

it("sends with mentions, defaults to wake, and keeps a failed draft", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _restore = {
    async [Symbol.asyncDispose]() {
      await page.viewport(viewport.width, viewport.height);
    },
  };
  await page.viewport(1400, 720);
  using fixture = setup();
  await using screen = await render(fixture.panel());
  const field = screen.getByRole("textbox");
  await field.click();
  await userEvent.keyboard("Stop the rollout{Enter}");
  await vi.waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
  await expect.element(field).toHaveTextContent("");
  expect(fixture.post.mock.calls[0]?.[1].input).toEqual({
    swarmId,
    text: "Stop the rollout",
    wake: ["everyone"],
  });

  await screen.getByRole("button", { name: /^Agents/ }).click();
  await expect.element(screen.getByText("Request timed out")).toBeVisible();
  await capture("agents");
  await screen.getByRole("button", { name: "Map", exact: true }).click();
  await capture("map");
  await screen.getByRole("button", { name: /^Messages/ }).click();

  fixture.post.mockReturnValueOnce(
    Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: "Not reachable" })),
  );
  await screen.getByRole("button", { name: "Delivery: When they finish" }).click();
  await page.getByRole("menuitemradio", { name: /^Send now/ }).click();
  await field.click();
  await userEvent.keyboard("@routing @map Check the crossing{Enter}");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Not reachable");

  await screen.getByRole("button", { name: /^Agents/ }).click();
  await act(() => appAtomRegistry.set(fixture.allowed, false));
  await screen.getByRole("button", { name: /^Messages/ }).click();
  await expect.element(field).toHaveTextContent("@routing @map Check the crossing");
  await expect.element(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
  await act(() => appAtomRegistry.set(fixture.allowed, true));
  await screen.getByRole("button", { name: "Send now" }).click();
  await vi.waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(3));
  await expect.element(field).toHaveTextContent("");
  expect(fixture.post.mock.calls.slice(1).map(([, { input }]) => input)).toEqual([
    { swarmId, text: "@routing @map Check the crossing", steer: ["routing", "map"] },
    { swarmId, text: "@routing @map Check the crossing", steer: ["routing", "map"] },
  ]);
  await capture("messages");
  await screen.rerender(fixture.panel(1400));
  await capture("wide");
});

it("shows what each author runs and opens an agent's chat from mentions and system events", async () => {
  const report = "@coordinator The detour works. @review can check it, not `@map` or @nobody.";
  using fixture = setup({
    initial: [
      {
        ...message(1, "coordinator", "routing joined using codex (gpt-5.5)."),
        kind: "system",
      },
      { ...message(2, "routing", report), wake: ["coordinator", "review"] },
      message(3, "routing", `${report}\n\n${"The crossing holds. ".repeat(30)}`),
    ],
  });
  await using screen = await render(fixture.panel());
  const rows = screen.getByRole("list", { name: "Messages" }).getByRole("listitem");
  await expect
    .element(rows.nth(0).getByRole("button", { name: "Open routing's chat" }))
    .toBeVisible();
  await expect.element(rows.nth(1).getByText("GPT-5.5 high")).toBeVisible();
  await capture("mentions");
  const mentionsIn = (row: number) =>
    rows
      .nth(row)
      .getByRole("button")
      .elements()
      .map((button) => button.textContent)
      .filter((text) => text?.startsWith("@"));
  expect(mentionsIn(1)).toEqual(["@coordinator", "@review"]);
  // The third message is long, so it opens shortened, as plain text.
  expect(mentionsIn(2)).toEqual(["@coordinator", "@review", "@map"]);
  await rows.nth(2).getByRole("button", { name: "Read all" }).click();
  await vi.waitFor(() => expect(mentionsIn(2)).toEqual(["@coordinator", "@review"]));

  await rows.nth(1).getByText("@review").click();
  const { panelRef } = fixture;
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelRef),
  ).toMatchObject({
    kind: "thread",
    threadId: "thread-review",
  });
  await rows.nth(1).getByText("@coordinator").click();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelRef)?.kind,
  ).toBe("coordinator-chat");
});

it("stops only the named agent and ends over unfinished work only when told to", async () => {
  using fixture = setup();
  await using screen = await render(fixture.panel());
  await screen.getByRole("button", { name: /^Agents/ }).click();
  await screen.getByRole("button", { name: "Details about review" }).click();
  const stop = screen.getByRole("button", { name: "Stop review" });
  await stop.click();
  await expect.element(stop).not.toBeInTheDocument();

  const end = async () => {
    await screen.getByRole("button", { name: "Swarm options" }).click();
    await page.getByRole("menuitem", { name: "Settle swarm" }).click();
  };
  await end();
  const warning = screen.getByRole("alert");
  await expect.element(warning.getByText("still working, uncommitted changes")).toBeVisible();
  await expect.element(warning.getByText("branch not merged")).toBeVisible();
  await expect.element(warning.getByRole("button", { name: "Open routing's chat" })).toBeVisible();
  await capture("ending");
  await warning.getByRole("button", { name: "Keep it active" }).click();
  await expect.element(warning).not.toBeInTheDocument();

  await end();
  await warning.getByRole("button", { name: "Settle anyway" }).click();
  await expect.element(warning.getByRole("button", { name: "Settle anyway" })).toBeDisabled();
  fixture.forceReply.resolve();
  await expect.element(screen.getByText("Settled", { exact: true })).toBeVisible();

  await screen.getByRole("button", { name: /^Messages/ }).click();
  const field = screen.getByRole("textbox");
  await expect.element(field).toBeVisible();
  await expect.element(field).toHaveAttribute("contenteditable", "true");

  await screen.getByRole("button", { name: "Swarm options" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Unsettle swarm" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Unsettle swarm" }).click();
  await vi.waitFor(() => expect(fixture.control).toHaveBeenCalledTimes(5));

  expect(fixture.control.mock.calls.map(([, { input }]) => input)).toEqual([
    { swarmId, action: "kill", name: "review" },
    { swarmId, action: "settle" },
    { swarmId, action: "settle" },
    { swarmId, action: "settle", force: true },
    { swarmId, action: "unsettle" },
  ]);
});

it("keeps the history while it grows and offers no changes without permission", async () => {
  using fixture = setup({ initial: updates(1, 51), readOnly: true });
  await using screen = await render(fixture.panel());
  await screen.getByRole("button", { name: /^Agents/ }).click();
  await screen.getByRole("button", { name: "Details about review" }).click();
  await expect.element(screen.getByText("feat/review")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Stop/ })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Swarm options" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: /^Messages/ }).click();
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
  const history = screen.getByRole("list", { name: "Messages" });
  await expect.element(history.getByText("Update 51", { exact: true })).toBeInTheDocument();
  await expect.element(history.getByText("Update 1", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Load earlier messages" }).click();
  await expect.element(history.getByText("Update 1", { exact: true })).toBeInTheDocument();
  await act(() => fixture.append(updates(52, 102)));
  await screen.getByRole("button", { name: "Load later messages" }).click();
  await vi.waitFor(() => expect(history.element().children).toHaveLength(102));
  expect(history.element().firstElementChild?.textContent).toContain("Update 1");
  expect(history.element().lastElementChild?.textContent).toContain("Update 102");
});
