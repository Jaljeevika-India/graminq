from __future__ import annotations

from fastapi import Depends, HTTPException, Request

from .auth import User, any_user
from .filters import WaterbodyFilter


def parse_filter(request: Request, user: User) -> WaterbodyFilter:
    try:
        f = WaterbodyFilter.from_params(request.query_params)
    except (ValueError, TypeError) as e:
        raise HTTPException(422, str(e))
    # Field workers default to their assigned water bodies, but can explore all when all=1 or assigned=all
    allow_all = request.query_params.get("all") in ("1", "true") or request.query_params.get("assigned") in ("0", "all")
    if (user.is_field and not allow_all) or request.query_params.get("assigned") == "me":
        f.assigned_to = user.id
    return f


def waterbody_filter(request: Request, user: User = Depends(any_user)) -> WaterbodyFilter:
    return parse_filter(request, user)
