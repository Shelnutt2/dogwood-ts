// Enforces this repository's GitHub Actions security invariants. Zero
// dependencies. Run by `npm run lint:workflows` and by workflow-lint.yml.
//
//   node scripts/check-workflows.mjs [workflow directory]
//
// It complements zizmor and actionlint; it does not replace them. Those tools
// find unsafe patterns in general. This one pins down the specific rules in
// BRIEF.md ("CI security") so that a later edit cannot quietly drop one.
//
// The checker has no YAML library, so it parses a strict subset of YAML and
// rejects everything else (anchors, aliases, tags, flow mappings, multi-line
// plain scalars, quoted keys, tabs). A workflow the checker cannot read is a
// finding, never a pass. Each rule has a fixture in check-workflows.test.mjs
// proving that it fires.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Repository policy
// ---------------------------------------------------------------------------

/** Actions that may be used at all. Mirror of the repository's Actions allowlist (docs/repo-settings.md). */
export const ALLOWED_ACTIONS = [/^actions\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._/-]+)?$/, /^github\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._/-]+)?$/, /^ossf\/scorecard-action$/];
/** The only place `id-token: write` may appear. */
export const OIDC_WORKFLOW = 'release.yml';
export const OIDC_JOB = 'publish';
export const OIDC_ENVIRONMENT = 'npm-publish';
const RUNNER = /^(ubuntu|windows|macos)-[a-z0-9.-]+$/;
const PERMISSION_LEVELS = new Set(['read', 'write', 'none']);

// ---------------------------------------------------------------------------
// A strict YAML subset
// ---------------------------------------------------------------------------

/**
 * @typedef {{ type: 'scalar', line: number, value: string | null, style: 'plain' | 'single' | 'double' | 'block' | 'null', comment: string }} Scalar
 * @typedef {{ type: 'map', line: number, entries: { key: string, line: number, value: Node }[] }} MapNode
 * @typedef {{ type: 'seq', line: number, items: Node[] }} Seq
 * @typedef {Scalar | MapNode | Seq} Node
 */

export class YamlSubsetError extends Error {
  /** @param {number} line @param {string} message */
  constructor(line, message) {
    super(message);
    this.line = line;
  }
}

const KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ ]+(.*))?$/;

/** @param {string} text @returns {Node} */
export function parseYaml(text) {
  if (text.includes('\r')) throw new YamlSubsetError(1, 'carriage returns are not allowed; use LF line endings');
  const lines = text.split('\n');
  let i = 0;

  /** @param {number} n @param {string} message @returns {never} */
  const bad = (n, message) => { throw new YamlSubsetError(n + 1, message); };
  /** @param {string} line */
  const indentOf = (line) => line.length - line.trimStart().length;

  /** Next significant line without consuming it. */
  const peek = () => {
    while (i < lines.length) {
      const raw = /** @type {string} */ (lines[i]);
      if (/^\s*\t/.test(raw)) bad(i, 'tabs are not allowed in indentation');
      const content = raw.trim();
      if (content === '' || content.startsWith('#')) { i++; continue; }
      if (content === '---' || content === '...' || content.startsWith('%')) bad(i, 'document markers and directives are not supported');
      return { n: i, indent: indentOf(raw), content };
    }
    return null;
  };

  /** Splits a trailing ` # comment` off text that follows a closed scalar or flow collection. */
  const trailer = (/** @type {string} */ rest, /** @type {number} */ n) => {
    const t = rest.trim();
    if (t === '') return '';
    if (!t.startsWith('#') || !/^\s/.test(rest)) bad(n, `unexpected text after value: ${t}`);
    return t.slice(1).trim();
  };

  /** @param {string} s @param {number} n @param {boolean} inFlow @returns {{ node: Scalar, rest: string }} */
  const scalar = (s, n, inFlow) => {
    const first = s[0];
    if (first === "'") {
      let value = '';
      for (let p = 1; p < s.length; p++) {
        if (s[p] !== "'") { value += s[p]; continue; }
        if (s[p + 1] === "'") { value += "'"; p++; continue; }
        return { node: { type: 'scalar', line: n + 1, value, style: 'single', comment: '' }, rest: s.slice(p + 1) };
      }
      bad(n, 'unterminated single-quoted string (multi-line strings are not supported)');
    }
    if (first === '"') {
      let value = '';
      for (let p = 1; p < s.length; p++) {
        const c = s[p];
        if (c === '\\') {
          const e = s[++p];
          if (e === 'n') value += '\n';
          else if (e === 't') value += '\t';
          else if (e === '"' || e === '\\' || e === '/') value += e;
          else bad(n, `unsupported escape \\${e ?? ''} in double-quoted string`);
          continue;
        }
        if (c === '"') return { node: { type: 'scalar', line: n + 1, value, style: 'double', comment: '' }, rest: s.slice(p + 1) };
        value += c;
      }
      bad(n, 'unterminated double-quoted string (multi-line strings are not supported)');
    }
    if (first !== undefined && '&*!%@`|>{}[],#?'.includes(first)) bad(n, `unsupported YAML construct starting with ${first}`);
    if (first === '-' && (s.length === 1 || s[1] === ' ')) bad(n, 'nested inline sequences are not supported');
    // Plain scalar: ends at ` #`, or at `,` / `]` inside a flow sequence.
    let end = s.length;
    const hash = s.search(/\s#/);
    if (hash !== -1) end = hash;
    if (inFlow) {
      // `${{ a[b] }}` may contain brackets and commas; do not split inside an expression.
      let depth = 0;
      for (let p = 0; p < end; p++) {
        if (s.startsWith('${{', p)) depth++;
        else if (s.startsWith('}}', p) && depth > 0) depth--;
        else if (depth === 0 && (s[p] === ',' || s[p] === ']')) { end = p; break; }
      }
    }
    const value = s.slice(0, end).trim();
    if (value === '') bad(n, 'empty plain scalar');
    if (/:\s/.test(value) || value.endsWith(':')) bad(n, `ambiguous plain scalar ${JSON.stringify(value)}; quote it`);
    return { node: { type: 'scalar', line: n + 1, value, style: 'plain', comment: '' }, rest: s.slice(end) };
  };

  /** A value written on one line after `key: ` or `- `. @param {string} s @param {number} n @returns {Node} */
  const inline = (s, n) => {
    if (s.startsWith('{')) {
      const m = /^\{\s*\}(.*)$/.exec(s);
      if (!m) bad(n, 'flow mappings other than {} are not supported; use block style');
      trailer(/** @type {RegExpExecArray} */ (m)[1] ?? '', n);
      return { type: 'map', line: n + 1, entries: [] };
    }
    if (s.startsWith('[')) {
      /** @type {Node[]} */
      const items = [];
      let rest = s.slice(1).trimStart();
      if (rest.startsWith(']')) { trailer(rest.slice(1), n); return { type: 'seq', line: n + 1, items }; }
      for (;;) {
        const parsed = scalar(rest, n, true);
        items.push(parsed.node);
        rest = parsed.rest.trimStart();
        if (rest.startsWith(',')) { rest = rest.slice(1).trimStart(); continue; }
        if (rest.startsWith(']')) { trailer(rest.slice(1), n); return { type: 'seq', line: n + 1, items }; }
        bad(n, 'unterminated flow sequence (multi-line flow sequences are not supported)');
      }
    }
    const parsed = scalar(s, n, false);
    parsed.node.comment = trailer(parsed.rest, n);
    return parsed.node;
  };

  /** A literal or folded block scalar whose header is on line n. @param {number} n @param {number} parentIndent @returns {Scalar} */
  const block = (n, parentIndent) => {
    /** @type {string[]} */
    const body = [];
    let contentIndent = -1;
    while (i < lines.length) {
      const raw = /** @type {string} */ (lines[i]);
      if (raw.trim() === '') { body.push(''); i++; continue; }
      const indent = indentOf(raw);
      if (indent <= parentIndent) break;
      if (/^\s*\t/.test(raw)) bad(i, 'tabs are not allowed in indentation');
      if (contentIndent === -1) contentIndent = indent;
      if (indent < contentIndent) bad(i, 'block scalar line is indented less than its first line');
      body.push(raw.slice(contentIndent));
      i++;
    }
    while (body.length > 0 && body[body.length - 1] === '') body.pop();
    return { type: 'scalar', line: n + 1, value: body.join('\n'), style: 'block', comment: '' };
  };

  /** The value after `key:` or `-`. @param {string} rest @param {number} n @param {number} parentIndent @param {boolean} inMap @returns {Node} */
  const value = (rest, n, parentIndent, inMap) => {
    if (rest === '' || rest.startsWith('#')) {
      const next = peek();
      if (next && next.indent > parentIndent) return node(next.indent);
      // `key:` followed by `- item` at the same indentation is a sequence.
      if (next && inMap && next.indent === parentIndent && /^-(\s|$)/.test(next.content)) return seq(parentIndent);
      return { type: 'scalar', line: n + 1, value: null, style: 'null', comment: '' };
    }
    if (rest.startsWith('|') || rest.startsWith('>')) {
      if (!/^[|>](?:[+-]|[+-]?[1-9]|[1-9][+-])?(?:\s+#.*)?$/.test(rest)) bad(n, `unsupported block scalar header ${JSON.stringify(rest)}`);
      if (/[1-9]/.test(rest.split('#')[0] ?? '')) bad(n, 'block scalar indentation indicators are not supported');
      return block(n, parentIndent);
    }
    const parsed = inline(rest, n);
    const next = peek();
    if (next && next.indent > parentIndent) bad(next.n, 'unexpected indentation (multi-line plain scalars are not supported)');
    return parsed;
  };

  /** @param {number} indent @returns {MapNode} */
  const map = (indent) => {
    /** @type {MapNode} */
    const result = { type: 'map', line: (peek()?.n ?? 0) + 1, entries: [] };
    for (;;) {
      const line = peek();
      if (!line || line.indent < indent) return result;
      if (line.indent > indent) bad(line.n, 'unexpected indentation');
      const m = KEY.exec(line.content);
      if (!m) bad(line.n, `expected "key: value" with a plain key, found ${JSON.stringify(line.content)}`);
      const [, key, rest] = /** @type {RegExpExecArray} */ (m);
      if (result.entries.some((entry) => entry.key === key)) bad(line.n, `duplicate key ${key}`);
      i = line.n + 1;
      result.entries.push({ key: /** @type {string} */ (key), line: line.n + 1, value: value((rest ?? '').trim(), line.n, indent, true) });
    }
  };

  /** @param {number} indent @returns {Seq} */
  const seq = (indent) => {
    /** @type {Seq} */
    const result = { type: 'seq', line: (peek()?.n ?? 0) + 1, items: [] };
    for (;;) {
      const line = peek();
      if (!line || line.indent < indent) return result;
      if (line.indent > indent) bad(line.n, 'unexpected indentation');
      if (!/^-(\s|$)/.test(line.content)) return result;
      const rest = line.content.slice(1).trim();
      if (KEY.test(rest)) {
        // `- key: value` starts a mapping whose keys align with `key`. Blank out the dash and parse it as one.
        const raw = /** @type {string} */ (lines[line.n]);
        const dash = raw.indexOf('-');
        lines[line.n] = `${raw.slice(0, dash)} ${raw.slice(dash + 1)}`;
        result.items.push(map(indentOf(/** @type {string} */ (lines[line.n]))));
        continue;
      }
      i = line.n + 1;
      result.items.push(value(rest, line.n, indent, false));
    }
  };

  /** @param {number} indent @returns {Node} */
  const node = (indent) => (/^-(\s|$)/.test(peek()?.content ?? '') ? seq(indent) : map(indent));

  const first = peek();
  if (!first) throw new YamlSubsetError(1, 'empty document');
  if (first.indent !== 0) bad(first.n, 'the document must start at column 0');
  const root = node(0);
  const leftover = peek();
  if (leftover) bad(leftover.n, 'unexpected content');
  return root;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** @typedef {{ file: string, line: number, rule: string, message: string }} Finding */

/** @param {Node | undefined} n @param {string} key @returns {Node | undefined} */
const get = (n, key) => (n?.type === 'map' ? n.entries.find((entry) => entry.key === key)?.value : undefined);
/** @param {Node | undefined} n @returns {string | undefined} */
const str = (n) => (n?.type === 'scalar' && n.value !== null ? n.value : undefined);

/**
 * Visits every node with the path of keys and indexes leading to it. For a
 * mapping value, `entry` is the `key: value` pair it came from.
 * @param {Node} n @param {(string | number)[]} path
 * @param {(node: Node, path: (string | number)[], entry?: { key: string, line: number }) => void} visit
 * @param {{ key: string, line: number }} [entry]
 */
function walk(n, path, visit, entry) {
  visit(n, path, entry);
  if (n.type === 'map') for (const child of n.entries) walk(child.value, [...path, child.key], visit, child);
  else if (n.type === 'seq') n.items.forEach((item, index) => walk(item, [...path, index], visit));
}

/** Start of a shell command: line start, or after `;`, `&`, `|`, `(`, a backtick, `$(`, `do`, `then`, `else`. */
const CMD = '(?:^|[;&|(`]|\\$\\(|\\bdo\\s|\\bthen\\s|\\belse\\s)\\s*';
const TRACE_FLAG = /^[-+][A-Za-z]*x[A-Za-z]*$/;
/** `set -x`, `set -euxo pipefail`, `set -o xtrace`, `bash -x script`, `sh -ex`. @param {string} line */
function traces(line) {
  for (const m of line.matchAll(new RegExp(`${CMD}(?:set|(?:ba|da|z|k)?sh)\\s+([^;&|]*)`, 'g'))) {
    const words = (m[1] ?? '').trim().split(/\s+/);
    if (words.some((word, index) => (TRACE_FLAG.test(word) && word[0] === '-') || (word === 'xtrace' && /^-[A-Za-z]*o$/.test(words[index - 1] ?? '')))) return true;
  }
  return /\bSHELLOPTS\b.*xtrace|\bBASH_XTRACEFD\b/.test(line);
}
const ENV_DUMPS = [
  /\bprintenv\b/,
  new RegExp(`${CMD}env\\s*(?:$|[|>;&)\`])`),
  new RegExp(`${CMD}(?:export|declare|typeset)\\s+-[A-Za-z]*p\\b`),
  new RegExp(`${CMD}(?:export|declare|typeset|set)\\s*(?:$|[|>;&)\`])`),
  /\/proc\/[^\s/]+\/environ/,
];
const CONTEXT_DUMP = /toJSON\s*\(\s*(?:secrets|env|github|vars)\s*\)/i;
const PUBLISH_JOB_FORBIDDEN = [
  [/\bnpm\s+(?:ci|install|i|add|exec|x|run|run-script|test|t|rebuild|update|link)\b/, 'runs an npm command other than `npm publish`'],
  [/\b(?:npx|pnpm|yarn|corepack|bun|pip|pip3|pipx|cargo)\b/, 'runs a package manager'],
  [/\b(?:curl|wget|git\s+clone|git\s+fetch|git\s+pull)\b/, 'downloads code'],
  [/node_modules/, 'refers to node_modules'],
];

/**
 * @param {string} file Workflow file name, for messages and for file-specific rules.
 * @param {string} text
 * @returns {Finding[]}
 */
export function checkWorkflow(file, text) {
  const name = basename(file);
  /** @type {Finding[]} */
  const findings = [];
  /** @param {number} line @param {string} rule @param {string} message */
  const report = (line, rule, message) => { findings.push({ file, line, rule, message }); };

  /** @type {Node} */
  let root;
  try {
    root = parseYaml(text);
  } catch (error) {
    if (!(error instanceof YamlSubsetError)) throw error;
    report(error.line, 'yaml-subset', `${error.message}. The checker only reads a strict YAML subset, and a workflow it cannot read does not pass.`);
    return findings;
  }
  if (root.type !== 'map') {
    report(1, 'structure', 'a workflow must be a mapping');
    return findings;
  }

  // permissions: {} at the top of every workflow.
  const top = get(root, 'permissions');
  if (!top) report(1, 'top-level-permissions', 'missing top-level `permissions: {}`');
  else if (top.type !== 'map' || top.entries.length > 0) report(top.line, 'top-level-permissions', 'top-level permissions must be exactly `{}`; grant the minimum per job');

  // Triggers.
  const on = get(root, 'on');
  const triggers = on?.type === 'map' ? on.entries.map((entry) => entry.key)
    : on?.type === 'seq' ? on.items.map((item) => str(item) ?? '')
    : on ? [str(on) ?? ''] : [];
  if (triggers.length === 0) report(1, 'forbidden-trigger', 'missing `on:`');

  /** @param {Scalar} n @param {(string | number)[]} path */
  const checkScalar = (n, path) => {
    const v = n.value ?? '';
    const key = path[path.length - 1];
    const inRun = key === 'run';
    if (/\bpull_request_target\b|\bworkflow_run\b/.test(v) && !inRun) report(n.line, 'forbidden-trigger', '`pull_request_target` and `workflow_run` are never used here: they run with secrets and a write token next to pull request code');
    if (/\bsecrets\s*[.[]/.test(v)) report(n.line, 'secrets', 'this repository has no Actions secrets and must never need one; `secrets.*` is not allowed');
    if (/\b(?:NODE_AUTH_TOKEN|NPM_TOKEN|NPM_CONFIG__AUTH|_authToken)\b/i.test(v)) report(n.line, 'secrets', 'no npm token is ever used; publishing is OIDC trusted publishing only');
    if (CONTEXT_DUMP.test(v)) report(n.line, 'env-dump', 'dumping a whole context with toJSON() can print tokens');
    if (/\bself-hosted\b/.test(v)) report(n.line, 'runner', 'self-hosted runners are not allowed');
    if (inRun || (key === 'script' && path[path.length - 2] === 'with')) {
      if (v.includes('${{')) report(n.line, 'expression-in-run', '`${{ }}` must not appear inside a script; pass the value through `env:` and quote the variable');
    }
    if (inRun) {
      v.split('\n').forEach((raw, offset) => {
        const line = raw.replace(/(^|\s)#.*$/, '$1');
        const at = n.style === 'block' ? n.line + 1 + offset : n.line;
        if (traces(line) || /^#!.*\s-[A-Za-z]*x/.test(raw)) report(at, 'env-dump', 'shell tracing (`set -x`) is not allowed: it prints expanded values');
        if (ENV_DUMPS.some((re) => re.test(line))) report(at, 'env-dump', 'printing the environment (`env`, `printenv`, `export -p`, `set`) is not allowed');
      });
    }
    if (key === 'shell' && /\s-[A-Za-z]*x|xtrace/.test(v)) report(n.line, 'env-dump', 'shell tracing (`-x`) is not allowed');
  };

  walk(root, [], (n, path, entry) => {
    if (entry) {
      const { key, line } = entry;
      if (key === 'pull_request_target' || key === 'workflow_run') report(line, 'forbidden-trigger', `\`${key}\` is never used here`);
      if (key === 'secrets') report(line, 'secrets', 'passing `secrets:` is not allowed; this repository has none');
      if (/^(NODE_AUTH_TOKEN|NPM_TOKEN)$/i.test(key)) report(line, 'secrets', 'no npm token is ever used; publishing is OIDC trusted publishing only');
      if (key === 'id-token' && str(n) !== 'none') {
        const allowed = name === OIDC_WORKFLOW && path.length === 4 && path[0] === 'jobs' && path[1] === OIDC_JOB && path[2] === 'permissions';
        if (!allowed) report(line, 'id-token', `\`id-token: write\` is allowed only in the \`${OIDC_JOB}\` job of ${OIDC_WORKFLOW}`);
      }
      if (key === 'permissions' && path.length > 1) {
        if (n.type !== 'map') report(line, 'job-permissions', 'job permissions must be a mapping of individual scopes, not `read-all` or `write-all`');
        else for (const scope of n.entries) if (!PERMISSION_LEVELS.has(str(scope.value) ?? '')) report(scope.line, 'job-permissions', `permission ${scope.key} must be read, write or none`);
      }
      if (key === 'uses') checkUses(n, line);
      if (key === 'cache' && path[path.length - 2] === 'with') report(line, 'cache', 'dependency caches are not used: a cache written by one workflow can poison another, and the release must build from scratch');
      if (key === 'environment' && !(name === OIDC_WORKFLOW && path[1] === OIDC_JOB && path.length === 3)) report(line, 'environment', `only the \`${OIDC_JOB}\` job of ${OIDC_WORKFLOW} may use a deployment environment`);
    }
    if (n.type === 'scalar') checkScalar(n, path);
  });

  /** @param {Node} n @param {number} line */
  function checkUses(n, line) {
    const v = str(n);
    const m = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+)@([0-9a-f]{40})$/.exec(v ?? '');
    if (!m) {
      report(line, 'pinned-uses', `\`uses: ${v ?? ''}\` must be owner/repo@<40-hex commit SHA>; tags, branches, local paths and docker:// references are not allowed`);
      return;
    }
    const comment = n.type === 'scalar' ? n.comment : '';
    if (!/^v\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?$/.test(comment)) report(line, 'pinned-uses', `\`uses: ${m[1]}@…\` needs a trailing comment with the exact version, like \`# v1.2.3\``);
    if (!ALLOWED_ACTIONS.some((re) => re.test(/** @type {string} */ (m[1])))) report(line, 'action-allowlist', `${m[1]} is not on the action allowlist (scripts/check-workflows.mjs and the repository's Actions settings)`);
  }

  // Jobs and steps.
  const jobs = get(root, 'jobs');
  if (jobs?.type !== 'map' || jobs.entries.length === 0) {
    report(1, 'structure', 'missing `jobs:`');
    return findings;
  }
  for (const job of jobs.entries) {
    const steps = get(job.value, 'steps');
    const runsOn = get(job.value, 'runs-on');
    if (get(job.value, 'uses')) { report(job.line, 'reusable-workflow', `job ${job.key} calls a reusable workflow; write the steps here so the checks apply to them`); continue; }
    if (!runsOn || !RUNNER.test(str(runsOn) ?? '')) report(runsOn?.line ?? job.line, 'runner', `job ${job.key} must run on a named GitHub-hosted runner (for example ubuntu-24.04), written literally`);
    if (!/^[1-9][0-9]*$/.test(str(get(job.value, 'timeout-minutes')) ?? '')) report(job.line, 'timeout', `job ${job.key} needs \`timeout-minutes\``);
    if (get(job.value, 'container') || get(job.value, 'services')) report(job.line, 'container', `job ${job.key} uses a container or service image, which nothing here pins or checks`);
    if (steps?.type !== 'seq') { report(job.line, 'structure', `job ${job.key} has no steps`); continue; }
    for (const step of steps.items) {
      const uses = str(get(step, 'uses')) ?? '';
      const action = uses.split('@')[0] ?? '';
      const inputs = get(step, 'with');
      if (action === 'actions/checkout' && str(get(inputs, 'persist-credentials')) !== 'false') {
        report(step.line, 'checkout-credentials', 'actions/checkout must set `persist-credentials: false`');
      }
      if (/^actions\/cache(\/|$)/.test(action)) report(step.line, 'cache', 'actions/cache is not used: a cache written by one workflow can poison another, and the release must build from scratch');
      if (action === 'actions/setup-node' && str(get(inputs, 'package-manager-cache')) !== 'false') {
        report(step.line, 'cache', 'actions/setup-node must set `package-manager-cache: false` (it can enable a cache on its own otherwise)');
      }
      if (action === 'actions/upload-artifact') checkArtifact(inputs, step.line);
    }
  }

  /** @param {Node | undefined} inputs @param {number} line */
  function checkArtifact(inputs, line) {
    const path = str(get(inputs, 'path'));
    if (path === undefined) { report(line, 'artifact-path', 'actions/upload-artifact needs an explicit `path`'); return; }
    if (str(get(inputs, 'include-hidden-files')) !== undefined && str(get(inputs, 'include-hidden-files')) !== 'false') report(line, 'artifact-path', 'artifacts must not include hidden files');
    for (const raw of path.split('\n')) {
      const p = raw.trim();
      if (p === '' || p.startsWith('!')) continue;
      const bare = p.replace(/\$\{\{\s*github\.workspace\s*\}\}|\$GITHUB_WORKSPACE|\$\{GITHUB_WORKSPACE\}/g, '.').replace(/\/+$/, '').replace(/^(\.\/)+/, '');
      // Nothing but dots, slashes and stars names no file: it is the workspace or a glob over all of it.
      // One character class, so matching is linear in the length of the path.
      const whole = /^[./*]*$/.test(bare) && !bare.includes('..');
      if (whole) report(line, 'artifact-path', `artifact path ${JSON.stringify(p)} uploads the whole workspace; name the files`);
      else if (/(^|\/)\.\.(\/|$)|^[~/]|\$\{\{|\$[A-Z_{]/.test(bare)) report(line, 'artifact-path', `artifact path ${JSON.stringify(p)} must be a literal path inside the workspace`);
      else if (/(^|\/)\.(npmrc|env|git|ssh|aws|docker|config)\b|npmrc/i.test(bare)) report(line, 'artifact-path', `artifact path ${JSON.stringify(p)} could upload credentials or configuration`);
    }
  }

  // The release workflow, and the job that can mint the OIDC token.
  if (name === OIDC_WORKFLOW) {
    const push = get(on, 'push');
    const tags = get(push, 'tags');
    const onlyTags = on?.type === 'map' && on.entries.length === 1 && push?.type === 'map' && push.entries.length === 1
      && tags?.type === 'seq' && tags.items.length === 1 && str(tags.items[0]) === 'v*';
    if (!onlyTags) report(on?.line ?? 1, 'release-shape', `${OIDC_WORKFLOW} must trigger only on \`push\` of tags \`v*\``);
    const publish = get(jobs, OIDC_JOB);
    if (!publish) {
      report(jobs.line, 'release-shape', `${OIDC_WORKFLOW} must have a \`${OIDC_JOB}\` job`);
    } else {
      const environment = get(publish, 'environment');
      if ((str(environment) ?? str(get(environment, 'name'))) !== OIDC_ENVIRONMENT) report(publish.line, 'release-shape', `the ${OIDC_JOB} job must run in the \`${OIDC_ENVIRONMENT}\` environment`);
      const needs = get(publish, 'needs');
      if (!needs) report(publish.line, 'release-shape', `the ${OIDC_JOB} job must \`needs:\` the job that built and verified the tarball`);
      const permissions = get(publish, 'permissions');
      if (permissions?.type !== 'map') report(publish.line, 'release-shape', `the ${OIDC_JOB} job must declare its permissions`);
      else for (const scope of permissions.entries) {
        const level = str(scope.value);
        const ok = (scope.key === 'id-token' && level === 'write') || (scope.key === 'contents' && (level === 'read' || level === 'none'));
        if (!ok) report(scope.line, 'release-shape', `the ${OIDC_JOB} job may hold only \`id-token: write\` and \`contents: read\`, not \`${scope.key}: ${level ?? ''}\``);
      }
      const steps = get(publish, 'steps');
      for (const step of steps?.type === 'seq' ? steps.items : []) {
        const uses = str(get(step, 'uses')) ?? '';
        if (uses.startsWith('actions/checkout@')) report(step.line, 'release-shape', `the ${OIDC_JOB} job must not check out the repository; it publishes the tarball the build job verified`);
        const run = get(step, 'run');
        const script = (str(run) ?? '').split('\n').map((line) => line.replace(/(^|\s)#.*$/, '$1')).join('\n');
        for (const [re, what] of PUBLISH_JOB_FORBIDDEN) {
          if (/** @type {RegExp} */ (re).test(script)) report(run?.line ?? step.line, 'release-shape', `the ${OIDC_JOB} job ${what}; no dependency or repository code may run in the job that can mint the OIDC token`);
        }
      }
    }
  }
  return findings;
}

/**
 * Checks every workflow in a directory, and that nothing next to it escapes the checks.
 * @param {string} dir `.github/workflows`
 * @returns {{ files: string[], findings: Finding[] }}
 */
export function checkDirectory(dir) {
  /** @type {Finding[]} */
  const findings = [];
  const all = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
  const files = all.filter((entry) => entry.isFile() && entry.name.endsWith('.yml')).map((entry) => entry.name).sort();
  for (const entry of all) {
    if (!entry.isFile() || !entry.name.endsWith('.yml')) findings.push({ file: join(dir, entry.name), line: 1, rule: 'workflow-files', message: 'only plain .yml workflow files are expected in this directory' });
  }
  if (files.length === 0) findings.push({ file: dir, line: 1, rule: 'workflow-files', message: 'no workflows found; refusing to report success on nothing' });
  if (existsSync(join(dirname(dir), 'actions'))) findings.push({ file: join(dirname(dir), 'actions'), line: 1, rule: 'workflow-files', message: 'local actions are not allowed: their steps would escape these checks' });
  for (const file of files) findings.push(...checkWorkflow(join(dir, file), readFileSync(join(dir, file), 'utf8')));
  return { files, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const dir = resolve(process.argv[2] ?? join(root, '.github', 'workflows'));
  const { files, findings } = checkDirectory(dir);
  for (const finding of findings) console.error(`${finding.file}:${finding.line}: [${finding.rule}] ${finding.message}`);
  if (findings.length > 0) {
    console.error(`check-workflows: ${findings.length} finding(s) in ${files.length} workflow(s)`);
    process.exit(1);
  }
  console.log(`check-workflows: ${files.length} workflows (${files.join(', ')}), 0 findings`);
}
