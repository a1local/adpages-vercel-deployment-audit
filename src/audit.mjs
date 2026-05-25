import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const VERSION = "0.1.0";
const DEFAULT_SCAN_PATH = "dist";
const DEFAULT_REPORT_PATH = "adpages-vercel-deployment-audit.json";
const DEFAULT_MAX_PAGES = 50;
const VALID_FAIL_ON = new Set(["never", "error", "warning"]);
const VALID_FORMATS = new Set(["text", "json"]);
const SKIPPED_DIRS = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".vercel",
  "node_modules",
  "vendor",
  "assets",
  "static",
  "images",
  "img",
  "fonts"
]);

const HELP_TEXT = `AdPages Vercel deployment audit

Usage:
  adpages-vercel-audit [--scan-path dist] [--report-path report.json] [--fail-on never|error|warning] [--max-pages 50] [--format text|json]

Examples:
  adpages-vercel-audit --scan-path dist --fail-on never
  adpages-vercel-audit --scan-path .vercel/output/static --report-path adpages-vercel-audit.json --fail-on warning

Notes:
  This command audits local static HTML files only. It does not fetch deployment URLs, run a browser, call third-party APIs, or require secrets.`;

export async function runCli(rawArgs, io = {}) {
  const options = parseCliArgs(rawArgs, {
    cwd: io.cwd || process.cwd(),
    env: io.env || process.env
  });

  if (options.help) {
    (io.stdout || console.log)(HELP_TEXT);
    return;
  }

  const report = await auditDeployment(options);

  if (options.reportPath) {
    await mkdir(path.dirname(options.reportPath), { recursive: true });
    await writeFile(options.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  const output = options.format === "json" ? JSON.stringify(report, null, 2) : renderTextSummary(report, options);
  (io.stdout || console.log)(output);

  const failureReason = getFailureReason(report, options.failOn);
  if (failureReason) {
    throw new Error(failureReason);
  }
}

export function parseCliArgs(rawArgs, context = {}) {
  const cwd = path.resolve(context.cwd || process.cwd());
  const env = context.env || process.env;
  const parsed = parseFlags(rawArgs);

  if (parsed.help) {
    return { help: true };
  }

  assertAllowedFlags(parsed, ["scan-path", "report-path", "fail-on", "max-pages", "format"]);

  const scanPathInput = getOne(parsed, "scan-path", false) || parsed.positionals[0] || DEFAULT_SCAN_PATH;
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected positional arguments: ${parsed.positionals.slice(1).join(" ")}`);
  }

  const reportPathInput = getOne(parsed, "report-path", false);
  const failOn = (getOne(parsed, "fail-on", false) || "never").toLowerCase();
  const format = (getOne(parsed, "format", false) || "text").toLowerCase();
  const maxPages = toPositiveInteger(getOne(parsed, "max-pages", false) || String(DEFAULT_MAX_PAGES), DEFAULT_MAX_PAGES);

  if (!VALID_FAIL_ON.has(failOn)) {
    throw new Error(`Invalid --fail-on value "${failOn}". Use never, error, or warning.`);
  }

  if (!VALID_FORMATS.has(format)) {
    throw new Error(`Invalid --format value "${format}". Use text or json.`);
  }

  const scanPath = resolveInside(cwd, scanPathInput, "scan-path");
  const reportPath =
    reportPathInput === ""
      ? ""
      : resolveInside(cwd, reportPathInput || DEFAULT_REPORT_PATH, "report-path");

  return {
    cwd,
    env,
    scanPath,
    reportPath,
    failOn,
    format,
    maxPages
  };
}

export async function auditDeployment(options) {
  const startedAt = new Date().toISOString();
  const htmlFiles = await collectHtmlFiles(options.scanPath, options.maxPages);

  if (htmlFiles.length === 0) {
    throw new Error(`No HTML files found under ${toRelative(options.cwd, options.scanPath)}.`);
  }

  const pages = [];
  for (const htmlFile of htmlFiles) {
    const html = await readFile(htmlFile, "utf8");
    pages.push(await auditHtmlPage(html, {
      cwd: options.cwd,
      scanRoot: options.scanPath,
      filePath: htmlFile
    }));
  }

  const totals = summarizePages(pages);

  return {
    tool: "@adpages/vercel-deployment-audit",
    version: VERSION,
    platform: "vercel",
    mode: "local-static-html",
    createdAt: startedAt,
    vercel: getVercelContext(options.env),
    options: {
      scanPath: toRelative(options.cwd, options.scanPath),
      reportPath: options.reportPath ? toRelative(options.cwd, options.reportPath) : "",
      maxPages: options.maxPages,
      failOn: options.failOn
    },
    totals,
    pages,
    notes: [
      "Static HTML only; client-side JavaScript is not executed.",
      "All checks run against local files in the Vercel build workspace.",
      "Tracking checks detect common markers and do not prove that conversions fire.",
      "Broken asset checks are file-system based and may warn on clean URL routes handled outside the static output."
    ]
  };
}

async function auditHtmlPage(html, context) {
  const title = extractTitle(html);
  const metaDescription = extractMetaContent(html, "description");
  const viewport = extractMetaContent(html, "viewport");
  const canonical = extractLinkRel(html, "canonical");
  const h1 = extractElementsText(html, "h1");
  const links = extractLinks(html);
  const buttons = extractButtonTexts(html);
  const forms = countMatches(html, /<form\b/gi);
  const images = extractImages(html);
  const bodyText = extractBodyText(html);
  const tracking = collectTrackingSignals(html);
  const schema = collectSchemaSignals(html);
  const ctaSignals = collectCtaSignals({ links, buttons, forms });
  const localSignals = collectLocalContactSignals({ html, links, bodyText });
  const placeholderSignals = collectPlaceholderSignals(html, { title, metaDescription, canonical });
  const brokenResources = await collectBrokenResourceReferences(html, context);
  const checks = [];

  addCheck(checks, "title", title.length > 0, "error", "Missing <title>.");
  addCheck(
    checks,
    "title-length",
    title.length === 0 || (title.length >= 20 && title.length <= 70),
    "warning",
    "Title should usually be 20-70 characters."
  );
  addCheck(checks, "meta-description", metaDescription.length > 0, "error", "Missing meta description.");
  addCheck(
    checks,
    "meta-description-length",
    metaDescription.length === 0 || (metaDescription.length >= 50 && metaDescription.length <= 170),
    "warning",
    "Meta description should usually be 50-170 characters."
  );
  addCheck(checks, "single-h1", h1.length === 1, h1.length === 0 ? "error" : "warning", "Expected exactly one H1.");
  addCheck(checks, "viewport", viewport.length > 0, "error", "Missing responsive viewport meta tag.");
  addCheck(checks, "canonical", canonical.length > 0, "warning", "Missing canonical link.");
  addCheck(
    checks,
    "canonical-domain",
    !canonical || !isPreviewOrLocalUrl(canonical),
    "warning",
    "Canonical URL appears to use localhost, a preview host, or a placeholder domain."
  );
  addCheck(
    checks,
    "cta",
    ctaSignals.length > 0,
    "error",
    "No obvious CTA, phone, email, booking, or form signal found."
  );
  addCheck(checks, "local-contact", localSignals.length > 0, "warning", "No local phone, email, address, or service-area signal found.");
  addCheck(checks, "schema", schema.length > 0, "warning", "No JSON-LD or schema.org marker found.");
  addCheck(checks, "tracking", tracking.length > 0, "warning", "No common analytics or conversion marker found.");
  addCheck(
    checks,
    "image-alt",
    images.every((image) => image.alt || image.decorative),
    "warning",
    "One or more non-decorative images are missing alt text."
  );
  addCheck(checks, "placeholder-content", placeholderSignals.length === 0, "warning", `Placeholder or preview content found: ${placeholderSignals.join(", ")}.`);
  addCheck(checks, "local-assets", brokenResources.length === 0, "warning", `${brokenResources.length} local asset reference(s) were not found in the static output.`);

  const totals = summarizeChecks(checks);

  return {
    file: toRelative(context.cwd, context.filePath),
    title,
    metaDescription,
    h1,
    canonical,
    signals: {
      cta: ctaSignals.slice(0, 8),
      local: localSignals.slice(0, 8),
      tracking,
      schema,
      placeholder: placeholderSignals,
      brokenResources: brokenResources.slice(0, 20)
    },
    checks,
    score: Math.max(0, 100 - totals.error * 14 - totals.warning * 5),
    totals
  };
}

async function collectHtmlFiles(scanPath, maxPages) {
  const rootStats = await stat(scanPath).catch(() => null);
  if (!rootStats) {
    throw new Error(`Scan path does not exist: ${scanPath}`);
  }

  if (rootStats.isFile()) {
    if (!scanPath.toLowerCase().endsWith(".html")) {
      throw new Error(`Scan path must be an HTML file or directory: ${scanPath}`);
    }
    return [scanPath];
  }

  if (!rootStats.isDirectory()) {
    throw new Error(`Scan path must be an HTML file or directory: ${scanPath}`);
  }

  const files = [];
  await walk(scanPath, files, maxPages);
  return files.sort((a, b) => a.localeCompare(b));
}

async function walk(currentPath, files, maxPages) {
  if (files.length >= maxPages) return;

  const entries = await readdir(currentPath, { withFileTypes: true });
  for (const entry of entries) {
    if (files.length >= maxPages) return;
    if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;

    const entryPath = path.join(currentPath, entry.name);
    if (entry.isDirectory()) {
      await walk(entryPath, files, maxPages);
      continue;
    }

    if (entry.isFile() && entry.name.toLowerCase().endsWith(".html")) {
      files.push(entryPath);
    }
  }
}

function extractTitle(html) {
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : "";
}

function extractMetaContent(html, requestedName) {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const name = (getAttribute(match[0], "name") || getAttribute(match[0], "property")).toLowerCase();
    if (name === requestedName.toLowerCase()) {
      return cleanText(getAttribute(match[0], "content"));
    }
  }
  return "";
}

function extractLinkRel(html, requestedRel) {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = getAttribute(match[0], "rel").toLowerCase().split(/\s+/);
    if (rel.includes(requestedRel.toLowerCase())) {
      return cleanText(getAttribute(match[0], "href"));
    }
  }
  return "";
}

function extractElementsText(html, tagName) {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  return unique(Array.from(html.matchAll(pattern), (match) => cleanText(stripTags(match[1]))).filter(Boolean));
}

function extractLinks(html) {
  const links = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const tag = `<a${match[1]}>`;
    links.push({
      href: cleanText(getAttribute(tag, "href")),
      text: cleanText(stripTags(match[2]))
    });
  }
  return links;
}

function extractButtonTexts(html) {
  return unique(Array.from(html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi), (match) => cleanText(stripTags(match[1]))).filter(Boolean));
}

function extractImages(html) {
  const images = [];
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const alt = cleanText(getAttribute(match[0], "alt"));
    const role = getAttribute(match[0], "role").toLowerCase();
    const ariaHidden = getAttribute(match[0], "aria-hidden").toLowerCase();
    images.push({
      src: cleanText(getAttribute(match[0], "src")),
      alt,
      decorative: alt === "" || role === "presentation" || ariaHidden === "true"
    });
  }
  return images;
}

function extractBodyText(html) {
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  return cleanText(stripTags(bodyMatch ? bodyMatch[1] : html));
}

function collectCtaSignals({ links, buttons, forms }) {
  const signals = [];
  const ctaPattern = /\b(book|buy|call|contact|get started|get quote|quote|schedule|sign up|start|subscribe|try|demo|apply|download|order|request|enquire|inquire)\b/i;

  for (const link of links) {
    const haystack = `${link.text} ${link.href}`;
    if (link.href.startsWith("tel:") || link.href.startsWith("mailto:") || ctaPattern.test(haystack)) {
      signals.push(link.text || link.href);
    }
  }

  for (const button of buttons) {
    if (ctaPattern.test(button)) signals.push(button);
  }

  if (forms > 0) signals.push(`${forms} form${forms === 1 ? "" : "s"}`);

  return unique(signals);
}

function collectLocalContactSignals({ html, links, bodyText }) {
  const signals = [];
  const lower = html.toLowerCase();
  const phonePattern = /(?:\+?61|0)[\s()-]*[2-478][\s()-]*(?:\d[\s()-]*){7,9}/;

  for (const link of links) {
    if (link.href.startsWith("tel:")) signals.push("phone link");
    if (link.href.startsWith("mailto:")) signals.push("email link");
  }

  if (phonePattern.test(bodyText)) signals.push("phone number");
  if (/\b(service areas?|areas? served|near me|local|perth|brisbane|sydney|melbourne|adelaide|darwin|hobart|canberra)\b/i.test(bodyText)) {
    signals.push("service area text");
  }
  if (/\b(street|road|avenue|drive|suburb|postcode|wa|qld|nsw|vic|sa|tas|act|nt)\b/i.test(bodyText)) {
    signals.push("address text");
  }
  if (lower.includes("localbusiness") || lower.includes("postaladdress")) {
    signals.push("local schema");
  }

  return unique(signals);
}

function collectTrackingSignals(html) {
  const lower = html.toLowerCase();
  const markers = [
    ["Google Tag Manager", ["googletagmanager", "gtm.js", "gtag("]],
    ["Google Analytics", ["google-analytics", "googleanalytics", "ga("]],
    ["Google Ads", ["aw-", "gtag('config'", "gtag(\"config\""]],
    ["Meta Pixel", ["connect.facebook", "fbq("]],
    ["LinkedIn Insight", ["snap.licdn", "_linkedin_partner_id"]],
    ["Microsoft Clarity", ["clarity.ms", "clarity("]],
    ["Hotjar", ["hotjar", "hj("]],
    ["Plausible", ["plausible.io", "plausible("]],
    ["Fathom", ["usefathom", "fathom"]],
    ["PostHog", ["posthog"]]
  ];

  return markers
    .filter(([, terms]) => terms.some((term) => lower.includes(term.toLowerCase())))
    .map(([name]) => name);
}

function collectSchemaSignals(html) {
  const lower = html.toLowerCase();
  const signals = [];

  if (lower.includes("application/ld+json")) signals.push("JSON-LD");
  if (lower.includes("schema.org")) signals.push("schema.org");
  for (const type of ["LocalBusiness", "Organization", "Service", "FAQPage", "Product", "PostalAddress"]) {
    if (html.includes(type)) signals.push(type);
  }

  return unique(signals);
}

function collectPlaceholderSignals(html, fields) {
  const haystack = `${fields.title} ${fields.metaDescription} ${fields.canonical} ${extractBodyText(html)}`;
  const signals = [];
  const checks = [
    ["lorem ipsum", /\blorem ipsum\b/i],
    ["todo", /\bTODO\b/i],
    ["example.com", /\bexample\.com\b/i],
    ["localhost", /\blocalhost\b|127\.0\.0\.1/i],
    ["vercel preview canonical", /<link\b[^>]+rel=["'][^"']*canonical[^>]+href=["'][^"']*\.vercel\.app/i],
    ["placeholder phone", /\b(?:555[-\s]?){1,2}\d{4}\b/],
    ["your business", /\byour (business|company|brand|domain)\b/i]
  ];

  for (const [label, pattern] of checks) {
    if (pattern.test(haystack) || pattern.test(html)) signals.push(label);
  }

  return unique(signals);
}

async function collectBrokenResourceReferences(html, context) {
  const references = extractResourceReferences(html);
  const broken = [];

  for (const reference of references) {
    const targetPath = resolveStaticReference(reference.value, context);
    if (!targetPath) continue;

    const exists = await pathExists(targetPath);
    if (!exists) {
      broken.push(`${reference.attribute}:${reference.value}`);
    }
  }

  return unique(broken);
}

function extractResourceReferences(html) {
  const references = [];

  for (const match of html.matchAll(/<(?:script|img|source|iframe|video|audio)\b[^>]*>/gi)) {
    addAttributeReference(references, match[0], "src");
    addAttributeReference(references, match[0], "poster");
    addSrcsetReferences(references, getAttribute(match[0], "srcset"));
  }

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = getAttribute(match[0], "rel").toLowerCase();
    const href = getAttribute(match[0], "href");
    if (href && /stylesheet|icon|preload|modulepreload/i.test(rel)) {
      references.push({ attribute: "href", value: href });
    }
  }

  return references;
}

function addAttributeReference(references, tag, attribute) {
  const value = getAttribute(tag, attribute);
  if (value) references.push({ attribute, value });
}

function addSrcsetReferences(references, srcset) {
  if (!srcset) return;
  for (const candidate of srcset.split(",")) {
    const value = candidate.trim().split(/\s+/)[0];
    if (value) references.push({ attribute: "srcset", value });
  }
}

function resolveStaticReference(rawValue, context) {
  const value = stripUrlDecorators(rawValue.trim());
  if (!value || value.startsWith("#") || value.startsWith("//")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;

  if (value.startsWith("/")) {
    return resolvePathLikeReference(path.join(context.scanRoot, value.slice(1)));
  }

  return resolvePathLikeReference(path.resolve(path.dirname(context.filePath), value));
}

function resolvePathLikeReference(candidate) {
  if (path.extname(candidate)) return candidate;
  return path.join(candidate, "index.html");
}

function stripUrlDecorators(value) {
  return value.split("#")[0].split("?")[0];
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function addCheck(checks, id, passed, severity, message) {
  checks.push({
    id,
    status: passed ? "pass" : severity,
    message: passed ? "OK" : message
  });
}

function summarizePages(pages) {
  const totals = pages.reduce(
    (result, page) => {
      result.pass += page.totals.pass;
      result.warning += page.totals.warning;
      result.error += page.totals.error;
      return result;
    },
    { pass: 0, warning: 0, error: 0 }
  );

  return {
    ...totals,
    scannedPages: pages.length,
    averageScore: Math.round(pages.reduce((sum, page) => sum + page.score, 0) / pages.length)
  };
}

function summarizeChecks(checks) {
  return checks.reduce(
    (result, check) => {
      result[check.status] += 1;
      return result;
    },
    { pass: 0, warning: 0, error: 0 }
  );
}

export function renderTextSummary(report, options = {}) {
  const lines = [
    "AdPages Vercel deployment audit",
    `Scan path: ${report.options.scanPath}`,
    `Pages scanned: ${report.totals.scannedPages}`,
    `Average score: ${report.totals.averageScore}`,
    `Checks: ${report.totals.pass} passed, ${report.totals.warning} warnings, ${report.totals.error} errors`
  ];

  const findings = report.pages.flatMap((page) =>
    page.checks
      .filter((check) => check.status !== "pass")
      .map((check) => `- ${page.file}: ${check.status.toUpperCase()} ${check.id}: ${check.message}`)
  );

  if (findings.length > 0) {
    lines.push("Findings:", ...findings.slice(0, 20));
    if (findings.length > 20) lines.push(`...and ${findings.length - 20} more.`);
  }

  if (options.reportPath) {
    lines.push(`Report written: ${report.options.reportPath}`);
  }

  return lines.join("\n");
}

export function getFailureReason(report, failOn) {
  if (failOn === "error" && report.totals.error > 0) {
    return `AdPages Vercel audit failed with ${report.totals.error} error check(s).`;
  }

  if (failOn === "warning" && (report.totals.error > 0 || report.totals.warning > 0)) {
    return `AdPages Vercel audit failed with ${report.totals.error} error check(s) and ${report.totals.warning} warning check(s).`;
  }

  return "";
}

function getVercelContext(env) {
  return {
    environment: env.VERCEL_ENV || "",
    deploymentUrl: env.VERCEL_URL ? `https://${env.VERCEL_URL}` : "",
    productionUrl: env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : "",
    gitProvider: env.VERCEL_GIT_PROVIDER || "",
    gitRepoOwner: env.VERCEL_GIT_REPO_OWNER || "",
    gitRepoSlug: env.VERCEL_GIT_REPO_SLUG || "",
    gitCommitSha: env.VERCEL_GIT_COMMIT_SHA || ""
  };
}

function parseFlags(args) {
  const flags = new Map();
  const positionals = [];
  let help = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (["-h", "--help", "help"].includes(token)) {
      help = true;
      continue;
    }

    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const equalsIndex = token.indexOf("=");
    const name = equalsIndex === -1 ? token.slice(2) : token.slice(2, equalsIndex);
    const value = equalsIndex === -1 ? args[index + 1] : token.slice(equalsIndex + 1);
    if (!name) throw new Error("Empty option names are not supported.");
    if (value === undefined || (equalsIndex === -1 && value.startsWith("--"))) {
      throw new Error(`Option --${name} requires a value.`);
    }
    if (equalsIndex === -1) index += 1;

    const values = flags.get(name) || [];
    values.push(value);
    flags.set(name, values);
  }

  return { flags, positionals, help };
}

function assertAllowedFlags(parsed, allowed) {
  const allowedSet = new Set(allowed);
  for (const flag of parsed.flags.keys()) {
    if (!allowedSet.has(flag)) {
      throw new Error(`Unsupported option --${flag}.`);
    }
  }
}

function getOne(parsed, name, required) {
  const values = parsed.flags.get(name) || [];
  if (values.length > 1) throw new Error(`Option --${name} can only be provided once.`);
  if (required && (values.length === 0 || values[0].trim() === "")) {
    throw new Error(`Missing required option --${name}.`);
  }
  return values[0];
}

function toPositiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveInside(root, input, label) {
  const resolved = path.resolve(root, input);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`--${label} must stay inside the current project: ${input}`);
  }
  return resolved;
}

function toRelative(root, target) {
  const relative = path.relative(root, target);
  return relative || ".";
}

function isPreviewOrLocalUrl(value) {
  return /\b(?:localhost|127\.0\.0\.1|example\.com|\.vercel\.app)\b/i.test(value);
}

function getAttribute(tag, attribute) {
  const pattern = new RegExp(`${attribute}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = tag.match(pattern);
  return match ? decodeEntities(match[2] || match[3] || match[4] || "") : "";
}

function stripTags(value) {
  return value.replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
}

function cleanText(value) {
  return decodeEntities(String(value || "")).replace(/\s+/g, " ").trim();
}

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function countMatches(value, pattern) {
  return Array.from(value.matchAll(pattern)).length;
}

function unique(values, mapper = (value) => value) {
  return Array.from(new Set(values.map(mapper).filter(Boolean)));
}
