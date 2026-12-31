from __future__ import annotations

from fastapi import APIRouter, Depends

from .. import db
from ..auth import User, any_user
from ..filters import AREA_CLASSES, INTERVENTION_STATUSES, LAYER_CATEGORIES, ROAD_BUCKETS, SURVEY_STATUSES

router = APIRouter(tags=["meta"])


@router.get("/health")
def health():
    row = db.fetch_one("SELECT postgis_lib_version() AS postgis, version() AS postgres")
    return {"ok": True, **row}


@router.get("/meta")
def meta(_: User = Depends(any_user)):
    from .. import cache
    return cache.cached_json(cache.key("meta"), _meta)


def _meta():
    settings = {r["key"]: {"value": r["value"], "description": r["description"]}
                for r in db.fetch_all("SELECT key, value, description FROM app_setting ORDER BY key")}
    counts = db.fetch_all(
        """SELECT category, count(*) FILTER (WHERE is_active) AS active, count(*) AS total
           FROM dataset WHERE status <> 'deleted' GROUP BY category"""
    )
    types = db.fetch_all(
        """SELECT source_type AS type, count(*) AS count FROM waterbody
           WHERE source_type IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 40"""
    )
    return {
        "settings": settings,
        "area_classes": [{"key": k, "lo": lo, "hi": hi, "label": lab} for k, (lo, hi, lab) in AREA_CLASSES.items()],
        "road_buckets": [{"key": k, "lo": lo, "hi": hi, "label": lab} for k, lo, hi, lab in ROAD_BUCKETS],
        "survey_statuses": SURVEY_STATUSES,
        "intervention_statuses": INTERVENTION_STATUSES,
        "layer_categories": LAYER_CATEGORIES,
        "dataset_counts": {r["category"]: r for r in counts},
        "waterbody_types": types,
    }
