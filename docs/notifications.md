# App icon badge and notifications

The installed app (Add to Dock, Install app, Add to Home Screen) shows a count
on its icon of things waiting on you, and each device can opt in to
notifications from the account menu (**Notifications**).

## What the count includes

One number, shown on the app icon, as `(n)` in the tab title, on the Inbox
item in the sidebar and mobile tabs, and as the dot on the Show inbox button:

- each open decision card (orchestrator chats, and decision-card session chats),
- plus each chat in **Blocked** or **Needs you** in the inbox, unless that
  chat's own cards already count it.

Archived chats don't count, and neither do managed workers while their
orchestrator is handling them. The rule lives in `waitingCount()` in
`lib/inbox-state.ts`, next to the inbox's own section rules, so the badge and
the inbox can't disagree. It updates live from the inbox stream as cards are
filed and answered and as chats block or are read. An installed app window
keeps its inbox stream open while hidden so the badge stays current.

## Where the badge shows

The app uses the Badging API (`navigator.setAppBadge`), feature-detected.

| Where | Count on the icon | Needs notification permission |
|---|---|---|
| Installed app, Chrome or Edge on macOS and Windows | Yes | No |
| Installed app, Chrome on Linux | No (no OS badge API) | n/a |
| Safari web app (Add to Dock, macOS Sonoma or later) | Yes | Yes, badges follow the app's Notifications setting |
| iOS / iPadOS Home Screen app (16.4 or later) | Yes | Yes; the count is kept but shows only after notifications are allowed |
| Chrome on Android, installed | No Badging API; Android shows a dot while a notification is unread | Yes (the dot comes from a notification) |
| Browser tab | No; the tab title shows `(n)` | No |
| Firefox | No Badging API | n/a |

On iOS and Safari, turning **Notifications** on once grants the permission;
the badge keeps working if you turn notifications off again in the app.

## Notifications while the app is open

With **Notifications** on, one open tab per browser (elected with Web Locks)
raises a notification for a new reply, a new decision card (chat title and
the card's title), and a chat that becomes blocked ("Needs you"). Nothing
shows while you're using the app in that browser (a focused tab with input in
the last two minutes). Clicking a notification opens that chat.

## Notifications when the app is closed (Web Push)

Experimental, behind the `notifications.push` feature flag (Settings →
Features). With the flag on and VAPID keys set, a device that turns on
**Notifications** also subscribes to Web Push, and the server sends a push
when:

- a decision card is filed (chat title, then `Decision: <card title>`),
- a chat enters **Blocked** (chat title, then `Needs you`),
- a session chat (Claude Code, Codex, and the other harnesses) gets a reply
  that waits on you, i.e. enters **Needs you**.

Plain chat replies don't push; the open app's notifier covers them. Pushes
carry no message text. A chat title shows only when you typed it (a rename)
or the smart-titles pass wrote it; a title that is just the start of your
first prompt is replaced by the app name ("A chat needs you"). Decision card
titles always show. Each push also carries the waiting count,
and the service worker sets the app icon badge from it, so the badge moves
with the app closed. Pushes only go out for new things: answering a card on
another device doesn't lower a closed app's badge until it next opens or
gets a push.

No push goes out while you're using the app on any device: every open tab
reports, under its own id, the same presence the in-tab notifier uses
(focused, with input in the last two minutes), and reports itself away as
soon as it is hidden, backgrounded, or closed. The server remembers at most
32 tabs per person, dropping the one it heard from least recently. On a device with a push subscription, the open app leaves
decision cards, blocked chats, and session replies to the push, and the two
use the same notification tags, so you never get both.

Subscriptions are stored per user and device (`push_subscriptions`), made and
dropped with the Notifications toggle and on sign-out. Sign-out unsubscribes
the browser, and the logout route also drops the row named by this browser's
`agents_push_device` cookie, so the next person on that browser never gets
the last one's pushes. That cookie is `SameSite=Strict`: a link to the logout
route from another site doesn't carry it, so it can't drop the subscription. A subscription moves to another account only when the
request carries the same keys, which only the browser holding it has; knowing
an endpoint is not enough (409). The server only sends to the browsers' push
services (FCM, Mozilla, Apple, Windows) on the default HTTPS port.

A push service answering 404 or 410 drops the subscription at once. Any
other failure backs that subscription off: it's skipped until a wait that
starts at a minute and doubles with each failure in a row, up to six hours
(or the service's `Retry-After`, when longer); a delivery clears it. 401 and
403 mean it refused our VAPID credentials, which after a key change or a
config slip happens to every device at once, so those drop a subscription
only after it has kept failing for 30 days; any delivery resets the clock.
Devices whose subscription was made with an old key replace it the next time
they open the app. While anyone has a subscription, the server listens
to inbox changes, which keeps the session watcher polling herdr even with no
browser open.

### Setup

Generate one VAPID key pair per install and keep the private key secret:

```bash
npx web-push generate-vapid-keys
```

Then set, in the app's environment:

| Variable | Value |
|---|---|
| `STRANGER_AGENTS_VAPID_PUBLIC_KEY` | The public key (URL-safe base64). |
| `STRANGER_AGENTS_VAPID_PRIVATE_KEY` | The private key. |
| `STRANGER_AGENTS_VAPID_SUBJECT` | A contact for the push services: `mailto:you@example.com` or an `https://` URL. |

Restart the app and turn the flag on. Without all three, push is off: the
Notifications toggle still works while the app is open, its hint reads
"On, app open", and Settings → General says push isn't set up. Changing the
keys invalidates every device's subscription; each device subscribes again
the next time it opens the app with Notifications on.

On iPhone and iPad, Web Push only works in a Home Screen app (iOS 16.4 or
later), and the Notifications toggle has to be turned on from inside it.
