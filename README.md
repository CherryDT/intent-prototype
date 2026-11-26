# Intent — Browse with purpose. (Prototype)

_By David Trapp (Trapp Innovations)_

An AI-powered Chrome Manifest V3 focus assistant that uses **OpenAI** to semantically evaluate whether your current webpage supports your stated goal—without hardcoding websites as productive or distracting.

## Installation (Unpacked)

1. Clone this repository (or click **Code → Download ZIP** on GitHub and extract it):
   ```bash
   git clone <repository-url>
   ```
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned/extracted repository folder (the folder containing `manifest.json`).
5. Pin **Intent** to the Chrome toolbar so you can see the live status badge (`ON`, countdown/`OFF`, `?`, `II`).

## API Key Setup

1. Click the **Intent** toolbar icon.
2. On the first-time setup screen, paste your **OpenAI API key** (from the [OpenAI API keys page](https://platform.openai.com/api-keys)).
3. Keep the default model `gpt-6-luna`.
4. Click **Test connection** to verify your key, then click **Save & continue**.

If you are upgrading an unpacked installation, reload Intent in `chrome://extensions` before entering your OpenAI API key.

Your API key is stored locally in `chrome.storage.local` (trusted extension context only) and sent via the `Authorization` header directly from the background service worker.

## Recommended Live Demo Sequence

1. Open **Intent** and click **Enable 5s demo mode** (or open Settings → **Demo mode (5s)** → **Save settings**). Demo mode still performs genuine OpenAI classification; it only sets the nudge threshold to 5 seconds.
2. Enter the goal: **`Learn how JavaScript promises work.`** and click **Start focusing**.
3. Open a JavaScript Promises tutorial on YouTube.
   - Watch the popup transition from **Analyzing** → **On track** (emerald) with OpenAI's explanation, and the toolbar badge turn green (`ON`).
4. Switch to an unrelated entertainment or celebrity gossip video on YouTube (same site, different content).
   - Watch Intent detect the YouTube SPA navigation automatically, classify the page as **Drifting** (amber), and start the 5-second countdown in both the popup and toolbar badge.
5. After 5 seconds, the isolated **Shadow DOM intervention card** animates into view with your goal, OpenAI's specific explanation, live off-track duration, and three actions (**Back to focus**, **This is relevant**, **Take a break**).
6. Open the popup, click the **Edit** icon next to your goal, and change it to match the entertainment video (e.g., **`Research celebrity news and pop culture`**).
   - The stale intervention clears immediately, a new goal segment starts, and the exact same YouTube video is re-evaluated as **On track**.
7. Click **End session** to view the deterministic focus summary, timeline, and top distractions.

## Privacy & Security

- **Active-only tracking**: Page summaries are only extracted and sent to OpenAI while a focus session is actively running.
- **Sensitive sites skipped**: Webmail, banking, and messaging sites (e.g., Gmail, Outlook, WhatsApp Web, Slack, banking portals) are not read or sent to OpenAI and are marked `Uncertain`.
- **Safe extraction**: Input field values, passwords, cookies, hidden elements, and URL query strings (except YouTube `?v=`) are never collected.
- **Prompt injection resilience**: Webpage content is passed strictly as untrusted structured data with explicit system instructions.

## Known Limitations

- Chrome restricts content scripts on internal pages (`chrome://`, `chrome-extension://`, Chrome Web Store); these appear as **Uncertain** and use Chrome notification fallback if needed.
- Rapid SPA sites that neither update `document.title` nor change the URL may take ~1–2 seconds for the lightweight content-signature check to detect changes.
- Classification requires an active internet connection and a valid OpenAI API key; API failures degrade gracefully to **Uncertain** rather than falsely flagging distractions.

## Author

[David Trapp (Trapp Innovations)](https://www.trapp-innovations.com/)

## License

MIT — see [`LICENSE`](LICENSE) for details.
