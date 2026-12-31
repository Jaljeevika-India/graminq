"""Water-body filter engine.

One filter object is shared by every endpoint (stats, lists, vector tiles,
exports, candidate finder) so the map, dashboard and exports always agree.

Adding a new filter
-------------------
1. add a field to `WaterbodyFilter`
2. parse it in `WaterbodyFilter.from_params`
3. write a function decorated with `@register` that appends SQL to the builder

Example (already implemented): "within 500 m of a river"
    ?near=river:500
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Callable, Iterable, Mapping

from pydantic import BaseModel

from .criteria import LocationCriteria, parse_location

# ---------------------------------------------------------------------------
# Reference buckets (shared with the frontend through /api/meta)
# ---------------------------------------------------------------------------
AREA_CLASSES: dict[str, tuple[float | None, float | None, str]] = {
    "lt0.1": (None, 0.1, "< 0.1 ha"),
    "0.1-0.5": (0.1, 0.5, "0.1–0.5 ha"),
    "0.5-1": (0.5, 1.0, "0.5–1 ha"),
    "1-3": (1.0, 3.0, "1–3 ha"),
    "3-5": (3.0, 5.0, "3–5 ha"),
    "gt5": (5.0, None, "> 5 ha"),
}

ROAD_BUCKETS: list[tuple[str, float | None, float | None, str]] = [
    ("0-50", 0, 50, "< 50 m"),
    ("50-100", 50, 100, "50–100 m"),
    ("100-250", 100, 250, "100–250 m"),
    ("250-500", 250, 500, "250–500 m"),
    ("500-1000", 500, 1000, "500 m–1 km"),
    ("gt1000", 1000, None, "> 1 km"),
]

SURVEY_STATUSES = ("not_surveyed", "surveyed", "needs_verification")
INTERVENTION_STATUSES = ("none", "required", "in_progress", "completed")
ADMIN_LEVELS = ("state", "district", "block", "panchayat", "village")
LAYER_CATEGORIES = (
    "road", "river", "stream", "canal", "dam", "wetland",
    "railway", "settlement", "school", "field_visit", "other",
)


# URL query keys understood by WaterbodyFilter.from_params
FILTER_PARAM_KEYS = (
    "datasets", "state", "district", "block", "panchayat", "village", "area_min", "area_max", "area_class",
    "road_max", "road_min", "survey", "intervention", "type", "q", "cross_boundary", "polygon", "near", "ids",
    "cluster", "cluster_plan", "loc_level", "loc_count", "loc_area",
)

# categories whose nearest distance is stored on the water body (fast, indexed)
PRECOMPUTED_DIST = {"road": "road_dist_m", "river": "river_dist_m", "canal": "canal_dist_m"}


class NearFilter(BaseModel):
    category: str
    within_m: float


class UnitSet(BaseModel):
    """An exact list of admin units of one level (e.g. the villages a cluster job was started for)."""
    level: str
    ids: list[int]


class WaterbodyFilter(BaseModel):
    datasets: list[int] | None = None
    # admin units: one or several ids per level (?district=12,15); a water body matches any of them
    state: list[int] | None = None
    district: list[int] | None = None
    block: list[int] | None = None
    panchayat: list[int] | None = None
    village: list[int] | None = None
    area_min: float | None = None
    area_max: float | None = None
    area_classes: list[str] | None = None
    road_max: float | None = None
    road_min: float | None = None
    survey: list[str] | None = None
    intervention: list[str] | None = None
    types: list[str] | None = None
    q: str | None = None
    cross_boundary: bool | None = None
    polygon: dict | None = None               # GeoJSON Polygon/MultiPolygon in EPSG:4326
    near: list[NearFilter] | None = None
    ids: list[int] | None = None
    assigned_to: int | None = None            # user id (forced for field workers)
    cluster: int | None = None                # plan_cluster.id (cluster planning)
    cluster_plan: int | None = None           # cluster_plan.id: members of any cluster of the plan
    # Dashboard: only water bodies inside locations that meet a count / area criterion (criteria.py)
    loc: LocationCriteria | None = None
    unit_set: UnitSet | None = None           # the same, once worked out (never read from a URL)

    # ------------------------------------------------------------------
    @classmethod
    def from_params(cls, p: Mapping[str, str]) -> "WaterbodyFilter":
        """Parse URL query parameters. Lists are comma separated."""

        def lst(k: str) -> list[str] | None:
            v = p.get(k)
            if v is None or v == "":
                return None
            return [x.strip() for x in v.split(",") if x.strip()]

        def num(k: str) -> float | None:
            v = p.get(k)
            if v in (None, ""):
                return None
            try:
                return float(v)
            except ValueError:
                raise ValueError(f"'{k}' must be a number")

        def integer(k: str) -> int | None:
            v = num(k)
            return int(v) if v is not None else None

        def ids(k: str) -> list[int] | None:
            try:
                out = [int(x) for x in lst(k) or []]
            except ValueError:
                raise ValueError(f"'{k}' must be ids separated by commas")
            return sorted(set(out)) or None

        near = None
        if p.get("near"):
            near = []
            for part in p["near"].split(","):
                m = re.fullmatch(r"\s*([a-z_]+):(\d+(?:\.\d+)?)\s*", part)
                if not m:
                    raise ValueError("near must look like 'river:500,settlement:1000'")
                near.append(NearFilter(category=m.group(1), within_m=float(m.group(2))))

        polygon = None
        if p.get("polygon"):
            try:
                polygon = json.loads(p["polygon"])
            except json.JSONDecodeError:
                raise ValueError("polygon must be GeoJSON")

        cross = p.get("cross_boundary")
        return cls(
            datasets=[int(x) for x in lst("datasets") or []] or None,
            state=ids("state"),
            district=ids("district"),
            block=ids("block"),
            panchayat=ids("panchayat"),
            village=ids("village"),
            area_min=num("area_min"),
            area_max=num("area_max"),
            area_classes=lst("area_class"),
            road_max=num("road_max"),
            road_min=num("road_min"),
            survey=lst("survey"),
            intervention=lst("intervention"),
            types=[t for t in (p.get("type") or "").split("|") if t] or None,
            q=(p.get("q") or "").strip() or None,
            cross_boundary=None if cross in (None, "") else cross in ("1", "true", "yes"),
            polygon=polygon,
            near=near,
            ids=[int(x) for x in lst("ids") or []] or None,
            cluster=integer("cluster"),
            cluster_plan=integer("cluster_plan"),
            loc=parse_location(p.get("loc_level") or None, p.get("loc_count") or None, p.get("loc_area") or None),
        )

    # ------------------------------------------------------------------
    def region(self) -> tuple[str, list[int]] | None:
        """Deepest selected admin level and its ids, e.g. ('block', [42, 43])."""
        for lvl in ("village", "panchayat", "block", "district", "state"):
            v = getattr(self, lvl)
            if v is not None:
                return lvl, v
        return None

    def is_unfiltered(self) -> bool:
        """True when no filter at all is set (the map can use the precomputed cluster grid)."""
        return all(v is None for v in self.model_dump().values())

    def without_region(self) -> "WaterbodyFilter":
        return self.model_copy(update={k: None for k in ADMIN_LEVELS})


# ---------------------------------------------------------------------------
# SQL builder
# ---------------------------------------------------------------------------
@dataclass
class Where:
    alias: str = "w"
    prefix: str = "f"
    clauses: list[str] = field(default_factory=list)
    params: dict = field(default_factory=dict)
    _n: int = 0

    def param(self, value) -> str:
        self._n += 1
        name = f"{self.prefix}{self._n}"
        self.params[name] = value
        return f"%({name})s"

    def add(self, clause: str) -> None:
        self.clauses.append(clause)

    @property
    def sql(self) -> str:
        return " AND ".join(self.clauses) if self.clauses else "TRUE"


FilterFn = Callable[[WaterbodyFilter, Where], None]
_REGISTRY: list[FilterFn] = []


def register(fn: FilterFn) -> FilterFn:
    _REGISTRY.append(fn)
    return fn


def build_where(flt: WaterbodyFilter, alias: str = "w", include_region: bool = True, prefix: str = "f") -> Where:
    wh = Where(alias=alias, prefix=prefix)
    f = flt if include_region else flt.without_region()
    for fn in _REGISTRY:
        fn(f, wh)
    return wh


# --- individual filters ----------------------------------------------------
@register
def _datasets(f: WaterbodyFilter, w: Where) -> None:
    a = w.alias
    if f.datasets:
        w.add(f"{a}.dataset_id = ANY({w.param(f.datasets)})")
    # only active, non-deleted waterbody datasets are ever analysed
    w.add(f"{a}.dataset_id IN (SELECT id FROM dataset WHERE category = 'waterbody' AND is_active AND status <> 'deleted')")


@register
def _admin(f: WaterbodyFilter, w: Where) -> None:
    for lvl in ADMIN_LEVELS:
        v = getattr(f, lvl)
        if v:
            w.add(f"{w.alias}.calc_{lvl}_id = ANY({w.param(v)}::int[])")


@register
def _area(f: WaterbodyFilter, w: Where) -> None:
    a = w.alias
    if f.area_min is not None:
        w.add(f"{a}.analysis_area_ha >= {w.param(f.area_min)}")
    if f.area_max is not None:
        w.add(f"{a}.analysis_area_ha <= {w.param(f.area_max)}")
    if f.area_classes:
        parts = []
        for key in f.area_classes:
            if key not in AREA_CLASSES:
                raise ValueError(f"unknown area class '{key}'")
            lo, hi, _ = AREA_CLASSES[key]
            conds = []
            if lo is not None:
                conds.append(f"{a}.analysis_area_ha >= {lo}")
            if hi is not None:
                conds.append(f"{a}.analysis_area_ha < {hi}")
            parts.append("(" + " AND ".join(conds) + ")")
        w.add("(" + " OR ".join(parts) + ")")


@register
def _road(f: WaterbodyFilter, w: Where) -> None:
    a = w.alias
    if f.road_max is not None:
        w.add(f"{a}.road_dist_m <= {w.param(f.road_max)}")
    if f.road_min is not None:
        w.add(f"{a}.road_dist_m >= {w.param(f.road_min)}")


@register
def _status(f: WaterbodyFilter, w: Where) -> None:
    a = w.alias
    if f.survey:
        bad = set(f.survey) - set(SURVEY_STATUSES)
        if bad:
            raise ValueError(f"unknown survey status: {', '.join(bad)}")
        w.add(f"{a}.survey_status = ANY({w.param(f.survey)})")
    if f.intervention:
        bad = set(f.intervention) - set(INTERVENTION_STATUSES)
        if bad:
            raise ValueError(f"unknown intervention status: {', '.join(bad)}")
        w.add(f"{a}.intervention_status = ANY({w.param(f.intervention)})")


@register
def _types(f: WaterbodyFilter, w: Where) -> None:
    if f.types:
        w.add(f"{w.alias}.source_type = ANY({w.param(f.types)})")


@register
def _text(f: WaterbodyFilter, w: Where) -> None:
    if f.q:
        a = w.alias
        p = w.param(f.q)
        like = w.param(f"%{f.q}%")
        idp = w.param(int(f.q)) if f.q.isdigit() else "NULL"
        w.add(f"({a}.id = {idp} OR {a}.source_id = {p} OR {a}.source_name ILIKE {like})")


@register
def _cross(f: WaterbodyFilter, w: Where) -> None:
    if f.cross_boundary is not None:
        w.add(f"{w.alias}.cross_boundary_flag = {w.param(f.cross_boundary)}")


@register
def _polygon(f: WaterbodyFilter, w: Where) -> None:
    if f.polygon:
        g = f.polygon.get("geometry", f.polygon) if isinstance(f.polygon, dict) else f.polygon
        if g.get("type") not in ("Polygon", "MultiPolygon"):
            raise ValueError("polygon filter must be a Polygon or MultiPolygon")
        w.add(f"ST_Intersects({w.alias}.rep_point, ST_SetSRID(ST_GeomFromGeoJSON({w.param(json.dumps(g))}), 4326))")


@register
def _near(f: WaterbodyFilter, w: Where) -> None:
    """Within X metres of any feature of an active reference layer category."""
    for nf in f.near or []:
        if nf.category not in LAYER_CATEGORIES:
            raise ValueError(f"unknown layer category '{nf.category}'")
        if nf.category in PRECOMPUTED_DIST:
            # distance precomputed by jj_derive_waterbodies (indexed column)
            w.add(f"{w.alias}.{PRECOMPUTED_DIST[nf.category]} <= {w.param(nf.within_m)}")
            continue
        w.add(
            f"""EXISTS (SELECT 1 FROM layer_feature lf
                 JOIN dataset ld ON ld.id = lf.dataset_id AND ld.is_active AND ld.status <> 'deleted'
                 WHERE lf.category = {w.param(nf.category)}
                   AND ST_DWithin(lf.geom_m, ST_Transform({w.alias}.geom, jj_setting('distance_srid')::int),
                                  {w.param(nf.within_m)} * jj_dist_scale(coalesce({w.alias}.rep_point, ST_PointOnSurface({w.alias}.geom)),
                                                                        jj_setting('distance_srid')::int)))"""
        )


@register
def _ids(f: WaterbodyFilter, w: Where) -> None:
    if f.ids:
        w.add(f"{w.alias}.id = ANY({w.param(f.ids)})")


@register
def _assigned(f: WaterbodyFilter, w: Where) -> None:
    if f.assigned_to is not None:
        w.add(
            f"EXISTS (SELECT 1 FROM field_assignment fa WHERE fa.waterbody_id = {w.alias}.id "
            f"AND fa.user_id = {w.param(f.assigned_to)} AND fa.status <> 'cancelled')"
        )


@register
def _cluster(f: WaterbodyFilter, w: Where) -> None:
    if f.cluster is not None:
        w.add(f"{w.alias}.id IN (SELECT waterbody_id FROM plan_cluster_member WHERE cluster_id = {w.param(f.cluster)})")
    if f.cluster_plan is not None:
        w.add(f"{w.alias}.id IN (SELECT m.waterbody_id FROM plan_cluster_member m JOIN plan_cluster c ON c.id = m.cluster_id "
              f"WHERE c.plan_id = {w.param(f.cluster_plan)})")


# The criteria of `loc` need the database (the summary table, or a count of the selection): services/analytics.py
# registers the function that adds that condition, so this module stays free of database code.
LocationResolver = Callable[[WaterbodyFilter, Where], None]
_LOCATION_RESOLVER: LocationResolver | None = None


def set_location_resolver(fn: LocationResolver) -> None:
    global _LOCATION_RESOLVER
    _LOCATION_RESOLVER = fn


@register
def _locations(f: WaterbodyFilter, w: Where) -> None:
    if f.unit_set is not None:
        if f.unit_set.level not in ADMIN_LEVELS:
            raise ValueError(f"unknown unit level '{f.unit_set.level}'")
        w.add(f"{w.alias}.calc_{f.unit_set.level}_id = ANY({w.param(f.unit_set.ids)}::int[])")
    if f.loc is not None and f.loc.active:
        if _LOCATION_RESOLVER is None:
            raise RuntimeError("location criteria need the analytics service (app.services.analytics)")
        _LOCATION_RESOLVER(f, w)


def area_class_of(ha: float | None) -> str | None:
    if ha is None:
        return None
    for k, (lo, hi, _) in AREA_CLASSES.items():
        if (lo is None or ha >= lo) and (hi is None or ha < hi):
            return k
    return None


def describe(flt: WaterbodyFilter, unit: str = "ha") -> Iterable[str]:
    """Human-readable filter summary (used in export headers and cluster plans). unit="acres": areas in acres."""
    def area(ha: float) -> str:
        if unit == "acres":
            from .units import fmt_acres
            return fmt_acres(ha)
        return f"{ha} ha"
    if flt.area_min is not None:
        yield f"area ≥ {area(flt.area_min)}"
    if flt.area_max is not None:
        yield f"area ≤ {area(flt.area_max)}"
    if flt.area_classes:
        yield "area class: " + ", ".join(AREA_CLASSES[k][2] for k in flt.area_classes)
    if flt.road_max is not None:
        yield f"road distance ≤ {flt.road_max:g} m"
    if flt.road_min is not None:
        yield f"road distance ≥ {flt.road_min:g} m"
    if flt.survey:
        yield "survey: " + ", ".join(flt.survey)
    if flt.intervention:
        yield "intervention: " + ", ".join(flt.intervention)
    if flt.types:
        yield "type: " + ", ".join(flt.types)
    for nf in flt.near or []:
        yield f"within {nf.within_m:g} m of {nf.category}"
    if flt.polygon:
        yield "inside drawn polygon"
    if flt.cross_boundary is not None:
        yield "crosses admin boundary" if flt.cross_boundary else "does not cross boundary"
    if flt.cluster is not None:
        yield f"in cluster {flt.cluster}"
    if flt.cluster_plan is not None:
        yield f"in cluster plan {flt.cluster_plan}"
    if flt.loc is not None and flt.loc.active:
        yield "in " + flt.loc.words()
    if flt.unit_set is not None:
        yield f"in {len(flt.unit_set.ids):,} chosen {flt.unit_set.level}s"
