(* What the engine needs from an order book. Two books implement it, and both must give the same answers:
   Order_book (the real one) and Reference_book (the obviously right one).

   A book is a value: every function returns a new book and leaves the old one as it was. *)

open Types

module type S = sig
  type t

  val empty : t

  (** Match, rest, cancel or amend. *)
  val apply : t -> order_command -> t * output list

  (** Resting orders of one side in priority order: best price first, then the oldest. *)
  val orders : t -> Side.t -> resting list

  val find : t -> Order_id.t -> resting option

  (** Who sent this order. Also known for orders that are filled or cancelled. *)
  val owner : t -> Order_id.t -> Participant.t option

  (** Every id that was ever accepted, smallest first. *)
  val used_ids : t -> Order_id.t list

  (** {1 Closing auction: orders rest without matching} *)

  (** Use up an id for an order that does not rest in the book. [None]: the id was already used. *)
  val reserve_id : t -> Order_id.t -> Participant.t -> t option

  val auction_rest : t -> resting -> t * output list
  val auction_amend : t -> Order_id.t -> change -> t * output list

  (** Take lots off a resting order. Raises [Invalid_argument] if it is not resting. *)
  val auction_fill : t -> Order_id.t -> Qty.t -> t
end

(** Price of an order and what is left of it after an amend. [None]: it has filled all that the amend asks for, so it
    ends (D87). *)
let amended (order : resting) change =
  let left = function
    | Left qty -> Some qty
    | Whole qty -> Qty.of_int (Qty.to_int qty - order.filled)
  in
  match change with
  | New_price price -> Some (price, order.qty)
  | New_qty amount -> left amount |> Option.map (fun qty -> (order.price, qty))
  | New_price_and_qty (price, amount) -> left amount |> Option.map (fun qty -> (price, qty))

(** The answer to an amend that leaves something of the order. *)
let amended_to (order : resting) change price qty =
  let filled = Option.map (fun _ -> order.filled) (new_whole change) in
  Amended { id = order.id; side = order.side; price; qty; filled }

(** What was filled, with some lots more. Older amends (D29) can make one order fill more than there are numbers for in
    the TypeScript engine; no amend can ask for more than that in all, so the count may stop there. *)
let more_filled filled lots = min largest_int (filled + lots)

(** Same price and not more lots: the order keeps its place in the queue. *)
let keeps_place (order : resting) price qty = Price.equal price order.price && Qty.compare qty order.qty <= 0
