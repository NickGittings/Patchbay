# Notifications

| What the user sees today | Where | Decision | Setting (default) |
|---|---|---|---|
| Agent asks a question or wants approval | pop-up, drawer, desktop | Keep | `needsInput` (on) |
| Auto waits on the user, asks to merge, or offers a usage wake | pop-up, drawer, desktop | Keep | `needsInput` (on) |
| Lead's "Confirm merge in Chat" | pop-up, drawer | Keep, add desktop | `needsInput` (on) |
| Run & test proposal waiting for review; saved chat history blocking a lead request | pop-up, drawer | Keep, add desktop | `needsInput` (on) |
| Auto run failed | pop-up, drawer, desktop | Keep | `autoRuns` (on) |
| Auto run finished | not sent today | Add | `autoRuns` (on) |
| Merge landed | not sent today | Add | `merged` (on) |
| Individual agent finished | pop-up, drawer, desktop | Optional | `finished` (off) |
| Individual agent failed | pop-up, drawer, desktop | Optional | `failed` (off) |
| Usage limit thresholds, automatic provider switches | pop-up, drawer, desktop | Optional | `usageLimits` (off) |
| Team resumed after a restart, lead closed an agent, worktree cleanup result | pop-up, drawer, some desktop | Optional | `teamUpdates` (off) |
| Confirmations: "Started", "Added 3 components", "Map arranged", "Settings exported" | pop-up, drawer | Optional | `confirmations` (off) |
| Error or warning after something the user did, or a message carrying a button such as Undo | pop-up, drawer | Keep | `actionProblems` (on) |
| Agent working in an unfinished Auto run finished | already suppressed | Drop, never sent | none |
| Release notice in the footer | footer only | Keep; it has its own setting in Updates | unchanged |
| Settings test notification | desktop | Keep; sent on request | none |

`actionProblems` is the one addition to the agreed defaults. These messages answer the user's own click; with them off, a failed save or launch would show nothing. The user can still turn it off. Mention this in the final report.

Messages to the Chat lead:

| Message | Decision |
|---|---|
| Sub-builder report, code result, quick task result | Keep |
| Outcome of a stage or Auto run the lead started or follows | Keep |
| Information request failed | Keep |
| Agent the user started finished ("Existing agent … reached a ready prompt") | Keep, still passive when announced |
| **Agent inside an Auto run finished** | **Drop** |
| Launch notes, cleanup notes, handoff and contract messages | Keep, passive as today |


Use `notifyUser` for standalone alerts and `setMessage` for action feedback. Add a type to NotificationSettings, defaults, validation and NotificationsPanel together. Legacy settings without merged retain explicit opt-outs. Closing a card removes its drawer entry. Timed expiry keeps history.

Each workspace window follows the sessions and Auto runs it owns. Auto pauses use the pause timestamp for wake offers. All wake offers use needsInput, including outside Auto. Automatic resumption uses usageLimits. Git-confirmed Patchbay merges alert once, combined with Auto completion when enabled.
