# Changelog

## Unreleased

- **Add Wait** adds a `wait` step (whole seconds 1 to 10) that pauses between steps without speaking, as one step or after every step (skipping gaps that already have a wait, and never past 50 steps). Step tiles can be dragged by their handle to reorder them. Preview and `playbook check` pause for it, and Stop ends the pause at once. Wait-for-target cards are now titled **Wait for**.
- MeetStream now rejects unknown playbook and step keys. Saving drops old keys such as `step_delay_ms` and step `delay_ms`/`wait_ms` from the agent's other playbooks instead of re-sending them (MIA ignored them, so behaviour does not change), and the validator rejects them in new playbooks. **Set up agent for MIA's browser**, save rollbacks and **Restore last backup** (and the CLI rollback and restore) also write the agent without them.

- **Run from a meeting** (was **Run from Google Meet**) also works with Zoom and Microsoft Teams meetings in their browser clients. The panel names the detected platform, and its target line and send confirmation hide meeting passcodes. Zoom and Teams tabs are never used as the demo tab. MIA's browser stays Google Meet only.

- Manual My Browser runs can opt in to **AI fallback** using their own key and model for Claude, OpenAI, Gemini, or Grok. A replacement for a missing target is used automatically, with confirmation before potentially destructive actions.
- **Run from Google Meet** keeps checking Mia’s status after she joins. When she leaves or is removed, **Bring Mia in** becomes available again.
- **Remember passwords in this browser** is an opt-in encrypted vault for My Browser sign-ins, restricted to each login's allowed domains. Turning it off clears the vault and its encryption key.
- A preview paused for sign-in now shows **Continue** on the Record tab.
- The Record panel explains how Say steps pace MIA's browser, and Presenting options clarifies that its pacing applies only to My Browser. Discard resets the save destination to **Save as NEW agent**.
- **Add a Say step before each page** paces a playbook in MIA's browser, which has no timed pause. Saving under an existing name on the same agent replaces that playbook after confirmation.
- A multi-tab recording can be saved to an agent as one tab, so MIA's browser can run it: new tabs open in place and switching back reopens that tab's page. **Save to My Browser (keeps tabs)** stays the default.
- Multi-tab playbooks: links opened in a new tab join the recording, closing a tab is recorded, and My Browser replays them in fresh tabs. **Refresh agents** reloads the Run lists.
- Mia can run My Browser (multi-tab) playbooks from Google Meet. **Set up agent for my browser** lists them for Mia; share the whole window so participants see every tab.
- **Run from Google Meet** is a guided flow: one step open at a time, finished steps collapse with **Change**, Mia's admission is checked automatically, and **Mia is already here** skips sending.
- **Preview** replays an unsaved draft. **Save as NEW agent** is offered before recording. The Meet flow is four numbered steps under **Run from Meet in**.
- Replay reaches controls in open shadow roots and embedded frames, keeps new-tab links in the playbook replay tab, matches text split across elements, seeks video timelines, and treats **Pause** and **Exit fullscreen** as done when there is nothing to pause or exit.
- A timed-out step says why: still loading, not found, hidden, disabled or not accepted.
- The orange focus outline is an **Options** setting, off by default. New logo.

- The README is a step-by-step setup and usage guide with a troubleshooting table. Bug reports and feature requests use GitHub issue forms.
- The side panel shows playbook progress, clearer status messages, and hints for disabled Run and Save actions. Save fields appear once a recording exists.
- My browser runs can pause between steps, highlight click and typing targets, and type at a readable pace.
- Playbook highlights follow moving targets, and invalid CSS selectors are named in the failure status.

- The panel, Options page, and dialog use a dark theme regardless of system preference. The extension bundles the Geist font.
- Run a saved playbook in the active browser tab, with progress, Stop, and a prompt for manual sign-in.
- Listen for playbook commands in Google Meet chat and run saved playbooks in a chosen browser tab.
- Browser replay allows up to 15 seconds for click and type targets and for wait steps without a custom timeout.
- Browser Playbook Recorder records browser actions, converts them to a MIA playbook, and saves it as a new agent or appends it to an existing one, with backup and restore.
- Login steps with save-once passwords and a dashboard prefill helper.
- CLI converter: `convert`, `check`, `save` and `restore` for Chrome DevTools Recorder exports.
- The recorder handles repeated button text, late-loading content and client-side routing, and warns when an agent's model may not be able to see images.
- Replay handles form submissions, redirect chains and focus-only text field clicks, and Logins prefill fills only the selected card's username and password.
- Offline tests.
