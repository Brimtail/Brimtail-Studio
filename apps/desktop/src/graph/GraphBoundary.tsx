import { Component, type ReactNode } from "react";

/** Catches a 3D graph that can't start (no WebGL), so the page can go back to the flat one. */
export default class GraphBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(e: unknown) {
    console.error("[graph] 3D failed:", e);
    this.props.onFail();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}
