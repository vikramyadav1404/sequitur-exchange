(* REFERENCE UNCROSS, the OCaml side of src/reference/referenceAuction.ts. For every candidate price it looks at
   every order, and it picks the price with one sort. Never optimise it. *)

open Types

let total orders side price =
  orders
  |> List.filter (fun (order : Uncross.order) -> crosses side order.price price)
  |> List.fold_left (fun sum (order : Uncross.order) -> sum + Qty.to_int order.qty) 0

let uncross ~buys ~sells ~reference =
  let limit_prices = List.filter_map (fun (order : Uncross.order) -> order.price) (buys @ sells) in
  let candidates =
    List.map
      (fun price ->
        let demand = total buys Side.Buy price and supply = total sells Side.Sell price in
        (price, min demand supply, demand - supply))
      (reference :: limit_prices)
  in
  let most_volume = List.fold_left (fun most (_, volume, _) -> max most volume) 0 candidates in
  let with_most = List.filter (fun (_, volume, _) -> volume = most_volume) candidates in
  let least_surplus = List.fold_left (fun least (_, _, surplus) -> min least (abs surplus)) max_int with_most in
  let left = List.filter (fun (_, _, surplus) -> abs surplus = least_surplus) with_most in
  let all_have sign = List.for_all (fun (_, _, surplus) -> compare surplus 0 = sign) left in
  let distance price = abs (Price.to_int price - Price.to_int reference) in
  let best_first (a, _, _) (b, _, _) =
    if all_have 1 then Price.compare b a (* buyers over: the highest price *)
    else if all_have (-1) then Price.compare a b (* sellers over: the lowest price *)
    else match compare (distance a) (distance b) with 0 -> Price.compare a b | by_distance -> by_distance
  in
  match List.sort best_first left with
  | (price, volume, surplus) :: _ when volume > 0 ->
      Some { Uncross.price; volume; surplus; fills = Uncross.allocate ~buys ~sells price }
  | _ -> None
