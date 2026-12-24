"use client";

// 内置 APP 和桌面组件的崩溃兜底。没有这层时，任何一个 APP 渲染抛错都会让整台「手机」
// 变成 Next 自带的英文报错页，正在放的音乐、后台任务、别处没保存的内容一起丢。
// 自定义 APP、工坊、扩展插件页有各自的边界（带专门的自救按钮），不走这里。

import { Component, useState, type CSSProperties, type ErrorInfo, type ReactNode } from "react";
import { Check, Copy, TriangleAlert } from "lucide-react";

export type CrashInfo = { error: string; componentStack?: string };

export function describeCrashError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export function buildCrashReport(where: string, info: CrashInfo): string {
  return [
    `位置：${where}`,
    `时间：${new Date().toISOString()}`,
    `错误：${info.error}`,
    info.componentStack ? `组件栈：${info.componentStack.split("\n").slice(0, 12).join("\n")}` : "",
    typeof navigator !== "undefined" ? `UA：${navigator.userAgent}` : "",
  ].filter(Boolean).join("\n");
}

export function CopyCrashReportButton({ where, info, className, style }: {
  where: string;
  info: CrashInfo;
  className?: string;
  style?: CSSProperties;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const text = buildCrashReport(where, info);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // 复制失败就把文本摊开，用户还能手动选中
      window.prompt("复制下面的错误信息：", text);
    }
  };
  return (
    <button type="button" className={className} style={style} onClick={() => void copy()}>
      {copied ? <Check size={15} /> : <Copy size={15} />}
      {copied ? "已复制" : "复制错误信息"}
    </button>
  );
}

type AppCrashBoundaryProps = {
  appName: string;
  closeLabel?: string;
  onClose: () => void;
  children: ReactNode;
};

type AppCrashBoundaryState = { crash: CrashInfo | null };

export class AppCrashBoundary extends Component<AppCrashBoundaryProps, AppCrashBoundaryState> {
  state: AppCrashBoundaryState = { crash: null };

  static getDerivedStateFromError(error: unknown): AppCrashBoundaryState {
    return { crash: { error: describeCrashError(error) } };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[AppCrash] 「${this.props.appName}」崩溃：`, error, info.componentStack);
    this.setState({ crash: { error: describeCrashError(error), componentStack: info.componentStack ?? undefined } });
  }

  render(): ReactNode {
    const { crash } = this.state;
    if (!crash) return this.props.children;
    const { appName, closeLabel = "返回桌面", onClose } = this.props;
    return (
      <div className="custom-app-failure" role="alert">
        <div className="custom-app-failure-card">
          <span className="custom-app-failure-icon"><TriangleAlert size={22} strokeWidth={2.2} /></span>
          <strong>「{appName}」出错了</strong>
          <p className="custom-app-failure-hint">只有这个应用受影响，其他应用照常能用，已保存的记录都还在。</p>
          <ul className="custom-app-failure-errors"><li>{crash.error}</li></ul>
          <div className="custom-app-failure-actions">
            <button type="button" className="custom-app-failure-primary" onClick={onClose}>{closeLabel}</button>
            <button type="button" className="custom-app-failure-secondary" onClick={() => this.setState({ crash: null })}>重新打开</button>
            <CopyCrashReportButton where={appName} info={crash} className="custom-app-failure-secondary" />
          </div>
        </div>
      </div>
    );
  }
}

type WidgetCrashBoundaryProps = {
  /** 组件配置变了就重试一次渲染 */
  resetKey: unknown;
  children: ReactNode;
};

export class WidgetCrashBoundary extends Component<WidgetCrashBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("[WidgetCrash] 桌面组件崩溃：", error, info.componentStack);
  }

  componentDidUpdate(previous: WidgetCrashBoundaryProps): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        style={{
          display: "flex",
          width: "100%",
          height: "100%",
          alignItems: "center",
          justifyContent: "center",
          padding: 8,
          borderRadius: 16,
          fontSize: 11,
          textAlign: "center",
          color: "var(--c-text, #797E85)",
          background: "var(--c-card, rgba(255,255,255,0.7))",
        }}
      >
        这个组件出错了，长按桌面可以编辑或删除
      </div>
    );
  }
}
