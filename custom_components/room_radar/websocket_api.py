"""WebSocket API used by the Room Radar panel."""

from __future__ import annotations

from collections.abc import Callable, Coroutine
from functools import wraps
from math import isfinite
from secrets import token_hex
from statistics import median
from time import time
from typing import Any

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback

from . import bermuda
from .calibration import (
    LEAN_SAMPLES,
    fit_attenuation,
    propose,
    propose_phone,
    smoothing_lean,
)
from .const import BERMUDA_ATTENUATION, BERMUDA_REF_POWER, BERMUDA_RSSI_OFFSETS, DOMAIN, MOST_PINS
from .manager import RoomRadar, image_dir

type Handler = Callable[
    [HomeAssistant, websocket_api.ActiveConnection, dict[str, Any], RoomRadar], Coroutine[Any, Any, Any]
]


def _finite(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not isfinite(value):
        raise vol.Invalid("expected a number")
    return float(value)


def _between(low: float, high: float) -> vol.All:
    return vol.All(_finite, vol.Range(min=low, max=high))


_COORD = _between(-1, 20001)
_ROOM = vol.Schema(
    {
        vol.Required("id"): vol.All(str, vol.Length(min=1, max=64)),
        vol.Required("name"): vol.All(str, vol.Length(max=100)),
        vol.Optional("area_id", default=None): vol.Any(None, str),
        vol.Required("points"): vol.All([vol.All([_COORD], vol.Length(min=2, max=2))], vol.Length(min=3, max=100)),
        vol.Optional("colour"): vol.All(str, vol.Match(r"^#[0-9a-fA-F]{6}$")),
    }
)
_PLAN = vol.Schema(
    {
        vol.Required("metres_per_px"): vol.Any(None, _between(1e-6, 100)),
        vol.Required("rooms"): vol.All([_ROOM], vol.Length(max=200)),
        vol.Optional("room_height"): _between(1.5, 10),
        vol.Required("proxies"): {
            str: vol.Schema(
                {vol.Required("x"): _COORD, vol.Required("y"): _COORD, vol.Optional("z"): _between(0, 10)}
            )
        },
    }
)
_FLOORS = vol.All([str], vol.Length(max=50), vol.Unique())
_SHIFT = vol.All([_between(-1000, 1000)], vol.Length(min=2, max=2))
_RSSI = _between(-127, 20)
_OFFSETS = {str: _between(-127, 127)}


def _with_radar(handler: Handler) -> Callable[..., Coroutine[Any, Any, None]]:
    """Pass the running instance, and send what the handler returns."""

    @wraps(handler)
    async def wrapped(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
        radar = hass.data.get(DOMAIN, {}).get("radar")
        if radar is None:
            connection.send_error(msg["id"], "not_running", "Room Radar is not running")
            return
        try:
            result = await handler(hass, connection, msg, radar)
        except vol.Invalid as err:
            connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, str(err))
            return
        connection.send_result(msg["id"], result)

    return wrapped


@callback
def async_register(hass: HomeAssistant) -> None:
    """Register the panel's WebSocket commands."""
    for command in (
        ws_config,
        ws_live,
        ws_save_plan,
        ws_delete_plan,
        ws_save_alignment,
        ws_save_order,
        ws_save_style,
        ws_save_person,
        ws_forget_proxy,
        ws_sample,
        ws_calibration,
        ws_propose,
        ws_save_calibration,
        ws_undo_calibration,
        ws_propose_attenuation,
        ws_save_attenuation,
        ws_phones,
        ws_propose_phone,
        ws_save_phone,
        ws_pins,
        ws_add_pin,
        ws_delete_pin,
    ):
        websocket_api.async_register_command(hass, command)


@websocket_api.websocket_command({vol.Required("type"): "room_radar/config"})
@websocket_api.async_response
@_with_radar
async def ws_config(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """The plans, floors, areas and names, and which version is being served."""
    await radar.async_snapshot()
    return {**radar.describe(), "version": hass.data[DOMAIN].get("version", "")}


@websocket_api.websocket_command({vol.Required("type"): "room_radar/live"})
@websocket_api.async_response
@_with_radar
async def ws_live(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Who is where now. The panel asks for this every couple of seconds while it is open."""
    return await radar.async_live()


@websocket_api.websocket_command(
    {vol.Required("type"): "room_radar/save_plan", vol.Required("floor_id"): str, vol.Required("plan"): _PLAN}
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_plan(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Save the scale, rooms and proxies of a floor whose picture was uploaded."""
    plan = radar.data["plans"].get(msg["floor_id"])
    if plan is None:
        raise vol.Invalid("There is no plan for this floor")
    old_scale = plan["metres_per_px"]
    plan.update(msg["plan"])
    if old_scale != plan["metres_per_px"]:
        # The picture now covers another part of the house, so it no longer lines up with the other floors.
        radar.data["layout"]["align"].pop(msg["floor_id"], None)
    # A proxy is in one place.
    for floor_id, other in radar.data["plans"].items():
        if floor_id != msg["floor_id"]:
            for proxy in msg["plan"]["proxies"]:
                other["proxies"].pop(proxy, None)
    await radar.async_save()
    return radar.data["plans"]


@websocket_api.websocket_command({vol.Required("type"): "room_radar/delete_plan", vol.Required("floor_id"): str})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_delete_plan(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Delete a floor's plan and its picture."""
    plan = radar.data["plans"].pop(msg["floor_id"], None)
    if plan is None:
        raise vol.Invalid("There is no plan for this floor")
    radar.data["layout"]["align"].pop(msg["floor_id"], None)
    await radar.async_save()
    path = image_dir(hass) / plan["image"]
    await hass.async_add_executor_job(lambda: path.unlink(missing_ok=True))
    return radar.data["plans"]


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/save_alignment",
        vol.Required("stack"): _FLOORS,
        vol.Required("align"): {str: _SHIFT},
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_alignment(hass, connection, msg, radar: RoomRadar) -> None:
    """Save which floor is above which, and how their pictures line up."""
    if any(not radar.data["plans"].get(floor, {}).get("metres_per_px") for floor in msg["align"]):
        raise vol.Invalid("A floor needs a plan with a scale before it can be lined up")
    radar.data["layout"].update(stack=msg["stack"], align=msg["align"])
    await radar.async_save()


@websocket_api.websocket_command({vol.Required("type"): "room_radar/save_order", vol.Required("order"): _FLOORS})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_order(hass, connection, msg, radar: RoomRadar) -> None:
    """Save the order the Live page shows the floors in."""
    radar.data["layout"]["order"] = msg["order"]
    await radar.async_save()


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/save_style",
        vol.Required("style"): vol.In(["picture", "light", "dark", "blueprint"]),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_style(hass, connection, msg, radar: RoomRadar) -> None:
    """Save how the plans look."""
    radar.data["layout"]["style"] = msg["style"]
    await radar.async_save()


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/save_person",
        vol.Required("person"): str,
        vol.Required("name"): vol.All(str, vol.Length(max=60)),
        vol.Required("hidden"): bool,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_person(hass, connection, msg, radar: RoomRadar) -> None:
    """Give somebody a name of their own in Room Radar, or hide them. An empty name goes back to Bermuda's."""
    radar.data["people"][msg["person"]] = {"name": msg["name"].strip(), "hidden": msg["hidden"]}
    await radar.async_save()


@websocket_api.websocket_command({vol.Required("type"): "room_radar/forget_proxy", vol.Required("proxy"): str})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_forget_proxy(hass, connection, msg, radar: RoomRadar) -> None:
    """Stop expecting a proxy that is gone for good. One that is still there comes straight back."""
    await radar.async_forget_proxy(msg["proxy"])


def _known_proxy(radar: RoomRadar, proxy: str) -> str:
    """A proxy's address."""
    if proxy not in radar.data["proxies"]:
        raise vol.Invalid("There is no such proxy")
    return radar.data["proxies"][proxy]["address"]


async def _tracked(radar: RoomRadar, person: str) -> bermuda.Tracked:
    snapshot = await radar.async_snapshot()
    for tracked in snapshot.tracked if snapshot else ():
        if radar.key(tracked.address) == person:
            return tracked
    raise vol.Invalid("Bermuda no longer tracks this phone")


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/sample",
        vol.Required("person"): str,
        vol.Required("proxy"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_sample(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """The last few signals a proxy got from a phone, each with a time stamp so the wizard counts it once."""
    address = _known_proxy(radar, msg["proxy"])
    tracked = await _tracked(radar, msg["person"])
    for reading in tracked.readings:
        if reading.proxy == address:
            return {"samples": reading.history, "age": reading.age}
    return {"samples": [], "age": None}


def _calibration(hass: HomeAssistant, radar: RoomRadar) -> tuple[Any, dict[str, Any]]:
    entry = bermuda.async_entry(hass)
    if entry is None:
        raise vol.Invalid("Bermuda is not running")
    return entry, bermuda.read_calibration(entry)


def _for_panel(radar: RoomRadar, values: dict[str, Any]) -> dict[str, Any]:
    return {
        "ref_power": values[BERMUDA_REF_POWER],
        "attenuation": values[BERMUDA_ATTENUATION],
        "offsets": {radar.key(address): offset for address, offset in values[BERMUDA_RSSI_OFFSETS].items()},
    }


@websocket_api.websocket_command({vol.Required("type"): "room_radar/calibration"})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_calibration(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Bermuda's calibration as it is now."""
    return {
        **_for_panel(radar, _calibration(hass, radar)[1]),
        "can_undo": radar.data["previous_calibration"] is not None,
    }


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/propose_calibration",
        vol.Required("person"): str,
        vol.Required("one_metre"): {str: _RSSI},
        vol.Optional("walk", default=[]): [
            vol.Schema(
                {
                    vol.Required("proxy"): str,
                    vol.Required("distance"): _between(0.1, 100),
                    vol.Required("rssi"): _RSSI,
                }
            )
        ],
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_propose(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Work out new values. Nothing is saved."""
    current = _for_panel(radar, _calibration(hass, radar)[1])
    tracked = await _tracked(radar, msg["person"])
    # Every known proxy counts, an offline one too: it comes back, and would then read wrong.
    everyone = set(radar.data["proxies"])
    snapshot = await radar.async_snapshot()
    # The shared reference power stays put once a phone has its own, which was measured against it.
    settled = any(t.ref_power for t in snapshot.tracked) if snapshot else False
    proposal = propose(
        msg["one_metre"],
        msg["walk"],
        ref_power=current["ref_power"],
        attenuation=current["attenuation"],
        offsets=current["offsets"],
        all_measured=everyone <= set(msg["one_metre"]) and not settled,
        phone_ref_power=tracked.ref_power,
    )
    return {"current": current, "proposed": proposal.as_dict(), "phone_ref_power": tracked.ref_power}


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/save_calibration",
        vol.Required("ref_power"): _between(-127, 0),
        vol.Required("attenuation"): _between(1, 10),
        vol.Required("offsets"): _OFFSETS,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_calibration(hass, connection, msg, radar: RoomRadar) -> None:
    """Save to Bermuda, after keeping what it had."""
    entry, current = _calibration(hass, radar)
    # Offsets of scanners Room Radar doesn't know stay as they are.
    known = {p: v["address"] for p, v in radar.data["proxies"].items()}
    offsets = dict(current[BERMUDA_RSSI_OFFSETS])
    offsets.update({known[p]: round(v) for p, v in msg["offsets"].items() if p in known})
    await _async_replace(
        hass,
        radar,
        entry,
        current,
        {
            BERMUDA_REF_POWER: msg["ref_power"],
            BERMUDA_ATTENUATION: msg["attenuation"],
            BERMUDA_RSSI_OFFSETS: offsets,
        },
    )


@websocket_api.websocket_command({vol.Required("type"): "room_radar/propose_attenuation"})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_propose_attenuation(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Work out the attenuation from the pins. Nothing is saved."""
    current = _calibration(hass, radar)[1]
    offsets, attenuation = current[BERMUDA_RSSI_OFFSETS], current[BERMUDA_ATTENUATION]
    readings, pins = radar.pin_readings(offsets)
    snapshot = await radar.async_snapshot()
    heard = [
        (r.distance, median(rssi for _stamp, rssi in r.history[:10]) + offsets.get(r.proxy, 0) - strength)
        for tracked in (snapshot.tracked if snapshot else ())
        for strength in (tracked.ref_power or current[BERMUDA_REF_POWER],)
        for r in tracked.readings
        if r.distance and len(r.history) >= LEAN_SAMPLES
    ]
    lean = smoothing_lean(heard, attenuation)
    # The pins hold the middle signal, so shift them to what Bermuda's own distances would be worked out from.
    readings = [(real, signal + lean) for real, signal in readings]
    return {"current": attenuation, **fit_attenuation(readings, attenuation, pins)}


@websocket_api.websocket_command(
    {vol.Required("type"): "room_radar/save_attenuation", vol.Required("attenuation"): _between(1, 10)}
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_attenuation(hass, connection, msg, radar: RoomRadar) -> None:
    """Save the attenuation alone to Bermuda, after keeping what it had."""
    entry, current = _calibration(hass, radar)
    await _async_replace(hass, radar, entry, current, {**current, BERMUDA_ATTENUATION: msg["attenuation"]})


@websocket_api.websocket_command({vol.Required("type"): "room_radar/undo_calibration"})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_undo_calibration(hass, connection, msg, radar: RoomRadar) -> None:
    """Put back the calibration from before the last save. Doing it twice brings the newer one back."""
    entry, current = _calibration(hass, radar)
    previous = radar.data["previous_calibration"]
    if previous is None:
        raise vol.Invalid("There is no earlier calibration")
    await _async_replace(hass, radar, entry, current, previous)


async def _async_replace(hass, radar: RoomRadar, entry, current: dict[str, Any], new: dict[str, Any]) -> None:
    if new == current:
        return
    # The old values are on disk before the new ones are in use.
    radar.data["previous_calibration"] = current
    await radar.async_save()
    bermuda.async_write_calibration(hass, entry, new)


@websocket_api.websocket_command({vol.Required("type"): "room_radar/phones"})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_phones(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Each phone's own reference power in Bermuda. 0 means that it uses the shared one."""
    shared = _calibration(hass, radar)[1][BERMUDA_REF_POWER]
    snapshot = await radar.async_snapshot()
    previous = radar.data["previous_ref_power"]
    return {
        "shared": shared,
        "phones": {
            radar.key(t.address): {
                "ref_power": t.ref_power,
                "previous": previous.get(radar.key(t.address)),
                "can_change": bermuda.async_ref_power_entity(hass, t.address) is not None,
            }
            for t in (snapshot.tracked if snapshot else ())
        },
    }


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/propose_phone",
        vol.Required("person"): str,
        vol.Required("one_metre"): vol.All({str: _RSSI}, vol.Length(min=1)),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_propose_phone(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """Work out a phone's own reference power. Nothing is saved."""
    current = _for_panel(radar, _calibration(hass, radar)[1])
    tracked = await _tracked(radar, msg["person"])
    shared = current["ref_power"]
    own, warnings = propose_phone(msg["one_metre"], offsets=current["offsets"], ref_power=shared)
    old, new = tracked.ref_power or shared, own or shared
    return {
        "shared": shared,
        "current": tracked.ref_power,
        "proposed": own,
        # What its distances will be multiplied by.
        "factor": 10 ** ((new - old) / (10 * current["attenuation"])),
        "warnings": warnings,
    }


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/save_phone",
        vol.Required("person"): str,
        vol.Required("ref_power"): _between(-127, 0),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_save_phone(hass, connection, msg, radar: RoomRadar) -> None:
    """Give a phone its own reference power in Bermuda, after keeping the one it had."""
    tracked = await _tracked(radar, msg["person"])
    entity_id = bermuda.async_ref_power_entity(hass, tracked.address)
    if entity_id is None:
        raise vol.Invalid("Bermuda's calibration setting for this phone is switched off. Enable it on the phone's device.")
    if tracked.ref_power == msg["ref_power"]:
        return
    radar.data["previous_ref_power"][msg["person"]] = tracked.ref_power
    await radar.async_save()
    await bermuda.async_set_ref_power(hass, entity_id, msg["ref_power"])
    radar.async_forget_snapshot()


@websocket_api.websocket_command({vol.Required("type"): "room_radar/pins"})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_pins(hass, connection, msg, radar: RoomRadar) -> dict[str, Any]:
    """The pins, newest first, with how well each spot is told apart from other rooms."""
    return {"pins": radar.pins()}


@websocket_api.websocket_command(
    {
        vol.Required("type"): "room_radar/add_pin",
        vol.Required("person"): str,
        vol.Required("floor_id"): str,
        vol.Required("x"): _COORD,
        vol.Required("y"): _COORD,
        vol.Required("signal"): vol.All({str: _RSSI}, vol.Length(min=2)),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_add_pin(hass, connection, msg, radar: RoomRadar) -> None:
    """Remember the signal pattern a phone made at a spot."""
    tracked = await _tracked(radar, msg["person"])
    pin = {"floor_id": msg["floor_id"], "x": msg["x"], "y": msg["y"]}
    if radar.pin_room(pin) is None:
        raise vol.Invalid("Put the pin inside a room that is drawn on the plan.")
    if len(radar.data["pins"]) >= MOST_PINS:
        raise vol.Invalid("That is as many pins as Room Radar keeps. Delete some first.")
    spots = radar.proxy_spots()
    strength = radar.strength(tracked)
    signal = {proxy: rssi - strength for proxy, rssi in msg["signal"].items() if proxy in spots}
    if len(signal) < 2:
        raise vol.Invalid("A pin needs at least two proxies that are placed on a plan to hear the phone.")
    radar.data["pins"].append(
        {**pin, "id": token_hex(8), "n": radar.next_pin_number(), "person": msg["person"], "at": time(), "signal": signal, "proxies": spots}
    )
    await radar.async_save()


@websocket_api.websocket_command({vol.Required("type"): "room_radar/delete_pin", vol.Required("pin"): str})
@websocket_api.require_admin
@websocket_api.async_response
@_with_radar
async def ws_delete_pin(hass, connection, msg, radar: RoomRadar) -> None:
    radar.data["pins"] = [p for p in radar.data["pins"] if p["id"] != msg["pin"]]
    await radar.async_save()
