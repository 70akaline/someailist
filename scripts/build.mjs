import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const sources = [
  {
    name: "openai",
    outputName: "openai",
    url: "https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/openai",
  },
  {
    name: "anthropic",
    outputName: "anthropic",
    url: "https://raw.githubusercontent.com/v2fly/domain-list-community/master/data/anthropic",
  },
  {
    name: "claude",
    outputName: "anthropic",
    url: "https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Surge/Claude/Claude.list",
  },
  {
    name: "grok",
    outputName: "grok",
    sourceLabel: "built-in",
    text: ["full:api.mixpanel.com", "grok.com", "x.ai"].join("\n"),
    writeTracking: false,
  },
  {
    name: "cursor",
    outputName: "cursor",
    sourceLabel: "built-in",
    text: ["cursor-cdn.com", "cursor.sh", "cursorapi.com", "graphite.com"].join("\n"),
    writeTracking: false,
  },
];

const extraMainRulesBySource = {
  anthropic: [
    "DOMAIN-SUFFIX,anthropic.com",
    "DOMAIN-SUFFIX,claude.com",
    "DOMAIN-SUFFIX,anthropiccdn.com",
    "DOMAIN,cdn.usefathom.com",
  ],
};

const extraTrackingRulesBySource = {
  anthropic: [
    "DOMAIN-SUFFIX,datadoghq.com",
    "DOMAIN,s-cdn.anthropic.com",
    "DOMAIN,b-0.hexagon-cdn.com",
  ],
};

const commaRuleTypes = new Set(["DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "URL-REGEX"]);

const trackingKeywordPattern =
  /(telemetry|tracking|analytics|analytic|metrics?|measure|measurement|stats|statistic|event|events|sentry|datadog|intake|collect|collector|beacon|pixel|sdk|log|logging|monitor|observability|sessionreplay)/i;

function dedupeRules(rules) {
  const seen = new Set();
  const deduped = [];

  for (const rule of rules) {
    if (seen.has(rule)) {
      continue;
    }
    seen.add(rule);
    deduped.push(rule);
  }

  return deduped;
}

function stripComment(line) {
  const commentIndex = line.indexOf("#");
  if (commentIndex === -1) {
    return { content: line.trim(), comment: "" };
  }

  return {
    content: line.slice(0, commentIndex).trim(),
    comment: line.slice(commentIndex + 1).trim(),
  };
}

function parseEntry(rawLine, currentSection) {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { type: "empty" };
  }

  if (trimmed.startsWith("#")) {
    return { type: "comment", comment: trimmed.slice(1).trim() };
  }

  const { content } = stripComment(trimmed);
  if (!content) {
    return { type: "empty" };
  }

  let ruleType = "DOMAIN-SUFFIX";
  let value = "";
  let primary = "";
  let attributes = [];

  const commaParts = content.split(",");
  const commaRuleType = commaParts[0]?.trim();

  if (commaParts.length >= 2 && /^[A-Z-]+$/.test(commaRuleType)) {
    if (!commaRuleTypes.has(commaRuleType)) {
      return { type: "unsupported" };
    }

    ruleType = commaRuleType;
    value = commaParts[1].trim();
    primary = value;
  } else {
    const parts = content.split(/\s+/);
    primary = parts[0];
    attributes = parts.slice(1).filter((part) => part.startsWith("@"));

    value = primary;

    if (primary.startsWith("full:")) {
      ruleType = "DOMAIN";
      value = primary.slice("full:".length);
    } else if (primary.startsWith("keyword:")) {
      ruleType = "DOMAIN-KEYWORD";
      value = primary.slice("keyword:".length);
    } else if (primary.startsWith("regexp:")) {
      ruleType = "URL-REGEX";
      const regexBody = primary
        .slice("regexp:".length)
        .replace(/^\^/, "")
        .replace(/\$$/, "");
      value = `^https?:\\/\\/${regexBody}(?::\\d+)?(?:\\/|$)`;
    }
  }

  const trackingByAttribute = attributes.some((attribute) => attribute.toLowerCase() === "@ads");
  const trackingBySection = /tracking/i.test(currentSection);
  const trackingByKeyword = trackingKeywordPattern.test(primary);

  return {
    type: "entry",
    source: primary,
    rule: `${ruleType},${value}`,
    tracking: trackingByAttribute || trackingBySection || trackingByKeyword,
  };
}

function collectRules(source, text) {
  const main = [];
  const tracking = [];
  const seenMain = new Set();
  const seenTracking = new Set();
  let currentSection = "";

  for (const line of text.split(/\r?\n/)) {
    const parsed = parseEntry(line, currentSection);

    if (parsed.type === "comment") {
      currentSection = parsed.comment;
      continue;
    }

    if (parsed.type !== "entry") {
      continue;
    }

    const target = parsed.tracking ? tracking : main;
    const seen = parsed.tracking ? seenTracking : seenMain;
    const annotatedRule = `${parsed.rule}`;

    if (!seen.has(annotatedRule)) {
      target.push(annotatedRule);
      seen.add(annotatedRule);
    }
  }

  return {
    name: source.outputName,
    main: dedupeRules(main),
    tracking: dedupeRules(tracking),
  };
}

function mergeCollectedRules(collected) {
  const byName = new Map();

  for (const entry of collected) {
    if (!byName.has(entry.name)) {
      byName.set(entry.name, { name: entry.name, main: [], tracking: [] });
    }

    const target = byName.get(entry.name);
    target.main.push(...entry.main);
    target.tracking.push(...entry.tracking);
  }

  for (const entry of byName.values()) {
    entry.main.push(...(extraMainRulesBySource[entry.name] ?? []));
    entry.tracking.push(...(extraTrackingRulesBySource[entry.name] ?? []));
    entry.main = dedupeRules(entry.main);
    entry.tracking = dedupeRules(entry.tracking);
  }

  return [...byName.values()];
}

function renderList({ title, generatedAt, sourceSummaries, rules }) {
  const lines = [
    `# ${title}`,
    `# Generated at: ${generatedAt}`,
    `# Sources: ${sourceSummaries.join(", ")}`,
    "",
    ...rules,
    "",
  ];

  return `${lines.join("\n")}`;
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "someailist-builder",
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }

  return response.text();
}

async function main() {
  const fetched = await Promise.all(
    sources.map(async (source) => ({
      ...source,
      text: source.text ?? (await fetchText(source.url)),
    })),
  );

  const collected = mergeCollectedRules(
    fetched.map((source) => collectRules(source, source.text)),
  );
  const generatedAt = new Date().toISOString();

  await Promise.all([
    mkdir(path.join(repoRoot, "surge"), { recursive: true }),
    mkdir(path.join(repoRoot, "shadowrocket"), { recursive: true }),
  ]);

  const writes = [];

  for (const entry of collected) {
    const sourceSummaries = sources
      .filter((source) => source.outputName === entry.name)
      .map((source) => `${source.name}=${source.url ?? source.sourceLabel}`);

    const mainContent = renderList({
      title: `${entry.name} rules for Surge / Shadowrocket`,
      generatedAt,
      sourceSummaries,
      rules: entry.main,
    });

    const trackingContent = renderList({
      title: `${entry.name} tracking rules for Surge / Shadowrocket`,
      generatedAt,
      sourceSummaries,
      rules: entry.tracking,
    });

    writes.push(
      writeFile(path.join(repoRoot, "surge", `${entry.name}.list`), mainContent, "utf8"),
      writeFile(path.join(repoRoot, "shadowrocket", `${entry.name}.list`), mainContent, "utf8"),
    );

    const writeTracking = sources
      .filter((source) => source.outputName === entry.name)
      .some((source) => source.writeTracking !== false);

    if (writeTracking) {
      writes.push(
        writeFile(
          path.join(repoRoot, "surge", `${entry.name}-tracking.list`),
          trackingContent,
          "utf8",
        ),
        writeFile(
          path.join(repoRoot, "shadowrocket", `${entry.name}-tracking.list`),
          trackingContent,
          "utf8",
        ),
      );
    }
  }

  await Promise.all(writes);
}

await main();
