const nf = (d: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: d, minimumFractionDigits: 0 });

export const fmt = (n: number | null | undefined, d = 0) => (n == null || Number.isNaN(n) ? '—' : nf(d).format(n));

export const fmtHa = (n: number | null | undefined) =>
  n == null ? '—' : n >= 100 ? `${fmt(n, 0)} ha` : n >= 10 ? `${fmt(n, 1)} ha` : n >= 0.1 ? `${fmt(n, 2)} ha` : `${fmt(n, 3)} ha`;

/** Areas are stored in hectares; cluster planning shows acres (1 ha = 2.4710538 acres, the international acre). */
export const ACRES_PER_HA = 2.4710538146716534;
export const haToAcres = (ha: number) => ha * ACRES_PER_HA;
export const acresToHa = (ac: number) => ac / ACRES_PER_HA;
export const fmtAcres = (ha: number | null | undefined) => {
  if (ha == null) return '—';
  const a = ha * ACRES_PER_HA;
  const text = fmt(a, a >= 100 ? 0 : a >= 10 ? 1 : a >= 0.1 ? 2 : 3);
  return `${text} ${text === '1' ? 'acre' : 'acres'}`;
};

export const fmtDist = (m: number | null | undefined) =>
  m == null ? '—' : m >= 1000 ? `${fmt(m / 1000, 1)} km` : `${fmt(m, 0)} m`;

export const fmtBytes = (b: number | null | undefined) =>
  b == null ? '—' : b > 1e9 ? `${fmt(b / 1e9, 1)} GB` : b > 1e6 ? `${fmt(b / 1e6, 1)} MB` : `${fmt(b / 1e3, 0)} KB`;

export const fmtDate = (s: string | null | undefined) =>
  s ? new Date(s).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';

export const LABELS: Record<string, string> = {
  not_surveyed: 'Not surveyed', surveyed: 'Surveyed', needs_verification: 'Needs verification',
  none: 'None', required: 'Intervention required', in_progress: 'Work in progress', completed: 'Work completed',
  admin: 'Admin', analyst: 'GIS Analyst', field: 'Field Worker',
  waterbody: 'Water bodies', road: 'Roads', river: 'Rivers', stream: 'Streams', canal: 'Canals', dam: 'Dams',
  wetland: 'Wetlands', railway: 'Railways', settlement: 'Settlements', school: 'Schools',
  field_visit: 'Field visits', other: 'Other',
  state: 'State', district: 'District', block: 'Block', panchayat: 'Panchayat', village: 'Village',
};
export const label = (k: string | null | undefined) => (k ? LABELS[k] ?? k : '—');
