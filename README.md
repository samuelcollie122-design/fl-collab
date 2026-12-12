# FL Collab

A "pass the project" companion app for FL Studio. One person has a song at a time.
They edit it in FL, every save is uploaded automatically, and when they're done they
**Pass** it to a friend, who gets the latest version with one click.

Features: project passing and version history, MP3 previews with a player, timestamped comments,
a plugin check (who's missing which VSTs), Go Live streaming with the Stream Out plugin and chat,
and a follow-along panel that shows a friend's tempo, position and step sequencer live.

FL Collab is an independent project. It is not made by or affiliated with Image-Line, the makers of FL Studio.

## Install (Windows)

1. Download **FL-Collab-Setup-x.y.z.exe** from the [Releases page](../../releases/latest).
2. Run it. Windows may say *"Windows protected your PC"* because the installer isn't code-signed:
   click **More info → Run anyway**.
3. On **Choose what to install**, keep **Stream Out plugin** ticked if you want to stream FL's sound
   when you Go Live. It goes into `C:\Program Files\Common Files\VST3`; in FL, open
   **Options → Manage plugins** and click **Find plugins** once.
4. Open FL Collab and enter your name.
   - **If you're the host** (one person per group): tick **Host the server on this PC**, click
     **Make one** for a group key, then **Start server & connect**. Click **Copy invite** in the
     "You're hosting" box and paste it to your friends.
   - **Everyone else:** enter the server address and group key from the host's invite.

Optional: for follow-along, also install **loopMIDI** (free, from tobias-erichsen.de), then click
**🎛 FL link** in FL Collab.

Uninstalling (Windows Settings → Apps) removes the app and the plugin. Your projects folder is kept.

### Hosting

The host's PC stores everyone's songs (in `Documents\FL Collab Server`; back this folder up) and
friends can only connect while FL Collab is open there. The first time, Windows may ask whether to
allow FL Collab on networks: click **Allow**.

The "You're hosting" box lists the addresses friends can use. A home-network address (192.168…)
only works for friends on the same Wi-Fi. For friends anywhere else, the easiest free option is
**Tailscale**: the host and each friend install it and join the same tailnet, and a Tailscale address
(100.…) appears in the box. Copy the invite for that one.

The sections below are for running the server on its own (for example on an always-on PC or a
cloud server) and for developers.

## What's here

| Folder | What it is |
|---|---|
| `server/` | Small sync server. Stores projects, who has each one, and every version. One person in the group runs it. |
| `app/` | The desktop app (Electron). Everyone in the group runs this. |
| `native/` | C++ parts: the **Stream Out** VST3 plugin, `flcapture` (records only FL Studio's audio) and `flmidi` (the "FL Collab" MIDI port for follow-along). |
| `app/fl-script/` | The FL Studio script for follow-along. The app installs it for you. |
| `test/` | Automated end-to-end test (two fake users passing a project around). |

## 1. Run the server on its own (optional)

Only needed if you don't want to host from the app. Needs Node.js. From the `fl-collab` folder, in PowerShell:

```powershell
cd server
npm install
$env:GROUP_KEY = "pick-a-long-secret"; npm start
```

It listens on port 8787 and keeps its data in `server/data/`. Back that folder up:
it holds every version of every song.

Options (environment variables): `PORT`, `DATA_DIR`, `MAX_UPLOAD_MB` (default 512),
`MAX_PREVIEW_MB` (default 100).

### Letting friends reach it

Your friends' apps need to reach the server over the internet. The easiest free way
is **Tailscale**: everyone installs it and joins your tailnet, and friends use
`http://<your-tailscale-name>:8787` as the server address. Nothing is exposed
to the public internet.

You could also forward port 8787 on your router, or host the server on a cloud
service with a persistent disk.

## 2. Run the app from source (developers)

Everyone else can use the installer above.

```powershell
cd app
npm install
npm start
```

The first time, enter your name, the server address, the group key, and where
project folders go (default: `Documents\FL Collab`).

## How to use it

- **+ Share a project**: pick an `.flp`. It's copied, together with any audio files in the same
  folder, into your projects folder and uploaded as v1. You start out holding it.
- **Check out & open**: takes a free project, downloads the latest version and opens it in FL Studio.
- **Save in FL as usual.** While auto-upload is on, each save is uploaded as a new version
  (at most once a minute). **Upload now** does it right away.
- **Pass**: uploads your latest save, then hands the project to a friend, or frees it for anyone.
  They get a Windows notification. Your local copy becomes read-only, so stray saves can't
  get mixed up with real work.
- **History**: every version, with who made it and when. **Open copy** opens any version in a separate
  folder to listen to. Changes to that copy aren't shared.
- **Take over**: grabs a project from someone who forgot to pass it. It asks you first, because
  anything they haven't uploaded won't be in your copy.

### MP3 previews

Each version you upload gets an MP3 preview, so friends can listen without opening FL
or owning your plugins. Click **▶ Play** on a project, or **▶** next to any version in History.
In the player, **◀ older / newer ▶** switches versions but keeps your place in the song,
so you can A/B what changed. Space plays/pauses.

- **Automatic:** the app renders the MP3 with FL Studio's command line. **FL Studio has to be
  closed for this** (with FL open, the render command is ignored), so the preview shows
  "will render when you close FL Studio" and starts by itself once you close it. This also
  works after you've passed the project on.
- **Manual:** export from FL (**File → Export → MP3**) into the project folder **with the same
  name as the .flp** (e.g. `My Song.mp3` next to `My Song.flp`). The app picks it up as the
  preview for the current version. It isn't shared as a project file.
- Turn automatic previews off with **Make MP3 previews** at the top. If FL Studio isn't found
  automatically, set the location of `FL64.exe` in Settings.

### Go Live (stream your screen + sound)

Click **● Go Live**, pick the FL Studio window, and everyone else gets a **Watch** button.
Viewers see your FL window and hear your music live (about a quarter-second behind), with
chat and reactions on the side. Only the window you pick is shared, never your whole screen
(unless you pick a screen).

Where the sound comes from, best first:

1. **Stream Out plugin** (recommended): add **FL Collab Stream Out** to FL's **Master** mixer
   track. It doesn't change your sound. It sends the exact master mix to the app, and it works
   with any audio driver, including ASIO4ALL and audio interfaces. The plugin window shows
   whether it's connected.
2. **FL Studio only (automatic):** without the plugin, the app records just FL Studio's audio, so
   Discord pings and YouTube don't go out. This works with FL Studio ASIO and the primary sound
   driver, but not with ASIO4ALL or an audio interface's own ASIO driver.
3. **Whole PC audio:** a checkbox in the window picker, as a last resort.

The stream goes straight from your PC to each friend's (the server only introduces you), in
stereo at 256 kbps. If friends can't connect, you're probably on networks that block direct
connections: everyone joining the same **Tailscale** network fixes that.

#### Installing the Stream Out plugin

Build it (see below) or use the built copy at
`native\build\FLCollabStreamOut_artefacts\Release\VST3\FL Collab Stream Out.vst3`. Copy that whole
`.vst3` folder into `C:\Program Files\Common Files\VST3` (needs admin), then in FL Studio open
**Options → Manage plugins → Find installed plugins**. It appears as **FL Collab Stream Out** under effects.

Only the person streaming needs it. Viewers don't.

Nothing local is ever deleted. When a newer version replaces your folder, the old
folder is moved to `FL Collab\.old\`.

### Samples

Only files inside the project folder are shared. FL projects often point to samples
elsewhere on your PC (for example `Documents\Image-Line\...`), so before sharing a project:

- in FL Studio, use **File → Export → Project data files...** and save it in the project
  folder, so the samples it uses are copied next to the `.flp`; or
- keep your samples in a `Samples` folder inside the project folder.

Plugins aren't shared: everyone needs the same VSTs installed. The plugin check (below) shows
who's missing what.

### Comments

Press **💬** in the player to open the comments for the version that's playing. A comment is
pinned to the spot in the song where you started typing (untick **at 0:00** for a comment on the
whole song). Comments show as yellow marks on the waveform; click a comment's time to jump there.
Anyone can tick a comment as done, and only the person who wrote it can delete it. Each version
has its own comments, so after a new version you can check what's still open on the old one with
**older**.

### Plugin check

Every time a version is uploaded, the app reads which third-party plugins the `.flp` uses. Each
app also reads FL Studio's list of installed plugins (from FL's plugin database) and tells the
server. A project card then shows:

- **you're missing N plugins** in red if you don't have something it uses (FL would open it with those parts silent);
- **🔌 Plugins** for a table of every plugin with a ✓/✗ for each person;
- *(missing N plugins)* next to a name in the **Pass to** list.

FL only knows about plugins it has scanned. If a plugin you have shows as missing, open FL's
**Plugin manager**, click **Find plugins**, then restart FL Collab.

### Follow-along

Friends can see what's going on in your FL Studio without watching a stream: tempo, play/stop/record,
song position, the current pattern, and its step sequencer (channel names, colours, steps), updated
a few times a second. It uses almost no bandwidth and only reads from FL, never changes anything.

Needs **loopMIDI** installed (free, from tobias-erichsen.de); FL Collab uses its driver to create
a MIDI port named "FL Collab". Then, once:

1. Click **🎛 FL link** in the top bar, then **Install FL script**.
2. With FL Collab running, start (or restart) FL Studio.
3. In FL: **Options → MIDI settings**. Under **Input**, select **FL Collab**, set **Controller type**
   to **FL Collab (user)**, set **Port** to **200**, and make sure it's enabled.
4. Under **Output**, select **FL Collab** and set its **Port** to **200** too.

The button turns green (**FL linked**) when it's working. Friends see a card saying what you're working
on, with **Follow along** to open the live step grid; while watching your stream they also see a
one-line summary under the video. Start FL Collab before FL Studio, because FL only looks for
MIDI ports when it starts.

## Building the native parts

Needs Visual Studio with C++ (2022 or newer). JUCE 9 is downloaded automatically. From `native\`:

```powershell
cmake -S . -B build -A x64
cmake --build build --config Release
```

This builds the plugin, `StreamOutSelfTest.exe` (loads the plugin and plays a tone through it),
`flcapture.exe` and `flmidi.exe`. The app finds them in `native\build\Release\` on its own.
JUCE is used under its AGPL-3.0 license (see License below).

## Tests

```powershell
cd app
npm test
```

This starts a real server on a random port and runs two users through sharing, auto-upload,
passing, take-over, version copies, and a malicious-zip check. Previews are tested with a stand-in for
FL Studio: rendering waits while FL is open, exported MP3s, and previews that finish after passing.
The live-stream relay is tested too: joining, signaling, chat and reactions, outsiders being ignored,
and streams ending when the host disconnects. Step 4 adds comments (pinning, resolving, who may delete),
the plugin check (reading plugins from a hand-built `.flp`, and matching names that FL spells
differently), and the follow-along relay.

## Making the installer

Build the native parts first (above), then from `app\`:

```powershell
npm install
npm run dist
```

This writes `app\dist\FL-Collab-Setup-<version>.exe`, which contains the app, `flcapture.exe`,
`flmidi.exe`, the FL script and the Stream Out plugin. Raise `version` in `app\package.json` for each release.

## License

AGPL-3.0 (see `LICENSE`). The Stream Out plugin is built with JUCE, used under its AGPL-3.0 option.
