// Loaded only by checks. Quorum holds a review while the Mac is short of memory,
// so without this a busy Mac fails checks that have nothing to do with memory.
// The real programs still run, and a reading that fails or can't be understood is
// passed on as it is. Only a genuine shortage is read as normal.
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

const real = child.execFile;
const run = promisify(real);
child.execFile = (...input) => real(...input);
child.execFile[promisify.custom] = async (program, ...rest) => {
  const result = await run(program, ...rest);
  const stdout =
    program === "/usr/bin/memory_pressure" ? result.stdout.replace(/(free percentage:\s*)1?\d(\.\d+)?%/i, (_, label) => label + "50%")
    : program === "/usr/sbin/sysctl" && rest[0]?.includes("kern.memorystatus_vm_pressure_level") ? result.stdout.replace(/^[24]$/m, "1")
    : result.stdout;
  return { ...result, stdout };
};
syncBuiltinESMExports();
