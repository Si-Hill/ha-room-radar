"""Positions and calibration values."""

from math import dist, log10

import pytest

from custom_components.room_radar.calibration import fit_attenuation, propose, propose_phone, smoothing_lean
from custom_components.room_radar.pins import match, confidence
from custom_components.room_radar.positions import Anchor, depth_inside, height_above, in_polygon, keep_in_room, locate, polygon_centre

SQUARE = [(0, 0), (4, 0), (4, 4), (0, 4)]
L_SHAPE = [(0, 0), (6, 0), (6, 1), (1, 1), (1, 6), (0, 6)]


@pytest.mark.parametrize("person", [(1, 1), (3, 2), (5, 4), (0.5, 4.5)])
def test_locate_finds_the_point_that_fits(person) -> None:
    proxies = [(0, 0), (6, 0), (0, 5), (6, 5)]
    x, y = locate([Anchor(px, py, dist(person, (px, py))) for px, py in proxies])
    assert dist((x, y), person) < 0.15


def test_locate_copes_with_a_line_of_proxies_and_with_nonsense() -> None:
    x, y = locate([Anchor(0, 0, 2), Anchor(2, 0, 1), Anchor(4, 0, 3)])
    assert -2 <= x <= 6 and abs(y) <= 2
    x, y = locate([Anchor(0, 0, 30), Anchor(1, 0, 40), Anchor(0, 1, 50)])
    assert abs(x) <= 31 and abs(y) <= 31


def test_locate_finds_the_best_fit_when_the_distances_contradict_each_other() -> None:
    proxies = [(9, 9, 1), (7, 1, 7), (0, 0, 1), (5, 9, 1), (4, 8, 7), (2, 1, 8)]
    # A search that only goes downhill from the middle ends up at (10, 0.5), about 7 m from the best fit.
    assert dist(locate([Anchor(*p) for p in proxies]), (4.6, 5.7)) < 0.2


def test_two_proxies_give_a_point_between_them_nearer_the_near_one() -> None:
    x, y = locate([Anchor(0, 0, 1), Anchor(4, 0, 3)])
    assert 0 < x < 2 and y == 0


def test_locate_allows_for_height() -> None:
    person = (2.0, 1.5)
    proxies = [(2, 1.5, 2.8), (6, 0, -0.5), (0, 5, 1.2), (6, 5, 2.8)]
    x, y = locate([Anchor(px, py, dist((*person, 0), (px, py, up)), up) for px, py, up in proxies])
    assert dist((x, y), person) < 0.15
    # Every proxy right overhead says nothing about the direction, and must not throw the answer far away.
    x, y = locate([Anchor(1, 1, 2, 3), Anchor(1, 1, 2.5, 3), Anchor(1, 1, 1, 3)])
    assert dist((x, y), (1, 1)) < 1.5
    assert Anchor(0, 0, 5, 3).reach == 4 and Anchor(0, 0, 1, 3).reach == 0


def test_height_is_found_from_the_distances() -> None:
    proxies = [(0, 0, 0.3), (6, 0, 1.0), (0, 5, 3.1), (6, 5, 0.3), (3, 2, 3.1)]

    def anchors(person, height: float) -> list[Anchor]:
        return [Anchor(x, y, dist((*person, height), (x, y, z)), z - 1.0) for x, y, z in proxies]

    assert height_above(anchors((2, 2), 1.6), -1, 1.5) == pytest.approx(0.6, abs=0.15)
    assert height_above(anchors((2, 2), 4.0), -1, 1.5) is None  # above the ceiling
    assert height_above(anchors((2, 2), 1.6)[:3], -1, 1.5) is None  # three distances fit any height


def test_rooms() -> None:
    assert depth_inside((1, 2), SQUARE) == 1 and depth_inside((5, 2), SQUARE) == -1
    assert polygon_centre(SQUARE) == pytest.approx((2, 2))
    assert in_polygon((1, 1), SQUARE) and not in_polygon((5, 1), SQUARE)
    assert keep_in_room((1, 1), SQUARE) == (1, 1)
    assert in_polygon(keep_in_room((9, 2), SQUARE), SQUARE)
    x, y = keep_in_room((5, 5), L_SHAPE)
    assert in_polygon((x, y), L_SHAPE) or min(abs(x - 1), abs(y - 1)) < 1e-6


def _propose(one_metre, walk=(), **kwargs):
    return propose(
        one_metre,
        walk,
        **{"ref_power": -55, "attenuation": 3.0, "offsets": {}, "all_measured": True, **kwargs},
    )


def _metres(rssi, offset, ref, attenuation):
    return 10 ** ((ref - (rssi + offset)) / (10 * attenuation))


def test_every_proxy_reads_one_metre_afterwards() -> None:
    measured = {"a": -68.0, "b": -75.0, "c": -61.0}
    result = _propose(measured)
    assert result.ref_power == -68
    for proxy, rssi in measured.items():
        assert _metres(rssi, result.offsets[proxy], result.ref_power, result.attenuation) == pytest.approx(1)


def test_measuring_some_proxies_leaves_the_others_alone() -> None:
    result = _propose({"a": -72.0}, ref_power=-70, offsets={"a": 0, "b": -4}, all_measured=False)
    assert result.ref_power == -70
    assert result.offsets == {"a": 2, "b": -4}


def test_a_phone_with_its_own_ref_power_is_measured_against_that() -> None:
    result = _propose({"a": -72.0}, ref_power=-70, phone_ref_power=-60)
    assert result.ref_power == -70
    assert result.offsets == {"a": 12}


def test_attenuation_from_a_known_distance() -> None:
    rssi = -70 - 10 * 3.4 * log10(5)
    result = _propose({"a": -70.0}, [{"proxy": "a", "distance": 5, "rssi": rssi}])
    assert result.attenuation == 3.4
    assert not result.warnings


def test_an_impossible_attenuation_is_not_used() -> None:
    result = _propose({"a": -70.0}, [{"proxy": "a", "distance": 5, "rssi": -65}])
    assert result.attenuation == 3.0
    assert result.warnings == ["attenuation_unlikely"]
    # One metre says nothing about attenuation, and must not divide by zero.
    assert _propose({"a": -70.0}, [{"proxy": "a", "distance": 1, "rssi": -80}]).attenuation == 3.0


def test_a_weak_proxy_is_pointed_out() -> None:
    assert "large_offset:c" in _propose({"a": -70.0, "b": -70.0, "c": -83.0}).warnings
    assert not _propose({"a": -70.0, "b": -70.0, "c": -78.0}).warnings


def test_a_quiet_phone_reads_one_metre_afterwards() -> None:
    offsets = {"a": 4, "b": -2}
    own, warnings = propose_phone({"a": -80.0, "b": -74.0}, offsets=offsets, ref_power=-70)
    assert own == -76 and not warnings
    assert _metres(-80, 4, own, 2.8) == pytest.approx(1)


def test_a_phone_like_the_rest_keeps_the_shared_value() -> None:
    assert propose_phone({"a": -70.3}, offsets={}, ref_power=-70) == (0, [])


def test_doubtful_phone_measurements_are_pointed_out() -> None:
    assert propose_phone({"a": -70.0, "b": -80.0}, offsets={}, ref_power=-70)[1] == ["disagree"]
    assert propose_phone({"a": -85.0}, offsets={}, ref_power=-70)[1] == ["large"]


def test_pins_match_the_pattern_and_only_when_it_is_clear() -> None:
    def pin(person: str, **signal: float) -> dict:
        return {"person": person, "signal": signal, "proxies": dict.fromkeys("abc")}

    pins = [("lounge", pin("me", a=-5, b=-12, c=-20)), ("dining", pin("me", a=-14, b=-4, c=-18))]
    assert match({"a": -6, "b": -11, "c": -21}, pins, "me", None)[0] == "lounge"
    # A weaker phone, 6 dB down everywhere, makes the same pattern.
    assert match({"a": -20, "b": -10, "c": -24}, pins, "other", None)[0] == "dining"
    halfway = {"a": -9.5, "b": -8, "c": -19}
    assert match(halfway, pins, "me", None) is None
    assert match(halfway, pins, "me", "dining")[0] == "dining"  # stays until another room is clearly better
    assert match({"a": -30, "b": -30, "c": -2}, pins, "me", None) is None  # nowhere that has a pin
    assert match({"a": -5}, pins, "me", None) is None  # one proxy makes no pattern


def test_confidence_checks_a_pin_against_the_others() -> None:
    def pin(person: str = "me", **signal: float) -> dict:
        return {"person": person, "signal": signal, "proxies": {"a": 0, "b": 0, "c": 0}}

    here = pin(a=0, b=-10, c=-20)
    twin, far = pin(a=0, b=-10, c=-20), pin(a=-20, b=-10, c=0)
    assert confidence(here, "hall", [("hall", twin), ("study", far)]) == (1.0, True)
    assert confidence(here, "hall", [("hall", far), ("study", twin)]) == (0.0, True)
    # Alone in its room it can't be checked, however unlike the others it is.
    assert confidence(here, "hall", [("study", far)]) == (0.5, False)
    assert confidence(here, "hall", [("study", twin)]) == (0.0, False)


def test_attenuation_is_worked_out_from_pins() -> None:
    # Signals that fade with an attenuation of 3, at 1 to 9 metres.
    readings = [(float(real), -30 * log10(real)) for real in range(1, 10)] * 6

    found = fit_attenuation(readings, 2.3, pins=10)
    assert (found["verdict"], found["suggested"]) == ("ok", 3.0)
    assert found["error_then"] < 0.01 < found["error_now"]
    assert fit_attenuation(readings, 3.0, pins=10)["verdict"] == "same"
    assert fit_attenuation(readings, 2.3, pins=7)["verdict"] == "few"
    assert fit_attenuation([(5.0, -60.0)] * 50, 2.3, pins=10)["verdict"] == "unlikely"  # 8.6
    assert fit_attenuation([(1.0, -5.0)] * 50, 2.3, pins=10)["verdict"] == "few"
    assert fit_attenuation(readings, 2.7, pins=10)["verdict"] == "same"  # too close to bother with


def test_how_far_bermudas_distances_lean() -> None:
    # A middle signal of -20 is 4.64 m at 3.0. Bermuda showing 4 m means it used one about 2 dB stronger.
    assert smoothing_lean([(4.0, -20.0)] * 8, 3.0) == pytest.approx(1.94, abs=0.01)
    assert smoothing_lean([(4.0, -20.0)] * 4, 3.0) == 1.5  # too few to measure
    assert smoothing_lean([(9.0, -20.0)] * 8, 3.0) == 0
    assert smoothing_lean([(1.0, -20.0)] * 8, 3.0) == 4

