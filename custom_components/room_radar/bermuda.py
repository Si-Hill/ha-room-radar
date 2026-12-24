"""Everything Room Radar knows about Bermuda is in this file.

Reading uses Bermuda's own `bermuda.dump_devices` action. Bermuda has no action for saving calibration: its options
are the options of its config entry, which it re-reads (by reloading itself) whenever they change, so saving goes
through Home Assistant's `async_update_entry`, keeping every option that isn't part of the calibration. A phone's own
reference power is a number entity of Bermuda's, which is set like any other.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from time import monotonic
from typing import Any

from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from .const import (
    BERMUDA_ATTENUATION,
    BERMUDA_DEFAULT_ATTENUATION,
    BERMUDA_DEFAULT_REF_POWER,
    BERMUDA_DOMAIN,
    BERMUDA_REF_POWER,
    BERMUDA_RSSI_OFFSETS,
)


@dataclass
class Reading:
    """What one proxy last heard from one phone."""

    proxy: str  # the proxy's address
    rssi: float | None
    distance: float | None
    age: float
    history: list[tuple[float, float]]  # (time stamp, rssi), newest first


@dataclass
class Tracked:
    """A phone, watch or tag that Bermuda tracks."""

    address: str
    name: str
    area_id: str | None
    distance: float | None
    home: bool
    age: float | None  # None if never heard
    ref_power: float  # 0 unless it has its own in Bermuda
    readings: list[Reading] = field(default_factory=list)


@dataclass
class Scanner:
    """A Bluetooth proxy or adapter."""

    address: str
    name: str
    area_id: str | None
    age: float | None
    macs: set[str]
    device_id: str | None


@dataclass
class Snapshot:
    """One read of Bermuda."""

    tracked: list[Tracked]
    scanners: dict[str, Scanner]


def _number(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    return None


def _age(stamp: Any, now: float) -> float | None:
    value = _number(stamp)
    return max(0.0, now - value) if value else None


def parse_dump(dump: Mapping[str, Any], now: float) -> Snapshot:
    """Pick what Room Radar needs out of a dump, tolerating fields that are missing."""
    snapshot = Snapshot([], {})
    for key, device in dump.items():
        if not isinstance(device, Mapping):
            continue
        address = str(device.get("address") or key).lower()
        # Bermuda's own "name" can be a made-up one (bermuda_1234...) while the user's is next to it.
        name = str(device.get("name_by_user") or device.get("name") or address)
        if device.get("_is_scanner"):
            macs = {address}
            for mac_key in ("address_wifi_mac", "address_ble_mac", "unique_id"):
                if device.get(mac_key):
                    macs.add(str(device[mac_key]).lower())
            snapshot.scanners[address] = Scanner(
                address, name, device.get("area_id"), _age(device.get("last_seen"), now), macs, device.get("entry_id")
            )
            continue
        if not device.get("create_sensor"):
            continue  # one of the changing addresses behind a tracked phone, not the phone itself
        # A phone that changed its address has an entry per address and proxy. Only the newest one counts.
        newest: dict[str, tuple[float, Mapping[str, Any]]] = {}
        adverts = device.get("adverts")
        for advert in adverts.values() if isinstance(adverts, Mapping) else ():
            if not isinstance(advert, Mapping) or not advert.get("scanner_address"):
                continue
            stamp = _number(advert.get("stamp")) or 0.0
            proxy = str(advert["scanner_address"]).lower()
            if proxy not in newest or stamp > newest[proxy][0]:
                newest[proxy] = (stamp, advert)
        readings = []
        for proxy, (stamp, advert) in newest.items():
            stamps, signals = advert.get("hist_stamp"), advert.get("hist_rssi")
            history = [
                (float(s), float(r))
                for s, r in zip(stamps or (), signals or (), strict=False)
                if _number(s) is not None and _number(r) is not None
            ]
            rssi = _number(advert.get("rssi"))
            if not history and rssi is not None and stamp:
                history = [(stamp, rssi)]
            readings.append(
                Reading(proxy, rssi, _number(advert.get("rssi_distance")), max(0.0, now - stamp), history)
            )
        snapshot.tracked.append(
            Tracked(
                address,
                name,
                device.get("area_id"),
                _number(device.get("area_distance")),
                device.get("zone") == "home",
                _age(device.get("last_seen"), now),
                _number(device.get("ref_power")) or 0.0,
                readings,
            )
        )
    return snapshot


async def async_read(hass: HomeAssistant) -> Snapshot | None:
    """Read Bermuda, or None if it is not running."""
    if not hass.services.has_service(BERMUDA_DOMAIN, "dump_devices") or async_entry(hass) is None:
        return None
    try:
        # No user goes with this call. What the panel gets of the answer is decided in this integration.
        dump = await hass.services.async_call(
            BERMUDA_DOMAIN,
            "dump_devices",
            {"configured_devices": True},
            blocking=True,
            return_response=True,
        )
    except HomeAssistantError:
        return None
    return parse_dump(dump or {}, monotonic())


@callback
def async_entry(hass: HomeAssistant) -> ConfigEntry | None:
    """Bermuda's config entry, if it is loaded."""
    for entry in hass.config_entries.async_entries(BERMUDA_DOMAIN):
        if entry.state is ConfigEntryState.LOADED:
            return entry
    return None


def read_calibration(entry: ConfigEntry) -> dict[str, Any]:
    """The calibration options, with Bermuda's defaults for those never set."""
    options = entry.options
    return {
        BERMUDA_REF_POWER: float(options.get(BERMUDA_REF_POWER, BERMUDA_DEFAULT_REF_POWER)),
        BERMUDA_ATTENUATION: float(options.get(BERMUDA_ATTENUATION, BERMUDA_DEFAULT_ATTENUATION)),
        BERMUDA_RSSI_OFFSETS: {str(k).lower(): v for k, v in (options.get(BERMUDA_RSSI_OFFSETS) or {}).items()},
    }


@callback
def async_write_calibration(hass: HomeAssistant, entry: ConfigEntry, values: Mapping[str, Any]) -> bool:
    """Save calibration options and leave all others alone. Bermuda reloads itself. False if nothing changed."""
    return hass.config_entries.async_update_entry(
        entry,
        options={
            **entry.options,
            BERMUDA_REF_POWER: values[BERMUDA_REF_POWER],
            BERMUDA_ATTENUATION: values[BERMUDA_ATTENUATION],
            BERMUDA_RSSI_OFFSETS: dict(values[BERMUDA_RSSI_OFFSETS]),
        },
    )


@callback
def async_ref_power_entity(hass: HomeAssistant, address: str) -> str | None:
    """The number entity with a phone's own ref_power, if it is there and switched on."""
    entry = async_entry(hass)
    if entry is None:
        return None
    for entity in er.async_entries_for_config_entry(er.async_get(hass), entry.entry_id):
        if entity.domain == "number" and entity.unique_id.lower() == f"{address}_ref_power":
            return None if entity.disabled_by else entity.entity_id
    return None


async def async_set_ref_power(hass: HomeAssistant, entity_id: str, value: float) -> None:
    """Give a phone its own ref_power, or 0 for the shared one. Bermuda uses it at once."""
    await hass.services.async_call("number", "set_value", {"entity_id": entity_id, "value": value}, blocking=True)
