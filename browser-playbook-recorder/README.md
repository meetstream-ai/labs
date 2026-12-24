# Browser Playbook Recorder

A Chrome extension for recording, editing, and previewing browser playbooks and saving them to a MeetStream MIA agent. Mia can run saved playbooks on demand in her cloud browser during a Google Meet call.

## Quick start

From a clone of `meetstream-ai/labs`, run these commands at the repository root.

```sh
cd browser-playbook-recorder
npm ci
npm run build
node index.js --help
```

On Windows PowerShell:

```powershell
Set-Location browser-playbook-recorder
npm.cmd ci
npm.cmd run build
node index.js --help
```

Then open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the `extension` folder inside `browser-playbook-recorder/`.

## What it does

- **Record:** captures clicks, typing, page navigation, scrolling and a few keys (Enter, Tab, Escape and shortcuts) in one browser tab, and turns them into playbook steps you can edit, delete or reorder.
- **Preview:** replays the unsaved steps in a new tab of your own browser. Nothing is sent to MeetStream.
- **Save:** adds the playbook to an existing agent (backed up first, with **Restore last backup**) or creates a new agent from a template agent.
- **Save password to agent:** after the playbook is saved, review and separately approve storing an eligible captured password on the agent's Logins tab.
- **Run with Mia:** sends the agent to a Google Meet call as a bot and tells you what to ask her.

The Node.js CLI at `index.js` converts a Chrome DevTools Recorder export into a playbook, replays it in Chrome, and saves or restores it.

## Prerequisites

- Node.js 22.12 or newer to install, build and run the tests (Puppeteer 26 needs it)
- Chrome 116 or newer
- A MeetStream API key from [app.meetstream.ai](https://app.meetstream.ai/api-key)
- A MIA agent on your account to save to or copy from

`npm install` also downloads a copy of Chrome for the tests and the CLI. The extension does not need it.

## Setup

1. Install and build as above. `npm run build` copies the shared code in `src/core/` into `extension/core/`; run it again after any change to `src/core/`. `npm test` builds first on its own.
2. Load `extension/` unpacked in `chrome://extensions`.
3. Pin **Browser Playbook Recorder** from the puzzle icon in the Chrome toolbar, then click its icon to open the side panel.
4. In the side panel, click **Options**. Paste your MeetStream API key, click **Save key**, then click **Test key**. You should see "Connected. N agents found."

The extension keeps the key only in Chrome's local extension storage and does not read `.env`. **Options** > **Appearance** > **Orange highlight** (on by default) turns the orange focus ring on the extension's own buttons and fields on or off.

Updating from an older version removes retired presenting and AI fallback settings, saved credentials and their encrypted store, meeting listening state, and Send Mia records for Zoom and Teams. Check **Options** for the cleanup status. If cleanup cannot be verified, the extension retries in the background. Stored My Browser playbooks stay until you download them from the Record tab notice and remove them, or delete them without downloading.

## Environment variables

The CLI reads these from `.env` (copy `.env.example`) or the shell; the tests read `PUPPETEER_EXECUTABLE_PATH` from the shell only.

| Variable | Required | Meaning |
| --- | --- | --- |
| `MEETSTREAM_API_KEY` | for CLI `save` and `restore` | API key, sent as `Authorization: Token <key>`. |
| `PLAYBOOK_LOGIN_<NAME>_USERNAME`, `PLAYBOOK_LOGIN_<NAME>_PASSWORD` | for CLI `check` with a sign-in | Credentials for the login step that `convert --login` added, for example `PLAYBOOK_LOGIN_EXAMPLE_LOGIN_USERNAME` for `example-login`. `check` takes no `--login`. |
| `PUPPETEER_EXECUTABLE_PATH` | no | Path to an installed Chrome for the tests and `check`. |

## Run

The side panel has two tabs, **Run a playbook** and **Record a playbook**. Your selections and recording draft stay when you switch.

### Record

1. Open the web page where the playbook should start.
2. Select **Record a playbook**, then click **Record**.
3. Use that tab to record the playbook steps. Click, type, scroll and move between pages as needed. Only the tab where you clicked **Record** is recorded; while another tab is in front, the panel says "Only the recorded tab is captured. Go back to it to keep recording."
4. Click **Stop**, or **Discard recording** to throw it away.
5. Review **Playbook steps**.

### Preview

Click **Preview** to replay the unsaved steps in a new tab. Progress shows under the button and **Stop preview** ends it. If it pauses at a sign-in page, sign in yourself and click **Continue**. To watch each step, set **Preview pause between steps (seconds)** (0 to 10, default 0) first; it slows down Preview only.

A click on a video timeline (recorded as a time such as "0:39") jumps the video to that time. Chrome does not let a replayed click start playback with sound or enter fullscreen, so **Pause** with nothing playing and **Exit fullscreen** outside fullscreen count as done.

### Save

1. Under **Save a playbook**, enter a **Playbook name**: lowercase letters, digits, `-` and `_`, up to 40 characters, starting with a letter or digit. Mia starts a playbook by typing `run <name>` in the meeting chat, so keep it short.
2. Check the **Description**. Mia reads it to decide when to run the playbook. **Redraft** writes a fresh draft.
3. Choose a **Save destination** (shown from the start, so you can pick it before you record): **Save as NEW agent** (the default) copies a template agent's settings into a new agent with this playbook; **Add to existing agent** adds it to an agent you choose after backing the agent up.
4. Confirm the dialog. One agent holds up to 20 playbooks, and each playbook holds 1 to 50 steps.

Saving under the same name to the same agent shows **Replace playbook on agent**, and **Restore last backup** undoes it. If the dialog lists tools, those tools are copied without their saved credentials; re-enter them in the MeetStream dashboard. If a page script opened a new tab whose page is unknown, the click is kept with the warning "This link opened a new tab. MIA's browser has one tab; re-record it so it opens in the same tab."

**Writing good playbooks:** keep each playbook to one topic and a few steps, and name it after the topic, for example `pricing`. Write the **Description** as when to run it, for example "Run when someone asks about pricing: opens Pricing and clicks Compare plans." Mia runs a playbook's steps back to back. To give people time to look, add Wait steps above the step list: set **Seconds** (whole seconds, 1 to 10), choose **One step** or **After every step**, and click **Add Wait**. Mia pauses there without speaking. **After every step** puts a wait between each pair of steps that do not already have one, and adds nothing if that would pass 50 steps. Reorder steps by dragging a step's handle, or with **Move up** and **Move down**. The panel no longer adds Say steps; saved playbooks that have them keep working.

Saving a playbook or setting up the agent for MIA's browser also removes the instructions earlier versions added to the agent's system prompt (for your own browser, and for pacing and recovery). The rest of the prompt stays the same, and the confirmation says so.

### Save password to agent

If you signed in while recording, a **Sign-in detected** card names the site and picks the Login: an existing login on the agent whose allowed domains include that site, otherwise **New login…** with a name taken from the site. The dropdown stays, so you can choose another login or **No login**. After the playbook is saved, **Save recorded password?** lets you approve password storage for an eligible new login. MeetStream stores passwords by login name. Confirm only if saving under that name is safe for every agent that uses it. After approval, the extension opens the agent's Logins tab and fills the password in.

| Message | What it means |
| --- | --- |
| Password saved to the agent. | Done. |
| Filled in. Click Save password on the Logins tab. | Click **Save password** yourself. |
| Filled in, but the save could not be confirmed. Check the Logins tab. | If the login card does not show the password as saved, click **Save password**. |
| Type the password on the Logins tab. | The fields could not be filled. Type the password and click **Save password**. |

The panel offers **Open Logins tab to save password for <name>** for manual entry if you cancel password approval, the capture is missing or expired, the login name is in use, or the extension cannot check whether another agent uses it.

### Run with Mia in Google Meet

Click **Run a playbook** and follow the five steps. Finished steps collapse to one line with **Change**.

1. **Agent:** choose the agent. **Refresh agents** reloads the list and keeps your choices when they still exist. If an older version set the agent up to run playbooks in your own browser, click **Set up agent for MIA's browser** and confirm.
2. **Playbook:** choose a saved playbook. "Starts at" shows the page it opens first; **Edit**, **Start website** and **Save website** change only that page, after a confirmation.
3. **Meeting:** the open Google Meet tab is picked up, or paste the meeting link. If several meetings are open, paste the link for yours.
4. **Bring Mia in:** click **Send Mia to the meeting**, confirm the agent and meeting link, and admit her from the lobby. The panel checks every few seconds until she is in; **Refresh status** checks now. If she is already in the call, click **Mia is already here**.
5. **Ask Mia:** the panel shows what to say. Ask her in the call to run the playbook.

### CLI

Export a recording from Chrome DevTools (**More tools → Recorder → Export → JSON file**), then:

| Command | What it does |
| --- | --- |
| `node src/cli.js convert recording.json --name onboarding --description "Customer onboarding" --out onboarding.json` | Convert and write a per-step report. |
| `node src/cli.js check onboarding.json --headed` | Replay the playbook in Chrome. |
| `node src/cli.js save onboarding.json --agent YOUR_AGENT_CONFIG_ID` | Back up the agent, add the playbook, and verify it. |
| `node src/cli.js restore backups/YOUR_AGENT_CONFIG_ID-TIMESTAMP.json` | Restore a backup. |

Try it on the sample: `node src/cli.js convert examples/recorder.json --name demo --description "demo flow"`. `convert` never overwrites a file; pick a new `--out` name to convert again. The Recorder export can contain raw passwords, so treat it as sensitive. For a sign-in, create a login on the agent's Logins tab and pass its name to `convert` with `--login example-login`. The export must contain consecutive username and password changes immediately followed by a sign-in click or Enter. `check` then reads that login's credentials from the environment. `npm start -- --help` lists the CLI commands.

## How it works

The content script captures events in the recorded tab, the service worker turns them into steps and runs Preview, and the side panel converts the steps with the same code as the CLI (`src/core/`) before saving one-tab playbooks to the agent. Every call uses `Authorization: Token <key>`:

| Action | Endpoint |
| --- | --- |
| **Test key**, agent lists and save checks; CLI `save` backup and verify | [`GET /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#get-apiv1mia) |
| **Save as NEW agent** | [`POST /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#post-apiv1mia) |
| **Add to existing agent**, **Restore last backup**, **Save website**, agent setup; CLI `save` and `restore` | [`PUT /api/v1/mia`](https://docs.meetstream.ai/guides/mia/mia-api-guide#put-apiv1mia) |
| **Send Mia to the meeting**, with `meeting_link`, `agent_config_id`, `audio_required: false` and `video_required: false` | [`POST /api/v1/bots/create_bot`](https://docs.meetstream.ai/api-reference) |
| Checking whether Mia is in the call | [`GET /api/v1/bots/{bot_id}/status`](https://docs.meetstream.ai/api-reference) |

Mia runs the playbook in her cloud browser and shares it with MeetStream's screen tool. See [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents).

What it saves blank: passwords, one-time codes, PINs and card codes, when the recorder recognises the field from its type, name, label or autocomplete hint. Other fields keep typed values, so review a recording for secrets before saving. A sign-in password is held in Chrome's memory for at most 10 minutes for the Logins tab and never enters the recording.

| Permission | Why |
| --- | --- |
| `storage` | The API key, settings, agent backups, the recording draft and Preview state. |
| `scripting` | Injects the recorder into the recorded tab, runs Preview steps, and fills the password on the agent's Logins tab. |
| `webNavigation` | Follows page loads and frames while recording and during Preview. |
| `sidePanel` | Shows the side panel. |
| `alarms` | Clears a captured sign-in password after 10 minutes and retries incomplete retired-data cleanup. |
| `downloads` | Saves the legacy playbook JSON and checks when the download completes before offering **Remove**. |
| Host access to all sites | Record and preview on any website, read tab addresses to find the Google Meet tab and keep Preview out of meeting tabs, and reach the MeetStream API. |

Project layout: `extension/` the extension (developer notes in [extension/README.md](extension/README.md)), `src/core/` shared conversion, validation and playbook merge code, `src/` the CLI, Chrome replay and API client, `tests/` and `extension/tests/` offline tests, `fixtures/` and `examples/` sample recordings.

Tests are offline: `node:test` with Puppeteer driving a real Chrome against local pages and mocked API responses. The browser tests look for Chrome in `PUPPETEER_EXECUTABLE_PATH`, then Puppeteer's download, then the normal install location; without Chrome they skip locally and fail in CI. On Windows PowerShell use `npm.cmd install` and `npm.cmd test`.

## Limitations

- **One tab.** MIA's browser has one tab, so only the tab where you clicked **Record** is recorded. A link that opens a new tab (`target="_blank"`, Ctrl-click, Command-click or middle-click) is saved as opening its page in the same tab.
- **Google Meet only.** MeetStream's screen tool supports only Google Meet, so a Zoom or Teams link shows "MIA's browser joins Google Meet only."
- Asking Mia by voice is untested.
- Replay does not pause for one-time codes. Those steps are skipped, so enter the code yourself.
- `#code=` values in a URL fragment are not removed from recorded URLs.
- Controls inside closed shadow roots, menu items that appear only on hover (other than links), content that loads only on scroll, and CAPTCHA pages cannot be replayed; those steps fail with a message that says why. A click on a hover-menu link found only by position is saved as **Open page** with that link's address.
- A replayed click cannot start a video with sound or enter fullscreen, because Chrome requires a real click for both.
- Works only inside HTTP and HTTPS pages, not on the desktop or in other apps.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "MeetStream POST failed (HTTP 4xx): <reason>" | The reason is MeetStream's own message. For 401 or 403, check the key in **Options** and click **Test key**. For 400, fix what the reason names, or try another template agent. |
| **Test key** shows "Connected. 0 agents found." | The key works, but the account has no agents. Create one in the MeetStream dashboard first; **Save as NEW agent** needs one to copy. |
| `npm install` warns about an unsupported engine, or the tests fail to start | Use Node.js 22.12 or newer. |
| Stop shows "could not attach" | The page was still loading, or Chrome blocks extensions there (for example `chrome://` pages and the Chrome Web Store). Wait for the page to load, reload it, and record again. |
| "Open an HTTP or HTTPS page to start recording." | The tab next to the panel is a page Chrome blocks extensions on, such as `chrome://extensions` or the New Tab page. Switch to a website tab and click **Record**. |
| "Could not find … on this page" | Edit the step's **Target by** to visible text or a stable selector, or record it again. Use **Preview** to check before saving. |
| "Found …, but it stayed hidden" | The target appears only after a hover, an open menu or more scrolling. Add a click that opens the menu first, or record the step again. |
| "Found …, but it stayed disabled" | The page needs something done first, such as filling a required field. |
| A second tab was not recorded | Recording follows only the tab where you clicked **Record**. Record the playbook steps in that tab. |
| A site ignores clicks during Preview | Some sites ignore clicks that a script makes. Edit or delete that step, or try it with Mia in her browser. |
| The playbook name is rejected | Use 1 to 40 lowercase letters, digits, `-` or `_`, starting with a letter or digit, for example `billing-demo`. |
| "Filled in, but the save could not be confirmed" | Open the agent's Logins tab. If the login does not show a saved password, click **Save password**. |
| Preview is refused in a meeting tab | Switch to a website tab. Preview never runs inside a Google Meet, Zoom or Teams meeting tab. |
| The Record tab says playbooks from an earlier version can't run in MIA's browser | Click **Download playbooks (JSON)** to save them as a file. The extension uses Chrome's `downloads` permission to offer **Remove** once the download completes. A cancelled or interrupted download keeps the playbooks so you can try again. Review the JSON before sharing it and store it securely. Older playbook steps may contain credentials entered in fields the recorder did not recognize as sensitive. |
| Something broke after you updated the code | Run `npm run build`, click the reload icon on the extension in `chrome://extensions`, and reload your open tabs. |

## Related

- [What is MIA](https://docs.meetstream.ai/guides/mia/what-is-mia)
- [MIA API guide](https://docs.meetstream.ai/guides/mia/mia-api-guide)
- [MeetStream screen tools](https://docs.meetstream.ai/guides/features/mia-screen-sharing-and-custom-agents)
- [Chrome Recorder export](https://developer.chrome.com/docs/devtools/recorder/reference/#export-a-user-flow)
- Sibling template: [mia-agent-crud](../mia-agent-crud)

## License

MIT. See the [recorder's LICENSE](./LICENSE). The bundled Geist font uses the SIL Open Font License 1.1 ([license](extension/fonts/LICENSE)).
