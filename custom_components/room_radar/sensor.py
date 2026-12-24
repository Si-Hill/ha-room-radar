"""A sensor for each phone Bermuda tracks, with the room Room Radar shows it in."""

from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import DOMAIN
from .manager import RoomRadar


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, add: AddConfigEntryEntitiesCallback) -> None:
    """Add a sensor for each phone, also for phones Bermuda starts tracking later."""
    radar: RoomRadar = hass.data[DOMAIN]["radar"]
    known: set[str] = set()

    @callback
    def add_new() -> None:
        people = radar.live["people"] if radar.live else []
        new = [p for p in people if p["id"] not in known and not p["hidden"]]
        known.update(p["id"] for p in new)
        if new:
            add([RoomSensor(radar, entry, p["id"], p["name"]) for p in new])

    entry.async_on_unload(radar.async_add_listener(add_new))
    await radar.async_update()
    add_new()


class RoomSensor(SensorEntity):
    """The room one phone is in. It is only written when it changes, to keep the history small."""

    _attr_has_entity_name = True
    _attr_should_poll = False
    _attr_icon = "mdi:map-marker"

    def __init__(self, radar: RoomRadar, entry: ConfigEntry, person: str, name: str) -> None:
        self._radar = radar
        self._person = person
        self._attr_unique_id = f"{entry.entry_id}_{person}_room"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)}, name="Room Radar", entry_type=DeviceEntryType.SERVICE
        )
        self._shown: tuple[Any, ...] | None = None
        self._read(name)

    def _read(self, name: str | None = None) -> None:
        live = self._radar.live
        person = next((p for p in live["people"] if p["id"] == self._person), None) if live else None
        self._attr_available = person is not None and not person["hidden"]
        if person:
            name = person["name"]
        if name:
            self._attr_name = f"{name} room"
        if person and self._attr_available:
            self._attr_native_value, self._attr_extra_state_attributes = self._radar.room(person)

    def _state_now(self) -> tuple[Any, ...]:
        return (
            self._attr_available,
            self._attr_name,
            getattr(self, "_attr_native_value", None),
            getattr(self, "_attr_extra_state_attributes", None),
        )

    async def async_added_to_hass(self) -> None:
        self._shown = self._state_now()  # written as it is added
        self.async_on_remove(self._radar.async_add_listener(self._changed))

    @callback
    def _changed(self) -> None:
        self._read()
        if (now := self._state_now()) != self._shown:
            self._shown = now
            self.async_write_ha_state()
