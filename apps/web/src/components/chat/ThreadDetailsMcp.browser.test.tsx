import { AsyncResult, Atom } from "effect/reactivity";
import type { ThreadMcpInsights } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadDetailsMcp } from "./ThreadDetailsMcp";

it("loads MCP only on expansion, drills into tool costs and refreshes the thread", async () => {
  const activity = { calls: 3, errors: 1, inputBytes: 150, outputBytes: 850, estimatedTokens: 250 };
  const data = {
    discovery: "live",
    checkedAt: 1800000000000,
    servers: [
      {
        name: "github",
        enabled: true,
        status: "connected",
        toolCount: 19,
        definitionBytes: 12288,
        estimatedDefinitionTokens: 3072,
        discoveryError: null,
        ...activity,
        tools: [{ name: "list_pull_requests", ...activity }],
      },
      {
        name: "docs",
        enabled: false,
        status: "unknown",
        toolCount: null,
        definitionBytes: null,
        estimatedDefinitionTokens: null,
        discoveryError: null,
        calls: 0,
        errors: 0,
        inputBytes: 0,
        outputBytes: 0,
        estimatedTokens: 0,
        tools: [],
      },
    ],
  } satisfies ThreadMcpInsights;
  const readCatalog = vi.fn((): ThreadMcpInsights => data);
  const queryAtom = Atom.make(() => AsyncResult.success(readCatalog()));
  await using screen = await render(
    <div className="dark w-[280px] bg-popover text-foreground">
      <ThreadDetailsMcp queryAtom={queryAtom} />
    </div>,
  );
  expect(readCatalog).not.toHaveBeenCalled();
  const region = screen.getByRole("region", { name: "MCP" });
  if (import.meta.env.VITE_MCP_SCREENSHOT) await region.screenshot();
  await screen.getByRole("button", { name: "MCP" }).click();
  await expect.element(screen.getByRole("button", { name: "MCP 1 active 3 calls" })).toBeVisible();
  await expect.element(screen.getByText("Disabled")).toBeVisible();
  await screen.getByRole("button", { name: /github/ }).click();
  await expect
    .element(screen.getByRole("table", { name: "Calls to github" }))
    .toHaveTextContent("list_pull_requests");
  await expect.element(screen.getByText("150 B")).toBeVisible();
  await expect.element(screen.getByText("850 B")).toBeVisible();
  await expect.element(region).toHaveTextContent("~250 tokens");
  if (import.meta.env.VITE_MCP_SCREENSHOT) await region.screenshot();
  readCatalog.mockReturnValue({ ...data, servers: [] });
  await screen.getByRole("button", { name: "Refresh" }).click();
  await expect.element(screen.getByText("No MCP servers")).toBeVisible();
});
