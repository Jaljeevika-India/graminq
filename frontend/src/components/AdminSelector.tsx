import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { sites } from '../lib/sites';
import type { AdminLevel, Region } from '../lib/filters';
import type { AdminUnit } from '../lib/types';
import { MultiSelect, type MultiOption } from './MultiSelect';
import PanchayatHowTo from './PanchayatHowTo';
import StateLoader from './StateLoader';

// Lists are cached for the page's lifetime (and by the browser: the API sends Cache-Control). After a
// state is loaded or unloaded the lists change, so `bust` makes the next requests new URLs.
const cache = new Map<string, Promise<AdminUnit[]>>();
const BUST_KEY = 'jj_admin_lists_v';          // survives the reload after a state is loaded (per browser tab)
let bust = (() => { try { return sessionStorage.getItem(BUST_KEY) ?? ''; } catch { return ''; } })();
function load(path: string): Promise<AdminUnit[]> {
  const url = bust ? `${path}${path.includes('?') ? '&' : '?'}v=${bust}` : path;
  if (!cache.has(url)) cache.set(url, api<AdminUnit[]>(url).catch(e => { cache.delete(url); throw e; }));
  return cache.get(url)!;
}
// a state loaded or unloaded while this page was elsewhere: the next lists must be fetched anew
window.addEventListener('jj:states-changed', () => {
  cache.clear(); bust = String(Date.now());
  try { sessionStorage.setItem(BUST_KEY, bust); } catch { /* private mode */ }
});
const byParent = (list: AdminUnit[], key: 'district_id' | 'block_id') => {
  const m = new Map<number, AdminUnit[]>();
  for (const u of list) { const k = u[key]; if (k != null) { let a = m.get(k); if (!a) m.set(k, a = []); a.push(u); } }
  return m;
};
const byName = (a: AdminUnit, b: AdminUnit) => a.name.localeCompare(b.name);
const union = (lists: AdminUnit[][]) => {
  const seen = new Set<number>(), out: AdminUnit[] = [];
  for (const l of lists) for (const u of l) if (!seen.has(u.id)) { seen.add(u.id); out.push(u); }
  return out.sort(byName);
};
function bboxOf(units: AdminUnit[]): AdminUnit['bbox'] {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const u of units) if (u.bbox) { b[0] = Math.min(b[0], u.bbox[0]); b[1] = Math.min(b[1], u.bbox[1]); b[2] = Math.max(b[2], u.bbox[2]); b[3] = Math.max(b[3], u.bbox[3]); }
  return Number.isFinite(b[0]) ? (b as AdminUnit['bbox']) : null;
}
const ORDER: AdminLevel[] = ['state', 'district', 'block', 'panchayat', 'village'];

/** State → District → Block → (Panchayat) → Village, each a multi-select of the areas the app holds (no free-text
 *  place search: people choose from what is there).
 *  Fast by loading ahead: a state's blocks come in one request, a district's villages in one request,
 *  so choosing blocks or villages normally needs no request at all. */
export default function AdminSelector({ value, onChange, onZoom, alwaysShowPanchayat, layout = 'stack' }: {
  value: Region; onChange: (r: Region) => void; onZoom?: (bbox: AdminUnit['bbox']) => void;
  /** the Panchayat box is shown even when no gram panchayat boundaries are loaded (disabled, and says so) */
  alwaysShowPanchayat?: boolean;
  /** 'stack': the boxes in two columns under each other (side panels); 'bar': all of them in one row (a bar across the top) */
  layout?: 'stack' | 'bar';
}) {
  const [states, setStates] = useState<AdminUnit[]>([]);
  const [districts, setDistricts] = useState<AdminUnit[]>([]);
  const [blocks, setBlocks] = useState<AdminUnit[]>([]);
  const [panchayats, setPanchayats] = useState<AdminUnit[]>([]);
  const [villages, setVillages] = useState<AdminUnit[]>([]);
  const [busy, setBusy] = useState<Record<'states' | 'districts' | 'blocks' | 'villages', boolean>>(
    { states: true, districts: false, blocks: false, villages: false });
  const [err, setErr] = useState<string | null>(null);
  const stateBlocks = useRef(new Map<number, Promise<Map<number, AdminUnit[]>>>());     // state -> district -> blocks
  const districtVillages = useRef(new Map<number, Promise<Map<number, AdminUnit[]>>>()); // district -> block -> villages
  const blocksFor = useRef<string | null>(null);   // the chosen districts the blocks list belongs to
  const mark = (k: keyof typeof busy, v: boolean) => setBusy(b => (b[k] === v ? b : { ...b, [k]: v }));
  const fail = (e: Error) => setErr(e.message);

  // states kept on another site (one database each): listed too, and choosing one opens that site
  const remote = sites.remoteStates();
  const sel = (l: AdminLevel) => value[l] ?? [];
  const stateIds = value.state?.length ? value.state : states.length === 1 ? [states[0].id] : [];
  const kState = stateIds.join(','), kDistrict = sel('district').join(','), kBlock = sel('block').join(',');

  const blocksOfState = (sid: number) => {
    let p = stateBlocks.current.get(sid);
    if (!p) {
      p = load(`/blocks?state_id=${sid}`).then(all => byParent(all, 'district_id'));
      p.catch(() => stateBlocks.current.delete(sid));
      stateBlocks.current.set(sid, p);
    }
    return p;
  };
  const villagesOfDistrict = (did: number) => {
    let p = districtVillages.current.get(did);
    if (!p) {
      p = load(`/villages?district_id=${did}`).then(v => byParent(v, 'block_id'));
      p.catch(() => districtVillages.current.delete(did));
      districtVillages.current.set(did, p);
    }
    return p;
  };

  useEffect(() => {
    // always fresh, never from the browser's cache: a state added online must show at once (an older version
    // of the API let browsers keep this list for a day)
    api<AdminUnit[]>(`/states?fresh=${Date.now()}`, { cache: 'no-store' })
      .then(all => setStates(all.filter(s => !sites.elsewhere(s.id)))).catch(fail)
      .finally(() => mark('states', false));
  }, []);

  // districts of the chosen state(s), and all their blocks in the same breath
  useEffect(() => {
    let live = true;
    mark('districts', true);
    const lists = stateIds.length ? stateIds.map(s => load(`/districts?state_id=${s}`)) : [load('/districts')];
    Promise.all(lists).then(ls => { if (live) setDistricts(union(ls)); }).catch(fail)
      .finally(() => { if (live) mark('districts', false); });
    stateIds.forEach(s => blocksOfState(s).catch(() => undefined));
    return () => { live = false; };
  }, [kState, states.length]);  // eslint-disable-line react-hooks/exhaustive-deps

  // blocks of the chosen districts (from the state's list when it is there); start their villages
  useEffect(() => {
    let live = true;
    const ds = sel('district');
    setBlocks([]);
    if (!ds.length) { mark('blocks', false); return; }
    mark('blocks', true);
    const stateOf = new Map(districts.map(d => [d.id, d.state_id ?? stateIds[0]]));
    Promise.all(ds.map(async d => {
      const sid = stateOf.get(d);
      const pre = sid ? await blocksOfState(sid).then(m => m.get(d)).catch(() => undefined) : undefined;
      return pre ?? load(`/blocks?district_id=${d}`);
    })).then(ls => { if (live) setBlocks(union(ls)); }).catch(fail)
      .finally(() => { if (live) { blocksFor.current = kDistrict; mark('blocks', false); } });
    ds.forEach(d => villagesOfDistrict(d).catch(() => undefined));
    return () => { live = false; };
  }, [kDistrict, districts.length]);  // eslint-disable-line react-hooks/exhaustive-deps

  // villages of the chosen blocks: normally already here from the district's list
  useEffect(() => {
    let live = true;
    const bs = sel('block');
    setVillages([]); setPanchayats([]);
    if (!bs.length) { mark('villages', false); return; }
    mark('villages', true);
    // a link that opens with blocks chosen: wait for the blocks list, which says each block's district (else
    // every block's villages would be asked for separately)
    if (busy.blocks || (kDistrict && blocksFor.current !== kDistrict)) return;
    const districtOf = new Map(blocks.map(b => [b.id, b.district_id]));
    Promise.all(bs.map(async b => {
      const did = districtOf.get(b);
      return [b, did ? await villagesOfDistrict(did).then(m => m.get(b)).catch(() => undefined) : undefined] as const;
    })).then(async pre => {
      const missing = pre.filter(([, v]) => !v).map(([b]) => b).sort((x, y) => x - y);
      const groups: number[][] = [];
      for (let i = 0; i < missing.length; i += 150) groups.push(missing.slice(i, i + 150));
      const rest = await Promise.all(groups.map(g => load(`/villages?block_id=${g.join(',')}`)));
      if (live) setVillages(union([...pre.map(([, v]) => v ?? []), ...rest]));
    }).catch(fail).finally(() => { if (live) mark('villages', false); });
    // all the chosen blocks' panchayats in one request (one per block made 14 requests for a district)
    const sorted = [...bs].sort((x, y) => x - y), groups: number[][] = [];
    for (let i = 0; i < sorted.length; i += 150) groups.push(sorted.slice(i, i + 150));
    Promise.all(groups.map(g => load(`/panchayats?block_id=${g.join(',')}`).catch(() => [] as AdminUnit[])))
      .then(ls => { if (live) setPanchayats(union(ls)); });
    return () => { live = false; };
  }, [kBlock, blocks.length, busy.blocks]);  // eslint-disable-line react-hooks/exhaustive-deps

  const lists: Record<AdminLevel, AdminUnit[]> = { state: states, district: districts, block: blocks, panchayat: panchayats, village: villages };
  const parentKey: Partial<Record<AdminLevel, 'state_id' | 'district_id' | 'block_id'>> =
    { district: 'state_id', block: 'district_id', panchayat: 'block_id', village: 'block_id' };

  /** New choice at one level: lower levels keep only what still lies inside it. */
  const pick = (level: AdminLevel, ids: number[]) => {
    const away = level === 'state' ? remote.find(r => ids.includes(r.id)) : undefined;
    if (away) { window.location.href = away.href; return; }
    const next: Region = { ...value, [level]: ids.length ? ids : undefined };
    let parents = ids;
    for (const k of ORDER.slice(ORDER.indexOf(level) + 1)) {
      const pk = parentKey[k];
      const cur = value[k] ?? [];
      const keep = !parents.length || !pk ? [] : cur.filter(id => {
        const u = lists[k].find(x => x.id === id);
        const parent = u?.[pk];
        return parent != null && (k === 'village' ? (next.block ?? []).includes(parent) : parents.includes(parent));
      });
      next[k] = keep.length ? keep : undefined;
      if (k !== 'panchayat') parents = keep;
    }
    onChange(next);
    const target = ids.length ? lists[level].filter(u => ids.includes(u.id)) : [];
    if (target.length) onZoom?.(bboxOf(target));
    else {
      const up = ORDER.slice(0, ORDER.indexOf(level)).reverse().find(l => value[l]?.length);
      const back = up ? lists[up].filter(u => value[up]!.includes(u.id)) : states;
      const b = bboxOf(back);
      if (b) onZoom?.(b);
    }
  };

  const useOptions = (list: AdminUnit[], level: AdminLevel): MultiOption[] => useMemo(() => list.map(u => ({
    id: u.id, name: u.name + (u.code && level === 'village' ? ` (${u.code})` : ''),
    // with several parents chosen, say which one each option belongs to
    hint: level === 'village' && sel('block').length > 1 ? u.block_name
        : level === 'block' && sel('district').length > 1 ? u.district_name : null,
  })), [list, level, kDistrict, kBlock]);  // eslint-disable-line react-hooks/exhaustive-deps
  const oState = useOptions(states, 'state'), oDistrict = useOptions(districts, 'district'), oBlock = useOptions(blocks, 'block');
  const oVillage = useOptions(villages, 'village'), oPanch = useOptions(panchayats, 'panchayat');
  const oStateAll: MultiOption[] = [...oState,
    ...remote.map(r => ({ id: r.id, name: `${r.name} ↗`, hint: `opens the ${r.site.label} site` }))];

  const mState = (
    <MultiSelect id="sel-state" label="State" noun="state" options={oStateAll} value={sel('state')} onChange={ids => pick('state', ids)}
      loading={busy.states} disabled={oStateAll.length <= 1}
      allLabel={states.length === 1 ? states[0].name : states.length ? `All ${states.length} states` : 'States'} />);
  const mDistrict = (
    <MultiSelect id="sel-district" label="District" noun="district" options={oDistrict} value={sel('district')} onChange={ids => pick('district', ids)}
      loading={busy.districts} allLabel={`All ${districts.length || ''} districts`} />);
  const mBlock = (
    <MultiSelect id="sel-block" label="Block" noun="block" options={oBlock} value={sel('block')} onChange={ids => pick('block', ids)}
      loading={busy.blocks} disabled={!sel('district').length}
      allLabel={sel('district').length ? `All ${blocks.length} blocks` : 'Choose district first'} />);
  const mVillage = (
    <MultiSelect id="sel-village" label="Village" noun="village" options={oVillage} value={sel('village')} onChange={ids => pick('village', ids)}
      loading={busy.villages} disabled={!sel('block').length}
      allLabel={sel('block').length ? `All ${villages.length} villages` : 'Choose block first'} />);
  const mPanchayat = panchayats.length > 0 ? (
    <MultiSelect id="sel-panchayat" label="Panchayat" noun="panchayat" options={oPanch} value={sel('panchayat')}
      onChange={ids => pick('panchayat', ids)} allLabel={`All ${panchayats.length} panchayats`} />
  ) : alwaysShowPanchayat ? (
    <MultiSelect id="sel-panchayat" label="Gram panchayat" noun="gram panchayat" options={[]} value={[]} onChange={() => undefined}
      disabled loading={busy.villages} allLabel={sel('block').length ? 'None loaded' : 'Choose block first'} />
  ) : null;
  const noPanchayats = panchayats.length === 0 && alwaysShowPanchayat && sel('block').length > 0 && !busy.villages && (
    <p className="hint">No gram panchayat boundaries are loaded for the chosen blocks, so panchayats cannot be chosen or counted yet. <PanchayatHowTo /></p>
  );
  const note = remote.length > 0 && (
    <p className="small" style={{ margin: '6px 0 0' }}>
      Also on {remote.length === 1 ? 'another site' : 'other sites'}:{' '}
      {remote.map((r, i) => <span key={r.id}>{i > 0 && ' · '}<a href={r.href}><b>{r.name}</b> ↗</a></span>)}
      <span className="muted"> (same email and password)</span>
    </p>
  );
  const loader = (
    <StateLoader stateId={value.state?.length === 1 ? value.state[0] : undefined} onLoaded={() => {
      cache.clear(); bust = String(Date.now());
      try { sessionStorage.setItem(BUST_KEY, bust); } catch { /* private mode: the lists refresh within 5 min */ }
      window.location.reload();
    }} />
  );

  if (layout === 'bar') {
    return (
      <div className="an-where-wrap">
        {err && <p className="hint err">Could not load boundaries: {err}</p>}
        <div className="an-where">
          <div>{mState}</div><div>{mDistrict}</div><div>{mBlock}</div><div>{mVillage}</div>{mPanchayat && <div>{mPanchayat}</div>}
        </div>
        {noPanchayats}
        {note}
        {loader}
      </div>
    );
  }

  return (
    <div>
      {err && <p className="hint err">Could not load boundaries: {err}</p>}
      <div className="row"><div>{mState}</div><div>{mDistrict}</div></div>
      {note}
      {loader}
      <div className="row"><div>{mBlock}</div><div>{mVillage}</div></div>
      {mPanchayat}
      {noPanchayats}
    </div>
  );
}
