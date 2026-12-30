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

The Matrix builders get the upload prefix from the product's
`scripts/release-paths.js`. Keep the public URLs in
[`publish-matrix.mjs`](../scripts/publish-matrix.mjs) and the server's
`rewrite_version_in_url` in sync with that layout. The website selects a
channel by replacing the version in both the directory and the filename.

Artifacts published before 2026-09-04 sit flat at the bucket root and were not migrated.
Their stored URLs still point there and keep working; only new releases use the layout above.

## Publish Matrix desktop updates

Both Matrix dispatch workflows share a concurrency group and pin Windows,
macOS and Linux to the product commit resolved by the tag job. The builders
upload files. Only [publish-matrix](publish-matrix.yml) registers releases,
after all selected builds succeed. The updater uses one version for the
whole brand, so each request must include Windows and the three Mac aliases
together. The server continues to manage stable releases and gray rollout.

Use `platforms=all` for new releases. A Windows or macOS repair also needs
the other OS's signed updater for the same version and the Mac disk image.
Linux-only runs update the website's Debian link and leave the automatic
update manifest unchanged. Website links use separate API calls. Each
brand has its own manifest, so a failure during registration can leave
some brands published. Inspect the active versions before retrying.

The publisher checks downloads for all selected brands before writing.
After registration it reads back the active version, URLs and signatures.
A mismatch after cache retries blocks the announcement and retention jobs.
To rehearse against an existing release without writing anything, run

```sh
BUILD_APPS=all PLATFORMS=all GRAY=0 NOTES='Read-only verification' \
  node .github/scripts/publish-matrix.mjs --check /path/to/product/src-tauri/tauri.conf.json
```

## Retry a Matrix macOS release

TikMatrix Pro, TikMatrix and IgMatrix each run an
[independent macOS chain](matrix-macos-brand.yml).

**Retry in the original Actions run.** Confirm the failed job, brand, version and
source SHA. Check that no newer publication or other run is in progress for
that version. For an approved retry, choose **Re-run failed jobs** or re-run the
individual failed job. GitHub keeps earlier outputs and reruns dependent jobs.
See [GitHub's retry guide](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
Watch the original run through the deployment procedure. A fresh dispatch
starts another compile and may cancel a live release.

| Failed job | What a retry uses |
|---|---|
| `compile` | Rebuilds this brand, including both CPU targets. Also needed if the first private checkpoint never finished. |
| `sign-app` | Restores the unsigned universal app. Retries transient timestamp errors with the timestamp requirement intact. |
| `notarize-app` | Restores the signed app. Retries polling with the same Apple submission ID within the job. |
| `package` | Restores the stapled app. Recreates the DMG and updater, then signs both. |
| `notarize-dmg` | Restores the signed distribution files and submits only the DMG. |
| `upload` | Checks the final files, uploads them and verifies their SHA-256 digests through the download service. |
| `publish-matrix` | Fetches the uploaded files again and verifies the release from the pinned source configuration. Retry this job without recompiling or uploading. |

A new attempt at a notarization job submits the signed input again. For an
Apple rejection inspect the submission before retrying. If registration
failed partway through, first inspect the current version, rollout, download
URL and announcement status. A change of source or release scope needs a
new release check. Do not retry an older run over a newer release.

### Changing runner pools before publication

Use the deploy CLI's `client --resume-run=<id>` only when a fresh dispatch
is needed. Each successful platform/brand upload can save a seven-day
`matrix-proof-*` JSON artifact with final file digests and a binding to the
run, workflow revision, pinned product and core commits, version, OS and brand.
The retry checks the original run and job results, then re-reads those files
from the fixed release origin. Only fully verified platforms are skipped.
Publication verifies these same bytes again alongside the normal checks for
every selected brand. Never reuse private Mac inputs across runs. Both
desktop entry points resolve the core commit once for all platforms.
Use the original publish job for any failure during registration.

### Storage and signing

Before compilation, CI checks whether required secrets are configured. This
check gets boolean flags only and cannot validate actual storage permissions
or the signing identities. The CI checkout uses Tauri's app-only unsigned build for all three brands.
Its temporary build entrypoint is restored in a finally block. The signing
job uses a temporary Developer ID keychain. Only notarization jobs receive
the Apple API key. The updater requires the configured Tauri signing key
and its matching public key in the product. The DMG contains the stapled
app and an Applications link in a plain Finder window.

Private storage uses the existing `R2_SCRIPT_*` access to `tikmatrix-private`
under `ci/macos/v1/<repository-id>/<run-id>/<brand>/<source-sha>/<job>/<sha256>.tar.gz`.
Allow reads and writes there and deletion of completed checkpoints. No
private app, certificate or source checkout belongs in public Actions artifacts.
Each restore verifies the upstream digest before unpacking. If an input has
expired, rerun its producer with its own intact input. A successful upload
retires the exact remote keys for its chain. The default is five private
backups. On a dedicated self-hosted Mac the CLI can select `local_checkpoints`.
Each stage then reads a private local archive verified by the job digest.
Only compile and notarize-dmg require remote backups. Unavailable local
storage on save uses R2 instead. Missing local-only inputs require rerunning
their producer. The cache in `~/Library/Caches/tikmatrix-mac-checkpoints-v1`
is cleared on successful upload. A later compile removes entries older than
seven days. Failed or cancelled attempts can leave
private objects for recovery.

[Mac checkpoint retention](macos-checkpoint-retention.yml) runs daily at
03:17 UTC (11:17 Beijing time). The object credential does not manage
bucket policy. The workflow lists only `ci/macos/v1/734165758/` in
`tikmatrix-private`. Each object gets 31 days from its last modification
to cover GitHub's 30-day rerun window. The next scheduled run removes up
to 250 expired checkpoints, oldest first. It verifies the full key with
the producer's path builder and rechecks the ETag and modification time
before deletion. Other repositories, unknown files, script packages,
backups and public downloads are outside the cleanup scope.

Manual runs default to a read-only preview. Review the scanned, expired,
skipped and deleted counts. If the schedule is interrupted, the next
pass also covers missed days. A manual run with `apply` enabled uses the
same age and scope checks. Avoid adding a bucket-wide expiration rule.

Run `node --test .github/scripts/publish-matrix.test.mjs .github/scripts/macos/*.test.mjs`
and lint the changed workflows with `actionlint` before changing these stages. Tests use
temporary keys, simulated Apple commands and local storage. For the first
authorized release, verify the live signing identity, both stapled tickets,
the updater on both Mac architectures, the three remote file digests, the
manifest and the download URLs. A local fixture cannot certify Apple or R2.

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
workflow and source on `main` call `desktop-retention.yml` with explicit
`apply: true`. A Matrix build pinned to a full SHA also qualifies when the
checked-out commit matches the product main tip at checkout. Manual runs
default to desktop-only dry runs. Disable `desktop_only` to include APK and OCR.
Verification builds without R2/manifest publishing skip cleanup. Automatic
runs check `desktop/`, `apk/` and `ocr/` under `matrix`.

- `desktop/<app>/<version>/`: keep the latest three versions per brand and any
  version referenced by the stable or preview manifest, platform URLs,
  official downloads or component URLs. Recent client activity does not pin installers.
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


## Parallel Matrix website build

The deploy CLI can dispatch a separate `deploy-site.yml` build-only run
alongside `build-matrix-all.yml`. The build-only path skips the entire deploy
job including its SSH key setup. Promote with the three successful run IDs
after desktop and iOS package publication. Publication markers are optional
for standalone releases. Missing markers block only the prebuilt path.
Both sites check their source/config fingerprints and archive hashes before
any deployment job starts. Ordinary website releases still build and deploy
together. Use the existing deploy skill for checks, confirmation and dispatch.
