![The phone session list: sessions grouped by workspace, search, running markers](assets/sessions.png)

# dsh-pec-cn

**DeepSeek Harness on your phone.** Pair once, then browse sessions, chat, send photos and files,
and manage the delivery queue — while the desktop keeps running DSH.

An **unofficial enhancement of [dsh-PEC](https://github.com/huajikano/dsh-PEC) v2.0.6 (MIT)**.
It keeps the same phone gateway and adds QR pairing, a redesigned phone UI, camera/gallery/file
upload, a live queue dock and request-origin hardening.

## Pair by QR

The desktop settings panel shows a QR; the phone app scans it and fills the address and
the 6-digit pairing code automatically, so a phone on another network (Tailscale, another Wi-Fi)
no longer has to guess the PC's IP. Camera permission is requested only while scanning, and
gallery-picked QR images work as a fallback.

![Phone pairing screen: pairing code and recovery code](assets/pairing.png)

## Phone UI

A DeepSeek-App-like rework: sessions grouped by workspace, search that keeps focus, per-turn
avatar and footnotes, a one-line stats strip, two composer pills, unified "Cancel" in sheets,
and motion that respects the system's reduced-motion setting. The phone page is static, so
refreshing the phone is enough — no desktop restart.

![Chat view: tool cards, reasoning, queue dock, footnotes, composer](assets/chat.png)

## Photos, files and the queue

- Camera capture, continuous shots, gallery multi-select;
- Client-side compression before sending (long edge ≤1600, bounded by the gateway's 2 MB body cap);
- PDFs and documents go through a raw upload channel into the host attachment store;
- Messages sent while a turn is running appear in a live queue dock with edit, remove and
  "steer into the current step".

## Security

Host/Origin allow-lists, CORS reflected only for allowed origins, form-encoded mutations
rejected, pairing rate-limited (5/min, code rotates after 10 failures), and tunnelled
requests never treated as the PC owner.

## Install

1. Unzip and use DSH "Plugins → Install from local folder".
2. Install the APK on the phone (optional; a browser works too).
3. Open "Settings → Phone connection" on the desktop, scan the QR.

The APK shares the official `cc-dsh` package name but uses a different signature: uninstall the
official app first (pairing state is lost, re-pair afterwards).

## Notes

- Plain HTTP on the LAN/Tailscale; use it on trusted networks only.
- Read-aloud, Qwen quota and WorkBuddy credits are author-local extras and are not included.
- No telemetry, no external CDN; uploaded files go to your own PC.
- MIT, based on dsh-PEC v2.0.6. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
