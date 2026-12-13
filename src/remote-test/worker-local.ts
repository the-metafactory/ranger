import { workerOnlyEntry } from "./worker-only-entry.ts";

await workerOnlyEntry("unix", args => {
 const [mode, flag, path] = args;
 if (args.length !== 3 || mode !== "--local-stdio" || flag !== "--config" ||
     Object.keys(process.env).some(key => key.startsWith("SSH_"))) throw Error("Invalid local worker invocation");
 return path;
});
