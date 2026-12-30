# Release and smoke test

The extension is distributed through GitHub Releases as two files built from the same source:

| File                           | Browser                    | Notes                                                                                                                    |
| ------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `benefits-scanner-chrome.zip`  | Chrome / Edge / Brave 120+ | Unpack and "Load unpacked". Stable ID `bjbbkahgamnlkfmjbcdenggpddhlkplg` (public key in `extension/chrome-key.pub.txt`). |
| `benefits-scanner-firefox.xpi` | Firefox 140+               | **Unsigned.** See below.                                                                                                 |

The Chrome ID comes from the `key` field in the manifest. Only the public key is in the repo. The private key was never stored, so the Chrome Web Store can't be used with this ID. If the extension ever goes to the store, it gets a new ID.

## Firefox and unsigned add-ons

Release Firefox (and Beta) **refuses to install an unsigned XPI permanently**. `xpinstall.signatures.required` can't be turned off there. You have three options:

- **Temporary add-on (any Firefox):** go to `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on…" and pick `manifest.json` from the unpacked folder or the `.xpi`. It is removed when Firefox restarts.
- **Permanent install:** use Firefox Developer Edition, Nightly or ESR. Set `xpinstall.signatures.required` to `false` in `about:config`, then open the `.xpi`.
- **Signed:** submit to addons.mozilla.org (listed or unlisted) to get a signed XPI. This step isn't automated yet.

## Local builds

```sh
npm ci
npm run build                     # dist/chrome, dist/firefox (production feed origin)
npm run dev                       # rebuild on change
node scripts/build.ts --feed-origin=http://127.0.0.1:8787   # against local feeds
npm run feeds:serve               # serves dist/feeds on http://127.0.0.1:8787
RELEASE=1 npm run build           # minified; fails unless the pinned origin is used
npm run package                   # dist/benefits-scanner-chrome.zip + .xpi
```

`--feed-origin` only accepts `http://localhost:*` and `http://127.0.0.1:*`. The origin ends up in the bundle, the CSP `connect-src` and `host_permissions`. A release build checks that only `https://feeds.qinclaes.dev` is referenced.

Packaging uses an allowlist (manifest, bundles, HTML/CSS, icons, `_locales/{nl,fr,en,de}`). Any other file in `dist/<browser>` fails the run. The archives are deterministic: entries are sorted and use fixed timestamps.

## Manual smoke checklist

Do this in **both** browsers before tagging a release.

Load:

- [ ] Chrome: `chrome://extensions` → Developer mode → "Load unpacked" → `dist/chrome`. No errors on the card. The ID is `bjbbkahgamnlkfmjbcdenggpddhlkplg`.
- [ ] Firefox: `about:debugging#/runtime/this-firefox` → "Load Temporary Add-on…" → `dist/firefox/manifest.json`. No warnings except the expected one about the unsigned add-on.

Onboarding and sync:

- [ ] The options page opens automatically on first install.
- [ ] Enable Cera → feeds sync (status shows the offer count and last update, no error).
- [ ] Enable Benefits at Work without a tenant → status shows "settings needed". Enter a valid tenant and the warning clears. An invalid tenant (`Evil.com`, `a.b`) is rejected.
- [ ] Disable a platform → its offers disappear from search, and the storage inspector shows no `feed.v1.<id>` key.

Host access and matching:

- [ ] Before granting site access: visiting a merchant site shows the badge count, but no toast.
- [ ] Grant site access from the options page. The browser shows its permission prompt.
- [ ] Visit a matched merchant (for example a Cera partner shop): badge count in neutral grey, toast appears once.
- [ ] Reload the page: the toast appears again (every visit). Dismiss it and reload: no toast in that tab while you stay on the site.
- [ ] Switch toast mode to "once a day": the toast shows on the first visit only, until tomorrow (Brussels date).
- [ ] Switch to "badge only": no toast, the badge still works.
- [ ] Restricted pages (`chrome://`, `about:`, the web stores, PDF viewer) never error.

Popup:

- [ ] On a matched site, the popup lists offers grouped by platform. Availability wording follows the facts: "orderable" only for fresh verified checks; otherwise unconfirmed, sold out, closed or listed.
- [ ] Search is case- and accent-insensitive (`cafe` finds `Café`). The platform filter works.
- [ ] Save an offer → it appears under saved offers, in the popup and from the toast.
- [ ] Opening an offer opens a new tab on the platform's own domain (tenant subdomain for Benefits at Work).

Language and translation:

- [ ] Change the UI language (nl/fr/en/de). Popup, options and toast follow it.
- [ ] Turn on "translate offers" with a non-Dutch language → a translation overlay is downloaded and translated offers are marked as machine-translated. With Dutch, or with the option off, nothing is downloaded.

Robustness:

- [ ] Offline: "Sync now" reports a network error and the cached offers stay usable.
- [ ] Settings → "Reset everything" clears all data and brings back onboarding.
- [ ] Chrome: stop the service worker from `chrome://extensions` → it wakes again on tab navigation and badges come back.

## Releasing

1. Update `version` in the root `package.json` (`x.y.z`) and commit it.
2. Run `npm test && npm run check && RELEASE=1 npm run build && npm run package` locally, then go through the smoke checklist above with the built `dist/` folders.
3. Tag and push: `git tag v0.1.0 && git push origin v0.1.0`.
4. `.github/workflows/release.yml` then runs `npm ci`, tests and checks. It verifies that the tag equals `v<package.json version>`, runs `RELEASE=1 npm run build` and `npm run package`, and creates a GitHub Release with the zip, the xpi and `SHA256SUMS.txt`.
5. Download both artifacts from the release and check that they load (one quick check in each browser).

If the tag and the version don't match, the workflow fails before anything is built. Delete the tag, fix the version and tag again.
