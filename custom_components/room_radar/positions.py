"""Where on a floor plan somebody is. Plain maths, no Home Assistant."""

from __future__ import annotations

from collections.abc import Sequence

type Point = tuple[float, float]

MIN_DISTANCE = 0.3  # metres; keeps one very near proxy from outweighing everything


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


def keep_in_room(point: Point, points: Sequence[Point]) -> Point:
    """The point itself if it is in the room, else a point just inside the nearest wall."""
    if in_polygon(point, points):
        return point
    edge = _nearest_on_edge(point, points)
    centre = polygon_centre(points)
    inside = (edge[0] + (centre[0] - edge[0]) * 0.2, edge[1] + (centre[1] - edge[1]) * 0.2)
    # The centre of an L-shaped room can be outside it, so the step inwards can miss.
    return inside if in_polygon(inside, points) else edge


def weighted_centre(anchors: Sequence[tuple[float, float, float]]) -> Point:
    """The average of the proxies' positions, the near ones counting for most."""
    total = x = y = 0.0
    for ax, ay, distance in anchors:
        weight = 1 / max(distance, MIN_DISTANCE) ** 2
        total += weight
        x += ax * weight
        y += ay * weight
    return x / total, y / total


def locate(anchors: Sequence[tuple[float, float, float]]) -> Point:
    """Where somebody is, from (x, y, distance) of each proxy, all in metres.

    With three or more proxies this finds the point that fits the distances best, by Gauss-Newton steps from the
    weighted centre. Bluetooth distances are rough, and worse the further they are, so each counts by 1/distance².
    The steps are damped, which also copes with proxies that stand in a line.
    """
    x, y = start = weighted_centre(anchors)
    if len(anchors) < 3:
        return start
    for _ in range(25):
        a = b = c = gx = gy = 0.0
        for ax, ay, distance in anchors:
            dx, dy = x - ax, y - ay
            away = max((dx * dx + dy * dy) ** 0.5, 1e-6)
            weight = 1 / max(distance, MIN_DISTANCE) ** 2
            jx, jy = dx / away, dy / away
            error = away - distance
            a += weight * jx * jx
            b += weight * jx * jy
            c += weight * jy * jy
            gx += weight * jx * error
            gy += weight * jy * error
        damping = 0.05 * (a + c) + 1e-9
        a += damping
        c += damping
        det = a * c - b * b
        step_x = (c * gx - b * gy) / det
        step_y = (a * gy - b * gx) / det
        x -= step_x
        y -= step_y
        if step_x * step_x + step_y * step_y < 1e-6:
            break
    # Distances that contradict each other can push the answer well outside the proxies. Stay near them.
    xs = [p[0] for p in anchors]
    ys = [p[1] for p in anchors]
    margin = max(min(p[2] for p in anchors), 1.0)
    return (
        max(min(xs) - margin, min(max(xs) + margin, x)),
        max(min(ys) - margin, min(max(ys) + margin, y)),
    )
