#!/usr/bin/env python3
"""Run read-only daily maintenance checks and write a Markdown summary.

Usage:
  python3 -I .github/scripts/maintenance.py [--repo-root DIR] [--summary-file FILE]
                                            [--days N] [--min-hotspot-hits N]
                                            [--top-hotspots N]

Exit codes:
  0 when garden, cartridge removal, Go vet, and baseline checks pass.
  1 when any of those checks fail.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

BASELINE_RELATIVE = "tools/oxlint/tiger/baseline.json"
MAX_DETAIL_LINES = 25
MAX_SUPPRESSION_ROWS = 40
MAX_LINE_LENGTH = 200

IGNORED_DIRS = frozenset({
    ".agents",
    ".alchemy",
    ".astro",
    ".claude",
    ".cloudflare",
    ".codex",
    ".coherence",
    ".git",
    ".jj",
    ".opencode",
    ".pi",
    "__pycache__",
    "dist",
    "node_modules",
})

IGNORED_PATH_PREFIXES = (
    "tools/oxlint/tiger/fixtures/",
)

JS_TS_EXTENSIONS = frozenset({
    ".astro",
    ".cjs",
    ".cts",
    ".js",
    ".mjs",
    ".mts",
    ".ts",
    ".tsx",
})
GO_EXTENSIONS = frozenset({".go"})
SHELL_EXTENSIONS = frozenset({".bash", ".sh"})

JS_TS_SUPPRESSION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("oxlint-disable", re.compile(r"(?://|/\*|\*)\s*oxlint-disable(?:-[a-z-]+)?\b")),
    ("eslint-disable", re.compile(r"(?://|/\*|\*)\s*eslint-disable(?:-[a-z-]+)?\b")),
    ("@ts-ignore", re.compile(r"(?://|/\*|\*)\s*@ts-ignore\b")),
    ("@ts-expect-error", re.compile(r"(?://|/\*|\*)\s*@ts-expect-error\b")),
    ("@ts-nocheck", re.compile(r"(?://|/\*|\*)\s*@ts-nocheck\b")),
)
GO_SUPPRESSION_PATTERN = re.compile(r"//\s*nolint(?::[A-Za-z0-9_,-]+|\b)")
SHELL_SUPPRESSION_PATTERN = re.compile(r"#\s*shellcheck\s+disable=")

REVERT_SUBJECT_PATTERN = re.compile(r"^(?:revert\b|revert(?:\([^)]*\))?!?:)", re.IGNORECASE)
FIX_SUBJECT_PATTERN = re.compile(r"^(?:fix|bugfix|hotfix)(?:\([^)]*\))?!?:", re.IGNORECASE)


@dataclass(frozen=True)
class CheckResult:
    name: str
    ok: bool
    summary: str
    details: tuple[str, ...] = ()
    exit_code: int = 0
    raw_output: str = ""
    omitted_detail_lines: int = 0


@dataclass(frozen=True)
class SuppressionHit:
    path: str
    line: int
    kind: str
    snippet: str


@dataclass(frozen=True)
class BaselineEntry:
    rule: str
    file: str
    count: int
    stale: bool


@dataclass(frozen=True)
class SuppressionReport:
    hits: tuple[SuppressionHit, ...]
    baseline_entries: tuple[BaselineEntry, ...]
    baseline_error: str | None
    ok: bool


@dataclass(frozen=True)
class Hotspot:
    path: str
    fix_commits: int
    revert_commits: int
    total_hits: int
    subjects: tuple[str, ...]


@dataclass(frozen=True)
class MaintenanceReport:
    garden: CheckResult
    cartridge_removal: CheckResult
    go_vet: CheckResult
    suppressions: SuppressionReport
    hotspots: tuple[Hotspot, ...]
    hotspot_commits_scanned: int
    hotspot_days: int
    hotspot_error: str | None
    ok: bool


CommandRunner = Callable[[str, Sequence[str], Path], CheckResult]


def clean_inline(text: str, limit: int = MAX_LINE_LENGTH) -> str:
    cleaned = "".join(ch if ch.isprintable() else " " for ch in text.replace("`", "'")).strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 1] + "..."


def summarize_failure_details(lines: Sequence[str], limit: int = MAX_DETAIL_LINES) -> tuple[tuple[str, ...], int]:
    if len(lines) <= limit:
        return tuple(lines), 0

    fail_indices = [idx for idx, line in enumerate(lines) if line.startswith("[FAIL]")]
    selected_indices: list[int] = list(fail_indices)
    selected_set = set(selected_indices)
    remaining_budget = max(0, limit - len(selected_indices))
    for idx in range(len(lines)):
        if remaining_budget <= 0:
            break
        if idx in selected_set:
            continue
        selected_indices.append(idx)
        selected_set.add(idx)
        remaining_budget -= 1
    selected_indices.sort()
    selected = tuple(lines[idx] for idx in selected_indices)
    return selected, max(0, len(lines) - len(selected))


def run_command_check(name: str, command: Sequence[str], cwd: Path) -> CheckResult:
    try:
        completed = subprocess.run(
            list(command),
            cwd=cwd,
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        return CheckResult(
            name=name,
            ok=False,
            summary=f"failed to run command ({exc})",
            details=(clean_inline(str(exc)),),
            exit_code=127,
            raw_output=str(exc),
        )

    raw_parts = [part for part in (completed.stdout, completed.stderr) if part]
    raw_output = "\n".join(raw_parts)
    lines = [
        clean_inline(line)
        for line in raw_output.splitlines()
        if line.strip()
    ]
    ok = completed.returncode == 0
    if ok:
        summary = lines[-1] if lines else "passed"
        details: tuple[str, ...] = tuple(lines[:MAX_DETAIL_LINES])
        omitted = max(0, len(lines) - len(details))
    else:
        summary = f"exited with status {completed.returncode}"
        details, omitted = summarize_failure_details(lines)
    return CheckResult(
        name=name,
        ok=ok,
        summary=summary,
        details=details,
        exit_code=completed.returncode,
        raw_output=raw_output,
        omitted_detail_lines=omitted,
    )


def _iter_source_files(repo_root: Path) -> list[tuple[str, Path]]:
    discovered: list[tuple[str, Path]] = []
    for current_root, dir_names, file_names in os.walk(repo_root):
        dir_names[:] = sorted(d for d in dir_names if d not in IGNORED_DIRS)
        rel_root = Path(current_root).relative_to(repo_root).as_posix()
        for file_name in sorted(file_names):
            rel_path = file_name if rel_root == "." else f"{rel_root}/{file_name}"
            if any(rel_path.startswith(prefix) for prefix in IGNORED_PATH_PREFIXES):
                continue
            discovered.append((rel_path, Path(current_root) / file_name))
    return discovered


def scan_suppressions(repo_root: Path) -> tuple[SuppressionHit, ...]:
    hits: list[SuppressionHit] = []
    for rel_path, full_path in _iter_source_files(repo_root):
        suffix = full_path.suffix.lower()
        if suffix not in JS_TS_EXTENSIONS and suffix not in GO_EXTENSIONS and suffix not in SHELL_EXTENSIONS:
            continue
        try:
            content = full_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        for line_no, raw_line in enumerate(content.splitlines(), start=1):
            if suffix in JS_TS_EXTENSIONS:
                for kind, pattern in JS_TS_SUPPRESSION_PATTERNS:
                    if pattern.search(raw_line):
                        hits.append(SuppressionHit(rel_path, line_no, kind, clean_inline(raw_line)))
            elif suffix in GO_EXTENSIONS:
                if GO_SUPPRESSION_PATTERN.search(raw_line):
                    hits.append(SuppressionHit(rel_path, line_no, "nolint", clean_inline(raw_line)))
            elif suffix in SHELL_EXTENSIONS:
                if SHELL_SUPPRESSION_PATTERN.search(raw_line):
                    hits.append(SuppressionHit(rel_path, line_no, "shellcheck-disable", clean_inline(raw_line)))

    hits.sort(key=lambda item: (item.path, item.line, item.kind))
    return tuple(hits)


def scan_baseline(
    repo_root: Path,
    baseline_rel: str = BASELINE_RELATIVE,
) -> tuple[tuple[BaselineEntry, ...], str | None]:
    baseline_path = repo_root / baseline_rel
    if not baseline_path.is_file():
        return (), f"missing baseline file: {baseline_rel}"

    try:
        parsed = json.loads(baseline_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return (), f"invalid baseline JSON ({exc})"

    if not isinstance(parsed, dict) or not isinstance(parsed.get("rules"), dict):
        return (), f"baseline file {baseline_rel} does not contain a rules object"

    flagged: list[BaselineEntry] = []
    for rule_name, rule_map in sorted(parsed["rules"].items()):
        if not isinstance(rule_map, dict):
            return (), f"rule {rule_name} in {baseline_rel} is not an object"
        for file_path, raw_count in sorted(rule_map.items()):
            if not isinstance(file_path, str) or not isinstance(raw_count, int) or isinstance(raw_count, bool):
                return (), f"invalid baseline count for {rule_name} -> {file_path}"
            stale = not (repo_root / file_path).exists()
            if raw_count != 0 or stale:
                flagged.append(BaselineEntry(rule_name, file_path, raw_count, stale))

    return tuple(flagged), None


def collect_suppressions(
    repo_root: Path,
    baseline_rel: str = BASELINE_RELATIVE,
) -> SuppressionReport:
    hits = scan_suppressions(repo_root)
    baseline_entries, baseline_error = scan_baseline(repo_root, baseline_rel)
    ok = baseline_error is None and len(baseline_entries) == 0
    return SuppressionReport(
        hits=hits,
        baseline_entries=baseline_entries,
        baseline_error=baseline_error,
        ok=ok,
    )


def parse_hotspot_log(
    log_text: str,
    *,
    min_hits: int = 2,
    limit: int = 10,
) -> tuple[tuple[Hotspot, ...], int]:
    commits_scanned = 0
    fix_counts: Counter[str] = Counter()
    revert_counts: Counter[str] = Counter()
    subjects_by_file: dict[str, list[str]] = defaultdict(list)

    current_kind: str | None = None
    current_subject = ""
    seen_in_commit: set[str] = set()

    for raw_line in log_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("==="):
            commits_scanned += 1
            seen_in_commit = set()
            header = line[3:]
            _, _, subject = header.partition("\t")
            current_subject = clean_inline(subject, limit=120)
            if REVERT_SUBJECT_PATTERN.search(current_subject):
                current_kind = "revert"
            elif FIX_SUBJECT_PATTERN.search(current_subject):
                current_kind = "fix"
            else:
                current_kind = None
            continue

        if current_kind is None or line in seen_in_commit:
            continue
        seen_in_commit.add(line)
        if current_kind == "revert":
            revert_counts[line] += 1
        else:
            fix_counts[line] += 1
        if len(subjects_by_file[line]) < 3:
            subjects_by_file[line].append(current_subject)

    all_files = set(fix_counts) | set(revert_counts)
    hotspots: list[Hotspot] = []
    for file_path in all_files:
        fixes = fix_counts[file_path]
        reverts = revert_counts[file_path]
        total = fixes + reverts
        if total >= min_hits:
            hotspots.append(
                Hotspot(
                    path=file_path,
                    fix_commits=fixes,
                    revert_commits=reverts,
                    total_hits=total,
                    subjects=tuple(subjects_by_file[file_path]),
                )
            )

    hotspots.sort(key=lambda item: (-item.total_hits, -item.revert_commits, item.path))
    return tuple(hotspots), commits_scanned


def detect_hotspots(
    repo_root: Path,
    *,
    days: int = 7,
    min_hits: int = 2,
    limit: int = 10,
) -> tuple[tuple[Hotspot, ...], int, str | None]:
    command = [
        "git",
        "-C",
        str(repo_root),
        "log",
        f"--since={days} days ago",
        "--name-only",
        "--pretty=format:===%H%x09%s",
    ]
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError as exc:
        return (), 0, f"git unavailable ({exc})"

    if completed.returncode != 0:
        detail = clean_inline(completed.stderr or completed.stdout or f"exit {completed.returncode}")
        return (), 0, f"git log failed ({detail})"

    hotspots, scanned = parse_hotspot_log(completed.stdout, min_hits=min_hits, limit=limit)
    return hotspots, scanned, None


def run_maintenance(
    repo_root: Path,
    *,
    days: int = 7,
    min_hotspot_hits: int = 2,
    top_hotspots: int = 10,
    command_runner: CommandRunner | None = None,
) -> MaintenanceReport:
    runner = command_runner or run_command_check
    garden = runner("Garden checks", ["npm", "run", "garden:check"], repo_root)
    cartridge_removal = runner(
        "Cartridge removal proofs",
        ["node", "--test", "apps/bot/test/cartridge-removal.test.ts"],
        repo_root,
    )
    go_vet = runner("Go vet", ["go", "-C", "tools/qm-uploader", "vet", "./..."], repo_root)
    suppressions = collect_suppressions(repo_root)
    hotspots, commits_scanned, hotspot_error = detect_hotspots(
        repo_root,
        days=days,
        min_hits=min_hotspot_hits,
        limit=top_hotspots,
    )
    ok = garden.ok and cartridge_removal.ok and go_vet.ok and suppressions.ok
    return MaintenanceReport(
        garden=garden,
        cartridge_removal=cartridge_removal,
        go_vet=go_vet,
        suppressions=suppressions,
        hotspots=hotspots,
        hotspot_commits_scanned=commits_scanned,
        hotspot_days=days,
        hotspot_error=hotspot_error,
        ok=ok,
    )


def escape_cell(text: str) -> str:
    return text.replace("|", "\\|")


def render_markdown(report: MaintenanceReport) -> str:
    overall = "PASS" if report.ok else "FAIL"
    lines: list[str] = [
        f"# Daily maintenance report ({overall})",
        "",
        "| Check | Status | Summary |",
        "| --- | --- | --- |",
        f"| Garden checks | {'PASS' if report.garden.ok else 'FAIL'} | {escape_cell(report.garden.summary)} |",
        f"| Cartridge removal proofs | {'PASS' if report.cartridge_removal.ok else 'FAIL'} | {escape_cell(report.cartridge_removal.summary)} |",
        f"| Go vet | {'PASS' if report.go_vet.ok else 'FAIL'} | {escape_cell(report.go_vet.summary)} |",
    ]

    if report.suppressions.baseline_error:
        baseline_summary = report.suppressions.baseline_error
    elif report.suppressions.baseline_entries:
        nonzero = sum(1 for entry in report.suppressions.baseline_entries if entry.count != 0)
        stale = sum(1 for entry in report.suppressions.baseline_entries if entry.stale)
        baseline_summary = f"{nonzero} non-zero count(s), {stale} stale entry/entries"
    else:
        baseline_summary = "0 non-zero counts, 0 stale entries"

    lines.append(
        f"| Baseline & allowlist | {'PASS' if report.suppressions.ok else 'FAIL'} | {baseline_summary} |"
    )
    lines.append(
        f"| Active suppressions | INFO | {len(report.suppressions.hits)} active directive(s) |"
    )

    if report.hotspot_error:
        hotspot_summary = f"unavailable: {report.hotspot_error}"
    else:
        shown = min(len(report.hotspots), 10)
        hotspot_summary = (
            f"{len(report.hotspots)} hotspot(s) (showing {shown}) across {report.hotspot_commits_scanned} "
            f"commit(s) in last {report.hotspot_days}d"
        )
    lines.append(f"| Recent fix/revert hotspots | INFO | {hotspot_summary} |")

    for check in (report.garden, report.cartridge_removal, report.go_vet):
        if not check.ok:
            lines.extend(["", f"## {check.name} failure", ""])
            if check.details:
                for detail in check.details:
                    lines.append(f"- `{detail}`")
                if check.omitted_detail_lines > 0:
                    lines.append(
                        f"- ... {check.omitted_detail_lines} additional diagnostic line(s) omitted; "
                        "see full job log for complete output"
                    )
            else:
                lines.append(f"- {check.summary}")

    if report.suppressions.baseline_error or report.suppressions.baseline_entries:
        lines.extend(["", "## Baseline & allowlist findings", ""])
        if report.suppressions.baseline_error:
            lines.append(f"- {report.suppressions.baseline_error}")
        for entry in report.suppressions.baseline_entries:
            flags: list[str] = []
            if entry.count != 0:
                flags.append(f"count={entry.count}")
            if entry.stale:
                flags.append("stale path")
            lines.append(f"- `{entry.rule}` -> `{entry.file}` ({', '.join(flags)})")

    lines.extend(["", "## Active diagnostic suppressions", ""])
    if not report.suppressions.hits:
        lines.append("None found.")
    else:
        counts_by_kind = Counter(hit.kind for hit in report.suppressions.hits)
        breakdown = ", ".join(f"`{kind}`: {count}" for kind, count in sorted(counts_by_kind.items()))
        lines.append(f"Total: {len(report.suppressions.hits)} ({breakdown}).")
        lines.append("")
        for hit in report.suppressions.hits[:MAX_SUPPRESSION_ROWS]:
            lines.append(f"- `{hit.path}:{hit.line}` (`{hit.kind}`) `{hit.snippet}`")
        if len(report.suppressions.hits) > MAX_SUPPRESSION_ROWS:
            omitted = len(report.suppressions.hits) - MAX_SUPPRESSION_ROWS
            lines.append(f"- ... {omitted} more omitted")

    lines.extend(["", f"## Fix & revert hotspots (last {report.hotspot_days} days)", ""])
    if report.hotspot_error:
        lines.append(f"Skipped: {report.hotspot_error}.")
    elif not report.hotspots:
        lines.append("No repeated fix or revert hotspots detected.")
    else:
        lines.extend([
            "| File | Fixes | Reverts | Total | Recent subjects |",
            "| --- | ---: | ---: | ---: | --- |",
        ])
        for hotspot in report.hotspots[:10]:
            subjects = escape_cell("; ".join(hotspot.subjects))
            lines.append(
                f"| `{escape_cell(hotspot.path)}` | {hotspot.fix_commits} | {hotspot.revert_commits} | "
                f"{hotspot.total_hits} | {subjects} |"
            )

    return "\n".join(lines) + "\n"


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    default_root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description="Run read-only daily maintenance checks.")
    parser.add_argument("--repo-root", type=Path, default=default_root)
    parser.add_argument("--summary-file", type=Path, default=None)
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--min-hotspot-hits", type=int, default=2)
    parser.add_argument("--top-hotspots", type=int, default=10)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    report = run_maintenance(
        args.repo_root.resolve(),
        days=args.days,
        min_hotspot_hits=args.min_hotspot_hits,
        top_hotspots=args.top_hotspots,
    )
    for check in (report.garden, report.cartridge_removal, report.go_vet):
        if not check.ok and check.raw_output:
            sys.stdout.write(f"=== {check.name} full output ===\n")
            sys.stdout.write(check.raw_output)
            if not check.raw_output.endswith("\n"):
                sys.stdout.write("\n")
            sys.stdout.write(f"=== end {check.name} full output ===\n\n")

    markdown = render_markdown(report)
    sys.stdout.write(markdown)

    summary_target = args.summary_file
    if summary_target is None:
        env_summary = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
        if env_summary:
            summary_target = Path(env_summary)

    if summary_target is not None:
        summary_target.parent.mkdir(parents=True, exist_ok=True)
        with summary_target.open("a", encoding="utf-8") as handle:
            handle.write(markdown)

    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
