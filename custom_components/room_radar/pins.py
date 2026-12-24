"""Matching a phone to pins: places where its signal pattern was recorded before. Plain maths, no Home Assistant.

A pattern is the signal at each proxy in dB, less the phone's own strength, so that one phone's pins mean something
for another.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

SILENT = -32.0  # what a proxy that hears nothing counts as
MOST_SHIFT_SAME = 3.0  # dB that a whole pattern may be up or down: the same phone, held another way
MOST_SHIFT_OTHER = 8.0  # another phone
CLOSE_ENOUGH = 7.0  # dB; a pattern further from every pin than this is somewhere without one
CLEAR_LEAD = 1.5  # dB by which the best room has to beat the next


def gap(now: Mapping[str, float], pin: Mapping[str, Any], person: str) -> float | None:
    """How different two patterns are, in dB. None with less than two proxies in common to compare."""
    signal = pin["signal"]
    heard = set(now) & set(pin["proxies"])  # a proxy added since the pin says nothing about it
    both = heard & set(signal)
    if len(both) < 2:
        return None
    most = MOST_SHIFT_SAME if person == pin["person"] else MOST_SHIFT_OTHER
    shift = max(-most, min(most, sum(now[p] - signal[p] for p in both) / len(both)))
    keys = heard | set(signal)
    total = sum((now[p] - signal[p] - shift if p in both else now.get(p, SILENT) - signal.get(p, SILENT)) ** 2 for p in keys)
    return (total / len(keys)) ** 0.5


def match[Room](
    now: Mapping[str, float], pins: Sequence[tuple[Room, Mapping[str, Any]]], person: str, before: Room | None
) -> tuple[Room, Mapping[str, Any]] | None:
    """The room and pin the pattern belongs to, or None if no pin is clearly it. pins come with their rooms."""
    best: dict[Room, tuple[float, Mapping[str, Any]]] = {}
    for room, pin in pins:
        if (away := gap(now, pin, person)) is not None and (room not in best or away < best[room][0]):
            best[room] = (away, pin)
    if not best:
        return None
    ranked = sorted(best, key=lambda r: best[r][0])
    first = best[ranked[0]][0]
    if first > CLOSE_ENOUGH:
        return None
    # Somebody stays where they were until another room clearly fits better.
    if before in best and best[before][0] - first < CLEAR_LEAD and best[before][0] <= CLOSE_ENOUGH:
        return before, best[before][1]
    if len(ranked) > 1 and best[ranked[1]][0] - first < CLEAR_LEAD:
        return None
    return ranked[0], best[ranked[0]][1]


TOLD_APART = 3.0  # dB by which a pin's own room has to beat every other for full confidence


def confidence(pin: Mapping[str, Any], room: Any, others: Sequence[tuple[Any, Mapping[str, Any]]]) -> tuple[float, bool]:
    """How well a pin's spot is told apart from other rooms, from 0 to 1, going by all the other pins.

    Also whether that could be checked. With no second pin in the room there is nothing to test it against, so
    it never scores above a half: how unlike the other rooms it looks is all that is known.
    """
    own, rest = None, None
    for where, other in others:
        if (away := gap(pin["signal"], other, pin["person"])) is None:
            continue
        if where == room:
            own = away if own is None else min(own, away)
        else:
            rest = away if rest is None else min(rest, away)
    rest = CLOSE_ENOUGH if rest is None else rest
    if own is None:
        return 0.5 * min(1.0, rest / CLOSE_ENOUGH), False
    score = max(0.0, min(1.0, 0.5 + (rest - own) / (2 * TOLD_APART)))
    return (min(score, 0.5) if own > CLOSE_ENOUGH else score), True
