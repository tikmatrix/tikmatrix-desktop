# Release artifact layout in R2

Every workflow here that publishes a binary uploads it to the `matrix` bucket, which
`api.tikmatrix.com/front-api/release/<key>` streams back to clients. Keys follow one scheme:

| Prefix | Written by | Contents |
|---|---|---|
| `desktop/<app>/<version>/` | `build-matrix-*.yml`, `build-videomagic-*.yml`, `build-browser-*.yml` | Installers (`.msi`, `.exe`, `.dmg`, `.deb`), updater bundles (`.msi.zip`, `.app.tar.gz`) and their `.sig` files — every platform of one release in one prefix |
| `script/<rust-target>/<version>/` | `build-script-*.yml` | The `script` automation binary |
| `apk/<version>/` | `build-apk-all.yml` | The agent APK and its test APK |
| `ocr/<platform>/<version>/` | `build-ocr-all.yml` | The optional OCR sidecar archive `ocr-<platform>.zip` (`<platform>` is the manifest's: `windows`, `mac-arm`, `linux`; no `mac-intel` build) |

`<app>` is the identifier the backend stores — `tikmatrix.pro`, `tikmatrix`, `igmatrix`,
`videomagic`, `maskmatrix` — and `<version>` is the bare version (no leading `v`). One release is one
prefix, so listing or pruning it is a single operation.

## Changing the desktop layout

The desktop path is defined in one place, `scripts/release-paths.js` in the tikmatrix-pro
and video-magic repos. These workflows call it as a CLI to fill in `destination-dir`, and
the same module builds the URLs that `update-version.js` (updater) and
`update-download-url.js` (website download button) register with the backend, so the upload
target and the published URL cannot drift apart. `rewrite_version_in_url` in the server's
`release_channel.rs` has to agree too: it serves the stable channel during a gray rollout by
swapping the version in a stored URL, which now appears both in the directory and in the file
name.

Artifacts published before 2026-09-04 sit flat at the bucket root and were not migrated.
Their stored URLs still point there and keep working; only new releases use the layout above.

## Desktop Kit compatibility

[check-desktop-kit.yml](check-desktop-kit.yml) is a standalone Windows build
check. It reads the three pinned client commits and their private submodules
using the same REPO_TOKEN as the platform builders. Pro and MaskMatrix also
need read access to MCP Core. The workflow generates temporary updater keys
and checks for MSI and NSIS installers and signature files. No installer,
cache or private build log is uploaded. It does not change release records.

When updating the baseline, use reviewed full client commits available in
the private repositories. Update the MCP pin when needed. The push check
runs for edits to this workflow on codex/desktop-kit-integration. After the
workflow reaches the default branch, use Actions → Desktop Kit compatibility
→ Run workflow. Leave kit_candidate empty to exercise the gitlinks. Enter a
reviewed full Desktop Kit commit to try it against all three baseline clients
without changing their gitlinks. Only use trusted code, including dependencies.

For an adoption, verify both the kit test suite and the compatibility run.
If an adapter also changed, advance that app's baseline commit and rerun with
no override. Record the run URL and tested commits in the review. Failure of
one matrix job leaves the other two running. For a failed build, reproduce
in a private checkout with Node 24, stable MSVC and the same pins. Install
the MaskMatrix CLI outside its app dependency tree. Use the kit integration
guide for per-application tests and rollback.

For the initial rollout, land the submodule-aware builder changes before
building any client that imports Desktop Kit. Older client revisions without
a gitlink can still be checked out. Keep these checkout steps in place if
only one product reverts. Changes to Pro's kit pin also affect the script
license dependency, so automatic module selection rebuilds all runners.

## R2 artifact retention

No 30-day waiting window is enforced: unused release versions are eligible for
immediate cleanup after a successful release from `main`. Both retention
workflows can also be run manually (`workflow_dispatch`, defaulting to dry run).

### Public bucket (`matrix`) — `desktop-retention.yml`

Successful Matrix, VideoMagic, MaskMatrix, APK and OCR releases with both
workflow and source on `main` call `desktop-retention.yml`. Verification builds
without R2/manifest publishing skip cleanup. Each run checks `desktop/`, `apk/`,
and `ocr/` under `matrix`:

- `desktop/<app>/<version>/`: keep the latest five versions per brand and any
  version referenced by the stable or preview manifest, platform URLs,
  official downloads, component URLs or 24-hour activity.
- `apk/<version>/`: keep any version referenced by `libs_v2` and the newest
  directory.
- `ocr/<platform>/<version>/`: keep any version referenced by `libs_v2` and the
  newest archive per platform.

Unexpected files protect their whole version directory. Incomplete telemetry or
a changed deletion plan stops cleanup. The oldest eligible versions go first, up
to 500 objects per run.

### Private bucket (`tikmatrix-private`) — `script-retention.yml`

Successful published `main` runs of `build-script-all.yml` call
`script-retention.yml`, which checks only recognized paths under `script/`
(excluding `script/_ci_preflight/` and unexpected files):

- Monolith builds (`script/<target>/<version>/script[.exe]`): keep every key
  referenced by `libs_v2`.
- Modular packages (`script/pkg/<slug>/<platform>/<version>/*`): keep every
  active key, every `active_version`, `min_safe_version`, and `releases`
  history version, plus the newest three Android and newest two iOS package versions.

Both scripts default to dry-run preview (`node .github/scripts/<name>.mjs`);
only `--apply` enables deletion. A cleanup error emits a workflow warning.

## Public workflow cache policy

Fork workflows can read [base-branch caches](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching).
Keep build outputs, dependency downloads and runner home directories out of
GitHub Actions caches in this repository. Disable automatic npm caching with
`package-manager-cache: false` on each `actions/setup-node` step. Keep release
uploads separate and review any new action for implicit caching.

Require approval for all external contributors in Settings → Actions → General.
Review workflow and local action changes before approving a fork run. Use a
fresh dispatch from the reviewed default branch for builds. Re-running older
revisions can restore the old cache-writing behavior.
