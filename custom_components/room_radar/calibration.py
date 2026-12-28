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
FIT_PINS = 8  # fewer pins than this say too little about a whole house
FIT_READINGS = 40  # a reading is one proxy's signal at one pin
FIT_LOWEST = 2.0  # attenuation outside these means something else is wrong
FIT_HIGHEST = 4.5
FIT_NEAREST = 0.5  # metres; nearer than this, a few centimetres change the signal too much to say anything
FIT_GAIN = 0.1  # how much smaller the typical distance error has to get before a new value is worth saving
FIT_STEP = 0.3  # a change this small makes too little difference to be worth saving
LEAN_PAIRS = 5  # phone and proxy pairs needed to measure how Bermuda's distances lean
LEAN_SAMPLES = 5  # recent signals needed for one of those pairs
LEAN_USUAL = 1.5  # dB, assumed when it can't be measured
LEAN_MOST = 4.0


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


def smoothing_lean(heard: Sequence[tuple[float, float]], attenuation: float) -> float:
    """How much stronger, in dB, the signal behind Bermuda's distances is than the middle signal a proxy hears.

    Bermuda smooths a distance towards its closer readings, while a pin keeps the middle one. Each entry of heard is
    Bermuda's distance and, for the same phone and proxy, how far the middle of its recent signals (corrected by the
    proxy's offset) is below the signal at one metre. With too few to go on, the usual lean is assumed.
    """
    leans = [-10 * attenuation * log10(distance) - signal for distance, signal in heard if distance > 0]
    if len(leans) < LEAN_PAIRS:
        return LEAN_USUAL
    return min(max(median(leans), 0.0), LEAN_MOST)


def _distance_error(readings: Sequence[tuple[float, float]], attenuation: float) -> float:
    """The typical difference in metres between the distance Bermuda would give and the real one."""
    return median(abs(10 ** (-signal / (10 * attenuation)) - real) for real, signal in readings)


def fit_attenuation(readings: Sequence[tuple[float, float]], attenuation: float, pins: int) -> dict[str, Any]:
    """The attenuation that best explains signals recorded at known spots.

    Each reading is the real distance from a proxy to a pin, and the signal there corrected by the proxy's offset,
    less the signal at one metre. The signal at one metre is left alone: proxies and phones were measured against it,
    and pins are stored relative to it. So only the fade is fitted. Walls count, as they do in real use.

    The verdict is "ok" if the value is worth saving, otherwise "few", "unlikely" or "same".
    """
    readings = [(max(real, FIT_NEAREST), signal) for real, signal in readings]
    result: dict[str, Any] = {"verdict": "few", "suggested": None, "pins": pins, "readings": len(readings)}
    if pins < FIT_PINS or len(readings) < FIT_READINGS:
        return result
    points = [(10 * log10(real), signal) for real, signal in readings]
    found = attenuation
    for _ in range(30):
        # A reading more than 6 dB from the line counts for less, so that one odd echo can't steer the answer.
        weights = [min(1.0, 6 / max(abs(signal + found * x), 1e-9)) for x, signal in points]
        bottom = sum(w * x * x for w, (x, _signal) in zip(weights, points, strict=True))
        if not bottom:
            return result  # every pin is one metre from its proxies, which says nothing about fading
        found = -sum(w * x * signal for w, (x, signal) in zip(weights, points, strict=True)) / bottom
    if not FIT_LOWEST <= found <= FIT_HIGHEST:
        return {**result, "verdict": "unlikely"}
    found = round(found, 1)
    before, after = _distance_error(readings, attenuation), _distance_error(readings, found)
    better = abs(found - attenuation) > FIT_STEP + 1e-6 and after <= before * (1 - FIT_GAIN)
    return {
        **result,
        "verdict": "ok" if better else "same",
        "suggested": found,
        "error_now": round(before, 2),
        "error_then": round(after, 2),
    }
