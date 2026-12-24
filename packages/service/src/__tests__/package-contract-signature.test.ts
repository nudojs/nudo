/**
 * Package contract Ed25519 signatures (P2.6): deterministic payload over the
 * static contract closure, manifest signature validation, consumer trust-key
 * pins, pre-execution verification, and fail-closed tamper/unsigned behavior.
 */
import { describe, it, expect } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { checkSource, pTrue, type CheckReport } from "@nudojs/core";
import { defaultLoadModule } from "../load-module.ts";
import { scanPackageContractManifest } from "../evaluator/resolve-npm.ts";
import {
  packageContractApiHash,
  type PackageContractSignature,
} from "../package-contract-api.ts";
import {
  createPackageContractSigningPayload,
  generatePackageContractKeyPair,
  parsePackageContractTrustKeys,
  signPackageContract,
  verifyPackageContractSignature,
} from "../package-contract-signature.ts";
import {
  resolvePackageContractForFile,
  resolvePackageContractForSpec,
} from "../package-contract.ts";
import { tmpProject } from "./tmp-project.ts";

const SIMPLE_CONTRACT = `import { fn, number } from "@nudojs/core";
import { positive } from "./base.nudo.js";
export const f = fn({ x: positive }, number());
`;

const BASE_CONTRACT = `import { number } from "@nudojs/core";
export const positive = number().gt(0);
`;

const LOOP_CONTRACT = `import * as n from "@nudojs/core";
let limit = 0;
for (let i = 0; i < 4; i++) limit = i;
export const f = n.fn({ x: n.number().gt(limit) }, n.number());
`;

type SignedFixture = {
  dir: string;
  pkgRoot: string;
  pkgJsonPath: string;
  keyPair: { publicKey: string; privateKey: string };
  apiHash: string;
  signature: PackageContractSignature;
  payloadHash: string;
};

function writeManifest(
  pkgRoot: string,
  extra?: {
    apiHash?: string;
    signature?: PackageContractSignature;
    contract?: string;
    version?: string;
  },
): void {
  const nudo: Record<string, unknown> = {
    contracts: { ".": "./index.nudo.js" },
  };
  if (extra?.apiHash !== undefined) nudo.contractApiHashes = { ".": extra.apiHash };
  if (extra?.signature !== undefined) nudo.contractSignatures = { ".": extra.signature };
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({
      name: "signed-lib",
      version: extra?.version ?? "1.0.0",
      type: "module",
      exports: { ".": { import: "./index.js" } },
      ...(extra?.contract !== undefined ? { nudo: { contracts: { ".": extra.contract } } } : {}),
      ...(extra?.contract === undefined ? { nudo } : {}),
    }),
    "utf-8",
  );
}

function writeConsumerTrust(
  dir: string,
  policy: Record<string, unknown>,
): void {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "app",
      version: "1.0.0",
      type: "module",
      private: true,
      nudo: { packageContractTrust: policy },
    }),
    "utf-8",
  );
}

function writeUnsignedFixture(
  files: Record<string, string>,
): { dir: string; pkgRoot: string } {
  const dir = tmpProject("nudo-contract-signature-", {
    "package.json": JSON.stringify({
      name: "app",
      version: "1.0.0",
      type: "module",
      private: true,
    }),
    "node_modules/signed-lib/package.json": JSON.stringify({
      name: "signed-lib",
      version: "1.0.0",
      type: "module",
      exports: { ".": { import: "./index.js" } },
      nudo: { contracts: { ".": "./index.nudo.js" } },
    }),
    "node_modules/signed-lib/index.js": "export function f(x) { return x; }\n",
  });
  const pkgRoot = join(dir, "node_modules", "signed-lib");
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(pkgRoot, rel), content, "utf-8");
  }
  return { dir, pkgRoot };
}

function makeFixture(
  files: Record<string, string> = {
    "index.nudo.js": SIMPLE_CONTRACT,
    "base.nudo.js": BASE_CONTRACT,
  },
): SignedFixture {
  const keyPair = generatePackageContractKeyPair();
  const { dir, pkgRoot } = writeUnsignedFixture(files);
  const loaded = resolvePackageContractForFile(join(pkgRoot, "index.js"), "f");
  if (loaded.kind !== "found") {
    throw new Error(
      `fixture contract failed to load: ${loaded.kind === "error" ? loaded.message : loaded.kind}`,
    );
  }
  const apiHash = packageContractApiHash(loaded.exports);
  const signed = signPackageContract({
    pkgDir: pkgRoot,
    packageName: "signed-lib",
    packageVersion: "1.0.0",
    subpath: ".",
    entryPath: join(pkgRoot, "index.nudo.js"),
    apiHash,
    keyId: "acme-2026",
    privateKey: keyPair.privateKey,
  });
  writeManifest(pkgRoot, { apiHash, signature: signed.signature });
  return {
    dir,
    pkgRoot,
    pkgJsonPath: join(pkgRoot, "package.json"),
    keyPair,
    apiHash,
    signature: signed.signature,
    payloadHash: signed.payloadHash,
  };
}

function checkConsumer(dir: string, source: string): CheckReport {
  const app = join(dir, "app.js");
  writeFileSync(app, source, "utf-8");
  return checkSource(app, source, pTrue, {
    loadModule: defaultLoadModule,
    fromFile: app,
    entryThrows: "off",
  });
}

describe("package contract signatures", () => {
  it("signs the static closure deterministically and verifies with pinned keys", () => {
    const { dir, pkgRoot, keyPair, apiHash, signature } = makeFixture();
    writeConsumerTrust(dir, { allow: ["signed-lib"] });
    const trustedNoKeys = resolvePackageContractForSpec("signed-lib", dir);
    expect(trustedNoKeys.kind).toBe("found");
    if (trustedNoKeys.kind !== "found") return;
    writeConsumerTrust(dir, {
      allow: ["signed-lib"],
      keys: { "acme-2026": keyPair.publicKey },
    });
    const payload = createPackageContractSigningPayload({
      pkgDir: pkgRoot,
      packageName: "signed-lib",
      packageVersion: "1.0.0",
      subpath: ".",
      entryPath: join(pkgRoot, "index.nudo.js"),
      apiHash,
    });
    expect(payload.contract).toBe("index.nudo.js");
    expect(payload.files.map((f) => f.path)).toEqual(["base.nudo.js", "index.nudo.js"]);
    expect(payload.apiHash).toBe(apiHash);

    const parsedKeys = parsePackageContractTrustKeys({
      "acme-2026": keyPair.publicKey,
    });
    expect(parsedKeys.ok).toBe(true);
    if (!parsedKeys.ok) return;
    const verified = verifyPackageContractSignature({
      pkgDir: pkgRoot,
      packageName: "signed-lib",
      packageVersion: "1.0.0",
      subpath: ".",
      entryPath: join(pkgRoot, "index.nudo.js"),
      apiHash,
      signature,
      keySet: parsedKeys.keySet,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.keyId).toBe("acme-2026");

    const resolved = resolvePackageContractForSpec("signed-lib", dir);
    expect(resolved.kind).toBe("found");
    if (resolved.kind === "found") {
      expect(resolved.path).toBe(join(pkgRoot, "index.nudo.js"));
      expect(resolved.fingerprint).not.toBe(trustedNoKeys.fingerprint);
    }
  });

  it("fails closed on tampered closure files, wrong keys, missing signatures, and malformed manifest declarations", () => {
    const keyPair = generatePackageContractKeyPair();
    const otherPair = generatePackageContractKeyPair();
    const { dir, pkgRoot, keyPair: usedKey, apiHash, signature } = makeFixture();
    writeConsumerTrust(dir, {
      allow: ["signed-lib"],
      keys: { "acme-2026": usedKey.publicKey },
    });
    expect(resolvePackageContractForSpec("signed-lib", dir).kind).toBe("found");

    // Tamper an imported closure file after signing.
    writeFileSync(
      join(pkgRoot, "base.nudo.js"),
      BASE_CONTRACT.replace("gt(0)", "gt(1)"),
      "utf-8",
    );
    const tampered = resolvePackageContractForSpec("signed-lib", dir);
    expect(tampered.kind).toBe("error");
    if (tampered.kind === "error") {
      expect(tampered.code).toBe("nudo:contract-signature");
      expect(tampered.message).toContain("signature verification failed");
    }
    writeFileSync(join(pkgRoot, "base.nudo.js"), BASE_CONTRACT, "utf-8");

    // A different public key under the same key id must fail.
    writeConsumerTrust(dir, {
      allow: ["signed-lib"],
      keys: { "acme-2026": otherPair.publicKey },
    });
    const wrongKey = resolvePackageContractForSpec("signed-lib", dir);
    expect(wrongKey.kind).toBe("error");
    if (wrongKey.kind === "error") expect(wrongKey.code).toBe("nudo:contract-signature");

    // Unsigned contract with signature keys configured must not execute.
    writeManifest(pkgRoot, { apiHash, signature: undefined });
    const unsigned = resolvePackageContractForSpec("signed-lib", dir);
    expect(unsigned.kind).toBe("error");
    if (unsigned.kind === "error") {
      expect(unsigned.code).toBe("nudo:contract-signature");
      expect(unsigned.message).toContain("missing nudo.contractSignatures");
    }

    // Malformed manifest declarations are manifest errors (contract-load path).
    for (const bad of [
      { algorithm: "rsa", keyId: "k", signature },
      { algorithm: "ed25519", keyId: "", signature },
      { algorithm: "ed25519", keyId: "k", signature: "not-base64url" },
      { algorithm: "ed25519", keyId: "k", signature, extra: true },
    ]) {
      writeManifest(pkgRoot, { signature: bad as unknown as PackageContractSignature });
      const scan = scanPackageContractManifest(pkgRoot);
      expect(scan.errors.length, JSON.stringify(bad)).toBeGreaterThan(0);
      expect(scan.errors[0]!.message).toContain("contractSignatures");
    }
    writeManifest(pkgRoot, { signature });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "signed-lib",
        version: "1.0.0",
        type: "module",
        nudo: {
          contracts: { ".": "./index.nudo.js" },
          contractSignatures: { "./nope": signature },
        },
      }),
      "utf-8",
    );
    const unknownSubpath = scanPackageContractManifest(pkgRoot);
    expect(unknownSubpath.errors.some((e) => e.message.includes("does not match any"))).toBe(true);

    // Sanity: the fixture keypair is Ed25519 and key ids differ from otherPair.
    expect(generatePackageContractKeyPair().publicKey).toContain("BEGIN PUBLIC KEY");
    expect(keyPair.publicKey).not.toBe(otherPair.publicKey);
  });

  it("rejects malformed trust key policies to empty trust and checks signed consumers", () => {
    const keyPair = generatePackageContractKeyPair();
    const loopFixture = writeUnsignedFixture({ "index.nudo.js": LOOP_CONTRACT });
    // Invalid keys config fails closed to an untrusted policy: trusted JS loop
    // must not execute (restricted runtime rejects for-loop syntax).
    writeConsumerTrust(loopFixture.dir, { allow: ["signed-lib"], keys: {} });
    const noTrust = resolvePackageContractForSpec("signed-lib", loopFixture.dir);
    expect(noTrust.kind).toBe("error");
    if (noTrust.kind === "error") {
      expect(noTrust.message).toMatch(/ForStatement|not supported/i);
    }

    const x25519 = generateKeyPairSync("x25519");
    const badKeyPem = x25519.publicKey.export({ type: "spki", format: "pem" }).toString();
    const badKeys = parsePackageContractTrustKeys({ "acme-2026": badKeyPem });
    expect(badKeys.ok).toBe(false);
    if (!badKeys.ok) expect(badKeys.reason).toContain("Ed25519");

    // Signed consumer check surfaces contract violations and signature errors.
    const signed = makeFixture();
    writeConsumerTrust(signed.dir, {
      allow: ["signed-lib"],
      keys: { "acme-2026": signed.keyPair.publicKey },
    });
    const src = `import { f } from "signed-lib";\nexport function use(x) { return f(x); }\n`;
    const bad = checkConsumer(
      signed.dir,
      `import { f } from "signed-lib";\nexport function bad() { return f(0); }\n`,
    );
    const violation = bad.issues.find((i) => i.code === "nudo:constraint-violated");
    expect(violation, JSON.stringify(bad.issues)).toBeDefined();
    const good = checkConsumer(signed.dir, src);
    expect(good.issues.some((i) => i.code === "nudo:contract-signature")).toBe(false);

    // Tampering the source makes check fail closed with contract-signature.
    writeFileSync(
      join(signed.pkgRoot, "base.nudo.js"),
      BASE_CONTRACT.replace("gt(0)", "gt(5)"),
      "utf-8",
    );
    const tampered = checkConsumer(signed.dir, src);
    const sigIssue = tampered.issues.find((i) => i.code === "nudo:contract-signature");
    expect(sigIssue).toBeDefined();
    expect(sigIssue?.severity).toBe("error");

    expect(keyPair.privateKey).toContain("BEGIN PRIVATE KEY");
  });
});
