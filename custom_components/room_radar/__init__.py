"""Room Radar: a sidebar panel that shows who is in which room, on top of Bermuda.

Bermuda does the tracking. Room Radar adds floor plans, a calibration wizard, a view of the Bluetooth proxies and a
sensor for each phone with the room shown on the plan. Bermuda's own entities are left alone.
"""

from __future__ import annotations

import json
from pathlib import Path

from homeassistant.components.frontend import async_register_built_in_panel, async_remove_panel
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from . import websocket_api
from .const import (
    CONF_REQUIRE_ADMIN,
    CONF_SIDEBAR_ICON,
    CONF_SIDEBAR_TITLE,
    DEFAULT_REQUIRE_ADMIN,
    DEFAULT_SIDEBAR_ICON,
    DEFAULT_SIDEBAR_TITLE,
    DOMAIN,
    PANEL_ELEMENT,
    PANEL_STATIC_URL,
    PANEL_URL_PATH,
)
from .http_api import PlanImageView
from .manager import RoomRadar, async_remove_all

PLATFORMS = [Platform.SENSOR]
_PANEL_JS = Path(__file__).parent / "frontend" / f"{PANEL_ELEMENT}.js"
_MANIFEST = Path(__file__).parent / "manifest.json"


def _read_version() -> str:
    return json.loads(_MANIFEST.read_text(encoding="utf-8")).get("version", "0")


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Load the plans and register the sidebar panel."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if not domain_data.get("registered"):
        # Paths, views and commands can't be taken back, so they are registered once per run of Home Assistant.
        await hass.http.async_register_static_paths([StaticPathConfig(PANEL_STATIC_URL, str(_PANEL_JS), False)])
        hass.http.register_view(PlanImageView())
        websocket_api.async_register(hass)
        domain_data["version"] = await hass.async_add_executor_job(_read_version)
        domain_data["registered"] = True

    radar = RoomRadar(hass)
    await radar.async_start()
    domain_data["radar"] = radar
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    _register_panel(hass, entry, domain_data["version"])
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))
    return True


def _register_panel(hass: HomeAssistant, entry: ConfigEntry, version: str) -> None:
    async_register_built_in_panel(
        hass,
        component_name="custom",
        sidebar_title=entry.options.get(CONF_SIDEBAR_TITLE, DEFAULT_SIDEBAR_TITLE),
        sidebar_icon=entry.options.get(CONF_SIDEBAR_ICON, DEFAULT_SIDEBAR_ICON),
        frontend_url_path=PANEL_URL_PATH,
        config={
            "_panel_custom": {
                "name": PANEL_ELEMENT,
                "embed_iframe": False,
                "trust_external": False,
                # The version query makes browsers fetch the new file after an update.
                "js_url": f"{PANEL_STATIC_URL}?v={version}",
            }
        },
        require_admin=entry.options.get(CONF_REQUIRE_ADMIN, DEFAULT_REQUIRE_ADMIN),
        update=True,
    )


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Remove the sidebar panel and the sensors."""
    if not await hass.config_entries.async_unload_platforms(entry, PLATFORMS):
        return False
    async_remove_panel(hass, PANEL_URL_PATH)
    if radar := hass.data[DOMAIN].pop("radar", None):
        radar.async_stop()
    return True


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Delete the plans. Bermuda, and the calibration saved in it, stay as they are."""
    await async_remove_all(hass)
