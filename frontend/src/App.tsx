import { lazy, Suspense, useEffect, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import Icon, { type IconName } from './components/Icon';
import { useAuth } from './lib/auth';
import { label } from './lib/format';
import siteList from './lib/sites.json';
import Dashboard from './pages/Dashboard';
import { SkeletonPage } from './components/Skeleton';
import TopProgress from './components/TopProgress';
import Login from './pages/Login';

const Explorer = lazy(() => import('./pages/Explorer'));
const AnalyticsDashboard = lazy(() => import('./pages/AnalyticsDashboard'));
const Visualization = lazy(() => import('./pages/Visualization'));
const Upload = lazy(() => import('./pages/Upload'));
const Layers = lazy(() => import('./pages/Layers'));
const Admin = lazy(() => import('./pages/Admin'));
const WaterbodyDetails = lazy(() => import('./pages/WaterbodyDetails'));
const MyWork = lazy(() => import('./pages/MyWork'));
const ClusterPlanning = lazy(() => import('./pages/ClusterPlanning'));
const QuickView = lazy(() => import('./pages/QuickView'));

/** the states the platform covers (every site's states, lib/sites.json) */
const COVERAGE = (siteList as { states: { name: string }[] }[]).flatMap(s => s.states.map(x => x.name));

// the side menu can be folded to icons; remembered in this browser only
const SLIM_KEY = 'jj_rail_slim';
const readSlim = () => { try { return localStorage.getItem(SLIM_KEY) === '1'; } catch { return false; } };

interface NavItem { to: string; text: string; icon: IconName; show: boolean }

export default function App() {
  const { user, loading, logout, can } = useAuth();
  const [menu, setMenu] = useState(false);
  const [slim, setSlim] = useState(readSlim);
  const loc = useLocation();
  useEffect(() => { setMenu(false); }, [loc.pathname]);
  useEffect(() => {
    if (!menu) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [menu]);

  if (loading) return (
    <div className="login" aria-busy="true">
      <TopProgress />
      <p className="splash" role="status"><span className="spin" aria-hidden="true" /> Opening Jaljeevika…</p>
    </div>
  );
  if (!user) return <Login />;

  // filters travel between screens in the query string
  const keep = (path: string) => {
    let s = ['/', '/explorer', '/clusters', '/dashboard', '/visualization'].includes(loc.pathname) && !loc.search.includes('plan=') ? loc.search : '';
    if (user?.role === 'field' && !s && (path === '/' || path === '/explorer')) {
      s = '?assigned=all';
    }
    return { pathname: path, search: s };
  };
  const groups: { title: string; items: NavItem[] }[] = [
    { title: 'Overview', items: [
      { to: '/dashboard', text: 'Dashboard', icon: 'dashboard', show: can('admin', 'analyst') },
      { to: '/visualization', text: 'Visualization', icon: 'chart', show: can('admin', 'analyst') },
      { to: '/', text: 'Map Explorer', icon: 'map', show: true },
      { to: '/my-work', text: 'My work', icon: 'clipboard', show: user.role === 'field' },
      { to: '/explorer', text: 'Water Bodies', icon: 'table', show: true },
    ] },
    { title: 'Planning', items: [
      { to: '/clusters', text: 'Cluster Planning', icon: 'clusters', show: can('admin', 'analyst') },
      { to: '/quick-view', text: 'Quick view', icon: 'zap', show: can('admin', 'analyst') },
    ] },
    { title: 'Data', items: [
      { to: '/upload', text: 'Data Upload', icon: 'upload', show: can('admin') },
      { to: '/layers', text: 'Layers', icon: 'layers', show: can('admin', 'analyst') },
    ] },
    { title: 'Administration', items: [
      { to: '/admin', text: 'Admin', icon: 'sliders', show: can('admin', 'analyst') },
    ] },
  ];
  const shown = groups.map(g => ({ ...g, items: g.items.filter(i => i.show) })).filter(g => g.items.length);
  const here = loc.pathname.startsWith('/waterbodies/') ? { group: 'Overview', text: 'Water body details' }
    : shown.flatMap(g => g.items.map(i => ({ group: g.title, text: i.text, to: i.to }))).find(i => i.to === loc.pathname)
      ?? { group: 'Overview', text: 'Map Explorer' };
  const name = user.full_name || user.email;
  const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
  const toggleSlim = () => setSlim(v => {
    try { localStorage.setItem(SLIM_KEY, v ? '0' : '1'); } catch { /* private mode */ }
    return !v;
  });

  return (
    <div className={'shell' + (slim ? ' slim' : '') + (menu ? ' menu-open' : '')}>
      <aside className="rail">
        <NavLink to="/" className="rail-brand" title="Jaljeevika">
          <img className="brand-mark" src="/jaljeevika-mark.png" width="34" height="34" alt="" />
          <div><b>JALJEEVIKA</b><span>Water Body Intelligence</span></div>
        </NavLink>
        <nav className="nav" aria-label="Main">
          {shown.map(g => (
            <div key={g.title} className="nav-group">
              <div className="nav-title">{g.title}</div>
              {g.items.map(i => (
                <NavLink key={i.to} to={keep(i.to)} end={i.to === '/'} title={slim ? i.text : undefined} onClick={() => setMenu(false)}>
                  <Icon name={i.icon} /><span className="nav-text">{i.text}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="rail-foot">
          <button className="rail-btn" onClick={toggleSlim} title={slim ? 'Expand menu' : undefined}>
            <Icon name={slim ? 'expand' : 'collapse'} /><span className="nav-text">{slim ? 'Expand menu' : 'Collapse menu'}</span>
          </button>
        </div>
      </aside>
      <button className="rail-scrim" aria-label="Close menu" tabIndex={-1} onClick={() => setMenu(false)} />

      <div className="main">
        <header className="topbar">
          <button className="menu-btn icon-btn" aria-expanded={menu} aria-label="Menu" onClick={() => setMenu(m => !m)}><Icon name="menu" /></button>
          <div className="crumbs">
            <span className="eyebrow">{here.group}</span>
            <span className="here">{here.text}</span>
          </div>
          <div className="top-actions">
            {COVERAGE.length > 0 && (
              <span className="status-chip" title={COVERAGE.join(' · ')}><Icon name="globe" size={16} />{COVERAGE.length} states</span>
            )}
            <div className="userchip">
              <span className="avatar" aria-hidden="true">{initials}</span>
              <span className="who"><b>{name}</b><span>{label(user.role)}</span></span>
              <button className="icon-btn ghost" onClick={logout} title="Sign out" aria-label="Sign out"><Icon name="logout" size={18} /></button>
            </div>
          </div>
        </header>
        <TopProgress />
        <main className="content" style={loc.pathname === '/' ? { overflow: 'hidden', position: 'relative' } : undefined}>
          <Suspense fallback={<SkeletonPage map={false} />}>
            <Routes>
              <Route path="/" element={<Dashboard />} />
              {can('admin', 'analyst') && <Route path="/dashboard" element={<AnalyticsDashboard />} />}
              {can('admin', 'analyst') && <Route path="/visualization" element={<Visualization />} />}
              <Route path="/my-work" element={<MyWork />} />
              <Route path="/explorer" element={<Explorer />} />
              <Route path="/waterbodies/:id" element={<WaterbodyDetails />} />
              {can('admin', 'analyst') && <Route path="/clusters" element={<ClusterPlanning />} />}
              {can('admin', 'analyst') && <Route path="/quick-view" element={<QuickView />} />}
              {can('admin', 'analyst') && <Route path="/layers" element={<Layers />} />}
              {can('admin', 'analyst') && <Route path="/admin" element={<Admin />} />}
              {can('admin') && <Route path="/upload" element={<Upload />} />}
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </main>
      </div>
    </div>
  );
}
