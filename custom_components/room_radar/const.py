"""Constants for Room Radar."""

from __future__ import annotations

DOMAIN = "room_radar"
BERMUDA_DOMAIN = "bermuda"

PANEL_URL_PATH = "room-radar"
PANEL_ELEMENT = "room-radar-panel"
PANEL_STATIC_URL = f"/{DOMAIN}/{PANEL_ELEMENT}.js"

CONF_SIDEBAR_TITLE = "sidebar_title"
CONF_SIDEBAR_ICON = "sidebar_icon"
CONF_REQUIRE_ADMIN = "require_admin"

DEFAULT_SIDEBAR_TITLE = "Room Radar"
DEFAULT_SIDEBAR_ICON = "mdi:radar"
DEFAULT_REQUIRE_ADMIN = False

STORAGE_KEY = DOMAIN
STORAGE_VERSION = 1
IMAGE_DIR = DOMAIN  # in the configuration folder, so Home Assistant's backups include it
MAX_IMAGE_BYTES = 10 * 1024 * 1024

# Areas that are on no floor share this plan, so a home without floors still works.
NO_FLOOR = "_home"

# Heights in metres. A phone is usually in a hand, in a pocket or on a table.
DEFAULT_ROOM_HEIGHT = 2.5
DEFAULT_PROXY_HEIGHT = 1.0
PHONE_HEIGHT = 1.0
FLOOR_THICKNESS = 0.3
OTHER_FLOOR_TRUST = 0.5  # a ceiling weakens the signal, so a proxy on another floor counts for less

STEADY_SECONDS = 8  # how slowly a spot follows new distances, which jump about by metres from one to the next
# A room with no proxy can only be worked out, from the spot. That takes several proxies, no proxy close by, and
# a spot that is clearly inside: the spot is often a metre out.
GUESS_PROXIES = 4
GUESS_NOT_NEARER = 1.5  # metres; a reading closer than this says the phone is by that proxy
GUESS_MARGIN = 0.3  # metres inside the walls to enter a room, and outside them before leaving it
PIN_MOVED = 0.5  # metres a proxy may move before the pins recorded with it no longer count
MOST_PINS = 200
# Changing floor takes more than changing room: the only way is by the stairs, and a proxy just through the ceiling can
# be as near as one in the room.
FLOOR_MARGIN = 3.0  # dB by which the other floor's proxies have to be hearing the phone better
FLOOR_HOLD_SECONDS = 20  # and for this long
FLOOR_LONGEST_SECONDS = 90  # a floor that stays the choice this long is taken, however close it is
FLOOR_PROXIES = 2  # how many of each floor's proxies are compared
FRESH_SECONDS = 30  # a reading older than this says nothing about where someone is now
OFFLINE_SECONDS = 120  # a proxy that has heard nothing at all for this long counts as offline
WARN_AFTER_SECONDS = 300  # how long it must stay offline before a repair is raised
CHECK_INTERVAL_SECONDS = 60
# How often rooms are worked out, whether or not anybody is looking. Each time is one read of Bermuda.
UPDATE_SECONDS = 3
AWAY = "Away"  # what a room sensor says for a phone that has left
SNAPSHOT_SECONDS = 1.0  # several open panels share one read of Bermuda

# Bermuda's option names and defaults (custom_components/bermuda/const.py).
BERMUDA_ATTENUATION = "attenuation"
BERMUDA_REF_POWER = "ref_power"
BERMUDA_RSSI_OFFSETS = "rssi_offsets"
BERMUDA_DEFAULT_ATTENUATION = 3.0
BERMUDA_DEFAULT_REF_POWER = -55.0
