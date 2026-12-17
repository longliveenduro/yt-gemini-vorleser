'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  BOT_NAME,
  BOT_EMAIL,
  compareVersions,
  syncVersionFiles,
  prepare,
  publish,
} = require('../scripts/sync-version.js');
const { ReleaseError } = require('../scripts/release.js');

const ROOT = path.resolve(__dirname, '..');

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function makeTempDir(prefix = 'ytgr-sync-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSampleFiles(dir, version = '1.2.1', lockVersion = version) {
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    `${JSON.stringify({ manifest_version: 3, name: 'Test', version }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'yt-gemini-vorleser', version, private: true }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    `${JSON.stringify(
      {
        name: 'yt-gemini-vorleser',
        version: lockVersion,
        lockfileVersion: 3,
        packages: {
          '': { name: 'yt-gemini-vorleser', version: lockVersion },
          'node_modules/jsdom': { version: '26.1.0' },
        },
      },
      null,
      2,
    )}\n`,
  );
}

/** Legt ein Bare-Remote + geklontes Arbeitsverzeichnis mit Initial-Commit auf `main` an. */
function setupGitRepo(initialVersion = '1.2.1', lockVersion = initialVersion) {
  const base = makeTempDir('ytgr-git-');
  const remote = path.join(base, 'remote.git');
  const work = path.join(base, 'work');
  const clone2 = path.join(base, 'clone2');

  fs.mkdirSync(remote);
  runGit(remote, ['init', '--bare', '-b', 'main']);
  runGit(base, ['clone', remote, work]);
  runGit(work, ['config', 'user.name', 'Test User']);
  runGit(work, ['config', 'user.email', 'test@example.com']);

  writeSampleFiles(work, initialVersion, lockVersion);
  fs.writeFileSync(path.join(work, '.gitignore'), 'dist/\n');
  runGit(work, ['add', '.']);
  runGit(work, ['commit', '-m', 'init']);
  runGit(work, ['push', '-u', 'origin', 'main']);

  return {
    base,
    remote,
    work,
    clone2,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('compareVersions vergleicht Semver-Versionen numerisch', () => {
  assert.equal(compareVersions('1.2.2', '1.2.2'), 0);
  assert.equal(compareVersions('1.2.10', '1.2.2'), 1);
  assert.equal(compareVersions('1.2.2', '1.10.0'), -1);
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1);
});

test('syncVersionFiles aktualisiert manifest.json, package.json und package-lock.json ohne Abhängigkeiten zu ändern', () => {
  const dir = makeTempDir();
  try {
    writeSampleFiles(dir, '1.2.1', '1.2.0');
    const res = syncVersionFiles(dir, '1.2.3');
    assert.deepEqual(res, { version: '1.2.3', changed: ['manifest.json', 'package.json', 'package-lock.json'] });

    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version, '1.2.3');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '1.2.3');
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, '1.2.3');
    assert.equal(lock.packages[''].version, '1.2.3');
    assert.equal(lock.packages['node_modules/jsdom'].version, '26.1.0');
    assert.ok(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').endsWith('\n'));

    const again = syncVersionFiles(dir, '1.2.3');
    assert.deepEqual(again, { version: '1.2.3', changed: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncVersionFiles lehnt ungültige Versionen ab', () => {
  const dir = makeTempDir();
  try {
    writeSampleFiles(dir);
    for (const bad of ['v1.2.3', '1.2', '1.2.3-rc1', '', null]) {
      assert.throws(() => syncVersionFiles(dir, bad), ReleaseError);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E: vorhandener Lightweight-Tag auf main → prepare aktualisiert Dateien, publish committet auf main und verschiebt Tag', () => {
  const repo = setupGitRepo('1.2.1', '1.2.0');
  try {
    runGit(repo.work, ['tag', '1.2.2']);
    runGit(repo.work, ['push', 'origin', 'refs/tags/1.2.2']);
    runGit(repo.work, ['checkout', '--detach', 'refs/tags/1.2.2']);

    const logs = [];
    const prep = prepare({ root: repo.work, tag: '1.2.2', eventName: 'push', log: (l) => logs.push(l) });
    assert.equal(prep.updated, true);
    assert.deepEqual(prep.changed, ['manifest.json', 'package.json', 'package-lock.json']);

    const pub = publish({ root: repo.work, tag: '1.2.2', log: (l) => logs.push(l) });
    assert.equal(pub.committed, true);
    assert.equal(pub.tagAction, 'moved');

    const remoteMain = runGit(repo.remote, ['rev-parse', 'refs/heads/main']);
    const remoteTag = runGit(repo.remote, ['rev-parse', 'refs/tags/1.2.2^{commit}']);
    assert.equal(remoteMain, pub.sha);
    assert.equal(remoteTag, pub.sha);
    assert.equal(runGit(repo.remote, ['log', '-1', '--format=%an <%ae>', 'refs/heads/main']), `${BOT_NAME} <${BOT_EMAIL}>`);
    assert.equal(runGit(repo.remote, ['log', '-1', '--format=%s', 'refs/heads/main']), 'chore: Version auf 1.2.2 erhöhen');
    assert.equal(JSON.parse(runGit(repo.remote, ['show', '1.2.2:manifest.json'])).version, '1.2.2');
    assert.equal(JSON.parse(runGit(repo.remote, ['show', '1.2.2:package.json'])).version, '1.2.2');
    assert.equal(JSON.parse(runGit(repo.remote, ['show', '1.2.2:package-lock.json'])).packages[''].version, '1.2.2');
  } finally {
    repo.cleanup();
  }
});

test('E2E: vorhandener annotierter Tag auf main bleibt beim Verschieben annotiert und behält seine Nachricht', () => {
  const repo = setupGitRepo('1.2.1');
  try {
    runGit(repo.work, ['tag', '-a', 'v1.2.2', '-m', 'Release v1.2.2 Notiz']);
    runGit(repo.work, ['push', 'origin', 'refs/tags/v1.2.2']);
    runGit(repo.work, ['checkout', '--detach', 'refs/tags/v1.2.2']);

    prepare({ root: repo.work, tag: 'v1.2.2', eventName: 'push', log() {} });
    const pub = publish({ root: repo.work, tag: 'v1.2.2', log() {} });
    assert.equal(pub.tagAction, 'moved');

    assert.equal(runGit(repo.remote, ['for-each-ref', '--format=%(objecttype)', 'refs/tags/v1.2.2']), 'tag');
    assert.equal(runGit(repo.remote, ['for-each-ref', '--format=%(contents:subject)', 'refs/tags/v1.2.2']), 'Release v1.2.2 Notiz');
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/tags/v1.2.2^{commit}']), pub.sha);
  } finally {
    repo.cleanup();
  }
});

test('E2E: zweiter Lauf (release nach push) holt den verschobenen Tag ab und arbeitet ohne Doppel-Commit weiter', () => {
  const repo = setupGitRepo('1.2.1');
  try {
    const initialSha = runGit(repo.work, ['rev-parse', 'HEAD']);
    runGit(repo.work, ['tag', '1.2.2']);
    runGit(repo.work, ['push', 'origin', 'refs/tags/1.2.2']);

    // Zweiten Klon auf altem Stand vorbereiten (simuliert bereits ausgecheckten Queue-Lauf).
    runGit(repo.base, ['clone', repo.remote, repo.clone2]);
    runGit(repo.clone2, ['checkout', '--detach', initialSha]);

    // Erster Lauf (push) aktualisiert main und verschiebt Tag 1.2.2.
    runGit(repo.work, ['checkout', '--detach', 'refs/tags/1.2.2']);
    prepare({ root: repo.work, tag: '1.2.2', eventName: 'push', log() {} });
    const firstPub = publish({ root: repo.work, tag: '1.2.2', log() {} });
    assert.equal(firstPub.committed, true);

    // Zweiter Lauf (release) auf dem zunächst alten Checkout von clone2:
    const prep2 = prepare({ root: repo.clone2, tag: '1.2.2', eventName: 'release', log() {} });
    assert.equal(prep2.updated, false);
    assert.equal(prep2.reason, 'already-current');
    assert.equal(runGit(repo.clone2, ['rev-parse', 'HEAD']), firstPub.sha);

    const pub2 = publish({ root: repo.clone2, tag: '1.2.2', log() {} });
    assert.equal(pub2.committed, false);
    assert.equal(pub2.tagAction, 'none');
  } finally {
    repo.cleanup();
  }
});

test('E2E: workflow_dispatch mit neuem Tag committet auf main und legt den Tag ohne Force-Push an', () => {
  const repo = setupGitRepo('1.2.2');
  try {
    const prep = prepare({ root: repo.work, tag: 'v1.2.3', eventName: 'workflow_dispatch', log() {} });
    assert.equal(prep.updated, true);

    const pub = publish({ root: repo.work, tag: 'v1.2.3', log() {} });
    assert.equal(pub.committed, true);
    assert.equal(pub.tagAction, 'created');
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/heads/main']), pub.sha);
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/tags/v1.2.3^{commit}']), pub.sha);
    assert.equal(JSON.parse(runGit(repo.remote, ['show', 'v1.2.3:manifest.json'])).version, '1.2.3');
  } finally {
    repo.cleanup();
  }
});

test('E2E: workflow_dispatch ohne Versionsänderung setzt den Tag direkt ohne leeren Commit', () => {
  const repo = setupGitRepo('1.2.3');
  try {
    const beforeSha = runGit(repo.work, ['rev-parse', 'HEAD']);
    const prep = prepare({ root: repo.work, tag: '1.2.3', eventName: 'workflow_dispatch', log() {} });
    assert.equal(prep.updated, false);
    assert.equal(prep.reason, 'already-current');

    const pub = publish({ root: repo.work, tag: '1.2.3', log() {} });
    assert.equal(pub.committed, false);
    assert.equal(pub.tagAction, 'created');
    assert.equal(pub.sha, beforeSha);
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/tags/1.2.3^{commit}']), beforeSha);
  } finally {
    repo.cleanup();
  }
});

test('E2E: workflow_dispatch bricht bei Versions-Downgrade auf main mit ReleaseError ab', () => {
  const repo = setupGitRepo('1.2.5');
  try {
    assert.throws(
      () => prepare({ root: repo.work, tag: '1.2.4', eventName: 'workflow_dispatch', log() {} }),
      (e) => e instanceof ReleaseError && /Downgrade/.test(e.message),
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo.work, 'manifest.json'), 'utf8')).version, '1.2.5');
  } finally {
    repo.cleanup();
  }
});

test('E2E: alter Tag, der nicht auf main zeigt, lässt main und Tag unberührt', () => {
  const repo = setupGitRepo('1.2.0');
  try {
    runGit(repo.work, ['tag', '1.2.0']);
    runGit(repo.work, ['push', 'origin', 'refs/tags/1.2.0']);

    writeSampleFiles(repo.work, '1.2.2');
    runGit(repo.work, ['add', '.']);
    runGit(repo.work, ['commit', '-m', 'chore: Version auf 1.2.2 erhöhen']);
    runGit(repo.work, ['push', 'origin', 'main']);

    const mainBefore = runGit(repo.remote, ['rev-parse', 'refs/heads/main']);
    const tagBefore = runGit(repo.remote, ['rev-parse', 'refs/tags/1.2.0^{commit}']);

    const prep = prepare({ root: repo.work, tag: '1.2.0', eventName: 'workflow_dispatch', log() {} });
    assert.equal(prep.updated, false);
    assert.equal(prep.reason, 'tag-not-on-default-branch');

    const pub = publish({ root: repo.work, tag: '1.2.0', log() {} });
    assert.equal(pub.committed, false);
    assert.equal(pub.tagAction, 'skipped');
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/heads/main']), mainBefore);
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/tags/1.2.0^{commit}']), tagBefore);
  } finally {
    repo.cleanup();
  }
});

test('E2E: konkurrierender Push auf main rollt lokalen Commit zurück (dist/ bleibt) und warnt bei bestehendem Tag', () => {
  const repo = setupGitRepo('1.2.1');
  try {
    runGit(repo.work, ['tag', '1.2.2']);
    runGit(repo.work, ['push', 'origin', 'refs/tags/1.2.2']);
    runGit(repo.work, ['checkout', '--detach', 'refs/tags/1.2.2']);

    prepare({ root: repo.work, tag: '1.2.2', eventName: 'push', log() {} });

    // Simuliere ZIP-Build-Artefakt in dist/ (gitignored) und konkurrierenden Push in clone2.
    fs.mkdirSync(path.join(repo.work, 'dist'));
    fs.writeFileSync(path.join(repo.work, 'dist', 'yt-gemini-vorleser-1.2.2.zip'), 'PK');
    runGit(repo.base, ['clone', repo.remote, repo.clone2]);
    runGit(repo.clone2, ['config', 'user.name', 'Other']);
    runGit(repo.clone2, ['config', 'user.email', 'other@example.com']);
    fs.writeFileSync(path.join(repo.clone2, 'README.md'), 'parallel\n');
    runGit(repo.clone2, ['add', 'README.md']);
    runGit(repo.clone2, ['commit', '-m', 'parallel commit']);
    runGit(repo.clone2, ['push', 'origin', 'main']);

    const logs = [];
    const pub = publish({ root: repo.work, tag: '1.2.2', log: (l) => logs.push(l) });
    assert.equal(pub.committed, false);
    assert.equal(pub.tagAction, 'push-failed');
    assert.ok(logs.some((l) => l.startsWith('::warning::') && /nicht auf main gepusht/.test(l)));
    assert.ok(fs.existsSync(path.join(repo.work, 'dist', 'yt-gemini-vorleser-1.2.2.zip')));
  } finally {
    repo.cleanup();
  }
});

test('E2E: konkurrierender Push bei workflow_dispatch mit neuem Tag bricht mit ReleaseError ab', () => {
  const repo = setupGitRepo('1.2.2');
  try {
    prepare({ root: repo.work, tag: '1.2.3', eventName: 'workflow_dispatch', log() {} });
    runGit(repo.base, ['clone', repo.remote, repo.clone2]);
    runGit(repo.clone2, ['config', 'user.name', 'Other']);
    runGit(repo.clone2, ['config', 'user.email', 'other@example.com']);
    fs.writeFileSync(path.join(repo.clone2, 'README.md'), 'parallel\n');
    runGit(repo.clone2, ['add', 'README.md']);
    runGit(repo.clone2, ['commit', '-m', 'parallel commit']);
    runGit(repo.clone2, ['push', 'origin', 'main']);

    assert.throws(
      () => publish({ root: repo.work, tag: '1.2.3', log() {} }),
      (e) => e instanceof ReleaseError && /Actions → Release → Run workflow/.test(e.message),
    );
  } finally {
    repo.cleanup();
  }
});

test('E2E: abgelehntes Tag-Verschieben (z. B. geschützte Tags) behält Commit auf main und warnt', () => {
  const repo = setupGitRepo('1.2.1');
  try {
    runGit(repo.work, ['tag', '1.2.2']);
    runGit(repo.work, ['push', 'origin', 'refs/tags/1.2.2']);
    const oldTagSha = runGit(repo.work, ['rev-parse', 'refs/tags/1.2.2^{commit}']);
    runGit(repo.work, ['checkout', '--detach', 'refs/tags/1.2.2']);

    const hookPath = path.join(repo.remote, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\nwhile read oldrev newrev refname; do\n  case "$refname" in\n    refs/tags/*) echo "protected tag" >&2; exit 1 ;;\n  esac\ndone\n',
    );
    fs.chmodSync(hookPath, 0o755);

    prepare({ root: repo.work, tag: '1.2.2', eventName: 'push', log() {} });
    const logs = [];
    const pub = publish({ root: repo.work, tag: '1.2.2', log: (l) => logs.push(l) });
    assert.equal(pub.committed, true);
    assert.equal(pub.tagAction, 'move-failed');
    assert.ok(logs.some((l) => l.startsWith('::warning::') && /Tag 1\.2\.2 konnte nicht verschoben werden/.test(l)));
    assert.equal(runGit(repo.work, ['rev-parse', 'refs/tags/1.2.2^{commit}']), oldTagSha);
    assert.equal(runGit(repo.remote, ['rev-parse', 'refs/heads/main']), pub.sha);
  } finally {
    repo.cleanup();
  }
});

test('publish schreibt bei Änderungen eine Zusammenfassung in GITHUB_STEP_SUMMARY', () => {
  const repo = setupGitRepo('1.2.2');
  try {
    const summaryPath = path.join(repo.base, 'summary.md');
    prepare({ root: repo.work, tag: '1.2.3', eventName: 'workflow_dispatch', log() {} });
    publish({ root: repo.work, tag: '1.2.3', log() {}, stepSummaryPath: summaryPath });
    const text = fs.readFileSync(summaryPath, 'utf8');
    assert.match(text, /### Version 1\.2\.3 \(1\.2\.3\)/);
    assert.match(text, /Versions-Commit/);
    assert.match(text, /Tag `1\.2\.3`.*erstellt/);
  } finally {
    repo.cleanup();
  }
});

test('Kommandozeile: Fehler erscheinen als GitHub-Annotation „::error::“ mit Exit-Code 1', () => {
  const missing = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-version.js'), '--prepare'], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^::error::RELEASE_TAG muss gesetzt sein/);

  const badTag = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-version.js'), '--prepare'], {
    env: { PATH: process.env.PATH, RELEASE_TAG: 'ungueltig' },
    encoding: 'utf8',
  });
  assert.equal(badTag.status, 1);
  assert.match(badTag.stderr, /^::error::Ungültiger Tag/);
});
