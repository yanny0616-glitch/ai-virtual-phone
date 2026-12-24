"use client";

import { useEffect } from "react";

import { CrashScreen } from "@/components/crash-screen";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[Crash] 页面崩溃：", error);
  }, [error]);

  return <CrashScreen error={error} onRetry={reset} />;
}
