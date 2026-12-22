import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, copyFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const hook = resolve('.githooks/pre-commit');
const localVariables = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  .trim()
  .split('\n');

async function fixture(run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'feedtorrent-hook-')));
  const env = { ...process.env };
  for (const name of localVariables) delete env[name];
  const project = join(root, 'project');
  const foreign = join(project, '.runtime/foreign'),
    gitDir = join(project, '.runtime/foreign.git');
  const git = (args, cwd = project, extra = {}) =>
    execFileSync('git', args, {
      cwd,
      env: { ...env, ...extra },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  const put = (file, value) => writeFile(join(project, file), value);
  const called = join(project, '.runtime/make-called');
  try {
    await mkdir(project);
    git(['init', '--quiet', '--template=']);
    await mkdir(join(project, 'dev/scripts'), { recursive: true });
    for (const file of [
      'validate',
      'validation-inputs',
      'validation-impact',
      'validation-results',
      'validation-environment',
      'format-scope',
      'native',
      'test-ports',
    ])
      await copyFile(`dev/scripts/${file}.mjs`, join(project, `dev/scripts/${file}.mjs`));
    await put('dev/scripts/ui.mjs', 'console.log("[chrome] › fixture.spec.ts › sample");\n');
    await put('.gitignore', '/.runtime/\n/dev/node_modules/\n');
    await put('Makefile', 'ALL_NATIVE_SUITES = posts\n');
    await put('source.txt', 'original\n');
    await put('README.md', 'original\n');
    git(['add', '.']);
    const commit = () =>
      git([
        '-c',
        'user.name=FeedTorrent Test',
        '-c',
        'user.email=tests@localhost',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'Fixture',
      ]);
    commit();
    await mkdir(join(project, 'dev/node_modules/playwright'), { recursive: true });
    await put('dev/node_modules/playwright/cli.js', '');
    await mkdir(join(project, 'dev/node_modules/node-datachannel/build/Release'), {
      recursive: true,
    });
    await put('dev/node_modules/node-datachannel/build/Release/node_datachannel.node', '');
    await put(
      'dev/node_modules/playwright/index.js',
      'const browser={executablePath:()=>"/nonexistent"};module.exports={firefox:browser,webkit:browser};',
    );
    await mkdir(join(project, '.runtime/bin'), { recursive: true });
    git(['init', '--quiet', '--template=', '--separate-git-dir=' + gitDir, foreign]);
    await writeFile(join(foreign, 'foreign.txt'), 'foreign\n');
    git(['add', 'foreign.txt'], foreign);
    const fakeMake = join(project, '.runtime/bin/make');
    await writeFile(
      fakeMake,
      `#!${process.execPath}
const assert=require('node:assert/strict'),fs=require('node:fs'),cp=require('node:child_process');
const [target]=process.argv.slice(2);
assert(['check-fmt','check-clippy'].includes(target),'Unexpected target: '+target);
cp.execFileSync('git',['-C','.runtime/foreign','diff','--exit-code'],{stdio:'pipe'});
assert.equal(cp.execFileSync('git',['-C','.runtime/foreign','rev-parse','--absolute-git-dir'],{encoding:'utf8'}).trim(),process.env.EXPECTED_FOREIGN_GIT_DIR);
for(const name of ${JSON.stringify(localVariables)})assert(!Object.hasOwn(process.env,name),'Leaked '+name);
fs.appendFileSync(process.env.HOOK_CALLED,target+'\\n');
if(target==='check-fmt'){
  const paths=JSON.parse(fs.readFileSync(process.env.FEEDTORRENT_FORMAT_FILES,'utf8'));
  if(process.env.EXPECT_FORMAT_FILE)assert(paths.includes(process.env.EXPECT_FORMAT_FILE));
  process.exit(Number(process.env.FORMAT_RESULT||0));
}
if(process.env.MAKE_EDIT)fs.appendFileSync('source.txt',' concurrent edit');
process.exit(Number(process.env.MAKE_RESULT||23));
`,
      { mode: 0o755 },
    );
    const options = (extra) => ({
      cwd: project,
      env: {
        ...env,
        FEEDTORRENT_VALIDATION_MAKE: fakeMake,
        HOOK_CALLED: called,
        EXPECTED_FOREIGN_GIT_DIR: gitDir,
        ...extra,
      },
      encoding: 'utf8',
    });
    const invoke = (extra = {}) => spawnSync('sh', [hook], options(extra));
    const commitWithHook = (extra = {}) =>
      spawnSync(
        'git',
        [
          '-c',
          'core.hooksPath=' + resolve('.githooks'),
          '-c',
          'user.name=FeedTorrent Test',
          '-c',
          'user.email=tests@localhost',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-qm',
          'Hook fixture',
        ],
        options(extra),
      );
    const validate = (flags = [], extra = {}) =>
      spawnSync(process.execPath, ['dev/scripts/validate.mjs', ...flags], options(extra));
    const status = () => validate(['--status']);
    const calls = async () =>
      (
        await readFile(called, 'utf8').catch((error) => {
          if (error.code === 'ENOENT') return '';
          throw error;
        })
      )
        .split('\n')
        .filter(Boolean).length;
    await run({
      project,
      foreign,
      git,
      put,
      commit,
      commitWithHook,
      invoke,
      validate,
      status,
      calls,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('the hook honors the selected index and checks staged bytes', async () => {
  await fixture(async ({ project, git, put, invoke, validate, calls }) => {
    await put('README.md', 'documentation\n');
    const development = validate([], {
      PATH: join(project, '.runtime', 'development-bin') + ':' + process.env.PATH,
      TERM_PROGRAM: 'fixture-terminal',
      RUST_LOG: 'debug',
    });
    assert.equal(development.status, 0, development.stderr);
    assert.match(development.stdout, /1 passed/);
    await copyFile(join(project, '.git/index'), join(project, '.runtime/index'));
    const extra = { GIT_INDEX_FILE: '.runtime/index', GIT_DIR: '.git', GIT_WORK_TREE: '.' };
    git(['add', 'README.md'], project, extra);
    const valid = invoke(extra);
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /1 reused/);
    const wrong = invoke();
    assert.equal(wrong.status, 1, wrong.stderr);
    assert.match(wrong.stderr, /unstaged changes/);
    assert.equal(await calls(), 0);
  });
});

test('a real commit validates a submodule without borrowing the selected index', async () => {
  await fixture(async ({ project, foreign, git, put, commit, commitWithHook, invoke, calls }) => {
    git(
      [
        '-c',
        'user.name=FeedTorrent Test',
        '-c',
        'user.email=tests@localhost',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'Submodule fixture',
      ],
      foreign,
    );
    git([
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      foreign,
      'vendor/dependency',
    ]);
    commit();

    await put('README.md', 'documentation\n');
    await copyFile(join(project, '.git/index'), join(project, '.runtime/index'));
    const alternate = { GIT_INDEX_FILE: '.runtime/index' };
    git(['add', 'README.md'], project, alternate);
    const valid = commitWithHook(alternate);
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(git(['show', 'HEAD:README.md']), /documentation/);

    await put('README.md', 'documentation with the default index\n');
    git(['add', 'README.md']);
    const standard = commitWithHook();
    assert.equal(standard.status, 0, standard.stderr);

    await put('vendor/dependency/new.txt', 'dirty submodule\n');
    const dirty = invoke();
    assert.equal(dirty.status, 1, dirty.stderr);
    assert.match(dirty.stderr, /unstaged changes|submodule has local changes/);
    assert.equal(await calls(), 0);
  });
});

test('hidden index entries and new sources block the hook', async () => {
  await fixture(async ({ git, put, invoke, calls }) => {
    git(['update-index', '--assume-unchanged', 'source.txt']);
    await put('source.txt', 'changed\n');
    const hidden = invoke();
    assert.equal(hidden.status, 1);
    assert.match(hidden.stderr, /hidden from working tree checks/);
    git(['update-index', '--no-assume-unchanged', 'source.txt']);
    await put('source.txt', 'original\n');
    await put('new.txt', 'untracked\n');
    const untracked = invoke();
    assert.equal(untracked.status, 1);
    assert.match(untracked.stderr, /untracked source/);
    assert.equal(await calls(), 0);
  });
});

test('a passed check survives later failure and is invalidated when its inputs change', async () => {
  await fixture(async ({ git, put, invoke, status, calls }) => {
    await put('source.txt', 'modified\n');
    git(['add', 'source.txt']);
    const first = invoke({ MAKE_RESULT: '0' });
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /check-web failed/, 'stub rejects the next check');
    assert.equal(await calls(), 2);
    const second = status();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /check-fmt: 1 current, 0 pending/);
    assert.match(second.stdout, /check-clippy: 1 current, 0 pending/);
    await put('source.txt', 'modified again\n');
    git(['add', 'source.txt']);
    assert.match(status().stdout, /check-fmt: 1 current, 0 pending/);
    assert.match(status().stdout, /check-clippy: 0 current, 1 pending/);
    const edited = invoke({ MAKE_RESULT: '0', MAKE_EDIT: '1' });
    assert.equal(edited.status, 1);
    assert.match(edited.stderr, /unstaged changes|inputs changed/);
  });
});

test('a spec changed in the alternate index invalidates format before UI collection', async () => {
  await fixture(async ({ project, git, put, invoke, calls }) => {
    await put('.prettierrc.json', '{}\n');
    git(['add', '.prettierrc.json']);
    assert.match(invoke().stdout, /1 passed/);
    assert.match(invoke().stdout, /1 reused/);

    await copyFile(join(project, '.git/index'), join(project, '.runtime/index'));
    const extra = { GIT_INDEX_FILE: '.runtime/index' };
    await mkdir(join(project, 'dev/tests'));
    const spec = 'dev/tests/fixture.spec.ts';
    await put(spec, 'export   const value=1\n');
    git(['add', spec], project, extra);
    const index = await readFile(join(project, '.runtime/index'));
    const failed = invoke({ ...extra, FORMAT_RESULT: '7', EXPECT_FORMAT_FILE: spec });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /check-fmt: 0 current, 1 pending/);
    assert.match(failed.stderr, /check-fmt failed \(7\)/);
    assert.doesNotMatch(failed.stdout, /check-web|test-deps/);
    assert.equal(await readFile(join(project, spec), 'utf8'), 'export   const value=1\n');
    assert.deepEqual(await readFile(join(project, '.runtime/index')), index);
    assert.equal(await calls(), 2);
  });
});

test('failed checks propagate and completed results expire on a new HEAD', async () => {
  await fixture(async ({ git, put, commit, invoke, calls }) => {
    await put('source.txt', 'new source\n');
    git(['add', 'source.txt']);
    const failed = invoke();
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /check-clippy failed/);
    assert.equal(await calls(), 2);
    await put('source.txt', 'original\n');
    git(['add', 'source.txt']);
    await put('README.md', 'new docs\n');
    git(['add', 'README.md']);
    assert.match(invoke().stdout, /1 passed/);
    assert.match(invoke().stdout, /1 reused/);
    commit();
    await put('README.md', 'new docs again\n');
    git(['add', 'README.md']);
    assert.match(invoke().stdout, /0 reused, 1 passed/);
  });
});
