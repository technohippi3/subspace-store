# Measure journal sync on the recovery filesystem

Run locally on the Linux machine that holds the journal served by the
recovery helper. Schedule a quiet window with no restore, active backup or
other disk-intensive work in progress. The operator decides whether to
install Node 24.14.0 if it is absent. An installation or a mount change is
a separate operator action. The probe needs only that Node executable, the
synthetic fixture and user-owned scratch on the journal's filesystem.

1. Bring `deploy/replay/measure-read-sync.mts` and `o149-ciphertext.tar.gz`
   to the machine. The archive holds 24,002 store entries and two blobs
   from the development trials. Verify its digest before extraction. Choose
   an existing scratch parent outside the live journal tree, on the same
   mount, with 300 MiB and 50,000 inodes free. Set `scratch_parent` to it.

   ```sh
   umask 077
   test "$(node --version)" = v24.14.0 || exit 1
   printf '%s  %s\n' 4ba52cbc75f932f857859f078780ef199dec2e703012591af04ef3dc16014c96 o149-ciphertext.tar.gz | sha256sum -c - || exit 1
   work=$(mktemp -d "${scratch_parent:?}/o149-operator.XXXXXXXX") || exit 1
   mkdir "$work/history" || exit 1
   tar --no-same-owner --no-same-permissions -xzf o149-ciphertext.tar.gz -C "$work/history" || exit 1
   for run in 1 2 3 4 5; do
     case "$run" in 2|4) order=noatime-first; pages='8192 2048';; *) order=normal-first; pages='2048 8192';; esac
     for page in $pages; do
       node measure-read-sync.mts "$work/history" "$work" "$page" "$order" > "$work/$run-$page.json" || exit 1
     done
   done
   ```

2. Record filesystem type and mount options for the journal and verify
   they match the scratch mount recorded in each receipt. Record storage
   class, workload and any interruptions privately. Each mode stages and
   flushes its own verified copy before its first and warm reads. Compare
   the mean per-file sync, total file and directory sync and slowest page
   for ordinary opens and `O_NOATIME`. Directory reads use normal flags in
   both modes. The flag applies only to the probe's files. A mount-wide
   `noatime` change requires a separate decision. Path-bearing and opaque
   mount option values are redacted from receipts.
3. Save receipts outside `$work` and verify that all ten parse and include
   both modes and both passes. Then remove the exact private directory
   printed by `printf '%s\n' "$work"` using `rm -r -- "$work"`. On an
   interruption retain partial evidence first. A complete installed O149
   restore and its separate live guard still govern acceptance.

The recovery helper now opens its own objects with `O_NOATIME` and still
syncs each one. The probe keeps comparing both modes, so the receipts show
whether that change matters on the journal filesystem.
