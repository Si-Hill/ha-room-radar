"""Setup, what the panel is told, proxy warnings, and saving calibration."""

from time import monotonic
from types import SimpleNamespace
from unittest.mock import patch
from math import dist, log10

import pytest
import voluptuous as vol
from homeassistant import config_entries
from homeassistant.components.http import KEY_HASS, KEY_HASS_USER
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.exceptions import Unauthorized
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import issue_registry as ir
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.room_radar import websocket_api as ws
from custom_components.room_radar.const import DOMAIN
from custom_components.room_radar.http_api import PlanImageView, image_type
from custom_components.room_radar.manager import _uptime

from .conftest import ATTIC, DEN, HALL, PHONE, STUDY, advert, phone, scanner


class Connection:
    """Collects what a WebSocket command answers."""

    def __init__(self, admin: bool = True) -> None:
        self.user = SimpleNamespace(is_admin=admin)
        self.result = None
        self.error: str | None = None

    def send_result(self, _id, result=None) -> None:
        self.result = result

    def send_error(self, _id, code, _message, **_kwargs) -> None:
        self.error = code


async def call(hass: HomeAssistant, command, *, admin: bool = True, **fields) -> Connection:
    """Check a message against the command's schema and run it."""
    connection = Connection(admin)
    msg = {"id": 1, "type": command._ws_command, **fields}
    if command._ws_schema:  # False for a command that takes nothing
        msg = command._ws_schema(msg)
    command(hass, connection, msg)
    await hass.async_block_till_done()
    return connection


def _plan(radar, floor_id: str, **fields) -> dict:
    """A 1000 by 1000 picture at 1 cm per pixel, as if it had been uploaded."""
    plan = {
        "image": "x.png", "content_type": "image/png", "width": 1000, "height": 1000,
        "metres_per_px": 0.01, "rooms": [], "proxies": {}, **fields,
    }
    radar.data["plans"][floor_id] = plan
    return plan


def _downstairs(radar, home, **fields) -> dict:
    spots = {HALL: (0, 0), STUDY: (600, 0), DEN: (0, 500)}
    return _plan(
        radar, "down",
        proxies={radar.key(a): {"x": x, "y": y} for a, (x, y) in spots.items()},
        rooms=[
            {"id": "r1", "name": "Hall", "area_id": home["Hall"], "points": [[0, 0], [300, 0], [300, 500], [0, 500]]},
            {"id": "r2", "name": "Study", "area_id": home["Study"], "points": [[300, 0], [600, 0], [600, 500], [300, 500]]},
        ],
        **fields,
    )


# Setting up


async def test_flow_needs_bermuda(hass: HomeAssistant) -> None:
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "bermuda_missing"


async def test_flow_creates_entry(hass: HomeAssistant, bermuda) -> None:
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    assert result["type"] is FlowResultType.FORM
    with patch("custom_components.room_radar.async_setup_entry", return_value=True):
        result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY


async def test_reload_and_remove(hass: HomeAssistant, radar, tmp_path) -> None:
    (tmp_path / DOMAIN).mkdir()
    (tmp_path / DOMAIN / "x.png").write_bytes(b"x")
    salt = radar.data["salt"]
    entry = hass.config_entries.async_entries(DOMAIN)[0]
    assert await hass.config_entries.async_reload(entry.entry_id)
    assert hass.data[DOMAIN]["radar"].data["salt"] == salt
    await hass.config_entries.async_remove(entry.entry_id)
    assert not (tmp_path / DOMAIN).exists()
    assert (await call(hass, ws.ws_live)).error == "not_running"


# Who is where


async def test_person_is_placed_from_distances(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    # At (2, 1) metres. The attic proxy reads near, through the ceiling, and must not count.
    bermuda.dump[PHONE] = phone(
        home["Hall"], [advert(HALL, 2.236), advert(STUDY, 4.123), advert(DEN, 4.472), advert(ATTIC, 0.5)]
    )
    live = (await call(hass, ws.ws_live)).result
    [person] = live["people"]
    assert person["name"] == "Test Phone"
    assert person["area_id"] == home["Hall"]
    position = person["position"]
    assert position["floor_id"] == "down" and position["exact"]
    assert (position["x"], position["y"]) == (pytest.approx(200, abs=15), pytest.approx(100, abs=15))
    assert PHONE not in str(live) and HALL not in str(live)  # addresses stay in the backend


async def test_lined_up_floors_help_each_other(hass: HomeAssistant, radar, bermuda, home) -> None:
    """The attic's picture starts 2 m right of and 1 m above the one downstairs, at another scale."""
    down = _downstairs(radar, home)
    attic = {radar.key(ATTIC): {"x": 50, "y": 150, "z": 0.7}}
    _plan(radar, "up", metres_per_px=0.02, proxies=attic)
    # The phone is at (2, 1) and 1 m up. The attic proxy is at (3, 2) and 2.5 + 0.3 + 0.7 m up.
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 2.236), advert(STUDY, 4.123), advert(ATTIC, 2.872)])
    [before] = (await call(hass, ws.ws_live)).result["people"]
    assert not before["position"]["exact"] and len(before["ranges"]) == 2
    saved = await call(hass, ws.ws_save_alignment, stack=["down", "up"], align={"down": [0, 0], "up": [2, -1]})
    assert saved.error is None
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert person["position"]["exact"]
    assert (person["position"]["x"], person["position"]["y"]) == (pytest.approx(200, abs=15), pytest.approx(100, abs=25))
    [above] = [r for r in person["ranges"] if not r["same_floor"]]
    assert (above["x"], above["y"]) == (300, 200)
    assert above["radius"] == pytest.approx(141, abs=2)  # along the floor, not through the ceiling
    # A higher ceiling downstairs moves the attic proxy further up.
    down["room_height"] = 2.8
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert [r for r in person["ranges"] if not r["same_floor"]][0]["radius"] < 90
    # A new scale means lining up again.
    await call(hass, ws.ws_save_plan, floor_id="up", plan={"metres_per_px": 0.03, "rooms": [], "proxies": attic})
    assert list(radar.data["layout"]["align"]) == ["down"]
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert len(person["ranges"]) == 2


async def test_position_stays_in_the_room_bermuda_chose(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    bermuda.dump[PHONE] = phone(home["Study"], [advert(HALL, 2.236), advert(STUDY, 4.123), advert(DEN, 4.472)])
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert 300 <= person["position"]["x"] <= 600


async def test_spot_is_steady_until_the_room_changes(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    left = [advert(HALL, 1), advert(STUDY, 5.1), advert(DEN, 5.1)]  # near (1, 0)
    right = [advert(HALL, 2.8), advert(STUDY, 3.2), advert(DEN, 5.7)]  # near (2.8, 0)
    now = monotonic()

    async def x_at(seconds: float, area: str, adverts: list[dict]) -> float:
        bermuda.dump[PHONE] = phone(home[area], adverts)
        with patch("custom_components.room_radar.manager.monotonic", return_value=now + seconds):
            [person] = (await call(hass, ws.ws_live)).result["people"]
        return person["position"]["x"]

    start = await x_at(0, "Hall", left)
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert person["position"]["height"] == 1.0  # three proxies say nothing about height
    assert start < 140
    assert await x_at(2, "Hall", right) < start + 60  # one odd reading hardly moves the spot
    assert await x_at(26, "Hall", right) > 240  # but it gets there
    assert await x_at(28, "Study", right) >= 300  # another room: at once
    assert await x_at(30, "Hall", left) == pytest.approx(start, abs=1)
    assert await x_at(90, "Hall", right) > 260  # nothing heard for a minute: the old spot says nothing


async def test_a_room_without_a_proxy_can_be_worked_out(hass: HomeAssistant, radar, bermuda, home) -> None:
    plan = _downstairs(radar, home)  # 100 pixels to a metre
    plan["proxies"][radar.key(ATTIC)] = {"x": 500, "y": 400}
    # A room drawn in the middle, with no proxy and no area.
    plan["rooms"].append({"id": "r9", "name": "Box room", "area_id": None, "points": [[150, 100], [350, 100], [350, 300], [150, 300]]})
    spots = {HALL: (0, 0), STUDY: (6, 0), DEN: (0, 5), ATTIC: (5, 4)}
    heard = [advert(a, ((x - 2.5) ** 2 + (y - 2) ** 2) ** 0.5) for a, (x, y) in spots.items()]

    async def live(adverts: list[dict]) -> dict:
        radar.async_forget_snapshot()
        await radar.async_save()  # forget the averages
        bermuda.dump[PHONE] = phone(home["Hall"], adverts)
        [person] = (await call(hass, ws.ws_live)).result["people"]
        return person

    person = await live(heard)
    assert person["guess"] == {"area_id": None, "name": "Box room"} and person["area_id"] == home["Hall"]
    assert person["position"]["x"] == pytest.approx(250, abs=30)
    assert (await live(heard[:3]))["guess"] is None  # too few proxies to say
    assert (await live([advert(HALL, 0.8), *heard[1:]]))["guess"] is None  # by a proxy: Bermuda's room stands


async def test_a_room_without_a_proxy_under_another_floors_proxy(hass: HomeAssistant, radar, bermuda, home) -> None:
    radar.data["layout"]["align"] = {"down": [0, 0], "up": [0, 0]}
    down = _downstairs(radar, home)
    down["rooms"].append({"id": "r9", "name": "Box room", "area_id": None, "points": [[150, 100], [350, 100], [350, 300], [150, 300]]})
    _plan(radar, "up", proxies={radar.key(ATTIC): {"x": 250, "y": 200}})
    spots = {HALL: (0, 0, 1), STUDY: (6, 0, 1), DEN: (0, 5, 1), ATTIC: (2.5, 2, 3.8)}
    heard = sorted(
        (advert(a, ((x - 2.5) ** 2 + (y - 2) ** 2 + (z - 1) ** 2) ** 0.5) for a, (x, y, z) in spots.items()),
        key=lambda a: a["rssi_distance"],
    )
    # The nearest proxy is upstairs, so Bermuda says upstairs.
    bermuda.dump[PHONE] = phone(home["Den"], heard)
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert person["guess"] == {"area_id": None, "name": "Box room"}
    assert person["position"]["floor_id"] == "down"


async def test_a_pin_is_remembered_until_a_proxy_moves(hass: HomeAssistant, radar, bermuda, home) -> None:
    plan = _downstairs(radar, home)
    me = radar.key(PHONE)
    heard = [advert(HALL, 2, rssi=-66), advert(STUDY, 3, rssi=-80), advert(DEN, 4, rssi=-85)]
    bermuda.dump[PHONE] = phone(home["Hall"], heard)
    signal = {radar.key(HALL): -66, radar.key(STUDY): -80, radar.key(DEN): -85}

    async def add(x: int, y: int):
        return await call(hass, ws.ws_add_pin, person=me, floor_id="down", x=x, y=y, signal=signal)

    assert (await add(900, 900)).error  # not in a room
    assert (await add(450, 100)).error is None
    [person] = (await call(hass, ws.ws_live)).result["people"]
    # Bermuda says Hall, but this is how the phone is heard at the spot pinned in the Study.
    assert person["guess"] == {"area_id": home["Study"], "name": "Study", "pin": True}
    assert (person["position"]["x"], person["position"]["y"]) == (450, 100)
    [pin] = (await call(hass, ws.ws_pins)).result["pins"]
    assert pin["room"] == "Study" and not pin["stale"]
    assert (pin["x"], pin["y"], pin["checked"], pin["n"]) == (450, 100, False, 1)
    plan["proxies"][radar.key(HALL)]["x"] = 200  # two metres
    radar.async_forget_snapshot()
    assert (await call(hass, ws.ws_pins)).result["pins"][0]["stale"]
    assert (await call(hass, ws.ws_live)).result["people"][0]["guess"] is None
    await call(hass, ws.ws_delete_pin, pin=pin["id"])
    assert (await call(hass, ws.ws_pins)).result["pins"] == []


async def test_pins_keep_their_numbers(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 2), advert(STUDY, 3)])
    signal = {radar.key(HALL): -66, radar.key(STUDY): -80}

    async def add(x: int):
        await call(hass, ws.ws_add_pin, person=radar.key(PHONE), floor_id="down", x=x, y=100, signal=signal)

    async def numbers() -> list[int]:
        return sorted(pin["n"] for pin in (await call(hass, ws.ws_pins)).result["pins"])

    for x in (420, 450, 480):
        await add(x)
    assert await numbers() == [1, 2, 3]
    await call(hass, ws.ws_delete_pin, pin=radar.data["pins"][1]["id"])
    await add(500)
    assert await numbers() == [1, 3, 4]

    # Pins saved by a version without numbers get them in the order they were made, and lose nothing.
    for pin in radar.data["pins"]:
        del pin["n"]
    old = [dict(pin) for pin in radar.data["pins"]]
    await radar.async_save()
    again = type(radar)(hass)
    await again.async_start()
    again.async_stop()
    assert again.data["pins"] == [{**pin, "n": n} for n, pin in enumerate(old, 1)]


async def test_pins_test_themselves(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 2), advert(STUDY, 3)])

    async def add(x: int, hall: int, study: int):
        signal = {radar.key(HALL): hall, radar.key(STUDY): study}
        await call(hass, ws.ws_add_pin, person=radar.key(PHONE), floor_id="down", x=x, y=100, signal=signal)

    async def results() -> list[tuple]:
        found = (await call(hass, ws.ws_pins)).result["pins"]
        return [(pin["n"], pin["right"], pin["reads"]) for pin in sorted(found, key=lambda pin: pin["n"])]

    await add(100, -60, -85)  # Hall
    assert await results() == [(1, None, None)]
    await add(150, -61, -84)  # Hall, much the same
    await add(450, -85, -60)  # Study
    await add(500, -64, -81)  # Study, but heard much like the Hall
    assert await results() == [(1, True, "Hall"), (2, True, "Hall"), (3, False, None), (4, False, "Hall")]
    [newest, *_] = (await call(hass, ws.ws_pins)).result["pins"]
    assert newest["signal"] == {radar.key(HALL): 6, radar.key(STUDY): -11}  # relative to the -70 at one metre


async def test_old_readings_and_no_scale(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home, metres_per_px=None)
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 1), advert(STUDY, 0.4, age=300)])
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert len(person["readings"]) == 1
    assert not person["position"]["exact"]


async def test_in_no_room_shows_near_the_nearest_proxy(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    bermuda.dump[PHONE] = phone(None, [advert(DEN, 8)])
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert person["area_id"] is None
    assert (person["position"]["x"], person["position"]["y"]) == (0, 500)


async def test_away(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    bermuda.dump[PHONE] = phone(home["Hall"], [], zone="not_home")
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert not person["home"] and person["area_id"] is None and person["position"] is None


async def test_only_the_newest_address_of_a_phone_counts(hass: HomeAssistant, radar, bermuda, home) -> None:
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 9, age=20), advert(HALL, 1.2, age=1)])
    bermuda.dump["source"] = {**phone(home["Hall"], []), "address": "bb:00:00:00:00:09", "create_sensor": False}
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert [r["distance"] for r in person["readings"]] == [1.2]


async def test_bermuda_stopped(hass: HomeAssistant, radar, bermuda) -> None:
    hass.services.async_remove("bermuda", "dump_devices")
    live = (await call(hass, ws.ws_live)).result
    assert live["people"] == []
    assert {p["online"] for p in live["proxies"]} == {None}


# Changing things


async def test_only_administrators_change_things(hass: HomeAssistant, radar) -> None:
    for command, fields in (
        (ws.ws_save_plan, {"floor_id": "down", "plan": {"metres_per_px": None, "rooms": [], "proxies": {}}}),
        (ws.ws_delete_plan, {"floor_id": "down"}),
        (ws.ws_save_alignment, {"stack": [], "align": {}}),
        (ws.ws_save_order, {"order": []}),
        (ws.ws_save_person, {"person": "x", "name": "", "hidden": False}),
        (ws.ws_forget_proxy, {"proxy": "x"}),
        (ws.ws_sample, {"person": "x", "proxy": "x"}),
        (ws.ws_calibration, {}),
        (ws.ws_propose, {"person": "x", "one_metre": {}}),
        (ws.ws_save_calibration, {"ref_power": -70, "attenuation": 3, "offsets": {}}),
        (ws.ws_undo_calibration, {}),
        (ws.ws_propose_attenuation, {}),
        (ws.ws_save_attenuation, {"attenuation": 3}),
        (ws.ws_phones, {}),
        (ws.ws_propose_phone, {"person": "x", "one_metre": {"x": -70}}),
        (ws.ws_save_phone, {"person": "x", "ref_power": 0}),
        (ws.ws_save_style, {"style": "dark"}),
        (ws.ws_pins, {}),
        (ws.ws_add_pin, {"person": "x", "floor_id": "x", "x": 0, "y": 0, "signal": {"a": -70, "b": -70}}),
        (ws.ws_delete_pin, {"pin": "x"}),
    ):
        with pytest.raises(Unauthorized):
            await call(hass, command, admin=False, **fields)
    assert (await call(hass, ws.ws_config, admin=False)).error is None


async def test_a_room_keeps_the_colour_picked_for_it(hass: HomeAssistant, radar, home) -> None:
    _downstairs(radar, home)
    room = {"id": "r", "name": "Snug", "points": [[0, 0], [10, 0], [10, 10]]}

    async def save(**extra):
        plan = {"metres_per_px": 0.01, "rooms": [{**room, **extra}], "proxies": {}}
        return await call(hass, ws.ws_save_plan, floor_id="down", plan=plan)

    assert (await save(colour="#4caf6d")).result["down"]["rooms"][0]["colour"] == "#4caf6d"
    with pytest.raises(vol.Invalid):
        await save(colour="url(x)")
    assert "colour" not in (await save()).result["down"]["rooms"][0]


async def test_a_proxy_is_only_on_one_plan(hass: HomeAssistant, radar, home) -> None:
    _downstairs(radar, home)
    _plan(radar, "up")
    hall = radar.key(HALL)
    result = await call(
        hass, ws.ws_save_plan, floor_id="up",
        plan={"metres_per_px": 0.02, "rooms": [], "proxies": {hall: {"x": 5, "y": 6}}},
    )
    assert hall in result.result["up"]["proxies"] and hall not in result.result["down"]["proxies"]
    assert result.result["up"]["image"] == "x.png"


async def test_names(hass: HomeAssistant, radar, bermuda, home) -> None:
    bermuda.dump[PHONE] = phone(home["Hall"], [])
    await call(hass, ws.ws_save_person, person=radar.key(PHONE), name=" Alex ", hidden=True)
    [person] = (await call(hass, ws.ws_live)).result["people"]
    assert person["name"] == "Alex" and person["hidden"]


async def test_floors_come_lowest_first(hass: HomeAssistant, radar) -> None:
    config = (await call(hass, ws.ws_config)).result
    assert [f["name"] for f in config["floors"]] == ["Down", "Up"]
    assert config["bermuda"] == "ok"


async def test_floor_order_and_alignment_are_kept(hass: HomeAssistant, radar, home) -> None:
    _plan(radar, "up")
    assert (await call(hass, ws.ws_save_alignment, stack=["up", "down"], align={"down": [0, 0]})).error  # no plan
    assert (await call(hass, ws.ws_save_alignment, stack=["up", "down"], align={"up": [0, 0]})).error is None
    await call(hass, ws.ws_save_order, order=["down", "up"])
    assert await hass.config_entries.async_reload(hass.config_entries.async_entries(DOMAIN)[0].entry_id)
    config = (await call(hass, ws.ws_config)).result
    assert [f["name"] for f in config["floors"]] == ["Up", "Down"]
    assert config["layout"] == {"stack": ["up", "down"], "align": {"up": [0, 0]}, "order": ["down", "up"], "style": "picture"}


def test_picture_types() -> None:
    assert image_type(b"\x89PNG\r\n\x1a\n....") == ("png", "image/png")
    assert image_type(b"RIFF1234WEBP") == ("webp", "image/webp")
    assert image_type(b"<svg onload=...>") is None


# Proxies


async def test_offline_proxy_is_remembered_and_warned_about(hass: HomeAssistant, radar, bermuda, home) -> None:
    del bermuda.dump[DEN]
    issue = (DOMAIN, f"proxy_offline_{radar.key(DEN)}")
    issues = ir.async_get(hass)
    now = monotonic()
    with patch("custom_components.room_radar.manager.monotonic", return_value=now + 60):
        await radar.async_check_proxies()
    assert issues.async_get_issue(*issue) is None  # it may only be restarting
    with patch("custom_components.room_radar.manager.monotonic", return_value=now + 420):
        await radar.async_check_proxies()
    assert issues.async_get_issue(*issue)
    live = (await call(hass, ws.ws_live)).result
    assert {p["name"]: p["online"] for p in live["proxies"]}["Den proxy"] is False
    bermuda.dump[DEN] = scanner(DEN, "Den proxy", home["Den"])
    radar._snapshot_at = 0
    await radar.async_check_proxies()
    assert issues.async_get_issue(*issue) is None


async def test_forget_proxy(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    del bermuda.dump[DEN]
    await call(hass, ws.ws_forget_proxy, proxy=radar.key(DEN))
    live = (await call(hass, ws.ws_live)).result
    assert "Den proxy" not in {p["name"] for p in live["proxies"]}
    assert radar.key(DEN) not in radar.data["plans"]["down"]["proxies"]


async def test_wifi_and_uptime_come_from_the_proxys_device(hass: HomeAssistant, radar) -> None:
    entry = MockConfigEntry(domain="esphome", data={})
    entry.add_to_hass(hass)
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=entry.entry_id, connections={(dr.CONNECTION_NETWORK_MAC, HALL)}
    )
    entities = er.async_get(hass)
    for unique, kind, value, unit in (
        ("wifi", "signal_strength", "-61", "dBm"), ("uptime", "duration", "7200", "s"),
    ):
        entity = entities.async_get_or_create(
            "sensor", "esphome", f"hall-{unique}", device_id=device.id, original_device_class=kind,
            suggested_object_id=f"hall_{unique}",
        )
        hass.states.async_set(entity.entity_id, value, {"unit_of_measurement": unit})
    live = (await call(hass, ws.ws_live)).result
    [hall] = [p for p in live["proxies"] if p["name"] == "Hall proxy"]
    assert hall["wifi"] == -61 and hall["uptime"] == 7200


def test_uptime_units() -> None:
    assert _uptime("2", "h") == 7200
    assert _uptime("2020-01-01T00:00:00+00:00", None) > 1e8
    assert _uptime("unavailable", "s") is None


# Calibration


async def test_sample(hass: HomeAssistant, radar, bermuda, home) -> None:
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 1, rssi=-66)])
    result = await call(hass, ws.ws_sample, person=radar.key(PHONE), proxy=radar.key(HALL))
    assert [r for _, r in result.result["samples"]] == [-66, -68]
    result = await call(hass, ws.ws_sample, person=radar.key(PHONE), proxy=radar.key(DEN))
    assert result.result["samples"] == []


async def test_propose_saves_nothing(hass: HomeAssistant, radar, bermuda, home) -> None:
    bermuda.dump[PHONE] = phone(home["Hall"], [])
    before = dict(bermuda.entry.options)
    everyone = {radar.key(a): r for a, r in ((HALL, -72), (STUDY, -70), (DEN, -66), (ATTIC, -70))}
    result = (await call(hass, ws.ws_propose, person=radar.key(PHONE), one_metre=everyone)).result
    assert result["proposed"]["offsets"][radar.key(HALL)] == 2
    assert result["current"]["offsets"] == {radar.key(HALL): -4}
    assert dict(bermuda.entry.options) == before


async def test_save_and_undo_calibration(hass: HomeAssistant, radar, bermuda) -> None:
    stranger = "ff:00:00:00:00:09"
    options = {**bermuda.entry.options, "rssi_offsets": {HALL: -4, stranger: -9}}
    hass.config_entries.async_update_entry(bermuda.entry, options=options)
    await call(
        hass, ws.ws_save_calibration, ref_power=-68, attenuation=3.1,
        offsets={radar.key(HALL): 1, radar.key(DEN): 3, "unknown": 5},
    )
    assert dict(bermuda.entry.options) == {
        "ref_power": -68, "attenuation": 3.1, "smoothing_samples": 25,
        "rssi_offsets": {HALL: 1, DEN: 3, stranger: -9},
    }
    await call(hass, ws.ws_undo_calibration)
    assert dict(bermuda.entry.options) == options
    await call(hass, ws.ws_undo_calibration)
    assert bermuda.entry.options["ref_power"] == -68


async def test_attenuation_from_pins(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home, metres_per_px=0.01)
    bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 2), advert(STUDY, 3), advert(DEN, 4)])
    before = dict(bermuda.entry.options)
    assert (await call(hass, ws.ws_propose_attenuation)).result["verdict"] == "few"

    # Pins whose signals fade with an attenuation of 3 from where the proxies are placed.
    for n in range(14):
        x, y = 40 + n % 7 * 80, 60 + n // 7 * 300
        signal = {  # one metre reads -70 with the offset added; 1.5 dB is the lean assumed for Bermuda
            radar.key(a): -71.5 - offset - 28 * log10(dist((x / 100, y / 100), (px, py)))
            for a, px, py, offset in ((HALL, 0, 0, -4), (STUDY, 6, 0, 0), (DEN, 0, 5, 0))
        }
        assert (await call(hass, ws.ws_add_pin, person=radar.key(PHONE), floor_id="down", x=x, y=y, signal=signal)).error is None
    found = (await call(hass, ws.ws_propose_attenuation)).result
    assert (found["current"], found["pins"], found["readings"]) == (3.3, 14, 42)
    assert (found["verdict"], found["suggested"]) == ("ok", 2.8)

    # Bermuda showing distances much shorter than the signals suggest shifts what the pins are taken to mean.
    heard = [advert(f"aa:00:00:00:00:{n:02x}", 0.5, rssi=-90) for n in range(5)]
    for one in heard:
        one["hist_rssi"], one["hist_stamp"] = [-90] * 6, [one["stamp"]] * 6
    bermuda.dump[PHONE] = phone(home["Hall"], heard)
    assert (await call(hass, ws.ws_propose_attenuation)).result["suggested"] < 2.8

    await call(hass, ws.ws_save_attenuation, attenuation=3.0)
    assert dict(bermuda.entry.options) == {**before, "attenuation": 3.0}
    await call(hass, ws.ws_undo_calibration)
    assert dict(bermuda.entry.options) == before


async def test_calibrating_a_phone(hass: HomeAssistant, radar, bermuda, home) -> None:
    me = radar.key(PHONE)
    bermuda.dump[PHONE] = phone(home["Hall"], [])

    async def set_value(service_call) -> None:
        assert service_call.data["entity_id"] == entity.entity_id
        bermuda.dump[PHONE]["ref_power"] = service_call.data["value"]

    hass.services.async_register("number", "set_value", set_value)
    # Without Bermuda's entity there is nothing to set, and nothing to undo.
    assert (await call(hass, ws.ws_save_phone, person=me, ref_power=-76)).error
    assert not radar.data["previous_ref_power"]
    entity = er.async_get(hass).async_get_or_create(
        "number", "bermuda", f"{PHONE.upper()}_ref_power", config_entry=bermuda.entry
    )
    # The hall proxy has a correction of -4.
    result = (await call(hass, ws.ws_propose_phone, person=me, one_metre={radar.key(HALL): -72})).result
    assert (result["shared"], result["current"], result["proposed"]) == (-70, 0, -76)
    assert result["factor"] == pytest.approx(10 ** (-6 / 33))
    assert bermuda.dump[PHONE]["ref_power"] == 0
    assert (await call(hass, ws.ws_save_phone, person=me, ref_power=-76)).error is None
    phones = (await call(hass, ws.ws_phones)).result["phones"]
    assert phones == {me: {"ref_power": -76, "previous": 0, "can_change": True}}
    # Measuring every proxy no longer moves the shared value, which this phone was measured against.
    everyone = {radar.key(a): -60 for a in (HALL, STUDY, DEN, ATTIC)}
    result = (await call(hass, ws.ws_propose, person=me, one_metre=everyone)).result
    assert result["proposed"]["ref_power"] == -70


async def test_undo_with_nothing_saved(hass: HomeAssistant, radar) -> None:
    assert (await call(hass, ws.ws_undo_calibration)).error == "not_found"


# Pictures


class Request(dict):
    """An upload, as far as the view looks at it."""

    def __init__(self, hass: HomeAssistant, data: bytes, *, admin: bool = True, **query) -> None:
        super().__init__({KEY_HASS_USER: SimpleNamespace(is_admin=admin)})
        self.app = {KEY_HASS: hass}
        self.query = query

        async def chunks(_size):
            yield data

        self.content = SimpleNamespace(iter_chunked=chunks)


PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 50


async def test_upload(hass: HomeAssistant, radar, tmp_path) -> None:
    view = PlanImageView()
    with pytest.raises(Unauthorized):
        await view.post(Request(hass, PNG, admin=False, width="100", height="50"), "down")
    size = {"width": "100", "height": "50"}
    assert (await view.post(Request(hass, PNG, **size), "../down")).status == 404
    assert (await view.post(Request(hass, PNG), "down")).status == 400
    assert (await view.post(Request(hass, b"<svg>", **size), "down")).status == 415
    assert (await view.post(Request(hass, PNG + b"0" * 11_000_000, **size), "down")).status == 413
    assert not radar.data["plans"]
    assert (await view.post(Request(hass, PNG, **size), "down")).status == 200
    assert len(list((tmp_path / DOMAIN).iterdir())) == 1


async def test_replacing_the_picture_keeps_the_plan(hass: HomeAssistant, radar, home, tmp_path) -> None:
    _downstairs(radar, home, room_height=2.7)["proxies"][radar.key(STUDY)]["z"] = 1.8
    await PlanImageView().post(Request(hass, PNG, width="2000", height="2000"), "down")
    plan = radar.data["plans"]["down"]
    assert plan["metres_per_px"] == 0.005
    assert plan["proxies"][radar.key(STUDY)] == {"x": 1200, "y": 0, "z": 1.8}
    assert plan["room_height"] == 2.7
    assert plan["rooms"][0]["points"][2] == [600, 1000]


async def test_a_change_of_floor_has_to_last(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    _plan(radar, "up", proxies={radar.key(ATTIC): {"x": 100, "y": 100}})
    start = monotonic()

    async def seen(after: float, area: str, hall: float, attic: float) -> dict:
        bermuda.dump[PHONE] = phone(home[area], [advert(HALL, hall), advert(ATTIC, attic)])
        radar.async_forget_snapshot()
        with patch("custom_components.room_radar.manager.monotonic", return_value=start + after):
            [person] = (await call(hass, ws.ws_live)).result["people"]
        return person

    assert (await seen(0, "Hall", 1, 8))["position"]["floor_id"] == "down"
    # A moment of the proxy upstairs being nearest doesn't move anyone.
    held = await seen(5, "Attic", 6, 1)
    assert held["position"]["floor_id"] == "down"
    assert held["guess"] == {"area_id": home["Hall"], "name": "Hall", "held": True}
    # Lasting, it does.
    for after in (15, 24):
        assert (await seen(after, "Attic", 6, 1))["position"]["floor_id"] == "down"
    moved = await seen(40, "Attic", 6, 1)
    assert moved["position"]["floor_id"] == "up" and moved["guess"] is None


async def test_a_floor_that_stays_the_choice_is_taken_in_the_end(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    _plan(radar, "up", proxies={radar.key(ATTIC): {"x": 100, "y": 100}})
    start = monotonic()

    async def floor(after: float, area: str) -> str:
        # Both floors hear the phone about as well as each other.
        bermuda.dump[PHONE] = phone(home[area], [advert(HALL, 2), advert(ATTIC, 2)])
        radar.async_forget_snapshot()
        with patch("custom_components.room_radar.manager.monotonic", return_value=start + after):
            [person] = (await call(hass, ws.ws_live)).result["people"]
        return person["position"]["floor_id"]

    assert await floor(0, "Hall") == "down"
    assert [await floor(after, "Attic") for after in range(10, 100, 20)] == ["down"] * 5
    assert await floor(110, "Attic") == "up"


async def test_each_phone_has_a_room_sensor(hass: HomeAssistant, radar, bermuda, home) -> None:
    _downstairs(radar, home)
    entry = hass.config_entries.async_entries(DOMAIN)[0]

    def sensors() -> list:
        return [s for s in hass.states.async_all("sensor") if s.entity_id.startswith("sensor.room_radar_")]

    async def update(**extra):
        bermuda.dump[PHONE] = phone(home["Hall"], [advert(HALL, 1)], **extra)
        radar.async_forget_snapshot()
        await radar.async_update()
        await hass.async_block_till_done()

    await update()
    [state] = sensors()
    assert state.entity_id == "sensor.room_radar_test_phone_room"
    assert state.state == "Hall"
    assert state.attributes["floor"] == "Down" and state.attributes["source"] == "bermuda"
    written = state.last_reported
    await update()
    assert sensors()[0].last_reported == written  # nothing changed, so nothing written
    await update(zone="not_home")
    assert sensors()[0].state == "Away"
    await update(zone="not_home", last_seen=0)  # not heard since starting
    assert sensors()[0].state == "unknown"
    radar.data["people"][radar.key(PHONE)] = {"hidden": True}
    await radar.async_save()
    await update()
    assert sensors()[0].state == "unavailable"
    assert await hass.config_entries.async_unload(entry.entry_id)
