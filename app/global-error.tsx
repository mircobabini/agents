"use client";

import { useEffect } from "react";
import { AppErrorScreen } from "@/components/app-error-screen";

export default function GlobalError({
  error,
  unstable_retry,
  reset,
}: {
  error: Error & { digest?: string };
  unstable_retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    console.error("Global error boundary:", error);
  }, [error]);

  // global-error replaces the root layout, so it must render html/body itself.
  return (
    <html lang="en">
      <body style={{ margin: 0 }}>
        <AppErrorScreen retry={unstable_retry ?? reset} />
      </body>
    </html>
  );
}
