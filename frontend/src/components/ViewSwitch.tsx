import { useState } from 'react';

export type ResultView = 'table' | 'graphs' | 'visualization';

const KEY = 'jj_cluster_view';       // the way clusters are shown; remembered in this browser only
const VIEWS: { key: ResultView; label: string; hint: string }[] = [
  { key: 'table', label: 'Table', hint: 'Every cluster in a list you can click' },
  { key: 'graphs', label: 'Graphs', hint: 'Simple charts: how big the clusters are, and which hold the most water' },
  { key: 'visualization', label: 'Visualization', hint: 'The villages on a map, with the villages and blocks that hold the most water' },
];

const read = (): ResultView => {
  try { const v = localStorage.getItem(KEY); return VIEWS.find(x => x.key === v)?.key ?? 'table'; } catch { return 'table'; }
};

/** The chosen way of looking at the clusters (table until the person picks another), kept for the next visit. */
export function useResultView(): [ResultView, (v: ResultView) => void] {
  const [view, set] = useState<ResultView>(read);
  return [view, v => { set(v); try { localStorage.setItem(KEY, v); } catch { /* private mode */ } }];
}

/** Three buttons: the same clusters as a table, as graphs, or as a visualization (villages on a map). */
export default function ViewSwitch({ view, onChange }: { view: ResultView; onChange: (v: ResultView) => void }) {
  const now = VIEWS.find(x => x.key === view);
  return (
    <div className="view-switch" role="group" aria-label="Show the clusters as">
      <b>Show the clusters as</b>
      <span className="seg">
        {VIEWS.map(x => <button key={x.key} type="button" aria-pressed={view === x.key} onClick={() => onChange(x.key)}>{x.label}</button>)}
      </span>
      <span className="small muted">{now?.hint}</span>
    </div>
  );
}
