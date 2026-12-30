// Lists and upgrades the stacks of the Unraid Compose Manager plugin. Nothing else can be run through this file.
import { spawn } from 'node:child_process';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const JOB_TIMEOUT_MS = 30 * 60_000;
const LIST_TIMEOUT_MS = 20_000;
const LOG_CHARS = 4_000;
const REGISTRY_TIMEOUT_MS = 30_000;
const UPDATE_CHECK_MS = 6 * 60 * 60_000;
const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const STOPPED_STATES = new Set(['exited', 'created', 'dead']);

const readTrimmed = (path) => readFile(path, 'utf8').then((s) => s.trim(), () => '');
const readable = (path) => access(path).then(() => true, () => false);

/** Same rule as sanitizeStr() in the plugin, which decides the compose project name. */
const projectName = (name) => name.replace(/[. -]/g, '_').toLowerCase();

function run(args, { timeout, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      stdout += d;
      onOutput?.(d);
    });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr = (stderr + d).slice(-LOG_CHARS);
      onOutput?.(d);
    });
    child.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('The docker command is missing in the relay container') : e));
    child.on('close', (code, signal) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(signal ? 'docker took too long and was stopped' : stderr.trim().split('\n').pop() || `docker exited with code ${code}`));
    });
  });
}

async function ownContainerId() {
  const mounts = await readTrimmed('/proc/self/mountinfo');
  return mounts.match(/\/containers\/([0-9a-f]{64})\//)?.[1] ?? null;
}

async function listContainers() {
  const out = await run(['ps', '-a', '--no-trunc', '--filter', `label=${PROJECT}`, '--format', `{{.ID}}\t{{.State}}\t{{.Label "${PROJECT}"}}\t{{.Label "${SERVICE}"}}`], { timeout: LIST_TIMEOUT_MS });
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, state, project, service] = line.split('\t');
      return { id, state, project, service };
    });
}

/** Reads one plugin folder the way the plugin does: compose files, override and env file. */
async function readStack(root, folder) {
  const base = join(root, folder);
  const indirect = await readTrimmed(join(base, 'indirect'));
  const files = [];
  let problem = null;
  if (indirect) {
    const names = await readdir(indirect).catch(() => null);
    if (!names) problem = `The relay cannot read ${indirect}. Map that folder into the relay container under the same path.`;
    const isOverride = (n) => Number(n.includes('override'));
    files.push(
      ...(names ?? [])
        .filter((n) => /compose.*\.yml$/.test(n))
        .sort((a, b) => isOverride(a) - isOverride(b) || a.localeCompare(b))
        .map((n) => join(indirect, n)),
    );
    if (names && !files.length) problem = `No compose file in ${indirect}.`;
  } else if (await readable(join(base, 'docker-compose.yml'))) {
    files.push(join(base, 'docker-compose.yml'));
  } else {
    return null;
  }
  const override = join(base, 'docker-compose.override.yml');
  if (await readable(override)) files.push(override);

  const envFile = await readTrimmed(join(base, 'envpath'));
  if (envFile && !(await readable(envFile))) problem ??= `The relay cannot read ${envFile}. Map its folder into the relay container under the same path.`;

  const name = (await readTrimmed(join(base, 'name'))) || folder;
  return { id: folder, name, project: projectName(name), files, envFile, hasProfiles: await readable(join(base, 'profiles')), problem };
}

/** Adds the image reference each container was created from and the registry digests of the image it runs. */
async function withImages(containers) {
  if (!containers.length) return [];
  const out = await run(['inspect', '--format', '{{.Id}}\t{{.Config.Image}}\t{{.Image}}', ...containers.map((c) => c.id)], { timeout: LIST_TIMEOUT_MS });
  const details = new Map(out.split('\n').filter(Boolean).map((line) => [line.split('\t')[0], line.split('\t').slice(1)]));
  const digests = new Map();
  await Promise.all(
    [...new Set([...details.values()].map(([, image]) => image))].map(async (image) => {
      const json = await run(['image', 'inspect', '--format', '{{json .RepoDigests}}', image], { timeout: LIST_TIMEOUT_MS }).catch(() => '[]');
      digests.set(image, (JSON.parse(json) ?? []).map((d) => d.split('@')[1]));
    }),
  );
  return containers.map((c) => {
    const [ref, image] = details.get(c.id) ?? [];
    return { ...c, ref, digests: digests.get(image) ?? [] };
  });
}

const composeArgs = (stack, profiles = []) => [
  'compose',
  ...(stack.envFile ? ['--env-file', stack.envFile] : []),
  ...stack.files.flatMap((f) => ['-f', f]),
  ...profiles.flatMap((p) => ['--profile', p]),
  '-p',
  stack.project,
];

/** Profiles whose services exist right now, so the upgrade covers what the user started and nothing more. */
async function activeProfiles(stack, containers) {
  if (!stack.hasProfiles) return [];
  const config = JSON.parse(await run([...composeArgs(stack, ['*']), 'config', '--format', 'json'], { timeout: LIST_TIMEOUT_MS }));
  const started = new Set(containers.map((c) => c.service));
  return [...new Set(Object.entries(config.services ?? {}).flatMap(([service, s]) => (started.has(service) ? (s.profiles ?? []) : [])))];
}

const imageIds = async (project) => {
  const ids = (await listContainers()).filter((c) => c.project === project).map((c) => c.id);
  return ids.length ? [...new Set((await run(['inspect', '--format', '{{.Image}}', ...ids], { timeout: LIST_TIMEOUT_MS })).split('\n').filter(Boolean))] : [];
};

export function createStacks({ enabled, root, log }) {
  const jobs = new Map();
  // Image reference -> digest the registry serves for it now, or null when it could not be read.
  const remoteDigests = new Map();
  let checkedAt = 0;
  let checking = false;
  let busy = null;

  async function scan() {
    if (!(await stat(root).catch(() => null))?.isDirectory()) {
      throw new Error(`The relay cannot find ${root}. Map the Compose Manager folder into the relay container under the same path.`);
    }
    const [folders, containers, own] = await Promise.all([readdir(root, { withFileTypes: true }), listContainers(), ownContainerId()]);
    const stacks = await Promise.all(folders.filter((f) => f.isDirectory()).map((f) => readStack(root, f.name)));
    return stacks.filter(Boolean).map((stack) => {
      const mine = containers.filter((c) => c.project === stack.project);
      const problem = own && mine.some((c) => c.id === own) ? 'Tower Relay runs in this stack, so it cannot upgrade it. Use the Unraid web UI.' : stack.problem;
      return { ...stack, containers: mine, problem };
    });
  }

  // Unraid only refreshes update info for containers made from its own templates, so stacks are checked here.
  async function checkRegistry(containers) {
    // References pinned to a digest never change, and images without a digest were built locally.
    const refs = new Set(containers.filter((c) => c.ref && !c.ref.includes('@') && c.digests.length).map((c) => c.ref));
    for (const ref of refs) {
      const digest = await run(['buildx', 'imagetools', 'inspect', '--format', '{{.Manifest.Digest}}', ref], { timeout: REGISTRY_TIMEOUT_MS }).then(
        (out) => out.trim(),
        (e) => {
          log(`Could not check ${ref} for updates:`, e.message);
          return null;
        },
      );
      remoteDigests.set(ref, digest);
    }
  }

  function checkAll(containers) {
    if (checking || Date.now() - checkedAt < UPDATE_CHECK_MS) return;
    checking = true;
    checkRegistry(containers)
      .then(() => {
        checkedAt = Date.now();
      })
      .catch((e) => log('Update check failed:', e.message))
      .finally(() => {
        checking = false;
      });
  }

  /** IDs of containers with a newer image in the registry, or null while nothing is known about the stack. */
  function updatesFor(containers) {
    const known = containers.filter((c) => c.ref?.includes('@') || !c.digests.length || remoteDigests.get(c.ref));
    if (known.length < containers.length && !checkedAt) return null;
    return known.filter((c) => c.digests.length && remoteDigests.has(c.ref) && !c.digests.includes(remoteDigests.get(c.ref))).map((c) => c.id);
  }

  async function upgrade(stack, job) {
    const onOutput = (text) => {
      job.log = (job.log + text).slice(-LOG_CHARS);
    };
    try {
      const args = composeArgs(stack, await activeProfiles(stack, stack.containers));
      const before = await imageIds(stack.project);
      await run([...args, 'pull', '--ignore-buildable'], { timeout: JOB_TIMEOUT_MS, onOutput });
      job.step = 'recreate';
      // A stack the user stopped is recreated on the new images but not started.
      const stopped = stack.containers.every((c) => STOPPED_STATES.has(c.state));
      await run([...args, 'up', stopped ? '--no-start' : '-d', '--build'], { timeout: JOB_TIMEOUT_MS, onOutput });
      const after = new Set(await imageIds(stack.project));
      // docker refuses to remove an image another container still uses, which is what we want.
      for (const id of before) if (!after.has(id)) await run(['rmi', id], { timeout: LIST_TIMEOUT_MS }).catch(() => {});
      await checkRegistry(await withImages((await listContainers()).filter((c) => c.project === stack.project)));
      job.changed = [...after].some((id) => !before.includes(id));
      job.state = 'done';
      log(`Upgraded stack "${stack.name}"`);
    } catch (e) {
      job.state = 'failed';
      job.error = e.message;
      log(`Upgrade of stack "${stack.name}" failed during ${job.step}:`, e.message);
    } finally {
      job.finishedAt = new Date().toISOString();
      busy = null;
    }
  }

  return {
    async list() {
      if (!enabled) return { ok: true, enabled: false, problem: null, stacks: [] };
      let stacks;
      try {
        stacks = await scan();
        const containers = await withImages(stacks.flatMap((s) => s.containers));
        checkAll(containers);
        const byId = new Map(containers.map((c) => [c.id, c]));
        stacks = stacks.map((s) => ({ ...s, updates: updatesFor(s.containers.map((c) => byId.get(c.id))) }));
      } catch (e) {
        return { ok: true, enabled: true, problem: e.message, stacks: [] };
      }
      return {
        ok: true,
        enabled: true,
        problem: null,
        stacks: stacks.map(({ id, name, project, problem, containers, updates }) => ({ id, name, project, problem, containers: containers.length, updates, job: jobs.get(id) ?? null })),
      };
    },

    /** Starts an upgrade and returns at once; progress is read through list(). */
    async start(id) {
      if (!enabled) return [403, { ok: false, error: 'Stack upgrades are turned off in Tower Relay' }];
      if (busy) return [409, { ok: false, error: `${busy} is being upgraded. Try again when it is done.` }];
      busy = 'Another stack';
      try {
        const stack = (await scan()).find((s) => s.id === id);
        const refusal = !stack ? [404, 'Stack not found'] : stack.problem ? [409, stack.problem] : !stack.containers.length ? [409, 'This stack has no containers. Start it once in the Unraid web UI.'] : null;
        if (refusal) {
          busy = null;
          return [refusal[0], { ok: false, error: refusal[1] }];
        }
        const job = { state: 'running', step: 'pull', changed: false, error: null, log: '', startedAt: new Date().toISOString(), finishedAt: null };
        jobs.set(id, job);
        busy = stack.name;
        log(`Upgrading stack "${stack.name}"`);
        upgrade(stack, job);
        return [202, { ok: true }];
      } catch (e) {
        busy = null;
        throw e;
      }
    },
  };
}
