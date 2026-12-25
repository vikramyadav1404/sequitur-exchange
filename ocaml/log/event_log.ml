open Sequitur.Types

let ( let* ) = Result.bind

(** Apply [f] to every item; the first error ends it. *)
let rec map_all f = function
  | [] -> Ok []
  | item :: others ->
      let* value = f item in
      let* values = map_all f others in
      Ok (value :: values)

(* ---------- JSON values ---------- *)

type fields = (string * Json.t) list

let as_object : Json.t -> fields option = function
  | Object fields -> Some fields
  | Null | Bool _ | Number _ | String _ | List _ -> None

let as_list : Json.t -> Json.t list option = function
  | List items -> Some items
  | Null | Bool _ | Number _ | String _ | Object _ -> None

let as_string : Json.t -> string option = function
  | String s -> Some s
  | Null | Bool _ | Number _ | List _ | Object _ -> None

let as_true : Json.t -> unit option = function
  | Bool true -> Some ()
  | Bool false | Null | Number _ | String _ | List _ | Object _ -> None

let whole_number : Json.t -> int option = function
  | Number x when Float.is_integer x && Float.abs x <= Float.of_int largest_int -> Some (Float.to_int x)
  | Number _ | Null | Bool _ | String _ | List _ | Object _ -> None

let int_between lo hi json =
  let in_range n = if lo <= n && n <= hi then Some n else None in
  Option.bind (whole_number json) in_range

let positive = int_between 1 largest_int
let as_price json = Option.bind (whole_number json) Price.of_int
let as_qty json = Option.bind (whole_number json) Qty.of_int
let as_id json = Option.bind (whole_number json) Order_id.of_int
let as_participant json = Option.bind (as_string json) Participant.of_string

(** One word of a fixed list. *)
let one_of words json = Option.bind (as_string json) (fun word -> List.assoc_opt word words)

let as_side = one_of [ ("Buy", Side.Buy); ("Sell", Side.Sell) ]

let as_stp =
  one_of
    [
      ("CancelResting", Cancel_resting);
      ("CancelAggressing", Cancel_aggressing);
      ("CancelBoth", Cancel_both);
      ("DecrementAndCancel", Decrement_and_cancel);
    ]

(** The sender's own number for a command: 1 to 32 letters, digits, [_] or [-]. *)
let as_ref json =
  let is_ref_char = function 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true | _ -> false in
  let is_ref s = String.length s >= 1 && String.length s <= 32 && String.for_all is_ref_char s in
  Option.bind (as_string json) (fun s -> if is_ref s then Some s else None)

(* ---------- fields of an object ---------- *)

(** Refuse unknown names and missing ones. *)
let check_names (fields : fields) ~required ~optional =
  let unknown (name, _) = not (List.mem name required || List.mem name optional) in
  let missing name = not (List.mem_assoc name fields) in
  match (List.filter unknown fields, List.filter missing required) with
  | [], [] -> Ok ()
  | (name, _) :: _, _ -> Error ("unexpected field: " ^ name)
  | [], name :: _ -> Error ("missing field: " ^ name)

(** Read a field that is there (after [check_names]) with [read], which gives [None] for a wrong value. *)
let get fields name read =
  match Option.bind (Json.field fields name) read with
  | Some value -> Ok value
  | None -> Error ("wrong value for " ^ name)

(** Like [get], but the field may be left out. *)
let get_optional fields name read =
  match Json.field fields name with
  | None -> Ok None
  | Some _ ->
      let* value = get fields name read in
      Ok (Some value)

(* ---------- commands ---------- *)

(** v1 records are older than participants, amends, fill-or-kill, risk limits and trading phases. *)
type version = V1 | V2 | V3

(** What all new orders have in common, as a function that only needs the kind of order. *)
let new_order version fields ~required ~optional =
  let is_v1 = match version with V1 -> true | V2 | V3 -> false in
  let* () =
    check_names fields
      ~required:([ "type"; "orderId"; "side"; "qty" ] @ required @ if is_v1 then [] else [ "participant" ])
      ~optional:(if is_v1 then [] else "stp" :: optional)
  in
  let* id = get fields "orderId" as_id in
  let* participant = if is_v1 then Ok Participant.legacy else get fields "participant" as_participant in
  let* side = get fields "side" as_side in
  let* qty = get fields "qty" as_qty in
  let* stp = get_optional fields "stp" as_stp in
  let stp = Option.value stp ~default:Cancel_resting in
  Ok (fun kind -> Order (New { id; participant; side; qty; stp; kind }))

let amend fields =
  let* () = check_names fields ~required:[ "type"; "orderId" ] ~optional:[ "newPrice"; "newTotalQty"; "newQty" ] in
  let* id = get fields "orderId" as_id in
  let* price = get_optional fields "newPrice" as_price in
  let* whole = get_optional fields "newTotalQty" as_qty in
  let* left = get_optional fields "newQty" as_qty in
  let* amount =
    match (whole, left) with
    | Some _, Some _ -> Error "an Amend has newTotalQty or newQty, not both"
    | Some qty, None -> Ok (Some (Whole qty))
    | None, Some qty -> Ok (Some (Left qty))
    | None, None -> Ok None
  in
  match (price, amount) with
  | None, None -> Error "an Amend needs newPrice or newTotalQty"
  | Some price, None -> Ok (Order (Amend { id; change = New_price price }))
  | None, Some amount -> Ok (Order (Amend { id; change = New_qty amount }))
  | Some price, Some amount -> Ok (Order (Amend { id; change = New_price_and_qty (price, amount) }))

let limits fields =
  let* max_order_qty = get_optional fields "maxOrderQty" as_qty in
  let* max_abs_position = get_optional fields "maxAbsPosition" positive in
  Ok { max_order_qty; max_abs_position }

let override json =
  let* fields = as_object json |> Option.to_result ~none:"an override is not an object" in
  let* () = check_names fields ~required:[ "participant" ] ~optional:[ "maxOrderQty"; "maxAbsPosition" ] in
  let* who = get fields "participant" as_participant in
  let* limits = limits fields in
  Ok (who, limits)

let config fields =
  let* () =
    check_names fields ~required:[] ~optional:[ "collarTicks"; "maxOrderQty"; "maxAbsPosition"; "overrides" ]
  in
  let* collar_ticks = get_optional fields "collarTicks" positive in
  let* default_limits = limits fields in
  let* listed = get_optional fields "overrides" as_list in
  let* overrides = map_all override (Option.value listed ~default:[]) in
  let by_participant = Participant_map.of_seq (List.to_seq overrides) in
  if Participant_map.cardinal by_participant < List.length overrides then Error "a participant is listed twice"
  else Ok (Set_config { collar_ticks; default_limits; overrides = by_participant })

let phase_change fields =
  let only names = check_names fields ~required:("type" :: "to" :: names) ~optional:[] in
  let plain change =
    let* () = only [] in
    Ok (Change_phase change)
  in
  let* target = get fields "to" as_string in
  match target with
  | "PreOpen" -> plain To_pre_open
  | "Continuous" -> plain To_continuous
  | "AuctionNoCancel" -> plain To_auction_no_cancel
  | "Closed" -> plain To_closed
  | "AuctionInput" ->
      let* () = only [ "referencePrice"; "bandPercent" ] in
      let* reference_price = get fields "referencePrice" as_price in
      let* band_percent = get fields "bandPercent" (int_between 1 100) in
      Ok (Change_phase (To_auction_input { reference_price; band_percent }))
  | "AuctionRandomClose" ->
      let* () = only [ "seed"; "window" ] in
      let* seed = get fields "seed" (int_between 0 0xffff_ffff) in
      let* window = get fields "window" positive in
      Ok (Change_phase (To_auction_random_close { seed; window }))
  | other -> Error ("unknown phase " ^ other)

(** A command that is about one participant, and nothing else. *)
let about_one fields command =
  let* () = check_names fields ~required:[ "type"; "participant" ] ~optional:[] in
  let* participant = get fields "participant" as_participant in
  Ok (command participant)

(** Whose orders are cancelled is never left open (D88). *)
let operator_cancel fields =
  if List.mem_assoc "everybody" fields then
    let* () = check_names fields ~required:[ "type"; "everybody" ] ~optional:[] in
    let* () = get fields "everybody" as_true in
    Ok (Operator_cancel Everybodys)
  else about_one fields (fun participant -> Operator_cancel (Orders_of participant))

let command version fields =
  let* name = get fields "type" as_string in
  match (name, version) with
  | "NewLimit", _ ->
      let* order = new_order version fields ~required:[ "price" ] ~optional:[ "postOnly" ] in
      let* price = get fields "price" as_price in
      let* post_only = get_optional fields "postOnly" as_true in
      Ok (order (Limit { price; post_only = Option.is_some post_only }))
  | "NewMarket", _ ->
      let* order = new_order version fields ~required:[] ~optional:[] in
      Ok (order Market)
  | "NewIOC", _ ->
      let* order = new_order version fields ~required:[ "price" ] ~optional:[] in
      let* price = get fields "price" as_price in
      Ok (order (Ioc { price }))
  | "NewFOK", (V2 | V3) ->
      let* order = new_order version fields ~required:[ "price" ] ~optional:[] in
      let* price = get fields "price" as_price in
      Ok (order (Fok { price }))
  | "Cancel", _ ->
      let* () = check_names fields ~required:[ "type"; "orderId" ] ~optional:[] in
      let* id = get fields "orderId" as_id in
      Ok (Order (Cancel id))
  | "Amend", (V2 | V3) -> amend fields
  | "ConfigSet", (V2 | V3) ->
      let* () = check_names fields ~required:[ "type"; "config" ] ~optional:[] in
      let* limits = get fields "config" as_object in
      config limits
  | "PhaseChange", (V2 | V3) -> phase_change fields
  | (("Halt" | "Resume") as name), (V2 | V3) ->
      let* () = check_names fields ~required:[ "type" ] ~optional:[] in
      Ok (if String.equal name "Halt" then Halt else Resume)
  | "CancelAll", (V2 | V3) -> about_one fields (fun participant -> Cancel_own participant)
  | "Disable", (V2 | V3) -> about_one fields (fun participant -> Disable participant)
  | "Enable", (V2 | V3) -> about_one fields (fun participant -> Enable participant)
  | "OperatorCancel", (V2 | V3) -> operator_cancel fields
  | other, _ -> Error ("unknown type " ^ other)

(* ---------- records ---------- *)

(** Split [{...,"crc":"cbf43926"}] into [{...}] and the checksum. [None]: the line does not end like that. *)
let split_checksum line =
  let start = {|,"crc":"|} and digits = 8 and stop = {|"}|} in
  let body_length = String.length line - String.length start - digits - String.length stop in
  if body_length < 0 then None
  else
    let crc = String.sub line (body_length + String.length start) digits in
    let body = String.sub line 0 body_length ^ "}" in
    if String.ends_with line ~suffix:(start ^ crc ^ stop) then Some (body, crc) else None

let parse_line line =
  (* The checksum is about the exact text, so it comes before everything else. *)
  let* text, has_checksum =
    match split_checksum line with
    | None -> Ok (line, false)
    | Some (body, crc) when String.equal (Crc32.hex body) crc -> Ok (body, true)
    | Some _ -> Error "checksum mismatch"
  in
  let* fields = Option.bind (Json.parse text) as_object |> Option.to_result ~none:"not a JSON object" in
  let* version =
    match (Option.map whole_number (Json.field fields "v"), has_checksum) with
    | None, false -> Ok V1
    | Some (Some 2), false -> Ok V2
    | Some (Some 3), true -> Ok V3
    | (None | Some (Some (2 | 3))), _ -> Error "v3 records have a checksum, older ones do not"
    | Some _, _ -> Error "unknown log version"
  in
  let v = match version with V1 -> [] | V2 | V3 -> [ "v" ] in
  let optional = match version with V1 | V2 -> [] | V3 -> [ "ref" ] in
  let* () = check_names fields ~required:(v @ [ "seq"; "ts"; "command" ]) ~optional in
  let* seq = get fields "seq" positive in
  let* _time = get fields "ts" whole_number in
  let* _ref = get_optional fields "ref" as_ref in
  let* command_fields = get fields "command" as_object in
  let* command = command version command_fields in
  Ok { seq; command }

type scan = { events : event list; valid_bytes : int; stop : string option }

let scan text =
  let rec next events count from =
    let stop reason = { events = List.rev events; valid_bytes = from; stop = reason } in
    let stopped reason = stop (Some (Printf.sprintf "record %d: %s" (count + 1) reason)) in
    if from = String.length text then stop None
    else
      match String.index_from_opt text from '\n' with
      | None -> stopped "cut off (no newline at its end)"
      | Some newline -> (
          match parse_line (String.sub text from (newline - from)) with
          | Error reason -> stopped reason
          | Ok event when event.seq <> count + 1 -> stopped (Printf.sprintf "has seq %d" event.seq)
          | Ok event -> next (event :: events) (count + 1) (newline + 1))
  in
  next [] 0 0
