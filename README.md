# Hardware Panel Controller

A circular, frameless desktop control panel built with Electron. It floats on your desktop as a round "puck": no window chrome, no rectangle. You move it by pulling on a gooey drag bubble that grows out of the rim when your cursor gets close.

> **Status: prototype (v0.1.0).** The UI is fully interactive, but the hardware controls are placeholders. Nothing talks to a real device yet.

<p align="center">
  <img src="docs/images/panel-light.png" width="48%" alt="Panel in light mode" />
  <img src="docs/images/panel-dark.png" width="48%" alt="Panel in dark mode" />
</p>

## Features

- **Truly round window.** A transparent, frameless Electron window. Clicks outside the panel and its drag ring pass straight through to whatever is behind it.
- **Gooey drag bubble.** Move the cursor near the rim and a bubble forms under it, joined to the panel by a liquid "metaball" bridge. Grab it to drag the panel; the panel follows with a slight viscous lag.
- **Rotary master dial.** Drag up/down, scroll, or use the keyboard. Optional detents snap the value in steps.
- **Six radial buttons.** MODE, BANK, SYNC, MUTE, GLOW and MACRO, each with a status LED.
- **Settings menu.** Light/dark theme, macOS- or Windows-style window controls, drag-bubble reach, and detents on/off.
- **Remembers everything.** Theme, control values and window position persist between launches.
- **Keyboard accessible.** Every control is reachable with Tab, the dial responds to arrow keys / Page Up / Page Down / Home / End, and Esc closes Settings.

<p align="center">
  <img src="docs/images/drag-bubble.png" width="48%" alt="The drag bubble pulled out from the rim" />
  <img src="docs/images/settings.png" width="48%" alt="The circular settings menu" />
</p>

## Getting started

Requires [Node.js](https://nodejs.org/) 18 or newer.

```bash
git clone https://github.com/<your-username>/hardware-panel-ui.git
cd hardware-panel-ui
npm install
npm start
```

You can also open `index.html` directly in a browser. In that case the app runs in **preview mode** on a simulated desktop, so you can work on the UI without launching Electron.

### Building an installer (Windows)

```bash
npm run dist
```

This produces `dist/Hardware Panel Controller Setup 0.1.0.exe` (NSIS installer) and an unpacked build in `dist/win-unpacked/`.

## Using it

| Action | How |
| --- | --- |
| Move the panel | Bring the cursor near the rim until the bubble appears, then drag it |
| Adjust MASTER | Drag the dial up/down, scroll over it, or Tab to it and use the arrow keys |
| Change a setting | Click the gear next to the status pill |
| Expand / shrink | Green dot (macOS style) or the square button (Windows style) |
| Minimize / close | Yellow / red dots, or the Windows-style buttons |

## How it works

| File | Role |
| --- | --- |
| `main.js` | Electron main process: window creation, click-through hit testing, saving the window position |
| `preload.js` | Exposes a small `electronAPI` bridge to the page (context isolation on, Node integration off) |
| `index.html` | Panel markup, including the SVG "goo" layer |
| `styles.css` | Light and dark themes (CSS custom properties) and all component styles |
| `app.js` | Animation loop, drag physics, dial, buttons, settings and persistence |

### The gooey bubble

The panel body, the drag bubble and a bridge shape between them are drawn into one SVG group with a "goo" filter: a Gaussian blur followed by a color matrix that sharply raises alpha contrast. Shapes that overlap after blurring fuse into one smooth blob. The bridge is a quad between the tangent points of the two circles, so the connection stretches and thins as you pull away. The bubble's radius is driven by a damped spring, so it pops in and dissolves instead of snapping.

### Click-through on a round window

Operating systems only know rectangular windows, so the 560×560 window is mostly transparent. The main process polls the cursor position about 60 times per second and calls `setIgnoreMouseEvents(true, { forward: true })` whenever the cursor is outside the panel radius plus the drag reach. In that state clicks fall through to the app behind, while mouse-move events are still forwarded so the bubble can react.

### Dragging the OS window

During a drag, the page computes a target window position from screen-space mouse deltas, eases toward it each frame, and sends it to the main process, which moves the window with `setBounds`. Using `setBounds` instead of `setPosition` keeps the size fixed; Electron otherwise lets the window slowly grow under fractional display scaling such as 125% or 150%.

### Windows quirk: the white title bar

After a minimize/restore, Windows paints a white title bar into a transparent frameless window the next time it loses focus. The app works around this by nudging the window size by 1px and back on every `blur`, which forces a clean repaint. Setting `thickFrame: false` **does not** fix this; it makes the bar appear even without a minimize.

## Saved state

- UI state (theme, control values, dial, settings) is stored in `localStorage` under `hardware-panel-state-v1`.
- Window position is stored in `window-state.json` in Electron's `userData` folder (for example `%APPDATA%\hardware-panel-ui` when running with `npm start`). If the saved position is off-screen, for example after a monitor is unplugged, the window opens at the default position instead.

## Limitations and roadmap

- [ ] Hook the controls up to real hardware (e.g. WebHID, serial or MIDI). "HW: USB-HID" is currently simulated.
- [ ] Tested on Windows 11 only. macOS and Linux transparency and click-through are untested.
- [ ] No tray icon, so a minimized panel is restored from the taskbar.
- [ ] Add a Content-Security-Policy for packaged builds.
