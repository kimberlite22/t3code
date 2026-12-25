import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon, FileIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

/** Stands in for an image, video or audio player whose file did not load. */
export function MediaLoadFailure({
  kind,
  location,
  detail,
  onRetry,
  onOpenFile,
  openUrl,
  download,
  inSentence = false,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  readonly kind: "image" | "video" | "audio";
  /** The path or address that failed. */
  readonly location: string | undefined;
  readonly detail: string;
  readonly onRetry?: (() => Promise<unknown> | void) | undefined;
  readonly onOpenFile?: (() => void) | undefined;
  /** The web address, when that is where the media came from. */
  readonly openUrl?: string | undefined;
  readonly download?: ReactNode;
  /** One wrapping line, so the words around it still read as a sentence. */
  readonly inSentence?: boolean;
}) {
  const gt = useGT();
  const [retrying, setRetrying] = useState(false);
  const title =
    kind === "audio"
      ? gt`Audio unavailable`
      : kind === "video"
        ? gt`Video unavailable`
        : gt`Image unavailable`;

  // An authored link around the media must not open when its buttons are pressed.
  const press = (event: MouseEvent, action: () => void) => {
    event.preventDefault();
    event.stopPropagation();
    action();
  };
  const retry = async () => {
    if (!onRetry || retrying) return;
    setRetrying(true);
    await settlePromise(async () => {
      await onRetry();
    });
    setRetrying(false);
  };

  return (
    <span
      {...props}
      role="alert"
      data-media-load-failure=""
      data-thread-find-ignore
      className={cn(
        "inline-flex max-w-full items-start gap-1.5 text-start align-middle text-sm leading-relaxed whitespace-normal text-foreground",
        !inSentence && "px-0.5 py-1",
        className,
      )}
    >
      <TriangleAlertIcon
        aria-hidden
        className={cn("mt-1 size-4 shrink-0 text-destructive", !inSentence && "me-1")}
      />
      <span
        className={cn("flex min-w-0", inSentence ? "flex-wrap items-center gap-x-1.5" : "flex-col")}
      >
        <span className="text-destructive">{title}</span>
        <span>{detail}</span>
        {location ? (
          <span dir="ltr" className="wrap-anywhere text-muted-foreground select-text">
            {location}
          </span>
        ) : null}
        {onRetry || onOpenFile || openUrl || download ? (
          <span className={cn("flex flex-wrap items-center gap-1.5", !inSentence && "mt-1")}>
            {onRetry ? (
              <Button
                size="xs"
                variant="outline"
                disabled={retrying}
                onClick={(event) => press(event, () => void retry())}
              >
                <RotateCwIcon aria-hidden />
                {retrying ? gt`Retrying…` : gt`Retry`}
              </Button>
            ) : null}
            {onOpenFile ? (
              <Button size="xs" variant="outline" onClick={(event) => press(event, onOpenFile)}>
                <FileIcon aria-hidden />
                <T>Open file</T>
              </Button>
            ) : null}
            {openUrl ? (
              <Button
                size="xs"
                variant="outline"
                onClick={(event) =>
                  press(event, () => window.open(openUrl, "_blank", "noopener,noreferrer"))
                }
              >
                <ExternalLinkIcon aria-hidden />
                <T>Open in browser</T>
              </Button>
            ) : null}
            {download}
          </span>
        ) : null}
      </span>
    </span>
  );
}
