import { docker, dockerError, instanceId, remoteEngine } from "./engine.js";

/**
 * Networks of app containers. Containers on one Docker network reach each other by name and on
 * any port, so every owner (a team, an account, or the server itself for projects of the root key)
 * has a network of its own. Only what forwards visitors is on all of them: the proxy container of
 * a Compose install, or Caddy on a remote server. A host install uses published loopback ports.
 */

/** All apps used to share this network. Containers from then stay on it until redeployed. */
export const SHARED_NETWORK = "runix-apps";

export type Owner = { team_id?: string | null; user_id: string | null };

export const ownerKey = (owner: Owner) => owner.team_id ?? owner.user_id ?? "server";

export function ownerNetwork(owner: Owner) {
  // A query that forgot the columns must not put an app on the wrong network.
  if (owner.user_id === undefined) throw new Error("Missing project owner");
  // The name sorts after the shared network's: Docker takes a container's default route from the
  // first name, and connecting the proxy to one more network must not move it.
  return `${SHARED_NETWORK}-${instanceId().slice(0, 8)}-${ownerKey(owner)}`;
}

const networkLabels = () => ["label=runix.system=network", "label=runix.instance=" + instanceId()];

/** The networks of this installation on the current engine, with their owner's key. */
export async function appNetworks() {
  const { stdout } = await docker(["network", "ls", ...networkLabels().flatMap(label => ["--filter", label]),
    "--format", '{{.Name}} {{.Label "runix.owner"}}']);
  return stdout.split("\n").map(line => line.trim().split(" ")).filter(([name, owner]) => name && owner)
    .map(([name, owner]) => ({ name, owner }));
}

export async function connectNetwork(network: string, container: string, alias?: string) {
  try {
    await docker(["network", "connect", ...(alias ? ["--alias", alias] : []), network, container]);
  } catch (error) {
    if (!/already exists in network/i.test(dockerError(error))) throw error;
  }
}

/** The running container that forwards visitors to apps, or null when the host does that itself. */
export async function proxyContainer() {
  const remote = remoteEngine.getStore();
  if (remote) return remote.proxy;
  const project = process.env.RUNIX_COMPOSE_PROJECT;
  if (process.env.RUNIX_APP_NETWORK !== "direct" || !project) return null;
  const { stdout } = await docker(["ps", "-q", "--filter", "label=com.docker.compose.project=" + project,
    "--filter", "label=com.docker.compose.service=proxy"]);
  return stdout.trim().split("\n")[0] || null;
}

async function createNetwork(name: string, labels: string[]) {
  const driver = () => docker(["network", "inspect", "--format", "{{.Driver}}", name]).then(({ stdout }) => stdout.trim());
  let found = await driver().catch(() => null);
  if (!found) {
    try {
      await docker(["network", "create", "--driver", "bridge", ...labels, name]);
      return;
    } catch (error) {
      // Another service may have created it at the same moment.
      found = await driver().catch(() => null);
      if (!found) {
        const reason = dockerError(error);
        throw new Error(/address pool/i.test(reason)
          ? "Docker has no free address range for another network. Remove unused networks (docker network prune) " +
            "or add default-address-pools to Docker's daemon.json (see docs/architecture.md)."
          : `Docker could not create the network ${name}: ${reason || (error as Error).message}`);
      }
    }
  }
  if (found !== "bridge") throw new Error(name + " must be a Docker bridge network");
}

/** The network of apps from before owners had their own, and the first network of a remote Caddy. */
export const ensureSharedNetwork = () => createNetwork(SHARED_NETWORK, []);

/** Creates the owner's network if needed and connects the proxy to it. Returns its name. */
export async function ensureNetwork(owner: Owner) {
  const name = ownerNetwork(owner);
  await createNetwork(name, ["--label", "runix.system=network", "--label", "runix.instance=" + instanceId(),
    "--label", "runix.owner=" + ownerKey(owner)]);
  // A proxy that is just starting connects itself (joinNetworks).
  const proxy = await proxyContainer();
  if (proxy) await connectNetwork(name, proxy);
  return name;
}

/** Connects a new proxy container to the networks that are already there. */
export async function joinNetworks(proxy: string) {
  for (const { name } of await appNetworks()) await connectNetwork(name, proxy);
}

/** Networks a container is on, of those that carry apps. */
export async function networksOf(container: string) {
  const { stdout } = await docker(["container", "inspect", "-f",
    "{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}", container]).catch(() => ({ stdout: "" }));
  return stdout.trim().split(/\s+/).filter(name => name.startsWith(SHARED_NETWORK));
}

/** Removes a network nothing but the proxy uses. Docker itself refuses while an app is running on it. */
export async function removeNetwork(name: string) {
  const proxy = await proxyContainer();
  const { stdout } = await docker(["ps", "-a", "--no-trunc", "--filter", "network=" + name, "--format", "{{.ID}} {{.Names}}"]);
  const others = stdout.split("\n").map(line => line.trim()).filter(line => line &&
    !(proxy && (line.startsWith(proxy) || line.split(" ")[1] === proxy)));
  if (others.length) return false;
  if (proxy) await docker(["network", "disconnect", name, proxy]).catch(() => {});
  try {
    await docker(["network", "rm", name]);
    return true;
  } catch (error) {
    // Still in use after all: give the proxy its connection back.
    if (proxy) await connectNetwork(name, proxy).catch(() => {});
    throw error;
  }
}
