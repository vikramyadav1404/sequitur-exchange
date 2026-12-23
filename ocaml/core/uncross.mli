(** Closing-auction uncross: the OCaml side of [src/auction/uncross.ts].

    Candidate prices are every limit price and the reference price. The clearing price is the one with
    1. the most volume that can trade: the smaller of demand (market buys and buy limits at or above it) and
       supply (market sells and sell limits at or below it);
    2. then the smallest surplus, demand minus supply, whatever its sign;
    3. then, if every candidate left has buyers over, the highest price; if every one has sellers over, the
       lowest;
    4. otherwise the price closest to the reference price; of two equally close ones the lower. *)

open Types

(** [price = None]: an at-auction (market) order. *)
type order = { id : Order_id.t; price : Price.t option; qty : Qty.t }

type fill = { sell : Order_id.t; buy : Order_id.t; qty : Qty.t }
type result = { price : Price.t; volume : int; surplus : int; fills : fill list }

module type S = sig
  (** Both lists are in priority order: at-auction orders first, then limits, best price first, then the
      oldest. [None]: nothing can trade. *)
  val uncross : buys:order list -> sells:order list -> reference:Price.t -> result option
end

include S

(** Orders that can trade at this price, paired in priority order until one side has nothing left. Every fill
    is at that price, and at most one order per side is filled in part. *)
val allocate : buys:order list -> sells:order list -> Price.t -> fill list
