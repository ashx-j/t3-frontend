export const TRANSFERS_FOLDER = "boat-transfers";
export const TRANSFER_IDLE_MS = 10 * 60_000;
export const TransferIdPattern = /^[A-Za-z0-9-]{1,64}$/;
export const TRANSFER_PATH = "/api/boat/transfers";

export function removeTransfer(id: string, keepArrived = false) {
  if (!TransferIdPattern.test(id)) throw new Error("Invalid transfer id");
  return `base="$HOME/.t3/userdata/${TRANSFERS_FOLDER}/${id}"
rm -f "$base.json"
${keepArrived ? 'test ! -f "$base.git/refs/t3b/report" || exit 0' : ""}
rm -rf "$base.git" "$base.bytes"`;
}
