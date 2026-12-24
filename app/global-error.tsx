"use client";

import { useEffect } from "react";

import { CrashScreen } from "@/components/crash-screen";

// 根布局本身出错时由这里接管，要自带 html / body
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[Crash] 根布局崩溃：", error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body style={{ margin: 0 }}>
        <CrashScreen error={error} onRetry={reset} />
      </body>
    </html>
  );
}
