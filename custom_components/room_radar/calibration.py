"""Work out Bermuda's calibration values from the wizard's measurements. No Home Assistant in here.

Bermuda turns a signal into metres with

    distance = 10 ** ((ref_power - (rssi + offset)) / (10 * attenuation))

so at one metre the signal plus the proxy's offset should equal ref_power, whatever the attenuation is.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from math import log10
from statistics import median
from typing import Any

ATTENUATION_MIN = 1.5
ATTENUATION_MAX = 6.0
MIN_WALK_DISTANCE = 2.0  # metres; nearer than this says little about how the signal fades
DISAGREE = 8  # dB between proxies, measured with the same phone at the same distance
LARGE_OFFSET = 10  # dB; more than this is usually a bad measurement, not a deaf proxy


@dataclass
class Proposal:
    """Values to save, and what to tell the user about them."""

    ref_power: float
    attenuation: float
    offsets: dict[str, int]
    warnings: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "ref_power": self.ref_power,
            "attenuation": self.attenuation,
            "offsets": self.offsets,
            "warnings": self.warnings,
        }


def propose(
    one_metre: Mapping[str, float],
    walk: Sequence[Mapping[str, Any]],
    *,
    ref_power: float,
    attenuation: float,
    offsets: Mapping[str, float],
    all_measured: bool,
    phone_ref_power: float = 0,
) -> Proposal:
    """New values from signals measured one metre from each proxy, and optionally further away.

    The shared ref_power only moves when every proxy was measured: moving it would shift the distances of the others.
    A phone with its own ref_power in Bermuda ignores the shared one, so the offsets are worked out against its own.
    """
    warnings: list[str] = []
    new_ref = ref_power
    if one_metre and all_measured and not phone_ref_power:
        new_ref = float(round(median(one_metre.values())))
    target = phone_ref_power or new_ref

    new_offsets = {proxy: round(value) for proxy, value in offsets.items()}
    for proxy, rssi in one_metre.items():
        new_offsets[proxy] = max(-127, min(127, round(target - rssi)))
        if abs(new_offsets[proxy]) > LARGE_OFFSET:
            warnings.append(f"large_offset:{proxy}")

    top = bottom = 0.0
    for reading in walk:
        if reading["distance"] < MIN_WALK_DISTANCE:
            continue
        x = 10 * log10(reading["distance"])
        lost = target - (reading["rssi"] + new_offsets.get(reading["proxy"], 0))
        top += x * lost
        bottom += x * x
    new_attenuation = attenuation
    if bottom:
        found = top / bottom
        if ATTENUATION_MIN <= found <= ATTENUATION_MAX:
            new_attenuation = round(found, 1)
        else:
            # Usually the wrong distance was typed, or the phone was behind something. Keep what there was.
            warnings.append("attenuation_unlikely")
    return Proposal(new_ref, new_attenuation, new_offsets, warnings)


def propose_phone(
    one_metre: Mapping[str, float], *, offsets: Mapping[str, float], ref_power: float
) -> tuple[float, list[str]]:
    """A phone's own ref_power, from its signal one metre from one or more calibrated proxies.

    Returns 0, which is Bermuda's "same as the rest", if it is no different.
    """
    corrected = [rssi + offsets.get(proxy, 0) for proxy, rssi in one_metre.items()]
    own = float(max(-127, min(-1, round(median(corrected)))))
    warnings = []
    if max(corrected) - min(corrected) > DISAGREE:
        warnings.append("disagree")
    if abs(own - ref_power) > LARGE_OFFSET:
        warnings.append("large")
    return (0.0 if own == ref_power else own), warnings
