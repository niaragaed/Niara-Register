/**
 * Stand-in for ../../../index.ts in container.test.ts: the real shutdown
 * module, no network and no database. The test runs the Dockerfile's exact argv
 * with this folder as the working directory, so "index.ts" is this file.
 */
import { installShutdown } from "../../../shutdown";

let runs = 0;
installShutdown({
  steps: [
    {
      name: "slow step",
      // Slow enough for the test's second SIGTERM to arrive while it runs.
      run: async () => {
        runs++;
        await new Promise((resolve) => setTimeout(resolve, 500));
        console.log(`[fixture] slow step ran ${runs} time(s)`);
      },
    },
    { name: "failing step", run: () => Promise.reject(new Error("fixture failure")) },
  ],
});

setInterval(() => {}, 60_000); // keeps the process alive, like the polling loops
console.log("[fixture] ready");
