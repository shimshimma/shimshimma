"use client";

import React from "react";

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export default class FirebaseErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    let display = error?.message || "Unexpected workspace error.";
    try {
      const parsed = JSON.parse(display) as { error?: string; operationType?: string; path?: string };
      if (parsed && typeof parsed.error === "string") {
        display = `Firestore ${parsed.operationType ?? "operation"} failed${parsed.path ? ` (${parsed.path})` : ""}: ${parsed.error}`;
      }
    } catch {
      // Plain error message
    }
    return { hasError: true, message: display };
  }

  override componentDidCatch(error: Error) {
    console.error("Studio ErrorBoundary caught:", error);
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div className="cs-empty" role="alert">
          <h2 className="cs-display cs-empty-title">Workspace hit a snag</h2>
          <p className="cs-meta cs-empty-copy cs-mt-xs cs-mb-md">{this.state.message}</p>
          <button
            type="button"
            className="cs-btn cs-btn-primary"
            onClick={() => this.setState({ hasError: false, message: "" })}
          >
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
