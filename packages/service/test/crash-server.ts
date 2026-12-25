// Subprocess fixture: a review is killed immediately before or after one
// provider handoff. Temporary folders only.
import { join } from "node:path";
import { createCollabServer } from "../src/server.ts";
import { simulatedPort } from "../src/simulate.ts";

const [directory, at, point] = process.argv.slice(2) as [string, string, "before" | "after"];
if (!directory.includes("quorum-crash-test-")) throw new Error("Temporary fixture required");
const log = join(directory, "calls.jsonl");
let count = 0;
const die = () => process.kill(process.pid, "SIGKILL");

const app = createCollabServer({
  // A busy Mac would hold the review, and this would end without a crash.
  memoryPressure: async () => "green",
  stateFile: join(directory, "collab.sqlite"),
  desktop: true,
  planningOnly: true,
  serialReviews: true,
  planning: {
    codexBinary: "/unused",
    portFactory: () => {
      const port = simulatedPort({ log, delayMs: 0 });
      return {
        ...port,
        async call(input) {
          const handoff = ++count === Number(at);
          if (handoff && point === "before") die();
          const reply = await port.call(input);
          if (handoff) die();
          return reply;
        }
      };
    }
  }
});
const create = (goal: string) =>
  app.coordinator.createRun({
    goal,
    planningModels: { codex: { model: "a", effort: "high" }, claude: { model: "b", effort: "high" } }
  });
create("Survive a crash");
// Still waiting its turn when the first one dies.
if (process.argv[5] === "queued") create("Waiting");
