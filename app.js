(() => {
  const PANEL_SIZE = 320;
  const PANEL_RADIUS = PANEL_SIZE / 2; // 160
  const SVG_CENTER = 400; // Center of 800x800 goo-layer SVG (= center of the Electron window)
  const ELECTRON_OFFSET = 240; // (800 - 320) / 2
  // Furthest the cursor may get from the OS window's center while dragging. The window is
  // only 800px, so if the viscous lag lets the cursor run further than this, the bubble
  // (24px radius + ~12px ring glow + a little slack) gets clipped at the window edge.
  const MAX_DRAG_OFFSET = SVG_CENTER - 44;
  const electronAPI = window.electronAPI || null;
  const IS_ELECTRON = Boolean(electronAPI && electronAPI.isElectron);

  if (IS_ELECTRON) {
    document.documentElement.classList.add("is-electron");
  }

  const STORAGE_KEY = "disktop-ui-state-v1";
  let isMaximized = false;
  let panelScale = 1;
  let theme = "light";
  let ctrlStyle = "macos";

  function loadSavedState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  // Must be loaded before anything below reads from it
  const saved = loadSavedState();

  // Proximity thresholds where the mouse-tracking bubble appears & links up
  const APPROACH_MIN = PANEL_RADIUS - 14; // 146px
  let dragReach = typeof saved.dragReach === "number" ? saved.dragReach : 82;
  let approachMax = PANEL_RADIUS + dragReach; // 242px default

  // DOM Elements
  const winEl = document.getElementById("circular-window");
  const panelScaler = document.getElementById("panel-scaler");
  const gooBubble = document.getElementById("goo-bubble");
  const gooBridge = document.getElementById("goo-bridge");
  const dragBubbleUI = document.getElementById("drag-bubble-ui");
  const telemetryLog = document.getElementById("telemetry-log");
  const settingsOverlay = document.getElementById("settings-overlay");

  // Window position state (browser simulated vs Electron OS window)
  let winX = IS_ELECTRON ? ELECTRON_OFFSET : Math.round((window.innerWidth - PANEL_SIZE) / 2);
  let winY = IS_ELECTRON ? ELECTRON_OFFSET : Math.round((window.innerHeight - PANEL_SIZE) / 2);
  let targetWinX = winX;
  let targetWinY = winY;

  // Electron OS window coordinates (for viscous OS-level drag lag)
  let osWinX = 0;
  let osWinY = 0;
  let targetOsX = 0;
  let targetOsY = 0;
  let lastSentOsX = null;
  let lastSentOsY = null;
  let osPosReady = false; // Don't move the OS window until we know where it is

  function syncHitState() {
    if (!IS_ELECTRON) return;
    const effectiveHitRadius = PANEL_RADIUS * panelScale + dragReach + 2;
    electronAPI.setHitState(effectiveHitRadius, isDraggingWindow);
  }

  if (IS_ELECTRON) {
    electronAPI.getWindowPos().then(([x, y]) => {
      osWinX = x;
      osWinY = y;
      targetOsX = x;
      targetOsY = y;
      lastSentOsX = x;
      lastSentOsY = y;
      osPosReady = true;
    });
  }

  // Live mouse tracking (always follows cursor)
  let mouseX = winX + PANEL_RADIUS;
  let mouseY = winY + PANEL_RADIUS;
  let screenMouseX = 0;
  let screenMouseY = 0;
  let hasMouse = false;
  let lastHoverTarget = null;

  // Dragging state
  let isDraggingWindow = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let dragStartScreenX = 0;
  let dragStartScreenY = 0;
  let dragStartOsX = 0;
  let dragStartOsY = 0;
  let dragLeash = MAX_DRAG_OFFSET;
  let activePointerId = null;

  // Bubble state (tracks mouse always; radius appears/links at proximity)
  const bubble = {
    x: 0,
    y: 0,
    r: 0,
    vr: 0,
    targetR: 0,
    link: 0,
    active: false,
  };

  function clampWinPos(x, y) {
    if (IS_ELECTRON) return { x: ELECTRON_OFFSET, y: ELECTRON_OFFSET };
    const pad = 24;
    return {
      x: Math.max(-PANEL_RADIUS + pad, Math.min(window.innerWidth - PANEL_RADIUS - pad, x)),
      y: Math.max(-PANEL_RADIUS + pad, Math.min(window.innerHeight - PANEL_RADIUS - pad, y)),
    };
  }

  function applyWindowPosition() {
    if (IS_ELECTRON) {
      winEl.style.transform = `translate3d(${ELECTRON_OFFSET}px, ${ELECTRON_OFFSET}px, 0)`;
      return;
    }
    const clamped = clampWinPos(winX, winY);
    winX = clamped.x;
    winY = clamped.y;
    winEl.style.transform = `translate3d(${winX.toFixed(2)}px, ${winY.toFixed(2)}px, 0)`;
  }

  // Restart a one-shot CSS animation class on an element
  function replayClass(el, cls) {
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth; // force reflow so the animation restarts
    el.classList.add(cls);
  }

  function logTelemetry(msg) {
    const next = `> ${msg}`;
    if (telemetryLog.textContent === next) return;
    telemetryLog.textContent = next;
    replayClass(telemetryLog.parentElement, "flash");
  }

  function setOptValue(id, text) {
    const el = document.getElementById(id);
    if (!el || el.textContent === text) return;
    el.textContent = text;
    replayClass(el, "bump");
  }

  function isInteractiveTarget(target) {
    if (!target || !(target instanceof Element)) return false;
    return Boolean(target.closest(".opt-btn, .status-pill, .settings-btn, .win-ctrl-btn, .rotary-dial, .settings-overlay"));
  }

  // Animation loop: viscous window lag + mouse-tracking bubble & super-wide link
  let lastTime = performance.now();
  function tick(now) {
    const dt = Math.min((now - lastTime) / 1000, 0.033);
    lastTime = now;

    // 1. Main circle lags smoothly behind target position during & right after drag
    const lagRate = isDraggingWindow ? 8.5 : 14;
    const lagFactor = 1 - Math.exp(-lagRate * dt);
    if (IS_ELECTRON && osPosReady) {
      osWinX += (targetOsX - osWinX) * lagFactor;
      osWinY += (targetOsY - osWinY) * lagFactor;
      if (isDraggingWindow) {
        // Leash: the window may lag, but never so far that the bubble under the cursor
        // slides out of the transparent window and gets clipped.
        const offX = screenMouseX - (osWinX + SVG_CENTER);
        const offY = screenMouseY - (osWinY + SVG_CENTER);
        const off = Math.hypot(offX, offY);
        if (off > dragLeash) {
          const pull = (off - dragLeash) / off;
          osWinX += offX * pull;
          osWinY += offY * pull;
        }
      }
      const rx = Math.round(osWinX);
      const ry = Math.round(osWinY);
      if (rx !== lastSentOsX || ry !== lastSentOsY) {
        lastSentOsX = rx;
        lastSentOsY = ry;
        electronAPI.setWindowPos(rx, ry);
      }
    } else if (!IS_ELECTRON) {
      winX += (targetWinX - winX) * lagFactor;
      winY += (targetWinY - winY) * lagFactor;
      applyWindowPosition();
    }

    // 2. Bubble position ALWAYS tracks the live mouse cursor relative to circle center
    const cx = winX + PANEL_RADIUS;
    const cy = winY + PANEL_RADIUS;
    const rawDx = IS_ELECTRON && isDraggingWindow ? screenMouseX - (osWinX + SVG_CENTER) : mouseX - cx;
    const rawDy = IS_ELECTRON && isDraggingWindow ? screenMouseY - (osWinY + SVG_CENTER) : mouseY - cy;
    const dx = rawDx / panelScale;
    const dy = rawDy / panelScale;
    const dist = Math.hypot(dx, dy);
    const localReach = dragReach / panelScale;
    approachMax = PANEL_RADIUS + localReach;

    bubble.x = dx;
    bubble.y = dy;

    // 3. Bubble only appears when within proximity (or while actively dragging)
    const overControl = isInteractiveTarget(lastHoverTarget);
    const inRange = hasMouse && !overControl && dist >= APPROACH_MIN && dist <= approachMax;

    if (isDraggingWindow) {
      bubble.active = true;
      bubble.targetR = 24 / panelScale;
      bubble.link += (1 - bubble.link) * (1 - Math.exp(-14 * dt));
    } else if (inRange) {
      bubble.active = true;
      // Smoothly appear at the outer edge and reach full size as cursor gets closer
      const fadeStart = PANEL_RADIUS + localReach * 0.48;
      const fadeSpan = Math.max(12, approachMax - fadeStart);
      const proximity = 1 - Math.max(0, (dist - fadeStart) / fadeSpan);
      bubble.targetR = (16 + 8 * Math.min(1, Math.max(0.15, proximity))) / panelScale;
      // Connection links up as the mouse and circle get close enough
      const linkSpan = Math.max(16, localReach * 0.46);
      const targetLink = Math.min(1, Math.max(0, (approachMax - dist) / linkSpan));
      bubble.link += (targetLink - bubble.link) * (1 - Math.exp(-12 * dt));
    } else {
      bubble.active = false;
      bubble.targetR = 0;
      bubble.link += (0 - bubble.link) * (1 - Math.exp(-14 * dt));
    }

    winEl.classList.toggle("is-bubble-active", bubble.active);

    // 4. Viscous radius spring (appears/dissolves in place at the mouse)
    const radStiffness = 155;
    const radDamping = 24;
    const ar = (bubble.targetR - bubble.r) * radStiffness - bubble.vr * radDamping;
    bubble.vr += ar * dt;
    bubble.r = Math.max(0, bubble.r + bubble.vr * dt);

    // 5. Render SVG goo bubble + exact mathematical external-tangent bridge
    const svgX = SVG_CENTER + bubble.x;
    const svgY = SVG_CENTER + bubble.y;
    gooBubble.setAttribute("cx", svgX.toFixed(2));
    gooBubble.setAttribute("cy", svgY.toFixed(2));
    gooBubble.setAttribute("r", bubble.r.toFixed(2));

    const centerDist = Math.hypot(bubble.x, bubble.y);
    if (bubble.r > 1 && bubble.link > 0.02 && centerDist > Math.abs(PANEL_RADIUS - bubble.r) + 0.5) {
      const ux = bubble.x / centerDist;
      const uy = bubble.y / centerDist;
      const nx = -uy;
      const ny = ux;

      const cosAlpha = Math.max(-1, Math.min(1, (PANEL_RADIUS - bubble.r) / centerDist));
      const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

      const along1 = PANEL_RADIUS * cosAlpha;
      const perp1 = PANEL_RADIUS * sinAlpha * 0.52 * bubble.link;
      const p1x = SVG_CENTER + ux * along1 + nx * perp1;
      const p1y = SVG_CENTER + uy * along1 + ny * perp1;
      const p2x = SVG_CENTER + ux * along1 - nx * perp1;
      const p2y = SVG_CENTER + uy * along1 - ny * perp1;

      const along2 = bubble.r * cosAlpha;
      const perp2 = bubble.r * sinAlpha * bubble.link;
      const q1x = svgX + ux * along2 + nx * perp2;
      const q1y = svgY + uy * along2 + ny * perp2;
      const q2x = svgX + ux * along2 - nx * perp2;
      const q2y = svgY + uy * along2 - ny * perp2;

      gooBridge.setAttribute(
        "d",
        `M ${p1x.toFixed(2)} ${p1y.toFixed(2)} L ${q1x.toFixed(2)} ${q1y.toFixed(2)} L ${q2x.toFixed(2)} ${q2y.toFixed(2)} L ${p2x.toFixed(2)} ${p2y.toFixed(2)} Z`
      );
    } else {
      gooBridge.setAttribute("d", "");
    }

    // 6. Render crisp bubble UI overlay at the mouse
    const uiX = PANEL_RADIUS + bubble.x;
    const uiY = PANEL_RADIUS + bubble.y;
    const uiScale = Math.min(1.12, bubble.r / 22);
    dragBubbleUI.style.transform = `translate3d(${uiX.toFixed(1)}px, ${uiY.toFixed(1)}px, 0) scale(${uiScale.toFixed(3)})`;
    dragBubbleUI.classList.toggle("visible", bubble.r > 6);

    requestAnimationFrame(tick);
  }

  // Global pointer & mouse tracking
  function handleCursorMove(clientX, clientY, screenX, screenY, target) {
    hasMouse = true;
    mouseX = clientX;
    mouseY = clientY;
    screenMouseX = screenX;
    screenMouseY = screenY;
    lastHoverTarget = target;
  }

  window.addEventListener("mousemove", (e) => {
    handleCursorMove(e.clientX, e.clientY, e.screenX, e.screenY, e.target);
  });

  // Cursor left the window entirely: let the bubble dissolve instead of freezing
  document.addEventListener("mouseout", (e) => {
    if (!e.relatedTarget && !isDraggingWindow) hasMouse = false;
  });

  window.addEventListener("pointermove", (e) => {
    handleCursorMove(e.clientX, e.clientY, e.screenX, e.screenY, e.target);

    if (isDraggingWindow && e.pointerId === activePointerId) {
      if (IS_ELECTRON) {
        targetOsX = dragStartOsX + (e.screenX - dragStartScreenX);
        targetOsY = dragStartOsY + (e.screenY - dragStartScreenY);
      } else {
        const clamped = clampWinPos(e.clientX - dragOffsetX, e.clientY - dragOffsetY);
        targetWinX = clamped.x;
        targetWinY = clamped.y;
      }
    }
  });

  window.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (isInteractiveTarget(e.target)) return;

    hasMouse = true;
    mouseX = e.clientX;
    mouseY = e.clientY;
    screenMouseX = e.screenX;
    screenMouseY = e.screenY;

    if (bubble.active && bubble.r > 6 && (!IS_ELECTRON || osPosReady)) {
      isDraggingWindow = true;
      activePointerId = e.pointerId;
      if (IS_ELECTRON) {
        dragStartScreenX = e.screenX;
        dragStartScreenY = e.screenY;
        dragStartOsX = targetOsX;
        dragStartOsY = targetOsY;
        // With a long drag reach the grab point can already sit past MAX_DRAG_OFFSET;
        // widen the leash to match so the window doesn't jump when the drag starts.
        dragLeash = Math.max(
          MAX_DRAG_OFFSET,
          Math.hypot(e.screenX - (osWinX + SVG_CENTER), e.screenY - (osWinY + SVG_CENTER))
        );
        winEl.setPointerCapture(e.pointerId);
      } else {
        dragOffsetX = e.clientX - targetWinX;
        dragOffsetY = e.clientY - targetWinY;
      }
      winEl.classList.add("is-dragging");
      syncHitState();
      logTelemetry("WINDOW // DRAGGING");
    }
  });

  function endWindowDrag(e) {
    if (!isDraggingWindow || e.pointerId !== activePointerId) return;
    isDraggingWindow = false;
    activePointerId = null;
    if (winEl.hasPointerCapture(e.pointerId)) {
      winEl.releasePointerCapture(e.pointerId);
    }
    winEl.classList.remove("is-dragging");
    syncHitState();
    logTelemetry("WINDOW // PLACED");
  }

  window.addEventListener("pointerup", endWindowDrag);
  window.addEventListener("pointercancel", endWindowDrag);
  window.addEventListener("blur", () => {
    isDraggingWindow = false;
    activePointerId = null;
    winEl.classList.remove("is-dragging");
    syncHitState();
  });

  window.addEventListener("resize", () => {
    const clamped = clampWinPos(targetWinX, targetWinY);
    targetWinX = clamped.x;
    targetWinY = clamped.y;
  });

  // =========================================================
  // Settings Menu & Light/Dark Theme
  // =========================================================
  const btnSettings = document.getElementById("btn-settings");
  const btnCloseSettings = document.getElementById("btn-close-settings");
  const btnSettingsDone = document.getElementById("btn-settings-done");
  const themeButtons = document.querySelectorAll(".theme-opt[data-theme-val]");
  const ctrlStyleButtons = document.querySelectorAll(".ctrl-opt[data-ctrl-style]");
  const winCtrlsMacOS = document.getElementById("win-ctrls-macos");
  const winCtrlsWindows = document.getElementById("win-ctrls-windows");
  const sliderDragDist = document.getElementById("slider-drag-dist");
  const dragDistVal = document.getElementById("drag-dist-val");
  const btnDetents = document.getElementById("btn-detents");
  let detentsEnabled = typeof saved.detentsEnabled === "boolean" ? saved.detentsEnabled : true;

  const btnConn = document.getElementById("btn-connection");
  const statusText = document.getElementById("status-text");
  let isConnected = typeof saved.isConnected === "boolean" ? saved.isConnected : true;

  const state = {
    profiles: ["STUDIO", "LIVE", "MACRO"],
    profileIdx: typeof saved.profileIdx === "number" ? saved.profileIdx : 0,
    banks: ["CH-A", "CH-B", "CH-C", "CH-D"],
    bankIdx: typeof saved.bankIdx === "number" ? saved.bankIdx : 0,
    sync: typeof saved.sync === "boolean" ? saved.sync : true,
    mute: typeof saved.mute === "boolean" ? saved.mute : false,
    leds: [25, 50, 75, 100],
    ledIdx: typeof saved.ledIdx === "number" ? saved.ledIdx : 2,
  };

  let dialValue = typeof saved.dialValue === "number" ? saved.dialValue : 64;

  function persistState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          theme,
          ctrlStyle,
          dragReach,
          detentsEnabled,
          isMaximized,
          isConnected,
          profileIdx: state.profileIdx,
          bankIdx: state.bankIdx,
          sync: state.sync,
          mute: state.mute,
          ledIdx: state.ledIdx,
          dialValue,
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  function applyTheme(nextTheme) {
    theme = nextTheme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", theme);
    themeButtons.forEach((b) => b.classList.toggle("active", b.dataset.themeVal === theme));
  }

  function applyCtrlStyle(nextStyle) {
    ctrlStyle = nextStyle === "windows" ? "windows" : "macos";
    ctrlStyleButtons.forEach((b) => b.classList.toggle("active", b.dataset.ctrlStyle === ctrlStyle));
    winCtrlsMacOS.classList.toggle("hidden", ctrlStyle !== "macos");
    winCtrlsWindows.classList.toggle("hidden", ctrlStyle !== "windows");
  }

  function applyMaximize(nextMax) {
    isMaximized = Boolean(nextMax);
    panelScale = isMaximized ? 1.28 : 1;
    panelScaler.classList.toggle("is-maximized", isMaximized);
    syncHitState();
  }

  function setSettingsOpen(open) {
    settingsOverlay.classList.toggle("open", open);
    settingsOverlay.setAttribute("aria-hidden", String(!open));
    // Keep hidden settings controls out of the Tab order
    settingsOverlay.inert = !open;
    logTelemetry(open ? "MENU // SETTINGS" : "READY // IDLE");
  }
  settingsOverlay.inert = true;

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && settingsOverlay.classList.contains("open")) {
      setSettingsOpen(false);
      btnSettings.focus({ preventScroll: true });
    }
  });

  btnSettings.addEventListener("click", () => setSettingsOpen(true));
  btnCloseSettings.addEventListener("click", () => setSettingsOpen(false));
  btnSettingsDone.addEventListener("click", () => setSettingsOpen(false));

  themeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      applyTheme(btn.dataset.themeVal);
      persistState();
      logTelemetry(`THEME // ${theme.toUpperCase()}`);
    });
  });

  ctrlStyleButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      applyCtrlStyle(btn.dataset.ctrlStyle);
      persistState();
      logTelemetry(`CONTROLS // ${ctrlStyle.toUpperCase()}`);
    });
  });

  function paintSlider() {
    const min = Number(sliderDragDist.min), max = Number(sliderDragDist.max);
    const pct = ((Number(sliderDragDist.value) - min) / (max - min)) * 100;
    sliderDragDist.style.setProperty("--fill", `${pct.toFixed(1)}%`);
  }

  sliderDragDist.addEventListener("input", () => {
    paintSlider();
    dragReach = Number(sliderDragDist.value);
    dragDistVal.textContent = `${dragReach}px`;
    syncHitState();
    persistState();
    logTelemetry(`DRAG DIST // ${dragReach}PX`);
  });

  let minimizeTimer = null;
  document.querySelectorAll(".win-ctrl-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.winAction;
      if (action === "maximize") {
        applyMaximize(!isMaximized);
        persistState();
        logTelemetry(isMaximized ? "WINDOW // EXPANDED" : "WINDOW // RESTORED");
        return;
      }

      if (action === "minimize") {
        logTelemetry("WINDOW // MINIMIZING");
        panelScaler.classList.add("is-minimizing");
        clearTimeout(minimizeTimer);
        minimizeTimer = setTimeout(() => {
          if (IS_ELECTRON) {
            electronAPI.windowAction("minimize");
          } else {
            // Browser preview: bounce back after brief minimize
            setTimeout(() => panelScaler.classList.remove("is-minimizing"), 450);
          }
        }, 230);
        return;
      }

      logTelemetry(`WINDOW // ${action.toUpperCase()}`);
      if (IS_ELECTRON) {
        electronAPI.windowAction(action);
      }
    });
  });

  if (IS_ELECTRON && electronAPI.onWindowRestored) {
    electronAPI.onWindowRestored(() => {
      clearTimeout(minimizeTimer);
      panelScaler.classList.remove("is-minimizing");
      logTelemetry("WINDOW // RESTORED");
    });
  }

  btnDetents.addEventListener("click", () => {
    detentsEnabled = !detentsEnabled;
    btnDetents.textContent = detentsEnabled ? "ON" : "OFF";
    btnDetents.classList.toggle("active", detentsEnabled);
    persistState();
    logTelemetry(`DETENTS // ${detentsEnabled ? "ON" : "OFF"}`);
  });

  // =========================================================
  // Hardware Control Panel Placeholder Interactions
  // =========================================================
  btnConn.addEventListener("click", () => {
    isConnected = !isConnected;
    btnConn.classList.toggle("disconnected", !isConnected);
    statusText.textContent = isConnected ? "HW: USB-HID" : "HW: OFFLINE";
    persistState();
    logTelemetry(isConnected ? "LINK // USB-HID READY" : "LINK // DISCONNECTED");
  });

  document.querySelectorAll(".opt-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.action;
      const led = btn.querySelector(".opt-led");

      if (action === "profile") {
        state.profileIdx = (state.profileIdx + 1) % state.profiles.length;
        const val = state.profiles[state.profileIdx];
        setOptValue("val-profile", val);
        logTelemetry(`MODE // ${val}`);
      } else if (action === "bank") {
        state.bankIdx = (state.bankIdx + 1) % state.banks.length;
        const val = state.banks[state.bankIdx];
        setOptValue("val-bank", val);
        led.classList.add("active");
        logTelemetry(`BANK // ${val}`);
      } else if (action === "sync") {
        state.sync = !state.sync;
        setOptValue("val-sync", state.sync ? "ON" : "OFF");
        led.classList.toggle("active", state.sync);
        logTelemetry(`SYNC // ${state.sync ? "LOCKED" : "FREE"}`);
      } else if (action === "mute") {
        state.mute = !state.mute;
        setOptValue("val-mute", state.mute ? "ON" : "OFF");
        led.classList.toggle("active", state.mute);
        logTelemetry(`OUTPUT // ${state.mute ? "MUTED" : "ACTIVE"}`);
      } else if (action === "leds") {
        state.ledIdx = (state.ledIdx + 1) % state.leds.length;
        const val = state.leds[state.ledIdx];
        setOptValue("val-leds", `${val}%`);
        logTelemetry(`BACKLIGHT // ${val}%`);
      } else if (action === "macro") {
        led.classList.add("active");
        logTelemetry("MACRO // FIRED");
        setTimeout(() => led.classList.remove("active"), 350);
      }
      persistState();
    });
  });

  // Restore saved UI state
  applyTheme(saved.theme || "light");
  applyCtrlStyle(saved.ctrlStyle || "macos");
  applyMaximize(Boolean(saved.isMaximized));
  sliderDragDist.value = String(dragReach);
  dragDistVal.textContent = `${dragReach}px`;
  paintSlider();
  btnDetents.textContent = detentsEnabled ? "ON" : "OFF";
  btnDetents.classList.toggle("active", detentsEnabled);
  btnConn.classList.toggle("disconnected", !isConnected);
  statusText.textContent = isConnected ? "HW: USB-HID" : "HW: OFFLINE";
  document.getElementById("val-profile").textContent = state.profiles[state.profileIdx % state.profiles.length];
  document.getElementById("val-bank").textContent = state.banks[state.bankIdx % state.banks.length];
  document.getElementById("val-sync").textContent = state.sync ? "ON" : "OFF";
  document.querySelector('[data-action="sync"] .opt-led').classList.toggle("active", state.sync);
  document.getElementById("val-mute").textContent = state.mute ? "ON" : "OFF";
  document.querySelector('[data-action="mute"] .opt-led').classList.toggle("active", state.mute);
  document.getElementById("val-leds").textContent = `${state.leds[state.ledIdx % state.leds.length]}%`;

  // Center Rotary Encoder Dial
  const dialEl = document.getElementById("rotary-dial");
  const dialIndicator = document.querySelector("#dial-cap .dial-indicator");
  const dialValueEl = document.getElementById("dial-value");
  const dialArcFill = document.getElementById("dial-arc-fill");
  const ARC_MAX = 254.47;
  const CIRCUMFERENCE = 339.29;

  let isDraggingDial = false;
  let dialStartY = 0;
  let dialStartVal = dialValue;

  function renderDial() {
    dialValue = Math.max(0, Math.min(100, Math.round(dialValue)));
    const ratio = dialValue / 100;
    const deg = -135 + ratio * 270;
    // Only the indicator turns; the cap stays put so its shadow and highlight don't spin
    dialIndicator.style.transform = `rotate(${deg}deg)`;
    dialArcFill.style.strokeDasharray = `${(ratio * ARC_MAX).toFixed(2)} ${CIRCUMFERENCE}`;
    dialValueEl.textContent = dialValue;
    dialEl.setAttribute("aria-valuenow", String(dialValue));
  }

  dialEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    isDraggingDial = true;
    dialStartY = e.clientY;
    dialStartVal = dialValue;
    dialEl.setPointerCapture(e.pointerId);
  });

  dialEl.addEventListener("pointermove", (e) => {
    if (!isDraggingDial) return;
    const delta = (dialStartY - e.clientY) * 0.65;
    let next = Math.max(0, Math.min(100, Math.round(dialStartVal + delta)));
    if (detentsEnabled) {
      next = Math.round(next / 2) * 2;
    }
    if (next !== dialValue) {
      dialValue = next;
      renderDial();
      persistState();
      logTelemetry(`MASTER // ${dialValue}%`);
    }
  });

  function stopDialDrag(e) {
    if (!isDraggingDial) return;
    isDraggingDial = false;
    if (dialEl.hasPointerCapture(e.pointerId)) {
      dialEl.releasePointerCapture(e.pointerId);
    }
  }

  dialEl.addEventListener("pointerup", stopDialDrag);
  dialEl.addEventListener("pointercancel", stopDialDrag);

  function setDial(next) {
    next = Math.max(0, Math.min(100, Math.round(next)));
    if (next === dialValue) return;
    dialValue = next;
    renderDial();
    persistState();
    logTelemetry(`MASTER // ${dialValue}%`);
  }

  dialEl.addEventListener("wheel", (e) => {
    e.preventDefault();
    const step = (e.deltaY < 0 ? 1 : -1) * (detentsEnabled ? 4 : 1);
    setDial(dialValue + step);
  }, { passive: false });

  // Keyboard control when the dial is focused (Tab to it)
  dialEl.addEventListener("keydown", (e) => {
    const step = detentsEnabled ? 2 : 1;
    const moves = {
      ArrowUp: step, ArrowRight: step,
      ArrowDown: -step, ArrowLeft: -step,
      PageUp: 10, PageDown: -10,
    };
    if (e.key in moves) setDial(dialValue + moves[e.key]);
    else if (e.key === "Home") setDial(0);
    else if (e.key === "End") setDial(100);
    else return;
    e.preventDefault();
  });

  // Initialize
  applyWindowPosition();
  renderDial();
  requestAnimationFrame(tick);
})();
