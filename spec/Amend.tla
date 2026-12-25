------------------------------- MODULE Amend -------------------------------
(***************************************************************************)
(* One order in Sequitur that its trader changes while others trade with   *)
(* it (DECISIONS D87). A request needs time to arrive. Meanwhile the order *)
(* can fill, another request can overtake it, and it can arrive twice. TLC *)
(* tries every order in which all this can happen, within the bounds in    *)
(* Amend.cfg.                                                              *)
(*                                                                         *)
(* The trader does not know what has filled when his request arrives. So   *)
(* what he asks for is about the whole order, and that is all he has to    *)
(* know to never get more than he wants.                                   *)
(*                                                                         *)
(* docs/tla.md maps every action to its function in src/, and says what    *)
(* is left out.                                                            *)
(***************************************************************************)
EXTENDS Integers

CONSTANTS
  Totals,        \* the quantities that the trader can ask for
  MaxOrderQty,   \* larger orders are refused (D32)
  MaxRequests,   \* how many requests he sends after the order
  Skip           \* rules that a broken variant leaves out; {} in the real model

VARIABLES
  left,          \* what is open; 0: the order is finished
  filled,        \* what has traded
  counted,       \* what the book knows about that
  whole,         \* how large the order is, with what has traded
  most,          \* the largest quantity that the trader has asked for so far
  wire,          \* his requests that are on their way or can arrive a second time
  sent           \* how many requests he has sent

vars == <<left, filled, counted, whole, most, wire, sent>>

Does(rule) == rule \notin Skip
Max(a, b) == IF a > b THEN a ELSE b

-----------------------------------------------------------------------------
(* The trader *)

\* An amend to this quantity for the whole order, or with 0 a cancel.
Request(total) ==
  /\ sent < MaxRequests
  /\ sent' = sent + 1
  /\ wire' = wire \cup {[number |-> sent + 1, total |-> total]}
  /\ most' = Max(most, total)
  /\ UNCHANGED <<left, filled, counted, whole>>

-----------------------------------------------------------------------------
(* The market *)

TradeSome(lots) ==
  /\ left' = left - lots
  /\ filled' = filled + lots
  /\ counted' = counted + lots
  /\ UNCHANGED <<whole, most, wire, sent>>

\* DecrementAndCancel (D30): lots that would trade with an order of the same trader are taken off the order. They are not filled, so
\* the order itself gets smaller.
TakeSomeOff(lots) ==
  /\ left' = left - lots
  /\ whole' = IF Does("a-smaller-order") THEN whole - lots ELSE whole
  /\ UNCHANGED <<filled, counted, most, wire, sent>>

NothingHappens == UNCHANGED <<left, whole, counted>>
End == left' = 0 /\ UNCHANGED <<whole, counted>>

ChangeTo(total) ==
  LET open == IF Does("the-whole-order") THEN total - counted ELSE total
      size == IF Does("limit-for-the-whole") THEN total ELSE open
  IN IF open <= 0 THEN IF Does("end-if-it-has-enough") THEN End ELSE NothingHappens
     ELSE IF size > MaxOrderQty THEN NothingHappens
     ELSE left' = open /\ whole' = total /\ counted' = IF Does("keep-the-count") THEN counted ELSE 0

\* A request arrives. It can come again later: whoever does not get an answer asks once more. The server knows most of those by their
\* number (D78), but nothing here depends on that.
Arrive(r) ==
  /\ wire' \in {wire, wire \ {r}}
  /\ CASE r.total = 0 -> End
       [] r.total > 0 /\ left = 0 /\ Does("finished-is-final") -> NothingHappens
       [] OTHER -> ChangeTo(r.total)
  /\ UNCHANGED <<filled, most, sent>>

-----------------------------------------------------------------------------
Init ==
  /\ whole \in {t \in Totals : t <= MaxOrderQty}
  /\ left = whole
  /\ filled = 0
  /\ counted = 0
  /\ most = whole
  /\ wire = {}
  /\ sent = 0

SomeRequest == \E total \in Totals \cup {0} : Request(total)
SomeArrival == \E r \in wire : Arrive(r)
SomeTrade == \E lots \in 1..left : TradeSome(lots)
SomeSelfMatch == \E lots \in 1..left : TakeSomeOff(lots)

Next ==
  \/ SomeRequest
  \/ SomeArrival
  \/ SomeTrade
  \/ SomeSelfMatch

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* What has to be true in every state *)

TypeOK ==
  /\ left \in Nat /\ filled \in Nat /\ counted \in Nat /\ whole \in Nat
  /\ most \in Totals
  /\ sent \in 0..MaxRequests
  /\ \A r \in wire : r.number \in 1..sent /\ r.total \in Totals \cup {0}

\* Whatever crosses on the way, nobody buys or sells more than the largest quantity that he has ever asked for.
NeverMoreThanAskedFor == filled <= most

\* The same as OrderQty = CumQty + LeavesQty in FIX.
WholeIsFilledAndLeft == left > 0 => whole = filled + left

NoLargerThanAllowed == filled + left <= MaxOrderQty

-----------------------------------------------------------------------------
(* What has to be true of every step *)

\* Once an amend has arrived, the order can only get as far as it says, or stays where it is if it is further already.
AnAmendIsKept == [][\A r \in wire : Arrive(r) => filled' + left' <= Max(r.total, filled)]_vars

FinishedStaysFinished == [][left = 0 => left' = 0]_vars
=============================================================================
