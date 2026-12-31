export interface User { id: number; email: string; full_name: string; role: 'admin' | 'analyst' | 'field' }

export interface AdminUnit {
  id: number; name: string; code: string | null; level: string; parent_id: number | null;
  district_name?: string | null; block_name?: string | null; area_ha?: number | null;
  bbox: [number, number, number, number] | null;
  state_id?: number | null; district_id?: number | null; block_id?: number | null;
}

export interface WbExtreme { id: number; source_id: string; area_ha: number; village: string | null }

export interface Stats {
  total: number; total_area_ha: number; region_area_ha: number | null; avg_area_ha: number | null;
  largest: WbExtreme | null; smallest: WbExtreme | null;
  gt1: number; gt3: number; gt5: number; area_unknown: number;
  area_classes: Record<string, number>;
  area_summary: { lt1: number; '1-3': number; '3-5': number; gt5: number };
  roads_loaded: boolean;
  road_buckets: Record<string, number>;
  road: { lt100: number; lt500: number; lt1000: number; unknown: number };
  survey: { surveyed: number; not_surveyed: number; needs_verification: number };
  intervention: { required: number; in_progress: number; completed: number };
  cross_boundary: number; unassigned_admin: number;
}

export interface BreakdownRow { id: number; name: string; code: string | null; count: number; area_ha: number }
export interface Breakdown { level: string | null; rows: BreakdownRow[]; unassigned: number }

export interface WbListItem {
  id: number; source_id: string; dataset_id: number; waterbody_type: string | null;
  area_ha: number | null; source_area_ha: number | null; road_dist_m: number | null;
  survey_status: string; intervention_status: string; cross_boundary_flag: boolean;
  district: string | null; block: string | null; village: string | null; panchayat: string | null;
  lat: number; lon: number;
}

export interface WbList { total: number; total_area_ha: number; limit: number; offset: number; items: WbListItem[]; criteria?: string[] }

export interface Meta {
  settings: Record<string, { value: string; description: string }>;
  area_classes: { key: string; lo: number | null; hi: number | null; label: string }[];
  road_buckets: { key: string; lo: number | null; hi: number | null; label: string }[];
  survey_statuses: string[]; intervention_statuses: string[]; layer_categories: string[];
  dataset_counts: Record<string, { category: string; active: number; total: number }>;
  waterbody_types: { type: string; count: number }[];
}

export interface Dataset {
  id: number; name: string; category: string; admin_level: string | null; source: string | null;
  source_agency: string | null; source_date: string | null; file_name: string | null; file_size_bytes: number | null;
  file_format: string | null; original_crs: string | null; geometry_types: string[] | null; feature_count: number;
  status: string; is_active: boolean; style: Record<string, any>; created_at: string; processed_at: string | null;
  deleted_at: string | null; created_by: string | null;
  last_job: null | {
    id: number; status: string; features_detected: number | null; features_inserted: number; valid_geometries: number;
    repaired_geometries: number; failed_geometries: number; empty_geometries: number; duplicate_ids: number;
    started_at: string; finished_at: string | null;
  };
}
