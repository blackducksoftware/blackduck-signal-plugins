/** One entry per `userConfig` option in plugin.json: its key, the env name the libraries read, and whether it is secret. */
export const PLUGIN_OPTIONS = [
  { key: 'polaris_server_url', env: 'POLARIS_SERVER_URL', sensitive: false },
  { key: 'polaris_access_token', env: 'POLARIS_ACCESS_TOKEN', sensitive: true },
] as const;

/** Claude Code passes each option to hooks as `CLAUDE_PLUGIN_OPTION_<KEY>`, key uppercased. */
export const optionVar = (key: string) => `CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`;
