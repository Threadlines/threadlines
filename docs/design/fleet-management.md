# Managing computers in Fleet

Fleet should answer "Can I update the Mac mini without losing the work on it?" from a phone, a browser or another desktop.

Fleet will manage Threadlines itself and coding agents on connected computers. Operating system updates and unrelated software stay outside Fleet.

## What T3 Code does

[T3 Code's update guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md) describes one sidebar action for the desktop app, connected servers and coding agents. It previews affected threads, skips offline and manual installs, and lets you retry individual failures. Mobile users can manage connected machines too. The guide covers T3 Code and agent software. It doesn't describe patching the operating system.

Its [RPC definitions](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/rpc.ts) separate downloading an update from committing a desktop restart. Its [server contracts](https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/server.ts) let a server report the outcome after it comes back. Both ideas fit Threadlines.

[T3 Code also lets users set preferences for routing new threads](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md). In Threadlines, first show which computers have the project and agent ready. Let the user pick where work goes.

## What the user sees

Open a computer from the map or search for it by name. Keep its name visible when you start a thread, open its terminals or move work. Put **New thread** and **Open terminals** beside the work list. Show the projects on that computer, which agents are signed in and which threads need an answer. If a project is missing, offer the existing project setup flow.

For example, a user on a train opens Fleet on their phone. Their laptop is about to go offline. They check that the Mac mini has the project and Codex, move the thread there and open the Mac mini's terminal to check the tests. They can close the laptop once the Mac mini confirms the move.

Keep the Fleet map and the threads that need attention. Put one line under the Fleet summary when updates are available. "Updates are available on 2 computers." **Review updates** opens a list grouped by computer. Count each computer once. Include a reason for each skipped computer. Keep connection problems in the existing connection controls.

On a computer's page, add **Software** near **Working now**. Show the installed Threadlines version, the agent programs on that computer and any updates the computer reports. Show when each check ran. A different client version alone tells us nothing about which release that computer should install.

| Example                                                   | What Fleet offers                                                                                                                                                           |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mac mini has a Codex update.                              | Show the version and ask "Update Codex on Mac mini?" Report the result here even if the user opens a thread elsewhere.                                                      |
| MacBook Pro has a Threadlines update and one busy thread. | Show the thread by name. Offer to leave it running or open the existing move dialog if the user can move it.                                                                |
| The build server runs in Docker.                          | Show the installed version and how to update the deployment. Leave the container under its operator's control.                                                              |
| A laptop went offline.                                    | Show when Fleet last saw it. Offer to reconnect. Never queue an install for its next sign-in.                                                                               |
| A computer appears through another computer's link.       | Offer to connect this app directly. The link lets agents collaborate and grants no maintenance rights.                                                                      |
| An iPhone has access to Mac mini.                         | The owner can see that sign-in under Mac mini, rename it or revoke its access there. The phone can control computers it has permission to use. It runs no server to update. |

Keep **Remove from this app**, **Unlink computers** and **Revoke device access** distinct. Name the affected computer and device in each confirmation. Use the existing owner controls for access changes. Never offer to remove the current sign-in from its own row.

### When one computer has both kinds of updates

Show Threadlines and each agent on separate rows. Let the user select either or both. Say which action needs a restart and name the computer in the confirmation.

If the user selects both on an idle Mac mini, download Threadlines first. Update the selected agents one at a time and verify each result. Keep Threadlines open if an agent fails. Offer to retry that agent or continue with the downloaded app update. Recheck work before restart, even if the computer was idle a minute ago.

After reconnecting, show the versions Mac mini actually reports. If Codex updated but Threadlines did not, keep the Codex result and offer to retry only Threadlines. If the phone loses contact, show the last confirmed step until Mac mini reports again.

## Build order

### Start with the computer page

Keep the [computer page](../../apps/web/src/components/fleet/FleetComputerView.tsx) as the destination for every action. Pass the computer ID into project selection and [Terminals](../../apps/web/src/components/terminals/TerminalsPage.tsx). Terminals already accepts an environment in the route. Only offer that shortcut when the computer has a project or a terminal tab. If the target disappears, show its connection state instead of selecting another computer. Never open a shell as a side effect of reviewing an update.

### 1. Update one agent on one computer

Start on a computer's page. Use the same connection checks as [Fleet source control](../../apps/web/src/components/fleet/FleetSourceControlGroup.tsx) and read the selected computer's [live providers](../../apps/web/src/hooks/useComputerServerSettings.ts). The map only lists agents with live work. An idle computer still needs updates.

- Count only confirmed agent updates at first. Show the host's reported server version separately. For desktop-managed SSH, explain that the [launching desktop selects the server package](../../packages/ssh/src/command.ts). Check the running version after the next launch. For other hosts without update support, point to their own installation method.
- Use the existing [candidate and grouping rules](../../apps/web/src/components/ProviderUpdateLaunchNotification.logic.ts). Group instances that share a program once per computer. Keep community agents separate and preserve the recipe digest. Show manual instructions when the host cannot update the program itself.
- Bind confirmation, dispatch and progress to the same environment ID and agent group. Recheck identity, connection, fresh configuration and candidate at confirmation. If any changed, ask the user to review again.
- Expose the existing `server.updateProvider` through the selected [environment API](../../apps/web/src/environmentApi.ts). The [settings runner](../../apps/web/src/components/settings/useProviderUpdateRunner.ts) uses the current backend, which can change. Never fall back to that backend. Keep the existing server permissions for agent updates.
- Track simultaneous runs separately. The current [progress store](../../apps/web/src/providerUpdateRunStore.ts) follows one computer. Use the target's update state through completion, even after the update disappears from the list of candidates. If contact drops, fetch fresh state before offering a retry. Never stop remote processes to clear an installer lock.

Add the Fleet summary from the same data. Reuse live snapshots. Opening Fleet should cause no package registry checks. Expose the existing owner device list and access controls on the owning computer's page.

### 2. Update Threadlines on a supported desktop

The [desktop updater](../../apps/desktop/src/updates/DesktopUpdates.ts) owns the release channel and the install. It stops its own server before it relaunches. A successful request or a closed connection cannot prove that the new version started.

**Fix recovery before enabling remote restarts.** Today, if the installer fails after the desktop closes its windows and stops the server, the error handlers reset flags. The [backend manager](../../apps/desktop/src/backend/DesktopBackendManager.ts) still considers the stop intentional. If the installer fails and the desktop process survives, restore the server and window once and report the failure. Handle both a thrown error and an updater error event. If the process exits and never relaunches, the user may need someone at the computer.

1. Let the owner allow a particular paired client to update Threadlines on that computer. Default to off. Tie permission to the authenticated pairing, revoke it on removal and check it on the host at every step. Keep [peer sessions](../../packages/contracts/src/auth.ts) outside this path. Never accept a command, installer URL or release channel from the client.
2. Only advertise desktop updates when the host's updater is enabled. Include the offered version on its current channel and the download state. Use a private, authenticated connection between the bundled server and desktop process. Support check, download, status and confirmed restart. Reject superseded offers.
3. Separate download from restart. Show the target's active work before asking to restart Threadlines. The existing [restart warning](../../apps/web/src/components/desktop/RestartWorkWarning.tsx) reads local state. The target server must check its own work across clients. Restarting stops terminal commands. Only some agent turns can continue after restart.
4. Open the [move dialog](../../apps/web/src/components/MoveThreadsDialog.tsx) with the computer about to restart as the source. The current "Move threads here" action on a remote computer's page moves work in the opposite direction. Check that the source supports moves and has an eligible outbound link. Wait for the destination to confirm arrival. A pending approval, a failed move or a terminal command still blocks restart. Never move work automatically. Ask again before restarting.
5. On confirmation, briefly prevent new work from starting on that host and recheck running agents, approvals, background tasks, transfers and terminals. Include scheduled and linked work. Refuse if busy or uncertain. Release the hold on failure or cancellation. Keep local restart controls in sync.
6. Save the request ID and expected version on the target before shutdown. Accept a duplicate request only once. On reconnect, verify the same computer, a fresh ready signal and the running version. If it never returns, say "Couldn't confirm the update" and offer recovery steps. Keep the result available to a phone that was asleep.

### 3. Update idle computers together

Preview the exact machines and versions. Let the user deselect any. Skip busy, offline, unsupported and unauthorized computers. Update one computer at a time, with the computer hosting the current session last. Stop on an unconfirmed restart. A retry targets only the failed item. Offer **Update when idle** later as a separate, cancelable request with an expiry, a named release and another permission check at execution.

## Checks before release

- Connect two computers with identically named agents. Start an update on one, switch computers during confirmation and again during progress. Verify only the named computer receives the request. Repeat from a phone.
- Simulate an old host, stale snapshots, a changed recipe, a locked installer and a disconnect after dispatch. Verify the UI never reports success from a missing candidate or sends a second install on reconnect.
- Revoke the client's permission after download. Try a peer session and a newly paired device. Verify none can restart the app.
- Select both update types on one machine. Fail an agent update, then retry it. Verify Threadlines stays open until the agent finishes and the user confirms the restart. Verify a failed app update never reruns a successful agent update.
- Start a terminal command or scheduled turn from another client during confirmation. Verify the host refuses to restart. Repeat with a move waiting for approval.
- Test a packaged desktop with isolated data. Close the controlling tab during restart, then reconnect on another authorized device. Test a successful upgrade, both installer failure paths, the old version returning and a host that never returns. Verify recovery starts only one backend.
