(** What dividing leaves over, one bit at a time. *)
let rec remainder c ~bits =
  if bits = 0 then c
  else
    let half = c lsr 1 in
    remainder (if c land 1 = 1 then 0xedb8_8320 lxor half else half) ~bits:(bits - 1)

(** The remainder for every value of a byte. *)
let table = Array.init 256 (remainder ~bits:8)

let hex text =
  let add crc char = table.((crc lxor Char.code char) land 0xff) lxor (crc lsr 8) in
  Printf.sprintf "%08x" (String.fold_left add 0xffff_ffff text lxor 0xffff_ffff)
