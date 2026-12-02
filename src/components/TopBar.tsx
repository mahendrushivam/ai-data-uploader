import type { ReactNode } from 'react';
import type { Session } from '../types';
import { navigate, useRoute } from '../router';
import { useAiAvailable } from '../lib/ai';

export function Logo() {
  return (
    <span className="logo" onClick={() => navigate('/')} role="link">
      <span className="logo-mark">▦</span> DataDesk
    </span>
  );
}

export function TopBar({ session, onLogout, children }: { session: Session; onLogout: () => void; children?: ReactNode }) {
  const [page] = useRoute();
  const onTemplates = page === 'templates';
  const onSettings = page === 'settings';
  // Settings holds the AI providers (M6), so it only appears when the AI features are on.
  const aiOn = useAiAvailable();
  return (
    <header className="topbar">
      <Logo />
      <nav className="nav-tabs">
        <a href="#/" className={onTemplates || onSettings ? '' : 'on'}>
          Uploads
        </a>
        <a href="#/templates" className={onTemplates ? 'on' : ''}>
          Templates
        </a>
        {(aiOn || onSettings) && (
          <a href="#/settings/ai" className={onSettings ? 'on' : ''}>
            Settings
          </a>
        )}
      </nav>
      <div className="topbar-center">{children}</div>
      <div className="topbar-user">
        <span className="avatar" title={session.email}>
          {session.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="user-name">{session.name}</span>
        <button className="btn ghost sm" onClick={onLogout}>
          Sign out
        </button>
      </div>
    </header>
  );
}
