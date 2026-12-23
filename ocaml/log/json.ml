type t =
  | Null
  | Bool of bool
  | Number of float
  | String of string
  | List of t list
  | Object of (string * t) list

exception Not_json

(* Every function below takes the position where something starts, and returns what it read and the position
   after it. *)

let parse_exn text =
  let length = String.length text in
  let has i char = i < length && Char.equal text.[i] char in
  let expect i char = if has i char then i + 1 else raise Not_json in
  let rec skip_space i =
    if has i ' ' || has i '\t' || has i '\n' || has i '\r' then skip_space (i + 1) else i
  in
  let word i word value =
    let stop = i + String.length word in
    if stop <= length && String.equal (String.sub text i (String.length word)) word then (value, stop)
    else raise Not_json
  in
  let rec digits i = if i < length && text.[i] >= '0' && text.[i] <= '9' then digits (i + 1) else i in
  let digits_1 i = if digits i > i then digits i else raise Not_json in
  (* -12.5e+3: no leading zeros, and digits after the point and after the e *)
  let number start =
    let i = if has start '-' then start + 1 else start in
    let i = if has i '0' then i + 1 else digits_1 i in
    let i = if has i '.' then digits_1 (i + 1) else i in
    let has_exponent = has i 'e' || has i 'E' in
    let i = if has_exponent then i + 1 else i in
    let i = if has_exponent && (has i '+' || has i '-') then i + 1 else i in
    let i = if has_exponent then digits_1 i else i in
    (Number (float_of_string (String.sub text start (i - start))), i)
  in
  let hex_digit i =
    if i >= length then raise Not_json
    else
      match text.[i] with
      | '0' .. '9' as c -> Char.code c - Char.code '0'
      | 'a' .. 'f' as c -> Char.code c - Char.code 'a' + 10
      | 'A' .. 'F' as c -> Char.code c - Char.code 'A' + 10
      | _ -> raise Not_json
  in
  (* \u0041. Half of a surrogate pair is not a character; no log field may contain one, so any other character
     that is not allowed there can stand for it. *)
  let unicode_escape i =
    let code = List.fold_left (fun code k -> (code * 16) + hex_digit (i + k)) 0 [ 0; 1; 2; 3 ] in
    if Uchar.is_valid code then Uchar.of_int code else Uchar.rep
  in
  let string start =
    let out = Buffer.create 16 in
    let rec from i =
      if i >= length then raise Not_json
      else
        match text.[i] with
        | '"' -> (Buffer.contents out, i + 1)
        | '\000' .. '\031' -> raise Not_json
        | '\\' when i + 1 < length -> escape text.[i + 1] (i + 2)
        | c ->
            Buffer.add_char out c;
            from (i + 1)
    and escape c next =
      let add plain =
        Buffer.add_char out plain;
        from next
      in
      match c with
      | '"' | '\\' | '/' -> add c
      | 'b' -> add '\b'
      | 'f' -> add '\012'
      | 'n' -> add '\n'
      | 'r' -> add '\r'
      | 't' -> add '\t'
      | 'u' ->
          Buffer.add_utf_8_uchar out (unicode_escape next);
          from (next + 4)
      | _ -> raise Not_json
    in
    from (expect start '"')
  in
  let rec value i =
    let i = skip_space i in
    if i >= length then raise Not_json
    else
      match text.[i] with
      | 'n' -> word i "null" Null
      | 't' -> word i "true" (Bool true)
      | 'f' -> word i "false" (Bool false)
      | '"' ->
          let s, i = string i in
          (String s, i)
      | '[' ->
          let items, i = items (i + 1) ~read:value ~close:']' in
          (List items, i)
      | '{' ->
          let fields, i = items (i + 1) ~read:field ~close:'}' in
          (Object fields, i)
      | _ -> number i
  and field i =
    let name, i = string (skip_space i) in
    let value, i = value (expect (skip_space i) ':') in
    ((name, value), i)
  (* What is between brackets: nothing, or items with commas between them. *)
  and items : 'a. int -> read:(int -> 'a * int) -> close:char -> 'a list * int =
   fun i ~read ~close ->
    let rec one_or_more i =
      let item, i = read i in
      let i = skip_space i in
      if has i ',' then
        let others, i = one_or_more (i + 1) in
        (item :: others, i)
      else ([ item ], expect i close)
    in
    let first = skip_space i in
    if has first close then ([], first + 1) else one_or_more first
  in
  let result, i = value 0 in
  if skip_space i = length then result else raise Not_json

let parse text = match parse_exn text with value -> Some value | exception Not_json -> None
let field fields name = List.assoc_opt name (List.rev fields)
