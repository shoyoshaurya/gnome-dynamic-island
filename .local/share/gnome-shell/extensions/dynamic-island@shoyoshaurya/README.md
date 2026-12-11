# Dynamic Island for GNOME Shell

An Apple-inspired fluid, translucent liquid-glass Dynamic Island for GNOME Shell — featuring MPRIS media controls, notifications, quick calendar, system status, wallpaper slideshow, weather, and the **Cubie** app-grid sub-module.

---

## Preview

| Collapsed (media playing) | Expanded (notifications) | Cubie app grid |
|---|---|---|
| ![collapsed](island-images/Screenshot%20From%202026-12-11%2019-36-34.png) | ![expanded](island-images/Screenshot%20From%202026-12-11%2019-36-43.png) | ![cubie](island-images/Screenshot%20From%202026-12-11%2019-37-02.png) |

### Full screenshot gallery

![1](island-images/Screenshot%20From%202026-11-28%2018-51-40.png)
![2](island-images/Screenshot%20From%202026-12-06%2009-39-53.png)
![3](island-images/Screenshot%20From%202026-12-06%2019-16-37.png)
![4](island-images/Screenshot%20From%202026-12-06%2019-16-49.png)
![5](island-images/Screenshot%20From%202026-12-06%2019-16-55.png)
![6](island-images/Screenshot%20From%202026-12-11%2019-36-34.png)
![7](island-images/Screenshot%20From%202026-12-11%2019-36-43.png)
![8](island-images/Screenshot%20From%202026-12-11%2019-36-51.png)
![9](island-images/Screenshot%20From%202026-12-11%2019-36-56.png)
![10](island-images/Screenshot%20From%202026-12-11%2019-37-02.png)
![11](island-images/Screenshot%20From%202026-12-11%2019-37-13.png)
![12](island-images/Screenshot%20From%202026-12-11%2019-37-52.png)
![13](island-images/Screenshot%20From%202026-12-11%2019-38-00.png)
![14](island-images/Screenshot%20From%202026-12-11%2019-38-29.png)

> All screenshots live in [`island-images/`](./island-images).

---

## Features

### Core island
- **Liquid-glass UI** — multi-pass frosted blur with refractive rim, color-matched to your wallpaper
- **Collapsed pill** — clock, battery, and status at a glance; expands on hover or click
- **Expanded card** — tabbed interface cycling through media, notifications, calendar, system status, and wallpaper

### Media (MPRIS)
- Album art with wallpaper tinting, marquee title/artist, progress bar
- Play/pause, previous/next, player switching, live waveform animation

### Notifications
- 3-row notification feed with clear-all and per-item dismiss
- Auto-expand on new notification; optional system-banner replacement

### Calendar & weather
- Upcoming events via Evolution Data Server
- Weather block using the shell clock location

### System status
- Battery, network, CPU, and RAM rows on the System tab
- Collapsed-pill battery icon and percentage

### Wallpaper slideshow
- Rotating desktop background with folder selection, intervals, and tint sampling

### Cubie sub-module (`enable-cubie`)
A small liquid-glass **cube island** that lives beside the main Dynamic Island. It is a separate "key tab" — toggle it on in settings, hover the cube, and it merges into the pill to reveal an **app-grid tab inside the expanded island**:

- Hover cube → droplet-merge animation → expanded island opens the Cubie tab
- Scrollable app grid from `Gio.AppInfo.get_all()`
- Hover-raise app icons, left-click to launch, right-click for context
- Right-click context card: app icon/name, New Window / Close All Windows, per-window previews with minimize/maximize/close

---

## Installation

### From ZIP (GNOME Extensions website)
1. Download `dynamic-island@shoyoshaurya.zip` from the [Releases](https://github.com/shoyoshaurya/gnome-dynamic-island/releases) page.
2. Open **Extensions** (Extension Manager) → **Install extension file** → select the ZIP.
3. Enable the extension and reload GNOME Shell (Alt+F2 → `r` → Enter, or log out/in).

### From source
```bash
git clone https://github.com/shoyoshaurya/gnome-dynamic-island.git
cd gnome-dynamic-island
# Copy to your extensions folder:
cp -r . ~/.local/share/gnome-shell/extensions/dynamic-island@shoyoshaurya/
# Then enable via Extension Manager and reload the shell.
```

---

## Settings

Open **Extension Settings → Dynamic Island**. Key toggles:

| Setting | What it does |
|---|---|
| **Enable Cubie** | Shows the cube key-tab beside the island; hover to open the app-grid tab |
| Island transparency / Glass darkness / Blur strength | Fine-tune the liquid-glass look |
| Expand on hover / Scroll to switch tabs | Island interaction behavior |
| Auto-hide top panel | Keep the panel hidden; it pops up at the top edge |
| Notification auto-collapse | Seconds the island stays open after a notification |
| Content size / Tab animation | Visual tuning |

---

## Requirements

- **GNOME Shell 45–51** (Wayland & X11)
- Python 3 (for gschema compilation, if building from source)
- `glib-compile-schemas` (included in `glib-2.0` / `glib2`)

---

## Project structure

```
dynamic-island@shoyoshaurya/
├── extension.js          # Main extension logic (includes Cubie sub-module)
├── prefs.js              # Extension settings UI
├── stylesheet.css        # Island styles
├── metadata.json         # Extension metadata
├── cubie.js              # Cubie cube island logic
├── cubie-art.js          # Cubie artwork helpers
├── pill-animations.js    # Pill expand/collapse animations
├── tab-transitions.js    # Tab switch transitions
├── schemas/              # GSettings schema
│   └── org.gnome.shell.extensions.dynamic-island.gschema.xml
├── src/
│   └── rounded_blur.js   # Rounded blur effect (liquid glass)
└── island-images/        # Screenshots for GitHub / Extensions website
```

---

## License

MIT License. See [`LICENSE`](LICENSE) if present.

---

Built for GNOME Shell · Dynamic Island brings the Mac experience to your Linux desktop.