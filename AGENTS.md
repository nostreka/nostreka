# Respect user agency

Design for the person who uses the software every day. Every extra step, confirmation, restriction and interruption has a cost. Before introducing one, ask what concrete harm it prevents, how realistic that harm is in this context, and whether a less frustrating solution would provide the same protection.

Give people safe defaults and the freedom to choose differently. When a choice carries a meaningful risk, explain it briefly and plainly. Let the person decide. Respect their decision for as long and as broadly as they intended. Make it easy to change or revoke.

People have the right to decide how much they trust their AI. If someone deliberately wants to share a secret with a model or leave an agent permanently signed in to their medical portal, the product should support that choice. The sensitivity of their own data does not give us authority over it.

Protect people from accidents, deception and unauthorized access. Respect the rights of others. Never use security as a blanket justification for overriding an informed decision.

When designing or reviewing a feature, imagine using it for the hundredth time. Would you still be glad the safeguard was there?

# Change every client together

People use Nostreka in the desktop browser, the web app and the [mobile app](https://github.com/nostreka/mobile). Build a feature or fix for all of them in the same task, wherever it makes sense on that client. The desktop browser and the web app share `client/`. The mobile app is a separate React Native repository, so it needs its own pull request.

- Decide about the phone before you start, not after the desktop version ships. It makes sense there unless it depends on something a phone doesn't have, such as browser tabs, browser chrome or a local host. A small screen calls for a different layout, not for leaving the feature out.
- A task that belongs on the phone is done when the pull requests for every client are merged. Link them to each other. If the phone is left out, say why in the pull request.
- Changes to Tet's API, `shared/` or Connect grants reach phones that already have the app installed. Check that the mobile client still handles them. It keeps adapted copies of `NostrekaConnect.sys.mjs` and of files from `shared/`, `client/` and `web/`. Before you finish a fix in one of those, search the mobile repository for `nostreka/nostreka@`, which marks every copy with its source file, and port the fix there too.

# Releases

A merged change does not need a release of its own. Nostreka AI, the fast browser channel and the nightly public browser are released on a schedule. Don't run `./updates/publish-channel.sh`, `./release.sh` or the **Release Nostreka AI** workflow after a merge unless you are asked to. A new worker for remote tabs is not on that schedule. [RELEASING.md](RELEASING.md#browser-runtime-for-remote-tabs) describes how to sign and publish it.
