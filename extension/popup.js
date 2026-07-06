const relayDot = document.getElementById("relay-dot");
const relayText = document.getElementById("relay-text");
const connDot = document.getElementById("conn-dot");
const connText = document.getElementById("conn-text");
const activityText = document.getElementById("activity-text");
const versionEl = document.getElementById("version");
const extIdEl = document.getElementById("ext-id");
const relayInput = document.getElementById("relay-url");
const tokenInput = document.getElementById("token-input");
const cookieUrlInput = document.getElementById("cookie-url-input");
const cookieNameInput = document.getElementById("cookie-name-input");
const userIdInput = document.getElementById("userid-input");
const connectBtn = document.getElementById("connect-btn");
const disconnectBtn = document.getElementById("disconnect-btn");
const toggleAdvanced = document.getElementById("toggle-advanced");
const advancedSection = document.getElementById("advanced-section");

// Version + extension id: static build/identity info for debugging and
// version-alignment (a screenshot tells us exactly which build is loaded).
versionEl.textContent = "v" + chrome.runtime.getManifest().version;
extIdEl.textContent = "ID " + chrome.runtime.id;

const CONN = {
	connected: { dot: "connected", text: "connected" },
	reconnecting: { dot: "reconnecting", text: "connecting…" },
	disconnected: { dot: "disconnected", text: "disconnected" },
	checking: { dot: "reconnecting", text: "checking…" },
};

function renderConnection(state) {
	const s = CONN[state] || CONN.disconnected;
	connDot.className = `dot ${s.dot}`;
	connText.textContent = s.text;
	if (state === "checking") {
		connectBtn.style.display = "none";
		disconnectBtn.style.display = "none";
	} else {
		const active = state === "connected" || state === "reconnecting";
		connectBtn.style.display = active ? "none" : "";
		disconnectBtn.style.display = active ? "" : "none";
	}
}

function renderRelay(reachable) {
	if (reachable === true) { relayDot.className = "dot connected"; relayText.textContent = "running"; }
	else if (reachable === false) { relayDot.className = "dot disconnected"; relayText.textContent = "not running"; }
	else { relayDot.className = "dot reconnecting"; relayText.textContent = "checking…"; }
}

function renderActivity(ts) {
	if (!ts) { activityText.textContent = "—"; return; }
	const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
	activityText.textContent =
		s < 5 ? "just now" :
		s < 60 ? `${s}s ago` :
		s < 3600 ? `${Math.round(s / 60)}m ago` :
		`${Math.round(s / 3600)}h ago`;
}

function refresh() {
	chrome.runtime.sendMessage({ type: "getDiagnostics" }, (res) => {
		if (chrome.runtime.lastError || !res) {
			renderConnection("disconnected");
			renderRelay(false);
			return;
		}
		renderConnection(res.connection);
		renderRelay(res.relayReachable);
		renderActivity(res.lastCommandAt);
	});
}

toggleAdvanced.addEventListener("click", () => {
	const isOpen = advancedSection.classList.toggle("show");
	toggleAdvanced.textContent = isOpen
		? "Cloud / Platform Settings ▲"
		: "Cloud / Platform Settings ▼";
});

// Load saved settings, then pull a first diagnostics snapshot.
chrome.storage.local.get(
	["relayUrl", "manualToken", "tokenCookieUrl", "tokenCookieName", "userId"],
	(data) => {
		if (data.relayUrl) relayInput.value = data.relayUrl;
		if (data.manualToken) tokenInput.value = data.manualToken;
		if (data.tokenCookieUrl) cookieUrlInput.value = data.tokenCookieUrl;
		if (data.tokenCookieName) cookieNameInput.value = data.tokenCookieName;
		if (data.userId) userIdInput.value = data.userId;
		if (data.tokenCookieUrl || data.tokenCookieName || data.userId || data.manualToken) {
			advancedSection.classList.add("show");
			toggleAdvanced.textContent = "Cloud / Platform Settings ▲";
		}
		refresh();
	},
);

// Live connection updates pushed from background.
chrome.runtime.onMessage.addListener((msg) => {
	if (msg.type === "connectionStateChanged") renderConnection(msg.state);
});

// Keep the panel fresh while the popup is open.
const poll = setInterval(refresh, 2000);
window.addEventListener("unload", () => clearInterval(poll));

connectBtn.addEventListener("click", () => {
	const relayUrl = relayInput.value.trim();
	const manualToken = tokenInput.value.trim();
	const tokenCookieUrl = cookieUrlInput.value.trim();
	const tokenCookieName = cookieNameInput.value.trim();
	const userId = userIdInput.value.trim();
	chrome.storage.local.set({ relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId });
	chrome.runtime.sendMessage({ type: "connect", relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId });
	setTimeout(refresh, 300);
});

disconnectBtn.addEventListener("click", () => {
	chrome.runtime.sendMessage({ type: "disconnect" });
	setTimeout(refresh, 300);
});
