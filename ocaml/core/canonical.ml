open Types

(** Only what the formats need. The strings are fixed words and participant names, which never contain a
    character that JSON has to escape. *)
type json = Null | True | Int of int | String of string | List of json list | Object of (string * json) list

let rec print = function
  | Null -> "null"
  | True -> "true"
  | Int n -> string_of_int n
  | String s -> "\"" ^ s ^ "\""
  | List items -> "[" ^ String.concat "," (List.map print items) ^ "]"
  | Object fields ->
      let field (name, value) = "\"" ^ name ^ "\":" ^ print value in
      "{" ^ String.concat "," (List.map field fields) ^ "}"

let option f = function None -> Null | Some value -> f value
let price p = Int (Price.to_int p)
let qty q = Int (Qty.to_int q)
let id i = Int (Order_id.to_int i)
let participant p = String (Participant.to_string p)
let side s = String (Side.to_string s)

let phase_name = function
  | Pre_open -> "PreOpen"
  | Continuous -> "Continuous"
  | Auction_input -> "AuctionInput"
  | Auction_no_cancel -> "AuctionNoCancel"
  | Auction_random_close -> "AuctionRandomClose"
  | Closed -> "Closed"

let reject_reason = function
  | Duplicate_order_id -> "duplicate orderId"
  | Unknown_order_id -> "unknown orderId"
  | Post_only_would_cross -> "post-only would cross"
  | Risk_max_order_qty -> "risk: order qty above limit"
  | Risk_price_collar -> "risk: price outside collar"
  | Risk_position -> "risk: position limit"
  | Wrong_phase -> "wrong phase"
  | Market_halted -> "market halted"
  | Trader_disabled -> "trader disabled"
  | Outside_auction_limit -> "outside auction price limit"

(** A field that is only written when it is true. *)
let flag name set = if set then [ (name, True) ] else []

let output o =
  let kind, fields =
    match o with
    | Accepted order -> ("Accepted", [ ("orderId", id order) ])
    | Rejected (order, reason) ->
        ("Rejected", [ ("orderId", id order); ("reason", String (reject_reason reason)) ])
    | Fill f ->
        ( "Fill",
          [ ("makerId", id f.maker); ("takerId", id f.taker); ("price", price f.price); ("qty", qty f.qty) ]
          @ flag "auction" f.auction )
    | Cancelled c ->
        ( "Cancelled",
          [ ("orderId", id c.id); ("remainingQty", qty c.remaining) ] @ flag "selfMatch" c.self_match )
    | Ended_by_amend c -> ("Cancelled", [ ("orderId", id c.id); ("remainingQty", qty c.remaining); ("byAmend", True) ])
    | Amended a ->
        let filled = match a.filled with None -> [] | Some lots -> [ ("filled", Int lots) ] in
        ( "Amended",
          [ ("orderId", id a.id); ("side", side a.side); ("price", price a.price); ("qty", qty a.qty) ] @ filled )
    | Reduced r -> ("Reduced", [ ("orderId", id r.id); ("by", qty r.by); ("remainingQty", qty r.remaining) ])
    | Phase_changed phase -> ("PhaseChanged", [ ("phase", String (phase_name phase)) ])
    | Phase_change_rejected { from; target; would_trade } ->
        ( "PhaseChangeRejected",
          [ ("from", String (phase_name from)); ("to", String (phase_name target)) ] @ flag "halted" would_trade )
    | Uncrossed None -> ("Uncrossed", [ ("price", Null); ("volume", Int 0) ])
    | Uncrossed (Some (at, volume)) -> ("Uncrossed", [ ("price", price at); ("volume", Int volume) ])
    | Halted { since } -> ("Halted", [ ("since", Int since) ])
    | Resumed { since } -> ("Resumed", [ ("since", option (fun seq -> Int seq) since) ])
    | All_cancelled orders -> ("AllCancelled", [ ("orders", Int orders) ])
    | Cancel_all_rejected reason -> ("CancelAllRejected", [ ("reason", String (reject_reason reason)) ])
    | Disabled { since } -> ("Disabled", [ ("since", Int since) ])
    | Enabled { since } -> ("Enabled", [ ("since", option (fun seq -> Int seq) since) ])
  in
  Object (("type", String kind) :: fields)

let outputs os = print (List (List.map output os))

(** Orders in priority order, grouped by price: [[price, [order, ...]], ...]. Those with the same price are next to
    each other, so one walk is enough, however many prices there are. *)
let levels (orders : resting list) =
  let order (o : resting) =
    let post_only = if o.post_only then [ String "postOnly" ] else [] in
    List ([ id o.id; qty o.qty; participant o.participant ] @ post_only)
  in
  let add (o : resting) = function
    | (at, level) :: worse when Price.equal at o.price -> (at, order o :: level) :: worse
    | worse -> (o.price, [ order o ]) :: worse
  in
  List.fold_right add orders [] |> List.map (fun (at, level) -> List [ price at; List level ])

let limits { max_order_qty; max_abs_position } =
  [ option qty max_order_qty; option (fun lots -> Int lots) max_abs_position ]

let risk ({ config; positions; last_trade_price; sent = _ } : Risk.t) =
  (* The bindings of a map come sorted by participant. *)
  let override (who, own) = List (participant who :: limits own) in
  let overrides = List (List.map override (Participant_map.bindings config.overrides)) in
  let collar = option (fun ticks -> Int ticks) config.collar_ticks in
  let position (who, lots) = List [ participant who; Int lots ] in
  Object
    [
      ("config", List ((collar :: limits config.default_limits) @ [ overrides ]));
      ("positions", List (List.map position (Participant_map.bindings positions)));
      ("lastTradePrice", option price last_trade_price);
    ]

let phase (p : Phase.t) =
  let range { Phase.lo; hi } = List [ price lo; price hi ] in
  match p with
  | Pre_open | Continuous | Closed -> List [ String (phase_name (Phase.name p)) ]
  | Closing_auction { stage; reference_price; band; at_auction } ->
      let stage_name, limits, close_at =
        match stage with
        | Input -> ("Input", Null, Null)
        | No_cancel r -> ("NoCancel", range r, Null)
        | Random_close { range = r; close_at } -> ("RandomClose", range r, Int close_at)
      in
      let waiting (o : Phase.at_auction) =
        List [ id o.id; participant o.participant; side o.side; qty o.qty ]
      in
      List
        [
          String "ClosingAuction";
          String stage_name;
          price reference_price;
          range band;
          limits;
          close_at;
          List (List.map waiting at_auction);
        ]

let state ~last_seq ~buys ~sells ~used_ids ~risk:risk_state ~phase:current_phase ~tells_filled ~halted_at ~disabled =
  let filled (o : resting) = if o.filled > 0 then Some (List [ id o.id; Int o.filled ]) else None in
  let since (who, seq) = List [ participant who; Int seq ] in
  print
    (Object
       ([
          ("lastSeq", Int last_seq);
          ("bids", List (levels buys));
          ("asks", List (levels sells));
          ("usedIds", List (List.map id used_ids));
          ("risk", risk risk_state);
          ("phase", phase current_phase);
        ]
       @ (if tells_filled then [ ("filled", List (List.filter_map filled (buys @ sells))) ] else [])
       @ (match halted_at with None -> [] | Some seq -> [ ("halted", Int seq) ])
       @
       match Participant_map.bindings disabled with
       | [] -> []
       | all -> [ ("disabled", List (List.map since all)) ]))
