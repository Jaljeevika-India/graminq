import { useState, useMemo, type FormEvent } from 'react';
import Icon from '../components/Icon';
import { useAuth } from '../lib/auth';
import siteList from '../lib/sites.json';

const STATES = (siteList as { states: { name: string; code?: string }[] }[]).flatMap(s => s.states.map(x => x.name));

interface FeatureItem {
  id: string;
  badge: string;
  title: string;
  tagline: string;
  description: string;
  metrics: string;
  icon: 'target' | 'clusters' | 'route' | 'layers' | 'database';
  highlights: string[];
}

const PLATFORM_FEATURES: FeatureItem[] = [
  {
    id: 'candidate-finder',
    badge: 'Spatial Querying',
    title: 'Precision Candidate Finder',
    tagline: 'Filter millions of water bodies in milliseconds.',
    description: 'Instant PostGIS-backed spatial queries. Filter ponds by catchment surface area, road proximity (< 500m), waterbody classification, and past ground survey status.',
    metrics: '8.54 Lakh+ Waterbodies Indexed',
    icon: 'target',
    highlights: ['Area & perimeter metrics', 'Road distance KNN calculation', 'Live cross-district query'],
  },
  {
    id: 'cluster-planning',
    badge: 'Automated Grouping',
    title: 'Dynamic Cluster Planning',
    tagline: 'Group ponds into balanced work packages for teams.',
    description: 'PostGIS ST_ClusterDBSCAN combined with geometric bisection limits clusters to manageable team trips (e.g. 3–25 ponds) without crossing administrative block borders.',
    metrics: '< 1s Execution Time',
    icon: 'clusters',
    highlights: ['Strict boundary constraints', 'Orphan & leftover attachment', 'Capacity & width limits'],
  },
  {
    id: 'routing',
    badge: 'Field Dispatch',
    title: '2-Opt Turn-by-Turn Routing',
    tagline: 'Optimized visit order from road access to destination.',
    description: 'Heuristic TSP routing starts at the water body nearest to road access and traverses via 2-opt shortest paths. Exportable to GPX, KML, and direct Google Maps legs.',
    metrics: '8–15% Travel Time Saved',
    icon: 'route',
    highlights: ['Road-first entry points', 'Segmented Google Maps links', 'Offline GPX for OsmAnd'],
  },
  {
    id: 'packages',
    badge: 'Zero-Server Portability',
    title: 'Self-Contained .jjplan Packages',
    tagline: 'Complete GIS project snapshots in a single file.',
    description: 'Download the entire plan—water bodies, outlines, clusters, roads, and waterways—into an offline GeoJSON package for field tablets or QGIS inspection.',
    metrics: 'Under 4.5 MB Payload',
    icon: 'layers',
    highlights: ['Fully offline capable', 'Re-importable with full history', 'QGIS & Google Earth ready'],
  },
];

export default function Login() {
  const { login, register, offline } = useAuth();
  const [tab, setTab] = useState<'signin' | 'signup'>('signin');

  // Sign in state
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  // Sign up state
  const [regName, setRegName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirm, setRegConfirm] = useState('');
  const [regRole, setRegRole] = useState<'analyst' | 'field'>('analyst');

  const [err, setErr] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const [activeFeature, setActiveFeature] = useState(0);
  const [showInfoModal, setShowInfoModal] = useState(false);

  // Password strength gauge
  const passwordStrength = useMemo(() => {
    if (!regPassword) return 0;
    let s = 0;
    if (regPassword.length >= 8) s += 30;
    if (regPassword.length >= 12) s += 20;
    if (/[A-Z]/.test(regPassword)) s += 20;
    if (/[0-9]/.test(regPassword)) s += 15;
    if (/[^A-Za-z0-9]/.test(regPassword)) s += 15;
    return Math.min(s, 100);
  }, [regPassword]);

  const handleSignIn = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setSuccessMsg(null);
    try {
      await login(email.trim(), password);
    } catch (e: any) {
      setErr(e.message || 'Incorrect email or password. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignUp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    setSuccessMsg(null);

    if (regPassword.length < 8) {
      setErr('Password must be at least 8 characters long.');
      setBusy(false);
      return;
    }
    if (regPassword !== regConfirm) {
      setErr('Passwords do not match.');
      setBusy(false);
      return;
    }

    try {
      await register(regEmail.trim(), regPassword, regName.trim(), regRole);
      setSuccessMsg('Account created successfully! Logging you in…');
    } catch (e: any) {
      setErr(e.message || 'Could not create account. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-ultra">
      {/* LEFT: Rich Geospatial Platform Value Showcase */}
      <section className="auth-hero-ultra">
        {/* Top brand header */}
        <div className="hero-topbar">
          <div className="auth-brand-ultra">
            <img className="brand-mark-ultra" src="/jaljeevika-mark.png" width="42" height="42" alt="Jaljeevika" />
            <div className="brand-copy">
              <b>JALJEEVIKA</b>
              <span>Water Body Intelligence Platform</span>
            </div>
          </div>
          <div className="live-status-pill">
            <span className="live-dot" />
            <span>Production GIS Active</span>
          </div>
        </div>

        {/* Main Hero Value Proposition */}
        <div className="hero-center-content">
          <div className="hero-pill-badge">
            <Icon name="sparkles" size={14} />
            <span>Precision Geospatial Planning for Water & Aquaculture</span>
          </div>

          <h1 className="hero-headline">
            See Every Water Body.<br />
            <em>Plan the Work. Track the Impact.</em>
          </h1>

          <p className="hero-subhead">
            A high-performance Web GIS unifiying 8.54 lakh SAC & NWIC water bodies with state, district,
            block, and village boundaries. Group ponds into actionable work clusters, generate road-optimized
            visit orders, and equip field stewards with verifiable ground intelligence.
          </p>

          {/* Key Impact Metrics Tiles */}
          <div className="kpi-glass-grid">
            <div className="kpi-glass-card">
              <span className="kpi-metric">9,96,000+</span>
              <span className="kpi-label">Water Bodies Mapped</span>
              <span className="kpi-sub">SAC & NWIC Polygons</span>
            </div>
            <div className="kpi-glass-card">
              <span className="kpi-metric">6 States</span>
              <span className="kpi-label">Live Geospatial Coverage</span>
              <span className="kpi-sub">WB, MH, Bihar, MP, AP, TG</span>
            </div>
            <div className="kpi-glass-card">
              <span className="kpi-metric">2,23,500+</span>
              <span className="kpi-label">Administrative Units</span>
              <span className="kpi-sub">State to Village Boundaries</span>
            </div>
            <div className="kpi-glass-card">
              <span className="kpi-metric">&lt; 1 Second</span>
              <span className="kpi-label">Cluster Routing</span>
              <span className="kpi-sub">PostGIS DBSCAN + 2-Opt TSP</span>
            </div>
          </div>

          {/* Interactive Feature Showcase Carousel */}
          <div className="feature-showcase-box">
            <div className="showcase-nav">
              <div className="showcase-tabs">
                {PLATFORM_FEATURES.map((feat, i) => (
                  <button
                    key={feat.id}
                    type="button"
                    className={`showcase-tab-btn ${activeFeature === i ? 'active' : ''}`}
                    onClick={() => setActiveFeature(i)}
                  >
                    <Icon name={feat.icon} size={15} />
                    <span>{feat.title}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="specs-info-btn"
                onClick={() => setShowInfoModal(true)}
                title="View System Architecture & Specs"
              >
                <Icon name="info" size={15} />
                <span>Architecture & Specs</span>
              </button>
            </div>

            <div className="showcase-card">
              <div className="showcase-card-header">
                <div className="showcase-badge">{PLATFORM_FEATURES[activeFeature].badge}</div>
                <div className="showcase-metric-tag">{PLATFORM_FEATURES[activeFeature].metrics}</div>
              </div>
              <h3 className="showcase-card-title">{PLATFORM_FEATURES[activeFeature].tagline}</h3>
              <p className="showcase-card-desc">{PLATFORM_FEATURES[activeFeature].description}</p>
              <div className="showcase-highlights">
                {PLATFORM_FEATURES[activeFeature].highlights.map(h => (
                  <span key={h} className="highlight-pill">
                    <Icon name="check" size={13} />
                    <span>{h}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Coverage and Partners Strip */}
        <div className="hero-footer-strip">
          <div className="coverage-row">
            <span className="coverage-label">State Datasets Live:</span>
            {STATES.map(st => (
              <span key={st} className="state-badge-pill">
                <span className="state-dot" />
                {st}
              </span>
            ))}
          </div>
          <div className="mission-quote">
            “Empowering community aquaculture, fisheries cooperatives, and district administrations with scientific, spatial decision-making.”
          </div>
        </div>
      </section>

      {/* RIGHT: High-Converting Auth Experience (Sign In / Sign Up) */}
      <section className="auth-panel-ultra">
        <div className="auth-card-ultra">
          <div className="auth-card-top">
            <img className="auth-org-logo" src="/jaljeevika-logo.png" width="160" height="98" alt="Jaljeevika" />
            <div className="auth-title-group">
              <h2>{tab === 'signin' ? 'Welcome back' : 'Create an account'}</h2>
              <p className="auth-subtitle">
                {tab === 'signin'
                  ? 'Access the GIS platform to analyze water bodies and field plans.'
                  : 'Join Jaljeevika GIS to plan surveys, analyze watersheds, and coordinate field operations.'}
              </p>
            </div>

            {/* Segmented Tab Switcher */}
            <div className="auth-segmented-switch">
              <button
                type="button"
                className={`switch-btn ${tab === 'signin' ? 'active' : ''}`}
                onClick={() => { setTab('signin'); setErr(null); setSuccessMsg(null); }}
              >
                Sign In
              </button>
              <button
                type="button"
                className={`switch-btn ${tab === 'signup' ? 'active' : ''}`}
                onClick={() => { setTab('signup'); setErr(null); setSuccessMsg(null); }}
              >
                Create Account
              </button>
            </div>
          </div>

          {offline && (
            <div className="auth-notice warn">
              <Icon name="info" size={16} />
              <div>
                <strong>Server connection interrupted</strong>
                <p>The backend server is temporarily unreachable ({offline}). Your session is preserved.</p>
              </div>
            </div>
          )}

          {err && (
            <div className="auth-notice error" role="alert">
              <Icon name="info" size={16} />
              <span>{err}</span>
            </div>
          )}

          {successMsg && (
            <div className="auth-notice success" role="status">
              <Icon name="check" size={16} />
              <span>{successMsg}</span>
            </div>
          )}

          {tab === 'signin' ? (
            /* SIGN IN FORM */
            <form className="auth-form-ultra" onSubmit={handleSignIn}>
              <div className="form-field-group">
                <label className="field-label" htmlFor="signin-email">
                  <span>Work Email</span>
                </label>
                <div className="input-with-icon">
                  <span className="input-icon"><Icon name="user" size={16} /></span>
                  <input
                    id="signin-email"
                    type="email"
                    autoComplete="username"
                    placeholder="name@jaljeevika.org"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-field-group">
                <div className="field-label-row">
                  <label className="field-label" htmlFor="signin-pw">Password</label>
                </div>
                <div className="input-with-icon">
                  <span className="input-icon"><Icon name="shield" size={16} /></span>
                  <input
                    id="signin-pw"
                    type={show ? 'text' : 'password'}
                    autoComplete="current-password"
                    placeholder="••••••••••••"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="password-toggle-btn"
                    onClick={() => setShow(s => !s)}
                    aria-label={show ? 'Hide password' : 'Show password'}
                    tabIndex={-1}
                  >
                    <Icon name={show ? 'eyeOff' : 'eye'} size={17} />
                  </button>
                </div>
              </div>

              <button className="auth-submit-btn" type="submit" disabled={busy}>
                {busy ? (
                  <>
                    <span className="spin" aria-hidden="true" />
                    <span>Signing in…</span>
                  </>
                ) : (
                  <>
                    <span>Sign In to Platform</span>
                    <Icon name="zap" size={16} />
                  </>
                )}
              </button>
            </form>
          ) : (
            /* SIGN UP FORM */
            <form className="auth-form-ultra" onSubmit={handleSignUp}>
              <div className="form-field-group">
                <label className="field-label" htmlFor="reg-name">Full Name</label>
                <div className="input-with-icon">
                  <span className="input-icon"><Icon name="user" size={16} /></span>
                  <input
                    id="reg-name"
                    type="text"
                    autoComplete="name"
                    placeholder="e.g. Ramesh Kumar"
                    value={regName}
                    onChange={e => setRegName(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-field-group">
                <label className="field-label" htmlFor="reg-email">Work Email</label>
                <div className="input-with-icon">
                  <span className="input-icon"><Icon name="user" size={16} /></span>
                  <input
                    id="reg-email"
                    type="email"
                    autoComplete="email"
                    placeholder="name@organization.org"
                    value={regEmail}
                    onChange={e => setRegEmail(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="form-field-group">
                <label className="field-label">Platform Role</label>
                <div className="role-selector-grid">
                  <label className={`role-card-option ${regRole === 'analyst' ? 'selected' : ''}`}>
                    <input
                      type="radio"
                      name="role"
                      value="analyst"
                      checked={regRole === 'analyst'}
                      onChange={() => setRegRole('analyst')}
                    />
                    <div className="role-card-inner">
                      <div className="role-hd">
                        <Icon name="table" size={16} />
                        <strong>GIS Analyst & Planner</strong>
                      </div>
                      <span className="role-desc">Full access to candidate filters, cluster planning, exports & layers.</span>
                    </div>
                  </label>

                  <label className={`role-card-option ${regRole === 'field' ? 'selected' : ''}`}>
                    <input
                      type="radio"
                      name="role"
                      value="field"
                      checked={regRole === 'field'}
                      onChange={() => setRegRole('field')}
                    />
                    <div className="role-card-inner">
                      <div className="role-hd">
                        <Icon name="clipboard" size={16} />
                        <strong>Field Specialist</strong>
                      </div>
                      <span className="role-desc">Optimized for mobile ground surveys, GPS routes, and assigned stops.</span>
                    </div>
                  </label>
                </div>
              </div>

              <div className="form-field-group">
                <label className="field-label" htmlFor="reg-pw">Password</label>
                <div className="input-with-icon">
                  <span className="input-icon"><Icon name="shield" size={16} /></span>
                  <input
                    id="reg-pw"
                    type={show ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="At least 8 characters"
                    value={regPassword}
                    onChange={e => setRegPassword(e.target.value)}
                    required
                    minLength={8}
                  />
                  <button
                    type="button"
                    className="password-toggle-btn"
                    onClick={() => setShow(s => !s)}
                    aria-label={show ? 'Hide password' : 'Show password'}
                    tabIndex={-1}
                  >
                    <Icon name={show ? 'eyeOff' : 'eye'} size={17} />
                  </button>
                </div>

                {/* Password Strength Gauge */}
                {regPassword && (
                  <div className="strength-meter-box">
                    <div className="strength-bar-track">
                      <div
                        className={`strength-bar-fill ${passwordStrength >= 70 ? 'strong' : passwordStrength >= 40 ? 'medium' : 'weak'}`}
                        style={{ width: `${passwordStrength}%` }}
                      />
                    </div>
                    <span className="strength-label">
                      {passwordStrength >= 70 ? 'Strong password' : passwordStrength >= 40 ? 'Moderate' : 'Too weak (add symbols/numbers)'}
                    </span>
                  </div>
                )}
              </div>

              <div className="form-field-group">
                <label className="field-label" htmlFor="reg-confirm">Confirm Password</label>
                <div className="input-with-icon">
                  <span className="input-icon"><Icon name="shield" size={16} /></span>
                  <input
                    id="reg-confirm"
                    type={show ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Repeat password"
                    value={regConfirm}
                    onChange={e => setRegConfirm(e.target.value)}
                    required
                  />
                  {regConfirm && (
                    <span className="input-match-indicator">
                      {regPassword === regConfirm ? (
                        <span className="ok-icon" title="Passwords match"><Icon name="check" size={15} /></span>
                      ) : (
                        <span className="err-icon" title="Passwords do not match">✕</span>
                      )}
                    </span>
                  )}
                </div>
              </div>

              <button className="auth-submit-btn" type="submit" disabled={busy}>
                {busy ? (
                  <>
                    <span className="spin" aria-hidden="true" />
                    <span>Creating account…</span>
                  </>
                ) : (
                  <>
                    <span>Create Free Account</span>
                    <Icon name="check" size={16} />
                  </>
                )}
              </button>
            </form>
          )}

          <div className="auth-card-footer">
            <p className="security-notice">
              <Icon name="shield" size={14} />
              <span>Enterprise PostGIS encryption & role-based access control.</span>
            </p>
          </div>
        </div>
      </section>

      {/* MODAL: Full Project Architecture & Methodology */}
      {showInfoModal && (
        <div className="modal-back" onClick={() => setShowInfoModal(false)}>
          <div className="modal info-specs-modal" onClick={e => e.stopPropagation()}>
            <div className="hd modal-header-ultra">
              <div className="modal-title-wrap">
                <div className="modal-badge">System Architecture & Method</div>
                <h3>Jaljeevika Water Body Intelligence GIS</h3>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowInfoModal(false)}
                aria-label="Close dialog"
              >
                <Icon name="x" size={18} />
              </button>
            </div>

            <div className="bd modal-body-ultra">
              <section className="modal-section">
                <h4>1. National Data Foundations</h4>
                <p>
                  Built by integrating the <strong>Space Applications Centre (ISRO SAC)</strong> and <strong>National Water Informatics Centre (NWIC)</strong> satellite inventories across Bihar, Maharashtra, Telangana, Andhra Pradesh, and West Bengal (~8.54 lakh water bodies).
                </p>
                <div className="specs-pill-grid">
                  <div className="spec-item">
                    <strong>Source Data Preserved</strong>
                    <span>Raw polygons, source IDs and attributes are never overwritten; derived attributes sit side-by-side.</span>
                  </div>
                  <div className="spec-item">
                    <strong>Census 2011 Administrative Units</strong>
                    <span>533 blocks and ~45,600 village polygons with boundary topological indexing.</span>
                  </div>
                </div>
              </section>

              <section className="modal-section">
                <h4>2. High-Performance PostGIS MVT Pipeline</h4>
                <p>
                  Polygons are never downloaded en-masse to the client. Dynamic vector tiles are compiled on-the-fly in PostGIS via <code>ST_AsMVT</code> with zoom-dependent resolution:
                </p>
                <ul className="modal-bullet-list">
                  <li><strong>Zoom ≤ 10:</strong> Clustered density views and counts per boundary.</li>
                  <li><strong>Zoom 11–12:</strong> Centroid points with instant metadata tooltips.</li>
                  <li><strong>Zoom ≥ 13:</strong> Real geometric polygon boundaries with road/drainage layers.</li>
                </ul>
              </section>

              <section className="modal-section">
                <h4>3. Work Cluster Planning & 2-Opt Optimization</h4>
                <p>
                  Groups nearby water bodies using PostGIS <code>ST_ClusterDBSCAN</code> constrained within block or village boundaries. Chains exceeding size limits (default 25) or maximum width are partitioned via 2-means geometric cuts. Visit orders are generated starting from the water body nearest to road access and optimized using a 2-opt traversal heuristic.
                </p>
              </section>

              <section className="modal-section">
                <h4>4. Portable .jjplan Geospatial Package</h4>
                <p>
                  Each plan can be saved as a self-contained <code>.jjplan.geojson</code> snapshot containing water bodies, road/canal layers, and worker assignments, viewable in QGIS, Google Earth, or right in the web app without server uploads.
                </p>
              </section>
            </div>

            <div className="ft modal-footer-ultra">
              <button className="primary" type="button" onClick={() => setShowInfoModal(false)}>
                Got it, Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
