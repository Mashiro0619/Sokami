import "./styles.css";
import { LucideProvider } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { createTranslator, detectInitialLocale } from "./i18n.ts";

interface BoundaryState {
  readonly error: Error | null;
}

class RootErrorBoundary extends Component<{ readonly children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep UI recoverable without crashing silently into a blank page.
  }

  override render(): ReactNode {
    if (this.state.error === null) return this.props.children;
    const t = createTranslator(detectInitialLocale());
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-bg px-4 text-center text-fg">
        <div className="w-full max-w-md rounded-2xl border border-border bg-surface p-6 shadow-xl">
          <h1 className="text-base font-semibold">{t("error.crashTitle")}</h1>
          <p className="mt-2 break-words text-xs text-muted">{this.state.error.message}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-accent-fg hover:opacity-90"
          >
            {t("error.reload")}
          </button>
        </div>
      </div>
    );
  }
}

const rootEl = document.getElementById("root");
if (rootEl === null) {
  throw new Error("Missing #root mount element");
}
createRoot(rootEl).render(
  <StrictMode>
    <RootErrorBoundary>
      <LucideProvider strokeWidth={1.75}>
        <App />
      </LucideProvider>
    </RootErrorBoundary>
  </StrictMode>,
);
