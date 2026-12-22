import { withAudit } from "@/lib/observability/auditRoute.js";
import { stripTrailingSlashes } from "../normalizeEndpoint.js";
import { resolveCliApiKey, CliKeySelectionError } from "../resolveApiKey.js";
import { NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { parseTOML, stringifyTOML } from "confbox";

export const dynamic = "force-dynamic";

const execAsync = promisify(exec);

const getCodexDir = () => path.join(os.homedir(), ".codex");
const getCodexConfigPath = () => path.join(getCodexDir(), "config.toml");

// Flatten confbox-parsed TOML into a writable object, preserving nested tables
const parsedToWritable = (obj) => obj ?? {};

// Check if codex CLI is installed (via which/where or config file exists)
const checkCodexInstalled = async () => {
  try {
    const isWindows = os.platform() === "win32";
    const command = isWindows ? "where codex" : "which codex";
    const env = isWindows
      ? { ...process.env, PATH: `${process.env.APPDATA}\\npm;${process.env.PATH}` }
      : process.env;
    await execAsync(command, { windowsHide: true, env });
    return true;
  } catch {
    try {
      await fs.access(getCodexConfigPath());
      return true;
    } catch {
      return false;
    }
  }
};

// Read current config.toml
const readConfig = async () => {
  try {
    const configPath = getCodexConfigPath();
    const content = await fs.readFile(configPath, "utf-8");
    return content;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

// Check if config has ProxyRoute settings
const hasProxyRouteConfig = (config) => {
  if (!config) return false;
  return config.includes("model_provider = \"proxyroute\"") || config.includes("[model_providers.proxyroute]");
};

// GET - Check codex CLI and read current settings
export async function GET() {
  try {
    const isInstalled = await checkCodexInstalled();
    
    if (!isInstalled) {
      return NextResponse.json({
        installed: false,
        config: null,
        message: "Codex CLI is not installed",
      });
    }

    const raw = await readConfig();
    const parsed = raw ? parseTOML(raw) : null;
    // The panel and connect CLI only read model choices and the active endpoint.
    const active = parsed?.model_provider;
    const url = parsed?.model_providers?.[active]?.base_url;
    const config = parsed ? stringifyTOML({
      ...(parsed.model && { model: parsed.model }),
      ...(active && { model_provider: active }),
      ...(active && url && { model_providers: { [active]: { base_url: url } } }),
      ...(parsed.agents?.default_subagent_model && { agents: { default_subagent_model: parsed.agents.default_subagent_model } }),
    }) : null;

    return NextResponse.json({
      installed: true,
      config,
      hasProxyRoute: hasProxyRouteConfig(raw),
      configPath: getCodexConfigPath(),
    });
  } catch (error) {
    console.log("Error checking codex settings:", error);
    return NextResponse.json({ error: "Failed to check codex settings" }, { status: 500 });
  }
}

// POST - Update ProxyRoute settings (merge with existing config)
async function postHandler(request) {
  try {
    const { baseUrl, apiKey, model, subagentModel } = await request.json();
    
    if (typeof baseUrl !== "string" || !baseUrl.trim() || !model) {
      return NextResponse.json({ error: "baseUrl and model are required" }, { status: 400 });
    }

    const codexDir = getCodexDir();
    const configPath = getCodexConfigPath();

    // Ensure directory exists
    await fs.mkdir(codexDir, { recursive: true });

    // Read and parse existing config
    let parsed = {};
    try {
      const existingConfig = await fs.readFile(configPath, "utf-8");
      parsed = parsedToWritable(parseTOML(existingConfig));
    } catch (err) { if (err.code !== "ENOENT") throw err; }

    parsed.model = model;
    parsed.model_provider = "proxyroute";
    const url = stripTrailingSlashes(baseUrl);
    const normalizedBaseUrl = url.endsWith("/v1") ? url : url + "/v1";
    const previous = parsed.model_providers?.["proxyroute"];
    const stored = previous?.http_headers?.Authorization?.match(/^Bearer (.+)$/i)?.[1];
    const selected = resolveCliApiKey(apiKey, normalizedBaseUrl, previous?.base_url, stored);
    parsed.model_providers = { ...parsed.model_providers, proxyroute: {
      name: "ProxyRoute",
      base_url: normalizedBaseUrl,
      wire_api: "responses",
      http_headers: { Authorization: `Bearer ${selected}` },
    } };

    // Subagent model is a scalar under [agents]; agents.<role> now means a custom role
    parsed.agents = { ...parsed.agents, default_subagent_model: subagentModel || model };
    delete parsed.agents.subagent;

    // Write merged config
    const configContent = stringifyTOML(parsed);
    await fs.writeFile(configPath, configContent);

    return NextResponse.json({
      success: true,
      message: "Codex settings applied successfully!",
      configPath,
    });
  } catch (error) {
    if (error instanceof CliKeySelectionError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.log("Error updating codex settings:", error);
    return NextResponse.json({ error: "Failed to update codex settings" }, { status: 500 });
  }
}

// DELETE - Remove ProxyRoute settings only (keep other settings)
async function deleteHandler() {
  try {
    const configPath = getCodexConfigPath();

    // Read and parse existing config
    let parsed = {};
    try {
      const existingConfig = await fs.readFile(configPath, "utf-8");
      parsed = parsedToWritable(parseTOML(existingConfig));
    } catch (error) {
      if (error.code === "ENOENT") {
        return NextResponse.json({
          success: true,
          message: "No config file to reset",
        });
      }
      throw error;
    }

    // Remove ProxyRoute related root fields only if they point to proxyroute
    if (parsed.model_provider === "proxyroute") {
      delete parsed.model;
      delete parsed.model_provider;
    }

    // Remove proxyroute provider section
    delete parsed.model_providers?.proxyroute;

    // Remove subagent configuration (both the current key and the legacy role form)
    delete parsed.agents?.default_subagent_model;
    delete parsed.agents?.subagent;

    // Write updated config
    const configContent = stringifyTOML(parsed);
    await fs.writeFile(configPath, configContent);

    return NextResponse.json({
      success: true,
      message: "ProxyRoute settings removed successfully",
    });
  } catch (error) {
    console.log("Error resetting codex settings:", error);
    return NextResponse.json({ error: "Failed to reset codex settings" }, { status: 500 });
  }
}

export const POST = withAudit("cli-tool.update", postHandler, { target: "codex" });
export const DELETE = withAudit("cli-tool.reset", deleteHandler, { target: "codex" });
