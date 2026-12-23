open Types

type order = { id : Order_id.t; price : Price.t option; qty : Qty.t }
type fill = { sell : Order_id.t; buy : Order_id.t; qty : Qty.t }
type result = { price : Price.t; volume : int; surplus : int; fills : fill list }

module type S = sig
  val uncross : buys:order list -> sells:order list -> reference:Price.t -> result option
end

let allocate ~buys ~sells price =
  let rec pair (buys : order list) (sells : order list) =
    match (buys, sells) with
    | [], _ | _, [] -> []
    | buy :: other_buys, sell :: other_sells ->
        let qty = Qty.min buy.qty sell.qty in
        let left (order : order) others =
          match Qty.sub order.qty qty with None -> others | Some qty -> { order with qty } :: others
        in
        { sell = sell.id; buy = buy.id; qty } :: pair (left buy other_buys) (left sell other_sells)
  in
  let can_trade side (order : order) = crosses side order.price price in
  pair (List.filter (can_trade Buy) buys) (List.filter (can_trade Sell) sells)

module Price_map = Map.Make (Price)

(** Lots at every limit price of one side, and the lots without a price. *)
let by_price orders =
  let add (market, limits) (order : order) =
    let lots = Qty.to_int order.qty in
    match order.price with
    | None -> (market + lots, limits)
    | Some price ->
        (market, Price_map.update price (fun before -> Some (Option.value before ~default:0 + lots)) limits)
  in
  List.fold_left add (0, Price_map.empty) orders

(** For each of [prices]: [market] plus the lots at this price and at all prices before it in the list. *)
let running_totals prices (market, limits) =
  let add total price =
    let total = total + (Price_map.find_opt price limits |> Option.value ~default:0) in
    (total, total)
  in
  snd (List.fold_left_map add market prices)

type candidate = { at : Price.t; volume : int; surplus : int }

let tie_break candidates reference =
  let smallest_surplus = List.fold_left (fun least c -> min least (abs c.surplus)) max_int candidates in
  let left = List.filter (fun c -> abs c.surplus = smallest_surplus) candidates in
  let distance c = abs (Price.to_int c.at - Price.to_int reference) in
  let closer best c = if distance c < distance best then c else best in
  match left with
  | [] -> None
  | lowest :: higher ->
      if List.for_all (fun c -> c.surplus > 0) left then Some (List.fold_left (fun _ c -> c) lowest higher)
      else if List.for_all (fun c -> c.surplus < 0) left then Some lowest
      else Some (List.fold_left closer lowest higher)

let uncross ~buys ~sells ~reference =
  let limit_prices = List.filter_map (fun (order : order) -> order.price) (buys @ sells) in
  let prices = List.sort_uniq Price.compare (reference :: limit_prices) in
  let supply = running_totals prices (by_price sells) in
  let demand = List.rev (running_totals (List.rev prices) (by_price buys)) in
  let candidate at (demand, supply) = { at; volume = min demand supply; surplus = demand - supply } in
  let candidates = List.map2 candidate prices (List.combine demand supply) in
  let volume = List.fold_left (fun most c -> max most c.volume) 0 candidates in
  if volume = 0 then None
  else
    let clear { at; volume; surplus } = { price = at; volume; surplus; fills = allocate ~buys ~sells at } in
    tie_break (List.filter (fun c -> c.volume = volume) candidates) reference |> Option.map clear
