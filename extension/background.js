const PROTOCOL_VERSION = "1.1";
const DEFAULT_RELAY_URL = "ws://127.0.0.1:29981";
const HEARTBEAT_INTERVAL = 30_000;
const RECONNECT_BASE_DELAY = 3_000;
const RECONNECT_MAX_DELAY = 30_000;

// Sensitive page domains — refuse operations on these
const SENSITIVE_DOMAINS = [
	"paypal.com", "stripe.com", "venmo.com", "cash.app", "wise.com",
	"revolut.com", "chase.com", "bankofamerica.com", "wellsfargo.com",
	"citi.com", "hsbc.com", "1password.com", "bitwarden.com",
	"lastpass.com", "dashlane.com",
];
const SENSITIVE_PATH_KEYWORDS = [
	"/login", "/signin", "/password", "/payment", "/checkout", "/billing", "/account/security",
];
// Actions exempt from the unified sensitive-page gate in executeCommand:
// navigate validates its own target URL; wait/tab don't act on page content.
const SENSITIVE_GATE_EXEMPT = new Set(["navigate", "wait", "tab"]);

let ws = null;
let connectionState = "disconnected";
let lastOperatedTabId = null; // Track the tab we're working on
let agentGroupId = null; // Tab group for agent-operated tabs
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_BASE_DELAY;
let intentionalDisconnect = false;

// ── Helpers ──────────────────────────────────────────────────────

function setState(state) {
	connectionState = state;
	chrome.storage.local.set({ connectionState: state });
	chrome.runtime.sendMessage({ type: "connectionStateChanged", state }).catch(() => {});
}

function isSensitivePage(url) {
	try {
		const parsed = new URL(url);
		const hostname = parsed.hostname.toLowerCase();
		if (SENSITIVE_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`))) return true;
		const path = parsed.pathname.toLowerCase();
		return SENSITIVE_PATH_KEYWORDS.some((kw) => path.includes(kw));
	} catch { return false; }
}

function ok(id, data = {}) {
	return { v: PROTOCOL_VERSION, id, success: true, data };
}

function fail(id, error) {
	return { v: PROTOCOL_VERSION, id, success: false, data: { error } };
}

// ── Auto-token from cookie ───────────────────────────────────────
// Platform developers can configure a cookie domain + name.
// The extension reads the token from that cookie automatically,
// so users don't need to paste tokens manually after logging in.

async function resolveToken(manualToken, tokenCookieUrl, tokenCookieName) {
	// 1. Manual token takes priority
	if (manualToken) return manualToken;

	// 2. Try reading from configured cookie
	if (tokenCookieUrl && tokenCookieName) {
		try {
			const cookie = await chrome.cookies.get({ url: tokenCookieUrl, name: tokenCookieName });
			if (cookie?.value) return cookie.value;
		} catch (err) {
			console.warn("[BrowserHand] Failed to read token cookie:", err);
		}
	}

	// 3. No token (local mode, uses Origin auth)
	return "";
}

// ── WebSocket ────────────────────────────────────────────────────
// Auth: Chrome extension Origin header is auto-sent and unforgeable.
// ws-relay trusts chrome-extension:// origins on localhost.
// In cloud mode, token is obtained from platform cookie or manual input.

async function connect(relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId) {
	intentionalDisconnect = false;
	cleanup();

	const url = relayUrl || DEFAULT_RELAY_URL;
	const token = await resolveToken(manualToken, tokenCookieUrl, tokenCookieName);

	// Build WebSocket URL with auth params
	const wsUrlObj = new URL(url);
	if (token) wsUrlObj.searchParams.set("token", token);
	if (userId) wsUrlObj.searchParams.set("userId", userId);
	const wsUrl = wsUrlObj.toString();

	try { ws = new WebSocket(wsUrl); }
	catch (err) {
		console.error("[BrowserHand] WebSocket creation failed:", err);
		scheduleReconnect(relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId);
		return;
	}

	ws.onopen = () => {
		console.log("[BrowserHand] Connected to relay");
		setState("connected");
		reconnectDelay = RECONNECT_BASE_DELAY;
		startHeartbeat();
	};

	ws.onmessage = (event) => handleMessage(event.data);

	ws.onclose = () => {
		console.log("[BrowserHand] Disconnected");
		cleanup();
		if (!intentionalDisconnect) scheduleReconnect(relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId);
		else setState("disconnected");
	};

	ws.onerror = (err) => console.error("[BrowserHand] WebSocket error:", err);
}

function disconnect() {
	intentionalDisconnect = true;
	chrome.storage.local.set({ shouldConnect: false });
	cleanup();
	setState("disconnected");
}

function cleanup() {
	if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
	if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
	if (ws) {
		ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
		if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
		ws = null;
	}
}

function scheduleReconnect(relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId) {
	setState("reconnecting");
	reconnectTimer = setTimeout(() => connect(relayUrl, manualToken, tokenCookieUrl, tokenCookieName, userId), reconnectDelay);
	reconnectDelay = Math.min(reconnectDelay * 1.5, RECONNECT_MAX_DELAY);
}

function startHeartbeat() {
	heartbeatTimer = setInterval(() => {
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
	}, HEARTBEAT_INTERVAL);
}

// Live connection state derived from the socket itself (never stale),
// so the popup reflects reality instead of a cached storage value.
function liveState() {
	if (ws?.readyState === WebSocket.OPEN) return "connected";
	if (ws?.readyState === WebSocket.CONNECTING) return "reconnecting";
	return connectionState === "reconnecting" ? "reconnecting" : "disconnected";
}

// Connect if the user hasn't explicitly disconnected and we aren't already
// connected/connecting. Reads config from storage so it still works after a
// service-worker restart (config lives in storage, not just closures).
async function ensureConnected() {
	const data = await chrome.storage.local.get([
		"relayUrl", "manualToken", "tokenCookieUrl", "tokenCookieName", "userId", "shouldConnect",
	]);
	if (data.shouldConnect === false) return; // user turned it off
	if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
	connect(
		data.relayUrl || DEFAULT_RELAY_URL,
		data.manualToken || "",
		data.tokenCookieUrl || "",
		data.tokenCookieName || "",
		data.userId || "",
	);
}

// ── Message handling ─────────────────────────────────────────────

async function handleMessage(raw) {
	let command;
	try { command = JSON.parse(raw); } catch { return; }
	if (!command.id || !command.action) return;
	chrome.storage.local.set({ lastCommandAt: Date.now() });

	console.log(`[BrowserHand] Command: ${command.action} (${command.id})`);

	let result;
	try { result = await executeCommand(command); }
	catch (err) { result = fail(command.id, err.message || String(err)); }

	if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
}

// ── Tab helpers ──────────────────────────────────────────────────

async function getTargetTabId(params) {
	if (params.tabId) return params.tabId;
	// Always prefer the tab we've been operating on (background execution)
	if (lastOperatedTabId) {
		try {
			const tab = await chrome.tabs.get(lastOperatedTabId);
			if (tab && !tab.url?.startsWith("chrome://")) return lastOperatedTabId;
		} catch { /* tab closed, fall through */ }
	}
	// Fallback: only used for first operation if no navigate was called
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	return tab?.id ?? null;
}

async function getTabUrl(tabId) {
	try {
		const tab = await chrome.tabs.get(tabId);
		return tab.url || "";
	} catch { return ""; }
}

function sendToContentScript(tabId, message) {
	return new Promise((resolve) => {
		chrome.tabs.sendMessage(tabId, message, (response) => {
			if (chrome.runtime.lastError) {
				resolve(null);
			} else {
				resolve(response);
			}
		});
	});
}

// ── CDP helpers ──────────────────────────────────────────────────

function cdpAttach(tabId) {
	return new Promise((resolve, reject) => {
		chrome.debugger.attach({ tabId }, "1.3", () => {
			if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
			else resolve();
		});
	});
}

function cdpDetach(tabId) {
	return new Promise((resolve) => {
		chrome.debugger.detach({ tabId }, () => resolve());
	});
}

function cdpSend(tabId, method, params = {}) {
	return new Promise((resolve, reject) => {
		chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
			if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
			else resolve(result);
		});
	});
}

// Wait for page load after navigation
function waitForNavigation(tabId, timeoutMs = 10_000) {
	return new Promise((resolve) => {
		let resolved = false;
		const timer = setTimeout(() => { if (!resolved) { resolved = true; resolve(); } }, timeoutMs);
		const listener = (updatedTabId, changeInfo) => {
			if (updatedTabId === tabId && changeInfo.status === "complete") {
				if (!resolved) { resolved = true; clearTimeout(timer); }
				chrome.tabs.onUpdated.removeListener(listener);
				resolve();
			}
		};
		chrome.tabs.onUpdated.addListener(listener);
	});
}

// ── Command execution ────────────────────────────────────────────

async function executeCommand(command) {
	const { id, action, params = {} } = command;

	// Unified sensitive-page gate: blocks every action that operates on the
	// current page, so newly added actions are covered by default. The
	// per-handler isSensitivePage checks below remain as defense-in-depth.
	if (!SENSITIVE_GATE_EXEMPT.has(action)) {
		const gateTabId = await getTargetTabId(params);
		if (gateTabId) {
			const gateUrl = await getTabUrl(gateTabId);
			if (isSensitivePage(gateUrl)) return fail(id, "sensitive_page");
		}
	}

	switch (action) {
		case "navigate": return await doNavigate(id, params);
		case "extract": return await doExtract(id, params);
		case "click": return await doClick(id, params);
		case "type": return await doType(id, params);
		case "scroll": return await doScroll(id, params);
		case "screenshot": return await doScreenshot(id, params);
		case "wait": return await doWait(id, params);
		// v1.1 — P0
		case "goback": return await doGoBack(id, params);
		case "select": return await doSelect(id, params);
		case "tab": return await doTab(id, params);
		case "exec": return await doExec(id, params);
		// v1.1 — P1
		case "hover": return await doHover(id, params);
		case "upload": return await doUpload(id, params);
		case "cookie": return await doCookie(id, params);
		case "dialog": return await doDialog(id, params);
		case "keypress": return await doKeypress(id, params);
		// v1.1 — P2
		case "fullscreenshot": return await doFullScreenshot(id, params);
		case "pdf": return await doPdf(id, params);
		case "network": return await doNetwork(id, params);
		// v1.1 — supplementary
		case "goforward": return await doGoForward(id, params);
		case "refresh": return await doRefresh(id, params);
		case "gettext": return await doGetText(id, params);
		case "scrollto": return await doScrollTo(id, params);
		case "clear": return await doClear(id, params);
		case "waitfor": return await doWaitFor(id, params);
		default: return fail(id, `Unknown action: ${action}`);
	}
}

// ── Tab Group ────────────────────────────────────────────────────

async function ensureAgentGroup(tabId, groupLabel) {
	if (!groupLabel) return;
	try {
		const groupId = await chrome.tabs.group({
			tabIds: [tabId],
			groupId: agentGroupId ?? undefined,
		});
		if (!agentGroupId || agentGroupId !== groupId) {
			agentGroupId = groupId;
			await chrome.tabGroups.update(groupId, {
				title: groupLabel,
				color: "cyan",
				collapsed: false,
			});
		}
		await chrome.tabGroups.move(agentGroupId, { index: 0 });
	} catch (err) {
		console.warn("[BrowserHand] Tab group failed:", err.message);
	}
}

// ── Navigate ─────────────────────────────────────────────────────

async function doNavigate(id, params) {
	if (!params.url) return fail(id, "Missing url parameter");
	if (isSensitivePage(params.url)) return fail(id, "sensitive_page");

	let tabId = params.tabId || lastOperatedTabId;
	if (!tabId) {
		const tab = await chrome.tabs.create({ url: params.url, active: false });
		tabId = tab.id;
	} else {
		try {
			await chrome.tabs.update(tabId, { url: params.url });
		} catch {
			const tab = await chrome.tabs.create({ url: params.url, active: false });
			tabId = tab.id;
		}
	}

	await waitForNavigation(tabId);
	lastOperatedTabId = tabId;
	await ensureAgentGroup(tabId, params.groupLabel);
	const updatedTab = await chrome.tabs.get(tabId);
	return ok(id, { pageTitle: updatedTab.title, pageUrl: updatedTab.url, tabId });
}

// ── Extract ──────────────────────────────────────────────────────

async function doExtract(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	lastOperatedTabId = tabId;
	const result = await sendToContentScript(tabId, { type: "extract", showLabels: false });
	if (!result) return fail(id, "Content script not available — try refreshing the page");

	return ok(id, {
		elements: result.elements,
		pageTitle: result.pageTitle,
		pageUrl: result.pageUrl,
		tabId,
	});
}

// ── Click ────────────────────────────────────────────────────────

async function doClick(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	// Check sensitive page
	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	// Get element rect from content script
	const elData = await sendToContentScript(tabId, { type: "getElementRect", index: params.index });
	if (!elData) return fail(id, `Element with index ${params.index} not found`);

	await cdpAttach(tabId);
	try {
		// Convert to viewport coordinates (rect is in page coords)
		const viewportX = elData.rect.x + elData.rect.width / 2;
		const viewportY = elData.rect.y + elData.rect.height / 2;

		// We need viewport-relative coords. Content script returns page coords.
		// Get scroll position via CDP
		const { result: scrollResult } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: "JSON.stringify({ scrollX: window.scrollX, scrollY: window.scrollY })",
			returnByValue: true,
		});
		const scroll = JSON.parse(scrollResult.value);
		const cx = viewportX - scroll.scrollX;
		const cy = viewportY - scroll.scrollY;

		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
	} finally {
		await cdpDetach(tabId);
	}

	// Wait a bit for any navigation/re-render
	await new Promise((r) => setTimeout(r, 500));

	// Re-extract after click
	const extractResult = await sendToContentScript(tabId, { type: "extract", showLabels: false });
	const updated = extractResult || {};

	return ok(id, {
		elements: updated.elements,
		pageTitle: updated.pageTitle,
		pageUrl: updated.pageUrl,
		tabId,
	});
}

// ── Type ─────────────────────────────────────────────────────────

async function doType(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");
	if (!params.text) return fail(id, "Missing text parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	const elData = await sendToContentScript(tabId, { type: "getElementRect", index: params.index });
	if (!elData) return fail(id, `Element with index ${params.index} not found`);

	await cdpAttach(tabId);
	try {
		// Focus the element by clicking it
		const { result: scrollResult } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: "JSON.stringify({ scrollX: window.scrollX, scrollY: window.scrollY })",
			returnByValue: true,
		});
		const scroll = JSON.parse(scrollResult.value);
		const cx = elData.rect.x + elData.rect.width / 2 - scroll.scrollX;
		const cy = elData.rect.y + elData.rect.height / 2 - scroll.scrollY;

		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });

		// Clear existing value
		await cdpSend(tabId, "Runtime.evaluate", {
			expression: `document.activeElement.value = ""; document.activeElement.dispatchEvent(new Event("input", { bubbles: true }));`,
		});

		// Type each character
		for (const char of params.text) {
			await cdpSend(tabId, "Input.dispatchKeyEvent", { type: "keyDown", text: char });
			await cdpSend(tabId, "Input.dispatchKeyEvent", { type: "keyUp", text: char });
		}
	} finally {
		await cdpDetach(tabId);
	}

	// Re-extract page state after typing
	const tab = await chrome.tabs.get(tabId);
	return ok(id, { pageTitle: tab.title, pageUrl: tab.url, tabId });
}

// ── Scroll ───────────────────────────────────────────────────────

async function doScroll(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (tabUrl.startsWith("chrome://") || tabUrl.startsWith("chrome-extension://")) {
		return fail(id, "Cannot operate on browser internal pages");
	}
	lastOperatedTabId = tabId;

	const direction = params.direction || "down";
	const deltaY = direction === "down" ? 600 : -600;

	await cdpAttach(tabId);
	try {
		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x: 300, y: 300, deltaX: 0, deltaY });
	} finally {
		await cdpDetach(tabId);
	}

	await new Promise((r) => setTimeout(r, 300));
	return ok(id, { tabId });
}

// ── Screenshot ───────────────────────────────────────────────────

async function doScreenshot(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (tabUrl.startsWith("chrome://") || tabUrl.startsWith("chrome-extension://")) {
		return fail(id, "Cannot screenshot browser internal pages");
	}
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");
	lastOperatedTabId = tabId;

	await cdpAttach(tabId);
	try {
		const result = await cdpSend(tabId, "Page.captureScreenshot", {
			format: "jpeg",
			quality: 70,
		});
		const screenshot = `data:image/jpeg;base64,${result.data}`;
		const tab = await chrome.tabs.get(tabId);
		return ok(id, { screenshot, pageTitle: tab.title, pageUrl: tab.url, tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

// ── Wait ─────────────────────────────────────────────────────────

async function doWait(id, params) {
	const seconds = params.seconds || 1;
	await new Promise((r) => setTimeout(r, seconds * 1000));
	return ok(id, {});
}

// ── GoBack ───────────────────────────────────────────────────────

async function doGoBack(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");
	try {
		await chrome.tabs.goBack(tabId);
		await new Promise((r) => setTimeout(r, 800));
		const tab = await chrome.tabs.get(tabId);
		return ok(id, { pageTitle: tab.title, pageUrl: tab.url, tabId });
	} catch (err) {
		return fail(id, err.message || "Cannot go back");
	}
}

// ── Select ───────────────────────────────────────────────────────

async function doSelect(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");
	if (!params.value) return fail(id, "Missing value parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	const result = await sendToContentScript(tabId, {
		type: "selectOption",
		index: params.index,
		value: params.value,
	});
	if (!result || !result.success) {
		// Fallback: use CDP to set value
		const elData = await sendToContentScript(tabId, { type: "getElementRect", index: params.index });
		if (!elData) return fail(id, `Element with index ${params.index} not found`);

		await cdpAttach(tabId);
		try {
			const safeValue = JSON.stringify(params.value);
			const safeIndex = Number(params.index);
			await cdpSend(tabId, "Runtime.evaluate", {
				expression: `(() => {
					const els = document.querySelectorAll('select, [role="listbox"]');
					const visible = [...els].filter(e => e.offsetParent !== null);
					if (visible[${safeIndex}]) {
						visible[${safeIndex}].value = ${safeValue};
						visible[${safeIndex}].dispatchEvent(new Event('change', { bubbles: true }));
						return true;
					}
					return false;
				})()`,
			});
		} finally {
			await cdpDetach(tabId);
		}
	}

	return ok(id, { tabId });
}

// ── Tab ──────────────────────────────────────────────────────────

async function doTab(id, params) {
	const action = params.tabAction || "list";

	switch (action) {
		case "list": {
			const tabs = await chrome.tabs.query({ currentWindow: true });
			return ok(id, {
				tabs: tabs.map((t) => ({
					tabId: t.id,
					title: t.title,
					url: t.url,
					active: t.active,
				})),
			});
		}
		case "switch": {
			if (!params.tabId) return fail(id, "Missing tabId for switch");
			await chrome.tabs.update(params.tabId, { active: true });
			const tab = await chrome.tabs.get(params.tabId);
			lastOperatedTabId = tab.id;
			return ok(id, { pageTitle: tab.title, pageUrl: tab.url, tabId: tab.id });
		}
		case "close": {
			const targetTabId = params.tabId || lastOperatedTabId;
			if (!targetTabId) return fail(id, "No tab to close");
			await chrome.tabs.remove(targetTabId);
			if (lastOperatedTabId === targetTabId) lastOperatedTabId = null;
			return ok(id, {});
		}
		case "create": {
			const tab = await chrome.tabs.create({ url: params.url || "about:blank", active: false });
			lastOperatedTabId = tab.id;
			if (params.groupLabel) await ensureAgentGroup(tab.id, params.groupLabel);
			return ok(id, { tabId: tab.id, pageUrl: tab.url });
		}
		default:
			return fail(id, `Unknown tabAction: ${action}`);
	}
}

// ── Exec (run JavaScript) ────────────────────────────────────────

async function doExec(id, params) {
	if (!params.script) return fail(id, "Missing script parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	await cdpAttach(tabId);
	try {
		const { result, exceptionDetails } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: params.script,
			returnByValue: true,
			awaitPromise: true,
		});
		if (exceptionDetails) {
			return fail(id, exceptionDetails.text || "Script execution error");
		}
		return ok(id, { execResult: result.value, tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

// ── Hover ────────────────────────────────────────────────────────

async function doHover(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	const elData = await sendToContentScript(tabId, { type: "getElementRect", index: params.index });
	if (!elData) return fail(id, `Element with index ${params.index} not found`);

	await cdpAttach(tabId);
	try {
		const { result: scrollResult } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: "JSON.stringify({ scrollX: window.scrollX, scrollY: window.scrollY })",
			returnByValue: true,
		});
		const scroll = JSON.parse(scrollResult.value);
		const cx = elData.rect.x + elData.rect.width / 2 - scroll.scrollX;
		const cy = elData.rect.y + elData.rect.height / 2 - scroll.scrollY;

		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
	} finally {
		await cdpDetach(tabId);
	}

	await new Promise((r) => setTimeout(r, 300));
	return ok(id, { tabId });
}

// ── Upload ───────────────────────────────────────────────────────

async function doUpload(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");
	if (!params.filePath) return fail(id, "Missing filePath parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	// Validate file path: block path traversal and suspicious patterns
	const normalizedPath = params.filePath.replace(/\\/g, "/");
	if (normalizedPath.includes("..") || normalizedPath.startsWith("~")) {
		return fail(id, "Invalid file path");
	}

	await cdpAttach(tabId);
	try {
		const safeIndex = Number(params.index);
		const { result } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: `(() => {
				const inputs = document.querySelectorAll('input[type="file"]');
				const visible = [...inputs];
				if (visible[${safeIndex}]) {
					return JSON.stringify({ backendNodeId: true });
				}
				return null;
			})()`,
			returnByValue: true,
		});

		// Use DOM.setFileInputFiles via CDP
		const { root } = await cdpSend(tabId, "DOM.getDocument", {});
		const { nodeId } = await cdpSend(tabId, "DOM.querySelector", {
			nodeId: root.nodeId,
			selector: `input[type="file"]:nth-of-type(${safeIndex + 1})`,
		});

		if (nodeId) {
			await cdpSend(tabId, "DOM.setFileInputFiles", {
				files: [params.filePath],
				nodeId,
			});
			return ok(id, { tabId });
		}
		return fail(id, "File input not found");
	} finally {
		await cdpDetach(tabId);
	}
}

// ── Cookie ───────────────────────────────────────────────────────

async function doCookie(id, params) {
	const action = params.cookieAction || "get";
	const tabId = await getTargetTabId(params);
	const tabUrl = tabId ? await getTabUrl(tabId) : "";

	switch (action) {
		case "get": {
			if (!params.cookieName) return fail(id, "Missing cookieName");
			const cookie = await chrome.cookies.get({ url: tabUrl, name: params.cookieName });
			return ok(id, { cookie: cookie ? { name: cookie.name, value: cookie.value } : null });
		}
		case "set": {
			if (!params.cookieName || !params.cookieValue) return fail(id, "Missing cookieName or cookieValue");
			const url = new URL(tabUrl);
			await chrome.cookies.set({
				url: tabUrl,
				name: params.cookieName,
				value: params.cookieValue,
				domain: url.hostname,
			});
			return ok(id, {});
		}
		case "delete": {
			if (!params.cookieName) return fail(id, "Missing cookieName");
			await chrome.cookies.remove({ url: tabUrl, name: params.cookieName });
			return ok(id, {});
		}
		default:
			return fail(id, `Unknown cookieAction: ${action}`);
	}
}

// ── Dialog ───────────────────────────────────────────────────────

async function doDialog(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const action = params.dialogAction || "accept";

	await cdpAttach(tabId);
	try {
		await cdpSend(tabId, "Page.handleJavaScriptDialog", {
			accept: action === "accept",
			promptText: params.dialogText || "",
		});
		return ok(id, { tabId });
	} catch (err) {
		return fail(id, err.message || "No dialog present");
	} finally {
		await cdpDetach(tabId);
	}
}

// ── Keypress ─────────────────────────────────────────────────────

async function doKeypress(id, params) {
	if (!params.key) return fail(id, "Missing key parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const modifiers = params.modifiers || [];
	let modifierFlags = 0;
	if (modifiers.includes("alt")) modifierFlags |= 1;
	if (modifiers.includes("ctrl")) modifierFlags |= 2;
	if (modifiers.includes("meta") || modifiers.includes("cmd")) modifierFlags |= 4;
	if (modifiers.includes("shift")) modifierFlags |= 8;

	await cdpAttach(tabId);
	try {
		const key = params.key;
		const isSpecial = key.length > 1;

		if (isSpecial) {
			await cdpSend(tabId, "Input.dispatchKeyEvent", {
				type: "keyDown",
				key,
				modifiers: modifierFlags,
				windowsVirtualKeyCode: getKeyCode(key),
			});
			await cdpSend(tabId, "Input.dispatchKeyEvent", {
				type: "keyUp",
				key,
				modifiers: modifierFlags,
				windowsVirtualKeyCode: getKeyCode(key),
			});
		} else {
			await cdpSend(tabId, "Input.dispatchKeyEvent", {
				type: "keyDown",
				text: key,
				modifiers: modifierFlags,
			});
			await cdpSend(tabId, "Input.dispatchKeyEvent", {
				type: "keyUp",
				text: key,
				modifiers: modifierFlags,
			});
		}
		return ok(id, { tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

function getKeyCode(key) {
	const map = {
		Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
		ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
		Home: 36, End: 35, PageUp: 33, PageDown: 34,
		F1: 112, F2: 113, F3: 114, F4: 115, F5: 116,
		a: 65, c: 67, v: 86, x: 88, z: 90,
	};
	return map[key] || 0;
}

// ── Full Screenshot ──────────────────────────────────────────────

async function doFullScreenshot(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	await cdpAttach(tabId);
	try {
		const { result } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: "JSON.stringify({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })",
			returnByValue: true,
		});
		const { width, height } = JSON.parse(result.value);

		const { cssContentSize, cssLayoutViewport } = await cdpSend(tabId, "Page.getLayoutMetrics");

		const screenshot = await cdpSend(tabId, "Page.captureScreenshot", {
			format: params.format === "png" ? "png" : "jpeg",
			quality: params.format === "png" ? undefined : 80,
			clip: {
				x: 0,
				y: 0,
				width: cssContentSize?.width || width,
				height: cssContentSize?.height || height,
				scale: 1,
			},
			captureBeyondViewport: true,
		});
		const dataUrl = `data:image/${params.format === "png" ? "png" : "jpeg"};base64,${screenshot.data}`;
		const tab = await chrome.tabs.get(tabId);
		return ok(id, { screenshot: dataUrl, pageTitle: tab.title, pageUrl: tab.url, tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

// ── PDF ──────────────────────────────────────────────────────────

async function doPdf(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	await cdpAttach(tabId);
	try {
		const result = await cdpSend(tabId, "Page.printToPDF", {
			landscape: false,
			printBackground: true,
		});
		return ok(id, { pdfBase64: result.data, tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

// ── Network ──────────────────────────────────────────────────────

const networkEntries = [];
let networkListening = false;
let networkListener = null;

async function doNetwork(id, params) {
	const action = params.networkAction || "get";
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	switch (action) {
		case "start": {
			if (networkListening) return ok(id, { tabId });
			networkEntries.length = 0;

			// Remove previous listener if any
			if (networkListener) {
				chrome.debugger.onEvent.removeListener(networkListener);
				networkListener = null;
			}

			await cdpAttach(tabId);
			await cdpSend(tabId, "Network.enable", {});
			networkListening = true;

			networkListener = (source, method, eventParams) => {
				if (source.tabId !== tabId) return;
				if (method === "Network.responseReceived") {
					const r = eventParams.response;
					networkEntries.push({
						url: r.url,
						method: eventParams.type || "GET",
						status: r.status,
						type: eventParams.type || "",
						size: r.encodedDataLength || 0,
						timestamp: eventParams.timestamp || Date.now(),
					});
				}
			};
			chrome.debugger.onEvent.addListener(networkListener);
			return ok(id, { tabId });
		}
		case "stop": {
			if (!networkListening) return ok(id, { tabId });
			try {
				await cdpSend(tabId, "Network.disable", {});
				await cdpDetach(tabId);
			} catch { /* ignore */ }
			if (networkListener) {
				chrome.debugger.onEvent.removeListener(networkListener);
				networkListener = null;
			}
			networkListening = false;
			return ok(id, { networkEntries: [...networkEntries], tabId });
		}
		case "get": {
			return ok(id, { networkEntries: [...networkEntries], tabId });
		}
		default:
			return fail(id, `Unknown networkAction: ${action}`);
	}
}

// ── GoForward ────────────────────────────────────────────────────

async function doGoForward(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");
	try {
		await chrome.tabs.goForward(tabId);
		await new Promise((r) => setTimeout(r, 800));
		const tab = await chrome.tabs.get(tabId);
		return ok(id, { pageTitle: tab.title, pageUrl: tab.url, tabId });
	} catch (err) {
		return fail(id, err.message || "Cannot go forward");
	}
}

// ── Refresh ──────────────────────────────────────────────────────

async function doRefresh(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");
	await chrome.tabs.reload(tabId);
	await waitForNavigation(tabId);
	const tab = await chrome.tabs.get(tabId);
	return ok(id, { pageTitle: tab.title, pageUrl: tab.url, tabId });
}

// ── GetText ──────────────────────────────────────────────────────

async function doGetText(id, params) {
	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	lastOperatedTabId = tabId;

	await cdpAttach(tabId);
	try {
		const { result } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: `(() => {
				const body = document.body.cloneNode(true);
				body.querySelectorAll('script, style, noscript, svg, iframe').forEach(el => el.remove());
				return body.innerText.replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 10000);
			})()`,
			returnByValue: true,
		});
		const tab = await chrome.tabs.get(tabId);
		return ok(id, { extractedText: result.value, pageTitle: tab.title, pageUrl: tab.url, tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

// ── ScrollTo ─────────────────────────────────────────────────────

async function doScrollTo(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");
	lastOperatedTabId = tabId;

	const elData = await sendToContentScript(tabId, { type: "getElementRect", index: params.index });
	if (!elData) return fail(id, `Element with index ${params.index} not found`);

	await cdpAttach(tabId);
	try {
		await cdpSend(tabId, "Runtime.evaluate", {
			expression: `window.scrollTo({ top: ${elData.rect.y - 100}, behavior: 'smooth' })`,
		});
	} finally {
		await cdpDetach(tabId);
	}

	await new Promise((r) => setTimeout(r, 500));
	return ok(id, { tabId });
}

// ── Clear ────────────────────────────────────────────────────────

async function doClear(id, params) {
	if (params.index === undefined) return fail(id, "Missing index parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const tabUrl = await getTabUrl(tabId);
	if (isSensitivePage(tabUrl)) return fail(id, "sensitive_page");

	const elData = await sendToContentScript(tabId, { type: "getElementRect", index: params.index });
	if (!elData) return fail(id, `Element with index ${params.index} not found`);

	await cdpAttach(tabId);
	try {
		// Click to focus
		const { result: scrollResult } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: "JSON.stringify({ scrollX: window.scrollX, scrollY: window.scrollY })",
			returnByValue: true,
		});
		const scroll = JSON.parse(scrollResult.value);
		const cx = elData.rect.x + elData.rect.width / 2 - scroll.scrollX;
		const cy = elData.rect.y + elData.rect.height / 2 - scroll.scrollY;
		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
		await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });

		// Select all + delete
		await cdpSend(tabId, "Runtime.evaluate", {
			expression: `document.activeElement.value = ""; document.activeElement.dispatchEvent(new Event("input", { bubbles: true }));`,
		});
	} finally {
		await cdpDetach(tabId);
	}

	return ok(id, { tabId });
}

// ── WaitFor ──────────────────────────────────────────────────────

async function doWaitFor(id, params) {
	if (!params.selector) return fail(id, "Missing selector parameter");

	const tabId = await getTargetTabId(params);
	if (!tabId) return fail(id, "No active tab");

	const timeout = params.timeout || 10000;

	const safeSelector = JSON.stringify(params.selector);

	await cdpAttach(tabId);
	try {
		const { result } = await cdpSend(tabId, "Runtime.evaluate", {
			expression: `new Promise((resolve) => {
				const selector = ${safeSelector};
				const deadline = Date.now() + ${timeout};
				const check = () => {
					const el = document.querySelector(selector);
					if (el) return resolve(true);
					if (Date.now() > deadline) return resolve(false);
					requestAnimationFrame(check);
				};
				check();
			})`,
			returnByValue: true,
			awaitPromise: true,
		});
		if (!result.value) {
			return fail(id, `Element "${params.selector}" not found within ${timeout}ms`);
		}
		return ok(id, { tabId });
	} finally {
		await cdpDetach(tabId);
	}
}

// ── Message bus ──────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	if (msg.type === "connect") {
		chrome.storage.local.set({ shouldConnect: true });
		connect(msg.relayUrl, msg.manualToken, msg.tokenCookieUrl, msg.tokenCookieName, msg.userId);
		sendResponse({ ok: true });
	} else if (msg.type === "disconnect") {
		disconnect();
		sendResponse({ ok: true });
	} else if (msg.type === "getStatus") {
		// Opening the popup wakes the worker; re-establish if needed and
		// report the real socket state, not a cached one.
		ensureConnected();
		sendResponse({ state: liveState() });
	} else if (msg.type === "getDiagnostics") {
		// Full picture for the popup: relay reachability + link + last activity.
		ensureConnected();
		(async () => {
			const store = await chrome.storage.local.get(["relayUrl", "lastCommandAt"]);
			const relayUrl = store.relayUrl || DEFAULT_RELAY_URL;
			const statusUrl = relayUrl.replace(/^ws/, "http").replace(/\/+$/, "") + "/status";
			let relayReachable = false;
			try {
				const r = await fetch(statusUrl, { signal: AbortSignal.timeout(2000) });
				relayReachable = r.ok;
			} catch { /* relay down / unreachable */ }
			sendResponse({
				connection: liveState(),
				relayReachable,
				relayUrl,
				lastCommandAt: store.lastCommandAt || null,
			});
		})();
	}
	return true;
});

// ── Auto-connect + watchdog ──────────────────────────────────────
// Reconnect on startup (respecting the user's disconnect choice), and
// keep a chrome.alarms watchdog that wakes the suspended MV3 worker
// every 30s to re-establish a dropped connection automatically.

ensureConnected();

const WATCHDOG_ALARM = "browserhand-watchdog";
chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm.name === WATCHDOG_ALARM) ensureConnected();
});
