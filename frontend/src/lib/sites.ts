// One website per database (docs/DEPLOYMENT.md, "Several sites"): each site keeps its own states loaded all the
// time, and lists the states of the other sites as links. Every site is built with the same list (sites.json); a
// site knows itself by its production address (Vercel's VERCEL_PROJECT_PRODUCTION_URL at build time, see
// vite.config.ts). Off Vercel (a laptop) the address is empty: no other sites, every state is this one's.
import list from './sites.json';

export interface SiteState { id: number; name: string }
export interface Site { url: string; label: string; states: SiteState[] }

declare const __SITE_HOST__: string;
const SELF = typeof __SITE_HOST__ === 'string' ? __SITE_HOST__ : '';

const host = (url: string) => { try { return new URL(url).host.toLowerCase(); } catch { return ''; } };

export function directory(sites: Site[] = list as Site[], self: string = SELF) {
  const me = self.toLowerCase();
  const known = !!me && sites.some(s => host(s.url) === me);
  const others = known ? sites.filter(s => host(s.url) !== me) : [];
  return {
    /** the other site that holds this state (ids are the same on every site), if any: this site does not offer it */
    elsewhere(stateId: number): Site | null {
      return others.find(s => s.states.some(x => x.id === stateId)) ?? null;
    },
    /** the other sites' states, each with a link that opens that site with the state chosen */
    remoteStates(): { id: number; name: string; site: Site; href: string }[] {
      return others.flatMap(site => site.states.map(st => ({
        ...st, site, href: `${site.url.replace(/\/+$/, '')}/?state=${st.id}`,
      })));
    },
  };
}

export const sites = directory();
