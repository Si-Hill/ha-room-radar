"""Uploading and serving the floor plan pictures."""

from __future__ import annotations

from http import HTTPStatus
from pathlib import Path
from uuid import uuid4

from aiohttp import web

from homeassistant.components.http import KEY_HASS, KEY_HASS_USER, HomeAssistantView
from homeassistant.exceptions import Unauthorized
from homeassistant.helpers import floor_registry as fr

from .const import DOMAIN, MAX_IMAGE_BYTES, NO_FLOOR
from .manager import RoomRadar, image_dir


def image_type(data: bytes) -> tuple[str, str] | None:
    """The file ending and content type of a picture, from its first bytes. SVG is refused: it can hold scripts."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png", "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg", "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp", "image/webp"
    return None


def _write(folder: Path, name: str, data: bytes) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / name).write_bytes(data)


class PlanImageView(HomeAssistantView):
    """The picture of one floor. Any signed-in user can see it, administrators can replace it."""

    url = f"/api/{DOMAIN}/plan/{{floor_id}}"
    name = f"api:{DOMAIN}:plan"

    async def get(self, request: web.Request, floor_id: str) -> web.StreamResponse:
        hass = request.app[KEY_HASS]
        radar: RoomRadar | None = hass.data.get(DOMAIN, {}).get("radar")
        plan = radar.data["plans"].get(floor_id) if radar else None
        if plan is None:
            return web.Response(status=HTTPStatus.NOT_FOUND)
        path = image_dir(hass) / plan["image"]
        if not await hass.async_add_executor_job(path.is_file):
            return web.Response(status=HTTPStatus.NOT_FOUND)
        return web.FileResponse(
            path,
            headers={
                "Content-Type": plan["content_type"],
                "Cache-Control": "private, no-cache",
                "X-Content-Type-Options": "nosniff",
            },
        )

    async def post(self, request: web.Request, floor_id: str) -> web.Response:
        if not request[KEY_HASS_USER].is_admin:
            raise Unauthorized
        hass = request.app[KEY_HASS]
        radar: RoomRadar | None = hass.data.get(DOMAIN, {}).get("radar")
        if radar is None:
            return self.json_message("Room Radar is not running", HTTPStatus.SERVICE_UNAVAILABLE)
        if floor_id != NO_FLOOR and fr.async_get(hass).async_get_floor(floor_id) is None:
            return self.json_message("There is no such floor", HTTPStatus.NOT_FOUND)
        try:
            width, height = int(request.query["width"]), int(request.query["height"])
        except (KeyError, ValueError):
            width = height = 0
        if not (0 < width <= 20000 and 0 < height <= 20000):
            return self.json_message("The size of the picture is missing", HTTPStatus.BAD_REQUEST)
        data = bytearray()
        async for chunk in request.content.iter_chunked(65536):
            data += chunk
            if len(data) > MAX_IMAGE_BYTES:
                return self.json_message("The picture is larger than 10 MB", HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        kind = image_type(bytes(data[:16]))
        if kind is None:
            return self.json_message("Use a PNG, JPEG or WebP picture", HTTPStatus.UNSUPPORTED_MEDIA_TYPE)

        # The name is ours, never the floor's or the uploaded file's, so it can't point outside the folder.
        name = f"{uuid4().hex}.{kind[0]}"
        folder = image_dir(hass)
        await hass.async_add_executor_job(_write, folder, name, bytes(data))
        old = radar.data["plans"].get(floor_id)
        plan = {
            "image": name,
            "content_type": kind[1],
            "width": width,
            "height": height,
            "metres_per_px": None,
            "rooms": [],
            "proxies": {},
        }
        if old:
            # A new picture of the same floor: keep the rooms, proxies and scale, stretched to the new size.
            sx, sy = width / old["width"], height / old["height"]
            plan["rooms"] = [{**r, "points": [[x * sx, y * sy] for x, y in r["points"]]} for r in old["rooms"]]
            plan["proxies"] = {p: {**s, "x": s["x"] * sx, "y": s["y"] * sy} for p, s in old["proxies"].items()}
            if "room_height" in old:
                plan["room_height"] = old["room_height"]
            if old.get("metres_per_px"):
                plan["metres_per_px"] = old["metres_per_px"] / sx
        radar.data["plans"][floor_id] = plan
        await radar.async_save()
        if old:
            await hass.async_add_executor_job(lambda: (folder / old["image"]).unlink(missing_ok=True))
        return self.json(plan)
