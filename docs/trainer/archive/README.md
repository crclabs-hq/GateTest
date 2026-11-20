# Archived trainer reports

`2026-05-28-to-2026-09-30.tar.gz` holds every nightly trainer report dated
2026-05-28 to 2026-09-30 (1868 files), byte for byte as they stood on Merjax
`main` at `ec3dc1e0c`. It was built with
`git archive --format=tar ec3dc1e0c <paths> | gzip -n -9`, and every file was
compared with `cmp` against that commit before the originals left the tree.

Restore them from the repository root:

    tar xzf docs/trainer/archive/2026-05-28-to-2026-09-30.tar.gz

**Why (2026-11-20):** the repository had grown to 6562 text files, 2268 of them
dated trainer reports. The hosted scan reads at most 6000 files in a PR's
head. Past that it cannot prove that every changed file was read, so it judged
no PR on this repository at all ("Not judged: … the scan file cap"), and every
merge was refused. The reports are evidence and are kept unchanged. Only their
place moved. The product fix, a complete changed set at any repository size,
is a separate PR. Reports dated 2026-10-01 or later stay as files, because
tests pin several of them.
