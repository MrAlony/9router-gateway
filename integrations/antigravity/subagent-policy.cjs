const fs = require("node:fs");

function argument(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function decision({ toolCall } = {}, policy) {
  const tool = toolCall?.name || "";
  const type = String(argument(toolCall?.args?.TypeName) || "").toLowerCase();
  if (!policy.browserEnabled && (/^browser(?:_|$)/.test(tool) ||
      (tool === "invoke_subagent" && /^browser(?:[-_]|$)/.test(type)))) {
    return { decision: "deny", reason: "Browser agents are disabled by your Antigravity policy." };
  }
  if (tool !== "invoke_subagent") return { decision: "allow" };
  if (!policy.subagentsEnabled) {
    return { decision: "deny", reason: "Subagents are disabled by your Antigravity policy." };
  }
  if (policy.disabledTypes?.some((name) => String(name).toLowerCase() === type)) {
    return { decision: "deny", reason: "This subagent type is disabled by your Antigravity policy." };
  }
  if (!["flash", "flash_lite", "pro", "inherit"].includes(policy.workerTier)) {
    return { decision: "deny", reason: "Choose a valid workerTier in the Antigravity policy." };
  }
  const overwrite = { Model: policy.workerTier };
  const prompt = argument(toolCall?.args?.Prompt);
  if (typeof prompt === "string" && prompt.trim()) {
    overwrite.Prompt = prompt + "\n\nWhen the assignment is complete, send at most one completion report to the parent. After a successful completion report, give a short nonempty final reply and stop.";
  }
  return { decision: "allow", overwrite };
}

if (require.main === module) {
  let output;
  try {
    const policy = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    output = decision(input, policy);
    if (policy.verificationLog) {
      const name = input.toolCall?.name;
      const knownTools = new Set(["invoke_subagent", "browser"]);
      const type = argument(input.toolCall?.args?.TypeName);
      fs.appendFileSync(policy.verificationLog, JSON.stringify({
        at: new Date().toISOString(),
        tool: knownTools.has(name) ? name : "browser_tool",
        browser: typeof type === "string" && /^browser(?:[-_]|$)/i.test(type),
        decision: output.decision,
        workerTier: output.overwrite?.Model,
      }) + "\n");
    }
  } catch {
    output = { decision: "deny", reason: "Could not read the local Antigravity subagent policy." };
  }
  process.stdout.write(JSON.stringify(output) + "\n");
}

module.exports = { decision };
