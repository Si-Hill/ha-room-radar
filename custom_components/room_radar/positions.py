"""Where on a floor plan somebody is. Plain maths, no Home Assistant."""

from __future__ import annotations

from collections.abc import Sequence
from typing import NamedTuple

type Point = tuple[float, float]

MIN_DISTANCE = 0.3  # metres; keeps one very near proxy from outweighing everything


class Anchor(NamedTuple):
    """A proxy and how far away it says somebody is. All in metres."""

    x: float
    y: float
    distance: float
    rise: float = 0.0  # how much higher or lower than the phone the proxy is
    trust: float = 1.0

    @property
    def reach(self) -> float:
        """The distance along the floor, without the height difference."""
        return max(0.0, self.distance**2 - self.rise**2) ** 0.5


def polygon_centre(points: Sequence[Point]) -> Point:
    """The centre of area of a polygon, or the mean of its corners if it has no area."""
    area = cx = cy = 0.0
    for (x1, y1), (x2, y2) in zip(points, [*points[1:], points[0]], strict=True):
        cross = x1 * y2 - x2 * y1
        area += cross
        cx += (x1 + x2) * cross
        cy += (y1 + y2) * cross
    if abs(area) < 1e-9:
        return (
            sum(p[0] for p in points) / len(points),
            sum(p[1] for p in points) / len(points),
        )
    return cx / (3 * area), cy / (3 * area)


def in_polygon(point: Point, points: Sequence[Point]) -> bool:
    """Whether a point is inside a polygon (even-odd rule)."""
    x, y = point
    inside = False
    for (x1, y1), (x2, y2) in zip(points, [*points[1:], points[0]], strict=True):
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def _nearest_on_edge(point: Point, points: Sequence[Point]) -> Point:
    best = points[0]
    best_d = float("inf")
    for (x1, y1), (x2, y2) in zip(points, [*points[1:], points[0]], strict=True):
        dx, dy = x2 - x1, y2 - y1
        length = dx * dx + dy * dy
        t = 0.0 if length == 0 else ((point[0] - x1) * dx + (point[1] - y1) * dy) / length
        t = max(0.0, min(1.0, t))
        near = (x1 + t * dx, y1 + t * dy)
        d = (near[0] - point[0]) ** 2 + (near[1] - point[1]) ** 2
        if d < best_d:
            best, best_d = near, d
    return best


def depth_inside(point: Point, points: Sequence[Point]) -> float:
    """How far a point is inside a room from its nearest wall. Negative if it is outside."""
    edge = _nearest_on_edge(point, points)
    away = ((edge[0] - point[0]) ** 2 + (edge[1] - point[1]) ** 2) ** 0.5
    return away if in_polygon(point, points) else -away


def keep_in_room(point: Point, points: Sequence[Point]) -> Point:
    """The point itself if it is in the room, else a point just inside the nearest wall."""
    if in_polygon(point, points):
        return point
    edge = _nearest_on_edge(point, points)
    centre = polygon_centre(points)
    inside = (edge[0] + (centre[0] - edge[0]) * 0.2, edge[1] + (centre[1] - edge[1]) * 0.2)
    # The centre of an L-shaped room can be outside it, so the step inwards can miss.
    return inside if in_polygon(inside, points) else edge


def weighted_centre(anchors: Sequence[Anchor]) -> Point:
    """The average of the proxies' positions, the near ones counting for most."""
    total = x = y = 0.0
    for anchor in anchors:
        weight = anchor.trust / max(anchor.reach, MIN_DISTANCE) ** 2
        total += weight
        x += anchor.x * weight
        y += anchor.y * weight
    return x / total, y / total


def _misfit(anchors: Sequence[Anchor], x: float, y: float) -> float:
    """How badly a spot fits the distances. 0 is a perfect fit."""
    return sum(
        a.trust / max(a.distance, MIN_DISTANCE) ** 2 * (((x - a.x) ** 2 + (y - a.y) ** 2 + a.rise**2) ** 0.5 - a.distance) ** 2
        for a in anchors
    )


def _downhill(anchors: Sequence[Anchor], x: float, y: float) -> Point:
    """The best fit that can be reached from a starting spot (Levenberg-Marquardt)."""
    misfit = _misfit(anchors, x, y)
    damping = 0.05
    for _ in range(40):
        a = b = c = gx = gy = total = 0.0
        for anchor in anchors:
            dx, dy = x - anchor.x, y - anchor.y
            away = max((dx * dx + dy * dy + anchor.rise**2) ** 0.5, 1e-6)
            weight = anchor.trust / max(anchor.distance, MIN_DISTANCE) ** 2
            jx, jy = dx / away, dy / away
            error = away - anchor.distance
            total += weight
            a += weight * jx * jx
            b += weight * jx * jy
            c += weight * jy * jy
            gx += weight * jx * error
            gy += weight * jy * error
        a += damping * total
        c += damping * total
        det = a * c - b * b
        step_x = (c * gx - b * gy) / det
        step_y = (a * gy - b * gx) / det
        better = _misfit(anchors, x - step_x, y - step_y)
        if better < misfit:
            x, y, misfit = x - step_x, y - step_y, better
            damping /= 3
            if step_x * step_x + step_y * step_y < 1e-6:
                break
        else:
            damping *= 5
            if damping > 1e4:
                break
        damping = max(damping, 1e-3)
    return x, y


def fit_error(anchors: Sequence[Anchor], point: Point) -> float:
    """How badly a spot fits, with every proxy trusted alike, so that two floors can be compared."""
    alike = [a._replace(trust=1.0) for a in anchors]
    return _misfit(alike, *point) / sum(1 / max(a.distance, MIN_DISTANCE) ** 2 for a in alike)


def locate(anchors: Sequence[Anchor]) -> Point:
    """Where on the floor somebody is, from the distance to each proxy.

    With three or more proxies this finds the point that fits the distances best. Bluetooth distances are rough,
    and worse the further they are, so each counts by 1/distance². They often contradict each other, which leaves
    more than one point that looks right from close by. So the search starts at the weighted centre and at every
    proxy, only ever takes a step that fits better, and keeps the best point of all.
    """
    start = weighted_centre(anchors)
    if len(anchors) < 3:
        return start
    x, y = min(
        (_downhill(anchors, *p) for p in [start, *((a.x, a.y) for a in anchors)]),
        key=lambda p: _misfit(anchors, *p),
    )
    # Distances that contradict each other can push the answer well outside the proxies. Stay near them.
    xs = [anchor.x for anchor in anchors]
    ys = [anchor.y for anchor in anchors]
    margin = max(min(anchor.reach for anchor in anchors), 1.0)
    return (
        max(min(xs) - margin, min(max(xs) + margin, x)),
        max(min(ys) - margin, min(max(ys) + margin, y)),
    )


def height_above(anchors: Sequence[Anchor], lowest: float, highest: float) -> float | None:
    """How far above the assumed height the phone fits the distances best, between lowest and highest.

    None with fewer than four proxies, which fit any height, and when the best fit is at or beyond either end.
    """
    if len(anchors) < 4:
        return None
    spot = locate(anchors)
    best_misfit, best = float("inf"), 0.0
    # A metre past each end, so that an answer outside shows up as one and is not squeezed to the edge.
    for step in range(round((highest - lowest + 2) * 5) + 1):
        up = lowest - 1 + step / 5
        moved = [a._replace(rise=a.rise - up) for a in anchors]
        spot = _downhill(moved, *spot)
        if (misfit := _misfit(moved, *spot)) < best_misfit:
            best_misfit, best = misfit, up
    return best if lowest < best < highest else None
