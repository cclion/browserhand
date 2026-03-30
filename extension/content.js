// BrowserHand — Content Script
// Handles DOM tree extraction and interactive element labeling.

(() => {
	const INTERACTIVE_SELECTORS = [
		"a[href]",
		"button",
		"input",
		"textarea",
		"select",
		'[role="button"]',
		'[role="link"]',
		'[role="tab"]',
		'[role="menuitem"]',
		'[role="checkbox"]',
		'[role="radio"]',
		"[contenteditable=true]",
		"[tabindex]",
	].join(", ");

	// Colors for element labels (high contrast, won't clash with page)
	const LABEL_COLORS = [
		"#e74c3c", "#3498db", "#2ecc71", "#f39c12", "#9b59b6",
		"#1abc9c", "#e67e22", "#2980b9", "#c0392b", "#27ae60",
	];

	let overlayContainer = null;

	function isVisible(el) {
		if (!(el instanceof HTMLElement)) return false;
		const style = getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
			return false;
		}
		const rect = el.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	}

	function getElementType(el) {
		const tag = el.tagName.toLowerCase();
		if (tag === "a") return "link";
		if (tag === "button" || el.getAttribute("role") === "button") return "button";
		if (tag === "input") return el.type || "text";
		if (tag === "textarea") return "textarea";
		if (tag === "select") return "select";
		if (el.getAttribute("role")) return el.getAttribute("role");
		if (el.getAttribute("contenteditable") === "true") return "editable";
		return tag;
	}

	function getElementText(el) {
		// For inputs, use placeholder or value
		if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
			return el.value || el.placeholder || el.getAttribute("aria-label") || "";
		}
		// For buttons/links, get visible text
		const text = el.innerText || el.textContent || el.getAttribute("aria-label") || "";
		return text.trim().slice(0, 100); // cap at 100 chars
	}

	function removeOverlays() {
		if (overlayContainer) {
			overlayContainer.remove();
			overlayContainer = null;
		}
	}

	function extractElements(showLabels) {
		removeOverlays();

		const allInteractive = document.querySelectorAll(INTERACTIVE_SELECTORS);
		const elements = [];
		let index = 0;

		if (showLabels) {
			overlayContainer = document.createElement("div");
			overlayContainer.id = "browserhand-overlays";
			overlayContainer.style.cssText = "position:absolute;top:0;left:0;z-index:2147483647;pointer-events:none;";
			document.body.appendChild(overlayContainer);
		}

		for (const el of allInteractive) {
			if (!isVisible(el)) continue;
			// Skip elements inside our own overlay
			if (el.closest("#browserhand-overlays")) continue;

			const rect = el.getBoundingClientRect();
			const scrollX = window.scrollX;
			const scrollY = window.scrollY;

			elements.push({
				index,
				tag: el.tagName.toLowerCase(),
				text: getElementText(el),
				type: getElementType(el),
				rect: {
					x: Math.round(rect.x + scrollX),
					y: Math.round(rect.y + scrollY),
					width: Math.round(rect.width),
					height: Math.round(rect.height),
				},
			});

			if (showLabels && overlayContainer) {
				const label = document.createElement("div");
				const color = LABEL_COLORS[index % LABEL_COLORS.length];
				label.style.cssText = `
					position:absolute;
					left:${rect.x + scrollX - 2}px;
					top:${rect.y + scrollY - 18}px;
					background:${color};
					color:#fff;
					font-size:11px;
					font-weight:700;
					font-family:monospace;
					padding:1px 4px;
					border-radius:3px;
					line-height:16px;
					white-space:nowrap;
					pointer-events:none;
				`;
				label.textContent = `[${index}]`;
				overlayContainer.appendChild(label);

				// Add outline to the element
				const outline = document.createElement("div");
				outline.style.cssText = `
					position:absolute;
					left:${rect.x + scrollX}px;
					top:${rect.y + scrollY}px;
					width:${rect.width}px;
					height:${rect.height}px;
					border:2px solid ${color};
					border-radius:2px;
					pointer-events:none;
				`;
				overlayContainer.appendChild(outline);
			}

			index++;
		}

		return {
			elements,
			pageTitle: document.title,
			pageUrl: location.href,
		};
	}

	// ── Message handling from background ─────────────────────────

	chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
		if (msg.type === "extract") {
			const result = extractElements(msg.showLabels !== false);
			sendResponse(result);
		} else if (msg.type === "removeOverlays") {
			removeOverlays();
			sendResponse({ ok: true });
		} else if (msg.type === "getElementRect") {
			const data = extractElements(false);
			const el = data.elements.find((e) => e.index === msg.index);
			sendResponse(el || null);
		} else if (msg.type === "selectOption") {
			try {
				const data = extractElements(false);
				const el = data.elements.find((e) => e.index === msg.index);
				if (!el) { sendResponse({ success: false }); return true; }
				const selects = document.querySelectorAll("select");
				const visible = [...selects].filter((s) => s.offsetParent !== null);
				let matched = false;
				for (const s of visible) {
					const rect = s.getBoundingClientRect();
					if (Math.abs(rect.x + window.scrollX - el.rect.x) < 5 && Math.abs(rect.y + window.scrollY - el.rect.y) < 5) {
						s.value = msg.value;
						s.dispatchEvent(new Event("change", { bubbles: true }));
						matched = true;
						break;
					}
				}
				sendResponse({ success: matched });
			} catch (err) { console.error("[BrowserHand] selectOption error:", err); sendResponse({ success: false }); }
		}
		return true;
	});

	console.log("[BrowserHand] Content script loaded");
})();
