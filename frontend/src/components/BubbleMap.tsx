import maplibregl, { type Map as MLMap } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { fmt } from '../lib/format';
import { acresOf, bubbleRadius, keyOf, type VillageRow } from '../lib/villageCharts';

const INDIA: [number, number, number, number] = [68.1, 6.7, 97.4, 35.7];
const OMT_URL = 'https://tiles.openfreemap.org/planet';     // the same free OpenStreetMap vector tiles as the main map
const BUBBLE = '#0A6E7A';
const PICKED = '#E3A712';
const MAX_PX = 17;                 // the biggest village at the usual zoom; circles grow a little as the map is zoomed in

// the circle's size follows the water area (property r); zooming in makes every circle a little bigger, so villages that overlap at the first view can be told apart
const RADIUS = ['interpolate', ['linear'], ['zoom'], 8, ['*', ['get', 'r'], 0.7], 11, ['*', ['get', 'r'], 1.2], 14, ['*', ['get', 'r'], 2]] as any;

interface Tip { x: number; y: number; name: string; block: string | null; ponds: number; acres: number }

const inClass = (...c: string[]) => ['in', ['get', 'class'], ['literal', c]] as any;

/**
 * Where the water is: one circle per village, its area following the village's water area (so a village with four times the water looks
 * four times as big), on a quiet light base map. Hover for the numbers; click to pick a village (the other charts follow).
 */
export default function BubbleMap({ rows, selectedKey, onSelect, focus }: {
  rows: VillageRow[]; selectedKey: string | null; onSelect: (key: string | null) => void;
  /** a block to stand out: its villages are drawn in this colour, the others fade, and the map moves to them */
  focus?: { block: string; colour: string } | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const pick = useRef(onSelect);
  pick.current = onSelect;
  const [ready, setReady] = useState(false);
  const [tip, setTip] = useState<Tip | null>(null);
  const placed = useMemo(() => rows.filter(r => r.lon != null && r.lat != null), [rows]);
  const maxAcres = useMemo(() => Math.max(0, ...placed.map(acresOf)), [placed]);

  useEffect(() => {
    const map = new maplibregl.Map({
      container: box.current!,
      style: {
        version: 8,
        glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
        sources: { omt: { type: 'vector', url: OMT_URL } },
        layers: [
          { id: 'bg', type: 'background', paint: { 'background-color': '#EEF2F3' } },
          { id: 'grass', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: inClass('grass', 'farmland', 'scrub'), paint: { 'fill-color': '#E7EEE1', 'fill-opacity': 0.8 } },
          { id: 'wood', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: inClass('wood', 'forest'), paint: { 'fill-color': '#DCE8DC', 'fill-opacity': 0.9 } },
          { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#B9DAE5' } },
          { id: 'place', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 4, filter: inClass('city', 'town'),
            layout: { 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']], 'text-font': ['Open Sans Semibold'], 'text-size': 11, 'text-max-width': 8 },
            paint: { 'text-color': '#3E5560', 'text-halo-color': 'rgba(255,255,255,.92)', 'text-halo-width': 1.4 } },
        ],
      },
      bounds: INDIA, fitBoundsOptions: { padding: 10 }, maxZoom: 15, attributionControl: { compact: true },
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    const ro = new ResizeObserver(() => map.resize());
    ro.observe(box.current!);
    map.on('load', () => {
      map.addSource('villages', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: 'key' });
      map.addLayer({ id: 'vb', type: 'circle', source: 'villages', layout: { 'circle-sort-key': ['-', 0, ['get', 'r']] },
        paint: { 'circle-radius': RADIUS, 'circle-color': BUBBLE, 'circle-opacity': 0.55, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 } });
      map.addLayer({ id: 'vb-focus', type: 'circle', source: 'villages', filter: ['==', ['get', 'block'], '\u0000'],
        paint: { 'circle-radius': RADIUS, 'circle-color': PICKED, 'circle-opacity': 0.8, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 } });
      map.addLayer({ id: 'vb-pick', type: 'circle', source: 'villages', filter: ['==', ['get', 'key'], ''],
        paint: { 'circle-radius': RADIUS, 'circle-color': PICKED, 'circle-opacity': 0.8, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'vb-label', type: 'symbol', source: 'villages', minzoom: 10,
        layout: { 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': 11, 'text-offset': [0, 0.9], 'text-anchor': 'top', 'text-max-width': 8 },
        paint: { 'text-color': '#0B2230', 'text-halo-color': 'rgba(255,255,255,.95)', 'text-halo-width': 1.4 } });
      map.on('mousemove', 'vb', e => {
        const f = e.features?.[0];
        if (!f) return;
        map.getCanvas().style.cursor = 'pointer';
        const p = f.properties as any;
        setTip({ x: e.originalEvent.clientX, y: e.originalEvent.clientY, name: p.name, block: p.block || null, ponds: Number(p.ponds), acres: Number(p.acres) });
      });
      map.on('mouseleave', 'vb', () => { map.getCanvas().style.cursor = ''; setTip(null); });
      map.on('click', 'vb', e => { const k = e.features?.[0]?.properties?.key; if (k != null) pick.current(String(k)); });
      setReady(true);
    });
    return () => { ro.disconnect(); map.remove(); mapRef.current = null; setReady(false); };
  }, []);

  // the circles: biggest first underneath, so a small village is never hidden by a big one
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const features = placed.map(r => ({
      type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [r.lon!, r.lat!] },
      properties: { key: keyOf(r), name: r.name, block: r.block ?? '', ponds: r.ponds, acres: Math.round(acresOf(r) * 10) / 10, r: bubbleRadius(acresOf(r), maxAcres, MAX_PX) },
    }));
    (map.getSource('villages') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection', features });
  }, [placed, maxAcres, ready]);

  // the block in focus: its villages in its colour, the rest faded, and the map moves to them (or back to all of them)
  const focusBlock = focus?.block ?? null;
  const focusColour = focus?.colour ?? PICKED;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    map.setFilter('vb-focus', ['==', ['get', 'block'], focusBlock ?? '\u0000']);
    map.setPaintProperty('vb-focus', 'circle-color', focusColour);
    map.setPaintProperty('vb', 'circle-opacity', focusBlock ? 0.22 : 0.55);
    const mine = placed.filter(r => (focusBlock ? r.block === focusBlock : true));
    if (!mine.length) return;
    const b = new maplibregl.LngLatBounds();
    for (const r of mine) b.extend([r.lon!, r.lat!]);
    map.fitBounds(b, { padding: 60, maxZoom: focusBlock ? 11 : 12, duration: focusBlock ? 450 : 0 });
  }, [focusBlock, focusColour, placed, ready]);

  // the picked village: highlighted, and the map moves to it
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    map.setFilter('vb-pick', ['==', ['get', 'key'], selectedKey ?? '']);
    const r = selectedKey ? placed.find(x => keyOf(x) === selectedKey) : null;
    if (r) map.easeTo({ center: [r.lon!, r.lat!], duration: 350 });
  }, [selectedKey, placed, ready]);

  const sample = maxAcres > 0 ? [maxAcres, maxAcres / 4, maxAcres / 16] : [];
  return (
    <div>
      <div className="vc-map">
        <div ref={box} className="vc-map-in" role="img" aria-label={`Map of ${fmt(placed.length)} villages, each a circle sized by its water area`} />
        {!placed.length && <div className="vc-map-empty">No village positions to show.</div>}
      </div>
      {sample.length > 0 && (
        <div className="bubble-legend" aria-hidden="true">
          <span className="muted small">Circle size = water area</span>
          {sample.map(a => {
            const d = 2 * bubbleRadius(a, maxAcres, MAX_PX);
            return <span key={a} className="bl"><i style={{ width: d, height: d }} />{fmt(a, a >= 100 ? 0 : 1)} acres</span>;
          })}
        </div>
      )}
      {tip && (
        <div className="chart-tip" style={{ left: tip.x + 14, top: tip.y + 10 }}>
          <b>{tip.name}</b>{tip.block && <><br />{tip.block}</>}
          <br />{fmt(tip.ponds)} water bodies · {fmt(tip.acres, tip.acres >= 100 ? 0 : 1)} acres
          <br /><span style={{ opacity: .75 }}>Click to pick</span>
        </div>
      )}
    </div>
  );
}
