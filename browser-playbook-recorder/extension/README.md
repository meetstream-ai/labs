# Browser extension

For installation and agent setup, see the [root README](../README.md).

## One tab only

MIA's browser runs a playbook in one tab, so recording follows only the tab where you clicked **Record**. Actions in other tabs are not recorded, and the panel says so while another tab is in front. The panel has no Say steps, and saved playbooks with Say steps still validate. **Add Wait** adds `{"type": "wait", "seconds": N}` (whole seconds 1 to 10, default 3) as **One step** at the end, or **After every step** in each gap whose neighbours are not already waits (nothing is added past 50 steps, and the status line says why): MIA pauses there without speaking, and Preview waits that long with no page action (Stop ends it at once). Step tiles can be dragged by their handle to reorder them; Move up and Move down still work from the keyboard, and dragging is off while recording or saving. Saving drops playbook keys other than `name`, `description` and `steps`, and step `delay_ms`/`wait_ms` keys, from the agent's other playbooks, because MeetStream now rejects them.

A link that opens a new tab (`target="_blank"`, Ctrl-click, Command-click or middle-click) is saved as opening its page in the same tab. A tab that a page script opens is paired with the click just before it: a known page becomes an open step, and an unknown one keeps the click with a warning to re-record it. Preview never switches tabs. In the Agent step of the Run tab, **Refresh agents** reloads the agent list and keeps the selected agent and playbook when they are still available. Agents that older versions gave a marked `[browser-playbook-recorder:pacing]` or `[browser-playbook-recorder:recovery]` block in their system prompt lose those blocks on the next write the extension makes to that agent: saving a playbook, saving a start website, setting up the agent, or creating a new agent from it. The rest of the prompt stays byte for byte, and the confirmation says so. Restore last backup writes the backed-up prompt back unchanged.

**Preview pause between steps (seconds)** in the Record tab (whole seconds 0 to 10, stored locally as `previewPause`, never sent to MeetStream) waits between Preview steps only. The wait is outside each step's timeout, and Stop ends it at once.

## Build

`node extension/build.mjs` copies the shared converter and playbook code from `src/core/` into `extension/core/`. Run it after every change to `src/core/`, then reload the extension in `chrome://extensions`.

## Files

- `background.js`: service worker. Owns recording state, the Preview runner and credential handoff. It verifies retired-data cleanup, reports the result in **Options**, and retries incomplete cleanup (`lib/retired-data.js`). Stored playbooks from earlier versions stay until the user downloads them as JSON from the Record tab notice and removes them, or deletes them without downloading. Every message checks its sender (side panel, tab main frame, or the MeetStream dashboard origin).
- The extension uses the Chrome `downloads` permission to save the old-playbook JSON and check whether that export completed before offering **Remove**. A cancelled or interrupted download keeps the playbooks available to export again. Old playbook steps may contain credentials entered in fields the recorder did not recognize as sensitive. Review and protect the exported file.
- `content.js`: injected into the recorded tab. Turns user events into steps with `lib/recorder.js`.
- `panel.html`, `panel.js`: the side panel. `options.html`, `options.js`: the API key page.
- `prefill.js`: injected into the agent's Logins tab to fill the password after the user confirms.
- `lib/`: recorder, runner, save and backup logic, Google Meet launch, and helpers.

## Recorder

- It records the starting tab's main frame only. Hover and drag are not recorded.
- It uses CSS selectors for ambiguous clicks, adds waits for click targets that appear late, and keeps click-driven History API navigation in the click step.
- Fields the classifier recognises as secret (by type, name, id, placeholder, label or autocomplete) are recorded as blank `aria/Password` (sign-in password) or `aria/Secret` (one-time code, PIN or card) steps. A field seen once as a password stays secret after a show-password toggle. Unrecognised fields keep their typed values.

## How passwords work

- The public API accepts only login metadata (name, kind, start URL, allowed domains), never usernames or passwords.
- While recording, the sign-in password and the username typed before it go to the background worker over a port and stay in `chrome.storage.session` for at most 10 minutes, for the Logins-tab fill. The password never enters the recording, local storage, logs or API requests. A normal username field is recorded as an ordinary typing step, like any other field.
- They are cleared on Stop (unless a complete username and password pair was captured), after the Logins-tab fill, on **Discard recording**, when a new recording starts, when a playbook without a login step is saved, and on expiry.
- A stopped recording with a sign-in shows a **Sign-in detected** card and defaults the Login dropdown to an existing agent login for that domain, or to **New login…** named from the site. The dropdown stays editable, including **No login**.
- After a verified playbook save adds a login, the panel checks fresh agent data for other agents using the name and asks for separate password approval. The dialog explains that saving can replace a password another agent uses. An existing or unverifiable name, cancelled approval, or unavailable capture leads to **Open Logins tab** for manual entry.
- When no password can be handed over (expired, never captured, or an existing login was chosen), the panel shows a single **Open Logins tab to save password for <name>** button with the reason instead of opening anything.
- `prefill.js` clicks **Save password** only when exactly one eligible button is bound to the filled fields. Otherwise it asks the user to click it.

## Tests

Run `npm test` from the `browser-playbook-recorder/` folder (the template root). It runs `node extension/build.mjs` first. Browser tests use local fixtures and find Chrome in `PUPPETEER_EXECUTABLE_PATH`, Puppeteer's download cache, then the normal install paths. A missing Chrome skips them locally and fails them in CI.
