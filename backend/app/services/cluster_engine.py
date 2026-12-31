"""The rules that turn neighbourhood groups into work clusters: size / width limits, what happens to
pieces that end up too small, left-over water bodies, and the visit order.

The same rules, step for step, as frontend/src/workers/clusterEngine.ts (the browser planner), so the
server and the browser make the same plan from the same points (clusterEngine.test.ts checks it
against tools/make_planning_fixtures.py). Pure: no database. Points are indices into X / Y (metres);
every list of points is kept in id order, which makes every tie-break the same in both languages.

1. Splitting (a group over max_size, or wider than max_span_m): cut in two, again and again.
   The cut is the natural one (2-means from the two points farthest apart) when it keeps the fewest
   possible clusters and both sides at least min_size; otherwise, for a size cut, the group is cut
   across its long axis into shares of the ideal number of clusters. So every cluster obeys both
   limits, and a size cut never leaves a piece under min_size while max_size >= 2 * min_size - 1.
2. A piece still under min_size (a width cut can isolate an outlier) joins the nearest other piece of
   its group when the union keeps both limits; otherwise its water bodies are left over.
3. Left-overs (too few neighbours, or cut off by the limits) may be attached to the nearest cluster
   with a member within attach_m, if that cluster has room (optional).
4. Visit order: greedy nearest neighbour from the member nearest a road, then 2-opt (reverse a stretch
   of the route whenever that makes it shorter). Straight-line distances.
"""
from __future__ import annotations

import math
from collections.abc import Sequence

KMEANS_ITER = 50       # Lloyd iterations of a 2-means cut (it settles in a few)
TWO_OPT_MAX = 150      # stops; above this the greedy route is kept (2-opt costs n^2 per pass)
TWO_OPT_PASSES = 25
SWEEP_ABOVE = 600      # stops; above this the route is a west-to-east sweep
EPS = 1e-7             # metres: a 2-opt change must shorten the route by more than this


def _d(X: Sequence[float], Y: Sequence[float], a: int, b: int) -> float:
    dx, dy = X[a] - X[b], Y[a] - Y[b]
    return math.sqrt(dx * dx + dy * dy)


def hull(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Convex hull, monotone chain, counter-clockwise, no repeated point."""
    s = sorted(pts)
    if len(s) < 3:
        return s

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lo: list[tuple[float, float]] = []
    for p in s:
        while len(lo) >= 2 and cross(lo[-2], lo[-1], p) <= 0:
            lo.pop()
        lo.append(p)
    up: list[tuple[float, float]] = []
    for p in reversed(s):
        while len(up) >= 2 and cross(up[-2], up[-1], p) <= 0:
            up.pop()
        up.append(p)
    return lo[:-1] + up[:-1]


def span(a: Sequence[int], X: Sequence[float], Y: Sequence[float]) -> float:
    """Largest distance between two members (the hull's diameter), metres."""
    if len(a) < 2:
        return 0.0
    h = hull([(X[i], Y[i]) for i in a])
    best = 0.0
    for i in range(len(h)):
        for j in range(i + 1, len(h)):
            dx, dy = h[i][0] - h[j][0], h[i][1] - h[j][1]
            d = math.sqrt(dx * dx + dy * dy)
            if d > best:
                best = d
    return best


class Limits:
    def __init__(self, min_size: int, max_size: int | None, max_span_m: float | None):
        self.min_size, self.max_size, self.max_span = min_size, max_size, max_span_m

    def ok(self, a: Sequence[int], X, Y) -> bool:
        return ((self.max_size is None or len(a) <= self.max_size)
                and (self.max_span is None or span(a, X, Y) <= self.max_span))


def _ceil_div(a: int, b: int) -> int:
    return -(-a // b)


def _bisect(g: list[int], X, Y, lim: Limits) -> tuple[list[int], list[int]]:
    n = len(g)
    first = g[0]
    for i in g:                                         # south-west-most point
        if X[i] < X[first] or (X[i] == X[first] and Y[i] < Y[first]):
            first = i
    second, far = first, 0.0
    for i in g:                                         # the point farthest from it
        dx, dy = X[i] - X[first], Y[i] - Y[first]
        d = dx * dx + dy * dy
        if d > far:
            far, second = d, i
    c0x, c0y, c1x, c1y = X[first], Y[first], X[second], Y[second]
    side: list[bool] | None = None                      # True: second side
    if far > 0:
        for _ in range(KMEANS_ITER):
            new = []
            nb = 0
            for i in g:
                ax, ay, bx, by = X[i] - c0x, Y[i] - c0y, X[i] - c1x, Y[i] - c1y
                b = ax * ax + ay * ay > bx * bx + by * by
                new.append(b)
                nb += b
            if nb == 0 or nb == n or new == side:       # a side would be empty, or settled
                break
            side = new
            sx0 = sy0 = sx1 = sy1 = 0.0
            for t, i in enumerate(g):
                if side[t]:
                    sx1 += X[i]; sy1 += Y[i]
                else:
                    sx0 += X[i]; sy0 += Y[i]
            c0x, c0y, c1x, c1y = sx0 / (n - nb), sy0 / (n - nb), sx1 / nb, sy1 / nb
    if side is not None:
        a = [i for t, i in enumerate(g) if not side[t]]
        b = [i for t, i in enumerate(g) if side[t]]
        if lim.max_size is None or n <= lim.max_size:
            return a, b                                 # a width cut: always the natural one
        k = _ceil_div(n, lim.max_size)
        if (len(a) >= lim.min_size and len(b) >= lim.min_size
                and _ceil_div(len(a), lim.max_size) + _ceil_div(len(b), lim.max_size) == k):
            return a, b
    # a size cut across the long axis into shares of the k clusters it needs (all in one place: by id)
    k = _ceil_div(n, lim.max_size)                      # only reached for a size cut
    ax, ay = c1x - c0x, c1y - c0y
    proj = [(X[i] - c0x) * ax + (Y[i] - c0y) * ay for i in g]
    order = sorted(range(n), key=lambda t: (proj[t], t))
    m = (n * (k // 2)) // k
    in_a = [False] * n
    for t in order[:m]:
        in_a[t] = True
    return [i for t, i in enumerate(g) if in_a[t]], [i for t, i in enumerate(g) if not in_a[t]]


def split_to_limits(g: list[int], X, Y, lim: Limits) -> list[list[int]]:
    """Cut a group (in id order) until every piece obeys max_size and max_span_m."""
    out: list[list[int]] = []
    stack = [g]
    while stack:                                        # depth first, first half first
        a = stack.pop()
        if len(a) < 2 or lim.ok(a, X, Y):
            out.append(a)
            continue
        first, second = _bisect(a, X, Y, lim)
        stack.append(second)
        stack.append(first)
    return out


def _centre(a: Sequence[int], X, Y) -> tuple[float, float]:
    sx = sy = 0.0
    for i in a:
        sx += X[i]; sy += Y[i]
    return sx / len(a), sy / len(a)


def settle_small(pieces: list[list[int]], X, Y, lim: Limits) -> tuple[list[list[int]], list[int]]:
    """Pieces of one group under min_size join the nearest piece that stays within the limits;
    the rest are left over. Returns (clusters, left-over points)."""
    pieces = [p[:] for p in pieces]
    for s in range(len(pieces)):
        if not pieces[s] or len(pieces[s]) >= lim.min_size:
            continue
        cx, cy = _centre(pieces[s], X, Y)
        cands = []
        for j, t in enumerate(pieces):
            if j != s and t:
                tx, ty = _centre(t, X, Y)
                cands.append(((tx - cx) * (tx - cx) + (ty - cy) * (ty - cy), j))
        for _, j in sorted(cands):
            u = pieces[j] + pieces[s]
            if lim.ok(u, X, Y):
                pieces[j], pieces[s] = u, []
                break
    kept = [p for p in pieces if len(p) >= lim.min_size]
    left = [i for p in pieces if 0 < len(p) < lim.min_size for i in p]
    return kept, left


def attach(clusters: list[list[int]], left: list[int], X, Y, part: Sequence, attach_m: float,
           lim: Limits) -> list[int]:
    """Add each left-over point (in the given order) to the nearest cluster of its part with a member
    within attach_m that has room. Distances are to the clusters' own members, not to points attached
    before, so nothing chains outwards. Changes `clusters`; returns the points still left over."""
    cell: dict[tuple, list[tuple[int, int]]] = {}
    for ci, c in enumerate(clusters):
        for i in c:
            cell.setdefault((part[i], math.floor(X[i] / attach_m), math.floor(Y[i] / attach_m)), []).append((i, ci))
    a2 = attach_m * attach_m
    still = []
    for p in left:
        cx, cy = math.floor(X[p] / attach_m), math.floor(Y[p] / attach_m)
        best: dict[int, float] = {}
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for i, ci in cell.get((part[p], cx + dx, cy + dy), ()):
                    ex, ey = X[i] - X[p], Y[i] - Y[p]
                    d = ex * ex + ey * ey
                    if d <= a2 and d < best.get(ci, math.inf):
                        best[ci] = d
        for ci in sorted(best, key=lambda c: (best[c], c)):
            u = clusters[ci] + [p]
            if (lim.max_size is None or len(u) <= lim.max_size) and (lim.max_span is None or span(u, X, Y) <= lim.max_span):
                clusters[ci] = u
                break
        else:
            still.append(p)
    return still


def two_opt(order: list[int], X, Y) -> list[int]:
    """Shorten an open route whose first stop is fixed: reverse any stretch that makes it shorter."""
    n = len(order)
    pos = {p: k for k, p in enumerate(order)}
    D = [[_d(X, Y, a, b) for b in order] for a in order]           # by position in the greedy route
    route = [pos[p] for p in order]
    improved, passes = True, 0
    while improved and passes < TWO_OPT_PASSES:
        improved, passes = False, passes + 1
        for i in range(1, n - 1):
            for j in range(i + 1, n):
                a, b, c = route[i - 1], route[i], route[j]
                delta = D[a][c] - D[a][b]
                if j + 1 < n:
                    e = route[j + 1]
                    delta += D[b][e] - D[c][e]
                if delta < -EPS:
                    route[i:j + 1] = route[i:j + 1][::-1]
                    improved = True
    return [order[k] for k in route]


def visit_order(ids: list[int], X, Y, road: Sequence[float | None]) -> tuple[list[int], float]:
    """Suggested visit order of a cluster's members (ids in id order) and its length in metres."""
    n = len(ids)
    if n == 0:
        return [], 0.0
    if n > SWEEP_ABOVE:
        order = sorted(ids, key=lambda i: (X[i], Y[i]))
    else:
        cur, best = ids[0], math.inf
        for i in ids:
            r = road[i] if road[i] is not None else math.inf
            if r < best:
                best, cur = r, i
        left = [i for i in ids if i != cur]
        order = [cur]
        while left:
            nk, nd = 0, math.inf
            for k, j in enumerate(left):
                dx, dy = X[j] - X[cur], Y[j] - Y[cur]
                d = dx * dx + dy * dy
                if d < nd:
                    nd, nk = d, k
            cur = left.pop(nk)
            order.append(cur)
        if 3 <= n <= TWO_OPT_MAX:
            order = two_opt(order, X, Y)
    return order, sum(_d(X, Y, a, b) for a, b in zip(order, order[1:]))
