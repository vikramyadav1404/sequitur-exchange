------------------------------ MODULE Recovery ------------------------------
(***************************************************************************)
(* The durable exchange of Sequitur (DECISIONS D37-D41, D49): one process, *)
(* a log file and snapshot files on a disk that forgets what was not       *)
(* fsynced. TLC tries every order of commands, snapshots, power cuts,      *)
(* process deaths and one damaged log record, within the bounds in         *)
(* Recovery.cfg.                                                           *)
(*                                                                         *)
(* Events are the numbers 1, 2, 3, ... in the order they are submitted;    *)
(* each number is used once. The engine state is the list of events that   *)
(* were applied. (A count would not do: after the log was cut, "3 events"  *)
(* can mean two different histories.)                                      *)
(*                                                                         *)
(* docs/tla.md maps every action to its function in src/.                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
  MaxEvents,     \* how many events are submitted in total
  Policies,      \* fsync policies to try: 1 = per-event, N > 1 = batch:N, 0 = none
  MaxPowerCuts,  \* how often each fault may happen
  MaxDeaths,
  MaxDamage,
  Skip           \* steps that a broken variant leaves out; {} in the real model

VARIABLES
  policy,        \* the policy of this run
  \* --- the disk, twice: as the process sees it, and what a power cut can't take away
  log,           \* log records [seq, event, good]; good = FALSE: torn or damaged, the checksum fails
  diskLog,       \* the log at its last fsync
  logName,       \* "none", "created" (by this start), "cached" (by an earlier start), "durable"
  snaps,         \* snapshot files under their real name [at, state, synced, whole]
  diskSnaps,     \* the same at the last fsync of the directory
  \* --- the process
  pc,            \* what it does next; "down" = not running
  state,         \* events applied
  pending,       \* records appended since the last fsync, as far as this process knows
  \* --- bookkeeping for the invariants; the exchange does not have these
  next,          \* number of the next event
  acked,         \* events that a client knows to be accepted
  flushed,       \* how many of them the last snapshot or restart made durable
  promise,       \* while down: how many of them the next recovery must bring back
  damagedFrom,   \* first damaged record since the last recovery, 0 = none
  faults         \* faults so far [cuts, deaths, damage]

process == <<pc, state, pending>>
disk    == <<log, diskLog, logName, snaps, diskSnaps>>
ghosts  == <<next, acked, flushed, promise, damagedFrom>>
vars    == <<policy, disk, process, ghosts, faults>>

Garbage == 0     \* what a damaged record reads as when nobody checks it
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b
Does(step) == step \notin Skip

Events(records) == [i \in 1..Len(records) |-> records[i].event]

(* scanLog: the longest prefix of good records with the right numbers. *)
Usable(records, i) == records[i].good /\ records[i].seq = i
GoodPrefix(records) ==
  LET n == CHOOSE k \in 0..Len(records) :
             /\ \A i \in 1..k : Usable(records, i)
             /\ k = Len(records) \/ ~Usable(records, k + 1)
  IN  SubSeq(records, 1, n)

(* What recovery reads from the log. Without the check, a damaged record is read as garbage. *)
ReadLog ==
  IF Does("check-records") THEN GoodPrefix(log)
  ELSE [i \in 1..Len(log) |-> [log[i] EXCEPT !.event = IF log[i].good THEN @ ELSE Garbage]]

FirstBad(records) == IF GoodPrefix(records) = records THEN 0 ELSE Len(GoodPrefix(records)) + 1

Recovering == pc \in {"sync-log", "set-aside", "sync-dir", "load"}
Running    == pc # "down" /\ ~Recovering

Init ==
  /\ policy \in Policies
  /\ log = <<>> /\ diskLog = <<>> /\ logName = "none"
  /\ snaps = {} /\ diskSnaps = {}
  /\ pc = "down" /\ state = <<>> /\ pending = 0
  /\ next = 1 /\ acked = <<>> /\ flushed = 0 /\ promise = 0 /\ damagedFrom = 0
  /\ faults = [cuts |-> 0, deaths |-> 0, damage |-> 0]

-----------------------------------------------------------------------------
(* Commands: log first, then apply (DurableExchange.submit). *)

Append1 ==
  /\ pc = "ready" /\ next <= MaxEvents
  /\ log' = Append(log, [seq |-> Len(state) + 1, event |-> next, good |-> TRUE])
  /\ next' = next + 1
  /\ pending' = pending + 1
  /\ pc' = "logged"
  /\ UNCHANGED <<policy, diskLog, logName, snaps, diskSnaps, state, acked, flushed, promise, damagedFrom, faults>>

FsyncIsDue == policy > 0 /\ pending >= policy

(* fsync if the policy asks for it, then apply and answer. A failed fsync stops the exchange, which is *)
(* the same as Die just before this step.                                                              *)
ApplyAndAnswer ==
  /\ pc = "logged"
  /\ IF FsyncIsDue THEN diskLog' = log /\ pending' = 0 ELSE UNCHANGED <<diskLog, pending>>
  /\ state' = Append(state, log[Len(log)].event)
  /\ acked' = Append(acked, log[Len(log)].event)
  /\ pc' = "ready"
  /\ UNCHANGED <<policy, log, logName, snaps, diskSnaps, next, flushed, promise, damagedFrom, faults>>

(* Broken variant only: the fsync fails, the command is not applied, and the exchange takes the next one. *)
CarryOnAfterFailedFsync ==
  /\ ~Does("stop-after-failed-fsync")
  /\ pc = "logged" /\ FsyncIsDue
  /\ pc' = "ready"
  /\ UNCHANGED <<policy, disk, state, pending, ghosts, faults>>

-----------------------------------------------------------------------------
(* Snapshots: flush the log, temp file, fsync it, rename it, fsync the directory (writeSnapshot). *)

FlushAndWriteTemp ==
  /\ pc = "ready" /\ Len(state) > 0
  /\ IF pending > 0 /\ Does("flush-before-snapshot")
       THEN diskLog' = log /\ pending' = 0
       ELSE UNCHANGED <<diskLog, pending>>
  /\ pc' = "temp-written"
  /\ UNCHANGED <<policy, log, logName, snaps, diskSnaps, state, ghosts, faults>>

FsyncTemp ==
  /\ pc = "temp-written" /\ Does("fsync-temp-file")
  /\ pc' = "temp-synced"
  /\ UNCHANGED <<policy, disk, state, pending, ghosts, faults>>

RenameTemp ==
  /\ pc = IF Does("fsync-temp-file") THEN "temp-synced" ELSE "temp-written"
  /\ snaps' = {s \in snaps : s.at # Len(state)}
              \cup {[at |-> Len(state), state |-> state, synced |-> pc = "temp-synced", whole |-> TRUE]}
  /\ pc' = "renamed"
  /\ UNCHANGED <<policy, log, diskLog, logName, diskSnaps, state, pending, ghosts, faults>>

FsyncDirectory ==
  /\ pc = "renamed"
  /\ diskSnaps' = snaps /\ logName' = "durable"
  /\ flushed' = Len(state)
  /\ pc' = "ready"
  /\ UNCHANGED <<policy, log, diskLog, snaps, state, pending, next, acked, promise, damagedFrom, faults>>

-----------------------------------------------------------------------------
(* Recovery (recover): each step can be cut short by a power cut or by the death of the process. *)

CutLog ==
  /\ pc = "down"
  /\ log' = ReadLog
  /\ logName' = IF logName = "none" THEN "created" ELSE logName
  /\ pc' = IF Does("fsync-log-on-recovery") \/ log # ReadLog THEN "sync-log" ELSE "set-aside"
  /\ UNCHANGED <<policy, diskLog, snaps, diskSnaps, state, pending, ghosts, faults>>

FsyncLogAgain ==
  /\ pc = "sync-log"
  /\ diskLog' = log
  /\ pc' = "set-aside"
  /\ UNCHANGED <<policy, log, logName, snaps, diskSnaps, state, pending, ghosts, faults>>

(* Rename every snapshot beyond the log to *.stale, which here means: it is gone from `snaps`. *)
SetStaleAside ==
  /\ pc = "set-aside"
  /\ snaps' = IF Does("set-stale-aside") THEN {s \in snaps : s.at <= Len(log)} ELSE snaps
  /\ pc' = IF Does("fsync-directory-on-recovery") \/ logName = "created" \/ snaps' # snaps THEN "sync-dir" ELSE "load"
  /\ UNCHANGED <<policy, log, diskLog, logName, diskSnaps, state, pending, ghosts, faults>>

FsyncDirectoryAgain ==
  /\ pc = "sync-dir"
  /\ diskSnaps' = snaps /\ logName' = "durable"
  /\ pc' = "load"
  /\ UNCHANGED <<policy, log, diskLog, snaps, state, pending, ghosts, faults>>

(* The newest whole snapshot that is not beyond the log, then the records after it. *)
Recovered ==
  LET usable == {s \in snaps : s.whole /\ s.at <= Len(log)}
      newest == CHOOSE s \in usable : \A t \in usable : t.at <= s.at
  IN  IF usable = {} THEN Events(log)
      ELSE newest.state \o SubSeq(Events(log), newest.at + 1, Len(log))

LoadAndReplay ==
  /\ pc = "load"
  /\ state' = Recovered
  /\ acked' = Recovered            \* clients can see this state from now on
  /\ flushed' = Len(Recovered)
  /\ pending' = 0
  /\ promise' = 0
  /\ damagedFrom' = FirstBad(log)   \* 0, unless a record was damaged after the log was read
  /\ pc' = "ready"
  /\ UNCHANGED <<policy, disk, next, faults>>

-----------------------------------------------------------------------------
(* Faults. *)

(* How many acknowledged events the policy protects from a power cut. *)
Protected ==
  CASE policy = 1 -> Len(acked)
    [] policy > 1 -> Max(flushed, IF Len(acked) >= policy THEN Len(acked) - (policy - 1) ELSE 0)
    [] policy = 0 -> flushed

(* The process dies (or an fsync failed and it stopped). The operating system still has all it wrote. *)
Die ==
  /\ pc # "down" /\ faults.deaths < MaxDeaths
  /\ faults' = [faults EXCEPT !.deaths = @ + 1]
  /\ promise' = IF Running THEN Len(acked) ELSE promise
  /\ logName' = IF logName = "created" THEN "cached" ELSE logName
  /\ pc' = "down" /\ state' = <<>> /\ pending' = 0
  /\ UNCHANGED <<policy, log, diskLog, snaps, diskSnaps, next, acked, flushed, damagedFrom>>

(* The log after a power cut: what was fsynced, plus any part of the rest; the last record can be torn. *)
(* If the log was cut and that was not fsynced yet, the old end can come back.                          *)
LogsAfterPowerCut ==
  IF Len(log) >= Len(diskLog)
    THEN {SubSeq(log, 1, k) : k \in Len(diskLog)..Len(log)}
         \cup {Append(SubSeq(log, 1, k - 1), [log[k] EXCEPT !.good = FALSE]) : k \in (Len(diskLog) + 1)..Len(log)}
    ELSE {log, diskLog}

(* Snapshot names after a power cut: a name that was changed since the last fsync of the directory is  *)
(* either the old one or the new one. A file that was not fsynced itself is torn.                      *)
SnapsAfterPowerCut ==
  LET all == snaps \cup diskSnaps
      Names(S) == {s.at : s \in S}
      ok(S) == /\ snaps \cap diskSnaps \subseteq S
               /\ \A a, b \in S : a.at = b.at => a = b
               /\ Names(snaps) \cap Names(diskSnaps) \subseteq Names(S)
  IN  {{[s EXCEPT !.whole = s.whole /\ s.synced, !.synced = TRUE] : s \in S} : S \in {T \in SUBSET all : ok(T)}}

PowerCut ==
  /\ faults.cuts < MaxPowerCuts
  /\ faults' = [faults EXCEPT !.cuts = @ + 1]
  /\ promise' = IF Running THEN Protected ELSE Min(promise, Protected)
  /\ \/ /\ logName # "none"
        /\ \E l \in LogsAfterPowerCut : log' = l /\ diskLog' = l
        /\ logName' = "durable"
     \/ /\ logName # "durable"       \* the name of the file was never fsynced: the file is gone
        /\ log' = <<>> /\ diskLog' = <<>> /\ logName' = "none"
  /\ \E S \in SnapsAfterPowerCut : snaps' = S /\ diskSnaps' = S
  /\ pc' = "down" /\ state' = <<>> /\ pending' = 0
  /\ UNCHANGED <<policy, next, acked, flushed, damagedFrom>>

(* A bit flips in log record i, on the disk and in the cache. *)
Damage ==
  /\ faults.damage < MaxDamage
  /\ faults' = [faults EXCEPT !.damage = @ + 1]
  /\ \E i \in 1..Len(log) :
       /\ log[i].good
       /\ log' = [log EXCEPT ![i].good = FALSE]
       /\ diskLog' = IF i <= Len(diskLog) THEN [diskLog EXCEPT ![i].good = FALSE] ELSE diskLog
       /\ damagedFrom' = IF damagedFrom = 0 THEN i ELSE Min(damagedFrom, i)
  /\ UNCHANGED <<policy, logName, snaps, diskSnaps, process, next, acked, flushed, promise>>

-----------------------------------------------------------------------------
Next ==
  \/ Append1 \/ ApplyAndAnswer \/ CarryOnAfterFailedFsync
  \/ FlushAndWriteTemp \/ FsyncTemp \/ RenameTemp \/ FsyncDirectory
  \/ CutLog \/ FsyncLogAgain \/ SetStaleAside \/ FsyncDirectoryAgain \/ LoadAndReplay
  \/ Die \/ PowerCut \/ Damage

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* What TLC checks. *)

Records == [seq : 1..MaxEvents, event : 0..MaxEvents, good : BOOLEAN]
TypeOK ==
  /\ log \in Seq(Records) /\ diskLog \in Seq(Records)
  /\ logName \in {"none", "created", "cached", "durable"}
  /\ \A s \in snaps \cup diskSnaps : s.at = Len(s.state) /\ s.synced \in BOOLEAN /\ s.whole \in BOOLEAN
  /\ \A a, b \in snaps : a.at = b.at => a = b
  /\ pc \in {"down", "sync-log", "set-aside", "sync-dir", "load", "ready", "logged", "temp-written", "temp-synced", "renamed"}
  /\ next \in 1..(MaxEvents + 1) /\ pending \in 0..MaxEvents

(* After recovery, and as long as the exchange runs, the state is exactly the events of the log. *)
StateIsTheLog == pc = "ready" => state = Events(log)

(* Recovery never applies a torn or damaged record. *)
NoGarbageApplied == \A i \in 1..Len(state) : state[i] # Garbage

(* The promised events are still in the log, unchanged and in order. A damaged record excuses itself   *)
(* and everything after it.                                                                            *)
Owed == IF damagedFrom = 0 THEN promise ELSE Min(promise, damagedFrom - 1)
PromiseKept ==
  ~Running => LET onDisk == Events(GoodPrefix(log))
              IN  Len(onDisk) >= Owed /\ \A i \in 1..Owed : onDisk[i] = acked[i]

(* After a power cut no snapshot is ahead of the log (unless the log was damaged and has to be cut). *)
NoSnapshotAhead == pc = "down" /\ damagedFrom = 0 => \A s \in snaps : s.at <= Len(GoodPrefix(log))

(* A file under a real snapshot name is always complete. *)
SnapshotsAreWhole == pc = "down" => \A s \in snaps : s.whole
=============================================================================
