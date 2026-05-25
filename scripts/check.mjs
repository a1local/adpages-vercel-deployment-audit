import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);

const requiredFiles = [
  "package.json",
  "README.md",
  "PRIVACY.md",
  "CHANGELOG.md",
  "bin/adpages-vercel-audit.mjs",
  "src/audit.mjs",
  "examples/vercel.json",
  "examples/package.json",
  "examples/site/index.html",
  "marketplace/product-metadata.schema.json"
];

async function main() {
  const packageJson = JSON.parse(await readText("package.json"));
  assert(packageJson.type === "module", "package.json must use type=module");
  assert(packageJson.bin?.["adpages-vercel-audit"], "package.json must expose adpages-vercel-audit");
  assert(packageJson.scripts?.check, "package.json must define a check script");
  assert(packageJson.scripts?.smoke, "package.json must define a smoke script");

  const vercelJson = JSON.parse(await readText("examples/vercel.json"));
  assert(vercelJson.$schema === "https://openapi.vercel.sh/vercel.json", "examples/vercel.json must use the Vercel schema");
  assert(vercelJson.buildCommand, "examples/vercel.json must define a buildCommand");
  assert(vercelJson.outputDirectory, "examples/vercel.json must define an outputDirectory");

  const metadataSchema = JSON.parse(await readText("marketplace/product-metadata.schema.json"));
  assert(metadataSchema.$schema === "https://vercel.com/api/v1/integrations/marketplace/metadata-schema", "metadata schema must use the Vercel Marketplace schema URL");
  assert(metadataSchema.properties?.failOn?.enum?.includes("warning"), "metadata schema must expose failOn options");

  for (const file of requiredFiles) {
    const content = await readText(file);
    assert(content.trim().length > 0, `${file} must not be empty`);
  }

  const source = `${await readText("bin/adpages-vercel-audit.mjs")}\n${await readText("src/audit.mjs")}`;
  assert(!/\bfetch\s*\(/.test(source), "source must not fetch remote URLs");
  assert(!/XMLHttpRequest/i.test(source), "source must not use browser network APIs");
  assert(!/process\.env\.[A-Z0-9_]*(?:TOKEN|SECRET|API_KEY)/i.test(source), "source must not read secret-style environment variables");

  const privacy = await readText("PRIVACY.md");
  assert(/does not fetch URLs/i.test(privacy), "privacy note must say the tool does not fetch URLs");
  assert(/does not require secrets/i.test(privacy), "privacy note must say the tool does not require secrets");

  console.log("vercel deployment audit integration check ok");
}

async function readText(file) {
  return readFile(new URL(file, root), "utf8");
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
