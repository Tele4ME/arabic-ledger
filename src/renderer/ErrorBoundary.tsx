import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props { children: ReactNode; /** shown in the message so users know which screen failed */ label?: string; /** 'page' keeps the sidebar alive; 'root' is the last line of defence */ level?: 'page' | 'root' }
interface State { error: Error | null }

const ar = () => document.documentElement.lang !== 'en';

/**
 * A crash in one screen (bad API payload, a render bug) must not take the whole app — and the user's unsaved work in other
 * windows — down. App.tsx remounts the boundary per page (key), so navigating away is itself the "reset".
 * Only the message is shown; stack traces stay in the console (nothing leaves the machine).
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };
  static getDerivedStateFromError(error: Error): State { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('[ui-crash]', this.props.label ?? '', error, info.componentStack); }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const a = ar();
    return (
      <div className="crash" role="alert">
        <h2>{a ? 'حدث خطأ في هذه الشاشة' : 'This screen hit a problem'}</h2>
        <p className="muted">{a ? 'بياناتك المحفوظة لم تتأثر. يمكنك إعادة المحاولة أو الانتقال إلى شاشة أخرى.' : 'Your saved data is not affected. You can retry or open another screen.'}</p>
        <pre className="small" dir="ltr">{error.message}</pre>
        <div className="row">
          <button className="btn primary" onClick={() => this.setState({ error: null })}>{a ? 'إعادة المحاولة' : 'Retry'}</button>
          {this.props.level === 'root' && <button className="btn" onClick={() => location.reload()}>{a ? 'إعادة تحميل التطبيق' : 'Reload app'}</button>}
        </div>
      </div>
    );
  }
}
