# Relay

Peer-to-peer file transfer, right in the browser. One device shows a code, the
other enters it, and files move directly between them over WebRTC — nothing
is uploaded to a server in between.

## Deploying

1. Push this folder to a new GitHub repo.
2. In Vercel: **Add New Project → Import** the repo. No build command, no
   framework preset — it's a static site, so leave everything default
   ("Other" / no framework) and deploy.
3. That's it. Vercel serves it over HTTPS automatically, which WebRTC
   requires.

No environment variables, no backend, no database.

## How it actually works

- **Signaling** (the two browsers finding each other and swapping connection
  info) goes through PeerJS's free public cloud broker. This is only used to
  set up the connection — no file data ever touches it.
- **File transfer** happens over a direct WebRTC data channel between the two
  browsers. Files are read and sent in 64KB chunks, with backpressure
  handling so large files don't overwhelm the connection.
- The receiver's browser reassembles the chunks into a file in memory and
  gives you a normal download link — nothing hits a server, and nothing is
  saved anywhere except locally on both devices.

## What you should know before relying on this

**1. Both tabs need to stay open and in the foreground.**
Mobile browsers (especially iOS Safari) throttle or suspend background tabs,
which will pause or break an in-progress transfer. This is a browser
limitation, not something a website can override.

**2. Very large files (many GB) are held in memory on the receiving end.**
The current version buffers the whole incoming file in RAM before offering
it as a download, since that's what works reliably across every browser
(Mac, Windows, iPhone, Android) with zero extra setup. This is fine for
typical files — photos, videos, zips, project folders — but a phone with
limited RAM may struggle with a single 10+ GB file. If you routinely need to
move huge files, say so and I can add a streaming-to-disk mode for
Chrome/Edge (which supports writing straight to disk instead of buffering in
memory) with the in-memory method as the fallback for Safari/iOS.

**3. Strict networks can block the direct connection.**
Direct peer-to-peer only works if the two devices can establish a WebRTC
path — normal home wifi, phone data, and most office networks are fine. Some
corporate firewalls or symmetric-NAT networks block this entirely, in which
case the connection will just fail to establish. If that turns out to matter
for you, the fix is a TURN relay server (a few free/cheap options exist,
e.g. Metered.ca has a free tier) — I left a spot for the credentials at the
top of `app.js` (`ICE_CONFIG`) and can wire it up if you hit this.

**4. The PeerJS public broker is a free shared service.**
It has no uptime guarantee. It's reliable enough for personal or small-scale
use, but if this ever needs to be rock-solid for many simultaneous users,
the fix is running your own tiny PeerServer (open source, deploys free on
Render/Railway in a few minutes) and pointing the app at it instead of the
public one.

None of the above stops this from working today — they're just the honest
edges of a zero-backend, zero-cost file transfer tool. Let me know if you
want any of them hardened.

## Browser support

Works in current Chrome, Safari, Firefox, and Edge — on Mac, Windows,
iPhone, and Android. On iPhone, the file picker lets you choose from Photos
or the Files app; on Android, the equivalent chooser (Files, Gallery, Drive,
etc.) appears the same way.
