# i-Pet Cyber Store 2096 lobby server

The small program every online player connects to. It handles player tags,
game codes, the public games list, chat (filtered), Ready/Start, and passes
game messages between players. The host player's game runs the match itself.

## Try it on your own PC (no internet needed)

1. Install **Node.js** (the "LTS" version) from https://nodejs.org
2. Open a terminal in this `server` folder (in File Explorer: click the
   address bar, type `cmd`, press Enter).
3. First time only: `npm install`
4. Start it: `npm start`
   You should see `i-Pet Cyber Store 2096 lobby listening on port 8080`.
5. In Godot: Debug > Customize Run Instances > Enable Multiple Instances,
   set it to 2, then press F5. Two game windows open. In each, press
   **Play online**: create a game in one, join with the code in the other.

Leave the terminal open while you play; close it (or Ctrl+C) to stop.

## Putting it on the internet

Use `setup_server.sh` on a fresh **Ubuntu 24.04** server (Oracle Cloud Always
Free in Johannesburg, or a cheap Johannesburg VPS). Upload the complete
deployment folder so the setup script has every server module and the website:

    scp -r -i <key> "server/Pet-i Game 2296 Server" ubuntu@<server-ip>:~
    ssh -i <key> ubuntu@<server-ip> 'cd "Pet-i Game 2296 Server" && bash setup_server.sh <duckdns-name>'

It installs Node.js and Caddy, keeps the server running (systemd service
`peti-lobby`), opens ports 80/443, and gets a free certificate, so the game
connects to `wss://<duckdns-name>.duckdns.org`. The same address serves the
website at `/`. Run it again (with a newer script and website folder) to
update the server. The cloud provider's own firewall must also allow TCP 80
and 443 in.
The website's live lobby badge reads the online player count from `/status`.

Player addresses (for sign-in limits, gift-code limits and kicks) come from the
last `X-Forwarded-For` entry when the request arrives from a proxy on the same
machine (Caddy here). If a host's proxy connects from another address, list it
in the `TRUSTED_PROXIES` environment variable (comma separated); otherwise every
player looks like that proxy.

Then put `wss://<duckdns-name>.duckdns.org` in `scripts/net.gd`
(`SERVER_URL`). The web build on an https page can only connect to `wss://`.

## Releases and auto-updates

The game updates itself through this same server. At launch `scripts/updater.gd`
downloads `/update.json`, compares the version numbers and, depending on the
player's Settings switches, either installs the newer build silently or asks
first. Installers are served from `/releases/<file>`.

1. Build the installer with Inno Setup (see `installer/`).
2. Publish it from the repo root:

       node server/tools/publish-update.js "export/installer/i-Pet-Cyber-Store-2096-Setup-1.10.10.exe" 1.10.10 "What changed"

   That copies it to `server/releases/iPetSetup-1.10.10.exe`, hashes it and
   writes `server/releases/stable.json`.
3. Copy `server/releases` into `server/Pet-i Game 2296 Server/releases`, then
   upload that complete deployment folder and rerun `setup_server.sh`.
   Installed games update on their next launch. The setup script copies the
   optional `releases/` folder and installs `updates.js`.

The manifest is written last, so a game never sees a version whose file has not
been uploaded yet. Extra options: `--channel=beta` writes `beta.json` (the game
asks for it with `updater/channel`), `--min=1.10.0` sets the oldest version
allowed, and `--mandatory` removes the Later button.

Keep `config/version` in `project.godot` and `MyAppVersion` in the installer
equal to the number you publish. The `sha256` in the manifest is checked before
the installer runs: that catches a broken or partial upload, not a compromised
server, so sign the installer when the game is sold.

## Admin accounts

An admin account opens the in-game admin panel without the admin password.
Admin rights follow the account's player ID, not its email (emails are not
confirmed, so an address could be registered by someone else first).

1. Register your own account (website or game) and sign in once from the game,
   so the account is linked to your game profile.
2. Open the admin panel with the admin password, press **Users**, find your
   account and press **Copy player ID** (24 letters and digits).
3. Add an environment variable to the GoDaddy app:
   `ADMIN_ACCOUNT_IDS=<that ID>` (several IDs: separate them with commas).
4. Restart or redeploy the app. Signed in with that account, the game's
   **Redeem a code** box shows **Open admin panel**.

Suspending the account, signing out or removing the ID takes the rights away.

**The admin password.** Set `ADMIN_CODE_HASH` to the sha256 of
`ipet-admin:<your password>` to keep a password of your own. Without it, the
built-in default password only works until `ADMIN_ACCOUNT_IDS` is set (just long
enough for step 2 above); after that the password route is off and your admin
account is the way in. The server log says which applies at start-up.

## Sprite editor (admins only)

`/admin/sprites.html` on the website is a sprite sheet editor: choose a PNG
(2 MB, 4096 × 4096 at most), drag boxes round each frame, name them and group
them into animations, or cut the picture into a grid. **Save to server** keeps
the sheet in the server's store (`s:<id>`), so it opens from any browser.
**Export Godot .tres** downloads a SpriteFrames file for an AnimatedSprite2D
(put the picture at the "Godot picture path" in the project); **Export JSON**
downloads the frame list.

Only a signed-in admin account (see Admin accounts) can open sheets; everyone
else gets "Sign in" or "Not an admin account". The routes are
`/api/admin/sprites`, `/api/admin/sprites/<id>` (GET, PUT, DELETE) and
`/api/admin/sprites/<id>/image`. Sheets saved here do not change the game until
the exported files are added to the project and a new version is released.

## Map editor and live maps (admins only)

`/admin/maps.html` on the website is a map editor. **+ New map** starts from a
copy of one of the 7 game maps (`map_templates/`) or a blank map. Draw rooms,
walls, angled walls and doorways; place props, squeeze gaps, vents, teleport
pads, the Sin Bin, rescue pad, start points, machine spots and CTF bases; add
currents, bots, shutters, decks, floods and deliveries. **Save draft** keeps it
on the server (`m:<id>`); **Publish** sends that version to players.

Games 1.15+ download published maps from `GET /maps` and `GET /maps/<id>.json`
when they start (and straight away when you publish), keep a copy and show
them on the Map tab. Online, a room can only pick a live map when every
player's game can load them, and a match starts only when everyone has the
same version. **Unpublish** takes a map away on the players' next start.

Every map is checked field by field before it is saved (`maps.js`): known
names only (floors, props, decor, skins, themes, music), numbers inside the
map, at most 400 props, and so on. Only admin accounts can use the editor.

## Email accounts and profile sync

The website and in-game Account page can create an account using an email
address, unique username, first name, surname, country, age and date of birth.
Email ownership is not confirmed during registration and no code is sent; users
should enter an address they can access for password recovery. New accounts
receive 250 bolts once. A website-created account links the existing local game
profile on the first sign-in from the updated game client. Registered gameplay
progress—including bolts, wardrobe, special items, challenges, badges and
stats—is stored on the server and synced when online. Device preferences
remain local.
Device preferences remain local.

The website's **Sign in** button uses the same email and password.
Players can view their saved profile there, choose **Remember me on this
device** for a 30-day protected session, or request a six-digit email
password-reset code. Without that option, the site uses a browser-session
cookie and the server expires the session after 12 hours. The site never
saves the password. Password-reset email is sent through the GoDaddy Node.js
Hosting email gateway at `127.0.0.1:2525`. The sender identity is selected by
the platform, so the app does not need SMTP credentials or a configured
`from` address. Set `ACCOUNT_SECRET` in the GoDaddy app's environment variables
to a strong value generated with `openssl rand -hex 32`; do not commit it.
Restart or redeploy the app after setting it.

This email gateway is available only inside GoDaddy Node.js Hosting. Local
development and the Ubuntu `setup_server.sh` deployment cannot send account
emails through it; those deployments need an email-gateway adapter available
on their own host. Account registration and sign-in require a secure `wss://`
connection outside localhost. Website account actions use HTTPS; game account
actions use WSS.

## Files

- `setup_server.sh`: installs the bundled server modules and website on Ubuntu.
- `lobby_server.js`: WebSocket lobby, game relay and HTTP site server.
- `accounts.js`: account registration, password authentication and profile sync.
- `store.js`: persistent MySQL or JSON-file storage.
- `social.js`, `codes.js`, `config.js`: online profile, gift-code and live-config handlers.
- `payments.js`: buying the Supporter Pack and bolt bundles in the game through Paystack (bundle sizes and prices, the
  Mystery Crate and the rule that keeps bought bolts out of betting are in Game settings). Needs `PAYSTACK_SECRET_KEY`
  (`sk_live_…`; with a `sk_test_…` key only admin accounts can buy) and the webhook URL
  `https://ipet2096.com/api/paystack/webhook` in Paystack. `SUPPORTER_PRICE_CENTS` changes the price (default 8999).
- `inbox.js`: admin messages: the in-game inbox, start-up popups, gift messages and the welcome message.
- `updates.js`: serves `/update.json` and the installers in `releases/`.
- `tools/publish-update.js`: hashes a built installer and writes the manifest.
- `filter.js`: chat/tag word filter and contact-info blocker. Add words to
  `BLOCKED` (lower case).
- `reports.log`: created when someone presses Report; each line has who
  reported whom and the last 15 chat messages from that room.

## Changing the message format

If you change what the game and server send each other, bump `PROTOCOL` in
both `lobby_server.js` and `scripts/net.gd`. Players on an old version then
get a clear "please update" message instead of strange bugs.
