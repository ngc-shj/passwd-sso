#!/usr/bin/env bash
# Take-only database backup for the self-hosted / Docker Compose deployment.
#
# Dumps every database in the target set plus cluster globals, validates each
# archive with the reader that will restore it, publishes the run atomically,
# then prunes old generations. Never restores, drops, or writes to a database.
#
# Usage:
#   scripts/backup-db.sh
#
# Environment variables:
#   BACKUP_DIR            (optional) Backup root (default: $HOME/passwd-sso-backups)
#   BACKUP_RETAIN         (optional) Generations to keep, incl. this run (default: 7)
#   BACKUP_DATABASES      (optional) Space-separated targets (default: passwd_sso jackson)
#   BACKUP_DRY_RUN        (optional) "true" previews the prune and exits (default: false)
#   BACKUP_ALLOW_IN_REPO  (optional) "true" permits a destination inside a git worktree
#   BACKUP_ALLOW_UNVERIFIED_MOUNT (optional) "true" proceeds when the destination's
#                          filesystem is not on the ownership-enforcing allowlist, or
#                          when df/mount could not answer. Warns loudly (default: false)
#   BACKUP_TLS_MODE       (optional) TLS floor for URL mode: verify-full|verify-ca (default: verify-full)
#   BACKUP_MOUNTINFO_PATH (optional) Mount table to read on Linux
#                          (default: /proc/self/mountinfo). Pointing it elsewhere
#                          decides the destination-safety verdict from a file of
#                          your choosing, so the run says so in its log
#   MIGRATION_DATABASE_URL (optional) When set, selects URL mode instead of Compose mode
#   COMPOSE_DB_SERVICE    (optional) Compose service name (default: db)
#   COMPOSE_DB_SUPERUSER  (optional) Role used for pg_dump in Compose mode (default: passwd_user)
#   BACKUP_FAILED_MAX_AGE_DAYS (optional) Age bound for <stamp>.FAILED corpora, in
#                              whole days; 0 means "older than 24h", not "keep
#                              none" — find -mtime +0 is >= 1 day (default: 7)
#   PGSSLROOTCERT         (optional) CA bundle for the TLS floor, when the URL carries no sslrootcert=
#
# Exit codes:
#   0 — success
#   1 — every failure. The cause is identified by a single BACKUP_ERR:<CODE>
#       line on stderr; the code set is closed and declared in ERR_CODES below.
#
# Restore is deliberately out of scope: see docs/operations/dev-host-migration.md.

set -euo pipefail
# Pathname expansion OFF for the whole script. Every unquoted expansion here is
# a WORD-SPLITTING site — mountinfo's fields, the two option lists, the target
# set, the query parameters — and not one of them is a pattern. Word splitting
# is not all an unquoted expansion does, which is what the mountinfo reader's
# comment used to claim: with globbing on, a mount point containing `*`, `?` or
# a bracket expression expands to a DIFFERENT string the moment something beside
# it matches. The destination's own mount then matches nothing, the descent
# stops at its parent, and the verdict is inherited from an ancestor — measured,
# an exFAT destination named `bkp[1]` reported verified safe as soon as `bkp1`
# existed next to it. mountinfo escapes only \040 \011 \012 \134; every glob
# metacharacter is a legal byte in a path and arrives verbatim.
#
# The two loops that genuinely want a pattern (the `.pgpass.*` sweeps) turn it
# back on around themselves and off again.
set -f
IFS=$' \t\n'

# ─── Error identity ──────────────────────────────────────────
#
# One exit code cannot identify a cause, so every failure prints exactly one
# greppable identifier. The set is closed; the self-test asserts on these.
# Mirrors the FORBIDDEN: / EMPTY_SCAN: shape used by scripts/checks/*.
ERR_CODES="BAD_ENV BAD_URL NO_CA NO_DOCKER NO_COMPOSE_FILE UNKNOWN_SERVICE
DB_NOT_RUNNING NO_CLIENT DEST_UNSAFE DEST_IN_REPO LOCKED DUMP_FAILED
VALIDATE_FAILED PRUNE_ABORTED RUN_VANISHED OLD_BASH INTERRUPTED INTERNAL
CONNECT_FAILED STAMP_TAKEN CLEANUP_INCOMPLETE"

# Single exit point for failures. The EXIT trap only ever normalises a status
# it did not produce; it never synthesises a code.
fail() {
  local code="$1"; shift
  FAILED_CODE="$code"
  printf 'BACKUP_ERR:%s %s\n' "$code" "$*" >&2
  exit 1
}

log() { printf '[backup-db] %s\n' "$*"; }
warn() { printf '[backup-db] WARNING: %s\n' "$*" >&2; }

# ─── State the trap reads ────────────────────────────────────
#
# Initialised before the trap is armed: under `set -u` a reference to an unset
# variable inside the trap is itself a fault, stacking a second failure on the
# first.
RUN_PARTIAL=""
RUN_PUBLISHED=""
LOCK_DIR=""
FAILED_CODE=""
KEEP_PARTIAL_AS_FAILED=""
SIGNAL_NAME=""
DEFER_SIGNALS=""
DEFERRED_STATUS=""
PGPASS_FILE=""
PGSSLROOTCERT_IN="${PGSSLROOTCERT:-}"
ORIGINAL_CWD="$(pwd -P)"

cleanup() {
  local rc=$?
  # Nothing that arrives once this function has started may cut it short, and
  # two mechanisms cover the two halves of it. A signal handled here used to
  # run on_signal, whose `exit` — inside the EXIT trap, which bash does not run
  # twice — left the passfile and the lock behind and surfaced a raw 128+n
  # status. The common trigger is SIGPIPE from this function's OWN warnings: a
  # caller that sends SIGTERM and stops reading, or a log pipe whose reader
  # died, leaves the "kept …" and INTERRUPTED lines below writing to a
  # reader-less stderr.
  #
  # From here to the no-op line below (this `local`, and the `trap` builtin
  # itself) only on_signal's own guard holds: it returns, without exiting or
  # recording a signal name, whenever it runs inside this function. bash
  # restores $? around a trap handler, so rc is unaffected. The no-op handlers
  # are armed BEFORE the EXIT trap is cleared — the other order left a window
  # where on_signal exited with no EXIT trap at all — and `trap` resets $?, so
  # rc has to be read first.
  #
  # From the no-op line on, a signal runs `:`. A no-op, not `trap ''`: an
  # IGNORED disposition is inherited by the rm/mv/cat this function runs,
  # deafening them to a supervisor's TERM. `set +e` keeps a failed step (an
  # EPIPE write, a failed removal) from aborting the remaining steps; the
  # removals report their own failure, and the status decision at the end
  # reads only rc and whether the passfile is gone. SIGKILL remains: nothing
  # here survives it, which is why the next run sweeps .pgpass.* residue.
  trap : INT TERM HUP QUIT PIPE ALRM USR1 USR2
  trap - EXIT
  set +e
  local passfile_left=""

  if [ -n "$RUN_PARTIAL" ] && [ -d "$RUN_PARTIAL" ]; then
    if [ -n "$KEEP_PARTIAL_AS_FAILED" ]; then
      # A validation failure keeps the archives: the fault may be the reader
      # (a missing or skewed client), and destroying a possibly-good archive
      # to punish the validator is the wrong direction.
      failed_dst="${RUN_PARTIAL%.partial}.FAILED"
      # `mv a b` with b an existing directory moves a INTO b. Suffixing keeps the
      # corpus visible and correctly named instead of nesting it out of reach.
      # <stamp>.<pid>.FAILED, not <stamp>.FAILED.<pid>: the suffix has to stay
      # terminal or list_stamped ".FAILED" cannot see it, and an unmanaged
      # directory is a full plaintext corpus nothing ever bounds.
      [ -e "$failed_dst" ] && failed_dst="${RUN_PARTIAL%.partial}.$$.FAILED"
      if mv -- "$RUN_PARTIAL" "$failed_dst" 2>/dev/null; then
        warn "kept $failed_dst for diagnosis"
      else
        warn "could not keep $RUN_PARTIAL for diagnosis; removing it"
        rm -rf -- "$RUN_PARTIAL" || warn "could not remove $RUN_PARTIAL; remove it by hand"
      fi
    else
      rm -rf -- "$RUN_PARTIAL" || warn "could not remove $RUN_PARTIAL; remove it by hand"
    fi
  fi

  # Checked, not assumed: with `set +e` a failed removal was silent and a
  # successful run exited 0 with the superuser's password still on disk.
  if [ -n "$PGPASS_FILE" ] \
     && { ! rm -f -- "$PGPASS_FILE" 2>/dev/null || [ -e "$PGPASS_FILE" ]; }; then
    warn "could not remove the passfile $PGPASS_FILE; it holds the database password — remove it by hand"
    passfile_left=1
  fi

  # Only if it is still OURS: a run that lost a race and exits must not remove
  # the winner's lock. rm -rf, not rmdir: the lock directory holds a pid file.
  # `read`, not `$(cat …)`: bash 3.2 (macOS /bin/bash) keeps the buffer of a
  # builtin printf whose write failed — a warn() above to a reader-less stderr —
  # and the next command substitution's subshell flushes it into its output on
  # exit, so the pid read back as "<pid>\n[backup-db] WARNING: …" and the lock
  # outlived the run.
  local lock_pid=""
  if [ -n "$LOCK_DIR" ] && [ -d "$LOCK_DIR" ]; then
    read -r lock_pid 2>/dev/null <"$LOCK_DIR/pid" || :
  fi
  if [ -n "$lock_pid" ] && [ "$lock_pid" = "$$" ]; then
    rm -rf -- "$LOCK_DIR" 2>/dev/null \
      || warn "could not remove the lock $LOCK_DIR; the next run refuses until it is removed"
  fi

  if [ "$rc" -ne 0 ] && [ -z "$FAILED_CODE" ]; then
    # A status no fail() produced: 127 command-not-found, 125/126 from docker,
    # 130 from SIGINT. C1 promises exactly one identifier per failure, so the
    # trap supplies one rather than letting the run exit anonymously.
    if [ "$rc" -ge 128 ]; then
      # The signal NAME, recorded by the handler. Deriving it from the status
      # cannot work when several handlers share one exit code, and reporting a
      # systemctl stop as Ctrl-C points the diagnosis at an absent operator.
      printf 'BACKUP_ERR:INTERRUPTED terminated by SIG%s\n' "${SIGNAL_NAME:-UNKNOWN}" >&2
    else
      printf 'BACKUP_ERR:INTERNAL command exited %d without a named cause\n' "$rc" >&2
    fi
  fi

  if [ "$rc" -eq 0 ] && [ -n "$passfile_left" ]; then
    # The generation is published, but a run that leaves the credential behind
    # must not report success. A failed run keeps its own code: one identifier
    # per failure, and the warning above already names the file.
    printf 'BACKUP_ERR:CLEANUP_INCOMPLETE the backup was published, but the passfile %s is still on disk\n' "$PGPASS_FILE" >&2
    exit 1
  fi
  [ "$rc" -eq 0 ] && exit 0
  exit 1
}
on_signal() {
  # Inside cleanup: see its opening comment. Neither exit nor record the
  # signal — the run's status and the signal that caused it are already set.
  case " ${FUNCNAME[*]} " in *" cleanup "*) return 0 ;; esac
  SIGNAL_NAME="$1"
  # Between creating something and recording it for the EXIT trap, exit only
  # once it is recorded. bash runs this handler as soon as the foreground mkdir
  # returns, so exiting here left the new directory unknown to the trap: a
  # stray .partial, or a lock with an empty pid file that every later run
  # refuses until someone removes it by hand.
  if [ -n "$DEFER_SIGNALS" ]; then
    DEFERRED_STATUS=$((128 + $2))
    return 0
  fi
  exit $((128 + $2))
}
deliver_deferred_signal() {
  DEFER_SIGNALS=""
  [ -z "$DEFERRED_STATUS" ] || exit "$DEFERRED_STATUS"
}
trap cleanup EXIT
# Every fatal signal an operator or a supervisor can realistically send. Without
# these the EXIT trap never runs and the credential file survives. SIGKILL stays
# irreducible — the passfile lives inside the audited backup root for that case.
trap 'on_signal INT 2' INT
trap 'on_signal TERM 15' TERM
trap 'on_signal HUP 1' HUP
trap 'on_signal QUIT 3' QUIT
trap 'on_signal PIPE 13' PIPE
trap 'on_signal ALRM 14' ALRM
trap 'on_signal USR1 10' USR1
trap 'on_signal USR2 12' USR2

# ─── Portability helpers ─────────────────────────────────────
#
# The primary operator host is macOS, whose /bin/bash is 3.2 and whose coreutils
# are BSD. No mapfile/readarray, no associative arrays, no `stat -c`, no
# `readlink -f` — see the plan's portability floor.

if [ "${BASH_VERSINFO[0]:-0}" -lt 3 ]; then
  fail OLD_BASH "bash 3.0 or newer is required (found ${BASH_VERSION:-unknown})"
fi

# Resolve a path, following symlinks in every component. `cd … && pwd -P` is
# portable and needs no coreutils.
resolve_path() {
  ( cd -- "$1" >/dev/null 2>&1 && pwd -P )
}

# Nearest existing ancestor of a possibly-absent path.
nearest_existing() {
  local p="$1"
  while [ -n "$p" ] && [ "$p" != "/" ] && [ ! -d "$p" ]; do
    p="$(dirname -- "$p")"
  done
  printf '%s' "$p"
}

# Octal mode of a path, on either coreutils flavour.
stat_mode() {
  case "$(uname -s)" in
    Darwin|*BSD) stat -f '%Lp' -- "$1" ;;
    *)           stat -c '%a' -- "$1" ;;
  esac
}

# The holder's start time, so a reused pid is not mistaken for a live run. Empty
# where the platform does not expose it, in which case the pid check stands alone.
proc_starttime() {
  if [ -r "/proc/$1/stat" ]; then
    awk '{print $22}' "/proc/$1/stat" 2>/dev/null || true
  else
    ps -o lstart= -p "$1" 2>/dev/null | tr -d ' ' || true
  fi
}

# device:inode of a path — the object's identity, which a path string is not.
stat_ident() {
  case "$(uname -s)" in
    Darwin|*BSD) stat -f '%d:%i' -- "$1" 2>/dev/null || printf 'unknown' ;;
    *)           stat -c '%d:%i' -- "$1" 2>/dev/null || printf 'unknown' ;;
  esac
}

stat_uid() {
  case "$(uname -s)" in
    Darwin|*BSD) stat -f '%u' -- "$1" ;;
    *)           stat -c '%u' -- "$1" ;;
  esac
}

# Read the achieved mode back rather than trusting umask — a default ACL on a
# parent, or a filesystem that reinterprets the mode, produces something else.
# One function so the member set is the set of things created inside the run
# directory, not the one member that happened to get an inline check: MANIFEST
# and globals.sql were both unchecked while the commit message said "each
# archive's achieved mode is read back".
assert_mode_private() {
  local path="$1" what="$2" mode
  mode="$(stat_mode "$path")" \
    || fail DEST_UNSAFE "could not read the mode of $what ($path)"
  [ "$(( 8#$mode & 8#077 ))" -eq 0 ] \
    || fail DEST_UNSAFE "$what ($path) was created with mode $mode — group/other access must be absent"
}

# Extended ACLs are invisible to the mode bits, so a directory can read 0700
# and still be readable by another principal.
#
# Verdicts: 0 = carries an ACL, 1 = verified clean, 2 = could not determine.
# The third one exists because `|| true` used to fold a failed or absent `ls`
# into the same answer as a verified-clean directory — and macOS keeps `mount`
# in /sbin, which is not on cron's default PATH, so "the tool was missing" is
# the ordinary case on the declared primary host, not an exotic one. Same rule
# the in-repo destination check applies: a guard whose result is unknown has
# not passed.
has_extended_acl() {
  local listing rc=0
  case "$(uname -s)" in
    Darwin|*BSD) listing="$(ls -lde -- "$1" 2>/dev/null)" || rc=$? ;;
    *)           listing="$(ls -ld -- "$1" 2>/dev/null)" || rc=$? ;;
  esac
  { [ "$rc" -eq 0 ] && [ -n "$listing" ]; } || return 2
  # A trailing '+' on the mode field marks an ACL on both flavours; macOS
  # additionally prints the ACEs on continuation lines.
  # Ten '?' — the mode field is 10 characters (type + 3x3 permission bits), and
  # the ACL marker is the 11th. Nine matched nothing, so this branch was dead
  # and a directory carrying a default ACL passed the check with mode 0700
  # while another uid could read every published archive.
  case "$listing" in
    ??????????+*) return 0 ;;
  esac
  case "$listing" in
    *$'\n'*) return 0 ;;
  esac
  return 1
}

# Filesystems known to ENFORCE ownership and mode. An allowlist, not a denylist:
# a denylist answers "safe" for every type nobody thought to enumerate, which is
# the same uncertainty the tri-state verdict below refuses to call safe when the
# TOOL cannot answer. Measured survivors of the denylist: prl_fs and vmhgfs
# (Parallels / VMware shared folders — the same class as the vboxsf that WAS
# listed), ceph, glusterfs, lustre, beegfs, afs, udf, iso9660.
#
# The encrypting FUSE backends are listed explicitly. They store POSIX uid and
# mode and default to owner-only access, and they are the remedy both operator
# documents prescribe for scenario 2 — a blanket `fuse.*` refusal denied the
# very medium the guard exists to steer the operator toward.
OWNERSHIP_ENFORCING_FS="ext2 ext3 ext4 xfs btrfs zfs f2fs jfs reiserfs
apfs hfs hfsplus ufs tmpfs overlay
fuse.gocryptfs fuse.cryfs fuse.encfs fuse.securefs fuse.veracrypt fuse.ext4fuse"

# Mount options that make ownership advisory whatever the filesystem is: the
# fabricated-uid family, which is the property the type list exists to detect and
# which a type name alone cannot rule out (ext4 mounted with uid= is still ext4).
# allow_other / allow_root are the ones the mode read-back CANNOT catch: the
# archive really is 0600, the kernel just stops enforcing it without
# default_permissions. They matter more now that the allowlist invites the
# encrypting FUSE backends, which is exactly where allow_other gets used.
#
# `idmapped` is the same property arriving from the other side: an id-mapped
# mount translates owner uid and gid across the mount, so an archive that reads
# back as owned by this uid at 0600 here is owned by a different uid in the view
# the mapping exists to serve, and the mode read-back cannot see it. Listed
# DEFENSIVELY — proc_pid_mountinfo(5) documents only shared/master/
# propagate_from/unbindable as optional fields, this host's 66-entry table
# prints no `idmapped`, and creating an id-mapped mount to observe the spelling
# needs CAP_SYS_ADMIN, which the unprivileged local user in this reader's threat
# model does not have. So the entry costs nothing and closes nothing that user
# can reach; do not cite it as a closed path.
UNSAFE_MOUNT_OPTS="noowners uid gid umask fmask dmask mode file_umask dir_umask
allow_other allow_root idmapped"

fstype_enforces_ownership() {
  local t="$1" m
  # Its own IFS. bash scopes `local` dynamically, so the caller's `IFS=,` reaches
  # into this function and would collapse the whitespace-separated member list
  # into a single token — under which every macOS lookup silently matched
  # nothing. Measured: afpfs read as safe.
  local IFS=$' \t\n'
  [ -n "$t" ] || return 1
  for m in $OWNERSHIP_ENFORCING_FS; do
    [ "$t" = "$m" ] && return 0
  done
  return 1
}

opts_are_unsafe() {
  local o k m
  local IFS=,
  for o in $1; do
    # Trim the spaces macOS puts after each comma.
    o="${o# }"; o="${o% }"
    # `uid=1000` and `uid` are the same option for this purpose.
    k="${o%%=*}"
    local IFS=$' \t\n'
    for m in $UNSAFE_MOUNT_OPTS; do
      [ "$k" = "$m" ] && return 0
    done
    IFS=,
  done
  return 1
}

# Is $1 the path $2, or under it? Both sides must be in the same spelling —
# mountinfo's escaped form, or both raw.
path_is_under() {
  local p="$1" mp="$2"
  [ "$mp" = "/" ] && return 0
  [ "$p" = "$mp" ] && return 0
  case "$p" in "$mp"/*) return 0 ;; esac
  return 1
}

# Shared verdict, given the filesystem type and the full option set of the mount
# the destination is on. 0 = unsafe (prints the reason), 1 = safe.
mount_fields_verdict() {
  local fstype="$1" opts="$2" src="$3" line="$4" _uid
  case "$fstype" in
    macfuse|osxfuse|fuse)
      printf 'the mount reports the generic type %s, so the backend behind %s cannot be identified — if it is an ownership-preserving one such as gocryptfs, set BACKUP_ALLOW_UNVERIFIED_MOUNT=true (%s)' \
        "$fstype" "$src" "$line"
      return 0 ;;
  esac
  if ! fstype_enforces_ownership "$fstype"; then
    printf 'filesystem type %s is not known to enforce ownership and mode (%s)' \
      "${fstype:-unknown}" "$line"
    return 0
  fi
  # Allowlisted, and a FUSE subtype — which is `-o subtype=`, spelled by the
  # mounting user with no privilege check. Six of the twenty-one allowlisted
  # types are therefore SELF-DECLARATIONS, and the list was reading the mounter's own
  # word for it: measured, a mount owned by another uid calling itself
  # `fuse.gocryptfs` was reported verified safe, while the identical mount
  # spelled `fuse.sshfs` was refused. The verdict was the attacker's to write.
  #
  # `user_id=` is the field on that line the KERNEL supplies. It names the
  # principal whose daemon answers every stat(2) this script makes about the
  # destination — owner, mode, ACL state — so a foreign one means every one of
  # those checks is answered by the party being checked. This is the same
  # unverifiable self-declaration macOS already refuses for `macfuse`; the Linux
  # side was accepting it on one unargued sentence.
  #
  # Checked AFTER the allowlist so an unlisted backend still refuses for the
  # reason that names it, which is the one the operator can act on.
  case "$fstype" in
    fuse.*)
      _uid="$(id -u)"
      case ",${opts// /}," in
        *",user_id=$_uid,"*) ;;
        *)
          printf 'the FUSE mount %s was not made by this uid, so its own daemon answers every ownership and mode check made about the destination (%s)' \
            "$src" "$line"
          return 0 ;;
      esac ;;
  esac
  if [ -n "$opts" ] && opts_are_unsafe "$opts"; then
    printf 'mounted with an option that makes ownership advisory (%s)' "$line"
    return 0
  fi
  return 1
}

# Linux: /proc/self/mountinfo. One mount per line, fields separated by single
# spaces, and every field that could contain whitespace is escaped — space as
# \040, tab \011, NEWLINE \012, backslash \134. That is what makes it safe:
# `mount(8)`'s human-readable output copies the FUSE source verbatim, so an
# unprivileged user mounting with
#   -o fsname=$'junk\n/dev/fake on /dest type ext4 (rw)\ntail'
# injects a whole synthetic line that no amount of per-line parsing can tell
# from a real one. Measured: the injected line passes every structural check.
mountinfo_verdict() {
  local target="$1" mi="${2:-/proc/self/mountinfo}" ln esc mounttab
  local cur_id="" cur_line="" next_id="" next_line="" next_mp="" next_tie="" seen=""
  local opts fstype src sup
  esc="${target//\\/\\134}"
  esc="${esc// /\\040}"
  esc="${esc//$'\t'/\\011}"
  esc="${esc//$'\n'/\\012}"

  # Read ONCE, as the text path does. Re-opening per descent level let the walk
  # straddle a table that changed under it — a tree that never existed — and,
  # since the path is a seam, made a FIFO block the run under the lock, which is
  # the hang the visited set exists to avoid.
  mounttab="$(cat -- "$mi" 2>/dev/null)" || mounttab=""
  [ -n "$mounttab" ] || { printf 'mountinfo at %s is empty or unreadable' "$mi"; return 2; }

  # The root mount, and the LAST one listed if the root itself is mounted over.
  # For a table the kernel produced this choice is not load-bearing: an
  # over-mount of / is a CHILD of what it covers, so the descent reaches it from
  # either starting point. It decides only for a hand-supplied table.
  while IFS= read -r ln; do
    # Word splitting is safe here precisely because the format escapes every
    # byte that could otherwise act as a separator. Pathname expansion is off
    # script-wide, which is the other half of that claim.
    set -- $ln
    [ "$#" -ge 10 ] || continue
    [ "$5" = "/" ] || continue
    cur_id="$1"; cur_line="$ln"
  done <<EOF
$mounttab
EOF
  [ -n "$cur_id" ] || { printf 'mountinfo has no entry for /'; return 2; }

  # Then DESCEND THE MOUNT TREE. Which mount a path resolves through is decided
  # by the mount-id/parent-id relation, not by whose mount point is the longest
  # string — mountinfo's own page says so, and the difference is not cosmetic:
  #
  #   21 20 … /backup/sub … - ext4  /dev/safe
  #   22 20 … /backup     … - exfat /dev/usb
  #
  # /backup/sub was mounted first, so its parent is the root mount; the later
  # exFAT at /backup covers the directory the child hangs off, and the child is
  # unreachable. The longest covering mount point is the HIDDEN one, and taking
  # it reported a destination on exFAT as verified safe. Measured.
  #
  # Descending is what makes a hidden mount unreachable here too: a mount is
  # only reachable once its parent has been. Among the children of the current
  # mount that cover the target, the SHORTEST mount point wins — which is a
  # deduction from the tree, not from the listing order. Two children of one
  # parent whose mount points are prefix-comparable can only exist in that
  # relation if the shorter one was mounted LAST: had it been there first, the
  # longer one would have landed inside it and be its child, not its sibling.
  # So the shorter one is the one covering the other. Ordering cannot be the
  # rule here — mountinfo's order is not a promise about visibility, and the
  # same tree listed the other way round would flip the verdict.
  # A mount is never its own child. The namespace root names ITSELF as its
  # parent — proc_pid_mountinfo(5): "the ID of the parent mount (or of self for
  # the root of this mount namespace)" — so without this the root is re-selected
  # as its own child on the first step. Treating that as a cycle refused every
  # Linux run on any host whose root is spelled that way: not a wrong verdict on
  # one destination, the whole check denied. Measured.
  #
  # The visited set below therefore bounds real cycles only — a chain through
  # two or more ids, which the format does not forbid and this reader does not
  # control, since the table can also come from BACKUP_MOUNTINFO_PATH. A backup
  # that hangs is worse than one that refuses: cron has no timeout here, so the
  # run would sit holding the lock until someone looked.
  seen=" $cur_id "
  while :; do
    next_id=""; next_line=""; next_mp=""
    while IFS= read -r ln; do
      set -- $ln
      [ "$#" -ge 10 ] || continue
      [ "$2" = "$cur_id" ] || continue
      [ "$1" != "$cur_id" ] || continue
      path_is_under "$esc" "$5" || continue
      # Strictly shorter wins. Two covering siblings are prefix-comparable, so
      # equal length means the SAME mount point — a shape the kernel does not
      # produce (an over-mount is a CHILD of what it covers, not a sibling; this
      # host's table has no duplicate parent+mount-point pair), and one this
      # reader must not resolve by listing order. The earlier `-le` did exactly
      # that, for a case its own comment said ordering must never decide.
      if [ -z "$next_id" ] || [ "${#5}" -lt "${#next_mp}" ]; then
        next_id="$1"; next_line="$ln"; next_mp="$5"; next_tie=""
      elif [ "$5" = "$next_mp" ]; then
        next_tie=1
      fi
    done <<EOF
$mounttab
EOF
    if [ -n "$next_tie" ]; then
      printf 'two mounts with one parent both claim %s, so the tree cannot be walked' "$next_mp"
      return 2
    fi
    [ -n "$next_id" ] || break
    case "$seen" in
      *" $next_id "*)
        printf 'mountinfo describes a cycle at mount id %s, so the mount table cannot be walked' "$next_id"
        return 2 ;;
    esac
    seen="$seen$next_id "
    cur_id="$next_id"; cur_line="$next_line"
  done

  set -- $cur_line
  opts="$6"
  shift 6
  while [ "$#" -gt 0 ] && [ "$1" != "-" ]; do shift; done
  [ "$#" -ge 3 ] || { printf 'mountinfo entry for %s has no fstype field' "$target"; return 2; }
  shift
  fstype="$1"; src="$2"; sup="${3:-}"
  # FUSE puts uid=/gid=/allow_other in the SUPER options, not the per-mount
  # ones, so the option check has to see both.
  if [ -n "$sup" ]; then opts="$opts,$sup"; fi
  mount_fields_verdict "$fstype" "$opts" "$src" "$cur_line"
}

# The mount point the destination is on, from statfs(2) via `df -P PATH` — the
# only structured answer a shell gets on macOS, and the one thing mount(8)'s
# table cannot be asked for. df answers for the PATH it is given, so a mount
# somebody else made elsewhere is not a candidate at all.
#
# This is NOT the df keying two earlier designs got wrong. Those took the string
# df printed — first the device field, then device-or-mount-point — and matched
# it as a SUBSTRING against mount(8)'s lines, so any line containing it could
# adjudicate. Here df supplies exactly one thing, f_mntonname, and a line
# answers only if its own mount point is that string EXACTLY and no other line
# is too.
#
# Measured on the macOS verification host (Darwin 25.5.0), which is why the two
# stat(2)-only alternatives are not used: they are wrong there, not just
# awkward. Walking ancestors while st_dev is unchanged runs all the way to `/`,
# because every ancestor of a /private/var destination reports the DATA volume's
# st_dev and so does `/` — whose mount(8) line describes the sealed, read-only
# SYSTEM volume. Selecting lines by st_dev has the same cause and matches two,
# `/` and /System/Volumes/Data, making every macOS run undetermined. df names
# /System/Volumes/Data, which is the filesystem the backup actually lands on.
df_mount_point() {
  local out row="" n=0 ln
  out="$(df -P -- "$1" 2>/dev/null)" || return 1
  # -P is one physical line per filesystem, and a PATH selects one filesystem,
  # so a second data row means a field carried a newline. That is the same
  # injection the text table below cannot survive, and here it is refused
  # rather than parsed.
  while IFS= read -r ln; do
    n=$((n + 1))
    if [ "$n" -eq 2 ]; then row="$ln"; fi
  done <<EOF
$out
EOF
  [ "$n" -eq 2 ] || return 1
  # Everything after the capacity field, and the boundary must be UNIQUE. Taking
  # the RIGHTMOST candidate is what an earlier spelling did, on the stated
  # reasoning that a MOUNT POINT carrying `% ` would truncate to something that
  # "matches no line and refuses". It does not: the remainder is itself a
  # well-formed absolute path, which then matches, by exact equality, a mount(8)
  # line for a DIFFERENT filesystem. Measured — a destination on
  # `/home/att/x% /mnt/safe` was adjudicated by the unrelated ext4 at /mnt/safe
  # and reported verified safe.
  #
  # A row with two candidate boundaries therefore has no boundary and is
  # refused. Both fields that can carry one are outside this script's control —
  # the device is a FUSE fsname, the mount point is a directory name — so there
  # is nothing to prefer between them. The cost is explicit and is the direction
  # taken everywhere else here: a DEVICE name containing `% ` now refuses
  # instead of answering.
  case "$row" in
    *"% "*) ;;
    *)      return 1 ;;
  esac
  case "${row#*% }" in *"% "*) return 1 ;; esac
  row="${row#*% }"
  # macOS pads the capacity column, so the field is reached with spaces on it.
  while [ "${row# }" != "$row" ]; do row="${row# }"; done
  case "$row" in /*) ;; *) return 1 ;; esac
  printf '%s' "$row"
}

# Verdicts: 0 = unsafe (prints the reason), 1 = verified safe, 2 = could not
# determine (prints why). "Could not determine" is never folded into "safe".
# BACKUP_ALLOW_UNVERIFIED_MOUNT is the operator's escape from both non-safe
# verdicts.
mount_is_unsafe() {
  local target="$1" mounts m left mt src ambiguous mp matches=0
  local best_line="" best_src="" saw_ambiguous=""
  # Structured where a structured table exists. The text path below is macOS,
  # which has no equivalent — see the deviation log's round-6 residual for what
  # that leaves open there.
  # The path is a seam so the suite can drive the production reader with a
  # fixture; the environment here is the operator's own, and a user who can set
  # it can already set BACKUP_DIR. Default is the real table.
  # `-` and not `:-`: SET-BUT-EMPTY is its own answer, "this platform has no
  # structured table, use the text reader". That distinction is the shell's own,
  # so it needs no sentinel value of the path domain (an in-band `none` would be
  # a legal filename), and it is what lets an unreadable override REFUSE instead
  # of silently downgrading while the suite can still drive the macOS reader on
  # a host where /proc/self/mountinfo exists.
  local mi="${BACKUP_MOUNTINFO_PATH-/proc/self/mountinfo}"
  # An override decides this verdict from a file the operator names, so it must
  # be visible in the log — BACKUP_ALLOW_UNVERIFIED_MOUNT, the other escape from
  # the same verdict, warns loudly and this one used to say nothing at all.
  #
  # The announcement goes INSIDE the readable branch, and an override that
  # cannot be read is a refusal rather than a silent downgrade. Emitting it
  # before the test made an unreadable override log two false statements at
  # once: that the verdict came from that file, when it came from the weaker
  # text parser, and nothing at all about the structured reader having been
  # skipped. Keying the refusal on "the variable was SET" and not on "the path
  # is unreadable" is what keeps macOS — where the default does not exist —
  # falling through silently.
  if [ -n "$mi" ]; then
    # A REGULAR file, not merely a readable one. `/proc/self/mountinfo` is one;
    # a FIFO is readable and blocks forever with no writer, and the reader's
    # path is a seam, so a run would sit holding the lock until someone looked —
    # the hang the visited set exists to avoid, arriving through the open.
    if [ -f "$mi" ] && [ -r "$mi" ]; then
      if [ "$mi" != "/proc/self/mountinfo" ]; then
        warn "reading the mount table from $mi instead of /proc/self/mountinfo — the destination-safety verdict comes from that file"
      fi
      mountinfo_verdict "$target" "$mi"
      return $?
    fi
    if [ -n "${BACKUP_MOUNTINFO_PATH+set}" ]; then
      printf 'BACKUP_MOUNTINFO_PATH names %s, which is not a readable regular file — an override that does not resolve is not a reason to fall back to the weaker reader' "$mi"
      return 2
    fi
  else
    warn "BACKUP_MOUNTINFO_PATH is empty — reading the mount table from mount(8) text, which cannot be attributed as reliably"
  fi
  # WHICH line describes the destination is decided by df, not by the table:
  # `fusermount` is setuid and `-o fsname=` is the mounting user's to spell, so
  # an unprivileged user can put a NEWLINE in the field mount(8) prints
  # verbatim. The fragments between those newlines are read as whole lines, and
  # every one can be made well-formed — the leading fragment is the attacker's
  # to write and the trailing one has ` on <their own mount point> (…)` appended
  # by mount(8) itself — so the injected middle line carries exactly one of each
  # separator and no per-line parse can tell it from a real entry. Measured: it
  # was adopted as the destination's own filesystem and reported verified safe.
  mp="$(df_mount_point "$target")" || {
    printf 'df(1) could not name the filesystem %s is on' "$target"
    return 2
  }
  mounts="$(mount 2>/dev/null)" || mounts=""
  [ -n "$mounts" ] || { printf 'mount(8) produced no output'; return 2; }
  while IFS= read -r m; do
    [ -n "$m" ] || continue
    # A line whose separators are not UNIQUE cannot be attributed, and both are
    # chosen by whoever makes the mount.
    ambiguous=""
    case "${m#* on }" in *" on "*) ambiguous=1 ;; esac
    case "$m" in
      *" type "*) case "${m#* type }" in *" type "*) ambiguous=1 ;; esac ;;
    esac
    if [ -n "$ambiguous" ]; then
      # Only if the line could be claiming the mount point df named — which is
      # `<src> on <mp> ` followed by ` type ` or `(`. Testing whether the line
      # merely CONTAINS $mp was far too wide: a mount point is a short, generic
      # string, so an ambiguous line anywhere denied the whole table. Measured —
      # on the Linux fallback, where $mp is `/`, every line contains it, so a
      # directory named `x on y` plus fusermount stopped every backup on the
      # host without going near the destination.
      case "$m" in
        *" on $mp "*|*" on $mp("*) saw_ambiguous=1 ;;
      esac
      continue
    fi
    case "$m" in
      *" type "*) left="${m%% type *}" ;;
      *" ("*)     left="${m%% (*}" ;;
      *)          continue ;;
    esac
    case "$left" in
      *" on "*) mt="${left#* on }"; src="${left%% on *}" ;;
      *)        continue ;;
    esac
    [ "$mt" = "$mp" ] || continue
    matches=$((matches + 1))
    best_line="$m"; best_src="$src"
  done <<EOF
$mounts
EOF
  if [ -n "$saw_ambiguous" ]; then
    printf 'a mount(8) line mentioning %s has non-unique separators, so the mount table cannot be attributed' "$mp"
    return 2
  fi
  if [ "$matches" -eq 0 ]; then
    printf 'no mount(8) line names %s, the filesystem %s is on' "$mp" "$target"
    return 2
  fi
  # Forging a line is still possible; deciding WITH it is not. An injected line
  # that claims the destination's mount point now collides with the real entry
  # for it, and two claims are an unattributable table, not a verdict.
  if [ "$matches" -gt 1 ]; then
    printf '%s mount(8) lines claim %s, so the table cannot be attributed' "$matches" "$mp"
    return 2
  fi

  local fstype="" opts=""
  case "$best_line" in
    *" type "*) fstype="${best_line#* type }"; fstype="${fstype%% *}" ;;
  esac
  case "$best_line" in
    *\(*\)*) opts="${best_line##*(}"; opts="${opts%)*}" ;;
  esac
  if [ -z "$fstype" ] && [ -n "$opts" ]; then
    fstype="${opts%%,*}"
    fstype="${fstype# }"; fstype="${fstype% }"
  fi
  mount_fields_verdict "$fstype" "$opts" "$best_src" "$best_line"
}

# Hex-encode an identifier. Only ever called on a BACKUP_DATABASES member, which
# the INV-C1a block has already constrained to [A-Za-z0-9_$] — every character is
# a single byte there, so `printf "'c"` is exact.
hex_of() {
  local s="$1" i c out=""
  for (( i = 0; i < ${#s}; i++ )); do
    c="${s:i:1}"
    out="$out$(printf '%02x' "'$c")"
  done
  printf '%s' "$out"
}

# Render a hex-encoded datname for the log and the MANIFEST. Decoded ONLY when
# the result is a name this script could itself have accepted; anything else is
# shown as hex, because printing it would put the control character into exactly
# the two line-oriented sinks the hex transport exists to keep it out of.
display_of() {
  local hex="$1" fmt="" i decoded
  case "$hex" in
    ""|*[!0-9a-f]*) printf 'hex:%s' "$hex"; return ;;
  esac
  [ $(( ${#hex} % 2 )) -eq 0 ] || { printf 'hex:%s' "$hex"; return; }
  for (( i = 0; i < ${#hex}; i += 2 )); do
    fmt="$fmt\\x${hex:i:2}"
  done
  # Sentinel: command substitution strips trailing newlines, so a database named
  # "abc\n" would otherwise be displayed as the different, legal-looking "abc".
  decoded="$(printf "$fmt"'X')"
  decoded="${decoded%X}"
  if [[ "$decoded" =~ ^[A-Za-z_][A-Za-z0-9_$]*$ ]]; then
    printf '%s' "$decoded"
  else
    printf 'hex:%s' "$hex"
  fi
}

# ─── Environment validation (INV-C1a) ────────────────────────
#
# Member set = this block. Every variable the script reads is validated here
# before any process is spawned; the self-test re-derives the set from the
# usage header and asserts equality.

# Suppress xtrace from the FIRST expansion of the credential, not from the
# parse. `set -x` traces the default-assignment below and the mode test that
# follows it, so a suppression that starts at the parser leaks the URL twice
# before it runs — measured, not assumed.
XTRACE_WAS_ON=""
case "$-" in *x*) XTRACE_WAS_ON=1 ;; esac
{ set +x; } 2>/dev/null

BACKUP_DIR="${BACKUP_DIR:-$HOME/passwd-sso-backups}"
BACKUP_RETAIN="${BACKUP_RETAIN:-7}"
BACKUP_DATABASES="${BACKUP_DATABASES:-passwd_sso jackson}"
BACKUP_DRY_RUN="${BACKUP_DRY_RUN:-false}"
BACKUP_ALLOW_IN_REPO="${BACKUP_ALLOW_IN_REPO:-false}"
BACKUP_ALLOW_UNVERIFIED_MOUNT="${BACKUP_ALLOW_UNVERIFIED_MOUNT:-false}"
BACKUP_TLS_MODE="${BACKUP_TLS_MODE:-verify-full}"
BACKUP_FAILED_MAX_AGE_DAYS="${BACKUP_FAILED_MAX_AGE_DAYS:-7}"
COMPOSE_DB_SERVICE="${COMPOSE_DB_SERVICE:-db}"
COMPOSE_DB_SUPERUSER="${COMPOSE_DB_SUPERUSER:-passwd_user}"
MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL:-}"

case "$BACKUP_DIR" in
  /*) ;;
  *) fail BAD_ENV "BACKUP_DIR must be an absolute path (got: $BACKUP_DIR)" ;;
esac
case "$BACKUP_DIR" in
  *$'\n'*) fail BAD_ENV "BACKUP_DIR must not contain a newline" ;;
esac

# Same table, same reason: this one reaches a line-oriented sink too (the
# warning that tells a log reader where the destination verdict came from), and
# it was documented in the usage header while having no branch here at all —
# a newline in it forged a second log line. Empty is the "no structured table"
# answer and is left alone; any other value must be an absolute path with no
# newline, like every other path this script accepts.
if [ -n "${BACKUP_MOUNTINFO_PATH+set}" ] && [ -n "$BACKUP_MOUNTINFO_PATH" ]; then
  case "$BACKUP_MOUNTINFO_PATH" in
    /*) ;;
    *) fail BAD_ENV "BACKUP_MOUNTINFO_PATH must be an absolute path (got: $BACKUP_MOUNTINFO_PATH)" ;;
  esac
  case "$BACKUP_MOUNTINFO_PATH" in
    *$'\n'*) fail BAD_ENV "BACKUP_MOUNTINFO_PATH must not contain a newline" ;;
  esac
fi

if ! [[ "$BACKUP_RETAIN" =~ ^[1-9][0-9]*$ ]]; then
  # Zero is rejected rather than treated as "unlimited": a naive pruner with
  # BACKUP_RETAIN=0 deletes every generation including the one just written.
  fail BAD_ENV "BACKUP_RETAIN must be a positive integer (got: $BACKUP_RETAIN)"
fi

# Counted by iterating the SAME loop that does the work: a guard that strips
# only spaces while the loop splits on IFS disagrees with it about what "empty"
# means, and a tab-only value published a run containing no database at all.
_db_count=0
FIRST_DB=""
# The membership set every later consumer tests against, built by the SAME
# split that validates, and HEX-encoded because that is the form the cluster
# enumeration arrives in. The reconciliation used to ask
# `case " $BACKUP_DATABASES " in *" $db "*`, which splits on spaces only, so a
# tab-separated list reported every database it had just dumped as not backed
# up — the same two-tokenisations defect `88a9da80d` fixed for `%% *`.
DB_SET_HEX=" "
for _db in $BACKUP_DATABASES; do
  [ -n "$FIRST_DB" ] || FIRST_DB="$_db"
  if ! [[ "$_db" =~ ^[A-Za-z_][A-Za-z0-9_$]*$ ]]; then
    fail BAD_ENV "BACKUP_DATABASES contains an invalid database name: $_db"
  fi
  DB_SET_HEX="$DB_SET_HEX$(hex_of "$_db") "
  _db_count=$((_db_count + 1))
done
[ "$_db_count" -gt 0 ] || fail BAD_ENV "BACKUP_DATABASES must name at least one database"
unset _db _db_count

for _pair in "BACKUP_DRY_RUN:$BACKUP_DRY_RUN" "BACKUP_ALLOW_IN_REPO:$BACKUP_ALLOW_IN_REPO" \
             "BACKUP_ALLOW_UNVERIFIED_MOUNT:$BACKUP_ALLOW_UNVERIFIED_MOUNT"; do
  case "${_pair#*:}" in
    true|false) ;;
    *) fail BAD_ENV "${_pair%%:*} must be exactly 'true' or 'false' (got: ${_pair#*:})" ;;
  esac
done
unset _pair

case "$BACKUP_TLS_MODE" in
  # `require` is deliberately absent: it encrypts without verifying the
  # certificate or the hostname, which is not a floor against an on-path
  # attacker holding any certificate.
  verify-full|verify-ca) ;;
  *) fail BAD_ENV "BACKUP_TLS_MODE must be verify-full or verify-ca (got: $BACKUP_TLS_MODE)" ;;
esac

if ! [[ "$BACKUP_FAILED_MAX_AGE_DAYS" =~ ^[0-9]+$ ]]; then
  # A negative value would become `find -mtime "+-1"`, which matches every
  # candidate and deletes the whole retained-failure set; a non-numeric one
  # makes find error into a discarded stream and the bound stops existing.
  fail BAD_ENV "BACKUP_FAILED_MAX_AGE_DAYS must be a non-negative integer (got: $BACKUP_FAILED_MAX_AGE_DAYS)"
fi

if ! [[ "$COMPOSE_DB_SERVICE" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]]; then
  fail BAD_ENV "COMPOSE_DB_SERVICE has an invalid form: $COMPOSE_DB_SERVICE"
fi
if ! [[ "$COMPOSE_DB_SUPERUSER" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]]; then
  fail BAD_ENV "COMPOSE_DB_SUPERUSER has an invalid form: $COMPOSE_DB_SUPERUSER"
fi

# ─── Connection mode (C2) ────────────────────────────────────

if [ -n "$MIGRATION_DATABASE_URL" ]; then
  MODE="url"
else
  MODE="compose"
fi

# ─── URL parsing (C7) ────────────────────────────────────────
#
# libpq's URI grammar is the interpreter that defines what this variable
# means, so the script extracts ONLY the password — the one component that
# must not reach argv — and hands the password-stripped URL to pg_dump -d.
# Hosts, IPv6 literals, multi-host lists and query parameters are then parsed
# by the implementation that will do the connecting.

URL_STRIPPED=""
URL_PASSWORD=""
URL_DISPLAY=""
URL_PGPASS_HOST=""
URL_PGPASS_PORT=""
URL_PASSWORD_ENCODED=""

percent_decode() {
  # Byte-exact: no printf '%b', which re-interprets backslashes already present
  # in the password, and no eval, which would execute $(...) from a secret.
  local s="$1" c hex
  while [ -n "$s" ]; do
    c="${s%"${s#?}"}"
    s="${s#?}"
    if [ "$c" = "%" ] && [ "${#s}" -ge 2 ]; then
      hex="${s:0:2}"
      if [[ "$hex" =~ ^[0-9A-Fa-f]{2}$ ]]; then
        # Decode this pair and emit it immediately. Accumulating into a buffer
        # and running `printf %b` at the end would re-interpret backslashes the
        # password legitimately contains — `p\nass` would become p-newline-ass.
        printf "\\x$hex"
        s="${s:2}"
        continue
      fi
    fi
    printf '%s' "$c"
  done
}

parse_url() {
  local url="$1" rest scheme authority tail userinfo hostpart

  case "$url" in
    postgresql://*) scheme="postgresql://" ;;
    postgres://*)   scheme="postgres://" ;;
    *) fail BAD_URL "MIGRATION_DATABASE_URL must start with postgres:// or postgresql://" ;;
  esac

  rest="${url#"$scheme"}"

  # The authority ends at the first '/', '?' or '#'. Everything after it is
  # handed through untouched.
  authority="${rest%%/*}"
  authority="${authority%%\?*}"
  authority="${authority%%#*}"
  tail="${rest#"$authority"}"

  case "$authority" in
    *@*)
      # A password strip is now MANDATORY. Failing to fire here must not fall
      # through to passing the whole URL — including the password — to
      # pg_dump in argv.
      userinfo="${authority%@*}"
      hostpart="${authority##*@}"
      case "$userinfo" in
        *:*)
          URL_PASSWORD_ENCODED="${userinfo#*:}"
          URL_PASSWORD="$(percent_decode "$URL_PASSWORD_ENCODED")"
          # Decided on the ENCODED form: percent_decode's output passes
          # through a command substitution, which strips trailing newlines, so
          # a password ending in %0A arrives here already altered and would
          # authenticate as a different secret. NUL cannot survive a shell
          # variable at all.
          case "$URL_PASSWORD_ENCODED" in
            *%0[Aa]*|*%0[Dd]*|*%00*) fail BAD_URL "the password contains an encoded newline or NUL, which .pgpass cannot represent" ;;
            *$'\n'*|*$'\r'*) fail BAD_URL "the password contains a literal newline, which .pgpass cannot represent" ;;
          esac
          # No second newline arm on the DECODED form: the encoded check above
          # already refuses %0A/%0a/%0D/%0d/%00 and both literal bytes, so an arm
          # here can never fire. Proven by brute force over all 256 %XX escapes —
          # zero inputs reach it. It read as a live second layer, which is the
          # shape removed from the host slice for the same reason.
          userinfo="${userinfo%%:*}"
          ;;
        *)
          URL_PASSWORD=""
          ;;
      esac
      authority="${userinfo}@${hostpart}"
      ;;
    *)
      URL_PASSWORD=""
      ;;
  esac

  # An '@' surviving in the remainder means the authority was cut before the
  # userinfo ended — i.e. the password contained a raw '/', '?' or '#'. The
  # strip could not have run, so refusing is the only option that does not put
  # the credential in argv.
  case "$tail" in
    *@*) fail BAD_URL "MIGRATION_DATABASE_URL has an unencoded '/', '?' or '#' in the userinfo — percent-encode them (%2F, %3F, %23)" ;;
  esac

  # Belt and braces. The refusal that actually closes the leak class is the
  # mandatory strip above: an authority containing '@' must yield a password or
  # the URL is rejected. This post-condition cannot fire once that branch has
  # run — after the userinfo/hostpart split no ':' can precede an '@' — and is
  # kept only so a future edit to the split is caught here rather than in argv.
  case "$authority" in
    *:*@*) fail BAD_URL "could not separate the password from MIGRATION_DATABASE_URL" ;;
  esac

  URL_STRIPPED="${scheme}${authority}${tail}"
  URL_DISPLAY="${scheme}${authority}"

  # Narrow the passfile to this host/port when the authority is a single plain
  # host — a wildcard entry offers the superuser password to whatever peer the
  # connection reaches. Multi-host and bracketed IPv6 forms keep the wildcard;
  # host=/hostaddr= are refused above, so the authority is the peer either way.
  # The WHOLE authority: the username reaches URL_DISPLAY, which is written to
  # the MANIFEST and logged, and both are line-oriented.
  case "$authority" in
    *$'\n'*|*$'\r'*) fail BAD_URL "the connection authority contains a newline" ;;
  esac
  local hp="${authority##*@}"
  # Backslash only. `hp` is a SUBSTRING of `authority`, so a newline in it was
  # already refused by the check above — the arm that used to be here could
  # never fire, and deleting it left the suite green because the live check
  # caught every input that reached it. Two checks that read as layers, one of
  # them unreachable. The backslash arm IS live: the authority check does not
  # cover it.
  case "$hp" in
    *\\*) fail BAD_URL "the connection authority contains a backslash, which .pgpass reads as an escape" ;;
  esac
  case "$hp" in
    # Multi-host is the ONE form where the wildcard is unavoidable: libpq may
    # connect to any member and the passfile is consulted per attempt. Recorded
    # as such in the deviation log rather than left implicit here.
    *,*)     URL_PGPASS_HOST="*"; URL_PGPASS_PORT="*" ;;
    # A bracketed IPv6 literal IS a single known peer. libpq strips the brackets
    # before the .pgpass lookup, so the entry can be scoped exactly — the
    # wildcard here was a wildcard nobody needed, offering the superuser
    # password to every peer the connection could reach.
    \[*\]:*) URL_PGPASS_HOST="${hp%]*}"; URL_PGPASS_HOST="${URL_PGPASS_HOST#[}"
             URL_PGPASS_PORT="${hp##*]:}" ;;
    \[*\])   URL_PGPASS_HOST="${hp%]*}"; URL_PGPASS_HOST="${URL_PGPASS_HOST#[}"
             URL_PGPASS_PORT="5432" ;;
    \[*)     fail BAD_URL "the connection authority has an unclosed IPv6 bracket: $hp" ;;
    *:*:*)   fail BAD_URL "the connection authority has more than one colon: $hp" ;;
    *:*)     URL_PGPASS_HOST="${hp%:*}"; URL_PGPASS_PORT="${hp##*:}" ;;
    *)       URL_PGPASS_HOST="$hp";      URL_PGPASS_PORT="5432" ;;
  esac
  # Decided on the COMPUTED host, not on the authority's spelling. Refusing the
  # bare `postgres://u:pw@/db` form left `postgres://u:pw@:5432/db` accepted,
  # which reaches the same `${…:-*}` and writes the same wildcard entry —
  # measured as `*:5432:*:*:<password>`. The multi-host and bracketed-IPv6 arms
  # above choose the wildcard deliberately and have already set it.
  # The primitive is "a computed host that .pgpass reads as a wildcard", which
  # has two representable members: the empty string and a literal `*`. Refusing
  # only the empty one left `postgres://u:pw@*/db` writing *:*:*:*:<password>.
  # The multi-host arm above sets the wildcard deliberately and is exempt.
  case "$hp" in
    *,*) ;;
    *)
      case "$URL_PGPASS_HOST" in
        ""|*\**) fail BAD_URL "MIGRATION_DATABASE_URL names no single host — the passfile would be scoped to a wildcard, offering the password to whatever peer the connection reaches" ;;
      esac
      ;;
  esac
  case "$URL_PGPASS_PORT" in
    "*") ;;
    # An empty port is a legal URI spelling that libpq reads as "the default",
    # and so are `@host/db` and `@[v6]/db`. All three name the same port, so all
    # three scope to it: `env -i` in run_pg strips PGPORT, so the port libpq
    # will use is deterministically 5432. Leaving some of them on the wildcard
    # closed the class for the member that happened to be reported.
    "")  URL_PGPASS_PORT="5432" ;;   # see the arms above: the whole class is 5432
    # Anchored: `[0-9]*` is "starts with a digit", which admits 5432evil.
    *) [[ "$URL_PGPASS_PORT" =~ ^[0-9]+$ ]] \
         || fail BAD_URL "the connection port is not numeric: $URL_PGPASS_PORT" ;;
  esac

  # libpq accepts the password as a URI QUERY parameter too, and percent-decodes
  # the keyword before lookup — `?password=`, `?%70assword=` and every other
  # encoding of those bytes are the same parameter to it. A strip that covers
  # only the userinfo therefore leaves that spelling in the URL that reaches
  # pg_dump's argv, where every local user can read it.
  #
  # What this block is, stated as the class it belongs to: a best-effort
  # TRIPWIRE over the credential-bearing keywords, not the enforcement. It does
  # decode each key, which makes it a second reader of libpq's keyword grammar —
  # an earlier comment here said decoding "would be a second adjudicator … the
  # mistake this design exists to avoid" while the code eleven lines below did
  # exactly that, which is the sort of contradiction the next editor resolves in
  # favour of the wrong half. The narrow decode is deliberate and matches libpq
  # (it decodes keywords before matching them, and only `%XX` — `+` is a literal
  # byte), and splitting the RAW query on `&` first is what stops a `%26` inside
  # a value forging a parameter boundary.
  #
  # The ENFORCEABLE half is elsewhere and is not a notation judgement at all:
  # conninfo_for appends sslmode/dbname last, and libpq takes the last
  # occurrence, so whatever the URL spells is overridden rather than parsed.
  local raw_query="${URL_STRIPPED#*\?}"
  [ "$raw_query" = "$URL_STRIPPED" ] && raw_query=""
  if [ -n "$raw_query" ]; then
    # Per PARAMETER, and only the key. The previous form percent-decoded the
    # whole query and substring-matched, so `application_name=report=` was
    # refused as `port=` — a legal conninfo denied — and the boundary was
    # decided by whatever bytes happened to precede the name. Splitting the RAW
    # query on `&` first is what keeps a `%26` inside a value from forging a
    # parameter boundary; each KEY is decoded after the split, because libpq
    # decodes keywords before matching them.
    local _kv _key IFS='&'
    for _kv in $raw_query; do
      IFS=$' \t\n'
      _key="$(percent_decode "${_kv%%=*}")"
      case "$_key" in
        password|passfile|service|oauth_client_secret|sslpassword|sslkeylogfile|scram_client_key|scram_server_key)
          fail BAD_URL "MIGRATION_DATABASE_URL must not carry a credential or credential-file parameter ($_key) — the password goes in the userinfo, and the rest select material this script cannot audit" ;;
        port)
          fail BAD_URL "MIGRATION_DATABASE_URL must not carry port= — libpq lets it override the authority's port, while the passfile is scoped to the port the authority names, so the connection would find no entry" ;;
        host|hostaddr)
          fail BAD_URL "MIGRATION_DATABASE_URL must not carry host= or hostaddr= — they move the connection away from the authority that MANIFEST records and that the TLS floor verifies" ;;
        gssencmode)
          fail BAD_URL "gssencmode is not accepted: it selects a transport the TLS floor does not govern" ;;
        dbname)
          fail BAD_URL "MIGRATION_DATABASE_URL must not carry dbname= (the target set is BACKUP_DATABASES)" ;;
      esac
      IFS='&'
    done
    IFS=$' \t\n'
  fi
}

# Build the per-target conninfo. The database is appended as a query parameter
# because libpq lets a later parameter win, and because PGDATABASE loses to the
# URL's own path component.
conninfo_for() {
  local db="$1" sep url
  url="$URL_STRIPPED"
  case "$url" in
    *\?*) sep="&" ;;
    *)    sep="?" ;;
  esac
  # sslmode is appended LAST so libpq's own last-occurrence-wins settles the
  # floor regardless of what the operator wrote or how they encoded it. A
  # string-level rejection cannot: libpq percent-decodes both the keyword and
  # the value, so ?%73slmode=disable is sslmode=disable to it and matches no
  # regex over the raw text.
  printf '%s%sdbname=%s&sslmode=%s&gssencmode=disable' "$url" "$sep" "$db" "$BACKUP_TLS_MODE"
}

if [ "$MODE" = "url" ]; then
  parse_url "$MIGRATION_DATABASE_URL"

  # verify-* is unusable without a root certificate, and libpq's own error text
  # steers the operator toward disabling verification. Refuse before any dump
  # with a cause the operator can act on.
  case "$URL_STRIPPED" in
    *sslrootcert=*) ;;
    *)
      [ -n "${PGSSLROOTCERT:-}" ] || fail NO_CA \
        "$BACKUP_TLS_MODE needs a CA: pass sslrootcert= in MIGRATION_DATABASE_URL or set PGSSLROOTCERT"
      ;;
  esac
fi

# Past this point nothing expands the raw URL or the password outside run_pg,
# which suppresses tracing around its own credential-bearing prefix. Restore the
# operator's trace so the rest of the run stays debuggable.
[ -n "$XTRACE_WAS_ON" ] && set -x
true


# ─── Required binaries (derived from the invocation sites) ───

require_binary() {
  command -v -- "$1" >/dev/null 2>&1 || fail NO_CLIENT "$1 not found on PATH ($2)"
}

if [ "$MODE" = "url" ]; then
  # The whole set is preflighted, not just the one the first failure would
  # reveal: a host with pg_restore but no pg_dumpall would otherwise dump both
  # databases and then die mid-run, after the partial directory exists.
  require_binary pg_dump "required by URL mode"
  require_binary pg_dumpall "required for the cluster globals member"
  require_binary pg_restore "required to validate each archive"
  require_binary psql "required to verify the achieved transport"
else
  # A distinct code from NO_CLIENT: "install Docker" and "install the Postgres
  # client" are different remedies, and one exit status cannot say which.
  command -v -- docker >/dev/null 2>&1 || fail NO_DOCKER "docker not found on PATH (required by Compose mode)"
fi

# ─── Compose preflight (C2) ──────────────────────────────────

compose() { docker compose "$@"; }

if [ "$MODE" = "compose" ]; then
  compose_config_err=""
  if ! compose_config_err="$(compose config --quiet 2>&1)"; then
    case "$compose_config_err" in
      *"no configuration file provided"*)
        fail NO_COMPOSE_FILE "no compose configuration under $ORIGINAL_CWD — run from the repository root"
        ;;
      *)
        fail NO_COMPOSE_FILE "docker compose could not read its configuration under $ORIGINAL_CWD: $compose_config_err"
        ;;
    esac
  fi

  # `docker compose ps --status running` exits 0 for a STOPPED service, so the
  # exit status cannot decide this predicate. The content can. Capturing into a
  # variable also keeps the shape away from `| grep -q`, which the repo's own
  # gate forbids for the SIGPIPE inversion it hides.
  running_ids=""
  ps_status=0
  running_ids="$(compose ps --status running --quiet -- "$COMPOSE_DB_SERVICE" 2>/dev/null)" || ps_status=$?
  if [ "$ps_status" -ne 0 ]; then
    fail UNKNOWN_SERVICE "compose project has no service named '$COMPOSE_DB_SERVICE'"
  fi
  if [ -z "$running_ids" ]; then
    fail DB_NOT_RUNNING "compose service '$COMPOSE_DB_SERVICE' is not running — start it first"
  fi
fi

ACHIEVED_TLS=""

verify_transport() {
  local row
  local diag
  # stderr is kept: the password lives in PGPASSFILE, so libpq's message carries
  # no credential, and it is the only text that separates a missing CA from a
  # wrong host, a rejected password, or a server with TLS switched off.
  diag="$(run_pg psql -X -Atq -d "$(conninfo_for "$FIRST_DB")" \
    -c "select ssl, coalesce(version,''), coalesce(cipher,'') from pg_stat_ssl where pid = pg_backend_pid()" 2>&1)" \
    || fail CONNECT_FAILED "could not connect to verify the transport: $diag"
  row="$diag"
  case "$row" in
    t\|*) ACHIEVED_TLS="${row#t|}" ;;
    *) fail CONNECT_FAILED "the connection is not encrypted with TLS despite a $BACKUP_TLS_MODE floor (pg_stat_ssl reports ssl=false) — a GSSAPI-encrypted or cleartext session would report this" ;;
  esac
}

# ─── Destination safety (C4) ─────────────────────────────────

dest_parent="$(nearest_existing "$BACKUP_DIR")"
[ -n "$dest_parent" ] || fail DEST_UNSAFE "cannot resolve any existing ancestor of $BACKUP_DIR"

# The git check runs on the nearest existing ancestor because BACKUP_DIR may not
# exist yet. Ambient GIT_* variables are stripped: they redirect discovery and
# would let the environment decide the verdict.
repo_top=""
dest_top=""
dest_repo_known=""
git_err=""
# LC_ALL=C on every invocation whose stderr is matched below: the "not a git
# repository" arm compares git's own message text, and a localised git says
# something else — under which an ordinary non-repository destination reads as
# "the check could not run" and the script refuses it.
if command -v git >/dev/null 2>&1; then
  repo_top="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_CEILING_DIRECTORIES LC_ALL=C \
    git -C "$(dirname -- "$0")" rev-parse --show-toplevel 2>/dev/null || true)"
  if dest_top="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_CEILING_DIRECTORIES LC_ALL=C \
      git -C "$dest_parent" rev-parse --show-toplevel 2>/dev/null)"; then
    dest_repo_known=1
  else
    # Re-run for the diagnostic rather than capture it to a file. The previous
    # form redirected stderr to /tmp/.backup-db-git-err.$$ — a name any local
    # user can predict and pre-create as a symlink, which `2>` follows and
    # truncates. It also ran before the `umask 077` below. `2>&1 >/dev/null`
    # keeps stderr and discards stdout, so nothing is written outside the
    # destination this script has audited; the extra call is read-only and
    # happens only on the failing path.
    git_err="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_CEILING_DIRECTORIES LC_ALL=C \
      git -C "$dest_parent" rev-parse --show-toplevel 2>&1 >/dev/null || true)"
    dest_top=""
    # "not a git repository" is a real ANSWER — the destination is outside any
    # worktree. Anything else (safe.directory refusal, a broken object store) is
    # the check failing to run, which is not the same thing.
    case "$git_err" in
      *"not a git repository"*|*"Not a git repository"*) dest_repo_known=1 ;;
    esac
  fi
fi

if [ -z "$dest_repo_known" ] && [ "$BACKUP_ALLOW_IN_REPO" != "true" ]; then
  # Refusing rather than warning: a guard whose result is unknown has not passed,
  # and this one exists to stop a plaintext database landing where it can be
  # committed or copied into a build context.
  if command -v git >/dev/null 2>&1; then
    fail DEST_IN_REPO "git could not determine whether $BACKUP_DIR is inside a repository (${git_err:-no output}) — resolve it, or set BACKUP_ALLOW_IN_REPO=true to proceed without the check"
  fi
  fail DEST_IN_REPO "git is not on PATH, so the in-repository destination check cannot run — install git, or set BACKUP_ALLOW_IN_REPO=true to proceed without it"
fi

if [ -n "$dest_top" ] && [ "$BACKUP_ALLOW_IN_REPO" != "true" ]; then
  if [ -n "$repo_top" ] && [ "$dest_top" = "$repo_top" ]; then
    fail DEST_IN_REPO "BACKUP_DIR is inside this repository ($dest_top) — choose a path outside it"
  fi
  fail DEST_IN_REPO "BACKUP_DIR is inside a git worktree ($dest_top) — choose a path outside it, or set BACKUP_ALLOW_IN_REPO=true"
fi
[ "$BACKUP_ALLOW_IN_REPO" = "true" ] && warn "BACKUP_ALLOW_IN_REPO=true — dumps may be committed or enter a Docker build context"

umask 077

if [ ! -e "$BACKUP_DIR" ]; then
  mkdir -m 0700 -- "$BACKUP_DIR" || fail DEST_UNSAFE "could not create $BACKUP_DIR"
fi

[ -L "$BACKUP_DIR" ] && fail DEST_UNSAFE "$BACKUP_DIR is a symlink"
[ -d "$BACKUP_DIR" ] || fail DEST_UNSAFE "$BACKUP_DIR is not a directory"

BACKUP_ROOT="$(resolve_path "$BACKUP_DIR")"
[ -n "$BACKUP_ROOT" ] || fail DEST_UNSAFE "could not resolve $BACKUP_DIR"
ROOT_IDENT="$(stat_ident "$BACKUP_ROOT")"

# umask governs only NEWLY created inodes, so from the second run onward — when
# the root already exists — it verifies nothing. Read the achieved state back.
dest_mode="$(stat_mode "$BACKUP_ROOT")"
dest_uid="$(stat_uid "$BACKUP_ROOT")"
[ "$dest_uid" = "$(id -u)" ] || fail DEST_UNSAFE "$BACKUP_ROOT is owned by uid $dest_uid, not by $(id -u)"
if [ "$(( 8#$dest_mode & 8#077 ))" -ne 0 ]; then
  fail DEST_UNSAFE "$BACKUP_ROOT has mode $dest_mode — group/other access must be absent"
fi
acl_status=0
has_extended_acl "$BACKUP_ROOT" || acl_status=$?
case "$acl_status" in
  0) fail DEST_UNSAFE "$BACKUP_ROOT carries an extended ACL, which grants access the mode bits do not show" ;;
  2) fail DEST_UNSAFE "could not read the ACL state of $BACKUP_ROOT — ls(1) failed or is not on PATH, and an unanswered check has not passed" ;;
esac
unsafe_mount=""
mount_status=0
unsafe_mount="$(mount_is_unsafe "$BACKUP_ROOT")" || mount_status=$?
if [ "$mount_status" -ne 1 ]; then
  # One escape for both non-safe verdicts. With an allowlist "unsafe" and
  # "unverified" are the same statement — a type this script has not heard of —
  # so a separate flag per verdict would be a distinction the operator cannot
  # act on differently.
  if [ "$BACKUP_ALLOW_UNVERIFIED_MOUNT" = "true" ]; then
    warn "BACKUP_ALLOW_UNVERIFIED_MOUNT=true — proceeding without a verified filesystem: $unsafe_mount"
  else
    case "$mount_status" in
      1) ;;
      0)
        case "$(uname -s)" in
          Darwin) fail DEST_UNSAFE "$BACKUP_ROOT: $unsafe_mount — macOS ignores ownership on external volumes by default; enable it with: sudo diskutil enableOwnership '$BACKUP_ROOT', or set BACKUP_ALLOW_UNVERIFIED_MOUNT=true" ;;
          *)      fail DEST_UNSAFE "$BACKUP_ROOT: $unsafe_mount — choose a filesystem that enforces ownership, or set BACKUP_ALLOW_UNVERIFIED_MOUNT=true" ;;
        esac
        ;;
      *) fail DEST_UNSAFE "could not determine whether $BACKUP_ROOT enforces ownership and mode ($unsafe_mount) — an unanswered check has not passed; df(1) and mount(8) must be on PATH (macOS keeps mount in /sbin, which cron omits), or set BACKUP_ALLOW_UNVERIFIED_MOUNT=true" ;;
    esac
  fi
fi

# Every ancestor must also be closed to other principals: a world-writable
# parent lets another local user rename the leaf away between runs.
anc="$BACKUP_ROOT"
while [ "$anc" != "/" ]; do
  anc="$(dirname -- "$anc")"
  anc_mode="$(stat_mode "$anc")"
  anc_uid="$(stat_uid "$anc")"
  # Group/other-writable is only safe when the sticky bit stops another
  # principal renaming our entry out from under us (/tmp is the archetype).
  # Ownership is NOT a substitute: a directory we own at 0777 is renameable by
  # anyone, which is precisely the sequence this check exists to prevent.
  if [ "$(( 8#$anc_mode & 8#022 ))" -ne 0 ] && [ "$(( 8#$anc_mode & 8#1000 ))" -eq 0 ]; then
    fail DEST_UNSAFE "ancestor $anc is writable by others without the sticky bit (mode $anc_mode)"
  fi
  # A directory's OWNER can rename any entry in it whenever the owner-write bit
  # is set — sticky or not. So a third-party-owned ancestor is unsafe in the
  # ordinary 0755 case too, which is what an admin creating the root and
  # chown-ing it to the operator produces.
  if [ "$anc_uid" != "0" ] && [ "$anc_uid" != "$(id -u)" ] \
     && [ "$(( 8#$anc_mode & 8#200 ))" -ne 0 ]; then
    fail DEST_UNSAFE "ancestor $anc is owned by uid $anc_uid, who can rename our entry out of it (mode $anc_mode)"
  fi
  # Mode bits do not show an ACL grant. An ancestor at 0700 with a named-user
  # ACL is writable by that user, who can then substitute the backup root.
  anc_acl_status=0
  has_extended_acl "$anc" || anc_acl_status=$?
  case "$anc_acl_status" in
    0) fail DEST_UNSAFE "ancestor $anc carries an extended ACL, which grants access the mode bits do not show" ;;
    2) fail DEST_UNSAFE "could not read the ACL state of ancestor $anc — ls(1) failed or is not on PATH, and an unanswered check has not passed" ;;
  esac
done

# Candidates are exactly the non-symlink directories directly under the root
# whose basename matches the generation stamp plus the given suffix. Everything
# else — notes/, a regular file named like a generation, .partial, .lock.d — is
# invisible to the count, not merely skipped.
list_stamped() {
  local suffix="$1" n base
  # NUL-delimited, per INV-C6e. `ls -1` writes a name containing a newline as
  # two lines, and a directory whose two halves both look like generations was
  # counted twice — which makes the pruner delete one MORE validated generation
  # than BACKUP_RETAIN permits, the same outcome the <stamp>.<digits> spelling
  # produced. Names that survive the stamp regex below contain no newline by
  # construction, so the newline-delimited protocol the callers use stays sound.
  ( cd -- "$BACKUP_ROOT" 2>/dev/null && find . -mindepth 1 -maxdepth 1 -print0 2>/dev/null ) \
  | while IFS= read -r -d '' n; do
    n="${n#./}"
    base="${n%"$suffix"}"
    [ "$base$suffix" = "$n" ] || continue
    # The optional .<pid> is the collision form the cleanup trap writes, and it
    # exists ONLY for .FAILED. Admitting it for the empty suffix would let a
    # stray <stamp>.<digits> directory count as a published generation and push
    # a real one out of the retention window.
    if [ "$suffix" = ".FAILED" ]; then
      [[ "$base" =~ ^[0-9]{8}T[0-9]{6}Z(\.[0-9]+)?$ ]] || continue
    else
      [[ "$base" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || continue
    fi
    [ -L "$BACKUP_ROOT/$n" ] && continue
    [ -d "$BACKUP_ROOT/$n" ] || continue
    printf '%s\n' "$n"
  done | sort
}

# Under the lock there can be no live writer, so any surviving .partial is an
# orphan from a killed run. It matched neither list_stamped "" nor
# list_stamped ".FAILED", so it accumulated without bound.
prune_orphaned_partials() {
  local name
  # Under the lock there is no live writer, so a surviving passfile is residue
  # from a run that died before its trap could fire.
  # One of the two sites that WANT a pattern: with the script-wide `set -f` this
  # loop would iterate the literal string once and sweep nothing, leaving the
  # credential on disk — the failure the sweep exists to prevent.
  set +f
  for name in "$BACKUP_ROOT"/.pgpass.*; do
    set -f
    [ -e "$name" ] || continue
    assert_root_unchanged
    rm -f -- "$name"
    warn "removed a credential file left by an interrupted run"
  done
  set -f
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    assert_root_unchanged
    ( cd -- "$BACKUP_ROOT" && rm -rf -- "$name" )
    warn "removed orphaned $name from an interrupted run"
  done <<EOF
$(list_stamped ".partial")
EOF
}

# One place for every removal that runs under the lock in the main flow:
# prune_orphaned_partials (both its passfile and its .partial sweep),
# prune_failed, the generation pruner, and the lock-metadata rollback. The
# comment said THREE while the rollback added in the same commit was a fourth
# that did not call it.
#
# The EXIT trap's own removals are DELIBERATELY outside it. `fail` inside the
# trap re-enters cleanup, and a skip-on-mismatch there would leave the
# credential file undeleted — the worse of the two outcomes. The residual is the
# recorded Sec-7/R51 one, bounded by the same owner-exclusive, sticky-guarded
# destination property; this comment names the boundary rather than claiming a
# completeness the code does not have.
assert_root_unchanged() {
  # $BACKUP_ROOT is what the removals traverse; $BACKUP_DIR resolves through any
  # symlink and is not the object being protected.
  [ "$(stat_ident "$BACKUP_ROOT")" = "$ROOT_IDENT" ] \
    || fail PRUNE_ABORTED "$BACKUP_DIR is no longer the directory that was audited"
}

prune_failed() {
  local keep="$BACKUP_RETAIN" names count=0 name removed=0 excess
  names="$(list_stamped ".FAILED")"
  while IFS= read -r name; do [ -n "$name" ] && count=$((count + 1)); done <<EOF
$names
EOF
  # Age first: a corpus kept "for diagnosis" past the window in which anyone
  # would diagnose it is just an extra copy of the database.
  local cutoff_days="$BACKUP_FAILED_MAX_AGE_DAYS"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    if [ -n "$(find "$BACKUP_ROOT/$name" -maxdepth 0 -type d -mtime "+$cutoff_days" -print 2>/dev/null)" ]; then
      assert_root_unchanged
      ( cd -- "$BACKUP_ROOT" && rm -rf -- "$name" )
      log "pruned failed run $name (older than ${cutoff_days}d)"
    fi
  done <<EOF
$names
EOF
  names="$(list_stamped ".FAILED")"
  count=0
  while IFS= read -r name; do [ -n "$name" ] && count=$((count + 1)); done <<EOF
$names
EOF

  excess=$((count - keep))
  [ "$excess" -gt 0 ] || return 0
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [ "$removed" -lt "$excess" ] || break
    assert_root_unchanged
    ( cd -- "$BACKUP_ROOT" && rm -rf -- "$name" )
    removed=$((removed + 1))
    log "pruned failed run $name"
  done <<EOF
$names
EOF
}

# ─── Mutual exclusion ────────────────────────────────────────
#
# flock(1) is util-linux and does not ship on macOS, the primary operator host.
# The claim is bash's own noclobber open of .lock.d/pid, not mkdir(1)'s exit
# status: uutils mkdir before 0.11 (uutils#13970, the coreutils of the Ubuntu
# 26.04 CI runner) reports success when a concurrent mkdir created the
# directory between its existence check and its create, so two runs both
# "took" the lock and dumped into one root.
LOCK_CANDIDATE="$BACKUP_ROOT/.lock.d"

# mkdir creates the container and is the fast "already held" detector: it still
# fails for a directory that existed before the call, on GNU and uutils alike.
# (mv cannot serve here — moving onto an existing directory nests inside it and
# reports success.) The window between taking the lock and recording the holder
# is closed on the READER side: a lock with no pid is treated as held.
DEFER_SIGNALS=1
if ! mkdir -- "$LOCK_CANDIDATE" 2>/dev/null; then
  holder="$(cat -- "$LOCK_CANDIDATE/pid" 2>/dev/null || true)"
  # Reclaim a lock whose holder is gone. The pid was previously written and
  # never read, so one SIGKILL, OOM or power loss disabled backups permanently —
  # a fail-closed wedge on the deployment's only backup path, discovered only
  # when someone noticed the corpus had stopped advancing.
  holder_host="$(cat -- "$LOCK_CANDIDATE/host" 2>/dev/null || true)"
  holder_start="$(cat -- "$LOCK_CANDIDATE/starttime" 2>/dev/null || true)"

  # Every uncertainty resolves toward "held". A lock with no pid, or one written
  # by a different host whose liveness we cannot test, is not evidence that the
  # holder is gone — and treating it as such lets two runs dump into one root.
  if [ -z "$holder" ]; then
    fail LOCKED "$LOCK_CANDIDATE exists but records no holder — remove it by hand if you are sure no run is active"
  fi
  if [ "$holder_host" != "$(uname -n)" ]; then
    fail LOCKED "$LOCK_CANDIDATE is held by ${holder_host:-an unknown host} (pid $holder) — liveness cannot be tested from here"
  fi
  if kill -0 "$holder" 2>/dev/null \
     && { [ -z "$holder_start" ] || [ "$holder_start" = "$(proc_starttime "$holder")" ]; }; then
    fail LOCKED "another backup run holds $LOCK_CANDIDATE (pid $holder, alive)"
  fi

  # Not reclaimed by this script, at all. Not because reclaiming cannot be made
  # atomic — a rename-to-claim is — but because no automatic rule can tell a
  # dead holder from one whose process table entry is gone while its work is
  # not: a container restarted mid-dump, a run whose pid was reused, a lock
  # written by a host this one cannot interrogate. Taking the lock on a guess
  # puts two writers in one directory. A human confirming nothing is running is
  # the only check that actually decides it.
  # %q, not hand-rolled quoting: a path containing a single quote would
  # otherwise break the command the operator is invited to paste.
  fail LOCKED "$LOCK_CANDIDATE is held by a process that is gone (pid $holder). Confirm no backup is running, then: rm -rf $(printf '%q' "$LOCK_CANDIDATE")"
fi
# The claim. Under set -C bash opens an absent target O_CREAT|O_EXCL, so of two
# runs whose mkdir both reported success the kernel lets exactly one create pid.
# O_EXCL applies only while pid is absent: a pre-existing non-regular pid is
# opened without it, and only the owner of the audited 0700 root can plant one.
# The claim's own error is kept for the INTERNAL arm: ENOSPC and EACCES need
# different fixes, and the LOCKED arm does not print it. Tracing is switched off
# inside the capture, or a `bash -x` run folds its trace lines into the one
# BACKUP_ERR line. LC_ALL=C fixes the wording the case below reads the errno
# from; bash re-reads the locale when the variable is assigned.
if ! claim_err="$( ( { set +x; } 2>/dev/null; LC_ALL=C; set -C; : > "$LOCK_CANDIDATE/pid" ) 2>&1 )"; then
  # rmdir decides, not a test of what pid is followed by a removal: it removes
  # the directory only if it is empty, i.e. nobody has claimed the directory now
  # at that path. A racer's pid (ENOTEMPTY) or a holder that already released
  # (ENOENT) makes it fail, and this run then leaves that lock alone. A wrong
  # exit status from rmdir(1) fails closed either way: rmdir(2) cannot remove a
  # claimed directory. An empty directory left behind would read as "records no
  # holder" to every later run — the wedge the rollback below exists to prevent.
  assert_root_unchanged
  if rmdir -- "$LOCK_CANDIDATE" 2>/dev/null; then
    fail INTERNAL "could not record the lock holder: $claim_err"
  fi
  # rmdir failed. The claim's errno says whether that is contention: EEXIST is a
  # racer's pid, ENOENT a lock already released — LOCKED, whatever the directory
  # looks like by now (a racer part-way through its own rm -rf has no pid left).
  # Any other errno with the directory still there and no pid is this run's own
  # failure (EROFS, EIO): say so, with the cause, rather than report a race.
  # Advisory only: nothing is removed on this reading, and the hint is rmdir,
  # which refuses a lock somebody has claimed since.
  case "$claim_err" in
    *": cannot overwrite existing file"|*": No such file or directory") ;;
    *)
      if [ -d "$LOCK_CANDIDATE" ] && [ ! -e "$LOCK_CANDIDATE/pid" ] && [ ! -L "$LOCK_CANDIDATE/pid" ]; then
        fail INTERNAL "could not record the lock holder ($claim_err), and could not remove the lock either. Confirm no backup is running, then: rmdir $(printf '%q' "$LOCK_CANDIDATE")"
      fi
      ;;
  esac
  fail LOCKED "another backup run claimed $LOCK_CANDIDATE at the same moment"
fi
LOCK_DIR="$LOCK_CANDIDATE"
# Recorded immediately, and guarded: a lock we hold but cannot describe would
# make the NEXT run unable to distinguish us from a dead holder.
record_lock_metadata() {
  printf '%s\n' "$$" > "$LOCK_DIR/pid" || return 1
  printf '%s\n' "$(uname -n)" > "$LOCK_DIR/host" || return 1
  printf '%s\n' "$(proc_starttime "$$")" > "$LOCK_DIR/starttime" || true
  return 0
}
if ! record_lock_metadata; then
  # Remove the lock we have just taken before exiting. The cleanup trap only
  # removes a lock whose pid file names us, so a failed pid write (ENOSPC on the
  # very filesystem this run is about to fill) would otherwise leave a lock no
  # run can attribute — every later run reporting "exists but records no
  # holder", a permanent wedge on the deployment's only backup path. This run's
  # noclobber claim created pid, so nothing else holds it.
  # The fourth main-flow removal, so it takes the same re-verification the
  # other three do. And the rm's own status is kept: discarding it left the
  # wedge this branch exists to prevent, on the very filesystem (ENOSPC) whose
  # failure produced the missing pid file in the first place.
  assert_root_unchanged
  if rm -rf -- "$LOCK_DIR" 2>/dev/null; then
    LOCK_DIR=""
    fail INTERNAL "could not record the lock holder"
  fi
  fail INTERNAL "could not record the lock holder, and could not remove the lock either. Confirm no backup is running, then: rm -rf $(printf '%q' "$LOCK_DIR")"
fi
deliver_deferred_signal

# ─── Dry run (C6g) ───────────────────────────────────────────

list_generations() { list_stamped ""; }

if [ "$BACKUP_DRY_RUN" = "true" ]; then
  existing="$(list_generations)"
  n=0
  while IFS= read -r g; do [ -n "$g" ] && n=$((n + 1)); done <<EOF
$existing
EOF
  # The real run adds a generation BEFORE pruning, so previewing over the
  # current count reports one deletion too few — and says "nothing will be
  # deleted" at exactly the boundary where the real run deletes one.
  total=$((n + 1))
  would_delete=$((total - BACKUP_RETAIN))
  [ "$would_delete" -lt 0 ] && would_delete=0
  log "DRY RUN — $n existing generation(s); a real run would hold $total and delete $would_delete of them"
  i=0
  while IFS= read -r g; do
    [ -n "$g" ] || continue
    [ "$i" -lt "$would_delete" ] || break
    log "DRY RUN — would delete $g"
    i=$((i + 1))
  done <<EOF
$existing
EOF
  # The same predicate the sweep uses, so the preview cannot name something the
  # run would leave alone (a regular file called notes.partial, say).
  while IFS= read -r _res; do
    [ -n "$_res" ] || continue
    log "DRY RUN — would remove residue $_res"
  done <<EOF
$(list_stamped ".partial")
EOF
  # The other site that wants a pattern — see prune_orphaned_partials.
  set +f
  for _res in "$BACKUP_ROOT"/.pgpass.*; do
    set -f
    [ -e "$_res" ] || continue
    log "DRY RUN — would remove residue $(basename -- "$_res")"
  done
  set -f
  # .FAILED is pruned by age and by count before every dump, so the preview has
  # to cover it or it understates what the run destroys. Age first, then count
  # over what REMAINS — the order the real prune uses. Counting the excess
  # against the pre-age total spends the same slot twice.
  _aged=""
  _kept=""
  while IFS= read -r _res; do
    [ -n "$_res" ] || continue
    if [ -n "$(find "$BACKUP_ROOT/$_res" -maxdepth 0 -type d -mtime "+$BACKUP_FAILED_MAX_AGE_DAYS" -print 2>/dev/null)" ]; then
      _aged="$_aged$_res"$'\n'
    else
      _kept="$_kept$_res"$'\n'
    fi
  done <<EOF
$(list_stamped ".FAILED")
EOF
  _kept_n=0
  while IFS= read -r _res; do [ -n "$_res" ] && _kept_n=$((_kept_n + 1)); done <<EOF
$_kept
EOF
  _failed_excess=$((_kept_n - BACKUP_RETAIN))
  [ "$_failed_excess" -lt 0 ] && _failed_excess=0
  while IFS= read -r _res; do
    [ -n "$_res" ] || continue
    log "DRY RUN — would prune failed run $_res (older than ${BACKUP_FAILED_MAX_AGE_DAYS}d)"
  done <<EOF
$_aged
EOF
  _i=0
  while IFS= read -r _res; do
    [ -n "$_res" ] || continue
    [ "$_i" -lt "$_failed_excess" ] || break
    log "DRY RUN — would prune failed run $_res"
    _i=$((_i + 1))
  done <<EOF
$_kept
EOF
  unset _res _aged _kept _kept_n _failed_excess _i
  log "DRY RUN — nothing was dumped and nothing was deleted"
  exit 0
fi

# Only past the dry-run exit: a preview must delete nothing. Still before this
# run creates its own passfile, which a later sweep would delete.
prune_orphaned_partials


# After the destination is verified and the lock is held: the passfile lives
# inside BACKUP_ROOT, so it cannot be created before BACKUP_ROOT exists.
{ set +x; } 2>/dev/null
if [ "$MODE" = "url" ] && [ -n "$URL_PASSWORD" ]; then
  # Inside BACKUP_ROOT, not $TMPDIR: the destination is the only directory whose
  # owner, mode, extended ACLs, mount options and ancestors this script has
  # verified, and $TMPDIR is neither declared nor audited.
  PGPASS_FILE="$(umask 077 && mktemp "$BACKUP_ROOT/.pgpass.XXXXXX")" \
    || fail INTERNAL "could not create a password file"
  # Before the write, not after. mktemp creates the file empty, so the check
  # that decides whether the mode is private can run while the file still holds
  # nothing — checking afterwards leaves the superuser password on disk for the
  # length of the window it is meant to prevent.
  assert_mode_private "$PGPASS_FILE" "the passfile"
  # Wildcards for host/port/database: the script decides those per target, and a
  # mismatch would silently fall back to no password.
  # Escape the two bytes .pgpass treats as syntax. Backslash first: escaping the
  # colon first would then have its own backslash escaped again.
  # The HOST needs the same two escapes: a bracket-stripped IPv6 literal is
  # full of colons, which .pgpass reads as its field separator.
  _pgpass_host="${URL_PGPASS_HOST//\\/\\\\}"
  _pgpass_host="${_pgpass_host//:/\\:}"
  _pgpass_pw="${URL_PASSWORD//\\/\\\\}"
  _pgpass_pw="${_pgpass_pw//:/\\:}"
  printf '%s:%s:*:*:%s\n' "${_pgpass_host:-*}" "${URL_PGPASS_PORT:-*}" "$_pgpass_pw" > "$PGPASS_FILE"
  unset _pgpass_pw _pgpass_host
  URL_PASSWORD=""
fi
[ -n "$XTRACE_WAS_ON" ] && set -x
true


# ─── Run directory ───────────────────────────────────────────

# The stamp has one-second resolution and is the generation key, so a second
# run inside the same second would collide. Waiting for the clock to advance
# keeps the name in the ^[0-9]{8}T[0-9]{6}Z$ shape the pruner matches — a suffix
# would not — and the no-clobber check before the publish stays as the backstop
# for the case this loop cannot see (another host writing the same directory).
STAMP=""
_tries=0
while [ "$_tries" -lt 5 ]; do
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  if [ ! -e "$BACKUP_ROOT/$STAMP" ] && [ ! -e "$BACKUP_ROOT/$STAMP.partial" ] \
     && [ ! -e "$BACKUP_ROOT/$STAMP.FAILED" ]; then
    break
  fi
  sleep 1
  _tries=$((_tries + 1))
  STAMP=""
done
[ -n "$STAMP" ] || fail STAMP_TAKEN "every generation stamp in the last few seconds is taken under $BACKUP_ROOT — retry"
unset _tries

RUN_FINAL="$BACKUP_ROOT/$STAMP"


# Only now, past the dry-run exit: previewing must delete nothing. Still before
# any dump, because .FAILED directories are produced only by runs that did NOT
# publish — pruning them after publication would never run in a persistently
# failing deployment, which is exactly when they accumulate.
prune_failed

# RUN_PARTIAL is what the EXIT trap removes or keeps as .FAILED, so it is set
# only once this run's mkdir has created the directory. Set before the mkdir, a
# run whose mkdir failed on someone else's .partial deleted it on the way out.
DEFER_SIGNALS=1
mkdir -- "$BACKUP_ROOT/$STAMP.partial" || fail INTERNAL "could not create $BACKUP_ROOT/$STAMP.partial"
RUN_PARTIAL="$BACKUP_ROOT/$STAMP.partial"
deliver_deferred_signal
assert_mode_private "$RUN_PARTIAL" "the run directory"

# ─── Dump ────────────────────────────────────────────────────
#
# Children get a constructed environment rather than an inherited one: libpq
# reads roughly thirty PG* variables, and a denylist of the ones remembered at
# authoring time is a member set that expands every time someone reads the
# documentation again.
run_pg() {
  local bin="$1"; shift
  local xt=""
  case "$-" in *x*) xt=1 ;; esac
  { set +x; } 2>/dev/null
  # env -i gives an allowlisted child environment, so no ambient PG* variable
  # can influence the connection — but a `PGPASSWORD=<secret>` element would
  # then be part of env(1)'s OWN argv, readable through /proc/<pid>/cmdline for
  # the life of that process. A PGPASSFILE path is not a secret, so the
  # credential travels in a mode-0600 file instead and never reaches any argv.
  env -i \
    PATH="$PATH" HOME="$HOME" LANG="${LANG:-C}" \
    ${PGPASS_FILE:+PGPASSFILE="$PGPASS_FILE"} \
    ${PGSSLROOTCERT_IN:+PGSSLROOTCERT="$PGSSLROOTCERT_IN"} \
    "$bin" "$@"
  local rc=$?
  [ -n "$xt" ] && set -x
  return $rc
}

dump_database() {
  local db="$1" out="$2"
  if [ "$MODE" = "url" ]; then
    # --create so the DATABASE TOC entry carries the database-level ACLs
    # (GRANT/REVOKE CONNECT, ALTER DATABASE SET). pg_dumpall --globals-only
    # does not emit them and a plain -Fc without --create does not either.
    run_pg pg_dump -Fc --create -d "$(conninfo_for "$db")" -f "$out"
  else
    compose exec -T -- "$COMPOSE_DB_SERVICE" \
      pg_dump -Fc --create -U "$COMPOSE_DB_SUPERUSER" -d "$db" > "$out"
  fi
}

dump_globals() {
  local out="$1"
  if [ "$MODE" = "url" ]; then
    run_pg pg_dumpall --globals-only --no-role-passwords -d "$(conninfo_for "$FIRST_DB")" -f "$out"
  else
    compose exec -T -- "$COMPOSE_DB_SERVICE" \
      pg_dumpall --globals-only --no-role-passwords -U "$COMPOSE_DB_SUPERUSER" > "$out"
  fi
}

# Count non-comment TOC entries. `pg_restore --list` always emits a block of
# ';'-prefixed header lines, so a raw line count can never reach zero and the
# check would collapse into "did the command exit 0".
toc_entries() {
  local archive="$1" listing=""
  if [ "$MODE" = "url" ]; then
    listing="$(run_pg pg_restore --list "$archive")" || return 1
  else
    # No filename argument: naming /dev/stdin makes pg_restore re-open and seek
    # a non-seekable descriptor, which fails on every valid archive. stdin is
    # its default input.
    listing="$(compose exec -T -- "$COMPOSE_DB_SERVICE" pg_restore --list < "$archive")" || return 1
  fi
  printf '%s\n' "$listing" | grep -cv '^;' || true
}

# MANIFEST is line-oriented, so a value spanning two lines becomes a second,
# bogus record. The authority is refused at parse time for exactly that reason;
# these are command outputs, which are not validated anywhere, so they are
# reduced here. Member set: every value the MANIFEST group interpolates that
# comes from a command rather than from a validated variable.
first_line() {
  # CR as well as LF. The check this cites as its precedent refuses both, and a
  # lone CR survives into the MANIFEST record it is meant to keep on one line.
  local v="${1%%$'\n'*}"
  printf '%s' "${v%%$'\r'*}"
}

# Recorded because a restore reads these archives with whatever client the
# target host has, and pg_restore refuses a format version newer than its own.
tool_version() {
  local out
  if [ "$MODE" = "url" ]; then
    out="$(run_pg "$1" --version 2>/dev/null)" || out="unknown"
  else
    out="$(compose exec -T -- "$COMPOSE_DB_SERVICE" "$1" --version 2>/dev/null)" || out="unknown"
  fi
  first_line "${out:-unknown}"
}

# Before the first thing that TOUCHES the database, not merely before the first
# dump. INV-C2a exists so a failure on a path being configured for the first
# time still says which mode and which target were attempted; emitting it after
# verify_transport meant CONNECT_FAILED — the code added for exactly that
# failure — still printed without either. Every value here is assigned in
# parse_url or read from the environment, hundreds of lines above.
if [ "$MODE" = "url" ]; then
  log "mode=url target=$URL_DISPLAY tls_floor=$BACKUP_TLS_MODE"
else
  log "mode=compose target=service:$COMPOSE_DB_SERVICE user=$COMPOSE_DB_SUPERUSER"
fi

if [ "$MODE" = "url" ]; then
  # Before the MANIFEST is written, not after: the manifest records what the
  # connection actually negotiated, and a group written first can only record
  # the unset default.
  verify_transport
  log "transport verified: $ACHIEVED_TLS"
fi

# Reconcile the configured set against what the cluster actually holds. A
# caller-supplied list turns "every database is backed up" into a claim nothing
# checks; the operator finds out at restore time otherwise.
# `datallowconn` is REPORTED, never filtered on. Using it as a WHERE condition
# hid every database with connections disabled from the enumeration, so one that
# was also absent from BACKUP_DATABASES produced no warning and a MANIFEST
# reading `not_backed_up: (none)` — the all-clear, for a database nothing was
# backing up. A database that refuses connections still holds its data, and
# `datallowconn=false` is the ordinary state of one being maintained.
#
# The flag is a one-character PREFIX rather than a second column: a datname may
# contain the field separator, and splitting on it would mis-attribute the flag.
# The name travels HEX-encoded. A quoted identifier may contain any byte but NUL,
# so a datname carrying a newline split one database into two rows — the second
# row's first byte was eaten as the connect flag, and the MANIFEST recorded a
# database that does not exist. Measured: `evil\ninjected: not a database` was
# reported as `evil` and `njected: not a database`. Such a name can never appear
# in BACKUP_DATABASES, so its row is ALWAYS one that must reach the warning,
# which is precisely the row the line-oriented transport was dropping.
#
# server_encoding, not a fixed UTF8: convert_to errors on a byte sequence that is
# not valid in the target encoding, and a SQL_ASCII cluster can hold one.
CLUSTER_DB_QUERY="select case when datallowconn then 'y' else 'n' end || encode(convert_to(datname::text, current_setting('server_encoding')), 'hex') from pg_database where not datistemplate"
cluster_dbs=""
recon_failed=""
recon_diag=""
if [ "$MODE" = "url" ]; then
  cluster_dbs="$(run_pg psql -X -Atq -d "$(conninfo_for "$FIRST_DB")" -c "$CLUSTER_DB_QUERY" 2>/dev/null)" \
    || recon_failed=1
else
  cluster_dbs="$(compose exec -T -- "$COMPOSE_DB_SERVICE" \
    psql -X -Atq -U "$COMPOSE_DB_SUPERUSER" -d postgres -c "$CLUSTER_DB_QUERY" 2>/dev/null)" \
    || recon_failed=1
fi
# A query that succeeded always returns at least the database it connected to,
# so an empty result is the reconciliation not having happened.
[ -n "$recon_failed" ] || [ -n "$cluster_dbs" ] || recon_failed=1
if [ -n "$recon_failed" ]; then
  # Re-run for the diagnostic only, and only on the failing path — the same
  # shape the in-repo git check uses, for the same reason: no temp file.
  if [ "$MODE" = "url" ]; then
    recon_diag="$(run_pg psql -X -Atq -d "$(conninfo_for "$FIRST_DB")" -c "$CLUSTER_DB_QUERY" 2>&1 >/dev/null || true)"
  else
    recon_diag="$(compose exec -T -- "$COMPOSE_DB_SERVICE" \
      psql -X -Atq -U "$COMPOSE_DB_SUPERUSER" -d postgres -c "$CLUSTER_DB_QUERY" 2>&1 >/dev/null || true)"
  fi
fi

unlisted=""
if [ -n "$recon_failed" ]; then
  # Recorded as unknown, not as "(none)". `(none)` is a legitimate value of this
  # field's own domain, so writing it here made a check that never ran
  # indistinguishable from one that passed — on the field whose entire job is to
  # tell the operator what the corpus is missing.
  warn "could not enumerate the cluster's databases (${recon_diag:-no diagnostic}) — this run cannot tell whether a database is missing from BACKUP_DATABASES"
else
  while IFS= read -r _row; do
    [ -n "$_row" ] || continue
    _conn="${_row:0:1}"
    _hex="${_row:1}"
    # The whole ROW's shape, not just the payload's charset. Validated BEFORE the
    # membership test, because the `case` below consumes the payload as a GLOB
    # PATTERN: `*` matched every member and silently dropped a real database.
    # And the flag and the length matter as much as the alphabet — a row of
    # `x616263` had its bad flag discarded and its payload decoded to `abc`,
    # putting a database that does not exist into the MANIFEST. That is the
    # class the hex transport exists to close, reached through the other end.
    _malformed=""
    case "$_conn" in y|n) ;; *) _malformed=1 ;; esac
    case "$_hex" in ""|*[!0-9a-f]*) _malformed=1 ;; esac
    [ $(( ${#_hex} % 2 )) -eq 0 ] || _malformed=1
    if [ -n "$_malformed" ]; then
      warn "the cluster enumeration returned a malformed row; the reconciliation is incomplete"
      recon_failed=1
      break
    fi
    # Compared as HEX, never decoded: decoding first would put a control
    # character into a variable whose only remaining uses are the log and the
    # MANIFEST. DB_SET_HEX, not `" $BACKUP_DATABASES "`: one tokenisation, the
    # one that validated the names.
    case "$DB_SET_HEX" in
      *" $_hex "*) continue ;;
    esac
    _cdb="$(display_of "$_hex")"
    # `postgres` is reported like any other. It is the maintenance database and
    # usually holds nothing, but "usually" is not a property this script can
    # check, and the operator silences it by naming it in BACKUP_DATABASES.
    if [ "$_conn" = "n" ]; then
      unlisted="$unlisted $_cdb[no-connect]"
      warn "database '$_cdb' exists in the cluster but is not in BACKUP_DATABASES — it is NOT being backed up (connections to it are currently disabled)"
    else
      unlisted="$unlisted $_cdb"
      warn "database '$_cdb' exists in the cluster but is not in BACKUP_DATABASES — it is NOT being backed up"
    fi
  done <<EOF
$cluster_dbs
EOF
  unset _cdb _conn _hex _malformed _row
fi

MANIFEST="$RUN_PARTIAL/MANIFEST"
{
  printf 'script: scripts/backup-db.sh\n'
  printf 'taken_at: %s\n' "$STAMP"
  printf 'hostname: %s\n' "$(first_line "$(uname -n)")"
  printf 'mode: %s\n' "$MODE"
  if [ "$MODE" = "url" ]; then
    printf 'target: %s\n' "$URL_DISPLAY"
    printf 'tls_floor: %s\n' "$BACKUP_TLS_MODE"
  else
    printf 'target: compose service %s\n' "$COMPOSE_DB_SERVICE"
  fi
  printf 'pg_dump_version: %s\n' "$(tool_version pg_dump)"
  printf 'pg_restore_version: %s\n' "$(tool_version pg_restore)"
  printf 'validated_at: %s\n' "$([ "$MODE" = "url" ] && printf host || printf 'compose service %s' "$COMPOSE_DB_SERVICE")"
  if [ -n "$recon_failed" ]; then
    # Parenthesised, like `(none)`: display_of emits only identifier-shaped
    # names or `hex:<digits>`, so neither sentinel can collide with a real one.
    # A bare `unknown` CAN — it is a name BACKUP_DATABASES itself accepts.
    printf 'not_backed_up: (unknown — cluster enumeration failed)\n'
  else
    printf 'not_backed_up:%s\n' "${unlisted:- (none)}"
  fi
  [ "$MODE" = "url" ] && printf 'achieved_tls: %s\n' "$(first_line "${ACHIEVED_TLS:-unknown}")"
} > "$MANIFEST"
assert_mode_private "$MANIFEST" "the MANIFEST"


for db in $BACKUP_DATABASES; do
  archive="$RUN_PARTIAL/$db.dump"
  log "dumping $db"
  dump_database "$db" "$archive" || fail DUMP_FAILED "pg_dump failed for database $db"
  [ -s "$archive" ] || fail DUMP_FAILED "pg_dump produced an empty archive for $db"
  assert_mode_private "$archive" "the archive $db.dump"

  KEEP_PARTIAL_AS_FAILED=1
  entries="$(toc_entries "$archive")" || fail VALIDATE_FAILED "pg_restore could not read $db.dump"
  KEEP_PARTIAL_AS_FAILED=""

  # Zero entries is a legitimate state — jackson before its first boot — not a
  # corruption signal. Record it and say so loudly rather than failing a run
  # whose other members are good.
  [ "$entries" -eq 0 ] && warn "$db.dump contains no restorable entries (empty database?)"
  printf 'member: %s size=%s entries=%s\n' "$db.dump" "$(wc -c < "$archive" | tr -d ' ')" "$entries" >> "$MANIFEST"
done

log "dumping cluster globals"
GLOBALS="$RUN_PARTIAL/globals.sql"
dump_globals "$GLOBALS" || fail DUMP_FAILED "pg_dumpall failed for cluster globals"
[ -s "$GLOBALS" ] || fail DUMP_FAILED "pg_dumpall produced an empty globals.sql"
assert_mode_private "$GLOBALS" "globals.sql"

# globals.sql is plain SQL, so pg_restore is not its reader. This is structural
# assurance only — the trailing marker detects truncation, the role count
# detects an empty result — and the docs say so rather than letting INV-C5a's
# universal claim stand over a member it does not reach.
globals_tail="$(tail -n 5 -- "$GLOBALS")"
case "$globals_tail" in
  *"PostgreSQL database cluster dump complete"*) ;;
  *) KEEP_PARTIAL_AS_FAILED=1; fail VALIDATE_FAILED "globals.sql is missing its completion marker (truncated?)" ;;
esac
role_count="$(grep -c '^CREATE ROLE' -- "$GLOBALS" || true)"
[ "$role_count" -ge 1 ] || { KEEP_PARTIAL_AS_FAILED=1; fail VALIDATE_FAILED "globals.sql declares no roles"; }
printf 'member: globals.sql size=%s roles=%s structural_check_only=true\n' \
  "$(wc -c < "$GLOBALS" | tr -d ' ')" "$role_count" >> "$MANIFEST"

# ─── Publish ─────────────────────────────────────────────────

# `mv a b` where b is a directory moves a INTO b. INV-C4e's protection was the
# bare mkdir of the .partial (whose exit status uutils mkdir before 0.11 does not
# make exclusive either — the lock is what keeps a second same-host writer out),
# which a collision at the PUBLISH step walks past:
# the run nested itself inside the existing generation and reported success.
[ -e "$RUN_FINAL" ] && fail INTERNAL "$RUN_FINAL already exists — refusing to publish over it"
mv -- "$RUN_PARTIAL" "$RUN_FINAL" || fail INTERNAL "could not publish $RUN_FINAL"
RUN_PUBLISHED="$RUN_FINAL"
RUN_PARTIAL=""
log "published $RUN_FINAL"

# ─── Prune generations (C6) ──────────────────────────────────
#
# The run just published is excluded by resolved path, not by assuming it sorts
# newest: a clock step or two hosts sharing one BACKUP_DIR can make it the
# oldest name, and with BACKUP_RETAIN=1 a name-ordered pruner deletes the
# backup it has just validated and exits 0.
published_real="$(resolve_path "$RUN_PUBLISHED")"

candidates=""
cand_count=0
while IFS= read -r g; do
  [ -n "$g" ] || continue
  [ "$(resolve_path "$BACKUP_ROOT/$g")" = "$published_real" ] && continue
  candidates="$candidates$g"$'\n'
  cand_count=$((cand_count + 1))
done <<EOF
$(list_generations)
EOF

# +1 for the published run, which is kept and is not a candidate.
to_delete=$((cand_count + 1 - BACKUP_RETAIN))
[ "$to_delete" -lt 0 ] && to_delete=0

if [ "$to_delete" -gt 0 ]; then
  deleted=0
  while IFS= read -r g; do
    [ -n "$g" ] || continue
    [ "$deleted" -lt "$to_delete" ] || break
    # Re-verify that the root the name will resolve through is still the root
    # that was audited. `rm` re-walks every component by name, so a swap
    # between the scan and the removal lands the deletion elsewhere.
    # Identity, not path text: a rename-and-recreate leaves `cd … && pwd -P`
    # byte-identical while the directory `rm` will walk into is a different
    # object. Comparing the strings could never detect the swap the surrounding
    # comment describes.
    assert_root_unchanged
    ( cd -- "$BACKUP_ROOT" && rm -rf -- "$g" ) || fail PRUNE_ABORTED "could not remove generation $g"
    deleted=$((deleted + 1))
    log "pruned generation $g"
  done <<EOF
$candidates
EOF
fi

# Success is conditional on the artifact still existing, not on the dump having
# once succeeded.
[ -d "$RUN_PUBLISHED" ] || fail RUN_VANISHED "$RUN_PUBLISHED disappeared during pruning"
for db in $BACKUP_DATABASES; do
  [ -s "$RUN_PUBLISHED/$db.dump" ] || fail RUN_VANISHED "$RUN_PUBLISHED/$db.dump is missing"
done
[ -s "$RUN_PUBLISHED/globals.sql" ] || fail RUN_VANISHED "$RUN_PUBLISHED/globals.sql is missing"

log "OK — $RUN_PUBLISHED"
