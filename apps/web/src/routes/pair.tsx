import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import { useEffect } from "react";

import {
  HostedPairingRouteSurface,
  PairingPendingSurface,
  PairingRouteSurface,
} from "../components/auth/PairingRouteSurface";

export const Route = createFileRoute("/pair")({
  beforeLoad: async ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status === "hosted-pairing") {
      return {
        authGateState,
      };
    }

    // "guest" gets here only when a link on the guest page is preloaded. Sending it to "/" would
    // loop, because "/" sends it back here and a preload follows redirects without a limit.
    if (authGateState.status === "authenticated" || authGateState.status === "hosted-static") {
      throw redirect({ to: "/", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: PairRouteView,
  pendingComponent: PairRoutePendingView,
});

function PairRouteView() {
  const router = useRouter();
  const { authGateState } = Route.useRouteContext();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hashchange listener reloads the page when a pairing link is opened while /pair is already mounted
  useEffect(() => {
    const onHashChange = () => {
      const hashOnly = new URL(window.location.href);
      hashOnly.search = "";
      if (getPairingTokenFromUrl(hashOnly)) window.location.reload();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  if (!authGateState || authGateState.status === "guest") {
    return null;
  }

  if (authGateState.status === "hosted-pairing") {
    return <HostedPairingRouteSurface />;
  }

  return (
    <PairingRouteSurface
      auth={authGateState.auth}
      onAuthenticated={() => {
        // Recreate the connection so WebSocket and cached scopes use the new pairing cookie.
        router.history.replace("/");
        router.history.flush();
        window.location.reload();
      }}
      {...(authGateState.errorMessage ? { initialErrorMessage: authGateState.errorMessage } : {})}
    />
  );
}

function PairRoutePendingView() {
  return <PairingPendingSurface />;
}
