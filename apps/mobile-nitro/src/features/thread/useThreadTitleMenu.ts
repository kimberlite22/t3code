import { useAtomValue } from "@effect/atom-react";
import {
  environmentCheckers,
  threadCheckerActionOf,
  threadCheckerMenus,
  threadCheckers,
} from "@t3tools/client-runtime/thread-checkers";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScopeDenied } from "../../state/server.ts";
import { useNowAfter, useThreadListNow } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { alert, chooseOption } from "../../ui/uikit.ts";
import * as Actions from "../home/threadListActions.ts";

export function useThreadTitleMenu(
  environmentId: EnvironmentId,
  thread: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  if (!thread || denied || !config) return undefined;
  const menu = threadTitleActions(thread, now);
  if (!menu) return undefined;
  const pin = {
    id: menu.pin,
    title:
      menu.pin === "pinThread"
        ? m(msg({ context: "verb, thread action" })`Pin`)
        : m(msg({ context: "verb, thread action" })`Unpin`),
  };
  const settle = {
    id: "settleThread",
    title: m(msg({ context: "verb, thread action" })`Settle`),
  };
  const primary = {
    id: menu.primary,
    title:
      menu.primary === "unsnoozeThread"
        ? m(msg("Wake thread"))
        : menu.primary === "unsettleThread"
          ? m(msg({ context: "verb, thread action" })`Un-settle`)
          : settle.title,
  };
  const snooze = { id: "snooze", title: m(msg("Snooze until")) };
  const hidden = thread.hiddenFromAgents === true;
  const visibility = {
    id: "agent-visibility",
    title: hidden ? m(msg("Show to agents")) : m(msg("Hide from agents")),
  };
  const checkers = threadCheckerMenus(
    thread,
    threadCheckers(thread, environmentCheckers(config.environment.capabilities)),
    m,
  );
  const items = [
    pin,
    ...(menu.snooze ? [snooze] : []),
    primary,
    ...(config.environment.capabilities.threadHideFromAgents ? [visibility] : []),
    ...checkers,
    ...(menu.settleSnoozed ? [settle] : []),
  ];
  return {
    items: items.map(({ id, title }) => ({ id, title, group: "thread", on: false })),
    onSelect: async (id: string) => {
      if (id === pin.id) return void Actions[pin.id](thread);
      if (id === primary.id) return void Actions[primary.id](thread);
      if (id === visibility.id) return void Actions.setThreadHiddenFromAgents(thread, !hidden);
      const checker = checkers.find((menu) => menu.id === id);
      if (checker !== undefined) {
        const index = await chooseOption(
          checker.title,
          checker.items.map(({ title, on }) => ({ title, selected: on })),
        );
        const action = threadCheckerActionOf(checker.items[index]?.id ?? "");
        if (action !== null) await Actions.checkThread(thread, action);
        return;
      }
      if (id === settle.id) return void Actions.settleThread(thread);
      if (id !== snooze.id || !menu.snooze) return;
      const choices = threadTitleSnoozes(new Date(), config.settings.snoozePresets, m);
      const index = await chooseOption(snooze.title, [
        ...choices.map(({ title, subtitle }) => ({
          title: [title, subtitle].filter(Boolean).join(" · "),
          selected: false,
        })),
        { title: m(msg({ context: "custom snooze time" })`Custom…`), selected: false },
      ]);
      const preset = choices[index];
      const until = index === choices.length ? await Actions.chooseCustomSnooze() : preset?.pick();
      if (!until) {
        if (preset)
          alert(
            m(msg("Could not snooze thread")),
            m(msg("That snooze time has passed. Choose another time.")),
          );
        return;
      }
      // Another client can schedule recovery while the picker is open.
      const current = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({ environmentId, threadId: thread.id }),
      );
      const live = current && threadTitleActions(current, new Date().toISOString());
      if (!current || !live || live.primary === "unsnoozeThread") {
        alert(m(msg("Could not snooze thread")), m(msg("This action is unavailable.")));
        return;
      }
      await Actions.snoozeThread(current, until);
    },
  };
}
