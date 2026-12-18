const display = document.getElementById("display");
const startPauseBtn = document.getElementById("startPauseBtn");
const resetBtn = document.getElementById("resetBtn");
const fullscreenBtn = document.getElementById("fullscreenBtn");
const resetConfirmDialog = document.getElementById("resetConfirmDialog");
const confirmResetBtn = document.getElementById("confirmResetBtn");
const cancelResetBtn = document.getElementById("cancelResetBtn");

let state = {
  running: false,
  remainingMs: 25 * 60 * 60 * 1000,
  receivedAt: Date.now(),
};
let tickInterval = null;

function formatTime(totalMs) {
  const totalSeconds = Math.ceil(Math.max(0, totalMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return [hours, minutes, seconds]
    .map((unit) => String(unit).padStart(2, "0"))
    .join(":");
}

function getCurrentRemainingMs() {
  if (!state.running) return state.remainingMs;
  return Math.max(0, state.remainingMs - (Date.now() - state.receivedAt));
}

function stopTicking() {
  if (tickInterval !== null) {
    clearInterval(tickInterval);
    tickInterval = null;
  }
}

function render() {
  const remaining = getCurrentRemainingMs();
  if (state.running && remaining <= 0) {
    state.running = false;
    state.remainingMs = 0;
    stopTicking();
  }

  display.textContent = formatTime(remaining);

  if (startPauseBtn) {
    startPauseBtn.textContent = state.running ? "Pause" : "Start";
    startPauseBtn.dataset.running = String(state.running);
    startPauseBtn.disabled = !state.running && remaining <= 0;
  }
}

let stateGeneration = 0;
let syncMode = null;
let pollInterval = null;

function applySnapshot(snapshot) {
  state = {
    running: Boolean(snapshot.running),
    remainingMs: Math.max(0, Number(snapshot.remainingMs) || 0),
    receivedAt: Date.now(),
  };

  if (state.running && tickInterval === null) {
    tickInterval = setInterval(render, 100);
  } else if (!state.running) {
    stopTicking();
  }

  render();
}

function startSync(realtime) {
  if (syncMode !== null) return;
  syncMode = realtime === "sse" ? "sse" : "poll";

  if (syncMode === "sse") {
    connectEvents();
    return;
  }

  pollInterval = setInterval(() => {
    fetchState();
  }, 1500);
  pollInterval.unref?.();
}

async function fetchState() {
  const gen = stateGeneration;
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    if (!response.ok) {
      if (syncMode === null) setTimeout(fetchState, 2000);
      return;
    }
    const snapshot = await response.json();
    startSync(snapshot.realtime);
    if (gen === stateGeneration && !hasLiveEvent) {
      applySnapshot(snapshot);
    }
  } catch {
    if (syncMode === null) setTimeout(fetchState, 2000);
  }
}

async function postAction(endpoint) {
  const gen = ++stateGeneration;
  try {
    const response = await fetch(endpoint, { method: "POST" });
    if (!response.ok) return;
    const snapshot = await response.json();
    if (gen === stateGeneration) {
      applySnapshot(snapshot);
    }
  } catch {
    // Ignore transient network errors; polling/SSE will resync state.
  }
}

function updateFullscreenButton() {
  if (!fullscreenBtn) return;
  const supported = Boolean(
    document.fullscreenEnabled && document.documentElement.requestFullscreen
  );
  const isFullscreen = Boolean(document.fullscreenElement);
  fullscreenBtn.disabled = !supported;
  fullscreenBtn.hidden = isFullscreen;
  fullscreenBtn.textContent = "Full Screen";
  fullscreenBtn.setAttribute("aria-pressed", String(isFullscreen));
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else if (document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    // Ignore browser-rejected fullscreen requests.
  }
  updateFullscreenButton();
}

let hasLiveEvent = false;

function connectEvents() {
  if (typeof EventSource === "undefined") return;
  const events = new EventSource("/api/events");
  events.addEventListener("state", (event) => {
    hasLiveEvent = true;
    stateGeneration += 1;
    applySnapshot(JSON.parse(event.data));
  });
}

function requestResetConfirmation() {
  if (resetConfirmDialog && typeof resetConfirmDialog.showModal === "function") {
    if (!resetConfirmDialog.open) {
      resetConfirmDialog.showModal();
    }
    return;
  }
  if (typeof confirm === "function" && confirm("Are you sure you want to reset the timer to 25:00:00?")) {
    postAction("/api/reset");
  }
}

if (startPauseBtn) {
  startPauseBtn.addEventListener("click", () => postAction("/api/toggle"));
}

if (resetBtn) {
  resetBtn.addEventListener("click", requestResetConfirmation);
}

if (cancelResetBtn && resetConfirmDialog) {
  cancelResetBtn.addEventListener("click", () => resetConfirmDialog.close());
}

if (confirmResetBtn && resetConfirmDialog) {
  confirmResetBtn.addEventListener("click", () => {
    resetConfirmDialog.close();
    return postAction("/api/reset");
  });
}

if (resetConfirmDialog) {
  resetConfirmDialog.addEventListener("click", (event) => {
    if (event.target === resetConfirmDialog) {
      resetConfirmDialog.close();
    }
  });
}

if (fullscreenBtn) {
  fullscreenBtn.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", updateFullscreenButton);
}

render();
updateFullscreenButton();
fetchState();
