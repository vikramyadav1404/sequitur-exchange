(* The uncross: the stories of test/auction/uncross.test.ts, and the real uncross against the reference. *)

open Sequitur
open Sequitur.Types

(** Give the orders their ids, buy orders first, then put each side in priority order: at-auction orders, then the
    best price, then the lowest id. *)
let in_priority_order ~buys ~sells =
  let order offset i (price, qty) : Uncross.order =
    { id = Order_id.of_int_exn (offset + i + 1); price = Price.of_int price; qty = Qty.of_int_exn qty }
  in
  let sort better orders =
    let compare (a : Uncross.order) (b : Uncross.order) =
      match (a.price, b.price) with
      | None, Some _ -> -1
      | Some _, None -> 1
      | Some x, Some y when not (Price.equal x y) -> better x y
      | (None | Some _), _ -> Order_id.compare a.id b.id
    in
    List.sort compare orders
  in
  let sells_better = Price.compare and buys_better a b = Price.compare b a in
  ( sort buys_better (List.mapi (order 0) buys),
    sort sells_better (List.mapi (order (List.length buys)) sells) )

let show (result : Uncross.result option) =
  match result with
  | None -> "price - volume 0 surplus 0 fills "
  | Some { price; volume; surplus; fills } ->
      let fill (f : Uncross.fill) =
        Printf.sprintf "s#%d/b#%dx%d" (Order_id.to_int f.sell) (Order_id.to_int f.buy) (Qty.to_int f.qty)
      in
      Printf.sprintf "price %d volume %d surplus %d fills %s" (Price.to_int price) volume surplus
        (String.concat " " (List.map fill fills))

let run buys sells reference =
  let buys, sells = in_priority_order ~buys ~sells in
  let reference = Price.of_int_exn reference in
  let real = show (Uncross.uncross ~buys ~sells ~reference) in
  let brute_force = show (Reference_uncross.uncross ~buys ~sells ~reference) in
  if not (String.equal real brute_force) then Printf.printf "THE REFERENCE SAYS %s\n" brute_force;
  print_endline real

(** An at-auction order has no price. *)
let market = 0

let%expect_test "U1. maximum executable volume wins" =
  run [ (102, 5); (100, 3) ] [ (99, 3); (101, 4) ] 100;
  [%expect {| price 101 volume 5 surplus -2 fills s#3/b#1x3 s#4/b#1x2 |}]

let%expect_test "U2. tie on volume -> minimum surplus" =
  run [ (105, 4); (103, 2) ] [ (101, 4); (104, 3) ] 103;
  [%expect {| price 103 volume 4 surplus 2 fills s#3/b#1x4 |}]

let%expect_test "U3. tie on volume and surplus, all buy surplus -> the highest price (market pressure)" =
  run [ (110, 9) ] [ (100, 3); (104, 2) ] 102;
  [%expect {| price 110 volume 5 surplus 4 fills s#2/b#1x3 s#3/b#1x2 |}]

let%expect_test "U4. tie on volume and surplus, all sell surplus -> the lowest price" =
  run [ (100, 3); (96, 2) ] [ (90, 9) ] 95;
  [%expect {| price 90 volume 5 surplus -4 fills s#3/b#1x3 s#3/b#2x2 |}]

let%expect_test "U5. no surplus at the tied prices -> the price closest to the reference" =
  run [ (104, 5) ] [ (100, 5) ] 103;
  [%expect {| price 103 volume 5 surplus 0 fills s#2/b#1x5 |}]

let%expect_test "U6. the reference price is always a candidate, so inside a tied range it wins" =
  run [ (104, 5) ] [ (100, 5) ] 102;
  [%expect {| price 102 volume 5 surplus 0 fills s#2/b#1x5 |}]

let%expect_test "U7. at-auction orders fill before limit orders at the same price" =
  run [ (101, 4); (market, 3) ] [ (101, 5) ] 101;
  [%expect {| price 101 volume 5 surplus 2 fills s#3/b#2x3 s#3/b#1x2 |}]

let%expect_test "U8. only at-auction orders on both sides -> they trade at the reference price" =
  run [ (market, 3) ] [ (market, 2) ] 77;
  [%expect {| price 77 volume 2 surplus 1 fills s#2/b#1x2 |}]

let%expect_test "U9. nothing can trade -> no price, no fills" =
  run [ (99, 3) ] [ (101, 3) ] 100;
  run [ (market, 3) ] [] 100;
  [%expect {|
    price - volume 0 surplus 0 fills
    price - volume 0 surplus 0 fills
    |}]

let%expect_test "tie with buyers over at one price and sellers over at the other -> closest to the reference" =
  List.iter (run [ (100, 2); (101, 3) ] [ (100, 3); (101, 2) ]) [ 100; 101; 90; 110 ];
  [%expect {|
    price 100 volume 3 surplus 2 fills s#3/b#2x3
    price 101 volume 3 surplus -2 fills s#3/b#2x3
    price 100 volume 3 surplus 2 fills s#3/b#2x3
    price 101 volume 3 surplus -2 fills s#3/b#2x3
    |}]

let%expect_test "a total above 2^53 is exact here" =
  run [ (100, largest_int - 2); (100, largest_int - 1) ] [ (100, largest_int - 2); (100, largest_int - 1) ] 100;
  [%expect {| price 100 volume 18014398509481979 surplus 0 fills s#3/b#1x9007199254740989 s#4/b#2x9007199254740990 |}]

let%expect_test "the real uncross equals the brute-force reference on random orders" =
  let random = Random.State.make [| 1 |] in
  let int lo hi = lo + Random.State.int random (hi - lo + 1) in
  let orders () = List.init (int 0 8) (fun _ -> ((if int 1 5 = 1 then market else int 95 105), int 1 9)) in
  let same () =
    let buys, sells = in_priority_order ~buys:(orders ()) ~sells:(orders ()) in
    let reference = Price.of_int_exn (int 93 107) in
    String.equal
      (show (Uncross.uncross ~buys ~sells ~reference))
      (show (Reference_uncross.uncross ~buys ~sells ~reference))
  in
  print_endline (if List.for_all same (List.init 20_000 ignore) then "same" else "DIFFERENT");
  [%expect {| same |}]
