import { Component, type ReactNode } from "react";

/** Keeps one broken page from blanking the whole window; shows the error instead. */
export class PageErrorBoundary extends Component<{ children: ReactNode; name: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[Brimtail] The ${this.props.name} page crashed:`, error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="max-w-lg rounded-lg border border-red-500/30 bg-panel p-5">
          <h2 className="font-semibold">The {this.props.name} page hit an error</h2>
          <p className="mt-1 text-xs text-muted">The rest of the app still works. Your data is safe. Tell Claude what you were doing and this message:</p>
          <pre className="prose-pre mt-3 max-h-40 overflow-auto rounded-md border border-line bg-panel-2 p-2.5 font-mono text-[11.5px]">{String(this.state.error?.message ?? this.state.error)}</pre>
          <button className="mt-3 rounded-md bg-accent px-3 h-8 text-[13px] font-medium text-white" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
        </div>
      </div>
    );
  }
}
