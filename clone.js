#!/usr/bin/env node

const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const pLimit = require("p-limit");
const readline = require("readline");
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

// ─── Constants ────────────────────────────────────────────────────────────────

const BOTFACTORY_URL =
  process.env.BOTFACTORY_URL || "https://botfactory.cs.blip.ai/api";
const POSTMASTER = "postmaster@msging.net";

// Tier → URI prefix for getting router children (master.hosting)
const TIER_MASTER_URI = {
  standard: "master.hosting",
  business: "business.master.hosting",
  enterprise: "enterprise.master.hosting",
};

// Tier → URI prefix for publishing (builder.hosting)
const TIER_BUILDER_URI = {
  standard: "builder.hosting",
  business: "business.builder.hosting",
  enterprise: "enterprise.builder.hosting",
};

const TOTAL_STEPS = 9;
const SKILLS_DIR = "skills";
const RESOURCES_FILE = "resources.json";
const REPORT_FILE = "report.json";

// ─── CLI parsing ──────────────────────────────────────────────────────────────

if (process.argv.length < 3) {
  console.error(
    "Usage: node clone.js config.json [--from <step>] [--skip <step>[,<step>...]]",
  );
  process.exit(1);
}

const configPath = path.resolve(process.argv[2]);
let startFrom = 1;
const skipSteps = new Set();

const fromIndex = process.argv.indexOf("--from");
if (fromIndex !== -1) {
  startFrom = parseInt(process.argv[fromIndex + 1], 10);
  if (isNaN(startFrom) || startFrom < 1 || startFrom > TOTAL_STEPS) {
    console.error(`--from must be between 1 and ${TOTAL_STEPS}`);
    process.exit(1);
  }
}

const skipIndex = process.argv.indexOf("--skip");
if (skipIndex !== -1) {
  const skipArg = process.argv[skipIndex + 1];
  if (!skipArg) {
    console.error("--skip requires step numbers (e.g. --skip 3 or --skip 3,5)");
    process.exit(1);
  }
  for (const s of skipArg.split(",")) {
    const n = parseInt(s.trim(), 10);
    if (isNaN(n) || n < 1 || n > TOTAL_STEPS) {
      console.error(
        `--skip: invalid step number "${s}". Must be between 1 and ${TOTAL_STEPS}`,
      );
      process.exit(1);
    }
    skipSteps.add(n);
  }
}

// ─── Load config ──────────────────────────────────────────────────────────────

let config;
try {
  config = JSON.parse(fs.readFileSync(configPath, "utf8"));
} catch (err) {
  console.error("Error reading config:", err.message);
  process.exit(1);
}

const {
  source,
  target,
  nameReplacements = [],
  portalToken,
  skillKeys = {},
  concurrency = 5,
} = config;

// ─── Report tracker ───────────────────────────────────────────────────────────

const report = {
  timestamp: new Date().toISOString(),
  source: {
    shortName: source.shortName,
    brandId: source.brandId,
    brand: source.brand,
  },
  target: {
    shortName: target.shortName,
    brandId: target.brandId,
    brand: target.brand,
    fullName: target.fullName,
  },
  skillsMapping: [],
  resourceCount: 0,
  steps: {},
  errors: [],
};

function markStep(step, status, detail) {
  report.steps[`step${step}`] = { status, detail };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function commandsUrl(contract) {
  return `https://${contract}.http.msging.net/commands`;
}

/** Send a Blip command to a bot via its contract and auth key */
async function sendCommand(contract, key, command) {
  const res = await axios.post(commandsUrl(contract), command, {
    headers: { "Content-Type": "application/json", Authorization: key },
    timeout: 30000,
  });
  if (res.data.status === "failure") {
    throw new Error(`Blip command failed: ${JSON.stringify(res.data.reason)}`);
  }
  return res.data;
}

/** Ask user for Y/n confirmation */
function confirm(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(`${question} (Y/n): `, (answer) => {
      rl.close();
      resolve(!answer || answer.toLowerCase() === "y");
    });
  });
}

// ─── Naming helpers ───────────────────────────────────────────────────────────

/** Derive target shortName from a source skill shortName */
function deriveShortName(sourceShortName) {
  let name = sourceShortName.replace(source.brandId, target.brandId);
  for (const r of nameReplacements) {
    if (r.scope === "shortName") name = name.replace(r.from, r.to);
  }
  return name;
}

/**
 * Derive target skill fullName from its source configs.json.
 * Format: "{target.brand} {service split by caps} {target.channel} {target.env}"
 * e.g. "MainMenu" → "Target Main Menu WA BETA"
 */
function deriveSkillFullName(sourceShortName) {
  const configsPath = path.join(SKILLS_DIR, sourceShortName, "configs.json");
  const configs = JSON.parse(fs.readFileSync(configsPath, "utf8"));
  const service = configs.service || sourceShortName;
  // Split camelCase/PascalCase with acronym support:
  // "MainMenu" → "Main Menu", "AIAgentHandler" → "AI Agent Handler", "CSAT" → "CSAT"
  const serviceName = service
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") // "AIAgent" → "AI Agent"
    .replace(/([a-z])([A-Z])/g, "$1 $2"); // "mainMenu" → "main Menu"
  return `${target.brand} ${serviceName} ${target.channel} ${target.env}`;
}

// ─── Portal token helpers ─────────────────────────────────────────────────

/** Decode the portal JWT to extract user info (no verification needed) */
function decodePortalToken(token) {
  const payload = token.split(".")[1];
  return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
}

// ─── Auth key helpers ─────────────────────────────────────────────────────────

/**
 * Resolve a bot's authorization key.
 * Priority: 1) config.skillKeys[shortName] 2) BotFactory REST API
 * Returns the full "Key base64..." string ready for use in Authorization headers.
 */
const _authKeyCache = {};
async function resolveAuthKey(shortName) {
  if (_authKeyCache[shortName]) return _authKeyCache[shortName];

  // 1) Check config.skillKeys (pre-filled by user)
  if (skillKeys[shortName]) {
    const accessKey = skillKeys[shortName];
    const decoded = Buffer.from(accessKey, "base64").toString("utf8");
    const raw = `${shortName}:${decoded}`;
    const key = `Key ${Buffer.from(raw).toString("base64")}`;
    _authKeyCache[shortName] = key;
    return key;
  }

  // 2) Fall back to BotFactory API
  const res = await axios.get(`${BOTFACTORY_URL}/application`, {
    params: { shortName },
    headers: { "X-Blip-User-Access-Token": portalToken },
    timeout: 15000,
  });

  const app = res.data;
  if (!app || !app.accessKey) {
    throw new Error(`Could not resolve accessKey for ${shortName}`);
  }

  const decoded = Buffer.from(app.accessKey, "base64").toString("utf8");
  const raw = `${app.shortName}:${decoded}`;
  const key = `Key ${Buffer.from(raw).toString("base64")}`;
  _authKeyCache[shortName] = key;
  return key;
}

/**
 * Resolve the raw base64 accessKey for a bot (for use in application objects).
 */
const _accessKeyCache = {};
async function resolveAccessKey(shortName) {
  if (_accessKeyCache[shortName]) return _accessKeyCache[shortName];

  if (skillKeys[shortName]) {
    _accessKeyCache[shortName] = skillKeys[shortName];
    return skillKeys[shortName];
  }

  const res = await axios.get(`${BOTFACTORY_URL}/application`, {
    params: { shortName },
    headers: { "X-Blip-User-Access-Token": portalToken },
    timeout: 15000,
  });

  const accessKey = res.data && res.data.accessKey;
  if (!accessKey)
    throw new Error(`Could not resolve accessKey for ${shortName}`);
  _accessKeyCache[shortName] = accessKey;
  return accessKey;
}

// ─── BotFactory helpers ───────────────────────────────────────────────────────

function botFactoryHeaders() {
  return {
    "X-Blip-User-Access-Token": portalToken,
    "Content-Type": "application/json",
  };
}

// ─── Step 1: Download skills ─────────────────────────────────────────────────

async function step1_downloadSkills() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 1 — Download Skills (flows, configs, global actions)");
  console.log("══════════════════════════════════════════════════════\n");

  // 1a. Get router children
  const tierUri = TIER_MASTER_URI[source.tier] || "enterprise.master.hosting";
  console.log(
    `Getting router children (tier: ${source.tier}, uri: ${tierUri})...`,
  );

  const settingsRes = await sendCommand(source.contract, source.key, {
    id: randomUUID(),
    method: "get",
    uri: `lime://${tierUri}@msging.net/configuration`,
  });

  // Parse children from router settings
  const settings = settingsRes.resource;
  let children = [];

  // resource.Application is a JSON string containing settings.children[]
  if (settings && settings.Application) {
    try {
      const app =
        typeof settings.Application === "string"
          ? JSON.parse(settings.Application)
          : settings.Application;
      if (app.settings && app.settings.children) {
        children = app.settings.children;
      }
    } catch {
      /* not JSON */
    }
  }

  if (!children.length) {
    // Dump full response to disk so the user can inspect it
    const debugPath = "debug_router_settings.json";
    fs.writeFileSync(debugPath, JSON.stringify(settingsRes, null, 2));
    console.log(`Full router settings response saved to ${debugPath}`);
    throw new Error(
      "Could not find children in router settings. Check the tier or response format.",
    );
  }

  console.log(`Found ${children.length} child skill(s).`);

  // 1b. For each child, resolve auth key and fetch flow, configs, global actions
  fs.mkdirSync(SKILLS_DIR, { recursive: true });

  for (const child of children) {
    // child might have an "Identity" or "shortName" property
    const skillIdentity =
      child.Identity || child.identity || child.shortName || child;
    // Extract shortName from identity (remove @msging.net if present)
    const skillShortName =
      typeof skillIdentity === "string"
        ? skillIdentity.replace(/@msging\.net$/, "")
        : String(skillIdentity);

    console.log(`\n  → Skill: ${skillShortName}`);

    // Resolve the skill's auth key
    console.log(`    Resolving auth key...`);
    const authKey = await resolveAuthKey(skillShortName);
    console.log(`    Auth key resolved.`);

    // Determine the contract for this skill (same as source contract)
    const skillContract = source.contract;

    // Fetch flow, configs, global actions
    const skillDir = path.join(SKILLS_DIR, skillShortName);
    fs.mkdirSync(skillDir, { recursive: true });

    // Working Flow
    console.log(`    Fetching flow...`);
    const flowRes = await sendCommand(skillContract, authKey, {
      id: randomUUID(),
      method: "get",
      uri: "/buckets/blip_portal:builder_working_flow?$take=100",
      to: POSTMASTER,
    });
    fs.writeFileSync(
      path.join(skillDir, "flow.json"),
      JSON.stringify(flowRes.resource, null, 2),
    );

    // Builder configs
    console.log(`    Fetching configs...`);
    const configsRes = await sendCommand(skillContract, authKey, {
      id: randomUUID(),
      method: "get",
      uri: "/buckets/blip_portal:builder_working_configuration?$take=100",
      to: POSTMASTER,
    });
    fs.writeFileSync(
      path.join(skillDir, "configs.json"),
      JSON.stringify(configsRes.resource, null, 2),
    );

    // Global actions
    console.log(`    Fetching global actions...`);
    const gaRes = await sendCommand(skillContract, authKey, {
      id: randomUUID(),
      method: "get",
      uri: "/buckets/blip_portal:builder_working_global_actions?$take=100",
      to: POSTMASTER,
    });
    fs.writeFileSync(
      path.join(skillDir, "global_actions.json"),
      JSON.stringify(gaRes.resource, null, 2),
    );

    console.log(`    ✓ Saved to ${skillDir}/`);
    await delay(200);
  }

  console.log(`\nStep 1 complete. ${children.length} skill(s) downloaded.`);
  markStep(1, "success", `${children.length} skills downloaded`);
}

// ─── Step 2: Download resources ──────────────────────────────────────────────

async function step2_downloadResources() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 2 — Download Resources");
  console.log("══════════════════════════════════════════════════════\n");

  // List resource IDs
  console.log("Listing resources from source router...");
  const listRes = await sendCommand(source.contract, source.key, {
    id: randomUUID(),
    method: "get",
    uri: "/resources",
  });

  const ids = (listRes.resource && listRes.resource.items) || [];
  console.log(`Found ${ids.length} resource(s).`);

  // Fetch each resource with concurrency
  const limit = pLimit(concurrency);
  const resources = [];
  let fetched = 0;

  const tasks = ids.map((id) =>
    limit(async () => {
      try {
        const res = await sendCommand(source.contract, source.key, {
          id: randomUUID(),
          method: "get",
          uri: `/resources/${encodeURIComponent(id)}`,
        });
        resources.push({ id, type: res.type, resource: res.resource });
        fetched++;
        process.stdout.write(`  Fetched: ${id} (${fetched}/${ids.length})\n`);
      } catch (err) {
        console.warn(
          `  WARNING: could not fetch resource "${id}": ${err.message}`,
        );
      }
    }),
  );

  await Promise.all(tasks);

  fs.writeFileSync(RESOURCES_FILE, JSON.stringify(resources, null, 2));
  console.log(
    `\nStep 2 complete. ${resources.length} resource(s) saved to ${RESOURCES_FILE}.`,
  );
  report.resourceCount = resources.length;
  markStep(2, "success", `${resources.length} resources downloaded`);
}

// ─── Step 3: Create router ───────────────────────────────────────────────────

async function step3_createRouter() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 3 — Create Router");
  console.log("══════════════════════════════════════════════════════\n");

  const body = {
    tenant: target.tenant,
    shortName: target.shortName,
    fullName: target.fullName,
    imageUrl: target.imageUrl,
    shouldBuildUsingBuilder: target.shouldBuildUsingBuilder !== false,
  };

  console.log("Creating router:", JSON.stringify(body, null, 2));

  try {
    const res = await axios.post(`${BOTFACTORY_URL}/application/router`, body, {
      headers: botFactoryHeaders(),
      timeout: 30000,
    });
    console.log(`Router created: ${res.status}`);
    markStep(3, "success", `Router "${target.shortName}" created`);
  } catch (err) {
    // 409 or 405 = already exists, treat as success
    const status = err.response && err.response.status;
    if (status === 409 || status === 405) {
      console.log(
        `WARNING: Router already exists (HTTP ${status}). Continuing.`,
      );
      markStep(3, "success", `Router already existed (${status})`);
    } else {
      throw err;
    }
  }
}

// ─── Step 4: Create skills ───────────────────────────────────────────────────

async function step4_createSkills() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 4 — Create Skills");
  console.log("══════════════════════════════════════════════════════\n");

  // Read downloaded skill directories to get source skill names
  const sourceSkillNames = getSourceSkillNames();
  console.log(`Found ${sourceSkillNames.length} source skill(s) on disk.`);

  // Build target skill bodies
  const skillBodies = sourceSkillNames.map((srcName) => {
    const targetShortName = deriveShortName(srcName);
    const targetFullName = deriveSkillFullName(srcName);

    return {
      source: srcName,
      body: {
        tenant: target.tenant,
        shortName: targetShortName,
        fullName: targetFullName,
        imageUrl: target.imageUrl,
        shouldBuildUsingBuilder: target.shouldBuildUsingBuilder !== false,
      },
    };
  });

  // Print and ask for confirmation
  console.log("\nSkills to create:\n");
  console.log(
    JSON.stringify(
      skillBodies.map((s) => s.body),
      null,
      2,
    ),
  );

  const ok = await confirm("\nProceed with skill creation?");
  if (!ok) {
    throw new Error("User cancelled skill creation.");
  }

  // Create each skill
  const mapping = [];
  for (const { source: srcName, body } of skillBodies) {
    try {
      const res = await axios.post(
        `${BOTFACTORY_URL}/application/chatbot`,
        body,
        {
          headers: botFactoryHeaders(),
          timeout: 30000,
        },
      );
      console.log(`  Created: "${body.shortName}" → ${res.status}`);
      mapping.push({
        source: srcName,
        target: body.shortName,
        fullName: body.fullName,
      });
    } catch (err) {
      const status = err.response && err.response.status;
      if (status === 409 || status === 405) {
        console.log(
          `  WARNING: "${body.shortName}" already exists (HTTP ${status}). Continuing.`,
        );
        mapping.push({
          source: srcName,
          target: body.shortName,
          fullName: body.fullName,
        });
      } else {
        throw err;
      }
    }
    await delay(500);
  }

  report.skillsMapping = mapping;
  console.log(`\nStep 4 complete. ${mapping.length} skill(s) processed.`);
  markStep(4, "success", `${mapping.length} skills created`);
}

// ─── Step 5: Upload resources ────────────────────────────────────────────────

async function step5_uploadResources() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 5 — Upload Resources");
  console.log("══════════════════════════════════════════════════════\n");

  // Load resources from disk
  let resources;
  try {
    resources = JSON.parse(fs.readFileSync(RESOURCES_FILE, "utf8"));
  } catch {
    throw new Error(`Cannot read ${RESOURCES_FILE}. Run from step 2 first.`);
  }

  if (!resources.length) {
    console.log("No resources to upload. Skipping.");
    markStep(5, "success", "No resources");
    return;
  }

  // Chunk into batches of 10
  const BATCH_SIZE = 10;
  const batches = [];
  for (let i = 0; i < resources.length; i += BATCH_SIZE) {
    batches.push(resources.slice(i, i + BATCH_SIZE));
  }

  console.log(
    `Uploading ${resources.length} resource(s) in ${batches.length} batch(es) to "${target.shortName}"...`,
  );

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const body = {
      resources: batch.map((r) => ({
        resourceName: r.id,
        resourceValue: r.resource,
      })),
    };

    const url = `${BOTFACTORY_URL}/configurations/resource?shortName=${encodeURIComponent(target.shortName)}`;
    const res = await axios.post(url, body, {
      headers: botFactoryHeaders(),
      timeout: 30000,
    });
    console.log(
      `  Batch ${i + 1}/${batches.length}: ${res.status} (${batch.length} resources)`,
    );
    await delay(300);
  }

  console.log(`\nStep 5 complete. ${resources.length} resource(s) uploaded.`);
  markStep(5, "success", `${resources.length} resources uploaded`);
}

// ─── Step 6: Upload flows ────────────────────────────────────────────────────

async function step6_uploadFlows() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 6 — Upload Flows");
  console.log("══════════════════════════════════════════════════════\n");

  const mapping = getSkillMapping();

  for (const { source: srcName, target: tgtName } of mapping) {
    console.log(`  → ${srcName} → ${tgtName}`);

    // Read source flow
    const flowPath = path.join(SKILLS_DIR, srcName, "flow.json");
    const flow = JSON.parse(fs.readFileSync(flowPath, "utf8"));

    // Resolve target skill auth key
    console.log(`    Resolving auth key for ${tgtName}...`);
    const authKey = await resolveAuthKey(tgtName);

    // Upload flow as-is (no substitution needed in this step)
    console.log(`    Uploading flow...`);
    await sendCommand(source.contract, authKey, {
      id: randomUUID(),
      method: "set",
      uri: "/buckets/blip_portal%3Abuilder_working_flow",
      to: POSTMASTER,
      type: "application/json",
      resource: flow,
    });

    console.log(`    ✓ Flow uploaded.`);
    await delay(200);
  }

  console.log(`\nStep 6 complete.`);
  markStep(6, "success", `${mapping.length} flows uploaded`);
}

// ─── Step 7: Upload configs ──────────────────────────────────────────────────

async function step7_uploadConfigs() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 7 — Upload Configs");
  console.log("══════════════════════════════════════════════════════\n");

  const mapping = getSkillMapping();

  for (const { source: srcName, target: tgtName } of mapping) {
    console.log(`  → ${srcName} → ${tgtName}`);

    // Read source configs
    const configsPath = path.join(SKILLS_DIR, srcName, "configs.json");
    const configs = JSON.parse(fs.readFileSync(configsPath, "utf8"));

    // Resolve target skill auth key
    console.log(`    Resolving auth key for ${tgtName}...`);
    const authKey = await resolveAuthKey(tgtName);

    // Replace authorizationKey in configs with the target skill's own key
    if (configs.authorizationKey !== undefined) {
      configs.authorizationKey = authKey;
    }

    // Upload working configs
    console.log(`    Uploading working configs...`);
    await sendCommand(source.contract, authKey, {
      id: randomUUID(),
      method: "set",
      uri: "/buckets/blip_portal%3Abuilder_working_configuration",
      to: POSTMASTER,
      type: "application/json",
      resource: configs,
    });

    // Upload published configs
    console.log(`    Uploading published configs...`);
    await sendCommand(source.contract, authKey, {
      id: randomUUID(),
      method: "set",
      uri: "/buckets/blip_portal%3Abuilder_published_configuration",
      to: POSTMASTER,
      type: "application/json",
      resource: configs,
    });

    console.log(`    ✓ Configs uploaded.`);
    await delay(200);
  }

  console.log(`\nStep 7 complete.`);
  markStep(7, "success", `${mapping.length} configs uploaded`);
}

// ─── Step 8: Upload global actions ───────────────────────────────────────────

async function step8_uploadGlobalActions() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 8 — Upload Global Actions");
  console.log("══════════════════════════════════════════════════════\n");

  const mapping = getSkillMapping();

  for (const { source: srcName, target: tgtName } of mapping) {
    console.log(`  → ${srcName} → ${tgtName}`);

    // Read source global actions
    const gaPath = path.join(SKILLS_DIR, srcName, "global_actions.json");
    const globalActions = JSON.parse(fs.readFileSync(gaPath, "utf8"));

    // Resolve target skill auth key
    console.log(`    Resolving auth key for ${tgtName}...`);
    const authKey = await resolveAuthKey(tgtName);

    // Upload working global actions
    console.log(`    Uploading working global actions...`);
    await sendCommand(source.contract, authKey, {
      id: randomUUID(),
      method: "set",
      uri: "/buckets/blip_portal%3Abuilder_working_global_actions",
      to: POSTMASTER,
      type: "application/json",
      resource: globalActions,
    });

    // Upload published global actions
    console.log(`    Uploading published global actions...`);
    await sendCommand(source.contract, authKey, {
      id: randomUUID(),
      method: "set",
      uri: "/buckets/blip_portal%3Abuilder_published_global_actions",
      to: POSTMASTER,
      type: "application/json",
      resource: globalActions,
    });

    console.log(`    ✓ Global actions uploaded.`);
    await delay(200);
  }

  console.log(`\nStep 8 complete.`);
  markStep(8, "success", `${mapping.length} global actions uploaded`);
}

// ─── Step 9: Publish skills ──────────────────────────────────────────────────

async function step9_publishSkills() {
  console.log("\n══════════════════════════════════════════════════════");
  console.log("  STEP 9 — Publish Skills");
  console.log("══════════════════════════════════════════════════════\n");

  const mapping = getSkillMapping();
  const tierBuilderUri =
    TIER_BUILDER_URI[source.tier] || "enterprise.builder.hosting";

  for (const { source: srcName, target: tgtName } of mapping) {
    console.log(`  → Publishing ${tgtName} (from ${srcName})...`);

    // 1. GET the source skill's published configuration (has the converted Application string)
    console.log(`    Fetching source config for ${srcName}...`);
    const srcAuthKey = await resolveAuthKey(srcName);
    const srcConfigRes = await sendCommand(source.contract, srcAuthKey, {
      id: randomUUID(),
      method: "get",
      uri: `lime://${tierBuilderUri}@msging.net/configuration`,
      to: POSTMASTER,
    });

    const srcConfig = srcConfigRes.resource;
    if (!srcConfig || !srcConfig.Application) {
      throw new Error(
        `Source skill ${srcName} has no published Application configuration`,
      );
    }

    // 2. String-replace identifiers and keys (DeskManager FlowHandler pattern)
    const tgtAuthKey = await resolveAuthKey(tgtName);
    const srcAccessKey = await resolveAccessKey(srcName);
    const tgtAccessKey = await resolveAccessKey(tgtName);

    let appStr = srcConfig.Application;
    const authKeyRegex = /(?<="authorizationKey":").*?(?=")/g;
    appStr = authKeyRegex[Symbol.replace](appStr, tgtAuthKey);
    appStr = appStr.split(srcName).join(tgtName);
    appStr = appStr.split(srcAccessKey).join(tgtAccessKey);

    // 3. SET on the target skill
    console.log(`    Publishing to ${tgtName}...`);
    await sendCommand(source.contract, tgtAuthKey, {
      id: randomUUID(),
      method: "set",
      uri: `lime://${tierBuilderUri}@msging.net/configuration`,
      to: POSTMASTER,
      type: "application/json",
      resource: {
        Template: srcConfig.Template || "builder",
        Application: appStr,
      },
    });

    console.log(`    ✓ Published.`);

    // Update the publications list so it shows up in Blip's portal
    console.log(`    Updating publications list for ${tgtName}...`);
    let publications = [];
    let lastInsertedIndex = 0;

    try {
      const pubRes = await sendCommand(source.contract, tgtAuthKey, {
        id: randomUUID(),
        method: "get",
        uri: "/buckets/blip_portal%3Abuilder_latestpublications",
        to: POSTMASTER,
      });
      if (pubRes.resource) {
        publications = pubRes.resource.publications || [];
        lastInsertedIndex = pubRes.resource.lastInsertedIndex || 0;
      }
    } catch {
      // No existing publications — start fresh
    }

    const tokenData = decodePortalToken(portalToken);
    const authorEmail = tokenData.email || tokenData.UserName || "unknown";
    const authorName = tokenData.FullName || authorEmail;

    lastInsertedIndex++;
    publications.unshift({
      authorIdentity: authorEmail,
      author: authorName,
      publishedAt: new Date().toISOString(),
      index: lastInsertedIndex,
      title: "Deployed by automation",
      description: `[flow, globals and configs] from ${srcName}`,
    });

    await sendCommand(source.contract, tgtAuthKey, {
      id: randomUUID(),
      method: "set",
      uri: "/buckets/blip_portal%3Abuilder_latestpublications",
      to: POSTMASTER,
      type: "application/json",
      resource: {
        lastInsertedIndex,
        publications,
      },
    });

    // Store the flow snapshot for this publication index
    console.log(
      `    Storing flow snapshot for publication index ${lastInsertedIndex}...`,
    );
    const snapshotFlow = JSON.parse(
      fs.readFileSync(path.join(SKILLS_DIR, srcName, "flow.json"), "utf8"),
    );
    const snapshotConfigs = JSON.parse(
      fs.readFileSync(path.join(SKILLS_DIR, srcName, "configs.json"), "utf8"),
    );
    const snapshotGlobalActions = JSON.parse(
      fs.readFileSync(
        path.join(SKILLS_DIR, srcName, "global_actions.json"),
        "utf8",
      ),
    );

    await sendCommand(source.contract, tgtAuthKey, {
      id: randomUUID(),
      method: "set",
      uri: `/buckets/blip_portal%3Abuilder_latestpublications%3A${lastInsertedIndex}`,
      to: POSTMASTER,
      type: "application/json",
      resource: {
        flow: snapshotFlow,
        configuration: snapshotConfigs,
        globalActions: snapshotGlobalActions,
      },
    });

    console.log(`    ✓ Publication entry added.`);
    await delay(300);
  }

  console.log(`\nStep 9 complete.`);
  markStep(9, "success", `${mapping.length} skills published`);
}

// ─── Utility: get source skill names from disk ───────────────────────────────

function getSourceSkillNames() {
  if (!fs.existsSync(SKILLS_DIR)) {
    throw new Error(
      `"${SKILLS_DIR}/" directory not found. Run from step 1 first.`,
    );
  }
  return fs
    .readdirSync(SKILLS_DIR)
    .filter((d) => fs.statSync(path.join(SKILLS_DIR, d)).isDirectory());
}

/** Build skill mapping from source skill names on disk */
function getSkillMapping() {
  const sourceSkillNames = getSourceSkillNames();
  return sourceSkillNames.map((srcName) => ({
    source: srcName,
    target: deriveShortName(srcName),
  }));
}

// ─── Main execution ──────────────────────────────────────────────────────────

const steps = [
  { num: 1, fn: step1_downloadSkills },
  { num: 2, fn: step2_downloadResources },
  { num: 3, fn: step3_createRouter },
  { num: 4, fn: step4_createSkills },
  { num: 5, fn: step5_uploadResources },
  { num: 6, fn: step6_uploadFlows },
  { num: 7, fn: step7_uploadConfigs },
  { num: 8, fn: step8_uploadGlobalActions },
  { num: 9, fn: step9_publishSkills },
];

(async () => {
  console.log("╔════════════════════════════════════════════════════════╗");
  console.log("║           Router Clone Script by Amanda Severo         ║");
  console.log("╚════════════════════════════════════════════════════════╝");
  console.log(`\n  Source: ${source.shortName} (${source.brand})`);
  console.log(`  Target: ${target.shortName} (${target.brand})`);
  console.log(`  Starting from step: ${startFrom}`);
  if (skipSteps.size)
    console.log(`  Skipping steps: ${[...skipSteps].join(", ")}`);
  console.log(`  Config: ${configPath}\n`);

  // Mark skipped steps
  for (let i = 1; i < startFrom; i++) {
    markStep(i, "skipped", "Resumed from later step");
  }

  for (const { num, fn } of steps) {
    if (num < startFrom) continue;
    if (skipSteps.has(num)) {
      console.log(`\n  ⤳ Step ${num} SKIPPED (--skip)`);
      markStep(num, "skipped", "Skipped via --skip flag");
      continue;
    }

    try {
      await fn();
    } catch (err) {
      const msg = err.response
        ? `HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}`
        : err.message || JSON.stringify(err);
      console.error(`\n✗ Step ${num} FAILED: ${msg}`);
      markStep(num, "failed", msg);
      report.errors.push({ step: num, error: msg });

      // Write partial report before exiting
      fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
      console.log(`\nPartial report saved to ${REPORT_FILE}`);
      process.exit(1);
    }
  }

  // ─── Summary report ──────────────────────────────────────────────────────
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
  console.log("\n╔════════════════════════════════════════════════════════╗");
  console.log("║            Clone Complete                              ║");
  console.log("╚════════════════════════════════════════════════════════╝");
  console.log(`\n  Report saved to ${REPORT_FILE}`);
  console.log(`  Skills: ${report.skillsMapping.length}`);
  console.log(`  Resources: ${report.resourceCount}`);
  console.log(`  All steps: OK\n`);
})();
