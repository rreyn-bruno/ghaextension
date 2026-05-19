// SPDX-License-Identifier: MIT
// Bruno GitHub Action — wraps `@usebruno/cli` (`bru run`) for CI use.
//
// Flow:
//   1. Read inputs.
//   2. npm install -g @usebruno/cli@<version>.
//   3. Materialize any cert content from inputs into a temp dir.
//   4. Build the `bru run` argv from inputs.
//   5. Execute `bru run` and capture exit code.
//   6. Parse the JSON reporter, derive pass/fail stats, emit annotations
//      and a Job Summary, set step outputs.
//   7. Upload reports as a workflow artifact.
//   8. Fail the step if any request/assertion failed (unless fail-on-failure=false).

const core = require('@actions/core');
const exec = require('@actions/exec');
const artifact = require('@actions/artifact');
const fs = require('fs');
const path = require('path');
const os = require('os');

async function run() {
  try {
    const inputs = readInputs();

    // Resolve & validate paths up front so we fail fast with a clear message.
    const collectionAbs = path.resolve(process.cwd(), inputs.collection);
    if (!fs.existsSync(collectionAbs)) {
      throw new Error(`collection path does not exist: ${inputs.collection} (resolved to ${collectionAbs})`);
    }

    const reportsDir = path.resolve(process.cwd(), inputs.reportsPath);
    fs.mkdirSync(reportsDir, { recursive: true });

    // 1. Install the CLI.
    await installCli(inputs.cliVersion);

    // 2. Materialize any cert content provided via inputs.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-action-'));
    const caCertPath = writeIfPresent(tempDir, 'ca.crt', inputs.caCertContent);
    const clientCertConfigPath = writeIfPresent(tempDir, 'client-cert-config.json', inputs.clientCertConfigContent);

    // 3. Plan reporter output paths.
    const reportPaths = planReports(reportsDir, inputs.reporters);

    // 4. Build argv for `bru run`.
    const argv = buildBruArgs({ inputs, reportPaths, caCertPath, clientCertConfigPath });

    // 5. Execute.
    core.startGroup('Running Bruno collection');
    core.info(`bru ${argv.join(' ')}`);
    core.info(`cwd: ${collectionAbs}`);
    const exitCode = await exec.exec('bru', argv, {
      cwd: collectionAbs,
      ignoreReturnCode: true,
    });
    core.endGroup();
    core.setOutput('exit-code', exitCode);

    // 6. Parse JSON report (if generated) for stats + annotations.
    let stats = { passed: 0, failed: 0, total: 0, durationMs: 0, failures: [] };
    if (reportPaths.json && fs.existsSync(reportPaths.json)) {
      stats = parseJsonReport(reportPaths.json);
    } else {
      core.warning('No JSON reporter output found — falling back to exit code only. Stats outputs will be 0.');
    }

    core.setOutput('passed', stats.passed);
    core.setOutput('failed', stats.failed);
    core.setOutput('total', stats.total);
    core.setOutput('duration-ms', stats.durationMs);
    if (reportPaths.html) core.setOutput('report-html', reportPaths.html);
    if (reportPaths.junit) core.setOutput('report-junit', reportPaths.junit);
    if (reportPaths.json) core.setOutput('report-json', reportPaths.json);

    // 7. Annotations.
    if (inputs.annotate) {
      emitAnnotations(stats.failures, collectionAbs);
    }

    // 8. Job Summary.
    if (inputs.jobSummary) {
      await writeJobSummary(stats, reportPaths, inputs);
    }

    // 9. Artifact upload.
    if (inputs.uploadArtifact) {
      await uploadReports(inputs.artifactName, reportPaths, reportsDir);
    }

    // 10. Decide step result.
    const hasFailures = stats.failed > 0 || exitCode !== 0;
    if (hasFailures && inputs.failOnFailure) {
      core.setFailed(
        stats.total > 0
          ? `Bruno run finished with ${stats.failed} failure(s) out of ${stats.total}.`
          : `Bruno run exited with code ${exitCode}.`,
      );
    }
  } catch (err) {
    core.setFailed(err && err.message ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function readInputs() {
  return {
    collection: core.getInput('collection', { required: true }),
    workspace: core.getInput('workspace'),
    env: core.getInput('env'),
    globalEnv: core.getInput('global-env'),
    envFile: core.getInput('env-file'),
    envVars: core.getInput('env-vars'),

    tags: core.getInput('tags'),
    excludeTags: core.getInput('exclude-tags'),
    bail: core.getBooleanInput('bail'),
    parallel: core.getBooleanInput('parallel'),
    iterations: core.getInput('iterations'),
    dataFile: core.getInput('data-file'),
    delay: core.getInput('delay'),
    testsOnly: core.getBooleanInput('tests-only'),

    sandbox: core.getInput('sandbox') || 'safe',
    caCertContent: core.getInput('ca-cert-content'),
    clientCertConfigContent: core.getInput('client-cert-config-content'),
    ignoreTruststore: core.getBooleanInput('ignore-truststore'),
    insecure: core.getBooleanInput('insecure'),
    disableCookies: core.getBooleanInput('disable-cookies'),
    noproxy: core.getBooleanInput('noproxy'),

    cliVersion: core.getInput('cli-version') || 'latest',

    reporters: (core.getInput('reporters') || 'html,junit,json')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    reportsPath: core.getInput('reports-path') || 'bruno-reports',
    skipHeaders: core.getInput('skip-headers') || '',
    skipAllHeaders: core.getBooleanInput('skip-all-headers'),
    skipBody: core.getBooleanInput('skip-body'),

    annotate: core.getBooleanInput('annotate'),
    jobSummary: core.getBooleanInput('job-summary'),
    uploadArtifact: core.getBooleanInput('upload-artifact'),
    artifactName: core.getInput('artifact-name') || `bruno-report-${process.env.GITHUB_RUN_ID || 'local'}`,
    failOnFailure: core.getBooleanInput('fail-on-failure'),
  };
}

// ---------------------------------------------------------------------------
// CLI install
// ---------------------------------------------------------------------------

async function installCli(version) {
  core.startGroup(`Installing @usebruno/cli@${version}`);
  await exec.exec('npm', ['install', '-g', `@usebruno/cli@${version}`]);
  // Print the resolved version so logs show what actually ran.
  await exec.exec('bru', ['--version'], { ignoreReturnCode: true });
  core.endGroup();
}

// ---------------------------------------------------------------------------
// Argv construction
// ---------------------------------------------------------------------------

function planReports(reportsDir, reporters) {
  const out = {};
  if (reporters.includes('json')) out.json = path.join(reportsDir, 'bruno-report.json');
  if (reporters.includes('junit')) out.junit = path.join(reportsDir, 'bruno-report.xml');
  if (reporters.includes('html')) out.html = path.join(reportsDir, 'bruno-report.html');
  return out;
}

function buildBruArgs({ inputs, reportPaths, caCertPath, clientCertConfigPath }) {
  const args = ['run'];

  // Setup
  if (inputs.env) args.push('--env', inputs.env);
  if (inputs.globalEnv) args.push('--global-env', inputs.globalEnv);
  if (inputs.workspace) args.push('--workspace-path', path.resolve(process.cwd(), inputs.workspace));
  if (inputs.envFile) args.push('--env-file', path.resolve(process.cwd(), inputs.envFile));
  if (inputs.envVars) {
    for (const line of inputs.envVars.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!trimmed.includes('=')) {
        core.warning(`env-vars: ignoring line without '=' separator: ${trimmed}`);
        continue;
      }
      args.push('--env-var', trimmed);
    }
  }
  if (inputs.sandbox) args.push('--sandbox', inputs.sandbox);
  if (inputs.iterations) args.push('--iteration-count', inputs.iterations);

  // Data-driven runs
  if (inputs.dataFile) {
    const abs = path.resolve(process.cwd(), inputs.dataFile);
    const ext = path.extname(abs).toLowerCase();
    if (ext === '.csv') args.push('--csv-file-path', abs);
    else if (ext === '.json') args.push('--json-file-path', abs);
    else throw new Error(`data-file must be .csv or .json (got "${ext}")`);
  }

  // Request options
  if (inputs.delay) args.push('--delay', inputs.delay);
  if (inputs.testsOnly) args.push('--tests-only');
  if (inputs.bail) args.push('--bail');
  if (inputs.parallel) args.push('--parallel');
  if (inputs.tags) args.push('--tags', inputs.tags);
  if (inputs.excludeTags) args.push('--exclude-tags', inputs.excludeTags);

  // SSL & security
  if (caCertPath) args.push('--cacert', caCertPath);
  if (inputs.ignoreTruststore) args.push('--ignore-truststore');
  if (clientCertConfigPath) args.push('--client-cert-config', clientCertConfigPath);
  if (inputs.insecure) args.push('--insecure');
  if (inputs.disableCookies) args.push('--disable-cookies');
  if (inputs.noproxy) args.push('--noproxy');

  // Reporters
  if (reportPaths.json) args.push('--reporter-json', reportPaths.json);
  if (reportPaths.junit) args.push('--reporter-junit', reportPaths.junit);
  if (reportPaths.html) args.push('--reporter-html', reportPaths.html);

  if (inputs.skipAllHeaders) {
    args.push('--reporter-skip-all-headers');
  } else if (inputs.skipHeaders) {
    // The CLI accepts an array for --reporter-skip-headers. Split on either
    // whitespace or commas so both "Authorization Cookie" and "Authorization,Cookie" work.
    const headers = inputs.skipHeaders.split(/[\s,]+/).filter(Boolean);
    if (headers.length) args.push('--reporter-skip-headers', ...headers);
  }
  if (inputs.skipBody) args.push('--reporter-skip-body');

  return args;
}

// ---------------------------------------------------------------------------
// JSON report parsing
// ---------------------------------------------------------------------------

/**
 * Parse the JSON reporter into a normalized stats object.
 *
 * NOTE: The shape of the JSON reporter is not formally documented in the public
 * Bruno docs as of this writing, so this parser is defensive — it tries several
 * plausible shapes. Once you've run the action once against a real collection,
 * tighten this to the actual schema and remove the fallbacks. The TODO markers
 * below show where to pin things down.
 */
function parseJsonReport(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));

  // TODO(bruno-team): replace these fallbacks with the canonical reporter shape.
  // Currently handles: array root, { results: [] }, { iterations: [{ results: [] }] }.
  const iterations = Array.isArray(raw)
    ? raw
    : Array.isArray(raw.iterations)
    ? raw.iterations
    : [raw];

  const failures = [];
  let passed = 0;
  let failed = 0;
  let total = 0;
  let durationMs = 0;

  for (const iter of iterations) {
    const results = iter.results || iter.requests || iter.runResults || [];
    for (const r of results) {
      total++;
      durationMs += Number(r.responseTime || r.duration || r.responseTimeMs || 0) || 0;

      const tests = r.testResults || r.tests || [];
      const assertions = r.assertionResults || r.assertions || [];
      const failedChecks = [...tests, ...assertions].filter(isCheckFailed);
      const requestError = r.error || r.requestError || r.runtimeError;
      const isFail = failedChecks.length > 0 || !!requestError;

      if (isFail) {
        failed++;
        failures.push({
          name: r.name || r.requestName || r.title || '(unnamed request)',
          file: r.filename || r.file || r.path || r.requestPath,
          requestError: requestError ? stringifyError(requestError) : null,
          checks: failedChecks.map((c) => ({
            description: c.description || c.name || c.title || 'assertion',
            message: c.error || c.message || c.failureMessage || '',
          })),
        });
      } else {
        passed++;
      }
    }
  }

  return { passed, failed, total, durationMs, failures };
}

function isCheckFailed(c) {
  if (!c || typeof c !== 'object') return false;
  if (c.passed === false) return true;
  if (typeof c.status === 'string') {
    const s = c.status.toLowerCase();
    return s === 'fail' || s === 'failed' || s === 'error';
  }
  return false;
}

function stringifyError(e) {
  if (!e) return '';
  if (typeof e === 'string') return e;
  if (e.message) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

function emitAnnotations(failures, collectionAbs) {
  const repoRoot = process.env.GITHUB_WORKSPACE || process.cwd();
  for (const f of failures) {
    const fileForAnnotation = resolveFileForAnnotation(f.file, collectionAbs, repoRoot);
    const title = `Bruno: ${f.name}`;

    if (f.requestError) {
      core.error(`Request error: ${f.requestError}`, {
        title,
        file: fileForAnnotation || undefined,
      });
    }
    for (const c of f.checks) {
      core.error(`${c.description}${c.message ? ` — ${c.message}` : ''}`, {
        title,
        file: fileForAnnotation || undefined,
      });
    }
    if (!f.requestError && f.checks.length === 0) {
      core.error(`Request failed: ${f.name}`, {
        title,
        file: fileForAnnotation || undefined,
      });
    }
  }
}

function resolveFileForAnnotation(reportedFile, collectionAbs, repoRoot) {
  if (!reportedFile) return null;
  // Annotations want a path relative to the repo root.
  let abs = path.isAbsolute(reportedFile)
    ? reportedFile
    : path.resolve(collectionAbs, reportedFile);
  let rel = path.relative(repoRoot, abs);
  // If the relative path escapes the repo, fall back to the original string —
  // it's better than no annotation, even if GitHub won't link it.
  if (rel.startsWith('..')) return reportedFile;
  return rel;
}

// ---------------------------------------------------------------------------
// Job Summary
// ---------------------------------------------------------------------------

async function writeJobSummary(stats, reportPaths, inputs) {
  const summary = core.summary
    .addHeading('Bruno API Test Results', 2)
    .addTable([
      [
        { data: 'Metric', header: true },
        { data: 'Value', header: true },
      ],
      ['Total requests', String(stats.total)],
      ['Passed', String(stats.passed)],
      ['Failed', String(stats.failed)],
      ['Duration', `${stats.durationMs} ms`],
      ['Collection', inputs.collection],
      ['Environment', [inputs.env, inputs.globalEnv].filter(Boolean).join(' / ') || '—'],
      ['Tags', inputs.tags || '—'],
    ]);

  if (stats.total > 0 && stats.failed === 0) {
    summary.addRaw('\n\n**All checks passed.**\n');
  } else if (stats.failed > 0) {
    summary.addRaw(`\n\n**${stats.failed} failure(s) detected.**\n`);
    const lines = stats.failures.slice(0, 25).map((f) => {
      const checks = f.checks.length
        ? f.checks.map((c) => `\`${c.description}\``).join(', ')
        : f.requestError
        ? `request error: ${f.requestError}`
        : 'failed';
      return `- **${f.name}** — ${checks}`;
    });
    summary.addRaw('\n' + lines.join('\n') + '\n');
    if (stats.failures.length > 25) {
      summary.addRaw(`\n_…and ${stats.failures.length - 25} more. See the uploaded artifact for full results._\n`);
    }
  }

  const reportLines = [];
  if (reportPaths.html) reportLines.push(`- HTML: \`${reportPaths.html}\``);
  if (reportPaths.junit) reportLines.push(`- JUnit: \`${reportPaths.junit}\``);
  if (reportPaths.json) reportLines.push(`- JSON: \`${reportPaths.json}\``);
  if (reportLines.length) {
    summary.addRaw('\n\n**Reports**\n\n' + reportLines.join('\n') + '\n');
  }

  await summary.write();
}

// ---------------------------------------------------------------------------
// Artifact upload
// ---------------------------------------------------------------------------

async function uploadReports(name, reportPaths, reportsDir) {
  const files = Object.values(reportPaths).filter((p) => p && fs.existsSync(p));
  if (files.length === 0) {
    core.warning('No report files found to upload.');
    return;
  }
  try {
    const client = new artifact.DefaultArtifactClient();
    const { id, size } = await client.uploadArtifact(name, files, reportsDir);
    core.info(`Uploaded artifact "${name}" (id=${id}, size=${size} bytes)`);
  } catch (err) {
    // Don't fail the whole step just because artifact upload failed.
    core.warning(`Failed to upload artifact: ${err.message || err}`);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function writeIfPresent(dir, filename, content) {
  if (!content) return null;
  const p = path.join(dir, filename);
  fs.writeFileSync(p, content, { mode: 0o600 });
  return p;
}

run();
