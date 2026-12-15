// A tar that, like bsdtar (macOS's tar, libarchive), stops reading its input at the end-of-archive marker and exits
// without reading the rest; GNU tar reads on to the end. What it read is unpacked by the real tar, with the same
// arguments. Takes no script.
import { spawnSync } from "node:child_process";
import { readSync } from "node:fs";

const BLOCK = 512;
const read = [];
let dataBlocks = 0;
let zeroBlocks = 0;
while (zeroBlocks < 2) {
  const block = Buffer.alloc(BLOCK);
  let filled = 0;
  while (filled < BLOCK) {
    const n = readSync(0, block, filled, BLOCK - filled, null);
    if (n === 0) break;
    filled += n;
  }
  read.push(block.subarray(0, filled));
  if (filled < BLOCK) break; // Cut short: the real tar reports it.
  if (dataBlocks > 0) {
    dataBlocks--;
  } else if (block.every((byte) => byte === 0)) {
    zeroBlocks++;
  } else {
    zeroBlocks = 0;
    const size = parseInt(block.toString("latin1", 124, 136).replace(/\0/g, "").trim() || "0", 8);
    dataBlocks = Math.ceil(size / BLOCK);
  }
}

const result = spawnSync("tar", process.argv.slice(2), { input: Buffer.concat(read), stdio: ["pipe", "inherit", "inherit"] });
process.exit(result.status ?? 1);
