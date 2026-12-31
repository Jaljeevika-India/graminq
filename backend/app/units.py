"""Area units. Areas are stored and computed in hectares (as the NWIC / SAC data); cluster planning shows acres."""
from __future__ import annotations

from decimal import Decimal

ACRES_PER_HA = 2.4710538146716534     # 1 ha = 10,000 m²; 1 acre = 4,046.8564224 m² (international acre)


def acres(ha: float | Decimal | None) -> float | None:
    return None if ha is None else float(ha) * ACRES_PER_HA     # the database may give a Decimal


def fmt_acres(ha: float | Decimal | None) -> str:
    """12.4 acres, 1,250 acres, 0.25 acres (precision as for hectares in the app)."""
    if ha is None:
        return "—"
    a = float(ha) * ACRES_PER_HA
    d = 0 if a >= 100 else 1 if a >= 10 else 2 if a >= 0.1 else 3
    text = f"{a:,.{d}f}".rstrip("0").rstrip(".") if d else f"{a:,.0f}"
    return f"{text} {'acre' if text == '1' else 'acres'}"
