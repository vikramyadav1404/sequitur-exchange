------------------------------ MODULE Matching ------------------------------
(***************************************************************************)
(* Continuous trading in Sequitur (DECISIONS D6, D7, D29, D30, D32, D70):  *)
(* one book with price-time priority, orders that are changed or cancelled,*)
(* the four ways to prevent a trade with oneself, and a position limit     *)
(* that can be lowered at any time. TLC tries every sequence of commands,  *)
(* within the bounds in Matching.cfg.                                      *)
(*                                                                         *)
(* One step is one command that is accepted. A command that is refused     *)
(* changes nothing, so it is no step here.                                 *)
(*                                                                         *)
(* docs/tla.md maps every action to its function in src/, and says what    *)
(* is left out.                                                            *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Traders,
  Prices,
  Lots,          \* the quantities that an order can have
  Limits,        \* the position limits that can be set
  Modes,         \* ways to prevent a trade with oneself (D30)
  MaxOrders,     \* how many orders are sent in total
  Skip           \* rules that a broken variant leaves out; {} in the real model

VARIABLES
  book,          \* the resting orders [id, who, side, price, qty]: the buyers, best price first, then the sellers, best price first;
                 \* at one price the one that came first is first
  pos,           \* the position of each trader
  limit,         \* the position limit of everybody
  sent,          \* how many orders were accepted
  trades         \* what the last command traded, in order [maker, taker, buyer, seller, price, qty]

vars == <<book, pos, limit, sent, trades>>

Sides == {"Buy", "Sell"}
Does(rule) == rule \notin Skip
Min(a, b) == IF a < b THEN a ELSE b
Size(n) == IF n < 0 THEN -n ELSE n
Without(b, i) == SubSeq(b, 1, i - 1) \o SubSeq(b, i + 1, Len(b))

-----------------------------------------------------------------------------
(* Priority *)

\* Can a taker of this side and price trade with order m?
Crosses(side, price, m) == m.side # side /\ (IF side = "Buy" THEN m.price <= price ELSE m.price >= price)

\* Is the order at place i of the book served before the one at place j? (Both are on the same side.)
HasBetterPrice(o, m) == IF o.side = "Buy" THEN o.price > m.price ELSE o.price < m.price
Better(b, i, j) == HasBetterPrice(b[i], b[j])
Before(b, i, j) == \/ Better(b, i, j)
                   \/ b[i].price = b[j].price /\ i < j

\* Order o goes behind all orders at its price.
Insert(b, o) ==
  LET ahead == Cardinality({i \in DOMAIN b : \/ b[i].side = "Buy" /\ o.side = "Sell"
                                             \/ b[i].side = o.side /\ ~HasBetterPrice(o, b[i])})
  IN SubSeq(b, 1, ahead) \o <<o>> \o SubSeq(b, ahead + 1, Len(b))

\* The same as Before, with one of the two rules left out.
Served(b, i, j) ==
  CASE ~Does("best-price-first") -> i > j
    [] ~Does("first-come-first-served") -> Better(b, i, j) \/ (b[i].price = b[j].price /\ i > j)
    [] OTHER -> Before(b, i, j)

-----------------------------------------------------------------------------
(* The walk through the book. t is the order that arrives [id, who, side, price, stp]. *)

RECURSIVE Walk(_, _, _, _)
Walk(t, b, left, done) ==
  LET can == {i \in DOMAIN b : Crosses(t.side, t.price, b[i])} IN
  IF left = 0 \/ can = {} THEN [book |-> b, left |-> left, trades |-> done]
  ELSE
    LET i == CHOOSE i \in can : \A j \in can \ {i} : Served(b, i, j)
        m == b[i]
        stopped(rest) == [book |-> rest, left |-> 0, trades |-> done]
        smaller(q) == [b EXCEPT ![i].qty = @ - q]
    IN
    IF m.who = t.who /\ Does("no-trade-with-oneself") THEN
      CASE t.stp = "CancelResting" -> Walk(t, Without(b, i), left, done)
        [] t.stp = "CancelAggressing" -> stopped(b)
        [] t.stp = "CancelBoth" -> stopped(Without(b, i))
        [] t.stp = "DecrementAndCancel" ->
             IF m.qty > left THEN stopped(smaller(left))
             ELSE IF m.qty = left THEN stopped(Without(b, i))
             ELSE Walk(t, Without(b, i), left - m.qty, done)
    ELSE
      LET q == Min(left, m.qty)
          trade == [maker |-> m.id, taker |-> t.id, qty |-> q,
                    price |-> IF Does("price-of-the-maker") THEN m.price ELSE t.price,
                    buyer |-> IF t.side = "Buy" THEN t.who ELSE m.who,
                    seller |-> IF t.side = "Buy" THEN m.who ELSE t.who]
      IN Walk(t, IF m.qty = q THEN Without(b, i) ELSE smaller(q), left - q, Append(done, trade))

RECURSIVE PositionsAfter(_, _)
PositionsAfter(p, list) ==
  IF list = <<>> THEN p
  ELSE LET t == Head(list)
           bought == [p EXCEPT ![t.buyer] = @ + t.qty]
       IN PositionsAfter(IF Does("both-sides-of-a-trade") THEN [bought EXCEPT ![t.seller] = @ - t.qty] ELSE bought, Tail(list))

-----------------------------------------------------------------------------
(* The position limit (D32) *)

RECURSIVE OpenLots(_, _, _, _)
OpenLots(b, who, side, except) ==
  IF b = <<>> THEN 0
  ELSE LET o == Head(b) IN
       (IF o.who = who /\ o.side = side /\ o.id # except THEN o.qty ELSE 0) + OpenLots(Tail(b), who, side, except)

\* How far beyond zero a trader gets on one side, if all of his open orders of that side trade.
Reach(p, b, who, side, except) == (IF side = "Buy" THEN p[who] ELSE -p[who]) + OpenLots(b, who, side, except)

Allowed(who, side, qty, except) ==
  LET reach == IF Does("count-open-orders") THEN Reach(pos, book, who, side, except) ELSE Reach(pos, <<>>, who, side, except)
  IN IF Does("only-its-own-side") THEN reach + qty <= limit ELSE Size(reach + qty) <= limit

-----------------------------------------------------------------------------
(* Commands *)

Arrive(t, b, qty, rests) ==
  LET r == Walk(t, b, qty, <<>>)
      rest == [id |-> t.id, who |-> t.who, side |-> t.side, price |-> t.price, qty |-> r.left]
  IN /\ book' = IF r.left > 0 /\ rests THEN Insert(r.book, rest) ELSE r.book
     /\ trades' = r.trades
     /\ pos' = PositionsAfter(pos, r.trades)

\* A limit order, whose rest goes into the book, or an IOC order, whose rest is cancelled. With a price that crosses everything the
\* second one is also a market order.
NewOrder(who, side, price, qty, stp, rests) ==
  /\ sent < MaxOrders
  /\ Allowed(who, side, qty, 0)
  /\ sent' = sent + 1
  /\ Arrive([id |-> sent + 1, who |-> who, side |-> side, price |-> price, stp |-> stp], book, qty, rests)
  /\ UNCHANGED limit

CancelOrder(i) ==
  /\ book' = Without(book, i)
  /\ trades' = <<>>
  /\ UNCHANGED <<pos, limit, sent>>

\* The same price and not more lots: the order keeps its place. Otherwise it leaves the book and arrives again.
AmendOrder(i, price, qty) ==
  LET o == book[i] IN
  /\ <<price, qty>> # <<o.price, o.qty>>
  /\ Allowed(o.who, o.side, qty, o.id)
  /\ IF price = o.price /\ (qty <= o.qty \/ ~Does("more-lots-lose-the-place"))
     THEN book' = [book EXCEPT ![i].qty = qty] /\ trades' = <<>> /\ UNCHANGED pos
     ELSE IF Does("amended-orders-trade")
     THEN Arrive([id |-> o.id, who |-> o.who, side |-> o.side, price |-> price, stp |-> "CancelResting"], Without(book, i), qty, TRUE)
     ELSE book' = Insert(Without(book, i), [o EXCEPT !.price = price, !.qty = qty]) /\ trades' = <<>> /\ UNCHANGED pos
  /\ UNCHANGED <<limit, sent>>

SetLimit(new) ==
  /\ new # limit
  /\ limit' = new
  /\ trades' = <<>>
  /\ UNCHANGED <<book, pos, sent>>

Init ==
  /\ book = <<>>
  /\ pos = [t \in Traders |-> 0]
  /\ limit \in Limits
  /\ sent = 0
  /\ trades = <<>>

SomeNewOrder == \E who \in Traders, side \in Sides, price \in Prices, qty \in Lots, stp \in Modes, rests \in BOOLEAN : NewOrder(who, side, price, qty, stp, rests)
SomeCancel == \E i \in DOMAIN book : CancelOrder(i)
SomeAmend == \E i \in DOMAIN book, price \in Prices, qty \in Lots : AmendOrder(i, price, qty)
SomeLimit == \E new \in Limits : SetLimit(new)

Next ==
  \/ SomeNewOrder
  \/ SomeCancel
  \/ SomeAmend
  \/ SomeLimit

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* What has to be true in every state *)

TypeOK ==
  /\ \A i \in DOMAIN book : book[i].who \in Traders /\ book[i].side \in Sides /\ book[i].price \in Prices /\ book[i].qty > 0
  /\ \A i, j \in DOMAIN book : i # j => book[i].id # book[j].id
  /\ \A t \in Traders : pos[t] \in Int
  /\ limit \in Limits /\ sent \in 0..MaxOrders

NotCrossed == \A i, j \in DOMAIN book : book[i].side = "Buy" /\ book[j].side = "Sell" => book[i].price < book[j].price

RECURSIVE Total(_, _)
Total(p, list) == IF list = {} THEN 0 ELSE LET t == CHOOSE t \in list : TRUE IN p[t] + Total(p, list \ {t})
PositionsCancelOut == Total(pos, Traders) = 0

NobodyTradesWithHimself == \A k \in DOMAIN trades : trades[k].buyer # trades[k].seller

\* Whoever is beyond the limit and has no open orders on the way back can always send one for a single lot.
WayBackIsOpen ==
  \A t \in Traders :
    /\ pos[t] < -limit /\ OpenLots(book, t, "Buy", 0) = 0 => Allowed(t, "Buy", 1, 0)
    /\ pos[t] > limit /\ OpenLots(book, t, "Sell", 0) = 0 => Allowed(t, "Sell", 1, 0)

-----------------------------------------------------------------------------
(* What has to be true of every step *)

Ids(b) == {b[i].id : i \in DOMAIN b}
PlaceOf(b, id) == CHOOSE i \in DOMAIN b : b[i].id = id

\* When an order trades, everybody who was before it in the book is gone.
NobodyIsPassedOver ==
  [][\A k \in DOMAIN trades' :
       \A i, j \in DOMAIN book :
         book[j].id = trades'[k].maker /\ book[i].side = book[j].side /\ i # j /\ Before(book, i, j) => book[i].id \notin Ids(book')]_vars

TradesAreAtTheMakersPrice ==
  [][\A k \in DOMAIN trades' : \A i \in DOMAIN book : book[i].id = trades'[k].maker => trades'[k].price = book[i].price]_vars

\* Of two orders at one price the first one stays before the other, unless it asks for more lots. And then it does not.
PlacesAreKeptOrLost ==
  [][\A i, j \in DOMAIN book :
       LET a == book[i] b == book[j] IN
       i < j /\ a.side = b.side /\ a.price = b.price /\ {a.id, b.id} \subseteq Ids(book') =>
         LET x == PlaceOf(book', a.id) y == PlaceOf(book', b.id) IN
         book'[x].price = a.price /\ book'[y].price = b.price => (x < y <=> book'[x].qty <= a.qty)]_vars

\* No accepted order brings anybody beyond the limit, and who is beyond it already never gets further away.
LimitHolds ==
  [][\A t \in Traders, side \in Sides :
       Reach(pos', book', t, side, 0) > limit' => Reach(pos', book', t, side, 0) <= Reach(pos, book, t, side, 0)]_vars
=============================================================================
