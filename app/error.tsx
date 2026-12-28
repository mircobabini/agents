"use client";

import { useEffect } from "react";
import { AppErrorScreen } from "@/components/app-error-screen";

export default function Error({
  error,
  unstable_retry,
  reset,
}: {
  error: Error & { digest?: string };
  unstable_retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    console.error("App error boundary:", error);
  }, [error]);

  return <AppErrorScreen retry={unstable_retry ?? reset} />;
}
