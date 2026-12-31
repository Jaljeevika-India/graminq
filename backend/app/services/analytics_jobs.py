"""Cluster generation as a job: created at once, worked through in parts, resumable.

Why not a background worker: the API runs as serverless functions (Vercel), which end when the request ends, and the
project deliberately has no queue or worker infrastructure. So the job lives in the database (analytics_job) and is
worked through by `run` requests, each of which plans as many parts as fit in a time budget and returns the
progress; the page repeats `run` until the job is complete. Closing the page loses nothing: the job is listed and
can be continued, and a part that is done is never done twice (its clusters and its "done" mark are one transaction).

A part is one district (or one block of a district that is too big for one run): the same split as
services/clusters.parts, which also guarantees clusters do not cross the boundary rule between parts.

How parts are worked: a runner CLAIMS the next pending part (a short transaction that marks it 'working'), plans it
with no lock and no transaction held (planning takes seconds, and holds its own database connections), then FINISHES it
in a second short transaction that checks the claim is still its own and the job is still running. So a cancel never waits for
a part, two runners never plan the same part, a runner that dies leaves a claim that expires (CLAIM_TTL_S) and is taken over,
and a database error part-way leaves the job running (the claim is released) instead of failing it.

The result is an ordinary cluster plan (status 'draft'), so everything cluster planning offers works on it:
approving, assigning clusters to field workers, the visit order, exports.

Eligible locations (the Dashboard's criteria) are worked out once, when the job is created, and kept as a list of
units: every part uses that exact list, so a part never changes who qualifies (a state-wide criterion cannot be
judged on one district's share of it).
"""
from __future__ import annotations

import logging
import time
import uuid

import psycopg
from psycopg.types.json import Jsonb

from .. import db
from ..filters import FILTER_PARAM_KEYS, UnitSet, WaterbodyFilter
from ..units import ACRES_PER_HA
from . import analytics
from . import clusters as svc

log = logging.getLogger("jaljeevika")

TIME_BUDGET_S = 38           # one run request stops starting new parts after this (a function may run 60 s)
STEP_TIMEOUT_MS = 50_000
CLAIM_TTL_S = 120            # a part claimed longer ago than this is taken to have been abandoned (a function was killed)
BUSY_WAIT_S = 12             # a run request that finds every remaining part claimed by others waits this long, then reports
LOC_KEYS = ("loc_level", "loc_count", "loc_area")


class JobError(ValueError):
    pass


def selection_dict(query: dict[str, str]) -> dict[str, str]:
    """The selection (water-body filter keys) of a request, as stored with the job."""
    return {k: v for k, v in query.items() if k in FILTER_PARAM_KEYS and v != ""}


def _flt_for(job: dict, part: dict | None) -> WaterbodyFilter:
    base = {k: v for k, v in (job["filters"] or {}).items() if k not in LOC_KEYS}
    flt = WaterbodyFilter.from_params(base)
    if job["unit_ids"] is not None:
        flt.unit_set = UnitSet(level=job["unit_level"], ids=list(job["unit_ids"]))
    if part:
        flt.district = [part["district_id"]]
        if part.get("block_id"):
            flt.block = [part["block_id"]]
    return flt


def create(flt: WaterbodyFilter, selection: dict[str, str], params: svc.ClusterParams, name: str, note: str | None,
           user_id: int) -> dict:
    """Validate, work out what the job will plan and queue it. Raises JobError with a message for the user."""
    if not (flt.state or flt.district or flt.block or flt.panchayat or flt.village):
        raise JobError("Choose at least one state (or a district, block or village) to generate clusters for: "
                       "a job plans one region at a time.")
    if flt.cluster is not None or flt.cluster_plan is not None:
        raise JobError("Cannot cluster the members of another cluster plan")
    criteria_text = None
    run_flt = flt
    unit_level, unit_ids = None, None
    if flt.loc is not None and flt.loc.active:
        if flt.loc.level == "state":
            raise JobError("Clusters are made inside a state: evaluate the criteria per district, block, panchayat or village.")
        criteria_text = "in " + flt.loc.words()
        unit_level, unit_ids = analytics.eligible_units(flt)
        if not unit_ids:
            raise JobError(f"No {flt.loc.level} meets the criteria ({flt.loc.words()}), so there is nothing to cluster.")
        run_flt = flt.model_copy(update={"loc": None, "unit_set": UnitSet(level=unit_level, ids=unit_ids)})
    plan = svc.parts(run_flt)
    if not plan["total"] or not plan["parts"]:
        raise JobError("No water bodies match this selection.")
    parts = [{**p, "status": "pending"} for p in plan["parts"]]
    row = db.fetch_one(
        """INSERT INTO analytics_job (name, filters, criteria, unit_level, unit_ids, params, parts, parts_total, input_count, created_by)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (name, Jsonb(selection), Jsonb({"text": criteria_text, "units": len(unit_ids) if unit_ids else None,
                                        "outside": plan["outside"]}),
         unit_level, unit_ids, Jsonb(params.model_dump()), Jsonb(parts), len(parts), plan["total"] - plan["outside"], user_id))
    log.info("cluster job %s created: %d parts, %d water bodies", row["id"], len(parts), plan["total"])
    return get(row["id"])


def _public(job: dict, with_parts: bool = False) -> dict:
    parts = job["parts"] or []
    total = job["parts_total"] or 0
    started, finished = job["started_at"], job["finished_at"]
    elapsed = None
    if started:
        elapsed = ((finished or job["updated_at"]) - started).total_seconds()
    done = job["parts_done"]
    pct = round(100 * done / total) if total else 0
    errors = [{"part": f"{p.get('district') or ''}{' · ' + p['block'] if p.get('block') else ''}".strip(), "error": p["error"]}
              for p in parts if p.get("status") == "failed"]
    nxt = next((p for p in parts if p.get("status") in ("pending", "working")), None)
    out = {
        "id": job["id"], "name": job["name"], "status": job["status"], "kind": job["kind"],
        "progress": {"parts_total": total, "parts_done": done, "percent": 100 if job["status"] == "completed" else pct,
                     "next": f"{nxt.get('district') or ''}{' · ' + nxt['block'] if nxt.get('block') else ''}".strip() if nxt else None,
                     "eta_s": round(elapsed / done * (total - done)) if elapsed and done and job["status"] == "running" else None},
        "input_count": job["input_count"], "cluster_count": job["cluster_count"], "clustered": job["clustered"],
        "unclustered": job["unclustered"], "area_ha": job["area_ha"], "area_acres": (job["area_ha"] or 0) * ACRES_PER_HA,
        "plan_id": job["plan_id"], "error": job["error"], "errors": errors, "params": job["params"],
        "criteria": (job["criteria"] or {}).get("text"), "eligible_units": (job["criteria"] or {}).get("units"),
        "level": job["unit_level"], "outside": (job["criteria"] or {}).get("outside", 0),
        "created_at": job["created_at"], "started_at": started, "finished_at": finished, "elapsed_s": elapsed,
        "created_by": job.get("created_by_name"),
    }
    if with_parts:
        out["parts"] = [{k: v for k, v in p.items() if k not in ("token", "claimed_at")} for p in parts]
    return out


_GET = """SELECT j.*, u.full_name AS created_by_name FROM analytics_job j LEFT JOIN app_user u ON u.id = j.created_by"""


def get(job_id: int, with_parts: bool = False) -> dict:
    job = db.fetch_one(f"{_GET} WHERE j.id = %s", (job_id,))
    if not job:
        raise LookupError("Job not found")
    return _public(job, with_parts)


def list_jobs(limit: int = 20) -> list[dict]:
    return [_public(j) for j in db.fetch_all(f"{_GET} ORDER BY j.created_at DESC LIMIT %s", (limit,))]


def cancel(job_id: int) -> dict:
    db.execute("""UPDATE analytics_job SET status = 'cancelled', finished_at = now(), updated_at = now()
                  WHERE id = %s AND status IN ('queued', 'running')""", (job_id,))
    return get(job_id)


# ---------------------------------------------------------------------------
_OPEN = ("pending", "working")


def _close(conn, job_id: int, parts: list[dict]) -> None:
    """No part left to plan: the job is complete (or failed when not one part could be planned)."""
    ok = any(p.get("status") == "done" for p in parts)
    conn.execute("""UPDATE analytics_job SET status = %s, finished_at = now(), updated_at = now(), error = %s WHERE id = %s""",
                 ("completed" if ok else "failed", None if ok else "Every part failed: see the messages.", job_id))
    conn.execute("""UPDATE cluster_plan SET updated_at = now() WHERE id = (SELECT plan_id FROM analytics_job WHERE id = %s)""", (job_id,))


def _claim(job_id: int) -> tuple[str, dict | None]:
    """Take the next part to plan. ('claimed', {...}) or ('finished' | 'busy', None): nothing is left to do / the
    remaining parts are being planned by someone else."""
    with db.long_transaction(15_000) as conn:
        job = conn.execute("SELECT * FROM analytics_job WHERE id = %s FOR UPDATE", (job_id,)).fetchone()
        if not job or job["status"] not in ("queued", "running"):
            return "finished", None
        parts, now = job["parts"], time.time()
        idx = next((i for i, p in enumerate(parts) if p.get("status") == "pending"), None)
        if idx is None:      # a claim whose runner never came back
            idx = next((i for i, p in enumerate(parts) if p.get("status") == "working" and now - p.get("claimed_at", 0) > CLAIM_TTL_S), None)
        if idx is None:
            if any(p.get("status") == "working" for p in parts):
                return "busy", None
            _close(conn, job_id, parts)
            return "finished", None
        token = uuid.uuid4().hex
        parts[idx] = {**parts[idx], "status": "working", "claimed_at": now, "token": token}
        conn.execute("""UPDATE analytics_job SET parts = %s, status = 'running', started_at = coalesce(started_at, now()),
                            updated_at = now() WHERE id = %s""", (Jsonb(parts), job_id))
        return "claimed", {"idx": idx, "token": token, "job": job}


def _release(job_id: int, idx: int, token: str) -> None:
    """Give a claimed part back (a database error interrupted its planning): best effort, the claim also expires."""
    try:
        with db.long_transaction(10_000) as conn:
            job = conn.execute("SELECT parts FROM analytics_job WHERE id = %s FOR UPDATE", (job_id,)).fetchone()
            if job and job["parts"][idx].get("token") == token and job["parts"][idx].get("status") == "working":
                job["parts"][idx] = {k: v for k, v in job["parts"][idx].items() if k not in ("token", "claimed_at")} | {"status": "pending"}
                conn.execute("UPDATE analytics_job SET parts = %s WHERE id = %s", (Jsonb(job["parts"]), job_id))
    except psycopg.Error:
        log.warning("cluster job %s: could not release part %s (its claim expires by itself)", job_id, idx)


def _plan_part(job: dict, part: dict) -> dict:
    """Plan one part (no lock, no transaction of ours held). {'out': compute result} or {'error': message}."""
    params = svc.ClusterParams(**{k: v for k, v in job["params"].items() if k in svc.ClusterParams.model_fields})
    try:
        return {"out": svc.compute(_flt_for(job, part), params)}
    except (svc.TooMany, ValueError) as e:                      # this part cannot be planned; the others can
        return {"error": str(e)}
    except (psycopg.OperationalError, psycopg.InterfaceError):  # the database, not the data: the part is tried again
        raise
    except Exception as e:                                       # noqa: BLE001 - one bad part must not end the job
        log.exception("cluster job %s: part failed", job["id"])
        return {"error": f"Unexpected error: {str(e)[:200]}"}


def _finish(job_id: int, idx: int, token: str, res: dict, ms: int) -> str:
    """Store a planned part: 'more', 'finished', or 'discarded' (the job was cancelled, or the claim was taken over)."""
    from ..routers.clusters import _insert_clusters           # lazily: that module imports the services
    with db.long_transaction(STEP_TIMEOUT_MS) as conn:
        job = conn.execute("SELECT * FROM analytics_job WHERE id = %s FOR UPDATE", (job_id,)).fetchone()
        if not job or job["status"] not in ("queued", "running"):
            return "discarded"
        parts = job["parts"]
        part = parts[idx]
        if part.get("status") != "working" or part.get("token") != token:
            return "discarded"
        plan_id, clusters, clustered, unclustered, area = job["plan_id"], 0, 0, 0, 0.0
        part = {k: v for k, v in part.items() if k not in ("token", "claimed_at")}
        if "error" in res:
            part.update(status="failed", error=res["error"])
        else:
            out = res["out"]
            part.update(status="done", clusters=len(out["clusters"]), input=out["input_count"], clustered=out["clustered"])
            clusters, clustered, unclustered, area = len(out["clusters"]), out["clustered"], out["input_count"] - out["clustered"], out["clustered_area_ha"]
            if out["clusters"]:
                if plan_id is None:
                    crit = (job["criteria"] or {}).get("text")
                    plan_id = conn.execute(
                        """INSERT INTO cluster_plan (name, filters, params, note, input_count, created_by)
                           VALUES (%s, %s, %s, %s, 0, %s) RETURNING id""",
                        (job["name"], Jsonb(job["filters"]), Jsonb(job["params"]),
                         f"Made by the Dashboard cluster job {job_id}" + (f" for {crit}" if crit else ""), job["created_by"])).fetchone()["id"]
                seq0 = conn.execute("SELECT coalesce(max(seq), 0) AS s FROM plan_cluster WHERE plan_id = %s", (plan_id,)).fetchone()["s"]
                _insert_clusters(conn, plan_id, out["clusters"], seq0)
                conn.execute("UPDATE cluster_plan SET input_count = input_count + %s, updated_at = now() WHERE id = %s", (out["input_count"], plan_id))
        part["ms"] = ms
        parts[idx] = part
        conn.execute(
            """UPDATE analytics_job SET parts = %s, parts_done = parts_done + 1, updated_at = now(), plan_id = %s,
                   cluster_count = cluster_count + %s, clustered = clustered + %s, unclustered = unclustered + %s,
                   area_ha = area_ha + %s WHERE id = %s""",
            (Jsonb(parts), plan_id, clusters, clustered, unclustered, area, job_id))
        if any(p.get("status") in _OPEN for p in parts):
            return "more"
        _close(conn, job_id, parts)
        return "finished"


def _step(job_id: int) -> str:
    """Plan one part. 'more' (parts left), 'finished' (nothing left, or the job was stopped) or 'busy' (the parts that
    are left are being planned by another request: it does the work, this one only reports)."""
    state, c = _claim(job_id)
    if state != "claimed":
        return state
    t0 = time.perf_counter()
    try:
        res = _plan_part(c["job"], c["job"]["parts"][c["idx"]])
    except BaseException:
        _release(job_id, c["idx"], c["token"])
        raise
    ms = round((time.perf_counter() - t0) * 1000)
    state = _finish(job_id, c["idx"], c["token"], res, ms)
    analytics.record("cluster-part", ms, "job", len(res["out"]["clusters"]) if "out" in res else 0)
    return "finished" if state == "discarded" else state


def run(job_id: int, budget_s: float = TIME_BUDGET_S) -> dict:
    """Plan parts until the time budget is used or the job is complete; returns the job's progress. A database error
    ends this call (the server answers 503 / 504) but not the job: it stays as it was and the next call continues."""
    t_end = time.monotonic() + budget_s
    last, waited = 0.0, 0.0
    while True:
        t0 = time.monotonic()
        state = _step(job_id)
        if state == "busy":                      # others are planning the rest: wait a little instead of spinning
            if waited >= BUSY_WAIT_S or time.monotonic() + 1.5 > t_end:
                break
            time.sleep(1.5)
            waited += 1.5
            continue
        last = max(last, time.monotonic() - t0)
        # another part only if it is likely to fit (the slowest part so far, with some margin)
        if state != "more" or time.monotonic() + last * 1.3 > t_end:
            break
    return get(job_id)
