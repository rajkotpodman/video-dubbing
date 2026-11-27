import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Top-level render error boundary: when any page/wizard throws an uncaught render error,
 * displays a recoverable fallback UI instead of crashing to a blank screen.
 * Copy bypasses i18n — the translation layer itself may be the crash source, so the fallback UI stays zero-dependency.
 */
export default class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error('Uncaught render error:', error, info.componentStack);
  }

  private handleReload = () => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center gap-4 bg-background p-8 text-foreground">
        <h1 className="text-lg font-semibold">
          Something went wrong
        </h1>
        <p className="max-w-md break-all text-center text-sm text-muted-foreground">
          {this.state.error.message}
        </p>
        <button
          type="button"
          onClick={this.handleReload}
          className="rounded-md border border-border bg-secondary px-4 py-2 text-sm hover:bg-secondary/80"
        >
          Reload
        </button>
      </div>
    );
  }
}
