# Room Radar

Home Assistant room location made easy, built on [Bermuda](https://github.com/agittins/bermuda).

Room Radar adds a page to the Home Assistant sidebar that shows who is in which room. Bermuda does the tracking, with the Bluetooth proxies you already have. Room Radar adds the parts that make it easy to set up and to look at:

| Page | What it does |
| --- | --- |
| **Live** | A floor plan for each floor with everyone on it, and a list of who is where, with the distance to each proxy. Drag the floors into the order you like. **Show distances** draws, for the person you click, a dashed circle around each proxy or a dashed line from it to them, using every proxy or only those on their floor. **3D** shows the floors on top of each other, and the circles become spheres. |
| **Floor plans** | Upload a picture of a floor, tap two points to set its scale, drag to mark the rooms, and place your proxies. Set how high the rooms and proxies are, and use **Align plans** to line the floors up. |
| **Proxies** | Whether each proxy is online, its Wi-Fi signal and how long it has been running. Home Assistant shows a repair if one stays offline for five minutes. |
| **Calibration** | **Proxy Calibration** is a wizard that measures each proxy with your phone. **Device Calibration** then corrects a phone or watch whose signal is weaker or stronger than that. Both show the old and new values before they save to Bermuda, and both can be undone. |

![The Live page with a made-up house](docs/live.jpg)

## What you need

- Home Assistant 2026.10 or newer
- Bermuda, set up and tracking at least one phone
- Your rooms as areas in Home Assistant, on floors, with each proxy in its area

## Install

1. In HACS, open the menu, choose **Custom repositories**, and add `Si-Hill/ha-room-radar` as an **Integration**.
2. Install **Room Radar** and restart Home Assistant.
3. Go to **Settings → Devices & services → Add integration → Room Radar**.

Then open **Room Radar** in the sidebar. The Live page lists what is left to set up.

## Good to know

- **The room comes from Bermuda** unless a pin or the distances say otherwise, or the floor has only just changed. The spot inside the room is an estimate from the distances. It needs a scale and at least three proxies on that floor, or on any floor once the plans are aligned. Otherwise people are shown in their room, near the closest proxy, with a ring around them.
- **Rooms can be any shape.** Draw them corner by corner, or let Room Radar trace the walls round a spot you tap on your picture, then drag the corners to tidy up. The plans can then be shown without the picture, in a light, dark or blueprint look, with the gaps between rooms drawn as walls and any room in a colour you choose. The 3D view zooms with the mouse wheel.
- **Changing floor has to last.** A proxy just through the ceiling can be as near as one in the room, so the map keeps somebody on their floor until the other floor's proxies have heard them clearly better for 20 seconds, or it has stayed the choice for 90. Bermuda's own sensors still change at once.
- **Each phone gets a room sensor**, such as `sensor.room_radar_alex_phone_room`, with the same room as the page. It says `Away` once the phone has left and is unknown until the phone is first heard after a restart. Its attributes give the floor and how the room was found. Rooms are worked out every 3 seconds, and the sensor is only written when something changes. Hide a phone in Room Radar to leave it without one.
- **The confidence map** under Calibration colours each room around its pins, from red (mixed up with another room) to green (told apart), by checking each pin against all the others. A room needs two pins before it can be checked. Grey means nothing is known there yet. Every phone shares all the pins. Each pin has a number, the same in the list (grouped by room) and on the plans, so that you can find one and delete it.
- **Fine Tune learns from pins.** You tap where a phone really is and record for a minute. Anybody heard the same way is then put in that room, whether or not it has a proxy. It only knows places you have pinned, and moving a proxy retires the pins recorded with it.
- **The pins test themselves.** In a room with two or more pins, each is matched against all the others, and the list shows which read as their own room and a score for each room.
- **Calculate attenuation**, also under Fine Tune, works out from your pins how fast the signal fades in your home and, if you agree, saves it to Bermuda. It needs at least eight pins.
- **A room with no proxy can be shown too**, if it is drawn on the plan. Room Radar puts somebody there when four or more proxies hear them, none closer than 1.5 m, and the spot is clearly inside. It also picks the floor, from whichever fits the distances best, because Bermuda's nearest proxy may be on the other side of the ceiling. It can be wrong, and the list says when it was worked out. Bermuda's own sensors still show Bermuda's room, and Room Radar's room sensors show this one.
- **The spot is an average of the last few readings**, so it trails a few seconds behind somebody who walks around. In another room they show at once, as soon as Bermuda says so.
- **Aligning the plans makes the spot better, not the choice of room.** Proxies on other floors then help to work out the spot, with the height difference taken off. They count for half, because the ceiling weakens their signal. Until the plans are aligned, only proxies on the same floor count. A phone's height is worked out from the distances to four or more proxies, averaged over a few seconds, and taken to be 1 m when that lands below the floor or above the ceiling. It is a rough estimate. Heights assume that there is 30 cm between a ceiling and the floor above.
- **Proxy Calibration is measured with one phone.** Another model can be a few decibels stronger or weaker, which Device Calibration corrects. It sets Bermuda's own "Calibration Ref Power" number on that phone's device. It changes that phone's distance to every proxy by the same share, so it rarely changes the room.
- **Proxy Calibration changes only three of Bermuda's settings**: the reference power, the attenuation and the offset of each proxy. The reference power changes only if you measure every proxy and no phone has its own value yet. Bermuda has no official way for another integration to save these, so Room Radar updates Bermuda's options through Home Assistant, as Bermuda's own settings page does. A future version of Bermuda could change that.
- **Who can see it:** any signed-in user can see the Live and Proxies pages. Only administrators can change anything. The integration's options can limit the whole page to administrators.
- **Your data stays in Home Assistant.** Plans are in the `room_radar` folder of your configuration, and are in its backups. Nothing is loaded from or sent to the internet. Removing the integration deletes the plans and leaves Bermuda as it is.

Room Radar is not affiliated with Bermuda.

## Development

```
pip install pytest-homeassistant-custom-component
pytest
```

The panel is one plain JavaScript file without a build step: `custom_components/room_radar/frontend/room-radar-panel.js`.
