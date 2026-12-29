#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const fields = ['area', 'repo', 'engine', 'title', 'severity', 'proof', 'steps', 'expected', 'actual', 'source', 'repro', 'evidence'];
const host = `${process.platform}-${process.arch}`;
const scriptLimit = 40_000;
const privateText = /\/Users\/|\/home\/[^/\s]+\/|bearer\s+[\w.-]{12,}|-----BEGIN .*PRIVATE KEY|\beyJ[\w-]{15,}\.|\bsk-[\w-]{20,}/imu;
const usage = `Usage: node .dev/skills/bug-bash/scripts/ledger.mjs <command>
  start [--count N] [--duration 45s|30m|1h] [--until TEXT] [--workers N] [--scope NAME]
  status RUN
  pending RUN
  accept RUN REVIEWED.jsonl
  reject RUN --ref AREA:LINE [--ref ...] --reason TEXT
  finish RUN [--reason TEXT]`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trimEnd();
}

function write(path, text) {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

function jsonLines(rows) {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join('');
}

function readJsonLines(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function csv(columns, rows) {
  const cell = (value) => {
    const text = /^\s*[=+@-]/u.test(String(value)) ? `'${value}` : String(value);
    return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const records = rows.map((row) => columns.map((key) => cell(row[key])).join(','));
  return `\uFEFF${[columns.join(','), ...records, ''].join('\r\n')}`;
}

function positive(value) {
  check(/^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)), 'Use positive integer limits');
  return Number(value);
}

function seconds(value) {
  const match = /^([1-9]\d*)([smh])$/u.exec(value);
  check(match, 'Use a positive duration such as 45s, 30m or 1h');
  return positive(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]];
}

function pinnedBrowsers() {
  const pins = JSON.parse(readFileSync('packages/web/browsers.json', 'utf8'));
  return Object.fromEntries(['firefox', 'webkit'].map((name) => [name, pins[name]?.[host]?.version ?? null]));
}

function start({ count, duration, until, workers = '8', scope = 'input,navigation,network,reading,rendering,lifecycle,electron,mobile' }) {
  check(existsSync('packages/e2e/package.json'), 'Run from the e2e-inc/e2e repository root');
  check(until === undefined || until.trim(), 'Describe the stop condition');
  if (count === undefined && duration === undefined && until === undefined) {
    count = '50';
    duration = '1h';
  }
  const started = Date.now() / 1000;
  const state = {
    revision: git('rev-parse', 'HEAD'),
    browsers: pinnedBrowsers(),
    scope,
    workers: positive(workers),
    count: count === undefined ? null : positive(count),
    until: until?.trim() ?? null,
    started,
    deadline: duration === undefined ? null : started + seconds(duration),
    findings: [],
    reviewed: {},
    stopped: null,
  };
  const base = resolve('.bug-bash');
  mkdirSync(base, { recursive: true });
  const date = new Date(started * 1000).toISOString().slice(0, 10).replaceAll('-', '');
  const run = mkdtempSync(join(base, `bug-bash-${date}-`));
  mkdirSync(join(run, 'workers'));
  mkdirSync(join(run, 'repro'));
  state.run = basename(run);
  write(join(run, 'run.json'), JSON.stringify(state));
  return relative(process.cwd(), run);
}

function countReached(state) {
  return state.count !== null && state.findings.length >= state.count;
}

function stopReason(state, now) {
  if (state.stopped) return state.stopped;
  if (state.deadline !== null && now >= state.deadline) return 'time';
  if (countReached(state)) return 'count';
  return null;
}

function candidates(run) {
  const dir = join(run, 'workers');
  const rows = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.jsonl')).toSorted()) {
    const text = readFileSync(join(dir, file), 'utf8');
    const complete = text.slice(0, text.lastIndexOf('\n') + 1);
    complete.split('\n').forEach((line, index) => {
      if (!line.trim()) return;
      const ref = `${file.slice(0, -'.jsonl'.length)}:${index + 1}`;
      try {
        rows.push({ ...JSON.parse(line), ref });
      } catch {
        rows.push({ ref, invalid: 'Not valid JSON' });
      }
    });
  }
  return rows;
}

function sourceKey(row) {
  return typeof row.repo === 'string' && typeof row.source === 'string' ? `${row.repo.trim()}:${row.source.trim()}` : null;
}

function reproFile(run, command) {
  const match = /^node (\S+\.mjs)$/u.exec(typeof command === 'string' ? command.trim() : '');
  check(match, 'Use repro "node <run>/repro/<area>/<name>.mjs"');
  const path = relative(resolve(run, 'repro'), resolve(match[1]));
  check(!path.startsWith('..') && !isAbsolute(path) && existsSync(match[1]), 'Keep the repro script under <run>/repro/');
  return match[1];
}

function scriptText(file, state) {
  const script = readFileSync(file, 'utf8');
  check(script.trim() && script.length <= scriptLimit, `Keep the repro script under ${scriptLimit} characters so it fits in an issue`);
  check(!script.includes(state.run), 'Build repro paths at run time, not from the run directory name');
  check(!script.includes(homedir()), 'Build repro paths at run time, not from the home directory');
  return script;
}

function stagedFile(run, ref) {
  return join(run, 'verify', ...ref.split(':'), 'repro.mjs');
}

function stage(run, state, row) {
  const file = stagedFile(run, row.ref);
  if (!existsSync(file)) {
    const source = reproFile(run, row.repro);
    scriptText(source, state);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(source, file);
  }
  return `node ${file}`;
}

function pending(run, state) {
  const all = candidates(run);
  const bySource = new Map();
  const note = (key, label) => key !== null && bySource.set(key, [...(bySource.get(key) ?? []), label]);
  for (const item of state.findings) note(sourceKey(item), item.id);
  for (const row of all) if (state.reviewed[row.ref]?.outcome !== 'accepted') note(sourceKey(row), row.ref);
  return all
    .filter((row) => !Object.hasOwn(state.reviewed, row.ref))
    .map((row) => {
      const sameSource = (bySource.get(sourceKey(row)) ?? []).filter((label) => label !== row.ref);
      const item = sameSource.length > 0 ? { ...row, sameSource } : { ...row };
      if (row.invalid !== undefined) return item;
      try {
        item.verify = stage(run, state, row);
      } catch (error) {
        item.verifyError = error.message;
      }
      return item;
    });
}

function sourceIn(dir, file, line) {
  const committed = new Set(git('-C', dir, 'ls-tree', '-r', '-z', '--name-only', 'HEAD').split('\0'));
  check(committed.has(file), `Use a file committed in ${basename(dir)} and a line number`);
  const content = execFileSync('git', ['-C', dir, 'show', `HEAD:${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const lineCount = content.split(/\r\n?|\n/u).length - Number(/[\r\n]$/u.test(content));
  check(Number(line) > 0 && Number(line) <= lineCount, 'Bad source line');
  check(Number(line) > 1, 'Cite the line that causes the defect, not line 1');
}

function browserCheckout(run, state, engines) {
  const browsers = ['firefox', 'webkit'].filter((name) => engines.includes(`web-${name}`));
  check(browsers.length > 0, 'An e2e-browser finding must reproduce on web-firefox or web-webkit');
  const versions = new Set(browsers.map((name) => state.browsers[name]));
  check(versions.size === 1 && !versions.has(null), 'Firefox and WebKit pins differ or are missing: split the finding by browser');
  const [version] = versions;
  const dir = join(run, `e2e-browser-${version}`);
  check(existsSync(dir), `Check out e2e-inc/e2e-browser at ${version} into ${dir}`);
  check(git('-C', dir, 'describe', '--tags', '--exact-match', 'HEAD') === version, `${dir} is not at tag ${version}`);
  return dir;
}

function review(row, run, state) {
  const item = {};
  for (const field of fields) {
    if (field === 'severity') continue;
    check(typeof row[field] === 'string' && row[field].trim(), `Missing or empty ${field}`);
    item[field] = row[field].trim();
  }
  check(Number.isInteger(row.severity) && row.severity >= 1 && row.severity <= 5, 'Use severity 1 to 5');
  item.severity = row.severity;
  check(/^(test|cli)$/iu.test(item.proof), 'Require a reproduced Test or CLI observation');
  item.proof = item.proof.toLowerCase() === 'cli' ? 'CLI' : 'Test';
  check(/^[^\r\n]{1,200}$/u.test(item.title), 'Use a concise single-line title');
  check(/^[a-z][a-z0-9-]*$/u.test(item.area), 'Use a lowercase area slug such as input or network');
  check(item.repo === 'e2e' || item.repo === 'e2e-browser', 'Use repo e2e or e2e-browser');
  check(/^[a-z0-9-]+(,[a-z0-9-]+)*$/u.test(item.engine), 'List engines as comma-separated slugs such as web-firefox,web-webkit');
  const source = /^(.+):(\d+)$/u.exec(item.source);
  check(source, 'Use file:line for source');
  sourceIn(item.repo === 'e2e' ? process.cwd() : browserCheckout(run, state, item.engine.split(',')), source[1], source[2]);
  check(typeof row.ref === 'string' && /^[a-z][a-z0-9-]*:[1-9]\d*$/u.test(row.ref), 'Use the ref that pending printed');
  item.ref = row.ref;
  check(!Object.values(item).some((value) => privateText.test(String(value))), 'Remove private paths or credentials before accepting');
  const script = stagedFile(run, item.ref);
  check(existsSync(script), `Run pending to stage the repro of ${item.ref}, then verify the staged copy`);
  item.script = scriptText(script, state);
  return item;
}

function titleKey(item) {
  return `${item.repo}:${item.area}:${item.title.toLowerCase().replace(/\s+/gu, ' ')}`;
}

function accept(run, state, input) {
  check(!state.stopped, 'The register is frozen');
  check(git('rev-parse', 'HEAD') === state.revision, 'Checkout changed during discovery');
  const known = new Set(candidates(run).map((row) => row.ref));
  const titles = new Map(state.findings.map((item) => [titleKey(item), item.id]));
  const items = readJsonLines(input).map((row) => review(row, run, state));
  const batch = new Set();
  for (const item of items) {
    check(known.has(item.ref), `Unknown ref ${item.ref}`);
    check(!Object.hasOwn(state.reviewed, item.ref) && !batch.has(item.ref), `Already reviewed ${item.ref}`);
    batch.add(item.ref);
  }
  const added = [];
  const duplicates = [];
  for (const item of items) {
    if (countReached(state)) break;
    const key = titleKey(item);
    if (titles.has(key)) {
      duplicates.push(item.title);
      state.reviewed[item.ref] = { outcome: 'rejected', reason: `Duplicate of ${titles.get(key)}` };
      continue;
    }
    item.id = `BB-${String(state.findings.length + 1).padStart(3, '0')}`;
    titles.set(key, item.id);
    state.findings.push(item);
    state.reviewed[item.ref] = { outcome: 'accepted', id: item.id };
    added.push(item.id);
    if (countReached(state)) state.stopped = 'count';
  }
  return { added, duplicates };
}

function reject(run, state, refs, why) {
  check(refs.length > 0, 'Supply at least one --ref');
  check(why?.trim(), 'Supply --reason');
  const known = new Set(candidates(run).map((row) => row.ref));
  for (const ref of refs) {
    check(known.has(ref), `Unknown ref ${ref}`);
    check(!Object.hasOwn(state.reviewed, ref), `Already reviewed ${ref}`);
  }
  for (const ref of refs) state.reviewed[ref] = { outcome: 'rejected', reason: why.trim() };
  return { rejected: refs };
}

function exportResults(run, state) {
  const rows = state.findings;
  write(join(run, 'findings.jsonl'), jsonLines(rows));
  write(join(run, 'findings.csv'), csv(['id', ...fields], rows));
  const minutes = Math.round((Date.now() / 1000 - state.started) / 60);
  const all = candidates(run);
  const rejected = all.filter((row) => state.reviewed[row.ref]?.outcome === 'rejected');
  const unreviewed = all.filter((row) => !Object.hasOwn(state.reviewed, row.ref));
  const summary = [
    `# Bug bash: ${state.scope}`,
    '',
    `${rows.length} findings (${rows.filter((row) => row.repo === 'e2e').length} e2e, ${rows.filter((row) => row.repo === 'e2e-browser').length} e2e-browser) · ${rejected.length} rejected · ${unreviewed.length} unreviewed · stopped by ${state.stopped} · ${minutes} min · e2e \`${state.revision}\` · e2e-browser firefox ${state.browsers.firefox ?? 'unpinned'}, webkit ${state.browsers.webkit ?? 'unpinned'}`,
    '',
  ];
  for (const row of rows.toSorted((a, b) => b.severity - a.severity || a.id.localeCompare(b.id))) {
    summary.push(`## ${row.id} · ${row.repo} · ${row.area} · ${row.title}`, '', `${row.severity}/5 · ${row.proof} · ${row.engine} · \`${row.source}\``, '');
    for (const label of ['Steps', 'Expected', 'Actual', 'Evidence']) {
      summary.push(`**${label}:** ${row[label.toLowerCase()]}`, '');
    }
    const fence = '`'.repeat(Math.max(3, ...Array.from(row.script.matchAll(/`+/gu), (ticks) => ticks[0].length + 1)));
    summary.push(
      `**Repro:** in an \`e2e-inc/e2e\` checkout at [\`${state.revision.slice(0, 10)}\`](https://github.com/e2e-inc/e2e/commit/${state.revision}) with packages built, save this script as \`.bug-bash/repro.mjs\` and run \`node .bug-bash/repro.mjs\` from the repository root. It exits 1 while the bug exists and 0 once it is fixed.`,
      '',
      `${fence}js`,
      row.script.trimEnd(),
      fence,
      '',
    );
  }
  const list = (heading, items, note) => {
    if (items.length === 0) return;
    summary.push(`## ${heading}`, '');
    const redact = (text) => (privateText.test(String(text)) ? '[redacted]' : String(text));
    for (const row of items) summary.push(`- \`${row.ref}\` ${redact(row.title ?? row.invalid ?? 'untitled')}: ${redact(note(row))}`);
    summary.push('');
  };
  list('Rejected candidates', rejected, (row) => state.reviewed[row.ref].reason);
  list('Unreviewed candidates', unreviewed, () => 'unreviewed');
  write(join(run, 'findings.md'), summary.join('\n'));
}

function main([command, ...args]) {
  if (command === '--help' || args.includes('--help')) return usage;
  const commands = {
    start: { count: {}, duration: {}, until: {}, workers: {}, scope: {} },
    status: {},
    pending: {},
    accept: {},
    reject: { ref: { multiple: true }, reason: {} },
    finish: { reason: {} },
  };
  check(Object.hasOwn(commands, command), usage);
  const options = Object.fromEntries(Object.entries(commands[command]).map(([key, extra]) => [key, { type: 'string', ...extra }]));
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const expected = { start: 0, accept: 2 }[command] ?? 1;
  check(positionals.length === expected, usage);
  check(realpathSync(git('rev-parse', '--show-toplevel')) === realpathSync(process.cwd()), 'Run from the repository root');
  if (command === 'start') return start(values);
  const [run, input] = positionals;
  const path = join(run, 'run.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  if (command === 'pending') {
    const rows = pending(run, state);
    return { stop: stopReason(state, Date.now() / 1000), pending: rows };
  }
  const info = {};
  if (command === 'accept') Object.assign(info, accept(run, state, input));
  if (command === 'reject') {
    check(!state.frozen, 'The register is frozen');
    Object.assign(info, reject(run, state, values.ref ?? [], values.reason));
  }
  if (command === 'finish') {
    state.stopped = stopReason(state, Date.now() / 1000) ?? values.reason?.trim();
    check(state.stopped, 'Supply --reason when stopping before a limit fires');
    state.frozen = true;
  }
  if (command !== 'status') write(path, JSON.stringify(state));
  if (command === 'finish') exportResults(run, state);
  const now = Date.now() / 1000;
  const { findings, reviewed: _, ...rest } = state;
  Object.assign(info, rest, { accepted: findings.length, pending: pending(run, state).length, stop: stopReason(state, now) });
  if (state.deadline !== null) {
    info.deadlineUTC = new Date(state.deadline * 1000).toISOString().replace(/\.\d{3}Z$/u, 'Z');
    info.secondsLeft = Math.max(0, Math.floor(state.deadline - now));
  }
  return info;
}

try {
  const result = main(process.argv.slice(2));
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
