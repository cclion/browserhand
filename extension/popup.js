const dotEl = document.getElementById("status-dot");
const textEl = document.getElementById("status-text");
const relayInput = document.getElementById("relay-url");
const tokenInput = document.getElementById("token-input");
const cookieUrlInput = document.getElementById("cookie-url-input");
const cookieNameInput = document.getElementById("cookie-name-input");
const userIdInput = document.getElementById("userid-input");
const connectBtn = document.getElementById("connect-btn");
const disconnectBtn = document.getElementById("disconnect-btn");
const toggleAdvanced = document.getElementById("toggle-advanced");
const advancedSection = document.getElementById("advanced-section");

const STATUS_MAP = {
	connected: { dot: "connected", text: "Connected", connect: false, disconnect: true },
	disconnected: { dot: "disconnected", text: "Disconnected", connect: true, disconnect: false },
	reconnecting: { dot: "reconnecting", text: "Reconnecting...", connect: false, disconnect: true },
};

function renderStatus(state) {
	const s = STATUS_MAP[state] || STATUS_MAP.disconnected;
	dotEl.className = `dot ${s.dot}`;
	textEl.textContent = s.text;
	connectBtn.style.display = s.connect ? "" : "none";
	disconnectBtn.style.display = s.disconnect ? "" : "none";
}

// Toggle advanced settings
toggleAdvanced.addEventListener("click", () => {
	const isOpen = advancedSection.classList.toggle("show");
	toggleAdvanced.textContent = isOpen
		? "Cloud / Platform Settings ▲"
		: "Cloud / Platform Settings ▼";
});

// Load saved settings
chrome.storage.local.get(
	["relayUrl", "manualToken", "tokenCookieUrl", "tokenCookieName", "userId", "connectionState"],
	(data) => {
		if (data.relayUrl) relayInput.value = data.relayUrl;
		if (data.manualToken) tokenInput.value = data.manualToken;
		if (data.tokenCookieUrl) cookieUrlInput.value = data.tokenCookieUrl;
		if (data.tokenCookieName) cookieNameInput.value = data.tokenCookieName;
		if (data.userId) userIdInput.value = data.userId;
		renderStatus(data.connectionState || "disconnected");

		// Auto-open advanced section if any cloud fields are set
		if (data.tokenCookieUrl || data.tokenCookieName || data.userId || data.manualToken) {
			advancedSection.classList.add("show");
			toggleAdvanced.textContent = "Cloud / Platform Settings ▲";
		}
	},
);

// Listen for status changes from background
chrome.runtime.onMessage.addListener((msg) => {
	if (msg.type === "connectionStateChanged") {
		renderStatus(msg.state);
	}
});

// Also poll status on open
chrome.runtime.sendMessage({ type: "getStatus" }, (response) => {
	if (response?.state) renderStatus(response.state);
});

connectBtn.addEventListener("click", () => {
	const relayUrl = relayInput.value.trim();
	const manualToken = tokenInput.value.trim();
	const tokenCookieUrl = cookieUrlInput.value.trim();
	const tokenCookieName = cookieNameInput.value.trim();
	const userId = userIdInput.value.trim();
	chrome.storage.local.set({ relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId });
	chrome.runtime.sendMessage({ type: "connect", relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId });
});

disconnectBtn.addEventListener("click", () => {
	chrome.runtime.sendMessage({ type: "disconnect" });
});
