import { useEffect, useState } from 'react';
import { api, post, attempt, setCurrency, useToasts } from './api';
import { Dashboard } from './pages/Dashboard';
import { Printers, PrinterDetail } from './pages/Printers';
import { Filament } from './pages/Filament';
import { Prints } from './pages/Prints';
import { Library } from './pages/Library';
import { Orders } from './pages/Orders';
import { Maintenance } from './pages/Maintenance';
import { Settings } from './pages/Settings';
import { ClearPage, SearchPalette } from './pages/Flow';
import { Icon } from './icons';

const THEMES = ['auto', 'light', 'dark'] as const;
const THEME_LABEL = { auto: 'Auto', light: 'Light', dark: 'Dark' };

const NAV: [string, string][] = [
  ['', 'Dashboard'], ['printers', 'Printers'], ['prints', 'Prints'], ['filament', 'Filament'],
  ['library', 'Library'], ['orders', 'Orders'], ['maintenance', 'Maintenance'], ['settings', 'Settings'],
];

function useHash() {
  const [hash, setHash] = useState(location.hash.slice(2));
  useEffect(() => {
    const on = () => setHash(location.hash.slice(2));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

function Login({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [password, setPassword] = useState('');
  return (
    <div className="login">
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (await attempt(() => post(setup ? '/auth/login' : '/auth/setup', { password }))) onDone();
      }}>
        <div className="brand"><img src="/favicon.svg" alt="" /> PrintDeck</div>
        <p>{setup ? 'Sign in to continue.' : 'Welcome. Choose a password to protect this app (at least 8 characters).'}</p>
        <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password" />
        <button className="primary">{setup ? 'Sign in' : 'Set password'}</button>
      </form>
      <Toasts />
    </div>
  );
}

function Toasts() {
  const toasts = useToasts();
  return <div className="toasts">{toasts.map((t) => <div key={t.id} className={'toast ' + t.kind}>{t.text}</div>)}</div>;
}

export function App() {
  const [auth, setAuth] = useState<{ setup: boolean; authed: boolean } | null>(null);
  const [menu, setMenu] = useState(false);
  const [searching, setSearching] = useState(false);
  const [theme, setTheme] = useState<(typeof THEMES)[number]>(() => (THEMES as readonly string[]).includes(localStorage.getItem('pd-theme') ?? '') ? (localStorage.getItem('pd-theme') as any) : 'auto');
  const [counts, setCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    if (theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    localStorage.setItem('pd-theme', theme);
  }, [theme]);
  const hash = useHash();
  const check = () => api('/auth/status').then(setAuth);
  useEffect(() => {
    check();
    window.addEventListener('pd-unauthorized', check);
    return () => window.removeEventListener('pd-unauthorized', check);
  }, []);
  useEffect(() => {
    if (auth?.authed) api('/settings').then((s) => {
      setCurrency(s.currency);
      // Remember the address the app is used at, for links in notifications.
      if (!s.app_url && location.hostname !== 'localhost') api('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app_url: location.origin }) }).catch(() => {});
    }).catch(() => {});
  }, [auth?.authed]);
  useEffect(() => setMenu(false), [hash]);
  // Small counts in the menu for things that need attention.
  useEffect(() => {
    if (!auth?.authed) return;
    const load = () => api('/dashboard').then((d) => setCounts({ prints: d.to_review, filament: d.low_spools.length, maintenance: d.maintenance_due.length })).catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [auth?.authed, hash]);

  if (!auth) return null;
  if (!auth.authed) return <Login setup={auth.setup} onDone={check} />;

  const [section, param, sub] = hash.split('/');
  const page =
    section === 'printers' ? (param ? <PrinterDetail id={Number(param)} /> : <Printers />)
    : section === 'clear' ? <ClearPage id={Number(param)} />
    : section === 'filament' ? <Filament view={param} id={Number(sub) || 0} />
    : section === 'prints' ? <Prints key={hash} view={param} id={Number(sub) || 0} />
    : section === 'library' ? <Library id={Number(param) || 0} />
    : section === 'orders' ? <Orders id={Number(param) || 0} />
    : section === 'maintenance' ? <Maintenance />
    : section === 'settings' ? <Settings />
    : <Dashboard />;

  return (
    <div className="shell">
      <aside className={menu ? 'open' : ''}>
        <div className="brand"><img src="/favicon.svg" alt="" /> PrintDeck</div>
        <button className="ghost search-btn" onClick={() => { setSearching(true); setMenu(false); }}><span><Icon name="search" size={16} /> Search</span><kbd>Ctrl K</kbd></button>
        <nav>
          {NAV.map(([k, label]) => (
            <a key={k} href={'#/' + k} className={section === k ? 'active' : ''}>
              <Icon name={k || "dashboard"} size={24} /><span>{label}</span>{counts[k] > 0 && <em title="Needs attention">{counts[k]}</em>}
            </a>
          ))}
        </nav>
        <button className="ghost signout" title="Change between light, dark and following the device" onClick={() => setTheme(THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length])}>
          <Icon name={theme === 'auto' ? 'auto' : theme === 'light' ? 'sun' : 'moon'} /> Theme: {THEME_LABEL[theme]}
        </button>
        <button className="ghost signout" onClick={() => post('/auth/logout').then(check)}><Icon name="signout" /> Sign out</button>
      </aside>
      {menu && <div className="scrim" onClick={() => setMenu(false)} />}
      <main>
        <div className="topbar">
          <button className="icon" onClick={() => setMenu(!menu)} aria-label="Menu"><Icon name="menu" size={24} /></button>
          <span className="brand"><img src="/favicon.svg" alt="" /> PrintDeck</span>
          <button className="icon" onClick={() => setSearching(true)} aria-label="Search"><Icon name="search" size={24} /></button>
        </div>
        {page}
      </main>
      <SearchPalette open={searching} setOpen={setSearching} />
      <Toasts />
    </div>
  );
}
