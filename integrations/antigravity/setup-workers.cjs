const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { MODEL_SYNONYMS } = require("../../src/mitm/config.js");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}

function writeJson(file, value) {
  const temp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  fs.renameSync(temp, file);
}

async function main() {
  const { values } = parseArgs({
    options: {
      "worker-model": { type: "string" },
      "data-dir": { type: "string" },
      "config-dir": { type: "string" },
      "map-hydrogen-xhigh": { type: "boolean", default: false },
      port: { type: "string", default: "20128" },
    },
  });
  const model = values["worker-model"]?.trim();
  const port = Number(values.port);
  if (!model || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Specify --worker-model and a valid local router port");
  }
  if (values["data-dir"]) process.env.DATA_DIR = path.resolve(values["data-dir"]);
  if (!process.env.DATA_DIR) throw new Error("Specify --data-dir or set DATA_DIR to the running fork's data folder");

  const api = require("../../cli/src/cli/api/client.js");
  api.configure({ host: "127.0.0.1", port });
  const config = path.resolve(values["config-dir"] || path.join(os.homedir(), ".gemini", "config"));
  const hookFile = path.join(config, "hooks.json");
  const policyFile = path.join(config, "9router-subagents.json");
  const hooks = readJson(hookFile, {});
  const policy = {
    ...require("./subagent-policy.example.json"),
    ...readJson(policyFile, {}),
    workerTier: "flash",
  };
  const script = path.join(__dirname, "subagent-policy.cjs");
  hooks["9router-subagents"] = {
    enabled: true,
    PreToolUse: [{
      matcher: "invoke_subagent|browser|browser_.*",
      hooks: [{ type: "command", command: 'node "' + script + '" "' + policyFile + '"', timeout: 8 }],
    }],
  };

  const current = await api.getMitmMappings("antigravity");
  if (!current.success) throw new Error(current.error);
  const aliases = { ...current.data.aliases };
  const workerSlots = new Set(Object.values(MODEL_SYNONYMS.antigravity)
    .filter((name) => /^gemini-3\.[678]-flash-(low|medium|high)$/.test(name)));
  workerSlots.add("gemini-4-hydrogen-tiered-high");
  workerSlots.add("gemini-4-hydrogen-tiered-xhigh");
  if (values["map-hydrogen-xhigh"]) workerSlots.add("gemini-4-hydrogen-xhigh");
  for (const slot of workerSlots) aliases[slot] = model;
  const saved = await api.saveMitmMappings("antigravity", aliases);
  if (!saved.success) throw new Error(saved.error);
  if ([...workerSlots].some((slot) => saved.data.aliases?.[slot] !== model)) {
    throw new Error("9Router did not save all worker mappings");
  }

  fs.mkdirSync(config, { recursive: true });
  writeJson(policyFile, policy);
  writeJson(hookFile, hooks);
  console.log("Configured " + workerSlots.size + " Antigravity slots for " + model);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
