const SET_BY_THE_SHELL = ["PWD", "OLDPWD", "SHLVL", "_"];

const NODE_OPTIONS_FOR_UNITS = "PHOEBE_UNIT_NODE_OPTIONS";

/**
 * The variables of the image that units' commands get, from the environment the
 * runner started with. Phoebe's own are left out, and with them the runner's key.
 * `start.sh` moves `NODE_OPTIONS` to another name, because it is not for the runner.
 */
export function imageVariables(started: NodeJS.ProcessEnv): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(started)) {
    if (value === undefined || name.startsWith("PHOEBE_") || SET_BY_THE_SHELL.includes(name)) {
      continue;
    }
    variables[name] = value;
  }
  const nodeOptions = started[NODE_OPTIONS_FOR_UNITS];
  return nodeOptions === undefined ? variables : { ...variables, NODE_OPTIONS: nodeOptions };
}
