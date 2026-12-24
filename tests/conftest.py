"""A pretend Bermuda: its config entry, its options and its dump_devices action."""

from time import monotonic
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, SupportsResponse
from homeassistant.helpers import area_registry as ar
from homeassistant.helpers import floor_registry as fr
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.room_radar.const import DOMAIN

HALL = "aa:00:00:00:00:01"
STUDY = "aa:00:00:00:00:02"
DEN = "aa:00:00:00:00:03"
ATTIC = "aa:00:00:00:00:04"
PHONE = "00112233445566778899aabbccddeeff_100_1"


def scanner(address: str, name: str, area_id: str | None) -> dict:
    return {
        "address": address,
        "name": name,
        "area_id": area_id,
        "_is_scanner": True,
        "create_sensor": False,
        "last_seen": monotonic() - 1,
        "address_wifi_mac": None,
        "entry_id": None,
        "adverts": {},
    }


def advert(address: str, distance: float | None, rssi: float = -70, age: float = 1) -> dict:
    now = monotonic()
    return {
        "scanner_address": address,
        "rssi": rssi,
        "rssi_distance": distance,
        "stamp": now - age,
        "hist_rssi": [rssi, rssi - 2],
        "hist_stamp": [now - age, now - age - 3],
    }


def phone(area_id: str | None, adverts: list[dict], **extra) -> dict:
    return {
        "address": PHONE,
        "name": "bermuda_0011_100_1",
        "name_by_user": "Test Phone",
        "area_id": area_id,
        "area_distance": 1.5,
        "zone": "home",
        "last_seen": monotonic() - 1,
        "ref_power": 0,
        "_is_scanner": False,
        "create_sensor": True,
        "adverts": {f"{PHONE}__{i}": a for i, a in enumerate(adverts)},
        **extra,
    }


class FakeBermuda:
    """Set `dump` to what Bermuda should answer."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.entry = MockConfigEntry(
            domain="bermuda",
            title="Bermuda",
            options={"ref_power": -70, "attenuation": 3.3, "rssi_offsets": {HALL: -4}, "smoothing_samples": 25},
            state=ConfigEntryState.LOADED,
        )
        self.entry.add_to_hass(hass)
        self.dump: dict = {}
        self.calls: list = []

        async def dump_devices(call):
            self.calls.append(call)
            return self.dump

        hass.services.async_register("bermuda", "dump_devices", dump_devices, supports_response=SupportsResponse.ONLY)


@pytest.fixture(autouse=True)
async def _enable(enable_custom_integrations, hass: HomeAssistant, tmp_path):
    # The panel needs HA's http/frontend; the test sandbox can't set them up.
    hass.config.components.update({"http", "frontend"})
    hass.http = MagicMock()
    hass.http.async_register_static_paths = AsyncMock()
    hass.config.config_dir = str(tmp_path)
    with (
        patch("custom_components.room_radar.manager.SNAPSHOT_SECONDS", -1),
        patch("custom_components.room_radar.async_register_built_in_panel"),
        patch("custom_components.room_radar.async_remove_panel"),
    ):
        yield


@pytest.fixture
def bermuda(hass: HomeAssistant) -> FakeBermuda:
    return FakeBermuda(hass)


@pytest.fixture
def home(hass: HomeAssistant) -> dict[str, str]:
    """Three rooms downstairs and one upstairs. Returns area ids by name."""
    floors, areas = fr.async_get(hass), ar.async_get(hass)
    down, up = floors.async_create("Down", level=0).floor_id, floors.async_create("Up", level=1).floor_id
    ids = {name: areas.async_create(name, floor_id=down).id for name in ("Hall", "Study", "Den")}
    ids["Attic"] = areas.async_create("Attic", floor_id=up).id
    return ids


@pytest.fixture
async def radar(hass: HomeAssistant, bermuda: FakeBermuda, home):
    """Room Radar, running, with four proxies."""
    bermuda.dump = {
        HALL: scanner(HALL, "Hall proxy", home["Hall"]),
        STUDY: scanner(STUDY, "Study proxy", home["Study"]),
        DEN: scanner(DEN, "Den proxy", home["Den"]),
        ATTIC: scanner(ATTIC, "Attic proxy", home["Attic"]),
    }
    entry = MockConfigEntry(domain=DOMAIN, data={})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    running = hass.data[DOMAIN]["radar"]
    await running.async_live()
    yield running
    if entry.state is ConfigEntryState.LOADED:
        await hass.config_entries.async_unload(entry.entry_id)
