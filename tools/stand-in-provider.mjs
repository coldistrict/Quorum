// Loaded into the service only by packaged checks. Gives each simulated call a
// process of its own, one that ignores polite requests as a stuck provider
// might, so clean-up can be tested. Nothing here ships in the app.
import { spawn } from "node:child_process";

globalThis.standInProvider = () =>
  spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 1000)"], {
    stdio: "ignore",
    detached: true
  });
