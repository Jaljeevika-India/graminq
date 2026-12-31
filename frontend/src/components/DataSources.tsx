/**
 * Where to get free data for any Indian state, and how each source is added to the app.
 * Display layers (roads, rivers, canals, streams, railways, wetlands) need no upload:
 * the map draws them for all of India from OpenStreetMap vector tiles.
 */
const SOURCES: { name: string; url: string; gives: string; how: string }[] = [
  { name: 'NWIC / India-WRIS', url: 'https://indiawris.gov.in/wris/',
    gives: 'Official water-body inventory (polygons with IDs), rivers, canals, reservoirs.',
    how: 'Download the state’s water body file (KML or Shapefile) and upload it here as “Water bodies”. All counts come from it.' },
  { name: 'OpenStreetMap (Overpass)', url: 'https://www.openstreetmap.org/copyright',
    gives: 'Ponds, lakes, reservoirs, rivers, canals, dams, roads: free for any area (ODbL, credit “© OpenStreetMap contributors”).',
    how: 'Rivers/canals/roads are already on the map. For distance filters, an admin runs tools/fetch_osm.py --bbox … then tools/load_osm_water.py.' },
  { name: 'Geofabrik extracts', url: 'https://download.geofabrik.de/asia/india.html',
    gives: 'OpenStreetMap for India by zone as .osm.pbf / shapefile, no rate limits.',
    how: 'For whole-state road or river layers: import the shapefile layer with tools/import_dataset.py (--category road / river / canal).' },
  { name: 'DataMeet maps', url: 'https://github.com/datameet/maps',
    gives: 'Community admin boundaries (state, district, sub-district, villages for some states).',
    how: 'Upload as an “Administrative boundary” dataset with state, district, block and village, then recompute water bodies.' },
  { name: 'Open Government Data', url: 'https://data.gov.in',
    gives: 'Census of water bodies, minor irrigation census, village directories (tables).',
    how: 'Upload a CSV or Excel file with latitude and longitude as points, for example field visits or settlements.' },
  { name: 'Bhuvan (NRSC)', url: 'https://bhuvan.nrsc.gov.in',
    gives: 'Thematic maps (wetlands, land use) for viewing and checking.',
    how: 'Mostly view-only: use it to verify; upload only data you are licensed to download.' },
];

export default function DataSources() {
  return (
    <details className="card" style={{ marginBottom: 16 }}>
      <summary className="hd" style={{ cursor: 'pointer' }}><h2 style={{ display: 'inline' }}>Free data sources for any state</h2>
        <span className="muted small" style={{ marginLeft: 8 }}>where to download, how to add</span></summary>
      <div className="bd">
        <p className="notice info" style={{ marginTop: 0 }}>
          <b>No upload needed for the base layers:</b> roads, rivers, canals, streams, railways and wetlands are drawn for
          all of India from OpenStreetMap (Map, then Layers, marked “OSM”). Upload only what the app must count
          or measure: your state’s water bodies, admin boundaries, and your own survey or programme data.
        </p>
        <div className="tbl-wrap"><table>
          <thead><tr><th>Source</th><th>What it gives</th><th>How to add it</th></tr></thead>
          <tbody>{SOURCES.map(s => (
            <tr key={s.name}>
              <td><a href={s.url} target="_blank" rel="noopener">{s.name}</a></td>
              <td className="small">{s.gives}</td>
              <td className="small">{s.how}</td>
            </tr>))}
          </tbody>
        </table></div>
        <p className="hint">For a new state, upload in this order: boundaries, then water bodies, then roads, rivers and canals if you want
          distance filters. Each file becomes its own dataset. Check each source's licence and keep its credit line.</p>
      </div>
    </details>
  );
}
