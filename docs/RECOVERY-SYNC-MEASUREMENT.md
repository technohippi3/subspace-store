# Recovery filesystem sync measurement

The operator can measure how much of an O149 journal page is spent in file
and directory sync on the intended recovery filesystem. Use the synthetic
10,000-order fixture from the development page-size trials. Its 24,002
encrypted journal entries and two encrypted blobs can be copied without
any keys. The probe works locally with Node 24.14.0 and standard filesystem
calls. It needs a user-writable scratch directory on the intended mount.

1. Obtain the reviewed `deploy/replay/measure-read-sync.mts` and the local
   evidence archive `o149-ciphertext.tar.gz`. Verify the archive before
   extraction. Its SHA-256 is
   `4ba52cbc75f932f857859f078780ef199dec2e703012591af04ef3dc16014c96`.
   The script also verifies the hash of the complete unpacked fixture.
2. Choose an empty scratch location separate from recovery data, with at
   least 300 MiB and 50,000 inodes free. Set `scratch_parent` to that
   directory. From the directory holding the script and archive, run the
   following commands. Preserve each receipt in the new workspace.

   ```sh
   umask 077
   work=$(mktemp -d "${scratch_parent:?}/o149-operator.XXXXXXXX") || exit 1
   mkdir "$work/history" || exit 1
   printf '%s  %s\n' 4ba52cbc75f932f857859f078780ef199dec2e703012591af04ef3dc16014c96 o149-ciphertext.tar.gz | sha256sum -c - || exit 1
   tar --no-same-owner --no-same-permissions -xzf o149-ciphertext.tar.gz -C "$work/history" || exit 1
   for run in 1 2 3 4 5; do
     for page in 8192 1024 2048; do
       node measure-read-sync.mts "$work/history" "$work" "$page" > "$work/$run-$page.json" || exit 1
     done
   done
   ```

3. Each invocation stages, validates and flushes a fresh private copy,
   then reads and syncs the journal twice using the helper's 8 MiB cap.
   The second pass measures warm reads of the same fixture. O149 also
   appends a recovery record and checks the acknowledgment between scans.
   It removes its own copy on normal exit and on handled errors. Retain the JSON receipts and record
   mount type, storage class and concurrent workload in the private
   operator record. Compare total file sync, directory sync and the slowest
   page across all repetitions. Review outliers against the 30-second
   operation budget. SSH, helper serialization, decryption and database
   replay add time in a full restore. The one-minute acceptance test still
   requires the installed restore and its live guard.
