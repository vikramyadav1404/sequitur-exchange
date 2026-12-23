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

(** Price and quantity of an order after an amend. *)
let amended (order : resting) = function
  | New_price price -> (price, order.qty)
  | New_qty qty -> (order.price, qty)
  | New_price_and_qty (price, qty) -> (price, qty)

(** Same price and not more lots: the order keeps its place in the queue. *)
let keeps_place (order : resting) price qty = Price.equal price order.price && Qty.compare qty order.qty <= 0
