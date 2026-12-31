"""State packs: list states, load a state on demand, unload, build packs (see services/packs.py).

Every POST does one small step and returns {done, message, pct}; the browser calls it again until done.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from ..auth import User, admin_only, any_user
from ..services import packs

router = APIRouter(tags=["state packs"])


def _step(fn, sid: int) -> dict:
    if not packs.packs_enabled():
        # nothing to load from, and an unloaded state could not come back on this site
        raise HTTPException(422, packs.NO_PACKS)
    try:
        return fn(sid)
    except LookupError as e:
        raise HTTPException(404, str(e))


@router.get("/state-packs")
def list_states(_: User = Depends(any_user)):
    """Every state: loaded / unloaded / loading, pack size and last use, plus the database budget."""
    return packs.status_list()


@router.post("/state-packs/{sid}/touch", status_code=204)
def touch(sid: int, _: User = Depends(any_user)):
    packs.touch(sid)


@router.post("/state-packs/{sid}/load")
def load(sid: int, force: bool = False, user: User = Depends(any_user)):
    """Load a state on demand (any signed-in user). Unloads least-recently-used states first if needed. A state used
    in the last 10 minutes is unloaded only with force=true, which admins and analysts may send after a 409."""
    if force and user.is_field:
        raise HTTPException(403, "Field workers cannot unload a state someone may be using")
    try:
        return _step(lambda s: packs.load_step(s, force), sid)
    except packs.InUse as e:
        raise HTTPException(409, str(e))


@router.post("/state-packs/{sid}/unload")
def unload(sid: int, _: User = Depends(admin_only)):
    return _step(packs.unload_step, sid)


@router.post("/state-packs/{sid}/build")
def build(sid: int, _: User = Depends(admin_only)):
    """Export the state's current data into a pack (object storage), one part per call."""
    return _step(packs.build_step, sid)
