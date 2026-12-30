import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { Option } from "effect";

import {
  activeTsConfigPaths,
  collectResolvedSnapshot,
  compareResolvedSnapshots,
  normalizeTsConfigShowOutput,
  parseGoConfig,
  parseResolvedSnapshotText,
  runCli,
  serializeResolvedSnapshot,
  type ResolvedConfigSnapshot,
} from "./resolved.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const committedSnapshotPath = path.join(repoRoot, "tools/oxlint/tiger/resolved.json");

function createMemoryWriter() {
  const chunks: string[] = [];

  return {
    writer: {
      write(chunk: string | Uint8Array): boolean {
        chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk);

        return true;
      },
    },
    output(): string {
      return chunks.join("");
    },
  };
}

function loadCommittedSnapshot(): ResolvedConfigSnapshot {
  const text = readFileSync(committedSnapshotPath, "utf8");
  const parsed = parseResolvedSnapshotText(text);

  assert.equal(Option.isSome(parsed), true);

  if (Option.isNone(parsed)) {
    throw new Error("Expected committed resolved.json to parse.");
  }

  return parsed.value;
}

describe("resolved config snapshot", () => {
  it("matches the committed resolved.json against live configuration", async () => {
    const committed = loadCommittedSnapshot();
    const live = await collectResolvedSnapshot(repoRoot);
    const comparison = compareResolvedSnapshots(committed, live);

    assert.deepEqual(comparison, { ok: true, diffs: [] });

    const stdout = createMemoryWriter();
    const stderr = createMemoryWriter();
    const exitCode = await runCli(["--root", repoRoot], repoRoot, stdout.writer, stderr.writer);

    assert.equal(exitCode, 0);
    assert.equal(stderr.output(), "");
    assert.match(stdout.output(), /^Resolved config snapshot matches \(6 tsconfigs, \d+ oxlint rules, 1 go module\)\.\n$/u);
    assert.notEqual(committed.tsconfigs["packages/core/tsconfig.build.json"], undefined);
    assert.notEqual(committed.tsconfigs["tools/infra-contract/tsconfig.json"], undefined);
    assert.deepEqual(committed.go.ciChecksByJob["build-uploader"], [
      "go -C tools/qm-uploader test ./...",
      "go -C tools/qm-uploader vet ./...",
    ]);
    assert.deepEqual(committed.go.ciChecksByJob["uploader-macos"], [
      "go -C tools/qm-uploader test ./...",
      "go -C tools/qm-uploader vet ./...",
    ]);
  });

  it("is deterministic and contains no checkout-specific paths or generated file lists", async () => {
    const committedText = readFileSync(committedSnapshotPath, "utf8");
    const committed = loadCommittedSnapshot();
    const realRoot = realpathSync(repoRoot);

    assert.equal(committedText.includes(repoRoot), false);
    assert.equal(committedText.includes(realRoot), false);
    assert.equal(committedText.includes("/home/"), false);
    assert.equal(committedText.includes("/Users/"), false);
    assert.equal(committedText.includes("/tmp/"), false);

    assert.deepEqual(
      Object.keys(committed.tsconfigs),
      [...activeTsConfigPaths].toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    );

    for (const configPath of activeTsConfigPaths) {
      const entry = committed.tsconfigs[configPath];

      assert.notEqual(entry, undefined);
      assert.equal(Object.hasOwn(entry ?? {}, "files"), false);
    }

    const first = serializeResolvedSnapshot(await collectResolvedSnapshot(repoRoot));
    const second = serializeResolvedSnapshot(await collectResolvedSnapshot(repoRoot));

    assert.equal(first, second);
    assert.equal(first, committedText);

    const normalizedSample = normalizeTsConfigShowOutput(
      JSON.stringify({
        compilerOptions: {
          strict: true,
          outDir: `${repoRoot}/dist/out`,
          typeRoots: [`${repoRoot}/node_modules/@types`],
        },
        files: ["./src/a.ts", "./src/b.ts"],
        include: [`${repoRoot}/src/**/*.ts`],
      }),
      repoRoot,
    );

    assert.deepEqual(normalizedSample, {
      compilerOptions: {
        outDir: "./dist/out",
        strict: true,
        typeRoots: ["./node_modules/@types"],
      },
      include: ["./src/**/*.ts"],
    });
  });

  it("fails with a clear diagnostic when a compiler option is loosened", () => {
    const committed = loadCommittedSnapshot();
    const rootTs = committed.tsconfigs["tsconfig.json"];

    assert.notEqual(rootTs, undefined);

    if (rootTs === undefined) {
      return;
    }

    const drifted: ResolvedConfigSnapshot = {
      ...committed,
      tsconfigs: {
        ...committed.tsconfigs,
        "tsconfig.json": {
          ...rootTs,
          compilerOptions: {
            ...rootTs.compilerOptions,
            strict: false,
          },
        },
      },
    };

    const comparison = compareResolvedSnapshots(committed, drifted);

    assert.equal(comparison.ok, false);
    assert.deepEqual(comparison.diffs, [
      'tsconfigs["tsconfig.json"].compilerOptions.strict: expected true, got false',
    ]);
  });

  it("fails with a clear diagnostic when an Oxlint rule is dropped", () => {
    const committed = loadCommittedSnapshot();
    const nextRules = { ...committed.oxlint.rules };
    delete nextRules["no-comments/no-comments"];

    const drifted: ResolvedConfigSnapshot = {
      ...committed,
      oxlint: {
        ...committed.oxlint,
        rules: nextRules,
      },
    };

    const comparison = compareResolvedSnapshots(committed, drifted);

    assert.equal(comparison.ok, false);
    assert.deepEqual(comparison.diffs, [
      'oxlint.rules["no-comments/no-comments"]: removed (was "error")',
    ]);
  });

  it("fails with a clear diagnostic when an Oxlint ignore pattern is added", () => {
    const committed = loadCommittedSnapshot();

    const drifted: ResolvedConfigSnapshot = {
      ...committed,
      oxlint: {
        ...committed.oxlint,
        ignorePatterns: [...committed.oxlint.ignorePatterns, "apps/bot/**"],
      },
    };

    const comparison = compareResolvedSnapshots(committed, drifted);

    assert.equal(comparison.ok, false);
    assert.deepEqual(comparison.diffs, ['oxlint.ignorePatterns: added "apps/bot/**"']);
  });

  it("detects removed or commented Go checks per CI job and tolerates YAML quoting and go.mod comments", () => {
    const baseGoMod = "module example.com/qm-uploader\n\ngo 1.26\n";

    const commentedGoMod = "module example.com/qm-uploader // uploader module\n\ngo 1.26 // minimum\n";

    const baseWorkflow = [
      "name: CI",
      "jobs:",
      "  build:",
      "    steps:",
      "      - name: Uploader checks",
      "        run: |",
      "          go -C tools/qm-uploader vet ./...",
      "          go -C tools/qm-uploader test ./...",
      "  uploader-macos:",
      "    steps:",
      "      - name: Vet uploader",
      "        run: go -C tools/qm-uploader vet ./...",
      "      - name: Test uploader",
      "        run: go -C tools/qm-uploader test ./...",
    ].join("\n");

    const quotedWorkflow = baseWorkflow
      .replace("run: go -C tools/qm-uploader vet ./...", 'run: "go -C tools/qm-uploader vet ./..."')
      .replace("run: go -C tools/qm-uploader test ./...", "run: 'go -C tools/qm-uploader test ./...'");

    const base = parseGoConfig("tools/qm-uploader", baseGoMod, baseWorkflow);

    assert.deepEqual(base.ciChecksByJob, {
      build: ["go -C tools/qm-uploader test ./...", "go -C tools/qm-uploader vet ./..."],
      "uploader-macos": ["go -C tools/qm-uploader test ./...", "go -C tools/qm-uploader vet ./..."],
    });

    const formatted = parseGoConfig("tools/qm-uploader", commentedGoMod, quotedWorkflow);

    assert.deepEqual(formatted, base);

    const missingMacVet = parseGoConfig(
      "tools/qm-uploader",
      baseGoMod,
      baseWorkflow.replace("        run: go -C tools/qm-uploader vet ./...\n", ""),
    );

    const commentedBothVets = parseGoConfig(
      "tools/qm-uploader",
      baseGoMod,
      baseWorkflow
        .replace("          go -C tools/qm-uploader vet ./...", "          # go -C tools/qm-uploader vet ./...")
        .replace("        run: go -C tools/qm-uploader vet ./...", "        # run: go -C tools/qm-uploader vet ./..."),
    );

    const committed = loadCommittedSnapshot();
    const withBase: ResolvedConfigSnapshot = { ...committed, go: base };

    assert.equal(compareResolvedSnapshots(withBase, { ...committed, go: missingMacVet }).ok, false);
    assert.equal(compareResolvedSnapshots(withBase, { ...committed, go: commentedBothVets }).ok, false);
  });

  it("extracts run-wrapped Linux Go CI commands and detects removal or commenting", () => {
    const goMod = "module example.com/qm-uploader\n\ngo 1.26\n";

    const wrappedWorkflow = [
      "name: CI",
      "jobs:",
      "  build:",
      "    steps:",
      "      - name: Uploader checks",
      "        run: |",
      '          fail=0',
      '          run() { echo "+ $*"; "$@" || fail=1; }',
      "          run go version",
      "          run go -C tools/qm-uploader vet ./...",
      "          run go -C tools/qm-uploader test ./...",
      '          exit "$fail"',
      "  uploader-macos:",
      "    steps:",
      "      - name: Vet uploader",
      "        run: go -C tools/qm-uploader vet ./...",
      "      - name: Test uploader",
      "        run: go -C tools/qm-uploader test ./...",
    ].join("\n");

    const parsed = parseGoConfig("tools/qm-uploader", goMod, wrappedWorkflow);

    assert.deepEqual(parsed.ciChecksByJob, {
      build: ["go -C tools/qm-uploader test ./...", "go -C tools/qm-uploader vet ./..."],
      "uploader-macos": ["go -C tools/qm-uploader test ./...", "go -C tools/qm-uploader vet ./..."],
    });

    const missingLinuxVet = parseGoConfig(
      "tools/qm-uploader",
      goMod,
      wrappedWorkflow.replace("          run go -C tools/qm-uploader vet ./...\n", ""),
    );

    const commentedLinuxTest = parseGoConfig(
      "tools/qm-uploader",
      goMod,
      wrappedWorkflow.replace("          run go -C tools/qm-uploader test ./...", "          # run go -C tools/qm-uploader test ./..."),
    );

    const committed = loadCommittedSnapshot();
    const withBase: ResolvedConfigSnapshot = { ...committed, go: parsed };

    assert.equal(compareResolvedSnapshots(withBase, { ...committed, go: missingLinuxVet }).ok, false);
    assert.equal(compareResolvedSnapshots(withBase, { ...committed, go: commentedLinuxTest }).ok, false);

    const realCiText = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    const realGoMod = readFileSync(path.join(repoRoot, "tools/qm-uploader/go.mod"), "utf8");
    const withoutRealLinuxVet = realCiText.replace("run go -C tools/qm-uploader vet ./...", "");

    assert.notEqual(withoutRealLinuxVet, realCiText);
    const driftedRealGo = parseGoConfig("tools/qm-uploader", realGoMod, withoutRealLinuxVet);
    const realComparison = compareResolvedSnapshots(committed, { ...committed, go: driftedRealGo });

    assert.equal(realComparison.ok, false);
    assert.deepEqual(realComparison.diffs, [
      'go.ciChecksByJob["build-uploader"]: removed "go -C tools/qm-uploader vet ./..."',
    ]);
  });

  it("ignores quoted strings and heredoc bodies when extracting Go CI commands", () => {
    const goMod = "module example.com/qm-uploader\n\ngo 1.26\n";

    const decoyWorkflow = [
      "name: CI",
      "jobs:",
      "  build:",
      "    steps:",
      "      - name: Decoy uploader checks",
      "        run: |",
      '          echo "(run go -C tools/qm-uploader vet ./...)"',
      "          echo 'run go -C tools/qm-uploader test ./...'",
      '          echo "',
      "          run go -C tools/qm-uploader vet ./...",
      '          "',
      "          cat <<'EOF'",
      "          run go -C tools/qm-uploader vet ./...",
      "          go -C tools/qm-uploader test ./...",
      "          EOF",
      "          cat <<-END",
      "          \t\trun go -C tools/qm-uploader test ./...",
      "          \t\tEND",
      "          run go -C tools/qm-uploader test ./...",
    ].join("\n");

    const parsed = parseGoConfig("tools/qm-uploader", goMod, decoyWorkflow);

    assert.deepEqual(parsed.ciChecksByJob, {
      build: ["go -C tools/qm-uploader test ./..."],
    });
  });

  it("handles shell backslash line continuations without splitting decoy or real Go commands", () => {
    const goMod = "module example.com/qm-uploader\n\ngo 1.26\n";

    const workflow = [
      "name: CI",
      "jobs:",
      "  build:",
      "    steps:",
      "      - name: Continued commands",
      "        run: |",
      "          true \\",
      "            go -C tools/qm-uploader test ./...",
      "          echo \\\\",
      "          go -C tools/qm-uploader vet ./...",
      "          go -C tools/qm-uploader \\",
      "            test ./internal/api",
    ].join("\n");

    const parsed = parseGoConfig("tools/qm-uploader", goMod, workflow);

    assert.deepEqual(parsed.ciChecksByJob, {
      build: [
        "go -C tools/qm-uploader test ./internal/api",
        "go -C tools/qm-uploader vet ./...",
      ],
    });
  });

  it("exits non-zero on drift or missing snapshot and round-trips via --write", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "tiger-resolved-test-"));

    try {
      const missingPath = path.join(tempDir, "missing.json");
      const missingOut = createMemoryWriter();
      const missingErr = createMemoryWriter();

      const missingCode = await runCli(
        ["--root", repoRoot, "--snapshot", missingPath],
        repoRoot,
        missingOut.writer,
        missingErr.writer,
      );

      assert.equal(missingCode, 1);
      assert.match(missingErr.output(), /Missing resolved config snapshot/u);

      const committed = loadCommittedSnapshot();
      const rootTs = committed.tsconfigs["tsconfig.json"];

      assert.notEqual(rootTs, undefined);

      if (rootTs === undefined) {
        return;
      }

      const staleSnapshot: ResolvedConfigSnapshot = {
        ...committed,
        tsconfigs: {
          ...committed.tsconfigs,
          "tsconfig.json": {
            ...rootTs,
            compilerOptions: {
              ...rootTs.compilerOptions,
              strict: false,
            },
          },
        },
      };

      const driftedPath = path.join(tempDir, "drifted.json");
      writeFileSync(driftedPath, serializeResolvedSnapshot(staleSnapshot), "utf8");

      const driftOut = createMemoryWriter();
      const driftErr = createMemoryWriter();

      const driftCode = await runCli(
        ["--root", repoRoot, "--snapshot", driftedPath],
        repoRoot,
        driftOut.writer,
        driftErr.writer,
      );

      assert.equal(driftCode, 1);
      assert.equal(driftOut.output(), "");
      assert.match(driftErr.output(), /Resolved configuration drift detected \(1 difference\):/u);
      assert.match(
        driftErr.output(),
        /tsconfigs\["tsconfig\.json"\]\.compilerOptions\.strict: expected false, got true/u,
      );

      const writePath = path.join(tempDir, "written.json");
      const writeOut = createMemoryWriter();
      const writeErr = createMemoryWriter();

      const writeCode = await runCli(
        ["--write", "--root", repoRoot, "--snapshot", writePath],
        repoRoot,
        writeOut.writer,
        writeErr.writer,
      );

      assert.equal(writeCode, 0);
      assert.equal(writeErr.output(), "");
      assert.equal(readFileSync(writePath, "utf8"), readFileSync(committedSnapshotPath, "utf8"));

      const verifyOut = createMemoryWriter();
      const verifyErr = createMemoryWriter();

      const verifyCode = await runCli(
        ["--root", repoRoot, "--snapshot", writePath],
        repoRoot,
        verifyOut.writer,
        verifyErr.writer,
      );

      assert.equal(verifyCode, 0);
      assert.equal(verifyErr.output(), "");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
