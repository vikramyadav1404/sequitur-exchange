------------------------------ MODULE Cluster ------------------------------
(***************************************************************************)
(* Three machines that keep one history (DECISIONS D83, D84). This is the  *)
(* protocol of src/cluster/member.ts: Raft's terms, votes and rule for     *)
(* committing, but only an operator makes a machine stand for election,    *)
(* followers ask the leader for entries, and an empty machine can take the *)
(* place of one that has burned.                                           *)
(*                                                                         *)
(* Messages are a set. A message can stay in it after it has arrived, so   *)
(* it can come twice, late, in another order, or never. Two machines that  *)
(* can't reach each other are two machines whose messages do not arrive,   *)
(* so every partition of the network is one of the behaviours here.        *)
(*                                                                         *)
(* docs/tla.md maps every action to its function in src/.                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxTerm,       \* the first leader has term 1
  MaxOrders,
  MaxRestarts,
  MaxBurnt,      \* one after the other
  MaxOld,        \* so many times somebody puts an old copy of a disk back
  MaxMsgs,       \* messages on their way at the same time
  Later,         \* TRUE: begin after two changes of the leader, see LaterStart
  Skip           \* rules that a broken variant leaves out; {} in the real model

Nodes == 1..3
NoVote == <<0, 0>>
Perhaps == <<9, 9>>   \* it may have voted, and not know it any more
Start0 == [at |-> 0, t |-> 0]
NoQuestion == [at |-> 0, term |-> 0]
Does(rule) == rule \notin Skip
Max(a, b) == IF a > b THEN a ELSE b
Min(a, b) == IF a < b THEN a ELSE b

VARIABLES
  \* --- what a machine knows, and what of it is on its disk: [term, vote, log, joined]
  mem, disk,     \* vote: <<machine, life>>, NoVote or Perhaps. log: a sequence of [t, order]; order 0 begins a term
  life,          \* a machine that takes the place of another one is somebody else
  \* --- only in the memory
  role,          \* "follower", "candidate", "leader"
  commit,        \* how many entries it knows to be committed
  peer,          \* of a leader: what it knows about the others [life, has, whole, joined]
  heard,         \* of an empty machine: who has told it his term
  sure,          \* FALSE after a start, until both others have said what they know
  told,          \* what they have said so far: a set of <<machine, the end of its log>>
  floor,         \* the most of that
  starts,        \* so many times it has started
  asked,         \* the question that has no answer yet: [at, term]
  \* --- the network
  msgs,
  \* --- bookkeeping for the invariants; the machines do not have these
  committed,     \* every entry that some machine has known to be committed: [e, in], `in` is the term in which it was first
  clash,         \* TRUE: another entry became committed at the same place
  led,           \* the machines that have led a term: a set of <<term, machine, life>>
  sent, faults   \* orders so far; [restarts, burnt, old]

ghosts == <<committed, clash, led>>
recall == <<sure, told, floor, starts>>
vars   == <<mem, disk, life, role, commit, peer, heard, asked, recall, msgs, ghosts, sent, faults>>

\* ---------- helpers ----------

Last(log)  == Len(log)
TermAt(log, i) == IF i = 0 THEN 0 ELSE log[i].t
Nobody     == [life |-> 0, start |-> 0, has |-> 0, whole |-> 0, joined |-> FALSE, known |-> FALSE]
Counts(n)  == (mem[n].joined \/ ~Does("empty")) /\ sure[n]
End(log)   == [at |-> Last(log), t |-> TermAt(log, Last(log))]
Before(a, b) == a.t < b.t \/ (a.t = b.t /\ a.at < b.at)
Newest(a, b) == IF Before(a, b) THEN b ELSE a
\* What it has itself, or what one of the others had when it started: it may have had that as well.
Most(n)    == IF Does("floor") THEN Newest(End(mem[n].log), floor[n]) ELSE End(mem[n].log)

\* What a machine writes down. It is on its disk before anybody hears of it.
Save(n, m) ==
  /\ mem' = [mem EXCEPT ![n] = m]
  /\ disk' = IF Does("disk") THEN [disk EXCEPT ![n] = m] ELSE disk

\* Every message has the newest term that its sender knows. Whoever hears of a newer one follows it.
Newer(n, t) == t > mem[n].term
Heard(n, t) == IF Newer(n, t) THEN [mem[n] EXCEPT !.term = t, !.vote = IF mem[n].joined THEN NoVote ELSE Perhaps] ELSE mem[n]
\* What is only in the memory, after that.
Settle(n, t) ==
  IF Newer(n, t)
  THEN /\ role' = [role EXCEPT ![n] = "follower"]
       /\ peer' = [peer EXCEPT ![n] = [m \in Nodes |-> Nobody]]
  ELSE UNCHANGED <<role, peer>>

Send(new, old) == /\ msgs' = (msgs \ old) \cup new
                  /\ Cardinality(msgs') <= MaxMsgs
\* A message that has arrived can stay on its way as well, and arrive again.
Gone(m) == {{m}, {}}

\* Entries 1 to k of this log are committed now.
Commit(log, k, t) ==
  LET same == \A i \in 1..Min(k, Len(committed)) : committed[i].e = log[i]
  IN /\ clash' = (clash \/ ~same)
     /\ committed' = IF k <= Len(committed) THEN committed
                     ELSE committed \o [i \in 1..(k - Len(committed)) |-> [e |-> log[Len(committed) + i], in |-> t]]

\* ---------- the start: machine 1 leads in term 1, and everybody has its first entry ----------

Entry(t, order) == [t |-> t, order |-> order]
Begin(t) == Entry(t, 0)
FirstStart(n) == [term |-> 1, vote |-> <<1, 0>>, log |-> <<Begin(1)>>, joined |-> TRUE]
\* A situation that takes many steps from the first one, so that TLC does not have to look for the way: machine 1 had written order 1 in term 1,
\* and nobody else had it. Machine 2 led in term 2, and nobody else had its first entry. Now machine 1 leads again, in term 3. This is where
\* figure 8 of the Raft paper begins.
LaterStart(n) ==
  [term |-> 3, vote |-> IF n = 2 THEN NoVote ELSE <<1, 0>>, joined |-> TRUE,
   log |-> CASE n = 1 -> <<Begin(1), Entry(1, 1), Begin(3)>> [] n = 2 -> <<Begin(1), Begin(2)>> [] n = 3 -> <<Begin(1)>>]
FirstPeer == [life |-> 0, start |-> 0, has |-> 1, whole |-> 1, joined |-> TRUE, known |-> TRUE]
Init ==
  /\ mem = [n \in Nodes |-> IF Later THEN LaterStart(n) ELSE FirstStart(n)]
  /\ disk = mem
  /\ life = [n \in Nodes |-> 0]
  /\ role = [n \in Nodes |-> IF n = 1 THEN "leader" ELSE "follower"]
  /\ commit = [n \in Nodes |-> 1]
  /\ peer = [n \in Nodes |-> [m \in Nodes |-> IF n = 1 /\ m # 1 /\ ~Later THEN FirstPeer ELSE Nobody]]
  /\ heard = [n \in Nodes |-> {}]
  /\ asked = [n \in Nodes |-> NoQuestion]
  /\ sure = [n \in Nodes |-> TRUE] /\ told = [n \in Nodes |-> {}] /\ floor = [n \in Nodes |-> Start0]
  /\ starts = [n \in Nodes |-> 0]
  /\ msgs = {}
  /\ committed = <<[e |-> Begin(1), in |-> 1]>>
  /\ clash = FALSE
  /\ led = IF Later THEN {<<1, 1, 0>>, <<2, 2, 0>>, <<3, 1, 0>>} ELSE {<<1, 1, 0>>}
  /\ sent = IF Later THEN 1 ELSE 0
  /\ faults = [restarts |-> 0, burnt |-> 0, old |-> 0]

\* ---------- the leader ----------

\* An order comes, for the first time or again. The leader looks for it in its whole journal.
ProposeAt(n) ==
  /\ role[n] = "leader"
  /\ \E order \in 1..Min(MaxOrders, sent + 1) :
       /\ LET known == IF Does("number") THEN mem[n].log ELSE SubSeq(mem[n].log, 1, commit[n])
          IN \A i \in 1..Len(known) : known[i].order # order
       /\ sent' = Max(sent, order)
       /\ Save(n, [mem[n] EXCEPT !.log = Append(@, [t |-> mem[n].term, order |-> order])])
  /\ UNCHANGED <<life, role, commit, peer, heard, asked, recall, msgs, ghosts, faults>>

\* "Everything up to entry m.at is on my disk, and it is from term m.t." The leader compares, counts, commits, and answers with what comes next.
AnswerAt(n) ==
  \E m \in msgs :
    /\ m.type = "ask" /\ m.to = n
    /\ LET me    == Heard(n, m.term)
           leads == role[n] = "leader" /\ (~Newer(n, m.term) \/ ~Does("fence"))
           log   == mem[n].log
           fits  == m.at <= Last(log) /\ TermAt(log, m.at) = m.t
           old   == peer[n][m.from]
           same  == old.known /\ old.life = m.life /\ (old.start = m.start \/ ~Does("start"))
           this  == IF same THEN old ELSE [Nobody EXCEPT !.known = TRUE, !.life = m.life, !.start = m.start, !.whole = Last(log)]
           now   == IF fits THEN [this EXCEPT !.joined = @ \/ m.joined, !.has = IF this.joined \/ m.joined THEN Max(@, m.at) ELSE @] ELSE this
           most  == [p \in Nodes \ {n} |-> IF p = m.from THEN now.has ELSE peer[n][p].has]
           best  == CHOOSE k \in {most[p] : p \in DOMAIN most} : \A p \in DOMAIN most : most[p] <= k
           two   == IF Does("two") THEN best ELSE Last(log)   \* the leader has everything itself, so one other machine makes two
           next  == IF two > commit[n] /\ (TermAt(log, two) = mem[n].term \/ ~Does("own")) THEN two ELSE commit[n]
       IN IF leads
          THEN /\ peer' = [peer EXCEPT ![n][m.from] = now]
               /\ commit' = [commit EXCEPT ![n] = next]
               /\ Commit(log, next, mem[n].term) /\ UNCHANGED led
               /\ \E gone \in Gone(m) :
                    IF fits
                    THEN \E upto \in m.at..Last(log) :
                           Send({[type |-> "next", from |-> n, to |-> m.from, life |-> m.life, term |-> mem[n].term, at |-> m.at, t |-> m.t, asker |-> m.term,
                                  entries |-> SubSeq(log, m.at + 1, upto), commit |-> next, whole |-> now.whole]}, gone)
                    ELSE Send({}, gone)
               /\ UNCHANGED <<mem, disk, role>>
          ELSE /\ Save(n, me) /\ Settle(n, m.term)
               /\ Send({}, {m})
               /\ UNCHANGED <<commit, ghosts>>
  /\ UNCHANGED <<life, heard, asked, recall, sent, faults>>

\* ---------- a follower ----------

\* It asks from the end of its journal, or, if that did not fit, from any place that is not before what it knows to be committed.
AskAt(n) ==
  /\ role[n] # "leader"
  /\ mem[n].joined \/ ~Does("both") \/ heard[n] = Nodes \ {n}
  /\ \E l \in Nodes \ {n}, at \in commit[n]..Last(mem[n].log) :
       /\ role[l] = "leader"   \* others only say that they do not lead
       /\ asked' = [asked EXCEPT ![n] = [at |-> at, term |-> mem[n].term]]
       /\ Send({[type |-> "ask", from |-> n, to |-> l, life |-> life[n], term |-> mem[n].term, at |-> at, t |-> TermAt(mem[n].log, at),
              start |-> starts[n], joined |-> mem[n].joined /\ sure[n]]}, {})
  /\ UNCHANGED <<mem, disk, life, role, commit, peer, heard, recall, ghosts, sent, faults>>

\* It takes an answer to the question that it has asked last, and to no other one. What it has and the leader does not have is dropped.
TakeAt(n) ==
  \E m \in msgs :
    /\ m.type = "next" /\ m.to = n
    /\ role[n] # "leader"
    /\ IF Does("late") THEN m.life = life[n] /\ asked[n] = [at |-> m.at, term |-> m.asker] ELSE m.at <= Last(mem[n].log) /\ TermAt(mem[n].log, m.at) = m.t
    /\ m.term >= mem[n].term \/ ~Does("fence")
    /\ LET log   == mem[n].log
           j     == Len(m.entries)
           same  == \A i \in 1..j : m.at + i <= Last(log) /\ log[m.at + i].t = m.entries[i].t
           after == IF same /\ Does("late") THEN log ELSE SubSeq(log, 1, m.at) \o m.entries
           to    == IF Does("forward") THEN Max(commit[n], Min(m.commit, m.at + j)) ELSE Min(m.commit, m.at + j)
           whole == mem[n].joined \/ m.at + j >= m.whole \/ ~Does("whole")
       IN /\ Save(n, [Heard(n, m.term) EXCEPT !.log = after, !.joined = whole])
          /\ commit' = [commit EXCEPT ![n] = to]
          /\ Commit(after, Min(to, Len(after)), m.term) /\ UNCHANGED led
    /\ role' = [role EXCEPT ![n] = "follower"]
    /\ asked' = [asked EXCEPT ![n] = NoQuestion]
    /\ \E gone \in Gone(m) : Send({}, gone)
  /\ UNCHANGED <<life, peer, heard, recall, sent, faults>>

\* ---------- elections ----------

\* The operator asks a machine to lead. Its own vote is on its disk before it asks anybody.
StandAt(n) ==
  /\ Counts(n) /\ role[n] # "leader" /\ mem[n].term < MaxTerm
  /\ Most(n) = End(mem[n].log)
  /\ Save(n, [mem[n] EXCEPT !.term = @ + 1, !.vote = <<n, life[n]>>])
  /\ role' = [role EXCEPT ![n] = "candidate"]
  /\ asked' = [asked EXCEPT ![n] = NoQuestion]
  /\ \E to \in SUBSET (Nodes \ {n}) :   \* the others do not hear it
       /\ Send({[type |-> "stand", from |-> n, to |-> v, life |-> life[n], term |-> mem[n].term + 1, last |-> Last(mem[n].log), t |-> TermAt(mem[n].log, Last(mem[n].log))] : v \in to}, {})
  /\ UNCHANGED <<life, commit, peer, heard, recall, ghosts, sent, faults>>

\* A machine votes once in a term, and only for somebody whose journal is not older than its own.
VoteAt(n) ==
  \E m \in msgs :
    /\ m.type = "stand" /\ m.to = n
    /\ LET me    == Heard(n, m.term)
           older == Does("newest") /\ Before([at |-> m.last, t |-> m.t], Most(n))
           free  == me.vote \in {NoVote, <<m.from, m.life>>} \/ ~Does("one-vote")
           yes   == Counts(n) /\ m.term = me.term /\ free /\ ~older
       IN /\ Save(n, IF yes THEN [me EXCEPT !.vote = <<m.from, m.life>>] ELSE me)
          /\ Settle(n, m.term)
          /\ asked' = IF Newer(n, m.term) THEN [asked EXCEPT ![n] = NoQuestion] ELSE asked
          /\ Send(IF yes THEN {[type |-> "vote", from |-> n, to |-> m.from, life |-> m.life, term |-> m.term]} ELSE {}, {m})
  /\ UNCHANGED <<life, commit, heard, recall, ghosts, sent, faults>>

\* One other vote is enough. A leader begins its term with an entry of its own.
LeadAt(n) ==
  \E m \in msgs :
    /\ m.type = "vote" /\ m.to = n /\ m.life = life[n]
    /\ role[n] = "candidate"
    /\ m.term = mem[n].term \/ ~Does("this-term")
    /\ role' = [role EXCEPT ![n] = "leader"]
    /\ peer' = [peer EXCEPT ![n] = [p \in Nodes |-> Nobody]]
    /\ led' = led \cup {<<mem[n].term, n, life[n]>>}
    /\ Save(n, [mem[n] EXCEPT !.log = Append(@, [t |-> mem[n].term, order |-> 0])])
    /\ Send({}, {m})
  /\ UNCHANGED <<life, commit, heard, asked, recall, committed, clash, sent, faults>>

\* ---------- trouble ----------

\* A power cut, or the process dies: only what is on the disk is left, and nobody is the leader after a start.
StartWith(n, d) ==
  /\ mem' = [mem EXCEPT ![n] = d]
  /\ disk' = [disk EXCEPT ![n] = d]
  \* An empty machine that has not joined yet asks both others in any case.
  /\ sure' = [sure EXCEPT ![n] = ~d.joined \/ ~Does("old")]
  /\ told' = [told EXCEPT ![n] = {}]
  /\ floor' = [floor EXCEPT ![n] = Start0]
  /\ starts' = [starts EXCEPT ![n] = @ + 1]
  /\ role' = [role EXCEPT ![n] = "follower"]
  /\ commit' = [commit EXCEPT ![n] = 0]   \* the real machine still knows what is in its market; this is less
  /\ peer' = [peer EXCEPT ![n] = [m \in Nodes |-> Nobody]]
  /\ heard' = [heard EXCEPT ![n] = {}]
  /\ asked' = [asked EXCEPT ![n] = NoQuestion]
  /\ UNCHANGED <<life, msgs, ghosts, sent>>
RestartAt(n) ==
  /\ faults.restarts < MaxRestarts
  /\ StartWith(n, disk[n])
  /\ faults' = [faults EXCEPT !.restarts = @ + 1]

\* Somebody has copied a disk at the beginning, and puts this copy in the place of what the machine has written since then. That is a disk that is lost,
\* too, so the two others have to be whole. (src/cluster/explore.ts tries copies of any moment, with the real code.)
PutBackAt(n) ==
  /\ faults.old < MaxOld
  /\ \A m \in Nodes : mem[m].joined
  /\ StartWith(n, IF Later THEN LaterStart(n) ELSE FirstStart(n))
  /\ faults' = [faults EXCEPT !.old = @ + 1]

\* A machine burns together with its disk, and an empty one takes its place.
ReplaceAt(n) ==
  /\ faults.burnt < MaxBurnt
  /\ \A m \in Nodes : mem[m].joined
  /\ LET new == [term |-> 0, vote |-> NoVote, log |-> <<>>, joined |-> FALSE]
     IN mem' = [mem EXCEPT ![n] = new] /\ disk' = [disk EXCEPT ![n] = new]
  /\ life' = [life EXCEPT ![n] = @ + 1]
  /\ role' = [role EXCEPT ![n] = "follower"]
  /\ commit' = [commit EXCEPT ![n] = 0]
  /\ peer' = [peer EXCEPT ![n] = [m \in Nodes |-> Nobody]]
  /\ heard' = [heard EXCEPT ![n] = {}]
  /\ asked' = [asked EXCEPT ![n] = NoQuestion]
  /\ faults' = [faults EXCEPT !.burnt = @ + 1]
  /\ UNCHANGED <<recall, msgs, ghosts, sent>>

\* An empty machine asks both others which terms there are: it does not know what the one before it has promised.
HearAt(n) ==
  /\ ~mem[n].joined
  /\ \E o \in Nodes \ (heard[n] \cup {n}) :
       /\ heard' = [heard EXCEPT ![n] = @ \cup {o}]
       /\ Save(n, Heard(n, mem[o].term))
  /\ UNCHANGED <<life, role, commit, peer, asked, recall, msgs, ghosts, sent, faults>>

\* A machine that has started again asks both others, too. What they say has everything in it that they can have counted on. Then it is sure, votes for
\* nobody in the term that it knows, unless it still has its vote on the disk, and later only for somebody who has as much as they had.
BeSureAt(n) ==
  /\ mem[n].joined /\ ~sure[n]
  /\ \E o \in Nodes \ ({n} \cup {x[1] : x \in told[n]}) :
       /\ mem[o].joined
       /\ LET all  == told[n] \cup {<<o, End(mem[o].log)>>}
              both == Cardinality(all) = 2
              me   == Heard(n, mem[o].term)
          IN /\ told' = [told EXCEPT ![n] = all]
             /\ sure' = [sure EXCEPT ![n] = both]
             /\ floor' = IF both THEN [floor EXCEPT ![n] = CHOOSE p \in {x[2] : x \in all} : \A x \in all : ~Before(p, x[2])] ELSE floor
             /\ Save(n, IF both /\ me.vote = NoVote /\ Does("again") THEN [me EXCEPT !.vote = Perhaps] ELSE me)
       /\ asked' = IF Newer(n, mem[o].term) THEN [asked EXCEPT ![n] = NoQuestion] ELSE asked
  /\ UNCHANGED <<life, role, commit, peer, heard, starts, msgs, ghosts, sent, faults>>

Lose == /\ msgs # {}
        /\ \E m \in msgs : msgs' = msgs \ {m}
        /\ UNCHANGED <<mem, disk, life, role, commit, peer, heard, asked, recall, ghosts, sent, faults>>

Propose == \E n \in Nodes : ProposeAt(n)
Answer  == \E n \in Nodes : AnswerAt(n)
Ask     == \E n \in Nodes : AskAt(n)
Take    == \E n \in Nodes : TakeAt(n)
Stand   == \E n \in Nodes : StandAt(n)
Vote    == \E n \in Nodes : VoteAt(n)
Lead    == \E n \in Nodes : LeadAt(n)
Restart == \E n \in Nodes : RestartAt(n)
Replace == \E n \in Nodes : ReplaceAt(n)
Hear    == \E n \in Nodes : HearAt(n)
PutBack == \E n \in Nodes : PutBackAt(n)
BeSure  == \E n \in Nodes : BeSureAt(n)

Next ==
  \/ Propose
  \/ Answer
  \/ Ask
  \/ Take
  \/ Stand
  \/ Vote
  \/ Lead
  \/ Restart
  \/ Replace
  \/ Hear
  \/ PutBack
  \/ BeSure
  \/ Lose
Spec == Init /\ [][Next]_vars

\* ---------- what has to be true ----------

TypeOK ==
  /\ \A n \in Nodes : role[n] \in {"follower", "candidate", "leader"} /\ mem[n].term \in 0..MaxTerm /\ commit[n] <= Len(mem[n].log)
  /\ Cardinality(msgs) <= MaxMsgs

\* No term has two leaders.
OneLeader == \A a, b \in led : a[1] = b[1] => a = b
\* No two histories become committed, and every machine that knows something to be committed has just that.
OneHistory == ~clash /\ \A n \in Nodes : \A i \in 1..commit[n] : i <= Len(committed) /\ mem[n].log[i] = committed[i].e
\* A committed entry is in the journal of every later leader, at the same place.
CommittedStays ==
  \A n \in Nodes : role[n] = "leader" =>
    \A i \in 1..Len(committed) : committed[i].in < mem[n].term => i <= Len(mem[n].log) /\ mem[n].log[i] = committed[i].e
\* It is on two disks, unless a machine has just burned and the new one does not have everything yet, or one of them has become an old one.
OnTwoDisks ==
  \A i \in 1..Len(committed) :
    \/ Cardinality({n \in Nodes : i <= Len(disk[n].log) /\ disk[n].log[i] = committed[i].e}) >= 2
    \/ \E n \in Nodes : ~disk[n].joined
    \/ faults.old > 0
\* No order is committed twice, however often it was sent.
OrderOnce == \A i, j \in 1..Len(committed) : committed[i].e.order # 0 /\ committed[i].e.order = committed[j].e.order => i = j
\* As long as a machine runs, what it knows to be committed never becomes less.
CommitForward == [][\A n \in Nodes : commit'[n] >= commit[n] \/ faults' # faults]_vars
=============================================================================
