"use client";

import { CopyCrashReportButton, describeCrashError } from "@/components/app-crash-boundary";

const buttonStyle = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  height: 40,
  borderRadius: 20,
  border: "1px solid rgba(255,255,255,0.2)",
  background: "rgba(255,255,255,0.08)",
  color: "#fff",
  fontSize: 14,
  cursor: "pointer",
} as const;

/** 整个界面都没法显示时的最后一屏。样式全部内联：出错时全局样式表不一定在。 */
export function CrashScreen({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = describeCrashError(error);
  return (
    <main style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "100dvh", padding: "0 28px", background: "#0c0c12", color: "#e8e8ef", fontFamily: "system-ui, sans-serif" }}>
      <div role="alert" style={{ width: "100%", maxWidth: 340, textAlign: "center" }}>
        <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 12 }}>小手机出错了</div>
        <div style={{ fontSize: 13, lineHeight: 1.8, opacity: 0.75, marginBottom: 14 }}>
          界面没能显示出来，已保存的数据都还在。先点「重新打开」，不行再刷新页面。
          <br />请不要清除网站数据，那样会把聊天记录一起删掉。
        </div>
        <div style={{ fontSize: 11, lineHeight: 1.6, opacity: 0.6, wordBreak: "break-word", marginBottom: 20 }}>{message}</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <button type="button" style={buttonStyle} onClick={onRetry}>重新打开</button>
          <button type="button" style={buttonStyle} onClick={() => window.location.reload()}>刷新页面</button>
          <CopyCrashReportButton where="整个界面" info={{ error: message }} style={buttonStyle} />
        </div>
      </div>
    </main>
  );
}
