import { mSource, msg, type M } from "gt-i18n";

import type { MediaReference } from "./mediaReference.ts";
import type { AssetUrlState } from "./state/assets.ts";

type AssetFailure = Extract<AssetUrlState, { readonly _tag: "Failure" }>;

/** `undecodable` and `unreachable` come from the player or image view, after a URL was issued. */
export type MediaFailureReason =
  | NonNullable<AssetFailure["reason"]>
  | "disconnected"
  | "failed"
  | "undecodable"
  | "unreachable";

export function mediaFailureMessage(
  reason: MediaFailureReason | undefined,
  resolve: M = mSource,
): string {
  switch (reason) {
    case "missing-file-access":
      return resolve(
        msg("This connection cannot read host files. Pair again with a new link to view it."),
      );
    case "not-found":
      return resolve(msg("File not found"));
    case "unsupported-type":
      return resolve(msg("This file type cannot be shown"));
    case "disconnected":
      return resolve(msg("Not connected to the machine that has this file"));
    case "undecodable":
      return resolve(msg("The file is damaged or in an unsupported format"));
    case "unreachable":
      return resolve(msg("The address did not return a file that can be shown"));
    case "failed":
    case undefined:
      return resolve(msg("The file could not be opened"));
  }
}

/** Why a view could not show a source it was given: a web address may be down, a file may not. */
export function mediaViewFailureReason(source: string | null | undefined, isAsset: boolean) {
  return !isAsset && /^(?:https?:)?\/\//i.test(source ?? "") ? "unreachable" : "undecodable";
}

/** Reading again cannot help until the connection itself is paired with file access. */
export function canRetryMediaFailure(reason: MediaFailureReason | undefined): boolean {
  return reason !== "missing-file-access";
}

/** The path or address to show for a failed file: the one the server looked at, when it said. */
export function mediaFailureLocation(input: {
  readonly checkedPath?: string | undefined;
  readonly reference?: MediaReference | undefined;
  readonly name?: string | null | undefined;
}): string | undefined {
  const { reference } = input;
  return (
    input.checkedPath ??
    (reference?.kind === "file" ? reference.path : reference?.url) ??
    (input.name?.trim() || undefined)
  );
}
