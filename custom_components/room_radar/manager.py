"""What Room Radar keeps (plans, names, known proxies) and how it combines that with Bermuda's readings."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from datetime import datetime, timedelta
from hashlib import blake2b
from math import dist, exp, log10
from pathlib import Path
from secrets import token_hex
import shutil
from time import monotonic
from typing import Any

from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.helpers import area_registry as ar
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import floor_registry as fr
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from . import bermuda
from .const import (
    AWAY,
    BERMUDA_ATTENUATION,
    BERMUDA_DEFAULT_ATTENUATION,
    BERMUDA_DEFAULT_REF_POWER,
    BERMUDA_DOMAIN,
    BERMUDA_REF_POWER,
    CHECK_INTERVAL_SECONDS,
    DEFAULT_PROXY_HEIGHT,
    DEFAULT_ROOM_HEIGHT,
    DOMAIN,
    FLOOR_HOLD_SECONDS,
    FLOOR_LONGEST_SECONDS,
    FLOOR_MARGIN,
    FLOOR_PROXIES,
    FLOOR_THICKNESS,
    FRESH_SECONDS,
    GUESS_MARGIN,
    GUESS_NOT_NEARER,
    GUESS_PROXIES,
    IMAGE_DIR,
    NO_FLOOR,
    OFFLINE_SECONDS,
    OTHER_FLOOR_TRUST,
    PHONE_HEIGHT,
    PIN_MOVED,
    SNAPSHOT_SECONDS,
    STEADY_SECONDS,
    STORAGE_KEY,
    STORAGE_VERSION,
    UPDATE_SECONDS,
    WARN_AFTER_SECONDS,
)
from .pins import SILENT, confidence, match
from .positions import Anchor, depth_inside, in_polygon, fit_error, height_above, keep_in_room, locate, polygon_centre, weighted_centre


def image_dir(hass: HomeAssistant) -> Path:
    """The folder the floor plan pictures are in."""
    return Path(hass.config.path(IMAGE_DIR))


def _store(hass: HomeAssistant) -> Store[dict[str, Any]]:
    return Store(hass, STORAGE_VERSION, STORAGE_KEY, private=True, atomic_writes=True)


async def async_remove_all(hass: HomeAssistant) -> None:
    """Delete everything Room Radar stored."""
    await _store(hass).async_remove()
    await hass.async_add_executor_job(lambda: shutil.rmtree(image_dir(hass), ignore_errors=True))


class RoomRadar:
    """The one running instance."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store = _store(hass)
        self.data: dict[str, Any] = {}
        self._snapshot: bermuda.Snapshot | None = None
        self._snapshot_at = float("-inf")
        self._missing_since: dict[str, float] = {}
        # Per person: the room they are in, their averaged spot on that floor's picture, and when that was.
        self._spots: dict[str, tuple[tuple[str, str | None], tuple[float, ...], float]] = {}
        self._guesses: dict[str, tuple[str, str]] = {}  # per person: the floor and room without a proxy
        self._signals: dict[str, tuple[dict[str, float], float]] = {}  # per person: averaged pattern, and when
        self._pinned: dict[str, tuple[str, str]] = {}  # per person: the floor and room their pins put them in
        # Per person: what was last shown, when, and since when the other floor has been the choice and clearly so.
        self._shown: dict[str, tuple[dict[str, Any], float, float | None, float | None]] = {}
        # The one answer to who is where, for the panel and the sensors alike, and the read of Bermuda it came from.
        self.live: dict[str, Any] | None = None
        self._live_from: float | None = None
        self._listeners: list[Callable[[], None]] = []
        self._updating = False
        self._stop: list[CALLBACK_TYPE] = []

    async def async_start(self) -> None:
        stored = await self._store.async_load() or {}
        self.data = {
            "salt": stored.get("salt") or token_hex(16),
            "plans": stored.get("plans", {}),
            # stack: floors from the lowest up. align: where each picture's top left corner is in the house, in metres.
            # order: how the Live page shows the floors, which need not be how they are stacked.
            "layout": {"stack": [], "align": {}, "order": [], "style": "picture", **stored.get("layout", {})},
            "people": stored.get("people", {}),
            "proxies": stored.get("proxies", {}),
            "previous_calibration": stored.get("previous_calibration"),
            "previous_ref_power": stored.get("previous_ref_power", {}),  # by phone
            "pins": stored.get("pins", []),
        }
        # Pins recorded before they had numbers get them in the order they were made.
        for pin in self.data["pins"]:
            if "n" not in pin:
                pin["n"] = self.next_pin_number()
        if not stored:
            await self.async_save()
        self._stop = [
            async_track_time_interval(self.hass, action, timedelta(seconds=seconds))
            for action, seconds in (
                (self.async_check_proxies, CHECK_INTERVAL_SECONDS),
                (self.async_update, UPDATE_SECONDS),
            )
        ]

    @callback
    def async_stop(self) -> None:
        while self._stop:
            self._stop.pop()()
        for proxy in self.data.get("proxies", {}):
            ir.async_delete_issue(self.hass, DOMAIN, f"proxy_offline_{proxy}")

    async def async_save(self) -> None:
        self._live_from = None  # work everybody out again
        self._guesses.clear()
        self._pinned.clear()
        self._shown.clear()
        self._spots.clear()  # a plan may have changed, and an old spot would be somewhere else on it
        await self._store.async_save(self.data)

    def key(self, address: str) -> str:
        """A name for an address that gives nothing away.

        Bermuda's address for a phone can be the secret that identifies it (its IRK), and only administrators may
        read addresses from Bermuda, so the panel gets these instead.
        """
        return blake2b(address.lower().encode(), key=bytes.fromhex(self.data["salt"]), digest_size=8).hexdigest()

    # Reading Bermuda

    async def async_snapshot(self) -> bermuda.Snapshot | None:
        """Bermuda's readings, at most a second old. Remembers every proxy it sees."""
        if monotonic() - self._snapshot_at > SNAPSHOT_SECONDS:
            self._snapshot = await bermuda.async_read(self.hass)
            self._snapshot_at = monotonic()
            await self._async_remember_proxies()
        return self._snapshot

    @callback
    def async_forget_snapshot(self) -> None:
        """Read Bermuda again next time, because something in it was changed."""
        self._snapshot_at = float("-inf")

    async def _async_remember_proxies(self) -> None:
        # Home Assistant drops a proxy that disconnects, and Bermuda with it. Without this list nobody would know
        # that it should be there.
        changed = False
        for scanner in self._snapshot.scanners.values() if self._snapshot else ():
            known = {
                "address": scanner.address,
                "name": scanner.name,
                "area_id": scanner.area_id,
                "device_id": scanner.device_id,
                "macs": sorted(scanner.macs),
            }
            if self.data["proxies"].get(self.key(scanner.address)) != known:
                self.data["proxies"][self.key(scanner.address)] = known
                changed = True
        if changed:
            await self.async_save()

    def proxy_online(self, proxy: str) -> bool:
        address = self.data["proxies"][proxy]["address"]
        scanner = self._snapshot.scanners.get(address) if self._snapshot else None
        return scanner is not None and scanner.age is not None and scanner.age < OFFLINE_SECONDS

    async def async_check_proxies(self, _now: datetime | None = None) -> None:
        """Raise a repair for a proxy that stays offline, and clear it when it returns."""
        if await self.async_snapshot() is None:
            return  # Bermuda itself is not running, which says nothing about the proxies
        now = monotonic()
        for proxy, known in self.data["proxies"].items():
            issue = f"proxy_offline_{proxy}"
            if self.proxy_online(proxy):
                self._missing_since.pop(proxy, None)
                ir.async_delete_issue(self.hass, DOMAIN, issue)
            elif now - self._missing_since.setdefault(proxy, now) >= WARN_AFTER_SECONDS:
                ir.async_create_issue(
                    self.hass,
                    DOMAIN,
                    issue,
                    is_fixable=False,
                    severity=ir.IssueSeverity.WARNING,
                    translation_key="proxy_offline",
                    translation_placeholders={"name": known["name"]},
                )

    async def async_forget_proxy(self, proxy: str) -> None:
        """Drop a proxy from the list and the plans."""
        self.data["proxies"].pop(proxy, None)
        for plan in self.data["plans"].values():
            plan["proxies"].pop(proxy, None)
        self._missing_since.pop(proxy, None)
        ir.async_delete_issue(self.hass, DOMAIN, f"proxy_offline_{proxy}")
        await self.async_save()

    # What the panel shows

    def area_floor(self, area_id: str | None) -> str | None:
        area = ar.async_get(self.hass).async_get_area(area_id) if area_id else None
        if area is None:
            return None
        return area.floor_id or NO_FLOOR

    def floors(self) -> list[dict[str, Any]]:
        """The home's floors from the lowest up: in the order set in Room Radar, else by Home Assistant's level."""
        stack = self.data["layout"]["stack"]
        floors = [
            {"id": f.floor_id, "name": f.name, "level": f.level}
            for f in fr.async_get(self.hass).async_list_floors()
        ]
        floors.sort(
            key=lambda f: (
                stack.index(f["id"]) if f["id"] in stack else len(stack),
                f["level"] if f["level"] is not None else 0,
                f["name"],
            )
        )
        return floors

    def _elevations(self) -> dict[str, float]:
        """How high each floor is above the lowest one."""
        elevations, height = {}, 0.0
        for floor in self.floors():
            elevations[floor["id"]] = height
            plan = self.data["plans"].get(floor["id"], {})
            height += plan.get("room_height", DEFAULT_ROOM_HEIGHT) + FLOOR_THICKNESS
        return elevations

    def describe(self) -> dict[str, Any]:
        """The setup: floors, areas, plans and names."""
        areas = [
            {"id": a.id, "name": a.name, "floor_id": a.floor_id or NO_FLOOR}
            for a in ar.async_get(self.hass).async_list_areas()
        ]
        floors = self.floors()
        known_areas = {p["area_id"] for p in self.data["proxies"].values()}
        if (
            not floors
            or NO_FLOOR in self.data["plans"]
            or any(a["floor_id"] == NO_FLOOR and a["id"] in known_areas for a in areas)
        ):
            floors.append({"id": NO_FLOOR, "name": "Home" if not floors else "No floor", "level": None})
        return {
            "floors": floors,
            "areas": sorted(areas, key=lambda a: a["name"].casefold()),
            "plans": self.data["plans"],
            "layout": self.data["layout"],
            "people": self.data["people"],
            "bermuda": self.bermuda_status(),
            "can_undo_calibration": self.data["previous_calibration"] is not None,
        }

    def bermuda_status(self) -> str:
        if bermuda.async_entry(self.hass):
            return "ok"
        return "not_loaded" if self.hass.config_entries.async_entries(BERMUDA_DOMAIN) else "missing"

    async def async_live(self) -> dict[str, Any]:
        """Who is where, and how the proxies are. Worked out once for each read of Bermuda."""
        snapshot = await self.async_snapshot()
        if self.live is not None and self._live_from == self._snapshot_at:
            return self.live
        self._live_from = self._snapshot_at
        self.live = {
            "bermuda": self.bermuda_status(),
            "people": [self._person(t) for t in snapshot.tracked] if snapshot else [],
            "proxies": [self._proxy(p) for p in self.data["proxies"]],
        }
        return self.live

    async def async_update(self, _now: datetime | None = None) -> None:
        """Work out where everybody is, and tell the sensors."""
        if self._updating:  # Bermuda is slow to answer
            return
        self._updating = True
        try:
            await self.async_live()
        finally:
            self._updating = False
        for listener in list(self._listeners):
            listener()

    @callback
    def async_add_listener(self, listener: Callable[[], None]) -> CALLBACK_TYPE:
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    def room(self, person: Mapping[str, Any]) -> tuple[str | None, dict[str, Any]]:
        """The room to report for somebody, as the panel lists it, and how it was found."""
        if not person["home"]:
            # A phone not heard since Home Assistant started is unknown rather than gone, so that a restart
            # doesn't look like somebody leaving.
            return (None if person["age"] is None else AWAY), {"floor": None, "area_id": None, "source": None}
        guess = person["guess"]
        area_id = guess.get("area_id") if guess else person["area_id"]
        area = ar.async_get(self.hass).async_get_area(area_id) if area_id else None
        floor = person["position"]["floor_id"] if person["position"] else self.area_floor(area_id)
        source = "bermuda"
        if guess:
            source = "held" if guess.get("held") else "pin" if guess.get("pin") else "distances"
        return (
            area.name if area else guess["name"] if guess else None,
            {
                "floor": next((f["name"] for f in self.floors() if f["id"] == floor), None),
                "area_id": area_id,
                "source": source,
            },
        )

    def _person(self, tracked: bermuda.Tracked) -> dict[str, Any]:
        key = self.key(tracked.address)
        custom = self.data["people"].get(key, {})
        fresh = sorted(
            (r for r in tracked.readings if r.distance is not None and r.age < FRESH_SECONDS),
            key=lambda r: r.distance or 0,
        )
        return {
            "id": key,
            "name": custom.get("name") or tracked.name,
            "bermuda_name": tracked.name,
            "hidden": bool(custom.get("hidden")),
            "home": tracked.home,
            "area_id": tracked.area_id if tracked.home else None,
            "distance": tracked.distance if tracked.home else None,
            "age": tracked.age,
            "readings": [
                {"proxy": self.key(r.proxy), "distance": round(r.distance or 0, 2), "rssi": r.rssi} for r in fresh
            ],
            **self._keep_floor(tracked, fresh, self._position(tracked, fresh)),
        }

    def _proxy_floor(self, proxy: str) -> str | None:
        for floor, plan in self.data["plans"].items():
            if proxy in plan["proxies"]:
                return floor
        return self.area_floor(self.data["proxies"].get(proxy, {}).get("area_id"))

    def _anchors(self, floor: str, fresh: list[bermuda.Reading]) -> list[tuple[str, bool, Anchor]]:
        """The proxies that say something about a spot on this floor, in metres from the corner of its picture.

        A proxy on another floor only counts once the two plans are lined up. Without that, nobody knows where on
        this plan it would be.
        """
        plans, align = self.data["plans"], self.data["layout"]["align"]
        elevations = self._elevations()
        phone = elevations.get(floor, 0.0) + PHONE_HEIGHT
        found = []
        for reading in fresh:
            proxy = self.key(reading.proxy)
            other = next((f for f, plan in plans.items() if proxy in plan["proxies"]), None)
            if other is None or not (scale := plans[other].get("metres_per_px")):
                continue
            shift = (0.0, 0.0)
            if other != floor:
                if not (floor in align and other in align and floor in elevations and other in elevations):
                    continue
                shift = (align[other][0] - align[floor][0], align[other][1] - align[floor][1])
            spot = plans[other]["proxies"][proxy]
            anchor = Anchor(
                spot["x"] * scale + shift[0],
                spot["y"] * scale + shift[1],
                reading.distance or 0.0,
                elevations.get(other, 0.0) + spot.get("z", DEFAULT_PROXY_HEIGHT) - phone,
                1.0 if other == floor else OTHER_FLOOR_TRUST,
            )
            found.append((proxy, other == floor, anchor))
        return found

    def _height(self, person: str, floor: str, area: str | None, anchors: list[Anchor]) -> float:
        """How high the phone seems to be above its floor, averaged. PHONE_HEIGHT when the distances don't say."""
        ceiling = self.data["plans"][floor].get("room_height", DEFAULT_ROOM_HEIGHT)
        up = height_above(anchors, -PHONE_HEIGHT, ceiling - PHONE_HEIGHT)
        found = PHONE_HEIGHT + (up or 0.0)
        return self._steady(f"{person} height", (floor, area), (found,))[0]

    def _steady(self, person: str, room: tuple[str, str | None], point: tuple[float, ...]) -> tuple[float, ...]:
        """The spot averaged over the last few readings. Somebody who changes rooms is there at once."""
        now = monotonic()
        before = self._spots.get(person)
        if before and before[0] == room and now - before[2] < FRESH_SECONDS:
            share = 1 - exp(-(now - before[2]) / STEADY_SECONDS)
            point = tuple(old + (new - old) * share for old, new in zip(before[1], point, strict=True))
        self._spots[person] = (room, point, now)
        return point

    def _guess(
        self, person: str, floor: str, fresh: list[bermuda.Reading]
    ) -> tuple[str, dict[str, Any], list[tuple[str, bool, Anchor]], tuple[float, float], float] | None:
        """The room without a proxy that the spot is clearly in, if there is one. Bermuda can't choose such a room.

        Nor can it be trusted for the floor then: with no proxy in the room, the nearest one may well be on the other
        side of the ceiling. So every lined-up floor is tried, and the one whose best spot fits the distances wins.
        Returns the floor, the room, the proxies used, the spot in the plan's pixels and the height.
        """
        before = self._guesses.pop(person, None)
        if len(fresh) < GUESS_PROXIES or (fresh[0].distance or 0.0) < GUESS_NOT_NEARER:
            return None
        floors = {}
        for other, plan in self.data["plans"].items():
            if not plan.get("metres_per_px") or (other != floor and other not in self.data["layout"]["align"]):
                continue
            found = self._anchors(other, fresh)
            if len(found) < GUESS_PROXIES:
                continue
            ceiling = plan.get("room_height", DEFAULT_ROOM_HEIGHT)
            up = height_above([x for _, _, x in found], -PHONE_HEIGHT, ceiling - PHONE_HEIGHT) or 0.0
            found = [(p, same, x._replace(rise=x.rise - up)) for p, same, x in found]
            anchors = [x for _, _, x in found]
            spot = locate(anchors)
            floors[other] = (fit_error(anchors, spot), spot, found, PHONE_HEIGHT + up)
        if not floors:
            return None
        # One reading can favour the wrong floor, so the choice is made from an average.
        names = sorted(floors)
        errors = self._steady(f"{person} fit", (",".join(names), None), tuple(floors[n][0] for n in names))
        best = names[errors.index(min(errors))]
        _, spot, found, height = floors[best]
        plan = self.data["plans"][best]
        scale = plan["metres_per_px"]
        # Averaged apart from the dot, which starts afresh whenever Bermuda changes its mind between two rooms.
        spot = self._steady(f"{person} guess", (best, None), (spot[0] / scale, spot[1] / scale))
        taken = {p["area_id"] for p in self.data["proxies"].values() if p.get("area_id")}
        for room in plan["rooms"]:
            points = room["points"]
            if room.get("area_id") in taken or any(
                depth_inside((p["x"], p["y"]), points) >= 0 for p in plan["proxies"].values()
            ):
                continue
            needed = -GUESS_MARGIN if before == (best, room["id"]) else GUESS_MARGIN
            if depth_inside(spot, points) * scale >= needed:
                self._guesses[person] = (best, room["id"])
                return best, room, found, spot, height
        return None

    def strength(self, tracked: bermuda.Tracked) -> float:
        """The signal this phone gives one metre from a proxy: its own, or the shared one."""
        entry = bermuda.async_entry(self.hass)
        shared = entry.options.get(BERMUDA_REF_POWER, BERMUDA_DEFAULT_REF_POWER) if entry else BERMUDA_DEFAULT_REF_POWER
        return float(tracked.ref_power or shared)

    def proxy_spots(self) -> dict[str, list[Any]]:
        """Where each placed proxy is: its floor, and its place on that plan in pixels."""
        return {
            proxy: [floor, spot["x"], spot["y"]]
            for floor, plan in self.data["plans"].items()
            for proxy, spot in plan["proxies"].items()
        }

    def next_pin_number(self) -> int:
        """A pin keeps its number for good, so that deleting one doesn't renumber the rest."""
        return 1 + max((pin.get("n", 0) for pin in self.data["pins"]), default=0)

    def pin_room(self, pin: Mapping[str, Any]) -> dict[str, Any] | None:
        plan = self.data["plans"].get(pin["floor_id"])
        rooms = plan["rooms"] if plan else []
        return next((r for r in rooms if in_polygon((pin["x"], pin["y"]), r["points"])), None)

    def pin_stale(self, pin: Mapping[str, Any]) -> bool:
        """Whether a proxy it was recorded with has moved since, which changes the pattern."""
        spots = self.proxy_spots()
        for proxy, (floor, x, y) in pin["proxies"].items():
            now = spots.get(proxy)
            scale = self.data["plans"].get(floor, {}).get("metres_per_px") or 0.01
            if now is None or now[0] != floor or dist((x, y), now[1:]) * scale > PIN_MOVED:
                return True
        return False

    def pin_readings(self, offsets: Mapping[str, float]) -> tuple[list[tuple[float, float]], int]:
        """For every current pin and proxy: the real distance, and the corrected signal. Also how many pins gave one.

        offsets are Bermuda's, by proxy address.
        """
        plans, align, elevations = self.data["plans"], self.data["layout"]["align"], self._elevations()
        readings: list[tuple[float, float]] = []
        used = 0
        for pin in self.data["pins"]:
            floor = pin["floor_id"]
            if not (scale := plans.get(floor, {}).get("metres_per_px")) or self.pin_stale(pin):
                continue
            before = len(readings)
            for proxy, signal in pin["signal"].items():
                other = next((f for f, plan in plans.items() if proxy in plan["proxies"]), None)
                if other is None or proxy not in self.data["proxies"] or not (there := plans[other].get("metres_per_px")):
                    continue
                shift, rise = (0.0, 0.0), 0.0
                if other != floor:
                    if not (floor in align and other in align and floor in elevations and other in elevations):
                        continue
                    shift = (align[other][0] - align[floor][0], align[other][1] - align[floor][1])
                    rise = elevations[other] - elevations[floor]
                spot = plans[other]["proxies"][proxy]
                real = dist(
                    (spot["x"] * there + shift[0], spot["y"] * there + shift[1], rise + spot.get("z", DEFAULT_PROXY_HEIGHT)),
                    (pin["x"] * scale, pin["y"] * scale, PHONE_HEIGHT),
                )
                readings.append((real, signal + offsets.get(self.data["proxies"][proxy]["address"], 0)))
            used += len(readings) > before
        return readings, used

    def pins(self) -> list[dict[str, Any]]:
        """The pins for the panel, newest first. One with no room, or a proxy that moved, has no confidence.

        Each pin that shares its room with another is also tested: matched against all the others, as if it were a
        phone heard just now. "right" says whether that lands in its own room, and "reads" which room it lands in,
        which is None when no pin is clearly it.
        """
        usable = [
            ((pin["floor_id"], room["id"]), pin)
            for pin in self.data["pins"]
            if (room := self.pin_room(pin)) and not self.pin_stale(pin)
        ]
        where = {pin["id"]: room for room, pin in usable}
        found = []
        for pin in reversed(self.data["pins"]):
            room = self.pin_room(pin)
            score = checked = right = reads = None
            if pin["id"] in where:
                others = [(r, other) for r, other in usable if other["id"] != pin["id"]]
                score, checked = confidence(pin, where[pin["id"]], others)
                score = round(score, 2)
                if checked:
                    there = match(pin["signal"], others, pin["person"], None)
                    right = bool(there) and there[0] == where[pin["id"]]
                    reads = self.pin_room(there[1])["name"] if there else None
            found.append(
                {
                    **{k: pin[k] for k in ("id", "n", "person", "floor_id", "at", "x", "y")},
                    "room": room["name"] if room else None,
                    "room_id": room["id"] if room else None,
                    "stale": self.pin_stale(pin),
                    "score": score,
                    "checked": checked,
                    "right": right,
                    "reads": reads,
                    "signal": pin["signal"],
                }
            )
        return found

    def _pin(self, person: str, tracked: bermuda.Tracked, fresh: list[bermuda.Reading]) -> tuple[Any, ...] | None:
        """The pin whose pattern this phone's matches, with its room. None leaves it to the other ways."""
        before = self._pinned.pop(person, None)
        if not self.data["pins"]:
            return None
        now, strength = monotonic(), self.strength(tracked)
        heard = {self.key(r.proxy): r.rssi - strength for r in fresh if r.rssi is not None}
        if last := self._signals.get(person):
            if now - last[1] < FRESH_SECONDS:
                share = 1 - exp(-(now - last[1]) / STEADY_SECONDS)
                heard = {p: last[0].get(p, v) + (v - last[0].get(p, v)) * share for p, v in heard.items()}
        self._signals[person] = (heard, now)
        usable = [
            ((pin["floor_id"], room["id"]), pin)
            for pin in self.data["pins"]
            if (room := self.pin_room(pin)) and not self.pin_stale(pin)
        ]
        if not (found := match(heard, usable, person, before)):
            return None
        self._pinned[person] = found[0]
        return self.pin_room(found[1]), found[1]

    def _floor_signals(self, person: str, fresh: list[bermuda.Reading], floors: tuple[str, str]) -> tuple[float, ...]:
        """How well each of two floors' proxies hear the phone, in dB, from the best ones of each."""
        heard: dict[str, list[float]] = {floor: [] for floor in floors}
        entry = bermuda.async_entry(self.hass)
        fade = bermuda.read_calibration(entry)[BERMUDA_ATTENUATION] if entry else BERMUDA_DEFAULT_ATTENUATION
        for reading in fresh:
            if (floor := self._proxy_floor(self.key(reading.proxy))) in heard:
                heard[floor].append(-10 * fade * log10(max(reading.distance or 0.0, 0.1)))
        there = [sum(self._proxy_floor(p) == floor for p in self.data["proxies"]) for floor in floors]
        count = max(1, min(FLOOR_PROXIES, *there))
        scores = tuple(sum((sorted(heard[f], reverse=True) + [SILENT] * count)[:count]) / count for f in floors)
        return self._steady(f"{person} floors", (",".join(floors), None), scores)

    def _keep_floor(
        self, tracked: bermuda.Tracked, fresh: list[bermuda.Reading], result: dict[str, Any]
    ) -> dict[str, Any]:
        """What to show: the new result, or the last one while a change of floor isn't yet believable."""
        key, now = self.key(tracked.address), monotonic()
        before = self._shown.pop(key, None)
        if result["position"] is None:
            return result
        if before and now - before[1] < FRESH_SECONDS:
            last, _, differs, clear = before
            old, new = last["position"]["floor_id"], result["position"]["floor_id"]
            if old != new:
                was, would = self._floor_signals(key, fresh, (old, new))
                # A pin that matches is evidence enough, but a moment of it isn't.
                if (result["guess"] or {}).get("pin") or would - was >= FLOOR_MARGIN:
                    clear = now if clear is None else clear
                else:
                    clear = None
                differs = now if differs is None else differs
                if not (
                    (clear is not None and now - clear >= FLOOR_HOLD_SECONDS) or now - differs >= FLOOR_LONGEST_SECONDS
                ):
                    self._shown[key] = (last, now, differs, clear)
                    return last
        kept = result
        if result["guess"] is None:
            # Kept with its room's name, to show if Bermuda's room moves to another floor.
            area = ar.async_get(self.hass).async_get_area(tracked.area_id) if tracked.area_id else None
            if area:
                kept = {**result, "guess": {"area_id": area.id, "name": area.name}}
        kept = {**kept, "guess": {**kept["guess"], "held": True}} if kept["guess"] else kept
        self._shown[key] = (kept, now, None, None)
        return result

    def _position(self, tracked: bermuda.Tracked, fresh: list[bermuda.Reading]) -> dict[str, Any]:
        """A point on a plan, and the ranges it came from.

        The room is always Bermuda's, so the plan never disagrees with its sensors.
        """
        nothing: dict[str, Any] = {"position": None, "ranges": [], "guess": None}
        if not tracked.home:
            return nothing
        floor = self.area_floor(tracked.area_id)
        if floor is None and fresh:
            floor = self._proxy_floor(self.key(fresh[0].proxy))
        plan = self.data["plans"].get(floor)
        if floor is None or plan is None:
            return nothing
        scale = plan.get("metres_per_px")
        found = self._anchors(floor, fresh) if scale else []
        point = None
        guess = None
        height = PHONE_HEIGHT
        if found:
            key = self.key(tracked.address)
            height = self._height(key, floor, tracked.area_id, [anchor for _, _, anchor in found])
            found = [(p, same, a._replace(rise=a.rise - (height - PHONE_HEIGHT))) for p, same, a in found]
            x, y = locate([anchor for _, _, anchor in found])
            point = (x / scale, y / scale)
        elif not scale:
            near = [
                Anchor(spot["x"], spot["y"], r.distance or 0.0)
                for r in fresh
                if (spot := plan["proxies"].get(self.key(r.proxy)))
            ]
            point = weighted_centre(near) if near else None
        if point is not None:
            point = self._steady(self.key(tracked.address), (floor, tracked.area_id), point)
        if guessed := self._guess(self.key(tracked.address), floor, fresh):
            floor, guess, found, point, height = guessed
            plan = self.data["plans"][floor]
            scale = plan["metres_per_px"]
        # Somewhere the phone's pattern was recorded before beats working it out.
        if pinned := self._pin(self.key(tracked.address), tracked, fresh):
            guess, pin = pinned
            floor, point = pin["floor_id"], (pin["x"], pin["y"])
            plan = self.data["plans"][floor]
            scale = plan.get("metres_per_px")
            found = self._anchors(floor, fresh) if scale else []
        rooms = [r["points"] for r in plan["rooms"] if tracked.area_id and r.get("area_id") == tracked.area_id]
        if guess:
            rooms = [guess["points"]]
        if rooms:
            if point is None:
                point = polygon_centre(rooms[0])
            else:
                x, y = point
                options = [keep_in_room(point, room) for room in rooms]
                point = min(options, key=lambda p: (p[0] - x) ** 2 + (p[1] - y) ** 2)
        if point is None:
            return nothing
        return {
            # Set when the room shown is Room Radar's own, and not Bermuda's.
            "guess": {"area_id": guess.get("area_id"), "name": guess["name"], **({"pin": True} if pinned else {})} if guess else None,
            "position": {
                "floor_id": floor,
                "x": round(max(0, min(plan["width"], point[0])), 1),
                "y": round(max(0, min(plan["height"], point[1])), 1),
                # How the point was found: from distances, or only that it is in this room or near this proxy.
                "exact": len(found) >= 3,
                "height": round(height, 2),  # metres above the floor
            },
            # Circles on this plan, in its pixels. The radius is along the floor, so that they meet at the phone.
            "ranges": [
                {
                    "proxy": proxy,
                    "x": round(anchor.x / scale, 1),
                    "y": round(anchor.y / scale, 1),
                    "radius": round(anchor.reach / scale, 1),
                    "distance": round(anchor.distance, 2),
                    "same_floor": same,
                }
                for proxy, same, anchor in found
            ],
        }

    def _proxy(self, proxy: str) -> dict[str, Any]:
        known = self.data["proxies"][proxy]
        scanner = self._snapshot.scanners.get(known["address"]) if self._snapshot else None
        return {
            "id": proxy,
            "name": known["name"],
            "area_id": known["area_id"],
            "floor_id": self._proxy_floor(proxy),
            # Not known while Bermuda is not running.
            "online": self.proxy_online(proxy) if self._snapshot else None,
            "age": scanner.age if scanner else None,
            **self._proxy_sensors(known),
        }

    def _proxy_sensors(self, known: Mapping[str, Any]) -> dict[str, Any]:
        """Wi-Fi signal and uptime, from the sensors on the proxy's own device."""
        devices = dr.async_get(self.hass)
        ids = {known["device_id"]} if known.get("device_id") else set()
        for mac in known["macs"]:
            # Bluetooth addresses are registered in capitals, network ones in small letters.
            connections = {(dr.CONNECTION_NETWORK_MAC, mac), (dr.CONNECTION_BLUETOOTH, mac.upper())}
            ids.update(device.id for device in devices.async_get_devices(connections=connections))
        found: dict[str, Any] = {"wifi": None, "wifi_entity": None, "uptime": None, "uptime_entity": None}
        entities = er.async_get(self.hass)
        for device_id in ids:
            for entity in er.async_entries_for_device(entities, device_id):
                if entity.domain != "sensor" or entity.platform == BERMUDA_DOMAIN:
                    continue
                state = self.hass.states.get(entity.entity_id)
                if state is None:
                    continue
                kind = entity.device_class or entity.original_device_class
                names = f"{entity.entity_id} {entity.unique_id}".lower()
                if kind == "signal_strength" and found["wifi_entity"] is None:
                    found["wifi_entity"] = entity.entity_id
                    found["wifi"] = _float(state.state)
                elif "uptime" in names and found["uptime_entity"] is None:
                    found["uptime_entity"] = entity.entity_id
                    found["uptime"] = _uptime(state.state, state.attributes.get("unit_of_measurement"))
        return found


def _float(value: str) -> float | None:
    try:
        return float(value)
    except ValueError:
        return None


def _uptime(value: str, unit: str | None) -> float | None:
    """Seconds since the proxy started, from a sensor that counts up or one that gives the start time."""
    if value in (STATE_UNAVAILABLE, STATE_UNKNOWN):
        return None
    if (number := _float(value)) is not None:
        return number * {"ms": 0.001, "min": 60, "h": 3600, "d": 86400}.get(unit or "s", 1)
    if started := dt_util.parse_datetime(value):
        return max(0.0, (dt_util.utcnow() - dt_util.as_utc(started)).total_seconds())
    return None
