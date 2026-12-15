"use server";

import { NextResponse } from "next/server";
import { getMitmAlias, setMitmAliasAll } from "@/models";
import { getMitmStatus } from "@/mitm/manager";
import { writeAliasForTool } from "@/lib/mitmAliasCache";

// GET - Get MITM aliases for a tool
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const toolName = searchParams.get("tool");
    const aliases = await getMitmAlias(toolName || undefined);
    return NextResponse.json({ aliases });
  } catch (error) {
    console.log("Error fetching MITM aliases:", error.message);
    return NextResponse.json({ error: "Failed to fetch aliases" }, { status: 500 });
  }
}

// PUT - Save MITM aliases for a specific tool
export async function PUT(request) {
  try {
    const { tool, mappings, contextWindows } = await request.json();

    if (!tool || !mappings || typeof mappings !== "object") {
      return NextResponse.json({ error: "tool and mappings required" }, { status: 400 });
    }

    // Check if DNS is enabled for this tool
    const status = await getMitmStatus();
    if (!status.dnsStatus || !status.dnsStatus[tool]) {
      return NextResponse.json(
        { error: `DNS must be enabled for ${tool} before editing model mappings` },
        { status: 403 }
      );
    }

    const filtered = {};
    for (const [alias, model] of Object.entries(mappings)) {
      if (typeof model === "string" && model.trim()) {
        filtered[alias] = model.trim();
      }
    }

    // Keep catalog capacity metadata alongside aliases in the standalone JSON
    // cache. It is deliberately namespaced so the MITM resolver never treats
    // it as a model mapping.
    if (contextWindows !== undefined) {
      if (tool !== "antigravity") {
        return NextResponse.json({ error: "contextWindows are only supported for Antigravity" }, { status: 400 });
      }
      if (!contextWindows || typeof contextWindows !== "object" || Array.isArray(contextWindows)) {
        return NextResponse.json({ error: "contextWindows must be an object" }, { status: 400 });
      }
      const filteredContextWindows = Object.create(null);
      for (const [alias, value] of Object.entries(contextWindows)) {
        const numeric = typeof value === "string" && value.trim() ? Number(value) : value;
        if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(alias) && Number.isSafeInteger(numeric) && numeric > 0) {
          filteredContextWindows[alias] = numeric;
        }
      }
      if (Object.keys(filteredContextWindows).length > 0) filtered.__contextWindows = filteredContextWindows;
    }

    await setMitmAliasAll(tool, filtered);
    writeAliasForTool(tool, filtered);
    return NextResponse.json({ success: true, aliases: filtered });
  } catch (error) {
    console.log("Error saving MITM aliases:", error.message);
    return NextResponse.json({ error: "Failed to save aliases" }, { status: 500 });
  }
}
