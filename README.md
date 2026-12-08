# Keep Tabs Alive

A Chrome extension that keeps the websites you choose active, so their sessions do
not time out while you are away from the keyboard. You pick the tabs, it keeps
them live 24/7 while the browser is open.

Built for Chrome (or Edge) on Windows. Nothing is sent anywhere: it only touches
the sites you add, from your own browser.

## What is in the folder

| File | What it does |
| --- | --- |
| `KeepTabsAlive/manifest.json` | Manifest V3 definition |
| `KeepTabsAlive/background.js` | The clock. One alarm every 30 seconds drives everything |
| `KeepTabsAlive/keeper.js` | Content script. Does the ping, activity simulation, silent audio. Inert on any site you have not added |
| `KeepTabsAlive/patch-main.js` | Page-world script. Makes a watched page report itself as visible and focused |
| `KeepTabsAlive/popup.html` `popup.css` `popup.js` | The control panel you add and watch sites from |
| `KeepTabsAlive/shared.js` | Helpers shared by the worker and the panel |
| `KeepTabsAlive/icons/` | Toolbar and store icons, in Leeds red and teal |
| `Start-Chrome.ps1` / `.cmd` | Starts Chrome with the flags that stop background tab throttling |
| `dev/Serve-Preview.cmd` | Shows the panel in any browser with fake data, at `http://localhost:8765/dev/preview.html`. Nothing is installed |
| `dev/tests.html` `tests.js` `chrome-mock.js` | The test suite. Runs in a browser against a stand-in for Chrome's extension APIs |
| `dev/Make-Icons.ps1` | Redraws the icons at every size |

## Install (about two minutes)

1. Double-click `Start-Chrome.cmd`. It closes Chrome and reopens it with the
   anti-throttling flags. (Skip this if you do not mind Chrome's default
   throttling; the extension still works, it just relies on the silent audio
   trick rather than the flags.)
2. Go to `chrome://extensions`
3. Switch on **Developer mode** (top right)
4. Click **Load unpacked** and choose the `KeepTabsAlive` folder
5. Pin the icon to the toolbar
6. Click the icon, add a site, done. The first tick lands within 30 seconds.

If Chrome shows "Disable developer mode extensions?" on startup, click **Keep**.
Extensions loaded unpacked stay loaded until you remove them.

> Chrome 137 removed the `--load-extension` flag from the branded builds, so the
> unpacked load in step 4 is the only route now. It is a one-off.

## Using it

- The three tiles at the top are the overview: how many sessions are live, how
  many need you, and how long until the next ping.
- **Add** in the panel takes a full URL, or just an address like
  `intranet.leeds.ac.uk`. The two teal buttons underneath, **This tab** and **All tabs**, do it for you.
  The interval next to **Add** is the one new sites start with.
- The thin bar on each site fills up as its next ping gets closer.
- **Two apps on one host** are kept as two separate entries, each with its own
  tab, status and settings. Add the first, then add the second:

  ```
  https://cms.example.com/corporate/jadu/
  https://cms.example.com/students/jadu/index.php
  ```

  The second is added as its own section (`/students/jadu`), and the first is
  narrowed from the whole host to its own section (`/corporate/jadu`) at the same
  moment. A file name on the end (`index.php`) is dropped, so every page in that
  folder counts. A tab belongs to the most specific entry that covers it: an
  exact page first, then the longest section, then a whole-site entry, which
  only gets what the sections do not claim.
- Each site has its own interval, from 30 seconds to 24 hours. **Ping now** tests
  it straight away; **Ping all now** does the lot.
- Each site shows one of these:

  | Status | Meaning |
  | --- | --- |
  | **Live** (teal) | The last ping was answered and looks like a signed-in session |
  | **Check sign-in** (amber) | The site answered, but with a 401/403, a redirect to another host or a sign-in page. You have probably been signed out |
  | **Failing** / **Stalled** (red) | No usable answer, or no ping has run for three intervals |
  | **Waiting** / **Paused** (grey) | Not pinged yet, or switched off |

  The toolbar badge shows the number of live sites, or a red `!` when any site
  needs attention. You also get a desktop notification when a site first looks
  signed out, or fails three pings in a row. Click it to jump to the tab.
- **Go to tab** switches to the site's tab, or opens one.
- **Options** on a site opens the rest:
  - **Name** and **Address**
  - **Covers**: the whole site, one section and below (for example `/courses`),
    or one exact page
  - **Ping URL** sends the request to a specific endpoint instead of the page, if
    the site has one (many enterprise apps have a heartbeat or "am I there"
    route). `/heartbeat` on its own means that path on the same site. GET, HEAD
    or POST.
  - **Reload tab** reloads the kept tab on a timer, for sites that only renew a
    session on a full page load. The tab you are looking at is never reloaded,
    but a background tab with a half-filled form would lose it, so leave this on
    "never" for those.
  - **Keep a tab open**, **Report as visible**, **Simulate activity** and
    **Nudge scroll** switch the individual techniques on and off.
- The two icons in the top bar open their own pages, so the main screen is just
  your sites. The arrow, or the same icon again, takes you back.
  - The **clock** is **Recent activity**: every ping, reopened tab and failure,
    newest first. It carries a dot when a site needs attention.
  - The **cog** is **Settings**, for the things that apply to every site:
    whether closed tabs are reopened, whether kept tabs go in a "Keep Alive" group,
    get pinned or are left as ordinary tabs, the silent audio, and
    notifications. **Export list** and **Import list**, the version and the
    link to Chrome's extension page are here too.
- **Remove this site** is under Options. If you did not mean it, **Undo** appears
  next to the message at the top for a few seconds.
- **Export list** and **Import list**, on the Settings page, move your list
  between machines. Import adds to the
  list and skips sites that are already on it. A password typed into an address
  (`https://name:password@site`) is stripped and never stored or exported.
- Removing the extension in `chrome://extensions` takes everything with it.

## How it keeps a session alive

The page scripts are loaded into every page, but they do nothing on a site you
have not added: no visibility change, no audio, no events. On the sites you have
added, four things happen on each tick, in this order:

1. **A tab has to be open.** Chrome discards background tabs to save memory, and a
   discarded tab cannot hold your session. The worker finds every tab matching a
   site, revives discarded ones, and reopens tabs that have gone away. If the tab
   it opened has been sent to a different address (a sign-in page, usually) it
   flags the site instead of opening more copies.
2. **The ping comes from inside the page**, not from the extension. That matters:
   a request made by the extension is cross-site, so a `SameSite=Lax` or `Strict`
   session cookie may not travel with it. A fetch from the page is same-site, so
   the real cookie goes. This is the part that actually keeps you logged in.
3. **The page is poked.** Synthetic mouse-move and key events fire and the page
   is told it has focus, so its own idle timers wake up. Some apps watch mouse
   and keyboard activity and drop you after a fixed period of nothing. It never
   clicks anything, and it is skipped while you are actually using the tab.
4. **The tab is marked audible** with a silent looping audio track. Chrome does
   not throttle timers in audible tabs and does not discard them. It is muted by
   gain, so you hear nothing. This is what makes it work 24/7 rather than only
   while the tab is visible.

Then the answer is judged. A 200 is not proof of a live session, so a 401 or
403, a redirect to another host, or a redirect to something that looks like a
sign-in page is reported as **Check sign-in** rather than as a success.

## Honest limits

- **Chrome has to be open.** The clock lives in Chrome. If the browser is closed,
  or the PC sleeps or shuts down, nothing pings. For 24/7, keep the machine awake
  while plugged in: `powercfg /change standby-timeout-ac 0` and
  `powercfg /change monitor-timeout-ac 0`. Put them back with
  `powercfg /change standby-timeout-ac 30`, and check what is set with
  `powercfg /query SCHEME_CURRENT`.
- **It cannot fix a session that the server kills for other reasons** (a password
  change, an admin revoking sessions, a hard 12-hour wall). Nothing client-side
  can.
- **It cannot log you in for you.** If the site drops you to a login page, the
  extension flags it as **Check sign-in** and notifies you, and that is all it
  can do. The detection is a best guess from status codes and redirects: a site
  that serves its login form at the same address with a 200 will still look
  live. If you keep getting dropped, the fix is on the site: a longer session
  length, a "remember me" option, or a proper keep-alive endpoint to use as the
  Ping URL.
- **Multi-factor and device-bound sessions** are not beaten. Those are there for a
  reason.
- **The ping is a GET of the page you are on**, unless you set a Ping URL. That is
  harmless on a normal page, but if a site puts an action in the address
  (`?action=approve`), add its home page instead, or set a Ping URL.
- **Some sites detect synthetic input** and ignore it. The audible tab and the real
  network request are the parts that carry the weight.
- **Watch out on shared or managed machines.** If your university monitors
  activity, keeping a tab live is visible activity. It is fine for your own
  account, but check your own organisation's rules before leaving things running
  overnight.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Status stays **Waiting** | Open `chrome://extensions`, click **service worker** next to Keep Tabs Alive, look for errors |
| Status goes **Failing** | The site blocked the request or is unreachable. The reason is on the line under the name. Check the site in a normal tab first |
| Status says **Check sign-in** but you are signed in | The site redirects or answers 403 as part of normal use. Point the Ping URL at a page that answers directly |
| Ping URL fails but the site is fine | Some endpoints need POST: change the method next to the Ping URL. One that needs a CSRF token cannot be used |
| "Chrome wants to show notifications" or none appear | Allow notifications for Chrome in Windows Settings, or switch them off under **Settings** in the panel |
| After updating the files, Chrome lists new permissions | Version 1.1 adds `scripting` (to reach tabs that were open before the extension loaded) and `notifications` |
| A tab keeps getting discarded | Chrome's Memory Saver. Add the site under "Always keep these sites active" at `chrome://settings/performance`, or launch with `Start-Chrome.cmd` |
| A tab in a collapsed tab group hangs or is never pinged in the tab | Chrome freezes the pages of a collapsed group. The extension no longer collapses its "Keep Alive" group, and opens up any collapsed group whose kept tab has been frozen (it says so in Recent activity). `chrome://discards` shows each tab's state if you want to check |
| Flags seem ignored | Chrome was still running in the background when it launched. Run `Start-Chrome.cmd -Force`, which ends leftover Chrome processes first |
| The audible-tab trick is not working | Chrome blocks audio without a user gesture. Launch with `Start-Chrome.cmd`, which passes `--autoplay-policy=no-user-gesture-required`. Without the flag, click or press a key on the page once and it unlocks |
| Nothing pings overnight | Windows sleep. See the powercfg commands above |

## Testing

Run `dev\Serve-Preview.cmd`, then open `http://localhost:8765/dev/tests.html`.
The page runs every test and ends with "All N tests passed" or a list of what
failed and why. Nothing is installed and no real site is contacted.

| Group | What it covers |
| --- | --- |
| shared | Address cleaning, intervals, matching, sign-out and stray-tab rules |
| worker | `background.js` run for real: pinging, reopening, discarded and frozen tabs, sign-in redirects, notifications, corrupt storage, races, who may send commands |
| page | `keeper.js` and `patch-main.js` run for real in a frame: inert on unlisted sites, visibility, audio, the fetch, no clicks, taking over after an extension reload |
| panel | `popup.js` driven through its buttons: add, edit, remove and undo, import, hostile text, the refresh not disturbing typing |

What the tests cannot show is how Chrome itself behaves: whether a given site
honours the ping, whether the silent audio really stops throttling on your
version, and the real permission prompts. Those need the extension loaded.

## Changing the behaviour

Everything is plain JavaScript in `KeepTabsAlive/`. After editing, open
`chrome://extensions` and click the refresh icon on the extension.

- `shared.js` holds `DEFAULTS`, including the default interval and the group name.
- `shared.js` also holds `signedOutReason`, the rules for what counts as a
  signed-out answer.
- `background.js` holds the heartbeat length (`HEARTBEAT_MINUTES`) and the other
  timings, as constants at the top.
- `keeper.js` holds what a ping does on the page.
- `popup.css` holds the colours, as variables at the top, with a dark set that
  follows your system theme. Leeds red and teal are already in.
- To work on the panel without reloading the extension each time, run
  `dev\Serve-Preview.cmd`. It serves the real `popup.html` and `popup.js` against
  fake data.
- `dev\Make-Icons.ps1` redraws the icons.
