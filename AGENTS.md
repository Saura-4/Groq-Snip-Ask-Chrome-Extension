# Repository Guidelines & Chrome Web Store Update Safety Rules

Follow these rules strictly whenever modifying `manifest.json`, adding new API providers, adding permissions, or preparing a release ZIP. Breaking any of these rules causes Chrome to **disable the extension for all existing users** until they manually accept a new permission prompt.

## 1. Never Add New Domains to `host_permissions`
- Keep `manifest.json` `"host_permissions"` strictly limited to the 4 original domains:
  - `"https://api.groq.com/*"`
  - `"https://api.openai.com/*"`
  - `"https://generativelanguage.googleapis.com/*"`
  - `"https://openrouter.ai/*"`
- For any new third-party API provider, use the existing `"optional_host_permissions": ["http://*/*", "https://*/*"]` and request access at runtime via `chrome.permissions.request()` inside a direct user click handler (toggle or Save button).
- For endpoints you control (such as the Cloudflare Worker), rely on CORS headers instead of adding the domain to `host_permissions` or setting `hostPermission` on the provider config.

## 2. Never Add Warning-Triggering Items to `permissions`
- Safe no-warning permissions (e.g., `alarms`, `notifications`) will not disable existing users on update.
- Warning-triggering permissions (e.g., `tabs`, `clipboardRead`, `history`, `webNavigation`, `cookies`, etc.) **will** disable existing users on update.
- If a warning-triggering permission is ever needed, put it in `"optional_permissions"` and request it at runtime on a user gesture instead of adding it to `"permissions"`.

## 3. Never Add Static `content_scripts` with `matches`
- Keep injecting content scripts dynamically via `activeTab` + `chrome.scripting.executeScript` on user trigger.
- Do **not** add static `"content_scripts"` with `<all_urls>` or domain `matches` in `manifest.json`—it triggers the exact same extension-disable prompt on update as adding `host_permissions`.

## 4. Always Diff `manifest.json` Before Uploading
- Before submitting any new ZIP to the Chrome Web Store, diff `"permissions"`, `"host_permissions"`, and `"content_scripts"` in `manifest.json` against the currently live version.
- If no new warning permissions, host permissions, or static content script matches were added, Chrome will update silently for existing users.
