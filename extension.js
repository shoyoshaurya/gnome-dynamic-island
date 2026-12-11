/**
 * Dynamic Island for GNOME Shell 50
 * UUID: dynamic-island@shoyoshaurya
 *
 * Supported: GNOME Shell 45, 46, 47, 48, 49, and 50 (Wayland & X11).
 * Features: High-performance multi-player MPRIS (Spotify Web, Chrome, Firefox, Native),
 * Liquid Glassmorphic Pill UI, Rich Status Monitor, Auto Hover Expand & Hover Tab Switching,
 * live notification feed, and a quick calendar/clock view.
 */

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import GdkPixbuf from 'gi://GdkPixbuf';
import RoundedBlurEffect from './src/rounded_blur.js';
import { TabAnimator, TAB_STYLES } from './tab-transitions.js';
import { PillAnimations } from './pill-animations.js';
import { Cubie as ArtCubie } from './cubie.js';
// Cubie sub-module is inlined below (class Cubie) so it reloads together with
// the extension; no separate cubie/ module is imported at runtime.

// St.BoxLayout lost its `vertical` property in newer St (GNOME 51+). Build a
// BoxLayout with an explicit Clutter.BoxLayout orientation so the same call
// sites work across Shell versions.
function makeBox(params = {}) {
    const { vertical, ...rest } = params;
    const box = new St.BoxLayout(rest);
    try {
        box.layout_manager = new Clutter.BoxLayout({
            orientation: vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
        });
    } catch (e) {}
    return box;
}

// Expanded media page geometry (logical px, before content-scale).
const MEDIA_ART_MIN = 84;       // cover grows with the island, within these bounds
const MEDIA_ART_MAX = 112;
const MEDIA_TOP_PAD = 4;        // gap above the cover
const MEDIA_PROGRESS_H = 20;    // progress row height
const MEDIA_PAD_L = 5;          // symmetric insets: 12+5 left == 8+9 right
const MEDIA_PAD_R = 9;
const MEDIA_TS_W = 34;          // fixed width of the two timestamps
const NOTIF_FOOTER_H = 20;      // compact footer: dashes + Clear
const NOTIF_LIST_H = 190;       // island height while the 3-row list is open
const MEDIA_ROW_SPACING = 8;    // must match .dynamic-island-progress-row spacing
const MEDIA_GAP = 10;           // cover -> text/controls column
const MEDIA_TITLE_H = 21;       // fixed marquee line heights
const MEDIA_ARTIST_H = 17;
const MARQUEE_GAP = 40;         // blank run between the two looped copies
const MARQUEE_SPEED = 40;       // px per second
const MARQUEE_PAUSE_MS = 1500;  // rest before the first scroll

// Backdrop frost lives on the dedicated .dynamic-island-blur-layer child
// (see _buildIslandUI / _layoutBlurLayer). RoundedBlurEffect captures the
// stage backdrop, blurs it and masks it to the pill's rounded corners itself
// (see src/rounded_blur.js); the layer stays full-bleed and the glass tint is
// applied inside the effect's shader so it follows the rounded mask exactly.
const MPRIS_PLAYER_IFACE = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Play"/>
    <method name="Pause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Stop"/>
    <method name="Seek">
      <arg type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg type="o" direction="in"/>
      <arg type="x" direction="in"/>
    </method>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="CanControl" type="b" access="read"/>
    <signal name="Seeked">
      <arg type="x" name="Position"/>
    </signal>
  </interface>
</node>`;

// Frost geometry lives on the .dynamic-island-blur-layer child (see
// _buildIslandUI / _layoutBlurLayer). RoundedBlurEffect blurs the captured
// backdrop and applies a rounded alpha mask matching _pillCornerRadius(), so
// the frost follows the pill's curve without insetting the layer.

export default class DynamicIslandExtension extends Extension {
    enable() {
        // User preferences. Never modified here except by explicit UI
        // actions (interval button); disable() never resets them, so data
        // survives disable/enable and is only gone on uninstall.
        try {
            this._settings = this.getSettings();
        } catch (e) {
            this._settings = null;
        }
        this._settingsChangedId = null;
        if (this._settings) {
            try {
                this._settingsChangedId = this._settings.connect(
                    'changed', (_s, key) => this._onSettingsChanged(key));
            } catch (e) {
                this._settingsChangedId = null;
            }
        }

        this._isExpanded = false;
        this._activeTab = 'media';
        this._animToken = 0;
        this._timers = [];
        this._dbusSignalIds = [];
        this._players = new Map();
        this._activePlayerBus = null;
        this._lastCpuTotal = 0;
        this._lastCpuIdle = 0;
        this._lastNetBytes = 0;
        this._lastNetStamp = 0;
        this._leaveDebounceTimeout = null;
        this._wallpaperRescanId = null;
        this._weatherTimerId = null;
        this._currentArtUrl = undefined;
        this._currentMiniArtUrl = undefined;
        this._notifications = [];
        this._notifSourceIds = new Map();
        this._appAccents = new Map();
        this._bannerSettings = null;
        this._bannersHiddenByUs = false;
        this._prevShowBanners = true;
        this._fileReadCancellable = new Gio.Cancellable();
        // {actor, id} pairs for every signal connected on our own actors -
        // destroy() would clean these up too, but EGO-L-003 wants every
        // connection explicitly tracked and disconnected regardless.
        this._actorSignalIds = [];

        this._wallpaperFiles = [];
        this._wallpaperScanResults = [];
        this._wallpaperScanPending = 0;
        this._wallpaperScanGen = 0;
        this._wallpaperIndex = 0;
        this._wallpaperPlaying = false;
        this._wallpaperTimer = null;
        this._wallpaperIntervalIdx = 1;
        this._lastWallpaperThumbPath = null;
        this._wallpaperTint = null;
        this._wallpaperAvg = null;
        this._lastTintPath = null;
        this._bgTint = null;
        this._tintGen = 0;
        this._bgGen = 0;
        this._bgSampleTimerId = null;
        this._bgFocusId = null;
        this._bgFocusObj = null;
        this._screenshotTool = undefined;
        this._GdkMod = null;
        this._blurLayer = null;
        this._wallpaperFreePix = null;
        this._artFreePix = null;
        this._lastScrollCycle = 0;
        this._lastNotifTime = 0;
        this._lastMediaPlayTime = 0;
        this._lastWallpaperPlayTime = 0;
        this._lastFillWidth = -1;
        this._lastElapsedSec = -1;
        this._dragHidden = false;
        this._dragStart = null;
        this._dragTracking = false;
        this._dragThreshold = 12;
        this._notifCollapseTimer = null;
        // Panel auto-hide state (see the "Panel auto-hide" section).
        this._panelBox = null;
        this._panelHidden = false;
        this._panelAnimating = false;
        this._panelPollId = null;
        this._focusChangeId = null;
        this._displayFocusId = null;
        this._workspaceChangedId = null;
        this._overviewShowingId = null;
        this._stageKeyFocusId = null;
        this._stageMotionId = null;

        this._mediaState = {
            hasPlayer: false,
            playerBusName: null,
            status: 'Stopped',
            title: 'No media active',
            artist: '',
            artUrl: null,
            length: 0,
            position: 0,
            positionStamp: 0,
            stalled: false,
            positionSupported: false,
        };
        this._posPollTick = 0;

        // Hide GNOME default center dateMenu / center box to avoid overlapping text
        try {
            if (Main.panel) {
                if (Main.panel.statusArea && Main.panel.statusArea.dateMenu) {
                    this._dateMenu = Main.panel.statusArea.dateMenu;
                    if (this._dateMenu.container) {
                        this._dateMenu.container.hide();
                    } else {
                        this._dateMenu.hide();
                    }
                }
                if (Main.panel._centerBox) {
                    Main.panel._centerBox.hide();
                }
            }
        } catch (e) {}

        this._buildIslandUI();
        this._initMediaManager();
        this._initSystemMonitor();
        this._initStatusMonitors();
        this._initNotificationManager();
        this._applyBannerPolicy();
        this._initWallpaperManager();
        this._initWeatherMonitor();
        this._initBatteryMonitor();
        this._initCalendarEvents();
        this._restartBgSampler();
        this._loadGdkModule();
        this._applyAppearance();
        this._applyTabVisibility();
        this._relayout();

        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
            this._relayout();
        });

        // Cubie sub-module (gated by the enable-cubie setting).
        this._cubie = new Cubie(this);
        try {
            if (this._settings && this._settings.get_boolean('enable-cubie'))
                this._cubie.enable();
        } catch (e) { console.error('Cubie enable failed', e); }
        this._applyDashPolicy();
        this._initAnimations();
        try {
            // The overview interrupts the island's animations: close it first,
            // and snap it back to the pill afterwards if anything was cut short.
            this._ovShowingId = Main.overview.connect('showing', () => {
                if (this._isExpanded) this.collapse();
            });
            this._ovHiddenId = Main.overview.connect('hidden', () => {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                    this._settleIsland();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {}
    }

    // Optional: hide GNOME's overview dash (the Cubie then acts as the dash).
    // Guarded with has_key so an old compiled schema can never crash the shell.
    _applyDashPolicy() {
        try {
            if (!this._settings || !this._settings.settings_schema.has_key('hide-dash')) return;
            const dash = Main.overview && Main.overview.dash;
            if (!dash) return;
            if (this._settings.get_boolean('hide-dash')) {
                if (!this._dashState) this._dashState = { visible: dash.visible };
                dash.hide();
                dash.set_height(0);
                this._hideDocks(true);
                if (!this._dashVisId) {
                    this._dashVisId = dash.connect('notify::visible', () => {
                        if (this._dashState && dash.visible) dash.hide();
                    });
                }
            } else {
                this._restoreDash();
            }
        } catch (e) { console.error('Dash policy failed', e); }
    }

    _dockActors() {
        const out = [];
        try {
            for (const a of Main.layoutManager.uiGroup.get_children()) {
                const n = (a.name || '').toLowerCase();
                if (n.includes('dashtodock') || n.includes('ubuntu-dock') || n.includes('ubuntudock')) out.push(a);
            }
        } catch (e) {}
        return out;
    }

    // Hides every dock actor found (and keeps them hidden / catches late ones).
    _hideDocks(hide) {
        if (!this._hiddenDocks) this._hiddenDocks = new Map();
        if (hide) {
            this._dockHide = true;
            for (const a of this._dockActors()) {
                if (!this._hiddenDocks.has(a)) {
                    const id = a.connect('notify::visible', () => { if (this._dockHide && a.visible) a.hide(); });
                    this._hiddenDocks.set(a, { visible: a.visible, id });
                }
                if (a.visible) a.hide();
            }
            if (!this._dockScanId) {
                this._dockScanId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                    if (!this._dockHide) { this._dockScanId = 0; return GLib.SOURCE_REMOVE; }
                    this._hideDocks(true);
                    return GLib.SOURCE_CONTINUE;
                });
            }
        } else {
            this._dockHide = false;
            if (this._dockScanId) { try { GLib.source_remove(this._dockScanId); } catch (e) {} this._dockScanId = 0; }
            for (const [a, st] of this._hiddenDocks) {
                try { a.disconnect(st.id); } catch (e) {}
                try { if (st.visible) a.show(); } catch (e) {}
            }
            this._hiddenDocks.clear();
        }
    }

    _restoreDash() {
        this._hideDocks(false);
        try {
            const dash = Main.overview && Main.overview.dash;
            if (dash && this._dashVisId) dash.disconnect(this._dashVisId);
            this._dashVisId = 0;
            if (dash && this._dashState) {
                dash.set_height(-1);
                if (this._dashState.visible) dash.show();
            }
        } catch (e) {}
        this._dashState = null;
    }

    disable() {
        try { if (this._pillAnim) this._pillAnim.destroy(); } catch (e) {}
        try { if (this._tabAnimator) this._tabAnimator.destroy(); } catch (e) {}
        this._pillAnim = null;
        this._tabAnimator = null;
        if (this._sizeCheckId) { try { GLib.source_remove(this._sizeCheckId); } catch (e) {} this._sizeCheckId = 0; }
        for (const k of ['_ovShowingId', '_ovHiddenId']) {
            if (this[k]) { try { Main.overview.disconnect(this[k]); } catch (e) {} this[k] = 0; }
        }
        this._stopHoverWatch();
        this._restoreDash();
        if (this._cubie) {
            try { this._cubie.disable(); } catch (e) {}
            this._cubie = null;
        }
        // Restore GNOME default center dateMenu / center box
        try {
            if (this._dateMenu) {
                if (this._dateMenu.container) {
                    this._dateMenu.container.show();
                } else {
                    this._dateMenu.show();
                }
            }
            if (Main.panel && Main.panel._centerBox) {
                Main.panel._centerBox.show();
            }
        } catch (e) {}
        this._dateMenu = null;

        // Settings watch goes first: no live-apply may run past this point.
        // The dconf data itself is intentionally left untouched - disabling
        // only stops the island and its backend; user data is removed solely
        // by uninstalling the extension.
        if (this._settingsChangedId && this._settings) {
            try { this._settings.disconnect(this._settingsChangedId); } catch (e) {}
        }
        this._settingsChangedId = null;
        this._settings = null;

        if (this._leaveDebounceTimeout) {
            GLib.source_remove(this._leaveDebounceTimeout);
            this._leaveDebounceTimeout = null;
        }
        this._clearNotifCollapse();
        this._notifCleanup();
        if (this._wallpaperRescanId) {
            try { GLib.source_remove(this._wallpaperRescanId); } catch (e) {}
            this._wallpaperRescanId = null;
        }
        for (const t of this._timers) {
            try {
                if (t) GLib.source_remove(t);
            } catch (e) {}
        }
        this._timers = [];
        this._weatherTimerId = null;

        // Cancels any in-flight async /proc file reads so their callbacks
        // don't touch UI after this point (see _updateSystemStats/
        // _updateNetworkStatus).
        if (this._fileReadCancellable) {
            this._fileReadCancellable.cancel();
            this._fileReadCancellable = null;
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }

        // global.stage is a persistent singleton we don't own - must be
        // explicitly disconnected, unlike our own actors which clean up
        // their own signal handlers on destroy().
        if (this._stageClickId) {
            try { global.stage.disconnect(this._stageClickId); } catch (e) {}
            this._stageClickId = null;
        }
        if (this._stageFocusId) {
            try { global.stage.disconnect(this._stageFocusId); } catch (e) {}
            this._stageFocusId = null;
        }
        this._disconnectReveals();
        if (this._displayFocusId) {
            try { global.display.disconnect(this._displayFocusId); } catch (e) {}
            this._displayFocusId = null;
        }
        if (this._workspaceChangedId) {
            try { global.workspace_manager.disconnect(this._workspaceChangedId); } catch (e) {}
            this._workspaceChangedId = null;
        }
        if (this._overviewShowingId) {
            try { Main.overview.disconnect(this._overviewShowingId); } catch (e) {}
            this._overviewShowingId = null;
        }
        if (this._stageKeyFocusId) {
            try { global.stage.disconnect(this._stageKeyFocusId); } catch (e) {}
            this._stageKeyFocusId = null;
        }
        if (this._stageMotionId) {
            try { global.stage.disconnect(this._stageMotionId); } catch (e) {}
            this._stageMotionId = null;
        }

        // Restore the top panel (strut + position) if auto-hide was active.
        this._stopPanelAutoHide();

        for (const sigId of this._dbusSignalIds) {
            try {
                if (sigId) Gio.DBus.session.signal_unsubscribe(sigId);
            } catch (e) {}
        }
        this._dbusSignalIds = [];

        for (const [busName, p] of this._players.entries()) {
            if (p.trackPollId) {
                try { GLib.source_remove(p.trackPollId); } catch (e) {}
                p.trackPollId = null;
            }
            if (p.propId && p.proxy) {
                try { p.proxy.disconnect(p.propId); } catch (e) {}
            }
            if (p.seekedId && p.proxy) {
                try { p.proxy.disconnectSignal(p.seekedId); } catch (e) {}
            }
        }
        this._players.clear();

        if (this._netMonitorSignalId && this._networkMonitor) {
            try { this._networkMonitor.disconnect(this._netMonitorSignalId); } catch (e) {}
        }
        this._netMonitorSignalId = null;
        this._networkMonitor = null;

        if (this._batteryPropId && this._batteryProxy) {
            try { this._batteryProxy.disconnect(this._batteryPropId); } catch (e) {}
        }
        this._batteryPropId = null;
        this._batteryProxy = null;

        try {
            if (this._sourceAddedId && Main.messageTray) {
                Main.messageTray.disconnect(this._sourceAddedId);
            }
        } catch (e) {}
        this._sourceAddedId = null;

        for (const [source, ids] of this._notifSourceIds.entries()) {
            try {
                if (ids.notifId) source.disconnect(ids.notifId);
                if (ids.bannerId) source.disconnect(ids.bannerId);
                if (ids.destroyId) source.disconnect(ids.destroyId);
            } catch (e) {}
        }
        this._notifSourceIds.clear();
        this._notifications = [];
        this._appAccents = null;

        // The extension no longer touches the global 'show-banners' (DND) key,
        // so there is nothing to restore here. Leaving the user's DND setting
        // exactly as they had it is the correct behaviour.
        this._bannersHiddenByUs = false;
        this._bannerSettings = null;

        if (this._weatherUpdatedId && this._weatherInfo) {
            try { this._weatherInfo.disconnect(this._weatherUpdatedId); } catch (e) {}
        }
        this._weatherUpdatedId = null;
        this._weatherInfo = null;
        if (this._weatherSettingsChangedId && this._weatherSettings) {
            try { this._weatherSettings.disconnect(this._weatherSettingsChangedId); } catch (e) {}
        }
        this._weatherSettingsChangedId = null;
        this._weatherSettings = null;
        this._calendarEvents = null;

        this._waveAnimating = false;
        this._miniWaveBars = [];

        // Explicitly disconnect every tracked signal on our own actors
        // before destroying them (destroy() would also invalidate these,
        // but EGO-L-003 wants an explicit disconnect regardless).
        //
        // Prune first: the companion `destroy` listeners normally keep this
        // list free of dead actors, but pruning here is a cheap safety net
        // and guarantees we never touch a destroyed actor below.
        this._pruneDeadActorSignals();
        for (const entry of this._actorSignalIds) {
            if (entry.dead) continue;
            try {
                if (entry.destroyId !== undefined && entry.destroyId !== null) {
                    entry.actor.disconnect(entry.destroyId);
                }
            } catch (e) {}
            try {
                entry.actor.disconnect(entry.id);
            } catch (e) {}
        }
        this._actorSignalIds = [];

        if (this._islandActor) {
            // Effects now live on the dedicated _blurLayer child, not on the
            // root. Remove them from the correct actor (guarded, since the
            // layer may already be gone). Destroying the root below takes the
            // layer with it, so this is belt-and-braces cleanup.
            const effectHost = this._blurLayer || this._islandActor;
            if (this._blurEffect) {
                try { effectHost.remove_effect(this._blurEffect); } catch (e) {}
            }
            this._blurEffect = null;
            this._blurLayer = null;
            // Each step guarded: a throw in removeChrome must never skip
            // the destroy, or the actor would leak past disable.
            try { Main.layoutManager.removeChrome(this._islandActor); } catch (e) {}
            try { this._islandActor.destroy(); } catch (e) {}
            this._islandActor = null;
        }

        // destroy() cascades to every descendant actor above, but the JS
        // wrapper references on `this` would otherwise dangle - null every
        // owned actor/widget field so nothing can accidentally touch a
        // destroyed object if some stray callback still fires.
        this._blurEffect = null;
        this._rootBox = null;
        this._collapsedBox = null;
        this._collapsedIdleRow = null;
        this._collapsedLabel = null;
        this._idleBatteryBox = null;
        this._idleBatteryIcon = null;
        this._idleBatteryLabel = null;
        this._playingBatteryBox = null;
        this._playingBatteryIcon = null;
        this._playingBatteryLabel = null;
        this._collapsedPlayingRow = null;
        this._miniArtBox = null;
        this._miniArtIcon = null;
        this._miniTitleLabel = null;
        this._miniWaveIndicator = null;
        this._expandedBox = null;
        this._pagesContainer = null;
        this._mediaPage = null;
        this._albumArtBox = null;
        this._artIcon = null;
        this._artFreeArea = null;
        this._artFreePix = null;
        this._GdkMod = null;
        for (const m of [this._titleMarquee, this._artistMarquee]) {
            if (m) m.gen++;
        }
        this._titleMarquee = null;
        this._artistMarquee = null;
        this._mediaRight = null;
        this._mediaControlsRow = null;
        this._expTitleLabel = null;
        this._expArtistLabel = null;
        this._prevBtn = null;
        this._playBtn = null;
        this._nextBtn = null;
        this._elapsedLabel = null;
        this._durationLabel = null;
        this._progressHitArea = null;
        this._progressBarBg = null;
        this._progressTrackInner = null;
        this._progressBarFill = null;
        this._progressThumb = null;
        this._notifPage = null;
        this._notifScroll = null;
        this._notifListBox = null;
        this._notifClearBtn = null;
        this._notifClearLabel = null;
        this._notifArrow = null;
        this._notifArrowIcon = null;
        this._notifRailClear = null;
        this._notifScrollbar = null;
        this._notifThumb = null;
        this._notifStack = null;
        this._notifCompactBox = null;
        this._notifFooter = null;
        this._notifDashes = null;
        this._notifRows = [];
        this._desktopNotifSettings = null;
        this._calendarPage = null;
        this._calDayLabel = null;
        this._calTimeLabel = null;
        this._calNoteLabel = null;
        this._weatherBtn = null;
        this._weatherIcon = null;
        this._weatherTempLabel = null;
        this._weatherCondLabel = null;
        this._systemPage = null;
        this._wallpaperPage = null;
        this._wallpaperThumbBox = null;
        this._wallpaperIcon = null;
        this._wallpaperFreeArea = null;
        this._wallpaperFreePix = null;
        this._wallpaperTitleLabel = null;
        this._wallpaperSlideLabel = null;
        this._wallpaperNameLabel = null;
        this._wallpaperIntervalBtn = null;
        this._wallpaperFolderLabel = null;
        this._lastWallpaperThumbPath = null;
        this._wallpaperTint = null;
        this._wallpaperAvg = null;
        this._lastTintPath = null;
        this._bgTint = null;
        this._tintGen = 0;
        this._bgGen = 0;
        this._screenshotTool = undefined;
        if (this._bgFocusId && this._bgFocusObj) {
            try { this._bgFocusObj.disconnect(this._bgFocusId); } catch (e) {}
        }
        this._bgFocusId = null;
        this._bgFocusObj = null;
        this._bgSampleTimerId = null;
        try {
            Gio.File.new_for_path(
                GLib.build_filenamev([GLib.get_tmp_dir(), 'dynamic-island-bg-sample.png'])
            ).delete(null);
        } catch (e) {}
        this._wallpaperPrevBtn = null;
        this._wallpaperPlayBtn = null;
        this._wallpaperNextBtn = null;
        this._wallpaperSettings = null;
        this._wallpaperFiles = [];
        this._wallpaperScanResults = [];
        this._wallpaperScanPending = 0;
        this._wallpaperScanGen = 0;
        this._wallpaperIndex = 0;
        this._wallpaperPlaying = false;
        this._wallpaperTimer = null;
        this._wallpaperIntervalIdx = 1;
        this._activePlayerBus = null;
        this._lastScrollCycle = 0;
        this._lastNotifTime = 0;
        this._lastMediaPlayTime = 0;
        this._lastWallpaperPlayTime = 0;
        this._lastFillWidth = -1;
        this._lastElapsedSec = -1;
        this._currentArtUrl = undefined;
        this._currentMiniArtUrl = undefined;
        for (const key of ['network', 'cpu', 'ram', 'battery']) {
            this[`_status_${key}_dot`] = null;
            this[`_status_${key}_value`] = null;
        }
    }

    // Connects a signal on one of our own actors and records {actor, id} so
    // disable() can explicitly disconnect it (see _actorSignalIds above).
    //
    // Every entry also gets a companion `destroy` listener that drops the
    // entry from the list when the actor is destroyed. This is what actually
    // keeps the list bounded: notification rows and status rows are rebuilt
    // with destroy_all_children + recreate, and without this the array grew
    // forever with ids for already-destroyed actors. disable() then walked
    // those stale ids and threw "already disposed" / "no handler with id"
    // for each one - the storm that used to flood the log on every disable.
    _trackSignal(actor, signalName, callback) {
        // Keep the list bounded: notification rows and status rows are
        // rebuilt frequently, and each rebuild marks the old actors' entries
        // dead. Sweeping here (safe - we're not iterating the list) stops
        // the array from growing without limit over a long session.
        this._pruneDeadActorSignals();
        const id = actor.connect(signalName, callback);
        const entry = { actor, id, dead: false };
        this._actorSignalIds.push(entry);
        try {
            entry.destroyId = actor.connect('destroy', () => {
                // Mark dead rather than splicing immediately: this can fire
                // mid-iteration during disable() or during a
                // destroy_all_children rebuild. _pruneDeadActorSignals()
                // sweeps marked entries at a safe point.
                entry.dead = true;
            });
        } catch (e) {}
        return id;
    }

    // Drops any recorded connection whose actor has been destroyed. Normally
    // the companion `destroy` listener already marked it; this is a belt-and-
    // braces sweep for entries that somehow missed it.
    _pruneDeadActorSignals() {
        if (!this._actorSignalIds || this._actorSignalIds.length === 0) return;
        this._actorSignalIds = this._actorSignalIds.filter(e => !e.dead);
    }

    // ==================== Settings ====================

    _onSettingsChanged(key) {
        if (!this._islandActor || !this._settings) return;
        if (/^anim-/.test(key) || key === 'cubie-engine' || key === 'cubie-side' || key === 'tab-animation' || key === 'animations-enabled') {
            this._applyAnimSettings();
        }
        switch (key) {
            case 'cubie-mode':
                try { this._cubie?.refreshMode(); } catch (e) {}
                break;
            case 'hide-dash':
                this._applyDashPolicy();
                break;
            case 'enable-cubie':
                if (!this._cubie) this._cubie = new Cubie(this);
                try {
                    if (this._settings.get_boolean('enable-cubie')) this._cubie.enable();
                    else this._cubie.disable();
                } catch (e) { console.error('Cubie toggle failed', e); }
                break;
            case 'pill-opacity':
            case 'backdrop-brightness':
            case 'blur-sigma':
            case 'liquid-glass':
            case 'corner-radius':
                this._applyAppearance();
                try { this._cubie?._applyCubieBlur(); } catch (e) {}
                this._onCornerRadiusChanged();
                break;
            case 'border-opacity':
            case 'rim-style':
            case 'rim-width':
                this._applyAppearance();
                break;
            case 'clock-format':
                this._updateClock();
                break;
            case 'show-media':
            case 'show-notifications':
            case 'show-calendar':
            case 'show-system':
            case 'show-wallpaper':
                this._applyTabVisibility();
                break;
            case 'tab-order':
                this._tabOrder = this._resolveTabOrder();
                this._applyTabVisibility();
                break;
            case 'content-scale':
                this._applyContentScale();
                break;
            case 'replace-banners':
                this._applyBannerPolicy();
                break;
            case 'show-network':
            case 'show-cpu':
            case 'show-ram':
            case 'show-battery':
                this._rebuildStatusRows();
                break;
            case 'collapsed-battery':
                this._updateBatteryStatus();
                break;
            case 'free-thumbnails':
                this._currentArtUrl = undefined;
                this._updateActivePlayerState();
                this._lastWallpaperThumbPath = null;
                this._updateWallpaperDisplay();
                break;
            case 'show-weather':
                this._updateWeatherVisibility();
                break;
            case 'weather-refresh':
                this._restartWeatherTimer();
                break;
            case 'wallpaper-interval':
                this._syncIntervalIdxFromSettings();
                this._syncWallpaperIntervalLabel();
                if (this._wallpaperPlaying) {
                    this._stopWallpaperTimer();
                    this._startWallpaperTimer();
                }
                break;
            case 'wallpaper-recursive':
            case 'wallpaper-folders':
                this._debouncedWallpaperRescan();
                break;
            case 'wallpaper-tint':
            case 'tint-source':
                this._restartBgSampler();
                this._lastTintPath = null;
                {
                    const files = this._wallpaperFiles || [];
                    this._updateWallpaperTint(files.length
                        ? files[Math.min(this._wallpaperIndex, files.length - 1)]
                        : null);
                }
                try { this._cubie?._applyCubieBlur(); } catch (e) {}
                break;
            case 'panel-auto-hide':
                if (this._settings && this._settings.get_boolean('panel-auto-hide')) {
                    this._startPanelAutoHide();
                } else {
                    this._stopPanelAutoHide();
                }
                break;
            case 'notif-collapse-time':
                if (this._isExpanded) this._scheduleNotifCollapse();
                else this._clearNotifCollapse();
                break;
            default:
                break;
        }
    }

    _animationsEnabled() {
        try {
            if (this._settings) return this._settings.get_boolean('animations-enabled');
        } catch (e) {}
        return true;
    }

    // Animation durations collapse to ~instant when the master switch is
    // off. onComplete callbacks still fire, so visibility bookkeeping in
    // expand/collapse keeps working unchanged.
    _easeMs(ms) {
        return this._animationsEnabled() ? ms : 1;
    }

    // Expand/collapse morph time from Settings (80-500ms, default 180).
    _expandMs() {
        try {
            if (this._settings) {
                return Math.min(500, Math.max(80, this._settings.get_int('expand-duration')));
            }
        } catch (e) {}
        return 180;
    }

    _getSettingInt(key, fallback) {
        try {
            if (this._settings) return this._settings.get_int(key);
        } catch (e) {}
        return fallback;
    }

    // Drag-to-hide: hide the island until the user switches windows or moves cursor back to top center.
    _hideByDrag() {
        if (this._dragHidden || !this._islandActor) return;
        this._dragHidden = true;
        try { if (this._cubie) this._cubie._sync(); } catch (e) {}
        this._dragHiddenAt = GLib.get_monotonic_time();
        this._revealZoneArmed = false;   // pointer must leave the top-center zone first
        this._dragTracking = false;
        this._dragStart = null;
        try { if (this._isExpanded) this.collapse(); } catch (e) {
            console.log(`[dynamic-island] drag-hide: collapse failed: ${e}`);
        }
        this._islandActor.ease({
            opacity: 0,
            translation_y: -20,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (this._dragHidden && this._islandActor) {
                    try { this._islandActor.hide(); } catch (e) {}
                }
            },
        });
    }

    _showByDrag(force) {
        if (!this._dragHidden || !this._islandActor) return;
        // Ignore the burst of focus/stacking noise right after the hide itself.
        if (!force && GLib.get_monotonic_time() - (this._dragHiddenAt || 0) < 1200000) return;
        this._dragHidden = false;
        try { if (this._cubie) this._cubie._sync(); } catch (e) {}
        try {
            this._islandActor.show();
            this._islandActor.opacity = 0;
            this._islandActor.translation_y = -15;
            this._islandActor.ease({
                opacity: 255,
                translation_y: 0,
                duration: 220,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } catch (e) {}
    }

    // Everything that counts as "something changed on screen" brings a
    // drag-hidden island back: window moved/resized/opened/closed/minimized,
    // restacking, browser tab switch (focused window title), workspace or
    // overview change, panel popup menus opening, new notifications.
    _connectReveals() {
        this._revealConns = [];
        const add = (obj, sig, cb) => {
            try {
                const id = obj.connect(sig, cb || (() => this._showByDrag()));
                this._revealConns.push([obj, id]);
            } catch (e) {}
        };
        add(global.display, 'restacked');
        add(global.display, 'grab-op-begin');
        add(global.display, 'window-created');
        for (const sig of ['map', 'destroy', 'minimize', 'unminimize', 'size-change', 'size-changed']) {
            add(global.window_manager, sig);
        }
        add(Main.layoutManager, 'system-modal-opened');
        if (Main.messageTray) add(Main.messageTray, 'source-added');
        try {
            for (const ind of Object.values(Main.panel.statusArea || {})) {
                const menu = ind && ind.menu;
                if (menu && typeof menu.connect === 'function') {
                    add(menu, 'open-state-changed', (_m, open) => { if (open) this._showByDrag(); });
                }
            }
        } catch (e) {}
        // Released outside the island: never leave a stale press armed.
        add(global.stage, 'button-release-event', (_a, event) => {
            try {
                if (event.get_button() === 1) {
                    this._dragTracking = false;
                    this._dragStart = null;
                }
            } catch (e) {}
            return Clutter.EVENT_PROPAGATE;
        });
        // Press-hold-drag detection lives at the stage's capture phase so it
        // sees every event first: no dependence on which child was picked,
        // on island-level motion (which stops once the pointer leaves it), or
        // on a grab swallowing the release.
        add(global.stage, 'captured-event', (_s, event) => this._onStageCapturedDrag(event));
        add(global.stage, 'captured-event', (_s, event) => this._onStageCapturedNotif(event));
        // Focused window: title change = browser tab switch; position/size = moved.
        add(global.display, 'notify::focus-window', () => this._trackFocusedWindow());
        this._trackFocusedWindow();
    }

    // True when `a` is the island or a decorative descendant (not a button,
    // entry or scroller), so pressing a control never starts a hide-drag.
    _isPlainIslandSurface(a) {
        const interactive = [St.Button, St.Entry, St.ScrollView];
        while (a) {
            if (a === this._islandActor) return true;
            if (a._noDragHide) return false;   // notification cards/rows: swipes, not hide-drags
            for (const C of interactive) {
                if (C && a instanceof C) return false;
            }
            a = a.get_parent();
        }
        return false;
    }

    _dragThresholdPx() {
        // Configured distance, kept in a sane range.
        return Math.min(40, Math.max(10, this._dragThreshold || 12));
    }

    _dragHideNow() {
        this._dragCap = null;
        this._dragTracking = false;
        this._dragStart = null;
        this._stopDragPoll();
        console.log('[dynamic-island] drag-hide: hidden');
        this._hideByDrag();
    }

    _stopDragPoll() {
        if (this._dragPollId) {
            try { GLib.source_remove(this._dragPollId); } catch (e) {}
            this._dragPollId = 0;
        }
    }

    // While a press that started on the island is held, read the pointer
    // directly. Independent of which actor receives motion events and of
    // grabs, so a drag that leaves the island is still seen.
    _startDragPoll() {
        this._stopDragPoll();
        this._dragPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            if (!this._dragCap || !this._islandActor || this._dragHidden) {
                this._dragPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            try {
                const [x, y, mods] = global.get_pointer();
                const held = (mods & Clutter.ModifierType.BUTTON1_MASK) !== 0;
                if (held) this._dragSawHeld = true;
                // If this backend reports the button state and it is no longer
                // held, the press is over (release already handled elsewhere).
                if (this._dragSawHeld && !held) {
                    this._dragCap = null;
                    this._dragPollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const [sx, sy] = this._dragCap;
                if (Math.hypot(x - sx, y - sy) > this._dragThresholdPx()) {
                    this._dragPollId = 0;
                    this._dragHideNow();
                    return GLib.SOURCE_REMOVE;
                }
                if (GLib.get_monotonic_time() - this._dragCapAt > 15000000) {
                    this._dragCap = null;       // never leave a press armed forever
                    this._dragPollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
            } catch (e) {}
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onStageCapturedDrag(event) {
        if (!this._islandActor) return Clutter.EVENT_PROPAGATE;
        let type;
        try { type = event.type(); } catch (e) { return Clutter.EVENT_PROPAGATE; }
        try {
            if (type === Clutter.EventType.BUTTON_PRESS) {
                this._dragCap = null;
                if (event.get_button() !== 1 || this._dragHidden || !this._islandActor.visible)
                    return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                // Inside the island's on-screen rectangle (incl. scale/translation)...
                const [ix, iy] = this._islandActor.get_transformed_position();
                const [iw, ih] = this._islandActor.get_transformed_size();
                if (x < ix || x > ix + iw || y < iy || y > iy + ih) return Clutter.EVENT_PROPAGATE;
                // ...and on a decorative part, not a control. Check both the
                // event's source and a fresh pick, since either can be unhelpful.
                let ok = this._isPlainIslandSurface(event.get_source());
                if (!ok) {
                    try {
                        ok = this._isPlainIslandSurface(
                            global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y));
                    } catch (e) {}
                }
                if (!ok) return Clutter.EVENT_PROPAGATE;
                this._dragCap = [x, y];
                this._dragCapAt = GLib.get_monotonic_time();
                this._dragSawHeld = false;
                console.log('[dynamic-island] drag-hide: press accepted');
                this._startDragPoll();
            } else if (type === Clutter.EventType.MOTION) {
                if (!this._dragCap) return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                const [sx, sy] = this._dragCap;
                if (Math.hypot(x - sx, y - sy) > this._dragThresholdPx()) this._dragHideNow();
            } else if (type === Clutter.EventType.BUTTON_RELEASE) {
                this._dragCap = null;
            }
        } catch (e) {
            console.log(`[dynamic-island] drag-hide error: ${e}`);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _trackFocusedWindow() {
        this._untrackFocusedWindow();
        const w = global.display.focus_window;
        if (!w) return;
        this._focusWinConns = [];
        for (const sig of ['notify::title', 'position-changed', 'size-changed']) {
            try {
                this._focusWinConns.push([w, w.connect(sig, () => this._showByDrag())]);
            } catch (e) {}
        }
    }

    _untrackFocusedWindow() {
        for (const [obj, id] of (this._focusWinConns || [])) {
            try { obj.disconnect(id); } catch (e) {}
        }
        this._focusWinConns = [];
    }

    _disconnectReveals() {
        this._stopDragPoll();
        this._untrackFocusedWindow();
        for (const [obj, id] of (this._revealConns || [])) {
            try { obj.disconnect(id); } catch (e) {}
        }
        this._revealConns = [];
    }

    // ---- Panel auto-hide (dynamic-panel style) ----------------------------
    // Slides the GNOME top panel out of the way when a window reaches up to
    // overlap it, and brings it back when the pointer hits the top edge or the
    // window moves away. The island is independent and is never touched here.
    _startPanelAutoHide() {
        this._stopPanelAutoHide();
        try {
            if (!this._settings || !this._settings.get_boolean('panel-auto-hide')) return;
        } catch (e) { return; }
        if (!Main.layoutManager || !Main.layoutManager.panelBox) return;

        this._panelBox = Main.layoutManager.panelBox;

        // Drop the panel's strut so windows can reclaim the space it vacates.
        try {
            Main.layoutManager.removeChrome(this._panelBox);
            Main.layoutManager.addChrome(this._panelBox, {
                affectsStruts: false,
                trackFullscreen: true,
            });
        } catch (e) {}

        this._panelPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._updatePanelAutoHide();
            return GLib.SOURCE_CONTINUE;
        });
        this._updatePanelAutoHide();
    }

    _stopPanelAutoHide() {
        if (this._panelPollId) {
            try { GLib.source_remove(this._panelPollId); } catch (e) {}
            this._panelPollId = null;
        }
        if (this._panelBox) {
            try {
                this._panelBox.remove_all_transitions();
                this._panelBox.translation_y = 0;
                this._panelBox.show();
            } catch (e) {}
            // Restore the panel's original strut.
            try {
                Main.layoutManager.removeChrome(this._panelBox);
                Main.layoutManager.addChrome(this._panelBox, {
                    affectsStruts: true,
                    trackFullscreen: true,
                });
            } catch (e) {}
        }
        this._panelBox = null;
        this._panelHidden = false;
        this._panelAnimating = false;
    }

    _updatePanelAutoHide() {
        if (!this._panelBox) return;
        try {
            if (!this._settings || !this._settings.get_boolean('panel-auto-hide')) return;
        } catch (e) { return; }

        // Don't yank the panel away while one of its menus is open.
        try {
            if (Main.panel && Main.panel.menuManager && Main.panel.menuManager.activeMenu) {
                this._showPanel();
                return;
            }
        } catch (e) {}

        // The panel stays gone until the cursor reaches a thin strip at the very
        // top - above the window's minimize/maximize buttons, so reaching for
        // those never pops the panel. Once shown, it stays while the cursor is
        // anywhere over the panel so it can actually be used.
        let py = -1;
        try { py = global.get_pointer()[1]; } catch (e) {}
        if (py < 0) return;
        let panelH = 32;
        try { panelH = this._panelBox.height || 32; } catch (e) {}
        const revealY = 5;
        const keepY = panelH + 2;
        if (this._panelHidden) {
            if (py <= revealY) this._showPanel();
        } else if (py <= keepY) {
            this._showPanel();
        } else {
            this._hidePanel();
        }
    }

    _hidePanel() {
        if (!this._panelBox || this._panelHidden) return;
        this._panelHidden = true;
        let h = 32;
        try { h = this._panelBox.height || 32; } catch (e) {}
        try {
            this._panelBox.remove_all_transitions();
            this._panelAnimating = true;
            this._panelBox.ease({
                translation_y: -h,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { this._panelAnimating = false; },
            });
        } catch (e) { this._panelAnimating = false; }
    }

    _showPanel() {
        if (!this._panelBox) return;
        const wasHidden = this._panelHidden;
        this._panelHidden = false;
        try { this._panelBox.show(); } catch (e) {}
        if (!wasHidden) return;
        try {
            this._panelBox.remove_all_transitions();
            this._panelAnimating = true;
            this._panelBox.ease({
                translation_y: 0,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { this._panelAnimating = false; },
            });
        } catch (e) { this._panelAnimating = false; }
    }

    // The pill's corner radius, mirrored into RoundedBlurEffect so the frost's
    // rounded alpha mask lines up exactly with the island's CSS border-radius.
    _pillCornerRadius() {
        if (this._isExpanded) {
            return Math.min(40, Math.max(10, this._getSettingInt('corner-radius', 30)));
        }
        // Collapsed pill: a full stadium (radius = half the height).
        return this._pillRadiusFor(Math.max(0, this._islandActor ? this._islandActor.height : 0));
    }

    _layoutBlurLayer() {
        if (!this._islandActor) return;
        // The blur lives on the island actor now; keep its rounded mask in
        // sync with the pill's corner radius as the island resizes.
        if (this._blurEffect) {
            try { this._blurEffect.cornerRadius = this._pillCornerRadius(); } catch (e) {}
        }
    }

    // Content scale for everything inside the expanded island (0.8-1.3).
    // Implemented as scale + inverse sizing so layout stays proportional.
    _contentScale() {
        try {
            if (this._settings) {
                return Math.min(1.3, Math.max(0.8, this._settings.get_double('content-scale')));
            }
        } catch (e) {}
        return 1.0;
    }

    _applyContentScale() {
        if (!this._pagesContainer) return;
        const s = this._contentScale();
        try {
            this._pagesContainer.scale_x = s;
            this._pagesContainer.scale_y = s;
            // Counter-size so the scaled content exactly fills the card.
            const PAD_TOP = 8, PAD_RIGHT = 8, PAD_BOTTOM = 8, PAD_LEFT = 12;
            this._pagesContainer.set_position(PAD_LEFT, PAD_TOP);
            this._pagesContainer.set_size(
                (this._expandedWidth - PAD_LEFT - PAD_RIGHT) / s,
                (this._expandedHeight - PAD_TOP - PAD_BOTTOM) / s);
        } catch (e) {}
        this._layoutMediaGeometry();
        this._layoutNotifGeometry();
    }

    // Density follows island height automatically: tall islands spread
    // content out, small ones stay tight. Pure CSS classes, no relayout.
    _applyDensity() {
        if (!this._islandActor) return;
        try {
            this._islandActor.remove_style_class_name('density-spacious');
            this._islandActor.remove_style_class_name('density-comfortable');
            if (this._expandedHeight >= 200) {
                this._islandActor.add_style_class_name('density-spacious');
            } else if (this._expandedHeight >= 160) {
                this._islandActor.add_style_class_name('density-comfortable');
            }
        } catch (e) {}
    }

    _applyAppearance() {
        if (!this._islandActor) return;
        this._refreshIslandStyle();
        try {
            if (this._blurEffect && this._settings) {
                // RoundedBlurEffect takes a logical blur radius and applies the
                // actor's resource scale itself; brightness is a 0.5-1.5
                // multiplier on the frosted backdrop.
                let radius = Math.min(120, Math.max(0, this._settings.get_int('blur-sigma')));
                let bright = Math.min(1.5, Math.max(0.5, this._settings.get_double('backdrop-brightness')));
                // Liquid glass: a stronger, brighter multi-pass frost on the
                // island only. The regular blur above stays the default; this
                // just intensifies it (more Kawase levels via a larger radius,
                // a touch more light) for the refractive "glass" look.
                if (this._liquidGlassEnabled()) {
                    radius = Math.min(120, Math.round(radius * 1.6) + 8);
                    bright = Math.min(1.5, bright + 0.12);
                }
                this._blurEffect.radius = radius;
                this._blurEffect.brightness = bright;
                // Liquid glass selects the full multi-pass Kawase profile; the
                // plain frost uses the lighter one. They are the same effect,
                // so enabling liquid glass replaces (not stacks with) the blur.
                try { this._blurEffect.liquid = this._liquidGlassEnabled(); } catch (e) {}
                try {
                    this._dragThreshold = this._settings.get_int('drag-threshold');
                } catch (e) {}
                // The island is mostly static, so force a repaint - otherwise
                // the frost can keep showing its cached pixels. Only when
                // mapped: an unallocated actor warns on redraw.
                try {
                    if (this._islandActor.mapped) {
                        if (this._blurLayer) this._blurLayer.queue_redraw();
                        this._islandActor.queue_redraw();
                    }
                } catch (e) {}
            }
        } catch (e) {}
    }

    // The single "Corner radius" setting drives EVERY rounded element.
    // Reference value 30 (the default) reproduces the original proportions.
    _cornerR() {
        try { return Math.min(40, Math.max(10, this._getSettingInt('corner-radius', 30))); }
        catch (e) { return 30; }
    }

    // Push a new radius to everything that caches it.
    _onCornerRadiusChanged() {
        try { this._refreshIslandStyle(); } catch (e) {}
        try { if (this._cubie) { this._cubie._radius = -1; this._cubie._sync(); } } catch (e) {}
        try { this._appliedArt = null; this._layoutMediaGeometry(); } catch (e) {}
        try { if (this._miniArea) this._miniArea.queue_repaint(); } catch (e) {}
        try { if (this._wallpaperFreeArea) this._wallpaperFreeArea.queue_repaint(); } catch (e) {}
        try {
            const c = this._cubie;
            if (c && c._open && c._view === 'detail') c._showDetail(c._detailApp);
        } catch (e) {}
    }

    _pillRadiusFor(h) { return Math.min(h * 0.5, this._cornerR() * 0.6); }   // 30 -> full pill
    _coverRadius(size) { return Math.round(this._cornerR() * 0.8 * (size / 108)); }

    // Squircle corners were removed: always the original circular corners.
    _squircle() { return false; }

    _defaultAppearance() {
        return { alpha: 0.90, radius: 30, border: 0.16, rimWidth: 1 };
    }

    // Liquid-glass mode (island only). Off by default; the plain rounded blur
    // remains the default frost.
    _liquidGlassEnabled() {
        try {
            return this._settings ? this._settings.get_boolean('liquid-glass') : false;
        } catch (e) {
            return false;
        }
    }

    _rimRgb() {
        // Rim color: white, black, or adopted from the wallpaper average
        // (kept colorful but lifted so it reads on the dark pill).
        let style = 'light';
        try {
            if (this._settings) style = this._settings.get_string('rim-style');
        } catch (e) {}
        if (style === 'dark') return [0, 0, 0];
        if (style === 'adaptive') {
            try {
                if (this._wallpaperAvg) {
                    const [r, g, b] = this._wallpaperAvg;
                    return [
                        Math.round(r * 0.65 + 255 * 0.35),
                        Math.round(g * 0.65 + 255 * 0.35),
                        Math.round(b * 0.65 + 255 * 0.35),
                    ];
                }
            } catch (e) {}
        }
        return [255, 255, 255];
    }

    // Inline style always carries background (wallpaper-tinted), radius
    // and rim: the tint updates live, so pure CSS can't express it. The
    // :hover background shift is intentionally foregone - expanding on
    // hover is the feedback.
    _refreshIslandStyle() {
        if (!this._islandActor) return;
        const d = this._defaultAppearance();
        let alpha = d.alpha;
        let radius = d.radius;
        let border = d.border;
        let rimW = d.rimWidth;
        try {
            if (this._settings) {
                alpha = Math.min(0.95, Math.max(0.05, this._settings.get_double('pill-opacity')));
                radius = Math.min(40, Math.max(10, this._settings.get_int('corner-radius')));
                border = Math.min(1.0, Math.max(0, this._settings.get_double('border-opacity')));
                rimW = Math.min(4, Math.max(0, this._settings.get_int('rim-width')));
            }
        } catch (e) {}
        // Liquid glass gets a brighter, slightly thicker refractive rim.
        if (this._liquidGlassEnabled()) {
            border = Math.min(1.0, border + 0.14);
            rimW = Math.min(4, rimW + 1);
        }
        try {
            const br = `${Math.round(this._pillCornerRadius())}px`;
            const [tr, tg, tb] = this._wallpaperTintBase();
            const [rr, rg, rb] = this._rimRgb();
            // Border + radius live on the root so the whole island keeps the
            // rounded rim and the pill shape. The glass tint + background stay
            // on the blur layer, which is inset inside the pill (see
            // _layoutBlurLayer) so the frost cannot spill past the corners.
            // Squircle mode: the blur shader draws the rim along the squircle
            // edge, so the CSS border is only used while the effect is bypassed
            // (expand/collapse animations).
            const sq = this._squircle();
            const cssRim = (!sq || this._islandActor.has_style_class_name('animating')) ? rimW : 0;
            this._islandActor.set_style(
                `background-color: transparent; border-radius: ${br}; ` +
                `border-width: ${cssRim}px; ` +
                `border-color: rgba(${rr}, ${rg}, ${rb}, ${border.toFixed(2)});`);
            // The glass tint is applied inside the blur effect's shader so it
            // follows the rounded mask exactly. A matching CSS tint is also
            // kept on the layer as a fallback for the expand/collapse
            // animation, when the effect is temporarily disabled and the
            // actor's own paint runs instead. In liquid-glass mode the flat CSS
            // tint is dropped (alpha 0) so it doesn't stack under the shader
            // frost - i.e. the plain blur is "off" and only liquid glass shows.
            if (this._blurLayer) {
                const layerAlpha = this._liquidGlassEnabled() ? 0 : alpha;
                this._blurLayer.set_style(
                    `background-color: rgba(${tr}, ${tg}, ${tb}, ${layerAlpha.toFixed(2)}); ` +
                    `border-radius: ${br};`);
            }
            if (this._blurEffect) {
                try {
                    this._blurEffect.tint = [
                        Number(tr) / 255, Number(tg) / 255, Number(tb) / 255, alpha,
                    ];
                    this._blurEffect.cornerRadius = this._pillCornerRadius();
                    this._blurEffect.squircle = sq;
                    this._blurEffect.rim = [Number(rr) / 255, Number(rg) / 255, Number(rb) / 255,
                        border, sq ? rimW : 0];
                } catch (e) {}
            }
            this._layoutBlurLayer();
        } catch (e) {}
    }

    _visibleTabs() {
        const order = this._tabOrder || this._baseTabOrder || ['media'];
        try {
            if (this._settings) {
                const vis = order.filter(t => {
                    try {
                        return this._settings.get_boolean(this._tabSetting[t]);
                    } catch (e) {
                        return true;
                    }
                });
                if (vis.length > 0) return vis;
            }
        } catch (e) {}
        return order.length ? order : ['media'];
    }

    // User tab priority: saved order wins, unknown keys dropped, any new
    // tabs not yet saved are appended in base order.
    _resolveTabOrder() {
        const base = this._baseTabOrder || ['media'];
        try {
            if (this._settings) {
                const saved = this._settings.get_strv('tab-order').filter(k => base.includes(k));
                for (const k of base) {
                    if (!saved.includes(k)) saved.push(k);
                }
                if (saved.length > 0) return saved;
            }
        } catch (e) {}
        return [...base];
    }

    _applyTabVisibility() {
        if (!this._islandActor) return;
        const vis = this._visibleTabs();
        if (!vis.includes(this._activeTab)) {
            this._switchTab(vis[0], 1);
        }
    }

    _rebuildStatusRows() {
        if (!this._systemPage) return;
        for (const key of ['network', 'cpu', 'ram', 'battery']) {
            this[`_status_${key}_dot`] = null;
            this[`_status_${key}_value`] = null;
        }
        this._systemPage.destroy_all_children();
        const defs = [
            ['network', 'Network', 'show-network'],
            ['cpu', 'CPU', 'show-cpu'],
            ['ram', 'RAM', 'show-ram'],
            ['battery', 'Battery', 'show-battery'],
        ];
        for (const [key, label, skey] of defs) {
            let show = true;
            try {
                if (this._settings) show = this._settings.get_boolean(skey);
            } catch (e) {}
            if (show) this._systemPage.add_child(this._buildStatusRow(key, label));
        }
        this._updateSystemStats();
        this._updateNetworkStatus();
        this._updateBatteryStatus();
    }

    _getSettingBool(key, fallback) {
        try {
            if (this._settings) return this._settings.get_boolean(key);
        } catch (e) {}
        return fallback;
    }

    _updateWeatherVisibility() {
        if (!this._weatherBtn) return;
        this._weatherBtn.visible = this._getSettingBool('show-weather', true);
    }

    _restartWeatherTimer() {
        if (this._weatherTimerId) {
            try { GLib.source_remove(this._weatherTimerId); } catch (e) {}
            const idx = this._timers.indexOf(this._weatherTimerId);
            if (idx >= 0) this._timers.splice(idx, 1);
            this._weatherTimerId = null;
        }
        if (!this._islandActor) return;
        let minutes = 10;
        try {
            if (this._settings) {
                minutes = Math.min(120, Math.max(5, this._settings.get_int('weather-refresh')));
            }
        } catch (e) {}
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            try {
                if (this._weatherInfo) this._weatherInfo.update();
            } catch (e) {}
            return GLib.SOURCE_CONTINUE;
        });
        this._weatherTimerId = timer;
        this._timers.push(timer);
    }

    _wallpaperIntervalSeconds(idx) {
        const opts = this._wallpaperIntervalOptions();
        const i = (idx == null || idx < 0 || idx >= opts.length) ? 1 : idx;
        return opts[i];
    }

    _syncIntervalIdxFromSettings() {
        const opts = this._wallpaperIntervalOptions();
        let want = 30;
        try {
            if (this._settings) want = this._settings.get_int('wallpaper-interval');
        } catch (e) {}
        let best = 0;
        for (let i = 0; i < opts.length; i++) {
            if (Math.abs(opts[i] - want) < Math.abs(opts[best] - want)) best = i;
        }
        this._wallpaperIntervalIdx = best;
    }

    _wallpaperRoots() {
        const home = GLib.get_home_dir();
        let xdgPics = null;
        try {
            xdgPics = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES);
        } catch (e) {
            xdgPics = null;
        }
        const roots = [];
        for (const p of [
            xdgPics,
            GLib.build_filenamev([home, 'Pictures']),
            GLib.build_filenamev([home, 'Pictures', 'Wallpapers']),
            GLib.build_filenamev([home, 'Pictures', 'wallapers']),
            GLib.build_filenamev([home, 'Pictures', 'Wallpaper 2.0']),
            '/usr/share/backgrounds',
        ]) {
            if (p && !roots.includes(p)) roots.push(p);
        }
        // User folders from Settings (comma entry is split in prefs.js, but
        // tolerate stray commas/spaces, ~ and bare names here too).
        try {
            if (this._settings) {
                const picsDir = xdgPics
                    || GLib.build_filenamev([home, 'Pictures']);
                for (let p of this._settings.get_strv('wallpaper-folders')) {
                    p = (p || '').trim();
                    if (!p) continue;
                    if (p.startsWith('~/')) p = GLib.build_filenamev([home, p.slice(2)]);
                    else if (p === '~') p = home;
                    else if (!p.startsWith('/')) p = GLib.build_filenamev([picsDir, p]);
                    if (p && !roots.includes(p)) roots.push(p);
                }
            }
        } catch (e) {}
        return roots;
    }

    _wallpaperMaxDepth() {
        try {
            if (this._settings && !this._settings.get_boolean('wallpaper-recursive')) return 0;
        } catch (e) {}
        return 3;
    }

    _debouncedWallpaperRescan() {
        if (this._wallpaperRescanId) {
            try { GLib.source_remove(this._wallpaperRescanId); } catch (e) {}
            this._wallpaperRescanId = null;
        }
        if (!this._islandActor) return;
        this._wallpaperRescanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._wallpaperRescanId = null;
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            this._rescanWallpapers();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rescanWallpapers() {
        this._wallpaperScanGen++;
        const roots = this._wallpaperRoots();
        this._wallpaperFiles = [];
        this._wallpaperScanResults = [];
        this._wallpaperScanPending = roots.length;
        if (roots.length === 0) {
            this._updateWallpaperDisplay();
            return;
        }
        const gen = this._wallpaperScanGen;
        roots.forEach(root => this._scanWallpaperFolder(Gio.File.new_for_path(root), 0, gen));
    }

    _buildIslandUI() {
        this._collapsedIdleWidth = 108;
        this._collapsedPlayingWidth = 196;
        this._collapsedHeight = 34;
        this._expandedWidth = 460;
        this._expandedHeight = 140;
        // Tab registry: base order + per-tab Settings keys. New tabs
        // register a key here, a _build* method, a pagesContainer child,
        // a show-* setting and a prefs row - everything else (cycling,
        // visibility, switching, ordering) follows automatically.
        this._baseTabOrder = ['media', 'notifications', 'calendar', 'system', 'wallpaper'];
        this._tabSetting = {
            media: 'show-media',
            notifications: 'show-notifications',
            calendar: 'show-calendar',
            system: 'show-system',
            wallpaper: 'show-wallpaper',
        };
        this._tabOrder = this._resolveTabOrder();

        this._islandActor = new St.Widget({
            style_class: 'dynamic-island-container',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            can_focus: true,
            track_hover: true,
            width: this._collapsedIdleWidth,
            height: this._collapsedHeight,
            // Confines children/effects to the rounded pill so nothing
            // paints past the island's own shape.
            clip_to_allocation: true,
        });
        this._islandActor.set_pivot_point(0.5, 0.0);

        // Rounded backdrop blur lives on a DEDICATED background layer that sits
        // BEHIND the content (_rootBox is added on top of it). The effect
        // captures the stage behind this layer - i.e. the desktop - and paints
        // the frost; the content is a sibling painted afterwards. Because the
        // capture is always the desktop and never the island's own pixels,
        // partial-damage frames (hover transitions, progress easing, button
        // glows) can no longer be re-sampled into bright rectangular blocks.
        // The frost still fills the island exactly (BinLayout gives this layer
        // the full island allocation), so it resizes with the pill with no lag.
        // See src/rounded_blur.js.
        this._blurLayer = new St.Widget({
            style_class: 'dynamic-island-blur-layer',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        try {
            this._blurEffect = new RoundedBlurEffect({
                brightness: 1.0,
                radius: 20,
                cornerRadius: 0,
                tint: [0, 0, 0, 0],
            });
            this._blurLayer.add_effect(this._blurEffect);
        } catch (e) {
            this._blurEffect = null;
        }
        this._islandActor.add_child(this._blurLayer);

        // No rim-light ShaderEffect: a rectangular shader can't line up with
        // CSS border-radius. The glass rim is pure CSS (border + inset
        // highlights) so it always follows the pill's own curve exactly.

        // Stack (not vertical BoxLayout) so expandedBox always gets the
        // FULL island allocation independently of the hidden collapsedBox
        // sibling - same fix as the collapsed-clock centering, applied here
        // so the dot pager and page content reliably fill the whole card.
        this._rootBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            clip_to_allocation: true,
        });
        this._islandActor.add_child(this._rootBox);

        // ---------------- Collapsed View ----------------
        // A true stacking layout: idle-row and now-playing-row each get the
        // FULL pill area independently (rather than sharing width in a
        // BoxLayout, where a hidden sibling and expand/align interacting on
        // the same actor could throw off centering by a few pixels).
        // Whichever one is visible ends up perfectly centered.
        this._collapsedBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });

        // Idle row: twin spacers keep clock (+ optional battery) perfectly
        // centered whether the battery readout is shown or not.
        this._collapsedIdleRow = makeBox({
            vertical: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        const idleSpacerL = new St.Widget({ x_expand: true });
        this._collapsedLabel = new St.Label({
            style_class: 'dynamic-island-time-label dynamic-island-collapsed-content',
            text: this._formatCurrentTime(),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._idleBatteryBox = makeBox({
            style_class: 'dynamic-island-collapsed-battery',
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._idleBatteryIcon = new St.Icon({
            icon_name: 'battery-missing-symbolic',
            icon_size: 12,
        });
        this._idleBatteryLabel = new St.Label({
            style_class: 'dynamic-island-collapsed-battery-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._idleBatteryBox.add_child(this._idleBatteryIcon);
        this._idleBatteryBox.add_child(this._idleBatteryLabel);
        const idleSpacerR = new St.Widget({ x_expand: true });
        this._collapsedIdleRow.add_child(idleSpacerL);
        this._collapsedIdleRow.add_child(this._collapsedLabel);
        this._collapsedIdleRow.add_child(this._idleBatteryBox);
        this._collapsedIdleRow.add_child(idleSpacerR);

        // Now-playing row: mini art + title
        this._collapsedPlayingRow = makeBox({
            style_class: 'dynamic-island-collapsed-playing-content',
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        this._miniArtBox = new St.Bin({
            style_class: 'dynamic-island-mini-art-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._miniArtIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 18,
            style_class: 'dynamic-island-art-fallback-icon',
        });
        this._miniArtBox.set_child(this._miniArtIcon);

        // Title in a viewport sized to the pill; it only scrolls when it must.
        this._miniMarquee = this._createMarqueeLine('dynamic-island-mini-title-label', 18);
        this._miniMarquee.viewport.y_align = Clutter.ActorAlign.CENTER;
        this._miniTitleLabel = this._miniMarquee.labelA;

        this._collapsedPlayingRow.add_child(this._miniArtBox);
        this._collapsedPlayingRow.add_child(this._miniMarquee.viewport);

        // The visualizer lives on the Cubie now; the pill keeps just cover + title.
        this._miniWaveIndicator = null;
        this._miniWaveBars = [];

        // Optional battery readout at the tail of the now-playing pill.
        this._playingBatteryBox = makeBox({
            style_class: 'dynamic-island-collapsed-battery',
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._playingBatteryIcon = new St.Icon({
            icon_name: 'battery-missing-symbolic',
            icon_size: 12,
        });
        this._playingBatteryLabel = new St.Label({
            style_class: 'dynamic-island-collapsed-battery-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._playingBatteryBox.add_child(this._playingBatteryIcon);
        this._playingBatteryBox.add_child(this._playingBatteryLabel);
        this._collapsedPlayingRow.add_child(this._playingBatteryBox);

        this._collapsedBox.add_child(this._collapsedIdleRow);
        this._collapsedBox.add_child(this._collapsedPlayingRow);
        this._rootBox.add_child(this._collapsedBox);

        // ---------------- Expanded View ----------------
        // Page content only - no tab bar, no dot pager (removed). Pages are
        // switched by scrolling anywhere on the island.
        //
        // expandedBox has NO layout manager - pagesContainer and dotsColumn
        // are positioned with explicit set_position()/set_size() pixel math
        // below, derived from the fixed _expandedWidth/_expandedHeight
        // constants. This guarantees a fixed, deterministic dot position
        // that cannot be influenced by page content, instead of depending on
        // a layout manager's interpretation of expand/align.
        this._expandedBox = new St.Widget({
            style_class: 'dynamic-island-expanded-box',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            opacity: 0,
            visible: false,
            clip_to_allocation: true,
        });

        // Same sibling-sharing issue as collapsedBox/rootBox, but with 4
        // stacked pages instead of 2 - a BoxLayout could still let hidden
        // siblings affect the visible page's allocation. BinLayout gives
        // whichever page is visible the FULL pagesContainer area on its own,
        // which is what actually guarantees consistent centering.
        this._pagesContainer = new St.Widget({
            style_class: 'dynamic-island-pages-container',
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
        });

        this._buildMediaPage();
        this._buildNotificationsPage();
        this._buildCalendarPage();
        this._buildSystemPage();
        this._buildWallpaperPage();

        this._pagesContainer.add_child(this._mediaPage);
        this._pagesContainer.add_child(this._notifPage);
        this._pagesContainer.add_child(this._calendarPage);
        this._pagesContainer.add_child(this._systemPage);
        this._pagesContainer.add_child(this._wallpaperPage);
        this._layoutMediaGeometry();

        // Ensure exactly the active tab is visible and all others are strictly hidden on startup
        this._mediaPage.visible = (this._activeTab === 'media');
        this._notifPage.visible = (this._activeTab === 'notifications');
        this._calendarPage.visible = (this._activeTab === 'calendar');
        this._systemPage.visible = (this._activeTab === 'system');
        this._wallpaperPage.visible = (this._activeTab === 'wallpaper');

        this._expandedBox.add_child(this._pagesContainer);

        // Content spans the full card width (rail removed).
        this._layoutExpandedGeometry();

        this._rootBox.add_child(this._expandedBox);

        // Scroll anywhere on the island (while expanded) to cycle pages.
        // Trackpad "smooth" scroll events are lightly debounced so one
        // swipe flows continuously without racing through every tab.
        this._lastScrollCycle = 0;
        this._trackSignal(this._islandActor, 'scroll-event', (actor, event) => {
            if (!this._isExpanded || !this._getSettingBool('scroll-tabs', true)) {
                return Clutter.EVENT_PROPAGATE;
            }
            const direction = event.get_scroll_direction();
            // On the notifications tab the wheel first scrolls the list
            // itself; only a fresh gesture at the list's end switches tabs
            // (infinite-scroll handoff, see _scrollTabOrList).
            if (this._activeTab === 'cubie') {
                let d = 0;
                if (direction === Clutter.ScrollDirection.UP || direction === Clutter.ScrollDirection.LEFT) d = -1;
                else if (direction === Clutter.ScrollDirection.DOWN || direction === Clutter.ScrollDirection.RIGHT) d = 1;
                else if (direction === Clutter.ScrollDirection.SMOOTH) {
                    const [dx, dy] = event.get_scroll_delta();
                    const v = Math.abs(dx) > Math.abs(dy) ? dx : dy;
                    if (v > 0.25) d = 1; else if (v < -0.25) d = -1;
                }
                if (d) { try { this._cubie.scroll(d); } catch (e) {} }
                return Clutter.EVENT_STOP;
            }
            if (this._activeTab === 'notifications') {
                if (this._notifMode === 'compact') {
                    let dir = 0;
                    if (direction === Clutter.ScrollDirection.LEFT) dir = -1;
                    else if (direction === Clutter.ScrollDirection.RIGHT) dir = 1;
                    else if (direction === Clutter.ScrollDirection.SMOOTH) {
                        const [dx, dy] = event.get_scroll_delta();
                        if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.4) dir = dx > 0 ? 1 : -1;
                    }
                    if (dir) {
                        const t = GLib.get_monotonic_time();
                        if (t - (this._notifSwipeAt || 0) > 350000) {
                            this._notifSwipeAt = t;
                            this._notifNavigate(dir);
                        }
                        return Clutter.EVENT_STOP;
                    }
                }
                if (direction === Clutter.ScrollDirection.UP) {
                    return this._scrollTabOrList(-1);
                }
                if (direction === Clutter.ScrollDirection.DOWN) {
                    return this._scrollTabOrList(1);
                }
                if (direction === Clutter.ScrollDirection.SMOOTH) {
                    const [, dy] = event.get_scroll_delta();
                    if (dy > 0.25) {
                        return this._scrollTabOrList(1);
                    } else if (dy < -0.25) {
                        return this._scrollTabOrList(-1);
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            }
            if (direction === Clutter.ScrollDirection.UP) {
                this._cycleTab(-1);
                return Clutter.EVENT_STOP;
            }
            if (direction === Clutter.ScrollDirection.DOWN) {
                this._cycleTab(1);
                return Clutter.EVENT_STOP;
            }
            if (direction === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                if (dy > 0.25) {
                    this._cycleTab(1);
                    return Clutter.EVENT_STOP;
                } else if (dy < -0.25) {
                    this._cycleTab(-1);
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Hover Handlers: Smooth Responsive Expand & Cursor Bounds Checked Collapse
        this._trackSignal(this._islandActor, 'notify::hover', () => {
            if (this._islandActor.hover) {
                this._handleHoverEnter();
            } else {
                this._handleHoverLeave();
            }
        });

        // Drag-to-hide: hover the pill, press and hold the left button, then
        // drag it away to hide the island until the user switches windows back.
        // A plain short press still toggles expand/collapse normally.
        this._trackSignal(this._islandActor, 'button-press-event', (actor, event) => {
            // Only a press on the island's own surface starts a drag. Presses on
            // child controls (wallpaper/media buttons, tabs) must not, or a
            // click on e.g. "next wallpaper" would be treated as a drag/collapse
            // and the island would vanish right after the wallpaper changes.
            if (event.get_source() !== this._islandActor) return Clutter.EVENT_PROPAGATE;
            if (event.get_button() === 1) {
                this._dragStart = event.get_coords();
                this._dragTracking = true;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._trackSignal(this._islandActor, 'motion-event', (actor, event) => {
            if (!this._dragTracking || !this._dragStart) return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            const [sx, sy] = this._dragStart;
            if (Math.abs(x - sx) > this._dragThreshold || Math.abs(y - sy) > this._dragThreshold) {
                this._dragTracking = false;
                this._hideByDrag();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // The pill toggles on release (not press) so a press that turns into
        // a drag-to-hide never also expands the island.
        this._trackSignal(this._islandActor, 'button-release-event', (actor, event) => {
            if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            // Ignore releases that belong to a child control (see the matching
            // press guard above): a button click must not toggle the island.
            if (event.get_source() !== this._islandActor) return Clutter.EVENT_PROPAGATE;
            if (this._dragHidden) {
                this._dragTracking = false;
                this._dragStart = null;
                return Clutter.EVENT_STOP;
            }
            const tracking = this._dragTracking;
            const start = this._dragStart;
            this._dragTracking = false;
            this._dragStart = null;
            if (tracking && start) {
                const [x, y] = event.get_coords();
                const dx = Math.abs(x - start[0]);
                const dy = Math.abs(y - start[1]);
                if (dx > this._dragThreshold || dy > this._dragThreshold) {
                    this._hideByDrag();
                    return Clutter.EVENT_STOP;
                }
            }
            if (this._isExpanded) {
                this.collapse();
            } else {
                this.expand();
            }
            return Clutter.EVENT_STOP;
        });

        this._stageClickId = global.stage.connect('button-press-event', (actor, event) => {
            if (!this._isExpanded) return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            const [ix, iy] = this._islandActor.get_transformed_position();
            const [iw, ih] = this._islandActor.get_transformed_size();

            if (x < ix || x > ix + iw || y < iy || y > iy + ih) {
                this.collapse();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // trackFullscreen:false keeps the island on screen (above the video)
        // while a window is fullscreen; true would hide it for binge-watching.
        Main.layoutManager.addChrome(this._islandActor, {
            affectsStruts: false,
            trackFullscreen: false,
        });
        this._islandActor.show();

        // Restore a drag-hidden island when focus switches to another window, workspace, overview, or cursor moves to top center
        this._displayFocusId = global.display.connect('notify::focus-window', () => this._showByDrag());
        this._workspaceChangedId = global.workspace_manager.connect('active-workspace-changed', () => this._showByDrag());
        this._overviewShowingId = Main.overview.connect('showing', () => this._showByDrag());
        this._stageKeyFocusId = global.stage.connect('notify::key-focus', () => this._showByDrag());
        this._connectReveals();
        this._stageMotionId = global.stage.connect('motion-event', (actor, event) => {
            if (!this._islandActor) return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            // Press-and-hold on the pill, then drag: hides even after the
            // pointer has left the island (island-level motion stops there).
            if (this._dragTracking && this._dragStart && !this._dragHidden) {
                const [sx, sy] = this._dragStart;
                if (Math.abs(x - sx) > this._dragThreshold || Math.abs(y - sy) > this._dragThreshold) {
                    this._dragTracking = false;
                    this._hideByDrag();
                }
                return Clutter.EVENT_PROPAGATE;
            }
            if (!this._dragHidden) return Clutter.EVENT_PROPAGATE;
            const primary = Main.layoutManager.primaryMonitor;
            const centerX = primary ? primary.x + Math.floor(primary.width / 2) : 0;
            const inZone = !!primary && y <= primary.y + 8 && Math.abs(x - centerX) <= 160;
            // Re-entering the top-center zone reveals it, but only after the
            // pointer has left that zone once since hiding (else dragging the
            // island upward would instantly bring it back).
            if (!inZone) this._revealZoneArmed = true;
            else if (this._revealZoneArmed) this._showByDrag(true);
            return Clutter.EVENT_PROPAGATE;
        });

        // Start the optional dynamic-panel auto-hide (independent of the island).
        this._startPanelAutoHide();

        const clockTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            this._updateClock();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(clockTimer);

        // Separate, faster tick just for the progress bar/elapsed time -
        // decoupled from the 1s clock tick so playback position updates
        // smoothly (each step eased over the interval) instead of visibly
        // jumping once per second. Every 4th tick (~1s) also polls the real
        // MPRIS Position asynchronously so buffering or lag between tracks
        // freezes the timeline instead of letting it keep expanding.
        const PROGRESS_POLL_MS = 250;
        const progressTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PROGRESS_POLL_MS, () => {
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            this._tickMarquees();
            // Only animate when the media page is actually visible - easing
            // an off-screen actor every 250ms is wasted compositor work that
            // was likely contributing to overall UI jitter.
            const onScreen = this._isExpanded && this._activeTab === 'media';
            if (onScreen && this._mediaState.hasPlayer && this._mediaState.status === 'Playing') {
                // Poll the real MPRIS Position every tick (~250ms) so a stall
                // or the gap between tracks is detected almost immediately and
                // the bar/time freeze instead of extrapolating forward.
                const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
                if (active) this._fetchPositionAsync(active);
            }
            this._pollActivePlayerPosition(onScreen ? PROGRESS_POLL_MS : undefined);
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(progressTimer);
    }

    // ---- Media page: fixed-width looping marquee ------------------------
    // viewport (fixed size, clipped, NOT laid out by a box so its content can
    // never change the row's width) -> strip [label | gap | identical label].
    // Sliding the strip left by (textWidth + gap) lands the second copy
    // exactly where the first started, so resetting to 0 is invisible.
    _createMarqueeLine(styleClass, height) {
        const m = {
            gen: 0, text: null, width: -1, height,
            overflow: null,        // null = never measured
            measuredMapped: false, // last measurement happened while on screen
            running: false,
            runEnd: 0,
        };
        m.viewport = new St.Widget({
            style_class: 'dynamic-island-marquee-viewport',
            x_expand: false,
            y_expand: false,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
            clip_to_allocation: true,
        });
        m.viewport.set_size(120, height);

        // Plain container: its two labels are placed with explicit sizes and
        // positions (no box layout), so nothing about the scroll depends on
        // how a parent happens to allocate them.
        m.strip = new St.Widget({});
        m.strip.set_position(0, 0);
        m.strip.set_size(120, height);

        const mk = () => {
            const l = new St.Label({ style_class: styleClass, text: '' });
            l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            return l;
        };
        m.labelA = mk();
        m.labelB = mk();
        m.labelB.visible = false;
        m.strip.add_child(m.labelA);
        m.strip.add_child(m.labelB);
        m.viewport.add_child(m.strip);

        // Start/stop when the line appears/disappears; _tickMarquees() (run from
        // the existing 250ms timer) is the safety net if a signal is missed.
        this._trackSignal(m.viewport, 'notify::mapped', () => {
            // Already scrolling and still on screen: leave it alone (no restarts on flaps).
            if (m.viewport.mapped && m.running && m.overflow) return;
            this._refreshMarquee(m);
        });
        return m;
    }

    _stopMarquee(m) {
        m.gen++;
        m.running = false;
        if (m.timer) { try { GLib.source_remove(m.timer); } catch (e) {} m.timer = 0; }
        try { m.strip.remove_all_transitions(); } catch (e) {}
        try { m.strip.translation_x = 0; } catch (e) {}
    }

    _measureMarquee(m) {
        // Drop the explicit width from the previous layout first: while it is
        // set, "preferred width" just echoes it back instead of measuring.
        try { m.labelA.set_width(-1); } catch (e) {}
        let tw = 0;
        try { tw = m.labelA.get_preferred_width(-1)[1]; } catch (e) {}
        if (!(tw > 0)) {
            try { tw = m.labelA.clutter_text.get_layout().get_pixel_size()[0]; } catch (e) {}
        }
        return Math.ceil(tw);
    }

    _refreshMarquee(m) {
        if (!m || !m.viewport || !m.strip) return;
        this._stopMarquee(m);
        const gen = m.gen;
        try {
            const vw = m.viewport.width;
            const tw = this._measureMarquee(m);
            if (tw > 0) m.tw = tw;   // keep the last good width (the pill is sized from it)
            const overflow = vw > 0 && tw > vw + 1;
            m.overflow = overflow;
            m.measuredMapped = !!m.viewport.mapped;

            let lh = m.height;
            try { lh = Math.min(m.height, m.labelA.get_preferred_height(-1)[1]); } catch (e) {}
            const y = Math.max(0, Math.round((m.height - lh) / 2));

            // Copy A at 0, copy B exactly one (text + gap) to its right.
            const dist = tw + MARQUEE_GAP;
            m.labelA.set_position(0, y);
            m.labelA.set_width(tw + 2);
            m.labelB.set_position(dist, y);
            m.labelB.set_width(tw + 2);
            m.labelB.visible = overflow;
            m.strip.set_size(overflow ? dist + tw + 4 : Math.max(tw + 2, 1), m.height);

            if (!overflow || !m.viewport.mapped) return;

            const duration = Math.max(1, Math.round(dist / MARQUEE_SPEED * 1000));
            // Hold at the start for the pause (plain timer), scroll one full
            // text+gap, then swap back to 0 (identical picture) and hold again.
            const startAfter = (ms) => {
                if (m.timer) { try { GLib.source_remove(m.timer); } catch (e) {} m.timer = 0; }
                m.running = true;
                m.runEnd = GLib.get_monotonic_time() + (ms + duration) * 1000 + 500000;
                m.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                    m.timer = 0;
                    if (m.gen !== gen || !m.strip) return GLib.SOURCE_REMOVE;
                    m.runEnd = GLib.get_monotonic_time() + duration * 1000 + 500000;
                    m.strip.translation_x = 0;
                    m.strip.ease({
                        translation_x: -dist,
                        duration,
                        mode: Clutter.AnimationMode.LINEAR,
                        onComplete: () => {
                            if (m.gen !== gen || !m.strip) return;
                            m.strip.translation_x = 0;
                            startAfter(MARQUEE_PAUSE_MS);
                        },
                    });
                    return GLib.SOURCE_REMOVE;
                });
            };
            startAfter(MARQUEE_PAUSE_MS);
        } catch (e) {
            console.log(`[dynamic-island] marquee error: ${e}`);
        }
    }

    // Safety net, called from the 250ms progress timer: start a scroll that
    // never started (missed signal / measured before the line was on screen),
    // restart one that silently died, and stop one whose line was hidden.
    _tickMarquees() {
        for (const m of [this._titleMarquee, this._artistMarquee, this._miniMarquee]) {
            if (!m || !m.viewport) continue;
            try {
                const mapped = m.viewport.mapped;
                // A line measured as "fits" before fonts/allocation settled would
                // otherwise wait for the next text change to start scrolling.
                if (mapped && m.overflow === false) {
                    const t = GLib.get_monotonic_time();
                    if (t - (m.lastCheck || 0) > 1000000) {
                        m.lastCheck = t;
                        const lw = m.labelA.clutter_text.get_layout().get_pixel_size()[0];
                        if (lw > m.viewport.width + 1) this._refreshMarquee(m);
                    }
                }
                if (mapped && (!m.measuredMapped || (m.overflow && !m.running))) {
                    this._refreshMarquee(m);
                } else if (mapped && m.overflow && m.running &&
                           GLib.get_monotonic_time() > m.runEnd + 1500000) {
                    this._refreshMarquee(m);
                } else if (!mapped && m.running) {
                    this._stopMarquee(m);
                }
            } catch (e) {}
        }
    }

    _setMarqueeText(m, text) {
        if (!m) return;
        text = text ?? '';
        if (m.text === text) return;   // repeated MPRIS updates must not restart the scroll
        m.text = text;
        m.labelA.text = text;
        m.labelB.text = text;
        this._refreshMarquee(m);
    }

    // Deterministic geometry: cover + gap + text column == page width, and the
    // cover grows (84..112) to use the height left over by the progress row.
    _layoutMediaGeometry() {
        if (!this._mediaRight || !this._titleMarquee) return;
        try {
            const s = this._contentScale();
            // Same insets as _applyContentScale (12 left + 8 right).
            const pageW = (this._expandedWidth - 20) / s;
            const pageH = (this._expandedHeight - 16) / s;
            const art = Math.max(MEDIA_ART_MIN, Math.min(MEDIA_ART_MAX,
                Math.floor(pageH - MEDIA_TOP_PAD - MEDIA_PROGRESS_H - 2)));
            const textW = Math.max(80, Math.floor(pageW - MEDIA_PAD_L - MEDIA_PAD_R - art - MEDIA_GAP));
            this._mediaArtSize = art;
            this._mediaRight.set_size(textW, art);
            // The column sits right of the cover, so its center is (art+gap)/2
            // right of the bar's/island's center. Shift the controls back so
            // they are centered on the progress bar.
            if (this._mediaControlsRow) this._mediaControlsRow.translation_x = -(art + MEDIA_GAP) / 2;
            this._applyArtSize(art);
            // Progress bar: an EXPLICIT width. Its fill/thumb children report
            // their own extents upward, so with a flexible width the thumb
            // (which overhangs the track end) made the bar a few px wider on
            // every update while pinned at 100% (song-change lag), until it
            // pushed the duration label out of the island.
            if (this._progressHitArea) {
                const barW = Math.max(60, Math.floor(
                    pageW - MEDIA_PAD_L - MEDIA_PAD_R - 2 * MEDIA_TS_W - 2 * MEDIA_ROW_SPACING));
                if (this._progressBarW !== barW) {
                    this._progressBarW = barW;
                    this._progressHitArea.x_expand = false;
                    this._progressHitArea.set_width(barW);
                    this._lastFillWidth = -1;   // re-evaluate the fill for the new width
                }
            }
            for (const m of [this._titleMarquee, this._artistMarquee]) {
                if (m.width === textW) continue;
                m.width = textW;
                m.viewport.set_width(textW);
                this._refreshMarquee(m);
            }
        } catch (e) {}
    }

    _buildMediaPage() {
        this._mediaPage = makeBox({
            style_class: 'dynamic-island-media-row',
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });

        // Upper region: artwork (left) + right column (metadata top, controls
        // centered) - independent of the bottom progress region.
        const upperRow = makeBox({
            style_class: 'dynamic-island-media-upper',
            vertical: false,
            x_expand: true,
            y_expand: false,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
        });

        this._albumArtBox = new St.Widget({
            style_class: 'dynamic-island-art-box',
            layout_manager: new Clutter.BinLayout(),
            x_expand: false,
            y_expand: false,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
            clip_to_allocation: true,
        });
        this._albumArtBox.set_size(MEDIA_ART_MAX - 4, MEDIA_ART_MAX - 4);
        this._artIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_size: 48,
            style_class: 'dynamic-island-art-fallback-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._albumArtBox.add_child(this._artIcon);
        this._artFreeArea = new St.DrawingArea({
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._trackSignal(this._artFreeArea, 'repaint', () => this._paintFreeArt());
        this._trackSignal(this._artFreeArea, 'notify::allocation', () => {
            try {
                if (this._artFreeArea.visible) this._artFreeArea.queue_repaint();
            } catch (e) {}
        });
        this._albumArtBox.add_child(this._artFreeArea);
        upperRow.add_child(this._albumArtBox);

        // Right column: exactly as tall as the cover. Fixed-width text
        // viewports on top (marquee, can never widen the row), playback
        // controls centered in the column and bottom-aligned with the cover.
        const rightColumn = makeBox({
            style_class: 'dynamic-island-media-right',
            vertical: true,
            x_expand: false,
            y_expand: false,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        this._mediaRight = rightColumn;

        this._titleMarquee = this._createMarqueeLine('dynamic-island-track-title', MEDIA_TITLE_H);
        this._artistMarquee = this._createMarqueeLine('dynamic-island-track-artist', MEDIA_ARTIST_H);
        this._expTitleLabel = this._titleMarquee.labelA;
        this._expArtistLabel = this._artistMarquee.labelA;
        this._setMarqueeText(this._titleMarquee, 'No active playback');
        this._setMarqueeText(this._artistMarquee, '');
        rightColumn.add_child(this._titleMarquee.viewport);
        rightColumn.add_child(this._artistMarquee.viewport);

        this._prevBtn = new St.Button({
            style_class: 'dynamic-island-control-btn',
            child: new St.Icon({ icon_name: 'media-skip-backward-symbolic', icon_size: 16 }),
            reactive: true,
            can_focus: false,
        });
        this._trackSignal(this._prevBtn, 'clicked', () => { this._pulseButton(this._prevBtn); this._mediaPrevious(); });

        this._playBtn = new St.Button({
            style_class: 'dynamic-island-play-btn',
            child: new St.Icon({ icon_name: 'media-playback-start-symbolic', icon_size: 18 }),
            reactive: true,
            can_focus: false,
        });
        this._trackSignal(this._playBtn, 'clicked', () => { this._pulseButton(this._playBtn); this._mediaPlayPause(); });

        this._nextBtn = new St.Button({
            style_class: 'dynamic-island-control-btn',
            child: new St.Icon({ icon_name: 'media-skip-forward-symbolic', icon_size: 16 }),
            reactive: true,
            can_focus: false,
        });
        this._trackSignal(this._nextBtn, 'clicked', () => { this._pulseButton(this._nextBtn); this._mediaNext(); });

        this._trackHoverRedraw(this._prevBtn);
        this._trackHoverRedraw(this._playBtn);
        this._trackHoverRedraw(this._nextBtn);

        const controlsRow = makeBox({
            style_class: 'dynamic-island-media-controls',
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
            y_align: Clutter.ActorAlign.END,
        });
        [this._prevBtn, this._playBtn, this._nextBtn].forEach(btn => {
            btn.x_expand = false;
            btn.x_align = Clutter.ActorAlign.CENTER;
            btn.y_align = Clutter.ActorAlign.CENTER;
            controlsRow.add_child(btn);
        });
        this._mediaControlsRow = controlsRow;
        rightColumn.add_child(controlsRow);

        upperRow.add_child(rightColumn);
        this._mediaPage.add_child(upperRow);

        // Independent bottom region anchored to the bottom.
        const progressContainer = makeBox({
            style_class: 'dynamic-island-progress-row',
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_expand: true,
            y_align: Clutter.ActorAlign.END,
        });

        this._elapsedLabel = new St.Label({
            style_class: 'dynamic-island-timestamp-label',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._progressHitArea = new St.Button({
            style_class: 'dynamic-island-progress-hit-area',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            can_focus: false,
        });
        this._trackHoverRedraw(this._progressHitArea);

        this._progressBarBg = new St.Widget({
            style_class: 'dynamic-island-progress-bg',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
            can_focus: false,
        });
        this._progressHitArea.set_child(this._progressBarBg);

        this._progressTrackInner = new St.Widget({
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._progressBarBg.add_child(this._progressTrackInner);

        this._progressBarFill = new St.Widget({
            style_class: 'dynamic-island-progress-fill',
        });
        this._progressBarFill.set_position(0, 0);
        this._progressBarFill.set_size(0, 5);
        this._progressTrackInner.add_child(this._progressBarFill);

        this._progressThumb = new St.Widget({
            style_class: 'dynamic-island-progress-thumb',
        });
        this._progressThumb.set_size(11, 11);
        this._progressThumb.set_position(-6, -3);
        this._progressTrackInner.add_child(this._progressThumb);

        this._trackSignal(this._progressHitArea, 'button-press-event', (actor, event) => {
            const [x] = event.get_coords();
            const [bx] = actor.get_transformed_position();
            const [bw] = actor.get_transformed_size();
            if (bw > 0) {
                const ratio = Math.max(0, Math.min(1, (x - bx) / bw));
                this._seekToRatio(ratio);
            }
            return Clutter.EVENT_STOP;
        });

        this._durationLabel = new St.Label({
            style_class: 'dynamic-island-timestamp-label',
            text: '0:00',
            y_align: Clutter.ActorAlign.CENTER,
        });

        // Fixed-width timestamp slots: a changing label width (0:00 -> 10:42
        // while a track loads) used to resize the bar from both sides.
        const tsBox = (label, align) => {
            label.x_expand = true;
            label.x_align = align;
            try { label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE; } catch (e) {}
            const b = makeBox({
                vertical: false,
                x_expand: false,
                y_align: Clutter.ActorAlign.CENTER,
            });
            b.set_width(MEDIA_TS_W);
            b.add_child(label);
            return b;
        };
        progressContainer.add_child(tsBox(this._elapsedLabel, Clutter.ActorAlign.START));
        progressContainer.add_child(this._progressHitArea);
        progressContainer.add_child(tsBox(this._durationLabel, Clutter.ActorAlign.END));
        this._mediaPage.add_child(progressContainer);
    }

    _buildNotificationsPage() {
        this._notifPage = makeBox({
            style_class: 'dynamic-island-notif-page',
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            visible: false,
        });
        this._notifMode = 'compact';   // 'compact' = one full-tab card, 'list' = 3 rows + scroll
        this._notifIndex = 0;
        this._notifRows = [];
        this._notifPageH = 0;
        this._notifPageW = 0;
        this._notifRowH = 44;
        this._notifRowPitch = 44;

        // One slot shared by the card and the list; overlays (arrow, clear,
        // scrollbar) live on top of it and survive re-renders.
        this._notifStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            clip_to_allocation: true,
        });
        this._notifCompactBox = makeBox({
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._notifScroll = new St.ScrollView({
            style_class: 'dynamic-island-notif-scroll',
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            // Not reactive on purpose: wheel events must bubble to the island
            // so _scrollTabOrList can scroll this list first and switch tabs
            // at its ends. Our own thin scrollbar (below) shows the position.
            reactive: false,
            visible: false,
        });
        this._notifListBox = makeBox({ vertical: true, x_expand: true });
        this._notifScroll.add_child(this._notifListBox);
        this._notifStack.add_child(this._notifCompactBox);
        this._notifStack.add_child(this._notifScroll);
        this._notifCompactBox._noDragHide = true;
        this._notifScroll._noDragHide = true;

        // Expand/collapse arrow: stays put, flips (down = expand, up = collapse).
        this._notifArrow = new St.Button({
            style_class: 'dynamic-island-notif-arrow',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            reactive: true,
        });
        this._notifArrowIcon = new St.Icon({
            icon_name: 'pan-down-symbolic',
            icon_size: 14,
            style_class: 'dynamic-island-notif-pill-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._notifArrowIcon.set_pivot_point(0.5, 0.5);
        this._notifArrow.set_child(this._notifArrowIcon);
        this._trackSignal(this._notifArrow, 'clicked', () => this._toggleNotifMode());

        // Clear while the list is open (the compact view has its footer pill).
        this._notifRailClear = new St.Button({
            style_class: 'dynamic-island-notif-arrow',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
            reactive: true,
            visible: false,
        });
        this._notifRailClear.set_child(new St.Icon({
            icon_name: 'user-trash-symbolic',
            icon_size: 13,
            style_class: 'dynamic-island-notif-pill-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._trackSignal(this._notifRailClear, 'clicked', () => this._notifClearAll());

        // Thin scrollbar for the list (the only indicator there: no dashes).
        this._notifScrollbar = new St.Widget({
            style_class: 'dynamic-island-notif-scrollbar',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this._notifScrollbar.set_width(3);
        this._notifThumb = new St.Widget({ style_class: 'dynamic-island-notif-scrollthumb' });
        this._notifScrollbar.add_child(this._notifThumb);

        // Overlay layer: no layout manager, children placed explicitly by
        // _positionNotifOverlays (alignment props were not honoured here).
        this._notifOverlay = new St.Widget({ reactive: false, x_expand: true, y_expand: true });
        for (const w of [this._notifScrollbar, this._notifArrow, this._notifRailClear]) {
            w.set_style('margin: 0;');
            this._notifOverlay.add_child(w);
        }
        this._notifStack.add_child(this._notifOverlay);
        this._notifPage.add_child(this._notifStack);

        // Compact footer, at the very bottom: dashes (center) + Clear (right).
        this._notifFooter = new St.Widget({
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.END,
        });
        this._notifFooter.set_height(NOTIF_FOOTER_H);
        this._notifFooter._noDragHide = true;
        this._notifDashes = makeBox({
            style_class: 'dynamic-island-notif-dashes',
            vertical: false,
            x_expand: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
        });
        this._notifClearBtn = new St.Button({
            style_class: 'dynamic-island-notif-clear-mini',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        const clearBox = makeBox({ vertical: false, style: 'spacing: 6px;' });
        clearBox.add_child(new St.Icon({
            icon_name: 'user-trash-symbolic',
            icon_size: 12,
            style_class: 'dynamic-island-notif-pill-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._notifClearLabel = new St.Label({
            text: 'Clear',
            style_class: 'dynamic-island-notif-pill-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        clearBox.add_child(this._notifClearLabel);
        this._notifClearBtn.set_child(clearBox);
        this._notifClearBtn.set_width(76);
        this._trackSignal(this._notifClearBtn, 'clicked', () => this._notifClearAll());
        this._notifFooter.add_child(this._notifDashes);
        this._notifFooter.add_child(this._notifClearBtn);
        this._notifPage.add_child(this._notifFooter);

        // Keep "Now / 5m / 2h" honest while the island sits open.
        const tick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            this._refreshNotifTimes();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(tick);

        this._renderNotifications();
    }

    _buildCalendarPage() {
        this._calendarPage = makeBox({
            style_class: 'dynamic-island-calendar-card',
            vertical: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            clip_to_allocation: true,
            reactive: true,
        });

        const dateBox = makeBox({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._calDayLabel = new St.Label({
            style_class: 'dynamic-island-track-title',
            text: this._formatFullDate(),
        });
        this._calTimeLabel = new St.Label({
            style_class: 'dynamic-island-clock-big-label',
            text: this._formatCurrentTime(),
        });
        this._calNoteLabel = new St.Label({
            style_class: 'dynamic-island-track-artist',
            text: 'No calendar sources connected yet',
        });
        dateBox.add_child(this._calDayLabel);
        dateBox.add_child(this._calTimeLabel);
        dateBox.add_child(this._calNoteLabel);
        this._calendarPage.add_child(dateBox);

        // Weather on the empty right side, backed by libgweather using the
        // same saved location the shell clock uses. Tap opens the Weather
        // app (or Date & Time settings when no weather app is installed).
        this._weatherBtn = new St.Button({
            style_class: 'dynamic-island-weather-btn',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            can_focus: true,
        });
        const weatherBox = makeBox({
            style_class: 'dynamic-island-weather-box',
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._weatherIcon = new St.Icon({
            icon_name: 'weather-overcast-symbolic',
            icon_size: 30,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._weatherTempLabel = new St.Label({
            style_class: 'dynamic-island-track-title',
            text: '—',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._weatherCondLabel = new St.Label({
            style_class: 'dynamic-island-track-artist',
            text: 'Loading…',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._weatherCondLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._weatherCondLabel.set_width(120);
        weatherBox.add_child(this._weatherIcon);
        weatherBox.add_child(this._weatherTempLabel);
        weatherBox.add_child(this._weatherCondLabel);
        this._weatherBtn.set_child(weatherBox);
        this._trackSignal(this._weatherBtn, 'clicked', () => this._openWeatherApp());
        this._calendarPage.add_child(this._weatherBtn);

        // Tap the date side to open the system calendar; taps on the
        // weather button still go to the weather app.
        this._trackSignal(this._calendarPage, 'button-press-event', (actor, event) => {
            try {
                if (this._weatherBtn && this._weatherBtn.visible) {
                    const [x, y] = event.get_coords();
                    const [wx, wy] = this._weatherBtn.get_transformed_position();
                    const [ww, wh] = this._weatherBtn.get_transformed_size();
                    if (x >= wx && x <= wx + ww && y >= wy && y <= wy + wh) {
                        return Clutter.EVENT_PROPAGATE;
                    }
                }
            } catch (e) {}
            this._openCalendarApp();
            return Clutter.EVENT_STOP;
        });
    }

    _buildSystemPage() {
        this._systemPage = makeBox({
            style_class: 'dynamic-island-system-page',
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            clip_to_allocation: true,
        });

        // Rows are owned by _rebuildStatusRows so Settings toggles
        // (network/cpu/ram/battery) can add or remove them live.
        this._rebuildStatusRows();
    }

    // ==================== Battery (UPower) ====================

    _initBatteryMonitor() {
        this._batteryProxy = null;
        this._batteryPropId = null;
        try {
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SYSTEM,
                Gio.DBusProxyFlags.NONE,
                null,
                'org.freedesktop.UPower',
                '/org/freedesktop/UPower/devices/DisplayDevice',
                'org.freedesktop.UPower.Device',
                this._fileReadCancellable,
                (source, result) => {
                    if (!this._islandActor) return;
                    try {
                        this._batteryProxy = Gio.DBusProxy.new_for_bus_finish(result);
                        this._batteryPropId = this._batteryProxy.connect(
                            'g-properties-changed', () => this._updateBatteryStatus());
                    } catch (e) {
                        this._batteryProxy = null;
                    }
                    this._updateBatteryStatus();
                });
        } catch (e) {
            this._batteryProxy = null;
            this._updateBatteryStatus();
        }
    }

    _readBatteryProps() {
        // { present, percent, state } - state follows UPower DeviceState:
        // 1 charging, 2 discharging, 4 fully-charged, 5 pending-charge.
        const out = { present: false, percent: 0, state: 0, available: false };
        try {
            if (!this._batteryProxy) return out;
            out.available = true;
            const present = this._batteryProxy.get_cached_property('IsPresent');
            out.present = present ? !!present.unpack() : false;
            const pct = this._batteryProxy.get_cached_property('Percentage');
            out.percent = pct ? Math.max(0, Math.min(100, Math.round(pct.unpack()))) : 0;
            const state = this._batteryProxy.get_cached_property('State');
            out.state = state ? state.unpack() : 0;
        } catch (e) {}
        return out;
    }

    _batteryLevelIconName(present, percent, charging) {
        if (!present) return 'battery-missing-symbolic';
        const level = Math.min(100, Math.max(0, Math.round(percent / 10) * 10));
        return charging
            ? `battery-level-${level}-charging-symbolic`
            : `battery-level-${level}-symbolic`;
    }

    _updateBatteryStatus() {
        const { present, percent, state, available } = this._readBatteryProps();
        const charging = state === 1 || state === 5;
        const full = state === 4;
        if (this._status_battery_value) {
            if (!available) {
                this._setStatusValue('battery', 'Unavailable', undefined);
            } else if (!present) {
                this._setStatusValue('battery', 'No battery', undefined);
            } else {
                const suffix = charging ? ' · Chg' : full ? ' · Full' : '';
                this._setStatusValue('battery', `${percent}%${suffix}`,
                    charging || full || percent > 20);
            }
        }
        this._updateCollapsedBattery();
    }

    _collapsedBatteryVisible() {
        try {
            if (!this._settings || !this._settings.get_boolean('collapsed-battery')) return false;
        } catch (e) {
            return false;
        }
        try {
            if (!this._batteryProxy) return false;
            const p = this._batteryProxy.get_cached_property('IsPresent');
            return p ? !!p.unpack() : false;
        } catch (e) {
            return false;
        }
    }

    _updateCollapsedBattery() {
        const show = this._collapsedBatteryVisible();
        let iconName = 'battery-missing-symbolic';
        let text = '';
        if (show) {
            const { percent, state } = this._readBatteryProps();
            const charging = state === 1 || state === 5;
            iconName = this._batteryLevelIconName(true, percent, charging);
            text = `${percent}%`;
        }
        let widthChanged = false;
        const pairs = [
            [this._idleBatteryBox, this._idleBatteryIcon, this._idleBatteryLabel],
            [this._playingBatteryBox, this._playingBatteryIcon, this._playingBatteryLabel],
        ];
        for (const [box, icon, label] of pairs) {
            if (!box) continue;
            if (box.visible !== show) {
                box.visible = show;
                widthChanged = true;
            }
            if (show) {
                try {
                    if (icon) icon.icon_name = iconName;
                    if (label) label.text = text;
                } catch (e) {}
            }
        }
        // The pill widens to fit the battery readout; ease handles it.
        if (widthChanged) this._relayout();
    }

    _buildWallpaperPage() {
        this._wallpaperPage = makeBox({
            style_class: 'dynamic-island-wallpaper-page',
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            clip_to_allocation: true,
        });

        // Top: large live thumbnail + title / slide count / filename,
        // mirroring the media tab's art + details arrangement.
        const headerRow = makeBox({
            style_class: 'dynamic-island-wallpaper-header',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._wallpaperThumbBox = new St.Widget({
            style_class: 'dynamic-island-wallpaper-thumb',
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
        });
        this._wallpaperIcon = new St.Icon({
            style_class: 'dynamic-island-wallpaper-icon',
            icon_name: 'image-x-generic-symbolic',
            icon_size: 30,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wallpaperThumbBox.add_child(this._wallpaperIcon);
        // Free-ratio layer (Settings): natural aspect via Cairo, stacked
        // over the square icon; visibility decides which one shows.
        this._wallpaperFreeArea = new St.DrawingArea({
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._trackSignal(this._wallpaperFreeArea, 'repaint', () => this._paintFreeThumb());
        this._trackSignal(this._wallpaperFreeArea, 'notify::allocation', () => {
            try {
                if (this._wallpaperFreeArea.visible) this._wallpaperFreeArea.queue_repaint();
            } catch (e) {}
        });
        this._wallpaperThumbBox.add_child(this._wallpaperFreeArea);

        const titleBox = makeBox({
            vertical: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wallpaperTitleLabel = new St.Label({
            style_class: 'dynamic-island-track-title',
            text: 'Wallpaper Slideshow',
        });
        this._wallpaperSlideLabel = new St.Label({
            style_class: 'dynamic-island-track-artist',
            text: 'Scanning…',
        });
        this._wallpaperSlideLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._wallpaperNameLabel = new St.Label({
            style_class: 'dynamic-island-wallpaper-filename',
            text: '',
        });
        this._wallpaperNameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._wallpaperNameLabel.set_width(300);
        titleBox.add_child(this._wallpaperTitleLabel);
        titleBox.add_child(this._wallpaperSlideLabel);
        titleBox.add_child(this._wallpaperNameLabel);

        headerRow.add_child(this._wallpaperThumbBox);
        headerRow.add_child(titleBox);
        this._wallpaperPage.add_child(headerRow);

        // Bottom: [interval] [prev|play|next centered] [folder].
        const bottomRow = makeBox({
            style_class: 'dynamic-island-wallpaper-bottom-row',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._wallpaperIntervalBtn = new St.Button({
            style_class: 'dynamic-island-clear-btn',
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._trackSignal(this._wallpaperIntervalBtn, 'clicked', () => this._wallpaperCycleInterval());
        this._syncWallpaperIntervalLabel();
        bottomRow.add_child(this._wallpaperIntervalBtn);

        const controlsRow = makeBox({
            style_class: 'dynamic-island-controls-row',
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            y_expand: true,
        });

        this._wallpaperPrevBtn = new St.Button({
            style_class: 'dynamic-island-control-btn',
            child: new St.Icon({ icon_name: 'media-skip-backward-symbolic', icon_size: 16 }),
            reactive: true,
        });
        this._trackSignal(this._wallpaperPrevBtn, 'clicked', () => { this._pulseButton(this._wallpaperPrevBtn); this._wallpaperStep(-1); });

        this._wallpaperPlayBtn = new St.Button({
            style_class: 'dynamic-island-play-btn',
            child: new St.Icon({ icon_name: 'media-playback-start-symbolic', icon_size: 18 }),
            reactive: true,
        });
        this._trackSignal(this._wallpaperPlayBtn, 'clicked', () => { this._pulseButton(this._wallpaperPlayBtn); this._wallpaperTogglePlay(); });

        this._wallpaperNextBtn = new St.Button({
            style_class: 'dynamic-island-control-btn',
            child: new St.Icon({ icon_name: 'media-skip-forward-symbolic', icon_size: 16 }),
            reactive: true,
        });
        this._trackSignal(this._wallpaperNextBtn, 'clicked', () => { this._pulseButton(this._wallpaperNextBtn); this._wallpaperStep(1); });

        controlsRow.add_child(this._wallpaperPrevBtn);
        controlsRow.add_child(this._wallpaperPlayBtn);
        controlsRow.add_child(this._wallpaperNextBtn);
        bottomRow.add_child(controlsRow);
        this._trackHoverRedraw(this._wallpaperPrevBtn);
        this._trackHoverRedraw(this._wallpaperPlayBtn);
        this._trackHoverRedraw(this._wallpaperNextBtn);

        this._wallpaperFolderLabel = new St.Label({
            style_class: 'dynamic-island-wallpaper-filename',
            text: '',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wallpaperFolderLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._wallpaperFolderLabel.set_width(110);
        bottomRow.add_child(this._wallpaperFolderLabel);

        this._wallpaperPage.add_child(bottomRow);
    }

    // Infinite scroll: the notifications list consumes the wheel while it
    // can move; the first tick that can't move crosses into the next tab
    // immediately - one continuous gesture flows list -> end -> next tab,
    // and an empty list never stops the scroll at all.
    _scrollTabOrList(delta) {
        if (this._activeTab === 'cubie') {
            try { this._cubie.scroll(delta); } catch (e) {}
            return Clutter.EVENT_STOP;
        }
        // Compact card has no list to scroll: the wheel just changes tab.
        if (this._notifMode === 'compact') {
            this._cycleTab(delta);
            return Clutter.EVENT_STOP;
        }
        const r = this._scrollNotifList(delta);
        // 'pending' = list not realized yet; consume the event so it doesn't
        // masquerade as a tab-switch on the very first gesture after opening.
        if (r === 'pending') return Clutter.EVENT_STOP;
        if (r === 'scrolled') { this._notifEdge = null; return Clutter.EVENT_STOP; }
        // At an end of the list: spring first. The tab only changes when you keep
        // trying AFTER the spring has settled (the third try); top and bottom
        // keep separate counts.
        const side = delta > 0 ? 'bottom' : 'top';
        const edge = (this._notifEdge = this._notifEdge || {});
        const st = (edge[side] = edge[side] || { at: 0, tries: 0 });
        const now = GLib.get_monotonic_time();
        if (now - st.at < 750000) return Clutter.EVENT_STOP;     // spring still playing
        if (st.tries >= 2) {
            st.tries = 0;
            st.at = 0;
            this._cycleTab(delta);
            return Clutter.EVENT_STOP;
        }
        st.tries++;
        st.at = now;
        this._notifBounce(delta);
        return Clutter.EVENT_STOP;
    }

    // Pull the list past its end, then spring it back: "nothing more here".
    _notifBounce(delta) {
        const box = this._notifListBox;
        if (!box) return;
        const pull = delta > 0 ? -26 : 26;
        try {
            box.remove_all_transitions();
            box.ease({
                translation_y: pull,
                duration: 130,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    box.ease({
                        translation_y: 0,
                        duration: 600,
                        mode: Clutter.AnimationMode.EASE_OUT_BACK,
                    });
                },
            });
        } catch (e) {}
    }

    // Scrolls the notification list one step. Returns 'scrolled' when the
    // list moved, 'end' when already at the edge (or not scrollable), and
    // 'pending' when the ScrollView hasn't been realized yet (upper/page
    // still 0). 'pending' must NOT be treated as 'end' by the caller, or the
    // very first scroll gesture on a freshly-opened notifications tab - before
    // the first allocation lands - gets misread as a tab-switch instead of
    // scrolling the list.
    _scrollNotifList(delta) {
        try {
            const adj = this._notifScroll ? this._notifScroll.get_vadjustment() : null;
            if (!adj) return 'pending';
            const lower = adj.lower ?? 0;
            const upper = adj.upper ?? 0;
            const page = adj.page_size ?? 0;
            // Not realized yet: the adjustment has no dimensions. Ask for a
            // relayout so the next tick has real numbers, and report 'pending'
            // so the caller consumes the event without switching tabs.
            if (page <= 0 && upper <= 0) {
                try { this._notifScroll.queue_relayout(); } catch (e) {}
                return 'pending';
            }
            if (upper - lower <= page) return 'end';
            const max = upper - page;
            const target = Math.min(max, Math.max(lower, adj.value + delta * (this._notifRowPitch || 48)));
            if (target === adj.value) return 'end';
            adj.value = target;
            this._updateNotifScrollbar();
            return 'scrolled';
        } catch (e) {
            return 'pending';
        }
    }

    _cycleTab(delta) {
        if (this._activeTab === 'cubie') return;   // hidden tab: not reachable from the pill
        const now = GLib.get_monotonic_time();
        // Light debounce: fast enough to feel continuous, slow enough that
        // one swipe doesn't race through every tab.
        if (this._lastScrollCycle && (now - this._lastScrollCycle) < 150000) return;
        this._lastScrollCycle = now;

        const vis = this._visibleTabs();
        const idx = vis.indexOf(this._activeTab);
        const nextIdx = ((idx < 0 ? 0 : idx) + delta + vis.length) % vis.length;
        this._switchTab(vis[nextIdx], delta);
    }

    _buildStatusRow(key, label) {
        const row = makeBox({
            style_class: 'dynamic-island-status-row',
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const dot = new St.Widget({
            style_class: 'dynamic-island-status-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const labelWidget = new St.Label({
            style_class: 'dynamic-island-status-label',
            text: label,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        labelWidget.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const valueWidget = new St.Label({
            style_class: 'dynamic-island-status-value-text',
            text: '—',
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.END,
        });
        // Values are short ("Connected", "87%"...) but ellipsize defensively
        // and cap the width so nothing can ever push past the pill's rounded
        // edge, regardless of locale/string length.
        valueWidget.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        valueWidget.set_width(112);

        row.add_child(dot);
        row.add_child(labelWidget);
        row.add_child(valueWidget);
        this[`_status_${key}_dot`] = dot;
        this[`_status_${key}_value`] = valueWidget;
        return row;
    }

    // Hover must not fight a drag-to-hide: the island stays hidden until the
    // user asks for it again, even if the pointer happens to sit where it was.
    // Safety net for every hover-opened island (pill or Cubie): poll the pointer
    // and close once it has been outside for ~0.5s. The island often opens
    // underneath a resting cursor and then never receives a "leave" event, which
    // used to leave it stuck open. Notification pop-ups are unaffected (they are
    // not hover-opened and have their own timer).
    _startHoverWatch() {
        this._stopHoverWatch();
        this._hwOut = 0;
        this._hwUntil = GLib.get_monotonic_time() + 900000;   // let it finish unfolding
        this._hoverWatchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            if (!this._islandActor || !this._isExpanded) { this._hoverWatchId = 0; return GLib.SOURCE_REMOVE; }
            if (GLib.get_monotonic_time() < this._hwUntil) return GLib.SOURCE_CONTINUE;
            try {
                const [x, y] = global.get_pointer();
                const [ix, iy] = this._islandActor.get_transformed_position();
                const [iw, ih] = this._islandActor.get_transformed_size();
                const m = 4;
                let inside = x >= ix - m && x <= ix + iw + m && y >= iy - m && y <= iy + ih + m;
                if (!inside && this._cubie && this._cubie.containsPoint(x, y)) inside = true;
                if (inside) this._hwOut = 0;
                else if (++this._hwOut >= 2) {
                    this._hoverWatchId = 0;
                    this.collapse();
                    return GLib.SOURCE_REMOVE;
                }
            } catch (e) {}
            return GLib.SOURCE_CONTINUE;
        });
    }

    // Snap the island back to its resting pill if a collapse was interrupted.
    // After any expand / collapse / resize: if the island did not end at its
    // intended size (an interrupted animation), put it there. Without this a
    // collapsed pill could stay stretched tall until the next hover.
    _scheduleSizeCheck(tries = 0, confirm = false) {
        if (this._sizeCheckId) { try { GLib.source_remove(this._sizeCheckId); } catch (e) {} this._sizeCheckId = 0; }
        this._sizeCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 750, () => {
            this._sizeCheckId = 0;
            const a = this._islandActor;
            if (!a) return GLib.SOURCE_REMOVE;
            try {
                this._resetIslandTransforms(false);
                if (Math.abs(a.scale_x - 1) > 0.01 || Math.abs(a.scale_y - 1) > 0.01) {
                    if (tries < 4) this._scheduleSizeCheck(tries + 1);   // still animating
                    else this._resetIslandTransforms(true);              // stuck: put it upright
                    return GLib.SOURCE_REMOVE;
                }
                // Only act on a mismatch that is still there on a second look, so
                // an ordinary width change (new title, etc.) is never "corrected".
                const mismatch = this._isExpanded
                    ? (Math.abs(a.height - this._expandedHeight) > 3 || Math.abs(a.width - this._expandedWidth) > 3)
                    : (Math.abs(a.width - this._getCollapsedTargetWidth()) > 6 || Math.abs(a.height - this._collapsedHeight) > 3);
                if (mismatch && !confirm) { this._scheduleSizeCheck(tries, true); return GLib.SOURCE_REMOVE; }
                if (!mismatch) return GLib.SOURCE_REMOVE;
                if (this._isExpanded) {
                    {
                        a.ease({
                            width: this._expandedWidth, height: this._expandedHeight,
                            duration: 180, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                    }
                } else {
                    this._settleIsland();
                }
            } catch (e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    _settleIsland() {
        const a = this._islandActor;
        if (!a || this._isExpanded) return;
        try {
            a.remove_all_transitions();
            a.scale_x = 1;
            a.scale_y = 1;
            a.translation_x = 0;
            a.translation_y = 0;
            this._setAnimating(false);
            this._relayout();
        } catch (e) {}
    }

    _stopHoverWatch() {
        if (this._hoverWatchId) {
            try { GLib.source_remove(this._hoverWatchId); } catch (e) {}
            this._hoverWatchId = 0;
        }
    }

    _handleHoverEnter() {
        if (!this._isExpanded) this._pillMorph('hover');
        if (this._dragHidden) return;
        // NOTE: a pending notification auto-collapse is intentionally NOT
        // cleared here. The island frequently expands underneath a resting
        // cursor, which fires hover-enter; clearing the timer here left the
        // island stuck open. The timer re-arms itself while hovered (see
        // _scheduleNotifCollapse) so it still collapses after the pointer
        // leaves.
        if (this._leaveDebounceTimeout) {
            GLib.source_remove(this._leaveDebounceTimeout);
            this._leaveDebounceTimeout = null;
        }
        if (!this._isExpanded && this._getSettingBool('hover-expand', true)) {
            this.expand();
            this._startHoverWatch();
        }
        // A hover change damages only the hovered element's box. The blur
        // sits behind it and, on that partial repaint, would re-blur the
        // island's own stale pixels (the rectangular blur around the play
        // button). A full-stage repaint gives the blur a clean backdrop.
        this._repaintBackdrop();
    }

    // Repaint just the blur layer (not the whole screen stage) when hover or
    // transition states settle, so RoundedBlurEffect catches clean backdrop.
    _repaintBackdrop() {
        try {
            if (this._blurLayer && this._blurLayer.mapped) {
                this._blurLayer.queue_redraw();
            }
        } catch (e) {}
    }

    // Auto-collapse after a notification: the island pops open on arrival, then
    // returns to its pill after `notif-collapse-time` seconds unless the user
    // is interacting with it. 0 disables the auto-collapse.
    _scheduleNotifCollapse() {
        this._clearNotifCollapse();
        let secs = 5;
        try { secs = this._settings ? this._settings.get_int('notif-collapse-time') : 5; } catch (e) {}
        if (secs <= 0) return;
        this._notifCollapseTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._notifCollapseTimer = null;
            if (!this._islandActor || !this._isExpanded) return GLib.SOURCE_REMOVE;
            // Leave it open while the pointer is over the island, but re-arm so
            // it still collapses shortly after the pointer leaves. (Previously
            // the timer was simply dropped here, so a cursor resting where the
            // island expanded kept it open forever.)
            let hovering = false;
            try { hovering = this._islandActor.get_hover(); } catch (e) {}
            if (hovering) {
                this._scheduleNotifCollapse();
                return GLib.SOURCE_REMOVE;
            }
            this.collapse();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearNotifCollapse() {
        if (this._notifCollapseTimer) {
            try { GLib.source_remove(this._notifCollapseTimer); } catch (e) {}
            this._notifCollapseTimer = null;
        }
    }

    // Any hoverable island control can damage just its own box; the frost
    // behind it must re-sample a clean backdrop, so a hover change forces a
    // full-stage repaint.
    _trackHoverRedraw(actor) {
        if (!actor) return;
        this._trackSignal(actor, 'notify::hover', () => this._repaintBackdrop());
    }

    _handleHoverLeave() {
        if (this._dragHidden) return;
        if (this._leaveDebounceTimeout) {
            GLib.source_remove(this._leaveDebounceTimeout);
            this._leaveDebounceTimeout = null;
        }
        this._repaintBackdrop();
        this._leaveDebounceTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => {
            this._leaveDebounceTimeout = null;
            if (!this._islandActor || !this._isExpanded) return GLib.SOURCE_REMOVE;

            let isInside = false;
            try {
                const [x, y] = global.get_pointer ? global.get_pointer() : [-1, -1];
                const [ix, iy] = this._islandActor.get_transformed_position();
                const [iw, ih] = this._islandActor.get_transformed_size();
                if (x >= ix && x <= ix + iw && y >= iy && y <= iy + ih) {
                    isInside = true;
                }
                // The Cubie is part of the island: hovering it keeps the island open.
                if (!isInside && this._cubie && this._cubie.containsPoint(x, y)) isInside = true;
            } catch (e) {
                isInside = this._islandActor.hover || this._islandActor.has_pointer;
            }

            if (!isInside && this._isExpanded) {
                this.collapse();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Single source of truth for tab keys -> page actors.
    _tabPages() {
        return {
            media: this._mediaPage,
            notifications: this._notifPage,
            calendar: this._calendarPage,
            system: this._systemPage,
            wallpaper: this._wallpaperPage,
            // Hidden tab: only ever shown by hovering the Cubie, never by tab cycling.
            cubie: this._cubie ? this._cubie._page : null,
        };
    }

    _pushTabEnabled(key, fallback) {
        try {
            if (this._settings) return this._settings.get_boolean(`push-${key}`);
        } catch (e) {}
        return fallback;
    }

    // Most-recently-active priority tab wins; inactive ones (stale
    // notification, paused media, stopped slideshow) don't compete, so the
    // fallback chain naturally lands on the second-last working tab.
    _pickPushTab() {
        const now = GLib.get_monotonic_time();
        const cands = [];
        try {
            const vis = this._visibleTabs();
            if (this._pushTabEnabled('notifications', true)
                && this._lastNotifTime && (now - this._lastNotifTime) < 5000000
                && vis.includes('notifications')) {
                cands.push(['notifications', this._lastNotifTime]);
            }
            if (this._pushTabEnabled('media', true)
                && this._mediaState.status === 'Playing'
                && vis.includes('media')) {
                cands.push(['media', this._lastMediaPlayTime || 0]);
            }
            if (this._pushTabEnabled('wallpaper', false)
                && this._wallpaperPlaying
                && vis.includes('wallpaper')) {
                cands.push(['wallpaper', this._lastWallpaperPlayTime || 0]);
            }
        } catch (e) {}
        if (!cands.length) return null;
        cands.sort((a, b) => b[1] - a[1]);
        return cands[0][0];
    }

    _switchTab(tabKey, delta = 0, instant = false) {
        // The app tab belongs to the Cubie: nothing else may land on it.
        if (tabKey === 'cubie' && !(this._cubie && this._cubie._open)) {
            const prev = this._cubie && this._cubie._prevTab;
            tabKey = (prev && prev !== 'cubie') ? prev : 'media';
            delta = 0;
            instant = true;
        }
        const pages = this._tabPages();
        if (tabKey === this._activeTab && !instant) return;
        if (this._activeTab === 'notifications' && tabKey !== 'notifications') this._notifLeave();
        const oldPage = pages[this._activeTab];
        const newPage = pages[tabKey];
        this._activeTab = tabKey;

        // Immediately hide and clean any page that is neither oldPage nor newPage
        for (const [key, page] of Object.entries(pages)) {
            if (!page) continue;
            if (key !== tabKey && page !== oldPage) {
                // A page still rolling away from a previous quick scroll keeps
                // going (it hides itself when done) instead of popping out.
                if (page._rolling && page.visible) continue;
                try { page.remove_all_transitions(); } catch (e) {}
                page.visible = false;
                page.opacity = 0;
                page.translation_x = 0;
                page.translation_y = 0;
                page.scale_x = 1;
                page.scale_y = 1;
                page._rolling = false;
            }
        }

        if (instant || !oldPage || !newPage || oldPage === newPage || !this._animationsEnabled() || !this._animOn('tabs')) {
            for (const [key, page] of Object.entries(pages)) {
                if (!page) continue;
                try { page.remove_all_transitions(); } catch (e) {}
                page.visible = (key === tabKey);
                page.opacity = 255;
                page.translation_x = 0;
                page.translation_y = 0;
                page.scale_x = 1;
                page.scale_y = 1;
                page._rolling = false;
            }
            return;
        }

        const dir = delta >= 0 ? 1 : -1;
        const classic = this._tabAnimationMode() === 'classic';
        // Scrolling fast? Shorter, firmer motion so it keeps up with the wheel.
        const nowT = GLib.get_monotonic_time();
        const fast = (nowT - (this._lastTabSwitchAt || 0)) < 320000;
        this._lastTabSwitchAt = nowT;

        try { oldPage.remove_all_transitions(); } catch (e) {}
        try { newPage.remove_all_transitions(); } catch (e) {}
        oldPage._rolling = false;
        newPage._rolling = false;

        // The new styles (tab-transitions.js): glide, depth, pop, flip, warp, cascade, elastic, random.
        const styleKey = this._tabStyle();
        if (this._tabAnimator && (TAB_STYLES.includes(styleKey) || styleKey === 'random')) {
            this._tabAnimator.setStyle(styleKey);
            this._tabAnimator.setSpeed(this._animFactor());
            this._tabAnimator.switchPages(oldPage, newPage, dir);
            const ms = Math.round(900 * Math.max(0.4, this._animFactor()));
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { this._afterTabSwitch(tabKey); return GLib.SOURCE_REMOVE; });
            return;
        }

        const settle = (page) => {
            page.opacity = 255;
            page.translation_x = 0;
            page.translation_y = 0;
            page.scale_x = 1;
            page.scale_y = 1;
        };
        const finishNew = () => {
            settle(newPage);
            // Double safety: guarantee all inactive pages are strictly hidden
            for (const [k, p] of Object.entries(pages)) {
                if (k !== tabKey && p && !p._rolling) {
                    try { p.remove_all_transitions(); } catch (e) {}
                    p.visible = false;
                    settle(p);
                }
            }
            if (tabKey === 'media') {
                for (const mm of [this._titleMarquee, this._artistMarquee]) if (mm) this._refreshMarquee(mm);
            }
            if (tabKey === 'media' && this._isExpanded) {
                const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
                if (active) this._fetchPositionAsync(active);
                this._lastFillWidth = -1;
                this._pollActivePlayerPosition();
            }
        };

        if (classic) {
            // ---- Calm wave -------------------------------------------------
            // Pages drift sideways on a slow sine swell: the old one slides off
            // while rising on the crest, the next one slides in from the other
            // side, dips through the trough and glides to rest. No overshoot,
            // just one long, even motion.
            const SINE_IN_OUT = Clutter.AnimationMode.EASE_IN_OUT_SINE;
            const k = fast ? 0.7 : 1;
            const amp = 9;                      // height of the swell
            const tok = (newPage._waveTok = (newPage._waveTok || 0) + 1);

            oldPage._rolling = true;
            oldPage.ease({
                translation_x: -64 * dir,
                duration: Math.round(420 * k),
                mode: SINE_IN_OUT,
                onComplete: () => {
                    oldPage._rolling = false;
                    if (oldPage === pages[this._activeTab]) return;
                    oldPage.visible = false;
                    settle(oldPage);
                },
            });
            oldPage.ease({
                translation_y: -amp,
                duration: Math.round(420 * k),
                mode: Clutter.AnimationMode.EASE_OUT_SINE,
            });
            oldPage.ease({
                opacity: 0,
                duration: Math.round(280 * k),
                mode: Clutter.AnimationMode.EASE_OUT_SINE,
            });

            newPage.visible = true;
            newPage.opacity = 0;
            newPage.translation_x = 84 * dir;
            newPage.translation_y = amp;
            newPage.ease({
                translation_x: 0,
                duration: Math.round(560 * k),
                mode: Clutter.AnimationMode.EASE_OUT_SINE,
            });
            newPage.ease({
                opacity: 255,
                duration: Math.round(380 * k),
                delay: Math.round(70 * k),
                mode: Clutter.AnimationMode.EASE_OUT_SINE,
            });
            // Vertical swell: down-slope to the trough, then up to rest.
            newPage.ease({
                translation_y: -amp * 0.55,
                duration: Math.round(280 * k),
                mode: SINE_IN_OUT,
                onComplete: () => {
                    if (newPage._waveTok !== tok) return;
                    newPage.ease({
                        translation_y: 0,
                        duration: Math.round(300 * k),
                        mode: SINE_IN_OUT,
                        onComplete: () => { if (newPage._waveTok === tok) finishNew(); },
                    });
                },
            });
            return;
        }

        // ---- Rolling drum --------------------------------------------------
        // The pages sit on a vertical cylinder. Turning it carries the old page
        // up (or down) and around the back - foreshortened and fading as it
        // goes edge-on - while the next page rolls in from the opposite side,
        // overshoots its resting spot slightly and settles with a soft rebound.
        // Quick successive scrolls retarget from the CURRENT state of each
        // page, so the drum keeps turning smoothly instead of restarting.
        const THETA = 62 * Math.PI / 180;
        const H = Math.max(60, this._pagesContainer ? this._pagesContainer.height : 134);
        const rollY = H * 0.5 * Math.sin(THETA);    // distance travelled around the drum
        const flat = Math.cos(THETA);               // height left when seen edge-on
        const k = fast ? 0.72 : 1;
        for (const p of [oldPage, newPage]) {
            try { p.set_pivot_point(0.5, 0.5); } catch (e) {}
        }

        oldPage._rolling = true;
        oldPage.ease({
            translation_y: -rollY * dir,
            scale_y: flat,
            scale_x: 0.94,
            duration: Math.round(260 * k),
            mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            onComplete: () => {
                oldPage._rolling = false;
                if (oldPage === pages[this._activeTab]) return;   // scrolled back onto it
                oldPage.visible = false;
                settle(oldPage);
            },
        });
        oldPage.ease({
            opacity: 0,
            duration: Math.round(210 * k),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        newPage.visible = true;
        newPage.opacity = 0;
        newPage.translation_x = 0;
        newPage.translation_y = rollY * dir;
        newPage.scale_y = flat;
        newPage.scale_x = 0.94;
        newPage.ease({
            translation_y: 0,
            scale_y: 1,
            scale_x: 1,
            duration: Math.round(440 * k),
            // Soft rebound (overshoot + settle); firm cubic when scrolling fast
            // so the bounces don't pile up.
            mode: fast ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_OUT_BACK,
            onComplete: finishNew,
        });
        newPage.ease({
            opacity: 255,
            duration: Math.round(230 * k),
            delay: Math.round(45 * k),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    // ===================== Animation settings (Animations page) =====================
    _animKey(k) {
        try { return !!(this._settings && this._settings.settings_schema.has_key(k)); } catch (e) { return false; }
    }
    _animStr(k, d) { try { if (this._animKey(k)) return this._settings.get_string(k); } catch (e) {} return d; }
    _animBool(k, d) { try { if (this._animKey(k)) return this._settings.get_boolean(k); } catch (e) {} return d; }
    _animNum(k, d) { try { if (this._animKey(k)) return this._settings.get_double(k); } catch (e) {} return d; }
    _animOn(part) { return this._animBool(`anim-${part}-on`, true); }
    // Duration multiplier handed to the animators (0 = instant): 1 / speed.
    _animFactor() {
        if (!this._animationsEnabled()) return 0;
        return 1 / Math.min(2, Math.max(0.5, this._animNum('anim-speed', 1)));
    }
    _tabStyle() { try { return this._settings.get_string('tab-animation'); } catch (e) { return 'modern'; } }

    _initAnimations() {
        try {
            this._tabAnimator = new TabAnimator({ style: 'glide', speed: this._animFactor() });
            this._pillAnim = new PillAnimations(this._islandActor, { speed: this._animFactor() });
        } catch (e) { console.error('Animations init failed', e); }
        this._fxState = null;
        this._applyAnimSettings();
    }

    _applyAnimSettings() {
        const f = this._animFactor();
        try {
            if (this._tabAnimator) {
                this._tabAnimator.setSpeed(this._animOn('tabs') ? f : 0);
                const st = this._tabStyle();
                if (TAB_STYLES.includes(st) || st === 'random') this._tabAnimator.setStyle(st);
            }
            if (this._pillAnim) this._pillAnim.speed = this._animOn('pill') ? f : 0;
        } catch (e) {}
        this._fxState = null;
        this._syncPillIdleFx();
        try { if (this._cubie) this._cubie.refreshStyle(); } catch (e) {}
    }

    // A morph (rotation / shift / scale) that gets interrupted by the expand or
    // collapse animation would stay frozen mid-way, e.g. the island left tilted.
    _resetIslandTransforms(full = false) {
        const a = this._islandActor;
        if (!a || this._dragHidden) return;
        try {
            if (Math.abs(a.rotation_angle_z) > 0.01) a.rotation_angle_z = 0;
            if (Math.abs(a.translation_x) > 0.01) a.translation_x = 0;
            if (Math.abs(a.translation_y) > 0.01 && Math.abs(a.translation_y) < 15) a.translation_y = 0;
            if (full && !a.has_style_class_name('animating')) {
                const breathing = typeof this._fxState === 'string' && this._fxState.startsWith('true');
                if (!breathing && (Math.abs(a.scale_x - 1) > 0.005 || Math.abs(a.scale_y - 1) > 0.005)) {
                    a.scale_x = 1;
                    a.scale_y = 1;
                }
            }
        } catch (e) {}
    }

    // kind: 'hover' | 'notify' | 'track' (each mapped to a morph in settings).
    _pillMorph(kind) {
        const p = this._pillAnim;
        if (!p || !this._animOn('pill') || !this._animationsEnabled()) return;
        const name = this._animStr(`anim-pill-${kind}`, 'none');
        if (!name || name === 'none') return;
        // The island is about to open on hover anyway: a morph would fight the expand.
        if (kind === 'hover' && this._getSettingBool('hover-expand', true)) return;
        const run = () => {
            const a = this._islandActor;
            if (!a || a.has_style_class_name('animating')) return;
            try { p.morph(name); } catch (e) {}
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => { this._resetIslandTransforms(false); return GLib.SOURCE_REMOVE; });
        };
        // A notification opens the island at the same moment: let it open first.
        if (kind === 'notify') {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 750, () => { run(); return GLib.SOURCE_REMOVE; });
        } else {
            run();
        }
    }

    // Breathing while idle + collapsed, beat pulse while music plays. Re-evaluated
    // only when the relevant state changes.
    _syncPillIdleFx() {
        const p = this._pillAnim;
        if (!p) return;
        const on = this._animOn('pill') && this._animationsEnabled();
        const collapsed = !this._isExpanded && !this._dragHidden;
        const playing = !!(this._mediaState && this._mediaState.hasPlayer && this._mediaState.status === 'Playing');
        const breathe = on && collapsed && this._animBool('anim-pill-breathe', false);
        const beat = on && collapsed && playing && this._animBool('anim-pill-beat', false);
        const key = `${breathe}|${beat}`;
        if (key === this._fxState) return;
        this._fxState = key;
        try { p.breathe(breathe); } catch (e) {}
        try { if (beat) p.startBeat(112); else p.stopBeat(); } catch (e) {}
    }

    _setClockText(label, text) {
        if (!label) return;
        if (this._pillAnim && !this._isExpanded && label.text && label.text !== text &&
            this._animOn('pill') && this._animationsEnabled() && this._animBool('anim-pill-roll', true)) {
            try { this._pillAnim.rollText(label, text); return; } catch (e) {}
        }
        label.text = text;
    }

    // After a tab-transitions.js switch finishes: what the old finishNew did for the media tab.
    _afterTabSwitch(tabKey) {
        if (tabKey !== this._activeTab) return;
        if (tabKey === 'media') {
            for (const mm of [this._titleMarquee, this._artistMarquee]) if (mm) this._refreshMarquee(mm);
            if (this._isExpanded) {
                const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
                if (active) this._fetchPositionAsync(active);
                this._lastFillWidth = -1;
                this._pollActivePlayerPosition();
            }
        }
    }

    _tabAnimationMode() {
        try {
            if (this._settings && this._settings.get_string('tab-animation') === 'classic') {
                return 'classic';
            }
        } catch (e) {}
        return 'modern';
    }

    // During expand/collapse the island morphs via a scale transform (not a
    // per-frame resize), so the blur layer's logical size is already at its
    // final value. The backdrop blur re-captures and re-blurs the stage on
    // every repaint; because scale_x/scale_y change every frame the compositor
    // repaints constantly during the animation, making the blur visibly
    // flicker.
    //
    // The blur now lives on the island actor itself, so it always covers the
    // island's current size while it scales - no need to disable it during the
    // animation. We only toggle the CSS class (for the box-shadow swap) and,
    // once settled, repaint so the frost re-samples a clean backdrop.
    _setAnimating(isAnimating) {
        if (isAnimating) {
            this._islandActor.add_style_class_name('animating');
        } else {
            this._islandActor.remove_style_class_name('animating');
            this._layoutBlurLayer();
            this._repaintBackdrop();
        }
    }

    // Playing pill: as wide as cover + title need, never narrower than the clock
    // pill and never wider than the maximum.
    _playingPillWidth() {
        const m = this._miniMarquee;
        const max = this._collapsedPlayingWidth, min = this._collapsedIdleWidth;
        if (!m || !m.tw) return max;
        const chrome = 24 + 8 + 20 + 6;      // cover + gap + padding + breathing room
        return Math.max(min, Math.min(max, Math.round(chrome + m.tw)));
    }

    _updateMiniTitle() {
        const m = this._miniMarquee;
        if (!m) return;
        this._setMarqueeText(m, this._mediaState.title || '');
        const vw = Math.max(30, this._playingPillWidth() - 52);
        if (m.width !== vw) {
            m.width = vw;
            m.viewport.set_width(vw);
            this._refreshMarquee(m);
        }
        const target = this._getCollapsedTargetWidth();
        if (target !== this._lastPillW) {
            this._lastPillW = target;
            if (!this._isExpanded) this._relayout();
        }
    }

    _getCollapsedTargetWidth() {
        const playing = this._mediaState.hasPlayer && this._mediaState.status === 'Playing';
        const base = playing ? this._playingPillWidth() : this._collapsedIdleWidth;
        // Room for the optional collapsed battery readout (icon + %).
        return base + (this._collapsedBatteryVisible() ? 46 : 0);
    }

    // Fixed content geometry, derived from the live expanded size so the
    // Size setting always lays out correctly. Delegates to the scaler so
    // content-scale is always honored too.
    _layoutExpandedGeometry() {
        this._applyContentScale();
    }

    _islandSizePresets() {
        return {
            winter: [460, 150],
            autumn: [540, 180],
            summer: [640, 220],
        };
    }

    _applyIslandSize() {
        this._scheduleSizeCheck();
        if (!this._islandActor) return;
        const presets = this._islandSizePresets();
        let mode = 'winter';
        let w = 460;
        let h = 150;
        try {
            if (this._settings) {
                mode = this._settings.get_string('island-size');
                w = Math.min(800, Math.max(320, this._settings.get_int('island-width')));
                h = Math.min(400, Math.max(100, this._settings.get_int('island-height')));
            }
        } catch (e) {}
        if (mode !== 'custom' && presets[mode]) [w, h] = presets[mode];
        this._baseHeight = h;
        h += this._heightBoost || 0;   // notification list grows the island
        this._expandedWidth = w;
        this._expandedHeight = h;
        this._layoutExpandedGeometry();
        this._applyDensity();
        if (this._isExpanded) {
            const primary = Main.layoutManager.primaryMonitor;
            if (primary) {
                const targetX = primary.x + Math.floor((primary.width - w) / 2);
                try {
                    this._islandActor.ease({
                        width: w,
                        height: h,
                        x: targetX,
                        duration: this._easeMs(220),
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                    return;
                } catch (e) {}
            }
        }
        this._relayout();
    }

    _relayout() {
        if (!this._islandActor) return;
        const primary = Main.layoutManager.primaryMonitor;
        if (!primary) return;

        const currentWidth = this._isExpanded ? this._expandedWidth : this._getCollapsedTargetWidth();
        const currentHeight = this._isExpanded ? this._expandedHeight : this._collapsedHeight;

        const targetX = primary.x + Math.floor((primary.width - currentWidth) / 2);
        const targetY = primary.y + 4;

        if (!this._isExpanded) {
            // Ease the pill width when the collapsed content changes shape
            // (idle <-> now-playing) instead of snapping instantly.
            if (Math.round(this._islandActor.width) !== currentWidth ||
                Math.round(this._islandActor.height) !== currentHeight) {
                this._setAnimating(true);
                this._islandActor.ease({
                    width: currentWidth,
                    height: currentHeight,
                    x: targetX,
                    duration: this._easeMs(200),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        this._setAnimating(false);
                        this._layoutBlurLayer();
                    },
                });
            } else {
                this._islandActor.set_position(targetX, targetY);
                this._layoutBlurLayer();
            }
        } else {
            this._islandActor.set_position(targetX, targetY);
        }
    }

    toggleExpand() {
        if (this._isExpanded) {
            this.collapse();
        } else {
            this.expand();
        }
    }

    expand() {
        if (this._isExpanded) return;
        try { if (this._cubie) this._cubie.onIslandExpand(); } catch (e) {}
        this._resetIslandTransforms(false);
        this._scheduleSizeCheck();
        try { if (this._pillAnim) { this._pillAnim.breathe(false); this._pillAnim.stopBeat(); this._fxState = null; } } catch (e) {}
        this._notifResetForExpand();
        this._isExpanded = true;
        // Push to the most recently working tab (notifications, playback,
        // slideshow) before revealing anything.
        try {
            if (this._settings && this._settings.get_boolean('push-enabled')) {
                const target = this._pickPushTab();
                if (target && target !== this._activeTab) {
                    this._switchTab(target, 0, true);
                }
            }
        } catch (e) {}
        this._islandActor.add_style_class_name('expanded');
        if (this._blurLayer) this._blurLayer.add_style_class_name('expanded');
        this._refreshIslandStyle();
        this._setAnimating(true);
        // Force the progress bar to repaint on reveal (change-detection
        // in the ticker would otherwise skip identical first frames).
        this._lastFillWidth = -1;
        this._lastElapsedSec = -1;
        this._animToken = (this._animToken || 0) + 1;
        const tok = this._animToken;
        // Morph time from Settings; box fades run at half pace.
        const morph = this._expandMs();
        const D = this._animationsEnabled() ? morph : 1;
        const F = this._animationsEnabled() ? Math.max(30, Math.round(morph / 2)) : 1;

        const primary = Main.layoutManager.primaryMonitor;
        const targetX = primary.x + Math.floor((primary.width - this._expandedWidth) / 2);
        const targetY = primary.y + 4;

        // Apple-style pop: snap to the final size, then grow with a cheap
        // GPU scale from the top-center pivot. No per-frame relayout (the
        // blur's biggest cost) - just a transform, smooth at 60fps.
        this._islandActor.set_size(this._expandedWidth, this._expandedHeight);
        this._islandActor.set_position(targetX, targetY);
        this._islandActor.scale_x = 0.82;
        this._islandActor.scale_y = 0.82;
        this._islandActor.ease({
            scale_x: 1.0,
            scale_y: 1.0,
            duration: D,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (tok !== this._animToken) return;
                this._setAnimating(false);
                if (this._activeTab === 'media') {
                    const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
                    if (active) this._fetchPositionAsync(active);
                    this._lastFillWidth = -1;
                    this._pollActivePlayerPosition();
                }
            },
        });

        this._collapsedBox.ease({
            opacity: 0,
            duration: F,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (tok !== this._animToken) return;
                this._collapsedBox.visible = false;
            },
        });

        this._expandedBox.visible = true;
        this._expandedBox.opacity = 0;
        this._expandedBox.ease({
            opacity: 255,
            duration: F,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    collapse() {
        if (!this._isExpanded) return;
        this._isExpanded = false;
        this._resetIslandTransforms(false);
        this._scheduleSizeCheck();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => { this._fxState = null; this._syncPillIdleFx(); return GLib.SOURCE_REMOVE; });
        try { if (this._cubie) this._cubie.onIslandCollapse(); } catch (e) {}
        this._clearNotifCollapse();
        this._islandActor.remove_style_class_name('expanded');
        if (this._blurLayer) this._blurLayer.remove_style_class_name('expanded');
        this._refreshIslandStyle();
        this._setAnimating(true);
        this._animToken = (this._animToken || 0) + 1;
        const tok = this._animToken;
        const morph = this._expandMs();
        const D = this._animationsEnabled() ? morph : 1;
        const F = this._animationsEnabled() ? Math.max(30, Math.round(morph / 2)) : 1;

        const primary = Main.layoutManager.primaryMonitor;
        const targetW = this._getCollapsedTargetWidth();
        const targetH = this._collapsedHeight;
        const targetX = primary.x + Math.floor((primary.width - targetW) / 2);
        const targetY = primary.y + 4;

        // Shrink with scale toward the collapsed footprint, then snap the
        // real size once - same cheap-transform trick as expand().
        const [cw, ch] = [this._islandActor.width, this._islandActor.height];
        this._islandActor.ease({
            scale_x: cw > 0 ? targetW / cw : 1.0,
            scale_y: ch > 0 ? targetH / ch : 1.0,
            duration: D,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (tok !== this._animToken) return;
                try {
                    this._islandActor.scale_x = 1.0;
                    this._islandActor.scale_y = 1.0;
                    this._islandActor.set_size(targetW, targetH);
                    this._islandActor.set_position(targetX, targetY);
                    this._layoutBlurLayer();
                } catch (e) {}
                this._setAnimating(false);
                    },
        });

        this._expandedBox.ease({
            opacity: 0,
            duration: F,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (tok !== this._animToken) return;
                this._expandedBox.visible = false;
                this._collapsedBox.visible = true;
                this._collapsedBox.opacity = 0;
                // The chained ping-pong dies while hidden (onComplete never
                // fires off-screen) - restart it now that it's visible again.
                if (this._waveAnimating) {
                    this._waveAnimating = false;
                    this._updateCollapsedView();
                }
                this._collapsedBox.ease({
                    opacity: 255,
                    duration: F,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            },
        });
    }

    // ==================== Media / MPRIS ====================

    _initMediaManager() {
        const nameOwnerSig = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (conn, sender, path, iface, signal, params) => {
                const [busName, oldOwner, newOwner] = params.recursiveUnpack();
                if (busName.startsWith('org.mpris.MediaPlayer2.')) {
                    if (newOwner && !oldOwner) {
                        this._onPlayerFound(busName);
                    } else if (!newOwner && oldOwner) {
                        this._onPlayerVanished(busName);
                    }
                }
            }
        );
        this._dbusSignalIds.push(nameOwnerSig);

        // Pick up players that were already running before the extension enabled.
        try {
            const [names] = Gio.DBus.session.call_sync(
                'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'ListNames', null, null, Gio.DBusCallFlags.NONE, -1, null
            ).recursiveUnpack();
            names.filter(n => n.startsWith('org.mpris.MediaPlayer2.')).forEach(n => this._onPlayerFound(n));
        } catch (e) {}
    }

    _onPlayerFound(busName) {
        if (this._players.has(busName)) return;
        try {
            const PlayerProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_PLAYER_IFACE);
            const proxy = new PlayerProxy(Gio.DBus.session, busName, '/org/mpris/MediaPlayer2');
            const playerData = {
                busName,
                proxy,
                state: {
                    status: 'Stopped', title: 'Unknown', artist: 'Unknown',
                    artUrl: null, length: 0, position: 0, positionStamp: 0,
                    lastPolledPos: 0, lastPolledAt: 0,
                    positionSupported: false, stalled: false,
                    trackId: null, trackGen: 0,
                },
                propId: null,
                seekedId: null,
                trackPollId: null,
                pollInFlight: false,
            };
            playerData.propId = proxy.connect('g-properties-changed', () => this._syncPlayerData(playerData));
            playerData.seekedId = proxy.connectSignal('Seeked', (proxyObj, sender, params) => {
                // GDBus proxy signal callbacks hand us the parameters as a
                // GLib.Variant tuple, not a JS array.
                let positionMicro = null;
                try {
                    const unpacked = params && typeof params.deep_unpack === 'function'
                        ? params.deep_unpack()
                        : params;
                    positionMicro = Array.isArray(unpacked) ? unpacked[0] : unpacked;
                    if (typeof positionMicro === 'object' && positionMicro !== null
                        && typeof positionMicro.unpack === 'function') {
                        positionMicro = positionMicro.unpack();
                    }
                } catch (e) {}
                if (typeof positionMicro !== 'number' || !Number.isFinite(positionMicro)) return;
                const now = GLib.get_monotonic_time();
                playerData.state.position = Math.max(0, positionMicro);
                playerData.state.positionStamp = now;
                playerData.state.lastPolledPos = Math.max(0, positionMicro);
                playerData.state.lastPolledAt = now;
                playerData.state.stalled = false;
                if (this._activePlayerBus === busName) this._updateActivePlayerState();
            });
            this._players.set(busName, playerData);
            this._syncPlayerData(playerData);
        } catch (e) {}
    }

    _onPlayerVanished(busName) {
        const p = this._players.get(busName);
        if (p) {
            if (p.trackPollId) {
                try { GLib.source_remove(p.trackPollId); } catch (e) {}
                p.trackPollId = null;
            }
            if (p.propId && p.proxy) {
                try { p.proxy.disconnect(p.propId); } catch (e) {}
            }
            if (p.seekedId && p.proxy) {
                try { p.proxy.disconnectSignal(p.seekedId); } catch (e) {}
            }
            this._players.delete(busName);
        }
        if (this._activePlayerBus === busName) {
            this._activePlayerBus = null;
            this._electActivePlayer();
        }
    }

    _syncPlayerData(playerData) {
        try {
            const proxy = playerData.proxy;
            const status = proxy.PlaybackStatus || 'Stopped';
            const meta = proxy.Metadata || {};

            let title = 'Unknown Title';
            if (meta['xesam:title']) {
                try {
                    const t = meta['xesam:title'].deep_unpack();
                    if (typeof t === 'string' && t) title = t;
                } catch (e) {}
            }

            let artist = 'Unknown Artist';
            if (meta['xesam:artist']) {
                try {
                    const a = meta['xesam:artist'].deep_unpack();
                    if (Array.isArray(a)) artist = a.filter(x => typeof x === 'string').join(', ') || artist;
                    else if (typeof a === 'string' && a) artist = a;
                } catch (e) {}
            }

            let length = 0;
            if (meta['mpris:length']) {
                try {
                    const l = meta['mpris:length'].deep_unpack();
                    if (typeof l === 'number' && Number.isFinite(l) && l > 0) length = l;
                } catch (e) {}
            }

            let trackId = null;
            if (meta['mpris:trackid']) {
                try {
                    const tid = meta['mpris:trackid'].deep_unpack();
                    if (typeof tid === 'string' && tid) trackId = tid;
                } catch (e) {}
            }

            let artUrl = null;
            if (meta['mpris:artUrl']) {
                try {
                    const u = meta['mpris:artUrl'].deep_unpack();
                    if (typeof u === 'string' && u) artUrl = u;
                } catch (e) {}
            }

            const prevTrackId = playerData.state.trackId;
            const prevTitle = playerData.state.title;
            const prevLength = playerData.state.length;
            const prevStatus = playerData.state.status;
            // Detect track changes via trackId OR title OR significant duration
            // change (browsers like Chrome/Firefox often keep a static trackId
            // across consecutive songs).
            const trackChanged = (!!trackId && !!prevTrackId && trackId !== prevTrackId)
                || (!!prevTitle && prevTitle !== 'Unknown' && prevTitle !== 'Unknown Title'
                    && title !== 'Unknown Title' && title !== prevTitle)
                || (length > 0 && prevLength > 0 && Math.abs(length - prevLength) > 2000000);

            playerData.state.status = status;
            playerData.state.title = title;
            playerData.state.artist = artist;
            playerData.state.artUrl = artUrl;

            const now = GLib.get_monotonic_time();
            if (trackChanged) {
                playerData.state.trackGen = (playerData.state.trackGen || 0) + 1;
                playerData.state.position = 0;
                playerData.state.positionStamp = now;
                playerData.state.lastPolledPos = 0;
                playerData.state.lastPolledAt = now;
                // Hold at 0:00 if the player supports Position polling until it
                // confirms the new track is actively advancing (prevents the bar
                // from running ahead during buffering lag between songs).
                playerData.state.stalled = playerData.state.positionSupported;
                playerData.state.length = length;
                this._lastFillWidth = -1;
                this._lastElapsedSec = -1;

                if (playerData.trackPollId) {
                    try { GLib.source_remove(playerData.trackPollId); } catch (e) {}
                    playerData.trackPollId = null;
                }
                playerData.trackPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => {
                    playerData.trackPollId = null;
                    if (!this._islandActor || this._players.get(playerData.busName) !== playerData) {
                        return GLib.SOURCE_REMOVE;
                    }
                    this._fetchPositionAsync(playerData);
                    return GLib.SOURCE_REMOVE;
                });
            } else {
                if (length > 0) playerData.state.length = length;
                if (status === 'Playing' && prevStatus !== 'Playing') {
                    playerData.state.stalled = false;
                }
                if (status === 'Stopped') {
                    playerData.state.position = 0;
                    playerData.state.positionStamp = now;
                    playerData.state.lastPolledPos = 0;
                    playerData.state.lastPolledAt = now;
                    playerData.state.stalled = true;
                }
            }
            playerData.state.trackId = trackId;

            if (!trackChanged) {
                this._fetchFreshPosition(playerData, false);
            } else {
                this._fetchFreshPosition(playerData, true);
            }

            if (status === 'Playing' || !this._activePlayerBus) {
                this._activePlayerBus = playerData.busName;
            }
            this._updateActivePlayerState();
        } catch (e) {}
    }

    // MPRIS players usually don't emit PropertiesChanged for Position, so grab
    // a fresh value on state changes cleanly via org.freedesktop.DBus.Properties.Get.
    _fetchFreshPosition(playerData, isTrackChange = false) {
        try {
            const connection = playerData.proxy.get_connection();
            const result = connection.call_sync(
                playerData.busName,
                '/org/mpris/MediaPlayer2',
                'org.freedesktop.DBus.Properties',
                'Get',
                new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Position']),
                null,
                Gio.DBusCallFlags.NONE, -1, null
            );
            const [variant] = result.deep_unpack();
            const pos = (variant && typeof variant.unpack === 'function') ? variant.unpack() : variant;
            if (typeof pos === 'number' && Number.isFinite(pos)) {
                const clamped = Math.max(0, pos);
                playerData.state.positionSupported = true;
                // Right on track change, browsers sometimes briefly still return
                // the previous song's ending position for ~200ms before resetting.
                if (isTrackChange && clamped > 5000000) return;
                const now = GLib.get_monotonic_time();
                playerData.state.position = clamped;
                playerData.state.positionStamp = now;
                playerData.state.lastPolledPos = clamped;
                playerData.state.lastPolledAt = now;
                if (playerData.state.length > 0 && clamped >= playerData.state.length) {
                    playerData.state.position = playerData.state.length;
                    playerData.state.stalled = true;
                }
            }
        } catch (e) {
            if (!playerData.state.positionStamp) {
                playerData.state.position = 0;
                playerData.state.positionStamp = GLib.get_monotonic_time();
            }
        }
    }

    // Non-blocking periodic poll of real MPRIS Position while the media tab is
    // visible and playing. Detects stalls/buffering at song-end or track-start
    // lag so the timeline freezes rather than continuing to expand blindly.
    _fetchPositionAsync(playerData) {
        if (!playerData || !playerData.proxy || playerData.pollInFlight) return;
        try {
            const connection = playerData.proxy.get_connection();
            if (!connection) return;
            playerData.pollInFlight = true;
            const callGen = playerData.state.trackGen || 0;
            connection.call(
                playerData.busName,
                '/org/mpris/MediaPlayer2',
                'org.freedesktop.DBus.Properties',
                'Get',
                new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Position']),
                null,
                Gio.DBusCallFlags.NONE,
                -1,
                this._fileReadCancellable || null,
                (conn, res) => {
                    playerData.pollInFlight = false;
                    try {
                        if (!this._islandActor || this._players.get(playerData.busName) !== playerData) return;
                        const result = conn.call_finish(res);
                        if (callGen !== (playerData.state.trackGen || 0)) return;
                        const [variant] = result.deep_unpack();
                        const rawPos = (variant && typeof variant.unpack === 'function') ? variant.unpack() : variant;
                        if (typeof rawPos !== 'number' || !Number.isFinite(rawPos)) return;

                        let pos = Math.max(0, rawPos);
                        const now = GLib.get_monotonic_time();
                        playerData.state.positionSupported = true;

                        const prevPos = playerData.state.lastPolledPos || 0;
                        const dt = playerData.state.lastPolledAt ? (now - playerData.state.lastPolledAt) : 0;
                        if (dt >= 350000) {
                            if (pos < prevPos - 2000000) {
                                // Track jumped back / restarted cleanly.
                                playerData.state.stalled = false;
                            } else if (playerData.state.status === 'Playing' && Math.abs(pos - prevPos) < 150000) {
                                // Position hasn't moved despite Playing status (end-of-track
                                // or next-track buffering lag): freeze timeline.
                                playerData.state.stalled = true;
                            } else if (pos > prevPos + 150000) {
                                playerData.state.stalled = false;
                            }
                        }

                        if (playerData.state.length > 0 && pos >= playerData.state.length) {
                            pos = playerData.state.length;
                            playerData.state.stalled = true;
                        }

                        playerData.state.position = pos;
                        playerData.state.positionStamp = now;
                        playerData.state.lastPolledPos = pos;
                        playerData.state.lastPolledAt = now;

                        if (this._activePlayerBus === playerData.busName) {
                            this._mediaState.position = pos;
                            this._mediaState.positionStamp = now;
                            this._mediaState.stalled = playerData.state.stalled;
                            this._mediaState.positionSupported = true;
                            this._pollActivePlayerPosition();
                        }
                    } catch (e) {}
                }
            );
        } catch (e) {
            playerData.pollInFlight = false;
        }
    }

    _electActivePlayer() {
        let playingCandidate = null;
        let anyCandidate = null;
        for (const [busName, p] of this._players.entries()) {
            if (!anyCandidate) anyCandidate = busName;
            if (p.state.status === 'Playing') {
                playingCandidate = busName;
                break;
            }
        }
        this._activePlayerBus = playingCandidate || anyCandidate || null;
        this._updateActivePlayerState();
    }

    _updateActivePlayerState() {
        const wasPlaying = this._mediaState.status === 'Playing';
        const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
        if (active) {
            this._mediaState.hasPlayer = true;
            if (this._mediaState.title && this._mediaState.title !== active.state.title) this._pillMorph('track');
            this._mediaState.title = active.state.title;
            this._mediaState.artist = active.state.artist;
            this._mediaState.status = active.state.status;
            this._mediaState.length = active.state.length;
            this._mediaState.trackId = active.state.trackId;
            this._mediaState.position = active.state.position;
            this._mediaState.positionStamp = active.state.positionStamp;
            this._mediaState.stalled = !!active.state.stalled;
            this._mediaState.positionSupported = !!active.state.positionSupported;
            this._mediaState.artUrl = active.state.artUrl;
            if (active.state.status === 'Playing' && !wasPlaying) {
                this._lastMediaPlayTime = GLib.get_monotonic_time();
            }

            this._setMarqueeText(this._titleMarquee, active.state.title);
            this._setMarqueeText(this._artistMarquee, active.state.artist);
            if (this._durationLabel) this._durationLabel.text = this._formatDuration(active.state.length);
            if (this._playBtn) {
                this._playBtn.child.icon_name = active.state.status === 'Playing'
                    ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            }
            this._setAlbumArt(active.state.artUrl);
        } else {
            this._mediaState.hasPlayer = false;
            this._mediaState.status = 'Stopped';
            this._mediaState.stalled = true;
            this._mediaState.position = 0;
            this._mediaState.length = 0;
            this._setMarqueeText(this._titleMarquee, 'No active playback');
            this._setMarqueeText(this._artistMarquee, '');
            if (this._durationLabel) this._durationLabel.text = '0:00';
            if (this._elapsedLabel) this._elapsedLabel.text = '0:00';
            if (this._progressBarFill) {
                try { this._progressBarFill.remove_all_transitions(); } catch (e) {}
                this._progressBarFill.set_size(0, 5);
            }
            if (this._progressThumb) {
                try { this._progressThumb.remove_all_transitions(); } catch (e) {}
                this._progressThumb.set_position(-6, -3);
            }
            this._lastFillWidth = 0;
            this._lastElapsedSec = 0;
            if (this._playBtn) this._playBtn.child.icon_name = 'media-playback-start-symbolic';
            this._setAlbumArt(null);
        }
        this._updateCollapsedView();
        this._relayout();
        this._pollActivePlayerPosition();
    }

    _updateCollapsedView() {
        this._syncPillIdleFx();
        const playing = this._mediaState.hasPlayer && this._mediaState.status === 'Playing';
        if (this._collapsedIdleRow) this._collapsedIdleRow.visible = !playing;
        if (this._collapsedPlayingRow) this._collapsedPlayingRow.visible = playing;
        if (playing) {
            this._updateMiniTitle();
            this._setMiniArt(this._mediaState.artUrl);
        }
        if (playing && !this._waveAnimating) {
            this._startWaveAnimation();
        } else if (!playing && this._waveAnimating) {
            this._stopWaveAnimation();
        }
    }

    // Subtle, synchronized pulse - all 3 bars move together (same duration,
    // same start time) rather than a chaotic staggered equalizer look.
    _startWaveAnimation() {
        if (!this._miniWaveBars || !this._miniWaveBars.length) return;
        this._waveAnimating = true;
        this._miniWaveBars.forEach((barState) => {
            barState.actor.scale_y = barState.startUp ? barState.minScale : 1.0;
            this._pulseBar(barState, barState.startUp);
        });
    }

    _pulseBar(barState, goingUp) {
        if (!this._waveAnimating) return;
        // Guard against the same unmapped-actor recursion risk as the
        // shimmer: if not mapped yet, retry shortly instead of calling
        // ease() (which can resolve synchronously on an unmapped actor).
        if (!barState.actor.mapped) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                if (this._waveAnimating) this._pulseBar(barState, goingUp);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        barState.actor.ease({
            scale_y: goingUp ? 1.0 : barState.minScale,
            duration: barState.duration,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            onComplete: () => this._pulseBar(barState, !goingUp),
        });
    }

    _stopWaveAnimation() {
        this._waveAnimating = false;
        if (!this._miniWaveBars) return;
        this._miniWaveBars.forEach(({ actor, minScale }) => {
            actor.remove_all_transitions();
            actor.scale_y = minScale;
        });
    }

    _freeThumbs() {
        try {
            return !!(this._settings && this._settings.get_boolean('free-thumbnails') && this._GdkMod);
        } catch (e) {
            return false;
        }
    }

    _loadGdkModule() {
        // Gdk is only needed to blit pixbufs onto Cairo surfaces; without
        // it (or without the blit entry point) free-ratio mode silently
        // stays square.
        import('gi://Gdk').then(mod => {
            const g = mod.default || mod;
            if (g && typeof g.cairo_set_source_pixbuf === 'function') {
                this._GdkMod = g;
            } else {
                this._GdkMod = null;
                return;
            }
            // Re-render in case free mode was already on while loading.
            try {
                this._currentArtUrl = undefined;
                this._updateActivePlayerState();
            } catch (e) {}
            try {
                this._lastWallpaperThumbPath = null;
                this._updateWallpaperDisplay();
            } catch (e) {}
        }).catch(() => {
            this._GdkMod = null;
        });
    }

    _fitFreeSize(px, maxW, maxH) {
        try {
            const w0 = px.get_width();
            const h0 = px.get_height();
            if (!w0 || !h0) return null;
            const s = Math.min(maxW / w0, maxH / h0);
            return [Math.max(1, Math.round(w0 * s)), Math.max(1, Math.round(h0 * s))];
        } catch (e) {
            return null;
        }
    }

    _showFreeArea(area, bin, icon, path, maxW, maxH) {
        // Returns the pixbuf on success (caller stores it for repaints).
        // Decodes bounded (never a full 4K image on the main thread).
        // The bin is sized to the image so the fixed square tile CSS
        // doesn't clip the free ratio.
        try {
            if (!this._GdkMod || !area || !path) return null;
            const px = GdkPixbuf.Pixbuf.new_from_file_at_size(path, maxW * 2, maxH * 2);
            const fit = this._fitFreeSize(px, maxW, maxH);
            if (!fit) return null;
            area.set_size(fit[0], fit[1]);
            try {
                if (typeof area.set_surface_size === 'function') area.set_surface_size(fit[0], fit[1]);
            } catch (e) {}
            try {
                if (bin) bin.set_size(fit[0], fit[1]);
            } catch (e) {}
            if (icon) icon.visible = false;
            area.visible = true;
            area.queue_repaint();
            return px;
        } catch (e) {
            return null;
        }
    }

    _showSquareIcon(area, bin, icon) {
        try {
            if (area) area.visible = false;
            // Clear the free-mode inline size so the square tile CSS applies.
            try {
                if (bin) bin.set_size(-1, -1);
            } catch (e) {}
            if (icon) icon.visible = true;
        } catch (e) {}
    }

    _paintFreeArea(area, px) {
        try {
            if (!area || !px || !this._GdkMod) return;
            const cr = area.get_context();
            if (!cr) return;
            const W = area.width;
            const H = area.height;
            if (!W || !H) return;
            const baseR = area._radiusFn ? area._radiusFn(W, H)
                : (area._cornerRadius || (area._autoRound ? Math.min(W, H) * 0.24 : 0));
            const sq = this._squircle();
            const r = Math.max(0, Math.min(baseR * (sq ? 1.15 : 1), W / 2, H / 2));
            cr.save();
            if (r > 0) {
                // Rounded (squircle by default) clip so the artwork has soft edges.
                _tracePath(cr, W, H, r, sq);
                cr.clip();
            }
            const pw = px.get_width();
            const ph = px.get_height();
            if (area._coverFill) {
                // Fill the whole tile (center-crop) instead of letterboxing.
                const sc = Math.max(W / pw, H / ph);
                cr.translate((W - pw * sc) / 2, (H - ph * sc) / 2);
                cr.scale(sc, sc);
            } else {
                cr.scale(W / pw, H / ph);
            }
            this._GdkMod.cairo_set_source_pixbuf(cr, px, 0, 0);
            cr.paint();
            cr.restore();
        } catch (e) {}
    }

    _paintFreeThumb() {
        if (this._wallpaperFreeArea) {
            this._wallpaperFreeArea._radiusFn = (W, H) => this._cornerR() * 0.5 * (Math.min(W, H) / 64);
        }
        this._paintFreeArea(this._wallpaperFreeArea, this._wallpaperFreePix);
    }

    _paintFreeArt() {
        this._paintFreeArea(this._artFreeArea, this._artFreePix);
    }

    // Cover size/radius follow the island (see _layoutMediaGeometry).
    _applyArtSize(art) {
        if (!this._albumArtBox || art === this._appliedArt) return;
        this._appliedArt = art;
        try {
            this._albumArtBox.set_style(`border-radius: ${this._coverRadius(art)}px;`);
        } catch (e) {}
        // Re-render at the new size.
        this._currentArtUrl = undefined;
        this._setAlbumArt((this._mediaState && this._mediaState.artUrl) || null);
    }

    _artFallbackTile() {
        const art = this._mediaArtSize || 96;
        try {
            if (this._artFreeArea) this._artFreeArea.visible = false;
            if (this._albumArtBox) {
                this._albumArtBox.set_size(art, art);
                this._albumArtBox.set_style(`border-radius: ${this._coverRadius(art)}px;`);
            }
            if (this._artIcon) this._artIcon.visible = true;
        } catch (e) {}
        this._artFreePix = null;
    }

    // Draws a decoded pixbuf as the cover: rounded corners, and either
    // center-cropped to fill the square tile or (free-ratio setting) fitted
    // with its own aspect ratio.
    _setArtPixbuf(px) {
        const art = this._mediaArtSize || 96;
        const area = this._artFreeArea;
        const bin = this._albumArtBox;
        if (!area || !bin || !px) return false;
        try {
            let w = art, h = art;
            area._coverFill = true;
            if (this._freeThumbs()) {
                const fit = this._fitFreeSize(px, art, art);
                if (fit) { w = fit[0]; h = fit[1]; area._coverFill = false; }
            }
            area._cornerRadius = this._coverRadius(art);
            area.set_size(w, h);
            try {
                if (typeof area.set_surface_size === 'function') area.set_surface_size(w, h);
            } catch (e) {}
            bin.set_size(w, h);
            try { bin.set_style(`border-radius: ${Math.round(this._coverRadius(art) * 1.15)}px; background-color: transparent; box-shadow: none;`); } catch (e) {}
            if (this._artIcon) this._artIcon.visible = false;
            this._artFreePix = px;
            area.visible = true;
            area.queue_repaint();
            try { this._applyMiniPixbuf(px); } catch (e) {}
            return true;
        } catch (e) {
            return false;
        }
    }

    _artIconFallback(artUrl) {
        const art = this._mediaArtSize || 96;
        this._artFallbackTile();
        try {
            const file = Gio.File.new_for_uri(artUrl);
            this._artIcon.icon_name = null;
            this._artIcon.gicon = new Gio.FileIcon({ file });
            this._artIcon.icon_size = art;
        } catch (e) {
            this._artIcon.gicon = null;
            this._artIcon.icon_name = 'audio-x-generic-symbolic';
            this._artIcon.icon_size = Math.round(art * 0.45);
        }
    }

    // Remote artwork (e.g. https covers) is decoded off the main loop.
    _loadArtAsync(uri, token) {
        try {
            const file = Gio.File.new_for_uri(uri);
            file.read_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
                let stream = null;
                try {
                    stream = f.read_finish(res);
                } catch (e) {
                    if (token === this._artToken && this._islandActor) this._artIconFallback(uri);
                    return;
                }
                const size = (this._mediaArtSize || 96) * 2;
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, size, size, true, null, (src, r2) => {
                    let px = null;
                    try { px = GdkPixbuf.Pixbuf.new_from_stream_finish(r2); } catch (e) {}
                    try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (e) {}
                    if (token !== this._artToken || !this._islandActor) return;
                    if (!(px && this._setArtPixbuf(px))) this._artIconFallback(uri);
                });
            });
        } catch (e) {
            this._artIconFallback(uri);
        }
    }

    _setAlbumArt(artUrl) {
        if (this._currentArtUrl === artUrl) return;
        this._currentArtUrl = artUrl;
        this._artToken = (this._artToken || 0) + 1;
        const token = this._artToken;
        if (!this._artIcon) return;
        const art = this._mediaArtSize || 96;
        if (!artUrl) {
            this._artFallbackTile();
            this._artIcon.gicon = null;
            this._artIcon.icon_name = 'audio-x-generic-symbolic';
            this._artIcon.icon_size = Math.round(art * 0.45);
            return;
        }
        if (this._GdkMod) {
            // Local file: decode bounded (never a full 4K image on the main thread).
            try {
                const local = artUrl.startsWith('file://')
                    ? Gio.File.new_for_uri(artUrl).get_path()
                    : null;
                if (local) {
                    const px = GdkPixbuf.Pixbuf.new_from_file_at_size(local, art * 2, art * 2);
                    if (this._setArtPixbuf(px)) return;
                }
            } catch (e) {}
            if (/^https?:/i.test(artUrl)) {
                this._loadArtAsync(artUrl, token);
                return;
            }
        }
        this._artIconFallback(artUrl);
    }

    // Squircle cover for the playing pill (set from the decoded cover pixbuf).
    _applyMiniPixbuf(px) {
        if (!this._miniArtBox || !px || !this._GdkMod) return;
        if (!this._miniArea) {
            this._miniArea = new St.DrawingArea({});
            this._miniArea.set_size(24, 24);
            this._miniArea.connect('repaint', () => this._paintFreeArea(this._miniArea, this._miniPix));
        }
        this._miniPix = px;
        this._miniArea._radiusFn = () => Math.min(12, this._cornerR() * 0.27);
        this._miniArea._coverFill = true;
        if (this._miniArtBox.get_child() !== this._miniArea) {
            this._miniArtBox.set_child(this._miniArea);
            this._miniArtBox.set_style('background-color: transparent; box-shadow: none; width: 24px; height: 24px;');
        }
        this._miniArea.queue_repaint();
    }

    _setMiniArt(artUrl) {
        if (this._currentMiniArtUrl === artUrl) return;
        this._currentMiniArtUrl = artUrl;
        if (!this._miniArtIcon) return;
        if (!artUrl && this._miniArtBox && this._miniArtBox.get_child() !== this._miniArtIcon) {
            this._miniArtBox.set_child(this._miniArtIcon);
            this._miniArtBox.set_style('');
        }
        if (!artUrl) {
            this._miniArtIcon.gicon = null;
            this._miniArtIcon.icon_name = 'audio-x-generic-symbolic';
            this._miniArtIcon.icon_size = 18;
            return;
        }
        try {
            const file = Gio.File.new_for_uri(artUrl);
            this._miniArtIcon.icon_name = null;
            this._miniArtIcon.gicon = new Gio.FileIcon({ file });
            this._miniArtIcon.icon_size = 22;
        } catch (e) {
            this._miniArtIcon.gicon = null;
            this._miniArtIcon.icon_name = 'audio-x-generic-symbolic';
            this._miniArtIcon.icon_size = 18;
        }
    }

    // MPRIS method calls go through the proxy's `...Remote` wrappers.
    // GNOME's makeProxyWrapper generates, for every method, a triplet:
    //   <Method>Remote  - fire-and-forget (returns nothing, swallows errors)
    //   <Method>Async   - callback-based
    //   <Method>Sync    - blocking, returns the reply
    // The `Remote` form is the correct choice for UI buttons: it never
    // blocks the compositor and never throws on a player that rejects the
    // call. Verified live on this shell (GNOME 50): `PlayPauseRemote` etc.
    // exist, the bare `PlayPause` does not.
    _mediaPlayPause() {
        const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
        try { if (active && active.proxy) active.proxy.PlayPauseRemote(); } catch (e) {}
    }

    _mediaNext() {
        const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
        try { if (active && active.proxy) active.proxy.NextRemote(); } catch (e) {}
    }

    _mediaPrevious() {
        const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
        try { if (active && active.proxy) active.proxy.PreviousRemote(); } catch (e) {}
    }

    _seekToRatio(ratio) {
        const active = this._activePlayerBus ? this._players.get(this._activePlayerBus) : null;
        if (!active || !active.proxy || this._mediaState.length <= 0) return;
        const targetMicro = Math.floor(ratio * this._mediaState.length);
        // Per MPRIS spec, players MUST ignore SetPosition if the TrackId
        // doesn't match the currently playing track, so the real id from the
        // track metadata is required for seeking to take effect.
        const trackId = active.state.trackId || '/org/mpris/MediaPlayer2/TrackList/NoTrack';
        try {
            active.proxy.SetPositionRemote(trackId, targetMicro);
        } catch (e) {}
        // Apply the seek locally regardless: even if the player ignored it,
        // the UI should reflect the user's intent until the next poll.
        const now = GLib.get_monotonic_time();
        active.state.position = targetMicro;
        active.state.positionStamp = now;
        active.state.lastPolledPos = targetMicro;
        active.state.lastPolledAt = now;
        active.state.stalled = false;
        // Force the progress bar to re-evaluate cleanly without waiting.
        this._lastFillWidth = -1;
        this._lastElapsedSec = -1;
        this._updateActivePlayerState();
    }

    // Interpolates playback position between MPRIS updates. Each step eases
    // (linearly, compositor-side) toward where playback WILL be when the step
    // ends, so consecutive steps chain into one constant-speed motion. The
    // 400ms freeze guard still applies: a stall / track-change lag freezes the
    // bar instead of letting it run ahead of reality.
    _pollActivePlayerPosition(easeMs) {
        if (!this._mediaState.hasPlayer) return;
        if (!(this._isExpanded && this._activeTab === 'media')) return;

        let length = this._mediaState.length;
        if (!Number.isFinite(length) || length <= 0) length = 0;

        let pos = this._mediaState.position;
        if (!Number.isFinite(pos) || pos < 0) pos = 0;

        let lead = 0;
        const stamp = this._mediaState.positionStamp;
        const live = this._mediaState.status === 'Playing' && !this._mediaState.stalled
            && !!stamp && Number.isFinite(stamp);
        if (live) {
            const supported = !!this._mediaState.positionSupported;
            let delta = Math.max(0, GLib.get_monotonic_time() - stamp);
            if (supported) delta = Math.min(delta, 400000);
            pos += delta;
            if (easeMs) {
                lead = supported
                    ? Math.max(0, Math.min(easeMs * 1000, 400000 - delta))
                    : easeMs * 1000;
            }
        }
        if (!Number.isFinite(pos) || pos < 0) pos = 0;
        if (length > 0) pos = Math.min(pos, length);
        else pos = 0;

        const elapsedSec = Math.floor(pos / 1000000);
        if (this._elapsedLabel && elapsedSec !== this._lastElapsedSec) {
            this._lastElapsedSec = elapsedSec;
            this._elapsedLabel.text = this._formatDuration(pos);
        }

        if (!this._progressBarFill || !this._progressBarBg) return;
        // Untransformed local layout width: content-scale / expand scale
        // can never overshoot the track.
        // Never trust an allocation larger than the intended track width.
        const bw = Math.min(this._progressBarBg.width, this._progressBarW || Infinity);
        if (!(bw > 0)) return;

        const target = length > 0 ? Math.min(length, pos + lead) : 0;
        const ratio = length > 0 ? Math.max(0, Math.min(1, target / length)) : 0;
        const fillWidth = Math.max(0, Math.min(bw, ratio * bw));   // sub-pixel, no rounding steps
        const secPx = length > 0 ? bw * 1000000 / length : 0;       // pixels per second of playback
        const last = this._lastFillWidth;
        const diff = last >= 0 ? fillWidth - last : 0;
        if (last >= 0 && Math.abs(diff) < 0.05) return;
        // Poll jitter (a read a hair behind the last prediction) must not make
        // the bar twitch backwards; only a real seek / new track snaps back.
        if (last >= 0 && diff < 0 && -diff < Math.max(2, secPx)) return;
        const jumpedBack = last >= 0 && diff < 0;
        const jumpedAhead = last >= 0 && diff > Math.max(3, secPx * 2);
        this._lastFillWidth = fillWidth;

        const thumbX = Math.max(-5.5, Math.min(bw - 5.5, fillWidth - 5.5));
        const shouldEase = !!easeMs && live && !jumpedBack && !jumpedAhead && fillWidth > 0;

        if (shouldEase) {
            this._progressBarFill.ease({
                width: fillWidth,
                duration: easeMs,
                mode: Clutter.AnimationMode.LINEAR,
            });
            if (this._progressThumb) {
                this._progressThumb.ease({
                    x: thumbX,
                    duration: easeMs,
                    mode: Clutter.AnimationMode.LINEAR,
                });
            }
        } else {
            try { this._progressBarFill.remove_all_transitions(); } catch (e) {}
            this._progressBarFill.set_position(0, 0);
            this._progressBarFill.set_size(fillWidth, 5);
            if (this._progressThumb) {
                try { this._progressThumb.remove_all_transitions(); } catch (e) {}
                this._progressThumb.set_position(thumbX, -3);
            }
        }
    }

    _formatDuration(micro) {
        if (!micro || micro <= 0) return '0:00';
        const totalSec = Math.floor(micro / 1000000);
        const m = Math.floor(totalSec / 60);
        const s = totalSec % 60;
        return `${m}:${String(s).padStart(2, '0')}`;
    }

    // ==================== Notifications ====================

    _initNotificationManager() {
        const tray = Main.messageTray;
        if (!tray) return;

        try {
            if (typeof tray.getSources === 'function') {
                tray.getSources().forEach(src => this._hookNotificationSource(src));
            }
        } catch (e) {}

        this._sourceAddedId = tray.connect('source-added', (_tray, source) => {
            this._hookNotificationSource(source);
        });
    }

    _hookNotificationSource(source) {
        if (!source || this._notifSourceIds.has(source)) return;
        try {
            const notifId = source.connect('notification-added', (_src, notification) => {
                this._onNotificationAdded(source, notification);
            });
            // Suppress the system banner so only the island shows notifications.
            // Returning true is the documented way, but GJS does not always
            // stop emission on a true return across shell builds, so also call
            // stop_emission() explicitly to guarantee the default banner
            // handler never runs.
            const bannerId = source.connect('notification-request-banner', (src) => {
                // Only when "block system notifications" is on. This never
                // touches Do Not Disturb (org.gnome.desktop.notifications
                // show-banners): it just keeps this one popup from showing.
                if (!this._blockSystemNotifs()) return false;
                try { GObject.signal_stop_emission_by_name(src, 'notification-request-banner'); } catch (e) {}
                return true;
            });
            const destroyId = source.connect('destroy', () => {
                this._notifSourceIds.delete(source);
            });
            this._notifSourceIds.set(source, { notifId, bannerId, destroyId });
        } catch (e) {}
    }

    _onNotificationAdded(source, notification) {
        try {
            const appName = source.title || source.name || 'Notification';
            const primary = notification.title || '';
            const body = notification.body || '';
            const subtitle = primary && body ? `${primary} — ${body}` : (primary || body);
            // App icon for the iOS-style tile (symbolic or full color).
            let iconName = null;
            let gicon = null;
            try {
                const si = source.icon;
                if (si) {
                    if (si.names && si.names.length) iconName = si.names[0];
                    else gicon = si;
                }
            } catch (e) {}
            // Resolve the app NOW: activating a notification can destroy its
            // source, which is why "Open" used to fail for most apps.
            let shellApp = null;
            try { shellApp = source.app || null; } catch (e) {}
            let appId = null;
            try { appId = shellApp && shellApp.get_id ? shellApp.get_id() : null; } catch (e) {}
            const actions = this._notifActions(notification);
            const entry = {
                app: appName, subtitle, title: primary, body,
                time: GLib.DateTime.new_now_local(),
                iconName, gicon,
                actions,
                notification, source, shellApp, appId,
                // "Mark as read" / the unread dot only make sense for mail and chat.
                supportsRead: this._notifLooksLikeMessage(appName, appId)
                    || actions.some(a => /repl|respond/i.test(a.label)),
                read: false,
            };
            this._notifications.unshift(entry);
            if (this._notifications.length > 20) this._notifications.length = 20;
            this._lastNotifTime = GLib.get_monotonic_time();
            // A new arrival shows as the newest compact card, unless the
            // user is in the middle of browsing the expanded list.
            if (!(this._isExpanded && this._activeTab === 'notifications' && this._notifMode === 'list')) {
                this._notifIndex = 0;
                this._notifMode = 'compact';
            }
            this._renderNotifications();
            const block = this._blockSystemNotifs();
            if (block) {
                // Hide any system banner that already slipped through, now
                // (before the next frame) and again shortly after.
                this._hideSystemBanner();
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                    this._hideSystemBanner();
                    return GLib.SOURCE_REMOVE;
                });
            }
            // The island only pops up when it REPLACES the system popup, and
            // it respects the user's own Do Not Disturb choice.
            if (!block || this._systemDndOn()) return;
            // The island IS the banner now: pop open on arrival.
            this._pillMorph('notify');
            try {
                if (Main.sessionMode && Main.sessionMode.currentMode !== 'user') return;
            } catch (e) {}
            try {
                if (this._settings && this._settings.get_boolean('expand-on-notification')
                    && this._islandActor) {
                    // Pop open on arrival even if the island was already expanded
                    // (e.g. hover-opened): the collapse timer must (re)arm in
                    // every case, otherwise the island stays open indefinitely.
                    if (!this._isExpanded) this.expand();
                    this._scheduleNotifCollapse();
                }
                const vis = this._visibleTabs();
                if (this._isExpanded && vis.includes('notifications')
                    && this._activeTab !== 'notifications'
                    && this._settings && this._settings.get_boolean('expand-on-notification')) {
                    this._switchTab('notifications', 1, true);
                    this._scheduleNotifCollapse();
                }
            } catch (e) {}
        } catch (e) {}
    }

    // Action buttons the app attached (Reply, Open, ...). Shapes differ
    // across shell versions - probe defensively, render what survives.
    _notifActions(notification) {
        const out = [];
        try {
            let raw = null;
            if (Array.isArray(notification.actions)) raw = notification.actions;
            else if (typeof notification.get_actions === 'function') raw = notification.get_actions();
            else if (Array.isArray(notification._actions)) raw = notification._actions;
            if (!raw) return out;
            raw.forEach((a, i) => {
                if (!a || out.length >= 4) return;
                const label = a.label || a.title || a.text;
                // GNOME keeps { label, callback } with no id: the callback IS the action.
                const callback = typeof a.callback === 'function' ? a.callback : null;
                const id = a.id ?? a.actionId ?? a.action_id ?? a.name ?? i;
                if (label && (callback || id !== undefined)) out.push({ id, label: String(label), callback });
            });
        } catch (e) {}
        return out;
    }

    _runNotifAction(entry, act) {
        try {
            if (typeof act.callback === 'function') {
                act.callback();
                return true;
            }
        } catch (e) {}
        return this._invokeNotifAction(entry, act.id);
    }

    _notifLooksLikeMessage(appName, appId) {
        return /(mail|telegram|whatsapp|signal|discord|slack|teams|element|matrix|messenger|message|chat|sms|thunderbird|evolution|geary|kmail|outlook|proton|fractal|dino|skype|zulip|mattermost|viber|kdeconnect)/i
            .test(`${appName || ''} ${appId || ''}`);
    }

    _invokeNotifAction(entry, id) {
        const n = entry ? entry.notification : null;
        if (!n) return false;
        for (const m of ['activateAction', 'invokeAction', 'activate_action', 'invoke_action']) {
            try {
                if (typeof n[m] === 'function') {
                    n[m](id);
                    return true;
                }
            } catch (e) {}
        }
        return this._openNotifApp(entry);
    }

    _openNotifApp(entry) {
        const source = entry ? entry.source : null;
        if (!source) return false;
        for (const m of ['open', 'activate', 'openApp']) {
            try {
                if (typeof source[m] === 'function') {
                    source[m]();
                    return true;
                }
            } catch (e) {}
        }
        try {
            if (source.app && typeof source.app.activate === 'function') {
                source.app.activate();
                return true;
            }
        } catch (e) {}
        return false;
    }

    // "Block system notifications" (GSettings 'replace-banners').
    _blockSystemNotifs() {
        return this._getSettingBool('replace-banners', true);
    }

    // The user's own Do Not Disturb state. READ-ONLY: this extension never
    // writes it (see _applyBannerPolicy).
    _systemDndOn() {
        try {
            if (!this._desktopNotifSettings) {
                this._desktopNotifSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.notifications' });
            }
            return !this._desktopNotifSettings.get_boolean('show-banners');
        } catch (e) {
            return false;
        }
    }

    // The island replaces system banners: hide them while enabled, restore
    // exactly what was there on disable. Only ever touches the setting when
    // it actually needs to change it.
    //
    // The 'replace-banners' GSettings key is kept for compatibility but the
    // suppression is now always active when the extension is running – the
    // whole point of the island is to handle notifications instead of the
    // system banners, so there is no useful mode where both show at once.
    _applyBannerPolicy() {
        // IMPORTANT: do NOT write the global org.gnome.desktop.notifications
        // 'show-banners' key. In GNOME that key IS the "Do Not Disturb" state,
        // so setting it false (the old approach) left the whole system in DND,
        // and the snapshot/restore got stuck false across relogins. Banners are
        // suppressed per-source instead (notification-request-banner →
        // stop_emission in _hookNotificationSource), which hides only the
        // system popup while the island shows the notification and leaves the
        // user's DND setting untouched.
        this._hideSystemBanner();
    }

    // Hide any system notification banner currently on screen so only the
    // island shows notifications. Best-effort: MessageTray internals vary
    // between shell versions, so try several approaches.
    _hideSystemBanner() {
        try {
            if (!this._blockSystemNotifs()) return;
            const tray = Main.messageTray;
            if (!tray) return;
            // Hide (don't destroy) the current banner actor: destroying the
            // tray's internal banner can break the tray on later notifications.
            // The per-source stop_emission guard prevents future banners; this
            // only clears one that already slipped through.
            const b = tray._banner;
            if (b) {
                try {
                    b.visible = false;
                    b.opacity = 0;
                } catch (e) {}
            }
        } catch (e) {}
    }

    // Deterministic per-app accent (iOS-like colored tiles), cached.
    _appAccent(app) {
        try {
            if (!this._appAccents) this._appAccents = new Map();
            if (!this._appAccents.has(app)) {
                let h = 0;
                const s = String(app || '?');
                for (let i = 0; i < s.length; i++) h = (h * 31 + s.codePointAt(i)) % 360;
                const [r, g, b] = this._hslToRgb(h / 360, 0.62, 0.58);
                this._appAccents.set(app, {
                    bg: `rgba(${r}, ${g}, ${b}, 0.20)`,
                    dot: `rgb(${r}, ${g}, ${b})`,
                });
            }
            return this._appAccents.get(app);
        } catch (e) {
            return { bg: 'rgba(255, 255, 255, 0.13)', dot: '#38bdf8' };
        }
    }

    _hslToRgb(h, s, l) {
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        const f = t => {
            if (t < 0) t += 1;
            if (t > 1) t -= 1;
            if (t < 1 / 6) return p + (q - p) * 6 * t;
            if (t < 1 / 2) return q;
            if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
            return p;
        };
        return [Math.round(f(h + 1 / 3) * 255), Math.round(f(h) * 255), Math.round(f(h - 1 / 3) * 255)];
    }

    // Geometry follows the island's CURRENT height (the list boosts it), so
    // exactly three rows fit while the list is open.
    _layoutNotifGeometry() {
        if (!this._notifStack || !this._notifScroll) return;
        try {
            const sc = this._contentScale();
            const pageH = Math.floor((this._expandedHeight - 16) / sc);
            const pageW = Math.floor((this._expandedWidth - 20) / sc);
            const rowH = Math.floor(pageH / 3);
            if (pageH === this._notifPageH && pageW === this._notifPageW && rowH === this._notifRowH) {
                this._positionNotifOverlays();
                return;
            }
            this._notifPageH = pageH;
            this._notifPageW = pageW;
            this._notifRowH = rowH;
            this._notifRowPitch = rowH;
            this._notifScroll.set_height(pageH);
            this._notifScrollbar.set_height(Math.max(20, pageH - 14));
            this._renderNotifications();
            this._positionNotifOverlays();
        } catch (e) {}
    }

    // Arrow / list-clear / scrollbar sit at the RIGHT edge, the footer's dashes
    // are centered and its Clear pill is at the right; all placed explicitly.
    _positionNotifOverlays() {
        if (!this._notifOverlay) return;
        try {
            const W = Math.max(100, (this._notifPageW || 440) - 4);
            const pageH = this._notifPageH || 134;
            const list = this._notifMode === 'list';
            const H = list ? pageH : pageH - NOTIF_FOOTER_H;
            this._notifOverlay.set_size(W, H);
            // Fixed slot: card content (body + hover options) can never push the footer out of view.
            this._notifStack.set_height(H);
            this._notifArrow.set_position(W - 32, 6);
            this._notifRailClear.set_position(W - 32, H - 30);
            this._notifScrollbar.set_position(W - 6, 7);
            this._notifScrollbar.set_height(Math.max(20, H - 14));
            this._notifClearBtn.set_position(W - 76 - 12, 0);
            const n = this._notifDashes.get_n_children();
            const dw = n * 15 + Math.max(0, n - 1) * 5;
            this._notifDashes.set_position(Math.round((W - dw) / 2), NOTIF_FOOTER_H - 7);
        } catch (e) {}
    }

    _notifTextWidth() {
        // page - page padding - card padding (19 + 44) - icon - gap
        return Math.max(120, (this._notifPageW || 440) - 4 - 63 - 52);
    }

    _notifTimeText(entry) {
        return this._relativeTime(entry.time);
    }

    _refreshNotifTimes() {
        for (const e of this._notifications) {
            e._timeLabels = (e._timeLabels || []).filter(l => {
                try { return !!l.get_stage(); } catch (err) { return false; }
            });
            for (const l of e._timeLabels) {
                try { l.text = this._notifTimeText(e); } catch (err) {}
            }
        }
    }

    _notifCleanup() {
        for (const k of ['_nSingleId', '_nModeTimer']) {
            if (this[k]) {
                try { GLib.source_remove(this[k]); } catch (e) {}
                this[k] = 0;
            }
        }
        this._nLast = null;
        this._nPress = null;
    }

    _cancelNotifSingle() {
        if (this._nSingleId) {
            try { GLib.source_remove(this._nSingleId); } catch (e) {}
            this._nSingleId = 0;
        }
        this._nLast = null;
    }

    _notifBoostFor() {
        return Math.max(0, NOTIF_LIST_H - (this._baseHeight || this._expandedHeight));
    }

    // Island opens on the compact card every time.
    _notifResetForExpand() {
        if (this._cubie && this._cubie._opening) return;   // the Cubie sized the island itself
        if (this._notifMode !== 'list' && !this._heightBoost) return;
        this._notifMode = 'compact';
        if (this._heightBoost) {
            this._heightBoost = 0;
            if (this._baseHeight) this._expandedHeight = this._baseHeight;
            try { this._layoutExpandedGeometry(); } catch (e) {}
        }
        this._applyNotifMode();
    }

    // Leaving the tab while the list is open: shrink the island back.
    _notifLeave() {
        if (this._notifMode !== 'list') return;   // only the list's own boost is ours to undo
        this._notifMode = 'compact';
        if (this._heightBoost) {
            this._heightBoost = 0;
            try { this._applyIslandSize(); } catch (e) {}
        }
        this._applyNotifMode();
    }

    _toggleNotifMode() {
        this._clearNotifCollapse();
        this._cancelNotifSingle();
        this._setNotifMode(this._notifMode === 'list' ? 'compact' : 'list');
    }

    // compact <-> list: the island grows to hold three rows (and shrinks back),
    // rows stagger in, the arrow flips.
    _setNotifMode(mode) {
        if (!this._notifCompactBox || mode === this._notifMode) return;
        if (!this._notifications.length) return;
        const anim = this._animationsEnabled() && this._isExpanded;
        if (this._nModeTimer) {
            try { GLib.source_remove(this._nModeTimer); } catch (e) {}
            this._nModeTimer = 0;
        }
        if (mode === 'list') {
            this._notifMode = 'list';
            try { this._notifScroll.get_vadjustment().value = 0; } catch (e) {}
            this._heightBoost = this._notifBoostFor();
            try { this._applyIslandSize(); } catch (e) {}    // eases the island taller
            this._applyNotifMode();
            if (anim) {
                this._notifRows.forEach((row, i) => {
                    row.opacity = 0;
                    row.translation_y = 12;
                    row.ease({
                        opacity: 255,
                        translation_y: 0,
                        duration: 200,
                        delay: 90 + i * 45,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                });
            }
        } else {
            const finish = () => {
                this._nModeTimer = 0;
                this._notifMode = 'compact';
                this._notifListBox.opacity = 255;
                if (this._heightBoost) {
                    this._heightBoost = 0;
                    try { this._applyIslandSize(); } catch (e) {}   // eases the island back
                }
                this._renderNotifCompact(0);
                this._applyNotifMode();
                const card = this._notifCompactBox.get_first_child();
                if (anim && card) {
                    card.opacity = 0;
                    card.ease({ opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                }
                return GLib.SOURCE_REMOVE;
            };
            // Arrow starts flipping immediately.
            this._flipNotifArrow(false);
            if (anim) {
                this._notifListBox.ease({ opacity: 0, duration: 110, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
                this._nModeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 115, finish);
            } else {
                finish();
            }
        }
    }

    _flipNotifArrow(up) {
        if (!this._notifArrowIcon) return;
        const target = up ? 180 : 0;
        if (this._notifArrowIcon.rotation_angle_z === target) return;
        this._notifArrowIcon.ease({
            rotation_angle_z: target,
            duration: this._animationsEnabled() ? 240 : 1,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    _applyNotifMode() {
        if (!this._notifScroll || !this._notifCompactBox) return;
        const n = this._notifications.length;
        const list = this._notifMode === 'list' && n > 0;
        this._notifScroll.visible = list;
        this._notifCompactBox.visible = !list;
        if (this._notifFooter) this._notifFooter.visible = !list && n > 0;
        if (this._notifRailClear) this._notifRailClear.visible = list;
        if (this._notifArrow) this._notifArrow.visible = n > 0;
        this._flipNotifArrow(list);
        this._updateNotifFooter();
        this._positionNotifOverlays();
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._updateNotifScrollbar();
            return GLib.SOURCE_REMOVE;
        });
    }

    _updateNotifFooter() {
        if (!this._notifDashes) return;
        const n = this._notifications.length;
        this._notifDashes.destroy_all_children();
        // Dashes exist only in the compact view.
        const count = this._notifMode === 'compact' ? Math.min(4, n) : 0;
        if (count < 2) return;
        for (let i = 0; i < count; i++) {
            const d = new St.Widget({
                style_class: 'dynamic-island-notif-dash',
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (i === this._notifIndex) d.add_style_class_name('active');
            this._notifDashes.add_child(d);
        }
        this._positionNotifOverlays();
    }

    _updateNotifScrollbar() {
        if (!this._notifScrollbar || !this._notifThumb || !this._notifScroll) return;
        try {
            const adj = this._notifScroll.get_vadjustment();
            const upper = adj.upper, page = adj.page_size;
            const show = this._notifMode === 'list' && upper > page + 1;
            this._notifScrollbar.visible = show;
            if (!show) return;
            const trackH = this._notifScrollbar.height;
            const thumbH = Math.max(18, Math.round(trackH * page / upper));
            const y = Math.round((trackH - thumbH) * (adj.value / Math.max(1, upper - page)));
            this._notifThumb.set_size(3, thumbH);
            this._notifThumb.set_position(0, y);
        } catch (e) {}
    }

    _notifClearAll() {
        this._notifications = [];
        this._lastNotifTime = 0;
        this._notifIndex = 0;
        if (this._notifMode === 'list') {
            this._notifMode = 'compact';
            if (this._heightBoost) {
                this._heightBoost = 0;
                try { this._applyIslandSize(); } catch (e) {}
            }
        }
        this._renderNotifications();
    }

    _renderNotifications(opts = {}) {
        if (!this._notifListBox || !this._notifCompactBox) return;
        let keep = 0;
        if (opts.keepScroll && this._notifScroll) {
            try { keep = this._notifScroll.get_vadjustment().value; } catch (e) {}
        }
        this._notifListBox.destroy_all_children();
        this._notifCompactBox.destroy_all_children();
        this._notifRows = [];
        for (const e of this._notifications) e._timeLabels = [];

        const n = this._notifications.length;
        if (n === 0) {
            const wasList = this._notifMode === 'list';
            this._notifMode = 'compact';
            this._notifIndex = 0;
            if (wasList && this._heightBoost) {
                this._heightBoost = 0;
                try { this._applyIslandSize(); } catch (e) {}
            }
            this._notifCompactBox.add_child(new St.Label({
                style_class: 'dynamic-island-status-value',
                text: 'No notifications',
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            this._applyNotifMode();
            return;
        }
        this._notifIndex = Math.max(0, Math.min(this._notifIndex, Math.min(4, n) - 1));

        const rowH = this._notifRowH || 44;
        this._notifications.forEach((entry, i) => {
            const row = this._buildNotifRow(entry, false);
            row.set_height(rowH);
            if (i < n - 1) {
                row.set_style('border-bottom: 1px solid rgba(255, 255, 255, 0.08);');
            }
            this._notifListBox.add_child(row);
            this._notifRows.push(row);
        });
        this._renderNotifCompact(0);
        this._applyNotifMode();

        if (keep > 0) {
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                try {
                    const adj = this._notifScroll.get_vadjustment();
                    adj.value = Math.min(keep, Math.max(0, adj.upper - adj.page_size));
                    this._updateNotifScrollbar();
                } catch (e) {}
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _renderNotifCompact(slide) {
        if (!this._notifCompactBox) return;
        const entry = this._notifications[this._notifIndex];
        if (!entry) return;
        this._notifCompactBox.destroy_all_children();
        const card = this._buildNotifFull(entry);
        this._notifCompactBox.add_child(card);
        try { if (card._finish) card._finish(); } catch (e) {}   // needs to be in the stage to measure
        if (slide) {
            const D = this._animationsEnabled() ? 160 : 1;
            card.translation_x = slide * 36;
            card.opacity = 0;
            card.ease({
                translation_x: 0,
                opacity: 255,
                duration: D,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this._updateNotifFooter();
    }

    // App icon tile (full-colour icons on a light tile, symbolic ones on an
    // accent tile), with the unread dot on its corner (mail/chat only).
    _notifIconWrap(entry, size) {
        const accent = this._appAccent(entry.app);
        const symbolic = !entry.gicon && (!entry.iconName || /-symbolic$/.test(entry.iconName));
        const wrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: false,
            y_expand: false,
            y_align: Clutter.ActorAlign.START,
        });
        wrap.set_size(size, size);
        const tile = new St.Bin({
            style_class: 'dynamic-island-notif-tile',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        try {
            tile.set_style(`background-color: ${symbolic ? accent.bg : 'rgba(255, 255, 255, 0.94)'}; border-radius: ${Math.round(size * 0.3)}px;`);
        } catch (e) {}
        const icon = new St.Icon({
            icon_size: Math.round(size * (symbolic ? 0.55 : 0.75)),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        try {
            if (entry.gicon) icon.gicon = entry.gicon;
            else if (entry.iconName) icon.icon_name = entry.iconName;
            else icon.icon_name = 'dialog-information-symbolic';
        } catch (e) {
            try { icon.icon_name = 'dialog-information-symbolic'; } catch (_e) {}
        }
        tile.set_child(icon);
        wrap.add_child(tile);
        if (entry.supportsRead && !entry.read) {
            const dot = new St.Widget({
                style_class: 'dynamic-island-notif-full-dot',
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
            });
            dot.translation_x = 4;
            dot.translation_y = -4;
            wrap.add_child(dot);
        }
        return wrap;
    }

    _notifLabel(cls, text) {
        const l = new St.Label({ style_class: cls, text });
        l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        return l;
    }

    // A list row: icon | small grey app name .... time / title / one-line body.
    // Hovering opens the row downward (an accordion): its actions slide in at
    // the bottom of the row and the rows below make room (the list scrolls).
    _buildNotifRow(entry, big) {
        if (big) return this._buildNotifFull(entry);
        const ACT_H = 34;
        const row = makeBox({
            style_class: 'dynamic-island-notif-item',
            vertical: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
        });
        row.clip_to_allocation = true;
        row._notifRow = { entry, big: false };
        row._noDragHide = true;

        const content = makeBox({
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
            style: 'spacing: 10px;',
        });
        content.set_height(this._notifRowH || 44);
        const iconWrap = this._notifIconWrap(entry, 34);
        iconWrap.y_align = Clutter.ActorAlign.CENTER;

        const text = makeBox({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        const head = makeBox({ vertical: false, x_expand: true });
        const appLbl = this._notifLabel('dynamic-island-notif-appname-sm', entry.app);
        appLbl.x_expand = true;
        const timeLbl = new St.Label({
            style_class: 'dynamic-island-notif-time2',
            text: this._notifTimeText(entry),
            y_align: Clutter.ActorAlign.CENTER,
        });
        (entry._timeLabels = entry._timeLabels || []).push(timeLbl);
        head.add_child(appLbl);
        head.add_child(timeLbl);
        text.add_child(head);
        text.add_child(this._notifLabel('dynamic-island-notif-item-title', entry.title || entry.app));
        if (entry.body) text.add_child(this._notifLabel('dynamic-island-notif-item-body', entry.body));
        content.add_child(iconWrap);
        content.add_child(text);
        row.add_child(content);

        const actions = makeBox({
            vertical: false,
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
            style: 'spacing: 8px;',
            opacity: 0,
        });
        const btns = [];
        for (const act of this._notifPills(entry)) {
            const btn = new St.Button({
                style_class: 'dynamic-island-notif-pill',
                y_align: Clutter.ActorAlign.CENTER,
                reactive: false,
            });
            const inner = makeBox({ vertical: false, style: 'spacing: 6px;' });
            inner.add_child(new St.Icon({
                icon_name: act.icon,
                icon_size: 13,
                style_class: 'dynamic-island-notif-pill-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            inner.add_child(new St.Label({
                text: act.label,
                style_class: 'dynamic-island-notif-pill-label',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            btn.set_child(inner);
            this._trackSignal(btn, 'clicked', () => {
                this._clearNotifCollapse();
                act.run();
            });
            actions.add_child(btn);
            btns.push(btn);
        }
        row.add_child(actions);

        this._trackSignal(row, 'notify::hover', () => {
            const h = row.hover;
            const D = this._animationsEnabled() ? 170 : 1;
            const base = this._notifRowH || 44;
            row.ease({ height: h ? base + ACT_H : base, duration: D, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            actions.ease({ opacity: h ? 255 : 0, duration: D, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            for (const b of btns) b.reactive = h;
            for (const r of this._notifRows) {
                if (r !== row) r.opacity = h ? 120 : 255;
            }
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._updateNotifScrollbar();
                return GLib.SOURCE_REMOVE;
            });
        });
        return row;
    }

    // The single notification, using the WHOLE tab:
    //   [icon]  small bold grey app name ................ time
    //           Title (bold, white)
    //           Body, wrapped to as many lines as fit  (OTP codes etc.)
    // Hovering collapses the body to one line and slides the actions in.
    _buildNotifFull(entry) {
        const card = makeBox({
            style_class: 'dynamic-island-notif-full',
            vertical: true,
            reactive: true,
            track_hover: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        card._notifRow = { entry, big: true };
        card._noDragHide = true;

        const info = makeBox({
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
            style: 'spacing: 12px;',
        });
        const iconWrap = this._notifIconWrap(entry, 40);
        iconWrap.set_style('margin-top: 2px;');

        const text = makeBox({ vertical: true, x_expand: true, y_align: Clutter.ActorAlign.START });
        const head = makeBox({ vertical: false, x_expand: true });
        const appLbl = this._notifLabel('dynamic-island-notif-appname-sm', entry.app);
        appLbl.x_expand = true;
        const timeLbl = new St.Label({
            style_class: 'dynamic-island-notif-full-time',
            text: this._notifTimeText(entry),
            y_align: Clutter.ActorAlign.CENTER,
        });
        (entry._timeLabels = entry._timeLabels || []).push(timeLbl);
        head.add_child(appLbl);
        head.add_child(timeLbl);
        const title = this._notifLabel('dynamic-island-notif-title-big', entry.title || entry.app);
        text.add_child(head);
        text.add_child(title);

        let body = null;
        if (entry.body) {
            body = new St.Label({
                style_class: 'dynamic-island-notif-body-big',
                text: entry.body,
                x_expand: true,
            });
            const ct = body.clutter_text;
            ct.line_wrap = true;
            ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            ct.ellipsize = Pango.EllipsizeMode.END;
            body.clip_to_allocation = true;
            text.add_child(body);
        }
        info.add_child(iconWrap);
        info.add_child(text);
        card.add_child(info);

        // Actions (only what this notification supports).
        const pills = makeBox({
            vertical: false,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            style: 'spacing: 8px; margin-top: 6px;',
            opacity: 0,
        });
        const pillBtns = [];
        for (const act of this._notifPills(entry)) {
            const btn = new St.Button({
                style_class: 'dynamic-island-notif-pill',
                y_align: Clutter.ActorAlign.CENTER,
                reactive: false,
            });
            const inner = makeBox({ vertical: false, style: 'spacing: 6px;' });
            inner.add_child(new St.Icon({
                icon_name: act.icon,
                icon_size: 13,
                style_class: 'dynamic-island-notif-pill-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            inner.add_child(new St.Label({
                text: act.label,
                style_class: 'dynamic-island-notif-pill-label',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            btn.set_child(inner);
            this._trackSignal(btn, 'clicked', () => {
                this._clearNotifCollapse();
                act.run();
            });
            pills.add_child(btn);
            pillBtns.push(btn);
        }
        card.add_child(pills);

        // Body heights (rest = as many lines as fit; hover = one line) need
        // real font metrics, so they are measured once the card is in the stage.
        card._bodyRest = 0;
        card._bodyHover = 0;
        card._finish = () => {
            if (!body) return;
            try {
                const tw = this._notifTextWidth();
                const probe = new St.Label({ style_class: 'dynamic-island-notif-body-big', text: 'Ag' });
                card.add_child(probe);
                const lh = Math.max(10, Math.ceil(probe.get_preferred_height(-1)[1]));
                probe.destroy();
                const headH = head.get_preferred_height(-1)[1];
                const titleH = title.get_preferred_height(-1)[1];
                const avail = (this._notifPageH || 134) - NOTIF_FOOTER_H - 14 - headH - titleH - 2;
                const maxLines = Math.max(1, Math.min(4, Math.floor(avail / lh)));
                const full = Math.ceil(body.get_preferred_height(tw)[1]);
                card._bodyRest = Math.min(full, maxLines * lh);
                card._bodyHover = Math.min(full, lh);
                body.set_height(card._bodyRest);
            } catch (e) {}
        };

        const setHover = (h) => {
            const D = this._animationsEnabled() ? 170 : 1;
            if (body && card._bodyHover) {
                body.ease({
                    height: h ? card._bodyHover : card._bodyRest,
                    duration: D,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
            pills.ease({ opacity: h ? 255 : 0, duration: D, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
            for (const b of pillBtns) b.reactive = h;
        };
        this._trackSignal(card, 'notify::hover', () => setHover(card.hover));
        // A card created under a stationary pointer gets no crossing event.
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            try { if (card.hover) setHover(true); } catch (e) {}
            return GLib.SOURCE_REMOVE;
        });
        return card;
    }

    // Only actions this notification really supports. Reply/extra actions come
    // from the app itself (their callbacks), "Mark as read" only for mail and
    // chat, "Open" always works (link, app, or default action).
    _notifPills(entry) {
        const out = [];
        const acts = entry.actions || [];
        const isReply = a => /repl|respond|answer/i.test(a.label);
        const reply = acts.find(isReply);
        const other = acts.find(a => a !== reply && !/^\s*(open|view|show)\s*$/i.test(a.label));
        const appMarksRead = acts.some(a => /read/i.test(a.label));

        if (reply) {
            out.push({
                label: reply.label, icon: 'mail-reply-sender-symbolic',
                run: () => { this._runNotifAction(entry, reply); this._notifMarkRead(entry); },
            });
        }
        if (entry.supportsRead && !entry.read && !appMarksRead) {
            out.push({ label: 'Mark as read', icon: 'object-select-symbolic', run: () => this._notifMarkRead(entry) });
        }
        out.push({ label: 'Dismiss', icon: 'window-close-symbolic', run: () => this._notifDismiss(entry) });
        out.push({ label: 'Open', icon: 'document-open-symbolic', run: () => this._notifOpen(entry) });
        if (other && out.length < 4) {
            out.splice(reply ? 1 : 0, 0, {
                label: other.label, icon: 'go-next-symbolic',
                run: () => { this._runNotifAction(entry, other); this._notifMarkRead(entry); },
            });
        }
        return out.slice(0, 4);
    }

    _notifMarkRead(entry) {
        entry.read = true;
        try { if (entry.notification) entry.notification.acknowledged = true; } catch (e) {}
        this._renderNotifications({ keepScroll: true });
    }

    _notifDismiss(entry) {
        const i = this._notifications.indexOf(entry);
        if (i >= 0) this._notifications.splice(i, 1);
        if (this._notifications.length === 0) this._lastNotifTime = 0;
        this._renderNotifications({ keepScroll: true });
    }

    _notifFirstUrl(entry) {
        const m = /https?:\/\/[^\s<>"')\]]+/i.exec(`${entry.title || ''} ${entry.body || ''}`);
        return m ? m[0] : null;
    }

    _notifShellApp(entry) {
        try {
            if (entry.shellApp) return entry.shellApp;
            const sys = Shell.AppSystem.get_default();
            if (entry.appId) {
                const a = sys.lookup_app(entry.appId);
                if (a) return a;
            }
            for (const group of Gio.DesktopAppInfo.search(entry.app || '')) {
                for (const id of group) {
                    const a = sys.lookup_app(id);
                    if (a) return a;
                }
            }
        } catch (e) {}
        return null;
    }

    // Open: a link in the message if there is one, otherwise the app (raised if
    // running, launched if not) after giving the notification's own default
    // action a chance to open the exact conversation.
    _notifOpen(entry) {
        this._clearNotifCollapse();
        let done = false;
        const url = this._notifFirstUrl(entry);
        if (url) {
            try {
                Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1));
                done = true;
            } catch (e) {}
        }
        if (!done) {
            const app = this._notifShellApp(entry);   // resolved BEFORE activate() can destroy the source
            try {
                if (entry.notification && typeof entry.notification.activate === 'function') {
                    entry.notification.activate();
                }
            } catch (e) {}
            try {
                if (app) { app.activate(); done = true; }
            } catch (e) {}
            if (!done) this._openNotifApp(entry);
        }
        this._notifDismiss(entry);
        try { this.collapse(); } catch (e) {}
    }

    _notifNavigate(delta) {
        if (this._notifMode !== 'compact') return;
        this._clearNotifCollapse();
        const n = Math.min(4, this._notifications.length);
        const next = this._notifIndex + delta;
        // Past the 4 navigable cards (or none at all): on to the next tab.
        if (n === 0 || next < 0 || next >= n) {
            this._cycleTab(delta);
            return;
        }
        this._notifIndex = next;
        this._renderNotifCompact(delta);
    }

    // Single click: compact <-> list. Double click: open. The single action
    // waits briefly so a double click never also toggles the view.
    _notifClick(entry) {
        this._clearNotifCollapse();
        const now = GLib.get_monotonic_time();
        if (this._nSingleId) {
            try { GLib.source_remove(this._nSingleId); } catch (e) {}
            this._nSingleId = 0;
        }
        if (this._nLast && this._nLast.entry === entry && now - this._nLast.t < 350000) {
            this._nLast = null;
            this._notifOpen(entry);
            return;
        }
        this._nLast = { entry, t: now };
        this._nSingleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._nSingleId = 0;
            this._nLast = null;
            if (this._notifMode === 'compact') {
                this._setNotifMode('list');
            } else {
                const i = this._notifications.indexOf(entry);
                this._notifIndex = (i >= 0 && i < 4) ? i : 0;
                this._setNotifMode('compact');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _notifRowFromEvent(event) {
        const find = (a) => {
            while (a && a !== this._islandActor) {
                if (a instanceof St.Button) return 'button';
                if (a._notifRow) return a;
                a = a.get_parent();
            }
            return null;
        };
        let r = null;
        try { r = find(event.get_source()); } catch (e) {}
        if (!r) {
            try {
                const [x, y] = event.get_coords();
                r = find(global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y));
            } catch (e) {}
        }
        return r;
    }

    // Click / swipe on cards and rows, seen at the stage's capture phase.
    _onStageCapturedNotif(event) {
        if (!this._islandActor || !this._notifPage) return Clutter.EVENT_PROPAGATE;
        let type;
        try { type = event.type(); } catch (e) { return Clutter.EVENT_PROPAGATE; }
        try {
            if (type === Clutter.EventType.BUTTON_PRESS) {
                this._nPress = null;
                if (event.get_button() !== 1 || !this._isExpanded || this._activeTab !== 'notifications')
                    return Clutter.EVENT_PROPAGATE;
                const row = this._notifRowFromEvent(event);
                if (!row || row === 'button') return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                this._nPress = { row, x, y };
            } else if (type === Clutter.EventType.BUTTON_RELEASE) {
                const p = this._nPress;
                this._nPress = null;
                if (!p || event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                const dx = x - p.x, dy = y - p.y;
                const info = p.row._notifRow;
                if (info.big && Math.abs(dx) > 36 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                    this._notifNavigate(dx < 0 ? 1 : -1);      // swipe left = next
                } else if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
                    this._notifClick(info.entry);
                }
            }
        } catch (e) {
            console.log(`[dynamic-island] notif gesture error: ${e}`);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _relativeTime(dt) {
        try {
            const now = GLib.DateTime.new_now_local();
            const diffSec = now.difference(dt) / 1000000;
            if (diffSec < 60) return 'Now';
            if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
            if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
            return `${Math.floor(diffSec / 86400)}d`;
        } catch (e) {
            return '';
        }
    }

    // ==================== System status ====================

    _initSystemMonitor() {
        const sysTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            this._updateSystemStats();
            this._updateNetworkStatus();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(sysTimer);
    }

    // ==================== Wallpaper slideshow ====================

    _initWallpaperManager() {
        try {
            this._wallpaperSettings = new Gio.Settings({ schema_id: 'org.gnome.desktop.background' });
        } catch (e) {
            this._wallpaperSettings = null;
        }
        this._syncIntervalIdxFromSettings();
        this._syncWallpaperIntervalLabel();
        this._rescanWallpapers();
    }

    _wallpaperImageExts() {
        return ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.jxl',
            '.bmp', '.svg', '.tif', '.tiff', '.gif'];
    }

    _scanWallpaperFolder(dir, depth, gen) {
        // Stale scans (superseded by a settings-triggered rescan) abort
        // without touching the new scan's counters.
        const finishOne = () => {
            if (!this._islandActor || gen !== this._wallpaperScanGen) return;
            this._wallpaperScanPending--;
            // May finalize more than once as subfolders complete after an
            // early root finished - harmless and idempotent, last write wins
            // with the full set.
            if (this._wallpaperScanPending <= 0) {
                this._wallpaperScanPending = 0;
                const uniq = [...new Set(this._wallpaperScanResults)];
                uniq.sort();
                this._wallpaperFiles = uniq;
                this._syncWallpaperIndexToCurrent();
                this._updateWallpaperDisplay();
            }
        };
        const maxDepth = this._wallpaperMaxDepth();
        if (depth > maxDepth) {
            finishOne();
            return;
        }
        dir.enumerate_children_async(
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT,
            this._fileReadCancellable,
            (source, result) => {
                if (!this._islandActor || gen !== this._wallpaperScanGen) return;
                let enumerator = null;
                try {
                    enumerator = source.enumerate_children_finish(result);
                } catch (e) {
                    finishOne();
                    return;
                }
                this._readWallpaperBatch(enumerator, dir, depth, gen, finishOne);
            }
        );
    }

    _readWallpaperBatch(enumerator, dir, depth, gen, finishOne) {
        enumerator.next_files_async(50, GLib.PRIORITY_DEFAULT, this._fileReadCancellable, (source, result) => {
            if (!this._islandActor || gen !== this._wallpaperScanGen) return;
            let infos = [];
            try {
                infos = source.next_files_finish(result);
            } catch (e) {
                try { enumerator.close_async(GLib.PRIORITY_DEFAULT, null, () => {}); } catch (_e) {}
                finishOne();
                return;
            }
            if (infos.length === 0) {
                try { enumerator.close_async(GLib.PRIORITY_DEFAULT, null, () => {}); } catch (e) {}
                finishOne();
                return;
            }
            const exts = this._wallpaperImageExts();
            const maxDepth = this._wallpaperMaxDepth();
            for (const info of infos) {
                try {
                    const name = info.get_name();
                    if (!name || name.startsWith('.')) continue;
                    const child = dir.get_child(name);
                    const ftype = info.get_file_type();
                    if (ftype === Gio.FileType.DIRECTORY) {
                        if (depth < maxDepth) {
                            this._wallpaperScanPending++;
                            this._scanWallpaperFolder(child, depth + 1, gen);
                        }
                    } else if (ftype === Gio.FileType.REGULAR) {
                        const lower = name.toLowerCase();
                        if (exts.some(ext => lower.endsWith(ext))) {
                            const p = child.get_path();
                            if (p) this._wallpaperScanResults.push(p);
                        }
                    }
                } catch (e) {}
            }
            this._readWallpaperBatch(enumerator, dir, depth, gen, finishOne);
        });
    }

    _syncWallpaperIndexToCurrent() {
        if (!this._wallpaperSettings || this._wallpaperFiles.length === 0) return;
        try {
            // Compare by proper file URI - plain `file://${path}` breaks on
            // spaces (e.g. `Wallpaper 2.0`) and special chars.
            const current = this._wallpaperSettings.get_string('picture-uri')
                || this._wallpaperSettings.get_string('picture-uri-dark');
            if (!current) return;
            const idx = this._wallpaperFiles.findIndex(p => {
                try {
                    return Gio.File.new_for_path(p).get_uri() === current;
                } catch (e) {
                    return false;
                }
            });
            if (idx >= 0) this._wallpaperIndex = idx;
        } catch (e) {}
    }

    _updateWallpaperDisplay() {
        if (!this._wallpaperSlideLabel) return;
        const total = this._wallpaperFiles.length;
        if (total === 0) {
            this._wallpaperSlideLabel.text = 'No images found';
            if (this._wallpaperNameLabel) this._wallpaperNameLabel.text = '';
            if (this._wallpaperFolderLabel) this._wallpaperFolderLabel.text = '';
            if (this._wallpaperIcon) {
                try {
                    this._wallpaperIcon.gicon = null;
                    this._wallpaperIcon.icon_name = 'image-x-generic-symbolic';
                    this._wallpaperIcon.icon_size = 36;
                } catch (e) {}
            }
            this._wallpaperFreePix = null;
            this._showSquareIcon(this._wallpaperFreeArea, this._wallpaperThumbBox, this._wallpaperIcon);
            this._updateWallpaperTint(null);
            return;
        }
        if (this._wallpaperIndex < 0 || this._wallpaperIndex >= total) this._wallpaperIndex = 0;
        const path = this._wallpaperFiles[this._wallpaperIndex];
        const base = path.split('/').pop().replace(/\.[^.]+$/, '');
        this._wallpaperSlideLabel.text = `Current Slide  ${this._wallpaperIndex + 1}/${total}`;
        if (this._wallpaperNameLabel) this._wallpaperNameLabel.text = base;
        if (this._wallpaperFolderLabel) {
            const parts = path.split('/');
            this._wallpaperFolderLabel.text = parts.length > 1 ? parts[parts.length - 2] : '';
        }
        // Live thumbnail in the header tile so the page visibly shows the
        // current image instead of a generic placeholder. The icon fills
        // the transparent tile edge-to-edge; crossfade on change.
        const thumbChanged = this._lastWallpaperThumbPath !== path;
        this._lastWallpaperThumbPath = path;
        if (this._wallpaperIcon) {
            try {
                const file = Gio.File.new_for_path(path);
                this._wallpaperIcon.icon_name = null;
                this._wallpaperIcon.gicon = new Gio.FileIcon({ file });
                this._wallpaperIcon.icon_size = 64;
            } catch (e) {}
        }
        // Free-ratio thumbnail when enabled, classic square tile otherwise.
        if (this._freeThumbs()) {
            const px = this._showFreeArea(this._wallpaperFreeArea, this._wallpaperThumbBox, this._wallpaperIcon, path, 120, 64);
            this._wallpaperFreePix = px;
            if (!px) this._showSquareIcon(this._wallpaperFreeArea, this._wallpaperThumbBox, this._wallpaperIcon);
        } else {
            this._wallpaperFreePix = null;
            this._showSquareIcon(this._wallpaperFreeArea, this._wallpaperThumbBox, this._wallpaperIcon);
        }
        if (this._wallpaperThumbBox) {
            if (thumbChanged && this._animationsEnabled() && this._wallpaperThumbBox.mapped) {
                this._wallpaperThumbBox.opacity = 0;
                this._wallpaperThumbBox.ease({
                    opacity: 255,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                this._wallpaperThumbBox.opacity = 255;
            }
        }
        this._updateWallpaperTint(path);
    }

    // The island adopts its background color from the current wallpaper:
    // a small downscaled average, blended mostly toward obsidian and
    // lightness-capped so white text stays readable on bright wallpapers.
    //
    // Decoding is asynchronous (GdkPixbuf.new_from_file_at_scale_async) so a
    // 4K wallpaper never stalls the compositor's main thread for a full
    // decode. A monotonically increasing generation token discards results
    // from superseded requests (rapid slide changes / rescans) so the tint
    // always reflects the most recently requested path.
    _updateWallpaperTint(path) {
        let tintOn = true;
        try {
            if (this._settings) tintOn = this._settings.get_boolean('wallpaper-tint');
        } catch (e) {}
        if (!tintOn || !path) {
            if (this._wallpaperTint || this._wallpaperAvg) {
                this._wallpaperTint = null;
                this._wallpaperAvg = null;
                this._refreshIslandStyle();
            }
            return;
        }
        if (this._lastTintPath === path && this._wallpaperTint) return;
        this._lastTintPath = path;

        this._tintGen = (this._tintGen || 0) + 1;
        const gen = this._tintGen;
        const apply = (px) => {
            if (gen !== this._tintGen || !this._islandActor) return;
            try {
                const res = this._averageWallpaperColor(px);
                if (res) {
                    this._wallpaperAvg = res.avg;
                    this._wallpaperTint = res.tint;
                    this._refreshIslandStyle();
                }
            } catch (e) {}
        };

        try {
            const asyncFn = GdkPixbuf.Pixbuf.new_from_file_at_scale_async;
            if (typeof asyncFn === 'function') {
                GdkPixbuf.Pixbuf.new_from_file_at_scale_async(
                    path, 16, 16, true, this._fileReadCancellable,
                    (obj, result) => {
                        try {
                            apply(GdkPixbuf.Pixbuf.new_from_file_at_scale_finish(result));
                        } catch (e) {
                            // Fall through to the sync path only if the async
                            // decode itself was unavailable/failed mid-flight;
                            // a cancelled decode (disable) must stay silent.
                        }
                    });
                return;
            }
        } catch (e) {}
        // Fallback: synchronous decode (older GdkPixbuf without the async
        // entry point). Rare on GNOME 45-50, kept for safety.
        try {
            apply(GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 16, 16, true));
        } catch (e) {}
    }

    _averageWallpaperColor(px) {
        try {
            const w = px.get_width();
            const h = px.get_height();
            if (w <= 0 || h <= 0) return null;
            const rowstride = px.get_rowstride();
            const channels = px.get_n_channels();
            const pixels = px.get_pixels();
            let r = 0, g = 0, b = 0, n = 0;
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const o = y * rowstride + x * channels;
                    r += pixels[o];
                    g += pixels[o + 1];
                    b += pixels[o + 2];
                    n++;
                }
            }
            if (!n) return null;
            r = Math.round(r / n);
            g = Math.round(g / n);
            b = Math.round(b / n);
            const base = [9, 11, 18];
            const avg = [r, g, b];
            let m = [
                Math.round(base[0] * 0.65 + r * 0.35),
                Math.round(base[1] * 0.65 + g * 0.35),
                Math.round(base[2] * 0.65 + b * 0.35),
            ];
            const lum = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
            if (lum > 90) {
                const s = 90 / lum;
                m = m.map(v => Math.max(0, Math.min(255, Math.round(v * s))));
            }
            return { avg, tint: m };
        } catch (e) {
            return null;
        }
    }

    _wallpaperTintBase() {
        try {
            if (this._settings) {
                // Background mode wins when it has a live sample; otherwise
                // the wallpaper tint; otherwise the obsidian base.
                if (this._settings.get_string('tint-source') === 'background' && this._bgTint) {
                    return this._bgTint;
                }
                if (this._settings.get_boolean('wallpaper-tint') && this._wallpaperTint) {
                    return this._wallpaperTint;
                }
            } else if (this._wallpaperTint) {
                return this._wallpaperTint;
            }
        } catch (e) {}
        return [9, 11, 18];
    }

    _tintSource() {
        try {
            if (this._settings) return this._settings.get_string('tint-source');
        } catch (e) {}
        return 'wallpaper';
    }

    _restartBgSampler() {
        if (this._bgSampleTimerId) {
            try { GLib.source_remove(this._bgSampleTimerId); } catch (e) {}
            const idx = this._timers.indexOf(this._bgSampleTimerId);
            if (idx >= 0) this._timers.splice(idx, 1);
            this._bgSampleTimerId = null;
        }
        if (this._bgFocusId && this._bgFocusObj) {
            try { this._bgFocusObj.disconnect(this._bgFocusId); } catch (e) {}
            this._bgFocusId = null;
            this._bgFocusObj = null;
        }
        if (!this._islandActor || this._tintSource() !== 'background') return;
        // Sample immediately on focus changes; periodic top-up every 3s.
        try {
            const display = global.display;
            if (display) {
                this._bgFocusObj = display;
                this._bgFocusId = display.connect('notify::focus-window', () => this._sampleBackground());
            }
        } catch (e) {}
        this._sampleBackground();
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            if (!this._islandActor || this._tintSource() !== 'background') return GLib.SOURCE_REMOVE;
            // If the screenshot tool is confirmed unavailable, there's no
            // point waking every 3s forever - stop the sampler and fall back
            // to the wallpaper tint permanently for this session.
            if (this._screenshotTool === null) {
                this._bgSampleTimerId = null;
                return GLib.SOURCE_REMOVE;
            }
            this._sampleBackground();
            return GLib.SOURCE_CONTINUE;
        });
        this._bgSampleTimerId = timer;
        this._timers.push(timer);
    }

    _getScreenshotTool() {
        // Resolves to { shot } or null. The shell's screenshot module is an
        // internal resource that is NOT importable from extension code on
        // modern GNOME (verified on 50: all candidate paths throw). When the
        // first probe fails we cache `null` and never retry, so the 3s
        // background-sample timer doesn't keep hammering a dead import.
        if (this._screenshotTool !== undefined) return Promise.resolve(this._screenshotTool);
        const candidates = [
            'resource:///org/gnome/shell/ui/screenshot.js',
            'resource:///org/gnome/shell/ui/screenshotUi.js',
            'resource:///org/gnome/shell/misc/screenshot.js',
        ];
        const tryNext = (i) => {
            if (i >= candidates.length) {
                this._screenshotTool = null;
                return null;
            }
            return import(candidates[i]).then(mod => {
                try {
                    const Cls = mod.Screenshot || mod.default;
                    if (!Cls) {
                        this._screenshotTool = null;
                        return null;
                    }
                    const inst = new Cls();
                    const fn = inst.screenshot_area || inst.screenshotArea;
                    if (typeof fn !== 'function') {
                        this._screenshotTool = null;
                        return null;
                    }
                    this._screenshotTool = { shot: fn.bind(inst) };
                    return this._screenshotTool;
                } catch (e) {
                    this._screenshotTool = null;
                    return null;
                }
            }).catch(() => tryNext(i + 1));
        };
        return tryNext(0).then(tool => {
            // Cache null so subsequent _sampleBackground() calls short-circuit.
            if (!tool) this._screenshotTool = null;
            return tool;
        });
    }

    _sampleBackground() {
        if (!this._islandActor || this._tintSource() !== 'background') return;
        // If the screenshot tool already resolved to null, background sampling
        // is impossible on this shell - don't probe again.
        if (this._screenshotTool === null) return;
        try {
            if (Main.sessionMode && Main.sessionMode.currentMode !== 'user') return;
        } catch (e) {}
        // Sample a small block at the focused window's center: cheap
        // (~64x36 PNG) and it never includes the island itself.
        let rect = null;
        try {
            const win = global.display ? global.display.get_focus_window() : null;
            if (!win || win.minimized) return;
            const r = win.get_frame_rect();
            if (!r || r.width < 10 || r.height < 10) return;
            const w = 64, h = 36;
            rect = {
                x: Math.max(0, Math.floor(r.x + r.width / 2 - w / 2)),
                y: Math.max(0, Math.floor(r.y + r.height / 2 - h / 2)),
                w, h,
            };
        } catch (e) {
            return;
        }
        const tmpPath = GLib.build_filenamev([GLib.get_tmp_dir(), 'dynamic-island-bg-sample.png']);
        this._bgGen = (this._bgGen || 0) + 1;
        const gen = this._bgGen;
        this._getScreenshotTool().then(tool => {
            if (!tool || !this._islandActor || this._tintSource() !== 'background' || gen !== this._bgGen) return;
            const applyBg = () => {
                if (gen !== this._bgGen || !this._islandActor || this._tintSource() !== 'background') return;
                const apply = (px) => {
                    if (gen !== this._bgGen || !this._islandActor) return;
                    try {
                        const res = this._averageWallpaperColor(px);
                        if (res && res.tint) {
                            this._bgTint = res.tint;
                            this._refreshIslandStyle();
                        }
                    } catch (e) {}
                };
                // Async decode so even this 64x36 sample never blocks the
                // main thread (matters more for the wallpaper path, but
                // keeping one code path is simpler and consistent).
                try {
                    if (typeof GdkPixbuf.Pixbuf.new_from_file_at_scale_async === 'function') {
                        GdkPixbuf.Pixbuf.new_from_file_at_scale_async(
                            tmpPath, 16, 16, true, this._fileReadCancellable,
                            (obj, result) => {
                                try {
                                    apply(GdkPixbuf.Pixbuf.new_from_file_at_scale_finish(result));
                                } catch (e) {}
                            });
                        return;
                    }
                } catch (e) {}
                try {
                    apply(GdkPixbuf.Pixbuf.new_from_file_at_scale(tmpPath, 16, 16, true));
                } catch (e) {}
            };
            try {
                // Never flash: a white blink on every sample would be unbearable.
                const r = tool.shot(rect.x, rect.y, rect.w, rect.h, false, tmpPath, () => {});
                if (r && typeof r.then === 'function') r.then(applyBg).catch(() => {});
                else {
                    // Fallback when the shell's screenshot_area returns nothing
                    // awaitable: give the file time to land, then decode.
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                        applyBg();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } catch (e) {}
        });
    }

    _applyWallpaper(index) {
        if (!this._wallpaperSettings || this._wallpaperFiles.length === 0) return;
        const path = this._wallpaperFiles[index];
        if (!path) return;
        let uri = null;
        try {
            uri = Gio.File.new_for_path(path).get_uri();
        } catch (e) {
            return;
        }
        try {
            this._wallpaperSettings.set_string('picture-uri', uri);
            this._wallpaperSettings.set_string('picture-uri-dark', uri);
        } catch (e) {}
    }

    _wallpaperStep(delta) {
        const total = this._wallpaperFiles.length;
        if (total === 0) return;
        this._wallpaperIndex = (this._wallpaperIndex + delta + total) % total;
        this._applyWallpaper(this._wallpaperIndex);
        this._updateWallpaperDisplay();
    }

    _wallpaperIntervalOptions() {
        return [15, 30, 60, 300, 900];
    }

    _formatWallpaperInterval(sec) {
        return sec < 60 ? `${sec}s` : `${Math.round(sec / 60)}m`;
    }

    _syncWallpaperIntervalLabel() {
        const opts = this._wallpaperIntervalOptions();
        if (this._wallpaperIntervalIdx == null
            || this._wallpaperIntervalIdx < 0
            || this._wallpaperIntervalIdx >= opts.length) {
            this._wallpaperIntervalIdx = 1;
        }
        if (this._wallpaperIntervalBtn) {
            this._wallpaperIntervalBtn.label =
                this._formatWallpaperInterval(opts[this._wallpaperIntervalIdx]);
        }
    }

    _startWallpaperTimer() {
        const sec = this._wallpaperIntervalSeconds(this._wallpaperIntervalIdx);
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, sec, () => {
            if (!this._islandActor || !this._wallpaperPlaying) return GLib.SOURCE_REMOVE;
            this._wallpaperStep(1);
            return GLib.SOURCE_CONTINUE;
        });
        this._wallpaperTimer = timer;
        this._timers.push(timer);
    }

    _stopWallpaperTimer() {
        if (this._wallpaperTimer) {
            try { GLib.source_remove(this._wallpaperTimer); } catch (e) {}
            const idx = this._timers.indexOf(this._wallpaperTimer);
            if (idx >= 0) this._timers.splice(idx, 1);
            this._wallpaperTimer = null;
        }
    }

    _wallpaperCycleInterval() {
        const opts = this._wallpaperIntervalOptions();
        const next = opts[((this._wallpaperIntervalIdx ?? 1) + 1) % opts.length];
        // Persist so Settings and the button never disagree; the
        // settings-changed handler applies it (label + live timer).
        let applied = false;
        try {
            if (this._settings) {
                this._settings.set_int('wallpaper-interval', next);
                applied = true;
            }
        } catch (e) {}
        if (!applied) {
            this._wallpaperIntervalIdx = opts.indexOf(next);
            this._syncWallpaperIntervalLabel();
            if (this._wallpaperPlaying) {
                this._stopWallpaperTimer();
                this._startWallpaperTimer();
            }
        }
    }

    _wallpaperTogglePlay() {
        this._wallpaperPlaying = !this._wallpaperPlaying;
        if (this._wallpaperPlaying) {
            this._lastWallpaperPlayTime = GLib.get_monotonic_time();
        }
        if (this._wallpaperPlayBtn) {
            this._wallpaperPlayBtn.child.icon_name = this._wallpaperPlaying
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        }
        if (this._wallpaperPlaying) {
            this._startWallpaperTimer();
        } else {
            this._stopWallpaperTimer();
        }
    }

    _initStatusMonitors() {
        try {
            this._networkMonitor = Gio.NetworkMonitor.get_default();
            this._netMonitorSignalId = this._networkMonitor.connect('network-changed', () => this._updateNetworkStatus());
        } catch (e) {
            this._networkMonitor = null;
        }

        this._lastNetBytes = 0;
        this._lastNetStamp = 0;
        this._updateNetworkStatus();
    }

    _setStatusValue(key, text, isOn) {
        const valueLabel = this[`_status_${key}_value`];
        const dot = this[`_status_${key}_dot`];
        if (valueLabel) valueLabel.text = text;
        if (dot) {
            dot.remove_style_class_name('on');
            dot.remove_style_class_name('off');
            if (isOn !== undefined) dot.add_style_class_name(isOn ? 'on' : 'off');
        }
    }

    _updateSystemStats() {
        // Async (Gio.File.load_contents_async) instead of the blocking
        // GLib.file_get_contents - this runs every 2s on a timer, and a
        // synchronous read stalls the whole compositor's main loop for its
        // duration, however brief.
        Gio.File.new_for_path('/proc/meminfo').load_contents_async(this._fileReadCancellable, (file, result) => {
            try {
                const [, memContents] = file.load_contents_finish(result);
                const text = new TextDecoder().decode(memContents);
                const memTotalMatch = text.match(/MemTotal:\s+(\d+)\s+kB/);
                const memAvailMatch = text.match(/MemAvailable:\s+(\d+)\s+kB/);
                if (memTotalMatch && memAvailMatch) {
                    const total = parseInt(memTotalMatch[1], 10);
                    const avail = parseInt(memAvailMatch[1], 10);
                    const percent = Math.round(((total - avail) / total) * 100);
                    this._setStatusValue('ram', `${percent}%`, percent < 85);
                }
            } catch (e) {}
        });

        Gio.File.new_for_path('/proc/stat').load_contents_async(this._fileReadCancellable, (file, result) => {
            try {
                const [, statContents] = file.load_contents_finish(result);
                const text = new TextDecoder().decode(statContents);
                const line = text.split('\n')[0];
                const parts = line.trim().split(/\s+/).slice(1).map(n => parseInt(n, 10));
                const idle = parts[3] + (parts[4] || 0);
                const total = parts.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
                if (this._lastCpuTotal > 0) {
                    const deltaTotal = total - this._lastCpuTotal;
                    const deltaIdle = idle - this._lastCpuIdle;
                    if (deltaTotal > 0) {
                        const percent = Math.round(100 * (1 - deltaIdle / deltaTotal));
                        const clamped = Math.max(0, Math.min(100, percent));
                        this._setStatusValue('cpu', `${clamped}%`, clamped < 85);
                    }
                }
                this._lastCpuTotal = total;
                this._lastCpuIdle = idle;
            } catch (e) {}
        });
    }

    // Real throughput from /proc/net/dev (sum of all non-loopback rx+tx byte
    // deltas since the last 2s tick), not just a connected/disconnected flag.
    _updateNetworkStatus() {
        const available = this._networkMonitor ? this._networkMonitor.get_network_available() : true;
        // Async (Gio.File.load_contents_async) instead of the blocking
        // GLib.file_get_contents - same reasoning as _updateSystemStats.
        Gio.File.new_for_path('/proc/net/dev').load_contents_async(this._fileReadCancellable, (file, result) => {
            try {
                const [, contents] = file.load_contents_finish(result);
                const text = new TextDecoder().decode(contents);
                let totalBytes = 0;
                text.split('\n').slice(2).forEach((line) => {
                    const parts = line.trim().split(/\s+/);
                    if (parts.length < 10 || parts[0].startsWith('lo:')) return;
                    const iface = parts[0].replace(':', '');
                    if (iface === 'lo') return;
                    totalBytes += parseInt(parts[1], 10) || 0; // rx bytes
                    totalBytes += parseInt(parts[9], 10) || 0; // tx bytes
                });

                const now = GLib.get_monotonic_time();
                if (this._lastNetStamp > 0 && totalBytes >= this._lastNetBytes) {
                    const elapsedSec = (now - this._lastNetStamp) / 1000000;
                    const bytesPerSec = elapsedSec > 0 ? (totalBytes - this._lastNetBytes) / elapsedSec : 0;
                    const kbPerSec = bytesPerSec / 1024;
                    const label = !available ? 'Disconnected'
                        : kbPerSec < 1 ? 'Idle'
                        : kbPerSec < 1024 ? `${kbPerSec.toFixed(0)} KB/s`
                        : `${(kbPerSec / 1024).toFixed(1)} MB/s`;
                    this._setStatusValue('network', label, available);
                } else {
                    this._setStatusValue('network', available ? 'Connected' : 'Disconnected', available);
                }
                this._lastNetBytes = totalBytes;
                this._lastNetStamp = now;
            } catch (e) {
                this._setStatusValue('network', 'Unknown', undefined);
            }
        });
    }

    // ==================== Calendar events ====================

    _initCalendarEvents() {
        this._calendarEvents = new Map();
        // The real CalendarServer protocol is subscribe-based: events
        // arrive on EventsAddedOrUpdated after SetTimeRange. (There is no
        // GetEvents method - verified via introspection.)
        try {
            const addedId = Gio.DBus.session.signal_subscribe(
                'org.gnome.Shell.CalendarServer',
                'org.gnome.Shell.CalendarServer',
                'EventsAddedOrUpdated',
                '/org/gnome/Shell/CalendarServer',
                null,
                Gio.DBusSignalFlags.NONE,
                (conn, sender, path, iface, signal, params) => {
                    if (!this._islandActor) return;
                    try {
                        const [events] = params.recursiveUnpack();
                        this._mergeCalendarEvents(events || []);
                    } catch (e) {}
                });
            this._dbusSignalIds.push(addedId);
            const removedId = Gio.DBus.session.signal_subscribe(
                'org.gnome.Shell.CalendarServer',
                'org.gnome.Shell.CalendarServer',
                'EventsRemoved',
                '/org/gnome/Shell/CalendarServer',
                null,
                Gio.DBusSignalFlags.NONE,
                (conn, sender, path, iface, signal, params) => {
                    if (!this._islandActor) return;
                    try {
                        const [ids] = params.recursiveUnpack();
                        for (const id of ids || []) {
                            try {
                                this._calendarEvents.delete(id);
                            } catch (e) {}
                        }
                        this._renderCalendarEvents();
                    } catch (e) {}
                });
            this._dbusSignalIds.push(removedId);
        } catch (e) {}
        this._requestCalendarRange();
        const calTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 900, () => {
            if (!this._islandActor) return GLib.SOURCE_REMOVE;
            this._requestCalendarRange();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(calTimer);
    }

    _requestCalendarRange() {
        if (!this._islandActor) return;
        try {
            const nowUs = GLib.get_real_time();
            Gio.DBus.session.call(
                'org.gnome.Shell.CalendarServer',
                '/org/gnome/Shell/CalendarServer',
                'org.gnome.Shell.CalendarServer',
                'SetTimeRange',
                new GLib.Variant('(xxb)', [nowUs, nowUs + 7 * 86400 * 1000000, false]),
                null,
                Gio.DBusCallFlags.NONE, -1, this._fileReadCancellable,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                    } catch (e) {}
                });
        } catch (e) {}
    }

    _mergeCalendarEvents(events) {
        try {
            for (const ev of events) {
                const parsed = this._parseCalendarEvent(ev);
                if (parsed && parsed.id) this._calendarEvents.set(parsed.id, parsed);
            }
            this._renderCalendarEvents();
        } catch (e) {}
    }

    // Event tuples are (id, summary, start, end, props); dict shapes are
    // tolerated too. Times may be sec, ms or usec - normalized by size.
    _parseCalendarEvent(ev) {
        try {
            if (Array.isArray(ev)) {
                const [id, summary, start, end, dict] = ev;
                const s = (typeof summary === 'string' && summary)
                    ? summary
                    : this._calField(dict || {}, ['summary']);
                const t = this._normCalTime(start)
                    ?? this._calTime(dict || {}, ['dtstart', 'start', 'dtStart']);
                if (!s) return null;
                return { id: String(id ?? `${s}${t}`), summary: s, start: t };
            }
            if (ev && typeof ev === 'object') {
                const summary = this._calField(ev, ['summary']);
                const start = this._calTime(ev, ['dtstart', 'start', 'dtStart']);
                if (!summary) return null;
                return { id: String(ev.id ?? ev.uid ?? `${summary}${start}`), summary, start };
            }
        } catch (e) {}
        return null;
    }

    _normCalTime(v) {
        try {
            if (typeof v !== 'number' || !(v > 0)) return null;
            if (v > 1e14) return Math.floor(v / 1000000); // usec
            if (v > 1e11) return Math.floor(v / 1000); // msec
            return Math.floor(v); // sec
        } catch (e) {
            return null;
        }
    }

    _renderCalendarEvents() {
        if (!this._calNoteLabel) return;
        try {
            const upcoming = [...(this._calendarEvents || new Map()).values()]
                .filter(e => e && e.summary && e.start);
            upcoming.sort((a, b) => a.start - b.start);
            const now = Math.floor(GLib.get_real_time() / 1000000);
            const next = upcoming.find(e => e.start >= now - 300) || upcoming[0];
            if (next) {
                const dt = GLib.DateTime.new_from_unix_local(next.start);
                const label = next.start >= now - 300 ? dt.format('%-I:%M %p') : dt.format('%a %-I:%M %p');
                this._calNoteLabel.text = `• ${label}  ${next.summary}`;
            } else if (upcoming.length > 0) {
                this._calNoteLabel.text = `${upcoming.length} upcoming this week`;
            }
            // No events at all: keep whatever text is already there.
        } catch (e) {}
    }

    _calField(ev, names) {
        for (const n of names) {
            try {
                const v = ev[n];
                if (v === null || v === undefined) continue;
                if (typeof v === 'string' && v) return v;
                if (typeof v.unpack === 'function') {
                    const u = v.unpack();
                    if (typeof u === 'string' && u) return u;
                    if (u !== null && u !== undefined) return String(u);
                } else if (typeof v === 'number') {
                    return String(v);
                }
            } catch (e) {}
        }
        return null;
    }

    _calTime(ev, names) {
        for (const n of names) {
            try {
                const v = ev[n];
                if (v === null || v === undefined) continue;
                if (typeof v === 'number') {
                    const t = this._normCalTime(v);
                    if (t) return t;
                    continue;
                }
                if (typeof v.unpack === 'function') {
                    const u = v.unpack();
                    if (typeof u === 'number') {
                        const t = this._normCalTime(u);
                        if (t) return t;
                    } else if (typeof u === 'string' && u) {
                        const dt = GLib.DateTime.new_from_iso8601(u, null);
                        if (dt) return dt.to_unix();
                    }
                } else if (typeof v === 'string' && v) {
                    const dt = GLib.DateTime.new_from_iso8601(v, null);
                    if (dt) return dt.to_unix();
                }
            } catch (e) {}
        }
        return null;
    }

    _openCalendarApp() {
        try {
            const app = Shell.AppSystem.get_default().lookup_app('org.gnome.Calendar');
            if (app) {
                app.activate();
            }
        } catch (e) {}
    }

    // ==================== Clock / helpers ====================

    _updateClock() {
        const t = this._formatCurrentTime();
        this._setClockText(this._collapsedLabel, t);
        if (this._calDayLabel) this._calDayLabel.text = this._formatFullDate();
        if (this._calTimeLabel) this._calTimeLabel.text = t;
    }

    _formatCurrentTime() {
        const now = GLib.DateTime.new_now_local();
        try {
            if (this._settings && this._settings.get_string('clock-format') === '12h') {
                return now.format('%-I:%M %p');
            }
        } catch (e) {}
        return now.format('%H:%M');
    }

    _formatFullDate() {
        const now = GLib.DateTime.new_now_local();
        return now.format('%A, %b %d');
    }

    // ==================== Weather (libgweather) ====================

    _initWeatherMonitor() {
        this._weatherInfo = null;
        this._weatherUpdatedId = null;
        this._weatherSettings = null;
        this._weatherSettingsChangedId = null;
        try {
            // Same saved location the shell clock's own weather uses.
            this._weatherSettings = new Gio.Settings({ schema_id: 'org.gnome.shell.weather' });
            this._weatherSettingsChangedId = this._weatherSettings.connect(
                'changed::locations', () => this._loadWeatherLocation());
        } catch (e) {
            this._weatherSettings = null;
        }
        this._loadWeatherLocation();
        this._updateWeatherVisibility();
        this._restartWeatherTimer();
    }

    _loadWeatherLocation() {
        this._updateWeatherDisplay();
        // Dynamic import: a static `import ... from 'gi://GWeather'` would
        // kill the whole extension on systems without libgweather.
        import('gi://GWeather').then(GWeatherMod => {
            if (!this._islandActor) return;
            const GWeather = GWeatherMod.default;
            try {
                let location = null;
                if (this._weatherSettings) {
                    try {
                        const locs = this._weatherSettings.get_value('locations');
                        if (locs && locs.n_children() > 0) {
                            // Array of variants, each wrapping
                            // (uint32 version, variant location) - deserialize
                            // takes the whole entry.
                            const entry = locs.get_child_value(0).get_variant();
                            const world = GWeather.Location.get_world();
                            if (world) location = world.deserialize(entry);
                        }
                    } catch (e) {}
                }
                if (!location) {
                    this._updateWeatherDisplay();
                    return;
                }
                if (this._weatherInfo) {
                    try {
                        if (this._weatherUpdatedId) this._weatherInfo.disconnect(this._weatherUpdatedId);
                    } catch (e) {}
                    this._weatherUpdatedId = null;
                    this._weatherInfo = null;
                }
                this._weatherInfo = new GWeather.Info({ location });
                // libgweather refuses network updates without both of these.
                try {
                    this._weatherInfo.set_application_id('org.gnome.Shell');
                    this._weatherInfo.set_contact_info(
                        'https://github.com/shoyoshaurya/gnome-dynamic-island');
                } catch (e) {}
                this._weatherUpdatedId = this._weatherInfo.connect(
                    'updated', () => this._updateWeatherDisplay());
                try {
                    this._weatherInfo.update();
                } catch (e) {}
                this._updateWeatherDisplay();
            } catch (e) {
                this._updateWeatherDisplay();
            }
        }).catch(() => {
            // libgweather missing - placeholder stays.
        });
    }

    _updateWeatherDisplay() {
        if (!this._weatherTempLabel) return;
        let temp = '—';
        let cond = 'No location set';
        let icon = 'weather-overcast-symbolic';
        try {
            if (this._weatherInfo && this._weatherInfo.is_valid()) {
                try {
                    const t = this._weatherInfo.get_temp_summary();
                    if (t) temp = t;
                } catch (e) {}
                try {
                    const c = this._weatherInfo.get_conditions();
                    if (c) cond = c;
                } catch (e) {}
                try {
                    const si = this._weatherInfo.get_symbolic_icon_name();
                    if (si) {
                        icon = si;
                    } else {
                        const gi = this._weatherInfo.get_icon_name();
                        if (gi) icon = `${gi}-symbolic`;
                    }
                } catch (e) {}
            } else if (this._weatherInfo) {
                cond = 'Updating…';
            }
        } catch (e) {}
        try {
            this._weatherTempLabel.text = temp;
            this._weatherCondLabel.text = cond;
            this._weatherIcon.icon_name = icon;
        } catch (e) {}
    }

    _openWeatherApp() {
        try {
            const app = Shell.AppSystem.get_default().lookup_app('org.gnome.Weather');
            if (app) {
                app.activate();
                return;
            }
        } catch (e) {}
        // No weather app installed - offer the Date & Time settings page
        // where the shell weather location lives.
        try {
            Gio.AppInfo.create_from_commandline(
                'gnome-control-center datetime', 'Settings',
                Gio.AppInfoCreateFlags.NONE).launch([], null);
        } catch (e) {}
    }

    // Subtle press feedback for the round glass buttons.
    _pulseButton(btn) {
        if (!btn || !btn.mapped || !this._animationsEnabled()) return;
        try {
            btn.set_pivot_point(0.5, 0.5);
            btn.scale_x = 0.88;
            btn.scale_y = 0.88;
            btn.ease({
                scale_x: 1.0,
                scale_y: 1.0,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } catch (e) {}
    }
}

// Cubie sub-module constants.
const CUBIE_GAP = 4;            // hairline gap: it reads as a piece of the pill
const CUBIE_RATIO = 3 / 7;      // cubie : pill = 3 : 7  (3/10 of the whole)
const CUBIE_DETAIL_H = 200;     // island height while the app detail view is open

// Facial expressions: targets for a spring-animated face (see _stepFace).
const CUBIE_BASE = { open: 1, openR: null, happy: 0, heart: 0, mouthC: 0.45, mouthO: 0, mouthW: 0.5, mouthT: 0, blush: 0, zzz: 0, eyeX: 0, eyeY: 0 };
const CUBIE_EXPR = {
    neutral:   { weight: 3 },
    smile:     { weight: 3, happy: 0.15, mouthC: 0.9, mouthW: 0.62, blush: 0.25 },
    happy:     { weight: 2, happy: 1, mouthC: 1, mouthO: 0.55, mouthW: 0.7, blush: 0.8 },
    sleepy:    { weight: 1, open: 0.16, mouthC: 0.1, mouthW: 0.35, zzz: 1, eyeY: 0.4 },
    surprised: { weight: 1, open: 1.3, mouthC: 0, mouthO: 0.9, mouthW: 0.28 },
    wink:      { weight: 1.5, openR: 0.06, happy: 0.2, mouthC: 0.9, mouthW: 0.6, mouthT: 0.3, blush: 0.4 },
    love:      { weight: 1, heart: 1, mouthC: 0.9, mouthO: 0.25, mouthW: 0.6, blush: 1 },
    smirk:     { weight: 1.5, open: 0.9, mouthC: 0.55, mouthW: 0.55, mouthT: 0.8 },
    hmm:       { weight: 1, open: 0.9, mouthC: -0.1, mouthW: 0.4, mouthT: -0.3, eyeX: 0.6, eyeY: -0.5 },
    cheer:     { weight: 1, happy: 1, mouthC: 1, mouthO: 1, mouthW: 0.8, blush: 0.9 },
};

// Rounded-rect path; with squircle = true the corners use a superellipse
// (exponent 4.6) so curvature is continuous, like iOS icons.
function _tracePath(cr, W, H, r, squircle) {
    cr.newPath();
    if (!squircle) {
        cr.arc(W - r, r, r, -Math.PI / 2, 0);
        cr.arc(W - r, H - r, r, 0, Math.PI / 2);
        cr.arc(r, H - r, r, Math.PI / 2, Math.PI);
        cr.arc(r, r, r, Math.PI, 1.5 * Math.PI);
        cr.closePath();
        return;
    }
    const e = 2 / 4.6, N = 16, P = Math.PI / 2;
    const pt = (cx, cy, sx, sy, a, b) => cr.lineTo(cx + sx * r * Math.pow(a, e), cy + sy * r * Math.pow(b, e));
    cr.moveTo(r, 0);
    cr.lineTo(W - r, 0);
    for (let i = 0; i <= N; i++) { const t = P * i / N; pt(W - r, r, 1, -1, Math.sin(t), Math.cos(t)); }
    cr.lineTo(W, H - r);
    for (let i = 0; i <= N; i++) { const t = P * i / N; pt(W - r, H - r, 1, 1, Math.cos(t), Math.sin(t)); }
    cr.lineTo(r, H);
    for (let i = 0; i <= N; i++) { const t = P * i / N; pt(r, H - r, -1, 1, Math.sin(t), Math.cos(t)); }
    cr.lineTo(0, r);
    for (let i = 0; i <= N; i++) { const t = P * i / N; pt(r, r, -1, -1, Math.cos(t), Math.sin(t)); }
    cr.closePath();
}

function _hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    const f = (n) => {
        const k = (n + h * 12) % 12;
        return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    };
    return [f(0), f(8), f(4)];
}

function _roundRect(cr, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

// The Cubie: the right-hand 3/10 of the pill. Same glass (blur, tint, rim) as
// the pill, same height. Playing music -> it dances (visualizer); otherwise
// it has a small animated face. When the island opens it is absorbed into it,
// and it slides back out when the island returns to a pill.
// Hovering it opens a hidden tab (the dash's apps); right-click an app for a
// live window preview and the app's own options.
class Cubie {
    constructor(ext) {
        this._ext = ext;
        this._active = false;
    }

    // ------------------------------------------------------------ lifecycle

    enable() {
        if (this._active) return;
        this._active = true;
        this._appSys = Shell.AppSystem.get_default();
        this._open = false;
        this._opening = false;
        this._hover = false;
        this._shown = false;
        this._view = 'grid';
        this._prevTab = 'media';
        this._openTimer = 0;
        this._closeTimer = 0;
        this._restoreTimer = 0;
        this._tickId = 0;
        this._holdUntil = 0;
        this._reopenBlockUntil = 0;
        this._needLeave = false;
        this._watchId = 0;
        this._outTicks = 0;
        this._mainTicks = 0;
        this._scrollTarget = null;
        this._wins = [];
        this._winIdx = 0;
        this._radius = 0;
        this._initCharacter();

        this._buildCubie();
        this._buildArt();
        this._applyCubieBlur();
        this._buildPage();
        if (this._mode() === 'clipboard') this._startClipboard();
        this._tip = new St.Label({ style_class: 'cubie-tip', opacity: 0, visible: false });
        Main.layoutManager.uiGroup.add_child(this._tip);

        this._ids = [];
        const island = this._island();
        if (island) {
            for (const p of ['x', 'y', 'width', 'height', 'visible', 'opacity']) {
                this._ids.push([island, island.connect(`notify::${p}`, () => this._sync())]);
            }
        }
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._sync());
        try {
            this._favId = AppFavorites.getAppFavorites().connect('changed', () => {
                if (this._open && this._view === 'grid') this._showGrid();
            });
        } catch (e) {}
        this._sync();
    }

    disable() {
        if (!this._active) return;
        this._active = false;
        this._endSearchFocus();
        this._destroyArt();
        this._stopClipboard();
        this._stopTicker();
        this._stopWatch();
        this._killTimers();
        for (const [obj, id] of (this._ids || [])) {
            try { obj.disconnect(id); } catch (e) {}
        }
        this._ids = [];
        if (this._monitorsId) {
            try { Main.layoutManager.disconnect(this._monitorsId); } catch (e) {}
            this._monitorsId = null;
        }
        if (this._favId) {
            try { AppFavorites.getAppFavorites().disconnect(this._favId); } catch (e) {}
            this._favId = null;
        }
        try {
            if (this._ext._activeTab === 'cubie') this._ext._switchTab(this._prevTab || 'media', 0, true);
        } catch (e) {}
        for (const k of ['_page', '_tip']) {
            if (this[k]) { try { this[k].destroy(); } catch (e) {} this[k] = null; }
        }
        if (this._cubieActor) {
            try { Main.layoutManager.removeChrome(this._cubieActor); } catch (e) {}
            try { this._cubieActor.destroy(); } catch (e) {}
            this._cubieActor = null;
        }
        this._blurEffect = null;
        this._blurLayer = null;
        this._area = null;
    }

    destroy() { this.disable(); }

    _island() { return this._ext ? this._ext._islandActor : null; }

    _killTimers() {
        for (const k of ['_openTimer', '_closeTimer', '_restoreTimer', '_heightCheck', '_settleHover']) {
            if (this[k]) { try { GLib.source_remove(this[k]); } catch (e) {} this[k] = 0; }
        }
    }

    // ---------------------------------------------------------------- body

    _buildCubie() {
        const h = this._ext._collapsedHeight || 34;
        // Same CSS class and inline-style recipe as the island root.
        this._cubieActor = new St.Widget({
            style_class: 'dynamic-island-container',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            visible: false,
            opacity: 0,
        });
        this._cubieActor.set_size(h, h);

        this._blurLayer = new St.Widget({
            style_class: 'dynamic-island-blur-layer',
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        try {
            this._blurEffect = new RoundedBlurEffect({
                brightness: 1.0, radius: 20, cornerRadius: 0, tint: [0, 0, 0, 0],
            });
            this._blurLayer.add_effect(this._blurEffect);
        } catch (e) { this._blurEffect = null; }
        this._cubieActor.add_child(this._blurLayer);

        // The character / visualizer canvas.
        this._area = new St.DrawingArea({
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._area.connect('repaint', () => this._paint());
        this._cubieActor.add_child(this._area);

        this._cubieActor.connect('notify::hover', () => {
            if (this._cubieActor.hover) this._onEnter();
            else this._onLeave();
        });
        this._cubieActor.connect('motion-event', () => {
            if (this._needLeave && !this._open && this._blockPos &&
                GLib.get_monotonic_time() >= (this._emergeUntil || 0)) {
                try {
                    const [px, py] = global.get_pointer();
                    if (Math.hypot(px - this._blockPos[0], py - this._blockPos[1]) >= 8) {
                        this._needLeave = false;
                        this._blockPos = null;
                        this._hover = true;
                        this._onEnter();
                    }
                } catch (e) {}
            }
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(this._cubieActor, {});
    }

    // The pill's own glass recipe (see _refreshIslandStyle + _applyAppearance):
    // transparent root with the rim, tinted blur layer, RoundedBlurEffect with
    // the same blur / brightness / liquid-glass / tint settings.
    _applyCubieBlur() {
        const ext = this._ext;
        if (!this._cubieActor || !ext || !ext._settings) return;
        const st = ext._settings;
        const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
        const d = ext._defaultAppearance();
        let alpha = d.alpha, border = d.border, rimW = d.rimWidth;
        try {
            alpha = clamp(st.get_double('pill-opacity'), 0.05, 0.95);
            border = clamp(st.get_double('border-opacity'), 0, 1);
            rimW = clamp(st.get_int('rim-width'), 0, 4);
        } catch (e) {}
        const liquid = ext._liquidGlassEnabled();
        if (liquid) {
            border = Math.min(1, border + 0.14);
            rimW = Math.min(4, rimW + 1);
        }
        const R = this._radius || 17;
        try {
            const [tr, tg, tb] = ext._wallpaperTintBase();
            const [rr, rg, rb] = ext._rimRgb();
            const sq = ext._squircle();
            this._cubieActor.set_style(
                `background-color: transparent; border-radius: ${R}px; ` +
                `border-width: ${(sq || this._art) ? 0 : rimW}px; border-color: rgba(${rr}, ${rg}, ${rb}, ${border.toFixed(2)});`);
            this._blurLayer.set_style(
                `background-color: rgba(${tr}, ${tg}, ${tb}, ${(liquid ? 0 : alpha).toFixed(2)}); ` +
                `border-radius: ${R}px;`);
            if (this._blurEffect) {
                let radius = clamp(st.get_int('blur-sigma'), 0, 120);
                let bright = clamp(st.get_double('backdrop-brightness'), 0.5, 1.5);
                if (liquid) {
                    radius = Math.min(120, Math.round(radius * 1.6) + 8);
                    bright = Math.min(1.5, bright + 0.12);
                }
                this._blurEffect.radius = radius;
                this._blurEffect.brightness = bright;
                this._blurEffect.liquid = liquid;
                this._blurEffect.tint = [Number(tr) / 255, Number(tg) / 255, Number(tb) / 255, alpha];
                this._blurEffect.cornerRadius = R;
                this._blurEffect.squircle = sq;
                this._blurEffect.rim = [Number(rr) / 255, Number(rg) / 255, Number(rb) / 255, border, (sq && !this._art) ? rimW : 0];
            }
        } catch (e) {}
    }

    // Size = same height as the pill, width = 3/7 of it. Only present while the
    // island is a pill; absorbed into it when it opens, emerges when it closes.
    _side() { return this._ext._animStr('cubie-side', 'right') === 'left' ? 'left' : 'right'; }

    _sync() {
        const c = this._cubieActor;
        const ext = this._ext;
        const island = this._island();
        if (!c || !island) return;
        // Same height as the pill: follow its real height once it has settled.
        const ch = ext._collapsedHeight || 34;
        const h = (!ext._isExpanded && Math.abs(island.height - ch) <= 8) ? Math.round(island.height) : ch;
        // Sized from the IDLE pill so it stays compact while music plays.
        const w = Math.max(h, Math.round((ext._collapsedIdleWidth || 108) * CUBIE_RATIO));
        const radius = Math.round(ext._pillRadiusFor(h));   // same rule as the pill
        if (this._radius !== radius) {
            this._radius = radius;
            this._applyCubieBlur();
        }
        if (c.width !== w || c.height !== h) { c.set_size(w, h); this._placeArt(); }
        const px = this._side() === 'left'
            ? island.x - c.width - CUBIE_GAP
            : island.x + island.width + CUBIE_GAP;
        c.set_position(Math.round(px), Math.round(island.y));

        const show = island.visible && !ext._dragHidden && !ext._isExpanded;
        if (show === this._shown) return;
        this._shown = show;
        c.reactive = show;
        if (show) this._emerge();
        else this._absorb(!!ext._isExpanded && !ext._dragHidden);
    }

    // Slides into the island's edge like a droplet being taken in.
    _absorb(merge) {
        const c = this._cubieActor;
        this._stopTicker();
        this._hover = false;
        this._ptrOver = false;
        c.remove_all_transitions();
        const dirSign = this._side() === 'left' ? 1 : -1;      // toward the island
        c.set_pivot_point(dirSign > 0 ? 1 : 0, 0.5);
        if (!merge) {
            c.ease({
                opacity: 0, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { if (!this._shown && this._cubieActor) this._cubieActor.hide(); },
            });
            return;
        }
        c.ease({
            translation_x: dirSign * (c.width * 0.6 + CUBIE_GAP),
            scale_x: 0.3,
            scale_y: 0.84,
            duration: 400,
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
        });
        c.ease({
            opacity: 0,
            duration: 220,
            delay: 190,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._shown || !this._cubieActor) return;
                this._cubieActor.hide();
                this._cubieActor.translation_x = 0;
                this._cubieActor.scale_x = 1;
                this._cubieActor.scale_y = 1;
            },
        });
    }

    // Separates from the island and settles with a small spring.
    _emerge() {
        const c = this._cubieActor;
        const ext = this._ext;
        c.remove_all_transitions();
        c.show();
        const dirSign = this._side() === 'left' ? 1 : -1;
        c.set_pivot_point(dirSign > 0 ? 1 : 0, 0.5);
        c.translation_x = dirSign * (c.width * 0.6 + CUBIE_GAP);
        c.scale_x = 0.3;
        c.scale_y = 0.84;
        c.opacity = 0;
        // Let the island start shrinking first when it is closing.
        const delay = ext._islandActor && ext._islandActor.width > 300 ? 170 : 0;
        c.ease({
            translation_x: 0, scale_x: 1, scale_y: 1,
            duration: 560, delay,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
        c.ease({ opacity: 255, duration: 260, delay, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        this._forceRepaint = true;
        this._startTicker();
    }

    containsPoint(x, y) {
        const c = this._cubieActor;
        if (!c || !this._shown) return false;
        try {
            const [cx, cy] = c.get_transformed_position();
            const [cw, ch] = c.get_transformed_size();
            return x >= cx - CUBIE_GAP - 2 && x <= cx + cw + CUBIE_GAP + 2 && y >= cy - 2 && y <= cy + ch + 2;
        } catch (e) { return false; }
    }

    _pointerOverCube() {
        try {
            const [x, y] = global.get_pointer();
            return this.containsPoint(x, y);
        } catch (e) { return false; }
    }

    _pointerInside() {
        try {
            const [x, y] = global.get_pointer();
            if (this.containsPoint(x, y)) return true;
            const a = this._island();
            const [ax, ay] = a.get_transformed_position();
            const [aw, ah] = a.get_transformed_size();
            return x >= ax - 2 && x <= ax + aw + 2 && y >= ay - 2 && y <= ay + ah + 2;
        } catch (e) { return true; }
    }

    // ----------------------------------------------- face + visualizer

    _initCharacter() {
        this._F = Object.assign({}, CUBIE_BASE, { openR: 1, blink: 0 });
        this._T = Object.assign({}, this._F);
        this._Vel = {};
        this._bars = new Array(13).fill(0.1);
        this._beatEnv = 0;
        this._nextBeat = 0;
        this._modeT = 0;
        this._nextExpr = 0;
        this._blinkAt = 0;
        this._blinkOff = 0;
        this._glanceOff = 0;
        this._lastExpr = 'neutral';
        this._t0 = GLib.get_monotonic_time();
        this._lastTick = 0;
        this._timeT = 0;
        this._timeUntil = 0;
        this._nextTimeAt = 0;
        this._faceMoving = true;
        this._forceRepaint = true;
    }

    _startTicker() {
        if (this._tickId || !this._active) return;
        this._lastTick = GLib.get_monotonic_time();
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 42, () => {
            if (!this._active || !this._shown) { this._tickId = 0; return GLib.SOURCE_REMOVE; }
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTicker() {
        if (this._tickId) { try { GLib.source_remove(this._tickId); } catch (e) {} this._tickId = 0; }
    }

    // The new face / visualizer engine (cubie.js). 'classic' keeps the original one.
    _buildArt() {
        this._destroyArt();
        const ext = this._ext;
        if (ext._animStr('cubie-engine', 'scenes') !== 'scenes') return;
        try {
            const h = ext._collapsedHeight || 34;
            this._art = new ArtCubie({
                size: h,
                accent: [0.22, 0.74, 0.97],
                head: ext._animBool('anim-cubie-head', false),   // off: face drawn straight on the glass, enlarged
                zoom: 1.3,                                       // large enough to fill the cube, small enough not to clip effects
                onScene: (name) => {
                    try { if (ext._animBool('anim-pill-react', false) && ext._pillAnim) ext._pillAnim.reactTo(name); } catch (e) {}
                },
            });
            const idle = ext._animStr('anim-cubie-idle', 'rotate');
            const viz = ext._animStr('anim-cubie-viz', 'rotate');
            this._art.setPlayStyle(ext._animStr('anim-cubie-play', 'mix'));
            this._art.setVisualizer(viz === 'rotate' ? null : viz);
            this._art.setScene(idle === 'rotate' ? null : idle);
            this._art.pause(!ext._animOn('cubie'));
            // Plain container (no layout): the actor is placed explicitly, centered.
            this._artHolder = new St.Widget({ x_expand: true, y_expand: true });
            this._artHolder.add_child(this._art.actor);
            this._cubieActor.insert_child_above(this._artHolder, this._blurLayer);
            this._placeArt();
        } catch (e) {
            console.log(`[dynamic-island] cubie engine failed, using the classic face: ${e}`);
            this._destroyArt();
        }
    }

    _placeArt() {
        if (!this._art || !this._cubieActor) return;
        const c = this._cubieActor;
        const h = c.height;
        this._art.actor.set_size(h, h);
        this._art.actor.set_position(Math.round((c.width - h) / 2), 0);
    }

    _destroyArt() {
        if (this._art) { try { this._art.destroy(); } catch (e) {} this._art = null; }
        if (this._artHolder) { try { this._artHolder.destroy(); } catch (e) {} this._artHolder = null; }
    }

    refreshStyle() {
        if (!this._active || !this._cubieActor) return;
        this._buildArt();
        this._applyCubieBlur();      // scenes engine draws no rim: only the blur stays
        this._sync();
        this._forceRepaint = true;
        if (this._shown) this._startTicker();
    }

    _isPlaying() {
        const m = this._ext._mediaState;
        return !!(m && m.hasPlayer && m.status === 'Playing');
    }

    _tick() {
        // The actor's own hover flag can stay stale after the cube was hidden under
        // the pointer, so a first hover could be missed. Track the pointer directly.
        const over = this._pointerOverCube();
        if (over !== this._ptrOver) {
            this._ptrOver = over;
            if (over) { if (!this._hover) this._onEnter(); }
            else if (this._hover) this._onLeave();
        }
        const now = GLib.get_monotonic_time();
        const dt = Math.min(0.06, (now - this._lastTick) / 1e6);
        this._lastTick = now;
        const t = (now - this._t0) / 1e6;
        const playing = this._isPlaying();

        // Cross-fade between face and visualizer.
        const target = playing ? 1 : 0;
        const prevMode = this._modeT;
        this._modeT += (target - this._modeT) * Math.min(1, dt * 5);
        if (Math.abs(target - this._modeT) < 0.01) this._modeT = target;

        // While music plays, the visualizer gives way to the clock for 5 s every 5 min.
        if (playing) {
            if (!this._nextTimeAt) this._nextTimeAt = t + 300;
            if (t >= this._nextTimeAt) { this._timeUntil = t + 5; this._nextTimeAt = t + 300; }
        } else {
            this._nextTimeAt = 0;
            this._timeUntil = 0;
        }
        const wantTime = t < this._timeUntil ? 1 : 0;
        const prevTime = this._timeT;
        this._timeT += (wantTime - this._timeT) * Math.min(1, dt * 6);
        if (Math.abs(wantTime - this._timeT) < 0.01) this._timeT = wantTime;

        // New engine: it animates itself; we only tell it whether music plays and
        // fade it out under the clock flash.
        const useArt = !!this._art;
        const frozen = !this._ext._animOn('cubie');
        if (useArt) {
            try {
                this._art.setPlaying(playing);
                this._art.actor.opacity = Math.round(255 * (1 - this._timeT));
            } catch (e) {}
        }
        let dirty = this._forceRepaint || prevMode !== this._modeT || prevTime !== this._timeT;
        if (!useArt && !frozen && this._modeT < 1) {
            this._stepFace(t, dt);
            dirty = dirty || this._faceMoving;
        }
        if (!useArt && !frozen && this._modeT > 0) {
            this._stepViz(t, dt);
            if (this._timeT < 1) dirty = true;
        }
        if (this._timeT > 0.01 && Math.floor(t) !== this._lastClockSec) { this._lastClockSec = Math.floor(t); dirty = true; }
        // A resting face needs no repaints: this keeps the blurred pill from redrawing 30x/s.
        if (dirty && this._area) {
            this._forceRepaint = false;
            this._area.queue_repaint();
        }
    }

    _setExpr(name, holdSec) {
        const e = CUBIE_EXPR[name] || {};
        const T = Object.assign(this._T, CUBIE_BASE, e);
        T.openR = e.openR !== undefined ? e.openR : T.open;
        delete T.weight;
        this._lastExpr = name;
        this._nextExpr = (GLib.get_monotonic_time() / 1e6) + holdSec;
    }

    _pickExpr() {
        const names = Object.keys(CUBIE_EXPR).filter(n => n !== this._lastExpr);
        let total = 0;
        for (const n of names) total += CUBIE_EXPR[n].weight;
        let r = Math.random() * total;
        for (const n of names) {
            r -= CUBIE_EXPR[n].weight;
            if (r <= 0) return n;
        }
        return 'neutral';
    }

    _stepFace(tSec, dt) {
        const now = GLib.get_monotonic_time() / 1e6;
        const T = this._T, F = this._F, V = this._Vel;
        if (now >= this._nextExpr) {
            this._setExpr(this._pickExpr(), 2.4 + Math.random() * 2.4);
            // Sometimes glance sideways for a moment.
            if (Math.random() < 0.4) {
                T.eyeX = (Math.random() < 0.5 ? -1 : 1) * (0.7 + Math.random() * 0.3);
                this._glanceOff = now + 0.7 + Math.random() * 0.5;
            }
        }
        if (this._glanceOff && now >= this._glanceOff) {
            T.eyeX = CUBIE_EXPR[this._lastExpr].eyeX || 0;
            this._glanceOff = 0;
        }
        if (now >= this._blinkAt) {
            T.blink = 1;
            this._blinkOff = now + 0.11;
            this._blinkAt = now + 2 + Math.random() * 3;
        }
        if (this._blinkOff && now >= this._blinkOff) { T.blink = 0; this._blinkOff = 0; }
        // Springs: slightly under-damped so changes feel alive, not mechanical.
        let moving = false;
        for (const k of Object.keys(T)) {
            const x = F[k] === undefined ? T[k] : F[k];
            const v = V[k] || 0;
            const acc = (T[k] - x) * 260 - v * 22;
            V[k] = v + acc * dt;
            F[k] = x + V[k] * dt;
            if (Math.abs(T[k] - F[k]) > 0.004 || Math.abs(V[k]) > 0.03) moving = true;
        }
        this._faceMoving = moving || F.zzz > 0.05;
    }

    _stepViz(tSec, dt) {
        const N = this._bars.length;
        if (tSec > this._nextBeat) {
            this._beatEnv = 1;
            this._nextBeat = tSec + 0.36 + Math.random() * 0.2;
        }
        this._beatEnv *= Math.exp(-dt * 5.5);
        for (let i = 0; i < N; i++) {
            const ph = i * 0.9;
            const base = 0.35 + 0.25 * Math.sin(tSec * 3.1 + ph) + 0.18 * Math.sin(tSec * 6.7 + ph * 1.7)
                + 0.12 * Math.sin(tSec * 11.3 + ph * 2.3);
            const prof = 0.55 + 0.45 * Math.cos(((i - (N - 1) / 2) / ((N - 1) / 2)) * Math.PI / 2);
            const target = Math.max(0.08, Math.min(1,
                (base * 0.6 + this._beatEnv * 0.55 * prof + Math.random() * 0.08) * prof + 0.1));
            const cur = this._bars[i];
            this._bars[i] = cur + (target - cur) * Math.min(1, dt * (target > cur ? 22 : 9));
        }
    }

    _paint() {
        const area = this._area;
        if (!area) return;
        const cr = area.get_context();
        try {
            const [W, H] = area.get_surface_size();
            if (!W || !H) return;
            const tSec = (GLib.get_monotonic_time() - this._t0) / 1e6;
            if (this._art) {                      // the engine draws itself; this layer only shows the clock
                if (this._timeT > 0.01) this._drawTime(cr, W, H, this._timeT);
                return;
            }
            if (this._modeT < 0.99) this._drawFace(cr, W, H, 1 - this._modeT);
            if (this._modeT > 0.01) {
                this._drawViz(cr, W, H, this._modeT * (1 - this._timeT), tSec);
                if (this._timeT > 0.01) this._drawTime(cr, W, H, this._modeT * this._timeT);
            }
        } catch (e) {
        } finally {
            try { cr.$dispose(); } catch (e) {}
        }
    }

    _drawFace(cr, W, H, a) {
        const F = this._F;
        const u = H / 34;
        const cx = W / 2, cy = H / 2 + 0.5 * u;
        const blink = Math.max(0, Math.min(1, F.blink || 0));
        const eyeGap = Math.min(W * 0.2, 7 * u);
        const rw = 2.5 * u, rh = 4.2 * u;
        const drawEye = (side, open) => {
            const ex = cx + side * eyeGap + F.eyeX * 1.8 * u;
            const ey = cy - 3.6 * u + F.eyeY * 1.6 * u;
            const o = Math.max(0.04, open * (1 - blink * 0.96));
            const happy = Math.max(0, Math.min(1, F.happy));
            const heart = Math.max(0, Math.min(1, F.heart));
            const plain = Math.max(0, 1 - happy - heart);
            if (plain > 0.02) {
                cr.save();
                cr.translate(ex, ey);
                cr.scale(rw, rh * o);
                cr.arc(0, 0, 1, 0, 2 * Math.PI);
                cr.restore();
                cr.setSourceRGBA(0.96, 0.99, 1, 0.95 * a * plain);
                cr.fill();
            }
            if (happy > 0.02) {                        //  ^  arc eye
                cr.setLineWidth(1.7 * u);
                cr.setLineCap(1);
                cr.setSourceRGBA(0.96, 0.99, 1, 0.95 * a * happy);
                cr.newPath();
                cr.arc(ex, ey + 1.6 * u, 2.9 * u, Math.PI * 1.12, Math.PI * 1.88);
                cr.stroke();
            }
            if (heart > 0.02) {
                cr.save();
                cr.translate(ex, ey);
                cr.scale(u * 0.62, u * 0.62);
                cr.newPath();
                cr.moveTo(0, 3.2);
                cr.curveTo(-6, -1, -2.8, -5.4, 0, -2.4);
                cr.curveTo(2.8, -5.4, 6, -1, 0, 3.2);
                cr.closePath();
                cr.restore();
                cr.setSourceRGBA(1, 0.45, 0.6, 0.95 * a * heart);
                cr.fill();
            }
        };
        drawEye(-1, F.open);
        drawEye(1, F.openR === null || F.openR === undefined ? F.open : F.openR);

        // Cheeks.
        const blush = Math.max(0, Math.min(1, F.blush));
        if (blush > 0.02) {
            for (const side of [-1, 1]) {
                cr.save();
                cr.translate(cx + side * (eyeGap + 3.2 * u), cy + 1.6 * u);
                cr.scale(2.4 * u, 1.4 * u);
                cr.arc(0, 0, 1, 0, 2 * Math.PI);
                cr.restore();
                cr.setSourceRGBA(1, 0.45, 0.55, 0.38 * blush * a);
                cr.fill();
            }
        }

        // Mouth: a curve from a frown to a smile, optionally opened.
        const mw = Math.max(0.15, F.mouthW) * 14 * u;
        const my = cy + 5.4 * u;
        const curve = Math.max(-1, Math.min(1.2, F.mouthC)) * 4.2 * u;
        const tilt = F.mouthT * 1.6 * u;
        const open = Math.max(0, Math.min(1.1, F.mouthO)) * 5 * u;
        cr.newPath();
        cr.moveTo(cx - mw / 2, my - tilt);
        cr.curveTo(cx - mw / 4, my + curve - tilt * 0.5, cx + mw / 4, my + curve + tilt * 0.5, cx + mw / 2, my + tilt);
        if (open > 0.4 * u) {
            cr.curveTo(cx + mw / 4, my + curve + open + tilt * 0.5, cx - mw / 4, my + curve + open - tilt * 0.5, cx - mw / 2, my - tilt);
            cr.closePath();
            cr.setSourceRGBA(1, 0.5, 0.58, 0.92 * a);
            cr.fill();
        } else {
            cr.setLineWidth(1.6 * u);
            cr.setLineCap(1);
            cr.setSourceRGBA(0.96, 0.99, 1, 0.92 * a);
            cr.stroke();
        }

        // Sleepy "z"s drifting up.
        const z = Math.max(0, Math.min(1, F.zzz));
        if (z > 0.05) {
            const ph = (GLib.get_monotonic_time() / 1e6) % 2.4 / 2.4;
            cr.selectFontFace('Sans', 0, 1);
            for (let i = 0; i < 2; i++) {
                const p = (ph + i * 0.5) % 1;
                cr.setFontSize((3.6 + p * 3) * u);
                cr.setSourceRGBA(0.85, 0.93, 1, (1 - p) * 0.9 * z * a);
                cr.moveTo(cx + 6 * u + p * 4 * u, cy - 7 * u - p * 7 * u);
                cr.showText('z');
            }
        }
    }

    _drawTime(cr, W, H, a) {
        const txt = GLib.DateTime.new_now_local().format('%H:%M');
        cr.selectFontFace('Cantarell', 0, 1);
        cr.setFontSize(Math.round(H * 0.38));
        const e = cr.textExtents(txt);
        cr.moveTo(W / 2 - ((e.xBearing || 0) + (e.width || 0) / 2), H / 2 - ((e.yBearing || 0) + (e.height || 0) / 2));
        cr.setSourceRGBA(1, 1, 1, 0.95 * a);
        cr.showText(txt);
    }

    _drawViz(cr, W, H, a, tSec) {
        const N = Math.max(7, Math.min(this._bars.length, Math.floor(W / 5.2)));
        const cx = W / 2, cy = H / 2;
        const bw = Math.max(1.8, Math.min(3.4, W / (N * 1.9)));
        const gap = bw * 0.95;
        const total = N * bw + (N - 1) * gap;
        const x0 = cx - total / 2;
        const maxH = H * 0.64;
        const hue = (tSec * 26) % 360;

        // Soft pulse ring on the beat.
        const pulse = this._beatEnv;
        if (pulse > 0.04) {
            cr.newPath();
            cr.arc(cx, cy, Math.min(W, H) * (0.2 + 0.2 * (1 - pulse)), 0, 2 * Math.PI);
            const [r, g, b] = _hslToRgb(hue + 40, 0.8, 0.65);
            cr.setSourceRGBA(r, g, b, pulse * 0.22 * a);
            cr.setLineWidth(1.2);
            cr.stroke();
        }
        for (let i = 0; i < N; i++) {
            const v = this._bars[Math.round(i * (this._bars.length - 1) / Math.max(1, N - 1))];
            const h = Math.max(bw, v * maxH);
            const x = x0 + i * (bw + gap);
            const y = cy - h / 2;
            const [r1, g1, b1] = _hslToRgb(hue + i * 14, 0.85, 0.66);
            const [r2, g2, b2] = _hslToRgb(hue + i * 14 + 70, 0.9, 0.62);
            // Glow pass, then the bar itself with a vertical gradient.
            _roundRect(cr, x - 1, y - 1.5, bw + 2, h + 3, (bw + 2) / 2);
            cr.setSourceRGBA(r1, g1, b1, 0.16 * a);
            cr.fill();
            _roundRect(cr, x, y, bw, h, bw / 2);
            cr.setSourceRGBA((r1 + r2) / 2, (g1 + g2) / 2, (b1 + b2) / 2, 0.96 * a);
            cr.fill();
        }
    }

    // ------------------------------------------------------- hover / open

    _onEnter() {
        this._hover = true;
        if (this._closeTimer) { GLib.source_remove(this._closeTimer); this._closeTimer = 0; }
        // Only a close you caused by clicking (pointer left resting on the cube) blocks
        // a re-open until the pointer leaves once; a normal hover opens at once.
        if (this._needLeave) return;
        // She notices you.
        if (!this._isPlaying()) this._setExpr('happy', 1.8);
        if (this._open || this._openTimer) return;
        this._openTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._openTimer = 0;
            if (this._hover && this._pointerOverCube()) this.open();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onLeave() {
        this._hover = false;
        this._needLeave = false;
        this._blockPos = null;
        if (this._openTimer) { GLib.source_remove(this._openTimer); this._openTimer = 0; }
        if (!this._open) return;
        const check = () => {
            this._closeTimer = 0;
            if (!this._open) return GLib.SOURCE_REMOVE;
            // Don't judge the pointer while the island is still unfolding.
            if (GLib.get_monotonic_time() < this._holdUntil) {
                this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, check);
                return GLib.SOURCE_REMOVE;
            }
            if (!this._pointerInside()) this._collapseNow(true);
            return GLib.SOURCE_REMOVE;
        };
        if (this._closeTimer) GLib.source_remove(this._closeTimer);
        this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 320, check);
    }

    open() {
        const ext = this._ext;
        if (this._open || ext._dragHidden || !ext._islandActor || ext._isExpanded) return;
        this._open = true;
        this._needLeave = false;
        this._holdUntil = GLib.get_monotonic_time() + 900000;
        this._startWatch();
        if (ext._activeTab !== 'cubie') this._prevTab = ext._activeTab;
        this._showGrid();
        this._opening = true;
        try { ext.expand(); } catch (e) {}
        this._opening = false;
        if (!ext._isExpanded) {            // expand was refused: don't stay "open"
            this._open = false;
            this._stopWatch();
            return;
        }
        try { ext._switchTab('cubie', 0, true); } catch (e) {}
        try { ext._startHoverWatch(); } catch (e) {}
        this._sync();
    }

    _stopWatch() {
        if (this._watchId) { try { GLib.source_remove(this._watchId); } catch (e) {} this._watchId = 0; }
    }

    _inPillFootprint(x, y) {
        const ext = this._ext;
        const a = this._island();
        const [ax, ay] = a.get_transformed_position();
        const [aw] = a.get_transformed_size();
        let pw = 108;
        try { pw = ext._getCollapsedTargetWidth(); } catch (e) {}
        const ph = ext._collapsedHeight || 34;
        const left = ax + aw / 2 - pw / 2;
        return x >= left && x <= left + pw && y >= ay && y <= ay + ph;
    }

    _overTile(x, y) {
        try {
            let a = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            while (a) {
                if (a instanceof St.Button) return true;
                a = a.get_parent();
            }
        } catch (e) {}
        return false;
    }

    // Polls the pointer while a Cubie session is open, so closing never
    // depends on enter/leave events (an island that opens under a resting
    // pointer never gets a "leave"). Outside the island: close. Resting on
    // the main pill's own footprint (not on an app): hand over to the main
    // island, which then shows its normal tabs.
    _startWatch() {
        this._stopWatch();
        this._outTicks = 0;
        this._mainTicks = 0;
        this._watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            if (!this._active || !this._open) { this._watchId = 0; return GLib.SOURCE_REMOVE; }
            if (!this._ext._isExpanded && GLib.get_monotonic_time() > this._holdUntil) {
                this._open = false;
                this._watchId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (GLib.get_monotonic_time() < this._holdUntil) return GLib.SOURCE_CONTINUE;
            try {
                const [x, y] = global.get_pointer();
                if (!this._pointerInside()) {
                    this._mainTicks = 0;
                    if (++this._outTicks >= 2) { this._watchId = 0; this._collapseNow(true); return GLib.SOURCE_REMOVE; }
                } else {
                    this._outTicks = 0;
                    if (this._inPillFootprint(x, y) && !this._overTile(x, y)) {
                        if (++this._mainTicks >= 2) { this._watchId = 0; this._handOverToMain(); return GLib.SOURCE_REMOVE; }
                    } else {
                        this._mainTicks = 0;
                    }
                }
            } catch (e) {}
            return GLib.SOURCE_CONTINUE;
        });
    }

    _handOverToMain() {
        this._open = false;
        this._hideTip();
        this._setIslandHeight(0);
        const prev = (this._prevTab && this._prevTab !== 'cubie') ? this._prevTab : 'media';
        try { this._ext._switchTab(prev, -1); } catch (e) {}
        try { this._ext._startHoverWatch(); } catch (e) {}
        this._sync();
    }

    _collapseNow(fromPointerLeave = false) {
        // A close caused by a click leaves the pointer resting on the cube's spot:
        // that must not count as a new hover.
        if (!fromPointerLeave) this._needLeave = true;
        this._endSearchFocus();
        this._open = false;
        this._hideTip();
        try { this._ext.collapse(); } catch (e) {}
    }

    onIslandExpand() {
        if (this._opening) return;
        this._open = false;
        const ext = this._ext;
        if (ext._activeTab === 'cubie') {
            try { ext._switchTab(this._prevTab || 'media', 0, true); } catch (e) {}
        }
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => { this._sync(); return GLib.SOURCE_REMOVE; });
    }

    onIslandCollapse() {
        this._endSearchFocus();
        this._open = false;
        this._hideTip();
        // If the pointer is not on the cube once it has slid out, nothing may block it.
        if (this._settleHover) { try { GLib.source_remove(this._settleHover); } catch (e) {} }
        this._settleHover = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 900, () => {
            this._settleHover = 0;
            if (this._active && !this._pointerOverCube()) this._needLeave = false;
            return GLib.SOURCE_REMOVE;
        });
        // Safety: if the collapse animation was interrupted (e.g. by the
        // overview), snap the island back to its pill.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            try {
                const ext = this._ext, a = ext._islandActor;
                if (this._active && a && !ext._isExpanded) {
                    const tw = ext._getCollapsedTargetWidth();
                    if (Math.abs(a.width - tw) > 4 || a.height > (ext._collapsedHeight || 34) + 4) ext._settleIsland();
                }
            } catch (e) {}
            return GLib.SOURCE_REMOVE;
        });
        if (this._restoreTimer) GLib.source_remove(this._restoreTimer);
        this._restoreTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 650, () => {
            this._restoreTimer = 0;
            const ext = this._ext;
            if (!ext._isExpanded && ext._activeTab === 'cubie') {
                try { ext._switchTab(this._prevTab || 'media', 0, true); } catch (e) {}
            }
            return GLib.SOURCE_REMOVE;
        });
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => { this._sync(); return GLib.SOURCE_REMOVE; });
    }

    // The island's height follows the content. 0 = its normal height.
    _setIslandHeight(target) {
        const ext = this._ext;
        const base = ext._baseHeight || ext._expandedHeight;
        const want = Math.max(0, Math.round(target - base));
        if ((ext._heightBoost || 0) !== want) {
            ext._heightBoost = want;
            try { ext._applyIslandSize(); } catch (e) {}
        }
        // Safety net: whatever happened to the animation, end at the right height.
        if (this._heightCheck) { try { GLib.source_remove(this._heightCheck); } catch (e) {} }
        this._heightCheck = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 560, () => {
            this._heightCheck = 0;
            try {
                const a = ext._islandActor;
                if (this._active && a && ext._isExpanded && Math.abs(a.height - ext._expandedHeight) > 2) {
                    a.ease({ height: ext._expandedHeight, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
                }
            } catch (e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    _setBoost(on) { this._setIslandHeight(on ? CUBIE_DETAIL_H : 0); }

    // ----------------------------------------------------------------- page

    _buildPage() {
        this._page = makeBox({
            style_class: 'cubie-page',
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
            visible: false,
        });
        this._page._noDragHide = true;
        this._ext._pagesContainer.add_child(this._page);
    }

    _clearPage() {
        this._endSearchFocus();
        if (!this._page) return;
        this._hideTip();
        for (const c of this._page.get_children()) c.destroy();
        this._scrollTarget = null;
        this._scrollContent = null;
    }

    _pageSize() {
        const ext = this._ext;
        const s = ext._contentScale();
        return [Math.floor((ext._expandedWidth - 20) / s), Math.floor((ext._expandedHeight - 16) / s)];
    }

    // The dash's apps. With the dash replacement on, running apps join the
    // favourites (like the real dash) and a "show all apps" tile ends the row.
    _quickApps() {
        let apps = [];
        try { apps = AppFavorites.getAppFavorites().getFavorites().slice(); } catch (e) {}
        let replace = false;
        try { replace = !!(this._ext._dashState); } catch (e) {}
        if (replace || !apps.length) {
            try {
                for (const a of this._appSys.get_running()) if (!apps.includes(a)) apps.push(a);
            } catch (e) {}
        }
        apps = apps.slice(0, 60);
        apps.unshift({ showApps: true });   // always first: reachable without scrolling
        return apps;
    }

    scroll(delta) {
        if (this._view === 'detail' && this._previewBox && this._pointerOverPreview()) {
            const now = GLib.get_monotonic_time();
            if (now - (this._lastSwitch || 0) > 420000) {
                this._lastSwitch = now;
                this._switchPreview(delta > 0 ? 1 : -1);
            }
            return;
        }
        const sv = this._scrollTarget;
        if (!sv) return;
        try {
            const adj = sv.get_vadjustment();
            const max = Math.max(0, adj.upper - adj.page_size);
            // Nothing further in that direction: spring instead of doing nothing.
            if ((delta > 0 && adj.value >= max - 0.5) || (delta < 0 && adj.value <= 0.5)) {
                this._springEdge(delta);
                return;
            }
            const step = this._view === 'grid' ? 54 : (this._view === 'clip' ? 40 : 30);
            const target = Math.min(max, Math.max(0, adj.value + delta * step));
            try { adj.ease(target, { duration: 170, mode: Clutter.AnimationMode.EASE_OUT_QUAD }); }
            catch (e) { adj.value = target; }
        } catch (e) {}
        this._hideTip();
    }

    _springEdge(delta) {
        const content = this._scrollContent;
        if (!content) return;
        const now = GLib.get_monotonic_time();
        if (now - (this._springAt || 0) < 700000) return;
        this._springAt = now;
        try {
            content.remove_all_transitions();
            content.ease({
                translation_y: delta > 0 ? -22 : 22,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => content.ease({
                    translation_y: 0,
                    duration: 560,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                }),
            });
        } catch (e) {}
    }

    _pointerOverPreview() {
        try {
            const [x, y] = global.get_pointer();
            const [bx, by] = this._previewBox.get_transformed_position();
            const [bw, bh] = this._previewBox.get_transformed_size();
            return x >= bx && x <= bx + bw && y >= by && y <= by + bh;
        } catch (e) { return false; }
    }

    // Small floating name label (replaces the reserved caption row).
    _showTip(actor, text) {
        const tip = this._tip;
        if (!tip || !actor) return;
        try {
            tip.text = text;
            tip.show();
            Main.layoutManager.uiGroup.set_child_above_sibling(tip, null);
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            const [tw] = tip.get_preferred_width(-1);
            const mon = Main.layoutManager.primaryMonitor;
            let x = Math.round(ax + aw / 2 - tw / 2);
            if (mon) x = Math.max(mon.x + 4, Math.min(mon.x + mon.width - tw - 4, x));
            tip.set_position(x, Math.round(ay + ah + 2));
            tip.remove_all_transitions();
            tip.ease({ opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
        } catch (e) {}
    }

    _hideTip() {
        const tip = this._tip;
        if (!tip) return;
        try {
            tip.remove_all_transitions();
            tip.ease({
                opacity: 0, duration: 90,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => { try { tip.hide(); } catch (e) {} },
            });
        } catch (e) {}
    }

    // ----------------------------------------------------------- grid view

    _mode() {
        try {
            const st = this._ext._settings;
            if (st && st.settings_schema.has_key('cubie-mode')) return st.get_string('cubie-mode');
        } catch (e) {}
        return 'apps';
    }

    refreshMode() {
        if (this._mode() === 'clipboard') this._startClipboard();
        else this._stopClipboard();
        if (this._open) this._showGrid();
    }

    // ---------------- Clipboard history: text + images, memory only ----------------
    _startClipboard() {
        if (this._selId) return;
        this._history = this._history || [];
        try {
            this._clip = St.Clipboard.get_default();
            this._selObj = global.display.get_selection();
            this._selId = this._selObj.connect('owner-changed', (_s, type) => {
                if (type === Meta.SelectionType.SELECTION_CLIPBOARD) this._grabClipboard();
            });
        } catch (e) { console.log(`[dynamic-island] clipboard monitor failed: ${e}`); }
        this._grabClipboard();
    }

    _stopClipboard() {
        if (this._selId && this._selObj) { try { this._selObj.disconnect(this._selId); } catch (e) {} }
        this._selId = 0;
        this._selObj = null;
    }

    // Text wins when both exist (e.g. spreadsheet cells); a bare image is stored as an image.
    _grabClipboard() {
        if (this._clipPrivate || !this._clip) return;
        const C = St.ClipboardType.CLIPBOARD;
        let mimes = [];
        try { mimes = this._clip.get_mimetypes(C) || []; } catch (e) {}
        const hasText = mimes.some(m => m.startsWith('text/plain') || m === 'UTF8_STRING' || m === 'STRING');
        const img = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp'].find(m => mimes.includes(m));
        if (!hasText && img) {
            try { this._clip.get_content(C, img, (_c, bytes) => this._pushImage(bytes, img)); } catch (e) {}
            return;
        }
        try { this._clip.get_text(C, (_c, text) => this._pushClip(text)); } catch (e) {}
    }

    _addHistory(entry) {
        const h = (this._history = this._history || []);
        const i = h.findIndex(e => e.key === entry.key);
        if (i >= 0) {
            const old = h.splice(i, 1)[0];
            entry.pinned = old.pinned;
            entry.fav = old.fav;
        }
        h.unshift(entry);
        this._currentKey = entry.key;
        // Keep the newest 30 ordinary items; pinned / starred ones are never evicted.
        let n = 0;
        this._history = h.filter(e => e.pinned || e.fav || ++n <= 30);
        if (this._open && this._view === 'clip') this._renderClipList();
    }

    _pushClip(text) {
        if (this._clipPrivate || !text || !String(text).trim()) return;
        text = String(text).slice(0, 10000);
        this._addHistory({ type: 'text', text, key: `t:${text}`, pinned: false, fav: false });
    }

    _pushImage(bytes, mime) {
        if (this._clipPrivate || !bytes) return;
        const size = bytes.get_size();
        if (!size || size > 8 * 1024 * 1024) return;
        let thumb = null;
        try {
            const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
            thumb = GdkPixbuf.Pixbuf.new_from_stream_at_scale(stream, 96, 96, true, null);
            try { stream.close(null); } catch (e) {}
        } catch (e) { return; }
        const key = `i:${GLib.compute_checksum_for_bytes(GLib.ChecksumType.MD5, bytes)}`;
        this._addHistory({ type: 'image', bytes, mime, thumb, key, pinned: false, fav: false });
    }

    _copyEntry(e) {
        const C = St.ClipboardType.CLIPBOARD;
        try {
            if (e.type === 'image') this._clip.set_content(C, e.mime, e.bytes);
            else this._clip.set_text(C, e.text);
        } catch (err) {}
        this._currentKey = e.key;
    }

    // The search box needs keyboard focus, which a plain chrome actor does not get:
    // take a modal grab on the island only while typing, and always give it back.
    _beginSearchFocus(entry) {
        if (!this._grab) {
            try { this._grab = Main.pushModal(this._ext._islandActor, { actionMode: Shell.ActionMode.POPUP }) || null; }
            catch (e) { this._grab = null; }
        }
        try { entry.grab_key_focus(); } catch (e) {}
    }

    _endSearchFocus() {
        if (this._grab) { try { Main.popModal(this._grab); } catch (e) {} this._grab = null; }
        try { global.stage.set_key_focus(null); } catch (e) {}
    }

    _showClipboard() {
        this._view = 'clip';
        this._clearPage();
        this._clipQuery = '';
        const root = makeBox({ vertical: true, x_expand: true, y_expand: true, style: 'spacing: 6px; padding: 6px 8px 4px 8px;' });

        const entry = new St.Entry({ style_class: 'cubie-search', hint_text: 'Type here to search…', can_focus: true, x_expand: true });
        entry.set_primary_icon(new St.Icon({ icon_name: 'edit-find-symbolic', icon_size: 14, style_class: 'cubie-icon-white' }));
        entry.clutter_text.connect('text-changed', () => {
            this._clipQuery = entry.get_text().toLowerCase();
            this._renderClipList();
        });
        entry.clutter_text.connect('key-press-event', (_a, ev) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                entry.set_text('');
                this._endSearchFocus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        entry.connect('button-press-event', () => { this._beginSearchFocus(entry); return Clutter.EVENT_PROPAGATE; });
        root.add_child(entry);

        this._clipScroll = new St.ScrollView({
            x_expand: true, y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.NEVER,
            reactive: false,
        });
        this._clipList = makeBox({ vertical: true, x_expand: true, style: 'spacing: 4px;' });
        this._clipScroll.add_child(this._clipList);
        root.add_child(this._clipScroll);
        root.add_child(this._buildClipFooter());

        this._scrollTarget = this._clipScroll;
        this._scrollContent = this._clipList;
        this._page.add_child(root);
        this._renderClipList();
    }

    _buildClipFooter() {
        const bar = makeBox({ vertical: false, x_expand: true, style: 'spacing: 6px;' });
        const btn = (icon, label, onClick) => {
            const b = new St.Button({ style_class: 'cubie-clip-foot', reactive: true, x_expand: true });
            const inner = makeBox({ vertical: false, x_align: Clutter.ActorAlign.CENTER, style: 'spacing: 6px;' });
            inner.add_child(new St.Icon({ icon_name: icon, icon_size: 13, style_class: 'cubie-icon-white', y_align: Clutter.ActorAlign.CENTER }));
            inner.add_child(new St.Label({ text: label, y_align: Clutter.ActorAlign.CENTER }));
            b.set_child(inner);
            b.connect('clicked', () => onClick(b));
            return b;
        };
        const priv = btn('channel-secure-symbolic', 'Private', (b) => {
            this._clipPrivate = !this._clipPrivate;
            if (this._clipPrivate) b.add_style_class_name('on'); else b.remove_style_class_name('on');
        });
        if (this._clipPrivate) priv.add_style_class_name('on');
        bar.add_child(priv);
        bar.add_child(btn('emblem-system-symbolic', 'Settings', () => {
            try { this._ext.openPreferences(); } catch (e) {}
            this._collapseNow();
        }));
        bar.add_child(btn('user-trash-symbolic', 'Clear history', () => {
            this._history = (this._history || []).filter(e => e.pinned || e.fav);   // pinned / starred stay
            this._renderClipList();
        }));
        bar.set_height(28);
        return bar;
    }

    // Rebuilds only the rows (keeps the search box and its focus), resizes the island.
    _renderClipList() {
        const list = this._clipList;
        if (!list || !this._clipScroll) return;
        list.destroy_all_children();
        const q = this._clipQuery || '';
        let items = (this._history || []).filter(e =>
            !q || (e.type === 'text' ? e.text.toLowerCase().includes(q) : 'image'.includes(q)));
        items = [...items.filter(e => e.pinned), ...items.filter(e => !e.pinned)];   // pinned on top
        const ROW = 40;
        const vis = Math.max(1, Math.min(items.length, 4));
        this._setIslandHeight(34 + 6 + vis * ROW + 6 + 28 + 14 + 16);
        const [pageW] = this._pageSize();
        this._clipScroll.set_size(pageW - 16, vis * ROW - 4);
        if (!items.length) {
            list.add_child(new St.Label({
                style_class: 'cubie-caption',
                text: (this._history || []).length ? 'No matches' : (this._clipPrivate ? 'Private mode: nothing is recorded' : 'Copied text and images show up here'),
                x_expand: true, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            }));
            return;
        }
        for (const e of items) list.add_child(this._buildClipRow(e));
    }

    _buildClipRow(e) {
        const row = makeBox({ style_class: 'cubie-clip-row', vertical: false, x_expand: true, reactive: true, track_hover: true });
        row.set_height(36);

        // Radio (is this the current clipboard?) + content; clicking copies it.
        const main = new St.Button({ style_class: 'cubie-clip-main', reactive: true, x_expand: true });
        const mi = makeBox({ vertical: false, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style: 'spacing: 10px;' });
        mi.add_child(new St.Widget({
            style_class: 'cubie-clip-radio' + (e.key === this._currentKey ? ' on' : ''),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (e.type === 'image') {
            const area = new St.DrawingArea({});
            area.set_size(40, 28);
            area._coverFill = true;
            area._radiusFn = () => 6;
            area.y_align = Clutter.ActorAlign.CENTER;
            area.connect('repaint', () => this._ext._paintFreeArea(area, e.thumb));
            mi.add_child(area);
            mi.add_child(new St.Label({ style_class: 'cubie-clip-text', text: 'Image', y_align: Clutter.ActorAlign.CENTER, x_expand: true }));
        } else {
            const lbl = new St.Label({
                style_class: 'cubie-clip-text',
                text: e.text.replace(/\s+/g, ' ').trim().slice(0, 160),
                x_expand: true, y_align: Clutter.ActorAlign.CENTER,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            mi.add_child(lbl);
        }
        main.set_child(mi);
        main.connect('clicked', () => { this._copyEntry(e); this._collapseNow(); });
        row.add_child(main);

        const iconBtn = (name, onClick, on) => {
            const b = new St.Button({ style_class: 'cubie-clip-btn' + (on ? ' on' : ''), reactive: true, y_align: Clutter.ActorAlign.CENTER });
            b.set_child(new St.Icon({ icon_name: name, icon_size: 14, style_class: 'cubie-icon-white' }));
            b.connect('clicked', onClick);
            return b;
        };
        row.add_child(new St.Icon({
            icon_name: e.type === 'image' ? 'image-x-generic-symbolic' : 'document-edit-symbolic',
            icon_size: 14, style_class: 'cubie-clip-type', y_align: Clutter.ActorAlign.CENTER,
        }));
        row.add_child(iconBtn('view-pin-symbolic', () => { e.pinned = !e.pinned; this._renderClipList(); }, e.pinned));
        row.add_child(iconBtn('edit-paste-symbolic', () => { this._copyEntry(e); this._collapseNow(); }, false));
        row.add_child(iconBtn(e.fav ? 'starred-symbolic' : 'non-starred-symbolic', () => { e.fav = !e.fav; this._renderClipList(); }, e.fav));
        row.add_child(iconBtn('user-trash-symbolic', () => {
            this._history = (this._history || []).filter(x => x !== e);
            this._renderClipList();
        }, false));
        return row;
    }

    _showGrid() {
        if (this._mode() === 'clipboard') { this._showClipboard(); return; }
        this._view = 'grid';
        this._clearPage();
        const [pageW0] = this._pageSize();
        const apps = this._quickApps();
        const cols = Math.max(4, Math.min(10, Math.floor((pageW0 - 12) / 50)));
        const rows = Math.max(1, Math.ceil(apps.length / cols));
        const vis = Math.min(rows, 4);
        // One row is 54px. The island grows with the number of rows (up to 4,
        // then it scrolls) so no row is ever cut off; never below its normal height.
        this._setIslandHeight(vis * 54 + 8 + 16);
        const [pageW, pageH] = this._pageSize();

        const scroll = new St.ScrollView({
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.NEVER,
            reactive: false,
        });
        scroll.set_size(pageW, pageH);
        const padTop = Math.max(4, Math.floor((pageH - vis * 54) / 2));
        const grid = makeBox({ vertical: true, x_expand: true, style: `spacing: 4px; padding: ${padTop}px 0 4px 0;` });
        for (let i = 0; i < apps.length; i += cols) {
            const row = makeBox({
                vertical: false,
                x_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 6px;',
            });
            for (const app of apps.slice(i, i + cols)) row.add_child(this._buildTile(app));
            grid.add_child(row);
        }
        scroll.add_child(grid);
        this._scrollTarget = scroll;
        this._scrollContent = grid;
        this._page.add_child(scroll);
    }

    _windowCount(app) {
        let n = 0;
        try { n = app.get_windows().length; } catch (e) {}
        if (!n && app.state === Shell.AppState.RUNNING) n = 1;
        return n;
    }

    // Icon only: no tile background. Hover lifts the icon and shows its name.
    _buildTile(app) {
        const tile = new St.Button({
            style_class: 'cubie-tile',
            reactive: true,
            can_focus: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        const inner = makeBox({
            vertical: true,
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 3px;',
        });
        inner.set_pivot_point(0.5, 0.5);
        let label;
        if (app.showApps) {
            label = 'All apps';
            inner.add_child(new St.Icon({
                icon_name: 'view-app-grid-symbolic', icon_size: 28,
                style_class: 'cubie-icon-white', x_align: Clutter.ActorAlign.CENTER,
            }));
            inner.add_child(new St.Widget({ style_class: 'cubie-run-dot', opacity: 0, x_align: Clutter.ActorAlign.CENTER }));
        } else {
            label = app.get_name();
            // One dot per open window: up to 5 under the icon, then up to 5 more
            // in the space above it. (Rows are always reserved so icons line up.)
            const nWin = Math.min(10, this._windowCount(app));
            const dots = (count) => {
                const r = makeBox({ vertical: false, x_align: Clutter.ActorAlign.CENTER, style: 'spacing: 3px;' });
                r.set_height(4);
                for (let i = 0; i < count; i++) r.add_child(new St.Widget({ style_class: 'cubie-run-dot' }));
                return r;
            };
            inner.add_child(dots(Math.max(0, nWin - 5)));
            inner.add_child(new St.Icon({ gicon: app.get_icon(), icon_size: 36, x_align: Clutter.ActorAlign.CENTER }));
            inner.add_child(dots(Math.min(nWin, 5)));
        }
        tile.set_child(inner);
        tile.connect('clicked', (_b, button) => {
            if (app.showApps) {
                this._collapseNow();
                // Opening the overview mid-collapse used to freeze the island half open.
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 460, () => {
                    try { Main.overview.showApps(); } catch (e) {}
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            if (button === 3) this._showDetail(app);
            else this._launch(app);
        });
        tile.connect('notify::hover', () => {
            inner.ease({
                scale_x: tile.hover ? 1.16 : 1, scale_y: tile.hover ? 1.16 : 1,
                duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            if (tile.hover) this._showTip(tile, label);
            else this._hideTip();
        });
        return tile;
    }

    _launch(app) {
        try { app.activate(); } catch (e) {
            try { app.open_new_window(-1); } catch (e2) {}
        }
        this._collapseNow();
    }

    // --------------------------------------------------------- detail view

    _showDetail(app) {
        this._view = 'detail';
        this._detailApp = app;
        this._setIslandHeight(CUBIE_DETAIL_H);
        this._clearPage();
        const [pageW, pageH] = this._pageSize();
        const leftW = Math.floor(pageW * 0.52);
        const rightW = pageW - leftW - 20;
        const innerH = pageH - 8;

        const root = makeBox({
            vertical: false,
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL,
            style: 'spacing: 12px; padding: 4px 6px 4px 2px;',
        });

        // LEFT: live window preview filling the column. Scroll over it to move
        // between this app's windows; dots show how many there are.
        this._wins = [];
        try { this._wins = app.get_windows(); } catch (e) {}
        if (this._winIdx >= this._wins.length) this._winIdx = 0;
        this._previewBox = new St.Widget({ style_class: 'cubie-preview', reactive: true, clip_to_allocation: true });
        this._previewBox.set_size(leftW, innerH);
        this._previewBox.set_style(`border-radius: ${Math.round(this._ext._cornerR() * 0.47)}px;`);
        this._previewBox.connect('button-release-event', (_a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            const win = this._wins[this._winIdx];
            if (!win) return Clutter.EVENT_PROPAGATE;
            try { Main.activateWindow(win); } catch (e) {}
            this._collapseNow();
            return Clutter.EVENT_STOP;
        });
        root.add_child(this._previewBox);
        this._renderPreview(app);

        // RIGHT: fixed header, scrollable options (nothing is ever cut off).
        const right = makeBox({ vertical: true, style: 'spacing: 4px;' });
        right.set_size(rightW, innerH);
        const head = makeBox({ vertical: false, style: 'spacing: 8px;' });
        const back = new St.Button({ style_class: 'cubie-back', reactive: true, y_align: Clutter.ActorAlign.CENTER });
        back.set_child(new St.Icon({
            icon_name: 'go-previous-symbolic', icon_size: 14, style_class: 'cubie-icon-white',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        }));
        back.connect('clicked', () => this._showGrid());
        head.add_child(back);
        head.add_child(new St.Icon({ gicon: app.get_icon(), icon_size: 26, y_align: Clutter.ActorAlign.CENTER }));
        const name = new St.Label({
            style_class: 'cubie-detail-name', text: app.get_name(),
            x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        head.add_child(name);
        right.add_child(head);

        const sv = new St.ScrollView({
            x_expand: true, y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.NEVER,
            reactive: false,
        });
        sv.set_height(innerH - 34);
        const list = makeBox({ vertical: true, x_expand: true, style: 'spacing: 4px;' });
        for (const o of this._appOptions(app)) {
            const b = new St.Button({ style_class: 'cubie-opt', label: o.label, reactive: true, x_expand: true });
            b.connect('clicked', () => {
                try { o.run(); } catch (e) { console.log(`[dynamic-island] cubie option failed: ${e}`); }
                if (!o.keep) this._collapseNow();
            });
            list.add_child(b);
        }
        sv.add_child(list);
        right.add_child(sv);
        this._scrollTarget = sv;
        this._scrollContent = list;
        root.add_child(right);
        this._page.add_child(root);
    }

    // One window's preview as a layer (clone + its controls), so it can slide.
    _buildPreviewLayer(app, win, PW, PH) {
        const layer = new St.Widget({});
        layer.set_size(PW, PH);
        if (!win) {
            const ic = new St.Icon({ gicon: app.get_icon(), icon_size: 56 });
            ic.set_position(Math.round((PW - 56) / 2), Math.round(PH / 2 - 44));
            layer.add_child(ic);
            const lb = new St.Label({ style_class: 'cubie-caption', text: 'Not running' });
            lb.set_position(Math.round(PW / 2 - 34), Math.round(PH / 2 + 18));
            layer.add_child(lb);
            return layer;
        }
        let actor = null;
        try { actor = win.get_compositor_private(); } catch (e) {}
        if (actor) {
            const [aw, ah] = actor.get_size();
            if (aw > 0 && ah > 0) {
                const sc = Math.min((PW - 12) / aw, (PH - 28) / ah);
                const clone = new Clutter.Clone({ source: actor });
                clone.set_size(Math.round(aw * sc), Math.round(ah * sc));
                clone.set_position(Math.round((PW - aw * sc) / 2), Math.round((PH - ah * sc) / 2));
                layer.add_child(clone);
            }
        }
        const mk = (iconName, x, fn) => {
            const b = new St.Button({ style_class: 'cubie-win-btn', reactive: true });
            b.set_child(new St.Icon({
                icon_name: iconName, icon_size: 12, style_class: 'cubie-icon-white',
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            }));
            b.set_position(x, 6);
            b.connect('clicked', fn);
            layer.add_child(b);
        };
        mk('window-minimize-symbolic', PW - 80, () => { this._winMin(win); this._refreshSoon(app); });
        mk('window-maximize-symbolic', PW - 54, () => { this._winMax(win); this._refreshSoon(app); });
        mk('window-close-symbolic', PW - 28, () => { this._winClose(win); this._refreshSoon(app, 320); });
        return layer;
    }

    _renderPreview(app) {
        const box = this._previewBox;
        if (!box) return;
        box.destroy_all_children();
        this._layer = this._buildPreviewLayer(app, this._wins[this._winIdx], box.width, box.height);
        box.add_child(this._layer);
        this._buildDots();
    }

    // One dot per window, no cap: a row along the bottom, more rows above it
    // only if they would not fit.
    _buildDots() {
        const box = this._previewBox;
        if (!box) return;
        for (const d of (this._dotRows || [])) { try { d.destroy(); } catch (e) {} }
        this._dotRows = [];
        const n = this._wins.length;
        if (n < 2) return;
        const PW = box.width, PH = box.height;
        const maxW = PW - 24;
        let dotW = 6, actW = 16, gap = 5;
        if (n * (dotW + gap) + (actW - dotW) > maxW) { dotW = 4; actW = 10; gap = 3; }
        const perRow = Math.max(3, Math.floor((maxW - (actW - dotW)) / (dotW + gap)));
        const rows = Math.ceil(n / perRow);
        for (let r = 0; r < rows; r++) {
            const from = r * perRow, to = Math.min(n, from + perRow);
            const holder = new St.Widget({});
            let x = 0;
            for (let i = from; i < to; i++) {
                const active = i === this._winIdx;
                const d = new St.Widget({ style_class: 'cubie-dot' + (active ? ' active' : '') });
                const w = active ? actW : dotW;
                d.set_size(w, dotW);
                d.set_position(x, 0);
                holder.add_child(d);
                x += w + gap;
            }
            const total = x - gap;
            holder.set_size(total, dotW);
            holder.set_position(Math.round((PW - total) / 2), PH - 14 - r * (dotW + 6));
            box.add_child(holder);
            this._dotRows.push(holder);
        }
    }

    // Calm, slow slide to the neighbouring window.
    _switchPreview(dir) {
        const box = this._previewBox;
        const app = this._detailApp;
        const n = this._wins.length;
        if (!box || n < 2 || this._slideBusy) return;
        const next = (this._winIdx + dir + n) % n;   // endless: wraps around
        const PW = box.width, PH = box.height;
        const oldLayer = this._layer;
        this._winIdx = next;
        const layer = this._buildPreviewLayer(app, this._wins[next], PW, PH);
        layer.opacity = 0;
        layer.translation_x = dir * PW * 0.45;
        box.add_child(layer);
        this._layer = layer;
        this._slideBusy = true;
        if (oldLayer) {
            oldLayer.ease({
                translation_x: -dir * PW * 0.4,
                opacity: 0,
                duration: 460,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                onComplete: () => { try { oldLayer.destroy(); } catch (e) {} },
            });
        }
        layer.ease({
            translation_x: 0,
            opacity: 255,
            duration: 620,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => { this._slideBusy = false; },
        });
        this._buildDots();   // re-added last so the dots stay on top
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => { this._slideBusy = false; return GLib.SOURCE_REMOVE; });
    }

    _refreshSoon(app, ms = 220) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (this._active && this._open && this._view === 'detail' && this._detailApp === app) {
                this._showDetail(app);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _winMin(win) { try { win.minimize(); } catch (e) {} }

    _winMax(win) {
        let maxed = false;
        try { maxed = win.is_maximized(); } catch (e) {
            try { maxed = win.get_maximized() !== 0; } catch (e2) {}
        }
        try {
            if (maxed) {
                try { win.unmaximize(); } catch (e) { win.unmaximize(Meta.MaximizeFlags.BOTH); }
            } else {
                try { win.maximize(); } catch (e) { win.maximize(Meta.MaximizeFlags.BOTH); }
            }
        } catch (e) {}
    }

    _winClose(win) { try { win.delete(global.get_current_time()); } catch (e) {} }

    _newTabUri(id) {
        const s = (id || '').toLowerCase();
        if (/chrom|brave|edge|vivaldi|opera/.test(s)) return 'chrome://newtab/';
        if (/firefox|librewolf|waterfox|zen|epiphany|org\.gnome\.web/.test(s)) return 'about:newtab';
        return null;
    }

    _appOptions(app) {
        const head = [], tail = [];
        const seen = new Set();
        const add = (list, label, run, keep = false) => {
            const k = (label || '').toLowerCase();
            if (!label || seen.has(k)) return;
            seen.add(k);
            list.push({ label, run, keep });
        };
        const id = app.get_id();
        const running = app.state === Shell.AppState.RUNNING;
        let info = null;
        try { info = app.get_app_info(); } catch (e) {}

        let canNew = true;
        try { canNew = running ? app.can_open_new_window() : true; } catch (e) {}
        if (canNew) add(head, 'New Window', () => app.open_new_window(-1));
        const uri = this._newTabUri(id);
        if (uri && info) add(head, 'New Tab', () => info.launch_uris([uri], global.create_app_launch_context(0, -1)));
        try {
            if (info) {
                for (const a of info.list_actions()) {
                    add(head, info.get_action_name(a), () => app.launch_action(a, global.get_current_time(), -1));
                }
            }
        } catch (e) {}
        try {
            const ag = app.action_group;
            if (ag) {
                const names = ag.list_actions();
                const pref = ['preferences', 'settings', 'app.preferences'].find(n => names.includes(n));
                if (pref) add(head, 'Preferences', () => ag.activate_action(pref, null));
            }
        } catch (e) {}
        try {
            const favs = AppFavorites.getAppFavorites();
            const fav = favs.isFavorite(id);
            add(tail, fav ? 'Unpin from dash' : 'Pin to dash', () => {
                if (fav) favs.removeFavorite(id); else favs.addFavorite(id);
                this._showDetail(app);
            }, true);
        } catch (e) {}
        if (running) add(tail, 'Quit', () => app.request_quit());
        // The list scrolls, so nothing is dropped.
        return head.concat(tail);
    }
}

function nameOrEmpty(appInfo) {
    try { return appInfo.get_name() || ''; } catch (e) { return ''; }
}
