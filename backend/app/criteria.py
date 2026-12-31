"""Location criteria: "villages with at least 50 water bodies", "districts with 1,000 to 5,000 acres of them".

A criterion is an operator and one or two numbers. It is written in the URL as `op:value[:value2][:unit]`:

    loc_count=gte:50                 at least 50 water bodies
    loc_count=btw:10:50              from 10 to 50 (both included)
    loc_area=gte:50:ac               at least 50 acres        (units: ac, ha, km2; acres when left out)
    loc_area=btw:100:500:ac          100 to 500 acres
    loc_level=village                where it is evaluated (state | district | block | panchayat | village)

Evaluated per location of that level, never across the selection: with `loc_level=district` a district qualifies
on its own count / area. The count is of water bodies (each counted once, where its centre lies); the area is the
total of the area of those water bodies, a pond on a boundary sharing its area between the units it touches
(the rule of services/stats.py). Pure module: no database.
"""
from __future__ import annotations

import math
from typing import Callable

from pydantic import BaseModel

from .units import ACRES_PER_HA

LEVELS = ("state", "district", "block", "panchayat", "village")
OPS = ("gte", "lte", "gt", "lt", "eq", "btw")
# units per hectare
AREA_UNITS: dict[str, float] = {"ac": ACRES_PER_HA, "ha": 1.0, "km2": 0.01}
UNIT_NAMES = {"ac": "acres", "ha": "ha", "km2": "km²"}
OP_WORDS = {"gte": "at least", "lte": "at most", "gt": "more than", "lt": "fewer than", "eq": "exactly"}
MAX_VALUE = 1e12            # larger than anything on Earth: rejects typos like 1e30 early


class Criterion(BaseModel):
    op: str
    a: float
    b: float | None = None
    unit: str = "ac"            # area only

    def words(self, noun: str) -> str:
        """at least 50 water bodies / between 100 and 500 acres"""
        u = f" {UNIT_NAMES[self.unit]}" if noun == "area" else " water bodies"
        if self.op == "btw":
            return f"between {_n(self.a)} and {_n(self.b)}{u}"
        w = OP_WORDS[self.op]
        if noun == "area" and self.op in ("lt", "gt"):
            w = "less than" if self.op == "lt" else "more than"
        return f"{w} {_n(self.a)}{u}"


class LocationCriteria(BaseModel):
    level: str = "village"
    count: Criterion | None = None
    area: Criterion | None = None

    @property
    def active(self) -> bool:
        return self.count is not None or self.area is not None

    def words(self) -> str:
        parts = [c.words(k) for k, c in (("count", self.count), ("area", self.area)) if c]
        return f"{self.level}s with " + " and ".join(parts) if parts else f"every {self.level}"


def _n(v: float | None) -> str:
    if v is None:
        return "?"
    return f"{v:,.0f}" if float(v).is_integer() else f"{v:,.2f}".rstrip("0").rstrip(".")


def _num(text: str, what: str) -> float:
    try:
        v = float(text)
    except ValueError:
        raise ValueError(f"{what}: '{text}' is not a number") from None
    if not math.isfinite(v):
        raise ValueError(f"{what}: '{text}' is not a number")
    return v


def parse_criterion(text: str | None, kind: str) -> Criterion | None:
    """`kind` is 'count' or 'area'. Raises ValueError with a message that can be shown to the user."""
    if text is None or not text.strip():
        return None
    what = "Water-body count" if kind == "count" else "Total area"
    parts = [p.strip() for p in text.strip().split(":")]
    op = parts[0].lower()
    if op not in OPS:
        raise ValueError(f"{what}: unknown condition '{parts[0]}' (use {', '.join(OPS)})")
    unit = "ac"
    rest = parts[1:]
    if kind == "area" and rest and rest[-1].lower() in AREA_UNITS:
        unit = rest[-1].lower()
        rest = rest[:-1]
    elif kind == "area" and rest and not _is_number(rest[-1]):
        raise ValueError(f"{what}: unknown unit '{rest[-1]}' (use ac, ha or km2)")
    need = 2 if op == "btw" else 1
    if len(rest) != need:
        raise ValueError(f"{what}: '{op}' needs {'two numbers' if need == 2 else 'one number'}")
    a = _num(rest[0], what)
    b = _num(rest[1], what) if need == 2 else None
    return validate(Criterion(op=op, a=a, b=b, unit=unit), kind)


def _is_number(s: str) -> bool:
    try:
        float(s)
        return True
    except ValueError:
        return False


def validate(c: Criterion, kind: str) -> Criterion:
    what = "Water-body count" if kind == "count" else "Total area"
    for v in (c.a, c.b):
        if v is None:
            continue
        if v < 0:
            raise ValueError(f"{what} cannot be negative")
        if v > MAX_VALUE:
            raise ValueError(f"{what}: {v:g} is too large")
        if kind == "count" and not float(v).is_integer():
            raise ValueError(f"{what} must be a whole number")
    if c.op == "btw":
        if c.b is None:
            raise ValueError(f"{what}: give both ends of the range")
        if c.a > c.b:
            raise ValueError(f"{what}: the minimum ({_n(c.a)}) is larger than the maximum ({_n(c.b)})")
    if c.op == "lt" and c.a == 0:
        raise ValueError(f"{what}: nothing is less than 0")
    if kind == "area" and c.unit not in AREA_UNITS:
        raise ValueError(f"{what}: unknown unit '{c.unit}'")
    return c


def parse_location(level: str | None, count: str | None, area: str | None) -> LocationCriteria | None:
    """None when no threshold is given (the level alone only chooses what the table lists)."""
    if level and level not in LEVELS:
        raise ValueError(f"Aggregation level must be one of {', '.join(LEVELS)}")
    c, a = parse_criterion(count, "count"), parse_criterion(area, "area")
    if c is None and a is None:
        return None
    return LocationCriteria(level=level or "village", count=c, area=a)


def to_param(c: Criterion | None, kind: str) -> str | None:
    """The URL form of a criterion (what parse_criterion reads back)."""
    if c is None:
        return None
    nums = [_n_raw(c.a)] + ([_n_raw(c.b)] if c.op == "btw" else [])
    return ":".join([c.op, *nums] + ([c.unit] if kind == "area" else []))


def _n_raw(v: float | None) -> str:
    return f"{v:g}"


# ---------------------------------------------------------------------------
# SQL
# ---------------------------------------------------------------------------
def count_sql(c: Criterion, col: str, param: Callable[[object], str]) -> str:
    """Condition on an integer count column; `param` registers a bound value and returns its placeholder."""
    if c.op == "btw":
        return f"({col} >= {param(c.a)} AND {col} <= {param(c.b)})"
    sym = {"gte": ">=", "lte": "<=", "gt": ">", "lt": "<", "eq": "="}[c.op]
    return f"{col} {sym} {param(c.a)}"


def area_sql(c: Criterion, col: str, param: Callable[[object], str]) -> str:
    """Condition on an area column in hectares. The thresholds are converted to hectares (so an index on the column
    stays usable); "exactly" compares the area as shown, to two decimals, because no sum of areas is an exact number."""
    per_ha = AREA_UNITS[c.unit]
    if c.op == "eq":
        return f"round(({col} * {per_ha!r})::numeric, 2) = round({param(c.a)}::numeric, 2)"
    if c.op == "btw":
        return f"({col} >= {param(c.a / per_ha)} AND {col} <= {param(c.b / per_ha)})"
    sym = {"gte": ">=", "lte": "<=", "gt": ">", "lt": "<"}[c.op]
    return f"{col} {sym} {param(c.a / per_ha)}"


def criteria_sql(lc: LocationCriteria, count_col: str, area_col: str, param: Callable[[object], str]) -> str:
    conds = []
    if lc.count:
        conds.append(count_sql(lc.count, count_col, param))
    if lc.area:
        conds.append(area_sql(lc.area, area_col, param))
    return " AND ".join(conds) if conds else "TRUE"
