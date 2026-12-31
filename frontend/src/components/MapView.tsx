import maplibregl, { type Map as MLMap, type MapGeoJSONFeature } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import { absoluteApi, api, getToken } from '../lib/api';
import { ACRES_PER_HA, fmt, fmtAcres, fmtDist, fmtHa, label } from '../lib/format';
import { DETAIL_STATUSES } from './FarmerDetails';
import { measure } from '../lib/geo';

export type BBox = [number, number, number, number];
const INDIA: BBox = [68.1, 6.7, 97.4, 35.7];
// first view: the extent of the loaded water bodies (any state), shared by every map on the page
let dataExtent: Promise<BBox | null> | null = null;

const BASES = {
  sat: { tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], attribution: 'Imagery © Esri, Maxar, Earthstar Geographics', maxzoom: 19 },
};
// free elevation tiles (AWS Open Data "Terrain Tiles"): relief shading and the 3D view
const DEM = { type: 'raster-dem' as const, tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
  encoding: 'terrarium' as const, tileSize: 256, maxzoom: 15,
  attribution: 'Terrain: <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noopener">Mapzen, AWS Open Data</a>' };

// Base maps: satellite (with place names on top), or drawn from the OpenFreeMap vector tiles in our own colours.
// OpenStreetMap's country borders are not drawn: the app's own (Survey of India) boundaries are the only ones shown.
type Base = 'sat' | 'light' | 'dark' | 'terrain';
const BASE_OPTIONS: { key: Base; label: string }[] = [
  { key: 'sat', label: 'Satellite' }, { key: 'light', label: 'Light' }, { key: 'dark', label: 'Dark' }, { key: 'terrain', label: 'Terrain' },
];
const PALETTE: Record<Exclude<Base, 'sat'>, Record<'bg' | 'wood' | 'grass' | 'built' | 'park' | 'water' | 'building' | 'label' | 'halo' | 'road', string>> = {
  light: { bg: '#EEF2F3', wood: '#DCE8DC', grass: '#E7EEE1', built: '#E8E6E2', park: '#D9EAD9', water: '#B9DAE5',
           building: '#DEDFDC', label: '#3E5560', halo: 'rgba(255,255,255,.92)', road: '#C3CDD2' },
  dark: { bg: '#0A1A22', wood: '#0F2527', grass: '#0E2128', built: '#13242C', park: '#0F2A2A', water: '#0D3848',
          building: '#18303A', label: '#A9C6CF', halo: 'rgba(6,25,34,.92)', road: '#2C4855' },
  terrain: { bg: '#EDEFE7', wood: '#CADFC1', grass: '#DCE8CE', built: '#E6E2DC', park: '#CDE3C6', water: '#AFD3E2',
             building: '#DAD8D2', label: '#3A4F3F', halo: 'rgba(255,255,255,.9)', road: '#C9BFA9' },
};
const BASE_FILLS = ['base-wood', 'base-grass', 'base-built', 'base-park', 'base-water', 'base-building'];
// water bodies in clusters: lighter for a few, deeper for many
const CLUSTER_COLOR = ['step', ['get', 'count'], '#1FB8CC', 25, '#119FB3', 150, '#0B8699', 1000, '#0A6E7A', 5000, '#085563'] as any;
// water bodies the team uploaded (not the NWIC / SAC layer: tile property up), in their own colour
const UPLOADED_COLOR = '#9B5CFF';
const LOC_COLOR = '#1F9D6B';          // locations that meet the Dashboard's criteria
const isUp = ['==', ['get', 'up'], true] as any;
const CLUSTER_RADIUS = ['interpolate', ['linear'], ['sqrt', ['get', 'count']], 1, 9, 10, 15, 40, 26, 90, 36] as any;

const readPref = <T extends string>(key: string, ok: readonly string[], fallback: T): T => {
  try { const v = localStorage.getItem(key); return v && ok.includes(v) ? v as T : fallback; } catch { return fallback; }
};

/** The vector base map: land cover, water, buildings and town names, under everything else. */
function addBaseLayers(map: maplibregl.Map) {
  map.addSource('omt', { type: 'vector', url: OMT_URL });
  const cls = (...c: string[]) => ['in', ['get', 'class'], ['literal', c]] as any;
  const fill = (id: string, layer: string, filter: any, minzoom = 0, opacity: any = 1) =>
    map.addLayer({ id, type: 'fill', source: 'omt', 'source-layer': layer, minzoom, ...(filter ? { filter } : {}),
                   layout: { visibility: 'none' }, paint: { 'fill-color': '#EEF2F3', 'fill-opacity': opacity } });
  fill('base-grass', 'landcover', cls('grass', 'farmland', 'scrub'), 0, .8);
  fill('base-wood', 'landcover', cls('wood', 'forest'), 0, .9);
  fill('base-built', 'landuse', cls('residential', 'suburb', 'neighbourhood', 'commercial', 'industrial'), 8, .9);
  fill('base-park', 'park', null, 6, .8);
  map.addLayer({ id: 'base-hillshade', type: 'hillshade', source: 'dem-hs', layout: { visibility: 'none' },
                 paint: { 'hillshade-exaggeration': .45, 'hillshade-shadow-color': '#4E5E52', 'hillshade-highlight-color': '#FFFFFF' } });
  fill('base-water', 'water', null);
  fill('base-building', 'building', null, 14, ['interpolate', ['linear'], ['zoom'], 14, .4, 16, .9]);
  map.addLayer({ id: 'base-place', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 4,
    filter: ['in', ['get', 'class'], ['literal', ['city', 'town']]],
    layout: { 'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name:latin'], ['get', 'name']], 'text-font': ['Open Sans Semibold'],
              'text-size': ['interpolate', ['linear'], ['zoom'], 5, ['match', ['get', 'class'], 'city', 12, 10], 10, ['match', ['get', 'class'], 'city', 16, 13]],
              'text-letter-spacing': .02, 'text-max-width': 8, 'symbol-sort-key': ['coalesce', ['get', 'rank'], 99] },
    paint: { 'text-color': '#3E5560', 'text-halo-color': 'rgba(255,255,255,.92)', 'text-halo-width': 1.4 } });
}

const CAT_COLOR: Record<string, string> = {
  road: '#F4F1EA', river: '#2F7DD1', stream: '#6FA8DC', canal: '#1F8FB8', dam: '#4A4A4A', wetland: '#4FB3A9',
  railway: '#3B3B3B', settlement: '#C0662B', school: '#6D3B5E', field_visit: '#E3A712', other: '#8C6BA3',
};

// Nationwide OpenStreetMap vector tiles (OpenFreeMap: free, no key). Roads, rivers, canals, streams,
// railways and wetlands are drawn from these in the browser, for all of India, without our database.
const OMT_URL = 'https://tiles.openfreemap.org/planet';
const OMT_CATS = ['road', 'river', 'canal', 'stream', 'railway', 'wetland'];
const isOsmCopy = (r: { name: string }) => /^OSM /i.test(r.name);   // our DB copies of the same OSM data

export interface RefLayer { id: number; name: string; category: string; is_active: boolean; geometry_types: string[] | null }

type LayerKey = 'state' | 'district' | 'block' | 'village' | 'panchayat' | 'labels' | 'wb' | 'loc' | 'ov'
  | 'jj_surveyed' | 'jj_required' | 'jj_completed' | 'jj_visits' | 'drawn' | `cat_${string}`;

const GROUPS: { title: string; items: { key: LayerKey; label: string; swatch: string; kind?: 'line' | 'dot' }[] }[] = [
  { title: 'Administrative', items: [
    { key: 'state', label: 'States', swatch: '#FFFFFF', kind: 'line' },
    { key: 'district', label: 'Districts', swatch: '#F2C4E4', kind: 'line' },
    { key: 'block', label: 'Blocks', swatch: '#D7B8EC', kind: 'line' },
    { key: 'village', label: 'Villages', swatch: '#D9E3DF', kind: 'line' },
    { key: 'panchayat', label: 'Panchayats', swatch: '#F08A45', kind: 'line' },
    { key: 'labels', label: 'Place names', swatch: '#16302E' },
  ] },
  { title: 'Water', items: [
    { key: 'wb', label: 'Water bodies', swatch: '#16C5D8' },
    { key: 'cat_river', label: 'Rivers', swatch: CAT_COLOR.river, kind: 'line' },
    { key: 'cat_stream', label: 'Streams', swatch: CAT_COLOR.stream, kind: 'line' },
    { key: 'cat_canal', label: 'Canals', swatch: CAT_COLOR.canal, kind: 'line' },
    { key: 'cat_dam', label: 'Dams', swatch: CAT_COLOR.dam, kind: 'dot' },
    { key: 'cat_wetland', label: 'Wetlands', swatch: CAT_COLOR.wetland },
  ] },
  { title: 'Infrastructure', items: [
    { key: 'cat_road', label: 'Roads', swatch: CAT_COLOR.road, kind: 'line' },
    { key: 'cat_railway', label: 'Railways', swatch: CAT_COLOR.railway, kind: 'line' },
    { key: 'cat_settlement', label: 'Settlements', swatch: CAT_COLOR.settlement },
    { key: 'cat_school', label: 'Schools', swatch: CAT_COLOR.school, kind: 'dot' },
  ] },
  { title: 'Dashboard', items: [
    { key: 'loc', label: 'Qualifying locations', swatch: LOC_COLOR },
    { key: 'ov', label: 'Generated clusters', swatch: '#E3A712' },
  ] },
  { title: 'Jaljeevika', items: [
    { key: 'jj_surveyed', label: 'Surveyed water bodies', swatch: '#2E7D4F', kind: 'dot' },
    { key: 'jj_required', label: 'Intervention required', swatch: '#B0417E', kind: 'dot' },
    { key: 'jj_completed', label: 'Work completed', swatch: '#1E5FB4', kind: 'dot' },
    { key: 'jj_visits', label: 'Field visits', swatch: '#E3A712', kind: 'dot' },
    { key: 'drawn', label: 'Drawn boundaries', swatch: '#84CC16' },
  ] },
];

const DEFAULT_ON: LayerKey[] = ['state', 'district', 'block', 'village', 'panchayat', 'labels', 'wb', 'loc', 'ov', 'cat_road',
  'cat_river', 'cat_canal', 'jj_surveyed', 'jj_required', 'jj_completed', 'drawn'];

const ADMIN_LAYER_IDS: Record<string, string[]> = {
  state: ['adm-state'], district: ['adm-district'], block: ['adm-block'], village: ['adm-village'],
  panchayat: ['adm-panchayat'], labels: ['adm-labels'],
  wb: ['wb-cluster-halo', 'wb-cluster', 'wb-cluster-count', 'wb-cluster-one', 'wb-fill', 'wb-line', 'wb-point'],
  jj_surveyed: ['jj-surveyed'], jj_required: ['jj-required'], jj_completed: ['jj-completed'], jj_visits: ['jj-visits'],
  drawn: ['drawn-fill', 'drawn-line', 'drawn-fence', 'drawn-label'],
  loc: ['loc-fill', 'loc-line', 'loc-sel', 'loc-pt', 'loc-label'],
  ov: ['ov-ctx-fill', 'ov-ctx-line', 'ov-ctx-pt', 'ov-wb-fill', 'ov-wb-line', 'ov-wb-pt', 'ov-fill', 'ov-casing', 'ov-line',
       'ov-line-dropped', 'ov-hl', 'ov-loose', 'ov-label'],
};

/** What a click on a qualifying location gives the page (the tile's own properties: no request). */
export interface LocationPick { id: number; name: string; level: string; count: number; acres: number; state?: string; district?: string; block?: string }

/**
 * New filters for a tile source without a blank map: MapLibre's setTiles() drops every drawn tile before the new
 * ones arrive (the water bodies blink off). Reloading the source's tiles in place keeps the old ones drawn until
 * each new one is there. Falls back to setTiles() if this MapLibre version works differently.
 */
function swapTiles(map: maplibregl.Map, id: string, url: string) {
  const src = map.getSource(id) as (maplibregl.VectorTileSource & { tiles?: string[]; _options?: { tiles?: string[] } }) | undefined;
  if (!src || (src.tiles ?? src._options?.tiles)?.[0] === url) return;     // nothing changed (e.g. the first render)
  const cache = (map as unknown as { style?: { sourceCaches?: Record<string, { reload?: () => void }> } }).style?.sourceCaches?.[id];
  if (Array.isArray(src.tiles) && typeof cache?.reload === 'function') {
    src.tiles = [url];
    if (src._options) src._options.tiles = [url];
    cache.reload();
    map.triggerRepaint();
  } else {
    src.setTiles([url]);
  }
}

export default function MapView({
  tileQuery, fitTo, selectedWb, selectionGeom, onOpenDetails, onPickWaterbody, drawing, onDrawDone, polygon,
  refLayers = [], compact, overlay, onOverlayClick, overlayHighlight, localPoints, localOutlines, onLocalPick, onViewChange,
  boundaries, onBoundaryClick, onStartBoundary, boundaryDrawing, locations, onLocationPick,
}: {
  tileQuery: string;
  fitTo?: { bbox: BBox; key: number } | null;
  selectedWb?: { id: number; geometry: GeoJSON.Geometry } | null;
  selectionGeom?: GeoJSON.Geometry | null;
  onOpenDetails?: (id: number) => void;
  onPickWaterbody?: (id: number) => void;
  drawing?: boolean;
  onDrawDone?: (poly: GeoJSON.Polygon | null) => void;
  polygon?: GeoJSON.Polygon;
  refLayers?: RefLayer[];
  compact?: boolean;
  /** planning overlay (cluster outlines): features with properties {id, kind: 'hull'|'label', name, n, status} */
  overlay?: GeoJSON.FeatureCollection | null;
  onOverlayClick?: (id: number) => void;
  overlayHighlight?: number | null;
  /** Quick view: water bodies read in the browser (points are clustered; outlines only for the visible area) */
  localPoints?: GeoJSON.FeatureCollection | null;
  localOutlines?: GeoJSON.FeatureCollection | null;
  onLocalPick?: (i: number) => void;
  onViewChange?: (bbox: BBox, zoom: number) => void;
  /** boundaries drawn on the map (GET /boundaries); a click on one calls onBoundaryClick */
  boundaries?: GeoJSON.FeatureCollection | null;
  onBoundaryClick?: (id: number) => void;
  /** given (admins only): a "Draw boundary" button; boundaryDrawing: that drawing is under way */
  onStartBoundary?: () => void;
  boundaryDrawing?: boolean;
  /** Dashboard: the locations that meet a criterion, as vector tiles of /tiles/analytics (query = the same filters as
   *  tileQuery plus loc_level); selectedId is drawn with a heavy outline; a click calls onLocationPick */
  locations?: { query: string; level: string; selectedId?: number | null };
  onLocationPick?: (p: LocationPick) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  // the map instance whose style finished loading (null until then; survives StrictMode/hot reload safely)
  const [loadedMap, setLoadedMap] = useState<MLMap | null>(null);
  const ready = !!loadedMap && loadedMap === mapRef.current;
  // the map, but only once its own style has loaded (null while a new instance loads, e.g. after a hot update)
  const live = () => (loadedMap && mapRef.current === loadedMap ? loadedMap : null);
  const [base, setBase] = useState<Base>(() => readPref<Base>('jj_base', BASE_OPTIONS.map(o => o.key), 'sat'));
  const [threeD, setThreeD] = useState(false);
  useEffect(() => { try { localStorage.setItem('jj_base', base); } catch { /* private mode */ } }, [base]);
  const [zoom, setZoom] = useState(6);
  const [showLayers, setShowLayers] = useState(false);
  const [on, setOn] = useState<Set<LayerKey>>(new Set(DEFAULT_ON));
  const [draft, setDraft] = useState<[number, number][]>([]);
  const liveMeasure = measure(draft);   // perimeter / area of the outline being drawn
  const [tilesLoading, setTilesLoading] = useState(false);   // our water-body / boundary tiles on their way
  const [slowTiles, setSlowTiles] = useState(false);         // ... for more than 2.5 s
  const [painted, setPainted] = useState(false);             // the map has drawn once (until then: a skeleton)
  const cb = useRef({ onOpenDetails, onPickWaterbody, onDrawDone, drawing, onOverlayClick, onLocalPick, onViewChange, onBoundaryClick,
                      onLocationPick, locations });
  cb.current = { onOpenDetails, onPickWaterbody, onDrawDone, drawing, onOverlayClick, onLocalPick, onViewChange, onBoundaryClick,
                 onLocationPick, locations };
  const fittedRef = useRef(false);   // a page asked for a specific view: do not override it
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // ---------- create map ----------
  useEffect(() => {
    const map = new maplibregl.Map({
      container: box.current!,
      style: {
        version: 8,
        glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
        sources: {
          sat: { type: 'raster', tileSize: 256, ...BASES.sat },
          dem: DEM, 'dem-hs': DEM,         // one for the 3D terrain, one for the shading (MapLibre wants two)
        },
        layers: [
          { id: 'bg', type: 'background', paint: { 'background-color': '#E9EEEA' } },
          { id: 'sat', type: 'raster', source: 'sat' },
        ],
      },
      bounds: INDIA, fitBoundsOptions: { padding: 20 }, maxZoom: 21, maxPitch: 70, attributionControl: { compact: true },
      transformRequest: (url) => {
        if (url.includes('/tiles/waterbodies/') || url.includes('/tiles/analytics/')) {
          const t = getToken();
          return t ? { url, headers: { Authorization: `Bearer ${t}` } } : { url };
        }
        return { url };
      },
    });
    mapRef.current = map;
    if (import.meta.env.DEV) (window as any).__jjmap = map;
    map.addControl(new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }), 'top-right');
    map.addControl(new maplibregl.FullscreenControl({ container: box.current!.parentElement! }), 'top-right');
    map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
    map.on('zoomend', () => setZoom(map.getZoom()));
    // keep the canvas in sync with its container (panel toggles, window/orientation changes)
    const ro = new ResizeObserver(() => map.resize());
    ro.observe(box.current!);

    map.on('load', () => {
      map.addSource('admin', { type: 'vector', tiles: [absoluteApi('/tiles/admin/{z}/{x}/{y}.pbf')], minzoom: 0, maxzoom: 14 });
      map.addSource('wb', { type: 'vector', tiles: [absoluteApi(`/tiles/waterbodies/{z}/{x}/{y}.pbf${tileQuery}`)], minzoom: 0, maxzoom: 16, promoteId: 'id' });
      for (const s of ['sel-admin', 'sel-wb', 'draw', 'visits', 'overlay']) map.addSource(s, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      addBaseLayers(map);

      const lvl = (l: string) => ['==', ['get', 'level'], l] as any;
      map.addLayer({ id: 'adm-village', type: 'line', source: 'admin', 'source-layer': 'boundaries', minzoom: 10, filter: lvl('village'),
        paint: { 'line-color': '#D9E3DF', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, .4, 14, 1.2], 'line-opacity': .85 } });
      map.addLayer({ id: 'adm-panchayat', type: 'line', source: 'admin', 'source-layer': 'boundaries', minzoom: 9, filter: lvl('panchayat'),
        paint: { 'line-color': '#F08A45', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, .8, 14, 2] } });
      map.addLayer({ id: 'adm-block', type: 'line', source: 'admin', 'source-layer': 'boundaries', filter: lvl('block'),
        paint: { 'line-color': '#D7B8EC', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, .6, 12, 2], 'line-dasharray': [3, 2] } });
      map.addLayer({ id: 'adm-district', type: 'line', source: 'admin', 'source-layer': 'boundaries', filter: lvl('district'),
        paint: { 'line-color': '#F2C4E4', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.2, 12, 3] } });
      map.addLayer({ id: 'adm-state', type: 'line', source: 'admin', 'source-layer': 'boundaries', filter: lvl('state'),
        paint: { 'line-color': '#FFFFFF', 'line-width': 3 } });

      // nationwide OSM reference layers (vector tiles, drawn under the water bodies)
      const cls = (...c: string[]) => ['in', ['get', 'class'], ['literal', c]] as any;
      map.addLayer({ id: 'omt-wetland', type: 'fill', source: 'omt', 'source-layer': 'landcover', filter: cls('wetland'),
        paint: { 'fill-color': CAT_COLOR.wetland, 'fill-opacity': .3 } });
      map.addLayer({ id: 'omt-road', type: 'line', source: 'omt', 'source-layer': 'transportation',
        filter: ['all', cls('motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track'),
                 ['!=', ['get', 'brunnel'], 'tunnel']],
        minzoom: 5, layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': CAT_COLOR.road, 'line-opacity': ['interpolate', ['linear'], ['zoom'], 6, .55, 12, .85],
                 'line-width': ['interpolate', ['linear'], ['zoom'],
                   6, ['match', ['get', 'class'], ['motorway', 'trunk'], 1.4, 'primary', 1, .3],
                   10, ['match', ['get', 'class'], ['motorway', 'trunk'], 2.6, 'primary', 2, ['secondary', 'tertiary'], 1.3, .5],
                   15, ['match', ['get', 'class'], ['motorway', 'trunk'], 7, 'primary', 6, ['secondary', 'tertiary'], 4.5, 'minor', 2.5, 1.4]] } });
      map.addLayer({ id: 'omt-railway', type: 'line', source: 'omt', 'source-layer': 'transportation', filter: cls('rail'), minzoom: 7,
        paint: { 'line-color': CAT_COLOR.railway, 'line-width': ['interpolate', ['linear'], ['zoom'], 7, .6, 14, 2], 'line-dasharray': [3, 2] } });
      map.addLayer({ id: 'omt-stream', type: 'line', source: 'omt', 'source-layer': 'waterway', filter: cls('stream', 'drain', 'ditch'),
        paint: { 'line-color': CAT_COLOR.stream, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, .5, 15, 1.8] } });
      map.addLayer({ id: 'omt-canal', type: 'line', source: 'omt', 'source-layer': 'waterway', filter: cls('canal'),
        paint: { 'line-color': CAT_COLOR.canal, 'line-width': ['interpolate', ['linear'], ['zoom'], 7, .8, 15, 3.2] } });
      map.addLayer({ id: 'omt-river', type: 'line', source: 'omt', 'source-layer': 'waterway', filter: cls('river'),
        paint: { 'line-color': CAT_COLOR.river, 'line-width': ['interpolate', ['linear'], ['zoom'], 5, .8, 10, 2, 15, 4.5] } });

      // clusters (z <= 10)
      map.addLayer({ id: 'wb-cluster-halo', type: 'circle', source: 'wb', 'source-layer': 'clusters', filter: ['>', ['get', 'count'], 1],
        paint: { 'circle-color': CLUSTER_COLOR, 'circle-opacity': .25, 'circle-blur': .35,
                 'circle-radius': ['+', CLUSTER_RADIUS, 7] } });
      map.addLayer({ id: 'wb-cluster', type: 'circle', source: 'wb', 'source-layer': 'clusters', filter: ['>', ['get', 'count'], 1],
        paint: {
          'circle-color': CLUSTER_COLOR, 'circle-opacity': .93, 'circle-stroke-color': 'rgba(255,255,255,.92)', 'circle-stroke-width': 1.6,
          'circle-radius': CLUSTER_RADIUS,
        } });
      map.addLayer({ id: 'wb-cluster-one', type: 'circle', source: 'wb', 'source-layer': 'clusters', filter: ['==', ['get', 'count'], 1],
        paint: { 'circle-color': '#16C5D8', 'circle-radius': 4, 'circle-stroke-color': '#0A3F46', 'circle-stroke-width': 1 } });
      map.addLayer({ id: 'wb-cluster-count', type: 'symbol', source: 'wb', 'source-layer': 'clusters', filter: ['>', ['get', 'count'], 1],
        layout: { 'text-field': ['number-format', ['get', 'count'], { locale: 'en-IN' }], 'text-font': ['Open Sans Semibold'],
                  'text-size': ['interpolate', ['linear'], ['sqrt', ['get', 'count']], 1, 11, 90, 15], 'text-allow-overlap': true },
        paint: { 'text-color': '#FFFFFF' } });
      // polygons (z >= 13) and points (z >= 11)
      map.addLayer({ id: 'wb-fill', type: 'fill', source: 'wb', 'source-layer': 'polygons',
        paint: { 'fill-color': ['case', ['boolean', ['feature-state', 'hl'], false], '#E3A712', isUp, UPLOADED_COLOR, '#16C5D8'], 'fill-opacity': .72 } });
      map.addLayer({ id: 'wb-line', type: 'line', source: 'wb', 'source-layer': 'polygons',
        paint: { 'line-color': ['case', ['get', 'cross_boundary'], '#E3A712', isUp, '#4B1FA0', '#0A3F46'], 'line-width': ['interpolate', ['linear'], ['zoom'], 13, .6, 17, 1.6] } });
      map.addLayer({ id: 'wb-point', type: 'circle', source: 'wb', 'source-layer': 'points', maxzoom: 15.5,
        paint: {
          'circle-color': '#16C5D8', 'circle-stroke-color': '#0A3F46', 'circle-stroke-width': .8,
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, ['interpolate', ['linear'], ['coalesce', ['get', 'area_ha'], 0.2], 0, 2.5, 5, 5, 50, 8],
                                                                 15, ['interpolate', ['linear'], ['coalesce', ['get', 'area_ha'], 0.2], 0, 3, 5, 6, 50, 10]],
          'circle-opacity': ['interpolate', ['linear'], ['zoom'], 13, 1, 15.5, .25],
        } });
      // Jaljeevika status rings (on points)
      const ring = (id: string, filter: any, color: string) => map.addLayer({ id, type: 'circle', source: 'wb', 'source-layer': 'points', filter,
        paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 5, 16, 11], 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': color, 'circle-stroke-width': 2.5 } });
      ring('jj-surveyed', ['==', ['get', 'survey'], 'surveyed'], '#2E7D4F');
      ring('jj-required', ['in', ['get', 'intervention'], ['literal', ['required', 'in_progress']]], '#B0417E');
      ring('jj-completed', ['==', ['get', 'intervention'], 'completed'], '#1E5FB4');
      map.addLayer({ id: 'jj-visits', type: 'circle', source: 'visits',
        paint: { 'circle-radius': 5, 'circle-color': '#E3A712', 'circle-stroke-color': '#16302E', 'circle-stroke-width': 1.2 } });

      // planning overlay (cluster outlines + labels)
      const ovColor = ['match', ['get', 'status'], 'approved', '#2E7D4F', 'assigned', '#1E5FB4', 'in_progress', '#B0417E',
        'completed', '#6B7A76', 'dropped', '#9AA5A2', '#E3A712'] as any;
      // plan-file content: context layers (kind 'ctx', property 'cat') and water bodies (kind 'wb')
      const kind = (k: string) => ['==', ['get', 'kind'], k] as any;
      const geomIs = (t: string) => ['==', ['geometry-type'], t] as any;
      const ctxColor = ['match', ['get', 'cat'], 'river', CAT_COLOR.river, 'canal', CAT_COLOR.canal, 'stream', CAT_COLOR.stream,
        'road', CAT_COLOR.road, 'railway', CAT_COLOR.railway, 'dam', CAT_COLOR.dam, 'wetland', CAT_COLOR.wetland,
        'settlement', CAT_COLOR.settlement, 'school', CAT_COLOR.school, '#8C6BA3'] as any;
      map.addLayer({ id: 'ov-ctx-fill', type: 'fill', source: 'overlay', filter: ['all', kind('ctx'), geomIs('Polygon')],
        paint: { 'fill-color': ctxColor, 'fill-opacity': .3 } });
      map.addLayer({ id: 'ov-ctx-line', type: 'line', source: 'overlay', filter: ['all', kind('ctx'), ['!=', ['geometry-type'], 'Point']],
        paint: { 'line-color': ctxColor, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1, 14, 3] } });
      map.addLayer({ id: 'ov-ctx-pt', type: 'circle', source: 'overlay', filter: ['all', kind('ctx'), geomIs('Point')],
        paint: { 'circle-radius': 4, 'circle-color': ctxColor, 'circle-stroke-color': '#fff', 'circle-stroke-width': 1 } });
      map.addLayer({ id: 'ov-wb-fill', type: 'fill', source: 'overlay', filter: ['all', kind('wb'), geomIs('Polygon')],
        paint: { 'fill-color': '#16C5D8', 'fill-opacity': .75 } });
      map.addLayer({ id: 'ov-wb-line', type: 'line', source: 'overlay', filter: ['all', kind('wb'), geomIs('Polygon')],
        paint: { 'line-color': '#0A3F46', 'line-width': 1 } });
      map.addLayer({ id: 'ov-wb-pt', type: 'circle', source: 'overlay', filter: kind('wbpt'), maxzoom: 14,
        paint: { 'circle-radius': 4, 'circle-color': '#16C5D8', 'circle-stroke-color': '#0A3F46', 'circle-stroke-width': 1 } });
      map.addLayer({ id: 'ov-fill', type: 'fill', source: 'overlay', filter: ['==', ['get', 'kind'], 'hull'],
        paint: { 'fill-color': ovColor, 'fill-opacity': ['match', ['get', 'status'], 'dropped', .05, .22] } });
      const hull = ['==', ['get', 'kind'], 'hull'] as any;
      const live = ['all', hull, ['!=', ['get', 'status'], 'dropped']] as any;
      map.addLayer({ id: 'ov-casing', type: 'line', source: 'overlay', filter: live,
        paint: { 'line-color': 'rgba(22,48,46,.75)', 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 2.5, 13, 5] } });
      map.addLayer({ id: 'ov-line', type: 'line', source: 'overlay', filter: live,
        paint: { 'line-color': ovColor, 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 1.2, 13, 2.8] } });
      map.addLayer({ id: 'ov-line-dropped', type: 'line', source: 'overlay', filter: ['all', hull, ['==', ['get', 'status'], 'dropped']],
        paint: { 'line-color': '#9AA5A2', 'line-width': 1.5, 'line-dasharray': [2, 2] } });
      map.addLayer({ id: 'ov-hl', type: 'line', source: 'overlay', filter: ['==', ['get', 'id'], -1],
        paint: { 'line-color': '#FFFFFF', 'line-width': 4 } });
      // water bodies not in any cluster: a ring (red: too few neighbours, orange: cut off by the limits)
      map.addLayer({ id: 'ov-loose', type: 'circle', source: 'overlay', filter: kind('loose'),
        paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 3, 13, 7], 'circle-color': 'rgba(0,0,0,0)',
                 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 7, 1.2, 13, 2.2],
                 'circle-stroke-color': ['match', ['get', 'why'], 'limit', '#E07B00', '#C23B2E'] } });
      map.addLayer({ id: 'ov-label', type: 'symbol', source: 'overlay', filter: ['==', ['get', 'kind'], 'label'], minzoom: 8,
        layout: { 'text-field': ['format', ['get', 'name'], { 'font-scale': 1 }, '\n', {}, ['concat', ['to-string', ['get', 'n']], ' ponds'], { 'font-scale': .8 }],
                  'text-font': ['Open Sans Semibold'], 'text-size': 12, 'text-allow-overlap': false },
        paint: { 'text-color': '#FFFFFF', 'text-halo-color': 'rgba(22,48,46,.92)', 'text-halo-width': 1.6 } });

      // Quick view (file read in the browser)
      map.addSource('local-pts', { type: 'geojson', data: { type: 'FeatureCollection', features: [] },
                                   cluster: true, clusterMaxZoom: 12, clusterRadius: 45 });
      map.addSource('local-poly', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'local-fill', type: 'fill', source: 'local-poly', minzoom: 11,
        paint: { 'fill-color': '#F2A33A', 'fill-opacity': .7 } });
      map.addLayer({ id: 'local-line', type: 'line', source: 'local-poly', minzoom: 11,
        paint: { 'line-color': '#7A4A00', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, .6, 17, 1.6] } });
      map.addLayer({ id: 'local-cluster', type: 'circle', source: 'local-pts', filter: ['has', 'point_count'],
        paint: { 'circle-color': 'rgba(196,110,12,.85)', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2,
                 'circle-radius': ['interpolate', ['linear'], ['sqrt', ['get', 'point_count']], 1, 9, 10, 15, 40, 26, 120, 38] } });
      map.addLayer({ id: 'local-cluster-count', type: 'symbol', source: 'local-pts', filter: ['has', 'point_count'],
        layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': ['Open Sans Semibold'], 'text-size': 12,
                  'text-allow-overlap': true }, paint: { 'text-color': '#fff' } });
      map.addLayer({ id: 'local-pt', type: 'circle', source: 'local-pts', filter: ['!', ['has', 'point_count']], maxzoom: 15,
        paint: { 'circle-color': '#F2A33A', 'circle-stroke-color': '#7A4A00', 'circle-stroke-width': 1,
                 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3, 14, 6],
                 'circle-opacity': ['interpolate', ['linear'], ['zoom'], 12.5, 1, 15, .3] } });

      // boundaries drawn by admins: water bodies (aqua) and fields (green); a planned fence as a brown dashed line
      map.addSource('drawn', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      const kindColor = (wb: string, field: string) => ['match', ['get', 'kind'], 'field', field, wb] as any;
      map.addLayer({ id: 'drawn-fill', type: 'fill', source: 'drawn',
        paint: { 'fill-color': kindColor('#22D3EE', '#84CC16'), 'fill-opacity': .22 } });
      map.addLayer({ id: 'drawn-line', type: 'line', source: 'drawn',
        paint: { 'line-color': kindColor('#0891B2', '#4D7C0F'), 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.5, 18, 3] } });
      map.addLayer({ id: 'drawn-fence', type: 'line', source: 'drawn', filter: ['==', ['get', 'fenced'], true],
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': '#B45309', 'line-dasharray': [1.5, 1.2], 'line-offset': -2,
                 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 1.5, 18, 3.5] } });
      map.addLayer({ id: 'drawn-label', type: 'symbol', source: 'drawn', minzoom: 13,
        layout: { 'text-field': ['concat', ['coalesce', ['get', 'name'], ['match', ['get', 'kind'], 'field', 'Field', 'Water body']],
                                 '\n', ['to-string', ['round', ['get', 'perimeter_m']]], ' m around'],
                  'text-font': ['Open Sans Semibold'], 'text-size': 11.5, 'text-max-width': 12 },
        paint: { 'text-color': '#FFFFFF', 'text-halo-color': 'rgba(22,48,46,.9)', 'text-halo-width': 1.4 } });

      // selections & drawing
      map.addLayer({ id: 'sel-admin-line', type: 'line', source: 'sel-admin', paint: { 'line-color': '#E3A712', 'line-width': 3 } });
      map.addLayer({ id: 'sel-wb-line', type: 'line', source: 'sel-wb', paint: { 'line-color': '#E3A712', 'line-width': 3.5 } });
      map.addLayer({ id: 'sel-wb-pt', type: 'circle', source: 'sel-wb', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 9, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#E3A712', 'circle-stroke-width': 3 } });
      map.addLayer({ id: 'draw-fill', type: 'fill', source: 'draw', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#E3A712', 'fill-opacity': .15 } });
      map.addLayer({ id: 'draw-line', type: 'line', source: 'draw', paint: { 'line-color': '#E3A712', 'line-width': 2.5, 'line-dasharray': [2, 1] } });
      map.addLayer({ id: 'draw-pt', type: 'circle', source: 'draw', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#E3A712', 'circle-stroke-width': 2 } });

      const halo = { 'text-color': '#fff', 'text-halo-color': 'rgba(22,48,46,.9)', 'text-halo-width': 1.4 };
      map.addLayer({ id: 'adm-labels', type: 'symbol', source: 'admin', 'source-layer': 'labels',
        layout: { 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'],
                  'text-size': ['match', ['get', 'level'], 'district', 13, 'block', 12, 11], 'text-allow-overlap': false },
        paint: halo as any });
      // qualifying locations (Dashboard): tinted outlines under the water bodies, a dot per location while zoomed out
      const q0 = cb.current.locations?.query ?? '?loc_level=village';
      map.addSource('loc', { type: 'vector', tiles: [absoluteApi(`/tiles/analytics/{z}/{x}/{y}.pbf${q0}`)], minzoom: 0, maxzoom: 14, promoteId: 'id' });
      const before = 'wb-cluster-halo';
      // hidden unless this page asked for them: a map without locations must not even request their tiles
      const hide = { visibility: cb.current.locations ? 'visible' : 'none' } as const;
      map.addLayer({ id: 'loc-fill', type: 'fill', source: 'loc', 'source-layer': 'locations', layout: hide,
        paint: { 'fill-color': LOC_COLOR, 'fill-opacity': ['step', ['get', 'count'], .16, 10, .24, 50, .32, 200, .42] } }, before);
      map.addLayer({ id: 'loc-line', type: 'line', source: 'loc', 'source-layer': 'locations', layout: hide,
        paint: { 'line-color': '#0E6B47', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, .8, 14, 2.2], 'line-opacity': .9 } }, before);
      map.addLayer({ id: 'loc-pt', type: 'circle', source: 'loc', 'source-layer': 'points', layout: hide,
        paint: { 'circle-color': LOC_COLOR, 'circle-opacity': .85, 'circle-stroke-color': '#FFFFFF', 'circle-stroke-width': 1.2,
                 'circle-radius': ['interpolate', ['linear'], ['sqrt', ['get', 'count']], 1, 3.5, 10, 6, 40, 10, 150, 15] } }, before);
      map.addLayer({ id: 'loc-sel', type: 'line', source: 'loc', 'source-layer': 'locations', filter: ['==', ['get', 'id'], -1], layout: hide,
        paint: { 'line-color': '#E3A712', 'line-width': 4 } }, before);
      map.addLayer({ id: 'loc-label', type: 'symbol', source: 'loc', 'source-layer': 'locations', minzoom: 9,
        layout: { ...hide, 'text-field': ['format', ['get', 'name'], {}, '\n', {}, ['concat', ['to-string', ['get', 'count']], ' water bodies'], { 'font-scale': .8 }],
                  'text-font': ['Open Sans Semibold'], 'text-size': 11.5, 'text-max-width': 9 },
        paint: { 'text-color': '#FFFFFF', 'text-halo-color': 'rgba(14,107,71,.95)', 'text-halo-width': 1.5 } }, before);
      setLoadedMap(map);
      if (!fittedRef.current) {
        dataExtent ??= api<BBox | null>('/water-bodies/extent').catch(() => null);
        dataExtent.then(b => { if (b && !fittedRef.current && mapRef.current === map) map.fitBounds(b, { padding: 20, duration: 0 }); });
      }
    });

    // ---------- interaction ----------
    const wbLayers = ['wb-fill', 'wb-point', 'wb-cluster-one'];
    map.on('click', async (e) => {
      if (cb.current.drawing) {
        setDraft(d => [...d, [e.lngLat.lng, e.lngLat.lat]]);
        return;
      }
      const lc = map.getLayer('local-cluster') ? map.queryRenderedFeatures(e.point, { layers: ['local-cluster'] }) : [];
      if (lc.length) {
        const src = map.getSource('local-pts') as maplibregl.GeoJSONSource;
        src.getClusterExpansionZoom(lc[0].properties!.cluster_id).then(z =>
          map.easeTo({ center: (lc[0].geometry as GeoJSON.Point).coordinates as [number, number], zoom: Math.min(z, 16), duration: 500 }));
        return;
      }
      const lp = map.getLayer('local-pt') ? map.queryRenderedFeatures(e.point, { layers: ['local-fill', 'local-pt'] }) : [];
      if (lp.length && cb.current.onLocalPick) { cb.current.onLocalPick(Number(lp[0].properties!.i)); return; }
      const ovl = map.queryRenderedFeatures(e.point, { layers: ['ov-label'] });
      if (ovl.length && cb.current.onOverlayClick) { cb.current.onOverlayClick(Number(ovl[0].properties!.id)); return; }
      const cl = map.queryRenderedFeatures(e.point, { layers: ['wb-cluster'] });
      if (cl.length) {
        const g = cl[0].geometry as GeoJSON.Point;
        map.easeTo({ center: g.coordinates as [number, number], zoom: Math.min(map.getZoom() + 2, 12), duration: 600 });
        return;
      }
      const hits = map.queryRenderedFeatures(e.point, { layers: wbLayers });
      const f = hits.find(h => h.properties?.id != null) as MapGeoJSONFeature | undefined;
      if (f) {
        const id = Number(f.properties!.id);
        cb.current.onPickWaterbody?.(id);
        showPopup(map, id, e.lngLat, (x) => cb.current.onOpenDetails?.(x));
        return;
      }
      const dh = map.getLayer('drawn-fill') ? map.queryRenderedFeatures(e.point, { layers: ['drawn-fill'] }) : [];
      if (dh.length && cb.current.onBoundaryClick) { cb.current.onBoundaryClick(Number(dh[0].properties!.id)); return; }
      const ov = map.queryRenderedFeatures(e.point, { layers: ['ov-fill'] });
      if (ov.length && cb.current.onOverlayClick) { cb.current.onOverlayClick(Number(ov[0].properties!.id)); return; }
      if (cb.current.locations && map.getLayoutProperty('loc-fill', 'visibility') !== 'none') {
        const lh = map.queryRenderedFeatures(e.point, { layers: ['loc-pt', 'loc-fill'] })[0];
        if (lh?.properties?.id != null) {
          const p = lh.properties as unknown as LocationPick;
          cb.current.onLocationPick?.({ id: Number(p.id), name: p.name, level: p.level, count: Number(p.count), acres: Number(p.acres),
                                        state: p.state, district: p.district, block: p.block });
          showLocationPopup(map, p, e.lngLat);
        }
      }
    });
    map.on('dblclick', (e) => {
      if (!cb.current.drawing) return;
      e.preventDefault();
      finishDraw();
    });
    // while our own tiles are on their way (not the satellite or base map): a thin progress line after 200 ms (quick
    // tiles do not flicker it) and a "Loading water bodies…" note only when it takes more than 2.5 s
    let chip: number | undefined, slow: number | undefined;
    const ours = (e: any) => e?.sourceId === 'wb' || e?.sourceId === 'admin' || e?.sourceId === 'loc';
    map.on('dataloading', (e: any) => {
      if (!ours(e) || chip !== undefined) return;
      chip = window.setTimeout(() => setTilesLoading(true), 200);
      slow = window.setTimeout(() => setSlowTiles(true), 2500);
    });
    map.on('idle', () => {
      window.clearTimeout(chip); window.clearTimeout(slow); chip = slow = undefined;
      setTilesLoading(false); setSlowTiles(false); setPainted(true);
    });
    window.setTimeout(() => setPainted(true), 3000);    // a slow database must not hide the base map for long
    map.on('moveend', () => {
      const b = map.getBounds();
      cb.current.onViewChange?.([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], map.getZoom());
    });
    for (const l of [...wbLayers, 'wb-cluster', 'ov-label', 'local-cluster', 'local-pt', 'local-fill', 'loc-pt', 'loc-fill']) {
      map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', l, () => { map.getCanvas().style.cursor = cb.current.drawing ? 'crosshair' : ''; });
    }
    // a new map instance must wait for its own 'load' (state survives StrictMode / hot reload)
    return () => { ro.disconnect(); map.remove(); mapRef.current = null; setLoadedMap(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- filters -> tiles ----------
  useEffect(() => {
    const map = live();
    if (ready && map) swapTiles(map, 'wb', absoluteApi(`/tiles/waterbodies/{z}/{x}/{y}.pbf${tileQuery}`));
  }, [tileQuery, ready]);

  // ---------- criteria -> location tiles; the chosen location ----------
  const locQuery = locations?.query;
  useEffect(() => {
    const map = live();
    if (ready && map && locQuery != null) swapTiles(map, 'loc', absoluteApi(`/tiles/analytics/{z}/{x}/{y}.pbf${locQuery}`));
  }, [locQuery, ready]);
  const locSel = locations?.selectedId ?? null;
  useEffect(() => {
    const map = live();
    if (!ready || !map?.getLayer('loc-sel')) return;
    try { map.setFilter('loc-sel', ['==', ['get', 'id'], locSel ?? -1]); } catch { /* style reloading */ }
  }, [locSel, ready]);

  // ---------- fit ----------
  useEffect(() => {
    if (fitTo) fittedRef.current = true;
    if (fitTo && mapRef.current) mapRef.current.fitBounds(fitTo.bbox, { padding: 40, maxZoom: 16, duration: 700 });
  }, [fitTo?.key]);  // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- selections ----------
  useEffect(() => {
    const src = live()?.getSource('sel-admin') as maplibregl.GeoJSONSource | undefined;
    if (ready && src) src.setData(selectionGeom ? { type: 'Feature', properties: {}, geometry: selectionGeom } : { type: 'FeatureCollection', features: [] });
  }, [selectionGeom, ready]);
  useEffect(() => {
    const src = live()?.getSource('sel-wb') as maplibregl.GeoJSONSource | undefined;
    if (ready && src) src.setData(selectedWb ? { type: 'Feature', properties: {}, geometry: selectedWb.geometry } : { type: 'FeatureCollection', features: [] });
  }, [selectedWb, ready]);

  // ---------- Quick view data ----------
  useEffect(() => {
    const src = live()?.getSource('local-pts') as maplibregl.GeoJSONSource | undefined;
    if (ready && src) src.setData(localPoints ?? { type: 'FeatureCollection', features: [] });
  }, [localPoints, ready]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const src = live()?.getSource('local-poly') as maplibregl.GeoJSONSource | undefined;
    if (ready && src) src.setData(localOutlines ?? { type: 'FeatureCollection', features: [] });
  }, [localOutlines, ready]);  // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- planning overlay ----------
  useEffect(() => {
    const src = live()?.getSource('overlay') as maplibregl.GeoJSONSource | undefined;
    if (ready && src) src.setData(overlay ?? { type: 'FeatureCollection', features: [] });
  }, [overlay, ready]);
  useEffect(() => {
    const map = live();
    if (!ready || !map?.getLayer('ov-hl')) return;
    try { map.setFilter('ov-hl', ['all', ['==', ['get', 'kind'], 'hull'], ['==', ['get', 'id'], overlayHighlight ?? -1]]); }
    catch { /* style reloading (hot update); the next render applies it */ }
  }, [overlayHighlight, ready]);

  // ---------- base map ----------
  useEffect(() => {
    const map = live();
    if (!ready || !map) return;
    const set = (l: string, p: string, v: any) => map.getLayer(l) && map.setPaintProperty(l, p, v);
    const show = (l: string, on: boolean) => map.getLayer(l) && map.setLayoutProperty(l, 'visibility', on ? 'visible' : 'none');
    show('sat', base === 'sat');
    for (const l of BASE_FILLS) show(l, base !== 'sat');
    show('base-hillshade', base === 'terrain' || threeD);
    if (base === 'sat') {
      set('base-place', 'text-color', '#FFFFFF'); set('base-place', 'text-halo-color', 'rgba(6,25,34,.85)');
    } else {
      const c = PALETTE[base];
      set('bg', 'background-color', c.bg);
      set('base-wood', 'fill-color', c.wood); set('base-grass', 'fill-color', c.grass); set('base-built', 'fill-color', c.built);
      set('base-park', 'fill-color', c.park); set('base-water', 'fill-color', c.water); set('base-building', 'fill-color', c.building);
      set('base-place', 'text-color', c.label); set('base-place', 'text-halo-color', c.halo);
    }
    set('base-hillshade', 'hillshade-shadow-color', base === 'dark' ? '#000000' : '#4E5E52');
    set('base-hillshade', 'hillshade-highlight-color', base === 'dark' ? '#2E4E5A' : '#FFFFFF');
    const dark = base === 'sat' || base === 'dark';
    set('adm-state', 'line-color', dark ? '#FFFFFF' : '#16302E');
    set('adm-district', 'line-color', dark ? '#F2C4E4' : '#6D3B5E');
    set('adm-block', 'line-color', dark ? '#D7B8EC' : '#8C6BA3');
    set('adm-village', 'line-color', dark ? '#D9E3DF' : '#93A6A0');
    set('adm-panchayat', 'line-color', dark ? '#F08A45' : '#C0662B');
    set('adm-labels', 'text-color', dark ? '#FFFFFF' : '#16302E');
    set('adm-labels', 'text-halo-color', dark ? 'rgba(22,48,46,.9)' : 'rgba(255,255,255,.95)');
    set('wb-point', 'circle-color', ['case', isUp, UPLOADED_COLOR, dark ? '#16C5D8' : '#10A5B5']);
    set('omt-road', 'line-color', base === 'sat' ? CAT_COLOR.road : PALETTE[base].road);
  }, [base, threeD, ready]);

  // ---------- 3D: the land raised from the elevation tiles, the map tilted ----------
  useEffect(() => {
    const map = live();
    if (!ready || !map) return;
    if (threeD) {
      map.setTerrain({ source: 'dem', exaggeration: 1.5 });
      map.easeTo({ pitch: 58, duration: 900 });
    } else {
      map.setTerrain(null);
      if (map.getPitch() > 0 || map.getBearing() !== 0) map.easeTo({ pitch: 0, bearing: 0, duration: 700 });
    }
  }, [threeD, ready]);

  // ---------- reference layers ----------
  useEffect(() => {
    const map = live();
    if (!ready || !map) return;
    for (const r of refLayers) {
      const sid = `ref-${r.id}`;
      if (map.getSource(sid) || (OMT_CATS.includes(r.category) && isOsmCopy(r))) continue;   // tiles already show it
      map.addSource(sid, { type: 'vector', tiles: [absoluteApi(`/tiles/layers/${r.id}/{z}/{x}/{y}.pbf`)], minzoom: 0, maxzoom: 15 });
      const color = CAT_COLOR[r.category] ?? '#8C6BA3';
      const before = 'wb-cluster';
      map.addLayer({ id: `${sid}-fill`, type: 'fill', source: sid, 'source-layer': 'features', filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': color, 'fill-opacity': .35 } }, before);
      map.addLayer({ id: `${sid}-line`, type: 'line', source: sid, 'source-layer': 'features', filter: ['!=', ['geometry-type'], 'Point'],
        paint: { 'line-color': color, 'line-opacity': r.category === 'road' ? .75 : 1, 'line-width': r.category === 'road'
          ? ['interpolate', ['linear'], ['zoom'], 6, ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], 1.4, .4], 14, ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], 4, ['secondary', 'tertiary'], 3, 1.6]]
          : ['interpolate', ['linear'], ['zoom'], 6, .8, 14, 2.5],
          ...(r.category === 'railway' ? { 'line-dasharray': [3, 2] } : {}) } }, before);
      map.addLayer({ id: `${sid}-pt`, type: 'circle', source: sid, 'source-layer': 'features', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 4, 'circle-color': color, 'circle-stroke-color': '#fff', 'circle-stroke-width': 1 } }, before);
    }
  }, [refLayers, ready]);

  // ---------- visibility ----------
  useEffect(() => {
    const map = live();
    if (!ready || !map) return;
    const vis = (id: string, v: boolean) => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
    for (const [k, ids] of Object.entries(ADMIN_LAYER_IDS)) {
      // the locations layer exists on every map but is only shown on a page that gives it tiles to show
      const shown = on.has(k as LayerKey) && (k !== 'loc' || locQuery != null);
      ids.forEach(id => vis(id, shown));
    }
    for (const c of OMT_CATS) vis(`omt-${c}`, on.has(`cat_${c}`));
    for (const r of refLayers) {
      // OSM copies in our database are not drawn where the nationwide OSM tiles already show the same data
      const v = on.has(`cat_${r.category}`) && r.is_active && !(OMT_CATS.includes(r.category) && isOsmCopy(r));
      ['fill', 'line', 'pt'].forEach(s => vis(`ref-${r.id}-${s}`, v));
    }
    if (on.has('jj_visits')) {
      api('/surveys/points').then(fc => (map.getSource('visits') as maplibregl.GeoJSONSource)?.setData(fc)).catch(() => undefined);
    }
  }, [on, ready, refLayers, locQuery != null]);

  // ---------- drawn boundaries ----------
  useEffect(() => {
    const src = live()?.getSource('drawn') as maplibregl.GeoJSONSource | undefined;
    if (ready && src) src.setData(boundaries ?? { type: 'FeatureCollection', features: [] });
  }, [boundaries, ready]);

  // ---------- drawing ----------
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.getCanvas().style.cursor = drawing ? 'crosshair' : '';
    if (drawing) map.doubleClickZoom.disable(); else map.doubleClickZoom.enable();
    if (!drawing) setDraft([]);
  }, [drawing]);
  useEffect(() => {
    const src = live()?.getSource('draw') as maplibregl.GeoJSONSource | undefined;
    if (!ready || !src) return;
    const feats: GeoJSON.Feature[] = draft.map(c => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } }));
    if (draft.length >= 2) feats.push({ type: 'Feature', properties: {}, geometry: draft.length >= 3
      ? { type: 'Polygon', coordinates: [[...draft, draft[0]]] } : { type: 'LineString', coordinates: draft } });
    if (!drawing && polygon) feats.push({ type: 'Feature', properties: {}, geometry: polygon });
    src.setData({ type: 'FeatureCollection', features: feats });
  }, [draft, drawing, polygon, ready]);

  function finishDraw() {
    const d = draftRef.current;
    if (d.length >= 3) cb.current.onDrawDone?.({ type: 'Polygon', coordinates: [[...d, d[0]].map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)])] });
    else cb.current.onDrawDone?.(null);
    setDraft([]);
  }

  const toggle = (k: LayerKey) => setOn(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const cats = new Set([...OMT_CATS, ...refLayers.map(r => r.category)]);

  // while drawing: corners, live perimeter / area, Finish / Cancel (in the tools column, under the base map picker)
  const drawBar = (
    <div className="draw-bar map-card">
      <span className="small">
        {boundaryDrawing ? 'Click each corner of the boundary' : 'Click to add corners'} ({draft.length}).
        {draft.length >= 2 && <b className="draw-measure"> {fmtDist(liveMeasure.perimeterM)} around
          {draft.length >= 3 && <> · {fmtAcres(liveMeasure.areaHa)}</>}</b>}
        {' '}Double-click or</span>
      <button className="small primary" disabled={draft.length < 3} onClick={finishDraw}>Finish</button>
      <button className="small" onClick={() => { setDraft([]); cb.current.onDrawDone?.(null); }}>Cancel</button>
    </div>
  );

  return (
    <div className="mapwrap" style={compact ? { height: '100%' } : undefined}>
      <div ref={box} className="map" />
      <div className={'map-skeleton' + (painted ? ' done' : '')} aria-hidden="true" />
      {tilesLoading && <div className="map-progress" role="progressbar" aria-label="Loading water bodies"><i /></div>}
      {slowTiles && (
        <div className="map-loading" role="status"><span className="spin" aria-hidden="true" /> Loading water bodies…</div>
      )}
      {!compact && (
        <div className="map-tools">
          <div className="map-card base-card">
            <div className="base-pick" role="group" aria-label="Base map">
              {BASE_OPTIONS.map(o => (
                <button key={o.key} className="base-opt" aria-pressed={base === o.key} onClick={() => setBase(o.key)}>
                  <span className={`base-thumb ${o.key}`} aria-hidden="true" />{o.label}
                </button>
              ))}
            </div>
            <div className="base-tools">
              <button className="small" aria-pressed={threeD} onClick={() => setThreeD(v => !v)}
                      title="Tilt the map and show the land in 3D (drag with the right mouse button to turn)">3D</button>
              <button className="small" aria-expanded={showLayers} onClick={() => setShowLayers(v => !v)}>Layers</button>
              {onStartBoundary && (
                <button className="small" aria-pressed={!!boundaryDrawing} onClick={onStartBoundary}
                        title="Draw the outline of a water body or field that is not on the map, with its fence">Draw boundary</button>
              )}
            </div>
          </div>
          {showLayers && (
            <div className="map-card layer-panel">
              {GROUPS.map(g => ({ ...g, items: g.items.filter(it => (it.key === 'loc' ? locQuery != null : it.key === 'ov' ? !!overlay : true)) }))
                .filter(g => g.items.length).map(g => (
                <div key={g.title}>
                  <h4>{g.title}</h4>
                  {g.items.map(it => {
                    const cat = it.key.startsWith('cat_') ? it.key.slice(4) : null;
                    const disabled = cat ? !cats.has(cat) : false;
                    return (
                      <label key={it.key} className={'check' + (disabled ? ' disabled' : '')} title={disabled ? 'No dataset loaded for this layer yet' : undefined}>
                        <input type="checkbox" disabled={disabled} checked={!disabled && on.has(it.key)} onChange={() => toggle(it.key)} />
                        <span className={'swatch' + (it.kind ? ' ' + it.kind : '')} style={{ background: it.swatch }} />
                        {it.label}
                        {cat && OMT_CATS.includes(cat) && <span className="count" title="Shown for all of India from OpenStreetMap. For display only: distance filters use uploaded layers.">OSM</span>}
                        {disabled && <span className="count" title="No layer of this kind yet. An admin can add one under Data Upload.">not loaded</span>}
                      </label>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          {drawing && drawBar}
        </div>
      )}
      {drawing && compact && drawBar}
      {!compact && (
        <div className="map-legend map-card">
          <div className="item"><span className="swatch dot" style={{ background: 'rgba(10,110,122,.82)', width: 16, height: 16 }} />Cluster (count)</div>
          <div className="item"><span className="swatch" style={{ background: '#16C5D8' }} />Water body (NWIC)</div>
          {locQuery != null && <div className="item"><span className="swatch" style={{ background: LOC_COLOR }} />Location that qualifies</div>}
          <div className="item"><span className="swatch" style={{ background: UPLOADED_COLOR }} />Uploaded by your team</div>
          <div className="item"><span className="swatch line" style={{ background: '#E3A712' }} />Selected / crosses boundary</div>
          {zoom <= 10.5 && <div className="small muted" style={{ marginTop: 4, maxWidth: 210 }}>Zoom in or click a cluster to see individual water bodies.</div>}
        </div>
      )}
    </div>
  );
}

// ---------- popup of a qualifying location ----------
function showLocationPopup(map: MLMap, p: any, at: maplibregl.LngLat) {
  const esc = (s: any) => String(s ?? '—').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const el = document.createElement('div');
  el.className = 'pop';
  const acres = Number(p.acres);
  el.innerHTML = `<h3>${esc(p.name)} <span class="muted">· ${esc(label(p.level))}</span></h3>
    <dl>
      <dt>Water bodies</dt><dd><b>${esc(fmt(Number(p.count)))}</b></dd>
      <dt>Total area</dt><dd><b>${esc(fmt(acres, acres >= 100 ? 0 : 1))} acres</b> <span class="muted">(${esc(fmt(acres / ACRES_PER_HA, 1))} ha)</span></dd>
      <dt>Average</dt><dd>${esc(fmt(Number(p.count) ? acres / Number(p.count) : 0, 2))} acres each</dd>
      ${p.block && p.level !== 'block' ? `<dt>Block</dt><dd>${esc(p.block)}</dd>` : ''}
      ${p.district && p.level !== 'district' ? `<dt>District</dt><dd>${esc(p.district)}</dd>` : ''}
      ${p.state && p.level !== 'state' ? `<dt>State</dt><dd>${esc(p.state)}</dd>` : ''}
    </dl>`;
  new maplibregl.Popup({ maxWidth: '280px' }).setLngLat(at).setDOMContent(el).addTo(map);
}

// ---------- popup ----------
async function showPopup(map: MLMap, id: number, at: maplibregl.LngLat, open: (id: number) => void) {
  const el = document.createElement('div');
  el.className = 'pop';
  el.innerHTML = '<p class="hint">Loading…</p>';
  const popup = new maplibregl.Popup({ maxWidth: '300px' }).setLngLat(at).setDOMContent(el).addTo(map);
  try {
    const d = await api<any>(`/water-bodies/${id}`);
    const esc = (s: any) => String(s ?? '—').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    el.innerHTML = `<h3>${esc(d.source_type || 'Water body')} · ${esc(fmtHa(d.analysis_area_ha))}</h3>
      <dl>
        <dt>ID</dt><dd>${d.id} <span class="muted">(source ${esc(d.source_id)})</span></dd>
        <dt>Village</dt><dd>${esc(d.village)}${d.village_code ? ` (${esc(d.village_code)})` : ''}</dd>
        <dt>Block</dt><dd>${esc(d.block)}</dd>
        <dt>District</dt><dd>${esc(d.district)}</dd>
        <dt>Nearest road</dt><dd>${esc(fmtDist(d.road_dist_m))}${d.road_class ? ` · ${esc(d.road_class)}` : ''}</dd>
        <dt>Survey</dt><dd>${esc(label(d.survey_status))}</dd>
        ${d.details?.farmer_name ? `<dt>Farmer</dt><dd>${esc(d.details.farmer_name)}</dd>` : ''}
        ${d.details?.status ? `<dt>Status</dt><dd>${esc(DETAIL_STATUSES[d.details.status] ?? d.details.status)}</dd>` : ''}
        ${!/^NWIC/i.test(d.source ?? '') && !/Space Applications/i.test(d.source_agency ?? '')
          ? `<dt>Data</dt><dd>${esc(d.dataset_name)} <span class="muted">(uploaded)</span></dd>` : ''}
        ${d.cross_boundary_flag ? '<dt>Boundary</dt><dd>Crosses an admin boundary</dd>' : ''}
      </dl>
      <div class="acts">
        <button class="small primary" data-a="open">View details</button>
        <a class="btn small" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${d.lat},${d.lon}">Navigate</a>
      </div>`;
    el.querySelector('[data-a=open]')?.addEventListener('click', () => { popup.remove(); open(id); });
  } catch (e: any) {
    el.innerHTML = `<p class="hint err">${e.message}</p>`;
  }
}
