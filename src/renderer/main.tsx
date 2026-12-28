import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { UnlockPage } from './windows/UnlockPage';
import { QueryProvider } from './query';
import { ErrorBoundary } from './ErrorBoundary';
import { isWindowKind } from './windowKind';
import './styles/app.css';

/** One bundle, six surfaces. main.ts loads index.html#win-<kind>; authorisation is enforced in the main process regardless of this routing. */
const raw = location.hash.replace('#win-', '');
createRoot(document.getElementById('root')!).render(
  <React.StrictMode><ErrorBoundary level="root" label={raw}><QueryProvider>
    {raw === 'unlock' ? <UnlockPage /> : <App kind={isWindowKind(raw) ? raw : 'main'} />}
  </QueryProvider></ErrorBoundary></React.StrictMode>);
